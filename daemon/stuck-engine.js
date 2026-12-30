'use strict'

/**
 * An IRIS Desktop engine that is alive but has stopped answering, and closing the one kind nothing
 * else will (#198122).
 *
 * With the IRIS window open, the app itself replaces a hung engine: three missed health checks, about
 * 45 s (iris-opencode engine_supervisor.rs). When the window is gone and the engine is left behind,
 * nobody does. Found on a real Mac on 2026-12-29: up five days, one core at 100%, answering nothing,
 * so that computer could not be opened from anywhere.
 *
 * So only a LEFTOVER is ever closed: the process Desktop itself recorded, still the installed app's
 * own engine binary, its parent gone, and no IRIS window running. Mac and Windows.
 */

const http = require('http')
const path = require('path')
const os = require('os')
const { execFile } = require('child_process')
const { desktopEnginePid } = require('../lib/engine-auth')
const { windowsFolders } = require('./desktop-launch')

/** Silent this long, over at least this many checks in a row, before an engine counts as stuck. */
const STUCK_AFTER_MS = 60_000
const STUCK_MISSES = 3
/** No check for this long (the computer slept): what came before says nothing about now. */
const STALE_MS = 120_000
const PROBE_TIMEOUT_MS = 3000

/** Any HTTP answer at all means alive: a 401 is an engine that is working. */
function probe ({ base, authorization }) {
  return new Promise((resolve) => {
    const req = http.get(`${base}/global/health`, { headers: { authorization }, agent: false }, (res) => { res.resume(); done(true) })
    const timer = setTimeout(() => done(false), PROBE_TIMEOUT_MS)
    function done (ok) { clearTimeout(timer); resolve(ok); req.destroy() }
    req.on('error', () => done(false))
  })
}

/** How long the engine published now has been silent. A new engine (another port or password) starts clean. */
class EngineWatch {
  constructor ({ engine, now = () => Date.now(), ask = probe }) {
    Object.assign(this, { engine, now, ask })
    this.reset(null)
  }

  reset (key) { Object.assign(this, { key, since: null, misses: 0, at: null }) }

  /** One check at a time; everyone asking meanwhile gets that one's result. */
  check () {
    this.running ||= this._check().finally(() => { this.running = null })
    return this.running
  }

  async _check () {
    const e = this.engine()
    if (!e) return this.reset(null)
    const key = e.base + e.authorization
    const t = this.now()
    if (key !== this.key || (this.at !== null && t - this.at > STALE_MS)) this.reset(key)
    const ok = await this.ask(e)
    if (ok) return this.reset(key)
    this.at = t
    this.since ??= t
    this.misses++
  }

  silent () { return this.misses > 0 && !!this.engine() }
  /** Missed several in a row: one miss is a busy engine, and its page load should still be tried. */
  gone () { return this.silent() && this.misses >= STUCK_MISSES }
  stuck () { return this.gone() && this.now() - this.since >= STUCK_AFTER_MS }
}

const run = (cmd, args, timeout) => new Promise((resolve) => {
  execFile(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 32 << 20, windowsHide: true }, (err, out) => resolve(err ? '' : out))
})

// Every process as { pid, ppid, exe, name, started }. An unreadable list is [], so nothing is closed.
const listMac = async () => String(await run('/bin/ps', ['-axo', 'pid=,ppid=,comm='], 5000)).split('\n')
  .map((l) => /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(l)).filter(Boolean)
  .map(([, pid, ppid, exe]) => ({ pid: Number(pid), ppid: Number(ppid), exe, name: path.posix.basename(exe) }))

// Started as a plain number: PowerShell 5.1 and 7 write dates differently. A second or more, so
// DesktopState never makes a page wait on it.
const WIN_PS = "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p=$_.ProcessId; pp=$_.ParentProcessId; n=$_.Name; e=$_.ExecutablePath; s=$(if ($_.CreationDate) { [string]$_.CreationDate.ToUniversalTime().Ticks } else { '' }) } } | ConvertTo-Json -Compress"
const listWindows = async () => {
  let rows
  try { rows = JSON.parse(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_PS], 20_000)) } catch { return [] }
  return [].concat(rows).filter((r) => r && Number.isSafeInteger(r.p))
    .map((r) => ({ pid: r.p, ppid: Number(r.pp), exe: r.e || null, name: r.n || '', started: r.s ? BigInt(r.s) : null }))
}

/** The pid of a leftover engine safe to close, or null. */
async function leftoverEngine ({ home = os.homedir(), platform = process.platform, env = process.env, list = platform === 'win32' ? listWindows : listMac, pidOf = desktopEnginePid } = {}) {
  const win = platform === 'win32'
  if (!win && platform !== 'darwin') return null
  const pid = pidOf(home)
  if (!Number.isSafeInteger(pid) || pid <= 1) return null
  const rows = await list()
  // Windows paths and names have no case; a Mac's are compared as they are.
  const same = win ? (s) => String(s).toLowerCase() : String
  const dirs = win
    ? windowsFolders(env).map((d) => d + '\\')
    : ['/Applications/IRIS.app', path.posix.join(home, 'Applications', 'IRIS.app')].map((d) => `${d}/Contents/MacOS/`)
  const isOurs = (r, file) => !!r.exe && dirs.some((d) => same(r.exe) === same(d + file))
  const mine = rows.find((r) => r.pid === pid)
  if (!mine || !isOurs(mine, win ? 'iris-cli.exe' : 'iris-cli')) return null
  if (win) {
    // Windows never re-parents: the parent is gone when nothing has its pid, or when what has it
    // started after this engine did (the number was used again). Unknown start times: leave it alone.
    const parent = rows.find((r) => r.pid === mine.ppid)
    if (parent && !(parent.started && mine.started && parent.started > mine.started)) return null
    // The IRIS command line is iris.exe too, somewhere else. One whose path cannot be read (another
    // person's, or run as administrator) may be the app, so it counts as the app.
    if (rows.some((r) => isOurs(r, 'IRIS.exe') || (!r.exe && same(r.name) === 'iris.exe'))) return null
  } else {
    if (mine.ppid !== 1) return null
    if (rows.some((r) => isOurs(r, 'IRIS'))) return null
  }
  return pid
}

/** Close it: asked first, forced after `waitMs` (Windows has no asking: the first signal ends it). `find` is run again before each signal. True once gone. */
async function closeLeftover ({ find = leftoverEngine, kill = process.kill.bind(process), waitMs = 5000, stepMs = 200 } = {}) {
  const pid = await find()
  if (!pid) return false
  const gone = async () => {
    for (let t = 0; t < waitMs; t += stepMs) {
      try { kill(pid, 0) } catch (e) { return e.code === 'ESRCH' }
      await new Promise((resolve) => setTimeout(resolve, stepMs))
    }
    return false
  }
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    if (signal === 'SIGKILL' && await find() !== pid) return false
    try { kill(pid, signal) } catch (e) { return e.code === 'ESRCH' }
    if (await gone()) return true
  }
  return false
}

module.exports = { EngineWatch, probe, listMac, listWindows, leftoverEngine, closeLeftover, STUCK_AFTER_MS, STUCK_MISSES, STALE_MS }
