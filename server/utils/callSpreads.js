/**
 * Weekly call credit spreads on names that have popped. Pure functions; the
 * route in index.js supplies quotes, positions and history.
 */
import { RISK_FREE_RATE, normCdf, impliedVolCall } from './blackScholes.js'

const r2 = (n) => Math.round(n * 100) / 100
const num = (v) => {
  const n = parseFloat(String(v ?? '').replace(/[$,]/g, ''))
  return Number.isFinite(n) ? n : null
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December']

/** Nasdaq option-chain payload -> { spot, asOf, calls: { 'YYYY-MM-DD': [{strike,bid,ask,oi}] } } */
export function parseNasdaqChain(data) {
  const calls = {}
  let expiry = null
  for (const r of data?.table?.rows || []) {
    if (r.expirygroup) {
      const m = String(r.expirygroup).match(/^(\w+) (\d{1,2}), (\d{4})$/)
      const mo = m ? MONTHS.indexOf(m[1]) : -1
      expiry = mo >= 0 ? `${m[3]}-${String(mo + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}` : null
      continue
    }
    const strike = num(r.strike)
    if (!expiry || strike == null) continue
    ;(calls[expiry] ||= []).push({
      strike, bid: num(r.c_Bid), ask: num(r.c_Ask), oi: num(r.c_Openinterest) ?? 0,
    })
  }
  const m = String(data?.lastTrade || '').match(/\$([\d,.]+).*?AS OF ([^)]+)/i)
  return { spot: m ? num(m[1]) : null, asOf: m ? m[2].trim() : null, calls }
}

const dayMs = 86400000
const utc = (d) => new Date(`${d}T12:00:00Z`)
const mondayOf = (d) => {
  const x = utc(d)
  return new Date(x.getTime() - ((x.getUTCDay() + 6) % 7) * dayMs).toISOString().slice(0, 10)
}

/**
 * The weekly for this calendar week and the next: the last listed expiry in
 * each, so a holiday Friday resolves to Thursday. Today's own expiry is left
 * out; a same-day spread is a different trade.
 */
export function weeklyExpiries(expiries, today) {
  const wk0 = mondayOf(today)
  const wk1 = new Date(utc(wk0).getTime() + 7 * dayMs).toISOString().slice(0, 10)
  const lastIn = (wk) => expiries.filter(e => e > today && mondayOf(e) === wk).sort().pop() || null
  return { thisWeek: lastIn(wk0), nextWeek: lastIn(wk1) }
}

/** Weekdays after `today` up to and including `expiry`. */
export function sessionsUntil(today, expiry) {
  let n = 0
  for (let t = utc(today).getTime() + dayMs; t <= utc(expiry).getTime(); t += dayMs) {
    const d = new Date(t).getUTCDay()
    if (d !== 0 && d !== 6) n++
  }
  return n
}

/** Risk-neutral chance of finishing above K. */
const probAbove = (S, K, T, sigma) =>
  normCdf((Math.log(S / K) + (RISK_FREE_RATE - sigma * sigma / 2) * T) / (sigma * Math.sqrt(T)))

/**
 * Out-of-the-money call credit spreads of the given widths.
 *
 * `natural` is what a marketable order gets now (sell the bid, buy the ask);
 * `mid` is the hoped-for price. Odds come from the quoted market's own implied
 * vol, so they are the market's odds and not a forecast.
 */
