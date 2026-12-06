// Jump, air dash and vertical collision; the per-gun rules that depend on movement (spread, drop, delay, range);
// each gun's model and sound. One browser, a practice match with the bot switched off, in simulated time: the
// page's own frame loop is held and its clock replaced, so `__duel.step(dt)` is the only thing that advances it.
// Usage: node tools/tests/jump.mjs [port]
import { setup, check, note } from './lib.mjs';

const env = await setup(+process.argv[2] || 8823);
const page = await env.player('', {
  noPump: true, viewport: { width: 960, height: 600 },
  route: (p) => p.addInitScript(() => { window.requestAnimationFrame = () => 0; }),   // nothing but the test steps the game
});

// ---- helpers that live in the page ----
await page.evaluate(async () => {
  const phys = await import('/js/physics.js'), guns = await import('/js/guns.js');
  const g = __duel.game, CFG = __duel.CFG, T = g.THREE, me = g.me, C = g.controller, cols = g.world.colliders;
  g.renderer.shadowMap.enabled = false;
  let simMs = performance.now(); performance.now = () => simMs;
  const DT = 1 / 60;
  const tick = (n = 1) => { for (let i = 0; i < n; i++) { simMs += DT * 1000; __duel.step(DT); } };
  const X = window.X = { phys, guns, GUNS: guns.GUNS, g, CFG, T, me, C, cols, DT, tick, sfx: [], ev: [] };
  const sfx0 = g.sfx; g.sfx = (name, o) => { X.sfx.push(name); return sfx0(name, o); };
  for (const n of ['jump', 'land', 'dash', 'shot']) g.on(n, (d) => X.ev.push({ name: n, who: d.who === me ? 'me' : 'foe', speed: d.speed, shot: d.shot, t: g.time, air: d.who ? !d.who.grounded : false }));
  g.match.start({ mode: 'bot' });
  for (let i = 0; i < 2000 && !(g.match.phase === 'play' && g.match.protectLeft() === 0); i++) tick();
  g.stopBot(); g.foe.pos.set(9.5, 0, -21);          // the bot is off; its body is parked out of the way
  X.keys = (o) => { for (const k in C.input.keys) C.input.keys[k] = false; Object.assign(C.input.keys, o || {}); };
  // Stand the player somewhere, at rest, facing `yaw`, everything ready.
  X.put = (x, y, z, yaw = 0, gun = 0) => {
    X.keys(); C.input.fire = false;
    me.pos.set(x, y, z); me.yaw = yaw; me.pitch = 0; me.vy = 0; me.grounded = true; me.moveX = me.moveZ = 0; me.dashT = 0; me.dashCd = 0; me.airDashed = false;
    me.gun = gun; me.nextFireAt = 0; me.hp = CFG.HITS_TO_KILL; me.alive = true;
    tick(3);
  };
  X.overlaps = () => phys.cylinderOverlaps(cols, me.pos, CFG.PLAYER_RADIUS, CFG.PLAYER_HEIGHT, 0.01);
  X.box = (pred) => cols.find((c) => !c.noBlock && !c.noRay && pred(c));
  X.hay = (h, pred = () => true) => X.box((c) => c.tag === 'hay' && Math.abs(c.max.y - h) < 1e-6 && c.min.z > 0.6 && pred(c));
  // Walk forwards for `frames`, pressing jump at frame `j` and dash at frame `d`; samples height and overlap.
  // With `stop`, the keys are let go as soon as the player lands (so a landing on top of something is kept).
  X.run = (frames, j = -1, d = -1, hold = { KeyW: true }, stop = false) => {
    const r = { maxY: me.pos.y, minY: me.pos.y, air: 0, overlap: 0, landedAt: -1, y: [] };
    X.keys(hold);
    for (let f = 0; f < frames; f++) {
      if (f === j) C.input.jump = true;
      if (f === d) C.input.dash = true;
      const wasAir = !me.grounded; tick();
      r.y.push(me.pos.y); r.maxY = Math.max(r.maxY, me.pos.y); r.minY = Math.min(r.minY, me.pos.y);
      if (!me.grounded) r.air++; else if (wasAir && r.landedAt < 0) { r.landedAt = f; if (stop) X.keys(); }
      if (X.overlaps()) r.overlap++;
    }
    X.keys(); r.endY = me.pos.y; r.grounded = me.grounded; r.x = me.pos.x; r.z = me.pos.z;
    return r;
  };
  X.inSolid = (p) => cols.some((c) => !c.noRay && p.x > c.min.x && p.x < c.max.x && p.y > c.min.y && p.y < c.max.y && p.z > c.min.z && p.z < c.max.z);
});
const run = (fn, arg) => page.evaluate(fn, arg);

