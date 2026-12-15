// `iris hive browser … --watch` (#196736, epic #196732) — a browser a person can WATCH IRIS use.
//
// Without --watch nothing here runs: the browser_agent lane stays the headless `npx agent-browser
// batch` it always was. With it:
//
//   1. HEADED, in a browser that loads extensions. Branded Google Chrome 137+ silently ignores
//      --load-extension (no error, no group, no banner), so the browser is resolved here and never
//      left to chance: Chrome for Testing / Chromium from Playwright's cache, then agent-browser's
//      own Chrome for Testing, then a system Chromium. Branded Chrome is never picked.
//   2. THE IRIS HELPER EXTENSION, staged with its watch parts switched on: every tab goes into a
//      purple "IRIS" tab group, and a content script draws the violet edge, the "IRIS is
//      controlling this browser" pill and the IRIS cursor on every tab
//      (browser-agent/extension/watch-*.js).
//   3. THE CURSOR IS ANNOUNCED, NEVER INFERRED. A page cannot tell IRIS's CDP mouse from the
//      person's real one (same isTrusted, offsets, movementX), and macOS sends a lone mousemove
//      on every Spaces switch — so the overlay follows only what the runner tells it. Before every
//      hover or click the runner resolves the target's centre (`get box`, viewport pixels),
//      posts {irisCursor:{x,y}} into the page, waits ~400 ms for the glide, then acts.
//   4. FAST. The agent-browser binary is called directly (the `npx -y` startup cost 3–6 s a step;
//      a direct call to a running session is ~15 ms), all in one named session, `iris-watch`, so
//      the visible window is separate from the headless default browser and survives between
//      calls until it has been idle for IDLE_MIN.

const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')

const SESSION_NAME = 'iris-watch'
const IDLE_MIN = 10
const GLIDE_MS = 400
const RUNNER = path.join(__dirname, 'browser-watch-run.js')
const EXTENSION_SRC = path.join(__dirname, '..', 'browser-agent', 'extension')

/** Lines that point at an element: verb → the selector is the next word. */
const POINTER_VERBS = new Set(['click', 'dblclick', 'hover', 'check', 'uncheck', 'focus', 'fill', 'type', 'select'])

/** Highest version first: chromium-1223 before chromium-1200, chrome-154.x before chrome-120.x. */
function byVersionDesc (a, b) {
  const num = (s) => String(s).split(/[^0-9]+/).filter(Boolean).map(Number)
  const x = num(a)
  const y = num(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (y[i] || 0) - (x[i] || 0)
    if (d) return d
  }
  return 0
}

function listDir (dir, readdir) {
  try { return readdir(dir) } catch { return [] }
}

/**
 * The browser to watch in: a Chrome for Testing / Chromium that honours --extension.
 * Returns { path, source } or { path: null, reason }.
 */
