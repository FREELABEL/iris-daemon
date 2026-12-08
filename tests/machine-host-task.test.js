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
