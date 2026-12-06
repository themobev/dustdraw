// The gun ladder. Pure data plus three small helpers; nothing here touches the scene.
//
// Rules (match.js): both players start a match on GUNS[0]. Killing the opponent moves you one row down this table
// from the next round on; the loser keeps their gun. A kill with the last row wins the match. So a player's gun is
// always GUNS[rounds they have won], and a match is "first to GUNS.length kills". To retune a gun change its row;
// to reorder the ladder reorder the rows; to shorten or lengthen it remove or add rows (five to seven play well).
//
// Every gun fires ONE shot per trigger pull, from the hip, at the fixed centre dot. There is no scope, no aiming
// down sights and no zoom on any of them, and none must ever be added.
//
// Columns:
//   id        short key (also names the hand model below and the row's sound)
//   name      shown on the HUD
//   cooldown  seconds between shots
//   speed     bullet speed, m/s (the street is ~32 m between house fronts)
//   range     metres of flight before a bullet that hit nothing is dropped
//   drop      gravity on the bullet, m/s^2 (0 = flies dead straight). The dot shows where the bullet STARTS heading;
//             with drop it lands low at range, so the player holds over
//   delay     seconds between pulling the trigger and the shot leaving (a fuse). The shot goes where the dot is
//             when it leaves, not where it was when the trigger was pulled
//   damage    hits taken off the victim's CFG.HITS_TO_KILL per bullet (1 everywhere = two hits to kill)
//   recoil    [pitch, yaw] radians: upward camera kick per shot, and the most it kicks sideways (either way)
//   spread    null = fully accurate whatever the shooter is doing (the first three rows, by the owner's rule).
//             Otherwise { move, air, settle }: the gun is true only standing still on the ground. The shot is
//             thrown off by up to `move` radians at full walking speed (less when slower), up to `air` radians in
//             the air or during a dash, and the error dies away about `settle` seconds after stopping.
//             The HUD draws the current spread as a ring round the dot.
//   shake     camera shake for the local shooter (0..1)
//   kick      size of the muzzle-flip animation on the character (1 = the first gun's)
//   flash     muzzle flash size multiplier
//   tracer    { color, width (m), len (m) }
//   sound     synthesis numbers for audio.js: pitch (all layers), body (low thump level), crack (bright snap level),
//             tail (seconds of echo), boom (extra sub-bass, 0..1), level (overall)
export const GUNS = [
  { id: 'sixgun',    name: 'Six-Shooter',    cooldown: 1.0,  speed: 110, range: 90, drop: 0,   delay: 0,    damage: 1,
    recoil: [0.11, 0.045], spread: null,
    shake: 0.5,  kick: 1.0,  flash: 1.0,  tracer: { color: 0xffd27a, width: 0.05,  len: 9 },
    sound: { pitch: 1.0,  body: 1.0,  crack: 1.0,  tail: 1.15, boom: 0,   level: 1.0 } },
  { id: 'pocket',    name: 'Pocket Pistol',  cooldown: 1.0,  speed: 70,  range: 30, drop: 0,   delay: 0,    damage: 1,
    recoil: [0.13, 0.075], spread: null,
    shake: 0.4,  kick: 1.25, flash: 0.75, tracer: { color: 0xffe2a0, width: 0.04,  len: 6 },
    sound: { pitch: 1.5,  body: 0.55, crack: 1.15, tail: 0.6,  boom: 0,   level: 0.85 } },
  { id: 'longiron',  name: 'Long Iron',      cooldown: 1.35, speed: 95,  range: 90, drop: 0,   delay: 0,    damage: 1,
    recoil: [0.17, 0.06],  spread: null,
    shake: 0.6,  kick: 1.3,  flash: 1.15, tracer: { color: 0xffc866, width: 0.055, len: 10 },
    sound: { pitch: 0.82, body: 1.15, crack: 0.9,  tail: 1.35, boom: 0.25, level: 1.0 } },
  { id: 'carbine',   name: 'Saddle Carbine', cooldown: 1.4,  speed: 120, range: 90, drop: 0,   delay: 0,    damage: 1,
    recoil: [0.14, 0.05],  spread: { move: 0.06, air: 0.13, settle: 0.25 },
    shake: 0.55, kick: 0.8,  flash: 1.0,  tracer: { color: 0xfff0b8, width: 0.045, len: 12 },
    sound: { pitch: 1.2,  body: 0.8,  crack: 1.3,  tail: 1.5,  boom: 0,   level: 1.0 } },
  { id: 'buffalo',   name: 'Buffalo Rifle',  cooldown: 1.9,  speed: 80,  range: 90, drop: 7,   delay: 0,    damage: 1,
    recoil: [0.24, 0.07],  spread: { move: 0.08, air: 0.17, settle: 0.35 },
    shake: 0.8,  kick: 1.5,  flash: 1.4,  tracer: { color: 0xffb85a, width: 0.065, len: 11 },
    sound: { pitch: 0.62, body: 1.3,  crack: 0.8,  tail: 1.8,  boom: 0.6, level: 1.05 } },
  { id: 'flintlock', name: 'Old Flintlock',  cooldown: 2.2,  speed: 60,  range: 45, drop: 9.8, delay: 0.22, damage: 1,
    recoil: [0.2, 0.1],    spread: { move: 0.1, air: 0.2, settle: 0.4 },
    shake: 0.7,  kick: 1.6,  flash: 1.6,  tracer: { color: 0xffa64a, width: 0.07,  len: 7 },
    sound: { pitch: 0.74, body: 1.1,  crack: 0.6,  tail: 1.4,  boom: 0.45, level: 1.0 } },
];

