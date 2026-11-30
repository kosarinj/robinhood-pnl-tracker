/**
 * How much of a rebound the account would keep, and what it costs to keep more.
 * Pure functions: the server builds the legs, and the panel reprices them, so a
 * checkbox can change the answer without another round trip.
 *
 * leg: { key, type, expiry, strike, isLong, contracts, basis (per share, null if
 *        unknown), bid, ask, mark (null if unquoted), sigma }
 */
import { RISK_FREE_RATE, bsPrice, impliedVol } from './blackScholes.js'

const YEAR = 365.25 * 24 * 3600 * 1000
const expiryMs = (expiry) => Date.parse(`${expiry}T21:00:00Z`)
export const yearsLeft = (expiry, at) => (expiryMs(expiry) - at) / YEAR
export const MOVES = [0.1, 0.2, 0.3]

/**
 * What the still-open contracts were opened at, per share, matching closes
 * last-in first-out as the rest of Options YTD does. Null when the trade history
 * doesn't account for the open position: a wrong basis would show as a wrong gain.
 */
export function openBasis(trades, isLong, contracts) {
  const open = isLong ? 'BTO' : 'STO', close = isLong ? 'STC' : 'BTC'
  const stack = []
  const take = (n) => { while (n > 0 && stack.length) { const t = stack[stack.length - 1]; const m = Math.min(n, t.n); t.n -= m; n -= m; if (!t.n) stack.pop() } }
  // Opens before closes within a day: the export carries no times.
  const sorted = trades.map((t, i) => ({ ...t, i, code: String(t.trans_code || '').toUpperCase() }))
    .sort((a, b) => a.trans_date.localeCompare(b.trans_date) || ((a.code === open ? 0 : 1) - (b.code === open ? 0 : 1)) || a.i - b.i)
  for (const t of sorted) {
    const n = Math.abs(t.contracts || 1)
    if (t.code === open) stack.push({ n, ppc: Math.abs(t.amount) / n })
    else if (t.code === close || ['OEXP', 'OASGN', 'OEXC', 'OEXCS'].includes(t.code)) take(n)
  }
  const left = stack.reduce((a, s) => a + s.n, 0)
  return left === contracts && left > 0 ? stack.reduce((a, s) => a + s.n * s.ppc, 0) / left / 100 : null
}

/** Mark, and the vol that reproduces it. A missing bid means nobody is buying, so half the ask is the most it's worth. */
export function quoteLeg(leg, q, spot, now) {
  const ask = q?.ask > 0 ? q.ask : null
  const bid = q?.bid > 0 ? q.bid : null
  if (ask == null || (bid != null && bid > ask)) return { ...leg, bid: null, ask: null, mark: null, sigma: null }
  const intrinsic = Math.max(0, leg.type === 'put' ? leg.strike - spot : spot - leg.strike)
  const mark = Math.max(bid != null ? (bid + ask) / 2 : ask / 2, intrinsic)
  const T = yearsLeft(leg.expiry, now)
  const s = T > 0 ? impliedVol(mark, spot, leg.strike, T, RISK_FREE_RATE, leg.type) : 0
  return { ...leg, bid, ask, mark, sigma: s > 0.001 && s < 4.99 ? s : null }
}

/** Legs whose quote carries no usable vol borrow the middle of the name's others. */
export function fillSigmas(legs) {
  const have = legs.map(l => l.sigma).filter(s => s > 0).sort((a, b) => a - b)
  const mid = have.length ? have[have.length >> 1] : 0.6
  return legs.map(l => (l.mark != null && l.sigma == null ? { ...l, sigma: mid, sigmaBorrowed: true } : l))
}

/**
 * Value per share at price S and time `at`. The move is taken from the quote
 * itself, so at today's price and time it returns the mark. An expired leg is
 * settled at the target price, which assumes the move came before it expired.
 */
export function legValue(leg, spot, S, now, at) {
  const T1 = yearsLeft(leg.expiry, at)
  const floor = Math.max(0, leg.type === 'put' ? leg.strike - S : S - leg.strike)
  if (!(T1 > 0)) return floor
  const T0 = Math.max(yearsLeft(leg.expiry, now), T1)
  const v = leg.mark + bsPrice(leg.type, S, leg.strike, T1, RISK_FREE_RATE, leg.sigma)
    - bsPrice(leg.type, spot, leg.strike, T0, RISK_FREE_RATE, leg.sigma)
  return Math.max(v, floor)
}

