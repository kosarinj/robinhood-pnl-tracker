/**
 * Fidelity NetBenefits "Retirement Savings Statement" -> holdings + summary.
 *
 * NetBenefits has no CSV of a 401k's positions, but the statement it prints
 * carries everything a positions view needs: each fund's shares, price and
 * value at both ends of the period, and a per-fund activity table (money in,
 * exchanges, change in market value). The browser pulls the PDF's text with
 * pdf.js, one line per text row, and this turns that text into numbers.
 *
 * The layout this reads, as pdf.js emits it:
 *
 *   Your Account Summary Statement Period: 01/01/2026 to 12/02/2026
 *   Beginning Balance $335,824.23
 *   ...
 *   Stock $203,714.92 $261,790.16            <- tier subtotal
 *   International                            <- category label
 *   SS Gaceq                                 <- fund name, first line
 *   EX-US Idx K 2,628.167 2,879.048 $20.82 $22.51 $54,723.69 $64,810.25
 *
 * Fund names wrap onto a second line in that table, so a row's name is the
 * text before its numbers plus the line above when that line is a name and
 * not a category label or a tier subtotal.
 */

const num = (s) => {
  if (s == null) return null
  const neg = /^-/.test(s.trim())
  const v = Number(String(s).replace(/[^0-9.]/g, ''))
  return Number.isFinite(v) ? (neg ? -v : v) : null
}
const iso = (mdy) => {
  const m = String(mdy).match(/(\d{2})\/(\d{2})\/(\d{4})/)
  return m ? `${m[3]}-${m[1]}-${m[2]}` : null
}
export const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')

// Asset-class labels Fidelity prints above groups of funds. A line that is one
// of these is never part of a fund's name.
const CATEGORY = new Set(['international', 'largecap', 'midcap', 'smallcap', 'stablevalue', 'bond', 'bonds',
  'income', 'shortterm', 'blended', 'specialty', 'domestic', 'global', 'moneymarket', 'realestate',
  'targetdate', 'companystock', 'other', 'stock', 'stocks', 'balanced', 'lifecycle', 'growth', 'value'])

const MONEY = String.raw`-?\$[\d,]+\.\d{2}`
const ROW = new RegExp(String.raw`^(.*?)\s*([\d,]+\.\d{3})\s+([\d,]+\.\d{3})\s+(${MONEY})\s+(${MONEY})\s+(${MONEY})\s+(${MONEY})\s*$`)
const TIER = new RegExp(String.raw`^([A-Za-z][A-Za-z &*-]*?)\*?\s+(${MONEY})\s+(${MONEY})\s*$`)

