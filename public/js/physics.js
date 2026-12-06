// Collision primitives shared by movement, camera, bullets and the bot.
// Players are upright cylinders with their feet at pos. A box relates to a cylinder in exactly one of three ways,
// by height alone, so the horizontal and vertical tests can never disagree:
//   its top is at or below the feet (+0.05 m of step)  -> something to stand on   (groundBelow)
//   its underside is at or above the top of the head    -> a ceiling               (ceilingAbove)
//   otherwise                                           -> a wall                  (resolveCylinder / moveCylinder)
// A collider is an axis-aligned box: { min: Vector3, max: Vector3, tag: string, noBlock?: true, noRay?: true }
//   noBlock: rays hit it but players walk over/through it (the ground, low boardwalks)
//   noRay:   players are blocked but rays pass (invisible map boundary)
import * as THREE from 'three';
import { CFG } from './config.js';

// The two ray queries below are written out axis by axis on purpose. They run thousands of times a frame (the
// camera sweeps, the aim checks, every bullet), and indexing the vectors by a computed name (v[axis]) made the
// engine box every number it read: tens of kilobytes of garbage per frame.

// Nearest hit of a ray against the colliders. o, d: Vector3 (d unit length). Returns
// { t, point: Vector3, normal: Vector3, collider } or null. Boxes that contain the origin are ignored.
// Optional `out`: a hit object from makeHit() to fill and return instead of making a new one (for per-frame callers).
export const makeHit = () => ({ t: 0, point: new THREE.Vector3(), normal: new THREE.Vector3(), collider: null });
export function raycast(colliders, o, d, maxDist = 1e9, out = null) {
  const ox = o.x, oy = o.y, oz = o.z, dx = d.x, dy = d.y, dz = d.z;
  const px = Math.abs(dx) < 1e-9, py = Math.abs(dy) < 1e-9, pz = Math.abs(dz) < 1e-9; // parallel to that pair of faces
  const ix = px ? 0 : 1 / dx, iy = py ? 0 : 1 / dy, iz = pz ? 0 : 1 / dz;
  let best = maxDist, hit = null, hitAxis = 0, hitSign = 0;
  for (let i = 0; i < colliders.length; i++) {
    const c = colliders[i];
    if (c.noRay) continue;
    const mn = c.min, mx = c.max;
    let t0 = 0, t1 = best, axis = -1, sign = 0;
    if (px) { if (ox < mn.x || ox > mx.x) continue; }
    else {
      let ta = (mn.x - ox) * ix, tb = (mx.x - ox) * ix, sg = -1;
      if (ta > tb) { const q = ta; ta = tb; tb = q; sg = 1; }
      if (ta > t0) { t0 = ta; axis = 0; sign = sg; }
      if (tb < t1) t1 = tb;
      if (t0 > t1) continue;
    }
    if (py) { if (oy < mn.y || oy > mx.y) continue; }
    else {
      let ta = (mn.y - oy) * iy, tb = (mx.y - oy) * iy, sg = -1;
      if (ta > tb) { const q = ta; ta = tb; tb = q; sg = 1; }
      if (ta > t0) { t0 = ta; axis = 1; sign = sg; }
      if (tb < t1) t1 = tb;
      if (t0 > t1) continue;
    }
    if (pz) { if (oz < mn.z || oz > mx.z) continue; }
    else {
      let ta = (mn.z - oz) * iz, tb = (mx.z - oz) * iz, sg = -1;
      if (ta > tb) { const q = ta; ta = tb; tb = q; sg = 1; }
      if (ta > t0) { t0 = ta; axis = 2; sign = sg; }
      if (tb < t1) t1 = tb;
      if (t0 > t1) continue;
    }
    if (axis < 0) continue; // the origin is inside this box
    best = t0; hit = c; hitAxis = axis; hitSign = sign;
  }
  if (!hit) return null;
  const h = out || makeHit();
  h.t = best; h.point.set(ox + dx * best, oy + dy * best, oz + dz * best); h.collider = hit;
  h.normal.set(hitAxis === 0 ? hitSign : 0, hitAxis === 1 ? hitSign : 0, hitAxis === 2 ? hitSign : 0);
  return h;
}

