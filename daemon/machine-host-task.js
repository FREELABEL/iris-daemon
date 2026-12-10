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
  small: { cpus: '1', memory: '2g', diskGb: 20 },
  medium: { cpus: '2', memory: '4g', diskGb: 40 },
  large: { cpus: '4', memory: '8g', diskGb: 80 }
})
// #195965: the one root step (machine/host/iris-machine-volume), run through a sudoers rule that
// allows exactly this file. The daemon never gets cryptsetup or mount itself.
const VOLUME_HELPER = '/usr/local/sbin/iris-machine-volume'
const KEY_RE = /^[0-9a-f]{64}$/

function runHelper (args, { input = '', timeoutMs = 600000 } = {}) {
  return new Promise((resolve) => {
    const { spawn } = require('child_process')
    let out = ''; let err = ''
    const p = spawn('sudo', ['-n', VOLUME_HELPER, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs)
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { err += d })
    p.on('error', (e) => { clearTimeout(t); resolve({ code: 127, stdout: '', stderr: e.message }) })
    p.on('close', (code) => { clearTimeout(t); resolve({ code: code ?? 1, stdout: out, stderr: err }) })
    p.stdin.end(input)
  })
}

// Advertised as task_capabilities.machine_host_encrypted: the helper is installed and sudo lets
// this user run it without a password. Checked once per daemon start.
let _encCap = null
function encryptedCapability ({ exec = require('child_process').execFileSync } = {}) {
  if (_encCap !== null) return _encCap
  try {
    exec('sudo', ['-n', VOLUME_HELPER, 'check'], { timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] })
    _encCap = true
  } catch {
    _encCap = false
  }
  return _encCap
}

/** Open (or create) the machine's encrypted volume and prove it. Returns { dataPath, attestation }. */
async function openEncryptedVolume (name, size, key, helper = runHelper) {
  if (!KEY_RE.test(String(key || ''))) throw new Error('the platform sent no usable volume key; refusing to start unencrypted')
  let r = await helper(['open', name], { input: key })
  if (r.code !== 0 && /has no volume/.test(r.stderr)) {
    r = await helper(['create', name, String(SIZES[size].diskGb)], { input: key + key })
  }
  if (r.code !== 0) throw new Error(`could not open the encrypted volume: ${r.stderr.trim().slice(0, 200)}`)
  const dataPath = r.stdout.trim().split('\n').pop()
  const a = await helper(['attest', name])
  let attestation = null
  try { attestation = JSON.parse(a.stdout.trim()) } catch { /* below */ }
  if (a.code !== 0 || attestation?.encrypted !== true) {
    await helper(['close', name])
    throw new Error('the volume did not prove it is encrypted; refusing to start')
  }
  return { dataPath, attestation }
}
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

const MACHINE_SLICE = process.env.IRIS_MACHINE_CGROUP_PARENT || 'machines.slice'

