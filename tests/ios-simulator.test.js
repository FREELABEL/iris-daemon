/**
 * iOS Simulator capability (#195826) — only AVAILABLE iOS runtimes count; anything else is "no".
 */
const { test } = require('node:test')
const assert = require('node:assert')
const { parseRuntimes, refresh } = require('../daemon/ios-simulator')

test('available iOS runtimes only, sorted, de-duplicated', () => {
  // The real `xcrun simctl list runtimes -j` shape (Xcode 16), trimmed.
  const json = JSON.stringify({ runtimes: [
    { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-1', platform: 'iOS', version: '18.1', isAvailable: true },
    { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-17-5', platform: 'iOS', version: '17.5', isAvailable: true },
    { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-16-4', platform: 'iOS', version: '16.4', isAvailable: false },
    { identifier: 'com.apple.CoreSimulator.SimRuntime.watchOS-11-1', platform: 'watchOS', version: '11.1', isAvailable: true },
    { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-17-5', platform: 'iOS', version: '17.5', isAvailable: true }
  ] })
  assert.deepStrictEqual(parseRuntimes(json), ['17.5', '18.1'])
})

test('garbage is no runtimes, never a throw', () => {
  assert.deepStrictEqual(parseRuntimes('not json'), [])
  assert.deepStrictEqual(parseRuntimes({}), [])
})

test('not a Mac: no runtimes, without running anything', async () => {
  assert.deepStrictEqual(await refresh('linux'), { runtimes: [] })
})
