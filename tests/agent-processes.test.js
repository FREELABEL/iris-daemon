'use strict'

// Which tool each running agent process is (#195015) — fixture process lists for macOS, Linux and
// Windows, classified with the rules in registry/coding-agents.yaml.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const {
  baseName, classifyProcess, agentProcesses, readLinuxProcs, parseMacPs, parseLsofCwd,
  parseWindowsProcs, splitWindowsCommandLine, cimDateIso, versionFromPath, scanAgentProcesses
} = require('../lib/agent-processes')
const { processRules } = require('../lib/coding-agents')

const FIX = path.join(__dirname, 'fixtures', 'agent-processes')
const rules = processRules()
const summary = (agents) => Object.fromEntries(agents.map((a) => [a.pid, [a.tool, a.kind]]))

test('macOS: ps output → IRIS engines, OpenCode, iris CLI, Claude Code, Grok, Codex, Aider — and nothing else', () => {
  const procs = parseMacPs(fs.readFileSync(path.join(FIX, 'macos-ps-comm.txt'), 'utf8'), fs.readFileSync(path.join(FIX, 'macos-ps-args.txt'), 'utf8'))
  // The executable keeps its spaces; the arguments are what follows it.
  const dev = procs.find((p) => p.pid === 511)
  assert.strictEqual(dev.exe, '/Applications/IRIS Dev.app/Contents/MacOS/iris-cli')
  assert.deepStrictEqual(dev.argv.slice(1), ['serve', '--port=51001'])
  assert.strictEqual(dev.started_at, new Date('Wed Dec 2 09:05:01 2026').toISOString())

  const agents = agentProcesses(procs, rules)
  assert.deepStrictEqual(summary(agents), {
    502: ['iris', 'engine'], // IRIS.app's sidecar
    511: ['iris', 'engine'], // IRIS Dev.app's sidecar
    600: ['opencode', 'session'], // stock opencode TUI (601, its worker, is part of it)
    610: ['opencode', 'engine'], // `opencode serve`
    620: ['iris', 'session'], // bare `iris` — the TUI
    622: ['iris', 'session'], // `iris run …`
    700: ['claude_code', 'session'],
    702: ['claude_code', 'session'], // node running claude-code's cli.js (703, its child, is part of it)
    710: ['grok', 'session'],
    720: ['codex', 'session'],
    740: ['aider', 'session']
  })
  // Not sessions: the IRIS GUI (501, 510) and its mic helper (503), `iris hive sessions` (621),
  // `claude mcp serve` (701), the Claude DESKTOP app (730), vim, the shell.
  const byPid = Object.fromEntries(agents.map((a) => [a.pid, a]))
  assert.strictEqual(byPid[502].port, 49244)
  assert.strictEqual(byPid[610].port, 4096)
  assert.strictEqual(byPid[600].version, '1.3.4') // Homebrew Cellar path
  assert.strictEqual(byPid[700].version, '2.1.334') // Claude Code's native installer path
})

