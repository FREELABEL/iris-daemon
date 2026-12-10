// #196154 — pages2scrape: the parts with no browser. Run: node --test tests/som-pages2scrape.test.js
//
// FIXTURES ARE TYPED, NOT RECORDED: the share and comment payloads are written from the fields the
// first pages2scrape.js read (target_url, header_title_text, timestamp_ms) and from Instagram's
// comment user objects. They prove the walker agrees with that shape; a live run proves Instagram
// still sends it (results on the ticket).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const lib = require('../som/helpers/pages2scrape-lib')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p2s-'))

// ── share links ──

test('parseShareUrl reads every form a shared post link takes, and gives one canonical url', () => {
  assert.deepEqual(lib.parseShareUrl('https://www.instagram.com/p/DfnVReiuZtH/?igsh=abc'), { code: 'DfnVReiuZtH', url: 'https://www.instagram.com/p/DfnVReiuZtH/' })
  assert.deepEqual(lib.parseShareUrl('https://www.instagram.com/reel/Df0VeVCNeW_/'), { code: 'Df0VeVCNeW_', url: 'https://www.instagram.com/reel/Df0VeVCNeW_/' })
  assert.deepEqual(lib.parseShareUrl('https://instagram.com/reels/Abc-123_x'), { code: 'Abc-123_x', url: 'https://www.instagram.com/reel/Abc-123_x/' })
  assert.deepEqual(lib.parseShareUrl('https://www.instagram.com/some.page/p/DfcoOZ_NlZh/'), { code: 'DfcoOZ_NlZh', url: 'https://www.instagram.com/p/DfcoOZ_NlZh/' })
  assert.deepEqual(lib.parseShareUrl('https://www.instagram.com/tv/Bxyz12345/'), { code: 'Bxyz12345', url: 'https://www.instagram.com/tv/Bxyz12345/' })
})

test('parseShareUrl refuses what is not a post', () => {
  for (const u of ['https://www.instagram.com/some.page/', 'https://www.instagram.com/stories/some.page/123456/',
    'https://www.instagram.com/explore/tags/p/', 'https://evil.example/instagram.com/p/DfnVReiuZtH/',
    'https://www.instagram.com/p/', '', null, undefined, 'not a url']) {
    assert.equal(lib.parseShareUrl(u), null, String(u))
  }
})

test('shareDate reads seconds, milliseconds and microseconds, and admits what it cannot read', () => {
  assert.equal(lib.shareDate(1795000000), '2026-11-18')
  assert.equal(lib.shareDate(1795000000000), '2026-11-18')
  assert.equal(lib.shareDate('1795000000000000'), '2026-11-18')
  assert.equal(lib.shareDate(null), '?')
  assert.equal(lib.shareDate('soon'), '?')
})

const CHAT_PAYLOAD = {
  data: { thread: { messages: [
    { timestamp_ms: 1795000000000, content: { xma: { target_url: 'https://www.instagram.com/p/AAAAA11111/?igsh=x', header_title_text: 'Page.One' } } },
    { timestamp_ms: 1795090000000, content: { xma: { target_url: 'https://www.instagram.com/reel/BBBBB22222/', title_text: 'page_two' } } },
    { timestamp_ms: 1795090000001, content: { xma: { target_url: 'https://www.instagram.com/page_three/', header_title_text: 'page_three' } } },
    { timestamp_ms: 1795180000000, content: { text_body: 'https://www.instagram.com/p/CCCCC33333/' } },
    { timestamp_ms: 1795190000000, content: { xma: { target_url: 'https://www.instagram.com/p/AAAAA11111/', header_title_text: 'someone_else' } } },
  ] } },
}

test('collectShares finds each shared post once, with its page and the message date', () => {
  const found = lib.collectShares(CHAT_PAYLOAD, new Map())
  assert.deepEqual([...found.keys()], ['AAAAA11111', 'BBBBB22222'])
  assert.deepEqual(found.get('AAAAA11111'), { code: 'AAAAA11111', url: 'https://www.instagram.com/p/AAAAA11111/', user: 'page.one', t: 1795000000000, date: '2026-11-18' })
  assert.equal(found.get('BBBBB22222').user, 'page_two')
  assert.equal(found.get('BBBBB22222').date, '2026-11-19')
})

