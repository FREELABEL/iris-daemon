// IRIS machine image: the boot contract and the starter kits (#194772).
// node --test machine/test/

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync, spawnSync } = require('child_process')
const { plan, main } = require('../rootfs/configure')
const { applyKit, loadKit } = require('../rootfs/kit-apply')

const KITS = path.join(__dirname, '..', 'kits')
const NODE_KEY = 'node_live_' + 'n'.repeat(40)
const SDK_KEY = 'sdk_' + 's'.repeat(40)
const ENV = {
  IRIS_API_URL: 'https://freelabel.net',
  NODE_API_KEY: NODE_KEY,
  PUSHER_KEY: 'pk',
  PUSHER_CLUSTER: 'us2',
  IRIS_API_KEY: SDK_KEY,
  IRIS_USER_ID: '5624',
  IRIS_MACHINE_NAME: 'Iris Machine Test',
  IRIS_STARTER_KIT: 'builder',
  IRIS_MACHINE_SIZE: 'small'
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'iris-machine-'))
const mode = f => fs.statSync(f).mode & 0o777

test('configure: boot env becomes sdk env, node config and machine.json, all 0600', () => {
  const home = tmp()
  const p = main({ ...ENV, HOME: home }, home)
  const sdk = fs.readFileSync(path.join(home, '.iris/sdk/.env'), 'utf-8')
  assert.match(sdk, new RegExp(`^IRIS_API_KEY=${SDK_KEY}$`, 'm'))
  assert.match(sdk, /^IRIS_USER_ID=5624$/m)
  const cfg = JSON.parse(fs.readFileSync(path.join(home, '.iris/config.json'), 'utf-8'))
  assert.deepStrictEqual(
    { k: cfg.node_api_key, u: cfg.user_id, a: cfg.api_url, pk: cfg.pusher_key, pc: cfg.pusher_cluster },
    { k: NODE_KEY, u: 5624, a: 'https://freelabel.net', pk: 'pk', pc: 'us2' })
  assert.strictEqual(p.machine.name, 'iris-machine-test')
  assert.strictEqual(p.machine.kit, 'builder')
  if (process.platform !== 'win32') {
    for (const f of ['.iris/sdk/.env', '.iris/config.json', '.iris/machine.json']) assert.strictEqual(mode(path.join(home, f)), 0o600, f)
    assert.strictEqual(mode(path.join(home, '.iris')), 0o700)
  }
})

test('configure: never prints a secret', () => {
  const home = tmp()
  const r = spawnSync(process.execPath, [path.join(__dirname, '../rootfs/configure.js')], { env: { ...ENV, HOME: home, PATH: process.env.PATH }, encoding: 'utf-8' })
  assert.strictEqual(r.status, 0, r.stderr)
  const out = r.stdout + r.stderr
  assert.ok(!out.includes(NODE_KEY) && !out.includes(SDK_KEY), out)
  assert.match(out, /kit=builder/)
})

test('configure: a later boot without env keeps the files; a rotated node key drops the cached node id', () => {
  const home = tmp()
  main({ ...ENV, HOME: home }, home)
  const cfgFile = path.join(home, '.iris/config.json')
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf-8')); cfg.node_id = 'abc'
  fs.writeFileSync(cfgFile, JSON.stringify(cfg))

  main({ HOME: home }, home) // platform passed nothing this time
  const kept = JSON.parse(fs.readFileSync(cfgFile, 'utf-8'))
  assert.strictEqual(kept.node_api_key, NODE_KEY)
  assert.strictEqual(kept.node_id, 'abc')
  assert.match(fs.readFileSync(path.join(home, '.iris/sdk/.env'), 'utf-8'), new RegExp(SDK_KEY))
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home, '.iris/machine.json'), 'utf-8')).kit, 'builder')

  main({ ...ENV, NODE_API_KEY: NODE_KEY + 'x', HOME: home }, home)
  const rotated = JSON.parse(fs.readFileSync(cfgFile, 'utf-8'))
  assert.strictEqual(rotated.node_api_key, NODE_KEY + 'x')
  assert.ok(!('node_id' in rotated))
})