// ---------------------------------------------------------------------------------------------- controls and hints
const keysTest = await run(() => {
  const { me, C, tick, X: _ } = { ...X, X };
  X.put(0, 0, 9);
  const key = (type, code) => document.dispatchEvent(new KeyboardEvent(type, { code, bubbles: true }));
  const out = {};
  key('keydown', 'Space'); tick(4); out.spaceJumps = !me.grounded && me.dashT === 0 && me.dashCd === 0; key('keyup', 'Space'); tick(60);
  key('keydown', 'ShiftLeft'); tick(2); out.shiftDashes = me.dashT > 0 && me.grounded; key('keyup', 'ShiftLeft'); tick(40);
  me.dashCd = 0; key('keydown', 'ShiftRight'); tick(2); out.rightShiftToo = me.dashT > 0; key('keyup', 'ShiftRight'); tick(40);
  out.dashKey = document.getElementById('dash-key').textContent;
  out.pause = document.querySelector('#pause .keys').textContent;
  out.lobby = document.querySelector('#lobby .controls').textContent;
  return out;
});
check('Space jumps and does not dash', keysTest.spaceJumps, keysTest);
check('Shift (either one) dashes', keysTest.shiftDashes && keysTest.rightShiftToo, keysTest);
check('the on-screen hints say so: dash key label, pause card, lobby list', keysTest.dashKey === 'Shift' && /Space jump/.test(keysTest.pause) && /Shift dash/.test(keysTest.pause) && !/Space dash/.test(keysTest.pause)
  && /Space jump/.test(keysTest.lobby.replace(/\s+/g, ' ')) && /Shift dash/.test(keysTest.lobby.replace(/\s+/g, ' ')), [keysTest.dashKey, keysTest.pause, keysTest.lobby]);

// ---------------------------------------------------------------------------------------------- the jump itself
const jump = await run(() => {
  const { me, C, CFG, tick } = X;
  X.put(0, 0, 9); X.ev.length = 0; X.sfx.length = 0;
  const a = X.run(70, 0, -1, {});
  const ev = X.ev.map((e) => e.name + ':' + e.who).join(), sfx = X.sfx.filter((n) => n === 'jump' || n === 'land').join();
  // a second press in the air does nothing
  X.put(0, 0, 9);
  X.keys(); C.input.jump = true; tick(12); const vyBefore = me.vy; C.input.jump = true; tick(1); const vyAfter = me.vy;
  let maxY = 0; for (let i = 0; i < 70; i++) { C.input.jump = i < 20; tick(); maxY = Math.max(maxY, me.pos.y); if (me.grounded && i > 25) break; }
  // holding Space does not bounce: one press, one jump
  X.put(0, 0, 9); X.keys({ Space: true }); let jumps = 0, was = true;
  for (let i = 0; i < 150; i++) { tick(); if (was && !me.grounded) jumps++; was = me.grounded; }
  X.keys();
  // no jumping when the player may not act (countdown, dead, typing)
  X.put(0, 0, 9); X.g.match.typing = true; C.input.jump = true; tick(5); const typingJump = !me.grounded; X.g.match.typing = false; tick(60);
  return { a: { maxY: a.maxY, air: a.air / 60, endY: a.endY, grounded: a.grounded, minY: a.minY }, ev, sfx, vyBefore, vyAfter, maxY, jumps, typingJump, H: CFG.JUMP_HEIGHT };
});
check('a jump lifts the feet CFG.JUMP_HEIGHT and comes back down to the ground', Math.abs(jump.a.maxY - jump.H) < 0.03 && jump.a.endY === 0 && jump.a.grounded && jump.a.minY >= 0, jump.a);
check('it lasts well under a second (no float)', jump.a.air > 0.4 && jump.a.air < 0.85, jump.a.air);
check('jump and land events fire once each, with their sounds', jump.ev === 'jump:me,land:me' && jump.sfx === 'jump,land', [jump.ev, jump.sfx]);
check('there is no double jump: a press in the air changes nothing', jump.vyAfter < jump.vyBefore && Math.abs(jump.maxY - jump.H) < 0.03, [jump.vyBefore, jump.vyAfter, jump.maxY]);
check('holding Space gives one jump, not a bounce', jump.jumps === 1, jump.jumps);
check('no jump while the player may not act', jump.typingJump === false);

