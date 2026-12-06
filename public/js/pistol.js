// The guns: every gun on the ladder (guns.js) is fired from here, hip-fire only, one shot per trigger pull.
// Firing, bullets in flight, tracers, muzzle flash, impacts. (The file keeps its old name: it began as one pistol.)
// Contract: createPistol(game) -> {
//   fire(shooter, aim) -> shot | null   // aim = { origin:Vector3, dir:Vector3 } (controller.aim, or a bot's eye ray).
//                                       // Fires shooter's gun (GUNS[shooter.gun]). null while cooling down, and
//                                       // null for a gun with an ignition delay: its shot leaves `delay` seconds
//                                       // later, along the aim as it is THEN (so pass live vectors, not copies).
//                                       // shot = { o:[x,y,z], d:[x,y,z], w: gun index } (wire format). d is the
//                                       // direction the bullet really takes: the shooter's moving spread is already
//                                       // in it, so every browser that is sent the shot draws the same bullet.
//   onShot: (shooter, shot) => void     // set by main.js; called whenever a shot from fire() actually leaves the gun
//   onFuse: (shooter) => void           // set by main.js; called when the trigger of a delayed gun is pulled
//   spawnRemote(shot, shooter)          // the opponent's shot arriving. Flies as shooter's gun (speed, drop, range).
//                                       // Returns false if the input was rejected.
//   remoteFuse(shooter)                 // the opponent pulled the trigger of a delayed gun (sound only)
//   update(dt)                          // flies bullets; calls onHit when one reaches a player who is `authoritative`;
//                                       // also keeps each player's p.spread up to date (guns.js stepSpread)
//   onHit: (victim, info) => void       // set by main.js. info = { point:Vector3, dir:Vector3, damage }
//   clear()                             // remove all bullets and pending delayed shots (round end)
// }
// Optional extras: bulletCount() -> bullets in flight; solve(shooter, aim) -> shot without firing or spread (for
// tests / a bot that wants to know where its shot would go); blocked(shooter, aim) -> true when that shot would stop
// well short of what the dot is on (allocation-light, for the HUD cue); fusing(shooter) -> a delayed shot is pending;
// debugBullets() -> snapshot of the bullets in flight (tests); TUNE is exported.
//
// Ballistics: a bullet is a point that leaves at gun.speed along the shot direction and falls at gun.drop m/s^2.
// Its place is worked out from the time since it left (not accumulated frame by frame), so two browsers running
// at different frame rates trace the same curve. It stops at whatever it meets, or after gun.range metres.
//
// How a shot is worked out (see solveShot): the centre dot is the truth. The aim ray is cast against the world and
// the other player, ignoring everything nearer than the shooter, to find the point under the dot. The bullet then
// leaves the gun towards that point. If cover right beside the shooter is in the gun's way while the dot is clear
// (a peek) and enough of the shooter is out of cover, the bullet follows the sight line instead. Otherwise, if the
// gun is poking into or through something (the player is hugging a wall) the bullet starts on the near face of that
// thing, heading into it, so it can never come out the far side.
import * as THREE from 'three';
import { CFG } from './config.js';
import { raycast, rayHitsPlayer, sweepBox, makeHit } from './physics.js';
import { GUNS, gunOf, stepSpread } from './guns.js';

export const TUNE = {
  // --- peeking (see solveShot step 4) ---
  PEEK_DIST: 1.6,         // m: a blocker this close to the gun, with the dot clear beyond it, is shot past along the sight line
  PEEK_EXPOSE: 0.25,      // m from the body's axis: the sight line moved in to here must be clear too, so a peeking
                          //    shooter always has (HIT_RADIUS - this) of body out of cover. Smaller = must lean out
                          //    further before the shot is live; 0.6 or more = no requirement (hidden shooters possible)
  // --- "shot blocked" cue (see shotBlocked; shown by hud.js) ---
  CUE_GAP: 1.0,           // m: the bullet must stop at least this far short of the point under the dot
  CUE_RANGE: 45,          // m: blockers further from the gun than this are not reported
  // --- aiming ---
  CHEST_HEIGHT: 1.25,     // m above the feet: where the "is the gun behind a wall" check starts from
  AIM_FAR: 150,           // m: where the dot is taken to point when it is on open sky
  MIN_CONVERGE: 0.6,      // m: the aim point is never taken nearer than this in front of the muzzle (stops wild angles;
                          //    larger = tamer angles but the shot lands lower than the dot on things within arm's reach)
  WALL_BACKOFF: 0.03,     // m: how far off a wall face a blocked shot starts
  MUZZLE_MAX_REACH: 2.0,  // m: a muzzle further than this from the chest is treated as bogus and rebuilt from the aim
  // --- tracer ---
  MAX_BULLETS: 8,
  TRACER_WIDEN: 0.003,    // extra width per metre from the camera so distant shots stay visible
  TRACER_FADE: 0.16,      // s: how long the trail lingers after the bullet stops
                          //    (colour, width and length are per gun: guns.js `tracer`)
  PEEK_TRACER_SKIP: 1.6,  // m: a sight-line (peek) shot starts beside the shooter's shoulder, not at the gun. Its trail is
                          //    drawn only from this far along, so it is seen leaving past the cover rather than
                          //    appearing next to the head (the path itself is untouched; 0 draws all of it)
  // --- muzzle flash ---
  FLASH_TIME: 0.065,      // s
  FLASH_SIZE: 0.6,        // m
  FLASH_LIGHT: 16,        // point light intensity at the instant of the shot
  FLASH_LIGHT_TIME: 0.09, // s
  FLASH_LIGHT_RANGE: 10,  // m
  // --- feel ---
  SHAKE_NEAR: 0.3,        // passed to controller.shake() when the opponent's bullet passes close
                          //    (the shake of my own shot is per gun: guns.js `shake`)
  NEAR_MISS_DIST: 1.4,    // m from my chest
  DRYFIRE_CLICK: true,    // soft click when the trigger is pressed (not held) during the cooldown
  // --- pools ---
  MAX_PARTICLES: 640,
  MAX_MARKS: 28,          // chip / pock marks left on walls; oldest is recycled
};

