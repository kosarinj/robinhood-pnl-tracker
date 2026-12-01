import React, { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTheme } from '../contexts/ThemeContext'
import { MODES, ADVICE, SKIP_PUT_SPREAD } from '../../server/utils/playbook'

/** Each stock held: the mode it is in, where the week usually goes, and the hedge for that mode. */
const usd = (v, d = 2) => `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`
const md = (d) => { const [, m, x] = d.split('-'); return `${+m}/${+x}` }

export default function PlaybookView({ broker, onPickTicker }) {
  const { isDark } = useTheme()
  const [open, setOpen] = useState(false)
  const [data, setData] = useState(null)
  const [err, setErr] = useState('')
  const [tick, setTick] = useState(0)
  const [only, setOnly] = useState(null)
  const [q, setQ] = useState('')

  const text = isDark ? '#e2e8f0' : '#1e293b', mid = isDark ? '#94a3b8' : '#64748b'
  const surface = isDark ? '#0f172a' : '#ffffff', border = isDark ? '#334155' : '#e2e8f0'
  const tone = isDark ? { good: '#4ade80', bad: '#f87171', warn: '#fbbf24', flat: '#94a3b8' } : { good: '#15803d', bad: '#b91c1c', warn: '#b45309', flat: '#475569' }
  const accent = isDark ? '#818cf8' : '#4f46e5'

  useEffect(() => {
    if (!open) return
    const ctl = new AbortController()
    setData(null); setErr('')
    const p = new URLSearchParams()
    if (broker && broker !== 'all') p.set('broker', broker)
    fetch(`/api/playbook?${p}`, { credentials: 'include', signal: ctl.signal }).then(r => r.json())
      .then(j => { if (!j.success) throw new Error(j.error || 'request failed'); setData(j) })
      .catch(e => { if (e.name !== 'AbortError') setErr(e.message || 'could not load') })
    return () => ctl.abort()
  }, [open, broker, tick])
  useEffect(() => {
    if (!open) return
    const esc = (e) => { if (e.key !== 'Escape') return; if (q) { e.preventDefault(); setQ('') } else setOpen(false) }
    document.addEventListener('keydown', esc)
    return () => document.removeEventListener('keydown', esc)
  }, [open, q])

  const counts = useMemo(() => (data?.rows || []).reduce((a, r) => ({ ...a, [r.mode]: (a[r.mode] || 0) + 1 }), {}), [data])
  const rows = (data?.rows || []).filter(r => (!only || r.mode === only) && (!q.trim() || q.toUpperCase().split(/[\s,]+/).filter(Boolean).some(x => r.ticker.includes(x))))
  const chip = (m, on = true) => ({ display: 'inline-block', padding: '2px 9px', borderRadius: 999, fontSize: 12, fontWeight: 700, whiteSpace: 'nowrap',
    color: on ? (isDark ? '#0f172a' : '#fff') : tone[MODES[m].tone], background: on ? tone[MODES[m].tone] : 'transparent', border: `1px solid ${tone[MODES[m].tone]}` })

  // Floor and ceiling bar: the light band is one week in four either side, the
  // dark one the middle of where it closes.
  const Gauge = ({ r }) => {
    const g = r.gauge
    const lo = g.low[0], hi = g.high[2], x = (v) => `${Math.max(0, Math.min(100, 100 * (v - lo) / (hi - lo)))}%`
    const w = (a, b) => `${Math.max(0, 100 * (b - a) / (hi - lo))}%`
    const mark = (v, label, color, below) => (
      <div key={label} style={{ position: 'absolute', left: x(v), top: below ? 26 : -2, transform: 'translateX(-50%)', textAlign: 'center', fontSize: 11, lineHeight: 1.15, color, whiteSpace: 'nowrap' }}>
        <div style={{ fontWeight: 700 }}>{usd(v, v < 1000 ? 2 : 0)}</div><div style={{ fontSize: 10 }}>{label}</div>
      </div>)
    return (
      <div style={{ position: 'relative', height: 54, margin: '4px 24px 2px' }} role="img"
        aria-label={`Typical low ${usd(g.low[2])}, now ${usd(r.spot)}, typical high ${usd(g.high[0])}, one in four weeks passes ${usd(g.high[1])}`}>
        <div style={{ position: 'absolute', left: 0, right: 0, top: 30, height: 10, borderRadius: 5, background: isDark ? '#1e293b' : '#eef2f7' }} />
        <div style={{ position: 'absolute', left: x(g.low[1]), width: w(g.low[1], g.high[1]), top: 30, height: 10, background: isDark ? '#312e81' : '#e0e7ff' }} />
        <div style={{ position: 'absolute', left: x(g.close[0]), width: w(g.close[0], g.close[2]), top: 30, height: 10, background: isDark ? '#4f46e5' : '#a5b4fc' }} />
        <div style={{ position: 'absolute', left: x(r.spot), top: 26, width: 3, height: 18, marginLeft: -1, background: text }} />
        {mark(g.low[1], '1 in 4 under', tone.bad)}
        {mark(g.low[2], 'usual low', tone.bad)}
        {mark(g.high[0], 'usual high', tone.good)}
        {mark(g.high[1], '1 in 4 over', tone.good)}
      </div>)
  }

  const Hedge = ({ r }) => {
    const p = r.plan
    if (!p) return <div style={{ color: mid, fontSize: 12 }}>{r.planError || 'No weekly option quotes.'}</div>
    const li = { margin: '1px 0' }
    return (
      <div style={{ fontSize: 12.5, lineHeight: 1.45 }}>
        {p.put && <div style={li}><b>Put:</b> {md(p.expiry)} {p.put.strike} put, about <b>{usd(p.put.mid * 100, 0)}</b>{r.lots > 0 && ` each, ${r.lots} cover${r.lots === 1 ? 's' : ''} your shares`}
          <span style={{ color: mid }}> ({((p.put.strike / r.optSpot - 1) * 100).toFixed(1)}%)</span></div>}
        <div style={li}><b>Put spread:</b> {SKIP_PUT_SPREAD.has(r.mode) ? <span style={{ color: mid }}>skip in this mode</span>
          : p.putSpread ? <>sell {p.putSpread.short}/{p.putSpread.long}, about <b>{usd(p.putSpread.mid * 100, 0)}</b> <span style={{ color: mid }}>(risks {usd(p.putSpread.risk * 100, 0)}{p.putSpread.natural <= 0 ? ', hard to fill' : ''})</span></>
          : <span style={{ color: mid }}>none far enough below the put pays enough</span>}</div>
        <div style={li}><b>Call spread:</b> {!['falling', 'topping', 'range'].includes(r.mode) ? <span style={{ color: mid }}>not in this mode</span>
          : p.callSpread ? <>sell {p.callSpread.short}/{p.callSpread.long}, about <b>{usd(p.callSpread.mid * 100, 0)}</b> <span style={{ color: mid }}>(risks {usd(p.callSpread.risk * 100, 0)}{p.callSpread.natural <= 0 ? ', hard to fill' : ''})</span></>
          : <span style={{ color: mid }}>none above the likely high pays enough</span>}</div>
        {Math.abs(r.optSpot / r.spot - 1) > 0.01 && <div style={{ ...li, color: tone.warn }}>Priced with {r.ticker} at {usd(r.optSpot)}. Re-check at the open.</div>}
        {r.have.length > 0 && <div style={{ ...li, color: mid }}>You have for {md(p.expiry)}: {r.have.join(', ')}</div>}
      </div>)
  }

  return (
    <>
      <button onClick={() => setOpen(true)} title="Each stock's mode, where the week usually goes, and how to hedge it"
        style={{ padding: '4px 10px', borderRadius: 999, cursor: 'pointer', border: `1px solid ${border}`, background: 'transparent', color: mid, fontSize: 12, fontWeight: 500, whiteSpace: 'nowrap' }}>Playbook</button>
      {open && createPortal(
        <div onMouseDown={e => { if (e.target === e.currentTarget) setOpen(false) }}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 3000, display: 'flex', justifyContent: 'center', alignItems: 'flex-start', padding: '4vh 12px' }}>
          <div role="dialog" aria-label="Playbook" style={{ width: 'min(1160px, 100%)', maxHeight: '92vh', overflow: 'auto', background: surface, color: text, border: `1px solid ${border}`, borderRadius: 10, padding: '14px 16px', fontSize: 13, boxSizing: 'border-box' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
              <strong style={{ fontSize: 16 }}>Playbook</strong>
              {Object.keys(MODES).filter(m => counts[m]).map(m => (
                <button key={m} onClick={() => setOnly(o => o === m ? null : m)} style={{ ...chip(m, only === m), cursor: 'pointer', font: 'inherit', fontSize: 12, fontWeight: 700 }}>{MODES[m].label} {counts[m]}</button>))}
              <span style={{ flex: 1 }} />
              <input type="search" autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search ticker" aria-label="Search ticker"
                style={{ width: 130, padding: '3px 8px', fontSize: 12.5, borderRadius: 6, border: `1px solid ${border}`, background: 'transparent', color: text }} />
              <button onClick={() => setTick(t => t + 1)} style={{ padding: '3px 10px', fontSize: 12, borderRadius: 6, cursor: 'pointer', border: `1px solid ${border}`, background: 'transparent', color: mid, fontWeight: 600 }}>Refresh</button>
              <button onClick={() => setOpen(false)} aria-label="Close" style={{ background: 'none', border: 'none', color: mid, fontSize: 18, cursor: 'pointer' }}>✕</button>
            </div>
            {err && <div style={{ color: tone.bad }}>Could not load: {err}</div>}
            {!data && !err && <div style={{ color: mid }}>Reading prices and options for every stock you hold. This can take up to a minute…</div>}
            {data && rows.length === 0 && <div style={{ color: mid }}>{q.trim() ? `No stock you hold matches “${q.trim()}”${only ? ' in this mode' : ''}.` : 'No stocks to show.'}</div>}
            {rows.map(r => (
              <div key={r.ticker} style={{ borderTop: `1px solid ${border}`, padding: '10px 0', display: 'flex', flexWrap: 'wrap', gap: '6px 18px' }}>
                <div style={{ flex: '1 1 230px', minWidth: 0 }}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                    <button onClick={() => { if (onPickTicker) { setOpen(false); onPickTicker(r.ticker) } }} style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', fontSize: 15, fontWeight: 700, color: text, cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 2 }}>{r.ticker}</button>
                    <span>{usd(r.spot)}</span>
                    <span style={{ color: r.change >= 0 ? tone.good : tone.bad }}>{r.change >= 0 ? '+' : '−'}{usd(Math.abs(r.change))}</span>
                    <span style={chip(r.mode)}>{MODES[r.mode].label}{r.needsClose ? ' (if it closes here)' : ''}</span>
                  </div>
                  {r.was && r.was !== r.mode && <div style={{ fontSize: 12, color: accent, fontWeight: 700 }}>New: was “{MODES[r.was].label}”</div>}
                  <div style={{ fontSize: 12, color: mid }}>{r.why}.</div>
                  <div style={{ fontSize: 12 }}>{r.next}</div>
                  {r.stretched && <div style={{ fontSize: 12, color: tone.warn, fontWeight: 600 }}>Up 20%+ from its low: a place to sell a little.</div>}
                  {r.earnings && <div style={{ fontSize: 12, color: tone.bad, fontWeight: 700 }}>Earnings {md(r.earnings)}: the range below is too small. Cut spreads and own the put before it.</div>}
                </div>
                <div style={{ flex: '1.2 1 320px', minWidth: 0 }}>
                  {r.gauge ? <><Gauge r={r} />
                    <div style={{ fontSize: 11.5, color: mid, textAlign: 'center' }}>
                      Through {md(r.week.expiry)} ({r.week.sessions} session{r.week.sessions === 1 ? '' : 's'}). Usually ends {usd(r.gauge.close[0])} to {usd(r.gauge.close[2])}; ended higher {r.gauge.up}%.
                      {r.gauge.jump === 'up' && ` After a jump like this, the high came on the first day ${r.gauge.first}% of the time.`}
                    </div></> : <div style={{ color: mid, fontSize: 12 }}>No weekly gauge.</div>}
                </div>
                <div style={{ flex: '1.1 1 290px', minWidth: 0 }}>
                  <Hedge r={r} />
                  <details style={{ fontSize: 12, marginTop: 3 }}><summary style={{ cursor: 'pointer', color: accent }}>How to hedge in this mode</summary>
                    <ul style={{ margin: '3px 0 0', paddingLeft: 18, color: text }}>{ADVICE[r.mode].map(a => <li key={a}>{a}</li>)}</ul></details>
                </div>
              </div>
            ))}
            {data && data.failed.length > 0 && <div style={{ color: tone.warn, borderTop: `1px solid ${border}`, paddingTop: 6 }}>Not shown: {data.failed.map(f => `${f.ticker} (${f.error})`).join(', ')}.</div>}
            {data && <div style={{ fontSize: 11.5, color: mid, lineHeight: 1.5, borderTop: `1px solid ${border}`, marginTop: 4, paddingTop: 6 }}>
              The mode organises what to do; it does not predict. The signals behind it tested at chance for direction, and the advice has not been backtested as a system.
              The gauge is measured: {data.stocks} stocks, 10 years, scaled to each stock’s own daily range, days left and today’s jump. Checked on data it wasn’t built from, highs passed the “1 in 4” line about 1 time in 4.
              It knows nothing about news or earnings. Modes use completed days plus the current price, before- and after-hours included; lines count on closes. Option prices are midpoints{data.session !== 'regular' ? ' from the last session, so they will differ at the open, especially for a stock moving now' : ''}. One spread per put unless you choose otherwise.
            </div>}
          </div>
        </div>, document.body)}
    </>
  )
}
