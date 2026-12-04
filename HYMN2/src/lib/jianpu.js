/**
 * jianpu.js — hymnal.net 簡譜（numbered notation）解析器 v2
 *
 * 語法（用 data-m 錨點音高＋小節拍數總和實證）：
 *   永遠以 C 大調記譜（fixed-do），實際音高 = midi + keyOffset
 *   度數 semitone: 1→0 2→2 3→4 4→5 5→7 6→9 7→11
 *
 *   前綴「.」×n（緊貼數字前，常與 _ 同現：._N / .._N） = 高 n 個八度
 *   後綴「_」= 低一個八度；緊跟在 _ 後的第一個「.」為低八度記法的一部分（中性）
 *            之後再有「.」= 附點（×1.5）
 *   後綴「.」×n（直接跟在數字後，如 3.） = 附點 ×1.5^n
 *   後綴「/」×n = 時值 ÷2^n（八分 / 十六分…）
 *   「#」「b」（前或後）= 升 / 降半音
 *   「-」= 延長前音 1 拍
 *   「0」+ 裝飾 = 休止符
 *   「(」「)」= 圓滑線（同音節多音）；「{」「}」= 連音組（先原樣解析）
 *   「(break)」「(Chorus)」等 = 標記，不佔拍
 *   「|」「||」= 小節線
 */

const DEG_SEMI = { 1: 0, 2: 2, 3: 4, 4: 5, 5: 7, 6: 9, 7: 11 }
const MARKER_RE = /^\((break|chorus|Chorus|intro|Intro|verse|Verse|end|ref|coda|fine|repeat[^)]*|x\d)\)$/i

