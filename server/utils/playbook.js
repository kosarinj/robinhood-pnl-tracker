/**
 * What mode a stock is in, and how to hedge it there. Pure functions.
 *
 * The modes organise decisions; they do not predict. The swing signals behind them
 * tested at chance for direction, and the size of the next week was the same in
 * every mode too (25,157 cases: typical high 0.97-1.09 average daily ranges, up
 * 52-54%). So the mode picks the KIND of hedge, and the weekly gauge, which rests
 * on swing, days left and today's jump, picks the strikes.
 */
export const MODES = {
  falling: { label: 'Still falling', tone: 'bad', rank: 0 },
  nearBounce: { label: 'Near bounce line', tone: 'warn', rank: 0.5 },
  bounceStart: { label: 'Bounce starting', tone: 'warn', rank: 1 },
  bouncing: { label: 'Bouncing', tone: 'warn', rank: 2 },
  higherLow: { label: 'Higher low', tone: 'warn', rank: 3 },
  breakout: { label: 'Breakout', tone: 'good', rank: 4 },
  uptrend: { label: 'Uptrend', tone: 'good', rank: 5 },
  topping: { label: 'Possible top', tone: 'bad', rank: 6 },
  range: { label: 'Stuck in a range', tone: 'flat', rank: 7 },
}
const RANGE_DAYS = 15
const RANGE_ATRS = 2.5     // closes within this many daily ranges for 15 sessions...
const RANGE_PCT = 0.18     // ...and within this share of the price: a wild stock's 2.5 ranges is no range
const BREAK_FRESH = 10     // a break older than this many sessions is no longer news

export function atr14(bars) {
  let a = 0
  bars.forEach((b, i) => {
    const p = bars[i - 1]
    const tr = p ? Math.max(b.high - b.low, Math.abs(b.high - p.close), Math.abs(b.low - p.close)) : b.high - b.low
    a += (tr - a) / Math.min(i + 1, 14)
  })
  return a
}

/**
 * @param a  analyzeStructure() of completed bars
 * @param turn  pendingTurn() of the same
 * @param bars completed daily bars
 * @param spot price now; in the history, the last close
 * @param live today's unfinished bar, if any
 *
 * `needsClose` marks a mode that only the current price has reached. Lines count
 * on closes, and the chart says so; the label must not claim more.
 */
