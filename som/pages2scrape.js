#!/usr/bin/env node
'use strict'
// PAGES2SCRAPE: the lead queue Alex loads (2026-11-19, rebuilt in the repo #196154).
//
// Alex shares posts into the Instagram group chat "PAGES2SCRAPE" all day. The people COMMENTING on
// those posts are the leads. This reads the chat, lists the posts not handled yet, and with
// --scrape runs the comment scraper on each one into board 38. With --bios it then visits the new
// leads' profiles, slowly, and saves what each profile publishes: name, bio, link in bio, category,
// follower count and any e-mail, phone or website written there.
//
//   node pages2scrape.js                          list new posts. Changes nothing.
//   node pages2scrape.js --scrape --max=10        scrape up to 10 new posts, newest first (board 38)
//   node pages2scrape.js --scrape --max=1 --limit=20   one post, 20 commenters (a small test)
//   node pages2scrape.js --bios [--bios-max=30]   visit queued leads' profiles (default 30, ceiling 60 a run)
//   node pages2scrape.js --mark-done <code...>    record posts as handled without scraping
//
// Account: @thebeatbox__ (a member of the chat). P2S_ACCOUNT=<account> changes it; @heyiris.io and
// @thediscoverpage_ are refused. It only reads: no DMs, comments, follows or likes.
// One browser per account: it refuses to start while a SOM batch or the reply capture is running.
// It stops at the first login page, challenge or rate-limit answer and says so (exit 3).
//
// Files (all in ~/.iris/data, none of them in the install directory, so an update cannot remove them):
//   pages2scrape-ledger.json   { <post code>: { user, date, status: scraped|skipped|failed, profiles, at } }
//   pages2scrape-bios.json     { <handle>: { lead_id, post, status: pending|done|private|notfound|failed, at } }
//   pages2scrape-lists.json    optional { "skip": [...], "creators": [...] } added to the built-in lists
//
// THIS FILE LIVES IN THE REPO (FREELABEL/iris-daemon, som/). The first one was written straight
// into ~/.iris/bridge/som and a daemon update replaced the directory. Change it in the repo.

const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync, execSync } = require('child_process')
const lib = require('./helpers/pages2scrape-lib')
const bio = require('./helpers/bio-contacts')
const igParse = require('./helpers/providers/ig-profile-parse')

const DATA = process.env.P2S_DATA_DIR || path.join(os.homedir(), '.iris', 'data')
const LEDGER = path.join(DATA, 'pages2scrape-ledger.json')
const BIOS = path.join(DATA, 'pages2scrape-bios.json')
const LISTS = path.join(DATA, 'pages2scrape-lists.json')
const CHAT = process.env.P2S_CHAT || 'PAGES2SCRAPE'
const ACCOUNT = lib.normHandle(process.env.P2S_ACCOUNT || lib.DEFAULT_ACCOUNT)
const SESSION = process.env.BROWSER_SESSION_FILE || path.join(__dirname, `instagram-auth-${ACCOUNT}.json`)
const API = process.env.LEADGEN_API_URL || 'https://raichu.heyiris.io/api/v1'
const PROGRESS_DIR = process.env.OUTPUT_DIR || path.join(__dirname, '../../test-results/leadgen')

class Stop extends Error {}                      // Instagram wants a person: stop everything
const die = (msg, code = 1) => { console.error(`pages2scrape: ${msg}`); process.exit(code) }
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function token () {
  if (process.env.HEYIRIS_TOKEN) return process.env.HEYIRIS_TOKEN
  try {
    const m = fs.readFileSync(path.join(os.homedir(), '.iris', 'sdk', '.env'), 'utf8').match(/^IRIS_API_KEY=(.+)$/m)
    if (m) return m[1].trim()
  } catch { /* fall through */ }
  die('no IRIS token: set HEYIRIS_TOKEN (or IRIS_API_KEY in ~/.iris/sdk/.env)')
}

