import assert from 'node:assert/strict'
import { moveToRecover, openBasis, quoteLeg, fillSigmas, legValue, positionChange, caps, cheapToClose, closeCost, closeGain, yearsLeft } from './recovery.js'
import { bsPrice } from './blackScholes.js'

const now = Date.parse('2026-11-30T21:00:00Z')
const near = (a, b, e = 0.02) => assert.ok(Math.abs(a - b) <= e, `${a} vs ${b}`)
const t = (trans_date, trans_code, contracts, amount) => ({ trans_date, trans_code, contracts, amount })

// LIFO: the later, cheaper sale is the one bought back.
assert.equal(openBasis([t('2026-01-02', 'STO', 1, 1000), t('2026-02-02', 'STO', 1, 300), t('2026-03-02', 'BTC', 1, 50)], false, 1), 10)
assert.equal(openBasis([t('2026-01-02', 'STO', 2, 600)], false, 2), 3)
// Same day, closed before re-opened in the file: still balances.
assert.equal(openBasis([t('2026-01-02', 'BTC', 1, 10), t('2026-01-02', 'STO', 2, 600)], false, 1), 3)
// History that doesn't account for the position gives no basis rather than a wrong one.
assert.equal(openBasis([t('2026-01-02', 'STO', 1, 600)], false, 2), null)
assert.equal(openBasis([], true, 1), null)
assert.equal(openBasis([t('2026-01-02', 'BTO', 2, 400), t('2026-01-09', 'OEXP', 1, 0)], true, 1), 2)

const mk = (o) => fillSigmas([quoteLeg({ key: 'k', contracts: 1, isLong: false, basis: 10, type: 'call', expiry: '2027-01-15', strike: 60, ...o }, o.q, 50, now)])[0]
const price = (type, K, expiry, vol, S = 50, at = now) => bsPrice(type, S, K, yearsLeft(expiry, at), 0.045, vol)
const pair = (p) => ({ bid: p - 0.05, ask: p + 0.05 })
const c60 = mk({ q: pair(price('call', 60, '2027-01-15', 0.9)) })
near(c60.sigma, 0.9, 0.005)
// At today's price and time a leg is worth its mark.
near(legValue(c60, 50, 50, now, now), c60.mark, 1e-9)
near(legValue(c60, 50, 65, now, now), price('call', 60, '2027-01-15', 0.9, 65), 0.05)
// After expiry it is worth its intrinsic value.
assert.equal(legValue(c60, 50, 65, now, Date.parse('2027-02-01T21:00:00Z')), 5)
assert.equal(legValue(c60, 50, 55, now, Date.parse('2027-02-01T21:00:00Z')), 0)

// Covered call at expiry: capped at the strike, plus the premium left in it.
const after = Date.parse('2027-01-16T21:00:00Z')
const pos = { spot: 50, shares: 100, legs: [c60], now, at: after }
near(positionChange({ ...pos, S: 65 }), 1500 - 500 + c60.mark * 100)
near(positionChange({ ...pos, S: 80 }), positionChange({ ...pos, S: 65 }))
// Bought back at the ask: all of the gain, less the half spread paid.
near(positionChange({ ...pos, S: 80, bought: { k: 1 } }), 3000 - 5)
// Nothing moves, nothing changes.
near(positionChange({ ...pos, S: 50, at: now }), 0)
// Buying back more than is open buys only what is open.
near(positionChange({ ...pos, S: 80, bought: { k: 9 } }), 3000 - 5)
// A long put is never "bought back", and adds its own loss on a rise.
const put = mk({ key: 'p', type: 'put', strike: 48, isLong: true, q: pair(price('put', 48, '2027-01-15', 0.9)) })
near(positionChange({ ...pos, legs: [put], S: 65, bought: { p: 1 } }), 1500 - put.mark * 100)
// Unquoted legs are left out.
const blind = mk({ key: 'b', q: null })
assert.equal(blind.mark, null)
near(positionChange({ ...pos, legs: [blind], S: 65 }), 1500)
// No bid: half the ask at most. Crossed: no quote.
near(mk({ q: { bid: null, ask: 0.02 } }).mark, 0.01, 1e-9)
assert.equal(mk({ q: { bid: 2, ask: 1 } }).mark, null)

// Caps.
const leg = (strike, expiry, isLong, contracts = 1, type = 'call') => ({ key: `${strike}${expiry}${isLong}`, strike, expiry, isLong, contracts, type })
let c = caps([leg(60, '2027-01-15', false)], 203)
assert.deepEqual([c.uncappedShares, c.firstCap.strike, c.bare], [103, 60, 0])
// A call spread caps nothing.
c = caps([leg(60, '2027-01-15', false), leg(62.5, '2027-01-15', true)], 100)
assert.deepEqual([c.uncappedShares, c.firstCap], [100, null])
// A later long covers an earlier short, but never the reverse.
assert.equal(caps([leg(60, '2027-01-15', false), leg(60, '2027-06-18', true)], 100).firstCap, null)
assert.equal(caps([leg(60, '2027-06-18', false), leg(60, '2027-01-15', true)], 100).firstCap.strike, 60)
// One long can't cover two shorts, and puts are ignored.
c = caps([leg(60, '2027-01-15', false, 2), leg(65, '2027-01-15', true), leg(40, '2027-01-15', false, 1, 'put')], 200)
assert.deepEqual([c.capping[0].contracts, c.uncappedShares], [1, 100])
assert.equal(caps([leg(60, '2027-01-15', false, 2)], 100).bare, 1)

// A long far above the short still gives up the stretch between: a cap, but covered.
c = caps([leg(60, '2026-12-18', false), leg(100, '2027-06-17', true)], 0)
assert.deepEqual([c.firstCap.strike, c.bare], [60, 0])
assert.equal(caps([leg(60, '2026-12-18', false), leg(55, '2026-12-18', true)], 100).firstCap, null)

near(moveToRecover(m => 10000 * m, 2500), 0.25, 1e-4)
assert.equal(moveToRecover(m => Math.min(1000, 10000 * m), 2500), null) // capped out
assert.equal(moveToRecover(m => 10000 * m, -50), 0)
near(moveToRecover(m => 10000 * m - 500, 500), 0.1, 1e-4)

// Cheap to close.
const ch = (o) => cheapToClose({ isLong: false, type: 'call', strike: 100, expiry: '2027-01-15', ask: 0.16, basis: 10, ...o }, 50, now)
assert.equal(ch({}), true)
assert.equal(ch({ ask: 0.9 }), true) // under a tenth of the $10 sale
assert.equal(ch({ ask: 1.1 }), false)
assert.equal(ch({ expiry: '2026-12-11' }), false) // expiring soon: let it
assert.equal(ch({ strike: 45 }), false)
assert.equal(ch({ isLong: true }), false)
assert.equal(ch({ ask: null }), false)
near(closeCost({ ask: 0.16, contracts: 2 }), 32)
near(closeGain({ ask: 0.16, basis: 10, contracts: 1 }), 984)
assert.equal(closeGain({ ask: 0.16, basis: null, contracts: 1 }), null)
console.log('recovery: all tests passed')
