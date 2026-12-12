#!/usr/bin/env node
'use strict'

// Build stable.json for one commit (#195099) — what every installed daemon's background
// auto-update moves to (lib/auto-update.js). Run by .github/workflows/daemon-stable.yml only
// after the smoke CI passed on exactly this commit.
//
//   node scripts/stable-pin.js <40-hex commit> [out.json]
//
// It downloads the SAME codeload tarball the client's `iris daemon update` downloads, proves the
// archive is that commit (pax comment=<sha>), checks the files the updater's pre-flight requires
// are in it, and records the sha256 the client verifies before installing.

const crypto = require('crypto')
const fs = require('fs')
const zlib = require('zlib')

const REPO = process.env.IRIS_DAEMON_REPO || 'FREELABEL/iris-daemon'

function archiveCommit (gunzipped) {
  const m = /comment=([0-9a-f]{40})/.exec(gunzipped.subarray(0, 4096).toString('latin1'))
  return m ? m[1] : null
}

/** File names in a ustar/pax archive (top-level directory stripped). */
function tarNames (buf) {
  const names = []
  let off = 0
  let longName = null
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512)
    if (h.every((b) => b === 0)) break
    const field = (a, b) => h.subarray(a, b).toString('latin1').replace(/\0.*$/s, '')
    const size = parseInt(field(124, 136).trim() || '0', 8) || 0
    const type = field(156, 157)
    const prefix = field(345, 500)
    let name = longName || (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100))
    longName = null
    const body = buf.subarray(off + 512, off + 512 + size)
    if (type === 'x') {
      const m = /\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))
      if (m) longName = m[1]
    } else if (type === 'L') {
      longName = body.toString('utf8').replace(/\0.*$/s, '')
    } else if (type === '0' || type === '') {
      names.push(name.split('/').slice(1).join('/'))
    }
    off += 512 + Math.ceil(size / 512) * 512
  }
  return names
}

function buildPin (commit, tgz, now = new Date()) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`not a commit sha: ${commit}`)
  const tar = zlib.gunzipSync(tgz)
  const inside = archiveCommit(tar)
  if (inside !== commit) throw new Error(`the archive is ${inside || 'not a commit archive'}, not ${commit}`)
  const names = new Set(tarNames(tar))
  for (const f of ['daemon.js', 'daemonctl', 'lib/version-manifest.js', 'lib/auto-update.js', 'package-lock.json']) {
    if (!names.has(f)) throw new Error(`${f} is missing from ${commit} — not pinning it`)
  }
  return {
    schema: 1,
    commit,
    tarball_url: `https://codeload.github.com/${REPO}/tar.gz/${commit}`,
    tarball_sha256: crypto.createHash('sha256').update(tgz).digest('hex'),
    published_at: now.toISOString(),
    hold: false
  }
}

async function main () {
  const [commit, out] = process.argv.slice(2)
  const url = `https://codeload.github.com/${REPO}/tar.gz/${commit}`
  const r = await fetch(url, { headers: { 'User-Agent': 'iris-daemon-stable-pin' } })
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`)
  const pin = buildPin(commit, Buffer.from(await r.arrayBuffer()))
  const json = JSON.stringify({ ...pin, ci_run: process.env.CI_RUN_URL || null }, null, 2) + '\n'
  if (out) fs.writeFileSync(out, json)
  process.stdout.write(json)
}

if (require.main === module) main().catch((e) => { console.error(`stable-pin: ${e.message}`); process.exit(1) })

module.exports = { buildPin, tarNames, archiveCommit }