function runArgs (name, image, size, envFile, encryptedDataPath = null, attestation = null) {
  const s = SIZES[size]
  return [
    'run', '-d', '--name', name, '--hostname', name,
    '--restart', 'unless-stopped',
    '--cpus', s.cpus, '--memory', s.memory, '--memory-swap', s.memory, '--pids-limit', '512',
    // #196069: CI shares this host. A sandbox outranks every CI container for the CPU it is allowed
    // (--cpus still caps it), so a full CI run cannot starve a customer's machine. Default is 1024.
    '--cpu-shares', '102400',
    // #196069: its own systemd slice, never the host's default. A host that hard-caps CI points
    // Docker's default cgroup-parent at ci.slice; without this a customer's machine would land
    // under CI's cap. systemd creates the slice if the host has not defined it.
    '--cgroup-parent', MACHINE_SLICE,
    '--log-opt', 'max-size=10m', '--log-opt', 'max-file=3',
    '--network', NETWORK,
    '--cap-add', 'NET_ADMIN',
    '--label', 'iris.machine=1', '--label', `iris.machine.name=${name}`,
    '--env-file', envFile,
    ...(encryptedDataPath
      ? [
          // #195965: /data is a folder that exists only inside the opened LUKS volume. type=bind
          // REFUSES a missing source, so a locked volume means the machine does not start, rather
          // than starting on an empty unencrypted folder. /tmp in RAM: nothing lands in the
          // container's writable layer on the unencrypted host disk.
          '--mount', `type=bind,src=${encryptedDataPath},dst=/data`,
          '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m',
          '--label', 'iris.machine.encrypted=1',
          // The host's attestation, so the machine's own PHI gate can agree with the platform
          // (lib/disk-encryption hostAttestation). No secret in it.
          ...(attestation ? ['-e', `IRIS_HOST_DISK_ATTESTATION=${JSON.stringify(attestation)}`] : [])
        ]
      : ['-v', `${name}-data:/data`]),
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
 * After the host restarts, an encrypted machine's volume is closed (the key was only ever in RAM),
 * so docker's restart policy cannot bring it back: its bind source does not exist. On daemon start,
 * ask the platform for each one's key again, reopen the volume and start the container. A lease that
 * was released meanwhile gets no key (404), so its data stays locked for good.
 */
async function reconcileEncryptedMachines ({ cloud, docker = dockerExec, helper = runHelper, log = console.log } = {}) {
  const ls = await docker(['ps', '-a', '--filter', 'label=iris.machine.encrypted=1', '--format', '{{.Names}}\t{{.State}}'], { timeoutMs: 15000 })
  if (ls.code !== 0) return []
  const results = []
  for (const line of ls.stdout.trim().split('\n').filter(Boolean)) {
    const [name, state] = line.split('\t')
    if (!NAME_RE.test(name) || state === 'running') continue
    try {
      const k = await cloud.get(`/api/v6/node-agent/machines/${encodeURIComponent(name)}/volume-key`)
      const r = await helper(['open', name], { input: String(k?.key || '') })
      if (r.code !== 0) throw new Error(r.stderr.trim().slice(0, 160))
      const a = await helper(['attest', name])
      if (a.code !== 0) throw new Error('volume did not prove it is encrypted')
      const st = await docker(['start', name], { timeoutMs: 60000 })
      results.push({ name, ok: st.code === 0 })
      log(`[machine-host] reopened ${name}'s encrypted volume and started it${st.code === 0 ? '' : ' (start failed)'}`)
    } catch (e) {
      results.push({ name, ok: false, error: e.message })
      log(`[machine-host] ${name} stays locked: ${e.message}`)
    }
  }
  return results
}

/**
 * @param {object} task  { id, user_id, config: { action, name, image?, size? } }
 * @param {object} deps  { cloud (get), docker, ownerUserId, tmpRoot }
 */
async function runMachineHostTask (task, deps = {}) {
  const started = Date.now()
  const docker = deps.docker || dockerExec
  const helper = deps.helper || runHelper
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
    const goneOk = (r) => r.code === 0 || /no such (container|volume)/i.test(r.stderr)
    if (task.config.encrypted === true) {
      // #195965: erase the LUKS header and delete the file. The platform drops the key with the
      // lease, so even a copy taken earlier cannot be opened again.
      const d = await helper(['destroy', name])
      if (!goneOk(rm) || d.code !== 0) return done('failed', '', `could not remove ${name}: ${(rm.stderr || d.stderr).trim().slice(0, 200)}`)
      return done('completed', `removed ${name} and destroyed its encrypted volume`)
    }
    const vol = await docker(['volume', 'rm', '-f', `${name}-data`], { timeoutMs: 60000 })
    if (!goneOk(rm) || !goneOk(vol)) return done('failed', '', `could not remove ${name}: ${(rm.stderr || vol.stderr).trim().slice(0, 200)}`)
    return done('completed', `removed ${name} and its volume`)
  }

  // up
  const image = task.config.image
  const size = task.config.size || 'small'
  const encrypted = task.config.encrypted === true
  let dir = null
  let attestation = null
  let encryptedDataPath = null
  try {
    const res = await deps.cloud.get(`/api/v6/node-agent/tasks/${encodeURIComponent(task.id)}/boot-env`)
    const env = cleanEnv(res?.env)
    await ensureNetwork(docker)
    const pull = await docker(['pull', '-q', image], { timeoutMs: 600000 })
    if (pull.code !== 0) return done('failed', '', `could not pull ${image}: ${pull.stderr.trim().slice(0, 200)}`)
    if (encrypted) {
      // The key comes from the platform over this node's own channel and only ever sits in this
      // process and the helper's stdin; never on this disk, never in argv.
      const k = await deps.cloud.get(`/api/v6/node-agent/machines/${encodeURIComponent(name)}/volume-key`)
      ;({ dataPath: encryptedDataPath, attestation } = await openEncryptedVolume(name, size, k?.key, helper))
    } else {
      const vol = await docker(['volume', 'create', `${name}-data`], { timeoutMs: 30000 })
      if (vol.code !== 0) return done('failed', '', `could not create the volume: ${vol.stderr.trim().slice(0, 200)}`)
    }

    dir = fs.mkdtempSync(path.join(deps.tmpRoot || os.tmpdir(), 'iris-machine-'))
    fs.chmodSync(dir, 0o700)
    const envFile = path.join(dir, 'boot.env')
    fs.writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 })

    await docker(['rm', '-f', name], { timeoutMs: 60000 }) // a previous attempt's container, if any
    const run = await docker(runArgs(name, image, size, envFile, encryptedDataPath, attestation), { timeoutMs: 120000 })
    if (run.code !== 0) return done('failed', '', `docker run failed: ${run.stderr.trim().slice(0, 200)}`)
    const r = done('completed', `started ${name} (${image}, ${size}${encrypted ? ', encrypted volume' : ''}) on the ${NETWORK} network`)
    // The HOST vouches for the machine's disk: the platform marks the machine disk_encrypted from
    // this, because a machine cannot see the host's block layers to prove it itself.
    if (attestation) r.metadata.disk = attestation
    return r
  } catch (e) {
    return done('failed', '', e.message)
  } finally {
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } }
  }
}

module.exports = { runMachineHostTask, reconcileEncryptedMachines, capability, encryptedCapability, openEncryptedVolume, validate, cleanEnv, runArgs, IMAGE_RE, NAME_RE, NETWORK, SIZES, BOOT_KEYS, VOLUME_HELPER }
