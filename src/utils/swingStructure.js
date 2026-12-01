/**
 * Swing structure: higher highs / higher lows / lower highs / lower lows, and
 * whether a bottom or a top is in.
 *
 * Everything here is causal. A swing low is only known once price has bounced
 * far enough off it, so each swing carries both the bar it happened on
 * (`index`) and the later bar it became knowable on (`confirmedAt`), and the
 * reversal logic reads only the second. Skipping that is how reversal
 * indicators end up looking perfect on past charts and useless live.
 *
 * A bottom goes through three steps (a top is the mirror image):
 *   1. 'trend'     still making lower lows
 *   2. 'forming'   a higher low has held above the lowest low
 *   3. confirmed   a CLOSE above the bounce high between those two lows; the
 *                  trend flips and the search for the opposite turn begins
 * Trading back through the higher low drops it to step 1, and a new extreme
 * restarts the whole thing.
 */

export const ATR_MULT = 2 // a swing must reverse by this many ATRs to count
const ATR_PERIOD = 14

const usable = (b) => b && b.high > 0 && b.low > 0 && b.close > 0

// Wilder ATR; the first bars average whatever exists so far.
function atrSeries(bars) {
  let atr = 0
  return bars.map((b, i) => {
    const tr = i === 0 ? b.high - b.low : Math.max(
      b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close))
    const n = Math.min(i + 1, ATR_PERIOD)
    atr += (tr - atr) / n
    return atr
  })
}

/** Alternating swing highs and lows, labelled against the previous same-side swing. */
export function findSwings(bars, mult = ATR_MULT) {
  const swings = []
  if (bars.length <= ATR_PERIOD) return swings
  const atr = atrSeries(bars)
  let dir = 0 // +1 rising leg (tracking a high), -1 falling leg, 0 not known yet
  let hi = 0
  let lo = 0
  const last = { high: null, low: null }
  const push = (kind, index, confirmedAt) => {
    const price = bars[index][kind]
    const prev = last[kind]
    const label = prev == null ? null
      : kind === 'high' ? (price > prev ? 'HH' : 'LH') : (price < prev ? 'LL' : 'HL')
    last[kind] = price
    swings.push({ kind, index, confirmedAt, price, label, timestamp: bars[index].timestamp })
  }
  for (let i = 1; i < bars.length; i++) {
    const need = atr[i] * mult
    // The bar that makes the extreme can't also confirm it: a daily bar doesn't
    // say whether its high or its low came first.
    const newHi = bars[i].high > bars[hi].high
    const newLo = bars[i].low < bars[lo].low
    if (dir >= 0 && newHi) hi = i
    if (dir <= 0 && newLo) lo = i
    if (i < ATR_PERIOD) continue // ATR not settled
    if (dir >= 0 && hi < i && bars[hi].high - bars[i].close >= need) {
      push('high', hi, i)
      dir = -1
      lo = lowestSince(bars, hi + 1, i)
    } else if (dir <= 0 && lo < i && bars[i].close - bars[lo].low >= need) {
      push('low', lo, i)
      dir = 1
      hi = highestSince(bars, lo + 1, i)
    }
  }
  return swings
}

/**
 * Where the current leg would count as having turned: the close that would make
 * its extreme the next swing. Approximate, since the bar that does it also moves
 * the ATR.
 */
export function pendingTurn(bars, swings, mult = ATR_MULT) {
  const w = swings[swings.length - 1]
  if (!w) return null
  const n = bars.length - 1
  const rising = w.kind === 'low'
  const ext = w.index < n ? (rising ? highestSince : lowestSince)(bars, w.index + 1, n) : n
  const need = atrSeries(bars)[n] * mult
  return rising
    ? { kind: 'pullback', price: bars[ext].high - need, extreme: bars[ext].high, timestamp: bars[ext].timestamp }
    : { kind: 'bounce', price: bars[ext].low + need, extreme: bars[ext].low, timestamp: bars[ext].timestamp }
}

function lowestSince(bars, from, to) {
  let k = from
  for (let j = from; j <= to; j++) if (bars[j].low <= bars[k].low) k = j
  return k
}
function highestSince(bars, from, to) {
  let k = from
  for (let j = from; j <= to; j++) if (bars[j].high >= bars[k].high) k = j
  return k
}

const etParts = (t) => Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).formatToParts(new Date(t)).map(p => [p.type, p.value]))
export const etDay = (t) => { const p = etParts(t); return `${p.year}-${p.month}-${p.day}` }

/**
 * Split off today's unfinished bar. Its "close" is only the latest price, so a
 * breakout read from it at 11am can be gone by 4pm.
 */
