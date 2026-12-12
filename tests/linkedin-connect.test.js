// LinkedIn connection invites with a note (#196091). Every rule that decides who gets an invite and
// what it says lives in som/helpers/linkedin-connect.js; these pin them without a browser or a login.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const lc = require('../som/helpers/linkedin-connect')

const NOW = new Date('2026-12-14T15:00:00')
const at = (d) => new Date(d).toISOString()

test('dry run is on unless DRY_RUN is exactly 0 or false', () => {
  for (const v of [undefined, '', '1', 'true', 'yes', 'no']) assert.strictEqual(lc.isDryRun(v), true, String(v))
  for (const v of ['0', 'false', ' FALSE ']) assert.strictEqual(lc.isDryRun(v), false, v)
})

test('daily cap: default 15, hard ceiling 20', () => {
  assert.strictEqual(lc.clampDailyCap(undefined), 15)
  assert.strictEqual(lc.clampDailyCap('0'), 15)
  assert.strictEqual(lc.clampDailyCap(10), 10)
  assert.strictEqual(lc.clampDailyCap(100), 20)
})

test('profile slug: personal profiles only, any form of the URL', () => {
  assert.strictEqual(lc.profileSlug('https://www.linkedin.com/in/Jane-Doe-12ab/'), 'jane-doe-12ab')
  assert.strictEqual(lc.profileSlug('https://linkedin.com/in/jane-doe-12ab?miniProfileUrn=x'), 'jane-doe-12ab')
  assert.strictEqual(lc.profileSlug('https://uk.linkedin.com/in/jane'), 'jane')
  assert.strictEqual(lc.profileSlug('https://www.linkedin.com/company/acme/'), null)
  assert.strictEqual(lc.profileSlug('https://www.linkedin.com/sales/lead/ACwAA'), null)
  assert.strictEqual(lc.profileSlug('jane-doe'), null)
})

test('the approved L1 note fills, fits 300, and has no link', () => {
  const note = lc.fillNote(lc.DEFAULT_NOTE_TEMPLATE, { name: 'Dr. Maria Lopez', industry: 'law firm' })
  assert.match(note, /^Hi Maria, /)
  assert.match(note, /few law firm teams/)
  assert.strictEqual(lc.noteProblem(note), null)
  assert.ok(note.length <= 300, `${note.length}`)
})

test('a note is refused: blank left in, too long, a link, empty', () => {
  assert.match(lc.noteProblem('Hi [Name], hello'), /\[Name\]/)
  assert.match(lc.noteProblem(lc.fillNote(lc.DEFAULT_NOTE_TEMPLATE, { name: 'Maria' })), /\[industry\]/, 'no industry → blank stays')
  assert.match(lc.noteProblem('x'.repeat(301)), /301 characters/)
  assert.strictEqual(lc.noteProblem('x'.repeat(250)), null)
  assert.match(lc.noteProblem('x'.repeat(250), 200), /allows 200/)
  assert.match(lc.noteProblem('see heyiris.io https://heyiris.io'), /link/)
  assert.match(lc.noteProblem('  '), /no note/)
})

test('drafts: from leads as the CLI returns them, in the review screen\'s shape, with skips explained', () => {
  const leads = [
    { id: 11, nickname: 'Maria Lopez', contact_info: { linkedin: 'https://www.linkedin.com/in/maria-lopez/' }, title: 'Partner', company: 'Lopez Law' },
    { id: 12, name: 'No Url' },
    { id: 13, name: 'Company Page', linkedin_url: 'https://www.linkedin.com/company/acme' },
    { id: 14, name: 'Maria Again', profileUrl: 'https://linkedin.com/in/MARIA-LOPEZ' },
    { id: 15, name: 'Sam Lee', linkedin_url: 'https://www.linkedin.com/in/samlee', industry: 'coffee shop' },
  ]
  const { drafts, skipped } = lc.buildDrafts(leads.map((l) => ({ ...l, industry: l.industry || 'law' })))
  assert.deepStrictEqual(drafts.map((d) => [d.leadId, d.handle, d.post]), [
    [11, 'maria-lopez', 'https://www.linkedin.com/in/maria-lopez/'],
    [15, 'samlee', 'https://www.linkedin.com/in/samlee/'],
  ])
  assert.match(drafts[0].options[0], /^Hi Maria, .* few law teams/)
  assert.strictEqual(drafts[0].comment, 'Connection invite — Partner · Lopez Law')
  assert.deepStrictEqual(skipped.map((s) => `${s.leadId}:${s.reason}`), [
    '12:no linkedin.com/in/ profile URL', '13:no linkedin.com/in/ profile URL', '14:duplicate profile',
  ])
})

