const { readOpencodeModel, readGitBranch } = require('./daemon/opencode-session-meta')
const { confirmOutgoing, sqliteRunner, httpResult } = require('./drivers/imessage-confirm')
const express = require('express')
const obsidian = require('./drivers/obsidian')
const { spawn } = require('child_process')
const { randomUUID } = require('crypto')
const fs = require('fs')
const path = require('path')

// Load .env from ~/.iris/bridge/.env if it exists
const BRIDGE_ENV_DIR = path.join(process.env.HOME, '.iris', 'bridge')
const BRIDGE_ENV_FILE = path.join(BRIDGE_ENV_DIR, '.env')
try {
  require('dotenv').config({ path: BRIDGE_ENV_FILE })
} catch { /* dotenv or file missing — fine */ }

const app = express()
app.use(express.json({ limit: '10mb' }))

// CORS — dynamic allowlist. Localhost always allowed; remote origins from env or config.
// Clients: set BRIDGE_CORS_ORIGINS env var (comma-separated) or add cors_origins to ~/.iris/config.json
const _configCors = (() => {
  try {
    const cfg = JSON.parse(require('fs').readFileSync(require('path').join(require('os').homedir(), '.iris', 'config.json'), 'utf-8'))
    return (cfg.cors_origins || [])
  } catch { return [] }
})()
const CORS_ALLOWLIST = new Set([
  'http://localhost:3200',
  'http://localhost:9300',
  'http://127.0.0.1:3200',
  'http://127.0.0.1:9300',
  'https://freelabel.net',
  'https://web.freelabel.net',
  'https://heyiris.io',
  'https://web.heyiris.io', // production BloqChatAssistant sidebar (Elon multi-brand)
  'https://app.heyiris.io',
  ..._configCors,
  ...(process.env.BRIDGE_CORS_ORIGINS || '').split(',').filter(Boolean)
])
app.use((req, res, next) => {
  const origin = req.headers.origin
  if (origin && CORS_ALLOWLIST.has(origin)) {
    res.header('Access-Control-Allow-Origin', origin)
    res.header('Vary', 'Origin')
  }
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, X-Bridge-Key, X-Mesh-Key')
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  // Private Network Access (PNA): a page on https://web.freelabel.net (public)
  // fetching http://127.0.0.1:3200 (local) triggers a Chrome PNA preflight that
  // carries `Access-Control-Request-Private-Network: true`. We must answer with
  // the matching allow header or the browser blocks the request. Only echo it
  // for allowlisted origins so we don't open localhost to arbitrary sites.
  if (origin && CORS_ALLOWLIST.has(origin) && req.headers['access-control-request-private-network'] === 'true') {
    res.header('Access-Control-Allow-Private-Network', 'true')
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204)
  next()
})

const PORT = process.env.BRIDGE_PORT || 3200

// Windows has no HOME (it has USERPROFILE), and 31 routes here build paths from process.env.HOME:
// `path.join(undefined, '.claude', …)` throws, the route answers { sessions: [] }, and a Windows
// machine reported no Claude Code or OpenCode sessions at all (#195015). The user's home, once.
if (!process.env.HOME) process.env.HOME = require('os').homedir()

// ─── Auth — protect mutating endpoints with auto-generated token ───
const { bridgeAuth, getToken, TOKEN_PATH } = require('./lib/bridge-auth')
// Repeat TCC denials collapse to one block per process here rather than per call site —
// the poll loops were writing the same unreadable-store line every cycle (#184935).
const { logDriverError } = require('./daemon/tcc-notice')
// The open-route list lives in ONE place (lib/bridge-auth-policy.js) so the
// security suite asserts the same object the daemon runs. Two routes left this
// list on 2026-09-12: /daemon/queue (#184808) and /hive/inbox (#184824). The
// second returned message BODIES to an unauthenticated caller, defended only
// by a CORS allowlist — which browsers honour and curl, scripts, apps and other
// machines do not. `iris hive vpn serve 3200` publishes this port to a tailnet
// that carries client machines, so that gap was one command from being live.
const { OPEN_PATHS, OPEN_PREFIXES } = require('./lib/bridge-auth-policy')
const mailCompose = require('./lib/mail-compose')
// On a shared IRIS machine (IRIS_DAEMON_LOCAL_UIDS, set by the image) a local caller must ALSO be
// this process's own OS user: the agent runs as iris-agent and gets GET /health only, even on the
// open paths and even if a bridge token ever leaked to it (#195839). A no-op everywhere else.
app.use(require('./daemon/local-peer').guard())
app.use(bridgeAuth({ openPaths: OPEN_PATHS, openPrefixes: OPEN_PREFIXES }))

// Full paths to CLIs (avoids PATH issues in subprocess)
// Where `claude` is on THIS machine, looked up when it is needed (lib/claude-bin.js). It used to be
// the env var with a fixed /opt/homebrew/bin/claude default — a Mac-only path that made every reply to
// a Linux node fail with `spawn /opt/homebrew/bin/claude ENOENT` (epic #192964, W4 R2).
function claudeBin () {
  const { resolveClaudeBin, notFoundMessage } = require('./lib/claude-bin')
  const r = resolveClaudeBin()
  if (!r.bin) throw new Error(notFoundMessage(r.tried))
  return r.bin
}
const OPENCODE_BIN = process.env.OPENCODE_BIN || '/opt/homebrew/bin/opencode'
const OLLAMA_HOST = process.env.OLLAMA_HOST || 'http://localhost:11434'
const IRIS_API_URL = process.env.IRIS_API_URL || 'https://freelabel.net'
const BRIDGE_VERSION = require('./package.json').version
// Freeze WHICH COMMIT this process loaded, now, before an update can swap the tree under it
// (#191614). Read lazily, an old process would report the new commit after the swap.
try { require('./lib/version-manifest').running() } catch { /* reports unknown */ }

// ─── Hive Inbox (read API for the web UI — Option B) ────────────
// The encrypted Send/Inbox store lives at ~/.iris/hive/inbox/. The daemon
// WRITES it (_saveToHiveInbox in daemon/task-executor.js); these endpoints
// let an authenticated cloud page (https://web.freelabel.net/hive/inbox)
// READ it over localhost so a human can actually see received messages —
// instead of the notification dead-ending in Script Editor (#133850).
// All routes are protected by bridgeAuth (X-Bridge-Key) via the global
// middleware above; CORS + PNA headers allow the cloud origin to reach them.
// #195014 — outside the install folder (an update swaps ~/.iris/bridge, a reinstall deletes it).
const hiveInboxStore = require('./lib/hive-inbox-store')
const HIVE_INBOX_DIR = hiveInboxStore.inboxDir(process.env.HOME)
const HIVE_INBOX_MANIFEST = path.join(HIVE_INBOX_DIR, '.manifest.jsonl')

function readHiveInboxManifest () {
  try {
    if (!fs.existsSync(HIVE_INBOX_MANIFEST)) return []
    return fs.readFileSync(HIVE_INBOX_MANIFEST, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((line) => { try { return JSON.parse(line) } catch { return null } })
      .filter(Boolean)
  } catch {
    return []
  }
}

function writeHiveInboxManifest (items) {
  const tmp = `${HIVE_INBOX_MANIFEST}.tmp`
  fs.writeFileSync(tmp, items.map((i) => JSON.stringify(i)).join('\n') + (items.length ? '\n' : ''))
  fs.renameSync(tmp, HIVE_INBOX_MANIFEST)
}

// List inbox items (newest first). ?unread=1 filters unread; ?limit=N caps.
// The phone surface (#184810). A static shell, no credential baked in: it asks
// for the bridge key once and keeps it in that browser's localStorage, then
// calls the same authenticated /hive/inbox routes everything else does.
//
// The PAGE is open because a browser navigating to a URL cannot set a header,
// and the page carries nothing — the data behind it is what is gated. That is
// the distinction the old /hive/inbox exemption got wrong (#184824): it opened
// the DATA and called a CORS allowlist the control.
//
// Read-only on purpose. The daemon has no send route, and adding one here would
// put "message any peer" on the tailnet behind a key that now also lives in a
// phone's browser storage. Filed rather than half-built — see #184810.
app.get('/hive/ui', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'hive-inbox.html'))
})