// Our own and our ancestors' PIDs, so the busy check never counts this run (or the shell that started it).
function ownPids () {
  const out = [process.pid]
  let p = process.pid
  for (let i = 0; i < 64; i++) {
    let pp
    try { pp = parseInt(execSync(`ps -o ppid= -p ${p}`, { encoding: 'utf8' }).trim(), 10) } catch { break }
    if (!Number.isInteger(pp) || pp <= 1 || out.includes(pp)) break
    out.push(pp); p = pp
  }
  return out
}

function envOf (pid) {                            // Linux only; elsewhere unknown → counted as busy
  try {
    const env = {}
    for (const kv of fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
      const i = kv.indexOf('=')
      if (i > 0 && ['IG_ACCOUNT', 'P2S_ACCOUNT', 'CAPTURE_ACCOUNTS'].includes(kv.slice(0, i))) env[kv.slice(0, i)] = kv.slice(i + 1)
    }
    return env
  } catch { return null }
}

function refuseIfBusy () {
  const busy = lib.busyOnAccount(lib.parsePs(execSync('ps -eo pid=,args=', { encoding: 'utf8', maxBuffer: 16 << 20 })), ACCOUNT, { spare: ownPids(), envOf })
  if (busy.length === 0) return
  console.error(`pages2scrape: @${ACCOUNT}'s browser is in use — one browser per account. Running now:`)
  for (const p of busy.slice(0, 5)) console.error(`  ${p.pid}  ${p.args.slice(0, 110)}`)
  console.error('Wait for it to finish, then run this again.')
  process.exit(2)
}

async function openBrowser () {
  const { chromium } = require('playwright')
  const browser = await chromium.launch()
  // A plain Chrome user agent: the headless one names itself, and this login should look like the
  // browser it was saved from.
  const major = browser.version().split('.')[0]
  const platform = process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64'
  const context = await browser.newContext({
    storageState: SESSION,
    viewport: { width: 1280, height: 900 },
    userAgent: `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
  })
  const page = await context.newPage()
  return { browser, page }
}

function mustBeServing (page, extra = {}) {
  const why = lib.stopSignal({ url: page.url(), ...extra })
  if (why) throw new Stop(why)
}

// ── Read the chat ───────────────────────────────────────────────────

async function readChat () {
  const { browser, page } = await openBrowser()
  const found = new Map()
  let inboxHtml = ''
  page.on('response', async (r) => {
    try {
      if (r.url().includes('/direct/inbox') && r.request().resourceType() === 'document') { inboxHtml = await r.text(); return }
      const s = await r.text()
      if (!s.includes('target_url')) return
      for (const payload of lib.parseBodies(s)) lib.collectShares(payload, found)
    } catch { /* a response we cannot read is not a share */ }
  })
  try {
    // Thread ids differ per member, so open the inbox and click the chat by name.
    await page.goto('https://www.instagram.com/direct/inbox/', { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page.waitForTimeout(8000)
    mustBeServing(page)
    const viewer = lib.normHandle(lib.viewerUsernameFromHtml(inboxHtml))
    if (viewer && viewer !== ACCOUNT) throw new Stop(`the saved login is @${viewer}, not @${ACCOUNT} — nothing was read`)
    for (const t of ['Not Now', 'Not now']) {
      const b = page.getByRole('button', { name: t })
      if (await b.count()) await b.first().click().catch(() => {})
    }
    const chat = page.getByText(CHAT, { exact: false }).first()
    if (!(await chat.isVisible({ timeout: 15000 }).catch(() => false))) {
      mustBeServing(page)
      throw new Error(`the "${CHAT}" chat is not in @${ACCOUNT}'s inbox (is the account still a member?)`)
    }
    await chat.click()
    await page.waitForTimeout(8000)
    mustBeServing(page)
    // Scroll back through the chat; stop once several scrolls in a row bring nothing new.
    let quiet = 0
    for (let i = 0; i < 40 && quiet < 6; i++) {
      const before = found.size
      await page.mouse.move(870, 300)
      await page.mouse.wheel(0, -3000)
      await page.waitForTimeout(lib.jitter(1300))
      quiet = found.size === before ? quiet + 1 : 0
    }
    mustBeServing(page)
  } finally {
    await browser.close()
  }
  return [...found.values()]
}

