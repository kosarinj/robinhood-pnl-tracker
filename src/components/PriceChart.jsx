import React, { useState, useEffect, useMemo } from 'react'
import {
  ComposedChart,
  Line,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
  Scatter,
  ReferenceLine,
  ReferenceDot
} from 'recharts'
import { fetchHistoricalPrices } from '../utils/yahooFinance'
import { addIndicators } from '../utils/technicalIndicators'
import BounceBox from './BounceBox'
import { analyzeStructure, describeStructure, splitLiveBar, etDay } from '../utils/swingStructure'
import { socketService } from '../services/socketService'
import { getPref } from '../services/prefs'

// The P&L overlays: what the position was worth each day, rebuilt on the
// server from the trades (/api/position-history), on the same period as the
// Options YTD panel. Drawn on their own axis on the right.
const PNL_SERIES = [
  { key: 'optionsTotal', label: 'Options Total', color: '#7c3aed' },
  { key: 'openPnl', label: 'Open P&L', color: '#f59e0b' },
  { key: 'netPlusOpen', label: 'Net + Open', color: '#16a34a' },
]
// As-of rows for past days don't change; keep them for the session so
// reopening a chart is instant.
const asOfCache = new Map()
const SWING_TONE = {
  bottom: { fg: '#15803d', bg: '#f0fdf4' },
  top: { fg: '#b91c1c', bg: '#fef2f2' },
  forming: { fg: '#92400e', bg: '#fffbeb' },
  trend: { fg: '#475569', bg: '#f8fafc' },
}
const money = (v) => `${v < 0 ? '−' : ''}$${Math.abs(Math.round(v)).toLocaleString('en-US')}`

