import React, { useState, useEffect, useCallback, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTheme } from '../contexts/ThemeContext'
import EarningsHistory from './EarningsHistory'
import CallSpreadPill from './CallSpreadPill'
import RecoveryView from './RecoveryView'
import PlaybookView from './PlaybookView'
import { getPref, setPref, subscribePrefs } from '../services/prefs'
import OptionPayoffChart from './OptionPayoffChart'
import { pairSpreads } from '../utils/pairSpreads'
import { groupLegs } from '../utils/groupLegs'
import { fetchShared, brokerQuery, withQuery } from '../services/dashData'
import { tickerStatus, statusTitle } from '../utils/positionStatus'
import { addLongPuts } from '../../server/utils/longPuts'
import LongPutsCell from './LongPutsCell'
import { prepareLeg, projectedPnl, breakevenPrice } from '../utils/optionMath'

// Where a mark came from, in words. The market/model verdict beside this says
// whether to trust the figure; this says why — "a print from four days ago aged
// forward" and "a Black-Scholes estimate" are both estimates and grade the same,
// but they fail in different ways and you'd chase them differently.
//
// Ordered best-first, so the first thing read is the best mark in the position.
const MARK_SOURCE_LABELS = [
  ['ibkr', 'live IBKR bid/ask'],
  ['quote', 'live Polygon quote'],
  ['ibkrClose', "today's closing IBKR bid/ask"],
  ['agedIbkrClose', "today's closing IBKR book, aged for the stock's move since"],
  ['savedClose', 'the last closing bid/ask (saved from Nasdaq)'],
  ['agedSavedClose', "the last closing bid/ask, aged for the stock's move since"],
  ['today', "today's Polygon print"],
  ['agedToday', "today's 4pm print, aged for the after-hours move"],
  ['agedClose', 'a stale print aged forward for the underlying'],
  ['model', 'a Black-Scholes estimate'],
  ['close', 'a stale Polygon print, not aged'],
  ['intrinsic', 'exercise value only (no usable quote)'],
]

function markSourceNote(sources) {
  if (!sources) return ''
  const parts = MARK_SOURCE_LABELS
    .filter(([key]) => sources[key] > 0)
    .map(([key, label]) => `${sources[key]} × ${label}`)
  if (!parts.length) return ''
  const total = Object.values(sources).reduce((s, n) => s + n, 0)
  return `\n\nMarked from — ${total} leg${total !== 1 ? 's' : ''}:\n· ${parts.join('\n· ')}`
}

const DEFAULT_GLOBAL_START = '2026-03-15'
const LS_GLOBAL_KEY = 'ytdPanel_globalStart'
const LS_SYMBOL_KEY = 'ytdPanel_symbolDates'
const LS_HIDDEN_KEY = 'ytdPanel_hiddenTickers'   // legacy single-broker list

// Hidden tickers are per broker: a name you don't want cluttering one account
// is often a real position at another.
const hiddenKey = (broker) => `ytdPanel_hiddenTickers_${broker || 'all'}`

// Existing hides were made when everything was Robinhood, so they carry over to
// the Robinhood and All views. Brokers added later start with nothing hidden,
// which is the point — a name hidden at one broker shouldn't vanish at another.
const loadHidden = (broker) => {
  try {
    const own = localStorage.getItem(hiddenKey(broker))
    if (own != null) return JSON.parse(own)
    const legacy = localStorage.getItem(LS_HIDDEN_KEY)
    if (legacy != null && (broker === 'robinhood' || broker === 'all')) {
      localStorage.setItem(hiddenKey(broker), legacy)
      return JSON.parse(legacy)
    }
    return []
  } catch { return [] }
}
const LS_ROWVIEW_KEY = 'ytdPanel_rowView'
const LS_DENSE_KEY   = 'ytdPanel_dense'   // compact rows
// Cost overrides are cached per broker — one shared key was how the Robinhood
// cost ended up showing on Webull rows.
const costKey = (broker) => `ytdPanel_costOverrides_${broker || 'all'}`
const colKey = (broker) => `ytdPanel_columnOrder_${broker || 'all'}`

const fmt = (n) => {
  if (n == null || isNaN(n)) return '—'
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return n < 0 ? `-$${abs}` : `$${abs}`
}

// Metrics the side-by-side as-of mode can show. `then` reads the as-of row,
// `now` the live row and its computed values, `anchor` is the live column the
// as-of one is placed beside.
const AS_OF_METRICS = [
  { key: 'netPlusOpen', label: 'Net + Open P&L', short: 'Net+Open', anchor: 'netPlusOpen', kind: 'pnl',
    then: (x) => (x.totalRealized || 0) + (x.stockUnrealizedPnL || 0) + (x.stockRealizedPnL || 0) + (x.openUnrealizedPnL || 0),
    now: (r, c) => c.netPlusOpen },
  { key: 'net', label: 'Net', short: 'Net', anchor: 'net', kind: 'pnl',
    then: (x) => (x.totalRealized || 0) + (x.stockUnrealizedPnL || 0) + (x.stockRealizedPnL || 0),
    now: (r, c) => c.net },
  { key: 'totalRealized', label: 'Options Total', short: 'Opt Total', anchor: 'totalRealized', kind: 'pnl',
    then: (x) => x.totalRealized || 0, now: (r) => r.totalRealized || 0 },
  { key: 'openUnrealizedPnL', label: 'Open P&L', short: 'Open P&L', anchor: 'openUnrealizedPnL', kind: 'pnl',
    then: (x) => x.openUnrealizedPnL || 0, now: (r) => r.openUnrealizedPnL || 0 },
  { key: 'stockPnL', label: 'Stock P&L (unrealized)', short: 'Stock P&L', anchor: 'stockPnL', kind: 'pnl',
    then: (x) => x.stockUnrealizedPnL || 0, now: (r, c) => c.stockUnrealized },
  { key: 'stockRealizedAll', label: 'Stock Realized', short: 'Stk Realized', anchor: 'stockRealizedAll', kind: 'pnl',
    then: (x) => x.stockRealizedAll ?? x.stockRealizedPnL ?? 0, now: (r) => r.stockRealizedAll ?? r.stockRealizedPnL ?? 0 },
  { key: 'stockPrice', label: 'Stock Price', short: 'Price', anchor: 'stockPrice', kind: 'price',
    then: (x) => x.stockCurrentPrice > 0 ? x.stockCurrentPrice : null, now: (r, c) => c.price },
  { key: 'shares', label: 'Shares', short: 'Shares', anchor: 'shares', kind: 'shares',
    then: (x) => x.stockPosition || 0, now: (r, c) => c.pos || 0 },
  { key: 'avgCost', label: 'Avg Cost', short: 'Avg Cost', anchor: 'avgCost', kind: 'price', group: 'Stock',
    then: (x) => (x.stockCostUsed > 0 ? x.stockCostUsed : x.stockAvgCost) || null, now: (r, c) => c.avgCost },
  { key: 'dividends', label: 'Dividends', short: 'Divs', anchor: 'dividends', kind: 'pnl', group: 'Stock',
    then: (x) => x.dividends || 0, now: (r) => r.dividends || 0 },
  // Options breakdown -- the parts of Options Total.
  { key: 'realizedSpreads', label: 'of which Spreads', short: 'Spreads', anchor: 'realizedSpreads', kind: 'pnl', group: 'Options',
    then: (x) => x.realizedSpreads || 0, now: (r) => r.realizedSpreads || 0 },
  { key: 'realizedExpired', label: 'of which Expired', short: 'Expired', anchor: 'realizedExpired', kind: 'pnl', group: 'Options',
    then: (x) => x.realizedExpired || 0, now: (r) => r.realizedExpired || 0 },
  { key: 'realizedShortCalls', label: 'Short Calls', short: 'Short C', anchor: 'realizedShortCalls', kind: 'pnl', group: 'Options',
    then: (x) => x.realizedShortCalls || 0, now: (r) => r.realizedShortCalls || 0 },
  { key: 'realizedLongCalls', label: 'Long Calls', short: 'Long C', anchor: 'realizedLongCalls', kind: 'pnl', group: 'Options',
    then: (x) => x.realizedLongCalls || 0, now: (r) => r.realizedLongCalls || 0 },
  { key: 'realizedShortPuts', label: 'Short Puts', short: 'Short P', anchor: 'realizedShortPuts', kind: 'pnl', group: 'Options',
    then: (x) => x.realizedShortPuts || 0, now: (r) => r.realizedShortPuts || 0 },
  { key: 'realizedLongPuts', label: 'Long Puts', short: 'Long P', anchor: 'realizedLongPuts', kind: 'pnl', group: 'Options',
    then: (x) => x.realizedLongPuts || 0, now: (r) => r.realizedLongPuts || 0 },
  { key: 'openPremium', label: 'Open Premium', short: 'Open Prem', anchor: 'openPremium', kind: 'pnl', group: 'Options',
    then: (x) => x.openPremium || 0, now: (r) => r.openPremium || 0 },
]

const fmtDate = (s) => {
  if (!s) return ''
  const [y, m, d] = s.split('-')
  return `${m}/${d}/${y.slice(2)}`
}

// The week on short calls: premium booked plus the mark-to-market move on what
// is still open. The market half is null until a week of snapshots exists —
// null rather than zero, because "no history" and "no movement" are different
// answers and only one of them means the position went nowhere.
const weekTotal = (r) => {
  const booked = r.shortCallsThisWeek || 0
  const mkt = r.shortCallsWeekChange
  if (!booked && mkt == null) return null
  return Math.round((booked + (mkt || 0)) * 100) / 100
}
const lastTotal = (r) => {
  const booked = r.shortCallsLastWeek || 0
  const mkt = r.shortCallsLastWeekChange
  if (!booked && mkt == null) return null
  return Math.round((booked + (mkt || 0)) * 100) / 100
}

const pnlColor = (n, isDark) => {
  if (n == null || n === 0) return isDark ? '#94a3b8' : '#64748b'
  return n > 0 ? '#22c55e' : '#ef4444'
}

