// The map: a dusty western street with a house at each end and hay bales in the middle.
// buildWorld(scene, game) returns:
//   colliders: [{min,max,tag,noBlock?,noRay?}]   see physics.js. tag is one of: ground, wood, hay, stone, metal, bound
//   spawns:    [{pos:Vector3,yaw}, {pos,yaw}]     index = player.side
//   bounds:    {minX,maxX,minZ,maxZ}
//   nav:       {points:[{pos:Vector3,kind,side,face?}], links:[[i,j],...]}   waypoints for the bot
//   update(dt, time)                              ambient animation (dust, tumbleweed)
// Optional extras (not required by anyone): dims (the numbers the map was built from), sunDir (unit Vector3
// pointing at the sun).
//
// The map is identical under a 180-degree turn about the Y axis (x -> -x, z -> -z). Everything static is
// described ONCE for the half that belongs to side 0 (house at +Z) and then copied through that half turn, so
// symmetry holds by construction. Only the house trim colour differs between the two copies (CFG.TINTS[side]).
// All static geometry is merged into a few vertex-coloured meshes; there are no textures apart from one tiny
// generated dust sprite.
import * as THREE from 'three';
import { CFG } from './config.js';

// ------------------------------------------------------------------------------------------------ tunables
const TUNE = {
  // Layout (metres). The street runs along Z; side 0 owns +Z.
  HALF_W: 11,            // playable half width (fence line)
  HOUSE_FRONT_Z: 16,     // outer face of the front wall; fronts are 2x this apart
  HOUSE_HALF_W: 5,       // interior half width
  HOUSE_DEPTH: 7,        // interior depth
  CEILING: 3.2,
  WALL: 0.25,
  DOOR_HALF_W: 0.7, DOOR_H: 2.3,
  WIN_X: 3.0, WIN_HALF_W: 0.65, WIN_SILL: 1.0, WIN_TOP: 2.1,   // the two front windows
  SIDE_WIN_Z: [18.0, 19.1],                                    // one window in the +X wall of house 0
  SPAWN_Z: 12.5,         // far enough out that a camera 3 m behind the player is still outside the doorway
  BALE_TALL: 2.0,        // four layers: hides a standing player, also from a camera a little above head height
  BALE_LOW: 1.1,         // two layers: hides the legs and hips only

  // Light and atmosphere.
  SUN_ELEVATION: 38 * Math.PI / 180,   // the sun sits over +X, square to the street, so both house fronts get equal light
  SUN_COLOR: 0xffd49c, SUN_INTENSITY: 2.4,
  HEMI_SKY: 0xe2dcf2, HEMI_GROUND: 0xc79668, HEMI_INTENSITY: 1.5,
  STREET_FILL: 0.75,     // two weak shadowless lights along +Z and -Z that give the house fronts some shape
  LANTERN_COLOR: 0xffc27a, LANTERN_INTENSITY: 5, LANTERN_RANGE: 9,   // one per house interior
  FOG_COLOR: 0xeccb9c, FOG_NEAR: 34, FOG_FAR: 235,
  SKY_TOP: 0x6d9dc4, SKY_MID: 0xdcc3a0,
  SHADOW_MAP: 2048, SHADOW_BIAS: -0.0006, SHADOW_NORMAL_BIAS: 0.035,

  DUST_COUNT: 260, DUST_SIZE: 0.09, DUST_OPACITY: 0.45, DUST_WIND_X: 0.9, DUST_WIND_Z: 0.3,
  TUMBLEWEED_EVERY: [14, 30],   // seconds between tumbleweeds (min, max)
  TUMBLEWEED_SPEED: 3.6,
};

const PAL = {
  ground: 0xcd9c63, street: 0xdcb37e,
  wall: 0xd3bd9b, wallDark: 0x8a5d3c, woodDark: 0x6a4630, floor: 0xa87a52, roof: 0x7c5338, cream: 0xe6d3ac,
  hay: 0xdbb24a, twine: 0x9a7630,
  stone: 0x9d8672, metal: 0x4f4944, water: 0x6f97a3, canvas: 0xd8c59c,
  cactus: 0x6e8a52, mesa: 0xb9714b, mesaTop: 0xc98a5c,
  facadeA: 0x9c6c49, facadeB: 0xb39368, glassDark: 0x3d3029,
};

// ------------------------------------------------------------------------------------------------ helpers
function mulberry(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const hash2 = (x, z) => { const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453; return s - Math.floor(s); };

// A triangle soup with per-vertex colour and flat (per-face) normals.
class Soup {
  constructor() { this.p = []; this.n = []; this.c = []; }
  add(geom, matrix, color) {
    const pos = geom.attributes.position, idx = geom.index, count = idx ? idx.count : pos.count;
    const v = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()], e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
    for (let i = 0; i < count; i += 3) {
      for (let k = 0; k < 3; k++) { v[k].fromBufferAttribute(pos, idx ? idx.getX(i + k) : i + k); if (matrix) v[k].applyMatrix4(matrix); }
      e1.subVectors(v[1], v[0]); e2.subVectors(v[2], v[0]); e1.cross(e2);
      if (e1.lengthSq() < 1e-14) continue;
      e1.normalize();
      for (let k = 0; k < 3; k++) { this.p.push(v[k].x, v[k].y, v[k].z); this.n.push(e1.x, e1.y, e1.z); this.c.push(color.r, color.g, color.b); }
    }
  }
}

