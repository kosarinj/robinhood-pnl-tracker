import assert from 'node:assert/strict'
import { computeWashSales, buildWashPlan } from '../src/utils/washPlanner.js'
const B = (date, qty, price, symbol = 'X') => ({ symbol, date, quantity: qty, price, isBuy: true, transCode: 'Buy' })
const S = (date, qty, price, symbol = 'X') => ({ symbol, date, quantity: qty, price, isBuy: false, transCode: 'Sell' })
const asOf = new Date(2026, 11, 26)

// 1. Plain loss, no rebuy: fully counted.
{ const p = buildWashPlan([B('2026-10-01', 100, 50), S('2026-11-01', 100, 40)], 2026, asOf).rows
  assert.equal(p[0].counted, -1000); assert.equal(p[0].deferred, 0); assert.equal(p[0].openWindow.length, 0) }

// 2. Loss, rebuy 100 within 30 days and still held: all deferred to next year.
{ const p = buildWashPlan([B('2026-10-01', 100, 50), S('2026-12-10', 100, 40), B('2026-12-20', 100, 41)], 2026, asOf).rows
  assert.equal(p[0].counted, 0); assert.equal(p[0].deferred, 1000); assert.equal(p[0].heldShares, 100) }

// 3. Partial rebuy: half washed.
{ const p = buildWashPlan([B('2026-10-01', 200, 50), S('2026-12-10', 200, 40), B('2026-12-20', 100, 41)], 2026, asOf).rows
  assert.equal(p[0].counted, -1000); assert.equal(p[0].deferred, 1000)
  assert.equal(p[0].openWindow[0].quantity, 100); assert.equal(p[0].openWindow[0].loss, -1000)
  assert.equal(p[0].deadline.getDate(), 9); assert.equal(p[0].deadline.getMonth(), 0) } // Jan 9

// 4. Washed then replacement sold in same year with no further rebuy: loss returns this year.
{ const p = buildWashPlan([B('2026-10-01', 100, 50), S('2026-11-01', 100, 40), B('2026-11-10', 100, 40), S('2026-12-01', 100, 40)], 2026, asOf).rows
  assert.equal(p[0].counted, -1000); assert.equal(p[0].deferred, 0) }

// 5. Chain: in and out, final rebuy held -> everything deferred.
{ const t = [B('2026-11-01', 100, 50), S('2026-11-05', 100, 45), B('2026-11-08', 100, 44), S('2026-11-20', 100, 42), B('2026-12-01', 100, 41)]
  const p = buildWashPlan(t, 2026, asOf).rows
  assert.equal(p[0].deferred, 700); assert.equal(p[0].counted, 0) }

// 6. Buy BEFORE the loss sale (still held) washes it: add 100, sell the old 100 at a loss.
{ const p = buildWashPlan([B('2026-06-01', 100, 50), B('2026-12-01', 100, 40), S('2026-12-05', 100, 39)], 2026, asOf).rows
  assert.equal(p[0].counted, 0); assert.equal(p[0].deferred, 1100) }

// 7. A lot never replaces itself; a buy >30 days before doesn't wash.
{ const p = buildWashPlan([B('2026-09-01', 100, 50), S('2026-12-05', 100, 40)], 2026, asOf).rows
  assert.equal(p[0].counted, -1000); assert.equal(p[0].noBuyUntil.getDate(), 5); assert.equal(p[0].noBuyUntil.getMonth(), 0) }

// 8. Gains are never washed and a December rebuy after a Jan-2027 view shifts year.
{ const { sales } = computeWashSales([B('2026-10-01', 100, 50), S('2026-12-05', 100, 60), B('2026-12-10', 100, 55)])
  assert.equal(sales[0].disallowed, 0); assert.equal(sales[0].gain, 1000) }

// 9. Cross-year: Dec loss washed by a Jan buy -> 2026 shows 0, 2027 starts with the deferred basis.
{ const t = [B('2026-10-01', 100, 50), S('2026-12-28', 100, 40), B('2027-01-10', 100, 40), S('2027-03-01', 100, 40)]
  assert.equal(buildWashPlan(t, 2026, new Date(2027, 3, 1)).rows[0].counted, 0)
  assert.equal(buildWashPlan(t, 2027, new Date(2027, 3, 1)).rows[0].counted, -1000) }
console.log('washPlanner: all tests passed')