export default function YTDPositionsPanel({ pnlData = [], broker = 'all', onPickTicker }) {
  const { isDark } = useTheme()

  // The period start decides which realized P&L is counted, so it follows the
  // user as well — otherwise two devices report different totals.
  const [globalStart, setGlobalStart] = useState(() => getPref(LS_GLOBAL_KEY, DEFAULT_GLOBAL_START))
  // Compact rows. 28 columns and a long list means the limit is how much fits
  // on screen, not how much is rendered — this trades breathing room for rows.
  const [dense, setDense] = useState(() => getPref(LS_DENSE_KEY, true))
  // As-of has two modes. 'full': the whole grid as of that date (trades after
  // it excluded, stock at that day's close). 'side': the grid stays live and
  // the chosen as-of columns sit next to their live counterparts, like the
  // what-if columns. `asOf` is the GRID's as-of date, so it is set only in full
  // mode; the side-by-side columns read asOfDate.
  const [asOfDate, setAsOf] = useState('')  // '' = live
  const [asOfMode, setAsOfModeState] = useState(() => getPref('ytdPanel_asOfMode', 'full'))
  const setAsOfMode = (v) => { setAsOfModeState(v); setPref('ytdPanel_asOfMode', v) }
  const [asOfSideCols, setAsOfSideColsState] = useState(() => getPref('ytdPanel_asOfSideCols', ['netPlusOpen']))
  const toggleAsOfSideCol = (k) => {
    const next = asOfSideCols.includes(k) ? asOfSideCols.filter(x => x !== k) : [...asOfSideCols, k]
    setAsOfSideColsState(next); setPref('ytdPanel_asOfSideCols', next)
  }
  const asOf = asOfMode === 'full' ? asOfDate : ''
  const sideAsOf = asOfMode === 'side' ? asOfDate : ''
  const [asOfRows, setAsOfRows] = useState({ loading: false, byTicker: null, error: null })
  // Horizon for the theta projection column, underlying held flat. Weeks as
  // well as months: on a contract expiring Friday, a 1M projection only says it
  // will have settled, which is not a forecast. Defaults to 1M.
  const PROJECT_KEYS = ['1W', '2W', '1M', '2M', '3M', '6M']
  const [projectMonths, setProjectMonths] = useState('1M')
  // What-if: shock every underlying by this percentage, right now. 0 = off.
  // The mirror of the projection — that moves time and holds price, this moves
  // price and holds time.
  const [scenarioMove, setScenarioMove] = useState(0)
  // "Price N ago" column: the close that long ago next to today's price, as a
  // reality check on how far names have come down. '' = column off.
  const [refPeriod, setRefPeriodState] = useState(() => getPref('ytdPanel_refPeriod', '3M'))
  const setRefPeriod = (v) => { setRefPeriodState(v); setPref('ytdPanel_refPeriod', v) }
  const [refPrices, setRefPrices] = useState({ date: null, prices: {}, loading: false })
  const SCENARIO_CHOICES = [-30, -20, -15, -10, -5, -2.5, 2.5, 5, 10, 15, 20, 30]
  // Which rows to show: everything, only names with option activity, or only
  // stocks held without options. Remembered between visits.
  const [rowView, setRowView] = useState(() => localStorage.getItem(LS_ROWVIEW_KEY) || 'all')
  const changeRowView = (v) => { setRowView(v); localStorage.setItem(LS_ROWVIEW_KEY, v) }

  // Custom groups -- the user's own names ("Core", "Income", "Spec"), not
  // sectors. One name per ticker, shared across broker tabs since a ticker is
  // the same holding wherever it's held. Group view splits the table into a
  // section per name with its own subtotal row.
  const [groups, setGroups] = useState(() => getPref('ytdPanel_groups', {}) || {})
  const [groupView, setGroupView] = useState(() => getPref('ytdPanel_groupView', false) === true)
  const [collapsedGroups, setCollapsedGroups] = useState(() => getPref('ytdPanel_groupsCollapsed', []) || [])
  const [editingGroup, setEditingGroup] = useState(null)
  useEffect(() => subscribePrefs(() => {
    setGroups(getPref('ytdPanel_groups', {}) || {})
  }), [])
  const setTickerGroup = (ticker, name) => {
    const clean = String(name || '').trim().slice(0, 40)
    const next = { ...groups }
    if (clean) next[ticker] = clean; else delete next[ticker]
    setGroups(next); setPref('ytdPanel_groups', next)
  }
  const groupNames = [...new Set(Object.values(groups))].sort((a, b) => a.localeCompare(b))
  const toggleGroupView = () => { const v = !groupView; setGroupView(v); setPref('ytdPanel_groupView', v) }
  const toggleCollapsed = (g) => {
    const next = collapsedGroups.includes(g) ? collapsedGroups.filter(x => x !== g) : [...collapsedGroups, g]
    setCollapsedGroups(next); setPref('ytdPanel_groupsCollapsed', next)
  }
  const [symbolDates, setSymbolDates] = useState(() => {
    return getPref(LS_SYMBOL_KEY, {})
  })
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [editingSymbol, setEditingSymbol] = useState(null)
  const [editDraft, setEditDraft] = useState('')
  const [costOverrides, setCostOverrides] = useState(() => {
    try { return JSON.parse(localStorage.getItem(costKey(broker)) || '{}') } catch { return {} }
  })
  const [editingCost, setEditingCost] = useState(null)
  const [costError, setCostError] = useState(null)
  const [costDraft, setCostDraft] = useState('')
  const [sortField, setSortField] = useState('ticker')
  const [sortDir, setSortDir] = useState('asc')
  const [livePrices, setLivePrices] = useState({})
  const [stockHoldings, setStockHoldings] = useState({})
  const [stockDebug, setStockDebug] = useState(null)
  const [search, setSearch] = useState('')
  // Hidden tickers change the totals, so they must follow the user too.
  const [hiddenTickers, setHiddenTickers] = useState(() => getPref(hiddenKey(broker), loadHidden(broker)))
  const [showHiddenList, setShowHiddenList] = useState(false)
  const [showColumnEditor, setShowColumnEditor] = useState(false)
  // The table header is sticky at z-index 500 (global `thead` rule in
  // index.css), so an absolutely positioned dropdown inside the toolbar landed
  // underneath it. Same problem the spread and history popovers already solve
  // here: render to document.body and position from the button's rect, which
  // is immune to whatever stacking context an ancestor introduces.
  /**
   * Getting at a wide table's horizontal scroll.
   *
   * The scrollbar belongs to the container, so on a table this tall it sits
   * below every row — you scroll the whole page down to reach it, drag, then
   * scroll back up to read what you moved to.
   *
   * Two ways out, neither replacing the normal bar:
   *  - shift + wheel pans, handled explicitly rather than trusting the browser
   *    to route it to the right element;
   *  - a proxy scrollbar pinned to the bottom of the viewport, shown only while
   *    the table is on screen AND its own bar is scrolled out of sight.
   */
  const tableWrapRef = useRef(null)
  const proxyRef = useRef(null)
  const [proxy, setProxy] = useState(null)   // { left, width, scrollWidth }

  useEffect(() => {
    const el = tableWrapRef.current
    if (!el) return
    const onWheel = (e) => {
      if (!e.shiftKey) return
      const canScroll = el.scrollWidth > el.clientWidth + 1
      if (!canScroll) return
      e.preventDefault()
      el.scrollLeft += (e.deltaY || e.deltaX)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  useEffect(() => {
    const measure = () => {
      const el = tableWrapRef.current
      if (!el) { setProxy(null); return }
      const r = el.getBoundingClientRect()
      const vh = window.innerHeight
      const scrollable = el.scrollWidth > el.clientWidth + 1
      // On screen, but with its own scrollbar below the fold.
      const onScreen = r.top < vh && r.bottom > 0
      const ownBarHidden = r.bottom > vh - 4
      if (!scrollable || !onScreen || !ownBarHidden) { setProxy(null); return }
      setProxy({ left: r.left, width: r.width, scrollWidth: el.scrollWidth })
    }
    measure()
    window.addEventListener('scroll', measure, true)
    window.addEventListener('resize', measure)
    const t = setInterval(measure, 1000)   // columns and rows change under it
    return () => {
      window.removeEventListener('scroll', measure, true)
      window.removeEventListener('resize', measure)
      clearInterval(t)
    }
  }, [])

  const colBtnRef = useRef(null)
  const hiddenBtnRef = useRef(null)
  const [colAnchor, setColAnchor] = useState(null)
  const [hiddenAnchor, setHiddenAnchor] = useState(null)

  /**
   * Anchor a toolbar dropdown below its button, in viewport coordinates.
   *
   * Shared by the two dropdowns in this toolbar because they had the same bug:
   * both were absolutely positioned under a table header that is sticky at
   * z-index 500, and both lost. Re-anchored on scroll and resize since the
   * panel is fixed and would otherwise drift away from its button.
   */
  const useDropdownAnchor = (open, ref, setAnchor, width) => {
    useEffect(() => {
      if (!open) { setAnchor(null); return }
      const place = () => {
        const r = ref.current?.getBoundingClientRect()
        if (!r) return
        // Keep it on screen: a button near the right edge would otherwise push
        // the panel past the viewport on a phone.
        setAnchor({
          top: r.bottom + 4,
          left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)),
        })
      }
      place()
      window.addEventListener('scroll', place, true)
      window.addEventListener('resize', place)
      return () => {
        window.removeEventListener('scroll', place, true)
        window.removeEventListener('resize', place)
      }
    }, [open])
  }

  useDropdownAnchor(showColumnEditor, colBtnRef, setColAnchor, 260)
  useDropdownAnchor(showHiddenList, hiddenBtnRef, setHiddenAnchor, 260)

  // Click outside closes them. They are portalled, so neither sits inside its
  // button's wrapper any more, and the button has to be excluded explicitly or
  // its own mousedown closes the panel and the click reopens it.
  useEffect(() => {
    if (!showColumnEditor && !showHiddenList) return
    const onDown = (e) => {
      if (showColumnEditor && !colBtnRef.current?.contains(e.target)
          && !e.target.closest?.('[data-column-editor]')) setShowColumnEditor(false)
      if (showHiddenList && !hiddenBtnRef.current?.contains(e.target)
          && !e.target.closest?.('[data-hidden-list]')) setShowHiddenList(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [showColumnEditor, showHiddenList])
  // "Last time RDDT was at 153, where was I?" — for a covered-call book the
  // shares are worth the same at the same price, so any difference is premium
  // and decay, which is the overlay earning its keep or not.
  // Which ticker's spreads are open, and where the popover should sit.
  const [spreadFor, setSpreadFor] = useState(null)
  const [spreadAnchor, setSpreadAnchor] = useState(null)
  const [spreadLegs, setSpreadLegs] = useState([])
  const toggleSpreads = (ticker, legs, el) => {
    if (spreadFor === ticker) { setSpreadFor(null); setSpreadAnchor(null); return }
    if (el) {
      const box = el.getBoundingClientRect()
      // Left as well as right: this column sits near the right edge of a very
      // wide table, and anchoring only by its right edge put the popup where
      // you had to scroll sideways to reach it.
      setSpreadAnchor({ top: box.bottom, left: box.left, right: window.innerWidth - box.right })
    }
    setSpreadLegs(Array.isArray(legs) ? legs : [])
    setSpreadFor(ticker)
  }

  // What Options Total is made of. Same shape as the spreads popover: the
  // number on its own could not say whether a result came from short calls,
  // puts, or something bought — which is most of what you'd want to know from
  // it.
  const [splitFor, setSplitFor] = useState(null)
  const [splitAnchor, setSplitAnchor] = useState(null)
  const [splitRow, setSplitRow] = useState(null)
  const toggleSplit = (row, el) => {
    if (splitFor === row.ticker) { setSplitFor(null); setSplitAnchor(null); return }
    if (el) {
      const box = el.getBoundingClientRect()
      setSplitAnchor({ top: box.bottom, left: box.left, right: window.innerWidth - box.right })
    }
    setSplitRow(row)
    setSplitFor(row.ticker)
  }

  // Leg-by-leg detail behind Day Options. Already on the row, so unlike the
  // spreads popover there is nothing to fetch and nothing to show a spinner for.
  const [dayFor, setDayFor] = useState(null)
  const [dayAnchor, setDayAnchor] = useState(null)
  const [dayRow, setDayRow] = useState(null)
  const toggleDayLegs = (row, el) => {
    if (dayFor === row.ticker) { setDayFor(null); setDayAnchor(null); return }
    if (el) {
      const box = el.getBoundingClientRect()
      setDayAnchor({ top: box.bottom, left: box.left, right: window.innerWidth - box.right })
    }
    setDayRow(row)
    setDayFor(row.ticker)
  }

  // Per-leg detail behind the Theta figure. Fed by the server for the all-legs
  // scope and by shortCallTheta for the short-call scope, normalised to one shape.
  const [thetaFor, setThetaFor] = useState(null)
  const [thetaAnchor, setThetaAnchor] = useState(null)
  const [thetaPayload, setThetaPayload] = useState(null)
  const openThetaLegs = (row, legs, baseline, el) => {
    if (thetaFor === row.ticker) { setThetaFor(null); setThetaAnchor(null); return }
    if (el) {
      const box = el.getBoundingClientRect()
      setThetaAnchor({ top: box.bottom, left: box.left })
    }
    setThetaPayload({ ticker: row.ticker, legs, baseline })
    setThetaFor(row.ticker)
  }

  const [histFor, setHistFor] = useState(null)
  const [hist, setHist] = useState({ loading: false, visits: [], band: null, error: null })

  /**
   * Previous visits to this price, priced by the SAME as-of view.
   *
   * The dates come from a lightweight lookup, but each figure is then fetched
   * from /api/options-pnl/ytd?asOf=<date> — the exact endpoint behind the as-of
   * screen, which has been checked against reality. Computing it separately is
   * what kept producing numbers that disagreed with it: first from stale
   * snapshots, then from a recomputation on a different basis. Reusing it means
   * a row here and the same date in as-of cannot differ.
   *
   * It also means Net + Open rather than Net, because that view estimates the
   * open option leg with Black-Scholes at the underlying's close on the day —
   * marked as an estimate there, and no less of one here.
   */
  // Column order follows the USER, not the device — reordering on a laptop is
  // the whole point, because dragging headers on a phone barely works.
  const [columnOrder, setColumnOrder] = useState(() => getPref(colKey(broker), []))
  const saveColumnOrder = (next) => {
    setColumnOrder(next)
    setPref(colKey(broker), next)
  }
  const [dragKey, setDragKey] = useState(null)
  const [dragOverKey, setDragOverKey] = useState(null)

  const [lastUpdated, setLastUpdated] = useState(null)
  // Ordinary tax rate reused from the Tax Center's saved plan (options + short-term
  // gains are taxed at this rate). Defaults to 24% if the Tax tab hasn't been set.
  const [taxRate] = useState(() => {
    try { const p = JSON.parse(localStorage.getItem('taxCenter_plan') || '{}'); return parseFloat(p.ordinaryRate) || 24 } catch { return 24 }
  })

  // Where to draw the popover, in viewport coordinates. Needed because it's
  // portalled out of the table and so has no positioned ancestor to sit under.
  const [histAnchor, setHistAnchor] = useState(null)
  // Per-ticker drill-down: the individual contracts behind a row, with the mark
  // each one got and where that mark came from.
  const [openRow, setOpenRow] = useState(null)
  const [rowDetail, setRowDetail] = useState({ loading: false, data: null, error: null })
  // The contracts popup is anchored to the + button, and carries the row's own
  // stock figures because it renders outside the row and can't read them.
  const [rowDetailAnchor, setRowDetailAnchor] = useState(null)
  const [rowDetailStock, setRowDetailStock] = useState(null)
  const [earnFor, setEarnFor] = useState(null)

  // ── P&L-vs-price curve ──────────────────────────────────────────────────
  // The rows carry openScenario — the same repricing at twelve fixed
  // percentages — but not the legs behind it, and the curve needs the legs.
  // They come from the endpoint the Dashboard's chart already uses, fetched on
  // the first click rather than with the table: it prices every contract
  // through Polygon, which is too much to spend on a panel most visits never
  // open a curve from. Cached after that, so the second ticker is instant.
  const [payoffTicker, setPayoffTicker] = useState(null)
  const [openLegs, setOpenLegs] = useState({ loading: false, positions: null, stockPrices: {}, error: null })

  // Status dot inputs: unpriced open legs, earnings and ex-dates. All cheap or
  // cached server side, and shared with the dashboard panels.
  const [statusInputs, setStatusInputs] = useState(null)
  useEffect(() => {
    let alive = true
    const bq = brokerQuery(broker)
    Promise.all([
      fetchShared(withQuery('/api/insights', bq)),
      fetchShared(withQuery('/api/earnings', bq), 30 * 60000),
      fetchShared(withQuery('/api/dividend-schedule', bq), 30 * 60000),
    ]).then(([ins, earn, divs]) => {
      if (!alive || !ins?.success) return
      const legsBy = {}
      for (const l of ins.openLegs || []) (legsBy[l.ticker] ||= []).push(l)
      const exBy = {}
      for (const d of (divs?.success ? divs.events : []) || []) (exBy[d.ticker] ||= []).push(d.exDate)
      const earnBy = Object.fromEntries(((earn?.success ? earn.upcoming : []) || []).map(e => [e.ticker, e.earningsDate]))
      setStatusInputs({ today: ins.today, legsBy, exBy, earnBy })
    })
    return () => { alive = false }
  }, [broker])
  const statusFor = (row) => {
    if (!statusInputs) return []
    const { today, legsBy, exBy, earnBy } = statusInputs
    if (!legsBy[row.ticker] && !(row.stockPosition > 0)) return []
    return tickerStatus({ price: row.stockCurrentPrice, legs: legsBy[row.ticker] || [],
      earningsDate: earnBy[row.ticker], exDates: exBy[row.ticker] || [], today })
  }

  // Fetched once and shared by everything that needs individual legs: the payoff
  // curve and the short-calls-only Theta scope. Both are opt-in for the same
  // reason -- this endpoint prices every contract through Polygon, which is too
  // much to spend on a panel most visits never ask either question from.
  const ensureOpenLegs = async () => {
    if (openLegs.positions || openLegs.loading) return
    setOpenLegs(s => ({ ...s, loading: true, error: null }))
    try {
      const q = broker && broker !== 'all' ? `?broker=${encodeURIComponent(broker)}` : ''
      const r = await fetch(`/api/options-pnl/open-positions${q}`, { credentials: 'include' })
      const d = await r.json()
      if (d?.success) setOpenLegs({ loading: false, positions: d.positions || [], stockPrices: d.stockPrices || {}, error: null })
      else setOpenLegs({ loading: false, positions: null, stockPrices: {}, error: d?.error || 'Could not load open contracts' })
    } catch (e) {
      setOpenLegs({ loading: false, positions: null, stockPrices: {}, error: e.message })
    }
  }

  // The Breakeven column needs every ticker's legs, so in a live view they are
  // loaded with the table instead of waiting for a chart click. Reset on a
  // broker switch: the legs are per broker and would otherwise go stale.
  useEffect(() => { setOpenLegs({ loading: false, positions: null, stockPrices: {}, error: null }) }, [broker])
  // Only once the table itself has loaded: that endpoint walks every contract
  // through Polygon, and started alongside the table it held the table's own
  // request up and left the grid on Loading.
  useEffect(() => { if (!asOf && data && !loading && !openLegs.positions && !openLegs.loading && !openLegs.error) ensureOpenLegs() }, [asOf, openLegs, broker, data, loading])
  const preparedByTicker = React.useMemo(() => {
    const out = {}
    for (const l of openLegs.positions || []) {
      const spot = openLegs.stockPrices?.[l.ticker] || l.stockPrice || 0
      ;(out[l.ticker] ||= []).push(prepareLeg(l, spot))
    }
    return out
  }, [openLegs])
  const breakevenCache = useRef(new Map())

  // Open verticals per ticker, paired by pairSpreads so this column, the
  // Spreads panel and the roll pill all agree on what a spread is. Value is
  // what it costs (or pays) to close both legs at their marks right now.
  const openSpreadsByTicker = React.useMemo(() => {
    if (!openLegs.positions) return {}
    const out = {}
    for (const sp of pairSpreads(openLegs.positions).spreads) {
      const g = out[sp.ticker] ||= { pnl: 0, nowCost: 0, credit: 0, maxLoss: 0, count: 0, priced: true, breached: false, list: [] }
      g.pnl += sp.pnl; g.nowCost += sp.nowCost; g.credit += sp.credit; g.maxLoss += sp.maxLoss
      g.count += 1
      if (!sp.priced) g.priced = false
      if (sp.breached) g.breached = true
      g.list.push(sp)
    }
    return out
  }, [openLegs])

  const openPayoff = async (ticker) => {
    setPayoffTicker(ticker)
    await ensureOpenLegs()
  }

  // Which legs the Theta column is about. 'all' is the server's figure over every
  // open leg; 'sc' is short CALLS that are not part of a vertical, computed here
  // because what counts as a spread is decided by pairSpreads -- deliberately
  // client-side so SpreadsPanel and the roll pill can never disagree about it.
  const [thetaScope, setThetaScope] = useState(() => getPref('ytdPanel_thetaScope', 'all'))
  const changeThetaScope = (v) => {
    setThetaScope(v)
    setPref('ytdPanel_thetaScope', v)
    if (v === 'sc') ensureOpenLegs()
  }
  useEffect(() => { if (thetaScope === 'sc') ensureOpenLegs() }, [thetaScope, broker])

  const toggleRowDetail = async (ticker, el, stock) => {
    if (openRow === ticker) { setOpenRow(null); setRowDetailAnchor(null); return }
    if (el) {
      const box = el.getBoundingClientRect()
      setRowDetailAnchor({ top: box.bottom, left: box.left })
    }
    setRowDetailStock(stock || null)
    setOpenRow(ticker)
    setRowDetail({ loading: true, data: null, error: null })
    try {
      const q = broker && broker !== 'all' ? `&broker=${encodeURIComponent(broker)}` : ''
      const r = await fetch(`/api/debug-open-breakdown?ticker=${encodeURIComponent(ticker)}${q}`, { credentials: 'include' })
      const d = await r.json()
      setRowDetail(d?.error
        ? { loading: false, data: null, error: d.error }
        : { loading: false, data: d, error: null })
    } catch (e) {
      setRowDetail({ loading: false, data: null, error: 'Could not load' })
    }
  }
  const [histNow, setHistNow] = useState({ price: 0, value: null })

  const togglePriceHistory = async (ticker, price, el, nowValue) => {
    if (histFor === ticker) { setHistFor(null); setHistAnchor(null); return }
    if (!(price > 0)) return
    if (el) {
      const box = el.getBoundingClientRect()
      setHistAnchor({ top: box.bottom, right: window.innerWidth - box.right })
    }
    // Carried alongside, because the popover no longer lives inside the row and
    // can't read its values.
    setHistNow({ price, value: nowValue })
    setHistFor(ticker)
    setHist({ loading: true, visits: [], band: null, error: null })

    const effStart = symbolDates[ticker] || globalStart
    const brokerQ = broker && broker !== 'all' ? `&broker=${encodeURIComponent(broker)}` : ''

    try {
      const datesRes = await fetch(
        `/api/price-history-pnl/${encodeURIComponent(ticker)}?price=${price}&startDate=${effStart}${brokerQ}`,
        { credentials: 'include' })
      const datesData = await datesRes.json()
      if (!datesData?.success) throw new Error(datesData?.error || 'Could not load')
      const dates = datesData.visits || []
      if (dates.length === 0) {
        setHist({ loading: false, visits: [], band: datesData.band, error: null })
        return
      }

      // In parallel — each is a full as-of computation, and four in sequence is
      // a noticeable wait on a popover.
      const priced = await Promise.all(dates.map(async d => {
        try {
          const p = new URLSearchParams({ startDate: effStart, asOf: d.date })
          if (broker && broker !== 'all') p.set('broker', broker)
          const res = await fetch(`/api/options-pnl/ytd?${p}`, { credentials: 'include' })
          const data = await res.json()
          const row = (data?.byUnderlying || []).find(x => x.ticker === ticker)
          if (!row) return { ...d, netPlusOpen: null }
          // Assembled exactly as the panel's own column is.
          const stockPnl = (row.stockUnrealizedPnL || 0) + (row.stockRealizedPnL || 0)
          const net = (row.totalRealized || 0) + stockPnl
          return {
            ...d,
            netPlusOpen: Math.round((net + (row.openUnrealizedPnL || 0)) * 100) / 100,
            net: Math.round(net * 100) / 100,
            openPnl: row.openUnrealizedPnL ?? null,
            shares: row.stockPosition ?? null,
            // The four terms Net + Open is made of, kept so the change since
            // this date can be explained rather than just measured. They were
            // fetched and thrown away before.
            parts: {
              optionsRealized: Math.round((row.totalRealized || 0) * 100) / 100,
              stockRealized: Math.round((row.stockRealizedPnL || 0) * 100) / 100,
              stockUnrealized: Math.round((row.stockUnrealizedPnL || 0) * 100) / 100,
              openOptions: Math.round((row.openUnrealizedPnL || 0) * 100) / 100,
            },
          }
        } catch {
          return { ...d, netPlusOpen: null }
        }
      }))

      setHist({ loading: false, visits: priced, band: datesData.band, error: null })
    } catch (e) {
      setHist({ loading: false, visits: [], band: null, error: e.message || 'Could not load' })
    }
  }

  const refDate = React.useMemo(() => {
    const m = { '1W': [0, 7], '1M': [1, 0], '3M': [3, 0], '6M': [6, 0], '1Y': [12, 0] }[refPeriod]
    if (!m) return null
    const d = new Date()
    d.setMonth(d.getMonth() - m[0]); d.setDate(d.getDate() - m[1])
    return d.toLocaleDateString('en-CA')
  }, [refPeriod])
  const refTickers = (data?.byUnderlying || []).map(r => r.ticker).filter(Boolean).sort().join(',')
  useEffect(() => {
    if (!refDate || !refTickers) { setRefPrices({ date: null, prices: {}, loading: false }); return }
    let alive = true
    setRefPrices(s => ({ ...s, loading: s.date !== refDate }))
    fetch(`/api/prices-on-date?date=${refDate}&symbols=${encodeURIComponent(refTickers)}`, { credentials: 'include' })
      .then(r => r.json())
      .then(j => { if (alive) setRefPrices({ date: refDate, prices: j?.success ? j.prices || {} : {}, loading: false }) })
      .catch(() => { if (alive) setRefPrices(s => ({ ...s, loading: false })) })
    return () => { alive = false }
  }, [refDate, refTickers])

  const fetchData = useCallback(async (overrideGlobal, overrideSymbolDates, quiet = false) => {
    if (!quiet) setLoading(true)
    setError(null)
    try {
      const gs = overrideGlobal ?? globalStart
      const sd = overrideSymbolDates ?? symbolDates
      const params = new URLSearchParams({ startDate: gs })
      if (Object.keys(sd).length > 0) params.set('symbolDates', JSON.stringify(sd))
      if (asOf) params.set('asOf', asOf)
      if (broker && broker !== 'all') params.set('broker', broker)
      const res = await fetch(`/api/options-pnl/ytd?${params}`, { credentials: 'include' })
      const json = await res.json()
      if (json.success) { setData(json); setLastUpdated(Date.now()) }
      else setError(json.error)
    } catch (e) {
      setError(e.message)
    } finally {
      if (!quiet) setLoading(false)
    }
  }, [globalStart, symbolDates, asOf, broker])

  useEffect(() => { fetchData() }, [])
  // Refetch when the as-of date changes (or is cleared back to live).
  //
  // Skipping the first run matters: a dependency effect fires on mount as well
  // as on change, so this and the broker effect below each issued their own
  // identical request alongside the mount fetch — three calls to an endpoint
  // that takes a couple of seconds, every time the panel opened. They are
  // change handlers, and should only run on a change.
  // Full mode: refetch the grid when its as-of date changes (or clears back to
  // live). Skips the mount run -- the mount fetch already covers it.
  const firstAsOf = useRef(true)
  useEffect(() => {
    if (firstAsOf.current) { firstAsOf.current = false; return }
    fetchData(undefined, undefined, true)
  }, [asOf])

  // Side-by-side mode: the same endpoint and period as the grid, as of the
  // picked date, kept per ticker for whichever as-of columns are chosen.
  useEffect(() => {
    if (!sideAsOf) { setAsOfRows({ loading: false, byTicker: null, error: null }); return }
    let alive = true
    setAsOfRows(s => ({ ...s, loading: true, error: null }))
    const params = new URLSearchParams({ startDate: globalStart, asOf: sideAsOf })
    if (Object.keys(symbolDates).length > 0) params.set('symbolDates', JSON.stringify(symbolDates))
    if (broker && broker !== 'all') params.set('broker', broker)
    fetch(`/api/options-pnl/ytd?${params}`, { credentials: 'include' })
      .then(r => r.json())
      .then(json => {
        if (!alive) return
        if (!json.success) { setAsOfRows({ loading: false, byTicker: null, error: json.error || 'Could not load' }); return }
        const byTicker = {}
        for (const row of json.byUnderlying || []) byTicker[row.ticker] = row
        setAsOfRows({ loading: false, byTicker, error: null })
      })
      .catch(e => { if (alive) setAsOfRows({ loading: false, byTicker: null, error: e.message }) })
    return () => { alive = false }
  }, [sideAsOf, globalStart, symbolDates, broker])
  // ...and when the broker tab changes. Stock holdings have to refetch too, or
  // the Shares / Avg Cost / Stock P&L columns would keep showing every broker
  // while the options columns beside them show only the selected one.
  const firstBroker = useRef(true)
  useEffect(() => {
    // Same reason as above: on mount the mount-effect already fetched. The other
    // three calls here are cheap and are wanted on first render, so only the
    // expensive one is skipped.
    if (firstBroker.current) firstBroker.current = false
    else fetchData(undefined, undefined, true)
    fetchStockHoldings()
    fetchCostOverrides()
    // Hidden tickers are per broker, so swap in this tab's list.
    setHiddenTickers(getPref(hiddenKey(broker), loadHidden(broker)))
    setColumnOrder(getPref(colKey(broker), []))
    setShowHiddenList(false)
    setShowColumnEditor(false)
  }, [broker])

  // The server's copy arrives after first paint; adopt it when it does so a
  // layout set on another device shows up without a reload.
  useEffect(() => subscribePrefs(() => {
    setColumnOrder(getPref(colKey(broker), []))
    setHiddenTickers(getPref(hiddenKey(broker), loadHidden(broker)))
    // The period is part of what the numbers mean, so if this user's saved one
    // differs from what this device opened with, adopt it and refetch. Guarded
    // on a real change — an unconditional refetch here would fire on every
    // preference load.
    const savedStart = getPref(LS_GLOBAL_KEY, null)
    const savedDates = getPref(LS_SYMBOL_KEY, null)
    const startChanged = savedStart && savedStart !== globalStart
    const datesChanged = savedDates && JSON.stringify(savedDates) !== JSON.stringify(symbolDates)
    if (startChanged) setGlobalStart(savedStart)
    if (datesChanged) setSymbolDates(savedDates)
    if (startChanged || datesChanged) {
      fetchData(startChanged ? savedStart : globalStart, datesChanged ? savedDates : symbolDates, true)
    }
  }), [broker, globalStart, symbolDates, fetchData])

  // Fetch stock holdings + cost overrides from server on mount.
  // Scoped to the broker tab so Shares / Avg Cost / Stock P&L match the
  // options columns beside them.
  const fetchStockHoldings = () => {
    const q = broker && broker !== 'all' ? `?broker=${encodeURIComponent(broker)}` : ''
    fetch(`/api/stock-positions-with-prices${q}`, { credentials: 'include' })
      .then(r => r.json())
      .then(json => {
        setStockDebug(json)
        if (json.success && json.holdings.length > 0) {
          const map = {}
          json.holdings.forEach(h => { map[h.symbol] = h })
          setStockHoldings(map)
          const prices = {}
          json.holdings.forEach(h => { if (h.currentPrice > 0) prices[h.symbol] = h.currentPrice })
          setLivePrices(prices)
        }
      })
      .catch(e => setStockDebug({ error: e.message }))
  }

  const fetchCostOverrides = () => {
    const key = costKey(broker)
    const localData = (() => { try { return JSON.parse(localStorage.getItem(key) || '{}') } catch { return {} } })()
    const q = broker && broker !== 'all' ? `?broker=${encodeURIComponent(broker)}` : ''
    fetch(`/api/stock-cost-overrides${q}`, { credentials: 'include' })
      .then(r => r.json())
      .then(json => {
        if (!json.success) return
        const serverData = json.overrides || {}
        if (Object.keys(serverData).length > 0) {
          // Server has data — use it as source of truth
          setCostOverrides(serverData)
          localStorage.setItem(key, JSON.stringify(serverData))
        } else if (Object.keys(localData).length > 0 && broker && broker !== 'all') {
          // Server empty (e.g. after redeploy) but localStorage has data — restore
          // to server. Only from a single-broker tab: a merged-view cache has no
          // one broker to restore it to.
          setCostOverrides(localData)
          Object.entries(localData).forEach(([symbol, avgCost]) => {
            fetch(`/api/stock-cost-overrides/${symbol}`, {
              method: 'PUT', credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ avgCost, broker })
            }).catch(() => {})
          })
        } else {
          setCostOverrides(serverData)
        }
      })
      .catch(() => {})
  }

  useEffect(() => { fetchStockHoldings(); fetchCostOverrides() }, [])

  // Auto-refresh every 2 minutes (quietly — no loading flash) and whenever the tab
  // regains focus, so prices / option marks update without clicking Refresh.
  useEffect(() => {
    const tick = () => { fetchData(undefined, undefined, true); fetchStockHoldings() }
    const iv = setInterval(tick, 120 * 1000)
    const onVis = () => { if (!document.hidden) tick() }
    window.addEventListener('focus', tick)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      clearInterval(iv)
      window.removeEventListener('focus', tick)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [fetchData])

  const applyGlobalStart = (date) => {
    setGlobalStart(date)
    setPref(LS_GLOBAL_KEY, date)
    fetchData(date, symbolDates)
  }

  const saveSymbolDate = (ticker, date) => {
    const updated = { ...symbolDates }
    if (!date || date === globalStart) {
      delete updated[ticker]
    } else {
      updated[ticker] = date
    }
    setSymbolDates(updated)
    setPref(LS_SYMBOL_KEY, updated)
    setEditingSymbol(null)
    fetchData(globalStart, updated)
  }

  const clearSymbolDate = (ticker) => {
    const updated = { ...symbolDates }
    delete updated[ticker]
    setSymbolDates(updated)
    setPref(LS_SYMBOL_KEY, updated)
    fetchData(globalStart, updated)
  }

  // An override belongs to one broker's shares. From "All brokers" the server
  // picks the broker when only one holds the shares, and says so when two do.
  // The state only changes once the server has accepted it: updating first
  // showed the new cost and then lost it on the next refresh.
  const saveCostOverride = async (ticker, value) => {
    const num = parseFloat(value)
    if (!num || num <= 0) return
    const rounded = Math.round(num * 100) / 100
    try {
      const r = await fetch(`/api/stock-cost-overrides/${ticker}`, {
        method: 'PUT', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avgCost: rounded, broker: broker || 'all' })
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok || !d.success) { setCostError({ ticker, msg: d.error || `Save failed (${r.status})` }); return }
      setCostError(null)
      setEditingCost(null)
      if (broker && broker !== 'all') {
        const updated = { ...costOverrides, [ticker]: rounded }
        setCostOverrides(updated)
        localStorage.setItem(costKey(broker), JSON.stringify(updated))
      } else {
        fetchCostOverrides()
      }
      fetchData(undefined, undefined, true)
    } catch (e) {
      setCostError({ ticker, msg: `Save failed: ${e.message}` })
    }
  }

  const clearCostOverride = async (ticker) => {
    try {
      const r = await fetch(`/api/stock-cost-overrides/${ticker}?broker=${encodeURIComponent(broker || 'all')}`,
        { method: 'DELETE', credentials: 'include' })
      const d = await r.json().catch(() => ({}))
      if (!r.ok || !d.success) { setCostError({ ticker, msg: d.error || `Reset failed (${r.status})` }); return }
      setCostError(null)
      setEditingCost(null)
      if (broker && broker !== 'all') {
        const updated = { ...costOverrides }
        delete updated[ticker]
        setCostOverrides(updated)
        localStorage.setItem(costKey(broker), JSON.stringify(updated))
      } else {
        fetchCostOverrides()
      }
      fetchData(undefined, undefined, true)
    } catch (e) {
      setCostError({ ticker, msg: `Reset failed: ${e.message}` })
    }
  }

  const hideTicker = (t) => {
    const updated = [...new Set([...hiddenTickers, t])]
    setHiddenTickers(updated)
    setPref(hiddenKey(broker), updated)
  }

  const restoreTicker = (t) => {
    const updated = hiddenTickers.filter(x => x !== t)
    setHiddenTickers(updated)
    setPref(hiddenKey(broker), updated)
    if (updated.length === 0) setShowHiddenList(false)
  }


  const toggleSort = (field) => {
    if (sortField === field) setSortDir(d => d === 'asc' ? 'desc' : 'asc')
    else { setSortField(field); setSortDir('desc') }
  }

  const surface = isDark ? '#1e2130' : '#ffffff'
  const border = isDark ? '#2d3748' : '#e2e8f0'
  const text = isDark ? '#e2e8f0' : '#1a202c'
  const textMid = isDark ? '#94a3b8' : '#64748b'
  const headerBg = isDark ? '#151929' : '#f8fafc'
  const rowHover = isDark ? '#252d3d' : '#f8fafc'

  // Build a fallback stock lookup from pnlData (dashboard data) for when server-side data is missing
  const pnlLookup = {}
  pnlData.forEach(p => {
    if (!p.isOption && p.symbol) {
      pnlLookup[p.symbol] = {
        position: p.real?.position ?? p.avgCost?.position ?? 0,
        avgCost: p.real?.avgCostBasis ?? p.avgCost?.avgCostBasis ?? 0,
        currentPrice: p.currentPrice ?? 0,
        unrealizedPnL: p.real?.unrealizedPnL ?? 0
      }
    }
  })

  const q = search.trim().toUpperCase()
  const hiddenSet = new Set(hiddenTickers)
  // Every ticker in the period, shown or not — the picker needs the hidden ones
  // too, which is exactly what `rows` below filters out.
  const allTickers = [...new Set((data?.byUnderlying || []).map(r => r.ticker).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b))
  const setAllHidden = (list) => {
    const updated = [...new Set(list)]
    setHiddenTickers(updated)
    setPref(hiddenKey(broker), updated)
  }
  const toggleTickerVisible = (t) => {
    if (hiddenSet.has(t)) restoreTicker(t)
    else hideTicker(t)
  }
  // Rows now include stocks held without any options (hasOptions false). The
  // view filter narrows to one kind; totals below follow whatever is shown.
  const rows = (data?.byUnderlying || []).filter(r =>
    !hiddenSet.has(r.ticker) &&
    (!q || (r.ticker || '').toUpperCase().includes(q)) &&
    (rowView === 'all' ||
     (rowView === 'options' && r.hasOptions) ||
     (rowView === 'stock' && !r.hasOptions)))
  const stockOnlyCount = (data?.byUnderlying || []).filter(r => !r.hasOptions).length
  const sorted = [...rows].sort((a, b) => {
    const mul = sortDir === 'asc' ? 1 : -1
    const sv = (r) => sortField === 'openSpreadPnl' ? openSpreadsByTicker[r.ticker]?.pnl : r[sortField]
    const av = sv(a), bv = sv(b)
    if (typeof av === 'string' || typeof bv === 'string') {
      return mul * String(av ?? '').localeCompare(String(bv ?? ''))
    }
    return mul * ((av ?? 0) - (bv ?? 0))
  })

  const totalsFor = (list) => list.reduce((acc, r) => {
    // In as-of mode ignore live holdings/prices so the endpoint's historical values win.
    const sh = asOf ? null : stockHoldings[r.ticker]
    const fb = asOf ? null : pnlLookup[r.ticker]
    const pos = (sh?.position > 0 ? sh.position : null) ?? (fb?.position > 0 ? fb.position : null) ?? (r.stockPosition > 0 ? r.stockPosition : null)
    const computedCost = (sh?.avgCost > 0 ? sh.avgCost : null) ?? (fb?.avgCost > 0 ? fb.avgCost : null) ?? (r.stockAvgCost > 0 ? r.stockAvgCost : null)
    // The server already blended the override with post-start buys and booked
    // realized against the same basis; recomputing from the flat override here
    // would put one row's two halves on different bases.
    const avgCost = (r.stockCostUsed > 0 ? r.stockCostUsed : null) || costOverrides[r.ticker] || computedCost
    const price = (sh?.currentPrice > 0 ? sh.currentPrice : null) ?? (!asOf && livePrices[r.ticker] > 0 ? livePrices[r.ticker] : null) ?? (r.stockCurrentPrice > 0 ? r.stockCurrentPrice : null)
    const stockUnrealized = (pos > 0 && avgCost > 0 && price > 0)
      ? Math.round(pos * (price - avgCost) * 100) / 100
      : 0
    const stockPnL = stockUnrealized + (r.stockRealizedPnL || 0)
    // Portfolio-wide what-if: every underlying shocked by the same percentage
    // at once. Realized stays put; only the open side moves.
    const scPrice = (scenarioMove !== 0 && price > 0) ? price * (1 + scenarioMove / 100) : null
    const scStockPnL = scPrice
      ? ((pos > 0 && avgCost > 0) ? Math.round(pos * (scPrice - avgCost) * 100) / 100 : 0) + (r.stockRealizedPnL || 0)
      : stockPnL
    const scOpen = scenarioMove !== 0
      ? (r.openScenario?.[scenarioMove] ?? r.openUnrealizedPnL ?? 0)
      : (r.openUnrealizedPnL || 0)
    return {
      scenarioStockPnL: acc.scenarioStockPnL + scStockPnL,
      scenarioOpen: acc.scenarioOpen + scOpen,
      scenarioNetPlusOpen: acc.scenarioNetPlusOpen + (r.totalRealized || 0) + scStockPnL + scOpen,
      realizedShortCalls: acc.realizedShortCalls + (r.realizedShortCalls || 0),
      realizedLongCalls: acc.realizedLongCalls + (r.realizedLongCalls || 0),
      realizedShortPuts: acc.realizedShortPuts + (r.realizedShortPuts || 0),
      realizedLongPuts: acc.realizedLongPuts + (r.realizedLongPuts || 0),
      longPutSplit: addLongPuts(acc.longPutSplit, r.longPutSplit),
      totalRealized: acc.totalRealized + (r.totalRealized || 0),
      realizedExpired: acc.realizedExpired + (r.realizedExpired || 0),
      shortCallsThisWeek: acc.shortCallsThisWeek + (r.shortCallsThisWeek || 0),
      shortCallsLastWeek: acc.shortCallsLastWeek + (r.shortCallsLastWeek || 0),
      shortCallsWeekChange: acc.shortCallsWeekChange + (r.shortCallsWeekChange || 0),
      shortCallsLastWeekChange: acc.shortCallsLastWeekChange + (r.shortCallsLastWeekChange || 0),
      realizedExpiredCalls: acc.realizedExpiredCalls + (r.realizedExpiredCalls || 0),
      realizedExpiredPuts: acc.realizedExpiredPuts + (r.realizedExpiredPuts || 0),
      realizedSpreads: acc.realizedSpreads + (r.realizedSpreads || 0),
      realizedSpreadCalls: acc.realizedSpreadCalls + (r.realizedSpreadCalls || 0),
      realizedSpreadPuts: acc.realizedSpreadPuts + (r.realizedSpreadPuts || 0),
      taxableRealized: acc.taxableRealized + (r.totalRealized || 0) + (r.stockRealizedPnL || 0),
      openPremium: acc.openPremium + (r.openPremium || 0),
      openUnrealizedPnL: acc.openUnrealizedPnL + (r.openUnrealizedPnL || 0),
      openSpreadPnl: acc.openSpreadPnl + (openSpreadsByTicker[r.ticker]?.pnl || 0),
      openSpreadNowCost: acc.openSpreadNowCost + (openSpreadsByTicker[r.ticker]?.nowCost || 0),
      openProjectedPnL: acc.openProjectedPnL + (r.openProjected?.[projectMonths]?.pnl ?? r.openUnrealizedPnL ?? 0),
      // Week to date, summed the same way the rows compute it so the footer
      // agrees with the column above it.
      weekStockPnl: acc.weekStockPnl + ((pos > 0 && r.weekStartPrice > 0 && price > 0)
        ? Math.round(pos * (price - r.weekStartPrice) * 100) / 100 : 0),
      optionsThisWeek: acc.optionsThisWeek + (r.optionsThisWeek || 0),
      optionsOpenWeekChange: acc.optionsOpenWeekChange + (r.optionsOpenWeekChange || 0),
      // stockUnrealizedPnL carries realized too and feeds Net and the vs-Stock%
      // footer; stockUnrealizedOnly is what the Stock P&L column foots to.
      stockUnrealizedPnL: acc.stockUnrealizedPnL + stockPnL,
      stockUnrealizedOnly: acc.stockUnrealizedOnly + stockUnrealized,
      net: acc.net + (r.totalRealized || 0) + stockPnL,
      dayPnl: acc.dayPnl + (r.dayPnl || 0),
      // Summed independently of dayPnl, which is withheld entirely when a leg
      // can't be priced. A half that IS known still belongs in its own total.
      openExitPnL: acc.openExitPnL + (r.openExitPnL || 0),
      stockRealizedAll: acc.stockRealizedAll + (r.stockRealizedAll || 0),
      dayStockPnl: acc.dayStockPnl + (r.dayStockPnl || 0),
      dayOptionPnl: acc.dayOptionPnl + (r.dayOptionPnl || 0),
      // How much of the book is behind these totals. A figure built from half
      // the legs is a different number, not a slightly wrong one.
      openLegsPriced: acc.openLegsPriced + (r.openLegsPriced || 0),
      openLegsUnpriced: acc.openLegsUnpriced + (r.openLegsUnpriced || 0),
      dividends: acc.dividends + (r.dividends || 0),
      shares: acc.shares + (pos > 0 ? pos : 0),
      sharesValue: acc.sharesValue + (pos > 0 && price > 0 ? pos * price : 0),
      costBasis: acc.costBasis + ((pos > 0 && avgCost > 0) ? pos * avgCost : 0)
    }
  }, { openSpreadPnl: 0, openSpreadNowCost: 0, scenarioStockPnL: 0, scenarioOpen: 0, scenarioNetPlusOpen: 0, openExitPnL: 0, stockRealizedAll: 0, dayStockPnl: 0, dayOptionPnl: 0, realizedShortCalls: 0, realizedLongCalls: 0, realizedShortPuts: 0, realizedLongPuts: 0, totalRealized: 0, realizedExpired: 0, shortCallsThisWeek: 0, shortCallsLastWeek: 0, shortCallsWeekChange: 0, shortCallsLastWeekChange: 0, realizedExpiredCalls: 0, realizedExpiredPuts: 0, realizedSpreads: 0, realizedSpreadCalls: 0, realizedSpreadPuts: 0, taxableRealized: 0, openPremium: 0, openUnrealizedPnL: 0, openProjectedPnL: 0, weekStockPnl: 0, optionsThisWeek: 0, optionsOpenWeekChange: 0, stockUnrealizedPnL: 0, stockUnrealizedOnly: 0, net: 0, dayPnl: 0, costBasis: 0, openLegsPriced: 0, openLegsUnpriced: 0, dividends: 0, shares: 0, sharesValue: 0 })
  const totals = totalsFor(rows)

  /**
   * Record what this panel displayed, so "what did it say this morning" has an
   * answer. The figure is assembled here from the endpoint's rows plus live
   * prices and cost overrides, so it is recorded from here rather than
   * recomputed on the server — a history that disagrees with the thing it is a
   * history of would be worse than none.
   *
   * Fires once per fetch: setData() hands back a fresh object each time, so its
   * identity is the honest trigger. `totals` is rebuilt every render, so
   * depending on it would record on every keystroke.
   *
   * As-of and what-if views are never sent. One reconstructs a past day, the
   * other prices a hypothesis; filing either as "what it said" would poison the
   * record. The completeness counts go with the number, because a total built
   * from half the legs is a different number, not a slightly wrong one.
   */
  const lastRecorded = useRef(null)
  useEffect(() => {
    if (!data || rows.length === 0) return
    if (asOf || scenarioMove !== 0) return
    if (lastRecorded.current === data) return
    lastRecorded.current = data

    const r2 = v => Math.round((Number(v) || 0) * 100) / 100
    const netPlusOpen = r2(totals.net + totals.openUnrealizedPnL)
    if (!Number.isFinite(netPlusOpen)) return

    fetch('/api/net-open-snapshot', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        broker, periodStart: globalStart,
        net: r2(totals.net),
        openUnrealized: r2(totals.openUnrealizedPnL),
        netPlusOpen,
        totalRealized: r2(totals.totalRealized),
        stockPnl: r2(totals.stockUnrealizedPnL),
        dayPnl: r2(totals.dayPnl),
        legsPriced: totals.openLegsPriced,
        legsUnpriced: totals.openLegsUnpriced,
        tickers: rows.length,
        // Per name, so tomorrow's Day P&L check can say which one disagrees.
        // Price and shares go with it so the check can correct for the stock
        // having moved between this capture and the close.
        byTicker: Object.fromEntries(rows.map((r, i) => {
          const c = rowCtx(r, i)
          return [r.ticker, { n: r2(c.netPlusOpen), px: c.price || null, sh: c.pos || 0 }]
        }).filter(([, v]) => Number.isFinite(v.n))),
      }),
    }).catch(() => {})     // recording must never disturb the view
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, broker, globalStart, asOf, scenarioMove])

  // The snapshot the Day P&L check measures from. Fetched per data load, so a
  // refresh after the close picks up the new day's baseline.
  const [dayCheckSnap, setDayCheckSnap] = useState(null)
  useEffect(() => {
    if (!data || asOf) { setDayCheckSnap(null); return }
    let alive = true
    const p = new URLSearchParams({ broker: broker || 'all' })
    if (globalStart) p.set('periodStart', globalStart)
    fetch(`/api/net-open-snapshot/prev-close?${p}`, { credentials: 'include' })
      .then(r => r.json())
      .then(d => { if (alive) setDayCheckSnap(d?.success ? d.snapshot : null) })
      .catch(() => { if (alive) setDayCheckSnap(null) })
    return () => { alive = false }
  }, [data, broker, globalStart, asOf])

  const SortIcon = ({ field }) => {
    if (sortField !== field) return <span style={{ opacity: 0.3, fontSize: '10px' }}> ↕</span>
    return <span style={{ fontSize: '10px' }}> {sortDir === 'asc' ? '↑' : '↓'}</span>
  }

  const padCell = dense ? '3px 12px' : '10px 12px'
  const padPin  = dense ? '3px 4px'  : '10px 4px'

  const thStyle = (field) => ({
    padding: dense ? '5px 12px' : '10px 12px', textAlign: 'right', fontSize: '11px', fontWeight: '600',
    color: textMid, textTransform: 'uppercase', letterSpacing: '0.05em',
    cursor: 'pointer', userSelect: 'none', whiteSpace: 'nowrap',
    background: sortField === field ? (isDark ? '#1a2035' : '#f0f4ff') : headerBg,
    borderBottom: `2px solid ${border}`,
    // Keeps the column names in view through a long list. The page scrolls, not
    // a nested box, so this pins to the viewport rather than a container.
    position: 'sticky', top: 0, zIndex: 1,
  })


  /**
   * The legs behind one ticker's spread figure.
   *
   * The API has returned this detail all along and nothing ever showed it, so
   * "I don't remember trading a spread there" had no answer short of reading
   * JSON. It now includes any shares the broker created from a settlement,
   * because a spread taken to assignment is not finished when the options
   * settle: C's 137/138 booked +461.84 on the option legs and forced 100 shares
   * at $138 that had to be sold the next morning.
   */
  const spreadTip = (r) => {
    const legs = r.spreadLegDetail || []
    if (!legs.length) return ''
    const lines = legs.map(l => {
      const head = `${l.closed}  ${String(l.code || '').padEnd(6)}${String(l.side || '').padEnd(6)}`
        + `${fmt(l.pnl).padStart(10)}  ${l.contract}`
      if (!l.shares) return head
      const s = l.shares
      return `${head}\n      ${s.bought ? 'bought' : 'sold'} ${s.shares} shares @ ${fmt(s.price)}`
        + ` on ${s.date} (${s.via})`
    })
    return lines.join('\n') + (legs.some(l => l.shares)
      ? '\n\nShares under a leg were created by that settlement. What happened to'
        + ' them afterwards is an ordinary trade the export does not mark, so it is'
        + ' not netted in here — that part sits in Stock P&L.'
      : '')
  }

  // ── Column model ────────────────────────────────────────────────────────
  // Header, body and footer all map over ONE array, so their cell counts can't
  // drift apart — they were three hand-maintained lists of 21, 23 and 19 cells,
  // which is how a new column could silently misalign the whole table.
  //
  // Ticker is pinned: its sticky-left positioning depends on being first, and
  // that frozen column is what makes 20-odd columns of sideways scroll usable.

  // Short calls standing on their own, per ticker: today's P&L and the projection
  // at each horizon.
  //
  // "Short calls against the stock" means the ones NOT paired into a vertical, so
  // pairSpreads decides membership and only its `singles` leftovers count. A leg
  // 3-short against 2-long contributes its 1 unpaired contract, which is why
  // `remaining` is used rather than openContracts -- counting the whole leg would
  // credit this scope with premium the long leg has already spent.
  //
  // Today's figure comes from the same `singles` rather than the row, so the
  // horizon and its baseline cover exactly the same legs. Differencing a
  // short-call projection against the row's all-leg Open P&L is the bug this
  // column just had, and it would be reintroduced by using r.openUnrealizedPnL
  // here.
  const SC_HORIZON_YEARS = { '1W': 7 / 365.25, '2W': 14 / 365.25, '1M': 1 / 12, '2M': 2 / 12, '3M': 3 / 12, '6M': 6 / 12 }
  const shortCallTheta = (() => {
    if (thetaScope !== 'sc' || !openLegs.positions) return null
    const { singles } = pairSpreads(openLegs.positions)
    const byTicker = {}
    for (const leg of singles) {
      if (leg.isLong || leg.optionType !== 'call') continue
      const spot = openLegs.stockPrices?.[leg.ticker] || leg.stockPrice || 0
      if (!(spot > 0)) continue
      const g = byTicker[leg.ticker] || (byTicker[leg.ticker] = { spot, legs: [] })
      // Only the unpaired contracts, priced as a leg of that size.
      g.legs.push(prepareLeg({ ...leg, openContracts: leg.remaining }, spot))
    }
    const out = {}
    for (const [ticker, g] of Object.entries(byTicker)) {
      const now = projectedPnl(g.legs, g.spot, 0)
      out[ticker] = {
        now: now.pnl,
        legs: g.legs.length,
        unpriced: now.unpriced,
        byHorizon: Object.fromEntries(Object.entries(SC_HORIZON_YEARS).map(([k, yrs]) => {
          const r = projectedPnl(g.legs, g.spot, yrs)
          return [k, { pnl: r.pnl, expiredLegs: r.expired, totalLegs: r.total }]
        })),
        // Per leg, in the SAME shape the server sends for the all-legs scope, so
        // one popover reads both without knowing which produced it.
        projectionLegs: g.legs.map(leg => ({
          strike: leg.strike, type: leg.optionType, expiry: leg.expiry,
          side: leg.isLong ? 'long' : 'short', contracts: leg.openContracts,
          mark: leg.markPrice,
          nowPnl: projectedPnl([leg], g.spot, 0).pnl,
          byHorizon: Object.fromEntries(Object.entries(SC_HORIZON_YEARS).map(([k, yrs]) => {
            const r = projectedPnl([leg], g.spot, yrs)
            return [k, { pnl: r.pnl, expired: r.expired > 0, projMark: null }]
          })),
        })),
      }
    }
    return out
  })()

  // Everything a row's cells need, computed once per row instead of per cell.
  const rowCtx = (row, i) => {
    const sh = asOf ? null : stockHoldings[row.ticker]
    const fb = asOf ? null : pnlLookup[row.ticker]
    const pos = (sh?.position > 0 ? sh.position : null) ?? (fb?.position > 0 ? fb.position : null) ?? (row.stockPosition > 0 ? row.stockPosition : null)
    const computedCost = (sh?.avgCost > 0 ? sh.avgCost : null) ?? (fb?.avgCost > 0 ? fb.avgCost : null) ?? (row.stockAvgCost > 0 ? row.stockAvgCost : null)
    const hasManualCost = !!costOverrides[row.ticker]
    const avgCost = (row.stockCostUsed > 0 ? row.stockCostUsed : null) || costOverrides[row.ticker] || computedCost
    // What blending the override with later trades would have produced. The
    // server no longer uses it as the basis, but an override that differs from
    // it is worth seeing rather than guessing at.
    const blendedCost = row.stockCostComputed > 0 ? row.stockCostComputed : null
    const blendDiffers = hasManualCost && blendedCost != null
      && Math.abs(blendedCost - avgCost) >= 0.005
    const effectiveCost = (pos > 0 && avgCost > 0)
      ? Math.round((avgCost - (row.totalRealized || 0) / pos) * 100) / 100
      : null
    const price = (sh?.currentPrice > 0 ? sh.currentPrice : null) ?? (!asOf && livePrices[row.ticker] > 0 ? livePrices[row.ticker] : null) ?? (row.stockCurrentPrice > 0 ? row.stockCurrentPrice : null)
    const stockUnrealized = (pos > 0 && avgCost > 0 && price > 0) ? Math.round(pos * (price - avgCost) * 100) / 100 : 0
    // Week to date on the shares held: dollars first, because "how much am I up
    // or down on this name this week" is a dollar question. Uses the same pos
    // and price as every other figure in the row, so a manual override applies
    // here too.
    const wkRef = row.weekStartPrice > 0 ? row.weekStartPrice : null
    const weekStockPnl = (pos > 0 && wkRef && price > 0)
      ? Math.round(pos * (price - wkRef) * 100) / 100 : null
    const weekStockPct = (wkRef && price > 0)
      ? Math.round(((price - wkRef) / wkRef) * 10000) / 100 : null
    const stockRealized = row.stockRealizedPnL || 0
    const hasStock = (pos > 0 && avgCost > 0 && price > 0) || row.stockRealizedPnL != null
    const stockPnl = hasStock ? Math.round((stockUnrealized + stockRealized) * 100) / 100 : null
    const net = Math.round(((row.totalRealized || 0) + (stockPnl || 0)) * 100) / 100
    const netPlusOpen = Math.round((net + (row.openUnrealizedPnL || 0)) * 100) / 100
    const costBasis = (pos > 0 && avgCost > 0) ? pos * avgCost : null
    const returnPct = (costBasis && costBasis > 0) ? Math.round((netPlusOpen / costBasis) * 1000) / 10 : null
    const vsStockPct = (stockPnl != null && stockPnl !== 0) ? Math.round(((netPlusOpen - stockPnl) / Math.abs(stockPnl)) * 1000) / 10 : null
    const taxableRealized = (row.totalRealized || 0) + (row.stockRealizedPnL || 0)

    // ── What-if ──
    // Shares reprice linearly, so the stock side is shifted here rather than
    // fetched. Options come from the server, which repriced each contract with
    // Black–Scholes at the shocked underlying. Realized P&L is untouched: it's
    // already banked and a price move can't reach it.
    let sc = null
    if (scenarioMove !== 0) {
      const scPrice = price > 0 ? price * (1 + scenarioMove / 100) : null
      const scStockUnrealized = (pos > 0 && avgCost > 0 && scPrice > 0)
        ? Math.round(pos * (scPrice - avgCost) * 100) / 100
        : 0
      const scStockPnl = hasStock ? Math.round((scStockUnrealized + stockRealized) * 100) / 100 : null
      // Falls back to today's open P&L when a ticker has no repriced option —
      // no contracts, or no vol could be backed out of its mark.
      const scOpen = row.openScenario?.[scenarioMove] ?? row.openUnrealizedPnL ?? 0
      const scNetPlusOpen = Math.round((((row.totalRealized || 0) + (scStockPnl || 0)) + scOpen) * 100) / 100
      sc = {
        price: scPrice,
        stockPnl: scStockPnl,
        open: scOpen,
        hasOptionModel: row.openScenario?.[scenarioMove] != null,
        netPlusOpen: scNetPlusOpen,
        delta: Math.round((scNetPlusOpen - netPlusOpen) * 100) / 100,
      }
    }

    return {
      sc,
      i, pos, hasManualCost, avgCost, effectiveCost, price, blendedCost, blendDiffers,
      stockUnrealized, stockRealized, stockPnl, net, netPlusOpen, costBasis,
      wkRef, weekStockPnl, weekStockPct,
      returnPct, vsStockPct, optionsHelped: stockPnl != null && netPlusOpen >= stockPnl,
      estTax: Math.round(taxableRealized * taxRate) / 100,
      isCostEditing: editingCost === row.ticker,
      isEditing: editingSymbol === row.ticker,
      effectiveDate: symbolDates[row.ticker] || globalStart,
      hasOverride: !!symbolDates[row.ticker],
      tickerBg: i % 2 === 0 ? surface : (isDark ? '#1a2035' : '#fafbff'),
      proj: row.openProjected?.[projectMonths],
    }
  }

  const ALL_COLUMNS = [
    // The ticker cell is rendered directly in the row rather than through
    // `cell`, because it also carries the expander, the STK badge and the hide
    // button. The chart link lives there with them.
    { key: 'ticker', label: 'Ticker', pinned: true, sort: 'ticker', align: 'left' },

    // Its own column rather than a third control crammed into the ticker cell,
    // which already carries the expander, the chart link, the STK badge and the
    // hide button. Movable like any other, and it starts beside the ticker.
    { key: 'group', label: 'Group', align: 'left',
      title: 'Your own grouping for this ticker. Click to name it; pick an existing name or type a new one. Clear it to ungroup. The Group button above splits the table by these names.',
      cell: (r) => {
        const g = groups[r.ticker]
        if (editingGroup === r.ticker) {
          const done = (v) => { setTickerGroup(r.ticker, v); setEditingGroup(null) }
          return (
            <span onClick={e => e.stopPropagation()}>
              <input autoFocus defaultValue={g || ''} list="ytd-group-names" placeholder="Group name"
                onKeyDown={e => { if (e.key === 'Enter') done(e.currentTarget.value); if (e.key === 'Escape') setEditingGroup(null) }}
                onBlur={e => done(e.currentTarget.value)}
                style={{ width: 110, fontSize: 12, padding: '2px 5px', borderRadius: 4, border: `1px solid ${border}`, background: surface, color: text }} />
            </span>
          )
        }
        return (
          <button onClick={e => { e.stopPropagation(); setEditingGroup(r.ticker) }}
            title={g ? `Group: ${g} — click to change` : 'Add to a group'}
            style={{ background: g ? 'var(--accent-soft, rgba(102,126,234,0.12))' : 'transparent', border: g ? 'none' : `1px dashed ${border}`,
              borderRadius: 10, padding: '1px 8px', fontSize: 11, fontWeight: g ? 700 : 500, cursor: 'pointer',
              color: g ? 'var(--accent, #667eea)' : textMid, whiteSpace: 'nowrap', maxWidth: 130, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {g || 'add group'}
          </button>
        )
      } },

    { key: 'payoff', label: 'P&L↕', align: 'center',
      title: 'P&L on this ticker\'s open option legs across a range of prices for the stock — "what if it goes to 135", rather than the fixed percentages the What-if control uses',
      cell: (r) => {
        // Gated on the LEG COUNT, not on openScenario. openScenario is built in
        // only two of the server's three leg loops — short puts and any short
        // call without a short_call_entries row are missing from it — so a
        // ticker whose shorts are all of that kind has real legs and an empty
        // openScenario, and the button would have been hidden on exactly the
        // positions worth looking at. The leg count is incremented in all three
        // loops, and the curve derives its own marks anyway.
        //
        // Both counts are only produced for a live view, so the button still
        // disappears in an "as of" view — which is right: the curve is about the
        // position as it stands now.
        const hasLegs = ((r.openLegsPriced || 0) + (r.openLegsUnpriced || 0)) > 0
        if (!hasLegs || !(r.stockCurrentPrice > 0)) return null
        return (
          <button onClick={e => { e.stopPropagation(); openPayoff(r.ticker) }}
            title={`P&L curve for ${r.ticker}'s open options`}
            style={{ padding: '1px 6px', fontSize: 11, lineHeight: 1.4, cursor: 'pointer',
              border: `1px solid ${border}`, borderRadius: 3,
              background: payoffTicker === r.ticker ? '#3b82f6' : 'transparent',
              color: payoffTicker === r.ticker ? '#fff' : textMid }}>
            📈
          </button>
        )
      } },

    { key: 'realizedShortCalls', label: 'Short Calls', sort: 'realizedShortCalls', title: 'Realized P&L from short calls (covered calls sold)',
      cell: (r) => <span style={{ color: pnlColor(r.realizedShortCalls, isDark), fontWeight: 600 }}>{fmt(r.realizedShortCalls)}</span>,
      foot: (t) => <span style={{ color: pnlColor(t.realizedShortCalls, isDark), fontWeight: 700 }}>{fmt(t.realizedShortCalls)}</span> },

    { key: 'realizedLongCalls', label: 'Long Calls', sort: 'realizedLongCalls', title: 'Realized P&L from long calls (calls bought)',
      cell: (r) => <span style={{ color: pnlColor(r.realizedLongCalls, isDark), fontWeight: 600 }}>{fmt(r.realizedLongCalls)}</span>,
      foot: (t) => <span style={{ color: pnlColor(t.realizedLongCalls, isDark), fontWeight: 700 }}>{fmt(t.realizedLongCalls)}</span> },

    { key: 'realizedShortPuts', label: 'Short Puts', sort: 'realizedShortPuts', title: 'Realized P&L from short puts (cash-secured puts)',
      cell: (r) => <span style={{ color: pnlColor(r.realizedShortPuts, isDark), fontWeight: 600 }}>{fmt(r.realizedShortPuts)}</span>,
      foot: (t) => <span style={{ color: pnlColor(t.realizedShortPuts, isDark), fontWeight: 700 }}>{fmt(t.realizedShortPuts)}</span> },

    { key: 'realizedLongPuts', label: 'Long Puts', sort: 'realizedLongPuts', title: 'Realized P&L from long puts (protective puts bought)',
      cell: (r) => <LongPutsCell name={r.ticker} value={r.realizedLongPuts} split={r.longPutSplit} shortPuts={r.realizedShortPuts} spreadPuts={r.realizedSpreadPuts}
        period={fmtDate(r.startDate)} isDark={isDark} fmt={fmt} pnlColor={pnlColor} />,
      foot: (t) => <LongPutsCell total name="All names shown" value={t.realizedLongPuts} split={t.longPutSplit} shortPuts={t.realizedShortPuts} spreadPuts={t.realizedSpreadPuts}
        isDark={isDark} fmt={fmt} pnlColor={pnlColor} /> },

    { key: 'totalRealized', label: 'Options Total', sort: 'totalRealized',
      cell: (r) => r.optionSplit
        ? <button onClick={e => toggleSplit(r, e.currentTarget)}
            title="What this is made of — short calls, long calls, short puts, long puts"
            style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', cursor: 'pointer',
              color: pnlColor(r.totalRealized, isDark), fontWeight: 700, fontSize: 14,
              textDecoration: 'underline', textDecorationStyle: 'dotted', textUnderlineOffset: 3 }}>
            {fmt(r.totalRealized)}
          </button>
        : <span style={{ color: pnlColor(r.totalRealized, isDark), fontWeight: 700, fontSize: 14 }}>{fmt(r.totalRealized)}</span>,
      foot: (t) => <span style={{ color: pnlColor(t.totalRealized, isDark), fontWeight: 700, fontSize: 15 }}>{fmt(t.totalRealized)}</span> },

    // A SUBSET of Options Total, deliberately not a term of Net.
    //
    // Premium lost on bought options that expired worthless (and kept on sold
    // ones) is already inside Options Total. It is shown separately because it
    // was invisible until settlements began booking on this basis, and because
    // it is the part of the options result that never passed through a closing
    // trade. Muted and parenthesised so it reads as a breakdown: adding it to
    // Net would double-count it. Net stays Stock P&L + Stock Realized +
    // Options Total.
    { key: 'realizedExpired', label: 'of which Expired', sort: 'realizedExpired',
      title: 'The part of Options Total that came from expiry rather than a closing trade — premium lost on bought options that expired worthless, and kept on sold ones. C and P split it by contract type. Already included in Options Total, so it is NOT a separate term of Net.',
      // Calls and puts underneath rather than beside: they are halves of this
      // column, not new terms. Two more columns would read as addends of Net,
      // which is the mistake that broke this table before.
      cell: (r) => r.realizedExpired
        ? <span style={{ color: pnlColor(r.realizedExpired, isDark), opacity: 0.7, fontStyle: 'italic', fontWeight: 500 }}>
            ({fmt(r.realizedExpired)})
            {(r.realizedExpiredCalls || r.realizedExpiredPuts) ? (
              <span style={{ display: 'block', fontStyle: 'normal', fontSize: 10, opacity: 0.85 }}>
                {r.realizedExpiredCalls ? <span style={{ color: pnlColor(r.realizedExpiredCalls, isDark) }}>C {fmt(r.realizedExpiredCalls)}</span> : null}
                {r.realizedExpiredCalls && r.realizedExpiredPuts ? <span style={{ color: textMid }}> · </span> : null}
                {r.realizedExpiredPuts ? <span style={{ color: pnlColor(r.realizedExpiredPuts, isDark) }}>P {fmt(r.realizedExpiredPuts)}</span> : null}
              </span>
            ) : null}
          </span>
        : <span style={{ color: textMid, opacity: 0.5 }}>—</span>,
      foot: (t) => <span style={{ color: pnlColor(t.realizedExpired, isDark), opacity: 0.7, fontStyle: 'italic', fontWeight: 600 }}>
          ({fmt(t.realizedExpired)})
          <span style={{ display: 'block', fontStyle: 'normal', fontSize: 10, opacity: 0.85 }}>
            <span style={{ color: pnlColor(t.realizedExpiredCalls, isDark) }}>C {fmt(t.realizedExpiredCalls)}</span>
            <span style={{ color: textMid }}> · </span>
            <span style={{ color: pnlColor(t.realizedExpiredPuts, isDark) }}>P {fmt(t.realizedExpiredPuts)}</span>
          </span>
        </span> },

    // Another SUBSET of Options Total, on the same terms as Expired above.
    //
    // Both legs of every vertical, so the number is what the spread made rather
    // than what the short leg collected: the credit kept LESS what the long leg
    // cost. A leg counts from the moment it was opened against an existing
    // position on the other side of the same expiry and type — which is why a
    // short call covered by stock is not here, and one covered by a further-out
    // call is. Muted and parenthesised so it cannot read as a term of Net.
    { key: 'realizedSpreads', label: 'of which Spreads', sort: 'realizedSpreads',
      title: 'The part of Options Total that came from vertical spreads — a short leg and a long leg in the same underlying, expiry and contract type at different strikes. Both legs are counted, so this is the net of the credit kept and the long leg\'s cost. C and P split it by contract type. Already included in Options Total, so it is NOT a separate term of Net.',
      cell: (r) => r.realizedSpreads
        ? <span
            onClick={e => toggleSpreads(r.ticker, r.spreadLegDetail, e.currentTarget)}
            title={spreadTip(r)}
            style={{ color: pnlColor(r.realizedSpreads, isDark), opacity: 0.7, fontStyle: 'italic', fontWeight: 500,
                     cursor: 'pointer', borderBottom: `1px dotted ${border}` }}>
            ({fmt(r.realizedSpreads)})
            {(r.realizedSpreadCalls || r.realizedSpreadPuts) ? (
              <span style={{ display: 'block', fontStyle: 'normal', fontSize: 10, opacity: 0.85 }}>
                {r.realizedSpreadCalls ? <span style={{ color: pnlColor(r.realizedSpreadCalls, isDark) }}>C {fmt(r.realizedSpreadCalls)}</span> : null}
                {r.realizedSpreadCalls && r.realizedSpreadPuts ? <span style={{ color: textMid }}> · </span> : null}
                {r.realizedSpreadPuts ? <span style={{ color: pnlColor(r.realizedSpreadPuts, isDark) }}>P {fmt(r.realizedSpreadPuts)}</span> : null}
              </span>
            ) : null}
          </span>
        : <span style={{ color: textMid, opacity: 0.5 }}>—</span>,
      foot: (t) => <span style={{ color: pnlColor(t.realizedSpreads, isDark), opacity: 0.7, fontStyle: 'italic', fontWeight: 600 }}>
          ({fmt(t.realizedSpreads)})
          <span style={{ display: 'block', fontStyle: 'normal', fontSize: 10, opacity: 0.85 }}>
            <span style={{ color: pnlColor(t.realizedSpreadCalls, isDark) }}>C {fmt(t.realizedSpreadCalls)}</span>
            <span style={{ color: textMid }}> · </span>
            <span style={{ color: pnlColor(t.realizedSpreadPuts, isDark) }}>P {fmt(t.realizedSpreadPuts)}</span>
          </span>
        </span> },

    // Money BOOKED on short calls in the last two weeks — premium kept on ones
    // that expired or were bought back. Like the expiry column it is a slice of
    // Options Total, scoped by date rather than by type, so it is shown muted
    // and is NOT a term of Net. Adding it would double-count.
    { key: 'shortCallsThisWeek', label: 'Short calls wk', sort: 'shortCallsThisWeek',
      title: 'Realized on SHORT CALLS this calendar week (from Monday) — premium kept on contracts that expired or were bought back. Last week underneath. Already inside Options Total, so it is NOT a separate term of Net.',
      cell: (r) => {
        // Booked plus the movement on what is still open — the week's total on
        // short calls. The parts are shown too, because "made 400" means
        // something different when it is all mark-to-market on a position you
        // still hold.
        const wk = weekTotal(r)
        if (wk == null) return <span style={{ color: textMid, opacity: 0.5 }}>—</span>
        return (
          <span style={{ fontWeight: 600, color: pnlColor(wk, isDark) }}>
            {fmt(wk)}
            <span style={{ display: 'block', fontSize: 10, fontWeight: 400, opacity: 0.75, color: textMid }}>
              {r.shortCallsThisWeek ? `bkd ${fmt(r.shortCallsThisWeek)}` : null}
              {r.shortCallsThisWeek && r.shortCallsWeekChange != null ? ' · ' : null}
              {r.shortCallsWeekChange != null ? `mkt ${fmt(r.shortCallsWeekChange)}` : null}
            </span>
            {lastTotal(r) != null ? (
              <span style={{ display: 'block', fontSize: 10, fontWeight: 400, opacity: 0.75, color: pnlColor(lastTotal(r), isDark) }}>
                last {fmt(lastTotal(r))}
              </span>
            ) : null}
          </span>
        )
      },
      foot: (t) => <span style={{ fontWeight: 700, color: pnlColor(weekTotal(t), isDark) }}>
          {fmt(weekTotal(t))}
          <span style={{ display: 'block', fontSize: 10, fontWeight: 400, opacity: 0.75, color: textMid }}>
            bkd {fmt(t.shortCallsThisWeek)}
            {t.shortCallsWeekChange != null ? ` · mkt ${fmt(t.shortCallsWeekChange)}` : ''}
          </span>
        </span> },

    { key: 'estTax', label: 'Est. Tax',
      title: 'Estimated tax on this year’s REALIZED gains (options + stock sold) at your ordinary rate from the Tax tab. Unrealized gains aren’t taxed until sold; losses show as a negative (tax benefit).',
      cell: (r, c) => <span title={`(${fmt(r.totalRealized)} options + ${fmt(r.stockRealizedPnL || 0)} stock realized) × ${taxRate}% = ${fmt(c.estTax)}`}
        style={{ fontWeight: 600, color: c.estTax > 0 ? '#ef4444' : c.estTax < 0 ? '#22c55e' : textMid }}>{fmt(c.estTax)}</span>,
      foot: (t) => {
        const ft = Math.round(t.taxableRealized * taxRate) / 100
        return <span title={`Estimated tax on all realized gains this year at ${taxRate}%`}
          style={{ fontWeight: 700, fontSize: 15, color: ft > 0 ? '#ef4444' : ft < 0 ? '#22c55e' : textMid }}>{fmt(ft)}</span>
      } },

    { key: 'openPremium', label: 'Open Premium', sort: 'openPremium',
      title: 'Credit collected on currently-open SHORT options (covered calls / cash-secured puts). Long options are not netted in.',
      cell: (r) => <span style={{ color: pnlColor(r.openPremium, isDark), fontWeight: 500 }}>{fmt(r.openPremium)}</span>,
      foot: (t) => <span style={{ color: pnlColor(t.openPremium, isDark), fontWeight: 700 }}>{fmt(t.openPremium)}</span> },

    { key: 'openUnrealizedPnL', label: 'Open P&L', sort: 'openUnrealizedPnL',
      title: 'Unrealized P&L on open short options: premium collected minus current cost to buy them back',
      cell: (r) => <span title={
          (r.openUnrealizedPnL != null ? 'Premium collected/paid − current cost to close open options' : 'No live option price available')
          + (r.openMarkBasis === 'model' ? ' · MODELLED — no market price for these contracts, so this is a Black-Scholes estimate and can differ from your broker'
             : r.openMarkBasis === 'mixed' ? ' · some legs modelled, some from real market prices'
             : r.openMarkBasis === 'market' ? ' · from real market prices' : '')
          + markSourceNote(r.openMarkSources)}
        style={{ fontWeight: 700, color: pnlColor(r.openUnrealizedPnL, isDark) }}>
        {r.openUnrealizedPnL != null ? `${asOf && !(r.asOfMarks && r.asOfMarks.estimated + r.asOfMarks.missing === 0) ? '~' : ''}${fmt(r.openUnrealizedPnL)}` : '—'}
        {r.openMarkBasis === 'model' && <span style={{ fontSize: 10, color: '#f59e0b' }}> ~est</span>}
        {r.openMarkBasis === 'mixed' && <span style={{ fontSize: 10, color: '#f59e0b' }}> ~</span>}
        {r.openIncomplete > 0 && <span style={{ fontSize: 10, color: '#f59e0b' }}
          title={`${r.openLegsUnpriced} of ${r.openLegsPriced + r.openLegsUnpriced} option legs could not be priced, so this is part of the position, not all of it.`}> {r.openLegsUnpriced} unpriced</span>}</span>,
      foot: (t) => <span style={{ color: pnlColor(t.openUnrealizedPnL, isDark), fontWeight: 700 }}>{fmt(t.openUnrealizedPnL)}</span> },

    { key: 'openSpreads', label: 'Open Spreads', sort: 'openSpreadPnl', borderLeft: '1px',
      title: 'Open vertical spreads — a short and a long leg in the same underlying, expiry and type, paired the same way as the Spreads panel. The figure is P&L: credit taken (or debit paid) minus what it costs to close both legs at their current marks. Below it, the spread\'s value now (negative = you pay to close). Already inside Open P&L; not an extra term. Hover for each spread.',
      cell: (r) => {
        if (asOf) return <span style={{ color: textMid }}>—</span>
        const g = openSpreadsByTicker[r.ticker]
        if (!g) {
          const hasLegs = ((r.openLegsPriced || 0) + (r.openLegsUnpriced || 0)) > 0
          if (hasLegs && openLegs.loading) return <span style={{ fontSize: 10, color: textMid }}>…</span>
          if (hasLegs && openLegs.error) return <span style={{ fontSize: 10, color: '#f59e0b' }} title={openLegs.error}>!</span>
          return <span style={{ color: textMid }}>—</span>
        }
        const d = (iso) => `${+iso.slice(5, 7)}/${+iso.slice(8, 10)}`
        const tip = g.list.map(sp =>
          `$${sp.shortStrike}/$${sp.longStrike} ${sp.type === 'put' ? 'P' : 'C'} ${d(sp.expiry)} ×${sp.n}: `
          + `${sp.isCredit ? 'credit' : 'debit'} ${fmt(Math.abs(sp.credit))}, `
          + `${sp.nowCost >= 0 ? 'costs' : 'pays'} ${fmt(Math.abs(sp.nowCost))} to close, P&L ${fmt(sp.pnl)}`
          + ` · max loss ${fmt(sp.maxLoss)}`
          + (sp.breached ? ' · SHORT STRIKE IN THE MONEY' : '')
          + (sp.priced ? '' : ' · a leg has no price'))
          .join('\n')
          + `\n\nValue now ${fmt(-g.nowCost)} · max loss if all go wrong ${fmt(g.maxLoss)}`
        const one = g.list.length === 1 ? g.list[0] : null
        return (
          <span title={tip} style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', lineHeight: 1.15 }}>
            <span style={{ fontWeight: 700, color: pnlColor(g.pnl, isDark) }}>
              {fmt(g.pnl)}
              {!g.priced && <span style={{ fontSize: 10, color: '#f59e0b' }}> ~</span>}
              {g.breached && <span style={{ fontSize: 10, color: '#ef4444' }} title="A short strike is in the money"> ITM</span>}
            </span>
            <span style={{ fontSize: 10.5, color: textMid, whiteSpace: 'nowrap' }}>
              {one ? `${one.lo}/${one.hi}${one.type === 'put' ? 'P' : 'C'} ${d(one.expiry)} ×${one.n}` : `${g.count} spreads`}
              {' · '}value {fmt(-g.nowCost)}
            </span>
          </span>
        )
      },
      foot: (t) => <span style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', lineHeight: 1.15 }}>
          <span style={{ color: pnlColor(t.openSpreadPnl, isDark), fontWeight: 700 }}>{fmt(t.openSpreadPnl)}</span>
          <span style={{ fontSize: 10.5, color: textMid }}>value {fmt(-t.openSpreadNowCost)}</span>
        </span> },

    { key: 'theta', label: 'Theta',
      title: 'Estimated Open P&L if the stock doesn’t move — decay only. Volatility is held constant and backed out of today’s mark. Contracts expiring before then settle at intrinsic.',
      header: () => (<>
        <div>Theta {projectMonths}{thetaScope === 'sc' && <span style={{ fontSize: 9, fontWeight: 600 }}> · SC</span>}</div>
        <div style={{ display: 'flex', gap: 2, justifyContent: 'flex-end', marginTop: 2 }}>
          {[['all', 'All legs'], ['sc', 'Short calls']].map(([v, label]) => (
            <span key={v} onClick={e => { e.stopPropagation(); changeThetaScope(v) }}
              title={v === 'sc'
                ? 'Only short CALLS that are not part of a vertical — the covered-call side on its own. Spread legs are excluded by the same pairing the Spreads panel uses. Needs the per-contract fetch, so the first switch takes a moment.'
                : 'Every open leg: short calls, short puts and bought contracts together. The complete figure.'}
              style={{ cursor: 'pointer', fontSize: 9, fontWeight: 700, padding: '1px 4px', borderRadius: 3, lineHeight: 1.4,
                background: thetaScope === v ? 'var(--accent)' : 'transparent',
                color: thetaScope === v ? 'var(--accentText)' : textMid,
                border: `1px solid ${thetaScope === v ? 'var(--accent)' : 'transparent'}` }}>{label}</span>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 2, justifyContent: 'flex-end', marginTop: 3 }}>
          {PROJECT_KEYS.map(m => (
            <span key={m} onClick={e => { e.stopPropagation(); setProjectMonths(m) }}
              style={{ cursor: 'pointer', fontSize: 9, fontWeight: 700, padding: '1px 4px', borderRadius: 3, lineHeight: 1.4,
                background: projectMonths === m ? 'var(--accent)' : 'transparent',
                color: projectMonths === m ? 'var(--accentText)' : textMid,
                border: `1px solid ${projectMonths === m ? 'var(--accent)' : 'transparent'}` }}>{m}</span>
          ))}
        </div>
      </>),
      cell: (r, c) => {
        // In short-call scope both the projection AND its baseline come from the
        // same unpaired legs, so the gain below is decay on those legs rather
        // than the difference between two different sets of them.
        let proj = c.proj, baseline = r.openUnrealizedPnL || 0, scopeNote = ''
        if (thetaScope === 'sc') {
          if (openLegs.loading) return <span style={{ fontSize: 10, color: textMid }}>…</span>
          if (openLegs.error) return <span style={{ fontSize: 10, color: '#f59e0b' }} title={openLegs.error}>!</span>
          const sc = shortCallTheta?.[r.ticker]
          if (!sc) return <span style={{ color: isDark ? '#475569' : '#cbd5e1' }} title={`No unpaired short calls on ${r.ticker} — every short call here is a leg of a vertical, or there are none.`}>{'—'}</span>
          proj = sc.byHorizon[projectMonths]
          baseline = sc.now
          scopeNote = ` Short calls only, ${sc.legs} leg${sc.legs !== 1 ? 's' : ''} not in a spread.`
        }
        if (!proj) return <span style={{ color: isDark ? '#475569' : '#cbd5e1' }}>{'—'}</span>
        const gain = proj.pnl - baseline
        const allExpired = proj.totalLegs > 0 && proj.expiredLegs === proj.totalLegs
        // Which legs this figure is made of, normalised to one shape so the
        // popover does not care whether the server or shortCallTheta produced it.
        const legs = thetaScope === 'sc'
          ? (shortCallTheta?.[r.ticker]?.projectionLegs || null)
          : (r.projectionLegs || null)
        const openLegsPopover = (e) => {
          e.stopPropagation()
          openThetaLegs(r, legs, baseline, e.currentTarget)
        }
        const Shell = legs?.length ? 'button' : 'span'
        return (
          <Shell
            {...(legs?.length ? {
              onClick: openLegsPopover,
              style: {
                background: 'none', border: 'none', padding: 0, font: 'inherit', cursor: 'pointer',
                fontWeight: 700, color: pnlColor(proj.pnl, isDark),
                textDecoration: 'underline', textDecorationStyle: 'dotted', textUnderlineOffset: 3,
              },
            } : { style: { fontWeight: 700, color: pnlColor(proj.pnl, isDark) } })}
            title={`In ${projectMonths} with ${r.ticker} unchanged: ${fmt(proj.pnl)}, `
              + `${gain >= 0 ? 'up ' : 'down '}${fmt(Math.abs(gain))} from ${fmt(baseline)} now.`
              + `${scopeNote}`
              + `${thetaScope === 'sc' ? ' That is the short-call Open P&L, NOT the Open P&L column beside this one, which covers every leg -- the two legitimately differ.' : ''}`
              + `${legs?.length ? ' Click for the split by leg.' : ''}`}>
            {fmt(proj.pnl)}
            <div style={{ fontSize: 10, fontWeight: 500, color: textMid }}>
              {gain >= 0 ? '+' : ''}{fmt(gain)}
              {/* In short-call scope the gain is measured from the short calls'
                  own Open P&L, not the all-leg column beside it — say so. */}
              {thetaScope === 'sc' && <span> from {fmt(baseline)}</span>}
              {proj.expiredLegs > 0 && <span title={allExpired
                ? `All ${proj.totalLegs} contracts have expired by then — this is settlement at today's price, not decay collected.`
                : `${proj.expiredLegs} of ${proj.totalLegs} contracts have expired by then and settle at today's price; the rest decay.`}>{' '}{allExpired ? '✓' : `✓${proj.expiredLegs}`}</span>}
            </div>
          </Shell>
        )
      },
      foot: (t) => {
        // The footer has to follow the scope. Summing every leg under a column
        // showing short calls only is the same partial-versus-complete mismatch
        // one row up, just with more digits.
        let total = t.openProjectedPnL, base = t.openUnrealizedPnL
        if (thetaScope === 'sc') {
          if (!shortCallTheta) return <span style={{ fontSize: 10, color: textMid }}>…</span>
          // Only the tickers actually on screen, so the total matches the rows
          // above it when a filter or a hidden name is in play.
          const shown = rows.map(r => shortCallTheta[r.ticker]).filter(Boolean)
          total = shown.reduce((a, sc) => a + (sc.byHorizon[projectMonths]?.pnl ?? 0), 0)
          base = shown.reduce((a, sc) => a + sc.now, 0)
        }
        return (
          <span title={thetaScope === 'sc'
            ? 'Total on short calls not in a spread, at the selected horizon, with every stock unchanged.'
            : 'Total Open P&L at the selected horizon with every stock unchanged.'}
            style={{ color: pnlColor(total, isDark), fontWeight: 700 }}>
            {fmt(total)}
            <div style={{ fontSize: 10, fontWeight: 500, color: textMid }}>
              {total - base >= 0 ? '+' : ''}{fmt(total - base)}
              {thetaScope === 'sc' && <span> from {fmt(base)}</span>}
            </div>
          </span>)
      } },

    { key: 'shares', label: 'Shares', title: 'Shares held', borderLeft: '1px',
      cell: (r, c) => <span style={{ color: textMid }}>{c.pos != null && c.pos > 0 ? c.pos.toLocaleString() : '—'}</span>,
      // Share count across every name shown, with what they're worth at
      // today's prices underneath -- the count alone mixes $5 and $500 stocks.
      foot: (t) => <span title={`${Math.round(t.shares).toLocaleString()} shares worth ${fmt(t.sharesValue)} at current prices`}>
        <span style={{ fontWeight: 700 }}>{Math.round(t.shares).toLocaleString()}</span>
        {t.sharesValue > 0 && <span style={{ display: 'block', fontSize: 10.5, color: textMid }}>{fmt(Math.round(t.sharesValue))}</span>}
      </span> },

    { key: 'avgCost', label: 'Avg Cost', title: 'Average cost per share',
      cell: (r, c) => c.isCostEditing ? (
        <span style={{ display: 'flex', flexWrap: 'wrap', gap: 3, justifyContent: 'flex-end', alignItems: 'center' }}>
          <input type="number" step="0.01" value={costDraft} onChange={e => setCostDraft(e.target.value)} autoFocus
            onKeyDown={e => { if (e.key === 'Enter') saveCostOverride(r.ticker, costDraft); if (e.key === 'Escape') setEditingCost(null) }}
            style={{ width: 72, padding: '2px 5px', borderRadius: 4, border: `1px solid ${border}`, background: surface, color: text, fontSize: 12, textAlign: 'right' }} />
          <button onClick={() => saveCostOverride(r.ticker, costDraft)} style={{ padding: '2px 6px', borderRadius: 4, border: 'none', background: '#22c55e', color: '#fff', fontSize: 11, cursor: 'pointer' }}>{'✓'}</button>
          <button onClick={() => setEditingCost(null)} style={{ padding: '2px 6px', borderRadius: 4, border: 'none', background: '#94a3b8', color: '#fff', fontSize: 11, cursor: 'pointer' }}>{'✗'}</button>
          {c.hasManualCost && <button onClick={() => clearCostOverride(r.ticker)} style={{ padding: '2px 6px', borderRadius: 4, border: 'none', background: '#ef4444', color: '#fff', fontSize: 11, cursor: 'pointer' }}>Reset</button>}
          {costError?.ticker === r.ticker && (
            <span style={{ flexBasis: '100%', fontSize: 10.5, color: '#ef4444', whiteSpace: 'normal', maxWidth: 220, textAlign: 'right' }}>{costError.msg}</span>
          )}
        </span>
      ) : (
        <button onClick={() => { setCostError(null); setEditingCost(r.ticker); setCostDraft(c.avgCost?.toFixed(2) || '') }}
          title={c.hasManualCost
            ? `Your override: ${fmt(c.avgCost)} (in use)`
              + (c.blendDiffers
                  ? `\nComputed from trades: ${fmt(c.blendedCost)}`
                    + `\nDifference: ${c.avgCost - c.blendedCost > 0 ? '+' : ''}${fmt(c.avgCost - c.blendedCost)}`
                    + `\n\nYour number is used as typed. The computed figure blends it`
                    + `\nwith trades made after the period start.`
                  : '')
              + `\n\nClick to edit.`
            : `Computed: ${c.avgCost ? fmt(c.avgCost) : '—'} (click to override)`}
          style={{ background: 'transparent', border: `1px solid ${c.hasManualCost ? '#f59e0b' : 'transparent'}`, padding: '2px 6px', borderRadius: 4,
            cursor: 'pointer', color: c.hasManualCost ? '#f59e0b' : textMid, fontSize: 12, fontWeight: c.hasManualCost ? 600 : 400 }}>
          {c.avgCost ? fmt(c.avgCost) : '—'}{c.hasManualCost ? ' ✎' : ''}
        </button>) },

    { key: 'effCost', label: 'Eff. Cost',
      title: 'Effective cost per share after options income = Avg Cost − (realized Options Total ÷ shares). Uses booked option P&L only.',
      cell: (r, c) => <span title={c.effectiveCost != null ? `Avg cost ${fmt(c.avgCost)} − realized options ${fmt(r.totalRealized)} ÷ ${c.pos?.toLocaleString()} sh` : 'Needs shares held + an avg cost'}
        style={{ fontWeight: 600, color: c.effectiveCost == null ? textMid : c.effectiveCost < c.avgCost ? '#22c55e' : c.effectiveCost > c.avgCost ? '#ef4444' : text }}>
        {c.effectiveCost != null ? fmt(c.effectiveCost) : '—'}</span> },

    { key: 'stockPrice', label: 'Stock Price', title: "Current stock price, and its $ change since yesterday's close",
      cell: (r, c) => {
        if (!c.price) return <span style={{ color: textMid }}>—</span>
        const prev = !asOf && r.stockPrevClose > 0 ? r.stockPrevClose : null
        const chg = prev ? Math.round((c.price - prev) * 100) / 100 : null
        return (
          <span title={prev ? `Yesterday's close ${fmt(prev)} · ${chg >= 0 ? '+' : ''}${((c.price - prev) / prev * 100).toFixed(2)}%` : undefined}
            style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', lineHeight: 1.15 }}>
            <span style={{ color: text }}>{fmt(c.price)}</span>
            {chg != null && <span style={{ fontSize: 10.5, fontWeight: 600, color: pnlColor(chg, isDark) }}>
              {chg > 0 ? '+' : chg < 0 ? '−' : ''}${Math.abs(chg).toFixed(2)}</span>}
          </span>
        )
      } },

    ...(!refPeriod ? [] : [
      { key: 'refPrice', label: `Price ${refPeriod} ago`,
        title: `Close ${refPeriod} ago${refDate ? ` (${fmtDate(refDate)}, or the last session before it)` : ''}, and how far the stock has moved since. Change the period with the "Price ago" picker above the table.`,
        cell: (r, c) => {
          if (refPrices.loading) return <span style={{ fontSize: 10, color: textMid }}>…</span>
          const then = refPrices.prices?.[r.ticker]
          if (!(then > 0)) return <span style={{ color: textMid }}>—</span>
          const chg = c.price > 0 ? c.price - then : null
          return (
            <span title={chg != null ? `${fmt(then)} → ${fmt(c.price)}: ${chg >= 0 ? '+' : '−'}$${Math.abs(chg).toFixed(2)} (${chg >= 0 ? '+' : ''}${(chg / then * 100).toFixed(1)}%)` : undefined}
              style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', lineHeight: 1.15 }}>
              <span style={{ color: text }}>{fmt(then)}</span>
              {chg != null && <span style={{ fontSize: 10.5, fontWeight: 600, color: pnlColor(chg, isDark) }}>
                {chg >= 0 ? '+' : ''}{(chg / then * 100).toFixed(1)}%</span>}
            </span>
          )
        } },
    ]),

    // Unrealized only. Realized has its own column immediately to the right, so
    // the table still sums to Net — just in three visible terms rather than two:
    // Stock P&L + Stock Realized + Options Total. Folding realized in here read
    // as double-counting on any name sold and bought back.
    { key: 'stockPnL', label: 'Stock P&L', sort: 'stockUnrealizedPnL',
      title: 'Unrealized P&L on shares still held. Gains already booked are in Stock Realized. Net = Stock P&L + Stock Realized + Options Total.',
      cell: (r, c) => <span title={`Unrealized: ${fmt(c.stockUnrealized)} · Realized (next column): ${fmt(c.stockRealized)}`}
        style={{ fontWeight: 700, color: pnlColor(c.stockUnrealized, isDark) }}>{c.stockPnl != null ? fmt(c.stockUnrealized) : '—'}</span>,
      foot: (t) => <span style={{ color: pnlColor(t.stockUnrealizedOnly, isDark), fontWeight: 700 }}>{fmt(t.stockUnrealizedOnly)}</span> },

    { key: 'stockRealizedAll', label: 'Stock Realized', sort: 'stockRealizedAll', borderLeft: '1px',
      title: 'Booked gains and losses from shares actually sold, whether or not the position is still open. Part of Net: Net = Stock P&L + Stock Realized + Options Total.',
      cell: (r) => r.stockRealizedAll == null || r.stockRealizedAll === 0
        ? <span style={{ color: textMid }}>—</span>
        : (
          <span title={r.stockPosition > 0
              ? 'Already banked, and counted in Net.'
              : 'Position fully closed — also counted in Net.'}
            style={{ fontWeight: 600, color: pnlColor(r.stockRealizedAll, isDark) }}>
            {fmt(r.stockRealizedAll)}
            {r.stockPosition > 0 && <span style={{ fontSize: 10, color: textMid }}> banked</span>}
          </span>
        ),
      foot: (t) => <span style={{ color: pnlColor(t.stockRealizedAll, isDark), fontWeight: 700 }}>
        {fmt(t.stockRealizedAll)}</span> },

    { key: 'net', label: 'Net', sort: 'net', borderLeft: '2px', title: 'Stock P&L (unrealized) + Stock Realized + Options Total.',
      cell: (r, c) => <span style={{ fontWeight: 700, fontSize: 14, color: pnlColor(c.net, isDark) }}>{fmt(c.net)}</span>,
      foot: (t) => <span style={{ color: pnlColor(t.net, isDark), fontWeight: 700, fontSize: 15 }}>{fmt(t.net)}</span> },

    // The P&L chart's Net + Open line run backwards: the stock price at which
    // that line crosses $0. Same legs, same spot and same Net + Open anchor the
    // chart is opened with, so the two can't disagree.
    { key: 'breakeven', label: 'Breakeven', borderLeft: '1px',
      title: 'Stock price at which Net + Open P&L is $0 if the stock got there now -- where the P&L chart\'s "if it gets there now" line crosses zero. Hover a value for the held-to-expiry break-even.',
      cell: (r, c) => {
        if (asOf) return <span style={{ color: textMid }}>—</span>
        const hasLegs = ((r.openLegsPriced || 0) + (r.openLegsUnpriced || 0)) > 0
        if (hasLegs && openLegs.loading) return <span style={{ fontSize: 10, color: textMid }}>…</span>
        const legs = preparedByTicker[r.ticker] || []
        // Legs known to exist but not loaded (failed, or not fetched yet): a
        // shares-only answer here would look like a breakeven and leave the options out.
        if (hasLegs && !legs.length) return <span style={{ fontSize: 10, color: openLegs.error ? '#f59e0b' : textMid }}
          title={openLegs.error ? `Option prices could not be loaded: ${openLegs.error}` : 'Waiting for option prices'}>{openLegs.error ? '!' : '…'}</span>
        // Net + Open is at the grid's price; the legs were marked at the leg fetch's.
        const spot = c.price || r.stockCurrentPrice || 0
        const legSpot = (legs.length && openLegs.stockPrices?.[r.ticker]) || spot
        if ((!legs.length && !(c.pos > 0)) || !(spot > 0) || !Number.isFinite(c.netPlusOpen)) return <span style={{ color: textMid }}>—</span>
        const key = `${r.ticker}|${spot}|${legSpot}|${c.pos}|${c.netPlusOpen}|${legs.length}`
        let be = breakevenCache.current.get(key)
        if (!be) {
          const args = { preparedLegs: legs, spot, legSpot, shares: c.pos || 0, netOpenNow: c.netPlusOpen }
          be = { now: breakevenPrice(args), exp: legs.length ? breakevenPrice({ ...args, basis: 'expiry' }) : null }
          breakevenCache.current.set(key, be)
        }
        const b = be.now
        if (!b) return <span style={{ color: textMid }}>—</span>
        if (b.price == null) return (
          <span title={b.allAbove ? 'Net + Open stays above $0 at every price from 2% to 5x today\'s.' : 'Net + Open stays below $0 at every price from 2% to 5x today\'s.'}
            style={{ fontSize: 12, fontWeight: 700, color: b.allAbove ? pnlColor(1, isDark) : pnlColor(-1, isDark) }}>
            {b.allAbove ? 'always +' : 'never'}</span>
        )
        const others = b.roots.filter(x => x !== b.price).map(x => `$${x.toFixed(2)}`)
        const tip = (b.sharesOnly
          ? `* Shares only: $${spot.toFixed(2)} + ${fmt(-c.netPlusOpen)} loss ÷ ${(c.pos || 0).toLocaleString()} shares = $${b.price.toFixed(2)}. The option curve never gets back to $0 above today's price (the short calls cap the upside), so this leaves the options out. `
          : `Net + Open is $0 at $${b.price.toFixed(2)} (${b.pct >= 0 ? '+' : ''}${b.pct.toFixed(1)}% from $${spot.toFixed(2)}); ` +
            `profit ${b.profitAbove ? 'above' : 'below'} it.`) +
          (others.length ? ` Also crosses $0 at ${others.join(', ')}.` : '') +
          (be.exp?.price != null ? ` Held to expiry: $${be.exp.price.toFixed(2)}.` : '') +
          `

Inputs: Net + Open ${fmt(c.netPlusOpen)} at $${spot.toFixed(2)} · ${(c.pos || 0).toLocaleString()} shares` +
          (legs.length ? ` · ${legs.length} option leg${legs.length > 1 ? 's' : ''} (marks taken at $${legSpot.toFixed(2)}): ` +
            legs.map(l => `${l.isLong ? '+' : '−'}${l.openContracts} ${l.strike}${l.optionType === 'call' ? 'C' : 'P'} ${l.expiry.slice(5)} @${(l.markPrice || 0).toFixed(2)}${l.priced ? '' : ' (no vol)'}`).join(', ') : '')
        return (
          <span title={tip} style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', lineHeight: 1.15 }}>
            <span style={{ fontWeight: 700 }}>${b.price.toFixed(2)}{b.sharesOnly ? '*' : ''}</span>
            <span style={{ fontSize: 10.5, color: pnlColor(b.profitAbove ? -b.pct : b.pct, isDark) }}>
              {b.pct >= 0 ? '+' : ''}{b.pct.toFixed(1)}%</span>
          </span>
        )
      } },

    { key: 'netPlusOpen', label: 'Net + Open P&L', borderLeft: '1px', title: 'Net + Open P&L — marks open short options to market on top of Net. Click a value to see previous times this stock was at the same price.',
      // The popover is NOT rendered here — it goes through a portal to
      // document.body, below. The sticky ticker column is position:sticky with
      // a z-index, which makes it its own stacking context, and nothing painted
      // inside the table can be layered above it however high its z-index. The
      // only reliable fix is to leave the table.
      cell: (r, c) => (
        <span
          onClick={e => togglePriceHistory(r.ticker, c.price, e.currentTarget, {
            total: c.netPlusOpen,
            // Today's four terms, so the popover can difference each one against
            // the same term at a past visit instead of only the total.
            optionsRealized: Math.round((r.totalRealized || 0) * 100) / 100,
            stockRealized: Math.round((c.stockRealized || 0) * 100) / 100,
            stockUnrealized: Math.round((c.stockUnrealized || 0) * 100) / 100,
            openOptions: Math.round((r.openUnrealizedPnL || 0) * 100) / 100,
            shares: c.pos ?? null,
          })}
          title={`Net (${fmt(c.net)}) + Open P&L (${r.openUnrealizedPnL != null ? fmt(r.openUnrealizedPnL) : '—'})`
            + (c.price > 0 ? ' · click for previous visits to this price' : '')}
          style={{ fontWeight: 700, fontSize: 14, color: pnlColor(c.netPlusOpen, isDark),
                   cursor: c.price > 0 ? 'pointer' : 'default',
                   borderBottom: c.price > 0 ? `1px dotted ${border}` : 'none' }}>
          {fmt(c.netPlusOpen)}
          {r.openIncomplete && <span style={{ fontSize: 10, color: '#f59e0b' }}
            title={`Incomplete: ${r.openLegsUnpriced} option leg(s) had no price, so they contribute nothing to this total.`}> partial</span>}
        </span>
      ),
      foot: (t) => <span style={{ color: pnlColor(t.net + t.openUnrealizedPnL, isDark), fontWeight: 700, fontSize: 15 }}>{fmt(t.net + t.openUnrealizedPnL)}</span> },

    // Side-by-side as-of columns, one per chosen metric, each placed beside its
    // live column (see NEIGHBOURS). Present only in side mode with a date.
    // Net + Open is assembled the way the as-of view itself builds it.
    ...(!sideAsOf ? [] : AS_OF_METRICS.filter(m => asOfSideCols.includes(m.key)).map(m => ({
      key: `asOf_${m.key}`, label: `${m.short} ${fmtDate(sideAsOf)}`, borderLeft: '2px',
      title: `${m.label} as of ${fmtDate(sideAsOf)}: trades after that date excluded, stock at that day's close, open options a Black–Scholes estimate. The small figure is the change since.`,
      cell: (r, c) => {
        if (asOfRows.loading) return <span style={{ fontSize: 10, color: textMid }}>…</span>
        const row = asOfRows.byTicker?.[r.ticker]
        const v = row ? m.then(row) : null
        if (v == null || !Number.isFinite(v)) return <span style={{ color: textMid }}>—</span>
        const nowV = m.now(r, c)
        const d = Number.isFinite(nowV) ? nowV - v : null
        const show = (x) => m.kind === 'shares' ? Math.round(x).toLocaleString() : fmt(x)
        return (
          <span style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', lineHeight: 1.15 }}>
            <span style={{ fontWeight: m.kind === 'pnl' ? 700 : 500, color: m.kind === 'pnl' ? pnlColor(v, isDark) : text }}>{show(v)}</span>
            {d != null && Math.abs(d) > 0.004 && <span title="Change since then" style={{ fontSize: 10.5, color: pnlColor(d, isDark) }}>{d >= 0 ? '+' : '−'}{show(Math.abs(d))} since</span>}
          </span>
        )
      },
      foot: m.kind !== 'pnl' ? undefined : () => {
        if (!asOfRows.byTicker) return null
        const v = Math.round(sorted.reduce((a, r) => {
          const row = asOfRows.byTicker[r.ticker]
          const x = row ? m.then(row) : null
          return a + (Number.isFinite(x) ? x : 0)
        }, 0) * 100) / 100
        return <span style={{ color: pnlColor(v, isDark), fontWeight: 700, fontSize: 15 }}>{fmt(v)}</span>
      },
    }))),

    // What-if columns. Present only while a move is selected, so the table is
    // unchanged when it's off.
    ...(scenarioMove === 0 ? [] : [
      { key: 'scenarioNet', label: `Net+Open @ ${scenarioMove > 0 ? '+' : ''}${scenarioMove}%`, borderLeft: '2px',
        title: `Net + Open P&L if this stock moved ${scenarioMove > 0 ? '+' : ''}${scenarioMove}% right now. Shares reprice directly; open options are repriced with Black–Scholes at the new underlying, holding time and implied vol fixed. Realized P&L is already banked and doesn't move.`,
        cell: (r, c) => c.sc == null ? <span style={{ color: textMid }}>—</span> : (
          <span title={`Stock ${c.sc.stockPnl != null ? fmt(c.sc.stockPnl) : '—'} + options ${fmt(c.sc.open)}` +
              (c.sc.hasOptionModel ? '' : ' (options not repriced — no vol from its mark; today\'s value carried over)')}
            style={{ fontWeight: 700, fontSize: 14, color: pnlColor(c.sc.netPlusOpen, isDark) }}>
            {fmt(c.sc.netPlusOpen)}
            {!c.sc.hasOptionModel && r.openUnrealizedPnL != null && <span style={{ fontSize: 10, color: '#f59e0b' }}> ~</span>}
          </span>
        ),
        foot: (t) => <span style={{ color: pnlColor(t.scenarioNetPlusOpen, isDark), fontWeight: 700, fontSize: 15 }}>{fmt(t.scenarioNetPlusOpen)}</span> },

      { key: 'scenarioDelta', label: 'Δ vs now', borderLeft: '1px',
        title: 'Change from where the position stands today. This is the part the move is responsible for.',
        cell: (r, c) => c.sc == null ? <span style={{ color: textMid }}>—</span> : (
          <span style={{ fontWeight: 700, color: pnlColor(c.sc.delta, isDark) }}>
            {c.sc.delta >= 0 ? '+' : ''}{fmt(c.sc.delta)}
          </span>
        ),
        foot: (t) => {
          const d = Math.round((t.scenarioNetPlusOpen - (t.net + t.openUnrealizedPnL)) * 100) / 100
          return <span style={{ color: pnlColor(d, isDark), fontWeight: 700, fontSize: 15 }}>{d >= 0 ? '+' : ''}{fmt(d)}</span>
        } },
    ]),

    { key: 'returnPct', label: 'Return %', borderLeft: '1px',
      title: 'Total return = (Net + Open P&L) ÷ cost basis of the shares.',
      cell: (r, c) => <span title={c.returnPct == null ? 'No open shares to compute a return on' : `On the ${fmt(c.costBasis)} cost basis`}
        style={{ fontWeight: 700, color: c.returnPct == null ? textMid : pnlColor(c.returnPct, isDark) }}>
        {c.returnPct != null ? `${c.returnPct >= 0 ? '+' : ''}${c.returnPct.toFixed(1)}%` : '—'}</span>,
      foot: (t) => {
        const npo = t.net + t.openUnrealizedPnL
        const ret = t.costBasis > 0 ? Math.round((npo / t.costBasis) * 1000) / 10 : null
        return <span style={{ fontWeight: 700, fontSize: 15, color: ret == null ? textMid : pnlColor(ret, isDark) }}>
          {ret != null ? `${ret >= 0 ? '+' : ''}${ret.toFixed(1)}%` : '—'}</span>
      } },

    { key: 'dayPnl', label: 'Day P&L', sort: 'dayPnl', borderLeft: '1px',
      title: 'Today’s mark-to-market move: shares × stock move since yesterday’s close, plus open options.',
      cell: (r) => <span title={r.dayPnl != null
          ? `Stock ${r.dayStockPnl != null ? fmt(r.dayStockPnl) : '—'} + options ${r.dayOptionPnl != null ? fmt(r.dayOptionPnl) : '—'}` +
            (r.dayOptionBasis === 'market' ? ' · option move from real prints at both ends'
             : r.dayOptionBasis === 'model' ? ' · option move MODELLED (no market print both ends) — an estimate of the move, not the move'
             : r.dayOptionBasis === 'mixed' ? ' · some legs modelled, some from real prints'
             : '')
          : r.dayIncomplete
            ? 'No daily stock price for this name, so the day can\'t be reported. Showing the option side alone would flip the sign on a down day — the shares fall while short options gain.'
            : 'No prior-day close available yet'}
        style={{ fontWeight: 700, color: pnlColor(r.dayPnl, isDark) }}>
        {r.dayPnl != null ? `${r.dayPnl >= 0 ? '+' : ''}${fmt(r.dayPnl)}` : '—'}
        {r.dayIncomplete && <span style={{ fontSize: 10, color: '#f59e0b' }}> no px</span>}
        {/* Shown but not whole — the total is here, one leg just isn't in it. */}
        {r.dayPartial && <span style={{ fontSize: 10, color: '#f59e0b' }}
          title="At least one option leg had no usable move, so this total is incomplete."> partial</span>}
        {r.dayOptionBasis === 'model' && <span style={{ fontSize: 10, color: '#f59e0b' }}> ~</span>}</span>,
      foot: (t) => <span style={{ color: pnlColor(t.dayPnl, isDark), fontWeight: 700, fontSize: 15 }}>{t.dayPnl != null ? `${t.dayPnl >= 0 ? '+' : ''}${fmt(t.dayPnl)}` : '—'}</span> },

    { key: 'openExitPnL', label: 'Close Now', sort: 'openExitPnL', borderLeft: '1px',
      title: 'What the open options would really settle at if closed right now: shorts bought back at the ASK, longs sold at the BID. Always worse than Open P&L, which uses the mid — the mid is a valuation convention, not a price anyone fills at. Blank when there is no two-sided quote.',
      cell: (r) => r.openExitPnL == null
        ? <span style={{ color: textMid }} title="No live bid/ask for these contracts">—</span>
        : (
          <span title={r.exitSpreadCost != null
              ? `${fmt(r.exitSpreadCost)} worse than the mid-based Open P&L — that gap is the spread you cross to get out.`
              : ''}
            style={{ fontWeight: 600, color: pnlColor(r.openExitPnL, isDark) }}>
            {fmt(r.openExitPnL)}
          </span>
        ),
      foot: (t) => <span style={{ color: pnlColor(t.openExitPnL, isDark), fontWeight: 700 }}>
        {t.openExitPnL !== 0 ? fmt(t.openExitPnL) : '—'}</span> },

    // The two halves of the day, side by side with the combined figure.
    //
    // Each is shown on its own even when the OTHER one is missing, which is
    // safe here in a way it wasn't for the total: a labelled column that reads
    // "—" is visibly absent, whereas a total silently built from one half looks
    // like a whole number and inverts the sign on a down day. That's the trap
    // the combined column now refuses; these two are what it refuses to guess.
    { key: 'dayStockPnl', label: 'Day Stock', sort: 'dayStockPnl', borderLeft: '1px',
      title: 'Today’s stock move only: shares × (price now − yesterday’s close). Blank when no daily price arrived for this name.',
      cell: (r, c) => <span style={{ fontWeight: 600, color: pnlColor(r.dayStockPnl, isDark) }}>
        {r.dayStockPnl != null ? `${r.dayStockPnl >= 0 ? '+' : ''}${fmt(r.dayStockPnl)}` : '—'}
        {r.dayStockPnl == null && c.pos > 0 && <span style={{ fontSize: 10, color: '#f59e0b' }} title="Shares held but no daily price for this name."> no px</span>}
      </span>,
      foot: (t) => <span style={{ color: pnlColor(t.dayStockPnl, isDark), fontWeight: 700 }}>
        {t.dayStockPnl >= 0 ? '+' : ''}{fmt(t.dayStockPnl)}</span> },

    { key: 'dayOptionPnl', label: 'Day Options', sort: 'dayOptionPnl', borderLeft: '1px',
      title: 'Today’s move on open option legs only, from your side of each trade — a short gains when its mark falls, a long when it rises. Blank when no leg could be priced at both ends.',
      cell: (r) => {
        const tip = (r.dayOptionBasis === 'market' ? 'From real prints at both ends'
             : r.dayOptionBasis === 'model' ? 'MODELLED — repriced at yesterday’s underlying, an estimate of the move rather than the move'
             : r.dayOptionBasis === 'mixed' ? 'Some legs modelled, some from real prints' : '')
        const body = <>
          {r.dayOptionPnl != null ? `${r.dayOptionPnl >= 0 ? '+' : ''}${fmt(r.dayOptionPnl)}` : '—'}
          {r.dayOptionBasis === 'model' && <span style={{ fontSize: 10, color: '#f59e0b' }}> ~</span>}
        </>
        // Clickable whenever there are legs to show, INCLUDING when the total is
        // blank. A withheld day is the case most worth opening — the popover
        // names the leg that caused it, which the dash on its own cannot.
        if (!r.dayOptionLegs?.length) {
          return <span title={tip} style={{ fontWeight: 600, color: pnlColor(r.dayOptionPnl, isDark) }}>{body}</span>
        }
        return (
          <button onClick={e => { e.stopPropagation(); toggleDayLegs(r, e.currentTarget) }}
            title={`${tip}${tip ? ' · ' : ''}Click for the move on each leg`}
            style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', cursor: 'pointer',
              fontWeight: 600, color: pnlColor(r.dayOptionPnl, isDark),
              textDecoration: 'underline', textDecorationStyle: 'dotted', textUnderlineOffset: 3 }}>
            {body}
          </button>
        )
      },
      foot: (t) => <span style={{ color: pnlColor(t.dayOptionPnl, isDark), fontWeight: 700 }}>
        {t.dayOptionPnl >= 0 ? '+' : ''}{fmt(t.dayOptionPnl)}</span> },

    { key: 'vsStockPct', label: 'vs Stock %', borderLeft: '1px',
      title: 'How much better (or worse) options+stock did than just holding the shares, as a % of the stock result.',
      cell: (r, c) => <span title={c.vsStockPct == null ? 'No stock P&L to compare against' : `Net+Open ${fmt(c.netPlusOpen)} vs Stock ${fmt(c.stockPnl)}`}
        style={{ fontWeight: 700, color: c.vsStockPct == null ? textMid : pnlColor(c.optionsHelped ? 1 : -1, isDark) }}>
        {c.vsStockPct != null ? `${c.vsStockPct >= 0 ? '+' : ''}${c.vsStockPct.toFixed(1)}%` : '—'}</span>,
      foot: (t) => {
        const npo = t.net + t.openUnrealizedPnL
        const sp = t.stockUnrealizedPnL
        const pct = sp !== 0 ? Math.round(((npo - sp) / Math.abs(sp)) * 1000) / 10 : null
        return <span style={{ fontWeight: 700, color: pct == null ? textMid : pnlColor(npo >= sp ? 1 : -1, isDark) }}>
          {pct != null ? `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%` : '—'}</span>
      } },

    { key: 'startDate', label: 'Start Date', borderLeft: '1px', align: 'center',
      cell: (r, c) => c.isEditing ? (
        <span style={{ display: 'flex', gap: 4, justifyContent: 'center' }}>
          <input type="date" value={editDraft} onChange={e => setEditDraft(e.target.value)} autoFocus
            style={{ padding: '3px 6px', borderRadius: 4, border: `1px solid ${border}`, background: surface, color: text, fontSize: 12, width: 120 }} />
          <button onClick={() => saveSymbolDate(r.ticker, editDraft)} style={{ padding: '3px 8px', borderRadius: 4, border: 'none', background: '#22c55e', color: '#fff', fontSize: 11, cursor: 'pointer' }}>{'✓'}</button>
          <button onClick={() => setEditingSymbol(null)} style={{ padding: '3px 8px', borderRadius: 4, border: 'none', background: '#94a3b8', color: '#fff', fontSize: 11, cursor: 'pointer' }}>{'✗'}</button>
          {c.hasOverride && <button onClick={() => { clearSymbolDate(r.ticker); setEditingSymbol(null) }} style={{ padding: '3px 8px', borderRadius: 4, border: 'none', background: '#ef4444', color: '#fff', fontSize: 11, cursor: 'pointer' }}>Reset</button>}
        </span>
      ) : (
        <button onClick={() => { setEditingSymbol(r.ticker); setEditDraft(c.effectiveDate) }}
          title={c.hasOverride ? `Custom: ${c.effectiveDate}` : `Using global: ${c.effectiveDate}`}
          style={{ padding: '3px 10px', borderRadius: 4, border: `1px solid ${c.hasOverride ? '#3b82f6' : border}`,
            background: c.hasOverride ? (isDark ? '#1e3a5f' : '#eff6ff') : 'transparent',
            color: c.hasOverride ? '#3b82f6' : textMid, fontSize: 12, cursor: 'pointer', fontWeight: c.hasOverride ? 600 : 400 }}>
          {fmtDate(c.effectiveDate)}{c.hasOverride ? ' ✎' : ''}
        </button>) },

    { key: 'weekStock', label: 'Wk $', sort: 'weekStockPnl', borderLeft: '1px',
      title: 'Dollars up or down on the shares you hold since last week’s close — shares × the move, with the percent beneath. Blank when no shares are held or no reference close could be found.',
      cell: (r, c) => {
        if (c.weekStockPnl == null) {
          return <span style={{ color: isDark ? '#475569' : '#cbd5e1' }}
            title={c.wkRef ? 'No shares held, so there are no dollars to report.' : 'No closing price before this Monday could be found for this name.'}>{'—'}</span>
        }
        return (
          <span title={`${c.pos.toLocaleString()} shares × (${fmt(c.price)} − ${fmt(c.wkRef)}) since last week's close`}
            style={{ fontWeight: 700, color: pnlColor(c.weekStockPnl, isDark) }}>
            {c.weekStockPnl >= 0 ? '+' : ''}{fmt(c.weekStockPnl)}
            {c.weekStockPct != null && (
              <div style={{ fontSize: 10, fontWeight: 500, color: textMid }}>
                {c.weekStockPct >= 0 ? '+' : ''}{c.weekStockPct.toFixed(2)}%
              </div>
            )}
          </span>
        )
      },
      foot: (t) => <span style={{ color: pnlColor(t.weekStockPnl, isDark), fontWeight: 700 }}>
        {t.weekStockPnl >= 0 ? '+' : ''}{fmt(t.weekStockPnl)}</span> },

    { key: 'weekOptions', label: 'Wk Opt', sort: 'optionsThisWeek', borderLeft: '1px',
      title: 'Realized option P&L on this name since Monday — every leg closed this week, not just short calls. Pair it with Wk $ to see whether the stock or the options carried the week.',
      cell: (r) => <span style={{ fontWeight: 700, color: pnlColor(r.optionsThisWeek, isDark) }}
        title={r.optionsLastWeek ? `Last week: ${r.optionsLastWeek >= 0 ? '+' : ''}${fmt(r.optionsLastWeek)}` : ''}>
        {r.optionsThisWeek ? `${r.optionsThisWeek >= 0 ? '+' : ''}${fmt(r.optionsThisWeek)}` : '—'}</span>,
      foot: (t) => <span style={{ color: pnlColor(t.optionsThisWeek, isDark), fontWeight: 700 }}>
        {t.optionsThisWeek >= 0 ? '+' : ''}{fmt(t.optionsThisWeek)}</span> },

    { key: 'weekOptionsOpen', label: 'Wk Opt Open', sort: 'optionsOpenWeekChange',
      title: 'Mark-to-market move on option legs still OPEN, since last week’s close. Together with Wk Opt (closed legs) this is what the options did for you this week — the two add to the option half of the change in Net + Open. Measured between two recorded snapshots, so it needs a snapshot from before Monday; blank until one exists.',
      cell: (r) => {
        const v = r.optionsOpenWeekChange
        if (v == null) {
          return <span style={{ color: isDark ? '#475569' : '#cbd5e1' }}
            title="No snapshot from before this Monday yet. These are recorded as the panel loads, so this fills in once a week of history exists.">{'—'}</span>
        }
        return (
          <span style={{ fontWeight: 700, color: pnlColor(v, isDark) }}
            title={[
              r.optionsOpenLastWeekChange != null
                ? `Since last-last week: ${r.optionsOpenLastWeekChange >= 0 ? '+' : ''}${fmt(r.optionsOpenLastWeekChange)}` : null,
              r.optionsOpenWeekBasis === 'model'
                ? 'The earlier snapshot was MODELLED, so this move is an estimate against an estimate.'
                : r.optionsOpenWeekBasis === 'mixed' ? 'Some legs in the earlier snapshot were modelled.' : null,
            ].filter(Boolean).join(' · ')}>
            {v >= 0 ? '+' : ''}{fmt(v)}
            {(r.optionsOpenWeekBasis === 'model' || r.optionsOpenWeekBasis === 'mixed') &&
              <span style={{ fontSize: 10, color: '#f59e0b' }}> ~</span>}
          </span>
        )
      },
      foot: (t) => <span style={{ color: pnlColor(t.optionsOpenWeekChange, isDark), fontWeight: 700 }}>
        {t.optionsOpenWeekChange >= 0 ? '+' : ''}{fmt(t.optionsOpenWeekChange)}</span> },

    { key: 'weekTotal', label: 'Wk P&L', borderLeft: '1px',
      title: 'The week so far on this name: Wk $ (shares) + Wk Opt (options closed) + Wk Opt Open (options still open).',
      cell: (r, c) => {
        const parts = [c.weekStockPnl, r.optionsThisWeek || 0, r.optionsOpenWeekChange]
        if (parts.every(v => v == null || v === 0)) return <span style={{ color: isDark ? '#475569' : '#cbd5e1' }}>{'—'}</span>
        const v = parts.reduce((a, x) => a + (x || 0), 0)
        // Open options held but no week-start snapshot: the total is missing that piece.
        const partial = r.optionsOpenWeekChange == null && r.openUnrealizedPnL != null
        return (
          <span style={{ fontWeight: 800, color: pnlColor(v, isDark) }}
            title={`Shares ${c.weekStockPnl != null ? fmt(c.weekStockPnl) : '—'} + closed options ${fmt(r.optionsThisWeek || 0)} + open options ${r.optionsOpenWeekChange != null ? fmt(r.optionsOpenWeekChange) : '— (no snapshot yet)'}`}>
            {v >= 0 ? '+' : ''}{fmt(v)}
            {partial && <span style={{ fontSize: 10, color: '#f59e0b' }}> partial</span>}
          </span>
        )
      },
      foot: (t) => {
        const v = t.weekStockPnl + t.optionsThisWeek + t.optionsOpenWeekChange
        return <span style={{ color: pnlColor(v, isDark), fontWeight: 800, fontSize: 15 }}>{v >= 0 ? '+' : ''}{fmt(v)}</span>
      } },

    { key: 'weeklyChangePct', label: 'Wk % (px)', sort: 'weeklyChangePct', borderLeft: '1px',
      title: 'Stock price change over the past ~week (5 trading days)',
      cell: (r) => <span title={r.weeklyChange != null ? `${r.weeklyChange >= 0 ? '+' : ''}${fmt(r.weeklyChange)} over ~1 week` : ''}
        style={{ fontWeight: 700, color: pnlColor(r.weeklyChangePct, isDark) }}>
        {r.weeklyChangePct != null ? `${r.weeklyChangePct >= 0 ? '+' : ''}${r.weeklyChangePct.toFixed(2)}%` : '—'}</span> },

    // Dividends. Income rather than a trading result, so it is reported BESIDE
    // Net and never added to it — Net stays Stock P&L + Options Total, which is
    // the identity every reconciliation of this table has been done against.
    // The money was in the database from the first import and nothing read it.
    { key: 'dividends', label: 'Dividends', sort: 'dividends', borderLeft: '1px',
      title: 'Cash dividends and manufactured payments received on this stock since the period start. Income, not a trading result: reported beside Net, never added to it.',
      cell: (r) => <span
        title={r.dividends ? `Received since ${r.startDate || 'the period start'}` : 'No dividends recorded in this period'}
        style={{ fontWeight: 700, color: r.dividends ? pnlColor(r.dividends, isDark) : textMid }}>
        {r.dividends ? fmt(r.dividends) : '—'}</span>,
      foot: (t) => <span style={{ fontWeight: 700, color: t.dividends ? pnlColor(t.dividends, isDark) : textMid }}>
        {t.dividends ? fmt(t.dividends) : '—'}</span> },
  ]

  const MOVABLE_KEYS = ALL_COLUMNS.filter(c => !c.pinned).map(c => c.key)
  // Saved order first, then any column added since — new columns append rather
  // than disappearing because they weren't in the stored list.
  const orderedKeys = (() => {
    const saved = (columnOrder || []).filter(k => MOVABLE_KEYS.includes(k))
    const missing = MOVABLE_KEYS.filter(k => !saved.includes(k))
    const out = [...saved, ...missing]

    // The what-if columns are only meaningful next to Net + Open P&L — they are
    // the same figure under a different price. Appended to a saved order they
    // land off the right edge of a table this wide, which reads as the control
    // doing nothing at all. So they're pulled back next to their reference
    // column every time rather than left wherever the append put them.
    // Only for columns the saved order has never seen. Once dragged somewhere
    // deliberately they're in `saved`, and that choice wins.
    // Each group of added columns is only meaningful beside its reference
    // column; appended to a saved order they land off the right edge of a table
    // this wide and read as though nothing happened.
    // The curve button belongs against the ticker it's for, and the ticker is
    // the pinned column — so there's no anchor key to sit after, it just goes
    // first. Same rule as the rest: only while the saved order has never seen
    // it. Drag it elsewhere once and that choice wins.
    if (missing.includes('payoff')) {
      out.splice(out.indexOf('payoff'), 1)
      out.unshift('payoff')
    }
    if (missing.includes('group')) {
      out.splice(out.indexOf('group'), 1)
      out.unshift('group')
    }
    const NEIGHBOURS = [
      { keys: ['scenarioNet', 'scenarioDelta'], anchor: 'netPlusOpen' },
      { keys: ['breakeven'], anchor: 'netPlusOpen' },
      { keys: ['weekStock', 'weekOptions', 'weekOptionsOpen'], anchor: 'dayPnl' },
      { keys: ['weekTotal'], anchor: 'weekOptionsOpen' },
      { keys: ['dayStockPnl', 'dayOptionPnl'], anchor: 'dayPnl' },
      { keys: ['openExitPnL'], anchor: 'openUnrealizedPnL' },
      { keys: ['openSpreads'], anchor: 'openUnrealizedPnL' },
      { keys: ['stockRealizedAll'], anchor: 'stockPnL' },
      ...AS_OF_METRICS.map(m => ({ keys: [`asOf_${m.key}`], anchor: m.anchor })),
      { keys: ['refPrice'], anchor: 'stockPrice' },
    ]
    let ordered = out
    for (const { keys, anchor: anchorKey } of NEIGHBOURS) {
      const fresh = keys.filter(k => missing.includes(k))
      if (!fresh.length) continue
      const rest = ordered.filter(k => !fresh.includes(k))
      const anchor = rest.indexOf(anchorKey)
      const at = anchor >= 0 ? anchor + 1 : rest.length
      rest.splice(at, 0, ...fresh)
      ordered = rest
    }
    return ordered
  })()
  const orderedColumns = [ALL_COLUMNS[0], ...orderedKeys.map(k => ALL_COLUMNS.find(c => c.key === k)).filter(Boolean)]

  const moveColumn = (fromKey, toKey) => {
    if (!fromKey || !toKey || fromKey === toKey) return
    const next = orderedKeys.filter(k => k !== fromKey)
    next.splice(next.indexOf(toKey), 0, fromKey)
    saveColumnOrder(next)
  }

  // Nudge one place at a time. Dragging a table header is unusable on a touch
  // screen — the gesture is the page's scroll — so the same reordering is
  // available as buttons. Order is shared between devices, so this and the
  // desktop drag are two ways at one setting.
  const nudgeColumn = (key, delta) => {
    const i = orderedKeys.indexOf(key)
    const j = i + delta
    if (i < 0 || j < 0 || j >= orderedKeys.length) return
    const next = [...orderedKeys]
    ;[next[i], next[j]] = [next[j], next[i]]
    saveColumnOrder(next)
  }

  const resetColumnOrder = () => saveColumnOrder([])

  const cellBorder = (c) => c.borderLeft ? { borderLeft: `${c.borderLeft} solid ${border}` } : {}

  return (
    <div style={{ marginBottom: '24px' }}>
      {/* P&L vs price for one ticker's open legs. The legs arrive a beat after
          the click, so the modal says it's loading rather than nothing
          happening — this endpoint prices every contract through Polygon and
          can take a few seconds on the first open. */}
      {payoffTicker && (() => {
        const row = rows.find(r => r.ticker === payoffTicker)
        const legs = (openLegs.positions || []).filter(p => p.ticker === payoffTicker)
        const spot = openLegs.stockPrices?.[payoffTicker] || row?.stockCurrentPrice || 0
        if (openLegs.loading || openLegs.error || !legs.length || !(spot > 0)) {
          return (
            <div onClick={() => setPayoffTicker(null)}
              style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
              <div onClick={e => e.stopPropagation()}
                style={{ background: surface, border: `1px solid ${border}`, borderRadius: 12, padding: '26px 30px', color: text, fontSize: 13, maxWidth: 420 }}>
                {openLegs.loading ? `Pricing ${payoffTicker}'s open contracts…`
                  : openLegs.error ? `Could not load open contracts: ${openLegs.error}`
                  : !legs.length ? `No open option legs found for ${payoffTicker}.`
                  : `No underlying price for ${payoffTicker}, so there is nothing to anchor the curve on.`}
                <div style={{ marginTop: 14, textAlign: 'right' }}>
                  <button onClick={() => setPayoffTicker(null)}
                    style={{ padding: '4px 12px', fontSize: 12, borderRadius: 6, border: `1px solid ${border}`, background: 'transparent', color: textMid, cursor: 'pointer' }}>Close</button>
                </div>
              </div>
            </div>
          )
        }
        // Through rowCtx rather than off the raw row, so the share count and
        // Net + Open are the SAME figures the grid is showing — including the
        // manual cost override and the live-price resolution it applies. Copying
        // them at click time would work too, until the table refreshed under an
        // open modal and the two quietly diverged.
        const ctx = row ? rowCtx(row, 0) : null
        return (
          <OptionPayoffChart
            ticker={payoffTicker}
            legs={legs}
            spot={(ctx?.price > 0 ? ctx.price : null) || spot}
            legSpot={spot}
            shares={ctx?.pos || row?.stockPosition || 0}
            netOpenNow={Number.isFinite(ctx?.netPlusOpen) ? ctx.netPlusOpen : null}
            isDark={isDark}
            onClose={() => setPayoffTicker(null)}
          />
        )
      })()}
      {/* Header controls */}
      {/* position + z-index so the toolbar's popovers stay above the table.
          .floating-panel:hover applies a transform, and a transform creates a
          stacking context — so hovering the table promoted the whole panel above
          this row and swallowed the open "hidden tickers" list. That's why it
          only misbehaved sometimes: it depended on where the cursor was. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '16px', marginBottom: '16px', flexWrap: 'wrap', position: 'relative', zIndex: 30 }}>
        <h2 style={{ margin: 0, fontSize: '18px', fontWeight: '700', color: text }}>Options YTD by Underlying</h2>
        {/* Live prices only, so it has no place in a point-in-time view. */}
        {!asOfDate && <CallSpreadPill broker={broker} onPickTicker={onPickTicker} />}
        {!asOfDate && <PlaybookView broker={broker} onPickTicker={onPickTicker} />}
        {!asOfDate && <RecoveryView broker={broker} onPickTicker={onPickTicker} netPlusOpen={rows.length ? totals.net + totals.openUnrealizedPnL : null} />}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <label style={{ fontSize: '13px', color: textMid, fontWeight: '500' }}>Default Start:</label>
          <input
            type="date"
            value={globalStart}
            onChange={(e) => applyGlobalStart(e.target.value)}
            style={{
              padding: '5px 8px', borderRadius: '6px', border: `1px solid ${border}`,
              background: surface, color: text, fontSize: '13px', cursor: 'pointer'
            }}
          />
          <label style={{ fontSize: '13px', color: asOfDate ? '#8b5cf6' : textMid, fontWeight: asOfDate ? 700 : 500, marginLeft: '4px' }}>As of:</label>
          <input
            type="date"
            value={asOfDate}
            onChange={(e) => setAsOf(e.target.value)}
            title="Point-in-time view. Full view shows the whole grid as of this date; Side by side keeps the grid live and adds the chosen columns as of this date. ✕ Live clears it."
            style={{
              padding: '5px 8px', borderRadius: '6px', border: `1px solid ${asOfDate ? '#8b5cf6' : border}`,
              background: asOfDate ? (isDark ? '#2e1e47' : '#f3e8ff') : surface, color: text, fontSize: '13px', cursor: 'pointer'
            }}
          />
          <select value={asOfMode} onChange={(e) => setAsOfMode(e.target.value)}
            title="Full: the whole grid as of that date. Side by side: the grid stays live and the chosen as-of columns sit next to the live ones."
            style={{ padding: '5px 6px', borderRadius: 6, border: `1px solid ${asOfDate ? '#8b5cf6' : border}`, background: surface, color: text, fontSize: 12 }}>
            <option value="full">Full view</option>
            <option value="side">Side by side</option>
          </select>
          {asOfMode === 'side' && (
            <details style={{ position: 'relative' }}>
              <summary style={{ listStyle: 'none', cursor: 'pointer', padding: '5px 10px', borderRadius: 6, border: `1px solid ${border}`, fontSize: 12, color: textMid, background: surface }}>
                Columns ({asOfSideCols.length}) ▾</summary>
              <div style={{ position: 'absolute', zIndex: 50, top: '110%', left: 0, background: surface, border: `1px solid ${border}`, borderRadius: 8, padding: '6px 10px', boxShadow: '0 6px 20px rgba(0,0,0,.18)', minWidth: 190 }}>
                {AS_OF_METRICS.map((m, i) => (
                  <React.Fragment key={m.key}>
                  {m.group && m.group !== AS_OF_METRICS[i - 1]?.group && (
                    <div style={{ fontSize: 10, fontWeight: 700, color: textMid, textTransform: 'uppercase', letterSpacing: '.05em', margin: '6px 0 2px', borderTop: `1px solid ${border}`, paddingTop: 5 }}>{m.group}</div>
                  )}
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: text, padding: '3px 0', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                    <input type="checkbox" checked={asOfSideCols.includes(m.key)} onChange={() => toggleAsOfSideCol(m.key)} />
                    {m.label}
                  </label>
                  </React.Fragment>
                ))}
              </div>
            </details>
          )}
          {asOfRows.error && <span style={{ fontSize: 12, color: '#dc2626' }} title={asOfRows.error}>as-of failed</span>}
          {asOfDate && (
            <button onClick={() => setAsOf('')} title="Back to live"
              style={{ padding: '5px 10px', borderRadius: '6px', border: `1px solid ${border}`, background: surface, color: textMid, fontSize: '12px', cursor: 'pointer' }}>
              ✕ Live
            </button>
          )}
          <button
            onClick={() => { fetchData(); fetchStockHoldings() }}
            style={{
              padding: '5px 12px', borderRadius: '6px', border: 'none',
              background: '#3b82f6', color: 'white', fontSize: '12px',
              fontWeight: '600', cursor: 'pointer'
            }}
          >
            Refresh
          </button>
          {lastUpdated && (
            <span style={{ fontSize: '11px', color: textMid, whiteSpace: 'nowrap' }}
              title="Auto-refreshes every 2 minutes and when you return to the tab">
              updated {new Date(lastUpdated).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}
            </span>
          )}
        </div>
        {/* Row view: everything / only names with options / only held stocks */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          {[
            ['all', 'All', 'Every row — names with option activity plus stocks you hold without options'],
            ['options', 'Has options', 'Only names with option activity in the selected period'],
            ['stock', 'Stock only', 'Only stocks you currently hold that have no option activity'],
          ].map(([key, label, tip]) => (
            <button
              key={key}
              onClick={() => changeRowView(key)}
              title={tip}
              style={{
                padding: '5px 10px', fontSize: 12, fontWeight: 600, cursor: 'pointer',
                borderRadius: 6,
                border: `1px solid ${rowView === key ? '#667eea' : border}`,
                background: rowView === key ? '#667eea' : 'transparent',
                color: rowView === key ? '#fff' : textMid,
              }}
            >
              {label}
              {key === 'stock' && stockOnlyCount > 0 && (
                <span style={{ marginLeft: 5, opacity: 0.75, fontWeight: 500, fontSize: 11 }}>{stockOnlyCount}</span>
              )}
            </button>
          ))}
        </div>

        <button onClick={toggleGroupView}
          title={groupView ? 'Back to one list' : (groupNames.length ? 'Split the table by your groups, each with a subtotal' : 'Name groups in the Group column first, then split the table by them')}
          style={{ padding: '5px 10px', fontSize: 12, fontWeight: 600, cursor: 'pointer', borderRadius: 6,
            border: `1px solid ${groupView ? '#667eea' : border}`, background: groupView ? '#667eea' : 'transparent',
            color: groupView ? '#fff' : textMid }}>
          ▤ Group{groupNames.length ? <span style={{ marginLeft: 5, opacity: 0.75, fontWeight: 500, fontSize: 11 }}>{groupNames.length}</span> : null}
        </button>
        <datalist id="ytd-group-names">{groupNames.map(g => <option key={g} value={g} />)}</datalist>

        {/* Period for the "Price N ago" column; Off removes it. */}
        <label style={{ fontSize: 12, color: refPeriod ? '#0ea5e9' : textMid, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 4 }}
          title="Adds a column beside Stock Price with the close this long ago and the % move since">
          Price ago:
          <select value={refPeriod} onChange={(e) => setRefPeriod(e.target.value)}
            style={{ padding: '4px 6px', borderRadius: 6, border: `1px solid ${refPeriod ? '#0ea5e9' : border}`, background: surface, color: text, fontSize: 12 }}>
            <option value="">Off</option>
            <option value="1W">1W</option>
            <option value="1M">1M</option>
            <option value="3M">3M</option>
            <option value="6M">6M</option>
            <option value="1Y">1Y</option>
          </select>
        </label>

        {/* Row height. The table is 28 columns and the list is long, so the real
            limit is what fits on screen. Compact trades padding for rows. */}
        <button
          onClick={() => { const v = !dense; setDense(v); setPref(LS_DENSE_KEY, v) }}
          title={dense ? 'Comfortable row height' : 'Compact rows — fit more on screen'}
          style={{
            padding: '5px 10px', fontSize: 12, fontWeight: 600, cursor: 'pointer',
            borderRadius: 6,
            border: `1px solid ${dense ? '#667eea' : border}`,
            background: dense ? '#667eea' : 'transparent',
            color: dense ? '#fff' : textMid,
          }}
        >
          {dense ? '▤ Compact' : '▤ Compact'}
        </button>

        {/* What if every stock moved x% right now. The mirror of the theta
            column: that holds price and moves time, this holds time and moves
            price. Off by default so the table looks the same until asked. */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <span style={{ fontSize: 12, color: textMid, fontWeight: 600 }}
            title="Move every underlying by the same percentage and reprice. Shares reprice directly; open options are repriced with Black–Scholes at the new stock price, holding time to expiry and implied vol fixed. Realized P&L doesn't move — it's already banked.">
            What if
          </span>
          <select
            value={scenarioMove}
            onChange={e => setScenarioMove(parseFloat(e.target.value))}
            style={{
              padding: '5px 8px', fontSize: 12, fontWeight: 600, cursor: 'pointer', borderRadius: 6,
              border: `1px solid ${scenarioMove !== 0 ? '#667eea' : border}`,
              background: scenarioMove !== 0 ? '#667eea' : 'transparent',
              color: scenarioMove !== 0 ? '#fff' : textMid,
            }}
          >
            <option value={0}>off</option>
            {SCENARIO_CHOICES.map(m => (
              <option key={m} value={m}>{m > 0 ? '+' : ''}{m}%</option>
            ))}
          </select>
          {scenarioMove !== 0 && (
            <span style={{ fontSize: 11, color: '#f59e0b' }}
              title="Implied vol is held where it is today (sticky strike). A real selloff usually lifts vol, which makes short options cost more to close than this shows — so the downside here is the optimistic end.">
              vol fixed ⓘ
            </span>
          )}
        </div>
        {columnOrder.length > 0 && (
          <button
            onClick={() => saveColumnOrder([])}
            title="Put the columns back in their original order for this broker tab"
            style={{
              padding: '5px 10px', fontSize: 11, fontWeight: 600, cursor: 'pointer',
              borderRadius: 6, fontFamily: 'inherit',
              border: `1px solid ${border}`, background: 'transparent', color: textMid,
            }}
          >Reset columns</button>
        )}
        <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="🔍 Search ticker…"
            style={{
              padding: '5px 26px 5px 10px', borderRadius: '6px', border: `1px solid ${border}`,
              background: surface, color: text, fontSize: '13px', width: '160px'
            }}
          />
          {search && (
            <button onClick={() => setSearch('')} title="Clear"
              style={{ position: 'absolute', right: '6px', border: 'none', background: 'transparent',
                color: textMid, cursor: 'pointer', fontSize: '14px', lineHeight: 1, padding: 0 }}>×</button>
          )}
        </div>
        {/* One place to choose what the table shows, instead of a per-row ✕
            that sat beside the chart link and got hit by mistake. Hiding is
            not just a view filter — a hidden ticker leaves the totals too — so
            it belongs somewhere deliberate rather than one stray click away. */}
        <div style={{ position: 'relative' }}>
          <button ref={hiddenBtnRef} onClick={() => setShowHiddenList(v => !v)}
            title={`Choose which tickers the table shows. Applies to the ${broker === 'all' ? 'All brokers' : broker} tab only, and hidden rows are left out of the totals.`}
            style={{ padding: '5px 10px', borderRadius: '6px',
              border: `1px solid ${hiddenTickers.length ? '#f59e0b' : border}`,
              background: surface, color: hiddenTickers.length ? '#f59e0b' : textMid,
              fontSize: '12px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
            {/* Spelt out rather than "(14/26)", which reads as one number
                at a glance and did — it got reported as 1426 tickers. */}
            ☑ Tickers{hiddenTickers.length > 0
              ? ` · ${allTickers.length - hiddenTickers.length} of ${allTickers.length} shown`
              : ''} ▾
          </button>
          {showHiddenList && hiddenAnchor && createPortal(
            <div data-hidden-list style={{ position: 'fixed', top: hiddenAnchor.top, left: hiddenAnchor.left,
              zIndex: 3000, background: surface, border: `1px solid ${border}`, borderRadius: '8px',
              padding: '8px', width: '260px', maxHeight: '60vh', overflowY: 'auto',
              boxShadow: '0 8px 24px rgba(0,0,0,0.18)' }}>
              <div style={{ fontSize: '10px', color: textMid, marginBottom: '6px', lineHeight: 1.4 }}>
                Unticked rows are hidden on <strong style={{ color: text }}>{broker === 'all' ? 'All brokers' : broker}</strong>{' '}
                and <strong style={{ color: text }}>left out of the totals</strong>.
              </div>
              <div style={{ display: 'flex', gap: '4px', marginBottom: '6px' }}>
                <button onClick={() => setAllHidden([])}
                  style={{ flex: 1, padding: '4px', borderRadius: '4px', border: 'none', background: '#3b82f6', color: 'white', fontSize: '11px', fontWeight: '600', cursor: 'pointer' }}>
                  Select all
                </button>
                <button onClick={() => setAllHidden(allTickers)}
                  style={{ flex: 1, padding: '4px', borderRadius: '4px', border: `1px solid ${border}`, background: 'transparent', color: textMid, fontSize: '11px', fontWeight: '600', cursor: 'pointer' }}>
                  Clear all
                </button>
              </div>
              {allTickers.length === 0 && (
                <div style={{ fontSize: 11, color: textMid, padding: '4px 2px' }}>No tickers in this period.</div>
              )}
              {allTickers.map(t => {
                const on = !hiddenSet.has(t)
                return (
                  <label key={t} style={{ display: 'flex', alignItems: 'center', gap: 8,
                    padding: '3px 2px', fontSize: 12.5, cursor: 'pointer',
                    color: on ? text : textMid }}>
                    <input type="checkbox" checked={on} onChange={() => toggleTickerVisible(t)}
                      style={{ cursor: 'pointer' }} />
                    <span style={{ fontWeight: on ? 600 : 400 }}>{t}</span>
                  </label>
                )
              })}
            </div>,
            document.body
          )}
        </div>
        {/* Reorder columns without dragging. On a phone the drag gesture is the
            page's own scroll, so header dragging can't work there. Order is
            stored per user, so setting it here or by dragging on a laptop are
            two routes to the same setting. */}
        <div style={{ position: 'relative' }}>
          <button ref={colBtnRef} onClick={() => setShowColumnEditor(v => !v)}
            title="Reorder columns with buttons — works on touch, and the order follows your account to every device."
            style={{ padding: '5px 10px', borderRadius: '6px', border: `1px solid ${showColumnEditor ? '#667eea' : border}`,
              background: showColumnEditor ? '#667eea' : surface, color: showColumnEditor ? '#fff' : textMid,
              fontSize: '12px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
            ⇅ Columns
          </button>
          {showColumnEditor && colAnchor && createPortal(
            <div data-column-editor style={{ position: 'fixed', top: colAnchor.top, left: colAnchor.left,
              zIndex: 3000, background: surface,
              border: `1px solid ${border}`, borderRadius: '8px', padding: '8px', width: '260px',
              maxHeight: '60vh', overflowY: 'auto', boxShadow: '0 8px 24px rgba(0,0,0,0.18)' }}>
              <div style={{ fontSize: '10px', color: textMid, marginBottom: '6px', lineHeight: 1.4 }}>
                Order for <strong style={{ color: text }}>{broker === 'all' ? 'All brokers' : broker}</strong>.
                Saved to your account, so it carries to your other devices.
              </div>
              {orderedColumns.filter(c => !c.pinned).map((col, idx, arr) => (
                <div key={col.key} style={{ display: 'flex', alignItems: 'center', gap: '4px', padding: '3px 0' }}>
                  <span style={{ flex: 1, fontSize: '12px', color: text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {typeof col.label === 'string' ? col.label : col.key}
                  </span>
                  <button onClick={() => nudgeColumn(col.key, -1)} disabled={idx === 0} title="Move left"
                    style={{ padding: '3px 8px', borderRadius: '4px', border: `1px solid ${border}`, background: isDark ? '#252d3d' : '#f1f5f9',
                      color: idx === 0 ? textMid : text, fontSize: '12px', cursor: idx === 0 ? 'default' : 'pointer', opacity: idx === 0 ? 0.4 : 1 }}>↑</button>
                  <button onClick={() => nudgeColumn(col.key, 1)} disabled={idx === arr.length - 1} title="Move right"
                    style={{ padding: '3px 8px', borderRadius: '4px', border: `1px solid ${border}`, background: isDark ? '#252d3d' : '#f1f5f9',
                      color: idx === arr.length - 1 ? textMid : text, fontSize: '12px', cursor: idx === arr.length - 1 ? 'default' : 'pointer', opacity: idx === arr.length - 1 ? 0.4 : 1 }}>↓</button>
                </div>
              ))}
              <button onClick={resetColumnOrder}
                style={{ width: '100%', marginTop: '6px', padding: '5px', borderRadius: '4px', border: 'none', background: '#94a3b8', color: 'white', fontSize: '11px', fontWeight: '600', cursor: 'pointer' }}>
                Reset to default
              </button>
            </div>,
            document.body
          )}
        </div>
        <span style={{ fontSize: '12px', color: textMid }}>
          Click a date cell to set a per-symbol start date · choose which tickers show with ☑ Tickers · reorder columns by dragging a header or with ⇅ Columns (saved to your account)
        </span>
        {stockDebug && (
          <span style={{ fontSize: '11px', padding: '2px 8px', borderRadius: '4px',
            background: stockDebug.holdings?.length > 0 ? '#22c55e22' : '#f59e0b22',
            color: stockDebug.holdings?.length > 0 ? '#22c55e' : '#f59e0b' }}>
            Stock: {stockDebug.holdings?.length > 0
              ? `${stockDebug.holdings.length} holdings loaded`
              : `0 holdings — ${JSON.stringify(stockDebug.debug || stockDebug.error || 'no data').slice(0,120)}`}
          </span>
        )}
      </div>

      {asOf && (
        <div style={{ padding: '10px 14px', borderRadius: '8px', background: isDark ? '#2e1e47' : '#f3e8ff', border: `1px solid ${isDark ? '#5b3a8a' : '#d8b4fe'}`, color: isDark ? '#e2e8f0' : '#6b21a8', marginBottom: '12px', fontSize: '13px' }}>
          🕒 <strong>As of {fmtDate(asOf)}</strong> — trades after this date are excluded. Realized P&L, open premium, and stock positions/values reflect that day (stock priced at its close). {(() => { const m = rows.reduce((a, r) => { const x = r.asOfMarks; if (x) { a.saved += x.saved; a.estimated += x.estimated; a.missing += x.missing } return a }, { saved: 0, estimated: 0, missing: 0 }); const n = m.saved + m.estimated + m.missing; return !n ? <>Open P&L: no open options that day.</> : m.saved === n ? <>Open P&L is priced from that day’s saved closing bid/ask for all {n} open legs.</> : <><em>Open P&L is partly estimated</em> (marked “~”): {m.saved} of {n} open legs priced from that day’s saved closing bid/ask{m.estimated ? `, ${m.estimated} sold calls estimated with Black–Scholes` : ''}{m.missing ? `, ${m.missing} left at what was paid (no price saved; closing prices are saved from Nov 30, 2026)` : ''}.</> })()} Day P&L / Wk% are blank for past dates.
        </div>
      )}

      {error && (
        <div style={{ padding: '10px 14px', borderRadius: '8px', background: '#fee2e2', color: '#991b1b', marginBottom: '12px', fontSize: '13px' }}>
          {error}
        </div>
      )}

      {loading && (
        <div style={{ textAlign: 'center', padding: '24px', color: textMid, fontSize: '14px' }}>Loading…</div>
      )}

      {!loading && rows.length === 0 && !error && (
        <div style={{ textAlign: 'center', padding: '32px', color: textMid, fontSize: '14px' }}>
          No options data found from {fmtDate(globalStart)}. Upload a CSV to get started.
        </div>
      )}

      {/* Up/down at a glance on Net + Open for the chosen period: how many
          names are ahead, how many behind, and what each side adds up to.
          Built from the same per-row figure the column shows. */}
      {!loading && rows.length > 0 && (() => {
        const vals = sorted.map((row, i) => ({ t: row.ticker, v: rowCtx(row, i).netPlusOpen }))
          .filter(x => Number.isFinite(x.v))
        const up = vals.filter(x => x.v > 0), down = vals.filter(x => x.v < 0)
        const sum = (xs) => xs.reduce((a, x) => a + x.v, 0)
        const total = sum(vals)
        const best = [...vals].sort((a, b) => b.v - a.v)[0], worst = [...vals].sort((a, b) => a.v - b.v)[0]
        const pctUp = vals.length ? up.length / vals.length : 0
        // The Day P&L column's own total, for the same names. A name whose day
        // can't be reported is counted as left out rather than as zero.
        const dayRows = asOf ? [] : sorted.filter(r => r.dayPnl != null)
        const day = dayRows.reduce((a, r) => a + r.dayPnl, 0)
        const dayStock = dayRows.reduce((a, r) => a + (r.dayStockPnl || 0), 0)
        const dayOut = sorted.filter(r => r.dayPnl == null && r.dayIncomplete).length
        const dayPart = dayRows.filter(r => r.dayPartial).length
        const plus = (v) => `${v >= 0 ? '+' : ''}${fmt(v)}`
        const period = asOf ? `${fmtDate(globalStart)} – ${fmtDate(asOf)}` : `since ${fmtDate(globalStart)}`
        const stat = (label, value, color, sub) => (
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 11, color: textMid, fontWeight: 600 }}>{label}</div>
            <div style={{ fontSize: 20, fontWeight: 700, color, fontVariantNumeric: 'tabular-nums' }}>{value}</div>
            {sub && <div style={{ fontSize: 11, color: textMid }}>{sub}</div>}
          </div>
        )
        return (
          <div className="floating-panel" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '12px 28px',
            padding: '12px 16px', marginBottom: 12, borderRadius: 10, border: `1px solid ${border}`, background: surface }}>
            {stat(`Net + Open · ${period}`, fmt(total), pnlColor(total, isDark), `${vals.length} names`)}
            {dayRows.length > 0 && stat('Day P&L', plus(day), pnlColor(day, isDark),
              `stock ${plus(dayStock)} · options ${plus(day - dayStock)}`
                + (dayOut ? ` · ${dayOut} left out` : '') + (dayPart ? ` · ${dayPart} partial` : ''))}
            {stat('Up', `${up.length}`, pnlColor(1, isDark), `${fmt(sum(up))}`)}
            {stat('Down', `${down.length}`, pnlColor(-1, isDark), `${fmt(sum(down))}`)}
            <div style={{ flex: '1 1 160px', minWidth: 140 }}>
              <div style={{ display: 'flex', height: 8, borderRadius: 4, overflow: 'hidden', background: border }}>
                <div style={{ width: `${pctUp * 100}%`, background: pnlColor(1, isDark) }} />
                <div style={{ width: `${vals.length ? down.length / vals.length * 100 : 0}%`, background: pnlColor(-1, isDark), marginLeft: 'auto' }} />
              </div>
              <div style={{ fontSize: 11, color: textMid, marginTop: 4 }}>
                {Math.round(pctUp * 100)}% up
                {best && best.v > 0 && <> · best <b style={{ color: text }}>{best.t}</b> {fmt(best.v)}</>}
                {worst && worst.v < 0 && <> · worst <b style={{ color: text }}>{worst.t}</b> {fmt(worst.v)}</>}
              </div>
            </div>
          </div>
        )
      })()}

      {/* Day P&L check. Day P&L is built leg by leg from yesterday's closing
          prices; this measures the same day a second, independent way — how
          far each name's Net + Open has moved since what the panel showed at
          yesterday's close. The two share no prior-day option prices, so a bad
          previous close on a thin contract shows up as a gap on its ticker.
          Stock timing is corrected (shares x close-vs-capture price); option
          timing can't be, hence the capture time on show. */}
      {!loading && rows.length > 0 && !asOf && scenarioMove === 0 && dayCheckSnap && (() => {
        const snap = dayCheckSnap.byTicker || {}
        const per = rows.map((r, i) => {
          const c = rowCtx(r, i)
          const was = snap[r.ticker]
          if (!Number.isFinite(c.netPlusOpen)) return null
          // The stock's prior close, recovered from the row's own day move.
          const prevClose = (c.pos > 0 && r.dayStockPnl != null && c.price > 0) ? c.price - r.dayStockPnl / c.pos : null
          const stockGap = (was && was.sh > 0 && was.px > 0 && prevClose > 0) ? was.sh * (prevClose - was.px) : 0
          const moved = c.netPlusOpen - (was ? was.n : 0) - stockGap
          return { t: r.ticker, moved, day: r.dayPnl, isNew: !was, gap: r.dayPnl != null ? r.dayPnl - moved : null }
        }).filter(Boolean)
        const gone = Object.keys(snap).filter(t => !rows.some(r => r.ticker === t))
        const movedTotal = per.reduce((a, x) => a + x.moved, 0) - gone.reduce((a, t) => a + (snap[t].n || 0), 0)
        const dayTotal = totals.dayPnl
        const gap = dayTotal - movedTotal
        // A few dollars of rounding and a few % of drift are normal; beyond
        // that one of the two is wrong and the biggest single gap is the lead.
        const tolerance = Math.max(150, Math.abs(dayTotal) * 0.1)
        const ok = Math.abs(gap) <= tolerance
        const worst = per.filter(x => x.gap != null).sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap)).slice(0, 3)
          .filter(x => Math.abs(x.gap) >= 50)
        const when = `${fmtDate(dayCheckSnap.asofDate)} ${dayCheckSnap.capturedEt}`
        const tone = ok ? '#22c55e' : '#f59e0b'
        return (
          <div className="floating-panel" style={{ padding: '8px 14px', marginBottom: 12, borderRadius: 10,
            border: `1px solid ${border}`, background: surface, fontSize: 12.5, color: text, lineHeight: 1.6,
            boxShadow: `inset 3px 0 0 ${tone}` }}
            title={"Day P&L is built leg by leg from yesterday's closing prices. This check measures the day another way: "
              + "how far each name's Net + Open has moved since the panel's snapshot at yesterday's close. "
              + "They share no prior-day option prices, so a bad previous close on a thin contract shows up as a gap on its ticker. "
              + "Trades imported since the snapshot and cost-basis edits also move Net + Open, and show up here too."}>
            <strong>Day P&amp;L check:</strong>{' '}
            Day P&amp;L <b style={{ color: pnlColor(dayTotal, isDark) }}>{dayTotal >= 0 ? '+' : ''}{fmt(dayTotal)}</b>
            {' '}vs Net + Open moved <b style={{ color: pnlColor(movedTotal, isDark) }}>{movedTotal >= 0 ? '+' : ''}{fmt(movedTotal)}</b>
            {' '}since {when}
            {' · '}<b style={{ color: tone }}>{ok ? 'agrees' : `off by ${fmt(Math.abs(gap))}`}</b>
            {!ok && worst.length > 0 && (
              <span style={{ color: textMid }}>
                {' · '}biggest gaps:{' '}
                {worst.map((x, i) => (
                  <span key={x.t}>{i ? ', ' : ''}<b style={{ color: text }}>{x.t}</b> {x.gap >= 0 ? '+' : ''}{fmt(x.gap)}{x.isNew ? ' (new since snapshot)' : ''}</span>
                ))}
                {' '}— open its Day Options to see which leg's prices don't fit
              </span>
            )}
            {dayCheckSnap.afterClose && (
              <div style={{ fontSize: 11, color: '#f59e0b' }}>
                No snapshot from before 4pm that day, so this measures from {dayCheckSnap.capturedEt} — after-hours option
                marks make it rougher than usual.
              </div>
            )}
          </div>
        )
      })()}

      {!loading && rows.length > 0 && (
        <div ref={tableWrapRef}
          onScroll={(e) => {
            // Keep the proxy in step when the table is scrolled by any other
            // means — the real bar, a trackpad swipe, shift+wheel.
            if (proxyRef.current) proxyRef.current.scrollLeft = e.currentTarget.scrollLeft
          }}
          // A height cap makes this box the vertical scroller too. The header
          // and totals rows were already sticky, but only against a box that
          // scrolls: with overflowX alone the PAGE scrolled, and the column
          // names went off the top with it.
          className="floating-panel" style={{ overflow: 'auto', maxHeight: 'calc(100vh - 90px)', position: 'relative', borderRadius: '10px', border: `1px solid ${border}` }}>
          <table className="ytd-panel-table" style={{ width: '100%', borderCollapse: 'separate', borderSpacing: 0, fontSize: '13px', background: surface }}>
            <colgroup>
              <col style={{ width: '44px' }} />
            </colgroup>
            <thead>
              <tr style={{ background: headerBg, borderBottom: `2px solid ${border}` }}>
                {orderedColumns.map(col => {
                  const pinned = !!col.pinned
                  const base = col.sort ? thStyle(col.sort) : { ...thStyle(null), cursor: 'default' }
                  const isDragTarget = dragOverKey === col.key && dragKey && dragKey !== col.key
                  return (
                    <th
                      key={col.key}
                      draggable={!pinned}
                      onDragStart={e => { if (pinned) return; setDragKey(col.key); e.dataTransfer.effectAllowed = 'move' }}
                      onDragOver={e => { if (pinned || !dragKey) return; e.preventDefault(); if (dragOverKey !== col.key) setDragOverKey(col.key) }}
                      onDrop={e => { if (pinned) return; e.preventDefault(); moveColumn(dragKey, col.key); setDragKey(null); setDragOverKey(null) }}
                      onDragEnd={() => { setDragKey(null); setDragOverKey(null) }}
                      onClick={col.sort ? () => toggleSort(col.sort) : undefined}
                      title={col.title || (pinned ? undefined : 'Drag to reorder')}
                      style={{
                        ...base,
                        ...(col.align === 'left' ? { textAlign: 'left', padding: '10px 4px' } : {}),
                        ...(col.align === 'center' ? { textAlign: 'center' } : {}),
                        ...cellBorder(col),
                        ...(pinned
                          ? {
                              position: 'sticky', left: 0, top: 0, zIndex: 4,
                              background: sortField === 'ticker' ? (isDark ? '#1a2035' : '#f0f4ff') : (isDark ? '#151929' : '#f8fafc'),
                              boxShadow: `2px 0 4px ${isDark ? 'rgba(0,0,0,0.4)' : 'rgba(0,0,0,0.08)'}`,
                            }
                          : { cursor: dragKey ? 'grabbing' : 'grab' }),
                        ...(isDragTarget ? { boxShadow: 'inset 3px 0 0 var(--accent)' } : {}),
                        ...(dragKey === col.key ? { opacity: 0.4 } : {}),
                      }}
                    >
                      {col.header ? col.header() : col.label}
                      {col.sort && <SortIcon field={col.sort} />}
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody>
              {(() => {
                const renderRow = (row, i) => {
                const c = rowCtx(row, i)
                return (
                  <React.Fragment key={row.ticker}>
                  <tr
                    style={{ borderBottom: `1px solid ${border}`, background: c.tickerBg }}
                    onMouseEnter={e => { e.currentTarget.style.background = rowHover }}
                    onMouseLeave={e => { e.currentTarget.style.background = c.tickerBg }}
                  >
                    {orderedColumns.map(col => col.pinned ? (
                      <td key={col.key} style={{
                        padding: padPin, fontWeight: 700, color: text, letterSpacing: '0.03em',
                        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                        position: 'sticky', left: 0, zIndex: 1, background: c.tickerBg,
                        boxShadow: `2px 0 4px ${isDark ? 'rgba(0,0,0,0.4)' : 'rgba(0,0,0,0.08)'}`,
                      }}>
                        {(() => {
                          // Most urgent status first: red near strike, amber
                          // expiring, purple ex-date, blue earnings, green safe.
                          const tags = statusFor(row)
                          return <span title={tags.length ? statusTitle(tags) : 'Nothing needs attention'}
                            style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', marginRight: 5,
                              verticalAlign: 'middle', background: tags[0]?.color || 'transparent',
                              border: tags[0] ? 'none' : `1px solid ${border}` }} />
                        })()}
                        {row.hasOptions && (
                          <button onClick={e => { e.stopPropagation(); toggleRowDetail(row.ticker, e.currentTarget,
                              { pos: c.pos, avgCost: c.avgCost, price: c.price, stockPnl: c.stockPnl, netPlusOpen: c.netPlusOpen }) }}
                            data-contracts-toggle=""
                            title={`Show the individual option contracts behind ${row.ticker}`}
                            style={{ marginRight: 4, padding: '0 4px', fontSize: 11, lineHeight: 1.3,
                              border: `1px solid ${border}`, borderRadius: 3, cursor: 'pointer',
                              background: openRow === row.ticker ? '#3b82f6' : 'transparent',
                              color: openRow === row.ticker ? '#fff' : textMid }}>
                            {openRow === row.ticker ? '−' : '+'}
                          </button>
                        )}
                        {/* The ticker opens its chart. Going to look at the
                            chart is the usual next step from a row worth a
                            second glance, and it meant reading the symbol,
                            changing tab and typing it back in. On the ticker
                            itself rather than as another control: this column
                            already carries an expander, a STK badge and a hide
                            button, and the table is hard enough to scroll. */}
                        {onPickTicker ? (
                          <button onClick={e => { e.stopPropagation(); onPickTicker(row.ticker) }}
                            title={`${row.ticker} price chart — the same one the 📊 Chart button opens, with your trades marked. Not the option-vs-stock chart on Short Calls, which is per contract.`}
                            style={{ background: 'none', border: 'none', padding: 0, font: 'inherit',
                              fontWeight: 'inherit', color: '#3b82f6', cursor: 'pointer' }}>
                            {row.ticker} <span style={{ fontSize: 10 }}>📊</span>
                          </button>
                        ) : row.ticker}
                        {!row.hasOptions && (
                          <span title="Stock only — no option activity in this period."
                            style={{ marginLeft: 5, fontSize: 9, fontWeight: 700, letterSpacing: '0.04em',
                              padding: '1px 4px', borderRadius: 3, verticalAlign: 'middle',
                              color: textMid, border: `1px solid ${border}` }}>STK</span>
                        )}
                      </td>
                    ) : (
                      <td key={col.key} style={{ padding: padCell, textAlign: col.align || 'right', ...cellBorder(col) }}>
                        {col.cell ? col.cell(row, c) : null}
                      </td>
                    ))}
                  </tr>

                  </React.Fragment>
                )
                }
                if (!groupView) return sorted.map(renderRow)
                // One section per name, alphabetical, then the ungrouped. Rows
                // keep the table's sort inside each section.
                const UNGROUPED = '\u0000'
                const by = new Map()
                for (const r of sorted) {
                  const g = groups[r.ticker] || UNGROUPED
                  if (!by.has(g)) by.set(g, [])
                  by.get(g).push(r)
                }
                const names = [...by.keys()].sort((a, b) => a === UNGROUPED ? 1 : b === UNGROUPED ? -1 : a.localeCompare(b))
                return names.map(g => {
                  const list = by.get(g)
                  const label = g === UNGROUPED ? 'Ungrouped' : g
                  const closed = collapsedGroups.includes(label)
                  const t = totalsFor(list)
                  const npo = t.net + t.openUnrealizedPnL
                  return (
                    <React.Fragment key={'g:' + label}>
                      <tr onClick={() => toggleCollapsed(label)} style={{ cursor: 'pointer', background: isDark ? '#1b2238' : '#eef1fb', borderTop: `2px solid ${border}` }}>
                        <td colSpan={orderedColumns.length} style={{ padding: '7px 10px', fontSize: 12.5, fontWeight: 800, color: text, position: 'sticky', left: 0 }}>
                          <span style={{ display: 'inline-block', width: 14, color: textMid }}>{closed ? '▸' : '▾'}</span>
                          {label}
                          <span style={{ fontWeight: 500, color: textMid, marginLeft: 8 }}>{list.length} ticker{list.length > 1 ? 's' : ''}</span>
                          <span style={{ marginLeft: 12, color: pnlColor(npo, isDark) }}>Net + Open {fmt(npo)}</span>
                        </td>
                      </tr>
                      {!closed && list.map((r, i) => renderRow(r, i))}
                      {!closed && (
                        <tr style={{ background: isDark ? '#171d30' : '#f5f7fd', borderBottom: `1px solid ${border}` }}>
                          {orderedColumns.map(col => col.pinned ? (
                            <td key={col.key} style={{ padding: padPin, fontSize: 11, fontWeight: 700, color: textMid, textTransform: 'uppercase', letterSpacing: '0.04em', whiteSpace: 'nowrap',
                              position: 'sticky', left: 0, zIndex: 1, background: isDark ? '#171d30' : '#f5f7fd' }}>
                              {label} subtotal
                            </td>
                          ) : (
                            <td key={col.key} style={{ padding: padCell, textAlign: col.align || 'right', fontSize: 12, ...cellBorder(col) }}>
                              {col.foot && col.key !== 'group' ? col.foot(t) : null}
                            </td>
                          ))}
                        </tr>
                      )}
                    </React.Fragment>
                  )
                })
              })()}
            </tbody>
            <tfoot>
              <tr style={{ borderTop: `2px solid ${border}`, background: headerBg }}>
                {orderedColumns.map(col => col.pinned ? (
                  <td key={col.key} style={{
                    padding: padPin, fontWeight: 700, color: text, fontSize: 11,
                    textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap',
                    // Totals stay visible while scanning, so a row can be judged
                    // against the portfolio without scrolling to the bottom.
                    position: 'sticky', left: 0, bottom: 0, zIndex: 4,
                    background: isDark ? '#151929' : '#f8fafc',
                    boxShadow: `2px 0 4px ${isDark ? 'rgba(0,0,0,0.4)' : 'rgba(0,0,0,0.08)'}`,
                  }}>
                    Total ({sorted.length})
                  </td>
                ) : (
                  <td key={col.key} style={{ padding: padCell, textAlign: col.align || 'right', position: 'sticky', bottom: 0, zIndex: 1, background: headerBg, ...cellBorder(col) }}>
                    {col.foot ? col.foot(totals) : null}
                  </td>
                ))}
              </tr>
            </tfoot>

          </table>
        </div>
      )}

      {/* Portalled to document.body so it can't be trapped under the sticky
          ticker column's stacking context. Positioned from the clicked cell's
          rect in viewport coordinates, which is why it's fixed rather than
          absolute. */}
      {/* Proxy horizontal scrollbar, pinned to the bottom of the viewport while
          the table's own one is below the fold. A real scroller rather than a
          drawn bar, so it behaves exactly like the native control — drag, click
          the track, flick on a trackpad. */}
      {proxy && createPortal(
        <div
          ref={proxyRef}
          onScroll={(e) => {
            const el = tableWrapRef.current
            if (el) el.scrollLeft = e.currentTarget.scrollLeft
          }}
          aria-hidden="true"
          style={{
            position: 'fixed',
            bottom: `calc(2px + env(safe-area-inset-bottom, 0px))`,
            left: proxy.left, width: proxy.width,
            overflowX: 'auto', overflowY: 'hidden',
            zIndex: 2500, height: 14,
            background: isDark ? 'rgba(20,24,33,0.85)' : 'rgba(255,255,255,0.85)',
            borderRadius: 7,
            boxShadow: '0 1px 6px rgba(0,0,0,0.18)',
          }}>
          <div style={{ width: proxy.scrollWidth, height: 1 }} />
        </div>,
        document.body
      )}

      {splitFor && splitAnchor && splitRow?.optionSplit && createPortal(
        (() => {
          const s = splitRow.optionSplit
          const rows = [
            ['Short calls', s.shortCalls, 'Premium kept on calls you sold, less what it cost to close them.'],
            ['Short puts', s.shortPuts, 'Premium kept on puts you sold, less what it cost to close them.'],
            ['Long calls', s.longCalls, 'Calls you bought: what they sold for, less what you paid.'],
            ['Long puts', s.longPuts, 'Puts you bought — the hedges.'],
          ]
          const sum = rows.reduce((a, [, v]) => a + (v || 0), 0)
          const open = splitRow.openUnrealizedPnL
          const WIDTH = Math.min(320, window.innerWidth - 24)
          return (
            <div style={{
              position: 'fixed', top: splitAnchor.top + 4,
              left: Math.max(8, Math.min(splitAnchor.left, window.innerWidth - WIDTH - 8)),
              width: WIDTH, zIndex: 3000, background: surface,
              border: `1px solid ${border}`, borderRadius: 10, padding: '10px 12px',
              boxShadow: '0 8px 24px rgba(0,0,0,0.2)',
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 6 }}>
                <strong style={{ fontSize: 13, color: text }}>{splitRow.ticker} — Options Total</strong>
                <button onClick={() => { setSplitFor(null); setSplitAnchor(null) }}
                  style={{ background: 'none', border: 'none', color: textMid, cursor: 'pointer', fontSize: 14, padding: 0 }}>✕</button>
              </div>
              {rows.map(([label, v, tip]) => (
                <div key={label} title={tip}
                  style={{ display: 'flex', justifyContent: 'space-between', gap: 10, padding: '3px 0', fontSize: 12.5 }}>
                  <span style={{ color: textMid }}>{label}</span>
                  <span style={{ fontWeight: 600, color: v ? pnlColor(v, isDark) : textMid }}>
                    {v ? fmt(v) : '—'}
                  </span>
                </div>
              ))}
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10,
                borderTop: `1px solid ${border}`, marginTop: 5, paddingTop: 5, fontSize: 13 }}>
                <span style={{ color: text, fontWeight: 600 }}>Realised</span>
                <span style={{ fontWeight: 700, color: pnlColor(sum, isDark) }}>{fmt(sum)}</span>
              </div>
              {open != null && (
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, paddingTop: 3, fontSize: 12 }}
                  title="Open contracts marked to market. Not part of Options Total — it is the Open column, shown here so the two can be read together.">
                  <span style={{ color: textMid }}>Still open (separate)</span>
                  <span style={{ fontWeight: 600, color: pnlColor(open, isDark) }}>{fmt(open)}</span>
                </div>
              )}
              <div style={{ fontSize: 10.5, color: textMid, marginTop: 7, lineHeight: 1.45 }}>
                The four add to Options Total. Expiries are already inside them — a sold
                option that expired worthless is premium kept, and sits under its own side.
              </div>
            </div>
          )
        })(),
        document.body
      )}

      {spreadFor && spreadAnchor && createPortal(
        <SpreadPopover
          ticker={spreadFor}
          legs={spreadLegs}
          anchor={spreadAnchor}
          onClose={() => { setSpreadFor(null); setSpreadAnchor(null) }}
          isDark={isDark} fmt={fmt} pnlColor={pnlColor}
        />,
        document.body
      )}

      {openRow && rowDetailAnchor && createPortal(
        <OpenContractsPopover
          ticker={openRow}
          detail={rowDetail}
          stock={rowDetailStock}
          anchor={rowDetailAnchor}
          onClose={() => { setOpenRow(null); setRowDetailAnchor(null) }}
          onEarnings={(t) => { setOpenRow(null); setRowDetailAnchor(null); setEarnFor(t) }}
          isDark={isDark} fmt={fmt} pnlColor={pnlColor}
        />,
        document.body
      )}

      {earnFor && createPortal(<EarningsHistory ticker={earnFor} onClose={() => setEarnFor(null)} />, document.body)}

      {dayFor && dayAnchor && dayRow && createPortal(
        <DayOptionsPopover
          row={dayRow}
          anchor={dayAnchor}
          onClose={() => { setDayFor(null); setDayAnchor(null) }}
          isDark={isDark} fmt={fmt} pnlColor={pnlColor}
        />,
        document.body
      )}

      {thetaFor && thetaAnchor && thetaPayload && createPortal(
        <ThetaLegsPopover
          payload={thetaPayload}
          horizon={projectMonths}
          anchor={thetaAnchor}
          onClose={() => { setThetaFor(null); setThetaAnchor(null) }}
          isDark={isDark} fmt={fmt} pnlColor={pnlColor}
        />,
        document.body
      )}

      {histFor && histAnchor && createPortal(
        <PriceHistoryPopover
          state={hist}
          ticker={histFor}
          anchor={histAnchor}
          nowPrice={histNow.price}
          nowValue={histNow.value}
          onClose={() => { setHistFor(null); setHistAnchor(null) }}
          isDark={isDark} fmt={fmt} pnlColor={pnlColor}
        />,
        document.body
      )}
    </div>
  )
}