export function buildCallSpreads({ calls, spot, T, widths = [0.5, 1] }) {
  if (!(spot > 0) || !(T > 0)) return []
  const good = (q) => q && q.bid != null && q.ask > 0 && q.ask >= q.bid
  const at = new Map((calls || []).map(q => [r2(q.strike), q]))
  const out = []
  for (const s of calls || []) {
    if (!(s.strike > spot) || !good(s) || !(s.bid > 0)) continue
    const mid = (s.bid + s.ask) / 2
    const sigma = impliedVolCall(mid, spot, s.strike, T, RISK_FREE_RATE)
    // Pinned at a solver bound means the quote is not a price.
    if (!(sigma > 0.01 && sigma < 4.9)) continue
    for (const width of widths) {
      const l = at.get(r2(s.strike + width))
      if (!good(l)) continue
      const natural = r2(s.bid - l.ask)
      const midCredit = r2(mid - (l.bid + l.ask) / 2)
      // A credit at or past the width is a stale quote, not free money.
      if (midCredit < 0.05 || midCredit >= width || natural >= width) continue
      const breakeven = r2(s.strike + midCredit)
      out.push({
        shortStrike: s.strike, longStrike: l.strike, width,
        natural, mid: midCredit,
        // Per 1-lot, at the mid.
        maxProfit: Math.round(midCredit * 100),
        maxLoss: Math.round((width - midCredit) * 100),
        breakeven,
        otmPct: r2((s.strike / spot - 1) * 100),
        probExpireBelow: Math.round((1 - probAbove(spot, s.strike, T, sigma)) * 1000) / 10,
        probProfit: Math.round((1 - probAbove(spot, breakeven, T, sigma)) * 1000) / 10,
        iv: Math.round(sigma * 1000) / 10,
        oi: Math.min(s.oi, l.oi),
      })
    }
  }
  return out
}

/**
 * $0.50 and $1 where listed; otherwise the narrowest width up to $10, because
 * expensive names list nothing tighter and a blank row reads as a failure.
 */
export function listedWidths(calls, spot) {
  const ks = [...new Set((calls || []).filter(q => q.strike > spot).map(q => q.strike))].sort((a, b) => a - b)
  const has = (w) => { const set = new Set(ks.map(r2)); return ks.some(k => set.has(r2(k + w))) }
  const usual = [0.5, 1].filter(has)
  if (usual.length) return usual
  const gaps = ks.slice(1).map((k, i) => r2(k - ks[i]))
  const narrow = gaps.length ? Math.min(...gaps) : null
  return narrow && narrow <= 10 ? [narrow] : []
}

/**
 * Three strikes per width, nearest to these chances of expiring below the
 * short strike: closer in for more credit, further out for better odds.
 */
export function pickSpreads(spreads, targets = [65, 75, 85]) {
  const picked = new Set()
  for (const width of new Set(spreads.map(s => s.width))) {
    const pool = spreads.filter(s => s.width === width)
    for (const t of targets) {
      const best = pool.filter(s => !picked.has(s))
        .sort((a, b) => Math.abs(a.probExpireBelow - t) - Math.abs(b.probExpireBelow - t))[0]
      if (best && Math.abs(best.probExpireBelow - t) <= 10) picked.add(best)
    }
  }
  return [...picked].sort((a, b) => a.width - b.width || a.shortStrike - b.shortStrike)
}

/**
 * After a day up at least `pct`, how often was the close `sessions` later lower
 * than that day's close? Against the same figure for every day, because in a
 * falling market every day looks like a fade.
 */
export function fadeStats(closes, pct, sessions) {
  let n = 0, lower = 0, allN = 0, allLower = 0
  for (let i = 1; i + sessions < closes.length; i++) {
    const down = closes[i + sessions] < closes[i]
    allN++; if (down) allLower++
    if ((closes[i] / closes[i - 1] - 1) * 100 >= pct) { n++; if (down) lower++ }
  }
  return { n, lower, allN, allPct: allN ? Math.round(100 * allLower / allN) : null }
}

/**
 * What already sits on the call side. Short calls are netted against long calls
 * of the same expiry; what is left over is covered by shares or by nothing.
 */
export function callExposure(legs, shares) {
  const byExp = new Map()
  for (const l of legs) {
    const e = byExp.get(l.expiry) || { short: 0, long: 0 }
    if (l.isLong) e.long += l.contracts
    else e.short += l.contracts
    byExp.set(l.expiry, e)
  }
  let uncapped = 0
  let capped = 0
  for (const e of byExp.values()) {
    uncapped += Math.max(0, e.short - e.long)
    capped += Math.min(e.short, e.long)
  }
  return { uncapped, capped, freeShares: Math.max(0, Math.floor((shares || 0) - uncapped * 100)) }
}
