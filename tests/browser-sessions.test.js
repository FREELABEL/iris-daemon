// `iris hive browser session` (#196662 B9) and tab groups (B13) — the node side.
// See daemon/browser-sessions.js, daemon/browser-session-run.js, daemon/browser-groups-cdp.js and
// browser-agent/extension/groups-core.js.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const s = require('../daemon/browser-sessions')
const run = require('../daemon/browser-session-run')
const cdp = require('../daemon/browser-groups-cdp')
const extras = require('../daemon/browser-agent-extras')
const groupsCore = require('../browser-agent/extension/groups-core')

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'iris-bs-'))
let n = 0
const hex = (len) => (++n).toString(16).padStart(2 * len, 'a').slice(-2 * len)
const task = (op, extra = {}) => ({ user_id: 193, config: { hive_browser: { mode: 'session', session: { op, ...extra } } } })

// ── Isolation ─────────────────────────────────────────────────────────────────────────────

test('a session runs in its OWN agent-browser session, never the shared default one', () => {
  const home = tmpHome()
  const { plan } = s.prepare(task('start'), ['open https://example.com'], { home, randomHex: hex })
  assert.match(plan.id, s.ID_RE)
  assert.strictEqual(plan.session_name, `iris-${plan.id}`)
  const flags = s.sessionFlags(plan)
  assert.deepStrictEqual(flags.slice(0, 2), ['--session', `iris-${plan.id}`])
  assert.ok(flags.includes('--extension') && flags.includes(plan.extension_dir))
})

test('two sessions share nothing: name, extension folder and token all differ', () => {
  const home = tmpHome()
  const a = s.prepare(task('start'), [], { home, randomHex: hex }).plan
  const b = s.prepare(task('start'), [], { home, randomHex: hex }).plan
  assert.notStrictEqual(a.session_name, b.session_name)
  assert.notStrictEqual(a.extension_dir, b.extension_dir)
  assert.notStrictEqual(a.token, b.token)
  // A send to A runs with A's name, folder and token — never B's.
  const sendA = s.prepare(task('send', { id: a.id }), ['tab list'], { home }).plan
  assert.strictEqual(sendA.session_name, a.session_name)
  assert.strictEqual(sendA.extension_dir, a.extension_dir)
  assert.strictEqual(sendA.token, a.token)
})

test('a send to an id that is not in this machine\'s registry is refused, so a job cannot pick a session', () => {
  const home = tmpHome()
  assert.throws(() => s.prepare(task('send', { id: 'bs000000000000' }), ['read'], { home }), /No browser session bs000000000000/)
  for (const bad of ['', 'default', 'iris-bs1', '../x', 'bs12', 'BS0123456789ab', 'bs0123456789ab --session x']) {
    assert.throws(() => s.prepare(task('send', { id: bad }), ['read'], { home }), /not a browser session id/, bad)
  }
})

test('someone else\'s session is refused', () => {
  const home = tmpHome()
  const { plan } = s.prepare(task('start'), [], { home, randomHex: hex })
  const other = { user_id: 5498, config: { hive_browser: { session: { op: 'send', id: plan.id } } } }
  assert.throws(() => s.prepare(other, ['read'], { home }), /belongs to someone else/)
  const end = { user_id: 5498, config: { hive_browser: { session: { op: 'end', id: plan.id } } } }
  assert.throws(() => s.prepare(end, [], { home }), /belongs to someone else/)
})

test('the extension copy carries this session\'s token and nothing else does', () => {
  const home = tmpHome()
  const { plan } = s.prepare(task('start'), [], { home, randomHex: hex })
  assert.match(plan.token, /^[0-9a-f]{64}$/)
  const tok = fs.readFileSync(path.join(plan.extension_dir, 'token.js'), 'utf8')
  assert.ok(tok.includes(JSON.stringify(plan.token)))
  assert.strictEqual(fs.statSync(path.join(plan.extension_dir, 'token.js')).mode & 0o077, 0, 'token.js is owner-only')
  const manifest = JSON.parse(fs.readFileSync(path.join(plan.extension_dir, 'manifest.json'), 'utf8'))
  assert.deepStrictEqual(manifest.permissions.sort(), ['alarms', 'debugger', 'tabGroups', 'tabs'])
  assert.ok(!manifest.externally_connectable && !manifest.content_scripts && !manifest.web_accessible_resources, 'no way in for a web page')
})

test('at most MAX_SESSIONS open per person on a machine', () => {
  const home = tmpHome()
  for (let i = 0; i < s.MAX_SESSIONS; i++) s.prepare(task('start'), [], { home, randomHex: hex })
  assert.throws(() => s.prepare(task('start'), [], { home, randomHex: hex }), /limit is 5/)
})