/**
 * Previous visits to roughly the current price.
 *
 * Each row is compared against today, because the useful number isn't what the
 * position was worth then — it's whether it's worth more now at the same stock
 * price. That difference is the premium collected and decayed since, with the
 * share move held constant by construction.
 */
/**
 * Each spread as one row, rather than two legs to match up by eye.
 *
 * The figure in the table is a sum of legs, and a leg on its own says very
 * little: -322.11 on a short put looks alarming until the +271.89 long beside
 * it turns the pair into a -50.22 spread that behaved exactly as a $1-wide
 * vertical should. Collapsing the pair is the difference between a list and an
 * explanation.
 */
function SpreadPopover({ ticker, legs, anchor, onClose, isDark, fmt, pnlColor }) {
  const surface = isDark ? '#1e2130' : '#ffffff'
  const border = isDark ? '#2a3142' : '#e2e8f0'
  const text = isDark ? '#e2e8f0' : '#1e293b'
  const textMid = isDark ? '#94a3b8' : '#64748b'

  const boxRef = useRef(null)

  // Deliberately NOT closing on scroll, unlike the price-history popover.
  //
  // This column sits near the right edge of a table twenty-odd columns wide, so
  // reaching the popup meant scrolling sideways — and scrolling closed it. The
  // two behaviours together made it unreadable. It is fixed, titled with the
  // ticker it belongs to so it cannot be mistaken for another row's, and closes
  // on Escape, the ×, or a click anywhere outside it.
  useEffect(() => {
    const onKey = (ev) => { if (ev.key === 'Escape') onClose() }
    const onDown = (ev) => { if (!boxRef.current?.contains(ev.target)) onClose() }
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onClose)
    document.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onClose)
      document.removeEventListener('mousedown', onDown)
    }
  }, [onClose])

  // Placed under the cell where possible, but always fully on screen: clamped
  // horizontally so no sideways scroll is ever needed to see it, and flipped
  // above the cell when there is no room below.
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  // Narrow on purpose: the rows stack, so nothing needs horizontal room. A
  // five-column table needed 620 and still could not be read on a phone, where
  // there is no scrolling sideways at all — the short leg was visible and the
  // long leg that offsets it was not, which made MDT's +85.90 and +52.90 look
  // like they should total +35.60.
  const WIDTH = Math.min(340, vw - 24)
  const left = Math.max(8, Math.min(vw - WIDTH - 8, (anchor.left ?? vw - WIDTH - 8) - 100))
  const top = Math.max(8, Math.min(anchor.top + 6, vh - 300))

  const { rows, loose, total } = (() => {
    const byPair = new Map()
    const loose = []
    for (const l of legs || []) {
      if (l.pair == null) { loose.push(l); continue }
      byPair.set(l.pair, [...(byPair.get(l.pair) || []), l])
    }
    const rows = [...byPair.values()].map(g => {
      const strikes = g.map(l => l.strike).filter(v => v != null).sort((a, b) => a - b)
      return {
        closed: g.map(l => l.closed).sort()[0],
        type: g[0].type,
        width: strikes.length === 2 ? `${strikes[0]}/${strikes[1]}` : (g[0].contract || '—'),
        net: Math.round(g.reduce((s, l) => s + (l.pnl || 0), 0) * 100) / 100,
        short: g.find(l => l.side === 'short'),
        long: g.find(l => l.side === 'long'),
        shares: g.map(l => l.shares).filter(Boolean),
        // What became of the assigned stock. Inferred, so it is kept out of
        // `net` above — that figure stays the confirmed option P&L.
        disposals: g.map(l => l.shareDisposal).filter(Boolean),
      }
    }).sort((a, b) => (a.closed < b.closed ? 1 : -1))
    const total = Math.round([...rows.map(r => r.net), ...loose.map(l => l.pnl || 0)]
      .reduce((s, v) => s + v, 0) * 100) / 100
    return { rows, loose, total }
  })()

  // 9/18 rather than 2026-09-18. The year is noise in a list that is all one
  // period, and spelling it out took a quarter of the width.
  const shortDate = (d) => {
    const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
    return m ? `${Number(m[2])}/${Number(m[3])}` : String(d || '')
  }

  return (
    <div
      ref={boxRef}
      onClick={e => e.stopPropagation()}
      style={{
        position: 'fixed', top, left, width: WIDTH,
        zIndex: 9999, background: surface, border: `1px solid ${border}`, borderRadius: 8,
        padding: '10px 12px', maxHeight: Math.min(440, vh - top - 16),
        overflowY: 'auto', overflowX: 'hidden',
        textAlign: 'left', boxShadow: '0 6px 20px rgba(0,0,0,0.18)', fontWeight: 400,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 6 }}>
        <span style={{ fontSize: 12, fontWeight: 700, color: text }}>
          {ticker} · {rows.length} spread{rows.length === 1 ? '' : 's'}
        </span>
        <button onClick={onClose} style={{ border: 'none', background: 'transparent', color: textMid, cursor: 'pointer', fontSize: 14, lineHeight: 1 }}>×</button>
      </div>

      {rows.length === 0 && loose.length === 0 && (
        <div style={{ fontSize: 12, color: textMid }}>No spread legs recorded for this period.</div>
      )}

      {/* Stacked rows rather than a table, like the price-history popup beside
          it. Five columns never fitted a phone, and a table you have to scroll
          sideways hides the very leg that reconciles the one you can see. */}
      {rows.map((r, i) => (
        <div key={i} style={{ padding: '5px 0', borderTop: `1px solid ${border}` }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'baseline' }}>
            <span style={{ fontSize: 12.5, color: text, whiteSpace: 'nowrap' }}>
              <span style={{ color: textMid }}>{shortDate(r.closed)}</span>
              {' · '}
              {r.type === 'call' ? 'Call' : r.type === 'put' ? 'Put' : ''} {r.width}
            </span>
            <span style={{ fontSize: 13, fontWeight: 700, whiteSpace: 'nowrap',
                           fontVariantNumeric: 'tabular-nums', color: pnlColor(r.net, isDark) }}>
              {fmt(r.net)}
            </span>
          </div>
          <div style={{ fontSize: 11, color: textMid, marginTop: 1, fontVariantNumeric: 'tabular-nums' }}>
            short{' '}
            <span style={{ color: r.short ? pnlColor(r.short.pnl, isDark) : textMid }}>
              {r.short ? fmt(r.short.pnl) : '—'}
            </span>
            {'  ·  '}
            long{' '}
            <span style={{ color: r.long ? pnlColor(r.long.pnl, isDark) : textMid }}>
              {r.long ? fmt(r.long.pnl) : '—'}
            </span>
          </div>
          {r.shares.map((s, j) => (
            <div key={j} style={{ fontSize: 11, color: '#f59e0b', marginTop: 1 }}>
              {s.bought ? 'bought' : 'sold'} {s.shares} shares @ {fmt(s.price)} ({s.via})
            </div>
          ))}
          {/* What happened to those shares next. Shown apart from the spread's
              own P&L and labelled, because it is a match on size and date, not
              something the export confirms. Without it an assignment reads as a
              loss with the recovery filed somewhere else entirely. */}
          {r.disposals.map((d, j) => (
            <div key={`d${j}`} style={{ fontSize: 11, color: textMid, marginTop: 1 }}
              title={`Matched to the first opposing trade of at least the same size, ${d.dayGap} day(s) later.`
                + (d.partial ? ' That sale was larger, so only this many shares are attributed.' : '')
                + ' Inferred from size and date — the export does not link a sale to an assignment,'
                + ' so this sits beside the spread rather than inside it. Net is unaffected.'}>
              → then {d.shares} shares @ {fmt(d.price)} {d.dayGap === 0 ? 'same day' : `${d.dayGap}d later`}
              {': '}
              <span style={{ color: pnlColor(d.pnl, isDark), fontWeight: 600 }}>{fmt(d.pnl)}</span>
              <span style={{ color: textMid }}> (inferred)</span>
            </div>
          ))}
        </div>
      ))}

      {rows.length > 0 && (
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'baseline',
                      borderTop: `2px solid ${border}`, paddingTop: 5, marginTop: 3 }}>
          <span style={{ fontSize: 12, color: textMid, fontWeight: 600 }}>Total</span>
          <span style={{ fontSize: 13.5, fontWeight: 800, fontVariantNumeric: 'tabular-nums',
                         color: pnlColor(total, isDark) }}>{fmt(total)}</span>
        </div>
      )}

      {loose.length > 0 && (
        <div style={{ fontSize: 11, color: textMid, marginTop: 8, lineHeight: 1.45 }}>
          {loose.length} leg{loose.length === 1 ? '' : 's'} counted without a partner — from an older
          upload, before spreads were paired at close.
        </div>
      )}

      <div style={{ fontSize: 10.5, color: textMid, marginTop: 8, lineHeight: 1.45, borderTop: `1px solid ${border}`, paddingTop: 6 }}>
        A spread is counted only when both legs close together, so what you see here are whole trades
        rather than halves. Shares in amber were created by an assignment; what happened to them
        afterwards is an ordinary trade the export does not mark, so it sits in Stock P&amp;L instead.
      </div>
    </div>
  )
}

