const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

// Regression guard for bug #177253.
//
// A bare `try` / `end try` wrapped the inbox fetch in /api/mail/search. Any failure
// inside it was discarded, the AppleScript returned an empty string, osascript exited
// 0, and the bridge answered {messages: [], count: 0} — so a hard failure was
// indistinguishable from a genuine zero-match search. /api/calendar/events had the
// same shape per-calendar, which was worse: it dropped one calendar's events while
// others still returned theirs, producing a plausible PARTIAL result.
//
// These are structural assertions on the AppleScript source rather than end-to-end
// tests: reproducing the real failure requires quitting Mail.app / Calendar.app,
// which is not safe to automate in CI. The structure IS what regressed, so guarding
// it is the meaningful check.

const SRC = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8')

// Pull out an AppleScript template literal by a unique anchor inside it.
function scriptContaining (anchor) {
  const idx = SRC.indexOf(anchor)
  assert.notEqual(idx, -1, `anchor not found in index.js: ${anchor}`)
  const start = SRC.lastIndexOf('tell application', idx)
  const end = SRC.indexOf('end tell', idx)
  assert.ok(start !== -1 && end !== -1, `could not bound script around: ${anchor}`)
  return SRC.slice(start, end + 'end tell'.length)
}

describe('AppleScript error handling (bug #177253)', () => {
  // RETIRED (#196790): /api/mail/search and /api/calendar/events no longer run AppleScript.
  // Calendar reads the Calendar store directly since a3ca51d (#178745, 4m37s -> 0.3s) and mail
  // reads Mail's Envelope Index since 1b555bc, so the scripts these checks bounded are gone and
  // every check failed on "anchor not found". The failure-surfacing they guarded now lives in
  // those drivers' own error paths (logDriverError). What still runs AppleScript is checked below.

  describe('app preflight', () => {
    it('ensureAppRunning polls rather than sleeping a fixed interval', () => {
      // `open -a <App>` returns before the app is scriptable; a fixed sleep is a race.
      assert.match(SRC, /async function ensureAppRunning/)
      assert.match(SRC, /name of processes\) contains/)
    })

    it('guards every AppleScript-backed route', () => {
      for (const app of ['Mail', 'Calendar', 'Messages']) {
        assert.ok(
          SRC.includes(`ensureAppRunning('${app}')`) || (app === 'Mail' && SRC.includes('ensureMailRunning()')),
          `no launch preflight for ${app}.app`
        )
      }
    })

    it('is NOT wired into GET /health', () => {
      // Deliberate: one closed app must not red-light unrelated bridge routes, and
      // the uptime monitor polls /health on a timer — it must not relaunch apps.
      const healthIdx = SRC.indexOf("app.get('/health'")
      assert.notEqual(healthIdx, -1)
      const healthBlock = SRC.slice(healthIdx, healthIdx + 2000)
      assert.doesNotMatch(healthBlock, /ensureAppRunning|ensureMailRunning/)
    })
  })
})
