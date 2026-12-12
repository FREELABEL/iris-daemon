'use strict'
// The parts of pages2scrape.js that need no browser and no network (#196154): which posts were
// shared into the chat, which of them are new, which are ours / news / creators, the ledger, the
// profile-visit queue, and the two safety checks (which account may be used, and whether that
// account's browser is already in use). Tested in tests/som-pages2scrape.test.js.

const fs = require('fs')
const path = require('path')

// ── Accounts ────────────────────────────────────────────────────────

// Accounts this tool must never browse with. A constant, not a flag: lifting it is a reviewed
// change. @heyiris.io is DM-restricted (more automation risks the account); @thediscoverpage_ is
// inside an Instagram challenge (#195925).
const NEVER_ACCOUNTS = new Set(['heyiris.io', 'thediscoverpage_'])
const DEFAULT_ACCOUNT = 'thebeatbox__'

const normHandle = (h) => String(h == null ? '' : h).trim().replace(/^@+/, '').toLowerCase()

/** '' when the account may be used; otherwise the reason it may not. */
function accountRefusal (account) {
  const a = normHandle(account)
  if (!a) return 'no Instagram account given'
  if (NEVER_ACCOUNTS.has(a)) return `@${a} is never used for scraping (restricted or under an Instagram challenge). Use @${DEFAULT_ACCOUNT}.`
  return ''
}

// ── Shared posts ────────────────────────────────────────────────────

/**
 * An Instagram post / reel link → { code, url }. Accepts what a share produces:
 * /p/<code>, /reel/<code>, /reels/<code>, /tv/<code> and the /<user>/p/<code> form, with or
 * without tracking parameters. Anything else (a profile, a story, another site) → null.
 */