// ---------------------------------------------------------------------------------------------- landing on things
const land = await run(() => {
  const { me, C, CFG, tick, g } = X, d = g.world.dims, out = {};
  const low = X.hay(d.baleLow), tall = X.hay(d.baleTall, (c) => Math.abs(c.min.x - low.min.x) > 0.1 || true);
  out.low = low && [low.min.x, low.min.z, low.max.x, low.max.z, low.max.y];
  // onto the low bale from the +Z side
  const cx = (low.min.x + low.max.x) / 2;
  X.put(cx, 0, low.max.z + 1.3, 0);
  const up = X.run(60, 4, -1, undefined, true);
  out.onLow = { y: up.endY, grounded: up.grounded, overlap: up.overlap, inside: me.pos.z < low.max.z && me.pos.z > low.min.z };
  tick(30); out.staysOn = me.pos.y === low.max.y && me.grounded;
  // walking into it without jumping: blocked, still on the ground
  X.put(cx, 0, low.max.z + 1.3, 0);
  const walk = X.run(60);
  out.blocked = { y: walk.endY, z: me.pos.z, overlap: walk.overlap, stopsAt: low.max.z + CFG.PLAYER_RADIUS };
  // on top, walk off the far edge: falls to the ground, never inside the bale
  X.put(cx, low.max.y, (low.min.z + low.max.z) / 2, 0);
  out.startedOnTop = me.grounded && me.pos.y === low.max.y;
  const off = X.run(60);
  out.off = { y: off.endY, grounded: off.grounded, overlap: off.overlap, fell: off.air > 3, z: me.pos.z, past: low.min.z - CFG.PLAYER_RADIUS };
  // a tall stack cannot be jumped onto from the ground
  const t2 = X.box((c) => c.tag === 'hay' && Math.abs(c.max.y - d.baleTall) < 1e-6 && c.min.z > 3 && c.min.x > 0);
  let best = 0, ov = 0;
  for (const j of [0, 4, 8, 12]) for (const dd of [-1, j + 6, j + 14]) {
    X.put((t2.min.x + t2.max.x) / 2, 0, t2.max.z + 1.6, 0); const r = X.run(70, j, dd); best = Math.max(best, r.endY); ov += r.overlap;
  }
  out.tall = { best, ov, top: t2.max.y };
  // from the low bale the tall stack beside it CAN be reached (the one perch a jump opens up; see config.js JUMP_HEIGHT)
  const nb = X.box((c) => c.tag === 'hay' && Math.abs(c.max.y - d.baleTall) < 1e-6 && Math.abs(c.max.x - low.min.x) < 1e-6 && Math.abs(c.min.z - low.min.z) < 1e-6);
  if (nb) { X.put(low.min.x + 0.5, low.max.y, (low.min.z + low.max.z) / 2, Math.PI / 2); const r = X.run(60, 2, -1, undefined, true); out.perch = { y: r.endY, top: nb.max.y, overlap: r.overlap }; }
  // other low things: every blocking box whose top is under the jump height can be stood on
  const lowBoxes = X.cols.filter((c) => !c.noBlock && !c.noRay && c.min.y === 0 && c.max.y < CFG.JUMP_HEIGHT - 0.04 && c.max.y > 0.3 && c.max.x - c.min.x > 0.8 && c.max.z - c.min.z > 0.6 && c.tag !== 'hay' && c.min.z > 0);
  out.props = lowBoxes.map((c) => {
    let ok = false;
    for (const [sx, sz, yaw] of [[(c.min.x + c.max.x) / 2, c.min.z - 1.2, Math.PI], [(c.min.x + c.max.x) / 2, c.max.z + 1.2, 0], [c.min.x - 1.2, (c.min.z + c.max.z) / 2, -Math.PI / 2], [c.max.x + 1.2, (c.min.z + c.max.z) / 2, Math.PI / 2]]) {
      for (const j of [2, 6]) { if (ok) break; X.put(sx, 0, sz, yaw); if (X.overlaps() || Math.hypot(me.pos.x - sx, me.pos.z - sz) > 0.05) continue; const r = X.run(50, j, -1, undefined, true); ok = r.grounded && Math.abs(r.endY - c.max.y) < 1e-6 && r.overlap === 0; }
    }
    return { top: c.max.y, ok };
  });
  return out;
});
check('jumping at a low bale lands on top of it, and the player stays there', land.onLow.grounded && Math.abs(land.onLow.y - land.low[4]) < 1e-9 && land.onLow.inside && land.onLow.overlap === 0 && land.staysOn, land.onLow);
check('without the jump the bale is a wall', land.blocked.y === 0 && land.blocked.overlap === 0 && Math.abs(land.blocked.z - land.blocked.stopsAt) < 0.02, land.blocked);
check('walking off the edge falls back to the ground, never through the bale', land.startedOnTop && land.off.fell && land.off.y === 0 && land.off.grounded && land.off.overlap === 0 && land.off.z < land.off.past + 0.05, land.off);
check('a tall stack cannot be reached from the ground, with or without the air dash', land.tall.best === 0 && land.tall.ov === 0, land.tall);
check('the tall stack beside a low bale can be reached from that bale (the perch)', land.perch && Math.abs(land.perch.y - land.perch.top) < 1e-9 && land.perch.overlap === 0, land.perch);
check('the other low props (trough, barrels, table, bed) can each be stood on', land.props.length >= 4 && land.props.every((p) => p.ok), land.props);

