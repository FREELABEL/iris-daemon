'use strict'

/**
 * What a PERSON sees when this machine cannot open IRIS for them. A browser used to get the app's
 * JSON, {"error":"desktop_not_running"}, as a page. Apps still get the JSON; only a page load gets this.
 *
 * Self-contained: IRIS is closed, so there is nothing here to serve a font, a style or a script from.
 * The look is heyiris.io/app's (fl-iris-api webapp/launcher.blade.php): same tokens, same buttons.
 */

const START = '/__iris/start'
const RESTART = '/__iris/restart'
const STATE = '/__iris/state'
const LAUNCHER = 'https://heyiris.io/app'

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

const CSS = `:root{--ground:#0a0a0a;--line:#262626;--ink:#f2f2f2;--body:#a3a3a3;--muted:#8a8a8a;--btn:#f2f2f2;--btn-ink:#0a0a0a;color-scheme:dark}
@media (prefers-color-scheme:light){:root{--ground:#f4f3ef;--line:#e2e0da;--ink:#0b0a10;--body:#4a4858;--muted:#6b6879;--btn:#0b0a10;--btn-ink:#f4f3ef;color-scheme:light}}
*{box-sizing:border-box}[hidden]{display:none!important}
body{margin:0;min-height:100vh;background:var(--ground);color:var(--body);font:400 16px/1.55 'Instrument Sans','Helvetica Neue',Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:620px;margin:0 auto;padding:clamp(56px,18vh,190px) 20px 64px}
.name{font-size:14px;font-weight:600;color:var(--muted);margin:0 0 12px;overflow-wrap:anywhere}
h1{font-size:clamp(32px,5vw,48px);font-weight:700;line-height:1.04;letter-spacing:-.035em;color:var(--ink);margin:0 0 16px;text-wrap:balance}
p.lede{font-size:18px;margin:0 0 28px;max-width:540px}
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:12px 20px}
.btn{height:52px;padding:0 28px;border-radius:999px;border:0;background:var(--btn);color:var(--btn-ink);font-family:inherit;font-size:16px;font-weight:600;line-height:52px;text-decoration:none;cursor:pointer;display:inline-block}
.alt{font-size:15px;line-height:44px;color:var(--body);text-decoration:underline;text-underline-offset:3px}
.btn:focus-visible,.alt:focus-visible{outline:2px solid #22d3ee;outline-offset:3px}
.bar{height:4px;border-radius:2px;background:var(--line);overflow:hidden;margin:0 0 28px;max-width:420px}
.bar i{display:block;height:100%;width:38%;border-radius:2px;background:linear-gradient(90deg,#d946ef,#3b82f6 55%,#22d3ee);animation:s 1.6s ease-in-out infinite alternate}
@keyframes s{to{margin-left:62%}}@media (prefers-reduced-motion:reduce){.bar i{animation:none;width:100%}}`

