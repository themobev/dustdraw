// Dustdraw polish checks, one browser in a practice match: aim honesty around cover (the bullet never starts in or
// beyond geometry, a sight-line "peek" shot lands where the dot is and never comes from a fully hidden shooter),
// the "shot blocked" cue, the click-to-play / pause flow, held keys and trigger, settings, countdown and shot
// sounds, the emote delay, the frame loop surviving an error in one module, and a hidden tab still simulating.
// Usage: node tools/tests/polish.mjs [port]
import { setup, check, note, until, sleep, findSpots } from './lib.mjs';

const env = await setup(+process.argv[2] || 8821);
const p = await env.player('', { viewport: { width: 640, height: 360 } });

// ---- settings: sliders exist, apply, persist and are applied again on load ----
const base = await p.evaluate(() => __duel.game.controller.sensitivity);
await p.evaluate(() => {
  const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
  set('sens', 1.5); set('vol', 0.35);
  window.__lvl0 = document.getElementById('bot-level').value;
  const sel = document.getElementById('bot-level'); sel.value = 'easy'; sel.dispatchEvent(new Event('change', { bubbles: true }));
});
let st = await p.evaluate(() => ({ sens: __duel.game.controller.sensitivity, stored: JSON.parse(localStorage.getItem('dustdraw.v1')), label: document.getElementById('sens-val').textContent }));
check('the sensitivity slider changes the controller and is saved', Math.abs(st.sens - base * 1.5) < 1e-9 && st.stored.sens === 1.5 && st.stored.vol === 0.35 && st.label === '1.50×', st);
const lvl0 = await p.evaluate(() => window.__lvl0);
await p.reload(); await p.waitForFunction(() => window.__duel && window.__duel.game.lobby);
await p.evaluate(() => { __duel.game.renderer.shadowMap.enabled = false; setInterval(() => __duel.step(1 / 60), 16); });
st = await p.evaluate(() => ({ sens: __duel.game.controller.sensitivity, slider: +document.getElementById('sens').value, vol: +document.getElementById('vol').value }));
check('saved settings are applied when the page loads', Math.abs(st.sens - 1.5) < 1e-9 && st.slider === 1.5 && st.vol === 0.35, st);
const lvl = await p.evaluate((first) => ({ first, now: document.getElementById('bot-level').value, stored: JSON.parse(localStorage.getItem('dustdraw.v1')).bot }), lvl0);
check('the practice difficulty starts at normal, and a choice is saved and shown again after a reload', lvl.first === 'normal' && lvl.now === 'easy' && lvl.stored === 'easy', lvl);
await p.evaluate(() => { const el = document.getElementById('sens'); el.value = 1; el.dispatchEvent(new Event('input', { bubbles: true })); });

// ---- click to play: a match that starts without the browser granting the mouse ----
await p.evaluate(() => {
  const c = __duel.game.renderer.domElement; window.__realLock = c.requestPointerLock; window.__deny = true;
  c.requestPointerLock = function (...a) { return window.__deny ? Promise.reject(new DOMException('no gesture', 'NotAllowedError')) : window.__realLock.apply(c, a); };
  const played = window.__played = []; const play = __duel.game.audio.play; __duel.game.audio.play = function (name, o) { played.push(name); return play.call(this, name, o); };
  __duel.CFG.COUNTDOWN_SECONDS = 2;
});
await p.click('#sandbox');
await until(p, () => __duel.game.inMatch);
const lv = await p.evaluate(() => ({ bot: __duel.game.bot && __duel.game.bot.level, name: __duel.game.foe.name, sb: (__duel.step(1 / 60), document.getElementById('sb-foe').textContent) }));
check('practice starts at the chosen difficulty and the scoreboard names it', lv.bot === 'easy' && lv.name === 'Bot (easy)' && lv.sb === 'Bot (easy)', lv);
await p.evaluate(() => { __duel.game.stopBot(); }); // a quiet opponent for everything below
const card = () => p.evaluate(() => ({ shown: !document.getElementById('pause').classList.contains('hidden'), title: document.getElementById('pause-title').textContent, btn: document.getElementById('pause-resume').textContent, locked: __duel.game.controller.input.locked }));
await sleep(200);
let c = await card();
check('with no mouse capture the match opens on a "Click to play" card', c.shown && !c.locked && c.title === 'Click to play' && c.btn === 'Play', c);
await until(p, () => __duel.game.match.phase === 'play' && __duel.game.match.protectLeft() === 0, null, 8000);
const ticks = await p.evaluate(() => ({ tick: __played.filter((n) => n === 'tick').length, start: __played.filter((n) => n === 'roundstart').length }));
check('the countdown knocks once per second and the round bell rings once', ticks.tick === 2 && ticks.start === 1, ticks);
const shotBefore = await p.evaluate(() => { window.__deny = false; return __duel.game.me.shotAt; });
await p.click('#pause-resume');
check('the Play button captures the mouse', await until(p, () => __duel.game.controller.input.locked, null, 3000));
await sleep(150);
c = await card();
const afterClick = await p.evaluate(() => ({ fire: __duel.game.controller.input.fire, shotAt: __duel.game.me.shotAt, focus: document.activeElement && document.activeElement.tagName }));
check('that click hides the card, does not fire the pistol and leaves no button focused', !c.shown && !afterClick.fire && afterClick.shotAt === shotBefore && afterClick.focus !== 'BUTTON', [c, afterClick]);

