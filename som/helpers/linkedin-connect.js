'use strict'
// LinkedIn connection invites with a note (#196091, epic #196088).
//
// The pure half of som/linkedin-connect.spec.ts: what a person approved, who may be invited today,
// who was already invited, and what each note says. No browser here, so every rule that decides
// whether someone gets an invite is unit-tested (tests/linkedin-connect.test.js) without a login.
//
// The path is the same one the comment and reply lanes use: drafts → the review screen
// (~/pages/som-review/build.py) → a person approves → "Copy approved" → APPROVED_FILE → this sends
// that file and nothing else. Nothing here writes a note a person has not read.

const fs = require('fs')
const os = require('os')
const path = require('path')

const DEFAULT_DAILY_CAP = 15
const DAILY_CAP_CEILING = 20
// LinkedIn's limit on a connection note. Free accounts get 200 and only a few notes a month;
// set LINKEDIN_NOTE_LIMIT=200 for one of those.
const DEFAULT_NOTE_LIMIT = 300
const RESULT_PREFIX = 'LINKEDIN_CONNECT_RESULT '
const DEFAULT_LEDGER_FILE = path.join(os.homedir(), '.iris', 'linkedin-connect-ledger.json')

// The approved L1 note (Atlas #196087, approved by Alex 2026-12-09).
const DEFAULT_NOTE_TEMPLATE = "Hi [Name], I'm building IRIS in Austin, an assistant that works from your own computer, with your email and files. We're giving a few [industry] teams a free month this December. Happy to connect either way."

// A blank left in a note: "[Name]", "[industry]". Sent as-is it reads as a form letter.
const PLACEHOLDER_RE = /\[[A-Za-z][A-Za-z ]{0,24}\]/

// Errors that mean nothing reached the person, so the ledger must not hold them against a retry.
const RETRYABLE_ERRORS = /session expired|checkpoint|authwall/i
// LinkedIn telling us to stop for the week, or that the note allowance is gone: the run must end.
const STOP_ERRORS = /session expired|checkpoint|authwall|weekly (invitation )?limit|invitation limit|personali[sz]ed (invitations|notes)/i

/** Only DRY_RUN=0 (or "false") sends. Unset, empty or anything else is a dry run. */
function isDryRun (raw) {
  const v = String(raw == null ? '' : raw).trim().toLowerCase()
  return !(v === '0' || v === 'false')
}

function clampDailyCap (raw) {
  const n = parseInt(raw, 10)
  if (!Number.isFinite(n) || n < 1) return DEFAULT_DAILY_CAP
  return Math.min(n, DAILY_CAP_CEILING)
}

function noteLimit (raw) {
  const n = parseInt(raw, 10)
  return Number.isFinite(n) && n >= 50 && n <= DEFAULT_NOTE_LIMIT ? n : DEFAULT_NOTE_LIMIT
}

/**
 * The profile's public id: linkedin.com/in/<slug>, any case, with or without www, query or slash.
 * Null for anything that is not a personal profile (company pages, search results, Sales Navigator).
 */
