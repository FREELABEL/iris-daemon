'use strict'

const test = require('node:test')
const assert = require('node:assert')
const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { PhoneEndpoint, liveUrls, signToken, signToken2, verifyToken, decodeViewer, extractToken, readSettings, MAX_TTL_S } = require('../daemon/phone-endpoint')
const extractTokenRaw = extractToken
const { NodeAccess } = require('../daemon/node-access')
const { TunnelKeepAlive } = require('../daemon/tunnel-keepalive')

// #194511 ADR-03 — the IRIS iPhone app reaches IRIS Desktop through a relay tunnel and this endpoint.
// The token format is shared with fl-iris-api (phone-token); VECTOR pins it so the two cannot drift.
const KEY = 'node-api-key-123'
const NODE = '01a10379-0c9f-73c5-bf83-157496a21589'
const NOW = 1792000000000
const VECTOR = { key: KEY, nodeId: NODE, ttlS: 43200, now: NOW, nonce: 'a1b2c3d4e5f60718293a4b5c' }
const ENGINE_PASSWORD = 'per-launch-s3cret'
const basic = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64')

test('the shared token vector (copy into fl-iris-api; checked against openssl dgst -sha256 -hmac)', () => {
  assert.strictEqual(signToken(VECTOR), 'hp1.01a10379-0c9f-73c5-bf83-157496a21589.1792043200.a1b2c3d4e5f60718293a4b5c.9acbb829ca03cd50fb6cd6525fd593d2664b0a6afba0961dd7e2c9d589b2bbff')
})

test('verifyToken: every way a token can be wrong, and reuse is fine', () => {
  const ok = signToken({ key: KEY, nodeId: NODE, now: NOW })
  const why = (t, o = {}) => verifyToken(t, { key: KEY, nodeId: NODE, now: NOW, ...o }).why
  const cases = [
    ['valid', ok, {}, undefined],
    ['valid again (reusable until exp)', ok, {}, undefined],
    ['valid an hour before expiry', ok, { now: NOW + 11 * 3600e3 }, undefined],
    ['empty', '', {}, 'not an IRIS phone token'],
    ['hv1 prefix', 'hv1' + ok.slice(3), {}, 'not an IRIS phone token'],
    ['extra part', ok + '.x', {}, 'not an IRIS phone token'],
    ['another node', ok, { nodeId: 'other' }, 'token is for another node'],
    ['expired', ok, { now: NOW + 12 * 3600e3 + 1000 }, 'token expired'],
    ['exp not a number', ok.replace('.1792043200.', '.17920432e2.'), {}, 'token expired'],
    ['13 h + 1 s ahead', signToken({ key: KEY, nodeId: NODE, now: NOW, ttlS: MAX_TTL_S + 1 }), {}, 'token lives too long'],
    ['exactly 13 h ahead', signToken({ key: KEY, nodeId: NODE, now: NOW, ttlS: MAX_TTL_S }), {}, undefined],
    ['bad nonce', signToken({ key: KEY, nodeId: NODE, now: NOW, nonce: 'xyz' }), {}, 'bad nonce'],
    ['wrong key', ok, { key: 'wrong' }, 'bad signature'],
    ['tampered signature', ok.slice(0, -1) + (ok.endsWith('0') ? '1' : '0'), {}, 'bad signature'],
    ['short signature', ok.slice(0, -2), {}, 'bad signature'],
    ['no key yet', ok, { key: '' }, 'this node has no identity yet']
  ]
  for (const [name, t, o, want] of cases) assert.strictEqual(why(t, o), want, name)
})

// ---- hp2: the pass names the person (#194804) ----

const VIEWER = { id: 615, name: 'Rashad Bernard', role: 'trusted', avatar: 'https://cdn.example.com/r.png' }
const VIEWER_SEG = 'eyJpZCI6NjE1LCJuYW1lIjoiUmFzaGFkIEJlcm5hcmQiLCJyb2xlIjoidHJ1c3RlZCIsImF2YXRhciI6Imh0dHBzOi8vY2RuLmV4YW1wbGUuY29tL3IucG5nIn0'
const seg = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')

test('the shared hp2 vector (same as fl-iris-api HivePhoneTokenTest; checked with openssl)', () => {
  assert.strictEqual(seg(VIEWER), VIEWER_SEG)
  assert.strictEqual(signToken2({ ...VECTOR, viewer: VIEWER }),
    `hp2.01a10379-0c9f-73c5-bf83-157496a21589.1792043200.a1b2c3d4e5f60718293a4b5c.${VIEWER_SEG}.22c593090e9265e0f760268d312acedb657f24dd2fb75a5e0d7bd3346329d3fa`)
})

test('verifyToken hp2: verifies and returns the signed segment and who it is; every way it can be wrong', () => {
  const ok = signToken2({ key: KEY, nodeId: NODE, now: NOW, viewer: VIEWER })
  const v = verifyToken(ok, { key: KEY, nodeId: NODE, now: NOW })
  assert.deepStrictEqual(v, { ok: true, exp: NOW / 1000 + 43200, viewer: VIEWER_SEG, who: VIEWER })
  // hp1 still works, and carries nobody (the owner)
  const v1 = verifyToken(signToken({ key: KEY, nodeId: NODE, now: NOW }), { key: KEY, nodeId: NODE, now: NOW })
  assert.deepStrictEqual(v1, { ok: true, exp: NOW / 1000 + 43200, viewer: null, who: null })

  const parts = ok.split('.')
  const swapViewer = (o) => [...parts.slice(0, 4), seg(o), parts[5]].join('.')
  const why = (t, o = {}) => verifyToken(t, { key: KEY, nodeId: NODE, now: NOW, ...o }).why
  const signed = (viewer) => signToken2({ key: KEY, nodeId: NODE, now: NOW, viewer })
  const cases = [
    ['valid', ok, {}, undefined],
    ['tampered viewer (owner role)', swapViewer({ ...VIEWER, role: 'owner' }), {}, 'bad signature'],
    ['tampered viewer (another id)', swapViewer({ ...VIEWER, id: 193 }), {}, 'bad signature'],
    ['viewer segment dropped', [...parts.slice(0, 4), parts[5]].join('.'), {}, 'not an IRIS phone token'],
    ['hp1 prefix on an hp2 body', 'hp1' + ok.slice(3), {}, 'not an IRIS phone token'],
    ['hp2 prefix on an hp1 body', 'hp2' + signToken({ key: KEY, nodeId: NODE, now: NOW }).slice(3), {}, 'not an IRIS phone token'],
    ['expired', ok, { now: NOW + 12 * 3600e3 + 1000 }, 'token expired'],
    ['13 h + 1 s ahead', signToken2({ key: KEY, nodeId: NODE, now: NOW, ttlS: MAX_TTL_S + 1, viewer: VIEWER }), {}, 'token lives too long'],
    ['another node', ok, { nodeId: 'other' }, 'token is for another node'],
    ['wrong key', ok, { key: 'wrong' }, 'bad signature'],
    ['signed, id 0', signed({ ...VIEWER, id: 0 }), {}, 'bad viewer'],
    ['signed, id a string', signed({ ...VIEWER, id: '615' }), {}, 'bad viewer'],
    ['signed, id fractional', signed({ ...VIEWER, id: 6.5 }), {}, 'bad viewer'],
    ['signed, empty name', signed({ ...VIEWER, name: ' ' }), {}, 'bad viewer'],
    ['signed, name 121 chars', signed({ ...VIEWER, name: 'a'.repeat(121) }), {}, 'bad viewer'],
    ['signed, role 33 chars', signed({ ...VIEWER, role: 'r'.repeat(33) }), {}, 'bad viewer'],
    ['signed, role missing', signed({ id: 1, name: 'A' }), {}, 'bad viewer'],
    ['signed, http avatar', signed({ ...VIEWER, avatar: 'http://x.example.com/a.png' }), {}, 'bad viewer'],
    ['signed, not JSON', signed(Buffer.from('nope').toString('base64url')), {}, 'bad viewer'],
    ['signed, an array', signed(seg([1, 2])), {}, 'bad viewer'],
    ['signed, over 600 bytes', signed({ ...VIEWER, avatar: undefined, pad: 'x'.repeat(600) }), {}, 'bad viewer'],
    ['signed, padding', signed(VIEWER_SEG + '='), {}, 'bad viewer'],
    ['signed, 120 multi-byte chars is fine', signed({ ...VIEWER, avatar: undefined, name: '名'.repeat(120) }), {}, undefined]
  ]
  for (const [name, t, o, want] of cases) assert.strictEqual(why(t, o), want, name)
  assert.deepStrictEqual(decodeViewer(seg({ id: 1, name: 'A', role: 'owner', extra: 'dropped' })), { id: 1, name: 'A', role: 'owner' })
})

