import type { WeaponDef, WeaponId } from './types.js';

/**
 * Canonical weapon balance data (single source of truth).
 * The game server validates fire-rate / magazine / reload against these values;
 * clients never decide damage — in online play the server recomputes hits.
 * No weapon has a paid damage advantage: cosmetics only change viewmodel tint.
 */
export const WEAPONS: Record<WeaponId, WeaponDef> = {
  'AR-01': {
    id: 'AR-01', name: 'AR-01 "LANCE"', role: 'Assault Rifle', slot: 'primary',
    automatic: true, pellets: 1, fireRate: 600, damage: 34, headshotMultiplier: 2.0,
    reloadTime: 2.1, magazine: 30, reserveAmmo: 120,
    spreadHip: 1.6, spreadAds: 0.35, recoilPitch: 0.55, bloomPerShot: 0.16,
    adsZoom: 1.6, moveSpeedFactor: 0.96, effectiveRange: 28, maxRange: 70, falloffMinFactor: 0.45,
    range: 120, reloadSound: 'AR-01 reload', soundProfile: 'rifle',
    description: 'Medium-range automatic rifle. Controlled recoil, reliable at every lane on BLACKSITE.',
  },
  'SMG-02': {
    id: 'SMG-02', name: 'SMG-02 "HAVOC"', role: 'Submachine Gun', slot: 'primary',
    automatic: true, pellets: 1, fireRate: 900, damage: 19, headshotMultiplier: 1.8,
    reloadTime: 1.7, magazine: 40, reserveAmmo: 160,
    spreadHip: 2.4, spreadAds: 0.9, recoilPitch: 0.42, bloomPerShot: 0.22,
    adsZoom: 1.35, moveSpeedFactor: 1.04, effectiveRange: 12, maxRange: 35, falloffMinFactor: 0.35,
    range: 90, reloadSound: 'SMG-02 reload', soundProfile: 'smg',
    description: 'Fast close-range smg. Very high fire rate, punishing recoil when sprayed from the hip.',
  },
  'DMR-03': {
    id: 'DMR-03', name: 'DMR-03 "NEEDLE"', role: 'Designated Marksman Rifle', slot: 'primary',
    automatic: false, pellets: 1, fireRate: 180, damage: 62, headshotMultiplier: 2.2,
    reloadTime: 2.4, magazine: 15, reserveAmmo: 60,
    spreadHip: 3.2, spreadAds: 0.08, recoilPitch: 1.15, bloomPerShot: 0.5,
    adsZoom: 2.6, moveSpeedFactor: 0.92, effectiveRange: 45, maxRange: 110, falloffMinFactor: 0.6,
    range: 160, reloadSound: 'DMR-03 reload', soundProfile: 'dmr',
    description: 'Semi-automatic precision rifle. Two well-placed shots win long-lane duels.',
  },
  'SR-04': {
    id: 'SR-04', name: 'SR-04 "LONGARM"', role: 'Precision Sniper Rifle', slot: 'primary',
    automatic: false, pellets: 1, fireRate: 45, damage: 110, headshotMultiplier: 2.0,
    reloadTime: 3.0, magazine: 5, reserveAmmo: 25,
    spreadHip: 5.0, spreadAds: 0.01, recoilPitch: 2.6, bloomPerShot: 0.9,
    adsZoom: 5.0, moveSpeedFactor: 0.85, effectiveRange: 60, maxRange: 180, falloffMinFactor: 0.8,
    range: 220, reloadSound: 'SR-04 reload', soundProfile: 'sniper',
    description: 'Slow, decisive sniper rifle. One body shot drops an opponent; a miss leaves you exposed.',
  },
  'SG-05': {
    id: 'SG-05', name: 'SG-05 "BREACHER"', role: 'Combat Shotgun', slot: 'primary',
    automatic: false, pellets: 8, fireRate: 75, damage: 13, headshotMultiplier: 1.4,
    reloadTime: 2.8, magazine: 6, reserveAmmo: 30,
    spreadHip: 3.4, spreadAds: 2.2, recoilPitch: 1.8, bloomPerShot: 0.7,
    adsZoom: 1.3, moveSpeedFactor: 0.94, effectiveRange: 9, maxRange: 26, falloffMinFactor: 0.25,
    range: 60, reloadSound: 'SG-05 reload', soundProfile: 'shotgun',
    description: 'Pump-action shotgun firing 8 pellets. Devastating inside a room, harmless across the reactor hall.',
  },
  'P-01': {
    id: 'P-01', name: 'P-01 "SIDEARM"', role: 'Pistol', slot: 'secondary',
    automatic: false, pellets: 1, fireRate: 400, damage: 26, headshotMultiplier: 1.9,
    reloadTime: 1.5, magazine: 12, reserveAmmo: 48,
    spreadHip: 1.8, spreadAds: 0.5, recoilPitch: 0.7, bloomPerShot: 0.25,
    adsZoom: 1.3, moveSpeedFactor: 1.0, effectiveRange: 16, maxRange: 50, falloffMinFactor: 0.4,
    range: 100, reloadSound: 'P-01 reload', soundProfile: 'pistol',
    description: 'Reliable semi-automatic sidearm. Decent damage, fast swaps, zero excuses.',
  },
};

export const PRIMARY_WEAPONS: WeaponId[] = ['AR-01', 'SMG-02', 'DMR-03', 'SR-04', 'SG-05'];
export const SECONDARY_WEAPONS: WeaponId[] = ['P-01'];

export function weaponById(id: WeaponId): WeaponDef { return WEAPONS[id]; }

/** Seconds between shots — used by both client pacing and server fire-rate validation. */
export function shotIntervalSeconds(w: WeaponDef): number { return 60 / w.fireRate; }

/** Damage after range falloff (deterministic, shared by client practice sim and server). */
export function falloffDamage(w: WeaponDef, distance: number): number {
  if (distance <= w.effectiveRange) return w.damage;
  if (distance >= w.maxRange) return w.damage * w.falloffMinFactor;
  const t = (distance - w.effectiveRange) / (w.maxRange - w.effectiveRange);
  return w.damage * (1 - t * (1 - w.falloffMinFactor));
}
