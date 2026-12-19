'use strict'

// #195866 (daemon half) — a shared machine runs on its own limited key (`iris_mk_…`, fl-iris-api#580).
// When the platform re-mints it (after a node-key rotation, or a revoked key → 401 invalid_machine_key)
// the daemon collects the replacement ONCE with its node key, writes it as IRIS_API_KEY to
// ~/.iris/sdk/.env and asks the supervisor to restart the engine. Old platforms (404) and old full
// keys keep working; a missing ability reads as "needs Full access on this computer".
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { MachineKeyClaimer, writeSdkKey, isMachineKey, abilityHint, withAbilityHint, mentionsInvalidMachineKey } = require('../lib/machine-key')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mk-'))
const NEW = 'iris_mk_' + 'n'.repeat(40)
const OLD = 'iris_mk_' + 'o'.repeat(40)
const httpErr = (status, body) => { const e = new Error(`HTTP ${status}: ${JSON.stringify(body)}`); e.statusCode = status; return e }

function setup ({ answer, sdk = `IRIS_ENV=production\nIRIS_API_KEY=${OLD}\nIRIS_USER_ID=42\n`, enabled = true } = {}) {
  const home = tmp()
  const envPath = path.join(home, '.iris', 'sdk', '.env')
  fs.mkdirSync(path.dirname(envPath), { recursive: true })
  if (sdk !== null) fs.writeFileSync(envPath, sdk, { mode: 0o600 })
  const restartFile = path.join(home, '.iris', 'machine', 'restart-engine')
  const keptFile = path.join(home, '.iris', 'machine', 'machine-key')
  const box = { calls: [], answer, logs: [], t: 1_000_000 }
  box.claimer = new MachineKeyClaimer({
    getNodeId: () => 'node-1',
    request: async (p) => { box.calls.push(p); if (typeof box.answer === 'function') return box.answer(); throw box.answer },
    envPath,
    restartFile,
    keptFile,
    enabled: () => enabled,
    now: () => box.t,
    log: (m) => box.logs.push(m)
  })
  return { ...box, box, envPath, restartFile, keptFile }
}

test('isMachineKey', () => {
  assert.strictEqual(isMachineKey(NEW), true)
  assert.strictEqual(isMachineKey('sk_live_full_owner_token'), false)
  assert.strictEqual(isMachineKey(''), false)
  assert.strictEqual(isMachineKey(null), false)
})

test('writeSdkKey: replaces IRIS_API_KEY only, keeps the rest, 0600, atomic (no temp left)', () => {
  const dir = tmp()
  const f = path.join(dir, '.env')
  fs.writeFileSync(f, `# c\nIRIS_ENV=production\nIRIS_API_KEY=${OLD}\nIRIS_USER_ID=42\n`, { mode: 0o644 })
  writeSdkKey(f, NEW)
  assert.strictEqual(fs.readFileSync(f, 'utf8'), `# c\nIRIS_ENV=production\nIRIS_API_KEY=${NEW}\nIRIS_USER_ID=42\n`)
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600)
  assert.deepStrictEqual(fs.readdirSync(dir), ['.env'])
  const g = path.join(dir, 'none.env')
  writeSdkKey(g, NEW)
  assert.strictEqual(fs.readFileSync(g, 'utf8'), `IRIS_API_KEY=${NEW}\n`)
  assert.throws(() => writeSdkKey(f, 'bad\nINJECT=1'), /not a key/)
})

test('claim: the replacement key is written as IRIS_API_KEY and the engine restart is requested; never logged', async () => {
  const s = setup({ answer: () => ({ data: { key_id: '7', key: NEW, full: false, abilities: ['hive:space'] } }) })
  const r = await s.claimer.claim('node key rotated')
  assert.strictEqual(r.claimed, true)
  assert.deepStrictEqual(s.box.calls, ['/api/v6/nodes/node-1/access/key/claim'])
  assert.match(fs.readFileSync(s.envPath, 'utf8'), new RegExp(`^IRIS_API_KEY=${NEW}$`, 'm'))
  assert.match(fs.readFileSync(s.envPath, 'utf8'), /^IRIS_USER_ID=42$/m)
  assert.ok(fs.existsSync(s.restartFile), 'engine restart requested')
  assert.ok(s.box.logs.some((l) => /new machine key/.test(l)))
  assert.ok(!s.box.logs.join('\n').includes(NEW), 'the key is never logged')
})

test('claim: 404 nothing_to_claim, or a platform without /access/key → nothing changes, no restart', async () => {
  for (const err of [httpErr(404, { error: 'nothing_to_claim' }), httpErr(404, { message: 'Not Found' }), httpErr(405, {})]) {
    const s = setup({ answer: err })
    const before = fs.readFileSync(s.envPath, 'utf8')
    const r = await s.claimer.claim('start')
    assert.strictEqual(r.claimed, false)
    assert.strictEqual(fs.readFileSync(s.envPath, 'utf8'), before)
    assert.ok(!fs.existsSync(s.restartFile))
  }
})

test('claim: at most once a minute', async () => {
  const s = setup({ answer: httpErr(404, { error: 'nothing_to_claim' }) })
  await s.claimer.claim('a')
  await s.claimer.claim('b')
  assert.strictEqual(s.box.calls.length, 1)
  s.box.t += 61_000
  await s.claimer.claim('c')
  assert.strictEqual(s.box.calls.length, 2)
})

