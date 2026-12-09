import { test } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const lc = require('./helpers/linkedin-connect');

/**
 * LinkedIn connection invites with a note (#196091, epic #196088). The LinkedIn lane's connect mode.
 *
 * Sends ONLY what a person approved: APPROVED_FILE is the review screen's "Copy approved" output
 * ([{handle, leadId, post, comment, reply}]) or [{profileUrl, name, leadId, note}]. Drafts come from
 * `node som/linkedin-connect-drafts.js leads.json > drafts.json` and go through
 * ~/pages/som-review/build.py like every other social draft. Nothing here writes a note.
 *
 *   APPROVED_FILE=approved.json [DRY_RUN=0] npx playwright test som/linkedin-connect.spec.ts --config som/playwright.config.ts
 *
 * Env vars:
 *   APPROVED_FILE       — required
 *   DRY_RUN             — ON unless exactly "0"/"false". A dry run opens each profile and checks a
 *                         Connect button is there; it clicks nothing.
 *   LINKEDIN_CONNECT_DAILY_CAP — invites per day, default 15, hard ceiling 20
 *   LINKEDIN_NOTE_LIMIT — note length LinkedIn allows this account (300; 200 on a free account)
 *   LEDGER_FILE         — default ~/.iris/linkedin-connect-ledger.json
 *   LINKEDIN_AUTH_FILE  — default som/linkedin-auth.json, the same session the LinkedIn DM lane uses
 *   SEND_DELAY_MS       — base gap between invites, ±40% (default 90000, floor 30000)
 *   HEADLESS            — "1" to hide the browser
 *
 * Last stdout line: LINKEDIN_CONNECT_RESULT {json}
 */

const APPROVED_FILE = process.env.APPROVED_FILE || '';
const DRY_RUN: boolean = lc.isDryRun(process.env.DRY_RUN);
const DAILY_CAP: number = lc.clampDailyCap(process.env.LINKEDIN_CONNECT_DAILY_CAP);
const NOTE_LIMIT: number = lc.noteLimit(process.env.LINKEDIN_NOTE_LIMIT);
const LEDGER_FILE = process.env.LEDGER_FILE || lc.DEFAULT_LEDGER_FILE;
const AUTH_FILE = process.env.LINKEDIN_AUTH_FILE || path.join(__dirname, 'linkedin-auth.json');
const SEND_DELAY_MS = Math.max(30000, parseInt(process.env.SEND_DELAY_MS || '90000', 10) || 90000);

test.use({ headless: process.env.HEADLESS === '1' });

function finish(summary: any) {
  console.log('');
  console.log(`  ${summary.dry ? 'DRY RUN — no invite sent' : 'LINKEDIN CONNECT COMPLETE'}`);
  console.log(`  To invite: ${summary.targets.length}  |  Sent: ${summary.sent}  |  Skipped: ${summary.skipped.length}  |  Refused: ${summary.refused.length}  |  Failed: ${summary.failed}`);
  if (summary.stoppedReason) console.log(`  Stopped: ${summary.stoppedReason}`);
  console.log(lc.formatResultLine(summary));
}

const CONNECT = [
  'main button[aria-label^="Invite"][aria-label$="to connect"]',
  'main button:has-text("Connect")',
];