function parseShareUrl (raw) {
  const m = String(raw || '').match(/^https?:\/\/(?:www\.)?instagram\.com\/(?:[A-Za-z0-9._]{1,30}\/)?(p|reels?|tv)\/([A-Za-z0-9_-]{5,})(?:[/?#]|$)/)
  if (!m) return null
  const kind = m[1] === 'p' ? 'p' : m[1] === 'tv' ? 'tv' : 'reel'
  return { code: m[2], url: `https://www.instagram.com/${kind}/${m[2]}/` }
}

/** Instagram timestamps come in seconds, milliseconds or microseconds. → 'YYYY-MM-DD' or '?'. */
function shareDate (t) {
  const digits = String(t == null ? '' : t).replace(/\D/g, '')
  if (digits.length < 10) return '?'
  const ms = Number(digits.slice(0, 13).padEnd(13, '0'))
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? '?' : d.toISOString().slice(0, 10)
}

/**
 * Walk one JSON payload the Instagram web app loaded for the chat and add every shared post to
 * `found` (Map code → { code, url, user, t }). A share is an object with a `target_url` that is a
 * post link; the page it came from is its header/title text; the time is the nearest enclosing
 * message timestamp. First sighting of a code wins.
 */
function collectShares (payload, found, inheritedTs) {
  if (!payload || typeof payload !== 'object') return found
  if (Array.isArray(payload)) { for (const v of payload) collectShares(v, found, inheritedTs); return found }
  const ts = payload.timestamp_ms || payload.timestamp || inheritedTs
  if (typeof payload.target_url === 'string') {
    const share = parseShareUrl(payload.target_url)
    if (share && !found.has(share.code)) {
      const user = normHandle(payload.header_title_text || payload.title_text || '')
      found.set(share.code, { code: share.code, url: share.url, user, t: ts || null, date: shareDate(ts) })
    }
  }
  for (const v of Object.values(payload)) if (v && typeof v === 'object') collectShares(v, found, ts)
  return found
}

/** A response body → payloads. Instagram answers with one JSON document, or one per line, sometimes behind "for (;;);". */
function parseBodies (text) {
  const out = []
  for (const line of String(text || '').split('\n')) {
    const s = line.replace(/^for \(;;\);/, '').trim()
    if (!s || (s[0] !== '{' && s[0] !== '[')) continue
    try { out.push(JSON.parse(s)) } catch { /* not JSON: skip */ }
  }
  return out
}

/**
 * The JSON documents a page was served with (<script type="application/json">…</script>). A post
 * with few comments carries them here, in the page itself, and never requests them separately.
 * Only blobs that mention `needle` are returned, parsed.
 */
function jsonBlobsFromHtml (html, needle = '"username"') {
  const out = []
  for (const m of String(html || '').matchAll(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)) {
    if (!m[1].includes(needle)) continue
    try { out.push(JSON.parse(m[1])) } catch { /* not JSON: skip */ }
  }
  return out
}

// ── Classification ──────────────────────────────────────────────────

// News outlets: their commenters are the general public, not our audience.
const NEWS = ['time', 'straits_times', 'complex']
// Our own accounts (ig-accounts' ownedHandles() is added at run time).
const OWN = ['thediscoverpage_', 'freelabelnet', 'heyiris.io', 'hourdemayo', 'thebeatbox__']
// Music and Austin pages: they belong on the creators board (80), scraped with `som.js creators`.
const CREATORS = ['_ofcoloratx', 'breezyinaustin', 'naterosemusic', 'testpress.music', 'uglydeviatedseptum', 'srhoe',
  'buzzmusicla', 'exploreatx_', 'illmanner_shows', 'ventureconcerts', 'modernmusicianofficial']

/**
 * The lists in force: the built-in ones plus ~/.iris/data/pages2scrape-lists.json
 * ({ "skip": [...], "creators": [...] }), so a page added on this machine survives an update.
 */
function loadLists ({ file, owned = [] } = {}) {
  let extra = {}
  if (file) { try { extra = JSON.parse(fs.readFileSync(file, 'utf8')) || {} } catch { extra = {} } }
  const set = (...lists) => new Set(lists.flat().map(normHandle).filter(Boolean))
  return {
    own: set(OWN, [...owned]),
    news: set(NEWS, Array.isArray(extra.skip) ? extra.skip : []),
    creators: set(CREATORS, Array.isArray(extra.creators) ? extra.creators : []),
  }
}

/**
 * What to do with a post from this page:
 *   { action: 'skip', reason }        our own account or a news outlet
 *   { action: 'creators', reason }    music / Austin: creators board 80, not board 38
 *   { action: 'scrape' }              everything else, including a page we could not name
 */
function classify (user, lists) {
  const u = normHandle(user)
  if (u && lists.own.has(u)) return { action: 'skip', reason: 'own account' }
  if (u && lists.news.has(u)) return { action: 'skip', reason: 'news outlet' }
  if (u && lists.creators.has(u)) return { action: 'creators', reason: 'creators board 80' }
  return { action: 'scrape' }
}

// ── Ledger ──────────────────────────────────────────────────────────

/** {} when the file is missing. A file that exists but cannot be read is an error, never "empty": an empty ledger re-scrapes everything. */
function loadJson (file) {
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch (e) {
    if (e.code === 'ENOENT') return {}
    throw e
  }
  const data = JSON.parse(raw)
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} is not a JSON object`)
  return data
}

/** Write through a temp file so a crash mid-write cannot leave half a ledger. Same format as before (indent 1). */
function saveJson (file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1))
  fs.renameSync(tmp, file)
}

/** Posts not in the ledger yet, newest first (undated last). Any ledger entry, whatever its status, means "handled". */
function newPosts (posts, ledger) {
  return posts
    .filter(p => p && p.code && !Object.prototype.hasOwnProperty.call(ledger, p.code))
    .sort((a, b) => {
      const da = a.date === '?' ? '' : a.date; const db = b.date === '?' ? '' : b.date
      return da === db ? 0 : da > db ? -1 : 1
    })
}

/** One ledger entry: { user, date, status: scraped|skipped|failed, … , at }. */
function ledgerEntry (post, status, extra = {}, now = new Date()) {
  if (!['scraped', 'skipped', 'failed'].includes(status)) throw new Error(`unknown ledger status: ${status}`)
  return { user: post.user || '', date: post.date || '?', status, ...extra, at: now.toISOString() }
}

/** New posts split by what happens to them. Pure: the caller decides whether to write anything. */
function plan (posts, ledger, lists) {
  const out = { fresh: newPosts(posts, ledger), toScrape: [], skipped: [] }
  for (const p of out.fresh) {
    const c = classify(p.user, lists)
    if (c.action === 'scrape') out.toScrape.push(p)
    else out.skipped.push({ ...p, reason: c.reason })
  }
  return out
}

// ── Arguments ───────────────────────────────────────────────────────

const BIOS_DEFAULT = 30
const BIOS_CEILING = 60     // per run, whatever is asked for

function parseArgs (argv) {
  const num = (name, dflt) => {
    const a = argv.find(x => x.startsWith(`--${name}=`))
    if (!a) return dflt
    const n = parseInt(a.split('=')[1], 10)
    if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} needs a whole number`)
    return n
  }
  const str = (name, dflt) => {
    const a = argv.find(x => x.startsWith(`--${name}=`))
    return a ? a.slice(name.length + 3) : dflt
  }
  const known = /^--(scrape|bios|help|mark-done|max=.*|limit=.*|bios-max=.*|campaign=.*)$/
  const markAt = argv.indexOf('--mark-done')
  const flags = markAt === -1 ? argv : argv.slice(0, markAt)
  const unknown = flags.filter(a => !known.test(a))
  if (unknown.length) throw new Error(`unknown option: ${unknown.join(' ')}`)
  return {
    help: argv.includes('--help'),
    scrape: argv.includes('--scrape'),
    bios: argv.includes('--bios'),
    markDone: markAt === -1 ? null : argv.slice(markAt + 1).filter(a => !a.startsWith('--')),
    max: num('max', 10),
    limit: Math.min(num('limit', 200), 200),
    biosMax: Math.min(num('bios-max', BIOS_DEFAULT), BIOS_CEILING),
    campaign: str('campaign', 'courses'),
  }
}

