'use strict'

/**
 * Start IRIS Desktop on this machine for someone who is not sitting at it.
 *
 * The phone and the browser reach the IRIS app running here. When it is closed they reach nothing,
 * and until now the only fix was to walk to the computer. The daemon is still up, so it can open it.
 *
 * Only the installed app, from where its own installer puts it, with no arguments and no shell:
 * nothing in the request chooses what runs. Null when it is not installed there (a rented machine
 * runs the engine as a service, Linux has no fixed place): the page then offers no button.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

/** The folders IRIS Desktop's own installer uses on Windows. */
function windowsFolders (env = process.env) {
  const w = path.win32
  return [
    env.LOCALAPPDATA && w.join(env.LOCALAPPDATA, 'IRIS'),
    env.LOCALAPPDATA && w.join(env.LOCALAPPDATA, 'Programs', 'IRIS'),
    env.ProgramFiles && w.join(env.ProgramFiles, 'IRIS')
  ].filter(Boolean)
}

/** {cmd, args} that opens IRIS Desktop here, or null when this machine has none we can open. */
function desktopLauncher ({ platform = process.platform, home = os.homedir(), env = process.env, exists = fs.existsSync } = {}) {
  const has = (p) => { try { return !!p && exists(p) } catch { return false } }
  if (platform === 'darwin') {
    const app = ['/Applications/IRIS.app', path.posix.join(home, 'Applications', 'IRIS.app')].find(has)
    // -g: do not take the screen from whoever is using the computer.
    return app ? { cmd: '/usr/bin/open', args: ['-g', '-a', app] } : null
  }
  if (platform === 'win32') {
    const exe = windowsFolders(env).map((d) => path.win32.join(d, 'IRIS.exe')).find(has)
    return exe ? { cmd: exe, args: [] } : null
  }
  return null
}

/** Run a launcher, detached. Resolves {ok} once it has started, or {ok:false, why}. Never throws. */
function launch (l, { spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    if (!l) return resolve({ ok: false, why: 'not installed' })
    let child
    try { child = spawnImpl(l.cmd, l.args, { detached: true, stdio: 'ignore', shell: false }) } catch (err) { return resolve({ ok: false, why: err.message }) }
    child.once('error', (err) => resolve({ ok: false, why: err.message }))
    child.once('spawn', () => { child.unref(); resolve({ ok: true }) })
  })
}

module.exports = { desktopLauncher, launch, windowsFolders }