// ---------------------------------------------------------------------------------------------- ceilings and windows
const ceil = await run(() => {
  const { me, C, CFG, tick, g } = X, d = g.world.dims, out = {}, H = CFG.PLAYER_HEIGHT;
  const doorZ = d.houseFrontZ + d.wall / 2;
  // under the door lintel
  X.put(0, 0, doorZ, 0); const a = X.run(60, 0, -1, {});
  out.door = { maxY: a.maxY, limit: d.door.height - H, overlap: a.overlap, endY: a.endY };
  // running at the doorway in mid-air: the lintel stops the body until it has dropped under it, then it goes in
  X.put(0, 0, d.houseFrontZ - 1.6, Math.PI); me.yaw = Math.PI; const b = X.run(90, 0);
  out.through = { overlap: b.overlap, z: me.pos.z, y: b.endY, inside: me.pos.z > d.interior.z0 };
  // inside: a plain jump clears the ceiling; from the table it does not, and the head stops at the ceiling
  X.put(0, 0, d.interior.z0 + 3, 0); const c = X.run(60, 0, -1, {});
  out.room = { maxY: c.maxY, overlap: c.overlap };
  const table = X.box((q) => q.tag === 'wood' && q.min.z > d.interior.z0 + 3 && q.max.y > 0.7 && q.max.y < 1 && q.min.y === 0 && q.max.z > d.interior.z1 - 0.5);
  X.put((table.min.x + table.max.x) / 2, table.max.y, table.max.z - 0.5, 0);
  out.onTable = me.grounded && me.pos.y === table.max.y;
  const e = X.run(70, 0, -1, {});
  out.table = { maxHead: e.maxY + H, ceiling: d.interior.ceiling, overlap: e.overlap, endY: e.endY, top: table.max.y, rose: e.maxY - table.max.y };
  // a window cannot be jumped through or sat in (its opening is lower than a standing body)
  const wx = d.window.x; let worstZ = 99, ov = 0, maxY = 0;
  for (const j of [0, 3, 6, 9, 12, 15]) for (const dd of [-1, j + 4, j + 10]) {
    X.put(wx, 0, d.houseFrontZ - 1.2, Math.PI); me.yaw = Math.PI; const r = X.run(70, j, dd);
    worstZ = Math.min(worstZ, d.houseFrontZ - me.pos.z); ov += r.overlap; maxY = Math.max(maxY, r.endY);
  }
  out.window = { closest: worstZ, ov, endY: maxY, radius: CFG.PLAYER_RADIUS };
  return out;
});
check('jumping in the doorway bumps the lintel: the head never goes above it', ceil.door.maxY <= ceil.door.limit + 1e-6 && ceil.door.maxY > ceil.door.limit - 0.02 && ceil.door.overlap === 0 && ceil.door.endY === 0, ceil.door);
check('a jump at the doorway from outside ends inside the house without ever overlapping the wall', ceil.through.inside && ceil.through.overlap === 0 && ceil.through.y === 0, ceil.through);
check('a jump from the table stops at the ceiling', ceil.onTable && ceil.table.maxHead <= ceil.table.ceiling + 1e-6 && ceil.table.maxHead > ceil.table.ceiling - 0.02 && ceil.table.overlap === 0 && Math.abs(ceil.table.endY - ceil.table.top) < 1e-9, ceil.table);
check('a jump from the floor of the house does not reach the ceiling', ceil.room.overlap === 0 && ceil.room.maxY > 1, ceil.room);
check('a window cannot be jumped through, with or without the air dash', ceil.window.closest >= ceil.window.radius - 0.01 && ceil.window.ov === 0 && ceil.window.endY === 0, ceil.window);

