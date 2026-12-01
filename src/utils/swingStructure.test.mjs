import assert from 'node:assert/strict'
import { analyzeStructure, describeStructure, splitLiveBar } from './swingStructure.js'

// Straight legs between turning points, 10 bars each, +/-0.5 of daily range.
const path = (...pts) => {
  const bars = []
  for (let k = 1; k < pts.length; k++) for (let j = 0; j < 10; j++) {
    const c = pts[k - 1] + (pts[k] - pts[k - 1]) * (j + 1) / 10
    bars.push({ timestamp: Date.UTC(2026, 0, 1, 15) + bars.length * 86400000, open: c, high: c + 0.5, low: c - 0.5, close: c })
  }
  return bars
}
const mirror = (bars) => bars.map(b => ({ ...b, high: 300 - b.low, low: 300 - b.high, close: 300 - b.close }))

const down = [130, 150, 120, 135, 100]
// Lower lows only: nothing confirmed.
let a = analyzeStructure(path(...down))
assert.equal(a.state.watching, 'bottom')
assert.equal(a.state.phase, 'trend')
assert.equal(a.events.filter(e => e.side === 'bottom').length, 0)

// Bounce, higher low, small lift: forming, with the right levels.
const forming = path(...down, 115, 106, 111)
a = analyzeStructure(forming)
assert.equal(a.state.phase, 'forming')
assert.equal(a.state.confirmPrice, 115.5)
assert.equal(a.state.holdPrice, 105.5)
assert.match(describeStructure(a.state).detail, /close above \$115\.50; cancelled below \$105\.50/)
assert.match(describeStructure(a.state, { low: 104, high: 112, close: 110 }).detail, /cancels this/)
assert.match(describeStructure(a.state, { low: 110, high: 118, close: 117 }).detail, /only counts if it closes/)

// Mirror image gives a top.
a = analyzeStructure(mirror(forming))
assert.deepEqual([a.state.watching, a.state.phase, a.state.confirmPrice], ['top', 'forming', 184.5])

// Close above the bounce confirms; a later new low marks it failed and resumes.
a = analyzeStructure(path(...down, 115, 106, 125))
assert.equal(a.state.lastEvent.side, 'bottom')
assert.equal(a.state.lastEvent.extremePrice, 99.5)
assert.equal(a.state.watching, 'top')
a = analyzeStructure(path(...down, 115, 106, 125, 80))
assert.equal(a.events.find(e => e.side === 'bottom').failed, true)
assert.equal(a.state.watching, 'bottom')

// Undercutting the higher low drops back to 'trend'.
assert.equal(analyzeStructure(path(...down, 115, 106, 111, 102)).state.phase, 'trend')

// No hindsight: truncating history never changes an event already reported.
const long = path(...down, 115, 106, 125, 112, 140, 128, 133, 110, 120, 90, 100, 95, 108)
const full = analyzeStructure(long)
const bare = (es) => es.map(({ failed, failedIndex, ...e }) => e)
for (let n = 30; n < long.length; n++) {
  const p = analyzeStructure(long.slice(0, n))
  if (p) assert.deepEqual(bare(p.events), bare(full.events.filter(e => e.index < n)))
}

// The reading never contradicts the label on the swing it rests on, and the new
// leg after a turn never reaches back before the swing that started it.
for (const bars of [long, mirror(long), path(150, 130, 160, 110, 150, 125, 140, 105, 115, 90)]) {
  const r = analyzeStructure(bars)
  for (const f of r.formed) assert.equal(f.hold.label, f.side === 'bottom' ? 'HL' : 'LH')
}
// High 160, dip to 110, lower highs 150 and 140, break of 124.5 confirms the
// top: the low now watched is from the leg after 140, not the 110 before it.
a = analyzeStructure(path(140, 120, 160, 110, 150, 125, 140, 118))
assert.equal(a.state.lastEvent.side, 'top')
assert.equal(a.state.watching, 'bottom')
assert.equal(a.state.extremePrice, 117.5)

