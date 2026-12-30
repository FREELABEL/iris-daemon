'use strict'

const test = require('node:test')
const assert = require('node:assert')
const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { PhoneEndpoint, signToken2, RESTART_GRACE_MS, START_WAIT_MS } = require('../daemon/phone-endpoint')
const { desktopLauncher, launch } = require('../daemon/desktop-launch')

// IRIS Desktop is closed and a person opens the machine in a browser: they get a page that can start
// it, never {"error":"desktop_not_running"} (#198122: an update closed IRIS for 48 s).
const KEY = 'k'
const NODE = 'node-1'
const NAV = { 'sec-fetch-mode': 'navigate', accept: 'text/html' }

const call = (port, url, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, path: url, method, headers }, (res) => {
    let body = ''; res.on('data', (c) => { body += c }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
  })
  r.on('error', reject); r.end()
})

async function setup (t, { launcher = () => ({ cmd: 'x', args: [] }), run, engineUp = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'closed-'))
  fs.mkdirSync(path.join(home, '.iris'))
  const clock = { t: Date.now() }
  const engine = http.createServer((q, s) => s.end('IRIS APP'))
  await new Promise((resolve) => engine.listen(0, '127.0.0.1', resolve))
  const file = path.join(home, '.iris', 'desktop-engine.json')
  const openDesktop = () => fs.writeFileSync(file, JSON.stringify({ port: engine.address().port, password: 'p', pid: process.pid }), { mode: 0o600 })
  const closeDesktop = () => fs.rmSync(file, { force: true })
  if (engineUp) openDesktop()
  const runs = []
  const ep = new PhoneEndpoint({ getKey: () => KEY, getNodeId: () => NODE, home, now: () => clock.t, log: () => {}, name: () => 'Front <desk>', launcher, run: run || (async (l) => { runs.push(l); return { ok: true } }), screen: () => null })
  ep.start(0)
  await new Promise((resolve) => ep.server.once('listening', resolve))
  t.after(() => { ep.stop(); engine.close(); engine.closeAllConnections(); fs.rmSync(home, { recursive: true, force: true }) })
  fs.writeFileSync(path.join(home, '.iris', 'phone.json'), JSON.stringify({ enabled: true, port: ep.server.address().port }))
  ep.port = ep.server.address().port // so tick() sees the port it is on, and does not restart
  const pass = (role = 'owner') => signToken2({ key: KEY, nodeId: NODE, now: clock.t, viewer: { id: 7, name: 'A', role } })
  return { ep, port: ep.server.address().port, clock, runs, openDesktop, closeDesktop, pass, auth: { authorization: `Bearer ${pass()}` } }
}

test('closed: a page for a browser, the same JSON as before for the app', async (t) => {
  const { port, auth } = await setup(t)
  const page = await call(port, '/', { ...auth, ...NAV })
  assert.strictEqual(page.status, 503)
  assert.match(page.headers['content-type'], /text\/html/)
  assert.match(page.body, /IRIS Desktop isn’t running on this computer/)
  assert.match(page.body, /Front &lt;desk&gt;/, 'the name is escaped')
  assert.doesNotMatch(page.body, /desktop_not_running/)
  const app = await call(port, '/session', auth)
  assert.strictEqual(app.status, 503)
  assert.deepStrictEqual(JSON.parse(app.body), { error: 'desktop_not_running' })
})

test('arriving with ?iris_token= while closed still gets the cookie first, so the page can ask', async (t) => {
  const { port, pass } = await setup(t)
  const r = await call(port, `/?iris_token=${pass()}`, NAV)
  assert.strictEqual(r.status, 200)
  assert.match(r.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/)
  const cookie = r.headers['set-cookie'][0].split(';')[0]
  assert.match((await call(port, '/', { cookie, ...NAV })).body, /IRIS Desktop isn’t running on this computer/)
  assert.deepStrictEqual(JSON.parse((await call(port, '/__iris/state', { cookie })).body), { state: 'closed' })
})

test('just closed (an update) reads as restarting and refuses to start; later it can', async (t) => {
  const { ep, port, auth, clock, runs, closeDesktop } = await setup(t, { engineUp: true })
  ep.tick(); closeDesktop()
  assert.match((await call(port, '/', { ...auth, ...NAV })).body, /<h1 id="h">IRIS Desktop is restarting/)
  const start = () => call(port, '/__iris/start', { ...auth, 'x-iris-start': '1' }, 'POST')
  assert.strictEqual((await start()).status, 409)
  assert.strictEqual(runs.length, 0, 'never launched mid-install')
  clock.t += RESTART_GRACE_MS
  assert.strictEqual((await start()).status, 202)
  assert.strictEqual(runs.length, 1)
})

test('start: once, then starting, then failed if nothing came, then running when it does', async (t) => {
  const { port, auth, clock, runs, openDesktop } = await setup(t)
  const state = async () => JSON.parse((await call(port, '/__iris/state', auth)).body).state
  const start = () => call(port, '/__iris/start', { ...auth, 'x-iris-start': '1' }, 'POST')
  await start(); await start()
  assert.strictEqual(runs.length, 1, 'two presses, one launch')
  assert.strictEqual(await state(), 'starting')
  clock.t += START_WAIT_MS
  assert.strictEqual(await state(), 'failed')
  assert.strictEqual((await start()).status, 202, 'can be tried again')
  openDesktop()
  assert.strictEqual(await state(), 'running')
  assert.strictEqual((await call(port, '/', { ...auth, ...NAV })).body, 'IRIS APP')
})