// ── One browser per account ─────────────────────────────────────────

// Processes that drive an Instagram browser from this directory.
const SOM_PROC = /(?:^|[\s/])(?:som\.js|som-all\.js|pages2scrape\.js|capture-replies\.(?:sh|spec\.ts)|batch-with-login\.spec\.ts|leadgen-scraper\.spec\.ts|instagram-[a-z-]+\.spec\.ts|inbox-followup\.spec\.ts|post-run-send\.spec\.ts|recover-undeliverable\.(?:sh|spec\.ts)|send-approved-replies\.spec\.ts)(?:\s|$)/
// som-all works through every campaign's account in one run, so it holds every account.
const ALL_ACCOUNTS_PROC = /som-all\.js/

/** `ps -eo pid=,args=` → [{ pid, args }]. */
function parsePs (psOut) {
  return String(psOut || '').split('\n').map(l => l.trim().match(/^(\d+)\s+(.*)$/)).filter(Boolean)
    .map(m => ({ pid: parseInt(m[1], 10), args: m[2] }))
}

/**
 * The SOM processes that are (or may be) using this account's browser. `envOf(pid)` returns that
 * process's { IG_ACCOUNT, CAPTURE_ACCOUNTS } or null when it cannot be read. A process whose
 * account cannot be worked out counts as using it: refusing a run costs minutes, two browsers on
 * one login can cost the account.
 */
function busyOnAccount (procs, account, { spare = [], envOf = () => null } = {}) {
  const acct = normHandle(account)
  const skip = new Set(spare)
  const out = []
  for (const p of procs) {
    if (skip.has(p.pid) || !SOM_PROC.test(p.args)) continue
    if (/(?:^|\s)(?:\S*\/)?(?:grep|pgrep|rg|tail|less|cat|vim?|nano|code)\s/.test(p.args)) continue
    if (ALL_ACCOUNTS_PROC.test(p.args)) { out.push(p); continue }
    // The reply capture names its accounts in CAPTURE_ACCOUNTS; with that unreadable it is unplaced, so busy.
    const named = (p.args.match(/(?:^|\s)(?:ig|IG|IG_ACCOUNT|P2S_ACCOUNT)=(\S+)/) || [])[1]
    const env = envOf(p.pid) || {}
    const known = [named, env.IG_ACCOUNT, env.P2S_ACCOUNT, ...String(env.CAPTURE_ACCOUNTS || '').split(',').map(s => s.split(':')[0])]
      .map(normHandle).filter(Boolean)
    if (known.length === 0 || known.includes(acct)) out.push(p)
  }
  return out
}

// ── Stop signals ────────────────────────────────────────────────────

/**
 * '' while Instagram is serving the account normally; otherwise why to stop NOW. A login wall, a
 * challenge / checkpoint, a suspension notice, or an API answer that says "log in", "checkpoint",
 * "feedback required" or "slow down" all mean the same thing: stop, touch nothing else, tell a person.
 */
function stopSignal ({ url = '', status = 0, body = null } = {}) {
  const u = String(url)
  const m = u.match(/instagram\.com\/(accounts\/(?:login|suspended|disabled|onetap|confirm_email)|challenge|auth_platform|checkpoint|consent)\b/)
  if (m) return `Instagram sent the account to /${m[1]}`
  if (/[?&]next=/.test(u) && /accounts\/login/.test(u)) return 'Instagram asked the account to log in'
  if (status === 401 || status === 403) return `Instagram refused the request (HTTP ${status})`
  if (status === 429) return 'Instagram is rate-limiting the account (HTTP 429)'
  if (body && typeof body === 'object') {
    const msg = String(body.message || '')
    if (body.require_login) return 'Instagram asked the account to log in'
    if (/checkpoint|challenge|feedback_required|login_required|wait a few minutes|spam/i.test(msg) || body.checkpoint_url || body.challenge) {
      return `Instagram answered "${msg.slice(0, 80) || 'checkpoint'}"`
    }
  }
  return ''
}

/** The logged-in account's username from the inbox document, or '' when it is not there. */
function viewerUsernameFromHtml (html) {
  const s = String(html || '')
  const m = s.match(/"should_show_public_contacts":(?:true|false),"username":"([^"]+)"/) || s.match(/"viewer":\{[^{}]*"username":"([^"]+)"/)
  return m ? m[1] : ''
}

