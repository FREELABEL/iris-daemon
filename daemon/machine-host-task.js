'use strict'
// machine_host (#195950): start, stop or inspect a rented IRIS machine as a Docker container on
// THIS node, so `iris hive rent --provider hive --on <node>` runs the same image Railway does, on
// hardware the renter owns.
//
// What makes it safe to accept from the cloud:
//   - Only the node's OWNER may send it (task.user_id = this daemon's signed-in user). The server
//     also checks the node belongs to the renter before dispatching.
//   - No command, flag or path comes from the task. The task names an action, a container name
//     (forced to iris-m-*), an image (forced to ghcr.io/freelabel/iris-machine:<tag>) and a size
//     (one of three). Everything else is fixed here.
//   - The machine's keys are NOT in the task. They are fetched once, over this node's own
//     authenticated channel, from …/tasks/<id>/boot-env (single use, 15 minutes), written to a
//     0600 env file in a private directory for `docker run --env-file`, and deleted right after.
//     They never appear in a command line, in the task result or in a log line.
//   - The container gets: its own volume, the iris-machines network (no traffic between containers),
//     CPU / memory / pids limits, no host mounts, no docker socket, no published ports, and
//     NET_ADMIN only so the image's own egress lock can stop it reaching private addresses.
//     On iris-hive-001 the host firewall (iris-sandbox-firewall) enforces the same from outside.

const { execFile } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { readOwnerUserId } = require('./shared-machine-guard')

