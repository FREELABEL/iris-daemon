'use strict'

/**
 * computer_use — drive a desktop app through Cua Driver, on THIS node (#187922, GAP K).
 *
 * WHY THIS EXISTS. A Hive agent got a shell; GUI control existed only for browsers and Electron,
 * so an agent could not use the app the work is actually in. Cua Driver and Lume are MIT
 * (github.com/trycua/cua, LICENSING.md) and run on the machine whose desktop they drive — no
 * relay, so no third party sees the screen. We drive them; we do not write our own driver, and we
 * do not use Cua Spaces (FSL-1.1-MIT, hosted relay) — which also rules out the trycua/cua-xfce
 * image, because it runs cua-spacesd. See docs/computer-use.md for install steps.
 *
 * Task shape (fl-iris-api validates the same, app/Services/Hive/ComputerUseTask.php):
 *   config.desktop  host | macos | linux   (no default: driving a real desktop is a choice)
 *   config.steps    [{ tool, args }]       tools from the Cua Driver contract, allowlisted
 *   config.agent_id / config.run_id        the kill switch and the live view this task answers to
 *
 * Every step ASKS FIRST: POST …/steps {phase:'tool_call'} → {continue}. The answer is the kill
 * switch (#187908 AgentRunGate, or a cancel), so a paused agent stops between clicks, not after
 * the script. The same call feeds the run's live view (#187921). If the cloud cannot be reached
 * the task STOPS — a kill switch that a network blip bypasses is not one.
 *
 * PHI (#187918): a PHI task's screens never leave the node. Images in a tool result are written to
 * the task directory and stripped from everything sent; `upload` is never called; step events
 * carry tool names and argument SHAPES only, for every task.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile, spawn } = require('child_process')
const { isPhiTask } = require('../lib/phi-task')

// Cua Driver contract 0.8.0 (libs/cua-driver/contract/manifest.json), minus escalate_session
// (widens permissions mid-run) and the agent-cursor cosmetics. Same list as the server.
const TOOLS = new Set([
  'list_apps', 'list_windows', 'get_window_state', 'get_desktop_state', 'get_screen_size',
  'get_cursor_position', 'verify_state', 'click', 'drag', 'scroll', 'move_cursor', 'type_text',
  'press_key', 'hotkey', 'invoke_menu', 'set_window_frame', 'clipboard_read', 'clipboard_write',
  'start_session', 'end_session', 'get_session', 'get_session_state',
  // #196910 (CU-9): bring a window to the front. Cua Driver has no focus tool (hotkey and type_text
  // act on the foreground app), so `iris computer focus` needed one. Mirrored on the server.
  'focus_window'
])
const DESKTOPS = new Set(['host', 'macos', 'linux'])
const MAX_STEPS = 200
const RESULT_CAP = 20000 // chars of JSON per step result sent back
const INLINE_CAP = 6 * 1024 * 1024 // base64 chars of screenshots inside one result
const { stepPoint } = require('./screen-overlay')
const IMAGE_KEY = /^(screenshot|screenshots|image|images|png|image_base64|frame|recording)$/i

/**
 * Both Cua Driver and Lume send pseudonymous telemetry to PostHog BY DEFAULT (cua-driver docs
 * "Keep it running" § telemetry; libs/lume/README.md § Telemetry). The ticket's bar is "no
 * traffic leaves our nodes", so every process we start gets every documented off switch.
 */
function quietEnv (base = process.env) {
  return {
    ...base,
    DO_NOT_TRACK: '1',
    CUA_TELEMETRY: '0',
    CUA_DRIVER_RS_TELEMETRY_ENABLED: 'false',
    LUME_TELEMETRY_ENABLED: 'false'
  }
}

/** Returns { desktop, steps } or throws with a message the caller can act on. */
function validate (config = {}) {
  if (!DESKTOPS.has(config.desktop)) {
    throw new Error(`computer_use needs config.desktop: one of ${[...DESKTOPS].join(', ')}`)
  }
  const steps = config.steps
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_STEPS) {
    throw new Error(`computer_use needs config.steps: 1-${MAX_STEPS} {tool, args} steps`)
  }
  steps.forEach((s, i) => {
    if (!s || !TOOLS.has(s.tool)) throw new Error(`computer_use step ${i}: tool "${s && s.tool}" is not allowed. Allowed: ${[...TOOLS].join(', ')}`)
    if (s.args !== undefined && (typeof s.args !== 'object' || s.args === null || Array.isArray(s.args))) {
      throw new Error(`computer_use step ${i}: args must be an object`)
    }
  })
  return { desktop: config.desktop, steps }
}

