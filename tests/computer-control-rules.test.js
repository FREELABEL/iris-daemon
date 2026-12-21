/**
 * The owner's computer-control rules, enforced on the machine (#196911, CU-10).
 *
 * IRIS Desktop › Settings › Computer control writes ~/.iris/computer-control.json; every
 * computer_use step reads it. These run the real task loop against a fake driver and a temp rules
 * file, so what is tested is the path production takes.
 */
const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const rules = require('../daemon/computer-control-rules')
const { runComputerUseTask } = require('../daemon/computer-use-task')

let dir
const env = () => ({ IRIS_COMPUTER_CONTROL_DIR: dir })
const write = (r) => fs.writeFileSync(path.join(dir, 'computer-control.json'), JSON.stringify(r))
const on = (extra = {}) => write({ version: 1, enabled: true, callers: { chat: true, cli: false, hive: true, mcp: {} }, apps: { TextEdit: 'allow', Notes: 'ask', '1Password': 'never' }, defaultApp: 'ask', ...extra })
const log = () => { try { return fs.readFileSync(path.join(dir, 'computer-control.log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) } catch { return [] } }

function driver (front = 'TextEdit') {
  const calls = []
  return {
    calls,
    front,
    async start () {},
    async call (tool, args) {
      calls.push({ tool, args })
      if (tool === 'list_apps') return { apps: [{ name: this.front, pid: 7, active: true, windows: [{ window_id: 70 }] }, { name: 'Notes', pid: 8, active: false, windows: [] }] }
      return { ok: true }
    },
    async stop () {}
  }
}
const task = (steps, config = {}) => ({ id: 't', type: 'computer_use', config: { desktop: 'host', steps, ...config } })
const check = (o) => rules.checkStep({ env: env(), ...o })
const run = (steps, drv, config) => runComputerUseTask(task(steps, config), { driver: drv, taskDir: dir, checkRules: (o) => check(o) })

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-rules-')) })
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('the rules file', () => {
  it('no file: no check, today\'s behaviour unchanged', async () => {
    assert.equal(await check({ tool: 'click', args: { x: 1, y: 1 }, listApps: async () => ({ apps: [] }) }), null)
    const drv = driver()
    const r = await run([{ tool: 'press_key', args: { key: 'Return' } }], drv)
    assert.equal(r.status, 'completed')
    assert.deepEqual(log(), [])
  })

  it('defaults: off, only the chat may ask, password managers and Terminal are Never', () => {
    const d = rules.defaultRules()
    assert.equal(d.enabled, false)
    assert.deepEqual(d.callers, { chat: true, cli: false, hive: false, mcp: {} })
    assert.equal(rules.ruleFor(d, 'Terminal'), 'never')
    assert.equal(rules.ruleFor(d, 'textedit'), 'ask')
  })

  it('a bad field takes its default, never "on"; a file that is not JSON refuses everything', async () => {
    write({ enabled: 'yes', callers: { hive: 1 } })
    const r = rules.readRules(env())
    assert.equal(r.rules.enabled, false)
    assert.equal(r.rules.callers.hive, false)
    fs.writeFileSync(path.join(dir, 'computer-control.json'), '{ nope')
    const g = await check({ tool: 'list_apps', args: {}, listApps: async () => ({ apps: [] }) })
    assert.equal(g.allowed, false)
    assert.match(g.reason, /can't be read/)
  })
})

describe('a step against the rules', () => {
  it('master switch off: refused, with a reason the agent can read, and logged', async () => {
    on({ enabled: false })
    const drv = driver()
    const r = await run([{ tool: 'click', args: { x: 1, y: 1 } }], drv)
    assert.equal(r.status, 'failed')
    assert.match(r.error, /turned off/)
    assert.equal(r.data.refused_by_owner.decision, 'refuse')
    assert.ok(!drv.calls.some(c => c.tool === 'click'), 'the click never reached the driver')
    assert.deepEqual(log().map(e => [e.verb, e.allowed]), [['click', false]])
  })

  it('other computers through Hive must be allowed', async () => {
    on({ callers: { chat: true, cli: false, hive: false, mcp: {} } })
    const r = await run([{ tool: 'list_apps' }], driver())
    assert.match(r.error, /other computers through Hive/)
  })

  it('Never refuses, even a step that only looks; the app in front is the one judged', async () => {
    on()
    const drv = driver('1Password')
    const r = await run([{ tool: 'get_desktop_state' }], drv)
    assert.equal(r.status, 'failed')
    assert.match(r.error, /"1Password" to Never/)
    assert.equal(log()[0].app, '1Password')
  })

  it('a flip to Never applies to the next step of a task already running, with no restart', async () => {
    on()
    const drv = driver('TextEdit')
    const orig = drv.call.bind(drv)
    let n = 0
    drv.call = async (tool, args) => {
      if (tool === 'type_text' && ++n === 1) on({ apps: { TextEdit: 'never' } })
      return orig(tool, args)
    }
    const r = await run([{ tool: 'type_text', args: { text: 'a' } }, { tool: 'type_text', args: { text: 'b' } }], drv)
    assert.equal(r.status, 'failed')
    assert.equal(r.data.steps_done, 1)
    assert.match(r.error, /Never/)
  })

  it('an irreversible step is refused even in an Allow app and even with confirmed: true', async () => {
    on()
    for (const step of [{ tool: 'press_key', args: { key: 'Return' } }, { tool: 'hotkey', args: { keys: ['cmd', 's'] } }, { tool: 'type_text', args: { text: 'hi\n' } }]) {
      const drv = driver('TextEdit')
      const r = await run([step], drv, { confirmed: true })
      assert.equal(r.status, 'failed', step.tool)
      assert.equal(r.data.refused_by_owner.decision, 'ask')
      assert.ok(!drv.calls.some(c => c.tool === step.tool))
    }
  })

  it('Allow runs; Ask refuses an action but lets IRIS look', async () => {
    on()
    assert.equal((await run([{ tool: 'type_text', args: { text: 'hello' } }], driver('TextEdit'))).status, 'completed')
    const ask = await run([{ tool: 'click', args: { x: 1, y: 1 } }], driver('Notes'))
    assert.match(ask.error, /Ask/)
    assert.equal((await run([{ tool: 'get_desktop_state' }], driver('Notes'))).status, 'completed')
  })

  it('focus_window is judged by the app it names; a task can narrow to an MCP client, never widen', async () => {
    on()
    const f = await run([{ tool: 'focus_window', args: { app: '1Password' } }], driver('TextEdit'))
    assert.match(f.error, /Never/)
    const m = await run([{ tool: 'type_text', args: { text: 'x' } }], driver('TextEdit'), { mcp_client: 'Cursor' })
    assert.match(m.error, /AI app "Cursor"/)
    on({ callers: { chat: true, cli: false, hive: true, mcp: { Cursor: true } } })
    assert.equal((await run([{ tool: 'type_text', args: { text: 'x' } }], driver('TextEdit'), { mcp_client: 'Cursor' })).status, 'completed')
  })
})
