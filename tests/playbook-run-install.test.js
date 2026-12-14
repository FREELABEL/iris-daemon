'use strict'
/**
 * #196683 — a playbook its owner published, sent here by Hive, runs even if nobody installed it
 * on this machine by hand. A local copy is never overwritten. Run against a fake `iris` so the
 * real behaviour (show → install → run) is exercised, not just the argv.
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { playbookRunCommand } = require('../daemon/task-executor')

function fakeIris (installed) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-iris-'))
  const log = path.join(dir, 'calls.log')
  const bin = path.join(dir, 'iris')
  fs.writeFileSync(bin, `#!/bin/sh
echo "$*" >> "${log}"
case "$1 $2" in
  "playbook show") ${installed ? 'exit 0' : 'exit 1'} ;;
  "playbook install") echo "installed $3"; exit 0 ;;
  "playbook run") echo '{"ok":true,"name":"'"$3"'"}'; exit 0 ;;
esac
exit 2
`)
  fs.chmodSync(bin, 0o755)
  return { bin, calls: () => fs.readFileSync(log, 'utf8').trim().split('\n') }
}

function run (cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

test('a playbook missing here is installed from the published copy, then run with its args', { skip: process.platform === 'win32' }, () => {
  const f = fakeIris(false)
  const { cmd, args } = playbookRunCommand(f.bin, 'gmail-collect', ['--days=1'], 'linux')
  const out = run(cmd, args)
  assert.deepStrictEqual(JSON.parse(out), { ok: true, name: 'gmail-collect' }, 'stdout is only the run\'s JSON')
  assert.deepStrictEqual(f.calls(), [
    'playbook show gmail-collect',
    'playbook install gmail-collect --global --no-sync',
    'playbook run gmail-collect --days=1 --yes --json',
  ])
})

test('a playbook already here is run as it is, never reinstalled or overwritten', { skip: process.platform === 'win32' }, () => {
  const f = fakeIris(true)
  const { cmd, args } = playbookRunCommand(f.bin, 'comms-sweep', [], 'darwin')
  run(cmd, args)
  assert.deepStrictEqual(f.calls(), ['playbook show comms-sweep', 'playbook run comms-sweep --yes --json'])
  assert.ok(!args.join(' ').includes('--force'))
})

test('a name with shell characters stays one argument', { skip: process.platform === 'win32' }, () => {
  const f = fakeIris(true)
  const { cmd, args } = playbookRunCommand(f.bin, 'x; touch /tmp/pwned-196683', [], 'linux')
  run(cmd, args)
  assert.strictEqual(f.calls()[1], 'playbook run x; touch /tmp/pwned-196683 --yes --json')
  assert.ok(!fs.existsSync('/tmp/pwned-196683'))
})

test('on Windows it runs the playbook directly, as before', () => {
  assert.deepStrictEqual(playbookRunCommand('iris.exe', 'p', ['--a=1'], 'win32'), { cmd: 'iris.exe', args: ['playbook', 'run', 'p', '--a=1', '--yes', '--json'] })
})

/* #196683 — Windows: the same install-if-missing, in JS (qb-host-vanguard failed without it). */
const { ensurePlaybookInstalled } = require('../daemon/task-executor')

function fakeRun (installed, installOk = true) {
  const calls = []
  return { calls, run: async (bin, args) => { calls.push(args.join(' ')); if (args[1] === 'show') return { code: installed ? 0 : 1 }; return installOk ? { code: 0 } : { code: 1, stderr: 'boom\nnetwork down' } } }
}

test('windows: a missing playbook is installed before the run', async () => {
  const f = fakeRun(false)
  assert.strictEqual(await ensurePlaybookInstalled('iris.exe', 'gmail-collect', { run: f.run }), 'installed')
  assert.deepStrictEqual(f.calls, ['playbook show gmail-collect', 'playbook install gmail-collect --global --no-sync'])
})

test('windows: a playbook already here is left alone', async () => {
  const f = fakeRun(true)
  assert.strictEqual(await ensurePlaybookInstalled('iris.exe', 'p', { run: f.run }), 'present')
  assert.deepStrictEqual(f.calls, ['playbook show p'])
})

test('windows: a failed install is reported, never thrown', async () => {
  const f = fakeRun(false, false)
  assert.strictEqual(await ensurePlaybookInstalled('iris.exe', 'p', { run: f.run }), 'install-failed: network down')
})
