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

  var params = new URLSearchParams(location.search);
  var book = (params.get('book') || '1').replace(/[^0-9]/g, '') || '1';
  var hymnNo = (params.get('hymn') || '1').replace(/[^0-9]/g, '') || '1';
  var syncRole = params.get('syncRole') || 'off';
  var clientMuted = params.get('syncAudio') === '0';
  try {
    var initSavedRaw = localStorage.getItem('app_settings');
    if (initSavedRaw) {
      var initSaved = JSON.parse(initSavedRaw);
      if (!params.has('syncRole') && typeof initSaved.syncRole === 'string') {
        syncRole = initSaved.syncRole || 'off';
      }
      if (!params.has('syncAudio') && initSaved.syncClientAudio === false) {
        clientMuted = true;
      } else if (initSaved.syncRole === 'client' && initSaved.syncClientAudio === false) {
        clientMuted = true;
      }
    }
  } catch (e) {}

  var ctx = new (window.AudioContext || window.webkitAudioContext)();
  var piano = new H.Piano(ctx);
  if (piano && piano.setMuted) {
    piano.setMuted(syncRole !== 'host' && !!clientMuted);
  }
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

  /* iOS / iframe unlock:
     1) Force Web Audio onto 'playback' session (ignores iPhone hardware Silent/Mute switch).
     2) Play a zero-amplitude 16-bit PCM <audio loop> while playing so older iOS Safari/WKWebView
        also switches AVAudioSession from Ambient (muted on speaker) to Playback (speaker audible).
     3) Resume AudioContext + play a 1-sample silent buffer inside user gestures. */
  function setPlaybackAudioSession() {
    try {
      if (navigator.audioSession && navigator.audioSession.type !== 'playback') {
        navigator.audioSession.type = 'playback';
      }
    } catch (e) {}
    try {
      if (window.parent && window.parent !== window && window.parent.navigator && window.parent.navigator.audioSession) {
        if (window.parent.navigator.audioSession.type !== 'playback') {
          window.parent.navigator.audioSession.type = 'playback';
        }
      }
    } catch (e) {}
  }
  setPlaybackAudioSession();

  var keepAliveAudio = null;
  var keepAliveUrl = null;
  var webAudioWarmed = false;

  function buildSilentWavUrl() {
    var sr = 8000, n = 4000;
    var dataLen = n * 2;
    var buf = new ArrayBuffer(44 + dataLen);
    var v = new DataView(buf);
    function wStr(off, s) { for (var i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); }
    wStr(0, 'RIFF');
    v.setUint32(4, 36 + dataLen, true);
    wStr(8, 'WAVE');
    wStr(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, sr, true);
    v.setUint32(28, sr * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    wStr(36, 'data');
    v.setUint32(40, dataLen, true);
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  }

  function ensureKeepAliveAudio() {
    if (keepAliveAudio) return keepAliveAudio;
    try {
      if (!keepAliveUrl) keepAliveUrl = buildSilentWavUrl();
      var a = document.createElement('audio');
      a.src = keepAliveUrl;
      a.loop = true;
      a.preload = 'auto';
      a.muted = false;
      a.volume = 1;
      a.setAttribute('playsinline', '');
      a.setAttribute('webkit-playsinline', '');
      keepAliveAudio = a;
    } catch (e) {}
    return keepAliveAudio;
  }

  function startKeepAliveAudio() {
    if (typeof isClientMuted === 'function' && isClientMuted()) return;
    setPlaybackAudioSession();
    var a = ensureKeepAliveAudio();
    if (!a) return;
    try {
      if (a.paused) {
        var p = a.play();
        if (p && p.catch) p.catch(function () {});
      }
    } catch (e) {}
  }

  function stopKeepAliveAudio() {
    if (!keepAliveAudio) return;
    try {
      if (!keepAliveAudio.paused) keepAliveAudio.pause();
    } catch (e) {}
  }

  function warmWebAudio() {
    if (webAudioWarmed || (typeof isClientMuted === 'function' && isClientMuted())) return;
    try {
      var b = ctx.createBuffer(1, 1, 22050);
      var s = ctx.createBufferSource();
      s.buffer = b;
      s.connect(ctx.destination);
      s.start(0);
      webAudioWarmed = true;
    } catch (e) {}
  }

  function unlock() {
    if (typeof isClientMuted === 'function' && isClientMuted()) {
      return Promise.resolve();
    }
    setPlaybackAudioSession();
    if (ctx.state !== 'running' && ctx.resume) {
      try {
        var p = ctx.resume();
        if (p && typeof p.then === 'function') {
          p.then(function () {
            if (ctx.state === 'running') {
              if (player && player.realignAfterAudioResume) player.realignAfterAudioResume();
              if (typeof showHostClientBanner === 'function') showHostClientBanner();
            }
          }).catch(function () {});
        }
        warmWebAudio();
        return p;
      } catch (e) {}
    }
    warmWebAudio();
    if (ctx.state === 'running' && player && player.realignAfterAudioResume) {
      player.realignAfterAudioResume();
      if (typeof showHostClientBanner === 'function') showHostClientBanner();
    }
    return Promise.resolve();
  }
  function ensureAudioRunning(maxWaitMs) {
    setPlaybackAudioSession();
    if (ctx.state === 'running') return Promise.resolve(true);
    var p = unlock();
    var waitMs = (typeof maxWaitMs === 'number' && maxWaitMs > 0) ? maxWaitMs : 220;
    return Promise.race([
      Promise.resolve(p).then(function () { return ctx.state === 'running'; }),
      new Promise(function (resolve) {
        setTimeout(function () { resolve(ctx.state === 'running'); }, waitMs);
      })
    ]);
  }
  document.addEventListener('pointerdown', unlock, { capture: true, passive: true });
  document.addEventListener('touchend', unlock, { capture: true, passive: true });
  document.addEventListener('click', unlock, { capture: true, passive: true });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      if (transport && transport.playing && player) player.pause();
      stopKeepAliveAudio();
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
    if (ctx.state === 'running') {
      if (player && player.realignAfterAudioResume) player.realignAfterAudioResume();
      if (typeof showHostClientBanner === 'function') showHostClientBanner();
    }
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

  var lyricFontPxCustom = null;
  function applySize() {
    var basePx = lyricFontPxCustom != null ? lyricFontPxCustom : Math.round(24 * SIZES[sizeIndex]);
    var sc = basePx / 24;
    var curPx = Math.max(14, Math.round(basePx));
    var nextPx = Math.max(12, Math.round(basePx * 0.78));
    var rootStyle = document.documentElement.style;
    rootStyle.setProperty('--lyric-scale', String(sc));
    rootStyle.setProperty('--sub-cur-size', curPx + 'px');
    rootStyle.setProperty('--sub-next-size', nextPx + 'px');
    var curEl = $('.sub-cur');
    var nextEl = $('.sub-next');
    if (curEl) curEl.style.fontSize = curPx + 'px';
    if (nextEl) nextEl.style.fontSize = nextPx + 'px';
    if (view) { view._fitCacheKey = null; view.key = null; render(lastRenderT); }
    var btn = $('#sizeBtn');
    if (btn) {
      btn.textContent = lyricFontPxCustom != null ? (curPx + 'px') : SIZE_LABELS[sizeIndex];
      btn.setAttribute('aria-label', '歌詞大小：' +
        (lyricFontPxCustom != null ? (curPx + 'px') : SIZE_NAMES[sizeIndex]));
    }
    try { localStorage.setItem('hymn7.lyricSize', String(sizeIndex)); } catch (e) {}
  }

  function cycleSize() {
    lyricFontPxCustom = null;
    sizeIndex = (sizeIndex + 1) % SIZES.length;
    applySize();
  }

  /* Follow main app settings (fontSize & useBpmFont) directly */
  var jpShow = true;
  var bpmOn = false;
  function syncFromAppSettings(preferStorage) {
    var urlParams = new URLSearchParams(location.search);
    var urlFontSize = parseFloat(urlParams.get('fontSize') || '');
    var urlBpm = urlParams.get('bpm');
    var hasUrlFont = !preferStorage && !isNaN(urlFontSize) && urlFontSize > 0;
    var hasUrlBpm = !preferStorage && (urlBpm === '1' || urlBpm === '0');

    try {
      var raw = localStorage.getItem('app_settings');
      if (raw) {
        var parsed = JSON.parse(raw);
        if (!hasUrlFont && typeof parsed.fontSize === 'number' && parsed.fontSize > 0) {
          lyricFontPxCustom = parsed.fontSize;
        }
        if (!hasUrlBpm && typeof parsed.useBpmFont === 'boolean') {
          bpmOn = parsed.useBpmFont;
        }
        if (preferStorage) {
          if (typeof parsed.syncRole === 'string') {
            syncRole = parsed.syncRole || 'off';
          }
          if (typeof applyClientMute === 'function') {
            applyClientMute(parsed.syncClientAudio === false);
            if (typeof showHostClientBanner === 'function') showHostClientBanner();
          }
        }
      }
    } catch (e) {}

    if (hasUrlFont) {
      lyricFontPxCustom = urlFontSize;
    }
    if (hasUrlBpm) {
      bpmOn = urlBpm === '1';
    }

    applySize();
    document.body.classList.toggle('bpm-font', bpmOn);
    if (typeof jpState !== 'undefined' && jpState) jpState.trackKey = '';
  }

  syncFromAppSettings(false);
  window.addEventListener('storage', function (e) {
    if (e.key === 'app_settings') {
      syncFromAppSettings(true);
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
    var device = minDim < 560 ? 'phone' : ((minDim <= 1040 && maxDim <= 1380) ? 'tablet' : 'desktop');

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
    if (typeof isClientMuted === 'function' && isClientMuted()) {
      stopKeepAliveAudio();
      if (typeof showHostClientBanner === 'function') showHostClientBanner();
      return;
    }
    if (on) {
      startKeepAliveAudio();
      $('#statusText').textContent = '\u92fc\u7434\u5373\u6642\u6f14\u594f\u4e2d\u30fb' + audioStateText();
    } else {
      stopKeepAliveAudio();
      if (player && player.ended) {
        $('#statusText').textContent = '\u6f14\u594f\u7d50\u675f';
      } else {
        $('#statusText').textContent = '\u7531\u6b4c\u8b5c\u5373\u6642\u6f14\u594f\u30fb\u6c92\u6709\u9810\u9304\u97f3\u6a94';
      }
    }
  }

  /* ---- jianpu strip above the roll: fullwidth digits scroll left with the music ---- */
  var jpState = { song: null, trackKey: '', notesMeta: [], barsMeta: null, dns: null, pxPerBeat: 44, cur: -2, dashes: [], dashCur: -2 };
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
  function jpBuildSegment(notes, chords, u, sc, baseBeat, secEndBeat, isLastVocal, pxPerBeat, noteOffset, segId, opts) {
    opts = opts || {};
    var exactBpb = opts.exactBpb || 0;
    var nbars = opts.nbars || 0;
    var rawNotes = exactBpb
      ? (notes || [])
      : ((H && H.normalizeNotes) ? H.normalizeNotes(notes, chords, sc.time) : (notes || []));
    var sortedAll = rawNotes.slice().sort(function (a, b) {
      var ab = a.bar == null ? (exactBpb ? 0 : 1) : a.bar;
      var bb = b.bar == null ? (exactBpb ? 0 : 1) : b.bar;
      return (ab - bb) || ((a.beat || 1) - (b.beat || 1));
    });
    if (!sortedAll.length) return { html: '', notesMeta: [], barsMeta: {}, nextOffset: noteOffset };

    var sorted = sortedAll;
    var barDur = {};
    var barOrigin = {};
    var barMaxEnd = {};
    var barFirstSi = {};
    var barLastSi = {};
    var barCum = {};
    var runB = 0;
    var firstBar = sortedAll[0].bar == null ? (exactBpb ? 0 : 1) : sortedAll[0].bar;

    if (exactBpb) {
      sorted.forEach(function (n) {
        var b = (n.bar == null ? 0 : n.bar);
        barDur[b] = exactBpb;
      });
    } else {
      /* match karaoke_2e2dcc4e.js buildBarMap: actual summed beats and origin beat per bar */
      sortedAll.forEach(function (n) {
        var b = (n.bar == null ? 1 : n.bar);
        var nb = n.beat || 1;
        var nd = n.beats != null ? n.beats : 0;
        if (barOrigin[b] == null || nb < barOrigin[b]) barOrigin[b] = nb;
        if (barMaxEnd[b] == null || (nb + nd - 1) > barMaxEnd[b]) barMaxEnd[b] = nb + nd - 1;
        if (n._si != null) {
          if (barFirstSi[b] == null) barFirstSi[b] = n._si;
          barLastSi[b] = n._si;
        }
        barDur[b] = (barDur[b] || 0) + nd;
      });
      if (nbars > 0) {
        sorted = sortedAll.filter(function (n) {
          var b = (n.bar == null ? 1 : n.bar);
          return b >= firstBar && b < firstBar + nbars;
        });
        if (!sorted.length) return { html: '', notesMeta: [], barsMeta: {}, nextOffset: noteOffset };
      }
    }

    var sortedBars = Object.keys(barDur).map(Number).sort(function (a, b) { return a - b; });
    if (!exactBpb) {
      sortedBars.forEach(function (bb) {
        barCum[bb] = runB;
        runB += barDur[bb];
      });
    }
    function noteAbsBeat(n) {
      if (exactBpb) {
        var b0 = (n.bar == null ? 0 : n.bar);
        return b0 * exactBpb + ((n.beat || 1) - 1);
      }
      var b = (n.bar == null ? 1 : n.bar);
      var orig = barOrigin[b] != null ? barOrigin[b] : 1;
      return baseBeat + (barCum[b] || 0) + ((n.beat || 1) - orig) - (barCum[firstBar] || 0);
    }
    /* triplet middle-note marking (font glyph 'o' draws the -3- bracket) */
    var tripMid = {};
    var runStart = -1, runLen = 0;
    function flushRun() {
      if (runLen >= 3) tripMid[runStart + Math.floor(runLen / 2)] = true;
      runStart = -1; runLen = 0;
    }
    sorted.forEach(function (n, i) {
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
        else if (Math.abs(frac - 0.75) < 0.03) { if (whole === 1) aug = true; halfDash = true; }
        else if (Math.abs(frac - 0.25) < 0.03) { halfDash = true; }
      }
      return { ul: ul, aug: aug, dashes: dashes, halfDash: halfDash };
    }
    function isCont(n, prev) {
      if (n.rest) return false;
      if (n.slur === 1) return true;
      return !!(prev && !prev.rest && n.syllable == null && n.lyric != null && n.lyric === prev.lyric);
    }
    var noteCells = sorted.map(function (n) {
      var nb = (n.bar == null ? 1 : n.bar);
      if (n.rest) {
        var r = (n.beats || u) / u;
        var cells = [{ kind: 'dig', bar: nb }];
        if (r >= 1.35) {
          var whole = Math.max(1, Math.floor(r + 1e-4)), frac = r - whole;
          for (var wc = 1; wc < whole; wc++) {
            cells.push({ kind: 'restCell', bar: nb, offsetBeat: wc * u, durBeat: u, txt: 'k' });
          }
          if (frac >= 0.15) {
            var tailTxt = 'xk';
            if (Math.abs(frac - 0.25) < 0.08) tailTxt = 'bk';
            else if (Math.abs(frac - 0.75) < 0.08) tailTxt = 'xkL';
            cells.push({ kind: 'restCell', bar: nb, offsetBeat: whole * u, durBeat: frac * u, txt: tailTxt });
          }
          return { dm: { ul: '', aug: false, dashes: 0, halfDash: false }, cells: cells };
        }
        return { dm: decomp(n), cells: cells };
      }
      var dm = decomp(n);
      var cells = [{ kind: 'dig', bar: nb }];
      for (var dc = 0; dc < dm.dashes; dc++) {
        cells.push({ kind: 'dash', bar: nb, offsetBeat: (dc + 1) * u, durBeat: u, txt: ';' });
      }
      if (dm.halfDash) {
        cells.push({ kind: 'dash', bar: nb, offsetBeat: (dm.dashes + 1) * u, durBeat: u, txt: ':' });
      }
      return { dm: dm, cells: cells };
    });
    var slurNotes = {};
    (function markSlurs() {
      var i = 0;
      while (i < sorted.length) {
        if (sorted[i].rest || isCont(sorted[i], sorted[i - 1])) { i++; continue; }
        var j = i;
        while (j + 1 < sorted.length && isCont(sorted[j + 1], sorted[j])) j++;
        if (j > i) { for (var k3 = i; k3 <= j; k3++) slurNotes[k3] = true; }
        i = j + 1;
      }
    })();
    var h = '', notesMeta = [], barsMeta = {};
    var LETTERS = 'asdfghj';
    var displayBars = exactBpb
      ? sortedBars
      : Object.keys(sorted.reduce(function (acc, n) { acc[n.bar == null ? 1 : n.bar] = true; return acc; }, {})).map(Number).sort(function (a, b) { return a - b; });
    var nomBpb = exactBpb || (song && song.bpb) || (parseInt(String(sc.time || '4/4').split('/')[0], 10) || 4);
    var segFullBar = nomBpb;
    if (!exactBpb && sortedBars.length > 2) {
      var durHist = {}, bestDurCnt = -1, bestDurVal = segFullBar;
      for (var hbi = 1; hbi < sortedBars.length - 1; hbi++) {
        var dq = Math.round((barDur[sortedBars[hbi]] || 0) * 4) / 4;
        if (dq > 0) durHist[dq] = (durHist[dq] || 0) + 1;
      }
      Object.keys(durHist).forEach(function (dk) {
        var dv = parseFloat(dk), dc = durHist[dk];
        if (dc > bestDurCnt || (dc === bestDurCnt && dv > bestDurVal)) { bestDurCnt = dc; bestDurVal = dv; }
      });
      if (bestDurCnt > 0) segFullBar = bestDurVal;
    }
    /* 合併因換行而被資料拆成兩個相鄰 bar 編號的同一小節，避免中間多畫小節線並誤將後半段單獨縮排 */
    var splitWithPrev = {};
    if (!exactBpb && displayBars.length >= 2) {
      var firstDispDur = barDur[displayBars[0]] || 0;
      var lastDispDur = barDur[displayBars[displayBars.length - 1]] || 0;
      var prevWasMerged = false;
      for (var sbi = 1; sbi < displayBars.length; sbi++) {
        if (prevWasMerged) { prevWasMerged = false; continue; }
        var pb = displayBars[sbi - 1];
        var cb = displayBars[sbi];
        if (cb !== pb + 1) continue;
        var pd = barDur[pb] || 0;
        var cd = barDur[cb] || 0;
        var po = barOrigin[pb] != null ? barOrigin[pb] : 1;
        var co = barOrigin[cb] != null ? barOrigin[cb] : 1;
        if (po > 1.05 || pd >= segFullBar - 0.05 || cd >= segFullBar - 0.05) continue;
        if (Math.abs((pd + cd) - segFullBar) >= 0.08) continue;

        /* 情況 1：後半保留原本小節內的接續拍號（如 3/4 拍 bar 5 為第 1-2 拍、bar 6 為第 3 拍） */
        var pEnd = barMaxEnd[pb] || 0;
        var cEnd = barMaxEnd[cb] || 0;
        var isExactBeatCont = co > 1.05 &&
          Math.abs((co - 1) - pEnd) < 0.08 &&
          Math.abs(cEnd - segFullBar) < 0.08;

        /* 情況 2：跨譜行後後半拍號重設為 1，且為段內孤立配對（符合跨行 _si 遞增或首尾弱起配對拍數） */
        var isInterior = sbi > 1 && sbi < displayBars.length - 1;
        var diffStaff = barLastSi[pb] != null && barFirstSi[cb] != null && barFirstSi[cb] > barLastSi[pb];
        var pickupMatch = firstDispDur < segFullBar - 0.05 &&
          Math.abs(firstDispDur - cd) < 0.08 &&
          Math.abs(lastDispDur - pd) < 0.08;
        var prevOk = (sbi - 2 === 0) || (barDur[displayBars[sbi - 2]] || 0) >= segFullBar - 0.05;
        var nextOk = (sbi + 1 < displayBars.length) && (barDur[displayBars[sbi + 1]] || 0) >= segFullBar - 0.05;
        var isBeat1Split = isInterior && co <= 1.05 && (diffStaff || pickupMatch) &&
          prevOk && nextOk && Math.abs(segFullBar - nomBpb) < 0.05;

        if (isExactBeatCont || isBeat1Split) {
          splitWithPrev[cb] = pb;
          prevWasMerged = true;
        }
      }
    }
    displayBars.forEach(function (b, bi) {
      var barStartB = exactBpb ? (b * exactBpb) : (baseBeat + (barCum[b] || 0) - (barCum[firstBar] || 0));
      var barEndB = exactBpb ? ((b + 1) * exactBpb) : (barStartB + (barDur[b] || 0));
      var mergedParent = splitWithPrev[b];
      if (mergedParent != null && barsMeta[segId + '_' + mergedParent]) {
        barsMeta[segId + '_' + mergedParent].endPx = barEndB * pxPerBeat;
        return;
      }
      var barKey = segId + '_' + b;
      barsMeta[barKey] = {
        startPx: barStartB * pxPerBeat,
        endPx: barEndB * pxPerBeat,
        hasLeftBarline: bi > 0 || segId > 0
      };
    });
    for (var bi = 1; bi < displayBars.length; bi++) {
      var db = displayBars[bi];
      if (splitWithPrev[db] != null) continue;
      var blBeat = exactBpb ? (db * exactBpb) : (baseBeat + (barCum[db] || 0) - (barCum[firstBar] || 0));
      h += '<span class="dn barline" style="left:' + (blBeat * pxPerBeat).toFixed(1) + 'px">\u2019</span>';
    }
    var segStarts = sorted.map(function (n) { return noteAbsBeat(n); });
    var chronoStarts = segStarts.slice().sort(function (a, b) { return a - b; });
    sorted.forEach(function (n, i) {
      var nb = (n.bar == null ? (exactBpb ? 0 : 1) : n.bar);
      var effBar = splitWithPrev[nb] != null ? splitWithPrev[nb] : nb;
      var barKey = segId + '_' + effBar;
      var absStartB = segStarts[i];
      var leftPx = absStartB * pxPerBeat;
      var nextStartB = secEndBeat;
      for (var ci2 = 0; ci2 < chronoStarts.length; ci2++) {
        if (chronoStarts[ci2] > absStartB + 1e-6) { nextStartB = chronoStarts[ci2]; break; }
      }
      var durB = n.beats != null ? n.beats : u;
      var absEndB = Math.min(absStartB + durB, nextStartB != null ? nextStartB : (absStartB + durB));
      if (secEndBeat != null && absEndB > secEndBeat) absEndB = secEndBeat;
      var globalIdx = noteOffset + i;
      notesMeta.push({ idx: globalIdx, startBeat: absStartB, endBeat: absEndB, isRest: !!n.rest });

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
      var sharpPre = n.rest ? '' : (d.sharp === 1 ? 'q' : '');
      var flatHtml = (!n.rest && d.sharp === -1) ? '<span class="acc">\u266d</span>' : '';
      var letter = n.rest ? 'k' : LETTERS.charAt(d.deg - 1);
      var cls = 'dn' + (n.rest ? ' rst' : '') + (slurNotes[i] ? ' sl' : '');
      var leftStr = leftPx.toFixed(1);
      h += '<span class="' + cls + '" data-i="' + globalIdx + '" data-jpbar="' + barKey + '" data-left="' + leftStr + '" style="left:' + leftStr + 'px">' +
        flatHtml + pre + sharpPre + octCh + ulCh + letter + (dm.aug ? 'L' : '') + '</span>';
      noteCells[i].cells.forEach(function (cell) {
        if (cell.kind !== 'dash' && cell.kind !== 'restCell') return;
        var cellStartBeat = absStartB + cell.offsetBeat;
        var cellEndBeat = Math.min(cellStartBeat + cell.durBeat, absEndB);
        var extraCls = cell.kind === 'restCell' ? 'dn dash rst' : ('dn dash' + (slurNotes[i] ? ' sl' : ''));
        var cellLeftStr = (cellStartBeat * pxPerBeat).toFixed(1);
        h += '<span class="' + extraCls + '" data-dash="' + globalIdx + '" data-jpbar="' + barKey + '" data-left="' + cellLeftStr + '" data-start="' + cellStartBeat.toFixed(4) + '" data-end="' + cellEndBeat.toFixed(4) + '" style="left:' + cellLeftStr + 'px">' + cell.txt + '</span>';
      });
    });
    var segLastBar = displayBars[displayBars.length - 1];
    var endBarBeat = exactBpb
      ? (secEndBeat != null ? secEndBeat : ((segLastBar + 1) * exactBpb))
      : (baseBeat + (barCum[segLastBar] || 0) + (barDur[segLastBar] || 0) - (barCum[firstBar] || 0));
    var lastBarDur = exactBpb
      ? (endBarBeat - (segLastBar * exactBpb))
      : ((barDur[segLastBar] || 0) + (splitWithPrev[segLastBar] != null ? (barDur[splitWithPrev[segLastBar]] || 0) : 0));
    var isLastBarComplete = lastBarDur >= segFullBar - 0.05;
    if (isLastVocal) {
      h += '<span class="dn barline" style="left:' + (endBarBeat * pxPerBeat).toFixed(1) + 'px">//</span>';
    } else if (isLastBarComplete) {
      h += '<span class="dn barline" style="left:' + (endBarBeat * pxPerBeat).toFixed(1) + 'px">\u2019</span>';
    }
    return { html: h, notesMeta: notesMeta, barsMeta: barsMeta, nextOffset: noteOffset + sorted.length };
  }
  function jpFitBars(track, barsMeta) {
    if (!track || !barsMeta) return;
    var els = track.querySelectorAll('.dn[data-jpbar]');
    if (!els || !els.length) return;

    for (var r = 0; r < els.length; r++) {
      var rel = els[r];
      rel.style.fontSize = '';
      rel.style.top = '';
      var origL = rel.getAttribute('data-left');
      if (origL != null) rel.style.left = origL + 'px';
    }

    try {
      if (document.fonts && document.fonts.forEach) {
        var jpPending = false;
        document.fonts.forEach(function (f) {
          if (f && f.family && f.family.replace(/['"]/g, '') === 'JianPu') {
            if (f.status === 'loading' || f.status === 'unloaded') jpPending = true;
          }
        });
        if (jpPending) return;
      }
    } catch (e) {}

    var trackFontPx = parseFloat(getComputedStyle(track).fontSize) || 24;
    var groups = {};
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var key = el.getAttribute('data-jpbar');
      if (!groups[key]) groups[key] = [];
      groups[key].push({
        el: el,
        origLeft: parseFloat(el.getAttribute('data-left')) || 0,
        w: el.getBoundingClientRect().width || el.offsetWidth || 0
      });
    }

    var sidePadding = Math.max(2.5, trackFontPx * 0.11);
    var rightPad = 2.5;
    var overlapTol = Math.max(3.5, trackFontPx * 0.14);

    Object.keys(groups).forEach(function (barKey) {
      var meta = barsMeta[barKey];
      var items = groups[barKey];
      if (!meta || !items || !items.length) return;
      items.sort(function (a, b) { return a.origLeft - b.origLeft; });

      var minLeft = meta.hasLeftBarline ? (meta.startPx + 2.5) : meta.startPx;
      var maxRight = meta.endPx - rightPad;
      var availBarW = maxRight - minLeft;
      if (availBarW <= 8) return;

      var visW = [];
      var sumVisW = 0;
      for (var v = 0; v < items.length; v++) {
        var vw = Math.max(5, items[v].w - sidePadding);
        visW[v] = vw;
        sumVisW += vw;
      }

      var minPackGap = 0.8;
      var totalNeededAtFull = sumVisW + minPackGap * Math.max(0, items.length - 1);
      var barOverflows = totalNeededAtFull > availBarW;

      var overlapCount = 0;
      var maxOverlap = 0;
      var tightestScale = 1;
      for (var j = 0; j < items.length - 1; j++) {
        var dx = items[j + 1].origLeft - items[j].origLeft;
        if (dx <= 0.5) continue;
        var ov = visW[j] - dx;
        if (ov > overlapTol) {
          overlapCount++;
          if (ov > maxOverlap) maxOverlap = ov;
          tightestScale = Math.min(tightestScale, (dx - 0.5) / visW[j]);
        }
      }

      var lastIdx = items.length - 1;
      var lastOverflow = (items[lastIdx].origLeft + visW[lastIdx]) - maxRight;

      /* Normal bars stay 100% untouched unless they genuinely overflow the bar or overlap noticeably */
      if (!barOverflows && overlapCount === 0 && lastOverflow <= 2.0) {
        return;
      }

      /* If the bar isn't full and only the last note slightly crosses the right barline,
         nudge positions inside the bar without shrinking the font */
      if (!barOverflows && overlapCount === 0 && lastOverflow > 2.0) {
        var posOnly = [];
        for (var q = 0; q < items.length; q++) {
          posOnly[q] = Math.max(minLeft, items[q].origLeft);
        }
        posOnly[lastIdx] = Math.max(minLeft, maxRight - visW[lastIdx]);
        for (var qb = lastIdx - 1; qb >= 0; qb--) {
          posOnly[qb] = Math.max(minLeft, Math.min(posOnly[qb], posOnly[qb + 1] - visW[qb] - minPackGap));
        }
        for (var qp = 0; qp < items.length; qp++) {
          if (Math.abs(posOnly[qp] - items[qp].origLeft) > 0.2) {
            items[qp].el.style.left = posOnly[qp].toFixed(1) + 'px';
          }
        }
        return;
      }

      var scale = 1;
      if (barOverflows && sumVisW > 0) {
        scale = Math.min(scale, (availBarW - minPackGap * Math.max(0, items.length - 1)) / sumVisW);
      }
      if (overlapCount > 0) {
        var adjScale = Math.max(0.65, tightestScale);
        scale = Math.min(scale, adjScale);
      }

      var appliedScale = Math.max(0.48, Math.min(1, scale));
      if (appliedScale >= 0.98) return;

      var pos = [];
      var sw = [];
      for (var k = 0; k < items.length; k++) {
        var itemEl = items[k].el;
        itemEl.style.fontSize = (appliedScale * 100).toFixed(1) + '%';
        itemEl.style.top = ((1 - appliedScale) * 0.4 * trackFontPx).toFixed(1) + 'px';
        sw[k] = visW[k] * appliedScale;
        pos[k] = Math.max(minLeft, items[k].origLeft);
      }

      var packGap = appliedScale < 0.65 ? 0.6 : 1.0;
      for (var f = 1; f < items.length; f++) {
        if (pos[f] < pos[f - 1] + sw[f - 1] + packGap) {
          pos[f] = pos[f - 1] + sw[f - 1] + packGap;
        }
      }
      if (pos[lastIdx] + sw[lastIdx] > maxRight) {
        pos[lastIdx] = Math.max(minLeft, maxRight - sw[lastIdx]);
        for (var b = lastIdx - 1; b >= 0; b--) {
          pos[b] = Math.max(minLeft, Math.min(pos[b], pos[b + 1] - sw[b] - packGap));
        }
      }
      for (var p = 0; p < items.length; p++) {
        if (Math.abs(pos[p] - items[p].origLeft) > 0.2) {
          items[p].el.style.left = pos[p].toFixed(1) + 'px';
        }
      }
    });
  }
  function jpBuildFullTrack(u, sc, W) {
    var spb = (song && song.spb) || 0.75;
    var bpb = (song && song.bpb) || (parseInt(String(sc.time || '4/4').split('/')[0], 10) || 4);
    var pxPerBeat = spb * W / 5.0;
    var sections = (song && song.sections) || [];
    var html = '', notesMeta = [], barsMeta = {}, noteOffset = 0, segId = 0;

    if (sc.sections && sc.form) {
      /* Section-based format: jianpu only on main vocal sections (verse / chorus) */
      var bySec = {};
      (sc.melody || []).forEach(function (n) {
        var si = n.sec;
        if (si == null) return;
        if (!bySec[si]) bySec[si] = [];
        bySec[si].push(n);
      });
      var lastVocalSi = -1;
      sections.forEach(function (s, si) {
        if ((s.type === 'verse' || s.type === 'chorus') && bySec[si] && bySec[si].length) lastVocalSi = si;
      });
      sections.forEach(function (s, si) {
        if (s.type !== 'verse' && s.type !== 'chorus') return;
        var list = bySec[si];
        if (!list || !list.length) return;
        var sStart = (s.start - 1) * bpb;
        var sEnd = (s.end - 1) * bpb;
        var seg = jpBuildSegment(list, sc.chords || [], u, sc, sStart, sEnd, si === lastVocalSi, pxPerBeat, noteOffset, segId++, { exactBpb: bpb });
        html += seg.html;
        notesMeta = notesMeta.concat(seg.notesMeta);
        Object.assign(barsMeta, seg.barsMeta);
        noteOffset = seg.nextOffset;
      });
    } else {
      var st = sc.structure || {};
      var verseBars = st.verse_bars || 8;
      var hasChorus = !!(sc.melody_chorus && sc.melody_chorus.length);
      var chorusBars = hasChorus ? (st.chorus_bars || verseBars) : 0;
      var lastVocalIdx = -1;
      sections.forEach(function (s, idx) {
        if (s.type === 'verse' || s.type === 'chorus') lastVocalIdx = idx;
      });
      sections.forEach(function (s, idx) {
        var list = null, chordList = null, secBars = 0;
        if (s.type === 'verse') {
          list = sc.melody || [];
          chordList = sc.chords || [];
          secBars = verseBars;
        } else if (s.type === 'chorus') {
          list = sc.melody_chorus || [];
          chordList = sc.chords_chorus || [];
          secBars = chorusBars;
        }
        if (!list || !list.length) return;
        var seg = jpBuildSegment(list, chordList, u, sc, s.start, s.end, idx === lastVocalIdx, pxPerBeat, noteOffset, segId++, { nbars: secBars });
        html += seg.html;
        notesMeta = notesMeta.concat(seg.notesMeta);
        Object.assign(barsMeta, seg.barsMeta);
        noteOffset = seg.nextOffset;
      });
    }
    notesMeta.sort(function (a, b) {
      if (Math.abs(a.startBeat - b.startBeat) > 1e-6) return a.startBeat - b.startBeat;
      if (a.isRest !== b.isRest) return a.isRest ? -1 : 1;
      return a.idx - b.idx;
    });
    return { html: html, notesMeta: notesMeta, barsMeta: barsMeta, pxPerBeat: pxPerBeat, W: W };
  }
  function updateJianpu(beat, sec) {
    var strip = document.getElementById('jianpuStrip');
    var track = document.getElementById('jianpuTrack');
    if (!strip || !track || !song || !song.score || !sec) return;
    if (jpState.song !== song) {
      jpState.song = song;
      jpState.trackKey = '';
      jpState.notesMeta = [];
      jpState.dns = null;
      jpState.cur = -2;
      jpState.dashCur = -2;
    }
    if (!jpShow) {
      strip.classList.add('is-idle');
      if (track.innerHTML) track.innerHTML = '';
      jpState.trackKey = '';
      return;
    }
    var sc = song.score;
    var hasAnyNotes = (sc.melody && sc.melody.length) || (sc.melody_chorus && sc.melody_chorus.length);
    if (!hasAnyNotes) {
      strip.classList.add('is-idle');
      if (track.innerHTML) track.innerHTML = '';
      jpState.trackKey = '';
      return;
    }
    strip.classList.remove('is-idle');
    var denom = parseInt(String(sc.time || '4/4').split('/')[1], 10) || 4;
    var u = 4 / denom;
    var W = strip.clientWidth;
    var trackKey = (song.duration || 0).toFixed(2) + '|' + ((sc.melody && sc.melody.length) || 0) + '|' + ((sc.melody_chorus && sc.melody_chorus.length) || 0);
    if (jpState.trackKey !== trackKey || jpState.W !== W) {
      jpState.trackKey = trackKey;
      jpState.W = W;
      var built = jpBuildFullTrack(u, sc, W);
      jpState.notesMeta = built.notesMeta;
      jpState.barsMeta = built.barsMeta;
      jpState.pxPerBeat = built.pxPerBeat;
      track.innerHTML = built.html;
      jpFitBars(track, built.barsMeta);
      jpState.dns = track.querySelectorAll('.dn[data-i]');
      jpState.dashes = Array.prototype.map.call(track.querySelectorAll('.dn.dash'), function (el) {
        return {
          el: el,
          start: parseFloat(el.getAttribute('data-start')),
          end: parseFloat(el.getAttribute('data-end'))
        };
      });
      jpState.cur = -2;
      jpState.dashCur = -2;
    }
    var spb = song.spb || 0.75;
    var tx = (1.6 - beat * spb) / 5.0 * W;
    track.style.transform = 'translateX(' + tx.toFixed(1) + 'px)';

    var leadSec = (transport && transport.playing) ? Math.min(0.30, spb * 0.45) : 0;
    var hlBeat = beat + leadSec / spb;
    var meta = jpState.notesMeta, ci = -1;
    for (var j = 0; j < meta.length; j++) {
      if (hlBeat >= meta[j].startBeat - 1e-6 && hlBeat < meta[j].endBeat - 1e-6) {
        ci = meta[j].idx;
      } else if (meta[j].startBeat > hlBeat + 1e-6) {
        break;
      }
    }
    if (ci !== jpState.cur) {
      if (jpState.dns && jpState.cur >= 0 && jpState.dns[jpState.cur]) {
        jpState.dns[jpState.cur].classList.remove('cur');
      }
      jpState.cur = ci;
      if (jpState.dns && ci >= 0 && jpState.dns[ci]) {
        jpState.dns[ci].classList.add('cur');
      }
    }
    var dci = -1;
    for (var d = 0; d < jpState.dashes.length; d++) {
      var dd = jpState.dashes[d];
      if (hlBeat >= dd.start - 1e-6 && hlBeat < dd.end - 1e-6) { dci = d; break; }
    }
    if (dci !== jpState.dashCur) {
      if (jpState.dashCur >= 0 && jpState.dashes[jpState.dashCur]) jpState.dashes[jpState.dashCur].el.classList.remove('cur');
      jpState.dashCur = dci;
      if (dci >= 0) jpState.dashes[dci].el.classList.add('cur');
    }
  }

  try {
    if (document.fonts) {
      var refitJianpuOnFont = function () {
        var tr = document.getElementById('jianpuTrack');
        if (tr && jpState.barsMeta) jpFitBars(tr, jpState.barsMeta);
      };
      if (document.fonts.ready) document.fonts.ready.then(refitJianpuOnFont);
      if (document.fonts.addEventListener) {
        document.fonts.addEventListener('loadingdone', refitJianpuOnFont);
      }
    }
  } catch (e) {}

  function render(t) {
    lastRenderT = t;
    if (!song) return;
    var beat = t / song.spb;
    var isPlaying = !!(transport && transport.playing);
    view.update(beat, isPlaying ? Math.min(0.30, song.spb * 0.45) : 0);
    roll.draw(t);

    $('#progressFill').style.width = Math.min(100, t / song.duration * 100).toFixed(2) + '%';
    $('#subClock').textContent = fmt(t) + ' / ' + fmt(song.duration);

        var sec = song.sectionAt(beat);
    /* 橫條（字幕列）依段落換色 */
    var barEl = document.getElementById('subtitle');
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
        startKeepAliveAudio();
        unlock();
        var targetT = beat * song.spb + 0.12;
        if (waitingPlayBarrier) {
          clearPlayBarrier();
          player.seek(targetT);
          startPlayback(targetT, true);
          return;
        }
        if (!transport.playing) {
          player.seek(targetT);
          startPlayback(targetT, false);
        } else {
          var leadSec = (syncRole === 'host' && clientSyncStatus.total > 0) ? (clientSyncStatus.total >= 15 ? 0.30 : 0.22) : 0.08;
          var playAtEpoch = Date.now() + Math.round(leadSec * 1000);
          player.seek(targetT, leadSec);
          emitHostSync('seek', true, targetT, playAtEpoch);
          startHostSyncTicker();
        }
      });
      chips.push({ el: b, beat: beat });
    }
  }

  /* -------------------------------------------------------- score -- */

  /* ?book=B&hymn=N: 以 B 本 N 首讀取歌譜（hymn_B_CCC.json，B=book, CCC=code）；
     舊格式 ?hymn=N（大本）仍相容。預設 大本 1 */
  var pendingRemoteSync = null;
  var isApplyingRemoteSync = false;
  var clientSyncStatus = { total: 0, readyCount: 0, loadingDevices: [] };
  var waitingPlayBarrier = null;
  var playbackCmdSeq = 0;
  var hostSyncTicker = null;
  var pad = parseInt(hymnNo, 10) >= 1000 ? hymnNo : ('000' + hymnNo).slice(-3);

  function clearPlayBarrier() {
    if (waitingPlayBarrier) {
      if (waitingPlayBarrier.timer) clearTimeout(waitingPlayBarrier.timer);
      waitingPlayBarrier = null;
    }
  }

  function stopHostSyncTicker() {
    if (hostSyncTicker) {
      clearInterval(hostSyncTicker);
      hostSyncTicker = null;
    }
  }

  function startHostSyncTicker() {
    stopHostSyncTicker();
    if (syncRole !== 'host') return;
    hostSyncTicker = setInterval(function () {
      if (syncRole !== 'host' || !transport || !transport.playing) {
        stopHostSyncTicker();
        return;
      }
      emitHostSync('sync', true, transport.time(), Date.now());
    }, 2500);
  }

  function showHostClientBanner() {
    if (!ready || scoreError) return;
    if (syncRole !== 'host') {
      if (waitingPlayBarrier) clearPlayBarrier();
      if (isClientMuted()) {
        document.body.classList.add('show-foot');
        $('#statusText').textContent = '\u540c\u6b65\u975c\u97f3\u4e2d\uff08\u50c5\u986f\u793a\u7c21\u8b5c\u6b4c\u8a5e\uff09';
        $('#loadState').textContent = '\u5df2\u975c\u97f3';
      } else if (syncRole === 'client' && !clientMuted && transport && transport.playing && ctx.state !== 'running') {
        document.body.classList.add('show-foot');
        $('#statusText').textContent = '\u8acb\u9ede\u4e00\u4e0b\u756b\u9762\u958b\u555f\u4f34\u594f\u8072\u97f3\uff08\u756b\u9762\u5df2\u8207\u4e3b\u63a7\u540c\u6b65\uff09';
      } else if (!scoreError) {
        document.body.classList.remove('show-foot');
      }
      return;
    }
    var playBtn = $('#play');
    if (waitingPlayBarrier) {
      var namesWait = clientSyncStatus.loadingDevices.length
        ? clientSyncStatus.loadingDevices.join('\u3001')
        : '\u88ab\u63a7\u7aef';
      document.body.classList.add('show-foot');
      $('#statusText').textContent = '\u7b49\u5f85\u88ab\u63a7\u7aef\u5c31\u7dd2\u5f8c\u81ea\u52d5\u9f4a\u594f\uff08' + namesWait + '\uff09\u2026\u518d\u9ede\u4e00\u6b21\u7acb\u5373\u958b\u59cb';
      return;
    }
    if (clientSyncStatus.loadingDevices.length > 0) {
      document.body.classList.add('show-foot');
      $('#statusText').textContent = '\u88ab\u63a7\u7aef\u6e96\u5099\u4e2d\uff1a' + clientSyncStatus.loadingDevices.join('\u3001');
    } else if (!(playBtn && playBtn.classList.contains('warn'))) {
      document.body.classList.remove('show-foot');
    }
  }

  function isClientMuted() {
    return syncRole !== 'host' && !!clientMuted;
  }

  function applyClientMute(mute) {
    clientMuted = !!mute;
    var shouldMute = isClientMuted();
    if (piano && piano.setMuted) {
      piano.setMuted(shouldMute);
    } else if (piano && piano.master && piano.master.gain) {
      piano.master.gain.value = shouldMute ? 0 : 1.65;
      if (shouldMute && piano) piano.stopAll();
    }
    if (shouldMute) {
      stopKeepAliveAudio();
    }
  }
  applyClientMute(clientMuted);

  function emitHostSync(action, playingOverride, timeOverride, playAtEpoch) {
    if (syncRole !== 'host' || isApplyingRemoteSync) return;
    if (!(window.parent && window.parent !== window)) return;
    var playingVal = playingOverride != null ? !!playingOverride : !!(transport && transport.playing);
    var timeVal = timeOverride != null ? Number(timeOverride) : (transport ? transport.time() : 0);
    try {
      var msg = {
        type: 'hymn-karaoke-sync',
        action: action,
        book: Number(book),
        hymn: Number(hymnNo),
        playing: playingVal,
        timeSec: timeVal,
        melody: player ? !!player.melody : true
      };
      if (typeof playAtEpoch === 'number' && isFinite(playAtEpoch)) {
        msg.playAtEpoch = playAtEpoch;
      }
      window.parent.postMessage(msg, '*');
    } catch (e) {}
  }

  var waitingForPianoSync = false;
  function applyRemotePlayback(cmd) {
    if (!cmd) return;
    if (!cmd._receivedAt) cmd._receivedAt = Date.now();
    if (typeof cmd.mute === 'boolean') {
      applyClientMute(cmd.mute);
    }
    if (!ready || !player || !transport || !song || !piano.allLoaded) {
      pendingRemoteSync = cmd;
      if (!piano.allLoaded && !waitingForPianoSync) {
        waitingForPianoSync = true;
        piano.load('./').then(function () {
          waitingForPianoSync = false;
          if (pendingRemoteSync && ready && player && transport && song) {
            var nextCmd = pendingRemoteSync;
            pendingRemoteSync = null;
            applyRemotePlayback(nextCmd);
          }
        });
      }
      return;
    }

    var myCmdSeq = ++playbackCmdSeq;

    function computeTargetAndLead() {
      var nowMs = Date.now();
      var baseTime = Number(cmd.timeSec) || 0;
      var target = baseTime;
      var lead = 0.04;
      if (cmd.playing) {
        if (typeof cmd.localPlayAtEpoch === 'number' && isFinite(cmd.localPlayAtEpoch)) {
          var remainingMs = cmd.localPlayAtEpoch - nowMs;
          if (remainingMs > 25) {
            lead = Math.min(1.5, remainingMs / 1000);
            target = baseTime;
          } else {
            var lateSec = Math.max(0, -remainingMs / 1000);
            lead = 0.04;
            target = baseTime + lateSec + lead;
          }
        } else {
          var extraWait = cmd._receivedAt ? Math.max(0, (nowMs - cmd._receivedAt) / 1000) : 0;
          lead = 0.04;
          target = baseTime + extraWait + lead;
        }
      }
      target = Math.max(0, Math.min(song.duration, target));
      return { targetTime: target, leadSec: lead };
    }

    function applyPlayingPlan(plan) {
      if (!transport.playing) {
        if (Math.abs(transport.time() - plan.targetTime) > 0.015) {
          player.seek(plan.targetTime);
        }
        player.start(plan.leadSec);
      } else {
        var predictedAtLead = transport.time() + plan.leadSec;
        var drift = plan.targetTime - predictedAtLead;
        if (cmd.action === 'seek') {
          if (Math.abs(drift) > 0.05) {
            player.seek(plan.targetTime, plan.leadSec);
          }
        } else if (Math.abs(drift) > 0.25) {
          player.seek(plan.targetTime, plan.leadSec);
        } else if (Math.abs(drift) > 0.045 && player.nudge) {
          player.nudge(drift);
        }
      }
      showHostClientBanner();
    }

    isApplyingRemoteSync = true;
    try {
      if (typeof cmd.melody === 'boolean') {
        player.melody = cmd.melody;
        var mBtn = $('#melodyBtn');
        if (mBtn) {
          mBtn.classList.toggle('on', player.melody);
          mBtn.setAttribute('aria-pressed', String(player.melody));
        }
      }

      if (!cmd.playing) {
        stopHostSyncTicker();
        if (transport.playing) {
          player.pause();
        }
        var pausedTarget = Math.max(0, Math.min(song.duration, Number(cmd.timeSec) || 0));
        if (Math.abs(transport.time() - pausedTarget) > 0.06) {
          player.seek(pausedTarget);
        }
        showHostClientBanner();
        return;
      }

      if (isClientMuted()) {
        applyPlayingPlan(computeTargetAndLead());
      } else {
        startKeepAliveAudio();
        if (ctx.state === 'running') {
          applyPlayingPlan(computeTargetAndLead());
        } else {
          ensureAudioRunning(80).then(function () {
            if (!player || !ready || myCmdSeq !== playbackCmdSeq) return;
            isApplyingRemoteSync = true;
            try {
              applyPlayingPlan(computeTargetAndLead());
            } finally {
              isApplyingRemoteSync = false;
            }
          });
        }
      }
    } finally {
      isApplyingRemoteSync = false;
    }
  }

  window.addEventListener('message', function (ev) {
    if (ev.origin !== window.location.origin) return;
    var d = ev.data;
    if (!d || d.type !== 'hymn-karaoke-remote') return;
    if (d.command === 'sync-playback') {
      if (syncRole === 'off') syncRole = 'client';
      applyRemotePlayback(d);
    } else if (d.command === 'unlock-audio') {
      if (!isClientMuted()) {
        startKeepAliveAudio();
        unlock();
      }
    } else if (d.command === 'set-role') {
      syncRole = d.syncRole || 'off';
      if (syncRole !== 'host') {
        clearPlayBarrier();
        stopHostSyncTicker();
      }
      if (typeof d.mute === 'boolean') {
        applyClientMute(d.mute);
      } else {
        applyClientMute(clientMuted);
      }
      showHostClientBanner();
    } else if (d.command === 'client-status') {
      clientSyncStatus = {
        total: Number(d.total) || 0,
        readyCount: Number(d.readyCount) || 0,
        loadingDevices: Array.isArray(d.loadingDevices) ? d.loadingDevices : []
      };
      if (waitingPlayBarrier && clientSyncStatus.loadingDevices.length === 0) {
        var bt = waitingPlayBarrier.targetT;
        clearPlayBarrier();
        showHostClientBanner();
        if (player && ready && transport && !transport.playing) {
          startPlayback(bt, true);
        }
        return;
      }
      showHostClientBanner();
    }
  });

  /* 純歌詞頁按鈕與回到首頁按鈕：在內嵌模式中直接通知主程式切換，獨立開啟時跳轉回主頁 */
  var lyricBtn = $('#lyricBtn');
  var homeBtn = $('#homeBtn');
  if (lyricBtn) {
    lyricBtn.href = '../../index.html?book=' + book + '&hymn=' + hymnNo;
    lyricBtn.addEventListener('click', function (e) {
      clearPlayBarrier();
      stopHostSyncTicker();
      if (window.parent && window.parent !== window) {
        e.preventDefault();
        if (player && transport && transport.playing) player.pause();
        if (piano) piano.stopAll();
        stopKeepAliveAudio();
        window.parent.postMessage({ type: 'hymn-karaoke-action', action: 'lyrics', book: Number(book), hymn: Number(hymnNo) }, '*');
      }
    });
  }
  if (homeBtn) {
    homeBtn.href = '../../';
    homeBtn.addEventListener('click', function (e) {
      clearPlayBarrier();
      stopHostSyncTicker();
      if (window.parent && window.parent !== window) {
        e.preventDefault();
        if (player && transport && transport.playing) player.pause();
        if (piano) piano.stopAll();
        stopKeepAliveAudio();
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

  function startPlayback(overrideTargetT, forceImmediate) {
    if (!player || !ready) return;
    startKeepAliveAudio();
    var mySeq = ++playbackCmdSeq;
    if (!piano.allLoaded) {
      document.body.classList.add('show-foot');
      $('#statusText').textContent = '\u8f09\u5165\u92fc\u7434\u97f3\u8272\u4e2d\u2026';
      piano.load('./').then(function () {
        if (!player || !ready || mySeq !== playbackCmdSeq) return;
        if (!scoreError) document.body.classList.remove('show-foot');
        if (!transport.playing) startPlayback(overrideTargetT, forceImmediate);
      });
      return;
    }

    if (syncRole === 'host' && !isApplyingRemoteSync && !forceImmediate && clientSyncStatus.total > 0 && clientSyncStatus.loadingDevices.length > 0) {
      if (waitingPlayBarrier) {
        clearPlayBarrier();
      } else {
        var barrierTarget = (typeof overrideTargetT === 'number' && isFinite(overrideTargetT)) ? overrideTargetT : null;
        waitingPlayBarrier = {
          targetT: barrierTarget,
          timer: setTimeout(function () {
            if (!waitingPlayBarrier) return;
            var bt = waitingPlayBarrier.targetT;
            clearPlayBarrier();
            showHostClientBanner();
            if (player && ready && transport && !transport.playing) {
              startPlayback(bt, true);
            }
          }, 3000)
        };
        showHostClientBanner();
        return;
      }
    }

    var beginNow = function () {
      if (!player || !ready || mySeq !== playbackCmdSeq) return;
      if (typeof overrideTargetT === 'number' && isFinite(overrideTargetT)) {
        player.seek(overrideTargetT);
      } else if (player.ended || transport.offset >= song.duration - 0.01) {
        player.seek(0);
      }
      var playBtn = $('#play');
      var leadSec = (syncRole === 'host' && !isApplyingRemoteSync && clientSyncStatus.total > 0) ? (clientSyncStatus.total >= 15 ? 0.48 : 0.38) : 0.08;
      var playAtEpoch = Date.now() + Math.round(leadSec * 1000);
      var startT = transport.time();
      document.body.classList.remove('show-foot');
      if (playBtn) playBtn.classList.remove('warn');
      player.start(leadSec);
      if (syncRole === 'host' && !isApplyingRemoteSync) {
        emitHostSync('play', true, startT, playAtEpoch);
        startHostSyncTicker();
        showHostClientBanner();
      }
    };

    if (isClientMuted() || ctx.state === 'running') {
      beginNow();
      return;
    }
    ensureAudioRunning().then(function () {
      if (!player || !ready || mySeq !== playbackCmdSeq) return;
      beginNow();
      setTimeout(function () {
        var playBtn = $('#play');
        if (transport && transport.playing && ctx.state !== 'running') {
          if (playBtn) playBtn.classList.add('warn');
          document.body.classList.add('show-foot');
          $('#statusText').textContent = '\u8acb\u518d\u9ede\u64ca\u4e00\u6b21\u756b\u9762\u6216\u64ad\u653e\u9215\u4ee5\u555f\u52d5\u8072\u97f3';
        } else {
          if (playBtn) playBtn.classList.remove('warn');
          if (!scoreError) showHostClientBanner();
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
      onEnd: function () {
        render(song.duration);
        stopHostSyncTicker();
        emitHostSync('pause', false, song.duration);
      }
    });
    window.__hymn7 = { ctx: ctx, piano: piano, song: song, transport: transport, player: player };

    ready = true;
    applyClientMute(clientMuted);
    $('#play').disabled = false;
    document.body.classList.remove('show-foot');
    render(0);
    setPlaying(false);

    var finishPendingAfterPiano = function () {
      $('#loadState').textContent = piano.failed
        ? '\u4f7f\u7528\u5167\u5efa\u5408\u6210\u97f3\u8272'
        : '\u92fc\u7434\u53d6\u6a23 ' + piano.loaded + ' \u500b\u30fb' + audioStateText();
      if (window.parent && window.parent !== window) {
        try {
          window.parent.postMessage({ type: 'hymn-karaoke-ready', book: Number(book), hymn: Number(hymnNo) }, '*');
        } catch (e) {}
      }
      if (pendingRemoteSync) {
        var pCmd = pendingRemoteSync;
        pendingRemoteSync = null;
        applyRemotePlayback(pCmd);
      } else if (pendingAutoPlay) {
        pendingAutoPlay = false;
        startPlayback();
      }
      showHostClientBanner();
    };

    if (piano.allLoaded) {
      finishPendingAfterPiano();
    } else {
      $('#loadState').textContent = '\u8f09\u5165\u92fc\u7434\u97f3\u8272\u4e2d\u2026';
      piano.load('./').then(finishPendingAfterPiano);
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

  function readAccompanimentFromIDB() {
    return new Promise(function (resolve) {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      try {
        var req = indexedDB.open('HymnAccompanimentDB', 1);
        req.onupgradeneeded = function (ev) {
          var db = ev.target.result;
          if (!db.objectStoreNames.contains('files')) {
            db.createObjectStore('files', { keyPath: 'key' });
          }
        };
        req.onsuccess = function (ev) {
          var db = ev.target.result;
          try {
            var tx = db.transaction('files', 'readonly');
            var store = tx.objectStore('files');
            var getReq = store.get('hymnSong');
            getReq.onsuccess = function () {
              var rec = getReq.result;
              resolve(rec && rec.blob ? rec.blob : null);
              try { db.close(); } catch (e) {}
            };
            getReq.onerror = function () {
              resolve(null);
              try { db.close(); } catch (e) {}
            };
          } catch (e) {
            try { db.close(); } catch (err) {}
            resolve(null);
          }
        };
        req.onerror = function () { resolve(null); };
      } catch (e) {
        resolve(null);
      }
    });
  }

  function injectScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = function () {
        var loaded = (typeof hymnSong2 !== 'undefined' ? hymnSong2 : (typeof hymnSong !== 'undefined' ? hymnSong : window.hymnSong)) || null;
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

    var remoteFreshUrl = REMOTE_HYMN_SONG_URL + '?refresh=' + Date.now();
    return readAccompanimentFromIDB().then(function (blob) {
      if (blob) {
        var blobUrl = URL.createObjectURL(blob);
        return injectScript(blobUrl).then(function (loaded) {
          try { URL.revokeObjectURL(blobUrl); } catch (e) {}
          return loaded;
        }, function () {
          try { URL.revokeObjectURL(blobUrl); } catch (e) {}
          return injectScript(remoteFreshUrl);
        });
      }
      return injectScript(remoteFreshUrl);
    });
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
        startKeepAliveAudio();
        pendingAutoPlay = true;
        document.body.classList.add('show-foot');
        $('#statusText').textContent = '樂譜載入中，完成後將自動開始播放…';
      }
      return;
    }
    if (waitingPlayBarrier) {
      var bt = waitingPlayBarrier.targetT;
      clearPlayBarrier();
      startKeepAliveAudio();
      startPlayback(bt, true);
      return;
    }
    if (transport.playing) {
      playbackCmdSeq++;
      stopHostSyncTicker();
      player.pause();
      emitHostSync('pause', false, transport.time());
    } else {
      startKeepAliveAudio();
      startPlayback();
    }
  });

  $('#restart').addEventListener('click', function () {
    clearPlayBarrier();
    showHostClientBanner();
    if (player) {
      var was = !!(transport && transport.playing);
      if (was && syncRole === 'host' && clientSyncStatus.total > 0) {
        var leadSec = 0.22;
        var playAtEpoch = Date.now() + Math.round(leadSec * 1000);
        player.seek(0, leadSec);
        emitHostSync('seek', true, 0, playAtEpoch);
        startHostSyncTicker();
      } else {
        player.seek(0);
        emitHostSync('seek', was, 0);
      }
    }
  });

  $('#melodyBtn').addEventListener('click', function () {
    if (!player) return;
    player.melody = !player.melody;
    this.classList.toggle('on', player.melody);
    this.setAttribute('aria-pressed', String(player.melody));
    emitHostSync(
      transport && transport.playing ? 'play' : 'pause',
      !!(transport && transport.playing),
      transport ? transport.time() : 0,
      transport && transport.playing ? Date.now() : undefined
    );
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
    clearPlayBarrier();
    scrub.active = true;
    scrub.wasPlaying = transport.playing;
    if (progress.setPointerCapture) {
      try { progress.setPointerCapture(e.pointerId); } catch (err) {}
    }
    if (transport.playing) {
      stopHostSyncTicker();
      player.pause();
    }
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
    if (scrub.wasPlaying) {
      startPlayback(transport ? transport.time() : 0, true);
    } else if (transport) {
      emitHostSync('seek', false, transport.time());
    }
  }
  progress.addEventListener('pointerup', endScrub);
  progress.addEventListener('pointercancel', endScrub);
  progress.addEventListener('lostpointercapture', endScrub);
})();
