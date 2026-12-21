'use strict'

/**
 * Computer control: the owner's rules, read on every step (#196911, CU-10 of epic #196363, ADR-04).
 *
 * IRIS Desktop › Settings › Computer control writes ~/.iris/computer-control.json. When that file
 * exists on THIS machine, every computer_use step is checked against it before it runs, and every
 * decision is appended to ~/.iris/computer-control.log.jsonl, which the same Settings tab shows.
 * The file is read on every step and never cached, so a flip to Never, or Stop, applies to the very
 * next step of a task that is already running.
 *
 * When the file does NOT exist, nothing changes: machines that never opened the tab (rented Linux
 * desktops, CI) behave exactly as before.
 *
 * Why here: the pause before irreversible steps (ADR-02) was client-side — `iris computer` asks
 * y/N, but an MCP agent can pass `confirmed: true` itself. On a machine with the rules file, an
 * irreversible step is refused here whatever the caller claims; only the owner can change that.
 *
 * Schema and the decision are the same as iris-opencode packages/opencode/src/iris/computer-control.ts
 * (the Desktop side). Keep the two in step; both test the same cases.
 *
 *   { "version": 1, "enabled": false,
 *     "callers": { "chat": true, "cli": false, "hive": false, "mcp": { "<client>": false } },
 *     "apps": { "1Password": "never", "TextEdit": "allow" }, "defaultApp": "ask",
 *     "pauseIrreversible": true }
 *
 * Activity line: { at, caller, callerName?, app, verb, allowed, reason? }
 */

const fs = require('fs')
const os = require('os')
const path = require('path')

const RULES = new Set(['ask', 'allow', 'never'])
const STARTS_AS_NEVER = ['1Password', 'Bitwarden', 'Dashlane', 'LastPass', 'Keychain Access', 'Passwords',
  'System Settings', 'System Preferences', 'Terminal', 'iTerm2']
const SETTINGS = 'IRIS › Settings › Computer control'

function controlDir (env = process.env) {
  return env.IRIS_COMPUTER_CONTROL_DIR || path.join(os.homedir(), '.iris')
}
const rulesFile = (env) => path.join(controlDir(env), 'computer-control.json')
const activityFile = (env) => path.join(controlDir(env), 'computer-control.log.jsonl')

function defaultRules () {
  return {
    version: 1,
    enabled: false,
    callers: { chat: true, cli: false, hive: false, mcp: {} },
    apps: Object.fromEntries(STARTS_AS_NEVER.map(a => [a, 'never'])),
    defaultApp: 'ask',
    pauseIrreversible: true
  }
}

/** Field by field: a bad field takes its default, never "on". */
function normalizeRules (raw) {
  const d = defaultRules()
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const c = r.callers && typeof r.callers === 'object' ? r.callers : {}
  const b = (v, def) => typeof v === 'boolean' ? v : def
  const mcp = {}
  if (c.mcp && typeof c.mcp === 'object' && !Array.isArray(c.mcp)) {
    for (const [k, v] of Object.entries(c.mcp)) if (k.trim() && typeof v === 'boolean') mcp[k.trim()] = v
  }
  let apps = d.apps
  if (r.apps && typeof r.apps === 'object' && !Array.isArray(r.apps)) {
    apps = {}
    for (const [k, v] of Object.entries(r.apps)) if (k.trim() && RULES.has(v)) apps[k.trim()] = v
  }
  return {
    version: 1,
    enabled: b(r.enabled, d.enabled),
    callers: { chat: b(c.chat, true), cli: b(c.cli, false), hive: b(c.hive, false), mcp },
    apps,
    defaultApp: RULES.has(r.defaultApp) ? r.defaultApp : d.defaultApp,
    pauseIrreversible: true
  }
}

/** { exists, unreadable, rules }. No file → exists:false (no enforcement). Not JSON → unreadable. */
function readRules (env = process.env) {
  let text
  try { text = fs.readFileSync(rulesFile(env), 'utf8') } catch { return { exists: false, unreadable: false, rules: defaultRules() } }
  try { return { exists: true, unreadable: false, rules: normalizeRules(JSON.parse(text)) } } catch { return { exists: true, unreadable: true, rules: defaultRules() } }
}

function ruleFor (rules, app) {
  if (!app) return rules.defaultApp
  const a = String(app).trim().toLowerCase()
  for (const [k, v] of Object.entries(rules.apps)) if (k.toLowerCase() === a) return v
  return rules.defaultApp
}

function callerAllowed (rules, caller, name) {
  if (caller === 'mcp') return Boolean(name && rules.callers.mcp[String(name).trim()] === true)
  return rules.callers[caller] === true
}

const CALLER_WORDS = { chat: 'the chat in IRIS', cli: 'iris on this computer', hive: 'other computers through Hive', mcp: 'this AI app' }

/** The one rule: off, then who is asking, then Never, then irreversible, then Ask. */
function decide (rules, req) {
  if (!rules.enabled) return { decision: 'refuse', reason: `Computer control is turned off on this computer. The owner can turn it on in ${SETTINGS}.` }
  if (!callerAllowed(rules, req.caller, req.callerName)) {
    const who = req.caller === 'mcp' ? `the AI app "${req.callerName || 'unknown'}"` : CALLER_WORDS[req.caller] || 'this caller'
    return { decision: 'refuse', reason: `The owner has not allowed ${who} to control this computer (${SETTINGS}).` }
  }
  const rule = ruleFor(rules, req.app)
  const app = req.app ? `"${req.app}"` : 'this app'
  if (rule === 'never') return { decision: 'refuse', reason: `The owner has set ${app} to Never. IRIS will not touch it.` }
  if (req.irreversible) return { decision: 'ask', reason: "This step can send, save, close or delete something, so it waits for the owner's OK." }
  if (rule === 'ask' && !req.readOnly) return { decision: 'ask', reason: `The owner has set ${app} to Ask, so each action waits for their OK.` }
  return { decision: 'allow', reason: rule === 'allow' ? `${app} is set to Allow.` : 'Looking only.' }
}