test('Linux: /proc → exact argv, exe, start time and parent; kernel threads skipped', () => {
  const files = {
    '/proc/stat': 'cpu  1 2 3\nbtime 1764662400\n',
    '/proc/1/cmdline': '/sbin/init\0', '/proc/1/stat': '1 (systemd) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0',
    '/proc/2/cmdline': '', '/proc/2/stat': '2 (kthreadd) S 0 0 0 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0',
    // comm with spaces and a parenthesis: fields are counted after the LAST ')'.
    '/proc/300/cmdline': '/home/me/.local/bin/claude\0--resume\0abc\0', '/proc/300/stat': '300 (claude (x)) S 1 300 300 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 360000 0',
    '/proc/301/cmdline': '/usr/lib/iris/iris-cli\0serve\0--port=40000\0', '/proc/301/stat': '301 (iris-cli) S 1 301 301 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1000 0',
    '/proc/302/cmdline': '/usr/local/bin/opencode\0/srv/app\0', '/proc/302/stat': '302 (opencode) S 1 302 302 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 2000 0',
    '/proc/303/cmdline': '/usr/bin/node\0/usr/lib/node_modules/@google/gemini-cli/dist/index.js\0', '/proc/303/stat': '303 (node) S 1 303 303 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 3000 0'
  }
  const links = { '/proc/300/exe': '/home/me/.local/share/claude/versions/2.1.334/claude', '/proc/300/cwd': '/home/me/shop', '/proc/302/cwd': '/srv/app' }
  const fakeFs = {
    readdirSync: (d) => { assert.strictEqual(d, '/proc'); return ['1', '2', '300', '301', '302', '303', 'self', 'stat'] },
    readFileSync: (p) => { if (p in files) return files[p]; throw new Error('ENOENT') },
    readlinkSync: (p) => { if (p in links) return links[p]; throw new Error('EACCES') }
  }
  const procs = readLinuxProcs(fakeFs)
  assert.deepStrictEqual(procs.map((p) => p.pid), [1, 300, 301, 302, 303])
  const claude = procs.find((p) => p.pid === 300)
  assert.deepStrictEqual(claude.argv, ['/home/me/.local/bin/claude', '--resume', 'abc'])
  assert.strictEqual(claude.ppid, 1)
  assert.strictEqual(claude.exe, '/home/me/.local/share/claude/versions/2.1.334/claude')
  assert.strictEqual(claude.started_at, new Date((1764662400 + 3600) * 1000).toISOString())

  assert.deepStrictEqual(summary(agentProcesses(procs, rules)), {
    300: ['claude_code', 'session'],
    301: ['iris', 'engine'], // iris-cli installed outside a bundle (Linux .deb)
    302: ['opencode', 'session'], // `opencode <dir>`
    303: ['gemini_cli', 'session']
  })
})

test('Windows: CIM JSON → IRIS sidecar engine, opencode.exe, Claude Code via node, Grok, iris acp', () => {
  const procs = parseWindowsProcs(fs.readFileSync(path.join(FIX, 'windows-cim.json'), 'utf8'))
  const agents = agentProcesses(procs, rules)
  assert.deepStrictEqual(summary(agents), {
    1201: ['iris', 'engine'], // C:\Program Files\IRIS\iris-cli.exe serve
    1300: ['opencode', 'session'],
    1400: ['claude_code', 'session'],
    1600: ['grok', 'session'], // 1500 is `grok --version`
    1700: ['iris', 'session'] // `iris.exe acp`
  })
  const claude = agents.find((a) => a.pid === 1400)
  assert.strictEqual(claude.remote, true)
  assert.strictEqual(claude.sdk_url, 'wss://example.invalid/v1/sessions/ws/session_01AbCdEf')
  assert.strictEqual(agents.find((a) => a.pid === 1201).port, 49300)
  assert.strictEqual(agents.find((a) => a.pid === 1300).started_at, '2026-12-02T16:00:00.000Z')
  // Windows has no cheap cwd: it stays null rather than guessed.
  assert.ok(agents.every((a) => a.cwd === null))
})

test('a single Windows row is an object, not an array; junk is null (unknown), not []', () => {
  assert.strictEqual(parseWindowsProcs('{"ProcessId":9,"ParentProcessId":1,"ExecutablePath":"C:\\\\x\\\\claude.exe","CommandLine":"claude.exe"}').length, 1)
  assert.strictEqual(parseWindowsProcs('not json'), null)
  assert.strictEqual(agentProcesses(null, rules), null)
})

test('Windows command lines split by MSVCRT rules', () => {
  assert.deepStrictEqual(splitWindowsCommandLine('"C:\\Program Files\\nodejs\\node.exe" "a b" c'), ['C:\\Program Files\\nodejs\\node.exe', 'a b', 'c'])
  assert.deepStrictEqual(splitWindowsCommandLine('x "say \\"hi\\"" C:\\dir\\'), ['x', 'say "hi"', 'C:\\dir\\'])
  assert.deepStrictEqual(splitWindowsCommandLine(''), [])
})

test('CIM dates: PowerShell 5.1 /Date(ms)/ and PowerShell 7 ISO both read', () => {
  assert.strictEqual(cimDateIso('/Date(1764666000000)/'), new Date(1764666000000).toISOString())
  assert.strictEqual(cimDateIso('2026-12-02T10:00:00-06:00'), '2026-12-02T16:00:00.000Z')
  assert.strictEqual(cimDateIso(null), null)
})