function PriceHistoryPopover({ state, ticker, anchor, nowPrice, nowValue, onClose, isDark, fmt, pnlColor }) {
  const surface = isDark ? '#1e2130' : '#ffffff'
  const border = isDark ? '#2a3142' : '#e2e8f0'
  const text = isDark ? '#e2e8f0' : '#1e293b'
  const textMid = isDark ? '#94a3b8' : '#64748b'

  // Which visit's breakdown is open. One at a time: the popover is small, and
  // the question is "what made up THIS change", not all of them at once.
  const [expanded, setExpanded] = useState(null)

  // A fixed popover doesn't move with the row it belongs to, so on scroll it
  // would sit over an unrelated one. Closing is honest; tracking the row would
  // be nicer but needs the anchor recomputed every frame.
  useEffect(() => {
    const close = () => onClose()
    const onKey = (ev) => { if (ev.key === 'Escape') onClose() }
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  return (
    <div
      onClick={e => e.stopPropagation()}
      style={{
        // Fixed, in viewport coordinates, because this is portalled to body and
        // has no positioned ancestor. Clamped so a row near the right edge or
        // the bottom of the window doesn't push it off screen.
        position: 'fixed',
        top: Math.min(anchor.top + 6, window.innerHeight - 240),
        right: Math.max(8, anchor.right),
        zIndex: 9999,
        background: surface, border: `1px solid ${border}`, borderRadius: 8,
        padding: '10px 12px', minWidth: 290, textAlign: 'left',
        boxShadow: '0 6px 20px rgba(0,0,0,0.18)', fontWeight: 400,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 6 }}>
        <span style={{ fontSize: 12, fontWeight: 700, color: text }}>
          {ticker} near {fmt(nowPrice)} · Net + Open
        </span>
        <button onClick={onClose} style={{ border: 'none', background: 'transparent', color: textMid, cursor: 'pointer', fontSize: 14, lineHeight: 1 }}>×</button>
      </div>

      {state.loading && <div style={{ fontSize: 12, color: textMid }}>Looking…</div>}
      {state.error && <div style={{ fontSize: 12, color: '#ef4444' }}>{state.error}</div>}

      {!state.loading && !state.error && state.visits.length === 0 && (
        <div style={{ fontSize: 12, color: textMid, lineHeight: 1.5 }}>
          {ticker} hasn't traded near {fmt(nowPrice)} in the last two years, other than
          the past few days.
        </div>
      )}

      {state.visits.map(v => {
        // nowValue used to be a bare number and is now the four terms. Tolerate
        // both, so a stale value in state can never crash the popover.
        const nowTotal = (nowValue && typeof nowValue === 'object') ? nowValue.total : nowValue
        const delta = (nowTotal != null && v.netPlusOpen != null) ? nowTotal - v.netPlusOpen : null
        const isOpen = expanded === v.date
        // Only whether a breakdown is available — the amounts are worked out
        // once, below, rather than kept in two places that can drift apart.
        const parts = !!(nowValue && typeof nowValue === 'object' && v.parts)
        return (
          <div key={v.date} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, padding: '4px 0', fontSize: 12.5, borderTop: `1px solid ${border}` }}>
            <span style={{ color: textMid, whiteSpace: 'nowrap' }}
              title={v.netPlusOpen != null
                ? `Net ${fmt(v.net)} + open options ${v.openPnl != null ? fmt(v.openPnl) : '—'}`
                  + (v.shares != null ? ` · ${v.shares} shares` : '')
                : 'No as-of figure for this date'}>
              {v.date} · {fmt(v.price)}
            </span>
            <span style={{ display: 'flex', gap: 8, whiteSpace: 'nowrap', alignItems: 'baseline' }}>
              <span style={{ color: pnlColor(v.netPlusOpen, isDark), fontWeight: 600 }}>
                {v.netPlusOpen != null ? fmt(v.netPlusOpen) : '—'}
              </span>
              {delta != null && (
                <span
                  onClick={() => parts && setExpanded(isOpen ? null : v.date)}
                  title={parts ? 'Click to see what made up this change' : undefined}
                  style={{ color: pnlColor(delta, isDark), fontWeight: 700,
                           cursor: parts ? 'pointer' : 'default',
                           borderBottom: parts ? `1px dotted ${border}` : 'none' }}>
                  {delta >= 0 ? '+' : ''}{fmt(delta)}{parts ? (isOpen ? ' ▾' : ' ▸') : ''}
                </span>
              )}
            </span>
          </div>
        )
      }).flatMap((node, i) => {
        // The breakdown is rendered as a sibling of its row rather than inside
        // it, so the row stays a two-column flex line.
        const v = state.visits[i]
        const nowObj = (nowValue && typeof nowValue === 'object') ? nowValue : null
        if (expanded !== v.date || !nowObj || !v.parts) return [node]
        const rows = [
          ['Options realized', nowObj.optionsRealized - v.parts.optionsRealized, false],
          ['Stock realized', nowObj.stockRealized - v.parts.stockRealized, false],
          ['Open options', nowObj.openOptions - v.parts.openOptions, true],
          ['Stock unrealized', nowObj.stockUnrealized - v.parts.stockUnrealized, false],
        ]
        const shareNote = (v.shares != null && nowObj.shares != null
          && Math.round(v.shares) !== Math.round(nowObj.shares))
          ? `${Math.round(v.shares)} shares then, ${Math.round(nowObj.shares)} now`
          : null
        return [node, (
          <div key={`${v.date}-parts`} style={{ padding: '2px 0 6px 10px', fontSize: 11.5 }}>
            {rows.map(([label, amount, estimated]) => (
              <div key={label} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, padding: '1px 0' }}>
                <span style={{ color: textMid }}>
                  {label}{estimated ? <span style={{ opacity: 0.7 }}> ~est</span> : ''}
                </span>
                <span style={{ color: pnlColor(amount, isDark), fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                  {amount >= 0 ? '+' : ''}{fmt(amount)}
                </span>
              </div>
            ))}
            <div style={{ color: textMid, opacity: 0.8, marginTop: 3, lineHeight: 1.4 }}>
              {shareNote
                ? `Stock moves because the position changed — ${shareNote}.`
                : 'At the same price the stock term is near zero, so the change is premium and closed trades.'}
            </div>
          </div>
        )]
      })}

      {state.visits.length > 0 && (
        <div style={{ fontSize: 10.5, color: textMid, marginTop: 6, lineHeight: 1.45, borderTop: `1px solid ${border}`, paddingTop: 6 }}>
          Each figure comes from the same <strong>as-of</strong> view you can open for that
          date, so the two always agree. Its open-option leg is a Black-Scholes estimate at
          that day's underlying — there are no historical option quotes to price it exactly.
          {state.band > 2 && ` Widened to ±${state.band}% to find these.`}
        </div>
      )}
    </div>
  )
}

