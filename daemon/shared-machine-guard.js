'use strict'
// Shared IRIS machines: work sent by someone other than the owner never runs as the owner (#195954).
//
// On an IRIS machine (iris-daemon machine/ image) the daemon runs as `iris`, which holds the owner's
// account key (~/.iris/sdk/.env) and node key. #195839 moved the AGENT's commands to `iris-agent`,
// which cannot read either. Hive tasks did not get the same treatment: an operator could dispatch
// `cat ~/.iris/sdk/.env`, or simply read IRIS_API_KEY from the task's own environment
// (accountEnvForScripts), and act as the owner across their whole account.
//
// The rule, on a machine that HAS the agent user:
//   - the owner's tasks run exactly as before;
//   - another person's plain command tasks run as iris-agent through iris-agent-run. sudo resets
//     the environment, so no key, vault value or engine password reaches them;
//   - `message` is handled inside the daemon and starts no process, so it is allowed;
//   - every other type needs the owner's keys to do its job, and is REFUSED with a plain reason.
//     Fail closed: a type added later is refused for non-owners until someone decides otherwise.
//
// An IRIS machine on an image that predates the agent user refuses all non-owner work.
// A computer that is NOT an IRIS machine (a person's own Mac or PC) is unchanged by this module. There an
// operator is still trusted with the owner's OS user, which is what the role says today
// (#194940 covers that separately).
//
// Who sent the task is task.user_id, which the server sets from the caller's authenticated token
// and refuses to let the caller override (ResolvesAuthenticatedUser::resolveUserId). A task with
// no user_id is treated as not the owner's.

const fs = require('fs')
const os = require('os')
const path = require('path')

const AGENT_RUN = '/usr/local/bin/iris-agent-run'
// Present on every IRIS machine image (machine/Dockerfile copies machine/rootfs here).
const MACHINE_MARK = '/opt/iris-machine'
const ISOLATED_TYPES = Object.freeze(['shell', 'execute_file', 'test_run', 'custom'])
const IN_DAEMON_TYPES = Object.freeze(['message'])
// Non-secret values the isolated command still needs. sudo drops everything else.
const PASS_THROUGH = Object.freeze(['TASK_ID', 'TASK_TYPE', 'LANG', 'TZ', 'TERM'])

function readOwnerUserId (home = os.homedir()) {
  if (process.env.IRIS_USER_ID && process.env.IRIS_USER_ID !== '0') return String(process.env.IRIS_USER_ID).trim()
  try {
    const raw = fs.readFileSync(path.join(home, '.iris', 'sdk', '.env'), 'utf-8')
    const m = raw.match(/^IRIS_USER_ID=(.+)$/m)
    if (m && m[1].trim() && m[1].trim() !== '0') return m[1].trim()
  } catch { /* fall through */ }
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(home, '.iris', 'config.json'), 'utf-8'))
    const id = cfg.user_id ?? cfg.userId
    if (id && String(id) !== '0') return String(id)
  } catch { /* fall through */ }
  return null
}

function hasAgentUser (exists = fs.existsSync) {
  return exists(AGENT_RUN)
}

function isIrisMachine (exists = fs.existsSync) {
  return exists(MACHINE_MARK)
}

/**
 * Decide how a task runs.
 * @returns {{mode:'as-is'}|{mode:'isolate'}|{mode:'refuse', reason:string}}
 */
function classify (task, { machine = isIrisMachine(), agentUser = hasAgentUser(), ownerUserId = readOwnerUserId() } = {}) {
  // A person's own computer: unchanged (see the header).
  if (!machine && !agentUser) return { mode: 'as-is' }
  const sender = task && task.user_id != null ? String(task.user_id) : null
  if (ownerUserId && sender && sender === String(ownerUserId)) return { mode: 'as-is' }
  const type = String(task?.type || '')
  if (IN_DAEMON_TYPES.includes(type)) return { mode: 'as-is' }
  // An IRIS machine built before the agent user existed (iris-machine:1.0.0, measured 2026-12-08)
  // has nowhere safe to run another person's work. Fail closed rather than run it as the owner.
  if (!agentUser) {
    return { mode: 'refuse', reason: 'this IRIS machine is on an older image with no separate agent user, so it only runs work its owner sends. Update the machine to run work from other people.' }
  }
  if (ISOLATED_TYPES.includes(type)) return { mode: 'isolate' }
  if (!ownerUserId) {
    return { mode: 'refuse', reason: 'this shared IRIS machine does not know its owner, so it runs no work for anyone else until it is signed in again' }
  }
  return {
    mode: 'refuse',
    reason: `on a shared IRIS machine, "${type || 'unknown'}" tasks need the owner's keys, so only the owner can send them. ` +
      `Send a "shell" task instead (it runs as the machine's agent user, with no keys), or ask the owner.`
  }
}

/**
 * Rewrite a command so it runs as iris-agent. Returns the new cmd, args and cwd; the caller's env is
 * irrelevant from here on, because sudo resets it.
 */
function isolate (cmd, args, env = {}, { home = os.homedir() } = {}) {
  const keep = PASS_THROUGH.filter((k) => env[k] != null && env[k] !== '').map((k) => `${k}=${env[k]}`)
  // Both users can reach the shared project folders (2770 iris:iris-projects); ~/.iris cannot be.
  const cwd = path.join(home, 'projects')
  return { cmd: AGENT_RUN, args: ['/usr/bin/env', ...keep, cmd, ...(args || [])], cwd }
}

module.exports = { classify, isolate, readOwnerUserId, hasAgentUser, isIrisMachine, ISOLATED_TYPES, IN_DAEMON_TYPES, AGENT_RUN }
