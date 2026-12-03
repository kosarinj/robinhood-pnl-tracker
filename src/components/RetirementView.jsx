import React, { useCallback, useEffect, useRef, useState } from 'react'

/**
 * 401k / retirement plans, from the statement PDF NetBenefits prints.
 *
 * NetBenefits offers no positions download, but its statement lists each fund
 * with shares, price and value. The PDF's text is pulled out here in the
 * browser with the pdf.js copy the PDF editor already ships, and only that
 * text goes to the server, which parses and keeps the numbers.
 *
 * Between statements the funds (collective trusts, no ticker) have no public
 * price, so "Est. now" moves each one with a stand-in ETF and is labelled as
 * an estimate. The Tracking column is there so that can be judged rather than
 * taken on trust.
 */
const PDFJS = '/pdf/vendor/pdfjs/pdf.min.mjs'

async function pdfText(file) {
  const pdfjs = await import(/* @vite-ignore */ PDFJS)
  pdfjs.GlobalWorkerOptions.workerSrc = '/pdf/vendor/pdfjs/pdf.worker.min.mjs'
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise
  let out = ''
  for (let p = 1; p <= doc.numPages; p++) {
    const tc = await (await doc.getPage(p)).getTextContent()
    out += tc.items.map(i => i.str + (i.hasEOL ? '\n' : '')).join('') + '\n'
  }
  return out
}

const money = (v, dp = 0) => v == null ? '—'
  : `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: dp, maximumFractionDigits: dp })}`
const signed = (v, dp = 0) => v == null ? '—' : `${v >= 0 ? '+' : '−'}${money(Math.abs(v), dp)}`
const pct = (v) => v == null ? '—' : `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}%`
const tone = (v) => v == null || Math.abs(v) < 0.005 ? 'var(--textSecondary)' : v > 0 ? '#22c55e' : '#ef4444'
const fmtDate = (d) => d ? new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : ''

