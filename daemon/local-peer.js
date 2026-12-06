'use strict'

/**
 * Which local user opened a TCP connection to this daemon (#195839, epic #195776).
 *
 * The daemon's HTTP API (127.0.0.1:3200) has no auth of its own: anything on the machine that can
 * reach loopback could run a script as the daemon's user (/execute-script), read or delete its files,
 * and so on. On a personal computer that is the owner. On a shared IRIS machine the agent's commands
 * run as a separate, unprivileged OS user (`iris-agent`) precisely so they cannot reach the owner's
 * keys — and this API would hand them straight back.
 *
 * Linux lists every TCP socket in the network namespace in /proc/net/tcp{,6} WITH the uid that owns
 * it. For an accepted connection the client's end is the row whose local port is our peer's port and
 * whose remote port is our own; its uid is who connected. No extra privilege needed.
 *
 * `guard()` is express middleware, on when IRIS_DAEMON_LOCAL_UIDS is set (the machine image sets it
 * to "self"): a local connection from any uid other than the daemon's own (or root) is refused with
 * 403, except GET /health (the CLI reads the node id from it). A local connection whose owner cannot
 * be determined is refused too. Connections from another host are not local and are left to the
 * routes' own auth, as before.
 */

const fs = require('fs')

const hexPort = (p) => Number(p).toString(16).toUpperCase().padStart(4, '0')

/** Parse /proc/net/tcp text into rows {localPort, remPort, uid}. */
function parseProcNetTcp (text) {
  const rows = []
  for (const line of String(text || '').split('\n').slice(1)) {
    const f = line.trim().split(/\s+/)
    if (f.length < 8) continue
    const lp = f[1].split(':').pop()
    const rp = f[2].split(':').pop()
    const uid = Number(f[7])
    if (!/^[0-9A-F]{4}$/i.test(lp) || !/^[0-9A-F]{4}$/i.test(rp) || !Number.isInteger(uid)) continue
    rows.push({ localPort: lp.toUpperCase(), remPort: rp.toUpperCase(), uid })
  }
  return rows
}

const defaultRead = (f) => { try { return fs.readFileSync(f, 'utf8') } catch { return '' } }

/**
 * The uid that owns the client end of a local connection, or null when no such socket is in this
 * network namespace (the peer is on another host, or the platform has no /proc/net).
 */
function peerUid ({ remotePort, localPort }, read = defaultRead) {
  if (!remotePort || !localPort) return null
  const want = { localPort: hexPort(remotePort), remPort: hexPort(localPort) }
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    for (const r of parseProcNetTcp(read(f))) {
      if (r.localPort === want.localPort && r.remPort === want.remPort) return r.uid
    }
  }
  return null
}

const isLoopback = (addr) => /^(127\.|::1$|::ffff:127\.)/.test(String(addr || ''))

/**
 * Express middleware. `allowUids` defaults to the daemon's own uid and root. Off (a no-op) unless
 * `enabled`; never on a platform without /proc/net (macOS, Windows).
 */
function guard ({ enabled = !!process.env.IRIS_DAEMON_LOCAL_UIDS, allowUids, read = defaultRead, platform = process.platform, log = (m) => console.warn(`[local-api] ${m}`) } = {}) {
  if (!enabled || platform !== 'linux') return (req, res, next) => next()
  const allow = new Set(allowUids || [process.getuid(), 0])
  let said = new Set()
  return (req, res, next) => {
    const sock = req.socket || {}
    const uid = peerUid({ remotePort: sock.remotePort, localPort: sock.localPort }, read)
    if (uid === null && !isLoopback(sock.remoteAddress)) return next() // another host: the routes' own auth
    if (uid !== null && allow.has(uid)) return next()
    if (req.method === 'GET' && (req.path === '/health' || req.path === '/daemon/health')) return next()
    const key = `${uid}`
    if (!said.has(key)) { said.add(key); log(`refused a local request from uid ${uid === null ? 'unknown' : uid}: only the daemon's own user may use this API on a shared machine`) }
    if (said.size > 100) said = new Set()
    res.status(403).json({ error: 'local_api_owner_only', message: 'This machine\'s daemon API is not available to the agent\'s user.' })
  }
}

module.exports = { guard, peerUid, parseProcNetTcp, hexPort, isLoopback }