test('claim: off unless this is an IRIS machine (a personal computer\'s sign-in is never overwritten)', async () => {
  const s = setup({ answer: () => ({ data: { key: NEW } }), enabled: false })
  const r = await s.claimer.claim('start')
  assert.strictEqual(r.claimed, false)
  assert.strictEqual(s.box.calls.length, 0)
})

test('claim: a malformed answer writes nothing; errors never throw', async () => {
  for (const answer of [() => ({ data: { key: 'has space' } }), () => ({ data: {} }), () => 'html', httpErr(500, {}), new Error('ECONNREFUSED')]) {
    const s = setup({ answer })
    const before = fs.readFileSync(s.envPath, 'utf8')
    const r = await s.claimer.claim('x')
    assert.strictEqual(r.claimed, false)
    assert.strictEqual(fs.readFileSync(s.envPath, 'utf8'), before)
  }
})

test('invalid_machine_key is recognised in output', () => {
  assert.strictEqual(mentionsInvalidMachineKey('HTTP 401: {"error":"invalid_machine_key","message":"…"}'), true)
  assert.strictEqual(mentionsInvalidMachineKey('HTTP 401 unauthorized'), false)
  assert.strictEqual(mentionsInvalidMachineKey(null), false)
})

test('ability_missing → "needs Full access on this computer", with the ability when the platform names it', () => {
  assert.match(abilityHint('{"error":"ability_missing","ability":"bloqs:write"}'), /needs Full access on this computer.*bloqs:write/)
  assert.match(abilityHint('403 ability_missing'), /needs Full access on this computer/)
  assert.strictEqual(abilityHint('all good'), null)
  const r = withAbilityHint({ status: 'failed', output: 'x {"error":"ability_missing","ability":"mail:send"}', error: 'exit 1' })
  assert.match(r.output, /needs Full access on this computer/)
  assert.match(r.error, /needs Full access on this computer/)
  const same = { status: 'completed', output: 'fine' }
  assert.strictEqual(withAbilityHint(same), same, 'untouched when not needed')
  const once = withAbilityHint(withAbilityHint({ output: 'ability_missing' }))
  assert.strictEqual(once.output.match(/needs Full access/g).length, 1, 'added once')
})

test('every task result passes the hint, and an invalid_machine_key in it tells the daemon to claim', async () => {
  const CloudClient = require('../daemon/cloud-client')
  const Cls = CloudClient.CloudClient || CloudClient
  const c = new Cls('https://example.invalid', 'node_live_x')
  const posted = []
  c.post = async (p, body) => { posted.push(body); return {} }
  let seen = 0
  c.onInvalidMachineKey = () => { seen++ }
  await c.submitResult('t1', { status: 'failed', output: '{"error":"ability_missing","ability":"mail:send"}' })
  assert.match(posted[0].output, /needs Full access on this computer/)
  assert.strictEqual(seen, 0)
  await c.submitResult('t2', { status: 'failed', output: '', error: 'HTTP 401: {"error":"invalid_machine_key"}' })
  assert.strictEqual(seen, 1)
  await c.submitResult('t3', { status: 'completed', output: 'ok' })
  assert.deepStrictEqual(posted[2], { status: 'completed', output: 'ok' })
})

// ── #197054: a boot step overwrote the collected key; the daemon puts it back ─────────────
const BOOT = 'iris_' + 'b'.repeat(56)   // the boot-env key the machine was created with, revoked

test('a collected key is kept, and restored at start when a boot step replaced it in sdk/.env', async () => {
  const s = setup({ answer: () => ({ data: { key: NEW, full: false, abilities: ['machine:models'] } }) })
  assert.strictEqual((await s.claimer.claim('start')).claimed, true)
  assert.strictEqual(fs.readFileSync(s.keptFile, 'utf8').trim(), NEW, 'the daemon keeps its own copy')
  assert.strictEqual(fs.statSync(s.keptFile).mode & 0o777, 0o600)

  // A restart: the image's boot step writes the boot-env key over sdk/.env.
  writeSdkKey(s.envPath, BOOT)
  fs.rmSync(s.restartFile, { force: true })
  const r = s.claimer.restore()
  assert.strictEqual(r.restored, true)
  assert.match(fs.readFileSync(s.envPath, 'utf8'), new RegExp(`^IRIS_API_KEY=${NEW}$`, 'm'))
  assert.ok(fs.existsSync(s.restartFile), 'the engine is asked to restart onto the restored key')
})

test('restore does nothing when the key is in place, nothing is kept, or this is not an IRIS machine', () => {
  const s = setup({ answer: httpErr(404, {}) })
  assert.strictEqual(s.claimer.restore().restored, false, 'nothing kept')
  fs.mkdirSync(path.dirname(s.keptFile), { recursive: true })
  fs.writeFileSync(s.keptFile, OLD + '\n', { mode: 0o600 })
  assert.strictEqual(s.claimer.restore().skipped, 'already in place')
  fs.writeFileSync(s.keptFile, 'sk_not_a_machine_key_xxxxxxxx\n', { mode: 0o600 })
  assert.strictEqual(s.claimer.restore().restored, false, 'only a machine key is ever restored')
  const off = setup({ enabled: false })
  assert.strictEqual(off.claimer.restore().restored, false)
})