/** Key → type name. What the live view shows; never the values (typed text can be a chart note). */
function shapes (args = {}) {
  const out = {}
  for (const [k, v] of Object.entries(args || {})) {
    out[k] = v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v
  }
  return out
}

/** Pull every image out of a tool result: [cleanResult, images[{key, data}]]. Recursive. */
function splitImages (value, images = [], trail = '') {
  if (Array.isArray(value)) return [value.map((v, i) => splitImages(v, images, `${trail}[${i}]`)[0]), images]
  if (!value || typeof value !== 'object') return [value, images]
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    // MCP content blocks put pictures in {type:'image', data}; named keys are the other shape.
    if (IMAGE_KEY.test(k) || (k === 'data' && value.type === 'image')) {
      images.push({ key: `${trail}.${k}`, data: v })
      out[k] = '[kept on node]'
    } else {
      out[k] = splitImages(v, images, `${trail}.${k}`)[0]
    }
  }
  return [out, images]
}

function run (cmd, args, { timeoutMs = 60000, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: quietEnv() }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${cmd} ${args[0] || ''} failed: ${String(stderr || err.message).trim().slice(-400)}`))
      resolve(String(stdout))
    })
    if (input !== undefined) { child.stdin.end(input) }
  })
}

function parseJson (text) {
  try { return JSON.parse(text) } catch { return { raw: String(text).slice(0, 2000) } }
}

/**
 * The adapter: { start(), call(tool, args) → result, stop() }. Three real targets plus whatever a
 * test injects. Commands are the documented ones (cua.ai/docs/cua-driver quickstart and "Run in a
 * VM or over SSH"): `cua-driver call <tool> '<json>'`, `lume clone|run|get --format json|stop`.
 */
function createDriver (desktop, config = {}, { exec = run, screen = machineScreen() } = {}) {
  const callArgs = (tool, args) => ['call', tool, JSON.stringify(args || {})]

  // An IRIS machine built with DESKTOP=1 (#196094) has its own screen (:99) and no Cua Driver. Its
  // screen tools (machine/rootfs/screen-mcp.js, xdotool + scrot) use the same tool names, so a
  // `host` task drives that screen, where the owner can watch it. Cua Driver wins where installed.
  if (desktop === 'host' && screen && !onPath('cua-driver')) {
    // The pill and the IRIS cursor (#196910), unless the caller asked for an unmarked run.
    const overlay = config.watch === false ? undefined : require('./screen-overlay').createOverlay()
    return screenDriver(screen, { overlay })
  }

  if (desktop === 'host') {
    return {
      start: async () => {},
      call: async (tool, args) => parseJson(await exec('cua-driver', callArgs(tool, args))),
      stop: async () => {}
    }
  }

  if (desktop === 'macos') {
    // A throwaway clone of a prepared base VM (driver installed, permissions granted — grants
    // survive a clone while CuaDriver.app keeps its release signature). Reached over SSH on the
    // host's own VM network: the screen never crosses a relay.
    const base = config.vm_base || process.env.IRIS_CUA_LUME_BASE || 'iris-cua-base'
    const vm = `iris-cu-${Date.now().toString(36)}`
    let ip = null
    let runner = null
    return {
      start: async () => {
        await exec('lume', ['clone', base, vm], { timeoutMs: 10 * 60000 })
        runner = spawn('lume', ['run', vm], { env: quietEnv(), stdio: 'ignore', detached: true })
        runner.unref()
        const deadline = Date.now() + 5 * 60000
        while (!ip && Date.now() < deadline) {
          const info = parseJson(await exec('lume', ['get', vm, '--format', 'json']).catch(() => '[]'))
          ip = (Array.isArray(info) ? info[0] : info)?.ipAddress || null
          if (!ip) await new Promise(r => setTimeout(r, 3000))
        }
        if (!ip) throw new Error(`Lume VM ${vm} did not report an IP within 5 minutes`)
      },
      call: async (tool, args) => parseJson(await exec('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new',
        `lume@${ip}`, '/Users/lume/.local/bin/cua-driver', ...callArgs(tool, args).map((a, i) => i === 2 ? `'${a.replace(/'/g, "'\\''")}'` : a)])),
      stop: async () => {
        await exec('lume', ['stop', vm]).catch(() => {})
        await exec('lume', ['delete', vm, '--force']).catch(() => {})
      }
    }
  }

  // linux — our own image (cua-driver from PyPI on an Xfce base; NOT trycua/cua-xfce, which runs
  // the FSL cua-spacesd). --network none: the desktop inside needs no network to be driven by
  // `docker exec`, and a container that cannot reach anything cannot leak anything.
  const image = config.image || process.env.IRIS_CUA_LINUX_IMAGE || 'iris/cua-desktop-linux:local'
  let id = null
  return {
    start: async () => {
      id = (await exec('docker', ['run', '-d', '--rm', '--network', 'none', image], { timeoutMs: 5 * 60000 })).trim()
    },
    call: async (tool, args) => parseJson(await exec('docker', ['exec', id, 'cua-driver', ...callArgs(tool, args)])),
    stop: async () => { if (id) await exec('docker', ['rm', '-f', id]).catch(() => {}) }
  }
}

