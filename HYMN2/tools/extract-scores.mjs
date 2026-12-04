#!/usr/bin/env node
/**
 * extract-scores.mjs — 從 hymnal.net 抽取樂譜包
 *
 * 每首詩歌頁面內嵌：
 *  1. #hn-leadsheet-data JSON：key / time / tempo / chords / melody(簡譜) / verseBpm / sentiment
 *  2. JSON-LD MusicComposition：title / composer / musicalKey / lyrics
 *  3. .js-stanzas 各節：text-container（分行歌詞）+ repeat-chord-container（逐字和弦錨點 data-m="MIDI:?"）
 *
 * 用法：
 *   node tools/extract-scores.mjs --book ch --from 1 --to 780
 *   node tools/extract-scores.mjs --book ts --from 1 --to 200
 *   node tools/extract-scores.mjs --probe ch:780 ts:150   (測邊界)
 *
 * 輸出：data/scores/{book}.jsonl（每行一首，可續跑）
 *      data/scores/{book}-tokens.json（簡譜 token 種類普查）
 */
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'

const BASE = 'https://hymnal.net'
const LANG = 'zh'
const DELAY_MS = Number(process.env.DELAY_MS ?? 700)
const OUT_DIR = path.resolve('data/scores')

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

function parseArgs() {
  const args = process.argv.slice(2)
  const get = (name, def) => {
    const i = args.indexOf(name)
    return i >= 0 ? args[i + 1] : def
  }
  const pi = args.indexOf('--probe')
  const probe = pi >= 0 ? args.slice(pi + 1).filter(a => a.includes(':')) : null
  return {
    book: get('--book', null),
    from: Number(get('--from', 1)),
    to: Number(get('--to', 0)),
    probe
  }
}

async function fetchPage(url, tries = 3) {
  for (let t = 1; t <= tries; t++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) hymn3-score-extractor/1.0',
          'Accept-Language': 'zh-TW,zh;q=0.9'
        },
        signal: AbortSignal.timeout(20000)
      })
      if (res.status === 404) return { notFound: true }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return { html: await res.text() }
    } catch (e) {
      if (t === tries) return { error: String(e) }
      await sleep(1500 * t)
    }
  }
}

function decodeEntities(s) {
  return s
    .replace(/<sup>(.*?)<\/sup>/gis, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/[ \t]+/g, ' ')
    .trim()
}

function extractLeadsheet(html) {
  const m = html.match(/<script type="application\/json" id="hn-leadsheet-data">([\s\S]*?)<\/script>/)
  if (!m) return null
  try { return JSON.parse(m[1]) } catch { return null }
}

function extractJsonLd(html) {
  const re = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g
  let m
  while ((m = re.exec(html))) {
    try {
      const o = JSON.parse(m[1])
      if (o['@type'] === 'MusicComposition') return o
    } catch {}
  }
  return null
}

