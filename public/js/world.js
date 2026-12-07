// The map: a dusty western street with a house at each end and hay bales in the middle.
// buildWorld(scene, game) returns:
//   colliders: [{min,max,tag,noBlock?,noRay?}]   see physics.js. tag is one of: ground, wood, hay, stone, metal, bound
//   spawns:    [{pos:Vector3,yaw}, {pos,yaw}]     index = player.side
//   bounds:    {minX,maxX,minZ,maxZ}
//   nav:       {points:[{pos:Vector3,kind,side,face?}], links:[[i,j],...]}   waypoints for the bot
//   update(dt, time)                              ambient animation (dust, tumbleweed, character ground shadows)
// Optional extras (not required by anyone): dims (the numbers the map was built from), sunDir (unit Vector3
// pointing at the sun), gfx (the switches quality.js turns: see the end of buildWorld).
//
// The map is identical under a 180-degree turn about the Y axis (x -> -x, z -> -z). Everything static is
// described ONCE for the half that belongs to side 0 (house at +Z) and then copied through that half turn, so
// symmetry holds by construction. Only the house trim colour differs between the two copies (CFG.TINTS[side]).
//
// How it is drawn (the part that matters for speed):
//  * All static geometry is merged into three meshes (town, ground, backdrop) that share ONE shader. Their
//    lighting is worked out once, when the map is built, and stored per vertex: sky and bounce light, the fill
//    along the street, the lantern inside each house, a darkening towards the ground. Per pixel the shader only
//    adds the sun, multiplied by the shadow map, and fog. The real three.js lights in the scene exist for the
//    characters and bullet marks only.
//  * The world never moves, so the sun's shadow map is normally drawn once and kept (gfx.setShadows). Only the
//    highest quality level redraws it every frame so that the characters cast true shadows; at the other levels
//    each character gets a soft stand-in shadow on the ground, stretched away from the sun and hidden where the
//    ground is already in shade, so it shows in the same places a true shadow would.
//  * Dust motes are moved in the vertex shader (no per-frame upload). The sky is one dome drawn after the
//    opaque world, so it is only shaded where it shows.
//  * Nothing here has a texture. Decoration (grass, telegraph poles, clouds, contact shadows...) has no collider:
//    it is all either flat on the ground, flush with a wall, above head height or outside the fence.
import * as THREE from 'three';
import { CFG } from './config.js';
import { raycast, makeHit } from './physics.js';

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

  // Light. The sun sits over +X, square to the street, so both house fronts get equal light. These colours feed
  // both the real lights (characters) and the lighting stored in the world's vertices, so the two stay matched.
  SUN_ELEVATION: 38 * Math.PI / 180,
  SUN_COLOR: 0xffd49c, SUN_INTENSITY: 2.5,
  HEMI_SKY: 0xe2dcf2, HEMI_GROUND: 0xc79668, HEMI_INTENSITY: 1.5,   // real light, for the characters
  WORLD_SKY: 0xc4d2f4, WORLD_GROUND: 0xd29a66, WORLD_AMBIENT: 1.42,  // stored light: a little bluer, so shade reads cool against the warm sun
  STREET_FILL: 0.75,     // weak shadowless light along +Z and -Z that gives the house fronts some shape
  FILL_COLOR: 0xffe6c4,
  INDOOR_SKY: 0.5,       // how much of the sky and fill light reaches surfaces inside a house
  LANTERN_COLOR: 0xffc27a, LANTERN_INTENSITY: 5, LANTERN_RANGE: 9,   // one per house interior
  LANTERN_BAKE: 1.5,     // the stored lantern light on walls and floor is this many times the real light
  GROUND_AO: 0.26, GROUND_AO_HEIGHT: 0.55,   // walls darken by this much, over this height, where they meet the ground
  CONTACT: 0.34,         // strength of the soft dark edge where props and walls meet the ground (0 = none)
  SHADOW_BIAS: -0.0006, SHADOW_NORMAL_BIAS: 0.035, SHADOW_RADIUS: 1.6,

  // Characters on the ground.
  FOOT_AO: 0.5, FOOT_AO_RADIUS: 0.5,         // small dark patch under each character, at every quality level
  PROXY_RADIUS: 0.36,                        // half width of the stand-in sun shadow
  PROXY_TINT: [0.57, 0.63, 0.78],             // what it multiplies the ground by (matches the shade of the map's own shadows)

  // Atmosphere.
  FOG_COLOR: 0xedcfa2, FOG_NEAR: 36, FOG_FAR: 240,
  SKY_TOP: 0x4f86bd, SKY_MID: 0xa9c4d6, SKY_GLOW: 0xffe2b0,
  CLOUDS: 9,
  DUST_COUNT: 420,       // most motes ever drawn; quality.js draws a share of them
  DUST_SIZE: 0.085, DUST_OPACITY: 0.5, DUST_WIND_X: 0.9, DUST_WIND_Z: 0.3,
  TUMBLEWEED_EVERY: [14, 30],   // seconds between tumbleweeds (min, max)
  TUMBLEWEED_SPEED: 3.6,
};

const PAL = {
  ground: 0xcd9c63, street: 0xdcb37e, groundRed: 0xc98a58, worn: 0xb98e5f,
  wall: 0xd3bd9b, wallDark: 0x8a5d3c, woodDark: 0x6a4630, floor: 0xa87a52, roof: 0x7c5338, cream: 0xe6d3ac,
  hay: 0xdbb24a, twine: 0x9a7630,
  stone: 0x9d8672, metal: 0x4f4944, water: 0x6f97a3, canvas: 0xd8c59c,
  cactus: 0x6e8a52, mesa: 0xb9714b, mesaTop: 0xc98a5c, butte: 0xb06a48,
  facadeA: 0x9c6c49, facadeB: 0xb39368, glassDark: 0x3d3029,
  grass: 0xb59a55, sage: 0x8d9463, pole: 0x5d4433, wire: 0x2e2622, rust: 0x8c4f33, cloud: 0xfff4e2, cloudShade: 0xc9bfd0,
};

