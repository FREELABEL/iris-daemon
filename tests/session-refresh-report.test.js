'use strict'

// #195015 — a live Windows machine sat online for 55 days while Hive showed its session list from
// the day it stopped reporting: every refresh failed (the daemon asked `localhost`, the bridge
// listens on 127.0.0.1) and the heartbeat silently omitted the list. These drive the REAL
// _refreshSessionCache against a bridge that listens on 127.0.0.1 only, and check what the
// heartbeat would carry — the sessions, each labelled by tool — and, when it cannot report, why.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

// Before anything loads lib/bridge-auth, which reads (and would seed) its token file at load.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-'))
const TOKEN = 'a'.repeat(64)
fs.writeFileSync(path.join(tmp, 'bridge-token'), TOKEN, { mode: 0o600 })
process.env.BRIDGE_TOKEN_PATH = path.join(tmp, 'bridge-token')
process.env.CLAUDE_CONFIG_DIR = tmp // no live Claude Code records from the machine running the test

const { Daemon } = require('../daemon/index')
const { sessionReportFields, bridgeTarget, unreportedReason } = require('../daemon/session-status')

const now = new Date().toISOString()
const ROUTES = {
  'claude-code': { sessions: [{ session_id: 'cc1', provider: 'claude_code', tool: 'claude_code', tool_version: '2.1.334', name: 'Fix checkout', project_path: '/w/shop', updated_at: now }] },
  opencode: {
    sessions: [
      { session_id: 'ses_iris', provider: 'opencode', tool: 'iris', tool_version: '1.18.23-iris.3.2037', name: 'Pricing', updated_at: now, server: 'http://127.0.0.1:49244' },
      { session_id: 'ses_oc', provider: 'opencode', tool: 'opencode', tool_version: '1.3.4', name: 'Stock', updated_at: now }
    ],
    engines: [{ url: 'http://127.0.0.1:49244', tool: 'iris' }]
  },
  grok: { sessions: [{ session_id: 'g1', provider: 'grok', name: 'Grok work', updated_at: now }] }
}

function bridge () {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, key: req.headers['x-bridge-key'] })
    const slug = (req.url.match(/^\/api\/sessions\/([a-z-]+)/) || [])[1]
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(ROUTES[slug] || { sessions: [] }))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })))
}

const ctx = () => ({ _cachedSessions: [], _refreshWorkFiles () {} })

test('a refresh against a 127.0.0.1-only bridge reports every tool\'s sessions on the heartbeat', async () => {
  const b = await bridge()
  process.env.BRIDGE_PORT = String(b.port)
  delete process.env.A2A_PORT
  try {
    const d = ctx()
    await Daemon.prototype._refreshSessionCache.call(d)
    assert.strictEqual(d._sessionsReportable, true)
    assert.ok(b.seen.length > 0 && b.seen.every((s) => s.key === TOKEN), 'every provider is asked with the bridge key')

    const beat = sessionReportFields({ reportable: d._sessionsReportable, sessions: d._cachedSessions, truncated: d._cachedSessionsTruncated, unreachable: d._cachedSessionsUnreachable, reason: d._sessionsUnreportedReason })
    assert.ok(Array.isArray(beat.active_sessions), 'the heartbeat carries the list')
    assert.strictEqual(beat.sessions_unreported, undefined)
    const tools = Object.fromEntries(beat.active_sessions.filter((s) => !s.session_id.startsWith('proc-')).map((s) => [s.session_id, s.tool_name]))
    assert.deepStrictEqual(tools, { cc1: 'Claude Code', ses_iris: 'IRIS', ses_oc: 'OpenCode', g1: 'Grok Build' })
    const iris = beat.active_sessions.find((s) => s.session_id === 'ses_iris')
    assert.strictEqual(iris.provider, 'opencode') // still the transport messages travel by
    assert.deepStrictEqual(iris.open, { kind: 'engine', url: 'http://127.0.0.1:49244' })
    assert.ok(beat.active_sessions.every((s) => !('server' in s) && !('created_at' in s)))
  } finally {
    b.server.close()
  }
})

test('a refresh that reaches nothing omits the list and says why', async () => {
  const b = await bridge()
  const port = b.port
  await new Promise((r) => b.server.close(r)) // nothing listens there now
  process.env.BRIDGE_PORT = String(port)
  const d = ctx()
  await Daemon.prototype._refreshSessionCache.call(d)
  assert.strictEqual(d._sessionsReportable, false)
  const beat = sessionReportFields({ reportable: d._sessionsReportable, sessions: [], reason: d._sessionsUnreportedReason })
  assert.strictEqual(beat.active_sessions, undefined, 'absent still means "no update"')
  assert.match(beat.sessions_unreported.reason, new RegExp(`127\\.0\\.0\\.1:${port}.*ECONNREFUSED`))
  assert.ok(!Number.isNaN(Date.parse(beat.sessions_unreported.at)))
})

test('the bridge is asked where it listens: 127.0.0.1 and BRIDGE_PORT, never `localhost`', () => {
  assert.deepStrictEqual(bridgeTarget({}), { host: '127.0.0.1', port: 3200 })
  assert.deepStrictEqual(bridgeTarget({ BRIDGE_PORT: '4310', A2A_PORT: '3999' }), { host: '127.0.0.1', port: 4310 })
  assert.deepStrictEqual(bridgeTarget({ A2A_PORT: '3999' }), { host: '127.0.0.1', port: 3999 })
  assert.deepStrictEqual(bridgeTarget({ BRIDGE_BIND_HOST: '0.0.0.0' }).host, '127.0.0.1')
  assert.deepStrictEqual(bridgeTarget({ BRIDGE_BIND_HOST: 'localhost' }).host, '127.0.0.1')
  assert.deepStrictEqual(bridgeTarget({ BRIDGE_BIND_HOST: '100.64.0.7' }).host, '100.64.0.7')
})

test('the reason names the bridge and the distinct failures, once each', () => {
  const r = unreportedReason([{ why: 'ECONNREFUSED' }, { why: 'ECONNREFUSED' }, { why: 'HTTP 401' }], { host: '127.0.0.1', port: 3200 })
  assert.strictEqual(r, 'could not ask the local bridge at 127.0.0.1:3200 for any provider (ECONNREFUSED; HTTP 401)')
  assert.strictEqual(unreportedReason([], { host: '127.0.0.1', port: 3200 }), null)
})

test('the bridge sets HOME from the OS when Windows has none', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8')
  assert.match(src, /if \(!process\.env\.HOME\) process\.env\.HOME = require\('os'\)\.homedir\(\)/)
  // …before any route reads it.
  assert.ok(src.indexOf("process.env.HOME = require('os').homedir()") < src.indexOf("app.get('/api/sessions/claude-code'"))
})
