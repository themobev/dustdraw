// The Dustdraw cowboy: an original low-poly character built from primitives, with fully procedural animation.
// Contract: createCharacter() -> { group, update(dt, time, p), getMuzzle(out), setTint(hex) }
//   group is placed at p.pos (height included), turned to p.yaw; the model stands with its feet at the group's
//   origin, faces -Z at yaw 0 and holds its gun at hip height. Which gun is p.gun (a row of guns.js; each has its
//   own low-poly model and muzzle point, and getMuzzle follows it). p.grounded === false puts it in the air:
//   knees tucked while rising (p.vy > 0), legs reaching down while falling, a squash on landing; a dash in the
//   air is a flat lunge. The gun is in the hand given by p.hand: 1 (or missing) = right
//   (+X), -1 = left. When p.hand changes the gun is passed across in front of the belt (TUNE.HAND_SWAP_TIME) and
//   the holster, recoil, emote and stance mirror with it; getMuzzle follows the gun throughout.
// Optional extras (safe to ignore): setFade(alpha 0..1), getHead(out), getChest(out) (world positions).
//
// How it works: every frame `update` rebuilds the whole pose from scratch (rest pose, then layers: idle, locomotion,
// aim pitch, dash, recoil, flinch, emote, death). The only state kept between frames is a handful of smoothed
// scalars (local velocity, pitch, stride phase, dash weight, emote clock), which are snapped on a reset or teleport,
// so nothing can leak from one round into the next.
//
// Rotation conventions used throughout (model faces -Z): a positive X rotation pitches a forward-pointing thing up,
// leans an upright thing backwards and swings a hanging limb forwards. Knees bend with negative X, elbows positive.
import * as THREE from 'three';
import { CFG } from './config.js';
import { GUNS, gunOf, gunModel } from './guns.js';

// ------------------------------------------------------------------------------------------------ tunables
const TUNE = {
  // look
  COLORS: {
    skin: 0xc98d62, hat: 0x5a3d26, poncho: 0x8a6a45, shirt: 0xd9c9a3, trousers: 0x51525e,
    leather: 0x2e1f17, metal: 0x9aa1ad, brass: 0xd4aa48, wood: 0x7a4726, hair: 0x2a1c14,
  },
  DEFAULT_TINT: 0xb5412f,
  GUN_SCALE: 1.4,                // the revolver is deliberately oversized so it reads from behind and at range
  HAND_SWAP_TIME: 0.2,           // seconds to pass the revolver from one hand to the other when p.hand changes
  // locomotion
  WALK_SPEED: CFG.WALK_SPEED,   // speed at which the cycle reaches full stride
  STRIDE_MIN: 0.9,              // metres travelled per full leg cycle at a crawl ...
  STRIDE_MAX: 2.35,             // ... and at full walk speed (longer = slower leg cadence)
  STRIDE_BACK: 0.72,            // stride multiplier when backpedalling (shorter, quicker steps)
  STRIDE_SIDE: 0.64,            // ... and when side-stepping
  SIDE_SWING_MAX: 0.3,          // cap on leg swing (rad) when side-stepping, so a strafe is a shuffle rather than the splits
  STANCE_SLOW: 0.5,             // fraction of the cycle each foot spends planted at a crawl ...
  STANCE_RUN: 0.4,              // ... and at full speed (below 0.5 there is a moment with both feet off the ground)
  STANCE_SIDE: 0.32,            // ... and at full speed sideways: a quick hop-shuffle. Planted feet do not slide as long
                                //   as stride x stance / 2 stays under what the swing cap reaches (0.82 m x sin(cap));
                                //   STRIDE_SIDE, SIDE_SWING_MAX and this are chosen together to satisfy that
  HEEL_LIFT: 0.09,              // metres the heel rises before toe-off when moving forwards
  KNEE_LIFT: 1.05,              // extra knee bend on the swinging leg
  BOB: 0.0,                     // extra vertical hip bob (m) on top of what the leg geometry gives
  ARM_SWING: 0.55,              // free (left) arm swing
  HIP_TWIST: 0.55,              // how far the hips turn into a diagonal (rad per unit of f*r)
  VEL_SMOOTH: 14,               // 1/s smoothing of velocity (hides 20 Hz network noise)
  PITCH_SMOOTH: 22,             // 1/s smoothing of aim pitch
  // aim: how the view pitch is shared out; the wrist takes whatever is left so the barrel matches the view
  PITCH_CHEST: 0.32, PITCH_HEAD: 0.38, PITCH_SHOULDER: 0.34,
  // dash
  DASH_LEAN: 0.5, DASH_DROP: 0.15, DASH_IN: 30, DASH_OUT: 11,
  // jump
  AIR_IN: 20, AIR_OUT: 16,      // 1/s: how fast the airborne pose comes in after take-off and goes after touchdown
  AIR_VY: 6,                    // m/s of vertical speed at which the rising (tucked) or falling (reaching) pose is full
  LAND_TIME: 0.3,               // seconds the landing squash lasts
  LAND_FULL: 7,                 // m/s landing speed that gives the full squash (a plain jump lands at about 7)
  LAND_BEND: 0.6,               // extra knee bend (rad) at the bottom of the squash
  // shot recoil
  RECOIL_TIME: 0.48,            // seconds to settle
  RECOIL_RISE: 0.035,           // seconds to peak
  RECOIL_DECAY: 8.5,            // 1/s
  RECOIL_GUN: 1.15,             // muzzle flip (rad) at peak
  RECOIL_ELBOW: 0.5, RECOIL_SHOULDER: 0.42, RECOIL_BACK: 0.07 /* m */, RECOIL_TORSO: 0.16, RECOIL_TWIST: 0.2,
  // hit
  HIT_TIME: 0.32, HIT_LEAN: 0.34, HIT_TWIST: 0.3, HIT_FLASH: 0.7, HIT_FLASH_COLOR: [1.0, 0.86, 0.62],
  // death
  DEATH_TIME: 0.62,
  // emote
  EMOTE_LOOP: 3.3,              // seconds per loop (the win pause is 3 s, so normally it plays once)
  EMOTE_SPINS: 4,
  TELEPORT_DIST: 3,             // a jump larger than this in one frame snaps all smoothing
};

// ------------------------------------------------------------------------------------------------ helpers
const PI = Math.PI, HALF_PI = Math.PI / 2;
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const lerp = (a, b, t) => a + (b - a) * t;
const ss = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const damp = (cur, target, rate, dt) => cur + (target - cur) * (1 - Math.exp(-rate * dt));
const num = (v, d = 0) => (Number.isFinite(v) ? v : d);

