'use strict'

/**
 * Every AI agent session on this machine, labelled by the TOOL that runs it (#195015).
 *
 * The collectors (bridge routes /api/sessions/<slug>) read each tool's history. This module puts
 * the same small set of fields on every row whichever collector it came from, and adds what only the
 * process list knows — which sessions are running, and agents that have no history collector at all.
 *
 *   tool              registry id: iris | opencode | claude_code | grok | codex | gemini_cli | …
 *   tool_name         its display name: IRIS, OpenCode, Claude Code, Grok Build …
 *   tool_version      the build that wrote / runs the session, when it is known
 *   started_at        when the session began
 *   last_activity_at  when it last spoke (the collectors' updated_at), or the live record's clock
 *   run_state         working | waiting | idle — see runState()
 *   running           a live process holds it right now (null: could not tell)
 *   open              how to open it: { kind: 'engine', url } — an IRIS / OpenCode server on this
 *                     machine's loopback; { kind: 'remote_control', url } — a Claude Code remote-control
 *                     session; or null. Never a credential.
 *
 * IRIS vs OPENCODE. IRIS is built on opencode: same store format, same server, one collector. They are
 * told apart per row (toolOfOpencodeRow), never per collector, from the strongest evidence first:
 *   1. an IRIS-marked build string — "<opencode>-iris.<n>" (1.18.23-iris.3.2037). An UNMARKED version
 *      is no evidence either way: IRIS Desktop stamps its own release (1.18.242) into every session
 *      and the iris CLI its own (1.5.87), indistinguishable from an upstream opencode version
 *      (measured on a live Mac 2026-12-02: 70 Desktop sessions, every version unmarked, #195094);
 *   2. where the store lives — ~/.iris/** (Desktop's per-account homes) or <data>/iris/** (the iris
 *      CLI's own data dir) are IRIS's and nothing else writes there;
 *   3. which server holds it — published IRIS engines, the process behind the port, an IRIS-marked
 *      /global/health version;
 *   4. the SHARED store (~/.local/share/opencode), which both stock opencode and IRIS (the iris CLI,
 *      Desktop before #191305) write: whichever of the two is installed on this machine, when only
 *      one is (sharedStoreOwner). With both or neither installed there is no signal and the row
 *      stays tool null, which every surface shows as "IRIS or OpenCode" rather than a guess.
 *
 * No prompts, transcripts or digests are added here; the fields are short scalars.
 */

const os = require('os')
const path = require('path')

/**
 * 'iris' for an IRIS-marked build string ("…-iris.N"), else null. Never 'opencode': an unmarked
 * version is what IRIS Desktop and the iris CLI write too (see the note above), so it proves nothing.
 */
function toolOfEngineVersion (version) {
  if (typeof version !== 'string' || !version.trim()) return null
  return /(^|[-+.])iris([.\-+]|$)/i.test(version.trim()) ? 'iris' : null
}

const inside = (dir, p) => {
  const rel = path.relative(dir, p)
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}

/** The XDG data dir opencode-family tools use: $XDG_DATA_HOME, else ~/.local/share. */
const dataDir = (home, env) => (env && env.XDG_DATA_HOME) || path.join(home, '.local', 'share')

/**
 * Is this path inside a store only IRIS writes: ~/.iris/… (Desktop's per-account homes), or the iris
 * CLI's own data dir <data>/iris/…? The shared <data>/opencode store is NOT one.
 */
function underIrisHome (p, home = os.homedir(), env = home === os.homedir() ? process.env : {}) {
  if (typeof p !== 'string' || !p) return false
  return inside(path.join(home, '.iris'), p) || inside(path.join(dataDir(home, env), 'iris'), p)
}

/**
 * Who owns the shared opencode store on this machine: 'iris' | 'opencode' | null. Decided by which
 * of the two is INSTALLED — a store written by a tool that is not here was written by the other —
 * and null when both are (or neither), because then the store itself does not say.
 *
 *   IRIS      ~/.iris/bin/iris (the CLI), IRIS.app (Desktop, macOS), ~/.iris/accounts (Desktop's
 *             data homes, any platform), or a running IRIS process
 *   OpenCode  an `opencode` executable on PATH, ~/.opencode/bin/opencode (its installer), or a
 *             running stock opencode process
 *
 * Only existence checks: no process is started and no file is read. `exists` and `procs` injectable.
 */
