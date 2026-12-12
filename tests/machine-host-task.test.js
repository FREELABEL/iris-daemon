// #195950: machine_host runs a rented IRIS machine as a container on the owner's own node.
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const mh = require('../daemon/machine-host-task')

const SECRET = 'iris_SECRET_should_never_leak'
const NODEKEY = 'node_live_SECRET_node'
const BOOT = { IRIS_API_URL: 'https://heyiris.io', NODE_API_KEY: NODEKEY, IRIS_API_KEY: SECRET, IRIS_USER_ID: '193', IRIS_MACHINE_NAME: 'iris-m-team' }

function fakeDocker (overrides = {}) {
  const calls = []
  let envFileSeen = null
  const docker = async (args) => {
    calls.push(args)
    const i = args.indexOf('--env-file')
    if (i >= 0) { const f = args[i + 1]; envFileSeen = { path: f, body: fs.readFileSync(f, 'utf-8'), mode: fs.statSync(f).mode & 0o777 } }
    const key = args[0] + (args[1] && !args[1].startsWith('-') ? ' ' + args[1] : '')
    if (overrides[key]) return overrides[key](args)
    return { code: 0, stdout: '', stderr: '' }
  }
  return { docker, calls, envFile: () => envFileSeen }
}
const cloudWith = (env) => ({ get: async (p) => { assert.match(p, /\/api\/v6\/node-agent\/tasks\/t1\/boot-env$/); return { env } } })
const up = (extra = {}) => ({ id: 't1', user_id: 193, type: 'machine_host', config: { action: 'up', name: 'iris-m-team', image: 'ghcr.io/freelabel/iris-machine:1.0.5', size: 'small', ...extra } })

describe('machine_host: who may send it', () => {
  it('refuses anyone but this computer\'s owner, before touching docker or the platform', async () => {
    const d = fakeDocker()
    const r = await mh.runMachineHostTask({ ...up(), user_id: 5498 }, { docker: d.docker, cloud: { get: async () => { throw new Error('must not fetch') } }, ownerUserId: '193' })
    assert.equal(r.status, 'failed'); assert.match(r.error, /owner/); assert.equal(d.calls.length, 0)
  })
  it('refuses when the computer does not know its owner', async () => {
    const r = await mh.runMachineHostTask(up(), { docker: fakeDocker().docker, cloud: cloudWith(BOOT), ownerUserId: null })
    assert.equal(r.status, 'failed')
  })
})

describe('machine_host: nothing from the task reaches docker unchecked', () => {
  for (const [label, cfg, re] of [
    ['image outside our registry', { image: 'docker.io/evil/root:latest' }, /iris-machine/],
    ['image with a flag smuggled in', { image: 'ghcr.io/freelabel/iris-machine:1 --privileged' }, /iris-machine/],
    ['name outside iris-m-*', { name: 'fl-mysql' }, /iris-m-/],
    ['name with a slash', { name: 'iris-m-../../x' }, /iris-m-/],
    ['unknown size', { size: 'huge' }, /size/],
    ['unknown action', { action: 'exec' }, /action/]
  ]) {
    it(`refuses ${label}`, async () => {
      const d = fakeDocker()
      const r = await mh.runMachineHostTask(up(cfg), { docker: d.docker, cloud: cloudWith(BOOT), ownerUserId: '193' })
      assert.equal(r.status, 'failed'); assert.match(r.error, re); assert.equal(d.calls.length, 0)
    })
  }
  it('refuses a boot setting outside the boot contract', async () => {
    const r = await mh.runMachineHostTask(up(), { docker: fakeDocker().docker, cloud: cloudWith({ ...BOOT, LD_PRELOAD: '/x.so' }), ownerUserId: '193' })
    assert.equal(r.status, 'failed'); assert.match(r.error, /unexpected boot setting/)
  })
  it('refuses a boot setting with a line break (env-file injection)', async () => {
    const r = await mh.runMachineHostTask(up(), { docker: fakeDocker().docker, cloud: cloudWith({ ...BOOT, IRIS_MACHINE_NAME: 'a\nLD_PRELOAD=/x.so' }), ownerUserId: '193' })
    assert.equal(r.status, 'failed'); assert.match(r.error, /line break/)
  })
})

