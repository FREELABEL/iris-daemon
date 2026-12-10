'use strict'
// What an Instagram profile PUBLISHES about how to reach its owner → lead fields (#196154).
//
// The rule (Alex, 2026-12-10): collect what the profile shows; never guess. So nothing here
// reconstructs an address ("name at gmail dot com" is left alone), completes a domain, or infers a
// phone from a run of digits with no phone shape. A lead field is only ever filled from a string
// that is literally in the bio, the link-in-bio slot, or the account's public contact button, and
// every field written carries a *_source saying which.
//
// Pure functions, no browser and no network: tests/som-bio-contacts.test.js.

const igParse = require('./providers/ig-profile-parse')

const EMAIL_RE = /[a-z0-9][a-z0-9._%+-]{0,63}@(?:[a-z0-9-]+\.)+[a-z]{2,24}/gi
// A filename is not an address: "logo@2x.png".
const NOT_EMAIL_TLD = /\.(png|jpe?g|gif|webp|svg|mp4|mov|pdf)$/i

/** Every e-mail address written in the text, lower-cased, in order, no duplicates. */
function extractEmails (text) {
  const out = []
  for (const m of String(text || '').matchAll(EMAIL_RE)) {
    const e = m[0].replace(/[.]+$/, '').toLowerCase()
    if (NOT_EMAIL_TLD.test(e)) continue
    if (!out.includes(e)) out.push(e)
  }
  return out
}

const PHONE_CUE = /(?:\b(?:tel|phone|call|text|txt|cell|mobile|whats\s?app|wa|sms|booking|bookings)\b|[☎\u{1F4DE}\u{1F4F1}\u{1F4F2}])[^0-9+]{0,12}$/iu
const PHONE_RE = /\+?\(?\d[\d\s().-]{6,22}\d/g

/**
 * Phone numbers written in the text. A match must be 10–15 digits AND look like a phone number:
 * it starts with "+", or it is grouped the way people write phones ((512) 555-0100, 512-555-0100,
 * 512.555.0100), or it follows a cue ("call", "text", "WhatsApp", a phone emoji). A bare run of
 * digits with no cue is not taken: it is as likely an order number or a date.
 */
function extractPhones (text) {
  const s = String(text || '')
  const out = []
  for (const m of s.matchAll(PHONE_RE)) {
    const raw = m[0].trim()
    const digits = raw.replace(/\D/g, '')
    if (digits.length < 10 || digits.length > 15) continue
    const before = s.slice(Math.max(0, m.index - 24), m.index)
    if (/[@/=\w]$/.test(before)) continue                      // part of a URL, handle or id
    const plus = raw.startsWith('+')
    const grouped = /^\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}$/.test(raw) || /^\d{1,3}[\s.-]\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}$/.test(raw)
    const cued = PHONE_CUE.test(before)
    if (!plus && !grouped && !cued) continue
    const clean = raw.replace(/\s+/g, ' ')
    // "512.555.0100 / +1 512 555 0100" is one number written twice.
    const same = (p) => { const d = p.replace(/\D/g, ''); return d.endsWith(digits) || digits.endsWith(d) }
    if (!out.some(same)) out.push(clean)
  }
  return out
}

// A bare "name.tld" only counts as a website for endings people actually put in a bio. "a.m." and
// "feat.artist" must not become links.
const TLDS = 'com|net|org|io|co|ai|app|dev|me|tv|fm|shop|store|xyz|info|biz|us|uk|ca|de|fr|es|it|nl|au|in|br|mx|link|bio|page|site|online|studio|agency|tech|gg|ly|to|be|art|club|live|world|media|design|digital|academy|school|blog|news|cc|ee|so|sh|one'
const URL_RE = new RegExp(
  '(?:https?:\\/\\/|www\\.)[^\\s<>"\'()]+' +
  '|(?<![@\\w.\\/-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:' + TLDS + ')(?![\\w-])(?:\\/[^\\s<>"\'()]*)?',
  'gi')

