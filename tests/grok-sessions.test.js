'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { grokSessionFromSummary, listGrokSessions } = require('../lib/grok-sessions')
const { grokDigest } = require('../lib/session-digest')

// Shapes follow struct Summary and SessionUpdateEnvelope in xai-org/grok-build (read 2026-12-01).
const ID = '0199c3f2-6b1a-7c42-9d1e-1a2b3c4d5e6f'
const summary = (extra = {}) => ({
  info: { id: ID, cwd: '/home/u/shop/api' },
  session_summary: 'Add Stripe checkout',
  created_at: '2026-12-01T09:00:00.123456789Z',
  updated_at: '2026-12-01T10:00:00Z',
  last_active_at: '2026-12-01T09:40:00Z',
  num_messages: 8,
  num_chat_messages: 4,
  current_model_id: 'grok-build',
  head_branch: 'feat/checkout',
  ...extra
})
const update = (sessionUpdate, text) => JSON.stringify({ timestamp: 1, method: 'session/update', params: { sessionId: ID, update: { sessionUpdate, content: { type: 'text', text } } } })

test('a summary becomes a session; activity is when it last spoke, not when metadata moved', () => {
  assert.deepStrictEqual(grokSessionFromSummary(summary(), 'x'), {
    session_id: ID,
    name: 'Add Stripe checkout',
    project_path: '/home/u/shop/api',
    git_branch: 'feat/checkout',
    model: 'grok-build',
    created_at: '2026-12-01T09:00:00.123456789Z',
    updated_at: '2026-12-01T09:40:00Z',
    message_count: 4,
    provider: 'grok'
  })
})

test('generated title wins; older sessions without last_active_at use updated_at', () => {
  const s = grokSessionFromSummary(summary({ generated_title: 'Checkout flow', last_active_at: undefined }), 'x')
  assert.strictEqual(s.name, 'Checkout flow')
  assert.strictEqual(s.updated_at, '2026-12-01T10:00:00Z')
})

test('subagents, hidden sessions and empty openings are not listed; junk never throws', () => {
  assert.strictEqual(grokSessionFromSummary(summary({ session_kind: 'subagent_fork' }), 'x'), null)
  assert.strictEqual(grokSessionFromSummary(summary({ hidden: true }), 'x'), null)
  assert.strictEqual(grokSessionFromSummary(summary({ num_messages: 0, session_summary: '' }), 'x'), null)
  assert.ok(grokSessionFromSummary(summary({ session_kind: 'subagent', hidden: false }), 'x'))
  assert.strictEqual(grokSessionFromSummary({}, 'x'), null)
  assert.strictEqual(grokSessionFromSummary(null, 'x'), null)
})

test('lists newest first across projects, honours GROK_HOME and the limit, skips broken files', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grokhome-'))
  const put = (group, id, body, log) => {
    const dir = path.join(home, 'sessions', group, id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'summary.json'), body)
    if (log) fs.writeFileSync(path.join(dir, 'updates.jsonl'), log)
  }
  const now = new Date().toISOString()
  put('%2Fa', 'old', JSON.stringify(summary({ info: { id: 'old', cwd: '/a' }, last_active_at: '2026-01-01T00:00:00Z' })))
  put('%2Fb', 'new', JSON.stringify(summary({ info: { id: 'new', cwd: '/b' }, last_active_at: now })), update('user_message_chunk', 'Ship it') + '\n')
  put('%2Fb', 'broken', '{not json')
  const all = listGrokSessions(fs, { GROK_HOME: home }, 25)
  assert.deepStrictEqual(all.map((s) => s.session_id), ['new', 'old'])
  assert.strictEqual(all[0].digest.first_ask, 'Ship it')
  assert.strictEqual(all[1].digest, null)
  assert.strictEqual(listGrokSessions(fs, { GROK_HOME: home }, 1).length, 1)
  assert.deepStrictEqual(listGrokSessions(fs, { HOME: path.join(home, 'nobody') }), [])
})

test('the digest joins chunks into messages', () => {
  const head = [update('user_message_chunk', 'Add '), update('user_message_chunk', 'checkout'), update('agent_thought_chunk', 'hmm'), update('agent_message_chunk', 'Do'), update('agent_message_chunk', 'ne.')].join('\n')
  const tail = [update('user_message_chunk', 'Now test it'), update('agent_message_chunk', 'All pass.'), '{"cut'].join('\n')
  assert.deepStrictEqual(grokDigest(head, tail), { first_ask: 'Add checkout', last_ask: 'Now test it', last_reply: 'All pass.' })
})