// ---- Esc (pointer released): held keys and the trigger are let go, the card says Paused ----
await p.keyboard.down('KeyW'); await p.mouse.down();
const held = await p.evaluate(() => ({ w: !!__duel.game.controller.input.keys.KeyW, fire: __duel.game.controller.input.fire }));
await p.evaluate(() => document.exitPointerLock());
await until(p, () => !__duel.game.controller.input.locked);
await sleep(100);
const let_go = await p.evaluate(() => ({ w: !!__duel.game.controller.input.keys.KeyW, fire: __duel.game.controller.input.fire }));
c = await card();
check('losing the mouse releases held keys and the trigger and shows "Paused"', held.w && held.fire && !let_go.w && !let_go.fire && c.shown && c.title === 'Paused' && c.btn === 'Resume', [held, let_go, c]);
await p.mouse.up(); await p.keyboard.up('KeyW');
await sleep(1300); // browsers refuse to re-capture straight after an exit
await p.click('#pause-resume');
check('Resume captures the mouse again', await until(p, () => __duel.game.controller.input.locked, null, 3000));
await until(p, () => __duel.game.time >= __duel.game.me.nextFireAt, null, 4000);

// ---- sounds: one shot sound per shot; the trigger held through a round start does not fire by itself ----
const fired = await p.evaluate(async () => {
  const g = __duel.game; __played.length = 0; g.me.pitch = 0.6; const was = g.me.shotAt, t0 = performance.now();
  g.controller.input.fire = true;
  while (g.me.shotAt === was && performance.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 16));
  g.controller.input.fire = false; await new Promise((r) => setTimeout(r, 100));
  return { shot: g.me.shotAt !== was, sounds: __played.filter((n) => n === 'shot').length };
});
check('one pull, one shot, one shot sound', fired.shot && fired.sounds === 1, fired);

// ---- everything below drives the simulation by hand ----
await p.evaluate(() => {
  const real = performance.now.bind(performance); window.__skew = 0; window.__real = real;
  performance.now = () => (window.__hold !== undefined ? window.__hold : real()) + window.__skew; // lets the test end phases at will, or stop the clock
  __duel.CFG.END_SECONDS = 3;
});

// ---- the emote starts a moment after the kill, not with it ----
const em = await p.evaluate(async () => {
  const g = __duel.game; g.match.playerHit(g.foe, {}); g.match.playerHit(g.foe, {});
  const at0 = g.me.emote, phase = g.match.phase, out = g.match.outcome;
  window.__skew += 700; await new Promise((r) => setTimeout(r, 80)); const at700 = g.me.emote;
  return { at0, at700, phase, out };
});
check('the winner sees the kill first: the emote begins about half a second later', em.phase === 'end' && em.out === 'me' && !em.at0 && em.at700, em);
const noaim = await p.evaluate(() => getComputedStyle(document.getElementById('dot')).display);
check('no aim dot over the emote view', noaim === 'none', noaim);

// ---- the loser sees their own fall for the same beat, then the winner, and the round still ends on time ----
await p.evaluate(() => { window.__skew += 3000; });
await until(p, () => __duel.game.match.phase === 'countdown', null, 5000);
await p.evaluate(() => { window.__skew += 2100; });
await until(p, () => __duel.game.match.phase === 'play', null, 5000);
const fall = await p.evaluate(async () => {
  const g = __duel.game, m = g.match, tick = () => new Promise((r) => setTimeout(r, 60)), camTo = (q) => +g.camera.position.distanceTo(q.pos).toFixed(1);
  window.__skew += 1200; await tick();                       // past spawn protection
  window.__hold = window.__real();                           // from here the clock only moves when the test moves it
  m.playerHit(g.me, {}); m.playerHit(g.me, {}); await tick();
  const r = { phase: m.phase, out: m.outcome, at0: { spec: m.spectating(), emote: g.foe.emote, me: camTo(g.me), foe: camTo(g.foe) } };
  window.__skew += 300; await tick(); r.at300 = { spec: m.spectating(), emote: g.foe.emote, me: camTo(g.me) };
  window.__skew += 400; await tick(); r.at700 = { spec: m.spectating(), emote: g.foe.emote, foe: camTo(g.foe), watching: document.getElementById('watching').textContent };
  window.__skew += 2200; await tick(); r.at2900 = m.phase;
  window.__skew += 200; await tick(); await tick(); r.at3100 = m.phase;
  window.__skew += window.__hold - window.__real(); window.__hold = undefined;
  return r;
});
check('the loser\'s view stays on their own fall for about half a second', fall.phase === 'end' && fall.out === 'foe' && !fall.at0.spec && !fall.at0.emote && fall.at0.me < 6 && fall.at0.foe > 8 && !fall.at300.spec && fall.at300.me < 6, fall);
check('then it goes to the winner as the emote begins', fall.at700.spec && fall.at700.emote && fall.at700.foe < 5 && /^Watching /.test(fall.at700.watching), fall);
check('the end of the round still lasts CFG.END_SECONDS in all', fall.at2900 === 'end' && fall.at3100 === 'countdown', fall);
await p.evaluate(() => { __duel.game.controller.input.fire = true; });
await sleep(50);