/**
 * The machine's own screen, when this daemon runs on a desktop IRIS machine: the path of its screen
 * tools, or null. All three must hold — the image marker, the tools, and a display to draw on.
 */
function machineScreen ({ env = process.env, dir = '/opt/iris-machine', exists = fs.existsSync } = {}) {
  const script = path.join(dir, 'screen-mcp.js')
  return env.DISPLAY && exists(path.join(dir, 'DESKTOP')) && exists(script) ? script : null
}

// Cua Driver tools the machine's screen tools answer under the same name. get_desktop_state is the
// Cua way to look at the screen; the machine answers it with a screenshot plus the window list.
const SCREEN_SAME = new Set(['click', 'drag', 'scroll', 'move_cursor', 'type_text', 'press_key', 'hotkey',
  'get_screen_size', 'get_cursor_position', 'list_windows'])
// Answered by the daemon itself with xdotool/xprop, so they work on machines whose image predates them.
const SCREEN_OWN = new Set(['get_desktop_state', 'list_apps', 'focus_window'])

/** xdotool/xprop on the machine's screen, with DISPLAY, PATH and HOME only (never the daemon's keys). */
function xrun (cmd, args) {
  const env = { DISPLAY: process.env.DISPLAY || ':99', PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME || '/tmp' }
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env, timeout: 10000, maxBuffer: 1 << 20 }, (err, out, errOut) => {
      if (err) return reject(new Error(`${cmd} failed: ${String(errOut || err.message).trim().slice(0, 300)}`))
      resolve(String(out))
    })
  })
}

/**
 * The visible windows with what an agent needs to act on them: id, title, app (WM_CLASS), pid and
 * bounds. Shared by list_apps and focus_window. `x` is injected in tests.
 */
