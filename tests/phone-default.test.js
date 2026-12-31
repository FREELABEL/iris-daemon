'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { PhoneDefault, whyNot, cliIdentity, fallbackTunnelName, phoneFile, BACKOFF_MS, FALLBACK_NAME_AFTER } = require('../daemon/phone-default')

// #198027 — phone & browser access on by default once the machine is signed in as its owner.

const OWNER = '193'
const BIN = '/fake/iris'

function makeHome ({ sdk = `IRIS_API_KEY=k\nIRIS_USER_ID=${OWNER}\n`, phone, remote } = {}) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-default-'))
  fs.mkdirSync(path.join(h, '.iris', 'sdk'), { recursive: true })
  if (sdk !== null) fs.writeFileSync(path.join(h, '.iris', 'sdk', '.env'), sdk)
  if (phone !== undefined) fs.writeFileSync(phoneFile(h), typeof phone === 'string' ? phone : JSON.stringify(phone))
  if (remote !== undefined) fs.writeFileSync(path.join(h, '.iris', 'remote-access.json'), JSON.stringify(remote))
  return h
}

/** What `iris hive phone on --yes --json` does to phone.json, success or rollback. */
function fakeCli (home, { ok = true, calls = [] } = {}) {
  return async (bin, args) => {
    calls.push([bin, ...args])
    const name = args.includes('--name') ? args[args.indexOf('--name') + 1] : 'box-phone'
    if (ok) {
      const url = `https://${name}.t.heyiris.io`
      fs.writeFileSync(phoneFile(home), JSON.stringify({ enabled: true, port: 3291, url, node: '/usr/bin/node', tunnel: { name, runner: '/r', zones: [] } }))
      return { code: 0, stdout: JSON.stringify({ ok: true, enabled: true, url, tunnel_name: name }) + '\n', stderr: '', error: null }
    }
    // The CLI's rollback after a failed tunnel start: settings back to off, file left behind.
    fs.writeFileSync(phoneFile(home), JSON.stringify({ enabled: false, port: 3291, url: null, tunnel: null }))
    return { code: 1, stdout: JSON.stringify({ ok: false, error: 'the tunnel did not open: name taken' }) + '\n', stderr: '', error: 'exit 1' }
  }
}

function make (home, o = {}) {
  let t = 1_800_000_000_000
  const logs = []
  const pd = new PhoneDefault({
    getOwnerUserId: () => OWNER,
    getNodeName: () => 'Alexs-MacBook.local',
    home,
    env: {},
    isMachine: () => false,
    findIris: () => BIN,
    now: () => t,
    log: (m) => logs.push(m),
    ...o
  })
  return { pd, logs, advance: (ms) => { t += ms } }
}

test('whyNot: every rule that keeps it off, and the one case that turns it on', () => {
  const base = { ownerUserId: OWNER, irisBin: BIN, env: {} }
  assert.strictEqual(whyNot({ ...base, home: makeHome() }), null)
  assert.match(whyNot({ ...base, home: makeHome({ phone: { enabled: false } }) }), /phone\.json exists/)
  assert.match(whyNot({ ...base, home: makeHome({ phone: { enabled: true, url: 'https://x' } }) }), /phone\.json exists/)
  assert.match(whyNot({ ...base, home: makeHome({ phone: 'not json' }) }), /phone\.json exists/, 'an unreadable file is still the owner\'s')
  assert.match(whyNot({ ...base, home: makeHome({ remote: { allow: false } }) }), /Allow access to this computer/)
  assert.strictEqual(whyNot({ ...base, home: makeHome({ remote: { allow: true } }) }), null)
  assert.match(whyNot({ ...base, home: makeHome(), env: { IRIS_PHONE_ACCESS: 'off' } }), /IRIS_PHONE_ACCESS/)
  assert.match(whyNot({ ...base, home: makeHome(), isMachine: true }), /cloud machine/)
  assert.match(whyNot({ ...base, home: makeHome(), ownerUserId: null }), /owner is not known/)
  assert.match(whyNot({ ...base, home: makeHome({ sdk: null }) }), /not signed in/)
  assert.match(whyNot({ ...base, home: makeHome({ sdk: 'IRIS_USER_ID=193\n' }) }), /not signed in/, 'an id without a key is not signed in')
  assert.match(whyNot({ ...base, home: makeHome({ sdk: 'IRIS_API_KEY=k\nIRIS_USER_ID=5083\n' }) }), /account 5083, but this machine belongs to account 193/)
  assert.match(whyNot({ ...base, home: makeHome(), irisBin: null }), /not installed/)
})

test('cliIdentity reads the sign-in IRIS Desktop and the CLI share', () => {
  assert.deepStrictEqual(cliIdentity(makeHome({ sdk: 'FL_API_TOKEN="t"\nIRIS_USER_ID=42\n' })), { userId: '42', hasKey: true })
  assert.deepStrictEqual(cliIdentity(makeHome({ sdk: 'IRIS_USER_ID=0\nIRIS_API_KEY=k\n' })), { userId: null, hasKey: true })
  assert.deepStrictEqual(cliIdentity(makeHome({ sdk: null })), { userId: null, hasKey: false })
})