// ------------------------------------------------------------------------------------------------ helpers
function mulberry(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const hash2 = (x, z) => { const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453; return s - Math.floor(s); };
const smooth = (t) => { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t); };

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
// `light(P, N, C, o, A, S)` fills the stored light for the vertex at offset o: A = colour x light that is always
// there, S = colour x sunlight (the shader multiplies S by the shadow map).
function assemble(parts, light) {
  let n = 0; for (const part of parts) n += part.soup.p.length;
  const P = new Float32Array(n), N = new Float32Array(n), C = new Float32Array(n), A = new Float32Array(n), S = new Float32Array(n);
  let o = 0;
  for (const { soup, turned, tint } of parts) {
    const s = turned ? -1 : 1, tr = tint ? tint.r : 1, tg = tint ? tint.g : 1, tb = tint ? tint.b : 1;
    for (let i = 0; i < soup.p.length; i += 3, o += 3) {
      P[o] = soup.p[i] * s; P[o + 1] = soup.p[i + 1]; P[o + 2] = soup.p[i + 2] * s;
      N[o] = soup.n[i] * s; N[o + 1] = soup.n[i + 1]; N[o + 2] = soup.n[i + 2] * s;
      C[o] = soup.c[i] * tr; C[o + 1] = soup.c[i + 1] * tg; C[o + 2] = soup.c[i + 2] * tb;
      light(P, N, C, o, A, S);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(N, 3));
  g.setAttribute('aAlb', new THREE.BufferAttribute(C, 3));
  g.setAttribute('aAmb', new THREE.BufferAttribute(A, 3));
  g.setAttribute('aSun', new THREE.BufferAttribute(S, 3));
  g.computeBoundingSphere();
  return g;
}

// ------------------------------------------------------------------------------------------------ shaders
// The sun's shadow, sampled from three's own shadow map for the first shadow-casting directional light.
// uSoft > 0.5: three's five-tap soft filter; otherwise one hardware-filtered tap (the cheap setting).
const SHADOW_VERT_PARS = /* glsl */`
  #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
    varying vec4 vSunCoord;
  #endif`;
const SHADOW_VERT = /* glsl */`
  #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
    vSunCoord = directionalShadowMatrix[ 0 ] * ( wPos + vec4( wNormal * directionalLightShadows[ 0 ].shadowNormalBias, 0.0 ) );
  #endif`;
const SHADOW_FRAG_PARS = /* glsl */`
  uniform float uSoft;
  #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
    varying vec4 vSunCoord;
  #endif
  float sunLit() {
    #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
      DirectionalLightShadow s = directionalLightShadows[ 0 ];
      #if defined( SHADOWMAP_TYPE_PCF )
        if ( uSoft < 0.5 ) {
          vec3 c = vSunCoord.xyz / vSunCoord.w; c.z += s.shadowBias;
          if ( c.x < 0.0 || c.x > 1.0 || c.y < 0.0 || c.y > 1.0 || c.z > 1.0 ) return 1.0;
          return texture( directionalShadowMap[ 0 ], c );
        }
      #endif
      return getShadow( directionalShadowMap[ 0 ], s.shadowMapSize, s.shadowIntensity, s.shadowBias, s.shadowRadius, vSunCoord );
    #else
      return 1.0;
    #endif
  }`;

function worldMaterial(shared) {
  const m = new THREE.ShaderMaterial({
    name: 'world', lights: true, fog: true,
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.lights, THREE.UniformsLib.fog, { uFlashPos: { value: new THREE.Vector3() }, uFlash: { value: new THREE.Vector4(0, 0, 0, 1) } }]),
    vertexShader: /* glsl */`
      #include <common>
      #include <fog_pars_vertex>
      #include <shadowmap_pars_vertex>
      ${SHADOW_VERT_PARS}
      attribute vec3 aAlb; attribute vec3 aAmb; attribute vec3 aSun;
      uniform vec3 uFlashPos; uniform vec4 uFlash;      // muzzle flash: world position | colour x intensity, range
      varying vec3 vAmb; varying vec3 vSun;
      void main() {
        vec4 wPos = modelMatrix * vec4( position, 1.0 );
        vec3 wNormal = normal;                           // the world meshes are never moved or turned
        vec4 mvPosition = viewMatrix * wPos;
        gl_Position = projectionMatrix * mvPosition;
        vAmb = aAmb; vSun = aSun;
        if ( uFlash.x + uFlash.y + uFlash.z > 0.0 ) {    // per vertex is plenty for a 90 ms flash
          vec3 L = uFlashPos - wPos.xyz; float d = length( L );
          float cut = clamp( 1.0 - pow( d / uFlash.w, 4.0 ), 0.0, 1.0 );
          vAmb += aAlb * uFlash.xyz * ( max( dot( wNormal, L / max( d, 1e-4 ) ), 0.0 ) * cut * cut / max( d * d, 0.01 ) * RECIPROCAL_PI );
        }
        ${SHADOW_VERT}
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      #include <common>
      #include <fog_pars_fragment>
      #include <shadowmap_pars_fragment>
      ${SHADOW_FRAG_PARS}
      varying vec3 vAmb; varying vec3 vSun;
      void main() {
        gl_FragColor = vec4( vAmb + vSun * sunLit(), 1.0 );
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`,
  });
  m.uniforms.uSoft = shared.uSoft;
  m.shadowSide = THREE.FrontSide;   // cast from the lit faces: with the default (back faces) thin walls leak light along their base
  return m;
}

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


  // ============================================================================================ decoration
  // Everything from here to the colliders is looks only: no `solid`, nothing that could be taken for cover and
  // nothing that stands in a line of sight inside the fence.
  const deco = new Soup();                                         // decoration that casts no shadow: far away, or too small to matter
  const cone3 = new THREE.ConeGeometry(1, 1, 3, 1, true), cone8 = new THREE.ConeGeometry(1, 1, 8);
  const lerpHex = (a, b, t) => new THREE.Color(a).lerp(new THREE.Color(b), t);

  // ---- contact shadows: soft dark edges on the ground where things stand on it (one flat transparent mesh).
  const DP = [], DA = [], DY = 0.045;                              // just above the floorboards (0.02) and rugs (0.035)
  const dv = (x, z, a, y = DY) => { DP.push(x, y, z); DA.push(a); };
  const dquad = (ax, az, aa, bx, bz, ba, cx, cz, ca, dx, dz, da, y) => { dv(ax, az, aa, y); dv(bx, bz, ba, y); dv(cx, cz, ca, y); dv(ax, az, aa, y); dv(cx, cz, ca, y); dv(dx, dz, da, y); };
  // a strip along the edge a-b that fades over width w towards (nx, nz)
  const strip = (ax, az, bx, bz, nx, nz, w, a, y) => dquad(ax, az, a, bx, bz, a, bx + nx * w, bz + nz * w, 0, ax + nx * w, az + nz * w, 0, y);
  // a ring around the outside of a rectangle, and optionally a filled middle (for things with a gap underneath)
  const ringOut = (x0, z0, x1, z1, w, a, fill = 0, y) => {
    strip(x0, z0, x1, z0, 0, -1, w, a, y); strip(x1, z1, x0, z1, 0, 1, w, a, y); strip(x1, z0, x1, z1, 1, 0, w, a, y); strip(x0, z1, x0, z0, -1, 0, w, a, y);
    for (const [cx, cz, sx, sz] of [[x0, z0, -1, -1], [x1, z0, 1, -1], [x1, z1, 1, 1], [x0, z1, -1, 1]]) dquad(cx, cz, a, cx + sx * w, cz, 0, cx + sx * w, cz + sz * w, 0, cx, cz + sz * w, 0, y);
    if (fill) dquad(x0, z0, fill, x1, z0, fill, x1, z1, fill, x0, z1, fill, y);
  };
  const blob = (x, z, r, a, y) => { for (let i = 0; i < 8; i++) { const a0 = i * Math.PI / 4, a1 = a0 + Math.PI / 4; dv(x, z, a, y); dv(x + Math.cos(a0) * r, z + Math.sin(a0) * r, 0, y); dv(x + Math.cos(a1) * r, z + Math.sin(a1) * r, 0, y); } };
  {
    const K = T.CONTACT;
    for (const [x0, z0, x1, z1] of [[0, -0.5, 2.0, 0.5], [2.8, 4.6, 4.4, 5.6], [-5.4, 7.2, -3.8, 8.2], [-7.0, 7.2, -5.4, 8.2], [-7.4, -0.5, -5.8, 0.5]]) ringOut(x0, z0, x1, z1, 0.3, K * 1.1, 0, 0.012);
    ringOut(8.5, 17.5, 9.9, 18.9, 0.3, K, 0, 0.012);                                   // crates
    ringOut(-10.95, 12.6, -8.95, 13.4, 0.26, K, 0, 0.012);                             // trough
    blob(-6.29, 16.72, 0.62, K * 1.2, 0.012); blob(-5.61, 16.72, 0.62, K * 1.2, 0.012); // barrels
    ringOut(8.4, 3.2, 10.8, 4.4, 0.5, K * 0.6, K * 0.6, 0.012);                        // under the wagon
    for (const wx of [8.8, 10.4]) for (const wz of [3.05, 4.55]) blob(wx, wz, 0.42, K * 1.2, 0.014);
    // the house: outside along the side and back walls, on the porch along the front, and inside along every wall
    strip(XO, FZ, XO, ZB, 1, 0, 0.45, K, 0.012); strip(-XO, ZB, -XO, FZ, -1, 0, 0.45, K, 0.012); strip(XO, ZB, -XO, ZB, 0, 1, 0.45, K, 0.012);
    for (const [a, b] of [[-XO, -DW], [DW, XO]]) strip(a, FZ, b, FZ, 0, -1, 0.4, K);
    strip(-XO, FZ - 1.3, XO, FZ - 1.3, 0, -1, 0.3, K * 0.8, 0.012);                    // porch edge
    for (const [a, b] of [[-HW, -DW], [DW, HW]]) strip(a, ZI0, b, ZI0, 0, 1, 0.45, K);
    strip(HW, ZI1, -HW, ZI1, 0, -1, 0.45, K); strip(-HW, ZI0, -HW, ZI1, 1, 0, 0.45, K); strip(HW, ZI1, HW, ZI0, -1, 0, 0.45, K);
    ringOut(-3.7, ZI1 - 0.95, -1.8, ZI1 - 0.03, 0.25, K * 0.8, K * 0.5); ringOut(2.5, ZI1 - 1.05, 4.98, ZI1 - 0.03, 0.25, K * 0.9);   // table, bed
    // shop fronts
    strip(14.5, 2.6, 14.5, 11.4, -1, 0, 0.5, K, 0.075); strip(14.5, -11.4, 14.5, -2.6, -1, 0, 0.5, K, 0.012);
  }

  // ---- the houses: sign, chimney, rug and a few things on the walls (all flush or out of the way)
  {
    const star = new THREE.CircleGeometry(1, 10), sp = star.attributes.position;
    for (let i = 1; i <= 11; i++) if (i % 2 === 0) sp.setXYZ(i, sp.getX(i) * 0.42, sp.getY(i) * 0.42, 0);
    place(trim, star, grey(0.95), 0, 3.875, FZ - 0.09, 0.2, 0.2, 1, Math.PI, 0, Math.PI / 10);
    for (const s of [-1, 1]) { box(trim, s * 0.5, 3.83, FZ - 0.09, s * 1.75, 3.92, FZ - 0.08, grey(0.9)); box(trim, s * 0.5, 3.7, FZ - 0.09, s * 1.3, 3.74, FZ - 0.08, grey(0.75)); box(trim, s * 0.5, 4.01, FZ - 0.09, s * 1.3, 4.05, FZ - 0.08, grey(0.75)); }
    // chimney at the back of the roof
    box(main, -4.1, CH + 0.25, ZI1 - 1.1, -3.3, CH + 1.45, ZI1 - 0.3, col(PAL.stone, 0.05)); box(main, -4.18, CH + 1.45, ZI1 - 1.18, -3.22, CH + 1.6, ZI1 - 0.22, col(PAL.stone, 0.05).multiplyScalar(0.8));
    // roof battens
    for (let i = 0; i < 4; i++) box(main, -XO + 0.4 + i * 3.2, CH + 0.25, ZI0 + 0.1, -XO + 0.52 + i * 3.2, CH + 0.3, ZB + 0.1, col(PAL.woodDark, 0.05));
    // rug: striped, 1.5 cm thick, in the house colour
    box(trim, -1.5, 0.02, ZI0 + 2.2, 1.5, 0.035, ZI0 + 4.6, grey(0.7));
    for (const z of [ZI0 + 2.45, ZI0 + 4.25]) box(main, -1.5, 0.02, z, 1.5, 0.037, z + 0.1, col(PAL.cream));
    box(main, -1.2, 0.02, ZI0 + 3.3, 1.2, 0.037, ZI0 + 3.5, col(PAL.cream));
    // on the back wall: a framed map and a row of pegs with a coat (2 to 4 cm proud)
    box(main, 1.3, 1.25, ZI1 - 0.03, 2.2, 1.95, ZI1, col(PAL.woodDark)); box(main, 1.36, 1.31, ZI1 - 0.04, 2.14, 1.89, ZI1 - 0.03, col(PAL.cream, 0.04));
    box(main, 1.5, 1.5, ZI1 - 0.045, 1.9, 1.52, ZI1 - 0.04, col(PAL.rust)); box(main, 1.62, 1.6, ZI1 - 0.045, 2.0, 1.62, ZI1 - 0.04, col(PAL.wallDark));
    box(main, -4.7, 1.72, ZI1 - 0.035, -4.0, 1.78, ZI1, col(PAL.woodDark)); box(trim, -4.55, 1.05, ZI1 - 0.045, -4.2, 1.72, ZI1 - 0.005, grey(0.6));
    // boot scraper mat on the porch, and weathered ends on the porch boards
    box(main, -0.55, 0.02, FZ - 0.75, 0.55, 0.032, FZ - 0.15, col(PAL.wallDark, 0.05));
  }

  // ---- the shops across the fence (out of reach): cornices, sign lettering as plain bars, goods on the walk
  for (const [z0, z1, h, awn] of [[2.6, 11.4, 4.7, true], [-11.4, -2.6, 4.1, false]]) {
    const x0 = 14.5, zm = (z0 + z1) / 2;
    box(main, x0 - 0.12, h - 0.34, z0 - 0.04, x0, h - 0.24, z1 + 0.04, col(PAL.woodDark, 0.05));
    for (let i = 0; i < 6; i++) { const w = 0.28 + rng() * 0.34, z = zm - 1.6 + i * 0.55; box(main, x0 - 0.062, h - 1.0, z, x0 - 0.05, h - 0.75, z + Math.min(w, 0.45), col(awn ? PAL.rust : PAL.woodDark, 0.08)); }
    box(main, x0 - 0.045, 0.1, zm - 0.5, x0 - 0.03, 2.1, zm - 0.04, col(PAL.wallDark, 0.05)); box(main, x0 - 0.045, 0.1, zm + 0.04, x0 - 0.03, 2.1, zm + 0.5, col(PAL.wallDark, 0.05));  // door leaves
    const by = awn ? 0.06 : 0;
    // bench
    box(main, x0 - 0.55, by + 0.4, z0 + 0.8, x0 - 0.12, by + 0.46, z0 + 2.3, col(PAL.wallDark, 0.06)); box(main, x0 - 0.16, by + 0.46, z0 + 0.8, x0 - 0.1, by + 0.9, z0 + 2.3, col(PAL.wallDark, 0.06));
    for (const z of [z0 + 0.9, z0 + 2.2]) box(main, x0 - 0.5, by, z - 0.04, x0 - 0.16, by + 0.4, z + 0.04, col(PAL.woodDark));
    // barrel and crates
    place(main, cyl8, col(PAL.wallDark, 0.08), x0 - 0.5, by + 0.45, z1 - 0.9, 0.3, 0.9, 0.3, 0.3);
    for (const y of [0.2, 0.7]) place(main, cyl8, col(PAL.metal), x0 - 0.5, by + y, z1 - 0.9, 0.325, 0.05, 0.325, 0.3);
    box(main, x0 - 0.75, by, z1 - 2.3, x0 - 0.15, by + 0.6, z1 - 1.7, col(PAL.wall, 0.1)); box(main, x0 - 0.65, by + 0.6, z1 - 2.2, x0 - 0.2, by + 1.0, z1 - 1.75, col(PAL.wall, 0.12));
    blob(x0 - 0.5, z1 - 0.9, 0.55, T.CONTACT, by + 0.014); ringOut(x0 - 0.75, z1 - 2.3, x0 - 0.15, z1 - 1.7, 0.2, T.CONTACT, 0, by + 0.014);
  }

  // ---- telegraph line outside the fence, running out of town along the street
  {
    const px = 12.75, zs = []; for (let z = -77; z <= 77; z += 14) zs.push(z);
    const pc = col(PAL.pole), wc = col(PAL.wire);
    for (const z of zs) {
      const soup = Math.abs(z) < 30 ? main : deco;
      box(soup, px - 0.09, 0, z - 0.09, px + 0.09, 6.3, z + 0.09, col(PAL.pole, 0.08));
      box(soup, px - 0.75, 5.5, z - 0.05, px + 0.75, 5.62, z + 0.05, pc);
      for (const s of [-0.6, 0.6]) box(soup, px + s - 0.04, 5.62, z - 0.04, px + s + 0.04, 5.76, z + 0.04, col(PAL.cream));
      if (soup === main) blob(px, z, 0.4, T.CONTACT, 0.012);
    }
    for (let i = 0; i + 1 < zs.length; i++) for (const s of [-0.6, 0.6]) for (let k = 0; k < 4; k++) {   // sagging wire in four straight pieces
      const sag = (t) => 5.74 - 0.55 * 4 * t * (1 - t), t0 = k / 4, t1 = (k + 1) / 4, za = zs[i] + 14 * t0, zb = zs[i] + 14 * t1, ya = sag(t0), yb = sag(t1);
      place(deco, unitBox, wc, px + s, (ya + yb) / 2, (za + zb) / 2, 0.045, 0.045, Math.hypot(zb - za, yb - ya), 0, -Math.atan2(yb - ya, zb - za));
    }
  }

  // ---- water tower behind the house, dead trees, buttes between the town and the mesas
  {
    const tx = -16.5, tz = 31.5, legH = 5.2;
    for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) box(deco, tx + sx * 1.5 - 0.11, 0, tz + sz * 1.5 - 0.11, tx + sx * 1.5 + 0.11, legH, tz + sz * 1.5 + 0.11, col(PAL.pole, 0.08));
    for (const y of [1.7, 3.6]) { box(deco, tx - 1.6, y, tz - 1.56, tx + 1.6, y + 0.1, tz - 1.44, col(PAL.pole)); box(deco, tx - 1.6, y, tz + 1.44, tx + 1.6, y + 0.1, tz + 1.56, col(PAL.pole)); box(deco, tx - 1.56, y, tz - 1.6, tx - 1.44, y + 0.1, tz + 1.6, col(PAL.pole)); box(deco, tx + 1.44, y, tz - 1.6, tx + 1.56, y + 0.1, tz + 1.6, col(PAL.pole)); }
    box(deco, tx - 2.1, legH, tz - 2.1, tx + 2.1, legH + 0.14, tz + 2.1, col(PAL.woodDark));
    place(deco, cyl10, col(PAL.wallDark, 0.04), tx, legH + 1.55, tz, 1.95, 2.8, 1.95);
    for (const y of [0.6, 1.5, 2.4]) place(deco, cyl10, col(PAL.metal), tx, legH + 0.14 + y, tz, 2.0, 0.1, 2.0);
    place(deco, cone8, col(PAL.roof, 0.05), tx, legH + 3.5, tz, 2.35, 1.2, 2.35);

    const tree = (x, z, h) => {
      const c = col(PAL.pole, 0.1).multiplyScalar(0.9);
      place(deco, cyl6, c, x, h / 2, z, 0.16, h, 0.16, rng() * 6, 0.06);
      for (let i = 0; i < 4; i++) {
        const a = i * 1.7 + rng(), tilt = 0.7 + rng() * 0.5, len = h * (0.35 + rng() * 0.25), y = h * (0.55 + i * 0.12);
        place(deco, cyl6, c, x + Math.sin(a) * Math.sin(tilt) * len / 2, y + Math.cos(tilt) * len / 2, z + Math.cos(a) * Math.sin(tilt) * len / 2, 0.06, len, 0.06, a, tilt);
      }
    };
    tree(18.5, 21, 3.6); tree(-15.5, 34.5, 4.2); tree(27, 6, 3.2);
    const butteGeo = new THREE.CylinderGeometry(0.7, 1, 1, 6);
    for (const [x, z, w, h] of [[46, 58, 9, 11], [-52, 44, 12, 8], [70, 22, 8, 14], [-34, 78, 14, 9], [14, 92, 10, 12]]) {
      place(far, butteGeo, col(PAL.butte, 0.06), x, h * 0.3, z, w, h * 0.6, w * 0.8, rng() * 6);
      place(far, butteGeo, col(PAL.mesaTop, 0.06), x, h * 0.78, z, w * 0.62, h * 0.45, w * 0.5, rng() * 6);
    }
  }

  // ---- ground cover: dry grass along the fences and walls and out in the desert, pebbles on the street.
  // Nothing is taller than a boot top inside the fence.
  {
    const tuft = (x, z, s, soup = deco) => {   // too small to be worth a place in the shadow map
      const c = lerpHex(PAL.grass, PAL.sage, rng()).multiplyScalar(0.9 + rng() * 0.2);
      for (let i = 0, n = 3 + (rng() * 3 | 0); i < n; i++) {
        const a = rng() * 6.28, tilt = 0.15 + rng() * 0.45, h = s * (0.6 + rng() * 0.6), r = 0.025 + s * 0.05;
        place(soup, cone3, c, x + Math.sin(a) * (0.03 + Math.sin(tilt) * h / 2), Math.cos(tilt) * h / 2, z + Math.cos(a) * (0.03 + Math.sin(tilt) * h / 2), r, h, r, a, tilt);
      }
    };
    for (let i = 0; i < 46; i++) tuft(HWD - 0.05 - rng() * 0.5, -ZEND + rng() * 2 * ZEND, 0.14 + rng() * 0.14);          // inside the +X fence
    for (let i = 0; i < 16; i++) { const x = (rng() < 0.5 ? -1 : 1) * (XO + 0.25 + rng() * (HWD - XO - 0.5)); tuft(x, ZEND - 0.1 - rng() * 0.4, 0.14 + rng() * 0.14); }   // back fence
    for (let i = 0; i < 14; i++) { const s = rng() < 0.5 ? -1 : 1; tuft(s * (XO + 0.12 + rng() * 0.25), FZ + 0.3 + rng() * (ZB - FZ - 0.4), 0.12 + rng() * 0.12); }       // along the house sides
    for (let i = 0; i < 70; i++) { const x = HWD + 0.5 + rng() * 3, z = -ZEND + rng() * 2 * ZEND; if (x > 14.2 && Math.abs(Math.abs(z) - 7) < 4.6) continue; tuft(x, z, 0.2 + rng() * 0.3); }   // beyond the fence
    for (let i = 0; i < 90; i++) { const a = rng() * Math.PI, d = 26 + rng() * 34, x = Math.cos(a) * d, z = Math.sin(a) * d * 0.9 + 6; if (Math.abs(x) < 22 && z < ZEND + 1) continue; tuft(x, z, 0.3 + rng() * 0.45); }
    for (let i = 0; i < 44; i++) {                                                                                        // pebbles
      const x = -HWD + 0.4 + rng() * (2 * HWD - 0.8), z = rng() * (FZ - 1.6), r = 0.035 + rng() * 0.05;
      place(deco, rockGeo, col(PAL.stone, 0.15), x, r * 0.25, z, r * (1 + rng()), r * 0.7, r * (1 + rng()), rng() * 6);
    }
  }

  // ---- clouds: a few chunky low shapes above the horizon (own mesh, drawn with the sky)
  const cloud = new Soup();
  {
    const top = new THREE.Color(PAL.cloud), geo = new THREE.IcosahedronGeometry(1, 0), crng = mulberry(771);
    for (let i = 0; i < T.CLOUDS; i++) {
      const a = (i + crng() * 0.7) / T.CLOUDS * Math.PI * 2, d = 205 + crng() * 25, y = 38 + crng() * 50, w = 22 + crng() * 26;
      for (let k = 0, n = 3 + (crng() * 3 | 0); k < n; k++) {
        const off = (k - (n - 1) / 2) * w * 0.42, s = w * (0.32 + crng() * 0.22) * (1 - Math.abs(k - (n - 1) / 2) / n * 0.7);
        place(cloud, geo, top, Math.cos(a) * d - Math.sin(a) * off, y + crng() * 3, Math.sin(a) * d + Math.cos(a) * off, s, s * 0.42, s * 0.8, -a + crng(), crng() * 0.3);
      }
    }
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

  // ---------------------------------------------------------------------------------------------- stored light
  // What reaches a vertex from everything except the sun's shadow: see the header. Indoors the sky is mostly
  // hidden and the lantern takes over; near the ground walls darken a little so they sit on it.
  const sunDir = new THREE.Vector3(Math.cos(T.SUN_ELEVATION), Math.sin(T.SUN_ELEVATION), 0);
  const lin = (hex, k) => new THREE.Color(hex).multiplyScalar(k / Math.PI);
  const LS = lin(T.SUN_COLOR, T.SUN_INTENSITY), LK = lin(T.WORLD_SKY, T.WORLD_AMBIENT), LG = lin(T.WORLD_GROUND, T.WORLD_AMBIENT);
  const LF = lin(T.FILL_COLOR, T.STREET_FILL), LL = lin(T.LANTERN_COLOR, T.LANTERN_INTENSITY * T.LANTERN_BAKE);
  const LAMP_Y = CH - 0.75, LAMP_Z = ZI0 + 3.42, FILL_N = Math.hypot(0.35, 1);
  const light = (P, N, C, o, A, S) => {
    const px = P[o], py = P[o + 1], pz = P[o + 2], nx = N[o], ny = N[o + 1], nz = N[o + 2], cr = C[o], cg = C[o + 1], cb = C[o + 2];
    if (cr > 1.5) { A[o] = cr * 0.5; A[o + 1] = cg * 0.5; A[o + 2] = cb * 0.5; S[o] = S[o + 1] = S[o + 2] = 0; return; }   // things that glow
    const qx = px + nx * 0.06, qy = py + ny * 0.06, qz = Math.abs(pz + nz * 0.06);
    const indoor = Math.abs(qx) < HW && qz > ZI0 && qz < ZI1 && qy < CH && qy > -0.2;
    const w = 0.5 + 0.5 * ny, vis = indoor ? T.INDOOR_SKY : 1;
    const f = (Math.max(0, ny * 0.35 + nz) + Math.max(0, ny * 0.35 - nz)) / FILL_N;
    let r = (LG.r * (1 - w) + LK.r * w + LF.r * f) * vis, g = (LG.g * (1 - w) + LK.g * w + LF.g * f) * vis, b = (LG.b * (1 - w) + LK.b * w + LF.b * f) * vis;
    if (indoor) {
      const dx = -px, dy = LAMP_Y - py, dz = (pz > 0 ? LAMP_Z : -LAMP_Z) - pz, d = Math.hypot(dx, dy, dz) || 1e-3;
      const cut = Math.max(0, 1 - Math.pow(d / T.LANTERN_RANGE, 4)), k = (Math.max(0, (nx * dx + ny * dy + nz * dz) / d) / Math.max(d * d, 0.6) + 0.012) * cut * cut;
      r += LL.r * k; g += LL.g * k; b += LL.b * k;
    }
    let ao = 1;
    if (Math.abs(ny) < 0.5 && py < T.GROUND_AO_HEIGHT) ao = 1 - T.GROUND_AO * (1 - smooth(Math.max(0, py) / T.GROUND_AO_HEIGHT));
    A[o] = cr * r * ao; A[o + 1] = cg * g * ao; A[o + 2] = cb * b * ao;
    const s = Math.max(0, nx * sunDir.x + ny * sunDir.y);
    S[o] = cr * LS.r * s; S[o + 1] = cg * LS.g * s; S[o + 2] = cb * LS.b * s;
  };

  // ---------------------------------------------------------------------------------------------- meshes
  const tint = (i) => new THREE.Color(CFG.TINTS[i]).lerp(new THREE.Color(0xffffff), 0.06);
  const shared = { uSoft: { value: 1 } };
  const wmat = worldMaterial(shared);
  const town = new THREE.Mesh(assemble([
    { soup: main }, { soup: main, turned: true },
    { soup: trim, tint: tint(0) }, { soup: trim, turned: true, tint: tint(1) },
  ], light), wmat);
  town.castShadow = town.receiveShadow = true; town.name = 'town'; scene.add(town);
  const backdrop = new THREE.Mesh(assemble([{ soup: far }, { soup: far, turned: true }, { soup: deco }, { soup: deco, turned: true }], light), wmat);
  backdrop.receiveShadow = true; backdrop.name = 'backdrop'; scene.add(backdrop);   // receives only so that it shares the town's shader program
  scene.add(buildGround(T, light, wmat, { doorZ: FZ - 1.3 }));
  buildSky(scene, T, sunDir, cloud);
  { // contact shadows
    const n = DA.length, P = new Float32Array(n * 6), C = new Float32Array(n * 8);
    for (let i = 0; i < n; i++) for (const s of [1, -1]) {
      const o = (s === 1 ? i : n + i);
      P[o * 3] = DP[i * 3] * s; P[o * 3 + 1] = DP[i * 3 + 1]; P[o * 3 + 2] = DP[i * 3 + 2] * s;
      C[o * 4] = 0.16; C[o * 4 + 1] = 0.09; C[o * 4 + 2] = 0.06; C[o * 4 + 3] = DA[i];
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(P, 3)); g.setAttribute('color', new THREE.BufferAttribute(C, 4));
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));   // single pass: three otherwise draws a two-sided transparent mesh twice and rebuilds its program key each time
    m.name = 'contact'; m.renderOrder = 1; m.visible = T.CONTACT > 0; scene.add(m);
  }

  // ---------------------------------------------------------------------------------------------- light
  // Real lights: these light the characters and bullet marks. The world's own light is stored in its vertices
  // (above); from these it only takes the sun's shadow map.
  scene.add(new THREE.HemisphereLight(T.HEMI_SKY, T.HEMI_GROUND, T.HEMI_INTENSITY));
  const sun = new THREE.DirectionalLight(T.SUN_COLOR, T.SUN_INTENSITY);
  sun.position.copy(sunDir).multiplyScalar(60); sun.target.position.set(0, 0, 0);
  sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048);
  // The shadow camera looks along -sunDir with Z as its horizontal axis: a tight box around the arena and the shops.
  Object.assign(sun.shadow.camera, { left: -27, right: 27, top: 14, bottom: -14.5, near: 30, far: 80 });
  sun.shadow.bias = T.SHADOW_BIAS; sun.shadow.normalBias = T.SHADOW_NORMAL_BIAS; sun.shadow.radius = T.SHADOW_RADIUS;
  scene.add(sun, sun.target);
  for (const s of [1, -1]) { const f = new THREE.DirectionalLight(T.FILL_COLOR, T.STREET_FILL); f.position.set(0, 0.35, s); scene.add(f); }
  const worldLights = new Set();
  for (const s of [1, -1]) {
    const l = new THREE.PointLight(T.LANTERN_COLOR, T.LANTERN_INTENSITY, T.LANTERN_RANGE, 2);
    l.position.set(0, LAMP_Y, s * LAMP_Z); scene.add(l); worldLights.add(l);
  }
  scene.fog = new THREE.Fog(T.FOG_COLOR, T.FOG_NEAR, T.FOG_FAR);
  scene.background = null;          // the sky dome covers every pixel the world does not

  // ---------------------------------------------------------------------------------------------- nav
  const nav = buildNav(T, ZI0);

  // ---------------------------------------------------------------------------------------------- ambience
  const ambience = buildAmbience(scene, T, HWD);
  const grounding = buildGrounding(scene, game, T, colliders, sunDir, shared);

  // The muzzle flash is a point light owned by pistol.js. The world shader takes it as a uniform (found once).
  let flash = null, flashSought = false;
  const findFlash = () => { flashSought = true; scene.traverse((o) => { if (o.isPointLight && !worldLights.has(o)) flash = o; }); };

  let castWanted = true, castNow = null;
  return {
    colliders, spawns, bounds, nav,
    update(dt, time) {
      ambience.update(dt, time);
      if (!flashSought && game.pistol) findFlash();
      const u = wmat.uniforms.uFlash.value;
      if (flash && flash.intensity > 0) { wmat.uniforms.uFlashPos.value.copy(flash.position); u.set(flash.color.r * flash.intensity, flash.color.g * flash.intensity, flash.color.b * flash.intensity, flash.distance || 10); }
      else if (u.x + u.y + u.z > 0) u.set(0, 0, 0, 1);
      if (castNow !== castWanted && game.chars) {   // characters cast into the shadow map only when it is redrawn every frame
        castNow = castWanted;
        for (const id in game.chars) game.chars[id].group.traverse((o) => { if (o.isMesh) o.castShadow = castNow; });
        if (game.renderer) game.renderer.shadowMap.needsUpdate = true;
      }
      grounding.update(dt, castNow === false);
    },
    dims: {
      halfWidth: HWD, endZ: ZEND, houseFrontZ: FZ, interior: { halfWidth: HW, z0: ZI0, z1: ZI1, ceiling: CH }, wall: W,
      door: { halfWidth: DW, height: T.DOOR_H }, window: { x: T.WIN_X, halfWidth: T.WIN_HALF_W, sill: SILL, top: WTOP }, sideWindowZ: T.SIDE_WIN_Z,
      baleTall: T.BALE_TALL, baleLow: T.BALE_LOW,
    },
    sunDir,
    // Switches for quality.js. None of them moves anything or changes what can be seen of the opponent.
    gfx: {
      sun, maxDust: T.DUST_COUNT,
      // dynamic: redraw the shadow map every frame with the characters in it; otherwise draw it once, world only,
      // and give the characters stand-in shadows. size: shadow map side in pixels. soft: five-tap filter.
      setShadows(dynamic, size, soft) {
        castWanted = !!dynamic; shared.uSoft.value = soft ? 1 : 0;
        if (sun.shadow.mapSize.x !== size) { sun.shadow.mapSize.set(size, size); if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; } }
        if (game.renderer) { game.renderer.shadowMap.autoUpdate = castWanted; game.renderer.shadowMap.needsUpdate = true; }
      },
      setDust(count) { ambience.setCount(count); },
      setViewHeight(px) { ambience.setViewHeight(px); },   // drawing buffer height, for the size of the motes
    },
  };
}

