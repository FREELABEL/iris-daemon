#!/usr/bin/env node
// IRIS machine: apply the starter kit, idempotently (#194772).
//
// A kit is a small declarative file, /opt/iris-machine/kits/<kit>.json:
//   files      directories under kits/files/ copied into HOME. Never overwrites: a file the
//              customer has (or deleted and re-created) is theirs.
//   playbooks  published playbooks installed with `iris playbook install <name> --global`.
//   agents     TODO (see README): `iris agents create` makes an ACCOUNT-level platform agent, not
//              something on this machine, so a machine boot must not mint them. Left empty.
//
// Progress is kept in ~/.iris/machine/kit-state.json, so each boot only does what is missing:
// a playbook that failed (network, platform down) is retried next boot; one that installed is
// never reinstalled. Changing IRIS_STARTER_KIT later ADDS the new kit; nothing is removed.

'use strict'
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const KITS_DIR = process.env.IRIS_MACHINE_KITS_DIR || '/opt/iris-machine/kits'

function readJson (file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')) } catch { return fallback }
}

function writeJson (file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, file)
}

function loadKit (name, kitsDir = KITS_DIR) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`bad kit name "${name}"`)
  const kit = readJson(path.join(kitsDir, `${name}.json`))
  if (!kit) throw new Error(`no kit "${name}" in ${kitsDir}`)
  return { files: [], playbooks: [], agents: [], version: 1, ...kit, name }
}

/** Copy src into dest without overwriting anything. Returns the files created. */
function copyMissing (src, dest, created = []) {
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name)
    const d = path.join(dest, entry.name)
    if (entry.isDirectory()) {
      fs.mkdirSync(d, { recursive: true })
      copyMissing(s, d, created)
    } else if (entry.isFile() && !fs.existsSync(d)) {
      fs.copyFileSync(s, d, fs.constants.COPYFILE_EXCL)
      created.push(d)
    }
  }
  return created
}

function defaultInstall (name, home) {
  const r = spawnSync('iris', ['playbook', 'install', name, '--global', '--no-sync'], {
    cwd: home,
    env: { ...process.env, HOME: home, NONINTERACTIVE: '1', CI: '1' },
    encoding: 'utf-8',
    timeout: 180000
  })
  const out = `${r.stdout || ''}${r.stderr || ''}`
  if (r.status === 0 || /already (installed|exists)/i.test(out)) return { ok: true }
  return { ok: false, error: (r.error && r.error.code) || `exit ${r.status}: ${out.trim().split('\n').slice(-1)[0] || ''}`.slice(0, 200) }
}

/**
 * Apply `kitName` to `home`. `install(name, home)` installs one playbook ({ok, error}).
 * Returns { kit, created, installed, failed, skipped }.
 */
function applyKit (kitName, home, { kitsDir = KITS_DIR, install = defaultInstall, now = () => new Date().toISOString() } = {}) {
  const kit = loadKit(kitName, kitsDir)
  const stateFile = path.join(home, '.iris', 'machine', 'kit-state.json')
  const state = readJson(stateFile, { kits: {} })
  const ks = state.kits[kit.name] || { files: false, playbooks: {} }
  const result = { kit: kit.name, created: [], installed: [], failed: [], skipped: [] }

  if (!ks.files || ks.version !== kit.version) {
    for (const dir of kit.files) {
      const src = path.join(kitsDir, 'files', dir)
      if (fs.existsSync(src)) result.created.push(...copyMissing(src, home))
    }
    ks.files = true
  }

  for (const pb of kit.playbooks) {
    if (ks.playbooks[pb] === 'installed') { result.skipped.push(pb); continue }
    const r = install(pb, home)
    if (r.ok) { ks.playbooks[pb] = 'installed'; result.installed.push(pb) } else { ks.playbooks[pb] = `failed: ${r.error}`; result.failed.push(pb) }
  }

  ks.version = kit.version
  ks.applied_at = now()
  ks.complete = result.failed.length === 0
  state.kits[kit.name] = ks
  state.current = kit.name
  writeJson(stateFile, state)
  return result
}

if (require.main === module) {
  const home = process.env.HOME
  const machine = readJson(path.join(home, '.iris', 'machine.json'), {})
  const name = process.argv[2] || machine.kit || 'none'
  try {
    const r = applyKit(name, home)
    console.log(`[kit] ${r.kit}: ${r.created.length} file(s) added, installed [${r.installed.join(', ')}], already [${r.skipped.join(', ')}]` +
      (r.failed.length ? `, FAILED [${r.failed.join(', ')}] (retried next boot)` : ''))
    process.exit(r.failed.length ? 2 : 0)
  } catch (err) {
    console.error(`[kit] ${name}: ${err.message}`)
    process.exit(1)
  }
}

module.exports = { applyKit, loadKit, copyMissing }
