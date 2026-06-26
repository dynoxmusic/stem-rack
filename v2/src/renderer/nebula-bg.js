/**
 * Nebula-style live background — theme-colored aurora + interactive dot grid.
 */
(() => {
  const GRID_GAP = 16;
  const SPACE_GRID_GAP = 14;
  const DOT_R = 1;
  const INFLUENCE_R = 725;
  const MAX_PUSH = 28;
  const SMOOTH = 0.035;
  const NOISE_AMP = 6;
  const NOISE_SCALE = 0.04;
  const NOISE_TIME = 0.0008;
  const NEBULA_DOT_ALPHA = 0.38;
  const SPACE_DOT_ALPHA = 0.085;

  function spaceDotStyle() {
    const isDark = document.documentElement.dataset.theme === 'dark';
    if (isDark) return { baseRgb: [255, 255, 255], baseAlpha: SPACE_DOT_ALPHA };
    return { baseRgb: [20, 20, 40], baseAlpha: SPACE_DOT_ALPHA * 1.15 };
  }

  let gridMouse = null;
  let sharedRaf = null;
  let sharedOnResize = null;
  let sharedReduced = false;

  const state = {
    running: false,
    root: null,
    auroraCanvas: null,
    gridCanvas: null,
    aurora: null,
    grid: null,
    frozenPainted: false,
    opts: { aurora: true, dots: true },
    palette: null,
  };

  const spaceState = {
    running: false,
    canvas: null,
    grid: null,
    frozenPainted: false,
    opts: { dots: true },
  };

  let colorProbe;
  function cssColorToRgb(str, fallback = [0.45, 0.45, 0.48]) {
    if (!str) return fallback;
    if (!colorProbe) {
      colorProbe = document.createElement('span');
      colorProbe.style.display = 'none';
      document.documentElement.appendChild(colorProbe);
    }
    colorProbe.style.color = str;
    const m = getComputedStyle(colorProbe).color.match(/[\d.]+/g);
    if (!m || m.length < 3) return fallback;
    return [+m[0] / 255, +m[1] / 255, +m[2] / 255];
  }

  function readThemePalette() {
    const s = getComputedStyle(document.documentElement);
    const pick = (name) => s.getPropertyValue(name).trim();
    const accent = pick('--accent');
    const accent2 = pick('--accent-2') || accent;
    const connect = pick('--connect') || accent2;
    const accent3 = pick('--accent-3') || connect;
    const ink3 = pick('--ink-3');
    const base = cssColorToRgb(ink3, [0.38, 0.38, 0.42]);
    return {
      aurora: [
        cssColorToRgb(accent),
        cssColorToRgb(accent2),
        cssColorToRgb(connect),
        cssColorToRgb(accent3),
      ],
      baseRgb: base.map((v) => Math.round(v * 255)),
      glowA: cssColorToRgb(accent).map((v) => Math.round(v * 255)),
      glowB: cssColorToRgb(connect).map((v) => Math.round(v * 255)),
    };
  }

  function refreshTheme() {
    state.palette = readThemePalette();
    state.frozenPainted = false;
    spaceState.frozenPainted = false;
  }

  /* ---- Perlin ---- */
  const perm = new Uint8Array(512);
  (() => {
    const p = new Uint8Array(256);
    for (let i = 0; i < 256; i++) p[i] = i;
    for (let i = 255; i > 0; i--) {
      const n = ((i * 2654435761) >>> 0) % (i + 1);
      [p[i], p[n]] = [p[n], p[i]];
    }
    for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
  })();
  const grad2 = [[1, 1], [-1, 1], [1, -1], [-1, -1], [1, 0], [-1, 0], [0, 1], [0, -1]];
  function fade(t) { return t * t * t * (t * (t * 6 - 15) + 10); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function grad(hash, x, y) { const g = grad2[hash & 7]; return g[0] * x + g[1] * y; }
  function perlin2(x, y) {
    const xi = Math.floor(x) & 255;
    const yi = Math.floor(y) & 255;
    const xf = x - Math.floor(x);
    const yf = y - Math.floor(y);
    const u = fade(xf);
    const v = fade(yf);
    const aa = perm[perm[xi] + yi];
    const ab = perm[perm[xi] + yi + 1];
    const ba = perm[perm[xi + 1] + yi];
    const bb = perm[perm[xi + 1] + yi + 1];
    return lerp(
      lerp(grad(aa, xf, yf), grad(ba, xf - 1, yf), u),
      lerp(grad(ab, xf, yf - 1), grad(bb, xf - 1, yf - 1), u),
      v,
    );
  }

  /* ---- WebGL aurora ---- */
  const VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

  const FRAG = `
precision highp float;
varying vec2 vUv;
uniform vec2 uRes;
uniform float uTime;
uniform float uAmp;
uniform float uBright;
uniform vec3 uC1;
uniform vec3 uC2;
uniform vec3 uC3;
uniform vec3 uC4;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 5; i++) {
    v += a * noise(p);
    p = rot * p * 2.02;
    a *= 0.5;
  }
  return v;
}

void main() {
  vec2 uv = vUv;
  vec2 p = (uv - 0.5) * vec2(uRes.x / uRes.y, 1.0) * 1.35;
  float t = uTime;
  p += vec2(sin(t * 0.11) * 0.045, cos(t * 0.09) * 0.035);

  float n1 = fbm(p * 1.75 + vec2(t * 0.11, t * 0.07));
  float n2 = fbm(p * 2.35 - vec2(t * 0.08, t * 0.05) + 4.2);
  float n3 = fbm(p * 0.95 + vec2(-t * 0.05, t * 0.09));

  float band = smoothstep(0.18, 0.92, n1) * smoothstep(0.08, 0.72, n2);
  band *= smoothstep(0.0, 0.55, n3 + 0.15);
  band *= uAmp;

  float mixA = smoothstep(0.0, 1.0, n2);
  vec3 col = mix(uC1, uC2, mixA);
  col = mix(col, uC3, smoothstep(0.3, 0.88, n1));
  col = mix(col, uC4, band * 0.45);
  col *= band * uBright;
  col = col / (col + vec3(0.85));

  float vign = smoothstep(1.15, 0.25, length((uv - 0.5) * vec2(1.0, 1.1)));
  col *= vign;
  gl_FragColor = vec4(col, 1.0);
}`;

  function initAurora(canvas) {
    const gl = canvas.getContext('webgl', { alpha: false, antialias: false, powerPreference: 'high-performance' });
    if (!gl) return null;

    function compile(type, src) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        console.warn('nebula-bg shader:', gl.getShaderInfoLog(sh));
        return null;
      }
      return sh;
    }
    const vs = compile(gl.VERTEX_SHADER, VERT);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG);
    if (!vs || !fs) return null;
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    return {
      gl,
      prog,
      uRes: gl.getUniformLocation(prog, 'uRes'),
      uTime: gl.getUniformLocation(prog, 'uTime'),
      uAmp: gl.getUniformLocation(prog, 'uAmp'),
      uBright: gl.getUniformLocation(prog, 'uBright'),
      uC1: gl.getUniformLocation(prog, 'uC1'),
      uC2: gl.getUniformLocation(prog, 'uC2'),
      uC3: gl.getUniformLocation(prog, 'uC3'),
      uC4: gl.getUniformLocation(prog, 'uC4'),
      t0: performance.now(),
    };
  }

  function resizeAurora() {
    if (!state.auroraCanvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = window.innerWidth;
    const h = window.innerHeight;
    state.auroraCanvas.width = Math.round(w * dpr);
    state.auroraCanvas.height = Math.round(h * dpr);
    state.auroraCanvas.style.width = `${w}px`;
    state.auroraCanvas.style.height = `${h}px`;
    if (state.aurora) {
      state.aurora.gl.viewport(0, 0, state.auroraCanvas.width, state.auroraCanvas.height);
    }
  }

  function drawAurora() {
    if (!state.opts.aurora || !state.aurora || !state.auroraCanvas) return;
    if (!state.palette) refreshTheme();
    const { gl, prog, uRes, uTime, uAmp, uBright, uC1, uC2, uC3, uC4, t0 } = state.aurora;
    const [c1, c2, c3, c4] = state.palette.aurora;
    gl.useProgram(prog);
    gl.uniform2f(uRes, state.auroraCanvas.width, state.auroraCanvas.height);
    gl.uniform1f(uTime, (performance.now() - t0) * 0.001);
    const isDark = document.documentElement.dataset.theme === 'dark';
    gl.uniform1f(uAmp, sharedReduced ? 0.52 : (isDark ? 0.76 : 0.52));
    gl.uniform1f(uBright, sharedReduced ? 0.62 : (isDark ? 0.88 : 0.48));
    gl.uniform3f(uC1, c1[0], c1[1], c1[2]);
    gl.uniform3f(uC2, c2[0], c2[1], c2[2]);
    gl.uniform3f(uC3, c3[0], c3[1], c3[2]);
    gl.uniform3f(uC4, c4[0], c4[1], c4[2]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  function buildGrid(w, h, gap) {
    const dots = [];
    const cols = Math.ceil(w / gap) + 1;
    const rows = Math.ceil(h / gap) + 1;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const gx = col * gap;
        const gy = row * gap;
        dots.push({ gx, gy, x: gx, y: gy });
      }
    }
    return dots;
  }

  function resizeGridCanvas(canvas, grid, gap) {
    if (!canvas || !grid) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(window.innerWidth);
    const h = Math.round(window.innerHeight);
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    grid.w = w;
    grid.h = h;
    grid.dots = buildGrid(w, h, gap);
  }

  function resizeNebulaGrid() {
    resizeGridCanvas(state.gridCanvas, state.grid, GRID_GAP);
  }

  function resizeSpaceGrid() {
    resizeGridCanvas(spaceState.canvas, spaceState.grid, SPACE_GRID_GAP);
  }

  function drawGridLayer(ctx, grid, mouse, baseAlpha, baseRgbOverride) {
    if (!ctx || !grid) return;
    if (!state.palette) refreshTheme();
    const { w, h, dots } = grid;
    const infSq = INFLUENCE_R * INFLUENCE_R;
    const t = performance.now() * NOISE_TIME;
    const BASE_RGB = baseRgbOverride || state.palette.baseRgb;
    const GLOW_A = state.palette.glowA;
    const GLOW_B = state.palette.glowB;

    ctx.clearRect(0, 0, w, h);
    for (let i = 0; i < dots.length; i++) {
      const dot = dots[i];
      let nx = dot.gx;
      let ny = dot.gy;
      let influence = 0;

      if (mouse) {
        const dx = dot.gx - mouse.x;
        const dy = dot.gy - mouse.y;
        const distSq = dx * dx + dy * dy;
        if (distSq < infSq && distSq > 0) {
          const dist = Math.sqrt(distSq);
          influence = 1 - dist / INFLUENCE_R;
          const push = influence * influence * influence * MAX_PUSH;
          nx = dot.gx + (dx / dist) * push;
          ny = dot.gy + (dy / dist) * push;
          const n1 = perlin2(dot.gx * NOISE_SCALE, dot.gy * NOISE_SCALE + t);
          const n2 = perlin2(dot.gx * NOISE_SCALE + 100, dot.gy * NOISE_SCALE + t);
          const np = influence * influence * NOISE_AMP;
          nx += n1 * np;
          ny += n2 * np;
        }
      }

      dot.x += (nx - dot.x) * SMOOTH;
      dot.y += (ny - dot.y) * SMOOTH;

      let r = BASE_RGB[0];
      let g = BASE_RGB[1];
      let b = BASE_RGB[2];
      let alpha = baseAlpha;
      const fadeY = h * 0.88;
      if (dot.gy > fadeY) alpha *= 1 - (dot.gy - fadeY) / (h - fadeY);

      if (mouse && influence > 0) {
        alpha *= 1 - influence * influence * 0.85;
        const ang = Math.atan2(dot.gy - mouse.y, dot.gx - mouse.x);
        const wave = (Math.sin(ang * 2 + t * 3) + 1) * 0.5;
        const u = influence * influence;
        r = Math.round(lerp(BASE_RGB[0], lerp(GLOW_A[0], GLOW_B[0], wave), u));
        g = Math.round(lerp(BASE_RGB[1], lerp(GLOW_A[1], GLOW_B[1], wave), u));
        b = Math.round(lerp(BASE_RGB[2], lerp(GLOW_A[2], GLOW_B[2], wave), u));
      }

      ctx.fillStyle = `rgba(${r},${g},${b},${alpha})`;
      ctx.beginPath();
      ctx.arc(dot.x, dot.y, DOT_R, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function drawNebulaGrid() {
    if (!state.opts.dots || !state.gridCanvas || !state.grid) return;
    const ctx = state.gridCanvas.getContext('2d');
    const mouse = state.opts.dots && !sharedReduced ? gridMouse : null;
    const isDark = document.documentElement.dataset.theme === 'dark';
    drawGridLayer(ctx, state.grid, mouse, isDark ? NEBULA_DOT_ALPHA : NEBULA_DOT_ALPHA * 0.82);
  }

  function drawSpaceGrid() {
    if (!spaceState.opts.dots || !spaceState.canvas || !spaceState.grid) return;
    const ctx = spaceState.canvas.getContext('2d');
    const mouse = spaceState.opts.dots && !sharedReduced ? gridMouse : null;
    const { baseRgb, baseAlpha } = spaceDotStyle();
    drawGridLayer(ctx, spaceState.grid, mouse, baseAlpha, baseRgb);
  }

  function wantsPointer() {
    return !sharedReduced && (
      (state.running && state.opts.dots)
      || (spaceState.running && spaceState.opts.dots)
    );
  }

  let onMove = null;
  let onLeave = null;

  function bindPointer() {
    unbindPointer();
    if (!wantsPointer()) return;
    onMove = (e) => { gridMouse = { x: e.clientX, y: e.clientY }; };
    onLeave = () => { gridMouse = null; };
    window.addEventListener('mousemove', onMove, { passive: true });
    window.addEventListener('mouseleave', onLeave, { passive: true });
  }

  function unbindPointer() {
    if (onMove) window.removeEventListener('mousemove', onMove);
    if (onLeave) window.removeEventListener('mouseleave', onLeave);
    onMove = null;
    onLeave = null;
    gridMouse = null;
  }

  function syncLayerVisibility() {
    if (state.auroraCanvas) state.auroraCanvas.hidden = !state.opts.aurora;
    if (state.gridCanvas) state.gridCanvas.hidden = !state.opts.dots;
    if (state.root) state.root.hidden = false;
    if (spaceState.canvas) spaceState.canvas.hidden = !spaceState.opts.dots;
  }

  function onSharedResize() {
    if (state.aurora) resizeAurora();
    if (state.grid) resizeNebulaGrid();
    if (spaceState.grid) resizeSpaceGrid();
    state.frozenPainted = false;
    spaceState.frozenPainted = false;
  }

  function ensureSharedResize() {
    if (sharedOnResize) return;
    sharedOnResize = onSharedResize;
    window.addEventListener('resize', sharedOnResize, { passive: true });
  }

  function removeSharedResize() {
    if (!sharedOnResize) return;
    window.removeEventListener('resize', sharedOnResize);
    sharedOnResize = null;
  }

  function frame() {
    const nebulaOn = state.running;
    const spaceOn = spaceState.running;
    if (!nebulaOn && !spaceOn) {
      sharedRaf = null;
      return;
    }
    if (!document.hidden) {
      if (nebulaOn) {
        if (sharedReduced) {
          if (!state.frozenPainted) {
            if (state.opts.aurora) drawAurora();
            if (state.opts.dots) drawNebulaGrid();
            state.frozenPainted = true;
          }
        } else {
          if (state.opts.aurora) drawAurora();
          if (state.opts.dots) drawNebulaGrid();
        }
      }
      if (spaceOn) {
        if (sharedReduced) {
          if (!spaceState.frozenPainted) {
            if (spaceState.opts.dots) drawSpaceGrid();
            spaceState.frozenPainted = true;
          }
        } else if (spaceState.opts.dots) {
          drawSpaceGrid();
        }
      }
    }
    sharedRaf = requestAnimationFrame(frame);
  }

  function ensureLoop() {
    if (sharedRaf) return;
    sharedRaf = requestAnimationFrame(frame);
  }

  function stopLoopIfIdle() {
    if (!state.running && !spaceState.running && sharedRaf) {
      cancelAnimationFrame(sharedRaf);
      sharedRaf = null;
    }
    if (!state.running && !spaceState.running) {
      unbindPointer();
      removeSharedResize();
    }
  }

  function setOptions(opts = {}) {
    if (opts.aurora !== undefined) state.opts.aurora = !!opts.aurora;
    if (opts.dots !== undefined) state.opts.dots = !!opts.dots;
    if (!state.running) return;
    syncLayerVisibility();
    bindPointer();
    state.frozenPainted = false;
    if (state.opts.aurora && !state.aurora && state.auroraCanvas) {
      state.aurora = initAurora(state.auroraCanvas);
      resizeAurora();
    }
    if (state.opts.dots && !state.grid && state.gridCanvas) {
      state.grid = { w: 0, h: 0, dots: [] };
      resizeNebulaGrid();
    }
    ensureLoop();
  }

  function start(opts = {}) {
    state.root = document.getElementById('bgNebula');
    state.auroraCanvas = document.getElementById('bgNebulaAurora');
    state.gridCanvas = document.getElementById('bgNebulaGrid');
    if (!state.root || !state.auroraCanvas || !state.gridCanvas) return;

    if (opts.aurora !== undefined) state.opts.aurora = !!opts.aurora;
    if (opts.dots !== undefined) state.opts.dots = !!opts.dots;
    refreshTheme();
    sharedReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    state.frozenPainted = false;
    state.root.hidden = false;
    syncLayerVisibility();

    if (state.opts.aurora) {
      state.aurora = initAurora(state.auroraCanvas);
      resizeAurora();
    } else {
      state.aurora = null;
    }
    if (state.opts.dots) {
      state.grid = { w: 0, h: 0, dots: [] };
      resizeNebulaGrid();
    } else {
      state.grid = null;
    }

    ensureSharedResize();
    state.running = true;
    bindPointer();
    ensureLoop();
  }

  function stop() {
    state.running = false;
    state.aurora = null;
    state.grid = null;
    if (state.root) state.root.hidden = true;
    if (state.gridCanvas) state.gridCanvas.hidden = true;
    if (state.auroraCanvas) state.auroraCanvas.hidden = true;
    bindPointer();
    stopLoopIfIdle();
  }

  function setSpaceOptions(opts = {}) {
    if (opts.dots !== undefined) spaceState.opts.dots = !!opts.dots;
    if (!spaceState.running) return;
    syncLayerVisibility();
    bindPointer();
    spaceState.frozenPainted = false;
    if (spaceState.opts.dots && !spaceState.grid && spaceState.canvas) {
      spaceState.grid = { w: 0, h: 0, dots: [] };
      resizeSpaceGrid();
    }
    ensureLoop();
  }

  function startSpace(opts = {}) {
    spaceState.canvas = document.getElementById('bgSpaceGrid');
    if (!spaceState.canvas) return;

    if (opts.dots !== undefined) spaceState.opts.dots = !!opts.dots;
    refreshTheme();
    sharedReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    spaceState.frozenPainted = false;
    spaceState.canvas.hidden = !spaceState.opts.dots;

    if (spaceState.opts.dots) {
      spaceState.grid = { w: 0, h: 0, dots: [] };
      resizeSpaceGrid();
    } else {
      spaceState.grid = null;
    }

    ensureSharedResize();
    spaceState.running = true;
    bindPointer();
    ensureLoop();
  }

  function stopSpace() {
    spaceState.running = false;
    spaceState.grid = null;
    if (spaceState.canvas) spaceState.canvas.hidden = true;
    bindPointer();
    stopLoopIfIdle();
  }

  window.nebulaBg = {
    start,
    stop,
    setOptions,
    refreshTheme,
    isRunning: () => state.running,
  };

  window.spaceDotGrid = {
    start: startSpace,
    stop: stopSpace,
    setOptions: setSpaceOptions,
    refreshTheme,
    isRunning: () => spaceState.running,
  };
})();