test('parseBodies reads one document, one per line, and the for(;;) guard; skips what is not JSON', () => {
  assert.equal(lib.parseBodies('{"a":1}').length, 1)
  assert.equal(lib.parseBodies('for (;;);{"a":1}\n{"b":2}\n<html>\n').length, 2)
  assert.deepEqual(lib.parseBodies('nope'), [])
})

// ── classification ──

test('classify skips our accounts and news, sends music/Austin pages to the creators board, scrapes the rest', () => {
  const lists = lib.loadLists({ owned: ['SpareAccount'] })
  assert.deepEqual(lib.classify('freelabelnet', lists), { action: 'skip', reason: 'own account' })
  assert.deepEqual(lib.classify('@HeyIris.io', lists), { action: 'skip', reason: 'own account' })
  assert.deepEqual(lib.classify('spareaccount', lists), { action: 'skip', reason: 'own account' })
  assert.deepEqual(lib.classify('time', lists), { action: 'skip', reason: 'news outlet' })
  assert.deepEqual(lib.classify('buzzmusicla', lists), { action: 'creators', reason: 'creators board 80' })
  assert.deepEqual(lib.classify('asharasjad', lists), { action: 'scrape' })
  assert.deepEqual(lib.classify('', lists), { action: 'scrape' })      // a page we could not name still goes to board 38
})

test('loadLists adds the machine-local lists file to the built-in lists', () => {
  const file = path.join(tmp(), 'lists.json')
  fs.writeFileSync(file, JSON.stringify({ skip: ['@Some_News'], creators: ['austin.band'] }))
  const lists = lib.loadLists({ file })
  assert.equal(lib.classify('some_news', lists).action, 'skip')
  assert.equal(lib.classify('austin.band', lists).action, 'creators')
  assert.equal(lib.classify('time', lists).action, 'skip')
  assert.equal(lib.classify('time', lib.loadLists({ file: path.join(tmp(), 'missing.json') })).action, 'skip')
})

// ── ledger ──

test('newPosts drops anything the ledger has, whatever its status, and puts the newest first', () => {
  const ledger = { OLDSCRAPED: { status: 'scraped' }, OLDSKIPPED: { status: 'skipped' }, OLDFAILED: { status: 'failed' } }
  const posts = [
    { code: 'N1', date: '2026-12-01' }, { code: 'OLDSCRAPED', date: '2026-12-09' }, { code: 'N2', date: '2026-12-09' },
    { code: 'OLDSKIPPED', date: '2026-12-09' }, { code: 'N3', date: '?' }, { code: 'OLDFAILED', date: '2026-12-09' },
  ]
  assert.deepEqual(lib.newPosts(posts, ledger).map(p => p.code), ['N2', 'N1', 'N3'])
  assert.deepEqual(lib.newPosts([{ code: 'constructor', date: '2026-12-01' }], {}).map(p => p.code), ['constructor'])
})

test('plan splits new posts into scrape and skipped without touching the ledger', () => {
  const ledger = { DONE: { status: 'scraped' } }
  const before = JSON.stringify(ledger)
  const posts = [
    { code: 'A', user: 'asharasjad', date: '2026-12-02' }, { code: 'B', user: 'time', date: '2026-12-03' },
    { code: 'C', user: 'srhoe', date: '2026-12-04' }, { code: 'DONE', user: 'x', date: '2026-12-05' },
  ]
  const p = lib.plan(posts, ledger, lib.loadLists())
  assert.deepEqual(p.fresh.map(x => x.code), ['C', 'B', 'A'])
  assert.deepEqual(p.toScrape.map(x => x.code), ['A'])
  assert.deepEqual(p.skipped.map(x => [x.code, x.reason]), [['C', 'creators board 80'], ['B', 'news outlet']])
  assert.equal(JSON.stringify(ledger), before)
})

