// Rendering cost and the quality levels. Everything here is counted, not timed: headless Chromium renders in
// software, so its frame rate says nothing about a real machine. What is checked:
//   * per quality level: draw calls and triangles per frame against a budget, the pixel budget on a big screen,
//     that only the highest level redraws the shadow map every frame, dust counts;
//   * that switching levels compiles no shader and changes nothing that matters for play (same objects drawn,
//     same fog and camera, same map colliders as the map had before this file existed);
//   * memory allocated per frame by the world update and by drawing;
//   * the automatic mode: holds still at 60 fps, steps down under slow frames, ignores hitches, and settles on a
//     machine that can run medium but not high (bounded number of changes, then none).
// Usage: node tools/tests/perf.mjs [port]
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { setup, check, note, until } from './lib.mjs';

// Per frame, worst of the test views, both characters on screen. Measured values at the time of writing are in
// the notes this test prints; the budgets leave about 15% headroom.
const BUDGET = {
  low:    { calls: 62,  triangles: 52000, pixels: 1.3e6 },
  medium: { calls: 63,  triangles: 52000, pixels: 2.4e6 },
  high:   { calls: 112, triangles: 76000, pixels: 4.2e6 },
};
const WORLD_CALLS = 10;                 // draw calls for the world alone (lobby view, no characters), low level
const ALLOC_WORLD_BYTES = 64;           // bytes allocated per world.update() call (measured: under 10)
const ALLOC_DRAW_BYTES = 1024;          // bytes allocated per quality.render() (three.js's own bookkeeping; measured 20 to 200)
const MAP_HASH = '0eb05638c01301a934c49bdad4438a7a227c9d49';   // colliders, spawns, bounds, nav, dims, sunDir at commit 8dd55f8

const env = await setup(+process.argv[2] || 8815);
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
async function open(viewport, deviceScaleFactor = 1) {
  const page = await (await browser.newContext({ viewport, deviceScaleFactor })).newPage();
  page.on('pageerror', (e) => env.errors.push('perf: ' + e));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|GL Driver|GPU stall/.test(m.text())) env.errors.push('perf console: ' + m.text()); });
  await page.goto(env.base + '/');
  await page.waitForFunction(() => window.__duel && window.__duel.game.lobby && window.__duel.game.quality);
  return page;
}

const p = await open({ width: 1280, height: 720 });

// ---- the lobby, before any match
const lobby = await p.evaluate(() => {
  const g = __duel.game, q = g.quality;
  q.set('low'); __duel.step(1 / 60); q.render(); q.render();
  const sel = [...document.querySelectorAll('select[data-quality]')].map((s) => ({ id: s.id, n: s.options.length, v: s.value }));
  return { calls: q.last.calls, sel, autoReset: g.renderer.info.autoReset };
});
check('the lobby and the pause card each have a quality selector with auto, low, medium, high', lobby.sel.length === 2 && lobby.sel.every((s) => s.n === 4) && lobby.sel.some((s) => s.id === 'quality') && lobby.sel.some((s) => s.id === 'quality-pause'), lobby.sel);
check(`the world alone is at most ${WORLD_CALLS} draw calls (low, lobby view)`, lobby.calls <= WORLD_CALLS, lobby.calls);
note('world-only draw calls at low: ' + lobby.calls);

const fresh = await open({ width: 1280, height: 720 });
check('a first visit starts in automatic mode', await fresh.evaluate(() => __duel.game.quality.mode === 'auto' && document.getElementById('quality').value === 'auto'));
await fresh.selectOption('#quality', 'medium');
check('choosing a level in the lobby applies it, shows it in both selectors and saves it', await fresh.evaluate(() => {
  const q = __duel.game.quality, saved = JSON.parse(localStorage.getItem('dustdraw.v1'));
  return q.mode === 'medium' && q.level === 'medium' && document.getElementById('quality-pause').value === 'medium' && saved.gfx === 'medium';
}));
await fresh.reload(); await fresh.waitForFunction(() => window.__duel && window.__duel.game.quality);
check('the saved level is used on the next visit', await fresh.evaluate(() => __duel.game.quality.mode === 'medium' && __duel.game.quality.level === 'medium'));
await fresh.close();

// ---- a practice match with both characters in view
await p.click('#sandbox');
await until(p, () => __duel.game.inMatch);
await p.evaluate(() => Object.assign(__duel.CFG, { COUNTDOWN_SECONDS: 0.1, SPAWN_PROTECT: 0.05 }));
await until(p, () => __duel.game.match.phase === 'play', null, 30000);

