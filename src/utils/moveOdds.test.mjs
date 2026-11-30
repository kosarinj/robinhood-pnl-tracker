import assert from 'node:assert/strict'
import fs from 'node:fs'
import { moveState, buildMoveOdds, moveOutlook, MOVES } from './moveOdds.js'

const bars = (cs) => cs.map((c, i) => ({ timestamp: i * 86400000, open: c, high: c, low: c, close: c }))
const zig = Array.from({ length: 127 }, (_, i) => (i % 2 ? 102 : 100))
assert.equal(moveState(bars(zig.slice(0, 126))), null)
const s = moveState(bars(zig))
assert.ok(Math.abs(s.vol - Math.log(1.02)) < 1e-9)
assert.equal(s.change, 0)

// +25% then -15% against the start: touches +10, +20, -10 and no more.
const path = [...zig, 125, 85, ...Array(80).fill(101)]
const c = buildMoveOdds([{ name: 'X', bars: bars(path) }])
// Only the sample at 126 (close 100) sees both moves; later samples see the rest.
const first = buildMoveOdds([{ name: 'X', bars: bars(path.slice(0, 126 + 64)) }])['*|*'][63]
assert.deepEqual(first.hit, [0, 100, 100, 100, 0, 0])
assert.deepEqual([first.up, first.n, first.both], [100, 1, 0])
assert.ok(c['*|*'][63].n >= 1)
// No future, no case.
assert.deepEqual(buildMoveOdds([{ name: 'X', bars: bars(zig) }]), {})

const odds = JSON.parse(fs.readFileSync(new URL('./moveOdds.json', import.meta.url))).cells
for (const byK of Object.values(odds)) for (const h of Object.values(byK)) {
  const [u30, u20, u10, d10, d20, d30] = h.hit
  assert.ok(u30 <= u20 && u20 <= u10 && d30 <= d20 && d20 <= d10)
  assert.ok(h.both <= Math.min(u20, d20))
}
// A longer window can only touch more.
for (const byK of Object.values(odds)) if (byK[21]?.n >= 100 && byK[63]?.n >= 100) byK[63].hit.forEach((v, i) => assert.ok(v >= byK[21].hit[i] - 3))
const o = moveOutlook(bars(zig), odds)
assert.deepEqual(o.rows.map(r => Math.round(r.price)), [130, 120, 110, 90, 80, 70])
assert.equal(o.rows.length, MOVES.length)
// Thin cell: fall back to matching on swing alone, and say so.
const thin = { ...odds }
for (const k of Object.keys(thin)) if (!k.startsWith('*')) thin[k] = { 21: { ...thin[k][21], n: 5 }, 63: { ...thin[k][63], n: 5 } }
assert.equal(moveOutlook(bars(zig), thin).matched, 'vol')
assert.equal(moveOutlook(bars(zig), {}), null)
console.log('moveOdds: all tests passed')
