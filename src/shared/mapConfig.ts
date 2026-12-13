import type {
  BoxCollider, SpawnPoint, ObjectiveSite, InteractiveDoor, DynamicCover,
  BreachPoint, SensorZone, PowerTerminal, WaypointNode, WaypointEdge,
} from './types.js';

/**
 * BLACKSITE — original underground military research facility.
 * 72m (X) x 64m (Z) x 8m (height). Three tactical lanes (North / Central-Reactor / South),
 * two objective sites (Alpha NE, Bravo SE), west Attacker spawn, east Defender spawn.
 * Every collider below is rendered by the client map builder AND used by physics /
 * server validation, so visuals and collision can never drift apart.
 *
 * Coordinate system: X east+, Z south+, metres. Attackers spawn west (-X).
 */
export const MAP = {
  name: 'BLACKSITE',
  widthX: 72,
  lengthZ: 64,
  height: 8,
  bounds: { minX: -36, maxX: 36, minZ: -32, maxZ: 32 },
} as const;

const W = (id: string, x: number, z: number, w: number, d: number, h = 8, material: BoxCollider['material'] = 'concrete'): BoxCollider =>
  ({ id, x, z, w, d, y0: 0, y1: h, material, solid: true });

const Crate = (id: string, x: number, z: number, s = 1.6, h = 1.6): BoxCollider =>
  W(id, x, z, s, s, h, 'crate');