test('configure: an unknown kit falls back to none, with a warning', () => {
  const p = plan({ ...ENV, IRIS_STARTER_KIT: 'gpu' })
  assert.strictEqual(p.machine.kit, 'none')
  assert.ok(p.warnings.some(w => /unknown IRIS_STARTER_KIT/.test(w)))
  assert.ok(plan({}).warnings.length >= 3, 'missing credentials are reported')
})

test('every kit file is valid and every listed folder exists', () => {
  for (const name of ['none', 'business', 'builder', 'desktop']) {
    const kit = loadKit(name, KITS)
    assert.ok(Array.isArray(kit.playbooks) && Array.isArray(kit.files))
    for (const dir of kit.files) assert.ok(fs.existsSync(path.join(KITS, 'files', dir)), `${name}: files/${dir}`)
    for (const pb of kit.playbooks) assert.match(pb, /^[a-z0-9-]+$/)
  }
})

test('kit: files are added once and never overwrite; playbooks retry until they install', () => {
  const home = tmp()
  const calls = []
  let failFirst = true
  const install = (name) => {
    calls.push(name)
    if (name === 'genesis-sdk' && failFirst) { failFirst = false; return { ok: false, error: 'exit 1: network' } }
    return { ok: true }
  }
  const r1 = applyKit('builder', home, { kitsDir: KITS, install })
  assert.ok(fs.existsSync(path.join(home, 'projects/hello-app/hello.py')))
  assert.ok(fs.existsSync(path.join(home, 'projects/welcome/README.md')))
  assert.deepStrictEqual(r1.failed, ['genesis-sdk'])

  // The customer edits a kit file; the next boot must not touch it.
  fs.writeFileSync(path.join(home, 'projects/hello-app/hello.py'), 'mine')
  calls.length = 0
  const r2 = applyKit('builder', home, { kitsDir: KITS, install })
  assert.deepStrictEqual(calls, ['genesis-sdk'], 'only the failed playbook is retried')
  assert.deepStrictEqual(r2.failed, [])
  assert.strictEqual(fs.readFileSync(path.join(home, 'projects/hello-app/hello.py'), 'utf-8'), 'mine')

  calls.length = 0
  applyKit('builder', home, { kitsDir: KITS, install })
  assert.deepStrictEqual(calls, [], 'a complete kit does nothing')
  const state = JSON.parse(fs.readFileSync(path.join(home, '.iris/machine/kit-state.json'), 'utf-8'))
  assert.strictEqual(state.kits.builder.complete, true)
})

test('kit: none installs nothing; a bad kit name is refused', () => {
  const home = tmp()
  const r = applyKit('none', home, { kitsDir: KITS, install: () => { throw new Error('must not install') } })
  assert.deepStrictEqual(r.installed, [])
  assert.throws(() => applyKit('../etc', home, { kitsDir: KITS }), /bad kit name/)
})

test('shell scripts parse', () => {
  for (const f of ['entrypoint.sh', 'supervisor.sh', 'iris-agent-run.sh', 'iris-cli-wrapper.sh', 'desktop.sh', 'install-root.sh', 'install-user.sh']) execFileSync('bash', ['-n', path.join(__dirname, '../rootfs', f)])
  execFileSync('bash', ['-n', path.join(__dirname, 'agent-isolation.sh')])
})