export function classify({ a, turn: leg, bars, spot, live = null }) {
  if (!a || !leg || bars.length < 60) return null
  // Today's own new extreme moves the line with it, and the day that makes an
  // extreme can't also be the day that turns from it.
  const down = leg.kind === 'bounce'
  const ext = live ? (down ? Math.min(leg.extreme, live.low) : Math.max(leg.extreme, live.high)) : leg.extreme
  const newExt = ext !== leg.extreme
  const turn = { ...leg, extreme: ext, price: leg.price + (ext - leg.extreme) }
  const st = a.state
  const n = bars.length - 1
  const atr = atr14(bars)
  const last = bars.slice(-RANGE_DAYS)
  const top = Math.max(...last.map(b => b.close), spot), bottom = Math.min(...last.map(b => b.close), spot)
  const rising = turn.kind === 'pullback'
  const lastBreak = a.breaks[a.breaks.length - 1]
  const fresh = lastBreak && lastBreak.undoneIndex == null && n - lastBreak.index <= BREAK_FRESH ? lastBreak.trend : null
  const low15 = Math.min(...last.map(b => b.low)), high60 = Math.max(...bars.slice(-60).map(b => b.high))
  const base = { atr, rangeTop: top, rangeBottom: bottom, low15, high60, breakAbove: st.breakAbove, breakBelow: st.breakBelow,
    turn: turn.price, extreme: turn.extreme, hold: st.holdPrice, confirm: st.confirmPrice,
    // Far off its low, or back near its high: the place to take some off.
    // What the breakout broke, which is also where it fails.
    level: st.breakAbove != null && spot > st.breakAbove ? st.breakAbove : fresh === 'down' ? lastBreak.level : null,
    stretched: spot / low15 - 1 >= 0.2 }
  const is = (mode, why, needsClose = false) => ({ ...base, mode, why, needsClose: needsClose && spot !== bars[n].close })
  const held = !live || (st.watching === 'bottom' ? live.low >= st.holdPrice : live.high <= st.holdPrice)
  const $ = (v) => `$${v.toFixed(2)}`

  if (st.breakAbove != null && spot > st.breakAbove) return is('breakout', `above its last lower high, ${$(st.breakAbove)}${spot === bars[n].close ? '' : ' (counts if it closes there)'}`, true)
  if (st.breakBelow != null && spot < st.breakBelow) return is('falling', `under its last higher low, ${$(st.breakBelow)}`, true)
  if (st.phase === 'forming' && st.watching === 'bottom' && held && spot > st.holdPrice) return is('higherLow', `held ${$(st.holdPrice)}; a close above ${$(st.confirmPrice)} confirms a bottom`)
  if (st.phase === 'forming' && st.watching === 'top' && held && spot < st.holdPrice) return is('topping', `lower high at ${$(st.holdPrice)}; a close below ${$(st.confirmPrice)} confirms a top`)
  if (top - bottom <= RANGE_ATRS * atr && top - bottom <= RANGE_PCT * spot) return is('range', `closed between ${$(bottom)} and ${$(top)} for ${RANGE_DAYS} sessions`)
  if (fresh === 'down' && spot > lastBreak.level) return is('breakout', `closed above ${$(lastBreak.level)}, its last lower high`)
  const confirmedUp = st.lastEvent && !st.lastEventFailed && st.lastEvent.side === 'bottom'
  if (rising) {
    if (fresh === 'up') return is('topping', `closed under ${$(lastBreak.level)}, its last higher low`)
    if (spot <= turn.price && !newExt) return is('falling', `gave back its last rise, under ${$(turn.price)}`, true)
    return confirmedUp || spot >= high60 * 0.97
      ? is('uptrend', `rising from ${$(lastLow(a) ?? low15)}${confirmedUp ? ', bottom confirmed' : ', near its 3-month high'}`)
      : is('bouncing', `up from ${$(lastLow(a) ?? low15)}, no higher low yet`)
  }
  if (spot >= turn.price && !newExt) return is('bounceStart', `past ${$(turn.price)}; a close there makes ${$(turn.extreme)} a swing low`, true)
  // Most of the way there gets its own label: worth seeing early, but not a bounce yet.
  if (turn.price > turn.extreme && (spot - turn.extreme) / (turn.price - turn.extreme) >= 0.75) {
    return is('nearBounce', newExt ? `made a new low today, ${$(turn.extreme)}, so today can't be the day a bounce counts`
      : `${$(Math.max(0, turn.price - spot))} short of ${$(turn.price)}; a bounce counts on a close there`)
  }
  return is('falling', `${$(turn.extreme)} is the low so far; a bounce starts about ${$(turn.price)}`)
}
const lastLow = (a) => { const w = a.swings.filter(x => x.kind === 'low').pop(); return w ? w.price : null }

// ── Weekly gauge ──
// Today's jump from the prior close, in average daily ranges.
const JUMPS = [['down', -Infinity, -0.75], ['flat', -0.75, 0.75], ['up', 0.75, Infinity]]
export const jumpOf = (spot, prevClose, atr) => JUMPS.find(([, lo, hi]) => { const x = (spot - prevClose) / atr; return x >= lo && x < hi })?.[0] || 'flat'

/** From each open, over 1-5 sessions including that one. */
export function gaugeSamples(bars) {
  const out = []
  let atr = 0
  for (let i = 0; i < bars.length; i++) {
    const p = bars[i - 1], b = bars[i]
    if (i > 30 && p) {
      const jump = jumpOf(b.open, p.close, atr)
      let hi = -Infinity, lo = Infinity, hiDay = 0
      for (let k = 1; k <= 5 && i + k - 1 < bars.length; k++) {
        const d = bars[i + k - 1]
        if (d.high > hi) { hi = d.high; hiDay = k }
        lo = Math.min(lo, d.low)
        out.push({ jump, k, high: (hi - b.open) / atr, low: (lo - b.open) / atr, close: (d.close - b.open) / atr, first: hiDay === 1 })
      }
    }
    const tr = p ? Math.max(b.high - b.low, Math.abs(b.high - p.close), Math.abs(b.low - p.close)) : b.high - b.low
    atr += (tr - atr) / Math.min(i + 1, 14)
  }
  return out
}