async function screenWindows (x = xrun) {
  let ids = []
  try { ids = (await x('xdotool', ['search', '--onlyvisible', '--name', '.'])).trim().split('\n').filter(Boolean) } catch { ids = [] }
  let active = null
  try { active = (await x('xdotool', ['getactivewindow'])).trim() } catch {}
  const rows = []
  for (const id of ids.slice(0, 60)) {
    try {
      const title = (await x('xdotool', ['getwindowname', id])).trim()
      if (!title) continue
      const g = Object.fromEntries((await x('xdotool', ['getwindowgeometry', '--shell', id])).trim().split('\n').map(l => l.split('=')))
      let app = ''
      try { app = ((await x('xprop', ['-id', id, 'WM_CLASS'])).match(/"([^"]*)"\s*$/) || [])[1] || '' } catch {}
      let pid = null
      try { pid = Number((await x('xdotool', ['getwindowpid', id])).trim()) || null } catch {}
      // Fluxbox's own toolbar/slit windows are not apps.
      if (/^fluxbox$/i.test(app)) continue
      rows.push({ window_id: Number(id), title, app, pid, active: id === active,
        bounds: { x: Number(g.X), y: Number(g.Y), width: Number(g.WIDTH), height: Number(g.HEIGHT) } })
    } catch { /* the window closed while we looked */ }
  }
  return rows
}

/** list_apps on the machine's screen: windows grouped by app, the Cua Driver output shape (apps[]). */
async function screenApps (x = xrun) {
  const apps = new Map()
  for (const w of await screenWindows(x)) {
    const name = w.app || w.title
    const a = apps.get(name) || { name, pid: w.pid, running: true, active: false, windows: [] }
    a.active = a.active || w.active
    a.windows.push({ window_id: w.window_id, title: w.title })
    apps.set(name, a)
  }
  return { apps: [...apps.values()] }
}

/** focus_window {window_id} or {app}: raise and focus it. `app` matches the app name, then a title. */
async function screenFocus (args = {}, x = xrun) {
  const wins = await screenWindows(x)
  let w = null
  if (Number.isInteger(args.window_id)) w = wins.find(v => v.window_id === args.window_id)
  else if (typeof args.app === 'string' && args.app.trim()) {
    const q = args.app.trim().toLowerCase()
    w = wins.find(v => v.app.toLowerCase() === q) || wins.find(v => v.app.toLowerCase().includes(q)) || wins.find(v => v.title.toLowerCase().includes(q))
  } else throw new Error('focus_window needs window_id (a number from list_apps) or app (a name)')
  if (!w) throw new Error(`no visible window matches ${JSON.stringify(args.window_id ?? args.app)}. See list_apps`)
  try { await x('xdotool', ['windowactivate', '--sync', String(w.window_id)]) } catch {
    await x('xdotool', ['windowraise', String(w.window_id)])
    await x('xdotool', ['windowfocus', '--sync', String(w.window_id)])
  }
  return { focused: { window_id: w.window_id, app: w.app, title: w.title } }
}

/**
 * The screen tools move with `xdotool mousemove --sync`, which waits for the pointer to MOVE — so a
 * second click on the same spot hung until xdotool gave up and the step failed (found on a rented
 * machine, #196910). When the pointer is already there, step it one pixel away first.
 */
async function unpark (px, py, x = xrun) {
  if (!Number.isInteger(px) || !Number.isInteger(py)) return
  try {
    const v = Object.fromEntries((await x('xdotool', ['getmouselocation', '--shell'])).trim().split('\n').map(l => l.split('=')))
    if (Number(v.X) === px && Number(v.Y) === py) await x('xdotool', ['mousemove', String(px > 0 ? px - 1 : px + 1), String(py)])
  } catch { /* the click itself will say what is wrong */ }
}

/**
 * Adapter over machine/rootfs/screen-mcp.js (loaded from `script`, or injected `tools` in tests).
 * `overlay` (screen-overlay.js) draws the pill and the IRIS cursor; the task loop drives it.
 */
function screenDriver (script, { tools, x = xrun, overlay } = {}) {
  let T = tools
  return {
    overlay,
    start: async () => { if (!T) T = require(script).TOOLS },
    call: async (tool, args) => {
      if (tool === 'list_apps') return screenApps(x)
      if (tool === 'focus_window') return screenFocus(args || {}, x)
      if (tool === 'get_desktop_state') {
        if (!T.screenshot) throw new Error('this machine cannot take a screenshot')
        const shot = await T.screenshot.run({})
        return { content: Array.isArray(shot) ? shot : [{ type: 'text', text: String(shot) }], windows: await screenWindows(x) }
      }
      if (['click', 'scroll', 'move_cursor'].includes(tool) && args) await unpark(args.x, args.y, x)
      if (tool === 'drag' && args) await unpark(args.from_x, args.from_y, x)
      if (!SCREEN_SAME.has(tool) || !T[tool]) {
        throw new Error(`${tool} is not available on this machine's screen. It has: ${[...SCREEN_OWN, ...SCREEN_SAME].join(', ')}`)
      }
      const out = await T[tool].run(args || {})
      return typeof out === 'string' ? { text: out } : { content: out }
    },
    stop: async () => {}
  }
}

/**
 * Run one computer_use task. Never throws: returns the payload for cloud.submitResult.
 * Injected so tests run the SAME loop with no desktop and no cloud:
 *   driver      — the adapter (default: createDriver for config.desktop)
 *   step(body)  — POST …/steps; resolves {continue, reason}; a throw counts as "stop"
 *   upload(files) — artifact upload (never called for PHI)
 *   isPaused()  — the node's own pause (tray / `iris hive pause`)
 *   taskDir     — where images and the full step log stay
 *   checkRules  — the owner's rules on this machine (computer-control-rules.js, #196911): read on
 *                 every step, before the kill switch is asked. No rules file → no check.
 */
async function runComputerUseTask (task, { driver, step, upload, isPaused = () => false, taskDir, checkRules = require('./computer-control-rules').checkStep } = {}) {
  const started = Date.now()
  const phi = isPhiTask(task)
  const fail = (error, extra = {}) => ({ status: 'failed', error, duration_ms: Date.now() - started, metadata: { computer_use: true, ...extra } })

  let spec
  try { spec = validate(task.config || {}) } catch (e) { return fail(e.message) }

  const dir = taskDir || fs.mkdtempSync(path.join(os.tmpdir(), 'iris-computer-use-'))
  fs.mkdirSync(dir, { recursive: true })
  const ask = async (body) => {
    if (!step) return { continue: true }
    try {
      const r = await step(body)
      return r && r.continue === true ? r : { continue: false, reason: (r && (r.reason || r.message || r.error)) || 'the cloud did not say continue' }
    } catch (e) {
      return { continue: false, reason: `could not reach the kill switch (${e.message}) — stopping rather than acting unsupervised` }
    }
  }

  const drv = driver || createDriver(spec.desktop, task.config || {})
  const log = []
  const images = []
  let stopped = null
  let refused = null
  // The marks on the machine's own screen (#196910): never allowed to stop the task.
  const ov = drv.overlay || null
  const mark = async (fn) => { if (ov) { try { await fn(ov) } catch { /* unmarked, not stopped */ } } }
  try {
    try { await drv.start() } catch (e) { return fail(`could not bring up the ${spec.desktop} desktop: ${e.message}`, { desktop: spec.desktop }) }
    await mark(o => o.start())

    for (let i = 0; i < spec.steps.length; i++) {
      const { tool, args = {} } = spec.steps[i]
      if (isPaused()) { stopped = 'this node is paused'; break }
      // The owner's rules (#196911). A refusal stops the task with a reason the agent can read; a
      // caller's `confirmed: true` does not get past it.
      let gate = null
      try {
        gate = await checkRules({ tool, args, config: task.config || {}, listApps: () => drv.call('list_apps', {}) })
      } catch (e) {
        gate = { allowed: false, decision: 'refuse', reason: `could not check this computer's rules (${e.message}), so nothing runs`, app: null }
      }
      if (gate && !gate.allowed) { stopped = gate.reason; refused = { seq: i, tool, app: gate.app, decision: gate.decision, reason: gate.reason }; break }
      const go = await ask({ seq: i, phase: 'tool_call', tool, arguments: shapes(args) })
      if (!go.continue) { stopped = go.reason; break }

      const at = stepPoint(tool, args)
      if (at) await mark(o => o.point(at[0], at[1]))

      const t0 = Date.now()
      let ok = true
      let error = null
      let result
      try {
        const [clean, imgs] = splitImages(await drv.call(tool, args))
        result = clean
        imgs.forEach((img, n) => images.push({ step: i, n, ...img }))
      } catch (e) { ok = false; error = e.message }
      const durationMs = Date.now() - t0
      log.push({ seq: i, tool, ok, duration_ms: durationMs, error, result })
      await mark(o => o.refresh())

      const after = await ask({ seq: i, phase: 'tool_result', tool, status: ok ? 'success' : 'error', duration_ms: durationMs, ...(error ? { error: error.slice(0, 500) } : {}) })
      if (!ok) break
      if (!after.continue) { stopped = after.reason; break }
    }
  } finally {
    await mark(o => o.stop())
    await Promise.resolve().then(() => drv.stop()).catch(() => {})
  }

  // Images stay on disk here, always; whether a copy goes anywhere is decided below.
  const files = images.map(img => {
    const file = path.join(dir, `step-${img.step}-${img.n}.png`)
    try { fs.writeFileSync(file, Buffer.from(String(img.data), 'base64'), { mode: 0o600 }) } catch { return null }
    return file
  }).filter(Boolean)
  const localLog = path.join(dir, 'computer-use-steps.json')
  try { fs.writeFileSync(localLog, JSON.stringify(log, null, 2), { mode: 0o600 }) } catch {}

  let screenshots = []
  if (!phi && upload && files.length && (task.config || {}).upload_screenshots === true) {
    try {
      const urls = await upload(files.map(f => ({ filename: path.basename(f), content_base64: fs.readFileSync(f).toString('base64'), content_type: 'image/png' })))
      screenshots = (urls || []).map(u => ({ filename: u.filename, url: u.url }))
    } catch { /* the verdict stands without pictures */ }
  }

  const done = log.filter(l => l.ok).length
  const failedStep = log.find(l => !l.ok)
  const data = {
    desktop: spec.desktop,
    steps_total: spec.steps.length,
    steps_done: done,
    // Tool names and timings only: a result body can quote the screen.
    steps: log.map(({ seq, tool, ok, duration_ms: d }) => ({ seq, tool, ok, duration_ms: d })),
    stopped_reason: stopped,
    screenshots_kept_on_node: files.length,
    screenshots,
    local_ref: localLog,
    // #196910: this daemon speaks `iris computer` (results back on request, focus_window, the marks).
    computer_verbs: 1,
    marked: Boolean(ov),
    // #196911: the owner's rules on this computer said no. `decision` is refuse or ask (needs the owner's OK).
    ...(refused ? { refused_by_owner: refused } : {})
  }
  // What each step said, for `iris computer` and the MCP tools — asked for, and never for PHI: a
  // result can quote the screen. Images are already out (kept on the node, or inline below).
  const cfg = task.config || {}
  if (!phi && cfg.return_results === true) {
    data.results = log.map(({ seq, tool, ok, error, result }) => {
      let text = null
      try { text = result === undefined ? null : JSON.stringify(result) } catch { text = null }
      return { seq, tool, ok, error, result: text && text.length > RESULT_CAP ? null : (result ?? null), ...(text && text.length > RESULT_CAP ? { result_truncated: text.slice(0, RESULT_CAP) } : {}) }
    })
  }
  // Screenshots inside the result instead of on the CDN (the default for `iris computer`): a
  // desktop can show anything. Bounded, and never for PHI.
  if (!phi && cfg.inline_screenshots === true && files.length) {
    let budget = INLINE_CAP
    data.images = []
    for (const f of files) {
      let b64
      try { b64 = fs.readFileSync(f).toString('base64') } catch { continue }
      if (b64.length > budget) { data.images_dropped = (data.images_dropped || 0) + 1; continue }
      budget -= b64.length
      data.images.push({ filename: path.basename(f), content_type: 'image/png', base64: b64 })
    }
  }
  const metadata = { computer_use: true, desktop: spec.desktop, stopped: !!stopped }

  if (stopped) return { status: 'failed', error: `stopped before step ${log.length}: ${stopped}`, data, duration_ms: Date.now() - started, metadata }
  if (failedStep) return { status: 'failed', error: `step ${failedStep.seq} (${failedStep.tool}) failed: ${failedStep.error}`, data, duration_ms: Date.now() - started, metadata }
  return { status: 'completed', output: `computer_use: ${done}/${spec.steps.length} steps on ${spec.desktop}`, data, duration_ms: Date.now() - started, metadata }
}

/**
 * What this node can run, for heartbeat task_capabilities. Probed, not assumed, and cached — the
 * heartbeat runs every 30s and `docker image inspect` is not free.
 *   desktop_host  — cua-driver on PATH (it drives the logged-in desktop; the daemon must run in it),
 *                   or a desktop IRIS machine's own screen (machineScreen)
 *   desktop_macos — Apple Silicon macOS with lume on PATH and the prepared base VM present
 *   desktop_linux — docker with our cua desktop image present locally
 */
let _cap = null
function onPath (bin) {
  const dirs = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin'), ...String(process.env.PATH || '').split(path.delimiter)]
  return dirs.some(d => d && fs.existsSync(path.join(d, bin)))
}
function computerUseCapabilities ({ probe = probeSync, screen = machineScreen } = {}) {
  if (_cap && Date.now() - _cap.at < 5 * 60 * 1000) return _cap.value
  const value = { computer_use: false, desktop_host: false, desktop_macos: false, desktop_linux: false, computer_verbs: false }
  try {
    value.desktop_host = onPath('cua-driver') || !!screen()
    value.desktop_macos = process.platform === 'darwin' && process.arch === 'arm64' && onPath('lume') &&
      probe('lume', ['get', process.env.IRIS_CUA_LUME_BASE || 'iris-cua-base', '--format', 'json'])
    value.desktop_linux = onPath('docker') && probe('docker', ['image', 'inspect', process.env.IRIS_CUA_LINUX_IMAGE || 'iris/cua-desktop-linux:local'])
    value.computer_use = value.desktop_host || value.desktop_macos || value.desktop_linux
    // #196910: `iris computer` reads this to tell "no screen" from "an IRIS too old for the verbs".
    if (value.computer_use) value.computer_verbs = true
  } catch { /* any probe failure reports false — "could not tell" must not route work here */ }
  _cap = { at: Date.now(), value }
  return value
}
function probeSync (cmd, args) {
  try { require('child_process').execFileSync(cmd, args, { stdio: 'ignore', timeout: 5000, env: quietEnv() }); return true } catch { return false }
}
function _resetCapCache () { _cap = null }

module.exports = { runComputerUseTask, createDriver, machineScreen, screenDriver, screenWindows, screenApps, screenFocus, validate, shapes, splitImages, quietEnv, computerUseCapabilities, _resetCapCache, TOOLS, DESKTOPS }
