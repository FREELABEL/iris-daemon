/**
 * TaskExecutor — Runs tasks on sovereign hardware.
 *
 * Creates an isolated workspace per task, spawns iris-code as a child
 * process, streams progress to the hub, and collects results.
 *
 * Security philosophy (adapted from Browser Use's hardening model):
 *   - Each task gets its own workspace directory — no cross-contamination
 *   - The executor should never expose cloud credentials to spawned processes
 *   - Environment variables are the attack surface — strip before spawning
 *
 * Gateway architecture (TODO — HiveGateway protocol):
 *   SovereignGateway  → local Ollama, local files, no proxy needed
 *   ProxiedGateway    → routes through iris-api for cloud services
 *   HybridGateway     → local-first, cloud-optional (our differentiator)
 *
 * The agent code shouldn't know which gateway it's using. Same interface,
 * same behavior, different backend. This is how we stay hardware-agnostic
 * while the giants remain trapped in their walled gardens.
 */

const { spawn, execSync, execFileSync, exec: execAsync } = require('child_process')
const { requireGit } = require('../lib/require-git')
const { OutputStreamer } = require('./output-streamer')
const { isPhiTask, refusalCode } = require('../lib/phi-task')
const phiVault = require('../lib/phi-vault')
const nodeVault = require('../lib/node-vault')
const portalCheckpoint = require('../lib/portal-checkpoint')
const { planPeerExec } = require('./peer-exec')
const sharedMachineGuard = require('./shared-machine-guard')
const fs = require('fs')
const path = require('path')
const os = require('os')
const https = require('https')
const http = require('http')
const crypto = require('crypto')
// Defensive load: tmux is an OPTIONAL accelerator. A missing/broken tmux-manager
// module must NEVER take down the whole daemon — degrade to direct spawn instead.
// (This is the hardening for #117200, where the module was absent on clients.)
let TmuxManager = null
try {
  ({ TmuxManager } = require('./tmux-manager'))
} catch (err) {
  console.warn(`[daemon] tmux-manager unavailable — Hive tasks will run via direct spawn (no tmux): ${err.message}`)
}

// Single local admission-control authority (idempotency + resource exclusion).
const { AdmissionGate } = require('./admission-gate')
const { BROWSER_LAUNCH_FAILURE_RE } = require('../lib/playwright-setup')
const { shellFor, scriptFor, pathDelimiterFor, describeSpawnFailure, interpreterFor, fileInvocationFor, generatedScriptFor, posixScriptPlan } = require('../lib/shell-for-platform')
// The user_script branch calls these. 1ab5101 (2026-08-28) wired them in without importing them
// and without defining getIsolationState, so every saved-script run that got past the pull died
// on a ReferenceError (#186174). Nothing reached that line until the auth fixes, so it hid.
const { planScriptExecution, nodePolicyFromEnv } = require('./sandbox')
const { materialiseAssets } = require('./script-assets')
const { probeIsolation } = require('./permission-probe')
const localLlm = require('./local-llm')

// `docker info` runs synchronously (up to 5s) and blocks the event loop, so measure at most once a
// minute. A stale answer only decides host-vs-sandbox for the next run; a re-probe fixes it.
let _isolationState = null
let _isolationAt = 0
async function getIsolationState () {
  if (!_isolationState || Date.now() - _isolationAt > 60000) {
    _isolationState = probeIsolation()
    _isolationAt = Date.now()
  }
  return _isolationState
}

/**
 * Task types whose `prompt` is NOT a shell command.
 *
 * The switch's `default` runs `/bin/bash -c task.prompt`, which is right for free-form
 * work and catastrophic for a structured type this daemon happens not to implement: it
 * executes the function name as a command and reports "exited with code 127", which the
 * cloud cannot distinguish from a real failure. Anything listed here fails LOUDLY as
 * unsupported instead, so the cloud can route to a node that does implement it.
 *
 * Add a type here whenever you add one that carries structured config.
 */
const KNOWN_STRUCTURED_TYPES = new Set(['bridge_call', 'browser_use', 'computer_use'])

// Resolve a Node 18+ binary path for child processes (Playwright requirement)
function resolveNode18Path () {
  const nvmDir = path.join(os.homedir(), '.nvm', 'versions', 'node')
  if (!fs.existsSync(nvmDir)) return null
  for (const major of [22, 20, 18]) {
    try {
      const dirs = fs.readdirSync(nvmDir).filter(d => d.startsWith(`v${major}.`)).sort().reverse()
      if (dirs.length > 0) {
        const binDir = path.join(nvmDir, dirs[0], 'bin')
        if (fs.existsSync(path.join(binDir, 'node'))) return binDir
      }
    } catch { /* skip */ }
  }
  return null
}

const _node18BinDir = resolveNode18Path()

/**
 * Sanitize a process name to prevent shell injection.
 * Only allows alphanumeric, dash, underscore, and dot.
 * @param {string} name - Raw process name from task config
 * @returns {string} Sanitized name safe for shell interpolation
 */
function sanitizeProcessName (name) {
  const clean = String(name || '').replace(/[^a-zA-Z0-9._-]/g, '')
  if (!clean || clean.length > 128) {
    throw new Error(`Invalid process name: must be 1-128 chars of [a-zA-Z0-9._-], got: "${String(name || '').substring(0, 50)}"`)
  }
  return clean
}

/**
 * Split a prompt string into key=value tokens, preserving values that contain spaces.
 * e.g. "courses limit=20 strategy=AI Course | V3 dry=1"
 * → ["courses", "limit=20", "strategy=AI Course | V3", "dry=1"]
 */
function parseKeyValuePrompt (prompt) {
  const tokens = []
  // Split on whitespace that is followed by a word= pattern (lookahead)
  // This keeps "AI Course | V3" together as part of strategy=...
  const parts = prompt.split(/\s+(?=\w+=)/)
  for (const part of parts) {
    // The first part might have the campaign name before a space
    if (!part.includes('=') && tokens.length === 0) {
      // "courses limit=20..." — first token before any key=value
      const spaceIdx = part.indexOf(' ')
      if (spaceIdx > 0) {
        tokens.push(part.slice(0, spaceIdx))
        tokens.push(part.slice(spaceIdx + 1))
      } else {
        tokens.push(part)
      }
    } else {
      tokens.push(part.trim())
    }
  }
  return tokens
}

// Load project .env vars that child processes need (n8n, etc.)
// Cached so we only read from disk once per daemon session.
let _projectEnvCache = null
function loadProjectEnv () {
  if (_projectEnvCache !== null) return _projectEnvCache
  _projectEnvCache = {}
  const envKeys = ['N8N_EMAIL', 'N8N_PASSWORD', 'N8N_URL', 'N8N_WORKFLOW_ID']
  // 1. Check ~/.iris/bridge/.env
  const bridgeEnv = path.join(os.homedir(), '.iris', 'bridge', '.env')
  // 2. Check freelabel fl-docker-dev/.env
  const flPath = findFreelabelPath()
  const flEnv = flPath ? path.join(flPath, 'fl-docker-dev', '.env') : null
  for (const envFile of [bridgeEnv, flEnv]) {
    if (!envFile || !fs.existsSync(envFile)) continue
    try {
      const lines = fs.readFileSync(envFile, 'utf-8').split('\n')
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const eq = trimmed.indexOf('=')
        if (eq < 1) continue
        const key = trimmed.slice(0, eq).trim()
        const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
        if (envKeys.includes(key) && val && !_projectEnvCache[key]) {
          _projectEnvCache[key] = val
        }
      }
    } catch { /* skip */ }
  }
  if (Object.keys(_projectEnvCache).length > 0) {
    console.log(`[executor] Loaded project env: ${Object.keys(_projectEnvCache).join(', ')}`)
  }
  return _projectEnvCache
}

// ── DB-driven campaign config (Phase 2) ──────────────────────────────────
// Fetches campaign configs from iris-api /api/v1/campaign-templates/daemon-configs
// Falls back to som-config.js if API is unavailable or returns empty.
// Cached for 5 minutes to avoid hammering the API on every task dispatch.
let _dbCampaignCache = null
let _dbCampaignCacheTs = 0
const DB_CAMPAIGN_CACHE_TTL = 5 * 60 * 1000 // 5 minutes

// Resolve the daemon's identity (user_id + API token) for server-to-server calls.
// On a fresh client machine the HEYIRIS_* env vars are unset, so we must fall back
// to the same stores the rest of the daemon uses (~/.iris/sdk/.env, ~/.iris/config.json)
// instead of the hardcoded user-1 default — otherwise we query the WRONG user's
// campaigns and SOM no-ops (bug #133634). Read once and memoize.
let _daemonIdentity = null
function resolveDaemonIdentity () {
  if (_daemonIdentity) return _daemonIdentity

  let userId = process.env.HEYIRIS_USER_ID || process.env.IRIS_USER_ID || null
  let token = process.env.HEYIRIS_TOKEN || process.env.IRIS_API_KEY || null

  // ~/.iris/sdk/.env (written by iris auth login) — IRIS_USER_ID / IRIS_API_KEY
  try {
    const sdkEnv = path.join(os.homedir(), '.iris', 'sdk', '.env')
    if (fs.existsSync(sdkEnv)) {
      const raw = fs.readFileSync(sdkEnv, 'utf8')
      if (!userId) userId = (raw.match(/^IRIS_USER_ID=(.+)$/m) || [])[1]?.trim() || null
      if (!token) token = (raw.match(/^IRIS_API_KEY=(.+)$/m) || [])[1]?.trim() || null
    }
  } catch { /* ignore */ }

  // ~/.iris/config.json — daemon node config (user_id / node_api_key)
  try {
    const cfgFile = path.join(os.homedir(), '.iris', 'config.json')
    if (fs.existsSync(cfgFile)) {
      const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
      if (!userId) userId = cfg.user_id || cfg.userId || null
      if (!token) token = cfg.node_api_key || cfg.api_key || null
    }
  } catch { /* ignore */ }

  // No token → refuse, and say what to do. This used to fall back to a HARDCODED token, which
  // meant a node with no credentials of its own silently acted as the platform/admin identity —
  // and, the repo being public, handed that identity to anyone who read it. That token was
  // rotated on 2026-09-18; a node now has to be enrolled with its own.
  if (!token) {
    throw new Error(
      'No IRIS token on this machine (checked FL_API_TOKEN / HEYIRIS_TOKEN, ~/.iris/sdk/.env, ' +
      '~/.iris/config.json node_api_key). Enroll it with `iris hive connect`.'
    )
  }
  _daemonIdentity = {
    userId: userId ? String(userId) : '1',
    token: token || null,
  }
  return _daemonIdentity
}

/**
 * Give the scripts this daemon spawns THIS machine's own credential.
 *
 * SOM outreach, inbox scans and the leadgen specs read HEYIRIS_TOKEN. Until 2026-09-18 each one
 * fell back to a hardcoded token when it was unset — the token was found public and rotated, and
 * the fallbacks now throw. Without this, every scheduled outreach and inbox scan would start
 * failing on its next run. Only fills an EMPTY variable: an explicitly configured token wins.
 * Returns what it did, for tests and logs.
 */
/**
 * The signed-in ACCOUNT identity, for a script's environment (#186147).
 *
 * A persisted script run with `hive script exec` did not get IRIS_API_KEY — nothing ever put it in a
 * child's env; a launchd daemon's own env has none, and a push-time run only had it when a login
 * shell happened to source ~/.iris/sdk/.env. Scripts that call the IRIS API need the ACCOUNT key.
 * Never the node key: resolveDaemonIdentity() falls back to it, and handing a node credential to a
 * script under the account key's name is a different, wider power. Empty when nobody is signed in.
 */
function accountEnvForScripts () {
  try {
    const acct = process.env.IRIS_API_KEY
      ? { token: process.env.IRIS_API_KEY, userId: process.env.IRIS_USER_ID || null }
      : require('./node-key-heal').readAccount()
    if (!acct || !acct.token) return {}
    return { IRIS_API_KEY: acct.token, ...(acct.userId ? { IRIS_USER_ID: String(acct.userId) } : {}) }
  } catch { return {} }
}

function ensureScriptToken () {
  if (process.env.HEYIRIS_TOKEN) return 'already-set'
  try {
    process.env.HEYIRIS_TOKEN = resolveDaemonIdentity().token
    return 'set-from-machine-identity'
  } catch {
    return 'no-token' // the task's own error (and resolveDaemonIdentity's message) will explain
  }
}

// Resolve a saved account-scoped script by slug for the `user_script` task type.
// Cache-first: use the local copy if present, otherwise PULL it from the cloud
// (the Hive "pull the script if it doesn't exist on the machine" use case) and
// cache it under ~/.iris/data/scripts/<slug>.json for next time.
/**
 * Resolve a script to run, ADDRESSED BY CONTENT rather than by name.
 *
 * WHAT WAS DELETED HERE, AND WHY. This used to cache by SLUG:
 *
 *     const cacheFile = path.join(cacheDir, `${slug}.json`)
 *     if (fs.existsSync(cacheFile)) { ...return cached... }     // unconditionally
 *
 * The only condition for reuse was "a file exists and its script_content is a string" — no
 * version, no hash, no ETag, no TTL, no revalidation. So a node that ran a slug once ran that
 * copy FOREVER, and `iris scripts push` changed nothing on it. Two machines, same slug,
 * different code, both reporting success, and no way to ask either which version it held
 * (#182275). It was also executed unverified: the pull validated only that script_content was
 * a string, so whatever the endpoint returned, ran (#182276).
 *
 * The fix is NOT a TTL bolted onto a slug-keyed cache. A mutable name as a cache key is the
 * part that should not exist, so it is gone. Scripts are now stored at
 * `scripts/by-content/<sha256>.json`, which makes staleness impossible by construction rather
 * than unlikely by policy: a different version is a different hash is a different file. And
 * verification comes free, because the address and the checksum are the same value.
 *
 * `expectedSha` is sent by `iris scripts run`. When present it is authoritative: a cached copy
 * at that hash is known-correct with no network call, and a pulled copy that hashes to
 * anything else is REFUSED rather than run.
 */
/**
 * The assets a script needs, from the cloud.
 *
 * Best-effort on absence, strict on failure: an empty list is normal (most scripts ship no
 * assets), but a 500 or a malformed body must NOT read as "no assets" — that would run a
 * watermarker with no watermark and call it a success.
 */
/**
 * Where, and as whom, to call a /api/v6/node-agent/* route: the cloud client's own URL and NODE key.
 *
 * These routes accept the node key only. The script pulls used to send resolveDaemonIdentity()'s
 * ACCOUNT token (and the asset pull an env var nothing sets), so every pull 401'd (#186174) while
 * every other node-agent call — all of which go through the cloud client — worked.
 */
function nodeAgentRequest (cloud, routePath) {
  if (!cloud || !cloud.apiUrl || !cloud.apiKey) {
    throw new Error('this node has no cloud connection (api url + node key) to pull scripts with')
  }
  return {
    url: new URL(routePath, cloud.apiUrl).toString(),
    headers: { Authorization: `Bearer ${cloud.apiKey}`, Accept: 'application/json' }
  }
}

/**
 * The pull path for a script, FOR THIS TASK (#191674). With a task id the hub answers with the
 * exact script and version it signed into the task — which may be another account's script shared
 * with the caller — and re-checks the caller's access at pull time. Without one (an older hub, a
 * task with no id) the pull is the node owner's own script, as it always was.
 */
function scriptPullPath (slug, taskId, suffix = '') {
  const base = `/api/v6/node-agent/scripts/${encodeURIComponent(slug)}${suffix}`
  return taskId ? `${base}?task_id=${encodeURIComponent(taskId)}` : base
}

async function resolveUserScriptAssets (slug, cloud, taskId = null) {
  const { url, headers } = nodeAgentRequest(cloud, scriptPullPath(slug, taskId, '/assets'))

  const res = await fetch(url, { headers })
  if (res.status === 404) return []                       // no such script here — the caller already failed
  if (!res.ok) throw new Error(`asset fetch failed: HTTP ${res.status}`)

  const body = await res.json()
  const data = body && body.data
  if (!Array.isArray(data)) throw new Error('asset response was not a list')

  return data
}

async function resolveUserScriptBySlug (slug, expectedSha = null, cloud = null, taskId = null) {
  const contentDir = path.join(os.homedir(), '.iris', 'data', 'scripts', 'by-content')
  const sha = (s) => crypto.createHash('sha256').update(s, 'utf-8').digest('hex')

  // A hash we already hold needs no network and cannot be stale.
  if (expectedSha) {
    const hit = path.join(contentDir, `${expectedSha}.json`)
    if (fs.existsSync(hit)) {
      try {
        const cached = JSON.parse(fs.readFileSync(hit, 'utf8'))
        if (cached && typeof cached.script_content === 'string' && sha(cached.script_content) === expectedSha) {
          console.log(`[executor] user_script '${slug}' — cache hit ${expectedSha.slice(0, 12)}… (verified)`)
          return { ...cached, _verified: true, _sha256: expectedSha }
        }
        // Present but does not hash to its own filename: the file is corrupt, not merely old.
        console.warn(`[executor] user_script '${slug}' — cached blob ${expectedSha.slice(0, 12)}… FAILED its own digest; re-pulling`)
        fs.unlinkSync(hit)
      } catch { /* unreadable — fall through and re-pull */ }
    }
  }

  const { url, headers } = nodeAgentRequest(cloud, scriptPullPath(slug, taskId))
  console.log(`[executor] user_script '${slug}' — pulling from cloud`)
  const res = await fetch(url, { headers })
  if (!res.ok) throw new Error(`Failed to pull script '${slug}' from cloud: HTTP ${res.status}`)
  const json = await res.json()
  const script = json.data || json
  if (!script || typeof script.script_content !== 'string') {
    throw new Error(`Script '${slug}' returned no script_content`)
  }

  const actual = sha(script.script_content)

  // REFUSE rather than run. A mismatch means the bytes are not the bytes the caller asked for,
  // and executing them because they arrived over TLS is exactly the assumption #182276 is about.
  if (expectedSha && actual !== expectedSha) {
    throw new Error(
      `Script '${slug}' failed integrity check: expected ${expectedSha.slice(0, 12)}…, ` +
      `the endpoint returned content hashing to ${actual.slice(0, 12)}…. Refusing to execute.`
    )
  }

  try {
    fs.mkdirSync(contentDir, { recursive: true })
    fs.writeFileSync(path.join(contentDir, `${actual}.json`), JSON.stringify(script))
  } catch { /* cache write is best-effort; correctness does not depend on it */ }

  if (!expectedSha) {
    console.warn(`[executor] user_script '${slug}' — no expected digest supplied; ran UNVERIFIED (older CLI?)`)
  }
  return { ...script, _verified: Boolean(expectedSha), _sha256: actual }
}

// #191686 / #191770: a SEND must see the strategy `iris som campaign update` wrote a moment ago.
// The 5-minute memo above served the previous answer to a batch started right after an update,
// and a failed fetch fell back to the disk cache — also the previous answer. Sends pass
// { fresh: true, requireDatabase: true }; everything else may keep using the memo.
async function fetchDbCampaignConfigs ({ fresh = false, fetch: doFetch = fetch, identity } = {}) {
  const now = Date.now()
  if (!fresh && _dbCampaignCache && (now - _dbCampaignCacheTs) < DB_CAMPAIGN_CACHE_TTL) {
    return { data: _dbCampaignCache }
  }

  const apiBase = process.env.IRIS_API_URL || process.env.IRIS_API_BASE_URL || 'https://freelabel.net'
  const { userId, token: apiToken } = identity || resolveDaemonIdentity()

  try {
    const url = `${apiBase}/api/v1/campaign-templates/daemon-configs?user_id=${userId}`
    const res = await doFetch(url, {
      headers: { Authorization: `Bearer ${apiToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    })

    if (!res.ok) {
      console.log(`[executor] DB campaign config API returned ${res.status}`)
      return { error: `daemon-configs returned ${res.status}` }
    }

    const data = await res.json()
    if (data.configs && Object.keys(data.configs).length > 0) {
      _dbCampaignCache = data
      _dbCampaignCacheTs = now
      console.log(`[executor] Loaded ${Object.keys(data.configs).length} campaign configs from DB (source: ${data.source})`)
      return { data }
    }

    return { error: 'daemon-configs returned no campaigns' }
  } catch (err) {
    console.log(`[executor] DB campaign config fetch failed: ${err.message}`)
    return { error: `daemon-configs fetch failed: ${err.message}` }
  }
}

function _resetCampaignConfigCache () {
  _dbCampaignCache = null
  _dbCampaignCacheTs = 0
}

/**
 * Get campaign configs — DB-first, som-config.js fallback.
 * Returns { configs: { id: { boardId, strategy, igAccount } }, activeAccounts: [...], source }
 *
 * opts.fresh           — skip the 5-minute memo (every send)
 * opts.requireDatabase — no som-config.js fallback: answer { source: 'unavailable', error } instead
 */
// ── #195924: a som task runs ONE named campaign, and only while its switch is on ──
// On 2026-12-07 six daily workflow schedules (SaddlePass, CatoDrive, Ayala, Pathways…) dispatched
// `som` tasks whose prompt was a workflow description ("Guides new barn owners…"). The first word
// ("Guides") matched no campaign, the executor only logged that, passed BOARD_ID='' to the spec,
// and the spec's own defaults turned that into board 38 / "AI Course | V3" / @heyiris.io — the
// `courses` campaign, which `iris som toggle` had switched OFF. 13 DMs went out in one run.
// daemon-configs cannot answer "is it on": its `active` is the template flag, not the switch
// `iris som toggle` writes (fl-api /api/v1/som/campaigns, the list `iris som status` reads).
async function fetchSomCampaignSwitches ({ fetch: doFetch = fetch, identity, apiUrl } = {}) {
  apiUrl = apiUrl || process.env.IRIS_FL_API_URL || process.env.FL_API_URL || 'https://raichu.heyiris.io'
  const { token } = identity || resolveDaemonIdentity()
  if (!token) return { error: 'no API token' }
  try {
    const res = await doFetch(`${apiUrl.replace(/\/$/, '')}/api/v1/som/campaigns`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return { error: `som/campaigns returned ${res.status}` }
    const list = (await res.json())?.data?.campaigns
    if (!Array.isArray(list)) return { error: 'som/campaigns response has no campaign list' }
    return { list }
  } catch (err) {
    return { error: `som/campaigns fetch failed: ${err.message}` }
  }
}

// Pure decision: may this som task run? Returns { ok: true, config } or { ok: false, reason }.
// Every refusal ends "Nothing was sent." — there is no default campaign, board or account.
function resolveSomCampaign (campaign, configs, switches) {
  const known = Object.keys(configs || {})
  const name = String(campaign || '').trim()
  const config = name && Object.prototype.hasOwnProperty.call(configs || {}, name) ? configs[name] : null
  if (!config) {
    return {
      ok: false,
      reason: `SOM not run: "${name.slice(0, 40)}" is not a campaign (known: ${known.join(', ') || 'none'}). ` +
        'A som task must name its campaign as the first word of the prompt; none is assumed. Nothing was sent.',
    }
  }
  if (!config.boardId) {
    return { ok: false, reason: `SOM not run: campaign "${name}" has no board. Nothing was sent.` }
  }
  if (!Array.isArray(switches)) {
    return { ok: false, reason: `SOM not run: could not read whether "${name}" is switched on. Nothing was sent.` }
  }
  const sw = switches.find(c => c && c.name === name)
  if (!sw || sw.active !== true) {
    return {
      ok: false,
      reason: `SOM not run: campaign "${name}" is switched off (iris som status). Nothing was sent.`,
    }
  }
  return { ok: true, config }
}

async function getCampaignConfigs (freelabelRoot, opts = {}) {
  const { data: dbData, error } = await fetchDbCampaignConfigs(opts)
  if (dbData?.configs && Object.keys(dbData.configs).length > 0) {
    return {
      configs: dbData.configs,
      activeAccounts: dbData.active_accounts || [],
      source: 'database',
    }
  }

  if (opts.requireDatabase) {
    return { configs: {}, activeAccounts: [], source: 'unavailable', error: error || 'daemon-configs unavailable' }
  }
  console.log('[executor] falling back to som-config.js')

  // Fallback to som-config.js — `freelabelRoot` here is the som dir
  // (batchRoot || batchBundledSomDir), so som-config.js sits alongside it,
  // NOT under tests/e2e/. The old path silently never resolved (bug #133634).
  try {
    const somConfig = require(path.join(freelabelRoot, 'som-config.js'))
    return {
      configs: somConfig.getDaemonConfigs(),
      activeAccounts: Object.values(somConfig.getActiveAccounts()),
      source: 'som-config.js',
    }
  } catch {
    return { configs: {}, activeAccounts: [], source: 'none' }
  }
}

// Pull any MISSING Instagram sessions from the user's encrypted cloud store before
// a SOM run, so a fresh node self-heals instead of skipping with no login (the gap
// behind bugs #133740/#133744). Sessions live in platform_credentials keyed by
// bloq_id+platform; we fetch the decrypted storageState per active campaign board
// and write som/instagram-auth-<igAccount>.json. Best-effort + loud on absence.
//
// #191635: the cloud holds ONE Instagram login per BOARD, not per account. @thediscoverpage_ and
// @freelabelnet both run on board 80, so this wrote @freelabelnet's login (the board's newest)
// into instagram-auth-thediscoverpage_.json — byte-identical files on 2026-10-03 and 2026-10-26.
// Now a pulled session is written only when (a) its board belongs to one account, and (b) the
// session carries a verified stamp naming this account and the login it holds; ig-accounts'
// writeAuthFile also refuses a login another account's file already holds.
//
// #191640: the cloud now keys sessions by handle. We ask for `account_handle`; an API that answers
// per handle echoes it back, and then a shared board is no obstacle — the answer is that account's
// own row. An older API ignores the parameter and answers per board, without echoing a handle, so
// on a shared board that answer is still refused (the stamp checks below apply either way).
async function ensureSomSessions (somDir, configs, deps = {}) {
  const igAccounts = require('../som/helpers/ig-accounts')
  const identity = deps.identity || resolveDaemonIdentity()
  const { userId, token } = identity
  const doFetch = deps.fetch || fetch
  const log = deps.log || ((m) => console.log(m))
  const apiBase = deps.apiBase || process.env.IRIS_API_URL || process.env.IRIS_API_BASE_URL || 'https://freelabel.net'
  const seen = new Set()
  const missing = []
  const refused = []
  const shared = igAccounts.sharedBoards(configs)
  for (const c of Object.values(configs || {})) {
    const ig = c.igAccount
    const board = c.boardId
    if (!ig || !board || seen.has(ig)) continue
    seen.add(ig)
    const sessionFile = path.join(somDir, `instagram-auth-${ig}.json`)
    if (fs.existsSync(sessionFile)) continue // already present locally
    const sharing = shared.get(String(board))
    try {
      const q = new URLSearchParams({ bloq_id: String(board), platform: 'instagram', account_handle: igAccounts.normalizeHandle(ig), user_id: String(userId) })
      const url = `${apiBase}/api/v1/project-credentials/session?${q}`
      const res = await doFetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
      })
      if (!res.ok) {
        log(`[executor] No cloud IG session for ${ig} (board ${board}): ${res.status} — run 'iris som push-sessions'`)
        missing.push(ig)
        continue
      }
      const data = await res.json()
      if (!(data && data.credentials)) { missing.push(ig); continue }
      const perHandle = data.account_handle != null && igAccounts.normalizeHandle(data.account_handle) === igAccounts.normalizeHandle(ig)
      if (data.account_handle != null && !perHandle) {
        const why = `the cloud answered with @${igAccounts.normalizeHandle(data.account_handle)}'s session`
        log(`[executor] ⚠️  Not saving the cloud IG session for ${ig} (board ${board}): ${why}`)
        refused.push({ account: ig, reason: why })
        missing.push(ig)
        continue
      }
      if (sharing && !perHandle) {
        const why = `board ${board} is shared by ${sharing.map(h => '@' + h).join(' and ')}, and this cloud answered per board, not per account — it cannot say whose login it is (update fl-iris-api, #191640)`
        log(`[executor] ⚠️  Not saving a cloud IG session for ${ig}: ${why}. Log @${ig} in on this machine.`)
        refused.push({ account: ig, reason: why })
        missing.push(ig)
        continue
      }
      const problem = igAccounts.pulledSessionProblem(ig, data.credentials)
      if (problem) {
        log(`[executor] ⚠️  Not saving the cloud IG session for ${ig} (board ${board}): ${problem}`)
        refused.push({ account: ig, reason: problem })
        missing.push(ig)
        continue
      }
      const { [igAccounts.STAMP_KEY]: stamp, ...state } = data.credentials
      igAccounts.writeAuthFile(somDir, ig, state, { verifiedUsername: stamp.handle, now: () => stamp.verifiedAt })
      log(`[executor] Pulled IG session for ${ig} from cloud → ${sessionFile}`)
    } catch (err) {
      log(`[executor] IG session fetch failed for ${ig}: ${err.message}`)
      if (err instanceof igAccounts.DuplicateAuthError) refused.push({ account: ig, reason: err.message })
      missing.push(ig)
    }
  }
  if (missing.length) {
    log(`[executor] ⚠️  ${missing.length} campaign account(s) have no IG session (cloud or local): ${missing.join(', ')} — run 'iris som push-sessions' from a machine that has them`)
  }
  return { missing, refused }
}

// SOM Preflight — delegated to som-config.js (single source of truth).
// Lazy-loaded because freelabel path may not be resolved yet at module load time.
let _somPreflightCheck = null
function getSomPreflightCheck () {
  if (_somPreflightCheck) return _somPreflightCheck
  // The bundled som/ dir is what som_batch actually runs, and the only copy on a machine with
  // no freelabel checkout. Looking only in the checkout warned 6 times a run on iris-hive-001 (#190301).
  const found = somConfigCandidates(findFreelabelPath()).find(f => fs.existsSync(f))
  if (found) {
    try {
      const somConfig = require(found)
      if (somConfig.preflightCheck) {
        _somPreflightCheck = somConfig.preflightCheck
        return _somPreflightCheck
      }
    } catch (err) {
      console.log(`[preflight] could not load ${found}: ${err.message}`)
    }
  }
  // Fallback: inline minimal check (shouldn't happen if freelabel path is found)
  _somPreflightCheck = async (boardId) => {
    console.log('[preflight] WARNING: using inline fallback — som-config.js not found')
    return { eligible: -1, total: -1, skip: false, reason: 'fallback' }
  }
  return _somPreflightCheck
}
// Task types whose non-zero exit is a real failure, never "completed with warnings".
// som_batch: som-all.js exits 1 only when a campaign failed (#190291); reporting that as
// "✓ completed" is how a broken SOM looked healthy for days (#190300).
// playbook_run/skill_run: `iris playbook run` exits 1 when a step failed — a scheduled
// publisher that 401s must read as failed, not "with warnings" (#191214).
// clip_cutter: a clip that never reaches IG must read as failed (#191214).
// inbox_scan: on iris-hive-001 it crashed on every run for days ("Missing X server or $DISPLAY")
// and was listed as completed (#194234).
const NONZERO_IS_FAILURE = new Set(['custom_playwright', 'som_batch', 'playbook_run', 'skill_run', 'clip_cutter', 'inbox_scan'])
function statusForExit (type, exitCode) {
  if (exitCode === 0) return 'completed'
  return NONZERO_IS_FAILURE.has(type) ? 'failed' : 'completed_with_warnings'
}

/**
 * The command for a playbook_run task (#196683). A playbook its owner published and Hive sent here
 * used to fail with "not installed on this machine", so a schedule that names no machine worked
 * only on machines someone had set up by hand: the opposite of routing to any machine.
 *
 * Now, when this machine has no copy, it installs the published one first, then runs it. This is
 * no new power: the task comes from the node owner's own account, over the same channel that
 * already runs shell (`shell`, `sandbox_execute`). It never overwrites a local copy (no --force),
 * so edits on a development machine survive, and install output goes to stderr so the run's
 * --json stdout stays clean. Windows has no `sh`, so there it runs as before.
 */
/**
 * The same install-if-missing as playbookRunCommand's `sh` wrapper, in JS, for Windows (#196683):
 * qb-host-vanguard (win32) took schedule #1123 after #172 and still failed "not installed", because
 * the wrapper is skipped where there is no `sh`. Returns 'present', 'installed' or
 * 'install-failed: …'. Never throws: the run that follows reports the real error.
 */
function ensurePlaybookInstalled (irisPath, name, { cwd, run = defaultIrisRun } = {}) {
  return run(irisPath, ['playbook', 'show', name], { cwd }).then((shown) => {
    if (shown.code === 0) return 'present'
    return run(irisPath, ['playbook', 'install', name, '--global', '--no-sync'], { cwd }).then((r) =>
      r.code === 0 ? 'installed' : `install-failed: ${String(r.stderr || r.stdout || '').trim().split('\n').pop().slice(0, 200)}`)
  }).catch((e) => `install-failed: ${e.message}`)
}

function defaultIrisRun (bin, args, { cwd } = {}) {
  return new Promise((resolve) => {
    require('child_process').execFile(bin, args, { cwd, timeout: 120000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr }))
  })
}

function playbookRunCommand (irisPath, name, extraArgs = [], platform = process.platform) {
  const runArgs = ['playbook', 'run', name, ...extraArgs, '--yes', '--json']
  if (platform === 'win32') return { cmd: irisPath, args: runArgs }
  const script = 'I="$1"; N="$2"; shift 2; ' +
    '"$I" playbook show "$N" >/dev/null 2>&1 || ' +
    '{ echo "playbook $N is not on this machine; installing the published copy" >&2; "$I" playbook install "$N" --global --no-sync >&2 || true; }; ' +
    'exec "$I" playbook run "$N" "$@"'
  return { cmd: 'sh', args: ['-c', script, 'sh', irisPath, name, ...extraArgs, '--yes', '--json'] }
}

// The folder a playbook_run task runs in, so `iris playbook run` finds a project's own
// .iris/playbooks/ and the files it reads relative to the repo. Was assigned to an undeclared
// `cwd` and threw "cwd is not defined" on every task that set it (#191214). Returns null when
// unset; throws on a path that is not an existing absolute directory, rather than silently
// running somewhere else.
function resolvePlaybookCwd (config) {
  const dir = config && config.cwd
  if (dir === undefined || dir === null || dir === '') return null
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) {
    throw new Error(`playbook_run config.cwd must be an absolute path, got ${JSON.stringify(dir)}`)
  }
  let stat
  try { stat = fs.statSync(dir) } catch { stat = null }
  if (!stat || !stat.isDirectory()) {
    throw new Error(`playbook_run config.cwd is not a directory on this machine: ${dir}`)
  }
  return dir
}

function somConfigCandidates (freelabelRoot) {
  const out = [path.join(__dirname, '..', 'som', 'som-config.js')]
  if (freelabelRoot) out.push(path.join(freelabelRoot, 'tests', 'e2e', 'som-config.js'))
  return out
}
async function somPreflightCheck (boardId, strategy, opts = {}) {
  const check = getSomPreflightCheck()
  return check(boardId, strategy, opts)
}

// Auto-detect freelabel project root.
// Priority: env var → config.json → relative paths → null.
// No hardcoded ~/Sites/freelabel guesses — client machines don't have it.

function findFreelabelPath () {
  // 1. Explicit env var (always wins)
  if (process.env.FREELABEL_PATH) {
    const pkg = path.join(process.env.FREELABEL_PATH, 'package.json')
    if (fs.existsSync(pkg)) return process.env.FREELABEL_PATH
  }
  // 2. Read from ~/.iris/config.json (set by installer or user)
  try {
    const configPath = path.join(os.homedir(), '.iris', 'config.json')
    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
      if (config.freelabel_path) {
        const pkg = path.join(config.freelabel_path, 'package.json')
        if (fs.existsSync(pkg)) return config.freelabel_path
      }
    }
  } catch { /* continue */ }
  // 3. Relative paths from daemon directory (works when daemon is inside the monorepo)
  const relativeCandidates = [
    path.resolve(__dirname, '../../..'),   // fl-docker-dev/coding-agent-bridge/daemon/ → freelabel root
    path.resolve(__dirname, '../../../..'), // one level up
  ]
  for (const c of relativeCandidates) {
    try {
      const pkg = path.join(c, 'package.json')
      if (fs.existsSync(pkg)) {
        const json = JSON.parse(fs.readFileSync(pkg, 'utf-8'))
        if (json.scripts && (json.scripts['som:creators'] || json.scripts['leadgen:creators'] || json.scripts['linkedin:search'])) return c
      }
    } catch { /* continue */ }
  }
  // No freelabel checkout found — this is normal on client machines
  return null
}

// Auto-detect Remotion project root (~/.iris/remotion or freelabel/remotion)
function findRemotionPath () {
  // 1. IRIS install location (any user machine)
  const irisPath = path.join(os.homedir(), '.iris', 'remotion')
  if (fs.existsSync(path.join(irisPath, 'package.json'))) return irisPath
  // 2. Freelabel repo fallback (dev machines)
  const fl = findFreelabelPath()
  if (fl) {
    const repoPath = path.join(fl, 'remotion')
    if (fs.existsSync(path.join(repoPath, 'package.json'))) return repoPath
  }
  return null
}

