// Shared helpers for the Dustdraw scripted tests. Each test starts its own dev server and a
// headless Chromium, opens one browser context per player, and drives the real page.
import { createRequire } from 'node:module';
import { start } from '../dev-server.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const ARGS = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];

let passed = 0, failed = 0;
export function check(name, ok, detail) {
  if (ok) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (detail !== undefined ? '   -> ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); }
  return !!ok;
}
export const note = (t) => console.log('      ' + t);

export async function setup(port) {
  const server = await start(port);
  const browser = await chromium.launch({ args: ARGS });
  const base = 'http://localhost:' + port;
  const errors = [];
  const env = {
    server, browser, base, errors,
    // A new player in a browser context of their own (separate storage, so a separate identity).
    async player(name, opts = {}) {
      const ctx = await browser.newContext({ viewport: opts.viewport || { width: 480, height: 300 } });
      if (opts.storage) await ctx.addInitScript((s) => { for (const k of Object.keys(s)) if (localStorage.getItem(k) === null) localStorage.setItem(k, s[k]); }, opts.storage);
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push((name || 'page') + ': ' + e));
      page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|GL Driver|GPU stall/.test(m.text())) errors.push((name || 'page') + ' console: ' + m.text()); });
      if (opts.route) await opts.route(page);
      await page.goto(base + '/');
      await page.waitForFunction(() => window.__duel && window.__duel.game.lobby);
      // Headless rendering is software and can drop to a few frames a second on a busy machine, so the
      // tests do not rely on the frame rate: shadows are switched off and the game's own step function
      // is also called from a timer. Round and network timers are real-time either way.
      if (!opts.noPump) await page.evaluate(() => { __duel.game.renderer.shadowMap.enabled = false; setInterval(() => __duel.step(1 / 60), 16); });
      if (name) await page.fill('#name', name);
      page.who = name;
      return page;
    },
    async finish() {
      check('no page errors', errors.length === 0, errors.slice(0, 5));
      await browser.close(); server.close();
      console.log(`\n${failed ? 'FAILED' : 'OK'}: ${passed} passed, ${failed} failed`);
      process.exit(failed ? 1 : 0);
    },
  };
  return env;
}

