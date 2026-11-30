/**
 * What became of the puts that were bought: sold for more than they cost, sold
 * for less, expired, or exercised. Shared by the server (which books each close)
 * and the panel (which adds the rows up).
 *
 * The long leg of a put vertical is kept apart. It is half of another trade, and
 * its P&L says nothing about how well a hedge was timed. Every closed put lands
 * in exactly one bucket, so the buckets always add to the Long Puts column.
 */
export const LONG_PUT_BUCKETS = ['soldGain', 'soldLoss', 'expired', 'exercised', 'spreadLeg']

const blank = () => ({ n: 0, contracts: 0, cost: 0, proceeds: 0, pnl: 0 })
export const emptyLongPuts = () => Object.fromEntries(LONG_PUT_BUCKETS.map(b => [b, blank()]))

export function longPutBucket({ code, pnl, spreadLeg }) {
  if (spreadLeg) return 'spreadLeg'
  const c = String(code || '').toUpperCase()
  if (c === 'STC') return pnl > 0 ? 'soldGain' : 'soldLoss'
  return c === 'OEXP' ? 'expired' : 'exercised'
}

export function bookLongPut(split, { code, pnl, cost, proceeds, contracts, spreadLeg }) {
  const b = split[longPutBucket({ code, pnl, spreadLeg })]
  b.n++
  b.contracts += contracts || 0
  b.cost += cost || 0
  b.proceeds += proceeds || 0
  b.pnl += pnl
  return split
}

export function addLongPuts(a, b) {
  const out = a || emptyLongPuts()
  if (!b) return out
  return Object.fromEntries(LONG_PUT_BUCKETS.map(k => [k, Object.fromEntries(Object.keys(blank()).map(f => [f, (out[k]?.[f] || 0) + (b[k]?.[f] || 0)]))]))
}

/**
 * Everything puts cost and earned: the hedges, and the sold puts that pay for
 * them. `spreads` is both legs of every put vertical; sold puts outside a
 * vertical are what is left of the short side. Adds to Long Puts + Short Puts.
 */
export function putNet({ longPuts = 0, shortPuts = 0, spreadPuts = 0, split }) {
  const s = longPutSummary(split || emptyLongPuts())
  const longLegs = split?.spreadLeg?.pnl || 0
  return { hedges: s.pnl, exercised: split?.exercised?.pnl || 0, spreads: spreadPuts,
    otherSold: shortPuts - (spreadPuts - longLegs), total: longPuts + shortPuts }
}

/** The headline figures. Exercised puts are left out of the per-dollar rate: their payoff is in the shares. */
export function longPutSummary(split) {
  const sum = (keys, f) => keys.reduce((a, k) => a + (split[k]?.[f] || 0), 0)
  const hedges = ['soldGain', 'soldLoss', 'expired']
  const cost = sum(hedges, 'cost')
  return {
    soldPnl: sum(['soldGain', 'soldLoss'], 'pnl'), soldContracts: sum(['soldGain', 'soldLoss'], 'contracts'),
    cost, proceeds: sum(hedges, 'proceeds'), pnl: sum(hedges, 'pnl'),
    backPerDollar: cost > 0 ? sum(hedges, 'proceeds') / cost : null,
    total: sum(LONG_PUT_BUCKETS, 'pnl'), count: sum(LONG_PUT_BUCKETS, 'n'),
  }
}