// Lazy-install Remotion dependencies on first use
async function ensureRemotionInstalled (remotionRoot) {
  const nodeModules = path.join(remotionRoot, 'node_modules')
  if (fs.existsSync(nodeModules)) return
  console.log('[executor] Remotion: first-use install, running npm install...')
  await new Promise((resolve, reject) => {
    const proc = spawn('npm', ['install'], { cwd: remotionRoot, stdio: 'inherit' })
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`npm install failed (exit ${code})`)))
  })
  console.log('[executor] Remotion: dependencies installed.')
}

// Auto-detect fl-api root (looks for artisan binary)
function findFlApiPath () {
  // 1. Explicit env var
  if (process.env.FL_API_PATH && fs.existsSync(path.join(process.env.FL_API_PATH, 'artisan'))) {
    return process.env.FL_API_PATH
  }
  // 2. Relative to this file: ../../fl-api (inside fl-docker-dev)
  const relPath = path.resolve(__dirname, '../../fl-api')
  if (fs.existsSync(path.join(relPath, 'artisan'))) {
    return relPath
  }
  // 3. Walk up from cwd
  let dir = process.cwd()
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(dir, 'fl-api')
    if (fs.existsSync(path.join(candidate, 'artisan'))) return candidate
    dir = path.dirname(dir)
  }
  return null
}

// Detect if fl-api is running inside Docker
function isDockerMode () {
  try {
    // Must run from fl-docker-dev where docker-compose.yml lives
    const dockerRoot = findFlApiPath()
    const cwd = dockerRoot ? path.resolve(dockerRoot, '..') : undefined
    execSync('docker compose ps api --quiet', { stdio: 'pipe', timeout: 5000, cwd })
    return true
  } catch {
    return false
  }
}

/**
 * Detect if a GUI desktop session is available (macOS).
 * If lid is closed or no active user session, Playwright --headed will hang.
 * Returns true if headed mode is safe.
 */
function hasDesktopSession () {
  if (process.env.IRIS_FORCE_HEADED === '1') return true
  if (process.env.HEADLESS === '1' || process.env.IRIS_NO_GUI === '1') return false
  try {
    // Check if macOS has an active GUI session
    const who = execSync('who 2>/dev/null | grep console', { encoding: 'utf-8', timeout: 3000 })
    return who.trim().length > 0
  } catch {
    return false // Non-macOS or no console session — default to headless
  }
}

/**
 * Get Playwright headed/headless flag based on environment.
 * Headed mode only if a desktop session is active.
 */
function playwrightHeadedFlag () {
  return hasDesktopSession() ? '--headed' : ''
}

// Per-account Playwright limit for inbox_scan (#194234). 3 min was too short for a busy inbox:
// on 2026-11-25 @heyiris.io classified replies at ~8 s each and hit 180000 ms mid-scan, failing
// the run after the smaller account had succeeded. The executor's 30-min browser watchdog still
// bounds the whole task (two accounts at 10 min each fit inside it).
const INBOX_SCAN_ACCOUNT_TIMEOUT_MS = 600000

/**
 * Prefix for a command that must run a HEADED browser (Instagram treats headless differently).
 * On Linux with no display, a headed Chromium exits at once ("Missing X server or $DISPLAY") —
 * inbox_scan did that on every run on iris-hive-001 (#194234). xvfb-run gives it a virtual
 * display. Empty everywhere a display exists (macOS, a Linux desktop) or xvfb-run is missing.
 */
function headedDisplayPrefix (env = process.env, platform = process.platform, hasXvfbRun = null) {
  if (platform !== 'linux') return ''
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return ''
  if (hasXvfbRun === null) {
    try { execSync('command -v xvfb-run', { stdio: 'ignore', timeout: 3000 }); hasXvfbRun = true } catch { hasXvfbRun = false }
  }
  return hasXvfbRun ? 'xvfb-run -a ' : ''
}

class TaskExecutor {
  // Task types that spawn Playwright/Chromium — only 1 browser at a time.
  // This prevents 5 Chromium windows opening simultaneously when schedules cluster.
  // browser_agent belongs here for the same reason custom_playwright does: it drives a real
  // browser. Left out, it was exempt from the browser concurrency gate — so an agent-browser
  // run could start alongside a Playwright run and the two would contend for the same
  // browser, which is the failure the gate exists to prevent. Caught by
  // tests/browser-agent-executor.test.js, which asserted membership from the day the executor
  // case was added and had been red ever since.
  static BROWSER_TYPES = ['som_batch', 'som', 'inbox_scan', 'enrich_batch', 'venue_enrich', 'custom_playwright', 'discover', 'browser_agent', 'browser_use']

  // comms_sync auto-retries once on "instant death" (Bun spawn crash). Default
  // OFF — a failed comms_sync just fails instead of retrying. Flip on with the
  // env var IRIS_COMMS_SYNC_RETRY=1 (no code change needed), then restart daemon.
  static COMMS_SYNC_RETRY = process.env.IRIS_COMMS_SYNC_RETRY === '1'

  // Hard ceiling for browser (Playwright/Chromium) tasks. A hung browser task
  // must NEVER hold the single browser slot for the full long-running default
  // (3600s/60m) — that starves discover/inbox_scan/som_batch queued behind it
  // (observed: a wedged som_batch held the slot ~40m). Cap browser-task timeouts
  // at 30m (above any legit run: discover ~15m, inbox_scan ~15m, som_batch ~20m)
  // so the existing timeout path (tmux kill-session → reap Chromium → free slot)
  // fires in time. Override with IRIS_BROWSER_HARD_CEILING_S.
  static BROWSER_HARD_CEILING_MS = (parseInt(process.env.IRIS_BROWSER_HARD_CEILING_S || '1800', 10) || 1800) * 1000

  constructor (cloudClient, workspaceManager) {
    this.cloud = cloudClient
    this.workspaces = workspaceManager
    this.runningTasks = new Map() // taskId → entry { childProcess | { sessionName, tmux }, _resourceKeys, ... }
    this.flApiPath = findFlApiPath()
    this.dockerMode = null // lazily detected
    this._executedTaskIds = new Map() // taskId -> timestamp (idempotency for duplicate Pusher events)

    // ── HIVE remote/cloud node dispatch (bug #157523) ──────────────────────
    // Identity + transport handles, wired by index.js once known. Used by the
    // remote-routing gate in execute() to forward a targeted task to another
    // node instead of always running it in local tmux. OFF by default — see
    // _maybeRouteRemote() and the HIVE_REMOTE_DISPATCH* env flags.
    this.nodeName = null      // this node's mesh/hub name (set by index.js)
    this.nodeId = null        // this node's hub-assigned id (set after heartbeat)
    this.meshDispatch = null  // MeshDispatch instance for LAN peer routing (set by index.js)

    // If the tmux module failed to load, use a null-object so every `this.tmux.available`
    // gate falls through to direct spawn and cleanup calls are safe no-ops.
    this.tmux = TmuxManager
      ? new TmuxManager()
      : { available: false, cleanup () {}, cleanupAll () {} }
    // Single admission-control authority: idempotency + resource exclusion (browser slot,
    // per-account session locks), with "is it busy?" DERIVED from runningTasks reconciled
    // against live tmux. Replaces the old _runningTasks array, _browserRunning/_browserQueue
    // boolean+array, and the two divergent per-type singleton checks. browserCapacity=1 is
    // behaviour-identical to the old max-1 gate; raise IRIS_BROWSER_CAPACITY for parallelism.
    this.gate = new AdmissionGate({
      runningTasks: this.runningTasks,
      tmux: this.tmux,
      browserCapacity: parseInt(process.env.IRIS_BROWSER_CAPACITY || '1', 10) || 1,
      queueLimit: parseInt(process.env.IRIS_BROWSER_QUEUE || '3', 10) || 3
    })
    const verbose = process.env.DAEMON_VERBOSE || process.env.FL_API_PATH || process.env.FREELABEL_PATH
    if (this.flApiPath) {
      if (verbose) console.log(`[executor] fl-api path: ${this.flApiPath}`)
    } else if (verbose) {
      console.warn('[executor] fl-api not found — artisan tasks will fail. Set FL_API_PATH env var.')
    }
    this.freelabelPath = findFreelabelPath()
    if (this.freelabelPath) {
      if (verbose) console.log(`[executor] freelabel path: ${this.freelabelPath}`)
    } else if (verbose) {
      console.warn('[executor] freelabel root not found — som tasks will fail. Set FREELABEL_PATH env var.')
    }

    // Check session health on startup
    this.checkSessionHealth()
    // Re-check every 6 hours.
    //
    // unref() matters: an un-unref'd 6-hour interval keeps the Node event loop alive forever, so
    // ANY short-lived process that constructs a TaskExecutor can never exit. That is why
    // `node --test tests/` hung indefinitely — every test passed, both suites reported done, and
    // the runner then sat there holding this timer. The daemon itself is unaffected; it is kept
    // alive by its HTTP server, which is what should be deciding the process lifetime anyway.
    // .unref() so this never holds the process open. A six-hourly background health poll is
    // not a reason for Node to stay alive: the daemon has plenty of other handles keeping it
    // running, and anything SHORTER-lived that constructs a TaskExecutor — a test, a one-shot
    // CLI path — would otherwise hang at exit for six hours with all its work already done.
    //
    // Measured 2026-08-23: tests/execute-script.test.js reported all 21 subtests passing and
    // then never emitted a summary. `node --test tests/` inherits that stall, so the ENTIRE
    // bridge suite became unrunnable — which is worse than a failing test, because a suite
    // nobody can finish is a suite nobody runs, and nothing in the output says that is what
    // happened. It just sits there looking busy.
    this.sessionHealthTimer = setInterval(() => this.checkSessionHealth(), 6 * 60 * 60 * 1000)
    if (typeof this.sessionHealthTimer.unref === 'function') this.sessionHealthTimer.unref()
    if (this.sessionHealthTimer.unref) this.sessionHealthTimer.unref()
  }

  /**
   * Check session file health — warn if IG/YouTube sessions are stale (>7 days old).
   * Called on startup and every 6 hours.
   */
  checkSessionHealth () {
    const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000 // 7 days
    const sessionDirs = [
      path.join(os.homedir(), '.iris', 'sessions'),
      path.join(os.homedir(), '.iris', 'bridge', 'som'),
    ]
    const stale = []
    for (const dir of sessionDirs) {
      try {
        if (!fs.existsSync(dir)) continue
        for (const file of fs.readdirSync(dir)) {
          if (!file.endsWith('.json') || !file.includes('auth')) continue
          const filePath = path.join(dir, file)
          const stat = fs.statSync(filePath)
          const ageMs = Date.now() - stat.mtimeMs
          if (ageMs > MAX_AGE_MS) {
            stale.push({ file, age: Math.round(ageMs / 86400000), path: filePath })
          }
        }
      } catch { /* skip */ }
    }
    if (stale.length > 0) {
      console.warn(`[session-health] ${stale.length} stale session(s) detected:`)
      for (const s of stale) {
        console.warn(`  ${s.file} — ${s.age} days old`)
      }
      // macOS notification
      try {
        const names = stale.map(s => s.file.replace('instagram-auth-', '').replace('.json', '')).join(', ')
        execSync(`osascript -e 'display notification "${stale.length} session(s) may be expired: ${names}" with title "IRIS Session Alert" sound name "Ping"'`, { timeout: 5000, stdio: 'ignore' })
      } catch { /* non-macOS */ }
    }
  }

  // Fallback user_id from ~/.iris/config.json (for chain dispatch when API doesn't include user_id)
  _getConfigUserId () {
    try {
      const configPath = path.join(os.homedir(), '.iris', 'config.json')
      if (fs.existsSync(configPath)) {
        return JSON.parse(fs.readFileSync(configPath, 'utf-8')).user_id || null
      }
    } catch { /* ignore */ }
    return null
  }

  /**
   * HIVE remote/cloud node dispatch (bug #157523).
   *
   * Decides whether the incoming task should run locally (default) or be
   * forwarded to another node. A task opts into remote routing by setting one
   * of `config.target_node` / `config.dispatch_to_node` / `config.remote_node`
   * to a peer name or hub node_id. This is the "rent a box, run agents on it"
   * leg: an orchestrator/director node fans work out to LAN peers or rented
   * cloud droplets.
   *
   * Called from execute() BEFORE AdmissionGate.admit(), so a task routed away
   * never consumes a local browser slot / per-account session lock. There is no
   * local workspace or reservation to unwind at this point — `cleanupRunning`
   * is accepted for signature compatibility and only invoked when provided.
   *
   * Transports are REUSED, never reinvented:
   *   1. LAN mesh peer  → MeshDispatch.dispatchToPeer() (PSK-authed HTTP)
   *   2. Cloud / WAN    → CloudClient.submitTask() (hub re-dispatch over Pusher)
   *
   * ── SECURITY GATE (critical) ────────────────────────────────────────────
   * This whole leg is OFF by default. Two independent env flags gate it so
   * that enabling LAN routing never silently enables public droplet routing:
   *
   *   HIVE_REMOTE_DISPATCH=1      → enables routing to *already-paired* LAN
   *                                 mesh peers only.
   *   HIVE_REMOTE_DISPATCH_WAN=1  → additionally enables hub re-dispatch to
   *                                 cloud / WAN droplet nodes.
   *
   * Cloud/WAN dispatch is BLOCKED on the Phase-0 security floor and must NOT
   * be enabled for public/WAN nodes until both land:
   *   - #157524: HMAC task-signature enforcement (unsigned tasks are currently
   *              accepted with only a warning).
   *   - #157525: mesh / A2A transport is unencrypted, no mTLS.
   * Until then, even HIVE_REMOTE_DISPATCH_WAN=1 is only safe on a trusted,
   * private network. Do not weaken these gates.
   *
   * @returns {Promise<boolean>} true if the task was handled (routed or
   *   rejected) and the local executor should stop; false to run locally.
   */
  async _maybeRouteRemote (task, cleanupRunning, ts) {
    const cfg = task.config || {}
    const target = cfg.target_node || cfg.dispatch_to_node || cfg.remote_node
    if (!target) return false // No target → run locally (default path, unchanged)

    // Never route a task back to ourselves — run it locally.
    const selfIds = [this.nodeName, this.nodeId].filter(Boolean).map(String)
    if (selfIds.includes(String(target))) return false

    const label = (typeof ts === 'function') ? `[${ts()}] ` : ''

    // ── GATE 1: master switch (OFF by default) ──
    const enabled = /^(1|true|yes|on)$/i.test(process.env.HIVE_REMOTE_DISPATCH || '')
    if (!enabled) {
      return this._failRoutedTask(task, cleanupRunning,
        `Remote node dispatch is disabled. Task targets node "${target}" but ` +
        'HIVE_REMOTE_DISPATCH is not set. Enable it to route to paired LAN mesh ' +
        'peers. Cloud/droplet routing remains blocked on security floor ' +
        '#157524 (HMAC task signatures) + #157525 (mesh mTLS).')
    }

    // ── Transport 1: LAN mesh peer (paired, PSK-authed) ──
    // A paired mesh peer is a node we have explicitly exchanged keys with, so
    // it is trusted even before the WAN security floor lands.
    if (this.meshDispatch && this.meshDispatch.registry) {
      const registry = this.meshDispatch.registry
      const peer = registry.getPeer(String(target)) ||
        registry.getAllPeers().find(p => p.node_id && String(p.node_id) === String(target))
      if (peer) {
        if (peer.status !== 'online') {
          return this._failRoutedTask(task, cleanupRunning,
            `Mesh peer "${peer.name}" is ${peer.status} — cannot route task.`)
        }
        try {
          console.log(`[executor] ${label}↗ Routing task ${String(task.id).substring(0, 12)} to LAN mesh peer ${peer.name}`)
          const res = await this.meshDispatch.dispatchToPeer(peer.name, {
            id: task.id,
            type: task.type,
            title: task.title,
            prompt: task.prompt,
            config: cfg
          })
          // Close out the original hub task as delegated. NOTE: the peer reports
          // its own result for the mesh task id (res.taskId); end-to-end result
          // correlation back onto this hub task is a remaining piece (see #157523).
          await this.cloud.submitResult(task.id, {
            status: 'completed',
            output: `Delegated to LAN mesh peer ${peer.name} (mesh task ${res.taskId})`,
            remote_node: peer.name,
            remote_task_id: res.taskId,
            delegated: true,
            duration_ms: 0
          }).catch(() => {})
          if (typeof cleanupRunning === 'function') cleanupRunning()
          return true
        } catch (err) {
          return this._failRoutedTask(task, cleanupRunning,
            `Mesh dispatch to ${peer.name} failed: ${err.message}`)
        }
      }
    }

    // ── Transport 2: Cloud / WAN node via hub control-plane ──
    // SECURITY: this leaves the LAN. Hub re-dispatch to a public droplet is the
    // exact path blocked on #157524/#157525. Hard-gate behind a second flag.
    const wanEnabled = /^(1|true|yes|on)$/i.test(process.env.HIVE_REMOTE_DISPATCH_WAN || '')
    if (!wanEnabled) {
      return this._failRoutedTask(task, cleanupRunning,
        `Target node "${target}" is not an online paired LAN mesh peer. ` +
        'Cloud / WAN droplet dispatch via the hub is BLOCKED pending the ' +
        'security floor: #157524 (HMAC task signatures) + #157525 (mesh mTLS). ' +
        'Set HIVE_REMOTE_DISPATCH_WAN=1 only on a trusted private network.')
    }

    try {
      console.log(`[executor] ${label}↗ Re-dispatching task ${String(task.id).substring(0, 12)} to cloud node ${target} via hub`)
      // Strip routing keys so the cloud node doesn't bounce it again.
      const fwdConfig = { ...cfg, origin_node: this.nodeName || null }
      delete fwdConfig.target_node
      delete fwdConfig.dispatch_to_node
      delete fwdConfig.remote_node
      const submit = await this.cloud.submitTask({
        node_id: target,
        type: task.type,
        title: task.title || `Routed from ${this.nodeName || 'node'}`,
        prompt: task.prompt,
        config: fwdConfig
      })
      const newId = submit?.task?.id || submit?.id || 'pending'
      await this.cloud.submitResult(task.id, {
        status: 'completed',
        output: `Delegated to cloud node ${target} via hub (task ${newId})`,
        remote_node: target,
        remote_task_id: newId,
        delegated: true,
        duration_ms: 0
      }).catch(() => {})
      if (typeof cleanupRunning === 'function') cleanupRunning()
      return true
    } catch (err) {
      return this._failRoutedTask(task, cleanupRunning,
        `Hub re-dispatch to cloud node ${target} failed: ${err.message}`)
    }
  }

  /**
   * Mark a remote-routed task as failed with a clear reason and stop local
   * execution. Returns true so callers can `return true` directly.
   */
  async _failRoutedTask (task, cleanupRunning, message) {
    console.warn(`[executor] [remote-dispatch] ${message}`)
    try {
      await this.cloud.submitResult(task.id, {
        status: 'failed',
        error: message,
        output: '',
        duration_ms: 0
      })
    } catch { /* non-critical */ }
    if (typeof cleanupRunning === 'function') cleanupRunning()
    return true
  }

  _drainGate (ts) {
    for (const next of this.gate.drain()) {
      console.log(`[executor] [${ts()}] 🔄 Resource free — running queued ${next.type} ${next.id.substring(0, 12)}`)
      setTimeout(() => this.execute(next, { fromGate: true }), 2000)
    }
  }

  // True when the task is past its deadline or too old to run (task-age.js), and was reported
  // expired. Browser jobs are aged by _browserJobGo's stricter limit; here only their deadline.
  async _expireIfStale (task, ts, isBrowserTask) {
    const verdict = require('./task-age').expiry(task, { browser: isBrowserTask })
    if (!verdict) return false
    console.log(`[executor] [${ts()}] ⌛ ${task.type} ${String(task.id).substring(0, 12)} expired, not run — ${verdict.reason}`)
    try {
      await this.cloud.submitResult(task.id, { status: 'expired', error: verdict.reason, output: '', duration_ms: 0 })
    } catch {}
    return true
  }

  // True when the browser job should run. Otherwise it has already been reported to the cloud.
  async _browserJobGo (task, ts) {
    const consent = require('./browser-job-consent')
    const short = task.id.substring(0, 12)
    if (consent.isStale(task)) {
      const age = Math.round(consent.ageMinutes(task))
      console.log(`[executor] [${ts()}] ⌛ ${task.type} ${short} waited ${age} min in the queue — expired, not run`)
      try {
        await this.cloud.submitResult(task.id, {
          status: 'expired',
          error: `Queued ${age} minutes before reaching this machine (limit ${consent.maxAgeMinutes()}, IRIS_BROWSER_TASK_MAX_AGE_MIN). A browser job that old is backlog, not something to run now.`,
          output: '',
          duration_ms: 0
        })
      } catch {}
      return false
    }
    const mode = consent.consentMode()
    if (mode === 'off') return true
    const job = consent.describeJob(task)
    if (mode === 'notify') {
      try { this._notifyClickable(job.title, job.message, null) } catch {}
      return true
    }
    const timeoutSec = parseInt(process.env.IRIS_BROWSER_JOBS_ASK_SECONDS || '120', 10) || 120
    console.log(`[executor] [${ts()}] ✋ Asking before ${task.type} ${short}: ${job.message}`)
    const answer = await consent.askToRun(job, timeoutSec)
    if (answer === 'run') return true
    console.log(`[executor] [${ts()}] ⏭ ${task.type} ${short} not run (${answer === 'timeout' ? `no answer in ${timeoutSec}s` : 'Skip'})`)
    try {
      await this.cloud.submitResult(task.id, {
        status: 'skipped',
        error: answer === 'timeout' ? `Nobody answered the Run / Skip prompt within ${timeoutSec}s, so it was not run.` : 'Skipped from the Run / Skip prompt on this machine.',
        output: '',
        duration_ms: 0
      })
    } catch {}
    return false
  }

