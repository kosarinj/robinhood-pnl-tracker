// Wash-sale engine + year-end planner for the Tax tab.
//
// taxCalculator.js only FLAGS a losing sale that has a same-ticker buy within
// 30 days; the loss still counts in full. That cannot answer the planning
// question "how much of this year's loss is really this year's?", because a
// washed loss is not lost -- it moves onto the replacement shares' basis and
// comes back when THOSE shares are sold. Whether it lands in 2026 or 2027
// depends on whether the replacement shares are still held on Dec 31.
//
// This engine does the real bookkeeping (IRC §1091, simplified):
//   - FIFO lots per broker + symbol, the same matching the Tax tab uses.
//   - A losing sale is washed share-for-share by shares bought within 30 days
//     before or after it, oldest replacement first. Partial washes are
//     pro-rata: sell 200 at a loss, buy 100 back, half the loss is deferred.
//   - Each bought share can replace only once; shares sold in the same sale
//     never replace themselves; an earlier buy only counts while its shares
//     are still held.
//   - The disallowed loss is added to the replacement lot's basis and its
//     holding period is tacked on, so a later losing sale of that lot can be
//     washed again (the chain a frequent trader builds).
//
// Not modelled: options as replacements (buying a call on the stock is an
// "option to acquire" under §1091 but brokers don't report it), option-on-
// option washes for different strikes/expiries, short sales, and cross-broker
// replacements. Planning figures only, not tax advice.

const MS_PER_DAY = 24 * 60 * 60 * 1000
const WINDOW_DAYS = 30
const EPS = 0.0000001
const toDate = (d) => (d instanceof Date ? d : new Date(d))
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100
const brokerOf = (t) => t.broker || 'robinhood'
// Calendar-day number. A 'YYYY-MM-DD' row is read as that calendar date --
// new Date('2026-12-01') is UTC midnight, which is Nov 30 in US time zones --
// and anything else by its local date, so "within 30 days" counts the days a
// trade confirmation shows.
const dayNum = (d) => {
  const m = typeof d === 'string' && /^(\d{4})-(\d{2})-(\d{2})/.exec(d)
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]) / MS_PER_DAY
  const x = toDate(d)
  return Date.UTC(x.getFullYear(), x.getMonth(), x.getDate()) / MS_PER_DAY
}
// Back to a local Date at midnight of that calendar day (for display).
const fromDayNum = (n) => {
  const d = new Date(n * MS_PER_DAY)
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
}
const yearOfDay = (n) => new Date(n * MS_PER_DAY).getUTCFullYear()