const lin = (hex) => { const c = new THREE.Color(hex); return [c.r, c.g, c.b]; };
const PAL = {
  dust: [lin(0xe6cc9e), lin(0xd4b382), lin(0xf0dcb4)],
  pebble: [lin(0x8a6a45), lin(0x6e5236)],
  woodChip: [lin(0xe6cc9c), lin(0xcaa56e), lin(0x94623c)],
  woodDust: [lin(0xd9c29a)],
  straw: [lin(0xe6c659), lin(0xd8b24a), lin(0xf2de8c)],
  strawDust: [lin(0xe0cf8a)],
  spark: [lin(0xfff4c8), lin(0xffc35a), lin(0xff9a3a)],
  grey: [lin(0xa39a8e), lin(0x857c72)],
  neutral: [lin(0xbfae94), lin(0xa8977f)],
  smoke: [lin(0xe2dcd0), lin(0xc9c2b6)],
  cloth: [lin(0x8a6d4b), lin(0x5b4636), lin(0xb9a27f)],
};
const MARK_WOOD = new THREE.Color(0xecd6a8), MARK_DARK = new THREE.Color(0x2e2a26);
const SHAPE_PUFF = 0, SHAPE_SHARD = 1, SHAPE_SPARK = 2;
const rnd = (a, b) => a + Math.random() * (b - a);
const finite3 = (a) => Array.isArray(a) && a.length >= 3 && Number.isFinite(a[0]) && Number.isFinite(a[1]) && Number.isFinite(a[2]);