test('approved file: the review screen\'s output is read; anything that breaks a rule is refused, not sent', () => {
  const copied = [
    { handle: 'maria-lopez', leadId: 11, post: 'https://www.linkedin.com/in/maria-lopez/', comment: 'Connection invite', reply: 'Hi Maria, happy to connect.' },
    { handle: 'bad', leadId: 12, post: 'https://www.linkedin.com/company/acme', reply: 'hi' },
    { handle: 'blank', leadId: 13, post: 'https://www.linkedin.com/in/blank', reply: 'Hi [Name]!' },
    { handle: 'twice', leadId: 11, post: 'https://linkedin.com/in/Maria-Lopez', reply: 'again' },
    { profileUrl: 'https://www.linkedin.com/in/sam', name: 'Sam', leadId: 15, note: 'Hi Sam' },
  ]
  const { invites, refused } = lc.parseApproved(copied)
  assert.deepStrictEqual(invites.map((i) => [i.slug, i.leadId, i.note]), [['maria-lopez', 11, 'Hi Maria, happy to connect.'], ['sam', 15, 'Hi Sam']])
  assert.deepStrictEqual(refused.map((r) => r.reason), ['not a linkedin.com/in/ profile URL', 'note still has [Name] in it', 'listed twice'])
  assert.match(lc.parseApproved({ not: 'a list' }).refused[0].reason, /JSON list/)
})

test('cap and ledger: only sends today count against the cap; any real attempt blocks a second invite', () => {
  const ledger = { entries: [
    { slug: 'a', status: 'sent', time: at('2026-12-14T09:00:00') },
    { slug: 'b', status: 'sent', time: at('2026-12-14T10:00:00') },
    { slug: 'c', status: 'sent', time: at('2026-12-13T10:00:00') },
    { slug: 'd', status: 'failed', error: 'no Connect button', time: at('2026-12-14T10:30:00') },
    { slug: 'e', status: 'failed', error: 'session expired', time: at('2026-12-14T10:40:00') },
    { slug: 'f', status: 'dry', dry: true, time: at('2026-12-14T10:50:00') },
    { slug: 'g', status: 'already pending', time: at('2026-12-14T11:00:00') },
  ] }
  assert.strictEqual(lc.sentToday(ledger, NOW), 2)
  assert.deepStrictEqual([...lc.invitedSlugs(ledger)].sort(), ['a', 'b', 'c', 'd', 'g'])
  const invites = ['a', 'e', 'f', 'h', 'i', 'j'].map((slug) => ({ slug, name: slug }))
  const { targets, skipped, left } = lc.selectInvites({ invites, ledger, dailyCap: 4, now: NOW })
  assert.strictEqual(left, 2)
  assert.deepStrictEqual(targets.map((t) => t.slug), ['e', 'f'])
  assert.deepStrictEqual(skipped.map((s) => `${s.slug}:${s.reason.split(' (')[0]}`), ['a:already invited', 'h:over today\'s cap', 'i:over today\'s cap', 'j:over today\'s cap'])
  assert.strictEqual(lc.selectInvites({ invites, ledger: { entries: [] }, dailyCap: 99, now: NOW }).targets.length, 6, 'ceiling 20 > 6')
  const many = Array.from({ length: 30 }, (_, i) => ({ slug: `p${i}` }))
  assert.strictEqual(lc.selectInvites({ invites: many, ledger: { entries: [] }, dailyCap: 99, now: NOW }).targets.length, 20)
})

