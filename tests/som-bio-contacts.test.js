// #196154 — what a profile publishes → lead fields. Run: node --test tests/som-bio-contacts.test.js
// Every address and number here is invented (example.com / 555 numbers).
const test = require('node:test')
const assert = require('node:assert/strict')
const bio = require('../som/helpers/bio-contacts')
const igParse = require('../som/helpers/providers/ig-profile-parse')

test('extractEmails takes addresses that are written out, and nothing it would have to guess', () => {
  assert.deepEqual(bio.extractEmails('Bookings: Jo.Doe+work@Example.com. DM for collabs'), ['jo.doe+work@example.com'])
  assert.deepEqual(bio.extractEmails('📩 a@example.co.uk | a@example.co.uk | b@example.io'), ['a@example.co.uk', 'b@example.io'])
  assert.deepEqual(bio.extractEmails('jo at example dot com'), [])
  assert.deepEqual(bio.extractEmails('jo [at] example.com'), [])
  assert.deepEqual(bio.extractEmails('follow @jo.doe and logo@2x.png'), [])
  assert.deepEqual(bio.extractEmails(''), [])
  assert.deepEqual(bio.extractEmails(null), [])
})

test('extractPhones takes numbers that look like phones, not every run of digits', () => {
  assert.deepEqual(bio.extractPhones('Call (512) 555-0100 for bookings'), ['(512) 555-0100'])
  assert.deepEqual(bio.extractPhones('512-555-0100'), ['512-555-0100'])
  assert.deepEqual(bio.extractPhones('512.555.0100 / +1 512 555 0100'), ['512.555.0100'])        // same number twice
  assert.deepEqual(bio.extractPhones('WhatsApp +44 20 7946 0958'), ['+44 20 7946 0958'])
  assert.deepEqual(bio.extractPhones('text 5125550100'), ['5125550100'])                         // bare digits only after a cue
  assert.deepEqual(bio.extractPhones('Order 5125550100 shipped'), [])
  assert.deepEqual(bio.extractPhones('Est. 2019-2024 · 10000000 streams · $1,000,000'), [])
  assert.deepEqual(bio.extractPhones('wa.me/15125550100'), [])                                   // that is a link, read as a website
  assert.deepEqual(bio.extractPhones('555-0100'), [])                                            // too short to be dialled
  assert.deepEqual(bio.extractPhones('call 555-0100 or text 5550100'), [])
  assert.deepEqual(bio.extractPhones(''), [])
})

test('extractWebsites takes web addresses, not e-mail domains, handles or abbreviations', () => {
  assert.deepEqual(bio.extractWebsites('Shop → https://Example.com/shop. New drop!'), ['https://example.com/shop'])
  assert.deepEqual(bio.extractWebsites('www.example.org and example.io/links'), ['https://www.example.org', 'https://example.io/links'])
  assert.deepEqual(bio.extractWebsites('mail jo@example.com'), [])
  assert.deepEqual(bio.extractWebsites('write to hi.co@example.com'), [])                        // the name part of an address is not a site
  assert.deepEqual(bio.extractWebsites('@jo.co · open 9 a.m. · feat.artist · v2.0'), [])
  assert.deepEqual(bio.extractWebsites('https://www.instagram.com/someone/'), [])
  assert.deepEqual(bio.extractWebsites(''), [])
})

test('unwrapInstagramLink gives the real address behind Instagram\'s redirect', () => {
  assert.equal(bio.unwrapInstagramLink('https://l.instagram.com/?u=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1&e=XYZ'), 'https://example.com/a?b=1')
  assert.equal(bio.unwrapInstagramLink('https://example.com/a'), 'https://example.com/a')
  assert.equal(bio.normalizeUrl('Example.com/'), 'https://example.com')
  assert.equal(bio.normalizeUrl('not a link'), '')
})

const USER = {
  id: '4242',
  username: 'sample.maker',
  full_name: 'Sample Maker',
  biography: 'Automation for small teams ⚙️\nhello@example.com · (512) 555-0100\nexample.io/start',
  external_url: 'https://l.instagram.com/?u=https%3A%2F%2Fexample.com%2Flinks&e=A',
  bio_links: [{ url: 'https://example.com/links', title: 'Links' }, { url: 'https://example.net/book' }],
  category_name: 'Entrepreneur',
  edge_followed_by: { count: 12400 },
  edge_follow: { count: 310 },
  edge_owner_to_timeline_media: { count: 88 },
  is_verified: false,
  is_private: false,
  is_business_account: true,
  business_email: 'Team@Example.com',
  business_phone_number: '+15125550199',
}
const STATS = igParse.fromWebProfileInfo({ data: { user: USER } })
const NOW = new Date('2026-12-10T12:00:00Z')