const mapHash = createHash('sha1').update(await p.evaluate(() => { const w = __duel.game.world; return JSON.stringify({ c: w.colliders, s: w.spawns, b: w.bounds, n: w.nav, d: w.dims, sun: w.sunDir }); })).digest('hex');
check('the map the game plays on is unchanged (colliders, spawns, bounds, nav, dims)', mapHash === MAP_HASH, mapHash);

// Counts for one level: the worst over a few views that matter in play.
const measure = (level) => p.evaluate((level) => {
  const g = __duel.game, q = g.quality, r = g.renderer, T = g.THREE;
  g.stopBot(); q.set(level);
  const views = [[0, 12.5, 0, -3.2, -9], [-9.5, 0, -Math.PI / 2, 6, 1.6], [0, 19.75, 0, -3.2, -9], [-9, 9, -0.6, 3, -6]];   // me x, z, yaw | foe x, z
  const out = { level: q.level, calls: 0, triangles: 0, points: 0 };
  for (const v of views) {
    g.me.pos.set(v[0], 0, v[1]); g.me.yaw = v[2]; g.me.pitch = 0; g.foe.pos.set(v[3], 0, v[4]);
    for (let i = 0; i < 30; i++) __duel.step(1 / 60);
    q.render(); q.render();     // the first frame after a change may redraw the kept shadow map
    out.calls = Math.max(out.calls, q.last.calls); out.triangles = Math.max(out.triangles, q.last.triangles); out.points = Math.max(out.points, q.last.points);
  }
  const s = new T.Vector2(); r.getDrawingBufferSize(s);
  const visible = []; g.scene.traverse((o) => { if ((o.isMesh || o.isPoints) && o.visible && o.name && o.name !== 'tumbleweed') visible.push(o.name); });
  let casters = 0; for (const id in g.chars) g.chars[id].group.traverse((o) => { if (o.isMesh && o.castShadow) casters++; });
  return Object.assign(out, {
    buffer: [s.x, s.y], shadowEveryFrame: r.shadowMap.autoUpdate, shadowMap: g.world.gfx.sun.shadow.mapSize.x, casters,
    programs: r.info.programs.length, textures: r.info.memory.textures, geometries: r.info.memory.geometries,
    glError: r.getContext().getError(), visible: visible.sort().join(','), fog: [g.scene.fog.near, g.scene.fog.far], far: g.camera.far, fov: g.camera.fov,
  });
}, level);

const m = {};
for (const level of ['low', 'medium', 'high']) {
  const r = m[level] = await measure(level), b = BUDGET[level];
  note(`${level}: ${r.calls} draw calls, ${r.triangles} triangles, ${r.points} points, buffer ${r.buffer.join('x')}, shadow map ${r.shadowMap}${r.shadowEveryFrame ? ' every frame' : ' once'}, ${r.programs} programs, ${r.textures} textures, ${r.geometries} geometries`);
  check(`${level}: at most ${b.calls} draw calls per frame`, r.level === level && r.calls <= b.calls, r.calls);
  check(`${level}: at most ${b.triangles} triangles per frame`, r.triangles <= b.triangles, r.triangles);
}
check('no WebGL errors at any level', m.low.glError === 0 && m.medium.glError === 0 && m.high.glError === 0, [m.low.glError, m.medium.glError, m.high.glError]);
check('only high redraws the shadow map every frame, with the characters in it', m.high.shadowEveryFrame && m.high.casters > 0 && !m.medium.shadowEveryFrame && !m.low.shadowEveryFrame && m.low.casters === 0 && m.medium.casters === 0, [m.low.casters, m.medium.casters, m.high.casters]);
check('low is a big saving on high: under two thirds of the draw calls and triangles, a smaller shadow map', m.low.calls < m.high.calls * 0.67 && m.low.triangles < m.high.triangles * 0.75 && m.low.shadowMap < m.high.shadowMap, [m.low, m.high].map((r) => [r.calls, r.triangles, r.shadowMap]));
check('dust: fewer motes at each lower level, never none', m.low.points > 0 && m.low.points < m.medium.points && m.medium.points < m.high.points, [m.low.points, m.medium.points, m.high.points]);
check('every level draws the same objects with the same fog and camera', m.low.visible === m.high.visible && m.medium.visible === m.high.visible && String(m.low.fog) === String(m.high.fog) && m.low.far === m.high.far && m.low.fov === m.high.fov, [m.low.visible, m.high.visible]);
check('characters stand on a ground shadow at every level', /grounding/.test(m.low.visible) && /grounding/.test(m.high.visible));
const again = await measure('low');
check('switching levels compiles no shader and leaks nothing', again.programs === m.low.programs && m.medium.programs === m.low.programs && m.high.programs === m.low.programs && again.geometries === m.low.geometries && again.textures === m.low.textures,
  [m.low.programs, m.medium.programs, m.high.programs, again.programs, m.low.textures, again.textures, m.low.geometries, again.geometries]);