const IMAGE_RE = /^ghcr\.io\/freelabel\/iris-machine:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const NAME_RE = /^iris-m-[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
const NETWORK = 'iris-machines'
const SUBNET = '172.31.250.0/24'
const SIZES = Object.freeze({
  small: { cpus: '1', memory: '2g' },
  medium: { cpus: '2', memory: '4g' },
  large: { cpus: '4', memory: '8g' }
})
// The boot contract (machine/README.md). Anything else in the env is refused, not passed along.
const BOOT_KEYS = Object.freeze([
  'IRIS_API_URL', 'NODE_API_KEY', 'IRIS_API_KEY', 'IRIS_USER_ID', 'IRIS_MACHINE_NAME',
  'IRIS_STARTER_KIT', 'IRIS_MACHINE_SIZE', 'PUSHER_KEY', 'PUSHER_CLUSTER', 'IRIS_PHONE_ACCESS', 'IRIS_EGRESS_LOCK'
])

function dockerExec (args, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    execFile('docker', args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

// Advertised in the heartbeat. True only where docker answers, so the cloud never sends this type
// to a machine that cannot run it (an older daemon would run an unknown type's prompt as a shell
// command; the server also requires this capability before dispatching).
let _cap = null
function capability ({ exec = require('child_process').execFileSync } = {}) {
  if (_cap !== null) return _cap
  try {
    exec('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
    _cap = true
  } catch {
    _cap = false
  }
  return _cap
}

function validate (cfg) {
  const action = String(cfg?.action || '')
  if (!['up', 'down', 'status'].includes(action)) return `unknown action "${action}" (up, down or status)`
  if (!NAME_RE.test(String(cfg?.name || ''))) return 'the machine name must be iris-m-<letters, digits, dashes>, at most 47 characters'
  if (action === 'up') {
    if (!IMAGE_RE.test(String(cfg?.image || ''))) return 'only ghcr.io/freelabel/iris-machine images can be started here'
    if (!SIZES[String(cfg?.size || 'small')]) return `unknown size "${cfg.size}" (small, medium or large)`
  }
  return null
}

function cleanEnv (env) {
  if (!env || typeof env !== 'object') throw new Error('the platform sent no boot settings for this machine')
  const out = {}
  for (const [k, v] of Object.entries(env)) {
    if (!BOOT_KEYS.includes(k)) throw new Error(`the platform sent an unexpected boot setting (${k}); refusing to start`)
    const s = String(v ?? '')
    if (/[\r\n\0]/.test(s)) throw new Error(`boot setting ${k} has a line break; refusing to start`)
    out[k] = s
  }
  for (const k of ['NODE_API_KEY', 'IRIS_API_KEY', 'IRIS_USER_ID', 'IRIS_MACHINE_NAME']) {
    if (!out[k]) throw new Error(`boot setting ${k} is missing; refusing to start`)
  }
  return out
}

function runArgs (name, image, size, envFile) {
  const s = SIZES[size]
  return [
    'run', '-d', '--name', name, '--hostname', name,
    '--restart', 'unless-stopped',
    '--cpus', s.cpus, '--memory', s.memory, '--memory-swap', s.memory, '--pids-limit', '512',
    '--log-opt', 'max-size=10m', '--log-opt', 'max-file=3',
    '--network', NETWORK,
    '--cap-add', 'NET_ADMIN',
    '--label', 'iris.machine=1', '--label', `iris.machine.name=${name}`,
    '--env-file', envFile,
    '-v', `${name}-data:/data`,
    image
  ]
}

async function ensureNetwork (docker) {
  const has = await docker(['network', 'inspect', NETWORK, '--format', '{{.Name}}'], { timeoutMs: 15000 })
  if (has.code === 0) return
  const made = await docker(['network', 'create', '--driver', 'bridge', '--subnet', SUBNET,
    '-o', 'com.docker.network.bridge.enable_icc=false', '-o', 'com.docker.network.bridge.name=iris-m0', NETWORK], { timeoutMs: 30000 })
  if (made.code !== 0) throw new Error(`could not create the ${NETWORK} network: ${made.stderr.trim().slice(0, 200)}`)
}

/**
 * @param {object} task  { id, user_id, config: { action, name, image?, size? } }
 * @param {object} deps  { cloud (get), docker, ownerUserId, tmpRoot }
 */
async function runMachineHostTask (task, deps = {}) {
  const started = Date.now()
  const docker = deps.docker || dockerExec
  const owner = deps.ownerUserId !== undefined ? deps.ownerUserId : readOwnerUserId()
  const done = (status, output, error) => ({
    status, output: output || '', error: error || undefined, duration_ms: Date.now() - started,
    metadata: { machine_host: task?.config?.action || null, machine: task?.config?.name || null }
  })

  if (!owner || task?.user_id == null || String(task.user_id) !== String(owner)) {
    return done('failed', '', 'only this computer\'s owner can start or stop IRIS machines on it')
  }
  const bad = validate(task.config)
  if (bad) return done('failed', '', bad)
  const { action, name } = task.config

  if (action === 'status') {
    const r = await docker(['inspect', '--format', '{{.State.Status}}', name], { timeoutMs: 15000 })
    return done('completed', r.code === 0 ? r.stdout.trim() : 'absent')
  }

  if (action === 'down') {
    // Idempotent: a container or volume that is already gone is the outcome we wanted.
    const rm = await docker(['rm', '-f', name], { timeoutMs: 60000 })
    const vol = await docker(['volume', 'rm', '-f', `${name}-data`], { timeoutMs: 60000 })
    const goneOk = (r) => r.code === 0 || /no such (container|volume)/i.test(r.stderr)
    if (!goneOk(rm) || !goneOk(vol)) return done('failed', '', `could not remove ${name}: ${(rm.stderr || vol.stderr).trim().slice(0, 200)}`)
    return done('completed', `removed ${name} and its volume`)
  }

  // up
  const image = task.config.image
  const size = task.config.size || 'small'
  let dir = null
  try {
    const res = await deps.cloud.get(`/api/v6/node-agent/tasks/${encodeURIComponent(task.id)}/boot-env`)
    const env = cleanEnv(res?.env)
    await ensureNetwork(docker)
    const pull = await docker(['pull', '-q', image], { timeoutMs: 600000 })
    if (pull.code !== 0) return done('failed', '', `could not pull ${image}: ${pull.stderr.trim().slice(0, 200)}`)
    const vol = await docker(['volume', 'create', `${name}-data`], { timeoutMs: 30000 })
    if (vol.code !== 0) return done('failed', '', `could not create the volume: ${vol.stderr.trim().slice(0, 200)}`)

    dir = fs.mkdtempSync(path.join(deps.tmpRoot || os.tmpdir(), 'iris-machine-'))
    fs.chmodSync(dir, 0o700)
    const envFile = path.join(dir, 'boot.env')
    fs.writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 })

    await docker(['rm', '-f', name], { timeoutMs: 60000 }) // a previous attempt's container, if any
    const run = await docker(runArgs(name, image, size, envFile), { timeoutMs: 120000 })
    if (run.code !== 0) return done('failed', '', `docker run failed: ${run.stderr.trim().slice(0, 200)}`)
    return done('completed', `started ${name} (${image}, ${size}) on the ${NETWORK} network`)
  } catch (e) {
    return done('failed', '', e.message)
  } finally {
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } }
  }
}

module.exports = { runMachineHostTask, capability, validate, cleanEnv, runArgs, IMAGE_RE, NAME_RE, NETWORK, SIZES, BOOT_KEYS }
