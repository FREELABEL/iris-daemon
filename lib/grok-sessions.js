'use strict'

/**
 * Grok Build (xAI's `grok` CLI) sessions on this machine.
 *
 * The format is taken from Grok Build's own source (xai-org/grok-build, read 2026-12-01):
 * `$GROK_HOME/sessions/<encoded-cwd>/<session-id>/`, GROK_HOME defaulting to ~/.grok.
 * `summary.json` is the session's index entry (struct Summary in xai-grok-shell
 * session/persistence.rs): `info.{id,cwd}`, `generated_title`, `session_summary`, `created_at`,
 * `updated_at`, `last_active_at`, `num_messages`, `num_chat_messages`, `current_model_id`,
 * `head_branch`, `session_kind`, `hidden`, `parent_session_id`.
 * `updates.jsonl` is the conversation: `{timestamp, method:"session/update",
 * params:{sessionId, update:{sessionUpdate, content}}}`, a message arriving as chunks.
 *
 * Read-only: summary.json, plus head + tail of updates.jsonl for recent sessions.
 */

const path = require('path')

const HEAD_BYTES = 1 << 16
const TAIL_BYTES = 1 << 17

const str = (v) => (typeof v === 'string' && v ? v : null)
const timeOf = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null)

/** Grok's own rules (Summary::is_hidden, is_unused_optimistic_husk): subagents and empty openings. */
function listed (s, title) {
  const hidden = typeof s.hidden === 'boolean' ? s.hidden : String(s.session_kind || '').startsWith('subagent')
  if (hidden) return false
  const forked = s.session_kind === 'fork' || Boolean(s.parent_session_id) || Boolean(s.forked_at)
  return forked || s.num_messages !== 0 || Boolean(title)
}

/** One session from a parsed summary.json. Pure; null when it is not one to list. */
function grokSessionFromSummary (s, fallbackId) {
  if (!s || typeof s !== 'object' || !s.info || typeof s.info !== 'object') return null
  const title = (str(s.generated_title) || '').trim() || (str(s.session_summary) || '').replace(/\s+/g, ' ').trim()
  if (!listed(s, title)) return null
  return {
    session_id: str(s.info.id) || fallbackId,
    name: title ? (title.length > 80 ? title.slice(0, 77) + '...' : title) : 'Grok session',
    project_path: str(s.info.cwd),
    git_branch: str(s.head_branch),
    model: str(s.current_model_id),
    created_at: timeOf(s.created_at),
    // `updated_at` also moves on metadata-only writes; `last_active_at` only when a message lands.
    // Grok itself falls back the same way (Summary::last_change_unix_ms).
    updated_at: timeOf(s.last_active_at) || timeOf(s.updated_at),
    message_count: Number.isInteger(s.num_chat_messages) ? s.num_chat_messages : null,
    provider: 'grok'
  }
}

function readSlice (fs, file, start, length) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const buf = Buffer.allocUnsafe(length)
    const n = fs.readSync(fd, buf, 0, length, start)
    return buf.slice(0, n).toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd) } catch {}
  }
}

const subdirs = (fs, dir) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name)) } catch { return [] }
}

/** Every session's summary.json, newest written first. Stats only — nothing is parsed yet. */
function summaryFiles (fs, root) {
  const files = []
  for (const group of subdirs(fs, root)) {
    for (const dir of subdirs(fs, group)) {
      const p = path.join(dir, 'summary.json')
      try { files.push({ p, dir, mt: fs.statSync(p).mtimeMs }) } catch { /* not a session (yet) */ }
    }
  }
  return files.sort((a, b) => b.mt - a.mt)
}

function listGrokSessions (fs, env, limit = 25) {
  const home = env.GROK_HOME || path.join(env.HOME || '', '.grok')
  const out = []
  for (const { p, dir } of summaryFiles(fs, path.join(home, 'sessions'))) {
    if (out.length >= limit) break
    let s
    try { s = grokSessionFromSummary(JSON.parse(fs.readFileSync(p, 'utf8')), path.basename(dir)) } catch { continue }
    if (!s) continue
    // What it was for and where it ended, for Home's "Today" line (#194315).
    const log = path.join(dir, 'updates.jsonl')
    let size = 0
    try { size = fs.statSync(log).size } catch {}
    const head = size ? readSlice(fs, log, 0, Math.min(size, HEAD_BYTES)) : ''
    const tail = size > HEAD_BYTES ? readSlice(fs, log, Math.max(0, size - TAIL_BYTES), Math.min(size, TAIL_BYTES)) : ''
    out.push({ ...s, digest: require('./session-digest').digestFor('grok', head, tail, s.updated_at, Date.now(), env) })
  }
  const at = (s) => { const t = Date.parse(s.updated_at || ''); return Number.isNaN(t) ? -Infinity : t }
  return out.sort((a, b) => at(b) - at(a))
}

module.exports = { grokSessionFromSummary, listGrokSessions }
