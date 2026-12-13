'use strict'

// #196158 — a test may load the real local model only when asked to. A reachable Ollama on a shared
// host (iris-hive-001: 4 cores, Ollama installed for real work) is not consent: every full
// `node --test` there loaded a 7.6 GB model and helped drive load to 195.

const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { realModel, TEST_KEEP_ALIVE } = require('./fixtures/real-model')
const { create } = require('../decide/engines/ollama')

const tagsOk = (model) => async () => ({ json: async () => ({ models: [{ name: model }] }) })

test('without IRIS_TEST_REAL_MODEL=1, Ollama is never even contacted', async () => {
  for (const env of [{}, { IRIS_TEST_REAL_MODEL: '0' }, { IRIS_TEST_REAL_MODEL: 'true' }]) {
    let calls = 0
    const r = await realModel({ env, fetchImpl: async () => { calls++; throw new Error('must not contact Ollama') } })
    assert.strictEqual(r.run, false)
    assert.strictEqual(calls, 0, `contacted Ollama with env ${JSON.stringify(env)}`)
    assert.match(r.reason, /opt in with IRIS_TEST_REAL_MODEL=1/)
  }
})

test('opted in: runs, and every request asks the model to unload shortly after', async () => {
  const bodies = []
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/api/tags')) return tagsOk(process.env.IRIS_DECIDE_MODEL || 'qwen3:4b')()
    bodies.push(JSON.parse(init.body))
    return { ok: true, json: async () => ({ logprobs: [{ top_logprobs: [{ token: 'A', logprob: 0 }] }] }) }
  }
  const r = await realModel({ env: { IRIS_TEST_REAL_MODEL: '1' }, fetchImpl })
  assert.strictEqual(r.run, true)
  await r.engine.complete('q', ['A'])
  assert.strictEqual(bodies[0].keep_alive, TEST_KEEP_ALIVE)
})

test('opted in but the model is missing or Ollama is down: skipped with the reason, not failed', async () => {
  const missing = await realModel({ env: { IRIS_TEST_REAL_MODEL: '1' }, fetchImpl: tagsOk('other:1b') })
  assert.strictEqual(missing.run, false)
  const down = await realModel({ env: { IRIS_TEST_REAL_MODEL: '1' }, fetchImpl: async () => { throw new Error('ECONNREFUSED') } })
  assert.strictEqual(down.run, false)
  assert.match(down.reason, /ECONNREFUSED/)
})

test('production engine does not send keep_alive unless asked (Ollama default stays)', async () => {
  let body
  const e = create({ fetchImpl: async (_, init) => { body = JSON.parse(init.body); return { ok: true, json: async () => ({ logprobs: [{ top_logprobs: [] }] }) } } })
  await e.complete('q', ['A'])
  assert.ok(!('keep_alive' in body))
})

test('no test file reaches the local model except through the opt-in gate', () => {
  // A test that calls the real engine (or Ollama's API) directly would bring the bug back.
  const dir = __dirname
  const offenders = fs.readdirSync(dir).filter(f => f.endsWith('.test.js') && f !== path.basename(__filename))
    .filter(f => /engines\/ollama|\/api\/(tags|generate|chat)\b|11434\/api/.test(fs.readFileSync(path.join(dir, f), 'utf8')))
  assert.deepStrictEqual(offenders, [], 'use tests/fixtures/real-model.js realModel() instead')
})