// ------------------------------------------------------------------------------------------------ ground
// A flat sheet of flat-shaded triangles: one-metre cells in and around the town, four-metre cells out to low dunes
// far outside the arena. A paler packed street runs down the middle, with worn patches in front of the doors and
// slow drifts of redder earth. Colour and height are even functions of (x, z) so the half-turn symmetry holds.
function buildGround(T, light, material, o) {
  const FINE_X = 24, FINE_Z = 32, COARSE = 4, HALF = 80;
  const base = new THREE.Color(PAL.ground), street = new THREE.Color(PAL.street), red = new THREE.Color(PAL.groundRed), worn = new THREE.Color(PAL.worn), c = new THREE.Color();
  const sym = (x, z) => (hash2(x, z) + hash2(-x, -z)) / 2;
  const vnoise = (x, z) => {   // smooth value noise, even in (x, z)
    const ix = Math.floor(x), iz = Math.floor(z), fx = smooth(x - ix), fz = smooth(z - iz);
    const e = (i, j) => (hash2(i * 1.37 + 5.1, j * 1.91 - 2.3) + hash2(-i * 1.37 + 5.1, -j * 1.91 - 2.3)) / 2;
    return (e(ix, iz) * (1 - fx) + e(ix + 1, iz) * fx) * (1 - fz) + (e(ix, iz + 1) * (1 - fx) + e(ix + 1, iz + 1) * fx) * fz;
  };
  const even = (f) => (x, z) => (f(x, z) + f(-x, -z)) / 2;
  const drift = even((x, z) => vnoise(x / 9, z / 9)), mottle = even((x, z) => vnoise(x / 2.7 + 40, z / 2.7));
  const height = (x, z) => {
    const r = Math.hypot(x, z), edge = Math.max(Math.abs(x), Math.abs(z));
    if (r < 42 || edge > HALF - 1) return 0;
    return Math.min(1, (r - 42) / 25) * Math.min(1, (HALF - edge) / 12) * 2.6 * sym(Math.round(x), Math.round(z));
  };
  const streetW = (x) => { const t = 1 - Math.min(1, Math.max(0, (Math.abs(x) - 5) / 5)); return t * t * (3 - 2 * t) * 0.9; };
  const colorAt = (x, z) => {
    c.copy(base).lerp(street, streetW(x));
    c.lerp(red, Math.max(0, drift(x, z) - 0.45) * 1.3);
    const d = Math.hypot(x / 2.4, (Math.abs(z) - (o.doorZ - 0.9)) / 1.9);
    c.lerp(worn, 0.55 * smooth(1.15 - d));
    return c.multiplyScalar(0.93 + mottle(x, z) * 0.14);
  };
  const P = [], N = [], C = [], e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
  const tri = (ax, az, bx, bz, cx, cz) => {
    const mx = (ax + bx + cx) / 3, mz = (az + bz + cz) / 3, j = 0.955 + sym(Math.round(mx * 3), Math.round(mz * 3)) * 0.09;
    const ay = height(ax, az), by = height(bx, bz), cy = height(cx, cz);
    e1.set(bx - ax, by - ay, bz - az); e2.set(cx - ax, cy - ay, cz - az); e1.cross(e2).normalize();
    P.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    // the colour blends are per vertex (smooth), the grain is per face (flat)
    for (const [x, z] of [[ax, az], [bx, bz], [cx, cz]]) { colorAt(x, z).multiplyScalar(j); C.push(c.r, c.g, c.b); N.push(e1.x, e1.y, e1.z); }
  };
  const cell = (x0, z0, s) => { const x1 = x0 + s, z1 = z0 + s; tri(x0, z0, x0, z1, x1, z1); tri(x0, z0, x1, z1, x1, z0); };
  for (let x = -FINE_X; x < FINE_X; x++) for (let z = -FINE_Z; z < FINE_Z; z++) cell(x, z, 1);
  for (let x = -HALF; x < HALF; x += COARSE) for (let z = -HALF; z < HALF; z += COARSE) {
    if (x >= -FINE_X && x + COARSE <= FINE_X && z >= -FINE_Z && z + COARSE <= FINE_Z) continue;
    cell(x, z, COARSE);
  }
  // a huge skirt out to the fog, just below the sheet
  const R = 500, y = -0.04; c.copy(base);
  for (const [ax, az, bx, bz, cx, cz] of [[-R, -R, -R, R, R, R], [-R, -R, R, R, R, -R]]) { P.push(ax, y, az, bx, y, bz, cx, y, cz); for (let i = 0; i < 3; i++) { C.push(c.r, c.g, c.b); N.push(0, 1, 0); } }
  const n = P.length, PA = new Float32Array(P), NA = new Float32Array(N), CA = new Float32Array(C), A = new Float32Array(n), S = new Float32Array(n);
  for (let i = 0; i < n; i += 3) light(PA, NA, CA, i, A, S);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(PA, 3)); g.setAttribute('normal', new THREE.BufferAttribute(NA, 3));
  g.setAttribute('aAlb', new THREE.BufferAttribute(CA, 3)); g.setAttribute('aAmb', new THREE.BufferAttribute(A, 3)); g.setAttribute('aSun', new THREE.BufferAttribute(S, 3));
  g.computeBoundingSphere();
  const m = new THREE.Mesh(g, material);
  m.receiveShadow = true; m.name = 'ground';
  return m;
}

