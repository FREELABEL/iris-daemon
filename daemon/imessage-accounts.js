'use strict'
/**
 * Which iMessage accounts this Mac sends from: the handles (an Apple ID email, a phone number)
 * on its own sent messages, and how many each sent recently (#196678).
 *
 * WHY. Nodes advertised `imessage: available` and nothing about WHOSE Messages they hold. Hive now
 * routes work to any Mac that can read Messages (#196679), so two Macs signed in to different
 * Apple IDs both qualified for "sweep Alex's iMessages". The handle is the identity, as the address
 * is for Mail (#191879), so the heartbeat carries the handles and a task can ask for one.
 *
 * WHAT IS SENT. The handle, its kind and a count of recent sends from it. No message, no chat, no
 * contact, no other person's handle: the query reads only `message.account` on rows the owner sent.
 *
 * HOW IT STAYS HARMLESS. Read-only (`mode=ro`), at most every REFRESH_MS, in the background; the
 * heartbeat reads a cache and never blocks. A failed read keeps the last list and says why.
 */
const { execFile } = require('child_process')
const os = require('os')
const path = require('path')

const REFRESH_MS = 30 * 60 * 1000
const RECENT = 5000
const QUERY = `SELECT account, COUNT(*) FROM (SELECT account FROM message WHERE is_from_me = 1 AND account IS NOT NULL AND account <> '' ORDER BY ROWID DESC LIMIT ${RECENT}) GROUP BY account ORDER BY COUNT(*) DESC LIMIT 10;`

/** "E:me@x.com|4754\nP:+15551234567|246" → [{handle, kind, sent}]. Throws on anything else. */
function parseImessageAccounts (stdout) {
  const out = []
  for (const line of String(stdout).split('\n').map((l) => l.trim()).filter(Boolean)) {
    const m = line.match(/^([EP]):([^|]+)\|(\d+)$/i)
    if (!m) throw new Error(`unexpected chat.db answer: ${line.slice(0, 60)}`)
    const kind = m[1].toUpperCase() === 'E' ? 'email' : 'phone'
    const raw = m[2].trim()
    const handle = kind === 'email' ? raw.toLowerCase() : raw.replace(/[^\d+]/g, '')
    if (!handle) continue
    out.push({ handle, kind, sent: Number(m[3]) })
  }
  return out
}

function defaultRunProbe () {
  const db = path.join(os.homedir(), 'Library', 'Messages', 'chat.db')
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/sqlite3', ['-readonly', `file:${db}?mode=ro`, QUERY], { timeout: 20000 }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || '').replace(/\s+/g, ' ').trim()
        if (/authori[sz]ation denied|unable to open/i.test(msg)) return reject(new Error('chat.db is not readable by the daemon (Full Disk Access)'))
        return reject(new Error(`sqlite3: ${msg.slice(0, 200)}`))
      }
      resolve(stdout)
    })
  })
}

function createImessageAccountsCache (deps = {}) {
  const platform = deps.platform || process.platform
  const runProbe = deps.runProbe || defaultRunProbe
  const now = deps.now || Date.now
  const refreshMs = deps.refreshMs || REFRESH_MS
  const state = { accounts: null, checkedAt: null, reason: 'not checked yet', attemptedAt: 0, inflight: null }

  async function refresh () {
    if (platform !== 'darwin') {
      state.reason = 'iMessage requires macOS'
      return
    }
    state.attemptedAt = now()
    try {
      state.accounts = parseImessageAccounts(await runProbe())
      state.checkedAt = new Date(now()).toISOString()
      state.reason = null
    } catch (e) {
      state.reason = `could not list iMessage accounts: ${e.message}`
    }
  }

  function maybeRefresh () {
    if (platform !== 'darwin') return
    if (state.inflight || now() - state.attemptedAt < refreshMs) return
    state.inflight = refresh().finally(() => { state.inflight = null })
  }

  function snapshot () {
    maybeRefresh()
    return {
      accounts: state.accounts,
      accounts_checked_at: state.checkedAt,
      accounts_reason: platform === 'darwin' ? state.reason : 'iMessage requires macOS',
    }
  }

  return { snapshot, refresh, maybeRefresh, _state: state }
}

let shared = null
function imessageAccountsSnapshot () {
  if (!shared) shared = createImessageAccountsCache()
  return shared.snapshot()
}

module.exports = { QUERY, parseImessageAccounts, createImessageAccountsCache, imessageAccountsSnapshot, REFRESH_MS }