function sharedStoreOwner ({ home = os.homedir(), env = process.env, platform = process.platform, exists = require('fs').existsSync, procs = null } = {}) {
  const any = (ps) => ps.some((p) => { try { return exists(p) } catch { return false } })
  const running = (tool) => Array.isArray(procs) && procs.some((p) => p && p.tool === tool)
  const win = platform === 'win32'
  const exe = (dir, name) => (win ? ['.exe', '.cmd', ''].map((x) => path.join(dir, name + x)) : [path.join(dir, name)])

  const iris = running('iris') || any([
    ...exe(path.join(home, '.iris', 'bin'), 'iris'),
    path.join(home, '.iris', 'accounts'),
    ...(platform === 'darwin' ? ['/Applications/IRIS.app', path.join(home, 'Applications', 'IRIS.app')] : [])
  ])
  const pathDirs = String((env && (env.PATH || env.Path)) || '').split(win ? ';' : ':').filter(Boolean)
  const opencode = running('opencode') || any([
    ...exe(path.join(home, '.opencode', 'bin'), 'opencode'),
    ...pathDirs.flatMap((d) => exe(d, 'opencode'))
  ])
  if (iris && !opencode) return 'iris'
  if (opencode && !iris) return 'opencode'
  return null
}

/**
 * Which tool an opencode-collector row belongs to: 'iris' | 'opencode' | null (no signal). In the
 * order of the note at the top: an IRIS-marked `version`, an IRIS-only `store`, the `server_tool` the
 * server holding it was identified as, then — for a row from the shared store — `shared`, this
 * machine's sharedStoreOwner(). `source` is never used: Desktop's collector reads the shared store
 * too, so it says where a row was READ, not whose it is.
 */
function toolOfOpencodeRow (row, home = os.homedir(), { shared = null, env } = {}) {
  if (!row) return null
  if (toolOfEngineVersion(row.tool_version || row.version) === 'iris') return 'iris'
  if (row.store && underIrisHome(row.store, home, env)) return 'iris'
  if (row.server_tool === 'iris' || row.server_tool === 'opencode') return row.server_tool
  if (shared === 'iris' || shared === 'opencode') return shared
  return null
}

// ─── Claude Code's live session registry ──────────────────────────────────────────────────────

const REMOTE_URL = /^https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]+$/

/**
 * ~/.claude/sessions/<pid>.json — Claude Code's own record of each RUNNING session (read on a live
 * 2.1.334 install, 2026-12-02): { pid, sessionId, cwd, startedAt, version, kind, entrypoint, status,
 * updatedAt, name, … }. Only `<digits>.json` is read: the `.key` files beside them hold peer tokens.
 * A remote-control URL is taken only if a field holds exactly a claude.ai/code session URL.
 */
function readClaudeLive (fs, env = process.env) {
  const dir = path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude'), 'sessions')
  let names = []
  try { names = fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)) } catch { return [] }
  const out = []
  for (const n of names) {
    let r
    try { r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) } catch { continue }
    if (!r || typeof r.sessionId !== 'string' || !Number.isInteger(r.pid)) continue
    let url = null
    for (const v of Object.values(r)) if (typeof v === 'string' && REMOTE_URL.test(v)) { url = v; break }
    out.push({
      pid: r.pid,
      session_id: r.sessionId,
      cwd: typeof r.cwd === 'string' ? r.cwd : null,
      started_at: iso(r.startedAt),
      updated_at: iso(r.updatedAt),
      version: typeof r.version === 'string' ? r.version : null,
      status: typeof r.status === 'string' ? r.status : null,
      entrypoint: typeof r.entrypoint === 'string' ? r.entrypoint : null,
      name: typeof r.name === 'string' && r.nameSource !== 'derived' ? r.name : null,
      remote_url: url
    })
  }
  return out
}

function iso (v) {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v).toISOString()
  if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(Date.parse(v)).toISOString()
  return null
}

const t = (s) => { const n = Date.parse(s || ''); return Number.isNaN(n) ? 0 : n }

/** How recently a running session must have spoken to count as working when nothing measured it. */
const RECENT_MS = 90 * 1000