/** 解析旋律字串 → { notes, rests, bars, totalBeats, unknown, slurs } */
export function parseJianpu(melodyStr) {
  const notes = []
  const unknown = []
  const bars = []
  let startBeat = 0
  let barStart = 0
  let barTokens = 0
  let slurId = 0
  let inSlur = false
  let lastNote = null
  let lastEvent = null
  const tokens = String(melodyStr).split(/\s+/).filter(Boolean)

  const pushBar = () => {
    if (barTokens > 0) bars.push({ startBeat: barStart, beats: startBeat - barStart, tokens: barTokens })
    barStart = startBeat
    barTokens = 0
  }

  const markers = []
  for (const raw of tokens) {
    if (raw === '|' || raw === '||' || raw === '|]') { pushBar(); continue }
    if (MARKER_RE.test(raw)) {
      markers.push({ type: raw.slice(1, -1), noteIndex: notes.length, startBeat })
      continue
    }

    // 剝括號：圓滑線 ( ) 與連音 { }（可多重，如「6/)(」＝結束一組、開始一組）
    let t = raw.replace(/[{}]/g, '')
    let slurStart = false, slurEnd = false
    let isBar = false
    for (;;) {
      if (t.endsWith(')')) { slurEnd = true; t = t.slice(0, -1); continue }
      if (t.endsWith('(')) { slurStart = true; t = t.slice(0, -1); continue }
      if (t.endsWith('|')) { isBar = true; t = t.slice(0, -1); continue }
      if (t.startsWith('(')) { t = t.slice(1); continue } // 前綴 ( 併入 slurStart 判定
      break
    }
    if (t.startsWith('(')) { slurStart = true; t = t.slice(1) }
    if (!t) continue

    // 延長線
    if (/^-+$/.test(t)) {
      if (lastEvent) lastEvent.durBeats += 1
      else unknown.push(raw)
      startBeat += 1
      barTokens++
      if (isBar) pushBar()
      continue
    }

    // 休止符 0（可帶附點/減半裝飾）
    if (/^0(\.*)(\/*)$/.test(t)) {
      const [, dots, slashes] = t.match(/^0(\.*)(\/*)$/)
      let dur = 1 * Math.pow(1.5, dots.length) / Math.pow(2, slashes.length)
      const restEv = { rest: true, midi: null, startBeat, durBeats: dur, degree: 0, accidental: '', slurStart: false, slurEnd: false, slurId: null }
      notes.push(restEv)
      lastEvent = restEv
      startBeat += dur
      barTokens++
      lastNote = null
      if (isBar) pushBar()
      continue
    }

    // 音符：前綴（. = 高八度、_ = 中性）+ 數字 + 升降 + 後綴（_ = 低八度、其後首個 . = 中性、再 . = 附點、/ = 減半）
    let i = 0
    let octUp = 0
    while (i < t.length && t[i] === '.') { octUp++; i++ }
    while (i < t.length && t[i] === '_') { i++ } // 前綴底線：中性
    let acc = ''
    let deg = null
    // 數字前升降
    if (i < t.length && '[#b♯♭]'.includes(t[i])) { acc = t[i]; i++ }
    if (i < t.length && /[1-7]/.test(t[i])) { deg = Number(t[i]); i++ } else { unknown.push(raw); continue }
    if (i < t.length && '[#b♯♭]'.includes(t[i]) && !acc) { acc = t[i]; i++ }
    // 後綴
    let octDown = 0
    let sufDots = 0
    let slashes = 0
    let underscoreSeen = false
    let firstDotAfterUnderscoreSkipped = false
    for (; i < t.length; i++) {
      const c = t[i]
      if (c === '_') { octDown++; underscoreSeen = true; continue }
      if (c === '.') {
        if (underscoreSeen && !firstDotAfterUnderscoreSkipped) { firstDotAfterUnderscoreSkipped = true; continue }
        sufDots++
        continue
      }
      if (c === '/') { slashes++; continue }
      unknown.push(raw)
      deg = null
      break
    }
    if (deg === null) continue

    let midi = 60 + 12 * octUp - 12 * octDown + DEG_SEMI[deg]
    if (acc === '#' || acc === '♯') midi += 1
    if (acc === 'b' || acc === '♭') midi -= 1
    const dur = Math.pow(1.5, sufDots) / Math.pow(2, slashes)

    const sid = (inSlur || slurStart) ? (lastNote?.slurId ?? ++slurId) : null
    if (slurStart) inSlur = true
    const note = { rest: false, midi, degree: deg, accidental: acc, startBeat, durBeats: dur, slurId: sid, slurStart, slurEnd }
    notes.push(note)
    lastNote = note
    lastEvent = note
    startBeat += dur
    barTokens++
    if (slurEnd) inSlur = false
    if (isBar) pushBar()
  }
  pushBar()

  return { notes, bars, markers, totalBeats: startBeat, unknown: [...new Set(unknown)] }
}

/** 調性名稱 → 半音偏移 */
const KEY_OFFSET = {
  C: 0, 'D♭': 1, D: 2, 'E♭': 3, E: 4, F: 5,
  'F♯': 6, G: 7, 'A♭': 8, A: 9, 'B♭': 10, B: 11
}

export function keyToSemitones(keyName) {
  if (!keyName) return 0
  const m = String(keyName).match(/^([A-G][♭♯]?)/)
  if (!m) return 0
  const k = m[1].replace('#', '♯').replace('b', '♭')
  return KEY_OFFSET[k] ?? 0
}

/** 拍 → 秒 */
export const beatToSeconds = (beat, bpm) => (beat * 60) / bpm

/**
 * 攤平成事件時間軸（實際音高＋秒數）
 */
export function buildTimeline(parsed, { transpose = 0, bpm = 100, introBeats = 0 } = {}) {
  const spb = 60 / bpm
  const events = []
  for (const n of parsed.notes) {
    const t0 = (n.startBeat + introBeats) * spb
    const t1 = (n.startBeat + introBeats + n.durBeats) * spb
    if (n.rest) events.push({ rest: true, midi: null, start: t0, end: t1 })
    else events.push({ rest: false, midi: n.midi + transpose, start: t0, end: t1, slurId: n.slurId })
  }
  return { events, totalSeconds: (parsed.totalBeats + introBeats) * spb }
}
