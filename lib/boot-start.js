'use strict'

/**
 * Does this node come back after a RESTART with nobody logged in? (#196061, epic #196063)
 *
 * On macOS the daemon is a LaunchAgent (installers/macos/io.heyiris.daemon.plist — deliberately
 * not a LaunchDaemon, because tasks need the user's keychain, browser sessions and TCC grants).
 * A LaunchAgent only starts when its user logs in. So a Mac mini node that reboots after an
 * update or a power cut stays dark until someone signs in — unless macOS logs in by itself,
 * which FileVault forbids. Linux has the same trap with a systemd USER unit and linger off;
 * lib/linux-supervision.js already measures that, and this module reuses it.
 *
 * Nothing measured this, so `iris hive doctor` said PASS for autostart on a machine that would
 * not be back after its next reboot. Reported on the heartbeat as `boot_start`; cached for an
 * hour because none of these settings change often and `pmset`/`defaults` are not free.
 *
 * Split like lib/disk-encryption.js: probe() runs commands, everything else is pure.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const LABEL = 'io.heyiris.daemon'
const CACHE_MS = 60 * 60 * 1000
let cache = null

function sh (cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf-8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

/** `pmset -g` → true/false for "restart automatically after a power failure"; null = not listed. */
function parsePmsetAutorestart (out) {
  if (typeof out !== 'string') return null
  const m = out.match(/^\s*autorestart\s+(\d)\s*$/m)
  return m ? m[1] !== '0' : null
}

/** `fdesetup status` → true/false/null. */
function parseFileVault (out) {
  if (typeof out !== 'string') return null
  if (/FileVault is On/i.test(out)) return true
  if (/FileVault is Off/i.test(out)) return false
  return null
}

/**
 * Pure. Facts in, report out. `startsWithoutLogin`:
 *   true  — something starts the daemon at boot with no one signed in
 *   false — it waits for a login
 *   null  — could not tell (never reported as a pass)
 */
function assess (f) {
  if (f.platform === 'darwin') {
    if (f.launchDaemon) return { method: 'launch_daemon', starts_without_login: true }
    if (!f.launchAgent) return { method: null, starts_without_login: false, reason: 'no LaunchAgent installed' }
    const autoLogin = f.autoLogin === true && f.fileVault !== true
    return {
      method: 'launch_agent',
      starts_without_login: f.autoLogin == null ? null : autoLogin,
      auto_login: f.autoLogin,
      filevault: f.fileVault,
      autorestart: f.autorestart,
      reason: autoLogin
        ? 'macOS signs in automatically, so the LaunchAgent starts after a restart'
        : f.fileVault === true
          ? 'LaunchAgent waits for a login, and FileVault rules out automatic login'
          : 'LaunchAgent waits for a login, and automatic login is off'
    }
  }
  if (f.platform === 'linux') {
    const s = f.supervision
    if (!s) return { method: null, starts_without_login: null, reason: 'supervision not measured' }
    if (s.systemUnitLoaded) return { method: 'systemd_system', starts_without_login: true }
    if (s.userUnitInstalled) {
      return {
        method: 'systemd_user',
        starts_without_login: s.linger == null ? null : s.linger,
        linger: s.linger,
        reason: s.linger ? 'linger is on, so the user unit starts at boot' : `linger is off for ${s.user}, so the user unit waits for a login`
      }
    }
    return { method: null, starts_without_login: false, reason: 'no systemd unit installed' }
  }
  return { method: null, starts_without_login: null, reason: `not checked on ${f.platform}` }
}

function probe ({ platform = process.platform, home = os.homedir(), run = sh, exists = fs.existsSync } = {}) {
  if (platform === 'darwin') {
    const login = run('defaults', ['read', '/Library/Preferences/com.apple.loginwindow', 'autoLoginUser'])
    return {
      platform,
      launchAgent: exists(path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`)),
      launchDaemon: exists(`/Library/LaunchDaemons/${LABEL}.plist`),
      // `defaults read` exits non-zero when the key is absent: that is "off", not "unknown".
      autoLogin: login == null ? false : login.length > 0,
      fileVault: parseFileVault(run('fdesetup', ['status'])),
      autorestart: parsePmsetAutorestart(run('pmset', ['-g']))
    }
  }
  if (platform === 'linux') {
    let supervision = null
    try { supervision = require('./linux-supervision').collect() } catch {}
    return { platform, supervision }
  }
  return { platform }
}

/** Cached report for the heartbeat. */
function bootStartReport ({ now = Date.now(), force = false, probeFn = probe } = {}) {
  if (!force && cache && now - cache.at < CACHE_MS) return cache.report
  let report
  try {
    report = { ...assess(probeFn()), probed_at: new Date(now).toISOString() }
  } catch (e) {
    report = { method: null, starts_without_login: null, reason: `probe failed: ${String(e.message).split('\n')[0].slice(0, 120)}`, probed_at: new Date(now).toISOString() }
  }
  cache = { at: now, report }
  return report
}

/**
 * For the heartbeat: the cached report, NEVER probed inline (a heartbeat that blocks makes a
 * healthy node look dead). When the cache is empty or old a refresh is scheduled off this path
 * and `undefined` is returned, so the key is omitted and the hub keeps what it had.
 */
let refreshing = false
function heartbeatField ({ now = Date.now(), schedule = (fn) => setTimeout(fn, 2000).unref() } = {}) {
  const fresh = cache && now - cache.at < CACHE_MS
  if (!fresh && !refreshing) {
    refreshing = true
    schedule(() => { try { bootStartReport({ force: true }) } finally { refreshing = false } })
  }
  return cache ? cache.report : undefined
}

function _resetCache () { cache = null; refreshing = false }

module.exports = { bootStartReport, heartbeatField, assess, probe, parsePmsetAutorestart, parseFileVault, _resetCache }
