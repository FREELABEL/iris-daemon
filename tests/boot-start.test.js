'use strict'

// #196061 (epic #196063): does a node come back after a restart with nobody logged in?
// The macOS daemon is a LaunchAgent, which waits for a login; nothing measured it, so the CLI
// doctor said "autostart PASS" on a Mac mini that would stay dark after its next update.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const bs = require('../lib/boot-start')
const br = require('../lib/backup-report')

const mac = (over = {}) => ({ platform: 'darwin', launchAgent: true, launchDaemon: false, autoLogin: false, fileVault: true, autorestart: false, ...over })

test('a LaunchAgent with no automatic login waits for a login, and says FileVault is why', () => {
  const r = bs.assess(mac())
  assert.equal(r.method, 'launch_agent')
  assert.equal(r.starts_without_login, false)
  assert.match(r.reason, /FileVault/)
})

test('a LaunchAgent with automatic login (FileVault off) comes back on its own', () => {
  const r = bs.assess(mac({ autoLogin: true, fileVault: false }))
  assert.equal(r.starts_without_login, true)
})

test('automatic login set while FileVault is on does not count: macOS ignores it', () => {
  assert.equal(bs.assess(mac({ autoLogin: true, fileVault: true })).starts_without_login, false)
})

test('a LaunchDaemon starts at boot', () => {
  assert.equal(bs.assess(mac({ launchDaemon: true })).starts_without_login, true)
})

test('an unreadable login setting is unknown, never a pass', () => {
  assert.equal(bs.assess(mac({ autoLogin: null })).starts_without_login, null)
})

test('linux: system unit starts at boot; user unit follows linger', () => {
  const sup = { systemUnitLoaded: false, userUnitInstalled: true, linger: false, user: 'alex' }
  assert.equal(bs.assess({ platform: 'linux', supervision: { ...sup, systemUnitLoaded: true } }).starts_without_login, true)
  const off = bs.assess({ platform: 'linux', supervision: sup })
  assert.equal(off.starts_without_login, false)
  assert.match(off.reason, /linger is off for alex/)
  assert.equal(bs.assess({ platform: 'linux', supervision: { ...sup, linger: true } }).starts_without_login, true)
})

test('other platforms are not checked rather than guessed', () => {
  assert.equal(bs.assess({ platform: 'win32' }).starts_without_login, null)
})

test('pmset and fdesetup parsing', () => {
  assert.equal(bs.parsePmsetAutorestart(' standby 1\n autorestart          1\n sleep 0'), true)
  assert.equal(bs.parsePmsetAutorestart(' autorestart 0'), false)
  assert.equal(bs.parsePmsetAutorestart(' sleep 1'), null)
  assert.equal(bs.parseFileVault('FileVault is On.'), true)
  assert.equal(bs.parseFileVault('FileVault is Off.'), false)
  assert.equal(bs.parseFileVault(null), null)
})

test('darwin probe: an absent autoLoginUser key means off, not unknown', () => {
  const run = (cmd) => (cmd === 'fdesetup' ? 'FileVault is Off.' : cmd === 'pmset' ? ' autorestart 1' : null)
  const f = bs.probe({ platform: 'darwin', home: '/Users/x', run, exists: (p) => p.endsWith('LaunchAgents/io.heyiris.daemon.plist') })
  assert.equal(f.autoLogin, false)
  assert.equal(f.launchAgent, true)
  assert.equal(f.launchDaemon, false)
  assert.equal(f.autorestart, true)
})

test('the heartbeat never probes inline: first beat omits the key and schedules a refresh', () => {
  bs._resetCache()
  let scheduled = null
  assert.equal(bs.heartbeatField({ schedule: (fn) => { scheduled = fn } }), undefined)
  assert.equal(typeof scheduled, 'function')
  // a second beat before the refresh ran does not schedule another
  let again = false
  bs.heartbeatField({ schedule: () => { again = true } })
  assert.equal(again, false)
  bs._resetCache()
})

test('backup: latestbackup path parsing; in-progress is not a finished backup', () => {
  const t = br.parseLatestBackupPath('/Volumes/TM/Backups.backupdb/Mac/2026-12-08-101500.backup\n')
  assert.equal(t.getFullYear(), 2026)
  assert.equal(t.getHours(), 10)
  assert.equal(br.parseLatestBackupPath('/x/2026-12-08-101500.inprogress'), null)
  assert.equal(br.parseLatestBackupPath(''), null)
})

test('backup: nothing to report off a Mac', () => {
  assert.equal(br.probe({ platform: 'linux' }), null)
})

test('backup: a Mac with no destination reports zero destinations', () => {
  const run = (cmd, args) => {
    if (cmd === 'tmutil' && args[0] === 'destinationinfo') return '<plist/>'
    if (cmd === 'plutil' && args[0] === '-convert') return '{"Destinations":[]}'
    throw new Error('no value')
  }
  const f = br.probe({ platform: 'darwin', run })
  assert.equal(f.destinations, 0)
  assert.equal(f.last_backup, null)
})
