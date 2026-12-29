'use strict'

/**
 * IRIS Desktop on this machine, reached from the owner's IRIS iPhone app (#194511, ADR-03
 * "Sign in with IRIS, choose a machine").
 *
 *   phone ──https──▶ <name>.t.heyiris.io (Hive relay, blind byte pipe) ──▶ this server on 127.0.0.1
 *         ──▶ IRIS Desktop's engine (127.0.0.1:<port> from ~/.iris/desktop-engine.json)
 *
 * The relay has no auth of its own: whatever listens behind a tunnel is on the public internet. So
 * this server passes NOTHING to the engine without a token the platform signed for this node:
 *
 *   hp2.<nodeId>.<expUnix>.<nonce>.<viewer>.<hex hmac-sha256(nodeApiKey, "hp2|nodeId|exp|nonce|viewer")>
 *   hp1.<nodeId>.<expUnix>.<nonce>.<hex hmac-sha256(nodeApiKey, "hp1|nodeId|exp|nonce")>   (older API)
 *
 * `POST /api/v6/nodes/{id}/phone-token` issues it, to the node's owner or a trusted share, for 12 h.
 *
 * WHO IS CONNECTING (#194804). hp1 names the machine only, so everything reached the engine as the
 * owner. hp2 also signs <viewer>: base64url (no padding) of {"id":<int>,"name":"…","role":"owner"|
 * "<share role>","avatar":"https://…"?}, taken by the platform from its database. The relay passes
 * that segment, byte for byte, to the engine as `X-Iris-Viewer`. Every inbound header whose name
 * starts with `x-iris-viewer` is deleted first, on every request, hp1 or hp2, so a phone can never
 * claim an identity. An hp1 pass (old API, old app) still works: no viewer header, i.e. the owner. Unlike hv1
 * (inference-endpoint.js) it is reusable until it expires: a phone makes many requests and holds an
 * event stream. The key is the node's api_key, read live because a healed node rotates it.
 *
 * The phone sends the token as `Authorization: Basic base64("iris:<token>")` (what packages/app
 * sends for a username/password server), as `Bearer <token>`, or as `?iris_token=` where it cannot
 * set a header (WebSocket). Once it checks out, the caller's Authorization and `iris_token` are
 * dropped and the engine's own Basic credentials are added — read from desktop-engine.json on every
 * request, because Desktop picks a new password on every launch. Host becomes 127.0.0.1:<port>: the
 * engine refuses any other Host with 403. HTTP, SSE and WebSocket (the PTY) pass through unbuffered.
 *
 * "Allow access to this computer" OFF (~/.iris/remote-access.json, #192964 W2) refuses everything
 * with 403, valid token or not. Off unless ~/.iris/phone.json says {"enabled": true}. The tunnel is
 * recorded in phone.json the same way inference.json records it, and tunnel-keepalive.js restarts it.
 *
 * THE SCREEN (#196094). On a machine with a screen (the desktop image), /__iris/screen/… goes to the
 * screen's viewer (noVNC + websockify on 127.0.0.1:6080) instead of the engine, behind the SAME gate:
 * the same pass, the switch, "Allow access to this computer", membership. One more rule: the OWNER
 * only. The screen shows and controls everything on the machine, which is more than a shared member's
 * chat reaches, so an hp2 pass whose role is not "owner" is refused (403). The engine's credentials
 * and the viewer header are never sent there. /__iris/screen/ itself sends the browser to the viewer
 * page, connected and scaled to the phone: open <url>/__iris/screen/?iris_token=<pass>.
 *
 * IRIS DESKTOP IS CLOSED. The app still gets {"error":"desktop_not_running"}; a browser's page load
 * gets a page (phone-page.js, #198122) that waits and opens IRIS when it is back. Behind the same gate:
 *   GET  /__iris/state   {"state": running | restarting | starting | closed | closed_no_start | failed}
 *   POST /__iris/start   opens IRIS Desktop here (desktop-launch.js). Needs `x-iris-start: 1`, which
 *                        another site cannot send. Refused while IRIS closed only moments ago: that is
 *                        usually an update, and opening the app mid-install can break the install.
 *   POST /__iris/restart closes an engine that is stuck AND left behind by a closed app, then opens
 *                        IRIS Desktop (stuck-engine.js). Same header. Refused in every other case.
 */

const http = require('http')
const net = require('net')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const os = require('os')
const { desktopEngines } = require('../lib/engine-auth')
const { remoteAccessAllowed, remoteAccessFile } = require('./remote-access')
const { desktopLauncher, launch } = require('./desktop-launch')
const { closedPage, refusedPage, kindOf, PAGE_HEADERS, START, RESTART, STATE } = require('./phone-page')
const { EngineWatch, leftoverEngine, closeLeftover } = require('./stuck-engine')

