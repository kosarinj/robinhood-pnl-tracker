import assert from 'node:assert/strict'
import { indexQuote } from './indexQuote.js'
import { vixBand, VIX_BANDS } from '../../src/utils/vixBands.js'

const at = (s) => Date.parse(s) / 1000
const chart = (price, time, bars) => ({
  meta: { regularMarketPrice: price, regularMarketTime: at(time), chartPreviousClose: 35.9 },
  timestamp: bars.map(b => at(b[0])), indicators: { quote: [{ close: bars.map(b => b[1]) }] },
})
const bars = [['2026-11-25T14:30:00Z', 28.3], ['2026-11-27T14:30:00Z', 23.81]]
// With today's forming bar, without it, and with a null bar: Friday's close each time.
for (const extra of [[['2026-11-30T14:30:00Z', 21.68]], [], [['2026-11-30T14:30:00Z', null]]]) {
  const q = indexQuote(chart(21.68, '2026-11-30T20:00:00Z', [...bars, ...extra]))
  assert.deepEqual([q.prevClose, q.changePct, q.asOf], [23.81, -8.95, '2026-11-30'])
}
// After the close in UTC's next day it is still Monday's price.
assert.equal(indexQuote(chart(21.68, '2026-12-01T01:00:00Z', [...bars, ['2026-11-30T14:30:00Z', 21.68]])).prevClose, 23.81)
// On a weekend the price is Friday's, so the change is Friday's.
assert.equal(indexQuote(chart(23.81, '2026-11-27T18:15:00Z', bars)).prevClose, 28.3)
// No prior bar: no change, rather than a wrong one.
assert.equal(indexQuote(chart(21.68, '2026-11-30T20:00:00Z', [])).changePct, null)
assert.equal(indexQuote(chart(21.68, '2026-11-30T20:00:00Z', bars)).percentile, null)
const year = Array.from({ length: 252 }, (_, i) => [new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString(), i + 1])
assert.equal(indexQuote(chart(127, '2026-11-30T20:00:00Z', year)).percentile, 50)
assert.equal(indexQuote(null), null)

assert.equal(vixBand(21.68).range, '20–25')
assert.equal(vixBand(30).range, '30–40')
assert.equal(vixBand(82).range, 'over 40')
assert.equal(vixBand(null), null)
VIX_BANDS.forEach((b, i) => assert.ok(i === 0 || b.max > VIX_BANDS[i - 1].max))
console.log('indexQuote: all tests passed')
