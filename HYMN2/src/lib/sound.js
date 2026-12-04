/**
 * sound.js — Web Audio 聲音引擎
 *
 * 職責：
 *  1. 載入 midi-js-soundfonts 格式的音色檔（JS 檔內含每個音的 base64 MP3）
 *  2. 解碼成 AudioBuffer 並快取（載入一次後離線可用，檔案由 Service Worker 快取）
 *  3. 排程播放：主旋律（鋼琴/虛擬歌手聲樂音色）＋伴奏（鋼琴）
 *
 * 音色檔格式：MIDI.Soundfont.<name> = { "C4": "data:audio/mp3;base64,...", ... }
 */

const NOTE_RE_SF = /^([A-G])([#b]?)(-?\d+)$/
const SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }

export function noteNameToMidi(name) {
  const m = NOTE_RE_SF.exec(name)
  if (!m) return null
  let v = SEMI[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0)
  v += (Number(m[3]) + 1) * 12 // MIDI: C4 = 60 → (4+1)*12 = 60
  return v
}

export class SoundEngine {
  constructor() {
    this.ctx = null
    this.master = null
    this.buses = {} // voiceName → GainNode
    this.buffers = new Map() // soundfontKey → Map(midi → AudioBuffer)
    this.loading = new Map() // soundfontKey → Promise
  }

  /** 首次使用者手勢時呼叫（行動裝置需要解鎖 AudioContext） */
  ensureContext() {
    if (!this.ctx) {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)()
      this.master = this.ctx.createGain()
      this.master.gain.value = 1
      this.master.connect(this.ctx.destination)
    }
    if (this.ctx.state === 'suspended') this.ctx.resume()
    return this.ctx
  }

  /** 建立音量匯流排（每個聲部獨立音量） */
  bus(name, gain = 1) {
    this.ensureContext()
    if (!this.buses[name]) {
      const g = this.ctx.createGain()
      g.gain.value = gain
      g.connect(this.master)
      this.buses[name] = g
    }
    this.buses[name].gain.value = gain
    return this.buses[name]
  }

  /**
   * 載入音色檔（ public/soundfonts/*.js ）
   * @param {string} key 識別名（如 'piano'）
   * @param {string} url 檔案網址
   */
  async loadSoundfont(key, url) {
    if (this.buffers.has(key)) return this.buffers.get(key)
    if (this.loading.has(key)) return this.loading.get(key)
    const p = this._load(key, url)
    this.loading.set(key, p)
    try {
      const map = await p
      this.buffers.set(key, map)
      return map
    } finally {
      this.loading.delete(key)
    }
  }

  async _load(key, url) {
    this.ensureContext()
    const res = await fetch(url)
    if (!res.ok) throw new Error(`音色檔載入失敗 ${url}: ${res.status}`)
    const text = await res.text()
    // 從 JS 檔抽出一對對 "音名": "data:audio/...;base64,...."
    const map = new Map()
    const re = /"([A-G][#b]?-?\d)":\s*"data:audio\/[^;]+;base64,([A-Za-z0-9+/=]+)"/g
    let m
    const jobs = []
    while ((m = re.exec(text))) {
      const midi = noteNameToMidi(m[1])
      if (midi == null) continue
      const b64 = m[2]
      jobs.push(
        (async () => {
          try {
            const bin = atob(b64)
            const bytes = new Uint8Array(bin.length)
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
            const buf = await this.ctx.decodeAudioData(bytes.buffer)
            map.set(midi, buf)
          } catch (e) {
            console.warn('decode fail', m[1], e)
          }
        })()
      )
    }
    await Promise.all(jobs)
    if (map.size === 0) throw new Error('音色檔格式解析失敗：' + url)
    return map
  }

  /**
   * 排程一顆音
   * @param {string} voice 匯流排名（'melody' | 'accomp' | 'vocal'）
   * @param {string} sfKey 音色（'piano' | 'choir'）
   * @param {number} midi
   * @param {number} when 絕對時間（ctx.currentTime 尺度）
   * @param {number} dur 秒
   * @param {number} gain
   */
  scheduleNote(voice, sfKey, midi, when, dur, gain = 1) {
    const map = this.buffers.get(sfKey)
    if (!map || !this.ctx) return
    // 找最接近的可用音（缺音時就近替代）
    let buf = map.get(midi)
    let rate = 1
    if (!buf) {
      for (let d = 1; d <= 4 && !buf; d++) {
        if (map.get(midi - d)) { buf = map.get(midi - d); rate = Math.pow(2, d / 12) }
        else if (map.get(midi + d)) { buf = map.get(midi + d); rate = Math.pow(2, -d / 12) }
      }
      if (!buf) return
    }
    const src = this.ctx.createBufferSource()
    src.buffer = buf
    src.playbackRate.value = rate
    const g = this.ctx.createGain()
    g.gain.value = gain
    // 輕微淡入淡出，避免爆音
    const t = when
    const attack = 0.008
    const release = Math.min(0.12, dur * 0.3)
    g.gain.setValueAtTime(0, t)
    g.gain.linearRampToValueAtTime(gain, t + attack)
    g.gain.setValueAtTime(gain, t + Math.max(attack, dur - release))
    g.gain.linearRampToValueAtTime(0, t + dur)
    src.connect(g)
    g.connect(this.buses[voice] ?? this.master)
    src.start(t)
    src.stop(t + dur + 0.05)
    return src
  }

  /** 現在的時間（排程基準） */
  now() {
    this.ensureContext()
    return this.ctx.currentTime
  }
}

export const engine = new SoundEngine()