// ---------------------------------------------------------------------------------------------- air dash
const dash = await run(() => {
  const { me, C, CFG, tick } = X, out = {};
  // a dash in the air
  X.put(0, 0, 11, 0); X.ev.length = 0;
  X.keys({ KeyW: true }); C.input.jump = true; tick(10);
  const z0 = me.pos.z, y0 = me.pos.y; C.input.dash = true; tick(1);
  out.started = me.dashT > 0 && !me.grounded && me.airDashed; out.cd = me.dashCd;
  tick(Math.round(CFG.DASH_TIME * 60));
  out.dist = z0 - me.pos.z; out.stillAir = !me.grounded;
  // a second one in the same airtime is refused, even with the cooldown wiped
  me.dashCd = 0; C.input.dash = true; tick(2); out.second = me.dashT > 0;
  let frames = 0; while (!me.grounded && frames++ < 200) tick();
  out.dashEvents = X.ev.filter((e) => e.name === 'dash').length;
  // after landing it is available again
  tick(3); me.dashCd = 0; C.input.jump = true; tick(8); C.input.dash = true; tick(2); out.again = me.dashT > 0 && !me.grounded;
  while (!me.grounded) tick(); X.keys();
  // the same cooldown as on the ground: a ground dash, then a jump, cannot dash again in the air
  X.put(0, 0, 11, 0); X.keys({ KeyW: true }); C.input.dash = true; tick(Math.round(CFG.DASH_TIME * 60) + 2); C.input.jump = true; tick(6);
  const midAir = !me.grounded; C.input.dash = true; tick(8); out.afterGroundDash = { midAir, dashT: me.dashT, cd: me.dashCd };
  while (!me.grounded) tick(); X.keys();
  // not a hover: the whole jump with a dash at the top still ends quickly, and never rises above a plain jump
  X.put(0, 0, 11, 0); const r = X.run(90, 0, 18);
  out.hover = { air: r.air / 60, maxY: r.maxY };
  // the dash is usable every cooldown, so at most once per cooldown however long the fall (dropped from a height)
  X.put(-9, 9, 9, 0); me.grounded = false; let n = 0, t = 0; X.ev.length = 0;
  while (!me.grounded && t++ < 400) { C.input.dash = true; me.dashCd = 0; tick(); }
  out.fallDashes = X.ev.filter((e) => e.name === 'dash' && e.air).length;
  return out;
});
check('the dash works in the air and carries the player forwards', dash.started && dash.dist > 2 && dash.stillAir, dash);
check('it uses the same cooldown as the ground dash', Math.abs(dash.cd - (await run(() => X.CFG.DASH_COOLDOWN))) < 0.03, dash.cd);
check('a second dash in the same airtime is refused even when the cooldown is over', dash.second === false && dash.dashEvents === 1 && dash.fallDashes === 1, dash);
check('after landing the air dash is available again', dash.again);
check('a ground dash followed by a jump cannot dash again until the cooldown ends', dash.afterGroundDash.midAir && dash.afterGroundDash.dashT === 0 && dash.afterGroundDash.cd > 0.5, dash.afterGroundDash);
check('an air dash is not a hover: the jump still ends within a second and is no higher', dash.hover.air < 1.0 && dash.hover.maxY <= jump.H + 0.03, dash.hover);

// ---------------------------------------------------------------------------------------------- camera
const cam = await run(() => {
  const { me, C, CFG, tick, g, T, phys } = X, d = g.world.dims, camP = g.camera.position, out = { frames: 0, inSolid: 0, lost: 0, far: 0, worst: null };
  const head = new T.Vector3(), dir = new T.Vector3();
  const routes = [
    [0, 0, d.interior.z0 + 2.5, 0],                                  // middle of the room
    [d.interior.halfWidth - 0.6, 0, d.interior.z0 + 0.6, 0.6],       // a corner
    [0, 0, d.houseFrontZ + d.wall / 2, 0],                           // under the lintel
    [0, 0, d.houseFrontZ + d.wall / 2, Math.PI],                     // ... looking in
    [d.window.x, 0, d.interior.z0 + 0.5, 0],                         // at a window, inside
    [0, 0, d.houseFrontZ - 0.6, 0],                                  // back against the house front (roof edge above the camera)
  ];
  const low = X.hay(d.baleLow); routes.push([(low.min.x + low.max.x) / 2, low.max.y, (low.min.z + low.max.z) / 2, 0]);   // on a bale
  for (const [x, y, z, yaw] of routes) {
    X.put(x, y, z, yaw);
    for (let f = 0; f < 150; f++) {
      if (f % 45 === 5) C.input.jump = true;
      C.input.look(40, f % 30 < 15 ? -14 : 14);              // keep turning and nodding while it jumps
      if (f === 100) C.input.swap = true;
      tick(); out.frames++;
      head.set(me.pos.x, me.pos.y + CFG.EYE_HEIGHT, me.pos.z);
      if (X.inSolid(camP)) { out.inSolid++; out.worst = out.worst || { x, z, yaw, f, cam: camP.toArray() }; }
      dir.copy(camP).sub(head); const len = dir.length();
      if (len > 1e-3 && phys.raycast(X.cols, head, dir.multiplyScalar(1 / len), len - 0.02)) out.lost++;
      if (len > 3.2) out.far++;
    }
  }
  return out;
});
check('the camera is never inside a wall, ceiling or roof while the player jumps about indoors, in the doorway and on a bale', cam.inSolid === 0, cam);
check('... and the character is never lost: the line from the head to the camera stays clear, the camera stays close', cam.lost === 0 && cam.far === 0, cam);

// ---------------------------------------------------------------------------------------------- footsteps, poses
const feet = await run(() => {
  const { me, C, tick, g } = X, out = {}, st = g.chars.me._debug.st;
  X.put(0, 0, 11, 0); tick(20); X.sfx.length = 0;
  X.keys({ KeyW: true }); tick(60); out.walkSteps = X.sfx.filter((n) => n === 'step').length;
  X.sfx.length = 0; C.input.jump = true; let airSteps = 0, maxAir = 0, frames = 0;
  tick(2); while (!me.grounded && frames++ < 100) { X.sfx.length = 0; tick(); airSteps += X.sfx.filter((n) => n === 'step').length; maxAir = Math.max(maxAir, st.air); }
  out.airSteps = airSteps; out.maxAir = maxAir; out.landT = st.landT; out.landK = st.landK;
  tick(40); X.keys(); out.airAfter = st.air;
  return out;
});
check('footsteps sound while walking and not while in the air', feet.walkSteps >= 1 && feet.airSteps === 0, feet);
check('the character takes its airborne pose in the air, squashes on landing and returns to normal', feet.maxAir > 0.9 && feet.landT < 0.1 && feet.landK > 0.2 && feet.airAfter < 0.02, feet);

