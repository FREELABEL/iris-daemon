'use strict'

// Every session labelled by the tool that runs it, IRIS and OpenCode never conflated (#195015).

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const {
  toolOfEngineVersion, toolOfOpencodeRow, sharedStoreOwner, readClaudeLive, annotateSessions, identifyEngines, runState
} = require('../lib/agent-sessions')
const { agentOf } = require('../lib/coding-agents')

const NOW = Date.parse('2026-12-02T12:00:00Z')
const ago = (s) => new Date(NOW - s * 1000).toISOString()

test('a version proves IRIS only when IRIS-marked; an unmarked one proves nothing (#195094)', () => {
  assert.strictEqual(toolOfEngineVersion('1.18.23-iris.3.2037'), 'iris')
  // IRIS Desktop stamps its own release into every session, the iris CLI its own: both unmarked.
  assert.strictEqual(toolOfEngineVersion('1.18.242'), null)
  assert.strictEqual(toolOfEngineVersion('1.5.87'), null)
  assert.strictEqual(toolOfEngineVersion('0.0.0-dev-202612021200'), null)
  assert.strictEqual(toolOfEngineVersion('1.2.0-irisx'), null) // a word that merely starts with "iris"
  assert.strictEqual(toolOfEngineVersion(''), null)
  assert.strictEqual(toolOfEngineVersion(undefined), null)
})

test('an opencode-collector row: marked version, IRIS-only store, server, then the shared store owner', () => {
  const home = '/Users/me'
  // Desktop's per-account home with Desktop's plain release number: IRIS (was OpenCode before #195094).
  assert.strictEqual(toolOfOpencodeRow({ version: '1.18.242', store: '/Users/me/.iris/accounts/default' }, home), 'iris')
  assert.strictEqual(toolOfOpencodeRow({ store: '/Users/me/.iris/accounts/work' }, home), 'iris')
  // The iris CLI's own data dir.
  assert.strictEqual(toolOfOpencodeRow({ store: '/Users/me/.local/share/iris' }, home), 'iris')
  assert.strictEqual(toolOfOpencodeRow({ store: '/data/x/iris' }, home, { env: { XDG_DATA_HOME: '/data/x' } }), 'iris')
  assert.strictEqual(toolOfOpencodeRow({ version: '1.14.0-iris.2', store: '/Users/me/.local/share' }, home), 'iris')
  // The shared store: whoever is installed, else no signal.
  assert.strictEqual(toolOfOpencodeRow({ version: '1.3.4', store: '/Users/me/.local/share' }, home), null)
  assert.strictEqual(toolOfOpencodeRow({ version: '1.3.4', store: '/Users/me/.local/share' }, home, { shared: 'opencode' }), 'opencode')
  assert.strictEqual(toolOfOpencodeRow({ version: '1.5.87', store: '/Users/me/.local/share' }, home, { shared: 'iris' }), 'iris')
  assert.strictEqual(toolOfOpencodeRow({ store: '/Users/me/.iris-backup' }, home), null) // a sibling, not inside
  // The server that holds it beats the machine-wide guess.
  assert.strictEqual(toolOfOpencodeRow({ server_tool: 'iris' }, home, { shared: 'opencode' }), 'iris')
  assert.strictEqual(toolOfOpencodeRow({ server_tool: 'opencode' }, home, { shared: 'iris' }), 'opencode')
  assert.strictEqual(toolOfOpencodeRow({ source: 'iris_desktop' }, home), null) // where it was read, not whose
  assert.strictEqual(toolOfOpencodeRow({}, home), null)
})

test('shared store owner: whichever of IRIS and stock OpenCode is installed, null when both or neither', () => {
  const home = '/home/u'
  const own = (paths, extra = {}) => sharedStoreOwner({ home, env: { PATH: '/usr/bin:/opt/oc/bin' }, platform: 'linux', exists: (p) => paths.includes(p), ...extra })
  assert.strictEqual(own(['/home/u/.iris/bin/iris']), 'iris')                     // the iris CLI
  assert.strictEqual(own(['/home/u/.iris/accounts']), 'iris')                     // Desktop's data homes
  assert.strictEqual(own(['/opt/oc/bin/opencode']), 'opencode')                    // opencode on PATH
  assert.strictEqual(own(['/home/u/.opencode/bin/opencode']), 'opencode')         // its installer's dir
  assert.strictEqual(own(['/home/u/.iris/bin/iris', '/opt/oc/bin/opencode']), null)
  assert.strictEqual(own([]), null)
  assert.strictEqual(own([], { procs: [{ tool: 'opencode', kind: 'session' }] }), 'opencode') // running counts
  assert.strictEqual(sharedStoreOwner({ home: '/Users/u', env: { PATH: '' }, platform: 'darwin', exists: (p) => p === '/Applications/IRIS.app' }), 'iris')
  assert.strictEqual(sharedStoreOwner({ home: 'C:\\Users\\u', env: { Path: 'C:\\oc' }, platform: 'win32', exists: (p) => /opencode\.cmd$/.test(p) }), 'opencode')
  assert.strictEqual(own([], { exists: () => { throw new Error('EACCES') } }), null) // never throws
})