test('no phone.json + signed in as the owner: runs `iris hive phone on` once and marks it a default', async () => {
  const home = makeHome()
  const calls = []
  const { pd } = make(home, { run: fakeCli(home, { calls }) })
  const r = await pd.tick()
  assert.deepStrictEqual(r, { ok: true, url: 'https://box-phone.t.heyiris.io' })
  assert.deepStrictEqual(calls, [[BIN, 'hive', 'phone', 'on', '--yes', '--json']])
  const s = JSON.parse(fs.readFileSync(phoneFile(home), 'utf8'))
  assert.strictEqual(s.enabled, true)
  assert.strictEqual(s.enabledBy, 'default')
  assert.ok(Date.parse(s.enabledAt))
  assert.deepStrictEqual(s.tunnel, { name: 'box-phone', runner: '/r', zones: [] }, 'the CLI\'s tunnel record is kept for the keep-alive')
  assert.strictEqual(fs.statSync(phoneFile(home)).mode & 0o777, 0o600)
  assert.strictEqual(pd.tick(), null, 'never again')
  assert.strictEqual(calls.length, 1)
})

test('the owner turned it off: never turned back on', () => {
  const home = makeHome({ phone: { enabled: false, port: 3291, url: 'https://box-phone.t.heyiris.io', tunnel: { name: 'box-phone' }, enabledBy: 'default' } })
  const calls = []
  const { pd, logs } = make(home, { run: fakeCli(home, { calls }) })
  for (let i = 0; i < 5; i++) assert.strictEqual(pd.tick(), null)
  assert.strictEqual(calls.length, 0)
  assert.strictEqual(JSON.parse(fs.readFileSync(phoneFile(home), 'utf8')).enabled, false)
  assert.strictEqual(logs.length, 1, 'the reason is logged once, not every 15 s')
})

test('"Allow access to this computer" off wins over the default', () => {
  const home = makeHome({ remote: { allow: false } })
  const calls = []
  const { pd } = make(home, { run: fakeCli(home, { calls }) })
  assert.strictEqual(pd.tick(), null)
  assert.strictEqual(calls.length, 0)
  assert.strictEqual(fs.existsSync(phoneFile(home)), false)
})

test('signed in as someone else, or a cloud machine: left alone', () => {
  for (const o of [{ getOwnerUserId: () => '5083' }, { isMachine: () => true }, { env: { IRIS_PHONE_ACCESS: 'off' } }]) {
    const home = makeHome()
    const calls = []
    const { pd } = make(home, { run: fakeCli(home, { calls }), ...o })
    assert.strictEqual(pd.tick(), null)
    assert.strictEqual(calls.length, 0)
  }
})

test('a failed start is rolled back to "never set" (not "the owner turned it off"), retried with backoff, then with the account-qualified name', async () => {
  const home = makeHome()
  const calls = []
  const { pd, advance } = make(home, { run: fakeCli(home, { ok: false, calls }) })
  const r = await pd.tick()
  assert.strictEqual(r.ok, false)
  assert.match(r.error, /name taken/)
  assert.strictEqual(fs.existsSync(phoneFile(home)), false, 'the CLI\'s rollback file is removed')
  assert.strictEqual(pd.tick(), null, 'backing off')
  advance(BACKOFF_MS[0])
  await pd.tick()
  advance(BACKOFF_MS[1])
  await pd.tick()
  assert.strictEqual(pd.failures, FALLBACK_NAME_AFTER)
  advance(BACKOFF_MS[2])
  pd.run = fakeCli(home, { calls })
  const ok = await pd.tick()
  assert.strictEqual(ok.ok, true)
  assert.deepStrictEqual(calls.at(-1).slice(-2), ['--name', 'alexs-macbook-u193-phone'])
  assert.strictEqual(JSON.parse(fs.readFileSync(phoneFile(home), 'utf8')).enabledBy, 'default')
})

test('a failure that leaves the owner\'s own file is never removed', async () => {
  const home = makeHome()
  const { pd } = make(home, {
    run: async () => {
      // Someone turned it on by hand while the default run was failing.
      fs.writeFileSync(phoneFile(home), JSON.stringify({ enabled: true, url: 'https://by-hand.t.heyiris.io', tunnel: { name: 'by-hand' } }))
      return { code: 1, stdout: '', stderr: 'boom', error: 'exit 1' }
    }
  })
  await pd.tick()
  assert.strictEqual(JSON.parse(fs.readFileSync(phoneFile(home), 'utf8')).url, 'https://by-hand.t.heyiris.io')
})

test('fallbackTunnelName is a valid relay label', () => {
  assert.strictEqual(fallbackTunnelName('Alexs-MacBook.local', 193), 'alexs-macbook-u193-phone')
  assert.strictEqual(fallbackTunnelName('', 7), 'hive-u7-phone')
  const long = fallbackTunnelName('x'.repeat(100), 1234567)
  assert.ok(long.length <= 63 && /^[a-z0-9-]+$/.test(long), long)
})