export function buildGauge(samples) {
  const by = {}
  for (const x of samples) (by[`${x.jump}|${x.k}`] ??= []).push(x)
  const q = (a, f, ps) => { const v = a.map(f).sort((x, y) => x - y); return ps.map(p => Math.round(v[Math.floor(p * (v.length - 1))] * 1000) / 1000) }
  return Object.fromEntries(Object.entries(by).map(([key, a]) => [key, { n: a.length,
    high: q(a, x => x.high, [0.5, 0.75, 0.9]), low: q(a, x => x.low, [0.1, 0.25, 0.5]), close: q(a, x => x.close, [0.25, 0.5, 0.75]),
    up: Math.round(100 * a.filter(x => x.close > 0).length / a.length), first: Math.round(100 * a.filter(x => x.first).length / a.length) }]))
}

/**
 * Sessions left this week, today included until the close, and the Friday (or
 * holiday Thursday) expiry they run to. After Friday's close it is next week.
 */
export function weekLeft(etDate, mins, expiries) {
  const list = expiries.filter(e => e > etDate || (e === etDate && mins < 16 * 60)).sort()
  if (!list.length) return null
  const dow = (d) => new Date(`${d}T12:00:00Z`).getUTCDay()
  const monday = (d) => { const t = new Date(`${d}T12:00:00Z`); return new Date(t - ((t.getUTCDay() + 6) % 7) * 864e5).toISOString().slice(0, 10) }
  const weeks = [...new Set(list.map(monday))]
  const expiry = list.filter(e => monday(e) === weeks[0]).pop()
  let n = 0
  for (let t = Date.parse(`${etDate}T12:00:00Z`); t <= Date.parse(`${expiry}T12:00:00Z`); t += 864e5) {
    const d = new Date(t).toISOString().slice(0, 10)
    if (dow(d) === 0 || dow(d) === 6 || (d === etDate && mins >= 16 * 60)) continue
    n++
  }
  return n > 0 ? { expiry, sessions: Math.min(5, n) } : null
}

export function weekGauge({ table, spot, prevClose, atr, sessions }) {
  const jump = jumpOf(spot, prevClose, atr)
  const c = table[`${jump}|${sessions}`]
  if (!c || !(atr > 0)) return null
  const p = (x) => Math.max(0.01, spot + x * atr)
  return { jump, sessions, n: c.n, up: c.up, first: c.first, high: c.high.map(p), low: c.low.map(p), close: c.close.map(p) }
}

const near = (strikes, x, ok) => strikes.filter(ok).reduce((m, k) => (m == null || Math.abs(k - x) < Math.abs(m - x) ? k : m), null)

/**
 * The hedge for a mode, as contracts that can actually be traded.
 * `quote(strike, 'P'|'C')` -> { bid, ask } | null.
 *
 * Spreads sit below the long put by at least a daily range, so a small drop is
 * never charged to both at once.
 */
