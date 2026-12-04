#!/usr/bin/env node
/**
 * validate-jianpu.mjs — 驗證簡譜解析器
 * 檢查：1) 每小節拍數是否符合拍號  2) 無法解析的 token
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { parseJianpu } from '../src/lib/jianpu.js'

const dir = path.resolve('data/scores')
const files = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.jsonl')) : []

let totalSongs = 0, songsWithIssues = 0
const unknownShapes = new Map()

for (const f of files) {
  const lines = readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean)
  for (const line of lines) {
    let rec
    try { rec = JSON.parse(line) } catch { continue }
    if (!rec.hasScore || !rec.melody) continue
    totalSongs++
    // 拍數以四分音符為單位：X/4 → X；X/8 → X/2；X/2 → X×2
    let beatsPerBar = 4
    if (rec.time) {
      const [num, den] = rec.time.split('/').map(Number)
      if (num > 0 && den > 0) beatsPerBar = (num * 4) / den
    }
    const { bars, unknown, totalBeats } = parseJianpu(rec.melody)
    for (const u of unknown) {
      const shape = u.replace(/\d/g, 'D').replace(/[a-z]+/gi, 'L')
      unknownShapes.set(shape, (unknownShapes.get(shape) ?? 0) + 1)
    }
    // 小節拍數檢查：頭尾小節可能是不完整（弱起/收尾），只標警告
    const badBars = bars
      .map((b, i) => ({ i, beats: b.beats, first: i === 0, last: i === bars.length - 1 }))
      .filter(b => Math.abs(b.beats - beatsPerBar) > 0.01 && !(b.first && b.beats < beatsPerBar) && !(b.last && b.beats <= beatsPerBar))
    if (unknown.length || badBars.length) {
      songsWithIssues++
      console.log(`\n${rec.id} ${rec.title} [${rec.time}] totalBeats=${totalBeats}`)
      if (unknown.length) console.log(`  無法解析: ${unknown.join(' ')}`)
      for (const b of badBars) console.log(`  小節#${b.i + 1}: ${b.beats} 拍 (期望 ${beatsPerBar})`)
    }
  }
}

console.log(`\n=== 檢查 ${totalSongs} 首，有問題 ${songsWithIssues} 首 ===`)
if (unknownShapes.size) {
  console.log('未知 token 形狀（D=數字 L=字母）:')
  for (const [k, v] of [...unknownShapes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30)) {
    console.log(`  ${k} ×${v}`)
  }
}
