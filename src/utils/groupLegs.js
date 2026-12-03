import { pairSpreads } from './pairSpreads.js'

/**
 * The contracts popup's legs bundled into spreads, single puts and single calls.
 *
 * What counts as a spread is pairSpreads' call, the same rule the Spreads panel
 * and the roll alerts use, so the popup can't call something a spread that the
 * rest of the app treats as two loose legs. This only adapts the popup's rows
 * to it and back. P&L is the legs' own Open P&L, cut pro rata when a leg is
 * only partly paired, so the lines still add up to the popup's total.
 */
const LEG_RE = /(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+(Call|Put)\s+\$?([\d.]+)/i

export function parseLeg(r) {
  const m = String(r.symbol || '').match(LEG_RE)
  if (!m) return null
  return { type: m[4][0].toUpperCase(), strike: Number(m[5]), exp: `${m[1]}/${m[2]}/${m[3].slice(-2)}` }
}

const r2 = n => Math.round(n * 100) / 100
const cut = (r, n) => ({ ...r, contracts: n, openPnl: r.openPnl != null ? r.openPnl * n / r.contracts : null })

export function groupLegs(rows) {
  const legs = rows.map((r, i) => ({ r, i, p: parseLeg(r) }))
  const key = (l) => `${l.i}`
  const positions = legs.filter(l => l.p).map(l => ({
    symbol: key(l), ticker: '', expiry: l.p.exp, optionType: l.p.type === 'P' ? 'put' : 'call',
    strike: l.p.strike, isLong: l.r.side === 'long', openContracts: l.r.contracts || 0,
    avgCostPerContract: ((l.r.side === 'long' ? l.r.costPerShare : l.r.premiumPerShare) || 0) * 100,
    markPrice: l.r.mark, opened: l.r.opened || null,
  }))
  const { spreads: paired, singles } = pairSpreads(positions)
  const byKey = Object.fromEntries(legs.map(l => [key(l), l]))

  const spreads = paired.map(sp => {
    const L = byKey[sp.longSymbol], S = byKey[sp.shortSymbol], n = sp.n
    const long = cut(L.r, n), short = cut(S.r, n)
    const { type, exp } = L.p
    const debit = type === 'P' ? L.p.strike > S.p.strike : L.p.strike < S.p.strike
    const hi = Math.max(L.p.strike, S.p.strike), lo = Math.min(L.p.strike, S.p.strike)
    return {
      kind: 'spread', type, exp, debit, contracts: n, width: r2(hi - lo),
      name: `$${type === 'P' ? hi : lo}/$${type === 'P' ? lo : hi} ${type} spread · ${exp}`,
      // Per share: what was paid net (negative = a credit taken in), and what it's worth now.
      entry: r2((L.r.costPerShare ?? 0) - (S.r.premiumPerShare ?? 0)),
      mark: L.r.mark != null && S.r.mark != null ? r2(L.r.mark - S.r.mark) : null,
      openPnl: long.openPnl != null && short.openPnl != null ? long.openPnl + short.openPnl : null,
      legs: [long, short], order: L.i,
    }
  }).sort((a, b) => a.order - b.order)

  const left = singles.map(s => {
    const l = byKey[s.symbol]
    return { kind: 'leg', ...cut(l.r, s.remaining), p: l.p }
  })
  const byStrike = (a, b) => b.p.strike - a.p.strike
  return {
    spreads,
    puts: left.filter(s => s.p.type === 'P').sort(byStrike),
    calls: left.filter(s => s.p.type === 'C').sort(byStrike),
    other: legs.filter(l => !l.p).map(l => ({ kind: 'leg', ...l.r })),
  }
}
