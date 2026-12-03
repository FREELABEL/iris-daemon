'use strict'

// Background auto-update (#195099). Every effect is faked: no network, no real ~/.iris, no restart.

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const au = require('../lib/auto-update')

const MIN = 60 * 1000
const HOUR = 60 * MIN
const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const SUM = 'c'.repeat(64)
const pinB = { commit: B, tarball_sha256: SUM, published_at: '2026-12-02T00:00:00Z', hold: false }
const okInstall = { git: false, manifest: true, runsFromBridge: true }

function tmpHome () {
  const irisHome = fs.mkdtempSync(path.join(os.tmpdir(), 'iris auto update '))
  return au.statePaths(irisHome)
}

describe('schedule', () => {
  test('first check lands 2–5 minutes after start', () => {
    assert.equal(au.firstDelay(0), 2 * MIN)
    assert.ok(au.firstDelay(0.999) < 5 * MIN)
    assert.ok(au.firstDelay(0.5) > 2 * MIN)
  })
  test('then every 6 h ± 30 min', () => {
    assert.equal(au.nextDelay(0), 5.5 * HOUR)
    assert.equal(au.nextDelay(0.5), 6 * HOUR)
    assert.ok(au.nextDelay(0.999) <= 6.5 * HOUR)
    const seen = new Set(Array.from({ length: 20 }, (_, i) => au.nextDelay(i / 20)))
    assert.ok(seen.size > 10, 'jitter spreads the fleet')
  })
  test('GitHub errors back off exponentially, capped, and honour Retry-After', () => {
    assert.equal(au.backoffDelay(1, null, 0), 30 * MIN)
    assert.equal(au.backoffDelay(2, null, 0), 60 * MIN)
    assert.equal(au.backoffDelay(3, null, 0), 120 * MIN)
    assert.equal(au.backoffDelay(20, null, 0), 12 * HOUR)
    assert.equal(au.backoffDelay(1, 7200, 0), 2 * HOUR)
    assert.ok(au.backoffDelay(1, null, 0.99) > 30 * MIN)
  })
})

describe('opt-out', () => {
  test('default on', () => assert.equal(au.autoUpdateEnabled({}, {}), true))
  test('config off', () => {
    assert.equal(au.autoUpdateEnabled({ daemon_auto_update: false }, {}), false)
    assert.equal(au.autoUpdateEnabled({ daemon_auto_update: 'off' }, {}), false)
    assert.equal(au.autoUpdateEnabled({ daemon_auto_update: true }, {}), true)
  })
  test('env off wins', () => assert.equal(au.autoUpdateEnabled({ daemon_auto_update: true }, { IRIS_DAEMON_AUTO_UPDATE: 'off' }), false))
})

describe('busy', () => {
  const now = Date.parse('2026-12-02T12:00:00Z')
  test('a running or queued task blocks', () => {
    assert.match(au.busyReason({ runningTasks: 1, now }), /task/)
    assert.match(au.busyReason({ pendingTasks: 1, now }), /task/)
    assert.match(au.busyReason({ queuedTasks: 2, now }), /2 task/)
  })
  test('a session mid-turn blocks', () => {
    assert.match(au.busyReason({ sessions: [{ activity: 'working', tool: 'claude' }], now }), /mid-turn \(claude\)/)
    assert.match(au.busyReason({ sessions: [{ activity: 'retrying' }], now }), /mid-turn/)
  })
  test('an unmeasured session touched a minute ago blocks; an idle or old one does not', () => {
    assert.match(au.busyReason({ sessions: [{ updated_at: new Date(now - MIN).toISOString() }], now }), /active/)
    assert.equal(au.busyReason({ sessions: [{ activity: 'idle', updated_at: new Date(now - 10000).toISOString() }], now }), null)
    assert.equal(au.busyReason({ sessions: [{ updated_at: new Date(now - HOUR).toISOString() }], now }), null)
    assert.equal(au.busyReason({ now }), null)
  })
})

