'use strict'

// BACKGROUND AUTO-UPDATE (#195099).
//
// WHY. Merging a daemon fix reached no machine. Installs are tarball copies in ~/.iris/bridge, and
// daemonctl only updates a git checkout on `start` — so in practice nothing updated: a machine sat
// on cf58c9d while main had the Windows path-with-space fix (#132) and session tool labels (#133).
// The owner's requirement: "It needs to somehow be ran in the background".
//
// WHERE IT RUNS. Inside the daemon, as a timer — not a separate launchd/systemd/schtasks job. The
// daemon already runs under its supervisor on every OS; a timer inside it needs no second
// registration per OS (three installers, three ways to drift), and it is the only place that KNOWS
// whether work is running right now (executor.runningTasks, the session cache). A scheduled job
// would have to ask the daemon over HTTP anyway.
//
// WHAT IT DOES NOT DO. It does not update anything itself. It decides WHEN and TO WHAT, then runs
// the one updater there is — `iris daemon update` (iris-opencode daemon-update.ts): download that
// exact commit, verify it, pre-flight, carry runtime files over, swap atomically, restart through
// the supervisor, require /health to report the new commit, and roll back to bridge.prev if it
// does not. With --detach-restart the swap/restart/verify runs in a helper outside this process's
// group/cgroup, so the restart it causes cannot kill it.
//
// TO WHAT. Never main HEAD. A published pin, stable.json on the `stable-pin` branch, which the
// daemon-stable workflow moves only after the smoke CI passed on that exact commit:
//   { "schema": 1, "commit": "<sha>", "tarball_sha256": "<hex>", "published_at": "...", "hold": false }
// Read from raw.githubusercontent.com (served by the CDN, not the rate-limited REST API); the
// tarball comes from codeload. `hold: true` stops the whole fleet without a release.
//
// NEVER INTERRUPT WORK. A task running, queued or just received, or a session mid-turn → skip and
// look again in ~15 min.
//
// AN INSTALL WITH NO MANIFEST IS ADOPTED, ONCE (#196152, ADR-01). `iris node install` copied main's
// tarball and wrote no .iris-daemon-version.json, and this file used to answer that with "skip — run
// `iris daemon update` once by hand". Measured 2026-12-10: 25 of 36 active machines sat in that
// branch for good. The rule was written to protect a developer's hand edits; a customer's plain
// copy has none. So: no manifest (and not a git checkout) → run the SAME updater, to the SAME pin,
// with --force. The updater keeps the whole old tree in bridge.prev, writes the manifest, requires
// /health to report the new commit and rolls back if it does not. It is recorded as `adopted`,
// not `updated`. After that the install has a manifest and the old rule is back: local edits
// block, --force is never passed. Every other guard (off, hold, busy, a commit that failed here,
// a CLI that cannot do it) applies to an adoption exactly as to an update.
//
// WINDOWS (#196152 step 8). The updater's Windows path (iris-opencode daemon-update.ts, #192109)
// cannot restart the daemon the POSIX way: the bridge is the running node's directory, so it
// STOPS the daemon (kills its node.exe), swaps, then STARTS it again through the IRIS scheduled
// task the installer registered (install.ps1 Register-IrisAutostart, "IRIS Hive Node"). That is
// the one hazard Windows adds: an install started any other way — the Run-key fallback, or
// `iris-daemon start` typed by hand — has NOTHING the updater can start it with. The update would
// stop the daemon, fail to start the new one, roll back, fail to start the old one, and leave the
// machine with no daemon until someone logs in again. So on Windows an update or adoption runs
// only when the scheduled task exists; without it the machine reports `unsupported` with the fix
// (re-run the installer), which the hub counts as stuck. With the task, Windows follows exactly the
// Mac/Linux rules above.

const fs = require('fs')
const os = require('os')
const path = require('path')

const REPO = 'FREELABEL/iris-daemon'
const STABLE_URL = `https://raw.githubusercontent.com/${REPO}/stable-pin/stable.json`

