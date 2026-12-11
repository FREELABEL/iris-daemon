'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { shouldReplaceAccount, replaceAccountKey, AFTER } = require('../relay/acme-account')

const acmeErr = (type) => Object.assign(new Error('ACME 4xx'), { acme: { type: `urn:ietf:params:acme:error:${type}` } })

test('acme account: a key the CA no longer knows is replaced on the first failure', () => {
  assert.strictEqual(shouldReplaceAccount(acmeErr('accountDoesNotExist'), 1), true)
})

test('acme account: other account-level refusals replace it only after several in a row', () => {
  assert.strictEqual(shouldReplaceAccount(acmeErr('malformed'), 1), false)
  assert.strictEqual(shouldReplaceAccount(acmeErr('malformed'), AFTER - 1), false)
  assert.strictEqual(shouldReplaceAccount(acmeErr('malformed'), AFTER), true)
  assert.strictEqual(shouldReplaceAccount(acmeErr('unauthorized'), AFTER), true)
})

test('acme account: a failed validation or a rate limit never replaces it', () => {
  assert.strictEqual(shouldReplaceAccount(new Error('the CA could not validate x.example: timeout'), 10), false)
  assert.strictEqual(shouldReplaceAccount(acmeErr('rateLimited'), 10), false)
  assert.strictEqual(shouldReplaceAccount(acmeErr('connection'), 10), false)
})

test('acme account: the rejected key is kept beside the new one, never deleted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acme-acct-'))
  fs.writeFileSync(path.join(dir, 'account.key'), 'OLD')
  replaceAccountKey(dir, 'NEW', new Date('2026-12-11T00:59:31Z'))
  assert.strictEqual(fs.readFileSync(path.join(dir, 'account.key'), 'utf8'), 'NEW')
  const kept = fs.readdirSync(dir).filter((f) => f.startsWith('account.key.rejected-'))
  assert.deepStrictEqual(kept, ['account.key.rejected-2026-12-11T00-59-31-000Z'])
  assert.strictEqual(fs.readFileSync(path.join(dir, kept[0]), 'utf8'), 'OLD')
  assert.strictEqual(fs.statSync(path.join(dir, 'account.key')).mode & 0o777, 0o600)
})

test('tunnel: a failed certificate asks whether to replace the account key, and uses the new one', () => {
  const src = fs.readFileSync(path.join(__dirname, '../relay/tunnel.js'), 'utf8')
  assert.match(src, /let accountKey = keyFile\('account\.key'\)/)
  assert.match(src, /shouldReplaceAccount\(e, \+\+accountFailures\)/)
  assert.match(src, /replaceAccountKey\(dir,[\s\S]{0,200}accountKey = crypto\.createPrivateKey/)
})
