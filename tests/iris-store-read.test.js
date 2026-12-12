'use strict'
/**
 * When macOS refuses the daemon Mail or Messages, IRIS Desktop reads them under its own Full Disk
 * Access (2026-12-11, "how come I have to do all this weird hacky work just to read my Apple Mail").
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const { queryViaIris, mailBodyViaIris, deniedEverywhere, IrisReadUnavailable } = require('../lib/iris-store-read')

function engine (handler) {
  return new Promise((resolve) => {
    const seen = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        seen.push({ url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null })
        const [status, out] = handler(req.url, body ? JSON.parse(body) : null)
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(out))
      })
    })
    server.listen(0, '127.0.0.1', () => {
      const e = { base: `http://127.0.0.1:${server.address().port}`, authorization: 'Basic eDp5' }
      resolve({ e, seen, close: () => server.close() })
    })
  })
}

test('the statement goes to IRIS with the engine password, and its rows come back', async () => {
  const s = await engine(() => [200, { ok: true, rows: [{ id: 1 }] }])
  try {
    const rows = await queryViaIris('mail', 'SELECT 1', { engines: [s.e] })
    assert.deepEqual(rows, [{ id: 1 }])
    assert.deepEqual(s.seen[0], { url: '/iris/local-store/query', auth: 'Basic eDp5', body: { store: 'mail', sql: 'SELECT 1' } })
  } finally { s.close() }
})

test('an IRIS too old for the route, then one that has it: the second answers', async () => {
  const old = await engine(() => [404, { error: 'not found' }])
  const now = await engine(() => [200, { ok: true, rows: [] }])
  try {
    assert.deepEqual(await queryViaIris('imessage', 'SELECT 1', { engines: [old.e, now.e] }), [])
  } finally { old.close(); now.close() }
})

test('IRIS without Full Disk Access either, or not running: unavailable, and says why', async () => {
  const denied = await engine(() => [403, { ok: false, denied: true, error: "IRIS doesn't have Full Disk Access on this Mac" }])
  try {
    await assert.rejects(queryViaIris('mail', 'SELECT 1', { engines: [denied.e] }), (e) => e instanceof IrisReadUnavailable && /Full Disk Access/.test(e.message))
  } finally { denied.close() }
  await assert.rejects(queryViaIris('mail', 'SELECT 1', { engines: [] }), /IRIS Desktop is not running/)
  // The person still gets the daemon's own fix, plus the easier one.
  const msg = deniedEverywhere('No permission to read Mail — grant Full Disk Access to node', new IrisReadUnavailable('IRIS Desktop is not running')).message
  assert.match(msg, /^No permission to read Mail/)
  assert.match(msg, /Opening IRIS Desktop also works/)
})

test('a message body comes back as the .emlx bytes', async () => {
  const s = await engine(() => [200, { ok: true, emlx: Buffer.from('12\nSubject: hi\n').toString('base64'), path: '/x/1.emlx', partial: false }])
  try {
    const got = await mailBodyViaIris(1, 'imap://U/INBOX', { engines: [s.e] })
    assert.equal(got.raw.toString(), '12\nSubject: hi\n')
    assert.deepEqual(s.seen[0].body, { rowid: 1, mailbox: 'imap://U/INBOX' })
  } finally { s.close() }
})
