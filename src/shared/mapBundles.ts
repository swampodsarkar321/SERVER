import type {
  BoxCollider, ObjectiveSite, InteractiveDoor, DynamicCover, BreachPoint,
  PowerTerminal, SensorZone, SpawnPoint, WaypointNode, WaypointEdge,
} from './types.js';
import {
  STATIC_COLLIDERS, OBJECTIVES, DOORS, BREACH_POINTS, DYNAMIC_COVER,
  POWER_TERMINALS, SENSOR_ZONES, ATTACKER_SPAWNS, DEFENDER_SPAWNS,
  WAYPOINTS, WAYPOINT_EDGES, MAP,
} from './mapConfig.js';

/**
 * Map bundles: the full BLACKSITE (72×64, practice/training) and the compact
 * DUEL arena (36×32) used by all 1v1 modes (Classic, Ranked, Elimination).
 * The duel arena is a purpose-built, clean symmetrical layout (~30 colliders):
 * perimeter, two spawn dividers with doors, north/south mid walls with centre gaps
 * (+ one breach panel each), four corner building blocks, centre-plaza barriers
 * around the GEM, and a handful of symmetrical crates. No clutter.
 */
export interface MapBundle {
  id: 'blacksite' | 'duel';
  widthX: number;
  lengthZ: number;
  height: number;
  labels: { attacker: string; defender: string };
  colliders: BoxCollider[];
  objectives: ObjectiveSite[];
  doors: InteractiveDoor[];
  breach: BreachPoint[];
  covers: DynamicCover[];
  terminals: PowerTerminal[];
  sensors: SensorZone[];
  attackerSpawns: SpawnPoint[];
  defenderSpawns: SpawnPoint[];
  waypoints: WaypointNode[];
  edges: WaypointEdge[];
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
  /** Centre gem position for 1v1 GEM DUEL logic. */
  gemPos: { x: number; z: number };
}

export const BLACKSITE_BUNDLE: MapBundle = {
  id: 'blacksite',
  widthX: MAP.widthX,
  lengthZ: MAP.lengthZ,
  height: MAP.height,
  labels: { attacker: 'ATTACKER SPAWN', defender: 'DEFENDER SPAWN' },
  colliders: STATIC_COLLIDERS,
  objectives: OBJECTIVES,
  doors: DOORS,
  breach: BREACH_POINTS,
  covers: DYNAMIC_COVER,
  terminals: POWER_TERMINALS,
  sensors: SENSOR_ZONES,
  attackerSpawns: ATTACKER_SPAWNS,
  defenderSpawns: DEFENDER_SPAWNS,
  waypoints: WAYPOINTS,
  edges: WAYPOINT_EDGES,
  bounds: { ...MAP.bounds },
  gemPos: { x: 0, z: 0 },
};

// ---- DUEL arena (36×32): clean symmetrical layout, ~30 colliders total ----
// Perimeter → spawn dividers (doors) → north/south mid walls (centre gap + 1 breach
// panel each) → 4 corner building blocks → centre plaza barriers around the GEM
// → a few symmetrical crates. West↔east mirror symmetry for fair 1v1s.
const DW = (id: string, x: number, z: number, w: number, d: number, h = 6, material: BoxCollider['material'] = 'concrete'): BoxCollider =>
  ({ id, x, z, w, d, y0: 0, y1: h, material, solid: true });
const DCrate = (id: string, x: number, z: number): BoxCollider => DW(id, x, z, 1.6, 1.6, 1.3, 'crate');