test('ledgerEntry writes the format the existing ledger has, and refuses an unknown status', () => {
  const at = new Date('2026-12-10T00:00:00Z')
  assert.deepEqual(lib.ledgerEntry({ user: 'ilanlek', date: '2026-11-23' }, 'scraped', { profiles: 56 }, at),
    { user: 'ilanlek', date: '2026-11-23', status: 'scraped', profiles: 56, at: '2026-12-10T00:00:00.000Z' })
  assert.throws(() => lib.ledgerEntry({ user: 'x' }, 'done'), /unknown ledger status/)
})

test('the ledger file round-trips, a missing file is empty, and a damaged file is an error (never "empty")', () => {
  const dir = tmp()
  const file = path.join(dir, 'sub', 'ledger.json')
  assert.deepEqual(lib.loadJson(file), {})
  const data = { DfnVReiuZtH: { user: 'asharasjad', date: '11-18', status: 'scraped', at: '2026-11-19T02:03:38.319477+00:00', note: 'first run 2026-11-19' } }
  lib.saveJson(file, data)
  assert.deepEqual(lib.loadJson(file), data)
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(data, null, 1))
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['ledger.json'])          // no temp file left behind
  fs.writeFileSync(file, '{"DfnVReiuZtH": {"user": "ash')
  assert.throws(() => lib.loadJson(file))
  fs.writeFileSync(file, '[]')
  assert.throws(() => lib.loadJson(file), /not a JSON object/)
  assert.throws(() => lib.loadJson(dir))                                          // there, but not readable as a file
})

// ── arguments ──

test('parseArgs: defaults, caps and refusals', () => {
  const d = lib.parseArgs([])
  assert.deepEqual([d.scrape, d.bios, d.max, d.limit, d.biosMax, d.campaign, d.markDone], [false, false, 10, 200, 30, 'courses', null])
  const a = lib.parseArgs(['--scrape', '--max=1', '--limit=20', '--bios', '--bios-max=10'])
  assert.deepEqual([a.scrape, a.bios, a.max, a.limit, a.biosMax], [true, true, 1, 20, 10])
  assert.equal(lib.parseArgs(['--bios', '--bios-max=5000']).biosMax, 60)
  assert.equal(lib.parseArgs(['--limit=5000']).limit, 200)
  assert.deepEqual(lib.parseArgs(['--mark-done', 'A1', 'B2']).markDone, ['A1', 'B2'])
  assert.throws(() => lib.parseArgs(['--scrap']), /unknown option/)
  assert.throws(() => lib.parseArgs(['--max=ten']), /whole number/)
})

// ── accounts ──

test('accountRefusal never allows the restricted or challenged account, in any spelling', () => {
  assert.equal(lib.accountRefusal('thebeatbox__'), '')
  assert.match(lib.accountRefusal('heyiris.io'), /never used/)
  assert.match(lib.accountRefusal('@HeyIris.io '), /never used/)
  assert.match(lib.accountRefusal('thediscoverpage_'), /never used/)
  assert.match(lib.accountRefusal(''), /no Instagram account/)
})

const PS = `
  101 node som-all.js
  102 /usr/bin/node /home/u/.iris/bridge/som/som.js courses mode=outreach ig=freelabelnet limit=10
  103 node som.js creators mode=scrape ig=thebeatbox__ target=https://www.instagram.com/p/X/
  104 node som.js courses mode=outreach limit=5
  105 bash /home/u/.iris/bridge/som/capture-replies.sh
  106 node /x/node_modules/.bin/playwright test batch-with-login.spec.ts --headed
  107 grep -n som.js notes.txt
  108 node daemon.js
  109 node pages2scrape.js --scrape
  110 vim som/som.js
`