test('LinkedIn connect — approved invites only', async ({ page, context }) => {
  const summary: any = { ok: false, dry: DRY_RUN, dailyCap: DAILY_CAP, targets: [], skipped: [], refused: [], results: [], sent: 0, failed: 0, ledgerFile: LEDGER_FILE };

  if (!APPROVED_FILE || !fs.existsSync(APPROVED_FILE)) { summary.error = 'APPROVED_FILE is required (the review screen\'s "Copy approved" JSON)'; return finish(summary); }
  let raw: any;
  try { raw = JSON.parse(fs.readFileSync(APPROVED_FILE, 'utf8')); } catch (e: any) { summary.error = `APPROVED_FILE is not JSON: ${e.message}`; return finish(summary); }
  const { invites, refused } = lc.parseApproved(raw, { limit: NOTE_LIMIT });
  summary.refused = refused;
  const ledger = lc.readLedger(LEDGER_FILE);
  const { targets, skipped, left } = lc.selectInvites({ invites, ledger, dailyCap: DAILY_CAP });
  summary.targets = targets.map((t: any) => ({ name: t.name, profileUrl: t.profileUrl }));
  summary.skipped = skipped.map((s: any) => ({ name: s.name, profileUrl: s.profileUrl, reason: s.reason }));
  console.log(`  ${invites.length} approved · ${targets.length} to invite (${left} left of ${DAILY_CAP} today) · ${skipped.length} skipped · ${refused.length} refused${DRY_RUN ? '  [DRY RUN]' : ''}`);
  for (const r of refused) console.log(`    refused ${r.name}: ${r.reason}`);
  for (const s of skipped) console.log(`    skip ${s.name}: ${s.reason}`);
  if (!targets.length) { summary.ok = true; return finish(summary); }

  // ── Session: the LinkedIn lane's file ──
  if (!fs.existsSync(AUTH_FILE)) { summary.error = `no LinkedIn session: ${AUTH_FILE}`; return finish(summary); }
  const state = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf-8'));
  if (!state.cookies?.length) { summary.error = 'LinkedIn session file has no cookies'; return finish(summary); }
  await context.addCookies(state.cookies);
  await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForTimeout(2500);
  if (/\/login|\/authwall|\/checkpoint/.test(page.url())) {
    summary.error = 'session expired';
    summary.stoppedReason = 'LinkedIn session expired — re-save it before inviting';
    return finish(summary);
  }

  test.setTimeout(Math.max(600000, targets.length * (SEND_DELAY_MS * 1.4 + 60000) + 120000));
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    if (i > 0 && !DRY_RUN) {
      const gap = lc.jitterDelay(SEND_DELAY_MS);
      console.log(`    waiting ${Math.round(gap / 1000)}s before the next invite...`);
      await page.waitForTimeout(gap);
    }
    const r: any = { name: t.name, slug: t.slug, profileUrl: t.profileUrl, leadId: t.leadId, time: new Date().toISOString(), dry: DRY_RUN };
    try {
      await page.goto(t.profileUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.waitForTimeout(3000 + Math.random() * 2000);
      if (/\/login|\/authwall|\/checkpoint/.test(page.url())) throw new Error('session expired');
      if (await page.locator('text=Page not found').isVisible({ timeout: 1500 }).catch(() => false)) throw new Error('profile not found');

      if (await page.locator('main button:has-text("Pending")').first().isVisible({ timeout: 1500 }).catch(() => false)) {
        r.status = 'already pending';
      } else if (await page.locator('main span.dist-value:has-text("1st"), main span:text-is("· 1st")').first().isVisible({ timeout: 1500 }).catch(() => false)) {
        r.status = 'already connected';
      } else {
        let connect = null as any;
        for (const sel of CONNECT) {
          const b = page.locator(sel).first();
          if (await b.isVisible({ timeout: 2000 }).catch(() => false)) { connect = b; break; }
        }
        if (!connect) {
          // Connect is often under "More" when Follow is the primary action.
          const more = page.locator('main button[aria-label="More actions"], main button:has-text("More")').first();
          if (await more.isVisible({ timeout: 2000 }).catch(() => false)) {
            await more.click();
            await page.waitForTimeout(1200);
            const item = page.locator('div[role="button"][aria-label^="Invite"][aria-label$="to connect"], [role="menuitem"]:has-text("Connect")').first();
            if (await item.isVisible({ timeout: 2500 }).catch(() => false)) connect = item;
            else await page.keyboard.press('Escape');
          }
        }
        if (!connect) throw new Error('no Connect button (they may only allow Follow)');

        if (DRY_RUN) {
          // A dry run clicks nothing: the button being there is what it checks.
          if (await page.locator('[role="menu"]').first().isVisible({ timeout: 500 }).catch(() => false)) await page.keyboard.press('Escape');
          r.status = 'dry';
        } else {
          await connect.click();
          await page.waitForTimeout(1500);
          const addNote = page.locator('button[aria-label="Add a note"], button:has-text("Add a note")').first();
          if (!(await addNote.isVisible({ timeout: 4000 }).catch(() => false))) {
            const dismiss = page.locator('button[aria-label="Dismiss"]').first();
            if (await dismiss.isVisible({ timeout: 1000 }).catch(() => false)) await dismiss.click();
            throw new Error('no "Add a note" option — not sending an invite without its note');
          }
          await addNote.click();
          await page.waitForTimeout(800);
          if (await page.getByText(/personali[sz]ed (invitations|notes)|reached the (weekly|monthly)/i).first().isVisible({ timeout: 1500 }).catch(() => false)) {
            await page.keyboard.press('Escape');
            throw new Error('LinkedIn says the personalized invitations limit is reached');
          }
          const box = page.locator('textarea[name="message"], textarea#custom-message').first();
          await box.waitFor({ timeout: 5000 });
          await box.fill(t.note);
          await page.waitForTimeout(600);
          const typed = (await box.inputValue().catch(() => '')).trim();
          if (typed !== t.note) {
            await page.keyboard.press('Escape');
            throw new Error(`the note box holds ${typed.length} characters, not the approved ${t.note.length}: not sent`);
          }
          const send = page.locator('button[aria-label="Send invitation"], button[aria-label="Send now"], button:has-text("Send"):not([disabled])').first();
          await send.click();
          await page.waitForTimeout(2500);
          if (await page.getByText(/weekly invitation limit|invitation limit/i).first().isVisible({ timeout: 1500 }).catch(() => false)) {
            throw new Error('LinkedIn weekly invitation limit reached');
          }
          r.status = 'sent';
        }
      }
    } catch (err: any) {
      r.status = 'failed';
      r.error = String(err?.message || err).split('\n')[0].slice(0, 200);
      await page.screenshot({ path: `test-results/linkedin-connect-${t.slug}-fail.png` }).catch(() => {});
    }
    summary.results.push(r);
    // Written after every invite so a crash never forgets who was already invited.
    if (!DRY_RUN) lc.writeLedger(LEDGER_FILE, lc.appendLedger(lc.readLedger(LEDGER_FILE), [r]));
    if (r.status === 'sent') summary.sent++;
    if (r.status === 'failed') summary.failed++;
    console.log(`    ${r.status.toUpperCase()} ${t.name}${r.error ? ` — ${r.error}` : ''}`);
    if (lc.isStop(r)) { summary.stoppedReason = `${r.error} — stopped after ${i + 1} of ${targets.length}`; break; }
  }
  summary.ok = !summary.stoppedReason;
  if (summary.stoppedReason) summary.error = summary.stoppedReason;
  finish(summary);
});