test('subcommands: an engine, a session, or not a session at all', () => {
  const k = (argv, exe) => { const c = classifyProcess({ argv, exe }, rules); return c && `${c.tool}:${c.kind}` }
  assert.strictEqual(k(['claude', '-p', 'fix the mcp config']), 'claude_code:session') // a prompt, not `claude mcp`
  assert.strictEqual(k(['claude', 'mcp', 'serve']), null)
  assert.strictEqual(k(['claude', '--version']), null)
  assert.strictEqual(k(['claude', 'rc']), 'claude_code:session')
  assert.strictEqual(classifyProcess({ argv: ['claude', 'remote-control'] }, rules).remote, true)
  assert.strictEqual(k(['iris', 'hive', 'sessions']), null)
  assert.strictEqual(k(['iris', 'serve', '--port', '4100']), 'iris:engine')
  assert.strictEqual(k(['iris', './my-app']), 'iris:session')
  assert.strictEqual(k(['iris', '--version']), null)
  assert.strictEqual(k(['opencode', 'auth', 'login']), null)
  assert.strictEqual(k(['goose', 'up']), null) // the migration tool's verb, not an agent session
  assert.strictEqual(k(['goose', 'session']), 'goose:session')
  // An npm shim run by node: the script is named like the tool.
  assert.strictEqual(k(['node', '/usr/local/bin/claude', '--continue']), 'claude_code:session')
  // Window titles never enter into it: only exe + argv are read.
  assert.strictEqual(classifyProcess({ argv: ['zsh'], title: 'claude — iris' }, rules), null)
})

test('IRIS is never OpenCode: an opencode binary inside the IRIS bundle is not counted as stock opencode', () => {
  assert.strictEqual(classifyProcess({ exe: '/Applications/IRIS.app/Contents/MacOS/opencode', argv: ['opencode', 'serve'] }, rules), null)
  assert.strictEqual(classifyProcess({ exe: '/Applications/IRIS.app/Contents/MacOS/iris-cli', argv: ['iris-cli', 'serve'] }, rules).tool, 'iris')
  assert.strictEqual(classifyProcess({ exe: '/opt/homebrew/bin/opencode', argv: ['opencode', 'serve'] }, rules).tool, 'opencode')
})

test('basenames and path versions', () => {
  assert.strictEqual(baseName('C:\\x\\Claude.EXE'), 'claude')
  assert.strictEqual(baseName('/a/b/cli.js'), 'cli')
  assert.strictEqual(versionFromPath('/opt/homebrew/Cellar/opencode/1.3.4/bin/opencode'), '1.3.4')
  assert.strictEqual(versionFromPath('/usr/bin/opencode'), null)
})

test('lsof cwd output maps pid → directory', () => {
  assert.deepStrictEqual([...parseLsofCwd('p700\nfcwd\nn/Users/me/shop\np710\nfcwd\nn/Users/me/api\n')], [[700, '/Users/me/shop'], [710, '/Users/me/api']])
})

test('scan: macOS asks ps twice and lsof once for the matched pids; a failed ps is null, not []', async () => {
  const calls = []
  const exec = async (cmd, args) => {
    calls.push([cmd, args.join(' ')])
    if (cmd === 'ps' && args.includes('pid=,ppid=,lstart=,comm=')) return fs.readFileSync(path.join(FIX, 'macos-ps-comm.txt'), 'utf8')
    if (cmd === 'ps') return fs.readFileSync(path.join(FIX, 'macos-ps-args.txt'), 'utf8')
    if (cmd === 'lsof') return 'p700\nn/Users/me/shop\n'
    return null
  }
  const agents = await scanAgentProcesses({ platform: 'darwin', exec, rules })
  assert.strictEqual(agents.find((a) => a.pid === 700).cwd, '/Users/me/shop')
  assert.strictEqual(calls.filter((c) => c[0] === 'lsof').length, 1)
  assert.strictEqual(await scanAgentProcesses({ platform: 'darwin', exec: async () => null, rules }), null)
  assert.strictEqual(await scanAgentProcesses({ platform: 'win32', exec: async () => null, rules }), null)
})