test('contactsFromProfile: bio text first, the contact button second, the link slot before a link in the text', () => {
  const c = bio.contactsFromProfile(STATS, USER)
  assert.deepEqual(c.email, { value: 'hello@example.com', source: 'instagram_bio' })
  assert.deepEqual(c.phone, { value: '(512) 555-0100', source: 'instagram_bio' })
  assert.deepEqual(c.website, { value: 'https://example.com/links', source: 'instagram_bio_link' })
  assert.deepEqual(c.links, ['https://example.com/links', 'https://example.net/book'])
  assert.deepEqual(c.bioSites, ['https://example.io/start'])

  const quiet = { ...USER, biography: 'Automation for small teams', external_url: '', bio_links: [] }
  const q = bio.contactsFromProfile(igParse.fromWebProfileInfo({ data: { user: quiet } }), quiet)
  assert.deepEqual(q.email, { value: 'team@example.com', source: 'instagram_contact_button' })
  assert.deepEqual(q.phone, { value: '+15125550199', source: 'instagram_contact_button' })
  assert.deepEqual(q.website, { value: '', source: '' })

  const textOnly = { ...USER, external_url: '', bio_links: [] }
  assert.deepEqual(bio.contactsFromProfile(igParse.fromWebProfileInfo({ data: { user: textOnly } }), textOnly).website,
    { value: 'https://example.io/start', source: 'instagram_bio' })
})

test('bioLeadUpdate fills an empty lead from the profile and says where each value came from', () => {
  const lead = { name: '@sample.maker', nickname: '@sample.maker', email: null, phone: null, website: null, contact_info: { instagram: 'sample.maker' } }
  const { body, found } = bio.bioLeadUpdate(STATS, USER, lead, NOW)
  assert.equal(body.email, 'hello@example.com')
  assert.equal(body.phone, '(512) 555-0100')
  assert.equal(body.website, 'https://example.com/links')
  assert.equal(body.name, 'Sample Maker')
  assert.equal(body.nickname, '@sample.maker')
  const cf = body.custom_fields
  assert.equal(cf.email_source, 'instagram_bio')
  assert.equal(cf.phone_source, 'instagram_bio')
  assert.equal(cf.website_source, 'instagram_bio_link')
  assert.equal(cf.ig_bio, USER.biography)
  assert.equal(cf.ig_display_name, 'Sample Maker')
  assert.equal(cf.ig_category, 'Entrepreneur')
  assert.equal(cf.ig_followers, 12400)
  assert.equal(cf.ig_bio_link, 'https://example.com/links')
  assert.deepEqual(cf.ig_bio_emails, ['hello@example.com'])
  assert.deepEqual(cf.ig_bio_phones, ['(512) 555-0100'])
  assert.deepEqual(cf.ig_bio_websites, ['https://example.io/start'])
  assert.equal(cf.ig_contact_email, 'team@example.com')
  assert.equal(cf.ig_contact_phone, '+15125550199')
  assert.equal(cf.ig_user_id, '4242')
  assert.equal(cf.ig_bio_checked_at, '2026-12-10T12:00:00.000Z')
  assert.deepEqual([found.bio, found.link, found.email, found.email_in_bio, found.phone, found.website, found.category, found.wrote_email],
    [true, true, true, true, true, true, true, true])
})

test('bioLeadUpdate never replaces an email, phone, website or real name the lead already has', () => {
  const lead = { name: 'Samantha M.', email: 'known@example.org', phone: '', website: 'https://known.example.org', contact_info: { instagram: 'sample.maker', phone: '555-0111' } }
  const { body, found } = bio.bioLeadUpdate(STATS, USER, lead, NOW)
  assert.equal('email' in body, false)
  assert.equal('phone' in body, false)
  assert.equal('website' in body, false)
  assert.equal('name' in body, false)
  assert.equal('email_source' in body.custom_fields, false)
  assert.equal('website_source' in body.custom_fields, false)
  assert.deepEqual(body.custom_fields.ig_bio_emails, ['hello@example.com'])      // what was read is still kept
  assert.deepEqual([found.email, found.wrote_email, found.wrote_phone, found.wrote_website], [true, false, false, false])
})

test('bioLeadUpdate writes nothing it did not read: an empty profile gives no contact fields', () => {
  const user = { username: 'quiet.one', full_name: '', biography: '', edge_followed_by: { count: 0 }, is_private: true }
  const stats = igParse.fromWebProfileInfo({ data: { user } })
  const { body, found } = bio.bioLeadUpdate(stats, user, { name: '@quiet.one' }, NOW)
  assert.deepEqual(Object.keys(body), ['custom_fields'])
  for (const k of ['email_source', 'phone_source', 'website_source', 'ig_bio', 'ig_bio_link', 'ig_bio_emails', 'ig_contact_email', 'ig_category']) {
    assert.equal(k in body.custom_fields, false, k)
  }
  assert.equal(body.custom_fields.ig_followers, 0)                               // a real zero is kept
  assert.equal(body.custom_fields.ig_private, true)
  assert.deepEqual([found.bio, found.link, found.email, found.phone, found.website], [false, false, false, false, false])
})

