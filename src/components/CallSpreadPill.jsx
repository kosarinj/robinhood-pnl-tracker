import React, { useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTheme } from '../contexts/ThemeContext'
import { getPref, setPref } from '../services/prefs'
import { vixBand, VIX_BANDS } from '../utils/vixBands'

/**
 * Names in the book up $2/3/4/5 today, and the weekly $0.50 / $1 call credit
 * spreads each would support. The count polls; option chains load only while
 * the list is open.
 */
const MINS = [2, 3, 4, 5]
const PREF_MIN = 'callSpreadPill_min'
const ACCENT = '#d97706'

export default function CallSpreadPill({ broker, onPickTicker }) {
  const { isDark } = useTheme()
  const [min, setMinState] = useState(() => {
    const v = Number(getPref(PREF_MIN, 3))
    return MINS.includes(v) ? v : 3
  })
  const setMin = (v) => { setMinState(v); setPref(PREF_MIN, v) }
  const [width, setWidth] = useState('all')
  const [week, setWeek] = useState(null) // null = first week that has one
  const [moves, setMoves] = useState(null)
  const [moveErr, setMoveErr] = useState('')
  const [full, setFull] = useState(null)
  const [fullErr, setFullErr] = useState('')
  const [open, setOpen] = useState(false)
  const [tick, setTick] = useState(0)
  const [vix, setVix] = useState(null)
  const btnRef = useRef(null)
  const boxRef = useRef(null)
  const [anchor, setAnchor] = useState(null)

  const text = isDark ? '#e2e8f0' : '#1e293b'
  const mid = isDark ? '#94a3b8' : '#64748b'
  const surface = isDark ? '#0f172a' : '#ffffff'
  const border = isDark ? '#334155' : '#e2e8f0'
  const good = isDark ? '#4ade80' : '#15803d'
  const bad = isDark ? '#f87171' : '#b91c1c'

  const url = (extra) => {
    const p = new URLSearchParams(extra)
    if (broker && broker !== 'all') p.set('broker', broker)
    return `/api/call-spread-candidates?${p}`
  }
  const get = async (u) => {
    const r = await fetch(u, { credentials: 'include' })
    const j = await r.json()
    if (!j.success) throw new Error(j.error || 'request failed')
    return j
  }

  useEffect(() => {
    let off = false
    setMoves(null)
    const load = () => get(url({}))
      .then(j => { if (!off) { setMoves(j); setMoveErr('') } })
      .catch(e => { if (!off) setMoveErr(e.message || 'could not load') })
    load()
    const t = setInterval(load, 120000)
    return () => { off = true; clearInterval(t) }
  }, [broker])

  useEffect(() => {
    if (!open) return
    let off = false
    setFull(null)
    setFullErr('')
    const load = () => get(url({ min, chains: 1 }))
      .then(j => { if (!off) { setFull(j); setFullErr('') } })
      .catch(e => { if (!off) setFullErr(e.message || 'could not load') })
    load()
    const t = setInterval(load, 90000)
    return () => { off = true; clearInterval(t) }
  }, [open, min, broker, tick])

  // Context only, so a failure just leaves the line out.
  useEffect(() => {
    if (!open) return
    let off = false
    get('/api/market-pulse').then(j => { if (!off) setVix(j.vix) }).catch(() => { if (!off) setVix(null) })
    return () => { off = true }
  }, [open, tick])
  const band = vixBand(vix?.price)
  const vixHot = vix?.price >= 30

  useEffect(() => {
    if (!open) return
    const onDown = (e) => {
      if (!btnRef.current?.contains(e.target) && !boxRef.current?.contains(e.target)) setOpen(false)
    }
    const place = () => {
      const r = btnRef.current?.getBoundingClientRect()
      if (!r) return
      const w = Math.min(720, window.innerWidth - 16)
      setAnchor({ top: r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - w - 8)), width: w })
    }
    place()
    document.addEventListener('mousedown', onDown)
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [open])

  const hits = (moves?.movers || []).filter(m => m.change >= min - 0.005)
  const usd = (n) => `$${Number(n).toFixed(2)}`
  const md = (d) => { const [, m, x] = d.split('-'); return `${+m}/${+x}` }
  const pillBtn = (on) => ({
    padding: '2px 8px', fontSize: 11, borderRadius: 5, cursor: 'pointer', fontWeight: 600,
    border: `1px solid ${on ? ACCENT : border}`, background: on ? ACCENT : 'transparent', color: on ? '#fff' : mid,
  })
  const weekKey = week || (full?.rows?.some(r => r.weeks.thisWeek) ? 'thisWeek' : 'nextWeek')
  const active = hits.length > 0 && !moveErr

  const spreadTable = (w) => {
    const list = w.spreads.filter(s => width === 'all' || s.width === width)
    if (!list.length) {
      const wanted = width === 'all' ? [0.5, 1] : [width]
      const listed = width === 'all' ? w.hasWidths.length > 0 : w.hasWidths.includes(width)
      return (
        <div style={{ fontSize: 11.5, color: mid, padding: '2px 0 4px' }}>
          {listed ? 'No spread here pays a usable credit right now.'
            : `No ${wanted.map(x => `$${x === 0.5 ? '0.50' : x}`).join(' or ')}-wide strikes are listed above the price for this expiry.`}
        </div>
      )
    }
    const th = { padding: '2px 6px', textAlign: 'right', fontWeight: 600, whiteSpace: 'nowrap' }
    const td = { padding: '3px 6px', textAlign: 'right', whiteSpace: 'nowrap' }
    return (
      <div style={{ overflowX: 'auto' }}>
        {!w.hasWidths.some(x => x <= 1) && (
          <div style={{ fontSize: 11.5, color: ACCENT }}>No $0.50 or $1 strikes listed. Narrowest is {usd(w.hasWidths[0])}, so the risk per contract is larger.</div>
        )}
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, color: text, fontVariantNumeric: 'tabular-nums' }}>
          <thead>
            <tr style={{ color: mid, fontSize: 10 }}>
              <th style={{ ...th, textAlign: 'left' }}>Sell / Buy</th>
              <th style={th}>Away</th>
              <th style={th} title="Sell the bid, buy the ask: what an immediate order gets">Credit now</th>
              <th style={th} title="Halfway between bid and ask: a limit order you may or may not get">Mid</th>
              <th style={th} title="Per 1 contract, at the mid">Make / risk</th>
              <th style={th} title="Chance of finishing under breakeven, from the option market's own implied volatility">Market odds</th>
            </tr>
          </thead>
          <tbody>
            {list.map(s => {
              return (
                <tr key={`${s.shortStrike}-${s.width}`} style={{ borderTop: `1px solid ${border}` }}>
                  <td style={{ ...td, textAlign: 'left', fontWeight: 700 }}>
                    {s.shortStrike}/{s.longStrike}C
                    <span style={{ color: mid, fontWeight: 400 }}> ${Number.isInteger(s.width) ? s.width : s.width.toFixed(2)}</span>
                    {s.oi < 50 && <span title={`Open interest ${s.oi}: may be hard to fill or close`} style={{ color: ACCENT, fontSize: 10 }}> thin</span>}
                  </td>
                  <td style={td}>+{s.otmPct.toFixed(1)}%</td>
                  <td style={{ ...td, fontWeight: 700, color: s.natural > 0 ? good : bad }}>{s.natural > 0 ? usd(s.natural) : 'none'}</td>
                  <td style={td}>{usd(s.mid)}</td>
                  <td style={td}><span style={{ color: good }}>${s.maxProfit}</span> / <span style={{ color: bad }}>${s.maxLoss}</span></td>
                  <td style={td}>{Math.round(s.probProfit)}%</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    )
  }

  return (
    <>
      <button ref={btnRef} onClick={() => setOpen(o => !o)}
        title={moveErr ? `Could not check: ${moveErr}` : `Your names up $${min} or more today, with weekly call spreads`}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderRadius: 999, cursor: 'pointer',
          border: `1px solid ${moveErr ? bad : active ? ACCENT : border}`,
          background: active ? (isDark ? '#3b2506' : '#fffbeb') : 'transparent',
          color: moveErr ? bad : active ? ACCENT : mid, fontSize: 12, fontWeight: active ? 700 : 500, whiteSpace: 'nowrap',
        }}>
        {moveErr ? 'Call spreads: unavailable' : !moves ? 'Call spreads…' : `Call spreads: ${hits.length} up $${min}+`}
        <span style={{ fontWeight: 400, fontSize: 10 }}>{open ? '▲' : '▼'}</span>
      </button>

      {open && anchor && createPortal(
        <div ref={boxRef} style={{
          position: 'fixed', top: anchor.top, left: anchor.left, width: anchor.width, zIndex: 3000, boxSizing: 'border-box',
          background: surface, border: `1px solid ${border}`, borderRadius: 8, color: text,
          boxShadow: '0 8px 24px rgba(0,0,0,0.18)', padding: 10, maxHeight: '70vh', overflowY: 'auto',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
            <span style={{ fontSize: 11, color: mid }}>Up today</span>
            {MINS.map(v => <button key={v} style={pillBtn(min === v)} onClick={() => setMin(v)}>${v}+</button>)}
            <span style={{ fontSize: 11, color: mid, marginLeft: 6 }}>Width</span>
            {[['all', 'Both'], [0.5, '$0.50'], [1, '$1']].map(([v, l]) =>
              <button key={l} style={pillBtn(width === v)} onClick={() => setWidth(v)}>{l}</button>)}
            <span style={{ fontSize: 11, color: mid, marginLeft: 6 }}>Expires</span>
            {[['thisWeek', 'This week'], ['nextWeek', 'Next week']].map(([v, l]) =>
              <button key={v} style={pillBtn(weekKey === v)} onClick={() => setWeek(v)}>{l}</button>)}
            <button style={{ ...pillBtn(false), marginLeft: 'auto' }} onClick={() => setTick(t => t + 1)}>Refresh</button>
          </div>

          {moves && moves.session !== 'regular' && (
            <div style={{ fontSize: 11.5, color: ACCENT, marginBottom: 6 }}>
              The options market is closed. Credits and odds are from the last session and will differ when it opens.
            </div>
          )}
          {band && (
            <div style={{ fontSize: 11.5, color: vixHot ? bad : mid, fontWeight: vixHot ? 700 : 400, marginBottom: 6 }}>
              VIX {vix.price}{vix.changePct != null ? ` (${vix.changePct >= 0 ? '+' : ''}${vix.changePct}%)` : ''}: at {band.range}, about {band.stockUp5}% of
              stocks were up 5%+ four sessions later and {band.stockUp10}% were up 10%+
              {band.max > 16 ? ` (${VIX_BANDS[0].stockUp5}% and ${VIX_BANDS[0].stockUp10}% when VIX is under 16)` : ''}.
              {vixHot ? ' Sharp rallies are most common here, the worst case for a sold call.' : ''}
            </div>
          )}
          {fullErr && <div style={{ fontSize: 12, color: bad }}>Could not load spreads: {fullErr}</div>}
          {!full && !fullErr && <div style={{ fontSize: 12, color: mid }}>Loading option quotes…</div>}
          {full && full.rows.length === 0 && (
            <div style={{ fontSize: 12, color: mid, padding: '4px 0 8px' }}>
              None of your {full.checked} names is up ${min} or more today.
              {full.movers[0] && ` Biggest gain: ${full.movers[0].ticker} +${usd(full.movers[0].change)}.`}
            </div>
          )}

          {full?.rows.map(r => {
            const w = r.weeks[weekKey]
            return (
              <div key={r.ticker} style={{ borderTop: `1px solid ${border}`, padding: '8px 0 6px' }}>
                <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap', fontSize: 12 }}>
                  <button onClick={() => { if (onPickTicker) { setOpen(false); onPickTicker(r.ticker) } }} title={`Open the ${r.ticker} chart`}
                    style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', font: 'inherit', fontSize: 14, fontWeight: 700, color: text, textDecoration: 'underline', textUnderlineOffset: 2 }}>
                    {r.ticker}</button>
                  <span style={{ color: good, fontWeight: 700 }}>+{usd(r.change)} ({r.pct.toFixed(1)}%)</span>
                  <span>{usd(r.price)}</span>
                  {w && <span style={{ color: mid }}>exp {md(w.expiry)}, {w.sessions} session{w.sessions === 1 ? '' : 's'} left</span>}
                  <span style={{ color: mid }}>
                    {r.shares > 0 ? `${r.shares.toLocaleString()} sh` : 'no shares'}
                    {r.uncapped > 0 && `, ${r.uncapped} short call${r.uncapped === 1 ? '' : 's'}`}
                    {r.capped > 0 && `, ${r.capped} call spread${r.capped === 1 ? '' : 's'} open`}
                  </span>
                </div>
                <div style={{ fontSize: 11.5, lineHeight: 1.5, margin: '2px 0 4px' }}>
                  {w?.earnings && <div style={{ color: bad, fontWeight: 700 }}>Earnings {md(w.earnings.date)}{w.earnings.time ? ` ${w.earnings.time}` : ''}, before this expires.</div>}
                  {w?.earningsUnknown && <div style={{ color: ACCENT }}>Earnings calendar unavailable: check for a report before selling.</div>}
                  {w?.existing.length > 0 && (
                    <div style={{ color: ACCENT }}>Already open for {md(w.expiry)}: {w.existing.map(l => `${l.isLong ? 'long' : 'short'} ${l.contracts}× ${l.strike}C`).join(', ')}.</div>
                  )}
                  {r.freeShares < 100 && (
                    <div style={{ color: mid }}>{r.shares >= 100 ? 'Your shares are already behind short calls' : 'Fewer than 100 shares behind it'}, so only the long leg caps a new spread.</div>
                  )}
                  {w?.fade && (
                    <div style={{ color: mid }}>
                      {w.fade.n === 0 ? `No other day up ${r.pct.toFixed(1)}%+ in the past year.`
                        : <>Past year, after a day up {r.pct.toFixed(1)}%+: lower {w.fade.lower} of {w.fade.n} times {w.sessions} session{w.sessions === 1 ? '' : 's'} later
                          ({Math.round(100 * w.fade.lower / w.fade.n)}%; any day: {w.fade.allPct}%){w.fade.n < 15 ? '. Too few to lean on.' : '.'}</>}
                    </div>
                  )}
                </div>
                {r.error ? <div style={{ fontSize: 11.5, color: bad }}>No option quotes: {r.error}</div>
                  : !w ? <div style={{ fontSize: 11.5, color: mid }}>No weekly expiry listed {weekKey === 'thisWeek' ? 'for the rest of this week' : 'next week'}.</div>
                  : spreadTable(w)}
                {r.quoteAsOf && <div style={{ fontSize: 10, color: mid, marginTop: 2 }}>Quotes with {r.ticker} at {usd(r.quoteSpot)}, {r.quoteAsOf}</div>}
              </div>
            )
          })}

          {full?.unpriced.length > 0 && (
            <div style={{ fontSize: 11, color: ACCENT, borderTop: `1px solid ${border}`, paddingTop: 6 }}>No price today, not checked: {full.unpriced.join(', ')}</div>
          )}
          <div style={{ fontSize: 10.5, color: mid, lineHeight: 1.5, borderTop: `1px solid ${border}`, marginTop: 4, paddingTop: 6 }}>
            Market odds come from the same option prices as the credit, so they always roughly match the payoff: a likelier win pays
            less and loses more when wrong. They can't show a good trade; only your view that the pop fades can. Make, risk and odds
            use the mid and exclude commissions. Quotes may be delayed, so check the live price before ordering. If the stock finishes between the
            strikes, only your short call is exercised and shares can be called away, so close the spread before expiration.
            Dividends are not checked.
          </div>
        </div>,
        document.body
      )}
    </>
  )
}
