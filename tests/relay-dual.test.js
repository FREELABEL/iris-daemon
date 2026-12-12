'use strict'

const test = require('node:test')
const assert = require('node:assert')
const tls = require('tls')
const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawn, execFileSync } = require('child_process')
const { createRelay, tokenFor } = require('../relay/server')

/**
 * One tunnel on TWO relays at once (#194957), with the real runner (relay/tunnel.js) on loopback
 * and real TLS. On 2026-12-02 the only relay ran on one home machine; it ran out of memory and no
 * phone could reach any machine. The property this pins: when one relay dies, the machine is still
 * reachable through the other WITHOUT anyone doing anything, and the runner says which is live.
 *
 *   home  relay: control relay.home.test, zone home.test   (the local, private one)
 *   cloud relay: control relay.cloud.test, zone cloud.test (the always-on fallback)
 */

const SECRET = 'dual-secret-' + crypto.randomBytes(8).toString('hex')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'relaydual-'))
const listen = (srv, port = 0) => new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv.address().port)))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function openssl (args) { execFileSync('openssl', args, { stdio: 'ignore' }) }

/** A self-signed certificate for `names`, signed with `keyFile` (made when absent). */
function cert (dir, names, keyFile, days = 90) {
  if (!fs.existsSync(keyFile)) openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyFile])
  const out = path.join(dir, `${names[0]}.pem`)
  openssl(['req', '-x509', '-key', keyFile, '-days', String(days), '-subj', `/CN=${names[0]}`,
    '-addext', `subjectAltName=${names.map((n) => 'DNS:' + n).join(',')}`, '-out', out])
  return fs.readFileSync(out)
}

async function until (check, ms, what) {
  const end = Date.now() + ms
  for (;;) {
    const v = check()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(100)
  }
}

function visit (port, host, ca) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/hello', method: 'GET',
      createConnection: () => tls.connect({ host: '127.0.0.1', port, servername: host, ca })
    }, (res) => {
      let text = ''
      res.on('data', (d) => { text += d })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('error', (e) => resolve({ error: e.code || e.message }))
    req.setTimeout(3000, () => req.destroy(new Error('timeout')))
    req.end()
  })
}

test('a tunnel on two relays keeps working when one relay dies, and comes back when it returns', { timeout: 60000 }, async (t) => {
  const work = tmp()
  const home = tmp()
  const certs = path.join(work, 'certs')
  fs.mkdirSync(certs)

  // The machine's own service, and its certificates — one per relay, one key, pre-issued so the
  // runner never asks a real CA (it skips ACME while a saved certificate has >30 days left).
  const app = http.createServer((req, res) => res.end(`MACHINE ${req.url}`))
  const appPort = await listen(app)
  const tdir = path.join(home, '.iris', 'tunnels', 'demo')
  fs.mkdirSync(path.join(tdir, 'relays', 'home'), { recursive: true })
  fs.mkdirSync(path.join(tdir, 'relays', 'cloud'), { recursive: true })
  const nodeKey = path.join(tdir, 'node.key')
  const homeNodeCert = cert(certs, ['demo.home.test'], nodeKey)
  const cloudNodeCert = cert(certs, ['demo.cloud.test'], nodeKey)
  fs.writeFileSync(path.join(tdir, 'relays', 'home', 'cert.pem'), homeNodeCert)
  fs.writeFileSync(path.join(tdir, 'relays', 'cloud', 'cert.pem'), cloudNodeCert)

  // Two relays, each with its own control certificate; the runner trusts both through NODE_EXTRA_CA_CERTS.
  const relayKey = path.join(certs, 'relay.key')
  const homeRelayCert = cert(certs, ['relay.home.test'], relayKey)
  const cloudRelayCert = cert(certs, ['relay.cloud.test'], relayKey)
  const ca = path.join(certs, 'ca.pem')
  fs.writeFileSync(ca, Buffer.concat([homeRelayCert, cloudRelayCert]))
  const mkRelay = (zone, control, c) => createRelay({ zone, relayHost: control, cert: c, key: fs.readFileSync(relayKey), secret: SECRET, heartbeatMs: 1000 })
  let homeRelay = mkRelay('home.test', 'relay.home.test', homeRelayCert)
  const cloudRelay = mkRelay('cloud.test', 'relay.cloud.test', cloudRelayCert)
  const homePort = await listen(homeRelay.server)
  const cloudPort = await listen(cloudRelay.server)

  const relays = [
    { id: 'home', host: 'relay.home.test', addr: '127.0.0.1', port: homePort, zones: ['home.test'] },
    { id: 'cloud', host: 'relay.cloud.test', addr: '127.0.0.1', port: cloudPort, zones: ['cloud.test'] }
  ]
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'relay', 'tunnel.js'), '--name', 'demo', '--port', String(appPort)], {
    env: { ...process.env, HOME: home, USERPROFILE: home, HIVE_TUNNEL_TOKEN: tokenFor(SECRET, 'demo'), HIVE_RELAYS: JSON.stringify(relays), NODE_EXTRA_CA_CERTS: ca },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  child.stderr.on('data', (d) => { out += d })
  t.after(async () => {
    child.kill('SIGKILL')
    await homeRelay.close().catch(() => {})
    await cloudRelay.close().catch(() => {})
    app.close()
  })

  const status = () => { try { return JSON.parse(fs.readFileSync(path.join(tdir, 'status.json'), 'utf8')) } catch { return null } }
  const up = (id) => { const s = status(); const r = s && s.relays.find((x) => x.id === id); return !!(r && r.up) }

  await until(() => up('home') && up('cloud'), 15000, `both relays up — runner said:\n${out}`)
  assert.deepStrictEqual(status().relays.map((r) => r.url), ['https://demo.home.test', 'https://demo.cloud.test'], 'primary first')
  assert.match((await visit(homePort, 'demo.home.test', homeNodeCert)).text, /MACHINE \/hello/)
  assert.match((await visit(cloudPort, 'demo.cloud.test', cloudNodeCert)).text, /MACHINE \/hello/)

  // The home relay dies. The cloud relay must keep serving, and the runner must say home is down.
  await homeRelay.close()
  await until(() => !up('home'), 10000, 'the runner to report home down')
  assert.ok(up('cloud'), 'cloud stays up')
  assert.match((await visit(cloudPort, 'demo.cloud.test', cloudNodeCert)).text, /MACHINE \/hello/, 'still reachable through the cloud relay')

  // Home comes back on the same address: the runner reconnects by itself.
  homeRelay = mkRelay('home.test', 'relay.home.test', homeRelayCert)
  await listen(homeRelay.server, homePort)
  await until(() => up('home'), 15000, 'the runner to reconnect to home')
  assert.match((await visit(homePort, 'demo.home.test', homeNodeCert)).text, /MACHINE \/hello/)
})