test('extractToken: Basic iris:<t>, Bearer, ?iris_token= — and the query param is always stripped', () => {
  const extractToken = (h, u) => { const r = extractTokenRaw(h, u); return { token: r.token, url: r.url } } // shape pinned before fromQuery (#196231)
  assert.deepStrictEqual(extractToken({ authorization: basic('iris', 'hp1.a') }, '/x'), { token: 'hp1.a', url: '/x' })
  assert.deepStrictEqual(extractToken({ authorization: 'Bearer hp1.b' }, '/x'), { token: 'hp1.b', url: '/x' })
  // The app's "Connect by address" sends the engine's own username, opencode (#194511): an hp1 pass
  // there is taken (it is verified like any other); anything else under opencode is not a token.
  assert.strictEqual(extractToken({ authorization: basic('opencode', 'hp1.a') }, '/x').token, 'hp1.a')
  // The same path with the hp2 pass the platform mints since #194804 (it refused every phone after the rollout).
  assert.strictEqual(extractToken({ authorization: basic('opencode', 'hp2.a') }, '/x').token, 'hp2.a')
  assert.strictEqual(extractToken({ authorization: basic('opencode', 'the-engine-password') }, '/x').token, null)
  assert.strictEqual(extractToken({ authorization: basic('someone', 'hp1.a') }, '/x').token, null)
  assert.deepStrictEqual(extractToken({}, '/pty/1/connect?iris_token=hp1.c&directory=%2Ftmp%2Fa%20b'), { token: 'hp1.c', url: '/pty/1/connect?directory=%2Ftmp%2Fa%20b' })
  assert.deepStrictEqual(extractToken({}, '/a?iris_token=hp1.c'), { token: 'hp1.c', url: '/a' })
  // a header wins, but the query copy still never reaches the engine
  assert.deepStrictEqual(extractToken({ authorization: 'Bearer hp1.h' }, '/a?x=1&iris_token=hp1.q'), { token: 'hp1.h', url: '/a?x=1' })
})

// ---- a stand-in for Desktop's engine: refuses wrong Host / credentials like the real one ----

function standInEngine () {
  const seen = []
  // The daemon's own version probe (#195776) is not a request a caller made: kept apart.
  const probes = []
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    if (req.url === '/global/health') probes.push({ url: req.url, headers: req.headers })
    else seen.push({ url: req.url, headers: req.headers })
    if (req.headers.host !== `127.0.0.1:${server.address().port}`) { res.writeHead(403); return res.end('host') }
    if (req.headers.authorization !== basic('opencode', ENGINE_PASSWORD)) { res.writeHead(401); return res.end('auth') }
    if (req.url === '/event/forever') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: hello\n\n')
      return
    }
    if (req.url === '/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      let i = 0
      const t = setInterval(() => {
        res.write(`data: ${i}\n\n`)
        if (++i === 3) { clearInterval(t); res.end() }
      }, 200)
      return
    }
    if (req.url === '/global/health' && server.version !== undefined) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ healthy: true, version: server.version }))
    }
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ url: req.url, method: req.method, body }))
    })
  })
  server.on('upgrade', (req, socket) => {
    seen.push({ url: req.url, headers: req.headers, upgrade: true })
    sockets.add(socket)
    const ok = req.headers.host === `127.0.0.1:${server.address().port}` && req.headers.authorization === basic('opencode', ENGINE_PASSWORD)
    if (!ok) return socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', (d) => socket.write('echo:' + d))
  })
  server.closeEverything = () => { for (const s of sockets) s.destroy(); server.closeAllConnections(); server.close() }
  return { server, seen, probes }
}

const listen = (server, port = 0) => new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server.address().port)))

function makeHome ({ phone = { enabled: true, url: 'https://box-phone.t.heyiris.io' }, enginePort, remote } = {}) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-ep-'))
  fs.mkdirSync(path.join(h, '.iris'))
  if (phone) fs.writeFileSync(path.join(h, '.iris', 'phone.json'), JSON.stringify(phone))
  if (enginePort) writeEngine(h, enginePort)
  if (remote !== undefined) fs.writeFileSync(path.join(h, '.iris', 'remote-access.json'), JSON.stringify({ allow: remote }))
  return h
}
function writeEngine (h, port, password = ENGINE_PASSWORD) {
  const f = path.join(h, '.iris', 'desktop-engine.json')
  fs.writeFileSync(f, JSON.stringify({ version: 1, port, username: 'opencode', password, pid: process.pid }))
  fs.chmodSync(f, 0o600)
}

async function setup (t, opts = {}) {
  const eng = standInEngine()
  const enginePort = opts.noEngine ? null : await listen(eng.server)
  // A free port for phone.json, so tick() — the daemon's own path — starts the server.
  const probe = http.createServer()
  const free = await listen(probe)
  await new Promise((r) => probe.close(r))
  const home = makeHome({ ...opts, phone: { enabled: true, url: 'https://box-phone.t.heyiris.io', port: free }, enginePort })
  const ep = new PhoneEndpoint({ getKey: opts.getKey || (() => KEY), getNodeId: () => NODE, access: opts.access, screen: opts.screen || (() => null), home, log: () => {} })
  ep.tick()
  await new Promise((r) => ep.server.once('listening', r))
  const port = ep.server.address().port
  assert.strictEqual(port, free)
  t.after(() => { ep.stop(); eng.server.closeEverything() })
  return { ep, eng, home, port, enginePort, token: signToken({ key: KEY, nodeId: NODE }) }
}