test('busyOnAccount: a run on this account, a run that holds every account, and a run we cannot place all count', () => {
  const procs = lib.parsePs(PS)
  const pids = (account, opts) => lib.busyOnAccount(procs, account, opts).map(p => p.pid)
  // 102 names another account; 107/108/110 are not SOM runs. 104, 106 and 109 cannot be placed → busy.
  assert.deepEqual(pids('thebeatbox__'), [101, 103, 104, 105, 106, 109])
  // The process environment places them: 104 and 106 are on another account, 109 is ours.
  const envOf = (pid) => ({ 104: { IG_ACCOUNT: 'heyiris.io' }, 106: { IG_ACCOUNT: 'freelabelnet' }, 109: { P2S_ACCOUNT: 'thebeatbox__' } }[pid] || null)
  assert.deepEqual(pids('thebeatbox__', { envOf }), [101, 103, 105, 109])
  assert.deepEqual(pids('freelabelnet', { envOf }), [101, 102, 105, 106])
  // This run and the shell that started it never count.
  assert.deepEqual(pids('thebeatbox__', { envOf, spare: [109, 103] }), [101, 105])
  // som-all works through every account, so it holds this one whatever its environment says.
  const elsewhere = () => ({ IG_ACCOUNT: 'freelabelnet' })
  assert.deepEqual(lib.busyOnAccount(procs, 'thebeatbox__', { envOf: elsewhere }).map(p => p.pid), [101, 103])
  // The reply capture holds the accounts it names, and every account when it names none we can read.
  const capture = [{ pid: 105, args: 'bash /home/u/.iris/bridge/som/capture-replies.sh' }, { pid: 111, args: 'node playwright test capture-replies.spec.ts' }]
  assert.deepEqual(lib.busyOnAccount(capture, 'thebeatbox__', { envOf: () => ({ CAPTURE_ACCOUNTS: 'heyiris.io:38,thediscoverpage_:80' }) }), [])
  assert.equal(lib.busyOnAccount(capture, 'thebeatbox__', { envOf: () => ({ CAPTURE_ACCOUNTS: 'heyiris.io:38,thebeatbox__:38' }) }).length, 2)
  assert.equal(lib.busyOnAccount(capture, 'thebeatbox__').length, 2)
  // CAPTURE_ACCOUNTS names several accounts.
  assert.deepEqual(lib.busyOnAccount([{ pid: 7, args: 'node som.js x' }], 'thebeatbox__', { envOf: () => ({ CAPTURE_ACCOUNTS: 'freelabelnet:80,thebeatbox__:38' }) }).length, 1)
  assert.deepEqual(lib.busyOnAccount([{ pid: 1, args: 'node daemon.js' }], 'thebeatbox__'), [])
})

// ── stop signals ──

test('stopSignal: login walls, challenges, refusals and rate limits stop the run; a normal page does not', () => {
  assert.equal(lib.stopSignal({ url: 'https://www.instagram.com/some.person/', status: 200, body: { data: { user: {} } } }), '')
  assert.equal(lib.stopSignal({ url: 'https://www.instagram.com/direct/inbox/' }), '')
  assert.equal(lib.stopSignal({}), '')
  assert.match(lib.stopSignal({ url: 'https://www.instagram.com/accounts/login/?next=%2Fdirect%2Finbox%2F' }), /accounts\/login/)
  assert.match(lib.stopSignal({ url: 'https://www.instagram.com/challenge/?next=/x/' }), /challenge/)
  assert.match(lib.stopSignal({ url: 'https://www.instagram.com/accounts/suspended/' }), /suspended/)
  assert.match(lib.stopSignal({ url: 'https://www.instagram.com/x/', status: 429 }), /rate-limiting/)
  assert.match(lib.stopSignal({ url: 'https://www.instagram.com/x/', status: 401 }), /refused/)
  assert.match(lib.stopSignal({ url: 'https://www.instagram.com/x/', status: 403 }), /refused/)
  assert.match(lib.stopSignal({ status: 200, body: { require_login: true } }), /log in/)
  assert.match(lib.stopSignal({ status: 400, body: { message: 'checkpoint_required', checkpoint_url: '/challenge/1/' } }), /checkpoint/)
  assert.match(lib.stopSignal({ status: 400, body: { message: 'feedback_required' } }), /feedback_required/)
  assert.match(lib.stopSignal({ status: 200, body: { message: 'Please wait a few minutes before you try again.' } }), /wait a few minutes/)
  assert.equal(lib.stopSignal({ status: 404, body: { message: 'user not found' } }), '')
})