/** 解析 js-stanzas：回傳每節 { num, type, lines: [{ text, segs: [{chord, midi, pos, chars}] }] } */
function extractStanzas(html) {
  const body = html.match(/<div class="common-panel hn-hymn__content">([\s\S]*?)<\/main>/)
  if (!body) return []
  const src = body[1]
  const stanzas = []
  // 以 <div data-type= 切塊（verse / chorus 等）
  const parts = src.split(/(?=<div data-type=")/)
  for (const part of parts) {
    const typeM = part.match(/^<div data-type="([^"]*)"/)
    if (!typeM) continue
    const type = typeM[1]
    // 跳過「重複副歌」的隱藏顯示副本
    if (/js-duplicate-row/.test(part.slice(0, 200))) continue
    const numM = part.match(/<div class="verse-num"><span>([^<]*)<\/span>/)
    const textM = part.match(/<div class="[^"]*text-container[^"]*"[^>]*>([\s\S]*?)<\/div>/)
    const lines = []
    if (textM) {
      for (const ln of textM[1].split(/<br\s*\/?>/i)) {
        const t = decodeEntities(ln)
        if (t) lines.push({ text: t, segs: [] })
      }
    }
    // chord-container：verse 用 repeat-chord-container，chorus 用 chorus chord-container（兩者都含 data-m 錨點）
    const rcM = part.match(/<div class="[^"]*(?:repeat-chord-container|chorus chord-container)[^"]*"/)
    const rcStart = rcM ? part.indexOf(rcM[0]) : -1
    if (rcStart >= 0) {
      const nextVerse = part.indexOf('<div data-type=', rcStart)
      const artEnd = part.indexOf('</article>', rcStart)
      const blockEnd = Math.min(...[nextVerse, artEnd].filter(x => x > 0))
      const block = part.slice(rcStart, blockEnd > 0 ? blockEnd : undefined)
      const lineRe = /<div class="line">([\s\S]*?)(?=<div class="line">|$)/g
      let li = 0
      let lm
      while ((lm = lineRe.exec(block))) {
        const segs = []
        const segRe = /<span class="chord" data-m="(\d+):(\d+)">([\s\S]*?)<\/span>([\s\S]*?)(?=<span class="chord"|<\/div>|$)/gi
        let sm
        while ((sm = segRe.exec(lm[1]))) {
          segs.push({
            midi: Number(sm[1]),
            pos: Number(sm[2]),
            chord: decodeEntities(sm[3]).replace(/\s+/g, ''),
            chars: decodeEntities(sm[4]).replace(/\s+/g, '')
          })
        }
        if (segs.length && lines[li]) lines[li].segs = segs
        li++
      }
    }
    stanzas.push({ type, num: numM ? decodeEntities(numM[1]) : '', lines })
  }
  return stanzas
}

/** 簡譜 token 普查（供解析器設計用） */
function censusTokens(melody, census) {
  if (!melody) return
  for (const tok of melody.split(/\s+/)) {
    const shape = tok
      .replace(/\d/g, 'D')
      .replace(/[a-z]+/gi, 'L')
    census.set(shape, (census.get(shape) ?? 0) + 1)
  }
}

async function existingIds(file) {
  if (!existsSync(file)) return new Set()
  const txt = await readFile(file, 'utf8')
  const ids = new Set()
  for (const line of txt.split('\n')) {
    try { ids.add(JSON.parse(line).id) } catch {}
  }
  return ids
}

async function main() {
  const { book, from, to, probe } = parseArgs()
  await mkdir(OUT_DIR, { recursive: true })

  if (probe) {
    for (const p of probe) {
      const [b, n] = p.split(':')
      const r = await fetchPage(`${BASE}/${LANG}/hymn/${b}/${n}`)
      console.log(`probe ${b}/${n}: ${r.notFound ? '404' : r.error ? 'ERR ' + r.error : 'OK ' + (r.html.match(/<title>([^<]*)</)?.[1] ?? '')}`)
      await sleep(DELAY_MS)
    }
    return
  }

  if (!book) { console.error('需要 --book ch|ts'); process.exit(1) }
  const file = path.join(OUT_DIR, `${book}.jsonl`)
  const tokenFile = path.join(OUT_DIR, `${book}-tokens.json`)
  const done = await existingIds(file)
  const census = new Map()
  if (existsSync(tokenFile)) {
    for (const [k, v] of Object.entries(JSON.parse(await readFile(tokenFile, 'utf8')))) census.set(k, v)
  }

  let ok = 0, noScore = 0, fail = 0
  let consecutiveFails = 0
  for (let n = from; n <= to; n++) {
    const id = `${book}_${n}`
    if (done.has(id)) { console.log(`skip ${id} (已有)`); continue }
    const r = await fetchPage(`${BASE}/${LANG}/hymn/${book}/${n}`)
    if (r.notFound) { console.log(`404 ${id} — 停止`); break }
    if (r.error) {
      fail++
      consecutiveFails++
      console.log(`FAIL ${id} (${consecutiveFails} 連續): ${r.error}`)
      if (consecutiveFails >= 15) {
        console.log('連續失敗 15 次，疑似被封鎖——休息 90 秒後繼續…')
        await sleep(90000)
        consecutiveFails = 0
      } else {
        await sleep(5000 * consecutiveFails)
      }
      continue
    }
    consecutiveFails = 0

    const ls = extractLeadsheet(r.html)
    const ld = extractJsonLd(r.html)
    const stanzas = extractStanzas(r.html)

    if (!ls || !ls.melody) {
      noScore++
      console.log(`NOSCORE ${id} (${ld?.name ?? '?'})`)
      // 仍記錄無譜事實，方便統計
      await appendFile(file, JSON.stringify({ id, book, code: n, title: ld?.name ?? '', hasScore: false }) + '\n')
    } else {
      censusTokens(ls.melody, census)
      const rec = {
        id, book, code: n, hasScore: true,
        title: ld?.name ?? '',
        composer: (ld?.composer ?? []).map(c => c.name).join(', '),
        musicalKey: ld?.musicalKey ?? ls.key,
        lyricsText: ld?.lyrics?.text ?? '',
        key: ls.key, time: ls.time, tempo: ls.tempo,
        verseBpm: ls.verseBpm ?? null,
        chords: ls.chords, melody: ls.melody,
        sentiment: ls.sentiment ?? null,
        stanzas
      }
      await appendFile(file, JSON.stringify(rec) + '\n')
      ok++
      console.log(`OK ${id} — ${rec.title} [${rec.musicalKey}] ${ls.melody.length} chars, ${stanzas.length} 節`)
    }
    if (n % 10 === 0) await writeFile(tokenFile, JSON.stringify(Object.fromEntries([...census.entries()].sort()), null, 0))
    await sleep(DELAY_MS)
  }
  await writeFile(tokenFile, JSON.stringify(Object.fromEntries([...census.entries()].sort()), null, 2))
  console.log(`\n完成：OK=${ok} NOSCORE=${noScore} FAIL=${fail}`)
}

main()
