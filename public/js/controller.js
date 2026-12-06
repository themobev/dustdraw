// Input, movement and the over-the-shoulder camera.
// Contract: createController(game) -> {
//   input: { fire:boolean (trigger held), locked:boolean, keys:{} , look(dx,dy) }   // tests may write to these
//   update(dt, me, canAct)             // applies look always; walking, jumping and dashing only when canAct.
//                                      // Gravity always applies. Space jumps (once, from the ground), Shift dashes
//                                      // (on the ground or once per airtime). Height lives in me.pos.y / me.vy /
//                                      // me.grounded; the numbers are CFG.JUMP_HEIGHT, GRAVITY, AIR_* (config.js)
//   updateCamera(dt, target, spectate) // places game.camera behind target's shoulder, never inside geometry
//   aimRay() -> { origin:Vector3, dir:Vector3 }   // through the centre dot
//   addRecoil(pitch, yaw), shake(amount)
// }
// Optional extras (not required by anyone):
//   sensitivity            mouse-look multiplier, default 1
//   shoulder               +1 = camera over the right shoulder, -1 = left (read/write); swapShoulder() toggles (Q).
//                          update() copies it to me.hand, so the character holds the revolver on that side
//   input.dash, input.jump, input.swap   one-shot flags (set true to dash / jump / swap shoulder on the next
//                          update), input.dx/dy
//   Emits the game events jump {who} and land {who, speed} for the local player.
//   view                   read-only snapshot of the camera rig for tests and the HUD: { head, pivot, dist, wantDist,
//                          sideFrac, fade, radius, emote, tucked }
//   The camera also has a framing for the moment after the local player is shot down (TUNE.FALL_*): updateCamera
//   uses it whenever its target is not alive and it is not spectating.
//   TUNE                   the tunables below (live: changing a value takes effect immediately)
//   aim                    { origin, dir }: the same ray as aimRay() but the live vectors, no copies (read-only;
//                          for per-frame use). lock(): ask the browser for the mouse (must be called from a click).
//   canLock                false on browsers without pointer lock (the HUD then says so)
//
// How the camera stays out of walls. The camera is treated as a small axis-aligned cube big enough to hold the
// near plane's corners at any rotation plus the shake offset. Each frame that cube is swept through the map along
// a chain that starts where it is known to be free: (1) the middle of the character's head (always inside the
// collision cylinder, so always clear), (2) sideways to the shoulder, (3) up, (4) back along the view direction.
// Every leg stops short of whatever it touches, so the camera can never end up inside or see through geometry,
// and the shoulder pivot cannot poke through a wall the player is leaning on. Finally the straight line from the
// head to the camera is checked and the camera pulled in until it is clear, so the character is never hidden
// behind a door jamb. Pulling in is instant (it has to be); easing back out is gradual. To keep that instant pull
// from being seen as a jump when the player turns beside an opening, the same reach is also measured a little to
// ahead of the turn (where it will be TUNE.FEELERS seconds from now) and the camera starts to come in before the edge. Where pulling in could be
// avoided by sitting closer to straight behind the head (walking through a doorway), the shoulder offset is
// tucked in instead: a small sideways slide rather than a jump to the head and back.
import * as THREE from 'three';
import { CFG } from './config.js';
import { moveCylinder, sweepBox, stepVertical } from './physics.js';
import { lookDir } from './state.js';

