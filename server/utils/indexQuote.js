const etDate = (sec) => new Date(sec * 1000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' })

/**
 * Level, change on the day and one-year percentile from a Yahoo daily chart.
 *
 * Not meta.chartPreviousClose: that is the close before the whole range, so on
 * a 5-day chart the "today" change was a week's. The prior close is the last
 * completed bar before the day the price belongs to.
 */
export function indexQuote(result) {
  const meta = result?.meta
  const price = meta?.regularMarketPrice
  if (!(price > 0) || !(meta.regularMarketTime > 0)) return null
  const day = etDate(meta.regularMarketTime)
  const closes = result.indicators?.quote?.[0]?.close || []
  const prior = (result.timestamp || []).map((t, i) => ({ d: etDate(t), c: closes[i] })).filter(b => b.c > 0 && b.d < day)
  const prev = prior.length ? prior[prior.length - 1].c : null
  const year = prior.slice(-252)
  return {
    price: Math.round(price * 100) / 100,
    prevClose: prev ? Math.round(prev * 100) / 100 : null,
    changePct: prev ? Math.round((price / prev - 1) * 10000) / 100 : null,
    percentile: year.length >= 200 ? Math.round(100 * year.filter(b => b.c < price).length / year.length) : null,
    asOf: day,
  }
}