export function computeWashSales(trades = []) {
  const groups = {}
  for (const t of trades) {
    if (t.isOption) continue
    const k = `${brokerOf(t)}::${t.symbol}`
    ;(groups[k] = groups[k] || []).push(t)
  }

  const sales = []   // one record per (sale x lot) piece
  const openLots = [] // what is still held, with any deferred loss on it

  for (const list of Object.values(groups)) {
    const symbol = list[0].symbol
    const broker = brokerOf(list[0])
    const sorted = [...list].sort((a, b) => toDate(a.date) - toDate(b.date))

    // Index every purchase up front: a buy AFTER a losing sale can still
    // wash it, so the sale needs to see buys that have not happened yet.
    const buys = [] // { day, qty, price, replAvail, pending: [{qty, adj, holdShiftDays}] }
    const buyIdxOf = new Map()
    for (const t of sorted) {
      const code = String(t.transCode || t.trans_code || '').toUpperCase()
      const qty = Math.abs(t.quantity)
      if (qty <= 0 || code === 'SS' || code === 'BC' || !t.isBuy) continue
      buyIdxOf.set(t, buys.length)
      buys.push({ day: dayNum(t.date), date: fromDayNum(dayNum(t.date)), qty, price: t.price, replAvail: qty, pending: [] })
    }

    const lots = [] // { buyIdx, qty, costPS, adjPS, holdDay, origDay }
    const openByBuy = new Array(buys.length).fill(0)
    let shortQty = 0

    for (const t of sorted) {
      const qty = Math.abs(t.quantity)
      if (qty <= 0) continue
      const code = String(t.transCode || t.trans_code || '').toUpperCase()
      if (code === 'SS') { shortQty += qty; continue }
      if (code === 'BC') {
        const cover = Math.min(qty, shortQty)
        shortQty -= cover
        if (qty - cover > EPS) lots.push({ buyIdx: -1, qty: qty - cover, costPS: t.price, adjPS: 0, holdDay: dayNum(t.date), origDay: dayNum(t.date) })
        continue
      }
      if (t.isBuy) {
        const bi = buyIdxOf.get(t)
        const b = buys[bi]
        // Shares that were already earmarked as replacements for an earlier
        // losing sale arrive carrying that loss in their basis.
        let rest = b.qty
        for (const p of b.pending) {
          const q = Math.min(p.qty, rest)
          if (q <= EPS) continue
          lots.push({ buyIdx: bi, qty: q, costPS: b.price, adjPS: p.adj / p.qty, holdDay: b.day - p.holdShiftDays, origDay: b.day })
          rest -= q
        }
        if (rest > EPS) lots.push({ buyIdx: bi, qty: rest, costPS: b.price, adjPS: 0, holdDay: b.day, origDay: b.day })
        openByBuy[bi] += b.qty
        continue
      }

      // ---- Sale: consume FIFO first, so we know which shares left ----
      const sellDay = dayNum(t.date)
      const pieces = []
      let remaining = qty
      while (remaining > EPS && lots.length > 0) {
        const lot = lots[0]
        const take = Math.min(remaining, lot.qty)
        pieces.push({ lot: { ...lot }, take })
        lot.qty -= take
        remaining -= take
        if (lot.buyIdx >= 0) openByBuy[lot.buyIdx] -= take
        if (lot.qty <= EPS) lots.shift()
      }

      for (const { lot, take } of pieces) {
        const proceeds = take * t.price
        const cost = take * lot.costPS
        const adjIn = take * lot.adjPS
        const gain = proceeds - cost - adjIn
        const rec = {
          symbol, broker, sellDate: fromDayNum(sellDay), sellDay, quantity: take,
          proceeds: round2(proceeds), costBasis: round2(cost), adjIn: round2(adjIn),
          rawGain: round2(proceeds - cost), gain: round2(gain),
          disallowed: 0, replacedQty: 0, replacements: [],
          holdingDays: sellDay - lot.holdDay,
        }
        if (gain < -EPS) {
          // Replacement shares, oldest first, inside [sale-30, sale+30].
          let need = take
          for (let i = 0; i < buys.length && need > EPS; i++) {
            const b = buys[i]
            if (b.day < sellDay - WINDOW_DAYS) continue
            if (b.day > sellDay + WINDOW_DAYS) break
            if (i === lot.buyIdx) continue
            let avail = b.replAvail
            const already = b.day < sellDay || (b.day === sellDay && openByBuy[i] > 0)
            // An earlier buy only counts for the shares of it still held.
            if (already) avail = Math.min(avail, Math.max(openByBuy[i], 0))
            if (avail <= EPS) continue
            const q = Math.min(need, avail)
            const amt = -gain * (q / take)
            b.replAvail -= q
            need -= q
            const holdShiftDays = sellDay - lot.holdDay
            if (already) {
              // Move the loss onto the held lot(s) from that buy: split the lot
              // so only the replacement shares carry it.
              let left = q
              for (let j = 0; j < lots.length && left > EPS; j++) {
                const L = lots[j]
                if (L.buyIdx !== i) continue
                const part = Math.min(left, L.qty)
                if (part < L.qty - EPS) {
                  lots.splice(j + 1, 0, { ...L, qty: L.qty - part })
                  L.qty = part
                }
                L.adjPS += (amt * (part / q)) / part
                L.holdDay = Math.min(L.holdDay, L.origDay - holdShiftDays)
                left -= part
              }
            } else {
              b.pending.push({ qty: q, adj: amt, holdShiftDays })
            }
            rec.replacements.push({ date: b.date, quantity: round2(q), amount: round2(amt) })
            rec.replacedQty += q
            rec.disallowed += amt
          }
          rec.replacedQty = round2(rec.replacedQty)
          rec.disallowed = round2(rec.disallowed)
        }
        rec.allowed = round2(rec.gain + rec.disallowed)
        sales.push(rec)
      }
    }

    for (const L of lots) {
      if (L.qty <= EPS) continue
      openLots.push({
        symbol, broker, quantity: round2(L.qty), costPerShare: L.costPS,
        deferredLoss: round2(L.qty * L.adjPS),
        acquired: L.origDay != null ? fromDayNum(L.origDay) : null,
      })
    }
  }

  sales.sort((a, b) => a.sellDay - b.sellDay)
  return { sales, openLots }
}

