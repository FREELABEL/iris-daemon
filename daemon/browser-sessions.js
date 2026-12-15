// `iris hive browser session start|send|list|end` (#196662 B9) and tab groups (B13) — the node side.
//
// A SESSION IS ITS OWN BROWSER. B1's one-shot jobs share agent-browser's default session on this
// machine (one browser, kept up between jobs). A session gets a NAMED agent-browser session
// (`--session iris-<id>`), which agent-browser runs as a separate browser with its own cookies, tabs
// and refs — so two jobs never fight over the same tab, and a session's sign-ins never leak into
// another session or into the default browser.
//
// The registry (~/.iris/browser-sessions/registry.json, owner-only) is the ONLY way a job reaches a
// session: a `send` names an id; an id that is not in the registry is refused, and so is one that
// another IRIS user started. A job can never pick an agent-browser session name itself.
//
// TAB GROUPS ride on the session: its browser is launched with the IRIS helper extension
// (browser-agent/extension), copied into the session's own folder with a token.js that holds a
// random token made for this session only. The runner (browser-session-run.js) hands that token to
// the extension over the browser's DevTools connection; nothing else knows it. See groups-core.js.
//
// IDLE. A session nobody has used for idle_min (default 15) is closed by sweep(), which the daemon
// runs every minute; agent-browser's own --idle-timeout (idle_min + 5) is the backstop if this
// daemon is down. The heartbeat reports open sessions (ids and times only, at most MAX_REPORTED) so
// `iris hive browser session list` works from any machine.

const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')

const ID_RE = /^bs[0-9a-f]{12}$/
const DEFAULT_IDLE_MIN = 15
const MAX_IDLE_MIN = 120
const MAX_SESSIONS = 5
const MAX_REPORTED = 10
const EXTENSION_SRC = path.join(__dirname, '..', 'browser-agent', 'extension')
/** The helper extension's id, fixed by the `key` in its manifest. */
const EXTENSION_ID = 'adgiagcecdnikobgieeikeocedmlmnnd'
const RUNNER = path.join(__dirname, 'browser-session-run.js')

function rootDir (home = os.homedir()) { return path.join(home, '.iris', 'browser-sessions') }
function registryFile (home) { return path.join(rootDir(home), 'registry.json') }
function sessionDir (id, home) { return path.join(rootDir(home), id) }
function agentSessionName (id) { return `iris-${id}` }

function load (home) {
  try {
    const r = JSON.parse(fs.readFileSync(registryFile(home), 'utf8'))
    return r && typeof r === 'object' && r.sessions && typeof r.sessions === 'object' ? r : { sessions: {} }
  } catch { return { sessions: {} } }
}

function save (reg, home) {
  const dir = rootDir(home)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = registryFile(home)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

function update (fn, home) {
  const reg = load(home)
  const out = fn(reg)
  save(reg, home)
  return out
}

function idleMin (v) {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_IDLE_MIN
  return Math.min(MAX_IDLE_MIN, Math.max(1, n))
}

function sameUser (a, b) {
  return String(a == null ? '' : a) === String(b == null ? '' : b)
}

// ── Group steps (B13) ────────────────────────────────────────────────────────────────────────

const GROUP_VERBS = ['new', 'add', 'collapse', 'expand', 'list', 'close']
const COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']

/** Words, with "double quoted" runs kept together. */
function words (line) {
  const out = []
  const re = /"([^"]*)"|(\S+)/g
  let m
  while ((m = re.exec(line))) out.push(m[1] !== undefined ? m[1] : m[2])
  return out
}

/**
 * `group new "<name>" [color] [t1 t2…]` · `group add "<name>" [t1…]` · `group collapse|expand|close "<name>"` ·
 * `group list`. No tab ids = the active tab. Returns {op} or {error}. The CLI and the cloud copy
 * (fl-iris-api HiveBrowserJob) check the same grammar before sending.
 */
function parseGroupLine (line) {
  const w = words(String(line || '').trim())
  if ((w[0] || '').toLowerCase() !== 'group') return { error: 'not a group step' }
  const verb = (w[1] || '').toLowerCase()
  if (!GROUP_VERBS.includes(verb)) return { error: `"group ${w[1] || ''}": use group new | add | collapse | expand | list | close` }
  if (verb === 'list') return { op: { verb } }
  const name = (w[2] || '').trim()
  if (!name) return { error: `group ${verb} needs a name, e.g. group ${verb} "Research"` }
  if (name.length > 80) return { error: 'a group name is at most 80 characters' }
  let rest = w.slice(3)
  let color = null
  if (verb === 'new' && rest.length && COLORS.includes(rest[0].toLowerCase())) { color = rest[0].toLowerCase(); rest = rest.slice(1) }
  if (verb !== 'new' && verb !== 'add' && rest.length) return { error: `group ${verb} takes only a name` }
  for (const t of rest) if (!/^t\d+$/i.test(t)) return { error: `"${t}" is not a tab id (t2) — list them: tab list` }
  return { op: { verb, name, ...(color ? { color } : {}), tabs: rest.map(t => t.toLowerCase()) } }
}