test("Claude Code's live records: .json only (never the .key beside it), remote URL only when exact", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-'))
  const s = path.join(dir, 'sessions')
  fs.mkdirSync(s)
  fs.writeFileSync(path.join(s, '106.json'), JSON.stringify({ pid: 106, sessionId: 'd2f4', cwd: '/home/u', startedAt: NOW - 60e3, version: '2.1.334', kind: 'interactive', entrypoint: 'remote', status: 'busy', updatedAt: NOW - 5e3, name: 'user-77', nameSource: 'derived' }))
  fs.writeFileSync(path.join(s, '107.json'), JSON.stringify({ pid: 107, sessionId: 'e5', status: 'idle', bridgeUrl: 'https://claude.ai/code/session_01AbC', note: 'see https://claude.ai/code/session_X and more' }))
  fs.writeFileSync(path.join(s, '106.abc.key'), JSON.stringify({ peerToken: 'SECRET', sessionId: 'leak' }))
  fs.writeFileSync(path.join(s, 'broken.json'), '{')
  const live = readClaudeLive(fs, { HOME: dir, CLAUDE_CONFIG_DIR: dir })
  assert.deepStrictEqual(live.map((l) => l.session_id).sort(), ['d2f4', 'e5'])
  assert.ok(!JSON.stringify(live).includes('SECRET'))
  const a = live.find((l) => l.pid === 106)
  assert.strictEqual(a.version, '2.1.334')
  assert.strictEqual(a.name, null) // a derived name is not a name
  assert.strictEqual(a.remote_url, null)
  assert.strictEqual(live.find((l) => l.pid === 107).remote_url, 'https://claude.ai/code/session_01AbC')
})

test('run state: waiting beats working beats idle; a running session that just spoke is working', () => {
  assert.strictEqual(runState({ status: 'needs_you', activity: 'working' }, null, NOW), 'waiting')
  assert.strictEqual(runState({ activity: 'working' }, null, NOW), 'working')
  assert.strictEqual(runState({}, { status: 'busy' }, NOW), 'working')
  assert.strictEqual(runState({}, { status: 'waiting_for_input' }, NOW), 'waiting')
  assert.strictEqual(runState({ running: true, last_activity_at: ago(30) }, null, NOW), 'working')
  assert.strictEqual(runState({ running: true, last_activity_at: ago(600) }, null, NOW), 'idle')
  assert.strictEqual(runState({ running: false, last_activity_at: ago(5) }, null, NOW), 'idle')
})

test('every row gets one tool label; IRIS and OpenCode rows from one collector stay apart', () => {
  const rows = [
    { session_id: 'ses_desk', provider: 'opencode', tool: 'iris', tool_version: '1.18.23-iris.3.2037', created_at: ago(3600), updated_at: ago(20), activity: 'working', server: 'http://127.0.0.1:49244' },
    { session_id: 'ses_stock', provider: 'opencode', tool: 'opencode', tool_version: '1.3.4', updated_at: ago(7200), project_path: '/srv/app' },
    { session_id: 'ses_untagged', provider: 'opencode', version: '1.18.23-iris.1', updated_at: ago(9000) }, // from an older route
    { session_id: 'ses_on_engine', provider: 'opencode', version: '1.18.242', updated_at: ago(9500), server: 'http://127.0.0.1:4096' }, // its server says
    { session_id: 'ses_unknown', provider: 'opencode', version: '1.18.242', updated_at: ago(9600) }, // nothing says
    { session_id: 'cc1', provider: 'claude_code', updated_at: ago(10) },
    { session_id: 'g1', provider: 'grok', updated_at: ago(100) },
    { session_id: 'a1', provider: 'acp', agent: 'gemini', updated_at: ago(100) }
  ]
  const out = annotateSessions({
    rows,
    procs: [
      { pid: 9, tool: 'opencode', kind: 'session', cwd: '/srv/app', started_at: ago(8000) },
      { pid: 106, tool: 'claude_code', kind: 'session', cwd: '/home/u' },
      { pid: 77, tool: 'aider', kind: 'session', cwd: '/home/u/blog', started_at: '2026-12-02T11:00:00.000Z' }
    ],
    claudeLive: [{ pid: 106, session_id: 'cc1', status: 'busy', version: '2.1.334', remote_url: 'https://claude.ai/code/session_01Z' }],
    engines: [{ tool: 'opencode', url: 'http://127.0.0.1:4096' }],
    agentOf,
    now: NOW
  })
  const by = Object.fromEntries(out.map((r) => [r.session_id, r]))
  assert.deepStrictEqual(
    Object.fromEntries(out.map((r) => [r.session_id, r.tool_name])),
    { ses_desk: 'IRIS', ses_stock: 'OpenCode', ses_untagged: 'IRIS', ses_on_engine: 'OpenCode', ses_unknown: null, cc1: 'Claude Code', g1: 'Grok Build', a1: 'Gemini CLI', [`proc-aider-77-${Date.parse('2026-12-02T11:00:00Z') / 1000}`]: 'Aider' }
  )
  assert.deepStrictEqual(by.ses_desk.open, { kind: 'engine', url: 'http://127.0.0.1:49244' })
  assert.strictEqual(by.ses_desk.run_state, 'working')
  assert.strictEqual(by.ses_desk.started_at, ago(3600))
  // The stock opencode TUI in /srv/app holds ses_stock; the only OpenCode engine opens it.
  assert.strictEqual(by.ses_stock.running, true)
  assert.deepStrictEqual(by.ses_stock.open, { kind: 'engine', url: 'http://127.0.0.1:4096' })
  // An IRIS row is never opened in an OpenCode engine.
  assert.strictEqual(by.ses_untagged.open, null)
  assert.strictEqual(by.ses_untagged.tool_version, '1.18.23-iris.1')
  assert.strictEqual(by.cc1.run_state, 'working')
  assert.strictEqual(by.cc1.tool_version, '2.1.334')
  assert.deepStrictEqual(by.cc1.open, { kind: 'remote_control', url: 'https://claude.ai/code/session_01Z' })
  assert.strictEqual(by.g1.running, false)
  assert.strictEqual(by.g1.run_state, 'idle')
  const aider = by[`proc-aider-77-${Date.parse('2026-12-02T11:00:00Z') / 1000}`]
  assert.strictEqual(aider.name, 'Aider in blog')
  assert.strictEqual(aider.running, true)
  // Nothing internal leaks into the report.
  assert.ok(out.every((r) => !('_live' in r)))
})

