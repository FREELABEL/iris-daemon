'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { findInManifest, inboxResult } = require('../lib/hive-inbox-delivery')

// #194930 — the server keeps an inbox message until this daemon confirms it, and offers it again
// when it never heard back. Redelivery must not write a second row, and "completed" (which the
// sender sees as `delivered`) must mean the message is really in the inbox.

test('a redelivered task is found in the manifest by task id', () => {
  const raw = [
    JSON.stringify({ id: 'a', task_id: 'tsk_1', file: 'x.txt' }),
    'not json',
    JSON.stringify({ id: 'b', task_id: 'tsk_2', file: 'y.txt' }),
  ].join('\n')
  assert.strictEqual(findInManifest(raw, 'tsk_2').id, 'b')
  assert.strictEqual(findInManifest(raw, 'tsk_3'), null)
  assert.strictEqual(findInManifest(raw, null), null)
  assert.strictEqual(findInManifest('', 'tsk_1'), null)
})

test('completed only when the message is in the inbox', () => {
  assert.strictEqual(inboxResult({ entry: { id: 'a' }, senderName: 'mac' }).status, 'completed')
  assert.match(inboxResult({ entry: { id: 'a', duplicate: true }, senderName: 'mac' }).output, /Already in the inbox/)
  const failed = inboxResult({ entry: null, error: 'EACCES', senderName: 'mac' })
  assert.strictEqual(failed.status, 'failed')
  assert.match(failed.error, /Not saved to the Hive inbox: EACCES/)
  assert.strictEqual(inboxResult({ entry: undefined, senderName: 'mac' }).status, 'failed')
})

test('wired: the executor dedupes, records the sending account, and reports the real outcome', () => {
  const EXEC = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'task-executor.js'), 'utf8')
  assert.match(EXEC, /findInManifest\(fs\.readFileSync\(manifestPath, 'utf-8'\), task\.id\)/)
  assert.match(EXEC, /from_user: config\.sender_account \|\| null/)
  assert.match(EXEC, /inboxResult\(\{ entry: inboxEntry, error: inboxError, senderName \}\)/)
})

test('_saveToHiveInbox returns the existing row instead of writing a second one', async () => {
  const os = require('os')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-'))
  const realHome = os.homedir
  os.homedir = () => home
  try {
    const { TaskExecutor } = require('../daemon/task-executor')
    const ex = Object.create(TaskExecutor.prototype)
    const task = { id: 'tsk_dup', prompt: 'hello', config: { hive_inbox: true, inbox_type: 'message', sender_name: 'mac', sender_account: 'A Person <a@example.test>' } }
    const first = await ex._saveToHiveInbox(task)
    const second = await ex._saveToHiveInbox(task)
    const rows = fs.readFileSync(path.join(home, '.iris', 'hive', 'inbox', '.manifest.jsonl'), 'utf8').trim().split('\n')
    assert.strictEqual(rows.length, 1)
    assert.strictEqual(first.from_user, 'A Person <a@example.test>')
    assert.strictEqual(second.duplicate, true)
    assert.strictEqual(second.id, first.id)
  } finally {
    os.homedir = realHome
    fs.rmSync(home, { recursive: true, force: true })
  }
})