  async execute (task, opts = {}) {
    const taskId = task.id
    const runtime = task.runtime || task.config?.runtime || process.env.RUNTIME || 'iris_agent'
    const startTime = Date.now()
    ensureScriptToken()
    const fromGate = opts.fromGate === true // re-entry from the gate's queue drain

    const ts = () => new Date().toLocaleTimeString('en-US', { hour12: true, hour: '2-digit', minute: '2-digit', second: '2-digit' })

    const isBrowserTask = TaskExecutor.BROWSER_TYPES.includes(task.type)

    // #187918: a PHI task's output, recordings and screenshots stay on this node. Marked first,
    // before ANY report (including the queue-full refusal just below) can go out — the cloud
    // client then filters every progress/output/result/artifact post for this id.
    const phi = isPhiTask(task)
    if (phi && this.cloud && typeof this.cloud.markPhiTask === 'function') {
      this.cloud.markPhiTask(taskId, path.join(this.workspaces.tasksDir, String(taskId)))
    }

    if (fromGate) {
      // Re-entry from the gate's queue drain: already admitted + reserved upstream
      // (the reservation persists until this run's finally). Re-running admission would
      // reject the task against its own reservation, so skip it — just record idempotency.
      this._executedTaskIds.set(taskId, Date.now())
      // It may have gone stale while it waited for the slot.
      if (await this._expireIfStale(task, ts, isBrowserTask)) {
        this.gate.release(taskId)
        this._drainGate(ts)
        return
      }
    } else {
      // ── Idempotency: never run the same task id twice (duplicate Pusher events) ──
      const now = Date.now()
      for (const [id, seenTs] of this._executedTaskIds) {
        if (now - seenTs > 3600000) this._executedTaskIds.delete(id)
      }
      if (this._executedTaskIds.has(taskId)) {
        console.log(`[executor] [${ts()}] Duplicate task ${taskId.substring(0, 12)} — already executed. Ignoring.`)
        return
      }

      // ── Too old to run (#192109): before routing, admission or any work. After the duplicate
      // check, so a late duplicate event cannot report a finished task as expired.
      if (await this._expireIfStale(task, ts, isBrowserTask)) {
        this._executedTaskIds.set(taskId, now)
        return
      }

      // ── Remote / cloud node dispatch gate (HIVE droplet routing, bug #157523) ──
      // If this task is explicitly targeted at a *different* node, forward it
      // there instead of running it in local tmux. This runs BEFORE admission
      // on purpose: a task routed away must NOT consume a local browser slot or
      // per-account session lock. Reuses existing transports — LAN mesh
      // (mesh-dispatch, PSK over HTTP) or the hub control-plane
      // (cloud.submitTask → Pusher re-dispatch to a cloud/droplet node). OFF by
      // default; cloud/WAN is additionally blocked on the Phase-0 security floor
      // (#157524 HMAC task sigs, #157525 mesh mTLS). See _maybeRouteRemote().
      const routedRemotely = await this._maybeRouteRemote(task, null, ts)
      if (routedRemotely) {
        // Record idempotency so a duplicate Pusher event doesn't re-route it.
        this._executedTaskIds.set(taskId, now)
        return
      }

      // ── Admission: idempotency (live/queued) + resource exclusion (browser slot,
      // per-account session locks). The single gate replaces both old singleton checks,
      // the custom_playwright requirement dedup, and the _browserRunning/_browserQueue gate.
      const decision = this.gate.admit(task)
      if (decision.verdict === 'duplicate') {
        console.log(`[executor] [${ts()}] Duplicate ${task.type} ${taskId.substring(0, 12)} — already live/queued. Ignoring.`)
        return
      }
      if (decision.verdict === 'queue') {
        console.log(`[executor] [${ts()}] ⏳ Resource busy — queued ${task.type} ${taskId.substring(0, 12)} (${this.gate.queuedCount()} waiting)`)
        return // gate holds it; heartbeat reports it; it drains when a slot frees
      }
      if (decision.verdict === 'reject') {
        console.log(`[executor] [${ts()}] ⏭ Local queue full — rejecting ${task.type} ${taskId.substring(0, 12)} (server will re-dispatch)`)
        try {
          await this.cloud.submitResult(taskId, {
            status: 'failed',
            error: 'Local browser queue full — task rejected; server will re-dispatch when a slot frees',
            output: '',
            duration_ms: 0
          })
        } catch {}
        return
      }
      // verdict === 'run' — reserved by the gate (keys held in the reservation)
      this._executedTaskIds.set(taskId, now)
    }

    // A browser job is expired if it sat in a backlog, announced on a Mac, and held for a yes when
    // IRIS_BROWSER_JOBS=ask. It holds the browser slot while it waits, so nothing else opens one.
    if (isBrowserTask && !(await this._browserJobGo(task, ts))) {
      this.gate.release(taskId)
      this._drainGate(ts)
      return
    }

    // ── Shared IRIS machine (#195954): work from anyone but the owner never runs as the owner. ──
    // Before credentials, vault values or a workspace exist. Changes nothing on a machine without
    // the agent user (see shared-machine-guard.js for the whole rule).
    const shared = sharedMachineGuard.classify(task)
    if (shared.mode === 'refuse') {
      console.warn(`[executor] [${ts()}] task ${taskId} (${task.type}) from user ${task.user_id ?? '?'} refused on a shared machine: ${shared.reason}`)
      this.gate.release(taskId)
      this._drainGate(ts)
      try {
        await this.cloud.submitResult(taskId, { status: 'failed', error: shared.reason, output: '', duration_ms: 0, metadata: { shared_machine_refusal: true } })
      } catch { /* non-critical: the server times the task out */ }
      return
    }
    if (shared.mode === 'isolate') Object.defineProperty(task, '_runAsAgent', { value: true, enumerable: false, configurable: true })

    // Auto-install Playwright browsers on first browser task (idempotent — instant if already installed)
    // Pin to exact version from package.json to prevent version drift across nodes
    if (isBrowserTask && !this._playwrightChecked) {
      try {
        const { execSync } = require('child_process')
        let pwVersion = ''
        try {
          const pkg = require(path.join(__dirname, '..', 'package.json'))
          pwVersion = (pkg.dependencies?.['@playwright/test'] || pkg.devDependencies?.['@playwright/test'] || '').replace(/[\^~>=]/g, '')
        } catch {}
        const installCmd = pwVersion
          ? `npx @playwright/test@${pwVersion} install chromium 2>/dev/null`
          : 'npx playwright install chromium 2>/dev/null'
        execSync(installCmd, { timeout: 120000, stdio: 'ignore' })
        this._playwrightChecked = true
        if (pwVersion) console.log(`[executor] Playwright chromium installed (pinned to ${pwVersion})`)
      } catch {
        console.log(`[executor] Playwright browser install failed — task may fail if browsers missing`)
      }
    }

    const taskShort = taskId.substring(0, 12)
    const timeoutSec = task.timeout_seconds || task.config?.timeout_seconds || 'default'
    const nodeId = task.node_id ? task.node_id.substring(0, 12) : 'unknown'
    const createdAt = task.created_at || task.dispatched_at || 'unknown'
    const age = task.created_at ? Math.round((Date.now() - new Date(task.created_at).getTime()) / 1000) : null

    console.log(`[executor] [${ts()}] ── Starting task ──────────────────────`)
    console.log(`[executor]   ID:       ${taskId}`)
    console.log(`[executor]   Type:     ${task.type}`)
    console.log(`[executor]   Runtime:  ${runtime}`)
    console.log(`[executor]   Title:    ${task.title}`)
    console.log(`[executor]   Node:     ${nodeId}`)
    console.log(`[executor]   Timeout:  ${timeoutSec}s`)
    console.log(`[executor]   Created:  ${createdAt}${age ? ` (${age}s ago)` : ''}`)
    if (task.config) {
      const configKeys = Object.keys(task.config).filter(k => !['timeout_seconds'].includes(k))
      if (configKeys.length > 0) {
        console.log(`[executor]   Config:   ${configKeys.map(k => `${k}=${JSON.stringify(task.config[k]).substring(0, 40)}`).join(', ')}`)
      }
    }
    if (task.prompt) {
      console.log(`[executor]   Prompt:   ${task.prompt.substring(0, 80)}${task.prompt.length > 80 ? '…' : ''}`)
    }

    // Notify Discord: task started
    this.notifyDiscord(task, 'started', 0, [], null).catch(() => {})

    // Create isolated workspace
    const workspace = this.workspaces.create(taskId, task)
    console.log(`[executor]   Workspace: ${workspace.projectDir}`)

    // #187919: a run over records gets a node-local checkpoint keyed by a run key that a retry
    // shares, so the retry resumes at the first unfinished record instead of record 1. The robot
    // reads it through IRIS_PORTAL_LIB / IRIS_PORTAL_CHECKPOINT (lib/portal-checkpoint.js).
    let portalRun = null
    try {
      // A PHI run keeps its checkpoint INSIDE the workspace, so the end-of-task absorb seals it
      // into the bloq's vault with everything else (restored from there before it runs).
      portalRun = portalCheckpoint.preparePortalRun(task, workspace.dir, phi ? { dir: phiVault.checkpointDir(workspace.dir) } : undefined)
      if (portalRun) {
        workspace.env = { ...(workspace.env || {}), ...portalRun.env }
        console.log(`[executor]   Portal run ${portalRun.runKey}: checkpoint ${portalRun.file}`)
      }
    } catch (e) {
      console.warn(`[executor] portal checkpoint unavailable for task ${taskId}: ${e.message}`)
    }

    // Set up progress reporting (every 5s)
    let lastProgress = 0
    let outputLines = []

    // LIVE OUTPUT. Every line below was already being collected and handed to console.log,
    // where only someone sitting at this machine could see it. This forwards it so a task can
    // be watched instead of waited on. It batches, drops rather than queues when output
    // outpaces the wire, counts what it dropped, and can never fail the task — see
    // daemon/output-streamer.js.
    const outputStream = new OutputStreamer(this.cloud, taskId)
    outputStream.start()

    const progressInterval = setInterval(async () => {
      // #187919: a portal run's progress is records done / total — counts, never a record. (For
      // a PHI task the cloud client strips the message anyway and sends the percentage only.)
      const portalSummary = portalRun ? portalCheckpoint.readSummary(portalRun.file) : null
      const progress = portalSummary && portalSummary.total
        ? Math.min(99, Math.floor((portalSummary.done / portalSummary.total) * 100))
        : this.estimateProgress(outputLines, task)
      if (progress !== lastProgress) {
        lastProgress = progress
        try {
          const line = portalSummary && portalSummary.total
            ? `portal run: ${portalSummary.done}/${portalSummary.total} records done`
            : (outputLines[outputLines.length - 1] || 'Working...')
          await this.cloud.reportProgress(taskId, progress, line)
        } catch { /* non-critical */ }
      }
    }, 5000)

    // Fetch project credentials if the task needs browser automation
    let credentialFilePath = null
    if (task.config?.bloq_id && task.config?.platform) {
      try {
        console.log(`[executor] Fetching ${task.config.platform} credentials for bloq ${task.config.bloq_id}...`)
        const credResult = await this.cloud.fetchTaskCredentials(taskId)
        if (credResult?.credentials) {
          // For api_key credentials, inject as env vars directly (n8n, etc.)
          if (credResult.env_vars && typeof credResult.env_vars === 'object') {
            task.config.env_vars = task.config.env_vars || {}
            Object.assign(task.config.env_vars, credResult.env_vars)
            console.log(`[executor] Injected ${Object.keys(credResult.env_vars).length} env vars from ${task.config.platform} credentials`)
          }
          // For browser_profile credentials (WhatsApp), extract archive to directory
          if (credResult.credential_type === 'browser_profile') {
            const profileDir = path.join(workspace.dir, 'browser-profile')
            fs.mkdirSync(profileDir, { recursive: true })
            // credentials contains base64-encoded tar.gz of the browser profile
            const archivePath = path.join(workspace.dir, 'session-profile.tar.gz')
            const archiveData = Buffer.from(credResult.credentials.archive || credResult.credentials, 'base64')
            fs.writeFileSync(archivePath, archiveData)
            fs.chmodSync(archivePath, '600')
            const { execSync } = require('child_process')
            execSync(`tar -xzf "${archivePath}" -C "${profileDir}"`, { stdio: 'pipe' })
            fs.unlinkSync(archivePath) // remove archive after extraction
            task.config.env_vars = task.config.env_vars || {}
            task.config.env_vars.BROWSER_SESSION_FILE = profileDir
            credentialFilePath = profileDir
            console.log(`[executor] Browser profile extracted to ${profileDir}`)
          }
          // For browser_session credentials (IG/LinkedIn), write to JSON file
          else if (credResult.credential_type !== 'api_key') {
            credentialFilePath = path.join(workspace.dir, 'session-auth.json')
            fs.writeFileSync(credentialFilePath, JSON.stringify(credResult.credentials), 'utf-8')
            fs.chmodSync(credentialFilePath, '600')
            task.config.env_vars = task.config.env_vars || {}
            task.config.env_vars.BROWSER_SESSION_FILE = credentialFilePath
            console.log(`[executor] Browser session written to ${credentialFilePath}`)
          }
        }
      } catch (err) {
        console.warn(`[executor] No credentials available for task ${taskId}: ${err.message}`)
      }
    }

    // #187915 / #187916: a portal login referenced by NAME from this node's own vault. The values
    // are opened here, on the machine that types them, and go ONLY into this task's child env
    // (non-enumerable, so no JSON.stringify of the task — result, log, PHI record — carries them).
    // Every report for this task is then redacted at the cloud client's one door, and the child's
    // output is redacted as it arrives. The name is logged; the values never are.
    const vaultName = task.config?.node_credential
    if (vaultName) {
      try {
        const cred = nodeVault.getCredential(String(vaultName))
        const secrets = nodeVault.secretsFor(cred, { since: Date.now() })
        Object.defineProperty(task, '_vaultEnv', { value: nodeVault.envForTask(String(vaultName), cred), enumerable: false, configurable: true })
        Object.defineProperty(task, '_vaultSecrets', { value: secrets, enumerable: false, configurable: true })
        if (this.cloud && typeof this.cloud.markSecretTask === 'function') this.cloud.markSecretTask(taskId, secrets)
        console.log(`[executor] node-vault credential "${vaultName}" opened for task ${taskId}`)
      } catch (err) {
        console.warn(`[executor] node-vault credential "${vaultName}" unavailable for task ${taskId}: ${err.message}`)
      }
    }

    // Encrypted vaults: the PHI task's vault, once gate() opened it. Read in `finally`.
    let phiVaultEntry = null

    try {
      // ── PHI gate: full-disk encryption, the bloq's encrypted vault, escrow ──
      // Before ANY work: a PHI task that cannot keep what it sees encrypted does not start. The
      // refusal carries a fixed code (never free text) the server turns into "how to fix this".
      if (phi) {
        const g = await phiVault.gate(task, { nodeId: this.nodeId, cloud: this.cloud })
        if (!g.ok) {
          console.warn(`[executor] [${ts()}] PHI task ${taskId} refused: ${g.reason}`)
          clearInterval(progressInterval)
          outputStream.stop().catch(() => {})
          await this.cloud.submitResult(taskId, { status: 'failed', error: g.reason, metadata: { phi_refusal: refusalCode(g.reason) } })
          return
        }
        phiVaultEntry = g.entry
        if (typeof this.cloud.attachPhiVault === 'function') this.cloud.attachPhiVault(taskId, phiVault.resultSink(g.entry, taskId))
        console.log(`[executor]   PHI vault: ${g.entry.name}${g.created ? ' (created for this bloq)' : ''}`)
        if (portalRun) {
          try { if (await phiVault.checkpointRestore(g.entry, portalRun.runKey, workspace.dir)) console.log(`[executor]   Portal checkpoint restored from vault ${g.entry.name}`) } catch (e) { console.warn(`[executor] portal checkpoint restore failed (${e.message}) — the run starts fresh`) }
        }
      }

      // ── Short-circuit: message type needs no subprocess (any runtime) ──
      if (task.type === 'message') {
        const msgConfig = task.config || {}
        const senderName = msgConfig.sender_name || 'Unknown'
        const msgText = (task.prompt || '').trim()
        const tsNow = new Date().toLocaleTimeString('en-US', { hour12: false })
        console.log(`\n[${tsNow}] \x1b[36m${senderName}\x1b[0m: ${msgText}\n`)

        // Hive inbox: persist to ~/.iris/hive/inbox/
        let inboxEntry = null
        let inboxError = null
        if (msgConfig.hive_inbox) {
          try {
            inboxEntry = await this._saveToHiveInbox(task)
          } catch (err) {
            inboxError = err.message
            console.error(`[hive-inbox] Save failed: ${err.message}`)
          }
        }

        // Notification — clickable when it's an inbox message: clicking opens
        // the web UI inbox (Option B) instead of dead-ending in Script Editor.
        try {
          const MAX_NOTIF = 140
          let notifText = msgText
          if (msgConfig.hive_inbox && msgConfig.inbox_type === 'file') {
            notifText = `File: ${msgConfig.file_name || 'download'}`
          }
          if (notifText.length > MAX_NOTIF) {
            notifText = notifText.substring(0, MAX_NOTIF) + '…'
          }
          const title = `IRIS ${msgConfig.hive_inbox ? 'Inbox' : 'Message'} from ${senderName}`
          if (msgConfig.hive_inbox) {
            // Deep-link to the exact item when we have its id; else the inbox.
            const webBase = process.env.IRIS_WEB_UI_URL || 'https://web.freelabel.net'
            const nodeId = task.node_id || (this.cloud && this.cloud.nodeId) || null
            const params = []
            if (nodeId) params.push(`node=${encodeURIComponent(nodeId)}`)
            if (inboxEntry && inboxEntry.id) params.push(`item=${encodeURIComponent(inboxEntry.id)}`)
            const url = `${webBase}/hive/inbox${params.length ? `?${params.join('&')}` : ''}`
            this._notifyClickable(title, notifText, url)
          } else {
            this._notifyClickable(title, notifText, null)
          }
        } catch { /* non-macOS or notification failed */ }
        clearInterval(progressInterval)
      outputStream.stop().catch(() => {})
        // #194930 — the server tells the SENDER `delivered` on this word, so it is only given when
        // the message is really in the inbox. A message that could not be saved reports failed
        // with the reason, instead of "delivered" for something nobody can read.
        const outcome = msgConfig.hive_inbox
          ? require('../lib/hive-inbox-delivery').inboxResult({ entry: inboxEntry, error: inboxError, senderName })
          : { status: 'completed', output: `Message delivered from ${senderName}` }
        await this.cloud.submitResult(taskId, {
          ...outcome,
          duration_ms: Date.now() - startTime,
        })
        this.notifyDiscord(task, 'completed', Date.now() - startTime, [`Message from ${senderName}: ${msgText}`]).catch(() => {})
        return
      }

      // ── Short-circuit: bridge_call — the declarative local-data-source rail ──
      //
      // ONE case for EVERY local source. A new source (Obsidian, Notion export, a
      // local SQLite app) is a block in daemon/bridge-registry.js plus a bridge
      // route — it never touches this switch again. That is the whole point: this
      // file is 4,000+ lines because every capability historically bought itself a
      // `case`, and each new one raised the cost of the next.
      //
      // task.config = { provider: 'obsidian', function: 'search_notes', args: {...} }
      if (task.type === 'bridge_call') {
        const bridgeRegistry = require('./bridge-registry')
        const bc = task.config || {}
        const provider = bc.provider
        const fnName = bc.function
        const callArgs = bc.args || {}

        console.log(`[bridge-call] ${provider}.${fnName}(${Object.keys(callArgs).join(', ')})`)

        try {
          if (!provider || !fnName) {
            throw new Error('bridge_call requires config.provider and config.function')
          }
          // Split the executor's own preamble (workspace, gate, progress timer) from the
          // actual local work. Measured: the disk read is single-digit ms, so anything
          // above that in `duration_ms` is overhead and belongs to a named stage, not to
          // an unexplained remainder.
          const _callStart = Date.now()
          const data = await bridgeRegistry.call(provider, fnName, callArgs)
          const _callMs = Date.now() - _callStart
          console.log(`[timing] bridge_call ${provider}.${fnName}  preamble=${_callStart - startTime}ms  call=${_callMs}ms`)
          clearInterval(progressInterval)
      outputStream.stop().catch(() => {})
          await this.cloud.submitResult(taskId, {
            status: 'completed',
            // `data` is the structured return; `output` stays populated so anything
            // still reading the legacy string field keeps working.
            data,
            output: JSON.stringify(data),
            duration_ms: Date.now() - startTime,
            metadata: { bridge_provider: provider, bridge_function: fnName },
          })
        } catch (err) {
          // Report the REAL reason. The registry already distinguishes unknown
          // provider / unavailable provider / unknown function / server not
          // listening / route error, and flattening those into one message is how
          // "bridge is offline" came to mean five different things.
          clearInterval(progressInterval)
      outputStream.stop().catch(() => {})
          console.error(`[bridge-call] ${provider}.${fnName} failed: ${err.message}`)
          await this.cloud.submitResult(taskId, {
            status: 'failed',
            error: err.message,
            duration_ms: Date.now() - startTime,
            metadata: { bridge_provider: provider, bridge_function: fnName },
          })
        }
        return
      }

      // ── Short-circuit: browser_use — fixed browser checks in a throwaway Chrome ──
      //
      // Logic lives in browser-use-task.js so its tests run the SAME code this calls.
      // task.prompt = "render_check url=https://... viewports=... schemes=light,dark"
      if (task.type === 'browser_use') {
        const { runBrowserUseTask } = require('./browser-use-task')
        const payload = await runBrowserUseTask(task, {
          upload: async (files) => {
            const r = await this.cloud.post(`/api/v6/node-agent/tasks/${taskId}/artifacts`, { files })
            return (r && r.cdn_urls) || []
          }
        })
        clearInterval(progressInterval)
      outputStream.stop().catch(() => {})
        const m = payload.metadata || {}
        console.log(`[browser-use] ${task.prompt.split(' ')[0]} → ${payload.status}  run=${m.run_ms ?? '-'}ms  upload=${m.upload_ms ?? '-'}ms${payload.error ? '  ' + payload.error : ''}`)
        await this.cloud.submitResult(taskId, payload)
        return
      }

      // ── Short-circuit: computer_use — drive a desktop app through Cua Driver (#187922) ──
      //
      // Logic lives in computer-use-task.js so its tests run the SAME loop this calls. Every step
      // asks …/steps first: the answer is the kill switch (AgentRunGate / cancel) and the report
      // feeds the run's live view. PHI was marked above, so the cloud client also drops any
      // artifact post for this id — the module never makes one for PHI, and this is the backstop.
      if (task.type === 'computer_use') {
        const { runComputerUseTask } = require('./computer-use-task')
        const payload = await runComputerUseTask(task, {
          step: (body) => this.cloud.post(`/api/v6/node-agent/tasks/${taskId}/steps`, body),
          upload: async (files) => {
            const r = await this.cloud.post(`/api/v6/node-agent/tasks/${taskId}/artifacts`, { files })
            return (r && r.cdn_urls) || []
          },
          isPaused: () => typeof this.isNodePaused === 'function' && this.isNodePaused() === true,
          taskDir: path.join(this.workspaces.tasksDir, String(taskId), 'computer-use'),
        })
        clearInterval(progressInterval)
        outputStream.stop().catch(() => {})
        console.log(`[computer-use] ${payload.metadata?.desktop || '-'} → ${payload.status}${payload.error ? '  ' + payload.error : ''}`)
        await this.cloud.submitResult(taskId, payload)
        return
      }

      // ── Short-circuit: machine_host — run a rented IRIS machine as a container here (#195950) ──
      // Owner-only, no command from the task, keys fetched once over this node's own channel.
      if (task.type === 'machine_host') {
        const { runMachineHostTask } = require('./machine-host-task')
        const payload = await runMachineHostTask(task, { cloud: this.cloud })
        clearInterval(progressInterval)
        outputStream.stop().catch(() => {})
        console.log(`[machine-host] ${task.config?.action || '-'} ${task.config?.name || '-'} → ${payload.status}${payload.error ? '  ' + payload.error : ''}`)
        await this.cloud.submitResult(taskId, payload)
        return
      }

      // ── Short-circuit: hive_search — local search across inbox + iMessage ──
      if (task.type === 'hive_search') {
        const searchQuery = (task.prompt || '').trim().toLowerCase()
        const searchConfig = task.config || {}
        const searchType = searchConfig.search_type || 'all'
        const searchLimit = searchConfig.limit || 10
        const results = []

        // `iris locate providers`: which file-search engine this node uses and what else it has.
        if (searchConfig.op === 'providers') {
          clearInterval(progressInterval)
          outputStream.stop().catch(() => {})
          await this.cloud.submitResult(taskId, {
            status: 'completed',
            output: JSON.stringify(require('./disk-search').listProviders()),
            duration_ms: Date.now() - startTime,
          })
          return
        }

        console.log(`[hive-search] Searching for "${searchQuery}" (type=${searchType})`)

        // Search Hive inbox
        if (searchType === 'all' || searchType === 'inbox') {
          const inboxDir = path.join(os.homedir(), '.iris', 'hive', 'inbox')
          const manifestPath = path.join(inboxDir, '.manifest.jsonl')
          try {
            if (fs.existsSync(manifestPath)) {
              const raw = fs.readFileSync(manifestPath, 'utf-8').trim()
              for (const line of raw.split('\n')) {
                try {
                  const item = JSON.parse(line)
                  const haystack = [item.file, item.original_name, item.message, item.from_node, item.url]
                    .filter(Boolean).join(' ').toLowerCase()
                  if (haystack.includes(searchQuery)) {
                    let preview = item.message || ''
                    if (preview.length < 20) {
                      try {
                        const fp = path.join(inboxDir, item.file)
                        if (fs.existsSync(fp)) preview = fs.readFileSync(fp, 'utf-8').substring(0, 200)
                      } catch {}
                    }
                    results.push({
                      source: 'inbox',
                      match: item.original_name || item.file,
                      preview: preview.substring(0, 120).replace(/\n/g, ' '),
                      date: item.received_at,
                    })
                  }
                } catch {}
              }
            }
          } catch {}
        }

        // Search iMessage (macOS only)
        if (searchType === 'all' || searchType === 'imessage') {
          try {
            const dbPath = path.join(os.homedir(), 'Library', 'Messages', 'chat.db')
            if (fs.existsSync(dbPath)) {
              const q = searchQuery.replace(/'/g, "''").replace(/[%_\\]/g, c => '\\' + c)
              const safeLimit = Math.max(1, Math.min(parseInt(searchLimit, 10) || 10, 50))
              const sql = `SELECT m.text, m.date/1000000000 + 978307200 as unix_ts, h.id as handle FROM message m LEFT JOIN handle h ON m.handle_id = h.ROWID WHERE m.text LIKE '%${q}%' ESCAPE '\\' ORDER BY m.date DESC LIMIT ${safeLimit}`
              const output = execSync(`sqlite3 "${dbPath}"`, {
                input: sql, timeout: 10000, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
              })
              for (const line of output.trim().split('\n')) {
                if (!line) continue
                const parts = line.split('|')
                results.push({
                  source: 'imessage',
                  match: parts[2] || 'unknown',
                  preview: (parts[0] || '').substring(0, 120).replace(/\n/g, ' '),
                  date: parts[1] ? new Date(Number(parts[1]) * 1000).toISOString() : null,
                })
              }
            }
          } catch { /* not macOS or no access */ }
        }

        // Whole-disk files (#188665): the node's own index — fsearch, Spotlight, locate, or a
        // labelled home-folder scan. Kept to its own `limit` so it cannot crowd out the inbox.
        let fileRows = []
        // A machine whose owner turned file search off (a client's server registered to this
        // account) refuses HERE, whatever the caller did — and says so, never a silent 0.
        if (searchType === 'all' || searchType === 'files') {
          fileRows = await require('./file-search-policy').fileRowsForSearch((task.prompt || '').trim(), { limit: searchLimit, provider: searchConfig.provider || null })
        }

        const limitedResults = results.slice(0, searchLimit).concat(fileRows)
        console.log(`[hive-search] Found ${limitedResults.length} result(s) for "${searchQuery}"`)
        // What may leave this machine (#188665): never IRIS's patient-data storage, and on a
        // patient-data task or machine only counts — no file names, message text or inbox names.
        const guarded = require('../lib/file-search-guard').guardSearchResults(limitedResults, { task })

        clearInterval(progressInterval)
      outputStream.stop().catch(() => {})
        await this.cloud.submitResult(taskId, {
          status: 'completed',
          output: JSON.stringify(guarded),
          duration_ms: Date.now() - startTime,
        })
        return
      }

      // ── Exchange task: clone repo + create branch before execution ──
      let exchangeRepoDir = null
      if (task.type === 'exchange_task' && task.config?.repo_url) {
        const repoUrl = task.config.repo_url
        const branch = task.config.branch_name || `exchange/${taskId.substring(0, 8)}`
        exchangeRepoDir = path.join(workspace.dir, 'repo')
        // An exchange task is git work by definition — clone, branch, commit, push.
        // Fail with the prerequisite named instead of `Command failed: git clone ...`.
        requireGit('This exchange task')
        console.log(`[exchange] Cloning ${repoUrl} → ${exchangeRepoDir} (branch: ${branch})`)
        try {
          execSync(`git clone --depth 50 "${repoUrl.replace(/"/g, '')}" "${exchangeRepoDir}"`, {
            timeout: 120000, stdio: 'pipe',
          })
          execSync(`git checkout -b "${branch.replace(/"/g, '')}"`, {
            cwd: exchangeRepoDir, timeout: 10000, stdio: 'pipe',
          })
          // Override workspace dir so iris-code runs inside the repo
          workspace.dir = exchangeRepoDir
          console.log(`[exchange] Repo ready on branch ${branch}`)
        } catch (err) {
          console.error(`[exchange] Git clone failed: ${err.message}`)
          // Continue anyway — iris-code can still work without a repo
        }
      }

      // Delegate to runtime-specific executor if not iris_agent
      // hive_script always uses runProcess (it has its own node handler — don't route through bash)
      let result
      if (runtime !== 'iris_agent' && task.type !== 'hive_script') {
        require('../lib/sent-files').placeSentFiles(task, workspace.dir)
        result = await this.runRuntimeProcess(task, runtime, workspace, outputLines)
      } else {
        result = await this.runProcess(task, workspace, outputLines, outputStream)
      }

      // ── Exchange task: commit + push changes after execution ──
      if (exchangeRepoDir && result.exitCode === 0) {
        try {
          const branch = task.config.branch_name || `exchange/${taskId.substring(0, 8)}`
          const hasChanges = execSync('git status --porcelain', {
            cwd: exchangeRepoDir, encoding: 'utf-8', timeout: 5000,
          }).trim()
          if (hasChanges) {
            const safeTitle = (task.title || 'untitled').replace(/[^\w\s.,!?()-]/g, '').substring(0, 72)
            const commitMsg = `Exchange task: ${safeTitle}`
            execSync('git add -A', { cwd: exchangeRepoDir, timeout: 10000, stdio: 'pipe' })
            execSync(`git commit -m "${commitMsg}"`, {
              cwd: exchangeRepoDir, timeout: 30000, stdio: 'pipe',
            })
            execSync(`git push origin "${branch.replace(/"/g, '')}"`, {
              cwd: exchangeRepoDir, timeout: 60000, stdio: 'pipe',
            })
            console.log(`[exchange] Changes committed + pushed to ${branch}`)
            outputLines.push(`[exchange] Branch ${branch} pushed with changes`)
          } else {
            console.log('[exchange] No file changes to commit')
          }
        } catch (err) {
          console.warn(`[exchange] Post-execution git failed: ${err.message}`)
          outputLines.push(`[exchange] Warning: git push failed: ${err.message}`)
        }
      }

      clearInterval(progressInterval)
      outputStream.stop().catch(() => {})

      // ── Retry comms_sync on instant death (exit code null = signal kill) ──
      // Bun-compiled iris binary sometimes crashes on concurrent spawn (tempfile race).
      // One retry after 3s delay typically succeeds. Gated by IRIS_COMMS_SYNC_RETRY
      // (default OFF) — when disabled, an instant death just fails like any other.
      if (TaskExecutor.COMMS_SYNC_RETRY && task.type === 'comms_sync' && result.exitCode === null && (Date.now() - startTime) < 5000) {
        console.log(`[executor] comms_sync: instant death (exit null, ${Date.now() - startTime}ms) — retrying in 3s`)
        await new Promise(r => setTimeout(r, 3000))
        const retryLines = []
        result = await this.runProcess(task, workspace, retryLines, outputStream)
        outputLines.push('[executor] === RETRY ATTEMPT ===', ...retryLines)
        console.log(`[executor] comms_sync retry: exit=${result.exitCode}`)
      }

      // ── Handle login expired — detect [LOGIN_EXPIRED] sentinel in output ──
      const loginExpired = outputLines.some(line => line.includes('[LOGIN_EXPIRED]'))
      if (loginExpired) {
        console.log(`[executor] [${ts()}] Login expired for task ${taskId} — prompting re-auth`)

        // macOS notification
        try {
          execSync(`osascript -e 'display notification "YouTube session expired — sign in to continue" with title "IRIS Daemon" sound name "Ping"'`)
        } catch { /* non-critical — notification may fail in non-GUI contexts */ }

        // Terminal prompt
        console.log('')
        console.log('  ┌──────────────────────────────────────────────────┐')
        console.log('  │  ⚠  YouTube login expired!                       │')
        console.log('  │  A browser will open — sign into YouTube,        │')
        console.log('  │  then the task will retry automatically.          │')
        console.log('  │                                                   │')
        console.log('  │  Press ENTER to open browser, or Ctrl+C to skip. │')
        console.log('  └──────────────────────────────────────────────────┘')
        console.log('')

        // Wait for user to press Enter (or auto-continue after 5 min)
        try {
          await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
              console.log('[executor] Re-auth timed out after 5 minutes — skipping')
              reject(new Error('Re-auth prompt timed out'))
            }, 5 * 60 * 1000)

            // If stdin is a TTY, wait for Enter; otherwise auto-proceed
            if (process.stdin.isTTY) {
              process.stdin.setRawMode(false)
              process.stdin.resume()
              process.stdin.once('data', () => {
                clearTimeout(timeout)
                process.stdin.pause()
                resolve()
              })
            } else {
              // Non-interactive — auto-proceed after 3s (notification is the signal)
              setTimeout(() => { clearTimeout(timeout); resolve() }, 3000)
            }
          })
        } catch {
          // Timed out — submit as failed and move on
          await this.cloud.submitResult(taskId, {
            status: 'failed',
            error: 'Login expired — re-auth timed out',
            output: outputLines.join('\n'),
            duration_ms: Date.now() - startTime
          })
          this.notifyDiscord(task, 'failed', Date.now() - startTime, outputLines, 'Login expired — user did not re-auth').catch(() => {})
          return
        }

        // Launch headed save-session
        console.log('[executor] Launching YouTube re-auth browser...')
        const freelabelRoot = this.freelabelPath || findFreelabelPath()
        try {
          // NEVER execSync A BROWSER HERE (#182371). This is the daemon's own event loop.
          //
          // execSync holds it for the child's entire life, and this child was a HEADED browser
          // with `--timeout 600000` and an execSync timeout of ten minutes. For that whole
          // window the daemon answered nothing — no /health, no task dispatch, no heartbeat —
          // so its watchdog killed it. Measured on the live node: 54 kills, stalls of 60s, 87s,
          // 90s, 122s and 264s. The watchdog was never the fault; it was the only part behaving
          // correctly.
          //
          // Detached + unref'd, so the re-auth window opens for the human and this process goes
          // straight back to serving. We deliberately do NOT await it: nothing here can make a
          // person finish a login, and pretending to wait is what cost us the event loop.
          await new Promise((resolve, reject) => {
            let child
            try {
              child = spawn(
                'npx',
                ['playwright', 'test', 'tests/e2e/save-youtube-session.spec.ts', '--headed', '--timeout', '600000'],
                { cwd: freelabelRoot, stdio: 'ignore', detached: true },
              )
            } catch (spawnErr) {
              reject(spawnErr)
              return
            }
            // A spawn that fails asynchronously (npx missing, bad cwd) must still surface —
            // otherwise "re-auth launched" becomes a claim nobody can check.
            child.once('error', reject)
            child.once('spawn', () => {
              child.unref()
              resolve()
            })
          })
          console.log('[executor] YouTube re-auth browser launched (detached) — complete the login, then re-run the task')
        } catch (authErr) {
          console.error(`[executor] Re-auth failed: ${authErr.message}`)
          await this.cloud.submitResult(taskId, {
            status: 'failed',
            error: 'Login expired — re-auth failed',
            output: outputLines.join('\n'),
            duration_ms: Date.now() - startTime
          })
          this.notifyDiscord(task, 'failed', Date.now() - startTime, outputLines, 'Login expired — re-auth failed').catch(() => {})
          return
        }

        // Retry the original task
        const retryOutputLines = []
        outputLines.push('[executor] Retrying after re-auth...')
        result = await this.runProcess(task, workspace, retryOutputLines, outputStream)
        outputLines.push(...retryOutputLines)

