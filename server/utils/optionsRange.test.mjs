import assert from 'node:assert/strict'
import { optionsRange, pickExpiries } from './optionsRange.js'
import { bsPrice, normCdf } from './blackScholes.js'

const now = Date.parse('2026-11-30T20:00:00Z')
assert.deepEqual(pickExpiries(['2026-12-04', '2026-12-31', '2027-01-08', '2027-02-19', '2027-06-17', '2028-01-21'], now),
  ['2026-12-31', '2027-02-19', '2027-06-17'])
assert.deepEqual(pickExpiries(['2026-12-04'], now), [])

// A book priced at one vol: the textbook chances must come back out of it.
const S = 48, vol = 1.0, r = 0.045, exp = '2027-03-19'
const T = (Date.parse(`${exp}T21:00:00Z`) - now) / (365.25 * 24 * 3600 * 1000)
const book = new Map()
for (let k = 15; k <= 110; k += 2.5) for (const [t, type] of [['C', 'call'], ['P', 'put']]) {
  const p = bsPrice(type, S, k, T, r, vol)
  book.set(`${exp}|${k}|${t}`, { bid: Math.max(0.01, Math.round((p - 0.03) * 100) / 100), ask: Math.round((p + 0.03) * 100) / 100 })
}
const truth = (K) => 100 * normCdf((Math.log(S / K) + (r - vol * vol / 2) * T) / (vol * Math.sqrt(T)))
const levels = [37.4, 50, 62, 70, 80, 100]
const [e] = optionsRange({ spot: S, book }, [...levels, 300], now)
levels.forEach((K, i) => assert.ok(Math.abs(e.above[i] - truth(K)) < 1.5, `${K}: ${e.above[i]} vs ${truth(K)}`))
assert.equal(e.above[6], null) // nothing quoted there, so nothing claimed
assert.ok(Math.abs(e.move - 2 * bsPrice('call', S, S * Math.exp(r * T), T, r, vol)) < 0.2)
assert.deepEqual(optionsRange({ spot: null, book }, levels, now), [])
assert.deepEqual(optionsRange({ spot: S, book: new Map() }, levels, now), [])
console.log('optionsRange: all tests passed')
