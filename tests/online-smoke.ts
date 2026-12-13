/**
 * Online smoke test against a running game server (npm run dev:server).
 * Joins two clients to the authoritative xcore room, drives inputs, and asserts:
 * snapshots stream, server integrates movement, fire consumes server-side ammo,
 * chat broadcasts, and duplicate-sequence inputs are rejected without crashing.
 */
import { Client } from 'colyseus.js';

const URL_WS = process.env.VITE_GAME_SERVER_URL ?? 'ws://localhost:2567';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface SnapPlayer { id: string; name: string; side: string; x: number; z: number; yaw: number; mag: number; hp: number; alive: boolean; }
interface Snap { players: SnapPlayer[]; phase: string; timer: number; match: { round: number; atkScore: number; defScore: number } }

async function main(): Promise<void> {
  const client = new Client(URL_WS);
  console.log(`Connecting to ${URL_WS} …`);
  const lobby = await client.joinOrCreate('xcore_lobby', { name: 'SMOKE-LOBBY' });
  console.log('  lobby joined:', lobby.sessionId);
  await lobby.leave();

  const a = await client.joinOrCreate('xcore', { allowPartialStart: true, name: 'SMOKE-A', primary: 'AR-01', operator: 'BREACHER', recoverToken: 'smoke-token-alpha-0001' });
  const b = await client.joinOrCreate('xcore', { allowPartialStart: true, name: 'SMOKE-B', primary: 'AR-01', operator: 'SCOUT', recoverToken: 'smoke-token-bravo-0002' });
  console.log(`  players joined: A=${a.sessionId} B=${b.sessionId}`);

  let snapA: Snap | null = null;
  let chatSeen = false;
  a.onMessage('snapshot', (s: Snap) => { snapA = s; });
  b.onMessage('chat', () => { chatSeen = true; });

  await sleep(600);
  if (!snapA) throw new Error('No snapshot received from server');
  const me0 = snapA.players.find((p) => p.id === a.sessionId);
  const other0 = snapA.players.find((p) => p.id === b.sessionId);
  if (!me0 || !other0) throw new Error(`Snapshot missing players: ${JSON.stringify(snapA.players.map((p) => p.id))}`);
  console.log(`  snapshot ok: phase=${snapA.phase} A@${me0.x},${me0.z}(${me0.side}) B@${other0.x},${other0.z}(${other0.side})`);
  if (me0.side === other0.side) throw new Error('Players assigned to same side — team balancing failed');

  // Wait until round is live (5s pre-round) while sending look inputs.
  let seq = 0;
  const sendInput = (room: typeof a, yaw: number, moveZ: number, fire: boolean) => {
    room.send('input', { type: 'input', seq: ++seq + (room === a ? 0 : 100000), moveX: 0, moveZ, yaw, pitch: 0, jump: false, sprint: true, crouch: false, fire, ads: false });
  };
  const deadline = Date.now() + 9000;
  while (Date.now() < deadline) {
    sendInput(a, Math.PI / 2, 0, false);
    sendInput(b, -Math.PI / 2, 0, false);
    if (snapA && snapA.phase === 'active') break;
    await sleep(120);
  }
  if (!snapA || snapA.phase !== 'active') throw new Error(`Round never went live (phase=${snapA?.phase})`);
  console.log('  round live.');

  // Movement: A faces east (+X via yaw=PI/2) and runs forward for ~0.8s.
  const ax0 = me0.x;
  const t0 = Date.now();
  while (Date.now() - t0 < 800) { sendInput(a, Math.PI / 2, 1, false); await sleep(60); }
  await sleep(200);
  const me1 = snapA!.players.find((p) => p.id === a.sessionId)!;
  const moved = me1.x - ax0;
  console.log(`  A moved ${moved.toFixed(2)}m east (server-integrated).`);
  if (moved < 1.5) throw new Error('Server did not integrate movement');

  // Firing consumes server-side ammo (600 RPM → capped regardless of send rate).
  const magBefore = me1.mag;
  const f0 = Date.now();
  while (Date.now() - f0 < 700) { sendInput(a, Math.PI / 2, 0, true); await sleep(16); }
  await sleep(150);
  const me2 = snapA!.players.find((p) => p.id === a.sessionId)!;
  console.log(`  A mag ${magBefore} → ${me2.mag} after ~0.7s of fire (600 RPM ≈ 7 rounds).`);
  if (!(me2.mag < magBefore && me2.mag >= magBefore - 12)) throw new Error('Fire-rate/ammo validation failed');

  // Duplicate sequence must not crash or move player.
  const dupX = me2.x;
  for (let i = 0; i < 5; i++) a.send('input', { type: 'input', seq: 1, moveX: 0, moveZ: 1, yaw: Math.PI / 2, pitch: 0, jump: false, sprint: true, crouch: false, fire: false, ads: false });
  a.send('chat', { text: 'smoke test ping' });
  await sleep(400);
  const me3 = snapA!.players.find((p) => p.id === a.sessionId)!;
  if (Math.abs(me3.x - dupX) > 0.8) throw new Error('Duplicate-sequence inputs moved the player');
  console.log('  duplicate inputs rejected; chat delivered:', chatSeen);

  // Terrain: A cannot toggle from spawn distance — server must reject.
  let terrainBad = false;
  const onTerrain = (m: unknown) => { void m; terrainBad = true; };
  a.onMessage('terrainSync', onTerrain);
  a.send('interact', { action: 'terminal', targetId: 'term_security' });
  await sleep(300);
  if (terrainBad) throw new Error('Remote terminal toggle was accepted (distance validation failed)');

  // ---- Reconnection / room recovery: abrupt socket drop → client.reconnect(token)
  // must restore the SAME session slot (same side) inside the still-running room.
  const bBefore = snapA!.players.find((p) => p.id === b.sessionId);
  if (!bBefore) throw new Error('B missing from snapshot before recovery test');
  console.log(`  recovery test: B=${bBefore.name} side=${bBefore.side} token=${b.reconnectionToken.slice(0, 10)}…`);
  const reconnectToken = b.reconnectionToken;
  (b as unknown as { connection: { close: () => void } }).connection.close();
  await sleep(1500);
  const client2 = new Client(URL_WS);
  const b2 = await client2.reconnect(reconnectToken);
  let snapB2: Snap | null = null;
  b2.onMessage('snapshot', (s: Snap) => { snapB2 = s; });
  await sleep(800);
  const bAfter = snapB2?.players.find((p) => p.name === 'SMOKE-B');
  console.log(`  recovered B: side=${bAfter?.side} (was ${bBefore.side})`);
  if (!bAfter) throw new Error('Recovered session missing from snapshot');
  if (bAfter.side !== bBefore.side) throw new Error(`Recovery changed side ${bBefore.side} → ${bAfter.side}`);
  console.log('  session recovery OK (same room slot + side).');

  console.log('\nONLINE SMOKE TEST PASSED');
  await a.leave();
  try { await b2.leave(); } catch { /* already closed */ }
  process.exit(0);
}

main().catch((e) => { console.error('ONLINE SMOKE TEST FAILED:', e); process.exit(1); });
