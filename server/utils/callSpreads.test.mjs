import assert from 'node:assert/strict'
import { parseNasdaqChain, weeklyExpiries, sessionsUntil, buildCallSpreads, pickSpreads, listedWidths, fadeStats, callExposure } from './callSpreads.js'
import { bsCall } from './blackScholes.js'

const chain = parseNasdaqChain({
  lastTrade: 'LAST TRADE: $1,068.64 (AS OF NOV 30, 2026 10:04 AM ET)',
  table: { rows: [
    { expirygroup: 'December 4, 2026', strike: null },
    { expirygroup: '', strike: '70.00', c_Bid: '1.88', c_Ask: '1.96', c_Openinterest: '3712' },
    { expirygroup: '', strike: '1,070.00', c_Bid: '--', c_Ask: '--', c_Openinterest: '--' },
    { expirygroup: 'December 11, 2026', strike: null },
    { expirygroup: '', strike: '70.00', c_Bid: '3.00', c_Ask: '3.20', c_Openinterest: '197' },
  ] },
})
assert.equal(chain.spot, 1068.64)
assert.deepEqual(Object.keys(chain.calls), ['2026-12-04', '2026-12-11'])
assert.deepEqual(chain.calls['2026-12-04'][0], { strike: 70, bid: 1.88, ask: 1.96, oi: 3712 })
assert.deepEqual(chain.calls['2026-12-04'][1], { strike: 1070, bid: null, ask: null, oi: 0 })

// Mon/Wed/Fri listings: the week's last one. Holiday Friday falls to Thursday.
assert.deepEqual(weeklyExpiries(['2026-11-30', '2026-12-02', '2026-12-04', '2026-12-11'], '2026-11-30'),
  { thisWeek: '2026-12-04', nextWeek: '2026-12-11' })
assert.deepEqual(weeklyExpiries(['2026-12-24', '2026-12-31'], '2026-12-21'), { thisWeek: '2026-12-24', nextWeek: '2026-12-31' })
assert.deepEqual(weeklyExpiries(['2026-12-04', '2026-12-11'], '2026-12-04'), { thisWeek: null, nextWeek: '2026-12-11' })
assert.equal(sessionsUntil('2026-11-30', '2026-12-04'), 4)
assert.equal(sessionsUntil('2026-12-04', '2026-12-11'), 5)

// A chain priced at one vol: odds must come back out of it.
const S = 68.6, T = 4.2 / 365, vol = 0.8
const calls = []
for (let k = 66; k <= 80; k += 0.5) {
  const p = bsCall(S, k, T, 0.045, vol)
  calls.push({ strike: k, bid: Math.max(0, Math.round((p - 0.02) * 100) / 100), ask: Math.round((p + 0.02) * 100) / 100, oi: 100 })
}
const sp = buildCallSpreads({ calls, spot: S, T })
assert.ok(sp.length > 10)
for (const x of sp) {
  assert.ok(x.shortStrike > S && x.longStrike === x.shortStrike + x.width)
  assert.ok(x.natural < x.mid && x.mid < x.width)
  assert.ok(Math.abs(x.maxProfit + x.maxLoss - x.width * 100) <= 1)
  assert.ok(x.probProfit >= x.probExpireBelow)
  assert.ok(Math.abs(x.iv - 80) < 6)
}
// Fair quotes give no free lunch: the odds roughly match the payoff.
for (const x of sp.filter(x => x.width === 1 && x.mid >= 0.15)) {
  assert.ok(Math.abs(x.probProfit / 100 - (1 - x.mid / x.width)) < 0.06, JSON.stringify(x))
}
const picks = pickSpreads(sp)
assert.ok(picks.filter(x => x.width === 1).length >= 2 && picks.length <= 6)
assert.equal(new Set(picks).size, picks.length)

const ks = (...a) => a.map(strike => ({ strike }))
assert.deepEqual(listedWidths(ks(70, 70.5, 71, 72), 69), [0.5, 1])
assert.deepEqual(listedWidths(ks(410, 412.5, 415, 420), 408), [2.5])
assert.deepEqual(listedWidths(ks(60, 60.5, 80, 85), 70), [5]) // strikes under the price don't count
assert.deepEqual(listedWidths([], 70), [])

// Bad quotes never become candidates: crossed, zero bid, credit past the width.
assert.equal(buildCallSpreads({ calls: [{ strike: 70, bid: 2, ask: 1, oi: 1 }, { strike: 71, bid: 0.5, ask: 0.6, oi: 1 }], spot: S, T }).length, 0)
assert.equal(buildCallSpreads({ calls: [{ strike: 70, bid: 0, ask: 1, oi: 1 }, { strike: 71, bid: 0.1, ask: 0.2, oi: 1 }], spot: S, T }).length, 0)
assert.equal(buildCallSpreads({ calls: [{ strike: 70, bid: 2, ask: 2.1, oi: 1 }, { strike: 71, bid: 0.1, ask: 0.2, oi: 1 }], spot: S, T }).length, 0)
assert.equal(buildCallSpreads({ calls: [{ strike: 70, bid: 2, ask: 2.1, oi: 1 }], spot: 0, T }).length, 0)

// Two pops: 100->105 is lower 2 later, 104->110 is not.
assert.deepEqual(fadeStats([100, 105, 106, 104, 110, 111, 112], 4, 2), { n: 2, lower: 1, allN: 4, allPct: 25 })

// 2 short against 200 shares plus a spread: nothing left to cover with.
assert.deepEqual(callExposure([
  { expiry: '2026-12-04', isLong: false, contracts: 3 },
  { expiry: '2026-12-04', isLong: true, contracts: 1 },
], 200), { uncapped: 2, capped: 1, freeShares: 0 })
// A long in another expiry caps nothing.
assert.equal(callExposure([
  { expiry: '2026-12-04', isLong: false, contracts: 1 },
  { expiry: '2028-06-16', isLong: true, contracts: 1 },
], 250).freeShares, 150)

console.log('callSpreads: all tests passed')
