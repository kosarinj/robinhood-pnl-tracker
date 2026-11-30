// Rebuilds src/utils/bounceHistory.json and moveOdds.json from a folder of <TICKER>.json daily bars
// ([{timestamp, open, high, low, close}], oldest first).
// Usage: node scripts/bounceHistory.mjs <folder>
import fs from 'node:fs'
import path from 'node:path'
import { buildHistory, anyDayUp, MIN_CASES } from '../src/utils/bounceRange.js'
import { buildMoveOdds } from '../src/utils/moveOdds.js'

const dir = process.argv[2]
const series = fs.readdirSync(dir).filter(f => f.endsWith('.json'))
  .map(f => ({ name: path.parse(f).name, bars: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }))
  .filter(s => s.bars.length >= 300)
const cells = buildHistory(series)
fs.writeFileSync(new URL('../src/utils/bounceHistory.json', import.meta.url),
  JSON.stringify({ stocks: series.length, anyDayUp: anyDayUp(series), cells }) + '\n')
const moves = buildMoveOdds(series)
fs.writeFileSync(new URL('../src/utils/moveOdds.json', import.meta.url), JSON.stringify({ stocks: series.length, cells: moves }) + '\n')
for (const k of Object.keys(moves).sort()) console.log('move', k, Object.entries(moves[k]).map(([h, c]) => `${h}d n${c.n} names${c.names} ${c.hit.join('/')} up ${c.up} both ${c.both}`).join(' | '))
console.log(series.length, 'stocks')
for (const k of Object.keys(cells).sort()) console.log(k.padEnd(18), Object.entries(cells[k]).map(([h, c]) =>
  `${h}d n${c.n}${c.n < MIN_CASES ? '!' : ''} progress ${[25, 50, 75].map(q => c.prog[q]).join('/')} newLow ${c.newLow} (trendless ${c.newLowChance}) roseSame ${c.roseSame} both ${c.both} deep ${c.deep} regained ${c.regained} up ${c.up}`).join(' | '))