function get (port, p, headers = {}, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

test('a valid token: caller auth dropped, engine creds + Host added, body and query forwarded', { timeout: 10000 }, async (t) => {
  const { port, eng, enginePort, token } = await setup(t)
  for (const auth of [basic('iris', token), `Bearer ${token}`]) {
    const r = await get(port, '/session?directory=%2Ftmp', { authorization: auth, 'content-type': 'application/json' }, 'POST', '{"a":1}')
    assert.strictEqual(r.status, 200)
    assert.deepStrictEqual(JSON.parse(r.body), { url: '/session?directory=%2Ftmp', method: 'POST', body: '{"a":1}' })
    const last = eng.seen.at(-1)
    assert.strictEqual(last.headers.authorization, basic('opencode', ENGINE_PASSWORD))
    assert.strictEqual(last.headers.host, `127.0.0.1:${enginePort}`)
    assert.ok(!JSON.stringify(last.headers).includes(token), 'the phone token never reaches the engine')
  }
})

test('X-Iris-Viewer: hp2 adds the signed segment; any x-iris-viewer* the client sent is stripped (hp1 and hp2)', { timeout: 10000 }, async (t) => {
  const { port, eng, token } = await setup(t)
  const hp2 = signToken2({ key: KEY, nodeId: NODE, viewer: VIEWER })
  const forged = { 'X-Iris-Viewer': seg({ id: 193, name: 'Alex', role: 'owner' }), 'x-iris-viewer-id': '193', 'X-IRIS-VIEWER-ROLE': 'owner', 'x-iris-client': 'ios' }

  // hp2, Basic (what the app sends): exactly the signed segment, nothing the phone claimed
  let r = await get(port, '/session', { authorization: basic('iris', hp2), ...forged }, 'POST', '{}')
  assert.strictEqual(r.status, 200)
  let h = eng.seen.at(-1).headers
  assert.strictEqual(h['x-iris-viewer'], VIEWER_SEG)
  assert.deepStrictEqual(Object.keys(h).filter((k) => k.startsWith('x-iris-viewer')), ['x-iris-viewer'])
  assert.strictEqual(h['x-iris-client'], 'ios', 'other headers pass through')

  // hp1: no viewer header at all, and the forged ones are gone
  r = await get(port, '/session', { authorization: `Bearer ${token}`, ...forged })
  assert.strictEqual(r.status, 200)
  h = eng.seen.at(-1).headers
  assert.deepStrictEqual(Object.keys(h).filter((k) => k.startsWith('x-iris-viewer')), [])

  // hp2 from the query, too
  r = await get(port, `/file?path=a&iris_token=${encodeURIComponent(hp2)}`, forged)
  assert.strictEqual(r.status, 200)
  assert.strictEqual(eng.seen.at(-1).headers['x-iris-viewer'], VIEWER_SEG)

  // a tampered hp2 never reaches the engine
  const n = eng.seen.length
  const p = hp2.split('.')
  p[4] = seg({ ...VIEWER, role: 'owner' })
  assert.strictEqual((await get(port, '/session', { authorization: `Bearer ${p.join('.')}` })).status, 401)
  assert.strictEqual(eng.seen.length, n)
})

test('X-Iris-Viewer on the WebSocket upgrade: added for hp2, forged copies stripped for hp1 and hp2', { timeout: 10000 }, async (t) => {
  const { port, eng, token } = await setup(t)
  const hp2 = signToken2({ key: KEY, nodeId: NODE, viewer: VIEWER })
  const forged = { 'x-iris-viewer': seg({ id: 193, name: 'Alex', role: 'owner' }), 'X-Iris-Viewer-Name': 'Alex' }

  let r = await upgrade(port, `/pty/abc/connect?iris_token=${encodeURIComponent(hp2)}`, forged)
  assert.strictEqual(r.status, 101)
  let h = eng.seen.at(-1).headers
  assert.strictEqual(eng.seen.at(-1).upgrade, true)
  assert.strictEqual(h['x-iris-viewer'], VIEWER_SEG)
  assert.deepStrictEqual(Object.keys(h).filter((k) => k.startsWith('x-iris-viewer')), ['x-iris-viewer'])
  r.socket.destroy()

  r = await upgrade(port, `/pty/abc/connect?iris_token=${encodeURIComponent(token)}`, forged)
  assert.strictEqual(r.status, 101)
  h = eng.seen.at(-1).headers
  assert.deepStrictEqual(Object.keys(h).filter((k) => k.startsWith('x-iris-viewer')), [])
  r.socket.destroy()
})

test('?iris_token= works and is stripped before forwarding', { timeout: 10000 }, async (t) => {
  const { port, eng, token } = await setup(t)
  const r = await get(port, `/file?path=a&iris_token=${encodeURIComponent(token)}`)
  assert.strictEqual(r.status, 200)
  assert.strictEqual(eng.seen.at(-1).url, '/file?path=a')
})

test('the engine password is read live: a Desktop relaunch with a new password just works', { timeout: 10000 }, async (t) => {
  const { port, home, enginePort, token } = await setup(t)
  writeEngine(home, enginePort, 'stale-password')
  assert.strictEqual((await get(port, '/x', { authorization: `Bearer ${token}` })).status, 401, 'engine refused the stale password')
  writeEngine(home, enginePort)
  assert.strictEqual((await get(port, '/x', { authorization: `Bearer ${token}` })).status, 200)
})

test('no token, a bad token, another node\'s token → 401 and the engine never hears of it', { timeout: 10000 }, async (t) => {
  const { port, eng } = await setup(t)
  const bad = [
    {},
    { authorization: 'Bearer hp1.nope' },
    { authorization: `Bearer ${signToken({ key: KEY, nodeId: 'other-node' })}` },
    { authorization: `Bearer ${signToken({ key: 'other-key', nodeId: NODE })}` },
    { authorization: basic('opencode', ENGINE_PASSWORD) }
  ]
  for (const h of bad) {
    const r = await get(port, '/session', h)
    assert.strictEqual(r.status, 401, JSON.stringify(h))
    assert.strictEqual(JSON.parse(r.body).error, 'unauthorized')
  }
  assert.strictEqual(eng.seen.length, 0)
})

test('no Desktop engine → 503 desktop_not_running (no file, and a file whose engine is gone)', { timeout: 10000 }, async (t) => {
  const { port, home, token } = await setup(t, { noEngine: true })
  let r = await get(port, '/session', { authorization: `Bearer ${token}` })
  assert.strictEqual(r.status, 503)
  assert.deepStrictEqual(JSON.parse(r.body), { error: 'desktop_not_running' })
  // A file left behind pointing at a port nobody listens on.
  const dead = http.createServer()
  const deadPort = await listen(dead)
  await new Promise((r2) => dead.close(r2))
  writeEngine(home, deadPort)
  r = await get(port, '/session', { authorization: `Bearer ${token}` })
  assert.strictEqual(r.status, 503)
  assert.deepStrictEqual(JSON.parse(r.body), { error: 'desktop_not_running' })
})

test('"Allow access to this computer" OFF → 403 for everything, valid token or not; ON again works', { timeout: 10000 }, async (t) => {
  const { port, home, eng, token } = await setup(t, { remote: false })
  for (const [p, h, m] of [['/session', { authorization: `Bearer ${token}` }], [`/x?iris_token=${token}`, {}], ['/__iris/healthz', {}], ['/session', { origin: 'tauri://localhost', 'access-control-request-method': 'POST' }, 'OPTIONS']]) {
    const r = await get(port, p, h, m)
    assert.strictEqual(r.status, 403, p)
  }
  assert.strictEqual(eng.seen.length, 0)
  fs.writeFileSync(path.join(home, '.iris', 'remote-access.json'), JSON.stringify({ allow: true }))
  assert.strictEqual((await get(port, '/session', { authorization: `Bearer ${token}` })).status, 200)
})

test('remote access turned OFF ends streams and terminals already open, at the next tick', { timeout: 10000 }, async (t) => {
  const { ep, port, home, token } = await setup(t)
  const ws = await upgrade(port, `/pty/abc/connect?iris_token=${token}`)
  assert.strictEqual(ws.status, 101)
  const sse = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/event/forever', headers: { authorization: `Bearer ${token}` } }, (res) => res.once('data', () => resolve(res))).on('error', reject)
  })
  const ended = Promise.all([
    new Promise((r) => sse.on('close', r)),
    new Promise((r) => ws.socket.on('close', r))
  ])
  ep.tick()
  assert.strictEqual(ep.sockets.size, 2, 'still allowed: nothing dropped')
  fs.writeFileSync(path.join(home, '.iris', 'remote-access.json'), JSON.stringify({ allow: false }))
  ep.tick()
  await ended
  assert.strictEqual(ep.sockets.size, 0)
})

