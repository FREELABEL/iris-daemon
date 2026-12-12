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
  test('on an IRIS cloud machine the first check waits the normal ~6 h, not 2–5 min (#196257)', () => {
    // A new cloud machine is opened in a browser within a minute; an early update restarted the
    // daemon 2.5 min in and the person's first page loaded blank.
    const machine = { IRIS_MACHINE: '1' }
    assert.equal(au.firstDelay(0, machine), au.nextDelay(0))
    assert.ok(au.firstDelay(0.999, machine) > 5 * HOUR)
    assert.equal(au.firstDelay(0, {}), 2 * MIN)            // a person's computer is unchanged
    assert.equal(au.firstDelay(0, { IRIS_MACHINE: '0' }), 2 * MIN)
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
  test('--force is passed for an adoption and ONLY for an adoption', () => {
    const args = au.updateArgs(pinB, { adopt: true })
    assert.ok(args.includes('--force'))
    assert.ok(args.includes('--detach-restart'))
    assert.equal(args[args.indexOf('--ref') + 1], B, 'the pinned commit, never a branch')
    assert.equal(args[args.indexOf('--expect-sha256') + 1], SUM)
    assert.ok(!au.updateArgs(pinB, { adopt: false }).includes('--force'))
    assert.ok(!au.updateArgs(pinB, {}).includes('--force'))
  })
  test('a CLI that cannot adopt (no --force, or no --detach-restart) is detected, and says what is missing', () => {
    assert.deepEqual(au.cliAdoptMissing('--expect-sha256 --force --detach-restart'), [])
    assert.deepEqual(au.cliAdoptMissing('--expect-sha256 --detach-restart'), ['--force'])
    assert.deepEqual(au.cliAdoptMissing('--expect-sha256 --force'), ['--detach-restart'])
    assert.equal(au.cliAdoptMissing('').length, 3)
  })
  test('an old CLI that cannot verify the checksum is detected', () => {
    assert.equal(au.cliCanVerify('--ref ... --dry-run'), false)
    assert.equal(au.cliCanVerify('--expect-sha256  sha256 the tarball must have'), true)
  })
})

