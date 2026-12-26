import React, { useMemo, useState } from 'react'
import { buildWashPlan } from '../utils/washPlanner'

// Year-end wash-sale planner: per ticker, how much of this year's stock loss
// really lands this year, how much is already parked in shares still held, and
// what to do on each name — keep trading it to push the loss into next year,
// or stay out of it for 30 days so the loss counts now.
//
// The plan (take / carry per ticker) lives in localStorage; nothing here
// changes the Tax tab's other figures.

const LS_INTENT = 'pnl_wash_intent_v1'
const fmt = (n) => {
  if (n == null || !Number.isFinite(n)) return '—'
  const s = Math.abs(n).toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 0 })
  return n < 0 ? `-${s}` : s
}
const day = (d) => (d ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: d.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined }) : '—')
const sh = (q) => `${Number(q).toLocaleString('en-US', { maximumFractionDigits: 2 })} sh`

export default function WashSalePlanner({ trades, year, optionByTicker = {}, rawStockTotal, styles }) {
  const { box, sectionTitle, text, textMid, border, headerBg, isDark, gain } = styles
  const [intent, setIntent] = useState(() => {
    try { return JSON.parse(localStorage.getItem(LS_INTENT) || '{}') } catch { return {} }
  })
  const setFor = (sym, v) => {
    const next = { ...intent }
    if (next[sym] === v) delete next[sym]
    else next[sym] = v
    setIntent(next)
    localStorage.setItem(LS_INTENT, JSON.stringify(next))
  }
  const [open, setOpen] = useState(null)
  const [showAll, setShowAll] = useState(false)

  const plan = useMemo(() => buildWashPlan(trades, year, new Date()), [trades, year])
  const { rows, totals } = plan
  const thisYear = new Date().getFullYear()
  const live = year === thisYear // windows and deadlines only mean something for the current year

  // With the plan applied: carry-names' open windows washed (bought back in
  // time); take-names' parked losses released (held shares sold by Dec 31 and
  // not rebought for 30 days).
  const carryMove = rows.filter((r) => intent[r.symbol] === 'carry').reduce((a, r) => a + r.deferrable, 0)
  const takeRelease = rows.filter((r) => intent[r.symbol] === 'take').reduce((a, r) => a + r.deferred, 0)
  const planned = totals.counted - carryMove - takeRelease

  const marked = rows.filter((r) => intent[r.symbol])
  const visible = showAll ? rows : rows.filter((r) => intent[r.symbol] || r.counted < -50 || r.deferred > 50)

  const th = { padding: '7px 10px', fontSize: '11px', fontWeight: 600, color: textMid, textTransform: 'uppercase', letterSpacing: '0.04em', whiteSpace: 'nowrap', textAlign: 'right', background: headerBg, borderBottom: `2px solid ${border}` }
  const thL = { ...th, textAlign: 'left' }
  const td = { padding: '7px 10px', fontSize: '13px', color: text, textAlign: 'right', borderBottom: `1px solid ${border}`, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }
  const tdL = { ...td, textAlign: 'left' }
  const pill = (on, color) => ({
    padding: '3px 9px', borderRadius: '999px', fontSize: '11.5px', fontWeight: 600, cursor: 'pointer',
    border: `1px solid ${on ? color : border}`, background: on ? color : 'transparent', color: on ? '#fff' : textMid,
  })
  const stat = (labelText, value, sub, color) => (
    <div style={{ flex: '1 1 160px', padding: '10px 12px', border: `1px solid ${border}`, borderRadius: '10px', background: headerBg }}>
      <div style={{ fontSize: '11.5px', color: textMid }}>{labelText}</div>
      <div style={{ fontSize: '18px', fontWeight: 700, color: color || text, marginTop: '2px' }}>{value}</div>
      {sub && <div style={{ fontSize: '11px', color: textMid, marginTop: '2px' }}>{sub}</div>}
    </div>
  )

  const actionFor = (r) => {
    const want = intent[r.symbol]
    const lines = []
    if (!live) {
      if (r.deferred > 0) lines.push(`${fmt(r.deferred)} was still parked in held shares at the end of the data.`)
      return lines
    }
    if (want === 'carry') {
      if (r.deferrable < 0) lines.push(<>Buy <strong>{sh(r.sharesToDefer)}</strong> by <strong>{day(r.firstDeadline)}</strong> and hold them past Dec 31 → moves <strong>{fmt(-r.deferrable)}</strong> into {year + 1}.</>)
      if (r.deferred > 0) lines.push(<>Keep the {sh(r.heldShares)} through Dec 31 — <strong>{fmt(r.deferred)}</strong> rides into {year + 1}. If you sell them, buy back within 30 days or it falls into {year}.</>)
      if (r.deferrable >= 0 && r.deferred <= 0) lines.push(`Nothing left to move: the losing sales are more than 30 days old, so they count in ${year}.`)
    } else if (want === 'take') {
      if (r.noBuyUntil) lines.push(<>Don't buy {r.symbol} shares <em>or calls</em> before <strong>{day(r.noBuyUntil)}</strong>{r.deferrable < 0 ? <> — {fmt(r.deferrable)} counts in {year} as long as you stay out.</> : '.'}</>)
      else if (r.deferrable >= 0 && r.deferred <= 0) lines.push(`Locked in: no losing sale in the last 30 days, so ${fmt(r.counted)} counts in ${year}.`)
      if (r.deferred > 0) lines.push(<><strong>{fmt(r.deferred)}</strong> is parked in the {sh(r.heldShares)} you hold. It only counts in {year} if you sell them by Dec 31 and stay out for 30 days.</>)
    } else {
      if (r.deferrable < 0) lines.push(<>Window open: {fmt(r.deferrable)} still counts in {year}; buying {sh(r.sharesToDefer)} by {day(r.firstDeadline)} would move it to {year + 1}.</>)
      if (r.deferred > 0) lines.push(<>{fmt(r.deferred)} already parked in held shares → {year + 1} if held past Dec 31.</>)
    }
    return lines
  }

  return (
    <div style={box}>
      <h2 style={sectionTitle}>🔁 Wash-Sale Planner — {year} vs {year + 1} (stocks)</h2>
      <div style={{ fontSize: '12px', color: textMid, marginBottom: '12px', lineHeight: 1.5 }}>
        A loss on a sale is <strong style={{ color: text }}>deferred, not lost</strong>, when you buy the same stock within 30 days before or after:
        it moves into the new shares' cost and counts when <em>those</em> shares are sold. So a loss lands in {year + 1} if the
        replacement shares are still held on Dec 31 (or a January buy comes within 30 days of a late-December sale).
        Mark each ticker <strong style={{ color: '#ef4444' }}>Take in {year}</strong> or <strong style={{ color: '#3b82f6' }}>Carry to {year + 1}</strong> to see what to do.
      </div>

      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginBottom: '14px' }}>
        {stat(`Stock P&L in the table above`, fmt(rawStockTotal ?? totals.rawNet), 'wash sales ignored', gain(rawStockTotal ?? totals.rawNet))}
        {stat(`Counts in ${year} today`, fmt(totals.counted), 'with wash sales applied', gain(totals.counted))}
        {stat(`Parked in held shares → ${year + 1}`, fmt(totals.deferred), 'if still held on Dec 31', totals.deferred > 0 ? '#3b82f6' : textMid)}
        {live && stat('Still movable (window open)', fmt(totals.deferrable), 'losses from the last 30 days', totals.deferrable < 0 ? '#f59e0b' : textMid)}
        {live && marked.length > 0 && stat(`${year} with your plan`, fmt(planned), `${marked.length} ticker${marked.length !== 1 ? 's' : ''} marked`, gain(planned))}
      </div>

      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th style={thL}>Ticker</th>
              <th style={thL}>Plan</th>
              <th style={th} title="Sum of the losing sales this year before any wash-sale adjustment">{year} loss sales</th>
              <th style={th} title="Loss moved onto replacement shares by buys within 30 days">Washed</th>
              <th style={th} title="Net stock gain/loss that lands in this year as things stand">Counts {year}</th>
              <th style={th} title="Loss sitting in the basis of shares you still hold">Parked → {year + 1}</th>
              <th style={th}>Held</th>
              <th style={th} title="Option P&L on this name this year. Not wash-adjusted here.">Options {year}</th>
              <th style={thL}>What to do</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((r) => {
              const lines = actionFor(r)
              const isOpen = open === r.symbol
              return (
                <React.Fragment key={r.symbol}>
                  <tr>
                    <td style={{ ...tdL, fontWeight: 700, cursor: r.openWindow.length ? 'pointer' : 'default' }} onClick={() => setOpen(isOpen ? null : r.symbol)}>
                      {r.symbol}{r.openWindow.length > 0 && <span style={{ color: textMid, fontWeight: 400 }}> {isOpen ? '▾' : '▸'}</span>}
                    </td>
                    <td style={tdL}>
                      <span style={{ display: 'inline-flex', gap: '4px' }}>
                        <button style={pill(intent[r.symbol] === 'take', '#ef4444')} onClick={() => setFor(r.symbol, 'take')}>Take {year}</button>
                        <button style={pill(intent[r.symbol] === 'carry', '#3b82f6')} onClick={() => setFor(r.symbol, 'carry')}>Carry</button>
                      </span>
                    </td>
                    <td style={{ ...td, color: gain(r.grossLoss) }}>{fmt(r.grossLoss)}</td>
                    <td style={{ ...td, color: r.washedThisYear > 0 ? '#3b82f6' : textMid }}>{r.washedThisYear > 0 ? fmt(r.washedThisYear) : '—'}</td>
                    <td style={{ ...td, fontWeight: 700, color: gain(r.counted) }}>{fmt(r.counted)}</td>
                    <td style={{ ...td, color: r.deferred > 0 ? '#3b82f6' : textMid }}>{r.deferred > 0 ? fmt(r.deferred) : '—'}</td>
                    <td style={{ ...td, color: textMid }}>{r.heldShares > 0 ? r.heldShares.toLocaleString('en-US', { maximumFractionDigits: 2 }) : '—'}</td>
                    <td style={{ ...td, color: gain(optionByTicker[r.symbol]) }}>{optionByTicker[r.symbol] ? fmt(optionByTicker[r.symbol]) : '—'}</td>
                    <td style={{ ...tdL, whiteSpace: 'normal', minWidth: '280px', fontSize: '12.5px' }}>
                      {lines.length ? lines.map((l, i) => <div key={i} style={{ marginBottom: i < lines.length - 1 ? '3px' : 0 }}>{l}</div>) : <span style={{ color: textMid }}>—</span>}
                    </td>
                  </tr>
                  {isOpen && r.openWindow.length > 0 && (
                    <tr>
                      <td colSpan={9} style={{ ...tdL, background: headerBg, whiteSpace: 'normal', fontSize: '12px', color: textMid }}>
                        Losing sales still inside their 30-day window, not yet washed:
                        {r.openWindow.map((w, i) => (
                          <div key={i} style={{ marginTop: '3px', color: text }}>
                            Sold {sh(w.quantity)} on {day(w.sellDate)} for {fmt(w.loss)} — a buy through <strong>{day(w.deadline)}</strong> washes it
                          </div>
                        ))}
                        <div style={{ marginTop: '4px' }}>One purchase covers every sale whose window it falls in, share for share, oldest sale first.</div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
      {rows.length > visible.length && (
        <button onClick={() => setShowAll(true)} style={{ marginTop: '8px', padding: '4px 10px', fontSize: '12px', borderRadius: '6px', border: `1px solid ${border}`, background: 'transparent', color: textMid, cursor: 'pointer' }}>
          Show all {rows.length} tickers
        </button>
      )}

      <div style={{ fontSize: '11.5px', color: textMid, marginTop: '12px', lineHeight: 1.5, padding: '8px 10px', borderRadius: '8px', background: isDark ? 'rgba(245,158,11,0.08)' : '#fffbeb', border: `1px solid ${isDark ? '#3a2f1a' : '#fde68a'}` }}>
        <strong style={{ color: text }}>How this is figured:</strong> FIFO lots per broker; each losing sale is washed share for share by buys
        within 30 days, oldest first, and the loss moves into those shares' basis (chains included). A partial buyback washes only that share
        count. <strong style={{ color: text }}>Not modelled:</strong> buying <em>calls</em> on the stock can also wash a share loss under §1091
        (Robinhood's 1099 won't show it, but the rule applies); option-on-option washes (Robinhood only washes the identical contract); IRAs
        and other accounts. Selling held shares to "take" a parked loss also realises their own gain or loss. Planning estimate — confirm
        with your 1099-B and tax professional.
      </div>
    </div>
  )
}
