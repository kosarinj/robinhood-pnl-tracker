import assert from 'node:assert/strict'
import fs from 'node:fs'
import { MODES, ADVICE, classify, atr14, gaugeSamples, buildGauge, weekLeft, weekGauge, jumpOf, hedgePlan } from './playbook.js'
import { analyzeStructure, pendingTurn } from '../../src/utils/swingStructure.js'

const bar = (c, i) => ({ timestamp: i * 864e5, open: c, high: c + 0.5, low: c - 0.5, close: c })
const path = (...pts) => { const out = []; pts.forEach((p, k) => { if (!k) { out.push(p); return } const a = pts[k - 1], n = Math.round(Math.abs(p - a)); for (let j = 1; j <= n; j++) out.push(a + (p - a) * j / n) }); return out.map(bar) }
const mode = (bars, spot = bars[bars.length - 1].close, live = null) => { const a = analyzeStructure(bars); return classify({ a, turn: a && pendingTurn(bars, a.swings), bars, spot, live }) }

assert.deepEqual(Object.keys(ADVICE).sort(), Object.keys(MODES).sort())
const rise = [100, 120, 110, 135, 120, 150]
const crash = path(...rise, 90)
const c = mode(crash)
assert.equal(c.mode, 'falling')
// Nearly at, then past, the bounce price.
const need = c.turn - c.extreme
assert.equal(mode(crash, c.extreme + 0.5 * need).mode, 'falling')
assert.equal(mode(crash, c.extreme + 0.8 * need).mode, 'nearBounce')
assert.equal(mode(crash, c.turn - 0.01).mode, 'nearBounce') // never "starting" short of the line
assert.equal(mode(crash, c.turn + 0.1).needsClose, true)
assert.equal(mode(crash).needsClose, false)
// A new low today moves the line down with it, and can't be the turn itself.
{
  const m = mode(crash, c.turn + 0.1, { low: c.extreme - 2, high: c.turn + 1 })
  assert.equal(m.mode, 'nearBounce')
  assert.match(m.why, /new low today/)
  assert.ok(Math.abs(m.turn - (c.turn - 2)) < 1e-9 && m.extreme === c.extreme - 2)
}
assert.equal(mode(crash, c.turn + 0.1).mode, 'bounceStart')
// A bounce big enough to confirm the low, with no higher low yet.
assert.equal(mode(path(...rise, 90, 104)).mode, 'bouncing')
// Lower high in place: trading above it is a breakout, flagged as needing a close.
const lh = path(...rise, 90, 110, 92)
assert.ok(mode(lh).breakAbove > 0)
assert.equal(mode(lh, mode(lh).breakAbove + 1).mode, 'breakout')
assert.equal(mode(lh, mode(lh).breakAbove + 1).level, mode(lh).breakAbove)
assert.match(mode(lh, mode(lh).breakAbove + 1).why, /counts if it closes/)
// A new low takes out the higher low: falling, not "higher low".
const hl = path(...rise, 80, 110, 92, 100)
assert.notEqual(mode(hl, 100, { low: mode(hl).hold - 1, high: 101 }).mode, 'higherLow')
if (mode(hl).mode === 'higherLow') assert.notEqual(mode(hl, mode(hl).hold - 1).mode, 'higherLow')
assert.equal(mode(Array.from({ length: 70 }, (_, i) => bar(100 + (i % 2), i))), null) // no swings at all
const flat = [...path(...rise, 120), ...Array.from({ length: 20 }, (_, i) => bar(120 + (i % 2) * 0.5, 300 + i))]
assert.equal(mode(flat).mode, 'range')
// The same shape on a stock too wild for it to be a range.
const wild = flat.map((b, i) => (i < flat.length - 20 ? b : { ...b, close: b.close + (i % 2 ? 14 : -14), high: b.close + 20, low: b.close - 20 }))
assert.notEqual(mode(wild)?.mode, 'range')
// A breakout that has fallen back under its level is not one, and the level is below the price.
for (let k = 70; k < crash.length; k++) { const m = mode(crash.slice(0, k)); if (m?.mode === 'breakout') assert.ok(m.level < crash[k - 1].close) }
assert.equal(classify({ a: null, turn: null, bars: crash, spot: 90 }), null)
assert.equal(mode(crash, 112).stretched, true)

// Jumps.
assert.deepEqual([jumpOf(104, 100, 4), jumpOf(102, 100, 4), jumpOf(96, 100, 4)], ['up', 'flat', 'down'])

