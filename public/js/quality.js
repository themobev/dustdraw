// Graphics quality: three levels (low, medium, high) and an automatic mode that picks between them from the real
// frame time. This module owns everything that differs between levels and the one call that draws a frame.
// Contract: createQuality(game) -> {
//   mode             'auto' | 'low' | 'medium' | 'high' (what the player chose; saved in settings.gfx)
//   level            'low' | 'medium' | 'high' (what is in force now)
//   set(mode)        choose a mode (saved)
//   render()         draw one frame (use this, never renderer.render, so the level's path is used)
//   resize()         fit the drawing buffer to the window and the level's pixel budget
//   frame(ms)        tell the automatic mode how long the last displayed frame took (real milliseconds)
//   onChange(fn)     fn(level, mode) after every change
// }
// Optional extras: auto (the automatic mode's state, read-only, for tests and the console), last ({calls,
// triangles, points} of the frame just drawn), LEVELS, rung/rungs (see below), settle() (forget frame history).
//
// What a level changes (TUNE.LEVEL): the pixel budget, antialiasing, whether the shadow map is redrawn every frame
// with the characters in it (else: drawn once, and the characters get stand-in ground shadows, see world.js), the
// shadow map's size and filter, and how many dust motes are drawn. It never changes geometry, lighting, colours,
// fog, the characters, tracers or the HUD: the same things are visible at every level.
//
// Two ways to draw a frame, with identical colours:
//   direct     straight to the canvas (which is created without antialiasing). Low uses this.
//   buffered   into a multisampled 8-bit buffer of the same size, then one full-screen pass copies it to the
//              canvas (adding a faint vignette). That is how antialiasing can be switched while the game runs.
//              The buffer is flagged so three.js treats it exactly like the screen (tone curve and sRGB applied by
//              each material, as on the canvas); see makeTarget.
//
// The automatic mode works on "rungs": the three levels plus two reduced-resolution steps below low for machines
// that cannot hold low at its normal size. It steps down quickly when frames are slow, and up one rung at a time,
// only at a round boundary, after a long steady spell; a rung that had to be left again soon after it was tried
// is tried again only after a much longer spell, and after TUNE.AUTO.MAX_FAILS failures not at all. So it settles.
import * as THREE from 'three';
import { settings, saveSettings } from './settings.js';

export const LEVELS = ['low', 'medium', 'high'];
export const MODES = ['auto', 'low', 'medium', 'high'];
export const TUNE = {
  MIN_RATIO: 0.4,          // never render at fewer than this many device pixels per CSS pixel
  LEVEL: {
    //        device pixels per CSS pixel at most | pixels in all at most | MSAA samples | redraw shadows each frame | shadow map side | soft filter | share of the dust | vignette
    low:    { maxRatio: 1,    maxPixels: 1.3e6, samples: 0, dynamicShadows: false, shadowMap: 1024, softShadows: false, dust: 0.25, vignette: 0 },
    medium: { maxRatio: 1.5,  maxPixels: 2.4e6, samples: 2, dynamicShadows: false, shadowMap: 2048, softShadows: true,  dust: 0.6,  vignette: 0.16 },
    high:   { maxRatio: 2,    maxPixels: 4.2e6, samples: 4, dynamicShadows: true,  shadowMap: 2048, softShadows: true,  dust: 1,    vignette: 0.16 },
  },
  // The rungs of the automatic mode, worst first: [level, share of that level's pixel budget].
  RUNGS: [['low', 0.45], ['low', 0.68], ['low', 1], ['medium', 1], ['high', 1]],
  AUTO: {
    WINDOW_MS: 1000,       // frame times are judged a window at a time
    SLOW_MS: 20,           // a window whose average frame is longer than this (under 50 fps) is slow
    VERY_SLOW_MS: 34,      // ... and longer than this (under 30 fps) is acted on at once
    DOWN_WINDOWS: 2,       // slow windows in a row before stepping down
    GOOD_MS: 17.4,         // a window is steady if its average is under this (60 fps with a little slack) ...
    GOOD_LATE: 0.04,       // ... and no more than this share of its frames took over 1.5 x GOOD_MS
    UP_AFTER_S: 25,        // steady seconds in a match before trying the next rung up
    UP_BACKOFF: 4,         // each failure of a rung multiplies the wait before it is tried again by this
    PROBATION_S: 20,       // a step down this soon after a step up counts as that rung failing
    MAX_FAILS: 2,          // after this many failures a rung is not tried again in this visit
    SETTLE_MS: 1500,       // frames this soon after any change are ignored (buffers and shaders are being made)
    HITCH_MS: 250,         // single frames longer than this are ignored (tab switches, garbage collection)
  },
};

