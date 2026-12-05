'use strict'

/**
 * Runtime limits — is this machine's own AI login at its usage limit? (#195825, epic #195822)
 *
 * Each machine is signed in to its owner's own Claude Code / Gemini CLI / OpenCode. When one of
 * those logins hits its limit, every coding task sent here fails with the same one-line message
 * until the window resets, and nothing told the hub — so it kept sending them. This reads the
 * runtime's own message, remembers the window, and reports it on the heartbeat; the hub sends
 * unnamed work for that runtime to another machine until it closes.
 *
 * It never pools or swaps accounts. One machine, its owner's login, its owner's limit.
 *
 * Two rules:
 *   1. ONLY READ A RUN THAT FAILED, or one whose entire output is the limit message. A task that
 *      successfully writes code about rate limits must not take its own machine out of routing.
 *   2. AN UNPARSEABLE RESET IS A GUESS, AND SAYS SO. `exact: false`, and short (30–60 min), so a
 *      wrong guess costs a little routing preference, not an afternoon of a machine sitting idle.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')

const RUNTIMES = ['claude_code', 'codex', 'gemini_cli', 'opencode']
const GUESS_MS = { claude_code: 60 * 60 * 1000, codex: 60 * 60 * 1000, gemini_cli: 30 * 60 * 1000, opencode: 30 * 60 * 1000 }
const MAX_WINDOW_MS = 8 * 24 * 60 * 60 * 1000 // a weekly limit is the longest any of them has

const stateFile = (home = os.homedir()) => path.join(home, '.iris', 'runtime-limits.json')

/** The limit sentence, per runtime. Anchored on the words the tools actually print. */
const LIMIT_WORDS = {
  claude_code: /(usage limit reached|hit your (?:usage )?limit|(?:5-hour|weekly|session|opus) limit reached|limit will reset)/i,
  codex: /(hit your usage limit|usage limit (?:reached|has been reached)|rate limit reached)/i,
  gemini_cli: /(quota exceeded|resource_exhausted|rate limit exceeded|usage limit reached)/i,
  opencode: /(usage limit reached|hit your (?:usage )?limit|quota exceeded|rate limit reached)/i
}

/** Offset (ms) of an IANA zone from UTC at an instant. Throws on an unknown zone. */
function zoneOffsetMs (timeZone, atMs) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(new Date(atMs)).map((p) => [p.type, p.value]))
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second)
  return asUtc - Math.floor(atMs / 1000) * 1000
}

/** The next instant after `nowMs` that reads hh:mm in `timeZone` (local zone if absent/unknown). */
function nextWallClock (hour, minute, timeZone, nowMs) {
  let tz = timeZone
  try { if (tz) zoneOffsetMs(tz, nowMs) } catch { tz = null }
  tz = tz || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const off = zoneOffsetMs(tz, nowMs)
  const local = new Date(nowMs + off) // wall clock in tz, read with UTC getters
  for (let addDays = 0; addDays < 3; addDays++) {
    const wall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + addDays, hour, minute)
    const instant = wall - zoneOffsetMs(tz, wall - off)
    if (instant > nowMs) return instant
  }
  return null
}

/**
 * Pure: does this output say the runtime's login is at its limit, and until when?
 * Returns { until: ms, exact: bool } or null.
 */