const PREFIX = 'hp1'
const PREFIX2 = 'hp2'
const VIEWER_HEADER = 'x-iris-viewer'
// The platform caps the viewer JSON at 600 bytes; base64 of that is 800 characters.
const VIEWER_MAX_BYTES = 600
// The platform issues 12 h; an hour of clock skew is tolerated, nothing longer.
const MAX_TTL_S = 13 * 3600
const DEFAULTS = { enabled: false, port: 3291, url: null }
// Where the IRIS app runs: Tauri's webview on iOS/macOS, and on Windows/Android.
const APP_ORIGINS = new Set(['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost'])
const HOP = new Set(['connection', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'authorization'])
const HEALTH = '/__iris/healthz'
const NOT_A_MEMBER = { error: 'no longer a member' }
const KEY_CHANGED = { error: 'machine_key_changed', message: 'machine key changed — owner must re-connect' }
// Until node-access.js has an answer from the platform: everyone with a valid pass, as before.
const OPEN_ACCESS = { allows: () => true, memberMaxTtlS: () => null }
const SCREEN_PREFIX = '/__iris/screen'
const SCREEN_OWNER_ONLY = { error: 'screen_owner_only', message: "Only this machine's owner can see its screen." }
const SCREEN_NONE = { error: 'no_screen', message: 'This machine has no screen (it is not a desktop machine).' }
// The viewer page, connected, scaled to the window, reconnecting, its WebSocket under our prefix.
const SCREEN_VIEWER = 'vnc.html?autoconnect=1&resize=scale&reconnect=1&path=__iris%2Fscreen%2Fwebsockify'
/** IRIS closed less than this ago is "restarting" (an update took 48 s), not "closed". */
const RESTART_GRACE_MS = 90_000
/** A start we asked for has this long to answer before the page says it did not. */
const START_WAIT_MS = 45_000
const LOOK_EVERY_MS = 10_000
const LOOK_WAIT_MS = 1000
/** A page load the engine accepted but has not begun to answer by now gets the page, not a blank tab. */
const PAGE_WAIT_MS = 20_000
const OFF = { error: 'remote_access_off', message: 'Remote access to this computer is off (IRIS Desktop → Settings → Hive → "Allow access to this computer").' }

const settingsFile = (home = os.homedir()) => path.join(home, '.iris', 'phone.json')

/** How old a tunnel status can be and still count; the runner rewrites it on every change. */
const STATUS_MAX_AGE_MS = 7 * 24 * 3600e3

/**
 * The relay addresses this machine's phone tunnel is live on, primary first (#194957), from the
 * runner's ~/.iris/tunnels/<name>/status.json. Empty when there is no status (an older runner):
 * the caller then falls back to the address recorded in phone.json, exactly as before.
 */
function liveUrls (home, s) {
  const name = s && s.tunnel && s.tunnel.name
  if (!name || !/^[a-z0-9-]{1,63}$/.test(name)) return []
  // A runner that died leaves its last status behind, saying "up": no live runner, no live relay.
  if (!require('./tunnel-keepalive').runningPid(home, name)) return []
  try {
    const st = JSON.parse(fs.readFileSync(path.join(home, '.iris', 'tunnels', name, 'status.json'), 'utf8'))
    if (!Array.isArray(st.relays) || Date.now() - Date.parse(st.updated_at) > STATUS_MAX_AGE_MS) return []
    return st.relays.filter((r) => r && r.up === true && typeof r.url === 'string' && /^https:\/\/[a-z0-9.-]+$/.test(r.url)).map((r) => r.url)
  } catch { return [] }
}

/** The owner's switch. Missing or unreadable = off. `tunnel` and `node` pass through for the keep-alive. */
function readSettings (home) {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFile(home), 'utf8'))
    const s = { ...DEFAULTS, ...raw }
    s.enabled = raw.enabled === true
    s.port = Number.isInteger(s.port) && s.port > 1024 && s.port < 65536 ? s.port : DEFAULTS.port
    s.url = typeof s.url === 'string' && /^https:\/\//.test(s.url) ? s.url.replace(/\/+$/, '') : null
    return s
  } catch {
    return { ...DEFAULTS }
  }
}

const mac = (key, nodeId, exp, nonce) =>
  crypto.createHmac('sha256', key).update(`${PREFIX}|${nodeId}|${exp}|${nonce}`).digest('hex')

/** What the platform does (mirrored in fl-iris-api). Exported for tests. */
function signToken ({ key, nodeId, ttlS = 12 * 3600, now = Date.now(), nonce = crypto.randomBytes(12).toString('hex') }) {
  const exp = Math.floor(now / 1000) + ttlS
  return `${PREFIX}.${nodeId}.${exp}.${nonce}.${mac(key, nodeId, exp, nonce)}`
}

const mac2 = (key, nodeId, exp, nonce, viewer) =>
  crypto.createHmac('sha256', key).update(`${PREFIX2}|${nodeId}|${exp}|${nonce}|${viewer}`).digest('hex')

const b64url = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** An hp2 pass, as the platform mints it (mirrored in fl-iris-api HivePhone::tokenFor). For tests. */
function signToken2 ({ key, nodeId, viewer, ttlS = 12 * 3600, now = Date.now(), nonce = crypto.randomBytes(12).toString('hex') }) {
  const exp = Math.floor(now / 1000) + ttlS
  const seg = typeof viewer === 'string' ? viewer : b64url(JSON.stringify(viewer))
  return `${PREFIX2}.${nodeId}.${exp}.${nonce}.${seg}.${mac2(key, nodeId, exp, nonce, seg)}`
}