test('viewerUsernameFromHtml reads who is logged in, or nothing', () => {
  assert.equal(lib.viewerUsernameFromHtml('…"should_show_public_contacts":false,"username":"thebeatbox__"…'), 'thebeatbox__')
  assert.equal(lib.viewerUsernameFromHtml('<html>login</html>'), '')
})

// ── scraper output ──

test('parseScrapeOutput reads the summary, and knows a run that never printed one', () => {
  const out = [
    '  Scraped: 61 unique usernames', '  BATCH COMPLETE', '  Board:     38  |  Mode: comments', '  Scraped:   61',
    '  Created:   20  |  Dupes: 3  |  Errors: 1', '  Profiles:  23', '  Progress:  /tmp/leadgen-progress-abc-1.json',
  ].join('\n')
  assert.deepEqual(lib.parseScrapeOutput(out), { complete: true, scraped: 61, profiles: 23, created: 20, duplicates: 3, errors: 1, progressFile: '/tmp/leadgen-progress-abc-1.json' })
  const none = lib.parseScrapeOutput('  No instagram-auth-thebeatbox__.json — log it in first\n  1 passed (2.1s)')
  assert.equal(none.complete, false)
  assert.equal(none.created, null)
})

// ── comment data (no profile visit) ──

test('collectCommentUsers keeps what the comment data says about each commenter, and never blanks it', () => {
  const payload = { data: { comments: { edges: [
    { node: { text: 'ROADMAP', user: { username: 'Jo.Doe', full_name: 'Jo Doe', is_verified: false, is_private: true, pk: '12345' } } },
    { node: { text: 'me too', user: { username: 'no_name', full_name: '', is_verified: true, id: 'abc' } } },
    { node: { text: 'again', user: { username: 'jo.doe', full_name: '', is_verified: false } } },
    { node: { owner: { username: 'handle_only' } } },
  ] } } }
  const users = lib.collectCommentUsers(payload, new Map())
  assert.deepEqual(users.get('jo.doe'), { fullName: 'Jo Doe', isVerified: false, isPrivate: true, userId: '12345' })
  assert.deepEqual(users.get('no_name'), { fullName: '', isVerified: true, isPrivate: undefined, userId: '' })
  assert.equal(users.has('handle_only'), false)
  // What a live post actually sent (2026-12-10): id and verified, no name.
  const live = lib.collectCommentUsers({ comments: [{ pk: '9', text: 'hi', user: { username: 'id_only', pk: '777', is_verified: false } }] }, new Map())
  assert.deepEqual(live.get('id_only'), { fullName: '', isVerified: false, isPrivate: undefined, userId: '777' })
  assert.deepEqual(lib.collectCommentUsers({ user: { username: 'pk_only', pk: '55' } }, new Map()).get('pk_only').userId, '55')
})

test('jsonBlobsFromHtml reads the comment data a page is served with, and only the blobs that matter', () => {
  const html = '<html><script type="application/json" data-sjs>{"a":{"user":{"username":"in.page","pk":"1","is_verified":true}}}</script>' +
    '<script type="application/json">{"no":"users"}</script><script type="application/json">{"username": broken</script>' +
    '<script>var x = {"username":"not.json.script"}</script></html>'
  const blobs = lib.jsonBlobsFromHtml(html)
  assert.equal(blobs.length, 1)
  const users = new Map()
  for (const b of blobs) lib.collectCommentUsers(b, users)
  assert.deepEqual([...users.keys()], ['in.page'])
  assert.deepEqual(lib.jsonBlobsFromHtml(''), [])
})

// ── profile-visit queue ──