// ── Scrape one post ─────────────────────────────────────────────────

function scrapePost (post, opts) {
  const { campaignCommand, hasXvfbRun } = require('./som-lock')
  const run = campaignCommand(process.platform, process.env, hasXvfbRun(), 'som.js',
    [opts.campaign, 'mode=scrape', `ig=${ACCOUNT}`, `target=${post.url}`, 'discovery=comments', `limit=${opts.limit}`])
  const out = execFileSync(run.cmd, run.args, {
    cwd: __dirname,
    env: { ...process.env, HEYIRIS_TOKEN: opts.token, NO_NEW_LIMIT: '10', IG_ACCOUNT: ACCOUNT },
    timeout: 900000,
    encoding: 'utf8',
    maxBuffer: 64 << 20,
  })
  return lib.parseScrapeOutput(out)
}

// The progress file the scraper wrote for this post (it lists the leads it created).
function progressFor (post, summary, since) {
  const files = []
  if (summary.progressFile) files.push(summary.progressFile)
  try {
    for (const f of fs.readdirSync(PROGRESS_DIR)) {
      const full = path.join(PROGRESS_DIR, f)
      if (/^leadgen-progress-.*\.json$/.test(f) && fs.statSync(full).mtimeMs >= since) files.push(full)
    }
  } catch { /* no directory: nothing to queue */ }
  for (const f of files) {
    try {
      const p = JSON.parse(fs.readFileSync(f, 'utf8'))
      const share = lib.parseShareUrl(p.config && p.config.targetUrl)
      if (share && share.code === post.code) return p
    } catch { /* unreadable: try the next */ }
  }
  return null
}

// ── Profile visits (--bios) ─────────────────────────────────────────