describe('machine_host up', () => {
  it('runs the container locked down, with keys only in a 0600 env file that is deleted afterwards', async () => {
    const d = fakeDocker({ 'network inspect': () => ({ code: 1, stdout: '', stderr: 'No such network' }) })
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-'))
    const r = await mh.runMachineHostTask(up(), { docker: d.docker, cloud: cloudWith(BOOT), ownerUserId: '193', tmpRoot })
    assert.equal(r.status, 'completed', r.error)
    const run = d.calls.find((a) => a[0] === 'run')
    const s = run.join(' ')
    for (const want of ['--network iris-machines', '--cap-add NET_ADMIN', '--cpus 1', '--memory 2g', '--pids-limit 512', '-v iris-m-team-data:/data', 'ghcr.io/freelabel/iris-machine:1.0.5']) assert.ok(s.includes(want), want)
    for (const flag of ['--privileged', '-p', '--publish', '--pid', '--ipc', '--userns', '--device', '--security-opt']) assert.ok(!run.includes(flag), flag)
    for (const never of ['docker.sock', '--network host', SECRET, NODEKEY]) assert.ok(!s.includes(never), never)
    assert.equal(run.filter((a) => a === '-v').length, 1, 'exactly one volume, and it is the machine\'s own')
    // the network is created with no traffic between containers
    const net = d.calls.find((a) => a[0] === 'network' && a[1] === 'create').join(' ')
    assert.ok(net.includes('enable_icc=false'))
    // the keys travelled only in the env file: 0600 while it existed, gone now
    const ef = d.envFile()
    assert.equal(ef.mode, 0o600); assert.ok(ef.body.includes(`IRIS_API_KEY=${SECRET}`))
    assert.ok(!fs.existsSync(ef.path), 'env file deleted'); assert.deepEqual(fs.readdirSync(tmpRoot), [], 'private dir deleted')
    // and never in what goes back to the cloud
    assert.ok(!JSON.stringify(r).includes(SECRET) && !JSON.stringify(r).includes(NODEKEY))
  })
  it('deletes the env file even when docker run fails, and does not echo the keys in the error', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-'))
    const d = fakeDocker({ run: () => ({ code: 125, stdout: '', stderr: 'boom' }) })
    const r = await mh.runMachineHostTask(up(), { docker: d.docker, cloud: cloudWith(BOOT), ownerUserId: '193', tmpRoot })
    assert.equal(r.status, 'failed'); assert.deepEqual(fs.readdirSync(tmpRoot), [])
    assert.ok(!JSON.stringify(r).includes(SECRET))
  })
})

describe('machine_host down', () => {
  it('removes the container and its volume, and treats already-gone as done', async () => {
    const d = fakeDocker({ rm: () => ({ code: 1, stdout: '', stderr: 'Error: No such container: iris-m-team' }) })
    const r = await mh.runMachineHostTask({ id: 't2', user_id: 193, config: { action: 'down', name: 'iris-m-team' } }, { docker: d.docker, ownerUserId: '193' })
    assert.equal(r.status, 'completed')
    assert.ok(d.calls.some((a) => a.join(' ') === 'volume rm -f iris-m-team-data'))
  })
})

describe('wiring', () => {
  it('the executor hands machine_host to this module, and the heartbeat advertises it', () => {
    const ex = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'task-executor.js'), 'utf-8')
    const ix = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'index.js'), 'utf-8')
    assert.match(ex, /task\.type === 'machine_host'[\s\S]{0,200}runMachineHostTask\(task, \{ cloud: this\.cloud \}\)/)
    assert.match(ix, /machine_host: require\('\.\/machine-host-task'\)\.capability\(\)/)
  })
})

