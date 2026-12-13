import type { BoxCollider } from './types.js';
import { MAP } from './mapConfig.js';

/**
 * Deterministic axis-separated AABB collision + raycast math.
 * Shared verbatim by the offline client simulation and the authoritative server,
 * so movement, line-of-sight and hit resolution can never diverge between modes.
 */
export interface BodyState { x: number; y: number; z: number; vy: number; grounded: boolean; }

export function collidesAt(
  colliders: readonly BoxCollider[], x: number, z: number, y: number,
  radius: number, height: number,
): boolean {
  if (x < MAP.bounds.minX + radius || x > MAP.bounds.maxX - radius ||
      z < MAP.bounds.minZ + radius || z > MAP.bounds.maxZ - radius) return true;
  for (const c of colliders) {
    if (c.solid === false) continue;
    if (y >= c.y1 || y + height <= c.y0) continue;
    const hw = c.w / 2 + radius, hd = c.d / 2 + radius;
    if (Math.abs(x - c.x) < hw && Math.abs(z - c.z) < hd) return true;
  }
  return false;
}

/** Move axis-by-axis with a fixed sub-step so tunnelling cannot occur at sprint speed. */
export function moveBody(
  colliders: readonly BoxCollider[], body: BodyState,
  dx: number, dz: number, radius: number, height: number,
  gravity = -20, dt = 0.016,
): BodyState {
  body.vy += gravity * dt;
  if (body.vy < -28) body.vy = -28;

  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dz)) / 0.18));
  const sx = dx / steps, sz = dz / steps;
  for (let i = 0; i < steps; i++) {
    if (!collidesAt(colliders, body.x + sx, body.z, body.y, radius, height)) body.x += sx;
    if (!collidesAt(colliders, body.x, body.z + sz, body.y, radius, height)) body.z += sz;
  }

  let dy = body.vy * dt;
  body.grounded = false;
  if (dy < 0) {
    const floorY = 0;
    if (body.y + dy <= floorY) { body.y = floorY; body.vy = 0; body.grounded = true; }
    else {
      let top = floorY;
      for (const c of colliders) {
        if (c.solid === false) continue;
        if (c.y1 <= body.y + 0.01 && c.y1 > top &&
            Math.abs(body.x - c.x) < c.w / 2 + radius * 0.6 &&
            Math.abs(body.z - c.z) < c.d / 2 + radius * 0.6) top = c.y1;
      }
      const realTop = top;
      if (body.y + dy <= realTop) { body.y = realTop; body.vy = 0; body.grounded = true; }
      else body.y += dy;
    }
  } else if (dy > 0) {
    let blocked = false;
    for (const c of colliders) {
      if (c.solid === false) continue;
      if (c.y0 >= body.y + height && c.y0 < body.y + height + dy + 0.05 &&
          Math.abs(body.x - c.x) < c.w / 2 + radius &&
          Math.abs(body.z - c.z) < c.d / 2 + radius) { blocked = true; break; }
    }
    if (blocked) { body.vy = 0; } else body.y += Math.min(dy, 0.6);
  }
  return body;
}

export interface RayHit { distance: number; x: number; y: number; z: number; colliderId: string | null; }

/** Ray vs AABB slab test against every collider. Returns nearest solid hit, or null. */
export function raycastWorld(
  colliders: readonly BoxCollider[],
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  maxDist: number,
): RayHit | null {
  let best: RayHit | null = null;
  for (const c of colliders) {
    if (c.solid === false) continue;
    const minX = c.x - c.w / 2, maxX = c.x + c.w / 2;
    const minZ = c.z - c.d / 2, maxZ = c.z + c.d / 2;
    const minY = c.y0, maxY = c.y1;
    let tmin = 0, tmax = maxDist;
    if (Math.abs(dx) < 1e-8) { if (ox < minX || ox > maxX) continue; }
    else { let t1 = (minX - ox) / dx, t2 = (maxX - ox) / dx; if (t1 > t2) [t1, t2] = [t2, t1]; tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2); if (tmin > tmax) continue; }
    if (Math.abs(dz) < 1e-8) { if (oz < minZ || oz > maxZ) continue; }
    else { let t1 = (minZ - oz) / dz, t2 = (maxZ - oz) / dz; if (t1 > t2) [t1, t2] = [t2, t1]; tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2); if (tmin > tmax) continue; }
    if (Math.abs(dy) < 1e-8) { if (oy < minY || oy > maxY) continue; }
    else { let t1 = (minY - oy) / dy, t2 = (maxY - oy) / dy; if (t1 > t2) [t1, t2] = [t2, t1]; tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2); if (tmin > tmax) continue; }
    if (best === null || tmin < best.distance) {
      best = { distance: tmin, x: ox + dx * tmin, y: oy + dy * tmin, z: oz + dz * tmin, colliderId: c.id };
    }
  }
  if (dy < -1e-8) { const t = -oy / dy; if (t >= 0 && t <= maxDist && (best === null || t < best.distance)) best = { distance: t, x: ox + dx * t, y: 0, z: oz + dz * t, colliderId: 'floor' }; }
  if (dy > 1e-8) { const t = (MAP.height - oy) / dy; if (t >= 0 && t <= maxDist && (best === null || t < best.distance)) best = { distance: t, x: ox + dx * t, y: MAP.height, z: oz + dz * t, colliderId: 'ceiling' }; }
  return best;
}

/** Does a straight segment pass through any solid collider between the two points? */
export function hasLineOfSight(
  colliders: readonly BoxCollider[],
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
): boolean {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (dist < 0.001) return true;
  const hit = raycastWorld(colliders, ax, ay, az, dx / dist, dy / dist, dz / dist, dist - 0.05);
  return hit === null;
}

/** Ray vs vertical capsule (player body): returns distance along ray or null. headshot = top 22%. */
export function raycastCapsule(
  ox: number, oy: number, oz: number, dx: number, dy: number, dz: number,
  cx: number, cz: number, baseY: number, height: number, radius: number, maxDist: number,
): { distance: number; headshot: boolean } | null {
  const fx = ox - cx, fz = oz - cz;
  const a = dx * dx + dz * dz;
  let t = Infinity;
  if (a > 1e-8) {
    const b = 2 * (fx * dx + fz * dz);
    const c = fx * fx + fz * fz - radius * radius;
    const disc = b * b - 4 * a * c;
    if (disc >= 0) t = (-b - Math.sqrt(disc)) / (2 * a);
  } else if (Math.abs(fx) > radius || Math.abs(fz) > radius) {
    return null;
  }
  if (!Number.isFinite(t) || t < 0 || t > maxDist) {
    if (Math.abs(fx) <= radius && Math.abs(fz) <= radius) t = 0.2; else return null;
  }
  const hitY = oy + dy * t;
  if (hitY < baseY - 0.05 || hitY > baseY + height + 0.05) return null;
  return { distance: t, headshot: hitY > baseY + height * 0.78 };
}
