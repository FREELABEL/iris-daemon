'use strict'

/**
 * Derive a session's status from when it was last touched.
 *
 * THE BUG THIS REPLACES: `status: s.status || 'active'`. Whenever a provider gave no status —
 * which is always, for opencode — the daemon stamped 'active'. Measured on the live fleet:
 * 40 sessions across two machines, ONE distinct status value ('active'), oldest last touched
 * 15 DAYS ago and still reported as running.
 *
 * That is not "sessions never expire". It is absence being recorded as activity, which is the
 * same defect as everything else in this codebase: a field that cannot distinguish two states,
 * and therefore answers the only question anyone asks it ("what is running right now?")
 * wrongly and confidently.
 *
 * The thresholds are deliberately coarse. The point is not precision, it is that a
 * fortnight-old session must not look like a live one.
 */

const ACTIVE_MS = 30 * 60 * 1000        // touched within half an hour
const IDLE_MS = 24 * 60 * 60 * 1000     // touched today

/**
 * @param {string|null|undefined} updatedAt ISO timestamp from the provider
 * @param {number} [now] epoch ms, injectable so this is testable without faking clocks
 * @returns {'active'|'idle'|'stale'|'unknown'}
 */
function deriveSessionStatus (updatedAt, now = Date.now()) {
  if (!updatedAt) return 'unknown'

  const t = Date.parse(updatedAt)
  // An unparseable timestamp is NOT a fresh session. Returning 'active' here would
  // reintroduce the bug through the back door for any provider with a malformed date.
  if (Number.isNaN(t)) return 'unknown'

  // A timestamp in the future is a clock problem, not activity. Treat it as unknown rather
  // than crediting it — clock skew across a fleet is normal and must not read as "running".
  if (t > now + ACTIVE_MS) return 'unknown'

  const age = now - t
  if (age <= ACTIVE_MS) return 'active'
  if (age <= IDLE_MS) return 'idle'
  return 'stale'
}

/**
 * A session's status and measured activity (epic #185632, step 4b).
 *
 * opencode's /session/status can say a session is WORKING (busy) or RETRYING — facts from the server
 * running it (see lib/opencode-activity.js). Those make it `active` regardless of `updated_at`, which a
 * long tool call does not touch. With no measurement the status stays derived from the timestamp and
 * `activity` is null: "not measured", never "waiting" — absence from every status map proves nothing.
 */
function sessionActivity (s, now = Date.now()) {
  const activity = s && (s.activity === 'working' || s.activity === 'retrying' || s.activity === 'idle') ? s.activity : null
  // MEASURED idle (#190954) — its own server answered and it is not generating — beats a recent
  // timestamp: a chat touched two minutes ago that finished its turn is idle, not "active".
  const touched = deriveSessionStatus(s && s.updated_at, now)
  const derived = activity === 'idle' ? (touched === 'active' ? 'idle' : touched) : activity ? 'active' : touched
  return {
    status: isWaitingOnPerson(s, derived) ? 'needs_you' : derived,
    activity
  }
}

/**
 * `needs_you` (#188536): the transcript ends on a question nobody has answered
 * (lib/session-waiting.js). Only for a session that has spoken TODAY — a question left on a prompt
 * three days ago is almost always a closed terminal, and paging someone about it is noise. The
 * question itself still travels in `waiting`; only the status is withheld.
 */
function isWaitingOnPerson (s, derived) {
  const w = s && s.waiting
  if (!w || w.kind !== 'question' || !Array.isArray(w.questions) || w.questions.length === 0) return false
  // A question held by the answer hook is held by a LIVE process — that is proof of life on its own.
  if (w.held === true) return true
  return derived === 'active' || derived === 'idle'
}

/**
 * How many sessions the daemon asks each provider for. One constant, used by both the fetch and
 * the truncation check, so "hit the cap" cannot drift from the cap itself.
 */
const SESSIONS_PER_PROVIDER_LIMIT = 25

