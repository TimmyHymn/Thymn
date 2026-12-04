/**
 * accompanist.js — 從和弦進行生成鋼琴伴奏
 *
 * 和弦資料是 C 大調慣例（與旋律同），實際音高 = +keyOffset
 * 和弦字串例：| C - - - | G - F - | C/G - G7 - | C F C/G G7 |
 *   「-」= 延續前和弦；一格 = 一拍（依旋律小節的 token 數對齊）
 *
 * 伴奏風格：
 *   hymn    詩歌風格：低音（根音）長音＋中音域和弦，和聲變化處重新擊鍵
 *   block   柱式：每拍完整和弦
 *   bassChord 低音＋和弦：強拍低音、次拍和弦（華爾滋感）
 *   arpeggio 分解和弦
 */

const LETTER_SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }

const QUALITY = {
  '': [0, 4, 7],
  M: [0, 4, 7],
  m: [0, 3, 7],
  '7': [0, 4, 7, 10],
  m7: [0, 3, 7, 10],
  maj7: [0, 4, 7, 11],
  M7: [0, 4, 7, 11],
  '6': [0, 4, 7, 9],
  m6: [0, 3, 7, 9],
  '9': [0, 4, 7, 10],
  add9: [0, 4, 7, 14],
  dim: [0, 3, 6],
  dim7: [0, 3, 6, 9],
  m7b5: [0, 3, 6, 10],
  aug: [0, 4, 8],
  sus4: [0, 5, 7],
  sus2: [0, 2, 7],
  sus: [0, 5, 7],
  '5': [0, 7]
}