function PriceChart({ symbol, trades, onClose, useServer = false, connected = false, broker = 'all' }) {
  const [priceData, setPriceData] = useState([])
  const [rawData, setRawData] = useState([]) // Store raw data separately
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [chartReady, setChartReady] = useState(false)
  const [supportResistanceLevels, setSupportResistanceLevels] = useState([])
  // Opens with Fibonacci, RSI and Swings only — everything else off. Four overlays at
  // once buried the price line they're drawn over.
  const [showSupportResistance, setShowSupportResistance] = useState(false)
  const [showFib, setShowFib] = useState(true)
  // The two "Include ... P&L" checkboxes are gone from the chart for now.
  // Held as constants rather than ripped out: the overlay maths below reads
  // them at several points, and false simply excludes it. Putting the controls
  // back is a matter of restoring the two checkboxes and making these state
  // again, with nothing else to reassemble.
  const showStockPnL = false
  const showOptionsPnL = false
  const [dateRange, setDateRange] = useState('3mo') // '1mo', '3mo', '6mo', '1y', 'max'
  // Always opens with the overlays off.
  const [pnlOn, setPnlOn] = useState({})
  const [pnlHist, setPnlHist] = useState({ loading: false, byDate: null, fromDate: null, error: null })
  const anyPnl = PNL_SERIES.some(p => pnlOn[p.key])
  const togglePnl = (key) => setPnlOn(prev => ({ ...prev, [key]: !prev[key] }))

  // Fetched only once an overlay is switched on. Each day is the Options YTD
  // panel's own as-of figure for this name (/api/options-pnl/ytd?asOf=<day>),
  // assembled exactly as the panel's columns are, and today is the panel's live
  // row -- so the last point is the number in the grid. The chart used to
  // rebuild these from the trades with its own lot matching and share costing,
  // which drifted from the panel by thousands on some names.
  useEffect(() => {
    if (!anyPnl || rawData.length === 0) return
    const symbolDates = getPref('ytdPanel_symbolDates', {}) || {}
    const start = symbolDates[symbol] || getPref('ytdPanel_globalStart', '2026-03-15')
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
    const days = [...new Set(rawData.map(c => {
      const d = new Date(c.timestamp ?? c.date)
      return isNaN(d) ? null : d.toISOString().slice(0, 10)
    }).filter(d => d && d >= start && d < today))].sort()
    days.push(today)
    let cancelled = false
    // Days already fetched this session draw immediately.
    const cached = {}
    for (const day of days) {
      const hit = day !== today && asOfCache.get(`${symbol}|${broker}|${start}|${day}`)
      if (hit) cached[day] = hit
    }
    setPnlHist({ loading: true, done: 0, total: days.length, byDate: Object.keys(cached).length ? cached : null, fromDate: start, error: null })

    const rowFor = async (day) => {
      const key = `${symbol}|${broker}|${start}|${day}`
      if (day !== today && asOfCache.has(key)) return asOfCache.get(key)
      const p = new URLSearchParams({ startDate: start, onlyTicker: symbol })
      if (day !== today) p.set('asOf', day)
      if (broker && broker !== 'all') p.set('broker', broker)
      // A hung request must not hold the whole series back.
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), 45000)
      let data
      try { data = await fetch(`/api/options-pnl/ytd?${p}`, { credentials: 'include', signal: ctl.signal }).then(r => r.json()) }
      finally { clearTimeout(timer) }
      if (!data?.success && !data?.byUnderlying) throw new Error(data?.error || 'Could not load')
      const row = (data.byUnderlying || []).find(x => x.ticker === symbol)
      // Same assembly as the panel: Net = Options Total + stock (unrealized +
      // realized); Net + Open adds the open options.
      const optionsTotal = row?.totalRealized || 0
      const stockPnl = (row?.stockUnrealizedPnL || 0) + (row?.stockRealizedPnL || 0)
      const openPnl = row?.openUnrealizedPnL || 0
      const r2 = (v) => Math.round(v * 100) / 100
      const out = {
        date: day, optionsTotal: r2(optionsTotal), stockPnl: r2(stockPnl), openPnl: r2(openPnl),
        netPlusOpen: r2(optionsTotal + stockPnl + openPnl), shares: row?.stockPosition || 0,
        live: day === today,
      }
      if (day !== today) asOfCache.set(key, out)
      return out
    }

    ;(async () => {
      const byDate = {}
      let next = 0, done = 0, failed = 0
      const worker = async () => {
        while (!cancelled && next < days.length) {
          const day = days[next++]
          try { byDate[day] = await rowFor(day) } catch { failed++ }
          done++
          // Draw as the days arrive rather than after the last one: with one
          // request per day the full set takes a while, and a blank chart
          // under a ticked box reads as the box not working.
          if (!cancelled) setPnlHist(h => ({ ...h, done, byDate: { ...byDate } }))
        }
      }
      await Promise.all(Array.from({ length: 6 }, worker))
      if (cancelled) return
      if (Object.keys(byDate).length === 0) setPnlHist({ loading: false, byDate: null, fromDate: start, error: 'Could not load' })
      else setPnlHist({ loading: false, byDate, fromDate: start, failed, error: null })
    })()
    return () => { cancelled = true }
  }, [anyPnl, symbol, broker, rawData])
  // Swing structure reads its own two years of daily bars, whatever range is on
  // screen: otherwise switching 3M to 1Y would change whether a bottom is in.
  const [showSwings, setShowSwings] = useState(true)
  const [swingBars, setSwingBars] = useState({ symbol: null, bars: [], error: false })
  useEffect(() => {
    if (!showSwings) return
    let cancelled = false
    setSwingBars({ symbol, bars: [], error: false })
    const load = useServer && connected
      ? socketService.fetchHistoricalData(symbol, '2y', '1d')
      : fetchHistoricalPrices(symbol, '2y', '1d')
    load.then(bars => { if (!cancelled) setSwingBars({ symbol, bars, error: bars.length === 0 }) })
      .catch(() => { if (!cancelled) setSwingBars({ symbol, bars: [], error: true }) })
    return () => { cancelled = true }
  }, [symbol, useServer, connected, showSwings])
  const swing = useMemo(() => {
    if (!showSwings || swingBars.symbol !== symbol || swingBars.bars.length === 0) return null
    const { done, live } = splitLiveBar(swingBars.bars)
    const a = analyzeStructure(done)
    return a && { ...a, text: describeStructure(a.state, live) }
  }, [showSwings, swingBars, symbol])
  const [indicators, setIndicators] = useState({
    showEMA9: false,
    showEMA21: false,
    showRSI: true,
    showMACD: false
  })

  useEffect(() => {
    const loadData = async () => {
      setLoading(true)
      setError(null)

      try {
        console.log(`Loading historical data for ${symbol}...`)
        let historical

        // Use server if connected, otherwise use CORS proxies
        if (useServer && connected) {
          console.log(`Using server to fetch historical data (${dateRange}, no CORS issues)`)
          historical = await socketService.fetchHistoricalData(symbol, dateRange, '1d')
          // Convert date strings back to Date objects
          historical = historical.map(item => ({
            ...item,
            date: new Date(item.date)
          }))
        } else {
          console.log(`Using CORS proxies to fetch historical data (${dateRange})`)
          historical = await fetchHistoricalPrices(symbol, dateRange, '1d')
        }

        console.log(`Received ${historical.length} data points for ${symbol}`)
        console.log('First data point:', historical[0])
        console.log('Last data point:', historical[historical.length - 1])

        if (historical.length === 0) {
          throw new Error('No historical data available. The data provider may be unavailable or the symbol may be invalid.')
        }

        // Store raw historical data
        setRawData(historical)

        // Add technical indicators
        const dataWithIndicators = addIndicators(historical, indicators)
        console.log('After adding indicators:', dataWithIndicators.length, 'points')
        console.log('First point with indicators:', dataWithIndicators[0])

        // Calculate running P&L and add buy/sell markers from trades
        console.log(`Processing ${trades.length} trades for ${symbol}:`, trades.slice(0, 3))

        // Separate stock and options trades
        const stockTrades = trades.filter(t => t.symbol === symbol)
        const optionsTrades = trades.filter(t =>
          (t.symbol.startsWith(symbol + ' ') || t.underlyingSymbol === symbol) &&
          (t.symbol.includes(' ') || t.symbol.includes('Put') || t.symbol.includes('Call'))
        )

        console.log(`Found ${stockTrades.length} stock trades and ${optionsTrades.length} options trades for ${symbol}`)

        const enrichedData = dataWithIndicators.map(candle => {
          const candleDate = new Date(candle.date).setHours(0, 0, 0, 0)

          // Calculate Stock P&L
          const stockTradesUpToDate = stockTrades.filter(trade => {
            const tradeDate = new Date(trade.date || trade.transDate).setHours(0, 0, 0, 0)
            return tradeDate <= candleDate
          })

          const stockBuyAmount = stockTradesUpToDate
            .filter(t => t.isBuy)
            .reduce((sum, t) => sum + (t.price * t.quantity), 0)

          const stockSellAmount = stockTradesUpToDate
            .filter(t => !t.isBuy)
            .reduce((sum, t) => sum + (t.price * t.quantity), 0)

          const stockPosition = stockTradesUpToDate.reduce((pos, t) =>
            t.isBuy ? pos + t.quantity : pos - t.quantity, 0)

          const stockPositionValue = stockPosition * candle.close
          const stockPnL = stockSellAmount + stockPositionValue - stockBuyAmount

          // Calculate Options P&L
          let optionsPnL = 0
          const uniqueOptionsSymbols = [...new Set(optionsTrades.map(t => t.symbol))]

          for (const optSymbol of uniqueOptionsSymbols) {
            const optTradesUpToDate = optionsTrades
              .filter(t => t.symbol === optSymbol)
              .filter(trade => {
                const tradeDate = new Date(trade.date || trade.transDate).setHours(0, 0, 0, 0)
                return tradeDate <= candleDate
              })

            if (optTradesUpToDate.length === 0) continue

            const optBuyAmount = optTradesUpToDate
              .filter(t => t.isBuy)
              .reduce((sum, t) => sum + (t.price * t.quantity), 0)

            const optSellAmount = optTradesUpToDate
              .filter(t => !t.isBuy)
              .reduce((sum, t) => sum + (t.price * t.quantity), 0)

            const optPosition = optTradesUpToDate.reduce((pos, t) =>
              t.isBuy ? pos + t.quantity : pos - t.quantity, 0)

            const optPositionValue = optPosition * 0 // Options expired or closed
            optionsPnL += optSellAmount + optPositionValue - optBuyAmount
          }

          // Calculate Total P&L based on checkbox selections (initially both are true)
          const totalPnL = (showStockPnL ? stockPnL : 0) + (showOptionsPnL ? optionsPnL : 0)

          // Find stock trades on this specific date for markers
          const dayStockTrades = stockTrades.filter(trade => {
            const tradeDate = new Date(trade.date || trade.transDate).setHours(0, 0, 0, 0)
            return tradeDate === candleDate
          })

          const buys = dayStockTrades.filter(t => t.isBuy)
          const sells = dayStockTrades.filter(t => !t.isBuy)

          if (buys.length > 0 || sells.length > 0) {
            console.log(`Found trades on ${candle.date}: ${buys.length} buys, ${sells.length} sells, Stock P&L: $${stockPnL.toFixed(2)}, Options P&L: $${optionsPnL.toFixed(2)}, Total P&L: $${totalPnL.toFixed(2)}`)
          }

          return {
            ...candle,
            buyPrice: buys.length > 0 ? buys.reduce((sum, t) => sum + t.price, 0) / buys.length : null,
            sellPrice: sells.length > 0 ? sells.reduce((sum, t) => sum + t.price, 0) / sells.length : null,
            buyQuantity: buys.reduce((sum, t) => sum + t.quantity, 0),
            sellQuantity: sells.reduce((sum, t) => sum + t.quantity, 0),
            stockPnL: stockPnL,
            optionsPnL: optionsPnL,
            runningPnL: totalPnL
          }
        })

        const tradesWithMarkers = enrichedData.filter(d => d.buyPrice || d.sellPrice)
        console.log(`Chart has ${tradesWithMarkers.length} days with buy/sell markers`)

        console.log('Final enriched data:', enrichedData.length, 'points')
        console.log('Sample enriched point:', enrichedData[Math.floor(enrichedData.length / 2)])
        setPriceData(enrichedData)

        // Delay chart rendering to ensure DOM is ready
        setTimeout(() => {
          setChartReady(true)
        }, 100)
      } catch (err) {
        console.error('Error loading price chart:', err)
        setError(err.message || 'Failed to load chart data. Please try again later.')
      } finally {
        setLoading(false)
      }
    }

    loadData()
  }, [symbol, useServer, connected, dateRange])

  // Fetch support/resistance levels
  useEffect(() => {
    if (!useServer || !connected || !socketService.socket) return

    console.log(`Fetching support/resistance levels for ${symbol}...`)

    // Listen for the response
    const handleLevelsResult = (data) => {
      if (data.success && data.symbol === symbol) {
        console.log(`Received ${data.levels.length} support/resistance levels for ${symbol}`)
        setSupportResistanceLevels(data.levels)
      }
    }

    socketService.socket.on('support-resistance-result', handleLevelsResult)

    // Request levels for this symbol
    socketService.socket.emit('get-support-resistance', { symbol })

    return () => {
      socketService.socket.off('support-resistance-result', handleLevelsResult)
    }
  }, [symbol, useServer, connected])

  // Recalculate indicators and P&L when dependencies change
  useEffect(() => {
    if (rawData.length === 0) return

    const dataWithIndicators = addIndicators(rawData, indicators)

    // Separate stock and options trades
    const stockTrades = trades.filter(t => t.symbol === symbol)
    const optionsTrades = trades.filter(t =>
      (t.symbol.startsWith(symbol + ' ') || t.underlyingSymbol === symbol) &&
      (t.symbol.includes(' ') || t.symbol.includes('Put') || t.symbol.includes('Call'))
    )

    const enrichedData = dataWithIndicators.map(candle => {
      const candleDate = new Date(candle.date).setHours(0, 0, 0, 0)

      // Calculate Stock P&L
      const stockTradesUpToDate = stockTrades.filter(trade => {
        const tradeDate = new Date(trade.date || trade.transDate).setHours(0, 0, 0, 0)
        return tradeDate <= candleDate
      })

      const stockBuyAmount = stockTradesUpToDate
        .filter(t => t.isBuy)
        .reduce((sum, t) => sum + (t.price * t.quantity), 0)

      const stockSellAmount = stockTradesUpToDate
        .filter(t => !t.isBuy)
        .reduce((sum, t) => sum + (t.price * t.quantity), 0)

      const stockPosition = stockTradesUpToDate.reduce((pos, t) =>
        t.isBuy ? pos + t.quantity : pos - t.quantity, 0)

      const stockPositionValue = stockPosition * candle.close
      const stockPnL = stockSellAmount + stockPositionValue - stockBuyAmount

      // Calculate Options P&L
      let optionsPnL = 0
      const uniqueOptionsSymbols = [...new Set(optionsTrades.map(t => t.symbol))]

      for (const optSymbol of uniqueOptionsSymbols) {
        const optTradesUpToDate = optionsTrades
          .filter(t => t.symbol === optSymbol)
          .filter(trade => {
            const tradeDate = new Date(trade.date || trade.transDate).setHours(0, 0, 0, 0)
            return tradeDate <= candleDate
          })

        if (optTradesUpToDate.length === 0) continue

        const optBuyAmount = optTradesUpToDate
          .filter(t => t.isBuy)
          .reduce((sum, t) => sum + (t.price * t.quantity), 0)

        const optSellAmount = optTradesUpToDate
          .filter(t => !t.isBuy)
          .reduce((sum, t) => sum + (t.price * t.quantity), 0)

        const optPosition = optTradesUpToDate.reduce((pos, t) =>
          t.isBuy ? pos + t.quantity : pos - t.quantity, 0)

        const optPositionValue = optPosition * 0
        optionsPnL += optSellAmount + optPositionValue - optBuyAmount
      }

      // Calculate Total P&L based on checkbox selections
      const totalPnL = (showStockPnL ? stockPnL : 0) + (showOptionsPnL ? optionsPnL : 0)

      // Find stock trades on this specific date for markers
      const dayStockTrades = stockTrades.filter(trade => {
        const tradeDate = new Date(trade.date || trade.transDate).setHours(0, 0, 0, 0)
        return tradeDate === candleDate
      })
      const buys = dayStockTrades.filter(t => t.isBuy)
      const sells = dayStockTrades.filter(t => !t.isBuy)

      return {
        ...candle,
        buyPrice: buys.length > 0 ? buys.reduce((sum, t) => sum + t.price, 0) / buys.length : null,
        sellPrice: sells.length > 0 ? sells.reduce((sum, t) => sum + t.price, 0) / sells.length : null,
        buyQuantity: buys.reduce((sum, t) => sum + t.quantity, 0),
        sellQuantity: sells.reduce((sum, t) => sum + t.quantity, 0),
        stockPnL: stockPnL,
        optionsPnL: optionsPnL,
        runningPnL: totalPnL
      }
    })
    setPriceData(enrichedData)
  }, [showStockPnL, showOptionsPnL, indicators, rawData, trades, symbol])

  const chartData = !anyPnl || !pnlHist.byDate ? priceData : priceData.map(c => {
    const t = c.timestamp ?? c.date
    const d = t ? new Date(t) : null
    const row = d && !isNaN(d) ? pnlHist.byDate[d.toISOString().slice(0, 10)] : null
    return row
      ? { ...c, optionsTotal: row.optionsTotal, openPnl: row.openPnl, netPlusOpen: row.netPlusOpen,
          stockPnl: row.stockPnl, shares: row.shares, pnlLive: row.live, pnlRow: true }
      : c
  })

  const toggleIndicator = (indicator) => {
    setIndicators(prev => ({
      ...prev,
      [indicator]: !prev[indicator]
    }))
  }

  const formatDate = (timestamp) => {
    return new Date(timestamp).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  }

  const formatPrice = (value) => {
    return value ? `$${value.toFixed(2)}` : ''
  }

  return (
    <div style={{
      position: 'fixed',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: 'rgba(0, 0, 0, 0.7)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      zIndex: 1000
    }}>
      <div style={{
        backgroundColor: 'white',
        borderRadius: '12px',
        padding: '30px',
        maxWidth: '1200px',
        width: '90%',
        maxHeight: '90vh',
        overflow: 'auto'
      }}>
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
          <h2 style={{ margin: 0, fontSize: '24px', color: '#333' }}>
            {symbol} - Price Chart
          </h2>
          <button
            onClick={onClose}
            onTouchEnd={(e) => {
              e.preventDefault()
              onClose()
            }}
            style={{
              background: '#dc3545',
              color: 'white',
              border: 'none',
              borderRadius: '6px',
              padding: '12px 24px',
              cursor: 'pointer',
              fontSize: '16px',
              fontWeight: '500',
              minWidth: '80px',
              minHeight: '44px',
              touchAction: 'manipulation'
            }}
          >
            ✕ Close
          </button>
        </div>

        {/* Loading/Error states */}
        {loading && (
          <div style={{ textAlign: 'center', padding: '40px', color: '#666' }}>
            Loading price data...
          </div>
        )}

        {error && (
          <div style={{
            textAlign: 'center',
            padding: '40px',
            color: '#dc3545',
            backgroundColor: '#f8d7da',
            borderRadius: '6px'
          }}>
            Error: {error}
          </div>
        )}

        {/* Price Chart */}
        {!loading && !error && priceData.length > 0 && chartReady && (
          <>
            {/* Toggle Controls */}
            <div style={{ marginBottom: '10px', display: 'flex', alignItems: 'center', gap: '20px', flexWrap: 'wrap' }}>
              {/* Date Range Selector */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <label style={{ fontSize: '14px', color: '#666', fontWeight: '500' }}>Range:</label>
                <select
                  value={dateRange}
                  onChange={(e) => setDateRange(e.target.value)}
                  style={{
                    padding: '4px 8px',
                    borderRadius: '6px',
                    border: '1px solid #ccc',
                    background: 'white',
                    fontSize: '14px',
                    cursor: 'pointer',
                    color: '#333'
                  }}
                >
                  <option value="1mo">1 Month</option>
                  <option value="3mo">3 Months</option>
                  <option value="6mo">6 Months</option>
                  <option value="1y">1 Year</option>
                  <option value="2y">2 Years</option>
                  <option value="5y">5 Years</option>
                  <option value="max">All Time</option>
                </select>
              </div>

              {/* Support/Resistance Toggle */}
              {supportResistanceLevels.length > 0 && (
                <label style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '14px',
                  color: '#666',
                  cursor: 'pointer'
                }}>
                  <input
                    type="checkbox"
                    checked={showSupportResistance}
                    onChange={(e) => setShowSupportResistance(e.target.checked)}
                  />
                  Support/Resistance ({supportResistanceLevels.length})
                </label>
              )}

              {/* Fibonacci Retracement Toggle */}
              <label style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                padding: '4px 10px',
                background: showFib ? '#fef3c7' : '#f0f0f0',
                borderRadius: '6px',
                fontSize: '14px',
                color: '#666',
                cursor: 'pointer',
                border: showFib ? '1px solid #d97706' : '1px solid transparent'
              }} title="Auto-drawn from the swing high/low of the visible range. Watch the 61.8% and 50% levels for reversals — strongest when they line up with a support/resistance level.">
                <input
                  type="checkbox"
                  checked={showFib}
                  onChange={(e) => setShowFib(e.target.checked)}
                />
                Fibonacci
              </label>

              {/* Swing structure toggle */}
              <label style={{
                display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 10px',
                background: showSwings ? '#e0e7ff' : '#f0f0f0', borderRadius: '6px',
                fontSize: '14px', color: '#666', cursor: 'pointer',
                border: showSwings ? '1px solid #4f46e5' : '1px solid transparent'
              }} title="HH/HL = higher high/low, LH/LL = lower high/low. A swing is labelled only after price has reversed 2 ATRs (about two average days' range) from it. Magenta circle = a close through the last higher low or lower high (trend broken). Big drops can happen with no signal.">
                <input type="checkbox" checked={showSwings} onChange={(e) => setShowSwings(e.target.checked)} />
                Swings (top/bottom)
              </label>

              {/* P&L overlays, on the right-hand axis */}
              {PNL_SERIES.map(p => (
                <label key={p.key} style={{
                  display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 10px',
                  background: pnlOn[p.key] ? `${p.color}1a` : '#f0f0f0', borderRadius: '6px',
                  fontSize: '14px', color: '#666', cursor: 'pointer',
                  border: pnlOn[p.key] ? `1px solid ${p.color}` : '1px solid transparent'
                }}>
                  <input type="checkbox" checked={!!pnlOn[p.key]} onChange={() => togglePnl(p.key)} />
                  {p.label}
                </label>
              ))}

              {/* EMA 9 Toggle */}
              <label style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '14px',
                color: '#666',
                cursor: 'pointer',
                padding: '8px',
                borderRadius: '4px',
                userSelect: 'none',
                WebkitTapHighlightColor: 'transparent',
                touchAction: 'manipulation'
              }}>
                <input
                  type="checkbox"
                  checked={indicators.showEMA9}
                  onChange={() => toggleIndicator('showEMA9')}
                  style={{
                    width: '18px',
                    height: '18px',
                    cursor: 'pointer',
                    flexShrink: 0
                  }}
                />
                EMA 9
              </label>

              {/* EMA 21 Toggle */}
              <label style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '14px',
                color: '#666',
                cursor: 'pointer',
                padding: '8px',
                borderRadius: '4px',
                userSelect: 'none',
                WebkitTapHighlightColor: 'transparent',
                touchAction: 'manipulation'
              }}>
                <input
                  type="checkbox"
                  checked={indicators.showEMA21}
                  onChange={() => toggleIndicator('showEMA21')}
                  style={{
                    width: '18px',
                    height: '18px',
                    cursor: 'pointer',
                    flexShrink: 0
                  }}
                />
                EMA 21
              </label>

              {/* RSI Toggle */}
              <label style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '14px',
                color: '#666',
                cursor: 'pointer',
                padding: '8px',
                borderRadius: '4px',
                userSelect: 'none',
                WebkitTapHighlightColor: 'transparent',
                touchAction: 'manipulation',
                background: indicators.showRSI ? '#fce7f3' : 'transparent',
                border: indicators.showRSI ? '1px solid #ec4899' : '1px solid transparent'
              }}>
                <input
                  type="checkbox"
                  checked={indicators.showRSI}
                  onChange={() => toggleIndicator('showRSI')}
                  style={{
                    width: '18px',
                    height: '18px',
                    cursor: 'pointer',
                    flexShrink: 0
                  }}
                />
                RSI (14)
              </label>
            </div>
            {showSwings && (() => {
              const tone = SWING_TONE[swing?.text.tone] || SWING_TONE.trend
              return (
                <div style={{ fontSize: 13, lineHeight: 1.5, margin: '0 0 8px', padding: '8px 12px', borderRadius: 6,
                              background: tone.bg, borderLeft: `4px solid ${tone.fg}`, color: '#333' }}>
                  {swing ? (
                    <>
                      <strong style={{ color: tone.fg }}>{swing.text.title}.</strong> {swing.text.detail}
                      {swing.state.activeBreak && (
                        <div style={{ fontSize: 11.5, color: '#666', marginTop: 2 }}>
                          {swing.state.activeBreak.trend === 'up'
                            ? 'Track record (75 stocks, 10 years): after an uptrend break, price fell that same distance (close to undo price) before closing that far up 46% of the time; chance was 44%. It came before the low in 57% of declines of 25% or more, typically with over half the drop already gone.'
                            : 'Track record (75 stocks, 10 years): after a downtrend break, price rose that same distance (close to undo price) before closing that far down 61% of the time; chance was 62%.'}
                          {' '}An alert, not a forecast.
                        </div>
                      )}
                      {swing.state.turn && (
                        <div style={{ fontSize: 11.5, color: '#666', marginTop: 2 }}>
                          {swing.state.turn.kind === 'bounce'
                            ? 'Track record (75 stocks, 10 years): once a bounce like this started, price rose that same distance again before giving it back 55% of the time; chance was 55%.'
                            : 'Track record (75 stocks, 10 years): once a pullback like this started, price fell that same distance again before making it back 46% of the time; chance was 44%.'}
                          {' '}A marker, not a signal.
                        </div>
                      )}
                      {swing.state.phase === 'forming' && (
                        <div style={{ fontSize: 11.5, color: '#666', marginTop: 2 }}>
                          {swing.state.watching === 'bottom'
                            ? 'Track record (75 stocks, 10 years): a higher low reached its confirming close before a new low 77% of the time, the same as chance (78%) for those distances.'
                            : 'Track record (75 stocks, 10 years): a lower high reached its confirming close before a new high 68% of the time, worse than the 79% chance would give.'}
                          {' '}Use it for the price levels, not as a forecast.
                        </div>
                      )}
                    </>
                  ) : swingBars.error ? 'Swings: price history could not be loaded.'
                    : swingBars.symbol !== symbol || swingBars.bars.length === 0 ? 'Reading swings…'
                    : 'Swings: not enough price history yet.'}
                </div>
              )
            })()}
            {showSwings && swingBars.symbol === symbol && swingBars.bars.length > 0 && (
              <BounceBox symbol={symbol} bars={swingBars.bars} breakAbove={swing?.state.breakAbove ?? null} />
            )}
            {anyPnl && (
              <div style={{ fontSize: 12, color: pnlHist.error ? '#dc2626' : '#666', margin: '0 0 6px', lineHeight: 1.5 }}>
                {pnlHist.loading ? `Loading P&L history… ${pnlHist.done || 0}/${pnlHist.total || 0} days`
                  : pnlHist.error ? `P&L history: ${pnlHist.error}`
                  : <>P&L (right axis) since {pnlHist.fromDate}, the Options YTD period: each day is the panel's as-of
                    view for that date, and today is the grid's live row. Past Open P&L is the as-of Black–Scholes
                    estimate, not a recorded quote.{pnlHist.failed ? ` ${pnlHist.failed} day(s) could not be loaded.` : ''}</>}
              </div>
            )}
            <div style={{ width: '100%', height: '400px', background: '#fafafa', border: '1px solid #ddd' }}>
              <ResponsiveContainer width="100%" height="100%" key={`chart-${priceData.length}-${showStockPnL}-${showOptionsPnL}-${anyPnl}`}>
              <ComposedChart data={chartData} margin={{ top: 5, right: anyPnl ? 10 : 30, left: 20, bottom: 5 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e0e0e0" />
                <XAxis
                  dataKey="timestamp"
                  domain={['auto', 'auto']}
                  type="number"
                  tickFormatter={formatDate}
                  stroke="#666"
                  style={{ fontSize: '12px' }}
                />
                <YAxis
                  yAxisId="price"
                  domain={['auto', 'auto']}
                  tickFormatter={formatPrice}
                  stroke="#666"
                  style={{ fontSize: '12px' }}
                  label={{ value: 'Price', angle: -90, position: 'insideLeft' }}
                />
                {anyPnl && (
                  <YAxis
                    yAxisId="pnl"
                    orientation="right"
                    domain={['auto', 'auto']}
                    tickFormatter={money}
                    stroke="#666"
                    width={70}
                    style={{ fontSize: '12px' }}
                  />
                )}
                <Tooltip
                  contentStyle={{ backgroundColor: 'rgba(255, 255, 255, 0.95)', border: '1px solid #ccc', borderRadius: '6px' }}
                  labelFormatter={formatDate}
                  formatter={(value, name, item) => value == null ? 'N/A'
                    : PNL_SERIES.some(p => p.key === item?.dataKey) ? money(value) : formatPrice(value)}
                  content={anyPnl ? ({ active, payload, label }) => {
                    if (!active || !payload?.length) return null
                    const d = payload[0].payload
                    const line = (name, v, color, bold) => (
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 14, color, fontWeight: bold ? 700 : 400 }}>
                        <span>{name}</span><span>{v == null ? '—' : money(v)}</span>
                      </div>
                    )
                    return (
                      <div style={{ background: 'rgba(255,255,255,0.97)', border: '1px solid #ccc', borderRadius: 6, padding: '8px 10px', fontSize: 12, minWidth: 210 }}>
                        <div style={{ fontWeight: 700, marginBottom: 4 }}>{formatDate(label)} · {formatPrice(d.close)}</div>
                        {d.pnlRow ? (
                          <>
                            {line(`Stock P&L (${(d.shares || 0).toLocaleString()} sh, incl. realized)`, d.stockPnl, '#444')}
                            {line('Options Total', d.optionsTotal, '#7c3aed')}
                            {line(d.pnlLive ? 'Open P&L (live)' : 'Open P&L (~est)', d.openPnl, '#b45309')}
                            <div style={{ borderTop: '1px solid #ddd', margin: '4px 0' }} />
                            {line('Net + Open', d.netPlusOpen, '#16a34a', true)}
                          </>
                        ) : <div style={{ color: '#888' }}>Before the period start</div>}
                      </div>
                    )
                  } : undefined}
                />
                {anyPnl && <ReferenceLine yAxisId="pnl" y={0} stroke="#999" strokeDasharray="2 3" />}
                {PNL_SERIES.filter(p => pnlOn[p.key]).map(p => (
                  <Line
                    key={p.key}
                    yAxisId="pnl"
                    type="monotone"
                    dataKey={p.key}
                    stroke={p.color}
                    strokeWidth={p.key === 'netPlusOpen' ? 2.2 : 1.6}
                    strokeDasharray={p.key === 'openPnl' ? '5 3' : undefined}
                    dot={false}
                    name={p.label}
                    connectNulls={false}
                    isAnimationActive={false}
                  />
                ))}
                <Legend />

                {/* Price Line */}
                <Line
                  yAxisId="price"
                  type="monotone"
                  dataKey="close"
                  stroke="#2196F3"
                  strokeWidth={2}
                  dot={false}
                  name="Price"
                  connectNulls={true}
                  isAnimationActive={false}
                />

                {/* EMA 9 Line */}
                {indicators.showEMA9 && (
                  <Line
                    yAxisId="price"
                    type="monotone"
                    dataKey="ema9"
                    stroke="#ff9800"
                    strokeWidth={1.5}
                    dot={false}
                    name="EMA 9"
                    connectNulls={true}
                    isAnimationActive={false}
                    strokeDasharray="3 3"
                  />
                )}

                {/* EMA 21 Line */}
                {indicators.showEMA21 && (
                  <Line
                    yAxisId="price"
                    type="monotone"
                    dataKey="ema21"
                    stroke="#9c27b0"
                    strokeWidth={1.5}
                    dot={false}
                    name="EMA 21"
                    connectNulls={true}
                    isAnimationActive={false}
                    strokeDasharray="5 5"
                  />
                )}

                {/* Buy markers (green dots) */}
                <Scatter
                  yAxisId="price"
                  dataKey="buyPrice"
                  fill="#28a745"
                  shape="circle"
                  name="Buys"
                />

                {/* Sell markers (red dots) */}
                <Scatter
                  yAxisId="price"
                  dataKey="sellPrice"
                  fill="#dc3545"
                  shape="circle"
                  name="Sells"
                />

                {/* Support/Resistance levels and Weekly High/Low */}
                {showSupportResistance && (() => {
                  const linesToShow = []

                  // Get most recent support and resistance levels
                  const supportLevels = supportResistanceLevels.filter(l => l.type === 'support')
                  const resistanceLevels = supportResistanceLevels.filter(l => l.type === 'resistance')

                  const mostRecentSupport = supportLevels.length > 0
                    ? supportLevels.sort((a, b) => b.timestamp - a.timestamp)[0]
                    : null
                  const mostRecentResistance = resistanceLevels.length > 0
                    ? resistanceLevels.sort((a, b) => b.timestamp - a.timestamp)[0]
                    : null

                  // Calculate weekly high and low from price data
                  const oneWeekAgo = Date.now() - (7 * 24 * 60 * 60 * 1000)
                  const recentData = priceData.filter(d => d.timestamp >= oneWeekAgo)

                  const weeklyHigh = recentData.length > 0
                    ? Math.max(...recentData.map(d => d.high))
                    : null
                  const weeklyLow = recentData.length > 0
                    ? Math.min(...recentData.map(d => d.low))
                    : null

                  // Format date helper - short version
                  const formatDate = (timestamp) => {
                    if (!timestamp) return ''
                    const diffDays = Math.floor((Date.now() - timestamp) / (1000 * 60 * 60 * 24))
                    if (diffDays === 0) return '0d'
                    if (diffDays === 1) return '1d'
                    return `${diffDays}d`
                  }

                  // Add support level
                  if (mostRecentSupport) {
                    linesToShow.push(
                      <ReferenceLine
                        key="support"
                        y={mostRecentSupport.price}
                        yAxisId="price"
                        stroke="#22c55e"
                        strokeWidth={2}
                        strokeDasharray="5 5"
                        label={{
                          value: `📈 ${mostRecentSupport.price.toFixed(2)} (${formatDate(mostRecentSupport.timestamp)})`,
                          position: 'insideTopLeft',
                          fill: '#22c55e',
                          fontSize: 10,
                          fontWeight: 'bold'
                        }}
                      />
                    )
                  }

                  // Add resistance level
                  if (mostRecentResistance) {
                    linesToShow.push(
                      <ReferenceLine
                        key="resistance"
                        y={mostRecentResistance.price}
                        yAxisId="price"
                        stroke="#ef4444"
                        strokeWidth={2}
                        strokeDasharray="5 5"
                        label={{
                          value: `📉 ${mostRecentResistance.price.toFixed(2)} (${formatDate(mostRecentResistance.timestamp)})`,
                          position: 'insideBottomLeft',
                          fill: '#ef4444',
                          fontSize: 10,
                          fontWeight: 'bold'
                        }}
                      />
                    )
                  }

                  // Add weekly high
                  if (weeklyHigh) {
                    linesToShow.push(
                      <ReferenceLine
                        key="weekly-high"
                        y={weeklyHigh}
                        yAxisId="price"
                        stroke="#3b82f6"
                        strokeWidth={2}
                        strokeDasharray="3 3"
                        label={{
                          value: `⬆️ Week High: $${weeklyHigh.toFixed(2)}`,
                          position: 'left',
                          fill: '#3b82f6',
                          fontSize: 11,
                          fontWeight: 'bold'
                        }}
                      />
                    )
                  }

                  // Add weekly low
                  if (weeklyLow) {
                    linesToShow.push(
                      <ReferenceLine
                        key="weekly-low"
                        y={weeklyLow}
                        yAxisId="price"
                        stroke="#9333ea"
                        strokeWidth={2}
                        strokeDasharray="3 3"
                        label={{
                          value: `⬇️ Week Low: $${weeklyLow.toFixed(2)}`,
                          position: 'left',
                          fill: '#9333ea',
                          fontSize: 11,
                          fontWeight: 'bold'
                        }}
                      />
                    )
                  }

                  return linesToShow
                })()}

                {/* Fibonacci retracement — auto-anchored to the visible swing high/low */}
                {showFib && priceData.length > 1 && (() => {
                  const highs = priceData.map(d => d.high).filter(v => v > 0)
                  const lows = priceData.map(d => d.low).filter(v => v > 0)
                  if (highs.length === 0 || lows.length === 0) return null
                  const swingHigh = Math.max(...highs)
                  const swingLow = Math.min(...lows)
                  const range = swingHigh - swingLow
                  if (!(range > 0)) return null
                  // ratio 0 = swing high, 1 = swing low. 50% & 61.8% are the key
                  // reversal ("golden pocket") levels, so they're drawn emphasized.
                  const ratios = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]
                  return ratios.map(r => {
                    const price = swingHigh - range * r
                    const key = r === 0.5 || r === 0.618
                    const pct = (r * 100).toFixed(1).replace(/\.0$/, '')
                    return (
                      <ReferenceLine
                        key={`fib-${r}`}
                        y={price}
                        yAxisId="price"
                        stroke={key ? '#b45309' : '#d97706'}
                        strokeWidth={r === 0.618 ? 2 : 1}
                        strokeDasharray={key ? undefined : '4 4'}
                        strokeOpacity={key ? 0.9 : 0.5}
                        label={{
                          value: `${pct}%  ${price.toFixed(2)}`,
                          position: 'insideRight',
                          fill: key ? '#b45309' : '#d97706',
                          fontSize: 10,
                          fontWeight: key ? 'bold' : 'normal'
                        }}
                      />
                    )
                  })
                })()}

                {/* Swing labels, matched to the visible bars by day */}
                {swing && (() => {
                  const byDay = new Map(priceData.map(d => [etDay(d.timestamp), d]))
                  return [
                    ...swing.swings.map(w => {
                      const bar = byDay.get(etDay(w.timestamp))
                      if (!bar || !w.label) return null
                      const color = w.label[0] === 'H' ? '#15803d' : '#b91c1c'
                      return (
                        <ReferenceDot key={`sw-${w.kind}-${w.timestamp}`} yAxisId="price" x={bar.timestamp} y={w.price}
                          r={3} fill={color} stroke="white" ifOverflow="extendDomain"
                          label={{ value: w.label, position: w.kind === 'high' ? 'top' : 'bottom', fill: color, fontSize: 11, fontWeight: 700 }} />
                      )
                    }),
                    ...swing.events.map(e => {
                      const bar = byDay.get(etDay(e.timestamp))
                      if (!bar) return null
                      const color = e.failed ? '#64748b' : SWING_TONE[e.side].fg
                      return (
                        <ReferenceLine key={`ev-${e.timestamp}`} yAxisId="price" x={bar.timestamp} strokeDasharray="2 4" stroke={color}
                          label={{ value: `${e.side === 'bottom' ? 'Bottom' : 'Top'} confirmed${e.failed ? ' (failed)' : ''}`,
                                   position: 'insideTopLeft', fontSize: 10, fill: color }} />
                      )
                    }),
                    ...swing.breaks.map(b => {
                      const bar = byDay.get(etDay(b.timestamp))
                      if (!bar) return null
                      const color = b.undoneIndex != null ? '#94a3b8' : '#c026d3'
                      // Text on the latest only; on long ranges the rest are dots.
                      const latest = b === swing.breaks[swing.breaks.length - 1]
                      return (
                        <ReferenceDot key={`bk-${b.timestamp}`} yAxisId="price" x={bar.timestamp} y={b.price}
                          r={5} fill="white" stroke={color} strokeWidth={2.5} ifOverflow="extendDomain"
                          label={latest ? { value: `${b.trend === 'up' ? 'Uptrend' : 'Downtrend'} broken${b.undoneIndex != null ? ' (undone)' : ''}`,
                            position: 'left', fill: color, fontSize: 11, fontWeight: 700 } : undefined} />
                      )
                    }),
                    ...[['BREAKDOWN below', swing.state.breakBelow], ['BREAKOUT above', swing.state.breakAbove]]
                      .filter(([, y]) => y != null && y !== swing.state.holdPrice && y !== swing.state.confirmPrice)
                      .map(([name, y]) => (
                        <ReferenceLine key={name} yAxisId="price" y={y} stroke="#c026d3" strokeWidth={1.5} strokeDasharray="2 3" ifOverflow="extendDomain"
                          label={{ value: `${name} ${y.toFixed(2)}`, position: 'insideTopLeft', fill: '#c026d3', fontSize: 10, fontWeight: 700 }} />
                      )),
                    ...(swing.state.legTurn ? [swing.state.legTurn] : []).map(t => (
                      <ReferenceLine key="turn" yAxisId="price" y={t.price} stroke="#64748b" strokeWidth={1} strokeDasharray="6 4" ifOverflow="extendDomain"
                        label={{ value: `${t.kind === 'bounce' ? 'Bounce' : 'Pullback'} starts ~${t.price.toFixed(2)}`, position: 'insideBottomLeft', fill: '#64748b', fontSize: 10, fontWeight: 700 }} />
                    )),
                    ...(swing.state.phase === 'forming' ? [['Confirms', swing.state.confirmPrice, '#15803d'], ['Cancels', swing.state.holdPrice, '#b91c1c']] : [])
                      .map(([name, y, color]) => (
                        <ReferenceLine key={name} yAxisId="price" y={y} stroke={color} strokeWidth={1.5} strokeDasharray="8 3" ifOverflow="extendDomain"
                          label={{ value: `${name} ${y.toFixed(2)}`, position: 'insideLeft', fill: color, fontSize: 10, fontWeight: 700 }} />
                      )),
                  ]
                })()}
              </ComposedChart>
            </ResponsiveContainer>
            </div>

            {/* RSI Chart Panel */}
            {indicators.showRSI && (
              <div style={{ width: '100%', height: '150px', background: '#fafafa', border: '1px solid #ddd', borderTop: 'none', marginTop: '-1px' }}>
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={priceData} margin={{ top: 10, right: 30, left: 20, bottom: 5 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e0e0e0" />
                    <XAxis
                      dataKey="timestamp"
                      domain={['auto', 'auto']}
                      type="number"
                      tickFormatter={formatDate}
                      stroke="#666"
                      style={{ fontSize: '10px' }}
                      height={20}
                    />
                    <YAxis
                      domain={[0, 100]}
                      ticks={[0, 30, 50, 70, 100]}
                      stroke="#666"
                      style={{ fontSize: '10px' }}
                      width={40}
                      label={{ value: 'RSI', angle: -90, position: 'insideLeft', fontSize: 11 }}
                    />
                    <Tooltip
                      contentStyle={{ backgroundColor: 'rgba(255, 255, 255, 0.95)', border: '1px solid #ccc', borderRadius: '6px' }}
                      labelFormatter={formatDate}
                      formatter={(value) => value !== null ? value.toFixed(1) : 'N/A'}
                    />

                    {/* Overbought zone (70-100) */}
                    <ReferenceLine y={70} stroke="#ef4444" strokeDasharray="3 3" strokeWidth={1} />
                    <ReferenceLine y={30} stroke="#22c55e" strokeDasharray="3 3" strokeWidth={1} />
                    <ReferenceLine y={50} stroke="#9ca3af" strokeDasharray="2 2" strokeWidth={1} />

                    {/* RSI Line */}
                    <Line
                      type="monotone"
                      dataKey="rsi"
                      stroke="#ec4899"
                      strokeWidth={2}
                      dot={false}
                      name="RSI (14)"
                      connectNulls={true}
                      isAnimationActive={false}
                    />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            )}

            {/* RSI Legend when enabled */}
            {indicators.showRSI && (
              <div style={{
                display: 'flex',
                justifyContent: 'center',
                gap: '20px',
                padding: '8px',
                background: '#f8f9fa',
                borderRadius: '0 0 6px 6px',
                fontSize: '12px',
                color: '#666'
              }}>
                <span><span style={{ color: '#ef4444', fontWeight: 'bold' }}>---</span> Overbought (70+)</span>
                <span><span style={{ color: '#22c55e', fontWeight: 'bold' }}>---</span> Oversold (30-)</span>
                <span><span style={{ color: '#ec4899', fontWeight: 'bold' }}>—</span> RSI (14)</span>
              </div>
            )}

            {/* Trade Summary */}
            <div style={{ marginTop: '20px', padding: '15px', backgroundColor: '#f8f9fa', borderRadius: '6px' }}>
              <strong>Trade Summary:</strong>
              <div style={{ marginTop: '10px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '10px' }}>
                <div>
                  <span style={{ color: '#28a745', fontWeight: 'bold' }}>● Buys:</span> {trades.filter(t => t.isBuy).length} trades
                </div>
                <div>
                  <span style={{ color: '#dc3545', fontWeight: 'bold' }}>● Sells:</span> {trades.filter(t => !t.isBuy).length} trades
                </div>
                <div>
                  Current Price: <strong>${priceData[priceData.length - 1].close.toFixed(2)}</strong>
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

export default PriceChart
