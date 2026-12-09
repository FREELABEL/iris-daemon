'use strict'

/**
 * Is this Mac backed up? — reported on the heartbeat as `backup` (#195977 C2, epic #195975).
 *
 * The CLI answers this for the machine it runs on (`iris storage backups`, #195976). Across the
 * Hive nobody could: a Mac that stopped backing up was found when its disk died. This reads the
 * same Time Machine facts the CLI reads (packages/opencode/src/cli/lib/backup-status.ts) and
 * sends them RAW — the CLI judges them with the same assessBackup, so the two can never disagree
 * about what "stale" means.
 *
 * Read-only: tmutil and the Time Machine preferences, never a setting. Cached for an hour.
 * Omitted on non-Macs (null), where IRIS cannot see the backup tool yet.
 */

const { execFileSync } = require('child_process')

const TM_PREFS = '/Library/Preferences/com.apple.TimeMachine.plist'
const CACHE_MS = 60 * 60 * 1000
let cache = null

function sh (cmd, args, input) {
  return execFileSync(cmd, args, { encoding: 'utf-8', input, timeout: 15000, stdio: ['pipe', 'pipe', 'pipe'] })
}

/** `tmutil latestbackup` prints a path ending in a timestamp, e.g. …/2026-12-08-101500.backup */
function parseLatestBackupPath (out) {
  const m = String(out || '').match(/(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})(?:\.backup|\.inprogress)?\s*$/m)
  if (!m || /inprogress/.test(m[0])) return null
  const [, y, mo, d, h, mi, s] = m
  const t = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s))
  return isNaN(t.getTime()) ? null : t
}

function probe ({ platform = process.platform, run = sh } = {}) {
  if (platform !== 'darwin') return null
  const plistJson = (xml) => JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', '-'], xml))
  const f = { destinations: 0, auto_backup: null, last_backup: null, running: false, notes: [] }

  try {
    const d = plistJson(run('tmutil', ['destinationinfo', '-X']))
    f.destinations = Array.isArray(d && d.Destinations) ? d.Destinations.length : 0
  } catch {
    f.notes.push('tmutil destinationinfo could not be read')
  }
  try {
    const s = plistJson(run('tmutil', ['status', '-X']))
    f.running = s.Running === 1 || s.Running === true
  } catch {}
  try {
    const v = run('plutil', ['-extract', 'AutoBackup', 'raw', '-o', '-', TM_PREFS]).trim()
    if (v === 'true' || v === '1') f.auto_backup = true
    else if (v === 'false' || v === '0') f.auto_backup = false
  } catch {}

  const dates = []
  for (let i = 0; f.destinations && i < f.destinations + 4; i++) {
    try {
      for (const d of JSON.parse(run('plutil', ['-extract', `Destinations.${i}.SnapshotDates`, 'json', '-o', '-', TM_PREFS]))) {
        const t = new Date(d)
        if (!isNaN(t.getTime())) dates.push(t)
      }
    } catch (e) {
      if (/permission|not permitted/i.test(String((e && (e.stderr || e.message)) || ''))) {
        f.notes.push('Time Machine preferences need Full Disk Access to read')
        break
      }
    }
  }
  if (!dates.length && f.destinations) {
    try {
      const t = parseLatestBackupPath(run('tmutil', ['latestbackup']))
      if (t) dates.push(t)
    } catch {
      f.notes.push('the backup disk is not mounted, so tmutil latestbackup cannot see it')
    }
  }
  if (dates.length) f.last_backup = new Date(Math.max(...dates.map((d) => d.getTime()))).toISOString()
  return f
}

/** Cached report for the heartbeat, or null where there is nothing to report. */
function backupReport ({ now = Date.now(), force = false, probeFn = probe } = {}) {
  if (!force && cache && now - cache.at < CACHE_MS) return cache.report
  let report
  try {
    const f = probeFn()
    report = f ? { ...f, probed_at: new Date(now).toISOString() } : null
  } catch {
    report = null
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
    schedule(() => { try { backupReport({ force: true }) } finally { refreshing = false } })
  }
  return cache ? cache.report : undefined
}

function _resetCache () { cache = null; refreshing = false }

module.exports = { backupReport, heartbeatField, probe, parseLatestBackupPath, _resetCache }
