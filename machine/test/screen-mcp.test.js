// #196094 — the screen tools (machine/rootfs/screen-mcp.js), spoken to over stdio the way the engine
// does. xdotool and scrot are fakes on PATH that record their argv, so this runs on any machine;
// the real screen is checked on a built desktop image (machine-image.yml, desktop smoke).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SERVER = path.join(__dirname, '../rootfs/screen-mcp.js')
// A 1x1 PNG, so a screenshot has real bytes to return.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')

function fakes() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-fakes-'))
  const log = path.join(dir, 'calls.log')
  fs.writeFileSync(path.join(dir, 'png'), PNG)
  const xdotool = `#!/bin/sh
printf '%s\\n' "xdotool $*" >> "${log}"
printf 'env:%s\\n' "$(env | grep -c IRIS_API_KEY)" >> "${log}"
case "$1" in
  getdisplaygeometry) echo "1440 900" ;;
  getmouselocation) printf 'X=10\\nY=20\\nSCREEN=0\\nWINDOW=1\\n' ;;
  search) echo 4194305 ;;
  getwindowname) echo "smoke.html - Chromium" ;;
  getwindowgeometry) printf 'WINDOW=4194305\\nX=0\\nY=0\\nWIDTH=1440\\nHEIGHT=870\\nSCREEN=0\\n' ;;
esac
`
  const scrot = `#!/bin/sh
printf '%s\\n' "scrot $*" >> "${log}"
for a; do last="$a"; done
cp "${dir}/png" "$last"
`
  for (const [n, body] of [['xdotool', xdotool], ['scrot', scrot]]) {
    fs.writeFileSync(path.join(dir, n), body); fs.chmodSync(path.join(dir, n), 0o755)
  }
  return { dir, log }
}

function server(env = {}) {
  const f = fakes()
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: `${f.dir}:${process.env.PATH}`, HOME: os.tmpdir(), DISPLAY: ':99', IRIS_API_KEY: 'secret-must-not-reach-children', ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  let buf = ''; const waiting = new Map(); let next = 1
  child.stdout.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1)
      const w = waiting.get(msg.id); if (w) { waiting.delete(msg.id); w(msg) }
    }
  })
  const call = (method, params) => new Promise((resolve) => {
    const id = next++; waiting.set(id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const tool = async (name, args) => (await call('tools/call', { name, arguments: args })).result
  const calls = () => (fs.existsSync(f.log) ? fs.readFileSync(f.log, 'utf8') : '')
  const close = () => { child.stdin.end(); child.kill() }
  return { call, tool, calls, close }
}

const text = (r) => r.content.map((c) => c.text || '').join('')

test('screen: speaks MCP and lists the tools, with Cua Driver names where they overlap', async () => {
  const s = server()
  try {
    const init = await s.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })
    assert.equal(init.result.serverInfo.name, 'iris-screen')
    assert.ok(init.result.capabilities.tools)
    const names = (await s.call('tools/list', {})).result.tools.map((t) => t.name).sort()
    assert.deepEqual(names, ['click', 'drag', 'get_cursor_position', 'get_screen_size', 'hotkey', 'list_windows', 'move_cursor', 'open_url', 'press_key', 'screenshot', 'scroll', 'type_text'])
    const unknown = await s.call('nope', {})
    assert.equal(unknown.error.code, -32601)
  } finally { s.close() }
})

test('screen: a screenshot comes back as an image the model can read', async () => {
  const s = server()
  try {
    const r = await s.tool('screenshot', {})
    assert.ok(!r.isError, text(r))
    const img = r.content.find((c) => c.type === 'image')
    assert.equal(img.mimeType, 'image/png')
    assert.deepEqual(Buffer.from(img.data, 'base64'), PNG)
    assert.match(text(r), /1440x900/)
  } finally { s.close() }
})