/**
 * The open contracts behind one ticker's row, as a popup on its + button.
 *
 * This used to open as a full-width row under the position, which spread a
 * few short cells across a table several screens wide. A compact box reads as
 * one ledger: the shares, then each leg with what it was opened at, where it
 * marks now and the open P&L.
 *
 * Shows where each mark came from, because that's the difference between a
 * measured number and an estimated one — and on a thinly traded contract it's
 * the difference between agreeing with the broker and not.
 */
/**
 * Small share adds as their own trades: buy 10 on a drop, sell them a day or
 * two later, see what that trade made. Newest add sells first (see
 * utils/addonLots.js). A side view only -- Net + Open and taxes are untouched.
 */
function AddonTrades({ ticker, price, border, text, textMid, isDark, fmt, pnlColor }) {
  const [data, setData] = useState(null)
  useEffect(() => {
    let live = true
    fetch(`/api/stock-addons?ticker=${encodeURIComponent(ticker)}`, { credentials: 'include' })
      .then(r => r.json()).then(j => { if (live && j?.success) setData(j) }).catch(() => {})
    return () => { live = false }
  }, [ticker])
  if (!data || (!data.open.length && !data.closed.length)) return null
  const signed = (v) => (v != null ? `${v >= 0 ? '+' : '−'}${fmt(Math.abs(v))}` : '—')
  const md = (d) => { const m = String(d).match(/^d{4}-(d{2})-(d{2})$/); return m ? `${Number(m[1])}/${Number(m[2])}` : d }
  const year = String(new Date().getFullYear())
  const closed = [...data.closed].reverse()
  const yearTotal = data.closed.filter(c => String(c.sellDate).startsWith(year)).reduce((s, c) => s + c.pnl, 0)
  const openRows = data.open.map(l => ({ ...l, gain: price > 0 ? (price - l.price) * l.qty : null }))
  const openTotal = openRows.reduce((s, l) => s + (l.gain || 0), 0)
  const row = { display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12, padding: '3px 0', color: text }
  const head = { display: 'flex', justifyContent: 'space-between', fontSize: 10.5, fontWeight: 700, color: textMid,
    textTransform: 'uppercase', letterSpacing: '0.04em', padding: '8px 0 2px' }
  return (
    <div style={{ marginTop: 10, borderTop: `1px solid ${border}`, paddingTop: 4, width: 0, minWidth: '100%' }}
      title="Shares bought while you already held some, tracked as their own trades. The newest add sells first. Does not change Net + Open or taxes.">
      {openRows.length > 0 && (<>
        <div style={head}><span>Add-ons held</span><span style={{ color: pnlColor(openTotal, isDark) }}>{signed(openTotal)}</span></div>
        {openRows.map((l, i) => (
          <div key={'o' + i} style={row}>
            <span>{md(l.date)} · {l.qty} @ {fmt(l.price)}</span>
            <span style={{ fontWeight: 700, color: pnlColor(l.gain, isDark) }}>{signed(l.gain)}</span>
          </div>
        ))}
      </>)}
      {closed.length > 0 && (<>
        <div style={head}><span>Add-on trades closed</span><span style={{ color: pnlColor(yearTotal, isDark) }}>{year} {signed(yearTotal)}</span></div>
        {closed.slice(0, 8).map((c, i) => (
          <div key={'c' + i} style={row}>
            <span>{c.qty} · {md(c.buyDate)} {fmt(c.buyPrice)} → {md(c.sellDate)} {fmt(c.sellPrice)}</span>
            <span style={{ fontWeight: 700, color: pnlColor(c.pnl, isDark) }}>{signed(c.pnl)}</span>
          </div>
        ))}
        {closed.length > 8 && <div style={{ fontSize: 11, color: textMid }}>…and {closed.length - 8} earlier</div>}
      </>)}
    </div>
  )
}

