/**
 * Share buys the user has marked as TRADES, kept apart from the core position.
 *
 * Adding 2 MRVL on a drop and selling them next week should read as what that
 * trade made. Booked against the whole holding's average cost instead, every
 * small round trip shows as a loss of (average - buy price) x shares, which on
 * a position bought far higher makes a winning trade look like a big loser.
 *
 * Rules:
 *   - Buys the user marked become trade lots whole. A same-day round trip
 *     (bought and sold on one date) is one automatically, up to the shares
 *     sold that day; the caller decides and passes a share count.
 *   - A sale takes open trade lots first, NEWEST first; anything beyond them
 *     is a sale of core shares and goes on to the normal cost methods.
 *   - On one date buys are taken before sells, so buy-and-sell the same day is
 *     one round trip whatever order the CSV rows are in.
 *
 * rows: [{ id, date, isBuy, qty, amount }] for ONE symbol; qty split-adjusted,
 * amount = absolute dollars of the ticket.
 * Returns open lots, closed trades, and how many shares of each sale row the
 * trade lots took (takenBySale[id]), so callers can strip exactly that much
 * out of the rows the core is built from.
 */
export function matchTradeLots(rows, isTrade) {
  const ordered = rows
    .map((r, i) => ({ ...r, i }))
    .filter(r => r.qty > 0)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
      || (a.isBuy === b.isBuy ? 0 : a.isBuy ? -1 : 1) || a.i - b.i)

  const open = []     // { id, date, qty, price }
  const closed = []   // { buyId, buyDate, sellDate, qty, buyPrice, sellPrice, pnl }
  const takenBySale = {}
  const EPS = 1e-9

  for (const r of ordered) {
    const price = Math.abs(r.amount || 0) / r.qty
    if (r.isBuy) {
      // isTrade answers true (the whole buy) or a share count (part of it,
      // for a same-day round trip smaller than the buy).
      const t = isTrade(r)
      const q = t === true ? r.qty : Math.min(r.qty, Math.max(0, Number(t) || 0))
      if (q > EPS) open.push({ id: r.id, date: r.date, qty: q, price })
      continue
    }
    let left = r.qty
    while (left > EPS && open.length) {
      const lot = open[open.length - 1]
      const take = Math.min(left, lot.qty)
      closed.push({ buyId: lot.id, buyDate: lot.date, sellDate: r.date, qty: take,
        buyPrice: lot.price, sellPrice: price, pnl: (price - lot.price) * take })
      takenBySale[r.id] = (takenBySale[r.id] || 0) + take
      lot.qty -= take
      left -= take
      if (lot.qty <= EPS) open.pop()
    }
  }
  return { open, closed, takenBySale }
}