/**
 * The viewer segment of a SIGNED hp2 pass, decoded and checked: {id, name, role, avatar?} or null.
 * id a positive integer, name a non-empty string of at most 120 characters, role a non-empty string
 * of at most 32, avatar (optional) an https URL of at most 300. Checked even though it is signed:
 * the engine trusts this header, so what reaches it has one shape.
 */
function decodeViewer (seg) {
  if (typeof seg !== 'string' || !/^[A-Za-z0-9_-]+$/.test(seg) || seg.length > Math.ceil(VIEWER_MAX_BYTES * 4 / 3)) return null
  const buf = Buffer.from(seg.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  if (!buf.length || buf.length > VIEWER_MAX_BYTES) return null
  let v
  try { v = JSON.parse(buf.toString('utf8')) } catch { return null }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  if (!Number.isSafeInteger(v.id) || v.id <= 0) return null
  if (typeof v.name !== 'string' || !v.name.trim() || [...v.name].length > 120) return null
  if (typeof v.role !== 'string' || !v.role || v.role.length > 32) return null
  const out = { id: v.id, name: v.name, role: v.role }
  if (v.avatar !== undefined && v.avatar !== null) {
    if (typeof v.avatar !== 'string' || v.avatar.length > 300 || !/^https:\/\//.test(v.avatar)) return null
    out.avatar = v.avatar
  }
  return out
}

/**
 * Check a token. Returns {ok:true, exp, viewer, who} or {ok:false, why}. Never throws. Reusable:
 * no nonce book. `memberMaxTtlS` (from node-access.js) caps a non-owner viewer's pass. `viewer` is the hp2 segment exactly as signed (null for hp1, i.e. the owner);
 * `who` is it decoded.
 */
function verifyToken (token, { key, nodeId, now = Date.now(), memberMaxTtlS = null }) {
  if (!key || !nodeId) return { ok: false, why: 'this node has no identity yet' }
  const parts = String(token || '').split('.')
  const v2 = parts.length === 6 && parts[0] === PREFIX2
  if (!v2 && (parts.length !== 5 || parts[0] !== PREFIX)) return { ok: false, why: 'not an IRIS phone token' }
  const [, tNode, tExp, nonce] = parts
  const viewer = v2 ? parts[4] : null
  const sig = parts[parts.length - 1]
  if (tNode !== String(nodeId)) return { ok: false, why: 'token is for another node' }
  const exp = /^\d+$/.test(tExp) ? Number(tExp) : NaN
  const nowS = Math.floor(now / 1000)
  if (!Number.isSafeInteger(exp) || exp < nowS) return { ok: false, why: 'token expired' }
  if (exp > nowS + MAX_TTL_S) return { ok: false, why: 'token lives too long' }
  if (!/^[a-f0-9]{16,64}$/.test(nonce)) return { ok: false, why: 'bad nonce' }
  const a = Buffer.from(String(sig), 'utf8')
  const b = Buffer.from(v2 ? mac2(key, tNode, exp, nonce, viewer) : mac(key, tNode, exp, nonce), 'utf8')
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, why: 'bad signature' }
  if (!v2) return { ok: true, exp, viewer: null, who: null }
  const who = decodeViewer(viewer)
  if (!who) return { ok: false, why: 'bad viewer' }
  // #195843: a member's pass lives 1 h (the platform's member_pass_ttl_s), so a removal the daemon
  // cannot see (platform unreachable) still ends within the hour. Applied once the platform has said
  // so (memberMaxTtlS set); an older platform's 12 h member passes keep working as before.
  if (memberMaxTtlS && who.role !== 'owner' && exp > nowS + memberMaxTtlS) return { ok: false, why: 'token lives too long' }
  return { ok: true, exp, viewer, who }
}

/**
 * The token a request carries, and its URL with `iris_token` removed. Header first; the query is
 * stripped whatever the header said, so the token never reaches the engine or its logs.
 */
// IRIS in the browser (#196231): the web app loads from this machine's own relay address, and a
// browser cannot put a header on the page's <script>/<link> loads. So a pass opened once with
// ?iris_token= becomes this cookie: host-only (__Host- forbids Domain), Secure, HttpOnly, Strict.
const PASS_COOKIE = '__Host-iris_pass'

function cookiePass (cookieHeader) {
  for (const part of String(cookieHeader || '').split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() === PASS_COOKIE) return part.slice(eq + 1).trim() || null
  }
  return null
}

/** The Cookie header without our pass, or undefined when nothing else is left. */
function withoutPassCookie (cookieHeader) {
  const keep = String(cookieHeader || '').split(';').map((p) => p.trim()).filter((p) => p && p.split('=')[0].trim() !== PASS_COOKIE)
  return keep.length ? keep.join('; ') : undefined
}