/** Static solid geometry. Doors, breach panels and dynamic cover are dynamic and live in the interactive lists. */
export const STATIC_COLLIDERS: BoxCollider[] = [
  // ---- Perimeter ----
  W('perim_north', 0, -32.5, 74, 1), W('perim_south', 0, 32.5, 74, 1),
  W('perim_west', -36.5, 0, 1, 66), W('perim_east', 36.5, 0, 1, 66),

  // ---- Security Corridor wall (x=-18) with three 4m openings (N lane z=-18, Central z=0 door, S lane z=18) ----
  W('seccorr_a', -18, -26, 1, 12), W('seccorr_b', -18, -9.5, 1, 13),
  W('seccorr_c', -18, 9.5, 1, 13), W('seccorr_d', -18, 26, 1, 12),
  // lintels above the two open archways (visual height cue; not solid below 3.2m handled by y0)
  { id: 'seccorr_lintel_n', x: -18, z: -18, w: 1, d: 4, y0: 3.4, y1: 8, material: 'metal', solid: true },
  { id: 'seccorr_lintel_s', x: -18, z: 18, w: 1, d: 4, y0: 3.4, y1: 8, material: 'metal', solid: true },

  // ---- Attacker spawn lobby divider (x=-27) with central gap ----
  W('atk_divider_n', -27, -19, 1, 26), W('atk_divider_s', -27, 19, 1, 26),

  // ---- Central Reactor Hall enclosure (square -8..8) with a 4m opening mid-way on every side ----
  W('reactor_n_w', -5, -8, 6, 1), W('reactor_n_e', 5, -8, 6, 1),
  W('reactor_s_w', -5, 8, 6, 1), W('reactor_s_e', 5, 8, 6, 1),
  W('reactor_w_n', -8, -5, 1, 6), W('reactor_w_s', -8, 5, 1, 6),
  W('reactor_e_n', 8, -5, 1, 6), W('reactor_e_s', 8, 5, 1, 6),
  // Reactor core itself (rendered as a cylinder; AABB approximates it conservatively)
  { id: 'reactor_core', x: 0, z: 0, w: 5, d: 5, y0: 0, y1: 5.2, material: 'reactor', solid: true },

  // ---- Research Wing (NW-of-east room, x -2..12, z -28..-14) ----
  W('research_west', -2, -21, 1, 14), W('research_north', 5, -28, 14, 1),
  W('research_south_w', 0.5, -14, 5, 1), W('research_south_e', 9.5, -14, 5, 1), // door gap x 3..6

  // ---- Lower Control Room (x -6..10, z 14..28) ----
  W('control_west', -6, 21, 1, 14), W('control_south', 2, 28, 16, 1),
  W('control_north_w', -3.5, 14, 5, 1), W('control_north_e', 7.5, 14, 5, 1), // door gap x -1..2

  // ---- Objective Alpha room (x 12..32, z -28..-10) ----
  W('alpha_west_a', 12, -25.5, 1, 5), W('alpha_west_b', 12, -14.5, 1, 9), // gap z -19..-17 handled by DOORS? west entry is the sliding door below
  W('alpha_north', 22, -28, 20, 1),
  W('alpha_south_w', 16, -10, 8, 1), W('alpha_south_e', 28, -10, 8, 1), // south entry gap x 20..24
  // Bravo room mirror (x 12..32, z 10..28)
  W('bravo_west_a', 12, 25.5, 1, 5), W('bravo_west_b', 12, 14.5, 1, 9),
  W('bravo_south', 22, 28, 20, 1),
  W('bravo_north_w', 16, 10, 8, 1), W('bravo_north_e', 28, 10, 8, 1), // north entry gap x 20..24

  // ---- Defender spawn lobby wall (x=30) with central gap ----
  W('def_wall_n', 30, -20, 1, 24), W('def_wall_s', 30, 20, 1, 24),

  // ---- North lane divider stub (creates an L sightline, not a full block) ----
  W('lane_n_stub', -12, -24, 10, 1, 3.2, 'metal'),
  W('lane_s_stub', -12, 24, 10, 1, 3.2, 'metal'),

  // ---- Pillars around reactor hall ----
  W('pillar_nw', -13, -13, 1.6, 1.6, 8, 'metal'), W('pillar_ne', 13, -13, 1.6, 1.6, 8, 'metal'),
  W('pillar_sw', -13, 13, 1.6, 1.6, 8, 'metal'), W('pillar_se', 13, 13, 1.6, 1.6, 8, 'metal'),

  // ---- Cover: crates, machinery, barriers (heights tuned for crouch/stand play) ----
  Crate('crate_atk1', -29, -8, 1.8, 1.3), Crate('crate_atk2', -29, -6.1, 1.8, 2.2), Crate('crate_atk3', -31, 7, 1.8, 1.3),
  Crate('crate_sec_n1', -20.5, -16, 1.6, 1.3), Crate('crate_sec_n2', -15.5, -20.5, 1.6, 1.3),
  Crate('crate_sec_s1', -20.5, 20.5, 1.6, 1.3), Crate('crate_sec_s2', -15.5, 16.5, 1.6, 1.3),
  Crate('crate_reactor_n', -4, -11.5, 1.8, 1.3), Crate('crate_reactor_s', 4, 11.5, 1.8, 1.3),
  Crate('crate_reactor_w', -11.5, 3, 1.8, 1.3), Crate('crate_reactor_e', 11.5, -3, 1.8, 1.3),
  W('mach_north1', -10, -19, 3.2, 1.4, 2.0, 'machine'), W('mach_north2', -11, -26, 2.4, 1.4, 2.4, 'machine'),
  W('mach_south1', -10, 19, 3.2, 1.4, 2.0, 'machine'), W('mach_south2', -11, 26, 2.4, 1.4, 2.4, 'machine'),
  W('mach_research1', 3, -22, 2.6, 1.2, 1.9, 'machine'), W('mach_research2', 8, -25.5, 2.2, 1.2, 1.6, 'machine'),
  W('mach_control1', 4, 20, 3.4, 1.2, 1.8, 'machine'), W('mach_control2', -3, 24.5, 2.2, 1.2, 1.6, 'machine'),
  Crate('crate_alpha1', 20, -16, 1.8, 1.3), Crate('crate_alpha2', 24, -23, 1.8, 1.3), Crate('crate_alpha3', 29, -14, 1.8, 2.2),
  Crate('crate_bravo1', 20, 16, 1.8, 1.3), Crate('crate_bravo2', 24, 23, 1.8, 1.3), Crate('crate_bravo3', 29, 14, 1.8, 2.2),
  Crate('crate_def1', 34.5, -9, 1.8, 1.3), Crate('crate_def2', 34.5, 9, 1.8, 1.3),
  W('barrier_mid_n', 0, -19, 5, 0.8, 1.25, 'metal'), W('barrier_mid_s', 0, 19, 5, 0.8, 1.25, 'metal'),
  W('barrier_east_lane', 18, 0, 0.8, 5, 1.25, 'metal'),
  // Maintenance tunnel props (south lane low machinery)
  W('maint_1', -24, 27.5, 4, 1.6, 2.2, 'machine'), W('maint_2', -2, 27.5, 4, 1.6, 2.2, 'machine'),
  W('maint_3', -14, -27.5, 4, 1.6, 2.2, 'machine'),
];

