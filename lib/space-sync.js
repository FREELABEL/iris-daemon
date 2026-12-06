// Epic #195776 — a shared machine's projects, on its disk.
//
// The server keeps the list of projects on a machine (`iris atlas use <bloq> --into <machine>`), and
// takes a project off that list the moment someone on the machine can no longer see it (ADR-05).
// `iris hive space sync <machine>` makes ~/iris-space match the list: pulls each project, deletes
// each project folder that came off. This runs that command on a timer, so the disk follows the
// list without anyone remembering to.
//
// The daemon does no syncing itself: one implementation (the CLI), not two that drift apart. It
// passes its own node id, so the CLI never has to guess which machine it is on before deleting.
// execFile (async), never overlapping, so the HTTP server and heartbeat keep running meanwhile.
//
// WHAT MAY DELETE A PROJECT FOLDER (#195844). Only this timer, and only from the platform's list for
// this node: a project folder goes when the platform stops listing it (a removal it authorised: the
// owner, or whoever added it). Nothing a member can do on the machine triggers it: on a shared machine
// the agent runs as `iris-agent`, which can neither read the account token the CLI lists with nor use
// the daemon's local API (local-peer.js), and the folder this deletes in is pinned here (--dir), not
// left to whatever environment the CLI is started from.
const os = require('os')
const path = require('path')
const { execFile } = require('child_process')
const { findIris } = require('./atlas-sync')

/** The space folder: $IRIS_SPACE_HOME (absolute only) or ~/iris-space, resolved once by the daemon. */
function spaceRoot (env = process.env, home = os.homedir()) {
  const v = env.IRIS_SPACE_HOME
  return v && path.isAbsolute(v) ? path.resolve(v) : path.join(home, 'iris-space')
}

function runOnce ({ nodeId, irisBin = findIris(), root = spaceRoot(), timeoutMs = 5 * 60 * 1000 } = {}) {
  const at = new Date().toISOString()
  if (!nodeId) return Promise.resolve({ at, ok: false, skipped: 'not registered yet' })
  if (!irisBin) return Promise.resolve({ at, ok: false, skipped: 'IRIS CLI not found' })
  return new Promise((resolve) => {
    execFile(irisBin, ['hive', 'space', 'sync', String(nodeId), '--dir', root, '--json'], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      let body = null
      const out = String(stdout || '')
      try { body = JSON.parse(out.slice(out.indexOf('{'))) } catch {}
      if (!body || !Array.isArray(body.pulled)) {
        const why = String(stderr || (err && err.message) || 'no output').trim().split('\n').slice(-1)[0]
        return resolve({ at, ok: false, error: why.slice(0, 300) })
      }
      const failed = body.pulled.filter((p) => !p.ok).map((p) => p.bloq_id)
      resolve({
        at,
        ok: failed.length === 0,
        root: body.root,
        projects: body.pulled.length,
        removed: (body.removed || []).map((r) => r.bloq_id),
        failed,
      })
    })
  })
}

module.exports = { runOnce, spaceRoot }