test('a live Claude Code session no collector listed is added; a dead record is not', () => {
  const out = annotateSessions({
    rows: [],
    procs: [{ pid: 300, tool: 'claude_code', kind: 'session', remote: true, sdk_url: 'wss://x.invalid/v1/sessions/ws/session_01Q' }],
    claudeLive: [
      { pid: 300, session_id: 'new1', cwd: '/w', started_at: ago(30), updated_at: ago(2), status: 'idle', version: '2.1.334' },
      { pid: 301, session_id: 'gone', cwd: '/w', updated_at: ago(2) }
    ],
    agentOf,
    now: NOW
  })
  assert.deepStrictEqual(out.map((r) => r.session_id), ['new1'])
  assert.deepStrictEqual(out[0].open, { kind: 'remote_control', url: 'https://claude.ai/code/session_01Q' })
  assert.strictEqual(out[0].run_state, 'idle')
})

test('process list unreadable: running is null (unknown), and no process rows are invented', () => {
  const out = annotateSessions({ rows: [{ session_id: 'g', provider: 'grok', updated_at: ago(5) }], procs: null, agentOf, now: NOW })
  assert.strictEqual(out[0].running, null)
  assert.strictEqual(out.length, 1)
})

test('Windows (no cwd): a running collected tool is not listed twice', () => {
  const out = annotateSessions({
    rows: [{ session_id: 'g', provider: 'grok', updated_at: ago(5) }],
    procs: [{ pid: 1, tool: 'grok', kind: 'session', cwd: null }, { pid: 2, tool: 'aider', kind: 'session', cwd: null, started_at: ago(10) }],
    agentOf,
    now: NOW
  })
  assert.deepStrictEqual(out.map((r) => r.tool), ['grok', 'aider'])
})

test('engines: a published IRIS record, an engine process, then the server\'s own version', () => {
  const engines = identifyEngines({
    published: [{ base: 'http://127.0.0.1:49244' }],
    procs: [{ tool: 'opencode', kind: 'engine', port: 4096 }, { tool: 'iris', kind: 'engine', port: 49244 }, { tool: 'claude_code', kind: 'session' }],
    health: new Map([['http://127.0.0.1:4096', '1.18.23-iris.1'], ['http://127.0.0.1:5000', '1.18.23-iris.2'], ['http://127.0.0.1:5001', '1.3.4']])
  })
  assert.deepStrictEqual(engines, [
    { url: 'http://127.0.0.1:49244', tool: 'iris' },
    { url: 'http://127.0.0.1:4096', tool: 'opencode' }, // the process said opencode; the health is not asked again
    { url: 'http://127.0.0.1:5000', tool: 'iris' }
    // 5001's unmarked version identifies nothing: IRIS Desktop's engine reports one too (#195094).
  ])
})

test('the reported row stays small: no transcript, prompt or digest is added', () => {
  const [r] = annotateSessions({ rows: [{ session_id: 'x', provider: 'grok', updated_at: ago(5) }], procs: [], agentOf, now: NOW })
  assert.deepStrictEqual(Object.keys(r).sort(), ['last_activity_at', 'open', 'provider', 'run_state', 'running', 'session_id', 'started_at', 'tool', 'tool_name', 'tool_version', 'updated_at'])
})