// Push an upright cylinder (feet at pos) out of every blocking box. Mutates pos (x and z only).
// Boxes whose top is within 0.05 m of the feet (the ground, thresholds) or that start above the head
// (lintels, ceilings) do not block.
export function resolveCylinder(colliders, pos, radius = CFG.PLAYER_RADIUS, height = CFG.PLAYER_HEIGHT) {
  for (let pass = 0; pass < 8; pass++) {
    let moved = false;
    for (let i = 0; i < colliders.length; i++) {
      const c = colliders[i];
      if (c.noBlock || c.max.y <= pos.y + 0.05 || c.min.y >= pos.y + height) continue;
      const cx = Math.max(c.min.x, Math.min(pos.x, c.max.x)), cz = Math.max(c.min.z, Math.min(pos.z, c.max.z));
      const dx = pos.x - cx, dz = pos.z - cz, d2 = dx * dx + dz * dz;
      if (d2 >= radius * radius) continue;
      if (d2 > 1e-10) { const dist = Math.sqrt(d2), push = radius - dist + 1e-6; pos.x += dx / dist * push; pos.z += dz / dist * push; }
      else { // centre is inside the box: leave by the nearest face
        const l = pos.x - c.min.x, r = c.max.x - pos.x, n = pos.z - c.min.z, f = c.max.z - pos.z, m = Math.min(l, r, n, f);
        if (m === l) pos.x = c.min.x - radius; else if (m === r) pos.x = c.max.x + radius; else if (m === n) pos.z = c.min.z - radius; else pos.z = c.max.z + radius;
      }
      moved = true;
    }
    if (!moved) break;
  }
  return pos;
}

// True when the cylinder overlaps a blocking box by more than `slack` (same rules as resolveCylinder).
export function cylinderOverlaps(colliders, pos, radius = CFG.PLAYER_RADIUS, height = CFG.PLAYER_HEIGHT, slack = 1e-4) {
  const rr = (radius - slack) * (radius - slack);
  for (let i = 0; i < colliders.length; i++) {
    const c = colliders[i];
    if (c.noBlock || c.max.y <= pos.y + 0.05 || c.min.y >= pos.y + height) continue;
    const dx = pos.x - Math.max(c.min.x, Math.min(pos.x, c.max.x)), dz = pos.z - Math.max(c.min.z, Math.min(pos.z, c.max.z));
    if (dx * dx + dz * dz < rr) return true;
  }
  return false;
}

// Move a cylinder by (dx, dz), sliding along whatever it meets. Mutates and returns pos.
// The move is cut into steps shorter than 0.4 of the radius, each followed by a push-out, so the centre can
// never get past a wall however thin it is or however long the move (a dash frame covers 0.85 m). If a step
// cannot be resolved cleanly (a wedge between boxes) it is undone, so the cylinder never ends inside a box.
export function moveCylinder(colliders, pos, dx, dz, radius = CFG.PLAYER_RADIUS, height = CFG.PLAYER_HEIGHT) {
  if (cylinderOverlaps(colliders, pos, radius, height)) resolveCylinder(colliders, pos, radius, height); // bad start (spawn, teleport)
  const len = Math.hypot(dx, dz);
  if (len < 1e-9) return pos;
  const maxStep = radius * 0.4, n = Math.max(1, Math.ceil(len / maxStep)), sx = dx / n, sz = dz / n, step = len / n;
  for (let i = 0; i < n; i++) {
    const px = pos.x, pz = pos.z;
    pos.x += sx; pos.z += sz;
    resolveCylinder(colliders, pos, radius, height);
    const mx = pos.x - px, mz = pos.z - pz;
    // A push-out never needs to move further than the step that caused it (plus a little for corners).
    if (mx * mx + mz * mz > step * step * 6.25 || cylinderOverlaps(colliders, pos, radius, height)) { pos.x = px; pos.z = pz; break; }
  }
  return pos;
}

// The height the cylinder at pos stands on or would land on: the top of the highest blocking box under its
// footprint whose top is no higher than the feet plus `step`; 0 (the dirt) when there is none. The footprint is a
// centimetre smaller than the body, so a wall the cylinder is merely touching never counts as a ledge, and at the
// moment support is lost at an edge the body is already clear of the box's side (no sideways pop).
export function groundBelow(colliders, pos, radius = CFG.PLAYER_RADIUS, step = 0.05) {
  const r = radius - 0.01, rr = r * r, top = pos.y + step;
  let g = 0;
  for (let i = 0; i < colliders.length; i++) {
    const c = colliders[i];
    if (c.noBlock || c.max.y <= g || c.max.y > top) continue;
    const dx = pos.x - Math.max(c.min.x, Math.min(pos.x, c.max.x)), dz = pos.z - Math.max(c.min.z, Math.min(pos.z, c.max.z));
    if (dx * dx + dz * dz < rr) g = c.max.y;
  }
  return g;
}

// The underside of the lowest box over the cylinder's head (lintels, the roof slab), or Infinity.
export function ceilingAbove(colliders, pos, radius = CFG.PLAYER_RADIUS, height = CFG.PLAYER_HEIGHT) {
  const r = radius - 0.01, rr = r * r, head = pos.y + height - 1e-3;
  let best = Infinity;
  for (let i = 0; i < colliders.length; i++) {
    const c = colliders[i];
    if (c.noBlock || c.noRay || c.min.y < head || c.min.y >= best) continue;
    const dx = pos.x - Math.max(c.min.x, Math.min(pos.x, c.max.x)), dz = pos.z - Math.max(c.min.z, Math.min(pos.z, c.max.z));
    if (dx * dx + dz * dz < rr) best = c.min.y;
  }
  return best;
}