export function createPistol(game) {
  const scene = game.scene;
  const players = [game.me, game.foe];
  const colliders = () => game.world.colliders;
  // scratch vectors: nothing below allocates per frame
  const vA = new THREE.Vector3(), vChest = new THREE.Vector3(), vStart = new THREE.Vector3(), vC = new THREE.Vector3();
  const vMuz = new THREE.Vector3(), vT = new THREE.Vector3(), vO = new THREE.Vector3(), vD = new THREE.Vector3();
  const vN = new THREE.Vector3(), vP = new THREE.Vector3(), vQ = new THREE.Vector3(), vE = new THREE.Vector3(), vAim = new THREE.Vector3();
  const Z = new THREE.Vector3(0, 0, 1), UP = new THREE.Vector3(0, 1, 0), qRoll = new THREE.Quaternion();
  const m4 = new THREE.Matrix4(), qM = new THREE.Quaternion(), sM = new THREE.Vector3();
  const hitA = makeHit(), hitB = makeHit(), hitC = makeHit(); // reused ray results: the dot's ray, the chest-to-gun ray, a bullet's step

  // ------------------------------------------------------------------ particles (one draw call for everything)
  const NP = TUNE.MAX_PARTICLES;
  const pPos = new Float32Array(NP * 3), pCol = new Float32Array(NP * 4), pDat = new Float32Array(NP * 3);
  const pVel = new Float32Array(NP * 3), pAge = new Float32Array(NP), pLife = new Float32Array(NP);
  const pS0 = new Float32Array(NP), pS1 = new Float32Array(NP), pA0 = new Float32Array(NP);
  const pGrav = new Float32Array(NP), pDrag = new Float32Array(NP), pSpin = new Float32Array(NP);
  let pCount = 0;
  const pGeo = new THREE.BufferGeometry();
  const aPos = new THREE.BufferAttribute(pPos, 3), aCol = new THREE.BufferAttribute(pCol, 4), aDat = new THREE.BufferAttribute(pDat, 3);
  for (const a of [aPos, aCol, aDat]) a.setUsage(THREE.DynamicDrawUsage);
  pGeo.setAttribute('position', aPos); pGeo.setAttribute('aColor', aCol); pGeo.setAttribute('aData', aDat);
  pGeo.setDrawRange(0, 0);
  const pMat = new THREE.ShaderMaterial({
    uniforms: { uScale: { value: 600 } },
    vertexShader: `
      attribute vec4 aColor; attribute vec3 aData; // aData = size in metres, shape, rotation
      uniform float uScale; varying vec4 vColor; varying vec2 vShape;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = clamp(aData.x * uScale / max(0.1, -mv.z), 1.0, 300.0);
        vColor = aColor; vShape = aData.yz;
      }`,
    fragmentShader: `
      varying vec4 vColor; varying vec2 vShape;
      void main() {
        vec2 p = gl_PointCoord - 0.5; float a; float add = 0.0;
        if (vShape.x < 0.5) { a = smoothstep(1.0, 0.2, length(p) * 2.0); }          // soft puff
        else {
          float c = cos(vShape.y), s = sin(vShape.y); vec2 q = vec2(c * p.x - s * p.y, s * p.x + c * p.y);
          if (vShape.x < 1.5) a = step(abs(q.x), 0.48) * step(abs(q.y), 0.13);         // hard little shard
          else { a = smoothstep(0.5, 0.0, abs(q.x)) * smoothstep(0.16, 0.0, abs(q.y)); add = 1.0; } // glowing streak
        }
        a *= vColor.a; if (a < 0.004) discard;
        gl_FragColor = vec4(vColor.rgb, 1.0);
        #include <colorspace_fragment>
        gl_FragColor = vec4(gl_FragColor.rgb * a, a * (1.0 - add)); // premultiplied: alpha 0 makes it additive
      }`,
    transparent: true, depthWrite: false, blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
  });
  const points = new THREE.Points(pGeo, pMat); points.frustumCulled = false; points.renderOrder = 5; scene.add(points);

  function spawnP(shape, x, y, z, vx, vy, vz, life, s0, s1, col, alpha, grav, drag) {
    if (pCount >= NP) return;
    const i = pCount++, i3 = i * 3, i4 = i * 4;
    pPos[i3] = x; pPos[i3 + 1] = y; pPos[i3 + 2] = z; pVel[i3] = vx; pVel[i3 + 1] = vy; pVel[i3 + 2] = vz;
    pCol[i4] = col[0]; pCol[i4 + 1] = col[1]; pCol[i4 + 2] = col[2]; pCol[i4 + 3] = 0;
    pDat[i3] = s0; pDat[i3 + 1] = shape; pDat[i3 + 2] = Math.random() * 6.283;
    pAge[i] = 0; pLife[i] = life; pS0[i] = s0; pS1[i] = s1; pA0[i] = alpha; pGrav[i] = grav; pDrag[i] = drag;
    pSpin[i] = shape === SHAPE_PUFF ? 0 : rnd(-14, 14);
  }
  // n particles thrown from p roughly along (dx,dy,dz) (unit), widened by `spread` (0 = a jet, 1+ = nearly a ball)
  // `off` starts each particle that far along its own direction (to get it outside a body)
  function burst(n, shape, p, dx, dy, dz, v0, v1, spread, l0, l1, s0a, s0b, grow, pal, alpha, grav, drag, off = 0) {
    for (let k = 0; k < n; k++) {
      let x = dx + rnd(-1, 1) * spread, y = dy + rnd(-1, 1) * spread, z = dz + rnd(-1, 1) * spread;
      const l = Math.hypot(x, y, z) || 1, v = rnd(v0, v1) / l, f = off / l, ox = x * f, oy = y * f, oz = z * f; x *= v; y *= v; z *= v;
      const s = rnd(s0a, s0b);
      spawnP(shape, p.x + ox, p.y + oy, p.z + oz, x, y, z, rnd(l0, l1), s, s * grow, pal[(Math.random() * pal.length) | 0], alpha, grav, drag);
    }
  }
  function updateParticles(dt) {
    for (let i = 0; i < pCount; i++) {
      pAge[i] += dt;
      if (pAge[i] >= pLife[i]) { // swap the last live particle into this slot
        const j = --pCount;
        if (j !== i) {
          const i3 = i * 3, j3 = j * 3, i4 = i * 4, j4 = j * 4;
          for (let k = 0; k < 3; k++) { pPos[i3 + k] = pPos[j3 + k]; pVel[i3 + k] = pVel[j3 + k]; pDat[i3 + k] = pDat[j3 + k]; }
          for (let k = 0; k < 4; k++) pCol[i4 + k] = pCol[j4 + k];
          pAge[i] = pAge[j]; pLife[i] = pLife[j]; pS0[i] = pS0[j]; pS1[i] = pS1[j]; pA0[i] = pA0[j];
          pGrav[i] = pGrav[j]; pDrag[i] = pDrag[j]; pSpin[i] = pSpin[j];
        }
        i--; continue;
      }
      const i3 = i * 3, k = pAge[i] / pLife[i], damp = Math.max(0, 1 - pDrag[i] * dt), shape = pDat[i3 + 1];
      pVel[i3] *= damp; pVel[i3 + 1] = pVel[i3 + 1] * damp - pGrav[i] * dt; pVel[i3 + 2] *= damp;
      pPos[i3] += pVel[i3] * dt; pPos[i3 + 1] += pVel[i3 + 1] * dt; pPos[i3 + 2] += pVel[i3 + 2] * dt;
      if (pPos[i3 + 1] < 0.02 && pGrav[i] > 0) { // falls to the dirt and stays there
        pPos[i3 + 1] = 0.02; pVel[i3] *= 0.3; pVel[i3 + 1] = 0; pVel[i3 + 2] *= 0.3; pSpin[i] = 0;
      }
      const e = 1 - (1 - k) * (1 - k); // ease-out growth
      pDat[i3] = pS0[i] + (pS1[i] - pS0[i]) * e; pDat[i3 + 2] += pSpin[i] * dt;
      pCol[i * 4 + 3] = pA0[i] * (shape === SHAPE_PUFF ? Math.min(1, k * 12) * (1 - k) : Math.min(1, (1 - k) * 4));
    }
    pGeo.setDrawRange(0, pCount);
    if (pCount) { aPos.needsUpdate = aCol.needsUpdate = aDat.needsUpdate = true; }
    pMat.uniforms.uScale.value = game.renderer.domElement.height / (2 * Math.tan(game.camera.fov * Math.PI / 360));
  }

  // ------------------------------------------------------------------ marks left on walls (one instanced draw call)
  const markGeo = new THREE.CircleGeometry(1, 7);
  { const p = markGeo.attributes.position, j = [1, 0.7, 1.25, 0.8, 1.1, 0.65, 1.2, 0.9]; // lumpy, not a neat disc
    for (let i = 1; i < p.count; i++) { const s = j[i % j.length]; p.setXY(i, p.getX(i) * s, p.getY(i) * s); } }
  const marks = new THREE.InstancedMesh(markGeo, new THREE.MeshLambertMaterial({ polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }), TUNE.MAX_MARKS);
  marks.count = 0; marks.frustumCulled = false; marks.receiveShadow = true; scene.add(marks);
  let markNext = 0;
  function addMark(point, normal, size, color) {
    const i = markNext; markNext = (markNext + 1) % TUNE.MAX_MARKS; if (marks.count < TUNE.MAX_MARKS) marks.count++;
    qM.setFromUnitVectors(Z, normal).multiply(qRoll.setFromAxisAngle(Z, Math.random() * 6.283));
    vQ.copy(point).addScaledVector(normal, 0.006); sM.set(size * rnd(0.8, 1.5), size, 1);
    marks.setMatrixAt(i, m4.compose(vQ, qM, sM)); marks.setColorAt(i, color);
    marks.instanceMatrix.needsUpdate = true; marks.instanceColor.needsUpdate = true;
  }
  addMark(vQ.set(0, -50, 0), UP, 0.01, MARK_DARK); marks.count = 0; markNext = 0; // creates instanceColor up front

  // ------------------------------------------------------------------ tracers (bright head, fading trail)
  const tracerGeo = (() => { // two crossed ribbons from z = 0 (head) back to z = -1 (tail), brightness in vertex colour
    const zs = [0, -0.1, -0.35, -1], br = [1, 1, 0.3, 0], pos = [], col = [], idx = [];
    for (let plane = 0; plane < 2; plane++) for (let r = 0; r < zs.length; r++) for (const s of [-0.5, 0.5]) {
      pos.push(plane ? 0 : s, plane ? s : 0, zs[r]); const b = br[r]; col.push(b, b, b);
    }
    for (let plane = 0; plane < 2; plane++) for (let r = 0; r < zs.length - 1; r++) { const a = plane * 8 + r * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3)); g.setIndex(idx);
    return g;
  })();
  const bullets = [];
  for (let i = 0; i < TUNE.MAX_BULLETS; i++) {
    const mat = new THREE.MeshBasicMaterial({ color: GUNS[0].tracer.color, vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false });
    const mesh = new THREE.Mesh(tracerGeo, mat); mesh.visible = false; mesh.frustumCulled = false; mesh.renderOrder = 4; scene.add(mesh);
    bullets.push({ state: 0 /* 0 free, 1 flying, 2 fading */, pos: new THREE.Vector3(), dir: new THREE.Vector3(), org: new THREE.Vector3(), vel: new THREE.Vector3(), t: 0, gun: GUNS[0], owner: null, left: 0, travel: 0, tail: 0, fade: 0, whizzed: false, born: 0, mesh, mat });
  }

  // ------------------------------------------------------------------ muzzle flash
  const flashGeo = (() => { // a forward tongue (two crossed diamonds along +Z) and a five-point star facing forward
    const pos = [], col = [], hot = [1, 0.95, 0.8], edge = [1, 0.55, 0.15];
    const tri = (a, ca, b, cb, c, cc) => { pos.push(...a, ...b, ...c); col.push(...ca, ...cb, ...cc); };
    for (const [ux, uy] of [[1, 0], [0, 1]]) {
      const w = 0.16, l = [ux * w, uy * w, 0.3], r = [-ux * w, -uy * w, 0.3];
      tri([0, 0, -0.03], hot, l, edge, r, edge); tri(l, edge, [0, 0, 1], edge, r, edge);
    }
    for (let k = 0; k < 5; k++) {
      const a = k / 5 * 6.283, b = a + 0.38, c = a - 0.38, R = k % 2 ? 0.42 : 0.6, q = 0.13;
      tri([0, 0, 0.06], hot, [Math.cos(b) * q, Math.sin(b) * q, 0.08], hot, [Math.cos(a) * R, Math.sin(a) * R, 0.16], edge);
      tri([0, 0, 0.06], hot, [Math.cos(a) * R, Math.sin(a) * R, 0.16], edge, [Math.cos(c) * q, Math.sin(c) * q, 0.08], hot);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    return g;
  })();
  const flashes = [];
  for (let i = 0; i < 3; i++) {
    const mat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false });
    const mesh = new THREE.Mesh(flashGeo, mat); mesh.visible = false; mesh.frustumCulled = false; mesh.renderOrder = 6; scene.add(mesh);
    flashes.push({ t: 1, k: 1, mesh, mat });
  }
  let flashNext = 0;
  // One light, always in the scene (adding lights later would recompile every material mid-game).
  const light = new THREE.PointLight(0xffc27a, 0, TUNE.FLASH_LIGHT_RANGE, 2); light.position.set(0, -50, 0); scene.add(light);
  let lightT = 1;

  function muzzleFx(o, d, k) {
    const f = flashes[flashNext]; flashNext = (flashNext + 1) % flashes.length;
    f.t = 0; f.k = k; f.mesh.visible = true; f.mesh.position.copy(o);
    f.mesh.quaternion.setFromUnitVectors(Z, d).multiply(qRoll.setFromAxisAngle(Z, Math.random() * 6.283));
    light.position.copy(o).addScaledVector(d, 0.3); light.intensity = TUNE.FLASH_LIGHT; lightT = 0;
    vP.copy(o).addScaledVector(d, 0.12);
    burst(6, SHAPE_PUFF, vP, d.x, d.y + 0.25, d.z, 0.6, 3.2, 0.35, 0.5, 1.1, 0.1, 0.18, 4.5, PAL.smoke, 0.34, -0.5, 4.5);
    burst(5, SHAPE_SPARK, vP, d.x, d.y, d.z, 7, 16, 0.3, 0.06, 0.16, 0.1, 0.18, 0.6, PAL.spark, 1, 4, 2);
  }
  function updateFlashes(dt) {
    for (const f of flashes) {
      if (!f.mesh.visible) continue;
      f.t += dt / TUNE.FLASH_TIME;
      if (f.t >= 1) { f.mesh.visible = false; continue; }
      f.mesh.scale.setScalar(TUNE.FLASH_SIZE * f.k * (0.75 + 0.6 * f.t)); f.mat.opacity = 1 - f.t * f.t;
    }
    if (lightT < 1) { lightT = Math.min(1, lightT + dt / TUNE.FLASH_LIGHT_TIME); light.intensity = TUNE.FLASH_LIGHT * (1 - lightT) * (1 - lightT); }
  }

  // ------------------------------------------------------------------ impacts
  function impactFx(point, normal, dir, tag, quiet) {
    // throw debris back off the surface, leaning a little the way the bullet would bounce
    const dn = dir.dot(normal);
    let bx = normal.x * 0.75 + (dir.x - 2 * dn * normal.x) * 0.25, by = normal.y * 0.75 + (dir.y - 2 * dn * normal.y) * 0.25, bz = normal.z * 0.75 + (dir.z - 2 * dn * normal.z) * 0.25;
    const bl = Math.hypot(bx, by, bz) || 1; bx /= bl; by /= bl; bz /= bl;
    vP.copy(point).addScaledVector(normal, 0.03);
    if (tag === 'ground') {
      burst(12, SHAPE_PUFF, vP, bx, by, bz, 0.6, 3.2, 0.6, 0.45, 1.0, 0.2, 0.32, 3.6, PAL.dust, 0.6, 0.5, 3.2);
      burst(6, SHAPE_SHARD, vP, bx, by, bz, 2, 5.5, 0.6, 0.4, 0.8, 0.04, 0.07, 1, PAL.pebble, 1, 9.8, 0.4);
    } else if (tag === 'wood') {
      burst(13, SHAPE_SHARD, vP, bx, by, bz, 1.8, 6.5, 0.7, 0.4, 0.9, 0.06, 0.15, 1, PAL.woodChip, 1, 9.8, 0.5);
      burst(4, SHAPE_PUFF, vP, bx, by, bz, 0.4, 1.4, 0.5, 0.3, 0.6, 0.1, 0.16, 3, PAL.woodDust, 0.4, 0, 3);
      addMark(point, normal, rnd(0.045, 0.07), MARK_WOOD);
    } else if (tag === 'hay') {
      burst(18, SHAPE_SHARD, vP, bx, by, bz, 1.2, 4.8, 0.8, 0.6, 1.3, 0.1, 0.22, 1, PAL.straw, 1, 4.2, 1.8);
      burst(4, SHAPE_PUFF, vP, bx, by, bz, 0.4, 1.5, 0.6, 0.4, 0.8, 0.14, 0.2, 3, PAL.strawDust, 0.4, 0, 3);
    } else if (tag === 'stone' || tag === 'metal') {
      const metal = tag === 'metal';
      burst(metal ? 16 : 11, SHAPE_SPARK, vP, bx, by, bz, 4, metal ? 13 : 9, 0.7, 0.1, 0.32, 0.12, 0.2, 0.5, PAL.spark, 1, 9.8, 0.6);
      burst(metal ? 2 : 5, SHAPE_PUFF, vP, bx, by, bz, 0.4, 1.6, 0.5, 0.3, 0.7, 0.1, 0.16, 3.2, PAL.grey, 0.42, 0, 3);
      if (!metal) burst(4, SHAPE_SHARD, vP, bx, by, bz, 2, 5, 0.6, 0.4, 0.7, 0.04, 0.07, 1, PAL.grey, 1, 9.8, 0.4);
      addMark(point, normal, rnd(0.03, 0.045), MARK_DARK);
    } else {
      burst(7, SHAPE_PUFF, vP, bx, by, bz, 0.4, 2.0, 0.6, 0.35, 0.8, 0.12, 0.2, 3.2, PAL.neutral, 0.45, 0, 3);
    }
    if (!quiet) game.sfx('impact', { pos: point, tag });
  }
  // A bullet stopping at a player this browser does not decide for: a small neutral puff, no confirmation.
  function neutralStopFx(point, dir) {
    burst(4, SHAPE_PUFF, point, -dir.x, -dir.y + 0.3, -dir.z, 0.3, 1.2, 0.6, 0.25, 0.5, 0.08, 0.12, 2.6, PAL.neutral, 0.35, 0, 3);
  }
  // Confirmed hit (the `hit` game event): dust and cloth scraps off the chest. Deliberately not gory.
  const tintPal = [[0, 0, 0]];
  game.on('hit', ({ victim }) => {
    if (!victim || !victim.pos) return;
    vP.set(victim.pos.x, victim.pos.y + TUNE.CHEST_HEIGHT, victim.pos.z);
    burst(11, SHAPE_PUFF, vP, 0, 0.3, 0, 0.6, 2.6, 1, 0.4, 0.9, 0.18, 0.28, 3.4, PAL.dust, 0.6, 0.2, 3, 0.32);
    burst(10, SHAPE_SHARD, vP, 0, 0.5, 0, 1.5, 4.5, 1, 0.6, 1.2, 0.08, 0.15, 1, PAL.cloth, 1, 5, 1.6, 0.36);
    const tint = CFG.TINTS && CFG.TINTS[victim.side];
    if (tint !== undefined) { const c = lin(tint); tintPal[0][0] = c[0]; tintPal[0][1] = c[1]; tintPal[0][2] = c[2]; burst(4, SHAPE_SHARD, vP, 0, 0.6, 0, 1.5, 4, 1, 0.7, 1.2, 0.08, 0.14, 1, tintPal, 1, 5, 1.6, 0.36); }
  });

  // ------------------------------------------------------------------ working out a shot
  function solidAt(p) { // the non-noRay collider containing p, if any
    const cs = colliders();
    for (let i = 0; i < cs.length; i++) {
      const c = cs[i];
      if (!c.noRay && p.x > c.min.x && p.x < c.max.x && p.y > c.min.y && p.y < c.max.y && p.z > c.min.z && p.z < c.max.z) return c;
    }
    return null;
  }
  // Is enough of the shooter out of cover for a sight-line shot to be fair? The sight line runs from the shoulder
  // point, up to 0.6 m to the side of the body, so it can be clear of a jamb while the whole body is still hidden
  // behind the wall. Requires the same line moved in to PEEK_EXPOSE from the body's axis to be clear as well:
  // then at least (HIT_RADIUS - PEEK_EXPOSE) of the body is in the open and can be shot back at.
  function exposed(shooter, tHit) {
    if (!(TUNE.PEEK_EXPOSE >= 0)) return true;
    const hl = Math.hypot(vA.x, vA.z); if (hl < 0.2) return true;            // aiming almost straight up or down
    const rx = -vA.z / hl, rz = vA.x / hl;                                    // to the right of the aim
    const lat = (vStart.x - shooter.pos.x) * rx + (vStart.z - shooter.pos.z) * rz;
    if (Math.abs(lat) <= TUNE.PEEK_EXPOSE) return true;                       // the line already crosses the body (a bot's eye ray)
    const shift = lat - Math.sign(lat) * TUNE.PEEK_EXPOSE;
    vE.set(vStart.x - rx * shift, vStart.y, vStart.z - rz * shift);
    const len = Math.min(tHit, TUNE.PEEK_DIST + 1);
    return sweepBox(colliders(), vE, vA, len, 0) >= len;
  }

  // Fills vO (bullet origin) and vD (unit direction) for `shooter` aiming along `aim`; also vAim, the point under the dot.
  function solveShot(shooter, aim) {
    vA.copy(aim.dir); if (vA.lengthSq() < 1e-12) vA.set(-Math.sin(shooter.yaw), 0, -Math.cos(shooter.yaw)); vA.normalize();
    vChest.set(shooter.pos.x, shooter.pos.y + TUNE.CHEST_HEIGHT, shooter.pos.z);

    // 1. The point under the dot. Skip everything nearer than the shooter: the camera sits behind the character,
    //    so whatever lies between the two (a post, the window frame beside us) must not catch the aim.
    //    (controller.aimRay() already starts level with the character, so the skip is at most ~0.4 m, when looking
    //    down. If something solid lies inside that stretch the dot is on it, and it is not skipped: otherwise a
    //    shot could start on the far side of, or inside, a crate the player is leaning over.)
    let tSkip = Math.max(0, vC.copy(vChest).sub(aim.origin).dot(vA));
    if (tSkip > 1e-4 && sweepBox(colliders(), aim.origin, vA, tSkip, 0) < tSkip) tSkip = 0;
    vStart.copy(aim.origin).addScaledVector(vA, tSkip);
    let tHit = TUNE.AIM_FAR;
    const h = raycast(colliders(), vStart, vA, tHit, hitA); if (h) tHit = h.t;
    for (let i = 0; i < players.length; i++) {
      const p = players[i]; if (p === shooter || p.alive === false) continue;
      const tp = rayHitsPlayer(vStart, vA, tHit, p); if (tp !== null && tp < tHit) tHit = tp;
    }
    vAim.copy(vStart).addScaledVector(vA, tHit);

    // 2. Where the gun is. A missing or absurd muzzle (never refreshed) is rebuilt from the aim direction.
    vMuz.copy(shooter.muzzle);
    if (!Number.isFinite(vMuz.x + vMuz.y + vMuz.z) || vMuz.distanceToSquared(vChest) > TUNE.MUZZLE_MAX_REACH * TUNE.MUZZLE_MAX_REACH) vMuz.copy(vChest).addScaledVector(vA, 0.6);
    // Is the way from the chest to the gun clear? If not the gun is in or through something.
    vC.copy(vMuz).sub(vChest); const reach = vC.length();
    let w = null;
    if (reach > 1e-4) {
      vC.multiplyScalar(1 / reach);
      w = raycast(colliders(), vChest, vC, reach, hitB); let tb = w ? w.t : reach, body = false;
      for (let i = 0; i < players.length; i++) {
        const p = players[i]; if (p === shooter || p.alive === false) continue;
        const tp = rayHitsPlayer(vChest, vC, tb, p); if (tp !== null && tp <= tb) { tb = tp; body = true; }
      }
      // gun pressed into the other player: the bullet starts at their body
      if (body) { vO.copy(vChest).addScaledVector(vC, Math.max(0, tb - TUNE.WALL_BACKOFF)); vD.copy(vC); return; }
    }

    // 3. From the gun to the point under the dot. A very near point would give a wild angle from the hip, so aim
    //    instead at a point further along the same sight line; the bullet still meets the near thing on its way.
    let gunBlocked = !!w;
    if (!w) {
      const tMuz = vC.copy(vMuz).sub(aim.origin).dot(vA);
      vT.copy(aim.origin).addScaledVector(vA, Math.max(tSkip + tHit, tMuz + TUNE.MIN_CONVERGE));
      vO.copy(vMuz); vD.copy(vT).sub(vMuz).normalize();
      const near = Math.min(TUNE.PEEK_DIST, vT.distanceTo(vMuz) - 0.05);
      gunBlocked = near > 0 && sweepBox(colliders(), vMuz, vD, near, 0) < near;
    }

    // 4. Peeking: the dot can be clear of a door jamb or window sill while the hip-height gun is still behind it
    //    (or poking into it). If something stops the bullet close to the gun although the sight line is open well
    //    beyond it, and the shooter is far enough out of cover to be shot back at, fire along the sight line
    //    instead, so what the dot shows is what the shot does. The bullet then starts on the sight line beside the
    //    shoulder (a point the camera rig has already proved is in the open) and can only hit what the dot is on.
    if (gunBlocked && tHit > TUNE.PEEK_DIST && exposed(shooter, tHit)) { vO.copy(vStart); vD.copy(vA); return; }

    // 5. Gun in or through a wall and no peek: start the bullet on the near face, heading in, so it strikes right
    //    there and never appears on the far side.
    if (w) {
      vO.copy(w.point).addScaledVector(w.normal, TUNE.WALL_BACKOFF);
      vD.copy(vAim).sub(vO);
      // keep the player's aim if it goes into the wall anyway, otherwise go straight in
      if (vD.lengthSq() < 1e-8 || vD.normalize().dot(w.normal) > -0.25) vD.copy(w.normal).negate();
    }
  }

  // Would the shot fired right now stop well short of what the dot is on? (For the HUD's "shot blocked" cue.)
  // Cheap enough to call a few times a second; the HUD adds the hysteresis.
  function shotBlocked(shooter, aim) {
    solveShot(shooter, aim);
    const toAim = vAim.distanceTo(vO), len = Math.min(toAim, TUNE.CUE_RANGE);
    if (len <= TUNE.CUE_GAP) return false;
    if (solidAt(vO)) return true;
    return sweepBox(colliders(), vO, vD, len, 0) < len - TUNE.CUE_GAP;
  }

  // ------------------------------------------------------------------ bullets
  function stopBullet(b) { b.state = 2; b.fade = 0; }
  function launch(o, d, owner, gun) {
    let b = null, oldest = bullets[0];
    for (const x of bullets) { if (x.state === 0) { b = x; break; } if (x.born < oldest.born) oldest = x; }
    if (!b) b = oldest;
    b.state = 1; b.pos.copy(o); b.dir.copy(d); b.org.copy(o); b.vel.copy(d).multiplyScalar(gun.speed); b.t = 0; b.gun = gun;
    b.owner = owner; b.left = gun.range; b.travel = 0; b.tail = 0; b.fade = 0;
    b.whizzed = false; b.born = game.time; b.mat.opacity = 1; b.mat.color.setHex(gun.tracer.color); b.mesh.visible = false;
    b.mesh.quaternion.setFromUnitVectors(Z, d);
    const mz = owner && owner.muzzle;
    if (mz && Number.isFinite(mz.x + mz.y + mz.z) && mz.distanceToSquared(o) > 0.0625 && mz.distanceToSquared(o) < 2.25) b.tail = TUNE.PEEK_TRACER_SKIP; // not from the gun: a peek shot
    // The flash belongs at the gun. A peek shot starts on the sight line beside the shoulder instead, so show the
    // flash at the barrel all the same (unless the barrel is buried in the cover being peeked round).
    const m = owner && owner.muzzle;
    muzzleFx(m && Number.isFinite(m.x + m.y + m.z) && m.distanceToSquared(o) < 2.25 && !solidAt(m) ? m : o, d, gun.flash);
    if (owner === game.me) { sndMe.gun = gun; game.sfx('shot', sndMe); shake(gun.shake); } else { sndAt.gun = gun; sndAt.pos = o; game.sfx('shot', sndAt); }
    // An origin already inside something solid (only possible from bad remote data): it stops where it is.
    const c = solidAt(o);
    if (c) { impactFx(o, vN.copy(d).negate(), d, c.tag); stopBullet(b); }
  }
  const sndMe = { gun: GUNS[0] }, sndAt = { gun: GUNS[0], pos: null };   // reused option objects for game.sfx
  function shake(a) { const c = game.controller; if (c && c.shake) c.shake(a); }

  function flyBullet(b, dt) {
    // Where the bullet is `dt` later on its curve, and the straight piece from here to there.
    const t1 = b.t + dt;
    vN.set(b.org.x + b.vel.x * t1, b.org.y + b.vel.y * t1 - 0.5 * b.gun.drop * t1 * t1, b.org.z + b.vel.z * t1).sub(b.pos);
    const seg = vN.length(); b.t = t1;
    if (seg < 1e-9) return;
    b.dir.copy(vN).multiplyScalar(1 / seg);
    if (b.gun.drop > 0) b.mesh.quaternion.setFromUnitVectors(Z, b.dir);
    const step = Math.min(b.left, seg);
    // Swept test over the whole step, so nothing thin can be skipped however long the frame was.
    const w = raycast(colliders(), b.pos, b.dir, step, hitC);
    let t = w ? w.t : step, victim = null;
    for (let i = 0; i < players.length; i++) {
      const p = players[i]; if (p === b.owner || p.alive === false) continue;
      const tp = rayHitsPlayer(b.pos, b.dir, t, p); if (tp !== null && tp <= t) { t = tp; victim = p; }
    }
    const me = game.me;
    if (!b.whizzed && b.owner !== me && victim !== me && me.alive !== false) { // near miss: closest approach this step
      vQ.set(me.pos.x, me.pos.y + TUNE.CHEST_HEIGHT, me.pos.z).sub(b.pos);
      const along = vQ.dot(b.dir);
      if (along > 0 && along <= t && vQ.lengthSq() - along * along < TUNE.NEAR_MISS_DIST * TUNE.NEAR_MISS_DIST) {
        b.whizzed = true; shake(TUNE.SHAKE_NEAR); game.sfx('whiz', { pos: vQ.copy(b.pos).addScaledVector(b.dir, along) });
      }
    }
    b.pos.addScaledVector(b.dir, t); b.travel += t; b.left -= step;
    if (victim) {
      stopBullet(b);
      if (victim.authoritative) { if (api.onHit) api.onHit(victim, { point: b.pos.clone(), dir: b.dir.clone(), damage: b.gun.damage || 1 }); }
      else neutralStopFx(b.pos, b.dir);
    } else if (w) { impactFx(w.point, w.normal, b.dir, w.collider.tag); stopBullet(b); }
    else if (b.left <= 1e-6) { // out of range: it dies in the air, with a wisp so a short-ranged gun's limit can be seen
      stopBullet(b);
      if (b.gun.range < 60) burst(3, SHAPE_PUFF, b.pos, -b.dir.x, 0.2, -b.dir.z, 0.2, 0.8, 0.6, 0.25, 0.5, 0.06, 0.1, 2.4, PAL.smoke, 0.3, 0, 3);
    }
  }

  // The shot leaves the gun: solve it, throw it off by the shooter's current spread, launch it, tell main.js.
  function discharge(shooter, aim, gun) {
    shooter.shotAt = game.time;
    solveShot(shooter, aim);
    const sp = gun.spread ? shooter.spread : 0;
    if (sp > 1e-5) { // a random direction inside a cone of half-angle sp (even over its cross-section)
      const r = Math.tan(sp * Math.sqrt(Math.random())), a = Math.random() * 6.2832;
      vE.set(-vD.z, 0, vD.x); if (vE.lengthSq() < 1e-8) vE.set(1, 0, 0); vE.normalize(); vQ.crossVectors(vD, vE);
      vD.addScaledVector(vE, r * Math.cos(a)).addScaledVector(vQ, r * Math.sin(a)).normalize();
    }
    const shot = { o: [vO.x, vO.y, vO.z], d: [vD.x, vD.y, vD.z], w: GUNS.indexOf(gun) };
    launch(vO, vD, shooter, gun);
    if (api.onShot) api.onShot(shooter, shot);
    return shot;
  }
  // Delayed guns: at most one pending shot per player.
  const fuses = [{ who: null, at: 0, aim: null }, { who: null, at: 0, aim: null }];
  const sndFuse = { pos: null };

  const api = {
    onHit: null,
    onShot: null, onFuse: null,
    fire(shooter, aim) {
      if (!shooter || !aim || !aim.origin || !aim.dir) return null;
      if (game.time < shooter.nextFireAt) {
        if (shooter === game.me) { // a fresh press (not a held trigger) during the cooldown
          if (TUNE.DRYFIRE_CLICK && game.time - lastPull > 0.12 && shooter.nextFireAt - game.time > 0.12) game.sfx('dryfire');
          lastPull = game.time;
        }
        return null;
      }
      if (shooter === game.me) lastPull = game.time;
      const gun = gunOf(shooter);
      if (gun.delay > 0) { // the hammer falls now; the shot leaves a moment later (see update)
        shooter.nextFireAt = game.time + gun.delay + gun.cooldown; shooter.fuseAt = game.time;
        const f = fuses[shooter === game.me ? 0 : 1]; f.who = shooter; f.at = game.time + gun.delay; f.aim = aim;
        if (shooter === game.me) game.sfx('fuse'); else { sndFuse.pos = shooter.pos; game.sfx('fuse', sndFuse); }
        if (api.onFuse) api.onFuse(shooter);
        return null;
      }
      shooter.nextFireAt = game.time + gun.cooldown;
      return discharge(shooter, aim, gun);
    },
    spawnRemote(shot, shooter) {
      if (!shot || !finite3(shot.o) || !finite3(shot.d)) return false;
      vO.set(shot.o[0], shot.o[1], shot.o[2]); vD.set(shot.d[0], shot.d[1], shot.d[2]);
      const l = vD.length();
      if (!(l > 1e-6) || !(l < 1e6) || Math.abs(vO.x) > 1e4 || Math.abs(vO.y) > 1e4 || Math.abs(vO.z) > 1e4) return false;
      vD.multiplyScalar(1 / l);
      if (shooter) shooter.shotAt = game.time;
      launch(vO, vD, shooter || null, shooter ? gunOf(shooter) : GUNS[0]);
      return true;
    },
    remoteFuse(shooter) { if (!shooter) return; shooter.fuseAt = game.time; sndFuse.pos = shooter.pos; game.sfx('fuse', sndFuse); },
    update(dt) {
      const cam = game.camera.position;
      for (let i = 0; i < players.length; i++) stepSpread(players[i], dt, CFG.WALK_SPEED);
      for (let i = 0; i < fuses.length; i++) { // delayed shots whose time has come
        const f = fuses[i]; if (!f.who || game.time < f.at) continue;
        const who = f.who, aim = f.aim; f.who = null; f.aim = null;
        if (who.alive !== false) discharge(who, aim, gunOf(who));
      }
      for (let i = 0; i < bullets.length; i++) {
        const b = bullets[i]; if (b.state === 0) continue;
        if (b.state === 1) { flyBullet(b, dt); b.tail = Math.max(b.tail, b.travel - b.gun.tracer.len); }
        else { // stopped: the trail catches up with the head and fades out
          b.fade += dt / TUNE.TRACER_FADE; b.tail += (b.travel - b.tail) * Math.min(1, dt * 10);
          if (b.fade >= 1) { b.state = 0; b.mesh.visible = false; b.owner = null; continue; }
          b.mat.opacity = 1 - b.fade;
        }
        const len = b.travel - b.tail;
        if (len < 0.02) { b.mesh.visible = false; continue; }
        const w = b.gun.tracer.width + TUNE.TRACER_WIDEN * cam.distanceTo(b.pos);
        b.mesh.visible = true; b.mesh.position.copy(b.pos); b.mesh.scale.set(w, w, len);
      }
      updateFlashes(dt);
      updateParticles(dt);
    },
    clear() { for (const b of bullets) if (b.state === 1) stopBullet(b); for (const f of fuses) { f.who = null; f.aim = null; } },
    // ---- optional extras ----
    bulletCount() { let n = 0; for (const b of bullets) if (b.state === 1) n++; return n; },
    solve(shooter, aim) { solveShot(shooter, aim); return { o: [vO.x, vO.y, vO.z], d: [vD.x, vD.y, vD.z] }; },
    fusing(shooter) { for (const f of fuses) if (f.who === shooter) return true; return false; },
    debugBullets() { return bullets.filter((b) => b.state === 1).map((b) => ({ pos: b.pos.toArray(), dir: b.dir.toArray(), org: b.org.toArray(), vel: b.vel.toArray(), t: b.t, travel: b.travel, gun: GUNS.indexOf(b.gun), mine: b.owner === game.me })); },
    blocked(shooter, aim) { return !!(shooter && aim && aim.origin && aim.dir) && shotBlocked(shooter, aim); },
    TUNE,
  };
  let lastPull = -99;
  return api;
}
