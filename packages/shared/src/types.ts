/** Shared core types for ARENA X (client, game server, API all import from here). */

export type WeaponId = 'AR-01' | 'SMG-02' | 'DMR-03' | 'SR-04' | 'SG-05' | 'P-01';
export type WeaponSlot = 'primary' | 'secondary';
export type OperatorId = 'BREACHER' | 'SENTINEL' | 'SCOUT';
export type TeamSide = 'ATK' | 'DEF';
export type MatchMode = 'practice' | 'training' | 'elimination' | 'xcore' | 'custom' | 'online';
export type GraphicsQuality = 'LOW' | 'MEDIUM' | 'HIGH';

export interface WeaponDef {
  id: WeaponId;
  name: string;
  role: string;
  slot: WeaponSlot;
  automatic: boolean;
  pellets: number;
  /** rounds per minute */
  fireRate: number;
  damage: number;
  headshotMultiplier: number;
  /** seconds */
  reloadTime: number;
  magazine: number;
  reserveAmmo: number;
  /** degrees of base spread (hip) and ADS spread */
  spreadHip: number;
  spreadAds: number;
  /** recoil: camera pitch kick in degrees per shot */
  recoilPitch: number;
  /** 0..1 bloom added per shot, decays */
  bloomPerShot: number;
  adsZoom: number;
  moveSpeedFactor: number;
  /** damage falloff: full damage to this range, then linear down to minFactor at maxRange */
  effectiveRange: number;
  maxRange: number;
  falloffMinFactor: number;
  range: number;
  reloadSound: string;
  soundProfile: 'rifle' | 'smg' | 'dmr' | 'sniper' | 'shotgun' | 'pistol';
  description: string;
}

export interface OperatorDef {
  id: OperatorId;
  callsign: string;
  role: string;
  description: string;
  abilityName: string;
  abilityDescription: string;
  cooldownSeconds: number;
  color: string;
}

export interface RankDef {
  id: string;
  name: string;
  minRR: number;
  color: string;
}

export interface Vec3Like { x: number; y: number; z: number; }

/** Axis-aligned box collider in world metres. x/z are centre, w/d are sizes. */
export interface BoxCollider {
  id: string;
  x: number; z: number; w: number; d: number;
  /** base height (floor) and top height */
  y0: number; y1: number;
  material: 'concrete' | 'metal' | 'crate' | 'machine' | 'glass' | 'hazard' | 'reactor';
  /** when false the box is decorative pass-through detail (still rendered) */
  solid?: boolean;
}

export interface SpawnPoint { x: number; z: number; yawDeg: number; }

export interface ObjectiveSite {
  id: 'ALPHA' | 'BRAVO';
  label: string;
  x: number; z: number;
  /** interact radius (metres) */
  radius: number;
}

export type DoorId = 'door_security' | 'door_alpha' | 'door_bravo';
export interface InteractiveDoor {
  id: DoorId;
  label: string;
  x: number; z: number; w: number; d: number; h: number;
}

export interface DynamicCover {
  id: string;
  label: string;
  x: number; z: number; w: number; d: number; raisedHeight: number;
}

export interface BreachPoint {
  id: string;
  label: string;
  x: number; z: number; w: number; d: number; h: number;
}

export interface SensorZone {
  id: string;
  label: string;
  x: number; z: number;
  radius: number;
}

export interface PowerTerminal {
  id: string;
  label: string;
  x: number; z: number;
  /** what it controls */
  controls: 'door_security' | 'door_alpha' | 'door_bravo' | 'lights' | 'cover_north' | 'cover_south';
  hint: string;
}

export interface WaypointNode { id: string; x: number; z: number; }
export interface WaypointEdge { a: string; b: string; doorId?: DoorId; }

export interface MatchSettings {
  mode: MatchMode;
  roundsToWin: number;
  maxRounds: number;
  roundSeconds: number;
  plantSeconds: number;
  detonationSeconds: number;
  activationSeconds: number;
  defuseSeconds: number;
  botsPerTeam: number;
  respawnSeconds: number;
  eliminationTargetKills: number;
}

export const DEFAULT_XCORE_SETTINGS: MatchSettings = {
  mode: 'xcore',
  roundsToWin: 7,
  maxRounds: 13,
  roundSeconds: 100,
  plantSeconds: 4,
  detonationSeconds: 35,
  activationSeconds: 4,
  defuseSeconds: 5,
  botsPerTeam: 2,
  respawnSeconds: 3,
  eliminationTargetKills: 20,
};

/** Match state machine states (server is authoritative in online play). */
export type MatchPhase =
  | 'WAITING' | 'TEAM_ASSIGNMENT' | 'PRE_ROUND' | 'ROUND_ACTIVE'
  | 'OBJECTIVE_PLANTED' | 'OBJECTIVE_DEFUSED' | 'ROUND_WON'
  | 'SIDE_SWITCH' | 'MATCH_FINISHED';

export interface PlayerProfile {
  username: string;
  rankRR: number;
  mmr: number;
  wins: number;
  losses: number;
  kills: number;
  deaths: number;
  headshots: number;
  matchesPlayed: number;
  placementMatches: number;
  credits: number;
  ownedCosmetics: string[];
  equippedCosmetic: string;
  favoriteOperator: OperatorId;
  primaryWeapon: WeaponId;
  secondaryWeapon: WeaponId;
  /** Custom-room creations left: first 3 free, then buy Room Cards in the Store. */
  customRoomCards: number;
}