// ── Scraper output ──────────────────────────────────────────────────

/**
 * The leadgen scraper's summary → numbers. `complete` is false when the summary never printed:
 * the spec returns quietly when the login file is missing, and Playwright still exits 0, so "no
 * error" alone does not mean a post was scraped.
 */
function parseScrapeOutput (out) {
  const s = String(out || '')
  const n = (re) => { const m = s.match(re); return m ? parseInt(m[1], 10) : null }
  return {
    complete: /BATCH COMPLETE/.test(s),
    scraped: n(/^\s*Scraped:\s+(\d+)\s*$/m),
    profiles: n(/^\s*Profiles:\s+(\d+)\s*$/m),
    created: n(/Created:\s+(\d+)/),
    duplicates: n(/Dupes:\s+(\d+)/),
    errors: n(/Errors:\s+(\d+)/),
    progressFile: (s.match(/^\s*Progress:\s+(\S+)\s*$/m) || [])[1] || null,
  }
}

// ── Comment JSON (the cheap route) ──────────────────────────────────

/**
 * Walk a comments payload and remember what it says about each user without any extra request.
 * Measured 2026-12-10 on a live post: the comment data carries the numeric user id and the
 * verified flag, NOT the full name, bio or follower count (those need the profile). full_name and
 * is_private are still read when Instagram does send them. Map handle → { fullName, isVerified, isPrivate, userId }.
 * A later sighting fills gaps; it never blanks something already known.
 */
function collectCommentUsers (payload, into) {
  if (!payload || typeof payload !== 'object') return into
  if (Array.isArray(payload)) { for (const v of payload) collectCommentUsers(v, into); return into }
  if (typeof payload.username === 'string' && payload.username &&
      ('full_name' in payload || 'is_verified' in payload || 'is_private' in payload || 'pk' in payload)) {
    const key = normHandle(payload.username)
    const prev = into.get(key) || {}
    const id = payload.pk || payload.id || payload.pk_id
    into.set(key, {
      fullName: (typeof payload.full_name === 'string' && payload.full_name.trim()) || prev.fullName || '',
      isVerified: typeof payload.is_verified === 'boolean' ? payload.is_verified : prev.isVerified,
      isPrivate: typeof payload.is_private === 'boolean' ? payload.is_private : prev.isPrivate,
      userId: (id && /^\d+$/.test(String(id)) ? String(id) : '') || prev.userId || '',
    })
  }
  for (const v of Object.values(payload)) if (v && typeof v === 'object') collectCommentUsers(v, into)
  return into
}

// ── Profile-visit queue ─────────────────────────────────────────────

/**
 * Add the leads one scrape created to the queue ({ handle: { lead_id, post, status, queued_at } }).
 * Only leads the scrape CREATED: a duplicate belongs to whoever made it first. Never re-queues a
 * handle already there. Returns how many were added.
 */
function queueFromProgress (queue, progress, postCode, now = new Date()) {
  let added = 0
  const results = (progress && progress.creation && Array.isArray(progress.creation.results)) ? progress.creation.results : []
  for (const r of results) {
    if (!r || r.status !== 'created' || !Number.isInteger(r.leadId)) continue
    const h = normHandle(r.username)
    if (!h || Object.prototype.hasOwnProperty.call(queue, h)) continue
    queue[h] = { lead_id: r.leadId, post: postCode, status: 'pending', queued_at: new Date(now).toISOString() }
    added++
  }
  return added
}

/** Handles still to visit, most recently queued first, at most `max`. */
function nextBios (queue, max) {
  return Object.entries(queue)
    .filter(([, v]) => v && v.status === 'pending' && Number.isInteger(v.lead_id))
    .sort((a, b) => String(b[1].queued_at || '').localeCompare(String(a[1].queued_at || '')))
    .slice(0, Math.max(0, max))
    .map(([handle, v]) => ({ handle, ...v }))
}

/** A human-ish pause: base ± 40 %, never under a second. `rand` is injectable for tests. */
function jitter (baseMs, rand = Math.random) {
  return Math.max(1000, Math.round(baseMs * (0.6 + rand() * 0.8)))
}

module.exports = {
  NEVER_ACCOUNTS, DEFAULT_ACCOUNT, BIOS_DEFAULT, BIOS_CEILING,
  normHandle, accountRefusal, parseShareUrl, shareDate, collectShares, parseBodies, jsonBlobsFromHtml,
  loadLists, classify, loadJson, saveJson, newPosts, ledgerEntry, plan, parseArgs,
  parsePs, busyOnAccount, stopSignal, viewerUsernameFromHtml, parseScrapeOutput,
  collectCommentUsers, queueFromProgress, nextBios, jitter,
}