function parseLimit (runtime, text, nowMs = Date.now()) {
  const words = LIMIT_WORDS[runtime]
  const s = String(text || '')
  if (!words || !words.test(s)) return null

  // Claude Code's machine-readable form: "Claude AI usage limit reached|1717000000".
  const epoch = /limit reached\|(\d{10})\b/i.exec(s)
  if (epoch) return bounded({ until: Number(epoch[1]) * 1000, exact: true }, nowMs)

  // "resets 3pm (America/New_York)", "will reset at 3:40 PM", "try again at 15:40".
  const at = /(?:resets?|reset at|try again at)\s*(?:at\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([A-Za-z_]+\/[A-Za-z_/+-]+|UTC)\))?/i.exec(s)
  if (at) {
    let h = Number(at[1])
    const m = at[2] ? Number(at[2]) : 0
    const ampm = (at[3] || '').toLowerCase()
    if (ampm === 'pm' && h < 12) h += 12
    if (ampm === 'am' && h === 12) h = 0
    if (h <= 23 && m <= 59 && (ampm || at[2])) {
      const until = nextWallClock(h, m, at[4] || null, nowMs)
      if (until) return bounded({ until, exact: true }, nowMs)
    }
  }

  // "try again in 2 hours 5 minutes", "try again in 37 min", "retry in 45s".
  const rel = /(?:try again|retry|resets?)\s+in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,and]*)+)/i.exec(s)
  if (rel) {
    let ms = 0
    for (const [, n, unit] of rel[1].matchAll(/(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi)) {
      const u = unit.toLowerCase()
      ms += Number(n) * (u.startsWith('d') ? 86400000 : u.startsWith('h') ? 3600000 : u.startsWith('m') ? 60000 : 1000)
    }
    if (ms > 0) return bounded({ until: nowMs + ms, exact: true }, nowMs)
  }

  return { until: nowMs + GUESS_MS[runtime], exact: false }
}

function bounded (w, nowMs) {
  if (!Number.isFinite(w.until) || w.until <= nowMs || w.until - nowMs > MAX_WINDOW_MS) return null
  return w
}

/**
 * Should this run's output be read at all? Only a failure, or a run whose whole output is a few
 * lines (the limit message alone). The last 30 lines are enough: the message is always at the end.
 */
function textToRead ({ exitCode, stdout = [], stderr = [] }) {
  const out = [...stdout, ...stderr].filter((l) => String(l).trim())
  if (exitCode === 0 && out.length > 3) return null
  return out.slice(-30).join('\n')
}

class RuntimeLimits {
  constructor ({ home } = {}) {
    this.home = home
    this.windows = {}
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile(home), 'utf8'))
      for (const rt of RUNTIMES) {
        if (raw[rt] && Number.isFinite(raw[rt].until)) this.windows[rt] = { until: raw[rt].until, exact: raw[rt].exact === true }
      }
    } catch { /* none yet */ }
  }

  /** Read a finished run. Returns the window it found, or null. Never throws. */
  observe (runtime, result, nowMs = Date.now()) {
    try {
      if (!RUNTIMES.includes(runtime)) return null
      const text = textToRead(result)
      const w = text === null ? null : parseLimit(runtime, text, nowMs)
      if (!w) return null
      this.windows[runtime] = w
      this._save()
      return w
    } catch { return null }
  }

  /** A run of this runtime succeeded: whatever window we held is over. */
  clear (runtime) {
    if (this.windows[runtime]) { delete this.windows[runtime]; this._save() }
  }

  /** Open windows only, as the heartbeat sends them. */
  report (nowMs = Date.now()) {
    const out = {}
    for (const [rt, w] of Object.entries(this.windows)) {
      if (w.until > nowMs) out[rt] = { until: new Date(w.until).toISOString(), exact: w.exact }
    }
    return out
  }

  limitedUntil (runtime, nowMs = Date.now()) {
    const w = this.windows[runtime]
    return w && w.until > nowMs ? w : null
  }

  _save () {
    try {
      const f = stateFile(this.home)
      fs.mkdirSync(path.dirname(f), { recursive: true })
      fs.writeFileSync(f, JSON.stringify(this.windows))
    } catch { /* a full disk must not fail the task; the window still lives in memory */ }
  }
}

let shared = null
/** The one tracker the executor writes and the heartbeat reads. */
function sharedRuntimeLimits () {
  if (!shared) shared = new RuntimeLimits()
  return shared
}

module.exports = { RuntimeLimits, sharedRuntimeLimits, parseLimit, textToRead, nextWallClock, RUNTIMES }