// #195839 — keys out of the agent's reach. The image half, checked as text (the full check runs
// against a built container: machine/test/agent-isolation.sh).
test('agent isolation: sudoers lets iris become iris-agent and nothing else', () => {
  const rules = fs.readFileSync(path.join(__dirname, '../rootfs/sudoers-iris-agent'), 'utf-8').split('\n').filter((l) => l.trim() && !l.startsWith('#'))
  assert.deepStrictEqual(rules.filter((l) => !l.startsWith('Defaults')), ['iris ALL=(iris-agent) NOPASSWD: ALL'])
  assert.match(rules.join('\n'), /env_reset/)
  const run = fs.readFileSync(path.join(__dirname, '../rootfs/iris-agent-run.sh'), 'utf-8')
  assert.match(run, /exec sudo -n -u iris-agent -H -- \/usr\/bin\/setpriv --no-new-privs -- "\$@"/)
})

test('agent isolation: image users, folders and the engine env', () => {
  const df = fs.readFileSync(path.join(__dirname, '../Dockerfile'), 'utf-8')
  assert.match(df, /useradd -M -d \/data\/agent -u 1001 -g 1001 -G iris-projects -s \/bin\/bash iris-agent/)
  assert.match(df, /find \/ -xdev -type f -perm \/6000 ! -path \/usr\/bin\/sudo -exec chmod ug-s/)
  const ep = fs.readFileSync(path.join(__dirname, '../rootfs/entrypoint.sh'), 'utf-8')
  assert.match(ep, /chmod 711 "\$H"/)
  assert.match(ep, /chmod 700 "\$H\/\.iris"/)
  assert.match(ep, /chown 1000:1100 "\$d" && chmod 2770 "\$d"/)
  assert.doesNotMatch(ep.split('\n').filter((l) => l.startsWith('  DROP=')).join('\n'), /no-new-privs/, 'no-new-privs is inherited: it would block the engine\'s sudo')
  const sv = fs.readFileSync(path.join(__dirname, '../rootfs/supervisor.sh'), 'utf-8')
  assert.match(sv, /IRIS_AGENT_USER="\$AGENT_USER" IRIS_AGENT_RUN=\/usr\/local\/bin\/iris-agent-run/)
  assert.match(sv, /export IRIS_DAEMON_LOCAL_UIDS=self/)
  assert.match(sv, /exec "\$\{NNP\[@\]\}" node daemon\.js/)
})

