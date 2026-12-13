/**
 * Ranked 1v1 matchmaking smoke: one ranked player alone must stay in the queue
 * (needed=2, state=searching, phase=waiting, no bots). When the second real
 * player joins, the match starts (pre_round → active).
 * Run against a local server: npm run start:server first.
 */
import { Client } from 'colyseus.js';

const URL_WS = process.env.VITE_GAME_SERVER_URL ?? 'ws://localhost:2567';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const client = new Client(URL_WS);
  const room = await client.joinOrCreate('xcore', {
    ranked: true, map: 'duel', name: 'QUEUE-TEST', primary: 'AR-01', operator: 'BREACHER', recoverToken: 'queue-smoke-token-01',
  });
  const queueEvents: { count: number; needed: number; state: string; ranked: boolean }[] = [];
  room.onMessage('queue', (q) => queueEvents.push(q));
  let lastPhase = '';
  let lastSnapQueue: { count: number; needed: number; state: string; ranked: boolean } | null = null;
  room.onMessage('snapshot', (s: { phase: string; queue?: { count: number; needed: number; state: string; ranked: boolean } }) => {
    lastPhase = s.phase;
    if (s.queue) lastSnapQueue = s.queue;
  });
  await sleep(3500);
  console.log('queue events (solo):', JSON.stringify(queueEvents), 'snapshot queue:', JSON.stringify(lastSnapQueue), 'phase:', lastPhase);
  const solo = lastSnapQueue ?? queueEvents[queueEvents.length - 1];
  if (!solo || solo.state !== 'searching' || solo.count !== 1 || solo.needed !== 2 || solo.ranked !== true) {
    throw new Error(`Unexpected solo queue state: ${JSON.stringify(solo)}`);
  }
  if (lastPhase !== 'waiting') throw new Error(`Ranked room must wait for player 2 (phase=${lastPhase})`);

  // Second real player joins → match found → starts.
  const room2 = await client.joinOrCreate('xcore', {
    ranked: true, map: 'duel', name: 'QUEUE-TEST-2', primary: 'AR-01', operator: 'SCOUT', recoverToken: 'queue-smoke-token-02',
  });
  let phase2 = '';
  room2.onMessage('snapshot', (s: { phase: string }) => { phase2 = s.phase; });
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline && phase2 === '') await sleep(200);
  await sleep(1500);
  console.log('after player 2 phase:', phase2, 'queue events:', JSON.stringify(queueEvents.slice(-2)));
  if (phase2 !== 'pre_round' && phase2 !== 'active') throw new Error(`Match did not start after player 2 (phase=${phase2})`);
  console.log('RANKED 1V1 QUEUE SMOKE PASSED (solo searching 1/2, starts when opponent connects)');
  await room.leave().catch(() => undefined);
  await room2.leave().catch(() => undefined);
  process.exit(0);
}

main().catch((e) => { console.error('RANKED QUEUE SMOKE FAILED:', e); process.exit(1); });