// ------------------------------------------------------------------------------------------------ sky
// One dome with the gradient, the haze at the horizon (exactly the fog colour, so distant things melt into it), the
// sun and its glow all in the shader; and the clouds as one unlit mesh. Both are drawn after the opaque world.
function buildSky(scene, T, sunDir, cloudSoup) {
  const mat = new THREE.ShaderMaterial({
    name: 'sky', side: THREE.BackSide, depthWrite: false, fog: true,
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {
      uTop: { value: new THREE.Color(T.SKY_TOP) }, uMid: { value: new THREE.Color(T.SKY_MID) }, uGlow: { value: new THREE.Color(T.SKY_GLOW) }, uSun: { value: sunDir.clone() },
    }]),
    vertexShader: /* glsl */`
      varying vec3 vDir;
      void main() { vDir = position; gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4( position, 1.0 ); }`,
    fragmentShader: /* glsl */`
      #include <common>
      #include <fog_pars_fragment>
      uniform vec3 uTop; uniform vec3 uMid; uniform vec3 uGlow; uniform vec3 uSun;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize( vDir );
        float h = d.y, s = max( dot( d, uSun ), 0.0 );
        vec3 c = mix( uMid, uTop, smoothstep( 0.02, 0.62, h ) );
        float s8 = s * s; s8 *= s8; s8 *= s8;                         // s^8
        c += uGlow * ( 0.2 * s8 + 0.55 * pow( s8, 9.0 ) );
        c = mix( c, vec3( 2.2, 1.9, 1.35 ), smoothstep( 0.99925, 0.99965, s ) );
        gl_FragColor = vec4( c, 1.0 );
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #ifdef USE_FOG
          gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, 1.0 - smoothstep( -0.01, 0.13, h ) );
        #endif
      }`,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(255, 20, 12), mat);
  sky.renderOrder = 50; sky.name = 'sky'; sky.frustumCulled = false; scene.add(sky);

  // clouds: lit from above by hand (warm top, cool underside), then a little haze by height
  const n = cloudSoup.p.length, P = new Float32Array(cloudSoup.p), C = new Float32Array(n);
  const top = new THREE.Color(PAL.cloud), under = new THREE.Color(PAL.cloudShade), haze = new THREE.Color(T.FOG_COLOR), c = new THREE.Color();
  for (let i = 0; i < n; i += 3) {
    const nx = cloudSoup.n[i], ny = cloudSoup.n[i + 1], k = smooth(0.5 + 0.5 * ny + 0.25 * nx);
    c.copy(under).lerp(top, k).lerp(haze, 0.45 * (1 - smooth((P[i + 1] - 25) / 60)));
    C[i] = c.r; C[i + 1] = c.g; C[i + 2] = c.b;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(P, 3)); g.setAttribute('color', new THREE.BufferAttribute(C, 3));
  const clouds = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, fog: false, depthWrite: false }));
  clouds.renderOrder = 51; clouds.name = 'clouds'; clouds.frustumCulled = false; scene.add(clouds);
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
// Drifting dust motes and an occasional tumbleweed. Purely visual; nothing here collides. The motes are moved in
// the vertex shader from a start position, a seed and the clock, so nothing is uploaded per frame.
function buildAmbience(scene, T, HWD) {
  const n = T.DUST_COUNT, BX = 17, BY = 5.5, BZ = 15.5;   // the street only: no motes inside the houses
  const pos = new Float32Array(n * 3), seed = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    pos[i * 3] = (Math.random() * 2 - 1) * BX; pos[i * 3 + 1] = 0.25 + Math.pow(Math.random(), 1.6) * BY; pos[i * 3 + 2] = (Math.random() * 2 - 1) * BZ;
    seed[i] = Math.random() * 6.283;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 3, 0), 40);
  const mat = new THREE.ShaderMaterial({
    name: 'dust', transparent: true, depthWrite: false, fog: true,
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {
      uTime: { value: 0 }, uBox: { value: new THREE.Vector2(BX, BZ) }, uWind: { value: new THREE.Vector2(T.DUST_WIND_X, T.DUST_WIND_Z) },
      uSize: { value: T.DUST_SIZE }, uViewH: { value: 720 }, uColor: { value: new THREE.Color(0xffe9c4) }, uOpacity: { value: T.DUST_OPACITY },
    }]),
    vertexShader: /* glsl */`
      #include <fog_pars_vertex>
      attribute float aSeed;
      uniform highp float uTime; uniform vec2 uBox; uniform vec2 uWind; uniform float uSize; uniform float uViewH;
      void main() {
        float s = aSeed; vec3 p = position;
        p.x += uTime * uWind.x * ( 0.6 + 0.4 * sin( s * 3.1 ) ) + sin( uTime * 0.6 + s ) * 0.2;
        p.z += uTime * uWind.y + cos( uTime * 0.5 + s * 1.7 ) * 0.24;
        p.y += sin( uTime * 0.8 + s * 2.3 ) * 0.12;
        p.x = mod( p.x + uBox.x, 2.0 * uBox.x ) - uBox.x; p.z = mod( p.z + uBox.y, 2.0 * uBox.y ) - uBox.y;
        vec4 mvPosition = viewMatrix * vec4( p, 1.0 );
        gl_Position = projectionMatrix * mvPosition;
        gl_PointSize = uSize * ( 0.7 + 0.6 * fract( s * 7.3 ) ) * projectionMatrix[ 1 ][ 1 ] * uViewH * 0.5 / max( - mvPosition.z, 0.05 );
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      #include <fog_pars_fragment>
      uniform vec3 uColor; uniform float uOpacity;
      void main() {
        float a = clamp( 1.0 - length( gl_PointCoord - 0.5 ) * 2.0, 0.0, 1.0 );
        gl_FragColor = vec4( uColor, a * a * uOpacity );
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`,
  });
  const dust = new THREE.Points(g, mat);
  dust.name = 'dust'; dust.renderOrder = 5; scene.add(dust);

  const weed = new THREE.Mesh(new THREE.IcosahedronGeometry(0.42, 1), new THREE.MeshBasicMaterial({ color: 0x7b5a36, wireframe: true }));
  weed.name = 'tumbleweed'; weed.visible = false; scene.add(weed);
  const LANES = [-10, -2, 2, 10];                     // z lanes that are clear of every prop
  let weedWait = 6 + Math.random() * 8, weedX = 0;

  return {
    setCount(count) { const k = Math.max(0, Math.min(n, Math.round(count))); g.setDrawRange(0, k); dust.visible = k > 0; },
    setViewHeight(px) { mat.uniforms.uViewH.value = px; },
    update(dt, time) {
      mat.uniforms.uTime.value = time;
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

// ------------------------------------------------------------------------------------------------ grounding
// What ties the two characters to the ground: one mesh of two flat quads, multiplied onto whatever is under them.
// Each quad carries (a) a small dark patch under the feet, the same at every quality level, and (b) when the shadow
// map is not being redrawn with the characters in it, a stand-in for the character's sun shadow: a soft capsule
// from the feet to where the head's shadow would land, which the shader hides wherever the map's own shadow already
// falls (so, like a true shadow, it only shows on sunlit ground). It follows a jump and sits on whatever is below.
function buildGrounding(scene, game, T, colliders, sunDir, shared) {
  const pos = new Float32Array(24), seg = new Float32Array(32), kk = new Float32Array(32);
  const g = new THREE.BufferGeometry();
  const aPos = new THREE.BufferAttribute(pos, 3), aSeg = new THREE.BufferAttribute(seg, 4), aK = new THREE.BufferAttribute(kk, 4);
  for (const a of [aPos, aSeg, aK]) a.setUsage(THREE.DynamicDrawUsage);
  g.setAttribute('position', aPos); g.setAttribute('aSeg', aSeg); g.setAttribute('aK', aK);
  g.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
  const mat = new THREE.ShaderMaterial({
    name: 'grounding', lights: true, transparent: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.DstColorFactor, blendDst: THREE.ZeroFactor,
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.lights, { uTint: { value: new THREE.Vector3().fromArray(T.PROXY_TINT) }, uR: { value: T.PROXY_RADIUS }, uAoR: { value: T.FOOT_AO_RADIUS } }]),
    vertexShader: /* glsl */`
      #include <common>
      #include <shadowmap_pars_vertex>
      ${SHADOW_VERT_PARS}
      attribute vec4 aSeg; attribute vec4 aK;      // shadow from xz, to xz | feet xz, patch strength, shadow strength
      varying vec2 vP; varying vec4 vSeg; varying vec4 vK;
      void main() {
        vec4 wPos = vec4( position, 1.0 ); vec3 wNormal = vec3( 0.0, 1.0, 0.0 );
        vP = position.xz; vSeg = aSeg; vK = aK;
        gl_Position = projectionMatrix * viewMatrix * wPos;
        ${SHADOW_VERT}
      }`,
    fragmentShader: /* glsl */`
      #include <common>
      #include <shadowmap_pars_fragment>
      ${SHADOW_FRAG_PARS}
      uniform vec3 uTint; uniform float uR; uniform float uAoR;
      varying vec2 vP; varying vec4 vSeg; varying vec4 vK;
      void main() {
        vec2 ab = vSeg.zw - vSeg.xy, ap = vP - vSeg.xy;
        float d = length( ap - ab * clamp( dot( ap, ab ) / max( dot( ab, ab ), 1e-5 ), 0.0, 1.0 ) );
        float sh = ( 1.0 - smoothstep( uR * 0.45, uR * 1.25, d ) ) * vK.w * sunLit();
        float ao = clamp( 1.0 - length( vP - vK.xy ) / uAoR, 0.0, 1.0 ); ao = ao * ao * vK.z;
        gl_FragColor = vec4( mix( vec3( 1.0 ), uTint, sh ) * ( 1.0 - ao ), 1.0 );
      }`,
  });
  mat.uniforms.uSoft = shared.uSoft;
  const mesh = new THREE.Mesh(g, mat);
  mesh.name = 'grounding'; mesh.receiveShadow = true; mesh.frustumCulled = false; mesh.renderOrder = 2; scene.add(mesh);

  const hit = makeHit(), down = new THREE.Vector3(0, -1, 0), org = new THREE.Vector3(), head = new THREE.Vector3();
  const players = [game.me, game.foe], PAD = Math.max(T.PROXY_RADIUS * 1.3, T.FOOT_AO_RADIUS);
  let proxy = 0;
  return {
    update(dt, wantProxy) {
      proxy += ((wantProxy ? 1 : 0) - proxy) * Math.min(1, dt * 6);
      let any = false;
      for (let i = 0; i < 2; i++) {
        const p = players[i], ch = game.chars && game.chars[p.id], o = i * 4;
        if (!ch || !ch.group.visible) { for (let k = 0; k < 16; k++) kk[o * 4 + k] = 0; for (let k = 0; k < 12; k++) pos[o * 3 + k] = 0; continue; }
        any = true;
        org.set(p.pos.x, p.pos.y + 0.6, p.pos.z);
        const gy = raycast(colliders, org, down, 40, hit) ? hit.point.y : 0, lift = Math.max(0, p.pos.y - gy);
        if (ch.getHead) ch.getHead(head); else head.set(p.pos.x, p.pos.y + 1.6, p.pos.z);
        const kf = lift / sunDir.y, kh = Math.max(0, head.y + 0.22 - gy) / sunDir.y;        // along -sunDir down to the ground
        const ax = p.pos.x - sunDir.x * kf, az = p.pos.z - sunDir.z * kf, bx = head.x - sunDir.x * kh, bz = head.z - sunDir.z * kh;
        const x0 = Math.min(ax, bx, p.pos.x) - PAD, x1 = Math.max(ax, bx, p.pos.x) + PAD, z0 = Math.min(az, bz, p.pos.z) - PAD, z1 = Math.max(az, bz, p.pos.z) + PAD, y = gy + 0.05;
        pos[o * 3] = x0; pos[o * 3 + 1] = y; pos[o * 3 + 2] = z0; pos[o * 3 + 3] = x0; pos[o * 3 + 4] = y; pos[o * 3 + 5] = z1;
        pos[o * 3 + 6] = x1; pos[o * 3 + 7] = y; pos[o * 3 + 8] = z1; pos[o * 3 + 9] = x1; pos[o * 3 + 10] = y; pos[o * 3 + 11] = z0;
        const ao = T.FOOT_AO * Math.max(0, 1 - lift / 1.5);
        for (let k = 0; k < 4; k++) {
          const q = (o + k) * 4;
          seg[q] = ax; seg[q + 1] = az; seg[q + 2] = bx; seg[q + 3] = bz;
          kk[q] = p.pos.x; kk[q + 1] = p.pos.z; kk[q + 2] = ao; kk[q + 3] = proxy;
        }
      }
      mesh.visible = any;
      if (any) { aPos.needsUpdate = true; aSeg.needsUpdate = true; aK.needsUpdate = true; }
    },
  };
}
