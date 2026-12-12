'use strict'

// The local Hive inbox store, and keeping it from ever being the only copy (#195014).
//
// A person reinstalled and updated the daemon, moved to a new UI, and believed every Hive message
// was gone. The rules this module holds:
//
//   1. THE STORE LIVES OUTSIDE THE INSTALL. ~/.iris/hive/inbox — never under ~/.iris/bridge (or
//      ~/.iris/daemon), which an update swaps (bridge -> bridge.prev, bridge.next -> bridge) and a
//      reinstall deletes. assertOutsideInstall() refuses to run with an inbox inside the code.
//   2. THE SERVER KEEPS HISTORY. Every message is kept by fl-iris-api after delivery
//      (GET /api/v6/node-agent/inbox/history). On start the daemon pages through it and writes back
//      whatever the local manifest is missing — a reinstall or a new machine gets its history back.
//   3. CLEAR ARCHIVES, IT NEVER DELETES. clear marks rows archived (here and on the server) and
//      they can be restored for 30 days; only archived rows older than that are removed locally,
//      and the server keeps them for its own retention (365 days by default) regardless.

const fs = require('fs')
const os = require('os')
const path = require('path')

const RESTORE_WINDOW_DAYS = 30
const FILE_PAYLOAD_DAYS = 14
const DAY = 24 * 60 * 60 * 1000

function inboxDir (home = os.homedir()) {
  return path.join(home, '.iris', 'hive', 'inbox')
}

function manifestPath (dir) {
  return path.join(dir, '.manifest.jsonl')
}