app.get('/hive/inbox', (req, res) => {
  try {
    // Archived (cleared) items are hidden unless asked for: ?archived=1 (only them) or ?archived=all.
    const wantArchived = req.query.archived === 'all' ? 'all' : (req.query.archived === '1' || req.query.archived === 'true')
    const all = readHiveInboxManifest()
    const visible = all.filter((i) => wantArchived === 'all' ? true : wantArchived ? !!i.archived_at : !i.archived_at)
    let items = visible.slice().reverse() // newest first
    if (req.query.unread === '1' || req.query.unread === 'true') {
      items = items.filter((i) => !i.read)
    }
    const limit = parseInt(req.query.limit || '100', 10)
    const unreadCount = all.filter((i) => !i.read && !i.archived_at).length
    res.json({ items: items.slice(0, limit), count: items.length, unread: unreadCount, archived: all.filter((i) => i.archived_at).length, node: process.env.HIVE_NODE_NAME || null })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Get one item with full message body (manifest truncates text to 500 chars —
// read the backing file for the complete content). Marks the item read.
app.get('/hive/inbox/:id', (req, res) => {
  try {
    const items = readHiveInboxManifest()
    const item = items.find((i) => i.id === req.params.id)
    if (!item) return res.status(404).json({ error: 'Inbox item not found' })

    let body = item.message || ''
    if (item.file && item.type !== 'file') {
      // text/link bodies are safe to inline; resolve inside inbox dir only
      const filePath = path.resolve(HIVE_INBOX_DIR, path.basename(item.file))
      if (filePath.startsWith(path.resolve(HIVE_INBOX_DIR)) && fs.existsSync(filePath)) {
        body = fs.readFileSync(filePath, 'utf-8')
      }
    }
    res.json({ ...item, body, has_file: item.type === 'file' && !!item.file })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Mark an item read (or unread with {read:false}).
app.post('/hive/inbox/:id/read', (req, res) => {
  try {
    const items = readHiveInboxManifest()
    const idx = items.findIndex((i) => i.id === req.params.id)
    if (idx === -1) return res.status(404).json({ error: 'Inbox item not found' })
    items[idx].read = req.body && req.body.read === false ? false : true
    writeHiveInboxManifest(items)
    res.json({ ok: true, id: req.params.id, read: items[idx].read })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Clear = ARCHIVE (#195014): here and on the server, restorable for 30 days. Nothing is deleted.
// Body: {ids?: [...], all?: true}. Without ids it clears everything.
app.post('/hive/inbox/clear', async (req, res) => {
  try {
    const which = req.body && Array.isArray(req.body.ids) && req.body.ids.length ? { ids: req.body.ids } : { all: true }
    const hit = hiveInboxStore.archive(HIVE_INBOX_DIR, which)
    const server = await hiveInboxServer('archive', hit, which.all)
    res.json({ ok: true, archived: hit.length, server, restorable_days: hiveInboxStore.RESTORE_WINDOW_DAYS })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Undo a clear: everything archived in the last 30 days (or the given ids).
app.post('/hive/inbox/restore', async (req, res) => {
  try {
    const which = req.body && Array.isArray(req.body.ids) && req.body.ids.length ? { ids: req.body.ids } : { all: true }
    const hit = hiveInboxStore.restore(HIVE_INBOX_DIR, which)
    const server = await hiveInboxServer('unarchive', hit, which.all)
    res.json({ ok: true, restored: hit.length, server })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Re-pull the server's history for this machine now (the daemon also does it at start).
app.post('/hive/inbox/sync', async (req, res) => {
  try {
    const cloud = embeddedDaemon && embeddedDaemon.cloud
    if (!cloud) return res.status(503).json({ error: 'The daemon is not connected to the server' })
    res.json(await hiveInboxStore.syncFromServer(cloud, HIVE_INBOX_DIR))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

/** Mirror a local clear/restore on the server, through the embedded daemon's node key. */
async function hiveInboxServer (action, rows, all) {
  const cloud = embeddedDaemon && embeddedDaemon.cloud
  if (!cloud) return { ok: false, reason: 'not connected — sent on the next daemon start' }
  try {
    const taskIds = rows.map((r) => r.task_id).filter(Boolean)
    if (!all && !taskIds.length) return { ok: true, changed: 0 }
    const r = await cloud.post(`/api/v6/node-agent/inbox/${action}`, all ? { all: true } : { task_ids: taskIds })
    return { ok: true, changed: r && (r.archived ?? r.unarchived) }
  } catch (e) {
    return { ok: false, reason: e.message }
  }
}

// ─── Messaging Bot State ────────────────────────────────────────

let telegramBot = null
let telegramBotUsername = null
const discordBots = new Map() // token → { client, bloqId, botUsername, apiBaseUrl }

// ─── Embedded Daemon State ──────────────────────────────────────

let embeddedDaemon = null

/**
 * Allow daemon.js to inject its Daemon instance so the /health
 * endpoint reports daemon status correctly when running via
 * `node daemon.js` (wrapper mode) instead of `node index.js`.
 */
function setEmbeddedDaemon (daemon) {
  embeddedDaemon = daemon
}
module.exports = { setEmbeddedDaemon, app }

// ─── iMessage Channel (OpenClaw pattern) ────────────────────────

const IMessageChannel = require('./channels/imessage')
let iMessageChannel = null

// ─── Rabbit R1 Channel (handheld agent client) ──────────────────

const R1Channel = require('./channels/r1')
const r1Devices = require('./lib/r1-devices')
let r1Channel = null

// ─── Helpers ──────────────────────────────────────────────────────

function runCLI (cmd, args, { timeoutMs = 120000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    console.log(`[exec] ${cmd} ${args.join(' ')} (cwd: ${cwd || '~'})`)
    const proc = spawn(cmd, args, {
      cwd: cwd || process.env.HOME,
      env: { ...process.env, NO_COLOR: '1', TERM: 'dumb', PATH: process.env.PATH }
    })

    let stdout = ''
    let stderr = ''
    let killed = false

    const timer = setTimeout(() => {
      killed = true
      proc.kill('SIGTERM')
      reject(new Error(`${cmd} timed out after ${timeoutMs / 1000}s`))
    }, timeoutMs)

    proc.stdout.on('data', (d) => { stdout += d.toString() })
    proc.stderr.on('data', (d) => { stderr += d.toString() })

    proc.on('close', (code) => {
      clearTimeout(timer)
      if (killed) return
      if (code !== 0) {
        reject(new Error(`${cmd} exited ${code}: ${(stderr || stdout).slice(0, 500)}`))
      } else {
        resolve(stdout)
      }
    })

    proc.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

function tryJSON (str) {
  try { return JSON.parse(str) } catch { return null }
}

/**
 * Read/write the bridge .env file for persisting messaging bot tokens.
 */
function readBridgeEnv () {
  try {
    if (!fs.existsSync(BRIDGE_ENV_FILE)) return {}
    const lines = fs.readFileSync(BRIDGE_ENV_FILE, 'utf8').split('\n')
    const env = {}
    for (const line of lines) {
      const match = line.match(/^([^#=]+)=(.*)$/)
      if (match) env[match[1].trim()] = match[2].trim()
    }
    return env
  } catch { return {} }
}

function writeBridgeEnv (env) {
  try {
    fs.mkdirSync(BRIDGE_ENV_DIR, { recursive: true })
    const content = Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n'
    fs.writeFileSync(BRIDGE_ENV_FILE, content, 'utf8')
  } catch (err) {
    console.error(`[bridge-env] Failed to write .env: ${err.message}`)
  }
}

// ─── Telegram Bot Logic ─────────────────────────────────────────

async function startTelegram (token, apiBaseUrl) {
  if (telegramBot) {
    try { telegramBot.stopPolling() } catch { /* ignore */ }
    telegramBot = null
    telegramBotUsername = null
  }

  const TelegramBot = require('node-telegram-bot-api')
  const bot = new TelegramBot(token, { polling: true })
  const baseUrl = apiBaseUrl || 'http://localhost:8000'

  // Get bot info to validate token
  const me = await bot.getMe()
  bot.options.username = me.username
  telegramBotUsername = me.username

  console.log(`[telegram] Connected as @${me.username}`)

  bot.on('message', async (message) => {
    // Cache every text message for CLI retrieval
    if (message.text) cacheTelegramMessage(message)

    if (!message.text) return
    if (message.text.startsWith('/start') || message.text.startsWith('/help')) {
      await bot.sendMessage(message.chat.id, 'IRIS AI assistant is ready. Send me a message!', { parse_mode: 'Markdown' })
      return
    }

    const chatType = message.chat.type
    // In groups, only respond if bot is mentioned or replied to
    if (chatType === 'group' || chatType === 'supergroup') {
      let shouldProcess = false
      if (message.entities) {
        for (const entity of message.entities) {
          if (entity.type === 'mention') {
            const mention = message.text.substring(entity.offset, entity.offset + entity.length)
            if (me.username && mention.toLowerCase() === `@${me.username.toLowerCase()}`) {
              shouldProcess = true
            }
          }
        }
      }
      if (message.reply_to_message && message.reply_to_message.from?.is_bot) {
        shouldProcess = true
      }
      if (!shouldProcess) return
    }

    // Show typing
    try { await bot.sendChatAction(message.chat.id, 'typing') } catch { /* ignore */ }

    // Forward to IRIS API
    const payload = {
      update_id: Date.now(),
      message: {
        message_id: message.message_id,
        from: {
          id: message.from.id,
          is_bot: message.from.is_bot || false,
          first_name: message.from.first_name,
          last_name: message.from.last_name,
          username: message.from.username,
          language_code: message.from.language_code
        },
        chat: {
          id: message.chat.id,
          type: chatType,
          title: message.chat.title,
          username: message.chat.username,
          first_name: message.chat.first_name,
          last_name: message.chat.last_name
        },
        date: message.date,
        text: message.text
      }
    }

    try {
      const resp = await fetch(`${baseUrl}/api/v6/channels/telegram`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload)
      })
      const data = await resp.json()
      if (data.ok && data.response) {
        const text = data.response
        if (text.length > 4096) {
          const chunks = text.match(/.{1,4096}/gs) || [text]
          for (let i = 0; i < chunks.length; i++) {
            await bot.sendMessage(message.chat.id, chunks[i], i === 0 ? { parse_mode: 'Markdown', reply_to_message_id: message.message_id } : { parse_mode: 'Markdown' })
          }
        } else {
          await bot.sendMessage(message.chat.id, text, { parse_mode: 'Markdown', reply_to_message_id: message.message_id })
        }
      }
    } catch (err) {
      console.error(`[telegram] Forward error: ${err.message}`)
      if (chatType === 'private') {
        try { await bot.sendMessage(message.chat.id, 'Sorry, having trouble connecting right now.') } catch { /* ignore */ }
      }
    }
  })

  bot.on('polling_error', (err) => console.error(`[telegram] Polling error: ${err.message}`))

  telegramBot = bot
  return me.username
}

function stopTelegram () {
  if (telegramBot) {
    try { telegramBot.stopPolling() } catch { /* ignore */ }
    telegramBot = null
    telegramBotUsername = null
    console.log('[telegram] Stopped')
  }
}

// ─── Discord Bot Logic (Multi-Bot) ──────────────────────────────

async function startDiscordBot (token, bloqId, apiBaseUrl) {
  // If this token already has a running bot, destroy it first
  const existing = discordBots.get(token)
  if (existing) {
    try { existing.client.destroy() } catch { /* ignore */ }
    discordBots.delete(token)
  }

  const { Client, GatewayIntentBits, Partials } = require('discord.js')
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages
    ],
    partials: [Partials.Channel, Partials.Message]
  })

  const baseUrl = apiBaseUrl || 'http://localhost:8000'

  // Login and wait for ready
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Discord login timed out')), 30000)
    client.once('ready', () => {
      clearTimeout(timeout)
      resolve()
    })
    client.login(token).catch((err) => {
      clearTimeout(timeout)
      reject(err)
    })
  })

  const botUsername = client.user.tag
  console.log(`[discord] Connected as ${botUsername}${bloqId ? ` (bloq ${bloqId})` : ''}`)

  client.on('messageCreate', async (message) => {
    if (message.author.bot) return
    const isDM = !message.guild
    const botMentioned = message.mentions.has(client.user)
    if (!isDM && !botMentioned) return

    const payload = {
      t: 'MESSAGE_CREATE',
      bloq_id: bloqId || null,
      d: {
        id: message.id,
        content: message.content,
        channel_id: message.channelId,
        guild_id: message.guildId || null,
        author: {
          id: message.author.id,
          username: message.author.username,
          bot: message.author.bot
        }
      }
    }

    try {
      const resp = await fetch(`${baseUrl}/api/v6/channels/discord`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload)
      })
      const data = await resp.json()
      if (data.ok && data.response) {
        await message.reply(data.response.slice(0, 2000))
      }
    } catch (err) {
      console.error(`[discord] Forward error (bloq ${bloqId}): ${err.message}`)
    }
  })

  client.on('error', (err) => console.error(`[discord] Client error (${botUsername}): ${err.message}`))

  discordBots.set(token, { client, bloqId, botUsername, apiBaseUrl: baseUrl })
  return botUsername
}

// Backward compat wrapper — starts a bot without bloq association
async function startDiscord (token, apiBaseUrl) {
  return startDiscordBot(token, null, apiBaseUrl)
}

function stopDiscordBot (token) {
  const entry = discordBots.get(token)
  if (entry) {
    try { entry.client.destroy() } catch { /* ignore */ }
    discordBots.delete(token)
    console.log(`[discord] Stopped ${entry.botUsername}${entry.bloqId ? ` (bloq ${entry.bloqId})` : ''}`)
    return true
  }
  return false
}

function stopDiscordByBloqId (bloqId) {
  for (const [token, entry] of discordBots) {
    if (entry.bloqId === bloqId) {
      stopDiscordBot(token)
      return true
    }
  }
  return false
}

function stopAllDiscordBots () {
  for (const [token] of discordBots) {
    stopDiscordBot(token)
  }
}

// ─── OBS Studio (WebSocket Control) ──────────────────────────────

const OBSChannel = require('./channels/obs')
let obsChannel = null

app.post('/api/providers/obs', async (req, res) => {
  const { ws_url, password } = req.body
  try {
    if (obsChannel) await obsChannel.stop()
    obsChannel = new OBSChannel({ wsUrl: ws_url || 'ws://localhost:4455', password: password || undefined })
    await obsChannel.start()
    res.json({ status: 'running', host: obsChannel.config.wsUrl })
  } catch (err) {
    console.error('[obs] Start failed:', err.message)
    res.status(400).json({ error: err.message })
  }
})

app.delete('/api/providers/obs', async (req, res) => {
  if (obsChannel) { await obsChannel.stop(); obsChannel = null }
  res.json({ ok: true })
})

app.get('/api/obs/scenes', async (req, res) => {
  if (!obsChannel?.isRunning) return res.status(503).json({ error: 'OBS not connected. POST /api/providers/obs to connect.' })
  try { res.json(await obsChannel.getScenes()) } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/api/obs/scene', async (req, res) => {
  if (!obsChannel?.isRunning) return res.status(503).json({ error: 'OBS not connected' })
  const { scene_name } = req.body
  if (!scene_name) return res.status(400).json({ error: 'scene_name required' })
  try { res.json(await obsChannel.setScene(scene_name)) } catch (e) { res.status(400).json({ error: e.message }) }
})

app.post('/api/obs/stream/start', async (req, res) => {
  if (!obsChannel?.isRunning) return res.status(503).json({ error: 'OBS not connected' })
  try { res.json(await obsChannel.startStream()) } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/api/obs/stream/stop', async (req, res) => {
  if (!obsChannel?.isRunning) return res.status(503).json({ error: 'OBS not connected' })
  try { res.json(await obsChannel.stopStream()) } catch (e) { res.status(500).json({ error: e.message }) }
})

app.get('/api/obs/stream/status', async (req, res) => {
  if (!obsChannel?.isRunning) return res.status(503).json({ error: 'OBS not connected' })
  try { res.json(await obsChannel.getStreamStatus()) } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/api/obs/record/start', async (req, res) => {
  if (!obsChannel?.isRunning) return res.status(503).json({ error: 'OBS not connected' })
  try { res.json(await obsChannel.startRecord()) } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/api/obs/record/stop', async (req, res) => {
  if (!obsChannel?.isRunning) return res.status(503).json({ error: 'OBS not connected' })
  try { res.json(await obsChannel.stopRecord()) } catch (e) { res.status(500).json({ error: e.message }) }
})

app.get('/api/obs/record/status', async (req, res) => {
  if (!obsChannel?.isRunning) return res.status(503).json({ error: 'OBS not connected' })
  try { res.json(await obsChannel.getRecordStatus()) } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/api/obs/marker', async (req, res) => {
  if (!obsChannel?.isRunning) return res.status(503).json({ error: 'OBS not connected' })
  try { res.json(await obsChannel.createMarker(req.body.description)) } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/api/obs/audio/mute', async (req, res) => {
  if (!obsChannel?.isRunning) return res.status(503).json({ error: 'OBS not connected' })
  const { input, muted } = req.body
  if (!input) return res.status(400).json({ error: 'input name required' })
  try { res.json(await obsChannel.setInputMute(input, muted !== false)) } catch (e) { res.status(400).json({ error: e.message }) }
})

app.get('/api/obs/inputs', async (req, res) => {
  if (!obsChannel?.isRunning) return res.status(503).json({ error: 'OBS not connected' })
  try { res.json(await obsChannel.getInputList()) } catch (e) { res.status(500).json({ error: e.message }) }
})

// ─── OBS Dashboard (browser-based scene controller) ──────────────

app.get('/obs-dashboard', async (req, res) => {
  // Fetch live scenes from OBS if connected
  let scenes = []
  let current = ''
  let streamActive = false
  let recordActive = false
  if (obsChannel?.isRunning) {
    try {
      const s = await obsChannel.getScenes()
      scenes = s.scenes || []
      current = s.current || ''
    } catch {}
    try { const st = await obsChannel.getStreamStatus(); streamActive = st.active } catch {}
    try { const rc = await obsChannel.getRecordStatus(); recordActive = rc.active } catch {}
  }

  // Load event timeline from local JSON
  let eventData = null
  try {
    const fs = require('fs')
    const path = require('path')
    const home = process.env.HOME || ''
    const eventsDir = path.join(home, '.iris', 'events')
    // Find event files, prefer the one from query param or most recent
    const eventId = req.query.event || '1343'
    const files = fs.readdirSync(eventsDir).filter(f => f.startsWith(eventId + '-') && f.endsWith('.json'))
    if (files.length > 0) {
      eventData = JSON.parse(fs.readFileSync(path.join(eventsDir, files[0]), 'utf8'))
    }
  } catch {}

  // Build merged timeline — one entry per time block, Performance Stage takes priority
  const timeline = []
  if (eventData) {
    const stages = eventData.stages || eventData.event_stages || []
    // Group set times by time slot, prioritize Performance > Host > Judges
    const stagePriority = { 'Performance Stage': 1, 'Host Stage': 2, 'Judges Stage': 3 }
    const timeSlots = new Map() // key: start_time, value: best entry

    for (const stage of stages) {
      const setTimes = stage.set_times || stage.event_stage_set_times || []
      for (const st of setTimes) {
        const key = st.start_time || ''
        const priority = stagePriority[stage.title] || 99
        const existing = timeSlots.get(key)
        if (!existing || priority < existing._priority) {
          timeSlots.set(key, {
            time: st.start_time || '',
            end: st.end_time || '',
            title: st.title || st.name || '',
            stage: stage.title || '',
            description: st.description || '',
            _priority: priority,
          })
        }
      }
    }

    // Add show entries from merged set times
    for (const entry of timeSlots.values()) {
      delete entry._priority
      timeline.push(entry)
    }

    // Add production timeline
    const prodTimeline = (eventData.metadata || {}).production_timeline || []
    for (const pt of prodTimeline) {
      timeline.push({ time: pt.time, title: pt.task, stage: 'Production', description: '', isProd: true })
    }
    timeline.sort((a, b) => (a.time || '').localeCompare(b.time || ''))
  }

  const html = `<!DOCTYPE html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, user-scalable=no">
<title>${eventData?.title || 'Stream Control'} — FreeLabel</title>
<link rel="icon" href="https://iris-cdn.sfo3.cdn.digitaloceanspaces.com/assets/freelabel/favicon.png">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #0a0a0a; color: #fff; font-family: -apple-system, system-ui, sans-serif; padding: 12px; min-height: 100vh; }
  h1 { font-size: 16px; text-align: center; margin-bottom: 4px; color: #eab308; }
  .subtitle { text-align: center; font-size: 12px; color: #666; margin-bottom: 12px; }
  .status-bar { display: flex; justify-content: center; gap: 16px; margin-bottom: 12px; font-size: 12px; color: #666; }
  .status-bar .live { color: #ef4444; font-weight: 700; }
  .status-bar .ready { color: #22c55e; }
  .current { text-align: center; font-size: 13px; color: #eab308; margin-bottom: 12px; font-weight: 600; }
  .tabs { display: flex; gap: 0; margin-bottom: 12px; border-bottom: 1px solid #222; }
  .tab { flex: 1; padding: 10px; text-align: center; font-size: 12px; font-weight: 600; color: #666; cursor: pointer; border-bottom: 2px solid transparent; }
  .tab.active { color: #eab308; border-bottom-color: #eab308; }
  .panel { display: none; }
  .panel.active { display: block; }
  .section-label { font-size: 10px; text-transform: uppercase; letter-spacing: 1px; color: #555; margin: 12px 0 6px; }
  .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; margin-bottom: 10px; }
  .grid-3 { grid-template-columns: repeat(3, 1fr); }
  .btn {
    background: #1a1a1a; border: 1px solid #333; border-radius: 10px;
    color: #fff; padding: 14px 8px; font-size: 12px; font-weight: 600;
    cursor: pointer; transition: all 0.15s; text-align: center;
    -webkit-tap-highlight-color: transparent;
  }
  .btn:active { background: #333; transform: scale(0.97); }
  .btn.active { border-color: #eab308; background: #1a1800; color: #eab308; }
  .btn.cam { background: #0a1628; border-color: #1e3a5f; }
  .btn.cam.active { background: #0a2040; border-color: #3b82f6; color: #60a5fa; }
  .btn.sm { padding: 10px 6px; font-size: 11px; }
  .btn.danger { border-color: #7f1d1d; color: #ef4444; }
  .btn.success { border-color: #14532d; color: #22c55e; }
  .msg { text-align: center; font-size: 11px; color: #555; margin-top: 4px; min-height: 16px; }
  .msg.ok { color: #22c55e; }
  .msg.err { color: #ef4444; }
  /* Timeline */
  .tl-item { display: flex; gap: 10px; padding: 10px; border-left: 3px solid #222; margin-left: 4px; margin-bottom: 2px; transition: all 0.3s; }
  .tl-item.now { border-left-color: #eab308; background: #1a1800; border-radius: 0 8px 8px 0; }
  .tl-item.past { opacity: 0.4; }
  .tl-item.prod { border-left-color: #333; }
  .tl-item.prod.past { opacity: 0.25; }
  .tl-time { font-size: 12px; font-weight: 700; color: #888; min-width: 50px; }
  .tl-item.now .tl-time { color: #eab308; }
  .tl-content { flex: 1; }
  .tl-title { font-size: 13px; font-weight: 600; }
  .tl-stage { font-size: 10px; color: #666; margin-top: 2px; }
  .tl-desc { font-size: 11px; color: #555; margin-top: 3px; }
  .tl-now-label { font-size: 9px; color: #eab308; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; }
  .tl-next-label { font-size: 9px; color: #60a5fa; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; }
  .tl-item.next { border-left-color: #3b82f6; background: #0a1628; border-radius: 0 8px 8px 0; }
  .clock { text-align: center; font-size: 28px; font-weight: 700; color: #fff; margin-bottom: 4px; font-variant-numeric: tabular-nums; }
</style>
</head><body>

<div style="text-align:center;margin-bottom:8px"><img src="https://iris-cdn.sfo3.cdn.digitaloceanspaces.com/assets/freelabel/fl-logo-white.png" alt="FreeLabel" style="height:28px;opacity:0.85" onerror="this.style.display='none'"><span style="display:block;font-size:10px;color:#555;letter-spacing:2px;margin-top:2px">STREAM CONTROL</span></div>
<h1>${eventData?.title || 'OBS Controller'}</h1>
<div class="subtitle">${eventData?.venue_name || ''} · ${eventData?.start_date || ''} · ${eventData?.start_time || ''}–${eventData?.end_time || ''}</div>

<div class="clock" id="clock"></div>

<div class="status-bar">
  <span>Stream: <span id="stream-status" class="${streamActive ? 'live' : 'ready'}">${streamActive ? '● LIVE' : 'Ready'}</span></span>
  <span>Rec: <span id="record-status" class="${recordActive ? 'live' : 'ready'}">${recordActive ? '● REC' : 'Ready'}</span></span>
  <span>Scene: <span id="current-scene" style="color:#eab308">${current || '—'}</span></span>
</div>

<div class="tabs">
  <div class="tab active" onclick="showPanel('cameras')">Cameras</div>
  <div class="tab" onclick="showPanel('timeline')">Timeline</div>
  <div class="tab" onclick="showPanel('controls')">Controls</div>
</div>

<!-- Cameras Panel -->
<div class="panel active" id="panel-cameras">
  <div class="section-label">Quick Switch</div>
  <div class="grid grid-3" id="cam-grid"></div>
  <div class="section-label">All Scenes</div>
  <div class="grid" id="scene-grid"></div>
</div>

<!-- Timeline Panel -->
<div class="panel" id="panel-timeline">
  <div id="timeline-list"></div>
</div>

<!-- Controls Panel -->
<div class="panel" id="panel-controls">
  <div class="section-label">Stream</div>
  <div class="grid grid-3">
    <button class="btn success sm" onclick="streamAction('start')">▶ Go Live</button>
    <button class="btn danger sm" onclick="streamAction('stop')">■ End Stream</button>
    <button class="btn sm" onclick="streamStatus()">📊 Status</button>
  </div>
  <div class="section-label">Recording</div>
  <div class="grid grid-3">
    <button class="btn success sm" onclick="recordAction('start')">⏺ Start</button>
    <button class="btn danger sm" onclick="recordAction('stop')">■ Stop</button>
    <button class="btn sm" onclick="recordStatus()">📊 Status</button>
  </div>
  <div class="section-label">Production</div>
  <div class="grid grid-3">
    <button class="btn sm" onclick="doMarker()">📌 Marker</button>
    <button class="btn sm" onclick="switchScene('BE RIGHT BACK')">☕ BRB</button>
    <button class="btn sm" onclick="switchScene('INTRO')">🎬 Intro</button>
  </div>
</div>

<div class="msg" id="msg"></div>

<script>
const API = 'http://' + location.hostname + ':3200';
const scenes = ${JSON.stringify(scenes.map(s => s.name))};
const timeline = ${JSON.stringify(timeline)};
let currentScene = '${current}';

// Clock
function updateClock() {
  const now = new Date();
  document.getElementById('clock').textContent = now.toLocaleTimeString('en-US', {hour:'numeric',minute:'2-digit',second:'2-digit',hour12:true});
  updateTimeline();
}
setInterval(updateClock, 1000);
updateClock();

// Tabs
function showPanel(name) {
  document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.getElementById('panel-' + name).classList.add('active');
  event.target.classList.add('active');
}

// Messages
function msg(text, type) {
  const el = document.getElementById('msg');
  el.textContent = text;
  el.className = 'msg ' + (type || '');
  if (type === 'ok') setTimeout(() => { el.textContent = ''; }, 2000);
}

// OBS Controls
async function switchScene(name) {
  try {
    msg('Switching...', '');
    await fetch(API + '/api/obs/scene', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({scene_name: name}) });
    currentScene = name;
    document.getElementById('current-scene').textContent = name;
    updateButtons();
    msg('✓ ' + name, 'ok');
  } catch(e) { msg('Failed: ' + e.message, 'err'); }
}

async function streamAction(action) {
  try {
    msg(action === 'start' ? 'Going live...' : 'Stopping...', '');
    await fetch(API + '/api/obs/stream/' + action, { method: 'POST' });
    const s = document.getElementById('stream-status');
    if (action === 'start') { s.textContent = '● LIVE'; s.className = 'live'; }
    else { s.textContent = 'Ready'; s.className = 'ready'; }
    msg('✓ Stream ' + action + 'ed', 'ok');
  } catch(e) { msg('Failed: ' + e.message, 'err'); }
}

async function streamStatus() {
  try {
    const r = await fetch(API + '/api/obs/stream/status').then(r=>r.json());
    msg(r.active ? 'LIVE ' + (r.timecode||'') + ' | ' + Math.round((r.bytes||0)/1024/1024) + 'MB' : 'Not streaming', r.active ? 'ok' : '');
  } catch(e) { msg('Cannot reach OBS', 'err'); }
}

async function recordAction(action) {
  try {
    await fetch(API + '/api/obs/record/' + action, { method: 'POST' });
    const s = document.getElementById('record-status');
    if (action === 'start') { s.textContent = '● REC'; s.className = 'live'; msg('✓ Recording', 'ok'); }
    else { s.textContent = 'Ready'; s.className = 'ready'; msg('✓ Stopped', 'ok'); }
  } catch(e) { msg('Failed', 'err'); }
}

async function recordStatus() {
  try {
    const r = await fetch(API + '/api/obs/record/status').then(r=>r.json());
    msg(r.active ? 'REC ' + (r.timecode||'') : 'Not recording', r.active ? 'ok' : '');
  } catch(e) { msg('Cannot reach OBS', 'err'); }
}

async function doMarker() {
  try {
    await fetch(API + '/api/obs/marker', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({description: 'Marker @ ' + new Date().toLocaleTimeString()}) });
    msg('✓ Marker set', 'ok');
  } catch(e) { msg('Failed', 'err'); }
}

function updateButtons() {
  document.querySelectorAll('[data-scene]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.scene === currentScene);
  });
}

// Build camera + scene buttons
const camGrid = document.getElementById('cam-grid');
const sceneGrid = document.getElementById('scene-grid');
const camPatterns = ['cam 1', 'cam 2', 'cam 3', 'eagle', 'webcam solo', 'webcam +'];
scenes.forEach(name => {
  const isCam = camPatterns.some(p => name.toLowerCase().includes(p));
  const btn = document.createElement('button');
  btn.className = 'btn sm' + (isCam ? ' cam' : '') + (name === currentScene ? ' active' : '');
  btn.dataset.scene = name;
  btn.textContent = name;
  btn.onclick = () => switchScene(name);
  (isCam ? camGrid : sceneGrid).appendChild(btn);
});

// Convert 24h "HH:MM" to "H:MM AM/PM"
function to12h(t) {
  if (!t) return '';
  const [h, m] = t.split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return h12 + ':' + String(m).padStart(2, '0') + ' ' + ampm;
}

// Build timeline
function updateTimeline() {
  const list = document.getElementById('timeline-list');
  const now = new Date();
  const nowTime = now.getHours().toString().padStart(2,'0') + ':' + now.getMinutes().toString().padStart(2,'0');

  // Find the last item that has started (its time <= now)
  let nowIndex = -1;
  for (let i = timeline.length - 1; i >= 0; i--) {
    if (timeline[i].time <= nowTime) { nowIndex = i; break; }
  }

  let html = '';
  for (let i = 0; i < timeline.length; i++) {
    const item = timeline[i];
    const isPast = i < nowIndex;
    const isNow = i === nowIndex;
    const cls = item.isProd ? 'tl-item prod' : 'tl-item';
    const isNext = i === nowIndex + 1;
    const state = isNow ? ' now' : isNext ? ' next' : isPast ? ' past' : '';

    html += '<div class="' + cls + state + '" id="tl-' + i + '">';
    html += '<div class="tl-time">' + to12h(item.time) + '</div>';
    html += '<div class="tl-content">';
    if (isNow) html += '<div class="tl-now-label">● NOW</div>';
    if (i === nowIndex + 1) html += '<div class="tl-next-label">▸ NEXT</div>';
    html += '<div class="tl-title">' + (item.title || '') + '</div>';
    if (item.stage && !item.isProd) html += '<div class="tl-stage">' + item.stage + (item.end ? ' · until ' + to12h(item.end) : '') + '</div>';
    if (item.description && !item.isProd) html += '<div class="tl-desc">' + item.description + '</div>';
    html += '</div></div>';
  }
  list.innerHTML = html;

  // Auto-scroll to NOW item
  const nowEl = document.getElementById('tl-' + nowIndex);
  if (nowEl) nowEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
}
updateTimeline();

// Poll OBS status every 5s
setInterval(async () => {
  try {
    const r = await fetch(API + '/api/obs/scenes');
    const d = await r.json();
    if (d.current && d.current !== currentScene) {
      currentScene = d.current;
      document.getElementById('current-scene').textContent = currentScene;
      updateButtons();
    }
  } catch {}
}, 5000);
</script>
</body></html>`;

  res.type('html').send(html)
})

// ─── Instagram Post Scraper (Playwright + saved session) ─────────

app.post('/api/scrape/instagram', async (req, res) => {
  const { url, account } = req.body || {}
  if (!url || !url.includes('instagram.com')) {
    return res.status(400).json({ error: 'url is required and must be an instagram.com URL' })
  }

  // Find IG session — try specified account, then default accounts
  const somDir = path.join(__dirname, 'som')
  const testsDir = path.join(__dirname, '..', 'tests', 'e2e')
  const candidates = account
    ? [`instagram-auth-${account}.json`]
    : ['instagram-auth-thediscoverpage_.json', 'instagram-auth-freelabelnet.json', 'instagram-auth-hourdemayo.json', 'instagram-auth.json']

  let sessionFile = null
  for (const f of candidates) {
    const p1 = path.join(somDir, f)
    const p2 = path.join(testsDir, f)
    if (fs.existsSync(p1)) { sessionFile = p1; break }
    if (fs.existsSync(p2)) { sessionFile = p2; break }
  }

  if (!sessionFile) {
    return res.status(404).json({
      error: 'No Instagram session found. Save one first: iris hive credentials save-session --platform instagram',
      candidates,
    })
  }

  let context = null
  try {
    const { chromium } = require('playwright')
    const storageState = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'))

    context = await chromium.launch({
      headless: true,
      args: ['--disable-blink-features=AutomationControlled'],
    })
    const ctx = await context.newContext({
      storageState,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    })
    const page = await ctx.newPage()

    console.log(`[ig-scrape] Navigating to ${url}`)
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 })
    await page.waitForTimeout(3000)

    // Dismiss any popups (login modal, cookie consent)
    try {
      const notNow = page.locator('button:has-text("Not Now"), button:has-text("Not now"), [role="button"]:has-text("Not Now")')
      if (await notNow.first().isVisible({ timeout: 2000 })) await notNow.first().click()
    } catch {}

    // Extract post data from DOM
    const postData = await page.evaluate(() => {
      // Caption — try multiple selectors
      const captionEl = document.querySelector('div[class*="Caption"] span') ||
                        document.querySelector('h1') ||
                        document.querySelector('meta[property="og:title"]')
      const caption = captionEl?.textContent?.trim() ||
                      captionEl?.getAttribute?.('content') || ''

      // OG description as fallback
      const ogDesc = document.querySelector('meta[property="og:description"]')?.getAttribute('content') || ''

      // Images — get all post images (carousel or single)
      const images = []
      // Carousel images
      document.querySelectorAll('img[class*="x5yr21d"], img[style*="object-fit"], article img').forEach(img => {
        const src = img.src || img.getAttribute('srcset')?.split(',')[0]?.trim()?.split(' ')[0]
        if (src && src.startsWith('http') && !src.includes('profile_pic') && !src.includes('s150x150') && img.width > 100) {
          images.push(src)
        }
      })
      // OG image as fallback
      const ogImage = document.querySelector('meta[property="og:image"]')?.getAttribute('content')
      if (ogImage && !images.includes(ogImage)) images.unshift(ogImage)

      // Location
      const locationEl = document.querySelector('a[href*="/explore/locations/"]') ||
                         document.querySelector('a[href*="/locations/"]')
      const location = locationEl?.textContent?.trim() || null

      // Author
      const authorEl = document.querySelector('a[class*="notranslate"]') ||
                       document.querySelector('header a[href*="/"]')
      const author = authorEl?.textContent?.trim() || null

      // Timestamp
      const timeEl = document.querySelector('time[datetime]')
      const timestamp = timeEl?.getAttribute('datetime') || null

      return { caption: caption || ogDesc, images, location, author, timestamp }
    })

    await context.close()
    context = null

    console.log(`[ig-scrape] Extracted: caption=${(postData.caption || '').length}chars, images=${postData.images.length}, location=${postData.location}`)

    res.json({
      success: true,
      url,
      caption: postData.caption,
      images: postData.images,
      flyerUrl: postData.images[0] || null,
      location: postData.location ? { name: postData.location } : null,
      author: postData.author,
      timestamp: postData.timestamp,
      sessionUsed: path.basename(sessionFile),
    })
  } catch (err) {
    if (context) await context.close().catch(() => {})
    console.error(`[ig-scrape] Error:`, err.message)
    res.status(500).json({ error: err.message, url })
  }
})

// ─── Security disclosure ─────────────────────────────────────────

app.get('/.well-known/security.txt', (req, res) => {
  res.type('text/plain').send([
    'Contact: mailto:security@freelabel.net',
    'Preferred-Languages: en',
    `Expires: ${new Date(Date.now() + 365 * 86400000).toISOString()}`
  ].join('\n'))
})

// ─── Health ───────────────────────────────────────────────────────

app.get('/health', async (req, res) => {
  // Check Ollama availability
  let ollamaStatus = 'stopped'
  let ollamaModels = 0
  try {
    const r = await fetch(`${OLLAMA_HOST}/api/tags`, { signal: AbortSignal.timeout(3000) })
    if (r.ok) {
      ollamaStatus = 'running'
      const d = await r.json()
      ollamaModels = (d.models || []).length
    }
  } catch { /* not available */ }

  // Which commit this process loaded, and whether the files on disk still match it (#191614).
  // `iris daemon update` reads daemon_commit here to prove the NEW code is the one running.
  let versionReport = { daemon_commit: 'unknown', daemon_drift: 'unknown', daemon_installed_at: null }
  try { versionReport = require('./lib/version-manifest').running().report() } catch { /* stays unknown */ }

  res.json({
    status: 'ok',
    ...versionReport,
    daemon_version: require('./lib/version-manifest').versionString(BRIDGE_VERSION, versionReport),
    providers: ['claude_code', 'opencode', 'ollama'],
    ollama: { status: ollamaStatus, host: OLLAMA_HOST, sessions: ollamaSessions.size, models: ollamaModels },
    daemon: embeddedDaemon
      ? { status: 'running', node_id: embeddedDaemon.nodeId, node_name: embeddedDaemon.nodeName }
      : { status: 'stopped' },
    node_id: embeddedDaemon?.nodeId || null,
    messaging: {
      telegram: telegramBot
        ? { status: 'running', username: telegramBotUsername }
        : { status: 'stopped' },
      discord: discordBots.size > 0
        ? {
            status: 'running',
            bots: Array.from(discordBots.values()).map(b => ({
              username: b.botUsername,
              bloq_id: b.bloqId,
              ready: b.client?.isReady() || false
            }))
          }
        : { status: 'stopped' },
      imessage: iMessageChannel
        ? iMessageChannel.getStatus()
        : { status: 'stopped' },
      obs: obsChannel
        ? obsChannel.getStatus()
        : { status: 'stopped' }
    }
  })
})

// ─── Config / Version ───────────────────────────────────────────

app.get('/api/config', (req, res) => {
  // Read current config to include daemon key info
  let daemonConfig = {}
  try {
    const configPath = path.join(process.env.HOME, '.iris', 'config.json')
    if (fs.existsSync(configPath)) {
      daemonConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
    }
  } catch { /* fine */ }

  res.json({
    version: BRIDGE_VERSION,
    iris_api_url: IRIS_API_URL,
    ollama_host: OLLAMA_HOST,
    container: fs.existsSync('/.dockerenv'),
    has_api_key: !!(daemonConfig.node_api_key || daemonConfig.local_api_key),
    local_mode: process.env.IRIS_LOCAL === '1'
  })
})

// ─── Sync API Key from UI ───────────────────────────────────────

app.post('/api/config/key', (req, res) => {
  const { api_key, mode } = req.body
  if (!api_key || !api_key.startsWith('node_live_')) {
    return res.status(400).json({ error: 'Invalid API key format' })
  }

  const configPath = path.join(process.env.HOME, '.iris', 'config.json')
  let config = {}
  try {
    if (fs.existsSync(configPath)) {
      config = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
    }
  } catch { /* fresh config */ }

  // Update the appropriate key based on mode
  const keyField = mode === 'local' ? 'local_api_key' : 'node_api_key'
  config[keyField] = api_key
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2))

  console.log(`[config] API key updated (${keyField}) — restart bridge to apply`)
  res.json({ ok: true, field: keyField, message: 'Key saved. Restart bridge to apply.' })
})

// ─── Environment Detection ──────────────────────────────────────

app.get('/api/environment', (req, res) => {
  const home = process.env.HOME
  const components = {
    cli: {
      name: 'IRIS CLI',
      installed: fs.existsSync(path.join(home, '.iris', 'bin', 'iris')),
      path: path.join(home, '.iris', 'bin', 'iris')
    },
    sdk: {
      name: 'IRIS SDK',
      installed: fs.existsSync(path.join(home, '.iris', 'sdk', 'package.json')),
      path: path.join(home, '.iris', 'sdk')
    },
    desktop: {
      name: 'Desktop App',
      installed: fs.existsSync('/Applications/IRIS.app') ||
                 fs.existsSync(path.join(home, 'Applications', 'IRIS.app')),
      path: '/Applications/IRIS.app'
    },
    bridge: {
      name: 'Agent Bridge',
      installed: true,
      version: require('./package.json').version
    }
  }
  res.json({ components })
})

// ─── Messaging Provider Management ──────────────────────────────

app.post('/api/providers/telegram', async (req, res) => {
  const { token, api_base_url } = req.body
  if (!token) return res.status(400).json({ error: 'token is required' })

  try {
    const username = await startTelegram(token, api_base_url)

    // Persist to .env
    const env = readBridgeEnv()
    env.TELEGRAM_BOT_TOKEN = token
    if (api_base_url) env.TELEGRAM_API_BASE_URL = api_base_url
    writeBridgeEnv(env)

    res.json({ status: 'running', bot_username: username })
  } catch (err) {
    stopTelegram()
    console.error(`[telegram] Start failed: ${err.message}`)
    res.status(400).json({ error: `Failed to start Telegram bot: ${err.message}` })
  }
})

app.delete('/api/providers/telegram', (req, res) => {
  stopTelegram()

  // Remove from .env
  const env = readBridgeEnv()
  delete env.TELEGRAM_BOT_TOKEN
  delete env.TELEGRAM_API_BASE_URL
  writeBridgeEnv(env)

  res.json({ status: 'stopped' })
})

app.post('/api/providers/discord', async (req, res) => {
  const { token, api_base_url, bloq_id } = req.body
  if (!token) return res.status(400).json({ error: 'token is required' })

  try {
    const username = await startDiscordBot(token, bloq_id || null, api_base_url)

    // Persist legacy token to .env (only when no bloq_id — bloq bots are fetched from API)
    if (!bloq_id) {
      const env = readBridgeEnv()
      env.DISCORD_BOT_TOKEN = token
      if (api_base_url) env.DISCORD_API_BASE_URL = api_base_url
      writeBridgeEnv(env)
    }

    res.json({ status: 'running', bot_username: username, bloq_id: bloq_id || null })
  } catch (err) {
    if (token) stopDiscordBot(token)
    console.error(`[discord] Start failed: ${err.message}`)
    res.status(400).json({ error: `Failed to start Discord bot: ${err.message}` })
  }
})

app.delete('/api/providers/discord', (req, res) => {
  const { token, bloq_id } = req.body || {}

  if (bloq_id) {
    stopDiscordByBloqId(bloq_id)
  } else if (token) {
    stopDiscordBot(token)
  } else {
    // Legacy: stop all and clear env
    stopAllDiscordBots()
  }

  // Remove legacy token from .env only when no specific target
  if (!bloq_id && !token) {
    const env = readBridgeEnv()
    delete env.DISCORD_BOT_TOKEN
    delete env.DISCORD_API_BASE_URL
    writeBridgeEnv(env)
  }

  res.json({ status: 'stopped' })
})

// ─── Telegram Data Endpoints ─────────────────────────────────────

// In-memory message cache (Telegram Bot API has no history retrieval)
const telegramMessageCache = new Map() // chatId → [{ message_id, from, chat, date, text }]
const TELEGRAM_CACHE_LIMIT = 200

function cacheTelegramMessage (msg) {
  const chatId = String(msg.chat.id)
  if (!telegramMessageCache.has(chatId)) telegramMessageCache.set(chatId, [])
  const arr = telegramMessageCache.get(chatId)
  arr.push({
    message_id: msg.message_id,
    from: { id: msg.from?.id, username: msg.from?.username, first_name: msg.from?.first_name, is_bot: msg.from?.is_bot },
    chat: { id: msg.chat.id, type: msg.chat.type, title: msg.chat.title, username: msg.chat.username },
    date: msg.date,
    text: msg.text || ''
  })
  if (arr.length > TELEGRAM_CACHE_LIMIT) arr.splice(0, arr.length - TELEGRAM_CACHE_LIMIT)
}

app.get('/api/telegram/chats', (req, res) => {
  if (!telegramBot) return res.status(503).json({ error: 'No Telegram bot connected. Start one via: iris channels connect telegram' })

  const chats = []
  for (const [chatId, msgs] of telegramMessageCache) {
    if (msgs.length === 0) continue
    const last = msgs[msgs.length - 1]
    chats.push({
      id: chatId,
      type: last.chat.type,
      title: last.chat.title || last.chat.username || `${last.from.first_name || ''}`.trim() || chatId,
      message_count: msgs.length,
      last_message: last.text.slice(0, 120),
      last_date: new Date(last.date * 1000).toISOString()
    })
  }
  chats.sort((a, b) => new Date(b.last_date) - new Date(a.last_date))
  res.json({ chats, count: chats.length, bot_username: telegramBotUsername })
})

app.get('/api/telegram/messages', (req, res) => {
  const chatId = (req.query.chat_id || '').toString().trim()
  if (!chatId) return res.status(400).json({ error: 'chat_id query param is required' })
  if (!telegramBot) return res.status(503).json({ error: 'No Telegram bot connected' })

  const limit = Math.max(1, Math.min(200, parseInt(req.query.limit || '50', 10)))
  const msgs = (telegramMessageCache.get(chatId) || []).slice(-limit)

  const messages = msgs.map(m => ({
    message_id: m.message_id,
    text: m.text,
    from: m.from,
    chat: m.chat,
    timestamp: new Date(m.date * 1000).toISOString()
  }))

  res.json({ messages, chat_id: chatId, count: messages.length })
})

app.post('/api/telegram/send', async (req, res) => {
  const { chat_id, text } = req.body || {}
  if (!chat_id || !text) return res.status(400).json({ error: 'chat_id and text are required' })
  if (!telegramBot) return res.status(503).json({ error: 'No Telegram bot connected' })

  try {
    const sent = await telegramBot.sendMessage(chat_id, text, { parse_mode: 'Markdown' })
    res.json({ ok: true, message_id: sent.message_id })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

app.get('/api/telegram/info', (req, res) => {
  res.json({
    connected: !!telegramBot,
    username: telegramBotUsername || null,
    cached_chats: telegramMessageCache.size,
    cached_messages: [...telegramMessageCache.values()].reduce((sum, arr) => sum + arr.length, 0)
  })
})

// ─── Instagram Data Endpoints ────────────────────────────────────

app.get('/api/instagram/inbox', async (req, res) => {
  const account = (req.query.account || '').toString().trim()
  const limit = Math.max(1, Math.min(50, parseInt(req.query.limit || '20', 10)))

  // Find session file
  const somDir = path.join(__dirname, 'som')
  const testsDir = path.join(__dirname, '..', 'tests', 'e2e')
  const candidates = account
    ? [`instagram-auth-${account}.json`]
    : ['instagram-auth-thediscoverpage_.json', 'instagram-auth-freelabelnet.json', 'instagram-auth-hourdemayo.json', 'instagram-auth.json']

  let sessionFile = null
  for (const f of candidates) {
    const p1 = path.join(somDir, f)
    const p2 = path.join(testsDir, f)
    if (fs.existsSync(p1)) { sessionFile = p1; break }
    if (fs.existsSync(p2)) { sessionFile = p2; break }
  }

  if (!sessionFile) {
    return res.status(404).json({
      error: 'No Instagram session found. Save one: iris hive credentials save-session --platform instagram',
      candidates
    })
  }

  let browser = null
  try {
    const { chromium } = require('playwright')
    const storageState = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'))

    browser = await chromium.launch({ headless: true, args: ['--disable-blink-features=AutomationControlled'] })
    const ctx = await browser.newContext({
      storageState,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    })
    const page = await ctx.newPage()

    await page.goto('https://www.instagram.com/direct/inbox/', { waitUntil: 'domcontentloaded', timeout: 20000 })
    await page.waitForTimeout(4000)

    // Dismiss popups
    try {
      const notNow = page.locator('button:has-text("Not Now"), button:has-text("Not now")')
      if (await notNow.first().isVisible({ timeout: 2000 })) await notNow.first().click()
    } catch {}

    // Extract conversations from sidebar
    const conversations = await page.evaluate((lim) => {
      const results = []
      const rows = document.querySelectorAll('div[role="listitem"], div[role="row"], a[href*="/direct/t/"]')
      const seen = new Set()
      for (const row of Array.from(rows)) {
        if (results.length >= lim) break
        const nameEl = row.querySelector('span[dir="auto"]') || row.querySelector('span')
        const name = nameEl?.textContent?.trim() || ''
        if (!name || name.length < 2 || seen.has(name.toLowerCase())) continue
        seen.add(name.toLowerCase())

        let preview = ''
        const spans = row.querySelectorAll('span[dir="auto"]')
        for (const s of Array.from(spans)) {
          const t = (s.textContent || '').trim()
          if (t !== name && t.length > 3 && t.length < 200) { preview = t; break }
        }

        let timestamp = ''
        const timeEl = row.querySelector('time')
        timestamp = timeEl?.getAttribute('datetime') || timeEl?.textContent?.trim() || ''

        results.push({ username: name, preview, timestamp })
      }
      return results
    }, limit)

    await browser.close()
    browser = null

    res.json({
      conversations,
      count: conversations.length,
      account: sessionFile.includes('-') ? path.basename(sessionFile).replace('instagram-auth-', '').replace('.json', '') : 'default'
    })
  } catch (err) {
    if (browser) try { await browser.close() } catch {}
    console.error(`[ig-inbox] Error: ${err.message}`)
    res.status(500).json({ error: err.message })
  }
})

// ─── Instagram: comment a keyword, get a DM (FL-CO-47, #190735) ─────
//
// Runs som/instagram-keyword-dm.spec.ts once, when a person asks. No schedule, no polling.
// POST /api/instagram/keyword-dm (dry run unless send === true) and
// GET /api/instagram/keyword-dm/ledger — see lib/keyword-dm-route.js. Behind the global bridgeAuth.
require('./lib/keyword-dm-route').mountKeywordDm(app, { rootDir: __dirname })

// ─── Discord Data Endpoints ──────────────────────────────────────

function getDiscordClient () {
  for (const [, entry] of discordBots) {
    if (entry.client && entry.client.isReady()) return entry
  }
  return null
}

app.get('/api/discord/guilds', async (req, res) => {
  const entry = getDiscordClient()
  if (!entry) return res.status(503).json({ error: 'No Discord bot connected. Start one via: iris channels connect discord' })

  try {
    const guilds = []
    for (const [, e] of discordBots) {
      if (!e.client || !e.client.isReady()) continue
      for (const [, guild] of e.client.guilds.cache) {
        guilds.push({
          id: guild.id,
          name: guild.name,
          icon: guild.iconURL({ size: 64 }),
          member_count: guild.memberCount,
          bot_username: e.botUsername
        })
      }
    }
    res.json({ guilds, count: guilds.length })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

app.get('/api/discord/channels', async (req, res) => {
  const guildId = (req.query.guild_id || '').toString().trim()
  if (!guildId) return res.status(400).json({ error: 'guild_id query param is required' })

  const entry = getDiscordClient()
  if (!entry) return res.status(503).json({ error: 'No Discord bot connected' })

  try {
    const guild = entry.client.guilds.cache.get(guildId) || await entry.client.guilds.fetch(guildId).catch(() => null)
    if (!guild) return res.status(404).json({ error: `Guild ${guildId} not found or bot has no access` })

    await guild.channels.fetch()
    const channels = []
    for (const [, ch] of guild.channels.cache) {
      if (!ch.isTextBased() || ch.isThread()) continue
      channels.push({
        id: ch.id,
        name: ch.name,
        type: ch.type,
        parent_name: ch.parent ? ch.parent.name : null,
        position: ch.position
      })
    }
    channels.sort((a, b) => (a.parent_name || '').localeCompare(b.parent_name || '') || a.position - b.position)
    res.json({ channels, guild: { id: guild.id, name: guild.name }, count: channels.length })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

app.get('/api/discord/messages', async (req, res) => {
  const channelId = (req.query.channel_id || '').toString().trim()
  if (!channelId) return res.status(400).json({ error: 'channel_id query param is required' })

  const limit = Math.max(1, Math.min(100, parseInt(req.query.limit || '50', 10)))
  const before = (req.query.before || '').toString().trim() || undefined

  const entry = getDiscordClient()
  if (!entry) return res.status(503).json({ error: 'No Discord bot connected' })

  try {
    const channel = await entry.client.channels.fetch(channelId).catch(() => null)
    if (!channel || !channel.isTextBased()) return res.status(404).json({ error: `Channel ${channelId} not found or not text-based` })

    const fetchOpts = { limit }
    if (before) fetchOpts.before = before
    const msgs = await channel.messages.fetch(fetchOpts)

    const messages = msgs.map(m => ({
      id: m.id,
      content: m.content,
      author: { id: m.author.id, username: m.author.username, bot: m.author.bot },
      timestamp: m.createdAt.toISOString(),
      attachments: m.attachments.map(a => ({ url: a.url, name: a.name, size: a.size })),
      channel_name: channel.name || null,
      guild_name: channel.guild ? channel.guild.name : null
    }))

    res.json({
      messages,
      channel: { id: channel.id, name: channel.name || 'DM', guild_id: channel.guildId || null },
      count: messages.length
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

app.get('/api/discord/search', async (req, res) => {
  const query = (req.query.q || '').toString().trim().toLowerCase()
  if (!query) return res.status(400).json({ error: 'q query param is required' })

  const channelId = (req.query.channel_id || '').toString().trim()
  const guildId = (req.query.guild_id || '').toString().trim()
  const limit = Math.max(1, Math.min(50, parseInt(req.query.limit || '20', 10)))
  const scanLimit = Math.min(500, parseInt(req.query.scan_limit || '200', 10))

  const entry = getDiscordClient()
  if (!entry) return res.status(503).json({ error: 'No Discord bot connected' })

  try {
    const channelsToSearch = []

    if (channelId) {
      const ch = await entry.client.channels.fetch(channelId).catch(() => null)
      if (ch && ch.isTextBased()) channelsToSearch.push(ch)
    } else if (guildId) {
      const guild = entry.client.guilds.cache.get(guildId) || await entry.client.guilds.fetch(guildId).catch(() => null)
      if (guild) {
        await guild.channels.fetch()
        for (const [, ch] of guild.channels.cache) {
          if (ch.isTextBased() && !ch.isThread()) channelsToSearch.push(ch)
        }
      }
    }

    if (channelsToSearch.length === 0) {
      return res.status(400).json({ error: 'No searchable channels found. Provide channel_id or guild_id.' })
    }

    const matches = []
    let totalScanned = 0

    for (const ch of channelsToSearch) {
      if (matches.length >= limit) break
      try {
        const msgs = await ch.messages.fetch({ limit: Math.min(scanLimit, 100) })
        totalScanned += msgs.size
        for (const [, m] of msgs) {
          if (matches.length >= limit) break
          if (m.content.toLowerCase().includes(query)) {
            matches.push({
              id: m.id,
              content: m.content,
              author: { id: m.author.id, username: m.author.username, bot: m.author.bot },
              timestamp: m.createdAt.toISOString(),
              channel_name: ch.name || 'DM',
              guild_name: ch.guild ? ch.guild.name : null
            })
          }
        }
      } catch { /* skip channels bot can't read */ }
    }

    res.json({ messages: matches, query, total_scanned: totalScanned, count: matches.length })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ─── iMessage Provider (BlueBubbles) ─────────────────────────────

app.post('/api/providers/imessage', async (req, res) => {
  const { driver, bluebubbles_url, bluebubbles_password, poll_interval, chat_db_path, api_base_url, dm_policy, group_policy, allowlist } = req.body

  const driverType = driver || 'bluebubbles'

  // Validate per driver
  if (driverType === 'bluebubbles') {
    if (!bluebubbles_url || !bluebubbles_password) {
      return res.status(400).json({ error: 'bluebubbles driver requires bluebubbles_url and bluebubbles_password' })
    }
  } else if (driverType === 'native' || driverType === 'native-imessage') {
    if (process.platform !== 'darwin') {
      return res.status(400).json({ error: 'native driver requires macOS' })
    }
  } else {
    return res.status(400).json({ error: `Unknown driver: ${driverType}` })
  }

  try {
    // Stop existing channel if running
    if (iMessageChannel) {
      await iMessageChannel.stop()
      iMessageChannel = null
    }

    const config = {
      enabled: true,
      driver: driverType,
      ...(driverType === 'bluebubbles' && {
        bluebubbles: {
          url: bluebubbles_url,
          password: bluebubbles_password,
          webhookPath: '/webhook/bluebubbles'
        }
      }),
      ...((driverType === 'native' || driverType === 'native-imessage') && {
        native: {
          pollInterval: poll_interval || 3000,
          ...(chat_db_path && { chatDbPath: chat_db_path })
        }
      }),
      // Fail closed: an enable that names no policy admits no strangers (#184811).
      dmPolicy: dm_policy || 'pairing',
      groupPolicy: group_policy || 'closed',
      allowlist: allowlist || [],
      apiBaseUrl: api_base_url || 'http://localhost:8000'
    }

    iMessageChannel = new IMessageChannel(config)
    await iMessageChannel.start()

    // Persist to .env
    const env = readBridgeEnv()
    env.IMESSAGE_ENABLED = 'true'
    env.IMESSAGE_DRIVER = driverType
    if (driverType === 'bluebubbles') {
      env.BLUEBUBBLES_URL = bluebubbles_url
      env.BLUEBUBBLES_PASSWORD = bluebubbles_password
    }
    if (poll_interval) env.IMESSAGE_POLL_INTERVAL = String(poll_interval)
    if (api_base_url) env.IMESSAGE_API_BASE_URL = api_base_url
    if (dm_policy) env.IMESSAGE_DM_POLICY = dm_policy
    if (group_policy) env.IMESSAGE_GROUP_POLICY = group_policy
    if (allowlist?.length) env.IMESSAGE_ALLOWLIST = allowlist.join(',')
    writeBridgeEnv(env)

    res.json({ status: 'running', driver: driverType })
  } catch (err) {
    if (iMessageChannel) {
      try { await iMessageChannel.stop() } catch { /* ignore */ }
      iMessageChannel = null
    }
    console.error(`[imessage] Start failed: ${err.message}`)
    res.status(400).json({ error: `Failed to start iMessage: ${err.message}` })
  }
})

app.delete('/api/providers/imessage', async (req, res) => {
  if (iMessageChannel) {
    try { await iMessageChannel.stop() } catch { /* ignore */ }
    iMessageChannel = null
  }

  // Remove from .env
  const env = readBridgeEnv()
  delete env.IMESSAGE_ENABLED
  delete env.IMESSAGE_DRIVER
  delete env.BLUEBUBBLES_URL
  delete env.BLUEBUBBLES_PASSWORD
  delete env.IMESSAGE_API_BASE_URL
  delete env.IMESSAGE_DM_POLICY
  delete env.IMESSAGE_GROUP_POLICY
  delete env.IMESSAGE_ALLOWLIST
  delete env.IMESSAGE_POLL_INTERVAL
  writeBridgeEnv(env)

  res.json({ status: 'stopped' })
})

// ─── Rabbit R1 Provider ──────────────────────────────────────────
//
// All of these sit behind the global bridgeAuth (X-Bridge-Key) — only the
// machine operator pairs or revokes a handheld. The DEVICES themselves never
// use the operator key; they carry their own per-device token (lib/r1-devices)
// presented in the WS hello frame, so a lost R1 is revoked on its own.

function buildR1Config (source, httpServer) {
  return {
    enabled: true,
    server: httpServer,                                   // share the bridge's port
    path: source.path || '/r1',
    mode: source.mode || 'chat',
    dialect: source.dialect || 'openclaw',
    capture: source.capture === true || source.capture === 'true',
    agentId: source.agent_id ? Number(source.agent_id) : null,
    bloqId: source.bloq_id ? Number(source.bloq_id) : null,
    userId: source.user_id ? Number(source.user_id) : null,
    irisApiUrl: source.iris_api_url || process.env.IRIS_API_URL || 'https://freelabel.net',
    language: source.language || null,
    glossary: source.glossary || null,
    transcribeProvider: source.transcribe_provider || 'auto',
    maxReplyChars: source.max_reply_chars ? Number(source.max_reply_chars) : 900,
    pollIntervalMs: source.poll_interval_ms ? Number(source.poll_interval_ms) : 1200,
    agentTimeoutMs: source.agent_timeout_ms ? Number(source.agent_timeout_ms) : 120000
  }
}

app.post('/api/providers/r1', async (req, res) => {
  const mode = req.body.mode || 'chat'

  if (mode !== 'chat' && mode !== 'channel') {
    return res.status(400).json({ error: `unknown mode: ${mode} (expected 'chat' or 'channel')` })
  }
  if (mode === 'chat' && !req.body.agent_id) {
    return res.status(400).json({ error: "chat mode requires agent_id — the agent the R1 talks to" })
  }

  try {
    if (r1Channel) {
      await r1Channel.stop()
      r1Channel = null
    }

    const config = buildR1Config(req.body, server)
    r1Channel = new R1Channel(config)
    const started = await r1Channel.start()

    const env = readBridgeEnv()
    env.R1_ENABLED = 'true'
    env.R1_MODE = config.mode
    env.R1_DIALECT = config.dialect
    if (config.capture) env.R1_CAPTURE = '1'
    if (config.agentId) env.R1_AGENT_ID = String(config.agentId)
    if (config.bloqId) env.R1_BLOQ_ID = String(config.bloqId)
    if (config.userId) env.R1_USER_ID = String(config.userId)
    if (config.path !== '/r1') env.R1_PATH = config.path
    if (config.language) env.R1_LANGUAGE = config.language
    if (config.glossary) env.R1_GLOSSARY = config.glossary
    if (config.irisApiUrl) env.R1_IRIS_API_URL = config.irisApiUrl
    writeBridgeEnv(env)

    res.json({ ...started, devices_paired: r1Devices.list().length })
  } catch (err) {
    if (r1Channel) {
      try { await r1Channel.stop() } catch { /* ignore */ }
      r1Channel = null
    }
    console.error(`[r1] Start failed: ${err.message}`)
    res.status(400).json({ error: `Failed to start R1 channel: ${err.message}` })
  }
})

app.delete('/api/providers/r1', async (req, res) => {
  if (r1Channel) {
    try { await r1Channel.stop() } catch { /* ignore */ }
    r1Channel = null
  }

  const env = readBridgeEnv()
  for (const key of ['R1_ENABLED', 'R1_MODE', 'R1_DIALECT', 'R1_CAPTURE', 'R1_AGENT_ID',
    'R1_BLOQ_ID', 'R1_USER_ID', 'R1_PATH', 'R1_LANGUAGE', 'R1_GLOSSARY', 'R1_IRIS_API_URL']) {
    delete env[key]
  }
  writeBridgeEnv(env)

  // Pairings deliberately SURVIVE stopping the channel — turning the gateway
  // off for a night should not force you to re-pair every handheld. Removing a
  // device is its own explicit act.
  res.json({ status: 'stopped', devices_paired: r1Devices.list().length })
})

app.get('/api/providers/r1', (req, res) => {
  if (!r1Channel) {
    return res.json({
      channel: 'r1',
      running: false,
      devices_paired: r1Devices.list().length,
      hint: 'POST /api/providers/r1 with { agent_id } to start the gateway'
    })
  }
  res.json({ ...r1Channel.getStatus(), devices_paired: r1Devices.list().length })
})

// ─── R1 Device Pairing ───────────────────────────────────────────

app.post('/api/r1/devices', (req, res) => {
  const { device_id, label, agent_id } = req.body
  if (!device_id) return res.status(400).json({ error: 'device_id is required' })

  try {
    const paired = r1Devices.pair(device_id, { label, agentId: agent_id ? Number(agent_id) : null })
    console.log(`[r1] Paired device ${paired.device_id} (${paired.label})`)
    // The plaintext token is returned HERE AND NOWHERE ELSE — only its sha256
    // is stored. Losing it means re-pairing, which is the intended trade.
    res.json({ ...paired, note: 'Store this token on the device now — it is not recoverable.' })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

app.get('/api/r1/devices', (req, res) => {
  const connected = new Set((r1Channel?.getStatus().sessions || []).map(s => s.device_id))
  res.json({
    devices: r1Devices.list().map(d => ({ ...d, connected: connected.has(d.device_id) })),
    registry: r1Devices.REGISTRY_PATH
  })
})

app.delete('/api/r1/devices/:deviceId', (req, res) => {
  const removed = r1Devices.revoke(req.params.deviceId)
  if (!removed) return res.status(404).json({ error: `no paired device ${req.params.deviceId}` })
  console.log(`[r1] Revoked device ${req.params.deviceId}`)
  res.json({ status: 'revoked', device_id: req.params.deviceId })
})

// ─── iMessage Direct Endpoints ───────────────────────────────────

/**
 * GET /api/imessage/conversations
 * Returns all conversations tracked by the native iMessage driver.
 * Requires iMessage channel to be running with the native driver.
 */
app.get('/api/imessage/conversations', async (req, res) => {
  // Reads chat.db directly instead of the live channel's in-memory map.
  //
  // Listing conversations is a READ, but it used to require the always-on iMessage CHANNEL
  // to be running — the same channel that auto-replies to real contacts and must never be
  // started casually (#137256). So the safe answer was "unavailable" and the available
  // answer was unsafe (#178747). chat.db is the store the native driver already queries,
  // so this needs no new permission beyond the Full Disk Access already probed for.
  const limit = Math.max(1, Math.min(500, parseInt(req.query.limit || '50', 10)))
  try {
    const store = require('./drivers/imessage-store')
    const conversations = await store.listConversations({ limit })
    res.json({
      conversations: conversations.map((c) => ({
        guid: c.guid,
        display_name: c.display_name,
        is_group: c.is_group,
        participants: c.participants,
        message_count: c.message_count,
        last_message_at: c.last_message_at ? c.last_message_at.toISOString() : null,
      })),
      count: conversations.length,
      source: 'chat-db',
    })
  } catch (err) {
    logDriverError('imessage/conversations', err, { store: 'Messages' })
    res.status(503).json({ error: err.message })
  }
})

/**
 * GET /api/imessage/mentions — #182121 (stretch, secondary to #182118/#182119).
 *
 * Reads THIS node's local ~/.iris/mentions/*.jsonl — the same file _logMentionLocally()
 * writes and the CLI's `--local` mode reads. Cross-machine aggregation is the Atlas
 * dataset (#182118); this exists for the case that dataset can't answer: "what has THIS
 * specific laptop captured RIGHT NOW", live, unfiltered by whatever has or hasn't
 * synced to the cloud yet. A live per-node read is strictly worse as the PRIMARY
 * mechanism — it fails whenever the node is asleep, which is exactly the case the
 * cloud-push design exists to solve — so this is a debugging tool, not a replacement.
 */
app.get('/api/imessage/mentions', (req, res) => {
  const os = require('os')
  const mentionsDir = path.join(os.homedir(), '.iris', 'mentions')
  const days = Math.max(1, Math.min(365, parseInt(req.query.days || '30', 10)))
  const limit = Math.max(1, Math.min(500, parseInt(req.query.limit || '50', 10)))

  if (!fs.existsSync(mentionsDir)) {
    return res.json({ mentions: [], count: 0, source: 'local-file' })
  }

  try {
    const cutoff = new Date(Date.now() - days * 86400 * 1000)
    const files = fs.readdirSync(mentionsDir)
      .filter((f) => f.endsWith('.jsonl'))
      .sort()
      .filter((f) => new Date(f.replace('.jsonl', '')) >= cutoff)

    let mentions = []
    for (const file of files) {
      const lines = fs.readFileSync(path.join(mentionsDir, file), 'utf-8').split('\n').filter(Boolean)
      for (const line of lines) {
        try { mentions.push(JSON.parse(line)) } catch { /* skip a malformed line */ }
      }
    }

    mentions = mentions.filter((m) => new Date(m.ts).getTime() >= cutoff.getTime())
    mentions.sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime())
    mentions = mentions.slice(0, limit)

    res.json({ mentions, count: mentions.length, source: 'local-file' })
  } catch (err) {
    console.error(`[imessage/mentions] ${err.message}`)
    res.status(503).json({ error: err.message })
  }
})

/**
 * POST /api/imessage/direct-send
 * Send an iMessage by chat GUID or phone/email handle.
 * Body: { chat_guid?: string, handle?: string, text: string }
 * - chat_guid: send directly to a known chat GUID
 * - handle: phone number or email — resolves to chat GUID automatically
 * At least one of chat_guid or handle is required.
 */
app.post('/api/imessage/direct-send', async (req, res) => {
  const { chat_guid, handle, text } = req.body

  if (!text) {
    return res.status(400).json({ error: 'text is required' })
  }
  if (!chat_guid && !handle) {
    return res.status(400).json({ error: 'chat_guid or handle (phone/email) is required' })
  }

  // If we have a chat_guid, require the channel driver
  if (chat_guid) {
    if (!iMessageChannel || !iMessageChannel.driver) {
      return res.status(503).json({ error: 'iMessage channel not running. Start it first via POST /api/providers/imessage' })
    }

    try {
      const result = await iMessageChannel.driver.sendMessage(chat_guid, text, { confirm: true })
      const { status, body } = httpResult(result.confirmation, chat_guid)
      return res.status(status).json({ ...body, chat_guid, preview: text.slice(0, 80) })
    } catch (err) {
      console.error(`[imessage/direct-send] Failed: ${err.message}`)
      return res.status(500).json({ error: err.message })
    }
  }

  // Handle-based send — try driver resolution first, fallback to AppleScript
  if (iMessageChannel && iMessageChannel.driver && iMessageChannel.driver.sendToHandle) {
    try {
      // A THROW means Messages never accepted the command, so falling through is safe. A
      // not-confirmed send RETURNS — it must not fall through, or it would be sent twice.
      const result = await iMessageChannel.driver.sendToHandle(handle, text, { confirm: true })
      const { status, body } = httpResult(result.confirmation, handle)
      return res.status(status).json({ ...body, handle, method: result.method || 'chat_guid', preview: text.slice(0, 80) })
    } catch (err) {
      console.error(`[imessage/direct-send] Driver sendToHandle failed: ${err.message}`)
      // Fall through to AppleScript fallback
    }
  }

  // Standalone fallback: AppleScript buddy-based send (works even without driver running)
  if (process.platform !== 'darwin') {
    return res.status(503).json({ error: 'iMessage send requires macOS' })
  }

  if (!(await ensureAppRunning('Messages'))) {
    return res.status(503).json({ error: 'Messages.app could not be launched or is not scriptable. Open Messages and retry.' })
  }

  let sinceUnix = Date.now() / 1000

  try {
    const escaped = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const script =
      `tell application "Messages"\n` +
      `  set targetService to 1st account whose service type = iMessage\n` +
      `  set targetBuddy to participant "${handle}" of targetService\n` +
      `  send "${escaped}" to targetBuddy\n` +
      `end tell`

    const { execFile } = require('child_process')
    sinceUnix = Date.now() / 1000
    await new Promise((resolve, reject) => {
      execFile('/usr/bin/osascript', ['-e', script], { timeout: 15000 }, (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || err.message || '').trim()
          return reject(new Error(msg.slice(0, 300)))
        }
        resolve(stdout)
      })
    })

  } catch (err) {
    console.error(`[imessage/direct-send] AppleScript fallback failed: ${err.message}`)
    return res.status(500).json({ error: err.message })
  }

  // Messages accepted the command — that is not "sent". Answer with what chat.db says.
  const confirmation = await confirmOutgoing({ runSql: sqliteRunner(), handle, text, sinceUnix })
  const { status, body } = httpResult(confirmation, handle)
  return res.status(status).json({ ...body, handle, method: 'applescript_buddy', preview: text.slice(0, 80) })
})

/**
 * POST /api/imessage/send
 * Send an iMessage by phone number or email (handle-first convenience endpoint).
 * Body: { handle: string, text: string }
 * Alias for /api/imessage/direct-send with handle param.
 */
app.post('/api/imessage/send', async (req, res) => {
  // Rewrite to direct-send format and forward
  req.body.handle = req.body.handle || req.body.to || req.body.phone
  req.url = '/api/imessage/direct-send'
  app.handle(req, res)
})

/**
 * GET /api/imessage/resolve
 * Resolve a phone number or email to a chat GUID without sending.
 * Query: ?handle=<phone_or_email>
 * Returns: { chat_guid, handle_id } or { error }
 */
app.get('/api/imessage/resolve', async (req, res) => {
  const handle = (req.query.handle || '').toString().trim()
  if (!handle) {
    return res.status(400).json({ error: 'handle query param is required (phone or email)' })
  }

  if (iMessageChannel && iMessageChannel.driver && iMessageChannel.driver.resolveHandleToGuid) {
    try {
      const guid = await iMessageChannel.driver.resolveHandleToGuid(handle)
      if (guid) {
        return res.json({ chat_guid: guid, handle, resolved: true })
      }
      return res.json({ chat_guid: null, handle, resolved: false, hint: 'No existing chat found for this handle' })
    } catch (err) {
      return res.status(500).json({ error: err.message })
    }
  }

  // Standalone fallback: query chat.db directly
  if (process.platform !== 'darwin') {
    return res.status(503).json({ error: 'iMessage resolve requires macOS' })
  }

  const digits = handle.replace(/\D/g, '')
  const lower = handle.toLowerCase()
  const conditions = []
  if (digits.length >= 7) {
    conditions.push(
      `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(h.id, '+', ''), '-', ''), ' ', ''), '(', ''), ')', '') LIKE '%${digits}%'`
    )
  }
  conditions.push(`LOWER(h.id) LIKE '%${lower.replace(/'/g, "''").replace(/%/g, '')}%'`)

  const chatDbPath = path.join(process.env.HOME, 'Library', 'Messages', 'chat.db')
  const sql = `
    SELECT c.guid AS chat_guid, c.chat_identifier, h.id AS handle_id,
      MAX(m.date) AS last_date
    FROM chat c
    INNER JOIN chat_handle_join chj ON chj.chat_id = c.ROWID
    INNER JOIN handle h ON h.ROWID = chj.handle_id
    LEFT JOIN chat_message_join cmj ON cmj.chat_id = c.ROWID
    LEFT JOIN message m ON m.ROWID = cmj.message_id
    WHERE (${conditions.join(' OR ')})
    GROUP BY c.guid
    ORDER BY last_date DESC
    LIMIT 5`

  try {
    const { execFile } = require('child_process')
    const rows = await new Promise((resolve, reject) => {
      execFile('/usr/bin/sqlite3', ['-readonly', '-json', '-bail', chatDbPath, sql],
        { timeout: 10000 }, (err, stdout, stderr) => {
          if (err) {
            const msg = (stderr || err.message || '').trim()
            if (msg.includes('unable to open') || msg.includes('authorization denied')) {
              return reject(new Error('Cannot read chat.db. Grant Full Disk Access.'))
            }
            return reject(new Error(msg.slice(0, 300)))
          }
          try { resolve(stdout.trim() ? JSON.parse(stdout) : []) }
          catch (e) { reject(new Error(`parse: ${e.message}`)) }
        })
    })

    if (rows.length > 0) {
      return res.json({ chat_guid: rows[0].chat_guid, handle, handle_id: rows[0].handle_id, resolved: true, all: rows })
    }
    res.json({ chat_guid: null, handle, resolved: false, hint: 'No existing chat found' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

/**
 * Preflight for any Mail.app AppleScript call.
 *
 * Deliberately NOT part of GET /health: Mail.app being closed says nothing about
 * the bridge's health, a health poll must not launch apps as a side effect, and a
 * check that isn't adjacent to the call is stale the moment the user quits Mail.
 * Callers still handle -609 — this reduces how often it happens, it does not
 * guarantee it cannot. See bug #177253.
 */
async function ensureAppRunning(appName, timeoutMs = 10000) {
  const { execFile } = require('child_process')
  const osa = (script) =>
    new Promise((resolve) => {
      execFile('/usr/bin/osascript', ['-e', script], { timeout: 5000 }, (err, stdout) => {
        resolve(err ? null : (stdout || '').trim())
      })
    })

  const isRunning = async () =>
    (await osa(`tell application "System Events" to return (name of processes) contains "${appName}"`)) === 'true'

  if (await isRunning()) return true

  // `open -a <App>` returns before the app is scriptable, so poll rather than sleep.
  await new Promise((resolve) => {
    execFile('/usr/bin/open', ['-a', appName], { timeout: 5000 }, () => resolve())
  })

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isRunning()) return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

const ensureMailRunning = (timeoutMs) => ensureAppRunning('Mail', timeoutMs)

/**
 * Enumerate the Mail.app accounts and the addresses each can send from.
 *
 * WHY THIS HAS TO EXIST. Everything upstream — a Sender's apple_mail binding, the `local_mailbox`
 * verification method — asserted "this address is a Mail.app account" with nothing able to check
 * it. Verification could only confirm the BRIDGE ANSWERED, which is a different claim, so a
 * binding stayed an unfalsifiable assertion right up to the moment a message went out with the
 * wrong From header.
 *
 * DICTIONARY GOTCHA, learned by watching it fail. `email addresses of acct` is a list of TEXT, so
 * `address of addr` (what /api/mail/send used to do) throws -1700, and iterating it directly with
 * `repeat with addr in …` yields an un-coercible reference that ALSO throws -1700. The list has to
 * be materialised with `get` and indexed. Verified on a real machine with positive AND negative
 * controls before being written down.
 *
 * @returns {Promise<Array<{name: string, addresses: string[]}>>}
 */
async function listMailAccounts() {
  const script = `tell application "Mail"
  set out to ""
  repeat with acct in accounts
    set addrs to (get email addresses of acct)
    if addrs is not missing value then
      repeat with i from 1 to (count of addrs)
        set out to out & (name of acct) & tab & (item i of addrs) & linefeed
      end repeat
    end if
  end repeat
  return out
end tell`

  const stdout = await new Promise((resolve, reject) => {
    const { execFile } = require('child_process')
    execFile('/usr/bin/osascript', ['-e', script], { timeout: 20000 }, (err, out, stderr) => {
      if (err) {
        const msg = (stderr || err.message || '').trim()
        if (msg.includes('-1743') || msg.includes('not allowed')) {
          return reject(new Error('Mail.app automation not authorized. Grant access in System Settings > Privacy & Security > Automation.'))
        }
        return reject(new Error(`osascript: ${msg.slice(0, 300)}`))
      }
      resolve(out)
    })
  })

  const byName = new Map()
  for (const line of String(stdout).split('\n')) {
    const [name, address] = line.split('\t')
    if (!name || !address) continue
    const key = name.trim()
    if (!byName.has(key)) byName.set(key, { name: key, addresses: [] })
    byName.get(key).addresses.push(address.trim())
  }

  return [...byName.values()]
}

/**
 * GET /api/mail/accounts
 * Which addresses can this machine actually send Apple Mail from?
 * Returns: { ok, accounts: [{name, addresses}], addresses: [flat list] }
 */
app.get('/api/mail/accounts', async (req, res) => {
  if (process.platform !== 'darwin') {
    return res.status(503).json({ error: 'Apple Mail is only available on macOS' })
  }

  try {
    const accounts = await listMailAccounts()
    res.json({ ok: true, accounts, addresses: accounts.flatMap((a) => a.addresses) })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

/**
 * POST /api/mail/send
 * Send an email via Apple Mail.app using AppleScript.
 * Body: { to_email: string|string[], to_name?, cc_email?: string|string[], bcc_email?: string|string[],
 *         from_email?, subject, body_text, attachments?, draft?,
 *         in_reply_to?, reply_account?, reply_mailbox? }   (reply fields come from GET /api/mail/message)
 * The message and its script are built by lib/mail-compose.js — shared with daemon/index.js (#191605).
 */
app.post('/api/mail/send', async (req, res) => {
  if (process.platform !== 'darwin') {
    return res.status(503).json({ error: 'Apple Mail is only available on macOS' })
  }

  const parsed = mailCompose.parseSendRequest(req.body)
  if (parsed.error) return res.status(400).json({ error: parsed.error })
  const m = parsed.message

  if (!(await ensureMailRunning())) {
    return res.status(503).json({ error: 'Mail.app could not be launched or is not scriptable. Open Mail and retry.' })
  }

  // Resolve the sending account BEFORE composing anything: an address matching no Mail.app
  // account is a 422 naming the ones that work, never a silent send from the DEFAULT account
  // (a message signed by one identity and delivered from another is what spoofing looks like).
  let senderAddress = null
  if (m.from) {
    let accounts
    try {
      accounts = await listMailAccounts()
    } catch (err) {
      return res.status(500).json({ error: `Could not read Mail.app accounts: ${err.message}` })
    }

    const wanted = m.from.trim().toLowerCase()
    const known = accounts.flatMap((a) => a.addresses)
    const match = known.find((a) => a.toLowerCase() === wanted)

    if (!match) {
      return res.status(422).json({
        error: `Mail.app has no account for "${m.from}", so this message would be sent from the default account instead — refusing.`,
        requested_from: m.from,
        available_addresses: known,
      })
    }
    // Use the address as Mail.app spells it, not as the caller typed it.
    senderAddress = match
  }

  const script = mailCompose.buildSendScript(m, senderAddress)

  try {
    await new Promise((resolve, reject) => {
      const { execFile } = require('child_process')
      execFile('/usr/bin/osascript', ['-e', script], { timeout: m.reply ? 90000 : 20000 }, (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr || err.message))
        } else {
          resolve(stdout)
        }
      })
    })

    const action = m.draft ? 'Drafted' : 'Sent'
    console.log(`[apple-mail] ${action} to ${m.to.join(', ')}${m.reply ? ' (reply)' : ''}: ${m.subject}`)
    res.json({ ok: true, provider: 'apple-mail', mode: m.draft ? 'draft' : 'sent', to_email: m.to.join(', '), subject: m.subject, ...mailCompose.describeSent(m) })
  } catch (err) {
    console.error(`[apple-mail] Send failed: ${err.message}`)
    const notFound = /\(1404\)|not found in/.test(err.message)
    res.status(notFound ? 404 : 500).json({ error: `Apple Mail send failed: ${err.message}` })
  }
})

/** GET /api/mail/capabilities — what /api/mail/send understands (see lib/mail-compose.js). */
app.get('/api/mail/capabilities', (req, res) => {
  res.json(mailCompose.CAPABILITIES)
})

/**
 * GET /api/mail/message?id=<id>
 *
 * ONE route for both kinds of id. It used to be TWO routes on the same path, and Express answers
 * with the first: the Mail.app lookup below shadowed the .emlx reader added under it (#189480),
 * so `iris mail read 387748` sent a row id to an AppleScript that only knows RFC Message-IDs. It
 * scanned 90 days of mail, matched nothing and failed at 120 s, every time (2026-11-11).
 *
 * - A Mail index row id (the `id` /api/mail/search returns): envelope from the index, body from
 *   its .emlx — milliseconds.
 * - An RFC Message-ID (what a reply / reply-all is computed from): Mail.app's own lookup.
 */
app.get('/api/mail/message', async (req, res) => {
  if (process.platform !== 'darwin') {
    return res.status(503).json({ error: `Apple Mail is macOS-only — this machine is ${process.platform}`, reason_code: 'not_macos' })
  }
  const mailMessage = require('./drivers/apple-mail-message')
  try {
    const out = mailMessage.isRowId(req.query.id)
      ? await mailMessage.readMessage(String(req.query.id).trim(), req.query.max_body)
      : await mailCompose.lookupMessage(require('child_process').execFile, req.query)
    res.status(out.status).json(out.body)
  } catch (err) {
    const bad = /message id must be/i.test(err.message)
    if (!bad) logDriverError('mail/message', err, { store: 'Mail' })
    res.status(bad ? 400 : 503).json({ error: err.message })
  }
})

/**
 * POST /api/mail/reply
 * Body: { message_id, body_text, reply_all?, draft?, from_email? }
 *
 * A reply IN THE THREAD (#189480). /api/mail/send always made a new message, so a reply sent
 * through IRIS reached the recruiter as a separate email. This builds it with Mail's own
 * `reply` command from the original message, which is what sets In-Reply-To / References.
 */
app.post('/api/mail/reply', async (req, res) => {
  if (process.platform !== 'darwin') {
    return res.status(503).json({ error: `Apple Mail is macOS-only — this machine is ${process.platform}`, reason_code: 'not_macos' })
  }
  const { message_id, body_text, reply_all, draft, from_email } = req.body || {}
  if (!message_id || !body_text) {
    return res.status(400).json({ error: 'message_id and body_text are required' })
  }

  const { parseMailboxUrl, buildReplyScript } = require('./lib/mail-reply')
  let env
  let script
  try {
    env = await require('./drivers/apple-mail-store').messageById(message_id)
    if (!env) return res.status(404).json({ error: `No message with id ${message_id} in the Mail index` })
    const { accountId, mailboxPath } = parseMailboxUrl(env.mailbox)

    // Same rule as /api/mail/send: an address Mail.app does not have is refused, never quietly
    // replaced by the default account.
    let fromAddress
    if (from_email) {
      const known = (await listMailAccounts()).flatMap((a) => a.addresses)
      fromAddress = known.find((a) => a.toLowerCase() === String(from_email).trim().toLowerCase())
      if (!fromAddress) {
        return res.status(422).json({ error: `Mail.app has no account for "${from_email}" — refusing.`, available_addresses: known })
      }
    }

    script = buildReplyScript({
      accountId, mailboxPath, messageId: env.id, body: body_text,
      replyAll: reply_all === true || reply_all === 'true',
      draft: draft === true || draft === 'true',
      fromAddress,
    })
  } catch (err) {
    return res.status(/message id must be|cannot reply/i.test(err.message) ? 400 : 503).json({ error: err.message })
  }

  if (!(await ensureMailRunning())) {
    return res.status(503).json({ error: 'Mail.app could not be launched or is not scriptable. Open Mail and retry.' })
  }

  const isDraft = draft === true || draft === 'true'
  try {
    await new Promise((resolve, reject) => {
      require('child_process').execFile('/usr/bin/osascript', ['-e', script], { timeout: 30000 }, (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim()))
        else resolve(stdout)
      })
    })
    console.log(`[apple-mail] ${isDraft ? 'Drafted reply' : 'Replied'} to ${env.sender}: ${env.subject}`)
    res.json({
      ok: true, provider: 'apple-mail', mode: isDraft ? 'draft' : 'sent', threaded: true,
      in_reply_to: env.id, to_email: env.sender, subject: env.subject,
    })
  } catch (err) {
    const msg = err.message.includes('-1743') ? 'Mail.app automation not authorized. Grant access in System Settings > Privacy & Security > Automation.' : err.message
    console.error(`[apple-mail] Reply failed: ${msg}`)
    res.status(500).json({ error: `Apple Mail reply failed: ${msg}` })
  }
})

/**
 * GET /api/imessage/search
 * Read recent iMessages directly from ~/Library/Messages/chat.db (read-only).
 * Query: ?handle=<email_or_phone>&days=14&limit=100
 * Returns: { messages: [{ ts, from_me, sender, text }], count }
 *
 * Requires Full Disk Access for the bridge process. Does NOT require the
 * iMessage channel/driver to be running — queries chat.db directly.
 */
app.get('/api/imessage/search', async (req, res) => {
  if (process.platform !== 'darwin') {
    return res.status(503).json({ error: 'iMessage search is only available on macOS' })
  }

  const handle = (req.query.handle || '').toString().trim()
  const days = Math.max(1, Math.min(365, parseInt(req.query.days || '30', 10)))
  const limit = Math.max(1, Math.min(500, parseInt(req.query.limit || '25', 10)))

  if (!handle) {
    return res.status(400).json({ error: 'handle query param is required (email or phone)' })
  }

  // Reads chat.db directly, matching /api/imessage/conversations.
  //
  // The previous implementation took 14.6s for three messages — caught by
  // test/all-providers.test.js, which asserts every declared function is interactive
  // (<10s), not merely that it eventually answers. That budget is the whole point: the
  // calendar provider "worked" for months in the sense that it never crashed.
  try {
    const store = require('./drivers/imessage-store')
    const messages = await store.searchMessages({ handle, days, limit })
    res.json({
      messages: messages.map((m) => ({
        text: m.text,
        sent_at: m.sent_at ? m.sent_at.toISOString() : null,
        from_me: m.from_me,
        handle: m.handle,
      })),
      count: messages.length,
      handle,
      days,
      source: 'chat-db',
    })
  } catch (err) {
    logDriverError('imessage/search', err, { store: 'Messages' })
    res.status(503).json({ error: err.message })
  }
})

/**
 * GET /api/whatsapp/search
 * Search WhatsApp Web conversations by phone number using a persistent
 * Playwright session at ~/.iris/whatsapp-sessions/{account}/.
 * Query: ?handle=<phone>&days=30&limit=50&account=default
 * Returns: { messages: [{ ts, from_me, sender, text }], count, handle, days }
 *
 * Pre-req: authenticate once with:
 *   WA_ACCOUNT=default npx playwright test som/save-whatsapp-session.spec.ts --headed
 */
app.get('/api/whatsapp/search', async (req, res) => {
  const handle = (req.query.handle || '').toString().trim()
  const days = Math.max(1, Math.min(365, parseInt(req.query.days || '30', 10)))
  const limit = Math.max(1, Math.min(200, parseInt(req.query.limit || '50', 10)))
  const account = (req.query.account || 'default').toString().trim()

  if (!handle) {
    return res.status(400).json({ error: 'handle query param is required (phone number)' })
  }

  const sessionDir = path.join(process.env.HOME, '.iris', 'whatsapp-sessions', account)
  if (!fs.existsSync(sessionDir)) {
    return res.status(404).json({
      error: `WhatsApp session "${account}" not found. Authenticate first: WA_ACCOUNT=${account} npx playwright test som/save-whatsapp-session.spec.ts --headed`,
      messages: [], count: 0,
    })
  }

  let context = null
  try {
    const { chromium } = require('playwright')
    const digits = handle.replace(/\D/g, '')

    // Launch with persistent session (headless, reuses WhatsApp auth)
    context = await chromium.launchPersistentContext(sessionDir, {
      headless: false,
      args: ['--disable-blink-features=AutomationControlled'],
      timeout: 15000,
    })

    const page = context.pages()[0] || await context.newPage()
    await page.goto('https://web.whatsapp.com/', { waitUntil: 'domcontentloaded', timeout: 15000 })

    // Wait for either chat list (authenticated) or QR code (expired)
    const loaded = await Promise.race([
      page.waitForSelector('[aria-label="Chat list"], [data-testid="chat-list"]', { timeout: 15000 }).then(() => 'authenticated'),
      page.waitForSelector('canvas[aria-label="Scan this QR code"], [data-testid="qrcode"]', { timeout: 15000 }).then(() => 'expired'),
    ]).catch(() => 'timeout')

    console.log(`[whatsapp/search] Session state: ${loaded}`)
    if (loaded !== 'authenticated') {
      await context.close()
      return res.json({
        messages: [], count: 0, handle, days,
        error: `WhatsApp session expired. Re-authenticate: WA_ACCOUNT=${account} npx playwright test som/save-whatsapp-session.spec.ts --headed`,
      })
    }

    // Find and click the matching conversation in the sidebar
    const searchQuery = digits.length >= 10 ? digits.slice(-10) : handle
    console.log(`[whatsapp/search] Looking for: "${searchQuery}"`)

    // Scan sidebar titles to find matching chat index
    const matchIndex = await page.evaluate((query) => {
      const lowerQuery = query.toLowerCase()
      const titles = document.querySelectorAll('span[title]')
      for (let i = 0; i < titles.length; i++) {
        const title = (titles[i].getAttribute('title') || '').toLowerCase()
        if (title.includes(lowerQuery) || lowerQuery.includes(title)) {
          return { idx: i, title: titles[i].getAttribute('title'), total: titles.length }
        }
      }
      if (/^\d+$/.test(query)) {
        for (let i = 0; i < titles.length; i++) {
          const titleDigits = (titles[i].getAttribute('title') || '').replace(/\D/g, '')
          if (titleDigits.includes(query) || query.includes(titleDigits.slice(-10))) {
            return { idx: i, title: titles[i].getAttribute('title'), total: titles.length }
          }
        }
      }
      return { idx: -1, total: titles.length }
    }, searchQuery)

    console.log(`[whatsapp/search] Match:`, JSON.stringify(matchIndex))

    if (matchIndex.idx < 0) {
      await context.close()
      return res.json({
        messages: [], count: 0, handle, days,
        note: `No conversation matching "${searchQuery}" found (scanned ${matchIndex.total} chats)`,
      })
    }

    // Use Playwright's native click on the nth span[title] element
    await page.locator('span[title]').nth(matchIndex.idx).click()
    console.log(`[whatsapp/search] Clicked chat: "${matchIndex.title}"`)
    // Wait for conversation messages to load
    await page.waitForSelector(
      '[data-testid="conversation-panel-messages"], #main .copyable-text, .message-in, .message-out',
      { timeout: 8000 }
    ).catch(() => console.log('[whatsapp/search] Conversation panel selector timeout — trying anyway'))
    await page.waitForTimeout(2000)

    // Extract messages from the conversation
    // Use multiple selector strategies since WhatsApp Web DOM changes frequently
    const messages = await page.evaluate((msgLimit) => {
      const msgs = []

      // Strategy 1: role="row" message containers (current WhatsApp Web 2024+)
      let bubbles = document.querySelectorAll('div[role="row"] div.message-in, div[role="row"] div.message-out')
      // Strategy 2: data-testid pattern
      if (bubbles.length === 0) bubbles = document.querySelectorAll('[data-testid^="conv-msg-"]')
      // Strategy 3: class-based
      if (bubbles.length === 0) bubbles = document.querySelectorAll('.message-in, .message-out')
      // Strategy 4: broadest — any copyable-text inside the conversation panel
      if (bubbles.length === 0) {
        const panel = document.querySelector('[data-testid="conversation-panel-messages"]') || document.querySelector('#main')
        if (panel) bubbles = panel.querySelectorAll('.copyable-text')
      }

      const items = Array.from(bubbles).slice(-msgLimit)

      for (const bubble of items) {
        const msgRow = bubble.closest('.message-in, .message-out, [data-testid^="conv-msg-"]') || bubble
        const isOut = msgRow.classList.contains('message-out') ||
          msgRow.closest('.message-out') !== null ||
          (msgRow.getAttribute('data-testid') || '').includes('true')

        // Text extraction: multiple fallbacks
        const textEl = msgRow.querySelector('span.selectable-text span')
          || msgRow.querySelector('.selectable-text')
          || msgRow.querySelector('span[dir="ltr"]')
          || msgRow.querySelector('.copyable-text span')
        const text = textEl?.textContent?.trim() || ''
        if (!text) continue

        // Timestamp from data-pre-plain-text
        const meta = msgRow.querySelector('[data-pre-plain-text]')
        const ts = meta?.getAttribute('data-pre-plain-text')?.match(/\[(.+?)\]/)?.[1] || ''

        msgs.push({
          ts: ts || new Date().toISOString(),
          from_me: isOut,
          sender: isOut ? 'me' : 'them',
          text,
        })
      }
      return { msgs, debug: { bubblesFound: items.length, strategies: bubbles.length } }
    }, limit)

    console.log(`[whatsapp/search] Extracted ${messages.msgs?.length || 0} messages (bubbles: ${messages.debug?.bubblesFound}, strategies: ${messages.debug?.strategies})`)

    await context.close()
    context = null

    const finalMessages = messages.msgs || []
    res.json({ messages: finalMessages, count: finalMessages.length, handle, days })
  } catch (err) {
    if (context) { try { await context.close() } catch {} }
    console.error(`[whatsapp/search] Failed: ${err.message}`)
    res.status(500).json({ error: err.message, messages: [], count: 0 })
  }
})

/**
 * GET /api/mail/search
 * Search Apple Mail.app inbox by sender (substring match) within N days.
 * Query: ?from=<email_or_name>&days=14&limit=20&include_body=1
 * Returns: { messages: [{ date, sender, subject, body }], count }
 *
 * Uses AppleScript via osascript. Requires Mail.app to be running and
 * accessible to automation (System Settings > Privacy > Automation).
 */
/* ─────────────────────────────────────────────────────────────────────────────
 * Obsidian vault — local markdown, read-only.
 *
 * Obsidian is local-first: no cloud API, no OAuth, so it can never be a Composio
 * integration. It CAN be a bridge driver, because a vault is just files on disk —
 * the same shape as the iMessage and Apple Mail drivers.
 *
 * Read-only on purpose. A vault is someone's thinking; we index it, we do not edit it.
 * ──────────────────────────────────────────────────────────────────────────── */

/** GET /api/obsidian/vaults — discover vaults. Query: ?roots=/a,/b */
app.get('/api/obsidian/vaults', (req, res) => {
  try {
    const roots = req.query.roots ? String(req.query.roots).split(',').map((r) => r.trim()).filter(Boolean) : null
    const vaults = obsidian.discoverVaults(roots).map((p) => ({ path: p, name: require('path').basename(p) }))
    res.json({ vaults, count: vaults.length })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** GET /api/obsidian/notes — list notes. Query: ?vault=<path>&folder=&limit= */
app.get('/api/obsidian/notes', (req, res) => {
  const vault = (req.query.vault || '').toString()
  if (!vault) return res.status(400).json({ error: 'vault query param is required' })
  if (!obsidian.isVault(vault)) return res.status(404).json({ error: `Not an Obsidian vault: ${vault}` })

  try {
    const notes = obsidian.listNotes(vault, {
      limit: Math.max(1, Math.min(5000, parseInt(req.query.limit || '1000', 10))),
      folder: req.query.folder ? String(req.query.folder) : null,
    })
    res.json({ vault, notes, count: notes.length })
  } catch (e) {
    // A rejected folder is a CALLER error (400), not a server fault (500) — same status
    // /api/obsidian/note already returns for the identical guard. A 500 tells a client to
    // retry; retrying a traversal attempt forever is exactly wrong.
    const bad = /escapes the vault/i.test(e.message)
    res.status(bad ? 400 : 500).json({ error: e.message })
  }
})

/** GET /api/obsidian/note — one note, parsed. Query: ?vault=<path>&path=<rel> */
app.get('/api/obsidian/note', (req, res) => {
  const vault = (req.query.vault || '').toString()
  const rel = (req.query.path || '').toString()
  if (!vault || !rel) return res.status(400).json({ error: 'vault and path query params are required' })
  if (!obsidian.isVault(vault)) return res.status(404).json({ error: `Not an Obsidian vault: ${vault}` })

  try {
    res.json(obsidian.readNote(vault, rel))
  } catch (e) {
    // Path-escape attempts and missing files both land here; neither should 500.
    res.status(400).json({ error: e.message })
  }
})

/** GET /api/obsidian/search — substring search. Query: ?vault=&q=&limit=&body=1 */
app.get('/api/obsidian/search', (req, res) => {
  const vault = (req.query.vault || '').toString()
  const q = (req.query.q || '').toString()
  if (!vault || !q) return res.status(400).json({ error: 'vault and q query params are required' })
  if (!obsidian.isVault(vault)) return res.status(404).json({ error: `Not an Obsidian vault: ${vault}` })

  try {
    const results = obsidian.searchNotes(vault, q, {
      limit: Math.max(1, Math.min(200, parseInt(req.query.limit || '50', 10))),
      includeBody: req.query.body === '1' || req.query.body === 'true',
    })
    res.json({ vault, query: q, results, count: results.length })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

app.get('/api/mail/search', async (req, res) => {
  // Reads Mail's own Envelope Index instead of `messages of inbox whose sender contains X`.
  //
  // That whose-clause is the same pathology that made Calendar unusable: MEASURED at 31s
  // here, hitting the execFile timeout and returning a truncated dump of the AppleScript
  // rather than mail. The index answers the same question ~268x faster.
  //
  // SCOPE, stated plainly: the index holds ENVELOPES — sender, subject, dates, mailbox. It
  // does NOT hold bodies (those are .emlx files on disk), so include_body is no longer
  // honoured here rather than being silently half-implemented.
  const from = (req.query.from || '').toString().trim()
  const subject = (req.query.subject || '').toString().trim()
  const days = Math.max(1, Math.min(365, parseInt(req.query.days || '14', 10)))
  const limit = Math.max(1, Math.min(200, parseInt(req.query.limit || '20', 10)))

  if (!from && !subject) {
    return res.status(400).json({ error: 'from (or subject) query param is required' })
  }

  // Said BEFORE touching the index. Without it a Linux box answered "Mail Envelope Index not
  // found — is Mail.app configured on this Mac?" — wrong (not a Mac), and it read as a setup
  // problem to fix here rather than "ask the Hive node that has Mail" (#189480).
  if (process.platform !== 'darwin') {
    return res.status(503).json({ error: `Apple Mail is macOS-only — this machine is ${process.platform}`, reason_code: 'not_macos' })
  }

  try {
    const store = require('./drivers/apple-mail-store')
    const emails = await store.searchEmails({ from, subject, days, limit })
    res.json({
      emails: emails.map((e) => ({
        // Mail's message id — what /api/mail/message and /api/mail/reply take (#189480).
        id: e.id,
        subject: e.subject,
        sender: e.sender,
        sender_name: e.sender_name,
        date_sent: e.sent_at ? e.sent_at.toISOString() : null,
        mailbox: e.mailbox,
      })),
      count: emails.length,
      days,
      source: 'envelope-index',
      ...(req.query.include_body ? { body_note: 'bodies are not in the envelope index; use the message id against .emlx' } : {}),
    })
  } catch (err) {
    logDriverError('mail/search', err, { store: 'Mail' })
    res.status(503).json({ error: err.message })
  }
})

/**
 * GET /api/calendar/events
 * List upcoming events from macOS Calendar.app using AppleScript.
 * Query: ?days=7&calendar=<name>&limit=20
 * Returns: { events: [{ title, start_date, end_date, location, notes, calendar, all_day }], count }
 */
app.get('/api/calendar/events', async (req, res) => {
  if (process.platform !== 'darwin') {
    return res.status(503).json({ error: 'Calendar is only available on macOS' })
  }

  const days = Math.max(1, Math.min(90, parseInt(req.query.days || '7', 10)))
  const limit = Math.max(1, Math.min(200, parseInt(req.query.limit || '20', 10)))
  const calendarFilter = (req.query.calendar || '').toString().trim().toLowerCase()

  // Reads Calendar.sqlitedb directly instead of driving Calendar.app over AppleScript.
  //
  // The AppleScript version used `every event of cal whose start date >= X`, which is
  // O(all events ever) PER CALENDAR. Measured on a 28-calendar machine: 72 SECONDS for one
  // calendar, ~4m37s for all of them, against a 30s execFile timeout — so this endpoint
  // had never returned a single event through any surface (#178745). It also no longer
  // needs Calendar.app to be running, and no longer leaves osascript orphans behind when
  // the caller gives up.
  //
  // EventKit via JXA was measured too and REJECTED: fast, but TCC is scoped to the calling
  // process, so from the daemon it saw 1 of 28 calendars and returned ZERO events while
  // reporting fullAccess. Silent and partial is the worst failure mode available here.
  // Full A/B in test/apple-calendar.matrix.js.
  try {
    const cal = require('./drivers/apple-calendar-sqlite')
    // Over-fetch when filtering so the filter does not eat the limit.
    const events = await cal.getEvents({ days, limit: calendarFilter ? Math.min(500, limit * 10) : limit })

    const filtered = calendarFilter
      ? events.filter((e) => String(e.calendar).toLowerCase().includes(calendarFilter))
      : events

    res.json({
      events: filtered.slice(0, limit).map((e) => ({
        title: e.title,
        start_date: e.start.toISOString(),
        end_date: e.end.toISOString(),
        all_day: e.allDay,
        location: '',
        notes: e.notes,
        calendar: e.calendar,
      })),
      count: Math.min(filtered.length, limit),
      days,
      source: 'calendar-store',
    })
  } catch (err) {
    // A NAMED reason, never an empty list. "You have no meetings" and "I cannot read your
    // calendar" must never look the same to the caller.
    logDriverError('calendar/events', err, { store: 'the Calendar store' })
    res.status(503).json({ error: err.message })
  }
})

/**
 * POST /api/calendar/create
 * Create a new event in macOS Calendar.app using AppleScript.
 * Body: { title, start_date (ISO), end_date (ISO), location, notes, calendar (default "Meetings"), draft (boolean) }
 * Returns: { ok: true, title, calendar, start_date }
 */
app.post('/api/calendar/create', async (req, res) => {
  if (process.platform !== 'darwin') {
    return res.status(503).json({ error: 'Calendar.app is only available on macOS' })
  }

  const { title, start_date, end_date, location, notes, calendar, draft } = req.body
  const calName = calendar || 'Meetings'

  if (!title || !start_date) {
    return res.status(400).json({ error: 'title and start_date are required' })
  }

  if (!(await ensureAppRunning('Calendar'))) {
    return res.status(503).json({ error: 'Calendar.app could not be launched or is not scriptable. Open Calendar and retry.' })
  }

  const escapeForAppleScript = (s) => (s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')

  // Convert ISO date to AppleScript-friendly format
  // AppleScript parses dates like: date "Monday, April 14, 2026 at 4:30:00 PM"
  const formatDateForAppleScript = (isoStr) => {
    const d = new Date(isoStr)
    // Use toLocaleString to get the full date string macOS understands
    return d.toLocaleString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    })
  }

  const startFormatted = formatDateForAppleScript(start_date)
  // Default end_date to 1 hour after start if not provided
  const endIso = end_date || new Date(new Date(start_date).getTime() + 60 * 60 * 1000).toISOString()
  const endFormatted = formatDateForAppleScript(endIso)

  const locationLine = location
    ? `set location of newEvent to "${escapeForAppleScript(location)}"`
    : ''
  const notesLine = notes
    ? `set description of newEvent to "${escapeForAppleScript(notes)}"`
    : ''

  const isDraft = draft === true || draft === 'true'
  const activateLine = isDraft ? `\n  activate` : ''

  const script = `
tell application "Calendar"
  set targetCal to null
  repeat with cal in calendars
    if name of cal is "${escapeForAppleScript(calName)}" then
      set targetCal to cal
      exit repeat
    end if
  end repeat
  if targetCal is null then
    error "Calendar \\"${escapeForAppleScript(calName)}\\" not found"
  end if
  set newEvent to make new event at end of events of targetCal with properties {summary:"${escapeForAppleScript(title)}", start date:date "${startFormatted}", end date:date "${endFormatted}"}
  ${locationLine}
  ${notesLine}${activateLine}
end tell
`.trim()

  try {
    await new Promise((resolve, reject) => {
      const { execFile } = require('child_process')
      execFile('/usr/bin/osascript', ['-e', script], { timeout: 20000 }, (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || err.message || '').trim()
          if (msg.includes('-1743') || msg.includes('not allowed')) {
            return reject(new Error(
              'Calendar.app automation not authorized. Grant access in System Settings > Privacy > Automation.'
            ))
          }
          return reject(new Error(`osascript: ${msg.slice(0, 300)}`))
        }
        resolve(stdout)
      })
    })

    console.log(`[calendar] Created event "${title}" in ${calName} at ${start_date}`)
    res.json({ ok: true, title, calendar: calName, start_date })
  } catch (err) {
    console.error(`[calendar/create] Failed: ${err.message}`)
    res.status(500).json({ error: `Calendar event creation failed: ${err.message}` })
  }
})

// BlueBubbles webhook receiver — BB POSTs here when a message arrives
app.post('/webhook/bluebubbles', (req, res) => {
  if (iMessageChannel && iMessageChannel.driver && iMessageChannel.driver.handleWebhook) {
    iMessageChannel.driver.handleWebhook(req.body)
  } else {
    console.warn('[bluebubbles] Webhook received but iMessage channel not running')
  }
  res.sendStatus(200)
})

// ─── Claude Code Endpoints ───────────────────────────────────────

app.post('/api/sessions/claude-code', async (req, res) => {
  const { session_id, project_path, initial_prompt, model } = req.body
  const sid = session_id || randomUUID()
  const cwd = project_path || process.env.HOME

  try {
    const args = [
      '-p', initial_prompt || 'Start a new coding session. Introduce yourself briefly.',
      '--session-id', sid,
      '--output-format', 'json'
    ]
    if (model) args.push('--model', model)

    console.log(`[claude-code] Creating session ${sid} in ${cwd}`)
    const raw = await runCLI(claudeBin(), args, { timeoutMs: 90000, cwd })
    const data = tryJSON(raw)

    const result = {
      session_id: data?.session_id || sid,
      status: 'active',
      response: data?.result || raw,
      model: data?.model || model || null,
      tokens_used: (data?.usage?.input_tokens || 0) + (data?.usage?.output_tokens || 0),
      cost_usd: data?.total_cost_usd || 0
    }

    console.log(`[claude-code] Session ${sid} created OK (${data?.duration_ms || '?'}ms)`)
    res.json(result)
  } catch (err) {
    console.error(`[claude-code] Create failed: ${err.message}`)
    res.status(500).json({ session_id: sid, status: 'error', error: err.message })
  }
})

// Answer the question a session is WAITING on — not a new message (epic #188549 S4).
// `/message` above runs `claude -p --resume`, a second process the on-screen prompt never hears.
// This reaches the prompt itself: via the answer hook when it is holding, or a keystroke into the
// session's tmux pane when the question is on screen. Refuses, with the reason, otherwise.
app.post('/api/sessions/claude-code/:id/answer', (req, res) => {
  const { deliverAnswer } = require('./lib/session-answer')
  const { execFileSync } = require('child_process')
  const out = deliverAnswer({
    fs,
    home: process.env.HOME,
    now: () => Date.now(),
    kill: (pid, sig) => process.kill(pid, sig),
    tmux: (args) => execFileSync('tmux', args, { encoding: 'utf8', timeout: 5000 })
  }, req.params.id, (req.body || {}).answers)
  console.log(`[claude-code] answer ${req.params.id.slice(-8)} -> ${out.status} ${out.body.delivered || out.body.error}`)
  res.status(out.status).json(out.body)
})

// A message to a Claude Code session (epic #192964, W4 R2). RUNNING here inside tmux → typed into
// its pane, so it lands in the same session the person is looking at (lib/session-message.js).
// Running but not in tmux → refused with the reason. Only a session NOT running here is resumed
// with `claude -p --resume`: with no live process there is nothing to fork away from.
app.post('/api/sessions/claude-code/:id/message', async (req, res) => {
  const { message, from } = req.body || {}
  const sid = req.params.id

  try {
    const { deliverMessage } = require('./lib/session-message')
    const { execFileSync } = require('child_process')
    const out = await deliverMessage({
      fs,
      home: process.env.HOME,
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      kill: (pid, sig) => process.kill(pid, sig),
      ps: () => execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { encoding: 'utf8', timeout: 5000 }),
      tmux: (args) => execFileSync('tmux', args, { encoding: 'utf8', timeout: 5000 })
    }, sid, { message, from })
    if (!out.resume) {
      console.log(`[claude-code] Message to ${sid.slice(-8)} -> ${out.status} ${out.body.delivered ? `pane ${out.body.pane} seen=${out.body.seen}` : out.body.error}`)
      return res.status(out.status).json(out.body)
    }

    const text = from ? `[via iris \u00b7 ${String(from).slice(0, 64)}] ${message}` : message
    const args = ['-p', text, '--resume', sid, '--output-format', 'json']

    console.log(`[claude-code] Message to session ${sid} (not running here — resuming it)`)
    const raw = await runCLI(claudeBin(), args, { timeoutMs: 180000 })
    const data = tryJSON(raw)

    res.json({
      delivered: 'resume',
      response: data?.result || raw,
      model: data?.model || null,
      tokens_used: (data?.usage?.input_tokens || 0) + (data?.usage?.output_tokens || 0),
      cost_usd: data?.total_cost_usd || 0
    })
  } catch (err) {
    console.error(`[claude-code] Message failed: ${err.message}`)
    res.status(500).json({ error: err.message })
  }
})

// ─── Session History (reads JSONL from disk) ────────────────────

// ── One session's transcript, over bridge_call (epic #185632) ────────────────────────────────
//
// A phone asks "what is happening in this session"; the platform reaches this through the node
// rail, NOT the CLI. `run_iris_command` shells out through tmux and measured 2026-09-17 the same
// command returned exit 1 with no output twice and exit 0 twice on one machine. Here there is no
// shell, no PATH and no tmux — bridge_call runs in this process.
//
// Provider optional: bridge_call sends query strings, and the caller may only know the id. Each
// provider's own history route is reused (it already parses transcripts); the first that has the
// session answers. 404 from all of them is "not on this machine", which is a real answer.
/** In-process: no socket, no auth header, no timeout, no JSON round trip. */
async function readClaudeCodeHistoryBody (asked) {
  const out = claudeCodeHistory({ sessionId: asked.id, limit: asked.limit, since: asked.since })
  return out.status === 200 ? out.body : { error: (out.body && out.body.error) || 'unavailable' }
}

/** Providers still served by their own route. */
async function fetchProviderHistory (provider, asked, headers) {
  const since = asked.since === undefined ? '' : `&since=${asked.since}`
  const url = `http://127.0.0.1:${PORT}/api/sessions/${provider}/${encodeURIComponent(asked.id)}/history?limit=${asked.limit}${since}`
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(20000) })
  if (r.status === 404) return null
  return r.json().catch(() => null)
}

app.get('/api/sessions/history', async (req, res) => {
  const { normalizeHistoryRequest, tailMessages, omittedFrom } = require('./lib/session-history-request')
  const asked = normalizeHistoryRequest(req.query)
  if (asked.error) return res.status(400).json({ error: asked.error })

  const token = (() => { try { return require('./lib/bridge-auth').getToken() } catch { return null } })()
  const headers = { Accept: 'application/json' }
  if (token) headers['x-bridge-key'] = token

  const tried = []
  for (const provider of asked.providers) {
    try {
      // claude-code reads IN PROCESS. This used to be an HTTP call from the daemon to itself —
      // auth header, 20s timeout, a 404 path and a full JSON round trip of the payload — to reach
      // a function in the same file. The rest still go over the loopback until they are refactored
      // the same way.
      const body = provider === 'claude-code'
        ? await readClaudeCodeHistoryBody(asked)
        : await fetchProviderHistory(provider, asked, headers)
      if (!body || body.error) { tried.push(provider); continue }

      // An incremental read is already exactly the appended messages — paging it would drop the
      // oldest of them and leave a hole the client cannot detect.
      if (body.incremental) {
        return res.json({ ...body, provider, session_id: asked.id })
      }

      const { messages, omitted } = tailMessages(body.messages, asked.limit)
      return res.json({
        ...body,
        provider,
        session_id: asked.id,
        messages,
        // Against the whole session — "140 earlier messages not shown" was counted against an
        // already-truncated page while ~1030 were actually unseen.
        messages_omitted: omittedFrom(body.messages_total, omitted, messages.length),
        messages_total: body.messages_total,
        messages_returned: messages.length,
      })
    } catch (err) {
      tried.push(provider)
      console.log(`[sessions] history ${provider}/${asked.id} failed: ${err.message}`)
    }
  }

  return res.status(404).json({ error: `Session ${asked.id} was not found on this machine`, providers_tried: tried })
})

/**
 * One session's transcript, read from the END of the file.
 *
 * `since` is a byte cursor from a previous read. With one, only the appended bytes are read and no
 * summary is recomputed — that is the whole point: the steady state is a `stat` that returns
 * nothing. Without one this is a first open: a bounded tail read for the page, plus one full scan
 * for the totals the panel shows.
 *
 * MEASURED before the cursor existed: 40.7MB read and 1,876 message objects built in order to
 * return 60, on every poll of every viewer — 1.09s of CPU each time.
 */
function claudeCodeHistory ({ sessionId, limit, since }) {
  const { readTail, readSince } = require('./lib/session-tail')
  const claudeDir = path.join(process.env.HOME, '.claude', 'projects')

  let filePath = null
  try {
    for (const dir of fs.readdirSync(claudeDir)) {
      const candidate = path.join(claudeDir, dir, `${sessionId}.jsonl`)
      if (fs.existsSync(candidate)) { filePath = candidate; break }
    }
  } catch {
    return { status: 404, body: { error: 'Session not found' } }
  }
  if (!filePath) return { status: 404, body: { error: `Session ${sessionId} not found` } }

  try {
    const stat = fs.statSync(filePath)
    const want = Math.max(1, Math.min(parseInt(limit, 10) || 60, 200))

    if (Number.isFinite(since)) {
      const out = readSince(fs, filePath, stat.size, since, { max: want })
      return {
        status: 200,
        body: {
          session_id: sessionId,
          // Both of these mean the same thing to the reader: stop appending, refetch the page.
          incremental: !out.reset && out.truncated !== true,
          reset: out.reset === true,
          truncated: out.truncated === true,
          offset: out.offset,
          touched_at: stat.mtime.toISOString(),
          messages: out.messages,
          messages_returned: out.messages.length,
          bytes_read: out.bytesRead
        }
      }
    }

    const page = readTail(fs, filePath, stat.size, want)
    const totals = scanSessionTotals(filePath)
    return {
      status: 200,
      body: {
        session_id: sessionId,
        project_path: totals.cwd,
        git_branch: totals.gitBranch,
        created_at: stat.birthtime.toISOString(),
        // When it last SPOKE — see lib/session-times.js and the list route.
        updated_at: totals.lastMessageAt,
        touched_at: stat.mtime.toISOString(),
        total_cost_usd: totals.totalCostUsd,
        incremental: false,
        offset: page.offset,
        summary: totals.summary,
        messages: page.messages,
        messages_total: totals.summary.total_entries,
        messages_omitted: Math.max(0, totals.summary.total_entries - page.messages.length),
        messages_returned: page.messages.length,
        bytes_read: page.bytesRead
      }
    }
  } catch (err) {
    console.error(`[claude-code] History read error: ${err.message}`)
    return { status: 500, body: { error: err.message } }
  }
}

/**
 * The counts the panel shows ("220 messages · 50 commands · 16 files edited").
 *
 * These genuinely need the whole file, so this is the one full scan left — and it runs ONLY on a
 * first open, never on a refresh. It COUNTS rather than building a message object per block, which
 * is why it is cheaper than the read it replaced.
 */
function scanSessionTotals (filePath) {
  const EDIT_TOOLS = ['Edit', 'Write', 'NotebookEdit']
  const filesEdited = new Set()
  const filesRead = new Set()
  const commandsRun = []
  const toolCounts = {}
  let cwd = null
  let gitBranch = null
  let totalCostUsd = 0
  let entries = 0
  let texts = 0
  let userTexts = 0
  let assistantTexts = 0
  let lastMessageAt = null
  let lastMs = -Infinity

  for (const raw of fs.readFileSync(filePath, 'utf8').split('\n')) {
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed[0] !== '{') continue
    let obj
    try { obj = JSON.parse(trimmed) } catch { continue }

    if (obj.cwd && !cwd) cwd = obj.cwd
    if (obj.gitBranch && !gitBranch) gitBranch = obj.gitBranch
    if (obj.costUSD) totalCostUsd += obj.costUSD

    const msg = obj.message || {}
    const role = msg.role || obj.type
    if (!['user', 'assistant'].includes(obj.type) || !['user', 'assistant'].includes(role)) continue

    const ms = Date.parse(obj.timestamp || '')
    if (!Number.isNaN(ms) && ms > lastMs) { lastMs = ms; lastMessageAt = obj.timestamp }

    const content = msg.content || obj.content || ''
    if (typeof content === 'string') {
      if (content.trim()) {
        entries++
        texts++
        if (role === 'user') userTexts++
        else assistantTexts++
      }
      continue
    }
    if (!Array.isArray(content)) continue

    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && block.text) {
        entries++
        texts++
        if (role === 'user') userTexts++
        else assistantTexts++
      } else if (block.type === 'tool_use') {
        entries++
        const tool = block.name || 'unknown'
        const input = block.input || {}
        toolCounts[tool] = (toolCounts[tool] || 0) + 1
        if (EDIT_TOOLS.includes(tool)) {
          const fp = input.file_path || input.notebook_path || ''
          if (fp) filesEdited.add(fp)
        } else if (tool === 'Read') {
          if (input.file_path) filesRead.add(input.file_path)
        } else if (tool === 'Bash') {
          const cmd = String(input.command || '').slice(0, 200)
          if (cmd) commandsRun.push(cmd)
        }
      }
    }
  }

  return {
    cwd,
    gitBranch,
    totalCostUsd,
    lastMessageAt,
    summary: {
      total_messages: texts,
      total_entries: entries,
      user_messages: userTexts,
      assistant_messages: assistantTexts,
      files_edited: [...filesEdited],
      files_read: [...filesRead],
      commands_run: commandsRun.slice(0, 50),
      tools_used: toolCounts
    }
  }
}

app.get('/api/sessions/claude-code/:id/history', (req, res) => {
  const since = parseInt(req.query.since, 10)
  const out = claudeCodeHistory({
    sessionId: req.params.id,
    limit: req.query.limit,
    since: Number.isFinite(since) ? since : undefined
  })
  res.status(out.status).json(out.body)
})

app.delete('/api/sessions/claude-code/:id', (req, res) => {
  res.json({ ok: true })
})

// ─── OpenCode Endpoints ──────────────────────────────────────────

function parseOpenCodeOutput (raw, fallbackModel) {
  // OpenCode --format json outputs newline-delimited JSON events
  const lines = raw.trim().split('\n')
  let response = ''
  let model = fallbackModel || 'opencode'
  let sessionId = null

  for (const line of lines) {
    const evt = tryJSON(line)
    if (!evt) continue
    // Accumulate text content from assistant
    if (evt.type === 'text' || evt.type === 'assistant' || evt.role === 'assistant') {
      response += evt.content || evt.text || ''
    }
    if (evt.model) model = evt.model
    if (evt.session_id || evt.sessionId) sessionId = evt.session_id || evt.sessionId
  }

  // Fallback: if no structured events parsed, use raw output
  if (!response) response = raw.trim()

  return { response, model, sessionId }
}

app.post('/api/sessions/opencode', async (req, res) => {
  const { session_id, project_path, initial_prompt, model } = req.body
  const sid = session_id || randomUUID()
  const cwd = project_path || process.env.HOME

  try {
    const args = [
      'run',
      initial_prompt || 'Start a new coding session. Introduce yourself briefly.',
      '--format', 'json'
    ]
    if (model) args.push('-m', model)

    console.log(`[opencode] Creating session in ${cwd}`)
    const raw = await runCLI(OPENCODE_BIN, args, { timeoutMs: 90000, cwd })
    const parsed = parseOpenCodeOutput(raw, model)

    res.json({
      session_id: parsed.sessionId || sid,
      status: 'active',
      response: parsed.response,
      model: parsed.model,
      tokens_used: 0
    })
  } catch (err) {
    console.error(`[opencode] Create failed: ${err.message}`)
    res.status(500).json({ session_id: sid, status: 'error', error: err.message })
  }
})


// ── Live delivery into a running session (#184783, #184804) ──────────────────────────────────
//
// THE DEFECT THIS REPLACES. This endpoint used to spawn `OPENCODE_BIN run -s <sid>`. Two things
// were wrong with that, stacked:
//
//   1. OPENCODE_BIN defaults to /opt/homebrew/bin/opencode — UPSTREAM opencode, a DIFFERENT
//      product installed by Homebrew. It cannot resolve an IRIS session, so the call hung until
//      the 180s cap and delivered nothing: 0 messages, HTTP 500 to the caller.
//   2. Even with the right binary, `run -s` executes in a SEPARATE process. It writes the
//      transcript but emits nothing on the event bus the TUI renders from, so the human watching
//      that session sees nothing. It forks the conversation instead of joining it.
//
// The session server is already listening on loopback on THIS machine, and this daemon runs on
// the same machine. Spawning a CLI to talk to a process that is already listening was the whole
// defect. `POST /session/:id/message` with noReply persists a real user message AND fires
// message.updated on the bus, in milliseconds, with no model turn and no tokens.
// Stock OpenCode's servers too (#195015): they were never found unless they sat on :4096, so their
// sessions were missed or — worse — read only through an IRIS store. Every candidate is still
// verified by its answer (JSON, matching id), so a wider net cannot deliver to the wrong process.
const IRIS_LISTENER_CMD = "lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -iE 'iris|opencode' | awk '{print $9}'"

function parseListenerPorts(stdout) {
  return [...new Set(String(stdout || '')
    .split('\n')
    .map((l) => l.trim().split(':').pop())
    .filter((p) => /^\d+$/.test(p)))]
}

// Env overrides first, discovered loopback listeners next, the documented default last.
function sessionServerCandidatesFrom(ports) {
  const seen = new Set()
  const out = []
  const add = (u) => {
    if (!u) return
    const t = String(u).replace(/\/+$/, '')
    if (seen.has(t)) return
    seen.add(t)
    out.push(t)
  }
  add(process.env.IRIS_SERVER)
  add(process.env.OPENCODE_SERVER)
  // Desktop's published engine first: it is the one that holds Desktop's sessions (#190647).
  for (const e of require('./lib/engine-auth').publishedEngines()) add(e.base)
  for (const port of ports) add(`http://127.0.0.1:${port}`)
  add('http://127.0.0.1:4096')
  return out
}

function sessionServerCandidates() {
  // DISCOVER the loopback ports iris is actually listening on.
  //
  // Session servers bind an EPHEMERAL port (:60824, :51477 — different every start) unless
  // someone ran `iris serve --port 4096`. Assuming 4096 meant this endpoint worked only on a
  // machine that happened to be running the documented default, and refused everywhere else
  // with a message about the session not being open — which is indistinguishable from the
  // session genuinely not being open.
  //
  // This is a subprocess on a delivery path, which is the thing being deleted elsewhere in this
  // file. It earns its place: there is no in-process way to enumerate listeners portably, the
  // alternative is a registry file with its own format, lifecycle and staleness, and this costs
  // ~50ms on a path that previously spawned a 180-second model turn. Failure is non-fatal — the
  // env vars and the documented default still stand behind it.
  let ports = []
  try {
    ports = parseListenerPorts(require('child_process').execSync(IRIS_LISTENER_CMD, { encoding: 'utf8', timeout: 3000 }))
  } catch { /* no lsof, or nothing listening — fall through to the default */ }
  return sessionServerCandidatesFrom(ports)
}

// The same discovery WITHOUT blocking. The live-activity check (step 4b) runs on every session
// refresh — roughly every 30s — so a synchronous subprocess there would stall the event loop the
// watchdog measures, on a cadence, for a status nicety. Delivery keeps the sync form above.
function sessionServerCandidatesAsync() {
  return new Promise((resolve) => {
    require('child_process').exec(IRIS_LISTENER_CMD, { encoding: 'utf8', timeout: 3000 }, (err, stdout) => {
      resolve(sessionServerCandidatesFrom(err ? [] : parseListenerPorts(stdout)))
    })
  })
}

// Credentials, refusals and the JSON-only rule live in lib/server-sessions.js (#190647, #192113).
const fetchJsonFromSessionServer = (url, timeoutMs, refused) => require('./lib/server-sessions').fetchSessionServerJson(url, timeoutMs, refused)

// Asserts on the BODY, never the status; see findSessionServer. Resolves { base, refused }.
const findLiveSessionServer = (sid, timeoutMs = 1500) => require('./lib/server-sessions').findSessionServer(sid, sessionServerCandidates(), timeoutMs)

app.post('/api/sessions/opencode/:id/message', async (req, res) => {
  const { message, submit, from } = req.body
  // Structured provenance (#190650), re-checked here: it arrives over HTTP and is not trusted as-is.
  const provenance = require('./lib/message-provenance').cleanProvenance(req.body && req.body.provenance)
  const sid = req.params.id

  const { base, refused } = await findLiveSessionServer(sid)
  if (!base && refused.length) return res.status(502).json(require('./lib/server-sessions').refusedBody(sid, refused))
  if (!base) {
    // Say which of the two things is true, because they have different fixes: the session is not
    // running on this node, or no session server is reachable here at all. Never fall back to the
    // old subprocess — it delivers to nobody, so "falling back" would only restore a silent
    // failure that reports success.
    console.log(`[opencode] No live server on this node holds ${sid}`)
    return res.status(404).json({
      error: `No live session server on this node is running ${sid}. It is not open here; use the Hive inbox for a message that should wait.`,
      session_id: sid,
      tried: sessionServerCandidates()
    })
  }

  try {
    // NOTIFY by default. `submit` omits noReply, which makes the receiving agent take a turn —
    // that spends THEIR tokens and interrupts what they were doing, so it is opt-in per call.
    // PROVENANCE (#182785). Mark a message that arrived from somewhere else. Without this it is
    // indistinguishable from one the operator typed — same role, same rendering — so neither the
    // human reading the transcript nor the agent acting on it can tell where it came from.
    //
    // A visible prefix rather than a metadata field, deliberately: the field would need the
    // prompt schema, the stored message schema, and every renderer changed before anyone could
    // see it, and no consumer has asked to FILTER on provenance yet. The prefix delivers the
    // actual requirement — a reader can tell — in every renderer today, and greps cleanly.
    const text = from ? `[via iris \u00b7 ${String(from).slice(0, 64)}] ${message}` : message

    // The visible prefix stays (every renderer shows it); the structured record travels with the part.
    const part = provenance ? { type: 'text', text, metadata: { iris_provenance: provenance } } : { type: 'text', text }
    const body = submit
      ? { parts: [part] }
      : { noReply: true, parts: [part] }

    console.log(`[opencode] Live delivery to ${sid} via ${base}${submit ? ' (submit)' : ''}`)
    const post = (route, timeoutMs) => {
      const url = `${base}/session/${encodeURIComponent(sid)}/${route}`
      return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...require('./lib/engine-auth').engineHeaders(url) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      })
    }
    // A submit QUEUES the turn (prompt_async answers 204 at once) and the caller follows the reply
    // through the transcript (#190671). Waiting on /message held the node task — and the person's
    // terminal — for the whole model turn, and a turn longer than the budget reported failure on
    // success. An engine without prompt_async (404) still gets the old synchronous call.
    let r = submit ? await post('prompt_async', 15000) : await post('message', 8000)
    if (submit && r.status === 404) r = await post('message', 180000)

    if (!r.ok) {
      const t = await r.text().catch(() => '')
      console.error(`[opencode] Live delivery failed: HTTP ${r.status} ${t.slice(0, 200)}`)
      const why = require('./lib/engine-auth').refusalReason(base, r.status)
      return res.status(502).json({ error: why || `live delivery to ${base} failed: HTTP ${r.status}`, session_id: sid })
    }

    res.json({
      session_id: sid,
      status: 'delivered',
      via: 'live',
      server: base,
      // Kept for callers that read these. A notification runs no model turn, so there is no
      // response and no spend — reporting a fabricated one would be worse than reporting none.
      response: null,
      model: null,
      tokens_used: 0
    })
  } catch (err) {
    console.error(`[opencode] Message failed: ${err.message}`)
    res.status(500).json({ error: err.message, session_id: sid })
  }
})

// Answer what an opencode / IRIS Desktop session is WAITING on — its permission prompt or question
// (#190649). The engine holds the prompt; this replies to that exact request, never to a new turn.
// Refuses with the reason when the session is not waiting or the choice does not fit — and never
// turns an unrecognised choice into "allow".
app.post('/api/sessions/opencode/:id/answer', async (req, res) => {
  const sid = req.params.id
  try {
    const { base, refused } = await findLiveSessionServer(sid)
    if (!base && refused.length) return res.status(502).json(require('./lib/server-sessions').refusedBody(sid, refused))
    if (!base) return res.status(404).json({ error: `No live session server on this node is running ${sid}.`, session_id: sid })
    const meta = await fetchJsonFromSessionServer(`${base}/session/${encodeURIComponent(sid)}`, 3000)
    const dir = meta && meta.directory
    if (!dir) return res.status(502).json({ error: 'the session server did not say which folder the session is in', session_id: sid })
    const { pendingBySession, resolveAnswer } = require('./lib/opencode-pending')
    const pending = (await pendingBySession({ servers: [base], directories: [dir], fetchJson: fetchJsonFromSessionServer })).get(sid)
    if (!pending) return res.status(409).json({ error: 'This session is not waiting on a person right now — nothing to answer.', session_id: sid })
    const r = resolveAnswer(pending.waiting, (req.body || {}).answers)
    if (r.error) return res.status(400).json({ error: r.error, session_id: sid })
    const url = `${base}/${r.path}?directory=${encodeURIComponent(dir)}`
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...require('./lib/engine-auth').engineHeaders(url) },
      body: JSON.stringify(r.body),
      signal: AbortSignal.timeout(8000)
    })
    if (!resp.ok) {
      const t = await resp.text().catch(() => '')
      const why = require('./lib/engine-auth').refusalReason(base, resp.status)
      return res.status(502).json({ error: why || `the session server refused the answer: HTTP ${resp.status} ${t.slice(0, 200)}`, session_id: sid })
    }
    const delivered = pending.waiting.opencode.type === 'permission' ? `permission: ${r.body.reply}` : `answered ${r.body.answers.length} question(s)`
    console.log(`[opencode] answer ${sid.slice(-8)} -> ${delivered}`)
    res.json({ session_id: sid, status: 'delivered', delivered })
  } catch (err) {
    res.status(500).json({ error: err.message, session_id: sid })
  }
})

app.get('/api/sessions/opencode/:id/history', async (req, res) => {
  const sessionId = req.params.id
  const limit = parseInt(req.query.limit) || 200
  const msgDir = path.join(process.env.HOME, '.local', 'share', 'opencode', 'storage', 'message', sessionId)

  if (!fs.existsSync(msgDir)) {
    // Not in the 1.3.x JSON store. First IRIS Desktop's own SQLite (#190648) — read-only, no
    // side effects, works with Desktop closed — then the running server holding it (epic #189446),
    // which also covers servers with their own data dir. 404 only when neither has it.
    const { desktopSessionHistory } = require('./lib/desktop-sessions')
    const desktop = desktopSessionHistory(sessionId, { limit })
    if (desktop) return res.json(desktop)
    try {
      const { base, refused } = await findLiveSessionServer(sessionId)
      if (!base && refused.length) return res.status(502).json(require('./lib/server-sessions').refusedBody(sessionId, refused))
      if (base) {
        const { historyFromServerMessages } = require('./lib/server-sessions')
        const meta = await fetchJsonFromSessionServer(`${base}/session/${encodeURIComponent(sessionId)}`, 3000)
        const items = await fetchJsonFromSessionServer(`${base}/session/${encodeURIComponent(sessionId)}/message`, 10000)
        if (Array.isArray(items)) {
          const iso = (ms) => (typeof ms === 'number' ? new Date(ms).toISOString() : null)
          return res.json({
            session_id: sessionId,
            project_path: (meta && meta.directory) || null,
            created_at: iso(meta && meta.time && meta.time.created),
            updated_at: iso(meta && meta.time && meta.time.updated),
            source: 'server',
            ...historyFromServerMessages(items, limit)
          })
        }
      }
    } catch (err) {
      console.log(`[opencode] live history for ${sessionId} failed: ${err.message}`)
    }
    return res.status(404).json({ error: `OpenCode session ${sessionId} not found` })
  }

  try {
    const files = fs.readdirSync(msgDir)
      .filter(f => f.endsWith('.json'))
      .sort() // alphabetical = chronological for OpenCode

    const messages = []
    const filesEdited = new Set()
    const commandsRun = []
    const toolCounts = {}

    for (const file of files) {
      try {
        const raw = fs.readFileSync(path.join(msgDir, file), 'utf8')
        const data = JSON.parse(raw)
        if (!data.role) continue

        const role = data.role === 'assistant' ? 'assistant' : 'user'

        // OpenCode messages can have parts array or direct content
        const parts = data.parts || []
        if (parts.length > 0) {
          for (const part of parts) {
            if (part.type === 'text' && part.content) {
              messages.push({
                role,
                type: 'text',
                text: part.content.slice(0, 2000),
                timestamp: data.time ? new Date(data.time.created || data.time).toISOString() : null
              })
            } else if (part.type === 'tool-invocation' || part.type === 'tool_use') {
              const toolName = part.toolName || part.name || 'unknown'
              toolCounts[toolName] = (toolCounts[toolName] || 0) + 1
              const input = part.input || part.args || {}

              if (['file_edit', 'file_write', 'write', 'edit'].includes(toolName)) {
                const fp = input.file_path || input.path || ''
                if (fp) filesEdited.add(fp)
              }
              if (['bash', 'shell', 'command'].includes(toolName)) {
                const cmd = (input.command || input.cmd || '').slice(0, 200)
                if (cmd) commandsRun.push(cmd)
              }

              messages.push({
                role,
                type: 'tool_use',
                tool: toolName,
                file_path: input.file_path || input.path || null,
                command: input.command || input.cmd || null,
                timestamp: data.time ? new Date(data.time.created || data.time).toISOString() : null
              })
            }
          }
        } else if (data.content) {
          // Direct content string
          messages.push({
            role,
            type: 'text',
            text: (typeof data.content === 'string' ? data.content : JSON.stringify(data.content)).slice(0, 2000),
            timestamp: data.time ? new Date(data.time.created || data.time).toISOString() : null
          })
        }
      } catch { /* skip unreadable message files */ }
    }

    // Load session metadata if available
    const sessionDir = path.join(process.env.HOME, '.local', 'share', 'opencode', 'storage', 'session')
    let sessionMeta = null
    try {
      // Find session file across project dirs
      const projDirs = fs.readdirSync(sessionDir).filter(d => {
        try { return fs.statSync(path.join(sessionDir, d)).isDirectory() } catch { return false }
      })
      for (const projDir of projDirs) {
        const candidate = path.join(sessionDir, projDir, `${sessionId}.json`)
        if (fs.existsSync(candidate)) {
          sessionMeta = JSON.parse(fs.readFileSync(candidate, 'utf8'))
          break
        }
      }
    } catch { /* skip */ }

    const limited = messages.slice(0, limit)

    res.json({
      session_id: sessionId,
      project_path: sessionMeta?.directory || null,
      created_at: sessionMeta?.time?.created ? new Date(sessionMeta.time.created).toISOString() : null,
      updated_at: sessionMeta?.time?.updated ? new Date(sessionMeta.time.updated).toISOString() : null,
      summary: {
        total_messages: limited.filter(m => m.type === 'text').length,
        user_messages: limited.filter(m => m.role === 'user' && m.type === 'text').length,
        assistant_messages: limited.filter(m => m.role === 'assistant' && m.type === 'text').length,
        files_edited: [...filesEdited],
        commands_run: commandsRun.slice(0, 50),
        tools_used: toolCounts
      },
      messages: limited
    })
  } catch (err) {
    console.error(`[opencode] History read error: ${err.message}`)
    res.status(500).json({ error: err.message })
  }
})

app.delete('/api/sessions/opencode/:id', (req, res) => {
  res.json({ ok: true })
})

// ─── Ollama Endpoints ───────────────────────────────────────────

// In-memory session store: { sessionId: { model, messages: [{role,content}], created_at, updated_at } }
const ollamaSessions = new Map()
const OLLAMA_SESSIONS_DIR = path.join(process.env.HOME, '.iris', 'bridge', 'ollama-sessions')

function saveOllamaSession (sid) {
  const session = ollamaSessions.get(sid)
  if (!session) return
  try {
    fs.mkdirSync(OLLAMA_SESSIONS_DIR, { recursive: true })
    fs.writeFileSync(path.join(OLLAMA_SESSIONS_DIR, `${sid}.json`), JSON.stringify(session), 'utf8')
  } catch { /* ignore */ }
}

function loadOllamaSessions () {
  try {
    if (!fs.existsSync(OLLAMA_SESSIONS_DIR)) return
    const files = fs.readdirSync(OLLAMA_SESSIONS_DIR).filter(f => f.endsWith('.json'))
    for (const file of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(OLLAMA_SESSIONS_DIR, file), 'utf8'))
        const sid = path.basename(file, '.json')
        ollamaSessions.set(sid, data)
      } catch { /* skip corrupt files */ }
    }
    if (ollamaSessions.size > 0) {
      console.log(`[ollama] Loaded ${ollamaSessions.size} saved sessions`)
    }
  } catch { /* ignore */ }
}

// List available Ollama models
// POST /api/local-llm/chat — one agent turn on this node's local model server (bridge_call
// local_llm.chat). Body: { model, messages, tools?, tool_choice?, temperature?, max_tokens? }.
// Returns { message: {role, content, tool_calls?}, finish_reason, usage, model, server }.
// Behind the global bridgeAuth like every other route; the server address comes from the
// node's env, never from the request (daemon/local-llm.js chat()).
app.post('/api/local-llm/chat', async (req, res) => {
  try {
    res.json(await require('./daemon/local-llm').chat(req.body || {}))
  } catch (e) {
    res.status(/is required/.test(e.message) ? 400 : 502).json({ error: e.message })
  }
})

app.get('/api/ollama/models', async (req, res) => {
  try {
    const resp = await fetch(`${OLLAMA_HOST}/api/tags`, { signal: AbortSignal.timeout(5000) })
    if (!resp.ok) return res.status(resp.status).json({ error: 'Ollama not reachable' })
    const data = await resp.json()
    res.json({ models: (data.models || []).map(m => ({ name: m.name, size: m.size, modified_at: m.modified_at })) })
  } catch (err) {
    res.status(503).json({ error: `Ollama not available: ${err.message}` })
  }
})

// Create new Ollama session
app.post('/api/sessions/ollama', async (req, res) => {
  const { session_id, initial_prompt, model } = req.body
  const sid = session_id || randomUUID()
  const chosenModel = model || 'llama3.2'

  const userMsg = initial_prompt || 'Hello! Introduce yourself briefly.'
  const messages = [{ role: 'user', content: userMsg }]

  try {
    console.log(`[ollama] Creating session ${sid} with model ${chosenModel}`)
    const resp = await fetch(`${OLLAMA_HOST}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: chosenModel, messages, stream: false }),
      signal: AbortSignal.timeout(120000)
    })

    if (!resp.ok) {
      const errText = await resp.text()
      throw new Error(`Ollama returned ${resp.status}: ${errText.slice(0, 200)}`)
    }

    const data = await resp.json()
    const assistantContent = data.message?.content || ''

    // Store session
    const session = {
      model: chosenModel,
      messages: [...messages, { role: 'assistant', content: assistantContent }],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }
    ollamaSessions.set(sid, session)
    saveOllamaSession(sid)

    console.log(`[ollama] Session ${sid} created (${data.eval_count || '?'} tokens)`)
    res.json({
      session_id: sid,
      status: 'active',
      response: assistantContent,
      model: data.model || chosenModel,
      tokens_used: (data.prompt_eval_count || 0) + (data.eval_count || 0)
    })
  } catch (err) {
    console.error(`[ollama] Create failed: ${err.message}`)
    res.status(500).json({ session_id: sid, status: 'error', error: err.message })
  }
})

// Send message to existing Ollama session
app.post('/api/sessions/ollama/:id/message', async (req, res) => {
  const { message, model } = req.body
  const sid = req.params.id

  const session = ollamaSessions.get(sid)
  if (!session) {
    return res.status(404).json({ error: `Ollama session ${sid} not found` })
  }

  const chosenModel = model || session.model
  session.messages.push({ role: 'user', content: message })

  try {
    console.log(`[ollama] Message to session ${sid}`)
    const resp = await fetch(`${OLLAMA_HOST}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: chosenModel, messages: session.messages, stream: false }),
      signal: AbortSignal.timeout(180000)
    })

    if (!resp.ok) {
      // Remove the user message we just pushed since it failed
      session.messages.pop()
      const errText = await resp.text()
      throw new Error(`Ollama returned ${resp.status}: ${errText.slice(0, 200)}`)
    }

    const data = await resp.json()
    const assistantContent = data.message?.content || ''

    session.messages.push({ role: 'assistant', content: assistantContent })
    session.model = data.model || chosenModel
    session.updated_at = new Date().toISOString()
    saveOllamaSession(sid)

    res.json({
      response: assistantContent,
      model: session.model,
      tokens_used: (data.prompt_eval_count || 0) + (data.eval_count || 0)
    })
  } catch (err) {
    console.error(`[ollama] Message failed: ${err.message}`)
    res.status(500).json({ error: err.message })
  }
})

// Get Ollama session history
app.get('/api/sessions/ollama/:id/history', (req, res) => {
  const sid = req.params.id
  const session = ollamaSessions.get(sid)
  if (!session) {
    return res.status(404).json({ error: `Ollama session ${sid} not found` })
  }

  const limit = parseInt(req.query.limit) || 200
  const messages = session.messages.slice(0, limit).map((m, i) => ({
    role: m.role,
    type: 'text',
    text: (m.content || '').slice(0, 2000),
    timestamp: i === 0 ? session.created_at : session.updated_at
  }))

  res.json({
    session_id: sid,
    model: session.model,
    created_at: session.created_at,
    updated_at: session.updated_at,
    summary: {
      total_messages: messages.length,
      user_messages: messages.filter(m => m.role === 'user').length,
      assistant_messages: messages.filter(m => m.role === 'assistant').length,
      files_edited: [],
      commands_run: [],
      tools_used: {}
    },
    messages
  })
})

// List Ollama sessions
// Codex CLI sessions (#188539) — read from $CODEX_HOME/sessions, head + tail only. List-only:
// sending into a Codex session is not supported, and saying so is better than pretending.
// ─── ACP sessions held by `iris acp run --keep` (#191170) ─────────────────────────────────────
// Claude Code / Codex / Gemini / opencode / IRIS driven over the Agent Client Protocol by an iris
// process that stays up. Unlike claude-code's /message (a second `claude -p --resume` process),
// these reach the RUNNING session: the holder runs the turn and holds its permission prompts.
app.get('/api/sessions/acp', (req, res) => {
  try {
    const { listAcpSessions } = require('./lib/acp-sessions')
    const limit = Math.min(parseInt(req.query.limit) || 20, 100)
    res.json({ sessions: listAcpSessions(fs, process.env.HOME, limit) })
  } catch (err) {
    console.log(`[acp] List sessions failed: ${err.message}`)
    res.json({ sessions: [], error: err.message })
  }
})

async function forwardToAcpHolder (req, res, method, route, body) {
  const { findHolder, callHolder } = require('./lib/acp-sessions')
  const sid = req.params.id
  const rec = findHolder(fs, process.env.HOME, sid)
  if (!rec) {
    return res.status(404).json({ error: `No kept ACP session ${sid} on this node (iris acp sessions lists them).`, session_id: sid })
  }
  const out = await callHolder(fetch, rec, method, route, body, route === '/history' ? 20000 : 8000)
  res.status(out.status).json(out.body)
}

app.post('/api/sessions/acp/:id/message', async (req, res) => {
  const { message, from } = req.body || {}
  console.log(`[acp] Message to ${req.params.id.slice(-8)}`)
  await forwardToAcpHolder(req, res, 'POST', '/message', { message, from })
})

app.post('/api/sessions/acp/:id/answer', async (req, res) => {
  const out = await forwardToAcpHolder(req, res, 'POST', '/answer', { answers: (req.body || {}).answers })
  console.log(`[acp] answer ${req.params.id.slice(-8)} -> ${res.statusCode}`)
  return out
})

// ─── Stop a running session, through its own harness's interrupt (#194307) ─────────────────────
// A shared room's Stop. Esc in the Claude Code pane, the opencode engine's abort, the ACP holder's
// cancel — never a process kill. Behind the global bridgeAuth like every other /api route.
app.post('/api/sessions/:provider/:id/abort', async (req, res) => {
  const { abortSession } = require('./lib/session-abort')
  const { execFileSync } = require('child_process')
  const acp = require('./lib/acp-sessions')
  const out = await abortSession({
    fs,
    home: process.env.HOME,
    kill: (pid, sig) => process.kill(pid, sig),
    ps: () => execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { encoding: 'utf8', timeout: 5000 }),
    tmux: (args) => execFileSync('tmux', args, { encoding: 'utf8', timeout: 5000 }),
    findServer: (sid) => findLiveSessionServer(sid),
    engineHeaders: (url) => require('./lib/engine-auth').engineHeaders(url),
    findHolder: (sid) => acp.findHolder(fs, process.env.HOME, sid),
    callHolder: acp.callHolder,
    fetch
  }, req.params.provider, req.params.id)
  console.log(`[${req.params.provider}] abort ${String(req.params.id).slice(-8)} -> ${out.status} ${out.body.stopped || out.body.error}`)
  res.status(out.status).json(out.body)
})

app.get('/api/sessions/acp/:id/history', async (req, res) => {
  const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 60, 200))
  await forwardToAcpHolder(req, res, 'GET', `/history?limit=${limit}`)
})

// The coding-agent registry (#194315): the one table of agents, aliases and what IRIS can do with
// each, for the CLI and Desktop to read instead of keeping their own. No paths from this machine.
app.get('/api/coding-agents', (req, res) => {
  try {
    res.json(require('./lib/coding-agents').publicView())
  } catch (err) {
    // A registry that does not load is a fault to show, not an empty list.
    res.status(500).json({ error: err.message })
  }
})

app.get('/api/sessions/codex', (req, res) => {
  try {
    const { listCodexSessions } = require('./lib/codex-sessions')
    const limit = Math.min(parseInt(req.query.limit) || 20, 100)
    res.json({ sessions: listCodexSessions(fs, process.env, limit) })
  } catch (err) {
    console.log(`[codex] List sessions failed: ${err.message}`)
    res.json({ sessions: [], error: err.message })
  }
})

// Grok Build sessions — read from $GROK_HOME/sessions. List-only, like Codex.
app.get('/api/sessions/grok', (req, res) => {
  try {
    const { listGrokSessions } = require('./lib/grok-sessions')
    const limit = Math.min(parseInt(req.query.limit) || 20, 100)
    res.json({ sessions: listGrokSessions(fs, process.env, limit) })
  } catch (err) {
    console.log(`[grok] List sessions failed: ${err.message}`)
    res.json({ sessions: [], error: err.message })
  }
})

app.get('/api/sessions/ollama', (req, res) => {
  const limit = parseInt(req.query.limit) || 50
  const sessions = []

  for (const [sid, session] of ollamaSessions.entries()) {
    // Get name from first user message
    const firstUserMsg = session.messages.find(m => m.role === 'user')
    const name = firstUserMsg
      ? (firstUserMsg.content.length > 80 ? firstUserMsg.content.slice(0, 77) + '...' : firstUserMsg.content)
      : 'Ollama Session'

    sessions.push({
      session_id: sid,
      name,
      project_path: null,
      git_branch: null,
      model: session.model,
      created_at: session.created_at,
      updated_at: session.updated_at,
      message_count: session.messages.length,
      provider: 'ollama'
    })
  }

  sessions.sort((a, b) => new Date(b.updated_at || 0) - new Date(a.updated_at || 0))
  res.json({ sessions: sessions.slice(0, limit) })
})

// Delete Ollama session
app.delete('/api/sessions/ollama/:id', (req, res) => {
  const sid = req.params.id
  ollamaSessions.delete(sid)
  try {
    const fp = path.join(OLLAMA_SESSIONS_DIR, `${sid}.json`)
    if (fs.existsSync(fp)) fs.unlinkSync(fp)
  } catch { /* ignore */ }
  res.json({ ok: true })
})

// ─── Helpers: Session metadata extraction ───────────────────────

/**
 * Extract a meaningful session name from the first user message in JSONL.
 * Falls back to the project directory name if no user message found.
 */
// Tested in isolation — see lib/claude-session-name.js for what counts as a real first message.
const { extractSessionName, sessionTitle } = require('./lib/claude-session-name')
// When a session last SPOKE. The file's mtime is NOT that — measured up to 721 minutes apart.
const { lastMessageAtFromChunk, readTailChunk } = require('./lib/session-times')
const { waitingFromChunk } = require('./lib/session-waiting')
const { digestFor } = require('./lib/session-digest')
const { waitingFromHold } = require('./lib/session-answer')
const HOLD_DEPS = { fs, home: process.env.HOME, now: () => Date.now(), kill: (pid, sig) => process.kill(pid, sig) }

/**
 * Reconstruct project path from Claude Code's directory name.
 * Directory names use leading dash + path separators as dashes:
 *   -Users-AlexMayo-Sites-freelabel-fl-docker-dev-fl-api
 * But we can't naively replace all dashes because directory names
 * contain dashes too (e.g. fl-docker-dev, fl-elon-web-ui).
 * Strategy: check which reconstruction actually exists on disk.
 */
function reconstructPath (dirName) {
  // Remove leading dash
  const raw = dirName.startsWith('-') ? dirName.slice(1) : dirName
  const parts = raw.split('-')

  // Greedy path reconstruction: try combining adjacent segments
  // by checking which paths actually exist on the filesystem
  let bestPath = '/'
  let i = 0
  while (i < parts.length) {
    let matched = false
    // Try longest match first (up to 4 segments joined by dash)
    for (let len = Math.min(4, parts.length - i); len >= 1; len--) {
      const candidate = parts.slice(i, i + len).join('-')
      const testPath = path.join(bestPath, candidate)
      try {
        if (fs.existsSync(testPath)) {
          bestPath = testPath
          i += len
          matched = true
          break
        }
      } catch {
        // ignore
      }
    }
    if (!matched) {
      // No match found, just append single segment as slash-separated
      bestPath = path.join(bestPath, parts[i])
      i++
    }
  }
  return bestPath
}

// ─── List / Discover Sessions ────────────────────────────────────


// ─────────────────────────────────────────────────────────────────────────────
// Claude Code session metadata — streamed once, then cached on mtime+size.
//
// The list handler used to readFileSync() every transcript whole, split it into
// an array of lines, and filter that array twice — once for the 40 header lines
// it wanted and once to count messages. On this machine that is 870 MB across
// 164 files, the largest single transcript being 68 MB, and listing sessions
// took 18.75 SECONDS. Long enough that the first call timed out entirely.
//
// Three changes, and it is worth being precise about which one does what,
// because the obvious explanation was wrong when measured:
//   1. CACHE ON mtime+size — THIS is the speed fix. A transcript that has not
//      changed cannot have a different answer, so it is never re-read.
//      Measured over the 20 files this handler scans: 2212 ms -> 1 ms. Sessions
//      are append-only and mostly idle, so the hit rate is near total.
//   2. ONE STREAMING PASS — a MEMORY fix, not a speed one. Benchmarked against
//      readFileSync at 2212 ms vs 2328 ms, i.e. no faster; the cost is the I/O
//      of reading 870 MB, not the splitting. It is kept because holding a 68 MB
//      string plus its line array per file is worth avoiding regardless.
//   3. ?counts=0 — skips the full scan for callers that only want the session
//      list. The message count is the ONLY field that requires reading past the
//      header, so making it opt-out is what fixes the cold path.
//
// The count remains approximate in exactly the way it was before (lines
// containing a "role" key), so the number does not change meaning — this is a
// speed fix, not a semantics change.
// ─────────────────────────────────────────────────────────────────────────────
const CLAUDE_SESSION_META_CACHE = new Map()
const CLAUDE_META_HEAD_LINES = 40

function readClaudeSessionMeta(filePath, stat, withCounts = true) {
  const cached = CLAUDE_SESSION_META_CACHE.get(filePath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.meta
  }

  // Header-only: stop as soon as we have the metadata lines. The count is the
  // one field that forces a full read, so skipping it turns an 870 MB scan into
  // a few kilobytes per file. Not cached — a later call wanting counts must
  // still do the full pass, and caching a countless entry would starve it.
  if (!withCounts) {
    // 256 KB, not 64 KB: measured on real transcripts, 64 KB yielded only 23
    // lines because individual events run to ~2.8 KB, and the session NAME is
    // taken from the first user message inside the first 40. Reading too little
    // does not fail loudly — it silently produces an unnamed session, which is
    // the kind of bug that looks like a data problem rather than a read limit.
    const HEAD_BYTES = 1 << 18
    const fd = fs.openSync(filePath, 'r')
    try {
      const buf = Buffer.allocUnsafe(HEAD_BYTES)
      const bytesRead = fs.readSync(fd, buf, 0, HEAD_BYTES, 0)
      const headLines = buf.toString('utf8', 0, bytesRead)
        .split('\n')
        .filter(Boolean)
        .slice(0, CLAUDE_META_HEAD_LINES)
      return { headLines, messageCount: null }
    } finally {
      fs.closeSync(fd)
    }
  }

  const fd = fs.openSync(filePath, 'r')
  const CHUNK = 1 << 16
  const buf = Buffer.allocUnsafe(CHUNK)
  let carry = ''
  let headLines = []
  let messageCount = 0

  try {
    let bytesRead
    while ((bytesRead = fs.readSync(fd, buf, 0, CHUNK, null)) > 0) {
      const text = carry + buf.toString('utf8', 0, bytesRead)
      const lines = text.split('\n')
      // The final element may be a partial line; carry it into the next chunk
      // so a "role" key split across a chunk boundary is still counted once.
      carry = lines.pop() ?? ''
      for (const line of lines) {
        if (!line) continue
        if (headLines.length < CLAUDE_META_HEAD_LINES) headLines.push(line)
        if (line.includes('"role"')) messageCount++
      }
    }
    if (carry) {
      if (headLines.length < CLAUDE_META_HEAD_LINES) headLines.push(carry)
      if (carry.includes('"role"')) messageCount++
    }
  } finally {
    fs.closeSync(fd)
  }

  const meta = { headLines, messageCount }
  CLAUDE_SESSION_META_CACHE.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, meta })
  return meta
}

app.get('/api/sessions/claude-code', async (req, res) => {
  try {
    // Read sessions directly from Claude Code's local storage
    const claudeDir = path.join(process.env.HOME, '.claude', 'projects')
    if (!fs.existsSync(claudeDir)) {
      return res.json({ sessions: [] })
    }

    const limit = parseInt(req.query.limit) || 20
    // Counts require reading every transcript end to end; callers that only
    // need the list can opt out with ?counts=0.
    const withCounts = req.query.counts !== '0' && req.query.counts !== 'false'
    const sessions = []

    // Scan all project dirs for .jsonl session files
    const projectDirs = fs.readdirSync(claudeDir).filter(d => {
      return fs.statSync(path.join(claudeDir, d)).isDirectory()
    })

    for (const dir of projectDirs) {
      const dirPath = path.join(claudeDir, dir)
      const files = fs.readdirSync(dirPath)
        .filter(f => f.endsWith('.jsonl'))
        .map(f => ({
          name: f,
          path: path.join(dirPath, f),
          mtime: fs.statSync(path.join(dirPath, f)).mtime
        }))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, limit)

      for (const file of files) {
        try {
          const stat = fs.statSync(file.path)
          const { headLines, messageCount } = readClaudeSessionMeta(file.path, stat, withCounts)

          let sessionId = path.basename(file.name, '.jsonl')
          let cwd = null
          let gitBranch = null
          let model = null
          let toolVersion = null

          for (const line of headLines) {
            const evt = tryJSON(line)
            if (!evt) continue
            if (evt.sessionId) sessionId = evt.sessionId
            // Every transcript line carries the Claude Code build that wrote it (#195015).
            if (typeof evt.version === 'string' && !toolVersion) toolVersion = evt.version
            if (evt.cwd && !cwd) cwd = evt.cwd
            if (evt.gitBranch && !gitBranch) gitBranch = evt.gitBranch
            if (evt.message && evt.message.model && !model) model = evt.message.model
          }

          // Fix: use cwd from JSONL, or reconstruct path by checking filesystem
          const projectPath = cwd || reconstructPath(dir)

          // The session's own title (/rename, then Claude Code's ai-title) — from the head AND the
          // tail, since both are re-written as the session goes on — else its first real message.
          const tail = readTailChunk(fs, file.path, stat.size)
          const sessionName = sessionTitle([...headLines, ...String(tail || '').split('\n')]) ||
            extractSessionName(headLines, projectPath)

          // WHEN IT LAST SPOKE, not when the file was last touched. Measured 2026-09-17 across 12
          // real transcripts: the two differ by up to 721 MINUTES, because Claude Code appends
          // attachment / system / ai-title / mode / atis-latch / bridge-session lines that move the
          // mtime and say nothing. The fleet strip read mtime, so a session whose last message was
          // twelve hours ago showed as "now" with a live dot, then opened on a transcript that
          // ended hours earlier. Null when the tail holds no message: "cannot tell" is not "just
          // now" (lib/session-times.js).
          const lastMessageAt = lastMessageAtFromChunk(tail)
          // Blocked on a person? An unanswered AskUserQuestion in the same tail (#188536,
          // lib/session-waiting.js). null = not waiting, or cannot tell — never a guess.
          // ...or from the answer hook's live hold, which is the ONLY place the question exists while
          // the hook holds it — Claude Code writes the tool_use to the transcript afterwards.
          const waiting = waitingFromHold(HOLD_DEPS, sessionId) || waitingFromChunk(tail)
          // What it was for and where it ended, for Home's "Today" line (#194315). null when off or stale.
          const digest = digestFor('claude', headLines.join('\n'), tail, lastMessageAt)

          sessions.push({
            digest,
            session_id: sessionId,
            name: sessionName,
            project_path: projectPath,
            git_branch: gitBranch,
            model,
            created_at: stat.birthtime.toISOString(),
            updated_at: lastMessageAt,
            // The file's own clock, kept: it answers "is anything writing to this at all?"
            touched_at: file.mtime.toISOString(),
            message_count: messageCount,
            waiting,
            provider: 'claude_code',
            tool: 'claude_code',
            tool_version: toolVersion
          })
        } catch (readErr) {
          // Skip unreadable files
        }
      }
    }

    // Most recently SPOKEN first. `updated_at` is null when the tail held no message, and a null
    // must sort LAST rather than poison the comparator (NaN makes the order arbitrary).
    const spokenAt = (s) => { const t = Date.parse(s.updated_at || ''); return Number.isNaN(t) ? -Infinity : t }
    sessions.sort((a, b) => spokenAt(b) - spokenAt(a))
    res.json({ sessions: sessions.slice(0, limit) })
  } catch (err) {
    console.log(`[claude-code] List sessions failed: ${err.message}`)
    res.json({ sessions: [], error: err.message })
  }
})

app.get('/api/sessions/opencode', async (req, res) => {
  // Stage timing (#191306): this route took 33 s on a Mac with no stage explaining it. Logged when
  // slow; returned with ?timings=1 so a remote caller can see it without shell access.
  const { stageTimer, SLOW_MS } = require('./lib/stage-timer')
  const timer = stageTimer()
  const finish = (body) => {
    if (timer.total() > SLOW_MS) console.warn(`[sessions/opencode] slow: ${timer.summary()}`)
    return res.json(req.query.timings === '1' ? { ...body, timings: { total_ms: timer.total(), stages: timer.stages } } : body)
  }
  try {
    const ocDir = path.join(process.env.HOME, '.local', 'share', 'opencode', 'storage', 'session')
    const limit = parseInt(req.query.limit) || 50
    // Who owns the shared opencode store on this machine (#195094) — existence checks only, once.
    let sharedOwnerMemo
    const sharedOwner = () => {
      if (sharedOwnerMemo === undefined) { try { sharedOwnerMemo = require('./lib/agent-sessions').sharedStoreOwner() } catch { sharedOwnerMemo = null } }
      return sharedOwnerMemo
    }
    const sessions = []

    // Scan all project dirs for session JSON files (the 1.3.x CLI store). A machine with only
    // IRIS Desktop has no such directory, and that is not "no sessions" — Desktop's SQLite and the
    // running servers are asked below.
    const projectDirs = !fs.existsSync(ocDir) ? [] : fs.readdirSync(ocDir).filter(d => {
      try { return fs.statSync(path.join(ocDir, d)).isDirectory() } catch { return false }
    })

    // The NEWEST `limit` files, chosen by mtime BEFORE anything is read (#191011). This read every
    // file — 232 on a measured Mac, each with a readdir of its messages and a read of its newest
    // one — then kept 25. Synchronously, on the heartbeat's path: at load 15 it took 4.7–10.8 s,
    // over the refresh timeout, and froze the daemon (/health 14.8 s). claude-code already did this.
    const withCounts = req.query.counts !== '0'
    const candidates = []
    for (const projDir of projectDirs) {
      const projPath = path.join(ocDir, projDir)
      for (const f of fs.readdirSync(projPath)) {
        if (!f.endsWith('.json')) continue
        try { candidates.push({ projPath, file: f, mtime: fs.statSync(path.join(projPath, f)).mtimeMs }) } catch { /* vanished */ }
      }
    }
    candidates.sort((a, b) => b.mtime - a.mtime)
    timer.mark('scan_files')

    for (const { projPath, file } of candidates.slice(0, limit)) {
      {
        try {
          const raw = fs.readFileSync(path.join(projPath, file), 'utf8')
          const data = JSON.parse(raw)
          if (!data.id) continue

          // Count messages for this session
          let messageCount = withCounts ? 0 : null // not counted ≠ zero
          const msgDir = path.join(process.env.HOME, '.local', 'share', 'opencode', 'storage', 'message', data.id)
          if (withCounts && fs.existsSync(msgDir)) {
            try { messageCount = fs.readdirSync(msgDir).filter(f => f.endsWith('.json')).length } catch { /* skip */ }
          }

          sessions.push({
            session_id: data.id,
            name: data.title || data.slug || 'OpenCode Session',
            project_path: data.directory || null,
            // Were both hardcoded null, so half the fleet's sessions had no model —
            // measured 10 of 20 on each of two machines. Both reads are BOUNDED: the model
            // is one file (newest message only, of hundreds), the branch is one small file
            // (.git/HEAD, no subprocess). Unbounded per-session reads on a listing that
            // feeds the heartbeat is what wedged a node for 26 hours (#182371).
            git_branch: readGitBranch(data.directory),
            model: readOpencodeModel(msgDir),
            created_at: data.time && data.time.created ? new Date(data.time.created).toISOString() : null,
            updated_at: data.time && data.time.updated ? new Date(data.time.updated).toISOString() : null,
            message_count: messageCount,
            provider: 'opencode',
            // Whose session (#195015, #195094): an IRIS-marked build, else whichever of IRIS and stock
            // OpenCode is installed here — both write this shared store. null when both are.
            tool: require('./lib/agent-sessions').toolOfOpencodeRow({ version: data.version, store: path.dirname(path.dirname(ocDir)) }, undefined, { shared: sharedOwner() }),
            tool_version: typeof data.version === 'string' && data.version ? data.version : null,
            summary: data.summary || null,
            parent_id: data.parentID || null
          })
        } catch { /* skip unreadable files */ }
      }
    }

    // Three sources, one row per session (epic #189446 K2, #190648). The scan above sees only the
    // 1.3.x CLI's files; IRIS Desktop keeps its chats in SQLite, so without the next two the
    // machine you sit at was the one the fleet knew least about (a Mac listed 25 opencode
    // sessions, none of them Desktop's). Desktop's database is read even while Desktop is closed;
    // the running servers report what is live and any store not under ~/.iris/accounts.
    timer.mark('read_files')
    const { listDesktopSessions } = require('./lib/desktop-sessions')
    const desktop = listDesktopSessions({ limit, readGitBranch, shared: sharedOwner() })
    timer.mark('desktop_sqlite')
    const { listServerSessions, mergeSessionRows } = require('./lib/server-sessions')
    const servers = await sessionServerCandidatesAsync()
    timer.mark('find_servers')
    // A server that refused contributes nothing, like one that is down, so say so in the answer.
    const refused = []
    const askServer = (url, timeoutMs) => fetchJsonFromSessionServer(url, timeoutMs, refused)
    const refusedField = () => (refused.length ? { servers_refused: refused } : {})
    const fromServers = await listServerSessions({ servers, fetchJson: askServer, limit })
    timer.mark('ask_servers')
    // Which servers are IRIS and which stock OpenCode (#195015): published IRIS records, else the
    // server's own version. A server row whose session carried no version takes its server's tool.
    const { engineVersions } = require('./lib/server-sessions')
    const { identifyEngines } = require('./lib/agent-sessions')
    const engines = identifyEngines({ published: require('./lib/engine-auth').publishedEngines(), health: await engineVersions({ servers, fetchJson: askServer }) })
    const engineTool = new Map(engines.map((e) => [e.url, e.tool]))
    for (const r of fromServers.rows) if (!r.tool && engineTool.has(r.server)) r.tool = engineTool.get(r.server)
    timer.mark('identify_engines')
    // Freshest row wins per id, gaps filled from the others.
    const page = mergeSessionRows(mergeSessionRows(sessions, desktop), fromServers.rows, limit)

    // `?live=1`: ask the servers RUNNING these sessions which are working right now (epic
    // #185632, step 4b). `updated_at` can only say a file changed recently; opencode's
    // /session/status says busy. A session absent from every answer stays `activity: null` —
    // unmeasured, never "idle" — because only the server running a session reports it.
    if (req.query.live === '1') {
      const { opencodeActivity } = require('./lib/opencode-activity')
      const live = await opencodeActivity({ sessions: page, servers, fetchJson: askServer })
      timer.mark('live_activity')
      for (const s of page) s.activity = live.activity[s.session_id] || null
      // A permission prompt or question the engine is HOLDING for a person (#190649) — reported in
      // the same `waiting` shape as Claude Code, so needs_you and `iris hive answer` just work.
      // Only recently active directories are asked: asking loads an instance on that server.
      const { pendingBySession } = require('./lib/opencode-pending')
      const { ACTIVITY_WINDOW_MS } = require('./lib/opencode-activity')
      const recentDirs = page
        .filter((s) => s.project_path && Date.now() - Date.parse(s.updated_at || 0) <= ACTIVITY_WINDOW_MS)
        .map((s) => s.project_path)
      const pending = await pendingBySession({ servers, directories: recentDirs, fetchJson: askServer })
      timer.mark('pending_questions')
      for (const s of page) { const p = pending.get(s.session_id); if (p) s.waiting = p.waiting }
      return finish({ sessions: page, engines, activity_checked: { servers: live.servers, directories: live.directories, errors: live.errors }, servers_answered: fromServers.answered, ...refusedField() })
    }

    finish({ sessions: page, engines, servers_answered: fromServers.answered, ...refusedField() })
  } catch (err) {
    console.log(`[opencode] List sessions failed: ${err.message}`)
    finish({ sessions: [], error: err.message })
  }
})

// ─── Discover All Sessions Across Providers ─────────────────────

app.get('/api/discover', async (req, res) => {
  // Re-use the claude-code list endpoint internally
  try {
    const limit = parseInt(req.query.limit) || 20
    const claudeResp = await new Promise((resolve) => {
      const mockReq = { query: { limit } }
      const mockRes = { json: (data) => resolve(data) }
      // Call the list handler directly isn't clean, so just fetch from self
      resolve({ sessions: [] })
    })

    // Fetch from our own endpoints
    const http = require('http')
    const fetchLocal = (urlPath) => new Promise((resolve) => {
      http.get(`http://localhost:${PORT}${urlPath}?limit=${limit}`, (r) => {
        let body = ''
        r.on('data', d => { body += d })
        r.on('end', () => resolve(tryJSON(body) || { sessions: [] }))
      }).on('error', () => resolve({ sessions: [] }))
    })

    const [claude, opencode, ollama] = await Promise.all([
      fetchLocal('/api/sessions/claude-code'),
      fetchLocal('/api/sessions/opencode'),
      fetchLocal('/api/sessions/ollama')
    ])

    res.json({
      claude_code: claude.sessions || [],
      opencode: opencode.sessions || [],
      ollama: ollama.sessions || []
    })
  } catch (err) {
    console.log(`[discover] Error: ${err.message}`)
    res.json({ claude_code: [], opencode: [], ollama: [] })
  }
})

// ─── Open in Terminal ────────────────────────────────────────────

app.post('/api/sessions/open-terminal', (req, res) => {
  const { command, provider, session_id, project_path } = req.body

  // Build the command if not provided directly
  let cmd = command
  if (!cmd) {
    if (provider === 'claude_code' || provider === 'claude-code') {
      { let bin = 'claude'; try { bin = claudeBin() } catch { /* the terminal's own PATH may still have it */ }
        cmd = session_id ? `${bin} --resume ${session_id}` : bin }
    } else if (provider === 'opencode') {
      cmd = OPENCODE_BIN
    } else if (provider === 'ollama') {
      cmd = session_id ? `ollama run ${session_id}` : 'ollama run llama3.2'
    } else {
      cmd = 'openclaw'
    }
    if (project_path) cmd = `cd ${project_path} && ${cmd}`
  }

  console.log(`[open-terminal] Opening: ${cmd}`)

  // macOS: use osascript to open a new Terminal.app window with the command
  if (process.platform === 'darwin') {
    const escaped = cmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const script = `tell application "Terminal"
      activate
      do script "${escaped}"
    end tell`

    const proc = spawn('osascript', ['-e', script], { stdio: 'ignore', detached: true })
    proc.unref()
    return res.json({ ok: true, method: 'terminal.app', command: cmd })
  }

  // Linux: try common terminal emulators
  if (process.platform === 'linux') {
    const terminals = ['gnome-terminal', 'xterm', 'konsole']
    for (const term of terminals) {
      try {
        const proc = spawn(term, ['--', 'bash', '-c', cmd], { stdio: 'ignore', detached: true })
        proc.unref()
        return res.json({ ok: true, method: term, command: cmd })
      } catch { /* try next */ }
    }
  }

  // Fallback: return the command so the frontend can copy it
  res.json({ ok: false, method: 'clipboard', command: cmd })
})

// ─── File System Bridge ─────────────────────────────────────────

// Load bridge config
let bridgeConfig = { fileSystem: { enabled: false }, auth: { apiKey: 'bridge-secret-key' } }
try {
  bridgeConfig = JSON.parse(fs.readFileSync(path.join(__dirname, '.bridge-config.json'), 'utf8'))
  console.log('[fs-bridge] Config loaded:', {
    enabled: bridgeConfig.fileSystem?.enabled,
    roots: bridgeConfig.fileSystem?.allowedRoots?.length || 0,
    executeEnabled: bridgeConfig.fileSystem?.executeEnabled
  })
} catch { console.log('[fs-bridge] No .bridge-config.json found, file system endpoints disabled') }

/**
 * Resolve ~ to home directory and normalize path
 */
function resolvePath (p) {
  if (!p) return null
  if (p.startsWith('~/') || p === '~') {
    p = path.join(process.env.HOME, p.slice(1))
  }
  return path.resolve(p)
}

/**
 * Make allowedRoots portable (#119999).
 *
 * The shipped .bridge-config.json may carry a dev-specific path
 * (e.g. ~/Sites/freelabel/fl-docker-dev/) that does not exist on a client
 * machine — leaving the file bridge with no usable root and silently broken.
 * Keep only configured roots that actually exist; if none do, fall back to a
 * real directory derived from the environment (project path → cwd → home).
 */
function normalizeAllowedRoots () {
  const fsCfg = bridgeConfig.fileSystem
  if (!fsCfg || !fsCfg.enabled) return
  const configured = (fsCfg.allowedRoots || [])
  const existing = configured.filter((r) => {
    try { const rp = resolvePath(r); return rp && fs.existsSync(rp) } catch { return false }
  })
  if (existing.length > 0) {
    fsCfg.allowedRoots = existing
    return
  }
  const fallback = [
    process.env.FREELABEL_PATH,
    process.env.IRIS_PROJECT_ROOT,
    process.cwd(),
    process.env.HOME
  ].find((p) => { try { return p && fs.existsSync(resolvePath(p)) } catch { return false } })
  fsCfg.allowedRoots = fallback ? [fallback] : []
  console.log('[fs-bridge] allowedRoots had no existing paths; defaulting to', fsCfg.allowedRoots)
}
normalizeAllowedRoots()

/**
 * Check if a path is within allowed roots
 */
function isPathAllowed (resolvedPath) {
  const roots = (bridgeConfig.fileSystem?.allowedRoots || []).map(r => resolvePath(r))
  if (roots.length === 0) return false
  return roots.some(root => resolvedPath.startsWith(root))
}

/**
 * Check if a path matches denied patterns
 */
function isPathDenied (resolvedPath) {
  const denied = bridgeConfig.fileSystem?.deniedPaths || []
  const basename = path.basename(resolvedPath)
  const fullPath = resolvedPath

  for (const pattern of denied) {
    // Exact basename match
    if (basename === pattern) return true
    // Glob-style match (*.key, credentials*)
    if (pattern.startsWith('*') && basename.endsWith(pattern.slice(1))) return true
    if (pattern.endsWith('*') && basename.startsWith(pattern.slice(0, -1))) return true
    // Directory match (.ssh)
    if (fullPath.includes(`/${pattern}/`) || fullPath.endsWith(`/${pattern}`)) return true
  }
  return false
}

/**
 * Auth middleware for file system endpoints
 */
function fsAuth (req, res, next) {
  if (!bridgeConfig.fileSystem?.enabled) {
    return res.status(403).json({ error: 'File system bridge is disabled' })
  }
  // Note: global bridgeAuth middleware already validates X-Bridge-Key.
  // This is defense-in-depth — also check the config-level API key if set.
  const key = req.headers['x-bridge-key']
  if (bridgeConfig.auth?.apiKey && key !== bridgeConfig.auth.apiKey) {
    return res.status(401).json({ error: 'Unauthorized: invalid or missing X-Bridge-Key header' })
  }
  next()
}

/**
 * Validate and resolve a path, returning error message or null
 */
function validatePath (rawPath) {
  if (!rawPath) return 'path parameter is required'
  const resolved = resolvePath(rawPath)
  if (!isPathAllowed(resolved)) {
    return `Path not allowed: ${rawPath} is outside configured roots`
  }
  if (isPathDenied(resolved)) {
    return `Access denied: ${rawPath} matches a blocked pattern`
  }
  return null
}

// GET /api/files/read - Read a file
app.get('/api/files/read', fsAuth, (req, res) => {
  const rawPath = req.query.path
  const limit = parseInt(req.query.limit) || 200
  const maxBytes = bridgeConfig.fileSystem?.maxReadBytes || 102400

  const err = validatePath(rawPath)
  if (err) return res.status(403).json({ error: err })

  const resolved = resolvePath(rawPath)

  try {
    if (!fs.existsSync(resolved)) {
      return res.status(404).json({ error: `File not found: ${rawPath}` })
    }

    const stat = fs.statSync(resolved)
    if (stat.isDirectory()) {
      return res.status(400).json({ error: `Path is a directory, not a file: ${rawPath}` })
    }

    let content = fs.readFileSync(resolved, 'utf8')
    let truncated = false

    // Truncate by bytes
    if (Buffer.byteLength(content) > maxBytes) {
      content = content.slice(0, maxBytes)
      truncated = true
    }

    // Truncate by lines
    const lines = content.split('\n')
    if (lines.length > limit) {
      content = lines.slice(0, limit).join('\n')
      truncated = true
    }

    res.json({
      path: rawPath,
      content,
      lines: Math.min(lines.length, limit),
      size_bytes: stat.size,
      truncated
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// POST /api/files/write - Write a file
app.post('/api/files/write', fsAuth, (req, res) => {
  const { path: rawPath, content } = req.body
  const maxBytes = bridgeConfig.fileSystem?.maxWriteBytes || 51200

  const err = validatePath(rawPath)
  if (err) return res.status(403).json({ error: err })

  if (content === undefined || content === null) {
    return res.status(400).json({ error: 'content is required' })
  }

  if (Buffer.byteLength(content) > maxBytes) {
    return res.status(400).json({ error: `Content exceeds max write size (${maxBytes} bytes)` })
  }

  const resolved = resolvePath(rawPath)

  try {
    // Create parent directories if needed
    const dir = path.dirname(resolved)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }

    fs.writeFileSync(resolved, content, 'utf8')
    res.json({
      success: true,
      path: rawPath,
      bytes_written: Buffer.byteLength(content)
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// GET /api/files/list - List directory contents
app.get('/api/files/list', fsAuth, (req, res) => {
  const rawPath = req.query.path
  const pattern = req.query.pattern || '*'
  const recursive = req.query.recursive === 'true'

  const err = validatePath(rawPath)
  if (err) return res.status(403).json({ error: err })

  const resolved = resolvePath(rawPath)

  try {
    if (!fs.existsSync(resolved)) {
      return res.status(404).json({ error: `Directory not found: ${rawPath}` })
    }

    const stat = fs.statSync(resolved)
    if (!stat.isDirectory()) {
      return res.status(400).json({ error: `Path is a file, not a directory: ${rawPath}` })
    }

    const results = []

    function scanDir (dirPath, depth = 0) {
      if (depth > 5) return // Max depth safety
      const entries = fs.readdirSync(dirPath, { withFileTypes: true })
      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name)
        const relativePath = path.relative(resolved, fullPath)

        // Check pattern match (simple glob)
        if (pattern !== '*') {
          const ext = pattern.startsWith('*.') ? pattern.slice(1) : null
          if (ext && !entry.name.endsWith(ext)) {
            if (!entry.isDirectory()) continue
          }
        }

        if (entry.isFile()) {
          results.push({
            name: entry.name,
            path: relativePath,
            type: 'file',
            size: fs.statSync(fullPath).size
          })
        } else if (entry.isDirectory()) {
          results.push({
            name: entry.name,
            path: relativePath,
            type: 'directory'
          })
          if (recursive) {
            scanDir(fullPath, depth + 1)
          }
        }

        if (results.length >= 500) return // Safety limit
      }
    }

    scanDir(resolved)

    res.json({
      path: rawPath,
      pattern,
      recursive,
      files: results,
      count: results.length
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// GET /api/files/search - Search file contents (like grep)
app.get('/api/files/search', fsAuth, (req, res) => {
  const rawPath = req.query.path
  const query = req.query.query
  const fileGlob = req.query.glob || '*'

  const err = validatePath(rawPath)
  if (err) return res.status(403).json({ error: err })

  if (!query) return res.status(400).json({ error: 'query parameter is required' })

  const resolved = resolvePath(rawPath)

  try {
    if (!fs.existsSync(resolved)) {
      return res.status(404).json({ error: `Directory not found: ${rawPath}` })
    }

    const results = []
    const maxResults = 50

    function searchDir (dirPath, depth = 0) {
      if (depth > 5 || results.length >= maxResults) return
      const entries = fs.readdirSync(dirPath, { withFileTypes: true })

      for (const entry of entries) {
        if (results.length >= maxResults) break
        const fullPath = path.join(dirPath, entry.name)

        if (entry.isDirectory()) {
          // Skip node_modules, vendor, .git
          if (['node_modules', 'vendor', '.git', 'storage'].includes(entry.name)) continue
          searchDir(fullPath, depth + 1)
        } else if (entry.isFile()) {
          // Check glob pattern
          if (fileGlob !== '*') {
            const ext = fileGlob.startsWith('*.') ? fileGlob.slice(1) : null
            if (ext && !entry.name.endsWith(ext)) continue
          }

          // Skip binary/large files
          try {
            const stat = fs.statSync(fullPath)
            if (stat.size > 1024 * 1024) continue // Skip files > 1MB
          } catch { continue }

          try {
            const content = fs.readFileSync(fullPath, 'utf8')
            const lines = content.split('\n')
            for (let i = 0; i < lines.length; i++) {
              if (results.length >= maxResults) break
              if (lines[i].includes(query)) {
                results.push({
                  file: path.relative(resolved, fullPath),
                  line: i + 1,
                  content: lines[i].trim().slice(0, 200)
                })
              }
            }
          } catch { /* skip unreadable files */ }
        }
      }
    }

    searchDir(resolved)

    res.json({
      path: rawPath,
      query,
      glob: fileGlob,
      matches: results,
      count: results.length,
      truncated: results.length >= maxResults
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// POST /api/files/execute - Execute a shell command
app.post('/api/files/execute', fsAuth, (req, res) => {
  if (!bridgeConfig.fileSystem?.executeEnabled) {
    return res.status(403).json({ error: 'Command execution is disabled in bridge config' })
  }

  const { command, cwd: rawCwd } = req.body
  const timeout = Math.min(
    parseInt(req.body.timeout) || bridgeConfig.fileSystem?.executeTimeout || 30,
    bridgeConfig.fileSystem?.executeMaxTimeout || 120
  )

  if (!command) return res.status(400).json({ error: 'command is required' })

  // Check command denylist
  const denyList = bridgeConfig.fileSystem?.executeDenyCommands || []
  for (const denied of denyList) {
    if (command.includes(denied)) {
      return res.status(403).json({ error: `Command blocked by security policy: contains "${denied}"` })
    }
  }

  // Validate cwd if provided
  let execCwd = process.env.HOME
  if (rawCwd) {
    const resolvedCwd = resolvePath(rawCwd)
    if (!isPathAllowed(resolvedCwd)) {
      return res.status(403).json({ error: `Working directory not allowed: ${rawCwd}` })
    }
    execCwd = resolvedCwd
  }

  const { execSync } = require('child_process')

  try {
    console.log(`[fs-bridge] Execute: ${command.slice(0, 100)} (cwd: ${execCwd}, timeout: ${timeout}s)`)

    const stdout = execSync(command, {
      cwd: execCwd,
      timeout: timeout * 1000,
      maxBuffer: 1024 * 1024, // 1MB
      encoding: 'utf8',
      env: { ...process.env, PATH: process.env.PATH }
    })

    res.json({
      stdout: stdout.slice(0, 102400), // 100KB max
      stderr: '',
      exitCode: 0,
      truncated: stdout.length > 102400
    })
  } catch (e) {
    // execSync throws on non-zero exit
    res.json({
      stdout: (e.stdout || '').slice(0, 102400),
      stderr: (e.stderr || e.message || '').slice(0, 10240),
      exitCode: e.status || 1,
      truncated: false
    })
  }
})

// ─── Auto-start previously configured messaging bots ────────────

async function autoStartBots () {
  const env = readBridgeEnv()

  if (env.TELEGRAM_BOT_TOKEN) {
    console.log('[auto-start] Found saved Telegram token, starting...')
    try {
      await startTelegram(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_API_BASE_URL)
    } catch (err) {
      console.error(`[auto-start] Telegram failed: ${err.message}`)
    }
  }

  // Fetch bloq-linked Discord bots from API first (they have bloq_id context)
  const apiUrl = env.DISCORD_API_BASE_URL || 'http://localhost:8000'
  try {
    const resp = await fetch(`${apiUrl}/api/v6/channels/discord/active-bots`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10000)
    })
    if (resp.ok) {
      const data = await resp.json()
      const bots = data.bots || []
      if (bots.length > 0) {
        console.log(`[auto-start] Found ${bots.length} bloq-linked Discord bot(s) from API`)
      }
      for (const bot of bots) {
        if (discordBots.has(bot.bot_token)) continue
        try {
          await startDiscordBot(bot.bot_token, bot.bloq_id, apiUrl)
        } catch (err) {
          console.error(`[auto-start] Discord (bloq ${bot.bloq_id}) failed: ${err.message}`)
        }
      }
    }
  } catch (err) {
    console.warn(`[auto-start] Could not fetch active Discord bots from API: ${err.message}`)
  }

  // Legacy fallback: start env token only if not already running from API
  if (env.DISCORD_BOT_TOKEN && !discordBots.has(env.DISCORD_BOT_TOKEN)) {
    console.log('[auto-start] Starting Discord from env token (no API match)...')
    try {
      await startDiscord(env.DISCORD_BOT_TOKEN, env.DISCORD_API_BASE_URL)
    } catch (err) {
      console.error(`[auto-start] Discord (legacy) failed: ${err.message}`)
    }
  }

  if (env.IMESSAGE_ENABLED === 'true') {
    const driverType = env.IMESSAGE_DRIVER || 'bluebubbles'

    // Only auto-start BlueBubbles if credentials are present
    const canStart = driverType === 'bluebubbles'
      ? (env.BLUEBUBBLES_URL && env.BLUEBUBBLES_PASSWORD)
      : (driverType === 'native' || driverType === 'native-imessage')

    if (!canStart) {
      console.warn(`[auto-start] iMessage (${driverType}) skipped: missing config`)
    } else {
      console.log(`[auto-start] Found saved iMessage config (driver: ${driverType}), starting...`)
      try {
        const config = {
          enabled: true,
          driver: driverType,
          ...(driverType === 'bluebubbles' && {
            bluebubbles: {
              url: env.BLUEBUBBLES_URL,
              password: env.BLUEBUBBLES_PASSWORD,
              webhookPath: '/webhook/bluebubbles'
            }
          }),
          ...((driverType === 'native' || driverType === 'native-imessage') && {
            native: {
              pollInterval: parseInt(env.IMESSAGE_POLL_INTERVAL) || 3000
            }
          }),
          dmPolicy: env.IMESSAGE_DM_POLICY || 'pairing',
          groupPolicy: env.IMESSAGE_GROUP_POLICY || 'closed',
          allowlist: env.IMESSAGE_ALLOWLIST ? env.IMESSAGE_ALLOWLIST.split(',') : [],
          apiBaseUrl: env.IMESSAGE_API_BASE_URL || 'http://localhost:8000'
        }
        iMessageChannel = new IMessageChannel(config)
        await iMessageChannel.start()
      } catch (err) {
        console.error(`[auto-start] iMessage failed: ${err.message}`)
        iMessageChannel = null
      }
    }
  }

  // ─── R1 ───
  // Safe to attach to `server` here: autoStartBots() is invoked from inside the
  // app.listen callback, so the HTTP server is already listening.
  if (env.R1_ENABLED === 'true') {
    const mode = env.R1_MODE || 'chat'
    if (mode === 'chat' && !env.R1_AGENT_ID) {
      console.warn('[auto-start] R1 skipped: chat mode with no R1_AGENT_ID')
    } else {
      console.log(`[auto-start] Found saved R1 config (mode: ${mode}), starting...`)
      try {
        r1Channel = new R1Channel(buildR1Config({
          mode,
          dialect: env.R1_DIALECT,
          capture: env.R1_CAPTURE === '1',
          path: env.R1_PATH,
          agent_id: env.R1_AGENT_ID,
          bloq_id: env.R1_BLOQ_ID,
          user_id: env.R1_USER_ID,
          language: env.R1_LANGUAGE,
          glossary: env.R1_GLOSSARY,
          iris_api_url: env.R1_IRIS_API_URL
        }, server))
        await r1Channel.start()
        console.log(`[auto-start] R1 gateway up — ${r1Devices.list().length} device(s) paired`)
      } catch (err) {
        console.error(`[auto-start] R1 failed: ${err.message}`)
        r1Channel = null
      }
    }
  }
}

// ─── Auto-Start Daemon (Embedded Mode) ────────────────────────────

let pendingEmbeddedDaemon = null
let embeddedDaemonRetry = null

async function autoStartDaemon () {
  // Skip if daemon.js already started its own daemon (prevents double Pusher subscription)
  if (process.env._DAEMON_STARTED === '1') {
    console.log('[daemon] Skipping embedded daemon — daemon.js already started one')
    return
  }

  // Check for daemon credentials: env vars or ~/.iris/config.json
  const isLocalMode = process.argv.includes('--local') || process.env.IRIS_LOCAL === '1'
  const LOCAL_IRIS_URL = 'https://local.iris.freelabel.net'

  let apiKey = process.env.NODE_API_KEY
  let apiUrl = process.env.IRIS_API_URL || (isLocalMode ? LOCAL_IRIS_URL : null)
  let pusherKey = process.env.PUSHER_KEY
  let pusherCluster = process.env.PUSHER_CLUSTER

  if (!apiKey) {
    // Try ~/.iris/config.json
    try {
      const configPath = path.join(process.env.HOME, '.iris', 'config.json')
      if (fs.existsSync(configPath)) {
        const fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
        // In local mode, prefer local_api_key — skip daemon if not available
        if (isLocalMode) {
          apiKey = fileConfig.local_api_key || null
          if (!apiKey) {
            console.log('[daemon] Local mode but no local_api_key in ~/.iris/config.json — daemon not started')
            console.log('[daemon] To enable: add "local_api_key" to ~/.iris/config.json (register a node on local iris-api)')
            console.log('[daemon] Bridge is running in bridge-only mode (no daemon)')
            return
          }
        } else {
          apiKey = fileConfig.node_api_key
        }
        // Accept both field names: api_url (installer writes this) and iris_api_url (legacy)
        apiUrl = apiUrl || (isLocalMode ? LOCAL_IRIS_URL : (fileConfig.api_url || fileConfig.iris_api_url))
        pusherKey = pusherKey || fileConfig.pusher_key
        pusherCluster = pusherCluster || fileConfig.pusher_cluster
      }
    } catch { /* no config file */ }
  }

  if (!apiKey && !isLocalMode) {
    // The daemon is the ONE writer of the node key (#185896): with no key but a signed-in account,
    // enroll this machine here instead of waiting for an installer step that no longer exists.
    const { healNodeKey, nodeApiUrl, readAccount } = require('./daemon/node-key-heal')
    if (readAccount()) {
      const r = await healNodeKey({
        apiUrl: nodeApiUrl(apiUrl),
        nodeName: require('os').hostname(),
        configPath: path.join(process.env.HOME, '.iris', 'config.json'),
        capabilities: { os: process.platform, arch: process.arch }
      })
      if (r.healed) apiKey = r.apiKey
    }
  }

  if (!apiKey) {
    console.log('[daemon] Not enrolled and not signed in — daemon not started (bridge-only mode)')
    console.log('[daemon] Sign in (the IRIS app, or: iris auth login). This re-checks every 60s.')
    if (!isLocalMode && !embeddedDaemonRetry) {
      embeddedDaemonRetry = setTimeout(() => { embeddedDaemonRetry = null; autoStartDaemon() }, 60 * 1000)
    }
    return
  }

  console.log('[daemon] NODE_API_KEY detected — starting embedded daemon...')

  try {
    const { Daemon } = require('./daemon/index')
    const { nodeApiUrl } = require('./daemon/node-key-heal')
    const daemonConfig = {
      apiKey,
      apiUrl: nodeApiUrl(apiUrl),
      dataDir: process.env.DAEMON_DATA_DIR || path.join(__dirname, '..', 'daemon-data'),
      flApiPath: process.env.FL_API_PATH || null,
      pusherKey,
      pusherCluster: pusherCluster || 'us2',
      externalApp: app // mount daemon routes on bridge's express app
    }

    // Reuse the instance across retries — start() is written to be re-invoked (daemon.js does the
    // same), and a fresh Daemon per attempt would leak its intervals.
    embeddedDaemon = pendingEmbeddedDaemon || new Daemon(daemonConfig)
    pendingEmbeddedDaemon = embeddedDaemon
    await embeddedDaemon.start()
    pendingEmbeddedDaemon = null
    console.log('[daemon] Embedded daemon started successfully — bridge + daemon on single port')

    // Alias daemon routes at root level so frontend can call /files, /processes, etc.
    // without the /daemon prefix (which is only used in embedded mode)
    const daemonPaths = ['/files', '/processes', '/capacity', '/profile', '/sessions', '/pause', '/resume', '/ingest', '/queue', '/health']
    app.use((req, res, next) => {
      if (embeddedDaemon && daemonPaths.some(p => req.path === p || req.path.startsWith(p + '/'))) {
        req.url = '/daemon' + req.url
      }
      next()
    })
    console.log('[daemon] Alias routes: /files, /processes, /capacity → /daemon/*')
  } catch (err) {
    console.error(`[daemon] Failed to start embedded daemon: ${err.message}`)
    embeddedDaemon = null
    // A rejected node key used to leave the bridge in bridge-only mode until someone restarted it —
    // so signing in afterwards fixed nothing. Re-check every minute, like the update check: start()
    // re-registers from the signed-in account, so signing in at ANY point heals the node (#185896).
    const { isRejectedKey } = require('./daemon/node-key-heal')
    if (isRejectedKey(err) && !embeddedDaemonRetry) {
      console.error('[daemon] Will re-check in 60s. Signing in (the IRIS app, or: iris auth login) repairs this automatically.')
      embeddedDaemonRetry = setTimeout(() => { embeddedDaemonRetry = null; autoStartDaemon() }, 60 * 1000)
    }
  }
}

// ─── Start ───────────────────────────────────────────────────────

function fetchHealth (cb) {
  const http = require('http')
  http.get(`http://localhost:${PORT}/health`, (res) => {
    let body = ''
    res.on('data', d => { body += d })
    res.on('end', () => {
      try { cb(null, JSON.parse(body)) } catch { cb(new Error('parse')) }
    })
  }).on('error', cb)
}

function attachToExistingBridge () {
  let lastLine = ''

  function printStatus (h) {
    const daemonStatus = h.daemon?.status || 'stopped'
    const nodeId = h.daemon?.node_id ? h.daemon.node_id.substring(0, 8) + '...' : 'n/a'
    const activeTasks = h.daemon?.active_tasks ?? '?'
    const ts = new Date().toLocaleTimeString()
    const line = `[${ts}] bridge=ok  daemon=${daemonStatus}  node=${nodeId}  tasks=${activeTasks}`
    if (line !== lastLine) {
      process.stdout.write('\r\x1b[K' + line)
      lastLine = line
    }
  }

  fetchHealth((err, h) => {
    if (err || !h) {
      console.log(`\n⚡ Port ${PORT} is in use by an unknown process.`)
      console.log(`   Free it: kill $(lsof -ti:${PORT})\n`)
      process.exit(1)
      return
    }

    const nodeId = h.daemon?.node_id ? h.daemon.node_id.substring(0, 8) + '...' : 'n/a'
    console.log(`\n⚡ Bridge already running on :${PORT} — attaching as monitor`)
    console.log(`   Daemon : ${h.daemon?.status || 'stopped'}  node=${nodeId}`)
    console.log(`   Ctrl+C to detach  |  npm run bridge:kill to stop\n`)

    printStatus(h)

    const interval = setInterval(() => {
      fetchHealth((err2, h2) => {
        if (err2) {
          clearInterval(interval)
          console.log('\n[monitor] Bridge stopped.')
          process.exit(0)
        } else {
          printStatus(h2)
        }
      })
    }, 3000)

    process.on('SIGINT', () => {
      clearInterval(interval)
      console.log('\n[monitor] Detached (bridge still running).')
      process.exit(0)
    })
  })
}

const BIND_HOST = process.env.BRIDGE_BIND_HOST || '127.0.0.1'
const server = app.listen(PORT, BIND_HOST, () => {
  console.log(`\nCoding Agent Bridge on http://${BIND_HOST}:${PORT}`)
  console.log(`Auth token: ${TOKEN_PATH} (${getToken().substring(0, 8)}...)`)
  console.log(`Providers: claude (${process.env.HOME}), opencode, ollama (${OLLAMA_HOST})`)
  console.log(`\nEndpoints:`)
  console.log(`  GET  /health`)
  console.log(`  GET  /api/config`)
  console.log(`  GET  /api/environment`)
  console.log(`  GET  /api/discover`)
  console.log(`  POST /api/providers/telegram`)
  console.log(`  DELETE /api/providers/telegram`)
  console.log(`  POST /api/providers/discord`)
  console.log(`  DELETE /api/providers/discord`)
  console.log(`  POST /api/providers/imessage`)
  console.log(`  DELETE /api/providers/imessage`)
  console.log(`  POST /webhook/bluebubbles`)
  console.log(`  GET/POST/DELETE /api/providers/r1     (Rabbit R1 gateway)`)
  console.log(`  GET/POST /api/r1/devices              (pair a handheld)`)
  console.log(`  GET  /api/sessions/claude-code`)
  console.log(`  POST /api/sessions/claude-code`)
  console.log(`  POST /api/sessions/claude-code/:id/message`)
  console.log(`  GET  /api/sessions/opencode`)
  console.log(`  POST /api/sessions/opencode`)
  console.log(`  POST /api/sessions/opencode/:id/message`)
  console.log(`  GET  /api/sessions/opencode/:id/history`)
  console.log(`  GET  /api/ollama/models`)
  console.log(`  GET  /api/sessions/ollama`)
  console.log(`  POST /api/sessions/ollama`)
  console.log(`  POST /api/sessions/ollama/:id/message`)
  console.log(`  GET  /api/sessions/ollama/:id/history`)
  console.log(`  DELETE /api/sessions/ollama/:id`)
  console.log(`  POST /api/sessions/open-terminal`)
  console.log(`  GET  /daemon/health          (if daemon enabled)`)
  console.log(`  GET  /daemon/capacity         (if daemon enabled)`)
  console.log(`  GET  /daemon/sessions         (if daemon enabled)`)
  if (bridgeConfig.fileSystem?.enabled) {
    console.log(`  GET  /api/files/read`)
    console.log(`  POST /api/files/write`)
    console.log(`  GET  /api/files/list`)
    console.log(`  GET  /api/files/search`)
    console.log(`  POST /api/files/execute`)
  }
  console.log()

  // Load persisted Ollama sessions
  loadOllamaSessions()

  // Auto-start saved messaging bots after server is listening
  autoStartBots()

  // Auto-start daemon if credentials are available (embedded mode — one process)
  autoStartDaemon()
})

// Graceful shutdown — clean up daemon, Pusher connections, and exit cleanly
async function gracefulShutdown (signal) {
  console.log(`\n[bridge] ${signal} received — shutting down...`)
  if (embeddedDaemon) {
    try { await embeddedDaemon.shutdown(signal) } catch { /* best effort */ }
  }
  server.close(() => {
    console.log('[bridge] Server closed.')
    process.exit(0)
  })
  // Force exit after 5s if connections hang
  setTimeout(() => process.exit(0), 5000)
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'))
process.on('SIGINT', () => gracefulShutdown('SIGINT'))

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    const { resolvePortConflict } = require('./lib/port-conflict-resolver')
    const isLocal = process.env.IRIS_LOCAL === '1' || process.argv.includes('--local')
    const result = resolvePortConflict(PORT, { isLocal })

    if (result.action === 'retry') {
      const delay = result.stopped === 'launchd' ? 2000 : 1500
      setTimeout(() => {
        // BIND_HOST, not '0.0.0.0'. The first listen honours BRIDGE_BIND_HOST (default 127.0.0.1)
        // but this retry hard-coded all interfaces, so any restart that collided on the port —
        // launchd's daemon already up plus a manual start — silently exposed the bridge (#185888).
        server.listen(PORT, BIND_HOST)
      }, delay)
      return
    }

    attachToExistingBridge()
  } else {
    console.error(`[bridge] Server error: ${err.message}`)
    process.exit(1)
  }
})
