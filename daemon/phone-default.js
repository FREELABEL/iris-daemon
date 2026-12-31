'use strict'

/**
 * Phone & browser access ON by default once the machine is signed in as its owner (#198027).
 *
 * Before this, ~/.iris/phone.json had to be written by `iris hive phone on`, run by hand on the
 * machine. Nobody did, so heyiris.io/app and the IRIS iPhone app listed the machine and could not
 * open it until the person walked back to it. Alex's decision: a verified email turns it on. Every
 * way to sign in to IRIS proves the email (Google, Apple, an emailed code, a magic link), so the
 * condition is "this machine is signed in as the person who owns it".
 *
 * This turns it on ONCE, the same way a person does — by running `iris hive phone on --yes --json`
 * (the CLI reserves <machine>-phone with the platform, opens the relay tunnel, and records both in
 * phone.json; tunnel-keepalive.js keeps it up from then on). One implementation, not two.
 *
 * It only ever acts when ALL of these hold:
 *   - ~/.iris/phone.json does not exist. Any file at all — on, off, unreadable — is the owner's
 *     switch and is never touched. "Off" (`iris hive phone off`, the Settings switch) writes
 *     {"enabled": false}, so turning it off sticks forever;
 *   - "Allow access to this computer" is not off (~/.iris/remote-access.json {"allow": false} wins);
 *   - IRIS_PHONE_ACCESS is not "off";
 *   - not an IRIS cloud machine (/opt/iris-machine): its supervisor already turns phone access on
 *     at first boot (machine/rootfs/supervisor.sh first_boot_phone) and owns that, as before;
 *   - the node's owner (the heartbeat's user_id) is the account the CLI is signed in as
 *     (IRIS_USER_ID in ~/.iris/sdk/.env, which IRIS Desktop's sign-in writes too) and that account
 *     has a key. The tunnel name is reserved by whoever the CLI is signed in as, and the platform
 *     issues phone passes only to the name's holder, so a different account would claim a name
 *     the owner's phone can never use;
 *   - the IRIS CLI is installed.
 *
 * On success phone.json gains "enabledBy": "default" (and "enabledAt"), so Settings can say why it
 * is on and anyone reading the file can tell it from a person's choice. On failure the CLI rolls
 * back to {"enabled": false}; that rollback would read as the owner turning it off, so the file is
 * removed again when it is exactly what the failed run left, and a later tick retries (backing off).
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile } = require('child_process')
const { remoteAccessAllowed, remoteAccessFile } = require('./remote-access')

const MACHINE_MARK = '/opt/iris-machine'
// After a failure: 2 min, 10 min, 30 min, then every 2 h. Never gives up: a machine offline for a
// day still turns on when it comes back.
const BACKOFF_MS = [2 * 60e3, 10 * 60e3, 30 * 60e3, 2 * 3600e3]
const RUN_TIMEOUT_MS = 3 * 60e3
// The CLI picks <machine>-phone. That name can be held by someone else on the relay; after this
// many failures use one that includes the account id, as the cloud supervisor does.
const FALLBACK_NAME_AFTER = 3

const phoneFile = (home = os.homedir()) => path.join(home, '.iris', 'phone.json')

function defaultFindIris (home = os.homedir()) {
  for (const p of [path.join(home, '.iris/bin/iris'), '/usr/local/bin/iris', '/opt/homebrew/bin/iris', '/usr/bin/iris', path.join(home, '.local/bin/iris')]) {
    try { fs.accessSync(p, fs.constants.X_OK); return p } catch {}
  }
  return null
}

/** Who the CLI is signed in as: IRIS_USER_ID and whether a key sits next to it in ~/.iris/sdk/.env. */
function cliIdentity (home = os.homedir()) {
  try {
    const raw = fs.readFileSync(path.join(home, '.iris', 'sdk', '.env'), 'utf8')
    const val = (k) => { const m = raw.match(new RegExp(`^${k}=(.*)$`, 'm')); return m ? m[1].trim().replace(/^["']|["']$/g, '') : '' }
    const userId = val('IRIS_USER_ID')
    return { userId: userId && userId !== '0' ? userId : null, hasKey: !!(val('IRIS_API_KEY') || val('FL_API_TOKEN')) }
  } catch {
    return { userId: null, hasKey: false }
  }
}

/** `<node name>-u<user id>-phone`, a valid relay label (≤ 63, [a-z0-9-]), as the cloud supervisor falls back to. */
function fallbackTunnelName (nodeName, userId) {
  const suffix = `-u${userId}-phone`
  const base = String(nodeName || '')
    .toLowerCase()
    .replace(/\.local$/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63 - suffix.length)
    .replace(/-+$/, '')
  return `${base || 'hive'}${suffix}`
}

/**
 * Why phone access must NOT be turned on by default here, or null when it should be. Pure apart from
 * the reads it is given, so every rule is testable.
 */
function whyNot ({ home, env = process.env, ownerUserId, irisBin, isMachine = false, exists = fs.existsSync }) {
  if (String(env.IRIS_PHONE_ACCESS || '').toLowerCase() === 'off') return 'IRIS_PHONE_ACCESS=off'
  if (isMachine) return 'an IRIS cloud machine: its supervisor turns phone access on at first boot'
  if (exists(phoneFile(home))) return 'phone.json exists: the owner has set it (on or off)'
  if (!remoteAccessAllowed(remoteAccessFile(home))) return '"Allow access to this computer" is off'
  if (!ownerUserId) return "this machine's owner is not known yet (no heartbeat)"
  const me = cliIdentity(home)
  if (!me.userId || !me.hasKey) return 'the IRIS CLI is not signed in'
  if (String(me.userId) !== String(ownerUserId)) return `signed in as account ${me.userId}, but this machine belongs to account ${ownerUserId}`
  if (!irisBin) return 'the IRIS CLI is not installed'
  return null
}

function runCli (bin, args, { timeout }) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, maxBuffer: 1024 * 1024, env: process.env }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err ? err.message : null })
    })
  })
}

