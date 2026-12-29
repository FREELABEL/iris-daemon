'use strict'
/**
 * What an agent task hands back (#198106). Runs the real spawn path against a stand-in `iris` in a
 * throwaway home: the answer must come back as written, apart from the log lines beside it.
 */
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { TaskExecutor } = require('../daemon/task-executor')

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-out-'))
const realHome = process.env.HOME
const bin = path.join(home, '.iris', 'bin', 'iris')

before(() => {
  process.env.HOME = home
  fs.mkdirSync(path.dirname(bin), { recursive: true })
})
after(() => {
  process.env.HOME = realHome
  fs.rmSync(home, { recursive: true, force: true })
})

const standIn = (body) => fs.writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
const run = (lines = []) => new TaskExecutor({}, {}).runRuntimeProcess(
  { id: 'task-out-1', type: 'custom', prompt: 'hello' }, 'opencode', { projectDir: home }, lines)

test('paragraphs and lists come back as written, log lines apart', { skip: process.platform === 'win32' }, async () => {
  standIn("echo '> build · iris-ai' >&2\nprintf 'First.\\n\\nSecond.\\n\\n- one\\n- two\\n'")
  const r = await run()
  assert.equal(r.exitCode, 0)
  assert.equal(r.stdout, 'First.\n\nSecond.\n\n- one\n- two')
  assert.equal(r.stderr, '> build · iris-ai')
})

test('the merged output older callers read is unchanged', { skip: process.platform === 'win32' }, async () => {
  standIn("printf 'First.\\n\\nSecond.\\n'")
  const lines = []
  await run(lines)
  assert.deepEqual(lines, ['First.', 'Second.'])
})

test('a failed run keeps both streams and its exit code', { skip: process.platform === 'win32' }, async () => {
  standIn("echo partial\necho 'no such model' >&2\nexit 3")
  await assert.rejects(run(), (err) => {
    assert.equal(err.exitCode, 3)
    assert.equal(err.stdout, 'partial')
    assert.equal(err.stderr, 'no such model')
    return /exited with code 3/.test(err.message)
  })
})
