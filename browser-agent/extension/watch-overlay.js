// IRIS watch mode — the content script (#196736). Draws, on every tab and frame of IRIS's own
// watch browser: a violet edge glow, the "IRIS is controlling this browser" pill (top frame only)
// and the IRIS cursor. Everything lives in a CLOSED shadow root that re-attaches itself when a
// page's framework re-renders <body> and drops foreign nodes.
//
// Only in the watch staging (daemon/browser-watch.js adds this file to the manifest); the plain
// session staging never draws anything on a page.
//
// THE CURSOR FOLLOWS IRIS, NOT THE PERSON. A page cannot tell CDP mouse events from real ones, so
// the runner posts window.postMessage({irisCursor:{x,y}}) (viewport pixels) before every hover
// and click, and the cursor glides there. The one other thing it trusts is an IRIS click: a lone
// move followed within 60 ms by a press, with no mouse stream around it.
(() => {
  if (window.__irisCursor) return; window.__irisCursor = 1;
  const host = document.createElement('iris-overlay');
  host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none';
  const root = host.attachShadow({ mode: 'closed' });
  const top = window.top === window;
  root.innerHTML = `<style>
    @keyframes p{0%,100%{opacity:.7}50%{opacity:1}}
    .c{position:fixed;left:0;top:0;width:26px;height:26px;transition:transform .45s cubic-bezier(.2,.8,.2,1);transform:translate(-40px,-40px)}
    .tag{position:absolute;left:20px;top:20px;font:600 11px/1 -apple-system,system-ui,sans-serif;color:#fff;background:#7c3aed;padding:4px 7px;border-radius:9px;white-space:nowrap}
    .glow{position:fixed;inset:0;box-shadow:inset 0 0 0 3px rgba(124,58,237,.9),inset 0 0 28px rgba(124,58,237,.45);animation:p 2.4s ease-in-out infinite}
    .pill{position:fixed;bottom:16px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:8px;font:600 13px/1 -apple-system,system-ui,sans-serif;color:#fff;background:#7c3aed;padding:8px 14px;border-radius:999px;box-shadow:0 6px 20px rgba(76,29,149,.35)}
    .dot{width:8px;height:8px;border-radius:50%;background:#fff;animation:p 1.2s ease-in-out infinite}
    .r{position:fixed;width:40px;height:40px;border-radius:50%;border:3px solid #7c3aed;transition:transform .5s ease-out,opacity .5s ease-out;transform:scale(.3)}
    .kb{position:fixed;left:50%;bottom:62px;transform:translateX(-50%);font:600 13px -apple-system,system-ui,sans-serif;color:#fff;background:rgba(20,16,32,.88);padding:8px 14px;border-radius:12px;opacity:0;transition:opacity .2s}
  </style>
  ${top ? '<div class="glow"></div><div class="pill" role="status"><span class="dot"></span>IRIS is controlling this browser</div>' : ''}
  <div class="kb"></div>
  <div class="c"><svg width="26" height="26" viewBox="0 0 24 24"><path d="M4 2l15 9.5-6.6 1.4L16 20l-2.6 1.3-3.6-7.2L4 19z" fill="#7c3aed" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg><div class="tag">IRIS</div></div>`;
  const c = root.querySelector('.c'), kb = root.querySelector('.kb');
  // Keep the overlay attached: frameworks that re-render <body> or <html> remove foreign nodes.
  const attach = () => { const p = document.body || document.documentElement; if (p && host.parentNode !== p) p.appendChild(host); };
  attach();
  document.addEventListener('DOMContentLoaded', attach);
  addEventListener('load', attach);
  setInterval(attach, 1000);
  const move = (x, y) => { c.style.transform = `translate(${x - 4}px,${y - 2}px)`; };
  // Follow IRIS, not the person. Chrome reports automation (CDP) mouse events and real ones
  // identically, and macOS sends a lone move whenever you switch Spaces onto this window, so a
  // bare move is never trusted. The cursor moves only on an IRIS click: a press that lands
  // within a few ms of a lone move, with no mouse stream around it. A controller can also place
  // it directly: window.postMessage({ irisCursor: { x, y } }, '*').
  let last = 0, humanUntil = 0, isolated = -1e9;
  addEventListener('mousemove', () => {
    const now = performance.now();
    if (now - last < 70) humanUntil = now + 400;
    last = now; isolated = now;
  }, true);
  addEventListener('mousedown', e => {
    const now = performance.now();
    if (now < humanUntil || now - isolated > 60) return;
    move(e.clientX, e.clientY);
    const r = document.createElement('div'); r.className = 'r';
    r.style.left = `${e.clientX - 20}px`; r.style.top = `${e.clientY - 20}px`;
    root.appendChild(r);
    requestAnimationFrame(() => { r.style.transform = 'scale(1.6)'; r.style.opacity = '0'; });
    setTimeout(() => r.remove(), 600);
  }, true);
  addEventListener('message', e => { const m = e.data && e.data.irisCursor; if (m && isFinite(m.x) && isFinite(m.y)) move(m.x, m.y); });
  let t; addEventListener('keydown', () => { kb.textContent = 'IRIS is typing…'; kb.style.opacity = '1'; clearTimeout(t); t = setTimeout(() => kb.style.opacity = '0', 900); }, true);
  window.__irisOverlay = () => !!host.isConnected;
})();
