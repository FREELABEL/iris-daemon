'use strict'

/**
 * iOS Simulator — can this Mac boot one? (#195826, epic #195822)
 *
 * A Mac with Xcode can run an app's iOS tests in the Simulator; a Mac without it, or a Linux box,
 * cannot. Nothing said which was which, so an iOS test job could not ask for a machine that can.
 * This asks `xcrun simctl` for the installed iOS runtimes, in the background (it can take seconds
 * on a cold Xcode), and the heartbeat reports the cached answer: `ios_simulator: true` in
 * task_capabilities when at least one AVAILABLE iOS runtime exists, and the versions for people.
 *
 * Unknown (not a Mac, xcrun missing, probe failed) reports false: a machine that cannot prove it
 * can simulate an iPhone must not be sent iPhone tests.
 */

const { execFile } = require('child_process')

const REFRESH_MS = 30 * 60 * 1000

let cached = null
let timer = null

/** Pure: `xcrun simctl list runtimes -j` → sorted iOS versions that are available. */
function parseRuntimes (json) {
  let d
  try { d = typeof json === 'string' ? JSON.parse(json) : json } catch { return [] }
  const list = Array.isArray(d && d.runtimes) ? d.runtimes : []
  const versions = list
    .filter((r) => r && r.isAvailable !== false && (r.platform === 'iOS' || /SimRuntime\.iOS-/.test(String(r.identifier || ''))))
    .map((r) => String(r.version || ''))
    .filter((v) => /^\d{1,2}(\.\d{1,2}){0,2}$/.test(v))
  return [...new Set(versions)].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
}

function refresh (platform = process.platform) {
  if (platform !== 'darwin') { cached = { runtimes: [] }; return Promise.resolve(cached) }
  return new Promise((resolve) => {
    execFile('xcrun', ['simctl', 'list', 'runtimes', '-j'], { timeout: 60 * 1000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      cached = { runtimes: err ? [] : parseRuntimes(String(stdout)) }
      resolve(cached)
    })
  })
}

function startIosSimulatorProbe (intervalMs = REFRESH_MS) {
  if (timer) return
  refresh()
  timer = setInterval(refresh, intervalMs)
  if (timer.unref) timer.unref()
}

/** For the heartbeat: null until the first probe finishes. */
function iosSimulatorReport () {
  return cached
}

module.exports = { parseRuntimes, refresh, startIosSimulatorProbe, iosSimulatorReport }