describe('the pin', () => {
  test('parses a valid stable.json', () => {
    assert.deepEqual(au.parsePin(JSON.stringify({ schema: 1, commit: B, tarball_sha256: SUM, published_at: 'x' })), { commit: B, tarball_sha256: SUM, published_at: 'x', hold: false })
  })
  test('refuses a pin without a full sha or checksum', () => {
    assert.throws(() => au.parsePin({ commit: 'main', tarball_sha256: SUM }), /commit/)
    assert.throws(() => au.parsePin({ commit: B }), /tarball_sha256/)
    assert.throws(() => au.parsePin({ commit: B, tarball_sha256: 'abc' }), /tarball_sha256/)
    assert.throws(() => au.parsePin('<html>rate limited</html>'), /not JSON/)
  })
  test('fetchPin surfaces Retry-After from a 429/403', async () => {
    const fetcher = async () => ({ ok: false, status: 429, headers: { get: (h) => (h === 'retry-after' ? '600' : null) } })
    await assert.rejects(au.fetchPin('https://raw.githubusercontent.com/x/y/z.json', fetcher), (e) => e.status === 429 && e.retryAfterS === 600)
  })
  test('the update passes the checksum, a 60 s health window, detaches, and never --force', () => {
    const args = au.updateArgs(pinB)
    assert.deepEqual(args.slice(0, 4), ['daemon', 'update', '--ref', B])
    assert.equal(args[args.indexOf('--expect-sha256') + 1], SUM)
    assert.equal(args[args.indexOf('--health-timeout') + 1], '60')
    assert.ok(args.includes('--detach-restart'))
    assert.ok(!args.includes('--force'))
  })
  test('an old CLI that cannot verify the checksum is detected', () => {
    assert.equal(au.cliCanVerify('--ref ... --dry-run'), false)
    assert.equal(au.cliCanVerify('--expect-sha256  sha256 the tarball must have'), true)
  })
})

describe('decide', () => {
  const base = { enabled: true, install: okInstall, runningCommit: A, pin: pinB, bad: {}, busy: null, now: Date.now() }
  test('updates when behind and idle', () => assert.equal(au.decide(base).action, 'update'))
  test('off', () => assert.equal(au.decide({ ...base, enabled: false }).result, 'off'))
  test('a git checkout (developer machine) is left alone', () => assert.equal(au.decide({ ...base, install: { ...okInstall, git: true } }).action, 'skip'))
  test('no manifest → skip, never --force', () => assert.match(au.decide({ ...base, install: { ...okInstall, manifest: false } }).reason, /manifest/))
  test('held pin', () => assert.equal(au.decide({ ...base, pin: { ...pinB, hold: true } }).result, 'held'))
  test('up to date', () => assert.equal(au.decide({ ...base, runningCommit: B }).result, 'up-to-date'))
  test('busy', () => assert.equal(au.decide({ ...base, busy: '1 task(s) running or queued' }).action, 'busy'))
  test('a commit that rolled back here is not retried', () => {
    assert.equal(au.decide({ ...base, bad: { [B]: { status: 'rolled-back', permanent: true } } }).action, 'skip')
  })
  test('a soft failure is retried after its time', () => {
    const now = Date.now()
    const bad = { [B]: { status: 'blocked', retry_after: new Date(now + HOUR).toISOString() } }
    assert.equal(au.decide({ ...base, bad, now }).action, 'skip')
    assert.equal(au.decide({ ...base, bad, now: now + 2 * HOUR }).action, 'update')
  })
})

describe('reconcile after the restart', () => {
  const started = '2026-12-02T10:00:00.000Z'
  const now = Date.parse('2026-12-02T10:02:00Z')
  test('the helper rolled back → reported, and that commit is never retried', () => {
    const s = au.reconcile({ inflight: { from: A, to: B, started_at: started } }, { status: 'rolled-back', from: A, to: B, detail: 'it never answered /health', at: '2026-12-02T10:01:30Z' }, A, now)
    assert.equal(s.inflight, undefined)
    assert.equal(s.last.result, 'rolled-back')
    assert.equal(s.bad[B].permanent, true)
    assert.match(au.describe(s), /failed: rolled-back/)
  })
  test('updated', () => {
    const s = au.reconcile({ inflight: { from: A, to: B, started_at: started } }, { status: 'updated', from: A, to: B, at: '2026-12-02T10:01:00Z' }, B, now)
    assert.equal(s.last.result, 'updated')
    assert.equal(au.describe(s), `updated ${A.slice(0, 7)} → ${B.slice(0, 7)}`)
  })
  test('an outcome from an older update is not mistaken for this one', () => {
    const s = au.reconcile({ inflight: { from: A, to: B, started_at: started } }, { status: 'rolled-back', to: B, at: '2026-12-01T00:00:00Z' }, A, now)
    assert.ok(s.inflight, 'still waiting')
  })
  test('a helper that never reported is given up after 30 min', () => {
    const s = au.reconcile({ inflight: { from: A, to: B, started_at: started } }, null, A, now + HOUR)
    assert.equal(s.last.result, 'error')
    assert.ok(s.bad[B].retry_after)
  })
})

describe('Windows paths with spaces', () => {
  test('the CLI is found under a user folder with a space', () => {
    const home = 'C:\\Users\\First Last'
    const want = 'C:\\Users\\First Last\\.iris\\bin\\iris.exe'
    assert.equal(au.findIris({ platform: 'win32', home, env: {}, exists: (p) => p === want }), want)
  })
  test('argv reaches the CLI intact through a directory with spaces (real spawn, no shell)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'First Last '))
    const script = path.join(dir, 'fake iris.js')
    fs.writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
    const args = au.updateArgs(pinB)
    const r = await au.runIris(process.execPath, [script, ...args], 30000)
    assert.equal(r.code, 0)
    assert.deepEqual(JSON.parse(r.stdout), args)
  })
})

