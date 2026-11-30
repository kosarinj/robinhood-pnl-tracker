/**
 * How often similar stocks touched +10/20/30% and -10/20/30% from where they
 * stood. Matched on the 60-session change and on normal daily swing, because
 * swing drives most of it and the fall adds the rest.
 *
 * scripts/bounceHistory.mjs builds the table with `moveState` itself, so live
 * and history share one definition.
 */
const FALL_DAYS = 60
const VOL_DAYS = 126
export const MOVES = [0.3, 0.2, 0.1, -0.1, -0.2, -0.3]
export const MOVE_HORIZONS = [21, 63]
export const MIN_MOVE_CASES = 40

const FALLS = [[-1, -0.4], [-0.4, -0.25], [-0.25, -0.1], [-0.1, Infinity]]
const VOLS = [[0, 0.015], [0.015, 0.02], [0.02, 0.03], [0.03, 0.04], [0.04, Infinity]]

export function moveState(bars, i = bars.length - 1) {
  if (i < VOL_DAYS) return null
  let sum = 0
  for (let j = i - VOL_DAYS + 1; j <= i; j++) sum += Math.log(bars[j].close / bars[j - 1].close) ** 2
  return { close: bars[i].close, change: bars[i].close / bars[i - FALL_DAYS].close - 1, vol: Math.sqrt(sum / VOL_DAYS) }
}

const bucket = (list, v) => list.findIndex(([a, b]) => v >= a && v < b)
const keyOf = (s, withFall) => `${withFall ? bucket(FALLS, s.change) : '*'}|${bucket(VOLS, s.vol)}`

export function buildMoveOdds(series) {
  const acc = {}
  const add = (key, k, name, i, row) => {
    const c = ((acc[key] ??= {})[k] ??= { n: 0, cases: new Set(), names: new Set(), hit: MOVES.map(() => 0), up: 0, both: 0 })
    c.n++
    c.cases.add(`${name}|${Math.floor(i / 63)}`)
    c.names.add(name)
    row.hit.forEach((h, m) => { if (h) c.hit[m]++ })
    if (row.up) c.up++
    if (row.hit[MOVES.indexOf(0.2)] && row.hit[MOVES.indexOf(-0.2)]) c.both++
  }
  for (const { name, bars } of series) {
    // Every fifth session rather than the first day of each fall: a stock being
    // looked up today may already be days into its rebound.
    for (let i = VOL_DAYS; i < bars.length; i += 5) {
      const s = moveState(bars, i)
      for (const k of MOVE_HORIZONS) {
        if (i + k >= bars.length) continue
        let hi = 0, lo = Infinity
        for (let j = i + 1; j <= i + k; j++) { hi = Math.max(hi, bars[j].high); lo = Math.min(lo, bars[j].low) }
        const row = { hit: MOVES.map(m => (m > 0 ? hi >= s.close * (1 + m) : lo <= s.close * (1 + m))), up: bars[i + k].close > s.close }
        for (const key of [keyOf(s, true), keyOf(s, false), '*|*']) add(key, k, name, i, row)
      }
    }
  }
  return Object.fromEntries(Object.entries(acc).map(([key, byK]) => [key, Object.fromEntries(Object.entries(byK).map(([k, c]) => [k, {
    // Distinct stock-quarters: neighbouring days are nearly the same case.
    n: c.cases.size, names: c.names.size, hit: c.hit.map(h => Math.round(100 * h / c.n)),
    up: Math.round(100 * c.up / c.n), both: Math.round(100 * c.both / c.n),
  }]))]))
}

export function moveOutlook(bars, odds) {
  const s = moveState(bars)
  if (!s) return null
  const ok = (c) => MOVE_HORIZONS.every(k => c?.[k]?.n >= MIN_MOVE_CASES)
  const exact = odds[keyOf(s, true)]
  const byVol = odds[keyOf(s, false)]
  const matched = ok(exact) ? 'both' : ok(byVol) ? 'vol' : null
  if (!matched) return null
  return { ...s, matched, cell: matched === 'both' ? exact : byVol, sameSwing: byVol, any: odds['*|*'],
    rows: MOVES.map((m, i) => ({ m, price: s.close * (1 + m), i })) }
}