// ---------------------------------------------------------------------------------------------- spread by gun
const spread = await run(() => {
  const { me, C, CFG, tick, g, GUNS, T } = X, out = { table: GUNS.map((q) => !!q.spread), guns: [] };
  const ringEl = document.getElementById('spread'), ring = () => ({ on: ringEl.classList.contains('on'), w: parseFloat(ringEl.style.width) || 0, true: ringEl.classList.contains('true') });
  const dv = new T.Vector3(), sv = new T.Vector3();
  let lastErr = null; g.on('shot', ({ who, shot }) => { if (who !== me) return; const s = g.pistol.solve(me, C.aim); lastErr = dv.fromArray(shot.d).angleTo(sv.fromArray(s.d)); });
  const fire = () => { lastErr = null; me.nextFireAt = 0; g.pistol.fire(me, C.aim); for (let i = 0; i < 40 && lastErr === null; i++) tick(); return lastErr; };
  for (let i = 0; i < GUNS.length; i++) {
    const G = GUNS[i], r = { i, name: G.name };
    X.put(0, 0, 11, 0, i); tick(40);
    r.still = me.spread; r.ringStill = ring();
    const e0 = []; for (let k = 0; k < 6; k++) { X.put(0, 0, 11, 0, i); tick(30); e0.push(fire()); }
    r.errStill = Math.max(...e0);
    // walking sideways at full speed
    const eW = []; let sprW = 0;
    for (let k = 0; k < 14; k++) { X.put(0, 0, 11, 0, i); X.keys({ KeyD: true }); tick(25); sprW = me.spread; if (k === 0) r.ringWalk = ring(); eW.push(fire()); X.keys(); tick(20); }
    r.walk = sprW; r.errWalk = eW; r.errWalkMax = Math.max(...eW);
    // in the air
    const eA = []; let sprA = 0;
    for (let k = 0; k < 14; k++) { X.put(0, 0, 11, 0, i); C.input.jump = true; tick(14); sprA = me.spread; if (k === 0) r.ringAir = ring(); if (!G.delay) eA.push(fire()); while (!me.grounded) tick(); tick(20); }
    r.air = sprA; r.errAirMax = eA.length ? Math.max(...eA) : null; r.errAir = eA;
    // during a dash
    X.put(0, 0, 11, 0, i); C.input.dash = true; tick(4); r.dash = me.spread; tick(60);
    // how long after letting go of the key the shot is true again
    X.put(0, 0, 11, 0, i); X.keys({ KeyD: true }); tick(30); X.keys(); let n = 0; while (me.spread > 0 && n < 200) { tick(); n++; } r.settle = n / 60;
    r.cfg = G.spread;
    out.guns.push(r);
  }
  return out;
});
check('by the table, guns 1 to 3 have no spread and every later gun has', spread.table.slice(0, 3).every((v) => !v) && spread.table.length > 3 && spread.table.slice(3).every((v) => v), spread.table);
for (const r of spread.guns) {
  if (!r.cfg) {
    check(`gun ${r.i + 1} (${r.name}): no spread standing, walking, dashing or in the air; every shot goes exactly where the dot says; no ring`,
      r.still === 0 && r.walk === 0 && r.air === 0 && r.dash === 0 && r.errStill < 1e-9 && r.errWalkMax < 1e-9 && r.errAirMax < 1e-9 && !r.ringStill.on && !r.ringWalk.on && !r.ringAir.on, r);
  } else {
    const moved = r.errWalk.filter((e) => e > 1e-4).length, air = (r.errAir || []).filter((e) => e > 1e-4).length;
    check(`gun ${r.i + 1} (${r.name}): true only standing still (spread ${r.cfg.move} rad walking, ${r.cfg.air} in the air or dashing)`,
      r.still === 0 && r.errStill < 1e-9 && Math.abs(r.walk - r.cfg.move) < r.cfg.move * 0.1 && Math.abs(r.air - r.cfg.air) < 1e-6 && Math.abs(r.dash - r.cfg.air) < 1e-6
      && moved >= r.errWalk.length - 2 && r.errWalkMax <= r.cfg.move * 1.1 + 1e-6 && (r.errAirMax === null || (air >= r.errAir.length - 2 && r.errAirMax <= r.cfg.air + 1e-6)), r);
    check(`gun ${r.i + 1}: the shot is true again within a moment of stopping (${r.settle.toFixed(2)} s)`, r.settle > 0.05 && r.settle < r.cfg.settle + 0.35, r.settle);
    check(`gun ${r.i + 1}: the HUD ring is tight and marked true when still, wider when walking, widest in the air`,
      r.ringStill.on && r.ringStill.true && r.ringWalk.on && !r.ringWalk.true && r.ringWalk.w > r.ringStill.w + 6 && r.ringAir.w > r.ringWalk.w + 6, [r.ringStill, r.ringWalk, r.ringAir]);
  }
}

