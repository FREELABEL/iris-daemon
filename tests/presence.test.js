/**
 * Presence (#195823, epic #195822) — a personal machine lends itself only while its owner is
 * away, and "could not tell" never reads as "away".
 */

const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Presence, readLending, writeLending, parseIoreg, parseWindows, parseLoginctl, lendable } = require('../daemon/presence')

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'presence-'))

test('ioreg: HIDIdleTime nanoseconds become seconds; no key is unknown', () => {
  // The real shape, trimmed (MacBook Pro, 2026-12-05).
  const out = '+-o IOHIDSystem  <class IOHIDSystem, id 0x100000471>\n    {\n      "HIDIdleTime" = 734125083\n    }\n'
  assert.strictEqual(parseIoreg(out), 0)
  assert.strictEqual(parseIoreg('"HIDIdleTime" = 612000000000'), 612)
  assert.strictEqual(parseIoreg(''), null)
  assert.strictEqual(parseIoreg(null), null)
})

test('windows: session 0 (a service) is unknown, not "away for days"', () => {
  assert.strictEqual(parseWindows('0 500000 1000'), null)
  assert.strictEqual(parseWindows('1 500000 440000'), 60)
})

test('windows: the 32-bit tick counter wrapping does not produce a negative or huge idle', () => {
  // TickCount wrapped past 2^31 and reads negative; the last input was just before the wrap.
  assert.strictEqual(parseWindows('2 -2147483000 2147483000'), 1)
  assert.strictEqual(parseWindows('garbage'), null)
})

test('loginctl: an active local desktop that is not idle means someone is here', () => {
  const now = 1_800_000_000_000
  const desktop = 'Type=wayland\nRemote=no\nActive=yes\nIdleHint=no\nIdleSinceHint=0'
  const ssh = 'Type=tty\nRemote=yes\nActive=yes\nIdleHint=no\nIdleSinceHint=0'
  assert.strictEqual(parseLoginctl([ssh, desktop], now), 0)
})

test('loginctl: idle desktop reports how long; SSH logins never count as a person', () => {
  const now = 1_800_000_000_000
  const idle = `Type=x11\nRemote=no\nActive=yes\nIdleHint=yes\nIdleSinceHint=${(now - 900_000) * 1000}`
  const ssh = 'Type=tty\nRemote=yes\nActive=yes\nIdleHint=no\nIdleSinceHint=0'
  assert.strictEqual(parseLoginctl([idle, ssh], now), 900)
  // A headless server: only SSH sessions. Unknown — such a machine should be "always".
  assert.strictEqual(parseLoginctl([ssh], now), null)
})

test('settings: missing or broken file is "always", the old behaviour', () => {
  const home = tmpHome()
  assert.deepStrictEqual(readLending(home), { mode: 'always', idle_after_seconds: 600 })
  fs.mkdirSync(path.join(home, '.iris'), { recursive: true })
  fs.writeFileSync(path.join(home, '.iris', 'lending.json'), '{not json')
  assert.strictEqual(readLending(home).mode, 'always')
})

test('settings: when_idle is clamped to 1..240 minutes', () => {
  const home = tmpHome()
  writeLending({ mode: 'when_idle', idle_minutes: 10 }, home)
  assert.deepStrictEqual(readLending(home), { mode: 'when_idle', idle_after_seconds: 600 })
  writeLending({ mode: 'when_idle', idle_minutes: 9999 }, home)
  assert.strictEqual(readLending(home).idle_after_seconds, 240 * 60)
  writeLending({ mode: 'when_idle', idle_minutes: 0 }, home)
  assert.strictEqual(readLending(home).idle_after_seconds, 10 * 60) // 0 is not a choice; default
})

test('lendable: only a measured idle past the threshold lends', () => {
  const l = { mode: 'when_idle', idle_after_seconds: 600 }
  assert.strictEqual(lendable(l, 600), true)
  assert.strictEqual(lendable(l, 599), false)
  assert.strictEqual(lendable(l, null), false)
  assert.strictEqual(lendable({ mode: 'always' }, null), true)
})

test('an "always" machine is never probed', async () => {
  let probed = 0
  const p = new Presence({ home: tmpHome(), probe: async () => { probed++; return { idle: 1, method: 't' } } })
  await p.refresh()
  assert.strictEqual(probed, 0)
  assert.strictEqual(p.report().mode, 'always')
})

test('report: a failed probe is unknown, and is reported as such', async () => {
  const home = tmpHome()
  writeLending({ mode: 'when_idle', idle_minutes: 10 }, home)
  const p = new Presence({ home, probe: async () => { throw new Error('ioreg missing') } })
  await p.refresh()
  const r = p.report()
  assert.strictEqual(r.mode, 'when_idle')
  assert.strictEqual(r.idle_seconds, null)
  assert.strictEqual(r.idle_after_seconds, 600)
})

test('the owner coming back fires onChange once, so the daemon can tell the hub at once', async () => {
  const home = tmpHome()
  writeLending({ mode: 'when_idle', idle_minutes: 10 }, home)
  let idle = 3600
  const changes = []
  const p = new Presence({ home, probe: async () => ({ idle, method: 't' }), onChange: (c) => changes.push(c) })
  await p.refresh()            // first reading: no change to report
  await p.refresh()            // still away
  idle = 2                     // they sat down
  await p.refresh()
  await p.refresh()            // still here: no second event
  assert.deepStrictEqual(changes, [{ lendable: false, idle_seconds: 2 }])
  idle = 700                   // gone again
  await p.refresh()
  assert.deepStrictEqual(changes[1], { lendable: true, idle_seconds: 700 })
})
