import assert from 'node:assert/strict'
import { parseRetirementStatement, proxyFor } from './retirementStatement.js'

// The shape pdf.js gives for a NetBenefits statement. Names and numbers are
// made up; the line breaks (names wrapped over two lines, category labels,
// tier subtotals, activity headings split across lines) are the real layout.
const text = `Statement Details
Example Corp
Retirement Savings Plan Retirement Savings Statement
Customer Service: (800) 000-0000
Your Account Summary Statement Period: 01/01/2026 to 12/02/2026
Beginning Balance $1,000.00
Employee Contributions $200.00
Employer Contributions $100.00
Exchange In $50.00
Exchange Out -$50.00
Fees -$5.00
Change in Market Value $105.00
Ending Balance $1,400.00
Additional Information
Vested Balance $1,400.00
Outstanding Loan Balance $300.00
Dividends & Interest $10.00
This Period 7.5%
Displayed in this section is the value of your account for the statement period, in both shares and dollars.
Tier
Investment Shares as of
12/31/2025
Shares as of
12/02/2026
Price as of
12/31/2025
Price as of
12/02/2026
Market Value as
of 12/31/2025
Market Value as
of 12/02/2026
Stock $600.00 $900.00
Large Cap
SS S&P 500
Index K 10.000 12.000 $60.00 $75.00 $600.00 $900.00
International
Some Intl Fund 0.000 0.000 $0.00 $10.00 $0.00 $0.00
Bond $400.00 $500.00
Stable Value
Invesco Stbl
Val B1 400.000 500.000 $1.00 $1.00 $400.00 $500.00
Account Totals $1,000.00 $1,400.00
Your Account Activity Statement Period: 01/01/2026 to 12/02/2026
Activity SS S&P 500
Index K
Some Intl
Fund
Invesco Stbl
Val B1
Beginning Balance $600.00 $0.00 $400.00
Employee Contributions $150.00 $0.00 $50.00
Employer Contributions $75.00 $0.00 $25.00
Change in Market Value $75.00 $0.00 $30.00
Ending Balance $900.00 $0.00 $500.00
Activity Total
Beginning Balance $1,000.00
Your Loan Activity Statement Period: 01/01/2026 to 12/02/2026
`
const r = parseRetirementStatement(text)
assert.equal(r.plan, 'Example Corp Retirement Savings Plan')
assert.equal(r.periodStart, '2026-01-01')
assert.equal(r.periodEnd, '2026-12-02')
assert.equal(r.summary.ending, 1400)
assert.equal(r.summary.exchangeOut, undefined)
assert.equal(r.summary.fees, -5)
assert.equal(r.summary.loanBalance, 300)
assert.equal(r.summary.personalReturnPct, 7.5)
assert.deepEqual(r.holdings.map(h => h.name), ['SS S&P 500 Index K', 'Some Intl Fund', 'Invesco Stbl Val B1'])
assert.deepEqual(r.holdings.map(h => h.tier), ['Stock', 'Stock', 'Bond'])
const sp = r.holdings[0]
assert.equal(sp.shares, 12); assert.equal(sp.price, 75); assert.equal(sp.value, 900); assert.equal(sp.priceStart, 60)
assert.equal(sp.activity.change, 75); assert.equal(sp.activity.employee, 150)
assert.equal(r.holdings[2].activity.change, 30)
assert.equal(r.holdings.reduce((a, h) => a + h.value, 0), r.summary.ending)

assert.throws(() => parseRetirementStatement('just some pdf'), /does not look like/)

assert.equal(proxyFor('SS S&P 500 Index K'), 'SPY')
assert.equal(proxyFor('SS Gaceq EX-US Idx K'), 'VXUS')
assert.equal(proxyFor('Jennison Lg CP GR Eq'), 'PJFZX')
assert.equal(proxyFor('Some Large Cap Growth Eq'), 'IWF')
assert.equal(proxyFor('TRP Equity Income'), 'PRFDX')
assert.equal(proxyFor('Cc&l Q Intl CIT B'), 'EFA')
assert.equal(proxyFor('FID Frdm INX 2035 T'), 'FIHFX')
assert.equal(proxyFor('FID Frdm INX 2040 T'), 'AOR')
assert.equal(proxyFor('FID Frdm INX 2055 T'), 'AOA')
assert.equal(proxyFor('Invesco Stbl Val B1'), null)
console.log('retirementStatement: ok')