const MIN = 60 * 1000
const HOUR = 60 * MIN
const FIRST_MIN_MS = 2 * MIN
const FIRST_MAX_MS = 5 * MIN
const INTERVAL_MS = 6 * HOUR
const INTERVAL_JITTER_MS = 30 * MIN
const BUSY_RETRY_MS = 15 * MIN
const BACKOFF_BASE_MS = 30 * MIN
const BACKOFF_CAP_MS = 12 * HOUR
/** A commit that failed in a way that may clear by itself (local edits, a network error) is retried after this. */
const SOFT_RETRY_MS = 24 * HOUR
/** A session touched this recently with no measured activity counts as mid-turn. */
const SESSION_RECENT_MS = 3 * MIN
/** An update the helper never reported on is given up after this. */
const INFLIGHT_STALE_MS = 30 * MIN
const HEALTH_TIMEOUT_S = 60
const RESTART_DELAY_S = 5
const CLI_TIMEOUT_MS = 20 * MIN

/** Outcomes that mean "this commit does not run on this machine" — never auto-retried. */
const HARD_FAILURES = new Set(['rolled-back', 'rollback-failed', 'preflight-failed'])
/** Outcomes `iris daemon update` writes to last.json that end an update. */
const FINAL = new Set(['updated', 'rolled-back', 'rollback-failed', 'blocked', 'preflight-failed', 'up-to-date', 'error', 'refused'])

/** The scheduled tasks the CLI's Windows restart starts (daemon-update.ts WINDOWS_TASK_NAMES). Keep in step. */
const WINDOWS_TASK_NAMES = ['IRIS Hive Node', 'IRIS Hive Daemon']

const isSha = (s) => typeof s === 'string' && /^[0-9a-f]{40}$/.test(s)
const isSha256 = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
const short = (s) => (isSha(s) ? s.slice(0, 7) : (s || 'unknown'))

// ─── Schedule (pure; `rand` in [0,1)) ────────────────────────────────────────────────────────

/**
 * The first check. A person's computer: a few minutes after start. An IRIS cloud machine
 * (IRIS_MACHINE=1, set by machine/Dockerfile): the normal ~6 h schedule instead (#196257).
 *
 * A new cloud machine is opened in its owner's browser within a minute of booting, and the image
 * always lags the stable pin a little, so the early check updated EVERY new machine about 2.5 min
 * in — the daemon restarts, the machine's address answers nothing for ~10 s, and the app the person
 * just opened loads half its files and draws a blank page (free-cloud-7, 2026-12-11 06:43:59).
 * The image is that machine's version at birth; the next scheduled check still keeps it current.
 */
function firstDelay (rand, env = process.env) {
  if (String(env.IRIS_MACHINE || '') === '1') return nextDelay(rand)
  return FIRST_MIN_MS + Math.floor(rand * (FIRST_MAX_MS - FIRST_MIN_MS))
}

function nextDelay (rand) {
  return INTERVAL_MS + Math.round((rand * 2 - 1) * INTERVAL_JITTER_MS)
}

function busyDelay (rand) {
  return BUSY_RETRY_MS + Math.floor(rand * 5 * MIN)
}

/**
 * After the Nth consecutive failure to read the pin: 30 min, 1 h, 2 h … capped at 12 h, plus up to
 * 20% jitter so a fleet that failed together does not retry together. A Retry-After from GitHub
 * (rate limit) is a floor.
 */
function backoffDelay (failures, retryAfterS, rand) {
  const n = Math.max(1, failures)
  const base = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * Math.pow(2, n - 1))
  const floor = Number(retryAfterS) > 0 ? Number(retryAfterS) * 1000 : 0
  return Math.max(floor, Math.round(base * (1 + rand * 0.2)))
}

// ─── Opt-out ─────────────────────────────────────────────────────────────────────────────────

/** Default ON. Off by `iris daemon auto-update off` (config.json daemon_auto_update: false) or the env. */
function autoUpdateEnabled (config, env = process.env) {
  const e = String(env.IRIS_DAEMON_AUTO_UPDATE || '').trim().toLowerCase()
  if (['0', 'off', 'false', 'no'].includes(e)) return false
  const v = config && config.daemon_auto_update
  if (v === false || v === 'off' || v === 0) return false
  return true
}