const DUEL_COLLIDERS: BoxCollider[] = [
  // Perimeter
  DW('duel_perim_n', 0, -16.5, 38, 1), DW('duel_perim_s', 0, 16.5, 38, 1),
  DW('duel_perim_w', -18.5, 0, 1, 34), DW('duel_perim_e', 18.5, 0, 1, 34),
  // Spawn dividers: centre 5m door gaps + north/south side passages (rotation routes)
  DW('duel_wdiv_n1', -13, -13.25, 1, 5.5), DW('duel_wdiv_n2', -13, -5, 1, 5),
  DW('duel_wdiv_s1', -13, 5, 1, 5), DW('duel_wdiv_s2', -13, 13.25, 1, 5.5),
  DW('duel_ediv_n1', 13, -13.25, 1, 5.5), DW('duel_ediv_n2', 13, -5, 1, 5),
  DW('duel_ediv_s1', 13, 5, 1, 5), DW('duel_ediv_s2', 13, 13.25, 1, 5.5),
  // North / south mid walls (centre gaps; breach panels fill the marked segments)
  DW('duel_nwall_w', -7.5, -8, 7, 1, 4), DW('duel_nwall_e', 7.5, -8, 7, 1, 4),
  DW('duel_swall_w', -7.5, 8, 7, 1, 4), DW('duel_swall_e', 7.5, 8, 7, 1, 4),
  // Corner building blocks (solid masses in each corner)
  DW('duel_block_nw', -15, -13, 4, 4, 4, 'machine'), DW('duel_block_ne', 15, -13, 4, 4, 4, 'machine'),
  DW('duel_block_sw', -15, 13, 4, 4, 4, 'machine'), DW('duel_block_se', 15, 13, 4, 4, 4, 'machine'),
  // Centre plaza barriers flanking the gem (low cover you can shoot over)
  DW('duel_plaza_w', -4, 0, 0.8, 3, 1.25, 'metal'), DW('duel_plaza_e', 4, 0, 0.8, 3, 1.25, 'metal'),
  // Symmetrical lane crates (crouch cover)
  DCrate('duel_crate_nw', -8, -13), DCrate('duel_crate_ne', 8, -13),
  DCrate('duel_crate_sw', -8, 13), DCrate('duel_crate_se', 8, 13),
  DW('duel_midcrate_w', -6.5, -4.5, 1.4, 1.4, 1.2, 'crate'), DW('duel_midcrate_e', 6.5, 4.5, 1.4, 1.4, 1.2, 'crate'),
  DW('duel_midcrate_w2', -6.5, 4.5, 1.4, 1.4, 1.2, 'crate'), DW('duel_midcrate_e2', 6.5, -4.5, 1.4, 1.4, 1.2, 'crate'),
];

const DUEL_WAYPOINTS: WaypointNode[] = [
  { id: 'wSpawn', x: -15, z: 0 }, { id: 'wWestNorth', x: -15, z: -9 }, { id: 'wWestSouth', x: -15, z: 9 }, { id: 'wGate', x: -11, z: 0 },
  { id: 'center', x: 0, z: 0 },
  { id: 'eGate', x: 11, z: 0 }, { id: 'eSpawn', x: 15, z: 0 }, { id: 'eEastNorth', x: 15, z: -9 }, { id: 'eEastSouth', x: 15, z: 9 },
  { id: 'wNorthPass', x: -11.8, z: -8 }, { id: 'eNorthPass', x: 11.8, z: -8 },
  { id: 'wSouthPass', x: -11.8, z: 8 }, { id: 'eSouthPass', x: 11.8, z: 8 },
  { id: 'nwLane', x: -11, z: -12 }, { id: 'neLane', x: 11, z: -12 },
  { id: 'swLane', x: -11, z: 12 }, { id: 'seLane', x: 11, z: 12 },
  { id: 'nMid', x: 0, z: -8 }, { id: 'sMid', x: 0, z: 8 },
];
const DE = (a: string, b: string, doorId?: WaypointEdge['doorId']): WaypointEdge => ({ a, b, doorId });
const DUEL_EDGES: WaypointEdge[] = [
  DE('wSpawn', 'wGate', 'door_security'), DE('wGate', 'center'), DE('center', 'eGate'), DE('eGate', 'eSpawn', 'door_alpha'),
  DE('wSpawn', 'wWestNorth'), DE('wWestNorth', 'wNorthPass'), DE('wSpawn', 'wWestSouth'), DE('wWestSouth', 'wSouthPass'),
  DE('eSpawn', 'eEastNorth'), DE('eEastNorth', 'eNorthPass'), DE('eSpawn', 'eEastSouth'), DE('eEastSouth', 'eSouthPass'),
  DE('wGate', 'wNorthPass'), DE('wNorthPass', 'nwLane'), DE('nwLane', 'nMid'), DE('nMid', 'neLane'), DE('neLane', 'eNorthPass'), DE('eNorthPass', 'eGate'),
  DE('wGate', 'wSouthPass'), DE('wSouthPass', 'swLane'), DE('swLane', 'sMid'), DE('sMid', 'seLane'), DE('seLane', 'eSouthPass'), DE('eSouthPass', 'eGate'),
  DE('center', 'nMid'), DE('center', 'sMid'),
  DE('nwLane', 'wGate'), DE('swLane', 'wGate'), DE('neLane', 'eGate'), DE('seLane', 'eGate'),
];