export function hedgePlan({ mode, spot, atr, range, hold, level, rangeTop, rangeBottom, strikes, quote }) {
  const good = (q) => q && q.ask > 0 && q.bid > 0 && q.ask >= q.bid
  const mid = (q) => (q.bid + q.ask) / 2
  const putTarget = {
    falling: spot - 0.5 * atr,
    nearBounce: spot - 0.75 * atr,
    bounceStart: spot - 0.75 * atr,
    bouncing: spot - 0.9 * atr,
    higherLow: hold != null && hold > spot - 2.5 * atr ? hold : spot - atr,
    breakout: level != null && level < spot && level > spot - 1.5 * atr ? level : spot - atr,
    uptrend: spot - 1.25 * atr,
    topping: spot - 0.4 * atr,
    range: rangeBottom,
  }[mode]
  const puts = strikes.filter(k => good(quote(k, 'P')))
  const calls = strikes.filter(k => good(quote(k, 'C')))
  const put = near(puts, putTarget, k => k <= spot * 1.001)
  const out = { put: null, putSpread: null, callSpread: null }
  if (put != null) { const q = quote(put, 'P'); out.put = { strike: put, mid: mid(q), bid: q.bid, ask: q.ask } }

  // Narrowest listed width between $1 and $5; a credit that a mid-price order could get.
  const spread = (from, side, dir, ok) => {
    const list = (side === 'P' ? puts : calls).filter(ok)
    for (const s of list.sort((x, y) => dir * (x - y))) {
      for (const w of [1, 2, 2.5, 5]) {
        const l = Math.round((s + (side === 'P' ? -w : w)) * 100) / 100
        const a = quote(s, side), b = quote(l, side)
        if (!good(a) || !good(b)) continue
        const credit = mid(a) - mid(b)
        if (credit >= Math.max(0.08, 0.08 * w) && credit < w) return { short: s, long: l, width: w, mid: credit, natural: a.bid - b.ask, risk: w - credit }
        break
      }
    }
    return null
  }
  if (put != null) {
    const ceil = put - 0.6 * atr
    out.putSpread = spread(ceil, 'P', -1, k => k <= ceil && k >= put - 2.5 * atr)
  }
  // Only where the mode wants a call spread, and only above the week's typical
  // high: the high one week in four exceeds, or the range top when stuck in one.
  if (['falling', 'topping', 'range'].includes(mode)) {
    const floor = Math.max(mode === 'range' ? rangeTop : 0, range ? range.high[1] : spot + atr)
    out.callSpread = spread(floor, 'C', 1, k => k >= floor && k <= spot + 4 * atr)
  }
  return out
}

/** Plain instructions for each mode. Kept apart from the numbers so they can be read on their own. */
export const ADVICE = {
  falling: ['Keep weekly puts close. Sell one into a sharp drop and keep one, or roll it lower.',
    'Sell at most one or two put spreads per put, below the put.',
    'Call spreads above the likely high are fine. No plain sold calls near the price: sharp rebounds come from here.'],
  nearBounce: ['It has not bounced yet. Keep the puts near the price, and move them up only if it closes past the line.',
    'Buy back nearly worthless sold calls now, while they are cheap.',
    'Don’t sell calls this close to the line. If it makes a new low instead, treat it as still falling.'],
  bounceStart: ['Keep the puts, but a little lower. Move them up if it closes higher.',
    'Buy back nearly worthless sold calls now, while they are cheap.',
    'Don’t sell calls yet. If you want a call spread, wait for strength and sell above the likely high.'],
  bouncing: ['Move puts up behind it after each good day: that locks in part of the bounce.',
    'Close or roll up any put spread that has lost most of its value.',
    'No plain sold calls near the price. Let it run.'],
  higherLow: ['Put the puts at the higher low: if that breaks, the idea was wrong.',
    'Put spreads only below the higher low.',
    'Hold off on call spreads until it confirms or fails.'],
  breakout: ['Put at the breakout level: falling back under it is the failure.',
    'Sell nothing above the price. This is when a cap costs most.',
    'If a call spread is already being tested, take the capped loss rather than rolling it up.'],
  uptrend: ['Cheaper puts, farther away, moved up weekly.',
    'Put spreads below them can pay for most of the puts.',
    'Sell calls only after a fast run, and well above.'],
  topping: ['Tighten the puts, or sell a little stock instead.',
    'Skip new put spreads: this is where they get hit.',
    'Call spreads above the recent high fit here.'],
  range: ['Avoid buying puts week after week: they bleed while it goes nowhere.',
    'A call spread above the range and a put spread below it get paid for waiting.',
    'If you want protection, a collar costs less than puts alone. Or sell a little at the top of the range.'],
}
/** Modes whose advice says to leave this leg out. */
export const SKIP_PUT_SPREAD = new Set(['topping', 'breakout'])
