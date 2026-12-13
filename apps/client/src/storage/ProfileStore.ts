import type { PlayerProfile } from '@shared/types.js';
export type { PlayerProfile } from '@shared/types.js';
import { rankForRR, computeRRDelta } from '@shared/ranks.js';

/**
 * Local profile persistence (offline practice).
 * Online accounts live on the API server (apps/api) with scrypt-hashed passwords;
 * when a server is configured, login/register use it — otherwise this store is used
 * and the UI labels the profile "Offline (local)".
 */
const KEY = 'arena-x-profile-v1';
const SETTINGS_KEY = 'arena-x-settings-v1';
const CAREER_KEY = 'arena-x-career-v1';

export function defaultProfile(username = 'OPERATOR-1'): PlayerProfile {
  return {
    username, rankRR: 0, mmr: 1000, wins: 0, losses: 0, kills: 0, deaths: 0,
    headshots: 0, matchesPlayed: 0, placementMatches: 0, credits: 250,
    ownedCosmetics: ['standard'], equippedCosmetic: 'standard',
    favoriteOperator: 'BREACHER', primaryWeapon: 'AR-01', secondaryWeapon: 'P-01',
    customRoomCards: 3,
  };
}

export function loadProfile(): PlayerProfile {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...defaultProfile(), ...(JSON.parse(raw) as Partial<PlayerProfile>) };
  } catch { /* corrupted storage falls back to defaults */ }
  return defaultProfile();
}

export function saveProfile(p: PlayerProfile): void {
  try { localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* private mode */ }
}

export interface MatchOutcomeStats {
  won: boolean; roundsFor: number; roundsAgainst: number; playerRounds: number;
  kills: number; deaths: number; headshots: number; objectivesDone: number;
}

/** Apply a finished match to the local profile. Returns RR delta applied. */
export function applyMatchOutcome(p: PlayerProfile, s: MatchOutcomeStats): number {
  const placement = p.placementMatches < 5;
  const delta = computeRRDelta({ ...s, placement });
  p.rankRR = Math.max(0, p.rankRR + delta);
  if (s.won) p.wins++; else p.losses++;
  p.kills += s.kills; p.deaths += s.deaths; p.headshots += s.headshots;
  p.matchesPlayed++;
  if (placement) p.placementMatches++;
  p.credits += (s.won ? 120 : 60) + s.kills * 5 + s.objectivesDone * 25;
  saveProfile(p);
  return delta;
}

export function rankOf(p: PlayerProfile) { return rankForRR(p.rankRR); }

/**
 * Classic/custom/elimination outcome: career record + credits update, but
 * rank rating and placement progress are deliberately untouched.
 * Only Ranked matches (and online matches) may move RR — see MenuApp.handleMatchEnd.
 */
export function applyUnrankedOutcome(p: PlayerProfile, s: MatchOutcomeStats): void {
  if (s.won) p.wins++; else p.losses++;
  p.kills += s.kills; p.deaths += s.deaths; p.headshots += s.headshots;
  p.matchesPlayed++;
  p.credits += (s.won ? 120 : 60) + s.kills * 5 + s.objectivesDone * 25;
  saveProfile(p);
}

export interface Settings {
  sensitivity: number;      // multiplier, 0.3..2.5
  volume: number;           // 0..1
  graphics: 'LOW' | 'MEDIUM' | 'HIGH';
  fov: number;              // 70..110
  invertY: boolean;
  showMinimap: boolean;
  weaponBob: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  sensitivity: 1, volume: 0.8, graphics: 'HIGH', fov: 90, invertY: false, showMinimap: true, weaponBob: true,
};

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) return { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<Settings>) };
  } catch { /* ignore */ }
  return { ...DEFAULT_SETTINGS };
}
export function saveSettings(s: Settings): void {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch { /* ignore */ }
}

export interface LocalAccount { username: string; passwordHash: string; createdAt: number; }
const ACCOUNTS_KEY = 'arena-x-local-accounts-v1';

/** SHA-256 via WebCrypto for local-only accounts (real auth is the API server with scrypt). */
export async function hashLocalPassword(pw: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('arena-x-local::' + pw));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function loadLocalAccounts(): LocalAccount[] {
  try { return JSON.parse(localStorage.getItem(ACCOUNTS_KEY) ?? '[]') as LocalAccount[]; } catch { return []; }
}
export function saveLocalAccounts(a: LocalAccount[]): void {
  try { localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(a)); } catch { /* ignore */ }
}

export interface CareerRecord {
  bestKillsInMatch: number; bestHeadshotsInMatch: number; objectivesActivated: number;
  objectivesDefused: number; breachesUsed: number; totalPlaySeconds: number;
  xcoreMatches: number; eliminationKills: number; highestRankRR: number;
}

export const DEFAULT_CAREER: CareerRecord = {
  bestKillsInMatch: 0, bestHeadshotsInMatch: 0, objectivesActivated: 0, objectivesDefused: 0,
  breachesUsed: 0, totalPlaySeconds: 0, xcoreMatches: 0, eliminationKills: 0, highestRankRR: 0,
};

export function loadCareer(): CareerRecord {
  try {
    const raw = localStorage.getItem(CAREER_KEY);
    if (raw) return { ...DEFAULT_CAREER, ...(JSON.parse(raw) as Partial<CareerRecord>) };
  } catch { /* ignore */ }
  return { ...DEFAULT_CAREER };
}
export function saveCareer(c: CareerRecord): void {
  try { localStorage.setItem(CAREER_KEY, JSON.stringify(c)); } catch { /* ignore */ }
}

export interface TournamentState {
  teamName: string; size: 4 | 8;
  rounds: { name: string; matches: { a: string; b: string; scoreA?: number; scoreB?: number; ready: boolean }[] }[];
  champion: string | null; playerAlive: boolean;
}
const TOURNEY_KEY = 'arena-x-tournament-v1';
export function loadTournament(): TournamentState | null {
  try {
    const raw = localStorage.getItem(TOURNEY_KEY);
    return raw ? (JSON.parse(raw) as TournamentState) : null;
  } catch { return null; }
}
export function saveTournament(t: TournamentState | null): void {
  try {
    if (t) localStorage.setItem(TOURNEY_KEY, JSON.stringify(t));
    else localStorage.removeItem(TOURNEY_KEY);
  } catch { /* ignore */ }
}