function extractToken (headers, rawUrl) {
  let token = null
  let fromQuery = false
  const auth = String(headers.authorization || '')
  if (/^bearer /i.test(auth)) token = auth.slice(7).trim()
  else if (/^basic /i.test(auth)) {
    let decoded = ''
    try { decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8') } catch {}
    const i = decoded.indexOf(':')
    const user = i > 0 ? decoded.slice(0, i) : ''
    const pass = i > 0 ? decoded.slice(i + 1) : ''
    // `iris` is the phone's sign-in path. `opencode` is what the app's "Connect by address" sends
    // (the engine's own username): an hp1 or hp2 pass there is accepted, and verified like any other.
    if (user === 'iris' || (user === 'opencode' && /^hp[12]\./.test(pass))) token = pass
  }
  const url = String(rawUrl || '/')
  const q = url.indexOf('?')
  if (q === -1) return { token: token || cookiePass(headers.cookie), fromQuery: false, url }
  const keep = []
  for (const part of url.slice(q + 1).split('&')) {
    const eq = part.indexOf('=')
    let k = eq === -1 ? part : part.slice(0, eq)
    try { k = decodeURIComponent(k.replace(/\+/g, ' ')) } catch {}
    if (k === 'iris_token') {
      if (!token && eq !== -1) { try { token = decodeURIComponent(part.slice(eq + 1).replace(/\+/g, ' ')); fromQuery = true } catch {} }
      continue
    }
    keep.push(part)
  }
  if (!token) token = cookiePass(headers.cookie)
  return { token, fromQuery, url: url.slice(0, q) + (keep.length ? '?' + keep.join('&') : '') }
}

/** Only a path on THIS machine: '//host' or '/\\host' would leave it (an open redirect). */
function sameOriginPath (url) {
  const u = String(url || '/')
  return u.startsWith('/') && !u.startsWith('//') && !u.startsWith('/\\') ? u : '/'
}

/** The tiny same-origin page that moves the browser to the clean address (HTML- and JS-escaped). */
function handoverPage (path) {
  const html = path.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const js = JSON.stringify(path).replace(/</g, '\\u003c')
  return `<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0;url=${html}"><title>IRIS</title><script>location.replace(${js})</script>`
}

/** A top-level page load (not fetch/XHR/EventSource): the only request worth turning into a cookie. */
function isNavigation (headers) {
  const mode = String(headers['sec-fetch-mode'] || '')
  if (mode) return mode === 'navigate'
  return String(headers.accept || '').includes('text/html')
}

const corsFor = (origin) => (origin && APP_ORIGINS.has(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {})

function send (res, status, body, origin) {
  if (res.headersSent) { res.end(); return }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...corsFor(origin) })
  res.end(JSON.stringify(body))
}

function refuseSocket (socket, status, body) {
  const text = JSON.stringify(body)
  const reason = http.STATUS_CODES[status] || 'Error'
  try {
    // destroyed once written: an upgrade socket is half-open by default and would linger otherwise
    socket.end(`HTTP/1.1 ${status} ${reason}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`, () => socket.destroy())
  } catch {}
}

/**
 * The request headers for the engine: the caller's, minus its credentials, hop-by-hop and ANY
 * x-iris-viewer* header it sent, plus ours — and, for an hp2 pass, X-Iris-Viewer as signed.
 */
function forwardHeaders (headers, engine, port, viewer = null) {
  const out = {}
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase()
    if (HOP.has(lk) || lk.startsWith(VIEWER_HEADER)) continue
    if (lk === 'cookie') { const rest = withoutPassCookie(v); if (rest) out[k] = rest; continue }
    out[k] = v
  }
  out.host = `127.0.0.1:${port}`
  out.authorization = engine.authorization
  if (viewer) out[VIEWER_HEADER] = viewer
  return out
}

/**
 * Handlers for requests and upgrades, with everything they depend on injected so tests drive them
 * with a stand-in engine and no daemon: getKey/getNodeId (live identity), settings() (the switch),
 * allowed() ("Allow access to this computer"), engine() (Desktop's {base, authorization} or null),
 * access (node-access.js: who the platform says may still use this machine, #195843).
 */
/** The path under /__iris/screen, or null when the request is not for the screen. */
function screenPath (url) {
  const u = String(url || '/')
  const q = u.indexOf('?')
  const p = q === -1 ? u : u.slice(0, q)
  if (p !== SCREEN_PREFIX && !p.startsWith(SCREEN_PREFIX + '/')) return null
  return (p.slice(SCREEN_PREFIX.length) || '/') + (q === -1 ? '' : u.slice(q))
}

/** Headers for the screen's viewer: the caller's, minus credentials, hop-by-hop, viewer headers and our cookie. */
function screenHeaders (headers, port) {
  const out = {}
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase()
    if (HOP.has(lk) || lk.startsWith(VIEWER_HEADER)) continue
    if (lk === 'cookie') { const rest = withoutPassCookie(v); if (rest) out[k] = rest; continue }
    out[k] = v
  }
  out.host = `127.0.0.1:${port}`
  return out
}

