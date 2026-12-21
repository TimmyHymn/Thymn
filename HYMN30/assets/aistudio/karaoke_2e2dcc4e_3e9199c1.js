/* Score-driven hymn player.
 *
 * The score JSON contains the melody, chords, lyric timing and printed lyric
 * lines.  Nothing here is a rendered recording: the piano is performed live
 * from the score with a tiny sampled piano (13 notes, pitched on the fly), and
 * the karaoke line is read from the same score, so audio and subtitles always
 * share one clock.
 */
(function (global) {
  'use strict';

  var SAMPLE_ROOTS = [];
  for (var r = 32; r <= 84; r += 4) SAMPLE_ROOTS.push(r);

  /* symbol -> left-hand root + right-hand voicing (same voicings as the
     FluidSynth reference render, so the harmony is unchanged) */
  var CHORDS = {
    Ab: { root: 44, voicing: [56, 60, 63, 68] },
    Db: { root: 37, voicing: [49, 53, 56, 61] },
    Bb7: { root: 46, voicing: [53, 58, 62, 68] },
    Eb: { root: 39, voicing: [51, 55, 58, 63] },
    C: { root: 48, voicing: [55, 60, 64, 67] },
    C7: { root: 48, voicing: [55, 58, 64, 67] },
    Fm: { root: 41, voicing: [53, 56, 60, 65] },
    Eb7: { root: 39, voicing: [51, 55, 58, 61] },
    Ab_final: { root: 44, voicing: [44, 51, 56, 60, 63] }
  };

  /* full chord table on demand: "Fm7", "G", "Bbmaj7", "Absus4", "Db_final" ... */
  var NOTE_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  var QUALITY_IVS = {
    '': [0, 4, 7], m: [0, 3, 7], 7: [0, 4, 7, 10], m7: [0, 3, 7, 10],
    maj7: [0, 4, 7, 11], dim: [0, 3, 6], dim7: [0, 3, 6, 9],
    aug: [0, 4, 8], sus4: [0, 5, 7], sus2: [0, 2, 7],
    '6': [0, 4, 7, 9], m6: [0, 3, 7, 9], '9': [0, 4, 7, 10, 14],
    add9: [0, 4, 7, 14], m9: [0, 3, 7, 10, 14], sus: [0, 5, 7], '5': [0, 7]
  };

  function pcMidiAtLeast(pc, low) {
    return low + ((pc - low) % 12 + 12) % 12;
  }

  function chordOf(symbol) {
    var c = CHORDS[symbol];
    if (c) return c;
    if (!symbol) return null;
    var final = /_final$/.test(symbol);
    var body = final ? symbol.replace(/_final$/, '') : symbol;
    var bassPc = null;
    var slash = body.indexOf('/');
    if (slash >= 0) {
      var bm = /^([A-G])(b|#)?/.exec(body.slice(slash + 1));
      if (!bm || NOTE_PC[bm[1]] == null) return null;
      bassPc = (NOTE_PC[bm[1]] + (bm[2] === 'b' ? 11 : bm[2] === '#' ? 1 : 0)) % 12;
      body = body.slice(0, slash);
    }
    var m = /^([A-G])(b|#)?(.*)$/.exec(body);
    if (!m) return null;
    var pc = NOTE_PC[m[1]];
    if (pc == null) return null;
    if (m[2] === 'b') pc = (pc + 11) % 12;
    else if (m[2] === '#') pc = (pc + 1) % 12;
    var ivals = QUALITY_IVS[m[3]];
    if (!ivals) return null;
    var chordRoot = 36 + pc;                   /* voicing register */
    var root = (bassPc != null ? 36 + bassPc : chordRoot);   /* LH bass (slash note) */
    var voicing = [];
    for (var i = 0; i < ivals.length; i++) {
      voicing.push(pcMidiAtLeast((pc + ivals[i]) % 12, chordRoot + 12));
    }
    voicing.push(chordRoot + 24);              /* top root */
    if (final) voicing = [chordRoot].concat(voicing).slice(0, 5);
    return { root: root, voicing: voicing };
  }

  function prettyChord(symbol) {
    if (!symbol) return '';
    if (symbol === 'Ab_final') return 'A\u266d';
    return symbol.replace('b', '\u266d').replace('#', '\u266f');
  }

  function beatsPerBar(time) {
    var m = /^(\d+)\s*\/\s*(\d+)$/.exec(time || '');
    if (!m) return 4;
    var n = parseInt(m[1], 10), d = parseInt(m[2], 10);
    if (d === 8) return n / 2;
    if (d === 2) return n * 2;
    return n;
  }

  /* 補齊樂譜省略的休止符（小節中段空白、完整小節後缺第 1 拍休止、非弱起小節尾缺拍），
     與簡譜及和弦節拍對齊，避開弱起／切分／明確縮減小節。 */
  function normalizeMelodyNotes(notes, chords, timeSig) {
    if (!notes || !notes.length) return [];
    var sorted = notes.slice().sort(function (a, b) {
      var ab = a.bar == null ? 1 : a.bar, bb = b.bar == null ? 1 : b.bar;
      if (ab !== bb) return ab - bb;
      return (a.beat || 1) - (b.beat || 1);
    });
    var bpbBar = beatsPerBar(timeSig);
    var byBar = {};
    var bars = [];
    sorted.forEach(function (n) {
      var b = n.bar == null ? 1 : n.bar;
      if (!byBar[b]) { byBar[b] = []; bars.push(b); }
      byBar[b].push(n);
    });
    bars.sort(function (a, b) { return a - b; });
    if (!bars.length) return sorted;

    var hist = {};
    var startI = bars.length > 2 ? 1 : 0;
    var endI = bars.length > 2 ? bars.length - 1 : bars.length;
    for (var hi = startI; hi < endI; hi++) {
      var arrH = byBar[bars[hi]];
      var maxEH = 0;
      for (var hj = 0; hj < arrH.length; hj++) {
        var eh = (arrH[hj].beat || 1) + (arrH[hj].beats || 0) - 1;
        if (eh > maxEH) maxEH = eh;
      }
      var q = Math.round(maxEH * 4) / 4;
      if (q > 0) hist[q] = (hist[q] || 0) + 1;
    }
    var fullBar = bpbBar;
    var bestCnt = -1, bestVal = bpbBar;
    Object.keys(hist).forEach(function (k) {
      var v = parseFloat(k), cnt = hist[k];
      if (cnt > bestCnt || (cnt === bestCnt && v > bestVal)) {
        bestCnt = cnt; bestVal = v;
      }
    });
    if (bestCnt > 0) fullBar = bestVal;

    var chordEndAtBar = {};
    (chords || []).forEach(function (c) {
      var rem = c.beats || 0, cb = c.bar == null ? 1 : c.bar, sb = c.beat || 1, guard = 0;
      while (rem > 0.05 && guard++ < 32) {
        var take = Math.min(rem, Math.max(0.25, fullBar - (sb - 1)));
        var endInB = (sb - 1) + take;
        if (chordEndAtBar[cb] == null || endInB > chordEndAtBar[cb]) chordEndAtBar[cb] = endInB;
        rem -= take; cb++; sb = 1;
      }
    });

    function barSpan(b) {
      var arr = byBar[b];
      var minBeat = arr[0].beat || 1, maxEnd = 0, sumBeats = 0;
      var pitchedMaxEnd = 0, pitchedSum = 0;
      for (var i = 0; i < arr.length; i++) {
        var e = (arr[i].beat || 1) + (arr[i].beats || 0) - 1;
        if (e > maxEnd) maxEnd = e;
        sumBeats += (arr[i].beats || 0);
        if (!arr[i].rest && arr[i].midi > 0) {
          if (e > pitchedMaxEnd) pitchedMaxEnd = e;
          pitchedSum += (arr[i].beats || 0);
        }
      }
      return { minBeat: minBeat, maxEnd: maxEnd, sumBeats: sumBeats, pitchedMaxEnd: pitchedMaxEnd, pitchedSum: pitchedSum };
    }

    var firstSpan = barSpan(bars[0]);
    var lastSpan = barSpan(bars[bars.length - 1]);
    var repeatLateCount = 0;
    for (var ri = 1; ri < bars.length; ri++) {
      var rPrev = barSpan(bars[ri - 1]);
      var rCur = barSpan(bars[ri]);
      var prevOverflow = Math.max(0, rPrev.maxEnd - fullBar);
      if (rPrev.maxEnd >= fullBar - 0.05 && rCur.minBeat > 1.05 + prevOverflow) {
        repeatLateCount++;
      }
    }
    var pickupSumMatch = firstSpan.minBeat <= 1.05 && firstSpan.sumBeats <= fullBar * 0.5 + 0.05 &&
      lastSpan.maxEnd < fullBar - 0.05 && Math.abs((firstSpan.sumBeats + lastSpan.maxEnd) - fullBar) <= 0.6;
    var pickupPitchedMatch = firstSpan.minBeat <= 1.05 && firstSpan.pitchedSum <= fullBar * 0.5 + 0.05 &&
      lastSpan.pitchedMaxEnd < fullBar - 0.05 && Math.abs((firstSpan.pitchedSum + lastSpan.pitchedMaxEnd) - fullBar) <= 0.6;
    var secondSpan = bars.length > 1 ? barSpan(bars[1]) : null;
    var firstArr = byBar[bars[0]] || [];
    var firstEndsWithRest = firstArr.length > 0 && !!firstArr[firstArr.length - 1].rest;
    var pickupBeforeFullBar =
      firstSpan.minBeat <= 1.05 &&
      firstSpan.sumBeats > 0 &&
      firstSpan.sumBeats <= fullBar * 0.5 + 0.05 &&
      !firstEndsWithRest &&
      !!secondSpan &&
      secondSpan.minBeat <= 1.05 &&
      secondSpan.maxEnd >= fullBar - 0.05;
    var isOpeningPickupBar0 =
      (firstSpan.minBeat > 1.05 && !(repeatLateCount >= 2 && lastSpan.maxEnd >= fullBar - 0.05)) ||
      (bars[0] === 0 && firstSpan.sumBeats < fullBar - 0.05) ||
      pickupSumMatch ||
      pickupPitchedMatch ||
      pickupBeforeFullBar;
    var isPickupSong = isOpeningPickupBar0 && lastSpan.pitchedMaxEnd < fullBar - 0.05;

    var out = [];
    for (var bi = 0; bi < bars.length; bi++) {
      var b = bars[bi];
      var arr = byBar[b];
      var curSpan = barSpan(b);
      var firstBeat = arr[0].beat || 1;
      var sampleSec = arr[0].sec;

      var insertLeading = false;
      var leadStartBeat = 1;
      if (firstBeat > 1.05) {
        if (bi > 0) {
          var prevSpan = barSpan(bars[bi - 1]);
          var pOver = Math.max(0, prevSpan.maxEnd - fullBar);
          if (prevSpan.maxEnd >= fullBar - 0.05 && (firstBeat - 1) > pOver + 0.05) {
            insertLeading = true;
            leadStartBeat = 1 + pOver;
          }
        } else if (!isOpeningPickupBar0 && repeatLateCount >= 2 && lastSpan.maxEnd >= fullBar - 0.05) {
          insertLeading = true;
          leadStartBeat = 1;
        }
      }
      if (insertLeading && firstBeat - leadStartBeat > 0.05) {
        out.push({
          bar: b, beat: leadStartBeat,
          beats: Math.round((firstBeat - leadStartBeat) * 10000) / 10000,
          rest: true, deg: 0, midi: 0, sec: sampleSec, _synth: true
        });
      }

      var cursor = firstBeat;
      for (var ni = 0; ni < arr.length; ni++) {
        var n = arr[ni];
        var nb = n.beat || 1, nd = n.beats || 0;
        if (nb > cursor + 0.05) {
          out.push({
            bar: b, beat: cursor,
            beats: Math.round((nb - cursor) * 10000) / 10000,
            rest: true, deg: 0, midi: 0, sec: n.sec, _synth: true
          });
        }
        out.push(n);
        if (nb + nd > cursor) cursor = nb + nd;
      }

      var barEnd = cursor - 1;
      var prevSpan2 = bi > 0 ? barSpan(bars[bi - 1]) : null;
      var nextSpan = (bi + 1 < bars.length) ? barSpan(bars[bi + 1]) : null;
      var prevPairSplit = !!(prevSpan2 && prevSpan2.minBeat <= 1.05 && prevSpan2.sumBeats < fullBar - 0.05 &&
        Math.abs((prevSpan2.sumBeats + curSpan.sumBeats) - fullBar) < 0.08);
      var nextPairSplit = !!(nextSpan && nextSpan.minBeat <= 1.05 && nextSpan.sumBeats < fullBar - 0.05 &&
        Math.abs((curSpan.sumBeats + nextSpan.sumBeats) - fullBar) < 0.08);
      var chCov = chordEndAtBar[b];
      var chordContradicts = (chCov != null && chCov < fullBar - 0.05 && Math.abs(chCov - barEnd) < 0.15);

      if (barEnd < fullBar - 0.05 &&
          firstBeat <= 1.05 &&
          !(bi === 0 && isOpeningPickupBar0) &&
          !(isPickupSong && bi === bars.length - 1) &&
          !(nextSpan && nextSpan.minBeat > 1.05) &&
          !prevPairSplit &&
          !nextPairSplit &&
          !chordContradicts) {
        var restBeats = Math.round((fullBar - barEnd) * 10000) / 10000;
        if (restBeats > 0.05) {
          out.push({
            bar: b, beat: barEnd + 1, beats: restBeats,
            rest: true, deg: 0, midi: 0, sec: sampleSec, _synth: true
          });
        }
      }
    }
    return out;
  }

  function isHan(ch) {
    return /[\u3400-\u9fff]/.test(ch);
  }

  function splitLines(text) {
    var lines = [], cur = '';
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      cur += ch;
      if (ch === '，' || ch === '。' || ch === '；' || ch === '、') {
        if (cur.length >= 7 || ch === '。') {
          lines.push(cur);
          cur = '';
        }
      }
    }
    if (cur) lines.push(cur);
    if (!lines.length) lines = [text];
    var merged = [];
    for (var i = 0; i < lines.length; i++) {
      if (merged.length && merged[merged.length - 1].length + lines[i].length <= 8) {
        merged[merged.length - 1] += lines[i];
      } else {
        merged.push(lines[i]);
      }
    }
    return merged;
  }

  function ensureMobileDisplayLines(rawLines, text) {
    var list = (Array.isArray(rawLines) && rawLines.length) ? rawLines : (text ? [text] : []);
    var out = [];
    var countHan = function (s) {
      var m = String(s || '').match(/[\u3400-\u9fff]/g);
      return m ? m.length : 0;
    };
    for (var i = 0; i < list.length; i++) {
      var line = String(list[i] || '').trim().replace(/;/g, '；').replace(/,(?=[\u3400-\u9fff])/g, '，');
      if (!line) continue;
      if (countHan(line) <= 16) {
        out.push(line);
        continue;
      }
      var clauses = (line.match(/[^，。；：！？]*[，。；：！？]+|[^，。；：！？]+/g) || []).map(function (c) { return c.trim(); }).filter(Boolean);
      if (clauses.length > 1) {
        var cur = '';
        for (var j = 0; j < clauses.length; j++) {
          var cl = clauses[j];
          if (!cur) cur = cl;
          else if (countHan(cur + cl) <= 12) cur += cl;
          else { out.push(cur); cur = cl; }
        }
        if (cur) out.push(cur);
      } else {
        out.push(line);
      }
    }
    return out.length ? out : list;
  }

  function lowerBound(events, t) {
    var lo = 0, hi = events.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (events[mid].t < t - 0.0001) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /* 主音大於輔助音：旋律的力度隨音符時值遞減。半拍（含）以上唱滿力度；
     三連音、十六分音符等快速輔助音按比例收小，讓主音的字浮出來。 */
  function melodyVel(beats, base) {
    var f = Math.min(1, 0.3 + 0.7 * (beats / 0.5));
    return base * f;
  }

  /* ---------------------------------------------------------------- song -- */

  /* 新格式（多段式、詩節＋副歌、逐字對位）：score.sections / form / chorus */
  function buildSongSections(score) {
    var spb = 60 / score.bpm;
    var bpb = beatsPerBar(score.time);
    var events = [];
    var chordTimeline = [];

    var minBar = null;
    (score.melody || []).forEach(function (n) {
      if (n.bar != null && (minBar === null || n.bar < minBar)) minBar = n.bar;
    });
    (score.chords || []).forEach(function (c) {
      if (c.bar != null && (minBar === null || c.bar < minBar)) minBar = c.bar;
    });
    var barBase = (minBar === 0) ? 0 : 1;
    function beatOf(bar, beat) { return ((bar - barBase) * bpb + (beat - 1)); }

    var melSeq = [];
    score.melody.forEach(function (n) {
      if (n.rest || !(n.midi > 0)) return;
      melSeq.push({
        pos: beatOf(n.bar, n.beat), midi: n.midi, beats: n.beats,
        lyric: (n.lyric == null ? null : n.lyric)
      });
    });
    melSeq.sort(function (a, b) { return a.pos - b.pos; });
    var prevLyrS = null;
    for (var mi = 0; mi < melSeq.length; mi++) {
      var mc = melSeq[mi], mTotal = mc.beats, mj = mi;
      while (mj + 1 < melSeq.length) {
        var mnx = melSeq[mj + 1];
        var mEnd = melSeq[mj].pos + melSeq[mj].beats;
        if (mnx.midi === mc.midi && mnx.lyric != null && mnx.lyric === mc.lyric &&
            Math.abs(mnx.pos - mEnd) < 0.05) {
          mTotal = (mnx.pos + mnx.beats) - mc.pos;
          mj++;
        } else break;
      }
      var mDur = mTotal;
      if (mj + 1 < melSeq.length) {
        var mGap = melSeq[mj + 1].pos - (mc.pos + mTotal);
        if (mGap > -0.05 && mGap < 0.3) mDur = mTotal + 0.06;
      }
      var mVel = melodyVel(mTotal, 1.05);
      if (mc.lyric != null && prevLyrS === mc.lyric) mVel *= 0.85;
      events.push({
        t: mc.pos * spb, beat: mc.pos, midi: mc.midi,
        dur: Math.max(0.12, mDur * spb),
        vel: mVel, pan: 0, kind: 'melody'
      });
      prevLyrS = mc.lyric;
      mi = mj;
    }

    score.chords.forEach(function (c) {
      var start = beatOf(c.bar, c.beat);
      var beats = c.beats;
      chordTimeline.push({ start: start, end: start + beats, symbol: prettyChord(c.symbol) });
      /* hardcoded table first, generic parser as fallback: without the
         fallback every chord outside CHORDS was silently dropped (77% of
         the library played with no accompaniment at all). */
      var cd = CHORDS[c.symbol] || chordOf(c.symbol);
      if (!cd) {
        if (window.console) console.warn('[karaoke] unparsable chord symbol:', c.symbol);
        return;
      }
      /* walk multi-bar chords bar by bar so the harmony never stops */
      var p = 0;
      while (p < beats - 0.001) {
        var seg = Math.min(bpb, beats - p);
        var lead = p === 0;
        events.push({ t: (start + p) * spb, beat: start + p, midi: cd.root,
          dur: Math.min(seg, 2) * 0.9 * spb, vel: (lead ? 0.25 : 0.23),
          pan: -0.22, kind: 'bass' });
        if (bpb >= 4 && seg >= 4) {
          events.push({ t: (start + p + 2) * spb, beat: start + p + 2,
            midi: cd.root + 7, dur: 2 * 0.9 * spb, vel: 0.2, pan: -0.22, kind: 'bass' });
        } else if (bpb === 3 && seg >= 3) {
          events.push({ t: (start + p + 2) * spb, beat: start + p + 2,
            midi: cd.root + 7, dur: 1 * 0.9 * spb, vel: 0.18, pan: -0.22, kind: 'bass' });
        }
        var offs = [0];
        if (seg >= 2) offs.push(bpb >= 4 ? 2 : 1);
        if (bpb === 3 && seg >= 3) offs.push(2);
        offs.forEach(function (off) {
          if (off >= seg - 0.001) return;
          var d = Math.min(seg - off, 2) * 0.9;
          cd.voicing.forEach(function (v, i) {
            events.push({ t: (start + p + off + i * 0.013) * spb,
              beat: start + p + off + i * 0.013, midi: v, dur: d * spb,
              vel: (off === 0 ? 0.21 : 0.14), pan: 0.12, kind: 'chord' });
          });
        });
        p += bpb;
      }
    });

    var verses = [];
    var chorusNoSec = 0;
    score.sections.forEach(function (s, si) {
      var isChorus = s.type === 'chorus';
      var cIdx = isChorus ? chorusNoSec++ : -1;
      var text = isChorus ? ((score.choruses && score.choruses[cIdx]) || (score.chorus || '')) : (score.verses[s.verse] || '');
      var rawLines = isChorus ? ((score.display_choruses && score.display_choruses[cIdx]) || (score.display_chorus && score.display_chorus.length ? score.display_chorus : splitLines(text)))
        : ((score.display && score.display[s.verse]) || splitLines(text));
      rawLines = ensureMobileDisplayLines(rawLines, text);
      /* 字元編號必須整節連號（與旋律的 lyric 欄位同一套編號） */
      var n = 0;
      var lines = rawLines.map(function (line) {
        return Array.from(line).map(function (ch) {
          return { ch: ch, idx: isHan(ch) ? n++ : -1 };
        });
      });
      var secStartBeat = (s.start - 1) * bpb;
      var chars = [];
      score.melody.forEach(function (n) {
        if (n.sec !== si || n.lyric == null || n.lyric < 0) return;
        var b = beatOf(n.bar, n.beat) - secStartBeat;
        var e = b + n.beats;
        if (!chars[n.lyric]) chars[n.lyric] = { start: b, end: e };
        else {
          if (b < chars[n.lyric].start) chars[n.lyric].start = b;
          if (e > chars[n.lyric].end) chars[n.lyric].end = e;
        }
      });
      verses.push({
        index: isChorus ? -1 : s.verse,
        start: secStartBeat, end: (s.end - 1) * bpb,
        text: text, lines: lines, chars: chars, display: rawLines
      });
    });

    events.sort(function (a, b) { return a.t - b.t; });
    chordTimeline.sort(function (a, b) { return a.start - b.start; });

    var totalBars = (score.structure && score.structure.total_bars) || 16;
    var song = {
      score: score, spb: spb, bpb: bpb, events: events, chords: chordTimeline,
      sections: score.sections, verses: verses, verseStarts: [],
      duration: totalBars * bpb * spb,
      sectionAt: function (beat) {
        for (var i = 0; i < score.sections.length; i++) {
          var s = score.sections[i];
          if (beat >= (s.start - 1) * bpb && beat < (s.end - 1) * bpb) return s;
        }
        return score.sections[score.sections.length - 1];
      },
      chordAt: function (beat) {
        var hit = null;
        for (var i = 0; i < chordTimeline.length; i++) {
          if (chordTimeline[i].start <= beat + 0.0001) hit = chordTimeline[i];
          else break;
        }
        return hit;
      }
    };
    verses.forEach(function (v, i) {
      if (v.index >= 0 && !song.verseStarts[v.index]) song.verseStarts[v.index] = v.start;
      song.verses[i].sectionIndex = i;
      if (score.sections[i]) score.sections[i].vi = i;
    });
    return song;
  }

  function buildSong(score, accStyle) {
    if (score.sections && score.form) return buildSongSections(score);
    return buildSongClassic(score, accStyle);
  }

  function buildSongClassic(score, accStyle) {
    accStyle = accStyle || 'classic';
    var spb = 60 / score.bpm;
    var bpb = beatsPerBar(score.time);
    var events = [];
    var chordTimeline = [];

    /* ---- cumulative bar timeline (using normalized melody notes) ---------- */
    function buildBarMap(notes) {
      var sums = {}, origin = {};
      (notes || []).forEach(function (n) {
        var b = n.bar == null ? 1 : n.bar;
        var nb = n.beat || 1;
        if (origin[b] == null || nb < origin[b]) origin[b] = nb;
        sums[b] = (sums[b] || 0) + (n.beats || 0);
      });
      var cum = {}, t = 0;
      Object.keys(sums).map(Number).sort(function (a, b) { return a - b; })
        .forEach(function (b) { cum[b] = t; t += sums[b]; });
      return { cum: cum, origin: origin, total: t };
    }
    var normMelody = normalizeMelodyNotes(score.melody, score.chords, score.time);
    var normChorus = normalizeMelodyNotes(score.melody_chorus, score.chords_chorus, score.time);
    var vMap = buildBarMap(normMelody);
    var cMap = buildBarMap(normChorus);
    function barStartOf(isChorus, bar) {
      var m = isChorus ? cMap : vMap;
      return m.cum[bar] != null ? m.cum[bar] : (bar - 1) * bpb;
    }
    function timeOf(isChorus, bar, beat) {
      var m = isChorus ? cMap : vMap;
      var c0 = m.cum[bar];
      if (c0 == null) c0 = (bar - 1) * bpb;
      var orig = m.origin[bar] != null ? m.origin[bar] : 1;
      return c0 + (beat - orig);
    }
    function clampChordSpan(isChorus, c) {
      var m = isChorus ? cMap : vMap;
      var b = c.bar == null ? 1 : c.bar;
      var barStart = barStartOf(isChorus, b);
      var orig = m.origin[b] != null ? m.origin[b] : 1;
      var rawPos = barStart + ((c.beat || 1) - orig);
      var rawEnd = rawPos + (c.beats || 0);
      if (rawEnd <= barStart + 0.001) return null;
      if (rawPos < barStart) {
        return { pos: barStart, beats: rawEnd - barStart };
      }
      return { pos: rawPos, beats: c.beats || 0 };
    }

    /* ---- expression layer (from the score's expr, computed from the text) */
    var expr = score.expr || {};
    var MOODS = {
      majestic: { dyn: 1.00, top: 0, dens: 1.00 },
      bright: { dyn: 1.05, top: 12, dens: 0.92 },
      solemn: { dyn: 0.94, top: -12, dens: 1.00 },
      tender: { dyn: 0.88, top: 0, dens: 0.72 }
    };
    var mood = MOODS[expr.mood] || MOODS.majestic;
    var SHAPE_BONUS = { settle: -0.06, accent: 0.10, lift: 0.05,
                        hold: 0.0, continue: 0.0 };
    function shapeOf(line) {
      var last = "";
      for (var i = line.length - 1; i >= 0; i--) {
        var c = line[i].ch;
        if (c && !isHan(c) && c.trim()) { last = c; break; }
      }
      return SHAPE_BONUS[last] !== undefined ? last : "continue";
    }

    function range(a, b) {
      var r = [];
      for (var i = a; i <= b; i++) r.push(i);
      return r;
    }

    function add(beat, midi, durBeats, vel, pan, kind, inst) {
      events.push({
        t: beat * spb, beat: beat, midi: midi,
        dur: Math.max(0.12, durBeats * spb),
        vel: vel, pan: pan || 0, kind: kind || 'chord',
        inst: inst || 'piano'
      });
    }

    function addBlock(beat, beats, symbol, scale, inst) {
      scale = scale == null ? 1 : scale;
      var c = chordOf(symbol);
      if (!c) return;
      chordTimeline.push({ start: beat, end: beat + beats, symbol: prettyChord(symbol) });
      /* One chord symbol can cover several bars (a held harmony).  Walk it
         bar by bar: a single attack at its start would leave the second bar
         silent -- that is what made the accompaniment "pause" mid-verse. */
      var skipTop = mood.dens < 1;     /* tender: drop the voicing's top note */
      var p = 0;
      while (p < beats - 0.001) {
        var seg = Math.min(bpb, beats - p);
        var lead = p === 0;
        var rootDur = Math.min(seg, 2) * 0.98;
        add(beat + p, c.root, rootDur, (lead ? 0.25 : 0.23) * scale, -0.22, 'bass');
        if (bpb >= 4 && seg >= 4) {
          add(beat + p + 2, c.root + 7, 2 * 0.98, 0.2 * scale, -0.22, 'bass');
        } else if (bpb === 3 && seg >= 3) {
          add(beat + p + 2, c.root + 7, 1 * 0.98, 0.18 * scale, -0.22, 'bass');
        }
        /* a pianist keeps the right hand moving: a sustained voicing on the
           downbeat, then lighter re-strikes on the following beats (in 3/4
           that is the waltz pulse on beats two and three) */
        var offs = [0];
        if (seg >= 2) offs.push(bpb >= 4 ? 2 : 1);
        if (bpb === 3 && seg >= 3) offs.push(2);
        offs.forEach(function (off) {
          if (off >= seg - 0.001) return;
          var first = lead && off === 0;
          var d = first ? Math.min(seg, 2) * 0.98 : Math.min(seg - off, 1) * 0.92;
          c.voicing.forEach(function (v, i) {
            if (!first && skipTop && i === c.voicing.length - 1) return;
            add(beat + p + off + i * 0.013, v + mood.top, d,
              (first ? 0.205 : 0.135) * scale * (i === c.voicing.length - 1 ? 1.06 : 1),
              first ? 0.12 : 0.1, 'chord', inst);
          });
        });
        p += bpb;
      }
    }

    /* 詩歌風格（chorale）：台北聚會司琴彈法 -- 左手強拍八度低音、弱拍五音/十度內聲、
       右手強拍完整和弦、弱拍內聲，換和弦前半拍 passing bass。 */
    /* melody-doubling (hymnal piano style): RH harmony voices stay below
       the tune; the top RH voice doubles the melody note at that moment */
    var curMelodyMap = null, curMelodyBase = 0;
    function melodyAt(absBeat) {
      if (!curMelodyMap) return null;
      var t = absBeat - curMelodyBase, hit = null;
      for (var i = 0; i < curMelodyMap.length; i++) {
        var e = curMelodyMap[i];
        if (t >= e.start - 0.001 && t < e.end - 0.001) hit = e.midi;
        else if (e.start > t) break;
      }
      return hit;
    }
    function buildMelodyMap(notes, isChorus, base, tShift) {
      var m = [];
      (notes || []).forEach(function (n) {
        if (n.rest || !(n.midi > 0)) return;
        var s = timeOf(isChorus, n.bar, n.beat) - (tShift || 0);
        m.push({ start: s, end: s + n.beats, midi: n.midi });
      });
      m.sort(function (a, b) { return a.start - b.start; });
      curMelodyMap = m; curMelodyBase = base;
    }
    /* RH melody doubles are scheduled once per merged melody segment
       (section-wide), never re-struck per beat or per chord change */
    function addMelodyDoubles(scale) {
      if (!curMelodyMap) return;
      var m = curMelodyMap;
      for (var i = 0; i < m.length; i++) {
        var s = m[i].start, e = m[i].end, midi = m[i].midi, j = i;
        while (j + 1 < m.length && m[j + 1].midi === midi && Math.abs(m[j + 1].start - e) < 0.05) {
          j++; e = m[j].end;
        }
        var dBeats = (e - s) * 0.98;
        if (j + 1 < m.length && Math.abs(m[j + 1].start - e) < 0.05) dBeats = (e - s) + 0.06;
        add(s + curMelodyBase, midi, dBeats, melodyVel(e - s, 0.62) * scale, 0.1, 'chord');
        i = j;
      }
    }

    function addBlockChorale(beat, beats, symbol, scale, nextRoot, phaseBase) {
      scale = scale == null ? 1 : scale;
      var c = chordOf(symbol);
      if (!c) return;
      chordTimeline.push({ start: beat, end: beat + beats, symbol: prettyChord(symbol) });
      var root = c.root, fifth = root + 7;
      var tenth = c.voicing.length > 1 ? c.voicing[1] : root + 16;
      var b = 0, bi = 0;
      while (b < beats - 0.001) {
        var stepDur = Math.min(1, beats - b);
        var tBeat = beat + b;
        var pb0 = phaseBase != null ? phaseBase : (curMelodyBase || 0);
        var barPhase = (((tBeat - pb0) % bpb) + bpb) % bpb;
        var is1 = barPhase < 0.1 || Math.abs(barPhase - bpb) < 0.1;
        var is3 = Math.abs(bpb - 4) < 0.1 && Math.abs(barPhase - 2) < 0.1;
        var strong = is1 || is3;
        if (is1) {
          add(tBeat, root, Math.min(stepDur, 2) * 0.98, 0.52 * scale, -0.22, 'bass');
          add(tBeat, root + 12, Math.min(stepDur, 2) * 0.98, 0.38 * scale, -0.18, 'bass');
        } else if (is3) {
          add(tBeat, root, Math.min(stepDur * 1.15, beats - b), 0.46 * scale, -0.22, 'bass');
          add(tBeat, fifth, stepDur, 0.33 * scale, -0.15, 'bass');
        } else {
          add(tBeat, (bi % 2 === 1 ? fifth : tenth), stepDur * 0.95, 0.33 * scale, -0.12, 'bass');
        }
        if (b + 1 >= beats - 0.001 && nextRoot != null && stepDur >= 1) {
          var diff = nextRoot - fifth;
          var pass = fifth + (diff > 0 ? 2 : diff < 0 ? -2 : 0);
          if (pass !== fifth) add(tBeat + (stepDur - 0.5), pass, 0.5, 0.48 * scale, -0.15, 'bass');
        }
        var mm = melodyAt(tBeat);
        var rhAll = c.voicing;
        if (mm != null) {
          rhAll = c.voicing.filter(function (v) { return v < mm; });
        }
        var rh = strong ? rhAll : rhAll.slice(0, 3);
        rh.forEach(function (v, i) {
          add(tBeat + i * 0.013, v, stepDur * (strong ? 1.05 : 0.92),
            Math.max(0.05, (is1 ? 0.30 : is3 ? 0.27 : 0.22) - i * 0.025) * scale, 0.12, 'chord');
        });
        b += 1; bi++;
      }
    }

    function addArp(beat, beats, symbol, scale, inst) {
      scale = scale == null ? 1 : scale;
      var c = chordOf(symbol);
      if (!c) return;
      chordTimeline.push({ start: beat, end: beat + beats, symbol: prettyChord(symbol) });
      add(beat, c.root, beats * 0.98, 0.24 * scale, -0.22, 'bass');
      if (beats >= 4) add(beat + 2, c.root + 7, 2 * 0.98, 0.2 * scale, -0.22, 'bass');
      var pattern = [0, 2, 1, 2, 3, 2, 1, 2];
      var step = 0.5;
      var n = Math.round(beats / step);
      for (var i = 0; i < n; i++) {
        var idx = pattern[i % pattern.length] % c.voicing.length;
        var p = c.voicing[idx] + (i % 8 === 3 ? 12 : 0);
        add(beat + i * step, p, step * 0.92, 0.225 * scale, 0.14, 'chord', inst);
      }
    }

    function addFinal(beat, beats, symbol, scale, inst) {
      scale = scale == null ? 1 : scale;
      var c = chordOf(symbol);
      if (!c) return;
      chordTimeline.push({ start: beat, end: beat + beats, symbol: prettyChord(symbol) });
      c.voicing.forEach(function (p, i) {
        add(beat + i * 0.02, p, beats * 0.99, 0.235 * scale, 0.08, 'chord', inst);
      });
      add(beat, c.root, beats * 0.99, 0.28 * scale, -0.2, 'bass');
      add(beat, c.root - 12, beats * 0.99, 0.23 * scale, -0.24, 'bass');
    }

    /* 間奏的 arpeggiated 旋律：長笛（疊在管風琴和弦塊上方）。
       不推進 chordTimeline —— 和弦時間軸顯示與時脈計算完全不受影響。 */
    function addFluteArp(beat, beats, symbol) {
      if (beats < 1) return;
      var c = chordOf(symbol);
      if (!c || !c.voicing.length) return;
      var pattern = [0, 2, 1, 3];
      var step = 0.5;
      var n = Math.max(2, Math.round(beats / step));
      for (var i = 0; i < n; i++) {
        var v = c.voicing[pattern[i % pattern.length] % c.voicing.length] + 12;
        add(beat + i * step, v, step * 0.9, 0.16, 0.1, 'chord', 'flt');
      }
    }

    /* A section's melody is placed with its OWN bar map and its own bar
       numbering: verse bars and chorus bars each start at 1 when the score
       numbers them separately (the classic schema), or run on when it numbers
       them continuously - both work because we read the first bar from the
       notes.  The old version compared n.bar against range(1, bars), which
       silently dropped every chorus note whenever the chorus bars were
       numbered continuously (16..26) - the chorus stopped singing. */
    function addMelody(baseBeat, firstBar, nbars, scale, notes, isChorus) {
      var t0 = barStartOf(isChorus, firstBar);
      var seq = [];
      (notes || score.melody).forEach(function (n) {
        if (n.bar < firstBar || n.bar >= firstBar + nbars) return;
        if (n.rest || !(n.midi > 0)) return;   /* rests are silence, never a pitch */
        seq.push({
          pos: baseBeat + timeOf(isChorus, n.bar, n.beat) - t0,
          midi: n.midi, beats: n.beats, lyric: (n.lyric == null ? null : n.lyric),
          slur: n.slur ? 1 : 0
        });
      });
      seq.sort(function (a, b) { return a.pos - b.pos; });
      /* legato: merge tied same-pitch continuations (one attack, no re-strike),
         overlap into the next note by a hair (pedal-like connection), and
         soften melisma continuations of the same syllable */
      var prevLyr = null;
      for (var i = 0; i < seq.length; i++) {
        var cur = seq[i], total = cur.beats, j = i;
        while (j + 1 < seq.length) {
          var nx = seq[j + 1];
          var endCur = seq[j].pos + seq[j].beats;
          var sameTied = (nx.lyric != null && nx.lyric === cur.lyric) || (nx.lyric == null && nx.slur === 1);
          if (nx.midi === cur.midi && sameTied &&
              Math.abs(nx.pos - endCur) < 0.05) {
            total = (nx.pos + nx.beats) - cur.pos;
            j++;
          } else break;
        }
        var dur = total * 0.98;
        if (j + 1 < seq.length) {
          var gap = seq[j + 1].pos - (cur.pos + total);
          if (gap > -0.05 && gap < 0.3) dur = total + 0.06;
        }
        var vel = melodyVel(total, 1.05) * scale;
        if (cur.lyric != null && prevLyr === cur.lyric) vel *= 0.85;
        add(cur.pos, cur.midi, dur, vel, 0, 'melody');
        prevLyr = cur.lyric;
        i = j;
      }
    }

    function lyricLines(text, rawLines) {
      var n = 0;
      var lines = rawLines.map(function (line) {
        return Array.from(line).map(function (ch) {
          return { ch: ch, idx: isHan(ch) ? n++ : -1 };
        });
      });
      var chars = [];
      for (var i = 0; i < text.length; i++) chars.push(null);
      return { lines: lines, chars: chars };
    }

    /* Note -> character timing for one verse/chorus block.  The score's
       per-note lyric indices are used when they cover the whole text;
       otherwise the notes are spread over every character, so longer or
       shorter verses still light up each syllable. */
    function fillChars(ll, text, melodyNotes, align, isChorus) {
      var n = text.length;
      var k = melodyNotes.length;
      if (!n || !k) return;
      function span(nt) {
        var b = timeOf(isChorus, nt.bar, nt.beat);
        return { start: b, end: b + nt.beats };
      }
      function put(i, b, e) {
        var c = ll.chars[i];
        if (!c) ll.chars[i] = { start: b, end: e };
        else {
          c.start = Math.min(c.start, b);
          c.end = Math.max(c.end, e);
        }
      }
      /* the score carries this stanza's own printed alignment (the builder
         re-mapped the row's cells when the stanza is longer/shorter than
         verse 1): use it directly - every character gets its exact note */
      if (align && align.length === k) {
        var lastAlign = null;
        melodyNotes.forEach(function (nt, i) {
          if (nt.rest) { lastAlign = null; return; }
          if (align[i] == null || align[i] >= n) {
            if (nt.slur === 1 && lastAlign != null && lastAlign < n) {
              var sTiedA = span(nt);
              put(lastAlign, sTiedA.start, sTiedA.end);
            }
            return;
          }
          lastAlign = align[i];
          var s = span(nt);
          put(align[i], s.start, s.end);
        });
        return;
      }
      var lyrics = melodyNotes.map(function (nt) { return nt.lyric; });
      /* rests and held notes carry no lyric: they are not claims.  The exact
         path needs every character 0..n-1 claimed by some note. */
      var covered = {};
      var nClaims = 0;
      var maxL = -1;
      for (var li = 0; li < lyrics.length; li++) {
        var l0 = lyrics[li];
        if (l0 == null || l0 < 0 || l0 >= n) continue;
        if (!covered[l0]) { covered[l0] = true; nClaims++; }
        if (l0 > maxL) maxL = l0;
      }
      var allValid = nClaims === n && maxL === n - 1;
      if (allValid) {
        /* exact per-character timing from the score */
        var lastLyr = null;
        melodyNotes.forEach(function (nt, i) {
          if (nt.rest) { lastLyr = null; return; }
          if (lyrics[i] == null) {
            if (nt.slur === 1 && lastLyr != null) {
              var sTied = span(nt);
              put(lastLyr, sTied.start, sTied.end);
            }
            return;
          }
          lastLyr = lyrics[i];
          var s = span(nt);
          put(lyrics[i], s.start, s.end);
        });
      } else {
        /* counts differ: every character adopts its nearest note */
        for (var i = 0; i < n; i++) {
          var nt = melodyNotes[Math.min(k - 1, Math.floor((i * k) / n))];
          var s2 = span(nt);
          put(i, s2.start, s2.end);
        }
      }
      /* Characters whose windows overlap (doubled notes, shared notes, split
         echoes) would switch the line before the earlier one lights; give
         each of them its own slice of the shared span, in character order. */
      var timed = [];
      for (var i2 = 0; i2 < n; i2++) {
        if (ll.chars[i2]) timed.push(i2);
      }
      timed.sort(function (a, b) {
        return ll.chars[a].start - ll.chars[b].start;
      });
      var group = [];
      var gEnd = -1;
      function sliceGroup(list) {
        if (list.length < 2) return;
        var lo = ll.chars[list[0]].start;
        var hi = lo;
        list.forEach(function (ci) {
          hi = Math.max(hi, ll.chars[ci].end);
        });
        var step = (hi - lo) / list.length;
        if (step <= 0) step = 0.0625;
        list.forEach(function (ci, r) {
          var c3 = ll.chars[ci];
          c3.start = lo + r * step;
          c3.end = lo + (r + 1) * step;
        });
      }
      timed.forEach(function (ci) {
        var c = ll.chars[ci];
        if (group.length && c.start < gEnd - 0.001) {
          group.push(ci);
          gEnd = Math.max(gEnd, c.end);
        } else {
          sliceGroup(group);
          group = [ci];
          gEnd = c.end;
        }
      });
      sliceGroup(group);
    }

    /* ------------------------------------------------ layout from score -- */

    var st = score.structure || {};
    var verseBars = st.verse_bars || 8;
    var introBars = st.intro_bars == null ? 4 : st.intro_bars;
    var interludeBars = st.interlude_bars == null ? 1 : st.interlude_bars;
    var outroBars = 1;   /* outro is a fixed one-bar final cadence (see below) */
    var verseCount = (score.verses || []).length || 1;
    var hasChorus = !!(score.melody_chorus && score.melody_chorus.length);
    var chorusBars = hasChorus ? (st.chorus_bars || verseBars) : 0;
    var form = (score.form && score.form.length) ? score.form : null;
    if (!form) {
      form = [];
      for (var v = 0; v < verseCount; v++) {
        form.push('v');
        if (hasChorus) form.push('c');
      }
    }
    var tonic = chordOf((score.key || 'C') + '_final') ? (score.key || 'C') : 'C';
    var tonicFinal = tonic + '_final';

    /* intro: the closing four bars of the tune (the standard hymnal
       introduction — complete phrase, ends on the tonic cadence), then
       a one-beat breath before verse 1. No splice, no ritardando. */
    var introSegs = [{ from: Math.max(1, verseBars - 3), bars: Math.min(4, verseBars) }];
    var introOffset = 0;
    curMelodyMap = []; curMelodyBase = 0;
    introSegs.forEach(function (seg) {
      var segDur = (vMap.cum[seg.from + seg.bars] != null ? vMap.cum[seg.from + seg.bars] : vMap.total) - (vMap.cum[seg.from] || 0);
      addMelody(introOffset, seg.from, seg.bars, 0.92, score.melody, false);
      var segT0 = barStartOf(false, seg.from);
      (score.melody || []).forEach(function (n) {
        if (n.rest || !(n.midi > 0)) return;
        if (n.bar < seg.from || n.bar >= seg.from + seg.bars) return;
        var ms = introOffset + timeOf(false, n.bar, n.beat) - segT0;
        curMelodyMap.push({ start: ms, end: ms + n.beats, midi: n.midi });
      });
      var segChords = (score.chords || []).filter(function (c) { return c.bar >= seg.from && c.bar < seg.from + seg.bars; });
      segChords.forEach(function (c, ci) {
        var span = clampChordSpan(false, c);
        if (!span) return;
        var nx = segChords[ci + 1];
        var nxr = nx ? chordOf(nx.symbol) : null;
        addBlockChorale(introOffset + span.pos - segT0,
              span.beats, c.symbol, 0.92, nxr ? nxr.root : null);
      });
      introOffset += segDur;
    });
    curMelodyMap.sort(function (a, b) { return a.start - b.start; });
    addMelodyDoubles(0.92);
    var introDur = introOffset;
    var introGap = 0;   /* no breath silence before entry (user preference) */
    var sections = [{ type: 'intro', start: 0, end: introDur + introGap }];

    var verses = [];
    var verseStarts = [];
    var chorusStarts = [];
    var verseNo = 0;
    var chorusNo = 0;
    var lastVerseSlot = -1;
    var beat = introDur + introGap;

    for (var k = 0; k < form.length; k++) {
      var isChorus = form[k] === 'c';
      var bars = isChorus ? chorusBars : verseBars;
      var melodyNotes = isChorus ? score.melody_chorus : score.melody;
      var chordList = isChorus ? (score.chords_chorus || []) : (score.chords || []);
      var base = beat;
      var scale = 1 + verseNo * 0.02;
      buildMelodyMap(melodyNotes, isChorus, base, 0);

      chordList.forEach(function (c, ci) {
        var span = clampChordSpan(isChorus, c);
        if (!span) return;
        var pos = base + span.pos;
        if (accStyle === 'chorale') {
          var nx = chordList[ci + 1];
          var nxr = nx ? chordOf(nx.symbol) : null;
          addBlockChorale(pos, span.beats, c.symbol, scale, nxr ? nxr.root : null);
        } else {
          addBlock(pos, span.beats, c.symbol, scale);
        }
      });
      if (accStyle === 'chorale') addMelodyDoubles(scale);
      /* this section's own first bar (chorus bars are numbered 1..n or run on
         from the verse - read it from the notes themselves) */
      var secFrom = null;
      melodyNotes.forEach(function (n) {
        if (secFrom == null || n.bar < secFrom) secFrom = n.bar;
      });
      if (secFrom == null) secFrom = 1;
      addMelody(base, secFrom, bars, scale, melodyNotes, isChorus);

      if (!isChorus && verseNo === verseCount - 1) {
        /* last verse: add the low octave the reference render uses */
        chordList.forEach(function (c) {
          var span = clampChordSpan(false, c);
          if (!span) return;
          var c2 = chordOf(c.symbol);
          if (c2) add(base + span.pos, c2.root - 12,
            Math.min(span.beats, 2) * 0.98, 0.18, -0.24, 'bass');
        });
      }

      var chorusText = isChorus && score.choruses && score.choruses[chorusNo] ? score.choruses[chorusNo] : (score.chorus || '');
      var chorusLines = isChorus && score.display_choruses && score.display_choruses[chorusNo] ? score.display_choruses[chorusNo]
        : (score.display_chorus && score.display_chorus.length ? score.display_chorus : null);
      var text = isChorus ? chorusText : (score.verses[verseNo] || '');
      var rawLines = isChorus
        ? (chorusLines || splitLines(text))
        : ((score.display && score.display[verseNo]) || splitLines(text));
      rawLines = ensureMobileDisplayLines(rawLines, text);
      var ll = lyricLines(text, rawLines);
      fillChars(ll, text, melodyNotes,
        !isChorus && score.align ? score.align['v' + (verseNo + 1)] : null,
        isChorus);
      var slot = verses.length;
      verses.push({
        index: isChorus ? -1 : verseNo, start: base,
        end: base + (isChorus ? cMap.total : vMap.total),
        text: text, lines: ll.lines, chars: ll.chars, display: rawLines
      });
      sections.push({
        type: isChorus ? 'chorus' : 'verse',
        verse: isChorus ? Math.max(0, verseNo - 1) : verseNo,
        start: base, end: base + (isChorus ? cMap.total : vMap.total), vi: slot
      });
      if (!isChorus) {
        verseStarts[verseNo] = base;
        lastVerseSlot = slot;
        verseNo++;
      } else {
        chorusStarts.push(base);
        chorusNo++;
      }
      beat += isChorus ? cMap.total : vMap.total;

      if (k < form.length - 1 && interludeBars > 0) {
        /* 間奏：和弦塊走管風琴，上方再疊一條長笛琶音 */
        if (accStyle === 'chorale') addBlockChorale(beat, interludeBars * bpb, tonic, 0.9, null, beat);
        else addBlock(beat, interludeBars * bpb, tonic, 0.9);
        sections.push({
          type: 'interlude', start: beat, end: beat + interludeBars * bpb,
          prevSlot: slot, nextSlot: -1, next: -1, prev: isChorus ? -1 : verseNo - 1
        });
        beat += interludeBars * bpb;
      }
    }

    /* interlude pointers to the following block */
    for (var si = 0; si < sections.length; si++) {
      if (sections[si].type !== 'interlude') continue;
      var nxt = sections[si + 1];
      if (!nxt) continue;
      sections[si].nextSlot = nxt.vi;
      /* the chip that should stay lit: the coming verse, else the verse
         that just played (so it never goes dark mid-song) */
      sections[si].next = nxt.type === 'verse' ? nxt.verse
        : (sections[si].prev >= 0 ? sections[si].prev : -1);
    }

    /* outro: one bar only — the final tonic cadence rung out on the last
       sung pitch (no reprise, no arpeggio wash after the last note) */
    var outroStart = beat;
    var outroBeats = Math.min(4, bpb);
    var lastNotes = (form && form[form.length - 1] === 'c' && score.melody_chorus && score.melody_chorus.length)
      ? score.melody_chorus : score.melody;
    var finMidi = 0;
    for (var li = (lastNotes || []).length - 1; li >= 0; li--) {
      if (!lastNotes[li].rest && lastNotes[li].midi > 0) { finMidi = lastNotes[li].midi; break; }
    }
    var domSymbol = null;
    var km2 = /^([A-G])(b|#)?(m)?$/.exec(String(score.key || 'C').replace('♭', 'b').replace('♯', '#'));
    if (km2 && NOTE_PC[km2[1]] != null) {
      var pc0 = NOTE_PC[km2[1]] + (km2[2] === 'b' ? 11 : km2[2] === '#' ? 1 : 0);
      var NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
      domSymbol = NAMES[(pc0 + 7) % 12] + '7';
    }
    /* send-off: gentle ritardando + diminuendo over the V-I close */
    if (domSymbol) {
      var domBeats = Math.max(1, Math.round(outroBeats / 2));
      var domSeg = domBeats * 1.3;
      var tonSeg = (outroBeats - domBeats) * 1.7;
      var tCh = chordOf(tonicFinal);
      addBlockChorale(outroStart, domSeg, domSymbol, 0.72, tCh ? tCh.root : null, outroStart);
      addFinal(outroStart + domSeg, tonSeg, tonicFinal, 0.88);
      if (finMidi) add(outroStart + domSeg, finMidi, tonSeg * 0.98, melodyVel(tonSeg, 0.72), 0, 'melody');
      outroBeats = domSeg + tonSeg;
    } else {
      outroBeats = outroBeats * 1.5;
      if (finMidi) add(outroStart, finMidi, outroBeats * 0.98, melodyVel(outroBeats, 0.72), 0, 'melody');
      addFinal(outroStart, outroBeats, tonicFinal, 0.88);
    }
    sections.push({
      type: 'outro', start: outroStart, end: outroStart + outroBeats,
      prevSlot: lastVerseSlot
    });

    events.sort(function (a, b) { return a.t - b.t; });
    chordTimeline.sort(function (a, b) { return a.start - b.start; });

    /* ---- expression: phrase envelope, keyword accents, the climax build */
    var phraseRanges = [];
    verses.forEach(function (vd) {
      vd.lines.forEach(function (line) {
        var lo = null, hi = null;
        line.forEach(function (c) {
          if (c.idx < 0) return;
          var ch = vd.chars[c.idx];
          if (!ch) return;
          if (lo === null || ch.start < lo) lo = ch.start;
          if (hi === null || ch.end > hi) hi = ch.end;
        });
        if (lo !== null) {
          phraseRanges.push({ s: vd.start + lo, e: vd.start + hi,
                               shape: shapeOf(line) });
        }
      });
    });
    function phraseAt(beat) {
      for (var i = 0; i < phraseRanges.length; i++) {
        var p = phraseRanges[i];
        if (beat >= p.s - 0.001 && beat < p.e + 0.75) return p;
      }
      return null;
    }
    /* accent offsets within a verse block (relative beats) */
    var accentOffsets = [];
    (expr.accents || []).forEach(function (a) {
      var vd = verses[0];
      if (!vd || !vd.chars[a.char]) return;
      accentOffsets.push(vd.chars[a.char].start);
    });
    var climaxVerse = expr.climax ? expr.climax.verse : null;
    var blockStartAt = {};
    sections.forEach(function (s) {
      if (s.type === 'verse' || s.type === 'chorus') blockStartAt[s.start] = s;
    });
    events.forEach(function (e) {
      var sec = null;
      for (var i = 0; i < sections.length; i++) {
        var s = sections[i];
        if (e.beat >= s.start && e.beat < s.end) { sec = s; break; }
      }
      if (!sec) return;
      var isClimax = sec.type === 'verse'
        ? sec.verse === climaxVerse
        : (sec.type === 'chorus' && climaxVerse === -1);
      var scale = mood.dyn * (isClimax ? 1.08 : 1);
      var p = phraseAt(e.beat);
      if (p) {
        var rel = Math.max(0, Math.min(1, (e.beat - p.s) / Math.max(0.5, p.e - p.s)));
        scale *= 1 + 0.06 * rel;                      /* the phrase build */
        if (e.beat > p.e - 0.75) scale *= 1 + SHAPE_BONUS[p.shape];
      }
      /* the keyword micro-accents land on the melody notes */
      if (e.kind === 'melody') {
        var rel2 = e.beat - sec.start;
        for (var k = 0; k < accentOffsets.length; k++) {
          if (Math.abs(rel2 - accentOffsets[k]) < 0.001) {
            scale *= 1.10;
            break;
          }
        }
      }
      /* 合成音色（弦樂墊／管風琴）音量也跟隨情感層小幅變化：
         mood.dyn 與樂句推進已含在 scale 裡，climax 段落再 +20% */
      if (e.inst === 'str' || e.inst === 'org') scale *= isClimax ? 1.2 : 1;
      e.vel *= scale;
    });

    var layoutBars = (outroStart + outroBeats) / bpb;
    var totalBars = st.total_bars && Math.abs(st.total_bars - layoutBars) < 0.01
      ? st.total_bars : layoutBars;
    var totalBeats = totalBars * bpb;

    var song = {
      score: score, spb: spb, bpb: bpb, events: events, chords: chordTimeline,
      sections: sections, verses: verses, verseStarts: verseStarts,
      chorusStarts: chorusStarts,
      duration: totalBeats * spb,
      sectionAt: function (beat) {
        for (var i = 0; i < sections.length; i++) {
          if (beat >= sections[i].start && beat < sections[i].end) return sections[i];
        }
        return sections[sections.length - 1];
      },
      chordAt: function (beat) {
        var hit = null;
        for (var i = 0; i < chordTimeline.length; i++) {
          if (chordTimeline[i].start <= beat + 0.0001) hit = chordTimeline[i];
          else break;
        }
        return hit;
      }
    };
    return song;
  }

  function buildSong(score, accStyle) {
    if (score.sections && score.form) return buildSongSections(score);
    return buildSongClassic(score, accStyle);
  }

  /* --------------------------------------------------------------- piano -- */

  function makeImpulse(ctx, seconds, decay) {
    var rate = ctx.sampleRate;
    var len = Math.floor(rate * seconds);
    var buf = ctx.createBuffer(2, len, rate);
    for (var ch = 0; ch < 2; ch++) {
      var data = buf.getChannelData(ch);
      for (var i = 0; i < len; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
      }
    }
    return buf;
  }

  /* iOS Safari only reliably supports one of the two decodeAudioData forms,
     depending on version; call both and take whichever settles. */
  function decodeAudio(ctx, ab) {
    return new Promise(function (resolve, reject) {
      var p;
      try {
        p = ctx.decodeAudioData(ab, resolve, reject);
      } catch (e) { reject(e); return; }
      if (p && typeof p.then === 'function') p.then(resolve, reject);
    });
  }

  function Piano(ctx) {
    this.ctx = ctx;
    this.buffers = new Map();
    this.active = new Set();
    this.loaded = 0;
    this.allLoaded = false;
    this.failed = false;
    this.muted = false;

    this.master = ctx.createGain();
    this.master.gain.value = 1.65;
    var comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -8;
    comp.knee.value = 8;
    comp.ratio.value = 3;
    comp.attack.value = 0.004;
    comp.release.value = 0.25;
    var limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -2;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.15;
    this._comp = comp;
    this._masterConnected = true;
    this.master.connect(comp);
    comp.connect(limiter);
    limiter.connect(ctx.destination);

    this.dry = ctx.createGain();
    this.dry.gain.value = 1;
    this.dry.connect(this.master);

    if (ctx.createConvolver) {
      this.reverb = ctx.createConvolver();
      this.reverb.buffer = makeImpulse(ctx, 1.7, 2.6);
      this.wet = ctx.createGain();
      this.wet.gain.value = 0.16;
      this.reverb.connect(this.wet);
      this.wet.connect(this.master);
      this.send = ctx.createGain();
      this.send.gain.value = 1;
      this.send.connect(this.reverb);
    }
  }

  Piano.prototype.load = function (base) {
    var self = this;
    if (this._loadPromise) return this._loadPromise;
    var rawCache = null;
    try {
      var cacheHost = (window.parent && window.parent !== window && window.parent.location.origin === window.location.origin)
        ? window.parent
        : window;
      if (!cacheHost.__hymnPianoRawCache) cacheHost.__hymnPianoRawCache = {};
      rawCache = cacheHost.__hymnPianoRawCache;
    } catch (e) {
      rawCache = null;
    }

    var jobs = SAMPLE_ROOTS.map(function (root) {
      var cachedRaw = rawCache && rawCache[root];
      var abPromise = cachedRaw
        ? Promise.resolve(cachedRaw)
        : fetch(base + 'samples/piano_' + root + '.mp3')
            .then(function (res) {
              if (!res.ok) throw new Error('piano sample ' + res.status);
              var ct = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
              if (ct.indexOf('text/html') !== -1) throw new Error('unexpected html response for sample');
              return res.arrayBuffer();
            })
            .then(function (ab) {
              if (rawCache && ab && ab.byteLength > 0) rawCache[root] = ab;
              return ab;
            });

      return abPromise
        .then(function (ab) { return decodeAudio(self.ctx, ab.slice(0)); })
        .then(function (buf) {
          self.buffers.set(root, buf);
          self.loaded++;
        })
        .catch(function (err) {
          console.warn('[karaoke] sample piano_' + root + ' failed:', err);
        });
    });
    this._loadPromise = Promise.all(jobs).then(function () {
      self.allLoaded = true;
      if (self.loaded === 0) {
        self.failed = true;
      }
    });
    return this._loadPromise;
  };

  Piano.prototype.nearestRoot = function (midi) {
    var best = SAMPLE_ROOTS[0];
    for (var i = 1; i < SAMPLE_ROOTS.length; i++) {
      if (Math.abs(SAMPLE_ROOTS[i] - midi) < Math.abs(best - midi)) best = SAMPLE_ROOTS[i];
    }
    return best;
  };

  Piano.prototype.setMuted = function (muted) {
    var next = !!muted;
    this.muted = next;
    try {
      var now = this.ctx.currentTime || 0;
      if (this.master && this.master.gain) {
        if (this.master.gain.cancelScheduledValues) {
          this.master.gain.cancelScheduledValues(now);
        }
        if (this.master.gain.setValueAtTime) {
          this.master.gain.setValueAtTime(next ? 0 : 1.65, now);
        }
        this.master.gain.value = next ? 0 : 1.65;
      }
      if (next) {
        this.stopAll();
        if (this._masterConnected && this._comp) {
          this.master.disconnect(this._comp);
          this._masterConnected = false;
        }
      } else if (!this._masterConnected && this._comp) {
        this.master.connect(this._comp);
        this._masterConnected = true;
      }
    } catch (e) {}
  };

  Piano.prototype.schedule = function (midi, when, dur, vel, pan, inst) {
    if (this.muted) return;
    /* 合成音色分流：弦樂墊 str / 管風琴 org / 長笛 flt（其餘走鋼琴取樣） */
    if (inst === 'str' || inst === 'org' || inst === 'flt') {
      return this.voice(midi, when, dur, vel, pan, inst);
    }
    var ctx = this.ctx;
    var t0 = Math.max(when, ctx.currentTime + 0.002);
    var off = t0 + Math.max(0.16, dur);
    var g = ctx.createGain();
    var peak = Math.max(0.0002, vel);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(peak, t0 + 0.008);
    g.gain.setValueAtTime(peak, Math.max(t0 + 0.01, off - 0.05));
    g.gain.exponentialRampToValueAtTime(0.0004, off + 0.22);

    var src;
    var root = this.nearestRoot(midi);
    var buf = this.buffers.get(root);
    if (buf) {
      src = ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = Math.pow(2, (midi - root) / 12);
    } else {
      src = ctx.createOscillator();
      src.type = 'triangle';
      src.frequency.value = 440 * Math.pow(2, (midi - 69) / 12);
    }
    src.connect(g);

    if (ctx.createStereoPanner) {
      var p = ctx.createStereoPanner();
      p.pan.value = pan;
      g.connect(p);
      p.connect(this.dry);
      if (this.send) p.connect(this.send);
    } else {
      g.connect(this.dry);
      if (this.send) g.connect(this.send);
    }

    var self = this;
    src.onended = function () { self.active.delete(src); };
    this.active.add(src);
    src.start(t0);
    src.stop(off + 0.26);
  };

  /* ---- 合成音色（純 Web Audio、零下載）：弦樂墊 str / 管風琴 org / 長笛 flt ----
     全部透過既有的 dry / reverb send 送出；每個 oscillator 都登記在 this.active，
     由 onended 自動移除，stopAll() 可一鍵中斷，不會留下殘響 node。 */
  Piano.prototype.voice = function (midi, when, dur, vel, pan, inst) {
    if (this.muted) return;
    var ctx = this.ctx;
    var t0 = Math.max(when, ctx.currentTime + 0.002);
    var d = Math.max(0.18, dur);
    var f = 440 * Math.pow(2, (midi - 69) / 12);
    var peak = Math.max(0.0004, vel);
    var out = ctx.createGain();
    var nodes = [];
    var i, osc;

    if (inst === 'str') {
      /* 弦樂墊：兩支失諧鋸齒波（±7 cents）＋低通 ~1500Hz＋慢起音 ~0.3s */
      var lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 1500;
      lp.Q.value = 0.6;
      lp.connect(out);
      nodes.push(lp);
      for (i = 0; i < 2; i++) {
        osc = ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.value = f;
        osc.detune.value = i ? 7 : -7;
        var g2 = ctx.createGain();
        g2.gain.value = 0.34;
        osc.connect(g2);
        g2.connect(lp);
        nodes.push(osc, g2);
      }
      var hold = Math.max(0.3, Math.min(d * 0.75, 2.5));
      out.gain.setValueAtTime(0.0001, t0);
      out.gain.linearRampToValueAtTime(peak, t0 + 0.3);
      out.gain.setValueAtTime(peak, t0 + hold);
      out.gain.exponentialRampToValueAtTime(0.0004, t0 + d + 0.35);
    } else if (inst === 'org') {
      /* 管風琴：泛音疊加（1/2/3/4 正弦，增益 1/0.5/0.25/0.12） */
      var mix = ctx.createGain();
      mix.connect(out);
      nodes.push(mix);
      var harmonics = [1, 2, 3, 4], gains = [1, 0.5, 0.25, 0.12];
      for (i = 0; i < harmonics.length; i++) {
        osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = f * harmonics[i];
        var gh = ctx.createGain();
        gh.gain.value = gains[i] * 0.28;
        osc.connect(gh);
        gh.connect(mix);
        nodes.push(osc, gh);
      }
      out.gain.setValueAtTime(0.0001, t0);
      out.gain.linearRampToValueAtTime(peak, t0 + 0.02);
      out.gain.setValueAtTime(peak, t0 + Math.max(0.03, d * 0.85));
      out.gain.exponentialRampToValueAtTime(0.0004, t0 + d + 0.12);
    } else {
      /* 長笛：正弦＋微失諧三角波（增益 0.25）＋顫音 LFO 5.2Hz、深度音高 1.2% */
      var fl = ctx.createGain();
      fl.connect(out);
      nodes.push(fl);
      osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = f;
      osc.connect(fl);
      nodes.push(osc);
      var osc2 = ctx.createOscillator();
      osc2.type = 'triangle';
      osc2.frequency.value = f;
      osc2.detune.value = 5;
      var gf = ctx.createGain();
      gf.gain.value = 0.25;
      osc2.connect(gf);
      gf.connect(fl);
      nodes.push(osc2, gf);
      var lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.value = 5.2;
      var lg = ctx.createGain();
      lg.gain.value = f * 0.012;            /* 1.2% 音高顫音深度 */
      lfo.connect(lg);
      lg.connect(osc.frequency);
      lg.connect(osc2.frequency);
      nodes.push(lfo, lg);
      out.gain.setValueAtTime(0.0001, t0);
      out.gain.linearRampToValueAtTime(peak, t0 + 0.05);
      out.gain.setValueAtTime(peak, t0 + Math.max(0.06, d * 0.8));
      out.gain.exponentialRampToValueAtTime(0.0004, t0 + d + 0.12);
    }

    if (ctx.createStereoPanner) {
      var pn = ctx.createStereoPanner();
      pn.pan.value = pan;
      out.connect(pn);
      pn.connect(this.dry);
      if (this.send) pn.connect(this.send);
    } else {
      out.connect(this.dry);
      if (this.send) out.connect(this.send);
    }

    var self = this, stopAt = t0 + d + 0.5, n;
    for (i = 0; i < nodes.length; i++) {
      n = nodes[i];
      if (!n.start) continue;               /* gain/filter 沒有 start/stop */
      n.start(t0);
      n.stop(stopAt);
      self.active.add(n);
      n.onended = (function (node) {
        return function () { self.active.delete(node); };
      })(n);
    }
    return stopAt;
  };

  Piano.prototype.stopAll = function () {
    this.active.forEach(function (src) {
      try { src.stop(); } catch (e) { /* already stopped */ }
    });
    this.active.clear();
  };

  /* ----------------------------------------------------------- transport -- */

  function wallNowMs() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  function Transport(ctx, duration) {
    this.ctx = ctx;
    this.duration = duration;
    this.offset = 0;
    this.playing = false;
    this.anchor = 0;
    this.wallAnchorMs = 0;
    this.usingWallClock = false;
  }

  Transport.prototype.time = function () {
    if (!this.playing) return this.offset;
    if (this.usingWallClock) {
      var dtWall = (wallNowMs() - this.wallAnchorMs) / 1000;
      return Math.max(this.offset, Math.min(this.duration, this.offset + dtWall));
    }
    var dt = this.ctx.currentTime - this.anchor;
    return Math.max(this.offset, Math.min(this.duration, this.offset + dt));
  };

  Transport.prototype.ctxTime = function (songTime) {
    return this.anchor + (songTime - this.offset);
  };

  Transport.prototype.syncToAudioCtx = function () {
    if (!this.playing || !this.usingWallClock) return false;
    if (this.ctx.state !== 'running') return false;
    var cur = this.time();
    this.offset = cur;
    this.anchor = this.ctx.currentTime;
    this.wallAnchorMs = wallNowMs();
    this.usingWallClock = false;
    return true;
  };

  Transport.prototype.nudge = function (deltaSec) {
    if (!this.playing || !isFinite(deltaSec) || Math.abs(deltaSec) < 0.001) return;
    var cur = this.time();
    var target = Math.max(0, Math.min(this.duration, cur + deltaSec));
    this.offset = target;
    this.anchor = this.ctx.currentTime;
    this.wallAnchorMs = wallNowMs();
  };

  Transport.prototype.play = function (leadSec) {
    if (this.playing) return;
    if (this.offset >= this.duration - 0.01) this.offset = 0;
    var lead = (typeof leadSec === 'number' && isFinite(leadSec)) ? Math.max(0.015, leadSec) : 0.08;
    this.anchor = this.ctx.currentTime + lead;
    this.wallAnchorMs = wallNowMs() + lead * 1000;
    this.usingWallClock = (this.ctx.state !== 'running');
    this.playing = true;
    if (this.ctx.state !== 'running' && this.ctx.resume) {
      try {
        this.ctx.resume().catch(function () {});
      } catch (e) {}
    }
  };

  Transport.prototype.pause = function () {
    if (!this.playing) return;
    this.offset = this.time();
    this.playing = false;
    this.usingWallClock = false;
  };

  Transport.prototype.seek = function (t, leadSec) {
    this.offset = Math.max(0, Math.min(this.duration, t));
    if (this.playing) {
      var lead = (typeof leadSec === 'number' && isFinite(leadSec)) ? Math.max(0.015, leadSec) : 0.08;
      this.anchor = this.ctx.currentTime + lead;
      this.wallAnchorMs = wallNowMs() + lead * 1000;
      this.usingWallClock = (this.ctx.state !== 'running');
    }
  };

  /* -------------------------------------------------------------- player -- */

  function Player(song, piano, transport, handlers) {
    this.song = song;
    this.piano = piano;
    this.transport = transport;
    this.handlers = handlers || {};
    this.melody = true;
    this.timer = null;
    this.idx = 0;
    this.frameBound = this.frame.bind(this);
    this.ended = false;
  }

  Player.prototype.realignAfterAudioResume = function () {
    if (!this.transport.playing) return;
    if (this.transport.syncToAudioCtx()) {
      var t = this.transport.time();
      this.idx = lowerBound(this.song.events, t);
      this.pump();
    }
  };

  Player.prototype.nudge = function (deltaSec) {
    if (!this.transport.playing) return;
    this.transport.nudge(deltaSec);
    if (deltaSec > 0) {
      this.idx = lowerBound(this.song.events, this.transport.time());
    }
    this.pump();
  };

  Player.prototype.pump = function () {
    var t = this.transport.time();
    var events = this.song.events;
    if (this.transport.usingWallClock) {
      if (this.transport.ctx.state === 'running') {
        this.transport.syncToAudioCtx();
        t = this.transport.time();
        this.idx = lowerBound(events, t);
      } else {
        /* AudioContext still suspended: keep visual index advancing without queuing silent/burst nodes */
        while (this.idx < events.length && events[this.idx].t < t) this.idx++;
        return;
      }
    }
    var horizon = t + 0.32;
    var ctxNow = this.transport.ctx.currentTime;
    if (this.piano && this.piano.muted) {
      while (this.idx < events.length && events[this.idx].t <= horizon) this.idx++;
      return;
    }
    while (this.idx < events.length && events[this.idx].t < t - 0.02) this.idx++;
    while (this.idx < events.length && events[this.idx].t <= horizon) {
      var e = events[this.idx++];
      if (!e.midi || e.midi <= 0) continue;   /* 休止符：只佔時值，不發聲 */
      if (!this.melody && e.kind === 'melody') continue;
      var when = this.transport.ctxTime(e.t);
      if (when >= ctxNow - 0.03) {
        this.piano.schedule(e.midi, when, e.dur, e.vel, e.pan, e.inst);
      }
    }
  };

  Player.prototype.start = function (leadSec) {
    var self = this;
    this.ended = false;
    this.transport.play(leadSec);
    this.idx = lowerBound(this.song.events, this.transport.offset);
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(function () { self.pump(); }, 40);
    this.pump();
    if (this.handlers.onState) this.handlers.onState(true);
    requestAnimationFrame(this.frameBound);
  };

  Player.prototype.pause = function () {
    this.transport.pause();
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.piano.stopAll();
    if (this.handlers.onTick) this.handlers.onTick(this.transport.time());
    if (this.handlers.onState) this.handlers.onState(false);
  };

  Player.prototype.seek = function (t, leadSec) {
    var was = this.transport.playing;
    this.transport.pause();
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.piano.stopAll();
    this.transport.seek(t, leadSec);
    this.ended = false;
    if (was) {
      this.start(leadSec);
    } else {
      if (this.handlers.onTick) this.handlers.onTick(this.transport.time());
      if (this.handlers.onState) this.handlers.onState(false);
    }
  };

  Player.prototype.frame = function () {
    if (!this.transport.playing) return;
    var t = this.transport.time();
    if (this.handlers.onTick) this.handlers.onTick(t);
    if (t >= this.song.duration - 0.02) {
      this.transport.pause();
      this.transport.offset = this.song.duration;
      if (this.timer) { clearInterval(this.timer); this.timer = null; }
      this.ended = true;
      if (this.handlers.onTick) this.handlers.onTick(this.song.duration);
      if (this.handlers.onState) this.handlers.onState(false);
      if (this.handlers.onEnd) this.handlers.onEnd();
      return;
    }
    requestAnimationFrame(this.frameBound);
  };

  /* ------------------------------------------------------------ subtitles -- */

  function getVerseSlot(song, sec) {
    if (!song || !sec || (sec.type !== 'verse' && sec.type !== 'chorus')) return -1;
    if (sec.vi != null) return sec.vi;
    if (song.score && song.score.sections && song.score.form) {
      var si = findSectionIndex(song, sec);
      if (si >= 0) return si;
    }
    return sec.verse != null ? sec.verse : -1;
  }

  function getVerseData(song, sec) {
    var slot = getVerseSlot(song, sec);
    return (slot >= 0 && song && song.verses) ? (song.verses[slot] || null) : null;
  }

  function activeInfo(song, sec, beat) {
    if (!sec) return null;
    if (sec.type !== 'verse' && sec.type !== 'chorus') return null;
    var vd = getVerseData(song, sec);
    if (!vd) return null;
    var rel = beat - vd.start;
    var idx = 0;
    for (var i = 0; i < vd.chars.length; i++) {
      var c = vd.chars[i];
      if (c && c.start <= rel + 0.0001) idx = i;
    }
    var c2 = vd.chars[idx];
    var p = c2 ? (rel - c2.start) / Math.max(0.05, c2.end - c2.start) : 0;
    return { idx: idx, p: Math.max(0, Math.min(1, p)), start: c2 ? c2.start : 0, end: c2 ? c2.end : 0 };
  }

  function lineIndexFor(vd, idx) {
    for (var i = 0; i < vd.lines.length; i++) {
      for (var j = 0; j < vd.lines[i].length; j++) {
        if (vd.lines[i][j].idx === idx) return i;
      }
    }
    return 0;
  }

  function lineHtml(line, baseClass) {
    return lineHtml(line, baseClass, null);
  }

  /* 簡譜：主音表（調號 → 音級符號） */


  function lineHtml(line, baseClass) {
    return line.map(function (c) {
      var cls = baseClass || '';
      if (c.idx < 0) cls += ' punct';
      return '<span class="ch ' + cls + '" data-idx="' + c.idx + '">' +
        c.ch.replace(/&/g, '&').replace(/</g, '<') + '</span>';
    }).join('');
  }

  /* prev/next 可為單行（陣列元素是字元物件）或多行（陣列元素是行陣列或段落標籤物件） */
  function linesHtmlMulti(x) {
    if (!x || !x.length) return '';
    if (x[0] && x[0].ch !== undefined) {
      return '<div class="sub-line dim">' + lineHtml(x, 'dim', null) + '</div>';
    }
    return x.map(function (ln) {
      if (ln && ln.kind === 'tag') {
        var safe = String(ln.label || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
        return '<div class="sub-next-tag">' + safe + '</div>';
      }
      return '<div class="sub-line dim">' + lineHtml(ln, 'dim', null) + '</div>';
    }).join('');
  }

  function findSectionIndex(song, sec) {
    var secs = song && song.sections;
    if (!secs || !sec) return -1;
    for (var i = 0; i < secs.length; i++) {
      if (secs[i] === sec) return i;
    }
    return -1;
  }

  function sectionLabel(sec) {
    if (!sec) return '';
    return sec.type === 'chorus' ? '\u526f\u6b4c' : '\u7b2c ' + ((sec.verse || 0) + 1) + ' \u7bc0';
  }

  function collectUpcomingLines(song, startSecIdx, limit, out) {
    var secs = song && song.sections;
    if (!secs || limit <= 0) return;
    var used = out.length;
    for (var i = startSecIdx; i < secs.length && used < limit; i++) {
      var s = secs[i];
      if (!s || (s.type !== 'verse' && s.type !== 'chorus')) continue;
      var vd = getVerseData(song, s);
      if (!vd || !vd.lines || !vd.lines.length) continue;
      if (used > 0) {
        if (limit - used < 2) break;
        out.push({ kind: 'tag', label: sectionLabel(s) });
        used += 1;
      }
      for (var k = 0; k < vd.lines.length && used < limit; k++) {
        out.push(vd.lines[k]);
        used += 1;
      }
    }
  }

  function SubtitleView(root, song) {
    this.root = root;
    this.song = song;
    this.key = null;
    this.spans = {};
    this.state = null;
  }

  /* 依底欄（#subtitle）可用高度自動決定後續行數：只顯目前行＋後續行
     （不顯前一行），高螢幕多顯幾行、矮螢幕少顯；上限 14 行並以實際容器高度裁剪 */
  SubtitleView.prototype.fitCounts = function () {
    var fb = { prev: 0, next: 4 };
    var root = this.root;
    if (!root) return fb;
    var ds = document.documentElement.dataset || {};
    var budget = root.clientHeight || root.getBoundingClientRect().height || 180;
    var rootStyleCs = getComputedStyle(document.documentElement);
    var cacheKey = window.innerWidth + 'x' + window.innerHeight + '|' +
      (ds.device || '') + '|' + (ds.orient || '') + '|' + Math.round(budget) + '|' +
      (rootStyleCs.getPropertyValue('--lyric-scale') || '') + '|' +
      (rootStyleCs.getPropertyValue('--sub-cur-size') || '') + '|' +
      (rootStyleCs.getPropertyValue('--vscale') || '') + '|' +
      document.body.classList.contains('bpm-font') + '|' + root.clientWidth;
    if (this._fitCacheKey === cacheKey && this._fitCache) return this._fitCache;
    var nextEl = root.querySelector('.sub-next');
    var curEl = root.querySelector('.sub-cur');
    var metaEl = root.querySelector('.sub-meta');
    if (!nextEl || !curEl) return fb;
    function linePx(el) {
      var cs = getComputedStyle(el);
      var fs = parseFloat(cs.fontSize) || 16;
      var lh = parseFloat(cs.lineHeight);
      if (!lh || lh <= 0) return fs * 1.6;
      return lh < 5 ? fs * lh : lh;
    }
    var rootCs = getComputedStyle(root);
    var padV = (parseFloat(rootCs.paddingTop) || 0) + (parseFloat(rootCs.paddingBottom) || 0);
    var sideLH = linePx(nextEl);
    var curLH = linePx(curEl);
    var metaH = metaEl ? metaEl.getBoundingClientRect().height + 6 : 24;
    var usable = budget - padV - metaH - curLH - 8;
    var side = usable > 0 ? Math.floor(usable / sideLH) : 0;
    if (side > 14) side = 14;
    var counts = { prev: 0, next: side };
    this._fitCacheKey = cacheKey;
    this._fitCache = counts;
    return counts;
  };

  SubtitleView.prototype.render = function (state) {
    var song = this.song;
    var label, prev = null, cur = null, next = null, key;
    var sec = state.sec;
    var secIdx = findSectionIndex(song, sec);
    var vd = getVerseData(song, sec);

    /* 確保 vd 有 display 欄位（經典格式可能缺） */
    if (vd && !vd.display && vd.text) {
      vd.display = splitLines(vd.text);
    }

    var counts = this.fitCounts();

    if ((sec.type === 'verse' || sec.type === 'chorus') && vd) {
      var li = lineIndexFor(vd, state.info ? state.info.idx : 0);
      label = sectionLabel(sec);
      /* 多行視窗：目前行＋後續行數（含下一段預告）依底欄高度自動調整 */
      var totalLines = vd.lines.length;
      var winEnd = Math.min(totalLines, li + 1 + counts.next);
      prev = [];
      cur = vd.lines[li];
      next = vd.lines.slice(li + 1, winEnd);
      if (next.length < counts.next && secIdx >= 0) {
        collectUpcomingLines(song, secIdx + 1, counts.next, next);
      }
      key = 's' + getVerseSlot(song, sec) + '-' + li + '-n' + counts.next;
    } else {
      var type = sec.type;
      label = type === 'intro' ? '\u524d\u594f' : type === 'interlude' ? '\u9593\u594f' : '\u5c3e\u594f';
      var status = type === 'intro' ? '\u524d\u594f' : type === 'interlude' ? '\u9593\u594f' : '\u5c3e\u594f';
      cur = [{ ch: status, idx: -2 }];
      next = [];
      if (type === 'intro' || type === 'interlude') {
        if (secIdx >= 0) {
          collectUpcomingLines(song, secIdx + 1, counts.next, next);
        } else if (type === 'intro' && song.verses[0]) {
          next = song.verses[0].lines.slice(0, counts.next);
        } else if (type === 'interlude') {
          var nx = song.verses[sec.nextSlot != null ? sec.nextSlot : sec.next];
          if (nx) next = nx.lines.slice(0, counts.next);
        }
      }
      key = type + (sec.verse != null ? sec.verse : '') +
        (sec.next != null ? '-' + sec.next : '') + '-n' + counts.next;
    }

    this.root.querySelector('.sub-verse').textContent = label;
    this.root.querySelector('.sub-prev').innerHTML = linesHtmlMulti(prev);
    this.root.querySelector('.sub-cur').innerHTML = cur ? lineHtml(cur, 'cur', null) : '';
    var nextEl = this.root.querySelector('.sub-next');
    nextEl.innerHTML = linesHtmlMulti(next);

    /* 若目前行或後續行因字體放大而換行，裁除超出可用高度的尾端行避免半行截斷 */
    var maxH = nextEl.clientHeight;
    if (maxH > 0) {
      var items = Array.prototype.slice.call(nextEl.children);
      for (var k = items.length - 1; k >= 0; k--) {
        var el = items[k];
        if (el.offsetTop + el.offsetHeight > maxH + 1) {
          nextEl.removeChild(el);
        } else {
          break;
        }
      }
      while (nextEl.lastElementChild && nextEl.lastElementChild.classList.contains('sub-next-tag')) {
        nextEl.removeChild(nextEl.lastElementChild);
      }
    }

    this.spans = {};
    var nodes = this.root.querySelectorAll('.sub-cur .ch');
    for (var i = 0; i < nodes.length; i++) {
      var idx = parseInt(nodes[i].getAttribute('data-idx'), 10);
      if (idx >= 0) this.spans[idx] = nodes[i];
    }
    this.key = key;
  };

  SubtitleView.prototype.update = function (beat, leadSec) {
    var defaultLead = (this.song && this.song.spb) ? Math.min(0.30, this.song.spb * 0.45) : 0.30;
    var secLead = leadSec == null ? defaultLead : leadSec;
    var leadBeat = (this.song && this.song.spb) ? (secLead / this.song.spb) : 0;
    var hlBeat = beat + leadBeat;
    var sec = this.song.sectionAt(hlBeat);
    var info = activeInfo(this.song, sec, hlBeat);
    var state = { sec: sec, info: info };
    var nextCount = this.fitCounts().next;
    var key;
    if (sec.type === 'verse' || sec.type === 'chorus') {
      var vd = getVerseData(this.song, sec);
      if (vd) {
        key = 's' + getVerseSlot(this.song, sec) + '-' + lineIndexFor(vd, info ? info.idx : 0) +
          '-n' + nextCount;
      } else {
        key = sec.type + '-missing-n' + nextCount;
      }
    } else {
      key = sec.type + (sec.verse != null ? sec.verse : '') +
        (sec.next != null ? '-' + sec.next : '') + '-n' + nextCount;
    }
    if (key !== this.key) this.render(state);

    var active = info ? info.idx : -1;
    var p = info ? info.p : 0;
    var spans = this.spans;
    Object.keys(spans).forEach(function (k) {
      var i = parseInt(k, 10);
      var span = spans[k];
      if (!span) return;
      if (i === active) {
        span.className = 'ch active';
        span.style.setProperty('--p', (p * 100).toFixed(1) + '%');
      } else if (i < active) {
        span.className = 'ch sung';
        span.style.removeProperty('--p');
      } else {
        span.className = 'ch todo';
        span.style.removeProperty('--p');
      }
    });
    this.state = state;
  };

  /* --------------------------------------------------------------- piano roll -- */

  function PianoRoll(canvas, song) {
    this.canvas = canvas;
    this.song = song;
    this.ctx = canvas.getContext('2d');
  }

  PianoRoll.prototype.draw = function (t) {
    var canvas = this.canvas;
    var dpr = window.devicePixelRatio || 1;
    var w = canvas.clientWidth;
    var h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
    }
    var c = this.ctx;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);

    var past = 1.6, future = 3.4;
    var t0 = t - past, t1 = t + future;
    var ms = 32, mx = 86;
    function x(time) { return (time - t0) / (t1 - t0) * w; }
    function y(midi) { return h - (midi - ms) / (mx - ms) * h; }

    /* beat grid */
    c.strokeStyle = 'rgba(255,255,255,0.055)';
    c.lineWidth = 1;
    var beat = this.song.spb;
    var start = Math.ceil(t0 / beat);
    for (var i = start; i * beat <= t1; i++) {
      var xx = x(i * beat);
      c.beginPath();
      c.moveTo(xx, 0);
      c.lineTo(xx, h);
      c.stroke();
    }

    var events = this.song.events;
    /* 整首只顯示金色主旋律橫條，隱藏所有伴奏和弦／低音橫條 */
    for (var k = 0; k < events.length; k++) {
      var e = events[k];
      if (e.t + e.dur < t0) continue;
      if (e.t > t1) break;
      if (e.kind !== 'melody') continue;
      var x0 = x(e.t), x1 = x(e.t + e.dur);
      var yy = y(e.midi);
      c.fillStyle = 'rgba(255,207,110,' + (e.t <= t ? 0.9 : 0.42) + ')';
      c.fillRect(x0, yy - 0.8, Math.max(2, x1 - x0), 1.6);
    }

    /* playhead */
    var px = x(t);
    var grad = c.createLinearGradient(px - 24, 0, px + 2, 0);
    grad.addColorStop(0, 'rgba(255,212,121,0)');
    grad.addColorStop(1, 'rgba(255,212,121,0.22)');
    c.fillStyle = grad;
    c.fillRect(px - 24, 0, 26, h);
    c.fillStyle = '#ffd479';
    c.fillRect(px, 0, 1.6, h);
  };

  /* ---------------------------------------------------------------- export -- */

  global.HymnKaraoke = {
    buildSong: buildSong,
    normalizeNotes: normalizeMelodyNotes,
    Piano: Piano,
    Transport: Transport,
    Player: Player,
    SubtitleView: SubtitleView,
    PianoRoll: PianoRoll,
    activeInfo: activeInfo,
    lineIndexFor: lineIndexFor,
    SAMPLE_ROOTS: SAMPLE_ROOTS
  };
})(window);
