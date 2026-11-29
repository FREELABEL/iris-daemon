// #194722: the daemon re-installed a missing CLI with `--token <node key>` on the command line,
// so the key showed in `ps` and in the daemon log.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { cliBootstrapCommand, cliBootstrapEnv, redact, maskKey } = require('../daemon/cli-bootstrap')

const NODE_KEY = 'node_live_' + 'k'.repeat(40)

test('the install command carries no credential', () => {
  const cmd = cliBootstrapCommand()
  assert.match(cmd, /--only-code/)
  assert.doesNotMatch(cmd, /--token/)
  assert.doesNotMatch(cmd, /--user-id/)
  assert.ok(!cmd.includes(NODE_KEY))
})

test('the installer child gets no IRIS secret in its environment', () => {
  const env = cliBootstrapEnv({
    PATH: '/usr/bin',
    HOME: '/home/x',
    NODE_API_KEY: NODE_KEY,
    IRIS_API_KEY: 'sdk_secret_123456',
    IRIS_SDK_TOKEN: 'sdk_secret_123456'
  })
  assert.strictEqual(env.PATH, '/usr/bin')
  assert.strictEqual(env.NONINTERACTIVE, '1')
  for (const k of ['NODE_API_KEY', 'IRIS_API_KEY', 'IRIS_SDK_TOKEN']) {
    assert.ok(!(k in env), `${k} must not reach the installer`)
  }
  assert.ok(!JSON.stringify(env).includes(NODE_KEY))
})

test('a failure message is redacted before it is logged', () => {
  const msg = `Command failed: something ${NODE_KEY} went wrong`
  assert.strictEqual(redact(msg, [NODE_KEY]), 'Command failed: something [redacted] went wrong')
  assert.strictEqual(redact('short', ['abc']), 'short', 'short strings are not treated as secrets')
})

test('the startup banner shows the key kind and last 4 only', () => {
  const key = 'node_live_abcdefghij1234567890abcdefghij1234567890'
  assert.strictEqual(maskKey(key), 'node_live_…7890')
  assert.strictEqual(maskKey(''), '(none)')
  assert.strictEqual(maskKey('short'), '…', 'a short key shows nothing of itself')
  const src = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf-8')
  assert.doesNotMatch(src, /apiKey\.substring\(0, 20\)/)
})

test('daemon/index.js no longer builds a --token install command', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'index.js'), 'utf-8')
  const start = src.indexOf('async _bootstrapCLI')
  assert.ok(start > 0, '_bootstrapCLI exists')
  const body = src.slice(start, src.indexOf('\n  async ', start + 10))
  assert.doesNotMatch(body, /--token/)
  assert.doesNotMatch(body, /--user-id/)
  assert.match(body, /cliBootstrapEnv\(/)
})

test('the real command, run against a stub curl, never sees the key in argv or env', () => {
  // Run what the daemon runs, with `curl` replaced by a stub that records its argv and env.
  if (process.platform === 'win32') return
  const os = require('os')
  const { execSync } = require('child_process')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-bootstrap-'))
  const seen = path.join(dir, 'seen')
  fs.writeFileSync(path.join(dir, 'curl'), `#!/bin/sh\n{ echo "ARGV: $*"; env; } >> "${seen}"\necho 'echo installer-ran "$@" >> "${seen}"; env >> "${seen}"'\n`, { mode: 0o755 })
  execSync(cliBootstrapCommand(), {
    env: cliBootstrapEnv({ PATH: `${dir}:/usr/bin:/bin`, HOME: dir, NODE_API_KEY: NODE_KEY }),
    stdio: 'pipe'
  })
  const out = fs.readFileSync(seen, 'utf-8')
  assert.match(out, /installer-ran --only-code/)
  assert.ok(!out.includes(NODE_KEY), 'the node key reached curl or the installer')
})