function readConfig (file = path.join(os.homedir(), '.iris', 'config.json')) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return {} }
}

// ─── Busy ────────────────────────────────────────────────────────────────────────────────────

/**
 * Why updating now would interrupt someone, or null. Restarting the daemon kills its running tasks
 * and drops session streams, so anything in flight blocks the update.
 */
function busyReason ({ runningTasks = 0, pendingTasks = 0, queuedTasks = 0, sessions = [], now = Date.now() } = {}) {
  const tasks = runningTasks + pendingTasks + queuedTasks
  if (tasks > 0) return `${tasks} task(s) running or queued`
  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s) continue
    if (s.activity === 'working' || s.activity === 'retrying') return `a session is mid-turn${s.tool ? ` (${s.tool})` : ''}`
    if (s.activity == null && s.updated_at) {
      const t = Date.parse(s.updated_at)
      if (!Number.isNaN(t) && t <= now + MIN && now - t < SESSION_RECENT_MS) return `a session was active ${Math.max(0, Math.round((now - t) / 1000))}s ago`
    }
  }
  return null
}

// ─── The pin ─────────────────────────────────────────────────────────────────────────────────

function parsePin (body) {
  let j = body
  if (typeof body === 'string') {
    try { j = JSON.parse(body) } catch { throw new Error('stable.json is not JSON') }
  }
  if (!j || typeof j !== 'object') throw new Error('stable.json is empty')
  if (!isSha(j.commit)) throw new Error('stable.json has no commit')
  if (!isSha256(j.tarball_sha256)) throw new Error('stable.json has no tarball_sha256')
  return { commit: j.commit, tarball_sha256: j.tarball_sha256, published_at: j.published_at || null, hold: j.hold === true }
}

class PinError extends Error {
  constructor (message, { status = null, retryAfterS = null } = {}) {
    super(message)
    this.status = status
    this.retryAfterS = retryAfterS
  }
}

async function fetchPin (url = process.env.IRIS_DAEMON_STABLE_URL || STABLE_URL, fetcher = fetch) {
  let r
  try {
    r = await fetcher(url, { headers: { 'User-Agent': 'iris-daemon-auto-update', 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(20000) })
  } catch (e) {
    throw new PinError(`could not reach ${new URL(url).host}: ${e.message}`)
  }
  if (!r.ok) {
    const ra = Number(r.headers && r.headers.get && r.headers.get('retry-after'))
    throw new PinError(`stable pin: HTTP ${r.status}`, { status: r.status, retryAfterS: Number.isFinite(ra) && ra > 0 ? ra : null })
  }
  return parsePin(await r.text())
}

// ─── Where things are ────────────────────────────────────────────────────────────────────────

function statePaths (irisHome = process.env.IRIS_HOME || path.join(os.homedir(), '.iris')) {
  const dir = path.join(irisHome, 'daemon-update')
  return { irisHome, dir, state: path.join(dir, 'auto.json'), last: path.join(dir, 'last.json'), bridge: path.join(irisHome, 'bridge') }
}

/**
 * The iris CLI. Every element is a path, never a shell string: it goes to spawn() as argv[0], so a
 * user folder with a space in it ("C:\Users\First Last") needs no quoting (#132).
 */
function findIris ({ platform = process.platform, home = os.homedir(), env = process.env, exists = fs.existsSync } = {}) {
  const list = platform === 'win32'
    ? [
        path.win32.join(home, '.iris', 'bin', 'iris.exe'),
        env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, 'Programs', 'iris', 'iris.exe') : null
      ]
    : [path.posix.join(home, '.iris', 'bin', 'iris'), '/usr/local/bin/iris', '/opt/homebrew/bin/iris', '/usr/bin/iris', path.posix.join(home, '.local', 'bin', 'iris')]
  if (env.IRIS_CLI_BIN) list.unshift(env.IRIS_CLI_BIN)
  return list.filter(Boolean).find((p) => { try { return exists(p) } catch { return false } }) || null
}

/**
 * The exact `iris daemon update` invocation. --force is passed in ONE case only: adopting an
 * install that has no manifest (`adopt: true`, #196152). An install WITH a manifest never gets it:
 * local edits block, they are not overwritten.
 */