export const TUNE = {
  // ---- look ----
  SENS: 0.0022,          // radians per pixel of mouse movement at sensitivity 1
  PITCH_MAX: 1.3,        // how far up / down you can look (radians)
  MOUSE_SPIKE: 600,      // ignore single mouse events larger than this many pixels (browser pointer-lock glitches)
  LOCK_RETRY_MS: 1300,   // a refused mouse capture is tried once more after this long (see lock())

  // ---- movement ----
  ACCEL: 70,             // m/s^2 towards the wanted velocity while a direction is held (0 to walk speed in ~0.07 s)
  DECEL: 45,             // m/s^2 when no direction is held (stop in ~0.12 s)
  DASH_EXIT_SPEED: 1.0,  // speed carried out of a dash, as a multiple of walk speed
  DASH_BUFFER: 0.12,     // a dash pressed this many seconds before the cooldown ends still fires
  JUMP_BUFFER: 0.1,      // a jump pressed this many seconds before landing still fires on touchdown
  COYOTE: 0.08,          // seconds after walking off an edge during which the jump still works
                         //   (jump height, gravity and air control are shared with the bot: CFG in config.js)

  // ---- shoulder camera ----
  FOV: 68,               // vertical field of view in degrees (null leaves the camera's own value alone)
  DASH_FOV: 4,           // extra degrees while dashing (0 to disable)
  DIST: 2.3,             // camera distance behind the shoulder pivot
  SIDE: 0.6,             // shoulder pivot offset to the side of the head centre
  UP: 0.14,              // shoulder pivot height above CFG.EYE_HEIGHT
  SQUEEZE_LIFT: 0.3,     // extra height when a wall squeezes the side offset to nothing (keeps the dot off the head)
  SWAP_RATE: 11,         // shoulder swap blend speed (1/s); higher is snappier
  EASE_OUT_RATE: 5,      // how fast the camera drifts back out after being pushed in (1/s)
  SIDE_OUT_RATE: 3.5,    // how fast the side offset recovers after being squeezed (fraction per second)
  TUCK_POOR: 0.7,        // when geometry would pull the camera in below this fraction of DIST, try tucking the
                         //   shoulder offset in instead (doorways). 0 disables tucking altogether
  TUCK_GOOD: 0.92,       // ... and tuck only as far as needed to get back to this fraction of DIST
  TUCK_GAIN: 0.6,        // metres of distance tucking must win to be worth doing (a wall right behind wins nothing)
  TUCK_IN_RATE: 16,      // how fast the shoulder slides in when a tuck begins (fraction of the offset per second)
  FEELERS: [0.03, 0.07, 0.12, 0.18], // seconds ahead of a turn at which the camera's reach is also tested, so it starts
                         //   coming in before the turn swings it into a window frame or door jamb ([] disables
                         //   this: the camera then snaps in on the frame it would touch)
  FEELER_SPEED: 9,       // m/s: the camera may be this much further out per second the turn still needs to reach such an
                         //   edge. Lower = comes in more gently (and needs longer FEELERS to do it)
  FEELER_MAX: 0.8,       // radians: never looks further round than this
  FEELER_MIN_TURN: 0.25, // rad/s: slower turns than this do not look ahead (walking straight through a doorway)
  FEELER_IN_RATE: 14,    // m/s cap on how fast that anticipating pull-in moves the camera (a real obstacle is instant)
  SKIN: 0.02,            // gap left between the camera cube and whatever it touched
  MARGIN: 0.04,          // slack added round the near plane when sizing the camera cube
  FADE_FAR: 1.15,        // character fully visible when the camera is at least this far from the head
  FADE_NEAR: 0.6,        // and fully faded at this distance
  OCCLUDE_ALPHA: 0.35,   // fade to this when the character's body is on the centre dot (only if setFade exists)
  OCCLUDE_RADIUS: 0.3,   // how close the dot ray must pass to the character's axis to count as "on the dot"
  HIDE_BELOW: 0.2,       // without setFade: hide the character when the fade drops below this (show again above +0.1)
  TELEPORT: 3,           // a target that moves further than this in one frame is a teleport: snap, do not swoop

  // ---- emote / spectate framing ----
  EMOTE_DIST: 3.4,       // distance in front of the celebrating character
  EMOTE_UP: -0.25,       // look-at height relative to CFG.EYE_HEIGHT (chest)
  EMOTE_PITCH: -0.14,    // camera looks slightly down at them
  EMOTE_ORBIT_START: -0.5, // radians off dead-ahead where the orbit starts
  EMOTE_ORBIT_SPEED: 0.3,  // radians per second
  EMOTE_BLEND: 0.7,      // seconds to swing from the shoulder view to the front view (and back)

  // ---- the beat on your own character after losing a round (before the view goes to the winner) ----
  FALL_PITCH: -1.2,      // the view tips down to at least this (radians), so the body, which falls backwards, stays in frame
  FALL_UP: 0.4,          // extra pivot height
  FALL_DIST: 2.7,        // camera distance
  FALL_SIDE: 0.4,        // fraction of the shoulder offset kept
  FALL_BLEND: 0.3,       // seconds to get there

  // ---- recoil ----
  KICK_RATE: 38,         // how sharply the kick is applied (1/s); 38 means most of it lands within ~50 ms
  RECOVER_PITCH: 0.72,   // fraction of the vertical kick that settles back on its own (the rest is climb)
  RECOVER_YAW: 0.5,      // same for the sideways kick
  RECOVER_RATE: 6.5,     // settle speed (1/s); about 0.35 s to come most of the way back

  // ---- shake ----
  SHAKE_POS: 0.04,       // metres at full trauma (also reserved in the camera cube so shake cannot clip)
  SHAKE_ROT: 0.022,      // radians at full trauma
  SHAKE_DECAY: 2.2,      // trauma lost per second (shake(1) lasts about 0.45 s)
  SHAKE_FREQ: 31,        // wobble speed
};

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (x) => { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); };
const expo = (rate, dt) => 1 - Math.exp(-rate * dt);

