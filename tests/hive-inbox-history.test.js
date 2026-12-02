'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const store = require('../lib/hive-inbox-store')

// #195014 — a person reinstalled and updated the daemon and believed every Hive message was gone.
// DONE WHEN: messages survive the update swap and a reinstall; a wiped store comes back from the
// server's history; clear archives (restorable 30 days) instead of deleting.

function withHome (fn) {
  return async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-hist-'))
    const realHome = os.homedir
    os.homedir = () => home
    try {
      await fn(home)
    } finally {
      os.homedir = realHome
      fs.rmSync(home, { recursive: true, force: true })
    }
  }
}

function executor () {
  const { TaskExecutor } = require('../daemon/task-executor')
  return Object.create(TaskExecutor.prototype)
}

async function populate (n) {
  const ex = executor()
  const saved = []
  for (let i = 1; i <= n; i++) {
    saved.push(await ex._saveToHiveInbox({
      id: `tsk_${i}`,
      prompt: `message ${i}`,
      config: { hive_inbox: true, inbox_type: 'message', sender_name: 'peer-mac', sender_account: 'A Person <a@example.test>' },
    }))
  }
  return saved
}

/** A fake install tree like the updater's: ~/.iris/bridge with code in it. */
function installTree (home, name, marker) {
  const dir = path.join(home, '.iris', name)
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'daemon.js'), `// ${marker}\n`)
  return dir
}

/** The fake server: GET history in pages, POST archive. */
function fakeCloud (messages, { pageSize = 2 } = {}) {
  const calls = []
  return {
    calls,
    async get (url) {
      calls.push(['GET', url])
      const after = Number(new URL(url, 'http://x').searchParams.get('after') || 0)
      const rest = messages.filter((m) => Number(m.id) > after)
      const page = rest.slice(0, pageSize)
      return { messages: page, next_after: rest.length > pageSize ? page[page.length - 1].id : null }
    },
    async post (url, body) {
      calls.push(['POST', url, body])
      return { archived: (body.task_ids || []).length }
    },
  }
}

function serverCopy (rows) {
  return rows.map((r, i) => ({
    id: String(i + 1),
    task_id: r.task_id,
    type: 'message',
    body: fs.readFileSync(path.join(store.inboxDir(), r.file), 'utf8').trim(),
    sender: { machine: r.from_node, account: r.from_user },
    created_at: r.received_at,
    delivered_at: r.received_at,
    read_at: null,
    archived_at: null,
    meta: {},
  }))
}

test('the inbox lives outside every install folder, and refuses to live inside one', withHome(async (home) => {
  const dir = store.inboxDir()
  assert.strictEqual(dir, path.join(home, '.iris', 'hive', 'inbox'))
  const roots = store.installRoots(home)
  for (const r of [path.join(home, '.iris', 'bridge'), path.join(home, '.iris', 'bridge.prev'), path.join(home, '.iris', 'bridge.next'), path.join(home, '.iris', 'daemon')]) {
    assert.ok(roots.includes(r), `${r} is an install root`)
    assert.ok(!store.isInside(dir, r), `${dir} is not inside ${r}`)
  }
  assert.doesNotThrow(() => store.assertOutsideInstall(dir, roots))
  assert.throws(() => store.assertOutsideInstall(path.join(home, '.iris', 'bridge', 'hive', 'inbox'), roots), /inside the install folder/)
  // The bridge's read API and the executor use the same folder.
  const BRIDGE = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8')
  assert.match(BRIDGE, /const HIVE_INBOX_DIR = hiveInboxStore\.inboxDir\(process\.env\.HOME\)/)
  const EXEC = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'task-executor.js'), 'utf8')
  assert.match(EXEC, /assertOutsideInstall\(inboxStore\.inboxDir\(\), inboxStore\.installRoots\(\)\)/)
}))

