/**
 * player.js — 詩歌播放器核心
 *
 * 編制：
 *   🎹 主旋律鋼琴（melody bus → piano 音色）
 *   🎤 虛擬歌手（vocal bus → choir_aahs 聲樂音色，可開關＝「有人歌唱 / 純伴奏」）
 *   🎼 和弦伴奏（accomp bus → piano 音色，從和弦進行生成，可開關）
 *
 * 全部由 Web Audio 精準排程；卡拉OK行高亮由 rAF 對 playhead 計算。
 */
import { parseJianpu, keyToSemitones, buildTimeline } from './jianpu.js'
import { parseChordTimeline, generateAccompaniment, beatsPerBarOf } from './accompanist.js'
import { buildKaraoke } from './karaoke.js'
import { engine } from './sound.js'

const SF_PIANO = { key: 'piano', url: '/Thymn/HYMN2/soundfonts/acoustic_grand_piano-mp3.js' }
const SF_CHOIR = { key: 'choir', url: '/Thymn/HYMN2/soundfonts/choir_aahs-mp3.js' }

export class HymnPlayer {
  constructor() {
    this.song = null
    this.parsed = null
    this.melodyEvents = []
    this.accompEvents = []
    this.karaoke = []
    this.spb = 0.6
    this.totalSeconds = 0
    this.transpose = 0
    this.userTranspose = 0
    this.tempoPct = 100
    this.vocalOn = true
    this.accompOn = true
    this.melodyPianoOn = true
    this.playing = false
    this.sources = []
    this.startCtxTime = 0
    this.offsetSec = 0
    this.onEnd = null
    this.ready = false
  }

  /** 載入音色（首次呼叫後由 SW 快取，離線可用） */
  async ensureSounds() {
    await Promise.all([
      engine.loadSoundfont(SF_PIANO.key, SF_PIANO.url),
      engine.loadSoundfont(SF_CHOIR.key, SF_CHOIR.url)
    ])
  }

  /** 解析並建置整首歌的時間軸（純計算，無網路） */
  prepare(song) {
    this.song = song
    this.ready = false
    if (!song?.melody) {
      this.parsed = null
      return { ok: false, reason: 'no-score' }
    }
    this.parsed = parseJianpu(song.melody)
    this.transpose = keyToSemitones(song.key)
    this._rebuild()
    this.ready = true
    return { ok: true }
  }

  _bpm() {
    const base = this.song?.verseBpm || this.song?.tempo || 100
    return Math.max(30, (base * this.tempoPct) / 100)
  }

  _rebuild() {
    const song = this.song
    const bpm = this._bpm()
    const t = this.transpose + this.userTranspose
    const mel = buildTimeline(this.parsed, { transpose: t, bpm })
    this.melodyEvents = mel.events
    this.spb = 60 / bpm
    this.totalSeconds = mel.totalSeconds
    // 和弦伴奏
    const bpb = beatsPerBarOf(song.time)
    const segs = parseChordTimeline(song.chords, this.parsed.bars)
    const accBeats = generateAccompaniment(segs, { style: 'hymn', beatsPerBar: bpb })
    this.accompEvents = accBeats.map(e => ({
      midi: e.midi + t,
      start: e.startBeat * this.spb,
      end: (e.startBeat + e.durBeats) * this.spb,
      vel: e.vel ?? 0.5
    }))
    const accEnd = this.accompEvents.length ? Math.max(...this.accompEvents.map(e => e.end)) : 0
    this.totalSeconds = Math.max(this.totalSeconds, accEnd)
    // 卡拉OK（第 1 節跟唱）
    this.karaoke = buildKaraoke(this.parsed, song.stanzas || [], { verseIndex: this.followVerse ?? 1 })
  }

  setTranspose(semis) {
    this.userTranspose = semis
    if (this.parsed) this._rebuild()
  }

  setTempoPct(pct) {
    this.tempoPct = pct
    if (this.parsed) this._rebuild()
  }

  setFollowVerse(v) {
    this.followVerse = v
    if (this.parsed) this.karaoke = buildKaraoke(this.parsed, this.song.stanzas || [], { verseIndex: v })
  }

  /** 目前播放位置（秒） */
  playhead() {
    if (!this.playing) return this.offsetSec
    return Math.min(this.totalSeconds, this.offsetSec + (engine.now() - this.startCtxTime))
  }

  async play(fromSec = 0) {
    if (!this.ready || this.playing) return
    await this.ensureSounds()
    engine.ensureContext()
    engine.bus('melody', 0.95)
    engine.bus('vocal', this.vocalOn ? 0.9 : 0)
    engine.bus('accomp', this.accompOn ? 0.5 : 0)
    this.stopSources()
    const t0 = engine.now() + 0.12
    this.startCtxTime = t0 - fromSec
    this.offsetSec = fromSec
    this.sources = []
    for (const ev of this.melodyEvents) {
      if (ev.rest) continue
      const s = ev.start
      const e = ev.end
      if (e <= fromSec + 0.02) continue
      const start = Math.max(t0 + s - fromSec, t0)
      const dur = Math.max(0.12, (e - s) * 0.96)
      if (this.vocalOn) this.sources.push(engine.scheduleNote('vocal', 'choir', ev.midi, start, dur, 1.0))
      if (this.melodyPianoOn) this.sources.push(engine.scheduleNote('melody', 'piano', ev.midi, start, dur, 0.9))
    }
    for (const ev of this.accompEvents) {
      if (ev.end <= fromSec + 0.02) continue
      const start = Math.max(t0 + ev.start - fromSec, t0)
      const dur = Math.max(0.12, (ev.end - ev.start) * 0.94)
      this.sources.push(engine.scheduleNote('accomp', 'piano', ev.midi, start, dur, ev.vel))
    }
    this.playing = true
    // 結束偵測
    const remain = this.totalSeconds - fromSec
    if (this._endTimer) clearTimeout(this._endTimer)
    this._endTimer = setTimeout(() => {
      if (!this.playing) return
      this.playing = false
      this.offsetSec = 0
      this.onEnd?.()
    }, Math.max(200, (remain + 0.3) * 1000))
  }

  stopSources() {
    for (const s of this.sources) {
      try { s.stop(0) } catch {}
    }
    this.sources = []
    if (this._endTimer) { clearTimeout(this._endTimer); this._endTimer = null }
  }

  stop() {
    this.offsetSec = this.playhead()
    this.playing = false
    this.stopSources()
  }

  /** 停止並歸零 */
  reset() {
    this.playing = false
    this.stopSources()
    this.offsetSec = 0
  }
}

export const player = new HymnPlayer()
