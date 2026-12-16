/* ------------------------------------------------------------
   Video en caracteres — convierte cada fotograma en arte ASCII.

   Cómo funciona, en corto:
   1. El video se reduce a una cuadrícula de (columnas × filas) píxeles.
      Cada píxel de esa cuadrícula pasa a ser un carácter.
   2. Se ajusta la luz de cada fotograma (niveles automáticos), se calculan
      los bordes (Sobel) y se elige un carácter según el brillo.
   3. Los caracteres blancos se dibujan desde un atlas de glifos
      (drawImage, muy rápido) y el color se aplica con una capa "multiply".
   ------------------------------------------------------------ */

(() => {
  'use strict';

  /* ===== Constantes ===== */

  const FONT = 'ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace';
  const MAX_CELLS = 70000;        // límite de caracteres por fotograma (rendimiento)
  const INTRO_MS = 4200;          // duración de la animación de aparición
  const HEAD = 0.09;              // ancho del frente brillante de la aparición
  const TRAIL = 0.12;             // estela detrás del frente
  const EDGE_CHARS = '|/-\\';
  const SCRAMBLE = '0123456789ABCDEF@#$%&*+<>/=?';

  // Rampas de caracteres: de menos tinta (izquierda) a más tinta (derecha)
  const CHARSETS = {
    mixto:    ' .-+*1CA0B&%$#@',
    numeros:  ' .:17+3569028@',
    letras:   ' .:ilucoeCAEBGMW',
    simbolos: ' .,:;+=*#%&$@',
    clasico:  ' .\'`^",:;Il!i><~+_-?][}{1)(|/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$'
  };

  const TINTS = {
    green: [46, 255, 120],
    white: [232, 244, 238],
    cyan:  [70, 226, 255],
    amber: [255, 176, 46]
  };

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ===== Elementos ===== */

  const $ = (id) => document.getElementById(id);
  const stage = $('stage'), frame = $('frame');
  const cvs = $('ascii'), bloom = $('bloom'), video = $('video');
  const fileInput = $('file'), statusEl = $('status'), panel = $('panel');
  const playBtn = $('playBtn'), restartBtn = $('restartBtn'), muteBtn = $('muteBtn');
  const seek = $('seek'), volume = $('volume');
  const timeEl = $('time'), durEl = $('duration');
  const settingsBtn = $('settingsBtn');

  const ctx = cvs.getContext('2d', { alpha: false });
  const bctx = bloom.getContext('2d');
  const sample = document.createElement('canvas');
  const sctx = sample.getContext('2d', { willReadFrequently: true });
  const colorCv = document.createElement('canvas');
  const cctx = colorCv.getContext('2d');
  const atlas = document.createElement('canvas');
  const mctx = document.createElement('canvas').getContext('2d');

  /* ===== Estado ===== */

  const settings = {
    size: 11,
    density: 55,
    contrast: 120,
    edges: 35,
    color: 'green',
    charset: 'mixto',
    glow: true,
    intro: !reduceMotion
  };

  let hasVideo = false;
  let objectUrl = null;
  let L = null;                       // medidas de la cuadrícula actual
  let glyphs = [], NR = 0, NS = 0;    // glifos del atlas
  let idx, lumRaw, prevLum, lv, reveal, synthBuf;
  let colorImage, bloomImage;
  let dirty = true;
  let resetLevels = true, resetPrev = true;
  let loLevel = 0, hiLevel = 1;
  let lastT = -1;
  let introActive = false, introStart = 0;
  let seeking = false;
  let lastShownSec = -1;

  /* ===== Utilidades ===== */

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
  const smoothstep = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };

  function fmt(s) {
    if (!isFinite(s)) return '0:00';
    s = Math.max(0, Math.floor(s));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    const mm = h ? String(m).padStart(2, '0') : String(m);
    return (h ? h + ':' : '') + mm + ':' + String(r).padStart(2, '0');
  }

  let statusTimer = 0;
  function say(msg, isError, ms) {
    clearTimeout(statusTimer);
    statusEl.textContent = msg;
    statusEl.classList.toggle('error', !!isError);
    if (msg) statusTimer = setTimeout(() => { statusEl.textContent = ''; }, ms || 5000);
  }

  function srcAspect() {
    return hasVideo && video.videoWidth ? video.videoWidth / video.videoHeight : 16 / 9;
  }

  /* ===== Cuadrícula y atlas de glifos ===== */

  function layout() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const sw = stage.clientWidth, sh = stage.clientHeight;
    if (!sw || !sh) return;

    const ar = srcAspect();
    const dispW = Math.min(sw, sh * ar);
    const dispH = dispW / ar;

    let fs = settings.size, cwPx, chPx, cols, rows;
    for (let n = 0; n < 16; n++) {
      mctx.font = `700 ${fs * dpr}px ${FONT}`;
      cwPx = Math.max(2, Math.round(mctx.measureText('M').width));
      chPx = Math.max(3, Math.round(fs * dpr));
      cols = Math.max(8, Math.floor((dispW * dpr) / cwPx));
      rows = Math.max(4, Math.floor((dispH * dpr) / chPx));
      if (cols * rows <= MAX_CELLS) break;
      fs *= 1.1;                              // demasiados caracteres: agranda un poco
    }

    L = { cols, rows, cwPx, chPx, dpr, fs };
    const W = cols * cwPx, H = rows * chPx;

    cvs.width = W; cvs.height = H;
    frame.style.width = (W / dpr) + 'px';
    frame.style.height = (H / dpr) + 'px';
    sample.width = colorCv.width = bloom.width = cols;
    sample.height = colorCv.height = bloom.height = rows;
    bloom.style.filter = `blur(${Math.max(4, fs * 0.85)}px) brightness(1.5)`;

    const n = cols * rows;
    idx = new Uint8Array(n);
    lumRaw = new Float32Array(n);
    prevLum = new Float32Array(n);
    lv = new Float32Array(n);
    synthBuf = new Uint8ClampedArray(n * 4);
    colorImage = new ImageData(cols, rows);
    bloomImage = new ImageData(cols, rows);
    for (let i = 3; i < n * 4; i += 4) { colorImage.data[i] = 255; bloomImage.data[i] = 255; }

    // Umbral de aparición de cada carácter: columnas al azar + barrido vertical + ruido
    const colRand = new Float32Array(cols);
    for (let c = 0; c < cols; c++) colRand[c] = Math.random();
    reveal = new Float32Array(n);
    for (let y = 0, i = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++, i++) {
        reveal[i] = 0.42 * colRand[x] + 0.38 * (y / rows) + 0.20 * Math.random();
      }
    }

    buildAtlas();
    resetPrev = true;
    resetLevels = true;
    dirty = true;
  }

  function buildAtlas() {
    const ramp = Array.from(new Set(CHARSETS[settings.charset]));
    if (ramp[0] !== ' ') ramp.unshift(' ');
    glyphs = ramp.concat(Array.from(EDGE_CHARS), Array.from(SCRAMBLE));
    NR = ramp.length;
    NS = SCRAMBLE.length;

    atlas.width = glyphs.length * L.cwPx;
    atlas.height = L.chPx;
    const a = atlas.getContext('2d');
    a.font = `700 ${L.fs * L.dpr}px ${FONT}`;
    a.textAlign = 'center';
    a.textBaseline = 'middle';
    a.fillStyle = '#fff';
    glyphs.forEach((g, i) => {
      if (g !== ' ') a.fillText(g, (i + 0.5) * L.cwPx, L.chPx * 0.54);
    });
  }

  /* ===== Fuente de imagen sin video (demo inicial) ===== */

  function synth(t) {
    const { cols, rows, cwPx, chPx } = L;
    const W = cols * cwPx, H = rows * chPx, half = H / 2;
    const d = synthBuf;
    for (let y = 0, i = 0; y < rows; y++) {
      const Y = ((y + 0.5) * chPx - half) / half;
      for (let x = 0; x < cols; x++, i += 4) {
        const X = ((x + 0.5) * cwPx - W / 2) / half;
        const r = Math.hypot(X, Y);
        const orb = 1 - smoothstep(0.5, 0.56, r);
        const z = Math.sqrt(Math.max(0, 1 - (r / 0.55) * (r / 0.55)));
        const light = 0.22 + 0.78 * clamp01(z * 0.75 - X * 0.3 - Y * 0.4 + 0.1);
        const ring = (0.5 + 0.5 * Math.sin(r * 17 - t * 2.4)) * Math.exp(-r * 1.9) * 0.6 * (1 - orb);
        const v = clamp01(orb * light + ring);
        d[i] = v * 90; d[i + 1] = v * 255; d[i + 2] = v * 170; d[i + 3] = 255;
      }
    }
    return d;
  }

  /* ===== Animación de aparición ===== */

  function startIntro(force) {
    if (!settings.intro && !force) { introActive = false; return; }
    introActive = true;
    introStart = performance.now();
    dirty = true;
  }

  /* ===== Render de cada fotograma ===== */

  function render(now) {
    const { cols, rows, cwPx, chPx } = L;
    const n = cols * rows;

    /* 1. Obtener píxeles de la fuente */
    let px;
    if (hasVideo) {
      if (video.readyState < 2) return false;
      sctx.imageSmoothingQuality = 'high';
      sctx.drawImage(video, 0, 0, cols, rows);
      px = sctx.getImageData(0, 0, cols, rows).data;
    } else {
      px = synth(now / 1000);
    }

    /* 2. Luminancia + histograma para niveles automáticos */
    const hist = new Uint32Array(128);
    const smooth = resetPrev ? 0 : 0.25;
    for (let i = 0, o = 0; i < n; i++, o += 4) {
      let l = (0.2126 * px[o] + 0.7152 * px[o + 1] + 0.0722 * px[o + 2]) / 255;
      l = l * (1 - smooth) + prevLum[i] * smooth;     // suaviza parpadeos
      prevLum[i] = l;
      lumRaw[i] = l;
      hist[(l * 127) | 0]++;
    }
    resetPrev = false;

    let acc = 0, lo = 0, hi = 1, gotLo = false;
    for (let b = 0; b < 128; b++) {
      acc += hist[b];
      if (!gotLo && acc >= n * 0.02) { lo = b / 127; gotLo = true; }
      if (acc >= n * 0.98) { hi = b / 127; break; }
    }
    if (hi - lo < 0.15) { const mid = (hi + lo) / 2; lo = mid - 0.075; hi = mid + 0.075; }
    if (resetLevels) { loLevel = lo; hiLevel = hi; resetLevels = false; }
    else { loLevel += (lo - loLevel) * 0.12; hiLevel += (hi - hiLevel) * 0.12; }
    const range = Math.max(0.15, hiLevel - loLevel);

    /* 3. Niveles + contraste */
    const contrast = settings.contrast / 100;
    for (let i = 0; i < n; i++) {
      let l = (lumRaw[i] - loLevel) / range;
      l = clamp01(l);
      lv[i] = clamp01((l - 0.5) * contrast + 0.5);
    }

    /* 4. Elegir carácter y color por celda */
    const gamma = 1.9 - (settings.density / 100) * 1.4;
    const edgeK = settings.edges / 100;
    const edgeThr = 0.5 - 0.35 * edgeK;
    const aspect = cwPx / chPx;
    const orig = settings.color === 'original';
    const tint = TINTS[settings.color] || TINTS.green;

    let tIntro = 99;
    if (introActive) {
      const p = (now - introStart) / INTRO_MS;
      if (p >= 1) { introActive = false; }
      else { tIntro = p * p * (3 - 2 * p) * (1 + HEAD + TRAIL + 0.02); }
    }
    const tick = (now / 70) | 0;

    const cd = colorImage.data, bd = bloomImage.data;

    for (let y = 0, i = 0; y < rows; y++) {
      const interior = y > 0 && y < rows - 1;
      for (let x = 0; x < cols; x++, i++) {
        let l = lv[i];
        let edgeDir = -1;

        if (edgeK > 0 && interior && x > 0 && x < cols - 1) {
          const gx = (lv[i - cols + 1] + 2 * lv[i + 1] + lv[i + cols + 1]) -
                     (lv[i - cols - 1] + 2 * lv[i - 1] + lv[i + cols - 1]);
          const gy = ((lv[i + cols - 1] + 2 * lv[i + cols] + lv[i + cols + 1]) -
                      (lv[i - cols - 1] + 2 * lv[i - cols] + lv[i - cols + 1])) * aspect;
          const m = Math.hypot(gx, gy) * 0.25;
          l = Math.min(1, l + m * edgeK * 1.4);
          if (m > edgeThr && lv[i] > 0.1) {
            const ax = Math.abs(gx), ay = Math.abs(gy);
            edgeDir = ay < 0.4142 * ax ? 0 : ay > 2.4142 * ax ? 2 : (gx * gy > 0 ? 1 : 3);
          }
        }

        l = Math.pow(l, gamma);
        let gi = edgeDir >= 0 ? NR + edgeDir : Math.round(l * (NR - 1));

        let cr, cg, cb;
        if (orig) {
          const o = i * 4, R = px[o], G = px[o + 1], B = px[o + 2];
          const y0 = lumRaw[i] * 255;
          let gain = (lv[i] + 0.25) / (lumRaw[i] + 0.25);
          gain = gain < 0.7 ? 0.7 : gain > 2.2 ? 2.2 : gain;
          cr = clamp255((y0 + (R - y0) * 1.35) * gain);
          cg = clamp255((y0 + (G - y0) * 1.35) * gain);
          cb = clamp255((y0 + (B - y0) * 1.35) * gain);
        } else {
          const f = 0.4 + 0.6 * l;
          cr = tint[0] * f; cg = tint[1] * f; cb = tint[2] * f;
        }

        /* Aparición: los caracteres caen en columnas y se asientan en su sitio */
        if (tIntro < 90) {
          const d = tIntro - reveal[i];
          if (d < 0) {
            gi = 0;
          } else if (d < HEAD) {
            const keep = gi > 0 || (((i * 2654435761) >>> 0) % 3 === 0);
            if (keep) {
              gi = NR + 4 + (((i * 7 + tick) * 13) % NS);
              cr = cr * 0.3 + 178; cg = cg * 0.3 + 178; cb = cb * 0.3 + 178;
            } else {
              gi = 0;
            }
          } else if (d < HEAD + TRAIL) {
            const k = 0.55 * (1 - (d - HEAD) / TRAIL);
            cr += (255 - cr) * k; cg += (255 - cg) * k; cb += (255 - cb) * k;
          }
        }

        idx[i] = gi;
        const o = i * 4;
        if (gi > 0) {
          cd[o] = cr; cd[o + 1] = cg; cd[o + 2] = cb;
          const dn = 0.3 + 0.7 * l;
          bd[o] = cr * dn; bd[o + 1] = cg * dn; bd[o + 2] = cb * dn;
        } else {
          cd[o] = cd[o + 1] = cd[o + 2] = 0;
          bd[o] = bd[o + 1] = bd[o + 2] = 0;
        }
      }
    }

    /* 5. Dibujar: glifos blancos del atlas × capa de color */
    const W = cols * cwPx, H = rows * chPx;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);
    for (let y = 0, i = 0; y < rows; y++) {
      const dy = y * chPx;
      for (let x = 0; x < cols; x++, i++) {
        const g = idx[i];
        if (g) ctx.drawImage(atlas, g * cwPx, 0, cwPx, chPx, x * cwPx, dy, cwPx, chPx);
      }
    }
    cctx.putImageData(colorImage, 0, 0);
    ctx.globalCompositeOperation = 'multiply';
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(colorCv, 0, 0, cols, rows, 0, 0, W, H);
    ctx.globalCompositeOperation = 'source-over';

    if (settings.glow) bctx.putImageData(bloomImage, 0, 0);
    return true;
  }

  /* ===== Bucle principal (sincronizado con el video) ===== */

  function loop(now) {
    requestAnimationFrame(loop);
    if (!L) return;

    const playing = hasVideo && !video.paused && !video.ended;
    const t = hasVideo ? video.currentTime : now / 1000;
    const needs = dirty || introActive || !hasVideo || playing || t !== lastT;

    if (needs) {
      if (render(now)) { dirty = false; lastT = t; }
    }
    if (hasVideo) updateTimeline();
  }

  function updateTimeline() {
    const d = video.duration;
    if (!seeking && isFinite(d) && d > 0) seek.value = String((video.currentTime / d) * 1000);
    const s = Math.floor(video.currentTime);
    if (s !== lastShownSec) {
      lastShownSec = s;
      timeEl.textContent = fmt(video.currentTime);
    }
  }

  /* ===== Cargar video ===== */

  function loadFile(file) {
    if (!file) return;
    const looksVideo = /^video\//.test(file.type) || /\.(mp4|m4v|mov|webm|ogv)$/i.test(file.name);
    if (!looksVideo) { say('Ese archivo no es un video. Elige un MP4.', true); return; }

    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(file);
    video.src = objectUrl;
    video.volume = volume.value / 100;
    video.muted = muteBtn.dataset.state === 'off';
    video.load();
    say('Cargando ' + file.name + '…', false, 2500);

    const p = video.play();
    if (p && p.catch) p.catch(() => say('Pulsa reproducir para iniciar el video con audio.'));
  }

  video.addEventListener('loadedmetadata', () => {
    hasVideo = true;
    stage.classList.remove('is-empty');
    [playBtn, restartBtn, muteBtn, seek, volume].forEach((el) => { el.disabled = false; });
    durEl.textContent = fmt(video.duration);
    lastShownSec = -1;
    layout();
    startIntro();
  });

  video.addEventListener('error', () => {
    say('No se pudo leer este video. Prueba con un MP4 codificado en H.264.', true, 8000);
  });
  video.addEventListener('play', () => { playBtn.dataset.state = 'playing'; });
  video.addEventListener('pause', () => { playBtn.dataset.state = 'paused'; wake(); });
  video.addEventListener('ended', () => { playBtn.dataset.state = 'paused'; wake(); });
  video.addEventListener('seeked', () => { resetPrev = true; resetLevels = true; dirty = true; });

  /* ===== Controles de reproducción ===== */

  function togglePlay() {
    if (!hasVideo) return;
    if (video.ended) { restart(); return; }
    if (video.paused) video.play().catch(() => {}); else video.pause();
  }

  function restart() {
    if (hasVideo) {
      video.currentTime = 0;
      video.play().catch(() => {});
    }
    startIntro(true);
  }

  function toggleMute() {
    if (!hasVideo) return;
    video.muted = !video.muted;
    muteBtn.dataset.state = video.muted ? 'off' : 'on';
  }

  function toggleFullscreen() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) {
      (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    } else {
      const req = stage.requestFullscreen || stage.webkitRequestFullscreen;
      if (req) req.call(stage); else say('Este navegador no permite pantalla completa aquí.');
    }
  }

  playBtn.addEventListener('click', togglePlay);
  restartBtn.addEventListener('click', restart);
  muteBtn.addEventListener('click', toggleMute);
  $('fsBtn').addEventListener('click', toggleFullscreen);
  $('loadBtn').addEventListener('click', () => fileInput.click());
  $('welcomeLoad').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => { loadFile(fileInput.files[0]); fileInput.value = ''; });

  volume.addEventListener('input', () => {
    video.volume = volume.value / 100;
    if (video.muted && volume.value > 0) { video.muted = false; muteBtn.dataset.state = 'on'; }
  });

  seek.addEventListener('pointerdown', () => { seeking = true; });
  window.addEventListener('pointerup', () => { seeking = false; });
  seek.addEventListener('input', () => {
    if (isFinite(video.duration)) {
      video.currentTime = (seek.value / 1000) * video.duration;
      timeEl.textContent = fmt(video.currentTime);
    }
  });

  /* ===== Ajustes ===== */

  const outputs = {
    size: (v) => v + ' px',
    density: (v) => v + '%',
    contrast: (v) => v + '%',
    edges: (v) => v + '%'
  };

  panel.querySelectorAll('input[type="range"][data-key]').forEach((el) => {
    el.addEventListener('input', () => {
      const key = el.dataset.key;
      settings[key] = Number(el.value);
      const out = $('o-' + key);
      if (out) out.textContent = outputs[key](el.value);
      if (key === 'size') layout(); else dirty = true;
    });
  });

  panel.querySelectorAll('input[name="color"]').forEach((el) => {
    el.addEventListener('change', () => { if (el.checked) { settings.color = el.value; dirty = true; } });
  });

  $('charset').addEventListener('change', (e) => {
    settings.charset = e.target.value;
    buildAtlas();
    dirty = true;
  });

  $('glow').addEventListener('change', (e) => {
    settings.glow = e.target.checked;
    bloom.style.display = settings.glow ? '' : 'none';
    dirty = true;
  });

  $('introToggle').addEventListener('change', (e) => {
    settings.intro = e.target.checked;
    if (!settings.intro) { introActive = false; dirty = true; }
  });

  $('replayIntro').addEventListener('click', () => startIntro(true));

  if (!settings.intro) $('introToggle').checked = false;

  settingsBtn.addEventListener('click', () => {
    const open = panel.hidden;
    panel.hidden = !open;
    settingsBtn.setAttribute('aria-expanded', String(open));
  });

  /* ===== Arrastrar y soltar ===== */

  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    stage.classList.add('dragging');
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) stage.classList.remove('dragging');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    stage.classList.remove('dragging');
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) loadFile(f);
  });

  /* ===== Teclado ===== */

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = e.target && e.target.tagName;
    const key = e.key.toLowerCase();
    wake();

    if (e.key === ' ' || e.code === 'Space') {
      if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'INPUT') return;
      e.preventDefault(); togglePlay();
    } else if (key === 'r' && tag !== 'SELECT') {
      restart();
    } else if (key === 'f') {
      toggleFullscreen();
    } else if (key === 'm') {
      toggleMute();
    } else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && hasVideo && tag !== 'INPUT' && tag !== 'SELECT') {
      video.currentTime = Math.max(0, Math.min(video.duration || 0, video.currentTime + (e.key === 'ArrowRight' ? 5 : -5)));
    }
  });

  /* ===== Ocultar controles cuando no se usan ===== */

  let idleTimer = 0;
  function wake() {
    stage.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      const busy = hasVideo && !video.paused && !video.ended;
      if (busy) stage.classList.add('idle');
    }, 2800);
  }
  ['pointermove', 'pointerdown', 'touchstart'].forEach((ev) => stage.addEventListener(ev, wake, { passive: true }));

  /* ===== Tamaño de ventana ===== */

  let resizeQueued = false;
  new ResizeObserver(() => {
    if (resizeQueued) return;
    resizeQueued = true;
    requestAnimationFrame(() => { resizeQueued = false; layout(); });
  }).observe(stage);

  /* ===== Inicio ===== */

  layout();
  startIntro();
  requestAnimationFrame(loop);
})();