function createHandlers ({ getKey, getNodeId, settings, allowed, engine, screen = () => null, access = OPEN_ACCESS, keyRevoked = () => false, now = () => Date.now(), log = () => {}, desktop = null, name = () => null, pageWaitMs = PAGE_WAIT_MS }) {
  // Connections opened with an hp2 pass, by viewer id, so a removed member's open event streams and
  // terminals can be closed (dropRemoved) — not just their next request refused.
  const open = new Map()
  function track (id, sock) {
    if (!sock || sock.destroyed) return
    let set = open.get(id)
    if (!set) { set = new Set(); open.set(id, set) }
    if (set.has(sock)) return
    set.add(sock)
    sock.once('close', () => { set.delete(sock); if (!set.size && open.get(id) === set) open.delete(id) })
  }

  /** Close every open connection of a viewer the platform no longer lists. Returns how many. */
  function dropRemoved () {
    let n = 0
    for (const [id, set] of open) {
      if (access.allows({ id })) continue
      for (const sock of set) { sock.destroy(); n++ }
      open.delete(id)
    }
    return n
  }

  /** Shared gate for requests and upgrades: {status, body} to refuse, or {engine, port, url}. */
  function gate (req) {
    if (!allowed()) return { status: 403, body: OFF }
    if (!settings().enabled) return { status: 503, body: { error: 'phone_not_enabled' } }
    // The platform rotated the node key and the daemon could not pick up the new one (#195843): the old
    // key is dead, so no pass signed with it is honoured, whatever its expiry says.
    if (keyRevoked()) return { status: 401, body: KEY_CHANGED }
    const { token, url, fromQuery } = extractToken(req.headers, req.url)
    const v = verifyToken(token, { key: getKey(), nodeId: getNodeId(), now: now(), memberMaxTtlS: access.memberMaxTtlS() })
    if (!v.ok) { log(`refused: ${v.why}`); return { status: 401, body: { error: 'unauthorized', message: v.why } } }
    // A valid signature is not enough once the owner has removed this person (#195843).
    if (v.who && !access.allows(v.who)) { log(`refused: viewer ${v.who.id} is no longer a member`); return { status: 403, body: NOT_A_MEMBER } }
    const sp = screenPath(url)
    if (sp !== null) {
      // The screen: the owner only (hp1 names no one, and is the owner's).
      if (v.who && v.who.role !== 'owner') { log(`refused: viewer ${v.who.id} (${v.who.role}) asked for the screen`); return { status: 403, body: SCREEN_OWNER_ONLY } }
      const sc = screen()
      if (!sc) return { status: 404, body: SCREEN_NONE }
      return { screen: sc, port: sc.port, url: sp, clean: url, viewer: null, who: v.who, exp: v.exp, fromQuery, token }
    }
    const e = engine()
    if (!e) return { status: 503, body: { error: 'desktop_not_running' }, closed: true, clean: url, who: v.who, exp: v.exp, fromQuery, token }
    return { engine: e, port: Number(e.base.split(':').pop()), url, clean: url, viewer: v.viewer, who: v.who, exp: v.exp, fromQuery, token }
  }

  /** Where IRIS Desktop is, for the page. Without `desktop` (tests, old callers): just closed. */
  const closedState = (closed) => {
    const s = desktop ? desktop.state() : closed ? 'closed_no_start' : 'not_answering'
    // It is answering again already: the page confirms that for itself, then loads IRIS.
    return s === 'running' ? 'not_answering' : s
  }

  /** A refusal: a page for a person's page load, the JSON for everything else. */
  function refuse (req, res, status, body, origin) {
    if (req.method === 'GET' && isNavigation(req.headers) && !res.headersSent) {
      const closed = body.error === 'desktop_not_running' || body.error === 'engine_unreachable'
      const kind = kindOf(body.error)
      if (closed || kind) {
        res.writeHead(status, PAGE_HEADERS)
        // The computer's name only to someone whose pass was good.
        return res.end(closed ? closedPage({ state: closedState(body.error === 'desktop_not_running'), name: name() }) : refusedPage(kind, null))
      }
    }
    send(res, status, body, origin)
  }

  const headersFor = (req, g) => (g.screen ? screenHeaders(req.headers, g.port) : forwardHeaders(req.headers, g.engine, g.port, g.viewer))

  function request (req, res) {
    const origin = req.headers.origin
    if (!allowed()) return refuse(req, res, 403, OFF, origin)
    if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
      // A preflight carries no credentials, so it is answered here, for the app's origin only.
      if (!APP_ORIGINS.has(origin)) { res.writeHead(403); return res.end() }
      res.writeHead(204, {
        ...corsFor(origin),
        'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'access-control-allow-headers': req.headers['access-control-request-headers'] || 'Authorization, Content-Type',
        'access-control-max-age': '600'
      })
      return res.end()
    }
    if (req.method === 'GET' && req.url === HEALTH) return send(res, 200, { ok: true }, origin)

    const g = gate(req)
    if (g.status && !g.closed) return refuse(req, res, g.status, g.body, origin)
    if (g.who) track(g.who.id, req.socket)

    const own = String(g.clean).split('?')[0]
    if (desktop && req.method === 'GET' && own === STATE) return desktop.check().then(() => send(res, 200, { state: desktop.state() }, origin))
    if (desktop && req.method === 'POST' && (own === START || own === RESTART)) {
      if (req.headers['x-iris-start'] !== '1') return send(res, 403, { error: 'forbidden' }, origin)
      return (own === START ? desktop.start(g.who) : desktop.restart(g.who)).then((r) => send(res, r.ok ? 202 : 409, r.ok ? { state: 'starting' } : { error: r.error, state: desktop.state() }, origin))
    }

    // A page opened with ?iris_token= (the web app's launcher hands over this way): keep the pass as
    // this machine's cookie and send the browser to the same address without it (#196231).
    // NOT a 302 (found in the first real run, 2026-12-11): the hand-over is a navigation that STARTED
    // on heyiris.io, so a redirect to the clean address is still cross-site and the browser withholds
    // the SameSite=Strict cookie it just received — the clean page arrived with no pass and got 401.
    // A page served from this address that moves itself is a same-site navigation, so the cookie goes.
    if (g.fromQuery && req.method === 'GET' && isNavigation(req.headers)) {
      const maxAge = Math.max(0, Math.floor(g.exp - now() / 1000))
      const clean = sameOriginPath(g.clean)
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': `${PASS_COOKIE}=${g.token}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'"
      })
      return res.end(handoverPage(clean))
    }
    // After the hand-over, so the closed page has the cookie it asks /__iris/state with.
    if (g.closed) return refuse(req, res, g.status, g.body, origin)

    // The screen's root sends the browser to the viewer page (a relative path, so it stays on this machine).
    if (g.screen && req.method === 'GET' && g.url.split('?')[0] === '/') {
      res.writeHead(302, { location: `${SCREEN_PREFIX}/${SCREEN_VIEWER}`, 'cache-control': 'no-store' })
      return res.end()
    }

    // A page load for an engine already known to be silent: ask it once more, and say so if it is.
    const page = !!g.engine && req.method === 'GET' && isNavigation(req.headers)
    if (page && desktop && desktop.watch.gone()) {
      return desktop.check().then(() => (desktop.silent() ? refuse(req, res, 502, { error: 'engine_unreachable' }, origin) : forward(req, res, g, origin, page)))
    }
    forward(req, res, g, origin, page)
  }

  function forward (req, res, g, origin, page) {
    if (res.destroyed) return
    const up = http.request({ host: '127.0.0.1', port: g.port, method: req.method, path: g.url, headers: headersFor(req, g) })
    if (page) {
      const timer = setTimeout(() => up.destroy(new Error('no answer')), pageWaitMs)
      for (const e of ['response', 'close']) up.once(e, () => clearTimeout(timer))
    }
    up.on('response', (ur) => {
      const headers = {}
      for (const [k, v] of Object.entries(ur.headers)) if (!HOP.has(k)) headers[k] = v
      if (!headers['access-control-allow-origin']) Object.assign(headers, corsFor(origin))
      res.writeHead(ur.statusCode, ur.statusMessage, headers)
      res.flushHeaders()
      ur.pipe(res)
    })
    up.on('error', (err) => {
      if (res.headersSent) return res.destroy()
      if (err.code === 'ECONNREFUSED') return refuse(req, res, 503, { error: g.screen ? 'screen_not_running' : 'desktop_not_running' }, origin)
      const no = () => refuse(req, res, 502, { error: 'engine_unreachable', message: err.message }, origin)
      if (page && desktop) return desktop.check().then(no)
      no()
    })
    res.on('close', () => { if (!res.writableFinished) up.destroy() })
    req.pipe(up)
  }

  /** A WebSocket (the PTY): the same gate, then the raw upgrade handed to the engine, both ways. */
  function upgrade (req, socket, head) {
    socket.on('error', () => {})
    const g = gate(req)
    if (g.status) return refuseSocket(socket, g.status, g.body)
    if (g.who) track(g.who.id, socket)
    const headers = headersFor(req, g)
    headers.connection = 'Upgrade'
    headers.upgrade = req.headers.upgrade
    let head1 = `${req.method} ${g.url} HTTP/1.1\r\n`
    for (const [k, v] of Object.entries(headers)) for (const one of [].concat(v)) head1 += `${k}: ${one}\r\n`
    const up = net.connect(g.port, '127.0.0.1', () => {
      up.write(head1 + '\r\n')
      if (head && head.length) up.write(head)
      up.pipe(socket)
      socket.pipe(up)
    })
    up.on('error', (err) => {
      if (!up.bytesRead && !socket.destroyed) refuseSocket(socket, 503, { error: err.code !== 'ECONNREFUSED' ? 'engine_unreachable' : g.screen ? 'screen_not_running' : 'desktop_not_running' })
      else socket.destroy()
    })
    socket.on('close', () => up.destroy())
    up.on('close', () => socket.destroy())
  }

  return { request, upgrade, dropRemoved }
}