function OpenContractsPopover({ ticker, detail, stock, anchor, onClose, onEarnings, isDark, fmt, pnlColor }) {
  const surface = isDark ? '#1e2130' : '#ffffff'
  const border = isDark ? '#2a3142' : '#e2e8f0'
  const text = isDark ? '#e2e8f0' : '#1e293b'
  const textMid = isDark ? '#94a3b8' : '#64748b'
  const boxRef = useRef(null)

  useEffect(() => {
    const onKey = (ev) => { if (ev.key === 'Escape') onClose() }
    // The + button toggles the popup itself; closing here too would let its
    // click reopen what the mousedown just closed.
    const onDown = (ev) => {
      if (boxRef.current?.contains(ev.target) || ev.target.closest?.('[data-contracts-toggle]')) return
      onClose()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onClose)
    document.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onClose)
      document.removeEventListener('mousedown', onDown)
    }
  }, [onClose])

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  // Sized to its table rather than a fixed width: a fixed box clipped the
  // Mark and Open P&L columns off the right whenever a leg's label ran long.
  // Measured after render and pulled left if it would run off screen.
  // On a phone a five-column table can't fit, so it becomes a full-width
  // sheet of stacked rows instead of a box that scrolls sideways.
  const narrow = vw < 600
  const [left, setLeft] = useState(Math.max(8, anchor.left))
  const top = narrow ? Math.max(8, Math.min(anchor.top + 6, vh * 0.35)) : Math.max(8, Math.min(anchor.top + 6, vh - 320))
  React.useLayoutEffect(() => {
    if (narrow) return
    const w = boxRef.current?.offsetWidth || 0
    setLeft(Math.max(8, Math.min(vw - w - 8, anchor.left)))
  }, [detail, anchor.left, vw, narrow])

  const label = {
    ibkr: ['live bid/ask', '#22c55e'],
    savedClose: ['closing bid/ask', '#22c55e'],
    quote: ['market', '#22c55e'],
    today: ['traded today', '#22c55e'],
    agedClose: ['aged', '#f59e0b'],
    model: ['modelled', '#f59e0b'],
    staleClose: ['stale print', '#ef4444'],
  }
  // "RDDT 11/20/2026 Put $116.00" → "$116 P · 11/20/26"; anything that
  // doesn't parse shows as the raw symbol.
  const legName = (r) => {
    const m = String(r.symbol || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+(Call|Put)\s+\$?([\d.]+)/i)
    if (!m) return r.symbol
    return `$${Number(m[5])} ${m[4][0].toUpperCase()} · ${m[1]}/${m[2]}/${m[3].slice(-2)}`
  }
  const money = (v) => (v != null ? fmt(v) : '—')
  const signed = (v) => (v != null ? `${v >= 0 ? '+' : ''}${fmt(v)}` : '—')

  const d = detail.data
  const live = (d?.rows || []).filter(r => !r.skipped)
  const hasShares = stock?.pos > 0
  // Spreads on one line each, then the loose puts and calls. A spread's Entry
  // and Mark are net per share: bought leg less sold leg, so a credit spread
  // reads negative (taken in at entry, owed to close now).
  const grouped = groupLegs(live)
  const lineOf = (x) => {
    if (x.kind === 'spread') {
      const bases = [...new Set(x.legs.map(l => l.basis))]
      const [txt, colour] = bases.length === 1 ? (label[bases[0]] || ['no mark', textMid]) : ['mixed prices', '#f59e0b']
      return { name: x.name, qty: `${x.contracts}×`, qtyColour: '#3b82f6',
        sub: `${x.debit ? 'debit' : 'credit'} · $${x.width} wide · ${txt}`, subColour: colour,
        entry: x.entry, mark: x.mark, pnl: x.openPnl, net: true,
        title: x.legs.map(l => `${l.side === 'long' ? 'Bought' : 'Sold'} ${l.contracts} ${l.symbol}: mark ${l.mark ?? '—'}, open ${l.openPnl != null ? Math.round(l.openPnl) : '—'}`).join('\n') }
    }
    const [txt, colour] = label[x.basis] || ['no mark', textMid]
    return { name: legName(x), qty: `${x.side === 'long' ? '+' : '−'}${x.contracts}`,
      qtyColour: x.side === 'long' ? '#22c55e' : '#f59e0b',
      sub: txt + (x.volume != null ? ` · vol ${x.volume}` : ''), subColour: colour,
      entry: x.side === 'long' ? x.costPerShare : x.premiumPerShare, mark: x.mark, pnl: x.openPnl, title: x.symbol }
  }
  const sections = [['Spreads', grouped.spreads], ['Puts', grouped.puts], ['Calls', grouped.calls], ['Other', grouped.other]]
    .filter(([, xs]) => xs.length)
    .map(([name, xs]) => [name, xs.map(lineOf), xs.reduce((a, x) => a + (x.openPnl || 0), 0)])
  const netMoney = (v) => (v != null ? `${v < 0 ? '−' : ''}${fmt(Math.abs(v))}` : '—')
  const th = { padding: '4px 10px 4px 0', fontSize: 10.5, fontWeight: 600, color: textMid,
    textTransform: 'uppercase', letterSpacing: '0.04em', textAlign: 'right', whiteSpace: 'nowrap',
    borderBottom: `1px solid ${border}` }
  const td = { padding: '5px 10px 5px 0', textAlign: 'right', whiteSpace: 'nowrap', color: text }
  const last = { paddingRight: 0 }

  return (
    <div
      ref={boxRef}
      onClick={e => e.stopPropagation()}
      style={{
        position: 'fixed', top, zIndex: 9999,
        ...(narrow ? { left: 8, right: 8 } : { left, width: 'max-content', minWidth: 340, maxWidth: vw - 16 }),
        background: surface, border: `1px solid ${border}`, borderRadius: 8,
        padding: '10px 12px', maxHeight: narrow ? vh - top - 16 : Math.min(480, vh - top - 16),
        overflowY: 'auto', overflowX: 'auto',
        boxShadow: '0 8px 24px rgba(0,0,0,0.25)',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 8 }}>
        <strong style={{ fontSize: 13, color: text }}>
          {ticker}
          {stock?.price > 0 && <span style={{ fontWeight: 400, color: textMid }}> @ {fmt(stock.price)}</span>}
        </strong>
        <span style={{ flex: 1 }} />
        {onEarnings && (
          <button onClick={() => onEarnings(ticker)} title={`Past ${ticker} earnings reports and how the stock reacted`}
            style={{ background: 'none', border: `1px solid ${border}`, borderRadius: 4, color: '#3b82f6',
              cursor: 'pointer', fontSize: 11, padding: '1px 7px', marginRight: 10 }}>Earnings</button>
        )}
        <button onClick={onClose}
          style={{ background: 'none', border: 'none', color: textMid, cursor: 'pointer', fontSize: 14, padding: 0 }}>✕</button>
      </div>

      {detail.loading && <div style={{ fontSize: 12, color: textMid }}>Pricing contracts…</div>}
      {detail.error && <div style={{ fontSize: 12, color: '#ef4444' }}>{detail.error}</div>}

      {d && narrow && (() => {
        const item = (key, name, qty, qtyColour, sub, pnl, bold) => (
          <div key={key} style={{ padding: '7px 0', borderBottom: `1px solid ${border}` }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: text }}>
              <span style={{ fontWeight: 600 }}>{name}</span>
              {qty != null && <span style={{ fontWeight: 600, color: qtyColour }}>{qty}</span>}
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontSize: 12, marginTop: 2 }}>
              <span style={{ color: textMid }}>{sub}</span>
              <span style={{ fontWeight: bold ? 800 : 700, color: pnlColor(pnl, isDark) }}>{signed(pnl)}</span>
            </div>
          </div>
        )
        return (
          <div>
            {hasShares && item('sh', 'Shares', stock.pos.toLocaleString(), '#3b82f6',
              `Avg ${money(stock.avgCost)} · Now ${money(stock.price)}`, stock.stockPnl)}
            {sections.map(([name, lines, sum]) => (
              <React.Fragment key={name}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, fontWeight: 700, color: textMid,
                  textTransform: 'uppercase', letterSpacing: '0.04em', padding: '8px 0 2px' }}>
                  <span>{name}</span><span style={{ color: pnlColor(sum, isDark) }}>{signed(sum)}</span>
                </div>
                {lines.map((x, i) => item(`${name}${i}`, x.name, x.qty, x.qtyColour,
                  <>Entry {x.net ? netMoney(x.entry) : money(x.entry)} · Mark {x.net ? netMoney(x.mark) : money(x.mark)} <span style={{ color: x.subColour, fontSize: 10.5 }}>{x.sub}</span></>,
                  x.pnl))}
              </React.Fragment>
            ))}
            {live.length === 0 && <div style={{ fontSize: 12, color: textMid, padding: '6px 0' }}>No open option contracts.</div>}
            {item('opt', 'Options open', null, null, '', d.totalOpenPnl)}
            {Number.isFinite(stock?.netPlusOpen) && item('net', 'Net + Open (row)', null, null, '', stock.netPlusOpen, true)}
          </div>
        )
      })()}

      {d && !narrow && (
        <table style={{ borderCollapse: 'collapse', fontSize: 12.5, width: '100%' }}>
          <thead>
            <tr>
              <th style={{ ...th, textAlign: 'left' }}>Position</th>
              <th style={th}>Qty</th>
              <th style={th}>Entry</th>
              <th style={th}>Mark</th>
              <th style={{ ...th, ...last }}>Open P&amp;L</th>
            </tr>
          </thead>
          <tbody>
            {hasShares && (
              <tr>
                <td style={{ ...td, textAlign: 'left', fontWeight: 600 }}>Shares</td>
                <td style={{ ...td, color: '#3b82f6', fontWeight: 600 }}>{stock.pos.toLocaleString()}</td>
                <td style={td}>{money(stock.avgCost)}</td>
                <td style={td}>{money(stock.price)}</td>
                <td style={{ ...td, ...last, fontWeight: 700, color: pnlColor(stock.stockPnl, isDark) }}
                  title="Stock P&L: unrealized on the shares held plus any realized stock P&L">
                  {signed(stock.stockPnl)}
                </td>
              </tr>
            )}
            {sections.map(([name, lines, sum]) => (
              <React.Fragment key={name}>
                <tr>
                  <td colSpan={4} style={{ ...td, textAlign: 'left', paddingTop: 9, fontSize: 10.5, fontWeight: 700, color: textMid,
                    textTransform: 'uppercase', letterSpacing: '0.04em' }}>{name}</td>
                  <td style={{ ...td, ...last, paddingTop: 9, fontSize: 11, fontWeight: 600, color: pnlColor(sum, isDark) }}>{signed(sum)}</td>
                </tr>
                {lines.map((x, i) => (
                  <tr key={i} title={x.title}>
                    <td style={{ ...td, textAlign: 'left', paddingLeft: 8 }}>
                      {x.name}
                      <div style={{ fontSize: 10, color: x.subColour }}>{x.sub}</div>
                    </td>
                    <td style={{ ...td, fontWeight: 600, color: x.qtyColour }}>{x.qty}</td>
                    <td style={td}>{x.net ? netMoney(x.entry) : money(x.entry)}</td>
                    <td style={td}>{x.net ? netMoney(x.mark) : money(x.mark)}</td>
                    <td style={{ ...td, ...last, fontWeight: 700, color: pnlColor(x.pnl, isDark) }}>{signed(x.pnl)}</td>
                  </tr>
                ))}
              </React.Fragment>
            ))}
            {live.length === 0 && (
              <tr><td colSpan={5} style={{ ...td, textAlign: 'left', color: textMid }}>No open option contracts.</td></tr>
            )}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={4} style={{ ...td, textAlign: 'left', color: textMid, borderTop: `1px solid ${border}` }}>Options open</td>
              <td style={{ ...td, ...last, fontWeight: 700, borderTop: `1px solid ${border}`, color: pnlColor(d.totalOpenPnl, isDark) }}>
                {signed(d.totalOpenPnl)}
              </td>
            </tr>
            {Number.isFinite(stock?.netPlusOpen) && (
              <tr>
                <td colSpan={4} style={{ ...td, textAlign: 'left', color: textMid }}
                  title="The row's Net + Open: realized options + stock P&L + open options">Net + Open (row)</td>
                <td style={{ ...td, ...last, fontWeight: 800, color: pnlColor(stock.netPlusOpen, isDark) }}>
                  {signed(stock.netPlusOpen)}
                </td>
              </tr>
            )}
          </tfoot>
        </table>
      )}

      <AddonTrades ticker={ticker} price={stock?.price} border={border} text={text} textMid={textMid}
        isDark={isDark} fmt={fmt} pnlColor={pnlColor} />

      {live.some(r => r.basis === 'staleClose') && (
        // width 0 / minWidth 100%: wraps to the table's width instead of
        // widening the box to one long line.
        <div style={{ fontSize: 11, color: textMid, marginTop: 8, lineHeight: 1.5, width: 0, minWidth: '100%' }}>
          A <strong>stale print</strong> is the last trade in a contract that hasn't traded recently — on a
          thin contract it can sit a long way from where it would trade now, which is the usual reason a
          figure disagrees with your broker.
        </div>
      )}
    </div>
  )
}

