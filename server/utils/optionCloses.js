/**
 * Closing bid/ask for held options, from Nasdaq's public chain. Pure functions;
 * the capture job in index.js supplies positions and does the fetching.
 */
import { parseNasdaqChain } from './callSpreads.js'

const toMinutes = (hh, mm) => Number(hh) * 60 + Number(mm)

/** Eastern date, minutes past midnight and weekday of an instant. */
export function etClock(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(now).map(x => [x.type, x.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, mins: toMinutes(p.hour, p.minute), weekday: p.weekday }
}

/**
 * Is a capture due? Every 30 minutes through the session so an outage near the
 * close still leaves something, then every 2 from 3:50 so the last is a close.
 */
export function captureDue(now, lastAtMs) {
  const { mins, weekday } = etClock(now)
  if (weekday === 'Sat' || weekday === 'Sun') return false
  if (mins < 9 * 60 + 40 || mins >= 16 * 60) return false
  const gap = mins >= 15 * 60 + 50 ? 2 : 30
  return !lastAtMs || now.getTime() - lastAtMs >= gap * 60000 - 5000
}

/**
 * Saved closing books, by contract. `latest` is the newest on or before today;
 * `prior` the newest from before today, i.e. the close a day's move is
 * measured from -- the same rule the stock side uses for its previous close.
 * Rows without a two-sided mid are skipped: half a market is not a price.
 */
export function indexQuoteCloses(rows, today) {
  const latest = {}, prior = {}
  const sorted = [...rows].sort((a, b) => (a.mark_date < b.mark_date ? 1 : a.mark_date > b.mark_date ? -1 : 0))
  for (const r of sorted) {
    if (!(r.mid > 0) || r.mark_date > today) continue
    const v = { mid: r.mid, bid: r.bid || 0, ask: r.ask || 0, markDate: r.mark_date, underlying: r.underlying > 0 ? r.underlying : null, src: 'nasdaq' }
    if (!latest[r.contract_key]) latest[r.contract_key] = v
    if (r.mark_date < today && !prior[r.contract_key]) prior[r.contract_key] = v
  }
  return { latest, prior }
}

/** Of two stored closing books for one contract, the later; IBKR on a tie. */
export function pickCloseBook(ibkr, saved) {
  if (!ibkr) return saved || null
  if (!saved) return ibkr
  return saved.markDate > ibkr.markDate ? saved : ibkr
}

/** "NOV 30, 2026 12:15 PM ET" -> { date, mins }, or null without a time. */
export function parseAsOf(s) {
  const m = String(s || '').match(/([A-Z]{3})[A-Z]* (\d{1,2}), (\d{4})\s+(\d{1,2}):(\d{2})\s*([AP])M/i)
  if (!m) return null
  const mo = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'].indexOf(m[1].toUpperCase())
  if (mo < 0) return null
  const hour = (Number(m[4]) % 12) + (m[6].toUpperCase() === 'P' ? 12 : 0)
  return { date: `${m[3]}-${String(mo + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`, mins: toMinutes(hour, m[5]) }
}

/**
 * Is the book current? On a holiday, or after a 1pm early close, the chain still
 * answers with the last session's numbers. Those must not overwrite a real close.
 */
export function bookIsCurrent(asOf, now, maxAgeMin = 20) {
  const a = parseAsOf(asOf), c = etClock(now)
  return !!a && a.date === c.date && c.mins - a.mins <= maxAgeMin
}

const num = (v) => {
  const n = parseFloat(String(v ?? '').replace(/[$,]/g, ''))
  return Number.isFinite(n) ? n : null
}

const headerDate = (h) => {
  const t = new Date(`${h} 12:00:00 UTC`)
  return Number.isNaN(t.getTime()) ? null : t.toISOString().slice(0, 10)
}

/** Nasdaq payload -> { spot, asOf, book: Map('YYYY-MM-DD|strike|C' -> {bid, ask}, or null when ambiguous) } */
export function parseNasdaqBook(data) {
  const { spot, asOf } = parseNasdaqChain(data)
  const book = new Map()
  let expiry = null
  for (const r of data?.table?.rows || []) {
    if (r.expirygroup) { expiry = headerDate(r.expirygroup); continue }
    const strike = num(r.strike)
    if (!expiry || strike == null) continue
    for (const right of ['C', 'P']) {
      const key = `${expiry}|${strike}|${right}`
      const q = { bid: num(r[right === 'C' ? 'c_Bid' : 'p_Bid']), ask: num(r[right === 'C' ? 'c_Ask' : 'p_Ask']) }
      // A strike listed twice is a split-adjusted contract beside a standard
      // one. Nothing here says which is held, so neither is used.
      book.set(key, book.has(key) ? null : q)
    }
  }
  return { spot, asOf, book }
}

/**
 * Quotes for the held legs. The mid needs both sides: a missing bid is stored as
 * missing, because half the ask is a guess and this table is for measurements.
 */
export function quotesForLegs(legs, parsed) {
  const found = [], missing = []
  for (const l of legs) {
    const q = parsed.book.get(`${l.expiry}|${l.strike}|${l.right}`)
    if (!q || !(q.ask > 0) || (q.bid != null && q.bid > q.ask)) { missing.push(l); continue }
    const bid = q.bid > 0 ? q.bid : null
    found.push({ ...l, bid, ask: q.ask, mid: bid ? Math.round((bid + q.ask) / 2 * 10000) / 10000 : null })
  }
  return { found, missing }
}