/**
 * working | waiting | idle.
 *   waiting  blocked on a person: status needs_you, or Claude Code's live record says so
 *   working  MEASURED busy (opencode's /session/status, Claude Code's live `busy`), or a live process
 *            holds it and it spoke within RECENT_MS
 *   idle     anything else — including every session no process holds
 */
function runState (row, live, now) {
  const ls = live && live.status ? live.status.toLowerCase() : null
  if (row.status === 'needs_you' || (ls && /wait|input|permission|approval/.test(ls))) return 'waiting'
  if (row.activity === 'working' || row.activity === 'retrying' || ls === 'busy' || ls === 'working') return 'working'
  // A MEASURED idle (opencode's server, Claude Code's own record) beats a recent timestamp.
  if (row.activity === 'idle' || ls) return 'idle'
  if (row.running && now - t(row.last_activity_at) <= RECENT_MS) return 'working'
  return 'idle'
}

const isLoopback = (u) => { try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(u).hostname) } catch { return false } }

/**
 * Put the tool fields on every row, mark the running ones, and add a row for every running agent
 * session no collector listed. Pure apart from the clock.
 *
 *   rows       the collectors' rows ({ session_id, provider, tool?, tool_version?, project_path,
 *              created_at, updated_at, status, activity, server? })
 *   procs      scanAgentProcesses() — null when the process list could not be read
 *   claudeLive readClaudeLive()
 *   engines    [{ tool, url }] — IRIS / OpenCode servers on this machine
 *   agentOf    coding-agents agentOf
 */
