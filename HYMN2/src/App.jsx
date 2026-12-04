import React, { useEffect, useMemo, useRef, useState } from 'react'
import { BOOKS, loadAll, searchSongs } from './lib/hymndata.js'
import { player } from './lib/player.js'
import { locateKaraoke } from './lib/karaoke.js'

export default function App() {
  const [songs, setSongs] = useState(null)
  const [loadErr, setLoadErr] = useState('')
  const [bookId, setBookId] = useState(1)
  const [view, setView] = useState('pad') // pad | list
  const [query, setQuery] = useState('')
  const [entry, setEntry] = useState('')
  const [song, setSong] = useState(null)
  const [playing, setPlaying] = useState(false)
  const [vocal, setVocal] = useState(true)
  const [accomp, setAccomp] = useState(true)
  const [melodyPiano, setMelodyPiano] = useState(false)
  const [transpose, setTranspose] = useState(0)
  const [tempoPct, setTempoPct] = useState(100)
  const [curLine, setCurLine] = useState(-1)
  const [soundStatus, setSoundStatus] = useState('')
  const rafRef = useRef(0)
  const lineRefs = useRef([])

  useEffect(() => {
    loadAll().then(d => setSongs(d.songs)).catch(e => setLoadErr(String(e)))
  }, [])

  const bookSongs = useMemo(
    () => (songs || []).filter(s => s.book === bookId).sort((a, b) => a.code - b.code),
    [songs, bookId]
  )
  const results = useMemo(() => (query.trim() ? searchSongs(songs || [], query).slice(0, 60) : null), [query, songs])
  const hasScore = !!(song?.melody)

  // 播放位置 → 卡拉OK行
  useEffect(() => {
    if (!playing) { setCurLine(-1); return }
    const tick = () => {
      const sec = player.playhead()
      const { line } = locateKaraoke(player.karaoke || [], sec, player.spb)
      const idx = line ? (player.karaoke || []).indexOf(line) : -1
      setCurLine(prev => (prev === idx ? prev : idx))
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafRef.current)
  }, [playing])

  // 當前行捲動到畫面中
  useEffect(() => {
    if (curLine >= 0 && lineRefs.current[curLine]) {
      lineRefs.current[curLine].scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [curLine])

  const openSong = (s) => {
    player.reset()
    setPlaying(false)
    setSong(s)
    if (s.melody) {
      player.prepare(s)
      player.vocalOn = vocal
      player.accompOn = accomp
      player.melodyPianoOn = melodyPiano
      player.userTranspose = transpose
      player.tempoPct = tempoPct
      player._rebuild?.()
      player.onEnd = () => setPlaying(false)
    }
  }

  const togglePlay = async () => {
    if (!hasScore) return
    if (playing) {
      player.stop()
      setPlaying(false)
    } else {
      setSoundStatus('載入音色…')
      try {
        await player.play(player.playing ? player.playhead() : player.offsetSec || 0)
        setSoundStatus('')
        setPlaying(true)
      } catch (e) {
        setSoundStatus('播放失敗：' + e.message)
      }
    }
  }

  const applySetting = (fn) => {
    fn()
    if (playing) {
      const pos = player.playhead()
      player.playing = false
      player.stopSources()
      player.play(pos).then(() => setPlaying(true))
    }
  }

  const pressDigit = (d) => setEntry(e => (e + d).slice(0, 4))
  const confirmEntry = () => {
    const n = parseInt(entry, 10)
    if (!n) return
    const hit = bookSongs.find(s => s.code === n)
    if (hit) { openSong(hit); setEntry('') } else { setEntry('') }
  }

  if (loadErr) {
    return <div className="center-msg"><h2>載入失敗</h2><p>{loadErr}</p><p>請確認網路後重新整理（首次載入後即可離線）。</p></div>
  }
  if (!songs) {
    return <div className="center-msg"><h2>載入中…</h2><p>首次載入後即可離線使用</p></div>
  }

  const displaySong = song
  const bookName = BOOKS.find(b => b.id === (displaySong?.book ?? bookId))?.name

  return (
    <div className="app">
      <header className="topbar">
        <h1>召會詩歌本 <span className="badge">鋼琴伴奏版</span></h1>
        {soundStatus && <span className="sound-status">{soundStatus}</span>}
      </header>

      {!displaySong && (
        <section className="picker">
          <nav className="book-tabs">
            {BOOKS.map(b => (
              <button key={b.id} className={b.id === bookId ? 'on' : ''} onClick={() => setBookId(b.id)}>
                {b.short}
              </button>
            ))}
          </nav>

          <div className="toolbar">
            <div className="seg">
              <button className={view === 'pad' ? 'on' : ''} onClick={() => setView('pad')}>數字鍵盤</button>
              <button className={view === 'list' ? 'on' : ''} onClick={() => setView('list')}>目錄</button>
            </div>
            <input
              className="search"
              placeholder="搜尋歌名或歌詞…"
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
          </div>

          {results ? (
            <ul className="song-list">
              {results.map(s => (
                <li key={s.id}>
                  <button onClick={() => openSong(s)}>
                    <span className="code">{s.book}-{s.code}</span>
                    <span className="title">{s.title}</span>
                    {s.melody && <span className="score-tag">♪</span>}
                  </button>
                </li>
              ))}
              {results.length === 0 && <li className="empty">找不到對應的歌詞</li>}
            </ul>
          ) : view === 'pad' ? (
            <div className="pad-wrap">
              <div className="entry">{entry || <span className="ph">請輸入號碼</span>}</div>
              <div className="pad">
                {[1, 2, 3, 4, 5, 6, 7, 8, 9].map(d => (
                  <button key={d} onClick={() => pressDigit(d)}>{d}</button>
                ))}
                <button className="fn" onClick={() => setEntry('')}>清除</button>
                <button onClick={() => pressDigit('0')}>0</button>
                <button className="fn ok" onClick={confirmEntry}>確認</button>
              </div>
            </div>
          ) : (
            <ul className="song-list">
              {bookSongs.map(s => (
                <li key={s.id}>
                  <button onClick={() => openSong(s)}>
                    <span className="code">{s.code}</span>
                    <span className="title">{s.title}</span>
                    {s.melody && <span className="score-tag">♪</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {displaySong && (
        <section className="lyrics-view">
          <div className="song-head">
            <button className="back" onClick={() => { player.reset(); setPlaying(false); setSong(null) }}>← 目錄</button>
            <h2>{bookName} {displaySong.code}</h2>
            <p className="title">{displaySong.title}</p>
            <p className="meta">
              {displaySong.composer && <span>{displaySong.composer}　</span>}
              {displaySong.key && <span>{displaySong.key}</span>}
              {hasScore && <span className="score-tag big">♪ 有樂譜</span>}
              {!hasScore && <span className="noscore">此首尚無樂譜（純歌詞）</span>}
            </p>
          </div>

          <div className="lyrics">
            {(displaySong.stanzas?.length
              ? displaySong.stanzas.flatMap((st, si) => [
                  ...(st.type === 'chorus' ? [{ text: '（副歌）', chorusLabel: true }] : []),
                  ...st.lines.map(l => ({ ...l, chorus: st.type === 'chorus' }))
                ])
              : displaySong.linesText.map(t => ({ text: t }))
            ).map((l, i) => {
              if (l.chorusLabel) return <div key={i} className="chorus-label">— 副歌 —</div>
              const kIdx = player.karaoke.findIndex(k => k.text === l.text && (!k.isChorus === !l.chorus))
              const active = playing && curLine >= 0 && kIdx === curLine
              return (
                <p
                  key={i}
                  ref={el => (lineRefs.current[i] = el)}
                  className={`line ${l.chorus ? 'is-chorus' : ''} ${active ? 'active' : ''}`}
                >
                  {l.text}
                </p>
              )
            })}
          </div>

          {hasScore && (
            <div className="player-bar">
              <button className="play" onClick={togglePlay}>{playing ? '⏸' : '▶'}</button>
              <button className={vocal ? 'on' : ''} onClick={() => { setVocal(v => { player.vocalOn = !v; return !v }) }} title="虛擬歌手（跟唱導唱）">🎤</button>
              <button className={accomp ? 'on' : ''} onClick={() => { setAccomp(v => { player.accompOn = !v; return !v }) }} title="鋼琴伴奏">🎹</button>
              <button className={melodyPiano ? 'on' : ''} onClick={() => { setMelodyPiano(v => { player.melodyPianoOn = !v; return !v }) }} title="主旋律鋼琴">🎵</button>
              <div className="knob">
                <span>調</span>
                <button onClick={() => applySetting(() => { const v = transpose - 1; setTranspose(v); player.setTranspose(v) })}>−</button>
                <b>{transpose > 0 ? '+' : ''}{transpose}</b>
                <button onClick={() => applySetting(() => { const v = transpose + 1; setTranspose(v); player.setTranspose(v) })}>＋</button>
              </div>
              <div className="knob">
                <span>速</span>
                <button onClick={() => applySetting(() => { const v = Math.max(60, tempoPct - 5); setTempoPct(v); player.setTempoPct(v) })}>−</button>
                <b>{tempoPct}%</b>
                <button onClick={() => applySetting(() => { const v = Math.min(140, tempoPct + 5); setTempoPct(v); player.setTempoPct(v) })}>＋</button>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  )
}