// ---------------------------------------------------------------------------
// The planner view: per ticker, where this year's stock losses stand today.
//   counted    -- allowed gain/loss that lands in `year` as things stand
//   deferred   -- loss parked in shares still held; lands next year if they
//                 are still held on Dec 31 (or are sold and bought back)
//   openWindow -- losing sales from the last 30 days that nothing has washed
//                 yet: buying shares before `deadline` defers them
//   noBuyUntil -- the first day a purchase no longer washes any of this year's
//                 losses (what to wait for on a name whose loss you want now)
// ---------------------------------------------------------------------------
export function buildWashPlan(trades = [], year, asOf = new Date()) {
  const { sales, openLots } = computeWashSales(trades)
  const today = dayNum(asOf)
  const yearEnd = Date.UTC(year, 11, 31) / MS_PER_DAY
  const rows = new Map()
  const row = (symbol) => {
    if (!rows.has(symbol)) {
      rows.set(symbol, {
        symbol, rawNet: 0, grossLoss: 0, washedThisYear: 0, releasedThisYear: 0,
        counted: 0, deferred: 0, heldShares: 0, openWindow: [], lastLossDay: null,
      })
    }
    return rows.get(symbol)
  }

  for (const s of sales) {
    if (yearOfDay(s.sellDay) !== year) continue
    const r = row(s.symbol)
    r.rawNet += s.rawGain
    if (s.rawGain < 0) r.grossLoss += s.rawGain
    r.washedThisYear += s.disallowed
    r.releasedThisYear += s.adjIn
    r.counted += s.allowed
    if (s.gain < 0) r.lastLossDay = Math.max(r.lastLossDay ?? -Infinity, s.sellDay)
    // Loss still counting this year, from a sale whose window is still open.
    const unwashedQty = s.quantity - s.replacedQty
    if (s.gain < -0.005 && unwashedQty > 0.0001 && s.sellDay + WINDOW_DAYS >= today) {
      r.openWindow.push({
        sellDate: s.sellDate, sellDay: s.sellDay, quantity: round2(unwashedQty),
        loss: round2(s.allowed), deadline: fromDayNum(s.sellDay + WINDOW_DAYS),
      })
    }
  }
  for (const L of openLots) {
    const r = rows.get(L.symbol) || (L.deferredLoss > 0 ? row(L.symbol) : null)
    if (!r) continue
    r.heldShares += L.quantity
    r.deferred += L.deferredLoss
  }

  const out = [...rows.values()].map((r) => {
    // Merge window pieces by sale date (one sale splits across several lots).
    const byDay = new Map()
    for (const w of r.openWindow) {
      const k = w.sellDay
      const m = byDay.get(k)
      if (m) { m.quantity = round2(m.quantity + w.quantity); m.loss = round2(m.loss + w.loss) }
      else byDay.set(k, { ...w })
    }
    const openWindow = [...byDay.values()].sort((a, b) => a.sellDate - b.sellDate)
    const deferrable = round2(openWindow.reduce((a, w) => a + w.loss, 0))
    return {
      ...r,
      rawNet: round2(r.rawNet), grossLoss: round2(r.grossLoss),
      washedThisYear: round2(r.washedThisYear), releasedThisYear: round2(r.releasedThisYear),
      counted: round2(r.counted), deferred: round2(r.deferred), heldShares: round2(r.heldShares),
      openWindow, deferrable,
      sharesToDefer: round2(openWindow.reduce((a, w) => a + w.quantity, 0)),
      deadline: openWindow.length ? openWindow[openWindow.length - 1].deadline : null,
      firstDeadline: openWindow.length ? openWindow[0].deadline : null,
      noBuyUntil: r.lastLossDay != null && r.lastLossDay + WINDOW_DAYS >= today
        ? fromDayNum(r.lastLossDay + WINDOW_DAYS + 1) : null,
      pastYearEnd: today > yearEnd,
    }
  })
  // Totals over EVERY name's sales this year, gains included, so the planner's
  // "counts this year" can be read against the Tax tab's stock total.
  const totals = { rawNet: 0, counted: 0, deferred: 0, deferrable: 0 }
  for (const r of out) {
    totals.rawNet += r.rawNet; totals.counted += r.counted
    totals.deferred += r.deferred; totals.deferrable += r.deferrable
  }
  for (const k of Object.keys(totals)) totals[k] = round2(totals[k])
  const rowsOut = out
    .filter((r) => r.grossLoss < 0 || r.deferred > 0 || r.releasedThisYear > 0)
    .sort((a, b) => a.counted - b.counted)
  return { rows: rowsOut, totals }
}