test('SSE passes through as it is written, not buffered to the end', { timeout: 10000 }, async (t) => {
  const { port, token } = await setup(t)
  const arrivals = await new Promise((resolve, reject) => {
    const start = Date.now()
    const times = []
    http.get({ host: '127.0.0.1', port, path: '/event', headers: { authorization: `Bearer ${token}` } }, (res) => {
      assert.strictEqual(res.headers['content-type'], 'text/event-stream')
      res.on('data', (c) => { for (const _ of String(c).match(/data:/g) || []) times.push(Date.now() - start) })
      res.on('end', () => resolve(times))
    }).on('error', reject)
  })
  assert.strictEqual(arrivals.length, 3)
  assert.ok(arrivals[0] < 400, `first event at ${arrivals[0]}ms`)
  assert.ok(arrivals[2] - arrivals[0] >= 300, `events spread out: ${arrivals}`)
})

function upgrade (port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } })
    req.on('upgrade', (res, socket) => resolve({ status: res.statusCode, socket }))
    req.on('response', (res) => { let b = ''; res.on('data', (c) => { b += c }); res.on('end', () => resolve({ status: res.statusCode, body: b })) })
    req.on('error', reject)
    req.end()
  })
}

test('WebSocket upgrade (the PTY) is proxied both ways, token from the query, stripped', { timeout: 10000 }, async (t) => {
  const { port, eng, enginePort, token } = await setup(t)
  const r = await upgrade(port, `/pty/abc/connect?directory=%2Ftmp&iris_token=${encodeURIComponent(token)}`)
  assert.strictEqual(r.status, 101)
  const seen = eng.seen.at(-1)
  assert.strictEqual(seen.upgrade, true)
  assert.strictEqual(seen.url, '/pty/abc/connect?directory=%2Ftmp')
  assert.strictEqual(seen.headers.host, `127.0.0.1:${enginePort}`)
  assert.strictEqual(seen.headers.authorization, basic('opencode', ENGINE_PASSWORD))
  assert.strictEqual(seen.headers['sec-websocket-key'], 'dGhlIHNhbXBsZSBub25jZQ==')
  const echo = await new Promise((resolve) => { r.socket.once('data', (d) => resolve(String(d))); r.socket.write('ls\n') })
  assert.strictEqual(echo, 'echo:ls\n')
  r.socket.destroy()
})

test('WebSocket upgrade without a token, or with remote access off, is refused before the engine', { timeout: 10000 }, async (t) => {
  const { port, eng, home, token } = await setup(t)
  assert.strictEqual((await upgrade(port, '/pty/abc/connect')).status, 401)
  fs.writeFileSync(path.join(home, '.iris', 'remote-access.json'), JSON.stringify({ allow: false }))
  assert.strictEqual((await upgrade(port, `/pty/abc/connect?iris_token=${token}`)).status, 403)
  assert.strictEqual(eng.seen.length, 0)
})

