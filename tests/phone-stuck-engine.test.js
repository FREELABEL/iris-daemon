'use strict'

const test = require('node:test')
const assert = require('node:assert')
const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { PhoneEndpoint, signToken2 } = require('../daemon/phone-endpoint')
const { EngineWatch, leftoverEngine, closeLeftover, STUCK_AFTER_MS, STALE_MS } = require('../daemon/stuck-engine')

// An engine a closed IRIS Desktop left behind, alive and answering nothing (#198122: a real Mac, up
// five days, could not be opened from anywhere). It may be restarted from the page. Nothing else may.
const NAV = { 'sec-fetch-mode': 'navigate', accept: 'text/html' }

const call = (port, url, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, path: url, method, headers }, (res) => {
    let body = ''; res.on('data', (c) => { body += c }); res.on('end', () => resolve({ status: res.statusCode, body }))
  })
  r.on('error', reject); r.end()
})

/** `up` is how the stand-in engine behaves: true answers, false drops the connection, 'hang' says nothing. */
async function setup (t, { leftover = true, closes = true, pageWaitMs, slowList } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-'))
  fs.mkdirSync(path.join(home, '.iris'))
  const s = { up: false, t: Date.now(), runs: 0, closed: 0, leftover }
  const engine = http.createServer((q, r) => { if (s.up === true) r.end('IRIS APP'); else if (s.up === false) q.socket.destroy() })
  await new Promise((resolve) => engine.listen(0, '127.0.0.1', resolve))
  const file = path.join(home, '.iris', 'desktop-engine.json')
  const publish = () => fs.writeFileSync(file, JSON.stringify({ port: engine.address().port, password: 'p', pid: process.pid }), { mode: 0o600 })
  publish()
  const slow = {}
  slow.promise = new Promise((resolve) => { slow.done = resolve })
  const ep = new PhoneEndpoint({
    getKey: () => 'k', getNodeId: () => 'n', home, now: () => s.t, log: () => {}, name: () => 'Desk', screen: () => null, pageWaitMs,
    launcher: () => ({ cmd: 'x', args: [] }),
    run: async () => { s.runs++; return { ok: true } },
    leftover: () => (slowList ? slow.promise : Promise.resolve(s.leftover ? 123 : null)),
    close: async () => { s.closed++; if (closes) fs.rmSync(file, { force: true }); return closes }
  })
  ep.start(0)
  await new Promise((resolve) => ep.server.once('listening', resolve))
  const port = ep.server.address().port
  fs.writeFileSync(path.join(home, '.iris', 'phone.json'), JSON.stringify({ enabled: true, port }))
  t.after(() => { ep.stop(); engine.close(); engine.closeAllConnections(); fs.rmSync(home, { recursive: true, force: true }) })
  const auth = { authorization: `Bearer ${signToken2({ key: 'k', nodeId: 'n', now: s.t, viewer: { id: 7, name: 'A', role: 'trusted' } })}` }
  const state = async () => JSON.parse((await call(port, '/__iris/state', auth)).body).state
  const post = (what, h = { 'x-iris-start': '1' }) => call(port, `/__iris/${what}`, { ...auth, ...h }, 'POST')
  const page = () => call(port, '/', { ...auth, ...NAV })
  const silence = async () => { await state(); await state(); s.t += STUCK_AFTER_MS; return state() }
  return { s, slow, port, state, post, page, silence, publish, auth }
}

