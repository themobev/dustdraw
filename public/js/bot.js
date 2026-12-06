// The practice bot: a duellist that plays by the same rules as a person.
// Contract: createBot(game) -> { start(), stop(), update(dt) }
//   main.js calls start() when a practice match begins, update(dt) every frame while it runs, stop() when it ends.
//   The bot drives game.foe (which is `authoritative` in practice mode): pos (height included), vy, grounded, yaw,
//   pitch, speed, moveX, moveZ, dashT, dashCd. It moves with physics.moveCylinder / stepVertical at CFG.WALK_SPEED,
//   jumps and dashes (on the ground or once per airtime) under the same CFG numbers as the player, and fires with
//   game.pistol.fire(game.foe, { origin: its eye, dir }). It acts only while match.phase is 'play' and it is alive.
//   It climbs the gun ladder like the player: match.js sets game.foe.gun, and everything below reads that gun's row
//   of guns.js (bullet speed and drop for its lead, cooldown, ignition delay, range, recoil, moving spread).
// Optional extras beyond the contract:
//   setLevel('easy' | 'normal' | 'hard'), level      difficulty (default TUNE.LEVEL; `?bot=easy` in the URL also sets it)
//   debug() -> snapshot of what it is doing (state, post, path, belief, eye). Allocates; for tests and the console.
//   It emits the `dash`, `jump` and `land` {who: foe} game events for itself (its shots are announced, like the
//   player's, by main.js through pistol.onShot).
//   TUNE is exported.
//
// How it thinks, in short.
//   Knowing: it sees the player only along a clear line from its eye to their chest or head, inside a wide view
//     cone. Out of sight it keeps a BELIEF (last seen place, or roughly where a shot or nearby footsteps came from)
//     and never tracks through walls. Looking straight at the believed place and finding nobody clears the belief.
//   Posts: a post is a nav point worth fighting from: a window or the doorway of a house, or a spot behind bales.
//     At a post it finds, by sampling the floor around it, a HIDE spot the believed enemy cannot see and a PEEK
//     spot a step away from which it can: beside the window, behind the door jamb, behind the stack. It then
//     cycles hide -> peek -> (shoot) -> hide, stepping back while the pistol readies.
//     With no idea where the player is it holds an angle on a LANE instead (their spawn, a gap in the bales).
//     After TUNE.HINT_AFTER seconds with no contact at all it is given a rough position, so a round cannot stall.
//   States: travel (walk the nav graph to a post) | hold (peek cycle at a post) | duel (strafe and shoot in the
//     open, used at close range or with no cover in reach) | search (walk to the places it has not looked at for
//     longest). Each round starts with a random plan (house, bales, or straight to the centre); with no contact it
//     works forward post by post and finally searches. Being hit sends it back to cover, indoors if it can.
//   Aiming: turn rate limited, a reaction delay after first sight, an error that wanders, grows with distance and
//     with both players' movement and settles the longer it tracks, partial lead, recoil. It only pulls the
//     trigger when it believes it is on target and the shot the pistol would actually fire is clear of the map.
//   Guns: with a gun that is only true standing still (guns.js `spread`) it plants its feet shortly before the gun
//     is ready and fires once its spread has closed; with a delayed gun it holds its aim until the shot has left;
//     it holds over for bullet drop, and closes in when its gun cannot reach.
//   Height: it aims at the player's real height (a jumping or perched player), leads a jump along its arc, and is
//     less sure of an airborne target. It jumps itself now and then: a hop or a hop-and-air-dash when shot at or
//     while strafing in a duel (only when its gun allows a shot in the air, or just after it has fired), and
//     sometimes a leaping air dash instead of a ground dash when crossing open ground. Never indoors.
import * as THREE from 'three';
import { CFG } from './config.js';
import { moveCylinder, cylinderOverlaps, sweepBox, raycast, stepVertical } from './physics.js';
import { lookDir } from './state.js';
import { gunOf } from './guns.js';

export const TUNE = {
  LEVEL: 'normal',
  // Multipliers per difficulty. react: reaction and aiming time. err: aim error. turn: turn rate.
  // aggro: how soon it leaves a post to push (also plan choice). dodge: chance to dash / duck when shot at.
  // lean: how much of TUNE.LEAN it uses (0 = it must show half its body to see; 1 = only a sliver).
  LEVELS: {
    easy:   { react: 1.6,  err: 1.8,  turn: 0.75, aggro: 0.7,  dodge: 0.5, lean: 0 },
    normal: { react: 1.0,  err: 1.0,  turn: 1.0,  aggro: 1.0,  dodge: 1.0, lean: 0.5 },
    hard:   { react: 0.72, err: 0.55, turn: 1.3,  aggro: 1.35, dodge: 1.5, lean: 1 },
  },

  // ---- senses ----
  VISION_HALF_ANGLE: 1.9,   // rad either side of where it faces; outside this it does not notice the player ...
  VISION_NEAR: 3.5,         // ... unless they are this close (m)
  FORGET: 2.5,              // s out of sight after which seeing the player again costs a full reaction
  LOOK_MEMORY: 6,           // s it keeps looking at the believed place while walking; after that it looks where it goes
  CLEAR_TIME: 0.8,          // s of looking at an empty believed place before the belief is dropped
  HEAR_STEPS: 5.5,          // m: a moving player this close is heard through walls ...
  HEAR_STEPS_NOISE: 1.0,    // ... to within about this many metres
  HEAR_SHOT_NOISE: 1.5,     // m of error on where a heard shot came from
  NEAR_MISS: 1.7,           // m: a bullet passing this close counts as being shot at
  HINT_AFTER: 22,           // s with no contact at all before it gets a rough idea of where the player is (ends stalemates)
  HINT_NOISE: 3,            // m

  // ---- aiming ----
  REACT: [0.25, 0.45],      // s between first seeing the player and being able to fire
  REPEEK_REACT: 0.55,       // fraction of that when the player was seen a moment ago (peeking again)
  REPEEK_SETTLE: 0.5,       // fraction of its aim settling it keeps over such a gap
  AIM_TIME_PER_M: 0.008,    // extra s per metre of range before the first shot of a fresh sighting
  TURN_RATE: 7,             // rad/s cap
  TURN_GAIN: 11,            // 1/s: how hard it closes the remaining angle (lower = lazier tracking of moving targets)
  PITCH_MAX: 1.2,
  CHEST: 1.15, HEAD: 1.6,   // m above the feet: where it aims (chest; head only when the chest is hidden)
  ERR_BASE: 0.009,          // rad of aim error on a still target, standing still, settled
  ERR_TARGET_MOVE: 0.034,   // extra rad when the target moves at walking speed
  ERR_SELF_MOVE: 0.016,     // extra rad when the bot itself walks
  ERR_TARGET_AIR: 0.02,     // extra rad while the target is off the ground
  ERR_SELF_AIR: 0.014,      // extra rad while the bot itself is off the ground
  DROP_COMP: [0.75, 1.05],  // fraction of the bullet's drop it holds over for (rolled per sighting)
  ERR_DIST: 0.012,          // error grows by this fraction per metre of range (on top of the angle itself)
  ERR_UNSETTLED: 2.2,       // error multiplier (plus one) at the instant of acquiring, decaying with ...
  SETTLE_TAU: 0.45,         // ... this time constant (s) while it keeps the target in sight
  ERR_RESAMPLE: [0.16, 0.4],// s between new random error targets
  ERR_FOLLOW: 7,            // 1/s: how fast the error drifts to its new target
  FIRE_TOL: 0.01,           // rad: fires when its aim is this close to where it means to aim ...
  FIRE_TOL_ERR: 0.5,        // ... plus this fraction of the current error (it is less fussy on hard shots)
  LEAD: [0.5, 1.0],         // fraction of the correct lead it gives a moving target (rolled per sighting)
  RECOIL_PITCH: 1.0,        // multiples of its gun's recoil pitch thrown into its view per shot
  RECOIL_ERR: 1.6,          // multiples of the current error thrown into its aim per shot
  RECOIL_UNSETTLE: 0.3,     // fraction of settling kept after a shot
  LINE_CHECK_EVERY: 0.08,   // s between line-of-fire checks while waiting for a clear shot

  // ---- peeking ----
  PEEK_RADIUS: 1.5,         // m around a post searched for hide / peek spots
  PEEK_GRID: 0.3,           // m between sampled spots
  POSTS_TRIED: 3,           // how many candidate posts it checks properly when picking cover
  PEEK_STEP: [0.28, 1.1],   // m: allowed distance between the hide spot and the peek spot
  GUN_SIDE: [0.12, 0.38],   // m to the right of the body centre: the span the gun hand may be in (for judging peek spots)
  GUN_HEIGHT: 1.0,          // m: hip height
  BAD_SPOT_AFTER: 1.0,      // s seeing the player from a peek spot without a clear shot before it gives the post up
  PEEK_SPEED: 0.55,         // fraction of walking speed when stepping out (it stops the moment it sees the player)
  PEEK_WIDEN: 0.6,          // m further out it steps for a wider look, part-way through a peek that shows nothing
  PEEK_WIDEN_AT: 0.45,      // fraction of the peek after which it does so
  LEAN: 0.25,               // m the eye leans out past the body centre when peeking (0 = fully square)
  HIDE_TIME: [0.5, 1.5],    // s behind cover between peeks when nothing has been seen
  HIDE_AFTER_SHOT: [0.15, 0.5], // s behind cover after firing (on top of waiting for the pistol)
  HIDE_AFTER_SCARE: [0.8, 1.8], // s behind cover after a near miss
  PEEK_READY: 0.3,          // s: steps out when the pistol will be ready within this long
  PEEK_TIME: [1.2, 2.6],    // s looking out when nothing is seen
  PEEK_LINGER: 2.5,         // s it keeps looking out after losing sight of the player mid-peek ...
  PEEK_MAX_TOTAL: 5,        // ... up to this long out in all
  PEEK_MAX_SEEN: 2.2,       // s exposed with the player in sight before ducking back regardless
  CONTACT_RECENT: 5,        // s since the last sign of the player during which it peeks longer and hides shorter
  CONTACT_PEEK: 1.6, CONTACT_HIDE: 0.5, // those multipliers
  HOLD_MAX: 2.5,            // multiples of its patience it will stay at one post without getting a shot off, glimpses or not
  NO_PAIR_TIME: [2, 3.5],   // s it stands at a post where no hide / peek spots exist before moving on
  PATIENCE: [6, 11],        // s at a post without seeing the player before it moves forward
  PATIENCE_HOUSE: 1.3,      // multiplier while in its own house
  PATIENCE_HURT: 1.5,       // multiplier after taking a hit
  PATIENCE_NO_BELIEF: 0.6,  // multiplier when it has no idea where the player is
  DUCK_CHANCE: 0.7,         // near miss while peeking: chance to duck at once
  REPOSITION_CHANCE: 0.3,   // near miss at a post: chance to leave for another post

  // ---- plans and posts ----
  PLAN_WEIGHTS: { house: 0.45, cover: 0.4, rush: 0.15 }, // house is divided by aggro, rush multiplied
  SIDE_WINDOW_WEIGHT: 0.25, // how much less often it picks the side window than a front one
  STAGE_SKIP: 0.2,          // chance (times aggro) to skip a stage when moving forward
  CLOSE_RANGE: 7,           // m: nearer than this it stops looking for cover and just fights
  FIGHT_MAX_PATH: 11,       // m of walking it will accept to reach cover once the player is in sight
  KEEP_POST_WITHIN: 6,      // m: keeps going to its post when it sights the player this close to arriving
  DUEL_STRAFE: [0.5, 1.3],  // s between changes of strafe direction
  DUEL_NEAR: 6, DUEL_FAR: 16, // m: backs off inside NEAR, closes in beyond FAR
  DUEL_TO_COVER_AFTER: 2.5, // s of open fighting after which it will take cover if some is in reach

  // ---- guns that are only true standing still, guns with a delay, short guns ----
  STILL_LEAD: 0.3,          // s before such a gun is ready that it stops walking (it must also have the player in sight)
  SPREAD_OK: 0.45,          // fires once its spread is under this fraction of the angle the player's body covers
  RANGE_MARGIN: 2,          // m inside its gun's range before it will fire; beyond that it works closer

  // ---- jump ----
  DUEL_JUMP_RATE: 0.22,     // chance per second (times level dodge) to hop while strafing in a duel
  AIR_DASH_CHANCE: 0.5,     // chance that such a hop is followed by a dash in the air
  HOP_DODGE: 0.35,          // near miss in the open: chance (times level dodge) that the dodge is a hop and air dash
                            //   rather than a ground dash, and chance of a plain hop when the dash is cooling down
  LEAP_CHANCE: 0.35,        // crossing open ground: share of its dashes that are a jump and air dash instead
  JUMP_AFTER_SHOT: 0.9,     // with a gun that is not true in the air it only hops while this long remains before its next shot

  // ---- dash ----
  DASH_OPEN_RATE: 0.5,      // chance per second to dash while crossing ground the believed enemy can see
  DASH_MIN_ROOM: 1.8,       // m of clear ground needed in the dash direction
  DODGE_CHANCE: 0.45,       // near miss in the open: chance to dash sideways (times level dodge)
  DODGE_DELAY: [0.08, 0.22],// s after the shot

  // ---- walking ----
  WALK_HALF: 0.32,          // half-size of the box swept to test a straight walk (a little under the player radius)
  ACCEL: 70, DECEL: 45,     // same as the player's controller
  ARRIVE: 0.06,             // m: close enough to a destination
  WAYPOINT: 0.3,            // m: close enough to an intermediate waypoint
  BRAKE: 28,                // m/s^2 assumed when slowing into a destination
  STUCK_TIME: 0.45,         // s of making no headway before it tries something else
  STUCK_SIDESTEP: 0.3,      // s of side-stepping when stuck
  WATCHDOG: 4.5,            // s without moving (outside a peek cycle) before it is sent somewhere else
  VEL_SMOOTH: 10,           // 1/s smoothing of the observed player velocity
};

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const rnd = (a, b) => a + Math.random() * (b - a);
const rndIn = (r) => rnd(r[0], r[1]);
const gauss = () => { let u = 0; while (u < 1e-9) u = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(6.283185307 * Math.random()); };

