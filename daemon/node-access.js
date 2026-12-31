'use strict'

/**
 * Who may still use this machine, as the platform says right now (epic #195776, #195843).
 *
 * A phone pass (hp2, phone-endpoint.js) is checked offline: an HMAC with the node key, good until it
 * expires. On its own that means removing someone from a shared machine does not cut them off; their
 * pass keeps working until it runs out. So the daemon asks the platform, at start and every 60 s:
 *
 *   GET /api/v6/nodes/{id}/access   (node key)
 *   → {data: {node_id, mode, owner_id, member_ids: [int], member_pass_ttl_s, key_rotated_at}}
 *
 * and keeps {owner_id, member_ids}. The phone gate then refuses an hp2 pass whose viewer is neither
 * (403 "no longer a member"), and open streams of that viewer are closed on the next sync.
 *
 * NEVER ANSWERED = TODAY'S BEHAVIOUR. A platform without the endpoint (404/405), or one we have not
 * reached yet, leaves `known()` false and `allows()` true for everyone: an older platform must not
 * lock the owner's own phone out. Once it HAS answered, a later failure (network, 5xx) keeps the last
 * answer instead of falling back to "everyone": a removal is not undone by the platform being down.
 *
 * A 401 means the node key was rotated (the platform rotates it when the owner cuts someone off).
 * `onKeyRejected` is called so the daemon can pick up the new key without a restart.
 */

const PATH = (nodeId) => `/api/v6/nodes/${encodeURIComponent(nodeId)}/access`
const SYNC_MS = 60 * 1000
// A member pass is issued for member_pass_ttl_s (1 h); a little clock skew is tolerated, no more.
const MEMBER_TTL_DEFAULT_S = 3600
const MEMBER_TTL_SKEW_S = 300

const posInt = (n) => Number.isSafeInteger(n) && n > 0

/** The access answer, checked. Null when it is not one (so the caller keeps what it had). */
function parseAccess (body) {
  const d = body && typeof body === 'object' && body.data && typeof body.data === 'object' ? body.data : body
  if (!d || typeof d !== 'object') return null
  const ownerId = Number(d.owner_id)
  if (!posInt(ownerId)) return null
  if (!Array.isArray(d.member_ids)) return null
  const memberIds = d.member_ids.map(Number).filter(posInt)
  const ttl = Number(d.member_pass_ttl_s)
  return {
    nodeId: d.node_id != null ? String(d.node_id) : null,
    mode: typeof d.mode === 'string' ? d.mode : null,
    ownerId,
    memberIds: new Set(memberIds),
    memberPassTtlS: posInt(ttl) ? Math.min(ttl, MEMBER_TTL_DEFAULT_S) : MEMBER_TTL_DEFAULT_S,
    keyRotatedAt: typeof d.key_rotated_at === 'string' ? d.key_rotated_at : null
  }
}

class NodeAccess {
  /**
   * @param {object} o
   * @param {() => string|null} o.getNodeId
   * @param {(path: string) => Promise<any>} o.request  GET with the node key; rejects with err.statusCode on HTTP errors
   * @param {() => any} [o.onKeyRejected]  called on a 401 (the key was rotated)
   * @param {(ownerId: number) => any} [o.onOwner]  called after every answer, with the owner it names
   * @param {() => boolean} [o.awaitingOwner]  a machine made ahead of time that nobody has taken yet
   */
  constructor ({ getNodeId, request, onKeyRejected = () => {}, onOwner = () => {}, awaitingOwner = () => false, now = () => Date.now(), log = (m) => console.log(`[access] ${m}`) }) {
    Object.assign(this, { getNodeId, request, onKeyRejected, onOwner, awaitingOwner, now, log })
    this.state = null
    this.syncedAt = null
    this.lastError = null
    this.running = null
    this.askedAt = 0
  }

  /** Has the platform ever answered? Until it has, nobody is refused (today's behaviour). */
  known () { return !!this.state }

  /**
   * May this viewer use the machine? `who` is the decoded hp2 viewer, or null for an hp1 pass (the
   * owner). True for everyone while the platform has never answered.
   */
  allows (who) {
    if (who && !this.state) this._firstVisitor()
    if (!who || !this.state) return true
    return who.id === this.state.ownerId || this.state.memberIds.has(who.id)
  }

  /** Someone holds a signed pass for a machine nobody owned: ask who owns it now, not in a minute. */
  _firstVisitor () {
    if (this.now() - this.askedAt < 2000 || !this.awaitingOwner()) return
    this.askedAt = this.now()
    this.sync()
  }

  /**
   * The longest pass a non-owner may present, in seconds; null (no extra cap) until the platform has
   * answered — an older platform still mints 12 h passes for everyone, and they keep working.
   */
  memberMaxTtlS () {
    return this.state ? this.state.memberPassTtlS + MEMBER_TTL_SKEW_S : null
  }

  /** One fetch. Never throws; never overlaps itself. */
  sync () {
    if (this.running) return this.running
    this.running = this._sync().finally(() => { this.running = null })
    return this.running
  }

  async _sync () {
    const nodeId = this.getNodeId()
    if (!nodeId) return { ok: false, skipped: 'not registered yet' }
    let body
    try {
      body = await this.request(PATH(nodeId))
    } catch (err) {
      const status = Number(err && err.statusCode)
      if (status === 401) {
        this._say('the platform rejected the node key (rotated?) — picking up the new one')
        try { await this.onKeyRejected() } catch (e) { this.log(`key pick-up failed: ${e.message}`) }
        return { ok: false, status }
      }
      // 404/405: a platform without /access. Nothing changes: never answered stays "everyone".
      if (status === 404 || status === 405) { this._say('this platform has no access list (older API); phone passes work as before'); return { ok: false, status } }
      this._say(`could not fetch the access list (${status || (err && err.message) || 'error'}); keeping the last one`)
      return { ok: false, status: status || null }
    }
    const next = parseAccess(body)
    if (!next) { this._say('the access list was not in the expected shape; keeping the last one'); return { ok: false, error: 'bad shape' } }
    if (next.nodeId && String(next.nodeId) !== String(nodeId)) { this._say('the access list is for another node; ignored'); return { ok: false, error: 'other node' } }
    const before = this.state
    this.state = next
    this.syncedAt = this.now()
    this.lastError = null
    try { this.onOwner(next.ownerId) } catch (e) { this.log(`could not save the owner: ${e.code || e.message}`) }
    if (before) {
      const gone = [...before.memberIds].filter((id) => !next.memberIds.has(id))
      if (gone.length) this.log(`no longer members: ${gone.join(', ')}`)
    }
    return { ok: true }
  }

  /** Say a problem once, not every minute. */
  _say (msg) {
    if (msg !== this.lastError) this.log(msg)
    this.lastError = msg
  }

  /** For the heartbeat: what the daemon is enforcing (ids only, no names). */
  report () {
    if (!this.state) return { known: false }
    return {
      known: true,
      mode: this.state.mode,
      owner_id: this.state.ownerId,
      members: this.state.memberIds.size,
      key_rotated_at: this.state.keyRotatedAt,
      synced_at: this.syncedAt ? new Date(this.syncedAt).toISOString() : null
    }
  }
}

module.exports = { NodeAccess, parseAccess, SYNC_MS, MEMBER_TTL_SKEW_S, MEMBER_TTL_DEFAULT_S }
