'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { placeSentFiles } = require('../lib/sent-files')

function setup (rows, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sent-files-'))
  const inboxDir = path.join(root, 'inbox'); const ws = path.join(root, 'ws')
  fs.mkdirSync(inboxDir); fs.mkdirSync(ws)
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(inboxDir, name), body)
  fs.writeFileSync(require('../lib/hive-inbox-store').manifestPath(inboxDir), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  fs.writeFileSync(path.join(root, 'secret.txt'), 'secret')
  return { inboxDir, ws, root }
}
const job = (...sent) => ({ config: { sent_files: sent } })

test('a file that arrived is in the agent folder under its own name', () => {
  const s = setup([{ task_id: 't1', type: 'file', file: '2026_notes.txt' }], { '2026_notes.txt': 'hello' })
  assert.deepStrictEqual(placeSentFiles(job({ task_id: 't1', name: 'my notes.txt' }), s.ws, s), ['my notes.txt'])
  assert.strictEqual(fs.readFileSync(path.join(s.ws, 'my notes.txt'), 'utf8'), 'hello')
})

test('a file that did not arrive stops the job and is named', () => {
  const s = setup([{ task_id: 't2', type: 'message', file: 'm.txt' }], { 'm.txt': 'x' })
  assert.throws(() => placeSentFiles(job({ task_id: 't1', name: 'a.pdf' }), s.ws, s), /a\.pdf did not arrive on this computer/)
  // A message is not a file, even with the right id.
  assert.throws(() => placeSentFiles(job({ task_id: 't2', name: 'a.pdf' }), s.ws, s), /did not arrive/)
})

test('a job cannot read outside the inbox or write outside its folder', () => {
  const s = setup([{ task_id: 't1', type: 'file', file: '../secret.txt' }, { task_id: 't3', type: 'file', file: 'ok.txt' }], { 'ok.txt': 'ok' })
  assert.throws(() => placeSentFiles(job({ task_id: 't1', name: 'x' }), s.ws, s), /did not arrive/)
  assert.deepStrictEqual(placeSentFiles(job({ task_id: 't3', name: '../../.ssh/authorized_keys' }), s.ws, s), ['authorized_keys'])
  assert.deepStrictEqual(fs.readdirSync(s.ws), ['authorized_keys'])
  // Never over something already there.
  assert.throws(() => placeSentFiles(job({ task_id: 't3', name: 'authorized_keys' }), s.ws, s))
})

test('a job without files is untouched, and too many are refused', () => {
  assert.deepStrictEqual(placeSentFiles({}, '/nowhere'), [])
  assert.throws(() => placeSentFiles(job(...Array(11).fill({ task_id: 't', name: 'a' })), '/nowhere'), /Only 10 files/)
})
