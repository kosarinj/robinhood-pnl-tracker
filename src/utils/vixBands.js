/**
 * What followed each VIX level. Measured 2026-11-30: S&P 500 over the next 20
 * sessions (2006-2026), and 75 stocks over the next 4 sessions (10 years).
 * VIX tells the size of the moves, not their direction: the chance of ending
 * higher is about the same in every band.
 *
 * up: ended higher; drop5 / rise5: fell 5%+ along the way / ended up 5%+.
 * stockUp5 / stockUp10: share of stocks up that much 4 sessions later. The two
 * lowest bands were measured together for stocks, as "under 16".
 */
export const VIX_BANDS = [
  { max: 13, range: 'under 13', label: 'Calm', up: 70, drop5: 10, rise5: 2, stockUp5: 10, stockUp10: 3 },
  { max: 16, range: '13–16', label: 'Calm', up: 66, drop5: 12, rise5: 2, stockUp5: 10, stockUp10: 3 },
  { max: 20, range: '16–20', label: 'Normal', up: 66, drop5: 19, rise5: 8, stockUp5: 13, stockUp10: 4 },
  { max: 25, range: '20–25', label: 'Elevated', up: 66, drop5: 29, rise5: 18, stockUp5: 17, stockUp10: 6 },
  { max: 30, range: '25–30', label: 'High', up: 72, drop5: 32, rise5: 32, stockUp5: 19, stockUp10: 7 },
  { max: 40, range: '30–40', label: 'Very high', up: 72, drop5: 34, rise5: 35, stockUp5: 30, stockUp10: 12 },
  { max: Infinity, range: 'over 40', label: 'Extreme', up: 58, drop5: 60, rise5: 42, stockUp5: 30, stockUp10: 12, rare: true },
]
export const ANY_DAY = { up: 67, drop5: 21, rise5: 12 }

export const vixBand = (v) => (v > 0 ? VIX_BANDS.find(b => v < b.max) : null)