// Sessions left. Tuesday before the open counts itself; after the close it doesn't.
const ex = ['2026-12-04', '2026-12-11', '2026-12-18', '2026-12-24']
assert.deepEqual(weekLeft('2026-12-01', 500, ex), { expiry: '2026-12-04', sessions: 4 })
assert.deepEqual(weekLeft('2026-11-30', 1000, ex), { expiry: '2026-12-04', sessions: 4 })
assert.deepEqual(weekLeft('2026-12-04', 600, ex), { expiry: '2026-12-04', sessions: 1 })
assert.deepEqual(weekLeft('2026-12-04', 970, ex), { expiry: '2026-12-11', sessions: 5 })
assert.deepEqual(weekLeft('2026-12-05', 600, ex), { expiry: '2026-12-11', sessions: 5 })
assert.deepEqual(weekLeft('2026-12-21', 600, ex), { expiry: '2026-12-24', sessions: 4 }) // holiday Thursday
// Midweek listings: the week's last one.
assert.equal(weekLeft('2026-11-30', 600, ['2026-11-30', '2026-12-02', '2026-12-04']).expiry, '2026-12-04')
assert.equal(weekLeft('2026-11-30', 600, []), null)

// No hindsight: later bars never change an earlier sample.
const long = path(100, 140, 110, 150, 120, 160, 100)
const key = (x) => JSON.stringify(x)
const early = gaugeSamples(long.slice(0, 100)).filter(x => x.k === 1), full = gaugeSamples(long).filter(x => x.k === 1)
assert.deepEqual(early.map(key), full.slice(0, early.length).map(key))
const g = buildGauge(gaugeSamples(long))
assert.ok(Object.keys(g).every(k => /^(up|flat|down)\|[1-5]$/.test(k)))

const { table } = JSON.parse(fs.readFileSync(new URL('./gaugeStats.json', import.meta.url)))
for (const j of ['up', 'flat', 'down']) for (let k = 1; k <= 5; k++) {
  const r = table[`${j}|${k}`]
  assert.ok(r.high[0] < r.high[1] && r.high[1] < r.high[2] && r.low[0] < r.low[1] && r.low[1] < r.low[2])
  if (k > 1) assert.ok(r.high[0] > table[`${j}|${k - 1}`].high[0])
}
const w = weekGauge({ table, spot: 72.3, prevClose: 69.31, atr: 4, sessions: 4 })
assert.ok(w.low[0] < w.low[2] && w.low[2] < 72.3 && 72.3 < w.high[0] && w.high[0] < w.high[2])
assert.equal(weekGauge({ table, spot: 72, prevClose: 69, atr: 0, sessions: 4 }), null)

// Hedges: every leg is listed, quoted, and on the right side.
const strikes = Array.from({ length: 41 }, (_, i) => 50 + i)
const quote = (k, r) => { const d = r === 'P' ? 72 - k : k - 72; const v = Math.max(0.05, 2.2 * Math.exp(-d / 5)); return { bid: Math.round((v - 0.02) * 100) / 100, ask: Math.round((v + 0.02) * 100) / 100 } }
const range = { high: [75, 79, 83], low: [62, 66, 69], close: [68, 71, 75] }
for (const m of Object.keys(MODES)) {
  const p = hedgePlan({ mode: m, spot: 72, atr: 4, range, hold: 66, level: 70, rangeTop: 74, rangeBottom: 68, strikes, quote })
  assert.ok(p.put && p.put.strike <= 72, m)
  if (p.putSpread) assert.ok(p.putSpread.short <= p.put.strike - 2.4 + 1e-9 && p.putSpread.long < p.putSpread.short && p.putSpread.mid > 0 && p.putSpread.risk > 0, m)
  if (m === 'nearBounce') assert.equal(p.callSpread, null)
  if (p.callSpread) assert.ok(p.callSpread.short >= 79 || m === 'range', m)
  if (['breakout', 'bouncing', 'bounceStart', 'higherLow', 'uptrend'].includes(m)) assert.equal(p.callSpread, null, m)
}
assert.equal(hedgePlan({ mode: 'higherLow', spot: 72, atr: 4, range, hold: 66, strikes, quote }).put.strike, 66)
assert.equal(hedgePlan({ mode: 'breakout', spot: 72, atr: 4, range, level: 70, strikes, quote }).put.strike, 70)
// One-sided or crossed quotes never become suggestions.
assert.deepEqual(hedgePlan({ mode: 'falling', spot: 72, atr: 4, range, strikes, quote: () => ({ bid: null, ask: 1 }) }), { put: null, putSpread: null, callSpread: null })
assert.ok(atr14(crash) > 0)
console.log('playbook: all tests passed')