export function createBot(game) {
  const foe = game.foe, me = game.me;
  const cols = () => game.world.colliders;
  const pts = game.world.nav.points, NN = pts.length;
  const SIGHT_HALF = 0.02; // sight lines are 4 cm thick, so one can never thread the seam between two touching boxes
  const WALK_Y = 0.7; // height of the swept box: catches sills, bales, the wagon bed, furniture; clears the floor

  // nav graph
  const adjN = [], adjD = [];
  for (let i = 0; i < NN; i++) { adjN.push([]); adjD.push([]); }
  for (const [a, b] of game.world.nav.links) {
    const d = Math.hypot(pts[a].pos.x - pts[b].pos.x, pts[a].pos.z - pts[b].pos.z);
    adjN[a].push(b); adjD[a].push(d); adjN[b].push(a); adjD[b].push(d);
  }
  const gDist = new Float64Array(NN), fDist = new Float64Array(NN), gLink = new Int16Array(NN), fLink = new Int16Array(NN), done = new Uint8Array(NN);
  const checked = new Float64Array(NN);          // game.time each nav point was last looked at
  const stages = [[], [], [], []];               // posts by how far forward they are (filled in start())
  const stageW = [[], [], [], []];
  const lanes = [];                              // places the player is likely to come through: angles worth holding
  const order = [];
  let lanesFor = -1;

  // scratch
  const vO = new THREE.Vector3(), vD = new THREE.Vector3(), vP = new THREE.Vector3();
  const eye = new THREE.Vector3(), aimDir = new THREE.Vector3(), aim = { origin: eye, dir: aimDir };

  // ------------------------------------------------------------------ state
  let running = false, level = TUNE.LEVELS[TUNE.LEVEL] ? TUNE.LEVEL : 'normal', L = TUNE.LEVELS[level];
  let state = 'idle', plan = 'house', stage = 0, post = -1, stateT = 0;
  let fwdYaw = 0;                                // the way its own house faces (towards the enemy end)
  // senses
  let seen = false, visChest = false, sightT = 0, unseenT = 99, settle = 0, reactNeed = 0.3, leadK = 0.8, decided = false;
  let hDist = 0, hVX = 0, hVZ = 0, hLastX = 0, hLastZ = 0;
  let belX = 0, belZ = 0, belT = -99, belValid = false, clearT = 0, lastContact = 0, hearStepT = 0, checkT = 0, hintT = 0;
  let leanCur = 0;
  // aim
  let errX = 0, errY = 0, errGX = 0, errGY = 0, errT = 0, sigma = 0.02, aimOff = 9, lineT = 0, lineOk = false, blockedT = 0, firedAt = -99, why = '';
  let lookMode = 0, lookX = 0, lookZ = 0, scanAmp = 0, scanPhase = 0;   // 0 = where it walks, 1 = at (lookX, lookZ)
  // walking
  const mv = { active: false, arrived: true, failed: false, n: 0, i: 0, xs: new Float32Array(72), zs: new Float32Array(72), dx: 0, dz: 0, slowT: 0, stuck: 0, sideT: 0, sideX: 0, sideZ: 0, pullT: 0, speedK: 1 };
  let strafeX = 0, strafeZ = 0, strafeOn = false;
  let dashReq = false, dashX = 0, dashZ = 0, dashDX = 0, dashDZ = -1;
  let dodgeAt = -1, dodgeX = 0, dodgeZ = 0, dodgeHop = false;
  let jumpReq = false, airDashAt = -1, adX = 0, adZ = 0;   // a jump asked for; when (and which way) to dash once in the air
  let plant = false;                              // standing still on purpose so that its gun shoots true
  let belY = 0, thrY = 0;                         // height of the believed player's feet; the height the cover tests assume
  let dropK = 0.9, jumps = 0;
  const houseZ = (game.world.dims && game.world.dims.houseFrontZ) || 16;
  let wdX = 0, wdZ = 0, wdT = 0, lastX = 0, lastZ = 0;
  // hold
  const hold = { sub: 'toHide', hx: 0, hz: 0, ex: 0, ez: 0, wx: 0, wz: 0, wideAt: 0, lean: 0, pair: false, tx: 0, tz: 0, virtual: false, bx: 0, bz: 0, pairT: -99, until: 0, t0: 0, peekT0: 0, patience: 8, exposedT: 0, hideFor: 0 };
  // duel
  let duelSign = 1, duelFlipAt = 0, duelSlowT = 0, duelT0 = 0;
  let searchNode = -1, reevalT = -99;

  // ------------------------------------------------------------------ geometry helpers (allocation-free)
  // Is the straight segment a -> b, fattened by `half` on every side, blocked by the map? The same slab test as
  // physics.sweepBox (touching does not count, noRay boxes are skipped), over a flat copy of the box bounds so that
  // the hundreds of lines tried when choosing peek spots cost next to nothing. The map is static.
  let boxes = null, boxCount = 0;
  function segBlocked(ax, ay, az, bx, by, bz, half) {
    if (!boxes) {
      const list = cols().filter((c) => !c.noRay);
      boxCount = list.length; boxes = new Float64Array(boxCount * 6);
      list.forEach((c, i) => boxes.set([c.min.x, c.min.y, c.min.z, c.max.x, c.max.y, c.max.z], i * 6));
    }
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const px = Math.abs(dx) < 1e-9, py = Math.abs(dy) < 1e-9, pz = Math.abs(dz) < 1e-9;
    const ix = px ? 0 : 1 / dx, iy = py ? 0 : 1 / dy, iz = pz ? 0 : 1 / dz;
    for (let i = 0, o = 0; i < boxCount; i++, o += 6) {
      let t0 = 0, t1 = 1, lo = boxes[o] - half, hi = boxes[o + 3] + half, ta, tb;
      if (px) { if (ax <= lo || ax >= hi) continue; }
      else { ta = (lo - ax) * ix; tb = (hi - ax) * ix; if (ta > tb) { const q = ta; ta = tb; tb = q; } if (ta > t0) t0 = ta; if (tb < t1) t1 = tb; if (t0 >= t1) continue; }
      lo = boxes[o + 1] - half; hi = boxes[o + 4] + half;
      if (py) { if (ay <= lo || ay >= hi) continue; }
      else { ta = (lo - ay) * iy; tb = (hi - ay) * iy; if (ta > tb) { const q = ta; ta = tb; tb = q; } if (ta > t0) t0 = ta; if (tb < t1) t1 = tb; if (t0 >= t1) continue; }
      lo = boxes[o + 2] - half; hi = boxes[o + 5] + half;
      if (pz) { if (az <= lo || az >= hi) continue; }
      else { ta = (lo - az) * iz; tb = (hi - az) * iz; if (ta > tb) { const q = ta; ta = tb; tb = q; } if (ta > t0) t0 = ta; if (tb < t1) t1 = tb; if (t0 >= t1) continue; }
      return true;
    }
    return false;
  }
  const clearLine = (ax, ay, az, bx, by, bz) => !segBlocked(ax, ay, az, bx, by, bz, SIGHT_HALF);
  const walkable = (ax, az, bx, bz) => !segBlocked(ax, WALK_Y, az, bx, WALK_Y, bz, TUNE.WALK_HALF);
  function roomAlong(x, z, dx, dz, dist) { vO.set(x, WALK_Y, z); vD.set(dx, 0, dz); return sweepBox(cols(), vO, vD, dist, TUNE.WALK_HALF); }
  function standable(x, z) {
    const b = game.world.bounds, r = CFG.PLAYER_RADIUS;
    if (x < b.minX + r || x > b.maxX - r || z < b.minZ + r || z > b.maxZ - r) return false;
    vP.set(x, 0, z); return !cylinderOverlaps(cols(), vP, r + 0.03);
  }
  // Can any of a standing body's outline points at (x, z) be seen from eye height at (tx, tz)?
  function exposed(x, z, tx, tz) {
    let dx = x - tx, dz = z - tz; const d = Math.hypot(dx, dz);
    if (d < 0.5) return true;
    dx /= d; dz /= d; const px = -dz, pz = dx, ty = CFG.EYE_HEIGHT + thrY;
    return clearLine(tx, ty, tz, x, 1.72, z) || clearLine(tx, ty, tz, x + px * 0.33, 1.3, z + pz * 0.33) || clearLine(tx, ty, tz, x - px * 0.33, 1.3, z - pz * 0.33)
      || clearLine(tx, ty, tz, x, 1.0, z) || clearLine(tx, ty, tz, x + px * 0.25, 0.45, z + pz * 0.25) || clearLine(tx, ty, tz, x - px * 0.25, 0.45, z - pz * 0.25);
  }
  const seesFrom = (x, z, tx, tz) => clearLine(x, CFG.EYE_HEIGHT, z, tx, TUNE.CHEST + thrY, tz) || clearLine(x, CFG.EYE_HEIGHT, z, tx, TUNE.HEAD + thrY, tz);
  // Could a shot from the hip at (x, z) reach (tx, tz)? The pistol shoots past anything within its own peek distance
  // of the gun (a sill, a jamb), so only what lies beyond that counts. The gun is taken to be on the right, at hip height.
  function gunClear(x, z, tx, tz) {
    let dx = tx - x, dz = tz - z; const d = Math.hypot(dx, dz), skip = game.pistol.TUNE ? game.pistol.TUNE.PEEK_DIST : 1.6;
    if (d < skip + 1) return true;
    dx /= d; dz /= d;
    for (let k = 0; k < 2; k++) {
      const off = TUNE.GUN_SIDE[k], gx = x - dz * off + dx * skip, gz = z + dx * off + dz * skip;
      if (!clearLine(gx, TUNE.GUN_HEIGHT, gz, tx, TUNE.CHEST + thrY, tz)) return false;
    }
    return true;
  }

  // ------------------------------------------------------------------ path finding
  function flood(dist, link) { // dist is pre-seeded (Infinity elsewhere); link[i] becomes the next node towards a seed
    done.fill(0);
    for (;;) {
      let u = -1, bd = Infinity;
      for (let i = 0; i < NN; i++) if (!done[i] && dist[i] < bd) { bd = dist[i]; u = i; }
      if (u < 0) break;
      done[u] = 1;
      const a = adjN[u], w = adjD[u];
      for (let k = 0; k < a.length; k++) { const v = a[k], nd = bd + w[k]; if (nd < dist[v]) { dist[v] = nd; link[v] = u; } }
    }
  }
  function nearestNode(x, z) {
    let b = 0, bd = Infinity;
    for (let i = 0; i < NN; i++) { const d = Math.hypot(pts[i].pos.x - x, pts[i].pos.z - z); if (d < bd) { bd = d; b = i; } }
    return b;
  }
  // Graph distance from the bot to every node (fDist).
  function floodFromBot() {
    const x = foe.pos.x, z = foe.pos.z; let any = false;
    for (let i = 0; i < NN; i++) {
      const d = Math.hypot(pts[i].pos.x - x, pts[i].pos.z - z);
      fDist[i] = Infinity; fLink[i] = -1;
      if (d < 0.3 || (d < 9 && walkable(x, z, pts[i].pos.x, pts[i].pos.z))) { fDist[i] = d; any = true; }
    }
    if (!any) { const j = nearestNode(x, z); fDist[j] = Math.hypot(pts[j].pos.x - x, pts[j].pos.z - z); }
    flood(fDist, fLink);
  }
  function planTo(x, z) {
    const px = foe.pos.x, pz = foe.pos.z;
    mv.active = true; mv.arrived = false; mv.dx = x; mv.dz = z; mv.i = 0; mv.n = 0; mv.slowT = 0; mv.sideT = 0;
    if (walkable(px, pz, x, z)) { mv.xs[0] = x; mv.zs[0] = z; mv.n = 1; return; }
    let any = false;
    for (let i = 0; i < NN; i++) {
      const d = Math.hypot(pts[i].pos.x - x, pts[i].pos.z - z);
      gDist[i] = Infinity; gLink[i] = -1;
      if (d < 0.05 || (d < 6 && walkable(pts[i].pos.x, pts[i].pos.z, x, z))) { gDist[i] = d; any = true; }
    }
    if (!any) { const j = nearestNode(x, z); gDist[j] = Math.hypot(pts[j].pos.x - x, pts[j].pos.z - z); }
    flood(gDist, gLink);
    let s = -1, bs = Infinity;
    for (let i = 0; i < NN; i++) {
      const d = Math.hypot(pts[i].pos.x - px, pts[i].pos.z - pz);
      if (!(d < 0.3 || (d < 9 && walkable(px, pz, pts[i].pos.x, pts[i].pos.z)))) continue;
      const c = d + gDist[i]; if (c < bs) { bs = c; s = i; }
    }
    if (s < 0) { // boxed in as far as the straight-line test can tell: head for the nearest node that leads somewhere
      for (let i = 0; i < NN; i++) { const c = Math.hypot(pts[i].pos.x - px, pts[i].pos.z - pz) * 3 + gDist[i]; if (c < bs) { bs = c; s = i; } }
    }
    for (let k = s; k >= 0 && mv.n < 70; k = gLink[k]) { mv.xs[mv.n] = pts[k].pos.x; mv.zs[mv.n] = pts[k].pos.z; mv.n++; }
    if (mv.n === 0 || Math.hypot(mv.xs[mv.n - 1] - x, mv.zs[mv.n - 1] - z) > 0.05) { mv.xs[mv.n] = x; mv.zs[mv.n] = z; mv.n++; }
  }
  function goTo(x, z) {
    if (mv.active && Math.abs(mv.dx - x) < 0.04 && Math.abs(mv.dz - z) < 0.04) {
      if (mv.arrived && Math.hypot(foe.pos.x - x, foe.pos.z - z) > 0.2) planTo(x, z);
      return;
    }
    mv.failed = false; mv.stuck = 0;
    planTo(x, z);
  }
  function stopWalking() { mv.active = false; mv.arrived = true; mv.failed = false; }
  function pathLeft() {
    if (!mv.active || mv.arrived) return 0;
    let d = Math.hypot(mv.xs[mv.i] - foe.pos.x, mv.zs[mv.i] - foe.pos.z);
    for (let k = mv.i + 1; k < mv.n; k++) d += Math.hypot(mv.xs[k] - mv.xs[k - 1], mv.zs[k] - mv.zs[k - 1]);
    return d;
  }

  // ------------------------------------------------------------------ hide and peek spots around a post
  const C_MAX = 160, cExp = new Uint8Array(C_MAX), cSee = new Uint8Array(C_MAX);
  // The places within reach of a post where it could stand (fixed by the map, so worked out once per post), and a
  // memo of which pairs of them are one clear step apart.
  const spotCache = new Map();
  function spotsAround(node) {
    let c = spotCache.get(node);
    if (c) return c;
    const ax = pts[node].pos.x, az = pts[node].pos.z, R = TUNE.PEEK_RADIUS, G = TUNE.PEEK_GRID, m = Math.floor(R / G), xs = [], zs = [];
    for (let i = -m; i <= m; i++) for (let j = -m; j <= m; j++) {
      const gx = i * G, gz = j * G;
      if (gx * gx + gz * gz > R * R + 1e-6 || xs.length >= C_MAX) continue;
      const x = ax + gx, z = az + gz;
      if (standable(x, z) && (!(i || j) || walkable(ax, az, x, z))) { xs.push(x); zs.push(z); }
    }
    const n = xs.length;
    c = { n, x: new Float32Array(xs), z: new Float32Array(zs), step: new Int8Array(n * n) }; // step[h * n + e]: 0 unknown, 1 clear, -1 blocked
    spotCache.set(node, c);
    return c;
  }
  // A hide spot the threat at (tx, tz) cannot see and a peek spot one step from it that can see and shoot there.
  // Fills `out` (when given) with hx, hz, ex, ez, wx, wz, lean and returns true, or returns false.
  function findPair(node, tx, tz, out) {
    const ax = pts[node].pos.x, az = pts[node].pos.z;
    if (Math.hypot(ax - tx, az - tz) < 3) return false;
    const c = spotsAround(node), n = c.n, cX = c.x, cZ = c.z;
    let anySee = false, anyHid = false;
    for (let k = 0; k < n; k++) {
      const x = cX[k], z = cZ[k];
      cExp[k] = exposed(x, z, tx, tz) ? 1 : 0; cSee[k] = seesFrom(x, z, tx, tz) && gunClear(x, z, tx, tz) ? 1 : 0;
      if (cSee[k]) anySee = true; if (!cExp[k]) anyHid = true;
    }
    if (!anySee || !anyHid) return false;
    let best = Infinity, bh = -1, be = -1, bestD = 1;
    for (let h = 0; h < n; h++) {
      if (cExp[h]) continue;
      const base = Math.hypot(cX[h] - ax, cZ[h] - az) * 0.2;
      for (let e = 0; e < n; e++) {
        if (!cSee[e]) continue;
        const d = Math.hypot(cX[e] - cX[h], cZ[e] - cZ[h]);
        if (d < TUNE.PEEK_STEP[0] || d > TUNE.PEEK_STEP[1]) continue;
        const s = d + base + Math.random() * 0.25;
        if (s >= best) continue;
        let ok = c.step[h * n + e];
        if (!ok) ok = c.step[h * n + e] = c.step[e * n + h] = walkable(cX[h], cZ[h], cX[e], cZ[e]) ? 1 : -1;
        if (ok > 0) { best = s; bh = h; be = e; bestD = d; }
      }
    }
    if (bh < 0) return false;
    if (!out) return true;
    out.hx = cX[bh]; out.hz = cZ[bh]; out.ex = cX[be]; out.ez = cZ[be];
    // which way it leans: the side of the peek spot as seen when facing the threat
    const yaw = Math.atan2(-(tx - out.hx), -(tz - out.hz)), rx = Math.cos(yaw), rz = -Math.sin(yaw);
    out.lean = (out.ex - out.hx) * rx + (out.ez - out.hz) * rz >= 0 ? 1 : -1;
    // a second spot further out the same way, for a wider look when the first shows nothing
    const ux = (out.ex - out.hx) / bestD, uz = (out.ez - out.hz) / bestD, wx = out.ex + ux * TUNE.PEEK_WIDEN, wz = out.ez + uz * TUNE.PEEK_WIDEN;
    if (standable(wx, wz) && walkable(out.ex, out.ez, wx, wz)) { out.wx = wx; out.wz = wz; } else { out.wx = out.ex; out.wz = out.ez; }
    return true;
  }
  // The same for a lane (a fixed place) seen from a post: also fixed by the map, so each answer is kept.
  const laneCache = new Map();
  function lanePair(node, lane) {
    const key = node * 64 + lane;
    let r = laneCache.get(key);
    if (!r) { // (a lane is a place on the ground, whatever height the player was last seen at)
      const keep = thrY; thrY = 0;
      r = { ok: false, hx: 0, hz: 0, ex: 0, ez: 0, wx: 0, wz: 0, lean: 0 }; r.ok = findPair(node, lanes[lane].x, lanes[lane].z, r); laneCache.set(key, r);
      thrY = keep;
    }
    return r;
  }
  // One small piece of that preparation per call; update() calls it while the bot may not act (countdown, round end).
  let warmNode = 0, warmLane = -1;
  function warm() {
    for (; warmNode < NN; warmNode++, warmLane = -1) {
      const k = pts[warmNode].kind;
      if (!(k === 'cover' || k === 'window' || k === 'door_in' || k === 'inside')) continue;
      if (warmLane < 0) { warmLane = 0; if (!spotCache.has(warmNode)) { spotsAround(warmNode); return; } }
      for (; warmLane < lanes.length; warmLane++) if (!laneCache.has(warmNode * 64 + warmLane)) { lanePair(warmNode, warmLane); warmLane++; return; }
    }
  }
  function computePair() {
    const p = pts[post], ax = p.pos.x, az = p.pos.z;
    hold.pairT = game.time; hold.virtual = false; hold.tx = hold.bx = belX; hold.tz = hold.bz = belZ;
    thrY = belValid ? belY : 0;
    hold.pair = belValid && findPair(post, belX, belZ, hold);
    if (!hold.pair) { // nothing to peek at from here: hold an angle on one of the lanes the player could come down
      hold.virtual = true;
      const n = lanes.length, first = (Math.random() * n) | 0;
      for (let k = 0; k < n && !hold.pair; k++) {
        const lane = (first + k) % n, r = lanePair(post, lane);
        if (!r.ok) continue;
        hold.pair = true; hold.tx = lanes[lane].x; hold.tz = lanes[lane].z;
        hold.hx = r.hx; hold.hz = r.hz; hold.ex = r.ex; hold.ez = r.ez; hold.wx = r.wx; hold.wz = r.wz; hold.lean = r.lean;
      }
    }
    if (!hold.pair) { hold.hx = hold.ex = hold.wx = ax; hold.hz = hold.ez = hold.wz = az; hold.lean = 0; }
  }

  // ------------------------------------------------------------------ choosing where to go
  const facesForward = (p) => p.face !== undefined && Math.cos(p.face - fwdYaw) > 0.5;
  function buildStages() {
    fwdYaw = game.world.spawns[foe.side].yaw;
    for (let s = 0; s < 4; s++) { stages[s].length = 0; stageW[s].length = 0; }
    if (lanesFor !== foe.side) { // the lanes depend on which end it defends; the kept answers go with them
      lanesFor = foe.side; laneCache.clear(); warmNode = 0; warmLane = -1;
      lanes.length = 0; lanes.push(game.world.spawns[me.side].pos);
      for (let i = 0; i < NN; i++) {
        const p = pts[i];
        if ((p.kind === 'street' && p.side !== foe.side) || (p.kind === 'door_out' && p.side === me.side)) lanes.push(p.pos);
      }
    }
    for (let i = 0; i < NN; i++) {
      const p = pts[i];
      if (p.side === foe.side && (p.kind === 'window' || p.kind === 'door_in')) {
        stages[0].push(i);
        stageW[0].push(p.kind === 'window' && Math.abs(Math.cos(p.face - fwdYaw)) < 0.5 ? TUNE.SIDE_WINDOW_WEIGHT : 1);
      } else if (p.kind === 'cover' && facesForward(p)) {
        const s = p.side === foe.side ? 1 : p.side === -1 ? 2 : 3;
        stages[s].push(i); stageW[s].push(1);
      }
    }
  }
  function choosePost(mode, exclude) {
    floodFromBot(); thrY = belValid ? belY : 0;
    let best = -1, bs = -Infinity;
    const ownDoor = game.world.spawns[foe.side].pos, homeUnsafe = Math.hypot(belX - ownDoor.x, belZ - ownDoor.z) < 9;
    if (mode === 'stage') {
      const list = stages[stage], w = stageW[stage];
      for (let k = 0; k < list.length; k++) {
        const i = list[k]; if (i === exclude || !isFinite(fDist[i])) continue;
        const s = Math.log(Math.max(1e-6, Math.random())) / w[k] - fDist[i] * 0.02; // weighted random pick, nearer slightly preferred
        if (s > bs) { bs = s; best = i; }
      }
      return best;
    }
    order.length = 0;
    for (let i = 0; i < NN; i++) {
      const p = pts[i], k = p.kind;
      gDist[i] = -Infinity; // reused here to hold the scores
      if (i === exclude || !(k === 'cover' || k === 'window' || k === 'door_in' || k === 'inside')) continue;
      const pd = fDist[i]; if (!isFinite(pd)) continue;
      const dT = Math.hypot(p.pos.x - belX, p.pos.z - belZ);
      const hid = !exposed(p.pos.x, p.pos.z, belX, belZ), opening = k === 'window' || k === 'door_in';
      let s = Math.random() * 3 + (hid ? 4 : opening ? 2 : -3) - (dT < 5 ? 8 : 0);
      if (mode === 'fight') {
        if (pd > TUNE.FIGHT_MAX_PATH) continue;
        s -= pd * 0.6;
      } else { // retreat
        s -= pd * 0.25; s += Math.min(dT, 25) * 0.1;
        if (p.side === foe.side && k !== 'cover' && !homeUnsafe) s += 3;
      }
      gDist[i] = s; order.push(i);
      if (s > bs) { bs = s; best = i; }
    }
    // best first, take the first that really offers a hide spot and a peek spot against the believed position
    order.sort((a, b) => gDist[b] - gDist[a]);
    for (let k = 0; k < order.length && k < TUNE.POSTS_TRIED; k++) if (findPair(order[k], belX, belZ, null)) return order[k];
    return mode === 'retreat' ? best : -1;
  }
  function pickSearch() {
    floodFromBot();
    let best = -1, bs = -Infinity;
    for (let i = 0; i < NN; i++) {
      if (!isFinite(fDist[i]) || fDist[i] < 1.5) continue;
      const s = Math.min(60, game.time - checked[i]) - fDist[i] * 0.8 + Math.random() * 4;
      if (s > bs) { bs = s; best = i; }
    }
    return best;
  }

  // ------------------------------------------------------------------ state changes
  function enterTravel(node) {
    if (node < 0) { enterSearch(); return; }
    state = 'travel'; stateT = game.time; post = node; strafeOn = false;
    goTo(pts[node].pos.x, pts[node].pos.z);
  }
  function enterHold() {
    state = 'hold'; stateT = game.time; strafeOn = false;
    hold.t0 = game.time; hold.exposedT = 0;
    hold.patience = rndIn(TUNE.PATIENCE) / L.aggro * (stage === 0 ? TUNE.PATIENCE_HOUSE : 1) * (foe.hp < CFG.HITS_TO_KILL ? TUNE.PATIENCE_HURT : 1);
    computePair();
    if (hold.pair) { hold.sub = 'toHide'; hold.hideFor = rnd(0.1, 0.7); }
    else { hold.sub = 'peek'; hold.peekT0 = game.time; hold.until = game.time + rndIn(TUNE.NO_PAIR_TIME); }
    scanPhase = Math.random() * 6.28;
  }
  function enterDuel() {
    state = 'duel'; stateT = duelT0 = game.time; post = -1; stopWalking(); strafeOn = true;
    duelSign = Math.random() < 0.5 ? -1 : 1; duelFlipAt = game.time + rndIn(TUNE.DUEL_STRAFE); duelSlowT = 0;
  }
  function enterSearch() {
    state = 'search'; stateT = game.time; post = -1; strafeOn = false;
    searchNode = pickSearch();
    if (searchNode >= 0) goTo(pts[searchNode].pos.x, pts[searchNode].pos.z);
  }
  function advance() { // no contact from here: move up
    if (stage >= 3) { enterSearch(); return; }
    const from = post;
    stage += 1 + (stage < 2 && Math.random() < TUNE.STAGE_SKIP * L.aggro ? 1 : 0);
    if (foe.hp < CFG.HITS_TO_KILL && Math.random() < 0.5) stage = Math.max(0, stage - 1); // hurt: more likely to shift sideways than forward
    enterTravel(choosePost('stage', from));
  }
  function takeCover(exclude) { // the player's position is known: fight from the best cover in reach, or in the open
    const p = belValid ? choosePost('fight', exclude) : -1;
    if (p >= 0) enterTravel(p); else if (seen) enterDuel(); else enterSearch();
  }

  function resetRound(startPlan) {
    stopWalking(); strafeOn = false; dashReq = false; dodgeAt = -1; jumpReq = false; airDashAt = -1; plant = false; belY = thrY = 0;
    seen = false; sightT = 0; unseenT = 99; settle = 0; decided = false; clearT = 0;
    errX = errY = errGX = errGY = 0; errT = 0; aimOff = 9; blockedT = 0; leanCur = 0;
    hVX = hVZ = 0; hLastX = me.pos.x; hLastZ = me.pos.z;
    const es = game.world.spawns[me.side].pos;
    belX = es.x; belZ = es.z; belT = game.time; belValid = true; lastContact = game.time; hintT = 0;
    for (let i = 0; i < NN; i++) checked[i] = pts[i].side === foe.side ? game.time : pts[i].side === -1 ? game.time - 15 : -1e9;
    wdX = lastX = foe.pos.x; wdZ = lastZ = foe.pos.z; wdT = game.time;
    post = -1; state = 'idle'; lookMode = 0;
    if (!startPlan) return;
    const w = TUNE.PLAN_WEIGHTS, a = w.house / L.aggro, b = w.cover, c = w.rush * L.aggro, r = Math.random() * (a + b + c);
    plan = r < a ? 'house' : r < a + b ? 'cover' : 'rush';
    stage = plan === 'house' ? 0 : plan === 'cover' ? 1 : 2;
    enterTravel(choosePost('stage', -1));
  }

  // ------------------------------------------------------------------ events
  function setBelief(x, z) { belX = x; belZ = z; belT = game.time; belValid = true; clearT = 0; }
  // Its own shot has left the gun (at once, or after the gun's delay): the view kicks and its aim is shaken.
  game.on('shot', ({ who }) => {
    if (!running || who !== foe) return;
    const r = gunOf(foe).recoil;
    firedAt = game.time;
    foe.pitch += r[0] * TUNE.RECOIL_PITCH * rnd(0.8, 1.1); foe.yaw += (Math.random() - 0.5) * 2 * r[1];
    errX += gauss() * sigma * TUNE.RECOIL_ERR; errY += gauss() * sigma * TUNE.RECOIL_ERR * 0.6; settle *= TUNE.RECOIL_UNSETTLE;
  });
  game.on('land', ({ who }) => { // a landing close by is heard like footsteps
    if (!running || who !== me || seen || state === 'idle' || !foe.alive || hDist > TUNE.HEAR_STEPS * 1.4) return;
    lastContact = game.time; setBelief(me.pos.x + gauss() * 0.6, me.pos.z + gauss() * 0.6);
  });
  game.on('countdown', () => { if (running) resetRound(false); });
  game.on('roundStart', () => { if (running) resetRound(true); });
  game.on('shot', ({ who, shot }) => {
    if (!running || who !== me || !shot || state === 'idle' || !foe.alive) return;
    lastContact = game.time;
    if (!seen) {
      const n = TUNE.HEAR_SHOT_NOISE;
      setBelief(me.pos.x + gauss() * n * 0.6, me.pos.z + gauss() * n * 0.6);
      if (state === 'search') takeCover(-1);
    }
    // was that aimed at me?
    const ox = foe.pos.x - shot.o[0], oy = foe.pos.y + 1.2 - shot.o[1], oz = foe.pos.z - shot.o[2];
    const along = ox * shot.d[0] + oy * shot.d[1] + oz * shot.d[2];
    if (along <= 0 || ox * ox + oy * oy + oz * oz - along * along > TUNE.NEAR_MISS * TUNE.NEAR_MISS) return;
    if (state === 'hold') {
      if ((hold.sub === 'peek' || hold.sub === 'toPeek') && hold.pair && Math.random() < TUNE.DUCK_CHANCE * L.dodge) { hold.sub = 'toHide'; hold.hideFor = rndIn(TUNE.HIDE_AFTER_SCARE); }
      if (Math.random() < TUNE.REPOSITION_CHANCE) takeCover(post);
    } else {
      // sideways to the shot, towards wherever it is already heading if it is walking
      let sx = -shot.d[2], sz = shot.d[0]; const l = Math.hypot(sx, sz) || 1; sx /= l; sz /= l;
      const pref = foe.moveX * sx + foe.moveZ * sz, sign = Math.abs(pref) > 0.5 ? Math.sign(pref) : (Math.random() < 0.5 ? -1 : 1);
      const hop = Math.random() < TUNE.HOP_DODGE * L.dodge && jumpOk();
      if (foe.dashCd <= 0 ? Math.random() < TUNE.DODGE_CHANCE * L.dodge : hop) { // (dash cooling down: a plain hop at most)
        dodgeAt = game.time + rndIn(TUNE.DODGE_DELAY); dodgeX = sx * sign; dodgeZ = sz * sign; dodgeHop = hop;
      }
    }
  });
  game.on('hit', ({ victim }) => {
    if (!running || victim !== foe || !foe.alive || foe.hp <= 0 || state === 'idle') return;
    lastContact = game.time;
    if (!seen) setBelief(me.pos.x + gauss(), me.pos.z + gauss());
    if (hDist < TUNE.CLOSE_RANGE && seen) { if (state !== 'duel') enterDuel(); return; }
    stage = Math.max(0, stage - 1);
    const p = choosePost('retreat', state === 'hold' ? post : -1);
    if (p >= 0) { enterTravel(p); tryDashAlongPath(); } else if (state !== 'duel') enterDuel();
  });

  // ------------------------------------------------------------------ senses
  function sense(dt) {
    const t = game.time;
    const jx = me.pos.x - hLastX, jz = me.pos.z - hLastZ;
    if (jx * jx + jz * jz > 9) hVX = hVZ = 0;
    else { const k = 1 - Math.exp(-TUNE.VEL_SMOOTH * dt); hVX += (jx / dt - hVX) * k; hVZ += (jz / dt - hVZ) * k; }
    hLastX = me.pos.x; hLastZ = me.pos.z;

    // the eye: head centre, leaning a little to the peek side, never through a wall
    const wantLean = state === 'hold' && (hold.sub === 'peek' || hold.sub === 'toPeek') ? hold.lean * TUNE.LEAN * L.lean : 0;
    leanCur += (wantLean - leanCur) * (1 - Math.exp(-10 * dt));
    const rx = Math.cos(foe.yaw), rz = -Math.sin(foe.yaw);
    let lean = leanCur;
    if (Math.abs(lean) > 0.01) {
      const sgn = lean < 0 ? -1 : 1, want = Math.abs(lean) + 0.1;
      vO.set(foe.pos.x, foe.pos.y + CFG.EYE_HEIGHT, foe.pos.z); vD.set(rx * sgn, 0, rz * sgn);
      const free = sweepBox(cols(), vO, vD, want, 0.05);
      if (free < want) lean = sgn * Math.max(0, free - 0.1);
    }
    eye.set(foe.pos.x + rx * lean, foe.pos.y + CFG.EYE_HEIGHT, foe.pos.z + rz * lean);

    const dx = me.pos.x - foe.pos.x, dz = me.pos.z - foe.pos.z;
    hDist = Math.hypot(dx, dz);
    let vis = false; visChest = false;
    if (me.alive && (hDist < TUNE.VISION_NEAR || Math.abs(wrap(Math.atan2(-dx, -dz) - foe.yaw)) < TUNE.VISION_HALF_ANGLE)) {
      visChest = clearLine(eye.x, eye.y, eye.z, me.pos.x, me.pos.y + TUNE.CHEST, me.pos.z);
      vis = visChest || clearLine(eye.x, eye.y, eye.z, me.pos.x, me.pos.y + TUNE.HEAD, me.pos.z);
    }
    if (vis) {
      if (!seen) {
        const fresh = unseenT > TUNE.FORGET; // a new sighting, as opposed to the player popping back out where it was looking
        reactNeed = (fresh ? rndIn(TUNE.REACT) + hDist * TUNE.AIM_TIME_PER_M : TUNE.REPEEK_REACT * rndIn(TUNE.REACT)) * L.react;
        leadK = rndIn(TUNE.LEAD); dropK = rndIn(TUNE.DROP_COMP); sightT = 0; settle = fresh ? 0 : settle * TUNE.REPEEK_SETTLE;
        if (fresh) decided = false;
      }
      sightT += dt; settle += dt; unseenT = 0;
      belX = me.pos.x; belZ = me.pos.z; belT = t; belValid = true; clearT = 0; lastContact = t;
      if (me.grounded !== false) belY = me.pos.y;   // (standing on something; a jump does not change where it thinks they stand)
    } else {
      unseenT += dt;
      if (me.alive && hDist < TUNE.HEAR_STEPS && Math.hypot(hVX, hVZ) > 2 && t - hearStepT > 0.5) { // footsteps close by
        hearStepT = t; lastContact = t;
        const n = TUNE.HEAR_STEPS_NOISE * hDist / TUNE.HEAR_STEPS;
        setBelief(me.pos.x + gauss() * n, me.pos.z + gauss() * n);
      }
      if (belValid) { // looking at the believed place and nobody is there
        const bx = belX - foe.pos.x, bz = belZ - foe.pos.z, bd = Math.hypot(bx, bz);
        const looking = bd < 1.2 || (Math.abs(wrap(Math.atan2(-bx, -bz) - foe.yaw)) < 0.8 && clearLine(eye.x, eye.y, eye.z, belX, TUNE.CHEST + belY, belZ));
        clearT = looking ? clearT + dt : 0;
        if (clearT > TUNE.CLEAR_TIME) belValid = false;
      }
      if (t - lastContact > TUNE.HINT_AFTER && t - hintT > 6) { // stalemate breaker
        hintT = t;
        setBelief(me.pos.x + gauss() * TUNE.HINT_NOISE, me.pos.z + gauss() * TUNE.HINT_NOISE);
        if (state === 'search') takeCover(-1);
      }
    }
    seen = vis;

    if (t - checkT > 0.3) { // remember which places it has looked at
      checkT = t;
      for (let i = 0; i < NN; i++) {
        const p = pts[i].pos, ddx = p.x - foe.pos.x, ddz = p.z - foe.pos.z, d = Math.hypot(ddx, ddz);
        if (d < 1.5 || (d < 45 && Math.abs(wrap(Math.atan2(-ddx, -ddz) - foe.yaw)) < 1.2 && clearLine(eye.x, eye.y, eye.z, p.x, 1.4, p.z))) checked[i] = t;
      }
    }
  }

  // ------------------------------------------------------------------ thinking
  // May it leave the ground now? Outdoors only (a lintel would catch it), never from a post, and with a gun that
  // is not true in the air only while that gun is far from ready (or nobody is in sight to shoot at).
  function jumpOk() {
    if (!foe.grounded || foe.dashT > 0 || state === 'hold' || Math.abs(foe.pos.z) > houseZ - 1.5) return false;
    return !gunOf(foe).spread || !seen || foe.nextFireAt - game.time > TUNE.JUMP_AFTER_SHOT;
  }
  function tryJump() { if (!jumpOk()) return false; jumpReq = true; return true; }
  function tryDash(dx, dz) {
    if (foe.dashCd > 0 || foe.dashT > 0 || (!foe.grounded && foe.airDashed)) return false;
    if (roomAlong(foe.pos.x, foe.pos.z, dx, dz, CFG.DASH_SPEED * CFG.DASH_TIME) < TUNE.DASH_MIN_ROOM) return false;
    dashReq = true; dashX = dx; dashZ = dz; return true;
  }
  function tryDashAlongPath() {
    if (!mv.active || mv.arrived) return false;
    const dx = mv.xs[mv.i] - foe.pos.x, dz = mv.zs[mv.i] - foe.pos.z, d = Math.hypot(dx, dz);
    return d > 3 && tryDash(dx / d, dz / d);
  }
  function lookAtBelief(scan) { lookMode = 1; lookX = belX; lookZ = belZ; scanAmp = scan; }

  // First clear sight of the player while walking somewhere: keep going, take cover, or fight here.
  function sighted() {
    decided = true; reevalT = game.time;
    if (hDist < TUNE.CLOSE_RANGE) { enterDuel(); return; }
    if (state === 'travel' && pathLeft() < TUNE.KEEP_POST_WITHIN) return;
    takeCover(-1);
  }

  function think(dt) {
    const t = game.time;
    mv.speedK = 1;
    if (dodgeAt > 0 && t >= dodgeAt) {
      dodgeAt = -1;
      if (dodgeHop && tryJump()) { if (foe.dashCd <= 0.15) { airDashAt = t + rnd(0.1, 0.22); adX = dodgeX; adZ = dodgeZ; } }
      else if (state !== 'hold' || hold.sub === 'peek') { if (!tryDash(dodgeX, dodgeZ)) tryDash(-dodgeX, -dodgeZ); }
    }
    if (airDashAt > 0 && t >= airDashAt) { airDashAt = -1; if (!foe.grounded && !tryDash(adX, adZ)) tryDash(-adX, -adZ); }
    // A gun that is only true standing still: stop walking shortly before it is ready, until the shot has left.
    const gun = gunOf(foe);
    // (Not while its own cover is in the way of the shot: then it has to move to find a line first.)
    plant = (!!gun.spread && seen && foe.grounded && foe.nextFireAt - t < TUNE.STILL_LEAD && sightT > reactNeed * 0.4 && hDist < gun.range && blockedT < 0.25) || game.pistol.fusing(foe);

    if (state === 'travel' || state === 'search') {
      if (seen && !decided && sightT > 0.12) { sighted(); if (state === 'duel') return; }
      if (seen || t - belT < TUNE.LOOK_MEMORY) lookAtBelief(0); else { lookMode = 0; scanAmp = 0; }
      // crossing ground the enemy can probably see: sometimes dash
      if (foe.dashCd <= 0 && !plant && belValid && Math.random() < TUNE.DASH_OPEN_RATE * dt && exposed(foe.pos.x, foe.pos.z, belX, belZ)) {
        const dx = mv.active && !mv.arrived ? mv.xs[mv.i] - foe.pos.x : 0, dz = mv.active && !mv.arrived ? mv.zs[mv.i] - foe.pos.z : 0, d = Math.hypot(dx, dz);
        if (d > 4 && Math.random() < TUNE.LEAP_CHANCE && roomAlong(foe.pos.x, foe.pos.z, dx / d, dz / d, 4) >= 4 && tryJump()) { airDashAt = t + rnd(0.1, 0.2); adX = dx / d; adZ = dz / d; } // a leap
        else tryDashAlongPath();
      }
      // its gun cannot reach the player it is looking at: do not settle here, go closer
      if (seen && hDist > gun.range - TUNE.RANGE_MARGIN && state === 'travel' && mv.arrived) { advance(); return; }
      if (state === 'travel') {
        if (mv.failed) { takeCover(post); return; }
        if (mv.arrived) enterHold();
      } else {
        if (belValid && belT > stateT && !seen) { takeCover(-1); return; } // heard something since the search began
        if (searchNode < 0 || mv.failed || mv.arrived || t - checked[searchNode] < 0.5) {
          searchNode = pickSearch();
          if (searchNode >= 0) goTo(pts[searchNode].pos.x, pts[searchNode].pos.z);
        }
      }
      return;
    }

    if (state === 'duel') {
      lookAtBelief(0);
      const dx = belX - foe.pos.x, dz = belZ - foe.pos.z, d = Math.hypot(dx, dz) || 1, ux = dx / d, uz = dz / d;
      if (foe.speed < 1.5) duelSlowT += dt; else duelSlowT = 0;
      if (t >= duelFlipAt || duelSlowT > 0.25) { duelSign = -duelSign; duelFlipAt = t + rndIn(TUNE.DUEL_STRAFE); duelSlowT = 0; }
      let radial = d < TUNE.DUEL_NEAR ? -0.6 : d > Math.min(TUNE.DUEL_FAR, gun.range * 0.6) ? 0.6 : 0;
      if (seen && Math.random() < TUNE.DUEL_JUMP_RATE * L.dodge * dt && tryJump() && foe.dashCd <= 0.2 && Math.random() < TUNE.AIR_DASH_CHANCE) {
        airDashAt = t + rnd(0.12, 0.3); adX = strafeX; adZ = strafeZ;   // a hop, and a dash in the air the way it is strafing
      }
      if (foe.hp < CFG.HITS_TO_KILL && d < TUNE.DUEL_FAR) radial -= 0.3;
      let sx = -uz * duelSign + ux * radial, sz = ux * duelSign + uz * radial; const l = Math.hypot(sx, sz) || 1;
      strafeX = sx / l; strafeZ = sz / l; strafeOn = true;
      if (!seen && unseenT > 1) { strafeOn = false; takeCover(-1); return; }
      if (seen && hDist > TUNE.CLOSE_RANGE + 2 && t - duelT0 > TUNE.DUEL_TO_COVER_AFTER && t - reevalT > 1.5) {
        reevalT = t;
        const p = choosePost('fight', -1);
        if (p >= 0) { strafeOn = false; enterTravel(p); }
      }
      return;
    }

    if (state === 'hold') {
      // where to look when nothing is in sight: the believed place, or down the street the post faces
      if (seen || (belValid && !hold.virtual)) lookAtBelief(belValid ? 0 : 0.3);
      else { lookMode = 1; lookX = hold.tx; lookZ = hold.tz; scanAmp = 0.4; }
      if (!seen && belValid && t - belT < 2 && Math.hypot(belX - foe.pos.x, belZ - foe.pos.z) < TUNE.CLOSE_RANGE) lookAtBelief(0); // something moved close by: turn to it
      const sinceSeen = t - Math.max(hold.t0, seen ? t : t - unseenT);
      if (sinceSeen > hold.patience * (belValid ? 1 : TUNE.PATIENCE_NO_BELIEF)) { advance(); return; }
      if (t - hold.t0 > hold.patience * TUNE.HOLD_MAX && t - firedAt > 6) { if (belValid) takeCover(post); else advance(); return; } // glimpses but never a shot from here
      if (seen && hDist < TUNE.CLOSE_RANGE) { enterDuel(); return; }
      if (seen && sightT > 1 && hDist > gun.range - TUNE.RANGE_MARGIN) { advance(); return; }   // in sight but out of its gun's reach

      if (!hold.pair) { // nowhere to hide here: stand and watch briefly
        goTo(hold.ex, hold.ez);
        if (seen && sightT > 0.3) { takeCover(post); return; }
        if (t >= hold.until) advance();
        return;
      }
      // the threat has moved since the spots were worked out
      const moved = Math.hypot(belX - hold.bx, belZ - hold.bz) > 1.5 && belValid;
      const hiding = hold.sub === 'hide' || hold.sub === 'toHide';
      if (hiding && seen) { // the hide spot is in plain view
        hold.exposedT += dt;
        if (hold.exposedT > 0.3) {
          hold.exposedT = 0; computePair();
          if (!hold.pair || hold.virtual) { takeCover(post); return; }
          hold.sub = 'toHide'; hold.hideFor = rnd(0.1, 0.4);
        }
      } else {
        hold.exposedT = 0;
        if (moved && t - hold.pairT > 0.6 && (hiding || !seen)) {
          const sub = hold.sub; computePair();
          if (!hold.pair) { hold.sub = 'peek'; hold.until = t + rndIn(TUNE.NO_PAIR_TIME); return; }
          hold.sub = sub === 'hide' ? 'toHide' : sub === 'peek' ? 'toPeek' : sub;
        }
      }

      const recent = t - lastContact < TUNE.CONTACT_RECENT, peekFor = rndIn(TUNE.PEEK_TIME) * (recent ? TUNE.CONTACT_PEEK : 1);
      if (hold.sub === 'toHide') {
        goTo(hold.hx, hold.hz);
        if (mv.arrived) { hold.sub = 'hide'; hold.until = t + hold.hideFor * (recent ? TUNE.CONTACT_HIDE : 1); }
        else if (mv.failed) { takeCover(post); return; }
      } else if (hold.sub === 'hide') {
        goTo(hold.hx, hold.hz);
        if (t >= hold.until && foe.nextFireAt - t < TUNE.PEEK_READY) { hold.sub = 'toPeek'; hold.peekT0 = t; }
      } else if (hold.sub === 'toPeek') {
        mv.speedK = TUNE.PEEK_SPEED;
        if (seen && blockedT < 0.3) { freeze(); enterPeek(peekFor); } // far enough out
        else {
          goTo(hold.ex, hold.ez);
          if (mv.arrived) enterPeek(peekFor);
          else if (mv.failed) { computePair(); hold.sub = 'toHide'; hold.hideFor = 0.3; }
        }
      } else { // peek
        mv.speedK = TUNE.PEEK_SPEED;
        if (firedAt > hold.peekT0) { hold.sub = 'toHide'; hold.hideFor = rndIn(TUNE.HIDE_AFTER_SHOT); }
        else if (seen) {
          hold.until = Math.max(hold.until, Math.min(t + TUNE.PEEK_LINGER, hold.peekT0 + TUNE.PEEK_MAX_TOTAL)); // keep watching where they went
          if (blockedT > 0.35) goTo(hold.wx, hold.wz);            // sees the player but the shot is not clear: step further out
          else if (!mv.arrived) freeze();
          if (blockedT > TUNE.BAD_SPOT_AFTER && mv.arrived) { takeCover(post); return; } // the gun cannot get round whatever the eye sees past
          if (sightT > TUNE.PEEK_MAX_SEEN) { hold.sub = 'toHide'; hold.hideFor = rndIn(TUNE.HIDE_TIME); }
        } else if (t >= hold.until) { hold.sub = 'toHide'; hold.hideFor = rndIn(TUNE.HIDE_TIME); }
        else if (t >= hold.wideAt) goTo(hold.wx, hold.wz);
      }
    }
  }
  function freeze() { goTo(foe.pos.x, foe.pos.z); mv.arrived = true; }
  function enterPeek(dur) { hold.sub = 'peek'; hold.until = game.time + dur; hold.wideAt = game.time + dur * TUNE.PEEK_WIDEN_AT; }

  // ------------------------------------------------------------------ walking (same model as the player's controller)
  function walk(dt, act) {
    foe.dashCd = Math.max(0, foe.dashCd - dt);
    // jump, gravity, landing: the same rules as the player's controller
    if (foe.grounded) foe.airDashed = false;
    if (jumpReq) {
      jumpReq = false;
      if (act && foe.grounded) { foe.grounded = false; foe.vy = Math.sqrt(2 * CFG.GRAVITY * CFG.JUMP_HEIGHT); jumps++; game.emit('jump', { who: foe }); }
    }
    const landed = stepVertical(cols(), foe, dt, CFG.GRAVITY * (foe.dashT > 0 && !foe.grounded ? CFG.AIR_DASH_GRAVITY : 1));
    if (landed) game.emit('land', { who: foe, speed: landed });
    const air = !foe.grounded;
    let wx = 0, wz = 0, wsp = 0;
    if (act) {
      if (mv.active && !mv.arrived) {
        if (mv.sideT > 0) { // stuck: side-step, then plan again
          mv.sideT -= dt; wx = mv.sideX; wz = mv.sideZ; wsp = CFG.WALK_SPEED;
          if (mv.sideT <= 0) planTo(mv.dx, mv.dz);
        } else {
          for (;;) {
            const dx = mv.xs[mv.i] - foe.pos.x, dz = mv.zs[mv.i] - foe.pos.z, d = Math.hypot(dx, dz), last = mv.i === mv.n - 1;
            if (!last && d < TUNE.WAYPOINT) { mv.i++; continue; }
            if (last && d < TUNE.ARRIVE) { mv.arrived = true; break; }
            wx = dx / d; wz = dz / d;
            wsp = CFG.WALK_SPEED * mv.speedK;
            if (last) wsp = Math.min(wsp, Math.sqrt(2 * TUNE.BRAKE * d));
            break;
          }
          mv.pullT -= dt;
          if (mv.pullT <= 0 && !mv.arrived) { // cut the corner when the waypoint after next is in a straight walk
            mv.pullT = 0.15;
            if (mv.i < mv.n - 1 && walkable(foe.pos.x, foe.pos.z, mv.xs[mv.i + 1], mv.zs[mv.i + 1])) mv.i++;
          }
        }
      } else if (strafeOn) { wx = strafeX; wz = strafeZ; wsp = CFG.WALK_SPEED; }
      if (plant && !air) wsp = 0;                     // feet planted for a true shot
      if (dashReq) {
        dashReq = false;
        if (foe.dashCd <= 0 && foe.dashT <= 0 && !(air && foe.airDashed)) {
          if (air) { foe.airDashed = true; foe.vy *= CFG.AIR_DASH_VY; }
          foe.dashT = CFG.DASH_TIME; foe.dashCd = CFG.DASH_COOLDOWN; dashDX = dashX; dashDZ = dashZ;
          game.emit('dash', { who: foe });
        }
      }
    } else { foe.dashT = 0; dashReq = false; airDashAt = -1; }

    let vx = foe.moveX, vz = foe.moveZ, sx = 0, sz = 0, left = dt;
    if (foe.dashT > 0) {
      const td = Math.min(left, foe.dashT);
      sx += dashDX * CFG.DASH_SPEED * td; sz += dashDZ * CFG.DASH_SPEED * td;
      foe.dashT -= td; left -= td;
      vx = dashDX * CFG.DASH_SPEED; vz = dashDZ * CFG.DASH_SPEED;
      if (foe.dashT <= 1e-6) { foe.dashT = 0; vx = dashDX * CFG.WALK_SPEED; vz = dashDZ * CFG.WALK_SPEED; }
    }
    if (left > 0) {
      const tx = wx * wsp, tz = wz * wsp, ex = tx - vx, ez = tz - vz, e = Math.hypot(ex, ez);
      const maxDv = (wsp > 0 ? TUNE.ACCEL * (air ? CFG.AIR_CONTROL : 1) : TUNE.DECEL * (air ? CFG.AIR_DRAG : act ? 1 : 2)) * left;
      if (e <= maxDv) { vx = tx; vz = tz; } else { vx += ex / e * maxDv; vz += ez / e * maxDv; }
      sx += vx * left; sz += vz * left;
    }
    const px = foe.pos.x, pz = foe.pos.z;
    moveCylinder(cols(), foe.pos, sx, sz);
    const ax = (foe.pos.x - px) / dt, az = (foe.pos.z - pz) / dt;
    foe.speed = Math.hypot(ax, az);
    if (foe.dashT > 0) { foe.moveX = ax; foe.moveZ = az; }
    else {
      if (Math.abs(ax * dt - sx) > 1e-5 || Math.abs(az * dt - sz) > 1e-5) { // a wall took some of it
        const sp = Math.hypot(vx, vz);
        if (foe.speed > sp && foe.speed > 0) { vx = ax / foe.speed * sp; vz = az / foe.speed * sp; } else { vx = ax; vz = az; }
      }
      foe.moveX = vx; foe.moveZ = vz;
    }
    // making no headway towards a waypoint?
    if (act && !air && mv.active && !mv.arrived && mv.sideT <= 0 && wsp > 0.8 && foe.speed < 0.3 * wsp) {
      mv.slowT += dt;
      if (mv.slowT > TUNE.STUCK_TIME) {
        mv.slowT = 0; mv.stuck++;
        if (mv.stuck >= 4) mv.failed = true;
        else { const s = Math.random() < 0.5 ? -1 : 1; mv.sideX = -wz * s; mv.sideZ = wx * s; mv.sideT = TUNE.STUCK_SIDESTEP; }
      }
    } else if (mv.slowT > 0) mv.slowT = Math.max(0, mv.slowT - dt);
  }

  // ------------------------------------------------------------------ aiming and firing
  function aimStep(dt) {
    const t = game.time;
    let yawDes = foe.yaw, pitchDes = 0;
    if (seen) {
      const tSp = Math.hypot(hVX, hVZ), W = CFG.WALK_SPEED;
      const gun = gunOf(foe), mAir = me.grounded === false;
      sigma = L.err * (TUNE.ERR_BASE + TUNE.ERR_TARGET_MOVE * Math.min(1.5, tSp / W) + TUNE.ERR_SELF_MOVE * Math.min(1.5, foe.speed / W)
        + (mAir ? TUNE.ERR_TARGET_AIR : 0) + (foe.grounded ? 0 : TUNE.ERR_SELF_AIR))
        * (1 + TUNE.ERR_UNSETTLED * Math.exp(-settle / TUNE.SETTLE_TAU)) * (1 + hDist * TUNE.ERR_DIST);
      errT -= dt;
      if (errT <= 0) { errT = rndIn(TUNE.ERR_RESAMPLE); errGX = gauss() * sigma; errGY = gauss() * sigma * 0.6; }
      const k = 1 - Math.exp(-TUNE.ERR_FOLLOW * dt);
      errX += (errGX - errX) * k; errY += (errGY - errY) * k;
      // Lead: where the player will be when the bullet gets there (the gun's delay included); a jump is followed
      // along its arc; and the bullet's own drop is held over for.
      const flight = hDist / gun.speed, lead = leadK * (flight + gun.delay);
      const rise = mAir ? Math.max(-me.pos.y, (me.vy || 0) * lead - 0.5 * CFG.GRAVITY * lead * lead) : 0;
      const dx = me.pos.x + hVX * lead - eye.x, dz = me.pos.z + hVZ * lead - eye.z;
      const dy = me.pos.y + rise + (visChest ? TUNE.CHEST : TUNE.HEAD) + dropK * 0.5 * gun.drop * flight * flight - eye.y;
      yawDes = Math.atan2(-dx, -dz) + errX; pitchDes = Math.atan2(dy, Math.hypot(dx, dz)) + errY;
    } else if (lookMode === 1) {
      const dx = lookX - eye.x, dz = lookZ - eye.z, d = Math.hypot(dx, dz);
      if (d > 0.6) { yawDes = Math.atan2(-dx, -dz) + (scanAmp ? Math.sin(t * 0.9 + scanPhase) * scanAmp : 0); pitchDes = Math.atan2(TUNE.CHEST + (belValid && lookX === belX && lookZ === belZ ? belY : 0) - eye.y, d); }
    } else if (foe.speed > 1 && foe.dashT <= 0) yawDes = Math.atan2(-foe.moveX, -foe.moveZ);
    const maxStep = TUNE.TURN_RATE * L.turn * dt, g = Math.min(1, TUNE.TURN_GAIN * L.turn * dt);
    const dyaw = wrap(yawDes - foe.yaw), dpitch = pitchDes - foe.pitch;
    foe.yaw += clamp(dyaw * g, -maxStep, maxStep);
    foe.pitch = clamp(foe.pitch + clamp(dpitch * g, -maxStep, maxStep), -TUNE.PITCH_MAX, TUNE.PITCH_MAX);
    aimOff = Math.hypot(wrap(yawDes - foe.yaw), pitchDes - foe.pitch);
  }

  function tryFire(dt) {
    const t = game.time, gun = gunOf(foe);
    lookDir(foe.yaw, foe.pitch, aimDir);   // every frame: a delayed shot leaves along the aim as it is by then
    why = !seen ? 'blind' : game.pistol.fusing(foe) ? 'fuse' : t < foe.nextFireAt ? 'cooldown' : foe.dashT > 0 ? 'dashing' : t < me.protectedUntil ? 'protected'
      : sightT < reactNeed ? 'reacting' : hDist > gun.range - TUNE.RANGE_MARGIN ? 'range'
      : aimOff > TUNE.FIRE_TOL + TUNE.FIRE_TOL_ERR * sigma ? 'aiming' : '';
    if (why) { blockedT = Math.max(0, blockedT - dt); return; }
    if (t - lineT >= TUNE.LINE_CHECK_EVERY) { // would the shot the pistol actually fires get there?
      lineT = t;
      const s = game.pistol.solve(foe, aim), need = Math.max(0.5, Math.hypot(me.pos.x - s.o[0], me.pos.z - s.o[2]) - 0.7);
      vO.set(s.o[0], s.o[1], s.o[2]); vD.set(s.d[0], s.d[1], s.d[2]);
      lineOk = !raycast(cols(), vO, vD, need); // the very test a bullet uses
    }
    if (!lineOk) { blockedT += dt; why = 'line'; return; }
    blockedT = 0;
    // a gun that is only true standing still: on target with a clear line, but its feet (or a landing) have not settled yet
    if (gun.spread && (foe.spread || 0) > Math.max(0.004, TUNE.SPREAD_OK * CFG.HIT_RADIUS / Math.max(3, hDist))) { why = 'moving'; return; }
    lineT = -99;
    game.pistol.fire(foe, aim);   // (recoil and the rest follow when the shot leaves: see the `shot` listener above)
  }

  // ------------------------------------------------------------------ the frame
  function update(dt) {
    if (!running || !(dt > 1e-6)) return;
    const act = game.match.phase === 'play' && foe.alive; // the same rule as match.canAct() for the player
    if (Math.hypot(foe.pos.x - lastX, foe.pos.z - lastZ) > 3) { stopWalking(); strafeOn = false; foe.moveX = foe.moveZ = 0; wdT = game.time; } // moved by a reset
    if (!act) {
      if (state !== 'idle') { state = 'idle'; stopWalking(); strafeOn = false; }
      walk(dt, false);
      if (lanes.length) warm();
      lastX = foe.pos.x; lastZ = foe.pos.z;
      return;
    }
    if (state === 'idle') resetRound(true); // started without a roundStart (should not happen)
    sense(dt);
    think(dt);
    walk(dt, true);
    aimStep(dt);
    tryFire(dt);
    lastX = foe.pos.x; lastZ = foe.pos.z;
    // last resort: never stand about outside a peek cycle
    if (Math.hypot(foe.pos.x - wdX, foe.pos.z - wdZ) > 0.25) { wdX = foe.pos.x; wdZ = foe.pos.z; wdT = game.time; }
    else if (game.time - wdT > TUNE.WATCHDOG && state !== 'hold') {
      wdT = game.time;
      if (seen) enterDuel(); else enterSearch();
    }
  }

  const api = {
    TUNE,
    get level() { return level; },
    setLevel(name) { if (TUNE.LEVELS[name]) { level = name; L = TUNE.LEVELS[name]; } return level; },
    start() { running = true; state = 'idle'; buildStages(); resetRound(false); },
    stop() { running = false; state = 'idle'; stopWalking(); strafeOn = false; plant = false; jumpReq = false; airDashAt = -1; foe.dashT = 0; foe.speed = foe.moveX = foe.moveZ = 0; },
    update,
    debug() {
      const path = [];
      if (mv.active && !mv.arrived) for (let k = mv.i; k < mv.n; k++) path.push([mv.xs[k], mv.zs[k]]);
      return {
        plant, jumps, gun: foe.gun, belY,
        running, level, state, sub: state === 'hold' ? hold.sub : null, plan, stage, post, postKind: post >= 0 ? pts[post].kind : null,
        seen, sightT, unseenT, belief: [belX, belZ], beliefValid: belValid, beliefAge: game.time - belT,
        eye: [eye.x, eye.y, eye.z], lean: leanCur, aimOff, sigma, holdingFire: why, blockedT, path, arrived: mv.arrived,
        hide: [hold.hx, hold.hz], peek: [hold.ex, hold.ez], pair: hold.pair, watching: hold.virtual ? [hold.tx, hold.tz] : null,
      };
    },
  };
  try { const q = new URLSearchParams(location.search).get('bot'); if (q) api.setLevel(q); } catch (e) { /* no location */ }
  return api;
}
