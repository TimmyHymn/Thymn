#!/usr/bin/env node
/**
 * build-pack.mjs — 把 data/scores/*.jsonl 轉成 App 用的精簡樂譜包
 * 輸出：public/data/pack-{book}.json
 * 精簡：去掉逐字錨點（segs）、歌詞純文字（lyricsText）——App 的卡拉OK用旋律+行文字即可
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

const SRC = path.resolve('data/scores')
const OUT = path.resolve('public/data')
mkdirSync(OUT, { recursive: true })

const files = existsSync(SRC) ? readdirSync(SRC).filter(f => f.endsWith('.jsonl')) : []
for (const f of files) {
  const book = f.replace('.jsonl', '')
  const lines = readFileSync(path.join(SRC, f), 'utf8').split('\n').filter(Boolean)
  const songs = []
  for (const line of lines) {
    let r
    try { r = JSON.parse(line) } catch { continue }
    if (!r.hasScore) continue
    songs.push({
      id: r.id,
      book: r.book,
      code: r.code,
      title: r.title,
      composer: r.composer || '',
      key: r.musicalKey || r.key || '',
      time: r.time || '4/4',
      tempo: r.tempo || 100,
      verseBpm: r.verseBpm || r.tempo || 100,
      chords: r.chords || '',
      melody: r.melody || '',
      stanzas: (r.stanzas || []).map(s => ({
        t: s.type,
        n: s.num || '',
        l: (s.lines || []).map(l => l.text)
      }))
    })
  }
  const outFile = path.join(OUT, `pack-${book}.json`)
  writeFileSync(outFile, JSON.stringify(songs))
  console.log(`${outFile}: ${songs.length} 首, ${(JSON.stringify(songs).length / 1024 / 1024).toFixed(2)} MB`)
}
