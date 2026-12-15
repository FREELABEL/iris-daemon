// `iris hive browser … --watch` (#196736) — the node side. See daemon/browser-watch.js,
// daemon/browser-watch-run.js and browser-agent/extension/watch-*.js.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const w = require('../daemon/browser-watch')
const s = require('../daemon/browser-sessions')
const sessionRun = require('../daemon/browser-session-run')
const extras = require('../daemon/browser-agent-extras')
const watchGroups = require('../browser-agent/extension/watch-groups')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'iris-watch-'))

/** A fake agent-browser: records every call; `get box` answers from `boxes`. */
function fakeAb (boxes = {}) {
  const calls = []
  const ab = async (plan, args) => {
    calls.push(args)
    if (args[0] === '--json' && args[1] === 'get' && args[2] === 'box') {
      const b = boxes[args[3]]
      return b ? { code: 0, out: JSON.stringify({ success: true, data: { ...b, lifecycle: {} } }) } : { code: 1, out: JSON.stringify({ success: false, data: null, error: 'Could not get bounding box' }) }
    }
    return { code: 0, out: '' }
  }
  const sleeps = []
  return { calls, ab, sleep: async (ms) => { calls.push(['<sleep>', ms]); sleeps.push(ms) }, sleeps }
}

const plan = (extra = {}) => ({ watch: true, session_name: 'iris-watch', glide_ms: 400, bail: true, ...extra })

// ── The cursor is announced, then the step runs ─────────────────────────────────────────

test('before a click, the runner points the IRIS cursor at the target centre, waits for the glide, then clicks', async () => {
  const f = fakeAb({ '@e3': { x: 100, y: 200, width: 40, height: 20 } })
  const code = await w.runLines(plan(), ['open https://heyiris.io', 'click @e3', 'read'], f)
  assert.strictEqual(code, 0)
  assert.deepStrictEqual(f.calls, [
    ['batch', '--bail', 'open https://heyiris.io'],
    ['scrollintoview', '@e3'],
    ['--json', 'get', 'box', '@e3'],
    ['eval', "window.postMessage({irisCursor:{x:120,y:210}},'*')"],
    ['<sleep>', 400],
    ['batch', '--bail', 'click @e3'],
    ['batch', '--bail', 'read']
  ])
})

test('hover is announced too, and a quoted CSS selector is read whole', async () => {
  const sel = 'a[href="/pricing"]'
  const f = fakeAb({ [sel]: { x: 0, y: 0, width: 10, height: 10 } })
  await w.runLines(plan(), [`hover '${sel}'`], f)
  const evalCall = f.calls.find(c => c[0] === 'eval')
  assert.ok(evalCall, 'no cursor announcement before the hover')
  assert.match(evalCall[1], /irisCursor:\{x:5,y:5\}/)
  assert.deepStrictEqual(f.calls[f.calls.length - 1], ['batch', '--bail', `hover '${sel}'`])
})

test('lines that point at nothing run together in one batch, with no cursor traffic', async () => {
  const f = fakeAb()
  await w.runLines(plan(), ['open https://a.example', 'wait 500', 'read', 'screenshot "/tmp/x.jpg"'], f)
  assert.deepStrictEqual(f.calls, [['batch', '--bail', 'open https://a.example', 'wait 500', 'read', 'screenshot "/tmp/x.jpg"']])
})

test('a target with no box still gets its click — a cursor that cannot be placed never costs the step', async () => {
  const f = fakeAb({})
  const code = await w.runLines(plan(), ['click #gone'], f)
  assert.strictEqual(code, 0)
  assert.ok(!f.calls.some(c => c[0] === 'eval'), 'posted a cursor with no coordinates')
  assert.deepStrictEqual(f.calls[f.calls.length - 1], ['batch', '--bail', 'click #gone'])
})

test('with --bail, a failed step stops the run before the next cursor move', async () => {
  const calls = []
  const ab = async (p, args) => { calls.push(args); return { code: args[0] === 'batch' ? 1 : 0, out: '' } }
  const code = await w.runLines(plan(), ['open https://a.example', 'click @e1'], { ab, sleep: async () => {} })
  assert.strictEqual(code, 1)
  assert.deepStrictEqual(calls, [['batch', '--bail', 'open https://a.example']])
})