/** Desktop's engine as published now, or null. Read on every call: the password changes per launch. */
const liveDesktopEngine = (home) => desktopEngines(home || os.homedir())[0] || null

/**
 * The machine's screen viewer, or null. The desktop image writes /opt/iris-machine/DESKTOP and runs
 * websockify on 127.0.0.1:6080 (machine/rootfs/desktop.sh). IRIS_SCREEN_PORT overrides the port.
 */
function machineScreen (marker = '/opt/iris-machine/DESKTOP') {
  const env = Number(process.env.IRIS_SCREEN_PORT)
  if (Number.isInteger(env) && env > 1024 && env < 65536) return { port: env }
  return fs.existsSync(marker) ? { port: 6080 } : null
}

/**
 * Whether IRIS Desktop is open here, and opening it (phone-page.js). `seen()` is called on every
 * tick and request, so "closed just now" is known without anyone having been connected at the time.
 */
class DesktopState {
  constructor ({ engine, launcher = desktopLauncher, run = launch, now = () => Date.now(), log = () => {}, watch = new EngineWatch({ engine, now }), leftover = async () => null, close = async () => false }) {
    Object.assign(this, { engine, launcher, run, now, log, watch, leftover, close })
    this.canRestart = false
    this.lookedAt = null
    this.looking = null
    this.lastSeen = null
    this.askedAt = null
  }