// Geometries are built once and shared by every character instance.
const GEO = new Map();
const cached = (key, make) => { let g = GEO.get(key); if (!g) { g = make(); GEO.set(key, g); } return g; };
const boxG = (w, h, d) => cached(`b:${w}:${h}:${d}`, () => new THREE.BoxGeometry(w, h, d));
const cylG = (rt, rb, h, seg) => cached(`c:${rt}:${rb}:${h}:${seg}`, () => new THREE.CylinderGeometry(rt, rb, h, seg));
// A gun's hand model (guns.js GUN_MODELS) as one merged geometry; built on first use, shared by both characters.
const gunGeo = (g) => mergeParts('gun:' + g.id, gunModel(g).parts.map(([shape, colour, ...at]) =>
  [shape[0] === 'cyl' ? cylG(shape[1], shape[2], shape[3], shape[4]) : boxG(shape[1], shape[2], shape[3]), TUNE.COLORS[colour] ?? TUNE.COLORS.metal, ...at]));

// Rigid parts that hang off the same joint are merged into one vertex-coloured geometry, so a character is about
// twenty draw calls rather than forty (and as many again in the shadow pass). Each part is
// [geometry, colour, x, y, z, rx, ry, rz, sx, sy, sz] and is baked exactly as a mesh with that position, rotation
// and scale would sit on the joint. Built once and shared by every character instance.
function mergeParts(key, parts) {
  return cached('merged:' + key, () => {
    const pos = [], col = [], m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler();
    const p = new THREE.Vector3(), sc = new THREE.Vector3(), v = new THREE.Vector3(), c = new THREE.Color();
    for (const [geo, hex, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1] of parts) {
      const g = geo.index ? geo.toNonIndexed() : geo, a = g.attributes.position;
      m.compose(p.set(x, y, z), q.setFromEuler(e.set(rx, ry, rz)), sc.set(sx, sy, sz)); c.setHex(hex);
      for (let i = 0; i < a.count; i++) { v.fromBufferAttribute(a, i).applyMatrix4(m); pos.push(v.x, v.y, v.z); col.push(c.r, c.g, c.b); }
    }
    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); out.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    out.computeVertexNormals();
    return out;
  });
}

// The poncho: three rings (neck, shoulders, hem) of 8 points; the hem hangs to a point front and back and is cut
// high at the sides so the arms come out underneath. `t0..t1` selects a band of the lower section (for the stripe).
const PONCHO = { neckR: 0.085, shRX: 0.335, shRZ: 0.19, shY: -0.055, hemRX: 0.4, hemRZ: 0.265, dropFB: 0.5, dropSide: 0.27, dropDiag: 0.37 };
function ponchoPoint(k, ring, out) {
  const a = k * PI / 4, c = Math.cos(a), s = Math.sin(a), diag = k % 2 === 1;
  const P = PONCHO;
  if (ring <= 0) return out.set(c * P.neckR, 0, s * P.neckR);
  const boxy = diag ? 1.16 : 1; // push the diagonals out so it reads as cloth over shoulders, not a cone
  const sx = c * P.shRX * boxy, sz = s * P.shRZ * boxy;
  if (ring <= 1) return out.set(lerp(c * P.neckR, sx, ring), P.shY * ring, lerp(s * P.neckR, sz, ring));
  const t = ring - 1, drop = diag ? P.dropDiag : (Math.abs(s) > 0.5 ? P.dropFB : P.dropSide);
  return out.set(lerp(sx, c * P.hemRX * boxy, t), lerp(P.shY, -drop, t), lerp(sz, s * P.hemRZ * boxy, t));
}
function ponchoGeo(bands, inflate) {
  const pos = [], a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), d = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
  const tri = (p, q, r) => { // wind every triangle so it faces away from the body axis
    e1.subVectors(q, p); e2.subVectors(r, p); e1.cross(e2);
    const out = e1.x * (p.x + q.x + r.x) + e1.z * (p.z + q.z + r.z) + e1.y * 0.2;
    if (out < 0) pos.push(p.x, p.y, p.z, r.x, r.y, r.z, q.x, q.y, q.z); else pos.push(p.x, p.y, p.z, q.x, q.y, q.z, r.x, r.y, r.z);
  };
  for (const [r0, r1] of bands) for (let k = 0; k < 8; k++) {
    ponchoPoint(k, r0, a); ponchoPoint(k + 1, r0, b); ponchoPoint(k + 1, r1, c); ponchoPoint(k, r1, d);
    for (const v of [a, b, c, d]) { v.x *= inflate; v.z *= inflate; }
    tri(a, b, c); tri(a, c, d);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

// One leg's cycle. phi in radians; d = stance fraction. s runs +1 (foot ahead) to -1 (behind) linearly during
// stance and eases back during swing; lift peaks mid-swing; mid peaks mid-stance.
function gait(phi, d, o) {
  const a = (((phi / (2 * PI)) % 1) + 1) % 1;
  o.a = a;
  if (a < d) { const v = a / d; o.s = 1 - 2 * v; o.lift = 0; o.mid = Math.sin(PI * v); }
  else { const u = (a - d) / (1 - d); o.s = -Math.cos(PI * u); o.lift = Math.sin(PI * u); o.mid = 0; }
}
const gL = { a: 0, s: 0, lift: 0, mid: 0 }, gR = { a: 0, s: 0, lift: 0, mid: 0 };

let instanceCount = 0;
const _v = new THREE.Vector3(), _e = new THREE.Euler(), _q = new THREE.Quaternion(), _qWant = new THREE.Quaternion();
const _qDead = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.15, 1.35, 0));
const _qDeadL = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.15, -1.35, 0));
// Arm poses are worked out in the right arm's frame { x, y, z, e (elbow) }; a left arm uses (x, -y, -z).
const _aGun = { x: 0, y: 0, z: 0, e: 0 }, _aFree = { x: 0, y: 0, z: 0, e: 0 }, _aOut = { x: 0, y: 0, z: 0, e: 0 };
const PASS = { x: -0.1, y: -0.15, z: -0.5, e: 0.8 }; // hand in front of the belt buckle: where the gun changes hands
// w = how much of a gun arm this arm is: 0 free arm, 0.5 the hand-over pose, 1 gun arm
function armPose(w, out) {
  if (w >= 1) { out.x = _aGun.x; out.y = _aGun.y; out.z = _aGun.z; out.e = _aGun.e; return out; }
  if (w <= 0) { out.x = _aFree.x; out.y = _aFree.y; out.z = _aFree.z; out.e = _aFree.e; return out; }
  const a = w < 0.5 ? _aFree : PASS, b = w < 0.5 ? PASS : _aGun, t = ss(0, 1, w < 0.5 ? w * 2 : w * 2 - 1);
  out.x = lerp(a.x, b.x, t); out.y = lerp(a.y, b.y, t); out.z = lerp(a.z, b.z, t); out.e = lerp(a.e, b.e, t);
  return out;
}