export function splitLiveBar(bars, now = Date.now()) {
  const lastBar = bars[bars.length - 1]
  if (!lastBar) return { done: bars, live: null }
  const p = etParts(now)
  const open = Number(p.hour) < 16
  return open && etDay(lastBar.timestamp) === etDay(now)
    ? { done: bars.slice(0, -1), live: lastBar }
    : { done: bars, live: null }
}

/** Plain-English reading of a state, for the chart. */
export function describeStructure(st, live = null) {
  const bottom = st.watching === 'bottom'
  const usd = (v) => `$${v.toFixed(2)}`
  const day = (t) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' })
  const ext = `${usd(st.extremePrice)} (${day(st.extremeTimestamp)})`
  const notes = []
  let title, tone, detail
  if (st.phase === 'forming') {
    tone = 'forming'
    title = bottom ? 'Possible bottom: higher low in place' : 'Possible top: lower high in place'
    detail = bottom
      ? `Higher low ${usd(st.holdPrice)} held above the ${ext} low. Confirms on a close above ${usd(st.confirmPrice)}; cancelled below ${usd(st.holdPrice)}.`
      : `Lower high ${usd(st.holdPrice)} stayed under the ${ext} high. Confirms on a close below ${usd(st.confirmPrice)}; cancelled above ${usd(st.holdPrice)}.`
    if (live) {
      const s = bottom ? 1 : -1
      if (s * (bottom ? live.low : live.high) < s * st.holdPrice) notes.push(`Today has traded through ${usd(st.holdPrice)}, which cancels this.`)
      else if (s * live.close > s * st.confirmPrice) notes.push(`Trading past ${usd(st.confirmPrice)} now, but it only counts if it closes there.`)
    }
  } else if (st.lastEvent && !st.lastEventFailed) {
    tone = st.lastEvent.side
    title = st.lastEvent.side === 'bottom' ? `Bottom confirmed ${day(st.lastEvent.timestamp)}, no top since` : `Top confirmed ${day(st.lastEvent.timestamp)}, no bottom since`
    detail = `Confirmed by the ${day(st.lastEvent.timestamp)} close at ${usd(st.lastEvent.price)}. Wrong if price goes ${st.lastEvent.side === 'bottom' ? 'below' : 'above'} ${usd(st.lastEvent.extremePrice)}. `
      + (bottom ? `Lowest since: ${ext}; no higher low standing.` : `Highest since: ${ext}; no lower high standing.`)
  } else {
    tone = 'trend'
    title = bottom ? 'No bottom yet' : 'No top yet'
    detail = bottom ? `Lowest low ${ext}, with no higher low standing.` : `Highest high ${ext}, with no lower high standing.`
    if (st.lastEventFailed) notes.push(`The ${st.lastEvent.side} confirmed ${day(st.lastEvent.timestamp)} failed: price went through ${usd(st.lastEvent.extremePrice)}.`)
  }
  const bk = st.activeBreak
  if (bk) {
    const up = bk.trend === 'up'
    const text = `${up ? 'Uptrend' : 'Downtrend'} broken ${day(bk.timestamp)}`
    const why = `Closed at ${usd(bk.price)}, ${up ? 'below the higher low' : 'above the lower high'} ${usd(bk.level)}. Undone by a close ${up ? 'above' : 'below'} ${usd(bk.undoPrice)}.`
    if (st.phase === 'forming') notes.push(`${text}. ${why}`)
    else {
      // Keep what the headline said: a break is a warning, not a new verdict.
      detail = `${why} ${title}. ${detail}`
      title = text
      tone = up ? 'top' : 'bottom'
    }
  }
  for (const [level, s] of [[st.breakBelow, -1], [st.breakAbove, 1]]) {
    if (level == null) continue
    const name = s < 0 ? 'Uptrend' : 'Downtrend'
    const side = s < 0 ? 'below' : 'above'
    notes.push(live && s * live.close > s * level
      ? `Trading ${side} ${usd(level)} now; a close there is ${s < 0 ? 'an' : 'a'} ${name.toLowerCase()} break.`
      : `A close ${side} ${usd(level)} would be ${bk && bk.trend === name.toLowerCase().replace('trend', '') ? 'another' : s < 0 ? 'an' : 'a'} ${name.toLowerCase()} break.`)
  }
  if (st.turn) {
    // No break line to draw. Say why, so it doesn't read as a missing one.
    const { high, low } = st.lastSwings
    const why = [
      high && `the last swing high ${usd(high.price)} ${high.label === 'LH' ? 'has already been broken' : high.label === 'HH' ? 'was a higher high' : 'has nothing to compare with'}`,
      low && `the last swing low ${usd(low.price)} ${low.label === 'HL' ? 'has already been broken' : low.label === 'LL' ? 'was a lower low' : 'has nothing to compare with'}`,
    ].filter(Boolean).join(' and ')
    const bounce = st.turn.kind === 'bounce'
    notes.push(`No breakout or breakdown level now: ${why}.`)
    notes.push(`${bounce ? 'Bounce' : 'Pullback'} starts on a close ${bounce ? 'above' : 'below'} about ${usd(st.turn.price)}, which would make ${usd(st.turn.extreme)} a swing ${bounce ? 'low' : 'high'}.`)
    const newExtreme = live && (bounce ? live.low < st.turn.extreme : live.high > st.turn.extreme)
    if (live && !newExtreme && (bounce ? live.close >= st.turn.price : live.close <= st.turn.price)) {
      notes.push('Trading past it now, but it only counts if it closes there.')
    }
  }
  if (st.legTurn && !st.turn) {
    const bounce = st.legTurn.kind === 'bounce'
    notes.push(`${bounce ? 'Bounce' : 'Pullback'} starts on a close ${bounce ? 'above' : 'below'} about ${usd(st.legTurn.price)}, which would make ${usd(st.legTurn.extreme)} a swing ${bounce ? 'low' : 'high'}.`)
  }
  if (live && (bottom ? live.low < st.extremePrice : live.high > st.extremePrice)) {
    notes.push(`Today has made a new ${bottom ? 'low' : 'high'}.`)
  }
  if (st.recent.length) notes.unshift(`Latest swings: ${st.recent.map(w => `${w.label} ${usd(w.price)} (${day(w.timestamp)})`).join(', ')}.`)
  const le = st.lastEvent
  if (live && le && !le.failed && (le.side === 'bottom' ? live.low < le.extremePrice : live.high > le.extremePrice)) {
    notes.push(`Today broke ${usd(le.extremePrice)}, so the confirmed ${le.side} has failed.`)
  }
  return { title, tone, detail: [detail.trim(), ...notes].join(' ') }
}