test('the announcement is a plain postMessage the overlay listens for, numbers only', () => {
  assert.strictEqual(w.announceScript(10.04, 20.56), "window.postMessage({irisCursor:{x:10,y:20.6}},'*')")
  assert.strictEqual(w.centreOf('{"success":false,"data":null}'), null)
  assert.strictEqual(w.centreOf('garbage'), null)
  assert.deepStrictEqual(w.centreOf('{"success":true,"data":{"x":8,"y":548,"width":34,"height":21}}'), { x: 25, y: 558.5 })
  const overlay = fs.readFileSync(path.join(__dirname, '..', 'browser-agent', 'extension', 'watch-overlay.js'), 'utf8')
  assert.ok(overlay.includes('e.data.irisCursor'), 'the overlay no longer listens for irisCursor')
})

test('pointerTarget: click/hover/fill point at their selector; open/read/wait/find do not', () => {
  assert.strictEqual(w.pointerTarget('click @e3'), '@e3')
  assert.strictEqual(w.pointerTarget('HOVER #nav'), '#nav')
  assert.strictEqual(w.pointerTarget('fill "input[name=q]" hello world'), 'input[name=q]')
  for (const l of ['open https://x.com', 'read', 'wait 500', 'click', 'find text More click', 'scrollintoview #a', 'tab list']) {
    assert.strictEqual(w.pointerTarget(l), null, l)
  }
})

// ── The browser: one that loads extensions, never branded Chrome ─────────────────────────

function fakeFs (files) {
  const set = new Set(files)
  const readdir = (dir) => {
    const kids = new Set()
    for (const f of set) if (f.startsWith(dir + path.sep)) kids.add(f.slice(dir.length + 1).split(path.sep)[0])
    if (!kids.size) throw new Error('ENOENT')
    return [...kids]
  }
  return { readdir, exists: (p) => set.has(p) || [...set].some(f => f.startsWith(p + path.sep)) }
}

test('macOS: Chrome for Testing from Playwright\'s cache, highest version first', () => {
  const home = '/Users/a'
  const cft = (n) => `${home}/Library/Caches/ms-playwright/chromium-${n}/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`
  const ffs = fakeFs([cft(1200), cft(1223), `${home}/Library/Caches/ms-playwright/chromium_headless_shell-1300/chrome-mac-arm64/headless_shell`])
  const r = w.resolveBrowser({ platform: 'darwin', home, env: {}, ...ffs })
  assert.deepStrictEqual(r, { path: cft(1223), source: 'playwright' })
})

test('branded Google Chrome is never chosen (it ignores --load-extension since 137)', () => {
  const ffs = fakeFs(['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'])
  const r = w.resolveBrowser({ platform: 'darwin', home: '/Users/a', env: {}, ...ffs })
  assert.strictEqual(r.path, null)
  assert.match(r.reason, /playwright install chromium/)
})

test('Linux: agent-browser\'s own Chrome for Testing when Playwright has none', () => {
  const home = '/home/a'
  const ffs = fakeFs([`${home}/.agent-browser/browsers/chrome-154.0.8037.92/chrome`, `${home}/.agent-browser/browsers/chrome-120.0.1.1/chrome`])
  assert.deepStrictEqual(w.resolveBrowser({ platform: 'linux', home, env: {}, ...ffs }), { path: `${home}/.agent-browser/browsers/chrome-154.0.8037.92/chrome`, source: 'agent-browser' })
})

test('the agent-browser binary is called directly when one exists (no npx per step)', () => {
  const home = '/home/a'
  const bin = `${home}/.npm/_npx/abc/node_modules/agent-browser/bin/agent-browser-linux-x64`
  const ffs = fakeFs([bin])
  assert.strictEqual(w.resolveAgentBrowser({ platform: 'linux', arch: 'x64', home, env: { PATH: '/nowhere' }, ...ffs, stat: () => ({ mtimeMs: 1 }) }), bin)
  assert.strictEqual(w.resolveAgentBrowser({ platform: 'linux', arch: 'x64', home: '/empty', env: { PATH: '' }, readdir: () => { throw new Error('x') }, exists: () => false }), null)
})

test('no display on Linux → refused with the reason, nothing launched', () => {
  assert.throws(() => w.prepare(['open https://a.example'], { platform: 'linux', env: {}, home: tmp() }), /needs a screen/)
})

