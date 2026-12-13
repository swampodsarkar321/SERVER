import type { MatchPhase, TeamSide } from './types.js';

/**
 * Pure X-Core match scoring / state transitions.
 * Used identically by the offline practice simulation, the Colyseus server, and tests,
 * so round outcomes can never differ between modes.
 */
export interface XCoreState {
  phase: MatchPhase;
  round: number;               // 1-based current round
  atkScore: number;
  defScore: number;
  roundsToWin: number;
  maxRounds: number;
  /** overtime: consecutive-round wins needed */
  otStreakTeam: TeamSide | null;
  otStreak: number;
  inOvertime: boolean;
  winner: TeamSide | null;
  /** after this round, roles swap (side switch after round 6 in regulation) */
  sideSwitchAfterRound: number;
}

export function createXCoreState(roundsToWin = 7, maxRounds = 13): XCoreState {
  return {
    phase: 'WAITING', round: 1, atkScore: 0, defScore: 0,
    roundsToWin, maxRounds, otStreakTeam: null, otStreak: 0,
    inOvertime: false, winner: null, sideSwitchAfterRound: 6,
  };
}

export interface RoundResult {
  state: XCoreState;
  matchFinished: boolean;
  sideSwitch: boolean;
}

/** Apply a round win (mutates and returns next state). Callers must only call this from the authority. */
export function applyRoundWin(s: XCoreState, winner: TeamSide): RoundResult {
  if (winner === 'ATK') s.atkScore++; else s.defScore++;

  // Overtime entry: tied at roundsToWin-1 each (6-6 in regulation best-of-13).
  if (!s.inOvertime && s.atkScore === s.roundsToWin - 1 && s.defScore === s.roundsToWin - 1) {
    s.inOvertime = true; s.otStreakTeam = null; s.otStreak = 0;
  }

  let matchFinished = false;
  if (!s.inOvertime) {
    if (s.atkScore >= s.roundsToWin || s.defScore >= s.roundsToWin) matchFinished = true;
  } else {
    // Overtime: first team to win 2 consecutive rounds takes the match.
    if (s.otStreakTeam === winner) s.otStreak++; else { s.otStreakTeam = winner; s.otStreak = 1; }
    if (s.otStreak >= 2) matchFinished = true;
  }

  const sideSwitch = !matchFinished && !s.inOvertime && s.round === s.sideSwitchAfterRound;

  if (matchFinished) {
    s.winner = s.atkScore > s.defScore ? 'ATK' : 'DEF';
    // In OT a team can win the match while tied on raw score only if streak logic says so;
    // the streak team is the true winner in that edge case.
    if (s.inOvertime && s.otStreakTeam) s.winner = s.otStreakTeam;
    s.phase = 'MATCH_FINISHED';
  } else {
    s.round++;
    s.phase = sideSwitch ? 'SIDE_SWITCH' : 'PRE_ROUND';
  }
  return { state: s, matchFinished, sideSwitch };
}

export function isSideSwitchRound(s: XCoreState): boolean {
  return s.round === s.sideSwitchAfterRound + 1 && !s.inOvertime;
}
