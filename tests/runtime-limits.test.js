/**
 * Runtime limits (#195825, epic #195822) — a machine whose own AI login is at its limit says so,
 * with the reset time when the tool printed one, and a short labelled guess when it did not.
 */

const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { RuntimeLimits, parseLimit, textToRead, nextWallClock } = require('../daemon/runtime-limits')

// 2026-12-05 18:00:00 UTC = 13:00 in New York (EST, UTC-5).
const NOW = Date.UTC(2026, 11, 5, 18, 0, 0)

test('claude: the epoch form is exact', () => {
  const w = parseLimit('claude_code', 'Claude AI usage limit reached|1796500800', NOW)
  assert.deepStrictEqual(w, { until: 1796500800 * 1000, exact: true })
})

test('claude: "resets 3pm (America/New_York)" is 15:00 New York today', () => {
  const w = parseLimit('claude_code', "5-hour limit reached ∙ resets 3pm (America/New_York)", NOW)
  assert.strictEqual(new Date(w.until).toISOString(), '2026-12-05T20:00:00.000Z')
  assert.strictEqual(w.exact, true)
})

test('claude: a reset time already past today means tomorrow', () => {
  const w = parseLimit('claude_code', "You've hit your limit · resets 9am (America/New_York)", NOW)
  assert.strictEqual(new Date(w.until).toISOString(), '2026-12-06T14:00:00.000Z')
})

test('codex: "try again in 2 hours 5 minutes" is relative and exact', () => {
  const w = parseLimit('codex', "You've hit your usage limit. Upgrade to Pro or try again in 2 hours 5 minutes.", NOW)
  assert.strictEqual(w.until, NOW + (2 * 60 + 5) * 60 * 1000)
  assert.strictEqual(w.exact, true)
})

test('gemini: a quota error with no reset is a short, labelled guess', () => {
  const w = parseLimit('gemini_cli', 'Error: [429] RESOURCE_EXHAUSTED: Quota exceeded for quota metric', NOW)
  assert.strictEqual(w.exact, false)
  assert.strictEqual(w.until, NOW + 30 * 60 * 1000)
})

test('no limit words, no window — even if the text mentions a reset time', () => {
  assert.strictEqual(parseLimit('claude_code', 'The cache resets at 3pm every day.', NOW), null)
  assert.strictEqual(parseLimit('local_llm', 'usage limit reached', NOW), null)
})

test('a window further out than a week is a parse error, not a limit', () => {
  assert.strictEqual(parseLimit('claude_code', 'Claude AI usage limit reached|2999999999', NOW), null)
})

test('a successful run is only read when its whole output is the message', () => {
  assert.strictEqual(textToRead({ exitCode: 0, stdout: ['wrote rate-limiter.ts', 'usage limit reached handling added', 'tests pass', 'done'] }), null)
  assert.match(textToRead({ exitCode: 0, stdout: ['Claude AI usage limit reached|1796500800'] }), /limit reached/)
  assert.match(textToRead({ exitCode: 1, stdout: [], stderr: ['x', "You've hit your limit · resets 3pm"] }), /hit your limit/)
})

test('the tracker remembers a window across a restart, reports only open ones, and clears on success', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-'))
  const a = new RuntimeLimits({ home })
  a.observe('claude_code', { exitCode: 1, stdout: ['Claude AI usage limit reached|1796500800'] }, NOW)
  const b = new RuntimeLimits({ home })   // the daemon restarted
  assert.deepStrictEqual(Object.keys(b.report(NOW)), ['claude_code'])
  assert.deepStrictEqual(b.report(1796500800 * 1000 + 1), {})
  b.clear('claude_code')
  assert.deepStrictEqual(new RuntimeLimits({ home }).report(NOW), {})
})

test('nextWallClock survives an unknown zone by using the local one', () => {
  assert.ok(nextWallClock(15, 0, 'Not/AZone', NOW) > NOW)
})
