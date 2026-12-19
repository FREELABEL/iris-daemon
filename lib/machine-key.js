'use strict'

/**
 * A shared IRIS machine's own key (#195866, fl-iris-api#580).
 *
 * A rented/shared machine no longer runs on the owner's full-access sign-in: the platform gives it an
 * `iris_mk_…` key limited to a set of abilities (the owner can switch it to Full access). It lives where
 * every sign-in lives, IRIS_API_KEY in ~/.iris/sdk/.env, read by the engine at start and by every `iris`
 * command.
 *
 * The platform RE-MINTS it (node-key rotation when someone is cut off, or the owner revoking it). The
 * old one then answers 401 {error:"invalid_machine_key"}. The new one is handed out exactly once, to the
 * machine itself, by its node key:
 *
 *   POST /api/v6/nodes/{id}/access/key/claim  → {data:{key_id, key, full, abilities}} | 404 nothing_to_claim
 *
 * MachineKeyClaimer does that: after a node-key rotation was picked up, on an invalid_machine_key seen
 * anywhere, and once at start. It writes the key (atomic, 0600) and drops ~/.iris/machine/restart-engine,
 * which the machine supervisor turns into a clean engine restart (the engine reads its key at start).
 * At most once a minute. A platform without the route (404/405) changes nothing. Only on an IRIS machine:
 * on a personal computer sdk/.env is the person's own sign-in and is never overwritten.
 *
 * A key never appears in a log line.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')

const CLAIM_PATH = (nodeId) => `/api/v6/nodes/${encodeURIComponent(nodeId)}/access/key/claim`
const MIN_INTERVAL_MS = 60 * 1000
const KEY_RE = /^[A-Za-z0-9_.|:-]{16,512}$/

const isMachineKey = (k) => typeof k === 'string' && k.startsWith('iris_mk_')

const sdkEnvPath = (home = os.homedir()) => path.join(home, '.iris', 'sdk', '.env')
const restartEnginePath = (home = os.homedir()) => path.join(home, '.iris', 'machine', 'restart-engine')
// The daemon's own copy of the key it collected (#197054). The machine image's boot step rewrites
// sdk/.env from the boot env, which holds the key the machine was created with, revoked once this
// one was collected. Machines on an image older than the fix lose the collected key on every restart;
// this copy, which nothing else writes, lets the daemon put it back.
const keptKeyPath = (home = os.homedir()) => path.join(home, '.iris', 'machine', 'machine-key')

/** IRIS_API_KEY from an sdk .env, or null. */
function readSdkKey (envPath = sdkEnvPath()) {
  try { return (fs.readFileSync(envPath, 'utf8').match(/^IRIS_API_KEY=(.+)$/m) || [])[1]?.trim() || null } catch { return null }
}

