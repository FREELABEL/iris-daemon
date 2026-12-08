// #195954: on a shared IRIS machine, work from anyone but the owner never runs as the owner.
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const guard = require('../daemon/shared-machine-guard')

const MACHINE = { machine: true, agentUser: true, ownerUserId: '5554' }

describe('shared-machine-guard.classify', () => {
  it('runs the owner\'s tasks as before', () => {
    assert.deepEqual(guard.classify({ type: 'hive_script', user_id: 5554 }, MACHINE), { mode: 'as-is' })
    assert.deepEqual(guard.classify({ type: 'shell', user_id: '5554' }, MACHINE), { mode: 'as-is' })
  })

  it('isolates another person\'s shell command', () => {
    assert.deepEqual(guard.classify({ type: 'shell', user_id: 193 }, MACHINE), { mode: 'isolate' })
    for (const t of guard.ISOLATED_TYPES) assert.equal(guard.classify({ type: t, user_id: 1 }, MACHINE).mode, 'isolate')
  })

  it('refuses another person\'s task that would need the owner\'s keys, and says why', () => {
    for (const t of ['hive_script', 'code_generation', 'playbook_run', 'mcp_call', 'peer_exec', 'email_send', 'brand_new_type']) {
      const r = guard.classify({ type: t, user_id: 193 }, MACHINE)
      assert.equal(r.mode, 'refuse', t)
      assert.match(r.reason, /only the owner/)
    }
  })

  it('treats a task with no sender as not the owner\'s', () => {
    assert.equal(guard.classify({ type: 'hive_script' }, MACHINE).mode, 'refuse')
    assert.equal(guard.classify({ type: 'shell' }, MACHINE).mode, 'isolate')
  })

  it('refuses non-owner work when the machine does not know its owner', () => {
    const r = guard.classify({ type: 'hive_script', user_id: 193 }, { machine: true, agentUser: true, ownerUserId: null })
    assert.equal(r.mode, 'refuse')
    assert.match(r.reason, /does not know its owner/)
  })

  it('lets a message through (handled inside the daemon, no process)', () => {
    assert.equal(guard.classify({ type: 'message', user_id: 193 }, MACHINE).mode, 'as-is')
  })

  it('changes nothing on a person\'s own computer (not an IRIS machine)', () => {
    assert.deepEqual(guard.classify({ type: 'hive_script', user_id: 193 }, { machine: false, agentUser: false, ownerUserId: '5554' }), { mode: 'as-is' })
  })

  it('fails closed on an IRIS machine built before the agent user existed (iris-machine:1.0.0)', () => {
    const old = { machine: true, agentUser: false, ownerUserId: '5554' }
    for (const t of ['shell', 'hive_script', 'execute_file']) {
      const r = guard.classify({ type: t, user_id: 193 }, old)
      assert.equal(r.mode, 'refuse', t)
      assert.match(r.reason, /older image/)
    }
    assert.equal(guard.classify({ type: 'shell', user_id: 5554 }, old).mode, 'as-is')
    assert.equal(guard.classify({ type: 'message', user_id: 193 }, old).mode, 'as-is')
  })
})

describe('shared-machine-guard.isolate', () => {
  it('runs the command through iris-agent-run, in the shared projects folder', () => {
    const r = guard.isolate('sh', ['-c', 'id -un'], { TASK_ID: 't1' }, { home: '/data/home' })
    assert.equal(r.cmd, guard.AGENT_RUN)
    assert.deepEqual(r.args, ['/usr/bin/env', 'TASK_ID=t1', 'sh', '-c', 'id -un'])
    assert.equal(r.cwd, '/data/home/projects')
  })

  it('never carries a secret across', () => {
    const env = { TASK_ID: 't1', IRIS_API_KEY: 'iris_secret', NODE_API_KEY: 'node_live_x', FL_API_TOKEN: 'tok', OPENCODE_SERVER_PASSWORD: 'pw', PORTAL_PASSWORD: 'v' }
    const r = guard.isolate('sh', ['-c', 'env'], env, { home: '/h' })
    const joined = r.args.join(' ')
    for (const v of ['iris_secret', 'node_live_x', 'tok', 'pw', 'IRIS_API_KEY', 'NODE_API_KEY']) assert.ok(!joined.includes(v), v)
  })
})

describe('shared-machine-guard.readOwnerUserId', () => {
  it('reads IRIS_USER_ID from ~/.iris/sdk/.env', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'smg-'))
    fs.mkdirSync(path.join(home, '.iris', 'sdk'), { recursive: true })
    fs.writeFileSync(path.join(home, '.iris', 'sdk', '.env'), 'IRIS_API_KEY=x\nIRIS_USER_ID=5554\n')
    const saved = process.env.IRIS_USER_ID; delete process.env.IRIS_USER_ID
    try { assert.equal(guard.readOwnerUserId(home), '5554') } finally { if (saved !== undefined) process.env.IRIS_USER_ID = saved }
  })
})

// The guard is only worth anything if the executor calls it before it spawns. A unit test of the
// module alone passes just as well when nothing uses it.
describe('task-executor is wired to the guard', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'task-executor.js'), 'utf-8')
  it('classifies every task before it runs', () => {
    assert.match(src, /sharedMachineGuard\.classify\(task\)/)
  })
  it('isolates before the spawn env is used', () => {
    const iso = src.indexOf('sharedMachineGuard.isolate(')
    const tmux = src.indexOf('this.tmux.createForTask(task, cmd, args, spawnEnv')
    assert.ok(iso > 0 && tmux > 0 && iso < tmux, 'isolate() must come before the tmux and direct spawn paths')
  })
})