export function createController(game) {
  const canvas = game.renderer.domElement, cam = game.camera;

  // ------------------------------------------------------------------ input
  const input = {
    fire: false, locked: false, keys: {}, dx: 0, dy: 0, dash: false, jump: false, swap: false,
    look(dx, dy) { this.dx += dx; this.dy += dy; },
  };
  const typing = (e) => { const t = e.target && e.target.tagName; return t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT'; };
  const release = () => { for (const k in input.keys) input.keys[k] = false; input.fire = false; input.dash = input.jump = input.swap = false; input.dx = input.dy = 0; };

  // Every path that captures the mouse goes through here, so the mouse always feels the same: raw input (no OS
  // acceleration) where the browser supports it, the ordinary kind otherwise. Browsers only grant this from a
  // click or key press; when they refuse, nothing happens and the HUD keeps its "click to play" card up.
  const canLock = typeof canvas.requestPointerLock === 'function';
  let lockRetry = 0;
  function lock(isRetry) {
    if (!canLock || document.pointerLockElement === canvas) return;
    const plain = () => { try { const q = canvas.requestPointerLock(); if (q && q.catch) q.catch(() => {}); } catch (err) { /* refused */ } };
    // Chrome refuses to capture the mouse again for about a second after Esc released it. A click on "Resume"
    // inside that second would do nothing, so try once more shortly after (the click still counts by then).
    const again = () => {
      if (isRetry) return;
      clearTimeout(lockRetry);
      lockRetry = setTimeout(() => { if (game.inMatch && !input.locked && document.hasFocus() && running()) lock(true); }, TUNE.LOCK_RETRY_MS);
    };
    try {
      const p = canvas.requestPointerLock({ unadjustedMovement: true });
      if (p && p.catch) p.catch((err) => { if (err && err.name === 'NotSupportedError') plain(); else again(); });
    } catch (err) { plain(); }
  }
  // a round is on (not the lobby, not the result screen, where the mouse is needed for the buttons)
  const running = () => !game.match || (game.match.phase !== 'over' && game.match.phase !== 'idle');
  canvas.addEventListener('click', () => { if (game.inMatch && !input.locked && running()) lock(); });
  document.addEventListener('pointerlockchange', () => {
    input.locked = document.pointerLockElement === canvas;
    if (!input.locked) release(); // menu up (Esc) or focus gone: nothing stays held
    else { // a button that was clicked to get here must not keep the keyboard (Space / Enter would press it again)
      const a = document.activeElement; if (a && a !== document.body && a.blur && a.id !== 'talk-in') a.blur();
    }
  });
  document.addEventListener('mousemove', (e) => {
    if (!input.locked) return;
    const mx = e.movementX || 0, my = e.movementY || 0;
    if (Math.abs(mx) > TUNE.MOUSE_SPIKE || Math.abs(my) > TUNE.MOUSE_SPIKE) return;
    input.look(mx, my);
  });
  canvas.addEventListener('mousedown', (e) => { if (input.locked && e.button === 0) input.fire = true; });
  document.addEventListener('mouseup', (e) => { if (e.button === 0) input.fire = false; });
  canvas.addEventListener('contextmenu', (e) => { if (input.locked) e.preventDefault(); });
  document.addEventListener('keydown', (e) => {
    if (typing(e)) return;
    if (!e.repeat) {
      if (e.code === 'Space') input.jump = true;
      if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') input.dash = true;
      if (e.code === 'KeyQ') input.swap = true;
    }
    input.keys[e.code] = true;
    if (e.code === 'Space' && game.inMatch) e.preventDefault(); // do not scroll the page / press focused buttons
  });
  document.addEventListener('keyup', (e) => { input.keys[e.code] = false; });
  window.addEventListener('blur', release);
  document.addEventListener('visibilitychange', () => { if (document.hidden) release(); });

  // ------------------------------------------------------------------ movement state
  let dashX = 0, dashZ = -1, dashWant = 0;       // dash direction; seconds a buffered dash press stays valid
  let prevSpace = false, prevShift = false, prevQ = false;
  let jumpWant = 0, coyote = 0;                   // seconds a buffered jump press stays valid; seconds of coyote time left
  let kickP = 0, kickY = 0, recP = 0, recY = 0;   // recoil still to apply; recoil still to settle back
  let lastX = 0, lastZ = 0, haveLast = false;

  function update(dt, me, canAct) {
    const k = input.keys;
    // A round reset teleports the player: forget recoil in flight so it does not drift the fresh view.
    if (haveLast && (me.pos.x - lastX) ** 2 + (me.pos.z - lastZ) ** 2 > TUNE.TELEPORT * TUNE.TELEPORT) { kickP = kickY = recP = recY = 0; dashWant = 0; jumpWant = 0; }

    // ---- look (always) ----
    const sens = TUNE.SENS * api.sensitivity;
    const mp = -input.dy * sens, my = -input.dx * sens;
    input.dx = input.dy = 0;
    // Pulling the mouse down while the view is settling uses up the automatic settle, so the two never add up
    // to an over-correction; likewise sideways.
    if (mp < 0 && recP > 0) recP = Math.max(0, recP + mp);
    if (my * recY < 0) recY = Math.abs(my) >= Math.abs(recY) ? 0 : recY + my;
    let pitch = me.pitch + mp, yaw = me.yaw + my;
    const ka = expo(TUNE.KICK_RATE, dt), ra = expo(TUNE.RECOVER_RATE, dt);
    const dp = kickP * ka, dy = kickY * ka;
    kickP -= dp; kickY -= dy; pitch += dp; yaw += dy;
    recP += dp * TUNE.RECOVER_PITCH; recY += dy * TUNE.RECOVER_YAW;
    const rp = recP * ra, ry = recY * ra;
    recP -= rp; recY -= ry; pitch -= rp; yaw -= ry;
    me.pitch = clamp(pitch, -TUNE.PITCH_MAX, TUNE.PITCH_MAX); me.yaw = yaw;

    // ---- shoulder swap (Q) ----
    const q = !!k.KeyQ;
    if (input.swap || (q && !prevQ)) api.shoulder = -api.shoulder;
    prevQ = q; input.swap = false;
    me.hand = api.shoulder < 0 ? -1 : 1;   // the gun hand follows the camera shoulder, so the barrel stays near the sight line

    // ---- walk and dash ----
    me.dashCd = Math.max(0, me.dashCd - dt);
    const space = !!k.Space, shift = !!(k.ShiftLeft || k.ShiftRight);
    if (input.jump || (space && !prevSpace)) jumpWant = TUNE.JUMP_BUFFER;
    if (input.dash || (shift && !prevShift)) dashWant = TUNE.DASH_BUFFER;
    prevSpace = space; prevShift = shift; input.dash = input.jump = false;

    // ---- jump, gravity, landing (before the horizontal move, so that move happens at this frame's height) ----
    const colliders = game.world.colliders;
    if (me.grounded) { coyote = TUNE.COYOTE; me.airDashed = false; } else coyote = Math.max(0, coyote - dt);
    if (canAct && jumpWant > 0 && (me.grounded || coyote > 0)) {
      jumpWant = 0; coyote = 0; me.grounded = false; me.vy = Math.sqrt(2 * CFG.GRAVITY * CFG.JUMP_HEIGHT);
      game.emit('jump', { who: me });
    }
    if (!canAct) jumpWant = 0;
    const landed = stepVertical(colliders, me, dt, CFG.GRAVITY * (me.dashT > 0 && !me.grounded ? CFG.AIR_DASH_GRAVITY : 1));
    if (landed) game.emit('land', { who: me, speed: landed });
    jumpWant = Math.max(0, jumpWant - dt);
    const air = !me.grounded;

    let vx = me.moveX, vz = me.moveZ;             // me.moveX/Z is the velocity state (so a spawn reset zeroes it)
    let stepX = 0, stepZ = 0;
    if (canAct) {
      const f = (k.KeyW ? 1 : 0) - (k.KeyS ? 1 : 0), r = (k.KeyD ? 1 : 0) - (k.KeyA ? 1 : 0);
      const s = Math.sin(me.yaw), c = Math.cos(me.yaw), l = Math.hypot(f, r) || 1;
      const wx = (-s * f + c * r) / l, wz = (-c * f - s * r) / l, moving = f !== 0 || r !== 0;
      if (dashWant > 0 && me.dashCd <= 0 && me.dashT <= 0 && !(air && me.airDashed)) {
        dashWant = 0; me.dashT = CFG.DASH_TIME; me.dashCd = CFG.DASH_COOLDOWN;
        if (air) { me.airDashed = true; me.vy *= CFG.AIR_DASH_VY; }   // the one air dash of this airtime
        if (moving) { dashX = wx; dashZ = wz; } else { dashX = -s; dashZ = -c; }
        game.emit('dash', { who: me });
      }
      let left = dt;
      if (me.dashT > 0) {
        const td = Math.min(left, me.dashT);
        stepX += dashX * CFG.DASH_SPEED * td; stepZ += dashZ * CFG.DASH_SPEED * td;
        me.dashT -= td; left -= td;
        vx = dashX * CFG.DASH_SPEED; vz = dashZ * CFG.DASH_SPEED;
        if (me.dashT <= 1e-6) { me.dashT = 0; vx = dashX * CFG.WALK_SPEED * TUNE.DASH_EXIT_SPEED; vz = dashZ * CFG.WALK_SPEED * TUNE.DASH_EXIT_SPEED; }
      }
      if (left > 0) {
        const tx = wx * (moving ? CFG.WALK_SPEED : 0), tz = wz * (moving ? CFG.WALK_SPEED : 0);
        const ex = tx - vx, ez = tz - vz, e = Math.hypot(ex, ez), maxDv = (moving ? TUNE.ACCEL * (air ? CFG.AIR_CONTROL : 1) : TUNE.DECEL * (air ? CFG.AIR_DRAG : 1)) * left;
        if (e <= maxDv) { vx = tx; vz = tz; } else { vx += ex / e * maxDv; vz += ez / e * maxDv; }
        stepX += vx * left; stepZ += vz * left;
      }
    } else { // look-only: stop where you stand
      me.dashT = 0; dashWant = 0;
      const sp = Math.hypot(vx, vz), drop = TUNE.DECEL * (air ? CFG.AIR_DRAG : 2) * dt;
      if (sp <= drop) { vx = vz = 0; } else { vx -= vx / sp * drop; vz -= vz / sp * drop; }
      stepX = vx * dt; stepZ = vz * dt;
    }
    dashWant = Math.max(0, dashWant - dt);

    const px = me.pos.x, pz = me.pos.z;
    moveCylinder(colliders, me.pos, stepX, stepZ);
    if (dt > 1e-5) {
      // What actually happened this frame, so the walk animation and the network see sliding / being blocked.
      const ax = (me.pos.x - px) / dt, az = (me.pos.z - pz) / dt;
      me.speed = Math.hypot(ax, az);
      if (me.dashT > 0) { me.moveX = ax; me.moveZ = az; }
      else {
        // Keep the intended velocity unless a wall took some of it away (then keep only what survived).
        const blocked = Math.abs(ax * dt - stepX) > 1e-5 || Math.abs(az * dt - stepZ) > 1e-5;
        if (blocked) { const sp = Math.hypot(vx, vz), asp = Math.hypot(ax, az); if (asp > sp && asp > 0) { vx = ax / asp * sp; vz = az / asp * sp; } else { vx = ax; vz = az; } }
        me.moveX = vx; me.moveZ = vz;
      }
    }
    lastX = me.pos.x; lastZ = me.pos.z; haveLast = true;
  }

  // ------------------------------------------------------------------ camera state
  const head = new THREE.Vector3(), pivot = new THREE.Vector3(), camPos = new THREE.Vector3(), lastHead = new THREE.Vector3();
  const dir = new THREE.Vector3(), tmp = new THREE.Vector3(), aimOrigin = new THREE.Vector3(), aimDir = new THREE.Vector3(0, 0, -1);
  const RIGHT = new THREE.Vector3(), UP = new THREE.Vector3(0, 1, 0), DOWN = new THREE.Vector3(0, -1, 0);
  let lastId = null, lastTime = -99;
  let shoulderCur = 1;      // blended shoulder side, -1..1
  let sideFrac = 1;         // how much of the wanted side offset is in use (squeezed by walls), eased back out
  let liftCur = 0;          // squeeze lift in use
  let distCur = TUNE.DIST;  // camera distance in use
  let mix = 0, emoteT = 0;  // 0 = shoulder view, 1 = emote framing; seconds the emote has been showing
  let lastYaw = 0, turnCur = 0; // the target's yaw last frame; its smoothed turn rate (rad/s)
  let fallMix = 0;          // 0 = shoulder view, 1 = looking down at my own fallen character
  let fadeCur = 1, hidden = false, fadedChar = null;
  let tucked = false;       // the shoulder offset is being held in so the camera can stay back (see leg 1)
  const sideV = new THREE.Vector3(), back = new THREE.Vector3();
  let trauma = 0, shakeT = 0, fovCur = 0;
  const view = { head, pivot, dist: 0, wantDist: 0, sideFrac: 1, fade: 1, radius: 0.2, emote: 0 };

  function losClear(colliders, to) { // is the straight line from the head to `to` free?
    tmp.subVectors(to, head); const len = tmp.length();
    if (len < 1e-4) return true;
    tmp.multiplyScalar(1 / len);
    return sweepBox(colliders, head, tmp, len, 0.03) >= len;
  }

  // Places `pivot` for a shoulder offset of `frac` (0 = straight behind the head, 1 = the full offset) and returns
  // how far back from it the camera cube can go: up (or down) from the shoulder, back along the view direction,
  // and, unless `skipLos`, pulled in until the head can see it. Uses sideV and dir as set by updateCamera.
  function reach(colliders, frac, sideLen, upWant, wantDist, radius, skipLos) {
    pivot.copy(head).addScaledVector(sideV, sideLen * frac);
    const upLen = Math.abs(upWant);
    if (upLen > 1e-4) {
      const v = upWant > 0 ? UP : DOWN, t = sweepBox(colliders, pivot, v, upLen, radius);
      pivot.addScaledVector(v, t < upLen ? Math.max(0, t - TUNE.SKIN) : upLen);
    }
    back.copy(dir).negate();
    const tb = sweepBox(colliders, pivot, back, wantDist, radius);
    let d = tb < wantDist ? Math.max(0, tb - TUNE.SKIN) : wantDist;
    if (skipLos) return d;
    camPos.copy(pivot).addScaledVector(dir, -d);
    if (!losClear(colliders, camPos)) {
      let lo = 0, hi = d;
      for (let i = 0; i < 5; i++) { const mid = (lo + hi) * 0.5; camPos.copy(pivot).addScaledVector(dir, -mid); if (losClear(colliders, camPos)) lo = mid; else hi = mid; }
      d = lo;
    }
    return d;
  }

  // Is anything that stands up from the ground within r of the head (in plan)? Out in the open the look-ahead
  // below has nothing to find and is skipped.
  function nearGeometry(colliders, r) {
    const x0 = head.x - r, x1 = head.x + r, z0 = head.z - r, z1 = head.z + r;
    for (let i = 0; i < colliders.length; i++) {
      const c = colliders[i];
      if (c.noRay || c.max.y < 0.6 || c.min.x > x1 || c.max.x < x0 || c.min.z > z1 || c.max.z < z0) continue;
      return true;
    }
    return false;
  }
  // The furthest the camera should sit given what the turn in progress (omega, rad/s) is about to swing it into:
  // the reach it will have FEELERS seconds from now, plus FEELER_SPEED metres for every second until then. Unlike
  // the reach itself this shrinks smoothly as an edge comes nearer. Leaves dir, sideV, pivot and camPos changed:
  // the caller sets them again.
  function feel(colliders, yaw, pitch, omega, sideSign, sideLen, upWant, wantDist, radius) {
    const F = TUNE.FEELERS; let limit = wantDist;
    for (let i = 0; i < F.length; i++) {
      const add = TUNE.FEELER_SPEED * F[i];
      if (add >= limit) break;                                  // feelers further ahead cannot lower it any more
      const y = yaw + clamp(omega * F[i], -TUNE.FEELER_MAX, TUNE.FEELER_MAX);
      lookDir(y, pitch, dir); sideV.set(Math.cos(y) * sideSign, 0, -Math.sin(y) * sideSign);
      let frac = 0;
      if (sideLen > 1e-4 && sideFrac > 0) {
        const len = sideLen * sideFrac, t = sweepBox(colliders, head, sideV, len, radius);
        frac = sideFrac * (t < len ? Math.max(0, t - TUNE.SKIN) / len : 1);
      }
      let dk = reach(colliders, frac, sideLen, upWant, wantDist, radius, true);
      // out of the head's sight there: taken as half the distance (the exact answer needs a search; this errs inwards)
      if (dk > 0.05) { camPos.copy(pivot).addScaledVector(dir, -dk); if (!losClear(colliders, camPos)) dk *= 0.5; }
      if (dk + add < limit) limit = dk + add;
    }
    return limit;
  }
  // The same for the sideways leg: the fraction of the shoulder offset to use, given what the turn would squeeze it to.
  function feelSide(colliders, yaw, omega, sideSign, sideLen, radius) {
    const F = TUNE.FEELERS; let limit = 1;
    for (let i = 0; i < F.length; i++) {
      const add = TUNE.FEELER_SPEED * F[i] / sideLen;
      if (add >= limit) break;
      const y = yaw + clamp(omega * F[i], -TUNE.FEELER_MAX, TUNE.FEELER_MAX);
      tmp.set(Math.cos(y) * sideSign, 0, -Math.sin(y) * sideSign);
      const t = sweepBox(colliders, head, tmp, sideLen, radius), fk = (t < sideLen ? Math.max(0, t - TUNE.SKIN) : sideLen) / sideLen + add;
      if (fk < limit) limit = fk;
    }
    return limit;
  }

  function updateCamera(dt, target, spectate) {
    const colliders = game.world.colliders;
    head.set(target.pos.x, target.pos.y + CFG.EYE_HEIGHT, target.pos.z);
    const emoting = !!target.emote;
    // A new target, a respawn or coming back from the lobby: cut instead of swooping across the map.
    const cut = target.id !== lastId || head.distanceToSquared(lastHead) > TUNE.TELEPORT * TUNE.TELEPORT || game.time - lastTime > 0.3 || game.time < lastTime;
    lastId = target.id; lastHead.copy(head); lastTime = game.time;

    // ---- blend state ----
    if (cut) { mix = emoting ? 1 : 0; emoteT = 0; shoulderCur = api.shoulder; sideFrac = 1; liftCur = 0; trauma = 0; tucked = false; }
    else mix = clamp(mix + (emoting ? dt : -dt) / TUNE.EMOTE_BLEND, 0, 1);
    if (emoting) emoteT += dt; else if (mix === 0) emoteT = 0;
    const e = smooth(mix);
    // how fast the view is turning (smoothed: mouse movement arrives in lumps)
    let turn = cut || !(dt > 1e-5) ? 0 : (target.yaw - lastYaw) / dt; lastYaw = target.yaw;
    if (Math.abs(turn) > 40) turn = 0;
    turnCur = cut ? 0 : turnCur + (turn - turnCur) * expo(25, dt);
    const feeling = TUNE.FEELERS.length > 0 && e < 0.5 && Math.abs(turnCur) > TUNE.FEELER_MIN_TURN && nearGeometry(colliders, TUNE.DIST + TUNE.SIDE + 0.6);
    const fallen = target.alive === false && !spectate;
    fallMix = cut && !fallen ? 0 : clamp(fallMix + (fallen ? dt : -dt) / TUNE.FALL_BLEND, 0, 1);
    const fe = smooth(fallMix);
    shoulderCur += (api.shoulder - shoulderCur) * expo(TUNE.SWAP_RATE, dt);
    if (Math.abs(api.shoulder - shoulderCur) < 0.002) shoulderCur = api.shoulder;

    // ---- field of view and the size of the camera cube ----
    if (TUNE.FOV) {
      const dashing = target === game.me && target.dashT > 0 ? TUNE.DASH_FOV : 0;
      const want = TUNE.FOV + dashing;
      fovCur = cut || fovCur === 0 ? want : fovCur + (want - fovCur) * expo(dashing ? 30 : 8, dt);
      if (Math.abs(fovCur - want) < 0.01) fovCur = want;
      if (Math.abs(cam.fov - fovCur) > 1e-4) { cam.fov = fovCur; cam.updateProjectionMatrix(); }
    }
    // Half-size of the cube: far enough to hold the near plane's corners whichever way the camera is turned, plus
    // shake travel and slack. Capped so that, centred on the head, it still fits inside the collision cylinder.
    const nh = cam.near * Math.tan(cam.fov * Math.PI / 360), nw = nh * cam.aspect;
    const radius = Math.min(Math.sqrt(cam.near * cam.near + nh * nh + nw * nw) + TUNE.MARGIN + TUNE.SHAKE_POS, CFG.PLAYER_RADIUS * 0.68);

    // ---- wanted rig: shoulder view blended towards the emote framing ----
    const yaw = target.yaw + e * (Math.PI + TUNE.EMOTE_ORBIT_START + TUNE.EMOTE_ORBIT_SPEED * emoteT);
    let pitch = target.pitch + (TUNE.EMOTE_PITCH - target.pitch) * e;
    if (fe > 0) pitch = Math.min(pitch, pitch + (TUNE.FALL_PITCH - pitch) * fe);
    const sideWant = shoulderCur * TUNE.SIDE * (1 - e) * (1 - (1 - TUNE.FALL_SIDE) * fe);
    const wantDist = TUNE.DIST + (TUNE.EMOTE_DIST - TUNE.DIST) * e + (TUNE.FALL_DIST - TUNE.DIST) * fe;
    lookDir(yaw, pitch, dir);
    RIGHT.set(Math.cos(yaw), 0, -Math.sin(yaw));

    // ---- leg 1: head centre -> sideways to the shoulder ----
    const sideLen = Math.abs(sideWant);
    const upBase = TUNE.UP + (TUNE.EMOTE_UP - TUNE.UP) * e + TUNE.FALL_UP * fe;
    let fAllowed = 1, f = 1;
    if (sideLen > 1e-4) {
      sideV.copy(RIGHT).multiplyScalar(sideWant < 0 ? -1 : 1);
      const t = sweepBox(colliders, head, sideV, sideLen, radius);
      fAllowed = (t < sideLen ? Math.max(0, t - TUNE.SKIN) : sideLen) / sideLen;
      const fLim = feeling ? Math.min(fAllowed, feelSide(colliders, yaw, turnCur, sideWant < 0 ? -1 : 1, sideLen, radius)) : fAllowed;
      f = cut ? fLim : sideFrac > fLim ? Math.max(fLim, sideFrac - TUNE.FEELER_IN_RATE / sideLen * dt) : Math.min(fLim, sideFrac + TUNE.SIDE_OUT_RATE * dt);
      if (f > fAllowed) f = fAllowed;
      // ---- tuck the shoulder in rather than lose the distance ----
      // Going through a doorway the shoulder-side camera cannot follow (the jamb is in its way), and the only other
      // answer is to jump right up to the head and creep back out. If the camera could stay back by sitting closer
      // to straight behind the head, slide it in just far enough instead. Everything here is decided from the
      // geometry alone (not from how far the easing has got), so it cannot hunt back and forth.
      if (TUNE.TUCK_POOR > 0 && e < 0.5) {
        const good = wantDist * TUNE.TUCK_GOOD, dFull = reach(colliders, fAllowed, sideLen, upBase + liftCur, wantDist, radius);
        if (dFull >= good) tucked = false;
        else {
          const d0 = reach(colliders, 0, sideLen, upBase + liftCur, wantDist, radius), gain = d0 - dFull;
          if (gain < TUNE.TUCK_GAIN * 0.5) tucked = false; else if (dFull < wantDist * TUNE.TUCK_POOR && gain >= TUNE.TUCK_GAIN) tucked = true;
          if (tucked) { // the widest shoulder that still gives (nearly) the distance the centre line gives
            const need = Math.min(good, d0 - 0.15); let lo = 0, hi = f;
            if (reach(colliders, hi, sideLen, upBase + liftCur, wantDist, radius) < need) {
              for (let i = 0; i < 5; i++) { const mid = (lo + hi) * 0.5; if (reach(colliders, mid, sideLen, upBase + liftCur, wantDist, radius) >= need) lo = mid; else hi = mid; }
              f = cut ? lo : Math.max(lo, sideFrac - TUNE.TUCK_IN_RATE * dt);
            }
          }
        }
      } else tucked = false;
    } else { sideV.set(0, 0, 0); f = Math.min(1, sideFrac + TUNE.SIDE_OUT_RATE * dt); tucked = false; }
    sideFrac = f;

    // ---- leg 2: up (or down, for the emote framing); leg 3: back along the view direction ----
    const liftWant = TUNE.SQUEEZE_LIFT * (1 - sideFrac) * (1 - e) * Math.abs(shoulderCur);
    liftCur = cut ? liftWant : liftCur + (liftWant - liftCur) * expo(10, dt);
    let soft = wantDist;
    if (feeling) {
      soft = feel(colliders, yaw, pitch, turnCur, sideWant < 0 ? -1 : 1, sideLen, upBase + liftCur, wantDist, radius);
      lookDir(yaw, pitch, dir); if (sideLen > 1e-4) sideV.copy(RIGHT).multiplyScalar(sideWant < 0 ? -1 : 1); else sideV.set(0, 0, 0);
    }
    const allowed = reach(colliders, sideLen > 1e-4 ? sideFrac : 0, sideLen, upBase + liftCur, wantDist, radius, true);
    // out: eased. In, ahead of an edge the view is turning towards: quick but not instant. In, because something
    // is actually in the way: at once.
    const lim = Math.min(allowed, soft);
    let d = cut ? lim : distCur > lim ? Math.max(lim, distCur - TUNE.FEELER_IN_RATE * dt) : Math.min(lim, distCur + (wantDist - distCur) * expo(TUNE.EASE_OUT_RATE, dt));
    if (d > allowed) d = allowed;
    camPos.copy(pivot).addScaledVector(dir, -d);
    // ---- keep the character in sight: the head must see the camera ----
    if (!losClear(colliders, camPos)) {
      let lo = 0, hi = d;
      for (let i = 0; i < 7; i++) {
        const mid = (lo + hi) * 0.5;
        camPos.copy(pivot).addScaledVector(dir, -mid);
        if (losClear(colliders, camPos)) lo = mid; else hi = mid;
      }
      d = lo; camPos.copy(pivot).addScaledVector(dir, -d);
    }
    distCur = d;

    // ---- shake (bounded by SHAKE_POS, which the cube already allows for) ----
    let sp = 0, sy = 0, sr = 0;
    if (trauma > 0) {
      shakeT += dt * TUNE.SHAKE_FREQ;
      const a = trauma * trauma, pa = a * TUNE.SHAKE_POS * 0.57, rr = a * TUNE.SHAKE_ROT;
      camPos.x += Math.sin(shakeT * 1.13 + 1.7) * pa; camPos.y += Math.sin(shakeT * 0.87 + 4.1) * pa; camPos.z += Math.sin(shakeT * 1.31 + 0.3) * pa;
      sp = Math.sin(shakeT * 0.97 + 2.3) * rr; sy = Math.sin(shakeT * 1.21 + 5.2) * rr; sr = Math.sin(shakeT * 0.79 + 0.9) * rr * 0.7;
      trauma = Math.max(0, trauma - TUNE.SHAKE_DECAY * dt);
    }
    cam.position.copy(camPos);
    cam.rotation.set(pitch + sp, yaw + sy, sr, 'YXZ');

    // ---- the centre-dot ray: same line as the screen centre, starting level with the character ----
    // Starting at the shoulder pivot (known to be clear) rather than at the lens means nothing behind the
    // character can ever be "aimed at", which would send the bullet backwards.
    aimDir.set(0, 0, -1).applyEuler(cam.rotation);
    aimOrigin.copy(cam.position).addScaledVector(aimDir, d);

    // ---- never fill the screen with the character's back: fade or hide it when the camera is close ----
    let alpha = smooth((cam.position.distanceTo(head) - TUNE.FADE_NEAR) / (TUNE.FADE_FAR - TUNE.FADE_NEAR));
    const ch = game.chars && game.chars[target.id];
    if (ch && ch.setFade && e < 0.5 && d > 0.05 && fe === 0) {
      // horizontal distance from the character's axis to the dot ray, where the ray passes them
      const ox = head.x - cam.position.x, oz = head.z - cam.position.z, hl = Math.hypot(aimDir.x, aimDir.z);
      if (hl > 0.2) {
        const off = Math.abs(ox * aimDir.z - oz * aimDir.x) / hl;
        const yAt = cam.position.y + aimDir.y * ((ox * aimDir.x + oz * aimDir.z) / (hl * hl));
        if (yAt < target.pos.y + CFG.PLAYER_HEIGHT + 0.25) alpha = Math.min(alpha, TUNE.OCCLUDE_ALPHA + (1 - TUNE.OCCLUDE_ALPHA) * smooth((off - TUNE.OCCLUDE_RADIUS) / 0.2));
      }
    }
    fadeCur = cut ? alpha : fadeCur + (alpha - fadeCur) * expo(alpha < fadeCur ? 30 : 9, dt);
    if (fadedChar && fadedChar !== ch && fadedChar.setFade) fadedChar.setFade(1); // target changed: restore the other one
    fadedChar = ch || null;
    if (ch) {
      if (ch.setFade) ch.setFade(fadeCur);
      else { // no fade support: hide with a little hysteresis so it cannot flicker
        hidden = hidden ? fadeCur < TUNE.HIDE_BELOW + 0.1 : fadeCur < TUNE.HIDE_BELOW;
        if (hidden) ch.group.visible = false;
      }
    }

    view.tucked = tucked; view.dist = d; view.wantDist = wantDist; view.sideFrac = sideFrac; view.fade = fadeCur; view.radius = radius; view.emote = e;
  }

  const api = {
    input, TUNE, view,
    sensitivity: 1,
    shoulder: 1,
    swapShoulder() { api.shoulder = -api.shoulder; },
    update, updateCamera,
    aimRay() { return { origin: aimOrigin.clone(), dir: aimDir.clone() }; },
    aim: { origin: aimOrigin, dir: aimDir },
    lock, canLock,
    addRecoil(pitch, yaw) { kickP += pitch || 0; kickY += yaw || 0; },
    shake(amount = 0.5) { trauma = Math.min(1, trauma + amount); },
  };
  return api;
}