async function api (method, urlPath, tok, body) {
  const r = await fetch(`${API}${urlPath}`, {
    method,
    headers: { Authorization: `Bearer ${tok}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  let json = null
  try { json = await r.json() } catch { /* not JSON */ }
  return { ok: r.ok, status: r.status, json }
}

// One profile, read the cheapest way that works. Measured on this machine: Instagram's profile
// endpoint answers 404 for real profiles (every SOM run since 2026-11 fell through to the page's
// description), so a 404 there says nothing about the profile. Order: the endpoint, the profile
// data the page itself is served with, the page description. "Gone" is only what the page says is gone.
async function readProfile (page, handle) {
  let docHtml = ''
  const onDoc = async (r) => {
    try { if (r.request().resourceType() === 'document' && r.url().toLowerCase().includes(`/${handle.toLowerCase()}`)) docHtml = await r.text() } catch { /* no body */ }
  }
  page.on('response', onDoc)
  await page.goto(`https://www.instagram.com/${handle}/`, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await page.waitForTimeout(lib.jitter(3500))
  page.off('response', onDoc)
  mustBeServing(page)
  await page.mouse.wheel(0, 300 + Math.floor(Math.random() * 500))
  await page.waitForTimeout(lib.jitter(1500))

  const res = await page.evaluate(async (u) => {
    try {
      const r = await fetch(`/api/v1/users/web_profile_info/?username=${encodeURIComponent(u)}`, {
        headers: { 'x-ig-app-id': '936619743392459' }, credentials: 'include',
      })
      let body = null
      try { body = await r.json() } catch { /* not JSON */ }
      return { status: r.status, body }
    } catch (e) { return { status: 0, body: null } }
  }, handle).catch(() => ({ status: 0, body: null }))
  if (res.status !== 404) mustBeServing(page, { status: res.status, body: res.body })

  const dom = await page.evaluate(() => {
    const link = document.querySelector('header a[href*="l.instagram.com"]') || document.querySelector('header a[rel~="me"]')
    const text = document.body ? document.body.innerText || '' : ''
    return {
      gone: /Sorry, this page isn't available|Page Not Found|Profile isn't available/i.test(document.title + ' ' + text.slice(0, 4000)),
      link: link ? link.getAttribute('href') || '' : '',
      desc: document.querySelector('meta[name="description"]')?.getAttribute('content') ||
        document.querySelector('meta[property="og:description"]')?.getAttribute('content') || '',
    }
  }).catch(() => ({ gone: false, link: '', desc: '' }))

  let via = 'api'
  let user = null
  let stats = igParse.fromWebProfileInfo(res.body)
  if (stats) user = res.body.data.user
  if (!stats) {
    user = bio.normalizeProfileUser(bio.findProfileUser(lib.jsonBlobsFromHtml(docHtml, '"biography"'), handle))
    stats = user ? igParse.fromWebProfileInfo({ data: { user } }) : null
    if (stats) { via = 'page'; stats.source = 'page' }
  }
  if (!stats) {
    const meta = igParse.fromMetaDescription(dom.desc)
    if (meta) {
      via = 'meta'; user = null
      stats = { ...meta, username: handle, isVerified: undefined, isPrivate: undefined, isBusiness: undefined, externalUrl: '', category: '', city: null }
    }
  }
  if (!stats) return dom.gone ? { missing: true } : { unreadable: true, apiStatus: res.status }
  if (!stats.externalUrl && dom.link) stats.externalUrl = bio.unwrapInstagramLink(new URL(dom.link, 'https://www.instagram.com').toString())
  return { stats, user, via }
}

// Leads from posts scraped before the queue existed (or whose run died after creating them): every
// progress file for a post the ledger calls scraped is offered to the queue, oldest scrape first.
function backfillQueue (queue) {
  const ledger = lib.loadJson(LEDGER)
  let files = []
  try { files = fs.readdirSync(PROGRESS_DIR).filter(f => /^leadgen-progress-.*\.json$/.test(f)) } catch { return 0 }
  let added = 0
  for (const f of files) {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(PROGRESS_DIR, f), 'utf8'))
      const share = lib.parseShareUrl(p.config && p.config.targetUrl)
      if (!share || !ledger[share.code] || ledger[share.code].status !== 'scraped') continue
      added += lib.queueFromProgress(queue, p, share.code, p.startedAt || fs.statSync(path.join(PROGRESS_DIR, f)).mtime)
    } catch { /* unreadable progress file: skip */ }
  }
  return added
}

