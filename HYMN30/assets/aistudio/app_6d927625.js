(function () {
  'use strict';

  var H = window.HymnKaraoke;
  function $(sel) { return document.querySelector(sel); }

  function fmt(sec) {
    sec = Math.max(0, Math.floor(sec));
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  var ctx = new (window.AudioContext || window.webkitAudioContext)();
  var piano = new H.Piano(ctx);
  var song = null;
  var transport = null;
  var player = null;
  var view = null;
  var lastRenderT = 0;
  var roll = null;
  var chips = [];
  var ready = false;
  var pendingAutoPlay = false;
  var scoreError = false;

  var BOOK_NAMES = { 1: '詩歌', 2: '補充', 3: '新頌', 4: '紅本', 5: '兒童', 6: '藍本' };

  /* iOS / iframe unlock: the audio context may only start inside a user gesture,
     and it drops to "interrupted" whenever the phone locks or Siri cuts in. */
  function unlock() {
    if (ctx.state !== 'running' && ctx.resume) {
      try {
        var p = ctx.resume();
        if (p && p.catch) p.catch(function () {});
        return p;
      } catch (e) {}
    }
    return Promise.resolve();
  }
  function ensureAudioRunning() {
    if (ctx.state === 'running') return Promise.resolve(true);
    var p = unlock();
    return Promise.race([
      Promise.resolve(p).then(function () { return ctx.state === 'running'; }),
      new Promise(function (resolve) {
        setTimeout(function () { resolve(ctx.state === 'running'); }, 220);
      })
    ]);
  }
  document.addEventListener('pointerdown', unlock, { capture: true, passive: true });
  document.addEventListener('touchend', unlock, { capture: true, passive: true });
  document.addEventListener('click', unlock, { capture: true, passive: true });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      if (transport && transport.playing && player) player.pause();
    } else {
      unlock();
    }
  });

  function audioStateText() {
    return {
      running: '\u97f3\u8a0a\u6b63\u5e38',
      suspended: '\u97f3\u8a0a\u5f85\u555f\u52d5',
      interrupted: '\u97f3\u8a0a\u4e2d\u65b7',
      closed: '\u97f3\u8a0a\u5df2\u95dc\u9589'
    }[ctx.state] || ctx.state;
  }

  function refreshAudioLine() {
    if (!ready) return;
    $('#loadState').textContent = '\u92fc\u7434\u53d6\u6a23 ' + piano.loaded + ' \u500b\u30fb' + audioStateText();
  }
  if (ctx.addEventListener) ctx.addEventListener('statechange', refreshAudioLine);
  else ctx.onstatechange = refreshAudioLine;

  /* ---------------------------------------------------- lyric size -- */

  var SIZES = [1, 1.2, 1.4];
  var SIZE_LABELS = ['A', 'A+', 'A++'];
  var SIZE_NAMES = ['標準', '大', '特大'];
  var sizeIndex = 0;

  try {
    var saved = parseInt(localStorage.getItem('hymn7.lyricSize'), 10);
    if (saved >= 0 && saved < SIZES.length) sizeIndex = saved;
  } catch (e) { /* storage may be unavailable */ }

  var lyricScaleCustom = null;
  function applySize() {
    var sc = lyricScaleCustom != null ? lyricScaleCustom : SIZES[sizeIndex];
    document.documentElement.style.setProperty('--lyric-scale', String(sc));
    if (view) { view.key = null; render(lastRenderT); }
    var btn = $('#sizeBtn');
    if (btn) {
      btn.textContent = lyricScaleCustom != null ? 'A' : SIZE_LABELS[sizeIndex];
      btn.setAttribute('aria-label', '歌詞大小：' +
        (lyricScaleCustom != null ? Math.round(sc * 24) + 'px' : SIZE_NAMES[sizeIndex]));
    }
    try { localStorage.setItem('hymn7.lyricSize', String(sizeIndex)); } catch (e) {}
  }

  function cycleSize() {
    lyricScaleCustom = null;
    sizeIndex = (sizeIndex + 1) % SIZES.length;
    applySize();
  }

  /* Follow main app settings (fontSize & useBpmFont) directly */
  var jpShow = true;
  var bpmOn = false;
  function syncFromAppSettings() {
    var urlParams = new URLSearchParams(location.search);
    var urlFontSize = parseFloat(urlParams.get('fontSize') || '');
    var urlBpm = urlParams.get('bpm');
    var hasUrlFont = !isNaN(urlFontSize) && urlFontSize > 0;
    var hasUrlBpm = urlBpm === '1' || urlBpm === '0';

    try {
      var raw = localStorage.getItem('app_settings');
      if (raw) {
        var parsed = JSON.parse(raw);
        if (!hasUrlFont && typeof parsed.fontSize === 'number' && parsed.fontSize > 0) {
          lyricScaleCustom = parsed.fontSize / 24;
        }
        if (!hasUrlBpm && typeof parsed.useBpmFont === 'boolean') {
          bpmOn = parsed.useBpmFont;
        }
      }
    } catch (e) {}

    if (hasUrlFont) {
      lyricScaleCustom = urlFontSize / 24;
    }
    if (hasUrlBpm) {
      bpmOn = urlBpm === '1';
    }

    applySize();
    document.body.classList.toggle('bpm-font', bpmOn);
    if (typeof jpState !== 'undefined' && jpState) jpState.trackKey = '';
  }

  syncFromAppSettings();
  window.addEventListener('storage', function (e) {
    if (e.key === 'app_settings') {
      syncFromAppSettings();
    }
  });

  /* ------------------------------------ responsive vector & orientation -- */

  function detectLayout() {
    var vv = window.visualViewport;
    var W = (vv && vv.width) ? vv.width : window.innerWidth;
    var H = (vv && vv.height) ? vv.height : window.innerHeight;
    if (!W || !H) return;

    var orient = W > H * 1.05 ? 'landscape' : 'portrait';
    var minDim = Math.min(W, H);
    var maxDim = Math.max(W, H);
    var device = minDim < 560 ? 'phone' : ((minDim < 1024 && maxDim <= 1380) ? 'tablet' : 'desktop');

    var vscale;
    if (orient === 'landscape') {
      var refW = device === 'phone' ? 844 : (device === 'tablet' ? 1100 : 1280);
      var refH = device === 'phone' ? 420 : (device === 'tablet' ? 760 : 800);
      var rawL = Math.min(W / refW, H / refH);
      vscale = device === 'phone' ? Math.max(0.76, Math.min(1.06, rawL))
        : (device === 'tablet' ? Math.max(0.95, Math.min(1.28, rawL))
        : Math.max(1.00, Math.min(1.42, rawL)));
    } else {
      var refPW = device === 'phone' ? 390 : (device === 'tablet' ? 780 : 960);
      var refPH = device === 'phone' ? 820 : (device === 'tablet' ? 1080 : 1120);
      var rawP = Math.min(W / refPW, H / refPH);
      vscale = device === 'phone' ? Math.max(0.84, Math.min(1.14, rawP))
        : (device === 'tablet' ? Math.max(0.98, Math.min(1.30, rawP))
        : Math.max(1.00, Math.min(1.38, rawP)));
    }

    var rootEl = document.documentElement;
    rootEl.dataset.device = device;
    rootEl.dataset.orient = orient;
    rootEl.style.setProperty('--vscale', vscale.toFixed(3));
    if (typeof jpState !== 'undefined' && jpState) jpState.trackKey = '';
    if (view) {
      view.key = null;
      view._fitCacheKey = null;
      render(lastRenderT);
    }
  }

  window.addEventListener('resize', detectLayout);
  if (window.visualViewport && window.visualViewport.addEventListener) {
    window.visualViewport.addEventListener('resize', detectLayout);
  }
  window.addEventListener('orientationchange', function () {
    setTimeout(detectLayout, 180);
  });
  detectLayout();

  /* ----------------------------------------------------------- ui -- */

  function setPlaying(on) {
    $('#playIcon').textContent = on ? '\u275a\u275a' : '\u25b6';
    $('#play').setAttribute('aria-label', on ? '\u66ab\u505c' : '\u64ad\u653e');
    if (on) {
      $('#statusText').textContent = '\u92fc\u7434\u5373\u6642\u6f14\u594f\u4e2d\u30fb' + audioStateText();
    } else if (player && player.ended) {
      $('#statusText').textContent = '\u6f14\u594f\u7d50\u675f';
    } else {
      $('#statusText').textContent = '\u7531\u6b4c\u8b5c\u5373\u6642\u6f14\u594f\u30fb\u6c92\u6709\u9810\u9304\u97f3\u6a94';
    }
  }

  /* ---- jianpu strip above the roll: fullwidth digits scroll left with the music ---- */
  var jpState = { song: null, trackKey: '', cumPx: null, pxPerBeat: 44, cur: -2, dashes: [], dashPx: 40, dashCur: -2 };
  function jpDegOf(n, sc) {
    if (n.deg != null) {
      var sh = n.sharp ? 1 : (n.acc === '#' ? 1 : (n.acc === 'b' || n.acc === '\u266d' ? -1 : 0));
      return { deg: n.deg, oct: n.oct || 0, sharp: sh };
    }
    var PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
    var m = /^([A-G])(b|#)?(m?)/.exec(sc.key || 'C');
    var tonic = (PC[m[1]] || 0) + (m[2] === 'b' ? -1 : (m[2] === '#' ? 1 : 0));
    var scale = m[3] === 'm' ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
    var midi = n.midi || 0;
    for (var pass = 0; pass < 3; pass++) {
      var want = pass === 0 ? [0] : (pass === 1 ? [1, -1] : []);
      for (var wi = 0; wi < want.length; wi++) {
        for (var deg = 1; deg <= 7; deg++) {
          for (var oct = -2; oct <= 2; oct++) {
            if (60 + tonic + scale[deg - 1] + 12 * oct + want[wi] === midi) {
              return { deg: deg, oct: oct, sharp: want[wi] };
            }
          }
        }
      }
    }
    return { deg: 1, oct: 0, sharp: 0 };
  }
  function jpBuildTrack(notes, u, sc) {
    var strip = document.getElementById('jianpuStrip');
    var W = strip ? strip.clientWidth : 700;
    var spb = (song && song.spb) || 0.75;
    var bpb = (song && song.bpb) || (parseInt(String(sc.time || '4/4').split('/')[0], 10) || 4);
    var pxPerBeat = spb * W / 7.5;
    /* timeline positions per note: bar cumulative beats + within-bar beat offset */
    var barDur = {}, minBar = null, maxBar = null;
    notes.forEach(function (n) {
      var b = (n.bar == null ? 1 : n.bar);
      var end = ((n.beat || 1) - 1) + (n.beats || u);
      if (barDur[b] == null || end > barDur[b]) barDur[b] = end;
      if (minBar == null || b < minBar) minBar = b;
      if (maxBar == null || b > maxBar) maxBar = b;
    });
    var barCum = {}, runB = 0;
    for (var bb = minBar; bb <= maxBar; bb++) {
      barCum[bb] = runB;
      runB += (barDur[bb] != null ? barDur[bb] : bpb);
    }
    function noteStartBeats(n) {
      var b = (n.bar == null ? 1 : n.bar);
      return (barCum[b] || 0) + ((n.beat || 1) - 1);
    }
    /* triplet middle-note marking (font glyph 'o' draws the -3- bracket) */
    var tripMid = {};
    var runStart = -1, runLen = 0;
    function flushRun() {
      if (runLen >= 3) tripMid[runStart + Math.floor(runLen / 2)] = true;
      runStart = -1; runLen = 0;
    }
    notes.forEach(function (n, i) {
      var r = (n.beats || u) / u;
      var trip = Math.abs(r - 2 / 3) < 0.03 || Math.abs(r - 1 / 3) < 0.03;
      if (trip) { if (runStart < 0) runStart = i; runLen++; } else flushRun();
    });
    flushRun();
    function decomp(n) {
      var r = (n.beats || u) / u;
      var ul = '', aug = false, dashes = 0, halfDash = false;
      if (Math.abs(r - 2 / 3) < 0.03) return { ul: '', aug: aug, dashes: 0, halfDash: false };
      if (Math.abs(r - 1 / 3) < 0.03) return { ul: 'x', aug: aug, dashes: 0, halfDash: false };
      if (Math.abs(r - 0.25) < 0.03) ul = 'b';
      else if (Math.abs(r - 0.5) < 0.03) ul = 'x';
      else if (Math.abs(r - 0.375) < 0.02) { ul = 'b'; aug = true; }
      else if (Math.abs(r - 0.75) < 0.03) { ul = 'x'; aug = true; }
      else if (Math.abs(r - 1.5) < 0.03) { aug = true; }
      else if (Math.abs(r - 1) >= 0.03) {
        var whole = Math.floor(r + 1e-6), frac = r - whole;
        if (whole >= 2) dashes = whole - 1;
        if (Math.abs(frac - 0.5) < 0.03) { if (whole === 1) aug = true; else halfDash = true; }
        else if (Math.abs(frac - 0.75) < 0.03) { ul = 'x'; halfDash = true; }
        else if (Math.abs(frac - 0.25) < 0.03) { halfDash = true; }
      }
      return { ul: ul, aug: aug, dashes: dashes, halfDash: halfDash };
    }
    /* cells per note (digit cell + dash cells); syllable runs split per bar
       get printed-style slur arcs: first cell 't', middle 'y', last 'u' */
    var hasSlurField = notes.some(function (n) { return !n.rest && ('slur' in n); });
    function isCont(n, prev) {
      if (n.rest) return false;
      if (hasSlurField) return n.slur === 1;
      return !!(prev && !prev.rest && n.syllable == null && n.lyric != null && n.lyric === prev.lyric);
    }
    var noteCells = notes.map(function (n) {
      var dm = decomp(n);
      var cells = [{ kind: 'dig', bar: (n.bar == null ? 1 : n.bar) }];
      for (var dc = 0; dc < dm.dashes; dc++) cells.push({ kind: 'dash', bar: (n.bar == null ? 1 : n.bar), txt: ';' });
      if (dm.halfDash) cells.push({ kind: 'dash', bar: (n.bar == null ? 1 : n.bar), txt: ':' });
      return { dm: dm, cells: cells };
    });
    /* slur groups (>=2 note heads): their jianpu characters are tinted red
       instead of drawing arc hooks */
    var slurNotes = {};
    (function markSlurs() {
      var i = 0;
      while (i < notes.length) {
        if (notes[i].rest || isCont(notes[i], notes[i - 1])) { i++; continue; }
        var j = i;
        while (j + 1 < notes.length && isCont(notes[j + 1], notes[j])) j++;
        if (j > i) { for (var k3 = i; k3 <= j; k3++) slurNotes[k3] = true; }
        i = j + 1;
      }
    })();
    var h = '', cumPx = [], prevBar = null;
    var LETTERS = 'asdfghj';
    notes.forEach(function (n, i) {
      var startB = noteStartBeats(n);
      var leftPx = startB * pxPerBeat;
      cumPx.push(leftPx);
      var bar = (n.bar == null ? 1 : n.bar);
      if (prevBar != null && bar !== prevBar) {
        h += '<span class="dn bar" style="left:' + (barCum[bar] * pxPerBeat).toFixed(1) + 'px">\u2019</span>';
      }
      prevBar = bar;
      var d = jpDegOf(n, sc);
      var dm = noteCells[i].dm;
      var pre = '';
      if (tripMid[i]) pre += 'o';
      var octCh = '', ulCh = dm.ul;
      if (!n.rest) {
        if (d.oct > 0) { for (var o1 = 0; o1 < d.oct; o1++) octCh += 'r'; }
        else if (d.oct < 0) {
          if (ulCh === 'x') { octCh = 'v'; ulCh = ''; }
          else if (ulCh === 'b') { octCh = 'm'; ulCh = ''; }
          else { for (var o2 = 0; o2 < -d.oct; o2++) octCh += 'z'; }
        }
      }
      var sharpPre = d.sharp === 1 ? 'q' : '';
      var flatHtml = d.sharp === -1 ? '<span class="acc">\u266d</span>' : '';
      var letter = n.rest ? 'k' : LETTERS.charAt(d.deg - 1);
      var cls = 'dn' + (n.rest ? ' rst' : '') + (slurNotes[i] ? ' sl' : '');
      h += '<span class="' + cls + '" data-i="' + i + '" style="left:' + leftPx.toFixed(1) + 'px">' +
        flatHtml + pre + sharpPre + octCh + ulCh + letter + (dm.aug ? 'L' : '') + '</span>';
      noteCells[i].cells.forEach(function (cell, ci) {
        if (cell.kind !== 'dash') return;
        var cellBeat = startB + ci * u;
        h += '<span class="dn dash' + (slurNotes[i] ? ' sl' : '') + '" data-dash="' + i + '" data-at="' + (cellBeat * pxPerBeat).toFixed(1) + '" style="left:' + (cellBeat * pxPerBeat).toFixed(1) + 'px">' + cell.txt + '</span>';
      });
    });
    /* final double bar */
    h += '<span class="dn bar" style="left:' + (runB * pxPerBeat).toFixed(1) + 'px">//</span>';
    return { html: h, cumPx: cumPx, pxPerBeat: pxPerBeat, W: W, dashPx: u * pxPerBeat };
  }
  function updateJianpu(beat, sec) {
    var strip = document.getElementById('jianpuStrip');
    var track = document.getElementById('jianpuTrack');
    if (!strip || !track || !song || !song.score || !sec) return;
    if (jpState.song !== song) { jpState.song = song; jpState.trackKey = ''; jpState.cur = -2; jpState.dashCur = -2; }
    var sc = song.score, type = sec.type;
    if (!jpShow || (type !== 'verse' && type !== 'chorus')) {
      strip.classList.add('is-idle');
      if (track.innerHTML) track.innerHTML = '';
      jpState.trackKey = '';
      return;
    }
    strip.classList.remove('is-idle');
    var notes = (type === 'chorus' ? (sc.melody_chorus || []) : (sc.melody || [])).slice();
    notes.sort(function (a, b) { return ((a.bar || 1) - (b.bar || 1)) || ((a.beat || 1) - (b.beat || 1)); });
    if (!notes.length) {
      if (track.innerHTML) track.innerHTML = '';
      jpState.trackKey = '';
      return;
    }
    var local = beat - sec.start;
    var denom = parseInt(String(sc.time || '4/4').split('/')[1], 10) || 4;
    var u = 4 / denom;
    var trackKey = type + '|' + notes.length + '|' + (notes[0].bar || 1) + ':' + (notes[0].deg || 0) + ':' + (notes[notes.length - 1].bar || 0);
    var W = strip.clientWidth;
    if (jpState.trackKey !== trackKey || jpState.W !== W) {
      jpState.trackKey = trackKey;
      jpState.W = W;
      var built = jpBuildTrack(notes, u, sc);
      jpState.cumPx = built.cumPx;
      jpState.pxPerBeat = built.pxPerBeat;
      jpState.dashPx = built.dashPx;
      track.innerHTML = built.html;
      jpState.dashes = Array.prototype.map.call(track.querySelectorAll('.dn.dash'), function (el) {
        return { el: el, at: parseFloat(el.getAttribute('data-at')) };
      });
      jpState.cur = -2;
      jpState.dashCur = -2;
    }
    var spb = song.spb || 0.75;
    var tx = (2.7 - local * spb) / 7.5 * W;
    track.style.transform = 'translateX(' + tx.toFixed(1) + 'px)';
    var lp = local * jpState.pxPerBeat, cumPx = jpState.cumPx, ci = -1;
    for (var j = 0; j < cumPx.length; j++) {
      if (lp >= cumPx[j] - 1e-6) ci = j; else break;
    }
    if (ci !== jpState.cur) {
      jpState.cur = ci;
      var dns = track.querySelectorAll('.dn[data-i]');
      for (var k = 0; k < dns.length; k++) {
        dns[k].classList.toggle('cur', parseInt(dns[k].getAttribute('data-i'), 10) === ci);
      }
    }
    var dci = -1;
    for (var d = 0; d < jpState.dashes.length; d++) {
      var dd = jpState.dashes[d];
      if (lp >= dd.at - 1e-6 && lp < dd.at + jpState.dashPx) { dci = d; break; }
    }
    if (dci !== jpState.dashCur) {
      if (jpState.dashCur >= 0 && jpState.dashes[jpState.dashCur]) jpState.dashes[jpState.dashCur].el.classList.remove('cur');
      jpState.dashCur = dci;
      if (dci >= 0) jpState.dashes[dci].el.classList.add('cur');
    }
  }

  function render(t) {
    lastRenderT = t;
    if (!song) return;
    var beat = t / song.spb;
    view.update(beat);
    roll.draw(t);

    $('#progressFill').style.width = Math.min(100, t / song.duration * 100).toFixed(2) + '%';
    $('#subClock').textContent = fmt(t) + ' / ' + fmt(song.duration);

        var sec = song.sectionAt(beat);
    /* 橫條（字幕列）依段落換色 */
    var barEl = document.querySelector('.bar');
    if (barEl) {
      barEl.classList.remove('sec-verse', 'sec-chorus', 'sec-intro',
                             'sec-interlude', 'sec-outro');
      barEl.classList.add('sec-' + sec.type);
    }

    var chord = song.chordAt(beat);
    $('#chordLabel').textContent = (chord && chord.symbol) ? chord.symbol : '\u00a0';
    updateJianpu(beat, sec);

    var dot = Math.floor(((beat % 4) + 4) % 4);
    var dots = $('#beatDots').children;
    for (var i = 0; i < dots.length; i++) dots[i].className = i === dot ? 'on' : '';

    /* the chip of the block that is sounding (or the one just before it) */
    var beatNow = t / song.spb;
    var activeChip = -1;
    for (var j = 0; j < chips.length; j++) {
      if (chips[j].beat <= beatNow + 0.0001) activeChip = j;
      else break;
    }
    for (var k = 0; k < chips.length; k++) {
      chips[k].el.classList.toggle('active', k === activeChip);
    }
  }

  function buildChips() {
    var box = $('#chips');
    box.innerHTML = '';
    chips = [];
    song.verseStarts.forEach(function (beat, i) {
      addChip(String(i + 1), beat);
    });
    (song.chorusStarts || []).forEach(function (beat) {
      addChip('\u526f', beat);
    });
    chips.sort(function (a, b) { return a.beat - b.beat; });
    chips.forEach(function (c) { box.appendChild(c.el); });

    function addChip(label, beat) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip' + (label === '\u526f' ? ' chorus' : '');
      b.textContent = label;
      b.addEventListener('click', function () {
        if (!player || !ready) return;
        var was = transport.playing;
        player.seek(beat * song.spb + 0.12);
        if (!was) { startPlayback(); }
      });
      chips.push({ el: b, beat: beat });
    }
  }

  /* -------------------------------------------------------- score -- */

  /* ?book=B&hymn=N: 以 B 本 N 首讀取歌譜（hymn_B_CCC.json，B=book, CCC=code）；
     舊格式 ?hymn=N（大本）仍相容。預設 大本 1 */
  var params = new URLSearchParams(location.search);
  var book = (params.get('book') || '1').replace(/[^0-9]/g, '') || '1';
  var hymnNo = (params.get('hymn') || '1').replace(/[^0-9]/g, '') || '1';
  var pad = parseInt(hymnNo, 10) >= 1000 ? hymnNo : ('000' + hymnNo).slice(-3);
  /* 純歌詞頁按鈕與回到首頁按鈕：在內嵌模式中直接通知主程式切換，獨立開啟時跳轉回主頁 */
  var lyricBtn = $('#lyricBtn');
  var homeBtn = $('#homeBtn');
  if (lyricBtn) {
    lyricBtn.href = '../../index.html?book=' + book + '&hymn=' + hymnNo;
    lyricBtn.addEventListener('click', function (e) {
      if (window.parent && window.parent !== window) {
        e.preventDefault();
        if (player && transport && transport.playing) player.pause();
        if (piano) piano.stopAll();
        window.parent.postMessage({ type: 'hymn-karaoke-action', action: 'lyrics', book: Number(book), hymn: Number(hymnNo) }, '*');
      }
    });
  }
  if (homeBtn) {
    homeBtn.href = '../../';
    homeBtn.addEventListener('click', function (e) {
      if (window.parent && window.parent !== window) {
        e.preventDefault();
        if (player && transport && transport.playing) player.pause();
        if (piano) piano.stopAll();
        window.parent.postMessage({ type: 'hymn-karaoke-action', action: 'home' }, '*');
      }
    });
  }

  /* 伴奏：只使用詩歌伴奏（chorale 四部和聲彈法），經典伴奏已移除 */
  var scoreData = null;
  var accStyle = 'chorale';
  function applyAccBtn() {
    var b = $('#accBtn');
    if (b) {
      b.textContent = accStyle === 'chorale' ? '詩歌伴奏' : '經典伴奏';
      b.setAttribute('aria-pressed', String(accStyle === 'chorale'));
      b.classList.toggle('on', accStyle === 'chorale');
    }
  }
  applyAccBtn();

  function startPlayback() {
    if (!player || !ready) return;
    if (player.ended || transport.offset >= song.duration - 0.01) player.seek(0);
    var playBtn = $('#play');
    if (ctx.state === 'running') {
      document.body.classList.remove('show-foot');
      if (playBtn) playBtn.classList.remove('warn');
      player.start();
      return;
    }
    ensureAudioRunning().then(function () {
      if (!player || !ready) return;
      if (player.ended || transport.offset >= song.duration - 0.01) player.seek(0);
      player.start();
      setTimeout(function () {
        if (transport && transport.playing && ctx.state !== 'running') {
          if (playBtn) playBtn.classList.add('warn');
          document.body.classList.add('show-foot');
          $('#statusText').textContent = '\u8acb\u518d\u9ede\u64ca\u4e00\u6b21\u756b\u9762\u6216\u64ad\u653e\u9215\u4ee5\u555f\u52d5\u8072\u97f3';
        } else {
          if (playBtn) playBtn.classList.remove('warn');
          if (!scoreError) document.body.classList.remove('show-foot');
        }
      }, 450);
    });
  }

  function startSong() {
    if (!scoreData) return;
    scoreError = false;
    var score = scoreData;
    song = H.buildSong(score, accStyle);
    transport = new H.Transport(ctx, song.duration);
    view = new H.SubtitleView($('#subtitle'), song);
    roll = new H.PianoRoll($('#roll'), song);

    $('#title').textContent = score.title;
    $('#headTitle').textContent = (BOOK_NAMES[book] || '詩歌') + ' ' + hymnNo;
    document.title = (BOOK_NAMES[book] || '詩歌') + ' ' + hymnNo + ' · ' + score.title;
    $('#metaKey').textContent = score.key.replace('b', '\u266d');
    $('#metaTime').textContent = score.time;
    $('#metaBpm').textContent = '\u2669 = ' + score.bpm;
    var verseCount = (score.verses || []).length;
    $('#metaVerses').textContent = verseCount + ' \u7bc0' + (score.chorus ? ' \u526f' : '');

    buildChips();
    player = new H.Player(song, piano, transport, {
      onTick: render,
      onState: setPlaying,
      onEnd: function () { render(song.duration); }
    });
    window.__hymn7 = { ctx: ctx, piano: piano, song: song, transport: transport, player: player };

    ready = true;
    $('#play').disabled = false;
    document.body.classList.remove('show-foot');
    render(0);
    setPlaying(false);

    if (piano.loaded > 0 || piano.failed) {
      $('#loadState').textContent = piano.failed
        ? '\u4f7f\u7528\u5167\u5efa\u5408\u6210\u97f3\u8272'
        : '\u92fc\u7434\u53d6\u6a23 ' + piano.loaded + ' \u500b\u30fb' + audioStateText();
    } else {
      $('#loadState').textContent = '\u8f09\u5165\u92fc\u7434\u97f3\u8272\u4e2d\u2026';
      piano.load('./').then(function () {
        $('#loadState').textContent = piano.failed
          ? '\u4f7f\u7528\u5167\u5efa\u5408\u6210\u97f3\u8272'
          : '\u92fc\u7434\u53d6\u6a23 ' + piano.loaded + ' \u500b\u30fb' + audioStateText();
      });
    }

    if (pendingAutoPlay) {
      pendingAutoPlay = false;
      startPlayback();
    }
  }

  var accBtnEl = $('#accBtn');
  if (accBtnEl) accBtnEl.addEventListener('click', function () {
    accStyle = accStyle === 'chorale' ? 'classic' : 'chorale';
    try { localStorage.setItem('hymn7.accStyle', accStyle); } catch (e) {}
    applyAccBtn();
    if (!scoreData) return;
    var was = !!(player && transport && transport.playing);
    var off = (player && transport) ? transport.time() : 0;
    if (player) player.pause();
    startSong();
    if (off > 0.01 && player) player.seek(off);
    if (was) { startPlayback(); }
  });

  function findScoreInList(all) {
    if (!all || !all.length) return null;
    for (var i = 0; i < all.length; i++) {
      var item = all[i];
      var itemBook = item.book != null ? item.book : (item.hymn && item.hymn.book);
      var itemCode = item.code != null ? item.code : (item.hymn && item.hymn.code);
      if (String(itemBook) === String(book) &&
          parseInt(itemCode, 10) === parseInt(hymnNo, 10)) {
        return item;
      }
    }
    return null;
  }

  var REMOTE_HYMN_SONG_URL = 'https://timmyhymn.github.io/Thymn/hymnSong.js';

  function injectScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = function () {
        var loaded = (typeof hymnSong !== 'undefined' ? hymnSong : window.hymnSong) || null;
        if (!loaded || !loaded.length) {
          reject(new Error('hymnSong empty from ' + src));
          return;
        }
        try {
          if (window.parent && window.parent !== window) {
            window.parent.__hymnSongCache = loaded;
          }
        } catch (e) {}
        resolve(loaded);
      };
      s.onerror = function () { reject(new Error('failed to load ' + src)); };
      document.body.appendChild(s);
    });
  }

  function loadHymnSongScript() {
    var existing = null;
    try {
      if (typeof hymnSong !== 'undefined' && hymnSong && hymnSong.length) existing = hymnSong;
      else if (window.hymnSong && window.hymnSong.length) existing = window.hymnSong;
      else if (window.parent && window.parent !== window && window.parent.__hymnSongCache) {
        existing = window.parent.__hymnSongCache;
        window.hymnSong = existing;
      }
    } catch (e) {}
    if (existing) return Promise.resolve(existing);

    return injectScript(REMOTE_HYMN_SONG_URL);
  }

  /* accompaniment data: prefer cached/combined hymnSong.js, fall back to fetching single-hymn JSON */
  function loadScore() {
    $('#headTitle').textContent = (BOOK_NAMES[book] || '詩歌') + ' ' + hymnNo;
    document.body.classList.add('show-foot');
    $('#statusText').textContent = '載入樂譜中…';
    $('#loadState').textContent = '請稍候';

    /* Begin loading piano samples immediately in parallel with hymnSong */
    piano.load('./');

    loadHymnSongScript()
      .then(function (all) {
        var matched = findScoreInList(all);
        if (matched) {
          scoreData = matched;
          startSong();
          return null;
        }
        return fetch('./hymn_' + book + '_' + pad + '.json?v=raw8')
          .then(function (res) {
            if (!res.ok) throw new Error('score ' + res.status);
            var ct = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
            if (ct.indexOf('text/html') !== -1) throw new Error('no json score');
            return res.json();
          })
          .then(function (score) {
            scoreData = score;
            startSong();
          });
      })
      .catch(function (err) {
        console.warn('No score available for hymn:', book, hymnNo, err);
        scoreError = true;
        pendingAutoPlay = false;
        document.body.classList.add('show-foot');
        $('#title').textContent = (BOOK_NAMES[book] || '詩歌') + ' ' + hymnNo;
        $('#loadState').textContent = '無伴奏樂譜';
        $('#statusText').textContent = '此首詩歌尚無伴奏樂譜資料，請點擊右上角切回純歌詞頁';
      });
  }
  loadScore();

  /* ------------------------------------------------------ controls -- */

  $('#play').addEventListener('click', function () {
    unlock();
    if (!player || !ready) {
      if (scoreError) {
        document.body.classList.add('show-foot');
        $('#statusText').textContent = '此首詩歌尚無伴奏樂譜資料，請點擊右上角切回純歌詞頁';
      } else {
        pendingAutoPlay = true;
        document.body.classList.add('show-foot');
        $('#statusText').textContent = '樂譜載入中，完成後將自動開始播放…';
      }
      return;
    }
    if (transport.playing) {
      player.pause();
    } else {
      startPlayback();
    }
  });

  $('#restart').addEventListener('click', function () {
    if (player) player.seek(0);
  });

  $('#melodyBtn').addEventListener('click', function () {
    if (!player) return;
    player.melody = !player.melody;
    this.classList.toggle('on', player.melody);
    this.setAttribute('aria-pressed', String(player.melody));
  });


  $('#sizeBtn').addEventListener('click', cycleSize);

  /* scrubbing: drag anywhere on the progress strip */
  var progress = $('#progress');
  var scrub = { active: false, wasPlaying: false };

  function seekToClientX(x) {
    if (!player || !song) return;
    var r = progress.getBoundingClientRect();
    var ratio = Math.max(0, Math.min(1, (x - r.left) / r.width));
    player.seek(ratio * song.duration);
  }

  progress.addEventListener('pointerdown', function (e) {
    if (!player || !ready) return;
    scrub.active = true;
    scrub.wasPlaying = transport.playing;
    if (progress.setPointerCapture) {
      try { progress.setPointerCapture(e.pointerId); } catch (err) {}
    }
    if (transport.playing) player.pause();
    seekToClientX(e.clientX);
    e.preventDefault();
  });

  progress.addEventListener('pointermove', function (e) {
    if (!scrub.active) return;
    seekToClientX(e.clientX);
    e.preventDefault();
  });

  function endScrub() {
    if (!scrub.active) return;
    scrub.active = false;
    if (scrub.wasPlaying) { startPlayback(); }
  }
  progress.addEventListener('pointerup', endScrub);
  progress.addEventListener('pointercancel', endScrub);
  progress.addEventListener('lostpointercapture', endScrub);
})();
