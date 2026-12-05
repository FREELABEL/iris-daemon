'use strict'

/**
 * Presence — is the owner at this machine right now? (#195823, epic #195822)
 *
 * A personal laptop can do Hive work while its owner is away and must stop taking it the moment
 * they are back. The owner chooses that, on the machine, in ~/.iris/lending.json:
 *
 *   { "mode": "when_idle", "idle_minutes": 10 }     lend only after 10 min with no input
 *   { "mode": "always" }                              today's behaviour (the default)
 *
 * The heartbeat reports { mode, idle_after_seconds, idle_seconds, age_seconds, method }. The cloud
 * decides; this only measures. Three rules:
 *
 *   1. NULL MEANS UNKNOWN, and the cloud treats unknown as "the owner may be here". A Windows daemon
 *      running as a service (session 0) cannot see the desktop's input at all, so it reports null
 *      rather than the service session's idle time, which would read as "away for days".
 *   2. NEVER IN THE HEARTBEAT. The probe runs on its own timer; the heartbeat reads the cache.
 *   3. THE OWNER COMING BACK IS URGENT. When a "lendable" machine stops being lendable, onChange
 *      fires so the daemon can send a heartbeat at once instead of up to 30 s later.
 *
 * Measures input only (keyboard, mouse, trackpad). Never what was typed, never which app.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile } = require('child_process')

const DEFAULT_IDLE_MINUTES = 10
const PROBE_MS = { darwin: 15 * 1000, linux: 15 * 1000, win32: 20 * 1000 }
const EXEC_TIMEOUT_MS = 8 * 1000

const settingsFile = (home = os.homedir()) => path.join(home, '.iris', 'lending.json')

/** The owner's choice. Missing, unreadable or unknown = always (exactly the old behaviour). */
function readLending (home) {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFile(home), 'utf8'))
    if (raw && raw.mode === 'when_idle') {
      const m = Number(raw.idle_minutes)
      const minutes = Number.isFinite(m) ? Math.max(1, Math.min(240, Math.round(m))) : DEFAULT_IDLE_MINUTES
      return { mode: 'when_idle', idle_after_seconds: minutes * 60 }
    }
  } catch { /* no file, or not JSON: always */ }
  return { mode: 'always', idle_after_seconds: DEFAULT_IDLE_MINUTES * 60 }
}

/** Write the owner's choice (used by `iris hive lend`, and tests). */
function writeLending (setting, home) {
  const file = settingsFile(home)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const body = setting.mode === 'when_idle'
    ? { mode: 'when_idle', idle_minutes: Math.max(1, Math.min(240, Math.round(Number(setting.idle_minutes) || DEFAULT_IDLE_MINUTES))) }
    : { mode: 'always' }
  fs.writeFileSync(file, JSON.stringify(body, null, 2) + '\n')
  return body
}

// ─── Parsers (pure, exported for tests) ──────────────────────────────────────

/** `ioreg -c IOHIDSystem -r -k HIDIdleTime -d 1` → seconds, or null. HIDIdleTime is nanoseconds. */
function parseIoreg (out) {
  const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(String(out || ''))
  if (!m) return null
  return Math.floor(Number(BigInt(m[1]) / 1000000000n))
}

/**
 * The PowerShell probe prints "<sessionId> <tickCount> <lastInputTick>". Session 0 is services:
 * it never has a desktop, so its idle time says nothing about the person — null.
 * Both ticks are 32-bit and wrap every 49.7 days, so the difference is taken unsigned.
 */
function parseWindows (out) {
  const m = /^\s*(\d+)\s+(-?\d+)\s+(\d+)\s*$/.exec(String(out || ''))
  if (!m) return null
  if (Number(m[1]) === 0) return null
  const now = Number(m[2]) >>> 0
  const last = Number(m[3]) >>> 0
  return Math.floor(((now - last) >>> 0) / 1000)
}

/**
 * `loginctl show-session <id> -p Type -p Remote -p Active -p IdleHint -p IdleSinceHint` for each
 * session, joined. Only LOCAL GRAPHICAL sessions count — an SSH login (including our own) is not a
 * person at this keyboard. The idlest-wins rule is wrong here: ANY active local session that is
 * not idle means someone is here, so the answer is the smallest idle time. No graphical session =
 * a headless box = null (such machines should simply be "always").
 */
function parseLoginctl (blocks, nowMs = Date.now()) {
  let best = null
  for (const block of blocks) {
    const kv = {}
    for (const line of String(block || '').split('\n')) {
      const i = line.indexOf('=')
      if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim()
    }
    if (!['x11', 'wayland', 'mir'].includes(kv.Type) || kv.Remote === 'yes' || kv.Active === 'no') continue
    let idle
    if (kv.IdleHint !== 'yes') {
      idle = 0
    } else {
      const since = Number(kv.IdleSinceHint) // microseconds, realtime clock
      if (!Number.isFinite(since) || since <= 0) continue
      idle = Math.max(0, Math.floor((nowMs - since / 1000) / 1000))
    }
    best = best === null ? idle : Math.min(best, idle)
  }
  return best
}

