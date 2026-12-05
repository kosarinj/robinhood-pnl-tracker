// node src/utils/addonLots.test.mjs
import assert from 'node:assert/strict'
import { matchTradeLots } from './addonLots.js'

let passed = 0
const test = (name, fn) => { try { fn(); passed++; console.log(`  ok  ${name}`) } catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1 } }
let id = 0
const b = (date, qty, price, trade = false) => ({ id: ++id, date, isBuy: true, qty, amount: qty * price, trade })
const s = (date, qty, price) => ({ id: ++id, date, isBuy: false, qty, amount: qty * price })
const run = (rows) => matchTradeLots(rows, r => r.trade)

test('nothing marked: nothing matched', () => {
  const r = run([b('2026-06-01', 100, 150), b('2026-12-04', 2, 91), s('2026-12-08', 2, 95)])
  assert.deepEqual(r.open, []); assert.deepEqual(r.closed, []); assert.deepEqual(r.takenBySale, {})
})

test('a marked add sold next week: that trade alone', () => {
  const sale = s('2026-12-08', 2, 95)
  const r = run([b('2026-06-01', 100, 150), b('2026-12-04', 2, 91, true), sale])
  assert.equal(r.closed.length, 1)
  assert.equal(r.closed[0].pnl, 8)
  assert.equal(r.takenBySale[sale.id], 2)
})

test('newest trade lot goes first; the rest stays open', () => {
  const r = run([b('2026-06-01', 100, 150), b('2026-12-01', 10, 100, true), b('2026-12-03', 10, 90, true), s('2026-12-05', 10, 95)])
  assert.equal(r.closed[0].buyPrice, 90)
  assert.deepEqual(r.open.map(l => [l.qty, l.price]), [[10, 100]])
})

test('a sale bigger than the trade lots passes the rest to the core', () => {
  const sale = s('2026-12-02', 30, 110)
  const r = run([b('2026-06-01', 100, 150), b('2026-12-01', 10, 100, true), sale])
  assert.equal(r.takenBySale[sale.id], 10)
  assert.equal(r.closed[0].pnl, 100)
})

test('same-day buy and sell is one round trip whatever the row order', () => {
  const sale = s('2026-12-04', 7, 92)
  const r = run([b('2026-06-01', 100, 150), sale, b('2026-12-04', 7, 91, true)])
  assert.equal(r.closed.length, 1)
  assert.equal(r.closed[0].pnl, 7)
})

console.log(`\n${passed} passed`)
