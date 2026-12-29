'use strict'

// A leftover engine for real, on whichever platform this is (#198122): real processes, the real
// process list, a parent that really exited, a stand-in engine that really hangs.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn, spawnSync } = require('child_process')
const { probe, leftoverEngine, closeLeftover, listMac } = require('../daemon/stuck-engine')

const win = process.platform === 'win32'
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const until = async (ok, what) => {
  for (let i = 0; i < 150; i++) { if (ok()) return; await new Promise((resolve) => setTimeout(resolve, 100)) }
  assert.fail(`timed out: ${what}`)
}

test('a hung engine whose app is gone is found and closed; one whose app is open is not', { skip: !win && process.platform !== 'darwin', timeout: 120_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'left behind '))
  const env = { LOCALAPPDATA: path.join(home, 'AppData', 'Local') }
  const dir = win ? path.join(env.LOCALAPPDATA, 'IRIS') : path.join(home, 'Applications', 'IRIS.app', 'Contents', 'MacOS')
  const ext = win ? '.exe' : ''
  const cliDir = path.join(home, '.iris', 'bin')
  for (const d of [dir, cliDir]) fs.mkdirSync(d, { recursive: true })
  const copy = (d, name) => { const f = path.join(d, name + ext); fs.copyFileSync(process.execPath, f); fs.chmodSync(f, 0o755); return f }
  const engine = copy(dir, 'iris-cli')
  const record = path.join(home, '.iris', 'desktop-engine.json')
  // Answers nothing: it listens, records itself, then never gives the event loop back (for 100 s at most).
  const script = path.join(home, 'engine.js')
  fs.writeFileSync(script, `const s=require('http').createServer(()=>{});s.listen(0,'127.0.0.1',()=>{const f=${JSON.stringify(record)};require('fs').writeFileSync(f+'.t',JSON.stringify({port:s.address().port,password:'p',pid:process.pid}),{mode:0o600});require('fs').renameSync(f+'.t',f);const e=Date.now()+100000;while(Date.now()<e);process.exit()})`)
  const mine = []
  t.after(async () => {
    for (const pid of mine) { try { process.kill(pid, 'SIGKILL') } catch {} }
    await until(() => !mine.some(alive), 'cleanup')
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  // The app: starts the engine and exits at once.
  const r = spawnSync(process.execPath, ['-e', `require('child_process').spawn(${JSON.stringify(engine)},[${JSON.stringify(script)}],{detached:true,stdio:'ignore',windowsHide:true}).unref()`])
  assert.strictEqual(r.status, 0, String(r.stderr))
  await until(() => fs.existsSync(record), 'the engine started')
  const { pid, port } = JSON.parse(fs.readFileSync(record, 'utf8'))
  mine.push(pid)

  // A developer's own IRIS may be open on the Mac this runs on: it is not part of this.
  const find = () => leftoverEngine({ home, env, ...(win ? {} : { list: async () => (await listMac()).filter((p) => !p.exe.startsWith('/Applications/IRIS.app/')) }) })
  assert.strictEqual(await probe({ base: `http://127.0.0.1:${port}`, authorization: 'x' }), false, 'it hangs')
  const t0 = Date.now()
  assert.strictEqual(await find(), pid)
  console.log(`listing processes took ${Date.now() - t0} ms`)

  const idle = (file) => { const c = spawn(file, ['-e', 'setTimeout(()=>{},100000)'], { stdio: 'ignore', windowsHide: true }); mine.push(c.pid); return c }
  const app = idle(copy(dir, 'IRIS'))
  await until(() => alive(app.pid), 'the app started')
  assert.strictEqual(await find(), null, 'IRIS is open')
  assert.strictEqual(await closeLeftover({ find }), false)
  assert.ok(alive(pid), 'so its engine was left alone')
  const exited = new Promise((resolve) => app.once('exit', resolve))
  app.kill('SIGKILL'); await exited

  idle(copy(cliDir, 'iris'))
  assert.strictEqual(await find(), pid, 'the IRIS command line running is not the app being open')
  assert.strictEqual(await closeLeftover({ find }), true)
  assert.ok(!alive(pid), 'closed')
  assert.strictEqual(await find(), null)
})
