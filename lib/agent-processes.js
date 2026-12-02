'use strict'

/**
 * Which AI agents are RUNNING on this machine, and which tool each one is (#195015).
 *
 * Hive > Sessions listed sessions from each tool's history on disk, and IRIS and OpenCode came out of
 * one collector under one name. This reads the process list and says, per process, which tool it is:
 * IRIS (Desktop's `iris-cli` engine, the `iris` CLI), OpenCode (stock `opencode`), Claude Code,
 * Grok Build, and the other agent CLIs in registry/coding-agents.yaml.
 *
 * RULES. Executable path and arguments only — never a window title, which is whatever the agent or
 * the terminal last printed. The rules live in the registry (`processes:`), so a new agent is a
 * block there, not code here. Order:
 *   1. an app bundle / install dir (`IRIS.app`, `\IRIS\`): IRIS's sidecar is IRIS whatever the
 *      binary is named, and the bundle's own GUI binary is not a session;
 *   2. node / bun / deno running a known package (…/@anthropic-ai/claude-code/cli.js, or an npm
 *      shim named like the tool);
 *   3. the executable's basename (`opencode`, `claude`, `grok`, `.exe` stripped).
 * Then the subcommand decides what it is: a `session`, an `engine` (a server: `iris-cli serve`), or
 * nothing (`claude mcp`, `iris hive sessions`). A process whose ancestor is the same tool is that
 * ancestor's helper, not a second session.
 *
 * PLATFORMS. Linux reads /proc (exact argv, exe, start time, cwd). macOS asks `ps` twice — once for
 * the executable path (`comm`, which may contain spaces: "IRIS Dev.app") and once for the arguments —
 * and `lsof` for the working directories of the few processes that matched. Windows asks CIM through
 * PowerShell; there is no cheap working directory there, so it stays null.
 *
 * NEVER THROWS. A machine where the list cannot be read reports `null` (unknown), not `[]` (none).
 */

const path = require('path')
const { execFile } = require('child_process')

const INTERPRETERS = new Set(['node', 'nodejs', 'bun', 'deno'])
const SHIM_EXT = /\.(exe|cmd|bat|ps1|js|mjs|cjs)$/i

/** The last path segment, either separator, lower-cased, without .exe/.cmd/.js. */
function baseName (p) {
  const s = String(p || '').split(/[\\/]/).pop() || ''
  return s.replace(SHIM_EXT, '').toLowerCase()
}

const isPathLike = (a) => /^([./~]|[A-Za-z]:[\\/]|\\\\)/.test(a)

/**
 * The arguments that say what a process is doing: everything after the executable, or after the
 * script for an interpreter. `script` is the script path when there is one.
 */
function splitInvocation (argv, interpreter) {
  const args = argv.slice(1)
  if (!interpreter) return { script: null, args }
  // node [node flags] script [args]: the first argument that is not a flag (or a flag's value we
  // cannot know about — node's own flags with values are rare enough to accept the miss).
  const i = args.findIndex((a) => !a.startsWith('-'))
  if (i < 0) return { script: null, args: [] }
  return { script: args[i], args: args.slice(i + 1) }
}

/** What a subcommand makes this process: 'session' | 'engine' | null (not a session at all). */
function kindOf (rule, args) {
  // The subcommand is the FIRST argument, as every one of these CLIs parses it; a later bare word is
  // a flag's value or a prompt (`claude -p "fix the mcp config"` is a session, not `claude mcp`).
  const first = args[0] && !args[0].startsWith('-') ? args[0] : null
  if (args.some((a) => rule.skip.includes(a) && a.startsWith('-')) && args.length <= 2) return null
  if (first && rule.engine.includes(first)) return 'engine'
  if (first && rule.skip.includes(first)) return null
  if (rule.session.length) {
    // A wide CLI (iris): only the listed subcommands, a bare invocation (the TUI), or a project path.
    if (!first || rule.session.includes(first) || isPathLike(first)) return 'session'
    return null
  }
  return 'session'
}

/**
 * Classify one process: { tool, kind, remote } or null. `rules` is coding-agents processRules().
 * Pure. `remote` is true for a Claude Code remote-control session (`claude rc`, `--sdk-url`).
 */