const isGroupLine = (l) => /^group(\s|$)/i.test(String(l || '').trim())

// ── Lifecycle ────────────────────────────────────────────────────────────────────────────────

/** Copy the helper extension into the session's folder, with this session's token. */
function stageExtension (dir, token, { src = EXTENSION_SRC } = {}) {
  const ext = path.join(dir, 'extension')
  fs.mkdirSync(ext, { recursive: true, mode: 0o700 })
  for (const f of ['manifest.json', 'iris-sw.js', 'groups-core.js']) fs.copyFileSync(path.join(src, f), path.join(ext, f))
  fs.writeFileSync(path.join(ext, 'token.js'), `self.IRIS_SESSION_TOKEN = ${JSON.stringify(token)}\n`, { mode: 0o600 })
  return ext
}

/**
 * What a browser_agent task with config.hive_browser.session runs: the plan the runner reads.
 * Throws an Error whose message is the plain answer for the person (unknown id, someone else's,
 * too many open) — nothing is run then.
 *
 * `lines` are the agent-browser lines the lane already built (sign-in seeding included).
 */
function prepare (task, lines, { home = os.homedir(), now = Date.now(), version = 'latest', bail = true, extensionSrc = EXTENSION_SRC, randomHex = (n) => crypto.randomBytes(n).toString('hex'), watchOpts = {} } = {}) {
  const hb = (task && task.config && task.config.hive_browser) || {}
  const s = hb.session || {}
  const op = String(s.op || '')
  const userId = task && task.user_id != null ? task.user_id : null
  if (!['start', 'send', 'end'].includes(op)) throw new Error(`unknown session step "${op}" (start, send, end)`)

  const reg = load(home)
  let id
  let entry
  if (op === 'start') {
    const mine = Object.values(reg.sessions).filter(e => sameUser(e.user_id, userId))
    if (mine.length >= MAX_SESSIONS) {
      throw new Error(`${mine.length} browser sessions are already open on this machine (the limit is ${MAX_SESSIONS}). End one: iris hive browser session end <id>`)
    }
    id = `bs${randomHex(6)}`
    const dir = sessionDir(id, home)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const token = randomHex(32)
    // #196736: `session start --watch` — a visible browser with the IRIS group, banner and cursor.
    // Decided once, at start: the session's browser is launched headed or it is not.
    let watchPlan = null
    if (hb.watch === true) {
      const watch = require('./browser-watch')
      try {
        watchPlan = watch.prepare([], {
          home,
          ...watchOpts,
          stage: (_d) => watch.stageWatchExtension(path.join(dir, 'extension'), { src: extensionSrc, token })
        })
      } catch (e) {
        fs.rmSync(dir, { recursive: true, force: true })
        throw e
      }
    }
    const ext = watchPlan ? watchPlan.extension_dir : stageExtension(dir, token, { src: extensionSrc })
    entry = {
      id,
      name: agentSessionName(id),
      user_id: userId,
      created_at: new Date(now).toISOString(),
      last_used_at: new Date(now).toISOString(),
      idle_min: idleMin(s.idle_min),
      site: hb.site || null,
      extension_dir: ext,
      token,
      ...(watchPlan ? { watch: true, executable_path: watchPlan.executable_path, ab_bin: watchPlan.ab_bin } : {})
    }
    reg.sessions[id] = entry
    save(reg, home)
  } else {
    id = String(s.id || '')
    if (!ID_RE.test(id)) throw new Error(`"${id}" is not a browser session id (bs + 12 letters/digits) — see: iris hive browser session list`)
    entry = reg.sessions[id]
    if (!entry) throw new Error(`No browser session ${id} on this machine — it ended or went idle. Start one: iris hive browser session start --node <machine>`)
    if (!sameUser(entry.user_id, userId)) throw new Error(`Browser session ${id} belongs to someone else`)
    if (op === 'send') {
      entry.last_used_at = new Date(now).toISOString()
      save(reg, home)
    }
  }

  const plan = {
    op,
    id,
    session_name: entry.name,
    extension_dir: entry.extension_dir,
    extension_id: EXTENSION_ID,
    token: entry.token,
    version,
    bail,
    idle_timeout_ms: (entry.idle_min + 5) * 60_000,
    lines: op === 'end' ? [] : (op === 'start' && !lines.length ? ['tab list'] : lines),
    home,
    ...(entry.watch ? { watch: true, executable_path: entry.executable_path, ab_bin: entry.ab_bin || null, glide_ms: require('./browser-watch').GLIDE_MS } : {})
  }
  return { plan, entry }
}