// ── #195965: encrypted /data ────────────────────────────────────────────────────────────────────
const VKEY = 'a'.repeat(64)
function fakeHelper (over = {}) {
  const calls = []
  const helper = async (args, opts = {}) => {
    calls.push({ args, input: opts.input || '' })
    if (over[args[0]]) return over[args[0]](args)
    if (args[0] === 'open' || args[0] === 'create') return { code: 0, stdout: `/var/lib/iris-machines/mnt/${args[1]}/data\n`, stderr: '' }
    if (args[0] === 'attest') return { code: 0, stdout: JSON.stringify({ encrypted: true, method: 'luks', device: args[1], attested_by: 'host' }), stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }
  return { helper, calls }
}
const encCloud = (key = VKEY) => ({ get: async (p) => /boot-env$/.test(p) ? { env: BOOT } : (/machines\/iris-m-team\/volume-key$/.test(p) ? { key } : (() => { throw new Error('unexpected ' + p) })()) })

describe('machine_host up, encrypted (#195965)', () => {
  it('opens (or creates) the LUKS volume, binds /data from inside it, and reports the host\'s attestation', async () => {
    const d = fakeDocker(); const h = fakeHelper({ open: () => ({ code: 1, stdout: '', stderr: 'iris-machine-volume: iris-m-team has no volume' }) })
    const r = await mh.runMachineHostTask(up({ encrypted: true }), { docker: d.docker, cloud: encCloud(), helper: h.helper, ownerUserId: '193' })
    assert.equal(r.status, 'completed', r.error)
    assert.deepEqual(h.calls.map((c) => c.args[0]), ['open', 'create', 'attest'])
    const create = h.calls.find((c) => c.args[0] === 'create')
    assert.deepEqual(create.args, ['create', 'iris-m-team', '20']) // small = 20 GB
    assert.equal(create.input, VKEY + VKEY) // the key goes on stdin, twice (format + open)
    const run = d.calls.find((a) => a[0] === 'run'); const s = run.join(' ')
    assert.ok(s.includes('--mount type=bind,src=/var/lib/iris-machines/mnt/iris-m-team/data,dst=/data'))
    assert.ok(s.includes('--tmpfs /tmp:rw,nosuid,nodev,size=512m'))
    assert.ok(s.includes('iris.machine.encrypted=1'))
    assert.ok(!run.includes('-v'), 'no plain docker volume for an encrypted machine')
    assert.deepEqual(r.metadata.disk, { encrypted: true, method: 'luks', device: 'iris-m-team', attested_by: 'host' })
    // The volume key is never in argv or in what goes back to the cloud.
    assert.ok(!d.calls.some((a) => a.join(' ').includes(VKEY)))
    assert.ok(!h.calls.some((c) => c.args.join(' ').includes(VKEY)))
    assert.ok(!JSON.stringify(r).includes(VKEY))
  })
  it('never falls back to an unencrypted machine when the key is missing or malformed', async () => {
    for (const key of [null, '', 'short', 'Z'.repeat(64)]) {
      const d = fakeDocker(); const h = fakeHelper()
      const r = await mh.runMachineHostTask(up({ encrypted: true }), { docker: d.docker, cloud: encCloud(key), helper: h.helper, ownerUserId: '193' })
      assert.equal(r.status, 'failed', String(key)); assert.match(r.error, /volume key/)
      assert.equal(h.calls.length, 0); assert.ok(!d.calls.some((a) => a[0] === 'run'))
    }
  })
  it('refuses to start, and closes the volume, if it cannot prove it is encrypted', async () => {
    const d = fakeDocker(); const h = fakeHelper({ attest: () => ({ code: 1, stdout: '', stderr: 'not on an encrypted device' }) })
    const r = await mh.runMachineHostTask(up({ encrypted: true }), { docker: d.docker, cloud: encCloud(), helper: h.helper, ownerUserId: '193' })
    assert.equal(r.status, 'failed'); assert.match(r.error, /prove/)
    assert.ok(h.calls.some((c) => c.args[0] === 'close')); assert.ok(!d.calls.some((a) => a[0] === 'run'))
  })
  it('an unencrypted machine never touches the helper', async () => {
    const d = fakeDocker(); const h = fakeHelper()
    const r = await mh.runMachineHostTask(up(), { docker: d.docker, cloud: cloudWith(BOOT), helper: h.helper, ownerUserId: '193' })
    assert.equal(r.status, 'completed'); assert.equal(h.calls.length, 0); assert.equal(r.metadata.disk, undefined)
  })
})

describe('machine_host down, encrypted', () => {
  it('destroys the encrypted volume instead of a docker volume', async () => {
    const d = fakeDocker(); const h = fakeHelper()
    const r = await mh.runMachineHostTask({ id: 't3', user_id: 193, config: { action: 'down', name: 'iris-m-team', encrypted: true } }, { docker: d.docker, helper: h.helper, ownerUserId: '193' })
    assert.equal(r.status, 'completed')
    assert.deepEqual(h.calls.map((c) => c.args.join(' ')), ['destroy iris-m-team'])
    assert.ok(!d.calls.some((a) => a[0] === 'volume'))
  })
})

describe('reconcile after a host restart', () => {
  it('reopens locked encrypted machines with keys from the platform, and leaves a released one locked', async () => {
    const d = fakeDocker({ ps: () => ({ code: 0, stdout: 'iris-m-team\texited\niris-m-gone\texited\niris-m-live\trunning\n', stderr: '' }) })
    const h = fakeHelper()
    const cloud = { get: async (p) => { if (p.includes('iris-m-gone')) throw new Error('404 lease released'); return { key: VKEY } } }
    const res = await mh.reconcileEncryptedMachines({ cloud, docker: d.docker, helper: h.helper, log: () => {} })
    assert.deepEqual(res.map((x) => [x.name, x.ok]), [['iris-m-team', true], ['iris-m-gone', false]])
    assert.ok(d.calls.some((a) => a.join(' ') === 'start iris-m-team'))
    assert.ok(!d.calls.some((a) => a.join(' ') === 'start iris-m-gone'))
    assert.ok(!h.calls.some((c) => c.args[1] === 'iris-m-gone'), 'no key → the volume is never touched')
    assert.ok(!h.calls.some((c) => c.args[1] === 'iris-m-live'), 'a running machine is left alone')
  })
})

describe('wiring (#195965)', () => {
  it('the heartbeat advertises machine_host_encrypted and the daemon reconciles on start', () => {
    const ix = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'index.js'), 'utf-8')
    assert.match(ix, /machine_host_encrypted: require\('\.\/machine-host-task'\)\.encryptedCapability\(\)/)
    assert.match(ix, /reconcileEncryptedMachines\(\{ cloud: this\.cloud \}\)/)
  })
})

it('a sandbox outranks CI for CPU, and is still capped (#196069)', () => {
  const args = mh.runArgs('iris-m-t', 'img', 'small', '/tmp/env')
  const at = (f) => args[args.indexOf(f) + 1]
  assert.strictEqual(at('--cpu-shares'), '102400')
  assert.strictEqual(at('--cgroup-parent'), 'machines.slice')
  assert.ok(args.includes('--cpus'))
})