/** l.instagram.com/?u=<real url> → the real url; anything else unchanged. */
function unwrapInstagramLink (url) {
  const u = String(url || '').trim()
  const m = u.match(/^https?:\/\/l\.instagram\.com\/\?(?:.*&)?u=([^&]+)/i)
  if (!m) return u
  try { return decodeURIComponent(m[1]) } catch { return u }
}

/** "Example.com/shop." → "https://example.com/shop". Empty for anything that is not a web address. */
function normalizeUrl (url) {
  let u = unwrapInstagramLink(url).replace(/[.,;:!?)\]]+$/, '')
  if (!u) return ''
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u
  try {
    const p = new URL(u)
    if (!/\./.test(p.hostname)) return ''
    p.hostname = p.hostname.toLowerCase()
    p.hash = ''
    return p.toString().replace(/\/$/, '')
  } catch { return '' }
}

/** Web addresses written in the text (not the domains of e-mail addresses, not @handles). */
function extractWebsites (text) {
  const s = String(text || '').replace(EMAIL_RE, ' ')
  const out = []
  for (const m of s.matchAll(URL_RE)) {
    const u = normalizeUrl(m[0])
    if (!u || /^https?:\/\/(www\.)?instagram\.com(\/|$)/i.test(u)) continue
    if (!out.includes(u)) out.push(u)
  }
  return out
}

/** The profile's link-in-bio slot(s), from the raw web_profile_info user object. */
function bioLinks (user) {
  const out = []
  const push = (v) => { const u = normalizeUrl(v); if (u && !out.includes(u)) out.push(u) }
  if (user && user.external_url) push(user.external_url)
  for (const l of (user && Array.isArray(user.bio_links) ? user.bio_links : [])) push(l && (l.url || l.lynx_url))
  return out
}

/**
 * Everything the profile publishes about reaching its owner.
 * `user` is the raw data.user of web_profile_info (may be null when only the meta tag was read);
 * `stats` is ig-profile-parse's reading of the same profile.
 */
function contactsFromProfile (stats, user) {
  const bio = igParse.realBio((stats && stats.bio) || (user && user.biography) || '', stats && stats.displayName)
  const links = bioLinks(user || (stats && stats.externalUrl ? { external_url: stats.externalUrl } : null))
  const bioEmails = extractEmails(bio)
  const bioPhones = extractPhones(bio)
  const bioSites = extractWebsites(bio)
  // The account's own public contact button (business / creator accounts). Published by the owner,
  // but not "written in the bio", so it is labelled apart.
  const buttonEmail = extractEmails(user && (user.business_email || user.public_email))[0] || ''
  const buttonPhoneRaw = String((user && (user.business_phone_number || user.public_phone_number || user.contact_phone_number)) || '').trim()
  const buttonPhone = buttonPhoneRaw.replace(/\D/g, '').length >= 7 ? buttonPhoneRaw : ''

  const pick = (...pairs) => { for (const [v, source] of pairs) if (v) return { value: v, source }; return { value: '', source: '' } }
  return {
    bio,
    links,
    bioEmails,
    bioPhones,
    bioSites,
    buttonEmail,
    buttonPhone,
    email: pick([bioEmails[0], 'instagram_bio'], [buttonEmail, 'instagram_contact_button']),
    phone: pick([bioPhones[0], 'instagram_bio'], [buttonPhone, 'instagram_contact_button']),
    website: pick([links[0], 'instagram_bio_link'], [bioSites[0], 'instagram_bio']),
  }
}

/**
 * The profile's own user object out of the JSON a profile page is served with. It is the object
 * whose username is this handle and that carries profile fields; when several match, the richest.
 */
function findProfileUser (payloads, handle) {
  const want = String(handle || '').replace(/^@/, '').toLowerCase()
  let best = null
  const walk = (o) => {
    if (!o || typeof o !== 'object') return
    if (Array.isArray(o)) { for (const v of o) walk(v); return }
    if (typeof o.username === 'string' && o.username.toLowerCase() === want &&
        ('biography' in o || 'follower_count' in o || 'edge_followed_by' in o)) {
      if (!best || Object.keys(o).length > Object.keys(best).length) best = o
    }
    for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v)
  }
  walk(payloads)
  return best
}