function profileSlug (url) {
  const m = String(url || '').trim().match(/^https?:\/\/(?:[a-z]{2,3}\.)?(?:www\.)?linkedin\.com\/in\/([^/?#\s]+)/i)
  if (!m) return null
  try { return decodeURIComponent(m[1]).toLowerCase() } catch { return m[1].toLowerCase() }
}

function profileUrl (slug) {
  return `https://www.linkedin.com/in/${encodeURIComponent(slug)}/`
}

function firstName (name) {
  const n = String(name || '').trim().replace(/^(dr|mr|mrs|ms)\.?\s+/i, '')
  const first = n.split(/\s+/)[0] || ''
  return /^[\p{L}][\p{L}'’-]*$/u.test(first) ? first : ''
}

/** Fill [Name] and [industry]. Anything it cannot fill stays a blank, and a blank is refused later. */
function fillNote (template, lead) {
  const l = lead || {}
  let out = String(template || '')
  const fn = firstName(l.name)
  if (fn) out = out.replace(/\[name\]/gi, fn)
  const industry = String(l.industry || '').trim()
  if (industry) out = out.replace(/\[industry\]/gi, industry)
  return out
}

function unfilledPlaceholder (text) {
  const m = String(text || '').match(PLACEHOLDER_RE)
  return m ? m[0] : null
}

/** Why this note may not go, or null. */
function noteProblem (note, limit = DEFAULT_NOTE_LIMIT) {
  const n = String(note || '').trim()
  if (!n) return 'no note'
  if (n.length > limit) return `note is ${n.length} characters; LinkedIn allows ${limit}`
  const blank = unfilledPlaceholder(n)
  if (blank) return `note still has ${blank} in it`
  if (/https?:\/\/|www\./i.test(n)) return 'note has a link (no link in a first message)'
  return null
}

/**
 * Leads → drafts for the review screen (~/pages/som-review/build.py reads this shape:
 * [{handle, leadId, post, comment, options}]). `post` carries the profile URL and `comment` what the
 * reviewer should know about the person; options[0] is the filled note. Leads with no personal
 * profile URL, or whose note cannot be filled, come back in `skipped` with the reason.
 */
function buildDrafts (leads, { template = DEFAULT_NOTE_TEMPLATE, limit = DEFAULT_NOTE_LIMIT } = {}) {
  const drafts = []
  const skipped = []
  const seen = new Set()
  for (const lead of leads || []) {
    const raw = lead || {}
    const ci = raw.contact_info || {}
    // A lead from `iris leads ... --json` keeps the URL in contact_info, like the DM lane reads it.
    const l = { ...raw, name: raw.name || raw.full_name || raw.nickname, industry: raw.industry || raw.segment }
    const url = raw.profileUrl || ci.linkedin || ci.linkedin_url || raw.linkedin_url || raw.linkedin || raw.url
    const slug = profileSlug(url)
    const who = l.name || slug || `lead ${l.leadId || l.id || '?'}`
    if (!slug) { skipped.push({ name: who, leadId: l.leadId || l.id || null, reason: 'no linkedin.com/in/ profile URL' }); continue }
    if (seen.has(slug)) { skipped.push({ name: who, leadId: l.leadId || l.id || null, reason: 'duplicate profile' }); continue }
    seen.add(slug)
    const note = fillNote(template, l).trim()
    const problem = noteProblem(note, limit)
    if (problem) { skipped.push({ name: who, leadId: l.leadId || l.id || null, reason: problem }); continue }
    const about = [l.title || l.headline, l.company].filter(Boolean).join(' · ')
    drafts.push({
      handle: slug,
      name: l.name || '',
      leadId: l.leadId || l.id || null,
      post: profileUrl(slug),
      comment: `Connection invite${about ? ` — ${about}` : ''}`,
      options: [note],
    })
  }
  return { drafts, skipped }
}

/**
 * The review screen's "Copy approved" output ([{handle, leadId, post, comment, reply}]), or a plain
 * [{profileUrl, name, leadId, note}] list, as invites. Bad rows come back in `refused` with the reason:
 * nothing in this file is sent unless every rule is met.
 */
function parseApproved (items, { limit = DEFAULT_NOTE_LIMIT } = {}) {
  const invites = []
  const refused = []
  if (!Array.isArray(items)) return { invites, refused: [{ name: '?', reason: 'approved file must be a JSON list' }] }
  const seen = new Set()
  for (const it of items) {
    const row = it || {}
    const url = row.profileUrl || row.post
    const slug = profileSlug(url)
    const note = String(row.note != null ? row.note : (row.reply || '')).trim()
    const name = row.name || row.handle || slug || '?'
    if (!slug) { refused.push({ name, reason: 'not a linkedin.com/in/ profile URL' }); continue }
    if (seen.has(slug)) { refused.push({ name, slug, reason: 'listed twice' }); continue }
    seen.add(slug)
    const problem = noteProblem(note, limit)
    if (problem) { refused.push({ name, slug, reason: problem }); continue }
    invites.push({ slug, profileUrl: profileUrl(slug), name, leadId: row.leadId || null, note })
  }
  return { invites, refused }
}

function readLedger (file = DEFAULT_LEDGER_FILE) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (data && Array.isArray(data.entries)) return data
  } catch { /* missing or corrupt: start empty */ }
  return { entries: [] }
}

function writeLedger (file, ledger) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2))
  fs.renameSync(tmp, file)
}

