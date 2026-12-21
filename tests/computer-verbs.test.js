/**
 * `iris computer <verb> --on <machine>` (#196910, CU-9) — the daemon half.
 *
 * The CLI sends one computer_use task per verb. What it needs from the node, tested here:
 *   - each step's result back (opt-in, never PHI), and screenshots inline instead of on a CDN
 *   - list_apps and focus_window on a desktop machine's own screen (:99)
 *   - the marks on that screen: the "IRIS is controlling this computer" pill and the IRIS cursor,
 *     placed BEFORE each pointer action, and never able to stop a task
 */
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
// #196911: never read the dev machine's own ~/.iris/computer-control.json (no file = no rules check).
process.env.IRIS_COMPUTER_CONTROL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-none-'))
const { runComputerUseTask, validate, screenDriver, screenApps, screenFocus, computerUseCapabilities, _resetCapCache } = require('../daemon/computer-use-task')
const { createOverlay, pillArgs, cursorArgs, stepPoint, PILL_TEXT, PURPLE } = require('../daemon/screen-overlay')

const PNG = Buffer.from('fake-png-bytes').toString('base64')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cu-verbs-'))

function driver (results = {}, events = []) {
  return {
    async start () {},
    async call (tool, args) {
      events.push(['call', tool, args])
      const r = results[tool]
      if (r instanceof Error) throw r
      return r || { ok: true }
    },
    async stop () {}
  }
}
const hostTask = (steps, config = {}, extra = {}) => ({ id: 'v1', type: 'computer_use', config: { desktop: 'host', steps, ...config }, ...extra })

describe('computer verbs: results come back when asked, never for PHI', () => {
  const steps = [{ tool: 'list_apps' }]
  const apps = { list_apps: { apps: [{ name: 'Chromium', pid: 7, windows: [{ window_id: 5, title: 'note' }] }] } }

  it('return_results puts each step\'s result in data.results', async () => {
    const r = await runComputerUseTask(hostTask(steps, { return_results: true }), { driver: driver(apps), taskDir: tmp() })
    assert.equal(r.status, 'completed', r.error)
    assert.equal(r.data.computer_verbs, 1)
    assert.deepEqual(r.data.results[0].result.apps[0].name, 'Chromium')
  })

  it('without the flag, results stay on the node (the old contract)', async () => {
    const r = await runComputerUseTask(hostTask(steps), { driver: driver(apps), taskDir: tmp() })
    assert.equal(r.data.results, undefined)
  })

  it('a PHI task never sends results or inline screenshots, even when asked', async () => {
    const phi = hostTask([{ tool: 'list_apps' }, { tool: 'get_desktop_state' }], { return_results: true, inline_screenshots: true, phi: true }, { metadata: { phi: true }, phi: true })
    const r = await runComputerUseTask(phi, { driver: driver({ ...apps, get_desktop_state: { screenshot: PNG } }), taskDir: tmp() })
    assert.equal(r.data.results, undefined)
    assert.equal(r.data.images, undefined)
    assert.ok(!JSON.stringify(r).includes(PNG))
  })

  it('inline_screenshots carries the picture inside the result, and the image is still stripped from the step result', async () => {
    const r = await runComputerUseTask(hostTask([{ tool: 'get_desktop_state' }], { return_results: true, inline_screenshots: true }), {
      driver: driver({ get_desktop_state: { content: [{ type: 'image', data: PNG }, { type: 'text', text: 'screen 1440x900' }] } }), taskDir: tmp()
    })
    assert.equal(r.data.images.length, 1)
    assert.equal(r.data.images[0].base64, PNG)
    assert.equal(r.data.results[0].result.content[0].data, '[kept on node]')
  })

  it('a huge result is cut, not sent whole', async () => {
    const r = await runComputerUseTask(hostTask(steps, { return_results: true }), { driver: driver({ list_apps: { text: 'x'.repeat(50000) } }), taskDir: tmp() })
    assert.equal(r.data.results[0].result, null)
    assert.equal(r.data.results[0].result_truncated.length, 20000)
  })
})