// Colours must not depend on the path a frame takes (direct at low, through the antialiased buffer above it).
const colour = await p.evaluate(() => {
  const g = __duel.game, q = g.quality, gl = g.renderer.getContext(), px = new Uint8Array(4), out = {};
  g.me.pos.set(0, 0, 12.5); g.me.yaw = 0; for (let i = 0; i < 30; i++) __duel.step(1 / 60);
  for (const level of ['low', 'medium', 'high']) {
    q.set(level); q.render(); q.render();
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight; out[level] = [];
    for (const [fx, fy] of [[0.5, 0.92], [0.5, 0.06], [0.25, 0.3], [0.8, 0.2]]) { gl.readPixels(Math.floor(w * fx), Math.floor(h * fy), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); out[level].push([px[0], px[1], px[2]]); }
  }
  return out;
});
const far = (a, b) => Math.max(...a.map((c, i) => Math.max(...c.map((v, k) => Math.abs(v - b[i][k])))));
check('sky and ground come out the same colour at every level', far(colour.low, colour.medium) <= 10 && far(colour.low, colour.high) <= 10 && colour.low[0].some((v) => v > 40), colour);

// ---- pixel budget on a big, dense screen
const big = await open({ width: 1920, height: 1080 }, 2);
for (const level of ['low', 'medium', 'high']) {
  const px = await big.evaluate((level) => { const g = __duel.game; g.quality.set(level); const s = new g.THREE.Vector2(); g.renderer.getDrawingBufferSize(s); return [s.x, s.y]; }, level);
  note(`${level} on a 1920x1080 window at 2 device pixels per pixel: ${px.join('x')} = ${(px[0] * px[1] / 1e6).toFixed(2)} MP`);
  check(`${level}: stays inside its pixel budget of ${BUDGET[level].pixels / 1e6} MP`, px[0] * px[1] <= BUDGET[level].pixels * 1.02 && px[0] * px[1] > 2e5, px);
}
await big.close();

// ---- memory allocated per frame, from the browser's sampling heap profiler (performance.memory is no use here:
// it also counts memory outside the JavaScript heap, and swings by tens of kilobytes a frame for no allocation).
// A small window: the counts do not depend on size, and software rendering is slow.
const small = await open({ width: 320, height: 180 });
await small.click('#sandbox');
await until(small, () => __duel.game.inMatch);
const cdp = await small.context().newCDPSession(small);
await cdp.send('HeapProfiler.enable');
await small.evaluate(() => {
  const g = __duel.game, q = g.quality, gl = g.renderer.getContext();
  window.__draw = () => { q.render(); gl.finish(); };                       // finish: do not let frames queue up
  window.__world = () => g.world.update(1 / 60, g.time);
  window.__frame = () => { __duel.step(1 / 60); __draw(); };
  for (let i = 0; i < 400; i++) __frame();                                  // let the engine optimise the code first
});
async function sampled(fn, n, level) {
  if (level) await small.evaluate((l) => { __duel.game.quality.set(l); for (let i = 0; i < 30; i++) __draw(); }, level);
  await cdp.send('HeapProfiler.startSampling', { samplingInterval: 128 });
  await small.evaluate(([fn, n]) => { for (let i = 0; i < n; i++) window[fn](); }, [fn, n]);
  const { profile } = await cdp.send('HeapProfiler.stopSampling');
  let total = 0; const walk = (node) => { if (!/IDLE|\(root\)/.test(node.callFrame.functionName)) total += node.selfSize; node.children.forEach(walk); };
  walk(profile.head);
  return Math.round(total / n);
}
const alloc = { world: await sampled('__world', 3000), low: await sampled('__draw', 200, 'low'), medium: await sampled('__draw', 200, 'medium'), high: await sampled('__draw', 200, 'high'), frame: await sampled('__frame', 400) };
await small.close();
note(`allocated per call: world.update ${alloc.world} B; drawing a frame low ${alloc.low} B, medium ${alloc.medium} B, high ${alloc.high} B; step + draw with the bot playing ${alloc.frame} B`);
check(`world.update allocates nothing to speak of (at most ${ALLOC_WORLD_BYTES} bytes per call)`, alloc.world <= ALLOC_WORLD_BYTES, alloc.world);
check(`drawing a frame allocates at most ${ALLOC_DRAW_BYTES} bytes at every level`, alloc.low <= ALLOC_DRAW_BYTES && alloc.medium <= ALLOC_DRAW_BYTES && alloc.high <= ALLOC_DRAW_BYTES, alloc);