export const DUEL_BUNDLE: MapBundle = {
  id: 'duel',
  widthX: 36,
  lengthZ: 32,
  height: 6,
  labels: { attacker: 'WEST SPAWN', defender: 'EAST SPAWN' },
  colliders: DUEL_COLLIDERS,
  objectives: [],
  doors: [
    { id: 'door_security', label: 'West Spawn Door', x: -13, z: 0, w: 1, d: 5, h: 3.4 },
    { id: 'door_alpha', label: 'East Spawn Door', x: 13, z: 0, w: 1, d: 5, h: 3.4 },
  ],
  breach: [
    { id: 'breach_alpha', label: 'North Breach Panel', x: -2.75, z: -8, w: 2.5, d: 1, h: 3.2 },
    { id: 'breach_bravo', label: 'South Breach Panel', x: 2.75, z: 8, w: 2.5, d: 1, h: 3.2 },
  ],
  covers: [
    { id: 'cover_north', label: 'North Lane Barrier', x: 0, z: -9.6, w: 5, d: 0.8, raisedHeight: 1.5 },
    { id: 'cover_south', label: 'South Lane Barrier', x: 0, z: 9.6, w: 5, d: 0.8, raisedHeight: 1.5 },
  ],
  terminals: [
    { id: 'term_security', label: 'West Door Terminal', x: -14.5, z: 3.2, controls: 'door_security', hint: 'Toggle West Spawn door' },
    { id: 'term_alpha', label: 'East Door Terminal', x: 14.5, z: -3.2, controls: 'door_alpha', hint: 'Toggle East Spawn door' },
    { id: 'term_cover_n', label: 'North Barrier Terminal', x: -2.5, z: -6.2, controls: 'cover_north', hint: 'Raise / lower North Lane barrier' },
    { id: 'term_cover_s', label: 'South Barrier Terminal', x: 2.5, z: 6.2, controls: 'cover_south', hint: 'Raise / lower South Lane barrier' },
  ],
  sensors: [
    { id: 'sensor_reactor', label: 'Centre Plaza Sensor', x: 0, z: 0, radius: 5 },
    { id: 'sensor_northlane', label: 'North Lane Sensor', x: 0, z: -12, radius: 4 },
    { id: 'sensor_southlane', label: 'South Lane Sensor', x: 0, z: 12, radius: 4 },
  ],
  attackerSpawns: [
    { x: -15.5, z: 0, yawDeg: 90 }, { x: -16, z: -3.5, yawDeg: 90 }, { x: -16, z: 3.5, yawDeg: 90 },
  ],
  defenderSpawns: [
    { x: 15.5, z: 0, yawDeg: -90 }, { x: 16, z: -3.5, yawDeg: -90 }, { x: 16, z: 3.5, yawDeg: -90 },
  ],
  waypoints: DUEL_WAYPOINTS,
  edges: DUEL_EDGES,
  bounds: { minX: -18, maxX: 18, minZ: -16, maxZ: 16 },
  gemPos: { x: 0, z: 0 },
};

export function getMapBundle(id: string | undefined): MapBundle {
  return id === 'duel' ? DUEL_BUNDLE : BLACKSITE_BUNDLE;
}
