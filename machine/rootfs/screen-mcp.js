#!/usr/bin/env node
// The machine's screen as agent tools (#196094). An MCP server over stdio that the engine starts on
// the desktop image only (supervisor.sh adds it to the engine config when /opt/iris-machine/DESKTOP
// exists). It drives the virtual screen :99 with xdotool and captures it with scrot.
//
// Tool names follow the Cua Driver contract where the two overlap (click, drag, scroll, move_cursor,
// type_text, press_key, hotkey, get_screen_size, get_cursor_position, list_windows), so an agent and
// a Hive computer_use task (daemon/computer-use-task.js) use one vocabulary. Added here: screenshot,
// which returns the screen as an image the model reads, and open_url.
//
// Rules:
//   - No shell, ever. Every action is execFile of a fixed binary with arguments checked here first.
//   - Children get DISPLAY, PATH and HOME only: not the engine's environment, which holds its keys.
//   - The browser is started through iris-agent-run when the machine has agent isolation, so it runs
//     as iris-agent with its profile in the agent's home, like every other agent command.
//   - Coordinates must be integers on the screen. Text and keys have length and character limits.
// Zero dependencies: MCP stdio is newline-delimited JSON-RPC 2.0.
'use strict'
const { execFile, spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const DISPLAY = process.env.DISPLAY || ':99'
const CHILD_ENV = { DISPLAY, PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME || '/tmp' }
const AGENT_RUN = process.env.IRIS_AGENT_RUN || ''
const BROWSER = process.env.IRIS_SCREEN_BROWSER || 'chromium'
const MAX_TEXT = 2000
const KEY_RE = /^[A-Za-z0-9_]+(\+[A-Za-z0-9_]+){0,4}$/

class ToolError extends Error {}

function run(cmd, args, { timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env: CHILD_ENV, timeout, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) return reject(new ToolError(`${cmd} failed: ${(stderr || err.message).toString().trim().slice(0, 300)}`))
      resolve(stdout.toString())
    })
  })
}

let geometry = null
async function screenSize() {
  if (!geometry) {
    const [w, h] = (await run('xdotool', ['getdisplaygeometry'])).trim().split(/\s+/).map(Number)
    if (!(w > 0 && h > 0)) throw new ToolError('the screen is not available (is this the desktop image?)')
    geometry = { width: w, height: h }
  }
  return geometry
}

// `mousemove --sync` waits for the pointer to move, so moving to where it already is hangs (#196910).
async function unpark(x, y) {
  try {
    const v = Object.fromEntries((await run('xdotool', ['getmouselocation', '--shell'])).trim().split('\n').map((l) => l.split('=')))
    if (v.X === x && v.Y === y) await run('xdotool', ['mousemove', String(Number(x) > 0 ? Number(x) - 1 : Number(x) + 1), y])
  } catch { /* the action itself reports */ }
}

async function point(a, xKey = 'x', yKey = 'y') {
  const { width, height } = await screenSize()
  const x = a[xKey], y = a[yKey]
  if (!Number.isInteger(x) || !Number.isInteger(y)) throw new ToolError(`${xKey} and ${yKey} must be whole numbers`)
  if (x < 0 || y < 0 || x >= width || y >= height) throw new ToolError(`(${x}, ${y}) is off the screen, which is ${width}x${height}`)
  await unpark(String(x), String(y))
  return [String(x), String(y)]
}

const BUTTONS = { left: '1', middle: '2', right: '3' }
const SCROLL = { up: '4', down: '5', left: '6', right: '7' }

function keyArg(k) {
  if (typeof k !== 'string' || !KEY_RE.test(k)) throw new ToolError(`not a key: ${JSON.stringify(k)}. Use X key names joined by +, e.g. Return, ctrl+l, shift+Tab`)
  return k
}