function annotateSessions ({ rows = [], procs = null, claudeLive = [], engines = [], agentOf, now = Date.now() } = {}) {
  const nameOf = (id, fallback) => { const a = agentOf(id); return a && a.id ? a.name : fallback || id }
  const alivePids = procs ? new Set(procs.map((p) => p.pid)) : null
  const liveClaude = new Map()
  for (const c of claudeLive) {
    // The record outlives a crashed process; only a pid the process list still shows counts. When
    // the list could not be read, the record is believed only if it was touched in the last day.
    const alive = alivePids ? alivePids.has(c.pid) : now - t(c.updated_at || c.started_at) < 86400e3
    if (alive) liveClaude.set(c.session_id, c)
  }

  // Which tool each IRIS / OpenCode server on this machine is, for rows that only know their server.
  const engineTool = new Map()
  for (const e of engines) if (e && e.url && (e.tool === 'iris' || e.tool === 'opencode')) engineTool.set(e.url, e.tool)

  const out = rows.map((r) => {
    const provider = r.provider || 'unknown'
    let tool = r.tool || null
    if (!tool) {
      // null when nothing says IRIS or OpenCode: surfaces show that as "IRIS or OpenCode", not a guess.
      if (provider === 'opencode') tool = toolOfOpencodeRow({ ...r, server_tool: r.server_tool || engineTool.get(r.server) })
      else { const a = agentOf(provider, r.agent); tool = a && a.id ? a.id : provider }
    }
    const live = tool === 'claude_code' ? liveClaude.get(r.session_id) : null
    const row = {
      ...r,
      tool,
      tool_name: tool ? nameOf(tool, r.agent_name || provider) : null,
      tool_version: r.tool_version || r.version || (live && live.version) || null,
      started_at: r.created_at || (live && live.started_at) || null,
      last_activity_at: r.updated_at || null,
      running: live ? true : (procs ? false : null),
      open: null
    }
    if (live) {
      if (live.remote_url) row.open = { kind: 'remote_control', url: live.remote_url }
      row._live = live
    }
    if ((tool === 'iris' || tool === 'opencode') && r.server && isLoopback(r.server)) row.open = { kind: 'engine', url: r.server }
    return row
  })

  // Claude Code sessions running right now that no collector listed (past the cap, or too new to have
  // a transcript line yet).
  const listed = new Set(out.filter((r) => r.tool === 'claude_code').map((r) => r.session_id))
  for (const c of liveClaude.values()) {
    if (listed.has(c.session_id)) continue
    out.push({
      session_id: c.session_id,
      provider: 'claude_code',
      tool: 'claude_code',
      tool_name: nameOf('claude_code', 'Claude Code'),
      tool_version: c.version,
      name: c.name || 'Claude Code session',
      project_path: c.cwd,
      started_at: c.started_at,
      created_at: c.started_at,
      updated_at: c.updated_at,
      last_activity_at: c.updated_at,
      status: 'active',
      activity: null,
      running: true,
      open: c.remote_url ? { kind: 'remote_control', url: c.remote_url } : null,
      _live: c
    })
  }

  // Every other running agent session: matched to its tool's newest row in the same directory, or
  // listed on its own. Claude Code is matched by its live record above, never by directory.
  for (const p of procs || []) {
    if (p.kind !== 'session' || p.tool === 'claude_code') continue
    const same = out
      .filter((r) => r.tool === p.tool && p.cwd && r.project_path === p.cwd)
      .sort((a, b) => t(b.last_activity_at) - t(a.last_activity_at))[0]
    if (same) {
      same.running = true
      if (!same.tool_version && p.version) same.tool_version = p.version
      continue
    }
    // No working directory (Windows), for a tool whose history IS collected: the session is almost
    // certainly one of its listed rows already, and a second row for it would be a duplicate.
    const a = agentOf(p.tool)
    if (!p.cwd && a && (a.status === 'supported' || a.status === 'list_only')) continue
    const startSec = Math.round(t(p.started_at) / 1000)
    out.push({
      // Stable for the life of the process: the same pid and start time on every heartbeat.
      session_id: `proc-${p.tool}-${p.pid}-${startSec}`,
      provider: p.tool,
      tool: p.tool,
      tool_name: nameOf(p.tool),
      tool_version: p.version || null,
      name: p.cwd ? `${nameOf(p.tool)} in ${path.basename(p.cwd)}` : `${nameOf(p.tool)} session`,
      project_path: p.cwd || null,
      started_at: p.started_at || null,
      created_at: p.started_at || null,
      updated_at: null,
      last_activity_at: null,
      status: 'active',
      activity: null,
      running: true,
      open: null,
      process_only: true
    })
  }

  // Claude Code remote control without a URL in its record: `--sdk-url …/session_<id>…` names it.
  for (const p of procs || []) {
    if (p.tool !== 'claude_code' || !p.remote || !p.sdk_url) continue
    const m = String(p.sdk_url).match(/(session_[A-Za-z0-9]+)/)
    if (!m) continue
    const r = out.find((x) => x._live && x._live.pid === p.pid)
    if (r && !r.open) r.open = { kind: 'remote_control', url: `https://claude.ai/code/${m[1]}` }
  }

  // An IRIS / OpenCode row with no server of its own opens in that tool's only engine, if there is
  // exactly one — with two, which one holds the session is not known here.
  const byTool = new Map()
  for (const e of engines) if (e && e.tool && isLoopback(e.url)) byTool.set(e.tool, [...(byTool.get(e.tool) || []), e.url])
  for (const r of out) {
    if (r.open || (r.tool !== 'iris' && r.tool !== 'opencode')) continue
    const urls = [...new Set(byTool.get(r.tool) || [])]
    if (urls.length === 1) r.open = { kind: 'engine', url: urls[0] }
  }

  for (const r of out) {
    r.run_state = runState(r, r._live, now)
    delete r._live
  }
  return out
}

/**
 * The IRIS / OpenCode servers on this machine, each with its tool: published IRIS records are IRIS by
 * definition; an engine process says what it is; else its /global/health version does.
 *   published  engine-auth publishedEngines() — [{ base }]
 *   procs      scanAgentProcesses()
 *   health     Map base → version string, from asking /global/health
 */
function identifyEngines ({ published = [], procs = null, health = new Map() } = {}) {
  const out = new Map()
  for (const e of published) if (e && e.base) out.set(e.base, 'iris')
  for (const p of procs || []) {
    if (p.kind === 'engine' && p.port && (p.tool === 'iris' || p.tool === 'opencode')) {
      const base = `http://127.0.0.1:${p.port}`
      if (!out.has(base)) out.set(base, p.tool)
    }
  }
  for (const [base, version] of health) {
    if (!out.has(base)) { const tool = toolOfEngineVersion(version); if (tool) out.set(base, tool) }
  }
  return [...out].map(([url, tool]) => ({ url, tool }))
}

module.exports = { toolOfEngineVersion, toolOfOpencodeRow, underIrisHome, sharedStoreOwner, readClaudeLive, runState, annotateSessions, identifyEngines, RECENT_MS }