/**
 * Trend breaks: the early warning that needs no lower high. A close below
 * the latest swing low, when that was a higher low, breaks the uptrend; a close
 * above the latest swing high, when that was a lower high, breaks the downtrend.
 * Once a newer swing low is labelled LL, the old higher low is spent. A straight
 * drop never bounces enough to make a lower high, so a confirmed top can miss
 * the whole decline.
 *
 * Fires once per swing. Undone by a close back through the extreme the break
 * came from (`undoPrice`).
 */
export function findBreaks(bars, swings) {
  const at = new Map(swings.map(w => [w.confirmedAt, w]))
  const breaks = []
  let high = null
  let low = null
  const used = new Set()
  let open = null
  for (let i = 0; i < bars.length; i++) {
    const w = at.get(i)
    if (w) { if (w.kind === 'high') high = w; else low = w }
    if (open) {
      const undone = open.trend === 'up' ? bars[i].close > open.undoPrice : bars[i].close < open.undoPrice
      if (undone) { open.undoneIndex = i; open = null }
    }
    const up = low?.label === 'HL' && !used.has(low) && bars[i].close < low.price
    const dn = !up && high?.label === 'LH' && !used.has(high) && bars[i].close > high.price
    if (!up && !dn) continue
    const level = up ? low : high
    let undoPrice = up ? -Infinity : Infinity
    for (let j = level.index; j <= i; j++) {
      undoPrice = up ? Math.max(undoPrice, bars[j].high) : Math.min(undoPrice, bars[j].low)
    }
    used.add(level)
    open = {
      trend: up ? 'up' : 'down', index: i, timestamp: bars[i].timestamp, price: bars[i].close,
      level: level.price, levelTimestamp: level.timestamp, undoPrice, undoneIndex: null,
    }
    breaks.push(open)
  }
  return breaks
}

/**
 * @param rawBars daily OHLC bars, oldest first
 * @returns {{ swings, events, state } | null} null when there's too little
 *   history to have a structure. `events` are past turns ('bottom' / 'top'),
 *   each dated at the close that confirmed it. `state` is where things stand.
 */