/** Is `child` inside `parent` (or the same path)? */
function isInside (child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * The inbox must not live in anything an update or a reinstall replaces. `installRoots` are the
 * code folders (this checkout, ~/.iris/bridge, ~/.iris/daemon and their .prev/.next siblings).
 */
function assertOutsideInstall (dir, installRoots) {
  for (const root of installRoots.filter(Boolean)) {
    if (isInside(dir, root)) {
      throw new Error(`The Hive inbox (${dir}) is inside the install folder ${root}; an update or reinstall would delete it`)
    }
  }
  return dir
}

/** Every folder a daemon update or reinstall replaces, for a given home. */
function installRoots (home = os.homedir(), codeRoot = path.join(__dirname, '..')) {
  const iris = path.join(home, '.iris')
  return [
    codeRoot,
    ...['bridge', 'daemon'].flatMap((n) => [n, `${n}.prev`, `${n}.next`, `${n}.next.stage`, `${n}.failed`].map((x) => path.join(iris, x))),
  ]
}

function readManifest (dir) {
  const p = manifestPath(dir)
  if (!fs.existsSync(p)) return []
  return fs.readFileSync(p, 'utf-8').split('\n').filter((l) => l.trim()).map((line) => {
    try { return JSON.parse(line) } catch { return { __raw: line } }
  })
}

/** Atomic: a crash mid-write leaves the old manifest, never half of one. */
function writeManifest (dir, rows) {
  fs.mkdirSync(dir, { recursive: true })
  const p = manifestPath(dir)
  const tmp = `${p}.${process.pid}.tmp`
  fs.writeFileSync(tmp, rows.map((r) => (r && r.__raw ? r.__raw : JSON.stringify(r))).join('\n') + (rows.length ? '\n' : ''))
  fs.renameSync(tmp, p)
}

function stamp (iso) {
  const d = new Date(iso || Date.now())
  return (isNaN(d.getTime()) ? new Date() : d).toISOString().replace(/[T:]/g, '-').replace(/\.\d+Z$/, '')
}

/** A local manifest row for one server history message (no row of ours had it). */
function rowFromServer (dir, m) {
  const receivedAt = m.delivered_at || m.created_at || new Date().toISOString()
  const isFile = m.type === 'file'
  const body = String(m.body || '')
  // A file's bytes are not part of the history (its download link is short-lived): the message
  // and the file's name come back, the file itself has to be sent again.
  const text = isFile ? `${body}${body ? '\n\n' : ''}[file ${(m.meta && m.meta.file_name) || ''} — restored from history; the file itself was not kept]`.trim() : body
  const fileName = `${stamp(receivedAt)}_restored_${String(m.id).replace(/[^a-zA-Z0-9]/g, '')}.txt`
  fs.writeFileSync(path.join(dir, fileName), text + '\n')
  return {
    id: `h${m.id}`,
    task_id: m.task_id || null,
    server_id: String(m.id),
    file: fileName,
    type: isFile ? 'text' : (m.type || 'message'),
    from_node: (m.sender && m.sender.machine) || 'Unknown',
    from_user: (m.sender && m.sender.account) || null,
    received_at: new Date(receivedAt).toISOString(),
    size_bytes: Buffer.byteLength(text, 'utf-8'),
    read: !!m.read_at,
    original_name: (m.meta && m.meta.file_name) || null,
    message: text.substring(0, 500) || null,
    url: (m.meta && m.meta.url) || null,
    item: (m.meta && m.meta.handoff && m.meta.handoff.item) || null,
    status: null,
    result: null,
    burn: !!(m.meta && m.meta.burn),
    archived_at: m.archived_at || null,
    restored_from_server: true,
  }
}

/**
 * Merge server history into the local manifest. Adds what is missing; marks read and archived what
 * the server says is. Never removes a local row. Returns what it did, and the task ids archived
 * here but not on the server (a clear made while the server could not be reached) so the caller
 * can push them.
 */
function mergeServerHistory (dir, messages, now = Date.now()) {
  fs.mkdirSync(dir, { recursive: true })
  const rows = readManifest(dir)
  const byTask = new Map(rows.filter((r) => r.task_id).map((r) => [r.task_id, r]))
  const byServer = new Map(rows.filter((r) => r.server_id).map((r) => [r.server_id, r]))
  const out = { added: 0, updated: 0, skipped: 0, archiveOnServer: [] }

  for (const m of messages || []) {
    if (!m || m.id === undefined || m.id === null) continue
    const local = (m.task_id && byTask.get(m.task_id)) || byServer.get(String(m.id))
    // A burn-after-read message that was read is gone on purpose: never bring it back.
    const burned = m.meta && m.meta.burn && (m.read_at || m.meta.burned)
    if (!local) {
      const archivedLongAgo = m.archived_at && now - new Date(m.archived_at).getTime() > RESTORE_WINDOW_DAYS * DAY
      if (burned || archivedLongAgo) { out.skipped++; continue }
      const row = rowFromServer(dir, m)
      rows.push(row)
      if (row.task_id) byTask.set(row.task_id, row)
      byServer.set(row.server_id, row)
      out.added++
      continue
    }
    let changed = false
    if (!local.server_id) { local.server_id = String(m.id); changed = true }
    if (m.read_at && !local.read) { local.read = true; changed = true }
    if (m.archived_at && !local.archived_at) { local.archived_at = m.archived_at; changed = true }
    if (!m.archived_at && local.archived_at && local.task_id) out.archiveOnServer.push(local.task_id)
    if (changed) out.updated++
  }

  if (out.added || out.updated) writeManifest(dir, rows)
  return out
}

function selectRows (rows, { ids, taskIds, all } = {}) {
  const idSet = new Set(ids || [])
  const taskSet = new Set(taskIds || [])
  return rows.filter((r) => !r.__raw && (all || idSet.has(r.id) || (r.task_id && taskSet.has(r.task_id))))
}

/** Clear = archive. Returns the rows archived (their task ids go to the server too). */
function archive (dir, which = { all: true }, now = new Date()) {
  const rows = readManifest(dir)
  const hit = selectRows(rows, which).filter((r) => !r.archived_at)
  for (const r of hit) r.archived_at = now.toISOString()
  if (hit.length) writeManifest(dir, rows)
  return hit
}

/** Undo a clear: everything archived in the last 30 days (or the given rows). */
function restore (dir, which = { all: true }, now = Date.now()) {
  const rows = readManifest(dir)
  const hit = selectRows(rows, which)
    .filter((r) => r.archived_at && now - new Date(r.archived_at).getTime() <= RESTORE_WINDOW_DAYS * DAY)
  for (const r of hit) r.archived_at = null
  if (hit.length) writeManifest(dir, rows)
  return hit
}

/** The inbox as a reader sees it: not archived unless asked. */
function list (dir, { archived = false } = {}) {
  return readManifest(dir).filter((r) => !r.__raw && (archived === 'all' ? true : archived ? !!r.archived_at : !r.archived_at))
}

/**
 * Housekeeping. Replaces the old "delete everything older than 14 days" (#195014):
 *   - archived rows past the 30-day restore window: row and body removed (the server still has them)
 *   - a received FILE's bytes past 14 days: the file is removed, the row stays (payload_pruned)
 *   - messages: kept.
 */
function prune (dir, now = Date.now()) {
  const rows = readManifest(dir)
  if (!rows.length) return { removed: 0, payloads: 0 }
  const keep = []
  let removed = 0
  let payloads = 0
  const unlink = (f) => { try { const p = path.join(dir, path.basename(f)); if (fs.existsSync(p)) fs.unlinkSync(p) } catch {} }
  for (const r of rows) {
    if (r.__raw) { keep.push(r); continue }
    if (r.archived_at && now - new Date(r.archived_at).getTime() > RESTORE_WINDOW_DAYS * DAY) {
      if (r.file) unlink(r.file)
      removed++
      continue
    }
    if (r.type === 'file' && r.file && !r.payload_pruned && now - new Date(r.received_at).getTime() > FILE_PAYLOAD_DAYS * DAY) {
      unlink(r.file)
      r.payload_pruned = true
      payloads++
    }
    keep.push(r)
  }
  if (removed || payloads) writeManifest(dir, keep)
  return { removed, payloads }
}

/**
 * Page the server's history for this machine into the local store. `cloud` is the daemon's
 * CloudClient (anything with get/post). Never throws: an unreachable server leaves the local
 * inbox exactly as it was.
 */
async function syncFromServer (cloud, dir = inboxDir(), { pageSize = 200, maxPages = 100 } = {}) {
  const total = { added: 0, updated: 0, skipped: 0, pages: 0, pushedArchives: 0, error: null }
  try {
    let after = 0
    const toArchive = []
    for (let i = 0; i < maxPages; i++) {
      const page = await cloud.get(`/api/v6/node-agent/inbox/history?after=${after}&limit=${pageSize}`)
      const r = mergeServerHistory(dir, (page && page.messages) || [])
      total.added += r.added; total.updated += r.updated; total.skipped += r.skipped; total.pages++
      toArchive.push(...r.archiveOnServer)
      if (!page || !page.next_after) break
      after = page.next_after
    }
    if (toArchive.length) {
      await cloud.post('/api/v6/node-agent/inbox/archive', { task_ids: [...new Set(toArchive)] })
      total.pushedArchives = toArchive.length
    }
  } catch (e) {
    total.error = e.message
  }
  return total
}

module.exports = {
  RESTORE_WINDOW_DAYS,
  inboxDir,
  manifestPath,
  isInside,
  installRoots,
  assertOutsideInstall,
  readManifest,
  writeManifest,
  mergeServerHistory,
  archive,
  restore,
  list,
  prune,
  syncFromServer,
}
