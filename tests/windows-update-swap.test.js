'use strict'

// THE WINDOWS UPDATE, FOR REAL (#196152 step 8). Runs only on a Windows CI runner, with a real
// iris.exe (IRIS_CLI_BIN). Everything else in tests/auto-update.test.js fakes the CLI; this file
// fakes nothing on the Windows side:
//
//   - a real scheduled task named "IRIS Hive Node", whose action is the same iris-daemon.cmd the
//     installer writes (install.ps1: `start /b node daemon.js > bridge\daemon.log`), pointed at a
//     temp bridge in a folder WITH A SPACE in its path (#132);
//   - a dummy daemon that answers /health with the commit in its install manifest;
//   - the released CLI's own `iris daemon update --finish`: it kills the daemon's node.exe, renames
//     bridge → bridge.prev and bridge.next → bridge, starts the scheduled task, waits for /health
//     to report the new commit — and on failure stops it again, swaps back, restarts and verifies.
//
// What it proves is the part nobody had run: the stop / swap / start / verify / roll back sequence
// on a real Windows file system, where a running process's directory cannot be renamed. It also
// checks the daemon's own question — "is there a scheduled task to restart me with?" — against real
// schtasks.exe, before and after the task exists.
//
// It does NOT exercise the download/verify half (phase 1, network): that is the same code on every
// OS and is covered by the CLI's own tests.

const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const net = require('net')
const { spawnSync } = require('child_process')
const vm = require('../lib/version-manifest')
const au = require('../lib/auto-update')

const CLI = process.env.IRIS_CLI_BIN
const RUN = process.platform === 'win32' && !!CLI && fs.existsSync(CLI)
const TASK = 'IRIS Hive Node'
const A = 'a1'.repeat(20)
const B = 'b2'.repeat(20)
const C = 'c3'.repeat(20)