function resolveBrowser ({ platform = process.platform, home = os.homedir(), env = process.env, readdir = fs.readdirSync, exists = fs.existsSync } = {}) {
  if (env.IRIS_WATCH_BROWSER) {
    return exists(env.IRIS_WATCH_BROWSER) ? { path: env.IRIS_WATCH_BROWSER, source: 'IRIS_WATCH_BROWSER' } : { path: null, reason: `IRIS_WATCH_BROWSER=${env.IRIS_WATCH_BROWSER} does not exist` }
  }
  // Playwright's cache: where `npx playwright install chromium` puts Chrome for Testing.
  const pwRoots = []
  if (env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0') pwRoots.push(env.PLAYWRIGHT_BROWSERS_PATH)
  if (platform === 'darwin') pwRoots.push(path.join(home, 'Library', 'Caches', 'ms-playwright'))
  else if (platform === 'win32') pwRoots.push(path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'ms-playwright'))
  else pwRoots.push(path.join(home, '.cache', 'ms-playwright'))

  const inside = platform === 'darwin'
    ? [
        ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
        ['chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
        ['chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
        ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium']
      ]
    : platform === 'win32'
      ? [['chrome-win64', 'chrome.exe'], ['chrome-win', 'chrome.exe']]
      : [['chrome-linux64', 'chrome'], ['chrome-linux', 'chrome']]

  for (const root of pwRoots) {
    // chromium-<n> only: chromium_headless_shell-<n> has no window to watch.
    const dirs = listDir(root, readdir).filter(d => /^chromium-\d+$/.test(d)).sort(byVersionDesc)
    for (const d of dirs) {
      for (const parts of inside) {
        const p = path.join(root, d, ...parts)
        if (exists(p)) return { path: p, source: 'playwright' }
      }
    }
  }

  // agent-browser's own download (`agent-browser install`) is Chrome for Testing too.
  const abRoot = path.join(home, '.agent-browser', 'browsers')
  for (const d of listDir(abRoot, readdir).filter(x => /^chrome-[\d.]+$/.test(x)).sort(byVersionDesc)) {
    const candidates = platform === 'darwin'
      ? [path.join(abRoot, d, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')]
      : platform === 'win32' ? [path.join(abRoot, d, 'chrome.exe')] : [path.join(abRoot, d, 'chrome')]
    for (const p of candidates) if (exists(p)) return { path: p, source: 'agent-browser' }
  }

  // A system Chromium (never branded Google Chrome: it ignores --load-extension since 137).
  const system = platform === 'darwin'
    ? ['/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing']
    : platform === 'win32' ? [] : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium']
  for (const p of system) if (exists(p)) return { path: p, source: 'system' }

  return {
    path: null,
    reason: 'no Chrome for Testing or Chromium on this machine (branded Google Chrome ignores the IRIS extension). Install one: npx playwright install chromium'
  }
}

/** The agent-browser binary itself, so a step costs a call, not an `npx -y` start. null → use npx. */
function resolveAgentBrowser ({ platform = process.platform, arch = process.arch, home = os.homedir(), env = process.env, readdir = fs.readdirSync, exists = fs.existsSync, stat = fs.statSync } = {}) {
  if (env.AGENT_BROWSER_BIN && exists(env.AGENT_BROWSER_BIN)) return env.AGENT_BROWSER_BIN
  const native = `agent-browser-${platform === 'win32' ? 'win32' : platform}-${arch}${platform === 'win32' ? '.exe' : ''}`
  // On PATH (a global install). On Windows the PATH entry is a .cmd shim that needs a shell, so
  // only the native binary in npm's cache is used there.
  if (platform !== 'win32') {
    for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
      const p = path.join(dir, 'agent-browser')
      if (exists(p)) return p
    }
  }
  // npm's npx cache — where every earlier `npx -y agent-browser` left it. Newest first.
  const npxRoot = path.join(env.npm_config_cache || (platform === 'win32' ? path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'npm-cache') : path.join(home, '.npm')), '_npx')
  const found = []
  for (const d of listDir(npxRoot, readdir)) {
    const p = path.join(npxRoot, d, 'node_modules', 'agent-browser', 'bin', native)
    if (!exists(p)) continue
    let mtime = 0
    try { mtime = stat(p).mtimeMs } catch {}
    found.push({ p, mtime })
  }
  found.sort((a, b) => b.mtime - a.mtime)
  return found.length ? found[0].p : null
}

/** Copy the IRIS helper extension with its watch parts on. Same id (the manifest `key` is kept). */
function stageWatchExtension (dir, { src = EXTENSION_SRC, token = crypto.randomBytes(32).toString('hex') } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const manifest = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8'))
  manifest.content_scripts = [{ matches: ['<all_urls>'], js: ['watch-overlay.js'], run_at: 'document_start', all_frames: true }]
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  for (const f of ['iris-sw.js', 'groups-core.js', 'watch-groups.js', 'watch-overlay.js']) fs.copyFileSync(path.join(src, f), path.join(dir, f))
  fs.writeFileSync(path.join(dir, 'token.js'), `self.IRIS_SESSION_TOKEN = ${JSON.stringify(token)}\n`, { mode: 0o600 })
  // The service worker reads this to turn on the IRIS tab group (iris-sw.js).
  fs.writeFileSync(path.join(dir, 'watch.js'), 'self.IRIS_WATCH = true\n')
  return dir
}

/** Is a person able to see a window here? Linux needs a display; macOS and Windows have one. */
function hasDisplay ({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'linux') return true
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)
}

/**
 * The plan browser-watch-run.js runs for a one-shot `iris hive browser … --watch` job.
 * Throws an Error whose message is the plain answer (no browser that can show IRIS, no display).
 */
function prepare (lines, { home = os.homedir(), version = 'latest', bail = true, env = process.env, platform = process.platform, resolve = resolveBrowser, resolveBin = resolveAgentBrowser, stage = stageWatchExtension } = {}) {
  if (!hasDisplay({ platform, env })) {
    // agent-browser can start its own virtual display on Linux, but nobody can watch that.
    throw new Error('--watch needs a screen: this machine has no display (DISPLAY is not set). Run it on a machine someone is looking at, or drop --watch.')
  }
  const browser = resolve({ platform, home, env })
  if (!browser.path) throw new Error(`--watch: ${browser.reason}`)
  const extensionDir = stage(path.join(home, '.iris', 'browser-watch', 'extension'))
  return {
    watch: true,
    session_name: SESSION_NAME,
    extension_dir: extensionDir,
    executable_path: browser.path,
    browser_source: browser.source,
    ab_bin: resolveBin({ platform, home, env }),
    version,
    bail,
    idle_timeout_ms: IDLE_MIN * 60_000,
    glide_ms: GLIDE_MS,
    lines
  }
}

/** agent-browser flags every call in a watch run carries. */
function watchFlags (plan) {
  const out = ['--session', plan.session_name, '--headed']
  if (plan.executable_path) out.push('--executable-path', plan.executable_path)
  if (plan.extension_dir) out.push('--extension', plan.extension_dir)
  if (plan.idle_timeout_ms) out.push('--idle-timeout', String(plan.idle_timeout_ms))
  return out
}

/** Words of a command line, with "double quoted" and 'single quoted' runs kept together. */
function words (line) {
  const out = []
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(line))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] !== undefined ? m[2] : m[3])
  return out
}