// trigger held through the countdown
await until(p, () => __duel.game.match.phase === 'countdown', null, 5000);
const sh0 = await p.evaluate(() => { window.__skew += 2100; return __duel.game.me.shotAt; });
await until(p, () => __duel.game.match.phase === 'play', null, 5000);
await sleep(300);
const stale = await p.evaluate(async () => {
  const g = __duel.game, heldShot = g.me.shotAt;
  g.controller.input.fire = false; await new Promise((r) => setTimeout(r, 80));
  g.controller.input.fire = true; const t0 = performance.now();
  while (g.me.shotAt === heldShot && performance.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 16));
  g.controller.input.fire = false;
  return { heldShot, fresh: g.me.shotAt };
});
check('a trigger held since before the round began does not fire; a fresh pull does', stale.heldShot === sh0 && stale.fresh !== sh0, [sh0, stale]);
await p.evaluate(() => { window.__skew += 1500; });
await sleep(100);

// ---- aim honesty around cover ----
const scan = await p.evaluate(async () => {
  const { raycast } = await import('/js/physics.js');
  const g = __duel.game, T = g.THREE, me = g.me, cols = g.world.colliders, R = g.CFG.HIT_RADIUS;
  g.foe.pos.set(9.5, 0, -21);
  const out = { n: 0, inside: 0, beyond: 0, peek: 0, peekMiss: 0, ghost: 0, ghostGun: 0, reach: 0, blocked: 0, cueWrong: 0, bad: [] };
  const spots = [];
  for (let x = -4.6; x <= 4.61; x += 0.3) for (const z of [16.75, 17.1, 17.8]) spots.push([x, z, 0]);          // inside, along the front wall
  for (let x = -1.2; x <= 1.21; x += 0.3) for (const z of [15.3, 15.9, 16.4]) spots.push([x, z, 0]);          // in and around the doorway
  for (let x = 1.7; x <= 5.5; x += 0.35) spots.push([x, 6.15, 0]);                                           // behind the tall bales
  for (let z = 17.2; z <= 20; z += 0.4) spots.push([4.3, z, -Math.PI / 2]);                                  // the side window
  const o = new T.Vector3(), d = new T.Vector3(), chest = new T.Vector3(), v = new T.Vector3(), P = new T.Vector3(), B = new T.Vector3(), q = new T.Vector3();
  const inside = (pt) => cols.some((c) => !c.noRay && pt.x > c.min.x && pt.x < c.max.x && pt.y > c.min.y && pt.y < c.max.y && pt.z > c.min.z && pt.z < c.max.z);
  for (const [x, z, turn] of spots) for (const sh of [1, -1]) for (const yaw of [-0.8, -0.4, -0.15, 0.1, 0.35, 0.7]) for (const pitch of [-0.7, -0.2, 0, 0.12]) {
    me.pos.set(x, 0, z); me.yaw = yaw + turn; me.pitch = pitch; g.controller.shoulder = sh;
    g.time += 1; // more than the camera's "same shot" window: it cuts to the new place instead of easing
    for (let i = 0; i < 14; i++) __duel.step(1 / 60);
    if (Math.hypot(me.pos.x - x, me.pos.z - z) > 0.01) continue; // the spot was inside something
    const r = g.controller.aimRay(), h = raycast(cols, r.origin, r.dir, 150), tDot = h ? h.t : 150;
    P.copy(r.origin).addScaledVector(r.dir, tDot);
    const s = g.pistol.solve(me, r); o.fromArray(s.o); d.fromArray(s.d);
    const hb = raycast(cols, o, d, 150), tB = hb ? hb.t : 150; B.copy(o).addScaledVector(d, tB);
    chest.set(me.pos.x, 1.25, me.pos.z); v.copy(o).sub(chest); const reach = v.length(); v.normalize();
    const wall = reach > 1e-3 ? raycast(cols, chest, v, reach) : null;
    const rec = { x: +x.toFixed(2), z, sh, yaw: +(yaw + turn).toFixed(2), pitch, tDot: +tDot.toFixed(2), tB: +tB.toFixed(2), o: s.o.map((n) => +n.toFixed(2)) };
    const bad = (k) => { if (out.bad.length < 8) out.bad.push({ k, ...rec }); };
    out.n++;
    if (inside(o)) { out.inside++; bad('inside'); }
    if (wall && wall.t < reach - 0.08) { out.beyond++; bad('beyond'); }                   // the chest cannot see where the bullet starts
    // a sight-line shot: it starts on the dot's ray and runs along it
    const along = v.copy(o).sub(r.origin).dot(r.dir), peek = d.dot(r.dir) > 0.99999 && v.copy(r.origin).addScaledVector(r.dir, along).distanceTo(o) < 0.01 && o.distanceTo(me.muzzle) > 0.05;
    if (peek) { out.peek++; if (B.distanceTo(P) > 0.25 && !(tDot >= 150 && tB >= 150)) { out.peekMiss++; bad('peekMiss'); } }
    const reaches = tDot > 3 && tB > tDot - 0.5;
    if (reaches) { // the shot gets to what the dot is on: then someone a few metres down that line must be able to see some of the shooter
      out.reach++; let seen = false;
      P.copy(r.origin).addScaledVector(r.dir, Math.min(tDot, 4));
      const lx = -(P.z - me.pos.z), lz = P.x - me.pos.x, ll = Math.hypot(lx, lz) || 1;
      for (const hgt of [0.3, 0.7, 1.1, 1.4, 1.75]) { for (let lat = -R + 0.01; lat <= R; lat += 0.05) {
        q.set(me.pos.x + lx / ll * lat, hgt, me.pos.z + lz / ll * lat).sub(P); const L = q.length(); q.normalize();
        if (!raycast(cols, P, q, L - 0.02)) { seen = true; break; }
      } if (seen) break; }
      if (!seen) { if (peek) { out.ghost++; bad('ghost'); } else out.ghostGun++; }
    }
    const stopsShort = tDot > 3 && tB < Math.min(tDot, 40) - 1.5, cue = g.pistol.blocked(me, r);
    if (stopsShort) out.blocked++;
    if ((stopsShort && !cue) || (reaches && cue)) { out.cueWrong++; bad('cue'); }
  }
  return out;
});
note('aim scan: ' + JSON.stringify({ ...scan, bad: undefined }));
check('aim scan covered plenty of poses, with peek shots and blocked shots among them', scan.n > 2500 && scan.peek > 150 && scan.blocked > 100, scan.n);
check('no bullet starts inside geometry or beyond something the shooter cannot reach past', scan.inside === 0 && scan.beyond === 0, scan.bad);
check('every sight-line (peek) shot lands where the dot is', scan.peekMiss === 0, scan.bad);
// (A shot from the gun itself can come from a body that is a few centimetres short of visible, because the muzzle is
// held just in front of the hit cylinder; that is tolerated but must stay rare.)
check('no sight-line shot reaches its mark from a shooter who is completely behind cover', scan.ghost === 0 && scan.ghostGun < scan.reach * 0.03, scan.bad);
check('the "shot blocked" answer matches what the bullet would do', scan.cueWrong === 0, scan.bad);

