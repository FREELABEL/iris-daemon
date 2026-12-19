#!/usr/bin/env node
// IRIS machine: turn the boot env into the files the CLI, daemon and engine read (#194772).
//
// Runs as `iris` on every boot, before anything else starts. Env in, files out:
//   ~/.iris/sdk/.env      IRIS_API_KEY, IRIS_USER_ID         (the CLI's sign-in; the engine's model key)
//   ~/.iris/config.json   node_api_key, user_id, api_url, pusher_*   (the daemon's node identity)
//   ~/.iris/machine.json  name, kit, size, image versions    (non-secret; what this machine is)
// All 0600. A value is NEVER printed: logs say which files were written, not what is in them.
//
// The env wins over the files when both exist (the platform may rotate a key and redeploy).
// When the env lacks a value on a later boot, the file keeps what it had, so a machine that was
// set up once keeps working.

'use strict'
const fs = require('fs')
const path = require('path')

const KITS = ['business', 'builder', 'none', 'desktop']
const SIZES = ['small', 'medium', 'large']

function slug (s, max = 40) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, max).replace(/-$/, '')
}

function readJson (file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')) } catch { return null }
}

function readEnvFile (file) {
  const out = {}
  try {
    for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
      if (m) out[m[1]] = m[2]
    }
  } catch { /* none yet */ }
  return out
}

// Write atomically with 0600 from the first byte (no window where the file is world-readable).
function writePrivate (file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  const fd = fs.openSync(tmp, 'w', 0o600)
  try { fs.writeSync(fd, content); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, file)
}

// A value going into a KEY=value line: one line, no shell metacharacters needed.
function envLineValue (v) {
  return String(v).replace(/[\r\n]/g, '')
}

// The machine's own key (#195848). Same prefix the platform mints (MachineKeys::PREFIX).
function isMachineKey (k) {
  return typeof k === 'string' && k.startsWith('iris_mk_')
}

/** Pure: what to write, given the env and what is on disk. Exported for the tests. */
function plan (env, existing = {}) {
  const prevSdk = existing.sdk || {}
  const prevCfg = existing.config || {}
  const prevMachine = existing.machine || {}
  const warnings = []

  // A machine key the daemon COLLECTED (iris_mk_…, saved here by lib/machine-key.js) is newer than
  // anything in the boot env, which keeps the key the machine was created with — revoked the
  // moment the collected one replaced it. Letting the env win put the revoked key back on every
  // restart (a resize, a wake, a redeploy) and every chat answered 401 (#197054).
  const collected = isMachineKey(prevSdk.IRIS_API_KEY) ? prevSdk.IRIS_API_KEY : ''
  const apiKey = collected || env.IRIS_API_KEY || prevSdk.IRIS_API_KEY || ''
  const userId = String(env.IRIS_USER_ID || prevSdk.IRIS_USER_ID || prevCfg.user_id || '')
  const nodeKey = env.NODE_API_KEY || prevCfg.node_api_key || ''
  const apiUrl = env.IRIS_API_URL || prevCfg.api_url || 'https://freelabel.net'

  if (!apiKey) warnings.push('IRIS_API_KEY is not set: the engine has no model key and `iris` is signed out')
  if (!userId || userId === '0') warnings.push('IRIS_USER_ID is not set: the daemon treats the machine as signed out')
  if (!nodeKey) warnings.push('NODE_API_KEY is not set: the daemon will try to enroll a new node from the SDK token')

  let kit = (env.IRIS_STARTER_KIT || prevMachine.kit || 'none').toLowerCase()
  if (!KITS.includes(kit)) { warnings.push(`unknown IRIS_STARTER_KIT "${kit}": using none`); kit = 'none' }
  let size = (env.IRIS_MACHINE_SIZE || prevMachine.size || '').toLowerCase()
  if (size && !SIZES.includes(size)) { warnings.push(`unknown IRIS_MACHINE_SIZE "${size}" (informational only)`) }
  const name = slug(env.IRIS_MACHINE_NAME || prevMachine.name || env.NODE_NAME || '') || 'iris-machine'

  const sdk = apiKey
    ? {
        ...prevSdk,
        IRIS_ENV: env.IRIS_ENV || prevSdk.IRIS_ENV || 'production',
        IRIS_API_KEY: apiKey,
        IRIS_USER_ID: userId || '0'
      }
    : null

  const config = { ...prevCfg }
  if (nodeKey) {
    // A different key is a different node: the cached id belongs to the old one.
    if (prevCfg.node_api_key && prevCfg.node_api_key !== nodeKey) delete config.node_id
    config.node_api_key = nodeKey
  }
  if (userId && userId !== '0') config.user_id = Number(userId) || userId
  config.api_url = apiUrl
  if (env.PUSHER_KEY) config.pusher_key = env.PUSHER_KEY
  if (env.PUSHER_CLUSTER) config.pusher_cluster = env.PUSHER_CLUSTER

  const machine = {
    ...prevMachine,
    name,
    kit,
    size: size || null,
    first_boot_at: prevMachine.first_boot_at || new Date().toISOString()
  }

  return { sdk, config: nodeKey || Object.keys(prevCfg).length ? config : null, machine, warnings }
}

function renderSdkEnv (sdk) {
  const lines = ['# IRIS SDK configuration, written by the IRIS machine image from its boot env.', '']
  for (const [k, v] of Object.entries(sdk)) lines.push(`${k}=${envLineValue(v)}`)
  return lines.join('\n') + '\n'
}

function main (env = process.env, home = env.HOME || require('os').homedir()) {
  const iris = path.join(home, '.iris')
  fs.mkdirSync(iris, { recursive: true, mode: 0o700 })
  fs.chmodSync(iris, 0o700)
  const files = {
    sdk: path.join(iris, 'sdk', '.env'),
    config: path.join(iris, 'config.json'),
    machine: path.join(iris, 'machine.json')
  }
  const existing = {
    sdk: readEnvFile(files.sdk),
    config: readJson(files.config) || {},
    machine: readJson(files.machine) || {}
  }
  const p = plan(env, existing)
  const version = readJson('/opt/iris-machine/VERSION.json')
  if (version) p.machine.image = version

  const written = []
  if (p.sdk) { writePrivate(files.sdk, renderSdkEnv(p.sdk)); written.push('sdk/.env') }
  if (p.config) { writePrivate(files.config, JSON.stringify(p.config, null, 2) + '\n'); written.push('config.json') }
  writePrivate(files.machine, JSON.stringify(p.machine, null, 2) + '\n'); written.push('machine.json')

  for (const w of p.warnings) console.log(`[configure] WARNING: ${w}`)
  console.log(`[configure] machine "${p.machine.name}" kit=${p.machine.kit} size=${p.machine.size || '-'}: wrote ${written.join(', ')} (0600)`)
  return p
}

if (require.main === module) {
  try { main() } catch (err) {
    // The message is ours (file paths), never a value; still, keep it to the error's code/path.
    console.error(`[configure] failed: ${err.code || ''} ${err.path || err.message}`)
    process.exit(1)
  }
}

module.exports = { plan, main, slug, renderSdkEnv, KITS, SIZES }