/** 解析單一和弦名稱 → { rootMidi, intervals, bassMidi }（C 慣例絕對音高） */
export function parseChordName(name) {
  if (!name || name === '-') return null
  const m = String(name).trim().match(/^([A-G])([#b♯♭]?)(.*)$/)
  if (!m) return null
  let root = LETTER_SEMI[m[1]]
  if (m[2] === '#' || m[2] === '♯') root += 1
  if (m[2] === 'b' || m[2] === '♭') root -= 1
  let q = m[3].replace('Δ', 'maj7').replace('°', 'dim').replace('ø', 'm7b5')
  let intervals = QUALITY[q] ?? QUALITY[q.replace(/\d+$/, '')] ?? QUALITY['']
  let bassSemi = root
  const slash = q.indexOf('/')
  if (slash >= 0) {
    const bassName = q.slice(slash + 1)
    q = q.slice(0, slash)
    intervals = QUALITY[q] ?? QUALITY['']
    const bm = bassName.match(/^([A-G])([#b♯♭]?)/)
    if (bm) {
      bassSemi = LETTER_SEMI[bm[1]]
      if (bm[2] === '#' || bm[2] === '♯') bassSemi += 1
      if (bm[2] === 'b' || bm[2] === '♭') bassSemi -= 1
    }
  }
  return { rootSemi: ((root % 12) + 12) % 12, intervals, bassSemi: ((bassSemi % 12) + 12) % 12 }
}

/** 和弦字串 → 段落 [{ name, startBeat, durBeats }]（以 melodyBars 對齊拍數） */
export function parseChordTimeline(chordsStr, melodyBars = []) {
  if (!chordsStr) return []
  const rawBars = String(chordsStr).split('|').map(s => s.trim()).filter(Boolean)
  const segs = []
  let beat = 0
  let lastName = null
  for (let bi = 0; bi < rawBars.length; bi++) {
    const toks = rawBars[bi].split(/\s+/).filter(Boolean)
    const melodyBar = melodyBars[bi]
    const beats = melodyBar ? melodyBar.beats : toks.length
    if (beats <= 0) { beat += toks.length; continue }
    // 把 toks 均勻鋪到 beats 拍上
    for (let ti = 0; ti < toks.length; ti++) {
      const t0 = beat + (beats * ti) / toks.length
      const t1 = beat + (beats * (ti + 1)) / toks.length
      const name = toks[ti]
      if (name === '-' || name === '_') continue // 延續（不產生新段）
      if (lastName && segs.length && segs[segs.length - 1].name === name && Math.abs(segs[segs.length - 1].endBeat - t0) < 1e-6) {
        segs[segs.length - 1].endBeat = t1
        continue
      }
      segs.push({ name, startBeat: t0, endBeat: t1 })
      lastName = name
    }
    beat += beats
  }
  // 沒有和弦標記的開頭：補靜音段（不發聲）
  return segs.map(s => ({ name: s.name, startBeat: s.startBeat, durBeats: s.endBeat - s.startBeat }))
}

/** 音域摺疊：把 midi 摺進 [lo, hi] */
function fold(midi, lo, hi) {
  while (midi < lo) midi += 12
  while (midi > hi) midi -= 12
  return midi
}

/**
 * 生成伴奏音符（C 慣例；呼叫端自行加 keyOffset）
 * @returns [{ midi, startBeat, durBeats, vel }]
 */
export function generateAccompaniment(segs, { style = 'hymn', beatsPerBar = 4 } = {}) {
  const out = []
  for (const seg of segs) {
    const ch = parseChordName(seg.name)
    if (!ch) continue
    const dur = seg.durBeats
    if (dur <= 0) continue

    if (style === 'hymn') {
      // 低音：根音（或轉位低音），音域 E2–E3
      const bass = fold(ch.bassSemi + 36 + (ch.bassSemi >= 6 ? -12 : 0), 36, 47)
      out.push({ midi: bass, startBeat: seg.startBeat, durBeats: dur, vel: 0.9 })
      // 中音域和弦：在段落開始擊鍵；段落 ≥2 拍時中點再擊一次
      const voices = ch.intervals.map(iv => fold(ch.rootSemi + iv + 60, 55, 70))
      out.push({ midi: voices[0], startBeat: seg.startBeat, durBeats: Math.min(dur, beatsPerBar / 2), vel: 0.55 })
      for (let k = 1; k < voices.length; k++) {
        out.push({ midi: voices[k], startBeat: seg.startBeat, durBeats: Math.min(dur, beatsPerBar / 2), vel: 0.5 })
      }
      if (dur >= 2) {
        const half = dur / 2
        for (const v of voices) out.push({ midi: v, startBeat: seg.startBeat + half, durBeats: half, vel: 0.4 })
      }
    } else if (style === 'block') {
      for (let b = 0; b < dur; b++) {
        for (const iv of ch.intervals) {
          out.push({ midi: fold(ch.rootSemi + iv + 48, 48, 64), startBeat: seg.startBeat + b, durBeats: 1, vel: 0.5 })
        }
      }
    } else if (style === 'bassChord') {
      out.push({ midi: fold(ch.bassSemi + 36 + (ch.bassSemi >= 6 ? -12 : 0), 36, 47), startBeat: seg.startBeat, durBeats: 1, vel: 0.9 })
      for (const iv of ch.intervals) {
        out.push({ midi: fold(ch.rootSemi + iv + 60, 55, 70), startBeat: seg.startBeat + 1, durBeats: dur - 1, vel: 0.5 })
      }
    } else if (style === 'arpeggio') {
      const tones = [0, 2, 1, 2].map(idx => {
        const iv = ch.intervals[Math.min(idx, ch.intervals.length - 1)]
        return fold(ch.rootSemi + iv + 48, 48, 67)
      })
      const step = dur / tones.length
      tones.forEach((midi, k) => out.push({ midi, startBeat: seg.startBeat + step * k, durBeats: step * 1.8, vel: 0.5 }))
    }
  }
  return out
}

/** 拍號字串 → 每小節四分音符拍數 */
export function beatsPerBarOf(time) {
  if (!time) return 4
  const [n, d] = String(time).split('/').map(Number)
  if (!n || !d) return 4
  return (n * 4) / d
}