/** Sliding security doors — powered by terminals, breachable (security door only), server-synced. */
export const DOORS: InteractiveDoor[] = [
  { id: 'door_security', label: 'Security Corridor Door', x: -18, z: 0, w: 1, d: 4, h: 3.4 },
  { id: 'door_alpha', label: 'Alpha West Door', x: 12, z: -18, w: 1, d: 4, h: 3.4 },
  { id: 'door_bravo', label: 'Bravo West Door', x: 12, z: 18, w: 1, d: 4, h: 3.4 },
];

/** Breach panels — solid wall segments destroyed by the Breacher ability (loud, telegraphed). */
export const BREACH_POINTS: BreachPoint[] = [
  { id: 'breach_alpha', label: 'Alpha Breach Panel', x: 12, z: -25.5, w: 1, d: 5, h: 3.2 },
  { id: 'breach_bravo', label: 'Bravo Breach Panel', x: 12, z: 25.5, w: 1, d: 5, h: 3.2 },
];

/** NOTE: breach panels would duplicate alpha_west_a / bravo_west_a — builder skips static colliders with the same footprint. */
export const DYNAMIC_COVER: DynamicCover[] = [
  { id: 'cover_north', label: 'North Lane Barrier', x: 17, z: -12, w: 6, d: 0.8, raisedHeight: 1.5 },
  { id: 'cover_south', label: 'South Lane Barrier', x: 17, z: 12, w: 6, d: 0.8, raisedHeight: 1.5 },
];

/** Power terminals — the Live Terrain Warfare interaction points. */
export const POWER_TERMINALS: PowerTerminal[] = [
  { id: 'term_security', label: 'Security Door Terminal', x: -20.5, z: 2.6, controls: 'door_security', hint: 'Toggle Security Corridor door' },
  { id: 'term_alpha', label: 'Alpha Door Terminal', x: 9.5, z: -16.5, controls: 'door_alpha', hint: 'Toggle Alpha West door' },
  { id: 'term_bravo', label: 'Bravo Door Terminal', x: 9.5, z: 16.5, controls: 'door_bravo', hint: 'Toggle Bravo West door' },
  { id: 'term_lights', label: 'Facility Lighting Terminal', x: -6, z: 17, controls: 'lights', hint: 'Toggle facility lights (affects visibility & sensors)' },
  { id: 'term_cover_n', label: 'North Barrier Terminal', x: 13.5, z: -10.5, controls: 'cover_north', hint: 'Raise / lower North Lane barrier' },
  { id: 'term_cover_s', label: 'South Barrier Terminal', x: 13.5, z: 10.5, controls: 'cover_south', hint: 'Raise / lower South Lane barrier' },
];

export const SENSOR_ZONES: SensorZone[] = [
  { id: 'sensor_northlane', label: 'North Lane Sensor', x: -15, z: -18, radius: 6 },
  { id: 'sensor_reactor', label: 'Reactor Hall Sensor', x: 0, z: 0, radius: 7 },
  { id: 'sensor_southlane', label: 'South Lane Sensor', x: -15, z: 18, radius: 6 },
  { id: 'sensor_eastlane', label: 'East Lane Sensor', x: 20, z: 0, radius: 6 },
];

