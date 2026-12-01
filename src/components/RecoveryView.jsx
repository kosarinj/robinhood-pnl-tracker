import React, { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTheme } from '../contexts/ThemeContext'
import { MOVES, positionChange, moveToRecover, caps, cheapToClose, closeCost, closeGain } from '../../server/utils/recovery'

/** If these stocks rebound, how much would be kept, and what would keeping more cost? */
const HORIZONS = [[0, 'Right away'], [30, 'In 1 month'], [60, 'In 2 months']]
const usd = (v, d = 0) => `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`
const md = (d) => { const [y, m, x] = d.split('-'); return `${+m}/${+x}/${y.slice(2)}` }

export default function RecoveryView({ broker, onPickTicker, netPlusOpen = null }) {
  const { isDark } = useTheme()
  const [open, setOpen] = useState(false)
  const [data, setData] = useState(null)
  const [err, setErr] = useState('')
  const [tick, setTick] = useState(0)
  const [days, setDays] = useState(30)
  const [picked, setPicked] = useState({}) // leg key -> bought back
  const [expanded, setExpanded] = useState({})
  const [q, setQ] = useState('')

  const text = isDark ? '#e2e8f0' : '#1e293b', mid = isDark ? '#94a3b8' : '#64748b'
  const surface = isDark ? '#0f172a' : '#ffffff', border = isDark ? '#334155' : '#e2e8f0'
  const good = isDark ? '#4ade80' : '#15803d', bad = isDark ? '#f87171' : '#b91c1c', accent = isDark ? '#818cf8' : '#4f46e5', warn = isDark ? '#fbbf24' : '#b45309'

  useEffect(() => {
    if (!open) return
    const ctl = new AbortController()
    setData(null); setErr('')
    const p = new URLSearchParams()
    if (broker && broker !== 'all') p.set('broker', broker)
    fetch(`/api/recovery?${p}`, { credentials: 'include', signal: ctl.signal }).then(r => r.json())
      .then(j => {
        if (!j.success) throw new Error(j.error || 'request failed')
        setData(j)
        // The cheap ones start ticked; any other choice is the reader's.
        setPicked(Object.fromEntries(j.rows.flatMap(r => r.legs.filter(l => cheapToClose(l, r.spot, j.now)).map(l => [l.key, true]))))
      })
      .catch(e => { if (e.name !== 'AbortError') setErr(e.message || 'could not load') })
    return () => ctl.abort()
  }, [open, broker, tick])

  useEffect(() => {
    if (!open) return
    const esc = (e) => { if (e.key !== 'Escape') return; if (q) { e.preventDefault(); setQ('') } else setOpen(false) }
    document.addEventListener('keydown', esc)
    return () => document.removeEventListener('keydown', esc)
  }, [open, q])

  const rows = useMemo(() => {
    if (!data) return []
    const at = data.now + days * 86400000
    return data.rows.map(r => {
      const bought = Object.fromEntries(r.legs.filter(l => picked[l.key]).map(l => [l.key, l.contracts]))
      const bare = r.legs.filter(l => !(picked[l.key] && !l.isLong))
      const run = (m, b) => positionChange({ spot: r.spot, shares: r.shares, legs: r.legs, S: r.spot * (1 + m), now: data.now, at, bought: b })
      const chosen = r.legs.filter(l => picked[l.key])
      return { ...r, cap: caps(r.legs, r.shares), capAfter: caps(bare, r.shares),
        shorts: r.legs.filter(l => l.type === 'call' && !l.isLong),
        now: MOVES.map(m => run(m, {})), after: MOVES.map(m => run(m, bought)), down: run(-0.1, {}),
        stock: MOVES.map(m => r.shares * r.spot * m),
        cost: chosen.reduce((a, l) => a + (closeCost(l) || 0), 0),
        gain: chosen.reduce((a, l) => a + (closeGain(l) || 0), 0), gainUnknown: chosen.some(l => closeGain(l) == null), any: chosen.length > 0 }
    }).sort((a, b) => b.shares * b.spot - a.shares * a.spot)
  }, [data, days, picked])

  // Every name rising by the same share of its price: the size of the job, not a forecast.
  const back = useMemo(() => {
    if (!data || !rows.length || !(netPlusOpen < 0)) return null
    const at = data.now + days * 86400000
    const need = (which) => moveToRecover(m => data.rows.reduce((a, r) => a + (which === 'stock' ? r.shares * r.spot * m : positionChange({
      spot: r.spot, shares: r.shares, legs: r.legs, S: r.spot * (1 + m), now: data.now, at,
      bought: which === 'after' ? Object.fromEntries(r.legs.filter(l => picked[l.key]).map(l => [l.key, l.contracts])) : {} })), 0), -netPlusOpen)
    return { now: need('now'), after: need('after'), stock: need('stock'), any: rows.some(r => r.any) }
  }, [data, rows, days, picked, netPlusOpen])
  const rise = (v) => v == null ? 'not reached even at +300%' : `+${(v * 100).toFixed(1)}%`

  // The search narrows what is listed. Totals and the break-even line stay whole.
  const shown = rows.filter(r => (!q.trim() || q.toUpperCase().split(/[\s,]+/).filter(Boolean).some(x => r.ticker.includes(x))))

  const sum = (f) => rows.reduce((a, r) => a + f(r), 0)
  const th = { padding: '4px 8px', textAlign: 'right', fontSize: 11, color: mid, fontWeight: 600, whiteSpace: 'nowrap', borderBottom: `1px solid ${border}` }
  const td = { padding: '5px 8px', textAlign: 'right', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }
  const tab = (on) => ({ padding: '3px 10px', fontSize: 12, borderRadius: 6, cursor: 'pointer', fontWeight: 600, border: `1px solid ${on ? accent : border}`, background: on ? accent : 'transparent', color: on ? '#fff' : mid })
  const cell = (now, after, stock, any) => (
    <td style={td}>
      <div style={{ fontWeight: 700, color: now >= 0 ? good : bad }}>{usd(now)}</div>
      <div style={{ fontSize: 11, color: mid }}>{stock > 0 ? `${Math.round(100 * now / stock)}% kept` : ''}</div>
      {any && Math.abs(after - now) >= 1 && <div style={{ fontSize: 11.5, color: accent }}>{usd(after)} ({after - now >= 0 ? '+' : ''}{usd(after - now)})</div>}
    </td>
  )

  return (
    <>
      <button onClick={() => setOpen(true)} title="How much of a rebound you would keep, and what it costs to keep more"
        style={{ padding: '4px 10px', borderRadius: 999, cursor: 'pointer', border: `1px solid ${border}`, background: 'transparent', color: mid, fontSize: 12, fontWeight: 500, whiteSpace: 'nowrap' }}>
        Recovery
      </button>
      {open && createPortal(
        <div onMouseDown={e => { if (e.target === e.currentTarget) setOpen(false) }}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 3000, display: 'flex', justifyContent: 'center', alignItems: 'flex-start', padding: '4vh 12px' }}>
          <div role="dialog" aria-label="Recovery" style={{ width: 'min(1120px, 100%)', maxHeight: '92vh', overflow: 'auto', background: surface, color: text, border: `1px solid ${border}`, borderRadius: 10, padding: '14px 16px', fontSize: 13, boxSizing: 'border-box' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
              <strong style={{ fontSize: 16 }}>Recovery: how much of a rebound you keep</strong>
              <span style={{ flex: 1 }} />
              <input type="search" autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search ticker" aria-label="Search ticker"
                style={{ width: 130, padding: '3px 8px', fontSize: 12.5, borderRadius: 6, border: `1px solid ${border}`, background: 'transparent', color: text }} />
              {HORIZONS.map(([d, l]) => <button key={d} style={tab(days === d)} onClick={() => setDays(d)}>{l}</button>)}
              <button style={tab(false)} onClick={() => setTick(t => t + 1)}>Refresh</button>
              <button onClick={() => setOpen(false)} aria-label="Close" style={{ background: 'none', border: 'none', color: mid, fontSize: 18, cursor: 'pointer' }}>✕</button>
            </div>
            {err && <div style={{ color: bad }}>Could not load: {err}</div>}
            {!data && !err && <div style={{ color: mid }}>Reading option prices for every name you hold. This can take up to a minute…</div>}
            {data && rows.length === 0 && <div style={{ color: mid }}>No shares or open options to show.</div>}
            {data && rows.length > 0 && (
              <>
                {back && (
                  <div style={{ padding: '8px 12px', marginBottom: 8, borderRadius: 8, background: isDark ? '#1e1b4b' : '#eef2ff' }}>
                    Net + Open is <b style={{ color: bad }}>{usd(netPlusOpen)}</b>. To get back to even {days === 0 ? 'right away' : `in ${days} days`}, every name would need to rise{' '}
                    <b>{rise(back.now)}</b> as you are{back.any && <>, <b style={{ color: accent }}>{rise(back.after)}</b> after the ticked buybacks</>}, or {rise(back.stock)} with the shares alone.
                  </div>
                )}
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                    <thead><tr>
                      <th style={{ ...th, textAlign: 'left' }}>Stock</th><th style={th}>Price</th><th style={th}>Shares</th>
                      <th style={th} title="Shares with no sold call over them, counting a call spread as no cap">Uncapped</th>
                      <th style={th} title="The lowest sold call that takes shares away">Capped at</th>
                      <th style={th}>Down 10%</th>
                      {MOVES.map(m => <th key={m} style={th}>Up {m * 100}%</th>)}
                      <th style={th}>Buy back</th>
                    </tr></thead>
                    <tbody>
                      {shown.length === 0 && <tr><td colSpan={11} style={{ ...td, textAlign: 'left', color: mid }}>No stock you hold matches “{q.trim()}”.</td></tr>}
                      {shown.map(r => (
                        <React.Fragment key={r.ticker}>
                          <tr style={{ borderTop: `1px solid ${border}`, verticalAlign: 'top' }}>
                            <td style={{ ...td, textAlign: 'left' }}>
                              <button onClick={() => { if (onPickTicker) { setOpen(false); onPickTicker(r.ticker) } }} style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', fontWeight: 700, color: text, cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 2 }}>{r.ticker}</button>
                              {r.legs.some(l => l.mark == null) && <div style={{ fontSize: 11, color: warn }} title={r.legs.filter(l => l.mark == null).map(l => `${md(l.expiry)} ${l.strike} ${l.type}`).join(', ')}>{r.legs.filter(l => l.mark == null).length} leg(s) unpriced</div>}
                              {r.earnings && <div style={{ fontSize: 11, color: warn }}>earnings {md(r.earnings)}</div>}
                            </td>
                            <td style={td}>{usd(r.spot, 2)}</td>
                            <td style={td}>{r.shares.toLocaleString()}</td>
                            <td style={td}>{r.cap.uncappedShares.toLocaleString()}
                              {r.any && r.capAfter.uncappedShares !== r.cap.uncappedShares && <div style={{ fontSize: 11.5, color: accent }}>{r.capAfter.uncappedShares.toLocaleString()}</div>}
                              {r.cap.bare > 0 && <div style={{ fontSize: 11, color: bad }}>{r.cap.bare} call(s) not covered</div>}</td>
                            <td style={td}>{r.cap.firstCap ? <>{usd(r.cap.firstCap.strike, 2)}<div style={{ fontSize: 11, color: r.cap.firstCap.strike < r.spot * 1.1 ? bad : mid }}>{r.cap.firstCap.strike >= r.spot ? '+' : ''}{((r.cap.firstCap.strike / r.spot - 1) * 100).toFixed(0)}%, {md(r.cap.firstCap.expiry)}</div></> : <span style={{ color: good }}>no cap</span>}</td>
                            <td style={td}><span style={{ color: r.down >= 0 ? good : bad }}>{usd(r.down)}</span></td>
                            {MOVES.map((m, i) => <React.Fragment key={m}>{cell(r.now[i], r.after[i], r.stock[i], r.any)}</React.Fragment>)}
                            <td style={td}>{r.shorts.length > 0 ? (
                              <button style={{ ...tab(false), padding: '1px 8px' }} onClick={() => setExpanded(x => ({ ...x, [r.ticker]: !x[r.ticker] }))}>
                                {r.shorts.length} sold call{r.shorts.length > 1 ? 's' : ''} {expanded[r.ticker] ? '▴' : '▾'}</button>) : ''}
                              {r.any && <div style={{ fontSize: 11.5, color: accent }}>costs {usd(r.cost)}</div>}</td>
                          </tr>
                          {expanded[r.ticker] && r.shorts.map(l => {
                            const cost = closeCost(l), gain = closeGain(l), left = Math.round((Date.parse(`${l.expiry}T21:00:00Z`) - data.now) / 86400000)
                            return (
                              <tr key={l.key} style={{ background: isDark ? '#131c31' : '#f8fafc' }}>
                                <td colSpan={11} style={{ ...td, textAlign: 'left', whiteSpace: 'normal', paddingLeft: 24 }}>
                                  <label style={{ cursor: cost == null ? 'default' : 'pointer' }}>
                                    <input type="checkbox" disabled={cost == null} checked={!!picked[l.key]} onChange={e => setPicked(p => ({ ...p, [l.key]: e.target.checked }))} />{' '}
                                    <b>{l.contracts}× {md(l.expiry)} {usd(l.strike, 2)} call</b> ({left} days, {l.strike >= r.spot ? '+' : ''}{((l.strike / r.spot - 1) * 100).toFixed(0)}% away){' '}
                                    {cost == null ? <span style={{ color: warn }}>no quote</span> : <>costs <b>{usd(cost)}</b> to buy back ({usd(l.ask, 2)} ask), </>}
                                    {cost != null && (gain == null ? 'gain unknown: the trade history doesn’t account for this position' : <>realizes <b style={{ color: gain >= 0 ? good : bad }}>{usd(gain)}</b> in {data.taxYear}{l.expiry.slice(0, 4) > String(data.taxYear) ? <span style={{ color: warn }}> instead of {l.expiry.slice(0, 4)} if it expires</span> : ' (same year if it expires)'}</>)}
                                    {cheapToClose(l, r.spot, data.now) && <span style={{ color: good }}> · cheap</span>}
                                  </label>
                                </td>
                              </tr>
                            )
                          })}
                        </React.Fragment>
                      ))}
                      <tr style={{ borderTop: `2px solid ${border}`, verticalAlign: 'top', fontWeight: 700 }}>
                        <td style={{ ...td, textAlign: 'left' }}>All names</td><td style={td} /><td style={td} /><td style={td} /><td style={td} />
                        <td style={{ ...td, color: sum(r => r.down) >= 0 ? good : bad }}>{usd(sum(r => r.down))}</td>
                        {MOVES.map((m, i) => <React.Fragment key={m}>{cell(sum(r => r.now[i]), sum(r => r.after[i]), sum(r => r.stock[i]), rows.some(r => r.any))}</React.Fragment>)}
                        <td style={td}>{rows.some(r => r.any) && <div style={{ color: accent }}>{usd(sum(r => r.cost))}
                          <div style={{ fontSize: 11, fontWeight: 400, color: mid }}>gain {usd(sum(r => r.gain))}{rows.some(r => r.gainUnknown) ? '+?' : ''}</div></div>}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                {data.failed.length > 0 && <div style={{ color: warn, marginTop: 6 }}>No option quotes, not shown: {data.failed.map(f => f.ticker).join(', ')}.</div>}
                <div style={{ fontSize: 11.5, color: mid, lineHeight: 1.5, marginTop: 8 }}>
                  Each figure is the change from now in shares and options together if the stock is there {days === 0 ? 'right away' : `in ${days} days`}. “Kept” compares it with the same shares and no options.
                  {' '}<span style={{ color: accent }}>Purple</span> is after buying back the ticked calls at the ask; the cheap ones ({'$'}0.30 a share or a tenth of the sale price, at least 2 weeks left) start ticked.
                  {' '}Options are repriced from their quotes with volatility unchanged; it usually falls in a rebound, which hurts bought options and helps sold ones. Anything that expires sooner is settled at the target price, so weekly puts are counted as spent.
                  {' '}All names moving together is unlikely to be exact. Gains shown are before commissions; the year is the trade’s, so check with your tax preparer. “Costs” is cash out, not a loss.
                  {data.session !== 'regular' && ' The options market is closed, so quotes are from the last session.'}
                </div>
              </>
            )}
          </div>
        </div>, document.body)}
    </>
  )
}