// #195866 — the daemon saves a re-minted machine key, then asks for a clean engine restart.
test('supervisor: restart-engine request → TERM the engine; run_engine restarts it with the new key', () => {
  const sv = fs.readFileSync(path.join(__dirname, '../rootfs/supervisor.sh'), 'utf-8')
  assert.match(sv, /echo "\$pid" > "\$ST\/engine\.pid"/)
  assert.match(sv, /if \[ -f "\$ST\/restart-engine" \]; then\n\s+rm -f "\$ST\/restart-engine"/)
  assert.match(sv, /kill -TERM "\$pid"/)
  assert.match(sv, /^watch_engine_restart &$/m)
  // and the engine reads its key from sdk/.env on every start (so the restart picks the new one up)
  assert.match(sv, /local key; key="\$\(sed -n 's\/\^IRIS_API_KEY=\/\/p' "\$H\/\.iris\/sdk\/\.env"/)
})

// #195880 — the first-boot phone loop. Runs the real function from supervisor.sh with a fake `iris`
// CLI, no sleeps, and a fake ~/.iris; returns what it logged and how often it called `phone on`.
function runPhoneLoop({ phoneJson, failUntil = 99, turnOnByHandAfter = 0, userId = '193', marker = false }) {
  const os = require('os')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-loop-'))
  const H = path.join(dir, 'home'), bin = path.join(dir, 'bin')
  fs.mkdirSync(path.join(H, '.iris/machine'), { recursive: true }); fs.mkdirSync(path.join(H, '.iris/logs')); fs.mkdirSync(bin)
  if (phoneJson) fs.writeFileSync(path.join(H, '.iris/phone.json'), JSON.stringify(phoneJson))
  if (marker) fs.writeFileSync(path.join(H, '.iris/machine/phone-initialized'), '2026-12-09T21:59:34Z\n')
  // The fake CLI: fails (as a full relay does) until call `failUntil`; after call `turnOnByHandAfter`
  // the owner has turned phone on by hand.
  fs.writeFileSync(path.join(bin, 'iris'), `#!/bin/bash
n=$(( $(cat "${dir}/calls" 2>/dev/null || echo 0) + 1 )); echo $n > "${dir}/calls"; echo "$*" >> "${dir}/args"
if [ ${turnOnByHandAfter} -gt 0 ] && [ $n -ge ${turnOnByHandAfter} ]; then echo '{"enabled":true,"name":"by-hand","url":"https://by-hand.hivemesh.net"}' > "${H}/.iris/phone.json"; fi
if [ $n -lt ${failUntil} ]; then echo "relay: this account already has 10 tunnel names"; exit 1; fi
echo '{"enabled":true,"url":"https://box-phone.hivemesh.net"}' > "${H}/.iris/phone.json"; echo ok
`, { mode: 0o755 })
  const sv = fs.readFileSync(path.join(__dirname, '../rootfs/supervisor.sh'), 'utf-8')
  const fn = (name) => sv.slice(sv.indexOf(`${name}() {`), sv.indexOf('\n}\n', sv.indexOf(`${name}() {`)) + 3)
  const line = (name) => sv.split('\n').find((l) => l.startsWith(`${name}() {`))
  const script = [
    `H=${JSON.stringify(H)}; ST="$H/.iris/machine"; MACHINE_NAME=box; USER_ID=${userId}; NNP=(); PATH=${JSON.stringify(bin)}:$PATH`,
    'log() { echo "LOG $*"; }', 'sleep() { :; }', 'sdk_ready() { :; }', 'daemon_up() { :; }',
    line('jget'), fn('phone_on_now'), fn('phone_half_on'), fn('first_boot_phone'), 'first_boot_phone; echo "RC $?"',
  ].join('\n')
  const out = execFileSync('bash', ['-c', script], { encoding: 'utf-8', timeout: 20000 })
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf-8') : '')
  return { out, calls: Number(read(path.join(dir, 'calls')) || 0), args: read(path.join(dir, 'args')), marker: fs.existsSync(path.join(H, '.iris/machine/phone-initialized')), phone: read(path.join(H, '.iris/phone.json')) }
}

test('phone loop: phone already on (turned on by hand) → done, never calls phone on', () => {
  const r = runPhoneLoop({ phoneJson: { enabled: true, name: 'by-hand', url: 'https://by-hand.hivemesh.net' } })
  assert.strictEqual(r.calls, 0)
  assert.ok(r.marker)
  assert.match(r.out, /RC 0/)
  assert.match(r.out, /already on/)
})

test('phone loop: turned on by hand while the loop is failing → it stops trying, phone stays on', () => {
  const r = runPhoneLoop({ turnOnByHandAfter: 2 })
  assert.strictEqual(r.calls, 2)
  assert.ok(r.marker)
  assert.match(r.phone, /"enabled":true/)
})

test('phone loop: keeps failing → one plain line with the reason, falls back to the account name', () => {
  const r = runPhoneLoop({ failUntil: 12 })
  assert.strictEqual(r.calls, 12)
  assert.ok(r.marker)
  assert.match(r.args.split('\n')[0], /--name box-phone$/)
  assert.match(r.args.split('\n')[3], /--name box-u193-phone$/)
  const plain = r.out.split('\n').filter((l) => /still off after 10 tries/.test(l))
  assert.strictEqual(plain.length, 1)
  assert.match(plain[0], /already has 10 tunnel names/)
  assert.match(plain[0], /iris hive phone on/)
})

test('phone loop: enabled with no address (a failed turn-on) is not on → it turns phone on', () => {
  const r = runPhoneLoop({ phoneJson: { enabled: true, port: 3291, url: null, tunnel: null }, failUntil: 1 })
  assert.strictEqual(r.calls, 1)
  assert.doesNotMatch(r.out, /already on/)
  assert.match(r.phone, /"url":"https:\/\/box-phone/)
  assert.ok(r.marker)
})

test('phone loop: a machine stuck half-on from an earlier boot retries despite its marker', () => {
  const r = runPhoneLoop({ phoneJson: { enabled: true, port: 3291, url: null, tunnel: null }, marker: true, failUntil: 1 })
  assert.strictEqual(r.calls, 1)
  assert.match(r.phone, /"url":"https:\/\/box-phone/)
})

test('phone loop: the marker still means done when the owner turned phone off', () => {
  const r = runPhoneLoop({ phoneJson: { enabled: false, url: null }, marker: true })
  assert.strictEqual(r.calls, 0)
  assert.match(r.out, /RC 0/)
})

test('supervisor: the kit does not wait for phone access', () => {
  const sv = fs.readFileSync(path.join(__dirname, '../rootfs/supervisor.sh'), 'utf-8')
  assert.match(sv, /^first_boot_phone &$/m)
  assert.match(sv, /^apply_kit &$/m)
  assert.doesNotMatch(sv, /first_boot_phone; apply_kit/)
})

// #196152 — the CLI must be a file the service user owns, or `iris update` can never replace it.
// Runs the real seed_cli from supervisor.sh against a fake image copy and a fake ~/.iris/bin.
function runSeed({ existing }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-cli-'))
  const H = path.join(dir, 'home'), seed = path.join(dir, 'seed-iris'), rootCli = path.join(dir, 'usr-local-bin-iris')
  fs.mkdirSync(path.join(H, '.iris/bin'), { recursive: true })
  const fake = (v) => `#!/bin/sh\necho ${v}\n`
  fs.writeFileSync(seed, fake('1.5.107'), { mode: 0o755 })
  // even one that reports a NEWER version: a symlink is never kept (its target is not ours to update)
  fs.writeFileSync(rootCli, fake('1.5.200'), { mode: 0o755 })
  const u = path.join(H, '.iris/bin/iris')
  if (existing === 'symlink') fs.symlinkSync(rootCli, u)
  else if (existing) fs.writeFileSync(u, fake(existing), { mode: 0o755 })
  const sv = fs.readFileSync(path.join(__dirname, '../rootfs/supervisor.sh'), 'utf-8')
  const fn = sv.slice(sv.indexOf('seed_cli() {'), sv.indexOf('\n}\n', sv.indexOf('seed_cli() {')) + 3)
  const script = [`set -uo pipefail; H=${JSON.stringify(H)}; SEED_CLI=${JSON.stringify(seed)}`, 'log() { echo "LOG $*"; }', fn, 'seed_cli; echo "RC $?"'].join('\n')
  const out = execFileSync('bash', ['-c', script], { encoding: 'utf-8', timeout: 20000 })
  const lst = fs.lstatSync(u)
  return { out, isLink: lst.isSymbolicLink(), mode: lst.mode & 0o777, version: execFileSync(u, { encoding: 'utf-8' }).trim(), rootCli: fs.readFileSync(rootCli, 'utf-8') }
}

test('cli: none in the home → the image\'s copy, a real 0755 file', () => {
  const r = runSeed({ existing: null })
  assert.strictEqual(r.isLink, false); assert.strictEqual(r.mode, 0o755); assert.strictEqual(r.version, '1.5.107')
  assert.match(r.out, /LOG cli: none → 1\.5\.107/)
})

test('cli: a volume from an older image (symlink to the root-owned CLI) → replaced by a real file; the target is untouched', () => {
  const r = runSeed({ existing: 'symlink' })
  assert.match(r.out, /LOG cli: a link to .*usr-local-bin-iris → 1\.5\.107/)
  assert.strictEqual(r.isLink, false); assert.strictEqual(r.version, '1.5.107')
  assert.match(r.rootCli, /1\.5\.200/)
})

test('cli: one that updated itself past the image is kept', () => {
  const r = runSeed({ existing: '1.5.120' })
  assert.strictEqual(r.version, '1.5.120'); assert.doesNotMatch(r.out, /LOG cli:/)
})

test('cli: an older one than the image\'s is replaced', () => {
  const r = runSeed({ existing: '1.5.99' })
  assert.strictEqual(r.version, '1.5.107'); assert.match(r.out, /LOG cli: 1\.5\.99 → 1\.5\.107/)
})

test('cli: /usr/local/bin/iris runs the user\'s CLI, never follows a symlink there, else the image copy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-wrapper-'))
  const u = path.join(dir, 'user-iris'), seed = path.join(dir, 'seed-iris')
  fs.writeFileSync(seed, '#!/bin/sh\necho "seed $*"\n', { mode: 0o755 })
  const src = fs.readFileSync(path.join(__dirname, '../rootfs/iris-cli-wrapper.sh'), 'utf-8')
  assert.match(src, /^u=\/data\/home\/\.iris\/bin\/iris$/m)
  assert.match(src, /^exec \/opt\/iris-machine\/cli\/iris "\$@"$/m)
  const w = path.join(dir, 'wrapper')
  fs.writeFileSync(w, src.replace('/data/home/.iris/bin/iris', u).replace('/opt/iris-machine/cli/iris', seed), { mode: 0o755 })
  assert.strictEqual(execFileSync(w, ['a', 'b c'], { encoding: 'utf-8' }).trim(), 'seed a b c')
  fs.symlinkSync(w, u) // an old volume's link back to /usr/local/bin/iris: must not loop
  assert.strictEqual(execFileSync(w, ['x'], { encoding: 'utf-8', timeout: 5000 }).trim(), 'seed x')
  fs.unlinkSync(u); fs.writeFileSync(u, '#!/bin/sh\necho "user $*"\n', { mode: 0o755 })
  assert.strictEqual(execFileSync(w, ['update'], { encoding: 'utf-8' }).trim(), 'user update')
})