/** Change in the whole position's value if the stock is at `S` at time `at`. `bought`: {key: contracts} short calls closed at the ask. */
export function positionChange({ spot, shares, legs, S, now, at, bought = {} }) {
  let total = (shares || 0) * (S - spot)
  for (const l of legs) {
    if (l.mark == null) continue
    const back = l.isLong ? 0 : Math.min(l.contracts, bought[l.key] || 0)
    const kept = l.contracts - back
    if (kept > 0) total += (l.isLong ? 1 : -1) * kept * 100 * (legValue(l, spot, S, now, at) - l.mark)
    total -= back * 100 * ((l.ask ?? l.mark) - l.mark)
  }
  return total
}

/**
 * Where the upside is capped. A short call caps nothing much when a long call at
 * least as long-dated sits close above it: that risk is the width, not the
 * rebound. A long far above still gives up everything in between, so it counts
 * as cover for safety (`bare`) but not as a lifted cap.
 */
export const NARROW = 0.1 // of the short strike
export function caps(legs, shares) {
  const near = uncoveredCalls(legs, (s, g) => g.strike <= s.strike * (1 + NARROW))
  const any = uncoveredCalls(legs, () => true)
  const cappedShares = Math.min(shares || 0, near.reduce((a, s) => a + s.contracts * 100, 0))
  return { capping: near, uncappedShares: Math.max(0, (shares || 0) - cappedShares), firstCap: near[0] || null,
    bare: Math.max(0, any.reduce((a, s) => a + s.contracts, 0) - Math.floor((shares || 0) / 100)) }
}

function uncoveredCalls(legs, covers) {
  const shorts = legs.filter(l => l.type === 'call' && !l.isLong).map(l => ({ ...l, left: l.contracts })).sort((a, b) => a.strike - b.strike)
  const longs = legs.filter(l => l.type === 'call' && l.isLong).map(l => ({ ...l, left: l.contracts })).sort((a, b) => a.strike - b.strike)
  for (const s of shorts) {
    // Nearest strike first, same expiry before later ones. Never an earlier
    // expiry: once that call is gone the short is bare again.
    const pool = longs.filter(g => g.left > 0 && g.expiry >= s.expiry && covers(s, g))
      .sort((a, b) => (a.expiry === s.expiry ? 0 : 1) - (b.expiry === s.expiry ? 0 : 1) || Math.abs(a.strike - s.strike) - Math.abs(b.strike - s.strike))
    for (const g of pool) { const m = Math.min(s.left, g.left); s.left -= m; g.left -= m; if (!s.left) break }
  }
  return shorts.filter(s => s.left > 0).map(s => ({ key: s.key, strike: s.strike, expiry: s.expiry, contracts: s.left }))
}

/**
 * The smallest rise, the same in every name, that adds `target` to the account.
 * Null when no rise up to 300% does: caps can make a recovery unreachable.
 */
export function moveToRecover(change, target) {
  if (!(target > 0)) return 0
  let prev = 0
  for (let m = 0.01; m <= 3.0001; m += 0.01) {
    if (change(m) >= target) {
      let lo = prev, hi = m
      for (let i = 0; i < 20; i++) { const x = (lo + hi) / 2; if (change(x) >= target) hi = x; else lo = x }
      return hi
    }
    prev = m
  }
  return null
}

/**
 * Cheap enough to consider: out of the money, at least two weeks to run, and
 * costing $0.30 a share or less, or a tenth of what it was sold for.
 */
export function cheapToClose(leg, spot, now) {
  if (leg.isLong || leg.type !== 'call' || leg.ask == null || !(leg.strike > spot)) return false
  if (yearsLeft(leg.expiry, now) * 365.25 < 14) return false
  return leg.ask <= 0.3 || (leg.basis > 0 && leg.ask <= leg.basis * 0.1)
}

export const closeCost = (leg, n = leg.contracts) => (leg.ask == null ? null : leg.ask * 100 * n)
export const closeGain = (leg, n = leg.contracts) => (leg.ask == null || leg.basis == null ? null : (leg.basis - leg.ask) * 100 * n)