// ---- the gun hand follows the shoulder, so both shoulders shoot alike ----
// The house front is the same seen in a mirror (door in the middle, a window either side), so every pose there has
// a mirror image; a right-shoulder pose and its mirror image over the left shoulder must give the same kind of shot.
const mirror = await p.evaluate(() => {
  const g = __duel.game, T = g.THREE, me = g.me, o = new T.Vector3(), d = new T.Vector3(), v = new T.Vector3();
  const spots = [];
  for (let x = -4.6; x <= 4.61; x += 0.3) for (const z of [16.75, 17.1, 17.8]) spots.push([x, z]);
  for (let x = -1.2; x <= 1.21; x += 0.3) for (const z of [15.3, 15.9, 16.4]) spots.push([x, z]);
  const res = {}; let differ = 0;
  const kinds = { 1: [], '-1': [] };
  for (const sh of [1, -1]) {
    const out = res[sh] = { n: 0, gun: 0, peek: 0, wall: 0, blocked: 0, side: 0 };
    for (const [x0, z] of spots) for (const yaw0 of [-0.8, -0.4, -0.15, 0, 0.15, 0.4, 0.8]) for (const pitch of [-0.7, -0.2, 0, 0.12]) {
      const x = x0 * sh, yaw = yaw0 * sh;
      me.pos.set(x, 0, z); me.yaw = yaw; me.pitch = pitch; g.controller.shoulder = sh; g.time += 1;
      for (let i = 0; i < 14; i++) __duel.step(1 / 60);
      if (Math.hypot(me.pos.x - x, me.pos.z - z) > 0.01) { kinds[sh].push('x'); continue; }
      const r = g.controller.aimRay(), s = g.pistol.solve(me, r); o.fromArray(s.o); d.fromArray(s.d); out.n++;
      const along = v.copy(o).sub(r.origin).dot(r.dir), peek = d.dot(r.dir) > 0.99999 && v.copy(r.origin).addScaledVector(r.dir, along).distanceTo(o) < 0.01 && o.distanceTo(me.muzzle) > 0.05;
      const kind = peek ? 'peek' : o.distanceTo(me.muzzle) < 0.01 ? 'gun' : 'wall'; out[kind]++; kinds[sh].push(kind);
      if (g.pistol.blocked(me, r)) out.blocked++;
      // the muzzle is on the camera's side of the body
      if (((me.muzzle.x - me.pos.x) * Math.cos(me.yaw) - (me.muzzle.z - me.pos.z) * Math.sin(me.yaw)) * sh > 0.15) out.side++;
    }
  }
  for (let i = 0; i < kinds[1].length; i++) if (kinds[1][i] !== kinds[-1][i]) differ++;
  g.controller.shoulder = 1;
  return { right: res[1], left: res[-1], differ };
});
note('mirrored aim scan: ' + JSON.stringify(mirror));
const near = (a, b) => Math.abs(a - b) <= Math.max(6, 0.08 * Math.max(a, b));
check('the revolver is on the camera\'s side of the body over either shoulder', mirror.right.side === mirror.right.n && mirror.left.side === mirror.left.n && mirror.left.n > 2500, mirror);
check('mirrored poses give the same shots over the left shoulder as over the right (sight-line, blocked, into-the-wall)',
  mirror.left.n === mirror.right.n && near(mirror.left.peek, mirror.right.peek) && near(mirror.left.blocked, mirror.right.blocked) && near(mirror.left.wall, mirror.right.wall) && mirror.differ < mirror.right.n * 0.02, mirror);