export const OBJECTIVES: ObjectiveSite[] = [
  { id: 'ALPHA', label: 'Objective Alpha', x: 26, z: -19, radius: 2.4 },
  { id: 'BRAVO', label: 'Objective Bravo', x: 26, z: 19, radius: 2.4 },
];

export const ATTACKER_SPAWNS: SpawnPoint[] = [
  { x: -33, z: -5, yawDeg: 90 }, { x: -34, z: 0, yawDeg: 90 }, { x: -33, z: 5, yawDeg: 90 },
];
export const DEFENDER_SPAWNS: SpawnPoint[] = [
  { x: 34, z: -5, yawDeg: -90 }, { x: 34, z: 0, yawDeg: -90 }, { x: 34.5, z: 5, yawDeg: -90 },
];

/** Bot navigation graph. Edges crossing a sliding door declare doorId so BFS can route around closed doors. */
export const WAYPOINTS: WaypointNode[] = [
  { id: 'atk_spawn', x: -30, z: 0 }, { id: 'atk_n', x: -28, z: -18 }, { id: 'atk_s', x: -28, z: 18 },
  { id: 'sec_n_w', x: -21, z: -18 }, { id: 'sec_c_w', x: -21, z: 0 }, { id: 'sec_s_w', x: -21, z: 18 },
  { id: 'sec_n_e', x: -15, z: -18 }, { id: 'sec_c_e', x: -15, z: 0 }, { id: 'sec_s_e', x: -15, z: 18 },
  { id: 'reactor_nw', x: -5.5, z: -5.5 }, { id: 'reactor_ne', x: 5.5, z: -5.5 },
  { id: 'reactor_sw', x: -5.5, z: 5.5 }, { id: 'reactor_se', x: 5.5, z: 5.5 },
  { id: 'reactor_n_door', x: 0, z: -10.5 }, { id: 'reactor_s_door', x: 0, z: 10.5 },
  { id: 'reactor_w_door', x: -10.5, z: 0 }, { id: 'reactor_e_door', x: 10.5, z: 0 },
  { id: 'north_mid', x: -6, z: -18 }, { id: 'south_mid', x: -6, z: 18 },
  { id: 'research', x: 5, z: -21 }, { id: 'control', x: 2, z: 21 },
  { id: 'alpha_approach', x: 10, z: -18 }, { id: 'bravo_approach', x: 10, z: 18 },
  { id: 'alpha_site', x: 25, z: -19 }, { id: 'bravo_site', x: 25, z: 19 },
  { id: 'alpha_south_entry', x: 22, z: -12 }, { id: 'bravo_north_entry', x: 22, z: 12 },
  { id: 'east_lane_n', x: 20, z: -6 }, { id: 'east_lane_s', x: 20, z: 6 },
  { id: 'def_spawn', x: 33, z: 0 }, { id: 'def_n', x: 32, z: -14 }, { id: 'def_s', x: 32, z: 14 },
  { id: 'east_mid', x: 15, z: 0 },
];