test('CORS: preflight from the app answered without a token; real responses carry the origin', { timeout: 10000 }, async (t) => {
  const { port, eng, token } = await setup(t)
  const pre = await get(port, '/session', { origin: 'tauri://localhost', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type, x-opencode-directory' }, 'OPTIONS')
  assert.strictEqual(pre.status, 204)
  assert.strictEqual(pre.headers['access-control-allow-origin'], 'tauri://localhost')
  assert.match(pre.headers['access-control-allow-headers'], /authorization/)
  assert.match(pre.headers['access-control-allow-headers'], /content-type/)
  const other = await get(port, '/session', { origin: 'https://evil.example', 'access-control-request-method': 'POST' }, 'OPTIONS')
  assert.strictEqual(other.status, 403)
  assert.strictEqual(other.headers['access-control-allow-origin'], undefined)
  assert.strictEqual(eng.seen.length, 0, 'preflights never reach the engine')
  const real = await get(port, '/session', { origin: 'tauri://localhost', authorization: `Bearer ${token}` })
  assert.strictEqual(real.status, 200)
  assert.strictEqual(real.headers['access-control-allow-origin'], 'tauri://localhost')
  const refused = await get(port, '/session', { origin: 'tauri://localhost' })
  assert.strictEqual(refused.status, 401)
  assert.strictEqual(refused.headers['access-control-allow-origin'], 'tauri://localhost', 'the app can read why it was refused')
})

test('switch and heartbeat report: off by default, explicit when off, engine running/stopped', { timeout: 10000 }, async (t) => {
  const none = makeHome({ phone: null })
  assert.strictEqual(readSettings(none).enabled, false)
  const off = new PhoneEndpoint({ getKey: () => KEY, getNodeId: () => NODE, home: none, now: () => NOW, log: () => {} })
  off.tick()
  assert.strictEqual(off.server, null, 'nothing listens while off')
  assert.deepStrictEqual(off.report(), { enabled: false, url: null, urls: [], engine: 'stopped', hp2: true, closed_page: true, screen: false, updated_at: new Date(NOW).toISOString() })

  const { ep, home } = await setup(t)
  const r = ep.report()
  assert.deepStrictEqual({ ...r, updated_at: undefined }, { enabled: true, url: 'https://box-phone.t.heyiris.io', urls: [], engine: 'running', hp2: true, closed_page: true, screen: false, updated_at: undefined })
  assert.ok(!Number.isNaN(Date.parse(r.updated_at)))
  fs.writeFileSync(path.join(home, '.iris', 'remote-access.json'), JSON.stringify({ allow: false }))
  assert.strictEqual(ep.report().enabled, false, 'remote access off: the platform must not hand out tokens for it')
})

test('the tunnel keep-alive restarts the phone tunnel from phone.json, not inference.json', () => {
  const home = makeHome({ phone: { enabled: true, port: 3291, node: process.execPath, tunnel: { name: 'box-phone', runner: __filename } } })
  const spawned = []
  const ka = new TunnelKeepAlive({
    home,
    getApiBase: () => 'https://api.example',
    getKey: () => KEY,
    readSettings,
    probe: () => 22,
    log: () => {},
    spawnFn: (node, args) => { spawned.push(args); return { pid: 999999, unref () {} } }
  })
  assert.strictEqual(ka.tick().action, 'restart')
  assert.deepStrictEqual(spawned, [[__filename, '--name', 'box-phone', '--port', '3291']])
  assert.strictEqual(fs.readFileSync(path.join(home, '.iris', 'tunnels', 'box-phone', 'tunnel.pid'), 'utf8'), '999999')
})

// #194957 — a tunnel on two relays: the heartbeat names the first LIVE one, so a dead relay is skipped.
test('liveUrls: the relays the runner says are up, primary first — none without a live runner', () => {
  const home = makeHome({ phone: { enabled: true, port: 3291, tunnel: { name: 'box-phone' } } })
  const dir = path.join(home, '.iris', 'tunnels', 'box-phone')
  fs.mkdirSync(dir, { recursive: true })
  const status = (relays, at = new Date().toISOString()) => fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ name: 'box-phone', relays, updated_at: at }))
  const s = readSettings(home)
  const both = [{ id: 'home', url: 'https://box-phone.hivemesh.net', up: true }, { id: 'cloud', url: 'https://box-phone.irishive.net', up: true }]

  status(both)
  assert.deepStrictEqual(liveUrls(home, s), [], 'no runner pid: a status left behind by a dead runner is not trusted')

  fs.writeFileSync(path.join(dir, 'tunnel.pid'), String(process.pid))
  assert.deepStrictEqual(liveUrls(home, s), ['https://box-phone.hivemesh.net', 'https://box-phone.irishive.net'])
  status([{ ...both[0], up: false }, both[1]])
  assert.deepStrictEqual(liveUrls(home, s), ['https://box-phone.irishive.net'], 'home down: cloud only')
  status([both[0], { ...both[1], url: 'https://evil.example/x' }])
  assert.deepStrictEqual(liveUrls(home, s), ['https://box-phone.hivemesh.net'], 'a URL with a path is not a relay address')
  status(both, '2020-01-01T00:00:00Z')
  assert.deepStrictEqual(liveUrls(home, s), [], 'a week-old status is not current')
  assert.deepStrictEqual(liveUrls(home, { ...s, tunnel: { name: '../x' } }), [], 'a name that is not a label reads nothing')
})

test('the heartbeat url follows the live relay; with no status it is the recorded one, as before', async (t) => {
  const { ep, home } = await setup(t)
  assert.strictEqual(ep.report().url, 'https://box-phone.t.heyiris.io')
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.iris', 'phone.json'), 'utf8'))
  fs.writeFileSync(path.join(home, '.iris', 'phone.json'), JSON.stringify({ ...settings, tunnel: { name: 'box-phone' } }))
  const s = readSettings(home)
  const dir = path.join(home, '.iris', 'tunnels', s.tunnel.name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'tunnel.pid'), String(process.pid))
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ relays: [{ id: 'home', url: `https://${s.tunnel.name}.hivemesh.net`, up: false }, { id: 'cloud', url: `https://${s.tunnel.name}.irishive.net`, up: true }], updated_at: new Date().toISOString() }))
  const r = ep.report()
  assert.strictEqual(r.url, `https://${s.tunnel.name}.irishive.net`)
  assert.deepStrictEqual(r.urls, [`https://${s.tunnel.name}.irishive.net`])
})

// ---- #195843: removing someone cuts them off now ----

const OWNER = { id: 100, name: 'Owner Person', role: 'owner' }
const MEMBER = { id: 201, name: 'Test Member', role: 'trusted' }
const ACCESS = (memberIds = [201], extra = {}) => ({ data: { node_id: NODE, mode: 'ask', owner_id: 100, member_ids: memberIds, member_pass_ttl_s: 3600, key_rotated_at: null, ...extra } })

/** A NodeAccess whose platform answers with whatever `answer` holds (an object, or an error status). */
function accessWith (answer) {
  const box = { answer, calls: 0, rejected: 0 }
  box.access = new NodeAccess({
    getNodeId: () => NODE,
    request: async (p) => {
      box.calls++
      assert.strictEqual(p, `/api/v6/nodes/${NODE}/access`)
      if (typeof box.answer === 'number') { const e = new Error(`HTTP ${box.answer}`); e.statusCode = box.answer; throw e }
      return box.answer
    },
    onKeyRejected: () => { box.rejected++ },
    log: () => {}
  })
  return box
}

const pass = (viewer, ttlS = 3600) => signToken2({ key: KEY, nodeId: NODE, viewer, ttlS })

test('a removed member → 403 "no longer a member"; the owner and a current member are fine', { timeout: 10000 }, async (t) => {
  const box = accessWith(ACCESS([201]))
  await box.access.sync()
  const { port, eng } = await setup(t, { access: box.access })
  assert.strictEqual((await get(port, '/session', { authorization: `Bearer ${pass(MEMBER)}` })).status, 200, 'member still listed')
  assert.strictEqual((await get(port, '/session', { authorization: `Bearer ${pass(OWNER, 12 * 3600)}` })).status, 200, 'owner, 12 h pass')
  assert.strictEqual((await get(port, '/session', { authorization: `Bearer ${signToken({ key: KEY, nodeId: NODE })}` })).status, 200, 'hp1 = owner')
  const seen = eng.seen.length

  box.answer = ACCESS([])
  await box.access.sync()
  const r = await get(port, '/session', { authorization: `Bearer ${pass(MEMBER)}` })
  assert.strictEqual(r.status, 403)
  assert.deepStrictEqual(JSON.parse(r.body), { error: 'no longer a member' })
  assert.strictEqual((await upgrade(port, `/pty/abc/connect?iris_token=${pass(MEMBER)}`)).status, 403, 'the terminal too')
  assert.strictEqual(eng.seen.length, seen, 'the engine never heard of the removed member')
  assert.strictEqual((await get(port, '/session', { authorization: `Bearer ${pass(OWNER)}` })).status, 200, 'owner unaffected')
  assert.strictEqual((await get(port, '/session', { authorization: `Bearer ${signToken({ key: KEY, nodeId: NODE })}` })).status, 200, 'hp1 unaffected')
})