// The situation on 2026-12-02: the home relay is ALREADY dead when the runner starts. A relay that
// never answers must not hold up the other (connectTunnel only resolves once a relay accepts).
test('a relay that is down at start does not hold up the other', { timeout: 30000 }, async (t) => {
  const home = tmp()
  const certs = path.join(home, 'certs')
  fs.mkdirSync(certs)
  const app = http.createServer((req, res) => res.end('MACHINE'))
  const appPort = await listen(app)
  const tdir = path.join(home, '.iris', 'tunnels', 'demo')
  fs.mkdirSync(path.join(tdir, 'relays', 'cloud'), { recursive: true })
  fs.mkdirSync(path.join(tdir, 'relays', 'home'), { recursive: true })
  const nodeKey = path.join(tdir, 'node.key')
  const cloudNodeCert = cert(certs, ['demo.cloud.test'], nodeKey)
  fs.writeFileSync(path.join(tdir, 'relays', 'cloud', 'cert.pem'), cloudNodeCert)
  fs.writeFileSync(path.join(tdir, 'relays', 'home', 'cert.pem'), cert(certs, ['demo.home.test'], nodeKey))
  const relayKey = path.join(certs, 'relay.key')
  const cloudRelayCert = cert(certs, ['relay.cloud.test'], relayKey)
  const ca = path.join(certs, 'ca.pem')
  fs.writeFileSync(ca, cloudRelayCert)
  const cloudRelay = createRelay({ zone: 'cloud.test', relayHost: 'relay.cloud.test', cert: cloudRelayCert, key: fs.readFileSync(relayKey), secret: SECRET })
  const cloudPort = await listen(cloudRelay.server)
  // A port nothing listens on: the home relay, dead.
  const dead = http.createServer()
  const deadPort = await listen(dead)
  await new Promise((resolve) => dead.close(resolve))

  const relays = [
    { id: 'home', host: 'relay.home.test', addr: '127.0.0.1', port: deadPort, zones: ['home.test'] },
    { id: 'cloud', host: 'relay.cloud.test', addr: '127.0.0.1', port: cloudPort, zones: ['cloud.test'] }
  ]
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'relay', 'tunnel.js'), '--name', 'demo', '--port', String(appPort)], {
    env: { ...process.env, HOME: home, USERPROFILE: home, HIVE_TUNNEL_TOKEN: tokenFor(SECRET, 'demo'), HIVE_RELAYS: JSON.stringify(relays), NODE_EXTRA_CA_CERTS: ca },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  t.after(async () => { child.kill('SIGKILL'); await cloudRelay.close().catch(() => {}); app.close() })

  const status = () => { try { return JSON.parse(fs.readFileSync(path.join(tdir, 'status.json'), 'utf8')) } catch { return null } }
  await until(() => { const s = status(); return s && s.relays.find((r) => r.id === 'cloud').up }, 15000, 'cloud up while home is dead')
  assert.strictEqual(status().relays.find((r) => r.id === 'home').up, false)
  assert.match((await visit(cloudPort, 'demo.cloud.test', cloudNodeCert)).text, /MACHINE/)
})

// The cloud relay answers its own control name AND the old one while daemons move (#194957).
test('a relay answers every control host it was given, and no other', { timeout: 20000 }, async (t) => {
  const { connectTunnel } = require('../relay/client')
  const certs = tmp()
  const key = path.join(certs, 'relay.key')
  const both = cert(certs, ['relay.new.test', 'relay.old.test'], key)
  const relay = createRelay({ zone: 'z.test', relayHost: 'relay.new.test', relayHosts: ['relay.old.test'], cert: both, key: fs.readFileSync(key), secret: SECRET })
  const port = await listen(relay.server)
  t.after(() => relay.close())
  const app = http.createServer((req, res) => res.end('ok'))
  const appPort = await listen(app)
  t.after(() => app.close())
  for (const [name, control] of [['a', 'relay.new.test'], ['b', 'relay.old.test']]) {
    const tun = await connectTunnel({ relay: { host: '127.0.0.1', port }, relayHost: control, relayCa: both, name, token: tokenFor(SECRET, name), target: { host: '127.0.0.1', port: appPort } })
    tun.close()
  }
  await assert.rejects(connectTunnel({ relay: { host: '127.0.0.1', port }, relayHost: 'relay.other.test', relayCa: both, name: 'c', token: tokenFor(SECRET, 'c'), target: { host: '127.0.0.1', port: appPort } }))
})