function updateArgs (pin, { adopt = false } = {}) {
  return [
    'daemon', 'update',
    '--ref', pin.commit,
    '--expect-sha256', pin.tarball_sha256,
    ...(adopt ? ['--force'] : []),
    '--detach-restart',
    '--restart-delay', String(RESTART_DELAY_S),
    '--health-timeout', String(HEALTH_TIMEOUT_S),
    '--json'
  ]
}

/** An older CLI silently ignores an unknown flag — so ask it first, and never update unverified. */
function cliCanVerify (helpText) {
  return /--expect-sha256/.test(String(helpText || ''))
}

/**
 * Adoption needs three flags to all be real: the checksum (or the tarball is unverified), --force
 * (or the CLI answers "blocked" every time), and --detach-restart (or the restart kills the helper
 * that would verify and roll back). Returns the missing ones; empty means the CLI can adopt.
 */
function cliAdoptMissing (helpText) {
  const h = String(helpText || '')
  return ['--expect-sha256', '--force', '--detach-restart'].filter((flag) => !h.includes(flag))
}

// ─── State ───────────────────────────────────────────────────────────────────────────────────

function readJson (file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function writeJson (file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
    fs.renameSync(tmp, file)
  } catch { /* state is advisory; never take the daemon down over it */ }
}

/**
 * The new daemon's first look after an update this process (or its predecessor) started: fold the
 * helper's outcome (last.json) into the state, and remember a commit that failed here so it is not
 * retried every six hours.
 */
function reconcile (state, last, runningCommit, now = Date.now()) {
  const s = { bad: {}, ...state }
  const inflight = s.inflight
  if (!inflight || !isSha(inflight.to)) return s
  const started = Date.parse(inflight.started_at || '') || 0
  const lastAt = last ? Date.parse(last.at || '') || 0 : 0
  let result = null
  if (last && FINAL.has(last.status) && last.to === inflight.to && lastAt >= started) {
    result = { result: last.status, from: last.from || inflight.from || null, to: inflight.to, detail: last.detail || null, at: last.at }
  } else if (runningCommit === inflight.to) {
    result = { result: 'updated', from: inflight.from || null, to: inflight.to, detail: null, at: new Date(now).toISOString() }
  } else if (now - started > INFLIGHT_STALE_MS) {
    result = { result: 'error', from: inflight.from || null, to: inflight.to, detail: 'the update helper left no outcome', at: new Date(now).toISOString() }
  }
  if (!result) return s
  delete s.inflight
  // An adoption that worked is `adopted`, not `updated`: there was no known version to update from.
  // The fact is kept (s.adopted) because `last` is overwritten by the next check minutes later.
  if (inflight.adopt && result.result === 'updated') {
    result.result = 'adopted'
    result.from = null
    s.adopted = { at: result.at, to: inflight.to }
    s.install = 'manifest'
    s.adopt_blocked = null
  }
  s.last = result
  if (result.result === 'updated' || result.result === 'adopted' || result.result === 'up-to-date') delete s.bad[inflight.to]
  else if (HARD_FAILURES.has(result.result)) s.bad[inflight.to] = { status: result.result, at: result.at, permanent: true }
  else s.bad[inflight.to] = { status: result.result, at: result.at, retry_after: new Date(now + SOFT_RETRY_MS).toISOString() }
  return s
}

/** Why this commit must not be tried now, or null. */
function badReason (bad, commit, now = Date.now()) {
  const b = bad && bad[commit]
  if (!b) return null
  if (b.permanent) return `${short(commit)} ${b.status} here before — waiting for a newer stable commit`
  const until = Date.parse(b.retry_after || '')
  if (!Number.isNaN(until) && now < until) return `${short(commit)} ended "${b.status}" here; retrying after ${b.retry_after}`
  return null
}

/**
 * Should this machine update, now, to this pin? Pure. `install` describes ~/.iris/bridge and
 * whether THIS process runs from it.
 */
