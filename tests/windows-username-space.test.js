// #195046 — `iris hive run` failed on every Windows node whose username has a space.
//
// The daemon runs the command as `cmd.exe /d /s /c <trailing>`, with
// windowsVerbatimArguments, so <trailing> reaches cmd.exe exactly as we spell it.
// /s means: strip the FIRST and LAST quote character of <trailing>, then run the
// rest as a command line. The script path was wrapped in ONE pair of quotes, so /s
// removed the only quotes there were and cmd.exe saw
//     C:\Users\First Last\.iris\...\task-script.cmd
// unquoted — and answered "'C:\Users\First' is not recognized". Every command,
// exit 1, 0 ms, before anything the operator typed had run.
//
// Windows is the platform we cannot run here, so this test models cmd.exe's /s
// rule and its first-token rule, checks the model against the shape of the
// reported failure, and then asserts the plan survives it.

const test = require('node:test')
const assert = require('node:assert')
const { scriptFor, shellFor } = require('../lib/shell-for-platform')

// What cmd.exe does with the text after `/s /c`.
function cmdSlashS (trailing) {
  const first = trailing.indexOf('"')
  const last = trailing.lastIndexOf('"')
  if (first === -1 || first === last) return trailing
  return trailing.slice(0, first) + trailing.slice(first + 1, last) + trailing.slice(last + 1)
}

// The program cmd.exe then tries to run: a quoted token, or up to the first space.
function programOf (commandLine) {
  const s = commandLine.trimStart()
  if (s.startsWith('"')) {
    const end = s.indexOf('"', 1)
    return end === -1 ? s.slice(1) : s.slice(1, end)
  }
  return s.split(/\s/)[0]
}

const PROFILES = [
  'C:\\Users\\First Last',
  "C:\\Users\\Ann O'Neil (Work)",
  'C:\\Users\\A  B'
]

test('the model reproduces the reported failure for the OLD single-quoted plan', () => {
  // If the model could not reproduce the bug, it could not prove the fix.
  const p = 'C:\\Users\\First Last\\.iris\\ws\\task-script.cmd'
  assert.strictEqual(programOf(cmdSlashS(`"${p}"`)), 'C:\\Users\\First')
})

for (const profile of PROFILES) {
  test(`hive run script under "${profile}" runs the whole path, not a fragment`, () => {
    const ws = `${profile}\\.iris\\workspaces\\task-1`
    const s = scriptFor(ws, 'hostname', 'win32')
    assert.ok(s.scriptPath.startsWith(profile), 'script lives in the workspace')
    assert.deepStrictEqual(s.args.slice(0, 3), ['/d', '/s', '/c'])
    assert.strictEqual(s.spawnOptions.windowsVerbatimArguments, true,
      'without verbatim, node re-escapes our quotes and cmd.exe gets something else')
    const trailing = s.args[s.args.length - 1]
    assert.strictEqual(programOf(cmdSlashS(trailing)), s.scriptPath,
      'cmd.exe must be handed the full script path as ONE program token')
  })
}

test('the free-form shell path is unchanged: /s strips one layer, the command survives', () => {
  const cmd = 'cd "C:\\Users\\First Last" && hostname'
  const { args } = shellFor(cmd, 'win32')
  assert.strictEqual(cmdSlashS(args[args.length - 1]), cmd)
})

// ---------------------------------------------------------------------------
// execute_file: a .cmd/.bat already on the node, run through interpreterFor().
// The old call site spread [...interp.args, scriptPath, ...extra] without
// verbatim args, so node quoted the path once and /s stripped that pair — the
// same split as above, on a different task type.
// ---------------------------------------------------------------------------

const { interpreterFor, fileInvocationFor } = require('../lib/shell-for-platform')

// What node (MSVCRT rules, no verbatim) puts on the command line for an argument.
const msvcrtQuote = (a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)

test('the model reproduces the OLD execute_file split for a .cmd under a spaced profile', () => {
  const p = 'C:\\Users\\First Last\\.iris\\data\\run.cmd'
  const interp = interpreterFor('.cmd', 'win32')
  const oldArgs = [...interp.args, p]
  // cmd.exe's command line after /c, as node would have written it.
  const trailing = oldArgs.slice(3).map(msvcrtQuote).join(' ')
  assert.strictEqual(programOf(cmdSlashS(trailing)), 'C:\\Users\\First')
})

for (const ext of ['.cmd', '.bat', '.txt']) {
  for (const profile of PROFILES) {
    test(`execute_file ${ext} under "${profile}" runs the whole path`, () => {
      const p = `${profile}\\.iris\\data\\run${ext}`
      const inv = fileInvocationFor(interpreterFor(ext, 'win32'), p, [], 'win32')
      assert.match(inv.cmd, /cmd\.exe$/i)
      assert.deepStrictEqual(inv.args.slice(0, 3), ['/d', '/s', '/c'])
      assert.strictEqual(inv.args.length, 4, 'cmd.exe gets ONE verbatim trailing argument')
      assert.strictEqual(inv.spawnOptions.windowsVerbatimArguments, true)
      assert.strictEqual(programOf(cmdSlashS(inv.args[3])), p)
    })
  }
}

test('execute_file passes script args through, quoting the ones cmd.exe would split', () => {
  const p = 'C:\\Users\\First Last\\run.cmd'
  const inv = fileInvocationFor(interpreterFor('.cmd', 'win32'), p, ['plain', 'two words', 'a&b'], 'win32')
  assert.strictEqual(cmdSlashS(inv.args[3]), `"${p}" plain "two words" "a&b"`)
})

test('non-cmd interpreters and posix keep the plain argv form', () => {
  const py = fileInvocationFor(interpreterFor('.py', 'win32'), 'C:\\Users\\First Last\\a.py', ['x'], 'win32')
  assert.deepStrictEqual(py.args, ['C:\\Users\\First Last\\a.py', 'x'], 'node quotes argv correctly for python')
  assert.deepStrictEqual(py.spawnOptions, {})
  const sh = fileInvocationFor(interpreterFor('.sh', 'linux'), '/home/first last/a.sh', [], 'linux')
  assert.strictEqual(sh.cmd, '/bin/bash')
  assert.deepStrictEqual(sh.args, ['/home/first last/a.sh'])
})