// Merge soups into one geometry. Each part is { soup, turned?: bool, tint?: Color } — `turned` applies the half
// turn about Y, `tint` multiplies the stored colour (used for house trim, which is stored as grey shades).
function assemble(parts) {
  let n = 0; for (const part of parts) n += part.soup.p.length;
  const P = new Float32Array(n), N = new Float32Array(n), C = new Float32Array(n);
  let o = 0;
  for (const { soup, turned, tint } of parts) {
    const s = turned ? -1 : 1, tr = tint ? tint.r : 1, tg = tint ? tint.g : 1, tb = tint ? tint.b : 1;
    for (let i = 0; i < soup.p.length; i += 3, o += 3) {
      P[o] = soup.p[i] * s; P[o + 1] = soup.p[i + 1]; P[o + 2] = soup.p[i + 2] * s;
      N[o] = soup.n[i] * s; N[o + 1] = soup.n[i + 1]; N[o + 2] = soup.n[i + 2] * s;
      C[o] = soup.c[i] * tr; C[o + 1] = soup.c[i + 1] * tg; C[o + 2] = soup.c[i + 2] * tb;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(N, 3));
  g.setAttribute('color', new THREE.BufferAttribute(C, 3));
  g.computeBoundingSphere();
  return g;
}

// ------------------------------------------------------------------------------------------------ the map
export function buildWorld(scene, game) {
  const T = TUNE, rng = mulberry(20261);
  const main = new Soup(), trim = new Soup(), far = new Soup();   // near props | tinted house trim | distant backdrop
  const half = [];                                                // colliders of the side-0 half
  const M = new THREE.Matrix4(), Q = new THREE.Quaternion(), V = new THREE.Vector3(), S = new THREE.Vector3(), E = new THREE.Euler();
  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const col = (hex, jitter = 0) => { const c = new THREE.Color(hex); if (jitter) c.multiplyScalar(1 + (rng() - 0.5) * 2 * jitter); return c; };
  const grey = (v) => new THREE.Color().setRGB(v, v, v);          // for trim: multiplied by the house tint later

  const box = (soup, x0, y0, z0, x1, y1, z1, color) => {
    M.compose(V.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2), Q.identity(), S.set(Math.abs(x1 - x0), Math.abs(y1 - y0), Math.abs(z1 - z0)));
    soup.add(unitBox, M, color);
  };
  const place = (soup, geom, color, x, y, z, sx = 1, sy = 1, sz = 1, ry = 0, rx = 0, rz = 0) => {
    M.compose(V.set(x, y, z), Q.setFromEuler(E.set(rx, ry, rz, 'YXZ')), S.set(sx, sy, sz));
    soup.add(geom, M, color);
  };
  const solid = (x0, y0, z0, x1, y1, z1, tag, extra) => {
    half.push(Object.assign({ min: new THREE.Vector3(Math.min(x0, x1), y0, Math.min(z0, z1)), max: new THREE.Vector3(Math.max(x0, x1), y1, Math.max(z0, z1)), tag }, extra));
  };
  // A wall made of horizontal boards (rows line up across neighbouring pieces), optionally with its collider.
  const BOARD = 0.4;
  const boards = (x0, y0, z0, x1, y1, z1, hex, collide = true, jitter = 0.07) => {
    for (let r = Math.floor(y0 / BOARD + 1e-6); r * BOARD < y1 - 1e-6; r++) {
      box(main, x0, Math.max(y0, r * BOARD), z0, x1, Math.min(y1, (r + 1) * BOARD), z1, col(hex, jitter));
    }
    if (collide) solid(x0, y0, z0, x1, y1, z1, 'wood');
  };
  // Floorboards: thin strips with their top at y = top.
  const planks = (x0, z0, x1, z1, top, hex) => {
    const n = Math.max(1, Math.round((z1 - z0) / 0.5)), w = (z1 - z0) / n;
    for (let i = 0; i < n; i++) box(main, x0, -0.05, z0 + i * w, x1, top, z0 + (i + 1) * w, col(hex, 0.06));
  };

  // ---------------------------------------------------------------------------------------------- house
  const FZ = T.HOUSE_FRONT_Z, W = T.WALL, HW = T.HOUSE_HALF_W, CH = T.CEILING, HWD = T.HALF_W;
  const ZI0 = FZ + W, ZI1 = ZI0 + T.HOUSE_DEPTH, ZB = ZI1 + W, XO = HW + W;   // interior front/back, outer back, outer side
  const DW = T.DOOR_HALF_W, WX0 = T.WIN_X - T.WIN_HALF_W, WX1 = T.WIN_X + T.WIN_HALF_W, SILL = T.WIN_SILL, WTOP = T.WIN_TOP;
  {
    // Front wall: solid piers, window sills and lintels, door lintel.
    boards(-XO, 0, FZ, -WX1, CH, ZI0, PAL.wall); boards(-WX0, 0, FZ, -DW, CH, ZI0, PAL.wall);
    boards(DW, 0, FZ, WX0, CH, ZI0, PAL.wall); boards(WX1, 0, FZ, XO, CH, ZI0, PAL.wall);
    for (const s of [-1, 1]) {
      const a = Math.min(s * WX0, s * WX1), b = Math.max(s * WX0, s * WX1);
      boards(a, 0, FZ, b, SILL, ZI0, PAL.wall); boards(a, WTOP, FZ, b, CH, ZI0, PAL.wall);
    }
    boards(-DW, T.DOOR_H, FZ, DW, CH, ZI0, PAL.wall);
    // False front rising above the roof line (a stepped parapet).
    boards(-XO, CH, FZ, XO, 4.4, ZI0, PAL.wall); boards(-3, 4.4, FZ, 3, 5.0, ZI0, PAL.wall);
    // Side walls; the +X one has a small window.
    const [SZ0, SZ1] = T.SIDE_WIN_Z;
    boards(-XO, 0, ZI0, -HW, CH, ZI1, PAL.wall);
    boards(HW, 0, ZI0, XO, CH, SZ0, PAL.wall); boards(HW, 0, SZ1, XO, CH, ZI1, PAL.wall);
    boards(HW, 0, SZ0, XO, SILL, SZ1, PAL.wall); boards(HW, WTOP, SZ0, XO, CH, SZ1, PAL.wall);
    // Back wall and the roof slab (its underside is the ceiling).
    boards(-XO, 0, ZI1, XO, CH, ZB, PAL.wall);
    for (let i = 0, n = 12, w = (ZB + 0.15 - ZI0) / n; i < n; i++) box(main, -XO - 0.15, CH, ZI0 + i * w, XO + 0.15, CH + 0.25, ZI0 + (i + 1) * w, col(PAL.roof, 0.07));
    solid(-XO - 0.15, CH, ZI0, XO + 0.15, CH + 0.25, ZB + 0.15, 'wood');
    // Floors: walkable, so the colliders are noBlock and exist only so bullets report wood rather than dirt.
    planks(-HW, ZI0, HW, ZI1, 0.02, PAL.floor); planks(-DW, FZ, DW, ZI0, 0.02, PAL.floor); planks(-XO, FZ - 1.3, XO, FZ, 0.02, PAL.floor);
    solid(-HW, -0.2, FZ, HW, 0.02, ZI1, 'wood', { noBlock: true }); solid(-XO, -0.2, FZ - 1.3, XO, 0.02, FZ, 'wood', { noBlock: true });

    // Trim in the house colour (visual only; nothing here intrudes into an opening).
    const P = 0.05;                                   // how far trim stands proud of the wall
    for (const s of [-1, 1]) {
      const a = Math.min(s * WX0, s * WX1), b = Math.max(s * WX0, s * WX1);
      box(trim, a - 0.1, SILL - 0.1, FZ - P, a, WTOP + 0.1, FZ, grey(1)); box(trim, b, SILL - 0.1, FZ - P, b + 0.1, WTOP + 0.1, FZ, grey(1));
      box(trim, a, WTOP, FZ - P, b, WTOP + 0.1, FZ, grey(1)); box(trim, a - 0.14, SILL - 0.1, FZ - 0.1, b + 0.14, SILL, FZ, grey(1.08));
      box(trim, a - 0.66, SILL - 0.05, FZ - 0.04, a - 0.12, WTOP + 0.05, FZ, grey(0.78)); box(trim, b + 0.12, SILL - 0.05, FZ - 0.04, b + 0.66, WTOP + 0.05, FZ, grey(0.78)); // shutters
      box(trim, s * DW, 0, FZ - P, s * (DW + 0.12), T.DOOR_H + 0.12, FZ, grey(1));
      box(trim, s * (XO - 0.14), 0, FZ - 0.03, s * (XO + 0.03), CH, FZ + 0.12, grey(0.9));              // corner boards
      box(trim, s * 3, 4.4, FZ - 0.07, s * (XO + 0.06), 4.52, ZI0 + 0.04, grey(0.95));                  // parapet shoulders
    }
    box(trim, -DW, T.DOOR_H, FZ - P, DW, T.DOOR_H + 0.12, FZ, grey(1));
    box(trim, -3.06, 5.0, FZ - 0.07, 3.06, 5.12, ZI0 + 0.04, grey(0.95));
    box(trim, -2.3, 3.5, FZ - 0.06, 2.3, 4.25, FZ, grey(0.92));                                         // sign board (blank)
    box(main, -2.08, 3.64, FZ - 0.08, 2.08, 4.11, FZ - 0.06, col(PAL.cream));
    box(trim, XO, SILL - 0.1, SZ0 - 0.1, XO + P, WTOP + 0.1, SZ0, grey(1)); box(trim, XO, SILL - 0.1, SZ1, XO + P, WTOP + 0.1, SZ1 + 0.1, grey(1));
    box(trim, XO, WTOP, SZ0, XO + P, WTOP + 0.1, SZ1, grey(1)); box(trim, XO, SILL - 0.1, SZ0 - 0.14, XO + 0.1, SILL, SZ1 + 0.14, grey(1.08));
    // The door, swung fully open against the inside of the front wall.
    box(main, DW + 0.08, 0.02, ZI0, DW + 1.33, T.DOOR_H - 0.06, ZI0 + 0.05, col(PAL.woodDark));
    box(trim, DW + 0.2, 1.25, ZI0 + 0.05, DW + 1.21, 2.1, ZI0 + 0.065, grey(0.85)); box(trim, DW + 0.2, 0.2, ZI0 + 0.05, DW + 1.21, 1.1, ZI0 + 0.065, grey(0.85));

    // A few props against the back wall, well clear of the windows and door.
    box(main, -3.7, 0.78, ZI1 - 0.95, -1.8, 0.86, ZI1 - 0.03, col(PAL.wallDark));                       // table
    for (const [tx, tz] of [[-3.6, ZI1 - 0.88], [-1.98, ZI1 - 0.88], [-3.6, ZI1 - 0.18], [-1.98, ZI1 - 0.18]]) box(main, tx, 0.02, tz, tx + 0.08, 0.78, tz + 0.08, col(PAL.woodDark));
    box(main, -3.1, 0.86, ZI1 - 0.6, -2.75, 1.12, ZI1 - 0.3, col(PAL.cream));                           // jug
    solid(-3.7, 0, ZI1 - 0.95, -1.8, 0.86, ZI1, 'wood');
    box(main, 2.5, 0.02, ZI1 - 1.05, 4.9, 0.42, ZI1 - 0.03, col(PAL.woodDark));                         // bed
    box(trim, 2.5, 0.42, ZI1 - 1.05, 4.2, 0.54, ZI1 - 0.03, grey(0.9)); box(main, 4.2, 0.42, ZI1 - 0.95, 4.85, 0.6, ZI1 - 0.13, col(PAL.cream));
    box(main, 4.9, 0.02, ZI1 - 1.05, 4.98, 0.95, ZI1 - 0.03, col(PAL.woodDark));
    solid(2.5, 0, ZI1 - 1.05, HW, 0.6, ZI1, 'wood');
    box(main, -0.9, 1.7, ZI1 - 0.28, 0.9, 1.75, ZI1, col(PAL.wallDark));                                // shelf
    for (let i = 0; i < 4; i++) box(main, -0.7 + i * 0.4, 1.75, ZI1 - 0.2, -0.52 + i * 0.4, 1.93 + (i % 2) * 0.1, ZI1 - 0.06, col(i % 2 ? PAL.cream : PAL.metal, 0.1));
    box(main, -0.02, CH - 0.45, ZI0 + 3.4, 0.02, CH, ZI0 + 3.44, col(PAL.metal));                       // lantern on a rod
    box(main, -0.1, CH - 0.7, ZI0 + 3.32, 0.1, CH - 0.45, ZI0 + 3.52, new THREE.Color(3.2, 2.2, 1.0));  // over-bright: reads as lit
  }

  // ---------------------------------------------------------------------------------------------- hay
  // A stack fills its footprint exactly; alternate layers are split the other way so it reads as stacked bales.
  const hay = (x0, z0, x1, z1, layers, height) => {
    const h = height / layers, xm = (x0 + x1) / 2, zm = (z0 + z1) / 2;
    for (let l = 0; l < layers; l++) {
      const y0 = l * h, y1 = y0 + h;
      const cells = l % 2 === 0 ? [[x0, z0, x1, zm], [x0, zm, x1, z1]] : [[x0, z0, xm, z1], [xm, z0, x1, z1]];
      for (const [a, b, c, d] of cells) {
        box(main, a, y0, b, c, y1, d, col(PAL.hay, 0.09));
        // twine: two thin bands around each bale, across its short side
        const alongX = c - a > d - b;
        for (const f of [0.28, 0.72]) {
          if (alongX) { const x = a + (c - a) * f; box(main, x - 0.025, y0 + 0.01, b - 0.012, x + 0.025, y1 + (l === layers - 1 ? 0.012 : -0.01), d + 0.012, col(PAL.twine)); }
          else { const z = b + (d - b) * f; box(main, a - 0.012, y0 + 0.01, z - 0.025, c + 0.012, y1 + (l === layers - 1 ? 0.012 : -0.01), z + 0.025, col(PAL.twine)); }
        }
      }
    }
    solid(x0, 0, z0, x1, height, z1, 'hay');
  };
  hay(0, -0.5, 2.0, 0.5, 4, T.BALE_TALL);          // half of the centre wall (its turned copy is the other half)
  hay(2.8, 4.6, 4.4, 5.6, 4, T.BALE_TALL);         // tall stack on this half's right, in front of the right window
  hay(-5.4, 7.2, -3.8, 8.2, 2, T.BALE_LOW);        // low bale on this half's left...
  hay(-7.0, 7.2, -5.4, 8.2, 4, T.BALE_TALL);       // ...with a tall stack against it: full cover and a rest to shoot over
  hay(-7.4, -0.5, -5.8, 0.5, 2, T.BALE_LOW);       // low bale on the centre line, out on the flank
  // loose hay on the ground beside the stacks (visual only)
  for (const [hx, hz] of [[0.9, 0.95], [3.4, 6.0], [-4.9, 8.6], [-6.4, 0.9]]) box(main, hx - 0.45, 0, hz - 0.3, hx + 0.45, 0.035, hz + 0.3, col(PAL.hay, 0.1));

  // ---------------------------------------------------------------------------------------------- props
  const cyl8 = new THREE.CylinderGeometry(1, 1, 1, 8), cyl10 = new THREE.CylinderGeometry(1, 1, 1, 10);
  { // Wagon by the fence. The collider starts above the axles so shots can pass under the bed.
    const x0 = 8.3, x1 = 10.9, z0 = 3.0, z1 = 4.6;
    box(main, x0, 0.55, z0 + 0.12, x1, 0.68, z1 - 0.12, col(PAL.wallDark));
    box(main, x0, 0.68, z0 + 0.12, x1, 1.25, z0 + 0.18, col(PAL.wall, 0.05)); box(main, x0, 0.68, z1 - 0.18, x1, 1.25, z1 - 0.12, col(PAL.wall, 0.05));
    box(main, x0, 0.68, z0 + 0.18, x0 + 0.06, 1.25, z1 - 0.18, col(PAL.wall, 0.05)); box(main, x1 - 0.06, 0.68, z0 + 0.18, x1, 1.25, z1 - 0.18, col(PAL.wall, 0.05));
    box(main, x0 + 0.06, 0.68, z0 + 0.18, x1 - 0.06, 1.16, z1 - 0.18, col(PAL.canvas));                // tarped load
    for (const wx of [x0 + 0.5, x1 - 0.5]) {
      box(main, wx - 0.04, 0.46, z0 + 0.04, wx + 0.04, 0.55, z1 - 0.04, col(PAL.woodDark));
      for (const wz of [z0 + 0.05, z1 - 0.05]) {
        place(main, cyl10, col(PAL.woodDark), wx, 0.5, wz, 0.5, 0.09, 0.5, 0, Math.PI / 2);
        place(main, cyl8, col(PAL.metal), wx, 0.5, wz, 0.1, 0.13, 0.1, 0, Math.PI / 2);
      }
    }
    box(main, x0 - 1.5, 0.06, 3.76, x0, 0.13, 3.84, col(PAL.woodDark));                                 // tongue resting on the ground
    solid(x0, 0.5, z0, HWD, 1.25, z1, 'wood');   // reaches the fence line: no gap to squeeze into
  }
  { // Water trough on the left of the street.
    const x0 = -10.95, x1 = -8.95, z0 = 12.6, z1 = 13.4, h = 0.7, w = 0.07;
    box(main, x0, 0, z0, x1, h, z0 + w, col(PAL.wallDark, 0.05)); box(main, x0, 0, z1 - w, x1, h, z1, col(PAL.wallDark, 0.05));
    box(main, x0, 0, z0 + w, x0 + w, h, z1 - w, col(PAL.wallDark, 0.05)); box(main, x1 - w, 0, z0 + w, x1, h, z1 - w, col(PAL.wallDark, 0.05));
    box(main, x0 + w, 0, z0 + w, x1 - w, h - 0.12, z1 - w, col(PAL.water));
    solid(-HWD, 0, z0, x1, h, z1, 'wood');
  }
  { // Crates in the yard beside the house (cover against the side window).
    const x0 = 8.5, z0 = 17.5, s = 0.7;
    for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) for (let k = 0; k < 2; k++) {
      const a = x0 + i * s, b = z0 + j * s, y = k * s;
      box(main, a, y, b, a + s, y + s, b + s, col(PAL.wall, 0.12));
      box(main, a - 0.012, y + 0.28, b - 0.012, a + s + 0.012, y + 0.42, b + s + 0.012, col(PAL.wallDark, 0.05));
    }
    solid(x0, 0, z0, x0 + 2 * s, 2 * s, z0 + 2 * s, 'wood');
  }
  { // Two barrels beside the house on the other side.
    for (const bx of [-6.29, -5.61]) {
      place(main, cyl8, col(PAL.wallDark, 0.08), bx, 0.475, 16.72, 0.32, 0.95, 0.32, bx);
      for (const by of [0.22, 0.73]) place(main, cyl8, col(PAL.metal), bx, by, 16.72, 0.345, 0.06, 0.345, bx);
      place(main, cyl8, col(PAL.woodDark), bx, 0.93, 16.72, 0.29, 0.02, 0.29, bx);
    }
    solid(-6.65, 0, 16.37, -XO, 0.95, 17.07, 'wood');
  }

  // ---------------------------------------------------------------------------------------------- edges
  const ZEND = ZB;                 // the arena ends at the fence line and at the back of the houses
  const fence = (ax, az, bx, bz) => {
    const len = Math.hypot(bx - ax, bz - az), n = Math.max(1, Math.round(len / 2.4)), alongZ = Math.abs(bz - az) > Math.abs(bx - ax);
    for (let i = 0; i <= n; i++) {
      const x = ax + (bx - ax) * i / n, z = az + (bz - az) * i / n;
      box(main, x - 0.07, 0, z - 0.07, x + 0.07, 1.2 + (rng() - 0.5) * 0.08, z + 0.07, col(PAL.woodDark, 0.1));
    }
    for (const y of [0.5, 0.95]) {
      if (alongZ) box(main, ax - 0.03, y - 0.06, Math.min(az, bz), ax + 0.03, y + 0.06, Math.max(az, bz), col(PAL.wallDark, 0.06));
      else box(main, Math.min(ax, bx), y - 0.06, az - 0.03, Math.max(ax, bx), y + 0.06, az + 0.03, col(PAL.wallDark, 0.06));
    }
  };
  fence(HWD + 0.12, -ZEND - 0.12, HWD + 0.12, ZEND + 0.12);          // the whole +X side (its copy is the -X side)
  fence(XO + 0.2, ZEND + 0.12, HWD + 0.12, ZEND + 0.12); fence(-HWD - 0.12, ZEND + 0.12, -XO - 0.2, ZEND + 0.12);
  solid(HWD, 0, -ZEND - 3, HWD + 3, 12, ZEND + 3, 'bound', { noRay: true });
  solid(-HWD - 3, 0, ZEND, HWD + 3, 12, ZEND + 3, 'bound', { noRay: true });

  // False-front shops beyond the fence on the +X side (the copies line the -X side). Out of reach; they stop bullets.
  const shop = (z0, z1, h, hex, awning) => {
    const x0 = 14.5, x1 = 20.5, zm = (z0 + z1) / 2;
    boards(x0, 0, z0, x0 + 0.25, h, z1, hex, false, 0.06);
    box(main, x0 + 0.25, 0, z0, x1, h - 0.9, z1, col(hex, 0.04));
    solid(x0, 0, z0, x1, h, z1, 'wood');
    box(main, x0 - 0.06, h, z0 - 0.08, x0 + 0.3, h + 0.14, z1 + 0.08, col(PAL.woodDark));
    box(main, x0 - 0.03, 0, zm - 0.6, x0, 2.2, zm + 0.6, col(PAL.glassDark));                           // door
    for (const s of [-1, 1]) {
      const wz = zm + s * (z1 - z0) * 0.3;
      box(main, x0 - 0.03, 1.0, wz - 0.6, x0, 2.1, wz + 0.6, col(PAL.glassDark));
      box(main, x0 - 0.05, 0.92, wz - 0.68, x0 - 0.01, 1.0, wz + 0.68, col(PAL.cream)); box(main, x0 - 0.05, 2.1, wz - 0.68, x0 - 0.01, 2.18, wz + 0.68, col(PAL.cream));
    }
    box(main, x0 - 0.05, h - 1.25, zm - 1.9, x0, h - 0.5, zm + 1.9, col(PAL.cream, 0.04));              // blank sign
    if (awning) {
      box(main, x0 - 1.5, 2.75, z0 + 0.2, x0, 2.87, z1 - 0.2, col(PAL.roof));
      for (const pz of [z0 + 0.35, zm, z1 - 0.35]) box(main, x0 - 1.42, 0, pz - 0.06, x0 - 1.3, 2.75, pz + 0.06, col(PAL.woodDark));
      planks(x0 - 1.5, z0 + 0.2, x0, z1 - 0.2, 0.06, PAL.floor);
    }
  };
  shop(2.6, 11.4, 4.7, PAL.facadeA, true);
  shop(-11.4, -2.6, 4.1, PAL.facadeB, false);

  // ---------------------------------------------------------------------------------------------- desert
  const rockGeo = new THREE.IcosahedronGeometry(1, 0);
  const rock = (x, z, r) => place(main, rockGeo, col(PAL.stone, 0.12), x, r * 0.3, z, r * (0.8 + rng() * 0.5), r * (0.5 + rng() * 0.35), r * (0.8 + rng() * 0.5), rng() * 6.3, rng() * 0.4);
  const cyl6 = new THREE.CylinderGeometry(1, 1, 1, 6);
  const cactus = (x, z, h) => {
    const c = col(PAL.cactus, 0.1), r = 0.2 + h * 0.03;
    place(main, cyl6, c, x, h / 2, z, r, h, r, rng() * 6);
    place(main, cyl6, c, x, h + r * 0.3, z, r * 0.75, r * 0.6, r * 0.75);
    const arms = 1 + (rng() < 0.6 ? 1 : 0);
    for (let i = 0; i < arms; i++) {
      const a = rng() * Math.PI + i * Math.PI, ay = h * (0.38 + rng() * 0.2), al = 0.55 + rng() * 0.25, ah = h * (0.25 + rng() * 0.2), ar = r * 0.72;
      const dx = Math.cos(a), dz = Math.sin(a);
      place(main, cyl6, c, x + dx * al / 2, ay, z + dz * al / 2, ar, al + ar, ar, -a, 0, Math.PI / 2);
      place(main, cyl6, c, x + dx * al, ay + ah / 2, z + dz * al, ar, ah, ar);
    }
  };
  // Dressing just outside the fence and the open desert beyond. Only the +Z half is listed; the turn fills the rest.
  for (const [x, z, r] of [[12.2, 14.2, 0.7], [12.6, 15.4, 0.45], [-12.3, 19.5, 0.8], [12.4, 21.5, 0.6], [-12.1, 5.5, 0.5], [13.3, 0.6, 0.55], [-7.5, 25.6, 0.9], [8.2, 25.2, 0.7]]) rock(x, z, r);
  for (let i = 0; i < 22; i++) {
    const a = rng() * Math.PI, d = 30 + rng() * 55, x = Math.cos(a) * d, z = Math.sin(a) * d * 0.9 + 4;
    if (Math.abs(x) < 23 && z < 27) continue;
    if (rng() < 0.45) cactus(x, z, 1.8 + rng() * 2.2); else rock(x, z, 0.6 + rng() * 1.6);
  }
  cactus(13.2, 18.6, 3.1); cactus(-13.6, 12.5, 2.4); cactus(-3.5, 28.5, 3.4); cactus(16.5, 26.5, 2.2);
  // Mesas on the horizon (separate mesh: no shadows, mostly haze).
  const mesaGeo = new THREE.CylinderGeometry(0.78, 1, 1, 7);
  for (let i = 0; i < 7; i++) {
    const a = (i + 0.2 + rng() * 0.6) / 7 * Math.PI, d = 125 + rng() * 60, x = Math.cos(a) * d, z = Math.sin(a) * d;
    const w = 16 + rng() * 26, h = 13 + rng() * 16, ry = rng() * 6, sq = 0.6 + rng() * 0.7;
    place(far, mesaGeo, col(PAL.mesa, 0.08), x, h * 0.3 - 0.5, z, w * 1.25, h * 0.6 + 1, w * 1.25 * sq, ry);
    place(far, mesaGeo, col(PAL.mesaTop, 0.08), x, h * 0.8, z, w * 0.82, h * 0.42, w * 0.82 * sq, ry + 0.4);
  }

  // ---------------------------------------------------------------------------------------------- colliders
  const colliders = [{ min: new THREE.Vector3(-400, -2, -400), max: new THREE.Vector3(400, 0, 400), tag: 'ground', noBlock: true }];
  for (const c of half) colliders.push(c);
  for (const c of half) { // the half turn
    const m = Object.assign({}, c);
    m.min = new THREE.Vector3(-c.max.x, c.min.y, -c.max.z); m.max = new THREE.Vector3(-c.min.x, c.max.y, -c.min.z);
    colliders.push(m);
  }
  const bounds = { minX: -HWD, maxX: HWD, minZ: -ZEND, maxZ: ZEND };
  const spawns = [{ pos: new THREE.Vector3(0, 0, T.SPAWN_Z), yaw: 0 }, { pos: new THREE.Vector3(0, 0, -T.SPAWN_Z), yaw: Math.PI }];

  // ---------------------------------------------------------------------------------------------- meshes
  const tint = (i) => new THREE.Color(CFG.TINTS[i]).lerp(new THREE.Color(0xffffff), 0.06);
  const lambert = new THREE.MeshLambertMaterial({ vertexColors: true });
  lambert.shadowSide = THREE.FrontSide;   // cast from the lit faces: with the default (back faces) thin walls leak light along their base
  const town = new THREE.Mesh(assemble([
    { soup: main }, { soup: main, turned: true },
    { soup: trim, tint: tint(0) }, { soup: trim, turned: true, tint: tint(1) },
  ]), lambert);
  town.castShadow = town.receiveShadow = true; town.name = 'town'; scene.add(town);
  const backdrop = new THREE.Mesh(assemble([{ soup: far }, { soup: far, turned: true }]), lambert);
  backdrop.name = 'backdrop'; scene.add(backdrop);

  scene.add(buildGround(T));
  buildSky(scene, T);

  // ---------------------------------------------------------------------------------------------- light
  const sunDir = new THREE.Vector3(Math.cos(T.SUN_ELEVATION), Math.sin(T.SUN_ELEVATION), 0);
  scene.add(new THREE.HemisphereLight(T.HEMI_SKY, T.HEMI_GROUND, T.HEMI_INTENSITY));
  const sun = new THREE.DirectionalLight(T.SUN_COLOR, T.SUN_INTENSITY);
  sun.position.copy(sunDir).multiplyScalar(60); sun.target.position.set(0, 0, 0);
  sun.castShadow = true; sun.shadow.mapSize.set(T.SHADOW_MAP, T.SHADOW_MAP);
  // The shadow camera looks along -sunDir with Z as its horizontal axis: a tight box around the arena and the shops.
  Object.assign(sun.shadow.camera, { left: -27, right: 27, top: 14, bottom: -14.5, near: 30, far: 80 });
  sun.shadow.bias = T.SHADOW_BIAS; sun.shadow.normalBias = T.SHADOW_NORMAL_BIAS;
  scene.add(sun, sun.target);
  for (const s of [1, -1]) { const f = new THREE.DirectionalLight(0xffe6c4, T.STREET_FILL); f.position.set(0, 0.35, s); scene.add(f); }
  for (const s of [1, -1]) {
    const l = new THREE.PointLight(T.LANTERN_COLOR, T.LANTERN_INTENSITY, T.LANTERN_RANGE, 2);
    l.position.set(0, CH - 0.75, s * (ZI0 + 3.42)); scene.add(l);
  }
  scene.fog = new THREE.Fog(T.FOG_COLOR, T.FOG_NEAR, T.FOG_FAR);
  scene.background = new THREE.Color(T.FOG_COLOR);

  // ---------------------------------------------------------------------------------------------- nav
  const nav = buildNav(T, ZI0);

  // ---------------------------------------------------------------------------------------------- ambience
  const ambience = buildAmbience(scene, T, HWD);

  return {
    colliders, spawns, bounds, nav,
    update(dt, time) { ambience.update(dt, time); },
    dims: {
      halfWidth: HWD, endZ: ZEND, houseFrontZ: FZ, interior: { halfWidth: HW, z0: ZI0, z1: ZI1, ceiling: CH }, wall: W,
      door: { halfWidth: DW, height: T.DOOR_H }, window: { x: T.WIN_X, halfWidth: T.WIN_HALF_W, sill: SILL, top: WTOP }, sideWindowZ: T.SIDE_WIN_Z,
      baleTall: T.BALE_TALL, baleLow: T.BALE_LOW,
    },
    sunDir,
  };
}