test('start needs a good pass and our header; another site and a stranger get nothing', async (t) => {
  const { port, auth, runs } = await setup(t)
  assert.strictEqual((await call(port, '/__iris/start', { 'x-iris-start': '1' }, 'POST')).status, 401)
  assert.strictEqual((await call(port, '/__iris/start', auth, 'POST')).status, 403)
  assert.strictEqual((await call(port, '/__iris/start', { origin: 'https://other-phone.irishive.net', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-iris-start' }, 'OPTIONS')).status, 403)
  assert.strictEqual((await call(port, '/__iris/state')).status, 401)
  assert.strictEqual(runs.length, 0)
})

test('no installed app to open: no button, and a start says so', async (t) => {
  const { port, auth } = await setup(t, { launcher: () => null })
  assert.match((await call(port, '/', { ...auth, ...NAV })).body, /id="go" type="button" hidden/)
  const r = await call(port, '/__iris/start', { ...auth, 'x-iris-start': '1' }, 'POST')
  assert.strictEqual(r.status, 409)
  assert.strictEqual(JSON.parse(r.body).error, 'cannot_start')
})

test('an expired or missing pass is a page too, and does not name the computer', async (t) => {
  const { port } = await setup(t)
  const r = await call(port, '/', NAV)
  assert.strictEqual(r.status, 401)
  assert.match(r.body, /Open this computer again/)
  assert.doesNotMatch(r.body, /Front/)
})

test('the launcher opens only the installed app, per platform', async () => {
  const at = (...paths) => (p) => paths.includes(p)
  assert.deepStrictEqual(desktopLauncher({ platform: 'darwin', home: '/Users/a', exists: at('/Applications/IRIS.app') }), { cmd: '/usr/bin/open', args: ['-g', '-a', '/Applications/IRIS.app'] })
  const exe = 'C:\\Users\\a b\\AppData\\Local\\IRIS\\IRIS.exe'
  assert.deepStrictEqual(desktopLauncher({ platform: 'win32', home: 'C:\\Users\\a b', env: { LOCALAPPDATA: 'C:\\Users\\a b\\AppData\\Local' }, exists: at(exe) }), { cmd: exe, args: [] })
  assert.strictEqual(desktopLauncher({ platform: 'darwin', home: '/Users/a', exists: () => false }), null)
  assert.strictEqual(desktopLauncher({ platform: 'linux', exists: () => true }), null)
  assert.deepStrictEqual(await launch({ cmd: process.execPath, args: ['-e', ''] }), { ok: true })
  assert.strictEqual((await launch({ cmd: '/nope/nothing', args: [] })).ok, false)
})

/** Runs the page's own script against scripted answers; returns what the person would see. */
async function runPage (answers) {
  const vm = require('node:vm')
  const { closedPage } = require('../daemon/phone-page')
  const script = /<script>([\s\S]*)<\/script>/.exec(closedPage({ state: 'starting', name: 'x' }))[1]
  const els = {}
  const seen = { reloadedAt: null, polls: 0 }
  const timers = []
  const document = { title: '', getElementById: (i) => (els[i] ||= {}) }
  vm.runInNewContext(script, {
    document,
    AbortSignal: { timeout: () => null },
    location: { reload: () => { seen.reloadedAt = seen.polls } },
    setTimeout: (f) => timers.push(f),
    fetch: async () => {
      const a = answers[seen.polls++]
      if (a === 'down') throw new Error('connection refused')
      return typeof a === 'number' ? { status: a } : { status: 200, json: async () => ({ state: a }) }
    }
  })
  while (timers.length && seen.polls < answers.length) { timers.shift()(); await new Promise(setImmediate) }
  return { ...seen, title: document.title, heading: els.h?.textContent }
}

test('the page waits out the daemon restart that opening IRIS Desktop causes', async () => {
  assert.equal((await runPage(['starting', 'running', 'down', 'down', 'running', 'running', 'running'])).reloadedAt, 7)
  assert.equal((await runPage(['running', 'down', 401, 'running', 'down'])).reloadedAt, null)
  assert.equal((await runPage([401, 401, 401])).reloadedAt, 3, 'an expired pass still gets its page')
  const f = await runPage(['failed'])
  assert.match(f.title, /didn’t start/, 'the tab says what the page says')
  assert.equal(f.title, `${f.heading} · IRIS`)
})

test('after the press the page keeps saying Starting until the machine has done it', async () => {
  const vm = require('node:vm')
  const { closedPage } = require('../daemon/phone-page')
  const script = /<script>([\s\S]*)<\/script>/.exec(closedPage({ state: 'stuck', name: 'x' }))[1]
  const els = {}
  const timers = []
  const gets = []
  let post
  vm.runInNewContext(script, {
    document: { getElementById: (i) => (els[i] ||= {}) },
    AbortSignal: { timeout: () => null },
    location: { reload: () => {} },
    setTimeout: (f) => timers.push(f),
    fetch: (u, o) => new Promise((resolve) => { if (o.method === 'POST') post = { u, resolve }; else gets.push((state) => resolve({ status: 200, json: async () => ({ state }) })) })
  })
  const settle = () => new Promise(setImmediate)
  timers.shift()() // a check is already on its way when they press
  els.go.onclick()
  assert.equal(post.u, '/__iris/restart')
  gets.shift()('stuck'); await settle()
  assert.match(els.h.textContent, /^Starting/)
  timers.shift()(); gets.shift()('stuck'); await settle()
  assert.match(els.h.textContent, /^Starting/)
  timers.shift()() // asked before it finished, answered after
  post.resolve({ ok: true }); await settle()
  gets.shift()('stuck'); await settle()
  assert.match(els.h.textContent, /^Starting/)
  timers.shift()(); gets.shift()('stuck'); await settle()
  assert.match(els.h.textContent, /stuck/, 'and a real failure still shows')
})