describe('computer verbs: the marks on the machine\'s screen', () => {
  function fakeOverlay (events, { throws = false } = {}) {
    const f = (name) => async (...a) => { events.push([name, ...a]); if (throws) throw new Error('no xmessage') }
    return { start: f('start'), point: f('point'), refresh: f('refresh'), stop: f('stop') }
  }

  it('the pill comes up first, the cursor lands on the point BEFORE the click, and both go at the end', async () => {
    const events = []
    const drv = { ...driver({}, events), overlay: fakeOverlay(events) }
    const r = await runComputerUseTask(hostTask([{ tool: 'click', args: { x: 300, y: 200 } }, { tool: 'type_text', args: { text: 'hi' } }]), { driver: drv, taskDir: tmp() })
    assert.equal(r.status, 'completed', r.error)
    assert.equal(r.data.marked, true)
    const seq = events.map(e => e[0] === 'call' ? `call:${e[1]}` : e[0] === 'point' ? `point:${e[1]},${e[2]}` : e[0])
    assert.deepEqual(seq, ['start', 'point:300,200', 'call:click', 'refresh', 'call:type_text', 'refresh', 'stop'])
  })

  it('the marks come down even when a step fails', async () => {
    const events = []
    const drv = { ...driver({ click: new Error('off screen') }, events), overlay: fakeOverlay(events) }
    const r = await runComputerUseTask(hostTask([{ tool: 'click', args: { x: 1, y: 1 } }]), { driver: drv, taskDir: tmp() })
    assert.equal(r.status, 'failed')
    assert.equal(events.at(-1)[0], 'stop')
  })

  it('a broken overlay never stops the task', async () => {
    const events = []
    const drv = { ...driver({}, events), overlay: fakeOverlay(events, { throws: true }) }
    const r = await runComputerUseTask(hostTask([{ tool: 'click', args: { x: 5, y: 5 } }]), { driver: drv, taskDir: tmp() })
    assert.equal(r.status, 'completed', r.error)
  })

  it('pill and cursor: override-redirect (takes no focus), the browser pill\'s purple and wording', () => {
    const pill = pillArgs({ width: 1440, height: 900 })
    assert.ok(pill.includes('*overrideRedirect:true'))
    assert.equal(pill[pill.indexOf('-bg') + 1], PURPLE)
    assert.equal(PURPLE, '#7c3aed')
    assert.equal(pill.at(-1), PILL_TEXT)
    assert.equal(PILL_TEXT, 'IRIS is controlling this computer')
    assert.deepEqual(pill.slice(-2, -1), ['+593+841'])
  })

  it('the cursor tag sits beside the point, never on it, and flips at the screen edge', () => {
    const at = (args) => args[args.indexOf('-geometry') + 1].match(/\+(\d+)\+(\d+)/).slice(1).map(Number)
    const [x, y] = at(cursorArgs(300, 200, { width: 1440, height: 900 }))
    assert.ok(x > 300 && y > 200, 'below-right of the point')
    const [ex, ey] = at(cursorArgs(1430, 890, { width: 1440, height: 900 }))
    assert.ok(ex < 1430 && ey < 890, 'flipped inside the screen')
  })

  it('stepPoint knows which steps act at a point', () => {
    assert.deepEqual(stepPoint('click', { x: 1, y: 2 }), [1, 2])
    assert.deepEqual(stepPoint('drag', { from_x: 3, from_y: 4, to_x: 9, to_y: 9 }), [3, 4])
    assert.equal(stepPoint('type_text', { text: 'x' }), null)
    assert.equal(stepPoint('click', { element_token: 's00000000:1' }), null)
  })

  it('createOverlay spawns xmessage with a clean environment and kills what it drew', async () => {
    const spawned = []
    const spawn = (cmd, args, opts) => { const c = { cmd, args, env: opts.env, killed: false, on () {}, kill () { this.killed = true } }; spawned.push(c); return c }
    const o = createOverlay({ spawn, size: { width: 1440, height: 900 }, settleMs: 0 })
    await o.start()
    await o.point(10, 10)
    await o.point(20, 20)
    await o.stop()
    assert.deepEqual(spawned.map(c => c.cmd), ['xmessage', 'xmessage', 'xmessage'])
    assert.deepEqual(Object.keys(spawned[0].env).sort(), ['DISPLAY', 'HOME', 'PATH'])
    assert.ok(spawned.every(c => c.killed), 'nothing left on the screen')
  })
})