        // If it fails again, give up
        const stillExpired = retryOutputLines.some(line => line.includes('[LOGIN_EXPIRED]'))
        if (stillExpired) {
          console.error('[executor] Still not logged in after re-auth — giving up')
          await this.cloud.submitResult(taskId, {
            status: 'failed',
            error: 'Login expired — re-auth succeeded but still not logged in',
            output: outputLines.join('\n'),
            duration_ms: Date.now() - startTime
          })
          this.notifyDiscord(task, 'failed', Date.now() - startTime, outputLines, 'Still not logged in after re-auth').catch(() => {})
          return
        }
      }

      // Collect output files
      const files = this.workspaces.collectOutputFiles(taskId)

      // Submit result (truncate output to avoid oversized payloads that lose the status field)
      const fullOutput = outputLines.join('\n')
      const MAX_OUTPUT = 50000 // 50KB max
      const cap = (v) => {
        if (typeof v !== 'string' || v === '') return v === '' ? '' : undefined
        return v.length > MAX_OUTPUT ? '... (truncated) ...\n' + v.slice(-MAX_OUTPUT) : v
      }
      const truncatedOutput = fullOutput.length > MAX_OUTPUT
        ? '... (truncated) ...\n' + fullOutput.slice(-MAX_OUTPUT)
        : fullOutput

      // For browser tasks, non-zero exit doesn't mean total failure —
      // e.g. discover tasks scrape successfully but Playwright exits non-zero
      // because the n8n chat interaction failed or the wait was interrupted.
      // EXCEPTION: custom_playwright (requirement tests) — non-zero IS a real test
      // failure that needs to flow back as 'failed' so the webhook reports correctly.
      let taskStatus = statusForExit(task.type, result.exitCode)

      // A non-zero browser task is usually benign (scrape succeeded, n8n hiccup
      // on the trailing chat step). But a CATASTROPHIC crash — the script never
      // ran at all (missing module, broken npx/bin, no tests found) — must NOT be
      // laundered into a green "completed". Otherwise a total infra break reports
      // success to the scheduler and never alerts. Escalate those to real failures.
      if (taskStatus === 'completed_with_warnings') {
        const fatalCrash = /Cannot find module|MODULE_NOT_FOUND|command not found|No tests found|npm ERR!|npm error|Missing script|Unknown discover script|Cannot find package|Executable doesn't exist|ENOENT|No SOM campaigns configured/i.test(truncatedOutput)
        if (fatalCrash) {
          taskStatus = 'failed'
          console.log(`[executor] [${ts()}] Task ${taskId} escalated to FAILED — catastrophic crash detected (script never ran)`)
        }
      }

      // 🌐 BROWSER-MISSING is a SILENT killer (#137525): a Playwright scrape can hit
      // "please run npx playwright install" / missing-executable and STILL EXIT 0,
      // reporting 0 results as success. The check above only runs for non-zero exits,
      // so it never catches this. Detect the launch-failure signature REGARDLESS of
      // exit code and fail loudly so the operator sees "browser unavailable", not an
      // empty list. (Provisioning at daemon startup should prevent this; this is the
      // defense-in-depth that guarantees we never launder a dead browser into green.)
      if (taskStatus !== 'failed' && BROWSER_LAUNCH_FAILURE_RE.test(truncatedOutput)) {
        taskStatus = 'failed'
        console.log(`[executor] [${ts()}] Task ${taskId} escalated to FAILED — Playwright/Chromium unavailable (browser never launched, #137525). Run \`npm run bridge:doctor -- --fix\` or \`npx playwright install chromium\`.`)
      }
      // iris-api's NodeTaskController validator only accepts:
      //   completed, failed, skipped, timeout
      // `completed_with_warnings` triggers HTTP 422 "selected status is invalid",
      // which silently drops the result write — the work succeeded but iris-api
      // never sees it. Map down to `completed` and stash the original under metadata
      // so we don't lose the warning signal.
      const wireStatus = taskStatus === 'completed_with_warnings' ? 'completed' : taskStatus

      // EXECUTED JOB → INBOX (epic #184516). A handoff run on this node (`iris hive handoff
      // --run`) is dispatched with config.hive_inbox + inbox_type 'job'. Its result belongs in
      // the same inbox a delivered message lands in, so "what did my agent do with that item"
      // is answered by `iris hive inbox`, not by digging through task history. Best-effort:
      // the result is still submitted below whether or not the inbox write succeeds.
      if (task.config?.hive_inbox && task.config?.inbox_type === 'job') {
        try {
          await this._saveToHiveInbox(task, { status: wireStatus, result: truncatedOutput })
        } catch (err) {
          console.error(`[hive-inbox] Job entry failed: ${err.message}`)
        }
      }

      // #196662: `iris hive browser` jobs — which sign-in was used, and the screenshot.
      let hiveBrowserData = null
      if (task.type === 'browser_agent' && task.config?.hive_browser) {
        try {
          hiveBrowserData = await require('./browser-agent-extras').collectData(task, {
            workspaceDir: workspace.dir,
            session: task._hiveBrowserSession,
            browserSession: task._browserSession || null,
            phi,
            upload: async (files) => {
              const r = await this.cloud.post(`/api/v6/node-agent/tasks/${taskId}/artifacts`, { files })
              return (r && r.cdn_urls) || []
            }
          })
        } catch (e) {
          hiveBrowserData = { hive_browser: 1, screenshot: { error: e.message } }
        }
      }

      await this.cloud.submitResult(taskId, {
        status: wireStatus,
        output: truncatedOutput,
        files,
        duration_ms: Date.now() - startTime,
        // Top-level exit_code, not just nested under metadata: the CLI reads
        // `final.result.exit_code`, sitting alongside output/duration_ms —
        // metadata.exit_code alone was invisible to it (#181633).
        exit_code: result.exitCode,
        // The SEPARATED streams, alongside the merged `output` that older callers still read.
        // Both execution paths (tmux-with-redirect and direct spawn) now resolve these; sending
        // only the merged field is what made "a caller cannot tell an error from a result" true
        // no matter how carefully the node kept them apart (#182004).
        stdout: cap(result.stdout),
        stderr: cap(result.stderr),
        // #187919: where the portal run got to, so a retry (and the person deciding on one) knows
        // it resumes at record N. Counts and indexes only — safe even for a PHI task.
        ...(portalRun ? { data: { portal_run: portalCheckpoint.safeSummary(portalCheckpoint.readSummary(portalRun.file)) } } : {}),
        ...(hiveBrowserData ? { data: hiveBrowserData } : {}),
        metadata: {
          // WHICH MACHINE ACTUALLY RAN THIS (#182312). A task dispatched to one node executed
          // on another, and nothing in the result said so — three selftest runs scored 6/8,
          // 0/1 and 4/8 before anyone noticed two of those numbers described different
          // computers. Stamping the executor turns a silent mis-route into something a caller
          // can assert on, which is the difference between a bug found in one command and one
          // found in a client's data.
          executed_by_node_id: this.nodeId ?? null,
          executed_by_node_name: this.nodeName ?? null,
          exit_code: result.exitCode,
          ...(taskStatus !== wireStatus ? { internal_status: taskStatus } : {}),
        },
      })

      console.log(`[executor] [${ts()}] Task ${taskId} ${taskStatus} in ${Date.now() - startTime}ms${result.exitCode ? ` (exit code ${result.exitCode})` : ''}`)

      // ── Upload Playwright videos as lead deliverables ──
      // Never for a PHI task (#187918): the recording IS what the robot saw.
      if (task.type === 'custom_playwright' && task.config?.lead_id && !phi) {
        try {
          const taskDir = path.join(this.workspaces.tasksDir, taskId)
          const testResultsDir = path.join(taskDir, 'test-results')
          const videoFiles = []
          // Playwright puts videos in test-results/<test-hash>/*.webm
          if (fs.existsSync(testResultsDir)) {
            const walk = (dir) => {
              for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name)
                if (entry.isDirectory()) walk(full)
                else if (entry.name.endsWith('.webm') || entry.name.endsWith('.mp4')) videoFiles.push(full)
              }
            }
            walk(testResultsDir)
          }

          if (videoFiles.length > 0) {
            const flApiUrl = process.env.FL_API_URL || 'https://raichu.heyiris.io'
            let flApiToken = process.env.IRIS_API_KEY || process.env.FL_RAICHU_API_TOKEN || ''
            if (!flApiToken) {
              // Read from SDK env file
              try {
                const sdkEnv = fs.readFileSync(path.join(os.homedir(), '.iris', 'sdk', '.env'), 'utf-8')
                const match = sdkEnv.match(/IRIS_API_KEY=(.+)/)
                if (match) flApiToken = match[1].trim()
              } catch {}
            }
            const leadId = task.config.lead_id
            const reqName = task.config?.requirement_name || task.title || 'Requirement Test'
            const statusLabel = taskStatus === 'completed' ? 'PASSED' : 'FAILED'

            for (const videoPath of videoFiles.slice(0, 3)) { // max 3 videos per test
              try {
                const FormData = (await import('undici')).FormData
                const form = new FormData()
                form.append('type', 'file')
                form.append('title', `${reqName} — ${statusLabel}`)
                form.append('file', new Blob([fs.readFileSync(videoPath)], { type: 'video/webm' }), path.basename(videoPath))

                const uploadRes = await fetch(`${flApiUrl}/api/v1/leads/${leadId}/deliverables`, {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${flApiToken}` },
                  body: form,
                })
                if (uploadRes.ok) {
                  console.log(`[executor] Uploaded video deliverable for lead ${leadId}: ${path.basename(videoPath)}`)
                } else {
                  console.log(`[executor] Video upload failed: ${uploadRes.status} ${uploadRes.statusText}`)
                }
              } catch (uploadErr) {
                console.log(`[executor] Video upload error: ${uploadErr.message}`)
              }
            }
          }
        } catch (videoErr) {
          console.log(`[executor] Video collection error: ${videoErr.message}`)
        }
      }

      // ── Task chaining REMOVED (Apr 26, 2026) ──
      // All task types (discover, som_batch, inbox_scan) now run as independent scheduled jobs.
      // Chaining was elegant but fragile — caused Chrome/Playwright process explosions when
      // scheduled jobs + chains fired simultaneously (e.g. 3 discovers → 3 som_batches → 3 inbox_scans).
      // Jobs: #761 (discover, hourly), #762 (som_batch, every 2h), #792 (inbox_scan, every 2h).

      // ── Auto-chain: remotion/remotion_carousel → upload to CDN + post to Buffer ──
      if ((task.type === 'remotion' || task.type === 'remotion_carousel') && task.config?.auto_publish !== false) {
        const workspaceDir = workspace?.dir || workspace?.projectDir
        if (workspaceDir) {
          // Find all rendered PNGs in workspace (check /slides for carousel, or root for single)
          const slidesDir = path.join(workspaceDir, 'slides')
          const searchDirs = [slidesDir, workspaceDir]
          let pngFiles = []
          for (const dir of searchDirs) {
            try {
              if (fs.existsSync(dir)) {
                const entries = fs.readdirSync(dir).filter(f => f.endsWith('.png'))
                pngFiles = entries.map(f => ({ name: f, path: path.join(dir, f) }))
                if (pngFiles.length > 0) break
              }
            } catch { /* skip */ }
          }

          if (pngFiles.length > 0) {
            console.log(`[executor] [${ts()}] Remotion chain: uploading ${pngFiles.length} PNGs to CDN...`)
            try {
              // Read files and base64 encode
              const artifacts = pngFiles.map(f => ({
                filename: f.name,
                content_base64: fs.readFileSync(f.path).toString('base64'),
                content_type: 'image/png'
              }))

              // Upload to CDN via iris-api
              const uploadResult = await this.cloud.post(`/api/v6/node-agent/tasks/${taskId}/artifacts`, { files: artifacts })
              const cdnUrls = (uploadResult?.cdn_urls || []).map(u => u.url || u)
              console.log(`[executor] [${ts()}] Remotion chain: ${cdnUrls.length} files uploaded to CDN`)

              // Post cover slide (first image) to Buffer via fl-api
              if (cdnUrls.length > 0) {
                const caption = task.config?.caption || task.title || 'New from FreeLabel'
                const flApiUrl = process.env.FL_API_URL || process.env.IRIS_FL_API_URL || 'https://raichu.heyiris.io'
                const flApiToken = process.env.FL_API_TOKEN || ''

                // Try loading token from SDK env if not in process env
                if (!flApiToken) {
                  try {
                    const sdkEnv = path.join(os.homedir(), '.iris', 'sdk', '.env')
                    if (fs.existsSync(sdkEnv)) {
                      const envContent = fs.readFileSync(sdkEnv, 'utf-8')
                      const match = envContent.match(/^FL_API_TOKEN=(.+)$/m)
                      if (match) process.env.FL_API_TOKEN = match[1].trim()
                    }
                  } catch { /* fine */ }
                }
                const resolvedToken = process.env.FL_API_TOKEN || ''

                if (resolvedToken) {
                  try {
                    const bufferPayload = JSON.stringify({
                      image_url: cdnUrls[0],
                      caption,
                      draft: true
                    })
                    const url = new URL('/api/v1/buffer/post-image', flApiUrl)
                    const res = await fetch(url.toString(), {
                      method: 'POST',
                      headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${resolvedToken}`
                      },
                      body: bufferPayload
                    })
                    const bufferResult = await res.json().catch(() => ({}))
                    console.log(`[executor] [${ts()}] Remotion chain: Buffer post ${res.ok ? 'success' : 'failed'}`, bufferResult?.success ? '' : bufferResult?.errors?.[0]?.error || '')
                  } catch (bufErr) {
                    console.log(`[executor] [${ts()}] Remotion chain: Buffer post failed: ${bufErr.message}`)
                  }
                } else {
                  console.log(`[executor] [${ts()}] Remotion chain: Skipping Buffer post (no FL_API_TOKEN in env or ~/.iris/sdk/.env)`)
                }
              }
            } catch (uploadErr) {
              console.log(`[executor] [${ts()}] Remotion chain: CDN upload failed: ${uploadErr.message}`)
            }
          }
        }
      }

      // Discord notification — reflect the REAL status. A catastrophic browser
      // crash escalated to 'failed' above must fire a ❌ alert, not a green ✅.
      const notifyStatus = taskStatus === 'failed' ? 'failed' : 'completed'
      const notifyError = taskStatus === 'failed'
        ? `Task exited ${result.exitCode} and never produced output — likely a crashed/missing dependency. Check daemon logs.`
        : undefined
      this.notifyDiscord(task, notifyStatus, Date.now() - startTime, outputLines, notifyError).catch(() => {})
    } catch (err) {
      clearInterval(progressInterval)
      outputStream.stop().catch(() => {})

      // The tmux path's promise rejects on a non-zero, non-graceful exit
      // (see runProcess) — that exit code was recorded on runningTasks
      // before the rejection, but this handler used to drop it entirely,
      // losing exactly the exit code a failed run needs (#181633). Read it
      // back here, before `finally` deletes the entry.
      const runningEntry = this.runningTasks.get(taskId)
      const exitCode = runningEntry?._exitCode ?? null
      // #191560 — killed on purpose (a cancel, or this daemon shutting down): say that, not the
      // bare "Process exited with code null" a signal leaves behind.
      const stopReason = runningEntry?._stopReason || this._stopReason || null

      await this.cloud.submitResult(taskId, {
        status: 'failed',
        error: stopReason ? `Interrupted: ${stopReason}` : err.message,
        output: outputLines.join('\n'),
        duration_ms: Date.now() - startTime,
        exit_code: exitCode,
        // The separated streams on the FAILURE path too. runProcess attaches them to the
        // rejection precisely so they survive it. Sending them only on success is how the
        // exit code was lost before (#181633) and it fails the same way here: a non-zero exit
        // is exactly when a caller needs stderr, and `hive selftest` exits 42 by design, so
        // EVERY acceptance run takes this branch.
        stdout: typeof err.stdout === 'string' ? err.stdout : undefined,
        stderr: typeof err.stderr === 'string' ? err.stderr : undefined,
        metadata: {
          ...(stopReason ? { interrupted: true, interrupted_reason: stopReason } : {}),
          exit_code: exitCode,
          executed_by_node_id: this.nodeId ?? null,
          executed_by_node_name: this.nodeName ?? null,
        }
      })

      console.error(`[executor] [${ts()}] Task ${taskId} failed: ${err.message}`)

      // Discord notification
      this.notifyDiscord(task, 'failed', Date.now() - startTime, outputLines, err.message).catch(() => {})
    } finally {
      // Clean up credential temp file immediately — never persist sessions on disk
      if (credentialFilePath && fs.existsSync(credentialFilePath)) {
        fs.unlinkSync(credentialFilePath)
        console.log(`[executor] Credential file cleaned up: ${credentialFilePath}`)
      }
      // Free this task's gate hold (reservation), reap its tmux session, then drop it
      // from the live map. This is the ONE release point — it runs on every exit path
      // including catch — which is why a leaked lock is now structurally impossible.
      this.gate.release(taskId)
      // Clean up tmux session if this task used one (with completion data for ledger)
      const runningEntry = this.runningTasks.get(taskId)
      if (runningEntry?.tmux && runningEntry.sessionName) {
        const durationMs = runningEntry._startedAt ? Date.now() - runningEntry._startedAt : null
        try { this.tmux.cleanup(runningEntry.sessionName, { exitCode: runningEntry._exitCode ?? null, durationMs }) } catch {}
      }
      this.runningTasks.delete(taskId)

      // ── Drain: start every queued task whose resources are now free ──
      // The gate reserves each as it dequeues (so cross-resource tasks can start
      // together); re-entry uses { fromGate: true } to skip re-admission. A small
      // delay lets Chromium fully exit before the next browser task spawns.
      this._drainGate(ts)

      // Clean up workspace after a delay (keep for debugging). NOT for a PHI task (#187918): its
      // workspace is where the full result, screenshots and recordings were kept INSTEAD of
      // being sent — the local_ref in its result points here. Deleting it a minute later would
      // turn "kept on the node" into "kept nowhere".
      if (!phi) setTimeout(() => this.workspaces.cleanup(taskId), 60000)
      // A PHI task's workspace is sealed into its vault — encrypt, verify, THEN delete — so what
      // "stays on the node" stays there encrypted. Anything that fails to seal stays as it was.
      else if (phiVaultEntry) {
        const entry = phiVaultEntry
        phiVault.absorbWorkspace(entry, workspace.dir, { taskId, runKey: portalRun ? portalRun.runKey : null })
          .then(r => console.log(`[executor] PHI task ${taskId}: ${r.absorbed} file(s), ${r.bytes} bytes sealed into vault ${entry.name}${r.failed.length ? ` — ${r.failed.length} left in place: ${r.failed.map(f => f.error).join('; ')}` : ''}`))
          .catch(e => console.warn(`[executor] PHI task ${taskId}: vault absorb failed (${e.message}) — workspace left in place`))
      }
    }
  }

  // outputStream is OPTIONAL. It carries live output to the cloud while the task runs, and a
  // caller that does not pass one gets exactly the previous behaviour — which is what keeps
  // the direct-invocation tests, and any other call site, working unchanged.
  runProcess (task, workspace, outputLines, outputStream = null) {
    // Was `new Promise(async (resolve, reject) => { ... })`. A throw inside an async executor never
    // reaches `reject`: it becomes an unhandled rejection and Node exits — so any error before spawn
    // (a 401 pulling a script, a malformed task) killed the whole daemon and every task on it
    // (#186174). Now a throw anywhere in the body rejects this promise and fails only the task.
    return new Promise((resolve, reject) => {
      this._runProcessBody(task, workspace, outputLines, outputStream, resolve, reject).catch(reject)
    }).finally(() => {
      // #188567: a run that held a drive read-write lets go of it however it ended.
      if (typeof task._driveRelease === 'function') {
        try { task._driveRelease() } catch (e) { console.warn(`[executor] drive release failed: ${e.message}`) }
        task._driveRelease = null
      }
    })
  }

  _runProcessBody (task, workspace, outputLines, outputStream, resolve, reject) {
    return Promise.resolve().then(async () => {
      // spawnOptions travels WITH cmd/args. Declared together so a branch that
      // sets a command and forgets the platform's spawn options reads as
      // incomplete rather than as working code (#185143's first patch fixed a
      // function the failing path never called; this is the same trap).
      let cmd, args, spawnOptions

      // Type-collapse remap — iris-api's NodeTaskController has historically classified
      // some chained tasks under the wrong `type` (e.g. inbox_scan dispatched as type=leadgen,
      // prompt="execute"). When the title is a known task type and the prompt doesn't look
      // like the listed type's grammar, trust the title. This is a workaround until iris-api
      // stops collapsing types — keeps the daemon resilient regardless.
      if (task.type === 'leadgen' && task.title === 'inbox_scan') {
        // Also normalize the prompt: iris-api's stub prompt "execute" isn't a valid
        // campaign target for the inbox_scan handler — default to "all" so we scan
        // every active SOM account.
        const normalizedPrompt = (!task.prompt || task.prompt.trim() === 'execute') ? 'all' : task.prompt
        console.log(`[executor] [type-remap] task ${task.id?.substring(0,8)} title=inbox_scan but type=leadgen — routing as inbox_scan (prompt: "${task.prompt}" → "${normalizedPrompt}")`)
        task.type = 'inbox_scan'
        task.prompt = normalizedPrompt
      }

      // venue-search dispatched as sandbox_execute — remap to venue_search so
      // the prompt is treated as a search query, not a bash script.
      // Two variants: (a) prompt is a plain query, (b) prompt is a full bash/Playwright script.
      // For (b), the script already handles itself — leave as sandbox_execute.
      // For (a), remap to venue_search.
      if (task.type === 'sandbox_execute' && (task.title || '').startsWith('venue-search')) {
        const prompt = (task.prompt || '').trim()
        const isScript = prompt.startsWith('#!') || prompt.startsWith('set ') || prompt.includes('node ') || prompt.includes('npx ')
        if (!isScript) {
          const query = prompt || (task.title || '').replace(/^venue-search:\s*/i, '')
          console.log(`[executor] [type-remap] task ${task.id?.substring(0,8)} title="${task.title}" but type=sandbox_execute — routing as venue_search (query: "${query}")`)
          task.type = 'venue_search'
          task.prompt = query
        }
      }

      switch (task.type) {
        case 'playbook_run':
        case 'skill_run': {
          // Run a playbook (or legacy skill) via the iris CLI binary
          // task.prompt = playbook name (e.g., "production-deploy")
          // task.config.args = playbook args object (e.g., { action: "status", service: "fl-api" })
          const irisPath = this.findIris()
          const skillName = (task.prompt || '').trim()
          if (!skillName) throw new Error('skill_run requires a skill name in task.prompt')
          const skillArgs = []
          if (task.config?.args && typeof task.config.args === 'object') {
            for (const [key, value] of Object.entries(task.config.args)) {
              skillArgs.push(`--${key}=${String(value)}`)
            }
          }
          ;({ cmd, args } = playbookRunCommand(irisPath, skillName, skillArgs))
          // Run in the project root if given (so playbooks can find .iris/playbooks/)
          const playbookCwd = resolvePlaybookCwd(task.config)
          if (playbookCwd) workspace.projectDir = playbookCwd
          // Windows has no `sh` for playbookRunCommand's install-if-missing, so do it here.
          if (process.platform === 'win32') {
            const got = await ensurePlaybookInstalled(irisPath, skillName, { cwd: playbookCwd || undefined })
            if (got !== 'present') console.log(`[executor] playbook ${skillName}: ${got}`)
          }
          break
        }

        case 'shell': {
          // Run a shell command directly — task.prompt is the command
          cmd = 'sh'
          args = ['-c', task.prompt]
          break
        }

        case 'notification': {
          // Send a macOS notification — task.prompt is the message
          const notifTitle = task.config?.title || 'IRIS Hive'
          const notifSubtitle = task.config?.subtitle || ''
          const notifMsg = (task.prompt || 'Ping!').replace(/'/g, "'\\''")
          cmd = 'osascript'
          args = ['-e', `display notification "${notifMsg}" with title "${notifTitle}"${notifSubtitle ? ` subtitle "${notifSubtitle}"` : ''}`]
          break
        }

        case 'mcp_call': {
          // Call a tool on an MCP server this node has ALLOWED. The task names the server;
          // it never supplies a command, so the cloud can ask for `argent` and can only get
          // it if this machine's owner put `argent` in ~/.iris/mcp-servers.json.
          //
          // Letting the task carry {command, args} was rejected: `sandbox_execute` already
          // runs arbitrary shell from this same channel, so the capability would not be new,
          // but that path goes through planScriptExecution() which can contain or refuse it.
          // A long-lived MCP server process bypasses that entirely — a wider hole by a
          // quieter route.
          //
          // Omit `tool` to get tools/list, which is how a node answers "what can you do".
          const mcpCfg = task.config || {}
          const mcpServer = mcpCfg.server || mcpCfg.mcp_server || (task.prompt || '').trim()
          if (!mcpServer) {
            reject(new Error("mcp_call requires config.server (the server NAME, allowlisted on this node) — commands are never accepted from a task"))
            return
          }

          const mcpReq = {
            server: mcpServer,
            tool: mcpCfg.tool || null,
            arguments: mcpCfg.arguments || mcpCfg.args || {},
            timeout_ms: Number(mcpCfg.timeout_ms) > 0 ? Number(mcpCfg.timeout_ms) : undefined,
            cwd: mcpCfg.cwd || workspace.dir
          }
          const mcpReqPath = path.join(workspace.dir, 'mcp-request.json')
          fs.writeFileSync(mcpReqPath, JSON.stringify(mcpReq, null, 2), 'utf-8')

          cmd = 'node'
          args = [path.join(path.resolve(__dirname), 'mcp-run.js'), mcpReqPath]
          break
        }

        case 'hive_script': {
          // Run a Node.js script that can require the IRIS SDK
          // task.prompt = the JS script content
          cmd = 'node'
          const hiveScriptPath = path.join(workspace.dir, 'hive-script.js')
          // Prepend process.chdir so require('./iris-sdk') resolves to daemon/ directory
          const sdkDir = path.resolve(__dirname)
          const wrappedScript = `process.chdir(${JSON.stringify(sdkDir)});\n${task.prompt}`
          fs.writeFileSync(hiveScriptPath, wrappedScript, 'utf-8')
          args = [hiveScriptPath]
          break
        }

        case 'code_generation': {
          // The node's IRIS agent runs the prompt non-interactively — see agent-cli.js for why
          // this no longer assumes an `iris-code` binary (every task failed with exit 127).
          // The prompt carries the default "prove it on the PR" rule (#188292) unless PHI or opted out.
          const agent = require('./agent-cli').agentCommand(require('./fail-first').codingPrompt(task, { phi: isPhiTask(task) }))
          cmd = agent.cmd
          args = agent.args
          // Nobody is there to answer a permission prompt — see unattendedPermissionEnv.
          task.config = task.config || {}
          task.config.env_vars = { ...require('./agent-cli').unattendedPermissionEnv(task), ...(task.config.env_vars || {}) }
          break
        }

        case 'sandbox_execute': {
          // Execute a shell script. THIS is the path `iris hive run <node> "<cmd>"`
          // takes, and the one that died on the Windows node with
          // `spawn /bin/bash ENOENT` (#185143, #184733) — not the free-form
          // `default` case below. A .sh file is also not executable by cmd.exe and
          // Windows has no exec bit, so the interpreter, the extension and the
          // chmod all have to follow the platform together.
          const script = scriptFor(workspace.dir, task.prompt)
          fs.writeFileSync(script.scriptPath, script.content, 'utf-8')
          if (script.mode) fs.chmodSync(script.scriptPath, script.mode)
          cmd = script.cmd
          args = script.args
          // windowsVerbatimArguments on Windows. Without it node escapes the quoted script path
          // to \"…\", and cmd.exe answers "is not recognized" for every `iris hive run` (#192109).
          spawnOptions = script.spawnOptions
          break
        }

        case 'user_script': {
          // Run a saved, account-scoped script BY SLUG. The script content is
          // pulled from the cloud if this machine doesn't have it (Hive "named
          // script" use case), then run per its runtime.
          const slug = (task.config?.script_slug || task.prompt || '').trim()
          if (!slug) throw new Error('user_script requires a script_slug')
          const expectedSha = task.config?.script_sha256 || null
          const script = await resolveUserScriptBySlug(slug, expectedSha, this.cloud, task.id)
          const runtime = task.config?.runtime || script.runtime || 'bash'
          const ext = { bash: 'sh', node: 'js', python: 'py', playwright: 'spec.ts' }[runtime] || 'sh'
          const scriptPath = path.join(workspace.dir, `user-script.${ext}`)
          fs.writeFileSync(scriptPath, script.script_content, 'utf-8')

          // M6.2 — the files this script needs, written next to it. A watermarker without its
          // watermark fails deep inside itself; materialising first means a missing asset is
          // reported here, with the asset's name, instead of as whatever the script does when
          // its input is absent.
          try {
            const assets = await resolveUserScriptAssets(slug, this.cloud, task.id)
            if (assets.length) materialiseAssets(workspace.dir, assets)
          } catch (e) {
            // A script whose inputs are incomplete should not start. Throwing here fails the
            // task with the reason, rather than running something that will produce wrong
            // output and exit 0.
            throw new Error(`could not prepare assets for '${slug}': ${e.message}`)
          }
          // S2.2/S2.3 — DECIDE HOW THIS RUNS BEFORE RUNNING IT.
          //
          // The decision lives in daemon/sandbox.js, not here. This file is 4,000 lines because
          // every capability historically bought itself a branch in it, and a branch in here is
          // a branch nobody can test. planScriptExecution() is pure and covered; this call site
          // only has to obey it.
          //
          // playwright keeps the host path for now: it drives a real browser and has its own
          // Chromium provisioning, so containerising it is its own piece of work rather than a
          // flag. Saying that out loud beats leaving a silent exception in a security path.
          if (runtime === 'playwright') {
            cmd = 'npx'; args = ['playwright', 'test', scriptPath]
            break
          }

          // #189589 — the run's settings, as IRIS_ARG_<NAME>. Carried to both paths: the host
          // spawn (below, in spawnEnv) and the sandbox, which inherits NOTHING and is handed them.
          task._scriptArgEnv = { ...require('./script-args').runEnv(task), ...require('./script-args').scriptArgEnv(task.config?.args) }
          if (Object.keys(task._scriptArgEnv).length) {
            console.log(`[executor] user_script '${slug}' settings: ${Object.keys(task._scriptArgEnv).join(', ')}`)
          }

          // #188567 — a Hive drive at /workspace. rw takes the drive's one write lock (held in the
          // drive, so every node sees it) until this run ends; ro takes none. Refusals fail the
          // task with the reason — never a run without the drive it asked for.
          let drive = null
          if (task.config?.drive) {
            const timeoutS = Number(task.timeout_seconds || task.config?.timeout_seconds) || 300
            const dp = require('./drive-mount').planDriveMount(task.config.drive, { holder: `task-${task.id}`, ttlSeconds: timeoutS + 120 })
            if (!dp.ok) throw new Error(`refusing to run '${slug}': ${dp.reason}`)
            task._driveRelease = dp.release
            drive = { hostPath: dp.hostPath, readOnly: dp.readOnly }
            console.log(`[executor] user_script '${slug}' drive ${dp.name} at /workspace (${dp.readOnly ? 'read-only' : 'read-write'})`)
          }

          const plan = planScriptExecution({
            runtime,
            scriptPath,
            drive,
            env: task._scriptArgEnv,
            outputDir: workspace.outputDir || path.join(workspace.dir, '.output'),
            manifest: script.manifest || task.config?.manifest || {},
            policy: nodePolicyFromEnv(),
            isolation: await getIsolationState(),
            // #190056: an approved hardware run may leave the sandbox on a personal node.
            gate: task.config?.gate
          })

          if (plan.mode === 'refused') {
            // Fail the task with the reason. NOT a downgrade to the host: everything upstream —
            // the manifest, the routing gate, the page seam — is built believing isolation holds
            // where it is required, and quietly running anyway makes all of it a lie at once.
            throw new Error(`refusing to run '${slug}' unisolated: ${plan.reason}`)
          }

          if (plan.mode === 'host') {
            // Say it in the log. An unisolated run is a legitimate choice on a personal
            // machine and an invisible one is how that choice stops being a choice.
            console.log(`[executor] user_script '${slug}' running UNISOLATED on the host${plan.reason ? ` (${plan.reason})` : ''}`)
            if (runtime !== 'node' && runtime !== 'python') fs.chmodSync(scriptPath, '755')
          } else {
            console.log(`[executor] user_script '${slug}' sandboxed — network ${plan.args.includes('none') ? 'DENIED' : 'allowed'}`)
          }

          cmd = plan.cmd
          args = plan.args
          break
        }

        case 'test_run': {
          // Free-form command: resolve the shell from the platform this daemon is
          // running on, rather than asserting bash exists.
          const plan = shellFor(task.prompt)
          cmd = plan.cmd
          args = plan.args
          spawnOptions = plan.spawnOptions
          break
        }

        case 'comms_sync': {
          // DISABLED on this node: comms_sync (Pulse WhatsApp/iMessage/Gmail ingest)
          // was being dispatched repeatedly by fl-api pulse:tick and kept launching
          // WhatsApp Web over and over. Skip unless explicitly re-enabled with
          // IRIS_COMMS_SYNC_ENABLED=1. (Source dispatch is also disabled in
          // fl-api RunDueRequirements Phase 3.)
          if (process.env.IRIS_COMMS_SYNC_ENABLED !== '1') {
            console.log(`[executor] comms_sync DISABLED — skipping ${task.id?.substring(0, 8)} (set IRIS_COMMS_SYNC_ENABLED=1 to re-enable)`)
            resolve({ success: true, skipped: true, output: 'comms_sync disabled on this node' })
            return
          }
          // Rate limit (#171288): even when enabled, never run more often than the cooldown.
          // This is what makes re-enabling SAFE — the original problem was pulse:tick
          // dispatching comms_sync repeatedly and relaunching WhatsApp Web over and over.
          // A cooldown caps it to at most one run per window regardless of how many the
          // server queues. Default 15 min; tune with IRIS_COMMS_SYNC_COOLDOWN_MS.
          const cooldownMs = parseInt(process.env.IRIS_COMMS_SYNC_COOLDOWN_MS || '900000', 10)
          const sinceLast = this._lastCommsSyncAt ? (Date.now() - this._lastCommsSyncAt) : Infinity
          if (sinceLast < cooldownMs) {
            const waitS = Math.round((cooldownMs - sinceLast) / 1000)
            console.log(`[executor] comms_sync rate-limited — ${waitS}s until next allowed run; skipping ${task.id?.substring(0, 8)}`)
            resolve({ success: true, skipped: true, output: `comms_sync rate-limited (cooldown ${cooldownMs}ms, ${waitS}s remaining)` })
            return
          }
          this._lastCommsSyncAt = Date.now()
          // Pulse-dispatched silent comms sync. Server queues these every 15 min
          // for users with stale lead_comms; bridge picks up and runs the iris
          // CLI sync-comms command which fetches iMessage/Mail/Gmail and POSTs
          // to /atlas/comms/ingest. Score updates on the next pulse:tick.
          //
          // task.config = { lead_ids: [...], days: 30, limit: 50 }
          const cfg = task.config || {}
          const leadIds = Array.isArray(cfg.lead_ids) ? cfg.lead_ids : []
          if (leadIds.length === 0) {
            reject(new Error('comms_sync: no lead_ids in config'))
            return
          }
          const days = cfg.days || 30
          const limit = cfg.limit || 50

          // Use absolute path to iris — daemon's PATH (set by launchd/systemd)
          // doesn't include ~/.iris/bin where the binary lives. Falls back to
          // bare 'iris' if the absolute path doesn't exist (some installs).
          // Auth comes from ~/.iris/sdk/.env (FL_API_TOKEN + IRIS_USER_ID).
          const irisAbsPath = path.join(os.homedir(), '.iris', 'bin', 'iris')
          cmd = fs.existsSync(irisAbsPath) ? irisAbsPath : 'iris'
          args = ['leads', 'sync-comms', ...leadIds.map(String), '--days', String(days), '--limit', String(limit)]

          // Stagger comms_sync start by 2s to avoid concurrent Bun binary spawn races.
          // The iris binary (Bun-compiled) can crash with exit code null when multiple
          // instances initialize simultaneously (shared tempfile/lockfile contention).
          const otherIrisTasks = [...this.runningTasks.values()].filter(e => e._taskType === 'comms_sync' || e._taskType === 'inbox_scan')
          if (otherIrisTasks.length > 0) {
            console.log(`[executor] comms_sync: waiting 3s — another iris task running`)
            await new Promise(r => setTimeout(r, 3000))
          }

          console.log(`[executor] comms_sync: ${leadIds.length} lead(s), days=${days}, cmd=${cmd}`)
          break
        }

        case 'custom_playwright': {
          // Execute a user-provided Playwright script in an isolated workspace.
          // script_content comes via task.config.script_content (from template or hiveRunScript tool).
          // Credentials injected automatically via BROWSER_SESSION_FILE env var (existing pipeline).
          // Input params passed via task.config.env_vars.
          const scriptContent = (task.config && task.config.script_content) || task.prompt
          if (!scriptContent || scriptContent.length < 10) {
            reject(new Error('custom_playwright task requires script_content in config'))
            return
          }

          const scriptPath = path.join(workspace.dir, 'custom-test.spec.ts')
          fs.writeFileSync(scriptPath, scriptContent, 'utf-8')

          // Write minimal playwright config so script runs standalone in workspace
          const timeoutMs = ((task.timeout_seconds || task.config?.timeout_seconds || 600) * 1000)
          const videoDir = path.join(workspace.dir, 'test-videos')
          fs.mkdirSync(videoDir, { recursive: true })
          // #187918: a PHI task is not recorded at all — custom_playwright used to film every run
          // (and upload it for a lead). A failure screenshot is kept, on this machine only.
          const phiRun = isPhiTask(task)
          const pwConfig = [
            "import { defineConfig } from '@playwright/test';",
            'export default defineConfig({',
            `  timeout: ${timeoutMs},`,
            '  use: {',
            '    headless: false,',
            phiRun ? `    video: 'off',` : `    video: { mode: 'on', size: { width: 1280, height: 720 } },`,
            phiRun ? `    screenshot: 'only-on-failure',` : `    screenshot: 'on',`,
            '  },',
            '  outputDir: "test-results",',
            '});'
          ].join('\n')
          fs.writeFileSync(path.join(workspace.dir, 'playwright.config.ts'), pwConfig, 'utf-8')

          // Resolve a hosting project that has @playwright/test installed.
          // Then symlink its node_modules into the workspace so Node's module
          // resolution (which walks up from the spec file's location) can find
          // @playwright/test without needing a per-task npm install.
          const flPath = findFreelabelPath()
          const candidateHosts = [
            process.env.IRIS_PLAYWRIGHT_HOST,
            flPath,
            flPath ? path.join(flPath, 'iris-code') : null,
            path.join(os.homedir(), '.iris'),
          ].filter(Boolean)
          let hostDir = null
          for (const cand of candidateHosts) {
            if (fs.existsSync(path.join(cand, 'node_modules/@playwright/test/package.json'))) {
              hostDir = cand
              break
            }
          }

          if (hostDir) {
            // Symlink host's node_modules into workspace — Node resolves @playwright/test
            // from the spec file's directory, walks up, finds workspace/node_modules first.
            const wsNodeModules = path.join(workspace.dir, 'node_modules')
            try {
              if (!fs.existsSync(wsNodeModules)) {
                fs.symlinkSync(path.join(hostDir, 'node_modules'), wsNodeModules, 'dir')
              }
            } catch (e) {
              console.log(`[executor] symlink failed (${e.message}), falling back to NODE_PATH`)
            }
            // --workers=2 runs 2 tests in parallel within a single spec (speeds up multi-check requirement runs)
            const workers = process.env.PLAYWRIGHT_WORKERS || '2'
            cmd = 'npx'
            args = ['playwright', 'test', scriptPath, playwrightHeadedFlag(), `--timeout=${timeoutMs}`, `--workers=${workers}`].filter(Boolean)
            workspace.projectDir = workspace.dir
            // Belt-and-suspenders: also set NODE_PATH so module resolution can find it
            workspace.env = { ...(workspace.env || {}), NODE_PATH: path.join(hostDir, 'node_modules') }
          } else {
            // Fallback: install @playwright/test into the workspace
            console.log('[executor] custom_playwright: no host project found, installing @playwright/test in workspace...')
            await new Promise((resolve, reject) => {
              const p = spawn('npm', ['install', '--no-save', '@playwright/test@latest'], { cwd: workspace.dir, stdio: 'inherit' })
              p.on('close', code => code === 0 ? resolve() : reject(new Error(`npm install playwright failed (exit ${code})`)))
            })
            cmd = 'npx'
            args = ['playwright', 'test', scriptPath, playwrightHeadedFlag(), `--timeout=${timeoutMs}`].filter(Boolean)
            workspace.projectDir = workspace.dir
          }
          break
        }

        case 'browser_agent': {
          // agent-browser (Vercel) as a SECOND browser engine, running ALONGSIDE Playwright.
          //
          // Nothing here replaces or demotes the Playwright path. `som` and `leadgen` were 18 of
          // the last 30 production tasks and are the working half of Hive; swapping the engine
          // under them would be rewriting what carries the traffic, on an engine that had not
          // been installed. This adds a lane instead.
          //
          // WHAT IT IS GOOD FOR, and the reason it is worth a lane: agent-browser is a
          // deterministic CDP command CLI (open / read / click / type / batch), not an
          // LLM-in-the-loop. The AGENT is the caller. So it suits work where the page is not
          // known ahead of time and no stable selector exists to write a spec against — which is
          // exactly where the existing scrapers break when a site moves its markup.
          //
          // Auth stays a node property: it reads cookies from the same session file the
          // Playwright lane already uses, so "runs in the user's authenticated, scoped, audited
          // node" holds for this lane too rather than being re-earned.
          const rawCommands = (task.config && task.config.commands) || task.prompt
          const commands = Array.isArray(rawCommands)
            ? rawCommands.filter(Boolean)
            : String(rawCommands || '').split('\n').map(c => c.trim()).filter(Boolean)

          if (!commands.length) {
            reject(new Error(
              'browser_agent requires config.commands (array) or a newline-separated prompt. ' +
              'Each line is one agent-browser command, e.g. "open https://example.com" then "read".'
            ))
            return
          }

          // NODE VERSION: WARN, DO NOT BLOCK.
          //
          // agent-browser declares `node >=24`, and the first version of this executor rejected
          // anything lower. Then I ran it on Node 22 and it drove a real browser fine — so the
          // guard would have refused working nodes on the strength of a declared range that is
          // more conservative than reality. A guard that invents a failure is worse than no
          // guard: the task never runs and the log blames the node.
          //
          // So: say so once, and let the engine speak for itself. npm prints EBADENGINE, which is
          // noisy but honest, and a genuine incompatibility still fails loudly with its own error.
          const nodeMajor = parseInt(process.versions.node.split('.')[0], 10)
          if (nodeMajor < 24) {
            console.log(
              `[executor] browser_agent: node ${process.versions.node} is below agent-browser's ` +
              'declared >=24 — verified working on 22, proceeding. If it fails on an engine error, ' +
              'that is the reason, and the Playwright lane is unchanged and still available.'
            )
          }

          const version = process.env.AGENT_BROWSER_VERSION || 'latest'

          // SEEDING AUTH: the two lanes do not speak the same session format, and finding that
          // out required running it rather than reading it.
          //
          // BROWSER_SESSION_FILE is one of two things, set further up this file: a Chrome PROFILE
          // DIRECTORY (extracted from a tar.gz credential), or a JSON file in Playwright's
          // `storageState` shape — {cookies:[...], origins:[...]}. The first version of this
          // executor handed either straight to `cookies set --curl`, on the assumption that its
          // documented JSON auto-detection would cope. It does not: storageState returns
          // "no cookies found in input", and because the seed runs inside a --bail batch, EVERY
          // authenticated task would have failed at command one.
          //
          // agent-browser does accept a flat cookie array, so translate. The profile-directory
          // case has no equivalent and is skipped with a reason rather than half-attempted.
          //
          // #196662: resolveSession also reads the VAULT session the executor fetched for
          // config.bloq_id + platform (task.config.env_vars — this lane used to read only
          // process.env, so a vault sign-in never reached it) and, for `iris hive browser --as
          // <site>`, ~/.iris/sessions/<site>.json on this machine.
          const hiveBrowser = require('./browser-agent-extras')
          const session = hiveBrowser.resolveSession(task)
          task._hiveBrowserSession = session
          if (session.missing) console.log(`[executor] browser_agent: no saved sign-in for "${session.missing}" on this machine — running signed out`)
          else if (session.source) console.log(`[executor] browser_agent: sign-in from ${session.source}`)
          const sessionFile = session.file
          const preamble = []
          if (sessionFile && fs.existsSync(sessionFile)) {
            if (fs.statSync(sessionFile).isDirectory()) {
              console.log(
                `[executor] browser_agent: ${sessionFile} is a Chrome profile directory, which this ` +
                'lane cannot consume — running unauthenticated. Profile-backed targets belong in the ' +
                'Playwright lane until this is wired.'
              )
            } else {
              try {
                const parsed = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'))
                const cookies = Array.isArray(parsed) ? parsed : (parsed.cookies || [])
                if (cookies.length) {
                  const flat = path.join(workspace.dir, 'agent-browser-cookies.json')
                  fs.writeFileSync(flat, JSON.stringify(cookies), 'utf-8')
                  fs.chmodSync(flat, 0o600)
                  preamble.push(`cookies set --curl ${JSON.stringify(flat)}`)
                  console.log(`[executor] browser_agent: seeded ${cookies.length} cookie(s) from ${sessionFile}`)
                } else {
                  console.log(`[executor] browser_agent: ${sessionFile} carried no cookies — running unauthenticated`)
                }
              } catch (e) {
                // A malformed session must not take the task with it; the target may not need auth.
                console.log(`[executor] browser_agent: could not read session ${sessionFile} (${e.message}) — running unauthenticated`)
              }
            }
          } else if (sessionFile) {
            console.log(`[executor] browser_agent: session file ${sessionFile} not found — running unauthenticated`)
          }

          // --bail by default. The CLI's own default is "continue all", which for unattended
          // automation means later steps run against a page that never loaded and the failure is
          // reported several commands away from its cause.
          const bail = (task.config && task.config.bail === false) ? [] : ['--bail']

          // ORDERING: cookies need a page. `Network.setCookies` fails with "Invalid cookie
          // fields" when no target is open — a message that says nothing about the real cause,
          // and which I chased through three wrong theories (the sentinel `expires: -1`, then the
          // sameSite value, then the field set) before noticing the only thing that had changed
          // was running `close --all` first.
          //
          // So the seed goes AFTER an initial open, and the caller's own first command runs again
          // afterwards so the page they asked for loads WITH the cookies rather than before them.
          // Costs one extra navigation; the alternative is a lane that silently browses signed
          // out, which is the failure this whole session keeps finding.
          //
          // #196662: the borrowed `open` is the FIRST open, wherever it is — `iris hive browser`
          // starts with a marker eval or a `tab <id>` switch, and those must not cost the sign-in.
          let batch = hiveBrowser.seedOrder(commands, preamble)
          if (preamble.length && batch === commands) {
            // No `open` to borrow. Seeding would fail on a cold browser, so skip it and
            // say why rather than emitting a command that dies at step one.
            console.log(
              '[executor] browser_agent: session present but no command is an `open`, ' +
              'so cookies cannot be seeded (they need a page). Include ' +
              '`open <url>` on the target domain to run authenticated.'
            )
          }

          // #196662: `iris hive browser shot` — the screenshot goes to a file in this task's
          // workspace (an absolute path: agent-browser's own background process may have started
          // in another task's directory), JPEG to keep it small; collectData sends it back.
          const shot = hiveBrowser.screenshotPlan(task, workspace.dir)
          if (shot) {
            batch = batch.concat([shot.command])
            task.config.env_vars = { ...(task.config.env_vars || {}), AGENT_BROWSER_SCREENSHOT_FORMAT: 'jpeg', AGENT_BROWSER_SCREENSHOT_QUALITY: '70' }
          }

          // #196662 B9: a browser you keep talking to. The lines run in the session's OWN browser
          // (agent-browser --session iris-<id>), through browser-session-run.js, which also does the
          // tab-group steps agent-browser has no verb for (B13). The id must be in this machine's
          // registry and belong to this task's user — prepare() refuses anything else.
          const browserSessions = require('./browser-sessions')
          if (task.config.hive_browser && task.config.hive_browser.session) {
            let prepared
            try {
              prepared = browserSessions.prepare(task, batch, { version, bail: bail.length > 0 })
            } catch (e) {
              reject(e)
              return
            }
            task._browserSession = { id: prepared.plan.id, op: prepared.plan.op, idle_min: prepared.entry.idle_min }
            if (prepared.plan.watch) task._hiveBrowserWatch = { browser: prepared.plan.executable_path ? path.basename(prepared.plan.executable_path) : null }
            const planFile = path.join(workspace.dir, 'browser-session-plan.json')
            fs.writeFileSync(planFile, JSON.stringify(prepared.plan), { mode: 0o600 })
            console.log(`[executor] browser_agent: session ${prepared.plan.id} ${prepared.plan.op}, ${prepared.plan.lines.length} line(s) via agent-browser@${version}`)
            cmd = process.execPath
            args = [browserSessions.RUNNER, planFile]
            workspace.projectDir = workspace.dir
            break
          }
          if (commands.some(browserSessions.isGroupLine)) {
            reject(new Error('Tab groups need a browser session (its browser carries the IRIS tab-groups helper). ' +
              'Start one: iris hive browser session start --node <machine>, then: iris hive browser session send <id> --steps "group new …"'))
            return
          }

          // #196736: `iris hive browser … --watch` — the same lines in a VISIBLE browser with the IRIS
          // tab group, banner and cursor, the cursor announced before every hover and click. Without
          // --watch nothing below changes: the headless `npx agent-browser batch` path is untouched.
          if (task.config.hive_browser && task.config.hive_browser.watch === true) {
            const browserWatch = require('./browser-watch')
            let plan
            try {
              plan = browserWatch.prepare(batch, { version, bail: bail.length > 0 })
            } catch (e) {
              reject(e)
              return
            }
            const planFile = path.join(workspace.dir, 'browser-watch-plan.json')
            fs.writeFileSync(planFile, JSON.stringify(plan), { mode: 0o600 })
            task._hiveBrowserWatch = { browser: plan.browser_source }
            console.log(`[executor] browser_agent: --watch, ${batch.length} command(s), headed in ${plan.browser_source} browser via ${plan.ab_bin || `npx agent-browser@${version}`}`)
            cmd = process.execPath
            args = [browserWatch.RUNNER, planFile]
            workspace.projectDir = workspace.dir
            break
          }
          console.log(`[executor] browser_agent: ${batch.length} command(s) via agent-browser@${version}`)

          cmd = 'npx'
          args = ['-y', `agent-browser@${version}`, 'batch'].concat(bail).concat(batch)
          workspace.projectDir = workspace.dir
          break
        }

        case 'artisan': {
          // Run a Laravel artisan command against the local fl-api.
          // task.prompt = the artisan command, e.g. "som:creators" or "queue:work --once"
          // task.config.artisan_args = optional extra args array
          const artisanCommand = task.prompt.trim()
          const extraArgs = (task.config && task.config.artisan_args) || []

          if (!this.flApiPath) {
            reject(new Error('This task requires fl-api (Laravel). Set FL_API_PATH env var or freelabel_path in ~/.iris/config.json.'))
            return
          }

          // Lazy-detect Docker mode
          if (this.dockerMode === null) {
            this.dockerMode = isDockerMode()
            console.log(`[executor] Docker mode: ${this.dockerMode}`)
          }

          if (this.dockerMode) {
            // Run via docker compose exec (non-interactive)
            const dockerRoot = path.resolve(this.flApiPath, '..')
            cmd = 'docker'
            args = [
              'compose', '-f', path.join(dockerRoot, 'docker-compose.yml'),
              'exec', '-T', 'api',
              'php', 'artisan', ...artisanCommand.split(' '), ...extraArgs
            ]
            // Override cwd to docker-compose root
            workspace.projectDir = dockerRoot
          } else {
            // Run php artisan directly
            cmd = 'php'
            args = ['artisan', ...artisanCommand.split(' '), ...extraArgs]
            // Run from fl-api root so artisan can find .env
            workspace.projectDir = this.flApiPath
          }
          break
        }

        case 'som': {
          // prompt format: "{campaign} [key=value ...]"
          // e.g. "creators mode=scrape target=https://instagram.com/p/xxx limit=20"
          // Split on whitespace that precedes a key= pattern (preserves values with spaces)
          const somParts = parseKeyValuePrompt(task.prompt.trim())
          const campaign = somParts[0] // creators | courses | beatbox | mayo
          const somExtraArgs = somParts.slice(1) // mode=scrape target=... limit=...

          const freelabelRoot = this.freelabelPath || findFreelabelPath()
          // Bundled SOM specs (shipped with daemon package) — used when full repo isn't available
          const bundledSomDir = path.join(__dirname, '..', 'som')
          const hasBundledSom = fs.existsSync(path.join(bundledSomDir, 'batch-with-login.spec.ts'))
          if (!freelabelRoot && !hasBundledSom) {
            reject(new Error('Freelabel project root not found and no bundled SOM specs. Set FREELABEL_PATH env var or install bridge update.'))
            return
          }

          // ── Campaign config registry (DB-first, som-config.js fallback) ──
          // Phase 2: reads from iris-api /campaign-templates/daemon-configs
          const { configs: somCampaignConfigs, source: configSource, error: configError } = await getCampaignConfigs(freelabelRoot || bundledSomDir, { fresh: true, requireDatabase: true })
          if (configSource === 'unavailable') {
            // #191770: without a fresh answer the script could be the one replaced by `iris som campaign update`.
            reject(new Error(`SOM not run: could not confirm the campaign scripts (${configError}). Nothing was sent.`))
            return
          }
          console.log(`[executor] Campaign configs loaded from ${configSource}`)

          // #195924: no named campaign, or its switch is off → refuse. Never fall through to
          // the spec's defaults (that is how board 38 sent while switched off).
          const somSwitches = await fetchSomCampaignSwitches()
          const somGate = resolveSomCampaign(campaign, somCampaignConfigs, somSwitches.list)
          if (!somGate.ok) {
            console.log(`[executor] ⛔ ${somGate.reason}${somSwitches.error ? ` (${somSwitches.error})` : ''}`)
            reject(new Error(somGate.reason))
            return
          }
          const campaignConfig = somGate.config

          // ── Preflight: check for eligible leads before launching Chromium ──
          if (campaignConfig?.boardId) {
            const filterArg = somExtraArgs.find(a => a.toLowerCase().startsWith('filter='))
            const preflightMode = filterArg ? filterArg.split('=')[1].toLowerCase() : 'new'
            const waitArg = somExtraArgs.find(a => a.toLowerCase().startsWith('wait_days='))
            const preflightWait = waitArg ? parseInt(waitArg.split('=')[1], 10) : 2
            const preflight = await somPreflightCheck(campaignConfig.boardId, campaignConfig.strategy, { mode: preflightMode, waitDays: preflightWait })
            console.log(`[executor] Preflight board ${campaignConfig.boardId} (${preflightMode}): ${preflight.eligible} eligible / ${preflight.total} total — ${preflight.reason}`)
            if (preflight.skip) {
              console.log(`[executor] ⏭️  Skipping ${campaign} — ${preflight.reason}`)
              // Send Discord notification about exhausted leads
              try {
                const webhookUrl = process.env.DISCORD_LMKBOT_WEBHOOK
                if (webhookUrl) {
                  await fetch(webhookUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      embeds: [{
                        title: '🚨 SOM — Leads Exhausted (Skipped)',
                        description: `📋 Board: ${campaignConfig.boardId} | Strategy: ${campaignConfig.strategy} | Account: @${campaignConfig.igAccount}\n✅ ${preflight.reason}\n⚡ Run \`npm run leadgen:${campaign}\` to discover more leads.\n💡 *Chromium was NOT launched — preflight saved compute.*`,
                        color: 0xFFA500,
                      }],
                    }),
                  })
                }
              } catch { /* non-blocking */ }
              resolve({ skipped: true, reason: preflight.reason })
              return
            }
          }

          // Use npx playwright directly with --headed to prevent Chrome crashes
          // (channel: 'chrome' in playwright.config uses system Chrome which needs a visible window)
          cmd = 'npx'
          const somSpecRelative = somParts.some(p => p.startsWith('mode='))
            ? undefined // non-default mode — som.js picks the right spec
            : null // outreach mode — resolve below
          // Resolve spec path: prefer full repo, fall back to bundled som/ directory
          const somSpec = somSpecRelative === undefined ? undefined
            : freelabelRoot ? 'tests/e2e/batch-with-login.spec.ts'
            : path.join(bundledSomDir, 'batch-with-login.spec.ts')

          if (somSpec) {
            // Direct playwright invocation for outreach mode (most common)
            args = ['playwright', 'test', somSpec, playwrightHeadedFlag(), '--timeout=600000'].filter(Boolean)
            // Campaign registry takes priority over task.config to prevent mismatches
            const somEnv = {
              BOARD_ID: campaignConfig?.boardId || task.config?.boardId || '',
              STRATEGY: campaignConfig?.strategy || task.config?.strategy || '',
              IG_ACCOUNT: campaignConfig?.igAccount || task.config?.igAccount || '',
              LIMIT: String(somExtraArgs.find(a => a.startsWith('limit='))?.split('=')[1] || '15'),
              SOM_SOURCE: task.config?.chained_from ? 'chain' : (task.config?.scheduled ? 'schedule' : 'dispatch'),
              SOM_TASK_ID: task.id || '',
            }
            // Warn if task.config disagrees with registry
            if (campaignConfig && task.config?.boardId && task.config.boardId !== campaignConfig.boardId) {
              console.log(`[executor] ⚠️  SOM config mismatch: task.config.boardId=${task.config.boardId} but ${campaign} should be ${campaignConfig.boardId}. Using registry.`)
            }
            if (campaignConfig && task.config?.strategy && task.config.strategy !== campaignConfig.strategy) {
              console.log(`[executor] ⚠️  SOM config mismatch: task.config.strategy="${task.config.strategy}" but ${campaign} should be "${campaignConfig.strategy}". Using registry.`)
            }
            // Merge extra key=value args as env vars
            for (const arg of somExtraArgs) {
              const [k, ...v] = arg.split('=')
              if (k && v.length) somEnv[k.toUpperCase()] = v.join('=')
            }
            // Pass action as SOM_MODE so som.js can resolve the correct spec
            const somAction = task.data?.action || task.config?.action
            if (somAction) somEnv.SOM_MODE = somAction
            task.config = task.config || {}
            task.config.env_vars = { ...(task.config.env_vars || {}), ...somEnv }
          } else {
            // Non-outreach mode (scrape, engage, email, inbox checks) — let som.js handle it
            const somAction = task.data?.action || task.config?.action
            const somEnvVars = {}
            if (somAction) somEnvVars.SOM_MODE = somAction
            // Pass task config fields as env vars for specs that need them
            if (task.config?.target_handle) somEnvVars.TARGET_HANDLE = task.config.target_handle
            if (task.config?.ig_account) somEnvVars.IG_ACCOUNT = task.config.ig_account
            if (freelabelRoot) {
              cmd = 'npm'
              args = ['run', `som:${campaign}`, '--', ...somExtraArgs]
            } else {
              // Use bundled som.js from daemon package
              cmd = 'node'
              args = [path.join(bundledSomDir, 'som.js'), campaign, ...somExtraArgs]
            }
            task.config = task.config || {}
            task.config.env_vars = { ...(task.config.env_vars || {}), ...somEnvVars }
          }
          workspace.projectDir = freelabelRoot || bundledSomDir
          break
        }

        case 'som_reply': {
          // Reply Responder execution primitive (#166707): send ONE approved DM reply
          // to ONE lead and log it outbound to lead_comms. Runs the bundled
          // som/send-reply.spec.ts (needs the som/ helpers + instagram-auth-*.json
          // session files), mirroring `case 'som'`. Dry-run defaults OFF here because
          // the operator already approved the message in the Web UI reply pane.
          const replyCfg = task.config || {}
          const replyHandle = String(replyCfg.handle || replyCfg.target_handle || '').replace(/^@/, '').trim()
          const replyMessage = String(replyCfg.message || task.prompt || '').trim()
          const replyIgAccount = replyCfg.ig_account || replyCfg.igAccount || 'heyiris.io'
          const replyLeadId = replyCfg.lead_id || replyCfg.leadId || ''
          if (!replyHandle || !replyMessage) {
            reject(new Error('som_reply requires config.handle and config.message'))
            return
          }

          const replySomDir = path.join(__dirname, '..', 'som')
          const replySpec = path.join(replySomDir, 'send-reply.spec.ts')
          if (!fs.existsSync(replySpec)) {
            reject(new Error(`send-reply spec missing: ${replySpec} — run bridge update`))
            return
          }
          const replySessionFile = path.join(replySomDir, `instagram-auth-${replyIgAccount}.json`)
          if (!fs.existsSync(replySessionFile)) {
            reject(new Error(`IG session missing for @${replyIgAccount} (${replySessionFile}) — re-auth this account before replying.`))
            return
          }

          cmd = 'npx'
          args = ['playwright', 'test', replySpec, playwrightHeadedFlag(), '--timeout=180000'].filter(Boolean)

          const replyEnv = {
            HANDLE: replyHandle,
            MESSAGE: replyMessage,
            IG_ACCOUNT: replyIgAccount,
            LEAD_ID: String(replyLeadId || ''),
            // Board id so the outbound reply is logged with bloq_id (board-scoped inbox).
            BOARD_ID: String(replyCfg.bloq_id || replyCfg.board_id || ''),
            // Operator-approved send → real by default; pass config.dry_run to preview.
            DRY_RUN: replyCfg.dry_run ? '1' : '0',
            IRIS_FL_API_URL: process.env.IRIS_FL_API_URL || process.env.FL_API_URL || 'https://raichu.heyiris.io',
          }
          const replyToken = process.env.HEYIRIS_TOKEN || process.env.IRIS_API_KEY || process.env.FL_API_TOKEN
          if (replyToken) replyEnv.HEYIRIS_TOKEN = replyToken
          task.config = task.config || {}
          task.config.env_vars = { ...(task.config.env_vars || {}), ...replyEnv }
          workspace.projectDir = replySomDir
          break
        }

        case 'leadgen': {
          // SDK-only leadgen — no Freelabel checkout, no IG sessions, no Playwright.
          // Calls fl-api /leads endpoints directly with the user's own FL_API_TOKEN.
          // Anyone running the daemon can use this; their token = their leads.
          //
          // Prompt format: "{action} [key=value ...]"
          //   enrich bloq_id=38 limit=20    — enrich N leads in a bloq via quick-enrich-ig + /enrich
          //   create handle=@foo bloq_id=38 — create + enrich one lead (set enrich=0 to skip)
          const lgParts = task.prompt.trim().split(/\s+/)
          const lgAction = lgParts[0] || 'enrich'
          const lgParams = Object.fromEntries(
            lgParts.slice(1).map(kv => {
              const i = kv.indexOf('=')
              return i < 0 ? [kv, '1'] : [kv.slice(0, i), kv.slice(i + 1)]
            })
          )

          // Resolve token: env → sdk/.env → IRIS_API_KEY → config.json node_api_key
          let lgToken = process.env.FL_API_TOKEN || process.env.HEYIRIS_TOKEN
          if (!lgToken) {
            try {
              const sdkEnv = path.join(os.homedir(), '.iris', 'sdk', '.env')
              if (fs.existsSync(sdkEnv)) {
                const raw = fs.readFileSync(sdkEnv, 'utf-8')
                const m = raw.match(/^FL_API_TOKEN=(.+)$/m) || raw.match(/^IRIS_API_KEY=(.+)$/m)
                if (m) lgToken = m[1].trim()
              }
            } catch { /* ignore */ }
          }
          if (!lgToken) {
            try {
              const configPath = path.join(os.homedir(), '.iris', 'config.json')
              if (fs.existsSync(configPath)) {
                const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
                lgToken = config.node_api_key || null
              }
            } catch { /* ignore */ }
          }
          if (!lgToken) {
            reject(new Error('leadgen: no API token found. Set FL_API_TOKEN env var, IRIS_API_KEY in ~/.iris/sdk/.env, or run iris auth login'))
            return
          }

          const lgApiBase = process.env.FL_API_URL || 'https://raichu.heyiris.io'

          // Resolve user_id: task → env → ~/.iris/sdk/.env (IRIS_USER_ID).
          // fl-api requires user_id query param on most /leads endpoints.
          let lgUserId = task.user_id || process.env.IRIS_USER_ID || null
          if (!lgUserId) {
            try {
              const sdkEnv = path.join(os.homedir(), '.iris', 'sdk', '.env')
              if (fs.existsSync(sdkEnv)) {
                const m = fs.readFileSync(sdkEnv, 'utf-8').match(/^IRIS_USER_ID=(.+)$/m)
                if (m) lgUserId = m[1].trim()
              }
            } catch { /* ignore */ }
          }
          if (!lgUserId) {
            reject(new Error('leadgen: no user_id (set task.user_id, IRIS_USER_ID env, or ~/.iris/sdk/.env)'))
            return
          }

          const lgScript = `
const TOKEN = ${JSON.stringify(lgToken)};
const API = ${JSON.stringify(lgApiBase)};
const USER_ID = ${JSON.stringify(String(lgUserId))};
const ACTION = ${JSON.stringify(lgAction)};
const PARAMS = ${JSON.stringify(lgParams)};

function withUser(p) { return p + (p.includes('?') ? '&' : '?') + 'user_id=' + USER_ID; }

async function call(method, p, body) {
  const url = API + withUser(p);
  const res = await fetch(url, {
    method,
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) throw new Error(method + ' ' + p + ' -> ' + res.status + ': ' + text.slice(0, 200));
  return json;
}

(async () => {
  if (ACTION === 'create') {
    if (!PARAMS.handle || !PARAMS.bloq_id) throw new Error('create requires handle= and bloq_id=');
    const created = await call('POST', '/api/v1/leads', { handle: PARAMS.handle, bloq_id: Number(PARAMS.bloq_id), user_id: Number(USER_ID) });
    const id = created.id || created.data?.id;
    console.log('[leadgen] created lead ' + id + ' (' + PARAMS.handle + ')');
    if (id && PARAMS.enrich !== '0') {
      try { await call('POST', '/api/v1/leads/' + id + '/quick-enrich-ig', {}); console.log('[leadgen] quick-enriched ' + id); } catch (e) { console.log('[leadgen] quick-enrich failed: ' + e.message); }
      try { await call('POST', '/api/v1/leads/' + id + '/enrich', {}); console.log('[leadgen] full-enriched ' + id); } catch (e) { console.log('[leadgen] enrich failed: ' + e.message); }
    }
    console.log(JSON.stringify({ action: 'create', lead_id: id }, null, 2));
    return;
  }

  if (ACTION === 'enrich') {
    if (!PARAMS.bloq_id) throw new Error('enrich requires bloq_id=');
    const limit = Number(PARAMS.limit || 20);
    // fl-api LeadController::index reads userId from the ROUTE param, not the query string,
    // and the SDK Bearer token doesn't resolve to auth()->user() — so we must hit the
    // user-scoped path. Bug surfaced as 400 "User ID required" on the daemon (May 4).
    const list = await call('GET', '/api/v1/users/' + USER_ID + '/leads?bloq_id=' + PARAMS.bloq_id + '&per_page=' + limit, null);
    const leads = list.data || list.leads || (Array.isArray(list) ? list : []);
    console.log('[leadgen] fetched ' + leads.length + ' lead(s) from bloq ' + PARAMS.bloq_id);
    let ok = 0, fail = 0;
    for (const lead of leads) {
      try {
        await call('POST', '/api/v1/leads/' + lead.id + '/quick-enrich-ig', {});
        await call('POST', '/api/v1/leads/' + lead.id + '/enrich', {});
        console.log('[leadgen] enriched ' + lead.id + ' (' + (lead.handle || lead.name || '') + ')');
        ok++;
      } catch (e) {
        console.log('[leadgen] FAIL ' + lead.id + ': ' + e.message);
        fail++;
      }
    }
    console.log(JSON.stringify({ action: 'enrich', bloq_id: PARAMS.bloq_id, total: leads.length, ok, fail }, null, 2));
    return;
  }

  throw new Error('unknown action: ' + ACTION + ' (expected: create | enrich)');
})().catch(err => { console.error('[leadgen] ERROR: ' + err.message); process.exit(1); });
`
          const lgScriptPath = path.join(workspace.dir, 'leadgen-task.js')
          fs.writeFileSync(lgScriptPath, lgScript, 'utf-8')
          cmd = 'node'
          args = [lgScriptPath]
          break
        }

        case 'linkedin': {
          // prompt format: "{campaign} [key=value ...]"
          // e.g. "search query=AI+engineer limit=30 enrich=1"
          // e.g. "inbox limit=50 enrich=1"
          const linkedinParts = task.prompt.trim().split(/\s+/)
          const linkedinCampaign = linkedinParts[0]
          const linkedinExtraArgs = linkedinParts.slice(1)

          const linkedinRoot = this.freelabelPath || findFreelabelPath()
          if (!linkedinRoot) {
            reject(new Error('This task requires the Freelabel project checkout. Set freelabel_path in ~/.iris/config.json or FREELABEL_PATH env var.'))
            return
          }

          cmd = 'npm'
          args = ['run', `linkedin:${linkedinCampaign}`, '--', ...linkedinExtraArgs]
          workspace.projectDir = linkedinRoot
          break
        }

        case 'email': {
          // prompt format: "{campaign} [key=value ...]"
          // e.g. "lawfirms limit=10 enrich=1"
          // e.g. "batch board=38 strategy=ai-course limit=20"
          const emailParts = task.prompt.trim().split(/\s+/)
          const emailCampaign = emailParts[0]
          const emailExtraArgs = emailParts.slice(1)

          const emailRoot = this.freelabelPath || findFreelabelPath()
          if (!emailRoot) {
            reject(new Error('This task requires the Freelabel project checkout. Set freelabel_path in ~/.iris/config.json or FREELABEL_PATH env var.'))
            return
          }

          cmd = 'npm'
          args = ['run', `email:${emailCampaign}`, '--', ...emailExtraArgs]
          workspace.projectDir = emailRoot
          break
        }

        case 'email_send': {
          // Single transactional email via this node's Apple Mail
          // config: { to_email, to_name, subject, body_text, cc_email, attachments }
          const emailConfig = task.config || {}
          if (!emailConfig.to_email || !emailConfig.subject) {
            reject(new Error('email_send requires: to_email, subject'))
            return
          }

          try {
            const bridgePort = process.env.BRIDGE_PORT || 3200
            const mailResp = await fetch(`http://localhost:${bridgePort}/api/mail/send`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                to_email: emailConfig.to_email,
                to_name: emailConfig.to_name || '',
                subject: emailConfig.subject,
                body_text: emailConfig.body_text || '',
                cc_email: emailConfig.cc_email || null,
                attachments: emailConfig.attachments || []
              })
            })
            const mailResult = await mailResp.json()
            resolve({
              output: `Email sent to ${emailConfig.to_email} via Apple Mail`,
              result: mailResult
            })
          } catch (mailErr) {
            reject(new Error(`email_send failed: ${mailErr.message}`))
          }
          return
        }

        case 'twitter': {
          // prompt format: "{campaign} [key=value ...]"
          // e.g. "search query=AI+engineer limit=30 enrich=1"
          // e.g. "replies target=https://x.com/user/status/123 limit=30"
          const twitterParts = task.prompt.trim().split(/\s+/)
          const twitterCampaign = twitterParts[0]
          const twitterExtraArgs = twitterParts.slice(1)

          const twitterRoot = this.freelabelPath || findFreelabelPath()
          if (!twitterRoot) {
            reject(new Error('This task requires the Freelabel project checkout. Set freelabel_path in ~/.iris/config.json or FREELABEL_PATH env var.'))
            return
          }

          cmd = 'npm'
          args = ['run', `twitter:${twitterCampaign}`, '--', ...twitterExtraArgs]
          workspace.projectDir = twitterRoot
          break
        }

        case 'threads': {
          // prompt format: "{campaign} [key=value ...]"
          // e.g. "replies target=https://www.threads.com/@user/post/CODE limit=30 board=38"
          const threadsParts = task.prompt.trim().split(/\s+/)
          const threadsCampaign = threadsParts[0]
          const threadsExtraArgs = threadsParts.slice(1)

          const threadsRoot = this.freelabelPath || findFreelabelPath()
          if (!threadsRoot) {
            reject(new Error('This task requires the Freelabel project checkout. Set freelabel_path in ~/.iris/config.json or FREELABEL_PATH env var.'))
            return
          }

          cmd = 'npm'
          args = ['run', `threads:${threadsCampaign}`, '--', ...threadsExtraArgs]
          workspace.projectDir = threadsRoot
          break
        }

        case 'remotion': {
          // prompt format: "{composition} [key=value ...]"
          // e.g. "SocialPostStill brand=freelabel headline=AI+Agents+Are+Here"
          // e.g. "SocialPost brand=discover headline=Top+10+AI+Tools"
          // e.g. "BrandIntro brand=beatbox"
          const remotionParts = task.prompt.trim().split(/\s+/)
          const composition = remotionParts[0]
          const remotionExtraArgs = remotionParts.slice(1)

          const remotionRoot = findRemotionPath()
          if (!remotionRoot) {
            reject(new Error('Remotion not installed. Run: curl -fsSL https://heyiris.io/install-code | bash'))
            return
          }

          // Lazy-install dependencies on first use
          try {
            await ensureRemotionInstalled(remotionRoot)
          } catch (e) {
            reject(new Error(`Remotion dependency install failed: ${e.message}`))
            return
          }

          // Build props: prefer config.props (full JSON) over key=value args
          let props = {}
          if (task.config && task.config.props && typeof task.config.props === 'object') {
            props = task.config.props
          } else {
            for (const arg of remotionExtraArgs) {
              const [k, ...vParts] = arg.split('=')
              if (k && vParts.length) props[k] = vParts.join('=').replace(/\+/g, ' ')
            }
          }

          const isStill = composition.includes('Still') || composition.includes('Thumbnail') || composition.includes('Ad')
          const ext = isStill ? 'png' : 'mp4'
          const outputFile = path.join(workspace.projectDir, `output.${ext}`)

          cmd = 'npx'
          args = isStill
            ? ['remotion', 'still', composition, outputFile, '--props', JSON.stringify(props)]
            : ['remotion', 'render', composition, outputFile, '--props', JSON.stringify(props)]
          workspace.projectDir = remotionRoot
          break
        }

        case 'remotion_carousel': {
          // prompt = JSON string with full carousel props
          // e.g. '{"brand":"freelabel","headline":"5 Ways...","tips":[...],...}'
          // Renders CarouselSlide0..CarouselSlide8 as PNGs
          const remotionRoot = findRemotionPath()
          if (!remotionRoot) {
            reject(new Error('Remotion not installed. Run: curl -fsSL https://heyiris.io/install-code | bash'))
            return
          }

          try {
            await ensureRemotionInstalled(remotionRoot)
          } catch (e) {
            reject(new Error(`Remotion dependency install failed: ${e.message}`))
            return
          }

          // Parse carousel props from prompt (JSON)
          let carouselProps
          try {
            carouselProps = JSON.parse(task.prompt)
          } catch (e) {
            reject(new Error(`Invalid carousel JSON: ${e.message}`))
            return
          }

          // Write a bash script that renders all 9 slides
          const outputDir = path.join(workspace.dir, 'slides')
          fs.mkdirSync(outputDir, { recursive: true })

          const slideCommands = []
          for (let i = 0; i < 9; i++) {
            const slideProps = JSON.stringify({ ...carouselProps, slideIndex: i })
            const outFile = path.join(outputDir, `slide-${i}.png`)
            slideCommands.push(
              `echo "[carousel] Rendering slide ${i}/8..."`,
              `npx remotion still CarouselSlide${i} "${outFile}" --props '${slideProps.replace(/'/g, "'\\''")}'`
            )
          }
          slideCommands.push(`echo "[carousel] All 9 slides rendered to ${outputDir}"`)
          slideCommands.push(`ls -la "${outputDir}"`)

          const scriptContent = `#!/bin/bash\nset -e\ncd "${remotionRoot}"\n${slideCommands.join('\n')}\n`
          const scriptPath = path.join(workspace.dir, 'render-carousel.sh')
          fs.writeFileSync(scriptPath, scriptContent, 'utf-8')
          fs.chmodSync(scriptPath, '755')

          {
            // Bash we generated; a Windows node has no interpreter for it. Refuse by
            // name instead of spawning a shell that is not there.
            const plan = posixScriptPlan(scriptPath, 'remotion_carousel')
            if (plan.unsupported) { reject(new Error(plan.reason)); return }
            cmd = plan.cmd
            args = plan.args
          }
          workspace.projectDir = remotionRoot
          break
        }

        case 'instagram': {
          // prompt format: "{campaign} [key=value ...]"
          // e.g. "inbox account=heyiris.io board=38 wb=1"
          // e.g. "inbox account=heyiris.io board=38 segment=42 limit=30"
          const instaParts = task.prompt.trim().split(/\s+/)
          const instaCampaign = instaParts[0]
          const instaExtraArgs = instaParts.slice(1)

          const instaRoot = this.freelabelPath || findFreelabelPath()
          if (!instaRoot) {
            reject(new Error('This task requires the Freelabel project checkout. Set freelabel_path in ~/.iris/config.json or FREELABEL_PATH env var.'))
            return
          }

          cmd = 'npm'
          args = ['run', `instagram:${instaCampaign}`, '--', ...instaExtraArgs]
          workspace.projectDir = instaRoot
          break
        }

        case 'enrich_batch': {
          // Enrich leads on a board before outreach
          // prompt format: "{board_id} [goal=email] [limit=50]"
          // e.g. "292 goal=email limit=50"
          const enrichParts = task.prompt ? task.prompt.trim().split(/\s+/).filter(Boolean) : []
          const enrichBoardId = enrichParts[0] || task.config?.boardId || '292'
          const enrichExtraArgs = enrichParts.slice(1)

          // Build artisan command args
          const enrichArtisanArgs = [`leads:enrich-board`, enrichBoardId]
          for (const arg of enrichExtraArgs) {
            const [k, v] = arg.split('=')
            if (k && v) enrichArtisanArgs.push(`--${k}=${v}`)
          }
          if (!enrichExtraArgs.some(a => a.startsWith('limit='))) enrichArtisanArgs.push('--limit=50')
          if (!enrichExtraArgs.some(a => a.startsWith('goal='))) enrichArtisanArgs.push('--goal=email')

          // Run via Docker if available, otherwise direct
          const flApiPath = this.flApiPath || process.env.FL_API_PATH
          if (flApiPath) {
            cmd = 'php'
            args = ['artisan', ...enrichArtisanArgs]
            workspace.projectDir = flApiPath
          } else {
            // No fl-api checkout — run enrichment through som-all.js, which calls the
            // API directly. Prefer the monorepo npm script; fall back to the bundled
            // som-all.js so this works on a client machine with no checkout (#133745).
            const enrichRoot = this.freelabelPath || findFreelabelPath()
            const enrichBundledSomDir = path.join(__dirname, '..', 'som')
            const hasBundledSomAll = fs.existsSync(path.join(enrichBundledSomDir, 'som-all.js'))
            const enrichSomArgs = ['only=custom', 'enrich=1', 'enrich_goal=email', 'limit=0']
            if (enrichRoot) {
              cmd = 'npm'
              args = ['run', 'som:all', '--', ...enrichSomArgs]
              workspace.projectDir = enrichRoot
            } else if (hasBundledSomAll) {
              cmd = 'node'
              args = [path.join(enrichBundledSomDir, 'som-all.js'), ...enrichSomArgs]
              workspace.projectDir = enrichBundledSomDir
            } else {
              reject(new Error('Enrichment needs the fl-api checkout, the Freelabel checkout, or a bundled som-all.js. Set FL_API_PATH / freelabel_path, or update the bridge.'))
              return
            }
          }
          break
        }

        case 'venue_outreach': {
          // Venue discovery + enrichment + email outreach pipeline
          // prompt format: "{city} [key=value ...]"
          // e.g. "las-vegas limit=20 discover=1 enrich=1 email=1 dry=1"
          // e.g. "las-vegas,seattle,atlanta discover=1 limit=15"
          const venueParts = task.prompt ? task.prompt.trim().split(/\s+/).filter(Boolean) : []
          const venueCity = venueParts[0] || 'las-vegas'
          const venueExtraArgs = venueParts.slice(1)

          const venueRoot = this.freelabelPath || findFreelabelPath()
          if (!venueRoot) {
            reject(new Error('This task requires the Freelabel project checkout. Set freelabel_path in ~/.iris/config.json or FREELABEL_PATH env var.'))
            return
          }

          cmd = 'npm'
          args = ['run', 'venue:outreach', '--', venueCity, ...venueExtraArgs]
          workspace.projectDir = venueRoot
          break
        }

        case 'venue_search': {
          // Search for venues via IRIS CLI (uses Serper Places or browser fallback)
          // prompt is the search query, e.g. "coffee shops with event space Dallas TX"
          const vsQuery = (task.prompt || '').trim()
          if (!vsQuery) {
            reject(new Error('venue_search: no search query provided'))
            return
          }
          const vsSave = task.config?.save !== false // default: save results
          const vsLimit = task.config?.limit || 10
          const vsType = task.config?.venue_type || 'venue'
          const irisBin = [
            path.join(process.env.HOME || '', '.iris/bin/iris'),
            '/usr/local/bin/iris',
            'iris'
          ].find(p => { try { return p === 'iris' || fs.existsSync(p) } catch { return false } }) || 'iris'
          cmd = irisBin
          args = ['venues', 'search', vsQuery, '--limit', String(vsLimit), '--type', vsType]
          if (vsSave) args.push('--save')
          args.push('--json')
          break
        }

        case 'enrich_scrape': {
          // Browser-based venue enrichment — Googles businesses, scrapes websites for emails
          // prompt format: "{board_id} [limit=20] [dry=1]"
          // e.g. "292 limit=20" or "292 limit=10 dry=1"
          const scrapeParts = task.prompt ? task.prompt.trim().split(/\s+/).filter(Boolean) : []
          const scrapeBoardId = scrapeParts[0] || task.config?.boardId || '292'
          const scrapeLimit = scrapeParts.find(p => p.startsWith('limit='))?.split('=')[1] || '20'
          const scrapeDry = scrapeParts.some(p => p === 'dry=1') ? '1' : '0'

          const scrapeRoot = this.freelabelPath || findFreelabelPath()
          if (!scrapeRoot) {
            reject(new Error('This task requires the Freelabel project checkout. Set freelabel_path in ~/.iris/config.json or FREELABEL_PATH env var.'))
            return
          }

          cmd = 'npx'
          args = ['playwright', 'test', 'tests/e2e/enrich-venues.spec.ts', playwrightHeadedFlag(), '--timeout=1800000'].filter(Boolean)
          task.config = task.config || {}
          task.config.env_vars = {
            ...(task.config.env_vars || {}),
            BOARD_ID: scrapeBoardId,
            LIMIT: scrapeLimit,
            DRY_RUN: scrapeDry,
          }
          workspace.projectDir = scrapeRoot
          break
        }

        case 'venue_enrich': {
          // Enrich venues via Google Places API + create leads with outreach
          // prompt format: "city=Austin limit=10 [board_id=292] [strategy_id=37] [dry_run=1]"
          const venueEnrichArgs = task.prompt ? task.prompt.trim().split(/\s+/).filter(Boolean) : []
          const venueEnrichRoot = this.freelabelPath || findFreelabelPath()
          if (!venueEnrichRoot) {
            reject(new Error('This task requires the Freelabel project checkout. Set freelabel_path in ~/.iris/config.json or FREELABEL_PATH env var.'))
            return
          }

          cmd = 'node'
          args = ['fl-docker-dev/coding-agent-bridge/scripts/venue-enrich-outreach.js', ...venueEnrichArgs]
          workspace.projectDir = venueEnrichRoot
          break
        }

        case 'som_batch': {
          // Run all outreach campaigns via som-all.js (parallel by default)
          // prompt format: "[key=value ...]"
          // e.g. "limit=15" or "all=1 limit=10 dry=1" or "only=courses,creators limit=15 warmup=1"
          // Enrichment is built into som-all.js — auto-runs for email mode
          const batchArgs = task.prompt ? task.prompt.trim().split(/\s+/).filter(Boolean) : []
          const batchRoot = this.freelabelPath || findFreelabelPath()
          const batchBundledSomDir = path.join(__dirname, '..', 'som')
          const batchHasBundledSom = fs.existsSync(path.join(batchBundledSomDir, 'som-all.js'))
          if (!batchRoot && !batchHasBundledSom) {
            reject(new Error('Freelabel project root not found and no bundled SOM specs. Set FREELABEL_PATH env var.'))
            return
          }

          // ── Preflight: check ALL active campaigns for eligible leads (DB-first) ──
          try {
            const batchFilterArg = batchArgs.find(a => a.toLowerCase().startsWith('filter='))
            const batchMode = batchFilterArg ? batchFilterArg.split('=')[1].toLowerCase() : 'new'
            const batchWaitArg = batchArgs.find(a => a.toLowerCase().startsWith('wait_days='))
            const batchWait = batchWaitArg ? parseInt(batchWaitArg.split('=')[1], 10) : 2

            const somDir = batchRoot || batchBundledSomDir
            const { configs: allConfigs, activeAccounts: activeAccountsList, source, error: configError } = await getCampaignConfigs(somDir, { fresh: true, requireDatabase: true })
            if (source === 'unavailable') {
              // #191770: the on-disk cache som-all reads is the PREVIOUS answer; running on it sent
              // a replaced script. Refuse instead.
              reject(new Error(`SOM batch not run: could not confirm the campaign scripts (${configError}). Nothing was sent.`))
              return
            }
            console.log(`[executor] Batch preflight using ${source} (${activeAccountsList.length} active accounts, mode=${batchMode})`)

            // ── Bridge the disconnect (bug #133634) ──────────────────────────
            // The spawned som-all.js reads campaigns synchronously from
            // som-config.js at module load, which only knows about the on-disk
            // cache. So before spawning we materialize the DB configs into the
            // cache file the child will read — otherwise the child sees an empty
            // registry and silently exits "nothing to run" on any fresh machine.
            if (source === 'database' && allConfigs && Object.keys(allConfigs).length) {
              try {
                const cacheFile = path.join(somDir, '.som-campaigns-cache.json')
                fs.writeFileSync(cacheFile, JSON.stringify({ syncedAt: new Date().toISOString(), campaigns: allConfigs }, null, 2))
                console.log(`[executor] Wrote ${Object.keys(allConfigs).length} DB campaigns → ${cacheFile}`)
              } catch (cacheErr) {
                console.log(`[executor] ⚠️  Failed to write SOM cache: ${cacheErr.message}`)
              }
            }

            // Self-heal: pull any missing IG sessions from the user's encrypted
            // cloud store so a fresh node can actually send (not silently skip).
            try {
              await ensureSomSessions(somDir, allConfigs)
            } catch (sessErr) {
              console.log(`[executor] ⚠️  IG session ensure failed: ${sessErr.message}`)
            }
            let anyEligible = false
            const skippedCampaigns = []

            for (const cfg of activeAccountsList) {
              if (cfg.boardId) {
                const strategy = allConfigs[cfg.id]?.strategy || null
                const pf = await somPreflightCheck(cfg.boardId, strategy, { mode: batchMode, waitDays: batchWait })
                console.log(`[executor] Preflight ${cfg.id} (board ${cfg.boardId}): ${pf.eligible} eligible — ${pf.reason}`)
                if (!pf.skip) anyEligible = true
                else skippedCampaigns.push(`${cfg.id} (${pf.reason})`)
              }
            }

            if (!anyEligible && activeAccountsList.length > 0) {
              console.log(`[executor] ⏭️  ALL campaigns exhausted — skipping som_batch entirely`)
              try {
                const webhookUrl = process.env.DISCORD_LMKBOT_WEBHOOK
                if (webhookUrl) {
                  await fetch(webhookUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      embeds: [{
                        title: '⏭️ SOM Batch — All Campaigns Exhausted (Skipped)',
                        description: skippedCampaigns.map(c => `• ${c}`).join('\n') + `\n\n💡 *Config source: ${source}*`,
                        color: 0xFFA500,
                      }],
                    }),
                  })
                }
              } catch { /* non-blocking */ }
              resolve({ skipped: true, reason: 'all_campaigns_exhausted', campaigns: skippedCampaigns })
              return
            }
          } catch (err) {
            console.log(`[executor] ⚠️  Batch preflight failed: ${err.message} — running anyway`)
          }

          if (batchRoot) {
            cmd = 'npm'
            args = ['run', 'som:all', '--', ...batchArgs]
          } else {
            // Use bundled som-all.js from daemon package
            cmd = 'node'
            args = [path.join(batchBundledSomDir, 'som-all.js'), ...batchArgs]
          }
          workspace.projectDir = batchRoot || batchBundledSomDir
          break
        }

        case 'som_swarm': {
          // Parallel SOM — one tmux pane per campaign, director in pane 0
          // Each campaign uses a different IG account, so they CAN run in parallel
          // Director monitors for errors, blocked accounts, and coordinates reply handling
          if (!this.tmux.available) {
            reject(new Error('som_swarm requires tmux — falling back to som_batch'))
            return
          }

          const swarmRoot = this.freelabelPath || findFreelabelPath()
          const swarmBundledSomDir = path.join(__dirname, '..', 'som')
          if (!swarmRoot && !fs.existsSync(path.join(swarmBundledSomDir, 'som.js'))) {
            reject(new Error('Freelabel root or bundled SOM not found'))
            return
          }

          const somDir = swarmRoot ? path.join(swarmRoot, 'tests', 'e2e') : swarmBundledSomDir
          const somScript = path.join(somDir, 'som.js')

          // Parse args from prompt
          const swarmArgs = task.prompt ? task.prompt.trim().split(/\s+/).filter(Boolean) : []
          const limitArg = swarmArgs.find(a => a.startsWith('limit=')) || 'limit=15'
          const dryArg = swarmArgs.find(a => a.startsWith('dry=')) || ''
          const passThrough = [limitArg, dryArg].filter(Boolean)

          // Get active campaigns
          const { activeAccounts } = await getCampaignConfigs(swarmRoot || swarmBundledSomDir)
          const activeCampaigns = activeAccounts.filter(c => c.active !== false)

          if (activeCampaigns.length === 0) {
            resolve({ skipped: true, reason: 'no_active_campaigns' })
            return
          }

          console.log(`[executor] SOM Swarm: ${activeCampaigns.length} active campaigns → parallel panes`)

          // Build worker roles — one pane per campaign
          const workerRoles = activeCampaigns.map(campaign => ({
            name: campaign.id || campaign.label || 'campaign',
            cmd: 'node',
            args: [somScript, campaign.id, ...passThrough],
            env: {},
            cwd: somDir
          }))

          // Director pane
          const directorScript = path.join(__dirname, 'swarm-director.js')
          const paneSpec = workerRoles.map((r, i) => `${i + 1}:${r.name}`).join(',')
          const model = task.config?.model || 'iris/gpt-4.1-nano'

          const directorRole = {
            name: 'director',
            cmd: 'node',
            args: [
              directorScript,
              '--session', `iris-swarm-${task.id.substring(0, 8).replace(/[^a-zA-Z0-9]/g, '')}`,
              '--goal', `Monitor ${activeCampaigns.length} SOM outreach campaigns running in parallel. Each campaign uses a different IG account so they can run simultaneously. Watch for: (1) login failures or blocked accounts — if a worker shows "blocked" or "login failed", SEND it C-c to stop, (2) rate limiting — if you see "429" or "rate limit", SEND a WAIT to that pane, (3) completion — when all workers show "complete" or "done" or have exited, respond DONE with a summary of total DMs sent across all campaigns. Do NOT interfere with workers that are running normally. Only act on errors.`,
              '--panes', paneSpec,
              '--model', model,
              '--max-rounds', '30',
              '--timeout', String(task.timeout_seconds || 3600)
            ],
            env: {},
            cwd: somDir
          }

          const allRoles = [directorRole, ...workerRoles]
          const swarm = this.tmux.createSwarm(task.id, allRoles)

          this.runningTasks.set(task.id, {
            sessionName: swarm.sessionName,
            tmux: true,
            _startedAt: Date.now(),
            _taskTitle: `SOM Swarm: ${activeCampaigns.map(c => c.id || c.label).join(', ')}`,
            _taskType: task.type
          })

          // Wait for director (pane 0) to finish
          const directorPane = swarm.panes[0]
          this.tmux.waitForCompletion(directorPane.channel, directorPane.exitFile, (task.timeout_seconds || 3600) * 1000 + 10000)
            .then(exitCode => {
              const entry = this.runningTasks.get(task.id)
              if (entry) entry._exitCode = exitCode
              const summaryFile = path.join(os.homedir(), '.iris', 'tmux-logs', `${swarm.sessionName}-summary.txt`)
              let summary = ''
              try { summary = fs.readFileSync(summaryFile, 'utf-8') } catch {}
              outputLines.push(...summary.split('\n'))
              resolve({ exitCode })
            })
            .catch(err => {
              const entry = this.runningTasks.get(task.id)
              if (entry) entry._exitCode = 1
              resolve({ exitCode: 1 })
            })

          return // swarm handled
        }

        case 'clip_cutter': {
          // Class A (portable / API-based) — NO local Laravel or Docker required (#117824).
          // The prod fl-api worker has ffmpeg + the assets container, so we POST to
          // /api/v1/clips/cut-scheduled with the user's token and let the server cut the
          // clip. Same model as leadgen/comms_sync — runs on any client machine.
          // prompt format: "[key=value ...]" e.g. "brand=discover dry=1 threshold=80 url=..."
          const clipParams = task.prompt ? task.prompt.trim().split(/\s+/).filter(Boolean) : []
          const clipGet = (k) => clipParams.find(p => p.startsWith(k + '='))?.split('=').slice(1).join('=')
          const clipBrand = clipGet('brand') || 'discover'
          const clipDry = clipGet('dry') === '1'
          const clipThreshold = clipGet('threshold') || '70'
          const clipUrl = clipGet('url') || ''

          // Resolve token: env → ~/.iris/sdk/.env (FL_API_TOKEN|IRIS_API_KEY) → config.json node_api_key
          let clipToken = process.env.FL_API_TOKEN || process.env.HEYIRIS_TOKEN
          if (!clipToken) {
            try {
              const sdkEnv = path.join(os.homedir(), '.iris', 'sdk', '.env')
              if (fs.existsSync(sdkEnv)) {
                const raw = fs.readFileSync(sdkEnv, 'utf-8')
                const m = raw.match(/^FL_API_TOKEN=(.+)$/m) || raw.match(/^IRIS_API_KEY=(.+)$/m)
                if (m) clipToken = m[1].trim()
              }
            } catch { /* ignore */ }
          }
          if (!clipToken) {
            try {
              const configPath = path.join(os.homedir(), '.iris', 'config.json')
              if (fs.existsSync(configPath)) clipToken = JSON.parse(fs.readFileSync(configPath, 'utf-8')).node_api_key || null
            } catch { /* ignore */ }
          }
          if (!clipToken) {
            reject(new Error('clip_cutter: no API token found. Set FL_API_TOKEN env var, IRIS_API_KEY in ~/.iris/sdk/.env, or run iris auth login'))
            return
          }

          const clipApiBase = process.env.FL_API_URL || 'https://raichu.heyiris.io'
          const clipBody = { brand: clipBrand, threshold: Number(clipThreshold), dry_run: clipDry }
          if (clipUrl) clipBody.url = clipUrl

          const clipScript = `
const TOKEN = ${JSON.stringify(clipToken)};
const API = ${JSON.stringify(clipApiBase)};
const BODY = ${JSON.stringify(clipBody)};

(async () => {
  // Fail fast: the endpoint should enqueue + return a job_id in ~1-2s. Without a timeout a slow/
  // hung response left the daemon task "running" for minutes until reconciliation marked it
  // "orphaned — daemon restarted or process died" (#853). 90s tolerates a still-synchronous
  // endpoint while never hanging into an orphan; a timeout exits non-zero (clean failure).
  let res;
  try {
    res = await fetch(API + '/api/v1/clips/cut-scheduled', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(BODY),
      signal: AbortSignal.timeout(90000)
    });
  } catch (err) {
    console.error('[clip_cutter] request failed/timed out (90s): ' + err.message);
    process.exit(1);
  }
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) { console.error('[clip_cutter] HTTP ' + res.status + ': ' + text.slice(0, 300)); process.exit(1); }
  if (json.job_id) console.log('[clip_cutter] dispatched clip job #' + json.job_id + (json.video_title ? ' — ' + json.video_title : '') + (json.virality_score ? ' (' + json.virality_score + '%)' : ''));
  else if (json.message) console.log('[clip_cutter] ' + json.message);
  console.log(JSON.stringify(json, null, 2));
})().catch(err => { console.error('[clip_cutter] ERROR: ' + err.message); process.exit(1); });
`
          // download=hive: this node downloads the video section (YouTube blocks the server's
          // IPs, #191214) and hands it to fl-api via a pre-signed R2 upload. See clip-hive-download.js.
          const hiveScript = `
require(${JSON.stringify(path.join(__dirname, 'clip-hive-download.js'))})
  .run({ api: ${JSON.stringify(clipApiBase)}, token: ${JSON.stringify(clipToken)}, body: ${JSON.stringify(clipBody)} })
  .then(r => console.log(JSON.stringify(r, null, 2)))
  .catch(err => { console.error('[clip_cutter] ERROR: ' + err.message); process.exit(1); });
`
          const clipScriptPath = path.join(workspace.dir, 'clip-cutter-task.js')
          fs.writeFileSync(clipScriptPath, clipGet('download') === 'hive' ? hiveScript : clipScript, 'utf-8')
          cmd = 'node'
          args = [clipScriptPath]
          break
        }

        case 'inbox_scan': {
          // Scan IG inbox for replies across all active SOM accounts
          // prompt format: "all [since=4h] [wb=1] [dry=1]" or "{account} [since=24h] [wb=1]"
          // Normalize: iris-api dispatches with prompt="execute" which isn't a valid target
          if (!task.prompt || task.prompt.trim() === 'execute') {
            task.prompt = 'all'
          }
          const scanParts = parseKeyValuePrompt(task.prompt.trim())
          const scanTarget = scanParts[0] || 'all'
          const scanArgs = scanParts.slice(1)

          const scanRoot = this.freelabelPath || findFreelabelPath()
          // Bundled inbox spec (shipped with daemon package) — used when the full
          // monorepo checkout isn't present on this machine (#134871/#133746).
          const scanBundledSomDir = path.join(__dirname, '..', 'som')
          const hasBundledInboxSpec = fs.existsSync(path.join(scanBundledSomDir, 'inbox-followup.spec.ts'))
          if (!scanRoot && !hasBundledInboxSpec) {
            reject(new Error('Inbox scan needs the Freelabel checkout or a bundled inbox spec. Set freelabel_path in ~/.iris/config.json / FREELABEL_PATH, or update the bridge.'))
            return
          }

          // Use DB-first config — same source of truth as SOM outreach
          let scanAccounts
          try {
            const { activeAccounts: allActive, source } = await getCampaignConfigs(scanRoot || scanBundledSomDir)
            console.log(`[executor] Inbox scan config from ${source}`)
            scanAccounts = scanTarget === 'all'
              ? allActive
              : allActive.filter(a => a.igAccount === scanTarget || a.id === scanTarget)
          } catch {
            // Fallback: scan heyiris.io only
            scanAccounts = [{ id: 'courses', igAccount: 'heyiris.io', boardId: '38' }]
          }

          if (scanAccounts.length === 0) {
            reject(new Error(`No matching accounts for inbox scan target: "${scanTarget}"`))
            return
          }

          const since = scanArgs.find(a => a.startsWith('since='))?.split('=')[1] || '4h'
          const wb = scanArgs.some(a => a === 'wb=1' || a === 'wb=true') ? '1' : '0'
          const dry = scanArgs.some(a => a === 'dry=1' || a === 'dry=true') ? '1' : '0'
          // send=1 enables the scripted auto-reply sender (advance the strategy by
          // one step on each reply). OFF by default — the spec still previews the
          // next-step text for auditing, it just doesn't send unless send=1.
          const send = scanArgs.some(a => a === 'send=1' || a === 'send=true') ? '1' : '0'

          console.log(`[executor] Inbox scan: ${scanAccounts.length} accounts (since=${since}, wb=${wb}, send=${send})`)
          for (const a of scanAccounts) {
            console.log(`[executor]   → @${a.igAccount} (board ${a.boardId})`)
          }

          // Resolve spec path + working dir: prefer the monorepo, fall back to the
          // bundled som/ copy so inbox scan runs on a client machine with no checkout.
          const inboxSpecPath = scanRoot ? 'tests/e2e/inbox-followup.spec.ts' : 'inbox-followup.spec.ts'
          const inboxProjectDir = scanRoot || scanBundledSomDir

          // Run sequentially — one browser per account
          const runnerScript = scanAccounts.map(a =>
            `BOARD_ID=${a.boardId} IG_ACCOUNT=${a.igAccount} SINCE=${since} WRITE_BACK=${wb} DRY_RUN=${dry} SEND_REPLIES=${send} LIMIT=100 ${headedDisplayPrefix()}npx playwright test ${inboxSpecPath} --headed --timeout=${INBOX_SCAN_ACCOUNT_TIMEOUT_MS}`
          ).join(' && ')
          cmd = 'bash'
          args = ['-c', runnerScript]
          workspace.projectDir = inboxProjectDir
          break
        }

        case 'discover': {
          // prompt format: "{subcommand} [key=value ...]"
          // e.g. "import-yt-feed limit=50 dry=0"
          const discoverParts = task.prompt.trim().split(/\s+/)
          let discoverSubcommand = discoverParts[0] // import-yt-feed
          const discoverExtraArgs = discoverParts.slice(1)

          // Defensive: some dispatch paths leak the campaign-arg form `campaign=<x>`
          // as the first token (iris-api NodeTaskController normalizes these, but an
          // older client or a direct dispatch may not). Strip the prefix so we never
          // build the bogus `npm run discover:campaign=<x>` (Missing script → no-op).
          if (discoverSubcommand.startsWith('campaign=')) {
            discoverSubcommand = discoverSubcommand.slice('campaign='.length)
          }

          // Try monorepo first, fall back to bridge (portable)
          let discoverRoot = this.freelabelPath || findFreelabelPath()
          if (!discoverRoot) {
            const bridgeDir = path.join(os.homedir(), '.iris', 'bridge')
            if (fs.existsSync(path.join(bridgeDir, 'som', 'yt-feed.js'))) {
              discoverRoot = bridgeDir
              console.log(`[executor] Using bridge discover scripts (no monorepo found)`)
            } else {
              reject(new Error('No discover scripts found. Run iris update to sync bridge files.'))
              return
            }
          }

          // Auto-inject local browser session for YouTube tasks
          if (discoverSubcommand.includes('yt') || discoverSubcommand.includes('youtube')) {
            const localSession = path.join(os.homedir(), '.iris', 'sessions', 'youtube.json')
            if (!task.config?.env_vars?.BROWSER_SESSION_FILE && fs.existsSync(localSession)) {
              task.config = task.config || {}
              task.config.env_vars = task.config.env_vars || {}
              task.config.env_vars.BROWSER_SESSION_FILE = localSession
              console.log(`[executor] Using local YouTube session: ${localSession}`)
            }
          }

          // Fail loudly if the resolved npm script doesn't exist. Otherwise npm
          // exits instantly with "Missing script" and the browser-task path
          // launders that into a green "completed" — a silent no-op that looks
          // like success (the exact failure mode behind the YT-feed campaign bug).
          const scriptName = `discover:${discoverSubcommand}`
          try {
            const pkg = JSON.parse(fs.readFileSync(path.join(discoverRoot, 'package.json'), 'utf8'))
            if (!pkg.scripts || !pkg.scripts[scriptName]) {
              const available = Object.keys(pkg.scripts || {}).filter(s => s.startsWith('discover:'))
              reject(new Error(`Unknown discover script "${scriptName}" (from prompt "${task.prompt}"). Available: ${available.join(', ') || '(none)'}. The campaign likely dispatched a template id instead of a subcommand.`))
              return
            }
          } catch (e) {
            reject(new Error(`Could not validate discover script "${scriptName}": ${e.message}`))
            return
          }

          cmd = 'npm'
          args = ['run', scriptName, '--', ...discoverExtraArgs]
          workspace.projectDir = discoverRoot
          break
        }

        case 'discover-publish': {
          // prompt format: "brand=beatbox url=https://... start=0:10 duration=90 platforms=instagram"
          // Parse key=value pairs from prompt
          const dpParams = {}
          const dpParts = task.prompt.trim().split(/\s+/)
          for (const part of dpParts) {
            const eqIdx = part.indexOf('=')
            if (eqIdx > 0) {
              dpParams[part.substring(0, eqIdx)] = part.substring(eqIdx + 1)
            }
          }

          const dpUrl = dpParams.url
          if (!dpUrl) {
            reject(new Error('discover-publish task requires url= in prompt'))
            return
          }

          const dpBrand = dpParams.brand || 'discover'
          const dpStart = dpParams.start || '0:10'
          const dpDuration = dpParams.duration || '90'
          const dpPlatforms = (dpParams.platforms || 'instagram,tiktok,x').split(',')

          // Call iris-api execute-direct endpoint directly via curl
          // This bypasses the SDK CLI and its .env config issues
          const irisApiUrl = process.env.IRIS_LOCAL_URL || 'https://local.iris.freelabel.net'
          const userId = task.user_id || 193

          let integration, action, params
          if (dpBrand === 'beatbox') {
            integration = 'beatbox-showcase'
            action = 'beatbox_publish'
            params = {
              youtube_url: dpUrl,
              start: dpStart,
              duration: dpDuration + 's',
              platforms: dpPlatforms
            }
          } else {
            integration = 'copycat-ai'
            action = 'trigger_video_clipper'
            params = {
              youtube_url: dpUrl,
              brand: dpBrand,
              start: dpStart,
              duration: dpDuration + 's',
              publish_to_social: true,
              social_platforms: dpPlatforms
            }
          }

          const payload = JSON.stringify({ integration, action, params })

          // Write a polling script that submits the job then polls iris-api for status
          // iris-api proxies to Raichu (fl-api) with proper auth — no token needed here
          const pollScript = `#!/bin/bash
# No set -e — grep returns 1 on no match which would kill the polling loop

echo "Submitting ${dpBrand} video clip job..."
echo "  URL: ${dpUrl}"
echo "  Start: ${dpStart} | Duration: ${dpDuration}s"
echo "  Platforms: ${dpPlatforms.join(', ')}"
echo ""

RESPONSE=$(curl -s -X POST "${irisApiUrl}/api/v1/users/${userId}/integrations/execute-direct" \\
  -H "Content-Type: application/json" \\
  -d '${payload.replace(/'/g, "'\\''")}' \\
  --insecure)

echo "API Response: $RESPONSE"

# Extract job_id from response
JOB_ID=$(echo "$RESPONSE" | grep -o '"job_id":[0-9]*' | head -1 | grep -o '[0-9]*')

if [ -z "$JOB_ID" ]; then
  echo "ERROR: No job_id in response — cannot poll status"
  exit 1
fi

echo ""
echo "Job #$JOB_ID queued — polling status every 5s..."
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

IRIS_URL="${irisApiUrl}"
MAX_POLLS=60   # 5 minutes per attempt
STALE_THRESHOLD=24  # 2 minutes of pending = stale (24 * 5s)
MAX_RETRIES=2  # Retry the whole job submission once

ATTEMPT=0

while [ $ATTEMPT -lt $MAX_RETRIES ]; do
  ATTEMPT=$((ATTEMPT + 1))

  # On retry, resubmit the job
  if [ $ATTEMPT -gt 1 ]; then
    echo ""
    echo "━━━ Retry $ATTEMPT/$MAX_RETRIES — resubmitting job..."
    RESPONSE=$(curl -s -X POST "$IRIS_URL/api/v1/users/${userId}/integrations/execute-direct" \\
      -H "Content-Type: application/json" \\
      -d '${payload.replace(/'/g, "'\\''")}' \\
      --insecure)
    JOB_ID=$(echo "$RESPONSE" | grep -o '"job_id":[0-9]*' | head -1 | grep -o '[0-9]*') || true
    if [ -z "$JOB_ID" ]; then
      echo "ERROR: Retry failed — no job_id in response"
      echo "$RESPONSE"
      exit 1
    fi
    echo "New job #$JOB_ID queued"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  fi

  POLL=0
  PENDING_COUNT=0
  LAST_STATUS=""
  LAST_MSG=""
  JOB_DONE=0

  while [ $POLL -lt $MAX_POLLS ]; do
    sleep 5
    POLL=$((POLL + 1))

    STATUS_RESPONSE=$(curl -s "$IRIS_URL/api/v1/labs/jobs/$JOB_ID/status" --insecure 2>/dev/null || echo '{"status":"unknown"}')
    STATUS=$(echo "$STATUS_RESPONSE" | grep -o '"status":"[^"]*"' | head -1 | sed 's/"status":"//;s/"//') || true
    PROGRESS=$(echo "$STATUS_RESPONSE" | grep -o '"progress":[0-9]*' | head -1 | grep -o '[0-9]*') || true
    STEP=$(echo "$STATUS_RESPONSE" | grep -o '"current_step":"[^"]*"' | head -1 | sed 's/"current_step":"//;s/"//') || true
    STARTED=$(echo "$STATUS_RESPONSE" | grep -o '"started_at":"[^"]*"' | head -1 | sed 's/"started_at":"//;s/"//') || true
    MSG=$(echo "$STATUS_RESPONSE" | grep -o '"message":"[^"]*"' | head -1 | sed 's/"message":"//;s/"//') || true
    LOG=$(echo "$STATUS_RESPONSE" | grep -o '"log":"[^"]*"' | head -1 | sed 's/"log":"//;s/"//') || true
    DETAIL="$MSG"
    [ -n "$LOG" ] && DETAIL="$LOG"

    ELAPSED=$((POLL * 5))
    TS=$(date '+%I:%M:%S %p')

    # Detect stale pending — job never started, worker probably OOM-killed
    if [ "$STATUS" = "pending" ] && [ -z "$STARTED" ]; then
      PENDING_COUNT=$((PENDING_COUNT + 1))
      if [ $PENDING_COUNT -ge $STALE_THRESHOLD ]; then
        echo "[$TS] Job #$JOB_ID stuck at pending for $((PENDING_COUNT * 5))s (never started) — worker likely dead"
        break  # Break inner loop to trigger retry
      fi
      if [ $((PENDING_COUNT % 6)) -eq 0 ]; then
        echo "[$TS] Still pending... (\${ELAPSED}s)"
      fi
      continue
    fi

    # Job has started or changed status — reset pending counter
    PENDING_COUNT=0

    # Collapse repeated same-status polls
    if [ "$STATUS" = "$LAST_STATUS" ] && [ "$STATUS" = "processing" ]; then
      if [ $((POLL % 6)) -eq 0 ]; then
        if [ -n "$PROGRESS" ]; then
          echo "[$TS] processing... \${PROGRESS}% (\${ELAPSED}s)"
        else
          echo "[$TS] processing... (\${ELAPSED}s)"
        fi
      fi
      continue
    fi

    # Status changed — always print
    if [ -n "$PROGRESS" ] && [ -n "$STEP" ]; then
      echo "[$TS] (\${ELAPSED}s) $STATUS | \${PROGRESS}% | $STEP"
    elif [ -n "$DETAIL" ] && [ "$DETAIL" != "$LAST_MSG" ]; then
      echo "[$TS] (\${ELAPSED}s) $STATUS — $DETAIL"
      LAST_MSG="$DETAIL"
    elif [ -n "$STATUS" ] && [ "$STATUS" != "unknown" ]; then
      echo "[$TS] (\${ELAPSED}s) $STATUS"
    else
      TRUNCATED=$(echo "$STATUS_RESPONSE" | head -c 200)
      echo "[$TS] (\${ELAPSED}s) No status parsed — raw: $TRUNCATED"
    fi

    LAST_STATUS="$STATUS"

    case "$STATUS" in
      completed|done|finished|success)
        echo ""
        echo "Job #$JOB_ID COMPLETED"
        echo "$STATUS_RESPONSE"
        exit 0
        ;;
      failed|error)
        echo ""
        echo "Job #$JOB_ID FAILED"
        echo "$STATUS_RESPONSE"
        # Break to retry instead of exit
        JOB_DONE=1
        break
        ;;
    esac
  done

  # If job completed (success handled above via exit 0)
  if [ $JOB_DONE -eq 1 ] && [ $ATTEMPT -ge $MAX_RETRIES ]; then
    echo "Job failed after $ATTEMPT attempts"
    exit 1
  fi

  # If we broke out due to stale or timeout, retry
  if [ $ATTEMPT -lt $MAX_RETRIES ]; then
    echo "Retrying in 5s..."
    sleep 5
  fi
done

echo "All $MAX_RETRIES attempts exhausted — giving up"
exit 1
`
          const scriptPath = path.join(workspace.dir, 'discover-publish-poll.sh')
          fs.writeFileSync(scriptPath, pollScript)
          fs.chmodSync(scriptPath, '755')

          {
            // Bash we generated; a Windows node has no interpreter for it. Refuse by
            // name instead of spawning a shell that is not there.
            const plan = posixScriptPlan(scriptPath, 'discover')
            if (plan.unsupported) { reject(new Error(plan.reason)); return }
            cmd = plan.cmd
            args = plan.args
          }
          break
        }

        case 'scaffold_workspace': {
          // Clone a repo into /data/workspace/{name}, auto-detect deps, install
          const config = task.config || {}
          const wsName = config.workspace_name || `ws-${task.id.substring(0, 8)}`
          const repoUrl = config.repo_url
          const setupCmd = config.setup_command || ''
          const wsDir = path.join('/data/workspace', wsName)

          const lines = ['#!/bin/bash', 'set -e']

          if (repoUrl) {
            lines.push(`echo "Cloning ${repoUrl} → ${wsDir}"`)
            lines.push(`git clone --depth 1 "${repoUrl}" "${wsDir}"`)
          } else {
            lines.push(`mkdir -p "${wsDir}"`)
          }

          lines.push(`cd "${wsDir}"`)

          // Auto-detect and install dependencies
          lines.push('if [ -f package.json ]; then echo "Installing npm deps..."; npm install; fi')
          lines.push('if [ -f composer.json ]; then echo "Installing composer deps..."; composer install --no-interaction; fi')
          lines.push('if [ -f requirements.txt ]; then echo "Installing pip deps..."; pip3 install -r requirements.txt; fi')

          if (setupCmd) {
            lines.push(`echo "Running setup command..."`)
            lines.push(setupCmd)
          }

          lines.push('echo "Workspace scaffolded successfully"')

          {
            // echo/cd/npm only — simple enough to translate faithfully, unlike the
            // pm2 and curl-retry scripts elsewhere in this switch. On Windows this
            // becomes a .ps1 with $ErrorActionPreference AND an explicit
            // $LASTEXITCODE check after every line, because the Stop preference
            // does not catch a native exe returning non-zero.
            const gen = generatedScriptFor(workspace.dir, 'scaffold', lines)
            fs.writeFileSync(gen.scriptPath, gen.content, 'utf-8')
            if (gen.mode) fs.chmodSync(gen.scriptPath, gen.mode)
            cmd = gen.cmd
            args = gen.args
            spawnOptions = gen.spawnOptions
          }
          break
        }

        case 'run_persistent': {
          // Start a persistent PM2 process in an existing workspace
          const pConfig = task.config || {}
          const pWsName = pConfig.workspace_name
          const pCommand = pConfig.command || task.prompt
          const pName = sanitizeProcessName(pConfig.process_name || pWsName || `proc-${task.id.substring(0, 8)}`)
          const pWsDir = pWsName ? path.join('/data/workspace', pWsName) : workspace.dir

          if (pWsName && !fs.existsSync(pWsDir)) {
            reject(new Error(`Workspace "${pWsName}" not found at ${pWsDir}. Run scaffold_workspace first.`))
            return
          }

          // PM2 start → save → list (task completes immediately, process lives on)
          const pm2Script = [
            '#!/bin/bash',
            'set -e',
            `cd "${pWsDir}"`,
            `pm2 start "${pCommand}" --name "${pName}" --cwd "${pWsDir}"`,
            'pm2 save',
            'echo "PM2 process started:"',
            'pm2 jlist'
          ].join('\n')

          const pm2ScriptPath = path.join(workspace.dir, 'pm2-start.sh')
          fs.writeFileSync(pm2ScriptPath, pm2Script, 'utf-8')
          fs.chmodSync(pm2ScriptPath, '755')

          {
            // Bash we generated; a Windows node has no interpreter for it. Refuse by
            // name instead of spawning a shell that is not there.
            const plan = posixScriptPlan(pm2ScriptPath, 'run_persistent')
            if (plan.unsupported) { reject(new Error(plan.reason)); return }
            cmd = plan.cmd
            args = plan.args
          }
          break
        }

        case 'session_message': {
          // Route a message into an existing CLI session via the bridge
          const sessionConfig = task.config || {}
          const sessionId = sessionConfig.session_id
          const sessionProvider = sessionConfig.provider || 'claude_code'

          // "Allow access to this computer" is OFF (epic #192964): this machine takes no inbound
          // control — not a message, not an answer — even one queued before the switch flipped.
          if (!require('./remote-access').remoteAccessAllowed()) {
            reject(new Error(require('./remote-access').REFUSAL))
            return
          }
          if (!sessionId) {
            reject(new Error('session_message task requires config.session_id'))
            return
          }
          // It is interpolated into a shell command line below. Session ids from every provider are
          // [A-Za-z0-9_-]; anything else is refused rather than quoted and hoped for.
          if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(sessionId))) {
            reject(new Error('session_message: config.session_id has characters a session id never has'))
            return
          }

          const bridgePort = parseInt(process.env.A2A_PORT || process.env.BRIDGE_PORT || '3200', 10)
          const providerSlug = sessionProvider === 'claude_code' ? 'claude-code' : sessionProvider

          // Build a script that uses curl to send the message to the local bridge.
          //
          // THE BRIDGE REQUIRES AUTH. Without X-Bridge-Key every one of these returned
          // 401 "missing or invalid X-Bridge-Key header" — and `curl -s` alone exits 0 on an
          // HTTP error, so the task was marked COMPLETED while nothing was delivered. The CLI
          // then printed "✓ sent" with a task id. Three green signals over a message that
          // reached nobody (#184783).
          //
          // -f makes an HTTP >=400 a non-zero exit so the task FAILS, and --show-error prints
          // why. A task that cannot report failure is not a task, it is a wish.
          const bridgeTokenPath = path.join(os.homedir(), '.iris', 'bridge-token')
          const bridgeToken = fs.existsSync(bridgeTokenPath)
            ? fs.readFileSync(bridgeTokenPath, 'utf8').trim()
            : ''
          if (!bridgeToken) {
            reject(new Error(`session_message needs the bridge token at ${bridgeTokenPath} — without it the bridge returns 401 and the message is silently dropped`))
            return
          }

          // PROVENANCE (#182785). An injected message is otherwise indistinguishable from one the
          // operator typed — same role, same styling, no marker. Someone reading their own
          // transcript cannot tell which lines came from another machine, and an agent acting on
          // the message cannot tell either. Carry a sender label so the bridge can mark it.
          // `config.from` is set by the sender; fall back to the originating node id, and finally
          // to a generic label rather than dropping the marker entirely — an unlabelled injection
          // is the thing we are fixing.
          // NO fallback to node_id. A sender label is only worth printing if it names something
          // a person recognises; the fallback put a raw node UUID into somebody's terminal —
          //   [via iris · 01a09d2c-2076-72e5-9292-7f69c00e8407] [room · ops] deploy is green
          // — unreadable, and a SECOND marker on a line the sender had already labelled. An
          // absent `from` now means "this text is already labelled, pass it through".
          const senderLabel = String(sessionConfig.from || sessionConfig.sender || '').slice(0, 64)

          // An ANSWER to the question the session is waiting on goes to /answer, which reaches the
          // prompt itself (hook or tmux keystroke) and refuses — failing this task — when it cannot.
          // A message goes to /message as before. (#188549 S4)
          const isAnswer = sessionConfig.answers && typeof sessionConfig.answers === 'object'
          // Claude Code (hook / tmux keystroke) and opencode / IRIS Desktop (the engine's own
          // permission and question replies, #190649) can be answered; anything else cannot.
          if (isAnswer && !['claude-code', 'opencode', 'acp'].includes(providerSlug)) {
            reject(new Error(`answering a waiting question is only supported for Claude Code, opencode and kept ACP sessions, not ${sessionProvider}`))
            return
          }
          const msgBody = (isAnswer
            ? JSON.stringify({ answers: sessionConfig.answers })
            : JSON.stringify({
              message: task.prompt,
              from: senderLabel,
              // Who sent it, from where, on which model, on whose usage — beside the visible prefix (#190650)
              provenance: require('../lib/message-provenance').provenanceOf(task, sessionConfig),
              // `submit` makes the session take a turn on the message (#190671 — `iris hive ask`).
              // Strictly true: anything else stays a notification, which spends nobody's tokens.
              submit: sessionConfig.submit === true
            })).replace(/'/g, "'\\''")
          const route = isAnswer ? 'answer' : 'message'
          // --fail-with-body for answers: a refusal (409 "not on screen", "not in tmux") must still
          // fail the task AND carry its reason back. Plain -f drops the body, and the person would
          // see "error 409" with no idea what to do.
          const failFlag = isAnswer ? '--fail-with-body' : '-f'
          const curlCmd = `curl -sS ${failFlag} -X POST "http://localhost:${bridgePort}/api/sessions/${providerSlug}/${sessionId}/${route}" -H "Content-Type: application/json" -H "X-Bridge-Key: ${bridgeToken}" -d '${msgBody}'`

          {
            const plan = shellFor(curlCmd)
            cmd = plan.cmd
            args = plan.args
            spawnOptions = plan.spawnOptions
          }
          break
        }

        case 'session_abort': {
          // A shared room's Stop (#194307): interrupt a running session through its own harness
          // (Esc in the Claude Code pane, the opencode engine's abort, the ACP holder's cancel).
          // The platform decided the caller may stop this room; this machine still decides whether
          // it takes inbound control at all — the same switch session_message obeys.
          const abortConfig = task.config || {}
          if (!require('./remote-access').remoteAccessAllowed()) {
            reject(new Error(require('./remote-access').REFUSAL))
            return
          }
          const abortSid = String(abortConfig.session_id || '')
          if (!/^[A-Za-z0-9_-]{1,128}$/.test(abortSid)) {
            reject(new Error('session_abort: config.session_id is missing or has characters a session id never has'))
            return
          }
          const abortProvider = String(abortConfig.provider || 'claude-code').replace(/^claude_code$/, 'claude-code')
          if (!/^[a-z0-9-]{1,32}$/.test(abortProvider)) {
            reject(new Error('session_abort: config.provider is not a harness name'))
            return
          }
          const abortPort = parseInt(process.env.A2A_PORT || process.env.BRIDGE_PORT || '3200', 10)
          const abortTokenPath = path.join(os.homedir(), '.iris', 'bridge-token')
          const abortToken = fs.existsSync(abortTokenPath) ? fs.readFileSync(abortTokenPath, 'utf8').trim() : ''
          if (!abortToken) {
            reject(new Error(`session_abort needs the bridge token at ${abortTokenPath} — without it the bridge returns 401 and nothing is stopped`))
            return
          }
          // --fail-with-body: a 404 ("not running here") or 409 ("not in tmux") fails the task AND
          // carries the reason back to the person who pressed Stop.
          const abortCmd = `curl -sS --fail-with-body -X POST "http://localhost:${abortPort}/api/sessions/${abortProvider}/${abortSid}/abort" -H "Content-Type: application/json" -H "X-Bridge-Key: ${abortToken}" -d '{}'`
          {
            const plan = shellFor(abortCmd)
            cmd = plan.cmd
            args = plan.args
            spawnOptions = plan.spawnOptions
          }
          break
        }

        case 'social_feed_sync': {
          // Sync Instagram feed data from residential IP → fl-api cache
          // prompt: "moore-life" or "moore-life,other-profile" or "--auto" or empty (defaults to --auto)
          const syncScript = path.join(path.resolve(__dirname, '..'), 'scripts', 'social-feed-sync.js')
          if (!fs.existsSync(syncScript)) {
            reject(new Error(`social-feed-sync.js not found at ${syncScript}`))
            return
          }
          cmd = 'node'
          const promptParts = (task.prompt || '').trim().split(/\s+/).filter(Boolean)
          args = [syncScript, ...(promptParts.length > 0 ? promptParts : ['--auto'])]
          break
        }

        case 'social_stats_sync': {
          // Multi-platform social stats sync (Instagram, Twitter, TikTok, YouTube, Spotify, SoundCloud)
          // prompt: "moore-life" or "moore-life,BigSean" or "--auto" or "--auto --platforms=instagram,twitter"
          const statsScript = path.join(path.resolve(__dirname, '..'), 'scripts', 'social-stats-sync.js')
          if (!fs.existsSync(statsScript)) {
            reject(new Error(`social-stats-sync.js not found at ${statsScript}`))
            return
          }
          cmd = 'node'
          const statsParts = (task.prompt || '').trim().split(/\s+/).filter(Boolean)
          args = [statsScript, ...(statsParts.length > 0 ? statsParts : ['--auto'])]
          break
        }

        case 'browser': {
          // LLM-driven browser automation via browser-agent
          const browserAgentPath = path.join(__dirname, '..', 'browser-agent', 'index.js')
          cmd = 'node'
          args = [
            browserAgentPath,
            '--task-file', path.join(workspace.dir, '.task.json'),
            '--output-dir', path.join(workspace.dir, '.output'),
          ]
          if (task.config?.headed) args.push('--headed')
          if (task.config?.start_url) { args.push('--url', task.config.start_url) }
          if (task.config?.max_steps) { args.push('--max-steps', String(task.config.max_steps)) }
          if (task.config?.model) { args.push('--model', task.config.model) }
          // Pass allowed domains via env
          task.config = task.config || {}
          task.config.env_vars = task.config.env_vars || {}
          if (task.config.allowed_domains) {
            task.config.env_vars.ALLOWED_DOMAINS = task.config.allowed_domains
          }
          // #187917: the agent's model calls go through the IRIS model proxy with THIS node's key
          // (the proxy resolves it to the owner, bills it, and runs the PHI egress guard). Set
          // AFTER the task's own env_vars so a task cannot point a PHI run somewhere else or
          // clear its PHI flag; browser-agent/model-endpoint.js decides proxy vs direct (and refuses
          // direct for a PHI task).
          if (this.cloud?.apiUrl) task.config.env_vars.IRIS_MODEL_PROXY_URL = `${this.cloud.apiUrl}/api/v6/openai`
          if (this.cloud?.apiKey) task.config.env_vars.IRIS_MODEL_PROXY_TOKEN = this.cloud.apiKey
          if (isPhiTask(task)) task.config.env_vars.IRIS_TASK_PHI = '1'
          workspace.projectDir = workspace.dir
          console.log(`[executor] Browser agent task — prompt: "${(task.prompt || '').slice(0, 80)}"`)
          break
        }

        case 'deploy_project': {
          const pConfig = task.config || {}
          const repoUrl = pConfig.repo_url
          const processName = sanitizeProcessName(pConfig.process_name || `proj-${task.id.substring(0, 8)}`)
          const projectType = pConfig.project_type || 'sdk_bot'
          const envVars = pConfig.env_vars || {}
          const isRedeploy = pConfig.redeploy === true
          const isClientSync = pConfig.client_sync === true
          const buildCommand = pConfig.build_command || null
          const port = pConfig.port || 3100
          const wsDir = path.join('/data/workspace', processName)

          const lines = ['#!/bin/bash', 'set -e']

          // Setup git credential helper for private repo access
          lines.push('# Configure git auth for private repos')
          lines.push('git config --global credential.helper store 2>/dev/null || true')

          // Clone or pull
          if (isRedeploy && fs.existsSync(path.join(wsDir, '.git'))) {
            lines.push(`cd "${wsDir}"`)
            lines.push('echo "==> Pulling latest changes..."')
            lines.push(`git fetch origin && git reset --hard origin/${pConfig.branch || 'main'}`)
          } else {
            lines.push(`echo "==> Cloning ${repoUrl} → ${wsDir}"`)
            lines.push(`rm -rf "${wsDir}"`)
            lines.push(`git clone "${repoUrl}" --branch ${pConfig.branch || 'main'} "${wsDir}"`)
            lines.push(`cd "${wsDir}"`)
          }

          // Client sync: push to client repo using deploy key
          if (isClientSync && pConfig.client_repo && pConfig.client_deploy_key) {
            const keyFile = path.join(workspace.dir, '.deploy-key')
            fs.writeFileSync(keyFile, pConfig.client_deploy_key, { mode: 0o600 })

            lines.push('echo "==> Syncing to client repo..."')
            lines.push(`export GIT_SSH_COMMAND="ssh -i ${keyFile} -o StrictHostKeyChecking=no"`)
            lines.push(`git remote remove client 2>/dev/null || true`)
            lines.push(`git remote add client "${pConfig.client_repo}"`)
            lines.push(`git push client ${pConfig.branch || 'main'} --force 2>&1`)
            lines.push('echo "==> Client sync complete"')
            // Clean up deploy key after push
            lines.push(`rm -f "${keyFile}"`)

            // Client sync tasks don't need PM2 — just the push
            const syncScript = path.join(workspace.dir, 'deploy.sh')
            fs.writeFileSync(syncScript, lines.join('\n'), 'utf-8')
            fs.chmodSync(syncScript, '755')
            {
              // Bash we generated; a Windows node has no interpreter for it. Refuse by
              // name instead of spawning a shell that is not there.
              const plan = posixScriptPlan(syncScript, 'deploy_project (client sync)')
              if (plan.unsupported) { reject(new Error(plan.reason)); return }
              cmd = plan.cmd
              args = plan.args
            }
            workspace.projectDir = workspace.dir
            console.log(`[executor] Client sync: ${processName} → ${pConfig.client_repo}`)
            break
          }

          // Write .env
          const envLines = Object.entries(envVars).map(([k, v]) => `${k}=${v}`)
          if (envLines.length > 0) {
            lines.push('echo "==> Writing .env"')
            lines.push("cat > .env << 'ENVEOF'")
            envLines.forEach(l => lines.push(l))
            lines.push('ENVEOF')
          }

          // Install deps (auto-detect)
          lines.push('echo "==> Installing dependencies..."')
          lines.push('if [ -f package.json ]; then npm install --production 2>&1; fi')
          lines.push('if [ -f requirements.txt ]; then pip3 install -r requirements.txt 2>&1; fi')
          lines.push('if [ -f composer.json ]; then composer install --no-dev 2>&1; fi')

          // Build step
          if (buildCommand) {
            lines.push(`echo "==> Building..."`)
            lines.push(buildCommand)
          }

          // Stop existing PM2 process
          lines.push(`pm2 delete "${processName}" 2>/dev/null || true`)

          // Start with PM2
          if (projectType === 'genesis_site') {
            lines.push(`echo "==> Starting static site server on port ${port}..."`)
            lines.push(`pm2 serve ./public ${port} --name "${processName}" --spa 2>&1 || pm2 serve ./dist ${port} --name "${processName}" --spa 2>&1 || pm2 serve . ${port} --name "${processName}" --spa 2>&1`)
          } else {
            lines.push('echo "==> Starting process..."')
            lines.push(`pm2 start npm --name "${processName}" -- start 2>&1`)
          }
          lines.push('pm2 save')
          lines.push(`echo "==> Project ${processName} deployed successfully"`)
          lines.push('pm2 jlist')

          const deployScript = path.join(workspace.dir, 'deploy.sh')
          fs.writeFileSync(deployScript, lines.join('\n'), 'utf-8')
          fs.chmodSync(deployScript, '755')

          {
            // Bash we generated; a Windows node has no interpreter for it. Refuse by
            // name instead of spawning a shell that is not there.
            const plan = posixScriptPlan(deployScript, 'deploy_project')
            if (plan.unsupported) { reject(new Error(plan.reason)); return }
            cmd = plan.cmd
            args = plan.args
          }
          workspace.projectDir = workspace.dir
          console.log(`[executor] Deploy project: ${processName} (${isRedeploy ? 'redeploy' : 'fresh'})`)
          break
        }

        case 'stop_project': {
          const stopConfig = task.config || {}
          const stopNameRaw = stopConfig.process_name

          if (!stopNameRaw) {
            reject(new Error('stop_project requires config.process_name'))
            return
          }

          const stopName = sanitizeProcessName(stopNameRaw)
          {
            const plan = shellFor(`pm2 delete "${stopName}" && pm2 save && echo "Process ${stopName} stopped"`)
            cmd = plan.cmd
            args = plan.args
            spawnOptions = plan.spawnOptions
          }
          console.log(`[executor] Stop project: ${stopName}`)
          break
        }

        case 'peer_file_browse': {
          // Browse filesystem at requested path — reuses /files endpoint logic
          const browsePath = (task.config && task.config.path) || task.prompt || '/'
          const browseBaseDir = this.config ? this.config.dataDir : (process.env.WORKSPACE_DIR || process.cwd())
          const browseFullPath = path.resolve(browseBaseDir, browsePath.replace(/^\//, ''))

          if (!browseFullPath.startsWith(path.resolve(browseBaseDir))) {
            reject(new Error('Access denied — path traversal'))
            return
          }

          if (!fs.existsSync(browseFullPath)) {
            reject(new Error(`Path not found: ${browsePath}`))
            return
          }

          const browseStats = fs.statSync(browseFullPath)

          if (browseStats.isFile()) {
            const fileEntry = {
              name: path.basename(browseFullPath),
              path: '/' + path.relative(browseBaseDir, browseFullPath),
              type: 'file',
              size: browseStats.size,
              modified: browseStats.mtime.toISOString()
            }
            if (browseStats.size < 512 * 1024) {
              fileEntry.content = fs.readFileSync(browseFullPath, 'utf-8')
            }
            resolve({ output: JSON.stringify(fileEntry), result: fileEntry })
            return
          }

          const browseEntries = fs.readdirSync(browseFullPath, { withFileTypes: true })
            .filter(e => !e.name.startsWith('.') || e.name === '.output')
            .map(e => {
              const ep = path.join(browseFullPath, e.name)
              const es = fs.statSync(ep)
              return {
                name: e.name,
                path: '/' + path.relative(browseBaseDir, ep),
                type: e.isDirectory() ? 'directory' : 'file',
                size: es.size,
                modified: es.mtime.toISOString(),
                children: e.isDirectory() ? fs.readdirSync(ep).length : undefined
              }
            })
            .sort((a, b) => {
              if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
              return a.name.localeCompare(b.name)
            })

          const browseResult = {
            path: '/' + path.relative(browseBaseDir, browseFullPath),
            type: 'directory',
            entries: browseEntries,
            total_size: browseEntries.reduce((sum, e) => sum + (e.size || 0), 0)
          }
          resolve({ output: JSON.stringify(browseResult), result: browseResult })
          return
        }

        case 'peer_file_download': {
          // Download a file — returns base64 encoded content
          const dlPath = (task.config && task.config.path) || task.prompt || '/'
          const dlBaseDir = this.config ? this.config.dataDir : (process.env.WORKSPACE_DIR || process.cwd())
          const dlFullPath = path.resolve(dlBaseDir, dlPath.replace(/^\//, ''))

          if (!dlFullPath.startsWith(path.resolve(dlBaseDir))) {
            reject(new Error('Access denied — path traversal'))
            return
          }

          if (!fs.existsSync(dlFullPath) || !fs.statSync(dlFullPath).isFile()) {
            reject(new Error(`File not found: ${dlPath}`))
            return
          }

          const dlStats = fs.statSync(dlFullPath)
          if (dlStats.size > 50 * 1024 * 1024) {
            reject(new Error('File too large (>50MB) for relay transfer'))
            return
          }

          const dlContent = fs.readFileSync(dlFullPath)
          const dlResult = {
            name: path.basename(dlFullPath),
            path: '/' + path.relative(dlBaseDir, dlFullPath),
            size: dlStats.size,
            modified: dlStats.mtime.toISOString(),
            content_base64: dlContent.toString('base64')
          }
          resolve({ output: `File downloaded: ${dlPath} (${dlStats.size} bytes)`, result: dlResult })
          return
        }

        case 'peer_exec': {
          // Execute a shell command on this node on behalf of a Hive peer.
          // Dispatched via HiveNodeProxyController.relay() with action='exec'.
          // Returns { command, stdout, stderr, exit_code, duration_ms }.
          // ASYNC, NOT execSync. The heartbeat runs in this same process and the daemon
          // collects pending work on it, so a synchronous command froze the node for its
          // whole duration — it stopped heartbeating, looked offline to the hub, and picked
          // up nothing else. A capability meant to HELP someone could take their node down
          // for a minute at a time.
          const execPlan = planPeerExec(task, {
            dataDir: this.config ? this.config.dataDir : undefined
          })
          if (!execPlan.ok) {
            reject(new Error(execPlan.reason))
            return
          }

          const execStarted = Date.now()

          // Our own timer, not exec's `timeout`: that one signals the shell alone, and what the
          // command started outlived it (#192109). killTaskTree takes the whole tree.
          let peerTimedOut = false
          const peerChild = execAsync(execPlan.command, {
            cwd: execPlan.cwd,
            encoding: 'utf-8',
            maxBuffer: 5 * 1024 * 1024,
            shell: shellFor('').cmd
          }, (err, stdout, stderr) => {
            clearTimeout(peerTimer)
            const out = (stdout && stdout.toString()) || ''
            const errOut = (stderr && stderr.toString()) || ''

            // A TIMEOUT IS NOT AN EXIT CODE. child_process reports a killed process with
            // signal SIGTERM and no status, which would otherwise be reported as exit 1 —
            // indistinguishable from a command that ran and failed. For an install that
            // matters: "it failed" and "we cut it off halfway" need different responses
            // from whoever is helping.
            const timedOut = peerTimedOut || !!(err && err.killed && err.signal)

            const execResult = {
              command: execPlan.command,
              stdout: out,
              stderr: errOut || (err && !timedOut ? err.message : ''),
              exit_code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
              duration_ms: Date.now() - execStarted,
              cwd: execPlan.cwd,
              timed_out: timedOut,
              timeout_seconds: execPlan.timeoutMs / 1000
            }

            if (timedOut) {
              execResult.stderr = (errOut ? errOut + '\n' : '')
                + `Command was still running after ${execPlan.timeoutMs / 1000}s and was stopped. `
                + 'Any output above is partial, and the command may have half-finished. '
                + 'For long work, start it in the background and poll instead.'
            }

            resolve({
              output: out || execResult.stderr || '(no output)',
              result: execResult
            })
          })
          const peerTimer = setTimeout(() => {
            peerTimedOut = true
            if (!require('./child-lifecycle').hasExited(peerChild)) require('./task-stop').killTaskTree(peerChild.pid, 5000)
          }, execPlan.timeoutMs)
          return
        }

        case 'execute_file': {
          // Execute a script already on the node's filesystem
          const filePath = task.config?.file_path
          if (!filePath) {
            reject(new Error('execute_file requires config.file_path'))
            return
          }

          const dataDir = this.workspaces.dataDir
          const fullScriptPath = path.resolve(dataDir, filePath.replace(/^\//, ''))

          // Security: must be within dataDir
          if (!fullScriptPath.startsWith(path.resolve(dataDir))) {
            reject(new Error('file_path must be within data directory'))
            return
          }

          if (!fs.existsSync(fullScriptPath)) {
            reject(new Error(`Script not found: ${filePath}`))
            return
          }

          fs.chmodSync(fullScriptPath, '755')

          // Auto-detect interpreter by extension
          const ext = path.extname(fullScriptPath).toLowerCase()
          {
            const interp = interpreterFor(ext)
            if (interp.unsupported) { reject(new Error(interp.reason)); return }
            // fileInvocationFor quotes a .cmd/.bat path for cmd.exe's /s and carries
            // windowsVerbatimArguments — a path with a space split otherwise (#195046).
            const inv = fileInvocationFor(interp, fullScriptPath, task.config?.args || [])
            cmd = inv.cmd
            args = inv.args
            spawnOptions = inv.spawnOptions
          }

          // Optional cwd override (also sandboxed)
          if (task.config?.cwd) {
            const cwdPath = path.resolve(dataDir, task.config.cwd.replace(/^\//, ''))
            if (cwdPath.startsWith(path.resolve(dataDir))) {
              workspace.projectDir = cwdPath
            }
          }
          break
        }

        case 'youtube_to_clip': {
          // Clip cutter runs locally (residential IP for YouTube downloads, local LUT files)
          // prompt format: "url=YOUTUBE_URL start=0:00 duration=90 brand=discover text=Caption"
          const clipParams = {}
          const clipParts = task.prompt.trim().split(/\s+/)
          for (const part of clipParts) {
            const eqIdx = part.indexOf('=')
            if (eqIdx > 0) {
              clipParams[part.substring(0, eqIdx)] = part.substring(eqIdx + 1)
            }
          }

          const clipRoot = this.freelabelPath || findFreelabelPath()
          if (!clipRoot) {
            reject(new Error('This task requires the Freelabel project checkout. Set freelabel_path in ~/.iris/config.json or FREELABEL_PATH env var.'))
            return
          }

          // Build artisan command — uses local yt-dlp, ffmpeg, and LUT files
          const clipArgs = [
            `--youtube_url=${clipParams.url || task.config?.youtube_url || ''}`,
            `--duration=${clipParams.duration || task.config?.duration || '90'}`,
            `--start=${clipParams.start || task.config?.start || '0:00'}`,
          ]
          if (clipParams.brand || task.config?.brand) clipArgs.push(`--brand=${clipParams.brand || task.config.brand}`)
          if (clipParams.text || task.config?.text) clipArgs.push(`--text=${clipParams.text || task.config.text}`)
          if (task.config?.publish_to_social) clipArgs.push('--publish')

          cmd = 'docker'
          args = ['compose', 'exec', '-T', 'api', 'php', 'artisan', 'clip:process', ...clipArgs]
          workspace.projectDir = path.join(clipRoot, 'fl-docker-dev')
          console.log(`[executor] Clip cutter: ${clipParams.url || task.config?.youtube_url} (local processing)`)
          break
        }

        case 'message': {
          // P2P message from another Hive node — show notification + terminal output
          const msgConfig = task.config || {}
          const senderName = msgConfig.sender_name || 'Unknown'
          const msgText = (task.prompt || '').trim()

          // Print to daemon terminal with timestamp
          const ts = new Date().toLocaleTimeString('en-US', { hour12: false })
          console.log(`\n[${ts}] \x1b[36m${senderName}\x1b[0m: ${msgText}\n`)

          // macOS notification (non-blocking, best-effort)
          try {
            const notifText = msgText.length > 200 ? msgText.substring(0, 197) + '...' : msgText
            execSync(`osascript -e 'display notification "${notifText.replace(/["\\]/g, '')}" with title "IRIS Message from ${senderName.replace(/["\\]/g, '')}"'`, { timeout: 5000, stdio: 'ignore' })
          } catch { /* non-macOS or notification failed — not critical */ }

          // Resolve immediately — no subprocess needed
          resolve({ output: `Message delivered from ${senderName}`, files: [] })
          return
        }

        case 'swarm': {
          // Multi-agent swarm — director in pane 0 orchestrates workers in panes 1+
          if (!this.tmux.available) {
            reject(new Error('Swarm tasks require tmux — install with: brew install tmux'))
            return
          }

          const roles = task.config?.roles || [
            { name: 'researcher', prompt: task.prompt },
            { name: 'writer', prompt: task.prompt },
          ]
          const model = task.config?.model || 'iris/gpt-4.1-nano'
          const irisCmd = this.findIris()

          // Build worker panes — each runs iris chat with a role-specific prompt
          const workerRoles = roles.map((role, i) => {
            const rolePrompt = role.prompt_override || `You are the ${role.name}. ${task.prompt}`
            return {
              name: role.name,
              cmd: irisCmd,
              args: ['chat', '--agent', String(role.agent_id || 11), rolePrompt],
              env: { SWARM_ROLE: role.name },
              cwd: workspace.projectDir
            }
          })

          // Create swarm: pane 0 = director, panes 1+ = workers
          const directorScript = path.join(__dirname, 'swarm-director.js')
          const paneSpec = workerRoles.map((r, i) => `${i + 1}:${r.name}`).join(',')

          // Director role (pane 0) — runs the orchestrator script
          const directorRole = {
            name: 'director',
            cmd: 'node',
            args: [
              directorScript,
              '--session', `iris-swarm-${task.id.substring(0, 8).replace(/[^a-zA-Z0-9]/g, '')}`,
              '--goal', task.prompt,
              '--panes', paneSpec,
              '--model', model,
              '--timeout', String(task.timeout_seconds || 600)
            ],
            env: {},
            cwd: workspace.projectDir
          }

          const allRoles = [directorRole, ...workerRoles]
          const swarm = this.tmux.createSwarm(task.id, allRoles)

          // Track as tmux session
          this.runningTasks.set(task.id, {
            sessionName: swarm.sessionName,
            tmux: true,
            _startedAt: Date.now(),
            _taskTitle: task.title || `Swarm: ${roles.map(r => r.name).join(', ')}`,
            _taskType: task.type
          })

          // Wait for director (pane 0) to finish — it exits when goal is done or timeout
          const directorPane = swarm.panes[0]
          this.tmux.waitForCompletion(directorPane.channel, directorPane.exitFile, (task.timeout_seconds || 600) * 1000 + 10000)
            .then(exitCode => {
              const entry = this.runningTasks.get(task.id)
              if (entry) entry._exitCode = exitCode
              // Read director summary
              const summaryFile = path.join(os.homedir(), '.iris', 'tmux-logs', `${swarm.sessionName}-summary.txt`)
              let summary = ''
              try { summary = fs.readFileSync(summaryFile, 'utf-8') } catch {}
              outputLines.push(...summary.split('\n'))
              resolve({ exitCode })
            })
            .catch(err => {
              const entry = this.runningTasks.get(task.id)
              if (entry) entry._exitCode = 1
              resolve({ exitCode: 1 })
            })

          return // swarm handled — skip normal spawn path
        }

        default:
          // Treating an UNRECOGNISED type as a shell command is a footgun, and it fired:
          // a daemon predating `bridge_call` received one, fell through to here, ran
          // "obsidian.search_notes" as a shell command and reported
          // "Process exited with code 127" — a command-not-found dressed up as a task
          // failure. The server had no way to tell that apart from a genuine failure, so
          // it never re-routed to a node that DID support the type.
          //
          // A structured task type is a contract, not prose. If this daemon does not
          // implement it, say so plainly so the cloud can route elsewhere.
          if (KNOWN_STRUCTURED_TYPES.has(task.type)) {
            clearInterval(progressInterval)
      outputStream.stop().catch(() => {})
            await this.cloud.submitResult(taskId, {
              status: 'failed',
              error: `This node does not support task type "${task.type}" — its daemon is out of date. Update the IRIS bridge on this machine.`,
              duration_ms: Date.now() - startTime,
              metadata: { unsupported_task_type: task.type },
            })
            return
          }
          // Free-form types keep the legacy behaviour: the prompt IS a shell command.
          // The shell it runs in is the PLATFORM's, not POSIX's. Hardcoding
          // /bin/bash here made every hive dispatch to the Windows node die with
          // `spawn /bin/bash ENOENT` (#185143, #184733) — a message that reads as a
          // failed command rather than a node that has no shell to run one with.
          ;({ cmd, args } = shellFor(task.prompt))
      }

      console.log(`[executor] Running: ${cmd} ${args.slice(0, 2).join(' ')}...`)

      // Prepend Node 18+ and IRIS CLI to PATH for spawned processes
      const irisPath = path.join(os.homedir(), '.iris', 'bin')
      const basePath = process.env.PATH || '/usr/local/bin:/usr/bin:/bin'
      // ';' on Windows. Joining with ':' produced one unusable PATH entry per
      // spawned process there — the same platform assumption as the shell above.
      const spawnPath = [_node18BinDir, irisPath, basePath].filter(Boolean).join(pathDelimiterFor())

      const spawnEnv = {
        ...process.env,
        ...loadProjectEnv(),
        PATH: spawnPath,
        TASK_ID: task.id,
        TASK_TYPE: task.type,
        WORKSPACE_DIR: workspace.dir,
        PROJECT_DIR: workspace.projectDir,
        ...accountEnvForScripts(),
        ...(workspace.env || {}),
        ...(task.config?.env_vars || {}),
        // A script's settings (#189589): IRIS_ARG_* only, so they cannot shadow PATH or anything above.
        ...(task._scriptArgEnv || {}),
        // Last, so a task's own env_vars cannot shadow the vault's values (#187915).
        ...(task._vaultEnv || {})
      }

      // #195954: another person's command on a shared IRIS machine runs as the agent user. sudo
      // resets the environment, so nothing in spawnEnv (account key, vault values) reaches it.
      let spawnCwd = workspace.projectDir
      if (task._runAsAgent) {
        ;({ cmd, args, cwd: spawnCwd } = sharedMachineGuard.isolate(cmd, args, spawnEnv))
        spawnOptions = undefined
        console.log(`[executor] shared machine: task ${task.id} from user ${task.user_id ?? '?'} runs as the agent user, with no keys`)
      }

      // Timeout config (shared by both paths)
      const longRunningTypes = ['som_batch', 'enrich_batch', 'discover', 'som', 'inbox_scan']
      const isLongRunning = longRunningTypes.includes(task.type)
      const typeDefault = isLongRunning ? 3600 : 600
      const explicit = task.config?.timeout_seconds || (task.timeout_seconds > 600 ? task.timeout_seconds : null)
      let timeout = (explicit || typeDefault) * 1000
      // Cap browser tasks at the hard ceiling so a hung one can't starve the slot.
      if (TaskExecutor.BROWSER_TYPES.includes(task.type)) {
        timeout = Math.min(timeout, TaskExecutor.BROWSER_HARD_CEILING_MS)
      }
      const timeoutLabel = timeout / 1000
      const gracefulTypes = ['discover', 'enrich_batch', 'som_batch', 'som', 'inbox_scan', 'comms_sync', 'custom_playwright']
      const isGraceful = gracefulTypes.includes(task.type)

      // ── tmux path: spawn inside a persistent tmux session ──
      // #187915: a task holding vault secrets skips tmux. That path hands the env to the wrapper
      // through a file and records output to disk unredacted; direct spawn keeps both in memory.
      if (this.tmux.available && !task._vaultEnv) {
        let tmuxSession
        try {
          tmuxSession = this.tmux.createForTask(task, cmd, args, spawnEnv, spawnCwd)
        } catch (tmuxErr) {
          console.error(`[executor] tmux session creation failed, falling back to direct spawn: ${tmuxErr.message}`)
          // Fall through to direct spawn below
        }

        if (tmuxSession) {
          const { sessionName, outputFile, exitFile, channel, stdoutFile, stderrFile } = tmuxSession
          this.runningTasks.set(task.id, { sessionName, tmux: true, _startedAt: Date.now(), _taskTitle: task.title || task.type, _taskType: task.type })

          // Stream output from the REAL stdout/stderr files, not the pipe-pane log.
          //
          // This poll read `outputFile` — the pipe-pane PTY recording — and had been reading an
          // EMPTY FILE since the streams were split. _buildWrappedCommand redirects the command
          // to <session>.stdout and <session>.stderr, so nothing reaches the pane, so pipe-pane
          // captures nothing. The dead poll was invisible because its only symptom was an
          // absence: no `[task:…]` lines in the daemon log, which reads exactly like a quiet
          // task. Found by watching Pusher during a task that printed nine lines and produced
          // zero events.
          //
          // Reading the two files separately also keeps stdout and stderr APART, which the PTY
          // could never do — the same distinction the result path already fought for.
          let lastOutCount = 0
          let lastErrCount = 0
          const drain = (file, last, stream) => {
            const { lines, total } = this.tmux.readNewLines(file, last)
            if (!lines.length) return last
            outputLines.push(...(stream === 'stderr' ? lines.map(l => `[stderr] ${l}`) : lines))
            lines.forEach((line) => {
              if (!line.trim()) return
              if (outputStream) outputStream.push(line, stream)
              console.log(`[task:${task.id.substring(0, 8)}${stream === 'stderr' ? ':err' : ''}] ${line}`)
            })
            return total
          }
          const outputPoll = setInterval(() => {
            lastOutCount = drain(stdoutFile, lastOutCount, 'stdout')
            lastErrCount = drain(stderrFile, lastErrCount, 'stderr')
          }, 500)

          // Timeout
          const timer = setTimeout(() => {
            clearInterval(outputPoll)
            // Final output read — mirrors the success path below (#182004);
            // without this, anything printed between the last poll tick and
            // the timeout firing was silently dropped.
            lastOutCount = drain(stdoutFile, lastOutCount, 'stdout')
            lastErrCount = drain(stderrFile, lastErrCount, 'stderr')
            // #192109: closing the session only HUPs the pane; a child that ignores SIGHUP (a hung
            // strace, an `iris serve`) ran on. Read the pane's tree first, then kill it, then close.
            let panePids = []
            try { panePids = typeof this.tmux.panePids === 'function' ? this.tmux.panePids(sessionName) : [] } catch {}
            for (const pid of panePids) require('./task-stop').killTaskTree(pid, 5000)
            this.tmux.cleanup(sessionName)
            if (isGraceful) {
              resolve({ exitCode: 124, timedOut: true })
            } else {
              reject(new Error(`Task timed out after ${timeoutLabel}s`))
            }
          }, timeout)

          // Wait for command to finish via tmux wait-for channel
          this.tmux.waitForCompletion(channel, exitFile, timeout + 5000)
            .then(exitCode => {
              clearTimeout(timer)
              clearInterval(outputPoll)
              // Store exit code for ledger (read in finally block)
              const entry = this.runningTasks.get(task.id)
              if (entry) entry._exitCode = exitCode
              // THE RESULT COMES FROM THE REDIRECTED FILES, not the pipe-pane log.
              //
              // pipe-pane records a TERMINAL: stdout and stderr are merged by the pty before
              // anything downstream can separate them, so a caller could not tell an error
              // from a result (#182004). The wrapper now redirects the real streams to two
              // files; those are the result. The pipe-pane log stays for the live view, which
              // is what it is actually good for.
              let stdout = ''
              let stderr = ''
              try { if (stdoutFile && fs.existsSync(stdoutFile)) stdout = fs.readFileSync(stdoutFile, 'utf-8') } catch { /* fall back below */ }
              try { if (stderrFile && fs.existsSync(stderrFile)) stderr = fs.readFileSync(stderrFile, 'utf-8') } catch { /* fall back below */ }

              if (stdout === '' && stderr === '') {
                // No redirect files (an older session, or a swarm pane): fall back to the
                // scrape so nothing regresses — but the streams are merged and it is worse.
                lastOutCount = drain(stdoutFile, lastOutCount, 'stdout')
                lastErrCount = drain(stderrFile, lastErrCount, 'stderr')
              } else {
                outputLines.length = 0
                if (stdout) outputLines.push(...stdout.replace(/\n$/, '').split('\n'))
                // stderr belongs in the merged `output` too. It is the legacy field and it has
                // always meant "everything the run printed" — dropping stderr from it to make
                // the separated field clean would silently lose error text for every existing
                // reader. The separated `stderr` is what callers should use; this keeps the old
                // contract intact rather than trading one silent loss for another.
                if (stderr) outputLines.push(...stderr.replace(/\n$/, '').split('\n').map((l) => `[stderr] ${l}`))
              }

              if (exitCode === 0 || isGraceful) {
                resolve({ exitCode, stdout, stderr })
              } else {
                // Carry the code and BOTH streams on the failure path too. Rejecting with only
                // a message is what forced the CLI to parse "Process exited with code N" out of
                // English prose — the exit code was lost precisely when it mattered most.
                const err = new Error(`Process exited with code ${exitCode}`)
                err.exitCode = exitCode
                err.stdout = stdout
                err.stderr = stderr
                reject(err)
              }
            })
            .catch(err => {
              clearTimeout(timer)
              clearInterval(outputPoll)
              const entry = this.runningTasks.get(task.id)
              if (entry) entry._exitCode = 1
              if (isGraceful) {
                resolve({ exitCode: 1 })
              } else {
                reject(err)
              }
            })

          return // tmux path handled — skip direct spawn
        }
      }

      // Separate buffers. outputLines is a caller-owned param that interleaves both streams;
      // these keep the split the OS already gave us so the result can carry it.
      const stdoutLines = []
      const stderrLines = []
      // ── Direct spawn path (fallback when tmux unavailable) ──
      const child = spawn(cmd, args, {
        cwd: spawnCwd,
        env: spawnEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        // On Windows this carries windowsVerbatimArguments. Dropping it means node
        // re-escapes the command with MSVCRT rules that cmd.exe does not use, and
        // cmd runs something other than what was asked for — silently.
        ...(spawnOptions || {})
      })

      child._startedAt = Date.now()
      child._taskTitle = task.title || task.type
      child._taskType = task.type
      this.runningTasks.set(task.id, child)

      // Prevent macOS auto-sleep during browser tasks (caffeinate -w PID exits when child dies)
      if (TaskExecutor.BROWSER_TYPES.includes(task.type) && child.pid && process.platform === 'darwin') {
        try {
          const caffeinateProc = spawn('caffeinate', ['-w', String(child.pid)], { stdio: 'ignore', detached: true })
          caffeinateProc.unref()
        } catch { /* caffeinate not available — non-critical */ }
      }

      child.stdout.on('data', (data) => {
        // Redacted at arrival (#187915): outputLines, the live stream and the daemon log all
        // read from these lines, so a script that prints the password prints it nowhere.
        const lines = nodeVault.redactSecrets(data.toString(), task._vaultSecrets).split('\n').filter(Boolean)
        // Kept separately as well as in outputLines. The OS hands us two streams and this used
        // to concatenate them into one array with a "[stderr] " prefix — the same defect as the
        // PTY scrape, one layer up, and the reason `hive selftest` still scored
        // "stdout and stderr come back as separate streams" FAIL even on the clean spawn path.
        // A caller cannot tell an error from a result by grepping for a prefix we invented.
        stdoutLines.push(...lines)
        outputLines.push(...lines)
        if (outputStream) lines.forEach((line) => { if (line.trim()) outputStream.push(line, 'stdout') })
        lines.forEach((line) => {
          if (line.trim()) {
            console.log(`[task:${task.id.substring(0, 8)}] ${line}`)
          }
        })
      })

      child.stderr.on('data', (data) => {
        const lines = nodeVault.redactSecrets(data.toString(), task._vaultSecrets).split('\n').filter(Boolean)
        stderrLines.push(...lines)
        outputLines.push(...lines.map((l) => `[stderr] ${l}`))
        // Pushed as its own STREAM, not with an invented prefix — the viewer can style it.
        if (outputStream) lines.forEach((line) => { if (line.trim()) outputStream.push(line, 'stderr') })
        lines.forEach((line) => {
          if (line.trim()) {
            console.log(`[task:${task.id.substring(0, 8)}:err] ${line}`)
          }
        })
      })

      const timer = setTimeout(() => {
        // The whole tree, not just the shell (#192109): its children would outlive the timeout.
        if (!require('./child-lifecycle').hasExited(child)) require('./task-stop').killTaskTree(child.pid, 5000)
        if (isGraceful) {
          resolve({ exitCode: 124, timedOut: true })
        } else {
          reject(new Error(`Task timed out after ${timeoutLabel}s`))
        }
      }, timeout)

      child.on('close', (code) => {
        clearTimeout(timer)
        if (code === 0 || isGraceful) {
          resolve({ exitCode: code || 0, stdout: stdoutLines.join('\n'), stderr: stderrLines.join('\n') })
        } else {
          {
            const err = new Error(`Process exited with code ${code}`)
            err.exitCode = code
            err.stdout = stdoutLines.join('\n')
            err.stderr = stderrLines.join('\n')
            reject(err)
          }
        }
      })

      child.on('error', (err) => {
        clearTimeout(timer)
        // An ENOENT here is the SHELL missing, not the command — nothing ran. The bare
        // error said "spawn /bin/bash ENOENT", which reads as a failed task and got
        // filed twice as one (#185143, #184733). Say which shell, on which platform.
        if (err && err.code === 'ENOENT') {
          err.message = describeSpawnFailure(err, cmd, process.platform)
        }
        reject(err)
      })
    })
  }

  /**
   * Run a task using an external agent runtime (Claude Code, Gemini CLI, OpenCode, Local LLM).
   * Spawns the appropriate CLI process and streams output.
   */
  runRuntimeProcess (task, runtime, workspace, outputLines) {
    return new Promise((resolve, reject) => {
      // spawnOptions travels WITH cmd/args. Declared together so a branch that
      // sets a command and forgets the platform's spawn options reads as
      // incomplete rather than as working code (#185143's first patch fixed a
      // function the failing path never called; this is the same trap).
      let cmd, args, spawnOptions
      // local_llm only: the request body goes on stdin, and the resolved server travels with it.
      let stdinPayload = null
      let llmConfig = null
      // A coding task run by an external agent gets the same "prove it on the PR" rule as the
      // built-in path (#188292); every other task's prompt is passed through untouched.
      const agentPrompt = task.type === 'code_generation'
        ? require('./fail-first').codingPrompt(task, { phi: isPhiTask(task) })
        : task.prompt

      switch (runtime) {
        case 'claude_code':
          cmd = 'claude'
          args = ['--print', agentPrompt]
          break

        case 'opencode':
          // `opencode run`, not `--non-interactive --prompt` (no such flag; --prompt opens the TUI). #188351
          ;({ cmd, args } = require('./agent-cli').opencodeCommand(agentPrompt, { title: require('./agent-cli').senderTitle(task) }))
          break

        case 'gemini_cli':
          cmd = 'gemini'
          args = ['--prompt', agentPrompt]
          break

        case 'local_llm': {
          // Any OpenAI-compatible server on this node — Ollama by default, MeshLLM / LM Studio /
          // vLLM via LOCAL_LLM_BASE_URL. The URL is the node's to choose, never the task's.
          llmConfig = localLlm.resolveLocalLlmConfig(task)
          stdinPayload = JSON.stringify(localLlm.buildChatBody(task, llmConfig))
          cmd = 'curl'
          args = localLlm.buildCurlArgs(llmConfig)
          break
        }

        case 'openclaw':
          // OpenClaw runs as a Docker container — execute via docker exec
          cmd = 'docker'
          args = ['exec', 'openclaw', 'openclaw', 'process', '--message', agentPrompt]
          break

        default:
          reject(new Error(`Unknown runtime: ${runtime}`))
          return
      }

      console.log(`[executor] Runtime ${runtime}: ${cmd} ${args.slice(0, 2).join(' ')}...`)

      // Separate buffers. outputLines is a caller-owned param that interleaves both streams;
      // these keep the split the OS already gave us so the result can carry it.
      const stdoutLines = []
      const stderrLines = []
      // The answer as the agent wrote it, blank lines included (#198106). The line lists drop empty
      // lines, which ran an agent's paragraphs together, and this path returned neither stream.
      let rawStdout = ''
      let rawStderr = ''
      // Redacted again as a whole: a secret split across two chunks is not caught at arrival.
      const streams = () => ({
        stdout: nodeVault.redactSecrets(rawStdout, task._vaultSecrets).trimEnd(),
        stderr: nodeVault.redactSecrets(rawStderr, task._vaultSecrets).trimEnd()
      })
      const failed = (message, exitCode) => Object.assign(new Error(message), streams(), { exitCode })
      const irisPathRuntime = path.join(os.homedir(), '.iris', 'bin')
      const child = spawn(cmd, args, {
        cwd: workspace.projectDir,
        env: {
          ...process.env,
          ...loadProjectEnv(),
          // ':' and /usr/bin are meaningless on Windows — the delimiter is ';' and
          // every spawned process was inheriting one unusable PATH entry.
          PATH: [irisPathRuntime, process.env.PATH || (process.platform === 'win32' ? '' : '/usr/local/bin:/usr/bin:/bin')]
            .filter(Boolean).join(pathDelimiterFor()),
          TASK_ID: task.id,
          TASK_TYPE: task.type,
          RUNTIME: runtime,
          ...(runtime === 'opencode' ? require('./agent-cli').unattendedPermissionEnv(task) : {}),
          ...accountEnvForScripts(),
          ...(task.config?.env_vars || {})
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        // Carries windowsVerbatimArguments on Windows. Without it node re-escapes
        // the command with MSVCRT rules cmd.exe does not use, and cmd runs
        // something other than what was asked for — without erroring.
        ...(spawnOptions || {})
      })

      child._startedAt = Date.now()
      child._taskTitle = task.title || task.type
      child._taskType = task.type
      this.runningTasks.set(task.id, child)

      // Always close stdin. Leaving the pipe open made `iris run` wait for an EOF that never
      // came (#188351); a payload, when there is one, is written first.
      require('./child-lifecycle').closeStdin(child, stdinPayload)

      // A character split across two chunks is decoded whole.
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')

      child.stdout.on('data', (data) => {
        rawStdout += data
        // Redacted at arrival (#187915): outputLines, the live stream and the daemon log all
        // read from these lines, so a script that prints the password prints it nowhere.
        const lines = nodeVault.redactSecrets(data.toString(), task._vaultSecrets).split('\n').filter(Boolean)
        // Kept separately as well as in outputLines. The OS hands us two streams and this used
        // to concatenate them into one array with a "[stderr] " prefix — the same defect as the
        // PTY scrape, one layer up, and the reason `hive selftest` still scored
        // "stdout and stderr come back as separate streams" FAIL even on the clean spawn path.
        // A caller cannot tell an error from a result by grepping for a prefix we invented.
        stdoutLines.push(...lines)
        outputLines.push(...lines)
        lines.forEach((line) => {
          if (line.trim()) {
            console.log(`[task:${task.id.substring(0, 8)}:${runtime}] ${line}`)
          }
        })
      })

      child.stderr.on('data', (data) => {
        rawStderr += data
        const lines = nodeVault.redactSecrets(data.toString(), task._vaultSecrets).split('\n').filter(Boolean)
        stderrLines.push(...lines)
        outputLines.push(...lines.map((l) => `[stderr] ${l}`))
        lines.forEach((line) => {
          if (line.trim()) {
            console.log(`[task:${task.id.substring(0, 8)}:${runtime}:err] ${line}`)
          }
        })
      })

      const rtLongRunning = ['som_batch', 'enrich_batch', 'discover', 'som', 'inbox_scan']
      const rtIsLongRunning = rtLongRunning.includes(task.type)
      const rtTypeDefault = rtIsLongRunning ? 3600 : 600
      const rtExplicit = task.config?.timeout_seconds || (task.timeout_seconds > 600 ? task.timeout_seconds : null)
      let timeout = (rtExplicit || rtTypeDefault) * 1000
      // Cap browser tasks at the hard ceiling so a hung one can't starve the slot.
      if (TaskExecutor.BROWSER_TYPES.includes(task.type)) {
        timeout = Math.min(timeout, TaskExecutor.BROWSER_HARD_CEILING_MS)
      }
      const rtTimeoutLabel = timeout / 1000
      const timer = setTimeout(() => {
        // The agent and all it started (#192109). Not once it exited: its pid may be someone else's.
        if (!require('./child-lifecycle').hasExited(child)) require('./task-stop').killTaskTree(child.pid, 5000)
        reject(failed(`Runtime ${runtime} timed out after ${rtTimeoutLabel}s`))
      }, timeout)

      child.on('close', (code) => {
        clearTimeout(timer)

        if (runtime === 'local_llm') {
          if (code !== 0) {
            const why = localLlm.describeCurlExit(code, llmConfig)
            if (why) return reject(new Error(why))
          } else {
            // Parse the whole body, not the last line — a server that pretty-prints its JSON
            // spreads one response over many lines.
            const reply = localLlm.parseLocalLlmResponse(stdoutLines.join('\n'))
            if (reply.error) {
              return reject(new Error(`Local model server at ${llmConfig.baseUrl} failed (${llmConfig.model}): ${reply.error}`))
            }
            if (reply.content !== null) {
              // Swap the raw JSON for the answer itself.
              for (const line of stdoutLines) {
                const at = outputLines.lastIndexOf(line)
                if (at !== -1) outputLines.splice(at, 1)
              }
              outputLines.push(...reply.content.split('\n'))
              rawStdout = reply.content
            }
          }
        }

        if (code === 0) {
          resolve({ exitCode: 0, ...streams() })
        } else {
          reject(failed(`Runtime ${runtime} exited with code ${code}`, code))
        }
      })

      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })
  }

  /**
   * Fire a macOS notification that OPENS A URL when clicked.
   *
   * Native `osascript display notification` cannot carry a click action —
   * clicking it just opens the sending app (Script Editor), which is the
   * #133850 dead-end. terminal-notifier supports `-open <url>`, so when it
   * is installed we use it to make the notification open the web UI inbox.
   * Falls back to a plain (non-clickable) osascript notification otherwise.
   */
  _notifyClickable (title, message, url) {
    const { execFileSync } = require('child_process')
    // Resolve terminal-notifier once and cache (undefined = unchecked).
    if (this._tnPath === undefined) {
      try {
        // POSIX_ONLY_OK: terminal-notifier is a macOS binary for macOS notifications;
        // this branch is unreachable off darwin.
        this._tnPath = execFileSync('command', ['-v', 'terminal-notifier'], { shell: '/bin/bash', encoding: 'utf-8' }).trim() || null // POSIX_ONLY_OK
      } catch { this._tnPath = null }
    }
    try {
      if (this._tnPath && url) {
        execFileSync(this._tnPath, [
          '-title', title,
          '-message', message,
          '-open', url,
          '-sound', 'default',
          '-group', 'iris-hive-inbox',
        ], { timeout: 5000, stdio: 'ignore' })
        return
      }
      // Fallback: plain notification (no click target). Strip quotes/non-ASCII.
      const safeMsg = message.replace(/['"\\]/g, '').replace(/[^\x20-\x7E]/g, '')
      const safeTitle = title.replace(/['"\\]/g, '').replace(/[^\x20-\x7E]/g, '')
      execSync(`osascript -e 'display notification "${safeMsg}" with title "${safeTitle}"'`, { timeout: 5000, stdio: 'ignore' })
    } catch { /* non-macOS or notification failed — not critical */ }
  }

  /**
   * Save an incoming hive_inbox message to ~/.iris/hive/inbox/
   * Handles file downloads (streaming), text, and link types.
   * Security: path traversal protection, streaming I/O, TTL checks.
   */
  async _saveToHiveInbox (task, extra = {}) {
    const config = task.config || {}
    // file | text | link — plus, for agent-to-agent work (epic #184516):
    //   message  — a custom message from another agent
    //   handoff  — a work item (bloq/Atlas ref in config.handoff) delivered for this agent
    //   job      — an executed handoff, written at completion with its status + result
    // message/handoff/job carry their text in a backing .txt exactly like 'text', so the CLI,
    // the bridge route and the web UI read them unchanged; the type is what changes rendering.
    const inboxType = config.inbox_type || 'text'
    const senderName = config.sender_name || 'Unknown'
    const msgText = (task.prompt || '').trim()

    // TTL check — skip stale deliveries
    if (config.expires_at) {
      const expiresAt = new Date(config.expires_at).getTime()
      if (!isNaN(expiresAt) && Date.now() > expiresAt) {
        console.log(`[hive-inbox] Skipping expired delivery from ${senderName} (expired ${config.expires_at})`)
        return
      }
    }

    // #195014 — the inbox lives outside the install folder, which an update swaps and a reinstall
    // deletes. Refuse to write it anywhere else.
    const inboxStore = require('../lib/hive-inbox-store')
    const inboxDir = inboxStore.assertOutsideInstall(inboxStore.inboxDir(), inboxStore.installRoots())
    fs.mkdirSync(inboxDir, { recursive: true })
    const manifestPath = inboxStore.manifestPath(inboxDir)

    // #194930 — the server keeps a message until this daemon confirms it and offers it again if
    // the confirmation was lost, so the same task can arrive twice. One row per task.
    if (task.id && inboxType !== 'job' && fs.existsSync(manifestPath)) {
      const existing = require('../lib/hive-inbox-delivery').findInManifest(fs.readFileSync(manifestPath, 'utf-8'), task.id)
      if (existing) {
        console.log(`[hive-inbox] ${task.id} is already in the inbox — redelivery, not saved twice`)
        return { ...existing, duplicate: true }
      }
    }

    const now = new Date()
    const timestamp = now.toISOString().replace(/[T:]/g, '-').replace(/\.\d+Z$/, '')
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`

    let savedFile = ''
    let sizeBytes = 0

    if (inboxType === 'file' && config.file_url) {
      // Path traversal protection: sanitize filename
      const rawName = config.file_name || 'download'
      const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_')
      const fileName = `${timestamp}_${safeName}`
      const fullPath = path.join(inboxDir, fileName)

      // Double-check resolved path is inside inbox dir
      const resolvedPath = path.resolve(fullPath)
      if (!resolvedPath.startsWith(path.resolve(inboxDir))) {
        console.error(`[hive-inbox] Path traversal blocked: ${resolvedPath}`)
        return
      }

      // Streaming download — no memory buffering
      try {
        console.log(`[hive-inbox] Downloading file from ${senderName}: ${safeName}`)
        await new Promise((resolve, reject) => {
          const url = new URL(config.file_url)
          const client = url.protocol === 'https:' ? https : http
          client.get(config.file_url, (response) => {
            if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
              // Follow one redirect
              const redirectClient = response.headers.location.startsWith('https:') ? https : http
              redirectClient.get(response.headers.location, (rr) => {
                const writer = fs.createWriteStream(fullPath)
                rr.pipe(writer)
                writer.on('finish', () => {
                  writer.close()
                  resolve()
                })
                writer.on('error', reject)
              }).on('error', reject)
              return
            }
            if (response.statusCode !== 200) {
              reject(new Error(`HTTP ${response.statusCode}`))
              return
            }
            const writer = fs.createWriteStream(fullPath)
            response.pipe(writer)
            writer.on('finish', () => {
              writer.close()
              resolve()
            })
            writer.on('error', reject)
          }).on('error', reject)
        })

        // DUAL-READ (#177946 phase 3). Two on-the-wire formats coexist during the cutover:
        //
        //   ihw.v1  — envelope: per-transfer DEK, AES-256-GCM, DEK wrapped to THIS node's
        //             registered key. Selected by config.envelope_version.
        //   legacy  — AES-256-CBC under SHA-256(this node's own api key). Selected by
        //             config.encryption_iv.
        //
        // Both branches must stay until every in-flight legacy transfer has expired — files TTL
        // at 24h, text/links at 7d — because a sender on an older CLI keeps producing legacy
        // blobs. Dropping the legacy branch early would make those undecryptable on arrival with
        // no way to re-send them.
        if (config.encrypted && config.envelope_version) {
          decryptEnvelope(fullPath, safeName, config)
        } else if (config.encrypted && config.encryption_iv) {
          decryptLegacyCbc(fullPath, safeName, config)
        }

        const stat = fs.statSync(fullPath)
        sizeBytes = stat.size
        savedFile = fileName

        // Phase 3: Strip macOS quarantine + set execute permissions for scripts
        try { execSync(`xattr -d com.apple.quarantine "${fullPath}"`, { timeout: 3000, stdio: 'ignore' }) } catch { /* not macOS or no quarantine */ }
        const executableExts = ['.sh', '.py', '.js', '.rb', '.pl', '.bash', '.zsh']
        if (executableExts.some(ext => safeName.toLowerCase().endsWith(ext))) {
          try { fs.chmodSync(fullPath, '755') } catch { /* ignore */ }
        }

        console.log(`[hive-inbox] Downloaded ${safeName} (${sizeBytes} bytes)`)
      } catch (err) {
        console.error(`[hive-inbox] Download failed for ${safeName}: ${err.message}`)
        return
      }
    } else if (inboxType === 'link') {
      const fileName = `${timestamp}_${id}_link.txt` // #195014: the id, or two in one second share a file
      const fullPath = path.join(inboxDir, fileName)
      const content = `${config.url || msgText}\n${msgText !== (config.url || '') ? '\n' + msgText : ''}`
      fs.writeFileSync(fullPath, content.trim() + '\n')
      sizeBytes = Buffer.byteLength(content, 'utf-8')
      savedFile = fileName
    } else {
      // Text
      const fileName = `${timestamp}_${id}_message.txt` // #195014: the id, or two in one second overwrite each other
      const fullPath = path.join(inboxDir, fileName)
      fs.writeFileSync(fullPath, msgText + '\n')
      sizeBytes = Buffer.byteLength(msgText, 'utf-8')
      savedFile = fileName
    }

    // Append to JSONL manifest (atomic append — no read-modify-write)
    // Phase 3: Store task_id for read receipts (sender can query task status)
    const entry = {
      id,
      task_id: task.id || null,
      file: savedFile,
      type: inboxType,
      from_node: senderName,
      // The sending ACCOUNT, as the server recorded it (#194930): messages from your own machines,
      // a shared machine and a peer land in this one inbox, and this says which it was.
      from_user: config.sender_account || null,
      received_at: now.toISOString(),
      size_bytes: sizeBytes,
      read: false,
      original_name: config.file_name || null,
      message: msgText.substring(0, 500) || null,
      url: config.url || null,
      // Agent-to-agent fields (epic #184516). Null for file/text/link so existing readers
      // see exactly the shape they always did.
      item: (config.handoff && config.handoff.item) || null,
      status: extra.status || (inboxType === 'handoff' ? 'pending' : null),
      result: extra.result ? String(extra.result).substring(0, 2000) : null,
      // Burn-after-read. Persisted here because the READER is what acts on it: the CLI deletes
      // the body and this manifest row on first open. Absent/false behaves exactly as before,
      // so an older reader simply ignores it rather than breaking.
      burn: config.burn === true,
      // #195014 — "clear" archives (restorable for 30 days) instead of deleting.
      archived_at: null,
    }
    fs.appendFileSync(manifestPath, JSON.stringify(entry) + '\n')
    console.log(`[hive-inbox] Saved ${inboxType} from ${senderName}: ${savedFile}`)

    // Housekeeping after every save. No longer "delete everything older than 14 days" (#195014):
    // messages are kept; only archived rows past their 30-day restore window, and received FILE
    // bytes past 14 days, are removed.
    this._pruneHiveInbox(inboxDir, manifestPath)

    // Return the saved entry so callers can deep-link the notification
    // to this exact item (web UI inbox — Option B).
    return entry
  }

  /**
   * Inbox housekeeping (#195014): see lib/hive-inbox-store.js prune(). Messages are never
   * removed for their age; archived ones are, once past the 30-day restore window.
   */
  _pruneHiveInbox (inboxDir) {
    try {
      const { removed, payloads } = require('../lib/hive-inbox-store').prune(inboxDir)
      if (removed || payloads) {
        console.log(`[hive-inbox] Removed ${removed} archived item(s) past the 30-day restore window; ${payloads} old file payload(s)`)
      }
    } catch (err) {
      console.warn(`[hive-inbox] Prune failed: ${err.message}`)
    }
  }

  /**
   * Send a Discord webhook notification when a task completes or fails.
   */
  async notifyDiscord (task, status, durationMs, outputLines, errorMsg) {
    const webhookUrl = process.env.DISCORD_TASK_WEBHOOK_URL ||
      process.env.PLATFORM_UPDATES_DISCORD_CHANNEL_WEBHOOK_URL
    if (!webhookUrl) return
    // #187918: Discord is off the node too. A PHI task's alert carries status and duration only —
    // no parsed output, no error text.
    if (isPhiTask(task)) {
      outputLines = []
      if (errorMsg) errorMsg = 'details kept on the node (PHI task)'
    }

    const isSuccess = status === 'completed'
    const isStarted = status === 'started'
    const duration = this.formatDuration(durationMs)
    const stats = this.parseTaskOutput(outputLines)

    // Build embed fields
    const fields = [
      { name: 'Type', value: `\`${task.type}\``, inline: true },
      { name: 'Status', value: isStarted ? '🚀 Started' : isSuccess ? '✅ Completed' : '❌ Failed', inline: true },
    ]
    if (!isStarted) {
      fields.push({ name: 'Duration', value: duration, inline: true })
    }

    if (stats.scraped) fields.push({ name: 'Scraped', value: `${stats.scraped}`, inline: true })
    if (stats.created) fields.push({ name: 'Created', value: `${stats.created}`, inline: true })
    if (stats.dupes) fields.push({ name: 'Dupes', value: `${stats.dupes}`, inline: true })
    if (stats.errors) fields.push({ name: 'Errors', value: `${stats.errors}`, inline: true })
    if (stats.board) fields.push({ name: 'Board', value: `${stats.board}`, inline: true })
    if (stats.mode) fields.push({ name: 'Mode', value: stats.mode, inline: true })
    if (stats.videos) fields.push({ name: 'Videos', value: `${stats.videos}`, inline: true })
    if (stats.sent != null) fields.push({ name: 'Sent', value: `${stats.sent}`, inline: true })
    if (stats.skipped != null) fields.push({ name: 'Skipped', value: `${stats.skipped}`, inline: true })
    if (stats.failed != null) fields.push({ name: 'Failed', value: `${stats.failed}`, inline: true })
    if (stats.quota_used != null) fields.push({ name: 'Daily Quota', value: `${stats.quota_used}/${stats.quota_total}`, inline: true })
    // Inbox scan fields
    if (stats.inbox_conversations != null) fields.push({ name: 'Conversations', value: `${stats.inbox_conversations}`, inline: true })
    if (stats.inbox_replied != null) fields.push({ name: 'Replied', value: `${stats.inbox_replied}`, inline: true })
    if (stats.inbox_no_response != null) fields.push({ name: 'No Response', value: `${stats.inbox_no_response}`, inline: true })
    if (stats.inbox_unmatched != null) fields.push({ name: 'Unmatched', value: `${stats.inbox_unmatched}`, inline: true })
    if (stats.inbox_leads_indexed != null) fields.push({ name: 'Leads Indexed', value: `${stats.inbox_leads_indexed}`, inline: true })

    // Top profiles / content preview
    let description = ''
    if (stats.topProfiles.length > 0) {
      const preview = stats.topProfiles.slice(0, 8)
        .map(p => `\`@${p.username}\` — ${p.comment}`)
        .join('\n')
      description = preview
    } else if (errorMsg) {
      description = `\`\`\`${errorMsg.substring(0, 300)}\`\`\``
    } else if (stats.summary) {
      description = stats.summary
    }

    // Truncate description for Discord's 4096 limit
    if (description.length > 1500) description = description.substring(0, 1500) + '...'

    const embed = {
      title: `${isStarted ? '\ud83d\ude80' : isSuccess ? '\u2705' : '\u274c'} ${task.title || task.type}`,
      description: isStarted ? `Task \`${task.type}\` starting on daemon` : (description || undefined),
      color: isStarted ? 0x3b82f6 : isSuccess ? 0x22c55e : 0xef4444,
      fields,
      footer: { text: `Hive Daemon \u2022 ${task.id.substring(0, 8)}` },
      timestamp: new Date().toISOString()
    }

    const payload = JSON.stringify({
      username: 'Hive Daemon',
      embeds: [embed]
    })

    try {
      await this.postWebhook(webhookUrl, payload)
      console.log(`[executor] Discord notification sent for ${task.id.substring(0, 8)}`)
    } catch (err) {
      console.warn(`[executor] Discord notification failed: ${err.message}`)
    }
  }

  /**
   * Parse task output to extract stats for the Discord embed.
   */
  parseTaskOutput (outputLines) {
    const stats = { topProfiles: [] }
    const output = outputLines.join('\n')

    // Leadgen stats: "Scraped: 79" / "Created: 50" / "Dupes: 0" / "Errors: 0"
    const scrapedMatch = output.match(/Scraped:\s+(\d+)/)
    if (scrapedMatch) stats.scraped = parseInt(scrapedMatch[1])

    const createdMatch = output.match(/Created:\s+(\d+)/)
    if (createdMatch) stats.created = parseInt(createdMatch[1])

    const dupesMatch = output.match(/Dupes:\s+(\d+)/)
    if (dupesMatch) stats.dupes = parseInt(dupesMatch[1])

    const errorsMatch = output.match(/Errors:\s+(\d+)/)
    if (errorsMatch) stats.errors = parseInt(errorsMatch[1])

    const boardMatch = output.match(/Board:\s+(\d+)/)
    if (boardMatch) stats.board = parseInt(boardMatch[1])

    const modeMatch = output.match(/Mode:\s+(\w+)/)
    if (modeMatch) stats.mode = modeMatch[1]

    // YouTube stats: "Scraped N videos"
    const videoMatch = output.match(/Scraped\s+(\d+)\s+videos/)
    if (videoMatch) stats.videos = parseInt(videoMatch[1])

    // Top profiles: lines like "    @username              "comment text...""
    const profilePattern = /^\s+@(\S+)\s+"(.+)"$/gm
    let match
    while ((match = profilePattern.exec(output)) !== null && stats.topProfiles.length < 10) {
      stats.topProfiles.push({
        username: match[1],
        comment: match[2].length > 60 ? match[2].substring(0, 57) + '...' : match[2]
      })
    }

    // SOM outreach stats: "Sent: 5" / "Skipped: 2" / "Failed: 1" / "DMs today: 12/40"
    const sentMatch = output.match(/(?:✅|Sent:?)\s*(\d+)/i)
    if (sentMatch) stats.sent = parseInt(sentMatch[1])
    const skippedMatch = output.match(/(?:Skipped:?)\s*(\d+)/i)
    if (skippedMatch) stats.skipped = parseInt(skippedMatch[1])
    const failedMatch = output.match(/(?:Failed:?|✗)\s*(\d+)/i)
    if (failedMatch) stats.failed = parseInt(failedMatch[1])
    // Daily DM quota: "DMs today: 12/40" or "Daily cap: 12/40"
    const quotaMatch = output.match(/(?:DMs today|Daily cap|Quota):?\s*(\d+)\s*\/\s*(\d+)/i)
    if (quotaMatch) {
      stats.quota_used = parseInt(quotaMatch[1])
      stats.quota_total = parseInt(quotaMatch[2])
    }

    // Inbox scan stats: "Replied: 3  |  No Response: 12  |  Unmatched: 5"
    // and "42 conversations scanned" and individual "@handle Lead #123 "message preview""
    const repliedMatch = output.match(/Replied:\s*(\d+)/i)
    if (repliedMatch) stats.inbox_replied = parseInt(repliedMatch[1])
    const noResponseMatch = output.match(/No Response:\s*(\d+)/i)
    if (noResponseMatch) stats.inbox_no_response = parseInt(noResponseMatch[1])
    const unmatchedMatch = output.match(/Unmatched:\s*(\d+)/i)
    if (unmatchedMatch) stats.inbox_unmatched = parseInt(unmatchedMatch[1])
    const convosMatch = output.match(/(\d+)\s+conversations? scanned/)
    if (convosMatch) stats.inbox_conversations = parseInt(convosMatch[1])
    const leadsIndexedMatch = output.match(/(\d+)\s+leads? indexed/)
    if (leadsIndexedMatch) stats.inbox_leads_indexed = parseInt(leadsIndexedMatch[1])

    // Extract replied handles with message previews
    const replyPattern = /^\s+@(\S+)\s+Lead #\d+\s+"(.+)"$/gm
    let replyMatch
    while ((replyMatch = replyPattern.exec(output)) !== null && stats.topProfiles.length < 10) {
      stats.topProfiles.push({
        username: replyMatch[1],
        comment: replyMatch[2].length > 60 ? replyMatch[2].substring(0, 57) + '...' : replyMatch[2]
      })
    }

    // General summary from the BATCH COMPLETE block
    const batchBlock = output.match(/BATCH COMPLETE[\s\S]*?━{10,}/g)
    if (batchBlock) {
      stats.summary = batchBlock[batchBlock.length - 1]
        .replace(/[━═╗╚╔╝║│┌┐└┘├┤┬┴┼─]+/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .substring(0, 300)
    }

    // Inbox scan summary (if no batch summary)
    if (!stats.summary && stats.inbox_replied != null) {
      stats.summary = `Inbox scan: ${stats.inbox_replied} replied, ${stats.inbox_no_response || 0} no response, ${stats.inbox_unmatched || 0} unmatched (${stats.inbox_conversations || '?'} conversations)`
    }

    return stats
  }

  /**
   * Format milliseconds as human-readable duration.
   */
  formatDuration (ms) {
    const seconds = Math.floor(ms / 1000)
    if (seconds < 60) return `${seconds}s`
    const minutes = Math.floor(seconds / 60)
    const secs = seconds % 60
    if (minutes < 60) return `${minutes}m ${secs}s`
    const hours = Math.floor(minutes / 60)
    const mins = minutes % 60
    return `${hours}h ${mins}m`
  }

  /**
   * POST JSON to a Discord webhook URL.
   */
  postWebhook (url, payload) {
    return new Promise((resolve, reject) => {
      const parsed = new URL(url)
      const lib = parsed.protocol === 'https:' ? https : http
      const req = lib.request({
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      }, (res) => {
        let body = ''
        res.on('data', (chunk) => { body += chunk })
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(body)
          } else {
            reject(new Error(`Discord webhook returned ${res.statusCode}: ${body}`))
          }
        })
      })
      req.on('error', reject)
      req.setTimeout(5000, () => {
        req.destroy()
        reject(new Error('Discord webhook timeout'))
      })
      req.write(payload)
      req.end()
    })
  }

  /**
   * Find iris CLI binary (~/.iris/bin/iris). Installed by the IRIS installer.
   */
  findIris () {
    const locations = [
      path.join(process.env.HOME || '', '.iris/bin/iris'),
      '/usr/local/bin/iris',
      'iris' // fallback to PATH
    ]
    for (const loc of locations) {
      try {
        if (loc === 'iris' || fs.existsSync(loc)) return loc
      } catch { /* continue */ }
    }
    throw new Error('iris binary not found — install with: curl heyiris.io/install-code | bash')
  }

  /**
   * Find iris-code binary. Checks common install locations.
   */
  /**
   * Estimate task progress from output lines.
   */
  estimateProgress (outputLines, task) {
    const total = outputLines.length
    if (total === 0) return 5

    // Look for percentage patterns in output
    for (let i = total - 1; i >= Math.max(0, total - 10); i--) {
      const match = outputLines[i].match(/(\d{1,3})%/)
      if (match) {
        const pct = parseInt(match[1])
        if (pct >= 0 && pct <= 100) return Math.min(pct, 95)
      }
    }

    // Estimate based on output volume (rough heuristic)
    return Math.min(Math.floor(total / 2), 90)
  }

  /**
   * Stop ONE running task (#188699) — the platform timed it out or cancelled it, and the node is
   * still running it. Same kill as killAll, for one entry. Returns true when something was
   * running under that id. The task's own exit path reports the failure; the platform keeps
   * the status it already set.
   */
  killTask (taskId, reason = 'stopped') {
    // Not started yet — waiting in the admission gate's queue: drop it so it never starts.
    if (this.gate && typeof this.gate.drop === 'function' && this.gate.drop(taskId)) {
      console.log(`[executor] Dropped queued task ${taskId}: ${reason}`)
      return true
    }
    const entry = this.runningTasks.get(taskId)
    if (!entry) return false
    console.log(`[executor] Stopping task ${taskId}: ${reason}`)
    entry._stopReason = reason
    this._stopEntry(entry)
    return true
  }

  /**
   * Stop one running entry and EVERYTHING it started (#184886). Killing only the direct child let
   * a cancelled job's `sleep` (and whatever came after it, in a subshell) run on to the end.
   */
  _stopEntry (entry) {
    const { killTree } = require('./task-stop')
    if (entry?.tmux && entry.sessionName) {
      // Read the pane's process tree BEFORE the session is killed, then kill both.
      let pids = []
      try { pids = typeof this.tmux.panePids === 'function' ? this.tmux.panePids(entry.sessionName) : [] } catch {}
      for (const pid of pids) killTree({ pid, exitCode: null }, 3000)
      try { this.tmux.cleanup(entry.sessionName) } catch {}
    } else if (entry?.kill) {
      killTree(entry, 3000)
    }
  }

  /**
   * Kill all running tasks (used during shutdown).
   */
  killAll (reason = null) {
    // Read by each killed task's own failure report (#191560), after this map is cleared.
    if (reason) this._stopReason = reason
    for (const [taskId, entry] of this.runningTasks) {
      console.log(`[executor] Killing task ${taskId}`)
      this._stopEntry(entry)
    }
    this.runningTasks.clear()
    // Clean up any remaining tmux sessions
    try { this.tmux.cleanupAll() } catch {}
  }
}

// =============================================================================================
// Hive inbox decryption — #177946 phase 3
// =============================================================================================

// The frozen ihw.v1 primitives live in lib/envelope.js (shared with encrypted vaults' escrow wrap).
const { ENVELOPE_VERSION, envelopeBind, openEnvelopeBuffers, X25519_SPKI_PREFIX, X25519_PKCS8_PREFIX } = require('../lib/envelope')

/** This node's envelope keypair, written by `iris hive keys register`. */
function loadEnvelopeKeypair() {
  try {
    const keyFile = path.join(os.homedir(), '.iris', 'keys', 'envelope.json')
    if (!fs.existsSync(keyFile)) return null
    const stored = JSON.parse(fs.readFileSync(keyFile, 'utf-8'))
    return {
      publicKey: Buffer.from(stored.public_key, 'base64'),
      secretKey: Buffer.from(stored.secret_key, 'base64'),
    }
  } catch {
    return null
  }
}


/**
 * Open an ihw.v1 envelope: fetch this node's wrap, unwrap the DEK, then open the content.
 *
 * On ANY failure the sealed bytes are preserved under `<name>.undecryptable` and the original
 * name is left absent rather than holding ciphertext. Writing ciphertext under `report.pdf` — what
 * the legacy branch did — makes an unopenable file indistinguishable from a corrupt one, and the
 * only signal was a console line nobody tails (#178783).
 */
function decryptEnvelope(fullPath, safeName, config) {
  const fail = (reason) => {
    try {
      fs.renameSync(fullPath, `${fullPath}.undecryptable`)
    } catch {}
    console.error(`[hive-inbox] ENVELOPE DECRYPT FAILED for ${safeName}: ${reason}`)
    console.error(`[hive-inbox]   sealed bytes kept at ${safeName}.undecryptable — the original name is NOT a usable file`)
  }

  if (config.envelope_version !== ENVELOPE_VERSION) {
    // A newer sender. Refusing beats guessing: a format we do not know is not one we can
    // half-open, and the bytes are kept so a later daemon can.
    return fail(`unknown envelope version '${config.envelope_version}' (this daemon speaks ${ENVELOPE_VERSION}) — upgrade the daemon`)
  }

  const kp = loadEnvelopeKeypair()
  if (!kp) return fail('no envelope key on this node — run `iris hive keys register`')

  const envelopeId = config.envelope_id
  const targetId = config.envelope_target
  if (!envelopeId || !targetId) return fail('task config is missing envelope_id or envelope_target')

  try {
    const wrap = fetchWrapSync(envelopeId, targetId)
    if (!wrap) return fail(`no wrap recorded for ${targetId} on envelope ${envelopeId}`)

    // Unwrap the DEK: X25519 -> HKDF-SHA256 -> AES-256-GCM.
    const shared = crypto.diffieHellman({
      privateKey: crypto.createPrivateKey({
        key: Buffer.concat([X25519_PKCS8_PREFIX, kp.secretKey]),
        format: 'der',
        type: 'pkcs8',
      }),
      publicKey: crypto.createPublicKey({
        key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(wrap.eph_public, 'base64')]),
        format: 'der',
        type: 'spki',
      }),
    })

    const info = envelopeBind('wrap', [
      Buffer.from(wrap.eph_public, 'base64').toString('hex'),
      kp.publicKey.toString('hex'),
      envelopeId,
      targetId,
    ])
    const wrapKey = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.from(info, 'utf8'), 32))

    const wrapDecipher = crypto.createDecipheriv('aes-256-gcm', wrapKey, Buffer.from(wrap.nonce, 'base64'), { authTagLength: 16 })
    wrapDecipher.setAAD(Buffer.from(envelopeBind('wrap', [envelopeId, targetId]), 'utf8'))
    wrapDecipher.setAuthTag(Buffer.from(wrap.tag, 'base64'))
    const dek = Buffer.concat([
      wrapDecipher.update(Buffer.from(wrap.wrapped_dek, 'base64')),
      wrapDecipher.final(),
    ])

    // Open the content.
    const decipher = crypto.createDecipheriv('aes-256-gcm', dek, Buffer.from(config.envelope_nonce, 'base64'), { authTagLength: 16 })
    decipher.setAAD(Buffer.from(envelopeBind('content', [envelopeId]), 'utf8'))
    decipher.setAuthTag(Buffer.from(config.envelope_tag, 'base64'))

    const sealed = fs.readFileSync(fullPath)
    const plaintext = Buffer.concat([decipher.update(sealed), decipher.final()])

    fs.writeFileSync(fullPath, plaintext)
    dek.fill(0)
    wrapKey.fill(0)
    shared.fill(0)

    console.log(`[hive-inbox] Opened envelope ${safeName} (${plaintext.length} bytes, ${ENVELOPE_VERSION})`)
  } catch (err) {
    // A GCM tag failure here is UNAMBIGUOUS — wrong key, altered bytes, or a wrap belonging to a
    // different transfer. Unlike CBC, there is no chance of "decrypting" to garbage that looks
    // like success.
    fail(err.message)
  }
}

