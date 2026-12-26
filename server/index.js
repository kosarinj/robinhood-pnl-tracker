import express from 'express'
import { createServer } from 'http'
import { Server } from 'socket.io'
import cors from 'cors'
import multer from 'multer'
import { parseTrades, parseDeposits } from './services/csvParser.js'
import { calculatePnL } from './services/pnlCalculator.js'
import { PriceService, currentUsSession } from './services/priceService.js'
import { SignalService } from './services/signalService.js'
import { PolygonService } from './services/polygonService.js'
import { databaseService, dbPath, VOLUME_CANDIDATES, getDatabase } from './services/database.js'
import { authService } from './services/auth.js'
import { supportResistanceService } from './services/supportResistanceService.js'
import { emaAlertService } from './services/emaAlertService.js'
import cookieParser from 'cookie-parser'
import { SP500 } from './sp500.js'
import fs from 'fs'
import { fileURLToPath } from 'url'
import { dirname } from 'path'
import path from 'path'
import axios from 'axios'
import { parseOptionDescription, toPolygonTicker, calcPremiumLeft, toYahooOptionTicker } from './utils/optionUtils.js'
import { calculateRSI, calculateEMA, calculateStochastic } from './services/technicalAnalysis.js'
import { RISK_FREE_RATE, bsCall, impliedVol, impliedVolCall, repriceFromClose } from './utils/blackScholes.js'
import { captureDue, etClock, bookIsCurrent, parseNasdaqBook, quotesForLegs, indexQuoteCloses, pickCloseBook } from './utils/optionCloses.js'
import { parseRetirementStatement, proxyFor, isFundTwin } from './utils/retirementStatement.js'
import { optionsRange } from './utils/optionsRange.js'
import { indexQuote } from './utils/indexQuote.js'
import { emptyLongPuts, bookLongPut } from './utils/longPuts.js'
import { openBasis, quoteLeg, fillSigmas } from './utils/recovery.js'
import { classify, weekLeft, weekGauge, hedgePlan, MODES } from './utils/playbook.js'
import { analyzeStructure, pendingTurn, splitLiveBar } from '../src/utils/swingStructure.js'
import { parseNasdaqChain, weeklyExpiries, sessionsUntil, buildCallSpreads, pickSpreads, listedWidths, fadeStats, callExposure } from './utils/callSpreads.js'
import { parseWebullOrders } from './services/webullParser.js'
import { parseSchwabTransactions } from './services/schwabParser.js'

// Brokers whose exports we can parse. Adding one means a parser + a tab.
const SUPPORTED_BROKERS = ['robinhood', 'webull', 'schwab']

// Best current per-share mark from a Polygon option snapshot.
// Priority: live quote midpoint → a trade that actually happened TODAY → the daily
// close (updates every session) → any last trade as a final resort. This stops
// illiquid LEAPs (no live quote, e.g. MRVL/CRWV) from freezing on a stale last_trade,
// while still preferring a fresh quote/trade when one exists. Returns 0 if unknown.
function optionMarkFromSnapshot(snap) {
  if (!snap) return 0
  const q = snap.last_quote || {}
  const qMid = q.midpoint || (q.bid && q.ask ? (q.bid + q.ask) / 2 : 0)
  if (qMid > 0) return qMid
  const ltPrice = snap.last_trade?.price || 0
  const rawTs = snap.last_trade?.sip_timestamp ?? snap.last_trade?.t ?? 0
  const ltMs = rawTs ? (rawTs > 1e15 ? rawTs / 1e6 : rawTs) : 0 // ns→ms when needed
  const ltDate = ltMs ? new Date(ltMs).toISOString().slice(0, 10) : ''
  const today = new Date().toISOString().slice(0, 10)
  if (ltPrice > 0 && ltDate === today) return ltPrice
  const dayClose = snap.day?.close || 0
  if (dayClose > 0) return dayClose
  return ltPrice
}

// A real live quote midpoint — the only truly "current" market signal. Returns 0
// when the data plan doesn't serve option quotes (common here). Callers then fall
// back to the Black–Scholes model mark so every contract is priced consistently,
// rather than mixing smooth model marks with jumpy single-trade prints.
/**
 * The most current MARKET price for a contract: a live quote midpoint, or
 * failing that a trade that printed TODAY.
 *
 * The today's-trade half was removed on 2026-07-01 (dfd58ae) so every contract
 * would price through one smooth model rather than mixing in "jumpy" single
 * prints. That was explicitly a bet that "a real quote still wins automatically
 * if the plan is upgraded" — and the plan answers /v3/quotes with 403 Not
 * Entitled, so the quote never arrives and this function could only ever return
 * 0. The model became the primary mark by accident rather than by choice.
 *
 * A print from today is real market data about this contract. A model is an
 * inference from the underlying. Preferring the inference to the observation,
 * because the observation is occasionally jumpy, is the wrong way round — and it
 * is what 66d2ddb found first, when a modelled MRVL LEAP read 74 against a live 86.
 *
 * A print from an EARLIER day is NOT covered here: that is a frozen number, and
 * staleOptionMark handles it below the model, which is right.
 */
function freshOptionMark(snap) {
  if (!snap) return 0
  const q = snap.last_quote || {}
  const qMid = q.midpoint || (q.bid && q.ask ? (q.bid + q.ask) / 2 : 0)
  if (qMid > 0) return qMid
  const lt = snap.last_trade || {}
  const price = lt.price || 0
  if (!(price > 0)) return 0
  // Polygon sends nanoseconds; older payloads used `t` in milliseconds.
  const rawTs = lt.sip_timestamp ?? lt.participant_timestamp ?? lt.t ?? 0
  if (!rawTs) return 0
  const ms = Number(rawTs) > 1e15 ? Number(rawTs) / 1e6 : Number(rawTs)
  if (!Number.isFinite(ms) || ms <= 0) return 0
  return new Date(ms).toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10)
    ? price : 0
}
function staleOptionMark(snap) {
  if (!snap) return 0
  return (snap.day?.close || 0) || (snap.last_trade?.price || 0)
}

/**
 * Did this contract actually print TODAY?
 *
 * A close from today is a real market price and beats any model of it. A close
 * from three weeks ago is a frozen number that says nothing about now, and the
 * model — which at least tracks the underlying — is better. Both arrive in the
 * same `day.close` field, so without a timestamp they were treated alike and a
 * contract that had traded this morning still got modelled.
 *
 * Polygon timestamps are nanoseconds since epoch.
 */
/**
 * The date of the snapshot's daily bar, or null.
 *
 * A stale close is only interpretable if you know WHEN it was — the same $76.25
 * means different things four days and four months ago.
 */
function marketMarkDate(snap) {
  const ns = snap?.day?.last_updated || snap?.last_trade?.sip_timestamp
    || snap?.last_trade?.participant_timestamp || 0
  if (!ns) return null
  const ms = Number(ns) / 1e6
  if (!Number.isFinite(ms) || ms <= 0) return null
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10)
}

function marketMarkIsToday(snap) {
  if (!snap) return false
  const ns = snap.last_trade?.sip_timestamp || snap.last_trade?.participant_timestamp
    || snap.day?.last_updated || 0
  if (!ns) return false
  const ms = Number(ns) / 1e6
  if (!Number.isFinite(ms) || ms <= 0) return false
  const d = new Date(ms)
  return d.toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10)
}
// Real bid/ask midpoint from Polygon's dedicated quotes endpoint. On the Options
// Starter (delayed) plan the snapshot's last_quote is null, but /v3/quotes still
// serves the (15-min delayed) NBBO — this is the actual market mid. Returns 0 if
// unavailable (no quote, or key not entitled → caller falls back to the model).
/**
 * Allocate a symbol's netted open short position across its sale entries.
 *
 * short_call_entries is a log of SALES, not a position. Buy some back and the
 * entries still total what was sold, so sizing exposure from them overstates a
 * partly-closed position — HOOD showed 3 contracts against an actual 2 and its
 * Day P&L came out half again too large.
 *
 * Newest sale first, because a re-sold contract is the position held now; the
 * older entry it replaced is the one that was closed. A partly-covered entry
 * keeps the part still open rather than being dropped — half a position is
 * still a position.
 *
 * Returns { [entryId]: openContracts }. Entries past the allocation get 0.
 *
 * /api/short-calls worked this out first and the other two callers kept an
 * older rescale that only fired for single-entry symbols and only corrected
 * undercounts. This is that logic, shared, so the tracker and the P&L figures
 * can't drift apart again.
 */
function allocateOpenShortContracts(entries, openShortSymbols, netShortBySymbol) {
  const openContractsByEntry = {}
  const bySymbol = {}
  entries.forEach(e => {
    if (!openShortSymbols.has(e.symbol)) return
    ;(bySymbol[e.symbol] = bySymbol[e.symbol] || []).push(e)
  })
  Object.entries(bySymbol).forEach(([sym, list]) => {
    let remaining = netShortBySymbol[sym] || 0
    list
      .slice()
      .sort((a, b) => String(b.sale_date || '').localeCompare(String(a.sale_date || '')) || (b.id - a.id))
      .forEach(e => {
        const want = Math.abs(e.contracts || 1)
        const take = Math.max(0, Math.min(want, remaining))
        openContractsByEntry[e.id] = take
        remaining -= take
      })
  })
  return openContractsByEntry
}

async function fetchOptionQuoteMid(polygonTicker, polygonKey) {
  const q = await fetchOptionQuote(polygonTicker, polygonKey)
  return q.mid
}

/**
 * Both sides of the quote, not just the middle.
 *
 * The mid is the convention for valuing a position, but it isn't a price anyone
 * will trade at: closing a SHORT means paying the ask, closing a LONG means
 * taking the bid. On a wide spread those differ from the mid by real money, so
 * the exit column needs the sides kept rather than averaged away.
 */
/**
 * Why quote fetching is failing, if it is.
 *
 * This used to swallow every error into { mid: 0 }, which is indistinguishable
 * from a contract that simply has no quote. So when option quotes stopped coming
 * back entirely, nothing said so — every mark quietly fell through to the model
 * or to two daily prints, which is the exact condition that has produced wrong
 * day figures here before. A silent dependency failure is worse than a loud one.
 */
const optionQuoteHealth = {
  attempts: 0, withQuote: 0, empty: 0, errors: 0, skipped: 0, pausedUntil: null,
  lastStatus: null, lastError: null, lastErrorAt: null, lastOkAt: null,
}

// Once the key has been told it is not entitled, stop asking.
//
// Every open leg triggers a quote request, and with a 403 they all fail — 300
// doomed round trips on every load of the Positions panel, each waiting on the
// network to be refused. That is a large part of why that panel is slow.
//
// Re-probed periodically rather than latched off for the life of the process, so
// restoring the subscription starts working on its own instead of needing a
// redeploy. One request every 30 minutes to find out, instead of 300 every load.
const QUOTE_RETRY_MS = 30 * 60 * 1000
let quotesUnentitledUntil = 0

async function fetchOptionQuote(polygonTicker, polygonKey) {
  if (Date.now() < quotesUnentitledUntil) {
    optionQuoteHealth.skipped = (optionQuoteHealth.skipped || 0) + 1
    return { mid: 0, bid: 0, ask: 0 }
  }
  optionQuoteHealth.attempts++
  try {
    const url = `https://api.polygon.io/v3/quotes/${polygonTicker}`
    const resp = await axios.get(url, { params: { apiKey: polygonKey, limit: 1, order: 'desc', sort: 'timestamp' }, timeout: 6000 })
    const q = resp.data?.results?.[0]
    if (!q) {
      // A 200 with no results. On an unentitled key Polygon answers this way
      // rather than refusing, so it looks like an illiquid contract.
      optionQuoteHealth.empty++
      optionQuoteHealth.lastStatus = resp.data?.status || 'no results'
      return { mid: 0, bid: 0, ask: 0 }
    }
    const bid = q.bid_price || 0, ask = q.ask_price || 0
    const mid = (bid > 0 && ask > 0) ? (bid + ask) / 2 : (bid || ask || 0)
    optionQuoteHealth.withQuote++
    optionQuoteHealth.lastOkAt = new Date().toISOString()
    quotesUnentitledUntil = 0
    optionQuoteHealth.pausedUntil = null
    return { mid, bid, ask }
  } catch (e) {
    optionQuoteHealth.errors++
    const status = e.response?.status || null
    optionQuoteHealth.lastStatus = status
    // NOT_AUTHORIZED here means the key has no options-quotes entitlement.
    optionQuoteHealth.lastError = e.response?.data?.message || e.response?.data?.error || e.message
    optionQuoteHealth.lastErrorAt = new Date().toISOString()
    // 401/403 is about the KEY, not this contract — every other leg gets the
    // same answer, so asking 300 more times only costs time. Rate limiting (429)
    // is deliberately excluded: that one is temporary and per-request.
    if (status === 401 || status === 403) {
      quotesUnentitledUntil = Date.now() + QUOTE_RETRY_MS
      optionQuoteHealth.pausedUntil = new Date(quotesUnentitledUntil).toISOString()
    }
    return { mid: 0, bid: 0, ask: 0 }
  }
}

// ── Black–Scholes marking (math lives in utils/blackScholes.js) ──
const round2 = v => Math.round((Number(v) || 0) * 100) / 100
// Model mark for a short call: anchor the implied vol to what you sold it for
// (premium vs the underlying on the sale date), then reprice at the current
// underlying and remaining time. Moves with the stock + decays — an estimate,
// used only when there's no live quote. Returns 0 when inputs are missing.
// asOfDate (YYYY-MM-DD) prices the mark as of a past date instead of today —
// used by the "as of" point-in-time view. Defaults to today when omitted.
function modelOptionMark(entry, parsed, underlyingNow, asOfDate = null) {
  try {
    if (!parsed || !(underlyingNow > 0)) return 0
    const contracts = entry.contracts || 1
    const premiumPerShare = entry.premium / (contracts * 100)
    const Sat = Number(entry.underlying_close)
    const saleDate = entry.sale_date
    const K = parsed.strike
    if (!(premiumPerShare > 0) || !(Sat > 0) || !saleDate || !(K > 0)) return 0
    const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
    const r = 0.045
    const yrs = (a, b) => (new Date(b).getTime() - new Date(a).getTime()) / (365.25 * 24 * 3600 * 1000)
    const today = asOfDate || new Date().toISOString().slice(0, 10)
    const Tsale = yrs(String(saleDate).slice(0, 10), expiry)
    const Tnow = yrs(today, expiry)
    if (!(Tsale > 0) || !(Tnow > 0)) return 0
    const sig = impliedVolCall(premiumPerShare, Sat, K, Tsale, r)
    if (!(sig > 0)) return 0
    const mark = bsCall(underlyingNow, K, Tnow, r, sig)
    return mark > 0 ? mark : 0
  } catch { return 0 }
}

/**
 * What a contract is worth if exercised right now, per share.
 *
 * The last resort when neither a market price nor a model is available. The
 * open-positions endpoint has always fallen back this way; the Net + Open path
 * did not, and dropped the leg instead — so three in-the-money puts expiring
 * today contributed nothing at all rather than the money they are plainly
 * worth. Returns 0 when the underlying is unknown, and callers use it only when
 * it is positive: zero is the honest mark for a deep out-of-the-money contract
 * about to expire, but a badly wrong one for a long-dated option that still
 * carries time value.
 */
function intrinsicMark(parsed, underlying) {
  if (!parsed || !(underlying > 0) || !(parsed.strike > 0)) return 0
  return parsed.type === 'put'
    ? Math.max(0, parsed.strike - underlying)
    : Math.max(0, underlying - parsed.strike)
}

// ── Volatility scanner helpers ──
// Annualized historical (realized) volatility from the last `window` daily closes.
function annualizedHV(closes, window) {
  if (!Array.isArray(closes) || closes.length < window + 1) return null
  const rets = []
  for (let i = closes.length - window; i < closes.length; i++) {
    if (i > 0 && closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]))
  }
  if (rets.length < 2) return null
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length
  const variance = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / (rets.length - 1)
  return Math.round(Math.sqrt(variance) * Math.sqrt(252) * 1000) / 1000 // e.g. 0.652 = 65.2%
}
// IV of the near-the-money call ~21–60 DTE. Uses the REFERENCE endpoint to find a
// valid ATM contract (lightweight metadata, broadly entitled), then a single
// per-contract snapshot for IV — avoiding the heavier chain-snapshot endpoint that
// errors on the Options Starter plan. Prefers Polygon's implied_volatility; else
// inverts the mark via Black–Scholes.
async function fetchAtmCallIV(ticker, stock, polygonKey) {
  const out = { iv: 0, contract: null, dte: null, source: null }
  if (!(stock > 0)) return out
  const now = Date.now()
  // 1) Find a near-ATM call via the reference endpoint
  const refResp = await axios.get('https://api.polygon.io/v3/reference/options/contracts', {
    params: {
      apiKey: polygonKey,
      underlying_ticker: ticker,
      contract_type: 'call',
      'expiration_date.gte': new Date(now + 21 * 86400000).toISOString().slice(0, 10),
      'expiration_date.lte': new Date(now + 60 * 86400000).toISOString().slice(0, 10),
      'strike_price.gte': Math.round(stock * 0.9),
      'strike_price.lte': Math.round(stock * 1.1),
      limit: 250, sort: 'expiration_date', order: 'asc'
    },
    timeout: 10000
  })
  const contracts = refResp.data?.results || []
  if (!contracts.length) return out
  let best = null, bestKey = Infinity
  for (const c of contracts) {
    const strike = c.strike_price, exp = c.expiration_date
    if (!(strike > 0) || !exp) continue
    const dte = Math.round((new Date(exp).getTime() - now) / 86400000)
    const key = dte * 1000 + Math.abs(strike - stock) // nearer expiry, then ATM
    if (key < bestKey) { bestKey = key; best = c }
  }
  if (!best) return out
  out.contract = best.ticker
  out.dte = Math.round((new Date(best.expiration_date).getTime() - now) / 86400000)
  // 2) Per-contract snapshot for IV (this path works on the plan)
  try {
    const snapResp = await axios.get(`https://api.polygon.io/v3/snapshot/options/${ticker}/${best.ticker}`, { params: { apiKey: polygonKey }, timeout: 8000 })
    const snap = snapResp.data?.results
    if (snap) {
      if (snap.implied_volatility > 0) {
        out.iv = Math.round(snap.implied_volatility * 1000) / 1000
        out.source = 'polygon'
      } else {
        const q = snap.last_quote || {}
        const mark = q.midpoint || (q.bid && q.ask ? (q.bid + q.ask) / 2 : 0) || snap.day?.close || 0
        const T = (new Date(best.expiration_date).getTime() - now) / (365.25 * 86400000)
        if (mark > 0 && T > 0) {
          const sig = impliedVolCall(mark, stock, best.strike_price, T, 0.045)
          if (sig > 0) { out.iv = Math.round(sig * 1000) / 1000; out.source = 'computed' }
        }
      }
    }
  } catch { /* leave iv 0 */ }
  return out
}
// Scan one ticker: current stock, HV20/HV30 (realized), and ATM-call IV.
// Stock-data and option-data steps are isolated so one failing doesn't wipe the other.
async function scanTickerVol(ticker, polygonKey) {
  const row = { ticker }
  try {
    // Daily closes come from Yahoo (unlimited) rather than Polygon's stocks-aggregates
    // endpoint, which is rate-limited to ~5 req/min on the Options-Starter plan and 429s
    // the moment we scan more than a handful of names. Options IV below stays on Polygon.
    const hist = await priceService.fetchHistoricalPrices(ticker, '6mo', '1d')
    const closes = (hist || []).map(b => b.close).filter(c => c > 0)
    row.stock = closes.length ? Math.round(closes[closes.length - 1] * 100) / 100 : null
    row.hv20 = annualizedHV(closes, 20)
    row.hv30 = annualizedHV(closes, 30)
  } catch (e) {
    row.barsError = e.response?.status ? `HTTP ${e.response.status}` : (e.code || e.message)
  }
  try {
    if (row.stock > 0) {
      const iv = await fetchAtmCallIV(ticker, row.stock, polygonKey)
      row.iv = iv.iv || null
      row.ivDte = iv.dte
      row.ivSource = iv.source
    }
  } catch (e) {
    row.ivError = e.response?.status ? `HTTP ${e.response.status}` : (e.code || e.message)
  }
  return row
}
// IV Rank / Percentile of currentIV within a history of IV values.
function computeIVRank(history, currentIV) {
  const ivs = (history || []).map(h => h.iv).filter(v => v > 0)
  if (!(currentIV > 0) || ivs.length < 2) return { ivRank: null, ivPercentile: null, ivHistoryDays: ivs.length }
  const min = Math.min(...ivs), max = Math.max(...ivs)
  const ivRank = max > min ? Math.round(((currentIV - min) / (max - min)) * 1000) / 10 : null
  const below = ivs.filter(v => v < currentIV).length
  const ivPercentile = Math.round((below / ivs.length) * 1000) / 10
  return { ivRank, ivPercentile, ivHistoryDays: ivs.length }
}
// Background: record a daily IV/HV snapshot for the short-call tickers so IV Rank builds.
// Compute the derived vol fields (IV/HV ratio, signal, IV rank) for a scanned row.
function enrichVolRow(row) {
  const hv = row.hv30 ?? row.hv20
  if (row.iv > 0 && hv > 0) {
    row.ivHvRatio = Math.round((row.iv / hv) * 100) / 100
    row.ivHvSpread = Math.round((row.iv - hv) * 1000) / 10
    row.signal = row.ivHvRatio >= 1.3 ? 'rich' : row.ivHvRatio <= 0.9 ? 'cheap' : 'normal'
  }
  return row
}

// Background: scan the universe (your short-call tickers ∪ S&P/NASDAQ) and cache each
// row, so large-universe scans are served instantly. Also records daily IV for IV Rank.
let universeScanRunning = false
let universeScanProgress = { done: 0, total: 0, ok: 0, startedAt: 0 }
async function runUniverseVolScan() {
  if (universeScanRunning) return
  universeScanRunning = true
  try {
    const polygonKey = process.env.POLYGON_API_KEY || ''
    if (!polygonKey) return
    const shortTickers = [...new Set(databaseService.getShortCallEntries(1).map(e => (e.ticker || '').toUpperCase()).filter(Boolean))]
    const universe = [...new Set([...shortTickers, ...SP500])]
    const today = new Date().toISOString().slice(0, 10)
    const since = new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10)
    universeScanProgress = { done: 0, total: universe.length, ok: 0, startedAt: Date.now() }
    const CONC = 3
    for (let i = 0; i < universe.length; i += CONC) {
      await Promise.all(universe.slice(i, i + CONC).map(async ticker => {
        try {
          const row = enrichVolRow(await scanTickerVol(ticker, polygonKey))
          if (row.iv > 0) {
            databaseService.recordIV(ticker, today, row.iv, row.hv30, row.stock)
            Object.assign(row, computeIVRank(databaseService.getIVHistory(ticker, since), row.iv))
            databaseService.upsertVolScan(row)
            universeScanProgress.ok++
          }
        } catch (e) { /* skip this ticker */ }
        universeScanProgress.done++
      }))
      if (i + CONC < universe.length) await new Promise(r => setTimeout(r, 300)) // gentle on Yahoo
    }
    console.log(`📈 Universe vol scan: cached ${universeScanProgress.ok}/${universe.length} tickers`)
  } catch (e) {
    console.warn('Universe vol scan failed:', e.message)
  } finally {
    universeScanRunning = false
  }
}
setTimeout(runUniverseVolScan, 90 * 1000)
setInterval(runUniverseVolScan, 24 * 60 * 60 * 1000)

// Global error handlers to prevent server crashes
process.on('uncaughtException', (error) => {
  console.error('🚨 Uncaught Exception:', error)
  console.error('Stack:', error.stack)
  console.error('Memory:', process.memoryUsage())
  console.error('Uptime:', process.uptime(), 'seconds')
  // Don't exit - keep server running
})

process.on('unhandledRejection', (reason, promise) => {
  console.error('🚨 Unhandled Promise Rejection at:', promise)
  console.error('Reason:', reason)
  console.error('Memory:', process.memoryUsage())
  console.error('Uptime:', process.uptime(), 'seconds')
  // Don't exit - keep server running
})


// Conditionally import Puppeteer-based downloader (only available locally, not on Railway)
let downloadRobinhoodReport = null
try {
  const module = await import('./services/robinhoodDownloader.js')
  downloadRobinhoodReport = module.downloadRobinhoodReport
  console.log('✅ Robinhood downloader available (running locally)')
} catch (error) {
  console.log('ℹ️  Robinhood downloader not available (Puppeteer not installed)')
}

const app = express()
const httpServer = createServer(app)

// Configure CORS for both Express and Socket.IO
const corsOptions = {
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['*'],
  credentials: false,
  optionsSuccessStatus: 200
}

const io = new Server(httpServer, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
    credentials: false,
    allowedHeaders: ['*']
  },
  allowEIO3: true,
  maxHttpBufferSize: 10e6  // 10MB — default 1MB is too small for large CSVs
})

// Middleware - add CORS before other middleware
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*')
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  res.header('Access-Control-Allow-Headers', '*')
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200)
  }
  next()
})

// Request logging middleware (helps debug Railway health checks)
app.use((req, res, next) => {
  const timestamp = new Date().toISOString()
  console.log(`📥 ${timestamp} ${req.method} ${req.path}`)
  next()
})

app.use(cors(corsOptions))
// ── Request timing ──
// Records how long each /api request takes, with the connection pool of doomed
// external calls it made along the way, so "the panel is slow" can be answered
// with a measurement instead of by reverting features one at a time hoping one
// of them was it. In memory only, readable at /api/debug/slow.
const SLOW_MS = 1000
const slowLog = []
app.use('/api', (req, res, next) => {
  const started = process.hrtime.bigint()
  const quotesAtStart = optionQuoteHealth.attempts + (optionQuoteHealth.skipped || 0)
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6
    if (ms < SLOW_MS || req.path.startsWith('/debug/slow')) return
    const entry = {
      at: new Date().toISOString(),
      method: req.method,
      url: (req.originalUrl || '').split('?')[0],
      query: req.query,
      ms: Math.round(ms),
      status: res.statusCode,
      // How many option-quote calls this request made or skipped — the thing
      // that used to dominate, so its absence is as informative as its presence.
      quoteCalls: optionQuoteHealth.attempts + (optionQuoteHealth.skipped || 0) - quotesAtStart,
    }
    slowLog.push(entry)
    if (slowLog.length > 100) slowLog.shift()
    console.warn(`SLOW ${entry.ms}ms ${entry.method} ${entry.url} quoteCalls=${entry.quoteCalls}`)
  })
  next()
})

// The default 100kb refused the order flow recorder by mid-afternoon, once a
// busy name had touched 900 price levels. The recorder now sends only what
// changed, but a reconnect resends a whole day, so leave real headroom.
app.use(express.json({ limit: '5mb' }))
app.use(cookieParser())

// Serve static files from the React app (after building with vite build)
const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

// Set cache control headers to prevent stale content
app.use(express.static(path.join(__dirname, '../dist'), {
  setHeaders: (res, filePath) => {
    // Don't cache HTML files - always get fresh version
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
      res.setHeader('Pragma', 'no-cache')
      res.setHeader('Expires', '0')
    } else if (filePath.match(/\.(js|css|png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf|eot)$/)) {
      // Cache static assets for 1 year (Vite adds content hashes to filenames)
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    }
  }
}))

// Configure multer for file uploads
const upload = multer({ storage: multer.memoryStorage() })

// Services
const priceService = new PriceService(databaseService)

// Signal service configuration - Use Polygon by default, fallback to Alpha Vantage
const USE_POLYGON = process.env.USE_POLYGON !== 'false' // Default to true
const signalService = USE_POLYGON ? new PolygonService() : new SignalService()
const dataSource = USE_POLYGON ? 'Polygon.io' : 'Alpha Vantage'

console.log(`📊 Signal Data Source: ${dataSource}`)
if (USE_POLYGON) {
  console.log('💡 Get your free Polygon API key at https://polygon.io/')
  console.log('   Set POLYGON_API_KEY in environment or .env file')
}

// Track all symbols for automatic recording
const trackedSymbols = new Set()

// Store client sessions (in-memory, stateless)
const clientSessions = new Map()

// Session cleanup - remove sessions older than 1 hour
const SESSION_TIMEOUT = 60 * 60 * 1000 // 1 hour
setInterval(() => {
  try {
    console.log('🧹 Session cleanup running...')
    const now = Date.now()
    let cleanedCount = 0
    for (const [sessionId, session] of clientSessions.entries()) {
      if (now - session.lastActivity > SESSION_TIMEOUT) {
        console.log(`  Cleaning up inactive session: ${sessionId}`)
        clientSessions.delete(sessionId)
        cleanedCount++
      }
    }
    console.log(`✅ Session cleanup complete: ${cleanedCount} sessions removed, ${clientSessions.size} remain`)
  } catch (error) {
    console.error('❌ Error in session cleanup:', error.message)
    console.error('Stack:', error.stack)
  }
}, 5 * 60 * 1000) // Check every 5 minutes

// Background job: Scan for support/resistance levels
// DISABLED: Causing server crashes - use manual refresh in UI instead
// Free tier: 5 API calls/min, 2 calls per symbol = 2 symbols per scan
// Scan every 15 minutes to stay well under rate limits
/*
setInterval(async () => {
  try {
    // Skip if no Polygon API key configured
    if (!process.env.POLYGON_API_KEY) {
      console.log('⏭️  Skipping support/resistance scan - POLYGON_API_KEY not configured')
      return
    }

    if (trackedSymbols.size === 0) {
      return
    }

    // Free tier rate limit: 5 calls/min, each symbol needs 2 calls (historical + current price)
    // Scan only 2 symbols at a time to stay under limit
    const symbols = Array.from(trackedSymbols).slice(0, 2)
    console.log(`🎯 Scanning ${symbols.length} symbols for support/resistance levels (Free tier mode)...`)

    const results = await supportResistanceService.getSupportResistanceForSymbols(symbols)

    const allLevels = Object.values(results).flat()
    if (allLevels.length > 0) {
      databaseService.saveSupportResistanceLevels(allLevels)
      console.log(`✅ Found and saved ${allLevels.length} support/resistance levels`)

      // Broadcast significant levels to connected clients
      const strongLevels = allLevels.filter(level => level.strength >= 70)
      if (strongLevels.length > 0) {
        io.emit('support-resistance-alert', {
          levels: strongLevels,
          timestamp: Date.now()
        })
        console.log(`📢 Broadcast ${strongLevels.length} strong support/resistance levels to clients`)
      }
    } else {
      console.log('ℹ️  No support/resistance levels detected in this scan')
    }

    // Clean up expired levels
    databaseService.cleanupExpiredLevels()
  } catch (error) {
    console.error('❌ Error in support/resistance scan:', error.message)
    // Don't let the error crash the process
  }
}, 15 * 60 * 1000) // Every 15 minutes (free tier friendly)
*/

console.log('ℹ️  Background support/resistance scan is DISABLED - use manual refresh in UI')

// Socket.IO authentication middleware — verify the session cookie from the
// handshake. CSV upload happens over the socket, so this is what tags each
// user's uploaded data. Unauthenticated connections are rejected.
io.use((socket, next) => {
  try {
    const cookieHeader = socket.handshake.headers?.cookie || ''
    const match = cookieHeader.match(/(?:^|;\s*)session_token=([^;]+)/)
    const token = match ? decodeURIComponent(match[1]) : null
    const user = authService.verifySession(token)
    if (!user) return next(new Error('Authentication required'))
    socket.data.user = user
    next()
  } catch (e) {
    next(new Error('Authentication required'))
  }
})

// Socket.IO connection handling
io.on('connection', (socket) => {
  const user = socket.data.user
  console.log(`Client connected: ${socket.id} (user: ${user.username}, id: ${user.userId})`)

  socket.on('disconnect', () => {
    console.log(`Client disconnected: ${socket.id}`)
    clientSessions.delete(socket.id)
  })

  // Handle CSV upload via socket
  socket.on('upload-csv', async (data) => {
    try {
      // broker defaults to robinhood so existing clients keep working unchanged
      const { csvContent, broker = 'robinhood' } = data
      if (!SUPPORTED_BROKERS.includes(broker)) {
        socket.emit('csv-processed', { success: false, error: `Unknown broker "${broker}"` })
        return
      }

      console.log(`Processing ${broker} CSV for client ${socket.id}`)

      // Parse trades, dividends/interest, and deposits
      let trades, dividendsAndInterest, deposits = [], totalPrincipal = 0
      let importWarnings = []
      // Share journals: moved, not traded. Parsed all along and then dropped,
      // which left per-broker P&L half-counted at both ends.
      let shareTransfers = []
      if (broker === 'webull') {
        // Webull's orders export carries no cash movements, so there are no
        // deposits or dividends to pull out of it.
        const parsed = parseWebullOrders(csvContent)
        trades = parsed.trades
        dividendsAndInterest = []
        importWarnings = parsed.warnings
        if (importWarnings.length) console.log(`Webull parser warnings: ${importWarnings.join(' | ')}`)
        if (!trades.length) {
          socket.emit('csv-processed', { success: false, error: 'No filled orders found in that Webull export. Check that the export includes filled orders.' })
          return
        }
      } else if (broker === 'schwab') {
        // Schwab's transactions export carries dividends, interest and cash
        // transfers alongside trades, so it feeds all three paths.
        const parsed = parseSchwabTransactions(csvContent)
        trades = parsed.trades
        dividendsAndInterest = parsed.dividendsAndInterest
        deposits = parsed.deposits
        totalPrincipal = parsed.totalPrincipal
        shareTransfers = parsed.transfers || []
        importWarnings = parsed.warnings
        if (importWarnings.length) console.log(`Schwab parser warnings: ${importWarnings.join(' | ')}`)
        if (!trades.length && !dividendsAndInterest.length) {
          socket.emit('csv-processed', { success: false, error: 'No transactions found in that Schwab export.' })
          return
        }
      } else {
        ;({ trades, dividendsAndInterest } = await parseTrades(csvContent))
        ;({ deposits, totalPrincipal } = await parseDeposits(csvContent))
      }
      trades.forEach(t => { t.broker = broker })
      shareTransfers.forEach(t => { t.broker = broker })

      // Get unique stock symbols
      const allSymbols = [...new Set(trades.map(t => t.symbol))]
      let stockSymbols = allSymbols.filter(s => {
        return !s.includes(' ') && !s.includes('Put') && !s.includes('Call')
      })

      // Store session data
      clientSessions.set(socket.id, {
        userId: user.userId,
        trades,
        deposits,
        totalPrincipal,
        dividendsAndInterest,
        stockSymbols,
        splitAdjustments: {},
        manualPrices: {},
        lastActivity: Date.now()
      })

      // Register symbols for price tracking
      priceService.addSymbols(stockSymbols)

      // Add symbols to tracked set for database recording
      stockSymbols.forEach(symbol => trackedSymbols.add(symbol))
      console.log(`Now tracking ${trackedSymbols.size} symbols for database recording`)

      // Find the latest trade date for asof_date
      const latestTradeDate = trades.reduce((latest, trade) => {
        const tradeDate = new Date(trade.date)
        return tradeDate > latest ? tradeDate : latest
      }, new Date(0))

      // Debug: Log the latest trade date details
      console.log('🔍 Latest trade date object:', latestTradeDate)
      console.log('🔍 Date components:', {
        year: latestTradeDate.getFullYear(),
        month: latestTradeDate.getMonth() + 1,
        day: latestTradeDate.getDate(),
        hours: latestTradeDate.getHours(),
        timezone: latestTradeDate.getTimezoneOffset()
      })

      // Format as YYYY-MM-DD without timezone conversion
      const year = latestTradeDate.getFullYear()
      const month = String(latestTradeDate.getMonth() + 1).padStart(2, '0')
      const day = String(latestTradeDate.getDate()).padStart(2, '0')
      const asofDate = `${year}-${month}-${day}`
      console.log('🔍 Final asofDate:', asofDate)

      // Save trades and deposits to database immediately (don't wait for prices)
      try {
        databaseService.saveTrades(trades, asofDate, deposits, totalPrincipal, user.userId, broker)
        // Dividends, interest, margin and fees. Parsed on every upload and then
        // discarded until now, which is why margin interest had nowhere to show.
        if (dividendsAndInterest?.length) {
          const n = databaseService.saveCashActivity(user.userId, dividendsAndInterest, broker)
          console.log(`💵 Saved ${n} new cash activity row(s) for ${broker}`)
        }
        if (shareTransfers.length) {
          const n = databaseService.saveShareTransfers(user.userId, shareTransfers)
          console.log(`↔ recorded ${n} share transfer(s) for ${broker}`)
        }
        console.log(`💾 Saved ${trades.length} trades and ${deposits.length} deposits to database for ${asofDate} (user: ${user.userId})`)
      } catch (error) {
        // This used to log and fall through to the success emit below, so a
        // failed import reported "worked" and left the user staring at an empty
        // Positions tab with nothing to explain it. A save that did not save is
        // a failed upload, and has to say so.
        console.error('Error saving trades:', error)
        socket.emit('csv-processed', {
          success: false,
          error: `The file parsed but could not be saved: ${error.message}`,
        })
        return
      }

      // From here on, work from everything stored — not just this file. The
      // save above only adds rows earlier imports don't already hold, so an
      // export covering just the last few days (or overlapping the last import)
      // is enough. Building positions from the file alone would show only the
      // trades in it, and principal as only the deposits in it.
      const fileTrades = trades
      trades = databaseService.getAllTradesForUser(user.userId, { splitAdjust: false })
      deposits = databaseService.getAllDepositsForUser(user.userId)
      totalPrincipal = deposits.reduce((sum, d) => sum + (d.amount || 0), 0)
      dividendsAndInterest = databaseService.getDividendsAndInterestForUser(user.userId)
      stockSymbols = [...new Set(trades.map(t => t.symbol))].filter(s =>
        !s.includes(' ') && !s.includes('Put') && !s.includes('Call'))
      Object.assign(clientSessions.get(socket.id) || {}, { trades, deposits, totalPrincipal, dividendsAndInterest, stockSymbols })
      priceService.addSymbols(stockSymbols)
      stockSymbols.forEach(symbol => trackedSymbols.add(symbol))
      console.log(`📚 Building from ${trades.length} stored trades (${fileTrades.length} in this file)`)

      // Populate short_call_entries for STO-call trades in background
      const stoCallTrades = fileTrades.filter(t =>
        t.transCode?.toUpperCase() === 'STO' && t.isOption &&
        (t.symbol || t.description || '').toLowerCase().includes('call')
      )
      if (stoCallTrades.length > 0) {
        setImmediate(async () => {
          for (const trade of stoCallTrades) {
            const parsed = parseOptionDescription(trade.symbol || trade.description || '')
            if (!parsed) continue
            const saleDate = new Date(trade.date).toISOString().split('T')[0]
            const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
            let underlyingClose = null
            try { underlyingClose = await priceService.getPriceForDate(parsed.ticker, saleDate) } catch (e) { /* leave null */ }
            databaseService.upsertShortCallEntry(user.userId, {
              symbol: trade.symbol || trade.description,
              ticker: parsed.ticker,
              strike: parsed.strike,
              expiry,
              contracts: trade.contracts || trade.quantity || 1,
              premium: Math.abs(trade.price),
              saleDate,
              underlyingClose,
              broker: trade.broker || broker
            })
          }
          console.log(`📝 Populated ${stoCallTrades.length} short call entries`)
        })
      }

      // Use any cached prices we already have; emit csv-processed immediately
      const cachedPrices = priceService.getCurrentPrices()
      const initialPrices = {}
      stockSymbols.forEach(sym => { initialPrices[sym] = cachedPrices[sym] || 0 })

      const initialPnl = calculatePnL(trades, initialPrices, true, null, asofDate, [])

      // Add benchmarks and made-up-ground enrichment for initial emit
      let initialPnlWithBenchmarks = initialPnl.map(position => ({
        ...position,
        benchmarks: databaseService.getPriceBenchmarks(position.symbol, position.currentPrice, 0.05)
      }))
      const { date: weekAgoDate, data: weekAgoSnapshot } = databaseService.getPnLSnapshotFromDaysAgo(7)
      if (weekAgoSnapshot.length > 0) {
        initialPnlWithBenchmarks = enrichWithMadeUpGround(initialPnlWithBenchmarks, weekAgoSnapshot)
      }

      // Emit immediately so the UI unblocks
      socket.emit('csv-processed', {
        success: true,
        data: {
          trades,
          pnlData: initialPnlWithBenchmarks,
          totalPrincipal,
          deposits,
          dividendsAndInterest,
          currentPrices: initialPrices,
          asofDate,
          uploadDate: asofDate,
          madeUpGroundDate: weekAgoDate,
          // Parser notes worth showing — e.g. a share journal with no cost basis
          importWarnings,
          pricesLoading: stockSymbols.length > 0  // signal to UI that prices are still loading
        }
      })

      console.log(`CSV processed for client ${socket.id}: ${trades.length} trades, ${stockSymbols.length} symbols (prices loading in background)`)

      // Fetch historical prices in the background — won't block the upload
      if (stockSymbols.length > 0) {
        console.log(`📅 Fetching historical prices for ${asofDate} in background...`)
        priceService.getPricesForDate(stockSymbols, asofDate).then(historicalPrices => {
          console.log(`✓ Background: fetched historical prices for ${Object.keys(historicalPrices).length} symbols`)

          // Recalculate P&L with real historical prices
          const pnlData = calculatePnL(trades, historicalPrices, true, null, asofDate, [])

          // Save P&L snapshot to database
          try {
            databaseService.savePnLSnapshot(asofDate, pnlData, user.userId)
            console.log(`💾 Saved P&L snapshot for ${asofDate} (user: ${user.userId})`)
          } catch (err) {
            console.error('Error saving P&L snapshot:', err)
          }

          // Save price benchmarks
          try {
            const benchmarks = pnlData.map(position => ({
              symbol: position.symbol,
              price_level: position.currentPrice,
              total_pnl: position.real?.totalPnL || 0,
              position: position.avgCost?.position || 0,
              avg_cost: position.avgCost?.avgCostBasis || 0,
              realized_pnl: position.real?.realizedPnL || 0,
              unrealized_pnl: position.real?.unrealizedPnL || 0
            }))
            databaseService.savePriceBenchmarks(benchmarks, asofDate)
          } catch (err) {
            console.error('Error saving price benchmarks:', err)
          }

          // Enrich and emit prices-updated so the UI can refresh
          let pnlDataWithBenchmarks = pnlData.map(position => ({
            ...position,
            benchmarks: databaseService.getPriceBenchmarks(position.symbol, position.currentPrice, 0.05)
          }))
          const { date: wkDate, data: wkSnapshot } = databaseService.getPnLSnapshotFromDaysAgo(7)
          if (wkSnapshot.length > 0) {
            pnlDataWithBenchmarks = enrichWithMadeUpGround(pnlDataWithBenchmarks, wkSnapshot)
          }

          if (socket.connected) {
            socket.emit('prices-updated', {
              pnlData: pnlDataWithBenchmarks,
              currentPrices: historicalPrices,
              asofDate,
              madeUpGroundDate: wkDate
            })
          }
        }).catch(err => {
          console.error('Background price fetch failed:', err)
        })
      }

    } catch (error) {
      console.error('Error processing CSV:', error)
      socket.emit('csv-processed', {
        success: false,
        error: error.message
      })
    }
  })

  // Handle manual price updates
  socket.on('update-manual-price', async ({ symbol, price }) => {
    const session = clientSessions.get(socket.id)
    if (!session) return

    session.manualPrices[symbol] = parseFloat(price)

    // Recalculate P&L with manual price
    const prices = { ...priceService.getCurrentPrices(), ...session.manualPrices }
    const adjustedTrades = applysplits(session.trades, session.splitAdjustments)
    let pnlData = calculatePnL(adjustedTrades, prices, true, null, null, session.dividendsAndInterest || [])

    // Enrich with Made Up Ground
    console.log('🔍 [SOCKET EVENT] Checking for Made Up Ground enrichment')
    console.log(`   PNL data: ${pnlData.length} positions`)
    const { date: weekAgoDate, data: weekAgoSnapshot } = databaseService.getPnLSnapshotFromDaysAgo(7)
    console.log(`   Week ago: ${weekAgoSnapshot.length} records from ${weekAgoDate || 'null'}`)
    if (weekAgoSnapshot.length > 0) {
      pnlData = enrichWithMadeUpGround(pnlData, weekAgoSnapshot)
      const sample = pnlData[0]
      console.log(`   ✅ After enrichment - Sample: ${sample?.symbol} madeUpGround=${sample?.madeUpGround}, available=${sample?.madeUpGroundAvailable}`)
    } else {
      console.log(`   ⚠️ Skipping enrichment - no week-ago data`)
    }

    console.log(`   📤 Emitting pnl-update to client`)
    socket.emit('pnl-update', { pnlData, currentPrices: prices, madeUpGroundDate: weekAgoDate })
  })

  // Handle split adjustments
  socket.on('update-split', async ({ symbol, ratio }) => {
    const session = clientSessions.get(socket.id)
    if (!session) return

    session.splitAdjustments[symbol] = parseFloat(ratio)

    // Recalculate P&L with splits
    const prices = { ...priceService.getCurrentPrices(), ...session.manualPrices }
    const adjustedTrades = applysplits(session.trades, session.splitAdjustments)
    let pnlData = calculatePnL(adjustedTrades, prices, true, null, null, session.dividendsAndInterest || [])

    // Enrich with Made Up Ground
    console.log('🔍 [SOCKET EVENT] Checking for Made Up Ground enrichment')
    console.log(`   PNL data: ${pnlData.length} positions`)
    const { date: weekAgoDate, data: weekAgoSnapshot } = databaseService.getPnLSnapshotFromDaysAgo(7)
    console.log(`   Week ago: ${weekAgoSnapshot.length} records from ${weekAgoDate || 'null'}`)
    if (weekAgoSnapshot.length > 0) {
      pnlData = enrichWithMadeUpGround(pnlData, weekAgoSnapshot)
      const sample = pnlData[0]
      console.log(`   ✅ After enrichment - Sample: ${sample?.symbol} madeUpGround=${sample?.madeUpGround}, available=${sample?.madeUpGroundAvailable}`)
    } else {
      console.log(`   ⚠️ Skipping enrichment - no week-ago data`)
    }

    console.log(`   📤 Emitting pnl-update to client`)
    socket.emit('pnl-update', { pnlData, currentPrices: prices, madeUpGroundDate: weekAgoDate })
  })

  // Request trading signals
  socket.on('request-signals', async ({ symbols }) => {
    console.log(`📊 Received request-signals for ${symbols.length} symbols:`, symbols.join(', '))
    try {
      const session = clientSessions.get(socket.id)
      if (!session) {
        console.log('⚠️ No session found for client')
        return
      }

      console.log(`Fetching signals for ${symbols.length} symbols...`)
      const prices = { ...priceService.getCurrentPrices(), ...session.manualPrices }
      const signals = await signalService.getSignals(symbols, prices)

      console.log(`✅ Generated ${signals.length} signals, broadcasting to client`)
      socket.emit('signals-update', { signals })
    } catch (error) {
      console.error('❌ Error fetching signals:', error)
      socket.emit('signals-error', { error: error.message })
    }
  })

  // Lookup single symbol signal
  socket.on('lookup-signal', async ({ symbol }) => {
    console.log(`🔍 Received lookup-signal request for: ${symbol}`)
    try {
      const price = await priceService.getPrice(symbol)
      console.log(`📈 Got price for ${symbol}: $${price}`)

      const signal = await signalService.getSignal(symbol, price)
      console.log(`✅ Generated signal for ${symbol}: ${signal.signal}`)

      socket.emit('lookup-signal-result', { signal })
    } catch (error) {
      console.error(`❌ Error looking up signal for ${symbol}:`, error)
      socket.emit('lookup-signal-error', { error: error.message })
    }
  })

  // Fetch historical price data for charts
  socket.on('fetch-historical-data', async ({ symbol, range, interval }) => {
    console.log(`📊 Received fetch-historical-data request for: ${symbol} (${range}, ${interval})`)
    try {
      const historicalData = await priceService.fetchHistoricalPrices(symbol, range, interval)
      console.log(`✅ Sending ${historicalData.length} data points for ${symbol}`)

      socket.emit('historical-data-result', { symbol, range, interval, data: historicalData })
    } catch (error) {
      console.error(`❌ Error fetching historical data for ${symbol}:`, error)
      socket.emit('historical-data-error', { symbol, range, interval, error: error.message })
    }
  })

  // Get available snapshot dates
  socket.on('get-snapshot-dates', async () => {
    console.log(`📅 Received get-snapshot-dates request (user: ${user.userId})`)
    try {
      const dates = databaseService.getSnapshotDates(user.userId)
      socket.emit('snapshot-dates-result', { dates })
    } catch (error) {
      console.error(`❌ Error getting snapshot dates:`, error)
      socket.emit('snapshot-dates-error', { error: error.message })
    }
  })

  // Load P&L snapshot for a specific date
  socket.on('load-pnl-snapshot', async ({ asofDate }) => {
    console.log(`📂 Received load-pnl-snapshot request for: ${asofDate} (user: ${user.userId})`)
    try {
      let snapshot = databaseService.getPnLSnapshot(asofDate, user.userId)

      // Add enrichment-compatible fields to snapshot data (keep all original fields)
      let snapshotWithRealField = snapshot.map(row => ({
        ...row,  // Keep all DB fields (position, avg_cost, current_price, etc.)
        currentPrice: row.current_price,  // Add alias for enrichment
        real: {
          realizedPnL: row.realized_pnl || 0,
          unrealizedPnL: row.unrealized_pnl || 0,
          totalPnL: row.total_pnl || 0
        }
      }))

      // Enrich with Made Up Ground - calculate from the asofDate being viewed
      console.log(`🔍 Enriching snapshot ${asofDate} with week-ago data`)

      // Calculate week ago date from the asofDate, not from most recent snapshot
      const [year, month, day] = asofDate.split('-').map(Number)
      const viewingDate = new Date(year, month - 1, day)
      viewingDate.setDate(viewingDate.getDate() - 7)
      const weekAgoYear = viewingDate.getFullYear()
      const weekAgoMonth = String(viewingDate.getMonth() + 1).padStart(2, '0')
      const weekAgoDay = String(viewingDate.getDate()).padStart(2, '0')
      const weekAgoDate = `${weekAgoYear}-${weekAgoMonth}-${weekAgoDay}`

      console.log(`   Calculated week ago: ${weekAgoDate}`)
      const weekAgoSnapshot = databaseService.getPnLSnapshot(weekAgoDate, user.userId)
      console.log(`   Week ago snapshot: ${weekAgoSnapshot.length} records`)

      if (weekAgoSnapshot.length > 0) {
        snapshotWithRealField = enrichWithMadeUpGround(snapshotWithRealField, weekAgoSnapshot)
      } else {
        console.log(`   ⚠️ No snapshot for ${weekAgoDate}`)
      }

      // Send enriched snapshot with all fields
      socket.emit('pnl-snapshot-loaded', { success: true, asofDate, data: snapshotWithRealField, madeUpGroundDate: weekAgoDate })
    } catch (error) {
      console.error(`❌ Error loading P&L snapshot:`, error)
      socket.emit('pnl-snapshot-loaded', { success: false, error: error.message })
    }
  })

  // Debug: Check pnl_snapshots table directly
  socket.on('debug-snapshots-raw', () => {
    console.log(`🔍 Received debug-snapshots-raw request`)
    try {
      const debugInfo = databaseService.getSnapshotsDebugInfo()
      console.log(`✅ Found ${debugInfo.totalCount} total snapshots, ${debugInfo.uniqueDates} unique dates`)
      socket.emit('debug-snapshots-result', debugInfo)
    } catch (error) {
      console.error(`❌ Error in debug-snapshots-raw:`, error)
      socket.emit('debug-snapshots-result', {
        success: false,
        error: error.message
      })
    }
  })

  // Get all trades across all upload dates — needed for FIFO matching in DailyRealizedPnLPanel
  socket.on('get-all-trades', () => {
    try {
      const allTrades = databaseService.getAllTradesForUser(user.userId)
      console.log(`📦 get-all-trades: ${allTrades.length} total trades for user ${user.userId}`)
      socket.emit('all-trades-result', { success: true, trades: allTrades })
    } catch (err) {
      console.error('get-all-trades error:', err)
      socket.emit('all-trades-result', { success: false, error: err.message })
    }
  })

  // S&P 500 volume screener — streams hits back in real time
  let screenerRunning = false
  socket.on('run-screener', async ({ lookBack = 10, volMultiple = 1.5, minCount = 6 } = {}) => {
    if (screenerRunning) return
    screenerRunning = true
    const tickers = SP500
    let processed = 0
    console.log(`🔍 Screener started: ${tickers.length} tickers, lookBack=${lookBack}, volX=${volMultiple}, minCount=${minCount}`)
    socket.emit('screener-progress', { processed: 0, total: tickers.length })

    const analyseTicker = async (sym) => {
      try {
        const bars = await priceService.fetchHistoricalPrices(sym, '1y', '1d')
        if (!bars || bars.length < 60) return null

        // Rolling avg volume (30 bars before the look-back window)
        const windowStart = bars.length - lookBack
        const avgVolBars = bars.slice(Math.max(0, windowStart - 30), windowStart)
        const avgVol = avgVolBars.length
          ? avgVolBars.reduce((s, b) => s + (b.volume || 0), 0) / avgVolBars.length
          : 1

        // Count large buy / sell candles in the look-back window
        const window = bars.slice(windowStart)
        let largeSellCount = 0, largeBuyCount = 0
        window.forEach(b => {
          const vm = avgVol > 0 ? (b.volume || 0) / avgVol : 1
          if (vm < volMultiple) return
          if (b.close < b.open) largeSellCount++
          else if (b.close > b.open) largeBuyCount++
        })

        // Trend at last bar
        const n = bars.length - 1
        const maVal = (period) => {
          if (n < period - 1) return null
          let s = 0; for (let k = n - period + 1; k <= n; k++) s += bars[k].close || 0
          return s / period
        }
        const ma50 = maVal(50)
        const ma200 = maVal(200)
        const ma50_10 = n >= 60 ? (() => {
          let s = 0; const p = n - 10; for (let k = p - 49; k <= p; k++) s += bars[k]?.close || 0; return s / 50
        })() : null
        const slope = ma50 && ma50_10 ? (ma50 - ma50_10) / ma50_10 * 100 : null
        const price = bars[n].close

        let trend = 'neutral'
        if (ma50) {
          const above50 = price > ma50
          const rising = slope !== null && slope > 0
          if (ma200) {
            if (above50 && ma50 > ma200 && rising)      trend = 'uptrend'
            else if (!above50 && ma50 < ma200 && !rising) trend = 'downtrend'
            else if (above50 && ma50 > ma200)            trend = 'up_mixed'
            else if (!above50 && ma50 < ma200)           trend = 'down_mixed'
          } else {
            if (above50 && rising)  trend = 'uptrend'
            else if (!above50 && !rising) trend = 'downtrend'
          }
        }

        // Signal logic
        // SELL: buyers exhausted in uptrend/neutral — price likely to pull back
        // BUY:  sellers exhausted in downtrend — price likely to bounce
        const isSell = (trend === 'uptrend' || trend === 'up_mixed' || trend === 'neutral') && largeBuyCount >= minCount
        const isBuy  = (trend === 'downtrend' || trend === 'down_mixed') && largeSellCount >= minCount

        if (!isBuy && !isSell) return null

        return {
          sym,
          signal: isBuy && isSell ? 'BOTH' : isBuy ? 'BUY' : 'SELL',
          trend,
          largeSellCount,
          largeBuyCount,
          price: parseFloat(price.toFixed(2)),
          ma50: ma50 ? parseFloat(ma50.toFixed(2)) : null,
          ma200: ma200 ? parseFloat(ma200.toFixed(2)) : null,
          slope: slope ? parseFloat(slope.toFixed(3)) : null,
        }
      } catch (_) {
        return null
      }
    }

    // Process in batches of 8 with a small delay between batches
    const BATCH = 8
    for (let i = 0; i < tickers.length && screenerRunning; i += BATCH) {
      const batch = tickers.slice(i, i + BATCH)
      const results = await Promise.all(batch.map(analyseTicker))
      processed += batch.length
      results.forEach(r => { if (r) socket.emit('screener-hit', r) })
      socket.emit('screener-progress', { processed, total: tickers.length })
      if (i + BATCH < tickers.length) await new Promise(r => setTimeout(r, 150))
    }

    socket.emit('screener-done', { total: tickers.length, processed })
    screenerRunning = false
    console.log(`✅ Screener complete: ${processed}/${tickers.length} tickers`)
  })

  socket.on('stop-screener', () => { screenerRunning = false })

  // Get latest saved trades
  socket.on('get-latest-trades', async () => {
    console.log(`📥 Received get-latest-trades request (user: ${user.userId})`)
    try {
      const { trades, uploadDate } = databaseService.getLatestTrades(user.userId)

      if (trades.length > 0) {
        console.log(`✓ Found ${trades.length} trades from ${uploadDate}`)

        // Get unique stock symbols
        const allSymbols = [...new Set(trades.map(t => t.symbol))]
        const stockSymbols = allSymbols.filter(s => {
          return !s.includes(' ') && !s.includes('Put') && !s.includes('Call')
        })

        // Fetch historical prices for the upload date
        console.log(`📅 Fetching historical prices for ${uploadDate}...`)
        const historicalPrices = await priceService.getPricesForDate(stockSymbols, uploadDate)
        console.log(`✓ Fetched historical prices for ${Object.keys(historicalPrices).length} symbols`)

        // Calculate P&L using historical prices
        const pnlData = calculatePnL(trades, historicalPrices, true, null, uploadDate, [])

        // Get price benchmarks for each position
        const pnlDataWithBenchmarks = pnlData.map(position => {
          const benchmarks = databaseService.getPriceBenchmarks(position.symbol, position.currentPrice, 0.05)
          return {
            ...position,
            benchmarks
          }
        })

        // Enrich with Made Up Ground - calculate from the uploadDate being viewed
        console.log('🔍 [get-latest-trades] Checking for Made Up Ground enrichment')
        console.log(`   Viewing date: ${uploadDate}`)

        // Calculate week ago date from the uploadDate, not from most recent snapshot
        const [year, month, day] = uploadDate.split('-').map(Number)
        const viewingDate = new Date(year, month - 1, day)
        viewingDate.setDate(viewingDate.getDate() - 7)
        const weekAgoYear = viewingDate.getFullYear()
        const weekAgoMonth = String(viewingDate.getMonth() + 1).padStart(2, '0')
        const weekAgoDay = String(viewingDate.getDate()).padStart(2, '0')
        const weekAgoDate = `${weekAgoYear}-${weekAgoMonth}-${weekAgoDay}`

        console.log(`   Calculated week ago: ${weekAgoDate}`)
        const weekAgoSnapshot = databaseService.getPnLSnapshot(weekAgoDate, user.userId)
        console.log(`   Week ago snapshot: ${weekAgoSnapshot.length} records from ${weekAgoDate}`)

        let enrichedPnlData = pnlDataWithBenchmarks
        if (weekAgoSnapshot.length > 0) {
          enrichedPnlData = enrichWithMadeUpGround(pnlDataWithBenchmarks, weekAgoSnapshot)
          const sample = enrichedPnlData[0]
          console.log(`   ✅ After enrichment - Sample: ${sample?.symbol} madeUpGround=${sample?.madeUpGround}`)
        } else {
          console.log(`   ⚠️ Skipping enrichment - no snapshot for ${weekAgoDate}`)
        }

        // All deposits and income across uploads — the latest upload only
        // holds what was new in it.
        const deposits = databaseService.getAllDepositsForUser(user.userId)
        const totalPrincipal = deposits.reduce((sum, d) => sum + (d.amount || 0), 0)
        const dividendsAndInterest = databaseService.getDividendsAndInterestForUser(user.userId)

        socket.emit('latest-trades-result', {
          success: true,
          trades,
          uploadDate,
          deposits,
          totalPrincipal,
          dividendsAndInterest,
          currentPrices: historicalPrices,
          pnlData: enrichedPnlData,
          madeUpGroundDate: weekAgoDate
        })
      } else {
        console.log(`ℹ️  No saved trades found`)
        socket.emit('latest-trades-result', {
          success: true,
          trades: [],
          uploadDate: null,
          deposits: [],
          totalPrincipal: 0
        })
      }
    } catch (error) {
      console.error(`❌ Error getting latest trades:`, error)
      socket.emit('latest-trades-error', { error: error.message })
    }
  })

  // Get all upload dates
  socket.on('get-upload-dates', async () => {
    console.log(`📅 Received get-upload-dates request (user: ${user.userId})`)
    try {
      const dates = databaseService.getUploadDates(user.userId)
      socket.emit('upload-dates-result', { dates })
    } catch (error) {
      console.error(`❌ Error getting upload dates:`, error)
      socket.emit('upload-dates-error', { error: error.message })
    }
  })

  // Manually trigger signal performance analysis
  socket.on('analyze-signal-performance', async () => {
    console.log(`📊 Received analyze-signal-performance request`)
    try {
      const performance = databaseService.analyzeSignalPerformance()
      const accuracy = databaseService.getSignalAccuracy()

      socket.emit('signal-performance-result', {
        success: true,
        performance,
        accuracy,
        message: `Analyzed ${performance.length} signal data points`
      })

      console.log(`✅ Signal performance analysis complete: ${performance.length} data points`)
    } catch (error) {
      console.error(`❌ Error analyzing signal performance:`, error)
      socket.emit('signal-performance-error', { error: error.message })
    }
  })

  // Load trades for a specific date
  socket.on('load-trades', async ({ uploadDate }) => {
    console.log(`📂 Received load-trades request for: ${uploadDate} (user: ${user.userId})`)
    try {
      const trades = databaseService.getTrades(uploadDate, user.userId)

      // Get unique stock symbols
      const allSymbols = [...new Set(trades.map(t => t.symbol))]
      const stockSymbols = allSymbols.filter(s => {
        return !s.includes(' ') && !s.includes('Put') && !s.includes('Call')
      })

      // Fetch historical prices for the upload date
      console.log(`📅 Fetching historical prices for ${uploadDate}...`)
      const historicalPrices = await priceService.getPricesForDate(stockSymbols, uploadDate)
      console.log(`✓ Fetched historical prices for ${Object.keys(historicalPrices).length} symbols`)
      // Log sample prices for debugging
      const sampleSymbols = Object.keys(historicalPrices).slice(0, 3)
      sampleSymbols.forEach(sym => {
        console.log(`  ${sym}: $${historicalPrices[sym]}`)
      })

      // Calculate P&L using historical prices
      const pnlData = calculatePnL(trades, historicalPrices, true, null, uploadDate, [])

      // Get price benchmarks for each position
      const pnlDataWithBenchmarks = pnlData.map(position => {
        const benchmarks = databaseService.getPriceBenchmarks(position.symbol, position.currentPrice, 0.05)

        // Debug: Log if this position has options with expired ones
        if (position.options && position.options.length > 0) {
          const expiredOpts = position.options.filter(opt => opt.avgCost?.position === 0)
          if (expiredOpts.length > 0) {
            console.log(`📍 ${position.symbol} has ${expiredOpts.length} expired options (position=0):`)
            expiredOpts.forEach(opt => console.log(`   - ${opt.symbol}: position=${opt.avgCost?.position}`))
          }
        }

        return {
          ...position,
          benchmarks
        }
      })

      const deposits = databaseService.getDeposits(uploadDate, user.userId)
      const totalPrincipal = databaseService.getTotalPrincipal(uploadDate, user.userId)

      // Store session data so client receives auto-updates
      clientSessions.set(socket.id, {
        userId: user.userId,
        trades,
        deposits,
        totalPrincipal,
        dividendsAndInterest: [], // TODO: Load from database
        stockSymbols,
        splitAdjustments: {},
        manualPrices: {},
        lastActivity: Date.now()
      })
      console.log(`✅ Created session for ${socket.id.substring(0, 8)} with ${trades.length} trades`)

      console.log(`📤 Sending ${pnlDataWithBenchmarks.length} positions to client (load-trades)`)
      console.log(`   Positions: ${pnlDataWithBenchmarks.map(p => p.symbol).join(', ')}`)

      socket.emit('trades-loaded', {
        success: true,
        uploadDate,
        trades,
        deposits,
        totalPrincipal,
        currentPrices: historicalPrices,
        pnlData: pnlDataWithBenchmarks
      })
    } catch (error) {
      console.error(`❌ Error loading trades:`, error)
      socket.emit('trades-loaded', { success: false, error: error.message })
    }
  })

  // Clear all saved data for THIS user only
  socket.on('clear-database', () => {
    console.log(`🗑️  Received clear-database request (user: ${user.userId})`)
    try {
      databaseService.clearAllData(user.userId)
      socket.emit('database-cleared', { success: true })
    } catch (error) {
      console.error(`❌ Error clearing database:`, error)
      socket.emit('database-cleared', { success: false, error: error.message })
    }
  })

  // Delete snapshot for a specific date (manual admin function)
  socket.on('delete-snapshot', ({ date }) => {
    console.log(`🗑️ Received delete-snapshot request for ${date} (user: ${user.userId})`)
    try {
      const deletedCount = databaseService.deletePnLSnapshot(date, user.userId)
      console.log(`✅ Deleted ${deletedCount} snapshot records for ${date}`)
      socket.emit('snapshot-deleted', { success: true, date, deletedCount })
    } catch (error) {
      console.error(`❌ Error deleting snapshot:`, error)
      socket.emit('snapshot-deleted', { success: false, error: error.message })
    }
  })

  // Clear all P&L snapshots (admin function)
  socket.on('clear-all-snapshots', () => {
    console.log(`🗑️ Received clear-all-snapshots request (user: ${user.userId})`)
    try {
      const deletedCount = databaseService.clearAllSnapshots(user.userId)
      console.log(`✅ Cleared all snapshots (${deletedCount} records)`)
      socket.emit('snapshots-cleared', { success: true, deletedCount })
    } catch (error) {
      console.error(`❌ Error clearing snapshots:`, error)
      socket.emit('snapshots-cleared', { success: false, error: error.message })
    }
  })

  // Get daily P&L history for charting
  socket.on('get-daily-pnl', () => {
    console.log(`📊 Received get-daily-pnl request (user: ${user.userId})`)
    try {
      const dailyPnL = databaseService.getDailyPnLHistory(user.userId)
      console.log(`✅ Sending ${dailyPnL.length} days of P&L history`)

      // Debug: Show what dates we have snapshots for
      const dates = databaseService.getSnapshotDates(user.userId)
      console.log(`📅 Available snapshot dates: ${dates.join(', ')}`)

      socket.emit('daily-pnl-result', { success: true, data: dailyPnL })
    } catch (error) {
      console.error(`❌ Error getting daily P&L:`, error)
      socket.emit('daily-pnl-error', { error: error.message })
    }
  })

  // Get symbol-specific daily P&L with price
  socket.on('get-symbol-pnl', ({ symbol }) => {
    console.log(`📊 Received get-symbol-pnl request for ${symbol} (user: ${user.userId})`)
    try {
      const symbolPnL = databaseService.getSymbolDailyPnL(symbol, user.userId)
      console.log(`✅ Sending ${symbolPnL.length} days of P&L for ${symbol}`)
      socket.emit('symbol-pnl-result', { success: true, symbol, data: symbolPnL })
    } catch (error) {
      console.error(`❌ Error getting symbol P&L:`, error)
      socket.emit('symbol-pnl-error', { error: error.message })
    }
  })

  // Get list of symbols with snapshot data
  socket.on('get-symbols-list', () => {
    console.log(`📋 Received get-symbols-list request (user: ${user.userId})`)
    try {
      const symbols = databaseService.getSymbolsWithSnapshots(user.userId)
      console.log(`✅ Sending ${symbols.length} symbols`)
      socket.emit('symbols-list-result', { success: true, data: symbols })
    } catch (error) {
      console.error(`❌ Error getting symbols list:`, error)
      socket.emit('symbols-list-error', { error: error.message })
    }
  })

  // Backfill missing daily PNL snapshots from trade history
  socket.on('backfill-snapshots', async () => {
    console.log(`🔄 Received backfill-snapshots request (user: ${user.userId})`)
    try {
      const missingDates = databaseService.getMissingSnapshotDates(user.userId)

      if (missingDates.length === 0) {
        console.log('✅ No missing dates to backfill')
        socket.emit('backfill-complete', {
          success: true,
          message: 'No missing dates to backfill',
          backfilledCount: 0
        })
        return
      }

      console.log(`📅 Found ${missingDates.length} missing dates to backfill`)

      let backfilledCount = 0
      for (const targetDate of missingDates) {
        try {
          // Get all trades that were active on this date
          const allTrades = databaseService.getTradesActiveOnDate(targetDate, user.userId)

          if (allTrades.length === 0) {
            console.log(`⚠️  No trades found for ${targetDate}, skipping`)
            continue
          }

          // Get unique stock symbols (filter out options)
          const stockSymbols = [...new Set(
            allTrades
              .filter(t => !t.symbol.includes(' ') && !t.symbol.includes('Put') && !t.symbol.includes('Call'))
              .map(t => t.symbol)
          )]

          if (stockSymbols.length === 0) {
            console.log(`⚠️  No stock symbols for ${targetDate}, skipping`)
            continue
          }

          // Fetch historical prices for this date
          console.log(`📈 Fetching prices for ${stockSymbols.length} symbols on ${targetDate}...`)
          const historicalPrices = await priceService.getPricesForDate(stockSymbols, targetDate)

          // Get deposits for calculating total principal
          const deposits = databaseService.getDeposits(targetDate, user.userId) || []
          const totalPrincipal = deposits.reduce((sum, d) => sum + (d.amount || 0), 0)

          // Calculate P&L using historical prices
          const pnlData = calculatePnL(allTrades, historicalPrices, true, null, targetDate, [])

          // Save this backfilled snapshot
          databaseService.savePnLSnapshot(targetDate, pnlData, user.userId)

          backfilledCount++
          console.log(`✓ Backfilled snapshot for ${targetDate} (${backfilledCount}/${missingDates.length})`)

          // Emit progress update
          socket.emit('backfill-progress', {
            date: targetDate,
            current: backfilledCount,
            total: missingDates.length
          })

          // Small delay to avoid overwhelming the API
          await new Promise(resolve => setTimeout(resolve, 500))
        } catch (error) {
          console.error(`❌ Error backfilling ${targetDate}:`, error.message)
          // Continue with next date even if one fails
        }
      }

      console.log(`✅ Backfill complete: ${backfilledCount}/${missingDates.length} snapshots created`)
      socket.emit('backfill-complete', {
        success: true,
        message: `Successfully backfilled ${backfilledCount} snapshots`,
        backfilledCount,
        total: missingDates.length
      })
    } catch (error) {
      console.error(`❌ Error during backfill:`, error)
      socket.emit('backfill-complete', {
        success: false,
        error: error.message
      })
    }
  })

  // Get support/resistance levels for a symbol
  socket.on('get-support-resistance', async ({ symbol }) => {
    console.log(`🎯 Received request for support/resistance levels: ${symbol}`)
    try {
      const levels = await supportResistanceService.getSupportResistanceLevels(symbol)

      // Save to database
      if (levels.length > 0) {
        databaseService.saveSupportResistanceLevels(levels)
      }

      socket.emit('support-resistance-result', {
        success: true,
        symbol,
        levels,
        timestamp: Date.now()
      })
    } catch (error) {
      console.error(`❌ Error getting support/resistance for ${symbol}:`, error)
      socket.emit('support-resistance-result', {
        success: false,
        error: error.message
      })
    }
  })

  // Get support/resistance levels for multiple symbols
  socket.on('get-support-resistance-multi', async ({ symbols }) => {
    console.log(`🎯 Received request for support/resistance levels: ${symbols.join(', ')}`)
    try {
      const results = await supportResistanceService.getSupportResistanceForSymbols(symbols)

      // Save all levels to database
      const allLevels = Object.values(results).flat()
      if (allLevels.length > 0) {
        databaseService.saveSupportResistanceLevels(allLevels)
      }

      socket.emit('support-resistance-multi-result', {
        success: true,
        results,
        timestamp: Date.now()
      })
    } catch (error) {
      console.error(`❌ Error getting support/resistance:`, error)
      socket.emit('support-resistance-multi-result', {
        success: false,
        error: error.message
      })
    }
  })

  // Update support/resistance configuration
  socket.on('update-level2-config', ({ config }) => {
    console.log(`⚙️  Updating support/resistance configuration`)
    try {
      supportResistanceService.updateConfig(config)
      socket.emit('level2-config-updated', {
        success: true,
        config: supportResistanceService.config
      })
    } catch (error) {
      console.error(`❌ Error updating support/resistance config:`, error)
      socket.emit('level2-config-updated', {
        success: false,
        error: error.message
      })
    }
  })

  // Check resistance alerts for symbols
  socket.on('check-resistance-alerts', async ({ symbols, currentPrices }) => {
    console.log(`🚨 Checking resistance alerts for ${symbols.length} symbols`)
    try {
      const alerts = await supportResistanceService.checkResistanceAlerts(symbols, currentPrices || {})
      socket.emit('resistance-alerts-result', {
        success: true,
        alerts,
        timestamp: Date.now()
      })
    } catch (error) {
      console.error(`❌ Error checking resistance alerts:`, error)
      socket.emit('resistance-alerts-result', {
        success: false,
        error: error.message
      })
    }
  })

  // Check EMA crossovers for symbols
  socket.on('check-ema-crossovers', async ({ symbols }) => {
    console.log(`📊 Checking EMA crossovers for ${symbols.length} symbols`)
    try {
      const alerts = await emaAlertService.checkEMACrossovers(symbols)
      socket.emit('ema-crossovers-result', {
        success: true,
        alerts,
        timestamp: Date.now()
      })
    } catch (error) {
      console.error(`❌ Error checking EMA crossovers:`, error)
      socket.emit('ema-crossovers-result', {
        success: false,
        error: error.message
      })
    }
  })
})

// Helper function to apply split adjustments
function applysplits(trades, splits) {
  return trades.map(trade => {
    if (splits[trade.symbol]) {
      const ratio = splits[trade.symbol]
      return {
        ...trade,
        price: trade.price / ratio
      }
    }
    return trade
  })
}

// Helper function to enrich P&L data with Made Up Ground calculation
// Formula: (today real PNL - 1 week ago real pnl) - (1 week ago quantity * (today price - 1 week ago price))
function enrichWithMadeUpGround(currentPnL, weekAgoSnapshot) {
  console.log(`🔍 enrichWithMadeUpGround: Processing ${currentPnL.length} positions with ${weekAgoSnapshot.length} week-ago snapshots`)

  // Create a map of week-ago data by symbol for quick lookup
  const weekAgoMap = {}
  weekAgoSnapshot.forEach(snap => {
    weekAgoMap[snap.symbol] = snap
  })

  // Enrich each current P&L entry with Made Up Ground
  let enrichedCount = 0
  const result = currentPnL.map(position => {
    const weekAgo = weekAgoMap[position.symbol]

    if (!weekAgo) {
      // No historical data for this symbol - might be a new position
      return {
        ...position,
        madeUpGround: null,
        madeUpGroundAvailable: false
      }
    }

    enrichedCount++

    // Calculate Made Up Ground
    // (today real PNL - 1 week ago real pnl) - (1 week ago quantity * (today price - 1 week ago price))
    const todayRealPnL = position.real?.realizedPnL || 0
    const weekAgoRealPnL = weekAgo.realized_pnl || 0
    const weekAgoQuantity = weekAgo.position || 0
    const todayPrice = position.currentPrice || 0
    const weekAgoPrice = weekAgo.current_price || 0

    const pnlChange = todayRealPnL - weekAgoRealPnL
    const priceMovementEffect = weekAgoQuantity * (todayPrice - weekAgoPrice)
    const madeUpGround = pnlChange - priceMovementEffect

    // Debug first symbol to see actual values
    if (enrichedCount === 1) {
      console.log(`   📊 Sample calculation for ${position.symbol}:`)
      console.log(`      Today real P&L: ${todayRealPnL}, Week ago real P&L: ${weekAgoRealPnL}`)
      console.log(`      P&L change: ${pnlChange}`)
      console.log(`      Week ago position: ${weekAgoQuantity}, Today price: ${todayPrice}, Week ago price: ${weekAgoPrice}`)
      console.log(`      Price movement effect: ${priceMovementEffect}`)
      console.log(`      Made Up Ground: ${madeUpGround}`)
    }

    return {
      ...position,
      madeUpGround: Number.isFinite(madeUpGround) ? madeUpGround : null,
      madeUpGroundAvailable: true,
      weekAgoData: {
        realizedPnL: weekAgoRealPnL,
        position: weekAgoQuantity,
        price: weekAgoPrice
      }
    }
  })

  console.log(`✅ Enriched ${enrichedCount} positions with Made Up Ground data`)
  return result
}

// Background job: Update prices every minute and broadcast to clients
// TEMPORARILY DISABLED: Causing SIGTERM crashes - investigating
let recordingCounter = 0
/*
setInterval(async () => {
  console.log('🔄 Price update job starting...')
  try {
    const updatedPrices = await priceService.refreshPrices()
    console.log('✅ refreshPrices completed')
    recordingCounter++

    // Every 5 minutes, record prices and signals to database
    const shouldRecord = recordingCounter % 5 === 0
    if (shouldRecord && trackedSymbols.size > 0) {
      console.log(`📊 Recording prices and signals for ${trackedSymbols.size} symbols...`)

      // Record prices
      try {
        databaseService.recordPrices(updatedPrices)
      } catch (err) {
        console.error(`❌ Error recording prices:`, err.message)
      }

      // Fetch and record signals for all tracked symbols
      const signalsToRecord = []
      for (const symbol of trackedSymbols) {
        try {
          const signal = await signalService.getSignal(symbol)
          if (signal) {
            signalsToRecord.push(signal)
          }
        } catch (err) {
          console.error(`❌ Error fetching signal for ${symbol}:`, err.message)
        }
      }

      if (signalsToRecord.length > 0) {
        try {
          databaseService.recordSignals(signalsToRecord)
          console.log(`✅ Recorded ${signalsToRecord.length} signals`)
        } catch (err) {
          console.error(`❌ Error recording signals:`, err.message)
        }
      }

      // Analyze signal performance (every 5 minutes)
      try {
        databaseService.analyzeSignalPerformance()
      } catch (err) {
        console.error(`❌ Error analyzing signal performance:`, err.message)
      }
    }

    // Broadcast price updates to all clients
    console.log(`🔄 Starting price update broadcast to ${clientSessions.size} client(s)...`)

    let successCount = 0
    let skipCount = 0

    // Fetch 1-week-ago snapshot for Made Up Ground calculation (once for all clients)
    console.log('🔍 Background job: Checking for Made Up Ground data')
    let weekAgoDate = null
    let weekAgoSnapshot = []
    try {
      const result = databaseService.getPnLSnapshotFromDaysAgo(7)
      if (result && result.data) {
        weekAgoDate = result.date
        weekAgoSnapshot = result.data
        console.log(`   Week ago snapshot: ${weekAgoSnapshot.length} records from ${weekAgoDate || 'null'}`)
      } else {
        console.log(`   No week-ago snapshot available`)
      }
    } catch (err) {
      console.error(`   ❌ Error fetching week-ago snapshot:`, err.message)
    }

    for (const [socketId, session] of clientSessions.entries()) {
      const socket = io.sockets.sockets.get(socketId)
      if (!socket) {
        console.log(`  ⏭️  Socket ${socketId.substring(0, 8)} not found`)
        skipCount++
        continue
      }

      if (!session.trades || session.trades.length === 0) {
        console.log(`  ⏭️  Socket ${socketId.substring(0, 8)} has no trades, skipping`)
        skipCount++
        continue
      }

      try {
        // Merge with manual prices
        const prices = { ...updatedPrices, ...session.manualPrices }

        // Recalculate P&L with new prices
        const adjustedTrades = applysplits(session.trades, session.splitAdjustments)
        let pnlData = calculatePnL(adjustedTrades, prices, true, null, null, session.dividendsAndInterest || [])

        // Enrich with Made Up Ground if we have historical data
        console.log(`  🔍 About to check enrichment: weekAgoSnapshot.length = ${weekAgoSnapshot.length}`)
        if (weekAgoSnapshot.length > 0) {
          try {
            console.log(`  ✅ Calling enrichWithMadeUpGround with ${pnlData.length} positions`)
            pnlData = enrichWithMadeUpGround(pnlData, weekAgoSnapshot)
          } catch (enrichErr) {
            console.error(`  ❌ Error enriching with Made Up Ground:`, enrichErr.message)
          }
        } else {
          console.log(`  ❌ Skipping enrichment: no week-ago data`)
        }

        socket.emit('price-update', {
          currentPrices: prices,
          pnlData,
          timestamp: new Date(),
          madeUpGroundDate: weekAgoDate
        })

        console.log(`  ✅ Sent update to ${socketId.substring(0, 8)} (${session.trades.length} trades, ${pnlData.length} positions)`)
        successCount++
      } catch (err) {
        console.error(`  ❌ Error broadcasting to ${socketId.substring(0, 8)}:`, err.message)
        skipCount++
      }
    }

    console.log(`📡 Price update complete: ${successCount} sent, ${skipCount} skipped`)

    // Save snapshot only if there's an active session viewing the data
    // Don't create snapshots for dates without actual CSV uploads
    try {
      console.log('📸 Checking for active sessions to save snapshot...')
      const firstSession = Array.from(clientSessions.values()).find(s => s.trades && s.trades.length > 0)

      if (firstSession) {
        // Only save snapshots when someone is actively viewing their portfolio
        const todayDate = new Date().toISOString().split('T')[0]
        console.log(`📊 Active session detected, updating snapshot for ${todayDate} (user: ${firstSession.userId})`)
        const prices = { ...updatedPrices, ...firstSession.manualPrices }
        const adjustedTrades = applysplits(firstSession.trades, firstSession.splitAdjustments)
        const pnlData = calculatePnL(adjustedTrades, prices, true, null, null, firstSession.dividendsAndInterest || [])

        databaseService.savePnLSnapshot(todayDate, pnlData, firstSession.userId)
        console.log('✅ Snapshot saved successfully')
      } else {
        console.log('ℹ️  No active sessions - skipping snapshot')
      }
      // No active sessions - don't create snapshots for dates without CSV uploads
    } catch (error) {
      console.error('❌ Error saving snapshot:', error.message)
      console.error('Stack:', error.stack)
    }

    console.log('✅ Price update job completed successfully')
  } catch (error) {
    console.error('❌ FATAL: Error in price update job:', error.message)
    console.error('Stack:', error.stack)
    // Log but don't crash - the global handlers will catch it
  }
}, 60000) // Every 1 minute
*/

console.log('ℹ️  Price update background job is DISABLED - investigating crashes')

// Daily database cleanup (runs at 3 AM)
const scheduleCleanup = () => {
  try {
    const now = new Date()
    const next3AM = new Date(now)
    next3AM.setHours(3, 0, 0, 0)

    if (next3AM <= now) {
      next3AM.setDate(next3AM.getDate() + 1)
    }

    const timeUntilCleanup = next3AM.getTime() - now.getTime()

    setTimeout(() => {
      try {
        console.log('🧹 Running daily database cleanup...')
        databaseService.cleanup()
        console.log('✅ Daily database cleanup complete')
        scheduleCleanup() // Schedule next cleanup
      } catch (error) {
        console.error('❌ Error in daily database cleanup:', error.message)
        console.error('Stack:', error.stack)
        // Still schedule next cleanup even if this one failed
        scheduleCleanup()
      }
    }, timeUntilCleanup)

    console.log(`📅 Next database cleanup scheduled for ${next3AM.toLocaleString()}`)
  } catch (error) {
    console.error('❌ Error scheduling database cleanup:', error.message)
    console.error('Stack:', error.stack)
  }
}
scheduleCleanup()

// REST API endpoints (optional, for HTTP access)
app.get('/', (req, res) => {
  res.json({
    name: 'Robinhood P&L Tracker Server',
    status: 'running',
    version: '2.0.0',
    endpoints: {
      health: '/health',
      prices: '/prices?symbols=AAPL,GOOGL',
      trackedSymbols: '/api/tracked-symbols',
      signalAccuracy: '/api/signal-accuracy?symbol=AAPL&hours=168',
      signals: '/api/signals/:symbol?limit=50',
      priceHistory: '/api/prices/:symbol?limit=288'
    }
  })
})

app.get('/health', (req, res) => {
  try {
    const healthData = {
      status: 'healthy',
      timestamp: new Date().toISOString(),
      clients: clientSessions.size,
      trackedSymbols: priceService.getTrackedSymbols().length,
      recordingSymbols: trackedSymbols.size,
      uptime: process.uptime(),
      memory: {
        used: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
        total: Math.round(process.memoryUsage().heapTotal / 1024 / 1024),
        rss: Math.round(process.memoryUsage().rss / 1024 / 1024)
      }
    }
    console.log(`✅ Health check: ${healthData.status}, uptime: ${Math.round(healthData.uptime)}s, memory: ${healthData.memory.used}MB`)
    res.json(healthData)
  } catch (error) {
    console.error('❌ Error in health endpoint:', error.message)
    res.status(500).json({
      status: 'error',
      error: error.message
    })
  }
})

// Authentication endpoints
app.post('/api/auth/signup', async (req, res) => {
  try {
    const { username, password, email } = req.body
    const user = await authService.createUser(username, password, email)
    res.json({ success: true, user })
  } catch (error) {
    res.status(400).json({ success: false, error: error.message })
  }
})

app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body
    const result = await authService.login(username, password)

    // Set session cookie (httpOnly for security). `secure` in production so the
    // cookie is only sent over HTTPS (Railway serves HTTPS).
    res.cookie('session_token', result.sessionToken, {
      httpOnly: true,
      maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production'
    })

    res.json({ success: true, user: { ...result.user, userId: result.user.id } })
  } catch (error) {
    res.status(401).json({ success: false, error: error.message })
  }
})

app.post('/api/auth/logout', (req, res) => {
  try {
    const sessionToken = req.cookies.session_token
    if (sessionToken) {
      authService.logout(sessionToken)
      res.clearCookie('session_token')
    }
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})


app.get('/api/auth/me', (req, res) => {
  try {
    const sessionToken = req.cookies.session_token
    const user = authService.verifySession(sessionToken)

    if (user) {
      res.json({ success: true, user })
    } else {
      res.status(401).json({ success: false, error: 'Not authenticated' })
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})

// Middleware to require authentication for protected routes.
// Verifies the httpOnly session cookie and attaches { userId, username, email }.
const requireAuth = (req, res, next) => {
  const user = authService.verifySession(req.cookies?.session_token)
  if (!user) {
    return res.status(401).json({ success: false, error: 'Not authenticated' })
  }
  req.user = user
  next()
}

/**
 * GET /api/whoami — which account is this, and did its import land?
 *
 * "I uploaded the file and see nothing" has too many candidate causes to
 * diagnose by reading code: the upload may not have reached the server, may
 * have been written under another account, or may be there and filtered out of
 * view. Nothing on screen distinguished those, so this answers the first two
 * directly — your user id, and what is actually stored against it.
 */
app.get('/api/whoami', requireAuth, (req, res) => {
  try {
    const userId = req.user.userId
    res.json({
      success: true,
      userId,
      username: req.user.username,
      stored: databaseService.getRowCountsForUser(userId),
    })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// Debug endpoint to test Polygon connection and open option positions
app.get('/api/debug/polygon-options', requireAuth, async (req, res) => {
  try {
    const polygonKey = process.env.POLYGON_API_KEY || 'YOUR_API_KEY_HERE'
    const keyPreview = polygonKey.slice(0, 6) + '...'
    const openOpts = databaseService.getOpenOptionPositions(req.user.userId)

    const results = []
    for (const pos of openOpts) {
      const polygonTicker = toPolygonTicker(pos.symbol)
      const parsed = parseOptionDescription(pos.symbol)
      let polygonResult = null
      let error = null
      if (polygonTicker && parsed) {
        try {
          const url = `https://api.polygon.io/v3/snapshot/options/${parsed.ticker}/${polygonTicker}`
          const resp = await axios.get(url, { params: { apiKey: polygonKey }, timeout: 8000 })
          polygonResult = resp.data
        } catch (e) {
          error = e.message
        }
      }
      results.push({ symbol: pos.symbol, polygonTicker, net_long: pos.net_long, net_short: pos.net_short, polygonResult, error })
    }

    res.json({ success: true, keyPreview, openPositionCount: openOpts.length, results })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// What-If analysis: compare hold-to-expiry vs actual P&L for a week's original opens
// Optional ?week=YYYY-MM-DD to analyze a historical week (uses DB outcomes instead of Polygon)
app.get('/api/whatif', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const today = new Date().toISOString().slice(0, 10)

    // Determine which week to analyze
    const weekParam = req.query.week || null
    let mondayStr, nextMondayStr

    if (weekParam) {
      mondayStr = weekParam
      const next = new Date(weekParam + 'T12:00:00')
      next.setDate(next.getDate() + 7)
      nextMondayStr = next.toISOString().slice(0, 10)
    } else {
      const now = new Date()
      const dow = now.getDay()
      const monday = new Date(now)
      monday.setDate(now.getDate() - (dow === 0 ? 6 : dow - 1))
      monday.setHours(0, 0, 0, 0)
      mondayStr = monday.toISOString().slice(0, 10)
      nextMondayStr = null
    }

    const isHistorical = weekParam !== null

    // Pull all option trades for the target week
    const weekTrades = databaseService.getOptionTradesForWeek(userId, mondayStr, nextMondayStr)

    // Group by contract symbol — track opens and closes separately
    const contractMap = {}
    weekTrades.forEach(t => {
      const tc = (t.trans_code || '').toUpperCase()
      if (!['BTO', 'STO', 'BTC', 'STC', 'OEXP', 'OASGN', 'OEXC', 'OEXCS'].includes(tc)) return
      const symbol = t.symbol
      if (!symbol) return
      const isClosing = ['BTC', 'STC', 'OEXP', 'OASGN', 'OEXC', 'OEXCS'].includes(tc)
      const isExpiry = ['OEXP', 'OASGN', 'OEXC', 'OEXCS'].includes(tc)
      const cashFlow = t.is_buy ? -(t.amount || 0) : (t.amount || 0)
      const contracts = Math.abs(t.quantity || 1)

      if (!contractMap[symbol]) {
        contractMap[symbol] = { symbol, parsed: parseOptionDescription(symbol), opens: [], closes: [], expired: false }
      }
      const cm = contractMap[symbol]
      if (isClosing) {
        cm.closes.push({ contracts, cashFlow, tc, isExpiry })
        if (isExpiry) cm.expired = true
      } else {
        cm.opens.push({ contracts, cashFlow, price: t.price || 0, date: t.trans_date })
      }
    })

    const polygonKey = process.env.POLYGON_API_KEY || ''
    const results = []

    for (const cm of Object.values(contractMap)) {
      if (!cm.parsed || cm.opens.length === 0) continue
      const expiry = `${cm.parsed.year}-${cm.parsed.month}-${cm.parsed.day}`
      const isExpired = cm.expired || expiry < today

      const totalOpenContracts = cm.opens.reduce((s, o) => s + o.contracts, 0)
      const totalOpenPremium = cm.opens.reduce((s, o) => s + o.cashFlow, 0) // + for STO (received), - for BTO (paid)
      const isShort = totalOpenPremium >= 0
      const avgOpenPrice = totalOpenContracts > 0 ? Math.abs(totalOpenPremium) / totalOpenContracts : 0

      // Contracts closed early (BTC/STC, not expiry)
      const earlyClosedContracts = cm.closes.filter(c => !c.isExpiry).reduce((s, c) => s + c.contracts, 0)
      const stillOpenContracts = Math.max(0, totalOpenContracts - cm.closes.reduce((s, c) => s + c.contracts, 0))

      // Determine the current mark price for the "hold" scenario
      let currentMark = 0
      let outcomeCode = null
      if (!isExpired) {
        if (isHistorical) {
          // For historical weeks: look up the eventual OEXP/OASGN/OEXC/OEXCS outcome in the DB
          const outcome = databaseService.getContractOutcome(userId, cm.symbol)
          if (outcome) {
            outcomeCode = (outcome.trans_code || '').toUpperCase()
            if (['OASGN', 'OEXC', 'OEXCS'].includes(outcomeCode) && cm.parsed.strike) {
              // Assigned/exercised: compute intrinsic value from stock price on that date
              try {
                const stockPrice = await priceService.getPriceForDate(cm.parsed.ticker, outcome.trans_date)
                const strike = cm.parsed.strike
                currentMark = cm.parsed.type === 'call'
                  ? Math.max(0, stockPrice - strike)
                  : Math.max(0, strike - stockPrice)
              } catch (e) { currentMark = 0 }
            }
            // OEXP → currentMark stays 0 (expired worthless)
          }
        } else if (polygonKey) {
          // For current week: fetch live mark from Polygon
          const polygonTicker = toPolygonTicker(cm.symbol)
          if (polygonTicker) {
            try {
              const url = `https://api.polygon.io/v3/snapshot/options/${cm.parsed.ticker}/${polygonTicker}`
              const resp = await axios.get(url, { params: { apiKey: polygonKey }, timeout: 5000 })
              const snap = resp.data?.results
              if (snap) {
                const mid = snap.last_quote?.midpoint ||
                  (snap.last_quote?.bid && snap.last_quote?.ask
                    ? (snap.last_quote.bid + snap.last_quote.ask) / 2 : 0)
                const fallback = snap.day?.close || snap.last_trade?.price || 0
                currentMark = Math.max(mid || 0, fallback || 0) || mid || fallback || 0
              }
            } catch (e) { /* ignore */ }
          }
        }
      }

      // Hold P&L: what if they held ALL originally opened contracts from open to now
      const holdPnl = isShort
        ? Math.round((totalOpenPremium - currentMark * totalOpenContracts * 100) * 100) / 100
        : Math.round((currentMark * totalOpenContracts * 100 + totalOpenPremium) * 100) / 100  // totalOpenPremium is negative for BTO

      // Actual cash-flow P&L: net of all open + close premiums on this contract
      const totalClosePremium = cm.closes.reduce((s, c) => s + c.cashFlow, 0)
      const actualCashFlow = Math.round((totalOpenPremium + totalClosePremium) * 100) / 100

      results.push({
        symbol: cm.symbol,
        ticker: cm.parsed.ticker,
        expiry,
        strike: cm.parsed.strike,
        optionType: cm.parsed.type,
        isShort,
        openContracts: totalOpenContracts,
        avgOpenPrice: Math.round(avgOpenPrice * 100) / 100,
        currentMark: Math.round(currentMark * 100) / 100,
        holdPnl,
        actualCashFlow,
        earlyClosedContracts,
        stillOpenContracts,
        expired: isExpired,
        outcomeCode
      })
    }

    results.sort((a, b) => a.ticker.localeCompare(b.ticker) || a.expiry.localeCompare(b.expiry))
    res.json({ success: true, whatIf: results, isHistorical, weekStart: mondayStr })
  } catch (error) {
    console.error('Error in /api/whatif:', error)
    res.status(500).json({ success: false, error: error.message })
  }
})

// Dedicated lightweight endpoint: open option positions with live mark prices
app.get('/api/options-pnl/open-positions', requireAuth, async (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10)
    const polygonKey = process.env.POLYGON_API_KEY || ''
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const openOpts = databaseService.getOpenOptionPositions(req.user.userId, brokerFilter)

    // Filter out positions where option has already expired
    const activeOpts = openOpts.filter(pos => {
      const parsed = parseOptionDescription(pos.symbol)
      if (!parsed) return false
      const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
      return expiry >= today
    })

    console.log(`Open option positions: ${openOpts.length} total, ${activeOpts.length} non-expired`)

    // Collect all unique underlying tickers (active + historical) for stock price fetch
    const allOptionTrades = databaseService.getOptionTrades(req.user.userId, brokerFilter)
    const allUnderlyingTickers = [...new Set([
      ...activeOpts.map(pos => parseOptionDescription(pos.symbol)?.ticker),
      ...allOptionTrades.map(t => parseOptionDescription(t.symbol)?.ticker)
    ].filter(Boolean))]

    // Fetch Polygon mark prices + underlying stock prices
    const markPrices = {}
    const polygonStockPrices = {}
    if (polygonKey) {
      // Step 1: options snapshots for active positions (gets mark price + underlying price in one call)
      for (const pos of activeOpts) {
        const polygonTicker = toPolygonTicker(pos.symbol)
        const parsed = parseOptionDescription(pos.symbol)
        if (!polygonTicker || !parsed) continue
        try {
          const url = `https://api.polygon.io/v3/snapshot/options/${parsed.ticker}/${polygonTicker}`
          const resp = await axios.get(url, { params: { apiKey: polygonKey }, timeout: 8000 })
          const snap = resp.data?.results
          if (snap) {
            const mid = snap.last_quote?.midpoint || (snap.last_quote?.bid && snap.last_quote?.ask ? (snap.last_quote.bid + snap.last_quote.ask) / 2 : 0)
            const bid = snap.last_quote?.bid || 0
            const ask = snap.last_quote?.ask || 0
            const fallback = snap.day?.close || snap.last_trade?.price || 0
            // Use the higher of midpoint vs day close — deep ITM options often have stale quotes
            const best = Math.max(mid || 0, fallback || 0) || mid || fallback || 0
            markPrices[pos.symbol] = { bid, ask, mid: best, fallback }
            const underlyingPrice = snap.underlying_asset?.price
            if (underlyingPrice > 0) polygonStockPrices[parsed.ticker] = underlyingPrice
          } else {
            console.warn(`Polygon ${pos.symbol}: no results — status=${resp.data?.status}`)
          }
        } catch (e) {
          console.warn(`Polygon mark price failed for ${pos.symbol}:`, e.response?.status, e.message)
        }
      }

      // Stock prices for closed-option tickers come from the frontend (stockEntry?.toPrice)
      // No additional fetch needed here — underlying_asset.price covers active positions
    } else {
      console.warn('POLYGON_API_KEY not set — skipping options mark prices')
    }

    // Underlying stock prices — fall back to a direct quote fetch for tickers the
    // option snapshot didn't cover, so we can model a mark when an option has no
    // live quote (common for thin / far-OTM strikes on the delayed data plan).
    const needTickers = allUnderlyingTickers.filter(t => !(polygonStockPrices[t] > 0))
    if (needTickers.length > 0) {
      try {
        const fetched = await priceService.fetchPrices(needTickers)
        needTickers.forEach(t => { if (fetched[t] > 0) polygonStockPrices[t] = fetched[t] })
      } catch (e) { console.warn('open-positions stock price fallback failed:', e.message) }
    }
    // Short-call entries carry the sale-day premium + underlying, letting us model a
    // Black–Scholes mark when a short call has no live option quote.
    const shortEntryBySymbol = {}
    for (const e of databaseService.getShortCallEntries(req.user.userId)) shortEntryBySymbol[e.symbol] = e

    const positions = []
    activeOpts.forEach(pos => {
      const quotes = markPrices[pos.symbol] || null
      const parsed = parseOptionDescription(pos.symbol)
      if (!parsed) return
      const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
      const isLong = pos.net_long > 0
      const openContracts = isLong ? pos.net_long : pos.net_short
      const totalCostBasis = isLong ? pos.total_paid : pos.total_received
      const avgCostPerContract = openContracts > 0 ? Math.abs(totalCostBasis) / (isLong ? pos.bto_contracts : pos.sto_contracts) : 0
      const underlyingNow = polygonStockPrices[parsed.ticker] || 0
      // Prefer a live quote; else model a mark so the position still shows a P&L
      // (otherwise the tax/close simulation can't include it). Short calls get a
      // Black–Scholes mark anchored to their sale premium; everything else falls
      // back to intrinsic value (0 for an OTM option ≈ worthless).
      let mark = quotes?.mid || 0
      let markSource = mark > 0 ? 'quote' : null
      // A live IBKR two-sided market outranks everything Polygon can offer
      // here. Polygon refuses /v3/quotes, so `quotes.mid` above is derived from
      // prints, and on a contract that hasn't traded for days that is a stale
      // close wearing a quote's name. Measured 23 Sep 2026: MRVL 370C Jun-28
      // closed 71.87 against a live 67.65/70.60 — $275 a contract out on a leg
      // with no second leg to cancel the error against.
      {
        // req.user.userId, not a local `userId` — this handler has none, and
        // the orderflow owner is the fallback because the recorder pushes as
        // its own configured user, exactly as overnightMark is consulted.
        const expStr = `${parsed.year}-${parsed.month}-${parsed.day}`
        const om = optionMark(req.user.userId, parsed.ticker, expStr, parsed.strike, parsed.type)
          || optionMark(orderFlowOwner(), parsed.ticker, expStr, parsed.strike, parsed.type)
        if (om) { mark = om.mid; markSource = 'ibkr' }
      }
      if (!(mark > 0) && underlyingNow > 0) {
        const entry = shortEntryBySymbol[pos.symbol]
        const modeled = (!isLong && parsed.type === 'call' && entry) ? modelOptionMark(entry, parsed, underlyingNow) : 0
        if (modeled > 0) { mark = modeled; markSource = 'model' }
        else {
          mark = parsed.type === 'call' ? Math.max(0, underlyingNow - parsed.strike) : Math.max(0, parsed.strike - underlyingNow)
          markSource = 'intrinsic'
        }
      }
      // An option cannot be worth less than exercise value — that is arbitrage,
      // not a price. A stale or one-sided quote can still sit below it: a NFLX
      // 74 put quoted at 0.11 with the stock at 72.15 is 1.85 in the money, and
      // three of them showed $33 against $555. So the quote is floored rather
      // than trusted. It cuts both ways, raising a long's value and a short's
      // liability alike.
      const intrinsicFloor = intrinsicMark(parsed, underlyingNow)
      if (intrinsicFloor > mark) { mark = intrinsicFloor; markSource = 'intrinsic' }

      const currentValue = mark * 100 * openContracts
      const unrealizedPnl = isLong
        ? currentValue - (avgCostPerContract * openContracts)
        : (avgCostPerContract * openContracts) - currentValue

      const stockPrice = polygonStockPrices[parsed.ticker] || null

      // Remaining premium (extrinsic value) for short calls and long puts
      let remainingPremium = null
      let remainingPremiumLabel = null
      if (mark > 0 && stockPrice) {
        if (!isLong && parsed.type === 'call') {
          const intrinsic = Math.max(0, stockPrice - parsed.strike)
          const extrinsic = Math.round(Math.max(0, mark - intrinsic) * 100) / 100
          if (extrinsic > 0) { remainingPremium = extrinsic; remainingPremiumLabel = 'Rem Short Call Premium' }
        } else if (isLong && parsed.type === 'put') {
          const intrinsic = Math.max(0, parsed.strike - stockPrice)
          const extrinsic = Math.round(Math.max(0, mark - intrinsic) * 100) / 100
          if (extrinsic > 0) { remainingPremium = extrinsic; remainingPremiumLabel = 'Rem Long Put Premium' }
        }
      }

      positions.push({
        symbol: pos.symbol,
        ticker: parsed.ticker,
        expiry,
        strike: parsed.strike,
        optionType: parsed.type,
        openContracts,
        isLong,
        avgCostPerContract: Math.round(avgCostPerContract * 100) / 100,
        markPrice: mark,
        markSource,
        currentValue: Math.round(currentValue * 100) / 100,
        unrealizedPnl: markSource ? Math.round(unrealizedPnl * 100) / 100 : null,
        stockPrice,
        remainingPremium,
        remainingPremiumLabel
      })
    })

    positions.sort((a, b) => a.expiry.localeCompare(b.expiry))

    const allStockPrices = polygonStockPrices

    res.json({
      success: true,
      positions,
      stockPrices: allStockPrices,
      fetchedAt: new Date().toISOString(),
      expiredFiltered: openOpts.length - activeOpts.length,
      polygonEnabled: !!polygonKey
    })
  } catch (e) {
    console.error('Error in /api/options-pnl/open-positions:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

// GET /api/options-pnl/ytd — options P&L per underlying from a configurable start date
app.get('/api/options-pnl/ytd', requireAuth, async (req, res) => {
  // basis=corrected -> FIFO cost basis, settlements booked into realized, long
  // option legs counted in Open P&L. Default keeps every figure as it was.
  const corrected = req.query.basis === 'corrected'
  try {
    const userId = req.user.userId
    // Monday of the current week, for the "this week" column. Realised money is
    // dated by when it was BOOKED, so this is the plain calendar trading week —
    // not the Coverage tab's look-ahead window, which answers a different
    // question about protection that has not happened yet.
    const weekStartForCols = (() => {
      const d = new Date()
      const back = (d.getDay() + 6) % 7          // Mon 0 .. Sun 6
      const mon = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back)
      return mon
    })()
    const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const thisMonday = iso(weekStartForCols)
    const lastMonday = iso(new Date(
      weekStartForCols.getFullYear(), weekStartForCols.getMonth(), weekStartForCols.getDate() - 7))
    const globalStart = req.query.startDate || '2000-01-01'
    const perSymbolDates = req.query.symbolDates ? JSON.parse(req.query.symbolDates) : {}
    // Point-in-time "as of" date (YYYY-MM-DD): chop off trades after it and price
    // everything as of that day's close. When absent, this is the normal live view.
    const asOf = /^\d{4}-\d{2}-\d{2}$/.test(req.query.asOf || '') ? req.query.asOf : null

    // Broker tab: 'all' (or absent) keeps every broker. Filtering here rather
    // than in the query keeps the LIFO pass below matching only within the
    // selected broker, which is the same rule the stock P&L follows.
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null

    // RAW trades, not getOptionTradesForYTD.
    //
    // That query groups by (date, symbol, code, is_buy, amount) and reads
    // `contracts` off one arbitrary row per group instead of summing, so
    // same-day fills at the same price collapse into one and every settlement
    // (amount = 0) collapses with the day's others. Lots then go missing from
    // the LIFO stack, and a close that cannot be filled books NOTHING — the
    // `left === 0` guard drops it in silence.
    //
    // Measured on PLTR: grouped read -4,884.95 with 35 closes dropped and 78
    // contracts lost; raw reads -3,462.15 with none dropped, against -3,434.48
    // from the independent cash identity (cash + open long cost − open short
    // premium). The dropped closes were mostly winning STCs, which is why the
    // panel came out MORE negative than the cash could account for on every
    // ticker checked.
    const allTrades0 = databaseService.getRawOptionTrades(userId)
    let allTrades = asOf ? allTrades0.filter(t => t.trans_date <= asOf) : allTrades0
    if (brokerFilter) allTrades = allTrades.filter(t => (t.broker || 'robinhood') === brokerFilter)
    // One underlying only -- the price chart's P&L lines ask for one name on
    // every day of the chart, and pricing all forty names for each of them is
    // what would make that slow. Lots never cross underlyings, so the row that
    // comes back is the same row the full request would have produced.
    const onlyTicker = /^[A-Z0-9.\-]{1,10}$/i.test(req.query.onlyTicker || '') ? req.query.onlyTicker.toUpperCase() : null
    if (onlyTicker) allTrades = allTrades.filter(t => parseOptionDescription(t.symbol || '')?.ticker === onlyTicker)

    // LIFO pass over ALL trades
    const lifoStacks = {}
    // Legs of a vertical spread, so the panel can report what spreads made
    // without changing what anything else means.
    //
    // Recognised by shape, because nothing else is left: the export carries no
    // order id, no strategy name and no time of day. What a vertical leaves
    // behind is two trades on the SAME DAY, on opposite sides of the same
    // expiry and type, a strike or two apart.
    //
    // The pairing is done on the CLOSES (see below the LIFO pass), so the two
    // legs are always claimed together or not at all. Pairing the opens was
    // tried both per contract and per lot, and neither could hold that
    // property — the block below the LIFO pass records what each got wrong.
    //
    // Width is what does the work. A week of buying puts at seven strikes while
    // selling one offsets in every arithmetic sense, and pairing on "some open
    // leg on the other side" called that whole habit a spread — but those
    // strikes sit $3 to $5 apart, and real spreads here are $0.50 to $2.50
    // wide. Checked against the full export: this finds 20 spreads, every one
    // of them a genuine order, and none of the weekly put buying.
    const SPREAD_MAX_WIDTH = 2.5  // dollars between the strikes
    // The pairing itself now happens AFTER the LIFO pass, on the closes rather
    // than the opens — see the block below it. Recognising at open could not be
    // made symmetric: whichever way membership was recorded, a spread could end
    // up reporting one leg without the other.
    const isOpening = tc => ['BTO', 'STO'].includes((tc || '').toUpperCase())
    const sortedTrades = [...allTrades].sort((a, b) =>
      a.trans_date.localeCompare(b.trans_date) ||
      (isOpening(a.trans_code) ? 0 : 1) - (isOpening(b.trans_code) ? 0 : 1)
    )
    sortedTrades.forEach(t => {
      const tc = (t.trans_code || '').toUpperCase()
      const parsed = parseOptionDescription(t.symbol || '')
      // Broker is part of the stack key for the same reason it's part of the
      // stock matching: a close at one broker can't lift a position opened at
      // another. With no filter this keeps each broker's stack separate and
      // the realized totals simply add up.
      const contractKey = parsed
        ? `${parsed.ticker}|${parsed.year}${parsed.month}${parsed.day}|${parsed.type}|${parsed.strike}`
        : (t.symbol || '')
      const sym = `${t.broker || 'robinhood'}::${contractKey}`
      const contracts = Math.abs(t.contracts || 1)
      const amount = Math.abs(t.amount)
      const ppc = contracts > 0 ? amount / contracts : amount
      if (!lifoStacks[sym]) lifoStacks[sym] = { long: [], short: [] }
      const stacks = lifoStacks[sym]
      if (tc === 'BTO' || tc === 'STO') {
        stacks[tc === 'BTO' ? 'long' : 'short']
          .push({ ppc, remaining: contracts, symbol: t.symbol, parsed })
      } else if (['STC', 'BTC', 'OEXP', 'OASGN', 'OEXC', 'OEXCS'].includes(tc)) {
        // Settlements book on BOTH bases now.
        //
        // The legacy basis used to skip them. That was a faithful reproduction of
        // an older bug — a settlement's symbol carried an "Option Expiration for"
        // prefix, so it never matched the contract it closed — kept deliberately
        // so the figure read as it always had. It was calibrated on a book whose
        // expiries were mostly SHORT calls expiring worthless, where booking
        // nothing and keeping the premium land in roughly the same place.
        //
        // It is wrong for bought options. A long that expires out of the money is
        // a real loss of the whole premium, and skipping it made those losses
        // disappear from Options YTD entirely — a weekly habit of cheap OTM puts
        // put thousands a year into that gap while the Dashboard, on the corrected
        // basis, booked them correctly all along.
        let closingShort, stack
        if (tc === 'BTC') { stack = stacks.short; closingShort = true }
        else if (tc === 'STC' || tc === 'OEXC' || tc === 'OEXCS') { stack = stacks.long; closingShort = false }
        else { closingShort = stacks.short.length > 0; stack = closingShort ? stacks.short : stacks.long }
        let left = contracts; let costBasis = 0
        while (left > 0 && stack.length > 0) {
          const top = stack[stack.length - 1]
          const matched = Math.min(left, top.remaining)
          costBasis += matched * top.ppc
          left -= matched; top.remaining -= matched
          if (top.remaining === 0) stack.pop()
        }
        // Book whatever DID match, not only an exact match.
        //
        // This used to require left === 0, so a close that ran the stack dry
        // booked nothing -- while the loop above had already consumed and popped
        // the lots it matched. Both halves were lost: the opening cost basis and
        // the P&L. One duplicate close row is enough to cause it, and this book
        // has known duplicates; the contract then reports less realized P&L than
        // it made, silently and permanently.
        //
        // Proceeds are pro-rated to the matched contracts, because `amount` is
        // the whole closing trade. Unmatched size is recorded rather than
        // dropped: a close with nothing to match against means the trade history
        // is incomplete, which is worth saying instead of quietly rounding to a
        // smaller number.
        const matchedContracts = contracts - left
        if (matchedContracts > 0) {
          const fullProceeds = ['OEXP', 'OASGN'].includes(tc) ? 0 : amount
          const proceeds = contracts > 0 ? fullProceeds * (matchedContracts / contracts) : fullProceeds
          t._realizedPnl = Math.round((closingShort ? costBasis - proceeds : proceeds - costBasis) * 100) / 100
          t._closingShort = closingShort
          // Kept so the Realized P&L ledger can show the two sides it is built
          // from rather than recomputing them under a different convention.
          t._costBasis = Math.round(costBasis * 100) / 100
          t._proceeds = Math.round(proceeds * 100) / 100
          t._matchedContracts = matchedContracts
          t._unmatchedContracts = left
        } else if (left > 0) {
          // Nothing matched at all -- an orphan close. No lots were touched, so
          // there is nothing to salvage, but the count is worth carrying.
          t._unmatchedContracts = left
        }
      }
    })

    /**
     * Every closing OPTION trade with the realized P&L this endpoint booked for
     * it, so the Realized P&L ledger can display these figures instead of
     * recomputing them.
     *
     * It recomputed from raw trades with FIFO while this matches LIFO, so the two
     * screens disagreed on any contract with several open lots at different
     * premiums -- which on a book that rolls the same strike weekly is most of
     * them. A day's realized then did not add up to the move in Options Total,
     * because the two were different arithmetic over the same trades.
     *
     * Exposed from THIS handler rather than a route of its own on purpose: the
     * ledger and the total are now the same numbers by construction, not by two
     * implementations agreeing. A separate route could drift again.
     *
     * Stock is not here -- the stack above books options only, and stock realized
     * comes from calculateStockPnL -- so the ledger keeps its own stock rows.
     */
    // No is_option check: getRawOptionTrades already restricts to is_option = 1
    // and does not project the column, so testing it here matched nothing and
    // emptied the whole list. Nor description, which it also does not select --
    // the symbol IS the contract for an option.
    const realizedOptionTrades = sortedTrades
      .filter(t => t._realizedPnl != null)
      .map(t => {
        const parsed = parseOptionDescription(t.symbol || '')
        return {
          date: t.trans_date,
          symbol: t.symbol,
          ticker: parsed?.ticker || t.symbol,
          description: t.symbol,
          transCode: (t.trans_code || '').toUpperCase(),
          contracts: Math.abs(t.contracts || 1),
          side: t._closingShort ? 'short' : 'long',
          optionType: parsed?.type || null,
          strike: parsed?.strike ?? null,
          // Named from the reader's side rather than the matcher's: what came in
          // against what it cost, whichever way round the trade was.
          sellValue: t._closingShort ? t._costBasis : t._proceeds,
          costBasis: t._closingShort ? t._proceeds : t._costBasis,
          realizedPnl: t._realizedPnl,
          // >0 means this close had more contracts than the history could
          // account for, so the figure covers only part of the trade.
          unmatchedContracts: t._unmatchedContracts || 0,
        }
      })

    // Closes the history could not fully account for, per ticker. A realized
    // total built over these is incomplete by construction, and saying so beats
    // presenting a smaller number as though it were the whole.
    const unmatchedClosesByTicker = {}
    for (const t of sortedTrades) {
      if (!(t._unmatchedContracts > 0)) continue
      const tk = parseOptionDescription(t.symbol || '')?.ticker
      if (!tk) continue
      const e = unmatchedClosesByTicker[tk] || (unmatchedClosesByTicker[tk] = { closes: 0, contracts: 0 })
      e.closes += 1
      e.contracts += t._unmatchedContracts
    }

    // Which closes were legs of a vertical.
    //
    // Recognised at CLOSE, by the same shape rule that used to run on the opens,
    // because that is the only way this figure can be symmetric: legs are
    // counted in pairs or not at all, so a spread can never report half of
    // itself.
    //
    // Tagging by CONTRACT at open was the first attempt. It let a later roll in
    // the same strike inherit the label: RDDT's 9/18 $145 put was genuinely half
    // a 145/146 vertical early in the month, and the lot bought on 9/17 to roll
    // down from the $148 — a BTO and an STC, both long side, no spread anywhere
    // — still put its whole expiring premium into the spread figure, taking it
    // from -17.63 to -74.67 on a trade that was not a spread.
    //
    // Tagging by LOT fixed that and broke the other half. LIFO consumes the
    // newest lot, which need not be the spread's own, so NFLX's 77/78 put spread
    // booked its -660.10 short leg while the +637.89 long leg stayed on the
    // stack. One leg of a spread is a worse answer than both or neither.
    //
    // This changes no realized P&L. It decides only which closes the spread
    // SUBSET claims, and Net has never contained that subset.
    {
      const closes = sortedTrades.map(t => {
        if (t._realizedPnl == null) return null
        const p = parseOptionDescription(t.symbol || '')
        return p ? { t, p } : null
      }).filter(Boolean)
      const pairedCloses = new Set()
      let spreadPairSeq = 0
      for (let a = 0; a < closes.length; a++) {
        if (pairedCloses.has(a)) continue
        const x = closes[a]
        for (let b = a + 1; b < closes.length; b++) {
          const y = closes[b]
          // Same day, with one exception: an assignment posts the day BEFORE
          // the other leg is exercised or sold, so those two legs of a single
          // spread legitimately close a day apart. C's 137/138 put spread was
          // assigned on the 17th and the long sold on the 18th; CRWV's 93/94
          // was assigned on the 17th and exercised on the 18th. Same-day-only
          // reported neither, which is the case this book hits most often.
          //
          // OEXP is deliberately not in the list: both legs of an expiring
          // vertical settle on the same day already, so widening for it would
          // only invite spurious pairs.
          const dayGap = Math.round(
            (new Date(y.t.trans_date) - new Date(x.t.trans_date)) / 86400000)
          // Sorted by date, so nothing beyond the widest window can pair.
          if (!Number.isFinite(dayGap) || dayGap > 1) break
          const SETTLED = ['OASGN', 'OEXC', 'OEXCS']
          const settles = SETTLED.includes((x.t.trans_code || '').toUpperCase())
            || SETTLED.includes((y.t.trans_code || '').toUpperCase())
          if (dayGap > (settles ? 1 : 0)) continue
          if (pairedCloses.has(b)) continue
          // One leg closes a long and the other a short, or it is no vertical.
          if (x.t._closingShort === y.t._closingShort) continue
          if ((x.t.broker || 'robinhood') !== (y.t.broker || 'robinhood')) continue
          if (x.p.ticker !== y.p.ticker || x.p.type !== y.p.type) continue
          if (`${x.p.year}${x.p.month}${x.p.day}` !== `${y.p.year}${y.p.month}${y.p.day}`) continue
          const width = Math.abs(x.p.strike - y.p.strike)
          // Same strike is a close or a roll, not a spread.
          if (width === 0 || width > SPREAD_MAX_WIDTH) continue
          // Both legs carry the same id, so the panel can collapse a spread
          // back into the one trade it was instead of listing two halves and
          // leaving the reader to match them up.
          const pid = ++spreadPairSeq
          x.t._spreadLeg = true
          y.t._spreadLeg = true
          x.t._spreadPair = pid
          y.t._spreadPair = pid
          pairedCloses.add(a)
          pairedCloses.add(b)
          break
        }
      }
    }

    // Open Premium = credit collected on OPEN SHORT calls. This is sourced from the
    // SAME data the Short Call Tracker uses (short_call_entries), NOT the LIFO trade
    // stacks. The trades table's short stack can be empty (e.g. multi-fill collapse or
    // short opens recorded only as entries), so deriving it here guaranteed the two
    // panels disagreed. Mirroring the tracker keeps Open Premium / Open P&L consistent.
    const openPremiumByTicker = {}
    const openUnrealizedByTicker = {}
    const asOfMarksByTicker = {}
    // Short calls alone, kept apart from openUnrealizedByTicker (which includes
    // long legs) because the weekly change is asked about the sold side.
    const openShortCallPnlByTicker = {}
    const openDailyByTicker = {}   // option side of today's mark-to-market move (EOD close → now)
    // What that total is made of, leg by leg. The figure has been available all
    // along but not its parts, so a Day Options number that looked wrong could
    // only be argued with, not checked — and this is the column most often worth
    // checking, because each leg's move can come from a different pair of prices.
    //
    // Legs with no honest move are recorded too, with dollars null and the
    // reason. They are precisely what makes a day partial, so leaving them out
    // would hide the thing the reader is looking for.
    const openDayLegsByTicker = {}
    const rnd2 = n => (n == null || !Number.isFinite(n)) ? null : Math.round(n * 100) / 100
    const recordDayLeg = (ticker, rec) => {
      if (!ticker) return
      const list = openDayLegsByTicker[ticker] || (openDayLegsByTicker[ticker] = [])
      list.push({
        ...rec,
        prevMark: rnd2(rec.prevMark), nowMark: rnd2(rec.nowMark),
        perShare: rnd2(rec.perShare), dollars: rnd2(rec.dollars),
      })
    }
    // Strike/type/expiry off a parsed symbol, so each record can be labelled
    // without the client re-parsing the description.
    const legIdent = (parsed) => parsed ? {
      strike: parsed.strike, type: parsed.type,
      expiry: `${parsed.year}-${parsed.month}-${parsed.day}`,
    } : { strike: null, type: null, expiry: null }
    // Which basis each ticker's day move came from, so a figure that disagrees
    // with a broker can be explained instead of guessed at.
    const dayBasisByTicker = {}    // ticker -> { market: n, model: n }
    // Tickers with a leg whose day move can't be established. A day is only
    // reportable when every part of the position is in it — a partial one is a
    // different number, and on a down day an opposite-signed one.
    const dayGapTickers = new Set()
    // ticker -> 'market' | 'model' | 'mixed', from how each leg's mark was got.
    const openBasisByTicker = {}
    // ticker -> { <source>: legCount }. The same information as openBasisByTicker
    // but unrounded: which feed each leg's mark actually came from, rather than
    // the market/model verdict collapsed out of it. "Modelled" and "a four-day-old
    // print aged forward" are both estimates and both land on the same side of
    // that verdict, but they are not the same claim, and the one you'd act on
    // differs — so the panel gets the counts and can name them.
    const openSourceByTicker = {}
    const countSource = (ticker, source) => {
      if (!ticker || !source) return
      const m = openSourceByTicker[ticker] || (openSourceByTicker[ticker] = {})
      m[source] = (m[source] || 0) + 1
    }
    // Legs that could not be priced at all. A leg with no mark used to be
    // skipped in silence, so Open P&L reported part of a position as though it
    // were the whole of it — a confident number that is simply wrong, and one
    // that changes shape whenever a quote batch succeeds or fails. Counting
    // them lets the figure admit it is a part, exactly as dayPartial already
    // does for the day. Nothing here changes a number; it only makes the
    // missing ones visible.
    const openLegGaps = {}   // ticker -> { priced, unpriced }
    const countLeg = (ticker, priced) => {
      if (!ticker) return
      const g = openLegGaps[ticker] || (openLegGaps[ticker] = { priced: 0, unpriced: 0 })
      if (priced) g.priced += 1
      else g.unpriced += 1
    }
    // What it would really cost to get out: shorts bought back at the ASK,
    // longs sold at the BID. Always worse than the mid-based figure, which is
    // the point — the mid is a valuation convention, not a fill.
    const openExitByTicker = {}
    const exitSpreadByTicker = {}   // total mid-vs-exit gap, so the cost is visible
    // Theta projection: what Open P&L becomes over each horizon if the underlying
    // does not move. Keyed [horizon key][ticker].
    // Horizons for the theta projection. Spans in YEARS rather than whole
    // months, because a week is the interval that actually matters on weekly
    // options — a 1M projection on a contract expiring Friday says only that it
    // will have settled, which is not a forecast.
    const PROJECT_HORIZONS = [
      { key: '1W', years: 7 / 365.25 },
      { key: '2W', years: 14 / 365.25 },
      { key: '1M', years: 1 / 12 },
      { key: '2M', years: 2 / 12 },
      { key: '3M', years: 3 / 12 },
      { key: '6M', years: 6 / 12 },
    ]
    const openProjectedByTicker = {}
    const openProjectedLegs = {}   // { ticker: {expired, total} }
    for (const h of PROJECT_HORIZONS) { openProjectedByTicker[h.key] = {}; openProjectedLegs[h.key] = {} }
    // Leg by leg behind the projection, so the Theta figure can be taken apart
    // the way Day Options can. Only the sum was kept, which left a number like a
    // large 6M gain impossible to attribute: the leg counts say how many settled
    // but not what each was worth, and those are very different claims -- a
    // settled leg is a contract gone at today's price, a decayed one is premium
    // collected for waiting.
    //
    // One record per leg carrying every horizon, rather than a list per horizon:
    // the panel switches horizon without refetching, so all of them have to be
    // present, and this way the leg's identity is stored once.
    const projectionLegsByTicker = {}

    // What-if: every underlying shocked by a percentage, right now. The theta
    // projection next door moves time with the underlying held still; this is
    // the same repricing with the axes swapped — the underlying moves and time
    // stands still, so what comes back is the move's effect alone.
    //
    // Vol is held at whatever is backed out of the current mark (sticky strike).
    // Real markets reprice vol on a large move — a selloff especially — so the
    // downside here is the optimistic end of the range, not a forecast.
    const SCENARIO_MOVES = [-30, -20, -15, -10, -5, -2.5, 2.5, 5, 10, 15, 20, 30]
    const openScenarioByTicker = {}          // { move: { ticker: pnl } }
    SCENARIO_MOVES.forEach(m => { openScenarioByTicker[m] = {} })

    /**
     * Roll one leg forward in time, and sideways in price, into both columns.
     *
     * One function for all three leg loops because it was previously written out
     * twice and omitted from the third, which is how Theta and the what-if came
     * to cover a different set of legs than Open P&L. The two columns sit side
     * by side and the panel subtracts one from the other to show decay, so a
     * projection over fewer legs than the figure it is differenced against does
     * not report slightly wrong decay — it reports the missing legs' P&L as
     * though it were decay. On a book with far more bought contracts than sold
     * that is most of the position.
     *
     * `pnlFromMark` is the only thing that differs per side: a short earns
     * premium minus the mark, a long earns the mark minus its cost.
     */
    // S is passed in rather than read from stockByTicker, which is declared
    // inside the live-view branch below and so is not in scope here.
    const projectAndShockLeg = ({ ticker, parsed, mark, S, pnlFromMark, side, contracts }) => {
      if (!parsed || !(S > 0) || mark == null || !(mark >= 0)) return
      const rec = {
        symbol: `${parsed.ticker} ${parsed.month}/${parsed.day}/${parsed.year} ${parsed.type} ${parsed.strike}`,
        strike: parsed.strike, type: parsed.type,
        expiry: `${parsed.year}-${parsed.month}-${parsed.day}`,
        side: side || null, contracts: contracts || null,
        mark: Math.round(mark * 10000) / 10000,
        // Today's P&L on this leg, so the popover can show each leg's share of
        // the GAIN rather than only its projected level.
        nowPnl: Math.round(pnlFromMark(mark) * 100) / 100,
        byHorizon: {},
      }
      const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
      const T0 = (new Date(expiry).getTime() - Date.now()) / (365.25 * 24 * 3600 * 1000)
      if (!(T0 > 0)) return
      // Vol backed out of the leg's CURRENT mark, which is what makes both
      // columns continuous with the Open P&L beside them: at a zero horizon and
      // a zero shock each reproduces today's number exactly.
      let sigma = impliedVol(mark, S, parsed.strike, T0, RISK_FREE_RATE, parsed.type)
      if (!(sigma > 0)) sigma = 0.001   // deep ITM: price is all intrinsic, no vol info

      for (const { key: hKey, years: hYears } of PROJECT_HORIZONS) {
        const T1 = T0 - hYears
        let projMark, expired = false
        if (T1 <= 0) {
          // Already expired by this horizon. With the stock where it is the
          // contract settles at exercise value — for a short that is the
          // max-profit case, not a decayed guess.
          expired = true
          projMark = parsed.type === 'put'
            ? Math.max(0, parsed.strike - S)
            : Math.max(0, S - parsed.strike)
        } else {
          projMark = repriceFromClose({
            type: parsed.type, closeMark: mark,
            S0: S, S1: S, K: parsed.strike, T0, T1, sigma, r: RISK_FREE_RATE,
          })
        }
        if (projMark == null) continue
        openProjectedByTicker[hKey][ticker] =
          (openProjectedByTicker[hKey][ticker] || 0) + pnlFromMark(projMark)
        const legs = openProjectedLegs[hKey][ticker] || { expired: 0, total: 0 }
        legs.total += 1
        if (expired) legs.expired += 1
        openProjectedLegs[hKey][ticker] = legs
        rec.byHorizon[hKey] = {
          projMark: Math.round(projMark * 10000) / 10000,
          pnl: Math.round(pnlFromMark(projMark) * 100) / 100,
          expired,
        }
      }

      for (const move of SCENARIO_MOVES) {
        const shocked = repriceFromClose({
          type: parsed.type, closeMark: mark,
          S0: S, S1: S * (1 + move / 100), K: parsed.strike, T0, T1: T0, sigma, r: RISK_FREE_RATE,
        })
        if (shocked == null) continue
        openScenarioByTicker[move][ticker] =
          (openScenarioByTicker[move][ticker] || 0) + pnlFromMark(shocked)
      }

      if (Object.keys(rec.byHorizon).length > 0) {
        (projectionLegsByTicker[ticker] || (projectionLegsByTicker[ticker] = [])).push(rec)
      }
    }

    const polygonKey = process.env.POLYGON_API_KEY || ''
    if (!asOf) {
      const shortEntries = databaseService.getShortCallEntries(userId, brokerFilter)
      const openPositions = databaseService.getOpenOptionPositions(userId, brokerFilter)
      // What was held INTO today vs opened today. A leg opened this morning has
      // no business carrying yesterday's move: a PLTR $170 put re-bought for
      // pennies was charged the 3.15 -> 0.12 collapse it was flat through.
      const dayBaseline = databaseService.getOptionDayBaseline(userId, todayStrLocal(), brokerFilter)
      // Split a leg's size into the part held overnight and the part added today,
      // and price each from the right starting point. Returns total dollars.
      //   overnightPerShare — the leg's move from yesterday's close (already signed
      //                       for the side by the caller)
      //   nowMark           — the current mark per share
      //   entryPrice        — average price paid/received per share for today's opens
      const daySplit = (symbol, contracts, side, overnightPerShare, nowMark) => {
        const b = dayBaseline[symbol]
        if (!b) return overnightPerShare * contracts * 100
        const prior = side === 'short' ? b.priorShort : b.priorLong
        const held = Math.max(0, Math.min(prior, contracts))
        const fresh = Math.max(0, contracts - held)
        let total = overnightPerShare * held * 100
        if (fresh > 0) {
          const entry = side === 'short' ? b.openedShortPrice : b.openedLongPrice
          // No usable entry price means nothing honest to say about the new part;
          // leaving it out beats inventing a move from a close it never saw.
          if (entry > 0 && nowMark > 0) {
            const perShare = side === 'short' ? (entry - nowMark) : (nowMark - entry)
            total += perShare * fresh * 100
          }
        }
        return total
      }
      const netShortBySymbol = {}
      openPositions.forEach(p => { netShortBySymbol[p.symbol] = p.net_short })
      const openShortSymbols = new Set(openPositions.filter(p => p.net_short > 0).map(p => p.symbol))
      // Open AND not yet expired. An expired contract can't be marked to market
      // — Polygon answers "Options contract not found" — so pricing it is a
      // guaranteed-failed request on every page load. MRVL alone was making a
      // dozen of them.
      //
      // getOpenOptionPositions already nets settlements out, so anything still
      // listed as open past its expiry is a contract whose settlement never
      // arrived in the CSV rather than a live position. Either way there's
      // nothing to price.
      const notExpired = (sym) => {
        const p = parseOptionDescription(sym)
        if (!p) return true                     // unparseable: leave it alone
        return `${p.year}-${p.month}-${p.day}` >= todayStrLocal()
      }
      const openEntries = shortEntries.filter(e => openShortSymbols.has(e.symbol) && notExpired(e.symbol))
      // How many of each entry's contracts are still open, netted from trades.
      const openContractsByEntry = allocateOpenShortContracts(
        openEntries, openShortSymbols, netShortBySymbol)

      // Open LONG legs. Everything below used to run off short_call_entries only,
      // so a bought contract contributed nothing to Open P&L, Day P&L, the theta
      // projection or the what-if. On a vertical that shows the short leg's loss
      // on a rally with no offsetting gain from the long leg, and no shares to
      // add a positive either — the day reads far worse than the position did,
      // which is indistinguishable from a sign error.
      const openLongs = openPositions
        .filter(p => p.net_long > 0)
        .map(p => {
          const parsed = parseOptionDescription(p.symbol)
          if (!parsed) return null
          return {
            symbol: p.symbol,
            ticker: parsed.ticker,
            parsed,
            contracts: p.net_long,
            // Per SHARE, to match how the short side carries premium.
            costPerShare: p.bto_contracts > 0 ? Math.abs(p.total_paid) / p.bto_contracts / 100 : 0,
          }
        })
        .filter(Boolean)

      // Open SHORT contracts the entries table does not account for.
      //
      // short_call_entries is written from STO *calls* only, and keyed on
      // (user_id, symbol, sale_date). Two consequences, both of which silently
      // drop real positions out of Open P&L:
      //
      //   - A sold PUT has no entry at all, so every put spread reported only
      //     its long leg. C read +120 against a true -103, the gap being one
      //     short $138 put at -223; across the book, -661 uncounted.
      //   - Two sells of the same contract on the same day collide on that key
      //     and the second overwrites the first. UBER shows two 1-contract STOs
      //     on 9/9, so the entry says 1 where 2 are open -- and allocation caps
      //     at `min(entry.contracts, remaining)`, so the second contract is
      //     never priced. Exactly half the position, missing.
      //
      // Rather than teach the entries table about puts and same-day lots, take
      // the shortfall from open positions, which already nets every trade. What
      // the entries path covers it keeps -- it allocates to real lots, which is
      // better than a flat average across lots since bought back -- and this
      // only fills what was left out.
      const coveredBySymbol = {}
      openEntries.forEach(e => {
        coveredBySymbol[e.symbol] =
          (coveredBySymbol[e.symbol] || 0) + (openContractsByEntry[e.id] || 0)
      })
      const uncoveredShorts = openPositions
        .filter(p => p.net_short > 0 && notExpired(p.symbol))
        .map(p => {
          const missing = p.net_short - (coveredBySymbol[p.symbol] || 0)
          if (missing <= 0) return null
          const parsed = parseOptionDescription(p.symbol)
          if (!parsed) return null
          return {
            symbol: p.symbol,
            ticker: parsed.ticker,
            parsed,
            contracts: missing,
            // Per SHARE, matching how the rest of the short side carries premium.
            premiumPerShare: p.sto_contracts > 0
              ? Math.abs(p.total_received) / p.sto_contracts / 100 : 0,
          }
        })
        .filter(Boolean)

      // Every leg that needs a mark, long or short.
      const priceLegs = [
        ...uncoveredShorts.map(l => ({ symbol: l.symbol, ticker: l.ticker })),
        ...openEntries.map(e => ({ symbol: e.symbol, ticker: e.ticker })),
        // Priced on both bases: the legacy basis still needs these for the day
        // move, even though it leaves them out of the cumulative figures.
        ...openLongs.filter(l => notExpired(l.symbol)).map(l => ({ symbol: l.symbol, ticker: l.ticker })),
      ].filter((v, i, a) => a.findIndex(x => x.symbol === v.symbol) === i)

      // Fetch current per-share option prices for the open short calls (same as tracker):
      // real quote mid → Black–Scholes model mark → stale daily close.
      // optToday: a real trade or close printed TODAY. It sits between a live
      // quote and the model, because it's a measurement rather than an estimate
      // — the model should only win when the market hasn't spoken recently.
      const optFresh = {}, optToday = {}, optClose = {}, optPrevClose = {}, stockByTicker = {}
      // Today's prints moved for the after-hours stock price (see below).
      const agedAfterHours = new Set()
      // Yesterday's IBKR mids, so a leg priced from the live book today is
      // differenced against the live book yesterday rather than against a
      // Polygon close. Mixing the two makes the gap between the SOURCES read as
      // movement — about +$1,500 across this book the afternoon it was turned
      // on, and it would repeat every day rather than wash out.
      const todayET = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
      const priorIbkr = databaseService.getPriorIbkrOptionCloses(userId, todayET)
      const ibkrPrev = (parsed) => {
        if (!parsed || !priorIbkr.date) return null
        const k = optionKey(parsed.ticker, `${parsed.year}-${parsed.month}-${parsed.day}`,
          parsed.strike, parsed.type)
        const v = priorIbkr.marks[k]
        return v > 0 ? v : null
      }
      /**
       * The live IBKR two-sided book for a contract, whole.
       *
       * All three leg loops looked this up and immediately discarded everything
       * but the mid, which is why Close Now could never show anything: it needs a
       * real bid and ask, Polygon answers /v3/quotes with 403 Not Entitled, and
       * the one feed that does serve a book was being narrowed to a single number
       * on the way in.
       *
       * optionMark already refuses a one-sided or crossed book, so a non-null
       * return here is a genuine two-sided market.
       */
      const ibkrBook = (parsed) => {
        if (!parsed) return null
        const exp = `${parsed.year}-${parsed.month}-${parsed.day}`
        return optionMark(userId, parsed.ticker, exp, parsed.strike, parsed.type)
          || optionMark(orderFlowOwner(), parsed.ticker, exp, parsed.strike, parsed.type)
      }
      /**
       * Today's stored closing book for a contract, and a mark built from it.
       *
       * Every recorder push writes the two-sided mids it saw, last write of the
       * day winning -- so after the close this holds a REAL market in the
       * contract, taken minutes before the book went away. The live mark expires
       * ten minutes after the last push, and without this the code falls past
       * Polygon (no option quotes on this plan) to a model whose vol is backed
       * out of the ORIGINAL sale: MRVL was sold near $150 and trades near $236,
       * so that model is describing a different world.
       *
       * This is deliberately NOT the contract's `last`. On a 2028 LEAP a last
       * can be days old -- the MRVL $380 printed at $76.25 on volume of one,
       * four days stale, while the stock had fallen 8.65% -- whereas a stored
       * close is always from today and always two-sided.
       *
       * Aged forward for whatever the underlying has done since, by the same
       * repricing the extended-hours view uses. With the market shut the stock
       * has not moved, so the ageing is a no-op and the close stands as the
       * mark; in pre/post market it tracks the underlying instead of freezing.
       */
      // The freshest stored book per contract, on or before today -- not only
      // today's. Today-only covered the nightly gap but not an outage: with
      // Gateway down for a session those legs had no close to fall back to and
      // dropped to the model anyway, which is the case that started this.
      //
      // Capped at CLOSE_MAX_AGE_DAYS. Beyond that the vol backed out of the old
      // book is describing a different market and the ageing is carrying too
      // much of the answer; the Polygon path and the model are no worse, and
      // they do not borrow a stale book's authority.
      const CLOSE_MAX_AGE_DAYS = 10
      const ibkrCloses = {
        ...databaseService.getLatestIbkrOptionCloses(orderFlowOwner(), todayET),
        ...databaseService.getLatestIbkrOptionCloses(userId, todayET),
      }
      const dayMs = 24 * 3600 * 1000
      const closeAgeDays = (markDate) =>
        Math.round((new Date(`${todayET}T00:00:00Z`) - new Date(`${markDate}T00:00:00Z`)) / dayMs)
      // Every held leg's closing bid/ask, saved by captureQuoteCloses off the
      // Nasdaq chain. IBKR's stored books cover only the contracts the recorder
      // subscribes to (about 40); these cover the rest. Each carries the stock
      // price it was taken at, so ageing it needs no lookup.
      const quoteCloses = indexQuoteCloses(databaseService.getOptionQuoteClosesSince(
        new Date(Date.parse(`${todayET}T00:00:00Z`) - CLOSE_MAX_AGE_DAYS * dayMs).toISOString().slice(0, 10)), todayET)
      const legKey = (parsed) => optionKey(parsed.ticker, `${parsed.year}-${parsed.month}-${parsed.day}`, parsed.strike, parsed.type)
      /**
       * Where every leg's Day P&L starts: the last trading day's saved closing
       * book, chosen exactly as the as-of view chooses it (pickCloseBook: the
       * later date, IBKR on a tie). Day P&L is then the change in Net + Open
       * since that close, and the two can't disagree on a ticker not traded
       * today.
       *
       * Before this the day started from Polygon's previous_close -- the last
       * TRADE -- while as-of priced the same leg at its closing bid/ask. On a
       * thin LEAP those sit well apart: HOOD read -500 on the day against a
       * Net + Open that had moved -676 since the 12/2 as-of figure.
       */
      const prevSaved = (parsed) => {
        if (!parsed) return null
        const k = legKey(parsed)
        const i = ibkrPrev(parsed)
        const book = pickCloseBook(i > 0 ? { mid: i, markDate: priorIbkr.date } : null,
          quoteCloses.prior[k]?.mid > 0 ? quoteCloses.prior[k] : null)
        return book?.mid > 0 ? book.mid : null
      }
      const ibkrCloseBook = (parsed) => {
        if (!parsed) return null
        const k = legKey(parsed)
        const ok = (v) => v && v.mid > 0 && closeAgeDays(v.markDate) <= CLOSE_MAX_AGE_DAYS ? v : null
        return pickCloseBook(ok(ibkrCloses[k]), ok(quoteCloses.latest[k]))
      }
      /**
       * After the bell the saved closing book comes FIRST, ahead of the day's
       * last print. Options stop quoting at 16:00, the live IBKR mark expires
       * minutes later, and the next source down was each contract's last trade:
       * on a thin LEAP that is often a fill at the ask, hours old, and it made
       * HOOD's Net + Open read about -2,000 every evening and -400 every
       * morning, when the date check rolled over to the saved close.
       *
       * A print from today still beats a close from an earlier day, so a
       * failed capture can't swap a fresh price for a stale one.
       */
      const pastBell = currentUsSession() !== 'regular'
      const closeFirst = (parsed, ticker, symbol) => {
        if (!pastBell || !parsed) return null
        const c = agedIbkrClose(parsed, ticker)
        if (!c) return null
        const printedToday = optFresh[symbol] != null || optToday[symbol] > 0
        return !printedToday || c.book.markDate === todayET ? c : null
      }
      // The close before that one, from the same source, for the day's move:
      // same feed at both ends, as with the live IBKR book.
      const closePrev = (parsed, book) => {
        if (!parsed || !book) return null
        if (book.src === 'nasdaq') { const v = quoteCloses.prior[legKey(parsed)]; return v?.mid > 0 ? v.mid : null }
        return ibkrPrev(parsed)
      }
      // The underlying's close on the date each stored book was taken, so the
      // option is aged from the same moment -- not from an unrelated day.
      const undAtCloseByKey = {}
      {
        const pairs = [...new Set(Object.values(ibkrCloses)
          .filter(v => closeAgeDays(v.markDate) <= CLOSE_MAX_AGE_DAYS)
          .map(v => v.markDate)
          .flatMap(d => Object.keys(ibkrCloses).map(k => `${k.split('|')[0]}|${d}`)))]
        await Promise.all(pairs.map(async key => {
          const [tk, dt] = key.split('|')
          try {
            const px = await priceService.getPriceForDate(tk, dt)
            if (px > 0) undAtCloseByKey[key] = px
          } catch (e) { /* no close: the mark stands unaged, which is still honest */ }
        }))
      }
      /**
       * A mark from the freshest stored book, aged forward for the underlying.
       *
       * This is what covers all three windows. During the session a live book
       * wins and this is never reached. Pre and post market the option does not
       * quote at all -- US single-name options trade 09:30-16:00 -- so the last
       * real book, moved for what the stock has done since, is the best answer
       * that exists. stockByTicker already carries the extended-hours price and
       * the recorder's overnight mark, so "since" means genuinely since.
       */
      const agedIbkrClose = (parsed, ticker) => {
        const book = ibkrCloseBook(parsed)
        if (!book) return null
        const saved = book.src === 'nasdaq'
        const raw = { mark: book.mid, book, basis: saved ? 'savedClose' : 'ibkrClose' }
        const undNow = stockByTicker[ticker]
        const undThen = book.underlying > 0 ? book.underlying : undAtCloseByKey[`${ticker}|${book.markDate}`]
        // Below a tenth of a percent the ageing cannot say anything the close
        // does not already, and running it only adds a model's assumptions.
        if (!(undNow > 0) || !(undThen > 0) || Math.abs(undNow - undThen) / undThen <= 0.001) return raw
        const yrs = ms => ms / (365.25 * 24 * 3600 * 1000)
        const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
        // Time to expiry AS AT the close, measured from that date's 16:00 ET.
        const T0 = yrs(new Date(expiry).getTime() - new Date(`${book.markDate}T20:00:00Z`).getTime())
        const T1 = yrs(new Date(expiry).getTime() - Date.now())
        if (!(T0 > 0) || !(T1 > 0)) return raw
        const sigma = impliedVol(book.mid, undThen, parsed.strike, T0, RISK_FREE_RATE, parsed.type)
        if (!(sigma > 0)) return raw
        const aged = repriceFromClose({
          type: parsed.type, closeMark: book.mid, S0: undThen, S1: undNow,
          K: parsed.strike, T0, T1, sigma, r: RISK_FREE_RATE,
        })
        return aged > 0 ? { mark: aged, book, basis: saved ? 'agedSavedClose' : 'agedIbkrClose' } : raw
      }
      // Raw bid/ask per contract, for the realistic cost of getting out.
      const optQuote = {}
      // When each stale close was printed, so it can be aged forward.
      const optCloseDate = {}
      if (polygonKey && priceLegs.length > 0) {
        await Promise.all(priceLegs.map(async entry => {
          const polyTicker = toPolygonTicker(entry.symbol)
          const parsed = parseOptionDescription(entry.symbol)
          if (!polyTicker || !parsed) return
          const quote = await fetchOptionQuote(polyTicker, polygonKey)
          const qMid = quote.mid
          if (qMid > 0) optFresh[entry.symbol] = qMid
          if (quote.bid > 0 || quote.ask > 0) optQuote[entry.symbol] = quote
          try {
            const url = `https://api.polygon.io/v3/snapshot/options/${parsed.ticker}/${polyTicker}`
            const resp = await axios.get(url, { params: { apiKey: polygonKey }, timeout: 6000 })
            const snap = resp.data?.results
            if (snap) {
              if (!(qMid > 0)) {
                const fresh = freshOptionMark(snap)
                if (fresh > 0) optFresh[entry.symbol] = fresh
              }
              const stale = staleOptionMark(snap)
              if (stale > 0) {
                optClose[entry.symbol] = stale
                const md = marketMarkDate(snap)
                if (md) optCloseDate[entry.symbol] = md
                // A print from TODAY is real market data and outranks the model;
                // only an old one is a fallback.
                if (marketMarkIsToday(snap)) optToday[entry.symbol] = stale
              }
              // Option's prior-day EOD close (for today's mark-to-market move) — same snapshot, no extra call.
              if (snap.day?.previous_close > 0) optPrevClose[entry.symbol] = snap.day.previous_close
              const u = snap.underlying_asset?.price
              if (u > 0) stockByTicker[parsed.ticker] = u
            }
          } catch (e) { /* no price for this leg */ }
        }))
        // Resolve any missing underlying stock prices (Yahoo fallback), like the tracker,
        // so the Black–Scholes model has an underlying and doesn't fall to the stale close.
        const openTickers = [...new Set(priceLegs.map(e => e.ticker).filter(Boolean))]
        const missing = openTickers.filter(t => !(stockByTicker[t] > 0))
        if (missing.length > 0) {
          try {
            const fetched = await priceService.fetchPrices(missing)
            missing.forEach(t => { if (fetched[t] > 0) stockByTicker[t] = fetched[t] })
          } catch (e) { /* leave missing */ }
        }
        // An IBKR mark from the recorder outranks both sources when it is
        // fresh. Polygon and Yahoo stop at the 16:00 close, so between sessions
        // every option here would be modelled off a price hours old while the
        // overnight venue moved the stock -- which is exactly the move worth
        // seeing. Fresh means within fifteen minutes, so a stopped recorder
        // falls back rather than freezing the panel at whatever it last said.
        for (const t of openTickers) {
          const m = overnightMark(req.user.userId, t) || overnightMark(orderFlowOwner(), t)
          if (m) stockByTicker[t] = m.last
        }

        // After the close, today's prints are 4pm prices. Options stop trading
        // at 16:00 while the stock keeps going, so a contract that traded today
        // sat at its regular-session price however far the stock fell after —
        // RDDT dropped $21 after hours on its report and Day Options showed only
        // the session's +285 on the short calls. Every other mark here was
        // already aged for the move since; this one went straight through as
        // 'today'. Aged once, at the source, so every leg loop below and the
        // day move all see the same moved price.
        // Post-market, and the rest of that evening: after 20:00 the session
        // reads 'closed' but the last after-hours trade is still the price, and
        // the 4pm prints are still dated today. Stops at midnight, when they aren't.
        const etNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }))
        const afterClose = currentUsSession() === 'post'
          || (currentUsSession() === 'closed' && etNow.getHours() >= 20 && etNow.getDay() >= 1 && etNow.getDay() <= 5)
        if (afterClose) {
          try {
            const ext = await priceService.fetchExtendedHoursCached(openTickers)
            const regClose = {}
            for (const t of openTickers) {
              const e = ext[t]
              if (!(e?.regularClose > 0)) continue
              regClose[t] = e.regularClose
              // The recorder's overnight mark, when fresh, already won above.
              const hasOvernight = overnightMark(req.user.userId, t) || overnightMark(orderFlowOwner(), t)
              if (!hasOvernight && e.price > 0 && !e.stale) stockByTicker[t] = e.price
            }
            const todayEt = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
            const yrs = ms => ms / (365.25 * 24 * 3600 * 1000)
            for (const leg of priceLegs) {
              const parsed = parseOptionDescription(leg.symbol || '')
              const S0 = regClose[leg.ticker], S1 = stockByTicker[leg.ticker]
              if (!parsed || !(S0 > 0) || !(S1 > 0) || Math.abs(S1 - S0) / S0 <= 0.001) continue
              const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
              const T0 = yrs(new Date(expiry).getTime() - new Date(`${todayEt}T20:00:00Z`).getTime())
              const T1 = yrs(new Date(expiry).getTime() - Date.now())
              if (!(T0 > 0) || !(T1 > 0)) continue
              for (const map of [optToday, optFresh]) {
                const closeMark = map[leg.symbol]
                if (!(closeMark > 0)) continue
                const sigma = impliedVol(closeMark, S0, parsed.strike, T0, RISK_FREE_RATE, parsed.type)
                if (!(sigma > 0)) continue
                const aged = repriceFromClose({
                  type: parsed.type, closeMark, S0, S1, K: parsed.strike, T0, T1, sigma, r: RISK_FREE_RATE,
                })
                if (aged > 0) { map[leg.symbol] = aged; agedAfterHours.add(leg.symbol) }
              }
            }
          } catch (e) { /* keep the 4pm prints */ }
        }
      }

      // Yesterday's underlying close for the open names, so the daily option move can be
      // priced on the SAME basis as "now" (model↔model) rather than mixing a live model
      // mark with a stale market print — otherwise a short call looks like it moved the
      // wrong way on a big stock day.
      const openPrevUnderlying = {}
      {
        const openTickers = [...new Set(priceLegs.map(e => e.ticker).filter(Boolean))]
        if (openTickers.length > 0) {
          try {
            const dc = await priceService.fetchDailyChange(openTickers)
            Object.entries(dc).forEach(([t, v]) => { if (v.prevClose > 0) openPrevUnderlying[t] = v.prevClose })
          } catch (e) { /* fall back to the market prior close below */ }
        }
      }

      // Underlying prices on each stale close's date, fetched up front because
      // the loop below is synchronous. One lookup per distinct (ticker, date)
      // rather than per contract — several strikes usually share a close date.
      const undThenByKey = {}
      {
        const needed = [...new Set(
          openEntries
            .filter(e => optClose[e.symbol] > 0 && optCloseDate[e.symbol] && e.ticker)
            .map(e => `${e.ticker}|${optCloseDate[e.symbol]}`)
        )]
        await Promise.all(needed.map(async key => {
          const [tk, dt] = key.split('|')
          try {
            const px = await priceService.getPriceForDate(tk, dt)
            if (px > 0) undThenByKey[key] = px
          } catch (e) { /* leave missing; the model still covers it */ }
        }))
      }

      openEntries.forEach(entry => {
        const ticker = entry.ticker
        if (!ticker) return
        // Size from the position still OPEN, not from what was once sold. The
        // old rescale only fired for single-entry symbols and only corrected
        // undercounts, so a partly-bought-back contract stayed overstated.
        const entryContracts = entry.contracts || 1
        const alloc = openContractsByEntry[entry.id]
        const effContracts = alloc != null ? alloc : entryContracts
        const shares = effContracts * 100
        const premiumPerShare = entryContracts > 0 ? entry.premium / (entryContracts * 100) : entry.premium
        const parsed = parseOptionDescription(entry.symbol)
        openPremiumByTicker[ticker] = (openPremiumByTicker[ticker] || 0) + premiumPerShare * shares
        // Priority: live quote -> a print from TODAY -> model -> stale close.
        //
        // The middle step is new. A contract that traded today has a real market
        // price sitting in the same field as one that last traded weeks ago, and
        // both were being passed over for the model. That's right for the frozen
        // one and wrong for the fresh one — and the model can drift a long way,
        // because its vol is backed out of the ORIGINAL sale. MRVL was sold near
        // $150 and now trades near $236, so a vol anchored to that sale is
        // describing a different world. That's where -3,200 against a broker's
        // -2,000 comes from.
        // A live IBKR two-sided market outranks everything below, exactly as it
        // does in /api/options-pnl/open-positions. Added there first and not
        // here, which split the two: the Spreads tab valued a leg off a live
        // book while Net + Open on the same leg still used a stale close, and
        // the measured gap ran to $275 on a single MRVL contract. Two views of
        // one position must not price it differently.
        const ibkrQuote = ibkrBook(parseOptionDescription(entry.symbol || ''))
        const ibkrMark = ibkrQuote?.mid > 0 ? ibkrQuote.mid : null
        const early = ibkrMark == null ? closeFirst(parsed, ticker, entry.symbol) : null
        const usedQuote = ibkrMark != null || (!early && optFresh[entry.symbol] != null)
        let currentOptionPrice = ibkrMark ?? (early ? early.mark : optFresh[entry.symbol])
        // Which basis this mark is on decides what it can legitimately be
        // compared against. 'quote' and 'close' both come from the market;
        // 'model' is a Black-Scholes estimate and is only comparable to another
        // run of the same model.
        let markBasis = ibkrMark != null ? 'ibkr' : early ? early.basis : (usedQuote ? 'quote' : null)
        if (currentOptionPrice == null && optToday[entry.symbol] > 0) {
          currentOptionPrice = optToday[entry.symbol]
          markBasis = agedAfterHours.has(entry.symbol) ? 'agedToday' : 'today'
        }
        // Today's closing IBKR book, aged. Ahead of the Polygon stale close and
        // the model because it is a real two-sided market in THIS contract from
        // today, which neither of those can claim.
        let ibkrCloseQuote = early ? early.book : null
        if (currentOptionPrice == null) {
          const c = agedIbkrClose(parsed, ticker)
          if (c) { currentOptionPrice = c.mark; markBasis = c.basis; ibkrCloseQuote = c.book }
        }
        // A stale close AGED FORWARD for what the underlying has done since.
        //
        // This is the case that produced -3,363 against a broker's -2,000. The
        // MRVL 2028 $380 last printed at $76.25 with a volume of ONE, four days
        // ago — and MRVL has fallen 8.65% since. Using that print unchanged
        // marks the position at a price the stock no longer supports.
        //
        // Ageing it is strictly better than either alternative: it starts from
        // a real trade in THIS contract rather than a months-old sale like the
        // model does, and unlike the raw close it accounts for the move since.
        // Same repricing the extended-hours view already uses.
        if (currentOptionPrice == null) {
          const closeMark = optClose[entry.symbol]
          const closeDate = optCloseDate[entry.symbol]
          const undNow = stockByTicker[entry.ticker]
          if (closeMark > 0 && closeDate && undNow > 0) {
            try {
              const undThen = undThenByKey[`${entry.ticker}|${closeDate}`] || 0
              if (undThen > 0 && Math.abs(undNow - undThen) / undThen > 0.001) {
                const yrs = ms => ms / (365.25 * 24 * 3600 * 1000)
                const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
                const T0 = yrs(new Date(expiry).getTime() - new Date(closeDate).getTime())
                const T1 = yrs(new Date(expiry).getTime() - Date.now())
                if (T0 > 0 && T1 > 0) {
                  const sigma = impliedVol(closeMark, undThen, parsed.strike, T0, RISK_FREE_RATE, parsed.type)
                  if (sigma > 0) {
                    const aged = repriceFromClose({
                      type: parsed.type, closeMark, S0: undThen, S1: undNow,
                      K: parsed.strike, T0, T1, sigma, r: RISK_FREE_RATE,
                    })
                    if (aged > 0) { currentOptionPrice = aged; markBasis = 'agedClose' }
                  }
                }
              }
            } catch (e) { /* fall through to the model */ }
          }
        }

        if (currentOptionPrice == null) {
          const model = modelOptionMark(entry, parsed, stockByTicker[entry.ticker])
          if (model > 0) { currentOptionPrice = model; markBasis = 'model' }
          else {
            currentOptionPrice = optClose[entry.symbol]
            markBasis = 'close'
            // optClose is empty whenever the snapshot failed, so fall back to
            // exercise value rather than losing the leg entirely.
            if (currentOptionPrice == null) {
              const iv = intrinsicMark(parsed, stockByTicker[entry.ticker])
              if (iv > 0) { currentOptionPrice = iv; markBasis = 'intrinsic' }
            }
          }
        }
        // optClose is empty whenever the option snapshot failed, so this is
        // undefined far more often than it looks — and undefined != null is
        // false, which dropped the leg without a word.
        // Same floor as the positions endpoint: a mark below exercise value is
        // not a price. Applied after every source has had its say, so a good
        // quote is never overridden — only one that is impossibly low.
        {
          const iv = intrinsicMark(parsed, stockByTicker[entry.ticker])
          if (iv > (currentOptionPrice || 0)) { currentOptionPrice = iv; markBasis = 'intrinsic' }
        }
        countLeg(ticker, currentOptionPrice != null)
        if (currentOptionPrice == null) {
          // Same reason as the two loops below: no mark means no day move, and a
          // breakdown that omits the leg cannot explain why the day is partial.
          recordDayLeg(ticker, {
            symbol: entry.symbol, ...legIdent(parsed), contracts: effContracts, side: 'short',
            prevMark: null, nowMark: null, perShare: null, dollars: null, basis: null,
            reason: 'no mark from any source for this contract',
          })
        }
        if (currentOptionPrice != null) {
          // Short: buying it back costs the ask. Without a two-sided quote there
          // is nothing honest to say, so it contributes nothing rather than
          // silently reusing the mid and pretending it's an exit price.
          // Polygon first only because it is per-symbol here; in practice the
          // plan serves no option quotes at all, so the IBKR book is what makes
          // this column exist rather than a fallback for the odd gap.
          const q = optQuote[entry.symbol]?.ask > 0 ? optQuote[entry.symbol]
            : ibkrQuote?.ask > 0 ? ibkrQuote : ibkrCloseQuote
          if (q?.ask > 0) {
            openExitByTicker[ticker] = (openExitByTicker[ticker] || 0) + (premiumPerShare - q.ask) * shares
            if (q.mid > 0) {
              exitSpreadByTicker[ticker] = (exitSpreadByTicker[ticker] || 0) + (q.ask - q.mid) * shares
            }
          }

          countSource(ticker, markBasis)
          // Aged and modelled marks are both estimates. Grouping the aged one
          // with the market would hide that it's been adjusted.
          //
          // 'ibkr' belongs on the market side and was missing from this list. A
          // live two-sided IBKR book is the best mark available anywhere here —
          // it outranks Polygon, which refuses /v3/quotes and so serves prints
          // wearing a quote's name — and it was being labelled an estimate and
          // tagged "~est" on screen. Exactly backwards, and it only showed when
          // the order-flow recorder was up, which is when the marks were at
          // their most trustworthy.
          const isMarket = markBasis === 'ibkr' || markBasis === 'quote' || markBasis === 'today'
            || markBasis === 'ibkrClose' || markBasis === 'savedClose'
          const prevBasis = openBasisByTicker[ticker]
          const thisBasis = isMarket ? 'market' : 'model'
          openBasisByTicker[ticker] = !prevBasis ? thisBasis
            : prevBasis === thisBasis ? thisBasis : 'mixed'
          // Short call P&L = (premium collected − current cost to buy back) × shares.
          openUnrealizedByTicker[ticker] =
            (openUnrealizedByTicker[ticker] || 0) + (premiumPerShare - currentOptionPrice) * shares
          if (parsed?.type === 'call') {
            openShortCallPnlByTicker[ticker] =
              (openShortCallPnlByTicker[ticker] || 0) + (premiumPerShare - currentOptionPrice) * shares
          }
          // Today's option move for a short: (yesterday's mark − now) × shares. Positive when
          // the call got cheaper today. Price both ends on the same basis so the option
          // correctly offsets the stock (short call loses when the stock rises):
          //   • live quote  → yesterday's market close vs today's quote
          //   • modeled LEAP → same Black–Scholes model at yesterday's vs today's underlying
          const prevMkt = optPrevClose[entry.symbol]
          // Order matters, and both extremes have burned us. A LIVE quote at
          // both ends is the actual move and beats any model of it — modelled
          // deltas overstated a short call's loss on a rally and put the day at
          // -485 against a broker's +900. But a STALE daily close is not
          // today's market data, and treating it as if it were invents moves on
          // contracts that barely trade. So: live quote, then the model, then
          // two daily prints.
          let dayOptPerShare = null
          // Best of all: a live IBKR book at BOTH ends. Same source, same
          // contract, one day apart — no source gap to mistake for movement,
          // and it matches the mark Net + Open is using, which is the whole
          // point of storing the closes.
          const ibkrPrevMark = ibkrMark != null ? ibkrPrev(parsed) : null
          const earlyPrev = early ? closePrev(parsed, early.book) : null
          // A modelled mark is only comparable with the same model run on
          // yesterday's stock, so it keeps the model pair below.
          const savedPrev = markBasis !== 'model' && markBasis !== 'intrinsic' ? prevSaved(parsed) : null
          if (savedPrev > 0) {
            dayOptPerShare = savedPrev - currentOptionPrice
          } else if (early && earlyPrev > 0) {
            dayOptPerShare = earlyPrev - currentOptionPrice
          } else if (ibkrMark != null && ibkrPrevMark != null) {
            dayOptPerShare = ibkrPrevMark - ibkrMark
          } else if ((optFresh[entry.symbol] > 0 || optToday[entry.symbol] > 0) && prevMkt > 0) {
            // A LIVE quote against yesterday's close. Both market, both current.
            dayOptPerShare = prevMkt - (optFresh[entry.symbol] || optToday[entry.symbol])
          } else if (openPrevUnderlying[ticker] > 0 && stockByTicker[ticker] > 0) {
            const mNow = modelOptionMark(entry, parsed, stockByTicker[ticker])
            const mPrev = modelOptionMark(entry, parsed, openPrevUnderlying[ticker])
            if (mNow > 0 && mPrev > 0) dayOptPerShare = mPrev - mNow
          }
          // Last resort: two daily prints. Deliberately BELOW the model, because
          // on a contract that barely trades neither print is necessarily from
          // the session it claims — a 2028 LEAP can carry a close from days ago
          // against a previous_close from days before that, and differencing
          // them invents a move that never happened. A short TQQQ $110 call read
          // roughly +$643 that way on a day worth about +$150, which flipped the
          // whole row positive while the stock was down 5%. The model tracks the
          // underlying and is the better answer for exactly these contracts.
          if (dayOptPerShare == null && optClose[entry.symbol] > 0 && prevMkt > 0
              && markBasis !== 'model') {
            dayOptPerShare = prevMkt - optClose[entry.symbol]
          }
          // Still nothing means no comparable pair at all. Subtracting a market
          // close from a MODEL mark measures the gap between model and market,
          // not a day's move — it persists whatever the stock did and never
          // reconciles. MRVL read -835 that way. Reporting nothing is honest.
          if (dayOptPerShare == null) {
            dayGapTickers.add(ticker)
            recordDayLeg(ticker, {
              symbol: entry.symbol, ...legIdent(parsed), contracts: effContracts, side: 'short',
              prevMark: prevMkt > 0 ? prevMkt : null, nowMark: currentOptionPrice,
              perShare: null, dollars: null, basis: null,
              reason: 'no pair of comparable prices at both ends of the day',
            })
          }
          if (dayOptPerShare != null) {
            const dollars = daySplit(entry.symbol, effContracts, 'short', dayOptPerShare, currentOptionPrice)
            openDailyByTicker[ticker] = (openDailyByTicker[ticker] || 0) + dollars
            const bs = dayBasisByTicker[ticker] || (dayBasisByTicker[ticker] = { market: 0, model: 0 })
            let legBasis
            if (savedPrev > 0 || (early && earlyPrev > 0)) { bs.market += 1; legBasis = 'market' }
            else if ((optFresh[entry.symbol] > 0 || optToday[entry.symbol] > 0) && prevMkt > 0) { bs.market += 1; legBasis = 'market' }
            else if (openPrevUnderlying[ticker] > 0 && stockByTicker[ticker] > 0) { bs.model += 1; legBasis = 'model' }
            else { bs.market += 1; legBasis = 'market' }     // two daily prints
            recordDayLeg(ticker, {
              symbol: entry.symbol, ...legIdent(parsed), contracts: effContracts, side: 'short',
              prevMark: savedPrev > 0 ? savedPrev : early && earlyPrev > 0 ? earlyPrev : prevMkt > 0 ? prevMkt : null, nowMark: currentOptionPrice,
              perShare: dayOptPerShare, dollars, basis: legBasis,
              // daySplit charges only the part held overnight the overnight move
              // and prices the rest from its entry price, so dollars can differ
              // from perShare x size. Flagged rather than left to look like an
              // arithmetic error in the popover.
              partial: Math.abs(dollars - dayOptPerShare * effContracts * 100) > 0.01,
            })
          }

          // Theta projection and price shock, via the shared helper so all three
          // leg loops put the same legs into both columns.
          projectAndShockLeg({
            ticker, parsed, mark: currentOptionPrice, S: stockByTicker[ticker],
            side: 'short', contracts: effContracts,
            // Short: premium kept less what it costs to buy back.
            pnlFromMark: (m) => (premiumPerShare - m) * shares,
          })
        }
      })

      // ── Long legs ──
      // Same four figures as the shorts above, with the sign the other way up: a
      // long gains when its mark RISES, so P&L is mark − cost rather than
      // premium − mark. Marked from the same quotes so the two sides of a spread
      // are comparable. No model fallback here — modelOptionMark anchors to a
      // short call's sale premium and has nothing to say about a bought
      // contract, so a leg with no mark contributes nothing rather than a guess.
      // Long legs always contribute TODAY'S MOVE, on both bases.
      //
      // Gating these behind the corrected basis was wrong for Day P&L. Open P&L
      // and Net + Open are cumulative figures that were calibrated on short legs
      // alone, so those stay as they were — but a DAY figure built from short
      // calls only isn't a different convention, it's a partial one. This
      // account holds far more bought contracts than sold (2,110 BTO against
      // 348 STO), so leaving them out left the day dominated by a minority of
      // the book and reading backwards against the broker on any real move.
      // Short legs the entries table missed. Priced the same way as everything
      // else; only the sign differs, because a short gains as the mark falls.
      uncoveredShorts.forEach(leg => {
        const ticker = leg.ticker
        if (!ticker) return
        // Same IBKR-first order as the short-call block above and as
        // open-positions. Leaving it out here priced uncovered short legs --
        // most of the book by count -- off a stale close while everything else
        // had moved to the live book, which is its own inconsistency.
        const ibkrLegQuote = ibkrBook(leg.parsed)
        const ibkrLegMark = ibkrLegQuote?.mid > 0 ? ibkrLegQuote.mid : null
        // Today's closing book sits between a live quote and a stale print, for
        // the same reason as the loop above.
        const early = ibkrLegMark == null ? closeFirst(leg.parsed, ticker, leg.symbol) : null
        const legClose = early || (ibkrLegMark == null && optFresh[leg.symbol] == null && !(optToday[leg.symbol] > 0)
          ? agedIbkrClose(leg.parsed, ticker) : null)
        let nowMark = ibkrLegMark ?? (early ? early.mark : optFresh[leg.symbol]) ?? legClose?.mark ?? optClose[leg.symbol] ?? null
        let shortBasis = ibkrLegMark != null ? 'ibkr'
          : early ? early.basis
          : optFresh[leg.symbol] != null ? 'quote'
          : optToday[leg.symbol] > 0 ? (agedAfterHours.has(leg.symbol) ? 'agedToday' : 'today')
          : legClose ? legClose.basis
          : optClose[leg.symbol] != null ? 'close' : null
        // Floored at exercise value, not merely defaulted to it when missing: a
        // stale quote can sit BELOW intrinsic, which is arbitrage, not a price.
        {
          const iv = intrinsicMark(leg.parsed, stockByTicker[ticker])
          if (iv > (nowMark || 0)) { nowMark = iv; shortBasis = 'intrinsic' }
        }
        // This return skips the OPEN figure as well as the day one, which is
        // why the two disagreed with nothing on screen to explain it.
        if (!(nowMark > 0)) {
          countLeg(ticker, false); dayGapTickers.add(ticker)
          // Recorded before the bail, not after. These legs have no mark from any
          // source, so they never reach the day-move code below — and they are
          // precisely the ones that make a day partial, so dropping them from the
          // breakdown would hide what the reader opened it to find.
          recordDayLeg(ticker, {
            symbol: leg.symbol, ...legIdent(leg.parsed), contracts: leg.contracts, side: 'short',
            prevMark: null, nowMark: null, perShare: null, dollars: null, basis: null,
            reason: 'no mark from any source for this contract',
          })
          return
        }
        countLeg(ticker, true)
        countSource(ticker, shortBasis)
        // These legs were absent from the market/model verdict as well — this is
        // most of the book by count, so a ticker could be marked entirely off
        // stale closes and still report "from real market prices".
        {
          const isMarket = shortBasis === 'ibkr' || shortBasis === 'quote' || shortBasis === 'today'
            || shortBasis === 'ibkrClose' || shortBasis === 'savedClose'
          const thisBasis = isMarket ? 'market' : 'model'
          const prev = openBasisByTicker[ticker]
          openBasisByTicker[ticker] = !prev ? thisBasis : prev === thisBasis ? thisBasis : 'mixed'
        }
        const shares = leg.contracts * 100
        openUnrealizedByTicker[ticker] =
          (openUnrealizedByTicker[ticker] || 0) + (leg.premiumPerShare - nowMark) * shares
        openPremiumByTicker[ticker] =
          (openPremiumByTicker[ticker] || 0) + leg.premiumPerShare * shares

        // Close Now, which this loop never contributed to. Short puts live only
        // here -- short_call_entries holds sold CALLS -- so every one of them was
        // missing from the column while being present in Open P&L. A partial exit
        // figure beside a complete valuation is the same trap as the theta gap.
        {
          const q = optQuote[leg.symbol]?.ask > 0 ? optQuote[leg.symbol]
            : ibkrLegQuote?.ask > 0 ? ibkrLegQuote : legClose?.book
          if (q?.ask > 0) {
            openExitByTicker[ticker] = (openExitByTicker[ticker] || 0) + (leg.premiumPerShare - q.ask) * shares
            if (q.mid > 0) {
              exitSpreadByTicker[ticker] = (exitSpreadByTicker[ticker] || 0) + (q.ask - q.mid) * shares
            }
          }
        }

        // Theta and the what-if. These legs were in NEITHER column before, while
        // being in Open P&L -- so for a ticker whose shorts are all of this kind
        // (every short put is, since short_call_entries only ever holds sold
        // calls) the panel differenced a complete Open P&L against a projection
        // that did not contain the position at all, and showed the result as
        // decay.
        projectAndShockLeg({
          ticker, parsed: leg.parsed, mark: nowMark, S: stockByTicker[ticker],
          side: 'short', contracts: leg.contracts,
          pnlFromMark: (m) => (leg.premiumPerShare - m) * shares,
        })

        // Today's move, on the same footing as every other leg. Leaving this
        // out was the other half of the same omission: CRCL's short $97 put
        // went 7.70 -> 4.15 for +355 on the day, and without it the ticker
        // reported roughly nothing against a real +244. A leg counted in the
        // cumulative figure but not the daily one is arguably worse than one
        // missing from both, because the two then disagree by a number nothing
        // on screen explains.
        // Match the baseline to the mark: an IBKR mark today is differenced
        // against yesterday's IBKR mid where we stored one, and only falls back
        // to the Polygon close when we don't — in which case today's Polygon
        // figure is used for both ends, so the pair still matches.
        // First choice: yesterday's saved closing book against the mark Net +
        // Open is using now (see prevSaved).
        const savedPrevShort = prevSaved(leg.parsed)
        const prevIbkr = ibkrLegMark != null ? ibkrPrev(leg.parsed) : null
        const nowForDay = savedPrevShort > 0 ? nowMark
          : (ibkrLegMark != null && prevIbkr == null)
            ? (optFresh[leg.symbol] ?? optClose[leg.symbol] ?? nowMark)
            : nowMark
        const prevMark = savedPrevShort ?? prevIbkr ?? (early ? closePrev(leg.parsed, early.book) : null) ?? optPrevClose[leg.symbol]
        if (prevMark > 0) {
          // Short: the position gains as the mark falls.
          const perShare = prevMark - nowForDay
          const dollars = daySplit(leg.symbol, leg.contracts, 'short', perShare, nowForDay)
          openDailyByTicker[ticker] = (openDailyByTicker[ticker] || 0) + dollars
          const bs = dayBasisByTicker[ticker] || (dayBasisByTicker[ticker] = { market: 0, model: 0 })
          bs.market += 1
          recordDayLeg(ticker, {
            symbol: leg.symbol, ...legIdent(leg.parsed), contracts: leg.contracts, side: 'short',
            prevMark, nowMark: nowForDay, perShare, dollars, basis: 'market',
            partial: Math.abs(dollars - perShare * leg.contracts * 100) > 0.01,
          })
        } else {
          // No comparable yesterday: say so rather than invent a move.
          dayGapTickers.add(ticker)
          recordDayLeg(ticker, {
            symbol: leg.symbol, ...legIdent(leg.parsed), contracts: leg.contracts, side: 'short',
            prevMark: null, nowMark: nowForDay, perShare: null, dollars: null, basis: null,
            reason: 'no prior mark to measure against',
          })
        }
      })

      openLongs.forEach(leg => {
        const ticker = leg.ticker
        if (!ticker) return
        const shares = leg.contracts * 100
        // A live IBKR book first, exactly as both short loops do.
        //
        // This was the last leg type still priced off Polygon alone while the
        // rest of the book had moved to the live book. Polygon refuses
        // /v3/quotes, so its "mid" here is derived from prints, and on a contract
        // that has not traded for days that is a stale close wearing a quote's
        // name. The comment on the uncovered-short loop records the measurement:
        // MRVL 370C Jun-28 closed 71.87 against a live 67.65/70.60, $275 a
        // contract. On a vertical that error no longer cancels between the legs
        // once only one side is priced from the live book -- which is the state
        // this leaves behind if the long side is excluded.
        const ibkrLongQuote = ibkrBook(leg.parsed)
        const ibkrLongMark = ibkrLongQuote?.mid > 0 ? ibkrLongQuote.mid : null
        const earlyLong = ibkrLongMark == null ? closeFirst(leg.parsed, ticker, leg.symbol) : null
        const longClose = earlyLong || (ibkrLongMark == null && optFresh[leg.symbol] == null && !(optToday[leg.symbol] > 0)
          ? agedIbkrClose(leg.parsed, ticker) : null)
        let nowMark = ibkrLongMark ?? (earlyLong ? earlyLong.mark : optFresh[leg.symbol]) ?? longClose?.mark ?? optClose[leg.symbol] ?? null
        // Which feed that came from. The short side has tracked this all along;
        // the long side never did, so on a book that is mostly bought contracts
        // the Open P&L source read as though only the short legs had one.
        // optClose is staleOptionMark — a print that may be days old — so it is
        // split from a print made TODAY. The short side already draws that line
        // and the two must agree, or the same feed reads as market on one leg
        // and an estimate on the other.
        let longBasis = ibkrLongMark != null ? 'ibkr'
          : earlyLong ? earlyLong.basis
          : optFresh[leg.symbol] != null ? 'quote'
          : optToday[leg.symbol] > 0 ? (agedAfterHours.has(leg.symbol) ? 'agedToday' : 'today')
          : longClose ? longClose.basis
          : optClose[leg.symbol] != null ? 'close' : null
        // Long legs have no model fallback — modelOptionMark is built from
        // short_call_entries — so when the option snapshot fails, every one of
        // them lands here. With far more bought contracts than sold, that is
        // most of the book leaving Open P&L at once. Exercise value is a poor
        // mark but an honest floor, and far better than nothing: a 74 put with
        // the stock at 72.15 is worth 1.85 whatever the data feed says — and it
        // is a floor, not just a default, because the feed's own quote came back
        // at 0.11 for exactly that contract.
        {
          const iv = intrinsicMark(leg.parsed, stockByTicker[ticker])
          if (iv > (nowMark || 0)) { nowMark = iv; longBasis = 'intrinsic' }
        }
        if (!(nowMark > 0)) {
          countLeg(ticker, false); dayGapTickers.add(ticker)
          recordDayLeg(ticker, {
            symbol: leg.symbol, ...legIdent(leg.parsed), contracts: leg.contracts, side: 'long',
            prevMark: null, nowMark: null, perShare: null, dollars: null, basis: null,
            reason: 'no mark from any source for this contract',
          })
          return
        }
        countLeg(ticker, true)
        countSource(ticker, longBasis)
        // Long legs join the market/model verdict too. They were left out of
        // it, so a ticker whose long legs came from stale closes still reported
        // whatever its short legs happened to be — and a name with no short
        // legs at all reported no basis whatever, which the panel renders the
        // same as "from real market prices".
        {
          // Same line as the short side: a live book, a live quote or a print
          // from today is market data; a stale close and exercise value are not.
          const isMarket = longBasis === 'ibkr' || longBasis === 'quote' || longBasis === 'today'
            || longBasis === 'ibkrClose' || longBasis === 'savedClose'
          const thisBasis = isMarket ? 'market' : 'model'
          const prev = openBasisByTicker[ticker]
          openBasisByTicker[ticker] = !prev ? thisBasis : prev === thisBasis ? thisBasis : 'mixed'
        }

        const S = stockByTicker[ticker]
        const expiry = `${leg.parsed.year}-${leg.parsed.month}-${leg.parsed.day}`
        const yrs = ms => ms / (365.25 * 24 * 3600 * 1000)
        const T0 = yrs(new Date(expiry).getTime() - Date.now())
        let sigma = null
        if (S > 0 && T0 > 0) {
          sigma = impliedVol(nowMark, S, leg.parsed.strike, T0, RISK_FREE_RATE, leg.parsed.type)
          if (!(sigma > 0)) sigma = 0.001
        }

        // Today's move, same order of preference as the short legs. Long:
        // dearer is better, so now − prev.
        //
        // This used to difference two daily prints with no model fallback,
        // which is the bug fixed for short legs and left here. On a contract
        // that barely trades neither print is necessarily from the session it
        // claims, so the difference is a move that never happened — and with
        // far more bought contracts than sold, those phantom moves dominated
        // the day and held its sign against the broker.
        const prevMark = optPrevClose[leg.symbol]
        let dayLongPerShare = null
        let basis = null
        // Best of all, and the same first choice as the short loops: a live IBKR
        // book at BOTH ends. Same source, same contract, one day apart, so there
        // is no gap between feeds to mistake for movement -- and it matches the
        // mark Open P&L is now using for this leg. Mixing an IBKR mark today
        // against a Polygon close yesterday put about +$1,500 across this book
        // the afternoon the live book was switched on, and it would repeat daily
        // rather than wash out.
        const prevIbkrLong = ibkrLongMark != null ? ibkrPrev(leg.parsed) : null
        const prevEarlyLong = earlyLong ? closePrev(leg.parsed, earlyLong.book) : null
        // First choice, as for the short legs: yesterday's saved closing book
        // against the mark Open P&L is using now (see prevSaved).
        const savedPrevLong = nowMark > 0 ? prevSaved(leg.parsed) : null
        if (savedPrevLong > 0) {
          dayLongPerShare = nowMark - savedPrevLong
          basis = 'market'
        } else if (earlyLong && prevEarlyLong > 0) {
          dayLongPerShare = nowMark - prevEarlyLong
          basis = 'market'
        } else if (ibkrLongMark != null && prevIbkrLong != null) {
          dayLongPerShare = ibkrLongMark - prevIbkrLong
          basis = 'market'
        } else if (optFresh[leg.symbol] > 0 && prevMark > 0) {
          dayLongPerShare = optFresh[leg.symbol] - prevMark
          basis = 'market'
        } else if (sigma != null && openPrevUnderlying[ticker] > 0) {
          // Same contract, same vol, yesterday's underlying — the move the
          // stock actually made, rather than the gap between two stale prints.
          const mPrev = repriceFromClose({
            type: leg.parsed.type, closeMark: nowMark,
            S0: S, S1: openPrevUnderlying[ticker], K: leg.parsed.strike,
            T0, T1: T0, sigma, r: RISK_FREE_RATE,
          })
          if (mPrev > 0) { dayLongPerShare = nowMark - mPrev; basis = 'model' }
        }
        if (dayLongPerShare == null && prevMark > 0 && optClose[leg.symbol] > 0
            && optFresh[leg.symbol] > 0) {
          dayLongPerShare = optClose[leg.symbol] - prevMark
          basis = 'market'
        }

        if (dayLongPerShare != null) {
          const dollars = daySplit(leg.symbol, leg.contracts, 'long', dayLongPerShare, nowMark)
          openDailyByTicker[ticker] = (openDailyByTicker[ticker] || 0) + dollars
          const bs = dayBasisByTicker[ticker] || (dayBasisByTicker[ticker] = { market: 0, model: 0 })
          bs[basis] += 1
          recordDayLeg(ticker, {
            symbol: leg.symbol, ...legIdent(leg.parsed), contracts: leg.contracts, side: 'long',
            prevMark: savedPrevLong > 0 ? savedPrevLong : prevMark > 0 ? prevMark : null, nowMark,
            perShare: dayLongPerShare, dollars, basis,
            partial: Math.abs(dollars - dayLongPerShare * leg.contracts * 100) > 0.01,
          })
        } else {
          // A leg we can't move honestly makes the whole ticker's day partial.
          dayGapTickers.add(ticker)
          recordDayLeg(ticker, {
            symbol: leg.symbol, ...legIdent(leg.parsed), contracts: leg.contracts, side: 'long',
            prevMark: prevMark > 0 ? prevMark : null, nowMark,
            perShare: null, dollars: null, basis: null,
            reason: 'no comparable prior mark for a bought contract',
          })
        }

        // Long: selling it takes the bid. Same source order as the shorts, and
        // the same reason -- Polygon serves no option quotes, so the IBKR book is
        // what gives this column anything to show.
        const lq = optQuote[leg.symbol]?.bid > 0 ? optQuote[leg.symbol]
          : ibkrLongQuote?.bid > 0 ? ibkrLongQuote : longClose?.book
        if (lq?.bid > 0) {
          openExitByTicker[ticker] = (openExitByTicker[ticker] || 0) + (lq.bid - leg.costPerShare) * shares
          if (lq.mid > 0) {
            exitSpreadByTicker[ticker] = (exitSpreadByTicker[ticker] || 0) + (lq.mid - lq.bid) * shares
          }
        }

        // Long legs count on BOTH bases now.
        //
        // They were gated to the corrected basis to protect figures calibrated
        // on short legs alone. That made sense when the long leg was an
        // occasional spread; it doesn't for a collar, where a bought put is
        // half the position by design. Excluding it meant Open P&L showed the
        // short call moving against a falling stock while the put that offsets
        // it — the whole point of holding it — contributed nothing.
        //
        // The projection and what-if below stay corrected-only: those are
        // forward-looking columns, not the position's current value.

        openUnrealizedByTicker[ticker] =
          (openUnrealizedByTicker[ticker] || 0) + (nowMark - leg.costPerShare) * shares

        // Theta and the what-if, through the same helper as both short loops.
        //
        // The `corrected` gate that used to sit here is gone. It kept long legs
        // out of these two columns on the default basis -- which the YTD panel
        // uses -- while Open P&L counted them. The panel differences the two to
        // show decay, so excluding a leg from one side and not the other does not
        // report slightly wrong decay: it reports that leg's entire P&L as
        // though it were decay. With far more bought contracts than sold, that
        // was most of the book, and it is the same argument the comment above
        // already makes for Day P&L -- a figure built from some of the legs is a
        // partial one, not a different convention.
        projectAndShockLeg({
          ticker, parsed: leg.parsed, mark: nowMark, S,
          side: 'long', contracts: leg.contracts,
          // Long: what it is worth now less what was paid.
          pnlFromMark: (m) => (m - leg.costPerShare) * shares,
        })
      })

      // Contracts CLOSED today. The loops above only see what is still open,
      // so a put held overnight and sold this afternoon dropped out of Day P&L
      // entirely -- its move from yesterday's close to the fill went nowhere,
      // while the broker counts it. On a day spent locking in gains on puts that
      // left the day reading far worse than the account: -3,800 against -2,000.
      //
      // Per contract and side, the whole day is
      //   value now - value at yesterday's close - paid today + received today.
      // The loops already booked held x (now - prev) + fresh x (now - entry)
      // for the N still open (held = min(prior, N), as daySplit splits it).
      // What's left touches no current mark:
      //   long:  closedFill - (prior - held) x prev - (opened - fresh) x entry
      //   short: the same with the sign turned over.
      Object.entries(dayBaseline).forEach(([symbol, b]) => {
        const sides = [
          { side: 'long', P: b.priorLong, O: b.openedLong, e: b.openedLongPrice, C: b.closedLong, cash: b.closedLongAmount },
          { side: 'short', P: b.priorShort, O: b.openedShort, e: b.openedShortPrice, C: b.closedShort, cash: b.closedShortAmount },
        ]
        // An expiry today closes the long side first, as the open book nets it.
        let exp = b.expiredToday || 0
        for (const s of sides) {
          const x = Math.min(exp, Math.max(0, s.P + s.O - s.C))
          s.C += x; exp -= x
        }
        for (const s of sides) {
          if (!(s.C > 0)) continue
          const parsed = parseOptionDescription(symbol)
          if (!parsed?.ticker) continue
          const ticker = parsed.ticker
          if (onlyTicker && ticker !== onlyTicker) continue
          const N = Math.max(0, s.P + s.O - s.C)
          const held = Math.min(s.P, N)
          const fresh = N - held
          const fromPrior = Math.max(0, s.P - held)
          const fromToday = Math.max(0, s.O - fresh)
          const prev = fromPrior > 0 ? (prevSaved(parsed) ?? (optPrevClose[symbol] > 0 ? optPrevClose[symbol] : null)) : 0
          if (fromPrior > 0 && !(prev > 0)) {
            // Expired-worthless puts often have no saved close; anything else
            // without a prior mark can't be moved honestly.
            if (s.cash === 0) continue
            dayGapTickers.add(ticker)
            continue
          }
          const longDollars = s.cash - fromPrior * prev * 100 - fromToday * (s.e || 0) * 100
          const dollars = s.side === 'long' ? longDollars : -longDollars
          openDailyByTicker[ticker] = (openDailyByTicker[ticker] || 0) + dollars
          recordDayLeg(ticker, {
            symbol, ...legIdent(parsed), contracts: s.C, side: s.side,
            // nowMark carries the average fill, which is where this leg ended.
            prevMark: fromPrior > 0 ? prev : null, nowMark: s.cash / (s.C * 100),
            perShare: null, dollars, basis: 'market',
            closedToday: true,
          })
        }
      })
    } else {
      // As-of view: open premium = credit still open on short legs, taken from the
      // LIFO leftover (positions still open on the as-of date). Open P&L is a
      // Black-Scholes ESTIMATE — the short call repriced at the underlying's close
      // on asOf (no historical option quotes exist to price it exactly).
      const shortEntryBySymbol = {}
      for (const e of databaseService.getShortCallEntries(userId, brokerFilter)) shortEntryBySymbol[e.symbol] = e
      const openShortLots = []
      Object.values(lifoStacks).forEach(stacks => {
        stacks.short.forEach(lot => {
          if (!(lot.remaining > 0) || !lot.parsed?.ticker) return
          openPremiumByTicker[lot.parsed.ticker] = (openPremiumByTicker[lot.parsed.ticker] || 0) + lot.remaining * lot.ppc
          openShortLots.push(lot)
        })
      })
      // Saved closing books from that very day price every open leg, bought or
      // sold, call or put. Before captures began (Nov 30, 2026) there are none,
      // and the estimate below is all there is; each ticker says which it got.
      const onDay = indexQuoteCloses(databaseService.getOptionQuoteCloses(asOf), asOf).latest
      const ibkrOnDay = Object.fromEntries(Object.entries({
        ...databaseService.getLatestIbkrOptionCloses(orderFlowOwner(), asOf),
        ...databaseService.getLatestIbkrOptionCloses(userId, asOf),
      }).filter(([, v]) => v.markDate === asOf))
      const savedOn = (parsed) => {
        const k = optionKey(parsed.ticker, `${parsed.year}-${parsed.month}-${parsed.day}`, parsed.strike, parsed.type)
        return pickCloseBook(ibkrOnDay[k], onDay[k])
      }
      const tally = (t, kind) => { const m = asOfMarksByTicker[t] || (asOfMarksByTicker[t] = { saved: 0, estimated: 0, missing: 0 }); m[kind] += 1 }
      const pricedFromSaved = new Set()
      Object.values(lifoStacks).forEach(stacks => {
        for (const side of ['short', 'long']) {
          for (const lot of stacks[side]) {
            if (!(lot.remaining > 0) || !lot.parsed?.ticker) continue
            const book = savedOn(lot.parsed)
            if (!book) continue
            const t = lot.parsed.ticker, shares = lot.remaining * 100, paid = lot.ppc / 100
            openUnrealizedByTicker[t] = (openUnrealizedByTicker[t] || 0) + (side === 'short' ? paid - book.mid : book.mid - paid) * shares
            pricedFromSaved.add(lot)
            tally(t, 'saved')
          }
        }
      })
      Object.values(lifoStacks).forEach(stacks => {
        for (const lot of [...stacks.short, ...stacks.long]) {
          if (lot.remaining > 0 && lot.parsed?.ticker && !pricedFromSaved.has(lot)
              && !(stacks.short.includes(lot) && lot.parsed.type === 'call')) tally(lot.parsed.ticker, 'missing')
        }
      })
      // Underlying close on the as-of date for the open tickers (cached historical).
      const openTickers = [...new Set(openShortLots.map(l => l.parsed.ticker))]
      const asOfUnderlying = {}
      await Promise.all(openTickers.map(async t => {
        try { const p = await priceService.getPriceForDate(t, asOf); if (p > 0) asOfUnderlying[t] = p } catch (e) { /* leave missing */ }
      }))
      openShortLots.forEach(lot => {
        const ticker = lot.parsed.ticker
        const underlying = asOfUnderlying[ticker]
        if (pricedFromSaved.has(lot)) return
        const entry = shortEntryBySymbol[lot.symbol] // short_call_entries are calls; puts skipped
        // Puts were counted above; only calls reach the estimate.
        if (!(underlying > 0) || !entry) { if (lot.parsed.type === 'call') tally(ticker, 'missing'); return }
        const mark = modelOptionMark(entry, lot.parsed, underlying, asOf)
        if (!(mark > 0)) { if (lot.parsed.type === 'call') tally(ticker, 'missing'); return }
        tally(ticker, 'estimated')
        const premiumPerShare = lot.ppc / 100
        const shares = lot.remaining * 100
        openUnrealizedByTicker[ticker] = (openUnrealizedByTicker[ticker] || 0) + (premiumPerShare - mark) * shares
      })
    }

    // Share legs the broker created FROM an option settlement, so a spread that
    // went to assignment can show what it actually cost. The option side alone
    // says C's 137/138 made +461.84; the 100 shares it forced you to buy at 138
    // are the rest of that trade, and they sit in stock P&L with nothing
    // connecting them back to the spread they came from.
    const settlementShares = databaseService.getSettlementShareTrades(userId, brokerFilter)
    // Plain share history, for working out what became of the stock an
    // assignment left behind. Same scope as settlementShares so the two agree.
    const shareTradesByTicker = databaseService.getShareTradesByTicker(userId, brokerFilter)
    const shareLegFor = (ticker, date, code) => {
      if (!['OASGN', 'OEXC', 'OEXCS'].includes(code)) return null
      const day = (d) => new Date(`${String(d).slice(0, 10)}T00:00:00Z`).getTime()
      const near = settlementShares.filter(s =>
        s.ticker === ticker && Math.abs(day(s.date) - day(date)) <= 86400000)
      if (!near.length) return null
      // Closest date wins when more than one settlement landed in the window.
      near.sort((a, b) => Math.abs(day(a.date) - day(date)) - Math.abs(day(b.date) - day(date)))
      return near[0]
    }

    /**
     * What happened to the shares an assignment left behind.
     *
     * Assignment on a short put buys you stock at the strike. Selling it again
     * is an ordinary trade the export never marks as connected, so its P&L
     * lands in stock P&L and the spread shows the assignment as a loss with the
     * recovery nowhere near it. Net stays correct; the spread's own number is
     * what misleads.
     *
     * So: the first opposing trade of at least the same size, on the same
     * ticker, on or after the settlement. That is an INFERENCE, not a fact —
     * sell 100 of 300 shares a week later and which 100 were "the assigned
     * ones" is an assumption. It is returned flagged so the caller can show it
     * as inferred beside the confirmed figure rather than silently folding it
     * into a number that is trusted.
     *
     * Deliberately narrow: nothing within 90 days, or no opposing trade at all,
     * returns null instead of reaching for a worse match.
     */
    const shareDisposalFor = (shareLeg) => {
      if (!shareLeg?.ticker || !(shareLeg.shares > 0)) return null
      const list = shareTradesByTicker[shareLeg.ticker]
      if (!Array.isArray(list) || !list.length) return null
      const settled = String(shareLeg.date).slice(0, 10)
      const dayMs = (d) => new Date(`${d}T00:00:00Z`).getTime()
      for (const s of list) {
        if (s.date < settled) continue
        if (s.bought === shareLeg.bought) continue          // same side is not a disposal
        if (s.shares + 1e-9 < shareLeg.shares) continue     // too small to cover it
        const gap = Math.round((dayMs(s.date) - dayMs(settled)) / 86400000)
        if (!Number.isFinite(gap) || gap > 90) return null
        const n = shareLeg.shares
        // Bought at the strike then sold: gain is the rise. Sold at the strike
        // (a call assignment) then bought back: gain is the fall.
        const pnl = shareLeg.bought
          ? (s.price - shareLeg.price) * n
          : (shareLeg.price - s.price) * n
        return {
          date: s.date, shares: n, price: s.price, dayGap: gap,
          pnl: Math.round(pnl * 100) / 100,
          partial: s.shares > shareLeg.shares + 1e-9,
          inferred: true,
        }
      }
      return null
    }

    // Group realized P&L by underlying, split by short/long x call/put, date-filtered
    const byUnderlying = {}
    allTrades.forEach(t => {
      const parsed = parseOptionDescription(t.symbol || '')
      const ticker = parsed?.ticker || (t.symbol || '').split(' ')[0].toUpperCase()
      if (!ticker || ticker.length > 6 || !/^[A-Z]+$/.test(ticker)) return
      const effectiveStart = perSymbolDates[ticker] || globalStart
      if (!byUnderlying[ticker]) {
        byUnderlying[ticker] = {
          ticker, startDate: effectiveStart,
          realizedShortCalls: 0, realizedLongCalls: 0,
          realizedShortPuts: 0, realizedLongPuts: 0,
          // The settlement slice of totalRealized — reported so the panel can
          // show what expiries cost WITHOUT adding a term to Net. It is a
          // subset, never an addend: Net stays Stock P&L + Stock Realized +
          // Options Total.
          realizedExpired: 0,
          // Booked THIS WEEK on short calls — premium kept on ones that expired
          // or were bought back since Monday. A subset of Options Total scoped
          // by date, never a term of Net.
          shortCallsThisWeek: 0, shortCallsLastWeek: 0,
          optionsThisWeek: 0, optionsLastWeek: 0,
          realizedExpiredCalls: 0, realizedExpiredPuts: 0,
          // The vertical-spread slice of totalRealized: both legs of every
          // spread, so the figure is what the spread actually made — the credit
          // kept less what the protective leg cost. A subset like the two
          // above, never an addend.
          realizedSpreads: 0, realizedSpreadCalls: 0, realizedSpreadPuts: 0,
          // Which contracts were counted as spread legs, for ?ticker= to show.
          // "I don't remember trading a spread there" is the right question to
          // ask of a number like this, and it deserves an answer more specific
          // than the total.
          spreadLegDetail: [],
          totalRealized: 0, tradeCount: 0
        }
      }
      const entry = byUnderlying[ticker]
      entry.startDate = perSymbolDates[ticker] || globalStart
      if (t.trans_date < effectiveStart) return
      const tc = (t.trans_code || '').toUpperCase()
      const isClosing = ['STC', 'BTC', 'OEXP', 'OASGN', 'OEXC', 'OEXCS'].includes(tc)
      const optionType = parsed?.type || null
      entry.tradeCount++
      if (isClosing && t._realizedPnl != null) {
        entry.totalRealized += t._realizedPnl
        if (['OEXP', 'OASGN', 'OEXC', 'OEXCS'].includes(tc)) {
          entry.realizedExpired += t._realizedPnl
          // Split by contract type: puts and calls expire for opposite reasons,
          // and on a book that buys puts and sells calls the two halves say
          // different things about the same year.
          if (optionType === 'call') entry.realizedExpiredCalls += t._realizedPnl
          else if (optionType === 'put') entry.realizedExpiredPuts += t._realizedPnl
        }
        if (t._spreadLeg) {
          entry.realizedSpreads += t._realizedPnl
          if (optionType === 'call') entry.realizedSpreadCalls += t._realizedPnl
          else if (optionType === 'put') entry.realizedSpreadPuts += t._realizedPnl
          if (entry.spreadLegDetail.length < 100) {
            const shareLeg = shareLegFor(ticker, t.trans_date, tc)
            entry.spreadLegDetail.push({
              contract: t.symbol, closed: t.trans_date, code: tc,
              side: t._closingShort ? 'short' : 'long',
              pnl: Math.round(t._realizedPnl * 100) / 100,
              // Shared by the two legs of one spread.
              pair: t._spreadPair ?? null,
              strike: parsed?.strike ?? null,
              type: optionType,
              expiry: parsed ? `${parsed.year}-${parsed.month}-${parsed.day}` : null,
              // Present only where the broker itself tied shares to this
              // settlement — a fact, straight from the export.
              ...(shareLeg ? { shares: shareLeg } : {}),
              // What became of those shares afterwards. An INFERENCE, flagged
              // as one: the export never marks a sale as "the shares I was
              // assigned", so this is the first opposing trade of at least the
              // same size within 90 days. Kept separate from `pnl` above so the
              // confirmed figure stays confirmed and Net is untouched.
              ...(shareLeg ? (() => {
                const d = shareDisposalFor(shareLeg)
                return d ? { shareDisposal: d } : {}
              })() : {}),
            })
          }
        }
        if (optionType === 'call' && t._closingShort) {
          const d = String(t.trans_date || '')
          if (d >= thisMonday) entry.shortCallsThisWeek += t._realizedPnl
          else if (d >= lastMonday) entry.shortCallsLastWeek += t._realizedPnl
        }
        // Every option leg closed this week, not only short calls. "How much did
        // I make on this name this week" is a question about the position, and on
        // a book of verticals the short call alone is one leg of it.
        {
          const d = String(t.trans_date || '')
          if (d >= thisMonday) entry.optionsThisWeek += t._realizedPnl
          else if (d >= lastMonday) entry.optionsLastWeek += t._realizedPnl
        }
        if (optionType === 'call') {
          if (t._closingShort) entry.realizedShortCalls += t._realizedPnl
          else entry.realizedLongCalls += t._realizedPnl
        } else if (optionType === 'put') {
          if (t._closingShort) entry.realizedShortPuts += t._realizedPnl
          else {
            entry.realizedLongPuts += t._realizedPnl
            bookLongPut(entry.longPutSplit ||= emptyLongPuts(), {
              code: tc, pnl: t._realizedPnl, cost: t._costBasis, proceeds: t._proceeds,
              contracts: t._matchedContracts, spreadLeg: !!t._spreadLeg,
            })
          }
        }
      }
    })

    // Only keep tickers with at least one option trade on/after the effective start date.
    // tradeCount is incremented only for trades that pass the start-date filter above, so
    // this drops anything not traded after the start date (including open-premium-only tickers).
    Object.keys(byUnderlying).forEach(ticker => {
      if (!(byUnderlying[ticker].tradeCount > 0)) delete byUnderlying[ticker]
    })

    // Stock positions + prices — as of the chosen date, or live. Position/cost bounded
    // to trades on/before asOf; price is that day's historical close (else live).
    // 'corrected' opts into the accounting fixes; anything else keeps the
    // original behaviour. The Options YTD panel is read daily and calibrated on
    // the original figures, so it stays on them and the Dashboard asks for the
    // corrected tally instead — the two legitimately differ.
    const stockPositions = databaseService.getStockPositionsWithCost(
      userId, asOf, brokerFilter, corrected ? 'fifo' : 'average')
    if (onlyTicker) Object.keys(stockPositions).forEach(t => { if (t !== onlyTicker) delete stockPositions[t] })
    const stockCostOverrides = databaseService.getCostOverrides(userId, brokerFilter)
    // Scoped to the panel's period and broker, like realized OPTION P&L already
    // is. The question this panel answers is "where am I since I started",
    // not "what is my tax liability for the year" — an all-time figure answers
    // the second and buries the first.
    const stockRealized = databaseService.getStockRealizedPnL(
      userId, stockCostOverrides, asOf, brokerFilter, globalStart, perSymbolDates)

    // Dividends per underlying, scoped to the same window as realized stock
    // P&L. They have been sitting in cash_activity with the ticker attached
    // since the first import and nothing ever read them per symbol, so a name
    // that pays real money — BAC, WFC, C — showed none of it in this panel.
    // Note: the period start here is the global one. Per-symbol start dates are
    // not applied to dividends yet; they are unused on this account, and doing
    // it properly means grouping the rows by date rather than by ticker.
    const dividendsByTicker = databaseService
      .getDividendsByTicker(userId, brokerFilter, globalStart, asOf).byTicker

    // A manual cost sets the basis at the period start; shares bought after it
    // come in at what was actually paid. Without this, HOOD's 100 repurchased at
    // $110.48 were priced at the $84.31 override and showed +$2,048 when the lot
    // was down $569. Only names with an override are affected.
    const effectiveCost = databaseService.getStockEffectiveCost(
      userId, stockCostOverrides, asOf, brokerFilter, globalStart, perSymbolDates)
    // A typed override is literal: 93 means 93. It used to sit BEHIND the
    // blended figure, so an override of 93 on a name with later trades was
    // silently rewritten (93 -> 92.50) and nothing on screen said so — the edit
    // looked like it had been rejected. effectiveCost is still computed and
    // returned as stockCostComputed so the panel can show what blending would
    // have given, but it no longer overrules what was typed.
    const basisFor = (ticker, sp) =>
      sp ? (stockCostOverrides[ticker] || effectiveCost[ticker] || sp.avgCost) : null

    // Rows so far come only from option activity, so a stock held without any
    // options never appeared at all. Add those as stock-only rows.
    // getStockPositionsWithCost already filters to HAVING position > 0, so this
    // can only introduce currently-held names — sold-out tickers never appear
    // and the panel doesn't accumulate history.
    Object.keys(stockPositions).forEach(ticker => {
      if (byUnderlying[ticker]) return
      if (!(stockPositions[ticker]?.position > 0)) return
      byUnderlying[ticker] = {
        ticker, startDate: perSymbolDates[ticker] || globalStart,
        realizedShortCalls: 0, realizedLongCalls: 0,
        realizedShortPuts: 0, realizedLongPuts: 0,
        totalRealized: 0, tradeCount: 0,
        stockOnly: true,
      }
    })
    const allTickers = [...new Set([...Object.keys(byUnderlying), ...Object.keys(stockPositions)])]
    // Price at the START of the window. stockUnrealizedPnL is gain since
    // PURCHASE, which ignores the selected period entirely — a name bought
    // years ago shows its whole lifetime move no matter what period is chosen.
    // This gives callers a genuinely period-scoped figure instead.
    const periodStartPrices = {}
    if (!asOf && allTickers.length > 0 && req.query.startDate) {
      await Promise.all(allTickers.map(async t => {
        try {
          const p = await priceService.getPriceForDate(t, globalStart)
          if (p > 0) periodStartPrices[t] = p
        } catch { /* no historical price — caller falls back */ }
      }))
    }

    const stockPrices = {}
    if (allTickers.length > 0 && asOf) {
      // Historical close on the as-of date.
      await Promise.all(allTickers.map(async t => {
        try { const p = await priceService.getPriceForDate(t, asOf); if (p > 0) stockPrices[t] = p } catch (e) { /* leave missing */ }
      }))
    } else if (allTickers.length > 0) {
      try {
        const fetched = await priceService.fetchPrices(allTickers)
        allTickers.forEach(t => { if (fetched[t] > 0) stockPrices[t] = fetched[t] })
      } catch (e) {
        console.warn('YTD price fetch failed:', e.message)
        const cached = priceService.getCurrentPrices()
        allTickers.forEach(t => { if (cached[t] > 0) stockPrices[t] = cached[t] })
      }
    }

    // Fill any missing prices from the in-memory cache (live view only).
    if (!asOf) {
      const cachedPrices = priceService.getCurrentPrices()
      allTickers.forEach(t => { if (!stockPrices[t] && cachedPrices[t] > 0) stockPrices[t] = cachedPrices[t] })
      // And let a fresh overnight mark win outright: it is a live print from
      // IBKR, where the others are a cache that stopped at the close. An as-of
      // request is asking about a past date and must never see tonight's price.
      let marked = 0
      allTickers.forEach(t => {
        const m = overnightMark(req.user.userId, t) || overnightMark(orderFlowOwner(), t)
        if (m) { stockPrices[t] = m.last; marked++ }
      })
      if (marked > 0) console.log(`YTD: ${marked} ticker(s) priced from overnight marks`)
    }
    const pricesFetched = Object.keys(stockPrices).filter(t => stockPrices[t] > 0).length
    console.log(`YTD${asOf ? ` (as of ${asOf})` : ''}: ${Object.keys(stockPositions).length} stock positions, ${allTickers.length} tickers, ${pricesFetched} prices`)

    // Week to date, measured from the last close BEFORE this Monday.
    //
    // Replaces fetchWeeklyChange, which asked Yahoo's v7 spark endpoint for a
    // trailing five days. Two problems: v7 answers 401 now -- the same family
    // that stopped Current Stock updating -- so the column was simply blank; and
    // a trailing five days is not "this week", which is the question being
    // asked. getPriceForDate walks back to the last real session, so a Monday
    // holiday resolves to the Friday before it rather than coming back empty.
    const weekStartPrices = {}
    if (allTickers.length > 0 && !asOf) {
      // The calendar day before Monday. getPriceForDate walks back from there to
      // the last real session, so Sunday resolves to Friday's close. Computed
      // here rather than with the dayBefore helper below, which is declared
      // further down and inside a narrower block.
      const refDate = (() => {
        const d = new Date(`${thisMonday}T00:00:00Z`)
        d.setUTCDate(d.getUTCDate() - 1)
        return d.toISOString().slice(0, 10)
      })()
      await Promise.all(allTickers.map(async t => {
        try {
          const px = await priceService.getPriceForDate(t, refDate)
          if (px > 0) weekStartPrices[t] = px
        } catch (e) { /* no reference close: the column reports nothing rather than guessing */ }
      }))
    }

    // Weekly/daily change are "today"-relative — only for the live view.
    let weeklyChange = {}
    let dailyChange = {}
    if (allTickers.length > 0 && !asOf) {
      try { weeklyChange = await priceService.fetchWeeklyChange(allTickers) } catch (e) { console.warn('YTD weekly change fetch failed:', e.message) }
      try { dailyChange = await priceService.fetchDailyChange(allTickers) } catch (e) { console.warn('YTD daily change fetch failed:', e.message) }
    }
    const stockDayFlows = asOf ? {} : databaseService.getStockDayFlows(userId, todayStrLocal(), brokerFilter)

    const r2raw = n => Math.round(n * 100) / 100
    // Record today's open short-call value, and read the two weekly baselines.
    //
    // Recorded here rather than from a background job so both ends of a week are
    // measured by the SAME code path — the whole reason for storing it instead
    // of re-modelling the past. Only on the live view: an as-of request is
    // asking about a past date and must not overwrite today's row. Skipped when
    // marks are unavailable, since a snapshot of nothing is worse than a gap.
    let weekChangeByTicker = {}, lastWeekChangeByTicker = {}, snapshotNote = null
    // Same for the WHOLE open option position, which is what "how did my
    // options do this week" actually asks. The short-call history alone misses
    // the long puts, the long call legs and the short puts -- on a book of
    // verticals, most of it.
    let optOpenWeekChange = {}, optOpenLastWeekChange = {}, optOpenBasisAt = {}
    if (!asOf) {
      try {
        const today = todayStrLocal()
        const rows = Object.entries(openShortCallPnlByTicker)
          .map(([ticker, openPnl]) => ({ ticker, openPnl: r2raw(openPnl) }))
        if (rows.length) databaseService.recordShortCallPnl(userId, today, rows)

        // Only tickers whose legs were actually priced. A snapshot built on a
        // leg that could not be marked is a smaller number pretending to be the
        // position, and differencing against it next week would report the gap
        // as movement.
        const allRows = Object.entries(openUnrealizedByTicker)
          .filter(([ticker]) => (openLegGaps[ticker]?.unpriced || 0) === 0)
          .map(([ticker, openPnl]) => ({
            ticker, openPnl: r2raw(openPnl),
            legs: openLegGaps[ticker]?.priced || null,
            markBasis: openBasisByTicker[ticker] || null,
          }))
        if (allRows.length) databaseService.recordOpenOptionPnl(userId, today, allRows)
        if (allRows.length) databaseService.recordOpenOptionPnlByBroker(userId, today, brokerFilter || 'all', allRows)

        const dayBefore = (iso) => {
          const [y, m, d] = iso.split('-').map(Number)
          const dt = new Date(y, m - 1, d - 1)
          return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
        }
        const atThisMonday = {}
        databaseService.getShortCallPnlAsOf(userId, dayBefore(thisMonday))
          .forEach(r => { atThisMonday[r.ticker] = r.open_pnl })
        const atLastMonday = {}
        databaseService.getShortCallPnlAsOf(userId, dayBefore(lastMonday))
          .forEach(r => { atLastMonday[r.ticker] = r.open_pnl })

        // The all-leg version of the same two baselines.
        const allAtThisMonday = {}, allAtLastMonday = {}
        databaseService.getOpenOptionPnlAsOf(userId, dayBefore(thisMonday))
          .forEach(r => { allAtThisMonday[r.ticker] = r; })
        databaseService.getOpenOptionPnlAsOf(userId, dayBefore(lastMonday))
          .forEach(r => { allAtLastMonday[r.ticker] = r })
        for (const [ticker, nowPnl] of Object.entries(openUnrealizedByTicker)) {
          const a = allAtThisMonday[ticker]
          if (a) {
            optOpenWeekChange[ticker] = r2raw(nowPnl - a.open_pnl)
            // Which basis the OLDER mark was on. Today's is reported separately;
            // a delta is only as good as the weaker of its two ends.
            optOpenBasisAt[ticker] = a.mark_basis || null
          }
          const b = allAtLastMonday[ticker]
          if (b) optOpenLastWeekChange[ticker] = r2raw(nowPnl - b.open_pnl)
        }

        // Null, not zero, when there is no baseline. A missing history is not a
        // week with no movement, and showing 0 would read as one.
        Object.keys(openShortCallPnlByTicker).forEach(t => {
          if (atThisMonday[t] != null) weekChangeByTicker[t] = r2raw(openShortCallPnlByTicker[t] - atThisMonday[t])
          if (atThisMonday[t] != null && atLastMonday[t] != null) {
            lastWeekChangeByTicker[t] = r2raw(atThisMonday[t] - atLastMonday[t])
          }
        })
        if (!Object.keys(atThisMonday).length) {
          snapshotNote = 'No snapshot from before this Monday yet — the weekly change fills in once a week of history exists.'
        }
      } catch (e) {
        console.warn('short call P&L snapshot failed:', e.message)
      }
    }

    const r2 = n => Math.round(n * 100) / 100
    const result = Object.values(byUnderlying)
      .map(e => {
        const sp = stockPositions[e.ticker]
        const cp = stockPrices[e.ticker] || null
        const wk = weeklyChange[e.ticker]
        const dc = dailyChange[e.ticker]
        // Today's mark-to-market move (EOD close → now): shares × stock day move +
        // the option side accumulated above (contracts × 100 × option day move).
        // Shares traded today: the held-now term alone dropped anything sold
        // today and charged shares bought today the move from a close they never
        // saw. Whole day = N*now - P*prev - bought$ + sold$, and with
        // P = N - boughtQty + soldQty that is the held-now term plus
        // (boughtQty - soldQty)*prev - bought$ + sold$.
        const fl = !asOf ? stockDayFlows[e.ticker] : null
        const flowAdj = fl && dc && dc.prevClose > 0
          ? ((fl.boughtQty || 0) - (fl.soldQty || 0)) * dc.prevClose - (fl.boughtAmount || 0) + (fl.soldAmount || 0)
          : 0
        const dayStockPnl = (sp && sp.position > 0 && dc && dc.prevClose > 0)
          ? r2(sp.position * (dc.current - dc.prevClose) + flowAdj)
          : (fl && dc && dc.prevClose > 0 ? r2(flowAdj) : null)
        const dayOptionPnl = openDailyByTicker[e.ticker] != null ? r2(openDailyByTicker[e.ticker]) : null
        // A day is only reportable when every side of the position is in it.
        // Shares held but no daily price left dayStockPnl null, and this then
        // published the OPTION side alone as though it were the whole day. On a
        // down day that inverts the answer — the stock falls while short options
        // gain — so the column read positive against a broker's -2,200. A
        // missing half is not a small error in a total, it is a different
        // number. Report nothing and say why instead.
        // Two different kinds of missing, and only one justifies withholding.
        //
        // No daily STOCK price while shares are held is the dangerous one: the
        // total then reduces to the option side alone, which on a down day
        // carries the opposite sign. That still reports nothing.
        //
        // An option leg that couldn't be priced is not the same thing. The
        // total is a little incomplete, not inverted — and refusing it while
        // showing both halves beside it was the worst of both: the parts were
        // there and the sum wasn't.
        const missingStockDay = !!(sp && sp.position > 0) && dayStockPnl == null
        const partialLegs = dayGapTickers.has(e.ticker)
        const dayPnl = missingStockDay ? null
          : (dayStockPnl != null || dayOptionPnl != null)
            ? r2((dayStockPnl || 0) + (dayOptionPnl || 0)) : null
        // Only surface realized stock P&L for CLOSED positions (no open shares) — e.g. JPM.
        // Open positions keep showing just their unrealized (open-share) gain, as before, so
        // active names aren't inflated by all-time realized gains.
        const isOpen = sp && sp.position > 0
        return {
          ...e,
          // True when this row has option activity in the window; false for the
          // stock-only rows added above. Drives the All / Has options / Stock
          // only view filter.
          hasOptions: !e.stockOnly && e.tradeCount > 0,
          realizedShortCalls: r2(e.realizedShortCalls),
          realizedLongCalls: r2(e.realizedLongCalls),
          realizedShortPuts: r2(e.realizedShortPuts),
          realizedLongPuts: r2(e.realizedLongPuts),
          totalRealized: r2(e.totalRealized),
          // What Options Total is made of. Already accumulated above, and
          // summing to totalRealized by construction; carried so the panel can
          // break the number down instead of leaving "is this short calls or
          // puts?" unanswerable from the screen.
          optionSplit: {
            shortCalls: r2(e.realizedShortCalls || 0),
            longCalls: r2(e.realizedLongCalls || 0),
            shortPuts: r2(e.realizedShortPuts || 0),
            longPuts: r2(e.realizedLongPuts || 0),
          },
          longPutSplit: e.longPutSplit || null,
          // A SUBSET of totalRealized, not a separate term of Net.
          realizedExpired: r2(e.realizedExpired),
          optionsThisWeek: r2(e.optionsThisWeek),
          // Mark-to-market move on legs still OPEN, since last week's close.
          // Null when there is no snapshot that far back -- a missing baseline is
          // not a week without movement, and 0 would read as one.
          optionsOpenWeekChange: optOpenWeekChange[e.ticker] ?? null,
          optionsOpenLastWeekChange: optOpenLastWeekChange[e.ticker] ?? null,
          optionsOpenWeekBasis: optOpenBasisAt[e.ticker] ?? null,
          optionsLastWeek: r2(e.optionsLastWeek),
          shortCallsThisWeek: r2(e.shortCallsThisWeek),
          shortCallsLastWeek: r2(e.shortCallsLastWeek),
          // Mark-to-market movement on open short calls. Null when there is no
          // snapshot old enough to measure against.
          shortCallsWeekChange: weekChangeByTicker[e.ticker] ?? null,
          shortCallsLastWeekChange: lastWeekChangeByTicker[e.ticker] ?? null,
          realizedExpiredCalls: r2(e.realizedExpiredCalls),
          realizedExpiredPuts: r2(e.realizedExpiredPuts),
          // Also a SUBSET of totalRealized — both legs of each vertical.
          realizedSpreads: r2(e.realizedSpreads),
          realizedSpreadCalls: r2(e.realizedSpreadCalls),
          realizedSpreadPuts: r2(e.realizedSpreadPuts),
          openPremium: r2(openPremiumByTicker[e.ticker] || 0),
          openUnrealizedPnL: openUnrealizedByTicker[e.ticker] != null ? r2(openUnrealizedByTicker[e.ticker]) : null,
          // As-of only: how this ticker's open legs were priced that day.
          asOfMarks: asOf ? asOfMarksByTicker[e.ticker] || null : undefined,
          // Open P&L projected forward on theta alone (underlying held flat).
          // { "1": {pnl, expiredLegs, totalLegs}, "2": …, "3": … }
          // Open option P&L if this underlying moved x% right now, keyed by
          // percent. The stock side isn't here on purpose: shares reprice
          // linearly, so the caller can shift them itself without a round trip.
          openScenario: SCENARIO_MOVES.reduce((acc, m) => {
            const v = openScenarioByTicker[m][e.ticker]
            if (v != null) acc[m] = r2(v)
            return acc
          }, {}),
          // Sorted biggest contributor first at the longest horizon, so whatever
          // explains the figure is at the top wherever the reader has the chips
          // set. Legs are few per ticker, so one order serves all horizons.
          // Non-null when some close could not be fully matched against the
          // opening history, so the reader knows the realized figure beside it
          // covers only part of what was traded.
          unmatchedCloses: unmatchedClosesByTicker[e.ticker] || null,
          projectionLegs: (projectionLegsByTicker[e.ticker] || null)?.slice().sort((a, b) => {
            const last = PROJECT_HORIZONS[PROJECT_HORIZONS.length - 1].key
            return Math.abs(b.byHorizon[last]?.pnl ?? 0) - Math.abs(a.byHorizon[last]?.pnl ?? 0)
          }) || null,
          openProjected: PROJECT_HORIZONS.reduce((acc, h) => {
            const v = openProjectedByTicker[h.key][e.ticker]
            if (v != null) {
              const legs = openProjectedLegs[h.key][e.ticker] || { expired: 0, total: 0 }
              acc[h.key] = { pnl: r2(v), expiredLegs: legs.expired, totalLegs: legs.total }
            }
            return acc
          }, {}),
          stockPosition: sp?.position ?? null,
          stockAvgCost: sp?.avgCost ?? null,
          stockCurrentPrice: cp,
          // Yesterday's close, for the Stock Price column's $ change on the day.
          // Live view only -- dailyChange is never fetched for an as-of date.
          stockPrevClose: dc && dc.prevClose > 0 ? dc.prevClose : null,
          // Manual avg-cost overrides are honoured here. They were applied only
          // in the Positions panel's own render, so every other consumer — the
          // charts especially — silently used the computed cost instead.
          stockUnrealizedPnL: sp && cp
            ? r2(sp.position * (cp - basisFor(e.ticker, sp)))
            : null,
          stockCostUsed: basisFor(e.ticker, sp),
          stockCostIsOverride: !!stockCostOverrides[e.ticker],
          // What the override would have become if blended with the trades made
          // after the period start. No longer used as the basis — surfaced so
          // the panel can show the difference instead of hiding it.
          stockCostComputed: effectiveCost[e.ticker] || null,
          stockCostIsBlended: !!effectiveCost[e.ticker]
            && effectiveCost[e.ticker] !== stockCostOverrides[e.ticker],
          // Movement over the selected period on the shares currently held —
          // shares x (price now - price at period start). Null when there's no
          // historical price, so callers can tell "no data" from "no move".
          stockPeriodPnl: (sp && cp && periodStartPrices[e.ticker] > 0)
            ? r2(sp.position * (cp - periodStartPrices[e.ticker]))
            : null,
          periodStartPrice: periodStartPrices[e.ticker] ?? null,
          // Shown whether or not shares are still held.
          //
          // It used to appear only once a position was fully closed, so selling
          // part of a holding moved money out of view: PLTR read 8,000 and then
          // 2,000 the moment 100 shares were sold, because the gain on them
          // stopped being rendered anywhere. Now that the figure is scoped to
          // the period and booked at the cost prevailing at each sale, there is
          // nothing to protect against — it's this period's realized gain, not
          // years of accumulated history.
          stockRealizedPnL: stockRealized[e.ticker] != null ? r2(stockRealized[e.ticker]) : null,
          // Kept as an alias so the Stock Realized column keeps working; it is
          // now the same figure as stockRealizedPnL, which is no longer gated.
          stockRealizedAll: stockRealized[e.ticker] != null ? r2(stockRealized[e.ticker]) : null,
          // Reported BESIDE Net, never inside it. Net is Stock P&L + Options
          // Total, and that identity is what every reconciliation of this table
          // has been done against — a third term added quietly would break all
          // of them at once.
          dividends: dividendsByTicker[e.ticker] ?? null,
          weeklyChangePct: wk ? wk.pct : null,
          weeklyChange: wk ? wk.change : null,
          // The close this week is measured from. Dollars are left to the caller
          // so the share count and current price come from the same resolution
          // every other dollar figure in the panel uses -- manual overrides
          // included. Computing them here would quietly ignore those.
          weekStartPrice: weekStartPrices[e.ticker] ?? null,
          dayPnl,
          dayStockPnl,
          dayOptionPnl,
          // True when shares are held but no daily price arrived, so the day
          // can't be reported. Surfaced rather than hidden: the failure mode it
          // replaces was silent and inverted the sign.
          dayIncomplete: missingStockDay,
          // Shown but not whole: at least one option leg had no usable move.
          dayPartial: partialLegs && !missingStockDay,
          // 'market' when every option leg's day move came from real prints at
          // both ends, 'model' when none did, 'mixed' in between. A model-derived
          // day move is an estimate of the move, not the move — worth being able
          // to see when a figure disagrees with the broker.
          // Which basis today's OPEN P&L rests on for this ticker: a real market
          // mark, or a model estimate. Reported so an estimate reads as one
          // rather than as a measurement.
          openMarkBasis: openBasisByTicker[e.ticker] || null,
          // The same question answered precisely: how many legs came from which
          // feed. { ibkr, quote, today, agedClose, model, close, intrinsic },
          // keys present only when non-zero. Lets the panel name the source on
          // hover instead of only grading it market vs model.
          openMarkSources: openSourceByTicker[e.ticker] || null,
          // The Open P&L twin of dayPartial. Legs that could not be priced were
          // dropped, so the figure beside this is a part of the position rather
          // than the whole of it.
          openLegsPriced: openLegGaps[e.ticker]?.priced || 0,
          openLegsUnpriced: openLegGaps[e.ticker]?.unpriced || 0,
          openIncomplete: (openLegGaps[e.ticker]?.unpriced || 0) > 0,
          // Null when no two-sided quote was available for any leg — an absent
          // figure is honest, a mid dressed up as an exit price is not.
          openExitPnL: openExitByTicker[e.ticker] != null ? r2(openExitByTicker[e.ticker]) : null,
          exitSpreadCost: exitSpreadByTicker[e.ticker] != null ? r2(exitSpreadByTicker[e.ticker]) : null,
          // Leg by leg behind Day Options, sorted biggest mover first — the one
          // that explains the total is the one you want at the top. Legs with no
          // honest move carry dollars: null and a reason, and sort last.
          dayOptionLegs: (openDayLegsByTicker[e.ticker] || null)?.slice().sort((a, b) =>
            (b.dollars == null ? -Infinity : Math.abs(b.dollars)) -
            (a.dollars == null ? -Infinity : Math.abs(a.dollars))) || null,
          dayOptionBasis: (() => {
            const bs = dayBasisByTicker[e.ticker]
            if (!bs) return null
            if (bs.model === 0) return 'market'
            if (bs.market === 0) return 'model'
            return 'mixed'
          })(),
          dayStockChangePct: dc ? dc.pct : null
        }
      })
      .sort((a, b) => b.totalRealized - a.totalRealized)

    // ?ticker=MRVL narrows the response to one name. Reusing this endpoint
    // rather than a parallel debug route means the decomposition is the panel's
    // own arithmetic by construction — a separate route could drift and then
    // "agree" with a bug instead of exposing it.
    if (req.query.ticker) {
      const t = String(req.query.ticker).toUpperCase()
      // result is an ARRAY (Object.values above), not a map — look it up by field.
      const row = result.find(r => String(r.ticker).toUpperCase() === t)
      if (!row) {
        return res.json({
          success: true, ticker: t, found: false, globalStart,
          available: result.map(r => r.ticker).sort(),
        })
      }
      const stockRealizedTerm = row.stockRealizedPnL || 0
      const stockUnrealTerm = row.stockUnrealizedPnL || 0
      const optionsRealized = row.totalRealized || 0
      const openTerm = row.openUnrealizedPnL || 0
      const net = optionsRealized + stockUnrealTerm + stockRealizedTerm
      return res.json({
        success: true, ticker: t, found: true,
        window: { globalStart, effectiveStart: perSymbolDates[t] || globalStart, asOf },
        terms: {
          optionsRealized,
          stockUnrealized: stockUnrealTerm,
          stockRealized: stockRealizedTerm,
          openOptions: openTerm,
        },
        net: Math.round(net * 100) / 100,
        netPlusOpen: Math.round((net + openTerm) * 100) / 100,
        breakdown: {
          realizedShortCalls: row.realizedShortCalls,
          realizedLongCalls: row.realizedLongCalls,
          realizedShortPuts: row.realizedShortPuts,
          realizedLongPuts: row.realizedLongPuts,
        },
        // The spread slice, named contract by contract. Both legs of each
        // vertical appear, and they are already inside optionsRealized above.
        spreads: {
          total: row.realizedSpreads,
          calls: row.realizedSpreadCalls,
          puts: row.realizedSpreadPuts,
          legs: (byUnderlying[t]?.spreadLegDetail || []).filter(l => l.closed >= (perSymbolDates[t] || globalStart)),
        },
        row,
      })
    }
    res.json({
      success: true, byUnderlying: result, globalStart, perSymbolDates, asOf,
      // Only when asked for. Every row of it on a long history is a lot of JSON
      // to send to callers that only want the per-underlying totals.
      ...(req.query.realizedTrades ? { realizedOptionTrades } : {}),
    })
  } catch (e) {
    console.error('Error in /api/options-pnl/ytd:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

// GET /api/vol-scan — per-stock IV vs HV, to flag which names' options are "rich".
//   ?universe=sp500  → the whole S&P/NASDAQ list, served from the background cache (fast)
//   ?tickers=MRVL,HOOD → live scan of a small custom list
//   (default) → your short-call tickers, live
app.get('/api/vol-scan', requireAuth, async (req, res) => {
  try {
    const polygonKey = process.env.POLYGON_API_KEY || ''
    if (!polygonKey) return res.json({ error: 'No POLYGON_API_KEY set' })
    const userId = req.user.userId

    // Large universes are served from the background-populated cache (can't live-fetch 300+).
    const universe = (req.query.universe || '').toLowerCase()
    if (universe === 'sp500' || universe === 'nasdaq' || universe === 'all') {
      const cached = databaseService.getVolScanCache(SP500)
      // Kick off (or continue) the background scan when the cache is sparse, or on ?refresh=1.
      if (!universeScanRunning && (req.query.refresh === '1' || cached.length < SP500.length * 0.6)) {
        runUniverseVolScan() // fire-and-forget; fills the cache over the next few minutes
      }
      const results = cached.map(c => ({
        ticker: c.ticker, stock: c.stock, hv20: c.hv20, hv30: c.hv30, iv: c.iv,
        ivDte: c.iv_dte, ivSource: c.iv_source, ivHvRatio: c.iv_hv_ratio, signal: c.signal,
        ivRank: c.iv_rank, ivPercentile: c.iv_percentile,
        ivHvSpread: (c.iv > 0 && c.hv30 > 0) ? Math.round((c.iv - c.hv30) * 1000) / 10 : null
      })).sort((a, b) => (b.ivHvRatio || 0) - (a.ivHvRatio || 0))
      const cachedAt = cached.reduce((mx, c) => Math.max(mx, c.updated_at || 0), 0)
      return res.json({
        success: true, count: results.length, results, cached: true,
        cachedAt: cachedAt ? cachedAt * 1000 : null,
        universeSize: SP500.length,
        scanRunning: universeScanRunning,
        scanProgress: universeScanRunning ? universeScanProgress : null
      })
    }

    let tickers = (req.query.tickers || '').split(',').map(t => t.trim().toUpperCase()).filter(Boolean)
    if (tickers.length === 0) {
      const entries = databaseService.getShortCallEntries(userId)
      tickers = [...new Set(entries.map(e => (e.ticker || '').toUpperCase()).filter(Boolean))]
    }
    tickers = [...new Set(tickers)].slice(0, 60)

    const today = new Date().toISOString().slice(0, 10)
    const since = new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10)

    const processTicker = async (ticker) => {
      const row = enrichVolRow(await scanTickerVol(ticker, polygonKey))
      if (row.iv > 0) {
        databaseService.recordIV(ticker, today, row.iv, row.hv30, row.stock)
        Object.assign(row, computeIVRank(databaseService.getIVHistory(ticker, since), row.iv))
        databaseService.upsertVolScan(row)
      }
      return row
    }

    // Limited concurrency to avoid Polygon rate limits / timeouts on big lists.
    const CONCURRENCY = 4
    const results = []
    for (let i = 0; i < tickers.length; i += CONCURRENCY) {
      const batch = await Promise.all(tickers.slice(i, i + CONCURRENCY).map(processTicker))
      results.push(...batch)
    }

    results.sort((a, b) => (b.ivHvRatio || 0) - (a.ivHvRatio || 0))
    res.json({ success: true, count: results.length, results })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// GET /api/brokers — which brokers this user has data for, for the tab bar.
// ─── Fibonacci + RSI screener ────────────────────────────────────────────────
// Two confirmations of the same idea, which is why they're screened together:
// RSI says momentum is stretched, the retracement says price has actually
// reached a level people watch. Either alone fires constantly; both at once is
// rarer and means more.
//
// Retracement is measured from the swing high of the lookback:
//     pct = (high - price) / (high - low)
// 0% = at the highs, 100% = at the lows. The classic levels are 23.6, 38.2,
// 50, 61.8 and 78.6.
const FIB_LEVELS = [0, 23.6, 38.2, 50, 61.8, 78.6, 100]

const nearestFibLevel = (pct) =>
  FIB_LEVELS.reduce((best, l) => (Math.abs(l - pct) < Math.abs(best - pct) ? l : best), FIB_LEVELS[0])

function screenFibRsi(closes, opts) {
  const { rsiOversold, rsiOverbought, deepRetrace, shallowRetrace, nearLevel } = opts
  if (!Array.isArray(closes) || closes.length < 30) return null

  const price = closes[closes.length - 1]
  const high = Math.max(...closes)
  const low = Math.min(...closes)
  if (!(price > 0) || !(high > low)) return null

  const rsi = calculateRSI(closes, 14)
  if (rsi == null) return null

  const retracePct = Math.round(((high - price) / (high - low)) * 1000) / 10
  const level = nearestFibLevel(retracePct)
  const atLevel = Math.abs(retracePct - level) <= nearLevel

  // Oversold: deep into the range AND momentum washed out.
  // Overbought: up near the highs AND momentum stretched.
  let signal = null
  if (retracePct >= deepRetrace && rsi <= rsiOversold) signal = 'oversold'
  else if (retracePct <= shallowRetrace && rsi >= rsiOverbought) signal = 'overbought'
  if (!signal) return null

  return {
    price: Math.round(price * 100) / 100,
    high: Math.round(high * 100) / 100,
    low: Math.round(low * 100) / 100,
    rsi: Math.round(rsi * 10) / 10,
    retracePct,
    fibLevel: level,
    atLevel,
    signal,
  }
}

app.get('/api/screener/fib-rsi', requireAuth, async (req, res) => {
  const n = (v, d) => { const x = parseFloat(v); return Number.isFinite(x) ? x : d }
  const opts = {
    rsiOversold: n(req.query.rsiOversold, 35),
    rsiOverbought: n(req.query.rsiOverbought, 65),
    deepRetrace: n(req.query.deepRetrace, 61.8),
    shallowRetrace: n(req.query.shallowRetrace, 23.6),
    nearLevel: n(req.query.nearLevel, 4),
  }
  const range = ['3mo', '6mo', '1y'].includes(req.query.range) ? req.query.range : '6mo'

  try {
    // Holdings first — a signal on something you own matters more than one on a
    // name you don't. Then the rest of the universe.
    const held = Object.keys(databaseService.getStockPositionsWithCost(req.user.userId))
    const universe = [...new Set([...held, ...SP500])].filter(t => /^[A-Z.]{1,6}$/.test(t))

    const hits = []
    const CONC = 6
    for (let i = 0; i < universe.length; i += CONC) {
      const batch = universe.slice(i, i + CONC)
      await Promise.all(batch.map(async ticker => {
        try {
          const hist = await priceService.fetchHistoricalPrices(ticker, range, '1d')
          const closes = (hist || []).map(b => b.close).filter(c => c > 0)
          const r = screenFibRsi(closes, opts)
          if (r) hits.push({ ticker, held: held.includes(ticker), ...r })
        } catch { /* one name failing shouldn't stop the scan */ }
      }))
      if (i + CONC < universe.length) await new Promise(r => setTimeout(r, 250))
    }

    // Strongest first: how far past the RSI threshold, then how close to a level.
    hits.sort((a, b) => {
      if (a.held !== b.held) return a.held ? -1 : 1
      const strength = (h) => h.signal === 'oversold' ? (opts.rsiOversold - h.rsi) : (h.rsi - opts.rsiOverbought)
      return strength(b) - strength(a)
    })

    res.json({ success: true, scanned: universe.length, range, opts, hits })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// ─── Day P&L inputs ──────────────────────────────────────────────────────────
// Read-only dump of everything the day calculation consumes, so a wrong figure
// can be reconstructed by hand instead of guessed at. Deliberately raw: the
// three marks per contract, the two prices per stock, and nothing derived.
app.get('/api/debug-day-inputs', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const polygonKey = process.env.POLYGON_API_KEY || ''

    const positions = databaseService.getStockPositionsWithCost(userId, null, brokerFilter)
    const open = databaseService.getOpenOptionPositions(userId, brokerFilter)
    const today = new Date().toISOString().slice(0, 10)
    const active = open.filter(p => {
      const parsed = parseOptionDescription(p.symbol)
      if (!parsed) return false
      return `${parsed.year}-${parsed.month}-${parsed.day}` >= today
    })

    const tickers = [...new Set([
      ...Object.keys(positions),
      ...active.map(p => parseOptionDescription(p.symbol)?.ticker).filter(Boolean),
    ])]
    let daily = {}
    try { daily = await priceService.fetchDailyChange(tickers) } catch (e) { /* report as missing */ }

    const stocks = Object.entries(positions).map(([ticker, p]) => {
      const d = daily[ticker]
      return {
        ticker, shares: p.position,
        prevClose: d?.prevClose ?? null,
        current: d?.current ?? null,
        pct: d?.pct ?? null,
        dayStockPnl: d?.prevClose > 0 ? Math.round(p.position * (d.current - d.prevClose) * 100) / 100 : null,
        priceMissing: !d,
      }
    }).sort((a, b) => (a.ticker > b.ticker ? 1 : -1))

    // The three marks each leg is judged on, straight from Polygon.
    const legs = []
    // ?ticker=PLTR narrows to one underlying. The 60-leg cap is ordered by
    // symbol, so without a filter everything past the N's is invisible — PLTR,
    // RDDT, TQQQ and UBER all fell off the end of the list they were needed in.
    const wantTicker = (req.query.ticker || '').trim().toUpperCase()
    const legSource = wantTicker
      ? active.filter(p => parseOptionDescription(p.symbol)?.ticker === wantTicker)
      : active
    for (const p of legSource.slice(0, wantTicker ? 200 : 60)) {
      const parsed = parseOptionDescription(p.symbol)
      const polyTicker = toPolygonTicker(p.symbol)
      const row = {
        symbol: p.symbol, ticker: parsed?.ticker || null,
        side: p.net_short > 0 ? 'SHORT' : 'LONG',
        contracts: p.net_short > 0 ? p.net_short : p.net_long,
        quoteMid: null, dayClose: null, prevClose: null,
      }
      if (polygonKey && polyTicker && parsed) {
        try {
          row.quoteMid = (await fetchOptionQuoteMid(polyTicker, polygonKey)) || null
          const url = `https://api.polygon.io/v3/snapshot/options/${parsed.ticker}/${polyTicker}`
          const snap = (await axios.get(url, { params: { apiKey: polygonKey }, timeout: 6000 })).data?.results
          if (snap) {
            row.dayClose = staleOptionMark(snap) || null
            row.prevClose = snap.day?.previous_close || null
            row.underlyingNow = snap.underlying_asset?.price || null
          }
        } catch (e) { row.error = e.message }
      }
      legs.push(row)
    }

    // ── Short-entry audit ──
    // Day Options scales each short leg by the contracts on its short_call_entries
    // row, while the true open size is netted from the trades table. Those two
    // disagreeing is invisible in every other figure and doubles a ticker's day
    // move if the same sale is on file twice — so compare them head-on.
    const shortEntries = databaseService.getShortCallEntries(userId, brokerFilter)
    const netShortBySymbol = {}
    open.forEach(p => { netShortBySymbol[p.symbol] = p.net_short })
    const bySymbol = {}
    shortEntries.forEach(e => {
      const b = bySymbol[e.symbol] || (bySymbol[e.symbol] = { rows: 0, contracts: 0, ids: [] })
      b.rows += 1
      b.contracts += (e.contracts || 1)
      b.ids.push(e.id)
    })
    const shortEntryAudit = Object.entries(bySymbol).map(([symbol, b]) => {
      const netShort = netShortBySymbol[symbol] ?? 0
      return {
        symbol,
        ticker: parseOptionDescription(symbol)?.ticker || null,
        entryRows: b.rows,
        entryContracts: b.contracts,
        netShortFromTrades: netShort,
        // >1 means Day Options is scaling this leg up by that factor.
        overstatedBy: netShort > 0 ? Math.round((b.contracts / netShort) * 100) / 100 : null,
        entryIds: b.ids,
      }
    }).filter(r => r.netShortFromTrades > 0 && r.entryContracts !== r.netShortFromTrades)
      .sort((a, b) => (b.overstatedBy || 0) - (a.overstatedBy || 0))

    const stockDayTotal = stocks.reduce((s, r) => s + (r.dayStockPnl || 0), 0)
    res.json({
      success: true, broker: brokerFilter || 'all',
      polygonEnabled: !!polygonKey,
      stockDayTotal: Math.round(stockDayTotal * 100) / 100,
      stocksMissingPrice: stocks.filter(s => s.priceMissing).map(s => s.ticker),
      shortEntryAudit,
      shortEntryAuditNote: 'Symbols where short_call_entries disagrees with the net short from trades. overstatedBy 2 means Day Options counts that leg twice.',
      stocks, legs,
      note: 'quoteMid = live mid; dayClose = today\'s print; prevClose = yesterday\'s. A leg with only dayClose/prevClose and no quoteMid is the case that used to invent moves.',
    })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

/**
 * GET /api/debug-open-breakdown?ticker=MRVL
 *
 * Every OPEN contract for one underlying, with the mark it got, where that mark
 * came from, and what it contributes to Open P&L. Answers "why is this number
 * what it is" by showing the parts rather than the total.
 */
app.get('/api/debug-open-breakdown', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const ticker = String(req.query.ticker || '').toUpperCase()
    const polygonKey = process.env.POLYGON_API_KEY || ''
    if (!ticker) return res.status(400).json({ error: 'ticker is required' })

    const open = databaseService.getOpenOptionPositions(userId)
    const entries = databaseService.getShortCallEntries(userId)
    const today = todayStrLocal()
    // Same first choices as the row it explains: a live IBKR book, then after
    // the bell the saved closing bid/ask. Without them this popup priced off
    // prints and a model, and disagreed with the Net + Open it sits under.
    const etToday = etClock().date
    const savedLatest = indexQuoteCloses(databaseService.getOptionQuoteClosesSince(
      new Date(Date.parse(`${etToday}T00:00:00Z`) - 10 * 864e5).toISOString().slice(0, 10)), etToday).latest
    const pastBell = currentUsSession() !== 'regular'
    const firstMark = (parsed) => {
      if (!parsed) return null
      const exp = `${parsed.year}-${parsed.month}-${parsed.day}`
      const live = optionMark(userId, parsed.ticker, exp, parsed.strike, parsed.type)
        || optionMark(orderFlowOwner(), parsed.ticker, exp, parsed.strike, parsed.type)
      if (live?.mid > 0) return { mark: live.mid, basis: 'ibkr' }
      const v = pastBell ? savedLatest[optionKey(parsed.ticker, exp, parsed.strike, parsed.type)] : null
      return v ? { mark: v.mid, basis: 'savedClose', closeDate: v.markDate } : null
    }

    // Short legs from the OPEN POSITIONS, the same source as the longs below.
    //
    // They used to come from short_call_entries, which — as the note on the
    // long side already says — only ever holds sold CALLS. So a short put had
    // no row to be found by and simply never appeared: a put spread showed its
    // long leg alone, with the short side of the position missing from the
    // breakdown entirely. MRVL 247.5/250 and HOOD 114/115 were both showing
    // one leg for this reason.
    //
    // The entries table is still consulted, but only to enrich a leg it knows
    // about — it carries the sale premium, which the positions table does not.
    const entryBySymbol = {}
    for (const e of entries) {
      if ((e.ticker || '').toUpperCase() === ticker) entryBySymbol[e.symbol] = e
    }
    const mine = open
      .filter(p => p.net_short > 0)
      .map(p => {
        const parsed = parseOptionDescription(p.symbol)
        if (!parsed || parsed.ticker.toUpperCase() !== ticker) return null
        const e = entryBySymbol[p.symbol]
        const contracts = p.net_short
        // Premium per contract from the entry where there is one; otherwise
        // from what the position itself was opened for, so a short put is
        // priced rather than dropped.
        const premium = e?.premium != null
          ? e.premium
          : (p.total_received != null && p.sto_contracts > 0
              ? Math.abs(p.total_received) * (contracts / p.sto_contracts)
              : 0)
        return { ...(e || {}), symbol: p.symbol, ticker: parsed.ticker, contracts, premium,
          premiumFrom: e ? 'entry' : 'position', opened: p.last_open_date || null }
      })
      .filter(Boolean)

    // Long legs too. Built from open positions rather than short_call_entries,
    // which only ever holds sold calls — a spread would otherwise show one side.
    const longs = open.filter(p => p.net_long > 0).map(p => {
      const parsed = parseOptionDescription(p.symbol)
      return parsed && parsed.ticker.toUpperCase() === ticker ? { p, parsed } : null
    }).filter(Boolean)

    const rows = []
    let total = 0
    for (const e of mine) {
      const parsed = parseOptionDescription(e.symbol)
      const expiry = parsed ? `${parsed.year}-${parsed.month}-${parsed.day}` : null
      const row = { symbol: e.symbol, expiry, contracts: e.contracts || 1, premiumTotal: e.premium, opened: e.opened || null }
      if (expiry && expiry < today) { row.skipped = 'expired'; rows.push(row); continue }

      const polyTicker = toPolygonTicker(e.symbol)
      let mark = null, basis = null, volume = null
      const first = firstMark(parsed)
      if (first) { mark = first.mark; basis = first.basis; row.closeDate = first.closeDate }
      if (polygonKey && polyTicker && parsed) {
        const q = await fetchOptionQuote(polyTicker, polygonKey)
        if (mark == null && q.mid > 0) { mark = q.mid; basis = 'quote' }
        try {
          const url = `https://api.polygon.io/v3/snapshot/options/${parsed.ticker}/${polyTicker}`
          const snap = (await axios.get(url, { params: { apiKey: polygonKey }, timeout: 6000 })).data?.results
          if (snap) {
            volume = snap.day?.volume ?? null
            row.dayClose = snap.day?.close ?? null
            row.prevClose = snap.day?.previous_close ?? null
            row.markIsToday = marketMarkIsToday(snap)
            if (mark == null && row.markIsToday && snap.day?.close > 0) {
              mark = snap.day.close; basis = 'today'
            }
            if (mark == null) {
              const m = modelOptionMark(e, parsed, snap.underlying_asset?.price)
              if (m > 0) { mark = m; basis = 'model' }
              else if (snap.day?.close > 0) { mark = snap.day.close; basis = 'staleClose' }
            }
          }
        } catch (err) { row.snapshotError = err.message }
      }

      const contracts = e.contracts || 1
      const premiumPerShare = contracts > 0 ? e.premium / (contracts * 100) : 0
      row.volume = volume
      row.mark = mark != null ? Math.round(mark * 100) / 100 : null
      row.basis = basis
      row.premiumPerShare = Math.round(premiumPerShare * 100) / 100
      row.openPnl = mark != null
        ? Math.round((premiumPerShare - mark) * 100 * contracts * 100) / 100
        : null
      if (row.openPnl != null) total += row.openPnl
      rows.push(row)
    }

    for (const { p, parsed } of longs) {
      const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
      const row = {
        symbol: p.symbol, expiry, side: 'long', contracts: p.net_long,
        costTotal: Math.abs(p.total_paid), opened: p.last_open_date || null,
      }
      if (expiry < today) { row.skipped = 'expired'; rows.push(row); continue }
      const polyTicker = toPolygonTicker(p.symbol)
      let mark = null, basis = null
      const first = firstMark(parsed)
      if (first) { mark = first.mark; basis = first.basis; row.closeDate = first.closeDate }
      if (polygonKey && polyTicker) {
        const q = await fetchOptionQuote(polyTicker, polygonKey)
        if (mark == null && q.mid > 0) { mark = q.mid; basis = 'quote' }
        try {
          const url = `https://api.polygon.io/v3/snapshot/options/${parsed.ticker}/${polyTicker}`
          const snap = (await axios.get(url, { params: { apiKey: polygonKey }, timeout: 6000 })).data?.results
          if (snap) {
            row.volume = snap.day?.volume ?? null
            row.dayClose = snap.day?.close ?? null
            row.markIsToday = marketMarkIsToday(snap)
            if (mark == null && snap.day?.close > 0) {
              mark = snap.day.close
              basis = row.markIsToday ? 'today' : 'staleClose'
            }
          }
        } catch (err) { row.snapshotError = err.message }
      }
      const costPerShare = p.bto_contracts > 0 ? Math.abs(p.total_paid) / p.bto_contracts / 100 : 0
      row.mark = mark != null ? Math.round(mark * 100) / 100 : null
      row.basis = basis
      row.costPerShare = Math.round(costPerShare * 100) / 100
      // Long: gains when the mark rises, the opposite of a short.
      row.openPnl = mark != null
        ? Math.round((mark - costPerShare) * 100 * p.net_long * 100) / 100
        : null
      if (row.openPnl != null) total += row.openPnl
      rows.push(row)
    }

    rows.forEach(r => { if (!r.side) r.side = 'short' })
    rows.sort((a, b) => (a.openPnl ?? 0) - (b.openPnl ?? 0))
    res.json({
      ticker,
      openContracts: rows.filter(r => !r.skipped).length,
      totalOpenPnl: Math.round(total * 100) / 100,
      byBasis: rows.reduce((acc, r) => { if (r.basis) acc[r.basis] = (acc[r.basis] || 0) + 1; return acc }, {}),
      rows,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * GET /api/debug-stock-basis?ticker=PLTR
 *
 * One ticker's stock position with every cost-basis method side by side, and
 * what each implies. Built because three separate explanations were offered for
 * a figure without anyone being able to see the inputs — this shows them.
 */
app.get('/api/debug-stock-basis', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const ticker = String(req.query.ticker || '').toUpperCase()
    if (!ticker) return res.status(400).json({ error: 'ticker is required' })
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null

    const methods = ['moving', 'fifo', 'lifo', 'average']
    const basis = {}
    for (const m of methods) {
      const all = databaseService.getStockPositionsWithCost(userId, null, brokerFilter, m)
      basis[m] = all[ticker] || null
    }

    let price = 0
    try {
      const px = await priceService.fetchPrices([ticker])
      price = px[ticker] || 0
    } catch (e) { /* leave 0 */ }

    // Every stock trade, so the walk can be checked by hand.
    const trades = databaseService.getTradesForStockSymbol(userId, ticker, brokerFilter)
    const buys = trades.filter(t => t.is_buy === 1)
    const sells = trades.filter(t => t.is_buy !== 1)

    const implied = {}
    for (const m of methods) {
      const b = basis[m]
      implied[m] = b && price > 0
        ? {
            position: b.position,
            avgCost: b.avgCost,
            unrealized: Math.round(b.position * (price - b.avgCost) * 100) / 100,
          }
        : null
    }

    // Every term of Net, so a figure that looks wrong can be attributed to a
    // component instead of guessed at. Net = realized options + realized stock
    // + unrealized stock; Net + Open adds the open option marks.
    const fromDate = req.query.startDate || null
    const realizedAll = databaseService.getStockRealizedPnL(userId, {}, null, brokerFilter, null)
    const realizedPeriod = databaseService.getStockRealizedPnL(userId, {}, null, brokerFilter, fromDate)

    // A manual override REPLACES the computed cost wherever it's set, so none
    // of the methods above would be in play for this ticker. Reported first
    // because it silently outranks everything else.
    const overrides = databaseService.getCostOverrides(userId, brokerFilter)
    const override = overrides[ticker] ?? null
    const pos = basis.moving?.position || 0

    res.json({
      ticker,
      price,
      override,
      overrideInUse: override != null,
      overrideImplies: (override != null && price > 0 && pos > 0)
        ? { avgCost: override, unrealized: Math.round(pos * (price - override) * 100) / 100 }
        : null,
      basis,
      implied,
      realized: {
        allTime: realizedAll[ticker] ?? null,
        // What Net actually uses, scoped to the panel's period. Pass
        // ?startDate= to match whatever the panel is showing.
        inPeriod: realizedPeriod[ticker] ?? null,
        fromDate,
      },
      trades: {
        count: trades.length,
        buyCount: buys.length,
        sellCount: sells.length,
        totalBought: Math.round(buys.reduce((n, t) => n + (t.quantity || 0), 0) * 1e4) / 1e4,
        totalSold: Math.round(sells.reduce((n, t) => n + (t.quantity || 0), 0) * 1e4) / 1e4,
        lastFive: trades.slice(-5).map(t => ({
          date: String(t.trans_date).slice(0, 10),
          code: t.trans_code,
          qty: t.quantity,
          amount: t.amount,
        })),
      },
      note: 'moving = broker-style average (sales remove shares at the running average). fifo = oldest sold first, so the shares still held are the newest. lifo = newest sold first, so the shares still held are the oldest — the right read after selling and buying straight back, where the repurchase covers what just left. average = lifetime average of every buy ever, including shares long since sold — what Options YTD currently uses.',
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * GET /api/collars — the strategy view.
 *
 * Shares, the short call sold against them and the long put protecting them,
 * per ticker, with where the stock sits between the two strikes. That band is
 * the position: above the call is assignment and capped upside, below the put
 * is protection actually paying out, between them is the intended state.
 *
 * Built because the panels list legs separately and never show the shape they
 * form — a rolling collar is one position, not three unrelated rows.
 */
app.get('/api/collars', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const today = todayStrLocal()

    const positions = databaseService.getStockPositionsWithCost(userId, null, brokerFilter, 'moving')
    const overrides = databaseService.getCostOverrides(userId, brokerFilter)
    const open = databaseService.getOpenOptionPositions(userId, brokerFilter)

    // Live, unexpired legs only — an expired contract protects nothing.
    const legs = open.map(p => {
      const parsed = parseOptionDescription(p.symbol)
      if (!parsed) return null
      const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
      if (expiry < today) return null
      return { p, parsed, expiry }
    }).filter(Boolean)

    const tickers = [...new Set([
      ...Object.keys(positions),
      ...legs.map(l => l.parsed.ticker),
    ])]
    let prices = {}
    if (tickers.length) {
      try { prices = await priceService.fetchPrices(tickers) } catch (e) { prices = {} }
    }

    const dte = (e) => Math.round((new Date(e).getTime() - new Date(today).getTime()) / 86400000)

    const rows = tickers.map(ticker => {
      const sp = positions[ticker]
      const price = prices[ticker] || 0
      const mine = legs.filter(l => l.parsed.ticker === ticker)

      // The nearest expiry on each side is the live one — with a rolling collar
      // the far-dated legs are previous rolls still on the books.
      const shortCalls = mine.filter(l => l.p.net_short > 0 && l.parsed.type === 'call')
        .sort((a, b) => a.expiry.localeCompare(b.expiry))
      const longPuts = mine.filter(l => l.p.net_long > 0 && l.parsed.type === 'put')
        .sort((a, b) => a.expiry.localeCompare(b.expiry))

      const call = shortCalls[0]
      const put = longPuts[0]
      const cost = overrides[ticker] ?? sp?.avgCost ?? null

      return {
        ticker,
        shares: sp?.position ?? 0,
        avgCost: cost,
        price,
        call: call ? {
          strike: call.parsed.strike, expiry: call.expiry, dte: dte(call.expiry),
          contracts: call.p.net_short,
          itm: price > 0 && price > call.parsed.strike,
        } : null,
        put: put ? {
          strike: put.parsed.strike, expiry: put.expiry, dte: dte(put.expiry),
          contracts: put.p.net_long,
          itm: price > 0 && price < put.parsed.strike,
        } : null,
        // Extra rolls still open beyond the nearest leg — worth surfacing, since
        // a collar that has been rolled several times accumulates them.
        extraCalls: Math.max(0, shortCalls.length - 1),
        extraPuts: Math.max(0, longPuts.length - 1),
        coveredShares: shortCalls.reduce((n, l) => n + l.p.net_short, 0) * 100,
        protectedShares: longPuts.reduce((n, l) => n + l.p.net_long, 0) * 100,
      }
    })
    // Complete collars first, then partial, then bare stock — the ones needing
    // attention are the ones missing a leg.
    .filter(r => r.shares > 0 || r.call || r.put)
    .sort((a, b) => {
      const score = (r) => (r.call ? 1 : 0) + (r.put ? 1 : 0)
      return score(b) - score(a) || a.ticker.localeCompare(b.ticker)
    })

    res.json({ success: true, rows })
  } catch (e) {
    console.error('Collars error:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

/**
 * GET /api/decay?ticker=PLTR — premium earned over time on open short calls.
 *
 * The mark of a sold call falling IS money earned: you keep the difference
 * between what you sold it for and what it would now cost to buy back. When a
 * stock ranges, that gap widens every day on its own. Nothing in the app showed
 * it — the panels report a level, and this is the thing that has a shape.
 *
 * Series are per contract, in dollars kept, so they can be read against each
 * other and summed.
 */
app.get('/api/decay', requireAuth, (req, res) => {
  try {
    const userId = req.user.userId
    const ticker = String(req.query.ticker || '').toUpperCase()
    const days = Math.min(365, Math.max(7, Number(req.query.days) || 90))
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const today = todayStrLocal()

    const open = databaseService.getOpenOptionPositions(userId, brokerFilter)
    const entries = databaseService.getShortCallEntries(userId, brokerFilter)
    const openShort = new Set(open.filter(p => p.net_short > 0).map(p => p.symbol))

    const wanted = entries.filter(e => {
      if (!openShort.has(e.symbol)) return false
      if (ticker && String(e.ticker || '').toUpperCase() !== ticker) return false
      const parsed = parseOptionDescription(e.symbol)
      if (!parsed) return false
      return `${parsed.year}-${parsed.month}-${parsed.day}` >= today
    })

    const series = wanted.map(e => {
      const history = databaseService.getOptionMarkHistory(userId, e.symbol, days)
      const contracts = Math.abs(e.contracts || 1)
      const premiumPerShare = contracts > 0 ? e.premium / (contracts * 100) : 0
      return {
        symbol: e.symbol,
        ticker: e.ticker,
        contracts,
        premiumPerShare: Math.round(premiumPerShare * 100) / 100,
        // Dollars kept if bought back at that day's mark. Rises as the contract
        // decays, which is the whole point of the picture.
        points: history.map(h => ({
          date: h.mark_date,
          mark: Math.round(h.close_mark * 100) / 100,
          underlying: h.underlying_close != null ? Math.round(h.underlying_close * 100) / 100 : null,
          kept: Math.round((premiumPerShare - h.close_mark) * 100 * contracts * 100) / 100,
        })),
      }
    }).filter(s => s.points.length > 0)

    res.json({
      success: true,
      ticker: ticker || null,
      days,
      series,
      // Said plainly, because an empty chart otherwise reads as "no decay".
      note: series.length === 0
        ? 'No mark history yet. Marks are captured once a day, so a few sessions are needed before there is a curve to see.'
        : null,
    })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// ─── Account P&L ─────────────────────────────────────────────────────────────
// What the account has actually made: cash in and out, plus what the open
// positions are worth right now.
//
// Deliberately not built from realized + unrealized. Those two split the same
// total differently depending on how cost basis is figured, which is what made
// every other figure here arguable. This one can't be: it moves only when money
// moves or a price does, so it should track the broker.
//
// The option side of the market value comes from the caller, which already
// holds the priced open positions — pricing them twice would double the Polygon
// calls for the same answer.
app.get('/api/account-pnl', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const round2 = n => Math.round(n * 100) / 100
    const { stockCash, optionCash } = databaseService.getCashFlows(userId, brokerFilter)
    // Reported but NOT added to any total — a financing cost isn't a trading
    // result, and folding it in would make both harder to read.
    const financing = databaseService.getFinancingCosts(userId, brokerFilter)
    // Cash that arrived without a trade behind it, so neither cash-flow figure
    // above knows about it. Reported rather than added, like financing.
    const dividends = databaseService.getDividendsByTicker(userId, brokerFilter)

    // Only the share counts matter here, so the cost-basis method is irrelevant.
    const positions = databaseService.getStockPositionsWithCost(userId, null, brokerFilter)
    const symbols = Object.keys(positions)
    let prices = {}
    if (symbols.length > 0) {
      try { prices = await priceService.fetchPrices(symbols) } catch (e) { prices = {} }
    }
    let stockMarketValue = 0
    const unpriced = []
    symbols.forEach(s => {
      const p = prices[s]
      if (p > 0) stockMarketValue += positions[s].position * p
      else unpriced.push(s)
    })

    // Shares that arrived or left without being bought or sold. Valued at
    // today's price, which is not what they were worth when they moved — but it
    // is the size of the hole they leave in a single broker's figures, which is
    // the question being asked. Signed so that adding it closes that hole: an
    // outbound transfer credits the broker that no longer holds the shares, an
    // inbound one debits the broker that never paid for them.
    const transfers = databaseService.getShareTransfers(userId, brokerFilter)
    const transferSymbols = [...new Set(transfers.map(t => t.symbol))]
    let transferPrices = prices
    const needed = transferSymbols.filter(s => !(transferPrices[s] > 0))
    if (needed.length > 0) {
      try {
        const more = await priceService.fetchPrices(needed)
        transferPrices = { ...transferPrices, ...more }
      } catch (e) { /* leave unpriced */ }
    }
    let transferValue = 0
    const transferDetail = {}
    transfers.forEach(t => {
      const px = transferPrices[t.symbol]
      if (!(px > 0)) return
      const signed = (t.direction === 'out' ? 1 : -1) * t.quantity * px
      transferValue += signed
      transferDetail[t.symbol] = round2((transferDetail[t.symbol] || 0) + signed)
    })

    res.json({
      success: true,
      stockCashFlow: round2(stockCash),
      stockMarketValue: round2(stockMarketValue),
      stockTotal: round2(stockCash + stockMarketValue),
      optionCashFlow: round2(optionCash),
      financing,
      dividends,
      transferValue: round2(transferValue),
      transferCount: transfers.length,
      transferDetail,
      // Add the signed market value of open contracts to this for the account
      // total: long positions are worth what they'd sell for, short ones cost
      // that much to buy back.
      subtotalExcludingOpenOptions: round2(stockCash + stockMarketValue + optionCash + transferValue),
      // Net money put in (deposits less withdrawals), for the dashboard's
      // account-value card: value = deposits + P&L + dividends received.
      netDeposits: round2(databaseService.getAllDepositsForUser(userId)
        .filter(d => !brokerFilter || (d.broker || 'robinhood') === brokerFilter)
        .reduce((a, d) => a + (Number(d.amount) || 0), 0)),
      positionCount: symbols.length,
      unpricedSymbols: unpriced,
    })
  } catch (e) {
    console.error('Error in /api/account-pnl:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

/**
 * GET /api/position-history/:ticker?startDate=&broker=
 *
 * Daily series for the price chart's P&L overlays: Options Total, Open P&L
 * (where a daily snapshot was recorded) and Net + Open, from the period start
 * to the last close. Rebuilt from the trades here, not from the chart's old
 * client-side running P&L, which treated every option buy and sell as cash.
 */
app.get('/api/position-history/:ticker', requireAuth, async (req, res) => {
  try {
    const ticker = String(req.params.ticker || '').toUpperCase()
    const fromDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.startDate || '') ? req.query.startDate : '2026-01-01'
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    let history = []
    try { history = await priceService.fetchHistoricalPrices(ticker, '2y', '1d') }
    catch (e) { return res.json({ success: false, error: `No price history: ${e.message}` }) }
    const closes = history
      .map(h => ({ date: new Date(h.date).toISOString().slice(0, 10), close: Number(h.close) }))
      .filter(h => h.close > 0)
      .sort((a, b) => a.date.localeCompare(b.date))
    const overrides = databaseService.getCostOverrides(req.user.userId, brokerFilter)
    const series = databaseService.getPositionHistorySeries(req.user.userId, ticker,
      { broker: brokerFilter, fromDate, closes, costOverride: overrides[ticker] || null })
    res.json({ success: true, ticker, fromDate, series })
  } catch (e) {
    console.error('Error in /api/position-history:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

/**
 * GET /api/price-history-pnl/:ticker?price=153.45
 *
 * Previous visits to roughly this price, with the position recomputed from the
 * trades as it stood on each of those days.
 *
 * The stored snapshots supply only the DATE and the PRICE. Their P&L columns
 * were written by the calculator of the day — Buy-to-Cover as a sale, expiries
 * never booked, cost averaged over every buy ever made — so reading them back
 * compares today's corrected figure against yesterday's broken one. That put
 * MRVL at +$6,400 on a day it was nothing of the sort.
 *
 * Open option value is deliberately absent. A past option mark cannot be
 * recovered, and modelling one would turn a measurement into a guess, so the
 * figure is Net: realized options + realized stock + unrealized stock. The
 * response labels it so the UI can say what's in it.
 */
app.get('/api/price-history-pnl/:ticker', requireAuth, async (req, res) => {
  try {
    const ticker = String(req.params.ticker || '').toUpperCase()
    const price = Number(req.query.price)
    if (!(price > 0)) return res.status(400).json({ success: false, error: 'price is required' })
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    // Same window the panel is showing, or the two answer different questions —
    // its Options Total counts only closes since this date.
    const fromDate = req.query.startDate || null

    // Dates come from the stock's own price history, NOT from stored snapshots.
    //
    // Snapshots only exist on days a CSV was uploaded, so "no earlier snapshot
    // near $89" was really "you didn't upload on one of those days" — while
    // CRCL had in fact traded there on eleven sessions. Reading it as "the
    // stock was never here" is the natural interpretation and the wrong one.
    let band = Number(req.query.band) > 0 ? Number(req.query.band) : 2
    let history = []
    try {
      history = await priceService.fetchHistoricalPrices(ticker, '2y', '1d')
    } catch (e) {
      return res.json({ success: true, ticker, price, band, visits: [], reason: `No price history: ${e.message}` })
    }

    const todayStr = new Date().toISOString().slice(0, 10)
    const findNear = (pct) => {
      const hits = history
        .map(h => ({ date: String(h.date).slice(0, 10), close: h.close }))
        .filter(h => h.close > 0 && Math.abs(h.close - price) / price <= pct / 100)
        // Recent days are the visit being asked about, not a previous one.
        // today MINUS the date, so a past session is a positive number of days
        // ago. The other way round every date is negative and nothing survives.
        .filter(h => daysBetween(todayStr, h.date) >= 5)
        .sort((a, b) => b.date.localeCompare(a.date))

      // Consecutive sessions at the same level are ONE visit — Dec 9, 10 and 11
      // is a week at that price, not three separate occasions, and listing them
      // separately would fill the popover with a single fortnight.
      const visits = []
      for (const h of hits) {
        if (visits.length >= 4) break
        if (visits.some(v => Math.abs(daysBetween(h.date, v.date)) < 10)) continue
        visits.push({ date: h.date, price: Math.round(h.close * 100) / 100 })
      }
      return visits
    }

    let dates = findNear(band)
    if (dates.length === 0) { band = 5; dates = findNear(band) }

    const visits = dates.map(d => {
      const stock = databaseService.getStockStateAsOf(req.user.userId, ticker, d.date, brokerFilter)
      const optionsRealized = databaseService.getOptionRealizedAsOf(
        req.user.userId, ticker, d.date, brokerFilter, fromDate)
      const stockUnrealized = (stock.position > 0 && stock.avgCost > 0)
        ? Math.round(stock.position * (d.price - stock.avgCost) * 100) / 100
        : 0
      // The panel reports realized stock P&L only once a position is CLOSED —
      // an open one shows just its unrealized gain, so that active names aren't
      // inflated by years of booked profit. Matched here, or the comparison
      // carries a figure the column it sits next to never showed.
      const isOpen = stock.position > 0
      const stockRealized = isOpen ? 0 : stock.realized
      return {
        date: d.date,
        price: d.price,
        position: stock.position,
        avgCost: stock.avgCost,
        stockUnrealized,
        stockRealized,
        optionsRealized,
        net: Math.round((stockUnrealized + stockRealized + optionsRealized) * 100) / 100,
      }
    })

    res.json({
      success: true, ticker, price, band, visits,
      basis: 'netPlusOpen',
      fromDate,
      note: 'Same basis as the Net column: options realized in the selected period, plus stock. Open option value is excluded — past option marks are not recoverable.',
    })
  } catch (e) {
    console.error('price-history-pnl error:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

// Today as YYYY-MM-DD in LOCAL time. Not toISOString, which is UTC and gives
// yesterday's date for most of the evening in US timezones — that would treat a
// contract expiring today as already expired and stop pricing it a day early.
function todayStrLocal() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// Whole days between two YYYY-MM-DD dates. Built from the strings rather than
// Date arithmetic so it can't drift with a timezone.
function daysBetween(a, b) {
  const ms = Date.UTC(...a.split('-').map((v, i) => i === 1 ? Number(v) - 1 : Number(v)))
           - Date.UTC(...b.split('-').map((v, i) => i === 1 ? Number(v) - 1 : Number(v)))
  return Math.round(ms / 86400000)
}

// ─── Per-user view preferences ───────────────────────────────────────────────
// Settings that used to live in localStorage, which made them per device. The
// ones that change displayed P&L — the Cumulative P&L window, manual share and
// price overrides, hidden tickers — are why the same account read differently
// on a laptop, a phone browser and the iOS app.
app.get('/api/preferences', requireAuth, (req, res) => {
  try {
    res.json({ success: true, preferences: databaseService.getPreferences(req.user.userId) })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

app.put('/api/preferences/:key', requireAuth, (req, res) => {
  try {
    const key = String(req.params.key || '')
    if (!key || key.length > 120) {
      return res.status(400).json({ success: false, error: 'Bad preference key' })
    }
    if (!('value' in (req.body || {}))) {
      return res.status(400).json({ success: false, error: 'Missing value' })
    }
    // Bounded so a runaway client can't fill the volume with one row.
    if (JSON.stringify(req.body.value ?? null).length > 100000) {
      return res.status(413).json({ success: false, error: 'Preference too large' })
    }
    const ok = databaseService.setPreference(req.user.userId, key, req.body.value)
    res.json({ success: ok })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

app.delete('/api/preferences/:key', requireAuth, (req, res) => {
  try {
    res.json({ success: true, deleted: databaseService.deletePreference(req.user.userId, String(req.params.key || '')) })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// ─── Stock splits ────────────────────────────────────────────────────────────
// Detected from Yahoo rather than entered by hand. The chart endpoint reports
// them via events=split and, unlike quoteSummary, still works without a crumb.
// Last successful sweep per user, so the same 40 Yahoo lookups aren't repeated
// on every page load. Splits are announced days ahead and happen overnight;
// checking twice a day is ample, and the client fires this on every session
// start. Each sweep is up to 40 sequential requests with a 10s timeout apiece,
// which is several seconds of server time competing with the panel's own calls.
const splitSweepAt = new Map()
const SPLIT_SWEEP_MS = 12 * 60 * 60 * 1000

app.post('/api/splits/refresh', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const last = splitSweepAt.get(userId) || 0
    if (!req.query.force && Date.now() - last < SPLIT_SWEEP_MS) {
      return res.json({ success: true, skipped: true, lastSweptAt: new Date(last).toISOString(),
        note: 'Swept recently. Pass ?force=1 to run it now.' })
    }
    splitSweepAt.set(userId, Date.now())
    // Anything already carrying a split goes first and is always checked. Both
    // position lists drop a symbol whose share count isn't above zero, so a bad
    // ratio that shrank a position to nothing would take that symbol out of the
    // sweep and strand the very row that caused it.
    const stored = Object.keys(databaseService.getSplitsRaw())
    const symbols = stored
      .concat(Object.keys(databaseService.getStockPositionsWithCost(userId)))
      .concat(Object.keys(databaseService.getAllPositions?.(userId) || {}))
    const unique = [...new Set(symbols)].filter(t => /^[A-Z.]{1,6}$/.test(t)).slice(0, 40)

    const found = []
    let removed = 0
    for (const sym of unique) {
      try {
        const url = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}` +
                    `?range=10y&interval=1mo&events=split`
        const resp = await axios.get(url, {
          timeout: 10000,
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' },
        })
        // A 200 that carries no result block is a bad answer, not an empty one.
        // Treat it as a failure so reconciliation can't act on it.
        const result = resp.data?.chart?.result?.[0]
        if (!result) throw new Error('no chart result')

        const splits = result.events?.splits || {}
        const confirmed = []
        Object.values(splits).forEach(sp => {
          const ratio = (sp.numerator || 0) / (sp.denominator || 1)
          if (!(ratio > 0) || ratio === 1) return
          // A real split is somewhere between a 1:20 reverse and a 100:1. A
          // ratio outside that is a malformed feed row, and applying it would
          // silently multiply or erase a position.
          if (ratio < 0.05 || ratio > 100) {
            console.warn(`Ignoring implausible ${sym} split ratio ${ratio}`)
            return
          }
          const date = new Date(sp.date * 1000).toISOString().slice(0, 10)
          databaseService.saveSplit(sym, date, ratio, 'yahoo')
          confirmed.push(date)
          found.push({ symbol: sym, date, ratio })
        })
        // Yahoo answered for this symbol, so its list is authoritative: anything
        // stored that it no longer reports was wrong and has to go.
        removed += databaseService.reconcileYahooSplits(sym, confirmed)
      } catch { /* one symbol failing shouldn't abort the sweep */ }
      await new Promise(r => setTimeout(r, 150))
    }
    await logActivity(req, 'refresh_splits',
      `Found ${found.length} splits across ${unique.length} symbols; removed ${removed} stale`)
    res.json({ success: true, checked: unique.length, found, removed })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

app.get('/api/splits', requireAuth, (req, res) => {
  try {
    // Reports the stored rows and whether they are actually being applied —
    // "the table has a row" and "that row is moving your share count" are
    // different questions, and confusing them wastes a debugging session.
    res.json({
      success: true,
      applied: databaseService.splitAdjustmentEnabled(),
      splits: databaseService.getSplitsRaw(),
    })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// Remove splits by hand. A wrong ratio distorts share count and cost basis for
// every panel at once, so there has to be a way to undo one without waiting for
// the next refresh to disagree with it.
app.delete('/api/splits/:symbol', requireAuth, async (req, res) => {
  try {
    const symbol = String(req.params.symbol || '').toUpperCase()
    if (!/^[A-Z.]{1,6}$/.test(symbol)) {
      return res.status(400).json({ success: false, error: 'Bad symbol' })
    }
    const deleted = databaseService.deleteSplitsForSymbol(symbol)
    await logActivity(req, 'delete_splits', `Deleted ${deleted} split(s) for ${symbol}`)
    res.json({ success: true, symbol, deleted })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

app.delete('/api/splits', requireAuth, async (req, res) => {
  try {
    const deleted = databaseService.deleteAllSplits()
    await logActivity(req, 'delete_splits', `Cleared all ${deleted} split(s)`)
    res.json({ success: true, deleted })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// ─── Upcoming earnings ───────────────────────────────────────────────────────
// The earnings_cache table existed but nothing ever wrote to it, and the vol
// scanner's earnings_date column is fed by a field nothing sets — so the app had
// no earnings data at all. This fills it.
//
// Source is Nasdaq, which returns a sentence rather than a date:
//   "Earnings announcement* for NVDA: Aug 26, 2026"
// Yahoo's quoteSummary would be tidier but now 401s without a crumb, same as the
// quote endpoint that broke price updates.
const EARNINGS_TTL_MS = 24 * 60 * 60 * 1000

function parseNasdaqEarnings(announcement) {
  if (!announcement) return null
  const m = String(announcement).match(/:\s*([A-Z][a-z]{2}\s+\d{1,2},\s*\d{4})\s*$/)
  if (!m) return null            // no date scheduled — a normal, common answer
  const d = new Date(m[1])
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10)
}

/**
 * Nasdaq's earnings calendar, one day at a time: every company reporting that
 * date, with before-open / after-close. The per-ticker lookup below drops the
 * date on the day of the report itself ("hasn't provided the upcoming date"),
 * which is exactly the day it matters most -- the calendar still lists it.
 * Cached per date: an hour for today, six for later days.
 */
const earningsCalCache = new Map()
async function fetchEarningsCalendarDay(date) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
  const hit = earningsCalCache.get(date)
  if (hit && Date.now() - hit.at < (date === today ? 60 : 360) * 60000) return hit.rows
  const resp = await axios.get('https://api.nasdaq.com/api/calendar/earnings', {
    params: { date }, timeout: 10000,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'application/json',
    },
  })
  const rows = (resp.data?.data?.rows || []).map(r => ({
    ticker: String(r.symbol || '').toUpperCase(),
    time: r.time === 'time-pre-market' ? 'before open' : r.time === 'time-after-hours' ? 'after close' : null,
    // Filled in once the company has reported -- the day's own actuals, which
    // reach the calendar well before the per-company surprise table.
    eps: r.eps ?? null,
    epsForecast: r.epsForecast ?? null,
    surprise: r.surprise ?? null,
  }))
  earningsCalCache.set(date, { at: Date.now(), rows })
  return rows
}

/** ticker -> { date, time } for the next `days` calendar days (weekdays only). */
async function earningsCalendarWindow(days = 21) {
  const dates = []
  const start = new Date(new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) + 'T12:00:00Z')
  for (let i = 0; i <= days; i++) {
    const d = new Date(start.getTime() + i * 86400000)
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) dates.push(d.toISOString().slice(0, 10))
  }
  const map = {}
  let failed = 0
  for (let i = 0; i < dates.length; i += 5) {
    await Promise.all(dates.slice(i, i + 5).map(async date => {
      try {
        for (const r of await fetchEarningsCalendarDay(date)) if (r.ticker && !map[r.ticker]) map[r.ticker] = { date, time: r.time, eps: r.eps, epsForecast: r.epsForecast, surprise: r.surprise }
      } catch { failed++ }
    }))
  }
  return { map, dates, failed }
}

// Warm it shortly after boot so the first Dashboard load isn't the one waiting.
setTimeout(() => { earningsCalendarWindow(21).catch(() => {}) }, 20000)

async function fetchEarningsDate(ticker) {
  const url = `https://api.nasdaq.com/api/analyst/${encodeURIComponent(ticker)}/earnings-date`
  const resp = await axios.get(url, {
    timeout: 8000,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'application/json',
    },
  })
  return parseNasdaqEarnings(resp.data?.data?.announcement)
}

app.get('/api/earnings', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null

    // Holdings that matter: shares held, plus the underlyings of open options.
    const stock = databaseService.getStockPositionsWithCost(userId, null, brokerFilter)
    const optionUnderlyings = databaseService.getOpenOptionPositions(userId, brokerFilter)
      .map(p => parseOptionDescription(p.symbol)?.ticker)
      .filter(Boolean)
    // Shares actually held -- the stock map also carries names long since sold,
    // and those used to fill the 40-name cap ahead of real holdings.
    const tickers = [...new Set([...Object.keys(stock).filter(t => stock[t]?.position > 0), ...optionUnderlyings])]
      .filter(t => /^[A-Z.]{1,6}$/.test(t))

    const now = Date.now()
    const out = []
    const stale = []
    for (const t of tickers) {
      const hit = databaseService.getEarnings(t)
      if (hit && hit.updated_at && (now - hit.updated_at * 1000) < EARNINGS_TTL_MS) {
        out.push({ ticker: t, earningsDate: hit.earnings_date || null, cached: true })
      } else {
        stale.push(t)
      }
    }

    // Nasdaq is not a bulk API, so this is one call per stale ticker, spaced out.
    // Anything that fails keeps whatever was cached rather than blanking the row.
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
    // The calendar covers the next three weeks for every name at once; the
    // per-ticker lookup is only needed for what it doesn't list.
    let cal = { map: {}, failed: 0, dates: [] }
    try { cal = await earningsCalendarWindow(21) } catch { /* fall back to per-ticker */ }

    // A bound on upstream calls per request; the rest refresh on a later load.
    for (const t of stale.filter(t => !cal.map[t]).slice(0, 40)) {
      const prev = databaseService.getEarnings(t)?.earnings_date ?? null
      let date = null
      try { date = await fetchEarningsDate(t) } catch { date = prev }
      // Nasdaq blanks the date on report day, so a blank never erases one that
      // hasn't passed yet.
      if (!date && prev && prev >= today) date = prev
      databaseService.setEarnings(t, date)
      out.push({ ticker: t, earningsDate: date, cached: false })
      await new Promise(r => setTimeout(r, 350))
    }
    for (const t of stale.filter(t => cal.map[t])) out.push({ ticker: t, earningsDate: null, cached: false })
    // Calendar wins inside its window: it is the day-of source of truth.
    for (const r of out) {
      const c = cal.map[r.ticker]
      if (c) {
        r.earningsDate = c.date; r.time = c.time
        if (databaseService.getEarnings(r.ticker)?.earnings_date !== c.date) databaseService.setEarnings(r.ticker, c.date)
      }
    }

    const upcoming = out
      .filter(r => r.earningsDate && r.earningsDate >= today)
      .map(r => ({
        ...r,
        daysAway: Math.round((new Date(r.earningsDate).getTime() - new Date(today).getTime()) / 86400000),
        shares: stock[r.ticker]?.position ?? null,
        hasOptions: optionUnderlyings.includes(r.ticker),
      }))
      .sort((a, b) => a.earningsDate.localeCompare(b.earningsDate))

    // Which account(s) each upcoming name sits in. Per broker, because the
    // holdings above are already merged across them.
    if (upcoming.length) {
      const want = new Set(upcoming.map(r => r.ticker))
      const brokers = brokerFilter ? [brokerFilter] : databaseService.getBrokersForUser(userId).map(b => b.broker)
      const acct = {}
      for (const b of brokers) {
        const st = databaseService.getStockPositionsWithCost(userId, null, b)
        const opts = new Set(databaseService.getOpenOptionPositions(userId, b)
          .map(p => parseOptionDescription(p.symbol)?.ticker).filter(t => want.has(t)))
        for (const t of want) {
          const sh = st[t]?.position > 0 ? st[t].position : 0
          if (sh > 0 || opts.has(t)) (acct[t] ||= []).push({ broker: b, shares: sh || null, hasOptions: opts.has(t) })
        }
      }
      upcoming.forEach(r => { r.accounts = acct[r.ticker] || [] })
    }

    res.json({
      success: true,
      upcoming,
      // Said out loud rather than implied by an empty list: a holding with no
      // scheduled date is normal, not a failure.
      noDate: out.filter(r => !r.earningsDate).map(r => r.ticker),
      checked: out.length,
    })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// ─── Earnings history ────────────────────────────────────────────────────────
// What past reports looked like and what the stock did on each, so "the report
// was good and it got hammered" can be checked against how this name usually
// trades a print. Three Nasdaq feeds (EPS surprises, revenue by quarter, the
// forward consensus) plus Polygon daily closes for the price reaction.
//
// Nasdaq's revenue table labels its quarter groups wrongly (the "December" group
// holds the 09/30 figures), so revenue is keyed by the period-end date printed
// next to each EPS figure rather than by the group label.
const NASDAQ_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'application/json',
}
const earningsHistCache = new Map()

const nasdaqNum = (v) => {
  if (v == null) return null
  const s = String(v).trim()
  if (!s || s === 'N/A' || s === '--') return null
  const neg = /^\(.*\)$/.test(s) || s.startsWith('-')
  const n = parseFloat(s.replace(/[^0-9.]/g, ''))
  return Number.isFinite(n) ? (neg ? -n : n) : null
}
// "7/30/2026" -> "2026-07-30"
const mdyToIso = (s) => {
  const m = String(s || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/)
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null
}
// "Jun 2026" -> "2026-06"
const MONTHS = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' }
const qtrToYm = (s) => {
  const m = String(s || '').match(/([A-Za-z]{3})\w*[\s/]+(\d{4})/)
  return m && MONTHS[m[1]] ? `${m[2]}-${MONTHS[m[1]]}` : null
}

/** quarter-end "YYYY-MM" -> revenue in $ millions */
function parseNasdaqRevenue(table) {
  const out = {}
  const rows = table?.rows || []
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].value1 !== 'Revenue') continue
    const eps = rows[i + 1]?.value1 === 'EPS' ? rows[i + 1] : null
    if (!eps) continue
    for (const k of ['value2', 'value3', 'value4', 'value5']) {
      const iso = mdyToIso(eps[k])
      const rev = nasdaqNum(rows[i][k])
      if (iso && rev != null) out[iso.slice(0, 7)] = rev
    }
  }
  return out
}

async function nasdaqGet(path) {
  const r = await axios.get(`https://api.nasdaq.com/api/${path}`, { timeout: 10000, headers: NASDAQ_HEADERS })
  return r.data?.data || null
}

// ─── Closing bid/ask for held options ────────────────────────────────────────
// Saved so the day move can later be measured quote to quote. Nothing reads
// these into a P&L figure yet.
const quoteCloseStatus = { lastRunAt: null, running: false, wanted: 0, saved: 0, twoSided: 0, missing: 0, tickersFailed: 0, lastError: null }

/** Open contracts by ticker, across the given users. */
function heldOptionLegs(userIds, today) {
  const byTicker = new Map()
  const seen = new Set()
  for (const id of userIds) {
    for (const p of databaseService.getOpenOptionPositions(id)) {
      const o = parseOptionDescription(p.symbol || '')
      if (!o || !(Math.abs(p.net_long || 0) + Math.abs(p.net_short || 0) > 0)) continue
      const expiry = `${o.year}-${o.month}-${o.day}`
      if (expiry < today) continue
      const right = o.type === 'put' ? 'P' : 'C'
      const key = optionKey(o.ticker, expiry, o.strike, right)
      if (seen.has(key)) continue
      seen.add(key)
      if (!byTicker.has(o.ticker)) byTicker.set(o.ticker, [])
      byTicker.get(o.ticker).push({ key, expiry, strike: Number(o.strike), right })
    }
  }
  return byTicker
}

async function fetchOptionBook(ticker, from, to) {
  for (const assetclass of ['stocks', 'etf']) {
    const r = await axios.get(`https://api.nasdaq.com/api/quote/${encodeURIComponent(ticker)}/option-chain`, {
      params: { assetclass, limit: 20000, fromdate: from, todate: to, money: 'all', callput: 'callput' },
      timeout: 20000, headers: NASDAQ_HEADERS,
    })
    const parsed = parseNasdaqBook(r.data?.data)
    if (parsed.book.size) return parsed
  }
  throw new Error('no chain returned')
}

async function captureQuoteCloses() {
  if (quoteCloseStatus.running) return
  quoteCloseStatus.running = true
  try {
    const { date } = etClock()
    const byTicker = heldOptionLegs(databaseService.getAllUsers().map(u => u.id), date)
    const s = { wanted: 0, saved: 0, twoSided: 0, missing: 0, tickersFailed: 0, lastError: null }
    let queue = [...byTicker]
    for (const [, legs] of queue) s.wanted += legs.length
    let failed = []
    const worker = async () => {
      while (queue.length) {
        const [ticker, legs] = queue.shift()
        try {
          const days = legs.map(l => l.expiry).sort()
          const book = await fetchOptionBook(ticker, days[0], days[days.length - 1])
          const now = new Date()
          // Checked per name at the moment of saving: a run that starts at 3:59
          // must not finish by storing a 4:01 book.
          if (etClock(now).mins >= 16 * 60 || !bookIsCurrent(book.asOf, now)) throw new Error(`stale book, as of ${book.asOf}`)
          const { found, missing } = quotesForLegs(legs, book)
          databaseService.saveOptionQuoteCloses(date, Math.floor(now.getTime() / 1000),
            found.map(f => ({ ...f, underlying: book.spot, asOf: book.asOf })))
          s.saved += found.length
          s.twoSided += found.filter(f => f.mid != null).length
          s.missing += missing.length
        } catch (e) {
          failed.push([ticker, legs])
          s.lastError = e.message
          console.warn(`quote close ${ticker}:`, e.message)
        }
      }
    }
    // One refused request shouldn't cost a name its closing price. Slower and one
    // at a time on the retries, in case it was refused for asking too fast.
    await Promise.all([worker(), worker(), worker()])
    for (const waitMs of [1500, 5000]) {
      if (!failed.length) break
      await new Promise(r => setTimeout(r, waitMs))
      queue = failed
      failed = []
      await worker()
    }
    s.tickersFailed = failed.length
    if (!failed.length) s.lastError = null
    Object.assign(quoteCloseStatus, s)
    console.log(`Quote closes: ${s.saved}/${s.wanted} saved, ${s.tickersFailed} names failed`)
  } catch (e) {
    quoteCloseStatus.lastError = e.message
    console.error('quote close capture failed:', e.message)
  } finally {
    quoteCloseStatus.lastRunAt = new Date().toISOString()
    quoteCloseStatus.running = false
  }
}
if (process.env.NODE_ENV !== 'test') {
  setInterval(() => {
    const last = quoteCloseStatus.lastRunAt ? Date.parse(quoteCloseStatus.lastRunAt) : 0
    if (captureDue(new Date(), last)) captureQuoteCloses()
  }, 30000)
}

/** GET /api/option-quote-closes?date= — what was saved for the user's own legs, and what wasn't. */
app.get('/api/option-quote-closes', requireAuth, (req, res) => {
  try {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : etClock().date
    const saved = new Map(databaseService.getOptionQuoteCloses(date).map(r => [r.contract_key, r]))
    const legs = [...heldOptionLegs([req.user.userId], date).values()].flat()
    res.json({
      success: true, date, held: legs.length, status: quoteCloseStatus,
      rows: legs.filter(l => saved.has(l.key)).map(l => saved.get(l.key)),
      missing: legs.filter(l => !saved.has(l.key)).map(l => l.key),
    })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// ─── What options price in ───────────────────────────────────────────────────
// Expected move and chance of finishing above given prices, for the chart's
// Realistic bounce box.
const rangeBookCache = new Map()
app.get('/api/options-range', requireAuth, async (req, res) => {
  try {
    const symbol = String(req.query.symbol || '').toUpperCase()
    if (!/^[A-Z.]{1,6}$/.test(symbol)) return res.status(400).json({ success: false, error: 'bad symbol' })
    const levels = String(req.query.levels || '').split(',').map(Number).filter(v => v > 0 && Number.isFinite(v)).slice(0, 8)
    let hit = rangeBookCache.get(symbol)
    if (!hit || Date.now() - hit.at > 120000) {
      for (const [k, v] of rangeBookCache) if (Date.now() - v.at > 600000) rangeBookCache.delete(k)
      const iso = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10)
      hit = { at: Date.now(), book: await fetchOptionBook(symbol, iso(14), iso(300)) }
      rangeBookCache.set(symbol, hit)
    }
    res.json({ success: true, symbol, spot: hit.book.spot, asOf: hit.book.asOf, session: currentUsSession(), levels, expiries: optionsRange(hit.book, levels) })
  } catch (e) {
    res.json({ success: false, error: e.message === 'no chain returned' ? 'none listed' : 'unavailable right now' })
  }
})

// ─── Playbook ────────────────────────────────────────────────────────────────
// Each stock held: its mode, the week's likely range, and a hedge that can be
// traded. Display only; nothing here places or records anything.
const gaugeTable = JSON.parse(fs.readFileSync(new URL('./utils/gaugeStats.json', import.meta.url), 'utf8'))
const playbookBars = new Map()
async function playbookHistory(ticker) {
  const hit = playbookBars.get(ticker)
  // A copy taken before the close must not pass its part-day bar off as finished after it.
  const then = hit && etClock(new Date(hit.at)), now = etClock(new Date())
  const spansClose = hit && (then.date !== now.date || (then.mins < 16 * 60 && now.mins >= 16 * 60))
  if (hit && !spansClose && Date.now() - hit.at < 10 * 60000) return hit.bars
  const bars = (await priceService.fetchHistoricalPrices(ticker, '2y', '1d')).filter(b => b.high > 0 && b.low > 0 && b.close > 0)
  if (!bars.length) throw new Error('no price history')
  playbookBars.set(ticker, { at: Date.now(), bars })
  return bars
}
app.get('/api/playbook', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const broker = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const clock = etClock()
    const stock = databaseService.getStockPositionsWithCost(userId, null, broker)
    const held = Object.keys(stock).filter(t => stock[t]?.position > 0 && /^[A-Z.]{1,6}$/.test(t))
    const open = new Map()
    for (const p of databaseService.getOpenOptionPositions(userId, broker)) {
      const o = parseOptionDescription(p.symbol || '')
      if (!o) continue
      const expiry = `${o.year}-${o.month}-${o.day}`
      for (const [side, n] of [['long', p.net_long], ['short', p.net_short]]) {
        if (n > 0) open.set(o.ticker, [...(open.get(o.ticker) || []), { expiry, strike: Number(o.strike), type: o.type, side, n }])
      }
    }
    let earnings = {}
    try { const w = await earningsCalendarWindow(14); if (!w.failed) earnings = w.map } catch { /* left off */ }
    const prices = await priceService.fetchDailyChange(held)
    const iso = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10)
    const rows = [], failed = []
    const queue = [...held]
    const worker = async () => {
      while (queue.length) {
        const ticker = queue.shift()
        try {
          const all = await playbookHistory(ticker)
          const { done, live } = splitLiveBar(all)
          const spot = prices[ticker]?.current || all[all.length - 1].close
          const prevClose = prices[ticker]?.prevClose || done[done.length - 1].close
          // After the close today's bar is complete, so the jump that matters is
          // from today's close to the extended-hours price.
          const lastDone = done[done.length - 1].close
          const at = (bars, s, l = null) => { const a = analyzeStructure(bars); return classify({ a, turn: a && pendingTurn(bars, a.swings), bars, spot: s, live: l }) }
          const c = at(done, spot, live)
          if (!c) throw new Error('not enough swings yet')
          // "New" means since the last close before today: the latest finished bar,
          // unless that bar is today's.
          const was = etClock(new Date(done[done.length - 1].timestamp)).date === clock.date ? done.slice(0, -1) : done
          const before = at(was, was[was.length - 1].close)
          let book = null, planError = null
          try {
            try { book = await fetchOptionBook(ticker, clock.date, iso(14)) }
            catch { await new Promise(r => setTimeout(r, 1500)); book = await fetchOptionBook(ticker, clock.date, iso(14)) }
          } catch { planError = 'No weekly option quotes.' }
          const expiries = book ? [...new Set([...book.book.keys()].map(k => k.split('|')[0]))] : []
          // With no weeklies listed the gauge still runs to the calendar's Friday.
          const friday = (() => { const d = new Date(`${clock.date}T12:00:00Z`); const add = (5 - d.getUTCDay() + 7) % 7; return [0, 7].map(x => new Date(d.getTime() + (add + x) * 86400000).toISOString().slice(0, 10)) })()
          const week = weekLeft(clock.date, clock.mins, expiries.length ? expiries : friday)
          const gauge = week && weekGauge({ table: gaugeTable.table, spot, prevClose: lastDone, atr: c.atr, sessions: week.sessions })
          const e = earnings[ticker]
          const inWeek = e && week && e.date >= clock.date && e.date <= week.expiry && !(e.date === clock.date && clock.mins >= 16 * 60 && !/after/i.test(e.time || ''))
          let plan = null
          if (book && week && gauge) {
            // Strikes are chosen around the price the quotes were taken at. Moved
            // overnight, the quotes are stale and a strike picked off the new
            // price would be shown at a cost nobody can get.
            const optSpot = book.spot || spot
            const shift = optSpot - spot
            const g = { high: gauge.high.map(v => v + shift), low: gauge.low.map(v => v + shift), close: gauge.close.map(v => v + shift) }
            const strikes = [...new Set([...book.book.keys()].filter(k => k.startsWith(`${week.expiry}|`)).map(k => Number(k.split('|')[1])))].sort((x, y) => x - y)
            plan = { expiry: week.expiry, ...hedgePlan({ ...c, spot: optSpot, range: g, strikes, quote: (k, r) => book.book.get(`${week.expiry}|${k}|${r}`) || null }) }
          }
          const shares = stock[ticker].position
          const next = c.mode === 'breakout' ? `Failure is a close back under $${c.level.toFixed(2)}.`
            : c.mode === 'higherLow' ? `Next: a close above $${c.confirm.toFixed(2)}. Off if it trades under $${c.hold.toFixed(2)}.`
            : c.mode === 'topping' && c.confirm != null ? `Next: a close under $${c.confirm.toFixed(2)}. Off above $${c.hold.toFixed(2)}.`
            : [c.turn != null && (spot < c.turn) === (c.turn > c.extreme) ? `${c.turn > c.extreme ? 'Bounce starts above' : 'Pullback starts under'} about $${c.turn.toFixed(2)}.` : '',
               c.breakAbove != null ? `Breakout above $${c.breakAbove.toFixed(2)}.` : '', c.breakBelow != null ? `Breakdown under $${c.breakBelow.toFixed(2)}.` : ''].filter(Boolean).join(' ')
          rows.push({
            ticker, shares, lots: Math.floor(shares / 100), spot, change: spot - prevClose, mode: c.mode, needsClose: c.needsClose, why: c.why, next, was: before?.mode || null,
            stretched: c.stretched, earnings: inWeek ? e.date : null, gauge, week, plan, planError, optSpot: book?.spot || spot,
            have: week ? (open.get(ticker) || []).filter(l => l.expiry === week.expiry).sort((x, y) => x.strike - y.strike).map(l => `${l.side} ${l.n}× ${l.strike} ${l.type}`) : [],
          })
        } catch (err) {
          failed.push({ ticker, error: err.message })
        }
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()])
    // Changes first, then by how much the mode asks for, then by size.
    rows.sort((x, y) => ((y.was && y.was !== y.mode) - (x.was && x.was !== x.mode)) || MODES[x.mode].rank - MODES[y.mode].rank || y.shares * y.spot - x.shares * x.spot)
    res.json({ success: true, session: currentUsSession(), stocks: gaugeTable.stocks, rows, failed })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// ─── Recovery view ───────────────────────────────────────────────────────────
// Every name held, with its open legs quoted, for the panel to reprice. Nothing
// is stored and no P&L figure reads it.
const recoveryBookCache = new Map()
app.get('/api/recovery', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const broker = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const today = etClock().date
    const keyOf = (o) => optionKey(o.ticker, `${o.year}-${o.month}-${o.day}`, o.strike, o.type === 'put' ? 'P' : 'C')
    const tradesByKey = new Map()
    for (const t of databaseService.getRawOptionTrades(userId, broker)) {
      const o = parseOptionDescription(t.symbol || '')
      if (!o) continue
      const k = keyOf(o)
      if (!tradesByKey.has(k)) tradesByKey.set(k, [])
      tradesByKey.get(k).push(t)
    }
    // Keyed on the contract: two spellings of one contract are one position.
    const legs = new Map()
    for (const p of databaseService.getOpenOptionPositions(userId, broker)) {
      const o = parseOptionDescription(p.symbol || '')
      if (!o) continue
      const expiry = `${o.year}-${o.month}-${o.day}`
      if (expiry < today) continue
      for (const [isLong, n] of [[true, p.net_long], [false, p.net_short]]) {
        if (!(n > 0)) continue
        const key = `${keyOf(o)}|${isLong ? 'L' : 'S'}`
        const l = legs.get(key)
        if (l) l.contracts += n
        else legs.set(key, { key, ticker: o.ticker, type: o.type === 'put' ? 'put' : 'call', expiry, strike: Number(o.strike), isLong, contracts: n, quoteKey: `${expiry}|${Number(o.strike)}|${o.type === 'put' ? 'P' : 'C'}`, contract: keyOf(o) })
      }
    }
    const stock = databaseService.getStockPositionsWithCost(userId, null, broker)
    const byTicker = new Map()
    for (const l of legs.values()) byTicker.set(l.ticker, [...(byTicker.get(l.ticker) || []), l])
    for (const [t, s] of Object.entries(stock)) if (s?.position > 0 && !byTicker.has(t)) byTicker.set(t, [])

    let earnings = new Map()
    try { const w = await earningsCalendarWindow(14); if (!w.failed) earnings = w.map } catch { /* left off */ }
    const prices = await priceService.fetchDailyChange([...byTicker.keys()].filter(t => /^[A-Z.]{1,6}$/.test(t)))
    const rows = [], failed = []
    const queue = [...byTicker]
    const now = Date.now()
    const worker = async () => {
      while (queue.length) {
        const [ticker, list] = queue.shift()
        const shares = stock[ticker]?.position > 0 ? stock[ticker].position : 0
        try {
          let book = null
          if (list.length) {
            const days = list.map(l => l.expiry).sort()
            const ck = `${ticker}|${days[0]}|${days[days.length - 1]}`
            const hit = recoveryBookCache.get(ck)
            if (hit && now - hit.at < 60000) book = hit.book
            else {
              try { book = await fetchOptionBook(ticker, days[0], days[days.length - 1]) }
              catch { await new Promise(r => setTimeout(r, 1500)); book = await fetchOptionBook(ticker, days[0], days[days.length - 1]) }
              recoveryBookCache.set(ck, { at: Date.now(), book })
            }
          }
          // The chain's own last trade where there is one: option quotes and the
          // price they are measured from must share a moment.
          const spot = book?.spot || prices[ticker]?.current
          if (!(spot > 0)) throw new Error('no price')
          const e = earnings.get ? earnings.get(ticker) : earnings[ticker]
          rows.push({
            ticker, shares, spot, earnings: e?.date || null,
            legs: fillSigmas(list.map(l => {
              const { quoteKey, contract, ticker: _t, ...leg } = l
              return quoteLeg({ ...leg, basis: openBasis(tradesByKey.get(contract) || [], l.isLong, l.contracts) }, book?.book.get(quoteKey), spot, now)
            })),
          })
        } catch (err) {
          failed.push({ ticker, error: err.message })
        }
      }
    }
    await Promise.all([worker(), worker(), worker()])
    for (const [k, v] of recoveryBookCache) if (now - v.at > 300000) recoveryBookCache.delete(k)
    res.json({ success: true, now, taxYear: Number(today.slice(0, 4)), session: currentUsSession(), rows, failed })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// ─── Weekly call spread candidates ───────────────────────────────────────────
// Names in the book that are up a few dollars today, with the weekly call
// credit spreads they would support. Own names only: this account never sells a
// spread with nothing behind it. Quotes are Nasdaq's public chain, because the
// Polygon plan serves no option quotes and a modelled credit is not a fill.
const chainCache = new Map()
async function fetchCallChain(ticker, from, to) {
  const key = `${ticker}|${from}|${to}`
  const hit = chainCache.get(key)
  if (hit && Date.now() - hit.at < 60000) return hit.chain
  for (const [k, v] of chainCache) if (Date.now() - v.at > 600000) chainCache.delete(k)
  let chain = null
  // The same endpoint needs to be told whether the name is a stock or an ETF.
  for (const assetclass of ['stocks', 'etf']) {
    const r = await axios.get(`https://api.nasdaq.com/api/quote/${encodeURIComponent(ticker)}/option-chain`, {
      params: { assetclass, limit: 2000, fromdate: from, todate: to, money: 'all', callput: 'call' },
      timeout: 12000, headers: NASDAQ_HEADERS,
    })
    chain = parseNasdaqChain(r.data?.data)
    if (Object.keys(chain.calls).length) break
  }
  if (!chain || !Object.keys(chain.calls).length) throw new Error('no weekly options listed')
  chainCache.set(key, { at: Date.now(), chain })
  return chain
}

const fadeCloseCache = new Map()
async function fadeCloses(ticker) {
  const hit = fadeCloseCache.get(ticker)
  if (hit && Date.now() - hit.at < 6 * 3600000) return hit.closes
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
  const closes = (await priceService.fetchHistoricalPrices(ticker, '1y', '1d'))
    .filter(b => String(b.date).slice(0, 10) < today).map(b => b.close)
  fadeCloseCache.set(ticker, { at: Date.now(), closes })
  return closes
}

const spreadMoveCache = new Map()
app.get('/api/call-spread-candidates', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const broker = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const min = Math.max(1, Number(req.query.min) || 3)
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })

    const stock = databaseService.getStockPositionsWithCost(userId, null, broker)
    const callLegs = {}
    const names = new Set(Object.keys(stock).filter(t => stock[t]?.position > 0))
    for (const p of databaseService.getOpenOptionPositions(userId, broker)) {
      const o = parseOptionDescription(p.symbol)
      if (!o) continue
      const expiry = `${o.year}-${o.month}-${o.day}`
      if (expiry < today) continue
      names.add(o.ticker)
      if (o.type !== 'call') continue
      const isLong = p.net_long > 0
      ;(callLegs[o.ticker] ||= []).push({ expiry, strike: o.strike, isLong, contracts: isLong ? p.net_long : p.net_short })
    }
    const tickers = [...names].filter(t => /^[A-Z.]{1,6}$/.test(t)).sort()

    const moveKey = tickers.join(',')
    let moves = spreadMoveCache.get(moveKey)
    if (!moves || Date.now() - moves.at > 45000) {
      moves = { at: Date.now(), daily: await priceService.fetchDailyChange(tickers) }
      spreadMoveCache.clear()
      spreadMoveCache.set(moveKey, moves)
    }
    const movers = tickers.filter(t => moves.daily[t]?.change > 0)
      .map(t => ({ ticker: t, price: moves.daily[t].current, change: moves.daily[t].change, pct: moves.daily[t].pct }))
      .sort((a, b) => b.change - a.change)
    const base = {
      success: true, today, session: currentUsSession(), checked: tickers.length,
      // Said out loud: a name with no price is not a name that didn't move.
      unpriced: tickers.filter(t => !moves.daily[t]),
      movers,
    }
    // The pill's count needs only the moves; chains load when it is opened.
    if (req.query.chains !== '1') return res.json(base)

    const to = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10)
    let earnings = null
    try {
      const w = await earningsCalendarWindow(14)
      if (!w.failed) earnings = w.map
    } catch { /* reported as unknown below */ }
    const qualified = movers.filter(m => m.change >= min - 0.005)
    const rows = []
    for (let i = 0; i < qualified.length; i += 4) {
      rows.push(...await Promise.all(qualified.slice(i, i + 4).map(async m => {
        const legs = callLegs[m.ticker] || []
        const shares = stock[m.ticker]?.position > 0 ? stock[m.ticker].position : 0
        const row = { ...m, shares, ...callExposure(legs, shares), weeks: {}, error: null }
        try {
          const chain = await fetchCallChain(m.ticker, today, to)
          // The chain's own last trade, so the odds and the quotes share a
          // moment. Pre-market the live price has moved and the quotes have not.
          const spot = chain.spot || m.price
          row.quoteSpot = spot
          row.quoteAsOf = chain.asOf
          const wk = weeklyExpiries(Object.keys(chain.calls), today)
          let closes = null
          try { closes = await fadeCloses(m.ticker) } catch { /* shown as unavailable */ }
          for (const [k, expiry] of Object.entries(wk)) {
            if (!expiry) continue
            const T = (Date.parse(`${expiry}T21:00:00Z`) - Date.now()) / (365 * 86400000)
            const sessions = sessionsUntil(today, expiry)
            const e = earnings?.[m.ticker]
            const widths = listedWidths(chain.calls[expiry], spot)
            row.weeks[k] = {
              expiry, sessions,
              spreads: pickSpreads(buildCallSpreads({ calls: chain.calls[expiry], spot, T, widths })),
              // No such strikes listed is a different answer from no credit.
              hasWidths: widths,
              earnings: e && e.date <= expiry ? { date: e.date, time: e.time } : null,
              earningsUnknown: !earnings,
              existing: legs.filter(l => l.expiry === expiry),
              fade: closes?.length > 60 ? fadeStats(closes, m.pct, sessions) : null,
            }
          }
        } catch (err) {
          row.error = err.message
        }
        return row
      })))
    }
    res.json({ ...base, min, rows })
  } catch (e) {
    console.error('call-spread-candidates error:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

app.get('/api/earnings-history', requireAuth, async (req, res) => {
  try {
    const ticker = String(req.query.ticker || '').toUpperCase().trim()
    if (!/^[A-Z.]{1,6}$/.test(ticker)) return res.status(400).json({ success: false, error: 'bad ticker' })
    const hit = earningsHistCache.get(ticker)
    if (hit && Date.now() - hit.at < 60 * 60000) return res.json(hit.body)

    const enc = encodeURIComponent(ticker)
    const [surprise, revenue, forecast, cal] = await Promise.all([
      nasdaqGet(`company/${enc}/earnings-surprise`).catch(() => null),
      nasdaqGet(`company/${enc}/revenue?limit=1`).catch(() => null),
      nasdaqGet(`analyst/${enc}/earnings-forecast`).catch(() => null),
      earningsCalendarWindow(21).catch(() => null),
    ])

    const revByQ = parseNasdaqRevenue(revenue?.revenueTable)
    const quarters = (surprise?.earningsSurpriseTable?.rows || []).map(r => {
      const ym = qtrToYm(r.fiscalQtrEnd)
      const prevYm = ym ? `${Number(ym.slice(0, 4)) - 1}${ym.slice(4)}` : null
      const rev = ym ? revByQ[ym] ?? null : null
      const revPrev = prevYm ? revByQ[prevYm] ?? null : null
      return {
        fiscalQtrEnd: r.fiscalQtrEnd,
        reported: mdyToIso(r.dateReported),
        eps: nasdaqNum(r.eps),
        epsEstimate: nasdaqNum(r.consensusForecast),
        surprisePct: nasdaqNum(r.percentageSurprise),
        revenueM: rev,
        revenueYoYPct: rev != null && revPrev > 0 ? Math.round((rev / revPrev - 1) * 1000) / 10 : null,
      }
    }).filter(q => q.reported)

    // Price reaction from daily closes. Whether a report came before the open
    // or after the close isn't known for past quarters, so the move is taken
    // from the last close BEFORE the report date to the first close AFTER it —
    // that window holds the reaction either way.
    let bars = []
    const polygonKey = process.env.POLYGON_API_KEY || ''
    if (polygonKey) {
      try {
        const to = new Date().toISOString().slice(0, 10)
        const from = new Date(Date.now() - 560 * 86400000).toISOString().slice(0, 10)
        const r = await axios.get(`https://api.polygon.io/v2/aggs/ticker/${enc}/range/1/day/${from}/${to}`, {
          params: { apiKey: polygonKey, adjusted: true, sort: 'asc', limit: 1000 }, timeout: 10000,
        })
        bars = (r.data?.results || []).map(b => ({
          date: new Date(b.t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }), c: b.c,
        }))
      } catch { /* reaction columns stay empty */ }
    }
    const pct = (a, b) => (a > 0 && b > 0 ? Math.round((b / a - 1) * 1000) / 10 : null)
    for (const q of quarters) {
      const before = bars.filter(b => b.date < q.reported).pop()
      const iAfter = bars.findIndex(b => b.date > q.reported)
      const after = iAfter >= 0 ? bars[iAfter] : null
      q.closeBefore = before?.c ?? null
      q.closeAfter = after?.c ?? null
      q.reactionPct = pct(before?.c, after?.c)
      // Did the move keep going? Five more sessions after the reaction day.
      const later = iAfter >= 0 ? bars[iAfter + 5] : null
      q.followThroughPct = later ? pct(after.c, later.c) : null
    }

    const fq = forecast?.quarterlyForecast?.rows?.[0] || null
    const calNext = cal?.map?.[ticker] || null
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
    // Reported today: the surprise table lags by a day or more, so take the
    // actuals from the calendar row and put the report at the top. Its
    // reaction stays empty until the next session closes.
    const reportedToday = calNext && calNext.date <= today && nasdaqNum(calNext.eps) != null
      && !quarters.some(q => q.reported >= calNext.date)
    if (reportedToday) {
      const before = bars.filter(b => b.date < calNext.date).pop()
      const sameDay = bars.find(b => b.date === calNext.date)
      // After the close the day's own close is still the "before" price.
      const base = calNext.time === 'after close' ? (sameDay || before) : before
      quarters.unshift({
        fiscalQtrEnd: fq?.fiscalEnd || 'Latest', reported: calNext.date, time: calNext.time, fromCalendar: true,
        eps: nasdaqNum(calNext.eps), epsEstimate: nasdaqNum(calNext.epsForecast), surprisePct: nasdaqNum(calNext.surprise),
        revenueM: null, revenueYoYPct: null,
        closeBefore: base?.c ?? null, closeAfter: null, reactionPct: null, followThroughPct: null,
      })
    }
    const last = bars[bars.length - 1] || null
    const lastReport = quarters.find(q => q.closeAfter) || null
    const pastDays = (n) => (bars.length > n ? pct(bars[bars.length - 1 - n].c, last.c) : null)

    const reacted = quarters.filter(q => q.reactionPct != null)
    const beats = quarters.filter(q => q.surprisePct != null && q.surprisePct > 0)
    const body = {
      success: true,
      ticker,
      price: last ? { close: last.c, date: last.date, chg5d: pastDays(5), chg10d: pastDays(10), chg20d: pastDays(20) } : null,
      reportedToday: !!reportedToday,
      next: !reportedToday && (calNext || fq) ? {
        date: calNext?.date || null,
        time: calNext?.time || null,
        daysAway: calNext?.date ? Math.round((new Date(calNext.date) - new Date(today)) / 86400000) : null,
        fiscalQtrEnd: fq?.fiscalEnd || null,
        epsEstimate: nasdaqNum(fq?.consensusEPSForecast),
        epsHigh: nasdaqNum(fq?.highEPSForecast),
        epsLow: nasdaqNum(fq?.lowEPSForecast),
        estimates: fq?.noOfEstimates ?? null,
        revisionsUp: fq?.up ?? null,
        revisionsDown: fq?.down ?? null,
      } : null,
      sinceLastReport: lastReport?.closeAfter && last ? {
        from: lastReport.closeAfter, pct: pct(lastReport.closeAfter, last.c),
      } : null,
      quarters,
      summary: {
        reports: quarters.length,
        beats: beats.length,
        avgAbsReactionPct: reacted.length
          ? Math.round(reacted.reduce((s, q) => s + Math.abs(q.reactionPct), 0) / reacted.length * 10) / 10 : null,
        beatAndFell: quarters.filter(q => q.surprisePct > 0 && q.reactionPct < 0).length,
      },
    }
    earningsHistCache.set(ticker, { at: Date.now(), body })
    res.json(body)
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

app.get('/api/brokers', requireAuth, (req, res) => {
  try {
    const rows = databaseService.getBrokersForUser(req.user.userId)
    res.json({ success: true, brokers: rows, supported: SUPPORTED_BROKERS })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// GET /api/extended-hours — pre/post market option marks.
//
// Robinhood moves the stock leg outside regular hours but leaves option marks
// frozen at the 4pm close, so a mixed portfolio reads inconsistently in the
// AM/PM. This reprices each open contract with Black-Scholes: the underlying
// comes from Yahoo's extended-hours feed, and the vol is the one calibrated to
// that contract's own closing mark (so skew is per-contract and the estimate is
// continuous with the close). Everything here is an ESTIMATE — the response
// labels it as such and flags the cases where it's least reliable.
app.get('/api/extended-hours', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const nowEt = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }))
    const today = nowEt.toISOString().slice(0, 10)

    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    // IV marks are market data — the closing vol for a contract is the same
    // wherever it's held, so they carry no broker. Scoping happens below via
    // the open-position set, which IS broker-filtered.
    const ivMarks = databaseService.getLatestOptionIvMarks(userId)
    if (!ivMarks.length) {
      return res.json({
        success: true, session: 'unknown', positions: [],
        note: 'No closing implied vol captured yet. It records automatically after the 4pm ET close.',
      })
    }

    // Only price contracts that are still open and unexpired.
    // Direction and size matter, not just which contracts are open. A short
    // call's P&L is the OPPOSITE of the contract's value change — the mark going
    // up costs the seller money — so reporting the contract delta made every
    // covered call read backwards.
    const openBySymbol = new Map()
    databaseService.getOpenOptionPositions(userId, brokerFilter)
      .filter(p => (p.net_short > 0 || p.net_long > 0))
      .forEach(p => openBySymbol.set(p.symbol, {
        isShort: p.net_short > 0,
        contracts: p.net_short > 0 ? p.net_short : p.net_long,
      }))
    const openSymbols = new Set(openBySymbol.keys())
    const live = ivMarks.filter(m => openSymbols.has(m.symbol) && m.expiry > today)
    if (!live.length) {
      return res.json({ success: true, session: 'unknown', positions: [], note: 'No open unexpired option positions.' })
    }

    const tickers = [...new Set(live.map(m => m.ticker))]
    const ext = await priceService.fetchExtendedHours(tickers)

    // Earnings tonight is the big caveat: IV collapses after the print, and this
    // model holds vol constant, so those estimates can be well off.
    const earningsByTicker = {}
    for (const t of tickers) {
      try { earningsByTicker[t] = databaseService.getEarnings(t)?.earnings_date || null } catch { /* optional */ }
    }

    const positions = []
    for (const m of live) {
      const e = ext[m.ticker]
      if (!e || !(e.price > 0)) continue
      const yrs = ms => ms / (365.25 * 24 * 3600 * 1000)
      const expiryMs = new Date(m.expiry).getTime()
      const T1 = yrs(expiryMs - nowEt.getTime())                  // now → expiry
      const T0 = yrs(expiryMs - new Date(m.mark_date).getTime())  // calibration date → expiry
      if (!(T1 > 0) || !(T0 > 0)) continue

      // Anchor on the real closing mark and let Black-Scholes supply only the
      // change. See repriceFromClose for why the difference form is used.
      const estMark = repriceFromClose({
        type: m.opt_type, closeMark: m.close_mark,
        S0: m.underlying_close, S1: e.price,
        K: m.strike, T0, T1, sigma: m.sigma, r: RISK_FREE_RATE,
      })
      if (estMark == null) continue
      const contractDelta = estMark - m.close_mark
      const pos = openBySymbol.get(m.symbol) || { isShort: false, contracts: 1 }
      // +1 long, -1 short: what the holder actually makes or loses.
      const sign = pos.isShort ? -1 : 1
      const delta = contractDelta * sign
      const underlyingMove = e.price - m.underlying_close
      const movePct = m.underlying_close > 0 ? (underlyingMove / m.underlying_close) * 100 : 0

      positions.push({
        symbol: m.symbol,
        ticker: m.ticker,
        type: m.opt_type,
        strike: m.strike,
        expiry: m.expiry,
        closeMark: round2(m.close_mark),
        estMark: round2(estMark),
        isShort: pos.isShort,
        contracts: pos.contracts,
        // P&L from the holder's side, and for the whole position — not the
        // contract's value change, and not per single contract.
        changePerShare: round2(delta),
        changePerContract: round2(delta * 100),
        positionPnl: round2(delta * 100 * pos.contracts),
        contractMarkChange: round2(contractDelta),
        underlyingClose: round2(m.underlying_close),
        underlyingNow: round2(e.price),
        underlyingMovePct: Math.round(movePct * 100) / 100,
        sigma: Math.round(m.sigma * 1000) / 1000,
        ivDate: m.mark_date,
        session: e.session,
        // Reliability flags — surfaced so a confident-looking number isn't trusted blindly.
        noExtendedTrade: e.stale,
        staleIv: m.mark_date < today,
        earningsTonight: !!earningsByTicker[m.ticker] && earningsByTicker[m.ticker] === today,
        largeMove: Math.abs(movePct) > 3,
        estimated: true,
      })
    }

    const session = Object.values(ext).find(v => v?.session)?.session || 'unknown'
    res.json({
      success: true,
      session,
      asOf: Date.now(),
      positions,
      estimated: true,
      note: 'Model estimate: Black-Scholes repriced on the extended-hours underlying, holding each contract\'s closing implied vol constant.',
    })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// Manual trigger for the closing-IV capture (the scheduled run is 4:05-4:30pm ET).
app.post('/api/extended-hours/capture-iv', requireAuth, async (req, res) => {
  try {
    const saved = await captureClosingIV(req.user.userId)
    res.json({ success: true, captured: saved })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// GET /api/short-calls — short call positions with current prices
app.get('/api/short-calls', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    // Broker tab: 'all' (or absent) keeps every broker.
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const entries = databaseService.getShortCallEntries(userId, brokerFilter)

    // Get open short option positions for status determination
    const openPositions = databaseService.getOpenOptionPositions(userId, brokerFilter)
    const openShortSymbols = new Set(
      openPositions.filter(p => p.net_short > 0).map(p => p.symbol)
    )
    const netShortBySymbol = {}
    openPositions.forEach(p => { netShortBySymbol[p.symbol] = p.net_short })

    // ── Which ENTRIES are still open ─────────────────────────────────────
    //
    // Open-ness was decided per SYMBOL: if a contract had any short position
    // left, every entry for it showed as open. Buy one back and re-sell it and
    // you get a third entry — a new sale date — while the net is still two, so
    // the tracker listed three open calls for a two-call position. That's the
    // HOOD case: bought a call back, sold shares, then reversed both.
    //
    // net_short is now allocated across a symbol's entries, NEWEST SALE FIRST.
    // Newest-first because a re-sold contract is the position actually held
    // now; the older entry it replaced is the one that was closed. Entries past
    // the allocation are marked closed.
    const openContractsByEntry = allocateOpenShortContracts(
      entries, openShortSymbols, netShortBySymbol)

    // ── Covering long calls ──────────────────────────────────────────────
    // short_call_entries only ever holds STO calls, so the long leg of a
    // vertical was never a candidate here — it wasn't filtered out, it was
    // never looked for. Built before the price fetch because the long leg needs
    // a mark of its own: without one the P&L is the short leg alone, which
    // overstates the loss on a rally by exactly what the long leg gained.
    const availableLongs = openPositions
      .filter(p => p.net_long > 0)
      .map(p => {
        const parsed = parseOptionDescription(p.symbol)
        if (!parsed || parsed.type !== 'call') return null
        return {
          symbol: p.symbol,
          ticker: parsed.ticker,
          strike: parsed.strike,
          expiry: `${parsed.year}-${parsed.month}-${parsed.day}`,
          remaining: p.net_long,
          costPerContract: p.bto_contracts > 0 ? Math.abs(p.total_paid) / p.bto_contracts : 0,
        }
      })
      .filter(Boolean)

    // Fetch current option prices via Polygon for open positions
    const polygonKey = process.env.POLYGON_API_KEY || ''
    const optionPrices = {} // fresh marks (live quote / today's trade)
    const optionClose = {}  // stale fallback marks (daily close / old trade)
    const polygonStockPrices = {}
    if (polygonKey) {
      // Long legs are priced alongside the shorts. Same marks, same fallbacks —
      // a spread's P&L is only right if both sides are marked the same way.
      const toPrice = [
        ...entries.filter(e => openShortSymbols.has(e.symbol)).map(e => e.symbol),
        ...availableLongs.map(l => l.symbol),
      ]
      // The same source order every other view uses, and for the same reason the
      // comment on /api/options-pnl/ytd gives: two views of one position must not
      // price it differently. This endpoint was the last one still on Polygon
      // alone, so the tracker agreed with Net + Open whenever Polygon's print
      // happened to be good and silently disagreed when it did not -- right on a
      // liquid name, wrong on a LEAP that has not traded for days.
      //
      //   live IBKR book -> freshest stored IBKR close (aged) -> Polygon
      //
      // Both are looked up per contract and under the order-flow owner as well,
      // exactly as optionMark is consulted elsewhere.
      const trackerIbkrCloses = {
        ...databaseService.getLatestIbkrOptionCloses(orderFlowOwner(), todayStrLocal()),
        ...databaseService.getLatestIbkrOptionCloses(req.user.userId, todayStrLocal()),
      }
      for (const symbol of [...new Set(toPrice)]) {
        const polygonTicker = toPolygonTicker(symbol)
        const parsed = parseOptionDescription(symbol)
        if (!polygonTicker || !parsed) continue
        const exp = `${parsed.year}-${parsed.month}-${parsed.day}`
        const live = optionMark(req.user.userId, parsed.ticker, exp, parsed.strike, parsed.type)
          || optionMark(orderFlowOwner(), parsed.ticker, exp, parsed.strike, parsed.type)
        if (live?.mid > 0) {
          optionPrices[symbol] = live.mid
          continue              // a live two-sided book needs no fallback behind it
        }
        // No live book: the last real one for this contract. Used unaged here --
        // the tracker reads per contract rather than totalling a book, and the
        // ageing needs an underlying price per close date that this endpoint does
        // not gather. Still a real two-sided market, which beats a stale print.
        const storedKey = optionKey(parsed.ticker, exp, parsed.strike, parsed.type)
        const stored = trackerIbkrCloses[storedKey]
        if (stored?.mid > 0) optionClose[symbol] = stored.mid
        // Real (delayed) bid/ask mid from the quotes endpoint — the actual market mark.
        const qMid = await fetchOptionQuoteMid(polygonTicker, polygonKey)
        if (qMid > 0) optionPrices[symbol] = qMid
        try {
          const url = `https://api.polygon.io/v3/snapshot/options/${parsed.ticker}/${polygonTicker}`
          const resp = await axios.get(url, { params: { apiKey: polygonKey }, timeout: 5000 })
          const snap = resp.data?.results
          if (snap) {
            if (!(qMid > 0)) {
              const fresh = freshOptionMark(snap)   // snapshot last_quote (usually null on delayed)
              if (fresh > 0) optionPrices[symbol] = fresh
            }
            const stale = staleOptionMark(snap)   // daily close / old trade (fallback)
            // Only if no stored IBKR book filled this slot. A two-sided market
            // from the recorder outranks a daily close, and this assignment used
            // to run unconditionally.
            if (stale > 0 && !(optionClose[symbol] > 0)) optionClose[symbol] = stale
            const underlyingPrice = snap.underlying_asset?.price
            if (underlyingPrice > 0) polygonStockPrices[parsed.ticker] = underlyingPrice
          }
        } catch (e) { /* skip */ }
      }
    }

    // Fetch stock prices for all tickers not already obtained from Polygon
    const allTickers = [...new Set(entries.map(e => e.ticker))]
    const missingTickers = allTickers.filter(t => !polygonStockPrices[t])
    if (missingTickers.length > 0) {
      try {
        // Use priceService (Yahoo spark) — the old v7/finance/quote endpoint now 401s,
        // which is why Current Stock stopped updating here.
        const fetched = await priceService.fetchPrices(missingTickers)
        missingTickers.forEach(t => { if (fetched[t] > 0) polygonStockPrices[t] = fetched[t] })
        console.log(`Short-calls: fetched ${missingTickers.filter(t => polygonStockPrices[t] > 0).length}/${missingTickers.length} stock prices`)
      } catch (e) {
        console.warn('Short-calls price fetch failed:', e.message)
        // Last resort: in-memory cache
        const cached = priceService.getCurrentPrices()
        missingTickers.forEach(t => { if (cached[t] > 0) polygonStockPrices[t] = cached[t] })
      }
    }

    // A long call covers a short one when it's the same underlying, struck
    // higher, and expires no earlier. Nearest strike wins, and contracts are
    // consumed so one long can't be claimed by two shorts.
    const findCover = (entry, shortContracts) => {
      const parsed = parseOptionDescription(entry.symbol)
      if (!parsed) return null
      const candidates = availableLongs
        .filter(l => l.remaining > 0 && l.ticker === entry.ticker &&
                     l.strike > parsed.strike && l.expiry >= entry.expiry)
        .sort((a, b) => (a.strike - b.strike) || a.expiry.localeCompare(b.expiry))
      const cover = candidates[0]
      if (!cover) return null

      const covered = Math.min(cover.remaining, shortContracts)
      cover.remaining -= covered
      const width = Math.round((cover.strike - parsed.strike) * 100) / 100
      const longCost = cover.costPerContract * covered
      return {
        symbol: cover.symbol,
        strike: cover.strike,
        expiry: cover.expiry,
        contracts: covered,
        sameExpiry: cover.expiry === entry.expiry,
        width,
        longCost: Math.round(longCost * 100) / 100,
        // Fully covered only when every short contract has a long behind it.
        fullyCovered: covered >= shortContracts,
      }
    }

    const today = new Date().toISOString().slice(0, 10)
    const result = entries.map(entry => {
      const currentStock = polygonStockPrices[entry.ticker] > 0 ? polygonStockPrices[entry.ticker] : null
      // Prefer a live quote / today's trade; else a Black–Scholes model mark that
      // moves with the underlying; else the stale daily close.
      let currentOptionPrice = optionPrices[entry.symbol] || null
      let priceSource = currentOptionPrice != null ? 'quote' : null
      if (currentOptionPrice == null) {
        const model = modelOptionMark(entry, parseOptionDescription(entry.symbol), currentStock)
        if (model > 0) { currentOptionPrice = model; priceSource = 'model' }
        else if (optionClose[entry.symbol] > 0) { currentOptionPrice = optionClose[entry.symbol]; priceSource = 'close' }
      }
      // Open only if this ENTRY still holds contracts, not merely because the
      // symbol does.
      const entryOpenContracts = openContractsByEntry[entry.id]
      const isOpen = entryOpenContracts != null ? entryOpenContracts > 0 : openShortSymbols.has(entry.symbol)
      const expiryMs = new Date(entry.expiry + 'T00:00:00Z').getTime()
      const todayMs = new Date(today + 'T00:00:00Z').getTime()
      const daysToExpiry = Math.round((expiryMs - todayMs) / (1000 * 60 * 60 * 24))
      const isExpired = daysToExpiry < 0
      // entry.premium is the TOTAL dollars received for the stored contracts. If the
      // entry undercounts (split-fill collapse) and it's the only open entry for the
      // symbol, scale to the actual open contract count from trades (net_short).
      const entryContracts = entry.contracts || 1
      // How many of this entry's contracts are actually still open. The
      // allocation above knows, so prefer it; the old rescale only worked when
      // a symbol had exactly one entry and guessed otherwise.
      const effContracts = isOpen && entryOpenContracts > 0 ? entryOpenContracts : entryContracts
      const shares = effContracts * 100
      const premiumPerShare = entryContracts > 0 ? entry.premium / (entryContracts * 100) : entry.premium
      const callGainPerShare = (currentOptionPrice != null) ? (premiumPerShare - currentOptionPrice) : null

      // Only an open short can still be covered by anything.
      const cover = isOpen ? findCover(entry, effContracts) : null
      let spread = null
      if (cover) {
        const premiumTotal = premiumPerShare * shares
        const netCredit = Math.round((premiumTotal - cover.longCost) * 100) / 100
        // A call credit spread's worst case is the strike width, less what was
        // taken in. Only meaningful when every short contract is covered — a
        // partly covered position still has an uncapped tail.
        const maxLoss = cover.fullyCovered
          ? Math.round((cover.width * 100 * cover.contracts - netCredit) * 100) / 100
          : null

        // The long leg's own P&L. Priced from the same marks as the short leg,
        // so the two are comparable; null when it has no mark at all, because
        // showing a spread P&L that silently omits one side is worse than
        // showing nothing.
        const longMark = optionPrices[cover.symbol] ?? optionClose[cover.symbol] ?? null
        const longPnl = longMark != null
          ? Math.round((longMark * 100 - cover.costPerContract) * cover.contracts * 100) / 100
          : null
        const shortPnl = callGainPerShare != null
          ? Math.round(callGainPerShare * shares * 100) / 100
          : null
        // What the position is actually worth. The short leg alone overstates a
        // rally: the long leg is gaining exactly while the short one loses.
        const netPnl = (longPnl != null && shortPnl != null)
          ? Math.round((shortPnl + longPnl) * 100) / 100
          : null

        spread = {
          ...cover,
          netCredit,
          maxLoss,
          maxProfit: netCredit,
          longMark,
          longMarkSource: optionPrices[cover.symbol] != null ? 'quote'
            : optionClose[cover.symbol] != null ? 'close' : null,
          longPnl,
          shortPnl,
          netPnl,
        }
      }

      return {
        ...entry,
        spread,
        contracts: effContracts,
        premium: Math.round(premiumPerShare * 100) / 100,
        premiumTotal: Math.round(premiumPerShare * shares * 100) / 100,
        currentStock,
        currentOptionPrice,
        priceSource,
        isOpen,
        isExpired,
        daysToExpiry,
        stockMove: (currentStock != null && entry.underlying_close != null) ? Math.round((currentStock - entry.underlying_close) * 100) / 100 : null,
        thetaGain: callGainPerShare != null ? Math.round(callGainPerShare * 100) / 100 : null,
        callGainTotal: callGainPerShare != null ? Math.round(callGainPerShare * shares * 100) / 100 : null
      }
    })

    // ── One row per CONTRACT ─────────────────────────────────────────────
    //
    // Rows were one per ENTRY, so selling the same contract on two dates listed
    // it twice — but that's one position of two contracts, not two positions.
    // Merged after pricing rather than before, so every per-entry mark and P&L
    // is computed exactly as it was and only the presentation changes.
    //
    // Dollar figures add; per-share figures are weighted by contracts, because
    // an average premium ignoring size would misreport a 1-and-5 split as if it
    // were 3 and 3.
    const merged = []
    const bySym = new Map()
    for (const r of result) {
      // Only open rows merge. Closed ones are history and each closed on its own
      // terms, so collapsing them would destroy the record.
      const key = r.isOpen ? `${r.broker || 'robinhood'}::${r.symbol}` : `closed::${r.id}`
      const prev = bySym.get(key)
      if (!prev) {
        bySym.set(key, { ...r, saleCount: 1, saleDates: [r.sale_date].filter(Boolean) })
        merged.push(key)
        continue
      }
      const a = prev.contracts || 0, b = r.contracts || 0
      const tot = a + b
      const wavg = (x, y) => (tot > 0 ? ((x || 0) * a + (y || 0) * b) / tot : (x ?? y))
      prev.premium = round2(wavg(prev.premium, r.premium))
      prev.underlying_close = (prev.underlying_close != null && r.underlying_close != null)
        ? round2(wavg(prev.underlying_close, r.underlying_close))
        : (prev.underlying_close ?? r.underlying_close)
      prev.thetaGain = (prev.thetaGain != null && r.thetaGain != null)
        ? round2(wavg(prev.thetaGain, r.thetaGain)) : (prev.thetaGain ?? r.thetaGain)
      prev.stockMove = prev.stockMove ?? r.stockMove
      prev.contracts = tot
      prev.premiumTotal = round2((prev.premiumTotal || 0) + (r.premiumTotal || 0))
      prev.callGainTotal = (prev.callGainTotal != null || r.callGainTotal != null)
        ? round2((prev.callGainTotal || 0) + (r.callGainTotal || 0)) : null
      prev.saleCount += 1
      if (r.sale_date) prev.saleDates.push(r.sale_date)
      // Keep the earliest sale as the row's date — it's when the position began.
      if (r.sale_date && (!prev.sale_date || r.sale_date < prev.sale_date)) prev.sale_date = r.sale_date
    }
    const mergedRows = merged.map(k => {
      const r = bySym.get(k)
      r.saleDates = [...new Set(r.saleDates)].sort()
      return r
    })

    res.json({ success: true, entries: mergedRows, polygonEnabled: !!polygonKey })
  } catch (e) {
    console.error('Error in /api/short-calls:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

/**
 * GET /api/short-calls/:id/trades — the individual sales behind one row.
 *
 * short_call_entries is keyed (user, symbol, sale_date) and the upsert
 * OVERWRITES premium and contracts, so two sales of the same contract on the
 * same day collapse into one row with only the later one's numbers. The tracker
 * papers over the count by rescaling to net_short, but the individual fills —
 * different times, different prices — exist nowhere in that table.
 *
 * The trades themselves are the real record, so this reads from there. Closing
 * trades are included too: a position built over several sales is usually
 * unwound the same way, and seeing only one side of that is misleading.
 */
app.get('/api/short-calls/:id/trades', requireAuth, (req, res) => {
  try {
    const userId = req.user.userId
    const id = parseInt(req.params.id)
    const entry = databaseService.getShortCallEntries(userId).find(e => e.id === id)
    if (!entry) return res.status(404).json({ success: false, error: 'Entry not found' })

    const rows = databaseService.getTradesForOptionSymbol(userId, entry.symbol, entry.broker || null)
    const fills = rows.map(t => {
      const contracts = Math.abs(t.contracts || 1)
      const amount = Math.abs(t.amount || 0)
      const code = String(t.trans_code || '').toUpperCase()
      const opening = code === 'STO'
      return {
        date: String(t.trans_date).slice(0, 10),
        transCode: code,
        opening,
        contracts,
        // Per contract and per share, because the tracker shows per share and
        // a broker statement shows per contract.
        totalAmount: Math.round(amount * 100) / 100,
        perContract: Math.round((amount / contracts) * 100) / 100,
        perShare: Math.round((amount / contracts / 100) * 100) / 100,
      }
    })

    const sold = fills.filter(f => f.opening)
    const closed = fills.filter(f => !f.opening)
    const soldContracts = sold.reduce((n, f) => n + f.contracts, 0)
    const soldTotal = sold.reduce((n, f) => n + f.totalAmount, 0)

    res.json({
      success: true,
      symbol: entry.symbol,
      fills,
      summary: {
        sales: sold.length,
        soldContracts,
        soldTotal: Math.round(soldTotal * 100) / 100,
        avgPerShare: soldContracts > 0
          ? Math.round((soldTotal / soldContracts / 100) * 100) / 100 : null,
        closes: closed.length,
        // The row's stored figures, so a disagreement with the trades is
        // visible rather than something to be discovered later.
        storedContracts: entry.contracts,
        storedPremium: entry.premium,
      },
    })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// PUT /api/short-calls/:id/underlying-close — manually set underlying close for a short call entry
app.put('/api/short-calls/:id/underlying-close', requireAuth, (req, res) => {
  try {
    const { id } = req.params
    const { underlyingClose } = req.body
    databaseService.updateShortCallUnderlyingClose(parseInt(id), parseFloat(underlyingClose))
    res.json({ success: true })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// POST /api/short-calls/rebuild — retroactively populate short_call_entries from existing trades
app.post('/api/short-calls/rebuild', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const stoCallTrades = databaseService.getStoCallTrades(userId)
    let populated = 0; let skipped = 0
    for (const trade of stoCallTrades) {
      const parsed = parseOptionDescription(trade.symbol)
      if (!parsed) { skipped++; continue }
      const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
      let underlyingClose = null
      try {
        underlyingClose = await priceService.getPriceForDate(parsed.ticker, trade.trans_date)
      } catch (e) { /* leave null */ }
      databaseService.upsertShortCallEntry(userId, {
        symbol: trade.symbol,
        ticker: parsed.ticker,
        strike: parsed.strike,
        expiry,
        contracts: trade.contracts || 1,
        premium: Math.abs(trade.price),
        saleDate: trade.trans_date,
        underlyingClose,
        broker: trade.broker || 'robinhood'
      })
      populated++
    }
    res.json({ success: true, populated, skipped })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// GET /api/short-calls/:id/history — time series of the underlying stock price
// and the MODELED short-call price since the sale date, for charting. There are
// no historical option quotes on the data plan, so the call line is a
// Black–Scholes reconstruction. Implied vol is anchored at BOTH ends — to the
// premium sold for on the sale date, and to the contract's live quote today —
// and walked between them, so the reconstruction lands on what the position is
// actually worth now instead of drifting off a vol that describes only the day
// it was sold. Falls back to the single sale-date anchor when no quote is
// available. It's an estimate, labeled as such in the UI.
app.get('/api/short-calls/:id/history', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const id = parseInt(req.params.id)
    const entry = databaseService.getShortCallEntries(userId).find(e => e.id === id)
    if (!entry) return res.status(404).json({ success: false, error: 'Entry not found' })

    const parsed = parseOptionDescription(entry.symbol)
    if (!parsed) return res.status(400).json({ success: false, error: 'Could not parse option contract' })

    const K = parsed.strike
    const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
    const saleDate = String(entry.sale_date).slice(0, 10)
    const today = new Date().toISOString().slice(0, 10)
    const endDate = expiry < today ? expiry : today

    // Smallest Yahoo range that reaches back to the sale date.
    const daysSinceSale = Math.max(1, Math.round((Date.now() - new Date(saleDate + 'T00:00:00Z').getTime()) / 86400000))
    const range = daysSinceSale < 25 ? '1mo' : daysSinceSale < 80 ? '3mo' : daysSinceSale < 175 ? '6mo'
      : daysSinceSale < 360 ? '1y' : daysSinceSale < 720 ? '2y' : '5y'

    let hist
    try {
      hist = await priceService.fetchHistoricalPrices(parsed.ticker, range, '1d')
    } catch (e) {
      return res.status(502).json({ success: false, error: 'Could not fetch stock history: ' + e.message })
    }

    // Anchor implied vol to what the call was sold for on the sale date.
    const r = 0.045
    const contracts = entry.contracts || 1
    const premiumPerShare = entry.premium / (contracts * 100)
    const Sat = Number(entry.underlying_close)
    const yrs = (a, b) => (new Date(b + 'T00:00:00Z').getTime() - new Date(a + 'T00:00:00Z').getTime()) / (365.25 * 24 * 3600 * 1000)
    const Tsale = yrs(saleDate, expiry)
    let sigma = 0
    if (premiumPerShare > 0 && Sat > 0 && Tsale > 0) sigma = impliedVolCall(premiumPerShare, Sat, K, Tsale, r)
    const optionModeled = sigma > 0

    // Second anchor: the vol implied by what the contract is worth NOW.
    //
    // One vol held from the sale date describes the world on the sale date. The
    // panel already learned this — "MRVL was sold near $150 and now trades near
    // $236, so a vol anchored to that sale is describing a different world" —
    // and moved to a real quote. This endpoint kept repricing off the frozen
    // sale-date vol, so a call sold far out of the money on a stock that then
    // rallied is marked far above what anyone would pay: MRVL's 380 read a
    // $2,200 loss where the panel, on a market mark, read -$230.
    //
    // Solving a second vol from today's quote and walking between the two
    // leaves both ends exact and the middle a smooth transition, rather than a
    // curve that is only honest on its first day.
    let sigmaNow = 0, markNow = 0, markNowBasis = null
    const lastDate = (() => {
      for (let i = hist.length - 1; i >= 0; i--) {
        const d = (hist[i].date || '').slice(0, 10)
        if (d && d >= saleDate && d <= endDate && hist[i].close > 0) return d
      }
      return null
    })()
    if (optionModeled && lastDate) {
      try {
        const polygonKey = process.env.POLYGON_API_KEY || ''
        const polyTicker = toPolygonTicker(entry.symbol)
        if (polygonKey && polyTicker) {
          // The same ladder the panel walks: live quote, then a fresh print,
          // then the last market print. A single quote lookup is not enough —
          // a call sold far out of the money often has no two-sided quote at
          // all, which is exactly when the frozen-vol model is worst, so the
          // chart would fall back to the model precisely where it is wrong.
          markNow = await fetchOptionQuoteMid(polyTicker, polygonKey)
          if (markNow > 0) markNowBasis = 'quote'
          if (!(markNow > 0)) {
            const url = `https://api.polygon.io/v3/snapshot/options/${parsed.ticker}/${polyTicker}`
            const snap = (await axios.get(url, { params: { apiKey: polygonKey }, timeout: 6000 })).data?.results
            if (snap) {
              const fresh = freshOptionMark(snap)
              const stale = staleOptionMark(snap)
              if (fresh > 0) { markNow = fresh; markNowBasis = 'fresh' }
              else if (stale > 0) { markNow = stale; markNowBasis = 'close' }
            }
          }
          const Snow = hist.find(h => (h.date || '').slice(0, 10) === lastDate)?.close
          const Tnow = yrs(lastDate, expiry)
          if (markNow > 0 && Snow > 0 && Tnow > 0) {
            const s = impliedVolCall(markNow, Snow, K, Tnow, r)
            if (s > 0) sigmaNow = s
          }
        }
      } catch { /* no quote — one anchor is still better than none */ }
    }

    // Fraction of the way from the sale date to the last plotted day.
    const spanDays = lastDate ? Math.max(1, (new Date(lastDate) - new Date(saleDate)) / 86400000) : 1

    const series = []
    for (const h of hist) {
      const d = (h.date || '').slice(0, 10)
      if (!d || d < saleDate || d > endDate) continue
      const close = h.close
      if (!(close > 0)) continue
      let callPrice = null, callNoDecay = null, stockPart = null, volPart = null, decayPart = null
      if (optionModeled) {
        const T = yrs(d, expiry)
        const w = sigmaNow > 0
          ? Math.min(1, Math.max(0, (new Date(d) - new Date(saleDate)) / 86400000 / spanDays))
          : 0
        const sig = sigma + (sigmaNow - sigma) * w
        const raw = T > 0 ? bsCall(close, K, T, r, sig) : Math.max(0, close - K)
        callPrice = Math.round(raw * 100) / 100
        // Counterfactual: the same contract at the same stock price, but with
        // time frozen at the sale date. The gap to callPrice is what decay has
        // absorbed — the point of the strategy, and invisible on a single line.
        // CRWV reads -$417 today against -$294 on 7/30 with the stock ~$10
        // higher: nearly the same loss while the underlying ran, which is decay
        // doing the work and nothing on the chart said so.
        //
        // That counterfactual used to hold the vol at today's blended value,
        // so a drop in implied vol since the sale landed in the "without decay"
        // part and read as if the stock had moved. CRWV: stock flat since the
        // July sale, +$700 kept, "decay captured $143" — the other ~$557 was
        // the vol coming in, labelled as nothing at all.
        //
        // Now the change in the call is split three ways — stock, vol, time —
        // averaged over every order of applying them (the split depends on the
        // order, so no single order is fair). The parts sum exactly to the
        // modeled change since the sale.
        if (T > 0 && Tsale > 0 && Sat > 0) {
          const f = (useS, useV, useT) =>
            bsCall(useS ? close : Sat, K, useT ? T : Tsale, r, useV ? sig : sigma)
          const orders = [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]
          const part = [0, 0, 0]
          for (const order of orders) {
            const on = [false, false, false]
            let prev = f(...on)
            for (const i of order) {
              on[i] = true
              const next = f(...on)
              part[i] += (next - prev) / orders.length
              prev = next
            }
          }
          // Per share, as a change in the CALL price: negative is good for a short.
          stockPart = Math.round(part[0] * 100) / 100
          volPart = Math.round(part[1] * 100) / 100
          decayPart = Math.round(part[2] * 100) / 100
          callNoDecay = Math.round((raw - part[2]) * 100) / 100
        } else {
          callNoDecay = Math.round(rawNoDecay * 100) / 100
        }
      }
      series.push({ date: d, stock: Math.round(close * 100) / 100, callPrice, callNoDecay, stockPart, volPart, decayPart })
    }

    res.json({
      success: true,
      ticker: parsed.ticker,
      strike: K,
      expiry,
      saleDate,
      premiumPerShare: Math.round(premiumPerShare * 100) / 100,
      underlyingAtSale: Sat > 0 ? Sat : null,
      sigma: optionModeled ? Math.round(sigma * 1000) / 1000 : null,
      optionModeled,
      // The second anchor, reported so a chart that still looks wrong can be
      // told apart from one that simply found no mark to anchor to.
      sigmaNow: sigmaNow > 0 ? Math.round(sigmaNow * 1000) / 1000 : null,
      markNow: markNow > 0 ? Math.round(markNow * 100) / 100 : null,
      markNowBasis,
      twoAnchor: sigmaNow > 0,
      series
    })
  } catch (e) {
    console.error('Error in /api/short-calls/:id/history:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

/**
 * GET /api/short-calls/:id/decision — what the choices are for one short call.
 *
 * Leave it, close it, roll it out, or roll it and buy a cheaper, shorter long
 * call to cover a fast rally. This returns the inputs — the current short's
 * mark, roll targets and hedge candidates, each with a price and an implied
 * vol — and the panel runs the scenarios, so switching candidates is instant.
 *
 * Prices, best first: a live IBKR two-sided market (bid for a sale, ask for a
 * purchase — what a fill would actually be), else a Black–Scholes price from
 * Polygon's implied vol for that contract. The recorder only quotes contracts
 * already held, so every candidate shown is registered with it for the next
 * 20 minutes; reopening a few minutes later picks up real bid/ask.
 */
app.get('/api/short-calls/:id/decision', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const entry = databaseService.getShortCallEntries(userId).find(e => e.id === parseInt(req.params.id))
    if (!entry) return res.status(404).json({ success: false, error: 'Entry not found' })
    const parsed = parseOptionDescription(entry.symbol)
    if (!parsed || parsed.type !== 'call') return res.status(400).json({ success: false, error: 'Not a call contract' })
    const polygonKey = process.env.POLYGON_API_KEY || ''
    if (!polygonKey) return res.status(503).json({ success: false, error: 'No Polygon key — option chain unavailable' })

    const ticker = parsed.ticker
    const K = parsed.strike
    const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
    const today = new Date().toISOString().slice(0, 10)
    const r = RISK_FREE_RATE
    const yrs = (exp) => Math.max(0, (new Date(exp + 'T21:00:00Z') - Date.now()) / (365.25 * 86400000))
    // Contracts currently short on this symbol, not the entry's original size.
    const open = databaseService.getOpenOptionPositions(userId).find(p => p.symbol === entry.symbol)
    const contracts = open?.net_short > 0 ? open.net_short : (entry.contracts || 1)
    const premiumPerShare = entry.premium / ((entry.contracts || 1) * 100)

    let stock = 0
    try { stock = (await priceService.fetchPrices([ticker]))[ticker] || 0 } catch { /* chain below has it too */ }

    // The chain: every call from two weeks out to ~8 months past the current
    // expiry, strikes from just below spot to about double it.
    const horizonEnd = new Date(new Date(expiry).getTime() + 240 * 86400000).toISOString().slice(0, 10)
    const chain = []
    let url = `https://api.polygon.io/v3/snapshot/options/${ticker}`
    let params = {
      apiKey: polygonKey, contract_type: 'call', limit: 250,
      'expiration_date.gte': new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10),
      'expiration_date.lte': horizonEnd,
    }
    if (stock > 0) {
      params['strike_price.gte'] = Math.floor(stock * 0.9)
      params['strike_price.lte'] = Math.ceil(Math.max(stock * 2.2, K * 1.5))
    }
    for (let page = 0; url && page < 6; page++) {
      const resp = await axios.get(url, { params, timeout: 10000 })
      for (const c of resp.data?.results || []) {
        const d = c.details || {}
        if (!(d.strike_price > 0) || !d.expiration_date) continue
        chain.push({
          strike: d.strike_price, expiry: d.expiration_date,
          iv: c.implied_volatility > 0 ? c.implied_volatility : null,
          close: c.day?.close > 0 ? c.day.close : null,
        })
        if (!(stock > 0) && c.underlying_asset?.price > 0) stock = c.underlying_asset.price
      }
      url = resp.data?.next_url || null
      params = { apiKey: polygonKey }
    }
    if (!(stock > 0)) return res.status(502).json({ success: false, error: 'No stock price' })

    // A price for a contract as a fill would see it: a sale takes the bid, a
    // purchase pays the ask. IBKR first, then the contract's own implied vol.
    const ivFallback = (() => {
      const near = chain.filter(c => c.iv).sort((a, b) => Math.abs(a.strike - stock) - Math.abs(b.strike - stock))
      return near[0]?.iv || 0.6
    })()
    const priceOf = (strike, exp, iv, close) => {
      const live = optionMark(userId, ticker, exp, strike, 'call') || optionMark(orderFlowOwner(), ticker, exp, strike, 'call')
      const T = yrs(exp)
      if (live?.mid > 0) {
        const sig = T > 0 ? impliedVolCall(live.mid, stock, strike, T, r) : 0
        return { mid: live.mid, bid: live.bid, ask: live.ask, iv: sig > 0 ? sig : (iv || ivFallback), source: 'ibkr' }
      }
      const sig = iv || (close > 0 && T > 0 ? impliedVolCall(close, stock, strike, T, r) : 0) || ivFallback
      const mid = T > 0 ? bsCall(stock, strike, T, r, sig) : Math.max(0, stock - strike)
      return { mid, bid: mid, ask: mid, iv: sig, source: iv ? 'polygon-iv' : close > 0 ? 'close' : 'flat-iv' }
    }
    const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d
    const pack = (strike, exp, p) => ({
      strike, expiry: exp, mid: round(p.mid), bid: round(p.bid), ask: round(p.ask),
      iv: round(p.iv, 4), source: p.source, dte: Math.round(yrs(exp) * 365.25),
    })

    const curChain = chain.find(c => c.strike === K && c.expiry === expiry)
    const current = pack(K, expiry, priceOf(K, expiry, curChain?.iv, curChain?.close))

    // Roll targets: later expiry, same strike or higher, for a net credit — the
    // new sale's bid less the current one's ask.
    const rolls = chain
      .filter(c => c.expiry > expiry && c.strike >= K)
      .map(c => {
        const p = pack(c.strike, c.expiry, priceOf(c.strike, c.expiry, c.iv, c.close))
        return { ...p, netCredit: round(p.bid - current.ask) }
      })
      .filter(c => c.netCredit > 0)
      .sort((a, b) => a.expiry.localeCompare(b.expiry) || a.strike - b.strike)

    // Hedges: out-of-the-money long calls up to $600 a contract, any expiry in
    // range — the panel keeps the ones shorter than the chosen roll.
    const longs = chain
      .filter(c => c.strike > stock * 1.03)
      .map(c => pack(c.strike, c.expiry, priceOf(c.strike, c.expiry, c.iv, c.close)))
      .filter(c => c.ask > 0.05 && c.ask * 100 <= 600)
      .sort((a, b) => a.expiry.localeCompare(b.expiry) || a.strike - b.strike)

    // Ask the IBKR recorder to quote what's on screen. Capped so candidates
    // can't crowd the open legs out of the market-data lines.
    const until = Date.now() + 20 * 60 * 1000
    const byCredit = [...rolls].sort((a, b) => b.netCredit - a.netCredit).slice(0, 8)
    const cheapest = [...longs].sort((a, b) => a.ask - b.ask).slice(0, 8)
    for (const c of [current, ...byCredit, ...cheapest]) {
      requestedOptionMarks.set(optionKey(ticker, c.expiry, c.strike, 'C'),
        { ticker, expiry: c.expiry, strike: c.strike, right: 'C', until })
    }

    // Seasonality: daily closes for the stock and the market, so the panel can
    // show how the same calendar window went in earlier years for whatever
    // horizon is picked. Compact [date, close] pairs; failures just omit it.
    const closesOf = async (sym) => {
      try {
        const h = await priceService.fetchHistoricalPrices(sym, '10y', '1d')
        return h.filter(p => p.close > 0).map(p => [p.date.slice(0, 10), round(p.close)])
      } catch { return [] }
    }
    const [stockHistory, marketHistory] = await Promise.all([closesOf(ticker), closesOf('QQQ')])

    res.json({
      success: true, ticker, stock: round(stock), today,
      contracts, premiumPerShare: round(premiumPerShare), riskFree: r,
      current, rolls, longs,
      seasonality: { stock: stockHistory, market: marketHistory, marketSymbol: 'QQQ' },
      ibkrQuoted: [current, ...rolls, ...longs].filter(c => c.source === 'ibkr').length,
    })
  } catch (e) {
    console.error('Error in /api/short-calls/:id/decision:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

// Get daily EOD price snapshot for a specific date (default: most recent trading day)
app.get('/api/daily-snapshot', requireAuth, async (req, res) => {
  try {
    const { date, force } = req.query
    // Resolve date: use provided date, or infer last trading day (Mon-Fri; on Mon use Friday)
    let targetDate = date
    if (!targetDate) {
      const et = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }))
      const day = et.getDay()
      const offset = day === 0 ? 2 : day === 1 ? 3 : 1  // Sun→Fri, Mon→Fri, else yesterday
      et.setDate(et.getDate() - offset)
      targetDate = et.toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
    }

    // If force=true, re-run snapshot for today (manual trigger)
    if (force === 'true') {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
      if (targetDate === today) {
        await takeEODSnapshot(req.user.userId, true)
      }
    }

    const snapshot = databaseService.getDailyPriceSnapshot(req.user.userId, targetDate)
    const dates = databaseService.getDailySnapshotDates(req.user.userId, 10)
    res.json({ success: true, date: targetDate, snapshot, availableDates: dates })
  } catch (e) {
    console.error('Error in /api/daily-snapshot:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

// Debug endpoint to check option trades in database
app.get('/api/debug/option-trades', requireAuth, (req, res) => {
  try {
    const all = databaseService.getOptionTrades(req.user.userId)
    const byWeek = {}
    all.forEach(t => {
      const week = t.trans_date.slice(0, 7)
      byWeek[week] = (byWeek[week] || 0) + 1
    })
    res.json({ total: all.length, byMonth: byWeek, sample: all.slice(-5) })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Debug endpoint to see what snapshot dates exist
app.get('/api/debug/snapshot-dates', requireAuth, (req, res) => {
  try {
    const dates = databaseService.getSnapshotDates(req.user.userId)
    res.json({
      success: true,
      dates: dates,
      count: dates.length,
      latest: dates[dates.length - 1]
    })
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    })
  }
})

// Debug endpoint to check daily P&L data
app.get('/api/debug/daily-pnl', requireAuth, (req, res) => {
  try {
    const dailyPnL = databaseService.getDailyPnLHistory(req.user.userId)
    res.json({
      success: true,
      data: dailyPnL,
      count: dailyPnL.length,
      sample: dailyPnL.slice(0, 5)
    })
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    })
  }
})

// Debug endpoint to list all users (for debugging login issues)
app.get('/api/debug/users', (req, res) => {
  try {
    const users = authService.getAllUsers()
    res.json({
      success: true,
      users: users.map(u => ({
        id: u.id,
        username: u.username,
        email: u.email,
        created_at: u.created_at,
        last_login: u.last_login
      })),
      count: users.length
    })
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    })
  }
})

// Admin password reset — gated by a secret ADMIN_RESET_KEY that only the app
// owner sets in the environment (Railway). Disabled entirely if the env var is
// unset, so it can't be used for account takeover. Intended for recovering a
// forgotten password (e.g. the original jkosarin account).
app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const { username, newPassword, resetKey } = req.body

    const adminKey = process.env.ADMIN_RESET_KEY
    if (!adminKey) {
      return res.status(403).json({ success: false, error: 'Password reset is disabled (no ADMIN_RESET_KEY configured).' })
    }
    if (!resetKey || resetKey !== adminKey) {
      return res.status(403).json({ success: false, error: 'Invalid reset key.' })
    }

    if (!username || !newPassword) {
      return res.status(400).json({
        success: false,
        error: 'Username and new password required'
      })
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters' })
    }

    const bcrypt = await import('bcryptjs')
    const passwordHash = await bcrypt.hash(newPassword, 10)

    const db = await import('./services/database.js').then(m => m.getDatabase())
    const result = db.prepare('UPDATE users SET password_hash = ? WHERE username = ?').run(passwordHash, username)

    if (result.changes === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found'
      })
    }

    res.json({
      success: true,
      message: 'Password reset successfully'
    })
  } catch (error) {
    console.error('Error resetting password:', error)
    res.status(500).json({
      success: false,
      error: error.message
    })
  }
})

// Debug endpoint to check pnl_snapshots table directly
app.get('/api/debug/snapshots-raw', requireAuth, (req, res) => {
  try {
    const debugInfo = databaseService.getSnapshotsDebugInfo(req.user.userId)
    res.json(debugInfo)
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    })
  }
})

// Get list of tracked symbols
app.get('/api/tracked-symbols', (req, res) => {
  try {
    res.json({
      success: true,
      data: {
        symbols: Array.from(trackedSymbols).sort(),
        count: trackedSymbols.size
      }
    })
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})

// Stock positions with avg cost and live prices — used by YTD Positions panel
app.get('/api/stock-positions-with-prices', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    // getStockPositionsWithCost lives in database.js where db is in scope
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const stockData = databaseService.getStockPositionsWithCost(
      userId, null, brokerFilter, req.query.basis === 'corrected' ? 'fifo' : 'average')
    const symbols = Object.keys(stockData)
    console.log(`/api/stock-positions-with-prices: getStockPositionsWithCost returned ${symbols.length} symbols: ${symbols.join(', ')}`)

    if (symbols.length === 0) {
      // Fallback: try raw getAllPositions to diagnose
      const rawPos = databaseService.getAllPositions(userId)
      const rawSymbols = Object.keys(rawPos)
      console.log(`  getAllPositions fallback: ${rawSymbols.length} symbols: ${rawSymbols.join(', ')}`)
      return res.json({ success: true, holdings: [], debug: { stockDataEmpty: true, rawPositions: rawPos } })
    }

    // Use priceService.fetchPrices — handles Polygon grouped (if key set) or Yahoo Finance
    const prices = await priceService.fetchPrices(symbols)
    // A fresh IBKR mark outranks the price service, which stops at the 16:00
    // close. This endpoint is the FIRST source the positions panel consults --
    // ahead of the YTD row's own price -- so wiring the marks in there alone
    // left them permanently outvoted.
    let overnight = 0
    for (const sym of symbols) {
      const m = overnightMark(userId, sym) || overnightMark(orderFlowOwner(), sym)
      if (m) { prices[sym] = m.last; overnight++ }
    }
    console.log(`  prices: ${Object.values(prices).filter(p => p > 0).length}/${symbols.length} non-zero${overnight ? `, ${overnight} from overnight marks` : ''}`)

    const holdings = symbols.map(sym => {
      const d = stockData[sym]
      const currentPrice = prices[sym] || null
      const unrealizedPnL = (d.position > 0 && d.avgCost > 0 && currentPrice)
        ? Math.round(d.position * (currentPrice - d.avgCost) * 100) / 100
        : null
      return { symbol: sym, position: d.position, avgCost: d.avgCost, currentPrice, unrealizedPnL }
    })
    console.log(`  prices fetched: ${Object.keys(prices).length}/${symbols.length}`)
    res.json({ success: true, holdings })
  } catch (error) {
    console.error('Error in /api/stock-positions-with-prices:', error.message)
    res.status(500).json({ success: false, error: error.message })
  }
})

/**
 * Next ex-dividend date per ticker.
 *
 * The one early-assignment trigger nothing else here can see. A short call is
 * exercised the day BEFORE the ex-dividend date whenever the dividend is worth
 * more than the call's remaining time value — the holder takes the shares to
 * collect it. That makes a specific, knowable date dangerous, rather than the
 * gradual decay the rest of the assignment watch tracks.
 *
 * Reference data, not quotes, so this is a different entitlement from the
 * /v3/quotes 403 the option marks hit. If it is refused, that is reported
 * rather than returned as an empty result — "no dividend due" and "the API
 * would not answer" must not look the same on screen.
 */
const divCache = new Map()
const DIV_TTL_MS = 6 * 60 * 60 * 1000

app.get('/api/upcoming-dividends', requireAuth, async (req, res) => {
  const polygonKey = process.env.POLYGON_API_KEY || ''
  const tickers = String(req.query.tickers || '')
    .split(',').map(t => t.trim().toUpperCase()).filter(Boolean).slice(0, 25)
  if (!polygonKey) return res.json({ success: true, dividends: {}, unavailable: 'no Polygon key configured' })
  if (!tickers.length) return res.json({ success: true, dividends: {} })

  const today = new Date().toISOString().slice(0, 10)
  const out = {}
  let refused = null
  await Promise.all(tickers.map(async (t) => {
    const hit = divCache.get(t)
    if (hit && Date.now() - hit.at < DIV_TTL_MS) { if (hit.data) out[t] = hit.data; return }
    try {
      const r = await axios.get('https://api.polygon.io/v3/reference/dividends', {
        params: {
          apiKey: polygonKey, ticker: t, 'ex_dividend_date.gte': today,
          limit: 1, order: 'asc', sort: 'ex_dividend_date',
        },
        timeout: 8000,
      })
      const d = r.data?.results?.[0]
      const rec = d ? {
        exDate: d.ex_dividend_date,
        amount: Number(d.cash_amount) || 0,
        payDate: d.pay_date || null,
        frequency: d.frequency ?? null,
      } : null
      divCache.set(t, { at: Date.now(), data: rec })
      if (rec) out[t] = rec
    } catch (e) {
      const code = e.response?.status
      if (code === 403 || code === 401) {
        refused = `Polygon refused dividend reference data (HTTP ${code})`
      } else if (!refused) {
        refused = `dividend lookup failed: ${e.message}`
      }
    }
  }))
  res.json({ success: true, dividends: out, ...(refused ? { unavailable: refused } : {}) })
})

/**
 * GET /api/news — headlines on the names you hold, plus macro.
 *
 * Two Polygon reads, both cached: the latest general feed (one call, three
 * minutes), and each held ticker's own recent stories (one call per ticker,
 * fifteen minutes). The general feed is what catches macro -- Fed, CPI, jobs,
 * yields, tariffs -- and anything tagged SPY/QQQ; it is matched by keyword on
 * the headline, so a story qualifies by what it says, not by where it ran.
 *
 * Polygon attaches a per-ticker sentiment to many stories; it is passed through
 * for the held tickers only.
 */
const newsCache = new Map()
const MACRO_RE = /\b(fed|federal reserve|fomc|powell|cpi|ppi|pce|inflation|jobs report|payrolls|nonfarm|unemployment|jobless|gdp|treasur(y|ies)|yields?|rate (cut|hike)s?|interest rates?|tariffs?|recession|ecb|opec|debt ceiling|shutdown|consumer confidence|retail sales)\b/i
const MACRO_TICKERS = new Set(['SPY', 'QQQ', 'DIA', 'IWM', 'VIX', 'TLT'])

app.get('/api/news', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const polygonKey = process.env.POLYGON_API_KEY || ''
    if (!polygonKey) return res.json({ success: true, items: [], unavailable: 'no Polygon key configured' })

    const stock = databaseService.getStockPositionsWithCost(userId, null, brokerFilter)
    const held = new Set(Object.entries(stock).filter(([t, p]) => p.position > 0).map(([t]) => t))
    for (const pos of databaseService.getOpenOptionPositions(userId, brokerFilter)) {
      const p = parseOptionDescription(pos.symbol)
      if (p) held.add(p.ticker)
    }
    // ?ticker= adds one name you don't hold, so the strip's ticker filter can
    // show news on anything. Put first so the 40-name cap never drops it.
    const extra = String(req.query.ticker || '').toUpperCase()
    if (/^[A-Z.]{1,6}$/.test(extra)) held.add(extra)
    const tickers = [...new Set([...(/^[A-Z.]{1,6}$/.test(extra) ? [extra] : []), ...held])]
      .filter(t => /^[A-Z.]{1,6}$/.test(t)).slice(0, 40)

    const get = async (key, ttlMs, params) => {
      const hit = newsCache.get(key)
      if (hit && Date.now() - hit.at < ttlMs) return hit.rows
      const r = await axios.get('https://api.polygon.io/v2/reference/news', {
        params: { apiKey: polygonKey, order: 'desc', sort: 'published_utc', ...params }, timeout: 8000,
      })
      const rows = r.data?.results || []
      newsCache.set(key, { at: Date.now(), rows })
      return rows
    }

    let unavailable = null
    const raw = []
    try { raw.push(...await get('__general', 3 * 60000, { limit: 100 })) } catch (e) {
      unavailable = `news feed failed: ${e.response?.status || e.message}`
    }
    for (let i = 0; i < tickers.length; i += 6) {
      await Promise.all(tickers.slice(i, i + 6).map(async t => {
        try { raw.push(...await get(t, 15 * 60000, { ticker: t, limit: 8 })) } catch { /* one ticker failing isn't the feed failing */ }
      }))
    }

    const cutoff = Date.now() - 3 * 86400000
    const seen = new Set()
    const items = []
    for (const n of raw) {
      if (!n?.id || seen.has(n.id)) continue
      seen.add(n.id)
      const published = n.published_utc
      if (!published || new Date(published).getTime() < cutoff) continue
      const mine = (n.tickers || []).filter(t => held.has(t))
      const macro = MACRO_RE.test(n.title || '') || (n.tickers || []).some(t => MACRO_TICKERS.has(t))
      if (!mine.length && !macro) continue
      const sentiment = {}
      for (const ins of n.insights || []) if (held.has(ins.ticker)) sentiment[ins.ticker] = ins.sentiment
      items.push({
        id: n.id, title: n.title, url: n.article_url, publisher: n.publisher?.name || '',
        published, tickers: mine, macro, sentiment,
      })
    }
    items.sort((a, b) => b.published.localeCompare(a.published))
    res.json({ success: true, items: items.slice(0, 120), checked: tickers.length, ...(unavailable ? { unavailable } : {}) })
  } catch (e) {
    console.error('Error in /api/news:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

/**
 * GET /api/macro-calendar — scheduled US macro events.
 *
 * Two sources. This week comes from the Forex Factory feed, which carries
 * everything (GDP, PCE, claims, sentiment) with times and forecasts but only
 * ever covers the current week. Beyond that, the three releases that move
 * markets most come from the official schedules, kept here: FOMC decisions
 * (Federal Reserve calendar; 2027 tentative until each prior meeting confirms),
 * CPI and the jobs report (BLS release schedules). Refresh these lists each
 * year from federalreserve.gov/monetarypolicy/fomccalendars.htm and
 * bls.gov/schedule/news_release/{cpi,empsit}.htm.
 */
const MACRO_SCHEDULE = [
  // FOMC decision day (second day of the meeting), 2:00 PM ET.
  ...['2026-01-28', '2026-03-18', '2026-04-29', '2026-06-17', '2026-07-29', '2026-09-16', '2026-10-28', '2026-12-09',
      '2027-01-27', '2027-03-17', '2027-04-28', '2027-06-09', '2027-07-28', '2027-09-15', '2027-10-27', '2027-12-08']
    .map(date => ({ date, time: '14:00', title: 'FOMC rate decision', impact: 'High', key: 'fomc' })),
  // CPI, 8:30 AM ET.
  ...['2026-11-10', '2026-12-10', '2027-01-13', '2027-02-11', '2027-03-10', '2027-04-13', '2027-05-12', '2027-06-10',
      '2027-07-14', '2027-08-11', '2027-09-14', '2027-10-14', '2027-11-10', '2027-12-10']
    .map(date => ({ date, time: '08:30', title: 'CPI (inflation)', impact: 'High', key: 'cpi' })),
  // Employment Situation (jobs report), 8:30 AM ET.
  ...['2026-11-06', '2026-12-04', '2027-01-08', '2027-02-05', '2027-03-05', '2027-04-02', '2027-05-07', '2027-06-04',
      '2027-07-02', '2027-08-06', '2027-09-03', '2027-10-08', '2027-11-05', '2027-12-03']
    .map(date => ({ date, time: '08:30', title: 'Jobs report (nonfarm payrolls)', impact: 'High', key: 'jobs' })),
]
// Which feed titles stand for a scheduled entry, so the same release isn't listed twice.
const MACRO_FEED_KEY = [
  [/FOMC|Federal Funds Rate/i, 'fomc'],
  [/\bCPI\b/i, 'cpi'],
  [/Non-Farm|Nonfarm|Unemployment Rate/i, 'jobs'],
]
let macroFeedCache = null

app.get('/api/macro-calendar', requireAuth, async (req, res) => {
  try {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
    const days = Math.min(120, Math.max(1, parseInt(req.query.days) || 45))
    const end = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10)

    let feed = [], feedNote = null
    try {
      if (!macroFeedCache || Date.now() - macroFeedCache.at > 60 * 60000) {
        const r = await axios.get('https://nfs.faireconomy.media/ff_calendar_thisweek.json', { timeout: 8000 })
        macroFeedCache = { at: Date.now(), rows: Array.isArray(r.data) ? r.data : [] }
      }
      feed = macroFeedCache.rows
        .filter(e => e.country === 'USD' && (e.impact === 'High' || e.impact === 'Medium'))
        .map(e => {
          // The feed's timestamps carry the ET offset, so the date and time
          // read off the string are already Eastern.
          const date = String(e.date).slice(0, 10), time = String(e.date).slice(11, 16)
          const key = (MACRO_FEED_KEY.find(([re]) => re.test(e.title)) || [])[1] || null
          return { date, time, title: e.title, impact: e.impact, forecast: e.forecast || null, previous: e.previous || null, key, source: 'feed' }
        })
    } catch (e) {
      feedNote = `this week's detailed calendar unavailable (${e.message})`
    }

    // A scheduled entry is dropped when the feed already has that release that day.
    const feedKeys = new Set(feed.filter(e => e.key).map(e => `${e.date}|${e.key}`))
    const scheduled = MACRO_SCHEDULE.filter(e => !feedKeys.has(`${e.date}|${e.key}`)).map(e => ({ ...e, source: 'schedule' }))

    // FOMC statement and press conference arrive as two feed rows; one line reads better.
    const merged = []
    for (const e of [...feed, ...scheduled].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time))) {
      if (e.date < today || e.date > end) continue
      const last = merged[merged.length - 1]
      if (e.key === 'fomc' && last?.key === 'fomc' && last.date === e.date) continue
      merged.push(e.key === 'fomc' && e.source === 'feed' ? { ...e, title: 'FOMC rate decision' + (e.forecast ? ` (exp. ${e.forecast})` : '') } : e)
    }
    res.json({ success: true, today, events: merged, ...(feedNote ? { note: feedNote } : {}) })
  } catch (e) {
    console.error('Error in /api/macro-calendar:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

/**
 * GET /api/weekday-stats?symbol=SPY — for each weekday over the last 52 weeks,
 * how many sessions closed up and down (close vs the prior session's close),
 * and the average move. Polygon daily bars, cached six hours.
 */
const weekdayCache = new Map()

app.get('/api/weekday-stats', requireAuth, async (req, res) => {
  try {
    const symbol = String(req.query.symbol || 'SPY').toUpperCase()
    if (!/^[A-Z.]{1,6}$/.test(symbol)) return res.status(400).json({ success: false, error: 'bad symbol' })
    // Lookback in calendar days: 4 weeks up to 2 years. Two years of bars are
    // fetched once and every period is cut from them.
    const lookback = Math.min(731, Math.max(7, parseInt(req.query.days) || 364))
    const polygonKey = process.env.POLYGON_API_KEY || ''
    if (!polygonKey) return res.json({ success: false, error: 'no Polygon key configured' })

    let bars
    const hit = weekdayCache.get(symbol)
    if (hit && Date.now() - hit.at < 6 * 60 * 60000) bars = hit.bars
    else {
      const to = new Date().toISOString().slice(0, 10)
      const from = new Date(Date.now() - 745 * 86400000).toISOString().slice(0, 10)
      const r = await axios.get(`https://api.polygon.io/v2/aggs/ticker/${symbol}/range/1/day/${from}/${to}`, {
        params: { apiKey: polygonKey, adjusted: true, sort: 'asc', limit: 1000 }, timeout: 10000,
      })
      bars = (r.data?.results || []).map(b => ({
        date: new Date(b.t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }), c: b.c,
      }))
      weekdayCache.set(symbol, { at: Date.now(), bars })
    }

    // Only completed sessions: today's bar is still moving during market hours.
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
    const closed = currentUsSession() === 'regular' || currentUsSession() === 'pre' ? bars.filter(b => b.date < today) : bars
    const cutoff = new Date(Date.now() - lookback * 86400000).toISOString().slice(0, 10)
    const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    const by = {}
    for (let i = 1; i < closed.length; i++) {
      const b = closed[i]
      if (b.date < cutoff) continue
      const pct = (b.c - closed[i - 1].c) / closed[i - 1].c * 100
      const dow = new Date(b.date + 'T12:00:00Z').getUTCDay()
      const d = by[dow] || (by[dow] = { day: names[dow], dow, up: 0, down: 0, flat: 0, sum: 0, n: 0, upSum: 0, downSum: 0, last: [] })
      if (pct > 0) { d.up++; d.upSum += pct } else if (pct < 0) { d.down++; d.downSum += pct } else d.flat++
      d.sum += pct; d.n++
      d.last.push({ date: b.date, pct: Math.round(pct * 100) / 100 })
    }
    const days = [1, 2, 3, 4, 5].map(dow => {
      const d = by[dow] || { day: names[dow], dow, up: 0, down: 0, flat: 0, sum: 0, n: 0, upSum: 0, downSum: 0, last: [] }
      return {
        day: d.day, dow, up: d.up, down: d.down, flat: d.flat, sessions: d.n,
        avgPct: d.n ? Math.round(d.sum / d.n * 100) / 100 : null,
        avgUpPct: d.up ? Math.round(d.upSum / d.up * 100) / 100 : null,
        avgDownPct: d.down ? Math.round(d.downSum / d.down * 100) / 100 : null,
        recent: d.last.slice(-8),
      }
    })
    res.json({ success: true, symbol, today, from: cutoff, lookback, days })
  } catch (e) {
    console.error('Error in /api/weekday-stats:', e.message)
    res.status(500).json({ success: false, error: e.response?.status ? `Polygon HTTP ${e.response.status}` : e.message })
  }
})

/**
 * GET /api/insights — the cheap facts behind the dashboard's goal ring, weekly
 * recap, timeline, pockets and status dots.
 *
 * Realized option P&L per closing trade, matched LIFO the same way
 * /api/options-pnl/history does it, then bucketed by the CLOSING date: a call
 * sold in September that expires worthless in October is October's money,
 * because October is when it was kept. Plus the open legs straight from the
 * position netting -- strikes and expiries only, no pricing, so this stays
 * fast enough to call from every panel that wants it.
 */
const CLOSING_CODES = ['STC', 'BTC', 'OEXP', 'OASGN', 'OEXC', 'OEXCS']

app.get('/api/insights', requireAuth, (req, res) => {
  try {
    const userId = req.user.userId
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
    const monthStart = `${today.slice(0, 7)}-01`
    const lastMonthStart = (() => {
      const d = new Date(monthStart + 'T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() - 1)
      return d.toISOString().slice(0, 10)
    })()
    const weekStart = (() => {
      const d = new Date(today + 'T12:00:00Z'); const dow = d.getUTCDay()
      d.setUTCDate(d.getUTCDate() - (dow === 0 ? 6 : dow - 1))
      return d.toISOString().slice(0, 10)
    })()

    // LIFO realized per closing trade.
    const stacks = {}
    const closes = []
    for (const t of databaseService.getRawOptionTrades(userId, brokerFilter)) {
      const tc = (t.trans_code || '').toUpperCase()
      const p = parseOptionDescription(t.symbol || '')
      if (!p) continue
      const key = `${p.ticker}|${p.year}${p.month}${p.day}|${p.type}|${p.strike}`
      const contracts = Math.abs(Number(t.contracts) || 1)
      const amount = Math.abs(Number(t.amount) || 0)
      const per = amount / contracts
      const s = stacks[key] || (stacks[key] = { long: [], short: [] })
      if (tc === 'BTO') { s.long.push({ per, left: contracts }); continue }
      if (tc === 'STO') { s.short.push({ per, left: contracts }); continue }
      if (!CLOSING_CODES.includes(tc)) continue
      const closingShort = tc === 'BTC' ? true
        : (tc === 'STC' || tc === 'OEXC' || tc === 'OEXCS') ? false
        : s.short.length > 0
      const stack = closingShort ? s.short : s.long
      let left = contracts, basis = 0
      while (left > 0 && stack.length) {
        const top = stack[stack.length - 1]
        const m = Math.min(left, top.left)
        basis += m * top.per; left -= m; top.left -= m
        if (top.left === 0) stack.pop()
      }
      if (left > 0) continue // no opening trade on file; nothing honest to report
      const proceeds = tc === 'OEXP' || tc === 'OASGN' ? 0 : amount
      closes.push({
        date: t.trans_date, ticker: p.ticker, type: p.type, strike: p.strike,
        expiry: `${p.year}-${p.month}-${p.day}`, code: tc, contracts, short: closingShort,
        realized: Math.round((closingShort ? basis - proceeds : proceeds - basis) * 100) / 100,
      })
    }

    const sum = (rows) => Math.round(rows.reduce((a, r) => a + r.realized, 0) * 100) / 100
    const month = closes.filter(c => c.date >= monthStart && c.date <= today)
    const lastMonth = closes.filter(c => c.date >= lastMonthStart && c.date < monthStart)
    const byDay = {}
    for (const c of month) byDay[c.date] = Math.round(((byDay[c.date] || 0) + c.realized) * 100) / 100

    // The week: what expired worthless, what was bought back, what was rolled.
    const week = closes.filter(c => c.date >= weekStart && c.date <= today)
    const expiredShort = week.filter(c => c.code === 'OEXP' && c.short)
    const assigned = week.filter(c => c.code === 'OASGN')
    // A roll: a short bought back and a new short of the same type sold on the
    // same ticker the same day.
    const stoThisWeek = databaseService.getRawOptionTrades(userId, brokerFilter)
      .filter(t => t.trans_date >= weekStart && (t.trans_code || '').toUpperCase() === 'STO')
      .map(t => ({ date: t.trans_date, p: parseOptionDescription(t.symbol || '') }))
      .filter(x => x.p)
    const rollKeys = new Set()
    for (const c of week.filter(c => c.code === 'BTC')) {
      if (stoThisWeek.some(x => x.date === c.date && x.p.ticker === c.ticker && x.p.type === c.type)) {
        rollKeys.add(`${c.date}|${c.ticker}|${c.type}`)
      }
    }

    // Open legs, unpriced.
    const openLegs = databaseService.getOpenOptionPositions(userId, brokerFilter).map(pos => {
      const p = parseOptionDescription(pos.symbol)
      if (!p) return null
      const expiry = `${p.year}-${p.month}-${p.day}`
      if (expiry < today) return null
      const isLong = pos.net_long > 0
      return { ticker: p.ticker, type: p.type, strike: p.strike, expiry, isLong,
               contracts: isLong ? pos.net_long : pos.net_short }
    }).filter(Boolean).sort((a, b) => a.expiry.localeCompare(b.expiry))

    // Daily Net + Open, last capture per day, for the account sparkline.
    const snaps = databaseService.getNetOpenSnapshots(userId, { broker: brokerFilter || 'all', sinceDays: 45 })
    const perDay = {}
    for (const s of snaps) {
      if (s.net_plus_open == null) continue
      if (!perDay[s.asof_date] || s.captured_at > perDay[s.asof_date].at) perDay[s.asof_date] = { at: s.captured_at, v: s.net_plus_open }
    }
    const trend = Object.entries(perDay).sort(([a], [b]) => a.localeCompare(b)).map(([date, x]) => ({ date, value: Math.round(x.v) }))

    res.json({
      success: true, today, monthStart, weekStart,
      month: { realized: sum(month), closes: month.length, byDay },
      lastMonth: { realized: sum(lastMonth) },
      week: {
        realized: sum(week),
        closes: week.map(c => ({ ...c, roll: c.code === 'BTC' && rollKeys.has(`${c.date}|${c.ticker}|${c.type}`) })),
        expiredWorthless: { contracts: expiredShort.reduce((a, c) => a + c.contracts, 0), kept: sum(expiredShort) },
        assigned: { contracts: assigned.reduce((a, c) => a + c.contracts, 0) },
        rolls: rollKeys.size,
      },
      openLegs, trend,
    })
  } catch (e) {
    console.error('Error in /api/insights:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

/**
 * GET /api/dividend-schedule — dividends coming on the shares you hold.
 *
 * Polygon lists a payment once it is declared, which is usually only the next
 * one. So each ticker's recent history is read too, and the rest of the coming
 * year is projected from the last payment and its frequency -- marked as an
 * estimate, never shown as declared. Expected dollars are today's share count
 * times the amount; shares called away before an ex-date won't collect it.
 *
 * Also returns what was actually received this year, from the imported cash
 * activity, so "what's coming" sits beside "what came".
 */
const divHistCache = new Map()

app.get('/api/dividend-schedule', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const polygonKey = process.env.POLYGON_API_KEY || ''
    const stock = databaseService.getStockPositionsWithCost(userId, null, brokerFilter)
    const held = Object.entries(stock)
      .filter(([t, p]) => p.position > 0 && /^[A-Z.]{1,6}$/.test(t))
      .slice(0, 40)

    const today = new Date().toISOString().slice(0, 10)
    const yearEnd = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10)
    const addMonths = (iso, m) => {
      const d = new Date(iso + 'T12:00:00Z')
      d.setUTCMonth(d.getUTCMonth() + m)
      return d.toISOString().slice(0, 10)
    }

    let unavailable = polygonKey ? null : 'no Polygon key configured'
    const events = []
    const payers = []
    const fetchHist = async (t) => {
      const hit = divHistCache.get(t)
      if (hit && Date.now() - hit.at < 6 * 60 * 60 * 1000) return hit.rows
      const r = await axios.get('https://api.polygon.io/v3/reference/dividends', {
        params: { apiKey: polygonKey, ticker: t, limit: 12, order: 'desc', sort: 'ex_dividend_date' },
        timeout: 8000,
      })
      const rows = (r.data?.results || [])
        .filter(d => d.ex_dividend_date && Number(d.cash_amount) > 0)
        // Specials are one-offs; projecting them forward would invent income.
        .map(d => ({ exDate: d.ex_dividend_date, payDate: d.pay_date || null,
                     amount: Number(d.cash_amount), frequency: Number(d.frequency) || 0,
                     special: d.dividend_type === 'SC' || d.dividend_type === 'LT' || d.dividend_type === 'ST' }))
      divHistCache.set(t, { at: Date.now(), rows })
      return rows
    }

    if (polygonKey) {
      for (let i = 0; i < held.length; i += 6) {
        await Promise.all(held.slice(i, i + 6).map(async ([t, p]) => {
          let rows
          try { rows = await fetchHist(t) } catch (e) {
            const code = e.response?.status
            unavailable = code === 403 || code === 401
              ? `Polygon refused dividend reference data (HTTP ${code})`
              : (unavailable || `dividend lookup failed: ${e.message}`)
            return
          }
          if (!rows.length) return
          const shares = p.position
          const regular = rows.filter(r => !r.special)
          const last = regular[0] || rows[0]
          // Frequency from Polygon, else from the gap between the last two.
          let freq = last.frequency
          if (!(freq > 0) && regular.length >= 2) {
            const gapDays = (new Date(regular[0].exDate) - new Date(regular[1].exDate)) / 86400000
            freq = gapDays < 45 ? 12 : gapDays < 120 ? 4 : gapDays < 240 ? 2 : 1
          }
          // A payer only if it has paid within about a year and a half.
          const lastAge = (Date.now() - new Date(last.exDate)) / 86400000
          if (lastAge > 550 && last.exDate < today) return

          // Declared, still to come.
          const declared = rows.filter(r => r.exDate >= today || (r.payDate && r.payDate >= today))
          for (const r of declared) {
            events.push({ ticker: t, exDate: r.exDate, payDate: r.payDate, amount: r.amount,
                          shares, expected: Math.round(r.amount * shares * 100) / 100,
                          status: r.special ? 'special' : 'declared' })
          }
          // Projected from the latest regular payment, out a year.
          if (freq > 0 && freq <= 12 && regular.length) {
            const step = Math.round(12 / freq)
            let ex = regular[0].exDate
            const payLag = regular[0].payDate
              ? Math.round((new Date(regular[0].payDate) - new Date(regular[0].exDate)) / 86400000) : null
            for (let n = 0; n < 24; n++) {
              ex = addMonths(ex, step)
              if (ex > yearEnd) break
              if (ex < today) continue
              // Skip a projection that lands on top of a declared payment.
              if (declared.some(d => Math.abs(new Date(d.exDate) - new Date(ex)) < (step * 30 * 86400000) / 2)) continue
              const pay = payLag != null
                ? new Date(new Date(ex).getTime() + payLag * 86400000).toISOString().slice(0, 10) : null
              events.push({ ticker: t, exDate: ex, payDate: pay, amount: regular[0].amount,
                            shares, expected: Math.round(regular[0].amount * shares * 100) / 100,
                            status: 'estimated' })
            }
          }
          payers.push({ ticker: t, shares, amount: last.amount, frequency: freq || null,
                        annualPerShare: freq > 0 ? Math.round(last.amount * freq * 10000) / 10000 : null })
        }))
      }
    }
    events.sort((a, b) => a.exDate.localeCompare(b.exDate) || a.ticker.localeCompare(b.ticker))

    // What actually arrived this year, from the imported cash activity.
    const yearStart = `${today.slice(0, 4)}-01-01`
    const received = {}
    let receivedTotal = 0
    for (const d of databaseService.getDividendsAndInterestForUser(userId)) {
      if (!d.isDividend || !d.date || d.date < yearStart) continue
      if (brokerFilter && (d.broker || 'robinhood') !== brokerFilter) continue
      const amt = Number(d.amount) || 0
      received[d.symbol || '?'] = Math.round(((received[d.symbol || '?'] || 0) + amt) * 100) / 100
      receivedTotal += amt
    }

    // Short calls against a name going ex soon are the early-assignment risk.
    const shortCallTickers = new Set(databaseService.getOpenOptionPositions(userId, brokerFilter)
      .filter(p => p.net_short > 0)
      .map(p => parseOptionDescription(p.symbol))
      .filter(o => o?.type === 'call')
      .map(o => o.ticker))
    for (const e of events) e.shortCalls = shortCallTickers.has(e.ticker)

    res.json({
      success: true, today, events, payers,
      checked: held.length,
      receivedYtd: Math.round(receivedTotal * 100) / 100,
      receivedByTicker: received,
      ...(unavailable ? { unavailable } : {}),
    })
  } catch (e) {
    console.error('Error in /api/dividend-schedule:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

/**
 * Premium ledger: is this name still net credit, counting every roll?
 *
 * A roll never shows up as one event — it is a close and an open, and after
 * three or four of them "am I collecting premium here or paying to stay in?"
 * is not answerable from any single row. P&L per closed trade doesn't answer
 * it either, because it says nothing about what is still open.
 *
 * So: every option trade on the ticker as cash in or cash out, in order, with
 * a running total. Credits are sales (opening or closing), debits are
 * purchases. The caller adds the cost to close whatever is still open to get
 * the figure that actually matters — net premium if the whole name were
 * flattened today.
 *
 * Expirations are deliberately included at zero: an option that expired
 * worthless is the credit already collected being kept, and dropping the row
 * would make the ledger skip the best outcome the strategy has.
 */
app.get('/api/premium-ledger', requireAuth, (req, res) => {
  try {
    const userId = req.user.userId
    const ticker = String(req.query.ticker || '').toUpperCase()
    if (!ticker) return res.status(400).json({ success: false, error: 'ticker required' })
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const startDate = req.query.startDate || null

    const rows = databaseService.getOptionTradesForLedger(userId, ticker, brokerFilter, startDate)
    let collected = 0, paid = 0
    const events = []
    for (const r of rows) {
      const parsed = parseOptionDescription(r.symbol || '')
      const amt = Math.abs(Number(r.amount) || 0)
      const code = String(r.trans_code || '').toUpperCase()
      // Settlement rows carry no premium — the cash moved in the share leg.
      const settled = ['OEXP', 'OASGN', 'OEXC', 'OEXCS'].includes(code)
      const cash = settled ? 0 : (r.is_buy === 1 ? -amt : amt)
      if (cash > 0) collected += cash
      if (cash < 0) paid += -cash
      events.push({
        date: String(r.trans_date).slice(0, 10),
        code, symbol: r.symbol,
        type: parsed?.type || null,
        strike: parsed?.strike ?? null,
        expiry: parsed ? `${parsed.year}-${parsed.month}-${parsed.day}` : null,
        contracts: Number(r.contracts) || Number(r.quantity) || 1,
        cash: Math.round(cash * 100) / 100,
        running: Math.round((collected - paid) * 100) / 100,
      })
    }
    res.json({
      success: true, ticker, broker: brokerFilter || 'all',
      collected: Math.round(collected * 100) / 100,
      paid: Math.round(paid * 100) / 100,
      net: Math.round((collected - paid) * 100) / 100,
      tradeCount: events.length,
      events,
    })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// Debug: raw option trades for a ticker — diagnose open premium / P&L issues
app.get('/api/debug-option-trades', requireAuth, (req, res) => {
  try {
    const userId = req.user.userId
    const ticker = (req.query.ticker || '').toUpperCase()
    const rows = databaseService.getRawOptionTradesForTicker(userId, ticker)
    res.json({ success: true, ticker, count: rows.length, rows })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// Health/diagnostic: reports which DB file this process is using, its short-call row
// count, and a per-process instance id. Hitting it repeatedly should always return the
// SAME instanceId + count — if they flip, more than one replica is serving (volume bug).
const INSTANCE_ID = Math.random().toString(36).slice(2, 10)
const PROCESS_STARTED = Date.now()
/**
 * GET /api/debug/slow
 *
 * The slowest recent /api requests, newest last, with how many option-quote
 * calls each one made. Answers which endpoint is slow and whether the external
 * calls are the reason, rather than leaving it to inference.
 */
// Polygon caps the chain snapshot at 250 contracts a page, and a clipped page
// is not marked as one — the chain simply ends. SPY's monthly is past the cap
// on its own, so an unpaged call drops strikes that sort late. Follow next_url
// so a wall cannot go missing for being high in the chain.
const CHAIN_PAGE_CAP = 8
async function fetchOptionChain(ticker, expiry, polygonKey) {
  let url = `https://api.polygon.io/v3/snapshot/options/${ticker}`
  const params = { apiKey: polygonKey, limit: 250 }
  if (expiry) params.expiration_date = expiry
  let opts = { params, timeout: 12000 }
  const results = []
  for (let page = 0; page < CHAIN_PAGE_CAP; page++) {
    const resp = await axios.get(url, opts)
    results.push(...(resp.data?.results || []))
    if (!resp.data?.next_url) return { results, truncated: false }
    // next_url carries its own cursor and arrives without the key.
    url = resp.data.next_url
    opts = { params: { apiKey: polygonKey }, timeout: 12000 }
  }
  return { results, truncated: true }
}

/**
 * Every expiration listed on an underlying, nearest first.
 *
 * Not read off the chain snapshot. That returns contracts, and one page of 250
 * covers about two expiries on a busy name — on a Thursday it ends at the next
 * Monday, so the monthly is never offered and the only expiries selectable are
 * the two about to die.
 *
 * The reference endpoint is asked for calls in a narrow band around spot
 * instead. The band is what makes this one call rather than five: every expiry
 * has strikes near the money, so a tight band samples all of them, while a wide
 * one spends the whole page on the near weeks. At 20% SPY fills 1000 rows by
 * the third week out and the list stops there; at 4% the same page reaches
 * 2028. The floor keeps a low-priced stock, where 4% is less than one strike
 * increment, from banding down to nothing.
 */
const EXPIRY_SCAN_BAND = 0.04
async function listExpiries(ticker, spot, polygonKey) {
  if (!(spot > 0)) return []
  const half = Math.max(spot * EXPIRY_SCAN_BAND, 2.5)
  const resp = await axios.get('https://api.polygon.io/v3/reference/options/contracts', {
    params: {
      apiKey: polygonKey,
      underlying_ticker: ticker,
      'expiration_date.gte': todayStrLocal(),
      'strike_price.gte': +Math.max(0, spot - half).toFixed(2),
      'strike_price.lte': +(spot + half).toFixed(2),
      contract_type: 'call',
      sort: 'expiration_date', order: 'asc', limit: 1000,
    },
    timeout: 12000,
  })
  return [...new Set((resp.data?.results || []).map(r => r.expiration_date).filter(Boolean))].sort()
}

// The third Friday. Monthlies carry the slow positioning — index hedges, rolled
// LEAPs — where a weekly is mostly the current week's trading, so which of the
// two a wall sits on changes how much to make of it.
function isMonthlyExpiry(date) {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 5 && d >= 15 && d <= 21
}

function isFridayExpiry(date) {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 5
}

function describeExpiries(dates, today) {
  return dates.map(d => ({
    date: d, dte: daysBetween(d, today),
    monthly: isMonthlyExpiry(d), friday: isFridayExpiry(d),
  }))
}

/**
 * GET /api/open-interest?ticker=CRWV&expiry=YYYY-MM-DD
 *
 * Open interest by strike for one expiry, with the underlying's price attached
 * so strikes can be placed above or below it.
 *
 * The convention: put open interest below spot is read as support, call open
 * interest above it as resistance. It describes where positioning sits, not
 * where price must go — so the endpoint reports the concentrations and leaves
 * the interpretation alone.
 *
 * The chain snapshot's underlying_asset.price comes back null on this key, so
 * spot is taken from the price service that feeds the rest of the app rather
 * than left missing.
 */
app.get('/api/open-interest', requireAuth, async (req, res) => {
  try {
    const polygonKey = process.env.POLYGON_API_KEY || ''
    if (!polygonKey) return res.status(400).json({ error: 'No POLYGON_API_KEY set on the server' })
    const ticker = String(req.query.ticker || '').toUpperCase()
    if (!ticker) return res.status(400).json({ error: 'Pass a ticker' })

    // Spot first, because the expiry list is fetched in a band around it. The
    // chain's own underlying_asset.price comes back null on this key anyway.
    let spot = 0
    try { spot = (await priceService.fetchPrices([ticker]))[ticker] || 0 } catch { /* leave 0 */ }

    const today = todayStrLocal()
    let expiries = await listExpiries(ticker, spot, polygonKey).catch(() => [])
    let expiryMeta = describeExpiries(expiries, today)

    // Which expiry to open on when the caller did not name one.
    //
    // The nearest is the wrong answer late in the week. On a Thursday it is
    // tomorrow, and that chain is gone by the next session — its walls describe
    // where the stock settles at Friday's close and nothing beyond it.
    //
    // Skipping to the next expiry outright is not enough either: the big names
    // now list Monday and Wednesday weeklies, so "the next one" on a Thursday
    // is a Monday chain carrying a fraction of the interest. The Friday is the
    // one positioning collects on and the one "this week" and "next week"
    // actually refer to, so that is the default, with the front week still
    // there to be picked deliberately.
    const preferred = expiryMeta.find(x => x.dte >= 2 && x.friday)
      || expiryMeta.find(x => x.dte >= 2)
      || expiryMeta[0]
    let chainExpiry = req.query.expiry || preferred?.date || null

    const chain = await fetchOptionChain(ticker, chainExpiry, polygonKey)
    const results = chain.results
    if (!(spot > 0)) spot = results[0]?.underlying_asset?.price || 0

    // If the reference listing gave nothing, fall back to whatever expiries the
    // chain page happened to carry — a short list beats an empty picker.
    if (!expiries.length) {
      expiries = [...new Set(results.map(r => r.details?.expiration_date).filter(Boolean))].sort()
      expiryMeta = describeExpiries(expiries, today)
      chainExpiry = chainExpiry || expiries[0] || null
    }

    const byStrike = {}
    results.forEach(r => {
      const d = r.details || {}
      const strike = d.strike_price
      if (strike == null) return
      const row = byStrike[strike] || (byStrike[strike] = {
        strike, callOi: 0, putOi: 0, callVol: 0, putVol: 0,
      })
      if (d.contract_type === 'call') { row.callOi += r.open_interest || 0; row.callVol += r.day?.volume || 0 }
      else { row.putOi += r.open_interest || 0; row.putVol += r.day?.volume || 0 }
    })

    let strikes = Object.values(byStrike)
      .map(r => ({ ...r, totalOi: r.callOi + r.putOi }))
      .sort((a, b) => a.strike - b.strike)

    // Record today's chain and attach the change since the last reading.
    //
    // Where positioning is BUILDING is the part that speaks to "is this stock
    // hitting a wall" — a static number cannot separate a fresh wall from one
    // that has stood for a month. Recorded on view rather than by a job walking
    // every ticker, so history exists for what has actually been looked at.
    let priorDate = null
    if (chainExpiry) {
      try {
        databaseService.recordOpenInterest(ticker, chainExpiry, today, strikes)
        const yesterday = (() => {
          const d = new Date(); d.setDate(d.getDate() - 1)
          return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
        })()
        const prior = databaseService.getOpenInterestAsOf(ticker, chainExpiry, yesterday)
        const byPrior = {}
        prior.forEach(r => { byPrior[r.strike] = r; if (!priorDate || r.snap_date > priorDate) priorDate = r.snap_date })
        strikes = strikes.map(s => {
          const p = byPrior[s.strike]
          // Null, not zero: no prior reading is not "no change".
          return p
            ? { ...s, callOiChange: s.callOi - p.call_oi, putOiChange: s.putOi - p.put_oi }
            : { ...s, callOiChange: null, putOiChange: null }
        })
      } catch (e) {
        console.warn('open interest history failed:', e.message)
      }
    }

    // Calls above spot and puts below it are the halves the convention reads.
    // Reported separately rather than as one ranking, because the top of a
    // combined list is just whatever is nearest the money.
    const resistance = spot > 0
      ? strikes.filter(s => s.strike > spot).sort((a, b) => b.callOi - a.callOi).slice(0, 5)
      : []
    const support = spot > 0
      ? strikes.filter(s => s.strike < spot).sort((a, b) => b.putOi - a.putOi).slice(0, 5)
      : []

    res.json({
      ticker, spot: spot || null,
      // The expiry actually shown, which is the server's pick when none was
      // asked for — the caller should label what it got, not what it requested.
      expiry: chainExpiry,
      dte: chainExpiry ? daysBetween(chainExpiry, today) : null,
      monthly: chainExpiry ? isMonthlyExpiry(chainExpiry) : false,
      expiries,
      // Days to expiry and monthly flag per date, so the picker can be read
      // without counting on a calendar.
      expiryMeta,
      // A chain that hit the page cap is short, and a short chain must say so
      // rather than pass its missing strikes off as absent interest.
      truncated: chain.truncated,
      contracts: results.length,
      totals: {
        callOi: strikes.reduce((n, s) => n + s.callOi, 0),
        putOi: strikes.reduce((n, s) => n + s.putOi, 0),
      },
      resistance, support, strikes,
      // Which day the change is measured against, so a stale comparison can be
      // labelled rather than passed off as a day's move.
      priorDate,
      // The user's own open contracts on this underlying, so a hedge can be seen
      // against the walls rather than held in the head.
      holdings: (() => {
        try {
          return databaseService.getOpenOptionPositions(req.user.userId)
            .map(p => ({ p, parsed: parseOptionDescription(p.symbol) }))
            .filter(x => x.parsed && x.parsed.ticker === ticker
              && (!chainExpiry || `${x.parsed.year}-${x.parsed.month}-${x.parsed.day}` === chainExpiry))
            .map(({ p, parsed }) => ({
              strike: parsed.strike,
              type: parsed.type,
              side: p.net_long > 0 ? 'long' : 'short',
              contracts: p.net_long > 0 ? p.net_long : p.net_short,
            }))
        } catch { return [] }
      })(),
      note: 'Heavy call OI above spot is read as resistance, heavy put OI below as support. '
          + 'It shows where positioning sits, not where price has to go.',
    })
  } catch (e) {
    res.status(e.response?.status || 500).json({
      error: e.response?.data?.message || e.message,
      status: e.response?.status || null,
    })
  }
})

/**
 * GET /api/debug/open-interest?ticker=CRWV&expiry=YYYY-MM-DD
 *
 * Open interest by strike for one expiry, calls and puts side by side.
 *
 * Built to answer a purchasing question before any money is spent: the chain
 * snapshot carries open_interest, and this key already reads snapshots happily
 * — it is only /v3/quotes it refuses. So the open-interest analysis may already
 * be available on the current subscription.
 *
 * The high-OI strikes are the ones said to act as support and resistance;
 * whether that holds is a separate matter, but the data for testing it is here
 * or it is not, and this says which.
 *
 * Read-only.
 */
app.get('/api/debug/open-interest', requireAuth, async (req, res) => {
  try {
    const polygonKey = process.env.POLYGON_API_KEY || ''
    if (!polygonKey) return res.status(400).json({ error: 'No POLYGON_API_KEY set' })
    const ticker = String(req.query.ticker || '').toUpperCase()
    if (!ticker) return res.status(400).json({ error: 'Pass ?ticker=CRWV' })
    const expiry = req.query.expiry || null

    const params = { apiKey: polygonKey, limit: 250 }
    if (expiry) params.expiration_date = expiry
    const url = `https://api.polygon.io/v3/snapshot/options/${ticker}`
    const resp = await axios.get(url, { params, timeout: 12000 })
    const results = resp.data?.results || []

    const byStrike = {}
    let withOi = 0
    results.forEach(r => {
      const d = r.details || {}
      const strike = d.strike_price
      if (strike == null) return
      const oi = r.open_interest ?? null
      if (oi != null) withOi++
      const row = byStrike[strike] || (byStrike[strike] = { strike, callOi: 0, putOi: 0, callVol: 0, putVol: 0 })
      const isCall = d.contract_type === 'call'
      if (isCall) { row.callOi += oi || 0; row.callVol += r.day?.volume || 0 }
      else { row.putOi += oi || 0; row.putVol += r.day?.volume || 0 }
      row.expiry = d.expiration_date || row.expiry
    })

    const strikes = Object.values(byStrike)
      .map(r => ({ ...r, totalOi: r.callOi + r.putOi }))
      .sort((a, b) => a.strike - b.strike)

    const underlying = results[0]?.underlying_asset?.price ?? null
    const top = [...strikes].sort((a, b) => b.totalOi - a.totalOi).slice(0, 10)
    res.json({
      ticker, expiry, underlying,
      contractsReturned: results.length,
      contractsWithOpenInterest: withOi,
      verdict: withOi > 0
        ? 'open_interest IS available on this key — no new subscription needed for this'
        : 'the chain came back but carries no open_interest on this key',
      // The strikes said to act as support and resistance.
      heaviestStrikes: top,
      strikes,
    })
  } catch (e) {
    res.status(e.response?.status || 500).json({
      error: e.response?.data?.message || e.message,
      status: e.response?.status || null,
      note: 'A 403 here means the chain snapshot itself is not entitled, which would be different from the quotes refusal.',
    })
  }
})

app.get('/api/debug/slow', requireAuth, (req, res) => {
  res.json({
    thresholdMs: SLOW_MS,
    optionQuotes: {
      attempts: optionQuoteHealth.attempts,
      skipped: optionQuoteHealth.skipped || 0,
      withQuote: optionQuoteHealth.withQuote,
      pausedUntil: optionQuoteHealth.pausedUntil,
    },
    requests: slowLog,
  })
})

app.get('/api/health', (req, res) => {
  // Whether the recorder's token is configured on THIS instance, and its length
  // and shape -- never the value. A token set on one service while the domain
  // routes to another looks identical from outside to no token at all, and a
  // trailing space pasted into a dashboard is invisible everywhere else.
  const ofTok = process.env.ORDERFLOW_TOKEN || ''
  const orderflow = {
    tokenConfigured: Boolean(ofTok),
    tokenLength: ofTok.length,
    tokenTrimmedLength: ofTok.trim().length,
    tokenFirst4: ofTok ? ofTok.slice(0, 4) : null,
    userId: Number(process.env.ORDERFLOW_USER_ID || 1),
  }

  // Included so an options key that has quietly lost its quotes entitlement is
  // visible here rather than only as marks that look a bit stale.
  const oq = {
    ...optionQuoteHealth,
    verdict: optionQuoteHealth.attempts === 0 ? 'not tried yet'
      : optionQuoteHealth.withQuote > 0 ? 'quotes working'
      : optionQuoteHealth.errors > 0 ? 'every quote call errored — check the key and its entitlement'
      : 'every quote call returned no results — key is probably not entitled to option quotes',
  }
  let shortCalls = null
  try { shortCalls = databaseService.getShortCallEntries(1).length } catch (e) { shortCalls = `err:${e.message}` }
  // Report where data actually lives so we can confirm it's on the persistent volume.
  const volumeDirs = {}
  for (const dir of VOLUME_CANDIDATES) {
    let exists = false, writable = false
    try { exists = fs.existsSync(dir) } catch { /* ignore */ }
    if (exists) {
      try { const p = `${dir}/.write-probe`; fs.writeFileSync(p, String(Date.now())); fs.unlinkSync(p); writable = true } catch { /* ro */ }
    }
    volumeDirs[dir] = { exists, writable }
  }
  // Surface real (non-virtual) mounts so we can locate the Railway volume wherever it's
  // actually mounted, and whether it already contains a trading_data.db (recoverable data).
  const VIRTUAL_FS = ['proc','sysfs','tmpfs','devtmpfs','devpts','cgroup','cgroup2','mqueue','overlay','shm','securityfs','pstore','bpf','tracefs','debugfs','fusectl','configfs','autofs','hugetlbfs','ramfs','nsfs','binfmt_misc']
  let mounts = []
  try {
    mounts = fs.readFileSync('/proc/mounts', 'utf8').split('\n').filter(Boolean)
      .map(l => l.split(' '))
      .filter(p => p[1] && !VIRTUAL_FS.includes(p[2]) && p[1] !== '/')
      .map(p => {
        const mnt = p[1]
        let hasDb = false, files = []
        try { files = fs.readdirSync(mnt).slice(0, 20) } catch { /* ignore */ }
        try { hasDb = fs.existsSync(`${mnt}/trading_data.db`) } catch { /* ignore */ }
        return { mount: mnt, type: p[2], hasTradingDb: hasDb, files }
      })
  } catch { /* ignore */ }
  res.json({ orderflow,
    quoteCloses: quoteCloseStatus,
    optionQuotes: oq,
    ok: true,
    instanceId: INSTANCE_ID,
    dbPath,
    onVolume: VOLUME_CANDIDATES.some(d => dbPath.startsWith(d)),
    databasePathEnvSet: !!process.env.DATABASE_PATH,
    volumeDirs,
    mounts,
    shortCallEntries: shortCalls,
    // Are option marks actually coming from IB Gateway right now? Without this
    // the only way to tell was an authenticated call, so "the recorder is
    // running" and "the recorder is running the build that pushes options"
    // looked identical from outside. Counts and ages only — no contracts, since
    // this endpoint is unauthenticated and the strikes are the position.
    optionMarks: (() => {
      const now = Date.now()
      let total = 0, fresh = 0, newest = null
      for (const m of optionMarks.values()) {
        total++
        const age = now - m.at
        if (age <= OPTION_MARK_FRESH_MS && m.bid > 0 && m.ask > 0) fresh++
        if (newest == null || age < newest) newest = age
      }
      return {
        total, fresh,
        newestAgeSec: newest == null ? null : Math.round(newest / 1000),
        live: fresh > 0,
      }
    })(),
    uptimeSec: Math.round((Date.now() - PROCESS_STARTED) / 1000)
  })
})

// Debug: show the raw Polygon snapshot + computed mark for open short calls,
// so we can see exactly why an option price is/ isn't updating (e.g. MRVL/CRWV).
// Usage: /api/debug-option-mark?symbol=MRVL  (substring match; omit for all)
/**
 * The realized-P&L walk, run over an arbitrary set of option trades.
 *
 * Mirrors the LIFO matching inside /api/options-pnl/ytd so the SAME algorithm
 * can be pointed at raw rows and at the grouped rows the panel actually uses,
 * and the two compared. If they disagree, the grouping is changing the answer.
 *
 * Kept deliberately close to the original; if that walk changes, this must too.
 * It exists to decide whether the walk should be reading raw trades at all.
 */
function realizedWalk(trades) {
  const isOpening = tc => ['BTO', 'STO'].includes((tc || '').toUpperCase())
  const sorted = [...trades].sort((a, b) =>
    String(a.trans_date).localeCompare(String(b.trans_date)) ||
    (isOpening(a.trans_code) ? 0 : 1) - (isOpening(b.trans_code) ? 0 : 1)
  )
  const stacksBySym = {}
  let total = 0, booked = 0, unmatched = 0
  const unmatchedRows = []
  sorted.forEach(t => {
    const tc = (t.trans_code || '').toUpperCase()
    const parsed = parseOptionDescription(t.symbol || '')
    const key = parsed
      ? `${t.broker || 'robinhood'}::${parsed.ticker}|${parsed.year}${parsed.month}${parsed.day}|${parsed.type}|${parsed.strike}`
      : `${t.broker || 'robinhood'}::${t.symbol || ''}`
    const contracts = Math.abs(t.contracts || 1)
    const amount = Math.abs(t.amount)
    const ppc = contracts > 0 ? amount / contracts : amount
    const stacks = stacksBySym[key] || (stacksBySym[key] = { long: [], short: [] })
    if (tc === 'BTO') { stacks.long.push({ ppc, remaining: contracts }); return }
    if (tc === 'STO') { stacks.short.push({ ppc, remaining: contracts }); return }
    if (!['STC', 'BTC', 'OEXP', 'OASGN', 'OEXC', 'OEXCS'].includes(tc)) return
    let closingShort, stack
    if (tc === 'BTC') { stack = stacks.short; closingShort = true }
    else if (tc === 'STC' || tc === 'OEXC' || tc === 'OEXCS') { stack = stacks.long; closingShort = false }
    else { closingShort = stacks.short.length > 0; stack = closingShort ? stacks.short : stacks.long }
    let left = contracts, costBasis = 0
    while (left > 0 && stack.length > 0) {
      const top = stack[stack.length - 1]
      const matched = Math.min(left, top.remaining)
      costBasis += matched * top.ppc
      left -= matched; top.remaining -= matched
      if (top.remaining === 0) stack.pop()
    }
    if (left === 0) {
      const proceeds = ['OEXP', 'OASGN'].includes(tc) ? 0 : amount
      total += (closingShort ? costBasis - proceeds : proceeds - costBasis)
      booked += 1
    } else {
      // Nothing books at all when the stack is short of contracts — the close
      // is silently dropped. This is where lost lots turn into missing P&L.
      unmatched += 1
      unmatchedRows.push({ date: t.trans_date, code: tc, symbol: t.symbol, contracts, shortBy: left })
    }
  })
  return { total: Math.round(total * 100) / 100, booked, unmatched, unmatchedRows: unmatchedRows.slice(0, 25) }
}

/**
 * GET /api/debug-reconcile?ticker=MRVL&start=YYYY-MM-DD
 *
 * Reconciles a hand-summed cash total against the panel's Options Total.
 *
 * Adding up BTO/STO/BTC/STC from the CSV gives the CASH that moved. Options
 * Total is realized P&L on positions that actually CLOSED. They are different
 * quantities and they differ by exactly the still-open positions:
 *
 *   cash = realized(closed) − cost of open longs + premium of open shorts
 *
 * A short call sold but not yet closed has its whole premium in the cash sum
 * and nothing in realized — it is not earned until the contract is closed or
 * expires. Same for a long still held: its cost is out of pocket but its loss
 * is not booked.
 *
 * Expiries need no separate term, which is the thing that makes hand-summing
 * feel like it should work: a bought option that expired worthless already has
 * its full cost in the BTO line and its settlement is a zero. The panel books
 * the same money as an explicit −premium at expiry instead. Same answer, shown
 * differently.
 *
 * Read-only.
 */
app.get('/api/debug-reconcile', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const ticker = (req.query.ticker || '').toUpperCase()
    if (!ticker) return res.status(400).json({ error: 'Pass ?ticker=MRVL' })
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const start = (req.query.start || '2000-01-01').slice(0, 10)

    // Signed cash: money out is negative, money in positive.
    const SIGN = { BTO: -1, BTC: -1, STO: +1, STC: +1, OEXP: 0, OASGN: 0, OEXC: +1, OEXCS: 0 }
    const trades = databaseService.getRawOptionTrades(userId, brokerFilter)
      .filter(t => (parseOptionDescription(t.symbol)?.ticker || '') === ticker)
      .filter(t => String(t.trans_date || '') >= start)

    const byCode = {}
    const bySym = {}
    let cash = 0
    trades.forEach(t => {
      const tc = (t.trans_code || '').toUpperCase()
      if (!(tc in SIGN)) return
      const amt = Math.abs(t.amount || 0) * SIGN[tc]
      cash += amt
      const c = byCode[tc] || (byCode[tc] = { code: tc, trades: 0, contracts: 0, cash: 0 })
      c.trades += 1; c.contracts += Math.abs(t.contracts || 1); c.cash += amt
      const b = bySym[t.symbol] || (bySym[t.symbol] = { symbol: t.symbol, cash: 0, bto: 0, sto: 0, stc: 0, btc: 0, settled: 0 })
      b.cash += amt
      if (tc === 'BTO') b.bto += Math.abs(t.contracts || 1)
      else if (tc === 'STO') b.sto += Math.abs(t.contracts || 1)
      else if (tc === 'STC') b.stc += Math.abs(t.contracts || 1)
      else if (tc === 'BTC') b.btc += Math.abs(t.contracts || 1)
      else b.settled += Math.abs(t.contracts || 1)
    })

    // What is still open, and what it is carrying.
    const open = databaseService.getOpenOptionPositions(userId, brokerFilter)
      .filter(p => (parseOptionDescription(p.symbol)?.ticker || '') === ticker)
    let openLongCost = 0, openShortPremium = 0
    const openRows = open.map(p => {
      const costPer = p.bto_contracts > 0 ? Math.abs(p.total_paid) / p.bto_contracts : 0
      const premPer = p.sto_contracts > 0 ? Math.abs(p.total_received) / p.sto_contracts : 0
      const longCost = p.net_long * costPer
      const shortPrem = p.net_short * premPer
      openLongCost += longCost
      openShortPremium += shortPrem
      return {
        symbol: p.symbol, netLong: p.net_long, netShort: p.net_short,
        costOfOpenLongs: Math.round(longCost * 100) / 100,
        premiumOfOpenShorts: Math.round(shortPrem * 100) / 100,
      }
    })

    // The realized walk does NOT run on these raw rows — it runs on
    // getOptionTradesForYTD, which groups by (date, symbol, code, is_buy,
    // amount) and takes `contracts` from one arbitrary row per group instead of
    // summing. Same-day fills at the same price collapse, and every settlement
    // has amount = 0 so a day's expiries on one contract collapse too. Measure
    // what that costs for this ticker: any difference here feeds straight into
    // Options Total.
    let groupedCash = 0, groupedContracts = 0
    const groupedByCode = {}
    databaseService.getOptionTradesForYTD(userId)
      .filter(t => !brokerFilter || (t.broker || 'robinhood') === brokerFilter)
      .filter(t => (parseOptionDescription(t.symbol)?.ticker || '') === ticker)
      .filter(t => String(t.trans_date || '') >= start)
      .forEach(t => {
        const tc = (t.trans_code || '').toUpperCase()
        if (!(tc in SIGN)) return
        groupedCash += Math.abs(t.amount || 0) * SIGN[tc]
        groupedContracts += Math.abs(t.contracts || 1)
        const c = groupedByCode[tc] || (groupedByCode[tc] = { code: tc, trades: 0, contracts: 0 })
        c.trades += 1; c.contracts += Math.abs(t.contracts || 1)
      })
    const rawContracts = trades.reduce((n, t) => n + Math.abs(t.contracts || 1), 0)

    const r2 = n => Math.round(n * 100) / 100
    // Rearranged from cash = realized − openLongCost + openShortPremium.
    const impliedRealized = cash + openLongCost - openShortPremium
    res.json({
      ticker, start, broker: brokerFilter || 'all',
      yourCashSum: r2(cash),
      cashByCode: Object.values(byCode).map(c => ({ ...c, cash: r2(c.cash) })),
      stillOpen: {
        rows: openRows,
        costOfOpenLongs: r2(openLongCost),
        premiumOfOpenShorts: r2(openShortPremium),
      },
      impliedOptionsTotal: r2(impliedRealized),
      realized: (() => {
        const rawRows = databaseService.getRawOptionTrades(userId, brokerFilter)
          .filter(t => (parseOptionDescription(t.symbol)?.ticker || '') === ticker)
        const grpRows = databaseService.getOptionTradesForYTD(userId)
          .filter(t => !brokerFilter || (t.broker || 'robinhood') === brokerFilter)
          .filter(t => (parseOptionDescription(t.symbol)?.ticker || '') === ticker)
        const fromRaw = realizedWalk(rawRows)
        const fromGrouped = realizedWalk(grpRows)
        return {
          fromRawTrades: fromRaw,
          fromGroupedTrades: fromGrouped,
          difference: r2(fromRaw.total - fromGrouped.total),
          verdict: Math.abs(fromRaw.total - fromGrouped.total) < 0.01
            ? 'grouping does not change realized on this ticker'
            : 'grouping CHANGES realized — the panel is computing on flattened rows',
          note: 'unmatched counts closes the walk could not fill from the stack. '
              + 'Those book NOTHING at all, so every one is P&L silently dropped.',
        }
      })(),
      grouping: {
        rawCash: r2(cash), groupedCash: r2(groupedCash),
        cashLostToGrouping: r2(cash - groupedCash),
        rawContracts, groupedContracts,
        contractsLostToGrouping: rawContracts - groupedContracts,
        byCode: Object.values(groupedByCode),
        verdict: Math.abs(cash - groupedCash) < 0.01 && rawContracts === groupedContracts
          ? 'grouping loses nothing on this ticker'
          : 'the realized walk sees LESS than the raw trades — this feeds straight into Options Total',
      },
      identity: 'cash = realized(closed) − costOfOpenLongs + premiumOfOpenShorts, '
              + 'so Options Total should equal cash + costOfOpenLongs − premiumOfOpenShorts',
      note: 'Compare impliedOptionsTotal with the Options Total on the YTD panel. '
          + 'A gap between your hand-summed cash and Options Total is normally the open '
          + 'positions: premium collected on a short you still hold is cash in hand but is '
          + 'not realized until it closes or expires. Expiries need no term of their own — '
          + 'the cost is already in the BTO line.',
      bySymbol: Object.values(bySym).map(b => ({ ...b, cash: r2(b.cash) })).sort((a, b) => a.cash - b.cash),
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * GET /api/options-cash?broker=
 *
 * Per ticker: the CASH that moved through options, and the credit still sitting
 * in open short positions.
 *
 * Deliberately dumb. No cost basis, no LIFO matching, no settlement direction —
 * just the amounts on the trades, summed. That is the point: it shares no
 * machinery with Options Total, so if the two agree the agreement means
 * something. Every discrepancy chased today lived in the matching, and none of
 * it can reach this number.
 *
 * Expiries need no term: a bought option that expired worthless already has its
 * full cost in the BTO line and a zero settlement.
 */
app.get('/api/options-cash', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    // Must match the startDate the Positions table is using, or the two panels
    // describe different periods — the exact mismatch that made an afternoon of
    // hand-reconciliation disagree for no real reason.
    const start = (req.query.start || '2000-01-01').slice(0, 10)
    // Money out negative, money in positive. OEXP/OASGN settle at zero.
    // OEXC carries a real amount, but OEXCS — the code Robinhood actually
    // emits — does not: its proceeds arrive as a separate stock row (the
    // exercised put's shares sold at the strike), so counting it here as well
    // would book the same money twice.
    const SIGN = { BTO: -1, BTC: -1, STO: +1, STC: +1, OEXC: +1, OEXCS: 0, OEXP: 0, OASGN: 0 }

    const byTicker = {}
    const row = t => (byTicker[t] = byTicker[t] || {
      ticker: t, optionsCash: 0, openShortCredit: 0, openLongCost: 0, trades: 0,
    })

    const all = databaseService.getRawOptionTrades(userId, brokerFilter)
    const inWindow = all.filter(t => String(t.trans_date || '') >= start)

    inWindow.forEach(t => {
      const tc = (t.trans_code || '').toUpperCase()
      if (!(tc in SIGN)) return
      const ticker = parseOptionDescription(t.symbol)?.ticker
      if (!ticker) return
      const r = row(ticker)
      r.optionsCash += Math.abs(t.amount || 0) * SIGN[tc]
      r.trades += 1
    })

    // Opening trades by symbol, newest first, WITHIN the window.
    //
    // The credit removed has to be the credit that is actually in optionsCash.
    // A short opened before the window has no premium in that sum, so removing
    // it would subtract money that was never added. Same for a long's cost.
    const opensBySymbol = {}
    inWindow.forEach(t => {
      const tc = (t.trans_code || '').toUpperCase()
      if (tc !== 'BTO' && tc !== 'STO') return
      const b = opensBySymbol[t.symbol] || (opensBySymbol[t.symbol] = { BTO: [], STO: [] })
      b[tc].push({
        date: String(t.trans_date || ''),
        contracts: Math.abs(t.contracts || 1),
        perContract: Math.abs(t.amount || 0) / Math.abs(t.contracts || 1),
      })
    })
    // Newest first, matching how open contracts are allocated elsewhere.
    const takeNewest = (list, want) => {
      let left = want, sum = 0
      list.slice().sort((a, b) => (a.date < b.date ? 1 : -1)).forEach(o => {
        const take = Math.max(0, Math.min(o.contracts, left))
        sum += take * o.perContract
        left -= take
      })
      return sum
    }

    databaseService.getOpenOptionPositions(userId, brokerFilter).forEach(p => {
      const ticker = parseOptionDescription(p.symbol)?.ticker
      if (!ticker) return
      const r = row(ticker)
      const opens = opensBySymbol[p.symbol] || { BTO: [], STO: [] }
      if (p.net_short > 0) r.openShortCredit += takeNewest(opens.STO, p.net_short)
      if (p.net_long > 0) r.openLongCost += takeNewest(opens.BTO, p.net_long)
    })

    const r2 = n => Math.round(n * 100) / 100
    res.json(Object.values(byTicker).map(r => ({
      ...r, start,
      optionsCash: r2(r.optionsCash),
      openShortCredit: r2(r.openShortCredit),
      openLongCost: r2(r.openLongCost),
    })).sort((a, b) => (a.ticker < b.ticker ? -1 : 1)))
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * GET /api/call-coverage?broker=
 *
 * Does every 100 shares have a long call covering it this week?
 *
 * The window follows the trading week rather than a rolling 7 days: Monday to
 * Thursday it checks THIS week's expiry, and from Friday onward it checks NEXT
 * week's — because once Friday arrives the current week's protection is expiring
 * that afternoon and the question worth asking is about the week ahead.
 *
 * Shares are floored, not rounded: 250 shares needs 2 contracts, because a third
 * would cover stock that isn't there.
 *
 * Read-only.
 */
app.get('/api/call-coverage', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null

    // Which week to check.
    const now = new Date()
    const dow = now.getDay()                 // 0 Sun .. 6 Sat
    // Mon-Thu: this week's Friday. Fri/Sat: the next one — this week's is gone
    // or going. Sun: the Friday of the week about to start.
    const daysToFriday = (dow >= 1 && dow <= 4) ? 5 - dow
      : dow === 5 ? 7
      : dow === 6 ? 6
      : 5
    const friday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysToFriday)
    const monday = new Date(friday.getFullYear(), friday.getMonth(), friday.getDate() - 4)
    const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const weekStart = iso(monday), weekEnd = iso(friday)
    const label = (dow >= 1 && dow <= 4) ? 'this week' : 'next week'

    const positions = databaseService.getStockPositionsWithCost(userId, null, brokerFilter)
    const open = databaseService.getOpenOptionPositions(userId, brokerFilter)

    // The two sides are counted differently, because they are held differently.
    //
    // PUTS are weekly: bought and replaced week to week, so the question is
    // whether one is on for THIS week — a put expiring inside the window counts,
    // and one that already expired does not.
    //
    // CALLS are the spike guard above the short call, and that is sometimes
    // bought much further out. A call expiring in three months protects this
    // week as well as a weekly does — better — so anything still alive at the
    // end of the week counts. Requiring it to expire inside the week reported a
    // longer-dated guard as no protection at all.
    const cover = { call: {}, put: {} }
    const legs = { call: {}, put: {} }
    open.forEach(p => {
      if (!(p.net_long > 0)) return
      const parsed = parseOptionDescription(p.symbol)
      if (!parsed) return
      const kind = parsed.type
      if (kind !== 'call' && kind !== 'put') return
      const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
      const counts = kind === 'call'
        ? expiry >= weekEnd                                  // still alive through the week
        : (expiry >= weekStart && expiry <= weekEnd)         // expiring inside it
      if (!counts) return
      const t = parsed.ticker
      cover[kind][t] = (cover[kind][t] || 0) + p.net_long
      ;(legs[kind][t] = legs[kind][t] || []).push({
        symbol: p.symbol, strike: parsed.strike, expiry, contracts: p.net_long,
      })
    })

    const rows = Object.entries(positions)
      .map(([ticker, p]) => {
        const shares = p.position || 0
        if (shares < 100) return null
        const needed = Math.floor(shares / 100)
        const calls = cover.call[ticker] || 0
        const puts = cover.put[ticker] || 0
        return {
          ticker, shares, needed,
          calls, puts,
          callsShort: Math.max(0, needed - calls),
          putsShort: Math.max(0, needed - puts),
          callLegs: (legs.call[ticker] || []).sort((a, b) => a.strike - b.strike),
          putLegs: (legs.put[ticker] || []).sort((a, b) => b.strike - a.strike),
        }
      })
      .filter(Boolean)
      .sort((a, b) => ((b.callsShort + b.putsShort) - (a.callsShort + a.putsShort))
        || a.ticker.localeCompare(b.ticker))

    res.json({
      window: { label, weekStart, weekEnd, checkedOn: iso(now) },
      totals: {
        positions: rows.length,
        needed: rows.reduce((s, r) => s + r.needed, 0),
        callsCovered: rows.reduce((s, r) => s + Math.min(r.calls, r.needed), 0),
        putsCovered: rows.reduce((s, r) => s + Math.min(r.puts, r.needed), 0),
        callsShort: rows.reduce((s, r) => s + r.callsShort, 0),
        putsShort: rows.reduce((s, r) => s + r.putsShort, 0),
        tickersShortCalls: rows.filter(r => r.callsShort > 0).length,
        tickersShortPuts: rows.filter(r => r.putsShort > 0).length,
      },
      // Long contracts in the window with no share position behind them. Not a
      // problem, just not coverage — usually a bet or a leg of something else.
      extraWithoutShares: ['call', 'put'].flatMap(kind =>
        Object.keys(cover[kind])
          .filter(t => !(positions[t]?.position >= 100))
          .map(t => ({ kind, ticker: t, contracts: cover[kind][t] }))),
      rows,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * GET /api/long-options?start=YYYY-MM-DD&broker=
 *
 * Every BOUGHT contract, grouped by ticker and type, with what it cost and what
 * came back — closes included, not only the ones that expired.
 *
 * The Expirations view and the "of which Expired" column both show the cost side
 * alone: a long that PAID was closed with an STC and never appears in either. So
 * "these expired worthless" is not the same claim as "these lost money", and
 * only this can answer the second.
 *
 * Strike and expiry are reported per contract rather than a verdict, because the
 * same expired call can be a failed bet or the premium on insurance that was
 * never needed, and nothing in the trade record tells them apart. That is the
 * holder's call; the drill-down gives them the strikes to make it.
 *
 * Read-only.
 */
app.get('/api/long-options', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const start = (req.query.start || '2000-01-01').slice(0, 10)

    const bySym = {}
    databaseService.getRawOptionTrades(userId, brokerFilter).forEach(t => {
      const tc = (t.trans_code || '').toUpperCase()
      if (!['BTO', 'STC', 'OEXP', 'OEXC', 'OEXCS', 'OASGN'].includes(tc)) return
      if (String(t.trans_date || '') < start) return
      const parsed = parseOptionDescription(t.symbol)
      if (!parsed) return
      const b = bySym[t.symbol] || (bySym[t.symbol] = {
        symbol: t.symbol, ticker: parsed.ticker, type: parsed.type,
        strike: parsed.strike, expiry: `${parsed.year}-${parsed.month}-${parsed.day}`,
        bought: 0, paid: 0, closed: 0, proceeds: 0, expired: 0, exercised: 0,
        firstBuy: null, lastAction: null,
      })
      const n = Math.abs(t.contracts || 1)
      const amt = Math.abs(t.amount || 0)
      const d = String(t.trans_date || '').slice(0, 10)
      if (tc === 'BTO') {
        b.bought += n; b.paid += amt
        if (!b.firstBuy || d < b.firstBuy) b.firstBuy = d
      } else if (tc === 'STC') { b.closed += n; b.proceeds += amt }
      else if (tc === 'OEXP') b.expired += n
      else { b.exercised += n; b.proceeds += amt }
      if (!b.lastAction || d > b.lastAction) b.lastAction = d
    })

    const r2 = n => Math.round(n * 100) / 100
    // Only contracts actually bought — a short leg's settlement lands here
    // otherwise and would read as a long that cost nothing.
    const contracts = Object.values(bySym)
      .filter(b => b.bought > 0)
      .map(b => {
        const settled = b.closed + b.expired + b.exercised
        const perContract = b.bought > 0 ? b.paid / b.bought : 0
        return {
          ...b,
          paid: r2(b.paid), proceeds: r2(b.proceeds),
          stillOpen: Math.max(0, b.bought - settled),
          costOfSettled: r2(perContract * settled),
          // Realised only: what is still held has no outcome yet.
          net: r2(b.proceeds - perContract * settled),
          premiumLostToExpiry: r2(perContract * b.expired),
          outcome: b.expired > 0 && b.closed === 0 && b.exercised === 0 ? 'expired worthless'
            : b.exercised > 0 ? 'exercised'
            : b.closed > 0 && b.expired > 0 ? 'part closed, part expired'
            : b.closed > 0 ? 'closed'
            : 'open',
        }
      })

    const groups = {}
    contracts.forEach(c => {
      const key = `${c.ticker}|${c.type}`
      const g = groups[key] || (groups[key] = {
        ticker: c.ticker, type: c.type, contracts: 0, paid: 0, proceeds: 0,
        expiredContracts: 0, lostToExpiry: 0, net: 0, positions: 0, stillOpen: 0,
      })
      g.positions += 1
      g.contracts += c.bought
      g.paid += c.paid
      g.proceeds += c.proceeds
      g.expiredContracts += c.expired
      g.lostToExpiry += c.premiumLostToExpiry
      g.net += c.net
      g.stillOpen += c.stillOpen
    })

    const list = Object.values(groups).map(g => ({
      ...g, paid: r2(g.paid), proceeds: r2(g.proceeds),
      lostToExpiry: r2(g.lostToExpiry), net: r2(g.net),
      percentLostToExpiry: g.paid > 0 ? Math.round((g.lostToExpiry / g.paid) * 1000) / 10 : null,
    })).sort((a, b) => a.net - b.net)

    const sum = (arr, k) => r2(arr.reduce((s, x) => s + x[k], 0))
    const calls = list.filter(g => g.type === 'call')
    const puts = list.filter(g => g.type === 'put')
    res.json({
      start, broker: brokerFilter || 'all',
      totals: {
        calls: { paid: sum(calls, 'paid'), proceeds: sum(calls, 'proceeds'), net: sum(calls, 'net'), lostToExpiry: sum(calls, 'lostToExpiry') },
        puts:  { paid: sum(puts, 'paid'),  proceeds: sum(puts, 'proceeds'),  net: sum(puts, 'net'),  lostToExpiry: sum(puts, 'lostToExpiry') },
      },
      note: 'net counts only contracts that reached an outcome; anything still held is excluded. '
          + 'An expired contract is not necessarily a bad one — insurance never needed expires '
          + 'worthless by design. The strikes in the drill-down are what separate the two.',
      byTickerAndType: list,
      contracts: contracts.sort((a, b) => a.net - b.net),
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * GET /api/expirations?start=YYYY-MM-DD&broker=
 *
 * Every option that ended at expiry, with what it cost or kept, plus month and
 * ticker rollups for the drill-down.
 *
 * Built on RAW trades rather than getOptionTradesForYTD: that query groups by
 * (date, symbol, code, is_buy, amount) and reads `contracts` off one arbitrary
 * row per group instead of summing, which silently loses contracts — 15 of them
 * across this book. A screen about expiries should count every one.
 *
 * Direction is decided LONGS FIRST, matching getOpenOptionPositions ("an
 * expiring long is the common case"). The realized calculation still decides it
 * shorts-first, which is a known inconsistency; where the two disagree this
 * screen is the one that matches the position netting.
 */
app.get('/api/expirations', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const start = (req.query.start || '2000-01-01').slice(0, 10)
    const end = (req.query.end || '9999-12-31').slice(0, 10)

    const bySym = {}
    databaseService.getRawOptionTrades(userId, brokerFilter).forEach(t => {
      const tc = (t.trans_code || '').toUpperCase()
      if (!['BTO','STO','STC','BTC','OEXP','OASGN','OEXC','OEXCS'].includes(tc)) return
      const b = bySym[t.symbol] || (bySym[t.symbol] = {
        symbol: t.symbol, bto: 0, sto: 0, stc: 0, btc: 0,
        paid: 0, received: 0, settlements: [],
      })
      const n = Math.abs(t.contracts || 1)
      if (tc === 'BTO') { b.bto += n; b.paid += Math.abs(t.amount || 0) }
      else if (tc === 'STO') { b.sto += n; b.received += Math.abs(t.amount || 0) }
      else if (tc === 'STC') b.stc += n
      else if (tc === 'BTC') b.btc += n
      else b.settlements.push({ date: String(t.trans_date || '').slice(0, 10), code: tc, contracts: n })
    })

    const rows = []
    Object.values(bySym).forEach(b => {
      if (!b.settlements.length) return
      const parsed = parseOptionDescription(b.symbol)
      const totalSettled = b.settlements.reduce((s, x) => s + x.contracts, 0)
      // Longs first, remainder short — the same order the position netting uses.
      const settleLong = Math.min(totalSettled, Math.max(0, b.bto - b.stc))
      const settleShort = Math.min(totalSettled - settleLong, Math.max(0, b.sto - b.btc))
      const perLong = b.bto > 0 ? b.paid / b.bto : 0
      const perShort = b.sto > 0 ? b.received / b.sto : 0
      b.settlements.forEach(st => {
        if (st.date < start || st.date > end) return
        const share = totalSettled > 0 ? st.contracts / totalSettled : 0
        const longC = settleLong * share, shortC = settleShort * share
        // A worthless expiry loses the whole premium on a long and keeps the
        // whole premium on a short. An exercise or assignment turned into stock,
        // so its premium is not a loss and is reported separately.
        const worthless = st.code === 'OEXP'
        const pnl = worthless ? (shortC * perShort) - (longC * perLong) : 0
        rows.push({
          symbol: b.symbol,
          ticker: parsed?.ticker || null,
          type: parsed?.type || null,
          strike: parsed?.strike ?? null,
          expiry: parsed ? `${parsed.year}-${parsed.month}-${parsed.day}` : null,
          settledOn: st.date,
          outcome: worthless ? 'expired worthless' : ((st.code === 'OEXC' || st.code === 'OEXCS') ? 'exercised' : 'assigned'),
          side: longC >= shortC ? 'long' : 'short',
          contracts: Math.round((longC + shortC) * 100) / 100,
          premium: Math.round(((longC * perLong) + (shortC * perShort)) * 100) / 100,
          realized: Math.round(pnl * 100) / 100,
        })
      })
    })

    rows.sort((a, b) => (a.settledOn < b.settledOn ? 1 : a.settledOn > b.settledOn ? -1 : 0))
    const r2 = n => Math.round(n * 100) / 100
    const roll = (keyFn) => {
      const m = {}
      rows.forEach(r => {
        const k = keyFn(r); if (!k) return
        const e = m[k] || (m[k] = { key: k, contracts: 0, realized: 0, lostOnLongs: 0, keptOnShorts: 0, count: 0 })
        e.count += 1
        e.contracts += r.contracts
        e.realized += r.realized
        if (r.realized < 0) e.lostOnLongs += r.realized
        else e.keptOnShorts += r.realized
      })
      return Object.values(m).map(e => ({
        ...e, contracts: r2(e.contracts), realized: r2(e.realized),
        lostOnLongs: r2(e.lostOnLongs), keptOnShorts: r2(e.keptOnShorts),
      }))
    }

    const worthless = rows.filter(r => r.outcome === 'expired worthless')
    res.json({
      start, end, broker: brokerFilter || 'all',
      totals: {
        contracts: r2(rows.reduce((s, r) => s + r.contracts, 0)),
        realized: r2(rows.reduce((s, r) => s + r.realized, 0)),
        lostOnLongs: r2(worthless.filter(r => r.realized < 0).reduce((s, r) => s + r.realized, 0)),
        keptOnShorts: r2(worthless.filter(r => r.realized > 0).reduce((s, r) => s + r.realized, 0)),
        expiredWorthless: worthless.length,
        exercisedOrAssigned: rows.length - worthless.length,
      },
      byMonth: roll(r => (r.settledOn || '').slice(0, 7)).sort((a, b) => (a.key < b.key ? 1 : -1)),
      byTicker: roll(r => r.ticker).sort((a, b) => a.realized - b.realized),
      rows,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * GET /api/debug-expiry-losses?year=2026
 *
 * What the settlement change is actually made of, and whether the numbers it
 * runs on are trustworthy.
 *
 * Reports the same totals twice: once from the RAW trades and once from the
 * grouped query the P&L actually uses. getOptionTradesForYTD groups by
 * (date, symbol, code, is_buy, amount) and reads `contracts` off one arbitrary
 * row per group instead of summing — and every settlement has amount = 0, so a
 * day's expiries on one contract collapse into a single row. If `raw` and
 * `grouped` disagree, the realized figure is being computed on flattened data
 * and the drop in Options YTD is not simply the missing expiry losses.
 *
 * Read-only.
 */
app.get('/api/debug-expiry-losses', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const year = String(req.query.year || new Date().getFullYear())
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    // The Options YTD panel skips any trade before its start date
    // (`if (t.trans_date < effectiveStart) return`), so a settlement earlier than
    // that never books and must not be counted here either. Pass the same
    // startDate the panel is using.
    const start = (req.query.start || req.query.startDate || '2000-01-01').slice(0, 10)

    const tally = (rows) => {
      const bySym = {}
      rows.forEach(t => {
        const tc = (t.trans_code || '').toUpperCase()
        if (!['BTO','STO','STC','BTC','OEXP','OASGN','OEXC','OEXCS'].includes(tc)) return
        if (String(t.trans_date || '').slice(0, 4) > year) return
        const b = bySym[t.symbol] || (bySym[t.symbol] = {
          symbol: t.symbol, bto: 0, sto: 0, stc: 0, btc: 0, settled: 0,
          expired: 0, exercisedOrAssigned: 0,
          paid: 0, received: 0, settledYear: null, settleRows: 0,
        })
        const n = Math.abs(t.contracts || 1)
        if (tc === 'BTO') { b.bto += n; b.paid += Math.abs(t.amount || 0) }
        else if (tc === 'STO') { b.sto += n; b.received += Math.abs(t.amount || 0) }
        else if (tc === 'STC') b.stc += n
        else if (tc === 'BTC') b.btc += n
        else {
          // Only settlements on or after the panel's start date can book.
          if (String(t.trans_date || '') < start) return
          b.settled += n; b.settleRows += 1
          b.settledYear = String(t.trans_date || '').slice(0, 4)
          // Only OEXP is a worthless expiry. OEXC/OEXCS is an EXERCISE — the long turned
          // into stock, so its premium is not a loss — and OASGN is assignment.
          // Lumping all three together overstates what the settlement change can
          // possibly have cost.
          if (tc === 'OEXP') b.expired += n
          else b.exercisedOrAssigned += n
        }
      })
      const longs = [], shorts = []
      Object.values(bySym).forEach(b => {
        if (!b.settled || b.settledYear !== year) return
        // Longs first, remainder short — the same way getOpenOptionPositions decides.
        const settleLong = Math.min(b.settled, Math.max(0, b.bto - b.stc))
        const settleShort = Math.min(b.settled - settleLong, Math.max(0, b.sto - b.btc))
        if (settleLong > 0) {
          const perContract = b.bto > 0 ? b.paid / b.bto : 0
          // Split the long settlement between worthless expiry and exercise, in
          // the same proportion the contract's settlements were.
          const expShare = b.settled > 0 ? b.expired / b.settled : 1
          const expiredLong = settleLong * expShare
          longs.push({
            symbol: b.symbol, contracts: settleLong, settlementRows: b.settleRows,
            premiumPaid: Math.round(perContract * settleLong * 100) / 100,
            premiumLostToExpiry: Math.round(perContract * expiredLong * 100) / 100,
            exercised: b.exercisedOrAssigned > 0,
          })
        }
        if (settleShort > 0) shorts.push({
          symbol: b.symbol, contracts: settleShort,
          premiumKept: Math.round((b.sto > 0 ? b.received / b.sto : 0) * settleShort * 100) / 100,
        })
      })
      const sum = (a, k) => Math.round(a.reduce((s, r) => s + r[k], 0) * 100) / 100
      return {
        longsExpiredWorthless: {
          count: longs.length,
          contracts: longs.reduce((s, r) => s + r.contracts, 0),
          totalPremiumPaid: sum(longs, 'premiumPaid'),
          // The only part that is a real loss from a worthless expiry.
          totalLostToWorthlessExpiry: sum(longs, 'premiumLostToExpiry'),
          exercisedContracts: longs.filter(r => r.exercised).length,
        },
        shortsExpiredWorthless: { count: shorts.length, contracts: shorts.reduce((s, r) => s + r.contracts, 0), totalPremiumKept: sum(shorts, 'premiumKept') },
        _longs: longs,
      }
    }

    const raw = tally(databaseService.getRawOptionTrades(userId, brokerFilter))
    const groupedRows = databaseService.getOptionTradesForYTD(userId)
      .filter(t => !brokerFilter || (t.broker || 'robinhood') === brokerFilter)
    const grouped = tally(groupedRows)

    const rawLoss = raw.longsExpiredWorthless.totalPremiumPaid
    const grpLoss = grouped.longsExpiredWorthless.totalPremiumPaid
    res.json({
      year, start,
      startNote: start === '2000-01-01'
        ? 'No start given, so this counts every settlement ever. Pass ?start=2026-05-01 (the same startDate the Options YTD panel uses) for the comparable figure.'
        : `Only settlements on or after ${start} are counted, matching the panel.`,
      // What Options YTD should have dropped by, if the grouped data is sound.
      // Only worthless expiries are losses; exercises became stock.
      expectedDropFromLongExpiries: -grouped.longsExpiredWorthless.totalLostToWorthlessExpiry,
      upperBoundIfEveryLongSettlementWereWorthless: -grpLoss,
      raw: { longs: raw.longsExpiredWorthless, shorts: raw.shortsExpiredWorthless },
      grouped: { longs: grouped.longsExpiredWorthless, shorts: grouped.shortsExpiredWorthless },
      groupingDistortion: {
        premiumDifference: Math.round((rawLoss - grpLoss) * 100) / 100,
        contractsDifference: raw.longsExpiredWorthless.contracts - grouped.longsExpiredWorthless.contracts,
        verdict: Math.abs(rawLoss - grpLoss) < 1
          ? 'grouped matches raw — the drop is the real expiry losses'
          : 'grouped DISAGREES with raw — realized is computed on flattened rows, so the drop is not simply the missing losses',
      },
      biggestLongExpiries: raw._longs.sort((a, b) => b.premiumPaid - a.premiumPaid).slice(0, 40),
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

app.get('/api/debug-option-mark', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const polygonKey = process.env.POLYGON_API_KEY || ''
    if (!polygonKey) return res.json({ error: 'No POLYGON_API_KEY set on server' })
    const wanted = (req.query.symbol || '').toLowerCase()
    const contract = (req.query.contract || '').trim() // exact option description, bypasses the DB
    const allEntries = databaseService.getShortCallEntries(userId)
    // ?contract=... tests one exact contract directly (no dependence on short_call_entries)
    let entries
    if (contract) {
      entries = [{ symbol: contract }]
    } else {
      // Match on symbol OR ticker (the MRVL row may carry the ticker in either column)
      entries = wanted
        ? allEntries.filter(e => (e.symbol || '').toLowerCase().includes(wanted) || (e.ticker || '').toLowerCase().includes(wanted))
        : allEntries
    }
    // Always surface what's actually stored so we can see column contents
    const stored = allEntries.map(e => ({ symbol: e.symbol, ticker: e.ticker, contracts: e.contracts, premium: e.premium }))
    const out = []
    for (const entry of entries) {
      const polygonTicker = toPolygonTicker(entry.symbol)
      const parsed = parseOptionDescription(entry.symbol)
      const row = { symbol: entry.symbol, polygonTicker, undTicker: parsed?.ticker || null }
      if (!polygonTicker || !parsed) { row.error = 'could not parse / build polygon ticker'; out.push(row); continue }
      try {
        const url = `https://api.polygon.io/v3/snapshot/options/${parsed.ticker}/${polygonTicker}`
        const resp = await axios.get(url, { params: { apiKey: polygonKey }, timeout: 6000 })
        const snap = resp.data?.results
        if (!snap) { row.error = 'no results'; row.rawStatus = resp.data?.status || null; out.push(row); continue }
        // The /v3/quotes call the Close Now column depends on. Reported raw so a
        // blank column can be attributed: no entitlement, no quote for this
        // contract, or a quote with only one side.
        const q = await fetchOptionQuote(polygonTicker, polygonKey)
        row.quote = { bid: q.bid, ask: q.ask, mid: q.mid }
        row.quoteUsable = q.bid > 0 && q.ask > 0
        row.spread = (q.bid > 0 && q.ask > 0) ? Math.round((q.ask - q.bid) * 100) / 100 : null
        row.markIsToday = marketMarkIsToday(snap)

        const lt = snap.last_trade || {}
        const rawTs = lt.sip_timestamp ?? lt.t ?? 0
        const ltMs = rawTs ? (rawTs > 1e15 ? rawTs / 1e6 : rawTs) : 0
        row.last_quote = snap.last_quote
          ? { bid: snap.last_quote.bid, ask: snap.last_quote.ask, midpoint: snap.last_quote.midpoint }
          : null
        row.last_trade = { price: lt.price ?? null, sip_timestamp: rawTs, date: ltMs ? new Date(ltMs).toISOString() : null }
        row.day = snap.day ? { close: snap.day.close, volume: snap.day.volume, previous_close: snap.day.previous_close ?? null } : null
        row.computedMark = optionMarkFromSnapshot(snap)
        row.serverToday = new Date().toISOString().slice(0, 10)
        // Probe the dedicated previous-close aggregate — a reliable option EOD prior close
        // even when the snapshot's day.previous_close is absent on the delayed plan.
        try {
          const purl = `https://api.polygon.io/v2/aggs/ticker/${polygonTicker}/prev`
          const presp = await axios.get(purl, { params: { apiKey: polygonKey, adjusted: true }, timeout: 6000 })
          row.prevAgg = presp.data?.results?.[0] ? { close: presp.data.results[0].c, date: presp.data.results[0].t } : { status: presp.data?.status, count: presp.data?.resultsCount }
        } catch (e) { row.prevAgg = { error: e.response?.status ? `HTTP ${e.response.status}` : e.message } }
      } catch (e) {
        row.error = e.response?.status ? `HTTP ${e.response.status}` : e.message
        row.errorBody = e.response?.data || null
      }
      // Directly probe the dedicated options QUOTES endpoint — this tells us whether
      // the key is entitled to option quotes (the real bid/ask mid) at all, even if
      // the snapshot doesn't surface last_quote.
      try {
        const qurl = `https://api.polygon.io/v3/quotes/${polygonTicker}`
        const qresp = await axios.get(qurl, { params: { apiKey: polygonKey, limit: 1, order: 'desc', sort: 'timestamp' }, timeout: 6000 })
        const q0 = qresp.data?.results?.[0]
        row.quotesProbe = {
          status: qresp.data?.status || null,
          count: qresp.data?.results?.length || 0,
          sample: q0 ? { bid: q0.bid_price, ask: q0.ask_price, mid: (q0.bid_price && q0.ask_price) ? (q0.bid_price + q0.ask_price) / 2 : null, t: q0.sip_timestamp } : null
        }
      } catch (e) {
        row.quotesProbe = { error: e.response?.status ? `HTTP ${e.response.status}` : e.message, body: e.response?.data || null }
      }
      out.push(row)
    }
    res.json({ count: out.length, totalEntries: allEntries.length, stored, entries: out })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// Debug: per-entry breakdown of the YTD panel's open short-call P&L for a ticker,
// so we can see exactly which entries/prices sum to the "Open P&L" number.
// Usage: /api/debug-open-pnl?ticker=MRVL
app.get('/api/debug-open-pnl', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const polygonKey = process.env.POLYGON_API_KEY || ''
    const ticker = (req.query.ticker || '').toUpperCase()
    const shortEntries = databaseService.getShortCallEntries(userId)
    const openPositions = databaseService.getOpenOptionPositions(userId)
    const netShortBySymbol = {}
    openPositions.forEach(p => { netShortBySymbol[p.symbol] = p.net_short })
    const openShortSymbols = new Set(openPositions.filter(p => p.net_short > 0).map(p => p.symbol))
    let openEntries = shortEntries.filter(e => openShortSymbols.has(e.symbol))
    // Allocated before the ticker filter, so narrowing to one underlying can't
    // change the sizing — this endpoint exists to explain the real number.
    const openContractsByEntry = allocateOpenShortContracts(
      openEntries, openShortSymbols, netShortBySymbol)
    if (ticker) openEntries = openEntries.filter(e => (e.ticker || '').toUpperCase() === ticker)
    const rows = []
    let total = 0
    for (const entry of openEntries) {
      const polyTicker = toPolygonTicker(entry.symbol)
      const parsed = parseOptionDescription(entry.symbol)
      const entryContracts = entry.contracts || 1
      const alloc = openContractsByEntry[entry.id]
      const effContracts = alloc != null ? alloc : entryContracts
      const shares = effContracts * 100
      const premiumPerShare = entryContracts > 0 ? entry.premium / (entryContracts * 100) : entry.premium
      let price = null, source = null
      if (polyTicker && parsed && polygonKey) {
        const qMid = await fetchOptionQuoteMid(polyTicker, polygonKey)
        if (qMid > 0) { price = qMid; source = 'quote' }
        else {
          let underlying = 0, close = 0
          try {
            const url = `https://api.polygon.io/v3/snapshot/options/${parsed.ticker}/${polyTicker}`
            const resp = await axios.get(url, { params: { apiKey: polygonKey }, timeout: 6000 })
            const snap = resp.data?.results
            if (snap) { underlying = snap.underlying_asset?.price || 0; close = staleOptionMark(snap) }
          } catch { /* ignore */ }
          if (!(underlying > 0)) {
            try { const f = await priceService.fetchPrices([parsed.ticker]); if (f[parsed.ticker] > 0) underlying = f[parsed.ticker] } catch { /* leave */ }
          }
          const model = modelOptionMark(entry, parsed, underlying)
          if (model > 0) { price = model; source = 'model' }
          else if (close > 0) { price = close; source = 'close' }
        }
      }
      const contribution = price != null ? (premiumPerShare - price) * shares : null
      if (contribution != null) total += contribution
      rows.push({
        symbol: entry.symbol,
        entryContracts: entry.contracts,
        actualOpenContracts: netShortBySymbol[entry.symbol] ?? null, // from trades (net STO-BTC)
        saleDate: String(entry.sale_date || '').slice(0, 10),
        premiumTotal: Math.round((entry.premium || 0) * 100) / 100,
        premiumPerShare: Math.round(premiumPerShare * 100) / 100,
        currentPrice: price != null ? Math.round(price * 100) / 100 : null,
        source,
        openPnL: contribution != null ? Math.round(contribution * 100) / 100 : null
      })
    }
    res.json({ ticker, openCount: rows.length, totalOpenPnL: Math.round(total * 100) / 100, rows })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// Debug: show raw stock trades from DB so we can diagnose position query issues
/**
 * GET /api/debug-wash-plan?year=2026[&ticker=HOOD] — the Tax tab's wash-sale
 * planner over the rows the database holds (same token as debug-tax-check).
 * With ticker, adds that name's sale pieces and the open lots carrying a loss.
 */
app.get('/api/debug-wash-plan', async (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  try {
    const { buildWashPlan, computeWashSales } = await import('../src/utils/washPlanner.js')
    const year = Number(req.query.year) || new Date().getFullYear()
    const owner = user.username ? user.userId : orderFlowOwner()
    const trades = databaseService.getAllTradesForUser(owner)
    const plan = buildWashPlan(trades, year)
    const tk = String(req.query.ticker || '').toUpperCase()
    let detail = null
    if (tk) {
      const { sales, openLots } = computeWashSales(trades.filter(t => !t.isOption && String(t.symbol).toUpperCase() === tk))
      detail = {
        sales: sales.filter(s => s.sellDate.getFullYear() >= year - 0).map(s => ({
          sold: s.sellDate.toISOString().slice(0, 10), qty: s.quantity, raw: s.rawGain, adjIn: s.adjIn,
          gain: s.gain, washed: s.disallowed, counted: s.allowed,
          repl: s.replacements.map(r => `${r.date.toISOString().slice(0, 10)}x${r.quantity}=${r.amount}`).join(' '),
        })),
        openLots,
      }
    }
    res.json({ year, totals: plan.totals, rows: plan.rows, detail })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * GET /api/debug-tax-check?year=2026 — the Tax tab's own arithmetic, server-side.
 *
 * The panel computes this in the browser from the trades it was handed, so when
 * it disagrees with a fresh CSV of the same account by twenty thousand dollars,
 * there is no way to tell whether the math differs or the rows do. This runs the
 * SAME functions the panel uses over the rows the database actually holds, so
 * the two can be compared ticker by ticker instead of argued about.
 */
app.get('/api/debug-tax-check', async (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  try {
    const { buildTaxBase, summarizeTaxYear, summarizeBySymbol } =
      await import('../src/utils/taxCalculator.js')
    const year = Number(req.query.year) || new Date().getFullYear()
    const owner = user.username ? user.userId : orderFlowOwner()
    const trades = databaseService.getAllTradesForUser(owner)
    const summary = summarizeTaxYear(buildTaxBase(trades, []), year)
    const sum = (rows) => Math.round(rows.reduce((a, r) => a + (r.gain || 0), 0) * 100) / 100
    res.json({
      year,
      tradesFed: trades.length,
      stockRows: trades.filter(t => !t.isOption).length,
      optionRows: trades.filter(t => t.isOption).length,
      shortTermGain: summary.shortTermGain,
      longTermGain: summary.longTermGain,
      stockRealized: sum(summary.stockRealized),
      optionsRealized: sum(summary.optionsRealized),
      shortTermCount: summary.shortTermCount,
      unreconciled: summary.unreconciled.length,
      unreconciledProceeds: summary.unreconciledProceeds,
      washSaleDisallowed: summary.washSaleDisallowed,
      byTicker: summarizeBySymbol(summary).slice(0, 25),
      // ?ticker=RDDT adds the records behind one name. A per-ticker total that
      // disagrees with a broker's own figure is only arguable contract by
      // contract: which legs were counted, what they netted, and when the
      // engine decided the contract closed.
      detail: (() => {
        const tk = String(req.query.ticker || '').toUpperCase()
        if (!tk) return null
        const under = (s) => (/^([A-Z.]+)\b/.exec(String(s).toUpperCase()) || [, ''])[1]
        const opts = summary.optionsRealized
          .filter(r => under(r.symbol) === tk)
          .sort((a, b) => Math.abs(b.gain) - Math.abs(a.gain))
          .slice(0, 60)
          .map(r => ({
            contract: r.symbol, gain: r.gain, proceeds: r.proceeds, costBasis: r.costBasis,
            opened: r.buyDate?.toISOString?.().slice(0, 10), closed: r.sellDate?.toISOString?.().slice(0, 10),
            holdingDays: r.holdingDays,
          }))
        const legs = trades
          .filter(t => t.isOption && under(t.symbol) === tk)
          .map(t => ({ d: String(t.date).slice(0, 10), code: t.transCode, contract: t.symbol, amount: t.amount, contracts: t.contracts }))
        // Contracts counted with only one side. computeOptionsRealized books a
        // contract the moment it has an expiry, so one whose opening buy is not
        // in the table -- the data starts 2025-06-23, the trading did not --
        // reads as pure profit. Stock guards against exactly this with
        // `unreconciled`; options have no such guard, and this is where that
        // shows up.
        const all = summary.optionsRealized.filter(r => under(r.symbol) === tk)
        const noCost = all.filter(r => !(r.costBasis > 0))
        const noProceeds = all.filter(r => !(r.proceeds > 0))
        const sum = (rows) => Math.round(rows.reduce((a, r) => a + r.gain, 0) * 100) / 100
        // ?contract=<exact symbol> returns the raw legs behind one contract.
        // Two runs of the same code over the same account disagreeing on a
        // single contract's gain can only be settled by the rows themselves:
        // which legs the table holds, and what each one is worth.
        const wanted = String(req.query.contract || '')
        const contractLegs = wanted
          ? trades.filter(t => t.isOption && t.symbol === wanted)
              .map(t => ({ date: String(t.date).slice(0, 10), code: t.transCode,
                           amount: t.amount, contracts: t.contracts, isBuy: t.isBuy }))
          : null
        // Every distinct option symbol string for this ticker. Legs grouping
        // wrongly show up here as a count that disagrees with the contracts.
        const distinct = [...new Set(trades.filter(t => t.isOption && under(t.symbol) === tk).map(t => t.symbol))]
        return {
          ticker: tk,
          optionTotal: sum(all),
          contractsCounted: all.length,
          distinctSymbols: distinct.length,
          contractLegs,
          // Symbols the engine never counted: they have one side and no expiry,
          // or their last trade falls in another year.
          uncounted: distinct.filter(sym => !all.some(r => r.symbol === sym)).slice(0, 40),
          oneSided: {
            proceedsOnly: { n: noCost.length, gain: sum(noCost) },
            costOnly: { n: noProceeds.length, gain: sum(noProceeds) },
          },
          optionContracts: opts,
          optionLegRows: legs.length,
          optionLegCodes: legs.reduce((a, l) => { a[l.code] = (a[l.code] || 0) + 1; return a }, {}),
          stockLots: summary.stockRealized.filter(r => r.symbol === tk).length,
        }
      })(),
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** GET /api/debug-dupes — the duplicate groups, and what removing them would delete. */
app.get('/api/debug-dupes', (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  const owner = user.username ? user.userId : orderFlowOwner()
  res.json(databaseService.duplicateTradesPreview(owner, Number(req.query.limit) || 200))
})

/**
 * POST /api/debug-dupes/clean — remove the excess copies, after backing up.
 *
 * Deliberately awkward: it deletes rows from the only copy of a trading
 * history, on a volume that holds one file. The body must say so explicitly,
 * and the database is backed up beside itself before a row is touched.
 */
app.post('/api/debug-dupes/clean', (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  if (req.body?.confirm !== 'DELETE DUPLICATES') {
    return res.status(400).json({ error: 'Send { "confirm": "DELETE DUPLICATES" } to proceed' })
  }
  const owner = user.username ? user.userId : orderFlowOwner()
  res.json(databaseService.removeDuplicateTrades(owner))
})

/**
 * GET /api/debug-trade-sources — what the trades table actually holds.
 *
 * Counts per broker and per upload, plus identical rows. A tax figure computed
 * from these rows can only be checked against the rows themselves: when the
 * panel and a fresh CSV export disagree by twenty thousand dollars, the first
 * question is whether the table holds trades the export does not.
 */
// Readable with the recorder's token as well as a browser session: it returns
// counts, and the diagnosis stalls badly when every question about what the
// table holds has to be relayed by hand.
app.get('/api/debug-trade-sources', (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  try {
    res.json(databaseService.tradeSources(user.username ? user.userId : orderFlowOwner()))
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

app.get('/api/debug-stock-trades', requireAuth, (req, res) => {
  try {
    const userId = req.user.userId
    const rows = databaseService.getRawStockTrades(userId)
    res.json({ success: true, userId, rows })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// Stock avg cost overrides — permanent per-user storage for manual cost basis corrections
app.get('/api/stock-cost-overrides', requireAuth, (req, res) => {
  try {
    const userId = req.user.userId
    const broker = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    res.json({ success: true, overrides: databaseService.getCostOverrides(userId, broker) })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

const resolveCostOverrideBroker = (userId, symbol, broker) => {
  if (broker && broker !== 'all') return { broker }
  const holding = databaseService.brokersHoldingStock(userId, symbol)
  if (holding.length === 1) return { broker: holding[0] }
  return {
    error: holding.length > 1
      ? `${String(symbol).toUpperCase()} is held at ${holding.join(' and ')}. Pick that broker's tab to edit its cost.`
      : `No shares of ${String(symbol).toUpperCase()} found in imported trades, so there is no position to set a cost on.`,
  }
}

app.put('/api/stock-cost-overrides/:symbol', requireAuth, (req, res) => {
  try {
    const userId = req.user.userId
    const symbol = req.params.symbol.toUpperCase()
    const avgCost = parseFloat(req.body.avgCost)
    if (!avgCost || avgCost <= 0) return res.status(400).json({ success: false, error: 'Invalid avgCost' })
    // An override belongs to one broker's lot. From the merged view it goes to
    // the broker holding the shares when only one does; with shares at two
    // brokers there is no single target, so refuse rather than guess.
    const broker = resolveCostOverrideBroker(userId, symbol, req.body.broker || req.query.broker)
    if (broker.error) return res.status(400).json({ success: false, error: broker.error })
    databaseService.setCostOverride(userId, symbol, avgCost, broker.broker)
    res.json({ success: true, broker: broker.broker })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

app.delete('/api/stock-cost-overrides/:symbol', requireAuth, (req, res) => {
  try {
    const userId = req.user.userId
    const broker = resolveCostOverrideBroker(userId, req.params.symbol, req.body?.broker || req.query.broker)
    if (broker.error) return res.status(400).json({ success: false, error: broker.error })
    databaseService.deleteCostOverride(userId, req.params.symbol, broker.broker)
    res.json({ success: true })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

// Get fresh current prices for multiple symbols (bypasses cache)
// GET /api/recent-buys?broker=&n=3 -- each name's latest stock buys and what
// became of them (see getStockBuyLots), plus every lot still open, priced now.
app.get('/api/recent-buys', requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const n = Math.min(Math.max(parseInt(req.query.n) || 3, 1), 20)
    const lots = databaseService.getStockBuyLots(userId, { broker: brokerFilter })
    const symbols = Object.keys(lots).filter(s => /^[A-Z.]{1,6}$/.test(s))
    // Which buys are marked as short-term trades, for the Trade switch.
    const tradeKeys = databaseService.getStockTradeKeys(userId)
    const isTradeId = (() => {
      if (!tradeKeys.size) return () => false
      const q = getDatabase().prepare(`SELECT id, symbol, trans_date, COALESCE(quantity,0) AS qty, ABS(COALESCE(amount,0)) AS amt FROM trades WHERE id = ?`)
      return (id) => { const r = q.get(id); return !!r && tradeKeys.has(databaseService.stockTradeKey(r)) }
    })()
    let prices = {}
    try { prices = await priceService.fetchPrices(symbols.filter(s => lots[s].position > 0)) } catch (e) { /* priced below from the cache */ }
    const cached = priceService.getCurrentPrices()
    const tickers = symbols.map(sym => {
      const m = overnightMark(userId, sym) || overnightMark(orderFlowOwner(), sym)
      const price = m ? m.last : (prices[sym] > 0 ? prices[sym] : (cached[sym] > 0 ? cached[sym] : null))
      const all = lots[sym].lots
      return {
        symbol: sym,
        position: lots[sym].position,
        price,
        lastBuy: all.length ? all[all.length - 1].date : null,
        recent: all.slice(-n).reverse().map(l => ({ ...l, trade: isTradeId(l.id) })),
        open: all.filter(l => l.left > 0).reverse(),
      }
    }).filter(t => t.recent.length)
    res.json({ success: true, tickers })
  } catch (e) {
    console.error('Error in /api/recent-buys:', e.message)
    res.status(500).json({ success: false, error: e.message })
  }
})

/**
 * GET /api/prices-on-date?date=YYYY-MM-DD&symbols=A,B
 * Close on that date for each symbol (the last session on or before it), for
 * the Options YTD panel's "Price N ago" column. Older dates come from the DB
 * cache, so after the first look this is cheap.
 */
/**
 * Every stored trade and dividend/interest row for the Tax tab, which needs the
 * whole history and must not depend on whichever slice the page happens to
 * hold. Fed from page state it once calculated a year from a single import's
 * rows: $2,806 of proceeds for 2026, PLTR's realized reading 0, most tickers
 * missing.
 */
/**
 * GET /api/stock-addons?ticker=MRVL — share buys the user marked as trades,
 * matched among themselves (newest first): open lots and closed trades with
 * their own P&L. The same split that realized and cost use, so the popup and
 * the panel can't disagree.
 */
app.get('/api/stock-addons', requireAuth, (req, res) => {
  try {
    const ticker = String(req.query.ticker || '').toUpperCase()
    if (!/^[A-Z0-9.-]{1,10}$/.test(ticker)) return res.status(400).json({ success: false, error: 'ticker required' })
    const broker = req.query.broker && req.query.broker !== 'all' ? String(req.query.broker) : null
    const rows = getDatabase().prepare(`
      SELECT id, symbol, trans_date, is_buy, COALESCE(quantity,0) AS qty, ABS(COALESCE(amount,0)) AS amt
      FROM trades
      WHERE (is_option = 0 OR is_option IS NULL) AND user_id = ? AND symbol = ?
        ${broker ? "AND COALESCE(broker,'robinhood') = ?" : ''}
      ORDER BY trans_date ASC, id ASC
    `).all(...[req.user.userId, ticker, ...(broker ? [broker] : [])])
    const t = databaseService.splitStockTrades(req.user.userId, rows).trades[ticker] || { open: [], closed: [] }
    const r2 = n => Math.round(n * 100) / 100
    res.json({ success: true, ticker,
      open: t.open.map(l => ({ date: l.date, qty: r2(l.qty), price: r2(l.price) })),
      closed: t.closed.map(c => ({ buyDate: c.buyDate, sellDate: c.sellDate, qty: r2(c.qty),
        buyPrice: r2(c.buyPrice), sellPrice: r2(c.sellPrice), pnl: r2(c.pnl) })) })
  } catch (e) {
    console.error('stock-addons failed:', e)
    res.status(500).json({ success: false, error: e.message })
  }
})

/**
 * POST /api/stock-trade-tags { tradeId, trade: true|false } — mark a share buy
 * as a short-term trade (kept apart from the core) or put it back in the core.
 */
app.post('/api/stock-trade-tags', requireAuth, (req, res) => {
  try {
    const id = parseInt(req.body?.tradeId)
    const row = getDatabase().prepare(`SELECT id, symbol, trans_date, is_buy, COALESCE(quantity,0) AS qty, ABS(COALESCE(amount,0)) AS amt
      FROM trades WHERE id = ? AND user_id = ? AND (is_option = 0 OR is_option IS NULL)`).get(id, req.user.userId)
    if (!row || row.is_buy !== 1) return res.status(404).json({ success: false, error: 'No such share buy' })
    databaseService.setStockTradeTag(req.user.userId, databaseService.stockTradeKey(row), !!req.body?.trade)
    res.json({ success: true, tradeId: id, trade: !!req.body?.trade })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

app.get('/api/tax/history', requireAuth, (req, res) => {
  try {
    const broker = req.query.broker && req.query.broker !== 'all' ? String(req.query.broker) : null
    const mine = (r) => !broker || (r.broker || 'robinhood') === broker
    const trades = databaseService.getAllTradesForUser(req.user.userId).filter(mine)
    const dividendsAndInterest = (databaseService.getDividendsAndInterestForUser(req.user.userId) || []).filter(mine)
    res.json({ success: true, trades, dividendsAndInterest })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

/**
 * 401k statements. The browser extracts the PDF's text (pdf.js) and posts it;
 * the PDF itself is never uploaded or stored, only the parsed numbers.
 */
app.post('/api/retirement/statement', requireAuth, (req, res) => {
  try {
    const parsed = parseRetirementStatement(req.body?.text)
    databaseService.saveRetirementStatement(req.user.userId, parsed)
    res.json({ success: true, plan: parsed.plan, periodEnd: parsed.periodEnd,
      funds: parsed.holdings.length, ending: parsed.summary.ending })
  } catch (e) {
    res.status(400).json({ success: false, error: e.message })
  }
})

/**
 * A stand-in's daily DIVIDEND-ADJUSTED closes, oldest first, with today's bar
 * (an ETF's live price during the session; a mutual fund's last NAV).
 *
 * Adjusted, not raw: plan trusts reinvest their income inside the unit price,
 * so the comparable series is total return. Raw closes put SPY at +8.3% over
 * 2026 against the S&P trust's +9.2% -- the dividends -- and a mutual-fund
 * twin's December capital-gains payout would read as a drop in the fund.
 * One request per symbol, made one at a time; cached ten minutes.
 */
const adjSeriesCache = new Map()
async function adjSeries(sym) {
  const hit = adjSeriesCache.get(sym)
  if (hit && Date.now() - hit.at < 10 * 60e3) return hit.series
  const r = await axios.get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}`, {
    params: { range: '5y', interval: '1d', events: 'div,split' }, timeout: 12000,
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
  })
  const res0 = r.data?.chart?.result?.[0]
  const ts = res0?.timestamp || []
  const adj = res0?.indicators?.adjclose?.[0]?.adjclose || res0?.indicators?.quote?.[0]?.close || []
  const series = ts.map((t, i) => ({ d: new Date(t * 1000).toISOString().slice(0, 10), v: adj[i] })).filter(p => p.v > 0)
  if (series.length) adjSeriesCache.set(sym, { at: Date.now(), series })
  return series
}
const adjAt = (series, day) => { let v = null; for (const p of series) { if (p.d <= day) v = p.v; else break } return v }

/**
 * The latest statement per plan, with an estimate of where each fund stands
 * now. Plan funds have no public price between statements, so each moves with
 * a stand-in (proxyFor: the fund's public mutual-fund twin where one exists,
 * else a style ETF) from the statement date to now. `track` is the honesty
 * check: the fund's own price change over the statement period next to its
 * stand-in's total return over the same dates.
 */
app.get('/api/retirement', requireAuth, async (req, res) => {
  try {
    const statements = databaseService.getLatestRetirementStatements(req.user.userId)
    const dayBefore = (d) => new Date(Date.parse(`${d}T12:00:00Z`) - 864e5).toISOString().slice(0, 10)
    const syms = [...new Set(statements.flatMap(s => s.holdings.map(h => proxyFor(h.name)).filter(Boolean)))]
    const daily = syms.length ? await priceService.fetchDailyChange(syms) : {}
    // One at a time: a burst of these got some dropped by Yahoo, which left a
    // fund with no estimate.
    const series = {}
    for (const sym of syms) {
      try { series[sym] = await adjSeries(sym) } catch { series[sym] = [] }
    }
    const out = statements.map(s => {
      let estTotal = 0, estDay = 0, estimated = 0
      const holdings = s.holdings.map(h => {
        const proxy = proxyFor(h.name)
        const q = proxy ? daily[proxy] : null
        const ser = proxy ? series[proxy] || [] : []
        const atEnd = adjAt(ser, s.periodEnd)
        const atStart = adjAt(ser, dayBefore(s.periodStart))
        const now = ser.length ? ser[ser.length - 1].v : null
        let estValue = h.value, dayChange = 0
        if (proxy && now > 0 && atEnd > 0 && h.value > 0) {
          estValue = h.value * now / atEnd
          dayChange = q?.current > 0 && q.prevClose > 0 ? estValue * (1 - q.prevClose / q.current) : 0
          estimated++
        }
        estTotal += estValue; estDay += dayChange
        return {
          ...h, proxy, twin: isFundTwin(proxy), estValue: Math.round(estValue * 100) / 100, estDay: Math.round(dayChange * 100) / 100,
          estDayPct: proxy && q ? q.pct : 0, sinceStatementPct: atEnd > 0 && now > 0 ? (now / atEnd - 1) * 100 : null,
          track: h.priceStart > 0 && h.price > 0 && atStart > 0 && atEnd > 0
            ? { fund: (h.price / h.priceStart - 1) * 100, proxy: (atEnd / atStart - 1) * 100 } : null,
        }
      })
      return { ...s, holdings, estTotal: Math.round(estTotal * 100) / 100, estDay: Math.round(estDay * 100) / 100, estimated }
    })
    res.json({ success: true, statements: out })
  } catch (e) {
    console.error('retirement:', e)
    res.status(500).json({ success: false, error: e.message })
  }
})

app.get('/api/prices-on-date', requireAuth, async (req, res) => {
  try {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : null
    if (!date) return res.status(400).json({ success: false, error: 'date=YYYY-MM-DD required' })
    const symbols = [...new Set((req.query.symbols || '').split(',').map(s => s.trim().toUpperCase()).filter(s => /^[A-Z0-9.\-]{1,10}$/.test(s)))].slice(0, 200)
    const prices = symbols.length ? await priceService.getPricesForDate(symbols, date) : {}
    res.json({ success: true, date, prices })
  } catch (error) {
    console.error('Error in /api/prices-on-date:', error.message)
    res.status(500).json({ success: false, error: error.message })
  }
})

app.get('/api/current-prices', requireAuth, async (req, res) => {
  try {
    const symbols = (req.query.symbols || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    if (symbols.length === 0) return res.json({ success: true, prices: {} })

    // Force fresh fetch from Yahoo Finance bulk quote endpoint (bypasses 4-min cache)
    const prices = await priceService.fetchPrices(symbols)
    // Same override as the positions endpoint: the recorder's IBKR mark is a
    // live print, the service's number is a cache that stopped at the close.
    // The previous close is left alone -- it is the comparison, not the price.
    for (const sym of symbols) {
      const m = overnightMark(req.user.userId, sym) || overnightMark(orderFlowOwner(), sym)
      if (m) prices[sym] = m.last
    }
    const previousClose = priceService.getPreviousClose(symbols)
    const nonZero = Object.values(prices).filter(p => p > 0).length
    console.log(`/api/current-prices: fetched ${nonZero}/${symbols.length} prices`)
    res.json({ success: true, prices, previousClose })
  } catch (error) {
    console.error('Error in /api/current-prices:', error.message)
    res.status(500).json({ success: false, error: error.message })
  }
})

// Get technical indicators + intraday data for a symbol
app.get('/api/stock-indicators/:symbol', requireAuth, async (req, res) => {
  try {
    const { symbol } = req.params.toUpperCase ? req : { symbol: req.params.symbol.toUpperCase() }
    const sym = req.params.symbol.toUpperCase()

    const [hist, intraday] = await Promise.all([
      priceService.fetchHistoricalPrices(sym, '3mo', '1d'),
      priceService.fetchIntradayData(sym)
    ])

    const closes = hist.map(d => d.close).filter(Boolean)
    const dailyHighs = hist.map(d => d.high).filter(Boolean)
    const dailyLows = hist.map(d => d.low).filter(Boolean)
    const rsi = closes.length >= 15 ? Math.round(calculateRSI(closes) * 10) / 10 : null
    const ema9 = closes.length >= 9 ? Math.round(calculateEMA(closes, 9) * 100) / 100 : null
    const ema21 = closes.length >= 21 ? Math.round(calculateEMA(closes, 21) * 100) / 100 : null
    const stoch = calculateStochastic(dailyHighs, dailyLows, closes)
    const currentPrice = closes[closes.length - 1] || null

    const highs = intraday.map(b => b.high).filter(Boolean)
    const lows = intraday.map(b => b.low).filter(Boolean)
    const dayHigh = highs.length ? Math.max(...highs) : null
    const dayLow = lows.length ? Math.min(...lows) : null
    const currentVwap = intraday.length ? intraday[intraday.length - 1].vwap : null

    res.json({ success: true, symbol: sym, rsi, ema9, ema21, stoch, currentPrice, intraday, dayHigh, dayLow, currentVwap })
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})

// Net volume: aggregated OHLCV candles with buy/sell pressure proxy
// Uses sign(close - open) × volume as a per-candle net-volume approximation.
app.get('/api/net-volume/:symbol', requireAuth, async (req, res) => {
  try {
    const sym = req.params.symbol.toUpperCase()
    const tfHours = Math.max(1, Math.min(24, parseInt(req.query.tf) || 4))
    const candleCount = Math.max(3, Math.min(50, parseInt(req.query.candles) || 12))

    // Daily TF uses daily bars; sub-day TF uses 1H bars then aggregates
    const interval = tfHours >= 24 ? '1d' : '1h'
    // Each trading day yields ~6.5h / tfHours blocks. Fetch 2× needed days as buffer.
    const blocksPerDay = tfHours >= 24 ? 1 : Math.max(1, 6.5 / tfHours)
    const daysNeeded = Math.ceil((candleCount / blocksPerDay) * 2) + 5
    const range = tfHours >= 24
      ? `${Math.min(daysNeeded * 2, 200)}d`
      : `${Math.min(daysNeeded, 59)}d`   // Yahoo Finance caps hourly at 60d

    const bars = await priceService.fetchHistoricalPrices(sym, range, interval)
    if (!bars || bars.length === 0) {
      return res.json({ success: true, candles: [], symbol: sym, tfHours, candleCount, totalNetVolume: 0 })
    }

    // Aggregate 1H bars into tfHours-size blocks keyed by floor(ts / blockMs)
    const blockMs = tfHours * 3600 * 1000
    const blockMap = new Map()
    const blockOrder = []

    bars.forEach(bar => {
      if (bar.close == null) return
      const key = Math.floor(bar.timestamp / blockMs)
      if (!blockMap.has(key)) {
        blockMap.set(key, {
          time: bar.timestamp,
          open: bar.open ?? bar.close,
          high: bar.high ?? bar.close,
          low: bar.low ?? bar.close,
          close: bar.close,
          volume: bar.volume || 0
        })
        blockOrder.push(key)
      } else {
        const b = blockMap.get(key)
        if (bar.high != null) b.high = Math.max(b.high, bar.high)
        if (bar.low != null) b.low = Math.min(b.low, bar.low)
        b.close = bar.close
        b.volume += bar.volume || 0
      }
    })

    const candles = blockOrder.map(key => {
      const b = blockMap.get(key)
      const dir = b.close > b.open ? 1 : b.close < b.open ? -1 : 0
      const netVolume = dir * b.volume
      const dt = new Date(b.time)
      const label = tfHours >= 24
        ? dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' })
        : dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' }) + ' ' +
          dt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/New_York' })
      return { ...b, netVolume, label }
    })

    const result = candles.slice(-candleCount)
    const totalNetVolume = result.reduce((s, c) => s + c.netVolume, 0)

    res.json({ success: true, symbol: sym, tfHours, candleCount, candles: result, totalNetVolume })
  } catch (error) {
    console.error('net-volume error:', error.message)
    res.status(500).json({ success: false, error: error.message })
  }
})

// Pre-move volume analysis: detect significant moves and characterize volume in the preceding N bars
app.get('/api/pre-move-volume/:symbol', requireAuth, async (req, res) => {
  try {
    const sym = req.params.symbol.toUpperCase()
    const tf = req.query.tf || '1d'              // '4h' | '1d'
    const period = req.query.period || '1y'      // '1y' | '2y' | '5y'
    const singleThreshold = Math.abs(parseFloat(req.query.single) || 3)
    const multiThreshold = Math.abs(parseFloat(req.query.multi) || 5)
    const lookAhead = Math.min(20, Math.max(1, parseInt(req.query.ahead) || 5))
    const lookBack = Math.min(20, Math.max(3, parseInt(req.query.back) || 10))
    const volMultiple = parseFloat(req.query.volX) || 1.5
    const direction = req.query.dir || 'both'    // 'both' | 'up' | 'down'
    const singleOn = req.query.single_on !== 'false'
    const multiOn = req.query.multi_on !== 'false'

    let rawBars
    if (tf === '4h') {
      const range = period === '2y' ? '730d' : '365d'
      const hourBars = await priceService.fetchHistoricalPrices(sym, range, '1h')
      const blockMs = 4 * 3600 * 1000
      const blockMap = new Map()
      const blockOrder = []
      ;(hourBars || []).forEach(bar => {
        if (bar.close == null) return
        const key = Math.floor(bar.timestamp / blockMs)
        if (!blockMap.has(key)) {
          blockMap.set(key, { timestamp: key * blockMs, open: bar.open ?? bar.close, high: bar.high ?? bar.close, low: bar.low ?? bar.close, close: bar.close, volume: bar.volume || 0 })
          blockOrder.push(key)
        } else {
          const b = blockMap.get(key)
          if (bar.high != null) b.high = Math.max(b.high, bar.high)
          if (bar.low != null) b.low = Math.min(b.low, bar.low)
          b.close = bar.close
          b.volume += bar.volume || 0
        }
      })
      rawBars = blockOrder.map(k => blockMap.get(k))
    } else {
      const rangeMap = { '1y': '1y', '2y': '2y', '5y': '5y' }
      rawBars = await priceService.fetchHistoricalPrices(sym, rangeMap[period] || '1y', '1d')
    }

    if (!rawBars || rawBars.length < lookBack + lookAhead + 10) {
      return res.json({ success: false, error: 'Insufficient data for the requested period' })
    }

    // Rolling 20-bar average volume centered before each bar
    const rollingAvgVol = (i) => {
      const start = Math.max(0, i - 20)
      const slice = rawBars.slice(start, i)
      if (slice.length === 0) return rawBars[i].volume || 1
      return slice.reduce((s, b) => s + (b.volume || 0), 0) / slice.length
    }

    // Pre-compute moving average arrays (each entry is the MA ending at that bar index)
    const buildMA = (period) => {
      const out = new Array(rawBars.length).fill(null)
      let sum = 0
      for (let k = 0; k < rawBars.length; k++) {
        sum += rawBars[k].close || 0
        if (k >= period) sum -= rawBars[k - period].close || 0
        if (k >= period - 1) out[k] = sum / period
      }
      return out
    }
    const ma20 = buildMA(20)
    const ma50 = buildMA(50)
    const ma200 = buildMA(200)

    const getTrend = (i) => {
      const p = rawBars[i].close
      const m50 = ma50[i]
      const m200 = ma200[i]
      if (!m50) return { trend: 'unknown', ma50: null, ma200: null, ma50Slope: null }

      // 10-bar slope of MA50 (percentage)
      const m50_prev = i >= 10 ? ma50[i - 10] : null
      const slope = m50_prev ? parseFloat(((m50 - m50_prev) / m50_prev * 100).toFixed(3)) : null

      let trend
      if (m200) {
        if (p > m50 && m50 > m200 && slope > 0)       trend = 'uptrend'
        else if (p < m50 && m50 < m200 && slope < 0)  trend = 'downtrend'
        else if (p > m50 && m50 > m200)                trend = 'up_mixed'
        else if (p < m50 && m50 < m200)                trend = 'down_mixed'
        else                                            trend = 'neutral'
      } else {
        // Not enough data for MA200 (less than 200 bars in history)
        if (p > m50 && slope > 0)       trend = 'uptrend'
        else if (p < m50 && slope < 0)  trend = 'downtrend'
        else                            trend = 'neutral'
      }

      return {
        trend,
        ma50: parseFloat(m50.toFixed(2)),
        ma200: m200 ? parseFloat(m200.toFixed(2)) : null,
        ma50Slope: slope,
      }
    }

    const events = []
    const blockedUntil = new Set()

    for (let i = lookBack; i < rawBars.length - lookAhead; i++) {
      if (blockedUntil.has(i)) continue
      const bar = rawBars[i]
      if (!bar.open || !bar.close) continue
      const barPct = (bar.close - bar.open) / bar.open * 100
      const triggers = []

      if (singleOn && Math.abs(barPct) >= singleThreshold) {
        const dir = barPct < 0 ? 'down' : 'up'
        if (direction === 'both' || direction === dir) {
          triggers.push({ type: 'single', dir, pct: parseFloat(barPct.toFixed(2)) })
        }
      }

      if (multiOn) {
        let maxDown = 0, maxUp = 0
        for (let j = i + 1; j <= i + lookAhead; j++) {
          if (!rawBars[j]?.close) continue
          const pct = (rawBars[j].close - bar.close) / bar.close * 100
          if (pct < maxDown) maxDown = pct
          if (pct > maxUp) maxUp = pct
        }
        if ((direction === 'both' || direction === 'down') && Math.abs(maxDown) >= multiThreshold) {
          triggers.push({ type: 'multi', dir: 'down', pct: parseFloat(maxDown.toFixed(2)) })
        }
        if ((direction === 'both' || direction === 'up') && maxUp >= multiThreshold) {
          triggers.push({ type: 'multi', dir: 'up', pct: parseFloat(maxUp.toFixed(2)) })
        }
      }

      if (triggers.length === 0) continue

      // Block nearby indices to avoid overlapping events from the same move
      for (let j = i + 1; j <= i + Math.ceil(lookAhead / 2); j++) blockedUntil.add(j)

      const avgVol = rollingAvgVol(i)
      const preBars = rawBars.slice(i - lookBack, i).map(b => {
        const vm = avgVol > 0 ? (b.volume || 0) / avgVol : 1
        const bearish = b.close < b.open
        return {
          date: new Date(b.timestamp).toISOString().split('T')[0],
          open: parseFloat((b.open || 0).toFixed(2)),
          close: parseFloat((b.close || 0).toFixed(2)),
          volume: b.volume || 0,
          volMultiple: parseFloat(vm.toFixed(2)),
          pct: parseFloat(((b.close - b.open) / (b.open || 1) * 100).toFixed(2)),
          isLargeSell: bearish && vm >= volMultiple,
          isLargeBuy: !bearish && vm >= volMultiple,
        }
      })

      const trendData = getTrend(i)

      events.push({
        date: new Date(bar.timestamp).toISOString().split('T')[0],
        timestamp: bar.timestamp,
        open: parseFloat((bar.open || 0).toFixed(2)),
        close: parseFloat((bar.close || 0).toFixed(2)),
        triggers,
        preBars,
        largeSellCount: preBars.filter(b => b.isLargeSell).length,
        largeBuyCount: preBars.filter(b => b.isLargeBuy).length,
        avgPreVol: parseFloat((preBars.reduce((s, b) => s + b.volMultiple, 0) / preBars.length).toFixed(2)),
        ...trendData,
      })
    }

    events.sort((a, b) => b.timestamp - a.timestamp)

    res.json({
      success: true, symbol: sym, tf, period,
      eventCount: events.length,
      events: events.slice(0, 200),
    })
  } catch (err) {
    console.error('pre-move-volume error:', err)
    res.status(500).json({ success: false, error: err.message })
  }
})

// DCA schedule endpoints
app.get('/api/dca-schedule', requireAuth, (req, res) => {
  try {
    const userId = req.user.userId
    const schedule = databaseService.getDCASchedule(userId)
    const positions = databaseService.getAllPositions(userId)
    const stockOnlySymbols = databaseService.getStockOnlySymbols(userId)
    const today = new Date().toISOString().split('T')[0]
    const result = schedule.map(s => ({
      id: s.id,
      symbol: s.symbol,
      nextAlertDate: s.next_alert_date,
      sharesHeld: Math.round((positions[s.symbol] || 0) * 100) / 100,
      isDue: s.next_alert_date <= today,
      daysUntil: Math.round((new Date(s.next_alert_date) - new Date(today)) / 86400000),
    }))
    res.json({ success: true, schedule: result, suggestions: stockOnlySymbols })
  } catch (err) {
    res.status(500).json({ success: false, error: err.message })
  }
})

// What Net + Open said, recorded by the panel that displayed it.
//
// Deliberately client-fed rather than recomputed here: the figure is assembled
// in the panel from the endpoint's rows plus live prices and cost overrides, so
// a server-side recomputation would drift from what was actually on screen —
// and a history that disagrees with the thing it is a history of is worse than
// none. The client refuses to send as-of or what-if views; see the panel.
app.post('/api/net-open-snapshot', requireAuth, (req, res) => {
  try {
    const b = req.body || {}
    if (!Number.isFinite(b.netPlusOpen)) {
      return res.status(400).json({ success: false, error: 'netPlusOpen required' })
    }
    databaseService.saveNetOpenSnapshot(req.user.userId, {
      asofDate: new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }),
      broker: b.broker, periodStart: b.periodStart,
      net: b.net, openUnrealized: b.openUnrealized, netPlusOpen: b.netPlusOpen,
      totalRealized: b.totalRealized, stockPnl: b.stockPnl, dayPnl: b.dayPnl,
      legsPriced: b.legsPriced, legsUnpriced: b.legsUnpriced, tickers: b.tickers,
      byTicker: b.byTicker,
    })
    res.json({ success: true })
  } catch (err) {
    res.status(500).json({ success: false, error: err.message })
  }
})

/**
 * The snapshot the Day P&L check measures from: the last one taken on the most
 * recent earlier day, for the same broker and period start.
 *
 * Prefers one taken by 16:05 ET. A snapshot from the evening carries
 * after-hours stock prices, and measuring today from that instead of from the
 * close would be the same mistake the check exists to catch. Stock timing is
 * corrected client-side from the stored price; option timing can't be, so the
 * capture time is returned for the panel to show.
 */
app.get('/api/net-open-snapshot/prev-close', requireAuth, (req, res) => {
  try {
    const snapshot = databaseService.getPrevCloseSnapshot(req.user.userId, {
      broker: req.query.broker || 'all',
      periodStart: req.query.periodStart || null,
      today: new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }),
    })
    res.json({ success: true, snapshot })
  } catch (err) {
    res.status(500).json({ success: false, error: err.message })
  }
})

app.get('/api/net-open-snapshots', requireAuth, (req, res) => {
  try {
    const rows = databaseService.getNetOpenSnapshots(req.user.userId, {
      broker: req.query.broker,
      sinceDays: Math.min(365, Math.max(1, parseInt(req.query.days) || 30)),
    })
    res.json({ success: true, rows })
  } catch (err) {
    res.status(500).json({ success: false, error: err.message })
  }
})

app.post('/api/dca-schedule', requireAuth, (req, res) => {
  try {
    const userId = req.user.userId
    const { symbol } = req.body
    if (!symbol) return res.status(400).json({ success: false, error: 'symbol required' })
    const nextDate = new Date(Date.now() + 14 * 86400000).toISOString().split('T')[0]
    databaseService.addDCASymbol(userId, symbol.toUpperCase().trim(), nextDate)
    res.json({ success: true, nextAlertDate: nextDate })
  } catch (err) {
    res.status(500).json({ success: false, error: err.message })
  }
})

app.put('/api/dca-schedule/:id/bought', requireAuth, (req, res) => {
  try {
    const nextDate = new Date(Date.now() + 14 * 86400000).toISOString().split('T')[0]
    databaseService.markDCABought(req.params.id, nextDate)
    res.json({ success: true, nextAlertDate: nextDate })
  } catch (err) {
    res.status(500).json({ success: false, error: err.message })
  }
})

app.delete('/api/dca-schedule/:id', requireAuth, (req, res) => {
  try {
    databaseService.removeDCASymbol(req.params.id)
    res.json({ success: true })
  } catch (err) {
    res.status(500).json({ success: false, error: err.message })
  }
})

// Market-wide sentiment: VIX + CBOE SKEW (replaces ^PCCE which Yahoo retired)
let marketPulseCache = null
app.get('/api/market-pulse', requireAuth, async (req, res) => {
  if (marketPulseCache && Date.now() - marketPulseCache.at < 60000) return res.json(marketPulseCache.body)
  const YF_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'application/json',
  }
  const fetchIndex = async (sym) => {
    try {
      const url = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=2y&interval=1d`
      const r = await axios.get(url, { timeout: 8000, headers: YF_HEADERS })
      return indexQuote(r.data?.chart?.result?.[0])
    } catch { return null }
  }

  try {
    const [vix, skew] = await Promise.all([fetchIndex('^VIX'), fetchIndex('^SKEW')])
    // Keep pcr key for frontend compatibility, but now carries SKEW data
    const pcr = skew ? { ratio: skew.price, changePct: skew.changePct, prevClose: skew.prevClose, asOf: skew.asOf } : null
    const body = { success: true, vix, pcr, skewMode: true }
    if (vix) marketPulseCache = { at: Date.now(), body }
    res.json(body)
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})

// Get support/resistance levels for a symbol
app.get('/api/support-resistance/:symbol', requireAuth, async (req, res) => {
  try {
    const { symbol } = req.params
    const { hoursBack } = req.query

    // Get from database
    const dbLevels = databaseService.getSupportResistanceLevels(symbol, hoursBack ? parseInt(hoursBack) : 24)

    res.json({
      success: true,
      symbol,
      levels: dbLevels,
      source: 'database'
    })
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})

// Get all active support/resistance levels
app.get('/api/support-resistance', requireAuth, (req, res) => {
  try {
    const levels = databaseService.getAllActiveLevels()
    res.json({
      success: true,
      levels,
      count: levels.length
    })
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})

// Check for EMA crossovers across symbols
app.post('/api/ema-crossovers', requireAuth, async (req, res) => {
  try {
    const { symbols } = req.body

    if (!symbols || !Array.isArray(symbols)) {
      return res.status(400).json({ success: false, error: 'symbols array required' })
    }

    const alerts = await emaAlertService.checkEMACrossovers(symbols)

    res.json({
      success: true,
      alerts,
      count: alerts.length
    })
  } catch (error) {
    console.error('Error checking EMA crossovers:', error)
    res.status(500).json({ success: false, error: error.message })
  }
})

// Get support/resistance configuration
// ─── Order flow (Level 2 absorption) ───────────────────────────────────────
//
// The recorder runs on the trading machine beside IB Gateway, because the
// gateway is a local program holding a logged-in brokerage session and its
// credentials have no business in a cloud environment. It pushes finished
// absorption events here so the panel, and the history, live with the rest of
// the app rather than on one desktop.

/**
 * A recorder's own credential, separate from the browser session.
 *
 * A machine that runs unattended cannot hold a login cookie, and giving it one
 * would hand a desktop process the user's whole session. This token authorises
 * exactly one thing: pushing order flow for the user it belongs to.
 */
function orderFlowUser(req) {
  const token = req.get('x-orderflow-token') || ''
  const expected = process.env.ORDERFLOW_TOKEN || ''
  if (expected && token && token === expected) {
    const id = Number(process.env.ORDERFLOW_USER_ID || 1)
    return { userId: id }
  }
  // A signed-in browser can push too, which is what makes local testing
  // possible without minting a token first.
  const user = authService.verifySession(req.cookies?.session_token)
  return user || null
}

/**
 * POST /api/orderflow/events
 *
 * One push from the recorder: { ticker, session, events[], levels[] }.
 */
app.post('/api/orderflow/events', async (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  try {
    const ticker = String(req.body?.ticker || '').toUpperCase()
    const session = String(req.body?.session || '').slice(0, 10)
    if (!ticker || !/^\d{4}-\d{2}-\d{2}$/.test(session)) {
      return res.status(400).json({ error: 'ticker and session (YYYY-MM-DD) required' })
    }
    const events = Array.isArray(req.body?.events) ? req.body.events : []
    const levels = Array.isArray(req.body?.levels) ? req.body.levels : []
    const out = databaseService.recordOrderFlow(user.userId, ticker, session, events, levels)
    res.json({ success: true, ...out })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * GET /api/orderflow?ticker=MRVL&session=YYYY-MM-DD
 *
 * Levels ranked by how much they actually absorbed, with the event log beside
 * them. Absorption is what a level ate relative to the most it ever showed at
 * once: a level that displayed 20k and ate 300k was one seller working an
 * order, and that is where a move usually runs out.
 */
app.get('/api/orderflow', requireAuth, (req, res) => {
  try {
    const ticker = String(req.query.ticker || '').toUpperCase()
    const session = String(req.query.session || todayStrLocal()).slice(0, 10)
    if (!ticker) return res.status(400).json({ error: 'Pass a ticker' })

    const { levels, events } = databaseService.getOrderFlow(orderFlowOwner(), ticker, session)
    // Ranked separately from the ladder: the top of a price-ordered list is
    // just whatever is highest, not what mattered.
    const ranked = [...levels].sort((a, b) => b.consumed - a.consumed).slice(0, 8)

    // What happened AFTER each big order appeared.
    //
    // The instinct under test: heavy offers above often precede a move up
    // rather than down. Each wall event carries the price the stock was
    // trading at when it fired, so the recording can answer it directly --
    // how far price then travelled toward that level, and whether the level
    // ended up eaten (trades took it) or pulled (it walked away).
    //
    // Only events recorded since under_px existed can be measured; older rows
    // are counted as unmeasurable rather than assumed.
    const asc = [...events].filter(e => e.ts != null).sort((a, b) => a.ts - b.ts)
    const wallRows = []
    let toward = 0, away = 0, unmeasurable = 0
    for (const w of asc) {
      if (w.kind !== 'wall') continue
      if (!(w.under_px > 0)) { unmeasurable++; continue }
      const up = w.side === 'ask'          // an offer sits above price, a bid below
      const later = asc.filter(e => e.ts > w.ts && e.under_px > 0)
      const pxEnd = later.length
        ? (up ? Math.max(...later.map(e => e.under_px)) : Math.min(...later.map(e => e.under_px)))
        : null
      // Signed so positive always means "toward the wall", whichever side it is.
      const movePct = pxEnd != null
        ? ((up ? pxEnd - w.under_px : w.under_px - pxEnd) / w.under_px) * 100
        : null
      const closer = asc.find(e => e.ts > w.ts && e.side === w.side && e.price === w.price
        && (e.kind === 'consumed' || e.kind === 'pulled'))
      if (movePct != null) {
        // A tenth of a percent of drift is not a move toward anything.
        if (movePct > 0.1) toward++
        else if (movePct < -0.1) away++
      }
      wallRows.push({
        side: w.side, price: w.price, ts: w.ts, size: w.max_displayed || w.displayed || 0,
        ended: closer ? (closer.kind === 'consumed' ? 'eaten' : 'pulled') : 'open',
        pxAt: w.under_px, pxEnd,
        movePct: movePct != null ? Math.round(movePct * 100) / 100 : null,
        reached: pxEnd != null ? (up ? pxEnd >= w.price : pxEnd <= w.price) : null,
      })
    }
    const avgMove = (rows) => {
      const vals = rows.map(r => r.movePct).filter(v => v != null)
      return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100 : null
    }
    const outcomes = {
      total: wallRows.length + unmeasurable,
      measured: wallRows.filter(r => r.movePct != null).length,
      unmeasurable,
      toward, away,
      eaten: (() => { const r = wallRows.filter(x => x.ended === 'eaten'); return { n: r.length, avgMove: avgMove(r), reached: r.filter(x => x.reached).length } })(),
      pulled: (() => { const r = wallRows.filter(x => x.ended === 'pulled'); return { n: r.length, avgMove: avgMove(r), reached: r.filter(x => x.reached).length } })(),
      // Biggest first: the walls worth having an opinion about.
      walls: [...wallRows].sort((a, b) => b.size - a.size).slice(0, 12),
    }

    res.json({
      ticker, session, levels, events, ranked, outcomes,
      totals: {
        consumed: levels.reduce((n, l) => n + l.consumed, 0),
        pulled: levels.reduce((n, l) => n + l.pulled, 0),
        refreshed: levels.reduce((n, l) => n + l.refreshed, 0),
      },
      note: 'Absorption is what a level ate against the most it ever displayed. '
          + 'It describes where size actually changed hands, not where price must go.',
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * GET /api/orderflow/debug
 *
 * Who the browser is, and which users the stored rows actually belong to.
 * The recorder authenticates as a configured user id rather than as a session,
 * so a push can succeed and still be invisible to the person looking -- this
 * says so directly instead of leaving it to be guessed at.
 */
app.get('/api/orderflow/debug', requireAuth, (req, res) => {
  try {
    const rows = databaseService.orderFlowOwners()
    res.json({
      youAre: req.user.userId,
      recorderWritesAs: Number(process.env.ORDERFLOW_USER_ID || 1),
      instanceId: INSTANCE_ID,
      tokenConfigured: Boolean(process.env.ORDERFLOW_TOKEN),
      storedBy: rows,
      matches: rows.some(r => r.user_id === orderFlowOwner()),
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** GET /api/orderflow/sessions — what the recorder has captured, newest first. */
app.get('/api/orderflow/sessions', requireAuth, (req, res) => {
  try {
    res.json(databaseService.getOrderFlowSessions(orderFlowOwner()))
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// ── Live book ────────────────────────────────────────────────────────────────
// Everything above is a record of what happened. This is what is resting right
// now: the recorder pushes each watched symbol's ladder every couple of seconds,
// and only the latest is kept, in memory. A snapshot is worthless a minute
// later, so there is nothing to gain from writing it to the volume.
//
// The watch list lives here too, so the panel can change what the recorder
// subscribes to. The recorder learns the list from the reply to its own book
// push -- the server cannot reach a desktop behind a home router, so the
// desktop does the asking.

// IBKR allows three depth subscriptions at this account's market-data lines.
// A fourth is refused here rather than failing quietly at the gateway.
const LIVE_BOOK_MAX_SYMBOLS = 3

/**
 * Whose order flow everyone sees.
 *
 * There is one recorder, on one IBKR account, and it writes as a configured
 * user. Every signed-in user reads that user's book, history and watch list,
 * and edits the same list of three -- keyed per viewer, a second user would
 * see an offline recorder and an empty panel while the data sat under user 1.
 */
function orderFlowOwner() {
  return Number(process.env.ORDERFLOW_USER_ID || 1)
}
// Who last changed the shared list, so two people editing one set of three
// can see why a symbol they were watching has gone.
const watchMeta = new Map()       // ownerId -> { at, by, byUserId }

// Overnight stock marks, pushed by the recorder from IBKR.
//
// The overnight venue trades from 20:00 and the options move with it, but the
// app's price service only knows the 16:00 close -- so an account could swing
// thousands between sessions and the panel would show yesterday all night.
// These are Level 1 quotes only: they cost no depth subscription, so the
// screener keeps its books.
const stockMarks = new Map()      // `${ownerId}:${TICKER}` -> { last, bid, ask, at, printedAt }
const MARK_FRESH_MS = 15 * 60 * 1000
// How old the PRINT itself may be. A recent push only proves the recorder is
// alive: once the overnight session shuts, IBKR keeps returning the same last
// price, and a mark that goes stale at 04:00 would still read as current at
// 05:00. Beyond this the panel falls back to the price service on its own --
// no session calendar, no holidays to maintain, and it covers a recorder left
// running at home just as well as one that stopped.
const MARK_PRINT_FRESH_MS = 20 * 60 * 1000

/** The tickers worth marking: everything the Options YTD panel would show. */
function marksWanted(ownerId) {
  const out = new Set()
  try {
    for (const sym of Object.keys(databaseService.getStockPositionsWithCost(ownerId) || {})) {
      if (/^[A-Z.]{1,6}$/.test(sym)) out.add(sym)
    }
    for (const p of databaseService.getOpenOptionPositions(ownerId) || []) {
      const parsed = parseOptionDescription(p.symbol || '')
      if (parsed?.ticker) out.add(parsed.ticker.toUpperCase())
    }
  } catch (e) {
    console.error('marksWanted:', e.message)
  }
  // Level 1 lines are plentiful, but there is no point marking a hundred names.
  return [...out].slice(0, 60)
}

/**
 * Is the regular market shut? Marks are for the overnight session only.
 *
 * Pre-market opens at 04:00 New York and the after-hours session runs to 20:00,
 * and through all of that the ordinary price service is live and authoritative.
 * The recorder is one desktop that can be asleep, rebooted, or left at home --
 * so outside 20:00–04:00 the panel uses what it always used, and a stopped
 * recorder changes nothing anyone would notice.
 */
function inOvernightWindow(now = new Date()) {
  const hour = Number(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour: 'numeric', hour12: false,
  }).format(now))
  return hour >= 20 || hour < 4
}

/** A recent overnight mark for one ticker, or null when it should not be used. */
function overnightMark(ownerId, ticker) {
  if (!inOvernightWindow()) return null
  const m = stockMarks.get(`${ownerId}:${String(ticker).toUpperCase()}`)
  if (!m || !(m.last > 0)) return null
  // The push must be recent (the recorder is alive) AND the print must be
  // recent (something actually traded). Without the second test a mark stays
  // "fresh" all night on a name whose last trade was hours ago.
  if (Date.now() - m.at > MARK_FRESH_MS) return null
  if (m.printedAt > 0 && Date.now() - m.printedAt * 1000 > MARK_PRINT_FRESH_MS) return null
  return m
}

// The screener. The recorder rotates through this list on whatever depth
// subscriptions the watch list leaves spare, half a minute a name, and reports
// what it saw. Held in memory like the live book: a reading of what the book
// looked like for thirty seconds is worthless tomorrow.
const SCAN_DEFAULT_CONFIG = { seconds: 30, nearPct: 1, bigMult: 3 }
const scanState = new Map()       // ownerId -> { list, config, results: Map(ticker -> result) }

// The readings are memory-only -- a thirty-second look at a book is worthless
// tomorrow -- but the LIST is a decision someone made, and losing it on every
// redeploy made the screener feel broken. That part is kept in app_settings.
const SCAN_LIST_KEY = 'orderflow_scan_list'
const SCAN_CONFIG_KEY = 'orderflow_scan_config'
// The watch list deserves the same treatment as the scan list. It lived in
// memory only, so every redeploy dropped it -- the recorder then found nothing
// on startup and fell back to its hardcoded pair, silently replacing whatever
// was being watched. Deploys are frequent enough that this happened twice in a
// day.
const WATCH_LIST_KEY = 'orderflow_watch_list'
let watchListsLoaded = false

function loadWatchLists() {
  if (watchListsLoaded) return
  watchListsLoaded = true
  try {
    const saved = databaseService.getAppSettings()?.[WATCH_LIST_KEY]
    if (saved) {
      const { owner, symbols } = JSON.parse(saved)
      if (Array.isArray(symbols) && symbols.length) watchLists.set(Number(owner) || 1, cleanSymbols(symbols))
    }
  } catch (e) {
    console.error('watch list load:', e.message)
  }
}

function scanFor(ownerId) {
  let s = scanState.get(ownerId)
  if (!s) {
    s = { list: [], config: { ...SCAN_DEFAULT_CONFIG }, results: new Map() }
    try {
      const saved = databaseService.getAppSettings() || {}
      if (saved[SCAN_LIST_KEY]) s.list = cleanSymbols(JSON.parse(saved[SCAN_LIST_KEY]))
      if (saved[SCAN_CONFIG_KEY]) s.config = { ...s.config, ...JSON.parse(saved[SCAN_CONFIG_KEY]) }
    } catch (e) {
      console.error('scan settings load:', e.message)
    }
    scanState.set(ownerId, s)
  }
  return s
}

function scanView(ownerId) {
  const s = scanFor(ownerId)
  const now = Date.now()
  const st = recorderStatus.get(ownerId)
  return {
    list: s.list,
    config: s.config,
    // Why nothing is scanning, when nothing is scanning. An idle screener and a
    // broken one look identical from the panel, and the reasons are all knowable
    // here: the recorder may not be running, the list may be empty, or the watch
    // list may be holding every depth subscription IBKR allows.
    recorder: st
      ? { lastSeenSec: Math.round((now - st.at) / 1000), active: st.active, errors: st.errors }
      : null,
    watching: (watchLists.get(ownerId) || []).length,
    maxDepth: LIVE_BOOK_MAX_SYMBOLS,
    results: [...s.results.values()]
      .map(r => ({ ...r, ageSec: Math.round((now - r.receivedAt) / 1000) }))
      .sort((a, b) => (b.score || 0) - (a.score || 0)),
  }
}
const liveBooks = new Map()       // `${userId}:${ticker}` -> latest snapshot
const watchLists = new Map()      // userId -> ['MRVL', 'NVDA']
const recorderStatus = new Map()  // userId -> { at, active, errors }
// When each resting price first appeared, and the most it has shown since.
// A big order that has sat for ten minutes means something a two-second
// flash does not, and one that used to be twice the size is being pulled.
const liveAges = new Map()        // `${userId}:${ticker}` -> Map(`${side}:${price}` -> { since, peak })

function cleanSymbols(list) {
  const out = []
  for (const s of Array.isArray(list) ? list : []) {
    const t = String(s || '').trim().toUpperCase()
    if (/^[A-Z][A-Z0-9.]{0,9}$/.test(t) && !out.includes(t)) out.push(t)
  }
  return out
}

function ladderRows(rows) {
  return (Array.isArray(rows) ? rows : []).slice(0, 60)
    .map(r => ({
      price: Number(r?.price),
      size: Number(r?.size) || 0,
      venues: Array.isArray(r?.venues) ? r.venues.slice(0, 12).map(String) : [],
    }))
    .filter(r => Number.isFinite(r.price) && r.size > 0)
}

function watchState(userId, viewerId = null) {
  loadWatchLists()
  const st = recorderStatus.get(userId)
  const meta = watchMeta.get(userId)
  return {
    symbols: watchLists.get(userId) || [],
    max: LIVE_BOOK_MAX_SYMBOLS,
    shared: true,
    changed: meta
      ? { at: meta.at, by: meta.by, byYou: viewerId != null && meta.byUserId === viewerId }
      : null,
    recorder: st
      ? { lastSeenSec: Math.round((Date.now() - st.at) / 1000), active: st.active, errors: st.errors }
      : null,
  }
}

const finiteOrNull = (x) => (Number.isFinite(x) ? x : null)

/**
 * POST /api/orderflow/book
 *
 * The recorder's ladders: { books: [{ ticker, bids, asks, bid, ask, last }],
 * status: { active, errors } }. The reply carries the watch list.
 */
app.post('/api/orderflow/book', (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  const now = Date.now()
  for (const b of Array.isArray(req.body?.books) ? req.body.books : []) {
    const ticker = String(b?.ticker || '').toUpperCase()
    if (!ticker) continue
    const key = `${user.userId}:${ticker}`
    const prevAges = liveAges.get(key) || new Map()
    const ages = new Map()
    // A price that drops out of the book and comes back starts a fresh age.
    const stamp = (side, rows) => rows.map(r => {
      const k = `${side}:${r.price}`
      const p = prevAges.get(k)
      const a = { since: p ? p.since : now, peak: Math.max(p ? p.peak : 0, r.size) }
      ages.set(k, a)
      return { ...r, since: a.since, peak: a.peak }
    })
    const bids = stamp('bid', ladderRows(b.bids))
    const asks = stamp('ask', ladderRows(b.asks))
    liveAges.set(key, ages)
    liveBooks.set(key, {
      ticker, receivedAt: now,
      bids, asks,
      bid: finiteOrNull(b.bid), ask: finiteOrNull(b.ask), last: finiteOrNull(b.last),
    })
  }
  const status = req.body?.status || {}
  const errors = {}
  for (const [k, v] of Object.entries(status.errors && typeof status.errors === 'object' ? status.errors : {})) {
    errors[String(k).toUpperCase().slice(0, 10)] = String(v).slice(0, 200)
  }
  recorderStatus.set(user.userId, { at: now, active: cleanSymbols(status.active), errors })
  // null rather than [] when nothing has been set: after a redeploy the server
  // has forgotten the list, and the recorder, which still knows it, puts it back.
  loadWatchLists()
  const scan = scanFor(user.userId)
  res.json({
    symbols: watchLists.has(user.userId) ? watchLists.get(user.userId) : null,
    // Carried on the same reply so the screener needs no second request.
    scan: { list: scan.list, config: scan.config },
    // Level 1 only, and only while the panel would actually use them.
    //
    // These are streaming subscriptions and they spend the same market-data
    // lines as depth and tick-by-tick. Holding fifty of them through the
    // trading day to feed a price nothing reads until 20:00 is how the watch
    // list and the screener ended up being refused their books.
    marks: inOvernightWindow() ? marksWanted(user.userId) : [],
  })
})

/** GET /api/orderflow/watch — what the recorder is asked to watch, and whether it is alive. */
app.get('/api/orderflow/watch', requireAuth, (req, res) => {
  res.json(watchState(orderFlowOwner(), req.user.userId))
})

/** PUT /api/orderflow/watch — { symbols: [...] }, from the panel or the recorder starting up. */
app.put('/api/orderflow/watch', (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  const symbols = cleanSymbols(req.body?.symbols)
  if (symbols.length > LIVE_BOOK_MAX_SYMBOLS) {
    return res.status(400).json({
      error: `IBKR allows ${LIVE_BOOK_MAX_SYMBOLS} symbols at once — remove one first`,
    })
  }
  const owner = orderFlowOwner()
  watchLists.set(owner, symbols)
  loadWatchLists()   // mark as loaded so a later hydration cannot overwrite this
  databaseService.setAppSetting(WATCH_LIST_KEY, JSON.stringify({ owner, symbols }))
  // A browser session carries a username; the recorder's token does not.
  watchMeta.set(owner, {
    at: Date.now(),
    by: user.username || 'recorder',
    byUserId: user.username ? user.userId : null,
  })
  for (const key of liveBooks.keys()) {
    const [uid, ticker] = key.split(':')
    if (Number(uid) === owner && !symbols.includes(ticker)) {
      liveBooks.delete(key)
      liveAges.delete(key)
    }
  }
  res.json(watchState(owner, user.username ? user.userId : null))
})

/** POST /api/orderflow/marks — { marks: [{ ticker, last, bid, ask }] } from the recorder. */
app.post('/api/orderflow/marks', (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  const now = Date.now()
  let stored = 0
  for (const m of Array.isArray(req.body?.marks) ? req.body.marks : []) {
    const ticker = String(m?.ticker || '').toUpperCase()
    const last = Number(m?.last)
    if (!ticker || !(last > 0)) continue
    stockMarks.set(`${user.userId}:${ticker}`, {
      last, bid: Number(m.bid) > 0 ? Number(m.bid) : null,
      ask: Number(m.ask) > 0 ? Number(m.ask) : null, at: now,
    })
    stored++
  }
  res.json({ success: true, stored })
})

/**
 * Option marks from IB Gateway, keyed on the full contract.
 *
 * Polygon refuses /v3/quotes, so an option's mark falls back to a trade
 * printed today, then a model, then a stale daily close. A far-dated LEAP
 * doesn't print for days, so it lands on the close — and the close is wrong by
 * real money. Measured 23 Sep 2026 against live IBKR markets: MRVL 370C Jun-28
 * closed 71.87 against a 67.65/70.60 market, $275 a contract out.
 *
 * A spread hides this, because both legs drift the same way and the
 * subtraction cancels most of it. A lone short LEAP has nothing to cancel
 * against, which is why those are the marks that visibly disagree.
 *
 * Keyed `${ownerId}:${OCC-ish symbol}` so strike, expiry and right all
 * participate — a per-ticker key like stockMarks would collide every contract
 * on the same underlying into one.
 */
const optionMarks = new Map()
const OPTION_MARK_FRESH_MS = 10 * 60 * 1000
// Contracts not held but on screen in a short call's decision panel, so the
// recorder quotes them too. key -> { ticker, expiry, strike, right, until }.
const requestedOptionMarks = new Map()

/** Canonical key for a contract, so the recorder and the panel agree. */
function optionKey(ticker, expiry, strike, right) {
  const e = String(expiry || '').replace(/-/g, '')
  const s = Number(strike)
  const r = String(right || '').toUpperCase().startsWith('P') ? 'P' : 'C'
  return `${String(ticker).toUpperCase()}|${e}|${s}|${r}`
}

/**
 * Live mid for a contract, or null when there is nothing fresh.
 *
 * Mid rather than last: these strikes can go a whole session without trading,
 * so a "last" may be days old while the two-sided market is current. Both
 * sides must be present and positive — a one-sided book is not a price, which
 * is the same trap the intrinsic floor was added for.
 */
function optionMark(ownerId, ticker, expiry, strike, right) {
  const m = optionMarks.get(`${ownerId}:${optionKey(ticker, expiry, strike, right)}`)
  if (!m) return null
  if (Date.now() - m.at > OPTION_MARK_FRESH_MS) return null
  if (!(m.bid > 0) || !(m.ask > 0) || m.ask < m.bid) return null
  return { mid: Math.round(((m.bid + m.ask) / 2) * 10000) / 10000, bid: m.bid, ask: m.ask, at: m.at }
}

/** POST /api/orderflow/option-marks — { marks: [{ ticker, expiry, strike, right, bid, ask, last }] } */
app.post('/api/orderflow/option-marks', (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  const now = Date.now()
  let stored = 0
  for (const m of Array.isArray(req.body?.marks) ? req.body.marks : []) {
    const ticker = String(m?.ticker || '').toUpperCase()
    const bid = Number(m?.bid), ask = Number(m?.ask)
    if (!ticker || !m?.expiry || !(Number(m?.strike) > 0)) continue
    if (!(bid > 0) || !(ask > 0)) continue
    optionMarks.set(`${user.userId}:${optionKey(ticker, m.expiry, m.strike, m.right)}`, {
      bid, ask, last: Number(m.last) > 0 ? Number(m.last) : null, at: now,
    })
    stored++
  }
  // Persist today's mids so tomorrow's Day P&L has an IBKR baseline to
  // difference against. Last write of the day wins, so only regular-session
  // pushes are saved: the recorder keeps running after 4pm and over weekends,
  // and those books are wide and stale -- saving them made a junk "close".
  if (currentUsSession() === 'regular') try {
    const etDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
    const rows = []
    for (const [key, m] of optionMarks) {
      const [uid, contract] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)]
      if (Number(uid) !== user.userId) continue
      if (m.bid > 0 && m.ask > 0) rows.push({ key: contract, mid: (m.bid + m.ask) / 2, bid: m.bid, ask: m.ask })
    }
    if (rows.length) databaseService.saveIbkrOptionCloses(user.userId, etDate, rows)
  } catch (e) { console.error('option close persist failed:', e.message) }
  res.json({ success: true, stored })
})

/** GET /api/orderflow/option-marks — what is marked, and how fresh. */
app.get('/api/orderflow/option-marks', (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  const now = Date.now()
  const out = []
  for (const [key, m] of optionMarks) {
    const [uid, contract] = key.split(':')
    if (Number(uid) !== user.userId) continue
    out.push({ contract, ...m, mid: Math.round(((m.bid + m.ask) / 2) * 100) / 100,
      ageSec: Math.round((now - m.at) / 1000) })
  }
  res.json({ success: true, count: out.length, marks: out.sort((a, b) => a.contract.localeCompare(b.contract)) })
})

/**
 * GET /api/orderflow/option-watchlist — the contracts worth quoting.
 *
 * The recorder shouldn't guess. This returns the owner's currently open option
 * legs so it subscribes to exactly those and nothing else, which also keeps it
 * inside IBKR's concurrent market-data line limit.
 */
app.get('/api/orderflow/option-watchlist', (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  try {
    const today = new Date().toISOString().slice(0, 10)
    const positions = databaseService.getOpenOptionPositions(user.userId)
    const out = []
    for (const p of positions || []) {
      const parsed = parseOptionDescription(p.symbol || '')
      if (!parsed) continue
      const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
      if (expiry < today) continue
      const net = (p.net_long || 0) + (p.net_short || 0)
      if (!(Math.abs(net) > 0)) continue
      out.push({ ticker: parsed.ticker, expiry, strike: parsed.strike,
        right: parsed.type === 'put' ? 'P' : 'C' })
    }
    // Held legs first -- the recorder takes the first 40, and those are what
    // the P&L runs on. Requested candidates fill whatever room is left.
    const held = new Set(out.map(c => optionKey(c.ticker, c.expiry, c.strike, c.right)))
    const now = Date.now()
    for (const [key, c] of requestedOptionMarks) {
      if (c.until < now) { requestedOptionMarks.delete(key); continue }
      if (!held.has(key)) out.push({ ticker: c.ticker, expiry: c.expiry, strike: c.strike, right: c.right })
    }
    res.json({ success: true, count: out.length, contracts: out })
  } catch (e) {
    res.status(500).json({ success: false, error: e.message })
  }
})

/** GET /api/orderflow/marks — what the recorder has marked, and how fresh. */
app.get('/api/orderflow/marks', (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  const owner = orderFlowOwner()
  const now = Date.now()
  const out = []
  for (const [key, m] of stockMarks) {
    const [uid, ticker] = key.split(':')
    if (Number(uid) !== owner) continue
    out.push({ ticker, ...m, ageSec: Math.round((now - m.at) / 1000) })
  }
  res.json({ marks: out.sort((a, b) => a.ticker.localeCompare(b.ticker)), wanted: marksWanted(owner) })
})

/** GET /api/orderflow/scan — the scan list, its settings, and the latest reading per ticker. */
app.get('/api/orderflow/scan', requireAuth, (req, res) => {
  res.json(scanView(orderFlowOwner()))
})

/** PUT /api/orderflow/scan — { list?, config? }, from the panel. */
app.put('/api/orderflow/scan', (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  const s = scanFor(orderFlowOwner())
  if (req.body?.list !== undefined) {
    // No cap: the list is a rotation, not a set of subscriptions. Only two or
    // three are ever live at once however long it gets.
    s.list = cleanSymbols(req.body.list).slice(0, 200)
    for (const t of [...s.results.keys()]) if (!s.list.includes(t)) s.results.delete(t)
    databaseService.setAppSetting(SCAN_LIST_KEY, JSON.stringify(s.list))
  }
  if (req.body?.config) {
    const c = req.body.config
    const num = (v, lo, hi, dflt) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : dflt)
    s.config = {
      seconds: num(c.seconds, 5, 300, s.config.seconds),
      nearPct: num(c.nearPct, 0.1, 10, s.config.nearPct),
      bigMult: num(c.bigMult, 1.5, 20, s.config.bigMult),
    }
    databaseService.setAppSetting(SCAN_CONFIG_KEY, JSON.stringify(s.config))
  }
  res.json(scanView(orderFlowOwner()))
})

/** POST /api/orderflow/scan/result — { results: [...] }, pushed by the recorder. */
app.post('/api/orderflow/scan/result', (req, res) => {
  const user = orderFlowUser(req)
  if (!user) return res.status(401).json({ error: 'Not authorised' })
  const s = scanFor(orderFlowOwner())
  const rows = Array.isArray(req.body?.results) ? req.body.results : []
  const now = Date.now()
  for (const r of rows) {
    const ticker = String(r?.ticker || '').toUpperCase()
    if (!ticker) continue
    // Only the latest reading per ticker is kept — the rotation will be back.
    s.results.set(ticker, { ...r, ticker, receivedAt: now })
  }
  res.json({ success: true, stored: rows.length })
})

/** GET /api/orderflow/book?ticker=MRVL — the latest ladder the recorder sent. */
// Readable with the recorder's token as well as a browser session, so the
// machine that runs the recorder can check what the panel is being shown --
// it is the same shared book either way.
app.get('/api/orderflow/book', (req, res) => {
  const viewer = orderFlowUser(req)
  if (!viewer) return res.status(401).json({ error: 'Not authorised' })
  const ticker = String(req.query.ticker || '').toUpperCase()
  if (!ticker) return res.status(400).json({ error: 'Pass a ticker' })
  const book = liveBooks.get(`${orderFlowOwner()}:${ticker}`)
  res.json({
    ticker,
    book: book ? { ...book, ageSec: (Date.now() - book.receivedAt) / 1000 } : null,
    watch: watchState(orderFlowOwner(), viewer.username ? viewer.userId : null),
  })
})

app.get('/api/level2/config', requireAuth, (req, res) => {
  try {
    res.json({
      success: true,
      config: supportResistanceService.config
    })
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})

// Update support/resistance configuration
app.post('/api/level2/config', requireAuth, (req, res) => {
  try {
    const { config } = req.body
    supportResistanceService.updateConfig(config)
    res.json({
      success: true,
      config: supportResistanceService.config
    })
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})

// Signal accuracy endpoints
app.get('/api/signal-accuracy', (req, res) => {
  try {
    const { symbol, hours } = req.query
    const timeRange = hours ? parseInt(hours) : 168 // Default 7 days
    const accuracy = databaseService.getSignalAccuracy(symbol, timeRange)
    res.json({ success: true, data: accuracy })
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})

app.get('/api/signals/:symbol', (req, res) => {
  try {
    const { symbol } = req.params
    const { limit } = req.query
    const signals = databaseService.getRecentSignals(symbol, limit ? parseInt(limit) : 50)
    res.json({ success: true, data: signals })
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})

app.get('/api/prices/:symbol', (req, res) => {
  try {
    const { symbol } = req.params
    const { limit } = req.query
    const prices = databaseService.getRecentPrices(symbol, limit ? parseInt(limit) : 288)
    res.json({ success: true, data: prices })
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})

// Delete snapshot for a specific date
app.delete('/api/snapshot/:date', requireAuth, (req, res) => {
  try {
    const { date } = req.params
    const deletedCount = databaseService.deletePnLSnapshot(date, req.user.userId)
    res.json({ success: true, deletedCount, message: `Deleted ${deletedCount} records for ${date}` })
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})

app.get('/prices', async (req, res) => {
  const { symbols } = req.query
  const symbolArray = symbols ? symbols.split(',') : []

  if (symbolArray.length === 0) {
    return res.json(priceService.getCurrentPrices())
  }

  const prices = await priceService.getPrices(symbolArray)
  res.json(prices)
})

// Robinhood automated download endpoint
app.post('/api/robinhood/download', requireAuth, async (req, res) => {
  try {
    console.log(`🤖 Received request to download from Robinhood (user: ${req.user.userId})`)

    // Check if downloader is available (only works locally, not on Railway)
    if (!downloadRobinhoodReport) {
      return res.status(503).json({
        success: false,
        error: 'Robinhood download is only available when running locally. Please use the CSV upload feature instead.'
      })
    }

    // Start the download process
    const result = await downloadRobinhoodReport()

    if (result.success) {
      // Read the downloaded file
      const csvContent = fs.readFileSync(result.filePath, 'utf-8')

      // Parse trades, dividends/interest, and deposits
      const { trades, dividendsAndInterest } = await parseTrades(csvContent)
      const { deposits, totalPrincipal } = await parseDeposits(csvContent)

      // Store in database
      const uploadDate = new Date().toISOString().split('T')[0]
      const latestTradeDate = trades.length > 0
        ? trades.reduce((latest, t) => t.transDate > latest ? t.transDate : latest, trades[0].transDate)
        : uploadDate

      databaseService.storeTrades(uploadDate, trades)
      databaseService.storeDeposits(uploadDate, deposits)
      databaseService.upsertCsvUpload(uploadDate, latestTradeDate, trades.length, totalPrincipal)

      console.log(`✅ Imported ${trades.length} trades from Robinhood download`)

      // Clean up downloaded file
      fs.unlinkSync(result.filePath)

      res.json({
        success: true,
        message: 'Successfully downloaded and imported from Robinhood',
        trades: trades.length,
        uploadDate: uploadDate,
        manualDownload: result.manualDownload || false
      })
    } else {
      throw new Error('Download failed')
    }
  } catch (error) {
    console.error('❌ Error downloading from Robinhood:', error)
    res.status(500).json({
      success: false,
      error: error.message
    })
  }
})

// GET /api/options-pnl/history — weekly and date-range options P&L
app.get('/api/options-pnl/history', requireAuth, async (req, res) => {
  try {
    const brokerFilter = req.query.broker && req.query.broker !== 'all' ? req.query.broker : null
    const trades = databaseService.getOptionTrades(req.user.userId, brokerFilter)

    // Cash-flow P&L per trade:
    //   sell (STO/STC/OEXP) = +amount (premium received or position closed)
    //   buy  (BTO/BTC)      = -amount (premium paid)
    const getWeekStart = (dateStr) => {
      const d = new Date(dateStr + 'T12:00:00')
      const dow = d.getDay()
      const mon = new Date(d)
      mon.setDate(d.getDate() - (dow === 0 ? 6 : dow - 1))
      return mon.toISOString().slice(0, 10)
    }

    const now = new Date()
    const todayDefault = now.toISOString().slice(0, 10)
    // asOf lets the caller view any past week as if it were "this week"
    const asOf = req.query.asOf && /^\d{4}-\d{2}-\d{2}$/.test(req.query.asOf) ? req.query.asOf : todayDefault
    const mondayStr = getWeekStart(asOf)
    const fridayStr = (() => { const d = new Date(mondayStr + 'T12:00:00'); d.setDate(d.getDate() + 4); return d.toISOString().slice(0, 10) })()

    // Global LIFO pass: compute realized P&L per closing trade across all time
    // Writes _realizedPnl directly onto each trade object so contractGroups pass can read it
    const lifoStacks = {} // symbol → { long: [], short: [] }
    const isOpening = tc => ['BTO', 'STO'].includes((tc || '').toUpperCase())
    const sortedTrades = [...trades].sort((a, b) =>
      a.trans_date.localeCompare(b.trans_date) ||
      ((a.id || 0) - (b.id || 0)) ||
      (isOpening(a.trans_code) ? 0 : 1) - (isOpening(b.trans_code) ? 0 : 1)  // openings before closings on same date
    )
    sortedTrades.forEach(t => {
      const tc = (t.trans_code || '').toUpperCase()
      // Normalize symbol to handle month/day padding differences (e.g. "3/27" vs "03/27")
      const _p = parseOptionDescription(t.symbol || '')
      const sym = _p
        ? `${_p.ticker}|${_p.year}${_p.month}${_p.day}|${_p.type}|${_p.strike}`
        : (t.symbol || '')
      const contracts = Math.abs(t.contracts || 1)
      const amount = Math.abs(t.amount)
      const pricePerContract = contracts > 0 ? amount / contracts : amount
      if (!lifoStacks[sym]) lifoStacks[sym] = { long: [], short: [] }
      const stacks = lifoStacks[sym]

      if (tc === 'BTO') {
        stacks.long.push({ pricePerContract, remainingContracts: contracts, date: t.trans_date })
      } else if (tc === 'STO') {
        stacks.short.push({ pricePerContract, remainingContracts: contracts, date: t.trans_date })
      } else if (['STC', 'BTC', 'OEXP', 'OASGN', 'OEXC', 'OEXCS'].includes(tc)) {
        // BTC closes a short (STO'd) position; STC/OEXC/OEXCS closes a long (BTO'd) position.
        // OEXP/OASGN can close either: check which stack holds the contract.
        // Covered calls and short puts (STO) live in stacks.short; long options (BTO) in stacks.long.
        let closingShort
        let stack
        if (tc === 'BTC') {
          stack = stacks.short; closingShort = true
        } else if (tc === 'STC' || tc === 'OEXC' || tc === 'OEXCS') {
          stack = stacks.long; closingShort = false
        } else {
          // OEXP / OASGN: the expiring/assigned side is whichever stack has the open position
          closingShort = stacks.short.length > 0
          stack = closingShort ? stacks.short : stacks.long
        }
        let contractsLeft = contracts
        let costBasis = 0
        const matchedLegs = []
        while (contractsLeft > 0 && stack.length > 0) {
          const top = stack[stack.length - 1]
          const matched = Math.min(contractsLeft, top.remainingContracts)
          costBasis += matched * top.pricePerContract
          matchedLegs.push({ contracts: matched, pricePerContract: Math.round(top.pricePerContract * 100) / 100, date: top.date })
          contractsLeft -= matched
          top.remainingContracts -= matched
          if (top.remainingContracts === 0) stack.pop()
        }
        // If contractsLeft > 0, we couldn't find the opening trade — skip P&L for this leg
        if (contractsLeft === 0) {
          const proceeds = ['OEXP', 'OASGN'].includes(tc) ? 0 : amount
          // Short positions: profit = opening credit (costBasis) − closing cost (proceeds)
          // Long positions: profit = closing proceeds − opening cost (costBasis)
          t._realizedPnl = Math.round((closingShort ? costBasis - proceeds : proceeds - costBasis) * 100) / 100
          t._realizedPnlDetail = { costBasis: Math.round(costBasis * 100) / 100, proceeds: Math.round(proceeds * 100) / 100, matchedLegs }
        }
      }
    })

    // First pass: group by contract (full description = unique contract identifier).
    // "Realized" = net flow for contracts that have a closing trade (both legs counted).
    // "Open" = net flow for contracts with only opening trades (premium still at risk).
    const contractGroups = {}
    trades.forEach(t => {
      const cashFlow = t.is_buy ? -t.amount : t.amount
      const parsed = parseOptionDescription(t.symbol || '')
      const underlying = parsed?.ticker || (t.symbol || '').split(' ')[0].toUpperCase()
      // Skip trades where the symbol doesn't look like a real ticker (e.g. "Option Exercise")
      if (!underlying || underlying.length > 6 || !/^[A-Z]+$/.test(underlying)) return
      const tc = (t.trans_code || '').toUpperCase()
      const isClosing = ['STC', 'BTC', 'OEXP', 'OASGN', 'OEXC', 'OEXCS'].includes(tc)
      const expiryDateStr = parsed ? `${parsed.year}-${parsed.month}-${parsed.day}` : t.trans_date
      const weekKey = getWeekStart(expiryDateStr)

      const optionType = parsed?.type || null // 'call' or 'put'
      const contractKey = (t.symbol || '') + '|' + weekKey
      if (!contractGroups[contractKey]) {
        contractGroups[contractKey] = { underlying, weekKey, netFlow: 0, hasClosing: false, tradeDetails: [], optionType }
      }
      const cg = contractGroups[contractKey]
      cg.netFlow += cashFlow
      if (isClosing) cg.hasClosing = true
      cg.tradeDetails.push({
        date: t.trans_date, description: t.symbol,
        transCode: t.trans_code, cashFlow: Math.round(cashFlow * 100) / 100, isClosing,
        realizedPnl: isClosing ? (t._realizedPnl ?? null) : null,
        realizedPnlDetail: isClosing ? (t._realizedPnlDetail ?? null) : null
      })
    })

    // Second pass: roll contracts into byWeek buckets
    const byWeek = {}
    Object.values(contractGroups).forEach(({ underlying, weekKey, netFlow, hasClosing, tradeDetails, optionType }) => {
      if (!byWeek[weekKey]) {
        byWeek[weekKey] = { weekStart: weekKey, totalDelta: 0, realizedDelta: 0, tradeCount: 0, byUnderlying: {}, realizedByUnderlying: {}, realizedCallsByUnderlying: {}, realizedPutsByUnderlying: {}, tradesByUnderlying: {} }
      }
      const wk = byWeek[weekKey]
      wk.totalDelta += netFlow
      wk.tradeCount += tradeDetails.length

      if (!wk.byUnderlying[underlying]) {
        wk.byUnderlying[underlying] = 0
        wk.realizedByUnderlying[underlying] = 0
        wk.tradesByUnderlying[underlying] = []
      }
      wk.byUnderlying[underlying] += netFlow
      // Use LIFO-matched realizedPnl per closing trade (matches what the expanded trade rows show)
      // Falls back to netFlow only for closing trades with no LIFO match
      if (hasClosing) {
        const lifoSum = tradeDetails
          .filter(t => t.isClosing && t.realizedPnl != null)
          .reduce((s, t) => s + t.realizedPnl, 0)
        const unmatchedNetFlow = tradeDetails
          .filter(t => t.isClosing && t.realizedPnl == null)
          .reduce((s, t) => s + t.cashFlow, 0)
        const realizedAmount = lifoSum + unmatchedNetFlow
        wk.realizedByUnderlying[underlying] += realizedAmount
        wk.realizedDelta += realizedAmount
        if (optionType === 'call') wk.realizedCallsByUnderlying[underlying] = (wk.realizedCallsByUnderlying[underlying] || 0) + realizedAmount
        else if (optionType === 'put') wk.realizedPutsByUnderlying[underlying] = (wk.realizedPutsByUnderlying[underlying] || 0) + realizedAmount
      }
      wk.tradesByUnderlying[underlying].push(...tradeDetails)
      if (underlying === 'TQQQ') console.log(`[TQQQ opt] week=${weekKey} type=${optionType} netFlow=${Math.round(netFlow*100)/100} hasClosing=${hasClosing} byUnderlying=${Math.round(wk.byUnderlying['TQQQ']*100)/100} realizedByUnderlying=${Math.round(wk.realizedByUnderlying['TQQQ']*100)/100}`, tradeDetails.map(t => `${t.transCode} flow=${t.cashFlow} realized=${t.realizedPnl}`))
    })

    const weeks = Object.values(byWeek)
      .map(w => ({
        weekStart: w.weekStart,
        totalDelta: Math.round(w.totalDelta * 100) / 100,
        realizedDelta: Math.round(w.realizedDelta * 100) / 100,
        tradeCount: w.tradeCount,
        byUnderlying: Object.fromEntries(
          Object.entries(w.byUnderlying).map(([k, v]) => [k, Math.round(v * 100) / 100]).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
        ),
        realizedByUnderlying: Object.fromEntries(
          Object.entries(w.realizedByUnderlying).map(([k, v]) => [k, Math.round(v * 100) / 100])
        ),
        realizedCallsByUnderlying: Object.fromEntries(
          Object.entries(w.realizedCallsByUnderlying).map(([k, v]) => [k, Math.round(v * 100) / 100])
        ),
        realizedPutsByUnderlying: Object.fromEntries(
          Object.entries(w.realizedPutsByUnderlying).map(([k, v]) => [k, Math.round(v * 100) / 100])
        ),
        tradesByUnderlying: w.tradesByUnderlying
      }))
      .sort((a, b) => b.weekStart.localeCompare(a.weekStart))

    // Ensure the current week is always in the weeks array so multi-week tabs (2W, NW, etc.)
    // anchor the cumulative stock fromPrice correctly even when there's no options activity yet.
    if (!weeks.find(w => w.weekStart === mondayStr)) {
      weeks.push({
        weekStart: mondayStr,
        totalDelta: 0, realizedDelta: 0, tradeCount: 0,
        byUnderlying: {}, realizedByUnderlying: {}, realizedCallsByUnderlying: {},
        realizedPutsByUnderlying: {}, tradesByUnderlying: {}
      })
      weeks.sort((a, b) => b.weekStart.localeCompare(a.weekStart))
    }

    // Hero card: current expiry week only
    const cw = byWeek[mondayStr] || { totalDelta: 0, realizedDelta: 0, byUnderlying: {}, realizedByUnderlying: {}, realizedCallsByUnderlying: {}, realizedPutsByUnderlying: {}, tradesByUnderlying: {} }
    const currentWeekPnL = Math.round(cw.totalDelta * 100) / 100
    const currentWeekRealizedTotal = Math.round(cw.realizedDelta * 100) / 100
    const currentWeekByUnderlying = Object.fromEntries(
      Object.entries(cw.byUnderlying).map(([k, v]) => [k, Math.round(v * 100) / 100]).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    )
    const currentWeekRealizedByUnderlying = Object.fromEntries(
      Object.entries(cw.realizedByUnderlying).map(([k, v]) => [k, Math.round(v * 100) / 100])
    )
    const currentWeekRealizedCallsByUnderlying = Object.fromEntries(
      Object.entries(cw.realizedCallsByUnderlying).map(([k, v]) => [k, Math.round(v * 100) / 100])
    )
    const currentWeekRealizedPutsByUnderlying = Object.fromEntries(
      Object.entries(cw.realizedPutsByUnderlying).map(([k, v]) => [k, Math.round(v * 100) / 100])
    )
    const currentWeekTradesByUnderlying = cw.tradesByUnderlying

    // Fetch weekly stock P&L: (currentPrice - lastFridayClose) × position
    const thisWeekSymbols = Object.keys(currentWeekByUnderlying)
    const lastFridayStr = (() => {
      const d = new Date(mondayStr + 'T12:00:00')
      d.setDate(d.getDate() - 3)
      return d.toISOString().slice(0, 10)
    })()
    const todayStr = asOf

    let weeklyStockPnL = {}
    let otherStockPnL = 0
    let otherStockPnLBySymbol = {}

    // All positions — used for both options-linked and other stocks
    // Broker-scoped like the option side. Without this the stock half of
     // Cumulative P&L showed every broker regardless of the selected tab.
     const allPositions = databaseService.getAllPositions(req.user.userId, brokerFilter)
    const otherSymbols = Object.keys(allPositions).filter(s => !thisWeekSymbols.includes(s))
    // Also include option-only underlyings (user holds options but not the stock)
    const allOptionTrades = databaseService.getOptionTrades(req.user.userId, brokerFilter)
    const optionOnlyTickers = [...new Set(allOptionTrades.map(t => parseOptionDescription(t.symbol)?.ticker).filter(Boolean))]
      .filter(t => !allPositions[t])
    const allSymbols = [...new Set([...thisWeekSymbols, ...otherSymbols, ...optionOnlyTickers])]

    const optionUnderlyingPrices = {}
    if (allSymbols.length > 0) {
      const [lastFridayPrices, currentPrices] = await Promise.all([
        priceService.getPricesForDate(allSymbols, lastFridayStr),
        priceService.getPricesForDate(allSymbols, todayStr)
      ])
      optionOnlyTickers.forEach(sym => {
        if (currentPrices[sym] > 0) optionUnderlyingPrices[sym] = currentPrices[sym]
      })

      const thisWeekSells = databaseService.getThisWeekStockSells(req.user.userId, mondayStr, thisWeekSymbols, brokerFilter)
      const thisWeekBuys = databaseService.getStockBuysInPeriod(req.user.userId, lastFridayStr, todayStr, thisWeekSymbols, brokerFilter)
      // Must be scoped to match allPositions above. Comparing a broker-scoped
      // position today against an unscoped one last Friday produced nonsense
      // deltas — that's what turned Other Stocks from +1800 into -368.
      const lastFriPositions = databaseService.getPositionsAsOf(req.user.userId, lastFridayStr, brokerFilter)
      const tqqqAllPos = allPositions['TQQQ'], tqqqLastFriPos = lastFriPositions['TQQQ']
      console.log(`[TQQQ stock] allPositions=${tqqqAllPos} lastFriPos=${tqqqLastFriPos} lastFri=${lastFridayStr} lastFriPrice=${lastFridayPrices['TQQQ']} curPrice=${currentPrices['TQQQ']} buys=${JSON.stringify(thisWeekBuys['TQQQ'])} sells=${JSON.stringify(thisWeekSells['TQQQ'])}`)
      thisWeekSymbols.forEach(sym => {
        const pos = allPositions[sym]
        const lastClose = lastFridayPrices[sym]
        const curPrice = currentPrices[sym]
        if (pos && curPrice) {
          const hadSharesLastFriday = (lastFriPositions[sym] || 0) > 0
          const buys = thisWeekBuys[sym]
          if (!hadSharesLastFriday && buys && buys.netChange >= 100) {
            // Position started this week — use avg buy price as baseline, not last Friday close
            weeklyStockPnL[sym] = { pnl: Math.round((curPrice - buys.avgPrice) * pos * 100) / 100, fromPrice: buys.avgPrice, toPrice: curPrice, fromDate: mondayStr, toDate: todayStr, shares: pos }
          } else if (lastClose) {
            weeklyStockPnL[sym] = { pnl: Math.round((curPrice - lastClose) * pos * 100) / 100, fromPrice: lastClose, toPrice: curPrice, fromDate: lastFridayStr, toDate: todayStr, shares: pos }
          }
        } else if (!pos && thisWeekSells[sym] && lastClose) {
          // Position closed this week — use actual sale price vs last Friday close
          const { sharesSold, avgPrice } = thisWeekSells[sym]
          if (sharesSold > 0) {
            weeklyStockPnL[sym] = { pnl: Math.round((avgPrice - lastClose) * sharesSold * 100) / 100, fromPrice: lastClose, toPrice: avgPrice, fromDate: lastFridayStr, toDate: todayStr, shares: sharesSold }
          }
        }
      })

      otherSymbols.forEach(sym => {
        const pos = allPositions[sym]
        const lastClose = lastFridayPrices[sym]
        const curPrice = currentPrices[sym]
        if (pos && lastClose && curPrice) {
          const pnl = Math.round((curPrice - lastClose) * pos * 100) / 100
          otherStockPnLBySymbol[sym] = { pnl, fromPrice: lastClose, toPrice: curPrice, fromDate: lastFridayStr, toDate: todayStr, shares: pos }
          otherStockPnL += pnl
        }
      })
      otherStockPnL = Math.round(otherStockPnL * 100) / 100
    }

    // Weekly stock deltas for option-underlying tickers — include all, even closed positions,
    // so historical weeks show correct stock P&L while the shares were held
    const stockHoldingOptionTickers = [...new Set(
      Object.values(byWeek).flatMap(w => Object.keys(w.byUnderlying))
    )]

    const allHistoryTickers = [...new Set([...stockHoldingOptionTickers, ...otherSymbols])]
    if (allHistoryTickers.length > 0) {
      // Fetch 2 years of daily history per ticker — one call each, cached in DB
      const tickerDateMap = {}
      await Promise.all(allHistoryTickers.map(async ticker => {
        try {
          const hist = await priceService.fetchHistoricalPrices(ticker, '2y', '1d')
          const m = {}
          hist.forEach(item => { m[item.date.slice(0, 10)] = item.close })
          tickerDateMap[ticker] = m
        } catch (e) { console.warn(`Weekly stock history failed for ${ticker}:`, e.message) }
      }))

      const findClose = (dateMap, targetStr) => {
        if (!dateMap) return 0
        if (dateMap[targetStr]) return dateMap[targetStr]
        // Find closest trading day within ±3 days
        const target = new Date(targetStr).getTime()
        let best = 0, bestDiff = Infinity
        Object.entries(dateMap).forEach(([d, c]) => {
          const diff = Math.abs(new Date(d).getTime() - target)
          if (diff < bestDiff && diff <= 3 * 86400000) { bestDiff = diff; best = c }
        })
        return best
      }

      weeks.forEach(week => {
        const monday = new Date(week.weekStart + 'T12:00:00')
        const prevFriStr = new Date(monday.getTime() - 3 * 86400000).toISOString().slice(0, 10)
        const thisFriStr = new Date(monday.getTime() + 4 * 86400000).toISOString().slice(0, 10)
        const prevPrevFriStr = new Date(monday.getTime() - 10 * 86400000).toISOString().slice(0, 10)

        const weekPositions = databaseService.getPositionsAsOf(req.user.userId, prevFriStr, brokerFilter)
        const weekComplete = thisFriStr <= todayStr

        // Check stock for ALL tickers ever seen, not just those with options expiring this week.
        // Options are grouped by expiry week, so a ticker may hold stock in a week where its
        // options expire a different week — allHistoryTickers catches those cases.
        const allWeekTickers = [...new Set([...Object.keys(week.byUnderlying), ...allHistoryTickers])]
        const weekBuys = weekComplete
          ? databaseService.getStockBuysInPeriod(req.user.userId, prevFriStr, thisFriStr, allWeekTickers, brokerFilter)
          : {}

        // Buys during the PREVIOUS week (prevPrevFri exclusive → prevFri inclusive).
        // getPositionsAsOf(prevFriStr) is inclusive, so shares bought ON prevFriStr are already
        // in pos — but weekBuys uses prevFriStr as exclusive lower bound and misses them.
        // We need prevWeekBuys to detect and correctly price those shares.
        const prevWeekBuys = databaseService.getStockBuysInPeriod(req.user.userId, prevPrevFriStr, prevFriStr, allWeekTickers, brokerFilter)

        const stockDelta = {}
        allWeekTickers.forEach(ticker => {
          const pos = weekPositions[ticker]
          const DEBUG = ticker === 'TQQQ'
          if (DEBUG) console.log(`[TQQQ hist] week=${week.weekStart} pos=${pos} prevFri=${prevFriStr} thisFri=${thisFriStr} complete=${weekComplete} rawPrevClose=${findClose(tickerDateMap[ticker] || {}, prevFriStr)} thisClose=${findClose(tickerDateMap[ticker] || {}, thisFriStr)} weekBuys=${JSON.stringify(weekBuys[ticker])} prevWeekBuys=${JSON.stringify(prevWeekBuys[ticker])}`)
          if (!tickerDateMap[ticker]) return

          if (pos && pos >= 100) {
            // Normal: had 100+ shares at start of week
            const rawPrevClose = findClose(tickerDateMap[ticker], prevFriStr)
            const thisClose = weekComplete ? findClose(tickerDateMap[ticker], thisFriStr) : 0

            // If large buys happened during the PREVIOUS week they're already included in pos
            // (getPositionsAsOf is inclusive) but not in weekBuys (exclusive lower bound).
            // Blend prevClose: old shares use rawPrevClose, recently-bought shares use buy price.
            // This prevents a price spike on the buy date from inflating the "from" price.
            const prevBuy = prevWeekBuys[ticker]
            let prevClose = rawPrevClose
            if (prevBuy && prevBuy.netChange > 0) {
              const oldPos = Math.max(0, pos - prevBuy.netChange)
              // Only blend if old position was already >= 100 shares (normal-path week).
              // If oldPos < 100, the previous week used the case-3 path which already charged
              // the buy price as cost basis — blending here would double-count it.
              if (oldPos >= 100) {
                prevClose = oldPos > 0
                  ? (rawPrevClose * oldPos + prevBuy.avgPrice * prevBuy.netChange) / pos
                  : prevBuy.avgPrice
              }
            }

            if (prevClose > 0) {
              if (!week.stockPrices) week.stockPrices = {}
              week.stockPrices[ticker] = { fromPrice: prevClose, toPrice: thisClose || prevClose, shares: pos }
            }
            if (weekComplete && prevClose > 0 && thisClose > 0) {
              stockDelta[ticker] = Math.round((thisClose - prevClose) * pos * 100) / 100
              // Ticker held stock this week but had no options expiring — inject with 0 optPnl
              if (week.byUnderlying[ticker] === undefined) {
                week.byUnderlying[ticker] = 0
                week.realizedByUnderlying[ticker] = 0
              }
            }
          } else {
            // Check if position was started MID-WEEK and held through EOW.
            // Use netChange (buys - sells) so quick buy-and-sell same week (e.g. assigned put
            // immediately sold) doesn't produce phantom stock P&L.
            const buys = weekBuys[ticker]
            const totalShares = (pos || 0) + (buys?.netChange || 0)
            if (buys && buys.netChange >= 100) {
              const shares = buys.netChange
              const thisClose = weekComplete ? findClose(tickerDateMap[ticker], thisFriStr) : 0
              if (!week.stockPrices) week.stockPrices = {}
              week.stockPrices[ticker] = { fromPrice: buys.avgPrice, toPrice: thisClose || buys.avgPrice, shares }
              if (weekComplete && thisClose > 0) {
                stockDelta[ticker] = Math.round((thisClose - buys.avgPrice) * shares * 100) / 100
                if (week.byUnderlying[ticker] === undefined) {
                  week.byUnderlying[ticker] = 0
                  week.realizedByUnderlying[ticker] = 0
                }
              }
            } else if (pos > 0 && buys && totalShares >= 100) {
              // Pre-existing small position + mid-week buy together reach 100 shares
              const prevClose = findClose(tickerDateMap[ticker], prevFriStr)
              const thisClose = weekComplete ? findClose(tickerDateMap[ticker], thisFriStr) : 0
              if (!week.stockPrices) week.stockPrices = {}
              week.stockPrices[ticker] = { fromPrice: prevClose || buys.avgPrice, toPrice: thisClose || prevClose || buys.avgPrice, shares: totalShares }
              if (weekComplete && thisClose > 0 && prevClose > 0) {
                stockDelta[ticker] = Math.round(((thisClose - prevClose) * pos + (thisClose - buys.avgPrice) * buys.netChange) * 100) / 100
                if (week.byUnderlying[ticker] === undefined) {
                  week.byUnderlying[ticker] = 0
                  week.realizedByUnderlying[ticker] = 0
                }
              }
            }
          }
        })
        if (Object.keys(stockDelta).length > 0) week.stockDelta = stockDelta

        // Other stocks delta (non-option holdings) — use historical share count, completed weeks only
        const otherDelta = {}
        otherSymbols.forEach(ticker => {
          const pos = weekPositions[ticker] || 0
          if (!pos || !tickerDateMap[ticker] || !weekComplete) return
          const prevClose = findClose(tickerDateMap[ticker], prevFriStr)
          const thisClose = findClose(tickerDateMap[ticker], thisFriStr)
          if (prevClose > 0 && thisClose > 0) {
            otherDelta[ticker] = Math.round((thisClose - prevClose) * pos * 100) / 100
          }
        })
        if (Object.keys(otherDelta).length > 0) week.otherStockDelta = otherDelta
      })
    }

    // Open option positions — delegate to the dedicated endpoint logic (lightweight, no Polygon here)
    let openOptionPositions = []
    try {
      const today = new Date().toISOString().slice(0, 10)
      const openOpts = databaseService.getOpenOptionPositions(req.user.userId, brokerFilter)
      // Filter out expired options
      const activeOpts = openOpts.filter(pos => {
        const parsed = parseOptionDescription(pos.symbol)
        if (!parsed) return false
        const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
        return expiry >= today
      })

      activeOpts.forEach(pos => {
        const parsed = parseOptionDescription(pos.symbol)
        if (!parsed) return
        const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
        const isLong = pos.net_long > 0
        const openContracts = isLong ? pos.net_long : pos.net_short
        const totalCostBasis = isLong ? pos.total_paid : pos.total_received
        const avgCostPerContract = openContracts > 0 ? Math.abs(totalCostBasis) / (isLong ? pos.bto_contracts : pos.sto_contracts) : 0

        openOptionPositions.push({
          symbol: pos.symbol,
          ticker: parsed.ticker,
          expiry,
          strike: parsed.strike,
          optionType: parsed.type,
          openContracts,
          isLong,
          avgCostPerContract: Math.round(avgCostPerContract * 100) / 100,
          markPrice: 0,
          currentValue: 0,
          unrealizedPnl: null
        })
      })

      openOptionPositions.sort((a, b) => a.expiry.localeCompare(b.expiry))
    } catch (e) {
      console.error('Error fetching open option positions:', e.message)
    }

    // Gather pre-market prices for all tracked stock symbols
    const allStockSymbols = [...new Set([
      ...Object.keys(weeklyStockPnL),
      ...Object.keys(otherStockPnLBySymbol),
    ])]
    const preMarketPrices = priceService.getPreMarketPrices(allStockSymbols)

    res.json({ success: true, weeks, currentWeekPnL, currentWeekRealizedTotal, currentWeekByUnderlying, currentWeekRealizedByUnderlying, currentWeekRealizedCallsByUnderlying, currentWeekRealizedPutsByUnderlying, currentWeekTradesByUnderlying, weeklyStockPnL, otherStockPnL, otherStockPnLBySymbol, otherStockCount: otherSymbols.length, weekStart: mondayStr, openOptionPositions, optionUnderlyingPrices, preMarketPrices })
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})

// GET /api/strategy-split — daily P&L split: stocks with options vs pure stocks
app.get('/api/strategy-split', requireAuth, (req, res) => {
  try {
    // Get today's and yesterday's snapshots
    const today = new Date().toISOString().slice(0, 10)
    const todaySnap = databaseService.getPnLSnapshot(today, req.user.userId)

    // Get symbols that have options (options_pnl != 0 in any snapshot)
    const symbolsWithOptions = new Set(
      todaySnap.filter(r => Math.abs(r.options_pnl || 0) > 0).map(r => r.symbol)
    )

    const withOptions = todaySnap.filter(r => symbolsWithOptions.has(r.symbol))
    const pureStocks = todaySnap.filter(r => !symbolsWithOptions.has(r.symbol))

    const sum = (arr, field) => arr.reduce((s, r) => s + (r[field] || 0), 0)

    res.json({
      success: true,
      withOptions: {
        count: withOptions.length,
        dailyPnL: sum(withOptions, 'daily_pnl'),
        optionsPnL: sum(withOptions, 'options_pnl'),
        totalPnL: sum(withOptions, 'total_pnl'),
        symbols: withOptions.map(r => r.symbol)
      },
      pureStocks: {
        count: pureStocks.length,
        dailyPnL: sum(pureStocks, 'daily_pnl'),
        totalPnL: sum(pureStocks, 'total_pnl'),
        symbols: pureStocks.map(r => r.symbol)
      }
    })
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
})

// GET /api/option-quotes — fetch live option prices from Polygon and calculate premium left
app.get('/api/option-quotes', requireAuth, async (req, res) => {
  const { symbols } = req.query
  if (!symbols) return res.json({ success: true, quotes: {} })

  const symbolList = symbols.split(',').filter(Boolean)
  const quotes = {}
  const currentPricesMap = priceService.getCurrentPrices()

  for (const desc of symbolList) {
    try {
      const polygonTicker = toPolygonTicker(desc)
      const parsed = parseOptionDescription(desc)
      if (!polygonTicker || !parsed) {
        quotes[desc] = { error: 'Could not parse option description' }
        continue
      }

      const url = `https://api.polygon.io/v3/snapshot/options/${parsed.ticker}/${polygonTicker}`
      const response = await axios.get(url, {
        params: { apiKey: process.env.POLYGON_API_KEY || 'YOUR_API_KEY_HERE' },
        timeout: 8000
      })

      const snap = response.data?.results
      if (!snap) {
        quotes[desc] = { error: 'No data from Polygon', polygonTicker }
        continue
      }

      // Option price: prefer mid of bid/ask, fall back to last trade or day close
      const bid = snap.last_quote?.bid || 0
      const ask = snap.last_quote?.ask || 0
      const mid = bid && ask ? (bid + ask) / 2 : (snap.day?.close || snap.last_trade?.price || 0)
      const optionPrice = mid

      const stockPrice = currentPricesMap[parsed.ticker] || 0
      const premium = calcPremiumLeft(optionPrice, stockPrice, parsed.strike, parsed.type)

      quotes[desc] = {
        polygonTicker,
        ticker: parsed.ticker,
        strike: parsed.strike,
        type: parsed.type,
        optionPrice,
        bid,
        ask,
        ...premium,
        greeks: snap.greeks || null,
        impliedVolatility: snap.implied_volatility || null,
        openInterest: snap.open_interest || null,
        stockPrice
      }
    } catch (e) {
      quotes[desc] = { error: e.response?.status === 403 ? 'API key does not have options access' : e.message }
    }
  }

  res.json({ success: true, quotes })
})

// Catch-all route to serve index.html for client-side routing
// This must be AFTER all API routes
app.get('*', (req, res) => {
  // Set no-cache headers for HTML to prevent stale content
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Expires', '0')
  res.sendFile(path.join(__dirname, '../dist/index.html'))
})

const PORT = process.env.PORT || 3001
const HOST = '0.0.0.0' // Listen on all interfaces for Railway

// Global error handlers to prevent crashes
process.on('uncaughtException', (error) => {
  console.error('❌ Uncaught Exception:', error)
})

process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ Unhandled Rejection at:', promise, 'reason:', reason)
})

// ─── Daily EOD price snapshot ────────────────────────────────────────────────

async function takeEODSnapshot(userId, force = false) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
  if (!force && databaseService.hasDailyPriceSnapshot(userId, today)) return  // already done today

  console.log(`📸 Taking EOD price snapshot for user ${userId} on ${today}`)
  const entries = []

  // Stock prices: all held positions + option underlyings
  const allPositions = databaseService.getAllPositions(userId)
  const allOptionTrades = databaseService.getOptionTrades(userId)
  const optionTickers = [...new Set(allOptionTrades.map(t => parseOptionDescription(t.symbol)?.ticker).filter(Boolean))]
  const stockSymbols = [...new Set([...Object.keys(allPositions), ...optionTickers])]

  if (stockSymbols.length > 0) {
    const prices = await priceService.fetchPrices(stockSymbols)
    stockSymbols.forEach(sym => { if (prices[sym] > 0) entries.push({ symbol: sym, closePrice: prices[sym], isOption: false, contracts: null }) })
  }

  // Option prices: open contracts via Polygon snapshot
  const polygonKey = process.env.POLYGON_API_KEY || ''
  if (polygonKey) {
    const openOpts = databaseService.getOpenOptionPositions(userId)
    const activeOpts = openOpts.filter(pos => {
      const parsed = parseOptionDescription(pos.symbol)
      if (!parsed) return false
      return `${parsed.year}-${parsed.month}-${parsed.day}` >= today
    })
    for (const pos of activeOpts) {
      const polygonTicker = toPolygonTicker(pos.symbol)
      const parsed = parseOptionDescription(pos.symbol)
      if (!polygonTicker || !parsed) continue
      try {
        const url = `https://api.polygon.io/v3/snapshot/options/${parsed.ticker}/${polygonTicker}`
        const resp = await axios.get(url, { params: { apiKey: polygonKey }, timeout: 8000 })
        const snap = resp.data?.results
        if (snap) {
          const mid = snap.last_quote?.midpoint || (snap.last_quote?.bid && snap.last_quote?.ask ? (snap.last_quote.bid + snap.last_quote.ask) / 2 : 0)
          const fallback = snap.day?.close || snap.last_trade?.price || 0
          const best = Math.max(mid || 0, fallback || 0) || mid || fallback || 0
          if (best > 0) {
            const contracts = pos.net_long > 0 ? pos.net_long : -pos.net_short
            entries.push({ symbol: pos.symbol, closePrice: best, isOption: true, contracts })
          }
        }
      } catch (e) {
        console.warn(`  Polygon snapshot failed for ${pos.symbol}:`, e.message)
      }
    }
  }

  if (entries.length > 0) {
    databaseService.saveDailyPriceSnapshot(userId, today, entries)
    console.log(`✓ EOD snapshot saved: ${entries.length} prices for ${today} (user ${userId})`)
  }
}

// ── Closing implied vol capture ───────────────────────────────────────────────
// For each open contract, take the day's actual closing mark and solve for the
// vol that reproduces it against the underlying's close. Storing sigma (rather
// than repricing off the original sale premium) is what makes the extended-hours
// estimate continuous with the close: BS(underlying_close, sigma) == close_mark
// by construction, so there's no jump at 4pm.
async function captureClosingIV(userId) {
  const polygonKey = process.env.POLYGON_API_KEY || ''
  if (!polygonKey) return 0
  const today = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })).toISOString().slice(0, 10)

  const openOpts = databaseService.getOpenOptionPositions(userId).filter(pos => {
    const parsed = parseOptionDescription(pos.symbol)
    if (!parsed) return false
    return `${parsed.year}-${parsed.month}-${parsed.day}` > today   // still has time value
  })
  if (!openOpts.length) return 0

  // One underlying close per ticker, shared across that ticker's contracts.
  const tickers = [...new Set(openOpts.map(p => parseOptionDescription(p.symbol).ticker))]
  const stockCloses = await priceService.fetchPrices(tickers)

  let saved = 0
  for (const pos of openOpts) {
    const parsed = parseOptionDescription(pos.symbol)
    const polygonTicker = toPolygonTicker(pos.symbol)
    if (!parsed || !polygonTicker) continue
    const S = stockCloses[parsed.ticker] || 0
    if (!(S > 0)) continue

    // Prefer the real bid/ask mid; fall back to the day's close / last trade.
    let closeMark = 0, source = 'quote-mid'
    try {
      closeMark = await fetchOptionQuoteMid(polygonTicker, polygonKey)
      if (!(closeMark > 0)) {
        const url = `https://api.polygon.io/v3/snapshot/options/${parsed.ticker}/${polygonTicker}`
        const resp = await axios.get(url, { params: { apiKey: polygonKey }, timeout: 8000 })
        closeMark = staleOptionMark(resp.data?.results)
        source = 'day-close'
      }
    } catch { /* leave 0 */ }
    if (!(closeMark > 0)) continue

    const expiry = `${parsed.year}-${parsed.month}-${parsed.day}`
    const T = (new Date(expiry).getTime() - new Date(today).getTime()) / (365.25 * 24 * 3600 * 1000)
    if (!(T > 0)) continue

    let sigma = impliedVol(closeMark, S, parsed.strike, T, RISK_FREE_RATE, parsed.type)
    // A high pin means the mark is above anything any vol can produce — a stale
    // or crossed quote. Storing it would poison the estimate, so drop it.
    if (sigma >= 4.999) continue
    // A low pin is not an error: a deep ITM contract is nearly all intrinsic, so
    // its price genuinely carries no vol information. repriceFromClose handles
    // that correctly (the change becomes the change in intrinsic, delta ~ 1),
    // but it needs a positive sigma to work with.
    if (!(sigma > 0)) sigma = 0.001

    databaseService.saveOptionIvMark(userId, {
      symbol: pos.symbol, ticker: parsed.ticker, opt_type: parsed.type,
      strike: parsed.strike, expiry, mark_date: today,
      close_mark: closeMark, underlying_close: S, sigma, source,
    })
    saved++
  }
  if (saved > 0) console.log(`✓ Closing IV captured for ${saved} contracts on ${today} (user ${userId})`)
  return saved
}

// Check every 5 minutes; trigger snapshot Mon-Fri between 4:05-4:30pm ET
setInterval(async () => {
  try {
    const etDate = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }))
    const day = etDate.getDay()
    const hour = etDate.getHours()
    const minute = etDate.getMinutes()
    if (day < 1 || day > 5) return              // weekend
    if (hour !== 16 || minute < 5 || minute > 30) return  // outside 4:05-4:30pm ET
    const users = databaseService.getAllUsers()
    for (const user of users) {
      await takeEODSnapshot(user.id)
      // Same window: the marks we just read are the closing marks.
      try { await captureClosingIV(user.id) } catch (e) { console.error('Closing IV capture error:', e.message) }
    }
  } catch (e) {
    console.error('EOD snapshot job error:', e.message)
  }
}, 5 * 60 * 1000)

// ─────────────────────────────────────────────────────────────────────────────

console.log('🔧 Starting HTTP server...')
console.log(`   PORT: ${PORT}`)
console.log(`   HOST: ${HOST}`)
console.log(`   NODE_ENV: ${process.env.NODE_ENV || 'not set'}`)
console.log(`   POLYGON_API_KEY: ${process.env.POLYGON_API_KEY ? 'set' : 'not set'}`)

httpServer.listen(PORT, HOST, () => {
  console.log(`✅ Server successfully started!`)
  console.log(`🚀 Server running on ${HOST}:${PORT}`)
  console.log(`📊 WebSocket server ready for connections`)
  console.log(`💰 Price updates: DISABLED (investigating crashes)`)
  console.log(`📈 Signal updates: on-demand`)
  console.log(`🎯 Support/Resistance scan: DISABLED (manual refresh only)`)
  console.log(`🧹 Session cleanup: every 5 minutes`)
  console.log(`📅 Database cleanup: scheduled for 3 AM`)
  console.log('')
  console.log('Server is ready to accept connections!')
}).on('error', (error) => {
  console.error('❌ FATAL: Server failed to start:', error.message)
  console.error('Stack:', error.stack)
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Please choose a different port.`)
  }
  process.exit(1)
})

// Handle graceful shutdown (Railway sends SIGTERM before killing)
process.on('SIGTERM', () => {
  console.log('⚠️  SIGTERM signal received - Railway is stopping the container')
  console.log('   Reason: This typically happens due to:')
  console.log('     1. Manual restart in Railway dashboard')
  console.log('     2. New deployment')
  console.log('     3. Memory limit exceeded')
  console.log('     4. Health check failures')
  console.log('     5. Inactivity timeout')
  console.log('   Uptime:', Math.round(process.uptime()), 'seconds')
  console.log('   Memory:', {
    heapUsed: Math.round(process.memoryUsage().heapUsed / 1024 / 1024) + 'MB',
    heapTotal: Math.round(process.memoryUsage().heapTotal / 1024 / 1024) + 'MB',
    rss: Math.round(process.memoryUsage().rss / 1024 / 1024) + 'MB'
  })
  console.log('   Active sessions:', clientSessions.size)
  console.log('   Tracked symbols:', trackedSymbols.size)

  // Give existing requests time to finish
  console.log('   Closing server gracefully...')
  httpServer.close(() => {
    console.log('✅ Server closed gracefully')
    process.exit(0)
  })

  // Force close after 10 seconds if graceful shutdown fails
  setTimeout(() => {
    console.error('❌ Forced shutdown after timeout')
    process.exit(1)
  }, 10000)
})

process.on('SIGINT', () => {
  console.log('⚠️  SIGINT signal received (Ctrl+C)')
  console.log('   Closing server gracefully...')
  httpServer.close(() => {
    console.log('✅ Server closed gracefully')
    process.exit(0)
  })
})