/**
 * The session fields of a heartbeat (epic #185632, step 1).
 *
 * The list alone cannot say whether it is complete. Measured: two live Macs reported exactly 50
 * — 25 per provider × 2 — and the platform had no way to tell that from a real count, because
 * the daemon knew which providers it had cut or could not reach and only logged it.
 *
 * Presence rules, which the server relies on:
 *   - not reportable  → {} — "no update, keep what you have". No truncation facts either: they
 *                        would describe a list that was not refreshed.
 *   - reportable      → the list AND both provider lists, [] meaning "checked, none". Omitting
 *                        them would read as an older daemon that cannot tell.
 */
function sessionReportFields ({ reportable, sessions, truncated, unreachable, reason } = {}) {
  // WHY nothing was reported (#195015). A Windows machine sat online for 55 days with its session
  // list frozen and nothing anywhere said why — every refresh failed and was only logged. The reason
  // travels on its own key, so `active_sessions` keeps its presence rule ("absent = no update").
  if (reportable !== true) {
    return typeof reason === 'string' && reason ? { sessions_unreported: { reason: reason.slice(0, 300), at: new Date().toISOString() } } : {}
  }
  return {
    active_sessions: Array.isArray(sessions) ? sessions : [],
    sessions_truncated: Array.isArray(truncated) ? [...truncated] : [],
    sessions_unreachable: Array.isArray(unreachable) ? [...unreachable] : [],
    sessions_limit_per_provider: SESSIONS_PER_PROVIDER_LIMIT
  }
}

/**
 * The rows of a provider this cycle could not reach, carried from the last cycle (#190956).
 *
 * A partial failure still reports — what we learned is true — but the server REPLACES the list, so
 * a provider that timed out for one cycle lost every row: on a loaded Mac, every IRIS Desktop chat
 * vanished from the fleet for that heartbeat (measured 2026-10-23, 1,625 timeouts in one log), and
 * `iris hive ask` said "No session matching" for a live chat. The last known rows stand in; their
 * MEASUREMENT does not (activity is re-derived as unmeasured, status from updated_at), and the
 * provider is still named unreachable, so nothing claims to be fresh.
 */
function carryUnreachable (previous, unreachable, now = Date.now()) {
  const gone = new Set(Array.isArray(unreachable) ? unreachable : [])
  if (!gone.size || !Array.isArray(previous)) return []
  return previous
    .filter((r) => r && gone.has(r.provider))
    .map((r) => ({ ...r, ...sessionActivity({ updated_at: r.updated_at, waiting: r.waiting }, now), carried: true }))
}

/**
 * Where the session refresh asks the bridge (#195015).
 *
 * It asked `localhost`, while the bridge listens on 127.0.0.1 (BRIDGE_BIND_HOST). On Windows
 * `localhost` resolves to ::1 first, and a Node without dual-stack fallback then gets ECONNREFUSED
 * from every provider: every refresh was "could not reach anything", so the heartbeat omitted the
 * list and the server kept the last one forever. And it read the port from A2A_PORT while the bridge
 * listens on BRIDGE_PORT. Same host and the same port variable as the listener, now.
 */
function bridgeTarget (env = process.env) {
  const bind = String(env.BRIDGE_BIND_HOST || '').trim()
  const host = !bind || bind === '0.0.0.0' || bind === '::' || bind === 'localhost' ? '127.0.0.1' : bind
  const port = parseInt(env.BRIDGE_PORT || env.A2A_PORT || '3200', 10)
  return { host, port: Number.isInteger(port) && port > 0 ? port : 3200 }
}

/** One sentence for `sessions_unreported` from the per-provider failures of a refresh. */
function unreportedReason (failures, target) {
  const list = Array.isArray(failures) ? failures : []
  if (!list.length) return null
  const kinds = [...new Set(list.map((f) => f.why))]
  return `could not ask the local bridge at ${target.host}:${target.port} for any provider (${kinds.join('; ')})`
}

module.exports = { bridgeTarget, unreportedReason, carryUnreachable, deriveSessionStatus, sessionActivity, ACTIVE_MS, IDLE_MS, SESSIONS_PER_PROVIDER_LIMIT, sessionReportFields }
