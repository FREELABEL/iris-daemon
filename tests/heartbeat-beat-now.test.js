/**
 * Heartbeat.beatNow (#195823) — the owner coming back must reach the hub in seconds, but an early
 * beat must never become a burst, never fire against a hub in backoff, and never overlap a beat.
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Heartbeat } = require('../daemon/heartbeat')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function hb (send) {
  const h = new Heartbeat({ sendHeartbeat: send || (async () => ({ dispatched_count: 0 })) }, 60000)
  h.getStateCallback = () => ({})
  return h
}

test('brings the next beat forward when healthy', async () => {
  let sent = 0
  const h = hb(async () => { sent++; return { dispatched_count: 0 } })
  h.start()
  assert.equal(h.beatNow(), true)
  await sleep(30)
  h.stop()
  assert.equal(sent, 1)
})

test('at most once every 5 s', async () => {
  let sent = 0
  const h = hb(async () => { sent++; return { dispatched_count: 0 } })
  h.start()
  assert.equal(h.beatNow(), true)
  await sleep(20)
  assert.equal(h.beatNow(), false)
  await sleep(20)
  h.stop()
  assert.equal(sent, 1)
})

test('never while the hub is unreachable, and never once stopped', () => {
  const h = hb()
  assert.equal(h.beatNow(), false) // not started
  h.start()
  h.state = 'open'
  assert.equal(h.beatNow(), false)
  h.stop()
})

test('a request during a beat in flight is followed by another beat, not overlapped', async () => {
  let inFlight = 0
  let maxInFlight = 0
  let sent = 0
  const h = hb(async () => {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); sent++
    await sleep(40)
    inFlight--
    return { dispatched_count: 0 }
  })
  h.start()
  h.beatNow()
  await sleep(10)          // first early beat is in flight
  h._lastEarlyBeatAt = 0   // (skip the 5 s spacing for the test)
  assert.equal(h.beatNow(), true)
  await sleep(120)
  h.stop()
  assert.equal(maxInFlight, 1)
  assert.equal(sent, 2)
})