/** The selector a line points at (click/hover/fill …), or null when it points at nothing. */
function pointerTarget (line) {
  const w = words(String(line || '').trim())
  if (w.length < 2) return null
  if (!POINTER_VERBS.has(w[0].toLowerCase())) return null
  return w[1] || null
}

/** The page script that moves the IRIS cursor: a postMessage the overlay listens for. */
function announceScript (x, y) {
  const n = (v) => Math.round(Number(v) * 10) / 10
  return `window.postMessage({irisCursor:{x:${n(x)},y:${n(y)}}},'*')`
}

/** Centre of agent-browser's `--json get box` answer, or null. */
function centreOf (out) {
  let j = null
  try { j = JSON.parse(String(out || '').trim().split('\n').filter(Boolean).pop() || '') } catch { return null }
  const d = j && j.success !== false && j.data
  if (!d || ![d.x, d.y, d.width, d.height].every(v => Number.isFinite(Number(v)))) return null
  return { x: Number(d.x) + Number(d.width) / 2, y: Number(d.y) + Number(d.height) / 2 }
}

/**
 * Point the IRIS cursor at `selector`: scroll it into view, read its box, post the centre, wait for
 * the glide. Never throws — a cursor that cannot be placed must not cost the step itself.
 */
async function announce (plan, selector, deps) {
  await deps.ab(plan, ['scrollintoview', selector])
  const box = await deps.ab(plan, ['--json', 'get', 'box', selector])
  const c = box.code === 0 ? centreOf(box.out) : null
  if (!c) return false
  await deps.ab(plan, ['eval', announceScript(c.x, c.y)])
  await deps.sleep(plan.glide_ms == null ? GLIDE_MS : plan.glide_ms)
  return true
}

/**
 * Run the lines in the watch browser: runs of plain lines go as one `batch`; every line that
 * points at an element is announced first, then run on its own.
 */
async function runLines (plan, lines, deps) {
  const bail = plan.bail === false ? [] : ['--bail']
  let pending = []
  const flush = async () => {
    if (!pending.length) return 0
    const r = await deps.ab(plan, ['batch'].concat(bail).concat(pending), { stream: true })
    pending = []
    return r.code
  }
  for (const raw of lines) {
    const line = String(raw || '').trim()
    if (!line) continue
    const target = pointerTarget(line)
    if (!target) { pending.push(line); continue }
    const code = await flush()
    if (code !== 0 && plan.bail !== false) return code
    await announce(plan, target, deps)
    const r = await deps.ab(plan, ['batch'].concat(bail).concat([line]), { stream: true })
    if (r.code !== 0 && plan.bail !== false) return r.code
  }
  return flush()
}

module.exports = {
  SESSION_NAME,
  IDLE_MIN,
  GLIDE_MS,
  RUNNER,
  POINTER_VERBS,
  resolveBrowser,
  resolveAgentBrowser,
  stageWatchExtension,
  hasDisplay,
  prepare,
  watchFlags,
  words,
  pointerTarget,
  announceScript,
  centreOf,
  announce,
  runLines,
  byVersionDesc
}
