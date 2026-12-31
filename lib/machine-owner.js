'use strict'

/**
 * An IRIS machine started ahead of time has no owner yet (fl-iris-api #198568). It boots with a node key
 * and a limited machine key, but no IRIS_USER_ID; when someone takes it, the platform's access list starts
 * naming them and the daemon saves that id here. Nothing restarts: every reader takes it from the file.
 *
 * It only ever fills a gap. A machine that already has an owner, in its boot env or on disk, keeps it, and
 * a personal computer is never touched.
 */

const fs = require('fs')
const { sdkEnvPath } = require('./machine-key')

const real = (v) => /^[1-9]\d{0,18}$/.test(String(v ?? '').trim())

function savedOwner (envPath) {
  try { return (fs.readFileSync(envPath, 'utf8').match(/^IRIS_USER_ID=(.*)$/m) || [])[1]?.trim() || null } catch { return null }
}

/** Is this an IRIS machine that nobody owns yet? */
function awaitingOwner ({ env = process.env, envPath = sdkEnvPath() } = {}) {
  return env.IRIS_MACHINE === '1' && !real(env.IRIS_USER_ID) && fs.existsSync(envPath) && !real(savedOwner(envPath))
}

/** Save the first owner. True when it was written. Atomic, 0600, every other line kept. */
function adoptOwner (ownerId, { env = process.env, envPath = sdkEnvPath() } = {}) {
  if (!real(ownerId) || !awaitingOwner({ env, envPath })) return false
  const lines = fs.readFileSync(envPath, 'utf8').replace(/\n$/, '').split('\n').filter((l) => !/^IRIS_USER_ID=/.test(l))
  lines.push(`IRIS_USER_ID=${ownerId}`)
  const tmp = `${envPath}.${process.pid}.owner.tmp`
  fs.writeFileSync(tmp, lines.join('\n') + '\n', { mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, envPath)
  return true
}

module.exports = { awaitingOwner, adoptOwner }