// ─── Probes ──────────────────────────────────────────────────────────────────

const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: EXEC_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => resolve(err ? null : String(stdout)))
})

const WIN_PS = [
  'Add-Type -Name I -Namespace P -MemberDefinition \'',
  '[StructLayout(LayoutKind.Sequential)] public struct L { public uint cbSize; public uint dwTime; }',
  '[DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref L p);',
  '\';',
  '$l = New-Object P.I+L; $l.cbSize = 8; [void][P.I]::GetLastInputInfo([ref]$l);',
  '"{0} {1} {2}" -f [System.Diagnostics.Process]::GetCurrentProcess().SessionId, [Environment]::TickCount, $l.dwTime'
].join(' ')

async function probeIdle (platform = process.platform) {
  if (platform === 'darwin') {
    return { idle: parseIoreg(await run('ioreg', ['-c', 'IOHIDSystem', '-r', '-k', 'HIDIdleTime', '-d', '1'])), method: 'ioreg' }
  }
  if (platform === 'win32') {
    return { idle: parseWindows(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_PS])), method: 'getlastinputinfo' }
  }
  if (platform === 'linux') {
    const list = await run('loginctl', ['list-sessions', '--no-legend'])
    if (!list) return { idle: null, method: 'loginctl' }
    const ids = list.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((id) => /^[A-Za-z0-9_-]+$/.test(id || ''))
    const blocks = await Promise.all(ids.slice(0, 20).map((id) =>
      run('loginctl', ['show-session', id, '-p', 'Type', '-p', 'Remote', '-p', 'Active', '-p', 'IdleHint', '-p', 'IdleSinceHint'])))
    return { idle: parseLoginctl(blocks), method: 'loginctl' }
  }
  return { idle: null, method: null }
}

/** Is a machine with this reading lendable right now? The same rule the cloud applies. */
function lendable (lending, idle) {
  if (lending.mode !== 'when_idle') return true
  return Number.isFinite(idle) && idle >= lending.idle_after_seconds
}

class Presence {
  constructor ({ home, platform = process.platform, probe = probeIdle, onChange = null } = {}) {
    this.home = home
    this.platform = platform
    this.probe = probe
    this.onChange = onChange
    this.last = null // { idle, method, at }
    this.wasLendable = null
    this.timer = null
    this.inFlight = null
  }

  start () {
    if (this.timer) return this
    this.refresh()
    this.timer = setInterval(() => this.refresh(), PROBE_MS[this.platform] || 30 * 1000)
    if (this.timer.unref) this.timer.unref()
    return this
  }

  stop () {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** One measurement. Never throws; a failed probe is an unknown reading, not a crash. */
  refresh () {
    if (this.inFlight) return this.inFlight
    const lending = readLending(this.home)
    // Nobody asked to lend this machine only when idle: nothing to measure, nothing to spend.
    if (lending.mode !== 'when_idle') {
      this.last = null
      this.wasLendable = null
      return Promise.resolve(null)
    }
    this.inFlight = Promise.resolve()
      .then(() => this.probe(this.platform))
      .catch(() => ({ idle: null, method: null }))
      .then(({ idle, method }) => {
        this.last = { idle: Number.isFinite(idle) ? idle : null, method, at: Date.now() }
        const now = lendable(lending, this.last.idle)
        const changed = this.wasLendable !== null && now !== this.wasLendable
        this.wasLendable = now
        if (changed && typeof this.onChange === 'function') {
          try { this.onChange({ lendable: now, idle_seconds: this.last.idle }) } catch { /* never let a handler stop the probe */ }
        }
        return this.last
      })
      .finally(() => { this.inFlight = null })
    return this.inFlight
  }

  /** For the heartbeat. Cheap. `always` is reported too, so the cloud can show the choice. */
  report () {
    const lending = readLending(this.home)
    if (lending.mode !== 'when_idle') return { mode: 'always', idle_after_seconds: lending.idle_after_seconds, idle_seconds: null, age_seconds: 0, method: null }
    const l = this.last
    return {
      mode: 'when_idle',
      idle_after_seconds: lending.idle_after_seconds,
      idle_seconds: l ? l.idle : null,
      // How old the reading is, so the cloud can tell a fresh "away" from one measured before the
      // owner sat down. No reading yet = unknown.
      age_seconds: l ? Math.max(0, Math.round((Date.now() - l.at) / 1000)) : 0,
      method: l ? l.method : null
    }
  }
}

module.exports = { Presence, readLending, writeLending, settingsFile, parseIoreg, parseWindows, parseLoginctl, lendable, probeIdle, DEFAULT_IDLE_MINUTES }
