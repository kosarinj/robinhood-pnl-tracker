import { useEffect, useMemo, useState } from 'react'
import { bounceOutlook } from '../utils/bounceRange'
import history from '../utils/bounceHistory.json'

const usd = (v) => `$${v.toFixed(2)}`
const pct = (v) => (v == null ? '—' : `${Math.round(v)}%`)
const day = (t) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' })
const OPEN_KEY = 'bounceBoxOpen'
const readOpen = () => { try { return localStorage.getItem(OPEN_KEY) !== '0' } catch { return true } }

const th = { textAlign: 'right', padding: '3px 10px', fontSize: 11, color: '#64748b', fontWeight: 600, whiteSpace: 'nowrap' }
const td = { textAlign: 'right', padding: '3px 10px', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }

/** Realistic bounce: how far past drops like this one came back, beside what options price now. */
export default function BounceBox({ symbol, bars, breakAbove = null }) {
  const [open, setOpen] = useState(readOpen)
  const [opt, setOpt] = useState({ symbol: null, loading: false, error: null, data: null })

  const o = useMemo(() => bounceOutlook(bars.filter(b => b.high > 0 && b.low > 0 && b.close > 0), history.cells), [bars])
  const last = bars.length ? bars[bars.length - 1].close : 0
  const isDrop = !!o && o.drop >= 0.2
  const rows = useMemo(() => {
    if (!o || !isDrop) return []
    const out = o.levels.map(l => ({ key: l.r, price: l.price, label: l.r === 1 ? 'Back to the high' : `${(l.r * 100).toFixed(1).replace(/\.0$/, '')}% of the drop`, ...l }))
    if (breakAbove > o.low) out.push({ key: 'brk', price: breakAbove, label: 'Breakout line', reached: o.close >= breakAbove, near: null, far: null, noHistory: true })
    return out.sort((a, b) => b.price - a.price)
  }, [o, isDrop, breakAbove])
  // The drop's low last, so its chance below can be read off the same request.
  const levels = useMemo(() => (o ? [...rows.map(r => r.price), o.low] : [last]).map(v => v.toFixed(2)).join(','), [rows, o, last])

  useEffect(() => {
    if (!open || !levels) return
    const ctl = new AbortController()
    setOpt({ symbol, loading: true, error: null, data: null })
    fetch(`/api/options-range?symbol=${encodeURIComponent(symbol)}&levels=${levels}`, { credentials: 'include', signal: ctl.signal })
      .then(r => r.json())
      .then(d => setOpt({ symbol, loading: false, error: d.success ? null : d.error || 'unavailable', data: d.success ? d : null }))
      .catch(e => { if (e.name !== 'AbortError') setOpt({ symbol, loading: false, error: 'unavailable', data: null }) })
    return () => ctl.abort()
  }, [open, symbol, levels])

  if (!(last > 0)) return null
  const toggle = () => { const v = !open; setOpen(v); try { localStorage.setItem(OPEN_KEY, v ? '1' : '0') } catch { /* not remembered */ } }
  const data = opt.symbol === symbol ? opt.data : null
  const exps = data?.expiries || []
  const spot = data?.spot || last
  const headline = !o ? `${symbol} is at or just off its 3-month high, so there is no drop to bounce from.`
    : !isDrop
    ? `${symbol} is fell only ${(o.drop * 100).toFixed(0)}% from its 3-month high, too little for this history (it starts at 20%).`
    : o.range ? `high of about ${usd(o.range[1])} (usually ${usd(o.range[0])} to ${usd(o.range[2])}); higher 3 months later ${o.near.up}% of the time (any stock, any day: ${history.anyDayUp[63]}%)`
    : o.back >= 0.75 ? 'most of the drop is already back' : 'too few past cases to say'

  return (
    <div style={{ fontSize: 13, lineHeight: 1.5, margin: '0 0 8px', padding: '8px 12px', borderRadius: 6, background: '#f5f7ff', borderLeft: '4px solid #4f46e5', color: '#333' }}>
      <button onClick={toggle} aria-expanded={open}
        style={{ all: 'unset', cursor: 'pointer', display: 'block', width: '100%' }}>
        <strong style={{ color: '#4338ca' }}>{open ? '▾' : '▸'} Realistic bounce{isDrop ? ' over 3 months' : ''}:</strong> {headline}
      </button>
      {open && (
        <>
          {isDrop && (
            <>
              <div>
                Fell {(o.drop * 100).toFixed(0)}% from {usd(o.high)} ({day(o.highTimestamp)}) to {usd(o.low)} ({day(o.lowTimestamp)}); at {usd(o.close)} it
                has {(o.back * 100).toFixed(0)}% of that back.
                {o.near && <> What {o.near.n} past cases like this did:
                  <div><b>Where it ended up:</b> {o.near.up}% were higher 3 months later (any stock, any day: {history.anyDayUp[63]}%){o.far ? `; ${o.far.up}% were higher a year later (any day: ${history.anyDayUp[252]}%), and ${o.far.regained}% had been back at the old high by then` : ''}.</div>
                  <div><b>Bounce high within 3 months</b> (before any lower low): usually {usd(o.range[0])} to {usd(o.range[2])}, typically {usd(o.range[1])}.</div>
                  <div style={{ color: '#b91c1c' }}><b>Lower low, under {usd(o.low)}:</b> {o.near.newLow}% within 3 months{o.far ? `, ${o.far.newLow}% within a year` : ''}.
                    {o.lows[0] && <> When it happened, the lowest point within 3 months was typically {usd(o.lows[0][1])} (usually {usd(o.lows[0][0])} to {usd(o.lows[0][2])})
                    {o.lows[1] && <>; within a year, {usd(o.lows[1][1])} ({usd(o.lows[1][0])} to {usd(o.lows[1][2])})</>}.</>}
                    {' '}<span style={{ color: '#475569' }}>This is mostly distance, not direction: {symbol} is {((o.close / o.low - 1) * 100).toFixed(0)}% above its low, and a price with no trend
                    at all would have gone below the low {o.near.newLowChance}% of the time in 3 months{o.far ? ` and ${o.far.newLowChance}% in a year` : ''}.</span></div>
                </>}
                {!o.near && o.back < 0.75 && <> Only {o.cases} past cases look like this, too few to quote.</>}
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table style={{ borderCollapse: 'collapse', marginTop: 6, fontSize: 12.5 }}>
                  <thead>
                    <tr>
                      <th style={{ ...th, textAlign: 'left' }} />
                      <th style={th}>Price</th><th style={th}>From here</th>
                      <th style={th} title="Share of similar past cases that touched this price before making a new low, within 3 months">Reached, 3 mo</th>
                      <th style={th} title="Same, within a year">Reached, 1 yr</th>
                      {exps.map(e => <th key={e.expiry} style={th} title="The options market's chance of FINISHING above this price on that date. Touching it along the way is roughly twice as likely.">Options: above by {day(`${e.expiry}T17:00:00Z`)}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, i) => (
                      <tr key={r.key} style={{ borderTop: '1px solid #e0e7ff', color: r.reached ? '#94a3b8' : undefined }}>
                        <td style={{ ...td, textAlign: 'left' }}>{r.label}{r.key === 'brk' ? <span style={{ color: '#c026d3' }}> ●</span> : ''}</td>
                        <td style={{ ...td, fontWeight: 600 }}>{usd(r.price)}</td>
                        <td style={td}>{r.price >= o.close ? '+' : ''}{((r.price / o.close - 1) * 100).toFixed(0)}%</td>
                        <td style={td}>{r.reached ? 'reached' : r.noHistory ? '' : pct(r.near)}</td>
                        <td style={td}>{r.reached ? 'reached' : r.noHistory ? '' : pct(r.far)}</td>
                        {exps.map(e => <td key={e.expiry} style={td}>{pct(e.above[i])}</td>)}
                      </tr>
                    ))}
                    <tr style={{ borderTop: '1px solid #c7d2fe', color: '#b91c1c' }}>
                      <td style={{ ...td, textAlign: 'left' }}>Lower low (options: finish below)</td>
                      <td style={{ ...td, fontWeight: 600 }}>{usd(o.low)}</td>
                      <td style={td}>{((o.low / o.close - 1) * 100).toFixed(0)}%</td>
                      <td style={td}>{pct(o.near?.newLow)}</td>
                      <td style={td}>{pct(o.far?.newLow)}</td>
                      {exps.map(e => { const a = e.above[rows.length]; return <td key={e.expiry} style={td}>{a == null ? '—' : pct(100 - a)}</td> })}
                    </tr>
                  </tbody>
                </table>
              </div>
            </>
          )}
          <div style={{ marginTop: 4 }}>
            {opt.loading ? 'Reading option prices…'
              : opt.error ? `Option prices: ${opt.error}.`
              : exps.length > 0 ? <>Options price an average move of {exps.map((e, i) => (
                  <span key={e.expiry}>{i ? ', ' : ''}<b>±{usd(e.move)}</b> ({(e.move / spot * 100).toFixed(0)}%) by {day(`${e.expiry}T17:00:00Z`)}</span>
                ))}.</>
              : data ? 'Option prices: too few usable quotes.' : null}
          </div>
          <div style={{ fontSize: 11.5, color: '#666', marginTop: 2 }}>
            {isDrop && <>History: {history.stocks} stocks, 10 years, drops measured from the 3-month high, one case per stock per quarter. Those stocks all still trade, so
            wipeouts are missing and the real odds are probably worse. </>}
            {exps.length > 0 && `Options figures are chances of finishing there; touching a price on the way is roughly twice as likely. `}
            {data?.asOf && data.session !== 'regular' && `Option quotes are from ${data.asOf}. `}
            A range, not a forecast.
          </div>
        </>
      )}
    </div>
  )
}
