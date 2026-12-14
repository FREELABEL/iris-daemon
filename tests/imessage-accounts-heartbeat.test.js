'use strict'
/**
 * #196678 — a node says WHOSE iMessage it holds (the handles it sends from), so Hive can route
 * "sweep this Apple ID's Messages" to the right Mac. Fixture shape is the read-only query's real
 * output on the Bisnow Mac, 2026-12-14 (handles replaced).
 */
const test = require('node:test')
const assert = require('node:assert')
const { parseImessageAccounts, createImessageAccountsCache, QUERY } = require('../daemon/imessage-accounts')

const BISNOW = 'E:Me@Example.com|4754\nP:+1 (555) 010-0100|246\n'

test('parses handles, kind and recent send counts; emails lower-cased, phones digits only', () => {
  assert.deepStrictEqual(parseImessageAccounts(BISNOW), [
    { handle: 'me@example.com', kind: 'email', sent: 4754 },
    { handle: '+15550100100', kind: 'phone', sent: 246 },
  ])
})

test('a garbled answer throws instead of reading as "no accounts"; empty is an empty list', () => {
  assert.throws(() => parseImessageAccounts('Error: unable to open database file'))
  assert.deepStrictEqual(parseImessageAccounts(''), [])
})

test('the query reads only the owner\'s own sent rows, and only the account column', () => {
  assert.ok(/is_from_me = 1/.test(QUERY))
  for (const leak of ['text', 'handle_id', 'chat', 'attributedBody', 'destination_caller_id']) assert.ok(!QUERY.includes(leak), leak)
})

test('the heartbeat payload carries the handles once the background refresh lands, and never blocks', async () => {
  const cache = createImessageAccountsCache({ platform: 'darwin', runProbe: async () => BISNOW })
  assert.strictEqual(cache.snapshot().accounts, null)
  await cache._state.inflight
  assert.strictEqual(cache.snapshot().accounts.length, 2)
})

test('a failed read keeps the last list and says why', async () => {
  let fail = false
  const cache = createImessageAccountsCache({ platform: 'darwin', refreshMs: 0, runProbe: async () => { if (fail) throw new Error('chat.db is not readable'); return BISNOW } })
  await cache.refresh()
  fail = true
  await cache.refresh()
  const s = cache.snapshot()
  assert.strictEqual(s.accounts.length, 2)
  assert.match(s.accounts_reason, /not readable/)
})

test('off macOS it says so and never probes', () => {
  let probed = false
  const cache = createImessageAccountsCache({ platform: 'linux', runProbe: async () => { probed = true; return '' } })
  assert.match(cache.snapshot().accounts_reason, /macOS/)
  assert.strictEqual(probed, false)
})
