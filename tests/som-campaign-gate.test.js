// #195924 — a `som` task sends only for the campaign it NAMES, and only while that campaign is on.
// On 2026-12-07 daily workflow schedules dispatched som tasks whose prompt was a client workflow's
// description ("Guides new barn owners…"). "Guides" is no campaign; the executor logged it and ran
// anyway, and the spec defaulted to board 38 / "AI Course | V3" / @heyiris.io — the `courses`
// campaign, switched off — and sent 13 DMs.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { resolveSomCampaign, fetchSomCampaignSwitches } = require('../daemon/task-executor')

const configs = {
  courses: { boardId: '38', strategy: 'AI Course | V3', igAccount: 'heyiris.io', active: true },
  creators: { boardId: '80', strategy: 'Creator Outreach | V1', igAccount: 'thediscoverpage_', active: true },
}
// What `iris som status` showed on 2026-12-07: courses off, creators on.
const switches = [
  { name: 'courses', active: false, bloq_id: 38 },
  { name: 'creators', active: true, bloq_id: 80 },
]

test('a workflow description is not a campaign: refused, no default board', () => {
  const r = resolveSomCampaign('Guides', configs, switches)
  assert.strictEqual(r.ok, false)
  assert.match(r.reason, /not a campaign/)
  assert.match(r.reason, /Nothing was sent/)
  assert.strictEqual(r.config, undefined)
})

test('an empty prompt names no campaign: refused', () => {
  for (const c of ['', undefined, null, '   ']) {
    assert.strictEqual(resolveSomCampaign(c, configs, switches).ok, false)
  }
})

test('a campaign switched off is refused even though daemon-configs says active', () => {
  const r = resolveSomCampaign('courses', configs, switches)
  assert.strictEqual(r.ok, false)
  assert.match(r.reason, /switched off/)
})

test('a campaign missing from the switch list counts as off', () => {
  const r = resolveSomCampaign('creators', configs, [{ name: 'courses', active: true }])
  assert.strictEqual(r.ok, false)
  assert.match(r.reason, /switched off/)
})

test('if the switches cannot be read, refuse rather than guess', () => {
  const r = resolveSomCampaign('creators', configs, undefined)
  assert.strictEqual(r.ok, false)
  assert.match(r.reason, /could not read/)
})

test('a named campaign that is on runs with its own board', () => {
  const r = resolveSomCampaign('creators', configs, switches)
  assert.strictEqual(r.ok, true)
  assert.strictEqual(r.config.boardId, '80')
})

test('prototype keys are not campaigns', () => {
  assert.strictEqual(resolveSomCampaign('constructor', configs, [{ name: 'constructor', active: true }]).ok, false)
})

test('switches are read from fl-api som/campaigns; a failed read returns an error, not a list', async () => {
  const calls = []
  const ok = async (url) => { calls.push(url); return { ok: true, status: 200, json: async () => ({ data: { campaigns: switches } }) } }
  const got = await fetchSomCampaignSwitches({ fetch: ok, identity: { token: 't' }, apiUrl: 'https://api.test/' })
  assert.deepStrictEqual(got.list, switches)
  assert.strictEqual(calls[0], 'https://api.test/api/v1/som/campaigns')

  const down = async () => ({ ok: false, status: 503, json: async () => ({}) })
  const bad = await fetchSomCampaignSwitches({ fetch: down, identity: { token: 't' }, apiUrl: 'https://api.test' })
  assert.strictEqual(bad.list, undefined)
  assert.match(bad.error, /503/)
})

test("the som case refuses through the gate before it builds the spec's env", () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'task-executor.js'), 'utf8')
  const body = src.slice(src.indexOf("case 'som': {"), src.indexOf("case 'som_reply': {"))
  const gate = body.indexOf('resolveSomCampaign(')
  const refuse = body.indexOf('reject(new Error(somGate.reason))')
  const env = body.indexOf('BOARD_ID:')
  assert.ok(gate > 0 && refuse > gate && env > refuse, 'gate → reject must precede the env the spec reads')
})

test('the bundled spec has no default board or strategy', () => {
  const spec = fs.readFileSync(path.join(__dirname, '..', 'som', 'batch-with-login.spec.ts'), 'utf8')
  assert.doesNotMatch(spec, /process\.env\.BOARD_ID \|\| '38'/)
  assert.doesNotMatch(spec, /process\.env\.STRATEGY \|\| 'AI Course/)
  assert.match(spec, /BOARD_ID and STRATEGY are required/)
})
