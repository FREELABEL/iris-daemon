'use strict'

// #195839 — on a shared machine the daemon's local API answers only its own OS user, not iris-agent.
const test = require('node:test')
const assert = require('node:assert')
const { guard, peerUid, parseProcNetTcp, hexPort } = require('../daemon/local-peer')

// The daemon listens on 3200 (0x0C80); a client connected from port 51000 (0xC738).
const TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:0C80 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 11111 1 0000000000000000 100 0 0 10 0
   1: 0100007F:C738 0100007F:0C80 01 00000000:00000000 00:00000000 00000000  1001        0 22222 1 0000000000000000 20 4 30 10 -1
   2: 0100007F:0C80 0100007F:C738 01 00000000:00000000 00:00000000 00000000  1000        0 33333 1 0000000000000000 20 4 30 10 -1
   3: 0100007F:C739 0100007F:0C80 01 00000000:00000000 00:00000000 00000000  1000        0 44444 1 0000000000000000 20 4 30 10 -1
`
const read = (f) => (f === '/proc/net/tcp' ? TCP : '')

test('parses /proc/net/tcp and finds the uid of the client end of a connection', () => {
  assert.strictEqual(hexPort(3200), '0C80')
  assert.strictEqual(parseProcNetTcp(TCP).length, 4)
  assert.strictEqual(peerUid({ remotePort: 51000, localPort: 3200 }, read), 1001)
  assert.strictEqual(peerUid({ remotePort: 51001, localPort: 3200 }, read), 1000)
  assert.strictEqual(peerUid({ remotePort: 40000, localPort: 3200 }, read), null)
})

function run (mw, { remotePort, remoteAddress = '127.0.0.1', method = 'POST', path = '/execute-script' }) {
  let status = null; let nexted = false
  const res = { status (s) { status = s; return this }, json () { return this } }
  mw({ socket: { remotePort, localPort: 3200, remoteAddress }, method, path }, res, () => { nexted = true })
  return nexted ? 'next' : status
}

test('guard: the daemon\'s own uid passes; iris-agent gets 403 except GET /health; unknown local is refused', () => {
  const mw = guard({ enabled: true, allowUids: [1000, 0], read, platform: 'linux', log: () => {} })
  assert.strictEqual(run(mw, { remotePort: 51001 }), 'next', 'uid 1000 (the daemon\'s user)')
  assert.strictEqual(run(mw, { remotePort: 51000 }), 403, 'uid 1001 (iris-agent) → /execute-script refused')
  assert.strictEqual(run(mw, { remotePort: 51000, method: 'DELETE', path: '/files' }), 403)
  assert.strictEqual(run(mw, { remotePort: 51000, method: 'GET', path: '/health' }), 'next', 'health is fine')
  assert.strictEqual(run(mw, { remotePort: 40000 }), 403, 'loopback, owner unknown → refused')
  assert.strictEqual(run(mw, { remotePort: 40000, remoteAddress: '100.64.1.2' }), 'next', 'another host → left to the route\'s own auth')
})

test('guard is a no-op unless enabled, and off a Linux /proc', () => {
  assert.strictEqual(run(guard({ enabled: false, read, platform: 'linux' }), { remotePort: 51000 }), 'next')
  assert.strictEqual(run(guard({ enabled: true, read, platform: 'darwin' }), { remotePort: 51000 }), 'next')
})