/** Remove a session from the registry and delete its folder (extension copy + token). */
function remove (id, { home = os.homedir() } = {}) {
  if (!ID_RE.test(String(id))) return false
  const had = update(reg => { const h = Boolean(reg.sessions[id]); delete reg.sessions[id]; return h }, home)
  try { fs.rmSync(sessionDir(id, home), { recursive: true, force: true }) } catch {}
  return had
}

function touch (id, { home = os.homedir(), now = Date.now() } = {}) {
  update(reg => { if (reg.sessions[id]) reg.sessions[id].last_used_at = new Date(now).toISOString() }, home)
}

function lockFile (id, home) { return path.join(sessionDir(id, home), 'run.lock') }

/** Is a step list running in this session right now (a live process holds its lock)? */
function isBusy (id, { home = os.homedir(), alive = pidAlive } = {}) {
  try {
    const pid = Number(fs.readFileSync(lockFile(id, home), 'utf8'))
    return Number.isInteger(pid) && pid > 0 && alive(pid)
  } catch { return false }
}

function pidAlive (pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

/** One step list at a time per session. Returns a release function, or throws "busy". */
function acquire (id, { home = os.homedir(), alive = pidAlive, pid = process.pid } = {}) {
  const file = lockFile(id, home)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600)
      fs.writeSync(fd, String(pid))
      fs.closeSync(fd)
      return () => { try { fs.unlinkSync(file) } catch {} }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      if (isBusy(id, { home, alive })) throw new Error(`Browser session ${id} is busy with another step list. Try again when it finishes.`)
      try { fs.unlinkSync(file) } catch {}
    }
  }
  throw new Error(`Browser session ${id} is busy`)
}

/**
 * Close sessions idle longer than their idle_min. `close(entry)` ends the browser (async, best
 * effort); a busy session is never closed under a running step list.
 */
function sweep ({ home = os.homedir(), now = Date.now(), close = () => {}, alive = pidAlive } = {}) {
  const reg = load(home)
  const closed = []
  for (const e of Object.values(reg.sessions)) {
    const last = Date.parse(e.last_used_at || e.created_at || '') || 0
    if (now - last <= idleMin(e.idle_min) * 60_000) continue
    if (isBusy(e.id, { home, alive })) continue
    try { close(e) } catch {}
    remove(e.id, { home })
    closed.push(e.id)
  }
  return closed
}

/** For the heartbeat: open sessions, ids and times only — never the token or what is on the page. */
function report ({ home = os.homedir(), now = Date.now() } = {}) {
  const reg = load(home)
  return Object.values(reg.sessions)
    .filter(e => ID_RE.test(String(e.id)))
    .sort((a, b) => String(b.last_used_at).localeCompare(String(a.last_used_at)))
    .slice(0, MAX_REPORTED)
    .map(e => {
      const last = Date.parse(e.last_used_at || '') || now
      return {
        id: e.id,
        created_at: e.created_at,
        last_used_at: e.last_used_at,
        idle_min: idleMin(e.idle_min),
        closes_at: new Date(last + idleMin(e.idle_min) * 60_000).toISOString(),
        ...(e.site ? { site: e.site } : {})
      }
    })
}

/** The agent-browser argv (after `npx -y agent-browser@<v>`) every call in a session starts with. */
function sessionFlags (plan) {
  const flags = ['--session', plan.session_name, '--extension', plan.extension_dir, '--idle-timeout', String(plan.idle_timeout_ms)]
  // #196736: a watched session's browser is visible, in a browser that loads the extension.
  if (plan.watch) {
    flags.push('--headed')
    if (plan.executable_path) flags.push('--executable-path', plan.executable_path)
  }
  return flags
}

module.exports = {
  ID_RE,
  DEFAULT_IDLE_MIN,
  MAX_IDLE_MIN,
  MAX_SESSIONS,
  MAX_REPORTED,
  EXTENSION_ID,
  EXTENSION_SRC,
  RUNNER,
  COLORS,
  rootDir,
  sessionDir,
  agentSessionName,
  load,
  prepare,
  remove,
  touch,
  acquire,
  isBusy,
  sweep,
  report,
  sessionFlags,
  parseGroupLine,
  isGroupLine,
  stageExtension,
  idleMin
}