// ---------------------------------------------------------------------------------------------- ballistics per gun
const bal = await run(() => {
  const { me, C, CFG, tick, g, GUNS, DT } = X, out = [];
  for (let i = 0; i < GUNS.length; i++) {
    const G = GUNS[i], r = { i, name: G.name, delay: G.delay, drop: G.drop, range: G.range, speed: G.speed, cooldown: G.cooldown };
    // fired level down the open flank of the street, from the centre line towards -Z
    X.put(-9.3, 0, 21, 0, i); me.pitch = 0.02; tick(30);
    const t0 = g.time; me.nextFireAt = 0; C.input.fire = true; let fuseFrames = 0;
    while (g.pistol.bulletCount() === 0 && fuseFrames < 60) { tick(); fuseFrames++; }
    r.left = (fuseFrames - 1) * DT;                       // seconds between the pull and the bullet
    r.shotStamp = me.shotAt - t0; r.fuseStamp = me.fuseAt - t0;
    const b0 = g.pistol.debugBullets()[0]; r.gunOnBullet = b0 && b0.gun;
    // follow it: compare with the closed form, find where it ends
    let worst = 0, last = b0, frames = 0, v0 = b0.vel, o = b0.org;
    while (g.pistol.bulletCount() > 0 && frames++ < 400) {
      tick(); const b = g.pistol.debugBullets()[0]; if (!b) break;
      const t = b.t, ex = [o[0] + v0[0] * t, o[1] + v0[1] * t - 0.5 * G.drop * t * t, o[2] + v0[2] * t];
      worst = Math.max(worst, Math.hypot(b.pos[0] - ex[0], b.pos[1] - ex[1], b.pos[2] - ex[2])); last = b;
    }
    r.curveErr = worst; r.travel = last.travel; r.endY = last.pos[1]; r.launchSpeed = Math.hypot(...v0);
    r.fellBy = (o[1] + v0[1] * last.t) - last.pos[1];
    // fired up into the open sky: how far it goes before it is dropped
    C.input.fire = false; tick(5); X.put(-9.3, 0, 21, 0, i); me.pitch = 0.6; tick(20); me.nextFireAt = 0; C.input.fire = true;
    for (let f = 0; f < 60 && g.pistol.bulletCount() === 0; f++) tick();
    C.input.fire = false; let far = 0; for (let f = 0; f < 600 && g.pistol.bulletCount() > 0; f++) { far = g.pistol.debugBullets()[0].travel; tick(); }
    r.far = far;
    // the trigger held: time between the first two shots
    C.input.fire = false; tick(5); X.put(-9.3, 0, 21, 0, i); me.pitch = 0.4; X.ev.length = 0; C.input.fire = true;
    for (let f = 0; f < 60 * 6 && X.ev.filter((e) => e.name === 'shot').length < 2; f++) tick();
    C.input.fire = false; const sh = X.ev.filter((e) => e.name === 'shot'); r.gap = sh.length >= 2 ? sh[1].t - sh[0].t : null;
    tick(120);
    out.push(r);
  }
  // the delayed gun fires along the aim as it is when the shot leaves, not as it was at the pull
  const fl = GUNS.findIndex((q) => q.delay > 0);
  let turn = null;
  if (fl >= 0) {
    X.put(-9.3, 0, 21, 0, fl); tick(30); me.nextFireAt = 0; X.ev.length = 0; C.input.fire = true; tick(1); C.input.fire = false;
    const pulledYaw = me.yaw; me.yaw += 0.3; while (!X.ev.some((e) => e.name === 'shot')) tick();
    const d = X.ev.find((e) => e.name === 'shot').shot.d; turn = { shotYaw: Math.atan2(-d[0], -d[2]), pulledYaw, fusing: g.pistol.fusing(me) };
    // and a pending shot is dropped when the round ends
    tick(200); me.nextFireAt = 0; X.ev.length = 0; C.input.fire = true; tick(1); C.input.fire = false; const was = g.pistol.fusing(me); g.pistol.clear(); tick(40);
    turn.cancelled = was && X.ev.filter((e) => e.name === 'shot').length === 0;
  }
  return { guns: out, turn };
});
for (const r of bal.guns) {
  check(`gun ${r.i + 1} (${r.name}): bullet leaves at ${r.speed} m/s as that gun's bullet, ${r.delay ? r.delay + ' s after the pull' : 'at once'}`,
    Math.abs(r.launchSpeed - r.speed) < 1e-6 && r.gunOnBullet === r.i && Math.abs(r.left - r.delay) < 0.035 && (r.delay ? r.fuseStamp >= 0 && r.shotStamp >= r.delay - 0.02 : true), r);
  check(`gun ${r.i + 1}: it flies ${r.drop ? 'a curve that drops at ' + r.drop + ' m/s^2' : 'dead straight'} and follows the closed form to the millimetre`,
    r.curveErr < 0.003 && (r.drop ? r.fellBy > 0.3 : Math.abs(r.fellBy) < 1e-6), [r.curveErr, r.fellBy]);
  check(`gun ${r.i + 1}: fired into the open sky it goes its range (${r.range} m) and no further`, r.far <= r.range + 1e-6 && r.far > r.range - r.speed / 60 - 0.01 && r.travel <= r.range + 1e-6, [r.far, r.travel]);
  check(`gun ${r.i + 1}: one shot per pull, ${(r.cooldown + r.delay).toFixed(2)} s apart with the trigger held`, r.gap !== null && Math.abs(r.gap - (r.cooldown + r.delay)) < 0.06, r.gap);
}
check('guns get slower to fire, or otherwise harder, down the ladder: no two rows are the same', new Set(bal.guns.map((r) => [r.speed, r.drop, r.delay, r.range, r.cooldown].join())).size === bal.guns.length);
if (bal.turn) {
  check('a delayed shot leaves along the aim at the moment it fires (the player turned during the fuse)', Math.abs(bal.turn.shotYaw - (bal.turn.pulledYaw + 0.3)) < 0.06, bal.turn);
  check('a pending delayed shot is dropped when the round is cleared', bal.turn.cancelled);
}

