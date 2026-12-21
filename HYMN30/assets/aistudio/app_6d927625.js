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
  var chips = [];
  var ready = false;
  var pendingAutoPlay = false;
  var scoreError = false;
  var baseBpm = 0;
  var currentBpm = 0;
  var BPM_MIN = 40;
  var BPM_MAX = 200;
  var BPM_STEP = 1;
  var baseKeyRaw = '';
  var currentTranspose = 0;
  var TRANSPOSE_MIN = -6;
  var TRANSPOSE_MAX = 6;
  var PITCH_CLASSES = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  var FLAT_NAMES = ['C', 'D\u266d', 'D', 'E\u266d', 'E', 'F', 'G\u266d', 'G', 'A\u266d', 'A', 'B\u266d', 'B'];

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
  var jpLyricOn = false;
  function updateJpLyricBtnUI() {
    var btn = $('#jpLyricBtn');
    if (btn) {
      btn.classList.toggle('on', jpLyricOn);
      btn.setAttribute('aria-pressed', String(jpLyricOn));
    }
  }
  function applyJpLyricState(nextOn, persist) {
    jpLyricOn = !!nextOn;
    document.body.classList.toggle('jp-lyric-on', jpLyricOn);
    updateJpLyricBtnUI();
    if (typeof jpState !== 'undefined' && jpState) jpState.trackKey = '';
    if (persist) {
      try {
        var rawCur = localStorage.getItem('app_settings');
        var obj = rawCur ? JSON.parse(rawCur) : {};
        if (!obj || typeof obj !== 'object') obj = {};
        obj.showJianpuLyrics = jpLyricOn;
        localStorage.setItem('app_settings', JSON.stringify(obj));
      } catch (e) {}
      if (window.parent && window.parent !== window) {
        try {
          window.parent.postMessage({ type: 'hymn-karaoke-setting', key: 'showJianpuLyrics', value: jpLyricOn }, '*');
        } catch (e) {}
      }
    }
    if (typeof ready !== 'undefined' && ready && song && transport && typeof render === 'function') {
      render(transport.time());
    }
  }
  function syncFromAppSettings(preferStorage) {
    var urlParams = new URLSearchParams(location.search);
    var urlFontSize = parseFloat(urlParams.get('fontSize') || '');
    var urlBpm = urlParams.get('bpm');
    var urlJpLyric = urlParams.get('jpLyric');
    var hasUrlFont = !preferStorage && !isNaN(urlFontSize) && urlFontSize > 0;
    var hasUrlBpm = !preferStorage && (urlBpm === '1' || urlBpm === '0');
    var hasUrlJpLyric = !preferStorage && (urlJpLyric === '1' || urlJpLyric === '0');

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
        if (!hasUrlJpLyric && typeof parsed.showJianpuLyrics === 'boolean') {
          jpLyricOn = parsed.showJianpuLyrics;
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
    if (hasUrlJpLyric) {
      jpLyricOn = urlJpLyric === '1';
    }

    applySize();
    document.body.classList.toggle('bpm-font', bpmOn);
    document.body.classList.toggle('jp-lyric-on', jpLyricOn);
    updateJpLyricBtnUI();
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

  /* ---- jianpu strip: compact optical spacing based on JianPu glyph ink bounds ---- */
  var jpState = { song: null, trackKey: '', notesMeta: [], anchors: [], tailSlope: 24, dns: null, cur: -2, dashes: [], dashCur: -2, lyrics: [], lyCur: -2, accEm: 0.48, accEmKey: '' };
  function jpEscapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function jpIsSkipLyricChar(ch) {
    return !ch || /^[\s，。、；：！？「」『』（）《》—…·.,;:!?()]+$/.test(ch);
  }
  function jpExtractCharByIdx(vd, isSectionsFmt) {
    var map = {};
    if (!vd) return map;
    if (!isSectionsFmt && vd.text) {
      var charsFirst = Array.from(vd.text);
      for (var kf = 0; kf < charsFirst.length; kf++) {
        map[kf] = charsFirst[kf];
      }
      return map;
    }
    if (vd.lines && vd.lines.length) {
      for (var i = 0; i < vd.lines.length; i++) {
        var ln = vd.lines[i] || [];
        for (var j = 0; j < ln.length; j++) {
          var c = ln[j];
          if (c && c.idx >= 0 && map[c.idx] == null) map[c.idx] = c.ch;
        }
      }
    }
    if (vd.text) {
      var chars = Array.from(vd.text);
      for (var k = 0; k < chars.length; k++) {
        if (map[k] == null && !jpIsSkipLyricChar(chars[k])) map[k] = chars[k];
      }
    }
    return map;
  }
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
  function jpAnchorX(W, fontPx) {
    var x = Math.max(fontPx * 1.15, Math.min(fontPx * 3.0, W * 0.11));
    return Math.min(x, W * 0.24);
  }
  function jpMeasureAccEm(strip, fontPx) {
    var key = fontPx.toFixed(1);
    if (jpState.accEmKey === key) return jpState.accEm;
    var val = 0.48;
    try {
      if (strip && document.createElement) {
        var probe = document.createElement('span');
        probe.className = 'dn';
        probe.style.visibility = 'hidden';
        probe.style.pointerEvents = 'none';
        probe.innerHTML = '<span class="acc">\u266d</span>';
        strip.appendChild(probe);
        var pw = probe.getBoundingClientRect().width;
        strip.removeChild(probe);
        if (pw > 0 && fontPx > 0) {
          val = Math.max(0.32, Math.min(0.95, pw / fontPx + 0.05));
        }
      }
    } catch (e) {}
    jpState.accEm = val;
    jpState.accEmKey = key;
    return val;
  }
  function jpPushAnchor(anchors, beat, x) {
    if (!anchors.length) {
      anchors.push({ beat: beat, x: x });
      return;
    }
    var prev = anchors[anchors.length - 1];
    if (beat > prev.beat + 1e-6) {
      anchors.push({ beat: beat, x: Math.max(prev.x, x) });
    } else if (x > prev.x) {
      prev.x = x;
    }
  }
  function jpBeatToX(beat, anchors, tailSlope) {
    if (!anchors || !anchors.length) return 0;
    if (beat <= anchors[0].beat) return anchors[0].x;
    var last = anchors[anchors.length - 1];
    if (beat >= last.beat) return last.x + (beat - last.beat) * (tailSlope || 24);
    var lo = 0, hi = anchors.length - 1;
    while (lo + 1 < hi) {
      var mid = (lo + hi) >> 1;
      if (anchors[mid].beat <= beat) lo = mid;
      else hi = mid;
    }
    var a = anchors[lo], b = anchors[hi];
    var span = b.beat - a.beat;
    if (span <= 1e-6) return b.x;
    return a.x + (b.x - a.x) * ((beat - a.beat) / span);
  }
  function jpInkBoxEm(cell, accEm) {
    if (cell.kind === 'dash') {
      if (cell.txt === ':') return { l: 0.08, r: 0.42 };
      return { l: 0.235, r: 0.76 };
    }
    if (cell.kind === 'restCell') {
      var rAug = cell.txt.indexOf('L') >= 0;
      var rUl = cell.txt.indexOf('x') >= 0 || cell.txt.indexOf('b') >= 0;
      return { l: 0.24, r: rAug ? 0.96 : (rUl ? 0.755 : 0.715) };
    }
    var flatOff = cell.hasFlat ? accEm : 0;
    var l = cell.hasFlat ? 0.02 : (cell.hasSharp ? -0.05 : 0.24);
    var r = flatOff + (cell.hasAug ? 0.96 : (cell.hasUl ? 0.755 : 0.715));
    return { l: l, r: r };
  }
  function jpGapAfterEm(cell, nextCell, u, denom, nomNum) {
    var r = (cell.cellDur || u) / u;
    var g;
    if (cell.hasAug) {
      g = r <= 0.45 ? 0.13 : (r <= 0.85 ? 0.16 : 0.22);
    } else if (cell.kind === 'dash') {
      g = cell.txt === ':' ? 0.20 : 0.29;
    } else if (r <= 0.30) {
      g = 0.14;
    } else if (r <= 0.40) {
      g = 0.16;
    } else if (r <= 0.60) {
      g = 0.19;
    } else if (r <= 0.85) {
      g = 0.24;
    } else {
      var isCompound8 = denom === 8 && (nomNum === 6 || nomNum === 9 || nomNum === 12);
      g = (nextCell && nextCell.kind === 'dash') ? 0.28 : (isCompound8 ? 0.23 : 0.32);
    }
    if (nextCell && nextCell.kind === 'dig') {
      var nbRel = nextCell.barBeatOffset || 0;
      var uMod = Math.abs(((nbRel / u) % 1 + 1) % 1);
      var onUnit = uMod < 0.04 || uMod > 0.96;
      if (r < 0.88 && onUnit) {
        g += 0.13;
      } else if (denom === 8 && (nomNum === 6 || nomNum === 9 || nomNum === 12) && r <= 1.05) {
        var gMod = Math.abs(((nbRel / (3 * u)) % 1 + 1) % 1);
        if (gMod < 0.04 || gMod > 0.96) g += 0.15;
      }
    }
    return g;
  }
  function jpBuildSegment(notes, chords, u, sc, baseBeat, secEndBeat, isLastVocal, layout, noteOffset, segId, opts) {
    opts = opts || {};
    var exactBpb = opts.exactBpb || 0;
    var barBase = opts.barBase || 0;
    var nbars = opts.nbars || 0;
    var fontPx = layout.fontPx;
    var density = layout.density;
    var barPadPx = layout.barPadPx;
    var rawNotes = exactBpb
      ? (notes || [])
      : ((H && H.normalizeNotes) ? H.normalizeNotes(notes, chords, sc.time) : (notes || []));
    var sortedAll = rawNotes.slice().sort(function (a, b) {
      var ab = a.bar == null ? (exactBpb ? 0 : 1) : a.bar;
      var bb = b.bar == null ? (exactBpb ? 0 : 1) : b.bar;
      return (ab - bb) || ((a.beat || 1) - (b.beat || 1));
    });
    if (!sortedAll.length) return { html: '', notesMeta: [], anchors: [], nextOffset: noteOffset, endX: layout.startX, hasTrailingBarline: false };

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
        if (!sorted.length) return { html: '', notesMeta: [], anchors: [], nextOffset: noteOffset, endX: layout.startX, hasTrailingBarline: false };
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
        var b0 = (n.bar == null ? barBase : n.bar);
        return (b0 - barBase) * exactBpb + ((n.beat || 1) - 1);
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
      if (sorted.length && !sorted[0].rest && sorted[0].slur === 1) {
        slurNotes[0] = true;
        var j0 = 0;
        while (j0 + 1 < sorted.length && isCont(sorted[j0 + 1], sorted[j0])) {
          j0++;
          slurNotes[j0] = true;
        }
        i = j0 + 1;
      }
      while (i < sorted.length) {
        if (sorted[i].rest || isCont(sorted[i], sorted[i - 1])) { i++; continue; }
        var j = i;
        while (j + 1 < sorted.length && isCont(sorted[j + 1], sorted[j])) j++;
        if (j > i) { for (var k3 = i; k3 <= j; k3++) slurNotes[k3] = true; }
        i = j + 1;
      }
      if (opts && opts.tieToNext) {
        for (var t = sorted.length - 1; t >= 0; t--) {
          if (!sorted[t].rest) { slurNotes[t] = true; break; }
        }
      }
    })();

    var LETTERS = 'asdfghj';
    var timeParts = String(sc.time || '4/4').split('/');
    var nomNum = parseInt(timeParts[0], 10) || 4;
    var denom = parseInt(timeParts[1], 10) || 4;
    var displayBars = exactBpb
      ? sortedBars
      : Object.keys(sorted.reduce(function (acc, n) { acc[n.bar == null ? 1 : n.bar] = true; return acc; }, {})).map(Number).sort(function (a, b) { return a - b; });
    var nomBpb = exactBpb || (song && song.bpb) || nomNum;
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
    /* 合併因換行而被資料拆成兩個相鄰 bar 編號的同一小節，避免中間多畫小節線 */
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

    var effBars = [];
    var effBarMap = {};
    displayBars.forEach(function (b, bi) {
      var barStartB = exactBpb ? ((b - barBase) * exactBpb) : (baseBeat + (barCum[b] || 0) - (barCum[firstBar] || 0));
      var barEndB = exactBpb ? ((b + 1 - barBase) * exactBpb) : (barStartB + (barDur[b] || 0));
      var mergedParent = splitWithPrev[b];
      if (mergedParent != null && effBarMap[mergedParent]) {
        effBarMap[mergedParent].barEndBeat = barEndB;
        return;
      }
      var eb = {
        key: segId + '_' + b,
        barStartBeat: barStartB,
        barEndBeat: barEndB,
        emitLeftBarline: bi > 0,
        cells: []
      };
      effBars.push(eb);
      effBarMap[b] = eb;
    });

    var notesMeta = [];
    var segStarts = sorted.map(function (n) { return noteAbsBeat(n); });
    var chronoStarts = segStarts.slice().sort(function (a, b) { return a - b; });
    var secVd = (opts.secVi != null && song && song.verses && song.verses[opts.secVi]) ? song.verses[opts.secVi] : null;
    var charByIdx = jpExtractCharByIdx(secVd, !!opts.isSectionsFmt);
    var seenSecLyric = {};
    var classicLyricEntries = [];
    var matchedClassicIdxs = {};
    if (!opts.isSectionsFmt && secVd && secVd.chars && secVd.chars.length) {
      for (var lci = 0; lci < secVd.chars.length; lci++) {
        var lcInfo = secVd.chars[lci];
        var lcCh = charByIdx[lci];
        if (!lcInfo || !lcCh || jpIsSkipLyricChar(lcCh)) continue;
        classicLyricEntries.push({
          idx: lci,
          ch: lcCh,
          startBeat: (secVd.start || 0) + lcInfo.start,
          endBeat: (secVd.start || 0) + lcInfo.end,
          matched: false
        });
        matchedClassicIdxs[lci] = true;
      }
      classicLyricEntries.sort(function (a, b) { return a.startBeat - b.startBeat; });
    }
    var digCellsChrono = [];
    var allDigCellsChrono = [];
    var cellSeq = 0;
    sorted.forEach(function (n, i) {
      var nb = (n.bar == null ? (exactBpb ? 0 : 1) : n.bar);
      var effBarId = splitWithPrev[nb] != null ? splitWithPrev[nb] : nb;
      var targetBar = effBarMap[effBarId] || effBars[effBars.length - 1];
      var absStartB = segStarts[i];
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
      var pre = tripMid[i] ? 'o' : '';
      var octCh = '', ulCh = dm.ul;
      if (!n.rest) {
        if (d.oct > 0) { for (var o1 = 0; o1 < d.oct; o1++) octCh += 'r'; }
        else if (d.oct < 0) {
          if (ulCh === 'x') { octCh = 'v'; ulCh = ''; }
          else if (ulCh === 'b') { octCh = 'm'; ulCh = ''; }
          else { for (var o2 = 0; o2 < -d.oct; o2++) octCh += 'z'; }
        }
      }
      var hasSharp = !n.rest && d.sharp === 1;
      var hasFlat = !n.rest && d.sharp === -1;
      var hasUl = (ulCh === 'x' || ulCh === 'b' || octCh === 'v' || octCh === 'm');
      var sharpPre = hasSharp ? 'q' : '';
      var flatHtml = hasFlat ? '<span class="acc">\u266d</span>' : '';
      var letter = n.rest ? 'k' : LETTERS.charAt(d.deg - 1);
      var cls = 'dn' + (n.rest ? ' rst' : '') + (slurNotes[i] ? ' sl' : '');
      var baseBeatOff = (n.beat || 1) - 1;
      var accEm = hasFlat ? layout.getAccEm() : 0.48;
      var lyricObj = null;
      if (opts.isSectionsFmt && !n.rest && n.lyric != null && n.lyric >= 0) {
        var sCh = charByIdx[n.lyric];
        if (sCh && !jpIsSkipLyricChar(sCh)) {
          if (!seenSecLyric[n.lyric]) {
            lyricObj = { ch: sCh, startBeat: absStartB, endBeat: absEndB };
            seenSecLyric[n.lyric] = lyricObj;
          } else {
            seenSecLyric[n.lyric].endBeat = Math.max(seenSecLyric[n.lyric].endBeat, absEndB);
          }
        }
      } else if (!opts.isSectionsFmt && n.rest && n.lyric != null && n.lyric >= 0 && !matchedClassicIdxs[n.lyric]) {
        var rCh = charByIdx[n.lyric];
        if (rCh && !jpIsSkipLyricChar(rCh)) {
          lyricObj = { ch: rCh, startBeat: absStartB, endBeat: absEndB };
          matchedClassicIdxs[n.lyric] = true;
        }
      }
      var digCell = {
        kind: 'dig',
        beat: absStartB,
        cellDur: noteCells[i].cells.length > 1 ? Math.min(durB, u) : durB,
        barBeatOffset: baseBeatOff,
        order: cellSeq++,
        hasSharp: hasSharp,
        hasFlat: hasFlat,
        hasUl: hasUl,
        hasAug: !!dm.aug,
        accEm: accEm,
        isRest: !!n.rest,
        lyric: lyricObj,
        cls: cls,
        attrs: 'data-i="' + globalIdx + '"',
        inner: flatHtml + pre + sharpPre + octCh + ulCh + letter + (dm.aug ? 'L' : '')
      };
      var digBox = jpInkBoxEm(digCell, accEm);
      digCell.inkL = digBox.l;
      digCell.inkW = (digBox.r - digBox.l) * fontPx;
      targetBar.cells.push(digCell);
      allDigCellsChrono.push(digCell);
      if (!n.rest) digCellsChrono.push(digCell);

      noteCells[i].cells.forEach(function (cell) {
        if (cell.kind !== 'dash' && cell.kind !== 'restCell') return;
        var cellStartBeat = absStartB + cell.offsetBeat;
        var cellEndBeat = Math.min(cellStartBeat + cell.durBeat, absEndB);
        var extraCls = cell.kind === 'restCell' ? 'dn dash rst' : ('dn dash' + (slurNotes[i] ? ' sl' : ''));
        var subCell = {
          kind: cell.kind,
          beat: cellStartBeat,
          cellDur: cell.durBeat || u,
          barBeatOffset: baseBeatOff + cell.offsetBeat,
          order: cellSeq++,
          txt: cell.txt,
          hasAug: cell.txt.indexOf('L') >= 0,
          cls: extraCls,
          attrs: 'data-dash="' + globalIdx + '" data-start="' + cellStartBeat.toFixed(4) + '" data-end="' + cellEndBeat.toFixed(4) + '"',
          inner: cell.txt
        };
        var subBox = jpInkBoxEm(subCell, 0.48);
        subCell.inkL = subBox.l;
        subCell.inkW = (subBox.r - subBox.l) * fontPx;
        targetBar.cells.push(subCell);
      });
    });

    var extraLyrics = [];
    if (classicLyricEntries.length) {
      digCellsChrono.sort(function (a, b) { return a.beat - b.beat; });
      allDigCellsChrono.sort(function (a, b) { return a.beat - b.beat; });
      var dPtr = 0;
      var aPtr = 0;
      for (var ei = 0; ei < classicLyricEntries.length; ei++) {
        var le = classicLyricEntries[ei];
        while (dPtr < digCellsChrono.length && digCellsChrono[dPtr].beat < le.startBeat - 0.04) dPtr++;
        var matchedCell = null;
        if (dPtr < digCellsChrono.length && Math.abs(digCellsChrono[dPtr].beat - le.startBeat) <= 0.04) {
          matchedCell = digCellsChrono[dPtr];
        } else if (dPtr > 0 && Math.abs(digCellsChrono[dPtr - 1].beat - le.startBeat) <= 0.04) {
          matchedCell = digCellsChrono[dPtr - 1];
        }
        if (!matchedCell) {
          while (aPtr < allDigCellsChrono.length && allDigCellsChrono[aPtr].beat < le.startBeat - 0.04) aPtr++;
          if (aPtr < allDigCellsChrono.length && Math.abs(allDigCellsChrono[aPtr].beat - le.startBeat) <= 0.04) {
            matchedCell = allDigCellsChrono[aPtr];
          } else if (aPtr > 0 && Math.abs(allDigCellsChrono[aPtr - 1].beat - le.startBeat) <= 0.04) {
            matchedCell = allDigCellsChrono[aPtr - 1];
          }
        }
        if (matchedCell && !matchedCell.lyric) {
          matchedCell.lyric = { ch: le.ch, startBeat: le.startBeat, endBeat: le.endBeat };
          le.matched = true;
        } else {
          extraLyrics.push(le);
        }
      }
    }

    var h = '';
    var anchors = [];
    var cursorX = layout.startX;
    var lastLyricRightX = -Infinity;
    var minLyricGapPx = 0.08 * fontPx;
    var placedLyricXs = [];
    for (var ebi = 0; ebi < effBars.length; ebi++) {
      var eb = effBars[ebi];
      if (eb.emitLeftBarline) {
        h += '<span class="dn barline" style="left:' + cursorX.toFixed(1) + 'px">\u2019</span>';
      }
      if (!eb.cells.length) {
        jpPushAnchor(anchors, eb.barStartBeat, cursorX);
        cursorX += Math.max(barPadPx * 2, ((eb.barEndBeat - eb.barStartBeat) / Math.max(u, 0.25)) * 0.6 * fontPx);
        jpPushAnchor(anchors, eb.barEndBeat, cursorX);
        continue;
      }
      eb.cells.sort(function (a, b) {
        return (a.beat - b.beat) || (a.order - b.order);
      });
      cursorX += barPadPx;
      var prevCell = null;
      for (var ci = 0; ci < eb.cells.length; ci++) {
        var c = eb.cells[ci];
        var inkLeftX;
        if (prevCell && Math.abs(c.beat - prevCell.beat) < 1e-4) {
          inkLeftX = prevCell.inkLeftX;
          cursorX = Math.max(cursorX, inkLeftX + c.inkW);
        } else {
          if (prevCell) {
            cursorX += jpGapAfterEm(prevCell, c, u, denom, nomNum) * density * fontPx;
          }
          if (jpLyricOn && c.lyric) {
            var centerOffPx = ((c.hasFlat ? c.accEm : 0) + 0.48 - c.inkL) * fontPx;
            var candLyLeft = cursorX + centerOffPx - 0.50 * fontPx;
            if (candLyLeft < lastLyricRightX + minLyricGapPx) {
              cursorX += (lastLyricRightX + minLyricGapPx) - candLyLeft;
            }
          }
          inkLeftX = cursorX;
          cursorX = inkLeftX + c.inkW;
          prevCell = c;
          jpPushAnchor(anchors, c.beat, inkLeftX);
        }
        c.inkLeftX = inkLeftX;
        var leftPx = inkLeftX - c.inkL * fontPx;
        h += '<span class="' + c.cls + '" ' + c.attrs + ' style="left:' + leftPx.toFixed(1) + 'px">' + c.inner + '</span>';
        if (jpLyricOn && c.lyric) {
          var digitCenterX = leftPx + ((c.hasFlat ? c.accEm : 0) + 0.48) * fontPx;
          h += '<span class="ly" data-lstart="' + c.lyric.startBeat.toFixed(4) + '" data-lend="' + c.lyric.endBeat.toFixed(4) + '" style="left:' + digitCenterX.toFixed(1) + 'px">' + jpEscapeHtml(c.lyric.ch) + '</span>';
          lastLyricRightX = digitCenterX + 0.50 * fontPx;
          placedLyricXs.push({ beat: c.lyric.startBeat, x: digitCenterX });
        }
      }
      cursorX += barPadPx;
      jpPushAnchor(anchors, eb.barEndBeat, cursorX);
    }

    if (jpLyricOn && extraLyrics.length && anchors.length) {
      var segTailSlope = (0.75 * fontPx) / Math.max(u, 0.25);
      for (var exi = 0; exi < extraLyrics.length; exi++) {
        var ex = extraLyrics[exi];
        var exX = jpBeatToX(ex.startBeat, anchors, segTailSlope) + 0.24 * fontPx;
        for (var pi = 0; pi < placedLyricXs.length; pi++) {
          var pItem = placedLyricXs[pi];
          if (pItem.beat <= ex.startBeat && exX < pItem.x + 1.02 * fontPx) {
            exX = pItem.x + 1.02 * fontPx;
          }
        }
        h += '<span class="ly" data-lstart="' + ex.startBeat.toFixed(4) + '" data-lend="' + ex.endBeat.toFixed(4) + '" style="left:' + exX.toFixed(1) + 'px">' + jpEscapeHtml(ex.ch) + '</span>';
        placedLyricXs.push({ beat: ex.startBeat, x: exX });
      }
    }

    var segLastBar = displayBars[displayBars.length - 1];
    var endBarBeat = exactBpb
      ? (secEndBeat != null ? secEndBeat : ((segLastBar + 1 - barBase) * exactBpb))
      : (baseBeat + (barCum[segLastBar] || 0) + (barDur[segLastBar] || 0) - (barCum[firstBar] || 0));
    var lastBarDur = exactBpb
      ? (endBarBeat - ((segLastBar - barBase) * exactBpb))
      : ((barDur[segLastBar] || 0) + (splitWithPrev[segLastBar] != null ? (barDur[splitWithPrev[segLastBar]] || 0) : 0));
    var isLastBarComplete = lastBarDur >= segFullBar - 0.05;
    if (isLastVocal) {
      /* '//' ink starts at -0.80em from its translateX(-50%) anchor */
      h += '<span class="dn barline" style="left:' + (cursorX + 0.80 * fontPx).toFixed(1) + 'px">//</span>';
    } else if (isLastBarComplete) {
      h += '<span class="dn barline" style="left:' + cursorX.toFixed(1) + 'px">\u2019</span>';
    }
    jpPushAnchor(anchors, endBarBeat, cursorX);
    return {
      html: h,
      notesMeta: notesMeta,
      anchors: anchors,
      nextOffset: noteOffset + sorted.length,
      startBeat: effBars[0].barStartBeat,
      endBeat: endBarBeat,
      endX: cursorX,
      hasTrailingBarline: isLastVocal || isLastBarComplete
    };
  }
  function jpBuildFullTrack(u, sc, W, fontPx, device, orient, getAccEm) {
    var bpb = (song && song.bpb) || (parseInt(String(sc.time || '4/4').split('/')[0], 10) || 4);
    var sections = (song && song.sections) || [];
    var density = device === 'phone' ? (orient === 'portrait' ? 0.94 : 1.00) : (device === 'tablet' ? 1.04 : 1.06);
    var barPadPx = Math.max(0.28, 0.34 * density) * fontPx;
    var anchorX = jpAnchorX(W, fontPx);
    var availAhead = Math.max(fontPx * 4, W - anchorX);
    var specs = [];

    if (sc.sections && sc.form) {
      /* Section-based format: jianpu only on main vocal sections (verse / chorus) */
      var bySec = {};
      (sc.melody || []).forEach(function (n) {
        var si = n.sec;
        if (si == null) return;
        if (!bySec[si]) bySec[si] = [];
        bySec[si].push(n);
      });
      var minBarSec = null;
      (sc.melody || []).forEach(function (n) {
        if (n.bar != null && (minBarSec === null || n.bar < minBarSec)) minBarSec = n.bar;
      });
      (sc.chords || []).forEach(function (c) {
        if (c.bar != null && (minBarSec === null || c.bar < minBarSec)) minBarSec = c.bar;
      });
      var secBarBase = (minBarSec === 0) ? 0 : 1;
      sections.forEach(function (s, si) {
        if (s.type !== 'verse' && s.type !== 'chorus') return;
        var list = bySec[si];
        if (!list || !list.length) return;
        specs.push({
          list: list,
          chords: sc.chords || [],
          start: (s.start - 1) * bpb,
          end: (s.end - 1) * bpb,
          opts: { exactBpb: bpb, barBase: secBarBase, isSectionsFmt: true, secVi: s.vi != null ? s.vi : si }
        });
      });
    } else {
      var st = sc.structure || {};
      var verseBars = st.verse_bars || 8;
      var hasChorus = !!(sc.melody_chorus && sc.melody_chorus.length);
      var chorusBars = hasChorus ? (st.chorus_bars || verseBars) : 0;
      sections.forEach(function (s) {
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
        specs.push({
          list: list,
          chords: chordList,
          start: s.start,
          end: s.end,
          opts: { nbars: secBars, isSectionsFmt: false, secVi: s.vi != null ? s.vi : s.verse }
        });
      });
    }

    var html = '', notesMeta = [], anchors = [], noteOffset = 0, cursorX = 0;
    var prevSeg = null;
    for (var si = 0; si < specs.length; si++) {
      var sp = specs[si];
      if (!prevSeg) {
        if (sp.start > 0.05) {
          jpPushAnchor(anchors, 0, 0);
          cursorX = Math.min((sp.start / Math.max(u, 0.25)) * 0.85 * fontPx, Math.max(fontPx * 2.0, availAhead * 0.28));
        }
      } else {
        var gapBeats = sp.start - prevSeg.endBeat;
        if (gapBeats > 0.05) {
          var gapUnits = gapBeats / Math.max(u, 0.25);
          cursorX += Math.max(fontPx * 1.5, Math.min(fontPx * 2.8, gapUnits * 0.55 * fontPx * density));
        }
      }
      var nextSp = si + 1 < specs.length ? specs[si + 1] : null;
      if (nextSp && nextSp.list && nextSp.list.length) {
        var nextFirst = null;
        for (var ni = 0; ni < nextSp.list.length; ni++) {
          var cand = nextSp.list[ni];
          if (!nextFirst || (cand.bar || 0) < (nextFirst.bar || 0) || ((cand.bar || 0) === (nextFirst.bar || 0) && (cand.beat || 1) < (nextFirst.beat || 1))) {
            nextFirst = cand;
          }
        }
        if (nextFirst && !nextFirst.rest && nextFirst.slur === 1) {
          sp.opts.tieToNext = true;
        }
      }
      var seg = jpBuildSegment(
        sp.list, sp.chords, u, sc, sp.start, sp.end,
        si === specs.length - 1,
        { fontPx: fontPx, density: density, barPadPx: barPadPx, startX: cursorX, getAccEm: getAccEm },
        noteOffset, si, sp.opts
      );
      if (!seg.anchors.length) continue;
      html += seg.html;
      notesMeta = notesMeta.concat(seg.notesMeta);
      for (var ai = 0; ai < seg.anchors.length; ai++) {
        jpPushAnchor(anchors, seg.anchors[ai].beat, seg.anchors[ai].x);
      }
      noteOffset = seg.nextOffset;
      cursorX = seg.endX;
      prevSeg = seg;
    }

    notesMeta.sort(function (a, b) {
      if (Math.abs(a.startBeat - b.startBeat) > 1e-6) return a.startBeat - b.startBeat;
      if (a.isRest !== b.isRest) return a.isRest ? -1 : 1;
      return a.idx - b.idx;
    });
    return {
      html: html,
      notesMeta: notesMeta,
      anchors: anchors,
      tailSlope: (0.75 * fontPx) / Math.max(u, 0.25),
      W: W
    };
  }
  function updateJianpu(beat, sec) {
    var strip = document.getElementById('jianpuStrip');
    var track = document.getElementById('jianpuTrack');
    if (!strip || !track || !song || !song.score || !sec) return;
    if (jpState.song !== song) {
      jpState.song = song;
      jpState.trackKey = '';
      jpState.notesMeta = [];
      jpState.anchors = [];
      jpState.dns = null;
      jpState.cur = -2;
      jpState.dashCur = -2;
      jpState.lyrics = [];
      jpState.lyCur = -2;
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
    if (!W) return;
    var fontPx = parseFloat(getComputedStyle(strip).fontSize) || 28;
    var rootDs = document.documentElement.dataset || {};
    var device = rootDs.device || 'desktop';
    var orient = rootDs.orient || 'landscape';
    var trackKey = (song._baseDuration || song.duration || 0).toFixed(2) + '|' + ((sc.melody && sc.melody.length) || 0) + '|' + ((sc.melody_chorus && sc.melody_chorus.length) || 0) + '|' + ((song.verses && song.verses.length) || 0) + '|' + fontPx.toFixed(1) + '|' + device + '|' + orient + '|' + (jpLyricOn ? 1 : 0);
    if (jpState.trackKey !== trackKey || jpState.W !== W) {
      jpState.trackKey = trackKey;
      jpState.W = W;
      var built = jpBuildFullTrack(u, sc, W, fontPx, device, orient, function () {
        return jpMeasureAccEm(strip, fontPx);
      });
      jpState.notesMeta = built.notesMeta;
      jpState.anchors = built.anchors;
      jpState.tailSlope = built.tailSlope;
      track.innerHTML = built.html;
      var dnsMap = [];
      var noteNodes = track.querySelectorAll('.dn[data-i]');
      for (var ni = 0; ni < noteNodes.length; ni++) {
        var idxAttr = parseInt(noteNodes[ni].getAttribute('data-i'), 10);
        if (!isNaN(idxAttr)) dnsMap[idxAttr] = noteNodes[ni];
      }
      jpState.dns = dnsMap;
      jpState.dashes = Array.prototype.map.call(track.querySelectorAll('.dn.dash'), function (el) {
        return {
          el: el,
          start: parseFloat(el.getAttribute('data-start')),
          end: parseFloat(el.getAttribute('data-end'))
        };
      });
      jpState.lyrics = Array.prototype.map.call(track.querySelectorAll('.ly'), function (el) {
        return {
          el: el,
          start: parseFloat(el.getAttribute('data-lstart')),
          end: parseFloat(el.getAttribute('data-lend'))
        };
      }).sort(function (a, b) { return a.start - b.start; });
      jpState.cur = -2;
      jpState.dashCur = -2;
      jpState.lyCur = -2;
    }
    var spb = song.spb || 0.75;
    var anchorX = jpAnchorX(W, fontPx);
    var curX = jpBeatToX(beat, jpState.anchors, jpState.tailSlope);
    var tx = anchorX - curX;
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
    var lci = -1;
    var lys = jpState.lyrics || [];
    for (var lyi = 0; lyi < lys.length; lyi++) {
      var ly = lys[lyi];
      if (hlBeat >= ly.start - 1e-6 && hlBeat < ly.end - 1e-6) { lci = lyi; break; }
      else if (ly.start > hlBeat + 1e-6) break;
    }
    if (lci !== jpState.lyCur) {
      if (jpState.lyCur >= 0 && lys[jpState.lyCur]) lys[jpState.lyCur].el.classList.remove('cur');
      jpState.lyCur = lci;
      if (lci >= 0 && lys[lci]) lys[lci].el.classList.add('cur');
    }
  }

  try {
    if (document.fonts) {
      var lastJpFontState = null;
      var refitJianpuOnFont = function () {
        var st = '';
        if (document.fonts.forEach) {
          document.fonts.forEach(function (f) {
            if (f && f.family && f.family.replace(/['"]/g, '') === 'JianPu') st += f.status;
          });
        }
        if (lastJpFontState !== null && st === lastJpFontState) return;
        lastJpFontState = st;
        jpState.trackKey = '';
        jpState.accEmKey = '';
        if (song) render(lastRenderT);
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

  function clampBpm(val) {
    var n = Math.round(Number(val));
    if (!isFinite(n) || n <= 0) n = baseBpm || 76;
    return Math.max(BPM_MIN, Math.min(BPM_MAX, n));
  }

  var BPM_STORE_KEY = 'app_saved_bpm_map';
  function getSavedBpmKey(b, h) {
    return String(Number(b) || 0) + '_' + String(Number(h) || 0);
  }
  function loadSavedHymnBpm(b, h) {
    try {
      var raw = localStorage.getItem(BPM_STORE_KEY);
      if (!raw) return 0;
      var map = JSON.parse(raw);
      if (!map || typeof map !== 'object') return 0;
      var v = Math.round(Number(map[getSavedBpmKey(b, h)]));
      return (isFinite(v) && v > 0) ? clampBpm(v) : 0;
    } catch (e) {
      return 0;
    }
  }
  function saveHymnBpm(b, h, nextBpm, origBpm) {
    if (syncRole === 'client' || isApplyingRemoteSync) return;
    try {
      var raw = localStorage.getItem(BPM_STORE_KEY);
      var map = raw ? JSON.parse(raw) : {};
      if (!map || typeof map !== 'object') map = {};
      var key = getSavedBpmKey(b, h);
      var clamped = clampBpm(nextBpm);
      if (origBpm > 0 && clamped === Math.round(origBpm)) {
        delete map[key];
      } else {
        map[key] = clamped;
      }
      localStorage.setItem(BPM_STORE_KEY, JSON.stringify(map));
    } catch (e) {}
  }

  function ensureSongBaseTiming(targetSong) {
    if (!targetSong || targetSong._baseTimingReady) return;
    targetSong._baseBpm = (targetSong.score && Number(targetSong.score.bpm)) || (targetSong.spb ? 60 / targetSong.spb : 76);
    targetSong._baseSpb = targetSong.spb || (60 / targetSong._baseBpm);
    targetSong._baseDuration = targetSong.duration || 0;
    var evs = targetSong.events || [];
    for (var i = 0; i < evs.length; i++) {
      if (evs[i]._baseT == null) evs[i]._baseT = evs[i].t;
      if (evs[i]._baseDur == null) evs[i]._baseDur = evs[i].dur;
    }
    targetSong._baseTimingReady = true;
  }

  function updateTempoUI() {
    var showBpm = currentBpm || baseBpm || 76;
    var isMod = baseBpm > 0 && showBpm !== baseBpm;
    var metaBpm = $('#metaBpm');
    if (metaBpm) {
      metaBpm.textContent = '\u2669 = ' + showBpm;
      metaBpm.classList.toggle('is-modified', isMod);
      metaBpm.title = isMod ? ('原速 ♩ = ' + baseBpm + '，點此恢復原速') : '目前為原速';
    }
    var bpmReset = $('#bpmReset');
    if (bpmReset) {
      bpmReset.textContent = '\u2669 ' + showBpm;
      bpmReset.title = isMod ? ('原速 ♩ = ' + baseBpm + '，點此恢復原速') : '目前為原速';
    }
    var tempoCtrl = bpmReset && bpmReset.parentElement;
    if (tempoCtrl && tempoCtrl.classList) {
      tempoCtrl.classList.toggle('is-modified', isMod);
    }
  }

  function applySongTempo(targetBpm) {
    var nextBpm = clampBpm(targetBpm);
    if (!song || !ready || !transport) {
      currentBpm = nextBpm;
      updateTempoUI();
      return { changed: false, newTime: 0, wasPlaying: false };
    }
    ensureSongBaseTiming(song);
    var oldSpb = song.spb || song._baseSpb;
    var newSpb = 60 / nextBpm;
    var changed = nextBpm !== currentBpm || Math.abs(oldSpb - newSpb) > 1e-6;
    if (!changed) {
      updateTempoUI();
      return { changed: false, newTime: transport.time(), wasPlaying: !!transport.playing };
    }
    var curBeat = oldSpb > 0 ? (transport.time() / oldSpb) : 0;
    var scale = song._baseBpm / nextBpm;
    song.spb = newSpb;
    song.duration = song._baseDuration * scale;
    var evs = song.events || [];
    for (var i = 0; i < evs.length; i++) {
      evs[i].t = evs[i]._baseT * scale;
      evs[i].dur = Math.max(0.08, evs[i]._baseDur * scale);
    }
    transport.duration = song.duration;
    currentBpm = nextBpm;
    updateTempoUI();
    var newTime = Math.max(0, Math.min(song.duration, curBeat * song.spb));
    return { changed: true, newTime: newTime, wasPlaying: !!transport.playing };
  }

  function commitTempoChange(res) {
    if (!song || !ready || !player || !transport || !res) return;
    if (res.wasPlaying) {
      var leadSec = (syncRole === 'host' && clientSyncStatus.total > 0) ? (clientSyncStatus.total >= 15 ? 0.25 : 0.18) : 0.06;
      var playAtEpoch = Date.now() + Math.round(leadSec * 1000);
      player.seek(res.newTime, leadSec);
      emitHostSync('seek', true, res.newTime, playAtEpoch);
      if (syncRole === 'host') startHostSyncTicker();
    } else {
      player.seek(res.newTime);
      emitHostSync('pause', false, res.newTime);
    }
  }

  function changeTempo(nextBpm) {
    if (!song || !ready || !player || !transport) return;
    var res = applySongTempo(nextBpm);
    if (!res.changed) return;
    saveHymnBpm(book, hymnNo, currentBpm, baseBpm);
    commitTempoChange(res);
  }

  function clampTranspose(val) {
    var n = Math.round(Number(val));
    if (!isFinite(n)) n = 0;
    return Math.max(TRANSPOSE_MIN, Math.min(TRANSPOSE_MAX, n));
  }

  function transposePitchToken(token, semitones) {
    var m = /^([A-G])(b|#|\u266d|\u266f)?/.exec(token || '');
    if (!m) return null;
    var pc = PITCH_CLASSES[m[1]];
    if (pc == null) return null;
    if (m[2] === 'b' || m[2] === '\u266d') pc -= 1;
    else if (m[2] === '#' || m[2] === '\u266f') pc += 1;
    var nextPc = ((pc + semitones) % 12 + 12) % 12;
    return { name: FLAT_NAMES[nextPc], rest: token.slice(m[0].length) };
  }

  function transposeSymbol(symbol, semitones) {
    if (!symbol || !semitones) return symbol || '';
    var slash = symbol.indexOf('/');
    if (slash >= 0) {
      var head = transposeSymbol(symbol.slice(0, slash), semitones);
      var bass = transposePitchToken(symbol.slice(slash + 1), semitones);
      return bass ? (head + '/' + bass.name + bass.rest) : head;
    }
    var p = transposePitchToken(symbol, semitones);
    return p ? (p.name + p.rest) : symbol;
  }

  function ensureSongBasePitch(targetSong) {
    if (!targetSong || targetSong._basePitchReady) return;
    var evs = targetSong.events || [];
    for (var i = 0; i < evs.length; i++) {
      if (evs[i]._baseMidi == null) evs[i]._baseMidi = evs[i].midi;
    }
    var chs = targetSong.chords || [];
    for (var j = 0; j < chs.length; j++) {
      if (chs[j]._baseSymbol == null) chs[j]._baseSymbol = chs[j].symbol;
    }
    targetSong._basePitchReady = true;
  }

  function updateKeyUI() {
    var raw = baseKeyRaw || '';
    var origDisp = raw.replace('b', '\u266d').replace('#', '\u266f');
    var shown = currentTranspose === 0 ? origDisp : transposeSymbol(origDisp, currentTranspose);
    var offsetLabel = currentTranspose > 0 ? ('+' + currentTranspose) : String(currentTranspose);
    var isMod = currentTranspose !== 0;
    var tip = isMod ? ('原調 ' + origDisp + '（' + offsetLabel + ' 半音），點此恢復原調') : '目前為原調';

    var metaKey = $('#metaKey');
    if (metaKey) {
      metaKey.textContent = isMod ? (shown + ' (' + offsetLabel + ')') : (shown || '-');
      metaKey.classList.toggle('is-modified', isMod);
      metaKey.title = tip;
    }
    var keyReset = $('#keyReset');
    if (keyReset) {
      keyReset.textContent = shown || '-';
      keyReset.title = tip;
    }
    var ctrl = keyReset && keyReset.parentElement;
    if (ctrl && ctrl.classList) {
      ctrl.classList.toggle('is-modified', isMod);
    }
  }

  function applySongTranspose(semitones) {
    var nextSemi = clampTranspose(semitones);
    if (!song || !ready) {
      currentTranspose = nextSemi;
      updateKeyUI();
      return { changed: false, wasPlaying: false };
    }
    ensureSongBasePitch(song);
    var changed = nextSemi !== currentTranspose;
    if (!changed) {
      updateKeyUI();
      return { changed: false, wasPlaying: !!(transport && transport.playing) };
    }
    var evs = song.events || [];
    for (var i = 0; i < evs.length; i++) {
      var bm = evs[i]._baseMidi;
      evs[i].midi = (bm && bm > 0) ? Math.max(21, Math.min(108, bm + nextSemi)) : bm;
    }
    var chs = song.chords || [];
    for (var j = 0; j < chs.length; j++) {
      chs[j].symbol = nextSemi === 0 ? chs[j]._baseSymbol : transposeSymbol(chs[j]._baseSymbol, nextSemi);
    }
    currentTranspose = nextSemi;
    updateKeyUI();
    return { changed: true, wasPlaying: !!(transport && transport.playing) };
  }

  function changeTranspose(nextSemi) {
    if (!song || !ready || !player || !transport) return;
    var res = applySongTranspose(nextSemi);
    if (!res.changed) return;
    var curT = transport.time();
    if (res.wasPlaying) {
      var leadSec = (syncRole === 'host' && clientSyncStatus.total > 0) ? (clientSyncStatus.total >= 15 ? 0.25 : 0.18) : 0.06;
      var playAtEpoch = Date.now() + Math.round(leadSec * 1000);
      player.seek(curT, leadSec);
      emitHostSync('seek', true, curT, playAtEpoch);
      if (syncRole === 'host') startHostSyncTicker();
    } else {
      render(curT);
      emitHostSync('pause', false, curT);
    }
  }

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
        melody: player ? !!player.melody : true,
        transpose: currentTranspose
      };
      if (currentBpm > 0) {
        msg.bpm = currentBpm;
      }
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

    function applyPlayingPlan(plan, forceReschedule) {
      if (!transport.playing) {
        if (forceReschedule || Math.abs(transport.time() - plan.targetTime) > 0.015) {
          player.seek(plan.targetTime);
        }
        player.start(plan.leadSec);
      } else {
        var predictedAtLead = transport.time() + plan.leadSec;
        var drift = plan.targetTime - predictedAtLead;
        if (forceReschedule) {
          player.seek(plan.targetTime, plan.leadSec);
        } else if (cmd.action === 'seek') {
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
      var bpmChanged = false;
      if (typeof cmd.bpm === 'number' && isFinite(cmd.bpm) && cmd.bpm > 0) {
        bpmChanged = applySongTempo(cmd.bpm).changed;
      }
      var transposeChanged = false;
      if (typeof cmd.transpose === 'number' && isFinite(cmd.transpose)) {
        transposeChanged = applySongTranspose(cmd.transpose).changed;
      }
      var needReschedule = bpmChanged || transposeChanged;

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
        if (needReschedule || Math.abs(transport.time() - pausedTarget) > 0.06) {
          player.seek(pausedTarget);
        }
        showHostClientBanner();
        return;
      }

      if (isClientMuted()) {
        applyPlayingPlan(computeTargetAndLead(), needReschedule);
      } else {
        startKeepAliveAudio();
        if (ctx.state === 'running') {
          applyPlayingPlan(computeTargetAndLead(), needReschedule);
        } else {
          ensureAudioRunning(80).then(function () {
            if (!player || !ready || myCmdSeq !== playbackCmdSeq) return;
            isApplyingRemoteSync = true;
            try {
              applyPlayingPlan(computeTargetAndLead(), needReschedule);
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
      var prevRole = syncRole;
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
      if (ready && song && player && transport && prevRole === 'client' && syncRole !== 'client') {
        var ownBpm = loadSavedHymnBpm(book, hymnNo) || baseBpm;
        if (ownBpm > 0) {
          var ownRes = applySongTempo(ownBpm);
          if (ownRes.changed) {
            player.seek(ownRes.newTime);
          }
        }
      }
      if (ready && song && transport && syncRole === 'host' && prevRole !== 'host') {
        setTimeout(function () {
          if (syncRole === 'host' && ready && song && transport) {
            emitHostSync('sync', !!transport.playing, transport.time());
          }
        }, 50);
      }
      showHostClientBanner();
    } else if (d.command === 'set-jp-lyric') {
      applyJpLyricState(!!d.show, false);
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

    $('#title').textContent = score.title;
    $('#headTitle').textContent = (BOOK_NAMES[book] || '詩歌') + ' ' + hymnNo;
    document.title = (BOOK_NAMES[book] || '詩歌') + ' ' + hymnNo + ' · ' + score.title;
    baseKeyRaw = score.key || 'C';
    currentTranspose = 0;
    ensureSongBasePitch(song);
    updateKeyUI();
    $('#metaTime').textContent = score.time;
    baseBpm = Math.round(Number(score.bpm) || 76);
    currentBpm = baseBpm;
    ensureSongBaseTiming(song);
    updateTempoUI();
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
    if (syncRole !== 'client') {
      var savedBpm = loadSavedHymnBpm(book, hymnNo);
      if (savedBpm > 0) {
        applySongTempo(savedBpm);
      }
    }
    updateTempoUI();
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
          window.parent.postMessage({
            type: 'hymn-karaoke-ready',
            book: Number(book),
            hymn: Number(hymnNo),
            bpm: currentBpm,
            transpose: currentTranspose
          }, '*');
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


  function bindTempoHoldButton(btn, delta) {
    if (!btn) return;
    var delayTimer = null;
    var repeatTimer = null;
    var holding = false;
    var startBpm = 0;
    var pendingBpm = 0;

    function stopHold(shouldCommit) {
      if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
      if (repeatTimer) { clearTimeout(repeatTimer); repeatTimer = null; }
      if (!holding) return;
      holding = false;
      var targetBpm = pendingBpm;
      var origBpm = startBpm;
      pendingBpm = 0;
      startBpm = 0;
      if (shouldCommit && targetBpm > 0 && targetBpm !== origBpm) {
        changeTempo(targetBpm);
      } else {
        updateTempoUI();
      }
    }

    function previewBpm(nextBpm) {
      pendingBpm = clampBpm(nextBpm);
      var isMod = baseBpm > 0 && pendingBpm !== baseBpm;
      var metaBpm = $('#metaBpm');
      if (metaBpm) {
        metaBpm.textContent = '\u2669 = ' + pendingBpm;
        metaBpm.classList.toggle('is-modified', isMod);
      }
      var bpmReset = $('#bpmReset');
      if (bpmReset) {
        bpmReset.textContent = '\u2669 ' + pendingBpm;
      }
      var tempoCtrl = bpmReset && bpmReset.parentElement;
      if (tempoCtrl && tempoCtrl.classList) {
        tempoCtrl.classList.toggle('is-modified', isMod);
      }
    }

    function scheduleNextRepeat(count) {
      var interval = count < 10 ? 90 : (count < 25 ? 55 : 35);
      repeatTimer = setTimeout(function () {
        if (!holding) return;
        previewBpm(pendingBpm + delta);
        scheduleNextRepeat(count + 1);
      }, interval);
    }

    btn.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    btn.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (!song || !ready || !player || !transport) return;
      e.preventDefault();
      stopHold(false);
      holding = true;
      startBpm = currentBpm || baseBpm || 76;
      if (btn.setPointerCapture) {
        try { btn.setPointerCapture(e.pointerId); } catch (err) {}
      }
      previewBpm(startBpm + delta);
      delayTimer = setTimeout(function () {
        if (!holding) return;
        scheduleNextRepeat(0);
      }, 380);
    });
    btn.addEventListener('pointerup', function () { stopHold(true); });
    btn.addEventListener('pointercancel', function () { stopHold(true); });
    btn.addEventListener('lostpointercapture', function () { stopHold(true); });
    btn.addEventListener('click', function (e) {
      if (e.detail === 0) {
        changeTempo((currentBpm || baseBpm || 76) + delta);
      }
    });
    window.addEventListener('blur', function () { stopHold(true); });
  }

  bindTempoHoldButton($('#bpmDown'), -BPM_STEP);
  bindTempoHoldButton($('#bpmUp'), BPM_STEP);
  var bpmResetBtn = $('#bpmReset');
  if (bpmResetBtn) bpmResetBtn.addEventListener('click', function () {
    if (baseBpm > 0) changeTempo(baseBpm);
  });
  var metaBpmBtn = $('#metaBpm');
  if (metaBpmBtn) metaBpmBtn.addEventListener('click', function () {
    if (baseBpm > 0) changeTempo(baseBpm);
  });

  var keyDownBtn = $('#keyDown');
  if (keyDownBtn) keyDownBtn.addEventListener('click', function () {
    changeTranspose(currentTranspose - 1);
  });
  var keyUpBtn = $('#keyUp');
  if (keyUpBtn) keyUpBtn.addEventListener('click', function () {
    changeTranspose(currentTranspose + 1);
  });
  var keyResetBtn = $('#keyReset');
  if (keyResetBtn) keyResetBtn.addEventListener('click', function () {
    changeTranspose(0);
  });
  var metaKeyBtn = $('#metaKey');
  if (metaKeyBtn) metaKeyBtn.addEventListener('click', function () {
    changeTranspose(0);
  });

  var jpLyricBtn = $('#jpLyricBtn');
  if (jpLyricBtn) {
    updateJpLyricBtnUI();
    jpLyricBtn.addEventListener('click', function () {
      applyJpLyricState(!jpLyricOn, true);
    });
  }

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
