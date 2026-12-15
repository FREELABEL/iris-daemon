/**
 * Instagram COMMENTS on our recent posts -> the Inbox (#196665; channel `instagram_comment`).
 *
 * capture-replies.spec.ts reads DMs. Comments were read by nothing, so someone asking "how much?"
 * under a post never reached a person. With each account's own saved session (the same
 * instagram-auth-<account>.json the DM capture uses) this opens the profile, finds the recent posts
 * that have comments, opens each, and writes every comment that is not ours to /atlas/comms/ingest.
 * It reads what Instagram's pages load (helpers/ig-comments.js): the private web API now 404s.
 * Read-only: it never replies, likes or hides.
 *
 * Each account reports its run as `ig-comments:<account>` (collector-runs), so a logged-out or
 * broken reader shows FAILED in comms:coverage instead of looking like nobody commented.
 *
 * Env: HEYIRIS_TOKEN (required), CAPTURE_ACCOUNTS "account:board,..." (set by capture-replies.sh),
 *      COMMENT_POSTS (posts with comments to open per account, default 12), COMMENT_DAYS (14), DRY_RUN=1.
 */
import { test, Browser, Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
const { postsFrom, commentsFrom } = require('./helpers/ig-comments');

const TOKEN = process.env.HEYIRIS_TOKEN || process.env.IRIS_API_KEY || '';
const API_BASE = process.env.IRIS_FL_API_URL || 'https://raichu.heyiris.io';
const POSTS = parseInt(process.env.COMMENT_POSTS || '12', 10);
const DAYS = parseInt(process.env.COMMENT_DAYS || '14', 10);
const DRY_RUN = process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true';

function accounts(): string[] {
  return (process.env.CAPTURE_ACCOUNTS || process.env.IG_ACCOUNT || '')
    .split(',').map(p => p.trim().split(':')[0].replace(/^@/, '')).filter(Boolean);
}

async function api(pathname: string, body: Record<string, any>): Promise<any> {
  const r = await fetch(API_BASE + pathname, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${pathname} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json().catch(() => ({}));
}

async function report(account: string, run: { read?: number; written?: number; error?: string }) {
  if (DRY_RUN) return;
  try {
    await api('/api/v1/atlas/comms/collector-runs', {
      collector: `ig-comments:${account}`, channel: 'instagram_comment', source: `@${account}`,
      node: os.hostname(), every_minutes: 60, ...run,
    });
  } catch (e: any) { console.log(`  run not reported: ${e.message}`); }
}

/** Open a page and return every JSON payload it carried: embedded scripts and GraphQL responses. */
async function pageData(page: Page, url: string): Promise<any[]> {
  const got: any[] = [];
  const onResponse = async (r: any) => {
    if (!/\/(api\/)?graphql/.test(r.url())) return;
    try { got.push(JSON.parse(await r.text())); } catch {}
  };
  page.on('response', onResponse);
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(5000);
    const scripts: string[] = await page.evaluate(() =>
      Array.from(document.querySelectorAll('script[type="application/json"]')).map(s => s.textContent || ''));
    for (const t of scripts) { try { got.push(JSON.parse(t)); } catch {} }
  } finally {
    page.off('response', onResponse);
  }
  return got;
}

async function captureAccount(browser: Browser, account: string): Promise<{ read: number; written: number }> {
  const file = path.join(__dirname, `instagram-auth-${account}.json`);
  if (!fs.existsSync(file)) throw new Error(`no Instagram session file for @${account}`);
  const state = JSON.parse(fs.readFileSync(file, 'utf-8'));
  const context = await browser.newContext();
  try {
    await context.addCookies(state.cookies || []);
    const page = await context.newPage();
    const profile = await pageData(page, `https://www.instagram.com/${account}/`);
    const loggedOut = await page.evaluate(() => document.documentElement.className.includes('not-logged-in')
      || !!document.querySelector('input[name="password"]')).catch(() => false);
    if (loggedOut || /\/accounts\/login|\/challenge\//.test(page.url())) {
      throw new Error(`logged out: @${account}: not logged in (landed on ${page.url()})`);
    }
    // The profile grid: posts linked from this page, with the counts the page loaded for them.
    const linked: string[] = await page.evaluate(() => Array.from(new Set(
      Array.from(document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]'))
        .map(a => ((a.getAttribute('href') || '').match(/\/(?:p|reel)\/([^/?#]+)/) || [])[1]).filter(Boolean))) as string[]);
    if (!linked.length) {
      // A logged-out session sees an empty grid. Tell the two apart the way the DM capture does:
      // a signed-in session reaches the inbox, a signed-out one is sent elsewhere.
      await page.goto('https://www.instagram.com/direct/inbox/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(3000);
      if (!page.url().includes('/direct/')) throw new Error(`logged out: @${account}: not logged in (landed on ${page.url()})`);
      throw new Error(`read 0 posts on @${account}'s profile: treating as a failed read, not "no comments"`);
    }
    const counts = postsFrom(profile);
    const since = Date.now() / 1000 - DAYS * 86400;
    const todo = linked.filter(code => {
      const c = counts[code];
      return c && c.comments > 0 && (!c.at || c.at >= since);
    }).slice(0, POSTS);
    console.log(`  @${account}: ${linked.length} posts on the profile, ${todo.length} with comments in ${DAYS} days`);

    let read = 0, written = 0;
    for (const code of todo) {
      for (const c of commentsFrom(await pageData(page, `https://www.instagram.com/p/${code}/`), account)) {
        if (c.at < since) continue;
        read++;
        if (DRY_RUN) { console.log(`    ${code} @${c.handle}: ${c.text.slice(0, 70)}`); continue; }
        const r = await api('/api/v1/atlas/comms/ingest', {
          channel: 'instagram_comment', direction: 'inbound', from_identifier: `@${c.handle}`,
          body: c.text || '(comment with no text)', sent_at: new Date(c.at * 1000).toISOString(),
          external_message_id: `igc_${c.id}`,
          metadata: { kind: 'public_reply', account: `@${account}`, post_url: `https://www.instagram.com/p/${code}/` },
        });
        if (r?.data?.created ?? r?.created) written++;
      }
    }
    return { read, written };
  } finally {
    await context.close().catch(() => {});
  }
}

test('Capture Instagram comments on our recent posts — read-only', async ({ browser }) => {
  if (!TOKEN) throw new Error('HEYIRIS_TOKEN env var required');
  const list = accounts();
  test.setTimeout(Math.max(300_000, list.length * 240_000));
  const failed: string[] = [];
  for (const account of list) {
    try {
      const r = await captureAccount(browser, account);
      console.log(`  @${account}: ${r.read} comments, ${r.written} new`);
      await report(account, r);
    } catch (e: any) {
      console.log(`  COMMENTS FAILED @${account}: ${e.message}`);
      failed.push(`@${account}: ${e.message}`);
      await report(account, { error: String(e.message).slice(0, 400) });
    }
  }
  if (failed.length) throw new Error(`comment capture failed for ${failed.length} of ${list.length}:\n  ${failed.join('\n  ')}`);
});
