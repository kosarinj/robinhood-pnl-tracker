import assert from 'node:assert/strict'
import { captureDue, parseAsOf, bookIsCurrent, parseNasdaqBook, quotesForLegs } from './optionCloses.js'

// Winter is UTC-5, summer UTC-4.
const at = (s) => new Date(s)
assert.equal(captureDue(at('2026-11-30T14:39:00Z'), 0), false)
assert.equal(captureDue(at('2026-11-30T14:41:00Z'), 0), true)
assert.equal(captureDue(at('2026-07-01T13:41:00Z'), 0), true)
assert.equal(captureDue(at('2026-11-30T20:59:00Z'), at('2026-11-30T20:57:22Z').getTime()), false)
assert.equal(captureDue(at('2026-11-30T20:59:22Z'), at('2026-11-30T20:57:22Z').getTime()), true)
assert.equal(captureDue(at('2026-11-30T21:00:00Z'), 0), false)
assert.equal(captureDue(at('2026-11-28T18:00:00Z'), 0), false) // Saturday
assert.equal(captureDue(at('2026-11-30T17:00:00Z'), at('2026-11-30T16:45:00Z').getTime()), false)

assert.deepEqual(parseAsOf('NOV 30, 2026 12:15 PM ET'), { date: '2026-11-30', mins: 735 })
assert.equal(parseAsOf('NOV 30, 2026'), null)
assert.equal(bookIsCurrent('NOV 30, 2026 12:15 PM ET', at('2026-11-30T17:18:00Z')), true)
assert.equal(bookIsCurrent('NOV 27, 2026 1:00 PM ET', at('2026-11-30T17:18:00Z')), false) // prior session
assert.equal(bookIsCurrent('NOV 27, 2026 1:00 PM ET', at('2026-11-27T20:55:00Z')), false) // early close
assert.equal(bookIsCurrent(null, at('2026-11-30T17:18:00Z')), false)

const row = (strike, c_Bid, c_Ask, p_Bid, p_Ask) => ({ expirygroup: '', strike, c_Bid, c_Ask, p_Bid, p_Ask })
const parsed = parseNasdaqBook({
  lastTrade: 'LAST TRADE: $68.86 (AS OF NOV 30, 2026 12:15 PM ET)',
  table: { rows: [
    { expirygroup: 'December 4, 2026', strike: null },
    row('70.00', '1.88', '1.96', '3.00', '3.20'),
    row('90.00', '--', '0.02', '21.00', '20.00'),
    row('75.00', '1', '2', '1', '2'), row('75.00', '3', '4', '3', '4'),
    { expirygroup: 'January 19, 2029', strike: null },
    row('1,000.00', '5.00', '6.00', '--', '--'),
  ] },
})
const leg = (expiry, strike, right) => ({ expiry, strike, right })
const r = quotesForLegs([
  leg('2026-12-04', 70, 'C'), leg('2026-12-04', 70, 'P'), leg('2029-01-19', 1000, 'C'), leg('2026-12-04', 90, 'C'),
  leg('2026-12-04', 90, 'P'), leg('2026-12-04', 75, 'C'), leg('2029-01-19', 1000, 'P'), leg('2027-01-15', 70, 'C'),
], parsed)
assert.deepEqual(r.found.map(x => [x.bid, x.ask, x.mid]), [[1.88, 1.96, 1.92], [3, 3.2, 3.1], [5, 6, 5.5], [null, 0.02, null]])
assert.equal(r.missing.length, 4) // crossed, listed twice, unquoted, not listed
console.log('optionCloses: all tests passed')

// Saved closes: newest per contract, and the one before today for the day's move.
{
  const { indexQuoteCloses, pickCloseBook } = await import('./optionCloses.js')
  const rows = [
    { contract_key: 'HOOD|20281221|150|C', mark_date: '2026-11-30', mid: 9.1, bid: 8.8, ask: 9.4, underlying: 70 },
    { contract_key: 'HOOD|20281221|150|C', mark_date: '2026-12-01', mid: 9.6, bid: 9.3, ask: 9.9, underlying: 72 },
    { contract_key: 'HOOD|20261204|70|P', mark_date: '2026-12-01', mid: null, bid: null, ask: 0.5 },
  ]
  const ev = indexQuoteCloses(rows, '2026-12-01')
  assert.equal(ev.latest['HOOD|20281221|150|C'].mid, 9.6)
  assert.equal(ev.prior['HOOD|20281221|150|C'].mid, 9.1)
  assert.equal(ev.latest['HOOD|20281221|150|C'].underlying, 72)
  assert.equal(ev.latest['HOOD|20261204|70|P'], undefined) // one-sided: not a price
  // Next morning both closes are behind us: the latest is also the prior.
  const am = indexQuoteCloses(rows, '2026-12-02')
  assert.equal(am.latest['HOOD|20281221|150|C'].mid, 9.6)
  assert.equal(am.prior['HOOD|20281221|150|C'].mid, 9.6)
  assert.equal(indexQuoteCloses(rows, '2026-11-30').latest['HOOD|20281221|150|C'].mid, 9.1)
  const i = { mid: 1, markDate: '2026-12-01' }, n = { mid: 2, markDate: '2026-12-01', src: 'nasdaq' }
  assert.equal(pickCloseBook(i, n), i)
  assert.equal(pickCloseBook({ ...i, markDate: '2026-11-30' }, n), n)
  assert.equal(pickCloseBook(null, n), n)
  assert.equal(pickCloseBook(null, null), null)
  console.log('saved closes: ok')
}
