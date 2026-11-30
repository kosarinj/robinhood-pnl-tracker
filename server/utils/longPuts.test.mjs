import assert from 'node:assert/strict'
import { putNet, emptyLongPuts, bookLongPut, addLongPuts, longPutSummary, longPutBucket, LONG_PUT_BUCKETS } from './longPuts.js'

const trades = [
  { code: 'STC', cost: 220, proceeds: 500, pnl: 280, contracts: 1 },
  { code: 'STC', cost: 220, proceeds: 90, pnl: -130, contracts: 1 },
  { code: 'STC', cost: 100, proceeds: 100, pnl: 0, contracts: 1 }, // break-even is not a gain
  { code: 'OEXP', cost: 440, proceeds: 0, pnl: -440, contracts: 2 },
  { code: 'OEXC', cost: 150, proceeds: 0, pnl: -150, contracts: 1 },
  { code: 'STC', cost: 60, proceeds: 10, pnl: -50, contracts: 1, spreadLeg: true },
  { code: 'OEXP', cost: 70, proceeds: 0, pnl: -70, contracts: 1, spreadLeg: true },
]
const s = emptyLongPuts()
for (const t of trades) bookLongPut(s, t)
assert.deepEqual(LONG_PUT_BUCKETS.map(b => s[b].n), [1, 2, 1, 1, 2])
// Every close lands once, so the buckets add to the column.
const sum = longPutSummary(s)
assert.equal(sum.total, trades.reduce((a, t) => a + t.pnl, 0))
assert.equal(sum.count, trades.length)
// Spread legs and exercised puts stay out of the hedge rate.
assert.deepEqual([sum.cost, sum.proceeds, sum.pnl, sum.soldPnl, sum.soldContracts], [980, 690, -290, 150, 3])
assert.equal(sum.backPerDollar.toFixed(4), (690 / 980).toFixed(4))
assert.equal(longPutBucket({ code: 'stc', pnl: 5 }), 'soldGain')
assert.equal(longPutBucket({ code: 'OEXCS', pnl: -5 }), 'exercised')

// Short legs of the two spreads made 200, and another sold put made 75.
const net = putNet({ longPuts: sum.total, shortPuts: 275, spreadPuts: 200 - 120, split: s })
assert.deepEqual([net.hedges, net.exercised, net.spreads, net.otherSold], [-290, -150, 80, 75])
assert.equal(net.hedges + net.exercised + net.spreads + net.otherSold, net.total)

// Adding rows neither loses nor mutates.
const two = addLongPuts(addLongPuts(null, s), s)
assert.equal(longPutSummary(two).total, 2 * sum.total)
assert.equal(s.expired.contracts, 2)
assert.equal(longPutSummary(addLongPuts(null, undefined)).backPerDollar, null)
console.log('longPuts: all tests passed')
