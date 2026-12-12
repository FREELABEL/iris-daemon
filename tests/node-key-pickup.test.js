'use strict'

// #195843 — the platform rotates the node key when the owner cuts someone off. A running daemon picks
// up the new key (config on disk first, else re-register) instead of 401-ing until a restart.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { pickUpNodeKey } = require('../daemon/node-key-heal')
const { Heartbeat } = require('../daemon/heartbeat')

function cfg (obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nkp-'))
  const f = path.join(dir, 'config.json')
  if (obj) fs.writeFileSync(f, JSON.stringify(obj))
  return f
}

test('a different key already on disk is adopted without re-registering', async () => {
  let healed = 0
  const r = await pickUpNodeKey({ currentKey: 'old', configPath: cfg({ node_api_key: 'new-on-disk' }), heal: async () => { healed++; return { healed: true, apiKey: 'x' } } })
  assert.deepStrictEqual(r, { apiKey: 'new-on-disk', source: 'config' })
  assert.strictEqual(healed, 0)
})

test('the same key on disk (or none) → re-register with the signed-in account', async () => {
  for (const f of [cfg({ node_api_key: 'old' }), cfg(null)]) {
    const r = await pickUpNodeKey({ currentKey: 'old', configPath: f, heal: async () => ({ healed: true, apiKey: 'reissued', nodeId: 'n1' }) })
    assert.deepStrictEqual(r, { apiKey: 'reissued', source: 'heal', nodeId: 'n1' })
  }
})

test('nothing to pick up → null, never throws', async () => {
  assert.strictEqual(await pickUpNodeKey({ currentKey: 'old', configPath: cfg({ node_api_key: 'old' }), heal: async () => ({ healed: false, reason: 'not-signed-in' }) }), null)
  assert.strictEqual(await pickUpNodeKey({ currentKey: 'old', configPath: cfg(null), heal: async () => { throw new Error('boom') } }), null)
})

test('a 401 heartbeat calls onAuthRejected (the daemon\'s key pick-up); other failures do not', async () => {
  for (const [status, want] of [[401, 1], [500, 0], [403, 0]]) {
    const cloud = { sendHeartbeat: async () => { const e = new Error(`HTTP ${status}`); e.statusCode = status; throw e } }
    const hb = new Heartbeat(cloud, 30000)
    let n = 0
    hb.onAuthRejected = () => { n++ }
    const err = console.error
    console.error = () => {}
    try { await hb.ping() } finally { console.error = err }
    assert.strictEqual(n, want, `HTTP ${status}`)
    if (hb.stop) hb.stop()
  }
})