// ------------------------------------------------------------------------------------------------ the character
export function createCharacter() {
  const seed = (instanceCount++) * 2.37; // so two cowboys do not breathe in sync
  const group = new THREE.Group();
  const model = new THREE.Group(); group.add(model);

  // Materials are per instance (tint, hit flash and fade differ between the two players); there are four: the
  // vertex-coloured body, the poncho (double-sided cloth) and the two that carry the player's tint.
  const C = TUNE.COLORS, mats = [];
  const M = (color, extra) => { const m = new THREE.MeshLambertMaterial({ color, flatShading: true, ...extra }); mats.push(m); return m; };
  const mBody = M(0xffffff, { vertexColors: true }), mPoncho = M(C.poncho, { side: THREE.DoubleSide });
  const mTint = M(TUNE.DEFAULT_TINT), mTintCloth = M(TUNE.DEFAULT_TINT, { side: THREE.DoubleSide });

  const joint = (parent, x, y, z) => { const g = new THREE.Group(); g.position.set(x, y, z); parent.add(g); return g; };
  const mesh = (geo, mat, parent, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0) => {
    const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); m.rotation.set(rx, ry, rz); m.castShadow = true; parent.add(m); return m;
  };

  // ---- skeleton (rest positions; see REST below for the numbers that the animation resets to)
  const HIP_Y = 0.94, THIGH = 0.42, SHIN = 0.40, LEG = THIGH + SHIN, UPPER = 0.29, FORE = 0.26;
  const body = joint(model, 0, 0, 0);               // pivot at the feet: death fall, small whole-body leans
  const hips = joint(body, 0, HIP_Y, 0);
  const chest = joint(hips, 0, 0.08, 0);            // spine: everything above the belt
  const head = joint(chest, 0, 0.49, 0);            // neck
  const hatRest = { x: 0, y: 0.205, z: 0.005, rx: -0.07 };
  const hat = joint(head, hatRest.x, hatRest.y, hatRest.z);
  const shL = joint(chest, -0.265, 0.4, 0), elL = joint(shL, 0, -UPPER, 0), haL = joint(elL, 0, -FORE, 0);
  const shR = joint(chest, 0.265, 0.4, 0), elR = joint(shR, 0, -UPPER, 0), haR = joint(elR, 0, -FORE, 0);
  const legL = joint(hips, -0.112, -0.02, 0), knL = joint(legL, 0, -THIGH, 0), ftL = joint(knL, 0, -SHIN, 0);
  const legR = joint(hips, 0.112, -0.02, 0), knR = joint(legR, 0, -THIGH, 0), ftR = joint(knR, 0, -SHIN, 0);
  // The gun sits in the right hand (it is moved to the left one when p.hand says so). gunMount turns the hand's "down the forearm" axis into the gun's forward axis,
  // so the barrel points along -Z when the arm chain adds up to a quarter turn; gunSpin is the trigger-guard pivot.
  const gunMount = joint(haR, 0, -0.055, -0.01); gunMount.rotation.x = -HALF_PI;
  const SPIN_PIVOT = { y: 0.045, z: -0.045 };
  const gunSpin = joint(gunMount, 0, SPIN_PIVOT.y, SPIN_PIVOT.z);
  const gun = joint(gunSpin, 0, -SPIN_PIVOT.y, -SPIN_PIVOT.z);
  const gunBase = joint(gun, 0, 0.088, 0);
  gun.scale.setScalar(TUNE.GUN_SCALE);
  const muzzle = joint(gun, 0, 0.088, -0.37);
  const headPoint = joint(head, 0, 0.12, 0), chestPoint = joint(chest, 0, 0.25, 0);

  // ---- meshes: one per joint (see mergeParts), plus the poncho and the tinted pieces
  const W = 0xffffff; // (colour ignored: these go on a tinted material)
  // pelvis, belt, buckle; the holster is its own mesh because it changes side with the gun hand
  mesh(mergeParts('hips', [[boxG(0.37, 0.18, 0.23), C.trousers], [boxG(0.39, 0.06, 0.25), C.leather, 0, 0.075, 0], [boxG(0.08, 0.075, 0.03), C.brass, 0, 0.075, -0.13]]), mBody, hips);
  const holster = mesh(mergeParts('holster', [[boxG(0.075, 0.22, 0.14), C.leather]]), mBody, hips, 0.225, -0.08, 0.01, 0.12, 0, 0.06);
  // torso (a tapered block, wide at the shoulders) under the poncho
  mesh(mergeParts('torso', [[cylG(0.3, 0.245, 0.46, 4), C.shirt, 0, 0.23, 0, 0, PI / 4, 0, 1, 1, 0.62]]), mBody, chest);
  mesh(cached('poncho', () => ponchoGeo([[0, 1], [1, 2]], 1)), mPoncho, chest, 0, 0.485, 0);
  mesh(cached('ponchoStripe', () => ponchoGeo([[1.5, 1.8]], 1.035)), mTintCloth, chest, 0, 0.487, 0);
  // bandana: wrap round the neck, a triangle on the chest, a knot behind
  mesh(mergeParts('bandana', [[cylG(0.1, 0.115, 0.075, 6), W, 0, 0.49, 0],
    [cached('bib', () => new THREE.ConeGeometry(0.125, 0.19, 4)), W, 0, 0.4, -0.125, PI - 0.32, PI / 4, 0, 1, 1, 0.4],
    [boxG(0.07, 0.06, 0.05), W, 0.02, 0.47, 0.12, 0.3, 0, 0.2]]), mTint, chest);
  // head: skull, jaw, nose, moustache, hair at the back, eyes
  mesh(mergeParts('head', [[boxG(0.225, 0.2, 0.23), C.skin, 0, 0.125, 0], [boxG(0.19, 0.07, 0.19), C.skin, 0, 0.035, -0.012], [boxG(0.05, 0.065, 0.05), C.skin, 0, 0.105, -0.13],
    [boxG(0.15, 0.04, 0.03), C.hair, 0, 0.06, -0.118], [boxG(0.232, 0.15, 0.07), C.hair, 0, 0.12, 0.09],
    [boxG(0.035, 0.03, 0.02), C.hair, -0.055, 0.15, -0.108], [boxG(0.035, 0.03, 0.02), C.hair, 0.055, 0.15, -0.108]]), mBody, head);
  // hat: oval brim (longer front to back than it is wide), tapered crown, tinted band
  mesh(mergeParts('hat', [[cylG(0.29, 0.29, 0.026, 10), C.hat, 0, 0, 0, 0, 0, 0, 0.9, 1, 1.12], [cylG(0.118, 0.152, 0.17, 8), C.hat, 0, 0.097, 0]]), mBody, hat);
  mesh(cylG(0.154, 0.16, 0.05, 8), mTint, hat, 0, 0.04, 0);
  // arms: shirt sleeves, bare hands. The top of each upper arm wears a flap of poncho cloth: hidden under the poncho
  // while the arm hangs, and when the arm is raised (the hat tip) it reads as the poncho lifting with it rather than
  // the sleeve coming through the cloth.
  const gUpper = mergeParts('upperArm', [[boxG(0.115, UPPER + 0.04, 0.125), C.shirt, 0, -UPPER / 2 + 0.01, 0], [boxG(0.13, 0.2, 0.15), C.poncho, 0, -0.08, 0]]);
  const gFore = mergeParts('foreArm', [[boxG(0.1, FORE + 0.02, 0.105), C.shirt, 0, -FORE / 2, 0]]), gHand = mergeParts('hand', [[boxG(0.085, 0.105, 0.095), C.skin, 0, -0.045, 0]]);
  for (const [sh, el, ha] of [[shL, elL, haL], [shR, elR, haR]]) { mesh(gUpper, mBody, sh); mesh(gFore, mBody, el); mesh(gHand, mBody, ha); }
  // legs: trousers tucked into tall boots
  const gThigh = mergeParts('thigh', [[boxG(0.17, THIGH + 0.05, 0.18), C.trousers, 0, -THIGH / 2, 0]]);
  const gShin = mergeParts('shin', [[boxG(0.145, 0.2, 0.15), C.trousers, 0, -0.09, 0], [boxG(0.16, 0.25, 0.165), C.leather, 0, -SHIN + 0.115, 0]]);
  const gFoot = mergeParts('foot', [[boxG(0.15, 0.09, 0.3), C.leather, 0, -0.055, -0.06]]);
  for (const [leg, kn, ft] of [[legL, knL, ftL], [legR, knR, ftR]]) { mesh(gThigh, mBody, leg); mesh(gShin, mBody, kn); mesh(gFoot, mBody, ft); }
  // the gun: one merged mesh whose geometry is swapped when p.gun changes (gun space: barrel along -Z, up is +Y)
  const gunMesh = mesh(gunGeo(GUNS[0]), mBody, gun);

  // ---- rest pose: a relaxed gunslinger stance, gun arm tucked back so the muzzle stays near the hit cylinder
  const REST = {
    shRx: -0.7, shRy: -0.38, shRz: 0.15, elRx: 1.3,                  // gun arm: elbow back, forearm dropping forwards to the hip
    shLx: 0.06, shLz: -0.13, elLx: 0.3,                 // free arm hangs slightly bent
    legLx: 0.13, legLz: -0.07, knLx: -0.16,             // left foot a little forward
    legRx: -0.07, legRz: 0.07, knRx: -0.13,
  };
  // Hip pitch (a) and roll (b) that put the ankle `fwd` ahead and `lat` to the right of where a straight leg at the
  // base angles (a0, b0) would put it, for a knee bent by k. (Leg joints turn about X, then Z; the knee about X.)
  const _ik = { a: 0, b: 0 };
  function legIK(a0, b0, fwd, lat, k) {
    const h = THIGH + SHIN * Math.cos(k), w = -SHIN * Math.sin(k);            // ankle below / behind the hip joint, leg frame
    const b = Math.asin(clamp((LEG * Math.sin(b0) + lat) / h, -0.9, 0.9)), hb = h * Math.cos(b);
    _ik.b = b; _ik.a = Math.asin(clamp((LEG * Math.sin(a0) + fwd) / Math.hypot(hb, w), -0.95, 0.95)) + Math.atan2(w, hb);
  }
  // hip height that puts the lower foot on the ground for a given pair of leg poses
  const legReach = (hx, kx) => 0.02 + THIGH * Math.cos(hx) + SHIN * Math.cos(hx + kx) + 0.1;

  // ---- animation state (everything else is recomputed each frame)
  const st = { init: false, lf: 0, lr: 0, pitch: 0, phase: seed, dash: 0, dashF: 1, dashR: 0, emoteT: 0, wasEmote: false, wasAlive: true,
    hatOff: false, lastX: 0, lastZ: 0, flash: 0, fade: 1,
    hand: 1, gunSide: 1, gun: 0, kickK: 1,
    air: 0, wasAir: false, vy: 0, landT: 9, landK: 0 };   // air: 0..1 weight of the airborne pose; landT: seconds since touchdown   // hand: -1..1, eased towards p.hand; gunSide: which hand the gun is parented to
  const hatStart = new THREE.Vector3(), hatEnd = new THREE.Vector3();

  function putHatOn() {
    if (hat.parent !== head) head.add(hat);
    hat.position.set(hatRest.x, hatRest.y, hatRest.z); hat.rotation.set(hatRest.rx, 0, 0); st.hatOff = false;
  }
  function knockHatOff() { // move the hat into model space where it currently is, so it can tumble on its own
    model.updateWorldMatrix(true, false); hat.updateWorldMatrix(true, false);
    hat.getWorldPosition(hatStart); model.worldToLocal(hatStart);
    if (!Number.isFinite(hatStart.x + hatStart.y + hatStart.z)) hatStart.set(0, 1.72, 0);
    model.add(hat); st.hatOff = true;
    hatEnd.set(-0.62, 0.028, 1.38);
  }
  function setFlash(f) {
    if (f === st.flash || (f > 0 && Math.abs(f - st.flash) < 0.004)) return;
    st.flash = f; const c = TUNE.HIT_FLASH_COLOR, k = f * TUNE.HIT_FLASH;
    for (const m of mats) m.emissive.setRGB(c[0] * k, c[1] * k, c[2] * k);
  }

  function update(dt, time, p) {
    dt = clamp(num(dt), 0, 0.1); time = num(time);
    const px = num(p.pos.x), py = num(p.pos.y), pz = num(p.pos.z), yaw = num(p.yaw);
    group.position.set(px, py, pz); group.rotation.y = yaw;
    const alive = p.alive !== false, emoting = !!p.emote && alive;
    const gi = GUNS.indexOf(gunOf(p));
    if (gi !== st.gun) { // a different gun in the hand: its own model, muzzle point and kick
      const g = GUNS[gi], mz = gunModel(g).muzzle;
      st.gun = gi; st.kickK = num(g.kick, 1); gunMesh.geometry = gunGeo(g); muzzle.position.set(mz[0], mz[1], mz[2]);
    }
    const inAir = alive && p.grounded === false;

    // --- inputs, in the character's own frame, smoothed
    let vx = num(p.moveX), vz = num(p.moveZ);
    const sy = Math.sin(yaw), cy = Math.cos(yaw);
    let tf = -sy * vx - cy * vz, tr = cy * vx - sy * vz;       // forward and rightward speed
    const sp = num(p.speed);
    if (Math.hypot(tf, tr) < 0.05 && sp > 0.05) tf = sp;       // speed without a direction: assume forwards
    const tp = clamp(num(p.pitch), -1.35, 1.35);
    const jumped = Math.hypot(px - st.lastX, pz - st.lastZ) > TUNE.TELEPORT_DIST;
    st.lastX = px; st.lastZ = pz;
    const revived = alive && !st.wasAlive, emoteEnded = !emoting && st.wasEmote;
    const wantHand = p.hand === -1 ? -1 : 1;
    if (!st.init || jumped || revived || emoteEnded) { // reset: snap everything, no leftovers from the last round
      st.init = true; st.lf = tf; st.lr = tr; st.pitch = tp; st.dash = p.dashT > 0 ? 1 : 0; st.emoteT = 0; st.hand = wantHand;
      st.air = inAir ? 1 : 0; st.landT = 9;
    } else {
      if (!inAir && st.wasAir && alive) { st.landT = 0; st.landK = clamp(-st.vy / TUNE.LAND_FULL, 0.3, 1); }
      st.air = damp(st.air, inAir ? 1 : 0, inAir ? TUNE.AIR_IN : TUNE.AIR_OUT, dt); st.landT += dt;
      if (alive && st.hand !== wantHand) { const dh = 2 * dt / TUNE.HAND_SWAP_TIME; st.hand = wantHand > st.hand ? Math.min(wantHand, st.hand + dh) : Math.max(wantHand, st.hand - dh); }
      st.lf = damp(st.lf, tf, TUNE.VEL_SMOOTH, dt); st.lr = damp(st.lr, tr, TUNE.VEL_SMOOTH, dt);
      st.pitch = damp(st.pitch, tp, TUNE.PITCH_SMOOTH, dt);
    }
    // H runs from 1 (right-handed) to -1 (left-handed); everything one-sided in the pose is scaled or mirrored by it
    st.wasAir = inAir; if (inAir) st.vy = num(p.vy);
    // aW: weight of the airborne pose. vK: +1 rising fast .. -1 falling fast. land: the squash after touchdown.
    const aW = alive ? st.air : 0, vK = clamp(st.vy / TUNE.AIR_VY, -1, 1), up = Math.max(0, vK), dn = Math.max(0, -vK);
    const land = alive && st.landT < TUNE.LAND_TIME ? st.landK * Math.min(1, st.landT / 0.04) * (1 - st.landT / TUNE.LAND_TIME) ** 2 : 0;
    const H = st.hand, gs = H >= 0 ? 1 : -1, kH = (1 + H) / 2;
    if (gs !== st.gunSide) { st.gunSide = gs; (gs > 0 ? haR : haL).add(gunMount); holster.position.x = 0.225 * gs; holster.rotation.z = 0.06 * gs; }
    const shG = gs > 0 ? shR : shL, elG = gs > 0 ? elR : elL, haG = gs > 0 ? haR : haL, shF = gs > 0 ? shL : shR, haF = gs > 0 ? haL : haR;
    // the standing stance has the gun-side foot back
    const sLx = lerp(REST.legRx, REST.legLx, kH), sRx = lerp(REST.legLx, REST.legRx, kH), sKL = lerp(REST.knRx, REST.knLx, kH), sKR = lerp(REST.knLx, REST.knRx, kH);
    if (alive && st.hatOff) putHatOn();
    if (emoting) st.emoteT = st.wasEmote ? st.emoteT + dt : 0;
    st.wasEmote = emoting; st.wasAlive = alive;

    const speed = Math.hypot(st.lf, st.lr);
    const amt = clamp(speed / TUNE.WALK_SPEED, 0, 1);          // 0 standing .. 1 full walk
    const nf = speed > 0.01 ? st.lf / speed : 1, nr = speed > 0.01 ? st.lr / speed : 0;
    const dirK = nf >= 0 ? lerp(TUNE.STRIDE_SIDE, 1, nf * nf) : lerp(TUNE.STRIDE_SIDE, TUNE.STRIDE_BACK, nf * nf);
    const strideEff = lerp(TUNE.STRIDE_MIN, TUNE.STRIDE_MAX, amt) * dirK;
    st.phase = (st.phase + dt * 2 * PI * Math.min(speed, TUNE.WALK_SPEED * 1.25) / strideEff) % (2 * PI);
    const dashing = p.dashT > 0 && alive;
    if (dashing && speed > 0.01) { st.dashF = nf; st.dashR = nr; }
    st.dash = damp(st.dash, dashing ? 1 : 0, dashing ? TUNE.DASH_IN : TUNE.DASH_OUT, dt);
    const dW = alive ? st.dash : 0, df = st.dashF, dr = st.dashR;

    // --- timed pulses
    const tShot = time - num(p.shotAt, -99), tHit = time - num(p.hitAt, -99);
    let kick = 0, kickSlow = 0;
    if (alive && tShot >= 0 && tShot < TUNE.RECOIL_TIME) {
      const env = 1 - ss(TUNE.RECOIL_TIME * 0.7, TUNE.RECOIL_TIME, tShot); // guarantees exactly zero at the end
      kick = Math.min(1, tShot / TUNE.RECOIL_RISE) * Math.exp(-TUNE.RECOIL_DECAY * tShot) * env;
      // the body lags the gun: slower rise, slower settle, a touch of rebound
      kickSlow = Math.sin(Math.min(1, tShot / 0.09) * HALF_PI) * Math.exp(-6 * tShot) * Math.cos(tShot * 9) * env;
    }
    let flinch = 0, flash = 0;
    if (tHit >= 0 && tHit < TUNE.HIT_TIME) {
      const env = 1 - ss(TUNE.HIT_TIME * 0.6, TUNE.HIT_TIME, tHit);
      flinch = alive ? Math.min(1, tHit / 0.03) * Math.exp(-7 * tHit) * env : 0;
      flash = Math.exp(-11 * tHit) * env;
    }
    setFlash(flash);

    // --- emote weights
    let eW = 0, eUp = 0, eTip = 0, eNod = 0, eSpin = 0;
    if (emoting) {
      const P = TUNE.EMOTE_LOOP, te = st.emoteT % P;
      eW = ss(0, 0.25, te) * (1 - ss(P - 0.4, P - 0.05, te));
      const u = clamp((te - 0.2) / 1.2, 0, 1);
      eSpin = -2 * PI * TUNE.EMOTE_SPINS * (1 - (1 - u) * (1 - u) * (1 - u));  // fast, then winding down
      eUp = ss(1.25, 1.6, te) * (1 - ss(P - 0.5, P - 0.15, te));               // barrel swings up beside the shoulder
      eTip = ss(1.5, 1.85, te) * (1 - ss(2.55, 2.9, te));                      // free hand goes to the brim
      eNod = ss(1.85, 2.05, te) * (1 - ss(2.3, 2.55, te));                     // the tip itself
    }

    // --- death weights
    let dFall = 0, dCrumple = 0, dRest = 0, tDead = 0;
    if (!alive) {
      tDead = Math.max(0, time - num(p.diedAt, -99));
      const u = clamp(tDead / TUNE.DEATH_TIME, 0, 1);
      dCrumple = Math.sin(clamp(tDead / (TUNE.DEATH_TIME * 0.75), 0, 1) * PI); // knees buckle, then it no longer matters
      dFall = u * u * (1.6 - 0.6 * u);                                         // slow start, then topple
      dRest = ss(0.15, 1, u);                                                  // limbs settle into the lying pose
      if (!st.hatOff) knockHatOff();
    }
    const live = 1 - dRest;      // how much of the living pose remains
    const act = live * (1 - eW); // ... and of ordinary idle/walk arm behaviour

    // ================= pose =================
    const ph = st.phase, sL = Math.sin(ph); // sL tracks the left foot: +1 as it lands in front, -1 as it leaves behind
    const stand = (1 - amt) * (1 - dW);       // weight of the standing stance
    const walk = amt * (1 - dW) * live;
    const breath = Math.sin(time * 1.7 + seed), sway = Math.sin(time * 0.55 + seed * 1.3);

    // legs: each foot travels along the movement direction (hips space), lifting while it swings forwards
    const hipYaw = -TUNE.HIP_TWIST * nf * nr * amt * (1 - dW) * live; // turn the hips into diagonals
    const ch = Math.cos(hipYaw), sh = Math.sin(hipYaw);
    const hf = nf * ch - nr * sh, hr = nr * ch + nf * sh;             // movement direction in hip space
    // Each leg is a stance phase (foot planted, moving back under the body at exactly the travel speed, so it
    // does not skate) followed by a swing phase (lifted, carried forwards). The swing angle follows from the stride.
    const gaitW = Math.min(1, amt * 4) * (1 - dW) * live * (1 - aW);
    const fwdK = Math.max(0, hf);
    const stance = lerp(TUNE.STANCE_SLOW, lerp(TUNE.STANCE_SIDE, hf >= 0 ? TUNE.STANCE_RUN : TUNE.STANCE_SLOW, hf * hf), amt);
    gait(ph - HALF_PI, stance, gL); gait(ph + HALF_PI, stance, gR);
    const ang = Math.min(Math.asin(Math.min(0.8, strideEff * stance / 2 / LEG)), lerp(TUNE.SIDE_SWING_MAX, 0.9, hf * hf)) * gaitW;
    const lift = TUNE.KNEE_LIFT * (0.35 + 0.65 * amt) * (0.45 + 0.55 * Math.abs(hf)) * gaitW;
    const spread = 0.09 * Math.abs(hr) * gaitW;                       // side-steps: feet apart so the legs never scissor
    let aLx = sLx * stand + gL.s * ang * hf, aLz = REST.legLz * (stand + 0.5 * walk) - spread + gL.s * ang * hr;
    let aRx = sRx * stand + gR.s * ang * hf, aRz = REST.legRz * (stand + 0.5 * walk) + spread + gR.s * ang * hr;
    let kL = sKL * stand - (0.1 + 0.28 * gL.mid) * gaitW - lift * gL.lift;
    let kR = sKR * stand - (0.1 + 0.28 * gR.mid) * gaitW - lift * gR.lift;
    // the hip flexes extra while the knee is lifted, so the foot is thrown forwards and lands with a straighter knee
    // While walking, the hip angles are solved rather than guessed: the ankle goes where the stride puts it (moving
    // back under the body at exactly the travel speed while planted), whatever the knee is doing. Blended in with
    // speed so that the standing stance is untouched.
    if (gaitW > 0) {
      const half = LEG * Math.sin(ang);
      legIK(sLx * stand, REST.legLz * (stand + 0.5 * walk) - spread, gL.s * half * hf, gL.s * half * hr, kL);
      aLx = lerp(aLx, _ik.a, gaitW); aLz = lerp(aLz, _ik.b, gaitW);
      legIK(sRx * stand, REST.legRz * (stand + 0.5 * walk) + spread, gR.s * half * hf, gR.s * half * hr, kR);
      aRx = lerp(aRx, _ik.a, gaitW); aRz = lerp(aRz, _ik.b, gaitW);
    }
    aLx += 0.45 * lift * gL.lift * Math.max(0, hf); aRx += 0.45 * lift * gR.lift * Math.max(0, hf);

    // dash: a low lunge in the direction of travel, lead leg reaching, trail leg driving
    if (dW > 0.001) {
      aLx += dW * 1.0 * df; aLz += dW * (dr < 0 ? 0.8 : -0.3) * dr; kL += dW * -0.95; // the leg on the travel side reaches out,
      aRx += dW * -0.75 * df; aRz += dW * (dr > 0 ? 0.8 : -0.3) * dr; kR += dW * -0.55; // the other one stays behind and pushes
    }
    // in the air: no stride. Rising, the knees come up (lead leg high); falling, the legs reach down for the ground
    if (aW > 0.001) {
      const leadX = 0.45 + 0.35 * vK, leadK = -0.85 - 0.45 * vK, trailX = -0.05 + 0.2 * vK, trailK = -0.65 - 0.35 * vK, k = aW * (1 - 0.6 * dW);
      if (gs > 0) { aLx = lerp(aLx, leadX, k); kL = lerp(kL, leadK, k); aRx = lerp(aRx, trailX, k); kR = lerp(kR, trailK, k); }
      else { aRx = lerp(aRx, leadX, k); kR = lerp(kR, leadK, k); aLx = lerp(aLx, trailX, k); kL = lerp(kL, trailK, k); }
      aLz = lerp(aLz, -0.09, k); aRz = lerp(aRz, 0.09, k);
    }
    // landing: the knees take it
    if (land > 0) { kL -= TUNE.LAND_BEND * land; kR -= TUNE.LAND_BEND * 1.1 * land; aLx += 0.3 * land; aRx += 0.34 * land; }
    // flinch: knees give a little
    kL -= 0.3 * flinch; kR -= 0.38 * flinch; aLx += 0.15 * flinch; aRx += 0.2 * flinch;
    // death: buckle first; lying down, one knee stays up and the legs fall apart
    if (!alive) {
      aLx = aLx * live + dCrumple * 0.5 + dRest * 0.08; kL = kL * live - dCrumple * 1.0 - dRest * 0.1; aLz = aLz * live - dRest * 0.2;
      aRx = aRx * live + dCrumple * 0.6 + dRest * 0.62; kR = kR * live - dCrumple * 1.1 - dRest * 1.25; aRz = aRz * live + dRest * 0.16;
    }
    legL.rotation.set(aLx, 0, aLz); knL.rotation.x = kL; legR.rotation.set(aRx, 0, aRz); knR.rotation.x = kR;
    // keep the soles roughly flat on the ground (toes drop a little on the lifted foot)
    ftL.rotation.x = -(aLx + kL) * (alive ? 0.85 : 0.3) - 0.25 * lift * gL.lift - 0.45 * aW;   // (toes point down in the air)
    ftR.rotation.x = -(aRx + kR) * (alive ? 0.85 : 0.3) - 0.25 * lift * gR.lift - 0.45 * aW;

    // hips: height follows whichever leg reaches the ground, plus bob, crouch and weight shift
    // heel-off: late in a forward stance the heel rises and the leg pushes off the toe, which effectively lengthens it
    const heel = TUNE.HEEL_LIFT * gaitW * fwdK;
    const eL = heel * Math.max(0, -gL.s) ** 1.5 * (gL.lift === 0 ? 1 : Math.max(0, 1 - 2.5 * gL.lift));
    const eR = heel * Math.max(0, -gR.s) ** 1.5 * (gR.lift === 0 ? 1 : Math.max(0, 1 - 2.5 * gR.lift));
    ftL.rotation.x -= eL / 0.21; ftR.rotation.x -= eR / 0.21;
    let reach = Math.max(legReach(aLx, kL) * Math.cos(aLz) + (gL.lift === 0 ? eL : 0), legReach(aRx, kR) * Math.cos(aRz) + (gR.lift === 0 ? eR : 0));
    // At a run there is a moment with both feet in the air: carry the hips from the toe-off height of the trailing
    // leg to the touch-down height of the leading one, so the leading foot arrives instead of sliding along the ground.
    const trail = gL.a >= stance && gL.a < 0.5 ? -1 : gR.a >= stance && gR.a < 0.5 ? 1 : 0;
    if (trail !== 0 && gaitW > 0) {
      const fp = ((trail < 0 ? gL.a : gR.a) - stance) / (0.5 - stance), kk = (trail < 0 ? sKL : sKR) * stand - 0.1 * gaitW;
      const kk2 = (trail < 0 ? sKR : sKL) * stand - 0.1 * gaitW, zw = stand + 0.5 * walk;
      const toR = legReach((trail < 0 ? sLx : sRx) * stand - ang * hf, kk) * Math.cos((trail < 0 ? REST.legLz : REST.legRz) * zw + trail * spread - ang * hr);
      const tdR = legReach((trail < 0 ? sRx : sLx) * stand + ang * hf, kk2) * Math.cos((trail < 0 ? REST.legRz : REST.legLz) * zw - trail * spread + ang * hr);
      reach = lerp(reach, Math.max(reach, lerp(toR + heel, tdR, fp)), gaitW);
    }
    let hipY = alive ? Math.min(HIP_Y, reach) : lerp(Math.min(HIP_Y, reach), HIP_Y, dRest);
    if (aW > 0) hipY = lerp(hipY, HIP_Y - 0.04, aW);   // off the ground the feet come up to the body, not the body down to the feet
    hipY += -TUNE.BOB * walk * (0.5 + 0.5 * Math.cos(2 * ph)) - TUNE.DASH_DROP * dW * 0.4 - 0.05 * flinch;
    hips.position.set((sway * 0.014 * stand + 0.02 * eW * H) * live, hipY, 0.03 * kickSlow + 0.07 * flinch);
    hips.rotation.set(0, hipYaw + sL * 0.09 * walk * hf, (sway * 0.018 * stand + sL * 0.035 * walk + 0.05 * eW * H) * live);

    // whole body: lean into travel a little, lunge on dash, topple backwards on death
    let bodyX = (-0.05 * walk * nf - 0.12 * dW * df) * live, bodyZ = (-0.04 * walk * nr - 0.14 * dW * dr) * live, bodyY = 0, bodyH = 0;
    if (aW > 0) { bodyX += (-0.07 * up + 0.05 * dn - 0.3 * dW * df) * aW; bodyZ += -0.24 * dW * dr * aW; }   // an air dash is a flat lunge
    if (!alive) {
      bodyX += dFall * (HALF_PI - 0.03); bodyH = dFall * 0.105 + Math.sin(clamp((tDead - TUNE.DEATH_TIME) / 0.22, 0, 1) * PI) * 0.03;
      bodyY = dRest * 0.12;
    }
    body.rotation.set(bodyX, bodyY, bodyZ); body.position.set(0, bodyH, 0);

    // chest: breathing, counter-twist against the hips, aim pitch, lean, recoil rock, flinch
    const aim = st.pitch * live;
    let chX = 0.012 * breath * stand + TUNE.PITCH_CHEST * aim - 0.07 * walk * nf - TUNE.DASH_LEAN * dW * df
      + TUNE.RECOIL_TORSO * kickSlow + TUNE.HIT_LEAN * flinch + 0.07 * eUp * eW + (-0.1 * up + 0.04 * dn) * aW - 0.24 * land;
    let chY = -hipYaw - sL * 0.1 * walk * hf - TUNE.RECOIL_TWIST * kickSlow * H + TUNE.HIT_TWIST * flinch + 0.12 * eW * H;
    let chZ = 0.04 * walk * nr - 0.3 * dW * dr - 0.02 * sway * stand - 0.04 * eW * H;
    if (!alive) { chX = chX * live + 0.25 * dCrumple - 0.04 * dRest; chY = chY * live; chZ = chZ * live; }
    chest.rotation.set(chX, chY, chZ);
    chest.position.y = 0.08 + 0.004 * breath * stand;

    // head: follows the aim, stays level against the torso's leans, snaps back on recoil and hits
    let hdX = TUNE.PITCH_HEAD * aim + 0.05 * walk * nf + 0.6 * TUNE.DASH_LEAN * dW * df - 0.5 * TUNE.RECOIL_TORSO * kickSlow
      + 0.3 * flinch - 0.3 * eNod * eW + 0.06 * eW;
    let hdY = -0.5 * (chY + hipYaw) - 0.18 * eTip * eW * H, hdZ = -0.5 * chZ;
    if (!alive) { hdX = hdX * live - 0.35 * dCrumple + 0.18 * dRest; hdY = hdY * live + 0.35 * dRest; hdZ *= live; }
    head.rotation.set(hdX, hdY, hdZ);

    // free arm (written for a left arm): swings against the leg on its own side; tips the hat in the emote; flung out when dead
    const sF = sL * gs;
    let lX = REST.shLx + (-sF * TUNE.ARM_SWING * hf * walk) - 0.9 * dW * df + 0.5 * flinch + 0.1 * kickSlow;
    let lZ = REST.shLz - 0.12 * walk - 0.35 * dW - 0.35 * flinch, lE = REST.elLx + 0.55 * walk + 0.35 * Math.max(0, -sF) * walk + 0.5 * dW + 0.7 * flinch;
    let lY = 0;
    if (aW > 0) { lX += (0.4 * up - 0.25 * dn) * aW; lZ -= (0.45 + 0.35 * dn) * aW; lE += 0.25 * aW; }   // free arm out for balance
    if (land > 0) { lX += 0.35 * land; lE += 0.4 * land; }
    if (eW > 0) {
      const t = eTip * eW;
      lX = lerp(lX, 1.95 - 0.12 * eNod, t); lZ = lerp(lZ, 0.3, t); lE = lerp(lE, 2.05 + 0.1 * eNod, t); lY = -0.25 * t;
      lZ = lerp(lZ, -0.3, (1 - eTip) * eW * 0.6); lE = lerp(lE, 0.5, (1 - eTip) * eW * 0.6); // thumb-in-belt slouch otherwise
    }
    if (!alive) { lX = lX * live + 0.5 * dCrumple + 0.03 * dRest; lZ = lZ * live - 0.8 * dRest - 0.5 * dCrumple; lE = lE * live + 0.15 * dRest; }
    _aFree.x = lX; _aFree.y = -lY; _aFree.z = -lZ; _aFree.e = lE;

    // gun arm (written for a right arm): held steady at the hip; shares the aim pitch; absorbs recoil; spins and lifts in the emote
    let rX = REST.shRx + TUNE.PITCH_SHOULDER * aim + 0.035 * Math.cos(2 * ph) * walk - TUNE.RECOIL_SHOULDER * kick - 0.12 * kickSlow - 0.25 * flinch + 0.25 * dW * df;
    let rZ = REST.shRz + 0.04 * walk + 0.1 * kick + 0.25 * flinch, rE = REST.elRx + 0.04 * sL * walk + TUNE.RECOIL_ELBOW * kick - 0.3 * flinch;
    if (aim < 0) rE += 0.25 * aim; // looking down: straighten the elbow so the gun clears the thigh
    if (eW > 0) {
      rX = lerp(rX, lerp(0.1, 0.05, eUp), eW); rZ = lerp(rZ, lerp(0.25, 0.3, eUp), eW); rE = lerp(rE, lerp(1.95, 2.25, eUp), eW);
    }
    if (!alive) { rX = rX * live - 0.5 * dCrumple - 0.04 * dRest; rZ = rZ * live + 1.05 * dRest + 0.4 * dCrumple; rE = rE * live + 0.12 * dRest; }
    _aGun.x = rX; _aGun.y = REST.shRy * live; _aGun.z = rZ; _aGun.e = rE;

    // hand each pose to the arm that has that job (mid hand-over, both arms are part-way to the pass pose)
    let o = armPose(kH, _aOut); shR.rotation.set(o.x, o.y, o.z); elR.rotation.x = o.e;
    o = armPose(1 - kH, _aOut); shL.rotation.set(o.x, -o.y, -o.z); elL.rotation.x = o.e;
    shG.position.z = TUNE.RECOIL_BACK * kick; shG.position.y = 0.4 + 0.02 * kick + 0.003 * breath * stand;
    shF.position.z = 0; shF.position.y = 0.4 + 0.003 * breath * stand;
    haF.rotation.set(0.1 * eTip * eW, 0, 0);
    // The wrist makes up the difference so the barrel points exactly where the player is looking (plus muzzle
    // flip): hand = inverse(everything above it) * wanted orientation in the character's frame.
    const gunPitch = lerp(st.pitch, lerp(0.3, 1.32, eUp), eW) + TUNE.RECOIL_GUN * st.kickK * kick + 0.5 * flinch;
    _e.set(HALF_PI + gunPitch, (0.1 * kick - 0.35 * eW * (1 - eUp)) * gs, 0.12 * kick * gs, 'YXZ'); _qWant.setFromEuler(_e);
    _q.copy(body.quaternion).multiply(hips.quaternion).multiply(chest.quaternion).multiply(shG.quaternion).multiply(elG.quaternion).invert();
    haG.quaternion.copy(_q.multiply(_qWant));
    if (!alive) haG.quaternion.slerp(gs > 0 ? _qDead : _qDeadL, dRest);
    gunSpin.rotation.x = eW > 0 ? eSpin : 0;

    // hat: tilts with the tip; tumbles off on death and comes to rest beside the body
    if (!st.hatOff) {
      hat.position.set(hatRest.x, hatRest.y - 0.012 * eNod * eW, hatRest.z - 0.03 * eNod * eW);
      hat.rotation.set(hatRest.rx - 0.3 * eNod * eW, 0, 0);
    } else {
      const u = clamp(tDead / (TUNE.DEATH_TIME * 1.25), 0, 1), e = 1 - (1 - u) * (1 - u);
      const hop = Math.sin(u * PI) * 0.42 + (u >= 1 ? 0 : Math.abs(Math.sin(u * PI * 3)) * 0.05 * u);
      hat.position.set(lerp(hatStart.x, hatEnd.x, e), lerp(hatStart.y, hatEnd.y, u * u) + hop * (1 - u * 0.5), lerp(hatStart.z, hatEnd.z, e));
      hat.rotation.set(-u * 2 * PI + (1 - u) * hatRest.rx, 0.9 * e, 0.5 * Math.sin(u * PI));
    }
  }

  // start in the rest pose so the character is valid before the first update
  update(0, 0, { pos: _v.set(0, 0, 0), yaw: 0, pitch: 0, speed: 0, moveX: 0, moveZ: 0, alive: true, dashT: 0, shotAt: -99, hitAt: -99, diedAt: -99, emote: false, hand: 1, gun: 0, grounded: true, vy: 0 });
  st.init = false;

  return {
    group, update,
    getMuzzle(out) { return muzzle.getWorldPosition(out); },
    setTint(hex) { mTint.color.setHex(hex); mTintCloth.color.setHex(hex); },
    // --- optional extras
    setFade(alpha) {
      const a = clamp(num(alpha, 1), 0, 1);
      if (a === st.fade) return;
      const wasT = st.fade < 1, isT = a < 1; st.fade = a;
      model.visible = a > 0.02;
      for (const m of mats) { m.opacity = a; if (wasT !== isT) { m.transparent = isT; m.needsUpdate = true; } }
    },
    getHead(out) { return headPoint.getWorldPosition(out); },
    getChest(out) { return chestPoint.getWorldPosition(out); },
    // for tests only
    _debug: { st, muzzle, gunBase, gunMesh, holster, gait: { L: gL, R: gR }, joints: { body, hips, chest, head, hat, shL, elL, haL, shR, elR, haR, legL, knL, ftL, legR, knR, ftR, gunSpin }, mats },
  };
}
