'use strict'
// A/B variants for a SOM strategy (#194809).
//
// A variant is a sibling strategy on the same board named "<base> · <label>", e.g.
//   "Song Wars Invite | V1"       ← the base (the campaign points here; must exist)
//   "Song Wars Invite | V1 · A"   ← variant A
//   "Song Wars Invite | V1 · B"   ← variant B
// When a base has variants, every lead is sent ONE of them, never the base. The pick is stable per
// lead (same lead → same variant on every run), so a retry can't send a second, different opener,
// and it spreads leads evenly without any state. Each variant is its own strategy, so it keeps its own
// script AND its own ai_prompt, and still goes through Vary It like any other strategy.
// The variant's full name is what gets recorded (journal campaign, record-dm campaign_name), so every
// report that groups by campaign splits by variant with no further change.

const SEP = ' · '

function variantLabel (name, base) {
  if (typeof name !== 'string' || !name.startsWith(base + SEP)) return null
  const label = name.slice(base.length + SEP.length).trim()
  return /^[A-Za-z0-9][\w-]{0,15}$/.test(label) ? label : null
}

/** The variant templates of `base`, sorted by label. Empty when the base has none. */
function variantsFor (templates, base) {
  return (templates || [])
    .filter(t => t && variantLabel(t.name, base) !== null)
    .sort((a, b) => variantLabel(a.name, base).localeCompare(variantLabel(b.name, base)))
}

/** FNV-1a — small, stable across Node versions and machines. */
function hash (s) {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 }
  return h >>> 0
}

/**
 * The strategy name to send this lead. With no variants, the base. With variants, one of them,
 * chosen by (base, leadId) so the same lead always gets the same one.
 */
function pickStrategyName (templates, base, leadId) {
  const vs = variantsFor(templates, base)
  if (!vs.length || leadId === null || leadId === undefined || leadId === '') return base
  return vs[hash(`${base}#${leadId}`) % vs.length].name
}

/** Base name of a recorded campaign (strips " · <label>"), for reports. */
function baseOf (name) {
  const i = typeof name === 'string' ? name.lastIndexOf(SEP) : -1
  if (i < 0) return name
  return variantLabel(name, name.slice(0, i)) !== null ? name.slice(0, i) : name
}

module.exports = { SEP, variantLabel, variantsFor, pickStrategyName, baseOf, hash }