// One step of vertical motion for a player-like object { pos, vy, grounded }: stands, walks off edges, rises under
// `gravity` until a ceiling stops it, falls and lands on the ground or on top of a box. Mutates p. Returns the
// speed (m/s, > 0) it landed with on the step it lands, otherwise 0. Call it before the horizontal move of the
// same frame. To jump, set p.vy > 0 and p.grounded = false first.
export function stepVertical(colliders, p, dt, gravity = CFG.GRAVITY, radius = CFG.PLAYER_RADIUS, height = CFG.PLAYER_HEIGHT) {
  const pos = p.pos;
  if (p.grounded) {
    const g = groundBelow(colliders, pos, radius);
    if (pos.y - g <= 0.02) { pos.y = g; p.vy = 0; return 0; }
    p.grounded = false; p.vy = 0;                       // walked off an edge
  }
  const v0 = p.vy, v1 = v0 - gravity * dt;
  let y = pos.y + (v0 + v1) * 0.5 * dt;
  p.vy = v1;
  if (y > pos.y) {
    const c = ceilingAbove(colliders, pos, radius, height);
    if (y + height > c) { y = Math.max(pos.y, c - height - 1e-4); if (p.vy > 0) p.vy = 0; }   // bumped the head
  }
  if (p.vy <= 0) {
    const g = groundBelow(colliders, pos, radius);
    if (y <= g) { const speed = -v1; pos.y = g; p.vy = 0; p.grounded = true; return speed > 1e-3 ? speed : 1e-3; }
  }
  pos.y = y;
  return 0;
}

// Sweep an axis-aligned cube of half-size `half`, centred on o, along unit d for up to maxDist. Returns how far it
// can travel before touching a collider (maxDist if nothing is in the way, 0 if it starts overlapping one).
// With half = 0 it is a plain ray-distance query. Allocation-free; used by the camera. Skips noRay boxes.
export function sweepBox(colliders, o, d, maxDist, half = 0) {
  const ox = o.x, oy = o.y, oz = o.z, dx = d.x, dy = d.y, dz = d.z;
  const px = Math.abs(dx) < 1e-9, py = Math.abs(dy) < 1e-9, pz = Math.abs(dz) < 1e-9;
  const ix = px ? 0 : 1 / dx, iy = py ? 0 : 1 / dy, iz = pz ? 0 : 1 / dz;
  let best = maxDist;
  for (let i = 0; i < colliders.length; i++) {
    const c = colliders[i];
    if (c.noRay) continue;
    const mn = c.min, mx = c.max;
    let t0 = 0, t1 = best;
    if (px) { if (ox <= mn.x - half || ox >= mx.x + half) continue; }
    else {
      let ta = (mn.x - half - ox) * ix, tb = (mx.x + half - ox) * ix;
      if (ta > tb) { const q = ta; ta = tb; tb = q; }
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
      if (t0 >= t1) continue;
    }
    if (py) { if (oy <= mn.y - half || oy >= mx.y + half) continue; }
    else {
      let ta = (mn.y - half - oy) * iy, tb = (mx.y + half - oy) * iy;
      if (ta > tb) { const q = ta; ta = tb; tb = q; }
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
      if (t0 >= t1) continue;
    }
    if (pz) { if (oz <= mn.z - half || oz >= mx.z + half) continue; }
    else {
      let ta = (mn.z - half - oz) * iz, tb = (mx.z + half - oz) * iz;
      if (ta > tb) { const q = ta; ta = tb; tb = q; }
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
      if (t0 >= t1) continue;
    }
    best = t0;
  }
  return best;
}

// Distance along a ray (o, unit d, up to maxDist) at which it enters a player's hit cylinder, or null.
export function rayHitsPlayer(o, d, maxDist, p, radius = CFG.HIT_RADIUS, height = CFG.PLAYER_HEIGHT) {
  const ox = o.x - p.pos.x, oz = o.z - p.pos.z, y0 = p.pos.y, y1 = p.pos.y + height;
  const a = d.x * d.x + d.z * d.z, b = ox * d.x + oz * d.z, c = ox * ox + oz * oz - radius * radius;
  let t = null;
  if (a > 1e-12) {
    const disc = b * b - a * c;
    if (disc >= 0) {
      const s = Math.sqrt(disc), tIn = Math.max(0, (-b - s) / a), tOut = (-b + s) / a;
      if (tOut >= 0 && tIn <= maxDist) {
        const y = o.y + d.y * tIn;
        if (y >= y0 && y <= y1) t = tIn;
        else if (Math.abs(d.y) > 1e-9) { // came in through the top or bottom cap
          const tc = ((y > y1 ? y1 : y0) - o.y) / d.y;
          if (tc >= tIn && tc <= tOut && tc <= maxDist) t = tc;
        }
      }
    }
  } else if (c <= 0 && Math.abs(d.y) > 1e-9) {
    const tc = ((d.y < 0 ? y1 : y0) - o.y) / d.y;
    if (tc >= 0 && tc <= maxDist) t = tc;
  }
  return t;
}
