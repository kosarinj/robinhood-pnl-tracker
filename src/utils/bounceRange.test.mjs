import assert from 'node:assert/strict'
import fs from 'node:fs'
import { dropState, cellOf, buildHistory, bounceOutlook, WINDOW } from './bounceRange.js'

const bar = (c, i) => ({ timestamp: i * 86400000, open: c, high: c + 0.5, low: c - 0.5, close: c })
const series = (...cs) => cs.map(bar)
const flat = Array(70).fill(100)

assert.equal(dropState(series(...flat.slice(0, WINDOW))), null)
let st = dropState(series(...flat, 80, 60, 40, 46))
assert.deepEqual([st.high, st.low, st.close], [100.5, 39.5, 46])
assert.equal(cellOf(st), '0.5-1|0.1-0.25')
// A 12% dip is not a drop, and one that is mostly recovered has no row.
assert.equal(cellOf(dropState(series(...flat, 88))), null)
assert.equal(cellOf(dropState(series(...flat, 60, 95))), null)
// The high's own bar can't also be the low.
assert.equal(dropState(series(...flat, 120)), null)

// Outcome: up to 70 (half back), then a new low, then past the old high. The
// peak counts only what came before the new low; the recovery is counted apart.
const after = [70, 38, 120, ...Array(60).fill(120)]
const h = buildHistory([{ name: 'X', bars: series(...flat, 80, 60, 40, 46, ...after) }])['0.5-1|0.1-0.25'][63]
assert.equal(h.n, 1)
assert.equal(h.prog[50], Math.round((70.5 - 46) / (100.5 - 46) * 1000) / 1000)
assert.deepEqual([h.newLow, h.regained, h.up, h.roseSame, h.both], [100, 100, 100, 100, 100])
assert.deepEqual(h.deep, [0.051, 0.051, 0.051]) // 39.5 -> 37.5
// No future, no case.
assert.deepEqual(buildHistory([{ name: 'X', bars: series(...flat, 80, 60, 40, 46) }]), {})

const history = JSON.parse(fs.readFileSync(new URL('./bounceHistory.json', import.meta.url)))
const o = bounceOutlook(series(...flat, 80, 60, 40, 46), history.cells)
assert.ok(o.range[0] < o.range[1] && o.range[1] < o.range[2] && o.range[0] > o.low)
assert.deepEqual(o.levels.map(l => l.price.toFixed(2)), ['62.80', '70.00', '77.20', '100.50'])
for (const c of Object.values(history.cells)) for (const k of Object.values(c)) {
  k.prog.forEach((v, i) => assert.ok(v >= 0 && (i === 0 || v >= k.prog[i - 1])))
}
// Every quoted peak is at or above the current price, wherever in its row it sits.
for (const c of [44, 46, 49, 52, 58, 68]) {
  const x = bounceOutlook(series(...flat, 80, 60, 40, c), history.cells)
  if (!x.range) continue
  assert.ok(x.range[0] >= c, String(c))
  x.levels.filter(l => !l.reached).forEach((l, i, a) => assert.ok(i === 0 || l.near <= a[i - 1].near))
}
assert.equal((o.mirror / o.close).toFixed(6), (o.close / o.low).toFixed(6))
for (const c of Object.values(history.cells)) for (const k of Object.values(c)) {
  assert.ok(k.both <= Math.min(k.newLow, k.roseSame) && k.both >= k.newLow + k.roseSame - 101)
}
// Lower lows are lower, deepest first.
for (const l of o.lows) assert.ok(l[0] < l[1] && l[1] <= l[2] && l[2] <= o.low)
// Too few cases: nothing quoted.
const thin = { '0.5-1|0.1-0.25': { 63: { ...history.cells['0.5-1|0.1-0.25'][63], n: 39 } } }
assert.equal(bounceOutlook(series(...flat, 80, 60, 40, 46), thin).range, null)
console.log('bounceRange: all tests passed')
