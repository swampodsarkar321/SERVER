/**
 * Drone spectator smoke: a spectator joins view-only (never counted as a player),
 * receives snapshots, and does not complete the ranked 1v1 queue by himself.
 * Run against a local server: npm run start:server first.
 */
import { Client } from 'colyseus.js';

const URL_WS = process.env.VITE_GAME_SERVER_URL ?? 'ws://localhost:2567';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const client = new Client(URL_WS);
  const spec = await client.joinOrCreate('xcore', {
    spectator: true, map: 'duel', gem: true, ranked: true, name: 'DRONE-TEST', recoverToken: 'spectator-smoke-01',
  });
  let snapCount = 0;
  let lastPlayers = -1;
  let lastPhase = '';
  spec.onMessage('snapshot', (s: { players: unknown[]; phase: string }) => {
    snapCount++;
    lastPlayers = s.players.length;
    lastPhase = s.phase;
  });
  await sleep(2500);
  console.log(`spectator snapshots=${snapCount} players=${lastPlayers} phase=${lastPhase}`);
  if (snapCount < 5) throw new Error('Spectator is not receiving snapshots');
  if (lastPlayers !== 0) throw new Error(`Spectator counted as player (players=${lastPlayers})`);
  if (lastPhase !== 'waiting') throw new Error(`Room should still be waiting with only a spectator (phase=${lastPhase})`);

  const p1 = await client.joinOrCreate('xcore', {
    ranked: true, map: 'duel', gem: true, name: 'P1', recoverToken: 'spectator-smoke-p1',
  });
  await sleep(1500);
  console.log(`after real player 1: players=${lastPlayers} phase=${lastPhase}`);
  if (lastPlayers !== 1 || lastPhase !== 'waiting') throw new Error('Queue should still wait for player 2 (spectator must not count)');

  const p2 = await client.joinOrCreate('xcore', {
    ranked: true, map: 'duel', gem: true, name: 'P2', recoverToken: 'spectator-smoke-p2',
  });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && lastPhase === 'waiting') await sleep(200);
  console.log(`after real player 2: players=${lastPlayers} phase=${lastPhase}`);
  if (lastPhase !== 'pre_round' && lastPhase !== 'active') throw new Error(`Match did not start (phase=${lastPhase})`);
  console.log('SPECTATOR SMOKE PASSED (drone view-only, queue counts real players only)');
  await spec.leave().catch(() => undefined);
  await p1.leave().catch(() => undefined);
  await p2.leave().catch(() => undefined);
  process.exit(0);
}

main().catch((e) => { console.error('SPECTATOR SMOKE FAILED:', e); process.exit(1); });