test('a removed member\'s open event stream and terminal are closed on the next sync; the owner\'s stay open', { timeout: 10000 }, async (t) => {
  const box = accessWith(ACCESS([201]))
  await box.access.sync()
  const { ep, port } = await setup(t, { access: box.access })
  const openSse = (token) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/event/forever', headers: { authorization: `Bearer ${token}` } }, (res) => res.once('data', () => resolve(res))).on('error', reject)
  })
  const memberSse = await openSse(pass(MEMBER))
  const memberWs = await upgrade(port, `/pty/abc/connect?iris_token=${pass(MEMBER)}`)
  assert.strictEqual(memberWs.status, 101)
  const ownerSse = await openSse(pass(OWNER))
  let ownerClosed = false
  ownerSse.on('close', () => { ownerClosed = true })
  const ended = Promise.all([new Promise((r) => memberSse.on('close', r)), new Promise((r) => memberWs.socket.on('close', r))])

  assert.strictEqual(ep.dropRemoved(), 0, 'still a member: nothing closed')
  box.answer = ACCESS([])
  await box.access.sync()
  assert.strictEqual(ep.dropRemoved(), 2)
  await ended
  await new Promise((r) => setTimeout(r, 100))
  assert.strictEqual(ownerClosed, false, 'the owner\'s stream is untouched')
  ownerSse.destroy()
})

test('access never answered (older platform, 404) → today\'s behaviour: every valid pass works, 12 h member passes too', { timeout: 10000 }, async (t) => {
  const box = accessWith(404)
  await box.access.sync()
  assert.strictEqual(box.access.known(), false)
  const { port } = await setup(t, { access: box.access })
  assert.strictEqual((await get(port, '/session', { authorization: `Bearer ${pass({ id: 999, name: 'Anyone', role: 'trusted' }, 12 * 3600)}` })).status, 200)
  // and a network failure before the first answer is the same
  const box2 = accessWith(503)
  await box2.access.sync()
  assert.strictEqual(box2.access.allows({ id: 999 }), true)
  assert.strictEqual(box2.access.memberMaxTtlS(), null)
})

test('once answered, a later failure keeps the last list (a removal is not undone by an outage)', async () => {
  const box = accessWith(ACCESS([]))
  await box.access.sync()
  assert.strictEqual(box.access.allows(MEMBER), false)
  for (const status of [500, 503, 404]) {
    box.answer = status
    await box.access.sync()
    assert.strictEqual(box.access.allows(MEMBER), false, `after ${status}`)
  }
  box.answer = { data: { owner_id: 'x' } }
  await box.access.sync()
  assert.strictEqual(box.access.allows(MEMBER), false, 'after a malformed answer')
  box.answer = ACCESS([201], { node_id: 'another-node' })
  await box.access.sync()
  assert.strictEqual(box.access.allows(MEMBER), false, 'an answer for another node is ignored')
})

test('TTL cap: once the platform answers, a non-owner pass may live 1 h (+5 min skew); the owner keeps 12 h', { timeout: 10000 }, async (t) => {
  const box = accessWith(ACCESS([201]))
  await box.access.sync()
  assert.strictEqual(box.access.memberMaxTtlS(), 3600 + 300)
  const { port } = await setup(t, { access: box.access })
  const st = async (tok) => (await get(port, '/session', { authorization: `Bearer ${tok}` })).status
  assert.strictEqual(await st(pass(MEMBER, 3600)), 200, 'member, 1 h')
  assert.strictEqual(await st(pass(MEMBER, 3600 + 300)), 200, 'member, 1 h + skew')
  assert.strictEqual(await st(pass(MEMBER, 2 * 3600)), 401, 'member, 2 h')
  assert.strictEqual(await st(pass(MEMBER, 12 * 3600)), 401, 'member, 12 h (an old platform pass)')
  assert.strictEqual(await st(pass(OWNER, 12 * 3600)), 200, 'owner, 12 h')
  assert.strictEqual(await st(signToken({ key: KEY, nodeId: NODE, ttlS: 12 * 3600 })), 200, 'hp1, 12 h')
  // verifyToken itself, for the record
  const why = (tok) => verifyToken(tok, { key: KEY, nodeId: NODE, memberMaxTtlS: 3900 }).why
  assert.strictEqual(why(pass(MEMBER, 2 * 3600)), 'token lives too long')
  assert.strictEqual(why(pass(OWNER, 12 * 3600)), undefined)
})

test('a 401 from /access is a rotated key: the daemon is told to pick up the new one; the list is kept', async () => {
  const box = accessWith(ACCESS([]))
  await box.access.sync()
  box.answer = 401
  await box.access.sync()
  assert.strictEqual(box.rejected, 1)
  assert.strictEqual(box.access.allows(MEMBER), false)
})

test('a rotated node key is read live: old passes stop, passes signed with the new key work — no restart', { timeout: 10000 }, async (t) => {
  let key = KEY
  const { port } = await setup(t, { getKey: () => key })
  const old = signToken({ key: KEY, nodeId: NODE })
  assert.strictEqual((await get(port, '/session', { authorization: `Bearer ${old}` })).status, 200)
  key = 'node-api-key-ROTATED'
  assert.strictEqual((await get(port, '/session', { authorization: `Bearer ${old}` })).status, 401, 'pass signed with the old key')
  assert.strictEqual((await get(port, '/session', { authorization: `Bearer ${signToken({ key, nodeId: NODE })}` })).status, 200, 'pass signed with the new key')
})

test('key rotated and not picked up → every pass refused "machine key changed — owner must re-connect"; back once picked up', { timeout: 10000 }, async (t) => {
  let revoked = false
  const eng = standInEngine()
  const enginePort = await listen(eng.server)
  const probe = http.createServer(); const free = await listen(probe); await new Promise((r) => probe.close(r))
  const home = makeHome({ phone: { enabled: true, url: 'https://box-phone.t.heyiris.io', port: free }, enginePort })
  const ep = new PhoneEndpoint({ getKey: () => KEY, getNodeId: () => NODE, keyRevoked: () => revoked, home, log: () => {} })
  ep.tick()
  await new Promise((r) => ep.server.once('listening', r))
  t.after(() => { ep.stop(); eng.server.closeEverything() })
  const owner = signToken({ key: KEY, nodeId: NODE })
  assert.strictEqual((await get(free, '/session', { authorization: `Bearer ${owner}` })).status, 200)
  revoked = true
  const r = await get(free, '/session', { authorization: `Bearer ${owner}` })
  assert.strictEqual(r.status, 401)
  assert.deepStrictEqual(JSON.parse(r.body), { error: 'machine_key_changed', message: 'machine key changed — owner must re-connect' })
  assert.strictEqual((await upgrade(free, `/pty/abc/connect?iris_token=${owner}`)).status, 401)
  revoked = false
  assert.strictEqual((await get(free, '/session', { authorization: `Bearer ${owner}` })).status, 200)
})