test('idle time: default 15 min, bounded 1..120', () => {
  assert.strictEqual(s.idleMin(undefined), 15)
  assert.strictEqual(s.idleMin(0), 15)
  assert.strictEqual(s.idleMin(500), 120)
  assert.strictEqual(s.idleMin(3), 3)
  const home = tmpHome()
  const { plan, entry } = s.prepare(task('start', { idle_min: 5 }), [], { home, randomHex: hex })
  assert.strictEqual(entry.idle_min, 5)
  assert.strictEqual(plan.idle_timeout_ms, 10 * 60_000, 'agent-browser backstop = idle + 5 min')
})

// ── Idle sweep, busy lock, heartbeat report ──────────────────────────────────────────────

test('sweep closes idle sessions, keeps fresh and busy ones', () => {
  const home = tmpHome()
  const t0 = Date.parse('2026-12-14T10:00:00Z')
  const idle = s.prepare(task('start'), [], { home, randomHex: hex, now: t0 }).plan
  const fresh = s.prepare(task('start'), [], { home, randomHex: hex, now: t0 + 10 * 60_000 }).plan
  const busy = s.prepare(task('start'), [], { home, randomHex: hex, now: t0 }).plan
  s.acquire(busy.id, { home, pid: 4242 })
  const closedNames = []
  const closed = s.sweep({ home, now: t0 + 16 * 60_000, close: (e) => closedNames.push(e.name), alive: (pid) => pid === 4242 })
  assert.deepStrictEqual(closed, [idle.id])
  assert.deepStrictEqual(closedNames, [`iris-${idle.id}`])
  assert.ok(!fs.existsSync(s.sessionDir(idle.id, home)), 'its folder (and token) is gone')
  assert.deepStrictEqual(Object.keys(s.load(home).sessions).sort(), [fresh.id, busy.id].sort())
})

test('one step list at a time per session', () => {
  const home = tmpHome()
  const { plan } = s.prepare(task('start'), [], { home, randomHex: hex })
  const release = s.acquire(plan.id, { home, pid: 99, alive: () => true })
  assert.throws(() => s.acquire(plan.id, { home, alive: () => true }), /busy/)
  release()
  s.acquire(plan.id, { home, alive: () => true })()
  // A lock left by a dead process does not block forever.
  s.acquire(plan.id, { home, pid: 99, alive: () => true })
  s.acquire(plan.id, { home, alive: () => false })()
})

test('the heartbeat report has ids and times only, at most 10', () => {
  const home = tmpHome()
  for (let i = 0; i < 3; i++) s.prepare({ user_id: 1000 + i, config: { hive_browser: { site: 'x', session: { op: 'start' } } } }, [], { home, randomHex: hex })
  const reg = s.load(home)
  for (let i = 0; i < 12; i++) reg.sessions[`bs${String(i).padStart(12, '0')}`] = { id: `bs${String(i).padStart(12, '0')}`, token: 'secret', last_used_at: new Date().toISOString(), idle_min: 15 }
  fs.writeFileSync(path.join(s.rootDir(home), 'registry.json'), JSON.stringify(reg))
  const r = s.report({ home })
  assert.strictEqual(r.length, s.MAX_REPORTED)
  for (const row of r) {
    assert.deepStrictEqual(Object.keys(row).filter(k => !['id', 'created_at', 'last_used_at', 'idle_min', 'closes_at', 'site'].includes(k)), [])
    assert.ok(!JSON.stringify(row).includes('secret'))
  }
})

// ── Group steps ──────────────────────────────────────────────────────────────────────────

test('group step grammar', () => {
  assert.deepStrictEqual(s.parseGroupLine('group new "Research — LLM pricing" blue t2 t3').op, { verb: 'new', name: 'Research — LLM pricing', color: 'blue', tabs: ['t2', 't3'] })
  assert.deepStrictEqual(s.parseGroupLine('group new Research').op, { verb: 'new', name: 'Research', tabs: [] })
  assert.deepStrictEqual(s.parseGroupLine('group add "R" T4').op, { verb: 'add', name: 'R', tabs: ['t4'] })
  assert.deepStrictEqual(s.parseGroupLine('group collapse "R"').op, { verb: 'collapse', name: 'R', tabs: [] })
  assert.deepStrictEqual(s.parseGroupLine('group list').op, { verb: 'list' })
  assert.match(s.parseGroupLine('group move "R"').error, /use group new/)
  assert.match(s.parseGroupLine('group new').error, /needs a name/)
  assert.match(s.parseGroupLine('group add "R" 2').error, /not a tab id/)
  assert.match(s.parseGroupLine('group close "R" t1').error, /only a name/)
  assert.match(s.parseGroupLine(`group new "${'x'.repeat(81)}"`).error, /80/)
  assert.ok(s.isGroupLine('group list') && s.isGroupLine('  GROUP new x') && !s.isGroupLine('groups') && !s.isGroupLine('open https://group.com'))
})