// ------------------------------------------------------------------------------------------------ ground
// A flat sheet of flat-shaded triangles with slight colour variation, a paler packed street down the middle and low
// dunes far outside the arena. Colour and height are even functions of (x, z) so the half-turn symmetry holds.
function buildGround(T) {
  const CELL = 2, N = 80, HALF = CELL * N / 2;
  const base = new THREE.Color(PAL.ground), street = new THREE.Color(PAL.street), c = new THREE.Color();
  const sym = (x, z) => (hash2(x, z) + hash2(-x, -z)) / 2;
  const height = (x, z) => {
    const r = Math.hypot(x, z), edge = Math.max(Math.abs(x), Math.abs(z));
    if (r < 42 || edge > HALF - 1) return 0;
    return Math.min(1, (r - 42) / 25) * Math.min(1, (HALF - edge) / 12) * 2.6 * sym(Math.round(x), Math.round(z));
  };
  const P = [], C = [];
  const streetW = (x) => { const t = 1 - Math.min(1, Math.max(0, (Math.abs(x) - 5) / 5)); return t * t * (3 - 2 * t) * 0.9; };
  const tri = (ax, az, bx, bz, cx, cz) => {
    const mx = (ax + bx + cx) / 3, mz = (az + bz + cz) / 3, j = 0.94 + sym(Math.round(mx * 3), Math.round(mz * 3)) * 0.12;
    P.push(ax, height(ax, az), az, bx, height(bx, bz), bz, cx, height(cx, cz), cz);
    // the street blend is per vertex (smooth), the grain is per face (flat)
    for (const x of [ax, bx, cx]) { c.copy(base).lerp(street, streetW(x)).multiplyScalar(j); C.push(c.r, c.g, c.b); }
  };
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    const x0 = -HALF + i * CELL, x1 = x0 + CELL, z0 = -HALF + j * CELL, z1 = z0 + CELL;
    tri(x0, z0, x0, z1, x1, z1); tri(x0, z0, x1, z1, x1, z0);
  }
  // a huge skirt out to the fog, just below the sheet
  const R = 500, y = -0.04; c.copy(base);
  for (const [ax, az, bx, bz, cx, cz] of [[-R, -R, -R, R, R, R], [-R, -R, R, R, R, -R]]) { P.push(ax, y, az, bx, y, bz, cx, y, cz); for (let i = 0; i < 3; i++) C.push(c.r, c.g, c.b); }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
  g.computeVertexNormals();          // non-indexed, so these are face normals
  const m = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ vertexColors: true }));
  m.receiveShadow = true; m.name = 'ground';
  return m;
}

