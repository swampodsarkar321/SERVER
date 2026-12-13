import type { RankDef } from './types.js';

/** Competitive ladder. RR is computed server-side (online) / locally (offline practice, labelled as such). */
export const RANKS: RankDef[] = [
  { id: 'recruit', name: 'Recruit', minRR: 0, color: '#9aa3ad' },
  { id: 'bronze', name: 'Bronze', minRR: 100, color: '#c47b4a' },
  { id: 'silver', name: 'Silver', minRR: 300, color: '#c0c8d0' },
  { id: 'gold', name: 'Gold', minRR: 550, color: '#e8b93b' },
  { id: 'platinum', name: 'Platinum', minRR: 850, color: '#3fd2c7' },
  { id: 'diamond', name: 'Diamond', minRR: 1200, color: '#4da3ff' },
  { id: 'master', name: 'Master', minRR: 1600, color: '#b06bff' },
  { id: 'xchampion', name: 'X-Champion', minRR: 2100, color: '#ff7a1a' },
];

export function rankForRR(rr: number): RankDef {
  let current = RANKS[0];
  for (const r of RANKS) if (rr >= r.minRR) current = r;
  return current;
}

export function nextRank(rr: number): RankDef | null {
  for (const r of RANKS) if (rr < r.minRR) return r;
  return null;
}

/**
 * RR delta for a finished match. Deliberately NOT kill-based: based on round
 * differential and individual contribution share, so kill-farming loses RR.
 */
export function computeRRDelta(opts: {
  won: boolean;
  roundsFor: number;
  roundsAgainst: number;
  playerRounds: number;
  kills: number;
  deaths: number;
  objectivesDone: number;
  placement: boolean;
}): number {
  const differential = opts.roundsFor - opts.roundsAgainst;
  let delta = opts.won ? 18 : -14;
  delta += Math.max(-8, Math.min(10, differential * 1.5));
  const kd = opts.kills / Math.max(1, opts.deaths);
  if (kd >= 1.5) delta += 4; else if (kd < 0.6) delta -= 4;
  delta += Math.min(6, opts.objectivesDone * 3);
  if (opts.placement) delta = Math.round(delta * 1.6);
  return Math.round(Math.max(-30, Math.min(45, delta)));
}

export function computeMMR(base: number, won: boolean, opponentAvgRR: number, playerRR: number): number {
  const expected = 1 / (1 + Math.pow(10, (opponentAvgRR - playerRR) / 400));
  const actual = won ? 1 : 0;
  return Math.round(base + 24 * (actual - expected));
}