function decide ({ enabled, install, runningCommit, pin, bad, busy, now = Date.now(), platform = process.platform }) {
  if (!enabled) return { action: 'skip', result: 'off', reason: 'auto-update is off (iris daemon auto-update on)' }
  if (install.git) return { action: 'skip', result: 'skipped', reason: 'the bridge is a git checkout (a developer machine) — not auto-updated' }
  if (!install.runsFromBridge) return { action: 'skip', result: 'skipped', reason: 'this daemon does not run from ~/.iris/bridge' }
  // No manifest: nothing records which commit this is, so it can only be ADOPTED (replaced whole,
  // the old copy kept in bridge.prev) — never compared, never "up to date".
  const adopt = !install.manifest
  // Windows restarts through the IRIS scheduled task, never anything else. No task → stopping the
  // daemon would be the last thing that happens to it. Applies to an update AND an adoption.
  // "unsupported", not "skipped": the machine is stuck until a person fixes it, and must say so.
  if (platform === 'win32' && !install.windowsTask) return { action: 'skip', result: 'unsupported', reason: WINDOWS_NO_TASK }
  if (pin.hold) return { action: 'skip', result: 'held', reason: 'the stable pin is on hold' }
  if (!adopt && runningCommit === pin.commit) return { action: 'none', result: 'up-to-date', reason: `running ${short(pin.commit)}` }
  const why = badReason(bad, pin.commit, now)
  if (why) return { action: 'skip', result: 'skipped', reason: why }
  if (busy) return { action: 'busy', result: 'busy', reason: busy }
  if (adopt) return { action: 'adopt', result: 'updating', reason: `no install manifest — adopting this install at ${short(pin.commit)} (the current copy is kept in bridge.prev)` }
  return { action: 'update', result: 'updating', reason: `${short(runningCommit)} → ${short(pin.commit)}` }
}

const WINDOWS_NO_TASK = `Windows: no IRIS scheduled task (${WINDOWS_TASK_NAMES.join(' / ')}) starts this daemon, so an update could stop it and nothing would start it again — re-run the IRIS installer (irm heyiris.io/install-code.ps1 | iex) to register the task`

/** What kind of install this is, for the report: 'git' | 'manifest' | 'none' (a plain copy, to be adopted). */
function installKind (install) {
  if (!install) return null
  if (install.git) return 'git'
  return install.manifest ? 'manifest' : 'none'
}

/** One line for the doctor/heartbeat. */
function describe (state) {
  if (!state) return 'never checked'
  const l = state.last
  if (!l) return 'not checked yet'
  if (l.result === 'updated') return `updated ${short(l.from)} → ${short(l.to)}`
  if (l.result === 'adopted') return `adopted unknown → ${short(l.to)}`
  if (l.result === 'unsupported') return `unsupported: ${l.detail}`
  if (l.result === 'up-to-date') return `up to date (${short(l.to)})`
  if (l.result === 'busy' || l.result === 'skipped' || l.result === 'held' || l.result === 'off') return `${l.result}: ${l.detail}`
  if (l.result === 'updating') return `updating ${short(l.from)} → ${short(l.to)}`
  return `failed: ${l.result}${l.detail ? ` — ${l.detail}` : ''}`
}

// ─── The scheduler ───────────────────────────────────────────────────────────────────────────

class AutoUpdater {
  /**
   * @param {object} d dependencies — every effect injectable, so tests never touch a real install.
   *   busy():string|null, runningCommit():string|null, runIris(bin,args,timeoutMs):Promise<{code,stdout,stderr}>
   */
  constructor (d = {}) {
    this.paths = d.paths || statePaths()
    this.now = d.now || (() => Date.now())
    this.rand = d.rand || Math.random
    this.setTimer = d.setTimer || ((fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t })
    this.clearTimer = d.clearTimer || clearTimeout
    this.fetchPin = d.fetchPin || (() => fetchPin())
    this.readConfig = d.readConfig || (() => readConfig(path.join(this.paths.irisHome, 'config.json')))
    this.runningCommit = d.runningCommit || (() => null)
    this.install = d.install || (() => installFacts(this.paths.bridge))
    this.busy = d.busy || (() => null)
    this.findIris = d.findIris || (() => findIris())
    this.runIris = d.runIris || runIris
    this.log = d.log || ((s) => console.log(`[auto-update] ${s}`))
    this.platform = d.platform || process.platform
    this.timer = null
    this.failures = 0
    this.checking = false
  }

