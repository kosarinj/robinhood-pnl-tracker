import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { longPutSummary, putNet } from '../../server/utils/longPuts'

/** The Long Puts figure; click for sold early vs expired worthless. */
export default function LongPutsCell({ name, value, split, shortPuts = 0, spreadPuts = 0, isDark, fmt, pnlColor, total = false, period }) {
  const [anchor, setAnchor] = useState(null)
  const btn = useRef(null)
  const box = useRef(null)
  useEffect(() => {
    if (!anchor) return
    const down = (e) => { if (!btn.current?.contains(e.target) && !box.current?.contains(e.target)) setAnchor(null) }
    const close = (e) => { if (!box.current?.contains(e.target)) setAnchor(null) }
    document.addEventListener('mousedown', down)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('mousedown', down)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [anchor])

  const style = { color: pnlColor(value, isDark), fontWeight: total ? 700 : 600 }
  const s = split ? longPutSummary(split) : null
  const net = putNet({ longPuts: value || 0, shortPuts, spreadPuts, split })
  if (!s || s.count === 0) return <span style={style}>{fmt(value)}</span>

  const text = isDark ? '#e2e8f0' : '#1e293b'
  const mid = isDark ? '#94a3b8' : '#64748b'
  const border = isDark ? '#334155' : '#e2e8f0'
  const W = Math.min(430, window.innerWidth - 24)
  const td = { padding: '3px 6px', textAlign: 'right', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }
  const row = (label, b, bold) => (
    <tr key={label} style={{ borderTop: `1px solid ${border}`, fontWeight: bold ? 700 : 400 }}>
      <td style={{ ...td, textAlign: 'left' }}>{label}</td>
      <td style={td}>{b.contracts}</td>
      <td style={td}>{fmt(b.cost)}</td>
      <td style={td}>{fmt(b.proceeds)}</td>
      <td style={{ ...td, color: pnlColor(b.pnl, isDark), fontWeight: 700 }}>{fmt(b.pnl)}</td>
    </tr>
  )
  const hedge = { contracts: split.soldGain.contracts + split.soldLoss.contracts + split.expired.contracts, cost: s.cost, proceeds: s.proceeds, pnl: s.pnl }

  return (
    <>
      <button ref={btn} title="Sold early vs expired worthless"
        onClick={() => setAnchor(a => a ? null : btn.current.getBoundingClientRect())}
        style={{ ...style, background: 'none', border: 'none', padding: 0, font: 'inherit', fontWeight: style.fontWeight, cursor: 'pointer',
          textDecoration: 'underline', textDecorationStyle: 'dotted', textUnderlineOffset: 3 }}>{fmt(value)}</button>
      {anchor && createPortal(
        <div ref={box} style={{
          position: 'fixed', left: Math.max(8, Math.min(anchor.right - W, window.innerWidth - W - 8)), width: W, boxSizing: 'border-box',
          ...(anchor.bottom > window.innerHeight - 320 ? { bottom: window.innerHeight - anchor.top + 4 } : { top: anchor.bottom + 4 }),
          zIndex: 3000, background: isDark ? '#0f172a' : '#fff', color: text, border: `1px solid ${border}`, borderRadius: 10,
          padding: '10px 12px', boxShadow: '0 8px 24px rgba(0,0,0,0.2)', fontSize: 12.5, fontWeight: 400, textAlign: 'left', whiteSpace: 'normal', overflowX: 'auto',
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
            <strong>{name}: puts you bought{period ? ` (since ${period})` : ''}</strong>
            <button onClick={() => setAnchor(null)} aria-label="Close" style={{ background: 'none', border: 'none', color: mid, cursor: 'pointer', fontSize: 14, padding: 0 }}>✕</button>
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse', color: text }}>
            <thead><tr style={{ color: mid, fontSize: 10.5 }}>
              <td style={{ ...td, textAlign: 'left' }} /><td style={td}>Contracts</td><td style={td}>Paid</td><td style={td}>Got back</td><td style={td}>P&amp;L</td>
            </tr></thead>
            <tbody>
              {row('Sold for a gain', split.soldGain)}
              {row('Sold for a loss', split.soldLoss)}
              {row('Expired', split.expired)}
              {row('Hedges, total', hedge, true)}
              {[
                ['Put spreads, both legs', net.spreads, net.spreads !== 0 || split.spreadLeg.n > 0],
                ['Other sold puts', net.otherSold, Math.abs(net.otherSold) >= 0.005],
                ['Exercised or assigned', net.exercised, split.exercised.n > 0],
                ['All puts, net', net.total, true],
              ].filter(r => r[2]).map(([label, v], i, a) => (
                <tr key={label} style={{ borderTop: `${i === a.length - 1 ? 2 : 1}px solid ${border}`, fontWeight: i === a.length - 1 ? 700 : 400 }}>
                  <td style={{ ...td, textAlign: 'left' }} colSpan={4}>{label}</td>
                  <td style={{ ...td, color: pnlColor(v, isDark), fontWeight: 700 }}>{fmt(v)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {s.backPerDollar != null && (
            <div style={{ marginTop: 7 }}>
              Your hedges got back <b>${s.backPerDollar.toFixed(2)}</b> per $1 paid.
              {' '}Selling them made <b style={{ color: pnlColor(s.soldPnl, isDark) }}>{fmt(s.soldPnl)}</b>; letting them expire came to{' '}
              <b style={{ color: pnlColor(split.expired.pnl, isDark) }}>{fmt(split.expired.pnl)}</b>.
            </div>
          )}
          <div style={{ fontSize: 10.5, color: mid, marginTop: 6, lineHeight: 1.45 }}>
            Put spreads are recognised as two legs closed the same day with strikes up to $2.50 apart; wider ones appear under sold puts and hedges. Closed puts only; open ones are in Open P&amp;L. What the puts protected shows up in the shares, not here.
            {split.exercised.n > 0 && ' An exercised put’s payoff is in the shares it sold, so it is left out of the per-$1 figure.'}
          </div>
        </div>,
        document.body
      )}
    </>
  )
}