test('runner splits lines into agent-browser runs and its own steps', () => {
  assert.deepStrictEqual(run.segments(['open https://a', 'tab new https://b', 'group new "R" blue', 'tab list', 'read', '']), [
    { kind: 'batch', lines: ['open https://a', 'tab new https://b'] },
    { kind: 'group', line: 'group new "R" blue' },
    { kind: 'tabs' },
    { kind: 'batch', lines: ['read'] }
  ])
})

function fakeDeps (over = {}) {
  const calls = { ab: [], ext: [], out: [], err: [] }
  const tabs = [
    { tabId: 't1', targetId: 'T-1', active: false },
    { tabId: 't2', targetId: 'T-2', active: true }
  ]
  return {
    calls,
    deps: {
      ab: async (plan, args) => { calls.ab.push(args); return { code: 0, out: '', err: '' } },
      tabList: async () => tabs,
      cdpUrl: async () => 'ws://127.0.0.1:9222/devtools/browser/x',
      callExtension: async (url, id, token, op) => { calls.ext.push({ url, id, token, op }); return { ok: true, groups: [{ name: op.name || 'R', color: 'blue', collapsed: false, targets: op.targets || ['T-2'] }] } },
      out: (l) => calls.out.push(l),
      err: (l) => calls.err.push(l),
      ...over
    }
  }
}

const PLAN = { id: 'bs0123456789ab', session_name: 'iris-bs0123456789ab', extension_dir: '/x/ext', extension_id: s.EXTENSION_ID, token: 'f'.repeat(64), bail: true }

test('a group step with no tab ids groups the active tab, with the session\'s own token', async () => {
  const { calls, deps } = fakeDeps()
  const code = await run.runSteps({ ...PLAN, lines: ['group new "Research" blue'] }, deps)
  assert.strictEqual(code, 0)
  assert.deepStrictEqual(calls.ext[0].op, { verb: 'new', name: 'Research', color: 'blue', targets: ['T-2'] })
  assert.strictEqual(calls.ext[0].token, PLAN.token)
  assert.strictEqual(calls.ext[0].id, s.EXTENSION_ID)
  const groups = JSON.parse(JSON.parse(calls.out.at(-1)))
  assert.deepStrictEqual(groups, { iris_hb_groups: 1, groups: [{ name: 'Research', color: 'blue', collapsed: false, tabs: ['t2'] }] })
})

test('a group step naming a tab that is not open stops the run (bail)', async () => {
  const { calls, deps } = fakeDeps()
  const code = await run.runSteps({ ...PLAN, lines: ['group add "R" t9', 'read'] }, deps)
  assert.strictEqual(code, 1)
  assert.match(calls.err[0], /no open tab t9/)
  assert.strictEqual(calls.ab.length, 0, 'nothing after the failed step ran')
})

test('every agent-browser call a session makes goes through its own flags', async () => {
  const seen = []
  const fakeSpawnAb = async (plan, args) => { seen.push(s.sessionFlags(plan).concat(args)); return { code: 0, out: '', err: '' } }
  const { deps } = fakeDeps({ ab: fakeSpawnAb })
  await run.runSteps({ ...PLAN, lines: ['open https://a', 'tab list'] }, deps)
  assert.ok(seen.length >= 2)
  for (const argv of seen) assert.deepStrictEqual(argv.slice(0, 2), ['--session', PLAN.session_name])
})

// ── The extension ────────────────────────────────────────────────────────────────────────

test('the extension refuses a call without this session\'s token', async () => {
  const token = 'a1'.repeat(32)
  let ran = 0
  const call = groupsCore.entry(token, { run: async () => { ran++; return { groups: [] } } })
  assert.deepStrictEqual(await call('b2'.repeat(32), { verb: 'list' }), { ok: false, error: 'refused: wrong or missing session token' })
  assert.strictEqual((await call(undefined, { verb: 'list' })).ok, false)
  assert.strictEqual((await call('', { verb: 'list' })).ok, false)
  assert.strictEqual((await call(token.slice(0, 63), { verb: 'list' })).ok, false)
  assert.strictEqual(ran, 0)
  assert.deepStrictEqual(await call(token, { verb: 'list' }), { ok: true, groups: [] })
  // A session whose token.js never got written (empty) refuses everything, even an empty token.
  assert.strictEqual((await groupsCore.entry('', { run: async () => ({}) })('', { verb: 'list' })).ok, false)
})