test('every message survives the update swap (bridge -> bridge.prev, bridge.next -> bridge) and a reinstall', withHome(async (home) => {
  installTree(home, 'bridge', 'old version')
  const saved = await populate(6)
  const before = store.readManifest(store.inboxDir())
  assert.strictEqual(before.length, 6)

  // The updater's swap (iris daemon update): one previous version kept.
  const iris = path.join(home, '.iris')
  installTree(home, 'bridge.next', 'new version')
  fs.rmSync(path.join(iris, 'bridge.prev'), { recursive: true, force: true })
  fs.renameSync(path.join(iris, 'bridge'), path.join(iris, 'bridge.prev'))
  fs.renameSync(path.join(iris, 'bridge.next'), path.join(iris, 'bridge'))
  // The next update drops bridge.prev.
  fs.rmSync(path.join(iris, 'bridge.prev'), { recursive: true, force: true })

  // A reinstall: install.sh deletes the code folder and clones again.
  fs.rmSync(path.join(iris, 'bridge'), { recursive: true, force: true })
  fs.rmSync(path.join(iris, 'daemon'), { recursive: true, force: true })
  installTree(home, 'bridge', 'reinstalled')

  const after = store.readManifest(store.inboxDir())
  assert.deepStrictEqual(after.map((r) => r.task_id), saved.map((r) => r.task_id))
  for (const r of after) {
    assert.ok(fs.existsSync(path.join(store.inboxDir(), r.file)), `${r.file} is still there`)
  }
  // And the daemon's own housekeeping keeps them: messages are not removed for their age.
  const old = store.readManifest(store.inboxDir()).map((r) => ({ ...r, received_at: new Date(Date.now() - 400 * 86400000).toISOString() }))
  store.writeManifest(store.inboxDir(), old)
  executor()._pruneHiveInbox(store.inboxDir())
  assert.strictEqual(store.readManifest(store.inboxDir()).length, 6)
}))

test('a wiped ~/.iris (or a new install on this node) gets its history back from the server', withHome(async (home) => {
  await populate(5)
  const server = serverCopy(store.readManifest(store.inboxDir()))
  server[1].read_at = new Date().toISOString()

  // uninstall --purge, then install again.
  fs.rmSync(path.join(home, '.iris'), { recursive: true, force: true })
  assert.strictEqual(store.readManifest(store.inboxDir()).length, 0)

  const cloud = fakeCloud(server)
  const r = await store.syncFromServer(cloud, store.inboxDir())
  assert.strictEqual(r.error, null)
  assert.strictEqual(r.added, 5)
  assert.strictEqual(r.pages, 3, 'paged with the server cursor')

  const rows = store.readManifest(store.inboxDir())
  assert.deepStrictEqual(rows.map((x) => x.task_id), ['tsk_1', 'tsk_2', 'tsk_3', 'tsk_4', 'tsk_5'])
  assert.strictEqual(rows[1].read, true)
  assert.strictEqual(fs.readFileSync(path.join(store.inboxDir(), rows[2].file), 'utf8').trim(), 'message 3')

  // Again: nothing doubles.
  const again = await store.syncFromServer(fakeCloud(server), store.inboxDir())
  assert.strictEqual(again.added, 0)
  assert.strictEqual(store.readManifest(store.inboxDir()).length, 5)

  // A redelivery of a restored message is recognised, not saved twice.
  const dup = await executor()._saveToHiveInbox({ id: 'tsk_3', prompt: 'message 3', config: { hive_inbox: true, inbox_type: 'message', sender_name: 'peer-mac' } })
  assert.strictEqual(dup.duplicate, true)
}))

test('a sync merges into an inbox that already has messages, and an unreachable server changes nothing', withHome(async () => {
  await populate(2)
  const local = store.readManifest(store.inboxDir())
  const server = serverCopy(local).concat([{ id: '3', task_id: 'tsk_only_on_server', type: 'message', body: 'missed while reinstalling', sender: { machine: 'x' }, created_at: new Date().toISOString(), meta: {} }])
  const r = await store.syncFromServer(fakeCloud(server), store.inboxDir())
  assert.strictEqual(r.added, 1)
  assert.strictEqual(store.readManifest(store.inboxDir()).length, 3)

  const down = { get: async () => { throw new Error('ECONNREFUSED') }, post: async () => { throw new Error('ECONNREFUSED') } }
  const r2 = await store.syncFromServer(down, store.inboxDir())
  assert.match(r2.error, /ECONNREFUSED/)
  assert.strictEqual(store.readManifest(store.inboxDir()).length, 3)
}))