// #195776: the platform gives a teammate ('member') a phone pass only when the engine keeps members
// inside the shared projects, so the heartbeat says which engine it is (its /global/health version).
test('heartbeat engine_version: from the engine\'s /global/health, with its own credentials; absent when unknown', { timeout: 10000 }, async (t) => {
  const { ep, eng } = await setup(t)
  // the first tick already asked (before the stand-in had a version): let that answer land
  for (let i = 0; i < 50 && ep.versionFor === null; i++) await new Promise((r) => setTimeout(r, 20))
  eng.server.version = '1.18.272'
  ep.versionAt = 0
  const before = eng.probes.length
  await ep.refreshEngineVersion()
  assert.strictEqual(ep.report().engine_version, '1.18.272')
  assert.strictEqual(eng.probes.length, before + 1)
  assert.strictEqual(eng.probes.at(-1).headers.authorization, basic('opencode', ENGINE_PASSWORD))
  // asked at most once a minute
  await ep.refreshEngineVersion()
  assert.strictEqual(eng.probes.length, before + 1)
})

test('heartbeat engine_version: junk is never reported, and no engine means none', { timeout: 10000 }, async (t) => {
  const { ep, eng } = await setup(t)
  eng.server.version = '1.18.272; rm -rf /'
  ep.versionAt = 0
  await ep.refreshEngineVersion()
  assert.strictEqual('engine_version' in ep.report(), false)
  const none = makeHome({ phone: null })
  const off = new PhoneEndpoint({ getKey: () => KEY, getNodeId: () => NODE, home: none, now: () => NOW, log: () => {} })
  await off.refreshEngineVersion()
  assert.strictEqual('engine_version' in off.report(), false)
})

// ---- IRIS in the browser (#196231): the web app loads from the machine's own relay address ----
// A browser cannot put a header on the page's own <script>/<link> loads, so a pass opened once with
// ?iris_token= becomes a host-only cookie for that machine, and the address bar is cleaned.

const PASS_COOKIE = '__Host-iris_pass'
const cookieOf = (setCookie) => [].concat(setCookie || []).find((c) => c.startsWith(PASS_COOKIE + '='))

test('extractToken: the pass cookie is read last — header, then ?iris_token=, then the cookie', () => {
  const c = `theme=dark; ${PASS_COOKIE}=from-cookie; other=1`
  assert.strictEqual(extractToken({ cookie: c }, '/').token, 'from-cookie')
  assert.strictEqual(extractToken({ cookie: c }, '/?iris_token=from-query').token, 'from-query')
  assert.strictEqual(extractToken({ cookie: c, authorization: 'Bearer from-header' }, '/?iris_token=q').token, 'from-header')
  assert.strictEqual(extractToken({ cookie: 'x-iris_pass=nope; __Host-iris_passX=nope' }, '/').token, null, 'only the exact name counts')
  assert.strictEqual(extractToken({ cookie: c }, '/?iris_token=q').fromQuery, true)
  assert.strictEqual(extractToken({ cookie: c }, '/').fromQuery, false)
})

test('opening the machine with ?iris_token=: a same-origin hand-over page to the clean address, pass cookie set host-only, HttpOnly, Strict, until the pass expires', { timeout: 10000 }, async (t) => {
  const { port, eng, token } = await setup(t)
  const before = eng.seen.length
  const r = await get(port, `/session/abc?x=1&iris_token=${encodeURIComponent(token)}`, { accept: 'text/html', 'sec-fetch-mode': 'navigate' })
  // 200, not 302: a redirect would still be part of the cross-site navigation from heyiris.io, and
  // the browser would withhold the Strict cookie on the clean page (the first real run, 2026-12-11).
  assert.strictEqual(r.status, 200)
  assert.strictEqual(r.headers.location, undefined)
  assert.ok(r.body.includes('location.replace("/session/abc?x=1")'), 'moves itself to the clean address')
  assert.ok(r.body.includes('url=/session/abc?x=1'), 'and a meta refresh if scripts are off')
  assert.ok(!r.body.includes(token), 'the pass never appears in the page or the address bar')
  const c = cookieOf(r.headers['set-cookie'])
  assert.ok(c, 'the pass cookie is set')
  assert.ok(c.startsWith(`${PASS_COOKIE}=${token};`))
  for (const attr of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Strict']) assert.ok(c.split('; ').includes(attr), attr)
  assert.ok(!/;\s*Domain=/i.test(c), 'host-only: never shared with another machine or heyiris.io')
  const maxAge = Number((c.match(/Max-Age=(\d+)/) || [])[1])
  assert.ok(maxAge > 43000 && maxAge <= 43200, `lives as long as the pass, got ${maxAge}`)
  assert.strictEqual(eng.seen.length, before, 'the redirect itself never reaches the engine')
})

test('the pass cookie alone opens pages, API calls and the terminal; it never reaches the engine', { timeout: 10000 }, async (t) => {
  const { port, eng, token } = await setup(t)
  const r = await get(port, '/session?directory=%2Ftmp', { cookie: `theme=dark; ${PASS_COOKIE}=${token}` })
  assert.strictEqual(r.status, 200)
  const last = eng.seen.at(-1)
  assert.strictEqual(last.headers.authorization, basic('opencode', ENGINE_PASSWORD))
  assert.ok(!JSON.stringify(last.headers).includes(token), 'the pass never reaches the engine')
  assert.strictEqual(last.headers.cookie, 'theme=dark', 'the app\'s own cookies still pass through')
  // an API call carrying a header and no query is not redirected
  const api = await get(port, '/session', { authorization: basic('iris', token) })
  assert.strictEqual(api.status, 200)
  // the terminal (WebSocket) with only the cookie
  const up = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/pty/1/connect', headers: { connection: 'Upgrade', upgrade: 'websocket', cookie: `${PASS_COOKIE}=${token}` } })
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode) })
    req.on('response', (res) => resolve(res.statusCode))
    req.end()
  })
  assert.strictEqual(up, 101)
})

test('a bad, expired or other-node pass in the cookie is refused like any other: 401, engine never hears of it', { timeout: 10000 }, async (t) => {
  const { port, eng } = await setup(t)
  const before = eng.seen.length
  for (const bad of ['junk', signToken({ key: KEY, nodeId: 'other-node' }), signToken({ key: 'wrong', nodeId: NODE })]) {
    const r = await get(port, '/', { cookie: `${PASS_COOKIE}=${bad}` })
    assert.strictEqual(r.status, 401)
    assert.ok(!cookieOf(r.headers['set-cookie']), 'nothing is set for a refused pass')
  }
  const q = await get(port, '/?iris_token=junk', { accept: 'text/html', 'sec-fetch-mode': 'navigate' })
  assert.strictEqual(q.status, 401, 'a bad pass in the query is never turned into a cookie')
  assert.strictEqual(eng.seen.length, before)
})

