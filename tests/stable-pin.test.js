'use strict'

// stable.json is built only from an archive that IS the commit and ships what the updater needs (#195099).

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('child_process')
const path = require('path')
const crypto = require('crypto')
const { buildPin } = require('../scripts/stable-pin')

const root = path.join(__dirname, '..')
const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim()
// `git archive` of a commit writes the same pax comment=<sha> header codeload does.
const tgz = execFileSync('git', ['archive', '--format=tar.gz', '--prefix=iris-daemon/', head], { cwd: root, maxBuffer: 256 * 1024 * 1024 })

test('a commit archive becomes a pin with its sha256', () => {
  const pin = buildPin(head, tgz, new Date('2026-12-02T00:00:00Z'))
  assert.equal(pin.commit, head)
  assert.equal(pin.tarball_sha256, crypto.createHash('sha256').update(tgz).digest('hex'))
  assert.equal(pin.hold, false)
  assert.match(pin.tarball_url, new RegExp(`/tar.gz/${head}$`))
})

test('an archive of a different commit is refused', () => {
  assert.throws(() => buildPin('0'.repeat(40), tgz), /not 0000000/)
})

test('a non-sha is refused', () => {
  assert.throws(() => buildPin('main', tgz), /not a commit sha/)
})