test('bioLeadUpdate skips a phone the lead field cannot hold rather than cutting it', () => {
  const user = { ...USER, biography: 'call +1 (512) 555-0100 ext. 12345678', business_phone_number: '' }
  const long = { ...USER, biography: 'tel +1 512 555 0100 0000 0000 0', business_phone_number: '' }
  const ok = bio.bioLeadUpdate(igParse.fromWebProfileInfo({ data: { user } }), user, {}, NOW)
  assert.ok(ok.body.phone.length <= 20)
  const r = bio.bioLeadUpdate(igParse.fromWebProfileInfo({ data: { user: long } }), long, {}, NOW)
  if ('phone' in r.body) assert.ok(r.body.phone.length <= 20)
})

// ── the profile data a page is served with, and the description-only route ──

test('findProfileUser picks this profile out of the page data, not a suggested account or the viewer', () => {
  const payloads = [{ require: [[{ viewer: { username: 'viewer.account', biography: 'me' } }]] }, { data: {
    user: { username: 'Sample.Maker', biography: 'short', follower_count: 12 },
    profile: { username: 'sample.maker', biography: 'Automation · hello@example.com', follower_count: 12400, following_count: 310, media_count: 88, full_name: 'Sample Maker', category: 'Entrepreneur', is_business: true, external_url: 'https://example.com/links' },
    related: [{ username: 'someone.else', biography: 'other@example.com', follower_count: 5 }],
    mention: { username: 'sample.maker' },
  } }]
  const user = bio.findProfileUser(payloads, '@sample.maker')
  assert.equal(user.full_name, 'Sample Maker')
  assert.equal(bio.findProfileUser(payloads, 'nobody.here'), null)
  assert.equal(bio.findProfileUser([], 'sample.maker'), null)

  const stats = igParse.fromWebProfileInfo({ data: { user: bio.normalizeProfileUser(user) } })
  assert.deepEqual([stats.followers, stats.following, stats.posts, stats.category, stats.isBusiness], [12400, 310, 88, 'Entrepreneur', true])
  const { body } = bio.bioLeadUpdate(stats, bio.normalizeProfileUser(user), { name: '@sample.maker' }, NOW)
  assert.equal(body.email, 'hello@example.com')
  assert.equal(body.website, 'https://example.com/links')
})

test('normalizeProfileUser invents nothing: a count the page did not send stays unknown', () => {
  const u = bio.normalizeProfileUser({ username: 'x', biography: '' })
  assert.equal(u.edge_followed_by, undefined)
  assert.equal(igParse.fromWebProfileInfo({ data: { user: u } }).followers, null)
  assert.equal(bio.normalizeProfileUser(null), null)
  assert.deepEqual(bio.normalizeProfileUser({ username: 'x', edge_followed_by: { count: 7 }, follower_count: 9 }).edge_followed_by, { count: 7 })
})

test('a profile read from the page description alone still gives the bio, its contacts and the counts', () => {
  const meta = igParse.fromMetaDescription('2,410 Followers, 180 Following, 64 Posts - Sample Maker (@sample.maker) on Instagram: "Beats & mixing. Bookings: studio@example.com · example.io/book"')
  const stats = { ...meta, username: 'sample.maker', isVerified: undefined, isPrivate: undefined, isBusiness: undefined, externalUrl: 'https://example.net/links', category: '', city: null }
  const { body, found } = bio.bioLeadUpdate(stats, null, { name: '@sample.maker' }, NOW)
  assert.equal(body.email, 'studio@example.com')
  assert.equal(body.custom_fields.email_source, 'instagram_bio')
  assert.equal(body.website, 'https://example.net/links')
  assert.equal(body.custom_fields.website_source, 'instagram_bio_link')
  assert.equal(body.name, 'Sample Maker')
  assert.equal(body.custom_fields.ig_followers, 2410)
  assert.equal(body.custom_fields.ig_stats_source, 'meta')
  for (const k of ['ig_verified', 'ig_private', 'ig_business', 'ig_category', 'ig_user_id', 'ig_contact_email']) assert.equal(k in body.custom_fields, false, k)
  assert.deepEqual([found.bio, found.link, found.email, found.followers, found.category], [true, true, true, true, false])
})