  state () { return readJson(this.paths.state) || { bad: {} } }
  save (s) { writeJson(this.paths.state, s) }

  record (patch) {
    const s = { ...this.state(), ...patch }
    this.save(s)
    return s
  }

  start () {
    const s = reconcile(this.state(), readJson(this.paths.last), this.runningCommit(), this.now())
    this.save(s)
    if (s.last && s.last.to && s.last.at && (s.last.result === 'updated' || s.last.result === 'adopted' || HARD_FAILURES.has(s.last.result) || s.last.result === 'error')) {
      this.log(`last update: ${describe(s)}`)
    }
    this.schedule(firstDelay(this.rand()))
  }

  stop () {
    if (this.timer) this.clearTimer(this.timer)
    this.timer = null
  }

  schedule (ms) {
    if (this.timer) this.clearTimer(this.timer)
    this.record({ next_check_at: new Date(this.now() + ms).toISOString() })
    this.timer = this.setTimer(() => { this.check().catch((e) => this.log(`check crashed: ${e.message}`)) }, ms)
    return ms
  }

  /** One check. Returns {result, reason, delayMs} and schedules the next one. */
  async check () {
    if (this.checking) return { result: 'skipped', reason: 'a check is already running', delayMs: null }
    this.checking = true
    try {
      const out = await this._check()
      const delayMs = this.schedule(out.delayMs)
      return { ...out, delayMs }
    } finally {
      this.checking = false
    }
  }

  async _check () {
    const now = this.now()
    const at = new Date(now).toISOString()
    const enabled = autoUpdateEnabled(this.readConfig())
    const st = this.state()
    if (st.inflight) {
      const s = reconcile(st, readJson(this.paths.last), this.runningCommit(), now)
      this.save(s)
      if (s.inflight) return { result: 'updating', reason: 'an update is still finishing', delayMs: busyDelay(this.rand()) }
    }
    const running = this.runningCommit()
    if (!enabled) {
      this.record({ enabled: false, last_check_at: at, install: installKind(this.install()), last: { result: 'off', from: running, to: null, detail: 'auto-update is off', at } })
      return { result: 'off', reason: 'auto-update is off', delayMs: nextDelay(this.rand()) }
    }
    let pin
    try {
      pin = await this.fetchPin()
      this.failures = 0
    } catch (e) {
      this.failures++
      const delayMs = backoffDelay(this.failures, e.retryAfterS, this.rand())
      this.log(`could not read the stable pin (${e.message}); next try in ${Math.round(delayMs / MIN)} min`)
      this.record({ enabled: true, last_check_at: at, last: { result: 'error', from: running, to: null, detail: `stable pin: ${e.message}`, at } })
      return { result: 'error', reason: e.message, delayMs }
    }
    const install = this.install()
    const kind = installKind(install)
    // Windows: which scheduled task can restart this daemon (null = none, so it cannot update).
    if (this.platform === 'win32') this.record({ windows_task: install.windowsTask || null })
    const d = decide({ enabled, install, runningCommit: running, pin, bad: this.state().bad, busy: this.busy(), now, platform: this.platform })
    const pinInfo = { commit: pin.commit, published_at: pin.published_at, hold: pin.hold }
    if (d.action !== 'update' && d.action !== 'adopt') {
      if (d.action !== 'none') this.log(`${d.result}: ${d.reason}`)
      // adopt_blocked: why a manifest-less install cannot be adopted HERE — a fact about the machine,
      // not about this check, so the hub can count "stuck" without parsing prose in `detail`.
      this.record({ enabled: true, last_check_at: at, pin: pinInfo, install: kind, adopt_blocked: d.result === 'unsupported' ? d.reason : null, last: { result: d.result, from: running, to: pin.commit, detail: d.reason, at } })
      return { result: d.result, reason: d.reason, delayMs: d.action === 'busy' ? busyDelay(this.rand()) : nextDelay(this.rand()) }
    }
    return this._update(running, pin, pinInfo, at, { adopt: d.action === 'adopt', kind })
  }

