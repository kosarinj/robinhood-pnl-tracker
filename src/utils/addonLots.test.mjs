// node src/utils/addonLots.test.mjs
import assert from 'node:assert/strict'
import { addonLots } from './addonLots.js'

let passed = 0
const test = (name, fn) => { try { fn(); passed++; console.log(`  ok  ${name}`) } catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1 } }
const b = (date, qty, price) => ({ date, isBuy: true, qty, amount: qty * price })
const s = (date, qty, price) => ({ date, isBuy: false, qty, amount: qty * price })

test('add 10 on a dip, sell 10 two days later: that trade alone', () => {
  const r = addonLots([b('2026-06-01', 100, 150), b('2026-12-04', 10, 91), s('2026-12-08', 10, 95)])
  assert.equal(r.core, 100)
  assert.deepEqual(r.open, [])
  assert.equal(r.closed.length, 1)
  assert.equal(r.closed[0].pnl, 40)
})

test('the newest add goes first', () => {
  const r = addonLots([b('2026-06-01', 100, 150), b('2026-12-01', 10, 100), b('2026-12-03', 10, 90), s('2026-12-05', 10, 95)])
  assert.equal(r.closed[0].buyPrice, 90)
  assert.equal(r.closed[0].pnl, 50)
  assert.deepEqual(r.open.map(l => [l.qty, l.price]), [[10, 100]])
})

test('a partial sale splits the lot', () => {
  const r = addonLots([b('2026-06-01', 100, 150), b('2026-12-01', 10, 100), s('2026-12-02', 4, 104)])
  assert.equal(r.closed[0].qty, 4)
  assert.equal(r.closed[0].pnl, 16)
  assert.equal(r.open[0].qty, 6)
})

test('same-day buy and sell is one round trip whatever the row order', () => {
  const r = addonLots([b('2026-06-01', 100, 150), s('2026-12-04', 7, 92), b('2026-12-04', 7, 91)])
  assert.equal(r.closed.length, 1)
  assert.equal(r.closed[0].pnl, 7)
  assert.equal(r.core, 100)
})

test('selling more than the adds comes out of the core', () => {
  const r = addonLots([b('2026-06-01', 100, 150), b('2026-12-01', 10, 100), s('2026-12-02', 30, 110)])
  assert.equal(r.closed.length, 1)
  assert.equal(r.closed[0].qty, 10)
  assert.equal(r.core, 80)
})

test('after selling out, the next buy starts a new core', () => {
  const r = addonLots([b('2026-01-01', 50, 10), s('2026-02-01', 50, 12), b('2026-03-01', 20, 11)], { since: null })
  assert.equal(r.core, 20)
  assert.deepEqual(r.open, [])
  assert.deepEqual(r.closed, [])
})

test('buys before the start date are core, not add-ons', () => {
  const r = addonLots([b('2026-05-01', 2, 80), b('2026-06-01', 98, 150), b('2026-12-04', 7, 91), s('2026-12-04', 7, 92)])
  assert.equal(r.core, 100)
  assert.equal(r.closed.length, 1)
  assert.equal(r.closed[0].pnl, 7)
})

console.log(`\n${passed} passed`)