test('ledger round-trips through a file; missing or corrupt reads empty', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lc-')), 'n', 'ledger.json')
  assert.deepStrictEqual(lc.readLedger(file), { entries: [] })
  lc.writeLedger(file, lc.appendLedger(lc.readLedger(file), [{ slug: 'a', status: 'sent' }]))
  lc.writeLedger(file, lc.appendLedger(lc.readLedger(file), [{ slug: 'b', status: 'sent' }]))
  assert.deepStrictEqual(lc.readLedger(file).entries.map((e) => e.slug), ['a', 'b'])
  fs.writeFileSync(file, '{oops')
  assert.deepStrictEqual(lc.readLedger(file), { entries: [] })
})

test('logged out or a LinkedIn limit stops the run; an ordinary failure does not', () => {
  for (const e of ['session expired', 'LinkedIn weekly invitation limit reached', 'LinkedIn says the personalized invitations limit is reached']) {
    assert.strictEqual(lc.isStop({ status: 'failed', error: e }), true, e)
  }
  assert.strictEqual(lc.isStop({ status: 'failed', error: 'no Connect button (they may only allow Follow)' }), false)
  assert.strictEqual(lc.isStop({ status: 'sent' }), false)
})

test('the spec sends only the approved file, dry by default, never without the note, and records every invite', () => {
  const spec = fs.readFileSync(path.join(__dirname, '..', 'som', 'linkedin-connect.spec.ts'), 'utf8')
  assert.match(spec, /lc\.parseApproved\(raw/)
  assert.match(spec, /lc\.selectInvites\(/)
  assert.match(spec, /const DRY_RUN: boolean = lc\.isDryRun\(process\.env\.DRY_RUN\)/)
  // the dry-run branch clicks nothing, and the click on Connect happens only outside it
  const dryAt = spec.indexOf('if (DRY_RUN) {\n          // A dry run clicks nothing')
  const clickAt = spec.indexOf('await connect.click()')
  assert.ok(dryAt > 0 && clickAt > dryAt, 'Connect is clicked only after the dry-run branch')
  assert.match(spec, /not sending an invite without its note/)
  assert.match(spec, /typed !== t\.note/)
  assert.match(spec, /linkedin-auth\.json/, 'the LinkedIn lane\'s session file')
  assert.match(spec, /lc\.writeLedger\(LEDGER_FILE/)
  assert.doesNotMatch(spec, /setInterval|cron/i)
})

test('drafter CLI writes review-screen drafts and sends nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcd-'))
  const leads = path.join(dir, 'leads.json')
  fs.writeFileSync(leads, JSON.stringify({ data: [{ id: 1, name: 'Ana Ruiz', linkedin_url: 'https://www.linkedin.com/in/anaruiz' }, { id: 2, name: 'Nope' }] }))
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'som', 'linkedin-connect-drafts.js'), leads, '--industry', 'coffee shop'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const drafts = JSON.parse(out)
  assert.strictEqual(drafts.length, 1)
  assert.match(drafts[0].options[0], /^Hi Ana, .*few coffee shop teams/)
})

test('som.js: mode=connect runs the connect spec, and refuses to start without an approved file', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'som', 'som.js'), 'utf8')
  assert.match(src, /connect:\s+path\.join\(__dirname, 'linkedin-connect\.spec\.ts'\)/)
  assert.match(src, /APPROVED: 'APPROVED_FILE'/)
  let err = null
  try {
    execFileSync(process.execPath, [path.join(__dirname, '..', 'som', 'som.js'), 'custom', 'mode=connect'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 })
  } catch (e) { err = e }
  assert.ok(err, 'must exit non-zero')
  assert.strictEqual(err.status, 1)
  assert.match(String(err.stderr), /requires approved=<file>/)
})