  async _update (running, pin, pinInfo, at, { adopt = false, kind = 'manifest' } = {}) {
    const verb = adopt ? 'adoption at' : 'update to'
    const fail = (detail, soft = true) => {
      this.log(`${verb} ${short(pin.commit)} not started: ${detail}`)
      const s = this.state()
      s.bad = s.bad || {}
      if (soft) s.bad[pin.commit] = { status: 'error', at, retry_after: new Date(this.now() + SOFT_RETRY_MS).toISOString() }
      this.save({ ...s, enabled: true, last_check_at: at, pin: pinInfo, install: kind, adopt_blocked: adopt ? detail : null, last: { result: 'error', from: running, to: pin.commit, detail, at } })
      return { result: 'error', reason: detail, delayMs: nextDelay(this.rand()) }
    }
    const bin = this.findIris()
    if (!bin) return fail('the iris CLI was not found (~/.iris/bin)', false)
    const help = await this.runIris(bin, ['daemon', 'update', '--help'], 60000)
    const helpText = `${help.stdout}${help.stderr}`
    if (!cliCanVerify(helpText)) return fail(`${adopt ? 'CLI too old: ' : ''}this iris CLI cannot verify the tarball checksum — update IRIS; will look again`, false)
    if (adopt) {
      // Asked, never assumed: an older CLI silently ignores a flag it does not know, and an
      // adoption without --force is "blocked" for ever, one without --detach-restart kills its
      // own verifier.
      const missing = cliAdoptMissing(helpText)
      if (missing.length) return fail(`CLI too old: its \`iris daemon update\` has no ${missing.join(', ')}, which adopting this install needs — update IRIS; will look again`, false)
    }

    if (adopt) this.log(`adopting this install at ${short(pin.commit)} (no install manifest; stable, published ${pin.published_at || 'unknown'}) — the current copy is kept in bridge.prev`)
    else this.log(`updating ${short(running)} → ${short(pin.commit)} (stable, published ${pin.published_at || 'unknown'})`)
    this.record({ inflight: { from: running, to: pin.commit, started_at: at, ...(adopt ? { adopt: true } : {}) }, last_check_at: at, pin: pinInfo, install: kind, adopt_blocked: null, last: { result: 'updating', from: running, to: pin.commit, detail: adopt ? 'adopting an install that has no manifest' : null, at } })
    const r = await this.runIris(bin, updateArgs(pin, { adopt }), CLI_TIMEOUT_MS)
    let out = null
    try { out = JSON.parse(r.stdout) } catch { /* not JSON: an error before the command ran */ }
    const status = out && out.status
    if (status === 'restart-scheduled') {
      // The helper swaps and restarts in RESTART_DELAY_S; this process is about to be replaced. The
      // next daemon's start() reads the outcome.
      this.log(`swap + restart scheduled; the helper verifies /health within ${HEALTH_TIMEOUT_S}s and rolls back if not`)
      return { result: 'updating', reason: 'restart scheduled', delayMs: busyDelay(this.rand()) }
    }
    const s = this.state()
    delete s.inflight
    s.bad = s.bad || {}
    const detail = (out && out.detail) || `${r.stderr || r.stdout || ''}`.trim().split('\n').slice(-3).join(' / ') || `exit ${r.code}`
    let result = status || 'error'
    if (result === 'updated' && adopt) {
      result = 'adopted'
      s.adopted = { at, to: pin.commit }
      s.install = 'manifest'
    }
    if (result === 'up-to-date' || result === 'updated' || result === 'adopted') delete s.bad[pin.commit]
    else if (HARD_FAILURES.has(result)) s.bad[pin.commit] = { status: result, at, permanent: true }
    else s.bad[pin.commit] = { status: result, at, retry_after: new Date(this.now() + SOFT_RETRY_MS).toISOString() }
    const fine = result === 'up-to-date' || result === 'updated' || result === 'adopted'
    this.save({ ...s, last: { result, from: running, to: pin.commit, detail: fine ? null : detail, at } })
    this.log(`${result}${fine ? '' : `: ${detail}`}`)
    return { result, reason: detail, delayMs: nextDelay(this.rand()) }
  }