async function biosPass (max, tok) {
  const queue = lib.loadJson(BIOS)
  if (backfillQueue(queue) > 0) lib.saveJson(BIOS, queue)
  const todo = lib.nextBios(queue, max)
  const pending = Object.values(queue).filter(v => v && v.status === 'pending').length
  console.log(`\nProfile pass as @${ACCOUNT}: ${todo.length} of ${pending} queued profile(s) this run`)
  if (todo.length === 0) return
  const tally = { read: 0, private: 0, missing: 0, failed: 0, bio: 0, link: 0, email: 0, email_in_bio: 0, phone: 0, website: 0, category: 0, followers: 0, wrote_email: 0, wrote_phone: 0, wrote_website: 0, api: 0, page: 0, meta: 0 }
  const { browser, page } = await openBrowser()
  let stopped = ''
  let empty = []                                  // profiles in a row that gave nothing
  try {
    await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page.waitForTimeout(lib.jitter(4000))
    mustBeServing(page)
    for (let i = 0; i < todo.length; i++) {
      const item = todo[i]
      const at = `[${i + 1}/${todo.length}]`
      const mark = (status, extra = {}) => { queue[item.handle] = { ...queue[item.handle], status, ...extra, at: new Date().toISOString() }; lib.saveJson(BIOS, queue) }
      // The same pause after every profile, whatever came back: a miss is still a page view.
      if (i > 0) {
        await sleep(lib.jitter(9000))
        if (i % 10 === 0) await sleep(lib.jitter(30000))
      }
      const got = await readProfile(page, item.handle)
      if (got.missing || got.unreadable) {
        if (got.missing) { tally.missing++; mark('notfound'); console.log(`  ${at} the page says this profile is gone`) } else {
          tally.failed++; mark('failed', { error: `profile could not be read (endpoint HTTP ${got.apiStatus})` }); console.log(`  ${at} not readable (endpoint HTTP ${got.apiStatus})`)
        }
        empty.push(item.handle)
        if (empty.length >= 3) {
          // Three in a row is the reader or the account, not three profiles. Put them back and stop.
          for (const h of empty) { queue[h] = { ...queue[h], status: 'pending' }; delete queue[h].error }
          lib.saveJson(BIOS, queue)
          tally.missing = 0; tally.failed = Math.max(0, tally.failed - empty.length)
          stopped = 'three profiles in a row gave nothing, so nothing more was opened (they are back in the queue)'
          break
        }
        continue
      }
      empty = []
      const lead = await api('GET', `/leads/${item.lead_id}`, tok)
      if (!lead.ok) { tally.failed++; mark('failed', { error: `lead GET ${lead.status}` }); console.log(`  ${at} lead #${item.lead_id}: HTTP ${lead.status}`); continue }
      const { body, found } = bio.bioLeadUpdate(got.stats, got.user, (lead.json && lead.json.data) || {})
      const put = await api('PUT', `/leads/${item.lead_id}`, tok, body)
      if (!put.ok) { tally.failed++; mark('failed', { error: `lead PUT ${put.status}` }); console.log(`  ${at} lead #${item.lead_id}: save failed (HTTP ${put.status})`); continue }
      tally.read++
      tally[got.via]++
      if (got.stats.isPrivate) tally.private++
      for (const k of ['bio', 'link', 'email', 'email_in_bio', 'phone', 'website', 'category', 'followers', 'wrote_email', 'wrote_phone', 'wrote_website']) if (found[k]) tally[k]++
      mark(got.stats.isPrivate ? 'private' : 'done', { found, via: got.via })
      // Counts only on screen: who published what is on the lead, not in a terminal log.
      console.log(`  ${at} lead #${item.lead_id} saved (${got.via})` +
        `${found.bio ? ' · bio' : ''}${found.link ? ' · link' : ''}${found.email ? ' · email' : ''}${found.phone ? ' · phone' : ''}`)
    }
  } catch (e) {
    if (!(e instanceof Stop)) throw e
    stopped = e.message
  } finally {
    await browser.close()
  }
  console.log(`\nProfiles read: ${tally.read} (profile endpoint ${tally.api} · page data ${tally.page} · page description ${tally.meta}) · private ${tally.private} · gone ${tally.missing} · failed ${tally.failed}`)
  console.log(`Published on the profile: follower count ${tally.followers} · bio ${tally.bio} · link in bio ${tally.link} · category ${tally.category} · email ${tally.email} (${tally.email_in_bio} written in the bio) · phone ${tally.phone} · website ${tally.website}`)
  console.log(`Saved to empty lead fields: email ${tally.wrote_email} · phone ${tally.wrote_phone} · website ${tally.wrote_website}`)
  if (stopped) throw new Stop(stopped)
}

// ── Main ────────────────────────────────────────────────────────────