test('the hand-over page never leaves this machine and escapes what it echoes', { timeout: 10000 }, async (t) => {
  const { port, token } = await setup(t)
  const nav = { accept: 'text/html', 'sec-fetch-mode': 'navigate' }
  const evil = await get(port, `//evil.example/x?iris_token=${encodeURIComponent(token)}`, nav)
  assert.strictEqual(evil.status, 200)
  assert.ok(!evil.body.includes('evil.example'), 'a //host path falls back to /')
  assert.ok(evil.body.includes('location.replace("/")'))
  const xss = await get(port, `/a?q=%22%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E&iris_token=${encodeURIComponent(token)}`, nav)
  assert.ok(!/<script>alert/i.test(xss.body), 'no markup from the address reaches the page')
})

// #196094 — the machine's screen, through the same gate, to its owner only.
function standInViewer () {
  const seen = []
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers })
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(`viewer:${req.url}`)
  })
  server.on('upgrade', (req, socket) => {
    seen.push({ url: req.url, headers: req.headers, upgrade: true })
    sockets.add(socket)
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', (d) => socket.write('vnc:' + d))
  })
  server.closeEverything = () => { for (const s of sockets) s.destroy(); server.closeAllConnections(); server.close() }
  return { server, seen }
}

async function setupScreen (t, opts = {}) {
  const v = standInViewer()
  const viewerPort = await listen(v.server)
  t.after(() => v.server.closeEverything())
  const s = await setup(t, { ...opts, screen: () => (opts.noScreen ? null : { port: viewerPort }) })
  return { ...s, viewer: v, viewerPort }
}

const ownerPass = () => signToken2({ key: KEY, nodeId: NODE, viewer: { id: 7, name: 'Owner', role: 'owner' } })
const memberPass = () => signToken2({ key: KEY, nodeId: NODE, viewer: { id: 9, name: 'Teammate', role: 'editor' } })

test('screen: the owner reaches the viewer; no engine credentials, no pass, no viewer header go there', { timeout: 10000 }, async (t) => {
  const { port, viewer, viewerPort, eng, token } = await setupScreen(t)
  for (const pass of [token, ownerPass()]) {
    const r = await get(port, '/__iris/screen/app/ui.js?x=1', { authorization: basic('iris', pass), 'x-iris-viewer': 'forged', cookie: `__Host-iris_pass=${pass}; theme=dark` })
    assert.strictEqual(r.status, 200)
    assert.strictEqual(r.body, 'viewer:/app/ui.js?x=1')
    const h = viewer.seen.at(-1).headers
    assert.strictEqual(h.host, `127.0.0.1:${viewerPort}`)
    assert.strictEqual(h.authorization, undefined, 'neither the pass nor the engine password reaches the viewer')
    assert.strictEqual(h['x-iris-viewer'], undefined)
    assert.strictEqual(h.cookie, 'theme=dark', 'our pass cookie is removed, the rest kept')
    assert.ok(!JSON.stringify(h).includes(pass))
  }
  assert.strictEqual(eng.seen.length, 0, 'nothing went to the engine')
})

test('screen: the root sends the browser to the connected viewer page, on this machine', { timeout: 10000 }, async (t) => {
  const { port, token } = await setupScreen(t)
  for (const p of ['/__iris/screen', '/__iris/screen/']) {
    const r = await get(port, p, { authorization: basic('iris', token) })
    assert.strictEqual(r.status, 302)
    assert.strictEqual(r.headers.location, '/__iris/screen/vnc.html?autoconnect=1&resize=scale&reconnect=1&path=__iris%2Fscreen%2Fwebsockify')
  }
})

test('screen: a pass in the link becomes the cookie, and the browser comes back to the screen, not to /', { timeout: 10000 }, async (t) => {
  const { port, token } = await setupScreen(t)
  const r = await get(port, `/__iris/screen/?iris_token=${encodeURIComponent(token)}`, { 'sec-fetch-mode': 'navigate' })
  assert.strictEqual(r.status, 200)
  assert.match(String(r.headers['set-cookie']), /^__Host-iris_pass=/)
  assert.match(r.body, /location\.replace\("\/__iris\/screen\/"\)/)
})

test('screen: refused to a shared member, without a pass, with remote access off, and where there is no screen', { timeout: 10000 }, async (t) => {
  const { port, viewer } = await setupScreen(t)
  let r = await get(port, '/__iris/screen/vnc.html', { authorization: basic('iris', memberPass()) })
  assert.strictEqual(r.status, 403)
  assert.strictEqual(JSON.parse(r.body).error, 'screen_owner_only')
  const ws = await upgrade(port, `/__iris/screen/websockify?iris_token=${encodeURIComponent(memberPass())}`)
  assert.strictEqual(ws.status, 403, 'the WebSocket (the actual screen) is refused the same way')
  r = await get(port, '/__iris/screen/vnc.html')
  assert.strictEqual(r.status, 401)
  r = await get(port, '/__iris/screen/vnc.html', { authorization: basic('iris', signToken({ key: 'another-key', nodeId: NODE })) })
  assert.strictEqual(r.status, 401)
  assert.strictEqual(viewer.seen.length, 0, 'nothing refused reached the viewer')

  const off = await setupScreen(t, { remote: false })
  r = await get(off.port, '/__iris/screen/vnc.html', { authorization: basic('iris', off.token) })
  assert.strictEqual(r.status, 403)
  const none = await setupScreen(t, { noScreen: true })
  r = await get(none.port, '/__iris/screen/vnc.html', { authorization: basic('iris', none.token) })
  assert.strictEqual(r.status, 404)
  assert.strictEqual(JSON.parse(r.body).error, 'no_screen')
})

test('screen: a member keeps the engine; only the screen is owner-only', { timeout: 10000 }, async (t) => {
  const { port } = await setupScreen(t)
  const r = await get(port, '/session', { authorization: basic('iris', memberPass()) })
  assert.strictEqual(r.status, 200)
  for (const p of ['/__iris/screenshot', '/__iris/screens/x', '/x/__iris/screen/']) {
    const e = await get(port, p, { authorization: basic('iris', memberPass()) })
    assert.notStrictEqual(e.status, 403, `${p} is not the screen`)
  }
})

test('screen: the VNC WebSocket is proxied both ways under the prefix', { timeout: 10000 }, async (t) => {
  const { port, viewer, token } = await setupScreen(t)
  const r = await upgrade(port, `/__iris/screen/websockify?iris_token=${encodeURIComponent(token)}`)
  assert.strictEqual(r.status, 101)
  const seen = viewer.seen.at(-1)
  assert.strictEqual(seen.upgrade, true)
  assert.strictEqual(seen.url, '/websockify')
  assert.strictEqual(seen.headers.authorization, undefined)
  const back = await new Promise((resolve) => { r.socket.once('data', (d) => resolve(String(d))); r.socket.write('RFB 003.008\n') })
  assert.strictEqual(back, 'vnc:RFB 003.008\n')
  r.socket.destroy()
})

test('screen: the heartbeat says whether this machine has one', { timeout: 10000 }, async (t) => {
  const yes = await setupScreen(t)
  assert.strictEqual(yes.ep.report().screen, true)
  const no = await setupScreen(t, { noScreen: true })
  assert.strictEqual(no.ep.report().screen, false)
})