/** The page's field names → the ones web_profile_info uses, so one parser reads both. Nothing is invented: a count that is absent stays absent. */
function normalizeProfileUser (user) {
  if (!user || typeof user !== 'object') return null
  const u = { ...user }
  const edge = (k, alt) => { if (!u[k] && typeof user[alt] === 'number') u[k] = { count: user[alt] } }
  edge('edge_followed_by', 'follower_count')
  edge('edge_follow', 'following_count')
  edge('edge_owner_to_timeline_media', 'media_count')
  if (!u.category_name && typeof user.category === 'string') u.category_name = user.category
  if (u.is_business_account === undefined && typeof user.is_business === 'boolean') u.is_business_account = user.is_business
  return u
}

const blank = (v) => v === null || v === undefined || String(v).trim() === ''

/**
 * The PUT /leads/{id} body for one profile reading. Rules:
 *   - custom_fields always gets what was read (the server merges them into what is there);
 *   - email / phone / website columns are filled only when the lead has none, so a value a person
 *     typed or an enrichment confirmed is never replaced by a scraped one;
 *   - the name is replaced only while it is still the "@handle" placeholder.
 * Returns { body, found } where found says (booleans only) what the profile published.
 */
function bioLeadUpdate (stats, user, lead = {}, now = new Date()) {
  const c = contactsFromProfile(stats, user)
  const ci = lead.contact_info || {}
  const cf = { ...(igParse.leadFields(stats, now) || {}) }
  const put = (k, v) => { if (!blank(v) && !(Array.isArray(v) && v.length === 0)) cf[k] = v }
  put('ig_bio_link', c.links[0])
  put('ig_bio_links', c.links.slice(0, 5))
  put('ig_bio_emails', c.bioEmails.slice(0, 5))
  put('ig_bio_phones', c.bioPhones.slice(0, 5))
  put('ig_bio_websites', c.bioSites.slice(0, 5))
  put('ig_contact_email', c.buttonEmail)
  put('ig_contact_phone', c.buttonPhone)
  put('ig_user_id', user && (user.id || user.pk) ? String(user.id || user.pk) : '')
  cf.ig_bio_checked_at = now.toISOString()

  const body = {}
  if (c.email.value && blank(lead.email) && blank(ci.email)) {
    body.email = c.email.value
    cf.email_source = c.email.source
  }
  if (c.phone.value && c.phone.value.length <= 20 && blank(lead.phone) && blank(ci.phone)) {
    body.phone = c.phone.value
    cf.phone_source = c.phone.source
  }
  if (c.website.value && c.website.value.length <= 255 && blank(lead.website)) {
    body.website = c.website.value
    cf.website_source = c.website.source
  }
  const handle = String((stats && stats.username) || ci.instagram || '').replace(/^@/, '').toLowerCase()
  const name = String(lead.name || '').trim()
  const placeholder = !name || name.startsWith('@') || (handle && name.toLowerCase() === handle)
  if (placeholder && stats && stats.displayName && handle) {
    body.name = stats.displayName.slice(0, 255)
    body.nickname = '@' + handle          // the server copies name into nickname; keep the handle there
  }
  body.custom_fields = cf

  return {
    body,
    found: {
      bio: !!c.bio,
      link: c.links.length > 0,
      email: !!c.email.value,
      email_in_bio: c.bioEmails.length > 0,
      phone: !!c.phone.value,
      website: !!c.website.value,
      category: !!(stats && stats.category),
      followers: !!(stats && typeof stats.followers === 'number'),
      wrote_email: 'email' in body,
      wrote_phone: 'phone' in body,
      wrote_website: 'website' in body,
    },
  }
}

module.exports = {
  extractEmails, extractPhones, extractWebsites, unwrapInstagramLink, normalizeUrl, bioLinks, contactsFromProfile, bioLeadUpdate,
  findProfileUser, normalizeProfileUser,
}