test('silent for a minute and left behind: Restart closes it and opens IRIS, once', async (t) => {
  const { s, state, post, page, silence, publish } = await setup(t)
  assert.strictEqual(await state(), 'not_answering', 'not on the first miss')
  assert.strictEqual((await post('restart')).status, 409)
  assert.strictEqual(s.closed, 0)
  assert.strictEqual(await silence(), 'stuck')
  const p = await page()
  assert.match(p.body, /<h1 id="h">IRIS is stuck on this computer/)
  assert.match(p.body, /id="go" type="button">Restart IRIS Desktop/)
  assert.strictEqual((await post('start')).status, 409, 'Start never opens the app over a live engine')
  await Promise.all([post('restart'), post('restart')])
  assert.deepStrictEqual([s.closed, s.runs], [1, 1])
  assert.strictEqual(await state(), 'starting')
  s.up = true; publish()
  assert.strictEqual(await state(), 'running')
  assert.strictEqual((await page()).body, 'IRIS APP')
})

test('IRIS open on that computer: never closed, however long it is silent', async (t) => {
  const { s, post, page, silence } = await setup(t, { leftover: false })
  assert.strictEqual(await silence(), 'not_answering')
  assert.match((await page()).body, /id="go" type="button" hidden/)
  assert.strictEqual((await post('restart')).status, 409)
  assert.deepStrictEqual([s.closed, s.runs], [0, 0])
})

test('it answers again just before the press: nothing is closed', async (t) => {
  const { s, post, silence } = await setup(t)
  await silence()
  s.up = true
  assert.strictEqual((await post('restart')).status, 202)
  assert.deepStrictEqual([s.closed, s.runs], [0, 0])
})

test('restart needs the pass and our header, and says when it could not close the engine', async (t) => {
  const { s, port, post, silence } = await setup(t, { closes: false })
  await silence()
  assert.strictEqual((await call(port, '/__iris/restart', { 'x-iris-start': '1' }, 'POST')).status, 401)
  assert.strictEqual((await post('restart', {})).status, 403)
  assert.strictEqual(s.closed, 0)
  assert.strictEqual(JSON.parse((await post('restart')).body).error, 'restart_failed')
  assert.strictEqual(s.runs, 0)
})

test('an engine that accepts and says nothing gives a page, not a blank tab; one slow check does not', async (t) => {
  const { s, state, page, port, auth } = await setup(t, { pageWaitMs: 100 })
  await state()
  s.up = true
  assert.strictEqual((await page()).body, 'IRIS APP', 'one miss, and the page load is still tried')
  s.up = 'hang'
  const p = await page()
  assert.strictEqual(p.status, 502)
  assert.match(p.body, /IRIS isn’t answering/)
  s.up = false
  assert.strictEqual(JSON.parse((await call(port, '/session', auth)).body).error, 'engine_unreachable', 'the app still gets its JSON')
})

test('the count starts again on an answer, a new engine, and after the computer slept', async () => {
  const c = { t: 0, ok: false, e: { base: 'a', authorization: '1' } }
  const w = new EngineWatch({ engine: () => c.e, now: () => c.t, ask: async () => c.ok })
  const miss = async (step = 30_000) => { c.t += step; await w.check() }
  await miss(); await miss(); await miss()
  assert.ok(w.stuck())
  c.ok = true; await miss(); assert.ok(!w.silent())
  c.ok = false; await miss(); await miss(); await miss(); assert.ok(w.stuck())
  c.e = { base: 'a', authorization: '2' }; await miss(); assert.ok(!w.stuck())
  await miss(); await miss(); assert.ok(w.stuck())
  await miss(STALE_MS + 1); assert.ok(!w.stuck(), 'a night asleep is not a night of silence')
})