function ps (script) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', timeout: 120000 })
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`.trim() }
}

// The daemon: reads its own manifest and answers /health with that commit. A tree carrying a
// `crash` file exits at once — a new version that never comes up.
const DAEMON_JS = `
const fs = require('fs'), path = require('path'), http = require('http')
if (fs.existsSync(path.join(__dirname, 'crash'))) process.exit(1)
const m = JSON.parse(fs.readFileSync(path.join(__dirname, '.iris-daemon-version.json'), 'utf8'))
const port = Number(fs.readFileSync(path.join(__dirname, '..', 'port.txt'), 'utf8'))
http.createServer((q, s) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify({ status: 'ok', daemon_commit: m.commit })) }).listen(port, '127.0.0.1')
console.log('dummy daemon', m.commit, 'on', port)
`

function makeTree (dir, commit, { crash = false } = {}) {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'daemon.js'), DAEMON_JS)
  fs.writeFileSync(path.join(dir, 'lib', 'version-manifest.js'), '// placeholder\n')
  if (crash) fs.writeFileSync(path.join(dir, 'crash'), '1')
  // Hashed before the manifest exists, by the daemon's own hashTree — what install.ps1 does.
  const manifest = { schema: 1, commit, installed_at: new Date().toISOString(), source: 'test', files: vm.hashTree(dir) }
  fs.writeFileSync(path.join(dir, vm.MANIFEST_NAME), JSON.stringify(manifest, null, 2))
}

function freePort () {
  return new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
}

async function health (port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })
    return (await r.json()).daemon_commit || null
  } catch { return null }
}

async function waitFor (fn, ms) {
  const end = Date.now() + ms
  let v
  while (Date.now() < end) { v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 500)) }
  return v
}

// CI sets IRIS_WINDOWS_SWAP_REQUIRED=1: there, a skip would be a green job that proved nothing.
test('the swap test is not silently skipped where it is required', () => {
  if (process.env.IRIS_WINDOWS_SWAP_REQUIRED === '1') assert.ok(RUN, `required but not runnable: platform=${process.platform} IRIS_CLI_BIN=${CLI || '(unset)'}`)
})

describe('Windows: the update swap on a real scheduled task', { skip: RUN ? false : 'Windows CI only (needs IRIS_CLI_BIN = a real iris.exe)' }, () => {
  let home, paths, port

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'iris swap home '))
    paths = { iris: home, bridge: path.join(home, 'bridge'), next: path.join(home, 'bridge.next'), prev: path.join(home, 'bridge.prev'), failed: path.join(home, 'bridge.failed'), stage: path.join(home, 'bridge.next.stage'), stateDir: path.join(home, 'daemon-update') }
    port = await freePort()
    fs.writeFileSync(path.join(home, 'port.txt'), String(port))
    makeTree(paths.bridge, A)
    // install.ps1's iris-daemon.cmd, with BRIDGE_DIR pointed here and node by absolute path.
    const cmd = path.join(home, 'iris-daemon.cmd')
    fs.writeFileSync(cmd, [
      '@echo off', 'setlocal',
      `set BRIDGE_DIR=${paths.bridge}`,
      'set DAEMON_LOG=%BRIDGE_DIR%\\daemon.log',
      'if "%1"=="start" (',
      `    start /b "" "${process.execPath}" "%BRIDGE_DIR%\\daemon.js" > "%DAEMON_LOG%" 2>&1`,
      '    goto :eof',
      ')', ''
    ].join('\r\n'), 'ascii')
    ps(`Unregister-ScheduledTask -TaskName '${TASK}' -Confirm:$false -ErrorAction SilentlyContinue`)
    // The installer's settings. S4U instead of an interactive logon: a CI runner has no desktop
    // session for the task to start in; what the task RUNS is identical.
    const reg = ps([
      `$a = New-ScheduledTaskAction -Execute '${cmd.replace(/'/g, "''")}' -Argument 'start'`,
      `$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Seconds 0)`,
      `$p = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\\$env:USERNAME" -LogonType S4U`,
      `Register-ScheduledTask -TaskName '${TASK}' -Action $a -Settings $s -Principal $p -Force | Out-Null`,
      `Start-ScheduledTask -TaskName '${TASK}'`
    ].join('; '))
    assert.ok(reg.ok, `could not register the test task: ${reg.out}`)
    assert.equal(await waitFor(() => health(port), 30000), A, 'the daemon started by the scheduled task never answered')
  })

  after(() => {
    ps(`Unregister-ScheduledTask -TaskName '${TASK}' -Confirm:$false -ErrorAction SilentlyContinue`)
    ps("Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'iris swap home' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }")
  })

  test('the daemon finds the real scheduled task (schtasks.exe), the way auto-update asks', () => {
    assert.equal(au.windowsTask(), TASK)
    assert.equal(au.installFacts(paths.bridge, paths.bridge).windowsTask, TASK)
  })

  function finish (target, previous) {
    fs.mkdirSync(paths.stateDir, { recursive: true })
    const pending = path.join(paths.stateDir, 'pending.json')
    fs.writeFileSync(pending, JSON.stringify({ target, previous, force: false, healthTimeoutSec: 30, paths, created_at: new Date().toISOString() }))
    // USERPROFILE/IRIS_HOME point away from the runner's real ~/.iris; the health URL at the dummy.
    const env = { ...process.env, IRIS_HOME: home, IRIS_DAEMON_HEALTH_URL: `http://127.0.0.1:${port}/health` }
    const r = spawnSync(CLI, ['daemon', 'update', '--finish', pending], { env, encoding: 'utf8', timeout: 240000, windowsHide: true })
    const last = JSON.parse(fs.readFileSync(path.join(paths.stateDir, 'last.json'), 'utf8'))
    return { last, out: `${r.stdout || ''}${r.stderr || ''}` }
  }

  test('a good update: stop the daemon, swap, start the task, /health reports the new commit, the old tree kept', async () => {
    makeTree(paths.next, B)
    const { last, out } = finish(B, A)
    assert.equal(last.status, 'updated', out)
    assert.equal(await health(port), B)
    assert.equal(vm.readManifest(paths.bridge).commit, B)
    assert.equal(vm.readManifest(paths.prev).commit, A, 'the previous version stays in bridge.prev')
    assert.equal(fs.existsSync(paths.next), false)
  })

  test('a bad update (new daemon never comes up): rolled back, the previous version running again', async () => {
    makeTree(paths.next, C, { crash: true })
    const { last, out } = finish(C, B)
    assert.equal(last.status, 'rolled-back', out)
    assert.equal(await waitFor(() => health(port), 15000), B, 'after the rollback the previous daemon answers')
    assert.equal(vm.readManifest(paths.bridge).commit, B)
    assert.equal(vm.readManifest(paths.failed).commit, C, 'the failed tree is kept in bridge.failed for a look')
  })

  test('with the task gone, the daemon says so — and auto-update would not start an update', () => {
    ps(`Unregister-ScheduledTask -TaskName '${TASK}' -Confirm:$false -ErrorAction SilentlyContinue`)
    const facts = au.installFacts(paths.bridge, paths.bridge)
    assert.equal(facts.windowsTask, null)
    const d = au.decide({ enabled: true, install: facts, runningCommit: B, pin: { commit: A, tarball_sha256: 'f'.repeat(64), hold: false }, bad: {}, busy: null, platform: 'win32' })
    assert.equal(d.result, 'unsupported')
  })
})