test('cli: the image installs the CLI outside /usr/local/bin and puts ~/.iris/bin first on PATH', () => {
  const df = fs.readFileSync(path.join(__dirname, '../Dockerfile'), 'utf-8')
  assert.doesNotMatch(df, /COPY --from=cli \/cli\/iris \/usr\/local\/bin\/iris/)
  assert.match(df, /COPY --from=cli --chown=0:0 \/cli\/iris \/opt\/iris-machine\/cli\/iris/)
  assert.match(df, /install -m 0755 -o root -g root \/opt\/iris-machine\/iris-cli-wrapper\.sh \/usr\/local\/bin\/iris/)
  assert.match(df, /PATH=\/data\/home\/\.iris\/bin:/)
  const sv = fs.readFileSync(path.join(__dirname, '../rootfs/supervisor.sh'), 'utf-8')
  assert.doesNotMatch(sv, /ln -s \/usr\/local\/bin\/iris/)
  assert.match(sv, /^seed_cli$/m)
})

// #196094 — the screen. Checked as text, like agent isolation: the full check runs on a built desktop image.
test('desktop: packages only in the desktop image, and the screen is never served publicly', () => {
  const dockerfile = fs.readFileSync(path.join(__dirname, '../Dockerfile'), 'utf-8')
  assert.match(dockerfile, /ARG DESKTOP=0/, 'the default image has no desktop')
  assert.match(dockerfile, /if \[ "\$DESKTOP" = "1" \][\s\S]*xvfb[\s\S]*touch \/opt\/iris-machine\/DESKTOP/, 'packages and the marker only under DESKTOP=1')
  const sh = fs.readFileSync(path.join(__dirname, '../rootfs/desktop.sh'), 'utf-8')
  assert.match(sh, /x11vnc[^\n]*-localhost/, 'VNC bound to localhost')
  assert.match(sh, /websockify[^\n]*127\.0\.0\.1:6080/, 'the viewer bound to localhost')
  assert.doesNotMatch(sh, /0\.0\.0\.0/, 'nothing listens on every interface')
  assert.match(sh, /Xvfb[^\n]*-nolisten tcp/, 'the X server takes no TCP clients')
  const sup = fs.readFileSync(path.join(__dirname, '../rootfs/supervisor.sh'), 'utf-8')
  assert.match(sup, /if \[ -f "\$M\/DESKTOP" \][\s\S]*desktop\.sh[\s\S]*export DISPLAY=:99[\s\S]*run_engine &/, 'the screen starts before the engine, which gets the display')
  // The daemon's browser lanes draw on the screen too (headed, system Chromium), on the desktop image only.
  assert.match(sup, /if \[ -f "\$M\/DESKTOP" \]; then[^\n]*\n(?:(?!^fi$)[\s\S])*export AGENT_BROWSER_HEADED=1 AGENT_BROWSER_EXECUTABLE_PATH=\/usr\/bin\/chromium IRIS_FORCE_HEADED=1(?:(?!^fi$)[\s\S])*^fi$[\s\S]*run_daemon &/m, 'headed browser lanes are set inside the desktop block, before the daemon starts')
})