describe('computer verbs: apps and focus on a desktop machine\'s screen', () => {
  // A fake xdotool/xprop: two Chromium windows and a fluxbox toolbar.
  const X = (calls = []) => async (cmd, args) => {
    calls.push([cmd, ...args])
    const id = cmd === 'xprop' ? args[1] : args[args.length - 1]
    if (cmd === 'xprop') return { 11: 'WM_CLASS(STRING) = "chromium", "Chromium"', 12: 'WM_CLASS(STRING) = "chromium", "Chromium"', 13: 'WM_CLASS(STRING) = "fluxbox", "fluxbox"' }[id]
    if (args[0] === 'search') return '11\n12\n13\n'
    if (args[0] === 'getactivewindow') return '12\n'
    if (args[0] === 'getwindowname') return { 11: 'Notes - Chromium', 12: 'Inbox - Chromium', 13: 'toolbar' }[id]
    if (args[0] === 'getwindowgeometry') return 'WINDOW=1\nX=0\nY=0\nWIDTH=800\nHEIGHT=600\n'
    if (args[0] === 'getwindowpid') return '77\n'
    if (args[0] === 'windowactivate') return ''
    throw new Error(`unexpected ${cmd} ${args.join(' ')}`)
  }

  it('list_apps groups windows by app, skips the window manager, marks the active one', async () => {
    const { apps } = await screenApps(X())
    assert.equal(apps.length, 1)
    assert.equal(apps[0].name, 'Chromium')
    assert.equal(apps[0].active, true)
    assert.deepEqual(apps[0].windows.map(w => w.window_id), [11, 12])
  })

  it('focus_window by app name or title activates that window', async () => {
    const calls = []
    const r = await screenFocus({ app: 'notes' }, X(calls))
    assert.equal(r.focused.window_id, 11)
    assert.deepEqual(calls.at(-1), ['xdotool', 'windowactivate', '--sync', '11'])
    await assert.rejects(screenFocus({ app: 'textedit' }, X()), /no visible window matches/)
    await assert.rejects(screenFocus({}, X()), /needs window_id/)
  })

  it('the screen driver answers list_apps, focus_window and get_desktop_state (screenshot + windows)', async () => {
    const tools = { screenshot: { run: async () => [{ type: 'image', data: PNG }, { type: 'text', text: 'screen 1440x900' }] } }
    const drv = screenDriver(null, { tools, x: X() })
    await drv.start()
    assert.equal((await drv.call('list_apps', {})).apps[0].name, 'Chromium')
    assert.equal((await drv.call('focus_window', { window_id: 12 })).focused.title, 'Inbox - Chromium')
    const state = await drv.call('get_desktop_state', {})
    assert.equal(state.content[0].data, PNG)
    assert.equal(state.windows.length, 2)
  })

  it('a second click on the same spot steps the pointer away first (mousemove --sync would hang)', async () => {
    const calls = []
    const x = async (cmd, args) => { calls.push(args.join(' ')); return args[0] === 'getmouselocation' ? 'X=600\nY=330\nSCREEN=0\nWINDOW=1\n' : '' }
    const tools = { click: { run: async () => { calls.push('CLICK'); return 'clicked' } } }
    const drv = screenDriver(null, { tools, x })
    await drv.start()
    await drv.call('click', { x: 600, y: 330 })
    assert.deepEqual(calls, ['getmouselocation --shell', 'mousemove 599 330', 'CLICK'])
    calls.length = 0
    await drv.call('click', { x: 10, y: 10 })
    assert.deepEqual(calls, ['getmouselocation --shell', 'CLICK'])
  })

  it('focus_window is an allowed step (the server mirrors the list)', () => {
    assert.doesNotThrow(() => validate({ desktop: 'host', steps: [{ tool: 'focus_window', args: { app: 'x' } }] }))
  })

  it('the heartbeat says this daemon speaks the verbs, only where it has a desktop', () => {
    _resetCapCache()
    const on = computerUseCapabilities({ probe: () => false, screen: () => '/opt/iris-machine/screen-mcp.js' })
    _resetCapCache()
    assert.equal(on.computer_verbs, true)
    const off = computerUseCapabilities({ probe: () => false, screen: () => null })
    _resetCapCache()
    if (!off.computer_use) assert.equal(off.computer_verbs, false)
  })
})