/** The last JSON object the CLI printed, or null. */
function lastJson (text) {
  const lines = String(text || '').trim().split('\n').reverse()
  for (const l of lines) {
    const t = l.trim()
    if (!t.startsWith('{')) continue
    try { return JSON.parse(t) } catch {}
  }
  try { return JSON.parse(String(text || '')) } catch { return null }
}

function readRaw (file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function writeAtomic (file, obj) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, file)
}

class PhoneDefault {
  /**
   * @param {object} o
   * @param {() => (string|number|null)} o.getOwnerUserId  the node's owner, from the heartbeat
   * @param {() => (string|null)} [o.getNodeName]
   */
  constructor ({
    getOwnerUserId,
    getNodeName = () => null,
    home = os.homedir(),
    env = process.env,
    isMachine = () => fs.existsSync(MACHINE_MARK),
    findIris = () => defaultFindIris(home),
    run = runCli,
    now = () => Date.now(),
    log = (m) => console.log(`[phone] ${m}`)
  }) {
    Object.assign(this, { getOwnerUserId, getNodeName, home, env, isMachine, findIris, run, now, log })
    this.running = null
    this.failures = 0
    this.nextTryAt = 0
    this.lastReason = undefined
    this.done = false
  }

  /** Called on the phone timer (every 15 s). Cheap when there is nothing to do. Returns the run, if one started. */
  tick () {
    if (this.done || this.running || this.now() < this.nextTryAt) return null
    const ownerUserId = this.getOwnerUserId()
    const irisBin = this.findIris()
    const reason = whyNot({ home: this.home, env: this.env, ownerUserId, irisBin, isMachine: this.isMachine() })
    if (reason) {
      // Once per reason, not every 15 s.
      if (reason !== this.lastReason) this.log(`not turning phone access on by default: ${reason}`)
      this.lastReason = reason
      return null
    }
    this.lastReason = null
    this.running = this._turnOn(irisBin, ownerUserId).finally(() => { this.running = null })
    return this.running
  }

  async _turnOn (irisBin, ownerUserId) {
    const file = phoneFile(this.home)
    // Wall clock, compared with the file's mtime below (this.now() is the scheduling clock).
    const startedAt = Date.now()
    const args = ['hive', 'phone', 'on', '--yes', '--json']
    if (this.failures >= FALLBACK_NAME_AFTER) args.push('--name', fallbackTunnelName(this.getNodeName(), ownerUserId))
    this.log(`signed in as this machine's owner: turning phone & browser access on (${irisBin} ${args.join(' ')})`)
    const r = await this.run(irisBin, args, { timeout: RUN_TIMEOUT_MS })
    const out = lastJson(r.stdout)
    const raw = readRaw(file)
    if (r.code === 0 && out && out.ok === true && raw && raw.enabled === true) {
      if (!raw.enabledBy) {
        try { writeAtomic(file, { ...raw, enabledBy: 'default', enabledAt: new Date(this.now()).toISOString() }) } catch (e) { this.log(`on, but could not mark phone.json: ${e.message}`) }
      }
      this.done = true
      this.failures = 0
      this.log(`phone & browser access on by default: ${out.url || raw.url || '(address pending)'}`)
      return { ok: true, url: out.url || raw.url || null }
    }
    // The CLI rolls a failed start back to {"enabled": false, …} — that is not the owner turning it
    // off. Remove it when it is exactly what this run left (written since we started, off, no tunnel,
    // no address), so the machine stays "never set" and a later tick tries again.
    let removed = false
    try {
      const st = fs.statSync(file)
      if (st.mtimeMs >= startedAt - 1000 && raw && raw.enabled === false && !raw.tunnel && !raw.url && !raw.enabledBy) {
        fs.unlinkSync(file)
        removed = true
      }
    } catch { /* no file: nothing to undo */ }
    this.failures += 1
    this.nextTryAt = this.now() + BACKOFF_MS[Math.min(this.failures - 1, BACKOFF_MS.length - 1)]
    const why = (out && out.error) || r.error || r.stderr.trim().split('\n').pop() || `exit ${r.code}`
    this.log(`turning phone access on by default failed (try ${this.failures}${removed ? ', rolled back' : ''}): ${why}`)
    return { ok: false, error: why }
  }
}

module.exports = { PhoneDefault, whyNot, cliIdentity, fallbackTunnelName, phoneFile, lastJson, BACKOFF_MS, FALLBACK_NAME_AFTER }
