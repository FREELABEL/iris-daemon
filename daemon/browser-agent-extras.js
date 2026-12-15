// `iris hive browser read|shot|steps|tabs` (#196662 B1) — what the browser_agent lane adds for it.
//
// The lane runs agent-browser command lines and hands back their text. Three things the command
// needs could not be done from the caller's side, so they live here, next to the lane:
//
//   1. A SAVED SIGN-IN BY SITE NAME. `--as x` must find the X sign-in on THIS machine without the
//      caller knowing its home directory. Looked up, in order:
//        a. the vault session the executor already fetched for config.bloq_id + config.platform
//           (it lands in task.config.env_vars.BROWSER_SESSION_FILE — the lane used to read only
//           process.env, so a vault sign-in never reached it);
//        b. the daemon's own BROWSER_SESSION_FILE, or an explicit config.session_file (unchanged);
//        c. ~/.iris/sessions/<name>.json for the site's known names (x → x.json, twitter.json).
//      The site name is checked against a strict pattern first, so it can never walk out of
//      ~/.iris/sessions.
//
//   2. A SCREENSHOT THAT COMES BACK. agent-browser writes a file on this machine. A page nobody
//      signed in to goes to the CDN (the render-check route). A page that may be signed in —
//      a sign-in was used, the site is one people sign in to, or the caller asked — NEVER goes
//      to the public CDN: it rides back inside this task's own result, which only its owner can
//      read, and the caller saves it locally. A PHI task sends neither.
//
//   3. A LABEL A PERSON RECOGNISES on the macOS job notice: "Browser: read x.com".

const fs = require('fs')
const path = require('path')
const os = require('os')

// Sites with more than one name. Everything else is its own name (and its domain).
const ALIASES = {
  x: ['x', 'twitter', 'x.com', 'twitter.com'],
  instagram: ['instagram', 'ig', 'instagram.com'],
  linkedin: ['linkedin', 'linkedin.com'],
  youtube: ['youtube', 'youtube.com', 'google'],
  facebook: ['facebook', 'fb', 'facebook.com'],
  whatsapp: ['whatsapp', 'whatsapp.com', 'web.whatsapp.com']
}

const SITE_RE = /^[a-z0-9][a-z0-9.-]{0,62}$/

// Hosts people sign in to. A screenshot of one of these may show an account, so it stays private
// even when no sign-in was asked for (the automation browser keeps cookies between jobs).
const SIGNIN_HOSTS = ['x.com', 'twitter.com', 'instagram.com', 'linkedin.com', 'facebook.com', 'youtube.com',
  'google.com', 'whatsapp.com', 'tiktok.com', 'threads.net', 'reddit.com', 'github.com', 'stripe.com',
  'railway.app', 'railway.com', 'apple.com', 'amazon.com', 'heyiris.io', 'freelabel.net']

/** Every name a site's saved sign-in file may have, or [] for a name that is not a site. */
function sessionNames (site) {
  const s = String(site || '').trim().toLowerCase().replace(/^www\./, '')
  if (!SITE_RE.test(s) || s.includes('..')) return []
  for (const names of Object.values(ALIASES)) if (names.includes(s)) return names.slice()
  return [s]
}

function onSignInHost (url) {
  let host
  try { host = new URL(url).hostname.toLowerCase().replace(/^www\./, '') } catch { return false }
  return SIGNIN_HOSTS.some(h => host === h || host.endsWith('.' + h))
}

/**
 * The session file this browser_agent task should seed, and where it came from.
 * `{ file, source }` — source is vault | daemon | config | site | null.
 */
function resolveSession (task, { env = process.env, home = os.homedir(), exists = fs.existsSync } = {}) {
  const config = (task && task.config) || {}
  const vault = config.env_vars && config.env_vars.BROWSER_SESSION_FILE
  if (vault) return { file: vault, source: 'vault' }
  if (env.BROWSER_SESSION_FILE) return { file: env.BROWSER_SESSION_FILE, source: 'daemon' }
  if (config.session_file) return { file: config.session_file, source: 'config' }
  const site = config.hive_browser && config.hive_browser.site
  if (site) {
    const dir = path.join(home, '.iris', 'sessions')
    for (const name of sessionNames(site)) {
      const file = path.join(dir, `${name}.json`)
      // Belt and braces on top of SITE_RE: the file must sit directly in ~/.iris/sessions.
      if (path.dirname(file) !== dir) continue
      if (exists(file)) return { file, source: 'site' }
    }
    return { file: null, source: null, missing: site }
  }
  return { file: null, source: null }
}

/** Where the lane writes the screenshot, and the command line that takes it. */
function screenshotPlan (task, workspaceDir) {
  const hb = task && task.config && task.config.hive_browser
  if (!hb || !hb.screenshot) return null
  const file = path.join(workspaceDir, 'iris-shot.jpg')
  const full = hb.screenshot === 'full' || (hb.screenshot && hb.screenshot.full === true)
  return { file, command: `screenshot ${full ? '--full ' : ''}${JSON.stringify(file)}` }
}