test('prepare: headed, in the resolved browser, in the iris-watch session with the extension', () => {
  const home = tmp()
  const p = w.prepare(['open https://a.example'], {
    platform: 'linux',
    env: { DISPLAY: ':0' },
    home,
    resolve: () => ({ path: '/opt/cft/chrome', source: 'playwright' }),
    resolveBin: () => '/usr/local/bin/agent-browser'
  })
  const flags = w.watchFlags(p)
  assert.deepStrictEqual(flags.slice(0, 3), ['--session', 'iris-watch', '--headed'])
  assert.ok(flags.includes('--executable-path') && flags.includes('/opt/cft/chrome'))
  assert.ok(flags.includes('--extension') && flags.includes(p.extension_dir))
  assert.strictEqual(p.ab_bin, '/usr/local/bin/agent-browser')
  assert.deepStrictEqual(p.lines, ['open https://a.example'])
})

// ── One extension: the tab-groups helper, with its watch parts switched on ──────────────────

test('the watch staging is the same extension (same key → same id), plus the overlay and the IRIS group', () => {
  const dir = path.join(tmp(), 'ext')
  w.stageWatchExtension(dir, { token: 'a'.repeat(64) })
  const base = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'browser-agent', 'extension', 'manifest.json'), 'utf8'))
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
  assert.strictEqual(m.key, base.key, 'the key changed, so the extension id would too')
  assert.deepStrictEqual(m.content_scripts[0].js, ['watch-overlay.js'])
  assert.deepStrictEqual(m.content_scripts[0].matches, ['<all_urls>'])
  assert.strictEqual(fs.readFileSync(path.join(dir, 'watch.js'), 'utf8').trim(), 'self.IRIS_WATCH = true')
  for (const f of ['iris-sw.js', 'groups-core.js', 'watch-groups.js', 'watch-overlay.js', 'token.js']) assert.ok(fs.existsSync(path.join(dir, f)), f)
})

test('a plain (headless) session staging draws nothing on pages: no content script, no watch.js', () => {
  const dir = tmp()
  const ext = s.stageExtension(dir, 'b'.repeat(64))
  const m = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'))
  assert.strictEqual(m.content_scripts, undefined)
  assert.ok(!fs.existsSync(path.join(ext, 'watch.js')))
})

test('the IRIS group: loose tabs join one purple "IRIS" group; grouped and pinned tabs are left alone', async () => {
  const groupCalls = []
  const updates = []
  const chrome = {
    windows: { getAll: async () => [{ id: 1, tabs: [
      { id: 10, url: 'https://heyiris.io', groupId: -1, pinned: false, active: true },
      { id: 11, url: 'https://x.com', groupId: 7, pinned: false },
      { id: 12, url: 'https://a.example', groupId: -1, pinned: true },
      { id: 13, url: 'chrome://newtab/', groupId: -1, pinned: false, active: false }
    ] }] },
    tabs: { remove: async (ids) => groupCalls.push(['remove', ids]), group: async (o) => { groupCalls.push(['group', o]); return 99 } },
    tabGroups: { query: async () => [], update: async (id, o) => updates.push([id, o]) }
  }
  await watchGroups.autoGroup(chrome)()
  assert.deepStrictEqual(groupCalls, [['remove', [13]], ['group', { tabIds: [10], createProperties: { windowId: 1 } }]])
  assert.deepStrictEqual(updates, [[99, { title: 'IRIS', color: 'purple', collapsed: false }]])
})

test('the service worker turns the IRIS group on only when watch.js says so', () => {
  const sw = fs.readFileSync(path.join(__dirname, '..', 'browser-agent', 'extension', 'iris-sw.js'), 'utf8')
  assert.match(sw, /importScripts\('watch\.js'\)/)
  assert.match(sw, /if \(self\.IRIS_WATCH === true\)/)
})

// ── Sessions: `session start --watch` ────────────────────────────────────────────────────

const watchOpts = { platform: 'linux', env: { DISPLAY: ':0' }, resolve: () => ({ path: '/opt/cft/chrome', source: 'playwright' }), resolveBin: () => '/usr/local/bin/agent-browser' }

