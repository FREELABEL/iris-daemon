// Calls the IRIS tab-groups extension inside a session's browser (#196662 B13).
//
// THE CHANNEL. The browser a session runs is already driven over its DevTools endpoint on
// 127.0.0.1 (that is how agent-browser works). This attaches to ONE target on it — the service
// worker at chrome-extension://<IRIS extension id>/iris-sw.js — and evaluates
// `irisGroups(<session token>, <op>)` there. Why this and not a WebSocket the extension dials:
//   - nothing new listens: no port to find, guard or leave open, and no web page can reach a
//     DevTools target, whereas any page in the browser can open ws://127.0.0.1:<port>;
//   - whoever can reach this endpoint already controls the whole browser, so the channel grants
//     nothing that was not already granted — the token is a second lock on top (it stops a
//     DevTools client that did not start this session from driving its groups), not the only one.
// The endpoint must be loopback: a session whose browser lives elsewhere is refused, so the token
// never leaves the machine.

const LOOPBACK = /^wss?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//i

function loopbackOnly (url) {
  return typeof url === 'string' && LOOPBACK.test(url.trim())
}

function swUrl (extensionId) {
  return `chrome-extension://${extensionId}/iris-sw.js`
}

/** The one service-worker target that is ours: exact id and file, nothing that merely looks like it. */
function findWorker (targets, extensionId) {
  const want = swUrl(extensionId)
  return (targets || []).find(t => t.type === 'service_worker' && t.url === want) || null
}

function defaultWebSocket () {
  try { return require('ws') } catch {}
  if (typeof WebSocket !== 'undefined') return WebSocket // eslint-disable-line no-undef
  throw new Error('no WebSocket client on this machine (the daemon\'s ws package is missing)')
}

/**
 * `{ok:true, groups}` or `{ok:false, error}` from the extension. Throws for a channel failure
 * (not loopback, the worker never showed up, DevTools refused) with a plain message.
 */
async function callExtension (cdpUrl, extensionId, token, op, {
  WebSocketImpl = null,
  waitMs = 35_000,
  sleep = (ms) => new Promise(r => setTimeout(r, ms)),
  now = () => Date.now()
} = {}) {
  if (!loopbackOnly(cdpUrl)) throw new Error('the session browser is not on this machine (its DevTools address is not 127.0.0.1), so tab groups are refused')
  const WS = WebSocketImpl || defaultWebSocket()
  const ws = new WS(cdpUrl)
  let seq = 0
  const pending = new Map()
  const onMessage = (raw) => {
    let m
    try { m = JSON.parse(typeof raw === 'string' ? raw : (raw && raw.data !== undefined ? raw.data : String(raw))) } catch { return }
    if (m && m.id && pending.has(m.id)) {
      const p = pending.get(m.id)
      pending.delete(m.id)
      if (m.error) p.reject(new Error(m.error.message || 'DevTools error'))
      else p.resolve(m.result || {})
    }
  }
  if (typeof ws.on === 'function') ws.on('message', onMessage)
  else ws.onmessage = onMessage
  await new Promise((resolve, reject) => {
    const ok = () => resolve()
    const bad = (e) => reject(new Error(`could not reach the session browser: ${(e && e.message) || 'connection failed'}`))
    if (typeof ws.once === 'function') { ws.once('open', ok); ws.once('error', bad) } else { ws.onopen = ok; ws.onerror = bad }
  })
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
  try {
    const deadline = now() + waitMs
    let worker = null
    for (;;) {
      const { targetInfos } = await send('Target.getTargets')
      worker = findWorker(targetInfos, extensionId)
      if (worker || now() >= deadline) break
      await sleep(1000)
    }
    if (!worker) throw new Error('the IRIS tab-groups helper is not running in this browser — it starts with a session: iris hive browser session start --node <machine>')
    const { sessionId } = await send('Target.attachToTarget', { targetId: worker.targetId, flatten: true })
    const expr = `self.irisGroups(${JSON.stringify(String(token || ''))}, ${JSON.stringify(op)})`
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId)
    try { await send('Target.detachFromTarget', { sessionId }) } catch {}
    if (r.exceptionDetails) throw new Error(`the tab-groups helper failed: ${(r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text}`)
    const v = r.result && r.result.value
    if (!v || typeof v !== 'object') throw new Error('the tab-groups helper gave no answer')
    return v
  } finally {
    try { ws.close() } catch {}
  }
}

module.exports = { callExtension, findWorker, loopbackOnly, swUrl }