  seen () {
    if (!this.engine()) return false
    this.lastSeen = this.now()
    if (!this.watch.silent()) this.askedAt = null
    return true
  }

  /** Ask the engine whether it is there, and if it is stuck, whether it is ours to close. Never throws. */
  async check () {
    try {
      await this.watch.check()
      if (!this.watch.stuck() || !this.launcher()) { this.canRestart = false; this.lookedAt = null; return }
      // Listing processes takes a second or more on Windows, and the page gives up on an answer after
      // 5 s: look at most every 10 s, wait 1 s for it, and let the next check have the result.
      // Closing looks again for itself, so an old answer here can never close anything.
      if (!this.looking && (this.lookedAt === null || this.now() - this.lookedAt >= LOOK_EVERY_MS)) {
        this.lookedAt = this.now()
        this.looking = this.leftover().then((pid) => { this.canRestart = !!pid }, () => { this.canRestart = false }).finally(() => { this.looking = null })
      }
      let timer
      if (this.looking) await Promise.race([this.looking, new Promise((resolve) => { timer = setTimeout(resolve, LOOK_WAIT_MS) })])
      clearTimeout(timer)
    } catch (err) { this.canRestart = false; this.log(`engine check failed: ${err.message}`) }
  }

  silent () { return this.watch.silent() }

  state () {
    const up = this.seen()
    if (up && !this.silent()) return 'running'
    const t = this.now()
    if (up && !(this.askedAt !== null && t - this.askedAt < START_WAIT_MS)) return this.canRestart ? 'stuck' : 'not_answering'
    if (this.askedAt !== null) return t - this.askedAt < START_WAIT_MS ? 'starting' : 'failed'
    if (this.lastSeen !== null && t - this.lastSeen < RESTART_GRACE_MS) return 'restarting'
    return this.launcher() ? 'closed' : 'closed_no_start'
  }

  /** Open it. {ok:true}, or {ok:false, error}. One launch at a time, and never mid-restart. */
  async start (who) {
    const s = this.state()
    if (s === 'running' || s === 'starting') return { ok: true }
    if (s === 'restarting') return { ok: false, error: 'restarting' }
    if (s === 'stuck' || s === 'not_answering') return { ok: false, error: s }
    return this.open(who)
  }

  /** Close a stuck engine a closed app left behind, then open IRIS Desktop. Checked again right here. */
  async restart (who) {
    if (this.busy) return { ok: true }
    this.busy = true
    try {
      await this.check()
      const s = this.state()
      if (s === 'running' || s === 'starting') return { ok: true }
      if (s !== 'stuck') return { ok: false, error: s }
      this.log(`closing a stuck IRIS engine, asked by ${who ? `viewer ${who.id} (${who.role})` : 'the owner'}`)
      this.askedAt = this.now()
      if (!(await this.close())) { this.askedAt = null; this.log('could not close it'); return { ok: false, error: 'restart_failed' } }
      return await this.open(who)
    } finally { this.busy = false }
  }

  async open (who) {
    const l = this.launcher()
    if (!l) return { ok: false, error: 'cannot_start' }
    this.askedAt = this.now()
    this.log(`starting IRIS Desktop, asked by ${who ? `viewer ${who.id} (${who.role})` : 'the owner'}`)
    const r = await this.run(l)
    if (r.ok) return r
    this.askedAt = null
    this.log(`could not start IRIS Desktop: ${r.why}`)
    return { ok: false, error: 'start_failed' }
  }
}

/** The server, started and stopped as the owner's switch changes. `tick()` never throws. */
class PhoneEndpoint {
  constructor ({ getKey, getNodeId, access, keyRevoked, screen = () => machineScreen(), home = os.homedir(), now = () => Date.now(), log = (m) => console.log(`[phone] ${m}`), launcher = desktopLauncher, run = launch, name = () => os.hostname().replace(/\.local$/, ''), leftover = () => leftoverEngine({ home }), close = () => closeLeftover({ find: leftover }), pageWaitMs }) {
    this.desktop = new DesktopState({ engine: () => liveDesktopEngine(home), launcher, run, now, log, leftover, close })
    Object.assign(this, { home, now, log, screen })
    // The engine's version, for the heartbeat (#195776): which base it was read from, and when.
    this.engineVersion = null
    this.versionFor = null
    this.versionAt = 0
    this.server = null
    this.port = null
    this.sockets = new Set()
    this.handlers = createHandlers({
      getKey,
      getNodeId,
      settings: () => readSettings(home),
      allowed: () => remoteAccessAllowed(remoteAccessFile(home)),
      engine: () => liveDesktopEngine(home),
      screen,
      access: access || OPEN_ACCESS,
      keyRevoked: keyRevoked || (() => false),
      now,
      log,
      desktop: this.desktop,
      name,
      pageWaitMs
    })
  }

