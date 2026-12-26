import React, { useState, useMemo, useEffect } from 'react'
import {
  BarChart, Bar, Cell, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  ReferenceLine, LabelList,
} from 'recharts'
import { useTheme } from '../contexts/ThemeContext'
import WashSalePlanner from './WashSalePlanner'
import {
  buildTaxBase,
  summarizeTaxYear,
  summarizeBySymbol,
  buildSummaryFromPnl,
  estimateTax,
  relevantForms,
  availableTaxYears
} from '../utils/taxCalculator'

const LS_PLAN = 'taxCenter_plan'

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100

const fmt = (n) => {
  if (n == null || isNaN(n)) return '—'
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return n < 0 ? `-$${abs}` : `$${abs}`
}
const fmtDate = (d) => {
  if (!d) return '—'
  const dt = d instanceof Date ? d : new Date(d)
  if (isNaN(dt)) return '—'
  return dt.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: '2-digit' })
}

export default function TaxCenter({ trades: propTrades = [], dividendsAndInterest: propDivs = [], pnlData = [], currentPrices = {}, accountName = '', broker = 'all' }) {
  const { isDark } = useTheme()

  // The whole stored history, fetched on Calculate. The trades prop is whatever
  // the page currently holds, which after an import can be one file's rows:
  // that once put 2026 proceeds at $2,806 and PLTR's realized at 0. The prop
  // is only the fallback when the server can't be reached.
  const [history, setHistory] = useState(null)
  const [historyNote, setHistoryNote] = useState(null)
  const taxTrades = history?.trades?.length ? history.trades : propTrades
  const taxDivs = history?.trades?.length ? history.dividendsAndInterest : propDivs

  const surface = isDark ? '#1e2130' : '#ffffff'
  const border = isDark ? '#2d3748' : '#e2e8f0'
  const text = isDark ? '#e2e8f0' : '#1a202c'
  const textMid = isDark ? '#94a3b8' : '#64748b'
  const headerBg = isDark ? '#151929' : '#f8fafc'
  const gain = (n) => (n == null || n === 0 ? textMid : n > 0 ? '#22c55e' : '#ef4444')

  const years = useMemo(() => {
    const y = availableTaxYears(taxTrades, taxDivs)
    return y.length ? y : [new Date().getFullYear()]
  }, [taxTrades, taxDivs])

  const [year, setYear] = useState(() => years[0])
  // Keep selected year valid when data changes
  const activeYear = years.includes(year) ? year : years[0]

  const [plan, setPlan] = useState(() => {
    try {
      return {
        ordinaryRate: 24,
        longTermRate: 15,
        dividendsQualified: true,
        extraWithholding: 0,
        ...JSON.parse(localStorage.getItem(LS_PLAN) || '{}')
      }
    } catch {
      return { ordinaryRate: 24, longTermRate: 15, dividendsQualified: true, extraWithholding: 0 }
    }
  })
  const savePlan = (next) => {
    setPlan(next)
    localStorage.setItem(LS_PLAN, JSON.stringify(next))
  }

  const hasTrades = taxTrades.length > 0

  // The tax figures are computed ON DEMAND (button click), not on tab open, so
  // switching to the Tax tab stays instant even with a huge trade history. The
  // heavy FIFO + wash-sale pass runs once via buildTaxBase; year changes only
  // re-slice it cheaply via summarizeTaxYear.
  const [computed, setComputed] = useState(false)
  const [calculating, setCalculating] = useState(false)
  const runCalc = async () => {
    setCalculating(true)
    try {
      const r = await fetch(`/api/tax/history${broker && broker !== 'all' ? `?broker=${encodeURIComponent(broker)}` : ''}`, { credentials: 'include' })
      const j = await r.json()
      if (!j.success) throw new Error(j.error || 'failed')
      setHistory({ trades: j.trades || [], dividendsAndInterest: j.dividendsAndInterest || [] })
      setHistoryNote(null)
    } catch (e) {
      setHistory(null)
      setHistoryNote(`Couldn't load your full trade history (${e.message}), so this uses the ${propTrades.length.toLocaleString()} trades already on the page, which may be incomplete.`)
    }
    // Yield a frame so the "Calculating…" state paints before the synchronous crunch.
    setTimeout(() => {
      setComputed(true)
      setCalculating(false)
    }, 30)
  }
  // A different broker tab is a different history: fetch again on the next Calculate.
  useEffect(() => { setHistory(null); setComputed(false) }, [broker])

  const base = useMemo(
    () => (computed && hasTrades ? buildTaxBase(taxTrades, taxDivs) : null),
    [computed, hasTrades, taxTrades, taxDivs]
  )
  const summary = useMemo(() => {
    if (!computed) return null
    return hasTrades
      ? summarizeTaxYear(base, activeYear)
      : buildSummaryFromPnl(pnlData, taxDivs, activeYear)
  }, [computed, hasTrades, base, pnlData, taxDivs, activeYear])

  const fromPositions = summary?.source === 'positions'

  const totalWithholding = (summary?.withholding || 0) + (parseFloat(plan.extraWithholding) || 0)

  const tax = useMemo(
    () =>
      summary
        ? estimateTax({
            shortTermGain: summary.shortTermGain,
            longTermGain: summary.longTermGain,
            dividends: summary.dividends,
            interest: summary.interest,
            ordinaryRate: parseFloat(plan.ordinaryRate) || 0,
            longTermRate: parseFloat(plan.longTermRate) || 0,
            dividendsQualified: plan.dividendsQualified,
            withholding: totalWithholding
          })
        : null,
    [summary, plan, totalWithholding]
  )

  const forms = useMemo(() => (summary ? relevantForms(summary) : []), [summary])

  // Price lookup for open positions (for unrealized + loss harvesting)
  const priceOf = (symbol) => {
    if (currentPrices && currentPrices[symbol] > 0) return currentPrices[symbol]
    const p = pnlData.find((x) => x.symbol === symbol && !x.isOption)
    return p?.currentPrice > 0 ? p.currentPrice : 0
  }

  // Authoritative OPEN stock positions come from the server (open-only via
  // `HAVING position > 0`, with live prices) — the trade-derived FIFO lots can
  // leave phantom "open" residuals for long-closed positions and often lack a
  // current price (which disabled the sell checkboxes). We keep the FIFO lots
  // only for holding-period / cost-basis detail, matched by symbol.
  const [stockHoldings, setStockHoldings] = useState([])
  const [stockLoaded, setStockLoaded] = useState(false)
  useEffect(() => {
    if (!computed) { setStockHoldings([]); setStockLoaded(false); return }
    let alive = true
    fetch(`/api/stock-positions-with-prices${broker && broker !== 'all' ? `?broker=${encodeURIComponent(broker)}` : ''}`, { credentials: 'include' })
      .then((r) => r.json())
      .then((j) => { if (!alive) return; setStockHoldings(j.success ? (j.holdings || []) : []); setStockLoaded(true) })
      .catch(() => { if (alive) setStockLoaded(true) })
    return () => { alive = false }
  }, [computed, broker])

  const lotBySymbol = useMemo(() => {
    const m = {}
    for (const o of (summary?.openLots || [])) m[o.symbol] = o
    return m
  }, [summary])

  const openWithMarket = stockHoldings
    .filter((h) => (h.position || 0) > 0)
    .map((h) => {
      const lot = lotBySymbol[h.symbol]
      const quantity = h.position
      const avgCost = h.avgCost > 0 ? h.avgCost : (lot?.avgCost || 0)
      const costBasis = lot?.costBasis != null ? lot.costBasis : round2(avgCost * quantity)
      const price = h.currentPrice > 0 ? h.currentPrice : 0
      const marketValue = price > 0 ? round2(price * quantity) : null
      const unrealized = h.unrealizedPnL != null ? h.unrealizedPnL
        : (marketValue != null ? round2(marketValue - costBasis) : null)
      const earliestDate = lot?.earliestDate ?? null
      const daysToLongTerm = lot?.earliestHoldingDays != null ? Math.max(366 - lot.earliestHoldingDays, 0) : null
      // A hypothetical sale today would be long-term only if already past the 1-year
      // mark (daysToLongTerm === 0). Unknown holding period is treated as short-term.
      const wouldBeLong = daysToLongTerm === 0
      return { symbol: h.symbol, quantity, avgCost, costBasis, price, marketValue, unrealized, earliestDate, daysToLongTerm, wouldBeLong }
    })
    .sort((a, b) => (b.costBasis || 0) - (a.costBasis || 0))

  const openCostBasisShown = round2(openWithMarket.reduce((s, o) => s + (o.costBasis || 0), 0))

  const harvestCandidates = openWithMarket
    .filter((o) => o.unrealized != null && o.unrealized < 0)
    .sort((a, b) => a.unrealized - b.unrealized)

  const nearLongTerm = openWithMarket
    .filter((o) => o.daysToLongTerm > 0 && o.daysToLongTerm <= 60 && o.unrealized != null && o.unrealized > 0)
    .sort((a, b) => a.daysToLongTerm - b.daysToLongTerm)

  // ---- What-if: simulate selling selected open positions and see the tax delta ----
  // symbol -> how many shares to sell. Ticking a row fills in the whole
  // position; the number can then be cut to sell only part of it.
  const [sellQty, setSellQty] = useState({})
  const sellable = openWithMarket.filter((o) => o.unrealized != null)
  const toggleSell = (o) => {
    setSellQty((prev) => {
      const next = { ...prev }
      if (next[o.symbol] != null) delete next[o.symbol]
      else next[o.symbol] = o.quantity
      return next
    })
  }
  // A typed amount, kept inside 0..what is held. Blank or 0 leaves the row
  // ticked but selling nothing, rather than unticking it mid-edit.
  const clampQty = (v, max) => {
    const n = parseFloat(v)
    return Number.isFinite(n) ? Math.min(Math.max(n, 0), max) : 0
  }

  // ---- Ticker search: one name's effect on the year's tax ----
  const [taxTicker, setTaxTicker] = useState('')
  const tickerQ = taxTicker.trim().toUpperCase()
  // "HOOD 12/4/2026 Put $70.00" -> HOOD; a stock's symbol is already the ticker.
  const underlyingOf = (symbol) => String(symbol || '').trim().split(/\s+/)[0].toUpperCase()
  const matchesTicker = (symbol) => !tickerQ || underlyingOf(symbol) === tickerQ

  // Open OPTION positions (calls/puts, long/short) with mark-to-market P&L. Closing
  // one today realizes its unrealizedPnl as a SHORT-TERM gain/loss — a losing short
  // call bought back realizes a loss that offsets gains. Fetched only after the
  // user calculates, so opening the tab stays instant.
  const [optionPositions, setOptionPositions] = useState([])
  const [optionsLoading, setOptionsLoading] = useState(false)
  const [optionsError, setOptionsError] = useState(null)
  // symbol -> contracts to close; same shape as sellQty.
  const [optQty, setOptQty] = useState({})
  // Short calls only by default: they are the contracts worth closing for tax
  // (a losing one bought back realizes a loss). Everything else is one click away.
  const [showAllOptions, setShowAllOptions] = useState(false)
  useEffect(() => {
    if (!computed) { setOptionPositions([]); return }
    let alive = true
    setOptionsLoading(true)
    setOptionsError(null)
    fetch(`/api/options-pnl/open-positions${broker && broker !== 'all' ? `?broker=${encodeURIComponent(broker)}` : ''}`, { credentials: 'include' })
      .then((r) => r.json())
      .then((j) => { if (!alive) return; if (j.success) setOptionPositions(j.positions || []); else setOptionsError(j.error || 'Failed to load options') })
      .catch((e) => { if (alive) setOptionsError(e.message) })
      .finally(() => { if (alive) setOptionsLoading(false) })
    return () => { alive = false }
  }, [computed, broker])
  const isShortCall = (op) => !op.isLong && op.optionType === 'call'
  const shownOptions = optionPositions.filter((op) => (showAllOptions || isShortCall(op)) && matchesTicker(op.ticker || op.symbol))
  const toggleOption = (op) => {
    setOptQty((prev) => {
      const next = { ...prev }
      if (next[op.symbol] != null) delete next[op.symbol]
      else next[op.symbol] = op.openContracts
      return next
    })
  }
  const clearWhatIf = () => { setSellQty({}); setOptQty({}) }

  const whatIf = useMemo(() => {
    if (!summary || !tax || (Object.keys(sellQty).length === 0 && Object.keys(optQty).length === 0)) return null
    let addShort = 0
    let addLong = 0
    const pickedStocks = []
    for (const o of openWithMarket) {
      const q = sellQty[o.symbol]
      if (q == null || !(q > 0) || o.unrealized == null || !(o.quantity > 0)) continue
      // Part of a position realizes its share of the gain at the average cost.
      // A broker selling FIFO would take the oldest lots first, whose gain and
      // term can differ -- noted under the table.
      const part = o.unrealized * Math.min(q, o.quantity) / o.quantity
      if (o.wouldBeLong) addLong += part
      else addShort += part
      pickedStocks.push({ ...o, sellQty: q, realizes: part })
    }
    const pickedOptions = []
    for (const op of optionPositions) {
      const n = optQty[op.symbol]
      if (n == null || !(n > 0) || op.unrealizedPnl == null || !(op.openContracts > 0)) continue
      const part = op.unrealizedPnl * Math.min(n, op.openContracts) / op.openContracts
      addShort += part // closing an option realizes short-term gain/loss
      pickedOptions.push({ ...op, closeQty: n, realizes: part })
    }
    if (pickedStocks.length === 0 && pickedOptions.length === 0) return null
    const simTax = estimateTax({
      shortTermGain: summary.shortTermGain + addShort,
      longTermGain: summary.longTermGain + addLong,
      dividends: summary.dividends,
      interest: summary.interest,
      ordinaryRate: parseFloat(plan.ordinaryRate) || 0,
      longTermRate: parseFloat(plan.longTermRate) || 0,
      dividendsQualified: plan.dividendsQualified,
      withholding: totalWithholding
    })
    return {
      pickedStocks,
      pickedOptions,
      count: pickedStocks.length + pickedOptions.length,
      addShort: round2(addShort),
      addLong: round2(addLong),
      addTotal: round2(addShort + addLong),
      simTax,
      deltaTax: round2(simTax.estimatedTax - tax.estimatedTax),
      deltaBalance: round2(simTax.balance - tax.balance)
    }
  }, [summary, tax, openWithMarket, sellQty, optionPositions, optQty, plan, totalWithholding])

  // What the searched ticker has done to this year's tax, and what closing
  // what's left of it would do. The realized part is measured by taking that
  // name's gains OUT of the year and re-running the estimate, so brackets and
  // loss netting are counted rather than applying a flat rate.
  const tickerImpact = useMemo(() => {
    if (!tickerQ || !summary || !tax) return null
    const rows = (summary.allRealized || []).filter((r) => underlyingOf(r.symbol) === tickerQ)
    const st = round2(rows.filter((r) => r.term === 'short').reduce((s, r) => s + (r.gain || 0), 0))
    const lt = round2(rows.filter((r) => r.term === 'long').reduce((s, r) => s + (r.gain || 0), 0))
    const rate = { ordinaryRate: parseFloat(plan.ordinaryRate) || 0, longTermRate: parseFloat(plan.longTermRate) || 0,
      dividendsQualified: plan.dividendsQualified, withholding: totalWithholding,
      dividends: summary.dividends, interest: summary.interest }
    const without = estimateTax({ ...rate, shortTermGain: summary.shortTermGain - st, longTermGain: summary.longTermGain - lt })
    const stock = openWithMarket.find((o) => o.symbol === tickerQ) || null
    const opts = optionPositions.filter((op) => underlyingOf(op.ticker || op.symbol) === tickerQ)
    const openSt = (stock && !stock.wouldBeLong ? stock.unrealized || 0 : 0) + opts.reduce((s, op) => s + (op.unrealizedPnl || 0), 0)
    const openLt = stock && stock.wouldBeLong ? stock.unrealized || 0 : 0
    const ifClosed = estimateTax({ ...rate, shortTermGain: summary.shortTermGain + openSt, longTermGain: summary.longTermGain + openLt })
    return {
      lines: rows.length, optionLines: rows.filter((r) => r.type === 'option').length, washes: rows.filter((r) => r.washSale).length,
      st, lt, realized: round2(st + lt), taxFromRealized: round2(tax.estimatedTax - without.estimatedTax),
      stock, opts, openSt: round2(openSt), openLt: round2(openLt), open: round2(openSt + openLt),
      taxIfClosed: round2(ifClosed.estimatedTax - tax.estimatedTax),
      known: !!(stock || opts.length || rows.length),
    }
  }, [tickerQ, summary, tax, plan, totalWithholding, openWithMarket, optionPositions])

  const selectTickerInWhatIf = () => {
    if (!tickerImpact) return
    const s = tickerImpact.stock
    if (s && s.unrealized != null) setSellQty((p) => ({ ...p, [s.symbol]: s.quantity }))
    const opts = tickerImpact.opts.filter((op) => op.unrealizedPnl != null)
    if (opts.some((op) => !isShortCall(op))) setShowAllOptions(true)
    setOptQty((p) => ({ ...p, ...Object.fromEntries(opts.map((op) => [op.symbol, op.openContracts])) }))
  }

  const noData = taxTrades.length === 0 && pnlData.length === 0

  // ---- 1099-B / Form 8949 worksheet generation (client-side, on the fly) ----
  const mdy = (d) => {
    if (!d) return ''
    const dt = d instanceof Date ? d : new Date(d)
    if (isNaN(dt)) return ''
    return `${String(dt.getMonth() + 1).padStart(2, '0')}/${String(dt.getDate()).padStart(2, '0')}/${dt.getFullYear()}`
  }
  const num = (n) => (n == null || isNaN(n) ? '0.00' : Number(n).toFixed(2))

  const stRows = useMemo(() => (summary?.allRealized || []).filter((r) => r.term === 'short'), [summary])
  const ltRows = useMemo(() => (summary?.allRealized || []).filter((r) => r.term === 'long'), [summary])
  const totals = (rows) => rows.reduce(
    (a, r) => ({
      proceeds: a.proceeds + (r.proceeds || 0),
      cost: a.cost + (r.costBasis || 0),
      wash: a.wash + (r.washSale ? Math.abs(r.gain || 0) : 0),
      gain: a.gain + (r.gain || 0)
    }),
    { proceeds: 0, cost: 0, wash: 0, gain: 0 }
  )

  const triggerDownload = (blob, filename) => {
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const download1099Bcsv = () => {
    const esc = (v) => `"${String(v).replace(/"/g, '""')}"`
    const headers = [
      'Description of property (Box 1a)',
      'Date acquired (Box 1b)',
      'Date sold or disposed (Box 1c)',
      'Proceeds (Box 1d)',
      'Cost or other basis (Box 1e)',
      'Wash sale loss disallowed (Box 1g)',
      'Code (Box 1f)',
      'Gain or (loss)',
      'Term'
    ]
    const lines = [headers.map(esc).join(',')]
    for (const r of summary.allRealized) {
      lines.push([
        `${r.quantity} ${r.symbol}`,
        mdy(r.buyDate),
        mdy(r.sellDate),
        num(r.proceeds),
        num(r.costBasis),
        r.washSale ? num(Math.abs(r.gain)) : '',
        r.washSale ? 'W' : '',
        num(r.gain),
        r.term === 'long' ? 'Long-term' : 'Short-term'
      ].map(esc).join(','))
    }
    const t = totals(summary.allRealized)
    lines.push('')
    lines.push(['TOTALS', '', '', num(t.proceeds), num(t.cost), num(t.wash), '', num(t.gain), ''].map(esc).join(','))
    const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' })
    triggerDownload(blob, `1099B-worksheet-${activeYear}.csv`)
  }

  const printConsolidated1099 = () => {
    const stT = totals(stRows)
    const ltT = totals(ltRows)
    const allT = totals(summary.allRealized)
    const ordinaryDiv = summary.dividends
    const qualifiedDiv = plan.dividendsQualified ? summary.dividends : 0

    const recipient = accountName ? String(accountName).replace(/</g, '&lt;') : 'Account holder'
    const chk = (on, txt) => `<span class="chk">${on ? '☒' : '☐'}${txt ? ' ' + txt : ''}</span>`
    const money = (v) => `$ ${num(v)}`
    const officialForm = (o) => `
      <div class="formwrap">
        <table class="f"><colgroup><col style="width:40%"><col style="width:44%"><col style="width:16%"></colgroup><tbody>
          <tr>
            <td style="padding:0">
              <table class="inner"><tbody>
                <tr><td style="height:74px"><span class="lbl">PAYER'S name, street address, city or town, state, ZIP, and telephone no.</span><br><span class="b">Self-generated from Robinhood account activity</span><br><span class="lbl">Unofficial — not issued by a broker; not filed with the IRS</span></td></tr>
                <tr><td style="padding:0"><table class="inner nb"><tbody><tr><td style="width:50%"><span class="lbl">PAYER'S TIN</span><br>&mdash;</td><td><span class="lbl">RECIPIENT'S TIN</span><br>&mdash;</td></tr></tbody></table></td></tr>
                <tr><td style="height:28px"><span class="lbl">RECIPIENT'S name</span><br><span class="b">${o.recipient}</span></td></tr>
                <tr><td style="height:24px"><span class="lbl">Street address (including apt. no.)</span></td></tr>
                <tr><td style="height:24px"><span class="lbl">City or town, state/province, country, ZIP</span></td></tr>
                <tr><td><span class="lbl">Account number (see instructions)</span><br>UNOFFICIAL-${o.termCode}</td></tr>
                <tr><td style="padding:0"><table class="inner nb"><tbody><tr><td style="width:33%"><span class="lbl">14 State</span></td><td style="width:34%"><span class="lbl">15 State no.</span></td><td><span class="lbl">16 State tax withheld</span><br>$ 0.00</td></tr></tbody></table></td></tr>
              </tbody></table>
            </td>
            <td style="padding:0">
              <table class="inner"><tbody>
                <tr><td style="width:50%"><span class="lbl">Applicable checkbox on Form 8949</span><br><span class="b">${o.box8949}</span></td><td><span class="lbl">OMB No. 1545-0715</span><br><span class="big">${o.yearLabel}</span><br><span class="b">Form 1099-B</span></td></tr>
                <tr><td colspan="2"><span class="lbl">1a Description of property</span><br><span class="b">${o.desc}</span></td></tr>
                <tr><td><span class="lbl">1b Date acquired</span><br>${o.acquired}</td><td><span class="lbl">1c Date sold or disposed</span><br>${o.sold}</td></tr>
                <tr><td><span class="lbl">1d Proceeds</span><br><span class="val">${money(o.proceeds)}</span></td><td><span class="lbl">1e Cost or other basis</span><br><span class="val">${money(o.cost)}</span></td></tr>
                <tr><td><span class="lbl">1f Accrued market discount</span><br>$ 0.00</td><td><span class="lbl">1g Wash sale loss disallowed</span><br><span class="val">${money(o.wash)}</span></td></tr>
                <tr><td><span class="lbl">2 Type of gain or loss</span><br>${chk(o.isShort, 'Short-term')} ${chk(o.isLong, 'Long-term')} ${chk(false, 'Ordinary')}</td><td><span class="lbl">3 Proceeds from</span><br>${chk(false, 'Collectibles')} ${chk(false, 'QOF')}</td></tr>
                <tr><td><span class="lbl">4 Federal income tax withheld</span><br><span class="val">${money(o.withheld)}</span></td><td><span class="lbl">5 Noncovered security</span><br>${chk(true, '')}</td></tr>
                <tr><td><span class="lbl">6 Reported to IRS</span><br>${chk(true, 'Gross proceeds')} ${chk(false, 'Net')}</td><td><span class="lbl">7 Loss not allowed per 1d</span><br>${chk(false, '')}</td></tr>
                <tr><td><span class="lbl">8 Profit/(loss) closed contracts</span><br>$ 0.00</td><td><span class="lbl">9 Unrealized open—prior yr</span><br>$ 0.00</td></tr>
                <tr><td><span class="lbl">10 Unrealized open—current yr</span><br>$ 0.00</td><td><span class="lbl">11 Aggregate profit/(loss)</span><br><span class="val ${o.gain < 0 ? 'neg' : 'pos'}">${money(o.gain)}</span></td></tr>
                <tr><td><span class="lbl">12 Basis reported to IRS</span><br>${chk(false, '')}</td><td><span class="lbl">13 Bartering</span><br>$ 0.00</td></tr>
              </tbody></table>
            </td>
            <td style="padding:5px;font-size:9px;text-align:center">
              <div class="b" style="font-size:11px;margin-bottom:8px">Proceeds From Broker and Barter Exchange Transactions</div>
              <div class="b">Copy B<br>For Recipient</div>
              <div style="margin-top:10px;color:#b91c1c;font-weight:bold">UNOFFICIAL</div>
            </td>
          </tr>
        </tbody></table>
        <div class="lbl" style="margin-top:2px">Form 1099-B &middot; www.irs.gov/Form1099B &middot; Unofficial reproduction — informational only</div>
      </div>`
    const formsHtml =
      (stRows.length ? officialForm({ yearLabel: activeYear, recipient, termCode: 'ST', box8949: 'B — Short-term, basis not reported', desc: `Aggregate of ${stRows.length} short-term transactions (see detail below)`, acquired: 'Various', sold: 'Various', isShort: true, isLong: false, proceeds: stT.proceeds, cost: stT.cost, wash: stT.wash, gain: stT.gain, withheld: 0 }) : '') +
      (ltRows.length ? officialForm({ yearLabel: activeYear, recipient, termCode: 'LT', box8949: 'E — Long-term, basis not reported', desc: `Aggregate of ${ltRows.length} long-term transactions (see detail below)`, acquired: 'Various', sold: 'Various', isShort: false, isLong: true, proceeds: ltT.proceeds, cost: ltT.cost, wash: ltT.wash, gain: ltT.gain, withheld: 0 }) : '')

    const detail = (title, rows) => {
      if (rows.length === 0) return ''
      const t = totals(rows)
      const body = rows.map((r) => `
        <tr>
          <td>${r.quantity} ${String(r.symbol).replace(/</g, '&lt;')}</td>
          <td class="c">${mdy(r.buyDate)}</td>
          <td class="c">${mdy(r.sellDate)}</td>
          <td class="r">${num(r.proceeds)}</td>
          <td class="r">${num(r.costBasis)}</td>
          <td class="r">${r.washSale ? num(Math.abs(r.gain)) : ''}</td>
          <td class="c">${r.washSale ? 'W' : ''}</td>
          <td class="r ${r.gain < 0 ? 'neg' : 'pos'}">${num(r.gain)}</td>
        </tr>`).join('')
      return `
        <h3>${title} &mdash; ${rows.length} transactions</h3>
        <table>
          <thead><tr>
            <th>Description (1a)</th><th>Acquired (1b)</th><th>Sold (1c)</th>
            <th class="r">Proceeds (1d)</th><th class="r">Cost basis (1e)</th><th class="r">Wash sale (1g)</th>
            <th class="c">Code (1f)</th><th class="r">Gain/(loss)</th>
          </tr></thead>
          <tbody>${body}</tbody>
          <tfoot><tr>
            <td colspan="3">Totals</td>
            <td class="r">${num(t.proceeds)}</td>
            <td class="r">${num(t.cost)}</td>
            <td class="r">${num(t.wash)}</td>
            <td></td>
            <td class="r ${t.gain < 0 ? 'neg' : 'pos'}">${num(t.gain)}</td>
          </tr></tfoot>
        </table>`
    }

    const payerRecipientCell = (code) => `
      <td style="padding:0">
        <table class="inner"><tbody>
          <tr><td style="height:70px"><span class="lbl">PAYER'S name, street address, city or town, state, ZIP, and telephone no.</span><br><span class="b">Self-generated from Robinhood account activity</span><br><span class="lbl">Unofficial — not issued by a broker; not filed with the IRS</span></td></tr>
          <tr><td style="padding:0"><table class="inner nb"><tbody><tr><td style="width:50%"><span class="lbl">PAYER'S TIN</span><br>&mdash;</td><td><span class="lbl">RECIPIENT'S TIN</span><br>&mdash;</td></tr></tbody></table></td></tr>
          <tr><td style="height:26px"><span class="lbl">RECIPIENT'S name</span><br><span class="b">${recipient}</span></td></tr>
          <tr><td style="height:24px"><span class="lbl">Street address (including apt. no.)</span></td></tr>
          <tr><td style="height:24px"><span class="lbl">City or town, state/province, country, ZIP</span></td></tr>
          <tr><td><span class="lbl">Account number (see instructions)</span><br>UNOFFICIAL-${code}</td></tr>
        </tbody></table>
      </td>`

    const divForm = () => `
      <div class="formwrap">
        <table class="f"><colgroup><col style="width:40%"><col style="width:44%"><col style="width:16%"></colgroup><tbody><tr>
          ${payerRecipientCell('DIV')}
          <td style="padding:0"><table class="inner"><tbody>
            <tr><td style="width:50%"><span class="lbl">1a Total ordinary dividends</span><br><span class="val">${money(ordinaryDiv)}</span></td><td><span class="lbl">OMB No. 1545-0110</span><br><span class="b">Form 1099-DIV</span><br><span class="lbl">For calendar year ${activeYear}</span></td></tr>
            <tr><td><span class="lbl">1b Qualified dividends</span><br><span class="val">${money(qualifiedDiv)}</span></td><td><span class="lbl">2a Total capital gain distr.</span><br>$ 0.00</td></tr>
            <tr><td><span class="lbl">2b Unrecap. Sec. 1250 gain</span><br>$ 0.00</td><td><span class="lbl">2c Section 1202 gain</span><br>$ 0.00</td></tr>
            <tr><td><span class="lbl">2d Collectibles (28%) gain</span><br>$ 0.00</td><td><span class="lbl">2e Section 897 ordinary dividends</span><br>$ 0.00</td></tr>
            <tr><td><span class="lbl">2f Section 897 capital gain</span><br>$ 0.00</td><td><span class="lbl">3 Nondividend distributions</span><br>$ 0.00</td></tr>
            <tr><td><span class="lbl">4 Federal income tax withheld</span><br>$ 0.00</td><td><span class="lbl">5 Section 199A dividends</span><br>$ 0.00</td></tr>
            <tr><td><span class="lbl">6 Investment expenses</span><br>$ 0.00</td><td><span class="lbl">7 Foreign tax paid</span><br>$ 0.00</td></tr>
            <tr><td><span class="lbl">8 Foreign country or U.S. possession</span><br>&mdash;</td><td><span class="lbl">9 Cash liquidation distributions</span><br>$ 0.00</td></tr>
            <tr><td><span class="lbl">10 Noncash liquidation distributions</span><br>$ 0.00</td><td><span class="lbl">11 FATCA filing requirement</span><br>${chk(false, '')}</td></tr>
            <tr><td><span class="lbl">12 Exempt-interest dividends</span><br>$ 0.00</td><td><span class="lbl">13 Specified private activity bond int. div.</span><br>$ 0.00</td></tr>
            <tr><td><span class="lbl">14 State</span><br>&mdash;</td><td><span class="lbl">15 State ID no. &nbsp;·&nbsp; 16 State tax withheld</span><br>$ 0.00</td></tr>
          </tbody></table></td>
          <td style="padding:5px;font-size:9px;text-align:center">
            <div class="b" style="font-size:12px;margin-bottom:8px">Dividends and Distributions</div>
            <div class="b">Copy B<br>For Recipient</div>
            <div style="margin-top:10px;color:#b91c1c;font-weight:bold">UNOFFICIAL</div>
          </td>
        </tr></tbody></table>
        <div class="lbl" style="margin-top:2px">Form 1099-DIV &middot; www.irs.gov/Form1099DIV &middot; Unofficial reproduction — informational only</div>
      </div>`

    const intForm = () => `
      <div class="formwrap">
        <table class="f"><colgroup><col style="width:40%"><col style="width:44%"><col style="width:16%"></colgroup><tbody><tr>
          ${payerRecipientCell('INT')}
          <td style="padding:0"><table class="inner"><tbody>
            <tr><td style="width:50%"><span class="lbl">1 Interest income</span><br><span class="val">${money(summary.interest)}</span></td><td><span class="lbl">OMB No. 1545-0112</span><br><span class="b">Form 1099-INT</span><br><span class="lbl">For calendar year ${activeYear}</span></td></tr>
            <tr><td><span class="lbl">2 Early withdrawal penalty</span><br>$ 0.00</td><td><span class="lbl">3 Interest on U.S. Savings Bonds &amp; Treas. obligations</span><br>$ 0.00</td></tr>
            <tr><td><span class="lbl">4 Federal income tax withheld</span><br>$ 0.00</td><td><span class="lbl">5 Investment expenses</span><br>$ 0.00</td></tr>
            <tr><td><span class="lbl">6 Foreign tax paid</span><br>$ 0.00</td><td><span class="lbl">7 Foreign country or U.S. possession</span><br>&mdash;</td></tr>
            <tr><td><span class="lbl">8 Tax-exempt interest</span><br>$ 0.00</td><td><span class="lbl">9 Specified private activity bond interest</span><br>$ 0.00</td></tr>
            <tr><td><span class="lbl">10 Market discount</span><br>$ 0.00</td><td><span class="lbl">11 Bond premium</span><br>$ 0.00</td></tr>
            <tr><td><span class="lbl">12 Bond premium on Treasury obligations</span><br>$ 0.00</td><td><span class="lbl">13 Bond premium on tax-exempt bond</span><br>$ 0.00</td></tr>
            <tr><td><span class="lbl">14 Tax-exempt &amp; tax credit bond CUSIP no.</span><br>&mdash;</td><td><span class="lbl">15 State &nbsp;·&nbsp; 16 State ID &nbsp;·&nbsp; 17 State tax withheld</span><br>$ 0.00</td></tr>
          </tbody></table></td>
          <td style="padding:5px;font-size:9px;text-align:center">
            <div class="b" style="font-size:12px;margin-bottom:8px">Interest Income</div>
            <div class="b">Copy B<br>For Recipient</div>
            <div style="margin-top:10px;color:#b91c1c;font-weight:bold">UNOFFICIAL</div>
          </td>
        </tr></tbody></table>
        <div class="lbl" style="margin-top:2px">Form 1099-INT &middot; www.irs.gov/Form1099INT &middot; Unofficial reproduction — informational only</div>
      </div>`

    const divBlock = summary.dividends > 0 ? `<h2>Form 1099-DIV — Dividends and Distributions</h2>${divForm()}` : ''
    const intBlock = summary.interest > 0 ? `<h2>Form 1099-INT — Interest Income</h2>${intForm()}` : ''

    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${activeYear} Consolidated Form 1099 (Unofficial)</title>
      <style>
        body{font-family:Arial,Helvetica,sans-serif;color:#111;margin:26px;font-size:12px;position:relative}
        .wm{position:fixed;top:42%;left:50%;transform:translate(-50%,-50%) rotate(-30deg);font-size:96px;color:#000;opacity:0.06;font-weight:800;letter-spacing:6px;pointer-events:none;z-index:0}
        .content{position:relative;z-index:1}
        h1{font-size:20px;margin:0 0 2px}
        h2{font-size:15px;margin:22px 0 6px;border-bottom:2px solid #334155;padding-bottom:3px}
        h3{font-size:13px;margin:14px 0 6px}
        .sub{color:#555;font-size:11px;margin-bottom:10px}
        .meta{display:flex;justify-content:space-between;gap:20px;font-size:11px;margin:8px 0 14px}
        .meta div{border:1px solid #cbd5e1;border-radius:6px;padding:8px 10px;flex:1}
        .stamp{background:#fef2f2;border:1px solid #fecaca;color:#991b1b;padding:8px 12px;border-radius:6px;font-size:11px;margin:10px 0;font-weight:600}
        .disc{background:#fffbeb;border:1px solid #fde68a;padding:8px 10px;border-radius:6px;font-size:10.5px;color:#6b5b23;margin:8px 0}
        table{width:100%;border-collapse:collapse;margin-bottom:8px}
        th,td{border:1px solid #cbd5e1;padding:5px 7px;font-size:11px}
        th{background:#f1f5f9;text-align:left}
        td.r,th.r{text-align:right}.c{text-align:center}
        tfoot td{font-weight:bold;background:#f8fafc}
        .neg{color:#b91c1c}.pos{color:#065f46}
        .formwrap{margin:0 0 18px;page-break-inside:avoid}
        table.f{width:100%;border-collapse:collapse;border:2px solid #000;table-layout:fixed;margin:0}
        table.f>tbody>tr>td{border:1px solid #000;vertical-align:top}
        table.inner{width:100%;height:100%;border-collapse:collapse;margin:0}
        table.inner td{border:1px solid #000;vertical-align:top;padding:3px 5px}
        table.inner.nb, table.inner.nb td{border:none}
        .lbl{font-size:8.5px;color:#111}
        .b{font-weight:bold}
        .val{font-size:11px;font-weight:bold}
        .big{font-size:20px;font-weight:bold;letter-spacing:1px}
        .chk{font-size:10px;white-space:nowrap}
        @media print{.noprint{display:none}}
      </style></head><body>
      <div class="wm">UNOFFICIAL</div>
      <div class="content">
      <h1>${activeYear} Consolidated Form 1099</h1>
      <div class="sub">Substitute statement combining 1099-B, 1099-DIV and 1099-INT &middot; Generated ${new Date().toLocaleDateString('en-US')}</div>
      <div class="stamp">⚠️ UNOFFICIAL COPY — informational reconstruction from account activity. This was NOT issued by a broker and was NOT filed with the IRS. Only your broker's official Consolidated 1099 is valid for tax filing.</div>
      <h2>Form 1099-B — Proceeds From Broker and Barter Exchange Transactions</h2>
      ${formsHtml}

      ${divBlock}
      ${intBlock}

      <h2>Form 1099-B — Transaction Detail (Form 8949)</h2>
      ${detail('Part I — Short-Term (held one year or less)', stRows)}
      ${detail('Part II — Long-Term (held more than one year)', ltRows)}

      <div class="disc"><strong>Notes:</strong> Cost basis computed FIFO. Wash sales (code “W”) are estimated on a same-ticker, ±30-day basis and may differ from your broker's determination across accounts and substantially-identical securities. Dividend qualified/ordinary split reflects your Tax Center toggle, not issuer classification. Verify every figure against your broker's official Consolidated 1099 before filing. Not tax advice.</div>
      <button class="noprint" onclick="window.print()" style="margin:10px 0;padding:8px 16px;cursor:pointer;font-size:13px">🖨️ Print / Save as PDF</button>
      </div>
      </body></html>`
    const w = window.open('', '_blank')
    if (!w) {
      alert('Please allow pop-ups to open the Consolidated 1099 document.')
      return
    }
    w.document.write(html)
    w.document.close()
    w.focus()
  }

  const has1099B = (summary?.allRealized?.length || 0) > 0

  // The realized-gains detail can be thousands of lot-level rows. Rendering them
  // all bloats the DOM and makes the whole page janky to scroll, so cap what's
  // shown and let the user expand. Full data is always available via the
  // CSV / Consolidated-1099 exports below.
  const DETAIL_PAGE = 150
  const [detailLimit, setDetailLimit] = useState(DETAIL_PAGE)
  useEffect(() => { setDetailLimit(DETAIL_PAGE) }, [activeYear, computed])
  // Filtered to the searched ticker, when there is one. The footer totals and
  // the 1099 exports still cover the whole year.
  const allRealized = (summary?.allRealized || []).filter((r) => matchesTicker(r.symbol))
  const visibleRealized = allRealized.slice(0, detailLimit)

  // ---- shared styles ----
  const card = (accent) => ({
    background: surface,
    border: `1px solid ${border}`,
    borderTop: `3px solid ${accent}`,
    borderRadius: '10px',
    padding: '14px 16px',
    minWidth: '150px',
    flex: '1 1 150px'
  })
  const sectionTitle = { fontSize: '16px', fontWeight: 700, color: text, margin: '0 0 12px 0' }
  const th = { padding: '9px 12px', textAlign: 'right', fontSize: '11px', fontWeight: 600, color: textMid, textTransform: 'uppercase', letterSpacing: '0.04em', background: headerBg, borderBottom: `2px solid ${border}`, whiteSpace: 'nowrap' }
  const thLeft = { ...th, textAlign: 'left' }
  const td = { padding: '8px 12px', textAlign: 'right', fontSize: '13px', color: text, borderBottom: `1px solid ${border}`, whiteSpace: 'nowrap' }
  const tdLeft = { ...td, textAlign: 'left', fontWeight: 600 }
  // Estimate-table cells: allow labels to wrap so the summary never overflows its card
  const etd = { padding: '8px 12px', textAlign: 'right', fontSize: '13px', color: text, borderBottom: `1px solid ${border}`, whiteSpace: 'normal' }
  const etdLeft = { ...etd, textAlign: 'left', fontWeight: 600 }
  const label = { fontSize: '12px', color: textMid, fontWeight: 500 }
  const input = { padding: '6px 8px', borderRadius: '6px', border: `1px solid ${border}`, background: surface, color: text, fontSize: '13px', width: '90px' }
  const box = { background: surface, border: `1px solid ${border}`, borderRadius: '12px', padding: '18px', marginBottom: '20px' }

  return (
    <div style={{ padding: '8px 0', maxWidth: '100%' }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap', marginBottom: '10px' }}>
        <h1 style={{ margin: 0, fontSize: '22px', color: text }}>🧾 Tax Center</h1>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span style={label}>Tax year</span>
          <select
            value={activeYear}
            onChange={(e) => setYear(parseInt(e.target.value))}
            style={{ ...input, width: 'auto', cursor: 'pointer' }}
          >
            {years.map((y) => (
              <option key={y} value={y}>{y}</option>
            ))}
          </select>
        </div>
      </div>

      <div style={{ fontSize: '12px', color: textMid, background: isDark ? '#1a2035' : '#fffbeb', border: `1px solid ${isDark ? '#2d3748' : '#fde68a'}`, borderRadius: '8px', padding: '10px 14px', marginBottom: '18px' }}>
        ⚠️ Estimates for planning only — not tax advice. Your broker's official 1099 is the filing source of record.
        Figures use FIFO cost basis and simplified wash-sale / qualified-dividend rules. Consult a tax professional.
      </div>

      {noData && (
        <div style={{ textAlign: 'center', padding: '40px', color: textMid, fontSize: '14px' }}>
          No trade data loaded yet. Upload a Robinhood CSV to populate your tax figures.
        </div>
      )}

      {/* On-demand calculation gate — nothing is crunched until you click, so
          opening the Tax tab is instant even with a large trade history. */}
      {!noData && !summary && (
        <div style={{ textAlign: 'center', padding: '48px 20px', background: surface, border: `1px solid ${border}`, borderRadius: '12px' }}>
          {calculating ? (
            <div style={{ color: textMid, fontSize: '15px' }}>
              <div style={{ fontSize: '28px', marginBottom: '10px' }}>⏳</div>
              Crunching your trade history…
            </div>
          ) : (
            <>
              <div style={{ fontSize: '15px', color: text, fontWeight: 600, marginBottom: '6px' }}>
                Ready to calculate your {activeYear} tax figures
              </div>
              <div style={{ fontSize: '13px', color: textMid, maxWidth: '460px', margin: '0 auto 18px' }}>
                {hasTrades
                  ? 'Runs a full FIFO cost-basis, wash-sale and realized-gain pass over your entire trade history. It only runs when you ask, so switching to this tab stays fast.'
                  : 'Builds your tax figures from the aggregated Positions data currently loaded.'}
              </div>
              <button
                onClick={runCalc}
                style={{ padding: '11px 26px', borderRadius: '8px', border: 'none', background: '#667eea', color: '#fff', fontSize: '15px', fontWeight: 700, cursor: 'pointer' }}
              >
                🧮 Calculate my taxes
              </button>
            </>
          )}
        </div>
      )}

      {!noData && summary && (
        <>
          {/* Recalculate control */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: '12px', marginBottom: '10px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '11.5px', color: historyNote ? '#f59e0b' : textMid, flex: 1 }}>
              {historyNote || `From all ${taxTrades.length.toLocaleString()} stored trades${broker && broker !== 'all' ? ` at ${broker}` : ''}.`}
            </span>
            <button
              onClick={() => { setComputed(false); clearWhatIf() }}
              style={{ padding: '5px 12px', borderRadius: '6px', border: `1px solid ${border}`, background: surface, color: textMid, fontSize: '12px', cursor: 'pointer' }}
              title="Clear the computed figures (they'll recompute on demand)"
            >
              ↺ Recalculate
            </button>
          </div>

          {fromPositions && (
            <div style={{ fontSize: '12px', color: textMid, background: isDark ? '#152033' : '#eff6ff', border: `1px solid ${isDark ? '#1e3a5f' : '#bfdbfe'}`, borderRadius: '8px', padding: '10px 14px', marginBottom: '18px' }}>
              📊 Using aggregated data from your Positions/Dashboard. This gives realized totals, cost basis, dividends and the forms checklist. The short-term vs long-term split, per-lot detail, and wash-sale detection need your full trade-history CSV — click <strong>Upload CSV</strong> above to unlock them.
            </div>
          )}

          {/* Summary cards */}
          <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '22px' }}>
            {fromPositions ? (
              <div style={card('#3b82f6')}>
                <div style={label}>Realized Gain</div>
                <div style={{ fontSize: '20px', fontWeight: 700, color: gain(summary.totalRealizedGain), marginTop: '4px' }}>{fmt(summary.totalRealizedGain)}</div>
                <div style={{ fontSize: '11px', color: textMid, marginTop: '2px' }}>term split needs full CSV</div>
              </div>
            ) : (
              <>
                <div style={card('#3b82f6')}>
                  <div style={label}>Short-Term Realized</div>
                  <div style={{ fontSize: '20px', fontWeight: 700, color: gain(summary.shortTermGain), marginTop: '4px' }}>{fmt(summary.shortTermGain)}</div>
                  <div style={{ fontSize: '11px', color: textMid, marginTop: '2px' }}>{summary.shortTermCount} lots · taxed as ordinary income</div>
                </div>
                <div style={card('#8b5cf6')}>
                  <div style={label}>Long-Term Realized</div>
                  <div style={{ fontSize: '20px', fontWeight: 700, color: gain(summary.longTermGain), marginTop: '4px' }}>{fmt(summary.longTermGain)}</div>
                  <div style={{ fontSize: '11px', color: textMid, marginTop: '2px' }}>{summary.longTermCount} lots · preferential rate</div>
                </div>
              </>
            )}
            {!fromPositions && (
              <div style={card('#0ea5e9')}>
                <div style={label}>Total Realized Gain</div>
                <div style={{ fontSize: '20px', fontWeight: 700, color: gain(summary.totalRealizedGain), marginTop: '4px' }}>{fmt(summary.totalRealizedGain)}</div>
                <div style={{ fontSize: '11px', color: textMid, marginTop: '2px' }}>Proceeds {fmt(summary.totalProceeds)}</div>
              </div>
            )}
            <div style={card('#22c55e')}>
              <div style={label}>Dividends</div>
              <div style={{ fontSize: '20px', fontWeight: 700, color: text, marginTop: '4px' }}>{fmt(summary.dividends)}</div>
              <div style={{ fontSize: '11px', color: textMid, marginTop: '2px' }}>1099-DIV income</div>
            </div>
            <div style={card('#14b8a6')}>
              <div style={label}>Interest</div>
              <div style={{ fontSize: '20px', fontWeight: 700, color: text, marginTop: '4px' }}>{fmt(summary.interest)}</div>
              <div style={{ fontSize: '11px', color: textMid, marginTop: '2px' }}>1099-INT income</div>
            </div>
            <div style={card(tax.balance > 0 ? '#ef4444' : '#22c55e')}>
              <div style={label}>{tax.balance > 0 ? 'Est. Tax Owed' : 'Est. Refund'}</div>
              <div style={{ fontSize: '20px', fontWeight: 700, color: tax.balance > 0 ? '#ef4444' : '#22c55e', marginTop: '4px' }}>{fmt(Math.abs(tax.balance))}</div>
              <div style={{ fontSize: '11px', color: textMid, marginTop: '2px' }}>after {fmt(totalWithholding)} withheld</div>
            </div>
          </div>

          {/* Where the realized total actually came from */}
          {!fromPositions && (() => {
            // A single short-term number cannot be sanity-checked. Per ticker it
            // can: a figure that looks impossible is usually one name traded
            // round and round, and that shows up here immediately.
            const rows = summarizeBySymbol(summary)
            if (rows.length === 0) return null
            // What is still OPEN on each ticker, on the same FIFO basis as the
            // realized figures (the lots the tax sales left behind), so that
            // realized + open is the whole of what the name has done. A ticker
            // can show a big taxable gain while the shares it left behind are
            // underwater: the sales took the cheap lots, the dear ones remain.
            // Those rows are flagged -- tax is owed on money not made overall.
            const openOf = (ticker) => {
              const s = openWithMarket.find((o) => o.symbol === ticker)
              const lot = lotBySymbol[ticker]
              // FIFO lots only when they account for exactly the shares held;
              // otherwise the app's own unrealized figure rather than a basis
              // for a different number of shares.
              const fifoFits = s && lot?.costBasis != null && s.marketValue != null && Math.abs((lot.quantity || 0) - s.quantity) < 0.01
              const shares = s ? (fifoFits ? round2(s.marketValue - lot.costBasis) : s.unrealized) : null
              const opts = optionPositions.filter((op) => underlyingOf(op.ticker || op.symbol) === ticker && op.unrealizedPnl != null)
              const options = opts.length ? round2(opts.reduce((a, op) => a + op.unrealizedPnl, 0)) : null
              return { shares, options, total: round2((shares || 0) + (options || 0)) }
            }
            for (const r of rows) {
              r.open = openOf(r.ticker)
              r.overall = round2(r.short + r.long + r.open.total)
              r.paperGain = (r.short + r.long) > 0 && r.overall < 0
            }
            const paperGains = rows.filter((r) => r.paperGain)
            const tot = rows.reduce((a, r) => ({
              short: a.short + r.short, long: a.long + r.long,
              stockShort: a.stockShort + r.stockShort, optionShort: a.optionShort + r.optionShort,
              proceeds: a.proceeds + r.proceeds,
              lots: a.lots + r.stockLots + r.optionLots, wash: a.wash + r.washCount,
              openShares: a.openShares + (r.open.shares || 0), openOptions: a.openOptions + (r.open.options || 0),
              overall: a.overall + r.overall,
            }), { short: 0, long: 0, stockShort: 0, optionShort: 0, proceeds: 0, lots: 0, wash: 0, openShares: 0, openOptions: 0, overall: 0 })
            const thc = {
              padding: '6px 10px', fontSize: '11px', fontWeight: 600, color: textMid,
              textTransform: 'uppercase', letterSpacing: '0.04em', whiteSpace: 'nowrap',
              borderBottom: `1px solid ${isDark ? '#334155' : '#e2e8f0'}`,
            }
            const tdc = { padding: '5px 10px', fontSize: '13px', color: text, fontVariantNumeric: 'tabular-nums' }
            const foot = { ...tdc, fontWeight: 700, borderTop: `2px solid ${isDark ? '#334155' : '#e2e8f0'}` }
            return (
              <div style={box}>
                <h2 style={sectionTitle}>🧾 Realized by Ticker ({activeYear})</h2>
                <div style={{ fontSize: '12px', color: textMid, marginBottom: '10px' }}>
                  Options are filed under the stock they are written on. These rows add up to the
                  short-term and long-term figures above — if a total looks wrong, the ticker
                  responsible is in this table. The Open columns are what is still held, on the same
                  tax (FIFO) basis, so Realized + open is what the name has really done
                  {optionPositions.length === 0 ? ' (open options appear once the option positions have loaded)' : ''}.
                </div>
                {paperGains.length > 0 && (
                  <div style={{ fontSize: '12.5px', color: text, margin: '0 0 12px', padding: '8px 12px', borderRadius: '8px', border: '1px solid #f59e0b', background: isDark ? 'rgba(245,158,11,0.10)' : '#fffbeb' }}>
                    ⚠️ <strong>Taxable gain, overall loss:</strong> {paperGains.map((r) => `${r.ticker} (taxed on ${fmt(r.short + r.long)}, overall ${fmt(r.overall)})`).join(' · ')}.
                    {' '}The sales booked a gain against older, cheaper lots while what is still held is down by more.
                    The loss only counts for tax once those positions are closed.
                  </div>
                )}
                <div style={{ margin: '0 0 14px', padding: '10px 12px', border: `1px solid ${border}`, borderRadius: '10px', background: headerBg }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: '13px', color: text }}>🔎 Ticker tax impact</strong>
                    <input
                      value={taxTicker}
                      onChange={(e) => setTaxTicker(e.target.value.replace(/[^A-Za-z.]/g, '').slice(0, 8))}
                      placeholder="Ticker, e.g. HOOD"
                      style={{ padding: '6px 10px', borderRadius: '6px', border: `1px solid ${border}`, background: surface, color: text, fontSize: '13px', width: '150px', textTransform: 'uppercase' }}
                    />
                    {tickerQ && <button onClick={() => setTaxTicker('')} style={{ padding: '5px 10px', borderRadius: '6px', border: `1px solid ${border}`, background: surface, color: textMid, fontSize: '12px', cursor: 'pointer' }}>Clear</button>}
                    {tickerQ && <span style={{ fontSize: '11.5px', color: textMid }}>This table and the ones below are filtered to {tickerQ}.</span>}
                  </div>
                  {tickerImpact && !tickerImpact.known && (
                    <div style={{ fontSize: '13px', color: textMid, marginTop: '10px' }}>No {activeYear} sales and no open positions in {tickerQ}.</div>
                  )}
                  {tickerImpact && tickerImpact.known && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '28px', marginTop: '12px', alignItems: 'flex-start' }}>
                      <div>
                        <div style={label}>Realized in {activeYear}</div>
                        <div style={{ fontSize: '18px', fontWeight: 700, color: gain(tickerImpact.realized) }}>{fmt(tickerImpact.realized)}</div>
                        <div style={{ fontSize: '11px', color: textMid }}>
                          ST {fmt(tickerImpact.st)} · LT {fmt(tickerImpact.lt)} · {tickerImpact.lines} sale{tickerImpact.lines === 1 ? '' : 's'}
                          {tickerImpact.optionLines ? ` (${tickerImpact.optionLines} option)` : ''}{tickerImpact.washes ? ` · ${tickerImpact.washes} wash sale${tickerImpact.washes === 1 ? '' : 's'}` : ''}
                        </div>
                      </div>
                      <div>
                        <div style={label}>Its effect on your tax</div>
                        <div style={{ fontSize: '18px', fontWeight: 700, color: tickerImpact.taxFromRealized > 0 ? '#ef4444' : tickerImpact.taxFromRealized < 0 ? '#22c55e' : textMid }}>
                          {tickerImpact.taxFromRealized > 0 ? '+' : ''}{fmt(tickerImpact.taxFromRealized)}
                        </div>
                        <div style={{ fontSize: '11px', color: textMid }}>
                          {tickerImpact.taxFromRealized > 0 ? 'more' : tickerImpact.taxFromRealized < 0 ? 'less' : 'no change in'} estimated {activeYear} tax than without {tickerQ}'s sales
                        </div>
                      </div>
                      <div>
                        <div style={label}>Still open</div>
                        <div style={{ fontSize: '18px', fontWeight: 700, color: gain(tickerImpact.open) }}>{fmt(tickerImpact.open)}</div>
                        <div style={{ fontSize: '11px', color: textMid }}>
                          {tickerImpact.stock ? `${tickerImpact.stock.quantity.toLocaleString()} shares ${fmt(tickerImpact.stock.unrealized || 0)}` : 'no shares'}
                          {' · '}{tickerImpact.opts.length} option position{tickerImpact.opts.length === 1 ? '' : 's'} {fmt(round2(tickerImpact.opts.reduce((s, op) => s + (op.unrealizedPnl || 0), 0)))}
                        </div>
                      </div>
                      {(tickerImpact.stock || tickerImpact.opts.length > 0) && (
                        <div>
                          <div style={label}>If you closed it all today</div>
                          <div style={{ fontSize: '18px', fontWeight: 700, color: tickerImpact.taxIfClosed > 0 ? '#ef4444' : tickerImpact.taxIfClosed < 0 ? '#22c55e' : textMid }}>
                            {tickerImpact.taxIfClosed > 0 ? '+' : ''}{fmt(tickerImpact.taxIfClosed)} tax
                          </div>
                          <button onClick={selectTickerInWhatIf} style={{ marginTop: '4px', padding: '4px 10px', borderRadius: '6px', border: 'none', background: '#667eea', color: '#fff', fontSize: '11.5px', fontWeight: 600, cursor: 'pointer' }}>
                            Tick all {tickerQ} below
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {(() => {
                  // Gains right, losses left, off a single zero line. A pie was
                  // the instinct, but a pie cannot draw a loss and would read
                  // $19k as a whole rather than a net of both directions.
                  const GAIN = '#15803d'
                  const LOSS = '#dc2626'
                  const ink = isDark ? '#e2e8f0' : '#0f172a'
                  const grid = isDark ? '#334155' : '#e2e8f0'
                  const top = rows.slice(0, 12)
                  const rest = rows.slice(12)
                  const data = [
                    ...top.map((r) => ({ ticker: r.ticker, value: r.short, row: r })),
                    ...(rest.length
                      ? [{
                          ticker: `Other (${rest.length})`,
                          value: Math.round(rest.reduce((s, r) => s + r.short, 0) * 100) / 100,
                          row: null,
                        }]
                      : []),
                  ].reverse() // Recharts draws the first row at the bottom
                  if (data.every((d) => !d.value)) return null
                  const tip = (props) => {
                    const { x, y, width, height, value } = props
                    const neg = value < 0
                    return (
                      <text
                        x={neg ? x - 6 : x + width + 6}
                        y={y + height / 2}
                        textAnchor={neg ? 'end' : 'start'}
                        dominantBaseline="central"
                        fontSize={11}
                        fill={ink}
                      >
                        {fmt(value)}
                      </text>
                    )
                  }
                  return (
                    <div style={{ marginBottom: '14px' }}>
                      <div style={{ display: 'flex', gap: '14px', alignItems: 'center', fontSize: '11px', color: textMid, marginBottom: '6px' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                          <span style={{ width: 10, height: 10, borderRadius: 2, background: GAIN }} /> gain
                        </span>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                          <span style={{ width: 10, height: 10, borderRadius: 2, background: LOSS }} /> loss
                        </span>
                        <span>short-term realized, by ticker</span>
                      </div>
                      <div style={{ width: '100%', height: `${Math.max(160, data.length * 28 + 40)}px` }}>
                        <ResponsiveContainer>
                          <BarChart data={data} layout="vertical" margin={{ top: 4, right: 64, bottom: 4, left: 8 }}>
                            <CartesianGrid horizontal={false} stroke={grid} strokeWidth={1} />
                            <XAxis type="number" tickFormatter={(v) => fmt(v)} tick={{ fontSize: 10, fill: textMid }} stroke={grid} />
                            <YAxis type="category" dataKey="ticker" width={62} tick={{ fontSize: 11, fill: ink }} stroke={grid} />
                            <Tooltip
                              cursor={{ fill: isDark ? 'rgba(148,163,184,0.08)' : 'rgba(15,23,42,0.05)' }}
                              content={({ active, payload }) => {
                                if (!active || !payload?.length) return null
                                const d = payload[0].payload
                                const r = d.row
                                return (
                                  <div style={{
                                    background: isDark ? '#0f172a' : '#fff', border: `1px solid ${grid}`,
                                    borderRadius: '6px', padding: '6px 8px', fontSize: '12px', color: textMid,
                                  }}>
                                    <div style={{ fontWeight: 700, color: ink }}>{d.ticker} {fmt(d.value)}</div>
                                    {r && (
                                      <>
                                        <div>shares {fmt(r.stockShort)} · options {fmt(r.optionShort)}</div>
                                        <div>{r.stockLots + r.optionLots} lots · proceeds {fmt(r.proceeds)}</div>
                                        {r.long !== 0 && <div>long-term {fmt(r.long)}</div>}
                                        {r.washCount > 0 && <div style={{ color: '#f59e0b' }}>{r.washCount} wash-sale flagged</div>}
                                      </>
                                    )}
                                  </div>
                                )
                              }}
                            />
                            <ReferenceLine x={0} stroke={ink} strokeWidth={1} />
                            <Bar dataKey="value" barSize={16} radius={[4, 4, 4, 4]} isAnimationActive={false}>
                              {data.map((d, i) => (
                                <Cell key={i} fill={d.value >= 0 ? GAIN : LOSS} />
                              ))}
                              <LabelList dataKey="value" content={tip} />
                            </Bar>
                          </BarChart>
                        </ResponsiveContainer>
                      </div>
                    </div>
                  )
                })()}

                <div style={{ overflowX: 'auto', maxHeight: '460px', overflowY: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                    <thead>
                      <tr>
                        <th style={{ ...thc, textAlign: 'left' }}>Ticker</th>
                        <th style={{ ...thc, textAlign: 'right' }}>Short-term</th>
                        <th style={{ ...thc, textAlign: 'right' }}>— shares</th>
                        <th style={{ ...thc, textAlign: 'right' }}>— options</th>
                        <th style={{ ...thc, textAlign: 'right' }}>Long-term</th>
                        <th style={{ ...thc, textAlign: 'right' }}>Lots</th>
                        <th style={{ ...thc, textAlign: 'right' }}>Proceeds</th>
                        <th style={{ ...thc, textAlign: 'right' }}>Wash</th>
                        <th style={{ ...thc, textAlign: 'right' }}>Open shares</th>
                        <th style={{ ...thc, textAlign: 'right' }}>Open options</th>
                        <th style={{ ...thc, textAlign: 'right' }}>Realized + open</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.filter((r) => !tickerQ || r.ticker === tickerQ).map((r) => (
                        <tr key={r.ticker}>
                          <td style={{ ...tdc, fontWeight: 600 }}>{r.ticker}</td>
                          <td style={{ ...tdc, textAlign: 'right', fontWeight: 700, color: gain(r.short) }}>{fmt(r.short)}</td>
                          <td style={{ ...tdc, textAlign: 'right', color: r.stockShort ? gain(r.stockShort) : textMid }}>
                            {r.stockShort ? fmt(r.stockShort) : '—'}
                          </td>
                          <td style={{ ...tdc, textAlign: 'right', color: r.optionShort ? gain(r.optionShort) : textMid }}>
                            {r.optionShort ? fmt(r.optionShort) : '—'}
                          </td>
                          <td style={{ ...tdc, textAlign: 'right', color: r.long ? gain(r.long) : textMid }}>
                            {r.long ? fmt(r.long) : '—'}
                          </td>
                          <td style={{ ...tdc, textAlign: 'right', color: textMid, fontSize: '12px' }}>
                            {r.stockLots + r.optionLots}
                            {r.optionLots > 0 && <span style={{ fontSize: '10px' }}> ({r.optionLots} opt)</span>}
                          </td>
                          <td style={{ ...tdc, textAlign: 'right', color: textMid }}>{fmt(r.proceeds)}</td>
                          <td style={{ ...tdc, textAlign: 'right', color: r.washCount ? '#f59e0b' : textMid, fontSize: '12px' }}>
                            {r.washCount || '—'}
                          </td>
                          <td style={{ ...tdc, textAlign: 'right', color: r.open.shares ? gain(r.open.shares) : textMid }}>
                            {r.open.shares != null ? fmt(r.open.shares) : '—'}
                          </td>
                          <td style={{ ...tdc, textAlign: 'right', color: r.open.options ? gain(r.open.options) : textMid }}>
                            {r.open.options != null ? fmt(r.open.options) : '—'}
                          </td>
                          <td style={{ ...tdc, textAlign: 'right', fontWeight: 700, color: gain(r.overall), background: r.paperGain ? (isDark ? 'rgba(245,158,11,0.15)' : '#fef3c7') : undefined }}
                            title={r.paperGain ? 'Taxed on a gain, but down overall once what is still open is counted' : undefined}>
                            {fmt(r.overall)}{r.paperGain ? ' ⚠️' : ''}
                          </td>
                        </tr>
                      ))}
                      <tr>
                        <td style={foot}>{tickerQ ? 'Total, all tickers' : 'Total'}</td>
                        <td style={{ ...foot, textAlign: 'right', color: gain(tot.short) }}>{fmt(tot.short)}</td>
                        <td style={{ ...foot, textAlign: 'right', color: gain(tot.stockShort) }}>{fmt(tot.stockShort)}</td>
                        <td style={{ ...foot, textAlign: 'right', color: gain(tot.optionShort) }}>{fmt(tot.optionShort)}</td>
                        <td style={{ ...foot, textAlign: 'right', color: gain(tot.long) }}>{fmt(tot.long)}</td>
                        <td style={{ ...foot, textAlign: 'right', color: textMid }}>{tot.lots}</td>
                        <td style={{ ...foot, textAlign: 'right', color: textMid }}>{fmt(tot.proceeds)}</td>
                        <td style={{ ...foot, textAlign: 'right', color: textMid }}>{tot.wash || '—'}</td>
                        <td style={{ ...foot, textAlign: 'right', color: gain(tot.openShares) }}>{fmt(tot.openShares)}</td>
                        <td style={{ ...foot, textAlign: 'right', color: gain(tot.openOptions) }}>{fmt(tot.openOptions)}</td>
                        <td style={{ ...foot, textAlign: 'right', color: gain(tot.overall) }}>{fmt(tot.overall)}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                {summary.unreconciled?.length > 0 && (
                  <div style={{ fontSize: '12px', color: '#f59e0b', marginTop: '10px' }}>
                    {summary.unreconciled.length} sale{summary.unreconciled.length === 1 ? '' : 's'} with no
                    matching buy at the same broker ({fmt(summary.unreconciledProceeds)} of proceeds) are NOT in
                    these totals — usually shares transferred in, whose cost basis lives in the other broker's history.
                  </div>
                )}
              </div>
            )
          })()}

          {/* Wash-sale planner: which losses land this year vs next */}
          {!fromPositions && hasTrades && (
            <WashSalePlanner
              trades={taxTrades}
              year={activeYear}
              optionByTicker={Object.fromEntries(summarizeBySymbol(summary).map((r) => [r.ticker, round2(r.optionShort + r.optionLong)]))}
              rawStockTotal={round2(summary.stockRealized.reduce((a, r) => a + (r.gain || 0), 0))}
              styles={{ box, sectionTitle, text, textMid, border, headerBg, isDark, gain }}
            />
          )}

          {/* Tax planning + estimate */}
          <div style={box}>
            <h2 style={sectionTitle}>📐 Tax Planning &amp; Estimate</h2>
            {fromPositions && (
              <div style={{ fontSize: '12px', color: textMid, marginBottom: '12px' }}>
                Without purchase dates, all realized gains are treated as short-term (ordinary rate) here — a conservative estimate. Upload your CSV to split long-term gains at the lower rate.
              </div>
            )}
            <div style={{ display: 'flex', gap: '24px', flexWrap: 'wrap', alignItems: 'flex-start' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', flex: '1 1 240px', minWidth: 0 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
                  <span style={label}>Ordinary income rate (short-term, interest)</span>
                  <div><input type="number" value={plan.ordinaryRate} onChange={(e) => savePlan({ ...plan, ordinaryRate: e.target.value })} style={{ ...input, width: '64px' }} />%</div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
                  <span style={label}>Long-term capital gains rate</span>
                  <div><input type="number" value={plan.longTermRate} onChange={(e) => savePlan({ ...plan, longTermRate: e.target.value })} style={{ ...input, width: '64px' }} />%</div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
                  <span style={label}>Extra withholding (W-2, quarterly est.)</span>
                  <div>$<input type="number" value={plan.extraWithholding} onChange={(e) => savePlan({ ...plan, extraWithholding: e.target.value })} style={{ ...input, width: '90px' }} /></div>
                </div>
                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', ...label, cursor: 'pointer' }}>
                  <input type="checkbox" checked={plan.dividendsQualified} onChange={(e) => savePlan({ ...plan, dividendsQualified: e.target.checked })} />
                  Treat dividends as qualified (long-term rate)
                </label>
              </div>

              <div style={{ flex: '1 1 320px', minWidth: 0, overflowX: 'auto' }}>
                <table style={{ width: '100%', minWidth: '300px', borderCollapse: 'collapse', fontSize: '13px', tableLayout: 'fixed' }}>
                  <colgroup>
                    <col />
                    <col style={{ width: '120px' }} />
                  </colgroup>
                  <tbody>
                    <EstRow label="Net short-term gain/loss" value={fmt(tax.netShort)} color={gain(tax.netShort)} {...{ td: etd, tdLeft: etdLeft }} />
                    <EstRow label="Net long-term gain/loss" value={fmt(tax.netLong)} color={gain(tax.netLong)} {...{ td: etd, tdLeft: etdLeft }} />
                    <EstRow label="Net capital gain/loss" value={fmt(tax.netCapital)} color={gain(tax.netCapital)} {...{ td: etd, tdLeft: etdLeft }} />
                    {tax.capitalLossOffset > 0 && (
                      <EstRow label="Loss applied vs ordinary income (max $3k)" value={`-${fmt(tax.capitalLossOffset)}`} color={textMid} {...{ td: etd, tdLeft: etdLeft }} />
                    )}
                    {tax.capitalLossCarryover > 0 && (
                      <EstRow label="Capital loss carried to next year" value={fmt(tax.capitalLossCarryover)} color={textMid} {...{ td: etd, tdLeft: etdLeft }} />
                    )}
                    <EstRow label={`Ordinary-rate tax (${plan.ordinaryRate}%)`} value={fmt(tax.ordinaryTax)} color={text} {...{ td: etd, tdLeft: etdLeft }} />
                    <EstRow label={`Preferential-rate tax (${plan.longTermRate}%)`} value={fmt(tax.preferentialTax)} color={text} {...{ td: etd, tdLeft: etdLeft }} />
                    <tr>
                      <td style={{ ...etdLeft, fontWeight: 700, borderTop: `2px solid ${border}` }}>Estimated tax liability</td>
                      <td style={{ ...etd, fontWeight: 700, fontSize: '15px', borderTop: `2px solid ${border}` }}>{fmt(tax.estimatedTax)}</td>
                    </tr>
                    <tr>
                      <td style={etdLeft}>Total withheld</td>
                      <td style={etd}>{fmt(totalWithholding)}</td>
                    </tr>
                    <tr>
                      <td style={{ ...etdLeft, fontWeight: 700 }}>{tax.balance > 0 ? 'Estimated balance due' : 'Estimated refund'}</td>
                      <td style={{ ...etd, fontWeight: 700, fontSize: '15px', color: tax.balance > 0 ? '#ef4444' : '#22c55e' }}>{fmt(Math.abs(tax.balance))}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* Planning insights */}
          {(harvestCandidates.length > 0 || nearLongTerm.length > 0 || summary.washSales.length > 0) && (
            <div style={box}>
              <h2 style={sectionTitle}>💡 Planning Insights</h2>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                {harvestCandidates.length > 0 && (
                  <div>
                    <div style={{ fontWeight: 600, color: text, marginBottom: '4px' }}>🍂 Tax-loss harvesting candidates</div>
                    <div style={{ fontSize: '12px', color: textMid, marginBottom: '6px' }}>
                      Open positions currently at an unrealized loss. Selling realizes the loss to offset gains (mind the 30-day wash-sale rule before rebuying).
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                      {harvestCandidates.slice(0, 12).map((o) => (
                        <span key={o.symbol} style={{ fontSize: '12px', padding: '4px 10px', borderRadius: '6px', background: isDark ? '#3f1d1d' : '#fef2f2', color: '#ef4444', fontWeight: 600 }}>
                          {o.symbol} {fmt(o.unrealized)}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {nearLongTerm.length > 0 && (
                  <div>
                    <div style={{ fontWeight: 600, color: text, marginBottom: '4px' }}>⏳ Approaching long-term treatment</div>
                    <div style={{ fontSize: '12px', color: textMid, marginBottom: '6px' }}>
                      Profitable positions close to the 1-year mark. Holding past it taxes gains at the lower long-term rate.
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                      {nearLongTerm.slice(0, 12).map((o) => (
                        <span key={o.symbol} style={{ fontSize: '12px', padding: '4px 10px', borderRadius: '6px', background: isDark ? '#1e3a2f' : '#f0fdf4', color: '#22c55e', fontWeight: 600 }}>
                          {o.symbol} · {o.daysToLongTerm}d left
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {summary.unreconciled?.length > 0 && (
                  <div style={{
                    border: '1px solid #ef4444', borderRadius: '8px', padding: '10px 12px',
                    background: isDark ? 'rgba(239,68,68,0.08)' : '#fef2f2',
                  }}>
                    <div style={{ fontWeight: 700, color: '#ef4444', marginBottom: '4px' }}>
                      ⚠️ {summary.unreconciled.length} sale{summary.unreconciled.length !== 1 ? 's' : ''} with no cost basis at that broker
                    </div>
                    <div style={{ fontSize: '12px', color: textMid, marginBottom: '6px' }}>
                      These sold more shares than the broker's own history shows being bought — the usual
                      cause is shares transferred in from another broker, whose purchase (and cost basis)
                      lives in the other account. <strong style={{ color: text }}>Their gain is excluded from
                      the totals above</strong>, so realized gains are understated by whatever basis applies
                      to {fmt(summary.unreconciledProceeds)} of proceeds. Enter the original purchase in the
                      receiving broker's history, or take these figures from your 1099-B.
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                      {summary.unreconciled.slice(0, 12).map((u, i) => (
                        <span key={`${u.symbol}-${i}`} style={{ fontSize: '12px', padding: '4px 10px', borderRadius: '6px', background: isDark ? '#3a1f1f' : '#fee2e2', color: '#ef4444', fontWeight: 600 }}>
                          {u.symbol} · {u.quantity} sh @ {u.broker}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {summary.washSales.length > 0 && (
                  <div>
                    <div style={{ fontWeight: 600, color: text, marginBottom: '4px' }}>🚫 Possible wash sales ({summary.washSales.length})</div>
                    <div style={{ fontSize: '12px', color: textMid, marginBottom: '6px' }}>
                      Losses realized where the same ticker was bought within 30 days — the IRS may disallow ~{fmt(summary.washSaleDisallowed)} of these losses. Verify against your 1099-B.
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                      {[...new Set(summary.washSales.map((w) => w.symbol))].slice(0, 12).map((s) => (
                        <span key={s} style={{ fontSize: '12px', padding: '4px 10px', borderRadius: '6px', background: isDark ? '#3a2f1a' : '#fffbeb', color: '#f59e0b', fontWeight: 600 }}>{s}</span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Cost basis of open positions + sell-simulation what-if */}
          <div style={box}>
            <h2 style={sectionTitle}>📦 Cost Basis — Open Positions ({openWithMarket.length})</h2>
            <div style={{ fontSize: '12px', color: textMid, marginBottom: '10px' }}>
              Total open cost basis: <strong style={{ color: text }}>{fmt(openCostBasisShown)}</strong> (FIFO).
              {sellable.length > 0 && <> Tick a position's box to simulate <strong style={{ color: text }}>selling it today</strong> and see how your estimated tax changes.</>}
            </div>

            {/* What-if result banner */}
            {whatIf && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '18px', alignItems: 'center', justifyContent: 'space-between', background: isDark ? '#152033' : '#eff6ff', border: `1px solid ${isDark ? '#1e3a5f' : '#bfdbfe'}`, borderRadius: '10px', padding: '12px 16px', marginBottom: '12px' }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '18px', alignItems: 'center' }}>
                  <div>
                    <div style={label}>Closing {whatIf.count} position{whatIf.count > 1 ? 's' : ''} realizes</div>
                    <div style={{ fontSize: '18px', fontWeight: 700, color: gain(whatIf.addTotal) }}>{fmt(whatIf.addTotal)}</div>
                    <div style={{ fontSize: '11px', color: textMid }}>ST {fmt(whatIf.addShort)} · LT {fmt(whatIf.addLong)}{whatIf.pickedOptions.length > 0 ? ` · ${whatIf.pickedOptions.length} option${whatIf.pickedOptions.length > 1 ? 's' : ''}` : ''}</div>
                  </div>
                  <div style={{ fontSize: '20px', color: textMid }}>→</div>
                  <div>
                    <div style={label}>Est. tax liability</div>
                    <div style={{ fontSize: '15px', color: text }}>
                      {fmt(tax.estimatedTax)} <span style={{ color: textMid }}>→</span> <strong>{fmt(whatIf.simTax.estimatedTax)}</strong>
                    </div>
                    <div style={{ fontSize: '13px', fontWeight: 700, color: whatIf.deltaTax > 0 ? '#ef4444' : whatIf.deltaTax < 0 ? '#22c55e' : textMid }}>
                      {whatIf.deltaTax > 0 ? '+' : ''}{fmt(whatIf.deltaTax)} tax {whatIf.deltaTax > 0 ? 'more' : whatIf.deltaTax < 0 ? 'less' : ''}
                    </div>
                  </div>
                  <div>
                    <div style={label}>{whatIf.simTax.balance > 0 ? 'Balance due' : 'Refund'}</div>
                    <div style={{ fontSize: '15px', fontWeight: 700, color: whatIf.simTax.balance > 0 ? '#ef4444' : '#22c55e' }}>{fmt(Math.abs(whatIf.simTax.balance))}</div>
                  </div>
                </div>
                <button onClick={clearWhatIf} style={{ padding: '6px 12px', borderRadius: '6px', border: `1px solid ${border}`, background: surface, color: textMid, fontSize: '12px', cursor: 'pointer' }}>Clear selection</button>
              </div>
            )}

            {!stockLoaded ? (
              <div style={{ color: textMid, fontSize: '13px' }}>Loading open positions…</div>
            ) : openWithMarket.length === 0 ? (
              <div style={{ color: textMid, fontSize: '13px' }}>No open stock positions.</div>
            ) : (
              <div style={{ overflowX: 'auto', border: `1px solid ${border}`, borderRadius: '10px' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', background: surface }}>
                  <thead>
                    <tr>
                      <th style={{ ...th, textAlign: 'center', width: '44px' }} title="Simulate selling this position today">Sell?</th>
                      <th style={th} title="How many shares to sell. Ticking fills in the whole position; change it to sell part.">Shares to sell</th>
                      <th style={thLeft}>Symbol</th>
                      <th style={th}>Shares</th>
                      <th style={th}>Avg Cost</th>
                      <th style={th}>Cost Basis</th>
                      <th style={th}>Price</th>
                      <th style={th}>Market Value</th>
                      <th style={th}>Unrealized</th>
                      <th style={th}>Held Since</th>
                      <th style={th}>Term Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {openWithMarket.filter((o) => matchesTicker(o.symbol)).map((o) => {
                      const checked = sellQty[o.symbol] != null
                      const canSell = o.unrealized != null
                      return (
                        <tr key={o.symbol} style={checked ? { background: isDark ? '#152033' : '#eff6ff' } : undefined}>
                          <td style={{ ...td, textAlign: 'center' }}>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!canSell}
                              onChange={() => toggleSell(o)}
                              style={{ cursor: canSell ? 'pointer' : 'not-allowed' }}
                              title={canSell ? 'Simulate selling this position today' : 'No current price — cannot simulate'}
                            />
                          </td>
                          <td style={td}>
                            {checked ? (
                              <input
                                type="number" min={0} max={o.quantity} step="any"
                                value={sellQty[o.symbol]}
                                onChange={(e) => setSellQty((p) => ({ ...p, [o.symbol]: clampQty(e.target.value, o.quantity) }))}
                                style={{ width: '76px', padding: '3px 6px', borderRadius: '5px', border: `1px solid ${border}`, background: surface, color: text, fontSize: '12.5px', textAlign: 'right' }}
                                title={`Up to ${o.quantity.toLocaleString()} shares`}
                              />
                            ) : <span style={{ color: textMid }}>—</span>}
                          </td>
                          <td style={tdLeft}>{o.symbol}</td>
                          <td style={td}>{o.quantity.toLocaleString()}</td>
                          <td style={td}>{fmt(o.avgCost)}</td>
                          <td style={td}>{fmt(o.costBasis)}</td>
                          <td style={td}>{o.price > 0 ? fmt(o.price) : '—'}</td>
                          <td style={td}>{o.marketValue != null ? fmt(o.marketValue) : '—'}</td>
                          <td style={{ ...td, color: gain(o.unrealized), fontWeight: 600 }}>{o.unrealized != null ? fmt(o.unrealized) : '—'}</td>
                          <td style={td}>{fmtDate(o.earliestDate)}</td>
                          <td style={{ ...td, textAlign: 'right' }}>
                            {o.daysToLongTerm == null ? (
                              <span style={{ color: textMid }}>—</span>
                            ) : o.daysToLongTerm > 0 ? (
                              <span style={{ color: '#3b82f6' }}>{o.daysToLongTerm}d to long-term</span>
                            ) : (
                              <span style={{ color: '#8b5cf6' }}>Long-term ✓</span>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {sellable.length > 0 && (
              <div style={{ fontSize: '11px', color: textMid, marginTop: '8px' }}>
                Simulated sales use each position's <em>earliest</em> lot to decide short- vs long-term, so mixed-age holdings are approximated.
                Selling part of a position realizes that share of the gain at your average cost; a broker selling first-in-first-out would take the oldest shares, whose gain can differ.
                Gains are added to your {activeYear} realized totals for the estimate above.
              </div>
            )}
          </div>

          {/* Open OPTIONS — close simulation (short calls, etc.) */}
          <div style={box}>
            <h2 style={sectionTitle}>⚙️ {showAllOptions ? 'Open Options' : 'Short Calls'} — Close Simulation {shownOptions.length > 0 ? `(${shownOptions.length})` : ''}</h2>
            <div style={{ fontSize: '12px', color: textMid, marginBottom: '10px', display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'center' }}>
              <span style={{ flex: 1, minWidth: '260px' }}>
                Closing an option realizes its mark-to-market P&L as a <strong>short-term</strong> gain/loss. A <strong>losing short call</strong> bought back realizes a loss that offsets your realized gains — tick a contract to fold it into the estimate above, and change the number to close only some.
              </span>
              <label style={{ display: 'flex', alignItems: 'center', gap: '5px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                <input type="checkbox" checked={showAllOptions} onChange={(e) => setShowAllOptions(e.target.checked)} />
                Show puts and bought calls too ({optionPositions.filter((op) => !isShortCall(op)).length})
              </label>
            </div>
            {optionsLoading ? (
              <div style={{ color: textMid, fontSize: '13px', padding: '10px 0' }}>Loading open options…</div>
            ) : optionsError ? (
              <div style={{ color: '#ef4444', fontSize: '13px' }}>{optionsError}</div>
            ) : shownOptions.length === 0 ? (
              <div style={{ color: textMid, fontSize: '13px' }}>
                {optionPositions.length === 0 ? 'No open option positions.' : `No open ${showAllOptions ? 'options' : 'short calls'}${tickerQ ? ` in ${tickerQ}` : ''}.`}
              </div>
            ) : (
              <div style={{ overflowX: 'auto', border: `1px solid ${border}`, borderRadius: '10px' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', background: surface }}>
                  <thead>
                    <tr>
                      <th style={{ ...th, textAlign: 'center', width: '44px' }} title="Simulate closing this contract today">Close?</th>
                      <th style={th} title="How many contracts to close. Ticking fills in all of them; change it to close some.">Contracts to close</th>
                      <th style={thLeft}>Contract</th>
                      <th style={th}>Side</th>
                      <th style={th}>Qty</th>
                      <th style={th}>Avg Cost</th>
                      <th style={th}>Mark</th>
                      <th style={th}>Close P&L</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...shownOptions]
                      .sort((a, b) => (a.unrealizedPnl ?? 1e12) - (b.unrealizedPnl ?? 1e12))
                      .map((op) => {
                        const checked = optQty[op.symbol] != null
                        const canClose = op.unrealizedPnl != null
                        const typeLabel = op.optionType === 'call' ? 'Call' : 'Put'
                        return (
                          <tr key={op.symbol} style={checked ? { background: isDark ? '#152033' : '#eff6ff' } : undefined}>
                            <td style={{ ...td, textAlign: 'center' }}>
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={!canClose}
                                onChange={() => toggleOption(op)}
                                style={{ cursor: canClose ? 'pointer' : 'not-allowed' }}
                                title={canClose ? 'Simulate closing this contract today' : 'No current mark — cannot simulate'}
                              />
                            </td>
                            <td style={td}>
                              {checked ? (
                                <input
                                  type="number" min={0} max={op.openContracts} step={1}
                                  value={optQty[op.symbol]}
                                  onChange={(e) => setOptQty((p) => ({ ...p, [op.symbol]: Math.round(clampQty(e.target.value, op.openContracts)) }))}
                                  style={{ width: '60px', padding: '3px 6px', borderRadius: '5px', border: `1px solid ${border}`, background: surface, color: text, fontSize: '12.5px', textAlign: 'right' }}
                                  title={`Up to ${op.openContracts} contracts`}
                                />
                              ) : <span style={{ color: textMid }}>—</span>}
                            </td>
                            <td style={tdLeft}>{op.ticker} ${op.strike} {typeLabel} {op.expiry ? `${op.expiry.slice(5, 7)}/${op.expiry.slice(8, 10)}/${op.expiry.slice(2, 4)}` : ''}</td>
                            <td style={{ ...td, color: op.isLong ? '#3b82f6' : '#f59e0b', fontWeight: 600 }}>{op.isLong ? 'Long' : 'Short'}</td>
                            <td style={td}>{op.openContracts}</td>
                            <td style={td}>{fmt(op.avgCostPerContract)}</td>
                            <td style={td}>{op.markPrice > 0 ? fmt(op.markPrice) : '—'}</td>
                            <td style={{ ...td, color: gain(op.unrealizedPnl), fontWeight: 600 }}>{op.unrealizedPnl != null ? fmt(op.unrealizedPnl) : '—'}</td>
                          </tr>
                        )
                      })}
                  </tbody>
                </table>
              </div>
            )}
            <div style={{ fontSize: '11px', color: textMid, marginTop: '8px' }}>
              Option marks come from the live options feed (short-call marks may be a Black–Scholes estimate when no quote is available). Closing P&L is treated as short-term. ⚠️ Rolling into a substantially-identical call can trigger a <strong>wash sale</strong>, and covered-call/straddle rules can defer losses — verify before acting.
            </div>
          </div>

          {/* Realized gains detail */}
          <div style={box}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <h2 style={{ ...sectionTitle, marginBottom: 0 }}>📄 Realized Gains Detail — {activeYear}{tickerQ ? ` · ${tickerQ}` : ''} ({allRealized.length})</h2>
              {has1099B && (
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button onClick={printConsolidated1099} style={{ padding: '7px 14px', borderRadius: '6px', border: 'none', background: '#667eea', color: '#fff', fontSize: '13px', fontWeight: 600, cursor: 'pointer' }} title="Open an unofficial Consolidated 1099 (1099-B + DIV + INT) you can save as PDF">
                    🧾 Consolidated 1099 (PDF)
                  </button>
                  <button onClick={download1099Bcsv} style={{ padding: '7px 14px', borderRadius: '6px', border: `1px solid ${border}`, background: surface, color: text, fontSize: '13px', fontWeight: 600, cursor: 'pointer' }} title="Download a 1099-B / 8949 worksheet as CSV for tax software">
                    ⬇️ 1099-B (CSV)
                  </button>
                </div>
              )}
            </div>
            <div style={{ fontSize: '12px', color: textMid, margin: '8px 0 10px' }}>These are the lot-level lines that make up your Form 8949 / Schedule D. The 1099-B buttons generate an informational worksheet (not an official IRS 1099-B) from this data.</div>
            {summary.allRealized.length === 0 ? (
              <div style={{ color: textMid, fontSize: '13px' }}>
                {fromPositions
                  ? `Per-lot detail isn't available from Positions data. Upload your full trade-history CSV to see every 8949/Schedule D line.`
                  : `No closed positions in ${activeYear}.`}
              </div>
            ) : (
              <div style={{ overflowX: 'auto', maxHeight: '420px', overflowY: 'auto', border: `1px solid ${border}`, borderRadius: '10px' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', background: surface }}>
                  <thead>
                    <tr>
                      <th style={{ ...thLeft, position: 'sticky', top: 0 }}>Symbol</th>
                      <th style={{ ...th, position: 'sticky', top: 0 }}>Qty</th>
                      <th style={{ ...th, position: 'sticky', top: 0 }}>Acquired</th>
                      <th style={{ ...th, position: 'sticky', top: 0 }}>Sold</th>
                      <th style={{ ...th, position: 'sticky', top: 0 }}>Proceeds</th>
                      <th style={{ ...th, position: 'sticky', top: 0 }}>Cost Basis</th>
                      <th style={{ ...th, position: 'sticky', top: 0 }}>Gain/Loss</th>
                      <th style={{ ...th, position: 'sticky', top: 0 }}>Term</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRealized.map((r, i) => (
                      <tr key={i}>
                        <td style={{ ...tdLeft, maxWidth: '240px', overflow: 'hidden', textOverflow: 'ellipsis' }} title={r.symbol}>
                          {r.type === 'option' ? '⚙️ ' : ''}{r.symbol}
                        </td>
                        <td style={td}>{r.quantity}</td>
                        <td style={td}>{fmtDate(r.buyDate)}</td>
                        <td style={td}>{fmtDate(r.sellDate)}</td>
                        <td style={td}>{fmt(r.proceeds)}</td>
                        <td style={td}>{fmt(r.costBasis)}</td>
                        <td style={{ ...td, color: gain(r.gain), fontWeight: 600 }}>
                          {fmt(r.gain)}{r.washSale ? ' 🚫' : ''}
                        </td>
                        <td style={{ ...td, textAlign: 'right' }}>
                          <span style={{ fontSize: '11px', fontWeight: 600, padding: '2px 8px', borderRadius: '4px', background: r.term === 'long' ? (isDark ? '#2e1e47' : '#f3e8ff') : (isDark ? '#1e2f47' : '#eff6ff'), color: r.term === 'long' ? '#8b5cf6' : '#3b82f6' }}>
                            {r.term === 'long' ? 'Long' : 'Short'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td style={{ ...tdLeft, fontWeight: 700, background: headerBg }} colSpan={4}>{tickerQ ? `${tickerQ} total` : 'Total'}</td>
                      <td style={{ ...td, fontWeight: 700, background: headerBg }}>{fmt(tickerQ ? round2(allRealized.reduce((a, r) => a + (r.proceeds || 0), 0)) : summary.totalProceeds)}</td>
                      <td style={{ ...td, fontWeight: 700, background: headerBg }}>{fmt(tickerQ ? round2(allRealized.reduce((a, r) => a + (r.costBasis || 0), 0)) : summary.totalCostBasis)}</td>
                      <td style={{ ...td, fontWeight: 700, color: gain(tickerQ ? tickerImpact?.realized : summary.totalRealizedGain), background: headerBg }}>{fmt(tickerQ ? round2(allRealized.reduce((a, r) => a + (r.gain || 0), 0)) : summary.totalRealizedGain)}</td>
                      <td style={{ ...td, background: headerBg }}></td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
            {allRealized.length > detailLimit && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '12px', marginTop: '12px', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '12px', color: textMid }}>
                  Showing {visibleRealized.length.toLocaleString()} of {allRealized.length.toLocaleString()} lines (capped for smooth scrolling — export for the full list)
                </span>
                <button
                  onClick={() => setDetailLimit((n) => n + 500)}
                  style={{ padding: '6px 14px', borderRadius: '6px', border: `1px solid ${border}`, background: surface, color: text, fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}
                >
                  Show 500 more
                </button>
                <button
                  onClick={() => setDetailLimit(allRealized.length)}
                  style={{ padding: '6px 14px', borderRadius: '6px', border: `1px solid ${border}`, background: surface, color: textMid, fontSize: '12px', cursor: 'pointer' }}
                >
                  Show all ({allRealized.length.toLocaleString()})
                </button>
              </div>
            )}
          </div>

          {/* Withholding */}
          <div style={box}>
            <h2 style={sectionTitle}>💵 YTD Withholding</h2>
            <div style={{ display: 'flex', gap: '30px', flexWrap: 'wrap', fontSize: '13px' }}>
              <div>
                <div style={label}>Detected in CSV</div>
                <div style={{ fontSize: '18px', fontWeight: 700, color: text }}>{fmt(summary.withholding)}</div>
                <div style={{ fontSize: '11px', color: textMid }}>backup / foreign tax entries</div>
              </div>
              <div>
                <div style={label}>Manually entered</div>
                <div style={{ fontSize: '18px', fontWeight: 700, color: text }}>{fmt(parseFloat(plan.extraWithholding) || 0)}</div>
                <div style={{ fontSize: '11px', color: textMid }}>edit in Planning above</div>
              </div>
              <div>
                <div style={label}>Total withheld</div>
                <div style={{ fontSize: '18px', fontWeight: 700, color: '#3b82f6' }}>{fmt(totalWithholding)}</div>
                <div style={{ fontSize: '11px', color: textMid }}>applied to the estimate</div>
              </div>
            </div>
            {summary.withholding === 0 && (
              <div style={{ fontSize: '12px', color: textMid, marginTop: '10px' }}>
                No withholding found in the CSV (Robinhood brokerage accounts usually have none unless backup withholding applies). Add W-2 or quarterly estimated payments in the Planning section for a full picture.
              </div>
            )}
          </div>

          {/* Tax forms checklist */}
          <div style={box}>
            <h2 style={sectionTitle}>🗂️ Tax Forms for This Account</h2>
            <div style={{ fontSize: '12px', color: textMid, marginBottom: '12px' }}>
              Your broker issues 1099-series forms; you file the 8949/Schedule D/B. Status reflects what your loaded activity suggests.
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: '12px' }}>
              {forms.map((f) => {
                const c = f.status === 'likely' ? '#22c55e' : f.status === 'possible' ? '#f59e0b' : '#94a3b8'
                const badgeBg = f.status === 'likely' ? (isDark ? '#1e3a2f' : '#f0fdf4') : f.status === 'possible' ? (isDark ? '#3a2f1a' : '#fffbeb') : (isDark ? '#252d3d' : '#f1f5f9')
                const badgeText = f.status === 'likely' ? 'Likely applies' : f.status === 'possible' ? 'If applicable' : 'Not indicated'
                return (
                  <div key={f.form} style={{ border: `1px solid ${border}`, borderLeft: `3px solid ${c}`, borderRadius: '8px', padding: '12px 14px', background: surface }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
                      <span style={{ fontWeight: 700, color: text, fontSize: '14px' }}>{f.form}</span>
                      <span style={{ fontSize: '10px', fontWeight: 600, padding: '2px 8px', borderRadius: '10px', background: badgeBg, color: c, whiteSpace: 'nowrap' }}>{badgeText}</span>
                    </div>
                    <div style={{ fontSize: '12px', fontWeight: 600, color: textMid, marginBottom: '4px' }}>{f.title}</div>
                    <div style={{ fontSize: '12px', color: textMid, lineHeight: 1.45 }}>{f.desc}</div>
                    <div style={{ fontSize: '11px', color: textMid, marginTop: '6px', fontStyle: 'italic' }}>Applies when: {f.condition}</div>
                  </div>
                )
              })}
            </div>
          </div>
        </>
      )}
    </div>
  )
}

function EstRow({ label, value, color, td, tdLeft }) {
  return (
    <tr>
      <td style={tdLeft}>{label}</td>
      <td style={{ ...td, color }}>{value}</td>
    </tr>
  )
}
