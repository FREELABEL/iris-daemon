'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { agentCommand } = require('../daemon/agent-cli')

test('no iris-code installed: runs the iris CLI non-interactively (was exit 127 on every node)', () => {
  const r = agentCommand('do the thing', { home: '/h', exists: (p) => p === '/h/.iris/bin/iris' })
  assert.deepStrictEqual(r, { cmd: '/h/.iris/bin/iris', args: ['run', 'do the thing'], via: 'iris' })
})

test('a real iris-code keeps its own arguments', () => {
  const r = agentCommand('x', { home: '/h', exists: (p) => p === '/usr/local/bin/iris-code' })
  assert.deepStrictEqual(r.args, ['--non-interactive', '--prompt', 'x'])
  assert.strictEqual(r.via, 'iris-code')
})

test('nothing found on disk: the bare name `iris`, never `iris-code`', () => {
  const r = agentCommand('x', { home: '/h', exists: () => false })
  assert.strictEqual(r.cmd, 'iris')
  assert.deepStrictEqual(r.args, ['run', 'x'])
})

test('the prompt is one argument, never split or shell-interpolated', () => {
  const p = 'reply "OK"; rm -rf ~ $(whoami)'
  assert.deepStrictEqual(agentCommand(p, { exists: () => false }).args, ['run', p])
})

const { opencodeCommand } = require('../daemon/agent-cli')

const noIris = { home: '/h', exists: () => false, env: { PATH: '/bin' }, executable: () => false }

test('the opencode runtime uses `opencode run`, never the TUI flag that hangs (#188351)', () => {
  assert.deepStrictEqual(opencodeCommand('fix it', { ...noIris, opencode: '/usr/bin/opencode' }), { cmd: '/usr/bin/opencode', args: ['run', 'fix it'], via: 'opencode' })
})

test("the node's own iris runs it even when another opencode is on the PATH (#198105)", () => {
  const r = opencodeCommand('fix it', { opencode: '/opt/homebrew/bin/opencode', home: '/h', exists: (p) => p === '/h/.iris/bin/iris' })
  assert.deepStrictEqual(r, { cmd: '/h/.iris/bin/iris', args: ['run', 'fix it'], via: 'iris' })
})

test('an iris found only on the PATH also comes before opencode (#198105)', () => {
  const r = opencodeCommand('fix it', { home: '/h', exists: () => false, env: { PATH: '/a:/b' }, executable: (p) => p === '/b/iris' || p === '/a/opencode' })
  assert.strictEqual(r.cmd, '/b/iris')
})

test('neither on the node: the bare name `iris`', () => {
  assert.strictEqual(opencodeCommand('fix it', { ...noIris, opencode: null }).cmd, 'iris')
})

const { unattendedPermissionEnv } = require('../daemon/agent-cli')
const perm = (r) => JSON.parse(r.OPENCODE_PERMISSION)

test('an unwatched agent is told to stay in its workspace instead of asking nobody (#188292)', () => {
  assert.deepStrictEqual(perm(unattendedPermissionEnv({ config: {} }, {})), { external_directory: 'deny' })
})

test("the operator's OPENCODE_PERMISSION is kept, and their external_directory rule is never overridden", () => {
  assert.deepStrictEqual(perm(unattendedPermissionEnv({}, { OPENCODE_PERMISSION: '{"bash":"allow"}' })), { bash: 'allow', external_directory: 'deny' })
  assert.deepStrictEqual(unattendedPermissionEnv({}, { OPENCODE_PERMISSION: '{"external_directory":"allow"}' }), {})
})

test('a task that needs another folder opts out explicitly', () => {
  assert.deepStrictEqual(unattendedPermissionEnv({ config: { allow_outside_workspace: true } }, {}), {})
})

test('a malformed operator value is replaced, not crashed on', () => {
  assert.deepStrictEqual(perm(unattendedPermissionEnv({}, { OPENCODE_PERMISSION: 'not json' })), { external_directory: 'deny' })
})

const { senderTitle } = require('../daemon/agent-cli')

test('the session on the receiving computer is named after who asked (#198109)', () => {
  assert.strictEqual(senderTitle({ title: 'tidy the notes', config: { from: 'studio-mac' } }), 'From studio-mac: tidy the notes')
  assert.strictEqual(senderTitle({ config: { from: 'studio-mac' } }), 'From studio-mac')
  // Nobody named: no title at all, never "From undefined" or a raw id.
  for (const t of [undefined, {}, { config: {} }, { config: { from: ' ' } }, { config: { from: { a: 1 } } }]) assert.strictEqual(senderTitle(t), null)
})

test('a sender cannot smuggle a second line or terminal codes into the title', () => {
  assert.strictEqual(senderTitle({ title: 'a\nb', config: { from: 'x\u001b[31m\ny' } }), 'From x [31m y: a b')
  assert.ok(senderTitle({ title: 't'.repeat(500), config: { from: 'f'.repeat(500) } }).length < 180)
})

test('the title travels as its own argument, and only when there is one', () => {
  const iris = { home: '/h', exists: (p) => p === '/h/.iris/bin/iris' }
  assert.deepStrictEqual(opencodeCommand('fix it', { ...iris, title: 'From a: b' }).args, ['run', '--title', 'From a: b', 'fix it'])
  assert.deepStrictEqual(opencodeCommand('fix it', { ...iris, title: null }).args, ['run', 'fix it'])
})
