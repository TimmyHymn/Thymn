/**
 * karaoke.js — 歌詞↔旋律對齊（卡拉OK逐行/逐字高亮）
 *
 * 原理：
 *  - 旋律 = 一節（＋副歌，以 (Chorus) 標記分段）
 *  - 每行歌詞的「可唱字數」與旋律音符數（圓滑線群 = 1 字）對齊：
 *      · 數量一致 → 1:1 逐字對應（可逐字高亮）
 *      · 不一致   → 依字數比例鋪排（僅行級）
 *  - 同一旋律反覆用於每一節；App 播放時選定要跟唱的節
 */

const PUNCT_RE = /[\p{P}\p{S}\s]/gu

/** 一行歌詞的可唱「字」陣列（去除標點） */
export function sungChars(text) {
  return String(text ?? '').replace(PUNCT_RE, '').split('')
}

/** 音符 → 音節單位（圓滑線群合併為 1；跳過休止） */
export function syllableUnits(notes, fromIdx = 0, toIdx = Infinity) {
  const units = []
  let i = fromIdx
  while (i < Math.min(toIdx, notes.length)) {
    const n = notes[i]
    if (n.rest) { i++; continue }
    if (n.slurId != null) {
      // 收集同一圓滑線群
      const group = [n]
      let j = i + 1
      while (j < notes.length && notes[j].slurId === n.slurId) {
        if (!notes[j].rest) group.push(notes[j])
        j++
      }
      units.push({ notes: group, startBeat: n.startBeat, endBeat: group[group.length - 1].startBeat + group[group.length - 1].durBeats })
      i = j
    } else {
      units.push({ notes: [n], startBeat: n.startBeat, endBeat: n.startBeat + n.durBeats })
      i++
    }
  }
  return units
}

/** 依標記切出旋律段落 */
export function melodySections(parsed) {
  const chorusMarker = parsed.markers?.find(m => /chorus/i.test(m.type))
  if (chorusMarker) {
    return {
      verse: { from: 0, to: chorusMarker.noteIndex },
      chorus: { from: chorusMarker.noteIndex, to: parsed.notes.length }
    }
  }
  return { verse: { from: 0, to: parsed.notes.length }, chorus: null }
}

/**
 * 對齊一組歌詞行到旋律段落
 * @param {Array<{text:string}>} lines 歌詞行
 * @param {Array} notes 旋律音符
 * @param {{from:number,to:number}} section 段落範圍
 * @returns {Array<{text, startBeat, endBeat, chars:[{c,startBeat,endBeat}]}>}
 */
export function alignLines(lines, notes, section) {
  const units = syllableUnits(notes, section.from, section.to)
  const secStart = units.length ? units[0].startBeat : 0
  const secEnd = units.length ? units[units.length - 1].endBeat : 0
  const charLists = lines.map(l => sungChars(l.text))
  const totalChars = charLists.reduce((a, b) => a + b.length, 0)
  const result = []

  if (totalChars === 0 || units.length === 0) {
    // 沒有可唱字或沒有音符：均分段落
    let cursor = secStart
    const step = lines.length ? (secEnd - secStart) / lines.length : 0
    for (const l of lines) {
      result.push({ text: l.text, startBeat: cursor, endBeat: cursor + step, chars: [] })
      cursor += step
    }
    return result
  }

  if (totalChars === units.length) {
    // 1:1 逐字對應
    let u = 0
    for (let li = 0; li < lines.length; li++) {
      const chars = []
      for (const c of charLists[li]) {
        const unit = units[u++]
        chars.push({ c, startBeat: unit.startBeat, endBeat: unit.endBeat })
      }
      result.push({
        text: lines[li].text,
        startBeat: chars[0]?.startBeat ?? secStart,
        endBeat: chars[chars.length - 1]?.endBeat ?? secEnd,
        chars
      })
    }
    return result
  }

  // 數量不一致：依字數比例鋪排（行級）
  let cursorChar = 0
  for (let li = 0; li < lines.length; li++) {
    const nChars = charLists[li].length
    const u0 = Math.floor((cursorChar / totalChars) * units.length)
    const u1 = Math.min(units.length, Math.ceil(((cursorChar + nChars) / totalChars) * units.length))
    const startBeat = units[u0]?.startBeat ?? secStart
    const endBeat = units[Math.max(u0, u1 - 1)]?.endBeat ?? secEnd
    // 字內插
    const span = Math.max(1, u1 - u0)
    const chars = charLists[li].map((c, k) => {
      const ui = Math.min(units.length - 1, u0 + Math.floor((k * span) / nChars))
      return { c, startBeat: units[ui].startBeat, endBeat: units[ui].endBeat }
    })
    result.push({ text: lines[li].text, startBeat, endBeat: Math.max(endBeat, startBeat), chars })
    cursorChar += nChars
  }
  return result
}

/**
 * 建立整首歌的卡拉OK時間軸
 * @param {object} parsed parseJianpu 結果
 * @param {Array} stanzas 歌詞節陣列 [{ type:'verse'|'chorus', lines:[{text}] }]
 * @param {number} verseIndex 要跟唱的節（1-based）
 * @returns {Array<{text, startBeat, endBeat, chars, isChorus}>} 依時間排序的行
 */
export function buildKaraoke(parsed, stanzas, { verseIndex = 1 } = {}) {
  const sections = melodySections(parsed)
  const verses = stanzas.filter(s => s.type === 'verse')
  const choruses = stanzas.filter(s => s.type === 'chorus')
  const target = verses[Math.min(verseIndex, verses.length) - 1] ?? verses[0]
  if (!target) return []

  const out = []
  if (sections.verse && target?.lines?.length) {
    out.push(...alignLines(target.lines, parsed.notes, sections.verse).map(l => ({ ...l, isChorus: false })))
  }
  const chorusSrc = choruses[0] ?? (target.type === 'chorus' ? target : null)
  if (sections.chorus && chorusSrc?.lines?.length) {
    out.push(...alignLines(chorusSrc.lines, parsed.notes, sections.chorus).map(l => ({ ...l, isChorus: true })))
  }
  return out.sort((a, b) => a.startBeat - b.startBeat)
}

/** 依秒數找出當前行與當前字 */
export function locateKaraoke(karaoke, seconds, spb) {
  const beat = seconds / spb
  let line = null, char = null
  for (const l of karaoke) {
    if (beat >= l.startBeat - 0.01 && beat < l.endBeat + 0.35) { line = l; break }
    if (beat >= l.startBeat) line = l // 已唱過的最新行
  }
  if (line?.chars?.length) {
    for (const c of line.chars) {
      if (beat >= c.startBeat && beat < c.endBeat) { char = c; break }
    }
  }
  return { line, char, beat }
}
