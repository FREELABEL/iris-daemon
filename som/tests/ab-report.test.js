// #194811: per-variant A/B report. Run: node --test som/tests/ab-report.test.js
const test = require('node:test')
const assert = require('node:assert')
const { groupSends, classifyReplies, verdict, buildRows, MIN_SENT } = require('../ab-report')

const BASE = 'Song Wars Invite | V1'
const out = (lead, label, outcome, at = '2026-12-01T10:00:00Z') =>
  ({ event: 'outcome', lead_id: lead, account: 'thediscoverpage_', campaign: label ? `${BASE} · ${label}` : BASE, outcome, at })

test('groups only this base\'s variants, counting attempts and confirmed sends separately', () => {
  const g = groupSends([
    out(1, 'A', 'sent'), out(2, 'A', 'undeliverable'), out(3, 'B', 'sent'),
    out(4, null, 'sent'), // the base itself is not a variant
    { event: 'outcome', lead_id: 5, campaign: 'IRIS for Creators | V1', outcome: 'sent', at: '2026-12-01T10:00:00Z' },
    { event: 'intent', lead_id: 6, campaign: `${BASE} · A` } // an intent alone is not an attempt
  ], BASE)
  assert.deepStrictEqual(Object.keys(g).sort(), ['A', 'B'])
  assert.strictEqual(g.A.attempted, 2)
  assert.deepStrictEqual(g.A.sent.map(s => s.leadId), [1])
  assert.strictEqual(g.B.sent.length, 1)
})

test('only replies after our DM count, and a music link counts as a track', () => {
  const sentAt = '2026-12-01T10:00:00Z'
  assert.deepStrictEqual(classifyReplies([{ direction: 'inbound', message: 'yo', sent_at: '2026-11-20T00:00:00Z' }], sentAt), { replied: false, track: false })
  assert.deepStrictEqual(classifyReplies([{ direction: 'inbound', message: 'im down', sent_at: '2026-12-01T11:00:00Z' }], sentAt), { replied: true, track: false })
  assert.deepStrictEqual(classifyReplies([{ direction: 'inbound', message: 'here https://open.spotify.com/track/xyz', created_at: '2026-12-02T00:00:00Z' }], sentAt), { replied: true, track: true })
  assert.deepStrictEqual(classifyReplies([], sentAt), { replied: false, track: false })
})

test('never names a winner while any variant is under the minimum', () => {
  const v = verdict([{ label: 'A', sent: MIN_SENT - 1, replied: 20, reply_rate: 0.7 }, { label: 'B', sent: 100, replied: 1, reply_rate: 0.01 }])
  assert.match(v, /Too early/)
})

test('a small gap is called noise, a large one is called', () => {
  assert.match(verdict([{ label: 'A', sent: 60, replied: 6, reply_rate: 0.1 }, { label: 'B', sent: 60, replied: 5, reply_rate: 5 / 60 }]), /No clear winner/)
  assert.match(verdict([{ label: 'A', sent: 200, replied: 40, reply_rate: 0.2 }, { label: 'B', sent: 200, replied: 10, reply_rate: 0.05 }]), /A leads/)
})

test('replies are read per sent lead; a lead the API cannot read is counted as unread, not as no reply', async () => {
  const groups = { A: { attempted: 3, sent: [{ leadId: 1, at: '2026-12-01T10:00:00Z' }, { leadId: 2, at: '2026-12-01T10:00:00Z' }, { leadId: 3, at: '2026-12-01T10:00:00Z' }] } }
  const fetchImpl = async url => {
    if (url.includes('/leads/3/')) return { ok: false, status: 500 }
    const msgs = url.includes('/leads/1/') ? [{ direction: 'inbound', message: 'soundcloud.com/me/song', sent_at: '2026-12-02T00:00:00Z' }] : []
    return { ok: true, json: async () => ({ messages: msgs }) }
  }
  const [r] = await buildRows(groups, { apiBase: 'x', token: 't', fetchImpl })
  assert.deepStrictEqual({ sent: r.sent, replied: r.replied, tracks: r.tracks, unread: r.unread }, { sent: 3, replied: 1, tracks: 1, unread: 1 })
})