// ── Steps ────────────────────────────────────────────────────────────────────────────────────

/** Tools that only look. A Never app may not even be looked at; an Ask app may. */
const READ_ONLY = new Set(['list_apps', 'list_windows', 'get_window_state', 'get_desktop_state', 'get_screen_size',
  'get_cursor_position', 'verify_state', 'start_session', 'end_session', 'get_session', 'get_session_state'])

// Same list as `iris computer` (iris-opencode computer-remote.ts IRREVERSIBLE_KEYS).
const IRREVERSIBLE_KEYS = new Set(['return', 'enter', 'kp_enter', 'ctrl+return', 'ctrl+enter', 'cmd+return', 'cmd+enter',
  'super+return', 'shift+return', 'ctrl+s', 'cmd+s', 'super+s', 'ctrl+w', 'cmd+w', 'ctrl+q', 'cmd+q', 'super+q', 'alt+f4',
  'delete', 'shift+delete', 'ctrl+delete', 'cmd+backspace', 'ctrl+shift+delete'])

function normaliseKey (k) {
  return String(k || '').split('+').map(p => p.trim().toLowerCase())
    .map(p => p === 'control' ? 'ctrl' : (p === 'command' || p === 'meta') ? 'cmd' : p).join('+')
}

/** Does this step send, submit, save, close, quit or delete? A menu item can be any of those. */
function isIrreversible (tool, args = {}) {
  if (tool === 'press_key') return IRREVERSIBLE_KEYS.has(normaliseKey(args.key))
  if (tool === 'hotkey') return IRREVERSIBLE_KEYS.has(normaliseKey((Array.isArray(args.keys) ? args.keys : []).join('+')))
  if (tool === 'type_text') return /[\r\n]/.test(String(args.text || ''))
  if (tool === 'invoke_menu') return true
  return false
}

/**
 * Which app a step acts on. focus_window names it; a step aimed at a pid is that app; anything
 * else acts on the app in front. `listApps()` is the driver's list_apps; null when it cannot tell,
 * and then the default rule applies.
 */
async function appFor (tool, args = {}, listApps) {
  if (tool === 'focus_window' && typeof args.app === 'string' && args.app.trim()) return args.app.trim()
  if (tool === 'list_apps' || tool === 'get_screen_size' || tool === 'get_cursor_position') return null
  let apps = []
  try {
    const r = await listApps()
    apps = Array.isArray(r && r.apps) ? r.apps : []
  } catch { return null }
  const pid = Number.isInteger(args.pid) ? args.pid : (args.target && Number.isInteger(args.target.pid) ? args.target.pid : null)
  if (pid !== null) {
    const a = apps.find(x => x && x.pid === pid)
    if (a) return a.name || null
  }
  if (tool === 'focus_window' && Number.isInteger(args.window_id)) {
    const a = apps.find(x => x && Array.isArray(x.windows) && x.windows.some(w => w.window_id === args.window_id))
    if (a) return a.name || null
  }
  const front = apps.find(x => x && (x.active === true || x.frontmost === true))
  return front ? (front.name || null) : null
}

const MAX_LOG_BYTES = 512 * 1024

function appendActivity (entry, env = process.env) {
  try {
    fs.mkdirSync(controlDir(env), { recursive: true, mode: 0o700 })
    const file = activityFile(env)
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 })
    if (fs.statSync(file).size > MAX_LOG_BYTES) {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
      fs.writeFileSync(file, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n', { mode: 0o600 })
    }
  } catch { /* the log is for the owner to read; it never decides */ }
}

/**
 * Check one step. Returns null when there is no rules file (no enforcement), else
 * { allowed, decision, reason, app }. Logs the decision. Every computer_use task reaches this
 * node through Hive, so the caller is "hive" (other computers through Hive) whatever the task says:
 * a claim in the task can only NARROW (config.mcp_client must also be allowed), never widen.
 */
async function checkStep ({ tool, args = {}, config = {}, listApps, env = process.env, now = () => new Date() }) {
  const r = readRules(env)
  if (!r.exists) return null
  const mcpClient = typeof config.mcp_client === 'string' && config.mcp_client.trim() ? config.mcp_client.trim() : null
  const callerName = typeof config.origin_node === 'string' ? config.origin_node : null
  let d
  let app = null
  if (r.unreadable) {
    d = { decision: 'refuse', reason: `This computer's computer-control settings can't be read, so nothing runs. The owner can fix it by opening ${SETTINGS}.` }
  } else {
    app = await appFor(tool, args, listApps)
    d = decide(r.rules, { caller: 'hive', callerName, app, irreversible: isIrreversible(tool, args), readOnly: READ_ONLY.has(tool) })
    if (d.decision === 'allow' && mcpClient && !callerAllowed(r.rules, 'mcp', mcpClient)) {
      d = decide(r.rules, { caller: 'mcp', callerName: mcpClient, app })
    }
  }
  const allowed = d.decision === 'allow'
  appendActivity({ at: now().toISOString(), caller: mcpClient ? 'mcp' : 'hive', callerName: mcpClient || callerName, app, verb: tool, allowed, ...(allowed ? {} : { reason: d.reason }) }, env)
  return { allowed, decision: d.decision, reason: d.reason, app }
}

module.exports = { readRules, normalizeRules, defaultRules, decide, ruleFor, isIrreversible, appFor, checkStep, appendActivity, rulesFile, activityFile, READ_ONLY }