test('session start --watch: the session\'s browser is headed, carries the watch extension, and every send stays watched', () => {
  const home = tmp()
  const start = { user_id: 193, config: { hive_browser: { mode: 'session', watch: true, session: { op: 'start' } } } }
  const { plan } = s.prepare(start, ['open https://a.example'], { home, watchOpts })
  assert.strictEqual(plan.watch, true)
  const flags = s.sessionFlags(plan)
  assert.ok(flags.includes('--headed'))
  assert.ok(flags.includes('/opt/cft/chrome'))
  assert.ok(fs.existsSync(path.join(plan.extension_dir, 'watch-overlay.js')))
  // The groups token still works: the session's token.js is the session's token.
  assert.ok(fs.readFileSync(path.join(plan.extension_dir, 'token.js'), 'utf8').includes(plan.token))
  const send = { user_id: 193, config: { hive_browser: { mode: 'session', session: { op: 'send', id: plan.id } } } }
  const sent = s.prepare(send, ['click @e1'], { home }).plan
  assert.strictEqual(sent.watch, true)
  assert.ok(s.sessionFlags(sent).includes('--headed'))
})

test('a session without --watch is exactly as before: no --headed, no executable', () => {
  const home = tmp()
  const { plan } = s.prepare({ user_id: 193, config: { hive_browser: { session: { op: 'start' } } } }, [], { home })
  assert.ok(!plan.watch)
  assert.deepStrictEqual(s.sessionFlags(plan), ['--session', plan.session_name, '--extension', plan.extension_dir, '--idle-timeout', String(plan.idle_timeout_ms)])
})

test('a watched session announces the cursor before a click; an unwatched one runs the batch as before', async () => {
  const f = fakeAb({ '@e2': { x: 0, y: 0, width: 20, height: 20 } })
  await sessionRun.runSteps({ watch: true, glide_ms: 0, bail: true, lines: ['click @e2'] }, { ab: f.ab, sleep: f.sleep, out: () => {}, err: () => {} })
  assert.ok(f.calls.some(c => c[0] === 'eval' && /irisCursor:\{x:10,y:10\}/.test(c[1])))
  const g = fakeAb({ '@e2': { x: 0, y: 0, width: 20, height: 20 } })
  await sessionRun.runSteps({ bail: true, lines: ['click @e2'] }, { ab: g.ab, out: () => {}, err: () => {} })
  assert.deepStrictEqual(g.calls, [['batch', '--bail', 'click @e2']])
})

// ── Task wiring ─────────────────────────────────────────────────────────────────────────

test('executor: watch:true goes to the watch runner; without it the headless npx batch line is unchanged', () => {
  const ex = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'task-executor.js'), 'utf8')
  const block = ex.slice(ex.indexOf("case 'browser_agent':"), ex.indexOf("case 'artisan':", ex.indexOf("case 'browser_agent':")))
  const watchAt = block.indexOf('hive_browser.watch === true')
  const npxAt = block.indexOf("args = ['-y', `agent-browser@${version}`, 'batch'].concat(bail).concat(batch)")
  assert.ok(watchAt > 0, 'no watch branch in the browser_agent case')
  assert.ok(npxAt > watchAt, 'the headless npx batch path moved or changed')
  assert.ok(block.includes('args = [browserWatch.RUNNER, planFile]'))
  assert.ok(block.indexOf('isGroupLine') < watchAt, 'group steps must still be refused outside a session')
})

test('the result says the node ran it watched, so the CLI can tell an old daemon that ignored --watch', async () => {
  const task = { config: { hive_browser: { mode: 'read', url: 'https://a.example', watch: true } }, _hiveBrowserWatch: { browser: 'playwright' } }
  const data = await extras.collectData(task, { workspaceDir: tmp() })
  assert.deepStrictEqual(data.watch, { browser: 'playwright' })
  const plain = await extras.collectData({ config: { hive_browser: { mode: 'read' } } }, { workspaceDir: tmp() })
  assert.strictEqual(plain.watch, undefined)
})

test('the runner main() reads the plan and runs its lines', async () => {
  const file = path.join(tmp(), 'plan.json')
  fs.writeFileSync(file, JSON.stringify(plan({ lines: ['open https://a.example', 'click @e1'], glide_ms: 0 })))
  const f = fakeAb({ '@e1': { x: 1, y: 1, width: 2, height: 2 } })
  const code = await require('../daemon/browser-watch-run').main(file, { ab: f.ab, sleep: f.sleep })
  assert.strictEqual(code, 0)
  assert.ok(f.calls.some(c => c[0] === 'eval'))
})