// the hand-over itself: quick, the muzzle crosses in front of the body without a jump, and a shot fired half-way is an ordinary shot
const swap = await p.evaluate(() => {
  const g = __duel.game, me = g.me, right = () => (me.muzzle.x - me.pos.x) * Math.cos(me.yaw) - (me.muzzle.z - me.pos.z) * Math.sin(me.yaw);
  me.pos.set(0, 0, 9); me.yaw = 0; me.pitch = 0; g.controller.shoulder = 1; g.time += 1; for (let i = 0; i < 20; i++) __duel.step(1 / 60);
  const r = { from: right(), frames: 0, maxStep: 0, hand: 0, mid: null };
  g.controller.input.swap = true; let prev = me.muzzle.clone();
  for (let i = 0; i < 40; i++) {
    __duel.step(1 / 60);
    r.maxStep = Math.max(r.maxStep, me.muzzle.distanceTo(prev)); prev.copy(me.muzzle);
    if (i === 5) { const s = g.pistol.solve(me, g.controller.aimRay()); r.mid = Math.hypot(s.o[0] - me.muzzle.x, s.o[1] - me.muzzle.y, s.o[2] - me.muzzle.z); }
    if (!r.frames && right() < -0.3) r.frames = i + 1;
  }
  r.to = right(); r.hand = me.hand; g.controller.input.swap = true; for (let i = 0; i < 30; i++) __duel.step(1 / 60); r.back = right();
  return r;
});
check('Q hands the revolver across in about a fifth of a second, without the muzzle jumping', swap.from > 0.3 && swap.to < -0.3 && swap.back > 0.3 && swap.hand === -1 && swap.frames > 4 && swap.frames <= 16 && swap.maxStep < 0.2 && swap.mid < 0.01, swap);

// ---- the character: few draw calls, and planted feet that stay put ----
const figure = await p.evaluate(() => {
  const g = __duel.game, T = g.THREE, c = g.chars.foe, J = c._debug.joints, v = new T.Vector3(), out = { meshes: 0, slip: {} };
  c.group.traverse((o) => { if (o.isMesh) out.meshes++; });
  const pl = { pos: new T.Vector3(0, 0, 8), yaw: 0, pitch: 0, speed: 0, moveX: 0, moveZ: 0, dashT: 0, shotAt: -99, hitAt: -99, diedAt: -99, alive: true, emote: false, hand: 1 };
  const cases = { forward: [0, -1, 5.2], back: [0, 1, 5.2], right: [1, 0, 5.2], left: [-1, 0, 5.2], diagonal: [0.707, -0.707, 5.2], jog: [0, -1, 2.6] };
  for (const name in cases) {
    const [mx, mz, sp] = cases[name], dt = 1 / 120; let time = 50, slip = 0, t = 0;
    pl.pos.set(0, 0, 8); pl.moveX = mx * sp; pl.moveZ = mz * sp; pl.speed = sp; c._debug.st.init = false;
    const prev = { L: null, R: null };
    for (let i = 0; i < 120 * 4; i++) {
      time += dt; pl.pos.x += pl.moveX * dt; pl.pos.z += pl.moveZ * dt; c.update(dt, time, pl); c.group.updateMatrixWorld(true);
      for (const k of ['L', 'R']) {
        const planted = i > 120 && c._debug.gait[k].lift === 0; (k === 'L' ? J.ftL : J.ftR).getWorldPosition(v);
        if (planted && prev[k]) { slip += Math.hypot(v.x - prev[k].x, v.z - prev[k].z); t += dt; }
        prev[k] = planted ? { x: v.x, z: v.z } : null;
      }
    }
    out.slip[name] = +(slip / t / sp).toFixed(2); // planted-foot slide as a fraction of the travel speed
  }
  c._debug.st.init = false;
  return out;
});
note('character: ' + figure.meshes + ' meshes; planted-foot slide as a fraction of speed: ' + JSON.stringify(figure.slip));
check('a character is at most 24 draw calls', figure.meshes > 10 && figure.meshes <= 24, figure.meshes);
check('planted feet slide by under 15% of the travel speed, running, backing up, strafing and diagonally', Object.values(figure.slip).every((x) => x < 0.15), figure.slip);