describe('AutoUpdater (fakes)', () => {
  function make (over = {}) {
    const paths = over.paths || tmpHome()
    const calls = []
    const timers = []
    const u = new au.AutoUpdater({
      paths,
      now: () => Date.parse('2026-12-02T12:00:00Z'),
      rand: () => 0.5,
      setTimer: (fn, ms) => { timers.push(ms); return { ms } },
      clearTimer: () => {},
      readConfig: () => over.config || {},
      runningCommit: () => over.running || A,
      install: () => over.install || okInstall,
      busy: () => over.busy || null,
      fetchPin: over.fetchPin || (async () => pinB),
      findIris: () => 'C:\\Users\\First Last\\.iris\\bin\\iris.exe',
      runIris: async (bin, args) => {
        calls.push({ bin, args })
        if (args.includes('--help')) return { code: 0, stdout: over.help ?? '--expect-sha256', stderr: '' }
        return over.cli ? over.cli(args) : { code: 0, stdout: JSON.stringify({ ok: true, status: 'restart-scheduled', from: A, to: B }), stderr: '' }
      },
      log: () => {}
    })
    return { u, calls, timers, paths }
  }

  test('start schedules the first check 2–5 min out', () => {
    const { u, timers } = make()
    u.start()
    assert.ok(timers[0] >= 2 * MIN && timers[0] < 5 * MIN)
  })

  test('busy → nothing is run, retried in ~15 min', async () => {
    const { u, calls } = make({ busy: '1 task(s) running or queued' })
    const r = await u.check()
    assert.equal(r.result, 'busy')
    assert.equal(calls.length, 0)
    assert.ok(r.delayMs >= 15 * MIN && r.delayMs < 21 * MIN)
  })

  test('off → no pin fetch, no update', async () => {
    let fetched = false
    const { u, calls } = make({ config: { daemon_auto_update: false }, fetchPin: async () => { fetched = true; return pinB } })
    assert.equal((await u.check()).result, 'off')
    assert.equal(fetched, false)
    assert.equal(calls.length, 0)
  })

  test('behind + idle → iris daemon update to the pin, path with a space as one argv[0]', async () => {
    const { u, calls, paths } = make()
    const r = await u.check()
    assert.equal(r.result, 'updating')
    const upd = calls.find((c) => !c.args.includes('--help'))
    assert.equal(upd.bin, 'C:\\Users\\First Last\\.iris\\bin\\iris.exe')
    assert.equal(upd.args[upd.args.indexOf('--expect-sha256') + 1], SUM)
    const st = JSON.parse(fs.readFileSync(paths.state, 'utf8'))
    assert.equal(st.inflight.to, B)
  })

  test('rollback reported by the helper → next start records it, and the same pin is not retried', async () => {
    const first = make()
    await first.u.check()
    fs.writeFileSync(first.paths.last, JSON.stringify({ ok: false, status: 'rolled-back', from: A, to: B, detail: 'it never answered /health', at: '2026-12-02T12:01:10Z' }))
    const second = make({ paths: first.paths })
    second.u.start()
    assert.equal(second.u.report().result, 'rolled-back')
    const r = await second.u.check()
    assert.equal(r.result, 'skipped')
    assert.equal(second.calls.length, 0, 'never asked the CLI again')
  })

  test('a CLI without checksum support is never asked to update', async () => {
    const { u, calls } = make({ help: '--ref --dry-run' })
    const r = await u.check()
    assert.equal(r.result, 'error')
    assert.match(r.reason, /checksum/)
    assert.equal(calls.filter((c) => !c.args.includes('--help')).length, 0)
  })

  test('a checksum mismatch the CLI refuses is recorded and backed off for 24 h', async () => {
    const { u, paths } = make({ cli: () => ({ code: 1, stdout: JSON.stringify({ ok: false, status: 'error', detail: 'tarball sha256 mismatch' }), stderr: '' }) })
    const r = await u.check()
    assert.equal(r.result, 'error')
    const st = JSON.parse(fs.readFileSync(paths.state, 'utf8'))
    assert.ok(st.bad[B].retry_after)
    assert.equal(st.inflight, undefined)
  })

  test('GitHub rate limit → backoff with Retry-After, recorded', async () => {
    const { u } = make({ fetchPin: async () => { throw new au.PinError('stable pin: HTTP 429', { status: 429, retryAfterS: 3 * 3600 }) } })
    const r = await u.check()
    assert.equal(r.result, 'error')
    assert.ok(r.delayMs >= 3 * HOUR)
    assert.match(u.report().detail, /429/)
  })

  test('up to date → no CLI call', async () => {
    const { u, calls } = make({ running: B })
    assert.equal((await u.check()).result, 'up-to-date')
    assert.equal(calls.length, 0)
  })
})
