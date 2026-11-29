// How the daemon re-installs a missing IRIS CLI (#194722).
//
// This used to run `curl … | bash -s -- --only-code --token <node api key> --user-id <id>`.
// That put the node's API key in argv, where `ps` shows it to every user on the machine, and in
// execSync's "Command failed: …" error, which the daemon logs to disk. It was also the wrong
// credential: the installer treats --token as an SDK token, so a node key there overwrites
// ~/.iris/sdk/.env with a key the platform does not accept for SDK calls, or aborts on Linux when
// the hub refuses it.
//
// `--only-code` installs the binary and nothing else, which needs no credential at all. So the
// command carries none, and the child's environment is stripped of every IRIS secret: the
// installer is a script fetched from the internet and run in a shell, so it gets the least we can give it.

const INSTALLER_URL = 'https://heyiris.io/install-iris.sh'

// Variables an IRIS process may hold that the CLI installer must not see. IRIS_SDK_TOKEN is the
// installer's own way of being handed a token; NODE_API_KEY and IRIS_API_KEY are what a machine
// boots with.
const SECRET_ENV = ['NODE_API_KEY', 'IRIS_API_KEY', 'IRIS_SDK_TOKEN', 'IRIS_TOKEN', 'PUSHER_SECRET']

function cliBootstrapCommand () {
  return `curl -fsSL ${INSTALLER_URL} | bash -s -- --only-code`
}

function cliBootstrapEnv (baseEnv = process.env) {
  const env = { ...baseEnv, NONINTERACTIVE: '1' }
  for (const k of SECRET_ENV) delete env[k]
  return env
}

// Belt and braces for the log line: an error message can carry text we did not put there (the
// installer's own stderr). Replace any secret the daemon knows before it is printed.
function redact (text, secrets = []) {
  let out = String(text == null ? '' : text)
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 8) out = out.split(s).join('[redacted]')
  }
  return out
}

module.exports = { cliBootstrapCommand, cliBootstrapEnv, redact, SECRET_ENV, INSTALLER_URL }
