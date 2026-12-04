/**
 * hymndata.js — 資料層
 *
 * 來源：
 *  - 樂譜包 pack-ch.json / pack-ts.json（本 App 同源，含歌詞＋旋律＋和弦）→ 書 1、2
 *  - 舊 hymns.js（timmyhymn.github.io/Thymn/hymns.js，僅歌詞）→ 書 3-6
 *  - 全部載入後存 localStorage，離線可用
 */

export const BOOKS = [
  { id: 1, name: '大本詩歌', short: '大本', pack: 'ch' },
  { id: 2, name: '補充本', short: '補充', pack: 'ts' },
  { id: 3, name: '新歌頌詠', short: '新頌' },
  { id: 4, name: '青少年詩歌', short: '紅本' },
  { id: 5, name: '兒童詩歌', short: '兒童' },
  { id: 6, name: '藍本', short: '藍本' }
]

const CACHE_KEY = 'hymn3_data_v1'
const BASE = import.meta.env.BASE_URL || '/'

function normalizePackSong(s, bookId) {
  const lines = []
  for (const st of s.stanzas || []) {
    if (st.n && st.t === 'verse') lines.push(st.n)
    for (const l of st.l || []) lines.push(l)
    if (st.t === 'chorus') lines.push('（副歌）')
  }
  return {
    id: s.id,
    book: bookId,
    code: s.code,
    title: s.title,
    composer: s.composer || '',
    key: s.key || '',
    time: s.time || '4/4',
    tempo: s.tempo || 100,
    verseBpm: s.verseBpm || s.tempo || 100,
    melody: s.melody || '',
    chords: s.chords || '',
    stanzas: (s.stanzas || []).map(st => ({ type: st.t, num: st.n, lines: (st.l || []).map(t => ({ text: t })) })),
    linesText: lines,
    searchText: (s.title + ' ' + lines.join(' ')).replace(/\s+/g, ' ')
  }
}

function normalizeOldSong(o) {
  const rawLines = String(o.lyrics || '').split('\n').map(t => t.trim()).filter(Boolean)
  return {
    id: `b${o.book}_${o.code}`,
    book: o.book,
    code: o.code,
    title: o.title || '',
    composer: '',
    key: '',
    time: '',
    tempo: 100,
    melody: '',
    chords: '',
    stanzas: [],
    linesText: rawLines,
    searchText: (o.title + ' ' + rawLines.join(' ')).replace(/\s+/g, ' ')
  }
}

async function fetchJson(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url}: ${res.status}`)
  return res.json()
}

async function fetchOldHymns() {
  const url = 'https://timmyhymn.github.io/Thymn/hymns.js'
  const res = await fetch(url, { cache: 'force-cache' })
  if (!res.ok) throw new Error(`hymns.js: ${res.status}`)
  const text = await res.text()
  const cleaned = text.replace(/^const\s+hymns\s*=\s*/i, '').replace(/;\s*$/, '').trim()
  return JSON.parse(cleaned)
}

/** 載入全部資料（優先用 localStorage 快取） */
export async function loadAll() {
  let data = null
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (raw) data = JSON.parse(raw)
  } catch {}
  if (data?.songs?.length) return data

  const songs = []
  const errors = []
  // 樂譜包（書 1、2）
  for (const b of BOOKS) {
    if (!b.pack) continue
    try {
      const pack = await fetchJson(`${BASE}data/pack-${b.pack}.json`)
      for (const s of pack) songs.push(normalizePackSong(s, b.id))
    } catch (e) {
      errors.push(`${b.name}: ${e.message}`)
    }
  }
  // 舊資料（書 3-6）
  try {
    const old = await fetchOldHymns()
    for (const o of old) {
      if (o.book >= 3) songs.push(normalizeOldSong(o))
    }
  } catch (e) {
    errors.push(`舊歌詞庫: ${e.message}`)
  }

  data = { songs, loadedAt: Date.now(), errors }
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(data)) } catch {}
  return data
}

export function clearCache() {
  try { localStorage.removeItem(CACHE_KEY) } catch {}
}

/** 搜尋（編號 / 歌名 / 歌詞，容錯去標點） */
export function searchSongs(songs, query) {
  if (!query?.trim()) return []
  const q = query.trim()
  const norm = s => String(s).replace(/[^\p{L}\p{N}]/gu, '')
  const nq = norm(q).toLowerCase()
  return songs.filter(s => {
    if (String(s.code) === q || s.id.endsWith('_' + q)) return true
    if (s.title?.toLowerCase().includes(q.toLowerCase())) return true
    if (nq && (norm(s.title).toLowerCase().includes(nq) || norm(s.searchText).toLowerCase().includes(nq))) return true
    return false
  })
}
