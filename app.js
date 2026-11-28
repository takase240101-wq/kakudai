(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const video = $('video');
  const canvas = $('view');
  const slider = $('zoom');
  const badge = $('badge');
  const frozenBadge = $('frozenBadge');
  const message = $('message');
  const messageText = $('messageText');
  const startBtn = $('startBtn');
  const lightBtn = $('lightBtn');
  const freezeBtn = $('freezeBtn');
  const colorBtn = $('colorBtn');

  const MIN_ZOOM = 1;
  const MAX_ZOOM = 10;
  const MODES = ['ふつう', '反転', '白黒', '黄色'];

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // ---- 設定の保存（使えない環境でも動くようにする） ----
  const store = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem('kakudai.' + key);
        return v === null ? fallback : JSON.parse(v);
      } catch (e) {
        return fallback;
      }
    },
    set(key, value) {
      try { localStorage.setItem('kakudai.' + key, JSON.stringify(value)); } catch (e) { /* 無視 */ }
    },
  };

  const state = {
    zoom: clamp(Number(store.get('zoom', 2)) || 2, MIN_ZOOM, MAX_ZOOM),
    mode: clamp(Number(store.get('mode', 0)) | 0, 0, MODES.length - 1),
    frozen: false,
    panX: 0,
    panY: 0,
    torch: false,
  };

  // ---- カメラ関連 ----
  let stream = null;
  let track = null;
  let caps = {};
  let hwApplied = 1; // カメラ側で実際にかかっているズーム
  let hwBusy = false;
  let hwDirty = false;
  let started = false;
  let wakeLock = null;
  let hasFrame = false;

  // ---- WebGL ----
  const gl = canvas.getContext('webgl', { antialias: false, alpha: false, preserveDrawingBuffer: false });
  if (!gl) {
    showMessage('この端末では表示できません。\niPhoneの「Safari」で開いてください。', false);
    return;
  }

  const VS = `
    attribute vec2 a_pos;
    varying vec2 v_uv;
    void main() {
      v_uv = vec2((a_pos.x + 1.0) * 0.5, (1.0 - a_pos.y) * 0.5);
      gl_Position = vec4(a_pos, 0.0, 1.0);
    }`;

  // 白黒・黄色モードは周りの明るさと比べて二値化するので、暗い場所でも字が潰れにくい
  const FS = `
    precision mediump float;
    varying vec2 v_uv;
    uniform sampler2D u_tex;
    uniform vec2 u_cover;
    uniform float u_zoom;
    uniform vec2 u_pan;
    uniform float u_aspect;
    uniform int u_mode;

    vec2 toTex(vec2 s) {
      return (s - 0.5) * u_cover / u_zoom + 0.5 + u_pan;
    }
    float lum(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }

    void main() {
      vec3 c = texture2D(u_tex, toTex(v_uv)).rgb;
      if (u_mode == 1) {
        c = 1.0 - c;
      } else if (u_mode >= 2) {
        float l = lum(c);
        float sum = 0.0;
        for (int i = 0; i < 12; i++) {
          float a = float(i) * 0.5235988;
          float r = (i < 6) ? 0.035 : 0.07;
          vec2 o = vec2(cos(a), sin(a) * u_aspect) * r;
          sum += lum(texture2D(u_tex, toTex(v_uv + o)).rgb);
        }
        float mean = sum / 12.0;
        float g = clamp((l - mean + 0.06) * 10.0 + 0.5, 0.0, 1.0);
        if (u_mode == 2) {
          c = vec3(g);
        } else {
          c = vec3(1.0, 0.88, 0.0) * (1.0 - g);
        }
      }
      gl_FragColor = vec4(c, 1.0);
    }`;

  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }
  const prog = gl.createProgram();
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  gl.useProgram(prog);

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const aPos = gl.getAttribLocation(prog, 'a_pos');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  const U = {
    tex: gl.getUniformLocation(prog, 'u_tex'),
    cover: gl.getUniformLocation(prog, 'u_cover'),
    zoom: gl.getUniformLocation(prog, 'u_zoom'),
    pan: gl.getUniformLocation(prog, 'u_pan'),
    aspect: gl.getUniformLocation(prog, 'u_aspect'),
    mode: gl.getUniformLocation(prog, 'u_mode'),
  };
  gl.uniform1i(U.tex, 0);

  // ---- 描画 ----
  function resizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(canvas.clientWidth * dpr);
    const h = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
  }

  // 画面いっぱいに映すとき、映像のうち見えている割合
  function cover() {
    const vw = video.videoWidth || 1;
    const vh = video.videoHeight || 1;
    const va = vw / vh;
    const ca = (canvas.width || 1) / (canvas.height || 1);
    return va > ca ? [ca / va, 1] : [1, va / ca];
  }

  // カメラのズームで足りない分を画面上で拡大する
  function digitalZoom() {
    return Math.max(1, state.zoom / hwApplied);
  }

  function clampPan() {
    const [cx, cy] = cover();
    const z = digitalZoom();
    const mx = Math.max(0, 0.5 - cx / (2 * z));
    const my = Math.max(0, 0.5 - cy / (2 * z));
    state.panX = clamp(state.panX, -mx, mx);
    state.panY = clamp(state.panY, -my, my);
  }

  function frame() {
    resizeCanvas();
    gl.viewport(0, 0, canvas.width, canvas.height);
    if (!state.frozen && video.readyState >= 2 && video.videoWidth > 0) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      hasFrame = true;
    }
    if (hasFrame) {
      clampPan();
      const [cx, cy] = cover();
      gl.uniform2f(U.cover, cx, cy);
      gl.uniform1f(U.zoom, digitalZoom());
      gl.uniform2f(U.pan, state.panX, state.panY);
      gl.uniform1f(U.aspect, canvas.width / canvas.height);
      gl.uniform1i(U.mode, state.mode);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } else {
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    requestAnimationFrame(frame);
  }

  // ---- カメラのズーム・ライトを反映（同時に何度も呼ばないよう順番に処理） ----
  function hwZoomTarget() {
    return clamp(state.zoom, Math.max(caps.zoom.min, 1), Math.min(caps.zoom.max, MAX_ZOOM));
  }

  async function applyOne(c) {
    await track.applyConstraints({ advanced: [c] });
    if ('zoom' in c) hwApplied = c.zoom;
  }

  async function syncHw() {
    hwDirty = true;
    if (hwBusy || !track) return;
    hwBusy = true;
    while (hwDirty && track) {
      hwDirty = false;
      const c = {};
      if (caps.zoom && !state.frozen) c.zoom = hwZoomTarget();
      if (caps.torch) c.torch = state.torch;
      if (!Object.keys(c).length) break;
      try {
        await applyOne(c);
      } catch (e) {
        // まとめて失敗したら、1つずつ試して使えない機能を外す
        for (const key of Object.keys(c)) {
          try {
            await applyOne({ [key]: c[key] });
          } catch (e2) {
            if (key === 'zoom') { caps.zoom = null; hwApplied = 1; }
            if (key === 'torch') { caps.torch = false; state.torch = false; updateButtons(); }
          }
        }
      }
    }
    hwBusy = false;
  }

  // ---- 画面の表示を更新 ----
  function updateBadge() {
    badge.textContent = state.zoom.toFixed(1) + '倍';
  }

  function updateButtons() {
    lightBtn.hidden = !caps.torch;
    lightBtn.classList.toggle('on', state.torch);
    lightBtn.querySelector('.label').textContent = state.torch ? 'ライト 消す' : 'ライト';

    freezeBtn.classList.toggle('on', state.frozen);
    freezeBtn.querySelector('.icon').textContent = state.frozen ? '▶️' : '⏸️';
    freezeBtn.querySelector('.label').textContent = state.frozen ? '動かす' : '止める';
    frozenBadge.hidden = !state.frozen;

    colorBtn.classList.toggle('on', state.mode !== 0);
    colorBtn.querySelector('.label').textContent = MODES[state.mode];
  }

  function setZoom(z) {
    state.zoom = clamp(Math.round(z * 10) / 10, MIN_ZOOM, MAX_ZOOM);
    slider.value = String(state.zoom);
    updateBadge();
    store.set('zoom', state.zoom);
    if (caps.zoom && !state.frozen) syncHw();
  }

  // ---- メッセージ ----
  function showMessage(text, withButton = true) {
    messageText.textContent = text;
    startBtn.hidden = !withButton;
    message.hidden = false;
  }
  function hideMessage() {
    message.hidden = true;
  }

  // ---- カメラの開始・停止 ----
  async function startCamera() {
    hideMessage();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showMessage('このままではカメラが使えません。\n\niPhoneの「Safari」で開いてください。', false);
      return;
    }
    stopCamera();
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
      });
    } catch (e) {
      if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) {
        showMessage('カメラが許可されていません。\n\n「設定」→「Safari」→「カメラ」を\n「許可」にしてから\n下のボタンを押してください。');
      } else {
        showMessage('カメラを起動できませんでした。\n\n他のアプリを閉じてから\n下のボタンを押してください。');
      }
      return;
    }

    started = true;
    track = stream.getVideoTracks()[0];
    video.srcObject = stream;
    try { await video.play(); } catch (e) { /* 自動再生は muted なので通常は成功する */ }

    caps = (track.getCapabilities && track.getCapabilities()) || {};
    if (!(caps.zoom && caps.zoom.max > 1)) caps.zoom = null;
    caps.torch = !!caps.torch;
    const settings = (track.getSettings && track.getSettings()) || {};
    hwApplied = caps.zoom && settings.zoom ? settings.zoom : 1;
    state.torch = false;

    track.addEventListener('ended', () => {
      if (document.visibilityState === 'visible') {
        showMessage('カメラが止まりました。\n\n下のボタンを押すと\nもう一度使えます。');
      }
    });

    updateButtons();
    syncHw();
    requestWakeLock();
  }

  function stopCamera() {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    track = null;
    hwApplied = 1;
    state.torch = false;
  }

  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch (e) { /* 画面を点けたままにできなくても使える */ }
  }

  // ---- ボタン ----
  slider.addEventListener('input', () => setZoom(Number(slider.value)));
  $('zoomIn').addEventListener('click', () => setZoom(state.zoom + 0.5));
  $('zoomOut').addEventListener('click', () => setZoom(state.zoom - 0.5));

  lightBtn.addEventListener('click', () => {
    state.torch = !state.torch;
    updateButtons();
    syncHw();
  });

  freezeBtn.addEventListener('click', () => {
    state.frozen = !state.frozen;
    if (!state.frozen) {
      state.panX = 0;
      state.panY = 0;
      syncHw();
    }
    updateButtons();
  });

  colorBtn.addEventListener('click', () => {
    state.mode = (state.mode + 1) % MODES.length;
    store.set('mode', state.mode);
    updateButtons();
  });

  startBtn.addEventListener('click', startCamera);

  // ---- 指の操作：2本指で拡大、止めている時は1本指で移動、タップでピント合わせ ----
  const pointers = new Map();
  let pinch = null;
  let pan = null;
  let tap = null;

  const pinchDist = () => {
    const [a, b] = [...pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y) || 1;
  };

  canvas.addEventListener('pointerdown', (e) => {
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* 無視 */ }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      pinch = { dist: pinchDist(), zoom: state.zoom };
      pan = null;
      tap = null;
    } else if (pointers.size === 1) {
      tap = { x: e.clientX, y: e.clientY, t: Date.now() };
      pan = { x: e.clientX, y: e.clientY, px: state.panX, py: state.panY };
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size >= 2 && pinch) {
      setZoom(pinch.zoom * (pinchDist() / pinch.dist));
    } else if (pointers.size === 1 && pan) {
      const dx = e.clientX - pan.x;
      const dy = e.clientY - pan.y;
      if (tap && Math.hypot(dx, dy) > 12) tap = null;
      if (state.frozen) {
        const [cx, cy] = cover();
        const z = digitalZoom();
        state.panX = pan.px - (dx / canvas.clientWidth) * (cx / z);
        state.panY = pan.py - (dy / canvas.clientHeight) * (cy / z);
        clampPan();
      }
    }
  });

  const endPointer = (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 1) {
      const p = [...pointers.values()][0];
      pan = { x: p.x, y: p.y, px: state.panX, py: state.panY };
    } else if (pointers.size === 0) {
      pan = null;
      if (tap && Date.now() - tap.t < 350) refocus();
      tap = null;
    }
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  function refocus() {
    if (!track || state.frozen) return;
    const modes = caps.focusMode || [];
    if (modes.includes('continuous')) {
      track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
    }
  }

  // Safariのページ拡大を止める（画面全体が拡大されて操作できなくなるのを防ぐ）
  ['gesturestart', 'gesturechange', 'gestureend'].forEach((name) =>
    document.addEventListener(name, (e) => e.preventDefault(), { passive: false })
  );
  document.addEventListener('dblclick', (e) => e.preventDefault(), { passive: false });

  // ---- 他のアプリに切り替えた時はカメラを止め、戻ったら再開 ----
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (started) stopCamera();
    } else if (started) {
      startCamera();
    }
  });

  // ---- オフライン対応 ----
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  // ---- 開始 ----
  slider.value = String(state.zoom);
  updateBadge();
  updateButtons();
  requestAnimationFrame(frame);
  startCamera();
})();