export const WAYPOINT_EDGES: WaypointEdge[] = [
  { a: 'atk_spawn', b: 'atk_n' }, { a: 'atk_spawn', b: 'atk_s' }, { a: 'atk_spawn', b: 'sec_c_w' },
  { a: 'atk_n', b: 'sec_n_w' }, { a: 'atk_s', b: 'sec_s_w' },
  { a: 'sec_n_w', b: 'sec_n_e' }, { a: 'sec_c_w', b: 'sec_c_e', doorId: 'door_security' }, { a: 'sec_s_w', b: 'sec_s_e' },
  { a: 'sec_n_e', b: 'north_mid' }, { a: 'sec_s_e', b: 'south_mid' }, { a: 'sec_c_e', b: 'reactor_w_door' },
  { a: 'north_mid', b: 'reactor_n_door' }, { a: 'north_mid', b: 'research' }, { a: 'south_mid', b: 'reactor_s_door' }, { a: 'south_mid', b: 'control' },
  { a: 'reactor_w_door', b: 'reactor_nw' }, { a: 'reactor_w_door', b: 'reactor_sw' },
  { a: 'reactor_n_door', b: 'reactor_nw' }, { a: 'reactor_n_door', b: 'reactor_ne' },
  { a: 'reactor_s_door', b: 'reactor_sw' }, { a: 'reactor_s_door', b: 'reactor_se' },
  { a: 'reactor_e_door', b: 'reactor_ne' }, { a: 'reactor_e_door', b: 'reactor_se' },
  { a: 'reactor_nw', b: 'reactor_ne' }, { a: 'reactor_sw', b: 'reactor_se' }, // reactor ring paths pass beside the core
  { a: 'reactor_ne', b: 'east_mid' }, { a: 'reactor_se', b: 'east_mid' },
  { a: 'reactor_e_door', b: 'east_mid' },
  { a: 'research', b: 'alpha_approach' }, { a: 'control', b: 'bravo_approach' },
  { a: 'east_mid', b: 'alpha_approach' }, { a: 'east_mid', b: 'bravo_approach' },
  { a: 'alpha_approach', b: 'alpha_site', doorId: 'door_alpha' },
  { a: 'bravo_approach', b: 'bravo_site', doorId: 'door_bravo' },
  { a: 'alpha_approach', b: 'alpha_south_entry' }, { a: 'alpha_south_entry', b: 'alpha_site' },
  { a: 'bravo_approach', b: 'bravo_north_entry' }, { a: 'bravo_north_entry', b: 'bravo_site' },
  { a: 'alpha_site', b: 'east_lane_n' }, { a: 'bravo_site', b: 'east_lane_s' },
  { a: 'east_lane_n', b: 'east_lane_s' }, { a: 'east_lane_n', b: 'def_n' }, { a: 'east_lane_s', b: 'def_s' },
  { a: 'def_n', b: 'def_spawn' }, { a: 'def_s', b: 'def_spawn' }, { a: 'east_lane_n', b: 'east_mid' }, { a: 'east_lane_s', b: 'east_mid' },
  { a: 'sec_n_e', b: 'reactor_n_door' }, { a: 'sec_s_e', b: 'reactor_s_door' },
];

export function waypointById(id: string): WaypointNode {
  const n = WAYPOINTS.find((w) => w.id === id);
  if (!n) throw new Error(`Unknown waypoint ${id}`);
  return n;
}

/** Nearest waypoint to a world position (used by bots to enter the nav graph). */
export function nearestWaypoint(x: number, z: number, nodes: readonly WaypointNode[] = WAYPOINTS): WaypointNode {
  let best = nodes[0]; let bd = Infinity;
  for (const w of nodes) {
    const d = (w.x - x) * (w.x - x) + (w.z - z) * (w.z - z);
    if (d < bd) { bd = d; best = w; }
  }
  return best;
}

/** BFS path over the waypoint graph. `isDoorOpen` gates door edges so bots route around closed doors. */
export function findPath(
  fromId: string, toId: string, isDoorOpen: (id: string) => boolean,
  edges: readonly WaypointEdge[] = WAYPOINT_EDGES,
): string[] {
  if (fromId === toId) return [fromId];
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    if (e.doorId && !isDoorOpen(e.doorId)) continue;
    if (!adj.has(e.a)) adj.set(e.a, []);
    if (!adj.has(e.b)) adj.set(e.b, []);
    adj.get(e.a)!.push(e.b); adj.get(e.b)!.push(e.a);
  }
  const prev = new Map<string, string | null>([[fromId, null]]);
  const queue = [fromId];
  while (queue.length) {
    const cur = queue.shift()!;
    if (cur === toId) break;
    for (const nxt of adj.get(cur) ?? []) {
      if (!prev.has(nxt)) { prev.set(nxt, cur); queue.push(nxt); }
    }
  }
  if (!prev.has(toId)) return [];
  const path: string[] = [];
  let cur: string | null = toId;
  while (cur) { path.unshift(cur); cur = prev.get(cur) ?? null; }
  return path;
}
