/**
 * How far a bounce might realistically go: where a stock stands inside its
 * latest drop, and how past drops of that size played out from there.
 *
 * scripts/bounceHistory.mjs builds the history with `dropState` itself, so the
 * table and the live reading can't use different definitions.
 */
export const WINDOW = 63        // sessions searched for the high the drop is measured from
export const HORIZONS = [63, 252] // about 3 months and a year
export const LEVELS = [0.382, 0.5, 0.618, 1]
export const MIN_CASES = 40

const DROPS = [[0.2, 0.3], [0.3, 0.4], [0.4, 0.5], [0.5, 1]]
const BACKS = [[0, 0.1], [0.1, 0.25], [0.25, 0.382], [0.382, 0.5], [0.5, 0.75]]

/** The drop as of bars[i]: highest high in the window, lowest low since it, and how much is back. */
export function dropState(bars, i = bars.length - 1) {
  if (i < WINDOW) return null
  let h = i - WINDOW
  for (let j = h; j <= i; j++) if (bars[j].high > bars[h].high) h = j
  let l = h
  for (let j = h; j <= i; j++) if (bars[j].low < bars[l].low) l = j
  // On the bar of the high itself, its low may have come first.
  if (l === h) return null
  const high = bars[h].high, low = bars[l].low, close = bars[i].close
  if (!(high > low) || !(low > 0)) return null
  return { high, low, close, highTimestamp: bars[h].timestamp, lowTimestamp: bars[l].timestamp,
    drop: 1 - low / high, back: (close - low) / (high - low) }
}

/** Which row of the history table a state belongs to, or null when none does. */
export function cellOf(st) {
  if (!st) return null
  const d = DROPS.find(([a, b]) => st.drop >= a && st.drop < b)
  const r = BACKS.find(([a, b]) => st.back >= a && st.back < b)
  return d && r ? `${d[0]}-${d[1]}|${r[0]}-${r[1]}` : null
}

const quantile = (sorted, q) => sorted[Math.floor(q * (sorted.length - 1))]

/** Outcomes by cell. One case per stock per quarter per cell, so one crash isn't counted daily. */
export function buildHistory(series) {
  const cells = {}
  for (const { name, bars } of series) {
    const until = {}
    for (let i = WINDOW; i < bars.length; i++) {
      const st = dropState(bars, i)
      const key = cellOf(st)
      if (!key || i <= (until[key] ?? -1)) continue
      until[key] = i + WINDOW
      for (const k of HORIZONS) {
        if (i + k >= bars.length) continue
        let peak = st.close, newLow = false, regained = false
        for (let j = i + 1; j <= i + k; j++) {
          // A bar that breaks the low doesn't get credit for its high.
          if (bars[j].low < st.low) newLow = true
          if (!newLow) peak = Math.max(peak, bars[j].high)
          if (bars[j].high >= st.high) regained = true
        }
        const c = ((cells[key] ??= {})[k] ??= { rows: [], names: new Set() })
        c.names.add(name)
        // Progress over the part still to go. A row holds cases that start at
        // different points, so a fixed price level would be easier for some.
        c.rows.push({ r: (peak - st.close) / (st.high - st.close), newLow, regained, up: bars[i + k].close > st.close })
      }
    }
  }
  const out = {}
  for (const [key, byK] of Object.entries(cells)) {
    out[key] = {}
    for (const [k, { rows, names }] of Object.entries(byK)) {
      const n = rows.length
      const pct = (f) => Math.round(100 * rows.filter(f).length / n)
      const r = rows.map(x => x.r).sort((a, b) => a - b)
      out[key][k] = { n, names: names.size, prog: Array.from({ length: 101 }, (_, q) => Math.round(quantile(r, q / 100) * 1000) / 1000),
        newLow: pct(x => x.newLow), regained: pct(x => x.regained), up: pct(x => x.up) }
    }
  }
  return out
}

/** Everything the box shows, apart from the options column. */
export function bounceOutlook(bars, history) {
  const st = dropState(bars)
  if (!st) return null
  const key = cellOf(st)
  const cell = key ? history[key] : null
  const at = (r) => st.low + r * (st.high - st.low)
  const usable = (k) => (cell?.[k]?.n >= MIN_CASES ? cell[k] : null)
  const near = usable(HORIZONS[0]), far = usable(HORIZONS[1])
  const from = (p) => st.close + p * (st.high - st.close)
  const reach = (c, r) => (c ? Math.round(100 * c.prog.filter(p => p >= (r - st.back) / (1 - st.back)).length / c.prog.length) : null)
  return {
    ...st, near, far,
    cases: cell?.[HORIZONS[0]]?.n ?? 0,
    range: near ? [25, 50, 75].map(q => from(near.prog[q])) : null,
    levels: LEVELS.map(r => ({ r, price: at(r), reached: st.back >= r, near: reach(near, r), far: reach(far, r) })),
  }
}
