/**
 * JS port of packages/shared/src/ranks.ts (kept byte-compatible; tests/validate.ts
 * asserts identical outputs for a sample matrix so the two implementations cannot drift).
 */
export const RANKS = [
  { id: 'recruit', name: 'Recruit', minRR: 0, color: '#9aa3ad' },
  { id: 'bronze', name: 'Bronze', minRR: 100, color: '#c47b4a' },
  { id: 'silver', name: 'Silver', minRR: 300, color: '#c0c8d0' },
  { id: 'gold', name: 'Gold', minRR: 550, color: '#e8b93b' },
  { id: 'platinum', name: 'Platinum', minRR: 850, color: '#3fd2c7' },
  { id: 'diamond', name: 'Diamond', minRR: 1200, color: '#4da3ff' },
  { id: 'master', name: 'Master', minRR: 1600, color: '#b06bff' },
  { id: 'xchampion', name: 'X-Champion', minRR: 2100, color: '#ff7a1a' },
];

export function rankForRR(rr) {
  let current = RANKS[0];
  for (const r of RANKS) if (rr >= r.minRR) current = r;
  return current;
}

export function computeRRDelta(opts) {
  const differential = opts.roundsFor - opts.roundsAgainst;
  let delta = opts.won ? 18 : -14;
  delta += Math.max(-8, Math.min(10, differential * 1.5));
  const kd = opts.kills / Math.max(1, opts.deaths);
  if (kd >= 1.5) delta += 4; else if (kd < 0.6) delta -= 4;
  delta += Math.min(6, opts.objectivesDone * 3);
  if (opts.placement) delta = Math.round(delta * 1.6);
  return Math.round(Math.max(-30, Math.min(45, delta)));
}

export function computeMMR(base, won, opponentAvgRR, playerRR) {
  const expected = 1 / (1 + Math.pow(10, (opponentAvgRR - playerRR) / 400));
  const actual = won ? 1 : 0;
  return Math.round(base + 24 * (actual - expected));
}
