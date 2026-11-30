#!/usr/bin/env node
'use strict'
// A/B report for a SOM strategy's variants (#194811).
//   node ab-report.js "--base=Song Wars Invite | V1" [--days=14] [--json] [--no-replies]
//
// Per variant: attempted, confirmed sent, replied, reply rate, and replies that carry a music link
// (a track — for Song Wars that is the yes we want). Sends come from the journal the batch writes on this
// machine (same source as delivery-report.js); replies come from each sent lead's inbound messages on the
// API, counted only if they arrived after our DM.
//
// Small numbers lie. A variant with fewer than MIN_SENT confirmed sends is marked "too early", and the
// report never names a winner until every variant has MIN_SENT sends and the gap is outside the noise.
const { readJournal, journalFile } = require('./helpers/dm-guard')
const { variantLabel } = require('./helpers/variants')

const MIN_SENT = 30
const MUSIC_LINK = /(open\.spotify\.com|spotify\.link|soundcloud\.com|on\.soundcloud|music\.apple\.com|youtu\.be|youtube\.com|audiomack\.com|bandcamp\.com|tidal\.com|deezer\.com|drive\.google\.com|dropbox\.com|untitled\.stream|distrokid\.com|hyperfollow|linktr\.ee|ffm\.to|lnk\.to)/i

/** Sends for this base's variants since `since` (YYYY-MM-DD): { label: { attempted, sent: [{leadId, at}] } } */
function groupSends (entries, base, since = '') {
  const out = {}
  for (const e of entries) {
    if (e.event !== 'outcome') continue
    const label = variantLabel(e.campaign, base)
    if (label === null) continue
    if (since && String(e.at || '').slice(0, 10) < since) continue
    const v = out[label] || (out[label] = { attempted: 0, sent: [] })
    v.attempted++
    if (e.outcome === 'sent') v.sent.push({ leadId: e.lead_id, at: e.at })
  }
  return out
}

/** Did this lead reply after our DM, and did a reply carry a music link? */
function classifyReplies (messages, sentAt) {
  const after = (messages || []).filter(m => (m.direction || 'inbound') === 'inbound' &&
    (!sentAt || Date.parse(m.sent_at || m.created_at || 0) >= Date.parse(sentAt)))
  return { replied: after.length > 0, track: after.some(m => MUSIC_LINK.test(String(m.message || ''))) }
}

/** Two-proportion z for reply rates; |z| < 1.96 means the difference could be noise. */
function zScore (r1, n1, r2, n2) {
  if (!n1 || !n2) return 0
  const p = (r1 + r2) / (n1 + n2)
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2))
  return se ? (r1 / n1 - r2 / n2) / se : 0
}

function verdict (rows) {
  if (rows.length < 2) return 'Only one variant has sends — nothing to compare yet.'
  const short = rows.filter(r => r.sent < MIN_SENT)
  if (short.length) return `Too early: ${short.map(r => r.label).join(', ')} under ${MIN_SENT} confirmed sends. Keep sending.`
  const sorted = [...rows].sort((a, b) => b.reply_rate - a.reply_rate)
  const [top, next] = sorted
  const z = zScore(top.replied, top.sent, next.replied, next.sent)
  return Math.abs(z) >= 1.96
    ? `${top.label} leads (${pct(top.reply_rate)} vs ${pct(next.reply_rate)} for ${next.label}) and the gap is outside the noise (z=${z.toFixed(2)}).`
    : `No clear winner yet: ${top.label} ${pct(top.reply_rate)} vs ${next.label} ${pct(next.reply_rate)} is within the noise (z=${z.toFixed(2)}).`
}

const pct = x => (x === null || x === undefined) ? 'n/a' : `${Math.round(x * 1000) / 10}%`

async function fetchInbound (leadId, { apiBase, token, fetchImpl = fetch }) {
  const res = await fetchImpl(`${apiBase}/leads/${leadId}/outreach/messages?direction=inbound&limit=50`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const j = await res.json()
  return j.messages || j.data?.messages || []
}

async function buildRows (groups, { withReplies = true, apiBase, token, fetchImpl, concurrency = 4 } = {}) {
  const rows = []
  for (const label of Object.keys(groups).sort()) {
    const g = groups[label]
    let replied = 0; let track = 0; let unread = 0
    if (withReplies) {
      const queue = [...g.sent]
      await Promise.all(Array.from({ length: concurrency }, async () => {
        while (queue.length) {
          const s = queue.shift()
          try {
            const c = classifyReplies(await fetchInbound(s.leadId, { apiBase, token, fetchImpl }), s.at)
            if (c.replied) replied++
            if (c.track) track++
          } catch { unread++ }
        }
      }))
    }
    const sent = g.sent.length
    rows.push({ label, attempted: g.attempted, sent, replied: withReplies ? replied : null, tracks: withReplies ? track : null,
      reply_rate: withReplies && sent ? replied / sent : null, unread })
  }
  return rows
}

async function main (argv = process.argv.slice(2)) {
  const arg = k => (argv.find(a => a.startsWith(`--${k}=`)) || '').slice(k.length + 3)
  const base = arg('base')
  if (!base) { console.error('Usage: node ab-report.js "--base=<strategy name>" [--days=14] [--json] [--no-replies]'); process.exit(2) }
  const days = Number(arg('days')) || 14
  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10)
  const groups = groupSends(readJournal(journalFile()), base, since)
  const token = process.env.HEYIRIS_TOKEN || process.env.IRIS_API_KEY || ''
  const apiBase = process.env.LEADGEN_API_URL || 'https://raichu.heyiris.io/api/v1'
  const rows = await buildRows(groups, { withReplies: !argv.includes('--no-replies') && !!token, apiBase, token })
  if (argv.includes('--json')) { console.log(JSON.stringify({ base, since, rows, verdict: verdict(rows) })); return }
  if (!rows.length) { console.log(`No sends for variants of "${base}" since ${since}.`); return }
  console.log(`A/B — "${base}" since ${since}${token ? '' : '  (no API token: replies not read)'}`)
  for (const r of rows) {
    const early = r.sent < MIN_SENT ? '  (too early)' : ''
    console.log(`  ${r.label.padEnd(4)} attempted ${String(r.attempted).padStart(4)}  sent ${String(r.sent).padStart(4)}  replied ${r.replied ?? '-'}  rate ${pct(r.reply_rate)}  sent a track ${r.tracks ?? '-'}${r.unread ? `  (${r.unread} unread)` : ''}${early}`)
  }
  console.log(`  → ${verdict(rows)}`)
}

if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1) })
module.exports = { groupSends, classifyReplies, zScore, verdict, buildRows, MIN_SENT, MUSIC_LINK }
