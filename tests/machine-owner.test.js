'use strict'
// A machine started ahead of time takes its first owner without a restart (fl-iris-api #198568).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { adoptOwner, awaitingOwner } = require('../lib/machine-owner')
const { NodeAccess } = require('../daemon/node-access')

const ENV = { IRIS_MACHINE: '1' }
const file = (text) => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'owner-')), '.env')
  fs.writeFileSync(f, text, { mode: 0o600 })
  return f
}
const FREE = 'IRIS_ENV=production\nIRIS_API_KEY=iris_mk_abc\nIRIS_USER_ID=0\n'

test('a machine nobody owns saves its first owner, keeps every other line, and stays private', () => {
  const envPath = file(FREE)
  assert.equal(adoptOwner(42, { env: ENV, envPath }), true)
  assert.equal(fs.readFileSync(envPath, 'utf8'), 'IRIS_ENV=production\nIRIS_API_KEY=iris_mk_abc\nIRIS_USER_ID=42\n')
  assert.equal(fs.statSync(envPath).mode & 0o777, 0o600)
  assert.equal(awaitingOwner({ env: ENV, envPath }), false)
})

test('an owner is never replaced, on disk or in the boot env', () => {
  const owned = file(FREE.replace('=0', '=7'))
  assert.equal(adoptOwner(42, { env: ENV, envPath: owned }), false)
  assert.match(fs.readFileSync(owned, 'utf8'), /IRIS_USER_ID=7/)
  const envPath = file(FREE)
  assert.equal(adoptOwner(42, { env: { ...ENV, IRIS_USER_ID: '7' }, envPath }), false)
  assert.match(fs.readFileSync(envPath, 'utf8'), /IRIS_USER_ID=0/)
})

test('a personal computer is never touched, and only a real user id is saved', () => {
  const envPath = file(FREE)
  assert.equal(adoptOwner(42, { env: {}, envPath }), false)
  for (const bad of [0, -1, null, '', 'x', '4\nIRIS_API_KEY=evil']) assert.equal(adoptOwner(bad, { env: ENV, envPath }), false)
  assert.equal(fs.readFileSync(envPath, 'utf8'), FREE)
})

const access = (o) => new NodeAccess({ getNodeId: () => 'n1', log: () => {}, ...o })
const answer = (owner) => ({ data: { node_id: 'n1', mode: 'private', owner_id: owner, member_ids: [], member_pass_ttl_s: 3600 } })

test('the first visitor to a machine nobody owned makes it ask who owns it, at once and only once', async () => {
  let asked = 0; const owners = []
  const a = access({ awaitingOwner: () => true, onOwner: (id) => owners.push(id), request: async () => { asked++; return answer(42) } })
  assert.equal(a.allows({ id: 42 }), true)
  a.allows({ id: 42 })
  await a.running
  assert.equal(asked, 1)
  assert.deepEqual(owners, [42])
  assert.equal(a.allows({ id: 42 }), true)
  assert.equal(a.allows({ id: 99 }), false)
})

test('a machine that has an owner does not ask for every visitor (older platforms)', () => {
  let asked = 0
  const a = access({ request: async () => { asked++; return answer(1) } })
  a.allows({ id: 1 }); a.allows({ id: 2 })
  assert.equal(asked, 0)
})

test('a failure to save the owner does not lose the access list', async () => {
  const a = access({ onOwner: () => { throw new Error('disk full') }, request: async () => answer(42) })
  assert.deepEqual(await a.sync(), { ok: true })
  assert.equal(a.allows({ id: 99 }), false)
})