function classifyProcess (proc, rules) {
  if (!proc || !Array.isArray(proc.argv) || !proc.argv.length) return null
  const exe = String(proc.exe || proc.argv[0] || '')
  const base = baseName(exe)
  const lowerExe = exe.toLowerCase()

  let rule = null
  let args = proc.argv.slice(1)

  // 1. Inside an app bundle / install dir that belongs to one tool.
  for (const r of rules) {
    const hit = r.bundles.find((b) => lowerExe.includes(b.toLowerCase()))
    if (!hit) continue
    // The bundle's own GUI binary ("IRIS.app/…/MacOS/IRIS") and its helpers are not sessions —
    // only one of the tool's own binaries inside it is (the `iris-cli` sidecar).
    const appName = baseName(hit.replace(/[\\/]+$/, '').replace(/\.app$/i, ''))
    if (base === appName || !r.bins.includes(base)) return null
    rule = r
    break
  }

  // 2. An interpreter running a known package or a shim named like the tool.
  if (!rule && INTERPRETERS.has(base)) {
    const inv = splitInvocation(proc.argv, true)
    if (!inv.script) return null
    const script = inv.script.replace(/\\/g, '/').toLowerCase()
    const scriptBase = baseName(inv.script)
    rule = rules.find((r) => r.scripts.some((p) => script.includes(`/node_modules/${p.toLowerCase()}/`))) ||
      rules.find((r) => r.bins.includes(scriptBase)) || null
    if (!rule) return null
    args = inv.args
  }

  // 3. The executable itself.
  if (!rule) rule = rules.find((r) => r.bins.includes(base)) || null
  if (!rule) return null
  // A same-named program that is not the tool (the Claude desktop app's binary is also "Claude").
  if (rule.exclude.some((x) => lowerExe.includes(x.toLowerCase()))) return null

  const kind = kindOf(rule, args)
  if (!kind) return null
  const sdkUrl = rule.id === 'claude_code' ? argAfter(args, '--sdk-url') : null
  const remote = rule.id === 'claude_code' && (Boolean(sdkUrl) || ['rc', 'remote-control'].includes(args[0]))
  const port = kind === 'engine' ? Number(argAfter(args, '--port')) : NaN
  return { tool: rule.id, kind, remote: Boolean(remote), sdk_url: sdkUrl, port: Number.isInteger(port) && port > 0 && port < 65536 ? port : null }
}

const argAfter = (args, flag) => {
  const i = args.indexOf(flag)
  if (i >= 0 && typeof args[i + 1] === 'string') return args[i + 1]
  const eq = args.find((a) => a.startsWith(flag + '='))
  return eq ? eq.slice(flag.length + 1) : null
}

/**
 * Every agent process, classified, without the helpers: a process whose ancestor is the SAME tool
 * (an npm shim's node child, opencode's worker) is part of that ancestor. Pure.
 * Returns [{ pid, ppid, tool, kind, remote, exe, started_at, cwd, version }].
 */
function agentProcesses (procs, rules) {
  if (!Array.isArray(procs)) return null
  const byPid = new Map(procs.map((p) => [p.pid, p]))
  const cls = new Map()
  for (const p of procs) {
    const c = classifyProcess(p, rules)
    if (c) cls.set(p.pid, c)
  }
  const out = []
  for (const p of procs) {
    const c = cls.get(p.pid)
    if (!c) continue
    let parent = byPid.get(p.ppid)
    let helper = false
    for (let depth = 0; parent && depth < 32 && parent.pid !== parent.ppid; depth++) {
      const pc = cls.get(parent.pid)
      if (pc && pc.tool === c.tool) { helper = true; break }
      parent = byPid.get(parent.ppid)
    }
    if (helper) continue
    out.push({
      pid: p.pid,
      ppid: p.ppid,
      tool: c.tool,
      kind: c.kind,
      remote: c.remote,
      sdk_url: c.sdk_url || null,
      port: c.port || null,
      exe: p.exe || p.argv[0] || null,
      started_at: p.started_at || null,
      cwd: p.cwd || null,
      version: versionFromPath(p.exe || p.argv[0], p.argv)
    })
  }
  return out
}

/**
 * A version readable from the install path alone — no subprocess, no file read. Claude Code's
 * native installer keeps …/claude/versions/<v>; Homebrew keeps …/Cellar/<name>/<v>/. Else null.
 */