// a sight-line shot's trail is not drawn beside the shooter's head: it becomes visible past the cover, on the true path
const trail = await p.evaluate(async () => {
  const { raycast } = await import('/js/physics.js');
  const g = __duel.game, me = g.me, T = g.THREE, tracers = () => g.scene.children.filter((m) => m.isMesh && m.visible && m.material.blending === T.AdditiveBlending && m.material.vertexColors && m.geometry.index);
  const tryAt = (x, z, yaw, sh, wantPeek, pitch = 0) => {
    me.pos.set(x, 0, z); me.yaw = yaw; me.pitch = pitch; g.controller.shoulder = sh; g.time += 1.2; for (let i = 0; i < 14; i++) __duel.step(1 / 60);
    const r = g.controller.aimRay(), s = g.pistol.solve(me, r), peek = Math.hypot(s.o[0] - me.muzzle.x, s.o[1] - me.muzzle.y, s.o[2] - me.muzzle.z) > 0.25;
    if (peek !== wantPeek || g.pistol.blocked(me, r)) return null;
    const o = new T.Vector3().fromArray(s.o), d = new T.Vector3().fromArray(s.d);
    const far = raycast(g.world.colliders, o, d, 5); if (far) return null;   // (a shot with room to fly)
    if (!g.pistol.fire(me, r)) return null;
    let first = null, onPath = true;
    for (let i = 0; i < 12 && first === null; i++) { g.pistol.update(1 / 240); const t = tracers(); if (t.length) { const m = t[0], tail = m.position.clone().addScaledVector(d, -m.scale.z); first = tail.distanceTo(o); onPath = tail.clone().sub(o).cross(d).length() < 0.01; } }
    g.pistol.clear(); for (let i = 0; i < 30; i++) g.pistol.update(1 / 60);
    return { first: first === null ? -1 : +first.toFixed(2), onPath };
  };
  let peek = null, plain = null;
  search: for (const z of [16.75, 17.1, 16.4, 15.9]) for (let x = -4.6; x <= 4.6; x += 0.15) for (const yaw of [-0.8, -0.4, -0.15, 0.15, 0.4, 0.8]) for (const pitch of [0, -0.2, 0.12]) for (const sh of [1, -1]) {
    peek = tryAt(x, z, yaw, sh, true, pitch); if (peek) break search;
  }
  plain = tryAt(0, 9, 0, 1, false, 0.4);
  g.controller.shoulder = 1;
  return { peek, plain };
});
check('a peek shot\'s trail starts past the cover on the bullet\'s true line; an ordinary shot\'s starts at the gun', trail.peek && trail.plain && trail.peek.onPath && trail.peek.first >= 1.5 && trail.plain.onPath && trail.plain.first < 0.1, trail);