/** Should this screenshot stay out of the public CDN? */
function shotIsPrivate (task, sessionSource) {
  const hb = (task && task.config && task.config.hive_browser) || {}
  if (hb.private === true) return true
  if (sessionSource) return true
  if (hb.site) return true
  return onSignInHost(hb.url || '')
}

const INLINE_MAX = 8 * 1024 * 1024 // bytes of image; base64 is ~4/3 of this

/**
 * The structured part of a browser_agent result: which sign-in was used and the screenshot.
 * `upload(files)` → [{filename,url}] (the task's artifacts endpoint) — injected so tests run offline.
 */
async function collectData (task, { workspaceDir, session, browserSession = null, phi = false, upload, readFile = fs.readFileSync, exists = fs.existsSync } = {}) {
  const hb = (task && task.config && task.config.hive_browser) || null
  if (!hb) return null
  const data = {
    hive_browser: 1,
    session: { site: hb.site || null, source: (session && session.source) || null, missing: (session && session.missing) || null }
  }
  // #196662 B9: which browser session this ran in (its id — never its token).
  if (browserSession && browserSession.id) data.browser_session = { id: browserSession.id, op: browserSession.op, idle_min: browserSession.idle_min }
  // #196736: the node ran it in the visible IRIS browser (an older daemon ignores --watch silently,
  // so the caller can only tell from this).
  if (task._hiveBrowserWatch) data.watch = { browser: task._hiveBrowserWatch.browser || null }
  const plan = screenshotPlan(task, workspaceDir)
  if (!plan) return data
  if (phi) { data.screenshot = { error: 'kept on the machine: this job is inside a patient-data boundary' }; return data }
  if (!exists(plan.file)) { data.screenshot = { error: 'no screenshot was taken (the page did not load?)' }; return data }
  const bytes = readFile(plan.file)
  if (shotIsPrivate(task, session && session.source)) {
    if (bytes.length > INLINE_MAX) {
      data.screenshot = { private: true, error: `screenshot is ${Math.round(bytes.length / 1e6)} MB, over the 8 MB a private screenshot may be — try without --full` }
    } else {
      data.screenshot = { private: true, content_type: 'image/jpeg', base64: bytes.toString('base64') }
    }
    return data
  }
  if (!upload) { data.screenshot = { error: 'no upload route on this machine' }; return data }
  try {
    const urls = await upload([{ filename: 'iris-shot.jpg', content_base64: bytes.toString('base64'), content_type: 'image/jpeg' }])
    const url = urls && urls[0] && urls[0].url
    data.screenshot = url ? { private: false, url } : { error: 'upload returned no address' }
  } catch (e) {
    data.screenshot = { error: `upload failed: ${e.message}` }
  }
  return data
}

/**
 * Cookies need a page, so the seed goes after the FIRST `open` and that open runs again, so the
 * page loads signed in. Commands before it (a marker eval, `tab t2`) run first, unchanged.
 * Returns `commands` itself (same array) when there is nothing to seed or no `open` to borrow.
 */
function seedOrder (commands, preamble) {
  if (!preamble || !preamble.length) return commands
  const i = commands.findIndex(c => /^open\s+/i.test(c || ''))
  if (i < 0) return commands
  return commands.slice(0, i + 1).concat(preamble).concat(commands.slice(i))
}

/** "Browser: read x.com" — what the job notice on a Mac says for one of these jobs. */
function jobLabel (task) {
  const hb = task && task.config && task.config.hive_browser
  if (!hb || !hb.mode) return null
  let host = ''
  try { host = hb.url ? new URL(hb.url).hostname.replace(/^www\./, '') : '' } catch {}
  return `Browser: ${hb.mode}${host ? ' ' + host : ''}${hb.site ? ` (signed in as ${hb.site})` : ''}`
}

const MAX_SITE_NAMES = 50

/**
 * #196662 B10: which sites this machine holds a saved sign-in for — NAMES ONLY, from the file names
 * in ~/.iris/sessions (the folder `iris hive browser import|login` and `--as` use). Never opens a
 * file, never reports a cookie. Aliases fold to one name (twitter.json → x), so the hub can steer
 * `--node auto --as x` to a machine that has it. At most MAX_SITE_NAMES, sorted.
 */
function savedSiteNames ({ home = os.homedir(), readdir = fs.readdirSync } = {}) {
  let files
  try { files = readdir(path.join(home, '.iris', 'sessions')) } catch { return [] }
  const out = new Set()
  for (const f of files) {
    const m = /^(.+)\.json$/i.exec(String(f))
    if (!m) continue
    const names = sessionNames(m[1])
    if (!names.length) continue
    let site = names[0]
    for (const [canon, list] of Object.entries(ALIASES)) if (list.includes(site)) site = canon
    out.add(site)
  }
  return [...out].sort().slice(0, MAX_SITE_NAMES)
}

module.exports = { savedSiteNames, MAX_SITE_NAMES, seedOrder, sessionNames, onSignInHost, resolveSession, screenshotPlan, shotIsPrivate, collectData, jobLabel, INLINE_MAX }
