/**
 * Network protocol between the ARENA X client and the authoritative Colyseus server.
 * Every message is validated server-side: the client never submits kills, damage,
 * rank points or match outcomes — only raw inputs (move axes, look angles, fire intents).
 */
export type ClientMessageType =
  | 'input'        // {seq, moveX, moveZ, yaw, pitch, jump, sprint, crouch, fire, ads}
  | 'interact'     // {action: 'plant'|'defuse'|'terminal'|'door', targetId}
  | 'ability'      // {operatorId}
  | 'weaponSwitch' // {slot}
  | 'reload'
  | 'chat';        // {text}

export interface ClientInputMessage {
  type: 'input';
  seq: number;
  moveX: number; moveZ: number;
  yaw: number; pitch: number;
  jump: boolean; sprint: boolean; crouch: boolean;
  fire: boolean; ads: boolean;
}

export interface InteractMessage {
  type: 'interact';
  action: 'plant' | 'defuse' | 'terminal' | 'door' | 'breach';
  targetId: string;
}

export interface AbilityMessage { type: 'ability'; operatorId: string; }
export interface WeaponSwitchMessage { type: 'weaponSwitch'; slot: 'primary' | 'secondary'; }
export interface ReloadMessage { type: 'reload'; }
export interface ChatMessage { type: 'chat'; text: string; }

export type ClientMessage =
  | ClientInputMessage | InteractMessage | AbilityMessage
  | WeaponSwitchMessage | ReloadMessage | ChatMessage;

export type ServerMessageType =
  | 'snapshot'     // full player states + match state (20-30 Hz)
  | 'hit'          // {victimId, damage, headshot, shooterId}
  | 'kill'         // {killerId, victimId, weaponId, headshot}
  | 'roundEnd'     // {winner, reason, atkScore, defScore}
  | 'matchEnd'     // {winner, atkScore, defScore, rrDelta}
  | 'damageTaken'  // {fromId, amount, fromYaw}
  | 'terrainSync'  // {targetId, open/raised/enabled}
  | 'sensorPing'   // {zoneLabel} — area only, never an exact position
  | 'chat'
  | 'system';

export const PROTOCOL_VERSION = 1;
export const SERVER_TICK_HZ = 30;
export const SNAPSHOT_HZ = 20;

/** Server-side validation helpers (also unit-tested). */
export function isValidInput(msg: Partial<ClientInputMessage>): msg is ClientInputMessage {
  if (!msg || msg.type !== 'input') return false;
  const nums = [msg.seq, msg.moveX, msg.moveZ, msg.yaw, msg.pitch];
  if (nums.some((n) => typeof n !== 'number' || !Number.isFinite(n))) return false;
  if (Math.abs(msg.moveX) > 1.001 || Math.abs(msg.moveZ) > 1.001) return false;
  if (Math.abs(msg.pitch) > Math.PI / 2 + 0.01) return false;
  return true;
}

/** Movement validation: reject teleport-speed claims. Returns true if plausible. */
export function isPlausibleMovement(
  prevX: number, prevZ: number, prevY: number,
  nextX: number, nextZ: number, nextY: number,
  dtSeconds: number, maxSpeed = 8.5, // sprint + jump slack over walk 7.2 m/s design speed
): boolean {
  if (![prevX, prevZ, prevY, nextX, nextZ, nextY, dtSeconds].every(Number.isFinite)) return false;
  if (dtSeconds <= 0) return false;
  const dx = nextX - prevX, dy = nextY - prevY, dz = nextZ - prevZ;
  const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
  return dist / dtSeconds <= maxSpeed + 1.5;
}

export function sanitizeChat(text: string): string {
  return text.replace(/[<>\u0000-\u001F]/g, '').slice(0, 200);
}
