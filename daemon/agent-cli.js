'use strict'

/**
 * Which program runs a `code_generation` task, and with what arguments.
 *
 * The task used to spawn `iris-code --non-interactive --prompt <p>`. No current install ships an
 * `iris-code` binary, and the old lookup returned the bare name 'iris-code' whenever nothing was
 * found on disk — so it never fell through, and every code_generation task died with
 * "iris-code: command not found" (exit 127). Found 2026-10-08 approving a meeting action (#188354).
 *
 * Now: a real `iris-code` keeps its own arguments (an old install still works). Otherwise the
 * `iris` CLI that every node has runs the prompt non-interactively: `iris run <prompt>`.
 */
const path = require('path')

function candidates (home) {
  return {
    legacy: ['/usr/local/bin/iris-code', '/usr/bin/iris-code', path.join(home, '.local/bin/iris-code')],
    iris: [path.join(home, '.iris/bin/iris'), '/usr/local/bin/iris', '/usr/bin/iris', path.join(home, '.local/bin/iris')]
  }
}

/**
 * @param {string} prompt
 * @param {{ exists?: (p: string) => boolean, home?: string }} [opts]
 * @returns {{ cmd: string, args: string[], via: 'iris-code' | 'iris' }}
 */
function agentCommand (prompt, opts = {}) {
  const exists = opts.exists || ((p) => { try { return require('fs').existsSync(p) } catch { return false } })
  const c = candidates(opts.home || process.env.HOME || '')
  const legacy = c.legacy.find(exists)
  if (legacy) return { cmd: legacy, args: ['--non-interactive', '--prompt', prompt], via: 'iris-code' }
  // The installer puts `iris` on PATH; a bare name lets the spawn resolve it when none of the
  // usual locations exist (Homebrew, a custom prefix).
  const iris = c.iris.find(exists) || 'iris'
  return { cmd: iris, args: ['run', prompt], via: 'iris' }
}

/** First executable named `name` on PATH, or null. */
function onPath (name, env = process.env, exists) {
  const fs = require('fs')
  const ok = exists || ((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true } catch { return false } })
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (dir && ok(path.join(dir, name))) return path.join(dir, name)
  }
  return null
}

/**
 * The `opencode` runtime (#188351). The executor ran `opencode --non-interactive --prompt <p>`:
 * OpenCode has no --non-interactive flag (it printed its help and exited 1 on every task), and its
 * top-level --prompt starts the interactive TUI — which, with no TTY, never exits and ignores
 * SIGTERM. The non-interactive form is `opencode run <message>`.
 *
 * The node's own `iris` (an OpenCode build) runs it when there is one (#198105). An `opencode` on
 * the PATH used to win: a Mac with Homebrew OpenCode 1.14.50 opened IRIS's database with it, could
 * not write (`NOT NULL constraint failed: session_message.seq`), and every agent task sent there
 * exited 1 while `iris run` on the same Mac worked. It is the fallback for a node without IRIS.
 */
function opencodeCommand (prompt, opts = {}) {
  const run = opts.title ? ['run', '--title', opts.title, prompt] : ['run', prompt]
  const exists = opts.exists || ((p) => { try { return require('fs').existsSync(p) } catch { return false } })
  const iris = candidates(opts.home || process.env.HOME || '').iris.find(exists) ||
    onPath('iris', opts.env, opts.executable) || onPath('iris.exe', opts.env, opts.executable)
  if (iris) return { cmd: iris, args: run, via: 'iris' }
  const found = opts.opencode !== undefined ? opts.opencode : onPath('opencode', opts.env, opts.executable)
  if (found) return { cmd: found, args: run, via: 'opencode' }
  return agentCommand(prompt, opts)
}

/**
 * The session's name on the computer that does the work (#198109): "From studio-mac: tidy the notes".
 * Without one the session is named after its prompt, and reads as if someone sitting here typed it.
 * Null when the job does not say who sent it — a made-up or raw-id sender is worse than none.
 * One line, control characters out: both parts come from another computer.
 */
function senderTitle (task) {
  // eslint-disable-next-line no-control-regex
  const line = (v, max) => String(v || '').replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim().slice(0, max).trim()
  const from = typeof task?.config?.from === 'string' ? line(task.config.from, 64) : ''
  if (!from) return null
  const what = line(task.title, 100)
  return what ? `From ${from}: ${what}` : `From ${from}`
}

/**
 * Permissions for an agent nobody is watching (#188292).
 *
 * `iris run` / `opencode run` ASK before touching a folder outside the task's workspace. On a Hive
 * task that question has no one to answer it: the first live coding task cloned into /tmp and sat
 * on "Permission required: external_directory" until its timeout. So an unattended agent is told
 * the answer in advance — stay inside the workspace — and a refusal comes back to it as a tool
 * error it can work around, instead of a prompt that never returns.
 *
 * A task that genuinely needs another folder says so with config.allow_outside_workspace = true.
 * Anything the node operator already put in OPENCODE_PERMISSION is kept; only the unset
 * external_directory rule is filled in.
 */
function unattendedPermissionEnv (task, env = process.env) {
  if (task && task.config && task.config.allow_outside_workspace === true) return {}
  let current = {}
  try { current = env.OPENCODE_PERMISSION ? JSON.parse(env.OPENCODE_PERMISSION) : {} } catch { current = {} }
  if (!current || typeof current !== 'object' || Array.isArray(current)) current = {}
  if (current.external_directory !== undefined) return {}
  return { OPENCODE_PERMISSION: JSON.stringify({ ...current, external_directory: 'deny' }) }
}

module.exports = { agentCommand, opencodeCommand, senderTitle, onPath, unattendedPermissionEnv }
