// #194809: A/B variants for a SOM strategy. Run: node --test som/tests/variants.test.js
const test = require('node:test')
const assert = require('node:assert')
const { variantLabel, variantsFor, pickStrategyName, baseOf } = require('../helpers/variants')

const BASE = 'Song Wars Invite | V1'
const T = names => names.map((name, i) => ({ id: i + 1, name, steps: [{ instructions: name }] }))

test('a strategy with no variants is sent as itself', () => {
  const tpl = T([BASE, 'IRIS for Creators | V1'])
  assert.strictEqual(pickStrategyName(tpl, BASE, 123), BASE)
})

test('only "<base> · <label>" counts as a variant — not other strategies that share a prefix', () => {
  const tpl = T([BASE, `${BASE} · A`, `${BASE} · B`, `${BASE} V2`, 'Song Wars Invite | V10 · A', `${BASE} · `, `${BASE} · has spaces`])
  assert.deepStrictEqual(variantsFor(tpl, BASE).map(t => t.name), [`${BASE} · A`, `${BASE} · B`])
  assert.strictEqual(variantLabel(`${BASE} · C`, BASE), 'C')
  assert.strictEqual(variantLabel(BASE, BASE), null)
})

test('with variants, a lead is never sent the base', () => {
  const tpl = T([BASE, `${BASE} · A`, `${BASE} · B`, `${BASE} · C`])
  for (let id = 1; id <= 500; id++) assert.notStrictEqual(pickStrategyName(tpl, BASE, id), BASE)
})

test('the pick is stable per lead, whatever order the API returns the templates in', () => {
  const a = T([BASE, `${BASE} · A`, `${BASE} · B`, `${BASE} · C`])
  const b = [...a].reverse()
  for (let id = 1; id <= 200; id++) assert.strictEqual(pickStrategyName(a, BASE, id), pickStrategyName(b, BASE, id))
})

test('leads spread roughly evenly across variants', () => {
  const tpl = T([BASE, `${BASE} · A`, `${BASE} · B`, `${BASE} · C`])
  const n = { A: 0, B: 0, C: 0 }
  for (let id = 30000; id < 33000; id++) n[variantLabel(pickStrategyName(tpl, BASE, id), BASE)]++
  for (const k of Object.keys(n)) assert.ok(n[k] > 800 && n[k] < 1200, `${k}=${n[k]} of 3000`)
})

test('no lead id → the base (never a random pick that could change on retry)', () => {
  const tpl = T([BASE, `${BASE} · A`, `${BASE} · B`])
  assert.strictEqual(pickStrategyName(tpl, BASE, null), BASE)
  assert.strictEqual(pickStrategyName(tpl, BASE, undefined), BASE)
})

test('baseOf strips the variant label for reports', () => {
  assert.strictEqual(baseOf(`${BASE} · B`), BASE)
  assert.strictEqual(baseOf(BASE), BASE)
  assert.strictEqual(baseOf('A · B · C'), 'A · B')
})
