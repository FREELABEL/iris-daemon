'use strict'
/**
 * #196684: Instagram capture finds its accounts (capture-accounts.py) and reports every run with
 * the capture's own reason (report-capture-runs.py). These run the real scripts against a local
 * fake API, so a crontab list or a vague "logged out, or…" cannot creep back.
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { execFileSync, execFile } = require('child_process')

const SOM = path.join(__dirname, '..', 'som')
const hasPy = (() => { try { execFileSync('python3', ['--version']); return true } catch { return false } })()

function server (handler) {
  return new Promise((resolve) => {
    const posts = []
    const s = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        if (req.method === 'POST') posts.push(JSON.parse(body))
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(handler(req)))
      })
    })
    s.listen(0, '127.0.0.1', () => resolve({ s, posts, url: `http://127.0.0.1:${s.address().port}` }))
  })
}

function run (script, args, env, cwd) {
  return new Promise((resolve) => {
    execFile('python3', ['-I', script, ...args], { env: { PATH: process.env.PATH, ...env }, cwd }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }))
  })
}

test('capture-accounts: accounts come from campaigns, kept only with a saved session here', { skip: !hasPy }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'som-'))
  fs.copyFileSync(path.join(SOM, 'capture-accounts.py'), path.join(dir, 'capture-accounts.py'))
  for (const a of ['one', 'two']) fs.writeFileSync(path.join(dir, `instagram-auth-${a}.json`), '{}')
  const api = await server(() => ({ data: [
    { id: 1, ig_account: 'one', bloq_id: 38, active: false }, { id: 2, ig_account: 'one', bloq_id: 38 }, { id: 3, ig_account: 'one', bloq_id: 922 },
    { id: 4, ig_account: 'two', bloq_id: 80 }, { id: 5, ig_account: 'two', bloq_id: 81, active: true },
    { id: 6, ig_account: 'elsewhere', bloq_id: 5 }, { id: 7, ig_account: null, bloq_id: 9 },
  ] }))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'))
  const r = await run(path.join(dir, 'capture-accounts.py'), [], { HOME: home, IRIS_FL_API_URL: api.url, HEYIRIS_TOKEN: 't' })
  api.s.close()
  assert.strictEqual(r.code, 0, r.stderr)
  assert.strictEqual(r.stdout.trim(), 'one:38,two:81', 'most-used board, or the active campaign\'s')
  assert.match(r.stderr, /@elsewhere skipped, no saved session/)
})

test('capture-accounts: an unreachable platform is a failure, never an empty list', { skip: !hasPy }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'))
  const r = await run(path.join(SOM, 'capture-accounts.py'), [], { HOME: home, IRIS_FL_API_URL: 'http://127.0.0.1:9', HEYIRIS_TOKEN: 't' })
  assert.strictEqual(r.code, 1)
})

test('report-capture-runs: ok accounts report counts; failed ones carry the capture\'s own reason', { skip: !hasPy }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'))
  fs.mkdirSync(path.join(home, '.iris/data'), { recursive: true })
  const now = new Date().toISOString()
  fs.writeFileSync(path.join(home, '.iris/data/reply-capture.jsonl'), JSON.stringify({ at: now, account: 'one', read: 12, stats: { created: 1, new_messages: 2, failed: 0 } }) + '\n')
  fs.writeFileSync(path.join(home, '.iris/data/reply-capture-failures.jsonl'), JSON.stringify({ at: now, account: 'two', status: 'logged out', detail: '@two: not logged in' }) + '\n')
  const api = await server(() => ({ success: true }))
  const start = String(Date.now() / 1000 - 60)
  const r = await run(path.join(SOM, 'report-capture-runs.py'), [start, '1'], { HOME: home, IRIS_FL_API_URL: api.url, IRIS_API_KEY: 't', CAPTURE_ACCOUNTS: 'one:38,two:80,three:9' })
  api.s.close()
  assert.strictEqual(r.code, 0, r.stderr)
  const by = Object.fromEntries(api.posts.map((p) => [p.collector, p]))
  assert.deepStrictEqual([by['ig-capture:one'].read, by['ig-capture:one'].written, by['ig-capture:one'].error], [12, 3, undefined])
  assert.strictEqual(by['ig-capture:two'].error, 'logged out: @two: not logged in')
  assert.match(by['ig-capture:three'].error, /stopped before reaching it/)
})

test('capture-replies.sh parses and no longer hardcodes accounts', () => {
  execFileSync('bash', ['-n', path.join(SOM, 'capture-replies.sh')])
  const s = fs.readFileSync(path.join(SOM, 'capture-replies.sh'), 'utf8')
  assert.ok(s.includes('capture-accounts.py'))
  assert.ok(!/CAPTURE_ACCOUNTS=["']?heyiris/.test(s))
})