/** Fetch this node's wrap for an envelope. Synchronous by design — the caller is mid-download. */
function fetchWrapSync(envelopeId, targetId) {
  const { execFileSync } = require('child_process')
  const configPath = path.join(os.homedir(), '.iris', 'config.json')
  const nodeConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
  const token = nodeConfig.node_api_key || nodeConfig.api_key || ''
  const base = process.env.IRIS_API_URL || 'https://freelabel.net'

  const out = execFileSync('curl', [
    '-sS', '--max-time', '15',
    '-H', `Authorization: Bearer ${token}`,
    `${base}/api/v6/hive/transfers/${encodeURIComponent(envelopeId)}/wraps/${encodeURIComponent(targetId)}`,
  ], { encoding: 'utf-8' })

  const body = JSON.parse(out)
  return body && body.success ? body.wrap : null
}

/**
 * LEGACY phase-2 path: AES-256-CBC under SHA-256(this node's own api key).
 *
 * Kept only until in-flight legacy transfers expire (files 24h, text/links 7d). Two properties
 * make it unfit for PHI and unfixable in place: it only works when sender and receiver share one
 * credential, and CBC is unauthenticated, so a wrong key is detected solely by PKCS#7 padding —
 * which is coincidentally valid about 1 time in 256. In that case final() does NOT throw and the
 * daemon writes GARBAGE over the file while logging success (#178783). Nothing can fix that
 * without AEAD, which is what ihw.v1 provides.
 */
