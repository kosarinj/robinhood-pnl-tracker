import assert from 'node:assert/strict'
import { groupLegs } from './groupLegs.js'

const P = (k, side, n, opened, extra = {}) => ({ symbol: `CRCL 12/4/2026 Put $${k}`, side, contracts: n, opened, mark: 1, openPnl: 10 * n, costPerShare: 1, premiumPerShare: 1, ...extra })
const C = (k, side, n, opened, extra = {}) => ({ ...P(k, side, n, opened, extra), symbol: `CRCL 12/4/2026 Call $${k}` })

// The CRCL book: 49.5, 47.5, 45 bought; 48.5/48 put spread; 52/51 call spread.
const g = groupLegs([
  P('49.50', 'long', 1, '2026-11-30'), P('47.50', 'long', 1, '2026-12-01'), P('45.00', 'long', 1, '2026-12-01'),
  P('48.50', 'long', 1, '2026-12-02', { costPerShare: 0.4, mark: 2.0 }), P('48.00', undefined, 1, '2026-12-02', { premiumPerShare: 0.2, mark: 1.6 }),
  C('52.00', 'long', 1, '2026-12-02'), C('51.00', undefined, 1, '2026-12-02'),
])
assert.equal(g.spreads.length, 2)
const ps = g.spreads.find(s => s.type === 'P')
assert.equal(ps.name, '$48.5/$48 P spread · 12/4/26')
assert.equal(ps.debit, true)
assert.equal(ps.entry, 0.2)
assert.equal(ps.mark, 0.4)
assert.equal(ps.openPnl, 20)
const cs = g.spreads.find(s => s.type === 'C')
assert.equal(cs.name, '$51/$52 C spread · 12/4/26')
assert.equal(cs.debit, false)
assert.deepEqual(g.puts.map(p => p.p.strike), [49.5, 47.5, 45])
assert.equal(g.calls.length, 0)

// Uneven sizes: 2 bought against 1 sold leaves one single, P&L cut pro rata.
const u = groupLegs([P('50', 'long', 2, 'a', { openPnl: 100 }), P('48', undefined, 1, 'a', { openPnl: -30 })])
assert.equal(u.spreads[0].contracts, 1)
assert.equal(u.spreads[0].openPnl, 20)
assert.equal(u.puts[0].contracts, 1)
assert.equal(u.puts[0].openPnl, 50)

// A different expiry stays separate.
const w = groupLegs([P('50', 'long', 1, 'a'), { ...P('48', undefined, 1, 'a'), symbol: 'CRCL 12/11/2026 Put $48' }])
assert.equal(w.spreads.length, 0)
assert.equal(w.puts.length, 2)
// The tie-break: same-day opening wins even when listed second.
const t = groupLegs([P('47.50', 'long', 1, 'x'), P('48.50', 'long', 1, 'y'), P('48.00', undefined, 1, 'y')])
assert.equal(t.spreads[0].name, '$48.5/$48 P spread · 12/4/26')
console.log('groupLegs: ok')