// ---- the cue on screen: on when blocked, off in the open, and steady while the aim sweeps across an edge ----
const cue = await p.evaluate(async () => {
  const g = __duel.game, me = g.me, el = document.getElementById('blocked'), on = () => el.classList.contains('on');
  const settle = (n) => { for (let i = 0; i < n; i++) __duel.step(1 / 60); };
  // find a blocked pose by the left window: left shoulder, looking out to the right
  let found = null;
  for (let x = -4.6; x <= -1.4 && !found; x += 0.2) for (const yaw of [-0.9, -0.7, -0.5, -0.3]) {
    me.pos.set(x, 0, 17.4); me.yaw = yaw; me.pitch = 0; g.controller.shoulder = -1; g.time += 1; settle(14);
    if (g.pistol.blocked(me, g.controller.aimRay())) { found = { x, yaw }; break; }
  }
  if (!found) return { found };
  settle(30); const shown = on();
  me.pos.set(0, 0, 9); me.yaw = 0; me.pitch = 0.5; g.controller.shoulder = 1; g.time += 1; settle(40); const open = on();
  // sweep slowly across the pose that was blocked and count how often the cue changes
  me.pos.set(found.x, 0, 17.4); g.controller.shoulder = -1; g.time += 1; me.pitch = 0;
  let flips = 0, was = false, onFrames = 0;
  for (let i = 0; i < 360; i++) { me.yaw = found.yaw - 0.45 + 0.9 * i / 360; __duel.step(1 / 60); const now = on(); if (now !== was) flips++; was = now; if (now) onFrames++; }
  return { found, shown, open, flips, onFrames };
});
check('the cue shows on the dot when the shot would be blocked and not in the open', cue.found && cue.shown && !cue.open, cue);
check('the cue does not flicker while the aim sweeps past an edge', cue.found && cue.onFrames > 10 && cue.flips <= 4, cue);

// ---- camera: through the doorway without jumping to the head, and never inside geometry ----
const camera = await p.evaluate(() => {
  const g = __duel.game, T = g.THREE, me = g.me, cols = g.world.colliders, cam = g.camera, k = g.controller.input.keys, v = new T.Vector3();
  const inside = (pt) => cols.some((c) => !c.noRay && pt.x > c.min.x && pt.x < c.max.x && pt.y > c.min.y && pt.y < c.max.y && pt.z > c.min.z && pt.z < c.max.z);
  const clips = () => { // is the lens, or any corner of the near plane, inside something?
    const nh = cam.near * Math.tan(cam.fov * Math.PI / 360), nw = nh * cam.aspect;
    for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, 0]]) { v.set(sx * nw, sy * nh, sx || sy ? -cam.near : 0).applyQuaternion(cam.quaternion).add(cam.position); if (inside(v)) return true; }
    return false;
  };
  const run = (start, yaw, keys, frames, turn, sh) => {
    me.pos.set(start[0], 0, start[1]); me.yaw = yaw; me.pitch = 0; g.controller.shoulder = sh; g.time += 1;
    for (const c in k) k[c] = false; for (let i = 0; i < 20; i++) __duel.step(1 / 60);
    for (const c of keys) k[c] = true;
    const r = { clip: 0, minDist: 9, maxJump: 0, hidden: 0 }; let prev = null;
    for (let i = 0; i < frames; i++) {
      me.yaw += turn / 60; me.pitch = turn ? Math.sin(i / 23) * 0.9 : 0; __duel.step(1 / 60);
      const view = g.controller.view; if (clips()) r.clip++; if (view.fade < 0.3) r.hidden++;
      r.minDist = Math.min(r.minDist, view.dist); if (prev !== null) r.maxJump = Math.max(r.maxJump, Math.abs(view.dist - prev)); prev = view.dist;
    }
    for (const c in k) k[c] = false;
    return r;
  };
  const out = { door: [], clip: 0 };
  for (const sh of [1, -1]) for (const x of [-0.25, 0, 0.25]) {
    out.door.push(run([x, 13.2], Math.PI, ['KeyW'], 110, 0, sh));   // walking in, facing the house
    out.door.push(run([x, 19], 0, ['KeyW'], 110, 0, sh));           // walking out, facing the street
    out.door.push(run([x, 13.6], 0, ['KeyS'], 72, 0, sh));         // backing in while watching the street
  }
  // turning on the spot beside windows, the doorway and the bales: how often the camera moves more than 0.6 m in one
  // frame beyond what the turn itself explains, with the look-ahead (TUNE.FEELERS) and without it
  const P = new T.Vector3(), TU = g.controller.TUNE;
  const jumps = () => { let n = 0;
    for (const at of [[-3, 16.8], [3, 16.75], [0, 16.1], [0, 15.7], [3.6, 6.1], [4.3, 18.5], [-0.9, 16.6], [0, 17.2]]) for (const sh of [1, -1]) for (const rate of [1.5, -1.5]) {
      me.pos.set(at[0], 0, at[1]); me.yaw = 0; me.pitch = 0; g.controller.shoulder = sh; g.time += 1;
      for (let i = 0; i < 20; i++) __duel.step(1 / 60);
      P.copy(cam.position);
      for (let i = 0; i < 270; i++) {
        me.yaw += rate / 60; __duel.step(1 / 60); if (clips()) out.clip++;
        const a = rate / 60, c = Math.cos(a), s = Math.sin(a), rx = P.x - me.pos.x, rz = P.z - me.pos.z;
        if (Math.hypot(cam.position.x - (me.pos.x + rx * c + rz * s), cam.position.y - P.y, cam.position.z - (me.pos.z - rx * s + rz * c)) > 0.6) n++;
        P.copy(cam.position);
      }
    }
    return n; };
  out.jumps = jumps();
  const F = TU.FEELERS, TR = TU.TUCK_IN_RATE; TU.FEELERS = []; TU.TUCK_IN_RATE = 1e9; out.jumpsBefore = jumps(); TU.FEELERS = F; TU.TUCK_IN_RATE = TR;
  // turning on the spot, looking up and down, in the tight places
  for (const at of [[-3, 16.8], [3, 16.75], [0, 16.1], [4.4, 22.6], [-4.5, 16.7], [3.6, 6.1], [4.3, 18.5], [0.5, 16.6]]) for (const sh of [1, -1]) out.clip += run(at, 0, [], 200, 3.2, sh).clip;
  return out;
});
const worst = camera.door.reduce((a, r) => ({ clip: a.clip + r.clip, minDist: Math.min(a.minDist, r.minDist), maxJump: Math.max(a.maxJump, r.maxJump), hidden: a.hidden + r.hidden }), { clip: 0, minDist: 9, maxJump: 0, hidden: 0 });
note('door runs: ' + JSON.stringify(camera.door.map((r) => [+r.minDist.toFixed(2), +r.maxJump.toFixed(2), r.hidden])));
check('through the doorway (in, out, backing in; both shoulders) the camera stays back and never jumps to the head', worst.minDist > 1.4 && worst.maxJump < 0.45 && worst.hidden === 0, worst);
note('turning beside openings: ' + camera.jumps + ' single-frame camera jumps over 0.6 m (' + camera.jumpsBefore + ' without the look-ahead)');
check('turning beside a window or the doorway, the camera comes in ahead of the frame instead of snapping', camera.jumps <= 3 && camera.jumpsBefore >= 20, [camera.jumps, camera.jumpsBefore]);
check('the camera is never inside geometry: doorway runs and turning on the spot in tight places', worst.clip === 0 && camera.clip === 0, [worst.clip, camera.clip]);