test('clear archives instead of deleting, restore brings it back within 30 days, and history keeps it cleared', withHome(async () => {
  await populate(3)
  const dir = store.inboxDir()

  const cleared = store.archive(dir, { all: true })
  assert.strictEqual(cleared.length, 3)
  assert.strictEqual(store.list(dir).length, 0, 'cleared from view')
  assert.strictEqual(store.readManifest(dir).length, 3, 'nothing deleted')
  for (const r of store.readManifest(dir)) assert.ok(fs.existsSync(path.join(dir, r.file)))

  const restored = store.restore(dir, { all: true })
  assert.strictEqual(restored.length, 3)
  assert.strictEqual(store.list(dir).length, 3)

  // Archived 31 days ago: past the restore window, removed by housekeeping (the server keeps it).
  store.archive(dir, { taskIds: ['tsk_1'] }, new Date(Date.now() - 31 * 86400000))
  assert.strictEqual(store.restore(dir, { taskIds: ['tsk_1'] }).length, 0, 'too old to restore locally')
  assert.deepStrictEqual(store.prune(dir), { removed: 1, payloads: 0 })
  assert.deepStrictEqual(store.readManifest(dir).map((r) => r.task_id), ['tsk_2', 'tsk_3'])

  // A clear made while offline is pushed to the server on the next sync.
  store.archive(dir, { taskIds: ['tsk_2'] })
  const server = [
    { id: '2', task_id: 'tsk_2', type: 'message', body: 'message 2', created_at: new Date().toISOString(), archived_at: null, meta: {} },
    { id: '3', task_id: 'tsk_3', type: 'message', body: 'message 3', created_at: new Date().toISOString(), archived_at: new Date().toISOString(), meta: {} },
  ]
  const cloud = fakeCloud(server)
  const r = await store.syncFromServer(cloud, dir)
  assert.strictEqual(r.pushedArchives, 1)
  assert.deepStrictEqual(cloud.calls.find((c) => c[0] === 'POST'), ['POST', '/api/v6/node-agent/inbox/archive', { task_ids: ['tsk_2'] }])
  // ...and one cleared elsewhere (the CLI, the Desktop app) is cleared here too.
  assert.ok(store.readManifest(dir).find((x) => x.task_id === 'tsk_3').archived_at)
}))

test('a read burn-after-read message is never restored, and an old file keeps its row', withHome(async () => {
  const dir = store.inboxDir()
  const r = store.mergeServerHistory(dir, [
    { id: '1', task_id: 't1', type: 'message', body: '', read_at: new Date().toISOString(), meta: { burn: true, burned: true } },
    { id: '2', task_id: 't2', type: 'file', body: 'the deck', meta: { file_name: 'deck.pdf' }, created_at: new Date().toISOString() },
  ])
  assert.strictEqual(r.added, 1)
  assert.strictEqual(r.skipped, 1)
  const [row] = store.readManifest(dir)
  assert.strictEqual(row.type, 'text')
  assert.match(fs.readFileSync(path.join(dir, row.file), 'utf8'), /deck\.pdf — restored from history/)

  // A received file past 14 days loses its bytes, never its row.
  fs.writeFileSync(path.join(dir, 'big.bin'), 'x')
  const rows = store.readManifest(dir).concat([{ id: 'f', task_id: 'tf', type: 'file', file: 'big.bin', received_at: new Date(Date.now() - 15 * 86400000).toISOString() }])
  store.writeManifest(dir, rows)
  assert.deepStrictEqual(store.prune(dir), { removed: 0, payloads: 1 })
  assert.ok(!fs.existsSync(path.join(dir, 'big.bin')))
  assert.strictEqual(store.readManifest(dir).find((x) => x.id === 'f').payload_pruned, true)
}))

test('wired: the daemon re-syncs at start, and the bridge clears by archiving', () => {
  const DAEMON = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'index.js'), 'utf8')
  assert.match(DAEMON, /this\._syncHiveInbox\(\)\.catch/)
  assert.match(DAEMON, /store\.syncFromServer\(this\.cloud, dir\)/)
  const BRIDGE = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8')
  assert.match(BRIDGE, /app\.post\('\/hive\/inbox\/clear'/)
  assert.match(BRIDGE, /hiveInboxStore\.archive\(HIVE_INBOX_DIR, which\)/)
  assert.match(BRIDGE, /app\.post\('\/hive\/inbox\/restore'/)
  assert.doesNotMatch(BRIDGE, /unlinkSync\(HIVE_INBOX_MANIFEST\)/)
})
