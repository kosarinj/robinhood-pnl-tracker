/**
 * Add-on share trades, tracked on their own.
 *
 * The user holds a core position (say 100) and adds a few shares on a drop,
 * selling them a day or two later. The question is "what did that small trade
 * make", which neither FIFO (sells the oldest shares) nor the average cost
 * (blends the add into everything) answers.
 *
 * Rules:
 *   - A buy while nothing is held starts the CORE.
 *   - A buy while shares are already held is an ADD-ON lot at its own price.
 *   - A sale takes the NEWEST add-on lot first, then older ones, then the core.
 *   - When everything is sold the next buy starts a new core.
 *   - On one date, buys are taken before sells, so buy-and-sell (or sell-and-
 *     rebuy) the same day reads as one round trip whatever the CSV row order.
 *
 * This is a side view only. It never feeds Net + Open, realized P&L or taxes;
 * those keep their own methods, so nothing already on screen moves.
 *
 * rows: [{ date: 'YYYY-MM-DD', isBuy, qty, amount }] for ONE symbol, quantities
 * already split-adjusted, amount = absolute dollars of the ticket.
 *
 * since: buys before this date all count as core. Applied from the start of
 * history, the rule turned a core built up a few shares at a time (MRVL began
 * at 2) into dozens of "add-ons" that were really the position itself.
 */
export const ADDON_SINCE = '2026-12-01'
export function addonLots(rows, { since = ADDON_SINCE } = {}) {
  const ordered = rows
    .map((r, i) => ({ ...r, i }))
    .filter(r => r.qty > 0)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
      || (a.isBuy === b.isBuy ? 0 : a.isBuy ? -1 : 1) || a.i - b.i)

  let core = 0
  const open = []     // add-on lots still held: { date, qty, price }
  const closed = []   // matched trades: { buyDate, sellDate, qty, buyPrice, sellPrice, pnl }
  const EPS = 1e-9

  for (const r of ordered) {
    const price = Math.abs(r.amount || 0) / r.qty
    if (r.isBuy) {
      const held = core + open.reduce((s, l) => s + l.qty, 0)
      if (held > EPS && (!since || r.date >= since)) open.push({ date: r.date, qty: r.qty, price })
      else core += r.qty
      continue
    }
    let left = r.qty
    while (left > EPS && open.length) {
      const lot = open[open.length - 1]
      const take = Math.min(left, lot.qty)
      closed.push({
        buyDate: lot.date, sellDate: r.date, qty: take,
        buyPrice: lot.price, sellPrice: price, pnl: (price - lot.price) * take,
      })
      lot.qty -= take
      left -= take
      if (lot.qty <= EPS) open.pop()
    }
    // What's left comes out of the core; more than is on file means shares
    // bought before the export began, which simply empties it.
    core = Math.max(0, core - left)
  }

  const round = (n) => Math.round(n * 100) / 100
  return {
    core: round(core),
    open: open.map(l => ({ ...l, qty: round(l.qty), price: round(l.price) })),
    closed: closed.map(c => ({ ...c, qty: round(c.qty), buyPrice: round(c.buyPrice),
      sellPrice: round(c.sellPrice), pnl: round(c.pnl) })),
  }
}