describe('decide', () => {
  // platform pinned: these cases are about the Mac/Linux rules, and this file also runs on Windows CI.
  const base = { enabled: true, install: okInstall, runningCommit: A, pin: pinB, bad: {}, busy: null, now: Date.now(), platform: 'linux' }
  test('updates when behind and idle', () => assert.equal(au.decide(base).action, 'update'))
  test('off', () => assert.equal(au.decide({ ...base, enabled: false }).result, 'off'))
  test('a git checkout (developer machine) is left alone', () => assert.equal(au.decide({ ...base, install: { ...okInstall, git: true } }).action, 'skip'))
  // #196152 (ADR-01): a manifest-less install used to be skipped for good ("run it once by hand").
  const bare = { ...okInstall, manifest: false }
  test('no manifest → ADOPT (not skip), to the pin', () => {
    const d = au.decide({ ...base, install: bare, runningCommit: null, platform: 'linux' })
    assert.equal(d.action, 'adopt')
    assert.match(d.reason, /bridge\.prev/)
    assert.equal(au.decide({ ...base, install: bare, runningCommit: null, platform: 'darwin' }).action, 'adopt')
  })
  test('no manifest: a commit can never be "up to date" — nothing records which one it is', () => {
    assert.equal(au.decide({ ...base, install: bare, runningCommit: B, platform: 'linux' }).action, 'adopt')
  })
  test('no manifest: every other guard still wins — off, git checkout, not the bridge, hold, busy, a commit that failed here', () => {
    const b = { ...base, install: bare, runningCommit: null, platform: 'linux' }
    assert.equal(au.decide({ ...b, enabled: false }).result, 'off')
    assert.equal(au.decide({ ...b, install: { ...bare, git: true } }).action, 'skip')
    assert.equal(au.decide({ ...b, install: { ...bare, runsFromBridge: false } }).action, 'skip')
    assert.equal(au.decide({ ...b, pin: { ...pinB, hold: true } }).result, 'held')
    assert.equal(au.decide({ ...b, busy: '1 task(s) running or queued' }).action, 'busy')
    assert.equal(au.decide({ ...b, bad: { [B]: { status: 'rolled-back', permanent: true } } }).action, 'skip')
  })
  // #196152 step 8: Windows restarts through the IRIS scheduled task. With it, Windows follows the
  // Mac/Linux rules exactly; without it, nothing could start the daemon again after the stop.
  const winTask = { ...okInstall, windowsTask: 'IRIS Hive Node' }
  const winBare = { ...bare, windowsTask: 'IRIS Hive Node' }
  test('Windows with the scheduled task: a manifest install updates, a manifest-less one is adopted', () => {
    assert.equal(au.decide({ ...base, install: winTask, platform: 'win32' }).action, 'update')
    const d = au.decide({ ...base, install: winBare, runningCommit: null, platform: 'win32' })
    assert.equal(d.action, 'adopt')
    assert.match(d.reason, /bridge\.prev/)
  })
  test('Windows with NO scheduled task → unsupported (update AND adoption), said plainly with the fix, never attempted', () => {
    for (const install of [{ ...okInstall, windowsTask: null }, { ...bare, windowsTask: null }, okInstall, bare]) {
      const d = au.decide({ ...base, install, runningCommit: install.manifest ? A : null, platform: 'win32' })
      assert.equal(d.action, 'skip', JSON.stringify(install))
      assert.equal(d.result, 'unsupported')
      assert.match(d.reason, /scheduled task/)
      assert.match(d.reason, /installer/)
    }
  })
  test('Windows: every other guard still wins over the task — off, hold, busy, up to date, a commit that failed here', () => {
    const b = { ...base, install: winBare, runningCommit: null, platform: 'win32' }
    assert.equal(au.decide({ ...b, enabled: false }).result, 'off')
    assert.equal(au.decide({ ...b, pin: { ...pinB, hold: true } }).result, 'held')
    assert.equal(au.decide({ ...b, busy: '1 task(s) running or queued' }).action, 'busy')
    assert.equal(au.decide({ ...b, bad: { [B]: { status: 'rolled-back', permanent: true } } }).action, 'skip')
    assert.equal(au.decide({ ...base, install: winTask, runningCommit: B, platform: 'win32' }).result, 'up-to-date')
  })
  test('the scheduled-task rule is Windows-only: Mac/Linux never ask for one', () => {
    for (const platform of ['linux', 'darwin']) assert.equal(au.decide({ ...base, platform }).action, 'update')
  })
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
      platform: over.platform || 'linux',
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

  // ─── #196152: adopting an install that has no manifest ─────────────────────────────────────
  const bare = { git: false, manifest: false, runsFromBridge: true }
  const FULL_HELP = '--expect-sha256 --force --detach-restart'
  const realCalls = (calls) => calls.filter((c) => !c.args.includes('--help'))

  test('no manifest → the one updater, at the pin, WITH --force; recorded as an adoption in flight', async () => {
    const { u, calls, paths } = make({ install: bare, running: null, help: FULL_HELP })
    const r = await u.check()
    assert.equal(r.result, 'updating')
    const upd = realCalls(calls)
    assert.equal(upd.length, 1)
    assert.deepEqual(upd[0].args.slice(0, 4), ['daemon', 'update', '--ref', B])
    assert.equal(upd[0].args[upd[0].args.indexOf('--expect-sha256') + 1], SUM)
    assert.ok(upd[0].args.includes('--force'))
    assert.ok(upd[0].args.includes('--detach-restart'))
    const st = JSON.parse(fs.readFileSync(paths.state, 'utf8'))
    assert.equal(st.inflight.adopt, true)
    assert.equal(st.inflight.to, B)
    assert.equal(u.report().install, 'none')
  })

  test('adoption verified by the helper → reported as `adopted` (not `updated`), and it stays on record', async () => {
    const first = make({ install: bare, running: null, help: FULL_HELP })
    await first.u.check()
    fs.writeFileSync(first.paths.last, JSON.stringify({ ok: true, status: 'updated', from: null, to: B, at: '2026-12-02T12:01:10Z' }))
    const second = make({ paths: first.paths, running: B })
    second.u.start()
    const rep = second.u.report()
    assert.equal(rep.result, 'adopted')
    assert.equal(rep.from, null)
    assert.equal(rep.to, B)
    assert.equal(rep.adopted_to, B)
    assert.equal(rep.adopted_at, '2026-12-02T12:01:10Z')
    assert.equal(rep.install, 'manifest')
    assert.equal(au.describe(JSON.parse(fs.readFileSync(first.paths.state, 'utf8'))), `adopted unknown → ${B.slice(0, 7)}`)
    // The next check is an ordinary one: up to date, nothing run, and the adoption is still on record.
    assert.equal((await second.u.check()).result, 'up-to-date')
    assert.equal(second.calls.length, 0)
    assert.equal(second.u.report().adopted_to, B)
  })

  test('an ordinary update is still `updated`, with no adoption on record', async () => {
    const first = make()
    await first.u.check()
    fs.writeFileSync(first.paths.last, JSON.stringify({ ok: true, status: 'updated', from: A, to: B, at: '2026-12-02T12:01:10Z' }))
    const second = make({ paths: first.paths, running: B })
    second.u.start()
    assert.equal(second.u.report().result, 'updated')
    assert.equal(second.u.report().adopted_at, null)
  })

  test('an adoption that rolled back is not retried for that commit — and is retried when the pin moves', async () => {
    const first = make({ install: bare, running: null, help: FULL_HELP })
    await first.u.check()
    fs.writeFileSync(first.paths.last, JSON.stringify({ ok: false, status: 'rolled-back', from: null, to: B, detail: 'it never answered /health', at: '2026-12-02T12:01:10Z' }))
    const second = make({ paths: first.paths, install: bare, running: null, help: FULL_HELP })
    second.u.start()
    assert.equal(second.u.report().result, 'rolled-back')
    assert.equal(second.u.report().adopted_at, null)
    const r = await second.u.check()
    assert.equal(r.result, 'skipped')
    assert.equal(second.calls.length, 0, 'the CLI is not asked again for the commit that rolled back')
    const C = 'd'.repeat(40)
    const third = make({ paths: first.paths, install: bare, running: null, help: FULL_HELP, fetchPin: async () => ({ ...pinB, commit: C }) })
    assert.equal((await third.u.check()).result, 'updating')
    const upd = realCalls(third.calls)
    assert.equal(upd[0].args[upd[0].args.indexOf('--ref') + 1], C)
    assert.ok(upd[0].args.includes('--force'))
  })

  test('manifest + local edits → never forced: the CLI says blocked, it is recorded, and no call ever carries --force', async () => {
    const blocked = () => ({ code: 1, stdout: JSON.stringify({ ok: false, status: 'blocked', from: A, to: B, detail: 'the current install has local changes' }), stderr: '' })
    const first = make({ help: FULL_HELP, cli: blocked })
    const r = await first.u.check()
    assert.equal(r.result, 'blocked')
    assert.equal(first.u.report().adopt_blocked, null, 'local edits are not an adoption problem')
    const second = make({ paths: first.paths, help: FULL_HELP, cli: blocked })
    await second.u.check()
    for (const c of [...first.calls, ...second.calls]) assert.ok(!c.args.includes('--force'), `--force in ${c.args.join(' ')}`)
    assert.equal(realCalls(first.calls).length, 1)
  })

  test('no manifest + a CLI too old to adopt → nothing is run, and the reason is reported', async () => {
    for (const help of ['--expect-sha256 --detach-restart', '--expect-sha256 --force', '--force --detach-restart']) {
      const { u, calls } = make({ install: bare, running: null, help })
      const r = await u.check()
      assert.equal(r.result, 'error')
      assert.match(r.reason, /CLI too old/)
      assert.equal(realCalls(calls).length, 0, `updated through a CLI whose help is "${help}"`)
      const rep = u.report()
      assert.equal(rep.install, 'none')
      assert.match(rep.adopt_blocked, /CLI too old/)
    }
  })

  test('Windows, no scheduled task → `unsupported` with the reason, the CLI never touched, the task reported as none', async () => {
    for (const install of [{ ...bare, windowsTask: null }, { ...okInstall, windowsTask: null }]) {
      const { u, calls } = make({ install, running: install.manifest ? A : null, help: FULL_HELP, platform: 'win32' })
      const r = await u.check()
      assert.equal(r.result, 'unsupported')
      assert.equal(calls.length, 0)
      const rep = u.report()
      assert.equal(rep.result, 'unsupported')
      assert.equal(rep.install, install.manifest ? 'manifest' : 'none')
      assert.match(rep.adopt_blocked, /scheduled task/)
      assert.equal(rep.windows_task, null)
      assert.match(au.describe({ last: { result: rep.result, detail: rep.detail } }), /^unsupported: Windows/)
    }
  })

  test('Windows WITH the scheduled task: a manifest-less install is adopted through the CLI exactly as on Mac/Linux', async () => {
    const { u, calls } = make({ install: { ...bare, windowsTask: 'IRIS Hive Node' }, running: null, help: FULL_HELP, platform: 'win32' })
    const r = await u.check()
    assert.equal(r.result, 'updating')
    const real = realCalls(calls)
    assert.equal(real.length, 1)
    assert.equal(real[0].bin, 'C:\\Users\\First Last\\.iris\\bin\\iris.exe', 'one argv element, space and all')
    assert.deepEqual(real[0].args, au.updateArgs(pinB, { adopt: true }))
    assert.ok(real[0].args.includes('--force') && real[0].args.includes('--detach-restart'))
    assert.equal(u.report().windows_task, 'IRIS Hive Node')
  })

  test('Windows WITH the scheduled task and a manifest: a normal update, never --force', async () => {
    const { u, calls } = make({ install: { ...okInstall, windowsTask: 'IRIS Hive Daemon' }, help: FULL_HELP, platform: 'win32' })
    assert.equal((await u.check()).result, 'updating')
    const real = realCalls(calls)
    assert.equal(real.length, 1)
    assert.ok(!real[0].args.includes('--force'))
  })

  test('the Mac/Linux report has no windows_task key', async () => {
    const { u } = make({ help: FULL_HELP })
    await u.check()
    assert.equal('windows_task' in u.report(), false)
  })

  test('no manifest: opt-out, a held pin and a busy machine still skip — nothing is run', async () => {
    const off = make({ install: bare, running: null, help: FULL_HELP, config: { daemon_auto_update: false } })
    assert.equal((await off.u.check()).result, 'off')
    assert.equal(off.calls.length, 0)
    assert.equal(off.u.report().install, 'none', 'an opted-out manifest-less machine is still visible as one')
    const held = make({ install: bare, running: null, help: FULL_HELP, fetchPin: async () => ({ ...pinB, hold: true }) })
    assert.equal((await held.u.check()).result, 'held')
    assert.equal(held.calls.length, 0)
    const busy = make({ install: bare, running: null, help: FULL_HELP, busy: 'a session is mid-turn (claude)' })
    const r = await busy.u.check()
    assert.equal(r.result, 'busy')
    assert.equal(busy.calls.length, 0)
    assert.ok(r.delayMs >= 15 * MIN && r.delayMs < 21 * MIN)
  })
})