export default function RetirementView() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState(null)
  const fileRef = useRef(null)

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/retirement', { credentials: 'include' })
      const d = await r.json()
      if (!d.success) throw new Error(d.error || 'Could not load')
      setData(d.statements); setError(null)
    } catch (e) { setError(e.message) }
  }, [])
  useEffect(() => { load() }, [load])

  const onFile = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setBusy(true); setNote(null)
    try {
      const text = await pdfText(file)
      const r = await fetch('/api/retirement/statement', {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      })
      const d = await r.json()
      if (!d.success) throw new Error(d.error)
      setNote(`Imported ${d.funds} funds through ${fmtDate(d.periodEnd)} (${money(d.ending)}).`)
      await load()
    } catch (err) {
      setNote(`Couldn't import that file: ${err.message}`)
    } finally { setBusy(false) }
  }

  const card = { background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 10, padding: '14px 16px', marginBottom: 14 }
  const th = { padding: '6px 10px', fontSize: 10.5, fontWeight: 600, color: 'var(--textSecondary)', textTransform: 'uppercase',
    letterSpacing: '0.04em', textAlign: 'right', whiteSpace: 'nowrap', borderBottom: '1px solid var(--border)' }
  const td = { padding: '7px 10px', textAlign: 'right', whiteSpace: 'nowrap', color: 'var(--text)', borderBottom: '1px solid var(--border)' }
  const stat = (label, value, sub, colour) => (
    <div style={{ minWidth: 150 }}>
      <div style={{ fontSize: 11, color: 'var(--textSecondary)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 700, color: colour || 'var(--text)' }}>{value}</div>
      {sub && <div style={{ fontSize: 11.5, color: 'var(--textSecondary)' }}>{sub}</div>}
    </div>
  )

  return (
    <div style={{ maxWidth: 1200, margin: '0 auto' }}>
      <div style={{ ...card, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 220 }}>
          <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text)' }}>Retirement accounts</div>
          <div style={{ fontSize: 12, color: 'var(--textSecondary)' }}>
            Import the statement PDF from NetBenefits (Statements → view statement → save as PDF).
            Only the numbers are kept, not the file.
          </div>
        </div>
        <input ref={fileRef} type="file" accept="application/pdf,.pdf" style={{ display: 'none' }} onChange={onFile} />
        <button onClick={() => fileRef.current?.click()} disabled={busy}
          style={{ padding: '7px 14px', borderRadius: 6, border: 'none', background: 'var(--accent)', color: '#fff',
            fontWeight: 600, cursor: busy ? 'wait' : 'pointer' }}>
          {busy ? 'Reading…' : 'Import statement PDF'}
        </button>
        {note && <div style={{ width: '100%', fontSize: 12, color: /Couldn't/.test(note) ? '#ef4444' : 'var(--textSecondary)' }}>{note}</div>}
      </div>

      {error && <div style={{ ...card, color: '#ef4444' }}>{error}</div>}
      {data && data.length === 0 && (
        <div style={{ ...card, color: 'var(--textSecondary)', fontSize: 13 }}>No statements imported yet.</div>
      )}

      {(data || []).map(s => {
        const held = s.holdings.filter(h => h.value > 0)
        const gone = s.holdings.filter(h => !(h.value > 0) && h.activity?.change)
        const sm = s.summary || {}
        return (
          <div key={s.plan}>
            <div style={card}>
              <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
                <strong style={{ color: 'var(--text)', fontSize: 14 }}>{s.plan}</strong>
                <span style={{ fontSize: 12, color: 'var(--textSecondary)' }}>
                  Statement {fmtDate(s.periodStart)} – {fmtDate(s.periodEnd)}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 28, flexWrap: 'wrap' }}>
                {stat('Balance', money(sm.ending), `on ${fmtDate(s.periodEnd)}`)}
                {s.estimated > 0 && stat('Est. now', money(s.estTotal),
                  <>today <span style={{ color: tone(s.estDay) }}>{signed(s.estDay)}</span> · estimate</>)}
                {stat('Market gain', signed(sm.changeInMarketValue), sm.personalReturnPct != null
                  ? `${pct(sm.personalReturnPct)} personal return this period` : 'this period', tone(sm.changeInMarketValue))}
                {stat('Contributions', money((sm.employee || 0) + (sm.employer || 0)),
                  `you ${money(sm.employee)} · employer ${money(sm.employer)}`)}
                {sm.loanBalance > 0 && stat('Loan balance', money(sm.loanBalance), 'owed back to the plan')}
              </div>
            </div>

            <div style={{ ...card, padding: 0, overflowX: 'auto' }}>
              <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 13 }}>
                <thead>
                  <tr>
                    <th style={{ ...th, textAlign: 'left' }}>Fund</th>
                    <th style={th}>Shares</th>
                    <th style={th}>Price</th>
                    <th style={th}>Value</th>
                    <th style={th}>Weight</th>
                    <th style={th} title="Change in market value over the statement period, from the statement">Period gain</th>
                    <th style={th} title="Statement value moved by the stand-in ETF since the statement date">Est. now</th>
                    <th style={th} title="Today's move of the stand-in ETF, applied to the estimated value">Est. today</th>
                    <th style={th} title="The ETF used for the estimate">Stand-in</th>
                    <th style={th} title="Over the statement period: the fund's own price change vs the stand-in's. Close numbers mean the estimate tracks well.">Tracking</th>
                  </tr>
                </thead>
                <tbody>
                  {held.map(h => (
                    <tr key={h.name}>
                      <td style={{ ...td, textAlign: 'left' }}>
                        <div style={{ fontWeight: 600 }}>{h.name}</div>
                        <div style={{ fontSize: 10.5, color: 'var(--textSecondary)' }}>{h.tier}</div>
                      </td>
                      <td style={td}>{h.shares?.toLocaleString(undefined, { maximumFractionDigits: 3 })}</td>
                      <td style={td}>{money(h.price, 2)}</td>
                      <td style={{ ...td, fontWeight: 600 }}>{money(h.value)}</td>
                      <td style={td}>{sm.ending > 0 ? `${(h.value / sm.ending * 100).toFixed(1)}%` : '—'}</td>
                      <td style={{ ...td, color: tone(h.activity?.change) }}>{signed(h.activity?.change)}</td>
                      <td style={td}>{h.proxy ? money(h.estValue) : <span style={{ color: 'var(--textSecondary)' }}>{money(h.value)}</span>}</td>
                      <td style={{ ...td, color: tone(h.estDay) }}>
                        {h.proxy ? <>{signed(h.estDay)} <span style={{ fontSize: 11 }}>({pct(h.estDayPct)})</span></> : '—'}
                      </td>
                      <td style={{ ...td, color: 'var(--textSecondary)' }}
                        title={h.twin ? 'The public mutual fund run the same way as this plan fund. It prices once a day, after the close, so its move for today shows up in the evening.' : undefined}>
                        {h.proxy ? <>{h.proxy}{h.twin && <span style={{ fontSize: 10.5 }}> · twin</span>}</> : 'held flat'}
                      </td>
                      <td style={{ ...td, fontSize: 12, color: 'var(--textSecondary)' }}>
                        {h.track ? <>fund {pct(h.track.fund)} · {h.proxy} {pct(h.track.proxy)}</> : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td style={{ ...td, textAlign: 'left', fontWeight: 700, borderBottom: 'none' }}>Total</td>
                    <td style={{ ...td, borderBottom: 'none' }} colSpan={2} />
                    <td style={{ ...td, fontWeight: 700, borderBottom: 'none' }}>{money(sm.ending)}</td>
                    <td style={{ ...td, borderBottom: 'none' }} />
                    <td style={{ ...td, fontWeight: 700, borderBottom: 'none', color: tone(sm.changeInMarketValue) }}>{signed(sm.changeInMarketValue)}</td>
                    <td style={{ ...td, fontWeight: 700, borderBottom: 'none' }}>{s.estimated ? money(s.estTotal) : '—'}</td>
                    <td style={{ ...td, fontWeight: 700, borderBottom: 'none', color: tone(s.estDay) }}>{s.estimated ? signed(s.estDay) : '—'}</td>
                    <td style={{ ...td, borderBottom: 'none' }} colSpan={2} />
                  </tr>
                </tfoot>
              </table>
            </div>

            <div style={{ fontSize: 11.5, color: 'var(--textSecondary)', lineHeight: 1.6, margin: '-4px 2px 18px' }}>
              {gone.length > 0 && <div>Sold out of this period: {gone.map(h => `${h.name} (${signed(h.activity.change)} market gain while held)`).join(', ')}.</div>}
              <div>
                Shares, prices, values and period gains are from the statement. <strong>Est. now</strong> and <strong>Est. today</strong> are
                estimates: plan funds have no public daily price, so each moves from the statement date with its public
                {' '}<strong>twin</strong> (the mutual fund run the same way, which prices once a day after the close) or, where there
                is none, a similar ETF. Both include dividends, as the plan funds do. Stable value is held flat. Import a new
                statement whenever you like to bring in new contributions and reset to Fidelity's own figures.
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
}