const TOOLS = {
  screenshot: {
    description: 'Capture the whole screen as a PNG image. Call it before acting and after, to see what happened.',
    schema: { type: 'object', properties: {} },
    async run() {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iris-screen-'))
      const file = path.join(dir, 'shot.png')
      try {
        await run('scrot', ['-p', '-o', file]) // -p: the pointer too, so a screenshot shows where IRIS last acted
        const data = fs.readFileSync(file).toString('base64')
        const { width, height } = await screenSize()
        return [{ type: 'image', data, mimeType: 'image/png' }, { type: 'text', text: `screen ${width}x${height}; coordinates are pixels from the top-left` }]
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
  },
  get_screen_size: {
    description: 'The screen size in pixels.',
    schema: { type: 'object', properties: {} },
    async run() { const g = await screenSize(); return `${g.width}x${g.height}` },
  },
  get_cursor_position: {
    description: 'Where the mouse pointer is.',
    schema: { type: 'object', properties: {} },
    async run() {
      const out = await run('xdotool', ['getmouselocation', '--shell'])
      const v = Object.fromEntries(out.trim().split('\n').map((l) => l.split('=')))
      return `x=${v.X} y=${v.Y}`
    },
  },
  click: {
    description: 'Click at a point on the screen.',
    schema: {
      type: 'object', required: ['x', 'y'],
      properties: {
        x: { type: 'integer' }, y: { type: 'integer' },
        button: { type: 'string', enum: ['left', 'middle', 'right'], default: 'left' },
        count: { type: 'integer', minimum: 1, maximum: 3, default: 1, description: '2 for a double click' },
      },
    },
    async run(a) {
      const [x, y] = await point(a)
      const b = BUTTONS[a.button || 'left']
      if (!b) throw new ToolError('button must be left, middle or right')
      const n = a.count == null ? 1 : a.count
      if (!Number.isInteger(n) || n < 1 || n > 3) throw new ToolError('count must be 1, 2 or 3')
      await run('xdotool', ['mousemove', '--sync', x, y, 'click', '--repeat', String(n), '--delay', '80', b])
      return `clicked ${a.button || 'left'} x${n} at (${x}, ${y})`
    },
  },
  move_cursor: {
    description: 'Move the mouse pointer without clicking (for hover menus).',
    schema: { type: 'object', required: ['x', 'y'], properties: { x: { type: 'integer' }, y: { type: 'integer' } } },
    async run(a) { const [x, y] = await point(a); await run('xdotool', ['mousemove', '--sync', x, y]); return `pointer at (${x}, ${y})` },
  },
  drag: {
    description: 'Press the left button at one point, move to another, release.',
    schema: {
      type: 'object', required: ['from_x', 'from_y', 'to_x', 'to_y'],
      properties: { from_x: { type: 'integer' }, from_y: { type: 'integer' }, to_x: { type: 'integer' }, to_y: { type: 'integer' } },
    },
    async run(a) {
      const [fx, fy] = await point(a, 'from_x', 'from_y')
      const [tx, ty] = await point(a, 'to_x', 'to_y')
      await run('xdotool', ['mousemove', '--sync', fx, fy, 'mousedown', '1', 'mousemove', '--sync', tx, ty, 'mouseup', '1'])
      return `dragged (${fx}, ${fy}) → (${tx}, ${ty})`
    },
  },
  scroll: {
    description: 'Scroll at a point. amount is in wheel steps.',
    schema: {
      type: 'object', required: ['x', 'y', 'direction'],
      properties: {
        x: { type: 'integer' }, y: { type: 'integer' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'integer', minimum: 1, maximum: 20, default: 3 },
      },
    },
    async run(a) {
      const [x, y] = await point(a)
      const b = SCROLL[a.direction]
      if (!b) throw new ToolError('direction must be up, down, left or right')
      const n = a.amount == null ? 3 : a.amount
      if (!Number.isInteger(n) || n < 1 || n > 20) throw new ToolError('amount must be 1 to 20')
      await run('xdotool', ['mousemove', '--sync', x, y, 'click', '--repeat', String(n), '--delay', '40', b])
      return `scrolled ${a.direction} ${n} at (${x}, ${y})`
    },
  },
  type_text: {
    description: 'Type text into whatever has focus. Click the field first.',
    schema: { type: 'object', required: ['text'], properties: { text: { type: 'string', maxLength: MAX_TEXT } } },
    async run(a) {
      if (typeof a.text !== 'string' || !a.text) throw new ToolError('text is required')
      if (a.text.length > MAX_TEXT) throw new ToolError(`text is over ${MAX_TEXT} characters; type it in parts`)
      await run('xdotool', ['type', '--delay', '12', '--', a.text], { timeout: 60000 })
      return `typed ${a.text.length} characters`
    },
  },
  press_key: {
    description: 'Press a key or a combination, e.g. Return, Tab, Escape, ctrl+l, ctrl+shift+t.',
    schema: { type: 'object', required: ['key'], properties: { key: { type: 'string' } } },
    async run(a) { const k = keyArg(a.key); await run('xdotool', ['key', '--', k]); return `pressed ${k}` },
  },
  hotkey: {
    description: 'Press keys together, e.g. ["ctrl", "l"].',
    schema: { type: 'object', required: ['keys'], properties: { keys: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 } } },
    async run(a) {
      if (!Array.isArray(a.keys) || !a.keys.length || a.keys.length > 5) throw new ToolError('keys must be 1 to 5 key names')
      const k = keyArg(a.keys.join('+'))
      await run('xdotool', ['key', '--', k])
      return `pressed ${k}`
    },
  },
  list_windows: {
    description: 'The visible windows: id, title and position.',
    schema: { type: 'object', properties: {} },
    async run() {
      let ids = []
      try { ids = (await run('xdotool', ['search', '--onlyvisible', '--name', '.'])).trim().split('\n').filter(Boolean) } catch { ids = [] }
      const rows = []
      for (const id of ids.slice(0, 40)) {
        try {
          const name = (await run('xdotool', ['getwindowname', id])).trim()
          const g = await run('xdotool', ['getwindowgeometry', '--shell', id])
          const v = Object.fromEntries(g.trim().split('\n').map((l) => l.split('=')))
          if (name) rows.push(`${id}  "${name}"  at (${v.X}, ${v.Y}) ${v.WIDTH}x${v.HEIGHT}`)
        } catch { /* the window closed while we looked */ }
      }
      return rows.length ? rows.join('\n') : 'no visible windows'
    },
  },
  open_url: {
    description: 'Open a web page (http, https or file) in the browser on this screen.',
    schema: { type: 'object', required: ['url'], properties: { url: { type: 'string' } } },
    async run(a) {
      let u
      try { u = new URL(a.url) } catch { throw new ToolError('not a URL') }
      if (!['http:', 'https:', 'file:'].includes(u.protocol)) throw new ToolError('only http, https and file URLs')
      // setsid -f: the browser leaves this process tree. The engine stops an MCP server's whole tree
      // when it restarts it or ends a run, and the browser (and the owner's view of it) must outlive that.
      const [cmd, args] = AGENT_RUN ? [AGENT_RUN, ['setsid', '-f', BROWSER, u.href]] : ['setsid', ['-f', BROWSER, u.href]]
      const child = spawn(cmd, args, { env: CHILD_ENV, detached: true, stdio: 'ignore' })
      child.on('error', () => {})
      child.unref()
      return `opening ${u.href}; take a screenshot in a few seconds to see it`
    },
  },
}

// ── MCP stdio ────────────────────────────────────────────────────────────────────────────────────
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n') }

async function handle(msg) {
  const { id, method, params } = msg
  if (id === undefined) return // a notification (e.g. notifications/initialized)
  try {
    if (method === 'initialize') {
      return send({ jsonrpc: '2.0', id, result: {
        protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'iris-screen', version: '1.0.0' },
      } })
    }
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} })
    if (method === 'tools/list') {
      return send({ jsonrpc: '2.0', id, result: { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.schema })) } })
    }
    if (method === 'tools/call') {
      const t = Object.prototype.hasOwnProperty.call(TOOLS, params && params.name) ? TOOLS[params.name] : null
      if (!t) return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `no such tool: ${params && params.name}` }] } })
      try {
        const out = await t.run((params && params.arguments) || {})
        const content = typeof out === 'string' ? [{ type: 'text', text: out }] : out
        return send({ jsonrpc: '2.0', id, result: { content } })
      } catch (e) {
        if (!(e instanceof ToolError)) throw e
        return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: e.message }] } })
      }
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } })
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e && e.message || e).slice(0, 300) } })
  }
}

if (require.main === module) {
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); continue }
      handle(msg)
    }
  })
  process.stdin.on('end', () => process.exit(0))
}

module.exports = { TOOLS, handle, ToolError }