function fakeChrome () {
  const tabs = [{ id: 11, groupId: -1 }, { id: 12, groupId: -1 }, { id: 13, groupId: -1 }]
  const groups = []
  return {
    tabs,
    groups,
    debugger: { getTargets: async () => [{ id: 'T-1', tabId: 11, type: 'page' }, { id: 'T-2', tabId: 12, type: 'page' }, { id: 'T-3', tabId: 13, type: 'page' }, { id: 'W', type: 'worker' }] },
    tabGroups: {
      query: async () => groups.map(g => ({ ...g })),
      update: async (id, p) => { Object.assign(groups.find(g => g.id === id), p) }
    }
  }
}

function chromeApi () {
  const c = fakeChrome()
  const api = {
    debugger: c.debugger,
    tabGroups: c.tabGroups,
    tabs: {
      group: async ({ tabIds, groupId }) => {
        let g = groupId != null ? c.groups.find(x => x.id === groupId) : null
        if (!g) { g = { id: 100 + c.groups.length, title: '', color: 'grey', collapsed: false }; c.groups.push(g) }
        for (const id of tabIds) c.tabs.find(t => t.id === id).groupId = g.id
        return g.id
      },
      query: async ({ groupId }) => c.tabs.filter(t => t.groupId === groupId),
      remove: async (ids) => { for (const id of ids) c.tabs.splice(c.tabs.findIndex(t => t.id === id), 1) }
    }
  }
  return { api, c }
}

test('the extension: new (named, colored) → add → collapse → list → close', async () => {
  const { api, c } = chromeApi()
  const g = groupsCore.core(api)
  let r = await g.run({ verb: 'new', name: 'Research — x', color: 'blue', targets: ['T-1', 'T-2'] })
  assert.deepStrictEqual(r.groups, [{ name: 'Research — x', color: 'blue', collapsed: false, targets: ['T-1', 'T-2'] }])
  await assert.rejects(g.run({ verb: 'new', name: 'Research — x', targets: ['T-3'] }), /already a group/)
  await assert.rejects(g.run({ verb: 'new', name: 'Y', color: 'teal', targets: ['T-3'] }), /not a group color/)
  await assert.rejects(g.run({ verb: 'add', name: 'Nope', targets: ['T-3'] }), /no group named "Nope"/)
  await assert.rejects(g.run({ verb: 'add', name: 'Research — x', targets: ['T-9'] }), /no open tab T-9/)
  r = await g.run({ verb: 'add', name: 'Research — x', targets: ['T-3'] })
  assert.deepStrictEqual(r.groups[0].targets, ['T-1', 'T-2', 'T-3'])
  r = await g.run({ verb: 'collapse', name: 'Research — x' })
  assert.strictEqual(r.groups[0].collapsed, true)
  r = await g.run({ verb: 'close', name: 'Research — x' })
  assert.strictEqual(c.tabs.length, 0, 'closing a group closes its tabs')
})

// ── The channel ──────────────────────────────────────────────────────────────────────────

test('the channel is loopback only', () => {
  assert.ok(cdp.loopbackOnly('ws://127.0.0.1:9222/devtools/browser/abc'))
  assert.ok(cdp.loopbackOnly('ws://localhost:1/devtools/browser/abc'))
  assert.ok(cdp.loopbackOnly('ws://[::1]:9222/devtools/browser/abc'))
  for (const bad of ['ws://10.0.0.2:9222/devtools/browser/a', 'wss://connect.browserbase.com/x', 'ws://127.0.0.1.evil.com/x', 'ws://localhost.evil.com:1/x', 'http://127.0.0.1/', '', null]) {
    assert.ok(!cdp.loopbackOnly(bad), String(bad))
  }
})

test('only OUR extension\'s worker is called — not another extension that looks like it', () => {
  const id = s.EXTENSION_ID
  const targets = [
    { type: 'service_worker', url: 'chrome-extension://nkeimhogjdpnpccoofpliimaahmaaome/thunk.js', targetId: 'A' },
    { type: 'service_worker', url: 'chrome-extension://zzzz/iris-sw.js', targetId: 'B' },
    { type: 'page', url: `chrome-extension://${id}/iris-sw.js`, targetId: 'C' },
    { type: 'service_worker', url: `chrome-extension://${id}/iris-sw.js`, targetId: 'D' }
  ]
  assert.strictEqual(cdp.findWorker(targets, id).targetId, 'D')
  assert.strictEqual(cdp.findWorker(targets.slice(0, 3), id), null)
})