  tick () {
    try {
      const s = readSettings(this.home)
      if (s.enabled && (!this.server || this.port !== s.port)) this.start(s.port)
      if (!s.enabled && this.server) this.stop()
      // OFF means off for what is already open too: an event stream or a terminal would otherwise
      // outlive the switch. New requests are refused by the handler; this ends the old ones.
      if (this.sockets.size && !remoteAccessAllowed(remoteAccessFile(this.home))) {
        this.log(`remote access turned off — closing ${this.sockets.size} open connection(s)`)
        this.dropConnections()
      }
      this.dropRemoved()
      this.desktop.seen()
      this.desktop.check()
      this.refreshEngineVersion().catch(() => {})
    } catch (err) {
      this.log(`tick failed: ${err.message}`)
    }
  }

  /**
   * Which IRIS Desktop engine answers the phone: its /global/health version, asked with its own
   * credentials at most once a minute (and again when Desktop relaunches on another port). The
   * platform gives a teammate a phone pass only for an engine that keeps them inside the shared
   * projects (fl-iris-api HivePhone::enforcesMemberGate), so an unreadable version is reported as none.
   */
  async refreshEngineVersion () {
    const e = liveDesktopEngine(this.home)
    if (!e) {
      this.engineVersion = null
      this.versionFor = null
      return null
    }
    if (this.versionFor === e.base && this.now() - this.versionAt < 60_000) return this.engineVersion
    this.versionAt = this.now()
    const json = await new Promise((resolve) => {
      const req = http.get(`${e.base}/global/health`, { headers: { authorization: e.authorization }, timeout: 3000 }, (res) => {
        let b = ''
        res.on('data', (c) => { if (b.length < 4096) b += c })
        res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(b) : null) } catch { resolve(null) } })
      })
      req.on('timeout', () => req.destroy())
      req.on('error', () => resolve(null))
    })
    const v = json && typeof json.version === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(json.version) ? json.version : null
    this.versionFor = e.base
    this.engineVersion = v
    return v
  }

  start (port) {
    if (this.server) this.stop()
    const server = http.createServer((req, res) => {
      try { this.handlers.request(req, res) } catch (err) { try { send(res, 500, { error: 'internal', message: err.message }) } catch {} }
    })
    server.on('upgrade', (req, socket, head) => {
      try { this.handlers.upgrade(req, socket, head) } catch { socket.destroy() }
    })
    // Every socket, upgraded ones included (closeAllConnections does not see those).
    server.on('connection', (sock) => { this.sockets.add(sock); sock.on('close', () => this.sockets.delete(sock)) })
    server.on('error', (err) => { this.log(`cannot listen on 127.0.0.1:${port}: ${err.message}`); this.server = null })
    server.listen(port, '127.0.0.1', () => this.log(`serving on 127.0.0.1:${port}`))
    this.server = server
    this.port = port
  }

  stop () {
    if (!this.server) return
    this.server.close()
    this.dropConnections()
    this.server = null
    this.log('stopped')
  }

  /** Close what a viewer the platform no longer lists still has open (#195843). Never throws. */
  dropRemoved () {
    try {
      const n = this.handlers.dropRemoved()
      if (n) this.log(`closed ${n} connection(s) of someone who is no longer a member`)
      return n
    } catch (err) { this.log(`dropRemoved failed: ${err.message}`); return 0 }
  }

  dropConnections () {
    for (const sock of this.sockets) sock.destroy()
    this.sockets.clear()
  }

  /**
   * The heartbeat field, explicit when off (the hub keeps the last report for an absent key).
   * `enabled` is what the phone can actually use: the switch on, the server listening, and remote
   * access allowed — so the platform stops issuing tokens to a machine that would refuse them.
   */
  report () {
    const s = readSettings(this.home)
    const on = s.enabled && !!this.server && remoteAccessAllowed(remoteAccessFile(this.home))
    const urls = on ? liveUrls(this.home, s) : []
    return {
      enabled: on,
      // The address the platform hands the phone. With a tunnel on two relays (#194957) it is the
      // first one LIVE right now, so a dead relay is skipped without anyone changing anything.
      url: on ? (urls[0] || s.url) : null,
      // Every relay address this tunnel is live on, primary first (a newer platform picks from these).
      urls,
      engine: liveDesktopEngine(this.home) ? 'running' : 'stopped',
      // Which engine (#195776). Only when known, and only for the engine running now.
      ...(this.engineVersion && liveDesktopEngine(this.home)?.base === this.versionFor ? { engine_version: this.engineVersion } : {}),
      // This daemon verifies hp2 passes (#194804). The platform mints hp2 only for a machine that
      // says so, so a phone reaching an older daemon still gets an hp1 it can use.
      hp2: true,
      // A browser sent here while IRIS Desktop is closed gets a page that can open it, not JSON. The
      // web launcher sends people on only when this is true, and explains it itself otherwise.
      closed_page: true,
      // This machine has a screen its owner can open at <url>/__iris/screen/ (#196094).
      screen: !!this.screen(),
      updated_at: new Date(this.now()).toISOString()
    }
  }
}

module.exports = { PhoneEndpoint, DesktopState, RESTART_GRACE_MS, START_WAIT_MS, liveUrls, createHandlers, screenPath, machineScreen, SCREEN_PREFIX, SCREEN_OWNER_ONLY, verifyToken, signToken, signToken2, decodeViewer, forwardHeaders, extractToken, readSettings, settingsFile, MAX_TTL_S, APP_ORIGINS, HEALTH, NOT_A_MEMBER, KEY_CHANGED }
