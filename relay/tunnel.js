#!/usr/bin/env node
'use strict'

/**
 * One Hive tunnel, run on the node that owns it (#188585). This is what `iris hive tunnel <port>`
 * starts; it is also usable on its own.
 *
 *   node relay/tunnel.js --name demo --port 3000 [--staging]
 *
 * Token: on every (re)connect it asks the IRIS API for a fresh registration token for this name
 * (POST {IRIS_API_BASE}/api/v6/nodes/tunnels, bearer IRIS_API_KEY — env only, never argv, so it is
 * not visible in `ps`). The API refuses a name owned by another account. HIVE_TUNNEL_TOKEN skips
 * the API (for operators testing a relay by hand).
 *
 * Certificate: generated and kept HERE, in ~/.iris/tunnels/<name>/ (0600), issued by Let's Encrypt
 * through the relay with TLS-ALPN-01, renewed when 30 days remain. The relay never sees the key.
 *
 * Output: one JSON object per line on stdout — {event: ready|cert|down|error|closed, ...} — so the
 * CLI can render it and a script can parse it.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { connectTunnel } = require('./client')
const { obtainCertificate } = require('./acme')
const { shouldReplaceAccount, replaceAccountKey } = require('./acme-account')
const x509 = require('./x509')

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d }
const flag = (k) => process.argv.includes('--' + k)
const say = (event, extra = {}) => process.stdout.write(JSON.stringify({ event, ...extra, at: new Date().toISOString() }) + '\n')

const name = String(arg('name', '')).toLowerCase()
const port = Number(arg('port', 0))
const host = arg('host', '127.0.0.1')
// The legacy single relay: every zone it serves, FIRST = the one shown. One certificate covers all.
const legacyZones = (process.env.HIVE_RELAY_ZONES || process.env.HIVE_RELAY_ZONE || 't.heyiris.io').split(',').map((z) => z.trim().toLowerCase()).filter(Boolean)
const relayHost = process.env.HIVE_RELAY_HOST || 'relay.t.heyiris.io'
const relayAddr = process.env.HIVE_RELAY_ADDR || relayHost
const staging = flag('staging')
const RENEW_DAYS = 30

if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name) || !(port > 0 && port < 65536)) {
  console.error('usage: relay/tunnel.js --name <lowercase-name> --port <local port> [--host 127.0.0.1] [--staging]')
  process.exit(2)
}

const dir = path.join(os.homedir(), '.iris', 'tunnels', name + (staging ? '.staging' : ''))
fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
const file = (f) => path.join(dir, f)

function keyFile (f) {
  if (!fs.existsSync(file(f))) fs.writeFileSync(file(f), x509.newKey().export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  return crypto.createPrivateKey(fs.readFileSync(file(f)))
}
let accountKey = keyFile('account.key')
let accountFailures = 0 // in a row, with this account key
const certKey = keyFile('node.key')

function savedCert (r) {
  const hosts = r.hosts
  try {
    const pem = fs.readFileSync(path.join(r.dir, 'cert.pem'), 'utf8')
    const c = new crypto.X509Certificate(pem)
    // A saved certificate that misses a zone (one was added) is re-issued, not served half-valid.
    if (!hosts.every((h) => c.checkHost(h))) return null
    return { pem, notAfter: new Date(c.validTo) }
  } catch { return null }
}

/** A registration token, and the relays the platform wants this tunnel on (#194957). */
async function getGrant () {
  if (process.env.HIVE_TUNNEL_TOKEN) return { token: process.env.HIVE_TUNNEL_TOKEN, relays: null }
  const base = String(process.env.IRIS_API_BASE || 'https://heyiris.io').replace(/\/$/, '')
  const key = process.env.IRIS_API_KEY
  if (!key) throw new Error('not signed in to IRIS (IRIS_API_KEY is not set)')
  const res = await fetch(`${base}/api/v6/nodes/tunnels`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ name })
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const e = new Error(body.error || body.message || `IRIS refused the tunnel name (HTTP ${res.status})`)
    e.final = res.status === 403 || res.status === 409 || res.status === 422
    throw e
  }
  return { token: body.data.token, relays: body.data.relays || null }
}
const getToken = async () => (await getGrant()).token

/**
 * Which relays to hold a tunnel on, in order — FIRST is the primary (#194957). HIVE_RELAYS (JSON,
 * for operators) wins, then the list the platform sent with the token, then the one legacy relay.
 * A relay with no id keeps the legacy file layout, so an upgrade does not re-issue certificates.
 */
function pickRelays (fromApi) {
  let list = null
  try { if (process.env.HIVE_RELAYS) list = JSON.parse(process.env.HIVE_RELAYS) } catch (e) { say('error', { message: `HIVE_RELAYS is not JSON: ${e.message}` }) }
  if (!Array.isArray(list) || !list.length) list = Array.isArray(fromApi) && fromApi.length ? fromApi : null
  const clean = (list || []).map((r) => ({
    id: String(r.id || '').toLowerCase(),
    host: String(r.host || '').toLowerCase(),
    // Where to dial, when that is not the control host's own DNS (operators, tests). Never from the API.
    addr: list === fromApi ? null : (r.addr ? String(r.addr) : null),
    port: Number(r.port || 443),
    zones: (Array.isArray(r.zones) ? r.zones : []).map((z) => String(z).toLowerCase()).filter(Boolean)
  })).filter((r) => /^[a-z0-9-]{1,32}$/.test(r.id) && r.host && r.zones.length)
  const uniq = clean.filter((r, i) => clean.findIndex((o) => o.id === r.id) === i)
  if (uniq.length) return uniq.map((r) => ({ ...r, addr: r.addr || r.host }))
  return [{ id: null, host: relayHost, addr: relayAddr, port: Number(process.env.HIVE_RELAY_PORT || 443), zones: legacyZones }]
}