test('screen: actions become exactly these xdotool calls', async () => {
  const s = server()
  try {
    assert.ok(!(await s.tool('click', { x: 230, y: 313 })).isError)
    assert.ok(!(await s.tool('click', { x: 5, y: 6, button: 'right', count: 2 })).isError)
    assert.ok(!(await s.tool('type_text', { text: '--help; rm -rf / $(id)' })).isError)
    assert.ok(!(await s.tool('press_key', { key: 'ctrl+l' })).isError)
    assert.ok(!(await s.tool('hotkey', { keys: ['ctrl', 'shift', 't'] })).isError)
    assert.ok(!(await s.tool('scroll', { x: 700, y: 400, direction: 'down', amount: 5 })).isError)
    assert.ok(!(await s.tool('drag', { from_x: 1, from_y: 2, to_x: 3, to_y: 4 })).isError)
    const log = s.calls()
    assert.match(log, /^xdotool mousemove --sync 230 313 click --repeat 1 --delay 80 1$/m)
    assert.match(log, /^xdotool mousemove --sync 5 6 click --repeat 2 --delay 80 3$/m)
    // Text goes after "--" as one argument: nothing in it is an option or reaches a shell.
    assert.match(log, /^xdotool type --delay 12 -- --help; rm -rf \/ \$\(id\)$/m)
    assert.match(log, /^xdotool key -- ctrl\+l$/m)
    assert.match(log, /^xdotool key -- ctrl\+shift\+t$/m)
    assert.match(log, /^xdotool mousemove --sync 700 400 click --repeat 5 --delay 40 5$/m)
    assert.match(log, /^xdotool mousemove --sync 1 2 mousedown 1 mousemove --sync 3 4 mouseup 1$/m)
  } finally { s.close() }
})

test('screen: the engine key never reaches a child process', async () => {
  const s = server()
  try {
    await s.tool('click', { x: 1, y: 1 })
    const counts = s.calls().match(/^env:\d+$/gm)
    assert.ok(counts.length > 0)
    assert.ok(counts.every((c) => c === 'env:0'), 'xdotool saw IRIS_API_KEY')
  } finally { s.close() }
})

test('screen: refuses what it should, as a tool error the model can read', async () => {
  const s = server()
  try {
    const refused = [
      ['click', { x: 1440, y: 10 }, /off the screen/],
      ['click', { x: -1, y: 10 }, /off the screen/],
      ['click', { x: 1.5, y: 10 }, /whole numbers/],
      ['click', { x: '10', y: 10 }, /whole numbers/],
      ['click', { x: 1, y: 1, count: 9 }, /count/],
      ['click', { x: 1, y: 1, button: 'side' }, /button/],
      ['press_key', { key: 'ctrl+l; id' }, /not a key/],
      ['press_key', { key: '--help' }, /not a key/],
      ['type_text', { text: 'x'.repeat(2001) }, /2000/],
      ['scroll', { x: 1, y: 1, direction: 'sideways' }, /direction/],
      ['open_url', { url: 'javascript:alert(1)' }, /only http/],
      ['open_url', { url: 'not a url' }, /not a URL/],
      ['rm', {}, /no such tool/],
      ['constructor', {}, /no such tool/],
    ]
    const before = s.calls().split('\n').filter((l) => /^xdotool (mousemove|key|type)/.test(l)).length
    for (const [name, args, why] of refused) {
      const r = await s.tool(name, args)
      assert.equal(r.isError, true, `${name} ${JSON.stringify(args)} was not refused`)
      assert.match(text(r), why)
    }
    const after = s.calls().split('\n').filter((l) => /^xdotool (mousemove|key|type)/.test(l)).length
    assert.equal(after, before, 'a refused call still acted on the screen')
  } finally { s.close() }
})

test('screen: the browser opens as the agent user when the machine has agent isolation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-run-'))
  const runLog = path.join(dir, 'run.log')
  const agentRun = path.join(dir, 'iris-agent-run')
  fs.writeFileSync(agentRun, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${runLog}"\n`); fs.chmodSync(agentRun, 0o755)
  const s = server({ IRIS_AGENT_RUN: agentRun })
  try {
    const r = await s.tool('open_url', { url: 'https://heyiris.io/' })
    assert.ok(!r.isError, text(r))
    for (let i = 0; i < 50 && !fs.existsSync(runLog); i++) await new Promise((res) => setTimeout(res, 20))
    assert.equal(fs.readFileSync(runLog, 'utf8').trim(), 'setsid -f chromium https://heyiris.io/', 'as the agent, and out of the engine\'s process tree')
  } finally { s.close() }
})

test('screen: the engine gets the tools on the desktop image only, and the models accept images', () => {
  const sup = fs.readFileSync(path.join(__dirname, '../rootfs/supervisor.sh'), 'utf8')
  assert.match(sup, /cp -f "\$M\/opencode\.json"[\s\S]*if \[ -f "\$M\/DESKTOP" \]; then[\s\S]*screen-mcp\.js[\s\S]*\nfi\n/, 'screen tools added only under the DESKTOP marker, after the config is copied')
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '../rootfs/opencode.json'), 'utf8'))
  assert.equal(cfg.mcp, undefined, 'the shared config has no screen: the plain image has no display')
  for (const [id, m] of Object.entries(cfg.provider.iris.models)) {
    assert.ok(m.modalities.input.includes('image'), `${id} cannot take a screenshot as input`)
  }
})