/** Replace (or add) IRIS_API_KEY in an sdk .env, keeping every other line. Atomic, 0600 from the first byte. */
function writeSdkKey (envPath, key) {
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new Error('not a key')
  let text = ''
  try { text = fs.readFileSync(envPath, 'utf8') } catch { /* new file */ }
  const lines = text ? text.replace(/\n$/, '').split('\n') : []
  let done = false
  const out = lines.map((l) => {
    if (/^IRIS_API_KEY=/.test(l)) { if (done) return null; done = true; return `IRIS_API_KEY=${key}` }
    return l
  }).filter((l) => l !== null)
  if (!done) out.push(`IRIS_API_KEY=${key}`)
  fs.mkdirSync(path.dirname(envPath), { recursive: true, mode: 0o700 })
  const tmp = `${envPath}.${process.pid}.tmp`
  const fd = fs.openSync(tmp, 'w', 0o600)
  try { fs.writeSync(fd, out.join('\n') + '\n'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, envPath)
}

const mentionsInvalidMachineKey = (text) => typeof text === 'string' && /invalid_machine_key/.test(text)

const HINT_MARK = 'needs Full access on this computer'

/** Plain words for a 403 ability_missing, or null. Names the ability when the platform does. */
function abilityHint (text) {
  if (typeof text !== 'string' || !/ability_missing/.test(text)) return null
  const ability = (text.match(/"ability"\s*:\s*"([^"]{1,80})"/) || [])[1]
  return `[IRIS] This ${HINT_MARK}${ability ? ` (it uses "${ability}")` : ''}: the machine's own key is limited. ` +
    'The owner can give it Full access in IRIS (this computer → Access).'
}

/** A task result with the hint appended to output/error where they show an ability_missing. Same object when nothing to add. */
function withAbilityHint (result) {
  if (!result || typeof result !== 'object') return result
  const texts = [result.output, result.error, result.stdout, result.stderr].filter((t) => typeof t === 'string')
  const hint = texts.map(abilityHint).find(Boolean)
  if (!hint || texts.some((t) => t.includes(HINT_MARK))) return result
  const out = { ...result }
  for (const k of ['output', 'error']) if (typeof out[k] === 'string' && (k === 'output' || out[k])) out[k] = out[k] ? `${out[k]}\n\n${hint}` : hint
  return out
}

class MachineKeyClaimer {
  /**
   * @param {object} o
   * @param {() => string|null} o.getNodeId
   * @param {(path: string) => Promise<any>} o.request  POST with the node key; rejects with err.statusCode
   * @param {() => boolean} [o.enabled]  only on an IRIS machine (IRIS_MACHINE=1)
   */
  constructor ({ getNodeId, request, envPath = sdkEnvPath(), restartFile = restartEnginePath(), keptFile = keptKeyPath(), enabled = () => process.env.IRIS_MACHINE === '1', now = () => Date.now(), log = (m) => console.log(`[machine-key] ${m}`) }) {
    Object.assign(this, { getNodeId, request, envPath, restartFile, keptFile, enabled, now, log })
    this.lastAt = null
    this.running = null
    this.lastClaimedAt = null
  }

  /**
   * At start: if a boot step put a different key in sdk/.env than the machine key this daemon
   * collected, put the collected one back and ask for an engine restart (#197054). Never throws.
   */
  restore () {
    if (!this.enabled()) return { restored: false, skipped: 'not an IRIS machine' }
    let kept = null
    try { kept = fs.readFileSync(this.keptFile, 'utf8').trim() } catch { return { restored: false, skipped: 'nothing kept' } }
    if (!isMachineKey(kept) || !KEY_RE.test(kept)) return { restored: false, skipped: 'nothing usable kept' }
    if (readSdkKey(this.envPath) === kept) return { restored: false, skipped: 'already in place' }
    try { writeSdkKey(this.envPath, kept) } catch (err) {
      this.log(`could not put the collected machine key back (${err.code || err.message})`)
      return { restored: false, error: 'write failed' }
    }
    const restart = this._askRestart()
    this.log('a boot step had replaced the collected machine key in ~/.iris/sdk/.env; put it back' + (restart ? ' and asked for an engine restart' : ''))
    return { restored: true, restart }
  }

  _keep (key) {
    try {
      fs.mkdirSync(path.dirname(this.keptFile), { recursive: true, mode: 0o700 })
      const tmp = `${this.keptFile}.${process.pid}.tmp`
      fs.writeFileSync(tmp, key + '\n', { mode: 0o600 })
      fs.chmodSync(tmp, 0o600)
      fs.renameSync(tmp, this.keptFile)
    } catch { /* best effort: sdk/.env already holds it */ }
  }

  _askRestart () {
    try {
      fs.mkdirSync(path.dirname(this.restartFile), { recursive: true, mode: 0o700 })
      fs.writeFileSync(this.restartFile, new Date(this.now()).toISOString() + '\n', { mode: 0o600 })
      return true
    } catch { return false }
  }

  /** Collect a re-minted machine key, if there is one. Never throws; never more than once a minute. */
  claim (why) {
    if (this.running) return this.running
    if (!this.enabled()) return Promise.resolve({ claimed: false, skipped: 'not an IRIS machine' })
    const nodeId = this.getNodeId()
    if (!nodeId) return Promise.resolve({ claimed: false, skipped: 'not registered yet' })
    if (this.lastAt !== null && this.now() - this.lastAt < MIN_INTERVAL_MS) return Promise.resolve({ claimed: false, skipped: 'tried less than a minute ago' })
    this.lastAt = this.now()
    this.running = this._claim(nodeId, why).finally(() => { this.running = null })
    return this.running
  }

  async _claim (nodeId, why) {
    let body
    try {
      body = await this.request(CLAIM_PATH(nodeId))
    } catch (err) {
      const status = Number(err && err.statusCode)
      // 404: nothing waiting (or an older platform without the route); 405 likewise. Nothing to do.
      if (status === 404 || status === 405) return { claimed: false, status }
      this.log(`could not ask for a new machine key (${why}): ${status ? `HTTP ${status}` : (err && err.code) || 'network error'}; will try again`)
      return { claimed: false, status: status || null }
    }
    const d = body && typeof body === 'object' ? (body.data || body) : null
    const key = d && d.key
    if (typeof key !== 'string' || !KEY_RE.test(key)) {
      this.log(`the platform's answer for a new machine key (${why}) had no usable key; nothing changed`)
      return { claimed: false, error: 'bad shape' }
    }
    try {
      writeSdkKey(this.envPath, key)
    } catch (err) {
      this.log(`got a new machine key but could not save it (${err.code || err.message}); it cannot be collected again — the owner must re-connect this computer`)
      return { claimed: false, error: 'write failed' }
    }
    this.lastClaimedAt = this.now()
    this._keep(key)
    const restart = this._askRestart()
    this.log(`collected a new machine key (${why}; ${d.full ? 'Full access' : `${Array.isArray(d.abilities) ? d.abilities.length : 0} abilities`}), saved it to ~/.iris/sdk/.env` +
      (restart ? ' and asked for an engine restart' : '; could not ask for an engine restart — it picks the key up on its next start'))
    return { claimed: true, full: !!d.full, restart }
  }
}

module.exports = { MachineKeyClaimer, writeSdkKey, readSdkKey, isMachineKey, keptKeyPath, abilityHint, withAbilityHint, mentionsInvalidMachineKey, sdkEnvPath, restartEnginePath, CLAIM_PATH }