test('queueFromProgress queues only leads the scrape created, once each', () => {
  const queue = { already: { lead_id: 1, post: 'OLD', status: 'done', queued_at: '2026-11-01T00:00:00.000Z' } }
  const progress = { creation: { results: [
    { username: '@New.One', status: 'created', leadId: 10 }, { username: 'dupe', status: 'duplicate', leadId: 11 },
    { username: 'broken', status: 'error' }, { username: 'already', status: 'created', leadId: 12 }, { username: 'no_id', status: 'created' },
  ] } }
  assert.equal(lib.queueFromProgress(queue, progress, 'POST1', new Date('2026-12-10T00:00:00Z')), 1)
  assert.deepEqual(queue['new.one'], { lead_id: 10, post: 'POST1', status: 'pending', queued_at: '2026-12-10T00:00:00.000Z' })
  assert.equal(queue.already.status, 'done')
  assert.deepEqual(Object.keys(queue).sort(), ['already', 'new.one'])
  assert.equal(lib.queueFromProgress(queue, null, 'POST1'), 0)
})

test('nextBios takes pending profiles only, newest first, never more than asked', () => {
  const queue = {
    a: { lead_id: 1, status: 'pending', queued_at: '2026-12-01T00:00:00.000Z' },
    b: { lead_id: 2, status: 'done', queued_at: '2026-12-09T00:00:00.000Z' },
    c: { lead_id: 3, status: 'pending', queued_at: '2026-12-09T00:00:00.000Z' },
    d: { lead_id: 4, status: 'failed', queued_at: '2026-12-09T00:00:00.000Z' },
    e: { lead_id: 5, status: 'pending', queued_at: '2026-12-05T00:00:00.000Z' },
  }
  assert.deepEqual(lib.nextBios(queue, 2).map(x => x.handle), ['c', 'e'])
  assert.deepEqual(lib.nextBios(queue, 30).map(x => x.handle), ['c', 'e', 'a'])
  assert.deepEqual(lib.nextBios(queue, 0), [])
})

test('jitter stays within 60–140 % of the base and never under a second', () => {
  assert.equal(lib.jitter(10000, () => 0), 6000)
  assert.equal(lib.jitter(10000, () => 1), 14000)
  assert.equal(lib.jitter(100, () => 0), 1000)
})

// ── the command itself (no browser is ever started by these) ──

const { spawnSync } = require('child_process')
const CLI = path.join(__dirname, '..', 'som', 'pages2scrape.js')
const run = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, P2S_ACCOUNT: '', BROWSER_SESSION_FILE: '', ...env } })

test('the command is in the repo (an update installs it) and explains itself without a browser', () => {
  assert.ok(fs.existsSync(CLI), 'som/pages2scrape.js must be a committed file: the first one was local only and an update removed it')
  const r = run(['--help'], { P2S_DATA_DIR: tmp() })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /--scrape --max=10/)
  assert.match(r.stdout, /--bios/)
})

test('the command refuses the restricted and the challenged account before it opens anything', () => {
  for (const account of ['heyiris.io', '@thediscoverpage_']) {
    for (const args of [[], ['--scrape'], ['--bios']]) {
      const dir = tmp()
      const r = run(args, { P2S_ACCOUNT: account, P2S_DATA_DIR: dir })
      assert.equal(r.status, 1, `${account} ${args}`)
      assert.match(r.stderr, /never used for scraping/)
      assert.deepEqual(fs.readdirSync(dir), [])
    }
  }
})

test('the command stops with a plain message when the account has no saved login', () => {
  const dir = tmp()
  const r = run([], { P2S_ACCOUNT: 'spare_account_with_no_login', P2S_DATA_DIR: dir })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /no saved login for @spare_account_with_no_login/)
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('--mark-done records posts in the ledger and keeps what is already there', () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'pages2scrape-ledger.json'), JSON.stringify({ OLD1: { user: 'a', date: '11-18', status: 'skipped', reason: 'news outlet', at: 'x' } }))
  const r = run(['--mark-done', 'NEW1', 'OLD1'], { P2S_DATA_DIR: dir })
  assert.equal(r.status, 0, r.stderr)
  const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'pages2scrape-ledger.json'), 'utf8'))
  assert.equal(ledger.NEW1.status, 'scraped')
  assert.equal(ledger.OLD1.status, 'skipped')
  assert.equal(ledger.OLD1.user, 'a')
})

test('an unknown option is refused, not ignored', () => {
  const r = run(['--scrapee'], { P2S_DATA_DIR: tmp() })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /unknown option/)
})