// ------------------------------------------------------------------------------------------------ sky
function buildSky(scene, T) {
  const g = new THREE.SphereGeometry(255, 24, 18), pos = g.attributes.position, C = new Float32Array(pos.count * 3);
  const hor = new THREE.Color(T.FOG_COLOR), mid = new THREE.Color(T.SKY_MID), top = new THREE.Color(T.SKY_TOP), c = new THREE.Color();
  const smooth = (t) => { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t); };
  for (let i = 0; i < pos.count; i++) {
    const h = pos.getY(i) / 255;
    c.copy(hor).lerp(mid, smooth((h - 0.02) / 0.16)).lerp(top, smooth((h - 0.1) / 0.6));
    C[i * 3] = c.r; C[i * 3 + 1] = c.g; C[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(C, 3));
  const sky = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false }));
  sky.renderOrder = -10; sky.name = 'sky'; scene.add(sky);
  // the sun: a pale disc with a soft halo
  const dir = new THREE.Vector3(Math.cos(T.SUN_ELEVATION), Math.sin(T.SUN_ELEVATION), 0);
  const basic = (o) => new THREE.MeshBasicMaterial(Object.assign({ fog: false, depthWrite: false }, o));
  const disc = new THREE.Mesh(new THREE.CircleGeometry(9, 28), basic({ color: 0xfff3d6 }));
  const gg = new THREE.CircleGeometry(60, 28), gc = new Float32Array(gg.attributes.position.count * 4);   // glow: opaque-ish centre fading to nothing at the rim
  for (let i = 0; i < gg.attributes.position.count; i++) gc.set([1, 0.86, 0.62, i === 0 ? 0.55 : 0], i * 4);
  gg.setAttribute('color', new THREE.BufferAttribute(gc, 4));
  const glow = new THREE.Mesh(gg, basic({ vertexColors: true, transparent: true }));
  for (const [m, d, o] of [[glow, 249, -9], [disc, 247, -8]]) { m.position.copy(dir).multiplyScalar(d); m.lookAt(0, 0, 0); m.renderOrder = o; scene.add(m); }
}

