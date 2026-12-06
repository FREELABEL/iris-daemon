// Epic #195776: the daemon keeps a shared machine's projects on its disk by running
// `iris hive space sync <this node> --json` — the CLI is the one implementation.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { runOnce, spaceRoot } = require('../lib/space-sync')

// A stand-in `iris`: logs its argv and prints what the real `hive space sync --json` prints.
function fakeIris ({ exitCode = 0, out } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sps-'))
  const bin = path.join(dir, 'iris')
  const log = path.join(dir, 'calls.log')
  fs.writeFileSync(bin, `#!/bin/sh\necho "$@" >> '${log}'\necho '${out}'\nexit ${exitCode}\n`)
  fs.chmodSync(bin, 0o755)
  return { bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) }
}

const body = (o) => JSON.stringify({ machine: 'n1', root: '/home/x/iris-space', pulled: [], removed: [], foreign: [], ...o })

test('runs the sync for THIS node by id, so the CLI never guesses which machine it is on', async () => {
  const iris = fakeIris({ out: body({ pulled: [{ bloq_id: 722, dir: 'mia-722', ok: true, written: 3, kept: 0 }] }) })
  const r = await runOnce({ nodeId: 'node-uuid-1', irisBin: iris.bin, root: '/home/x/iris-space' })
  assert.deepStrictEqual(iris.calls(), ['hive space sync node-uuid-1 --dir /home/x/iris-space --json'])
  assert.strictEqual(r.ok, true)
  assert.strictEqual(r.projects, 1)
  assert.deepStrictEqual(r.removed, [])
})

test('reports the projects it took off the disk', async () => {
  const iris = fakeIris({ out: body({ removed: [{ dir: 'unshared-9', bloq_id: 9 }] }) })
  const r = await runOnce({ nodeId: 'n1', irisBin: iris.bin })
  assert.deepStrictEqual(r.removed, [9])
  assert.strictEqual(r.ok, true)
})

test('a project that could not be pulled is a failure, named — even though the CLI exits 1', async () => {
  const iris = fakeIris({ exitCode: 1, out: body({ pulled: [{ bloq_id: 5, dir: 'p-5', ok: false, written: 0, kept: 0 }] }) })
  const r = await runOnce({ nodeId: 'n1', irisBin: iris.bin })
  assert.strictEqual(r.ok, false)
  assert.deepStrictEqual(r.failed, [5])
})

test('an older CLI without `hive space sync` is a failure with its message, not a crash', async () => {
  const iris = fakeIris({ exitCode: 1, out: 'Unknown command: sync' })
  const r = await runOnce({ nodeId: 'n1', irisBin: iris.bin })
  assert.strictEqual(r.ok, false)
  assert.ok(r.error)
})

test('does nothing before the node is registered, or without a CLI', async () => {
  const iris = fakeIris({ out: body() })
  assert.strictEqual((await runOnce({ nodeId: null, irisBin: iris.bin })).skipped, 'not registered yet')
  assert.strictEqual((await runOnce({ nodeId: 'n1', irisBin: null })).skipped, 'IRIS CLI not found')
  assert.deepStrictEqual(iris.calls(), [])
})

test('#195844: the folder it deletes in is pinned by the daemon — $IRIS_SPACE_HOME only when absolute', () => {
  assert.strictEqual(spaceRoot({}, '/data/home'), '/data/home/iris-space')
  assert.strictEqual(spaceRoot({ IRIS_SPACE_HOME: '/data/home/iris-space' }, '/h'), '/data/home/iris-space')
  assert.strictEqual(spaceRoot({ IRIS_SPACE_HOME: 'relative/elsewhere' }, '/h'), '/h/iris-space')
})

test('writes ~/.iris/shared-folders: the listed projects on disk, one absolute path per line; a removed one drops out', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sps-root-'))
  const shared = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sps-home-')), '.iris', 'shared-folders')
  for (const d of ['mia-722', 'ops-9']) fs.mkdirSync(path.join(root, d))
  let iris = fakeIris({ out: body({ root, pulled: [{ bloq_id: 722, dir: 'mia-722', ok: true }, { bloq_id: 9, dir: 'ops-9', ok: false }, { bloq_id: 5, dir: 'never-pulled-5', ok: false }] }) })
  let r = await runOnce({ nodeId: 'n1', irisBin: iris.bin, root, sharedFile: shared })
  assert.strictEqual(r.folders, 2)
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), `${path.join(root, 'mia-722')}\n${path.join(root, 'ops-9')}\n`)
  assert.strictEqual(fs.statSync(shared).mode & 0o777, 0o600)
  iris = fakeIris({ out: body({ root, pulled: [{ bloq_id: 722, dir: 'mia-722', ok: true }], removed: [{ dir: 'ops-9', bloq_id: 9 }] }) })
  r = await runOnce({ nodeId: 'n1', irisBin: iris.bin, root, sharedFile: shared })
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), `${path.join(root, 'mia-722')}\n`)
  // a failed run (no parseable output) leaves the file as it was
  iris = fakeIris({ exitCode: 1, out: 'boom' })
  await runOnce({ nodeId: 'n1', irisBin: iris.bin, root, sharedFile: shared })
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), `${path.join(root, 'mia-722')}\n`)
})
