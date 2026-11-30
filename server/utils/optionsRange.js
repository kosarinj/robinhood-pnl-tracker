/**
 * What the options market is pricing: the expected move and the chance of
 * finishing above given prices, for a few expirations. Pure functions over a
 * parsed Nasdaq book (see optionCloses.js).
 */
import { RISK_FREE_RATE, bsCall, impliedVol } from './blackScholes.js'

const YEAR = 365.25 * 24 * 3600 * 1000
const yearsTo = (expiry, now) => (Date.parse(`${expiry}T21:00:00Z`) - now) / YEAR

/** Expiries nearest to about 1, 3 and 6 months out, each used once. */
export function pickExpiries(expiries, now, targets = [30, 90, 180]) {
  const days = (e) => yearsTo(e, now) * 365.25
  const out = []
  for (const t of targets) {
    const best = expiries.filter(e => !out.includes(e) && days(e) >= t * 0.5 && days(e) <= t * 1.6)
      .sort((a, b) => Math.abs(days(a) - t) - Math.abs(days(b) - t))[0]
    if (best) out.push(best)
  }
  return out.sort()
}

/**
 * Implied vol by strike from out-of-the-money quotes: calls above the price,
 * puts below. Wide quotes are dropped; their mid says little.
 */
function smile(book, expiry, spot, T) {
  const pts = []
  for (const [key, q] of book) {
    const [e, k, right] = key.split('|')
    const strike = Number(k)
    if (e !== expiry || !q || !(q.bid > 0) || !(q.ask >= q.bid)) continue
    if ((right === 'C') !== (strike >= spot)) continue
    const mid = (q.bid + q.ask) / 2
    if (q.ask - q.bid > Math.max(0.1, mid * 0.6)) continue
    const iv = impliedVol(mid, spot, strike, T, RISK_FREE_RATE, right === 'C' ? 'call' : 'put')
    if (iv > 0.02 && iv < 4.5) pts.push({ strike, iv })
  }
  return pts.sort((a, b) => a.strike - b.strike)
}

// Straight-line fit of nearby strikes, so one odd quote can't swing the answer.
function ivAt(pts, K) {
  const near = pts.slice().sort((a, b) => Math.abs(Math.log(a.strike / K)) - Math.abs(Math.log(b.strike / K))).slice(0, 7)
  const n = near.length
  const mx = near.reduce((a, p) => a + p.strike, 0) / n, my = near.reduce((a, p) => a + p.iv, 0) / n
  const den = near.reduce((a, p) => a + (p.strike - mx) ** 2, 0)
  const slope = den > 0 ? near.reduce((a, p) => a + (p.strike - mx) * (p.iv - my), 0) / den : 0
  // Never extrapolated past the quoted strikes.
  const x = Math.min(Math.max(K, near.reduce((a, p) => Math.min(a, p.strike), Infinity)), near.reduce((a, p) => Math.max(a, p.strike), 0))
  return my + slope * (x - mx)
}

/** Market-implied chance of finishing above K: the slope of call prices at K. */
function chanceAbove(pts, spot, K, T) {
  const lo = pts[0].strike, hi = pts[pts.length - 1].strike
  // Outside the quoted strikes there is no market to read.
  if (K < lo * 0.97 || K > hi * 1.03) return null
  const h = K * 0.03
  const c = (k) => bsCall(spot, k, T, RISK_FREE_RATE, Math.max(0.02, ivAt(pts, k)))
  const p = (c(K - h) - c(K + h)) / (2 * h) * Math.exp(RISK_FREE_RATE * T)
  return p >= -0.02 && p <= 1.02 ? Math.round(1000 * Math.min(1, Math.max(0, p))) / 10 : null
}

export function optionsRange(parsed, levels, now = Date.now()) {
  const { book, spot } = parsed
  if (!(spot > 0)) return []
  const expiries = [...new Set([...book.keys()].map(k => k.split('|')[0]))]
  return pickExpiries(expiries, now).map(expiry => {
    const T = yearsTo(expiry, now)
    const pts = smile(book, expiry, spot, T)
    if (pts.length < 5) return null
    // Expected (average absolute) move: an at-the-money straddle.
    const move = 2 * (bsCall(spot, spot * Math.exp(RISK_FREE_RATE * T), T, RISK_FREE_RATE, ivAt(pts, spot)))
    return { expiry, days: Math.round(T * 365.25), move: Math.round(move * 100) / 100,
      above: levels.map(K => chanceAbove(pts, spot, K, T)) }
  }).filter(Boolean)
}