/** ~/.iris/tunnels/<name>/status.json — which relays this tunnel is live on; the daemon reports it. */
function writeStatus (relays) {
  const doc = {
    name,
    relays: relays.map((r) => ({ id: r.id, host: r.host, url: `https://${r.hosts[0]}`, up: !!r.up, since: r.since || null })),
    updated_at: new Date().toISOString()
  }
  try {
    fs.writeFileSync(file('status.json.tmp'), JSON.stringify(doc, null, 2), { mode: 0o600 })
    fs.renameSync(file('status.json.tmp'), file('status.json'))
  } catch (e) { say('error', { message: `status: ${e.message}` }) }
}

;(async () => {
  let first
  try {
    // First token outside connectTunnel, so "this name belongs to someone else" is a clear,
    // final error instead of a reconnect loop.
    first = await getGrant()
  } catch (e) {
    say('error', { message: e.message, final: true })
    process.exit(1)
  }
  const relays = pickRelays(first.relays)
  for (const r of relays) {
    r.hosts = r.zones.map((z) => `${name}.${z}`)
    r.dir = r.id && relays.length > 1 ? path.join(dir, 'relays', r.id) : dir
    fs.mkdirSync(r.dir, { recursive: true, mode: 0o700 })
    r.up = false
  }
  writeStatus(relays)
  let firstTokenUsed = false
  const token = async () => { if (!firstTokenUsed) { firstTokenUsed = true; return first.token } return getToken() }
  let refused = 0

  async function ensureCert (r) {
    const c = savedCert(r)
    if (!r.tunnel || r.renewing || (c && c.notAfter - Date.now() > RENEW_DAYS * 86400e3)) return
    r.renewing = true
    try {
      const got = await obtainCertificate({
        names: r.hosts, accountKey, certKey, directory: staging ? 'staging' : 'production',
        setChallenge: (n, ch) => r.tunnel.setChallenge(n, ch)
      })
      fs.writeFileSync(path.join(r.dir, 'cert.pem'), got.cert, { mode: 0o600 })
      r.tunnel.setCertificate(got.cert, certKey)
      say('cert', { relay: r.id, notAfter: got.notAfter.toISOString(), issuer: staging ? 'staging' : 'letsencrypt' })
      r.failures = 0
      accountFailures = 0
    } catch (e) {
      // Keep serving the old certificate if there is one; try again soon — 2, 4, 8 … max 60 min.
      r.failures = (r.failures || 0) + 1
      const inMin = Math.min(2 ** r.failures, 60)
      say('error', { relay: r.id, message: `certificate: ${e.message}`, retryInMinutes: inMin })
      if (shouldReplaceAccount(e, ++accountFailures)) {
        try {
          replaceAccountKey(dir, x509.newKey().export({ type: 'pkcs8', format: 'pem' }))
          accountKey = crypto.createPrivateKey(fs.readFileSync(file('account.key')))
          accountFailures = 0
          say('account', { relay: r.id, replaced: true, reason: (e.acme && e.acme.type) || e.message })
        } catch (err) { say('error', { relay: r.id, message: `could not replace the account key: ${err.message}` }) }
      }
      setTimeout(() => ensureCert(r), inMin * 60e3)
    } finally { r.renewing = false }
  }

  // One relay, started on its own: a relay that is down must not hold up the others, and
  // connectTunnel does not resolve until a relay first accepts.
  async function startRelay (r) {
    let t
    try {
      t = await connectTunnel({
        relay: { host: r.addr, port: r.port }, relayHost: r.host, name, target: { host, port }, reconnect: true,
        getToken: token
      })
    } catch (e) {
      // "name in use" on one relay while another holds it (two names for the same relay during a
      // move) clears when that one lets go — try again later. A refused token is final everywhere.
      if (relays.length > 1 && /name in use/.test(e.message) && !/suspended/.test(e.message)) {
        say('error', { relay: r.id, message: e.message, retryInSeconds: 60 })
        setTimeout(() => startRelay(r), 60e3)
        return
      }
      say('error', { relay: r.id, message: e.message, final: true })
      if (++refused >= relays.length) process.exit(1)
      return
    }
    r.tunnel = t
    const mark = (up) => { r.up = up; r.since = new Date().toISOString(); writeStatus(relays) }
    mark(true)
    t.on('down', () => { mark(false); say('down', { relay: r.id }) })
    t.on('ready', (h) => { mark(true); say('ready', { relay: r.id, url: `https://${h}` }) })
    t.on('warn', (e) => say('error', { relay: r.id, message: e.message }))
    const have = savedCert(r)
    if (have) t.setCertificate(have.pem, certKey)
    say('ready', { relay: r.id, url: `https://${r.hosts[0]}`, certificate: have ? 'saved' : 'requesting' })
    await ensureCert(r)
    setInterval(() => ensureCert(r), 12 * 3600e3).unref()
  }
  for (const r of relays) startRelay(r)

  const stop = () => { for (const r of relays) if (r.tunnel) r.tunnel.close(); for (const r of relays) r.up = false; writeStatus(relays); say('closed'); process.exit(0) }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const forMs = Number(arg('for-ms', 0))
  if (forMs > 0) setTimeout(stop, forMs)
})()