test('only the installed app’s own engine, with its parent and the app gone, counts as left behind', async () => {
  const dir = '/Applications/IRIS.app/Contents/MacOS/'
  const p = (pid, ppid, exe) => ({ pid, ppid, exe })
  const at = (rows, over = {}) => leftoverEngine({ home: '/Users/a', platform: 'darwin', pidOf: () => 50, list: async () => rows, ...over })
  const eng = p(50, 1, dir + 'iris-cli')
  assert.strictEqual(await at([eng, p(60, 2, '/Users/a/Library/Developer/CoreSimulator/Devices/X/IRIS.app/IRIS')]), 50)
  assert.strictEqual(await at([p(50, 1, '/Users/a' + dir + 'iris-cli')]), 50)
  assert.strictEqual(await at([p(50, 40, dir + 'iris-cli'), p(40, 1, dir + 'IRIS')]), null, 'its app is open')
  assert.strictEqual(await at([eng, p(40, 1, dir + 'IRIS')]), null, 'a second IRIS is open')
  assert.strictEqual(await at([p(50, 1, '/usr/local/bin/node')]), null, 'the pid now belongs to something else')
  assert.strictEqual(await at([]), null)
  assert.strictEqual(await at([eng], { pidOf: () => null }), null)
  assert.strictEqual(await at([eng], { platform: 'linux' }), null)
})

test('the same on Windows, where a dead parent’s number is used again and the CLI is iris.exe too', async () => {
  const dir = 'C:\\Users\\a b\\AppData\\Local\\IRIS\\'
  const p = (pid, ppid, exe, started, name) => ({ pid, ppid, exe, started, name: name || exe.split('\\').pop() })
  const at = (rows) => leftoverEngine({ home: 'C:\\Users\\a b', platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\a b\\AppData\\Local' }, pidOf: () => 50, list: async () => rows })
  const eng = p(50, 40, dir + 'iris-cli.exe', 100n)
  assert.strictEqual(await at([eng]), 50, 'parent gone')
  assert.strictEqual(await at([p(50, 40, dir.toUpperCase() + 'IRIS-CLI.EXE', 100n)]), 50, 'paths have no case')
  assert.strictEqual(await at([eng, p(40, 1, 'C:\\Windows\\notepad.exe', 200n)]), 50, 'the parent’s number, used again later')
  assert.strictEqual(await at([eng, p(40, 1, 'C:\\x\\daemon.exe', 50n)]), null, 'the parent is still there')
  assert.strictEqual(await at([eng, p(40, 1, 'C:\\x\\y.exe', null)]), null, 'cannot tell: leave it alone')
  assert.strictEqual(await at([eng, p(41, 1, dir + 'IRIS.exe', 200n)]), null, 'an IRIS window is open')
  assert.strictEqual(await at([eng, p(41, 1, null, 200n, 'IRIS.exe')]), null, 'one we cannot read may be the app')
  assert.strictEqual(await at([eng, p(41, 1, 'C:\\Users\\a b\\.iris\\bin\\iris.exe', 200n)]), 50, 'the command line is not the app')
  assert.strictEqual(await at([p(50, 40, 'C:\\other\\iris-cli.exe', 100n)]), null, 'not the installed one')
})

test('a slow process list never holds the page up; the button follows', async (t) => {
  const { state, silence, slow } = await setup(t, { slowList: true })
  const t0 = Date.now()
  assert.strictEqual(await silence(), 'not_answering')
  assert.ok(Date.now() - t0 < 4000, 'well inside the page’s 5 s')
  slow.done(123)
  assert.strictEqual(await state(), 'stuck')
})

test('closing: asked, then forced, and never a pid that changed hands in between', async () => {
  const run = async (diesOn, finds = [9, 9]) => {
    const sent = []; let dead = false
    const kill = (pid, sig) => { if (dead) throw Object.assign(new Error(), { code: 'ESRCH' }); if (sig) { sent.push(sig); dead = sig === diesOn } }
    return [await closeLeftover({ find: async () => finds.shift(), kill, waitMs: 20, stepMs: 5 }), sent.join()]
  }
  assert.deepStrictEqual(await run('SIGTERM'), [true, 'SIGTERM'])
  assert.deepStrictEqual(await run('SIGKILL'), [true, 'SIGTERM,SIGKILL'])
  assert.deepStrictEqual(await run('SIGKILL', [9, null]), [false, 'SIGTERM'])
  assert.deepStrictEqual(await run('SIGTERM', [null]), [false, ''])
})
