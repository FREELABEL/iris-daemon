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
 * told apart per row (toolOfOpencodeRow), never per collector:
 *   1. the build that wrote the session — IRIS builds are versioned "<opencode>-iris.<n>"
 *      (1.18.23-iris.3.2037); every opencode session records it (`session.version`);
 *   2. failing that, where the store lives — ~/.iris/** is IRIS's, anything else stock OpenCode's;
 *   3. failing that, which server holds it, by that server's /global/health version or process.
 *
 * No prompts, transcripts or digests are added here; the fields are short scalars.
 */

const os = require('os')
const path = require('path')

/** 'iris' for an IRIS build's version string, 'opencode' for any other opencode version, else null. */
function toolOfEngineVersion (version) {
  if (typeof version !== 'string' || !version.trim()) return null
  return /(^|[-+.])iris([.\-+]|$)/i.test(version.trim()) ? 'iris' : 'opencode'
}

/** Is this path inside an IRIS data home (~/.iris/…)? */
function underIrisHome (p, home = os.homedir()) {
  if (typeof p !== 'string' || !p) return false
  const rel = path.relative(path.join(home, '.iris'), p)
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Which tool an opencode-collector row belongs to: 'iris' | 'opencode'. `row.version` is the build
 * that wrote it, `row.store` the data home it was read from, `row.server_tool` what the server
 * holding it was identified as. The version wins: a pre-#191305 IRIS Desktop wrote into the shared
 * ~/.local/share/opencode store, so location alone would call those sessions OpenCode.
 */
function toolOfOpencodeRow (row, home = os.homedir()) {
  const byVersion = toolOfEngineVersion(row && (row.tool_version || row.version))
  if (byVersion) return byVersion
  if (row && row.store) return underIrisHome(row.store, home) ? 'iris' : 'opencode'
  if (row && (row.server_tool === 'iris' || row.server_tool === 'opencode')) return row.server_tool
  if (row && row.source === 'iris_desktop') return 'iris'
  return 'opencode'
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

  const out = rows.map((r) => {
    const provider = r.provider || 'unknown'
    let tool = r.tool || null
    if (!tool) {
      if (provider === 'opencode') tool = toolOfOpencodeRow(r)
      else { const a = agentOf(provider, r.agent); tool = a && a.id ? a.id : provider }
    }
    const live = tool === 'claude_code' ? liveClaude.get(r.session_id) : null
    const row = {
      ...r,
      tool,
      tool_name: nameOf(tool, r.agent_name || provider),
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

module.exports = { toolOfEngineVersion, toolOfOpencodeRow, underIrisHome, readClaudeLive, runState, annotateSessions, identifyEngines, RECENT_MS }