class FakeWS {
  constructor (url) {
    FakeWS.last = this
    this.url = url
    this.sent = []
    setImmediate(() => this.onopen && this.onopen())
  }

  send (raw) {
    const m = JSON.parse(raw)
    this.sent.push(m)
    const reply = (result) => setImmediate(() => this.onmessage({ data: JSON.stringify({ id: m.id, result }) }))
    if (m.method === 'Target.getTargets') reply({ targetInfos: FakeWS.targets })
    else if (m.method === 'Target.attachToTarget') reply({ sessionId: 'S1' })
    else if (m.method === 'Runtime.evaluate') reply({ result: { value: { ok: true, groups: [] } } })
    else reply({})
  }

  close () {}
}

test('callExtension evaluates in our worker with the token, and refuses a remote browser before connecting', async () => {
  FakeWS.targets = [{ type: 'service_worker', url: cdp.swUrl(s.EXTENSION_ID), targetId: 'D' }]
  const r = await cdp.callExtension('ws://127.0.0.1:9/devtools/browser/x', s.EXTENSION_ID, 'f'.repeat(64), { verb: 'list' }, { WebSocketImpl: FakeWS })
  assert.deepStrictEqual(r, { ok: true, groups: [] })
  const ev = FakeWS.last.sent.find(m => m.method === 'Runtime.evaluate')
  assert.strictEqual(ev.sessionId, 'S1')
  assert.strictEqual(ev.params.expression, `self.irisGroups(${JSON.stringify('f'.repeat(64))}, {"verb":"list"})`)
  FakeWS.last = null
  await assert.rejects(cdp.callExtension('ws://10.1.2.3:9/devtools/browser/x', s.EXTENSION_ID, 't', { verb: 'list' }, { WebSocketImpl: FakeWS }), /not on this machine/)
  assert.strictEqual(FakeWS.last, null, 'never connected')
})

test('callExtension waits for a stopped worker, then says plainly that the helper is missing', async () => {
  FakeWS.targets = []
  let t = 0
  await assert.rejects(
    cdp.callExtension('ws://127.0.0.1:9/devtools/browser/x', s.EXTENSION_ID, 't', { verb: 'list' }, { WebSocketImpl: FakeWS, waitMs: 3000, now: () => t, sleep: async (ms) => { t += ms } }),
    /helper is not running/
  )
  assert.ok(FakeWS.last.sent.filter(m => m.method === 'Target.getTargets').length >= 3, 'it polled')
})

// ── Saved sign-in names (B10) ────────────────────────────────────────────────────────────

test('saved sign-ins are reported by NAME only, aliases folded, junk dropped, bounded', () => {
  const files = ['twitter.json', 'x.json', 'linkedin.json', 'heb.com.json', 'notes.txt', '..json', 'a b.json', 'WhatsApp.json', 'ig.json']
  assert.deepStrictEqual(extras.savedSiteNames({ home: '/h', readdir: () => files }), ['heb.com', 'instagram', 'linkedin', 'whatsapp', 'x'])
  const many = Array.from({ length: 80 }, (_, i) => `site${String(i).padStart(2, '0')}.com.json`)
  assert.strictEqual(extras.savedSiteNames({ home: '/h', readdir: () => many }).length, extras.MAX_SITE_NAMES)
  assert.deepStrictEqual(extras.savedSiteNames({ home: '/h', readdir: () => { throw new Error('ENOENT') } }), [])
})

test('collectData reports the session id, never its token', async () => {
  const d = await extras.collectData({ config: { hive_browser: { mode: 'session' } } }, { workspaceDir: '/w', browserSession: { id: 'bs0123456789ab', op: 'start', idle_min: 15, token: 'zzz' } })
  assert.deepStrictEqual(d.browser_session, { id: 'bs0123456789ab', op: 'start', idle_min: 15 })
  assert.ok(!JSON.stringify(d).includes('zzz'))
})

test('the executor runs session jobs through the runner and refuses group steps outside a session', () => {
  const executor = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'task-executor.js'), 'utf8')
  const agentCase = executor.slice(executor.indexOf("case 'browser_agent':"), executor.indexOf("case 'artisan':", executor.indexOf("case 'browser_agent':")))
  assert.ok(agentCase.includes('browserSessions.prepare(task, batch'), 'session jobs go through prepare()')
  assert.ok(agentCase.includes('args = [browserSessions.RUNNER, planFile]'))
  assert.ok(agentCase.includes('commands.some(browserSessions.isGroupLine)'), 'group steps outside a session are refused')
})