// ---------------------------------------------------------------------------------------------- models and sounds
const looks = await run(async () => {
  const { me, C, tick, g, GUNS, T } = X, ch = g.chars.me, dbg = ch._debug, out = [];
  const side = () => { const m = me.muzzle; return (m.x - me.pos.x) * Math.cos(me.yaw) - (m.z - me.pos.z) * Math.sin(me.yaw); };
  const reach = () => { const m = me.muzzle; return Math.hypot(m.x - me.pos.x, m.z - me.pos.z); };
  for (let i = 0; i < GUNS.length; i++) {
    X.put(0, 0, 11, 0, i); C.shoulder = 1; tick(40);
    const geo = dbg.gunMesh.geometry, r = { i, id: geo.uuid, verts: geo.attributes.position.count, right: side(), reach: reach() };
    C.input.swap = true; tick(40); r.left = side(); r.hand = me.hand;
    // the bullet leaves from this gun's own muzzle
    me.nextFireAt = 0; X.ev.length = 0; g.pistol.fire(me, C.aim); for (let k = 0; k < 30 && !X.ev.some((e) => e.name === 'shot'); k++) tick();
    const s = X.ev.find((e) => e.name === 'shot'); r.fromMuzzle = s ? Math.hypot(s.shot.o[0] - me.muzzle.x, s.shot.o[2] - me.muzzle.z) : 99;
    C.input.swap = true; tick(40); r.back = side();
    const snd = await g.audio.debugRender('shot', { gun: GUNS[i] });
    r.snd = { rms: snd.rms, bad: snd.bad, peak: snd.peak, bright: snd.brightness };
    out.push(r);
  }
  const extra = {};
  for (const n of ['jump', 'land', 'fuse', 'promote']) { const s = await g.audio.debugRender(n, {}); extra[n] = s && s.rms > 1e-4 && s.bad === 0 && s.peak <= 1.5; }
  return { guns: out, extra, foeGeo: g.chars.foe._debug.gunMesh.geometry.uuid };
});
check('every gun has its own model in the hand', new Set(looks.guns.map((r) => r.id)).size === looks.guns.length && looks.guns.every((r) => r.verts > 30), looks.guns.map((r) => r.verts));
check('the muzzle is where that gun\'s barrel ends (long guns reach further than the pocket pistol)', Math.max(...looks.guns.map((r) => r.reach)) - Math.min(...looks.guns.map((r) => r.reach)) > 0.3 && looks.guns.every((r) => r.fromMuzzle < 0.3), looks.guns.map((r) => [+r.reach.toFixed(2), +r.fromMuzzle.toFixed(2)]));
check('the shoulder / gun-hand swap works with every gun', looks.guns.every((r) => r.right > 0.12 && r.left < -0.12 && r.hand === -1 && r.back > 0.12), looks.guns.map((r) => [+r.right.toFixed(2), +r.left.toFixed(2), +r.back.toFixed(2)]));
check('every gun has its own shot sound, none silent or broken', looks.guns.every((r) => r.snd.rms > 1e-3 && r.snd.bad === 0 && r.snd.peak < 1.5) && new Set(looks.guns.map((r) => r.snd.bright.toFixed(4))).size === looks.guns.length, looks.guns.map((r) => r.snd));
check('the jump, landing, fuse and promotion sounds render', Object.values(looks.extra).every(Boolean), looks.extra);

await env.finish();