function moneyAfter(lines, label) {
  const re = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+(${MONEY})\\s*$`, 'i')
  for (const l of lines) { const m = l.match(re); if (m) return num(m[1]) }
  return null
}

export function parseRetirementStatement(text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean)
  if (!lines.some(l => /Retirement Savings Statement|Your Account Summary/i.test(l))) {
    throw new Error('This does not look like a NetBenefits retirement statement (no "Your Account Summary").')
  }

  const period = lines.map(l => l.match(/Statement Period:\s*(\d{2}\/\d{2}\/\d{4})\s*to\s*(\d{2}\/\d{2}\/\d{4})/i)).find(Boolean)
  if (!period) throw new Error('No statement period found.')
  const periodStart = iso(period[1]), periodEnd = iso(period[2])

  // Plan name: the line(s) between "Statement Details" and "... Retirement Savings Statement".
  let plan = null
  const sd = lines.findIndex(l => /^Statement Details$/i.test(l))
  if (sd >= 0) {
    const parts = []
    for (let i = sd + 1; i < Math.min(lines.length, sd + 4); i++) {
      const l = lines[i].replace(/\s*Retirement Savings Statement\s*$/i, '')
      if (l) parts.push(l)
      if (/Retirement Savings Statement/i.test(lines[i])) break
    }
    plan = parts.join(' ').trim() || null
  }

  // Account summary: the first block, before the holdings table.
  const tableStart = lines.findIndex(l => /^Displayed in this section is the value of your account/i.test(l))
  const head = lines.slice(0, tableStart > 0 ? tableStart : lines.length)
  const pct = head.map(l => l.match(/^This Period\s+(-?[\d.]+)%/i)).find(Boolean)
  const summary = {
    beginning: moneyAfter(head, 'Beginning Balance'),
    employee: moneyAfter(head, 'Employee Contributions'),
    employer: moneyAfter(head, 'Employer Contributions'),
    loanRepayments: moneyAfter(head, 'Loan Repayments'),
    fees: moneyAfter(head, 'Fees'),
    changeInMarketValue: moneyAfter(head, 'Change in Market Value'),
    ending: moneyAfter(head, 'Ending Balance'),
    vested: moneyAfter(head, 'Vested Balance'),
    loanBalance: moneyAfter(head, 'Outstanding Loan Balance'),
    dividends: moneyAfter(head, 'Dividends & Interest'),
    personalReturnPct: pct ? Number(pct[1]) : null,
  }

  // Holdings table.
  const holdings = []
  if (tableStart >= 0) {
    let tier = null, prevName = null
    for (let i = tableStart + 1; i < lines.length; i++) {
      const l = lines[i]
      if (/^Account Totals/i.test(l)) break
      const row = l.match(ROW)
      if (row) {
        const name = [prevName, row[1]].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
        holdings.push({
          name, tier,
          sharesStart: num(row[2]), shares: num(row[3]),
          priceStart: num(row[4]), price: num(row[5]),
          valueStart: num(row[6]), value: num(row[7]),
        })
        prevName = null
        continue
      }
      const t = l.match(TIER)
      if (t) { tier = t[1].replace(/\s*Fund Investments$/i, '').trim(); prevName = null; continue }
      // Column headings of the table itself.
      if (/^(Tier|Investment|Shares as of|Price as of|Market Value as|of \d|\d{2}\/\d{2}\/\d{4})/i.test(l)) { prevName = null; continue }
      prevName = CATEGORY.has(normName(l)) ? null : l
    }
  }
  if (!holdings.length) throw new Error('No fund holdings found in the statement.')

  // Per-fund activity ("Your Account Activity"): column headings are fund names
  // wrapped over several lines, so they are matched against the holdings by
  // their letters in order rather than split on line breaks.
  const actStart = lines.findIndex(l => /^Your Account Activity/i.test(l))
  if (actStart >= 0) {
    const FIELDS = [['Beginning Balance', 'beginning'], ['Employee Contributions', 'employee'],
      ['Employer Contributions', 'employer'], ['Exchange In', 'exchangeIn'], ['Exchange Out', 'exchangeOut'],
      ['Loan Repayments', 'loanRepayments'], ['Change in Market Value', 'change'], ['Ending Balance', 'ending'],
      ['Dividends & Interest', 'dividends']]
    let i = actStart + 1
    while (i < lines.length && !/^Your Loan Activity|^Additional Fund Information/i.test(lines[i])) {
      if (!/^Activity\b/.test(lines[i])) { i++; continue }
      let header = lines[i].replace(/^Activity\s*/, '')
      let j = i + 1
      while (j < lines.length && !/^Beginning Balance/i.test(lines[j])) header += ' ' + lines[j++]
      const h = normName(header)
      const cols = holdings
        .map(x => ({ x, at: h.indexOf(normName(x.name)) }))
        .filter(c => c.at >= 0)
        .sort((a, b) => a.at - b.at)
        .map(c => c.x)
      for (; j < lines.length && !/^Activity\b|^Your Loan Activity|^Additional Fund Information/i.test(lines[j]); j++) {
        const f = FIELDS.find(([label]) => lines[j].toLowerCase().startsWith(label.toLowerCase()))
        if (!f) continue
        const vals = lines[j].match(new RegExp(MONEY, 'g')) || []
        if (vals.length !== cols.length) continue   // the "Total" column, or a heading we couldn't match
        cols.forEach((x, k) => { (x.activity ||= {})[f[1]] = num(vals[k]) })
      }
      i = j
    }
  }

  return { plan, periodStart, periodEnd, summary, holdings }
}

/**
 * A public ETF that moves like the fund, for an estimate between statements.
 *
 * 401k funds are mostly collective trusts with no ticker and no intraday
 * price, so the only daily figure available is a stand-in. These are chosen
 * for the index or style the fund names; the view says it's an estimate and
 * shows how closely each stand-in tracked the fund over the statement period.
 * null means no estimate: the fund is held flat at its statement value.
 */
// Public mutual-fund twins of common plan trusts: same manager and strategy,
// so they track far closer than a style ETF. Checked on total return over
// 2026 to 12/02: Jennison trust +2.7% vs PJFZX +2.7% (IWF -4.5%); T. Rowe
// Equity Income +20.1% vs PRFDX +19.7% (IWD +24.2%); Freedom Index 2035 +5.7%
// vs FIHFX +5.6% (AOR +5.2%). They price once a day, after the close.
const TWINS = [
  [/jennison/, 'PJFZX'],
  [/(trp|t\.? ?rowe).*equity inc|^trp eq.*inc/, 'PRFDX'],
  [/(fid|fidelity).*fr(ee)?dm.*(inx|index).*2035/, 'FIHFX'],
]
export const isFundTwin = (t) => /^[A-Z]{4}X$/.test(String(t || ''))

export function proxyFor(name) {
  const n = String(name || '').toLowerCase()
  if (/st(a)?bl|stable val|money mk|money market|mmkt|cash/.test(n)) return null
  const twin = TWINS.find(([re]) => re.test(n))
  if (twin) return twin[1]
  const year = n.match(/\b20([2-7]\d)\b/)
  if (/fr(ee)?dm|freedom|target|lifepath|retire/.test(n) || year) {
    const y = year ? 2000 + Number(year[1]) : 2035
    return y >= 2045 ? 'AOA' : y >= 2030 ? 'AOR' : 'AOM'
  }
  if (/s&?p ?500|sp500|500 index/.test(n)) return 'SPY'
  if (/ex-?us|gaceq|acwi|all cap.*intl|total intl/.test(n)) return 'VXUS'
  if (/small/.test(n)) return 'IJR'
  if (/mid/.test(n)) return 'IJH'
  if (/gr(ow(th)?)?\b.*eq|lg cp gr|large cap growth|growth/.test(n)) return 'IWF'
  if (/equity income|eq inc|value/.test(n)) return 'IWD'
  if (/intl|international|eafe|eupac|europac|world/.test(n)) return 'EFA'
  if (/bond|aggregate|agg|income|fixed/.test(n)) return 'AGG'
  if (/total (stock )?market|extended/.test(n)) return 'VTI'
  return null
}