export function analyzeStructure(rawBars, mult = ATR_MULT) {
  const bars = (rawBars || []).filter(usable)
  const swings = findSwings(bars, mult)
  if (swings.length < 2) return null

  // s = +1 looking for a bottom, -1 looking for a top. Working in s*price lets
  // one set of comparisons serve both.
  const first = swings[0]
  let s = first.kind === 'low' ? -1 : 1 // first swing low => leg up => look for a top
  const far = (b) => (s > 0 ? b.low : -b.high)   // the side that makes the extreme
  const kindFar = () => (s > 0 ? 'low' : 'high')

  const start = first.confirmedAt
  let ext = start
  for (let j = first.index; j <= start; j++) if (far(bars[j]) < far(bars[ext])) ext = j
  let hold = null  // the higher low (or lower high)
  let pivot = null // the bounce between ext and hold, whose break confirms
  let lastEvent = null
  const events = []
  const formed = []

  const byConfirm = new Map()
  for (const w of swings) byConfirm.set(w.confirmedAt, w)

  for (let i = start + 1; i < bars.length; i++) {
    // A confirmed turn whose extreme is taken out was wrong: the old trend never
    // ended. Without this the search stays pointed at the opposite turn, and a
    // stock can fall 50% while the chart is still looking for its top.
    if (lastEvent && !lastEvent.failed) {
      const broke = lastEvent.side === 'bottom'
        ? bars[i].low < lastEvent.extremePrice : bars[i].high > lastEvent.extremePrice
      if (broke && lastEvent.side !== (s > 0 ? 'bottom' : 'top')) {
        lastEvent.failed = true
        lastEvent.failedIndex = i
        s = -s
        ext = i
        hold = null
        pivot = null
        continue
      }
    }

    if (far(bars[i]) < far(bars[ext])) { ext = i; hold = null; pivot = null }
    else if (hold && far(bars[i]) < s * hold.price) { hold = null; pivot = null }

    const w = byConfirm.get(i)
    if (w && w.kind === kindFar() && w.index > ext && w.label === (s > 0 ? 'HL' : 'LH')) {
      const k = swings.indexOf(w)
      const between = swings[k - 1]
      // The bounce has to belong to this turn, not predate the extreme.
      if (between && between.index >= ext) {
        hold = w
        pivot = between
        formed.push({ side: s > 0 ? 'bottom' : 'top', index: i, timestamp: bars[i].timestamp, ext, hold: w, pivot })
      }
    }

    if (hold && s * bars[i].close > s * pivot.price) {
      lastEvent = {
        side: s > 0 ? 'bottom' : 'top', index: i, timestamp: bars[i].timestamp,
        price: bars[i].close,
        extremeIndex: ext, extremeTimestamp: bars[ext].timestamp,
        extremePrice: s > 0 ? bars[ext].low : bars[ext].high,
        holdPrice: hold.price, pivotPrice: pivot.price, failed: false,
      }
      events.push(lastEvent)
      const from = hold.index
      s = -s
      // The new leg starts at the higher low / lower high. The extreme can be
      // months older, with swings in between that belong to the old trend.
      ext = from
      for (let j = from; j <= i; j++) if (far(bars[j]) < far(bars[ext])) ext = j
      hold = null
      pivot = null
    }
  }

  const breaks = findBreaks(bars, swings)
  const lastBreak = breaks[breaks.length - 1]
  // A confirmed turn after the break is the later, stronger statement.
  const activeBreak = lastBreak && lastBreak.undoneIndex == null
    && !(lastEvent && !lastEvent.failed && lastEvent.index >= lastBreak.index) ? lastBreak : null
  // Unbroken levels: the closes that would break the trend next.
  const pending = (kind, label, trend) => {
    const w = swings.filter(x => x.kind === kind).pop()
    return w?.label === label && !breaks.some(b => b.trend === trend && b.levelTimestamp === w.timestamp) ? w.price : null
  }
  const breakBelow = pending('low', 'HL', 'up')
  const breakAbove = pending('high', 'LH', 'down')
  const lastOf = (kind) => swings.filter(w => w.kind === kind).pop() || null
  const n = bars.length - 1
  const extremePrice = s > 0 ? bars[ext].low : bars[ext].high
  return {
    swings,
    events,
    formed,
    breaks,
    state: {
      activeBreak,
      breakBelow,
      breakAbove,
      lastSwings: { high: lastOf('high'), low: lastOf('low') },
      // The same line whatever else is drawn, unless a turn is already forming.
      legTurn: !hold ? pendingTurn(bars, swings, mult) : null,
      // Only when there is no break line and nothing forming, i.e. no line at all.
      turn: breakBelow == null && breakAbove == null && !hold ? pendingTurn(bars, swings, mult) : null,
      watching: s > 0 ? 'bottom' : 'top',
      phase: hold ? 'forming' : 'trend',
      extremePrice,
      extremeTimestamp: bars[ext].timestamp,
      barsSinceExtreme: n - ext,
      holdPrice: hold?.price ?? null,
      holdTimestamp: hold?.timestamp ?? null,
      confirmPrice: pivot?.price ?? null,
      lastEvent,
      lastEventFailed: !!lastEvent?.failed,
      barsSinceEvent: lastEvent ? n - lastEvent.index : null,
      recent: swings.filter(w => w.label).slice(-2),
      close: bars[n].close,
    },
  }
}