// The gun a player holds. p.gun is an index into GUNS (missing or out of range reads as the nearest valid row).
export function gunOf(p) {
  const i = p && Number.isFinite(p.gun) ? p.gun | 0 : 0;
  return GUNS[i < 0 ? 0 : i >= GUNS.length ? GUNS.length - 1 : i];
}

// The spread (radians) a gun is heading for, for a shooter moving at `speed` (m/s over the ground), given the
// walking speed, whether they are off the ground and whether they are dashing.
export function spreadTarget(gun, speed, walkSpeed, airborne, dashing) {
  const s = gun.spread;
  if (!s) return 0;
  if (airborne || dashing) return s.air;
  const k = speed / walkSpeed;
  return k <= 0.04 ? 0 : s.move * (k > 1 ? 1 : k);      // (a hair of residual speed while stopping does not count)
}

// Moves p.spread towards its target: up at once, down over about gun.spread.settle seconds, then exactly 0.
export function stepSpread(p, dt, walkSpeed) {
  const gun = gunOf(p), s = gun.spread;
  if (!s) { p.spread = 0; return 0; }
  const want = spreadTarget(gun, p.speed || 0, walkSpeed, p.grounded === false, p.dashT > 0);
  let cur = Number.isFinite(p.spread) ? p.spread : 0;
  if (want >= cur) cur = want;
  else { cur = want + (cur - want) * Math.exp(-4 * dt / Math.max(0.02, s.settle)); if (cur - want < s.move * 0.04) cur = want; }
  p.spread = cur;
  return cur;
}