// Found on the first built image: Chromium exited at once ("No usable sandbox!"), and fluxbox opened an
// fbsetbg error window over the screen the agent works on.
test('desktop: the browser starts under no-new-privileges, and nothing covers the screen at boot', () => {
  const dockerfile = fs.readFileSync(path.join(__dirname, '../Dockerfile'), 'utf-8')
  assert.match(dockerfile, /if \[ "\$DESKTOP" = "1" \][\s\S]*chromium-flags \/etc\/chromium\.d\/iris-machine[\s\S]*touch \/opt\/iris-machine\/DESKTOP/, 'the flags are installed, on the desktop image only')
  const flags = fs.readFileSync(path.join(__dirname, '../rootfs/chromium-flags'), 'utf-8')
  assert.match(flags, /^export CHROMIUM_FLAGS="\$CHROMIUM_FLAGS [^"]*--no-sandbox/m, 'appends to the Debian flags, not replaces them')
  assert.match(flags, /^export CHROMIUM_FLAGS="[^"]*--test-type/m, 'no --no-sandbox warning bar over the screen the agent and the owner see')
  const sh = fs.readFileSync(path.join(__dirname, '../rootfs/desktop.sh'), 'utf-8')
  assert.match(sh, /grep -v '\^background'[\s\S]*background: flat[\s\S]*session\.styleFile[\s\S]*keep fluxbox/, 'fluxbox starts on a style with no wallpaper image (an overlay is applied too late on a new X server)')
})

test('configure: a restart keeps the machine key the daemon collected over the boot-env key (#197054)', () => {
  // The boot env keeps the key the machine was created with. Once the daemon collects the
  // machine's own iris_mk_ key and saves it, that env key is revoked; a restart that let the env
  // win put the revoked key back and every chat answered 401.
  const collected = 'iris_mk_' + 'c'.repeat(48)
  const p = plan({ ...ENV, IRIS_API_KEY: 'iris_' + 'o'.repeat(56) }, { sdk: { IRIS_API_KEY: collected, IRIS_USER_ID: '5624' } })
  assert.strictEqual(p.sdk.IRIS_API_KEY, collected)

  // First boot (nothing collected yet): the env key is used, as before.
  assert.strictEqual(plan(ENV, {}).sdk.IRIS_API_KEY, SDK_KEY)
  // A non-machine key on disk is still replaced by the env key, as before.
  assert.strictEqual(plan(ENV, { sdk: { IRIS_API_KEY: 'sdk_old' } }).sdk.IRIS_API_KEY, SDK_KEY)
})