const page = (title, name, inner, script = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · IRIS</title><style>${CSS}</style></head><body><main>${name ? `<p class="name">${esc(name)}</p>` : ''}${inner}</main>${script ? `<script>${script}</script>` : ''}</body></html>`

const pickAnother = `<a class="alt" href="${LAUNCHER}?pick=1">Choose another computer</a>`

/** The words for each state of the closed page. The script swaps between them as the state changes. */
const CLOSED = {
  restarting: ['IRIS Desktop is restarting', 'This usually takes under a minute, for example while it updates. This page opens it when it’s ready.'],
  starting: ['Starting IRIS Desktop', 'This usually takes a few seconds. This page opens it when it’s ready.'],
  closed: ['IRIS Desktop isn’t running on this computer', 'The computer is on, but the app is closed. You can start it from here.'],
  closed_no_start: ['IRIS Desktop isn’t running on this computer', 'The computer is on, but the app is closed. Open IRIS Desktop there and this page will connect.'],
  not_answering: ['IRIS isn’t answering', 'The computer is on, but IRIS isn’t replying. This page keeps trying. If it doesn’t come back in a minute or two, quit IRIS on that computer and open it again.'],
  stuck: ['IRIS is stuck on this computer', 'It stopped answering and won’t come back by itself. You can restart it from here.'],
  failed: ['IRIS Desktop didn’t start', 'We asked this computer to open it and it hasn’t answered. Someone may need to sign in to the computer first. This page keeps checking.']
}

const BUSY = ['restarting', 'starting', 'not_answering']
const BUTTON = { closed: 'Start IRIS Desktop', failed: 'Start IRIS Desktop', stuck: 'Restart IRIS Desktop' }

/** Good answers in a row, 2 s apart, before the page loads IRIS. */
const SETTLED = 3

/** The page for "IRIS Desktop is not running here". `state` is one of CLOSED's keys. */
function closedPage ({ state, name }) {
  const [h, p] = CLOSED[state]
  const busy = BUSY.includes(state)
  const inner = `<div role="status" aria-live="polite"><h1 id="h">${h}</h1><p class="lede" id="p">${p}</p></div>
<div class="bar" id="bar"${busy ? '' : ' hidden'}><i></i></div>
<div class="actions"><button class="btn" id="go" type="button"${BUTTON[state] ? '' : ' hidden'}>${BUTTON[state] || BUTTON.closed}</button>${pickAnother}</div>`
  // It asks this machine how it is every 2 s and loads IRIS after SETTLED good answers in a row, not
  // the first: IRIS Desktop restarts this daemon about a second after it opens, and loading then lands
  // on the browser's own error page (seen on a real Mac, 2026-12-29). Same for a refusal, which a
  // daemon still starting can give. A missed answer starts the count again.
  // `asked` is odd while a press is being carried out: closing a frozen engine takes seconds, and what
  // the machine says meanwhile (still stuck) would undo "Starting" and look like nothing happened. The header on the
  // POST is what proves the page is ours: another site cannot send it (the preflight refuses).
  const script = `(function(){var Y=${JSON.stringify(BUSY)},B=${JSON.stringify(BUTTON)},W=${JSON.stringify(CLOSED).replace(/</g, '\\u003c')},$=function(i){return document.getElementById(i)},cur=${JSON.stringify(state)},ok=0,asked=0;
function show(s){if(!W[s]||s===cur)return;cur=s;document.title=W[s][0]+' · IRIS';$('h').textContent=W[s][0];$('p').textContent=W[s][1];$('bar').hidden=Y.indexOf(s)<0;$('go').hidden=!B[s];if(B[s])$('go').textContent=B[s]}
function poll(){var a=asked;fetch('${STATE}',{cache:'no-store',credentials:'same-origin',signal:AbortSignal.timeout(5000)}).then(function(r){if(r.status===401||r.status===403)return 'running';return r.json().then(function(j){return j.state})}).then(function(s){if(s==='running'){if(++ok>=${SETTLED})return location.reload()}else{ok=0;if(a===asked&&!(a%2))show(s)}setTimeout(poll,2000)}).catch(function(){ok=0;setTimeout(poll,2000)})}
$('go').onclick=function(){var u=cur==='stuck'?'${RESTART}':'${START}';asked++;show('starting');fetch(u,{method:'POST',headers:{'x-iris-start':'1'},credentials:'same-origin'}).then(function(r){asked++;if(!r.ok)show('failed')}).catch(function(){asked++;show('failed')})};
setTimeout(poll,2000)})()`
  return page(h, name, inner, script)
}

/** Every other refusal a person can land on: what it means, and the one thing to do. */
const REFUSED = {
  unauthorized: ['Open this computer again', 'For your security, a link to a computer stops working after a while. Open it again to carry on where you were.', 'Open again', LAUNCHER],
  machine_key_changed: ['This computer needs reconnecting', 'Its security key changed. Its owner needs to open IRIS on it once, then you can open it again.', 'Try again', LAUNCHER],
  not_member: ['You don’t have access to this computer', 'Its owner has changed who can open it. Ask them if you need it back.', 'See your computers', `${LAUNCHER}?pick=1`],
  off: ['Browser access is off', 'On that computer, open IRIS, go to Settings, then Hive, and turn on access to this computer.', 'Try again', LAUNCHER]
}

function refusedPage (kind, name) {
  const [h, p, label, href] = REFUSED[kind]
  return page(h, name, `<h1>${h}</h1><p class="lede">${p}</p><div class="actions"><a class="btn" href="${href}">${label}</a>${href.endsWith('?pick=1') ? '' : pickAnother}</div>`)
}

/** Which page a JSON refusal becomes, or null to keep the JSON (the screen, a 404). */
const kindOf = (error) => ({
  unauthorized: 'unauthorized',
  machine_key_changed: 'machine_key_changed',
  'no longer a member': 'not_member',
  remote_access_off: 'off',
  phone_not_enabled: 'off'
})[error] || null

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
}

module.exports = { closedPage, refusedPage, kindOf, PAGE_HEADERS, START, RESTART, STATE }