// ------------------------------------------------------------------------------------------------ nav
// Waypoints for the bot. Listed for the side-0 half; index i + N is the half-turned copy of point i.
function buildNav(T, ZI0) {
  const H = Math.PI / 2;
  const pts = [
    /* 0 */ [0, T.SPAWN_Z, 'spawn', 0],
    /* 1 */ [0, 15.2, 'door_out', 0],
    /* 2 */ [0, ZI0 + 1.15, 'door_in', 0],
    /* 3 */ [-T.WIN_X, ZI0 + 0.8, 'window', 0, 0],
    /* 4 */ [T.WIN_X, ZI0 + 0.8, 'window', 0, 0],
    /* 5 */ [4.3, (T.SIDE_WIN_Z[0] + T.SIDE_WIN_Z[1]) / 2, 'window', 0, -H],
    /* 6 */ [-4.5, ZI0 + 0.55, 'inside', 0],
    /* 7 */ [0, 10.4, 'street', 0],
    /* 8 */ [-6.5, 11, 'street', 0],
    /* 9 */ [6.5, 11, 'street', 0],
    /* 10 */ [-4.6, 9.1, 'cover', 0, 0],          // behind the low bale
    /* 11 */ [3.6, 6.6, 'cover', 0, 0],           // behind the tall stack
    /* 12 */ [0, 6, 'street', 0],
    /* 13 */ [-4.6, 6.3, 'cover', 0, Math.PI],    // far side of the low bale (protects from the +Z end)
    /* 14 */ [3.6, 3.6, 'cover', 0, Math.PI],     // far side of the tall stack
    /* 15 */ [-8.6, 6, 'street', 0],
    /* 16 */ [9.6, 5.6, 'cover', 0, 0],           // behind the wagon
    /* 17 */ [6.0, 4.2, 'street', 0],
    /* 18 */ [8.2, 15, 'street', 0],
    /* 19 */ [7.0, 19.5, 'street', 0],            // side yard, beside the side window
    /* 20 */ [-8.2, 15, 'street', 0],
    /* 21 */ [0, 1.5, 'cover', -1, 0],            // behind the centre wall
    /* 22 */ [-6.6, 1.45, 'cover', -1, 0],        // behind the flank bale on the centre line
    /* 23 */ [6.6, 1.45, 'cover', -1, 0],
    /* 24 */ [-3.7, 0, 'street', -1],             // gaps in the centre line
    /* 25 */ [9.3, 0, 'street', -1],
  ];
  const N = pts.length, m = (i) => i + N;
  const halfLinks = [
    [0, 1], [1, 2], [2, 3], [2, 4], [2, 5], [4, 5], [3, 6], [0, 7], [0, 8], [0, 9], [7, 8], [7, 9], [8, 10], [7, 10], [7, 12],
    [12, 11], [9, 11], [9, 17], [17, 14], [9, 16], [16, 11], [12, 21], [12, 13], [8, 15], [15, 13], [15, 22], [13, 22], [13, 24],
    [12, 24], [12, m(24)], [22, 24], [17, 23], [14, 23], [23, m(24)], [14, m(24)], [23, 25], [25, 17], [9, 18], [18, 19], [1, 18],
    [8, 20], [1, 20], [15, m(25)], [22, m(25)],
  ];
  const points = [];
  for (const turned of [false, true]) for (const [x, z, kind, side, face] of pts) {
    const s = turned ? -1 : 1, p = { pos: new THREE.Vector3(x * s, 0, z * s), kind, side: side < 0 ? -1 : (turned ? 1 - side : side) };
    if (face !== undefined) p.face = turned ? face + Math.PI : face;
    points.push(p);
  }
  const seen = new Set(), links = [];
  const push = (a, b) => { const k = a < b ? a + ':' + b : b + ':' + a; if (a !== b && !seen.has(k)) { seen.add(k); links.push([a, b]); } };
  const turn = (i) => (i < N ? i + N : i - N);
  for (const [a, b] of halfLinks) { push(a, b); push(turn(a), turn(b)); }
  return { points, links };
}