// A first guess for the automatic mode on a machine that has not played before.
function guessLevel(renderer) {
  let name = '';
  try {
    const gl = renderer.getContext(), ext = gl.getExtension('WEBGL_debug_renderer_info');
    name = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || '');
  } catch (e) { /* stay with the default */ }
  if (/swiftshader|llvmpipe|software|microsoft basic/i.test(name)) return 'low';
  if ((navigator.hardwareConcurrency || 4) <= 2 || (navigator.deviceMemory || 4) <= 2) return 'low';
  if (/nvidia|geforce|quadro|radeon rx|radeon pro|apple m\d|apple gpu/i.test(name) && !/intel/i.test(name)) return 'high';
  return 'medium';
}

export function createQuality(game) {
  const { renderer, scene, camera } = game, gfx = game.world.gfx, A = TUNE.AUTO;
  const rungOf = (level) => TUNE.RUNGS.findIndex(([l, s]) => l === level && s === 1);
  const listeners = [], size = new THREE.Vector2();
  renderer.info.autoReset = false;       // a frame may be two render calls; the counts are reset once per frame in render()

  // ---- the buffered path
  let target = null, targetSamples = -1;
  const postMat = new THREE.RawShaderMaterial({
    uniforms: { tDiffuse: { value: null }, uVignette: { value: 0 } },
    vertexShader: 'precision highp float; attribute vec3 position; attribute vec2 uv; varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }',
    fragmentShader: `precision highp float; uniform sampler2D tDiffuse; uniform float uVignette; varying vec2 vUv;
      void main() {
        vec4 c = texture2D( tDiffuse, vUv );
        vec2 p = ( vUv - 0.5 ) * vec2( 2.0, 1.5 );
        c.rgb *= 1.0 - uVignette * smoothstep( 0.6, 1.5, length( p ) );
        gl_FragColor = vec4( c.rgb, 1.0 );
      }`,
    depthTest: false, depthWrite: false, toneMapped: false,
  });
  const postGeo = new THREE.BufferGeometry();
  postGeo.setAttribute('position', new THREE.Float32BufferAttribute([-1, 3, 0, -1, -1, 0, 3, -1, 0], 3));
  postGeo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 2, 0, 0, 2, 0], 2));
  const postMesh = new THREE.Mesh(postGeo, postMat); postMesh.frustumCulled = false;
  const postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  // An 8-bit buffer that three.js draws into exactly as it draws to the canvas. three.js applies the tone curve and
  // the sRGB transfer in the materials only for the screen and for XR buffers, and otherwise expects a linear
  // (half-float) buffer plus a conversion pass; flagging the buffer as an XR one gets the screen behaviour, and the
  // explicit RGBA8 storage keeps the already-encoded values from being encoded again. (three r187, vendored.)
  function makeTarget(w, h, samples) {
    const t = new THREE.WebGLRenderTarget(w, h, { samples, depthBuffer: true, stencilBuffer: false, type: THREE.UnsignedByteType, colorSpace: THREE.SRGBColorSpace, generateMipmaps: false });
    t.texture.internalFormat = 'RGBA8'; t.texture.minFilter = t.texture.magFilter = THREE.LinearFilter;
    t.isXRRenderTarget = true;
    return t;
  }
  let bufferedOk = true;
  function ensureTarget(samples) {
    renderer.getDrawingBufferSize(size);
    if (samples <= 0 || !bufferedOk) { if (target) { target.dispose(); target = null; targetSamples = -1; } return; }
    if (target && targetSamples === samples) { if (target.width !== size.x || target.height !== size.y) target.setSize(size.x, size.y); return; }
    if (target) target.dispose();
    target = makeTarget(size.x, size.y, Math.min(samples, renderer.capabilities.maxSamples || samples)); targetSamples = samples;
  }

  // ---- levels
  const q = {
    LEVELS, rungs: TUNE.RUNGS, mode: 'auto', level: 'medium', rung: rungOf('medium'),
    last: { calls: 0, triangles: 0, points: 0 },
    auto: null,
    onChange(fn) { listeners.push(fn); },
    set(mode) {
      if (!MODES.includes(mode)) mode = 'auto';
      q.mode = mode; settings.gfx = mode; saveSettings();
      apply(mode === 'auto' ? auto.rung : rungOf(mode));
    },
    resize() {
      const w = window.innerWidth, h = window.innerHeight;
      if (!(w > 0 && h > 0)) return;
      const L = TUNE.LEVEL[q.level], share = TUNE.RUNGS[q.rung][1];
      const ratio = Math.min(window.devicePixelRatio || 1, L.maxRatio, Math.sqrt(L.maxPixels / (w * h))) * Math.sqrt(share);
      renderer.setPixelRatio(Math.max(TUNE.MIN_RATIO, ratio));
      renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
      ensureTarget(L.samples);
      renderer.getDrawingBufferSize(size); gfx.setViewHeight(size.y);
    },
    render() {
      const info = renderer.info; info.reset();
      if (target) {
        try {
          renderer.setRenderTarget(target); renderer.render(scene, camera);
          renderer.setRenderTarget(null); postMat.uniforms.tDiffuse.value = target.texture; renderer.render(postMesh, postCam);
        } catch (e) { // never leave the screen blank over this: fall back to the direct path for good
          renderer.setRenderTarget(null); bufferedOk = false; ensureTarget(0);
          console.warn('Dustdraw: the antialiased buffer failed; drawing directly instead.', e);
          renderer.render(scene, camera);
        }
      } else renderer.render(scene, camera);
      q.last.calls = info.render.calls; q.last.triangles = info.render.triangles; q.last.points = info.render.points;
    },
    frame(ms) { if (q.mode === 'auto') auto.feed(ms); },
    settle() { auto.reset(); },
  };
  function apply(rung) {
    rung = Math.max(0, Math.min(TUNE.RUNGS.length - 1, rung));
    const level = TUNE.RUNGS[rung][0], L = TUNE.LEVEL[level], changed = level !== q.level || rung !== q.rung;
    q.rung = rung; q.level = level;
    gfx.setShadows(L.dynamicShadows, L.shadowMap, L.softShadows);
    gfx.setDust(gfx.maxDust * L.dust);
    postMat.uniforms.uVignette.value = L.vignette;
    q.resize();
    auto.reset();
    if (changed) for (const fn of listeners) { try { fn(q.level, q.mode); } catch (e) { console.error(e); } }
    sync();
  }

  // ---- the automatic mode
  const auto = q.auto = {
    rung: 0, changes: 0, downs: 0, ups: 0, log: [],     // log: [{ t (seconds of fed frames), from, to, why }]
    clock: 0,                                           // milliseconds of frames fed (hitches excluded)
    fails: TUNE.RUNGS.map(() => 0),                     // how often each rung had to be left soon after being tried
    ceiling: TUNE.RUNGS.length - 1,                     // highest rung still allowed
    pendingUp: false, wait: 0, n: 0, sum: 0, late: 0, slow: 0, steady: 0, upAt: -1e9,
    reset() { auto.wait = A.SETTLE_MS; auto.n = auto.sum = auto.late = 0; auto.slow = 0; auto.steady = 0; auto.pendingUp = false; },
    feed(ms) {
      if (!(ms > 0) || ms > A.HITCH_MS) return;
      auto.clock += ms;
      if (auto.wait > 0) { auto.wait -= ms; return; }
      auto.n++; auto.sum += ms; if (ms > A.GOOD_MS * 1.5) auto.late++;
      if (auto.sum < A.WINDOW_MS) return;
      const avg = auto.sum / auto.n, lateShare = auto.late / auto.n, span = auto.sum / 1000;
      auto.n = auto.sum = auto.late = 0;
      if (avg > A.SLOW_MS) {
        auto.steady = 0; auto.pendingUp = false; auto.slow++;
        if (auto.slow >= A.DOWN_WINDOWS || avg > A.VERY_SLOW_MS) move(-1, 'avg ' + avg.toFixed(1) + ' ms');
      } else {
        auto.slow = 0;
        if (avg < A.GOOD_MS && lateShare <= A.GOOD_LATE) { if (game.inMatch) auto.steady += span; } else auto.steady = 0;
        const next = auto.rung + 1;
        if (next <= auto.ceiling && auto.steady >= A.UP_AFTER_S * Math.pow(A.UP_BACKOFF, auto.fails[next])) auto.pendingUp = true;
      }
    },
    // A step up waits for a moment when nobody is aiming: the countdown before a round.
    boundary() { if (q.mode === 'auto' && auto.pendingUp && auto.rung < auto.ceiling) move(1, 'steady'); },
  };
  function move(dir, why) {
    const from = auto.rung, to = from + dir;
    if (to < 0 || to > auto.ceiling) { auto.slow = 0; auto.pendingUp = false; return; }
    if (dir < 0 && (auto.clock - auto.upAt) / 1000 < A.PROBATION_S) {   // the rung just tried did not hold
      if (++auto.fails[from] >= A.MAX_FAILS) auto.ceiling = Math.min(auto.ceiling, to);
    }
    if (dir > 0) auto.upAt = auto.clock; else auto.upAt = -1e9;
    auto.rung = to; auto.changes++; if (dir > 0) auto.ups++; else auto.downs++;
    auto.log.push({ t: +(auto.clock / 1000).toFixed(1), from, to, why }); if (auto.log.length > 40) auto.log.shift();
    settings.gfxAuto = to; saveSettings();
    apply(to);
  }
  game.on('countdown', () => auto.boundary());

  // ---- the selectors (lobby and pause card): any <select data-quality> in the page
  const selects = Array.from(document.querySelectorAll('select[data-quality]'));
  const NAMES = { auto: 'Auto', low: 'Low', medium: 'Medium', high: 'High' };
  function sync() {
    for (const s of selects) {
      if (!s.options.length) for (const m of MODES) { const o = document.createElement('option'); o.value = m; o.textContent = NAMES[m]; s.appendChild(o); }
      s.options[0].textContent = q.mode === 'auto' ? 'Auto (' + NAMES[q.level].toLowerCase() + ')' : 'Auto';
      if (s.value !== q.mode) s.value = q.mode;
    }
  }
  for (const s of selects) {
    s.addEventListener('change', () => { q.set(s.value); if (game.sfx) game.sfx('click'); });
    s.addEventListener('keydown', (e) => e.stopPropagation());   // arrow keys choose here, they do not walk
  }

  // ---- start
  const saved = Number.isInteger(settings.gfxAuto) && settings.gfxAuto >= 0 && settings.gfxAuto < TUNE.RUNGS.length ? settings.gfxAuto : -1;
  auto.rung = saved >= 0 ? saved : rungOf(guessLevel(renderer));
  q.mode = MODES.includes(settings.gfx) ? settings.gfx : 'auto';
  window.addEventListener('resize', q.resize);
  q.level = ''; apply(q.mode === 'auto' ? auto.rung : rungOf(q.mode));

  // Compile every shader now, with everything switched on, into a tiny off-screen buffer: otherwise the first
  // shot (tracer, flash, bullet mark) and the first sight of the opponent each cost a visible hitch.
  try {
    const seen = [], tiny = makeTarget(8, 8, 0), tiny2 = makeTarget(8, 8, 0);
    scene.traverse((o) => { if (!o.visible) { seen.push(o); o.visible = true; } });
    renderer.setRenderTarget(tiny); renderer.render(scene, camera);
    renderer.setRenderTarget(tiny2); postMat.uniforms.tDiffuse.value = tiny.texture; renderer.render(postMesh, postCam); postMat.uniforms.tDiffuse.value = null;
    renderer.setRenderTarget(null);
    for (const o of seen) o.visible = false;
    tiny.dispose(); tiny2.dispose(); renderer.shadowMap.needsUpdate = true;
  } catch (e) { renderer.setRenderTarget(null); }
  return q;
}
