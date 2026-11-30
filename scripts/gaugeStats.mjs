// Rebuilds server/utils/gaugeStats.json, the weekly gauge's history.
// Usage: node scripts/gaugeStats.mjs <folder of TICKER.json daily bars>
import fs from 'node:fs'
import path from 'node:path'
import { gaugeSamples, buildGauge } from '../server/utils/playbook.js'

const dir = process.argv[2]
let stocks = 0
const samples = []
for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.json'))) {
  const bars = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).filter(b => b.open > 0 && b.high > 0 && b.low > 0 && b.close > 0)
  if (bars.length < 300) continue
  stocks++
  for (const x of gaugeSamples(bars)) samples.push(x)
}
const table = buildGauge(samples)
fs.writeFileSync(new URL('../server/utils/gaugeStats.json', import.meta.url), JSON.stringify({ stocks, table }, null, 1) + '\n')
for (const k of Object.keys(table).sort()) console.log(k, JSON.stringify(table[k]))