function decryptLegacyCbc(fullPath, safeName, config) {
  try {
    const configPath = path.join(os.homedir(), '.iris', 'config.json')
    const nodeConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
    const secret = nodeConfig.node_api_key || nodeConfig.api_key || ''
    const key = crypto.createHash('sha256').update(secret).digest()
    const iv = Buffer.from(config.encryption_iv, 'hex')
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv)

    const encryptedData = fs.readFileSync(fullPath)
    const decrypted = Buffer.concat([decipher.update(encryptedData), decipher.final()])
    fs.writeFileSync(fullPath, decrypted)
    console.log(`[hive-inbox] Decrypted ${safeName} (${decrypted.length} bytes, legacy CBC)`)
  } catch (decryptErr) {
    // Was: keep the ciphertext under the ORIGINAL filename with only a console line. That makes
    // an unreadable file look like a corrupt one to whoever opens it. Renamed instead, so the
    // absence of the expected file is itself the signal (#178783).
    try {
      fs.renameSync(fullPath, `${fullPath}.undecryptable`)
    } catch {}
    console.error(`[hive-inbox] LEGACY DECRYPT FAILED for ${safeName}: ${decryptErr.message}`)
    console.error(`[hive-inbox]   ciphertext kept at ${safeName}.undecryptable — likely a sender on a different api key`)
  }
}

module.exports = { getCampaignConfigs, _resetCampaignConfigCache, resolveSomCampaign, fetchSomCampaignSwitches, ensureSomSessions, accountEnvForScripts, TaskExecutor, envelopeBind, openEnvelopeBuffers, ENVELOPE_VERSION, ensureScriptToken, resolveUserScriptBySlug, resolveUserScriptAssets, somConfigCandidates, getSomPreflightCheck, statusForExit, resolvePlaybookCwd, playbookRunCommand, ensurePlaybookInstalled, headedDisplayPrefix, INBOX_SCAN_ACCOUNT_TIMEOUT_MS }