// ------------------------------------------------------------------------------------------------ ambience
// Drifting dust motes and an occasional tumbleweed. Purely visual; nothing here collides.
function buildAmbience(scene, T, HWD) {
  const n = T.DUST_COUNT, BX = 17, BY = 5.5, BZ = 15.5;   // the street only: no motes inside the houses
  const pos = new Float32Array(n * 3), seed = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    pos[i * 3] = (Math.random() * 2 - 1) * BX; pos[i * 3 + 1] = 0.15 + Math.pow(Math.random(), 1.6) * BY; pos[i * 3 + 2] = (Math.random() * 2 - 1) * BZ;
    seed[i] = Math.random() * 6.283;
  }
  const g = new THREE.BufferGeometry();
  const attr = new THREE.BufferAttribute(pos, 3); attr.setUsage(THREE.DynamicDrawUsage);
  g.setAttribute('position', attr);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 3, 0), 40);
  let map = null;
  if (typeof document !== 'undefined') { // soft round sprite, generated
    const cv = document.createElement('canvas'); cv.width = cv.height = 32;
    const ctx = cv.getContext('2d'), gr = ctx.createRadialGradient(16, 16, 0, 16, 16, 16);
    gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.5, 'rgba(255,255,255,0.45)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gr; ctx.fillRect(0, 0, 32, 32);
    map = new THREE.CanvasTexture(cv);
  }
  const dust = new THREE.Points(g, new THREE.PointsMaterial({ color: 0xffe9c4, size: T.DUST_SIZE, map, transparent: true, opacity: T.DUST_OPACITY, depthWrite: false, sizeAttenuation: true }));
  dust.name = 'dust'; dust.renderOrder = 5; scene.add(dust);

  const weed = new THREE.Mesh(new THREE.IcosahedronGeometry(0.42, 1), new THREE.MeshBasicMaterial({ color: 0x7b5a36, wireframe: true }));
  weed.name = 'tumbleweed'; weed.visible = false; scene.add(weed);
  const LANES = [-10, -2, 2, 10];                     // z lanes that are clear of every prop
  let weedWait = 6 + Math.random() * 8, weedX = 0;

  return {
    update(dt, time) {
      const wx = T.DUST_WIND_X * dt, wz = T.DUST_WIND_Z * dt;
      for (let i = 0, j = 0; i < n; i++, j += 3) {
        const s = seed[i];
        pos[j] += wx * (0.6 + 0.4 * Math.sin(s * 3.1)) + Math.sin(time * 0.6 + s) * 0.12 * dt;
        pos[j + 1] += Math.sin(time * 0.8 + s * 2.3) * 0.1 * dt;
        pos[j + 2] += wz + Math.cos(time * 0.5 + s * 1.7) * 0.12 * dt;
        if (pos[j] > BX) pos[j] -= 2 * BX;
        if (pos[j + 2] > BZ) pos[j + 2] -= 2 * BZ;
        if (pos[j + 1] < 0.1) pos[j + 1] = 0.1; else if (pos[j + 1] > BY + 0.3) pos[j + 1] = BY + 0.3;
      }
      attr.needsUpdate = true;

      if (!weed.visible) {
        weedWait -= dt;
        if (weedWait <= 0) { weed.visible = true; weedX = -HWD - 14; weed.position.z = LANES[(Math.random() * LANES.length) | 0]; }
      } else {
        weedX += T.TUMBLEWEED_SPEED * dt;
        const hop = 1.25 * Math.exp(-Math.pow(Math.abs(weedX) - HWD - 0.1, 2) / 1.6);      // clears the fences
        weed.position.x = weedX; weed.position.y = 0.42 + Math.abs(Math.sin(weedX * 1.1)) * 0.28 + hop;
        weed.rotation.z = -weedX / 0.42; weed.rotation.x = weedX * 0.13;
        if (weedX > HWD + 14) { weed.visible = false; weedWait = T.TUMBLEWEED_EVERY[0] + Math.random() * (T.TUMBLEWEED_EVERY[1] - T.TUMBLEWEED_EVERY[0]); }
      }
    },
  };
}