async function main () {
  let args
  try { args = lib.parseArgs(process.argv.slice(2)) } catch (e) { die(e.message) }
  if (args.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 27).map(l => l.replace(/^\/\/ ?/, '')).join('\n'))
    return
  }

  if (args.markDone) {
    const ledger = lib.loadJson(LEDGER)
    for (const c of args.markDone) ledger[c] = { ...(ledger[c] || {}), status: (ledger[c] && ledger[c].status) || 'scraped', at: new Date().toISOString() }
    lib.saveJson(LEDGER, ledger)
    console.log(`marked ${args.markDone.length}`)
    return
  }

  const refusal = lib.accountRefusal(ACCOUNT)
  if (refusal) die(refusal)
  if (!fs.existsSync(SESSION)) die(`no saved login for @${ACCOUNT} (${path.basename(SESSION)}). Log it in first: iris som login ${ACCOUNT}`)
  refuseIfBusy()
  const tok = (args.scrape || args.bios) ? token() : null

  try {
    if (!args.bios || args.scrape) {
      const ledger = lib.loadJson(LEDGER)
      const { ownedHandles } = require('./helpers/ig-accounts')
      const lists = lib.loadLists({ file: LISTS, owned: ownedHandles() })
      const posts = await readChat()
      const { fresh, toScrape, skipped } = lib.plan(posts, ledger, lists)
      console.log(`${CHAT} (read as @${ACCOUNT}): ${posts.length} posts in the chat · ${fresh.length} new · ${toScrape.length} to scrape · ${skipped.length} skipped`)
      for (const p of toScrape) console.log(`  ${p.date}  @${p.user || '?'}  ${p.url}`)
      for (const p of skipped) console.log(`  ${p.date}  @${p.user}  skipped: ${p.reason}`)
      if (posts.length === 0) console.log('  (no shared posts were read — if the chat has posts, Instagram changed what it sends; nothing was written)')

      if (args.scrape) {
        // Only now is anything written: list mode leaves the ledger alone.
        for (const p of skipped) ledger[p.code] = lib.ledgerEntry(p, 'skipped', { reason: p.reason })
        if (skipped.length) lib.saveJson(LEDGER, ledger)
        const queue = lib.loadJson(BIOS)
        let done = 0; let leads = 0
        for (const post of toScrape.slice(0, args.max)) {
          console.log(`\n=== @${post.user || '?'} ${post.url}`)
          const started = Date.now()
          let failed = ''
          try {
            const s = scrapePost(post, { ...args, token: tok })
            if (!s.complete) failed = 'the scraper finished without a summary (login missing or expired?)'
            else {
              ledger[post.code] = lib.ledgerEntry(post, 'scraped', { profiles: s.profiles ?? 0, created: s.created ?? 0 })
              const queued = lib.queueFromProgress(queue, progressFor(post, s, started), post.code)
              lib.saveJson(BIOS, queue)
              done++; leads += s.created ?? 0
              console.log(`  ✓ ${s.profiles ?? 0} profiles · ${s.created ?? 0} new leads · ${s.duplicates ?? 0} already on a board · ${queued} queued for the profile pass`)
            }
          } catch (e) {
            failed = String((e && e.message) || e).split('\n')[0].slice(0, 200)
          }
          if (failed) {
            ledger[post.code] = lib.ledgerEntry(post, 'failed', { error: failed })
            console.log(`  ✗ failed: ${failed}`)
          }
          lib.saveJson(LEDGER, ledger)
          if (failed) { console.log('  Stopping here: a failed post is looked at before the next one is tried.'); break }
        }
        console.log(`\nScraped ${done} post(s), ${leads} new lead(s). Ledger: ${LEDGER}`)
      }
    }
    if (args.bios) await biosPass(args.biosMax, tok)
  } catch (e) {
    if (!(e instanceof Stop)) throw e
    console.error(`\npages2scrape: STOPPED — ${e.message}.`)
    console.error(`Nothing else was opened. Check @${ACCOUNT} in a normal browser before running any automation on it.`)
    process.exit(3)
  }
}

if (require.main === module) main().catch(e => die((e && e.stack) || String(e)))
