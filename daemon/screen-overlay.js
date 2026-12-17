'use strict'

/**
 * "IRIS is controlling this computer" on a desktop IRIS machine's own screen (:99) — #196910 (CU-9).
 *
 * The browser has its pill and IRIS cursor (browser-agent/extension/watch-overlay.js, #196736). A
 * desktop task drives every app on the screen, so the marks cannot live inside a page: they are two
 * small always-on-top X windows that the person watching (noVNC, the phone's Watch screen) sees and
 * every screenshot captures.
 *
 *   pill    bottom centre, "IRIS is controlling this computer", while the task runs
 *   cursor  an "IRIS" tag just below-right of each point IRIS is about to click, scroll or move to,
 *           shown BEFORE the action (the same announce-then-act order as the browser cursor)
 *
 * HOW. xmessage (x11-utils, already on the desktop image) with override-redirect set: the window
 * manager never manages it, so it takes no focus (typing keeps going to the app), has no frame and
 * no taskbar entry. Each mark is its own process that we start and kill; moving a mark is a new
 * window, which also lands on top of anything opened since. The cursor tag sits OFFSET from the
 * point so it never covers what is being clicked.
 *
 * Nothing here may stop a task: every failure (no xmessage, no font) is swallowed and the task runs
 * unmarked. Children get DISPLAY, PATH and HOME only — never the daemon's environment and its keys.
 */

const { spawn: realSpawn, execFile } = require('child_process')

const PURPLE = '#7c3aed'
const PILL_TEXT = 'IRIS is controlling this computer'
const PILL_WIDTH = 254 // measured on the desktop image (helvetica bold 15, margins below)
const PILL_HEIGHT = 33
const BOTTOM_GAP = 26 // clears fluxbox's toolbar
const TAG_OFFSET = 8 // the tag's top-left corner sits just off the point, like a cursor's label
const LIFETIME_S = 3600 // backstop: a mark from a crashed daemon dies on its own

function base (font, margins) {
  const [lr, tb] = margins
  return [
    '-buttons', '', '-bg', PURPLE, '-fg', 'white', '-fn', font,
    '-timeout', String(LIFETIME_S),
    '-xrm', '*overrideRedirect:true', '-xrm', '*borderWidth:0',
    '-xrm', '*message.scrollVertical:never', '-xrm', '*message.scrollHorizontal:never',
    '-xrm', '*Form.defaultDistance:0', '-xrm', '*box.height:1',
    '-xrm', `*message.leftMargin:${lr}`, '-xrm', `*message.rightMargin:${lr}`,
    '-xrm', `*message.topMargin:${tb}`, '-xrm', `*message.bottomMargin:${tb}`
  ]
}

/** The xmessage argv for each mark. Pure, for tests. */
function pillArgs (screen) {
  const x = Math.max(0, Math.round((screen.width - PILL_WIDTH) / 2))
  const y = Math.max(0, screen.height - PILL_HEIGHT - BOTTOM_GAP)
  return [...base('-*-helvetica-bold-r-normal--15-*-*-*-*-*-iso8859-1', [14, 7]), '-geometry', `+${x}+${y}`, PILL_TEXT]
}
function cursorArgs (x, y, screen) {
  // Below-right of the point, flipped to the other side near the right/bottom edge.
  const tx = x + TAG_OFFSET + 40 > screen.width ? Math.max(0, x - TAG_OFFSET - 34) : x + TAG_OFFSET
  const ty = y + TAG_OFFSET + 20 > screen.height ? Math.max(0, y - TAG_OFFSET - 18) : y + TAG_OFFSET
  return [...base('-*-helvetica-bold-r-normal--11-*-*-*-*-*-iso8859-1', [5, 3]), '-geometry', `+${tx}+${ty}`, 'IRIS']
}

/** Where a step acts, if it acts at a point: [x, y] or null. */
function stepPoint (tool, args = {}) {
  const a = args || {}
  if (tool === 'drag' && Number.isInteger(a.from_x) && Number.isInteger(a.from_y)) return [a.from_x, a.from_y]
  if (['click', 'scroll', 'move_cursor'].includes(tool) && Number.isInteger(a.x) && Number.isInteger(a.y)) return [a.x, a.y]
  return null
}

function screenSizeOf (env) {
  return new Promise((resolve) => {
    execFile('xdotool', ['getdisplaygeometry'], { env, timeout: 5000 }, (err, out) => {
      const [w, h] = String(out || '').trim().split(/\s+/).map(Number)
      resolve(!err && w > 0 && h > 0 ? { width: w, height: h } : { width: 1440, height: 900 })
    })
  })
}

/**
 * createOverlay({ display, spawn, size, settleMs }) → { start, point, refresh, stop, shown }.
 * `spawn` and `size` are injected by tests; the defaults draw on the real screen.
 */
function createOverlay ({ display = process.env.DISPLAY || ':99', spawn = realSpawn, size, settleMs = 350 } = {}) {
  const env = { DISPLAY: display, PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME || '/tmp' }
  let screen = null
  let pill = null
  let tag = null
  const shown = []

  const open = (args) => {
    try {
      const child = spawn('xmessage', args, { env, stdio: 'ignore' })
      if (child && typeof child.on === 'function') child.on('error', () => {})
      return child
    } catch { return null }
  }
  const close = (child) => { try { if (child) child.kill('SIGTERM') } catch {} }
  const getScreen = async () => { if (!screen) screen = size || await screenSizeOf(env); return screen }

  return {
    shown,
    async start () {
      const s = await getScreen()
      pill = open(pillArgs(s))
      shown.push({ mark: 'pill' })
    },
    /** Put the IRIS cursor at (x, y), then give the watcher a moment to see it before the action. */
    async point (x, y) {
      const s = await getScreen()
      const next = open(cursorArgs(x, y, s))
      close(tag)
      tag = next
      shown.push({ mark: 'cursor', x, y })
      if (settleMs) await new Promise(r => setTimeout(r, settleMs))
    },
    /** A new pill on top of whatever the last step opened, then drop the old one (no flicker). */
    async refresh () {
      if (!pill) return
      const s = await getScreen()
      const next = open(pillArgs(s))
      await new Promise(r => setTimeout(r, 120))
      close(pill)
      pill = next
    },
    async stop () { close(tag); close(pill); tag = null; pill = null }
  }
}

module.exports = { createOverlay, pillArgs, cursorArgs, stepPoint, PILL_TEXT, PURPLE }