  /** For the heartbeat: small, stable keys. */
  report () {
    const s = readJson(this.paths.state)
    if (!s) return null
    return {
      enabled: s.enabled !== false,
      last_check_at: s.last_check_at || null,
      next_check_at: s.next_check_at || null,
      result: s.last ? s.last.result : null,
      from: s.last ? s.last.from || null : null,
      to: s.last ? s.last.to || null : null,
      detail: s.last && s.last.detail ? String(s.last.detail).slice(0, 300) : null,
      stable: s.pin ? s.pin.commit : null,
      // #196152: what this install is ('manifest' | 'none' | 'git'), whether it was ADOPTED (a
      // manifest-less copy replaced by the stable pin) and when, and — if it has no manifest and
      // cannot be adopted here — why. `install: 'none'` with adopt_blocked set is a stuck machine.
      install: s.install || null,
      adopted_at: s.adopted ? s.adopted.at || null : null,
      adopted_to: s.adopted ? s.adopted.to || null : null,
      adopt_blocked: s.adopt_blocked ? String(s.adopt_blocked).slice(0, 300) : null,
      // Windows only (#196152 step 8): the scheduled task the updater restarts the daemon through.
      ...('windows_task' in s ? { windows_task: s.windows_task } : {})
    }
  }
}

/**
 * Windows only: the name of the IRIS scheduled task that starts the daemon, or null. Asked of
 * schtasks.exe (exit 0 = the task exists) — no PowerShell, no shell string, a fixed argv.
 */
function windowsTask ({ run = defaultRun } = {}) {
  for (const name of WINDOWS_TASK_NAMES) {
    const r = run('schtasks.exe', ['/Query', '/TN', name])
    if (r && r.status === 0) return name
  }
  return null
}

function defaultRun (cmd, args) {
  try {
    return require('child_process').spawnSync(cmd, args, { stdio: 'ignore', windowsHide: true, timeout: 15000 })
  } catch {
    return null
  }
}

function installFacts (bridge, self = path.resolve(__dirname, '..'), { platform = process.platform, findTask = windowsTask } = {}) {
  const real = (p) => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
  const facts = {
    git: fs.existsSync(path.join(bridge, '.git')),
    // A manifest that cannot be read (truncated, no commit, no file list) is no manifest: the
    // updater calls that install "unknown" too, and would block it for ever without --force.
    manifest: require('./version-manifest').readManifest(bridge) !== null,
    runsFromBridge: real(self) === real(bridge)
  }
  // Only asked on Windows, where it decides whether a restart is possible at all.
  if (platform === 'win32') facts.windowsTask = findTask()
  return facts
}

/** spawn, never a shell: paths with spaces stay one argument on every OS. */
function runIris (bin, args, timeoutMs) {
  const { spawn } = require('child_process')
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let child
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: process.env })
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: e.message })
      return
    }
    const timer = setTimeout(() => { try { child.kill() } catch {} }, timeoutMs)
    child.stdout.on('data', (b) => { if (stdout.length < 4e6) stdout += b })
    child.stderr.on('data', (b) => { if (stderr.length < 1e6) stderr += b })
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: stderr + e.message }) })
    // 'exit', not 'close': the detached helper `iris daemon update` starts must not hold us open.
    child.on('exit', (code) => { clearTimeout(timer); setTimeout(() => resolve({ code, stdout, stderr }), 50) })
  })
}

module.exports = {
  STABLE_URL,
  INTERVAL_MS,
  INTERVAL_JITTER_MS,
  FIRST_MIN_MS,
  FIRST_MAX_MS,
  BUSY_RETRY_MS,
  HEALTH_TIMEOUT_S,
  firstDelay,
  nextDelay,
  busyDelay,
  backoffDelay,
  autoUpdateEnabled,
  busyReason,
  parsePin,
  fetchPin,
  PinError,
  statePaths,
  findIris,
  updateArgs,
  cliCanVerify,
  cliAdoptMissing,
  installKind,
  reconcile,
  badReason,
  decide,
  describe,
  installFacts,
  windowsTask,
  WINDOWS_TASK_NAMES,
  runIris,
  AutoUpdater
}