function appendLedger (ledger, entries) {
  ledger.entries = ledger.entries || []
  for (const e of entries) ledger.entries.push(e)
  return ledger
}

/** A real attempt that may have reached the person: not a dry run, not a logged-out failure. */
function isRealAttempt (e) {
  if (!e || e.dry) return false
  if (e.status === 'sent' || e.status === 'already pending' || e.status === 'already connected') return true
  return !RETRYABLE_ERRORS.test(String(e.error || ''))
}

/** Profiles never to invite again: anyone we already tried, or found pending or connected. */
function invitedSlugs (ledger) {
  const out = new Set()
  for (const e of (ledger && ledger.entries) || []) if (isRealAttempt(e) && e.slug) out.add(String(e.slug).toLowerCase())
  return out
}

function dayOf (t) {
  const d = t instanceof Date ? t : new Date(t)
  if (Number.isNaN(d.getTime())) return null
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Invites actually sent today (only a click on Send uses LinkedIn's allowance). */
function sentToday (ledger, now = new Date()) {
  const today = dayOf(now)
  return ((ledger && ledger.entries) || []).filter((e) => e && !e.dry && e.status === 'sent' && dayOf(e.time) === today).length
}

/**
 * Who this run invites: approved, not invited before, within what today's cap leaves. In approved
 * order, so the reviewer's order is the send order.
 */
function selectInvites ({ invites, ledger, dailyCap, now = new Date() }) {
  const cap = clampDailyCap(dailyCap)
  const left = Math.max(0, cap - sentToday(ledger, now))
  const done = invitedSlugs(ledger)
  const targets = []
  const skipped = []
  for (const inv of invites || []) {
    if (done.has(inv.slug)) { skipped.push({ ...inv, reason: 'already invited' }); continue }
    if (targets.length >= left) { skipped.push({ ...inv, reason: `over today's cap (${cap}/day, ${left} left)` }); continue }
    targets.push(inv)
  }
  return { targets, skipped, cap, left }
}

/** Does this send result mean the run must stop (logged out, or a LinkedIn limit)? */
function isStop (result) {
  return !!result && result.status === 'failed' && STOP_ERRORS.test(String(result.error || ''))
}

/** Human-ish gap between invites: base ± 40%. */
function jitterDelay (baseMs = 90000, rand = Math.random) {
  return Math.max(0, Math.round(baseMs + (rand() - 0.5) * baseMs * 0.8))
}

function formatResultLine (summary) {
  return RESULT_PREFIX + JSON.stringify(summary)
}

module.exports = {
  DEFAULT_DAILY_CAP,
  DAILY_CAP_CEILING,
  DEFAULT_NOTE_LIMIT,
  DEFAULT_NOTE_TEMPLATE,
  DEFAULT_LEDGER_FILE,
  RESULT_PREFIX,
  isDryRun,
  clampDailyCap,
  noteLimit,
  profileSlug,
  profileUrl,
  firstName,
  fillNote,
  unfilledPlaceholder,
  noteProblem,
  buildDrafts,
  parseApproved,
  readLedger,
  writeLedger,
  appendLedger,
  invitedSlugs,
  sentToday,
  selectInvites,
  isStop,
  jitterDelay,
  formatResultLine,
}