/**
 * The move on each option leg behind one ticker's Day Options figure.
 *
 * The total is a sum over legs priced from different pairs of prices, and a leg
 * on its own can read very differently from the position: a short call at -480
 * on the day looks like a bad morning until the long call at +390 beside it
 * makes the vertical -90. Same reason the spreads popover exists.
 *
 * Both marks are shown, not just the move, because the move is the only part
 * that can be wrong in an interesting way — a prior mark from the wrong session
 * invents a day that never happened, and the pair is the only place that shows.
 */
function DayOptionsPopover({ row, anchor, onClose, isDark, fmt, pnlColor }) {
  const surface = isDark ? '#1e2130' : '#ffffff'
  const border = isDark ? '#2a3142' : '#e2e8f0'
  const text = isDark ? '#e2e8f0' : '#1e293b'
  const textMid = isDark ? '#94a3b8' : '#64748b'
  const boxRef = useRef(null)

  useEffect(() => {
    const onKey = (ev) => { if (ev.key === 'Escape') onClose() }
    const onDown = (ev) => { if (!boxRef.current?.contains(ev.target)) onClose() }
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onClose)
    document.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onClose)
      document.removeEventListener('mousedown', onDown)
    }
  }, [onClose])

  // Same placement rules as the spreads popover: this column also sits near the
  // right edge of a very wide table, so it is clamped fully on screen rather
  // than left needing a sideways scroll that would close it.
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const WIDTH = Math.min(360, vw - 24)
  const left = Math.max(8, Math.min(vw - WIDTH - 8, (anchor.left ?? vw - WIDTH - 8) - 120))
  const top = Math.max(8, Math.min(anchor.top + 6, vh - 300))

  const legs = row.dayOptionLegs || []
  const moved = legs.filter(l => l.dollars != null)
  const stuck = legs.filter(l => l.dollars == null)
  const sum = Math.round(moved.reduce((s, l) => s + l.dollars, 0) * 100) / 100
  // The column's own figure, to check against. If the parts don't add to the
  // whole, that is worth seeing rather than smoothing over.
  const shown = row.dayOptionPnl
  const reconciles = shown == null || Math.abs(sum - shown) < 0.02

  const shortDate = (d) => {
    const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
    return m ? `${Number(m[2])}/${Number(m[3])}` : String(d || '')
  }
  const legLabel = (l) =>
    `${l.side === 'short' ? '−' : '+'}${l.contracts} ${l.strike != null ? `$${l.strike}` : '?'}` +
    `${l.type === 'put' ? 'P' : l.type === 'call' ? 'C' : ''}`

  return (
    <div
      ref={boxRef}
      onClick={e => e.stopPropagation()}
      style={{
        position: 'fixed', top, left, width: WIDTH, zIndex: 9999,
        background: surface, border: `1px solid ${border}`, borderRadius: 8,
        padding: '10px 12px', maxHeight: Math.min(440, vh - top - 16),
        overflowY: 'auto', overflowX: 'hidden',
        boxShadow: '0 8px 24px rgba(0,0,0,0.25)',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 6 }}>
        <strong style={{ fontSize: 13, color: text }}>{row.ticker} — Day Options</strong>
        <button onClick={onClose}
          style={{ background: 'none', border: 'none', color: textMid, cursor: 'pointer', fontSize: 14, padding: 0 }}>✕</button>
      </div>

      {moved.length === 0 && (
        <div style={{ fontSize: 12, color: textMid, padding: '4px 0' }}>
          No leg could be moved today, so there is no figure to break down.
        </div>
      )}

      {moved.map((l, i) => (
        <div key={i} style={{ padding: '5px 0', borderTop: i ? `1px solid ${border}` : 'none' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'baseline' }}>
            <span style={{ fontSize: 12.5, fontWeight: 600, color: text }}>
              {legLabel(l)}
              <span style={{ fontWeight: 400, color: textMid, fontSize: 11 }}> exp {shortDate(l.expiry)}</span>
            </span>
            <span style={{ fontWeight: 700, fontSize: 13, color: pnlColor(l.dollars, isDark) }}>
              {l.dollars >= 0 ? '+' : ''}{fmt(l.dollars)}
              {l.basis === 'model' && (
                <span title="Repriced at yesterday's underlying — an estimate of the move, not the move"
                  style={{ fontSize: 10, color: '#f59e0b' }}> ~</span>
              )}
            </span>
          </div>
          <div style={{ fontSize: 10.5, color: textMid, marginTop: 1 }}>
            {l.prevMark != null ? `${fmt(l.prevMark)} → ${fmt(l.nowMark)}` : `now ${fmt(l.nowMark)}`}
            {l.perShare != null && <> · {l.perShare >= 0 ? '+' : ''}{fmt(l.perShare)}/sh in your favour</>}
            {l.closedToday && <> · closed today (→ fill)</>}
            {l.partial && (
              <span title="Part of this leg was opened today, so only the contracts held overnight were charged the overnight move. The rest is priced from its entry."> · part opened today</span>
            )}
          </div>
        </div>
      ))}

      {moved.length > 0 && (
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10,
          borderTop: `1px solid ${border}`, marginTop: 5, paddingTop: 5, fontSize: 13 }}>
          <span style={{ color: text, fontWeight: 600 }}>Total</span>
          <span style={{ fontWeight: 700, color: pnlColor(sum, isDark) }}>{sum >= 0 ? '+' : ''}{fmt(sum)}</span>
        </div>
      )}

      {!reconciles && (
        <div style={{ fontSize: 10.5, color: '#f59e0b', marginTop: 5, lineHeight: 1.45 }}>
          These legs add to {fmt(sum)} but the column shows {fmt(shown)}. They should match — worth
          reporting rather than ignoring.
        </div>
      )}

      {stuck.length > 0 && (
        <div style={{ marginTop: 7, paddingTop: 6, borderTop: `1px solid ${border}` }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: '#f59e0b', marginBottom: 3 }}>
            {stuck.length} leg{stuck.length !== 1 ? 's' : ''} left out
          </div>
          {stuck.map((l, i) => (
            <div key={i} style={{ fontSize: 11, color: textMid, padding: '2px 0' }}>
              <span style={{ color: text, fontWeight: 600 }}>{legLabel(l)}</span>
              <span style={{ fontSize: 10.5 }}> exp {shortDate(l.expiry)} — {l.reason || 'no comparable prior mark'}</span>
            </div>
          ))}
          <div style={{ fontSize: 10.5, color: textMid, marginTop: 4, lineHeight: 1.45 }}>
            This is why Day P&L for {row.ticker} may be withheld or marked partial: a day built from
            some of the legs is a different number, not a slightly wrong one.
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * The projection leg by leg, behind one ticker's Theta figure.
 *
 * The column could only ever say how MANY legs had expired by the horizon, which
 * conflates two things worth keeping apart:
 *
 *   settled — the contract is gone at today's stock price. For an OTM short that
 *             is the full credit, and it arrives whether or not you wait.
 *   decayed — premium given up because time passed. This is what "collect theta"
 *             actually refers to, and the only part that rewards patience.
 *
 * A large figure made mostly of settled legs is not the same claim as one made
 * of decay, and before this you could not tell which you were looking at.
 *
 * Each row shows the leg's P&L now and at the horizon, so the difference IS its
 * contribution to the gain on the column's second line.
 */
function ThetaLegsPopover({ payload, horizon, anchor, onClose, isDark, fmt, pnlColor }) {
  const surface = isDark ? '#1e2130' : '#ffffff'
  const border = isDark ? '#2a3142' : '#e2e8f0'
  const text = isDark ? '#e2e8f0' : '#1e293b'
  const textMid = isDark ? '#94a3b8' : '#64748b'
  const boxRef = useRef(null)

  useEffect(() => {
    const onKey = (ev) => { if (ev.key === 'Escape') onClose() }
    const onDown = (ev) => { if (!boxRef.current?.contains(ev.target)) onClose() }
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onClose)
    document.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onClose)
      document.removeEventListener('mousedown', onDown)
    }
  }, [onClose])

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const WIDTH = Math.min(380, vw - 24)
  const left = Math.max(8, Math.min(vw - WIDTH - 8, (anchor.left ?? vw - WIDTH - 8) - 140))
  const top = Math.max(8, Math.min(anchor.top + 6, vh - 300))

  const legs = (payload?.legs || []).map(l => {
    const h = l.byHorizon?.[horizon]
    return h ? { ...l, projPnl: h.pnl, projMark: h.projMark, expired: !!h.expired } : null
  }).filter(Boolean)

  // Split by WHY the leg moved, not by side. That is the distinction the figure
  // hides, and the reason this popover exists.
  const settled = legs.filter(l => l.expired)
  const decaying = legs.filter(l => !l.expired)
  const sum = (arr, k) => Math.round(arr.reduce((a, l) => a + (l[k] || 0), 0) * 100) / 100
  const gainOf = (arr) => Math.round(arr.reduce((a, l) => a + ((l.projPnl || 0) - (l.nowPnl || 0)), 0) * 100) / 100

  const total = sum(legs, 'projPnl')
  const baseline = payload?.baseline
  const totalGain = baseline != null
    ? Math.round((total - baseline) * 100) / 100
    : gainOf(legs)

  const shortDate = (d) => {
    const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
    return m ? `${Number(m[2])}/${Number(m[3])}/${String(m[1]).slice(2)}` : String(d || '')
  }
  const legLabel = (l) =>
    `${l.side === 'short' ? '−' : '+'}${l.contracts || ''} $${l.strike}` +
    `${l.type === 'put' ? 'P' : l.type === 'call' ? 'C' : ''}`

  const Row = ({ l }) => {
    const gain = (l.projPnl || 0) - (l.nowPnl || 0)
    return (
      <div style={{ padding: '5px 0', borderTop: `1px solid ${border}` }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'baseline' }}>
          <span style={{ fontSize: 12.5, fontWeight: 600, color: text }}>
            {legLabel(l)}
            <span style={{ fontWeight: 400, color: textMid, fontSize: 10.5 }}> exp {shortDate(l.expiry)}</span>
          </span>
          <span style={{ fontWeight: 700, fontSize: 12.5, color: pnlColor(gain, isDark) }}>
            {gain >= 0 ? '+' : ''}{fmt(gain)}
          </span>
        </div>
        <div style={{ fontSize: 10.5, color: textMid, marginTop: 1 }}>
          {fmt(l.nowPnl)} → {fmt(l.projPnl)}
          {l.mark != null && <> · mark {fmt(l.mark)}</>}
          {l.projMark != null && <> → {fmt(l.projMark)}</>}
        </div>
      </div>
    )
  }

  return (
    <div
      ref={boxRef}
      onClick={e => e.stopPropagation()}
      style={{
        position: 'fixed', top, left, width: WIDTH, zIndex: 9999,
        background: surface, border: `1px solid ${border}`, borderRadius: 8,
        padding: '10px 12px', maxHeight: Math.min(460, vh - top - 16),
        overflowY: 'auto', overflowX: 'hidden',
        boxShadow: '0 8px 24px rgba(0,0,0,0.25)',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 2 }}>
        <strong style={{ fontSize: 13, color: text }}>{payload.ticker} — Theta {horizon}</strong>
        <button onClick={onClose}
          style={{ background: 'none', border: 'none', color: textMid, cursor: 'pointer', fontSize: 14, padding: 0 }}>✕</button>
      </div>
      <div style={{ fontSize: 10.5, color: textMid, marginBottom: 4 }}>
        Each leg now versus at {horizon}, with the stock unchanged.
        {payload?.baseline != null && <> Measured from <strong>{fmt(payload.baseline)}</strong> today — the legs
        listed here, which is not necessarily the Open P&amp;L column.</>}
      </div>

      {legs.length === 0 && (
        <div style={{ fontSize: 12, color: textMid, padding: '4px 0' }}>
          No legs could be projected at this horizon.
        </div>
      )}

      {decaying.length > 0 && (
        <>
          <div style={{ fontSize: 10.5, fontWeight: 700, color: '#0ca30c', marginTop: 6, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Still live — decay collected {gainOf(decaying) >= 0 ? '+' : ''}{fmt(gainOf(decaying))}
          </div>
          {decaying.map((l, i) => <Row key={`d${i}`} l={l} />)}
        </>
      )}

      {settled.length > 0 && (
        <>
          <div style={{ fontSize: 10.5, fontWeight: 700, color: '#f59e0b', marginTop: 8, textTransform: 'uppercase', letterSpacing: '0.04em' }}
            title="These contracts have expired by this horizon. They settle at today's stock price, so this is the position ending rather than premium earned for waiting.">
            Settled by then {gainOf(settled) >= 0 ? '+' : ''}{fmt(gainOf(settled))}
          </div>
          {settled.map((l, i) => <Row key={`s${i}`} l={l} />)}
        </>
      )}

      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10,
        borderTop: `2px solid ${border}`, marginTop: 6, paddingTop: 5, fontSize: 13 }}>
        <span style={{ color: text, fontWeight: 600 }}>At {horizon}</span>
        <span style={{ fontWeight: 700, color: pnlColor(total, isDark) }}>{fmt(total)}</span>
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: 12, paddingTop: 2 }}>
        <span style={{ color: textMid }}>Change from today</span>
        <span style={{ fontWeight: 700, color: pnlColor(totalGain, isDark) }}>
          {totalGain >= 0 ? '+' : ''}{fmt(totalGain)}
        </span>
      </div>

      {settled.length > 0 && (
        <div style={{ fontSize: 10.5, color: textMid, marginTop: 7, lineHeight: 1.45 }}>
          Only the <strong style={{ color: '#0ca30c' }}>live</strong> part is premium earned for waiting. The{' '}
          <strong style={{ color: '#f59e0b' }}>settled</strong> part is contracts ending at today's price — it
          arrives whether or not you hold, and a short that is in the money by then settles at a loss rather
          than keeping its credit.
        </div>
      )}

      <div style={{ fontSize: 10.5, color: textMid, marginTop: 6, lineHeight: 1.45 }}>
        Volatility is held where each leg's own mark implies it today. A rise in implied vol makes a short leg
        dearer and can erase months of this, so treat it as the no-surprises case rather than a forecast.
      </div>
    </div>
  )
}
