'use strict'
/**
 * Read Apple Mail / Messages through IRIS Desktop when macOS refuses this daemon (2026-12-11).
 *
 * launchd starts the daemon, so macOS treats its node as a program of its own and wants a Full Disk
 * Access grant for it by hand: find ~/.iris/runtime/node-…/bin/node, add it in System Settings,
 * restart the daemon. Alex: "how come I have to do all this weird hacky work just to read my Apple
 * Mail?" IRIS.app is normally granted already, and its engine is the app's own child, so the engine
 * can do the read under that grant (POST /iris/local-store/query, iris-opencode-src).
 *
 * Only the person's own engines are asked (~/.iris/desktop-engine.json and ~/.iris/servers, owner-
 * only files, live pids, loopback). An engine too old to have the route answers 404 and is skipped.
 * When none can read, the caller keeps its own "grant Full Disk Access" message.
 */
const { publishedEngines } = require('./engine-auth')

class IrisReadUnavailable extends Error {}

async function post (engines, route, body, { fetchImpl, timeoutMs }) {
  const reasons = []
  for (const e of engines) {
    let res
    try {
      res = await fetchImpl(`${e.base}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: e.authorization },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      })
    } catch (err) {
      reasons.push(`${e.base}: ${err.message}`)
      continue
    }
    if (res.status === 404) { reasons.push(`${e.base}: IRIS is too old to read for the daemon`); continue }
    let out = null
    try { out = await res.json() } catch { /* not JSON */ }
    if (out && out.ok) return out
    // A bad query is the same answer from every engine: say it instead of trying the next one.
    if (out && !out.denied && res.status === 400) throw new Error(out.error || 'IRIS refused the read')
    reasons.push(`${e.base}: ${(out && out.error) || `HTTP ${res.status}`}`)
  }
  throw new IrisReadUnavailable(engines.length ? reasons.join('; ') : 'IRIS Desktop is not running')
}

/** Rows for one read-only statement against "mail" or "imessage", read by IRIS. */
async function queryViaIris (store, sql, opts = {}) {
  const engines = opts.engines || publishedEngines()
  const out = await post(engines, '/iris/local-store/query', { store, sql }, {
    fetchImpl: opts.fetchImpl || fetch, timeoutMs: opts.timeoutMs || 25000
  })
  return Array.isArray(out.rows) ? out.rows : []
}

/** One message's raw .emlx bytes and where IRIS found it, read by IRIS. */
async function mailBodyViaIris (rowid, mailbox, opts = {}) {
  const engines = opts.engines || publishedEngines()
  const out = await post(engines, '/iris/local-store/mail-body', { rowid, mailbox }, {
    fetchImpl: opts.fetchImpl || fetch, timeoutMs: opts.timeoutMs || 15000
  })
  return { raw: Buffer.from(String(out.emlx || ''), 'base64'), path: out.path || '', partial: !!out.partial }
}

/** The driver's own message, plus what to do when IRIS could not help either. */
function deniedEverywhere (tccMessage, err) {
  const why = err instanceof IrisReadUnavailable ? err.message : String((err && err.message) || err)
  return new Error(`${tccMessage} (Opening IRIS Desktop also works, if IRIS has Full Disk Access — tried: ${why})`)
}

module.exports = { queryViaIris, mailBodyViaIris, deniedEverywhere, IrisReadUnavailable }