function versionFromPath (exe, argv = []) {
  for (const p of [exe, ...argv.slice(1, 3)]) {
    const s = String(p || '').replace(/\\/g, '/')
    const m = s.match(/\/versions\/(\d+\.\d+\.\d+[^/]*)(?:\/|$)/) || s.match(/\/Cellar\/[^/]+\/(\d+\.\d+\.\d+[^/]*)\//)
    if (m) return m[1]
  }
  return null
}

// ─── Reading the process list ─────────────────────────────────────────────────────────────────

/**
 * Linux: /proc. `fs` injected. Boot time from /proc/stat, start ticks from /proc/<pid>/stat (field 22,
 * counted after the parenthesised comm, which may itself contain spaces and parentheses).
 */
function readLinuxProcs (fs, root = '/proc', clkTck = 100) {
  let btime = null
  try { const m = fs.readFileSync(path.join(root, 'stat'), 'utf8').match(/^btime (\d+)$/m); if (m) btime = Number(m[1]) } catch {}
  let names
  try { names = fs.readdirSync(root).filter((n) => /^\d+$/.test(n)) } catch { return null }
  const out = []
  for (const n of names) {
    const dir = path.join(root, n)
    let argv
    try { argv = fs.readFileSync(path.join(dir, 'cmdline'), 'utf8').split('\0').filter((a, i, arr) => !(a === '' && i === arr.length - 1)) } catch { continue }
    if (!argv.length || !argv[0]) continue // kernel threads
    let ppid = 0
    let started = null
    try {
      const stat = fs.readFileSync(path.join(dir, 'stat'), 'utf8')
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      ppid = Number(rest[1]) || 0 // field 4
      const ticks = Number(rest[19]) // field 22
      if (btime && Number.isFinite(ticks)) started = new Date((btime + ticks / clkTck) * 1000).toISOString()
    } catch {}
    let exe = null
    try { exe = fs.readlinkSync(path.join(dir, 'exe')).replace(/ \(deleted\)$/, '') } catch {}
    out.push({ pid: Number(n), ppid, exe, argv, started_at: started, cwd: null })
  }
  return out
}

/** Linux: a process's working directory, or null. */
function linuxCwd (fs, pid, root = '/proc') {
  try { return fs.readlinkSync(path.join(root, String(pid), 'cwd')) } catch { return null }
}

/** `ps -o lstart` ("Wed Dec  2 11:58:42 2026", local time) → ISO, or null. */
function lstartIso (s) {
  const t = Date.parse(String(s || '').replace(/\s+/g, ' ').trim())
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/

/**
 * macOS (and BSD): `ps -axww -o pid=,ppid=,lstart=,comm=` and `ps -axww -o pid=,args=`, joined by
 * pid. `comm` on macOS is the full executable path, spaces and all; `args` begins with argv[0], so the
 * executable is cut off the front of it before the rest is split. Arguments with spaces in them are
 * split wrongly — acceptable: only the subcommand and a script path are read from them.
 */
function parseMacPs (commOut, argsOut) {
  const argsByPid = new Map()
  for (const line of String(argsOut || '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/)
    if (m) argsByPid.set(Number(m[1]), m[2])
  }
  const out = []
  for (const line of String(commOut || '').split('\n')) {
    const m = line.match(PS_LINE)
    if (!m) continue
    const pid = Number(m[1])
    const exe = m[4].trim()
    let rest = argsByPid.get(pid) || exe
    if (rest.startsWith(exe)) rest = rest.slice(exe.length)
    else rest = rest.replace(/^\S+/, '')
    const argv = [exe, ...rest.trim().split(/\s+/).filter(Boolean)]
    out.push({ pid, ppid: Number(m[2]), exe, argv, started_at: lstartIso(m[3]), cwd: null })
  }
  return out
}

/** `lsof -a -d cwd -p <pids> -Fpn` → Map pid → cwd. */
function parseLsofCwd (stdout) {
  const out = new Map()
  let pid = null
  for (const line of String(stdout || '').split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && pid) out.set(pid, line.slice(1))
  }
  return out
}

/** Windows command line → argv, with the MSVCRT quoting rules that matter here (quotes, \\"). */
function splitWindowsCommandLine (s) {
  const out = []
  let cur = ''
  let quoted = false
  let any = false
  const str = String(s || '')
  for (let i = 0; i < str.length; i++) {
    const c = str[i]
    if (c === '\\') {
      let n = 0
      while (str[i] === '\\') { n++; i++ }
      if (str[i] === '"') { cur += '\\'.repeat(Math.floor(n / 2)); if (n % 2) { cur += '"'; any = true } else { i-- } } else { cur += '\\'.repeat(n); i-- }
      any = true
    } else if (c === '"') { quoted = !quoted; any = true } else if (!quoted && (c === ' ' || c === '\t')) {
      if (any) { out.push(cur); cur = ''; any = false }
    } else { cur += c; any = true }
  }
  if (any) out.push(cur)
  return out
}

/** CIM's CreationDate as PowerShell serialises it: "/Date(1764691122000)/" (5.1) or ISO (7+). */
function cimDateIso (v) {
  if (typeof v === 'string') {
    const m = v.match(/Date\((\d+)/)
    if (m) return new Date(Number(m[1])).toISOString()
    const t = Date.parse(v)
    return Number.isNaN(t) ? null : new Date(t).toISOString()
  }
  if (v && typeof v === 'object' && typeof v.value === 'string') return cimDateIso(v.value)
  return null
}

/** `Get-CimInstance Win32_Process | Select … | ConvertTo-Json` → procs. A single row is an object. */
function parseWindowsProcs (json) {
  let rows
  try { rows = JSON.parse(String(json || '').trim() || '[]') } catch { return null }
  if (!Array.isArray(rows)) rows = rows ? [rows] : []
  const out = []
  for (const r of rows) {
    if (!r || !Number.isInteger(r.ProcessId)) continue
    const argv = splitWindowsCommandLine(r.CommandLine || '')
    if (!argv.length && r.ExecutablePath) argv.push(r.ExecutablePath)
    if (!argv.length) continue
    out.push({ pid: r.ProcessId, ppid: Number(r.ParentProcessId) || 0, exe: r.ExecutablePath || argv[0], argv, started_at: cimDateIso(r.CreationDate), cwd: null })
  }
  return out
}

const WIN_PS = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine,CreationDate | ConvertTo-Json -Compress'

const run = (cmd, args, timeout = 8000) => new Promise((resolve) => {
  execFile(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 32 << 20, windowsHide: true }, (err, stdout) => resolve(err ? null : stdout))
})

/**
 * The whole scan: every agent process on this machine with its working directory where the platform
 * gives one cheaply. Async, bounded, never throws; null when the list could not be read.
 * `deps` lets a test swap the platform, the filesystem and the command runner.
 */
async function scanAgentProcesses ({ platform = process.platform, fs = require('fs'), exec = run, rules } = {}) {
  try {
    rules = rules || require('./coding-agents').processRules()
    let procs = null
    if (platform === 'linux') procs = readLinuxProcs(fs)
    else if (platform === 'win32') {
      const json = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_PS], 15000)
      procs = json == null ? null : parseWindowsProcs(json)
    } else {
      const [comm, args] = await Promise.all([
        exec('ps', ['-axww', '-o', 'pid=,ppid=,lstart=,comm=']),
        exec('ps', ['-axww', '-o', 'pid=,args='])
      ])
      procs = comm == null ? null : parseMacPs(comm, args)
    }
    const agents = agentProcesses(procs, rules)
    if (!agents || !agents.length) return agents
    // Working directories, for the few that matched.
    if (platform === 'linux') {
      for (const a of agents) a.cwd = linuxCwd(fs, a.pid)
    } else if (platform !== 'win32') {
      const out = await exec('lsof', ['-a', '-d', 'cwd', '-p', agents.map((a) => a.pid).join(','), '-Fpn'], 5000)
      const cwd = parseLsofCwd(out)
      for (const a of agents) a.cwd = cwd.get(a.pid) || null
    }
    return agents
  } catch {
    return null
  }
}

module.exports = {
  baseName,
  classifyProcess,
  agentProcesses,
  versionFromPath,
  readLinuxProcs,
  parseMacPs,
  parseLsofCwd,
  parseWindowsProcs,
  splitWindowsCommandLine,
  cimDateIso,
  scanAgentProcesses
}