describe('installFacts', () => {
  const bridge = () => fs.mkdtempSync(path.join(os.tmpdir(), 'iris bridge '))
  test('a plain copy has no manifest; a real manifest counts; an unreadable one does not', () => {
    const dir = bridge()
    assert.equal(au.installFacts(dir, dir).manifest, false)
    assert.equal(au.installKind(au.installFacts(dir, dir)), 'none')
    fs.writeFileSync(path.join(dir, '.iris-daemon-version.json'), '{"schema":1,"commit":"' + A + '"')
    assert.equal(au.installFacts(dir, dir).manifest, false, 'truncated JSON is not a manifest')
    fs.writeFileSync(path.join(dir, '.iris-daemon-version.json'), JSON.stringify({ schema: 1, commit: A, files: {} }))
    const f = au.installFacts(dir, dir, { platform: 'linux' })
    assert.deepEqual(f, { git: false, manifest: true, runsFromBridge: true })
    assert.equal(au.installKind(f), 'manifest')
  })
  test('Windows asks schtasks for the IRIS task by its fixed names; other platforms never ask', () => {
    const dir = bridge()
    let asked = 0
    assert.equal('windowsTask' in au.installFacts(dir, dir, { platform: 'linux', findTask: () => { asked++; return 'x' } }), false)
    assert.equal(asked, 0)
    assert.equal(au.installFacts(dir, dir, { platform: 'win32', findTask: () => 'IRIS Hive Node' }).windowsTask, 'IRIS Hive Node')
    const seen = []
    const found = au.windowsTask({ run: (cmd, args) => { seen.push([cmd, ...args]); return { status: args[2] === 'IRIS Hive Daemon' ? 0 : 1 } } })
    assert.equal(found, 'IRIS Hive Daemon', 'the older hand-made task name counts too')
    assert.deepEqual(seen, [['schtasks.exe', '/Query', '/TN', 'IRIS Hive Node'], ['schtasks.exe', '/Query', '/TN', 'IRIS Hive Daemon']])
    assert.equal(au.windowsTask({ run: () => ({ status: 1 }) }), null)
    assert.equal(au.windowsTask({ run: () => null }), null, 'schtasks missing or crashed → no task, never a guess')
  })
  test('a git checkout is a git checkout, manifest or not', () => {
    const dir = bridge()
    fs.mkdirSync(path.join(dir, '.git'))
    assert.equal(au.installKind(au.installFacts(dir, dir)), 'git')
  })
})