// Wait until fn (run in the page) returns something truthy. Returns false on timeout instead of throwing.
export async function until(page, fn, arg, timeout = 15000) {
  try { await page.waitForFunction(fn, arg, { timeout, polling: 50 }); return true; } catch (e) { return false; }
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const snap = (page) => page.evaluate(() => {
  const g = __duel.game, m = g.match, P = (p) => ({ name: p.name, side: p.side, hp: p.hp, alive: p.alive, emote: p.emote, gun: p.gun, grounded: p.grounded, pos: p.pos.toArray().map((v) => +v.toFixed(2)), yaw: +p.yaw.toFixed(3) });
  return { inMatch: g.inMatch, phase: m.phase, mode: m.mode, round: m.round, score: { ...m.score }, outcome: m.outcome, result: m.result, rematch: { ...m.rematch }, peerGone: m.peerGone,
    spectating: m.spectating(), canAct: m.canAct(), me: P(g.me), foe: P(g.foe), linkOpen: !!(m.link && m.link.open), linkKind: m.link && m.link.kind };
});

// Shorter rounds so long tests finish quickly. Applied identically in every page given. COOLDOWN (seconds) is
// given to every gun on the ladder; everything else about the guns (delay, spread, drop, ...) is left as it is.
export async function quick(pages, over = {}) {
  const cfg = Object.assign({ COUNTDOWN_SECONDS: 0.4, END_SECONDS: 0.6, SPAWN_PROTECT: 0.15, COOLDOWN: 0.3 }, over);
  for (const p of pages) await p.evaluate(async (c) => {
    const { COOLDOWN, ...rest } = c; Object.assign(__duel.CFG, rest);
    const { GUNS } = await import('/js/guns.js'); for (const g of GUNS) g.cooldown = COOLDOWN;
  }, cfg);
}

// Records game events in the page so tests can ask what was emitted: window.__ev = [{name, ...}]
export async function recordEvents(page) {
  await page.evaluate(() => {
    if (window.__ev) return;
    const g = __duel.game; window.__ev = [];
    const who = (p) => (p === g.me ? 'me' : p === g.foe ? 'foe' : null);
    for (const n of ['countdown', 'roundStart', 'roundEnd', 'matchEnd', 'hit', 'chat', 'shot', 'promote', 'jump', 'land'])
      g.on(n, (d) => __ev.push({ name: n, round: g.match.round, victim: who(d.victim), winner: who(d.winner), loser: who(d.loser), who: who(d.who), draw: d.draw, won: d.won, text: d.text, from: d.from, to: d.to }));
  });
}
export const events = (page, name) => page.evaluate((n) => (window.__ev || []).filter((e) => !n || e.name === n), name);

// Both players press "Find a match" and end up in a match over the data channel.
export async function queueTogether(a, b) {
  await a.click('#find'); await sleep(300); await b.click('#find');
  const ok = (await until(a, () => __duel.game.inMatch && __duel.game.match.mode === 'net', null, 30000))
    && (await until(b, () => __duel.game.inMatch && __duel.game.match.mode === 'net', null, 30000));
  for (const p of [a, b]) await recordEvents(p);
  return ok;
}

// Finds two standing places 7 m apart on the street with nothing between them, using the map's own
// colliders (so it keeps working when the map changes). Returns [placeForSide0, placeForSide1].
export const findSpots = (page) => page.evaluate(async () => {
  const { raycast, resolveCylinder } = await import('/js/physics.js');
  const g = __duel.game, T = g.THREE, cols = g.world.colliders, b = g.world.bounds, half = 3.5;
  const free = (x, z) => { const p = new T.Vector3(x, 0, z); resolveCylinder(cols, p, 0.9, 1.8); return Math.hypot(p.x - x, p.z - z) < 1e-4 && x > b.minX + 1 && x < b.maxX - 1 && z > b.minZ + 1 && z < b.maxZ - 1; };
  const clear = (x, z) => { for (const dx of [-0.9, 0, 0.9]) for (const y of [0.4, 1, 1.5, 2]) { if (raycast(cols, new T.Vector3(x + dx, y, z + half + 1), new T.Vector3(0, 0, -1), 2 * half + 2)) return false; } return true; };
  for (const z of [6, -6, 9, -9, 3, -3, 12, -12, 0]) for (const x of [-3, 3, -5, 5, 0, -7, 7, -1.5, 1.5]) {
    if (free(x, z + half) && free(x, z - half) && clear(x, z)) return [[x, 0, z + half], [x, 0, z - half]];
  }
  return null;
});

// Puts each player on their spot (each browser moves only its own player) and waits until the
// other browser shows them there.
export async function place(a, b, spots) {
  const put = (p) => p.evaluate((s) => { const g = __duel.game, at = s[g.me.side]; g.me.pos.set(at[0], at[1], at[2]); g.me.vy = 0; g.me.grounded = true; g.me.yaw = g.me.side === 0 ? 0 : Math.PI; g.me.pitch = 0; }, spots);
  await put(a); await put(b);
  const seen = (p) => until(p, (s) => { const g = __duel.game, at = s[g.foe.side]; return Math.hypot(g.foe.pos.x - at[0], g.foe.pos.z - at[2]) < 0.15; }, spots, 15000);
  const ok = (await seen(a)) && (await seen(b));
  if (!ok) { // say what each browser shows, so a failure can be understood from the log
    const where = (p) => p.evaluate(() => { const g = __duel.game, m = g.match, f = (v) => v.toArray().map((x) => +x.toFixed(2)); return { phase: m.phase, round: m.round, side: g.me.side, me: f(g.me.pos), foe: f(g.foe.pos), meAlive: g.me.alive, grounded: g.me.grounded, keys: Object.keys(g.controller.input.keys).filter((k) => g.controller.input.keys[k]), link: !!(m.link && m.link.open) }; });
    note('place failed. spots ' + JSON.stringify(spots) + ' A ' + JSON.stringify(await where(a)) + ' B ' + JSON.stringify(await where(b)));
  }
  return ok;
}

// Turns the local player until the centre dot is on the opponent. Uses only the contracts:
// controller.aimRay() for where the dot points and me.muzzle for where the bullet leaves, and
// splits the difference so both the dot and the bullet's path cross the opponent's body.
export const aim = (page) => page.evaluate(async () => {
  const { raycast } = await import('/js/physics.js');
  const g = __duel.game, T = g.THREE, me = g.me, foe = g.foe, c = new T.Vector3(), far = new T.Vector3(), bd = new T.Vector3();
  const D0 = Math.hypot(foe.pos.x - me.pos.x, foe.pos.z - me.pos.z);
  me.yaw = Math.atan2(-(foe.pos.x - me.pos.x), -(foe.pos.z - me.pos.z)); me.pitch = 0;
  let uCam = 9, uBul = 9, vCam = 9;
  for (let i = 0; i < 12; i++) {
    for (let k = 0; k < 3; k++) __duel.step(1 / 60);
    const r = g.controller.aimRay(); c.set(foe.pos.x, foe.pos.y + 1.0, foe.pos.z);
    const hl = Math.hypot(r.dir.x, r.dir.z) || 1, rx = -r.dir.z / hl, rz = r.dir.x / hl;           // right of the dot's ray
    uCam = (c.x - r.origin.x) * rx + (c.z - r.origin.z) * rz;
    const h = raycast(g.world.colliders, r.origin, r.dir, 200);
    far.copy(h ? h.point : r.origin.clone().addScaledVector(r.dir, 200)); bd.copy(far).sub(me.muzzle).normalize();
    const bl = Math.hypot(bd.x, bd.z) || 1, bx = -bd.z / bl, bz = bd.x / bl;
    uBul = (c.x - me.muzzle.x) * bx + (c.z - me.muzzle.z) * bz;
    const dist = Math.hypot(c.x - r.origin.x, c.z - r.origin.z);
    vCam = (c.y - r.origin.y) - (r.dir.y / hl) * dist;                                             // how far above the ray the chest is
    me.yaw -= ((uCam + uBul) / 2) / D0; me.pitch += Math.atan2(vCam, dist) * 0.9;
    if (Math.abs(uCam + uBul) < 0.02 && Math.abs(vCam) < 0.05) break;
  }
  const ok = Math.abs(uCam) < 0.33 && Math.abs(uBul) < 0.33 && Math.abs(vCam) < 0.4;
  return { uCam: +uCam.toFixed(3), uBul: +uBul.toFixed(3), vCam: +vCam.toFixed(3), ok,
    why: ok ? undefined : { phase: g.match.phase, round: g.match.round, alive: [me.alive, foe.alive], pitch: +me.pitch.toFixed(3), y: [+me.pos.y.toFixed(2), +foe.pos.y.toFixed(2)], grounded: [me.grounded, foe.grounded], dist: +D0.toFixed(1), emote: [me.emote, foe.emote], spectating: g.match.spectating() } };
});

// Pulls the trigger through the real input path (controller.input.fire) until one shot leaves.
export const fireOnce = (page) => page.evaluate(async () => {
  const g = __duel.game, was = g.me.shotAt, t0 = performance.now();
  g.controller.input.fire = true;
  while (g.me.shotAt === was && performance.now() - t0 < 4000) await new Promise((r) => setTimeout(r, 16));
  g.controller.input.fire = false;
  return g.me.shotAt !== was;
});

export const waitPlay = (page, timeout = 15000) => until(page, () => { const m = __duel.game.match; return m.phase === 'play' && m.protectLeft() === 0; }, null, timeout);

// The shooter aims and fires until the victim has taken `hits` hits (or the round ends). Returns hits landed.
export async function shootAt(shooter, victim, hits = 1) {
  let landed = 0;
  for (let tries = 0; tries < hits + 3 && landed < hits; tries++) {
    const before = await victim.evaluate(() => __duel.game.me.hp);
    const a = await aim(shooter);
    if (!a.ok) note('aim did not settle: ' + JSON.stringify(a));
    if (!(await fireOnce(shooter))) { note('no shot left the gun'); continue; }
    if (await until(victim, (hp) => __duel.game.me.hp < hp, before, 3000)) landed++;
    await until(shooter, () => __duel.game.time >= __duel.game.me.nextFireAt || __duel.game.match.phase !== 'play', null, 5000);
  }
  return landed;
}

// Plays one whole round in which `winner` shoots `loser` down. Both must be in the same round.
export async function playRound(winner, loser, spots) {
  const inRound = (p) => until(p, () => ['countdown', 'play'].includes(__duel.game.match.phase), null, 15000);
  if (!(await inRound(winner)) || !(await inRound(loser))) return false;
  const r0 = await winner.evaluate(() => __duel.game.match.round);
  if (!(await place(winner, loser, spots))) { note('players did not appear on their spots'); return false; }
  if (!(await waitPlay(winner)) || !(await waitPlay(loser))) return false;
  const need = await loser.evaluate(() => __duel.game.me.hp);
  const landed = await shootAt(winner, loser, need);
  if (landed < need) return false;
  const done = (p) => until(p, (r) => { const m = __duel.game.match; return !!m.outcome || m.round > r || m.phase === 'over'; }, r0, 5000);
  return (await done(winner)) && (await done(loser));
}
