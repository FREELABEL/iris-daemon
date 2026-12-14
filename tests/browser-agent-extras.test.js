// See daemon/browser-agent-extras.js — `iris hive browser read|shot|steps|tabs` (#196662 B1).
const test = require('node:test')
const assert = require('node:assert')
const path = require('path')
const x = require('../daemon/browser-agent-extras')
const consent = require('../daemon/browser-job-consent')

const HOME = '/home/u'
const SESS = path.join(HOME, '.iris', 'sessions')

test('a site has every name its saved sign-in file may carry', () => {
  assert.deepStrictEqual(x.sessionNames('X'), ['x', 'twitter', 'x.com', 'twitter.com'])
  assert.deepStrictEqual(x.sessionNames('twitter'), ['x', 'twitter', 'x.com', 'twitter.com'])
  assert.deepStrictEqual(x.sessionNames('www.heb.com'), ['heb.com'])
})

test('a site name can never leave ~/.iris/sessions', () => {
  for (const bad of ['../../.ssh/id_rsa', '../x', 'a/b', '..', '.hidden', '', 'x y', 'a..b']) {
    assert.deepStrictEqual(x.sessionNames(bad), [], bad)
    const r = x.resolveSession({ config: { hive_browser: { site: bad } } }, { env: {}, home: HOME, exists: () => true })
    assert.strictEqual(r.file, null, bad)
  }
})

test('--as x finds twitter.json when that is the name it was saved under', () => {
  const have = new Set([path.join(SESS, 'twitter.json')])
  const r = x.resolveSession({ config: { hive_browser: { site: 'x' } } }, { env: {}, home: HOME, exists: (f) => have.has(f) })
  assert.deepStrictEqual(r, { file: path.join(SESS, 'twitter.json'), source: 'site' })
})

test('no saved sign-in: says which site was missing, runs signed out', () => {
  const r = x.resolveSession({ config: { hive_browser: { site: 'x' } } }, { env: {}, home: HOME, exists: () => false })
  assert.deepStrictEqual(r, { file: null, source: null, missing: 'x' })
})

test('the vault session the executor fetched wins (it used to be ignored by this lane)', () => {
  const task = { config: { env_vars: { BROWSER_SESSION_FILE: '/w/session-auth.json' }, hive_browser: { site: 'x' } } }
  assert.deepStrictEqual(x.resolveSession(task, { env: { BROWSER_SESSION_FILE: '/d.json' }, home: HOME, exists: () => true }), { file: '/w/session-auth.json', source: 'vault' })
  assert.strictEqual(x.resolveSession({ config: {} }, { env: { BROWSER_SESSION_FILE: '/d.json' }, home: HOME }).source, 'daemon')
})

test('screenshots of pages that may be signed in never go to the public CDN', () => {
  assert.strictEqual(x.shotIsPrivate({ config: { hive_browser: { url: 'https://example.com' } } }, null), false)
  assert.strictEqual(x.shotIsPrivate({ config: { hive_browser: { url: 'https://x.com/a/status/1' } } }, null), true, 'a sign-in site')
  assert.strictEqual(x.shotIsPrivate({ config: { hive_browser: { url: 'https://mobile.x.com/' } } }, null), true, 'its subdomain')
  assert.strictEqual(x.shotIsPrivate({ config: { hive_browser: { url: 'https://example.com', site: 'heb.com' } } }, null), true, '--as')
  assert.strictEqual(x.shotIsPrivate({ config: { hive_browser: { url: 'https://example.com' } } }, 'vault'), true, 'a sign-in was seeded')
  assert.strictEqual(x.shotIsPrivate({ config: { hive_browser: { url: 'https://example.com', private: true } } }, null), true, '--private')
})

function shotTask (url, extra = {}) {
  return { config: { hive_browser: { mode: 'shot', url, screenshot: true, ...extra } } }
}

test('a public page is uploaded; a signed-in one rides back in the result only', async () => {
  const bytes = Buffer.from('jpegbytes')
  let uploaded = 0
  const upload = async () => { uploaded++; return [{ filename: 'iris-shot.jpg', url: 'https://cdn/x.jpg' }] }
  const io = { workspaceDir: '/w', exists: () => true, readFile: () => bytes, upload }

  const pub = await x.collectData(shotTask('https://example.com'), { ...io, session: { source: null } })
  assert.deepStrictEqual(pub.screenshot, { private: false, url: 'https://cdn/x.jpg' })
  assert.strictEqual(uploaded, 1)

  const priv = await x.collectData(shotTask('https://x.com/a'), { ...io, session: { source: 'site' } })
  assert.strictEqual(priv.screenshot.private, true)
  assert.strictEqual(priv.screenshot.base64, bytes.toString('base64'))
  assert.strictEqual(uploaded, 1, 'the signed-in screenshot was not uploaded')
})

test('a patient-data job sends no screenshot at all', async () => {
  let uploaded = 0
  const d = await x.collectData(shotTask('https://example.com'), { workspaceDir: '/w', phi: true, exists: () => true, readFile: () => Buffer.from('a'), upload: async () => { uploaded++; return [] } })
  assert.match(d.screenshot.error, /kept on the machine/)
  assert.strictEqual(d.screenshot.base64, undefined)
  assert.strictEqual(uploaded, 0)
})

test('the screenshot command uses an absolute path in the task workspace', () => {
  assert.deepStrictEqual(x.screenshotPlan(shotTask('https://e.com'), '/w/t1'), { file: '/w/t1/iris-shot.jpg', command: 'screenshot "/w/t1/iris-shot.jpg"' })
  assert.match(x.screenshotPlan(shotTask('https://e.com', { screenshot: 'full' }), '/w').command, /^screenshot --full /)
  assert.strictEqual(x.screenshotPlan({ config: { hive_browser: { mode: 'read' } } }, '/w'), null)
})

test('a task that is not from `iris hive browser` carries no extra data', async () => {
  assert.strictEqual(await x.collectData({ config: {} }, { workspaceDir: '/w' }), null)
})

test('the Mac notice says "Browser: read x.com" and shows the steps', () => {
  const job = consent.describeJob({ type: 'browser_agent', prompt: 'open https://x.com/a\nread', config: { hive_browser: { mode: 'read', url: 'https://www.x.com/a', site: 'x' } } })
  assert.strictEqual(job.title, 'IRIS · Browser: read x.com (signed in as x)')
  assert.match(job.message, /^open https:\/\/x.com\/a read/)
  assert.strictEqual(consent.describeJob({ type: 'browser_agent', prompt: 'tab list' }).title, 'IRIS · Browser agent')
})

test('the sign-in is seeded after the first open, wherever it is, and that open runs again', () => {
  const seed = ['cookies set --curl "/w/c.json"']
  assert.deepStrictEqual(x.seedOrder(['open https://x.com', 'read'], seed), ['open https://x.com', seed[0], 'open https://x.com', 'read'])
  assert.deepStrictEqual(x.seedOrder(['eval -b AA', 'tab t2', 'open https://x.com', 'read'], seed),
    ['eval -b AA', 'tab t2', 'open https://x.com', seed[0], 'open https://x.com', 'read'])
  const noOpen = ['tab list']
  assert.strictEqual(x.seedOrder(noOpen, seed), noOpen, 'nothing to borrow: unchanged')
  const cmds = ['open https://e.com']
  assert.strictEqual(x.seedOrder(cmds, []), cmds)
})
