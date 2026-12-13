// #196094 — what the customer asked to have on the machine (iris hive rent --packages/--brew/--agents).
// Runs install-root.sh and install-user.sh with fake apt-get, dpkg-query, npm and git that record
// their argv, so it needs bash 4+ (the machine's Debian, CI's Ubuntu), not a real package manager.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.join(__dirname, '../rootfs/install-root.sh')
const USER = path.join(__dirname, '../rootfs/install-user.sh')

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-'))
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin)
  const calls = path.join(dir, 'calls.log')
  const fake = (name, body) => { fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> "${calls}"\n${body}\n`); fs.chmodSync(path.join(bin, name), 0o755) }
  // jq is already installed; anything named "broken" fails to install.
  fake('dpkg-query', 'case "$*" in *" jq") echo "install ok installed";; esac')
  fake('apt-get', 'case "$*" in *broken*) exit 100;; esac; printf "env:%s\\n" "$(env | grep -c -E "NODE_API_KEY|IRIS_API_KEY")" >> "' + calls + '"')
  // npm: makes the bin the real package would, so a second run sees it installed.
  fake('npm', 'p=""; while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && p="$2"; last="$1"; shift; done; mkdir -p "$p/bin"; case "$last" in @anthropic-ai/claude-code) touch "$p/bin/claude";; @openai/codex) touch "$p/bin/codex";; esac; chmod +x "$p/bin/"* 2>/dev/null; exit 0')
  // git clone: lays out Homebrew with a fake brew that records too and "installs" by touching a file.
  fake('git', `dest=""; for a in "$@"; do dest="$a"; done; mkdir -p "$dest/bin"; cat > "$dest/bin/brew" <<'B'
#!/bin/sh
printf '%s\\n' "brew $*" >> "${calls}"
d="$(dirname "$0")/../../installed"; mkdir -p "$d"
case "$1" in list) shift 2; [ -e "$d/$2" ] ;; install) [ "$4" = "broken" ] && exit 1; mkdir -p "$(dirname "$d/$4")"; touch "$d/$4" ;; esac
B
chmod +x "$dest/bin/brew"`)
  const home = path.join(dir, 'home'); fs.mkdirSync(home)
  const env = (extra) => ({
    PATH: `${bin}:${process.env.PATH}`, HOME: home, IRIS_HOME: home, IRIS_DATA: path.join(dir, 'data'),
    IRIS_BREW_LINK: path.join(dir, 'linuxbrew'), IRIS_TOOLS: path.join(dir, 'data', 'tools'),
    IRIS_BREW_PREFIX: path.join(dir, 'data', 'linuxbrew', '.linuxbrew'), ...extra,
  })
  return {
    dir, home,
    root: (extra) => execFileSync('bash', [ROOT], { env: env(extra) }),
    user: (extra) => execFileSync('bash', ['-c', 'umask 077; exec bash "$0"', USER], { env: env(extra) }),
    calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : ''),
    status: () => JSON.parse(fs.readFileSync(path.join(home, '.iris/machine/install.json'), 'utf8')),
    apt: () => JSON.parse(fs.readFileSync(path.join(home, '.iris/machine/install-apt.json'), 'utf8')),
  }
}

test('apt: installs what is missing, one name per call after "--", and records each', () => {
  const s = sandbox()
  s.root({ IRIS_INSTALL_APT: 'jq,ffmpeg broken' })
  const log = s.calls()
  assert.match(log, /^apt-get update -qq$/m)
  assert.match(log, /^apt-get install -y -qq --no-install-recommends -- ffmpeg$/m)
  assert.doesNotMatch(log, /install .* -- jq$/m, 'jq is already there')
  assert.deepEqual(s.apt(), { jq: 'ok', ffmpeg: 'ok', broken: 'failed' })
})

test('apt: a name that is not a package name never reaches apt-get, and the JSON stays valid', () => {
  const s = sandbox()
  s.root({ IRIS_INSTALL_APT: '-o=APT::Update::Pre-Invoke::=id x";rm curl' })
  assert.doesNotMatch(s.calls(), /Pre-Invoke|rm/)
  const out = s.apt()
  assert.equal(out['-o=APT::Update::Pre-Invoke::=id'], 'refused: not a package name')
  assert.equal(out['x";rm'], 'refused: not a package name')
  assert.equal(out.curl, 'ok')
})

test('apt: maintainer scripts never see the machine keys (the entrypoint strips them)', () => {
  const ep = fs.readFileSync(path.join(__dirname, '../rootfs/entrypoint.sh'), 'utf8')
  assert.match(ep, /env -u NODE_API_KEY -u IRIS_API_KEY -u IRIS_SDK_TOKEN IRIS_HOME="\$H" "\$M\/install-root\.sh"/)
  assert.ok(ep.indexOf('install-root.sh') < ep.indexOf('# Drop to iris'), 'runs as root, before the drop')
})

test('agents: claude and codex from their official packages, nothing else, once', () => {
  const s = sandbox()
  s.user({ IRIS_INSTALL_AGENTS: 'claude,codex grok @evil/pkg' })
  const log = s.calls()
  assert.match(log, /^npm install -g --no-fund --no-audit --prefix \S+\/tools @anthropic-ai\/claude-code$/m)
  assert.match(log, /^npm install -g --no-fund --no-audit --prefix \S+\/tools @openai\/codex$/m)
  assert.doesNotMatch(log, /grok|@evil/)
  const st = s.status()
  assert.equal(st.agents.claude, 'ok')
  assert.equal(st.agents.codex, 'ok')
  assert.match(st.agents.grok, /^refused/)
  assert.match(st.agents['@evil/pkg'], /^refused/)
  const before = s.calls().split('\n').filter((l) => l.startsWith('npm')).length
  s.user({ IRIS_INSTALL_AGENTS: 'claude,codex' })
  assert.equal(s.calls().split('\n').filter((l) => l.startsWith('npm')).length, before, 'a second boot installs nothing again')
})

test('brew: Homebrew cloned once into its prefix, then each formula after "--"', () => {
  const s = sandbox()
  s.user({ IRIS_INSTALL_BREW: 'jq,ripgrep hashicorp/tap/terraform broken ;id' })
  const log = s.calls()
  assert.match(log, /^git clone --depth 1 https:\/\/github\.com\/Homebrew\/brew \S+\/linuxbrew\/\.linuxbrew\/Homebrew$/m)
  assert.match(log, /^brew install --quiet -- jq$/m)
  assert.match(log, /^brew install --quiet -- hashicorp\/tap\/terraform$/m)
  assert.doesNotMatch(log, /;id/)
  const st = s.status()
  assert.deepEqual(st.brew, { jq: 'ok', ripgrep: 'ok', 'hashicorp/tap/terraform': 'ok', broken: 'failed', ';id': 'refused: not a formula name' })
  s.user({ IRIS_INSTALL_BREW: 'jq' })
  assert.equal(s.calls().split('\n').filter((l) => l.startsWith('git clone')).length, 1, 'Homebrew is installed once')
})

test('the status file carries the apt results too', () => {
  const s = sandbox()
  s.root({ IRIS_INSTALL_APT: 'ffmpeg', IRIS_INSTALL_AGENTS: 'claude' })
  s.user({ IRIS_INSTALL_AGENTS: 'claude' })
  const st = s.status()
  assert.deepEqual(st.apt, { ffmpeg: 'ok' })
  assert.equal(st.agents.claude, 'ok')
  assert.ok(Date.parse(st.updated_at))
})

test('brew lives on the volume behind its standard path; tools are on PATH for the engine and the agent', () => {
  const s = sandbox()
  s.root({ IRIS_INSTALL_BREW: 'jq' })
  assert.equal(fs.readlinkSync(path.join(s.dir, 'linuxbrew')), path.join(s.dir, 'data', 'linuxbrew'))
  const df = fs.readFileSync(path.join(__dirname, '../Dockerfile'), 'utf8')
  assert.match(df, /PATH=[^\n]*:\/bin:\/data\/tools\/bin:\/home\/linuxbrew\/\.linuxbrew\/bin/, 'last on PATH, after the system')
  const sudoers = fs.readFileSync(path.join(__dirname, '../rootfs/sudoers-iris-agent'), 'utf8')
  assert.match(sudoers, /secure_path="[^"]*:\/bin:\/data\/tools\/bin:\/home\/linuxbrew\/\.linuxbrew\/bin/, 'the agent\'s commands find them too')
  const sup = fs.readFileSync(path.join(__dirname, '../rootfs/supervisor.sh'), 'utf8')
  assert.match(sup, /"\$\{NNP\[@\]\}" "\$M\/install-user\.sh" &/, 'as iris, no new privileges, in the background')
})

test('everything it makes in the home is left to iris (uid 1000), or the engine cannot write its logs', { skip: process.getuid() !== 0 && 'needs root, as on the machine' }, () => {
  const s = sandbox()
  s.root({ IRIS_INSTALL_APT: 'ffmpeg' })
  for (const p of ['.iris', '.iris/logs', '.iris/machine', '.iris/logs/install.log', '.iris/machine/install-apt.json']) {
    assert.equal(fs.statSync(path.join(s.home, p)).uid, 1000, `${p} is not iris's`)
  }
})

test('installed tools can be run by the agent\'s user, even under the machine\'s umask 077', () => {
  const s = sandbox()
  s.user({ IRIS_INSTALL_AGENTS: 'claude', IRIS_INSTALL_BREW: 'jq' })
  for (const p of [path.join(s.dir, 'data', 'tools', 'bin', 'claude'), path.join(s.dir, 'data', 'linuxbrew', '.linuxbrew', 'Homebrew', 'bin', 'brew')]) {
    const mode = fs.statSync(p).mode
    assert.ok(mode & 0o005, `${p} is not runnable by others: ${(mode & 0o777).toString(8)}`)
    assert.ok(!(mode & 0o022), `${p} is writable by others`)
  }
})
