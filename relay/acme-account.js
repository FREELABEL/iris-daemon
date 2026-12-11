'use strict'
// The tunnel's ACME account key, and when to give up on it.
//
// The key is saved in ~/.iris/tunnels/<name>/account.key and reused for every certificate. Seen on
// a rented machine (2026-12-11): the CA answered the very first request with accountDoesNotExist
// for the account it had just created, and every retry with that key then failed in a different
// way (404 "No such authorization", 404 "Certificate not found"). The phone address never came up,
// and a fresh key got a certificate in 11 s. So: drop a key the CA no longer knows, at once; and
// drop one after repeated account-level refusals. Never over a failed validation (the CA could not
// reach us), which a new account cannot fix, and never often: the CA limits new accounts per IP,
// and many machines can share one.
const fs = require('fs')
const path = require('path')

const ACCOUNT_GONE = /:accountDoesNotExist$/
const ACCOUNT_LEVEL = /:(accountDoesNotExist|unauthorized|malformed)$/
const AFTER = 3

/** Should this failure, the `failures`-th in a row with the current key, replace it? */
function shouldReplaceAccount (err, failures) {
  const type = (err && err.acme && err.acme.type) || ''
  if (ACCOUNT_GONE.test(type)) return true
  return ACCOUNT_LEVEL.test(type) && failures >= AFTER
}

/** Keep the old key beside it as account.key.rejected-<time>, write a new one, return it. */
function replaceAccountKey (dir, newKeyPem, now = new Date()) {
  const f = path.join(dir, 'account.key')
  if (fs.existsSync(f)) fs.renameSync(f, `${f}.rejected-${now.toISOString().replace(/[:.]/g, '-')}`)
  fs.writeFileSync(f, newKeyPem, { mode: 0o600 })
  return f
}

module.exports = { shouldReplaceAccount, replaceAccountKey, AFTER }