// ---------------------------------------------------------------------------------------------- hand models
// One low-poly model per gun id, in gun space: the barrel points along -Z, up is +Y, the hand holds it at the
// origin. Each part is [shape, colour, x, y, z, rx, ry, rz, sx, sy, sz] with shape ['box', w, h, d] or
// ['cyl', rTop, rBottom, h, segments] (a cylinder's axis is Y: turn it a quarter about X to lay it along the
// barrel). Colours name entries of character.js TUNE.COLORS. `muzzle` is where the bullet leaves. character.js
// merges each list into one mesh and scales it by its GUN_SCALE.
const Q = Math.PI / 2;
export const GUN_MODELS = {
  sixgun: { muzzle: [0, 0.088, -0.37], parts: [
    [['box', 0.04, 0.125, 0.058], 'wood', 0, -0.022, 0.03, -0.32, 0, 0],        // grip
    [['box', 0.046, 0.085, 0.13], 'metal', 0, 0.066, -0.03],                    // frame
    [['cyl', 0.05, 0.05, 0.095, 6], 'brass', 0, 0.078, -0.075, Q, 0, 0],        // drum
    [['box', 0.042, 0.048, 0.25], 'metal', 0, 0.088, -0.245],                   // barrel
    [['box', 0.026, 0.03, 0.17], 'metal', 0, 0.052, -0.2],                      // under-barrel lug
    [['box', 0.014, 0.03, 0.02], 'metal', 0, 0.124, -0.355],                    // front sight
    [['box', 0.018, 0.04, 0.03], 'metal', 0, 0.122, 0.04, -0.5, 0, 0],          // hammer
  ] },
  pocket: { muzzle: [0, 0.075, -0.19], parts: [                                 // a stubby two-barrel hideout gun
    [['box', 0.042, 0.105, 0.06], 'wood', 0, -0.02, 0.028, -0.5, 0, 0],         // bird's-head grip
    [['box', 0.044, 0.08, 0.075], 'brass', 0, 0.06, -0.02],                     // frame
    [['box', 0.04, 0.04, 0.13], 'metal', 0, 0.094, -0.12],                      // upper barrel
    [['box', 0.04, 0.04, 0.13], 'metal', 0, 0.056, -0.12],                      // lower barrel
    [['box', 0.016, 0.035, 0.026], 'metal', 0, 0.118, 0.022, -0.5, 0, 0],       // hammer
  ] },
  longiron: { muzzle: [0, 0.092, -0.5], parts: [                                // a heavy horse pistol: long barrel, fat drum
    [['box', 0.042, 0.135, 0.06], 'wood', 0, -0.026, 0.032, -0.3, 0, 0],
    [['box', 0.05, 0.09, 0.14], 'metal', 0, 0.068, -0.03],
    [['cyl', 0.058, 0.058, 0.105, 6], 'metal', 0, 0.082, -0.08, Q, 0, 0],
    [['cyl', 0.024, 0.027, 0.37, 6], 'metal', 0, 0.092, -0.315, Q, 0, 0],       // round barrel
    [['box', 0.022, 0.026, 0.3], 'brass', 0, 0.054, -0.27],                     // loading lever
    [['box', 0.014, 0.034, 0.02], 'brass', 0, 0.13, -0.485],
    [['box', 0.02, 0.045, 0.032], 'metal', 0, 0.128, 0.044, -0.5, 0, 0],
  ] },
  carbine: { muzzle: [0, 0.07, -0.6], parts: [                                  // short lever rifle carried at the hip
    [['box', 0.04, 0.1, 0.27], 'wood', 0, 0.01, 0.17, 0.2, 0, 0],               // stock, running back under the forearm
    [['box', 0.044, 0.085, 0.17], 'metal', 0, 0.055, -0.03],                    // receiver
    [['box', 0.03, 0.06, 0.09], 'brass', 0, -0.012, 0.0],                       // lever loop
    [['box', 0.05, 0.055, 0.2], 'wood', 0, 0.038, -0.2],                        // fore-end
    [['cyl', 0.017, 0.019, 0.49, 6], 'metal', 0, 0.07, -0.355, Q, 0, 0],        // barrel
    [['cyl', 0.013, 0.013, 0.3, 5], 'metal', 0, 0.04, -0.4, Q, 0, 0],           // magazine tube
    [['box', 0.012, 0.026, 0.018], 'metal', 0, 0.098, -0.585],
  ] },
  buffalo: { muzzle: [0, 0.075, -0.72], parts: [                                // long, thick, heavy
    [['box', 0.046, 0.12, 0.3], 'wood', 0, 0.0, 0.19, 0.24, 0, 0],              // stock
    [['box', 0.052, 0.1, 0.16], 'metal', 0, 0.055, -0.02],                      // breech block
    [['box', 0.02, 0.07, 0.03], 'brass', 0, 0.115, 0.03, -0.4, 0, 0],           // big side hammer
    [['box', 0.054, 0.06, 0.24], 'wood', 0, 0.035, -0.2],                       // fore-end
    [['cyl', 0.027, 0.031, 0.62, 6], 'metal', 0, 0.075, -0.41, Q, 0, 0],        // octagon-ish barrel
    [['box', 0.03, 0.018, 0.05], 'brass', 0, 0.105, -0.12],                     // rear sight block
    [['box', 0.014, 0.03, 0.02], 'metal', 0, 0.112, -0.7],
  ] },
  flintlock: { muzzle: [0, 0.085, -0.46], parts: [                              // a swept wooden pistol with a flared mouth
    [['box', 0.044, 0.13, 0.065], 'wood', 0, -0.03, 0.04, -0.75, 0, 0],         // drooping grip
    [['box', 0.03, 0.03, 0.05], 'brass', 0, -0.085, 0.085],                     // butt cap
    [['box', 0.046, 0.06, 0.36], 'wood', 0, 0.05, -0.19],                       // full-length stock
    [['cyl', 0.021, 0.024, 0.4, 6], 'metal', 0, 0.085, -0.23, Q, 0, 0],         // barrel
    [['cyl', 0.034, 0.022, 0.05, 6], 'brass', 0, 0.085, -0.44, Q, 0, 0],        // flared mouth
    [['box', 0.022, 0.06, 0.03], 'metal', 0.03, 0.115, 0.0, -0.45, 0, 0],       // cock, on the side lock
    [['box', 0.016, 0.03, 0.05], 'brass', 0.03, 0.09, -0.05],                   // pan and frizzen
  ] },
};
export const gunModel = (gun) => GUN_MODELS[gun.id] || GUN_MODELS.sixgun;