// ---- an error in one module does not stop the frame loop, and is reported once ----
const before = env.errors.length;
const loop = await p.evaluate(async () => {
  const g = __duel.game, real = g.hud.update; g.hud.update = () => { throw new Error('polish-test-boom'); };
  const t0 = g.time, cam0 = g.camera.position.clone();
  g.me.pos.set(2, 0, 9); g.time += 1; for (let i = 0; i < 20; i++) __duel.step(1 / 60);
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  g.hud.update = real;
  return { advanced: g.time - t0 > 1.3, camMoved: g.camera.position.distanceTo(cam0) > 1 };
});
await sleep(100);
const mine = env.errors.slice(before).filter((e) => /polish-test-boom/.test(e)).length;
for (let i = env.errors.length - 1; i >= 0; i--) if (/polish-test-boom/.test(env.errors[i])) env.errors.splice(i, 1);
check('a module that throws does not stop the frame loop (time and camera carry on) and is logged once', loop.advanced && loop.camMoved && mine === 1, [loop, mine]);

// ---- a hidden tab still simulates: bullets fly and can hit ----
const hidden = await p.evaluate(async () => {
  const g = __duel.game;
  for (let i = 1; i < 9999; i++) clearInterval(i);            // stop the test's own pump (the game's timers are restarted below by hand)
  return 'cleared';
});
note('timers ' + hidden);
// The page's own intervals were cleared with the pump, so load a fresh page for this check.
const p2 = await env.player('', { viewport: { width: 480, height: 300 }, noPump: true });
await p2.click('#sandbox');
await until(p2, () => __duel.game.match.phase === 'play' && __duel.game.match.protectLeft() === 0, null, 15000);
const clearSpots = await findSpots(p2);
const hid = await p2.evaluate(async (spots) => {
  const g = __duel.game; g.stopBot();
  g.me.pos.fromArray(spots[g.me.side]); g.foe.pos.fromArray(spots[g.foe.side]);
  window.requestAnimationFrame = () => 0;                      // what a hidden tab does: no more frames
  await new Promise((r) => setTimeout(r, 300));
  const t0 = g.time; await new Promise((r) => setTimeout(r, 400)); const frozen = g.time - t0;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
  const hp0 = g.me.hp, o = g.foe.pos.clone(); o.y += 1.3; const d = g.me.pos.clone(); d.y += 1.0; d.sub(o).normalize(); o.addScaledVector(d, 0.6);
  g.foe.authoritative = true; g.pistol.spawnRemote({ o: o.toArray(), d: d.toArray() }, g.foe);
  const t1 = g.time; await new Promise((r) => setTimeout(r, 1500));
  return { frozen, ran: g.time - t1, hp0, hp: g.me.hp, left: g.pistol.bulletCount() };
}, clearSpots);
check('with no animation frames and the tab hidden the simulation keeps going', hid.frozen < 0.01 && hid.ran > 0.8, hid);
check('a bullet fired at a hidden player still arrives and hits', hid.hp === hid.hp0 - 1 && hid.left === 0, hid);

await env.finish();