// ---- the automatic mode, driven with forced frame times (its clock is the frame times it is fed)
const auto = await p.evaluate(() => {
  const g = __duel.game, q = g.quality, a = q.auto, top = q.rungs.length - 1, out = {};
  const start = (rung) => { a.rung = rung; a.fails.fill(0); a.ceiling = top; a.log.length = 0; a.changes = 0; q.set('auto'); };
  const feed = (ms, seconds) => { for (let t = 0; t < seconds * 1000; t += ms) q.frame(ms); };
  const name = () => q.rungs[q.rung][0] + (q.rungs[q.rung][1] < 1 ? '@' + q.rungs[q.rung][1] : '');

  start(top); feed(16.7, 20);
  out.steady = [q.level, a.changes];
  feed(1000, 20); feed(16.7, 3);
  out.hitches = [q.level, a.changes];
  feed(24, 1.2); out.oneSlowSecond = a.changes;         // a single slow second is not enough
  feed(24, 3); out.afterSlow = [name(), a.changes];
  feed(60, 1.6 + 1.2); out.verySlow = name();            // well under 30 fps: acted on within one window (plus the pause after a change)
  feed(60, 30); out.floor = [name(), q.rung, q.level];
  const n0 = a.changes; feed(60, 30); out.atFloorChanges = a.changes - n0;

  // manual levels are never changed by frame times
  q.set('high'); feed(60, 10); out.manual = [q.mode, q.level];

  // A machine that holds 60 fps at medium and below, and manages 26 ms a frame at high. A round starts every 20 s.
  start(top);
  let t = 0, nextRound = 20000; const times = [];
  const run = (seconds) => { const end = t + seconds * 1000; while (t < end) { const ms = q.level === 'high' ? 26 : 16.7; q.frame(ms); t += ms; if (t >= nextRound) { nextRound += 20000; const c = a.changes; g.emit('countdown', { round: 1 }); if (a.changes !== c) times.push(Math.round(t / 1000)); } } };
  run(20 * 60); const mid = a.changes; run(40 * 60);
  out.settle = { level: q.level, changes: a.changes, changesInLast40Min: a.changes - mid, ceiling: a.ceiling, fails: a.fails.slice(), upsAt: times, log: a.log.slice(0, 8) };
  // ... and one that can run everything: it climbs back from the bottom, one rung per round boundary
  start(0); t = 0; nextRound = 20000;
  const run2 = (seconds) => { const end = t + seconds * 1000; while (t < end) { q.frame(16.7); t += 16.7; if (t >= nextRound) { nextRound += 20000; g.emit('countdown', { round: 1 }); } } };
  run2(30); out.noUpYet = name(); run2(5 * 60); out.climbed = [q.level, a.changes];
  out.saved = JSON.parse(localStorage.getItem('dustdraw.v1'));
  q.set('auto');
  return out;
});
note('automatic mode: ' + JSON.stringify(auto));
check('auto: holds its level at a steady 60 fps', auto.steady[0] === 'high' && auto.steady[1] === 0, auto.steady);
check('auto: single very long frames (tab switches) are ignored', auto.hitches[0] === 'high' && auto.hitches[1] === 0, auto.hitches);
check('auto: one slow second does not change the level, a few do', auto.oneSlowSecond === 0 && auto.afterSlow[0] === 'medium' && auto.afterSlow[1] === 1, [auto.oneSlowSecond, auto.afterSlow]);
check('auto: frames under 30 fps are acted on at once', auto.verySlow === 'low', auto.verySlow);
check('auto: under frames that stay slow it goes down to reduced resolution at low and stops there', auto.floor[1] === 0 && auto.floor[2] === 'low' && auto.atFloorChanges === 0, [auto.floor, auto.atFloorChanges]);
check('auto: a level chosen by hand is not changed by slow frames', auto.manual[0] === 'high' && auto.manual[1] === 'high', auto.manual);
check('auto: on a machine that cannot hold high it settles on medium (few changes, then none)', auto.settle.level === 'medium' && auto.settle.changes <= 5 && auto.settle.changesInLast40Min === 0 && auto.settle.ceiling < 4, auto.settle);
check('auto: steps up happen only at a round boundary, and not in the first half minute', auto.noUpYet === 'low@0.45' && auto.settle.upsAt.length === auto.settle.log.filter((l) => l.to > l.from).length, [auto.noUpYet, auto.settle.upsAt]);
check('auto: a machine that can run everything climbs back to high', auto.climbed[0] === 'high' && auto.climbed[1] === 4, auto.climbed);
check('auto: where it settled is saved for the next visit', auto.saved.gfx === 'auto' && auto.saved.gfxAuto === 4, auto.saved);

await browser.close();
await env.finish();