// Trend break: a straight drop from the high has no lower high, so no top can
// confirm, but the close under the last higher low still flags it.
const rise = [110, 100, 130, 115, 150]
a = analyzeStructure(path(...rise, 146))
assert.equal(a.state.breakBelow, 114.5)
assert.equal(a.state.activeBreak, null)
assert.match(describeStructure(a.state).detail, /A close below \$114\.50 would be an uptrend break/)
assert.match(describeStructure(a.state, { low: 112, high: 120, close: 113 }).detail, /Trading below \$114\.50 now/)
const drop = path(...rise, 101)
a = analyzeStructure(drop)
assert.equal(a.events.some(e => e.side === 'top'), false)
assert.deepEqual([a.state.activeBreak.trend, a.state.activeBreak.level, a.state.activeBreak.undoPrice], ['up', 114.5, 150.5])
assert.ok(a.state.activeBreak.price < 114.5)
assert.match(describeStructure(a.state).title, /^Uptrend broken/)
assert.equal(a.state.breakBelow, null)
// Fires once, and is undone by a close through the old high.
assert.equal(a.breaks.filter(b => b.trend === 'up').length, 1)
assert.ok(analyzeStructure(path(...rise, 101, 156)).breaks.find(b => b.trend === 'up').undoneIndex != null)
assert.equal(analyzeStructure(mirror(drop)).state.activeBreak.trend, 'down')
// No hindsight.
for (let n = 30; n < long.length; n++) {
  const p = analyzeStructure(long.slice(0, n))
  const key = (bs) => bs.map(b => [b.index, b.trend, b.level, b.undoPrice])
  if (p) assert.deepEqual(key(p.breaks), key(full.breaks.filter(b => b.index < n)))
}

// A bar closing well past the turn level makes the swing; closing short of it doesn't.
const sunk = path(...rise, 101)
const t = analyzeStructure(sunk).state.turn
assert.equal(t.kind, 'bounce')
const bar = (c) => ({ ...sunk[sunk.length - 1], low: t.extreme + 0.5, high: c + 0.1, close: c, timestamp: sunk[sunk.length - 1].timestamp + 86400000 })
const count = (bs) => analyzeStructure(bs).swings.length
assert.equal(count([...sunk, bar(t.price - 1)]), count(sunk))
assert.equal(count([...sunk, bar(t.price + 3)]), count(sunk) + 1)
assert.match(describeStructure(analyzeStructure(sunk).state).detail, /No breakout or breakdown level now: .*was a higher high and .*has already been broken\. Bounce starts on a close above about/)
assert.equal(analyzeStructure(mirror(sunk)).state.turn.kind, 'pullback')
// Never shown beside a real level.
for (let k = 30; k < long.length; k++) {
  const st = analyzeStructure(long.slice(0, k))?.state
  if (st?.turn) assert.ok(st.breakBelow == null && st.breakAbove == null && st.phase !== 'forming')
  else if (st) assert.ok(st.breakBelow != null || st.breakAbove != null || st.phase === 'forming')
}

// The bounce line also shows beside a breakout line, but never while a turn is forming.
let beside = 0
for (let k = 30; k < long.length; k++) {
  const st = analyzeStructure(long.slice(0, k))?.state
  if (!st) continue
  assert.equal(st.legTurn == null, st.phase === 'forming')
  if (st.turn) assert.deepEqual(st.legTurn, st.turn)
  if (st.breakAbove != null && st.legTurn) { beside++; assert.match(describeStructure(st).detail, /(Bounce|Pullback) starts on a close/) }
}
assert.ok(beside > 0)
assert.equal(analyzeStructure([]), null)

// Today's bar is set aside until 4pm ET.
const today = [{ timestamp: Date.UTC(2026, 10, 27, 14, 30) }, { timestamp: Date.UTC(2026, 10, 30, 14, 30) }]
assert.equal(splitLiveBar(today, Date.UTC(2026, 10, 30, 18)).done.length, 1)
assert.equal(splitLiveBar(today, Date.UTC(2026, 10, 30, 21, 1)).done.length, 2)
assert.equal(splitLiveBar(today, Date.UTC(2026, 11, 1, 15)).done.length, 2)

console.log('swingStructure: all tests passed')
