/**
 * ARENA X validation suite (npm test).
 * Verifies weapon balance data, rank math (incl. API/shared parity), the X-Core
 * state machine (regulation, side switch, overtime), map integrity, waypoint
 * connectivity, protocol validators and shared physics — all headless.
 */
import {
  WEAPONS, PRIMARY_WEAPONS, falloffDamage, shotIntervalSeconds,
  RANKS, rankForRR, nextRank, computeRRDelta, computeMMR,
  createXCoreState, applyRoundWin,
  STATIC_COLLIDERS, MAP, ATTACKER_SPAWNS, DEFENDER_SPAWNS, OBJECTIVES,
  WAYPOINTS, findPath, nearestWaypoint,
  isValidInput, isPlausibleMovement,
  collidesAt, moveBody, raycastWorld, hasLineOfSight, DUEL_BUNDLE,
  type BodyState,
} from '../packages/shared/src/index.js';
// @ts-ignore — plain-JS port under test for parity
import { computeRRDelta as apiRRDelta, computeMMR as apiMMR, rankForRR as apiRankForRR } from '../apps/api/src/rank.js';

let passed = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failures.push(`${name} ${detail}`); console.log(`FAIL  ${name} ${detail}`); }
}
function near(a: number, b: number, eps = 0.01): boolean { return Math.abs(a - b) <= eps; }

console.log('== Weapons ==');
for (const id of Object.keys(WEAPONS) as (keyof typeof WEAPONS)[]) {
  const w = WEAPONS[id];
  check(`${id} stats sane`, w.fireRate > 0 && w.damage > 0 && w.magazine > 0 && w.reloadTime > 0 && w.pellets >= 1 && w.range > 0);
  check(`${id} interval matches RPM`, near(shotIntervalSeconds(w), 60 / w.fireRate, 1e-9));
}
check('AR-01 close damage', falloffDamage(WEAPONS['AR-01'], 10) === 34);
check('AR-01 max-range falloff', near(falloffDamage(WEAPONS['AR-01'], 70), 34 * 0.45));
check('SG-05 total pellet damage', WEAPONS['SG-05'].damage * WEAPONS['SG-05'].pellets === 104);
check('Primary list complete', PRIMARY_WEAPONS.length === 5);

console.log('== Ranks ==');
check('Ranks ascending', RANKS.every((r, i) => i === 0 || r.minRR > RANKS[i - 1].minRR));
check('rankForRR boundaries', rankForRR(0).name === 'Recruit' && rankForRR(100).name === 'Bronze' && rankForRR(99999).name === 'X-Champion');
check('nextRank at max is null', nextRank(99999) === null);
const rrWin = computeRRDelta({ won: true, roundsFor: 7, roundsAgainst: 3, playerRounds: 10, kills: 12, deaths: 8, objectivesDone: 1, placement: false });
const rrLossFarm = computeRRDelta({ won: false, roundsFor: 3, roundsAgainst: 7, playerRounds: 10, kills: 25, deaths: 20, objectivesDone: 0, placement: false });
check('Win grants RR', rrWin > 0, `got ${rrWin}`);
check('Kill-farming loss still loses RR', rrLossFarm < 0, `got ${rrLossFarm}`);
check('API/shared RR parity', rrWin === apiRRDelta({ won: true, roundsFor: 7, roundsAgainst: 3, playerRounds: 10, kills: 12, deaths: 8, objectivesDone: 1, placement: false })
  && rrLossFarm === apiRRDelta({ won: false, roundsFor: 3, roundsAgainst: 7, playerRounds: 10, kills: 25, deaths: 20, objectivesDone: 0, placement: false }));
check('API/shared MMR parity', computeMMR(1000, true, 1200, 1000) === apiMMR(1000, true, 1200, 1000));
check('API/shared rank parity', rankForRR(850).name === apiRankForRR(850).name);

console.log('== X-Core state machine ==');
{
  const s = createXCoreState();
  let sideSwitchSeen = false;
  for (let i = 0; i < 6; i++) { const r = applyRoundWin(s, i % 2 === 0 ? 'ATK' : 'DEF'); if (r.sideSwitch) sideSwitchSeen = true; }
  check('Side switch after round 6', sideSwitchSeen && s.round === 7);
  // 3-3 after six alternating rounds; trade wins to 6-6 → overtime
  for (let i = 0; i < 6; i++) applyRoundWin(s, i % 2 === 0 ? 'ATK' : 'DEF');
  check('6-6 enters overtime', s.inOvertime && s.atkScore === 6 && s.defScore === 6, JSON.stringify(s));
  let r = applyRoundWin(s, 'ATK');
  check('Single OT win does not finish', !r.matchFinished);
  r = applyRoundWin(s, 'DEF');
  check('Split OT rounds reset streak', !r.matchFinished && s.otStreak === 1);
  applyRoundWin(s, 'ATK');
  r = applyRoundWin(s, 'ATK');
  check('Two consecutive OT wins finish match', r.matchFinished && s.winner === 'ATK');
}
{
  const s = createXCoreState();
  let last;
  for (let i = 0; i < 7; i++) last = applyRoundWin(s, 'ATK');
  check('7-0 regulation win', last!.matchFinished && s.winner === 'ATK' && s.atkScore === 7);
}

console.log('== Map integrity ==');
check('Map dimensions 72x64x8', MAP.widthX === 72 && MAP.lengthZ === 64 && MAP.height === 8);
check('All colliders finite', STATIC_COLLIDERS.every((c) => [c.x, c.z, c.w, c.d, c.y0, c.y1].every(Number.isFinite) && c.w > 0 && c.d > 0 && c.y1 > c.y0));
check('Colliders within facility', STATIC_COLLIDERS.every((c) => c.x - c.w / 2 >= -37.5 && c.x + c.w / 2 <= 37.5 && c.z - c.d / 2 >= -33.5 && c.z + c.d / 2 <= 33.5 && c.y1 <= 8));
const statics = STATIC_COLLIDERS;
for (const [label, spawns] of [['attacker', ATTACKER_SPAWNS], ['defender', DEFENDER_SPAWNS]] as const) {
  for (const [i, sp] of spawns.entries()) {
    check(`${label} spawn ${i} is clear`, !collidesAt(statics, sp.x, sp.z, 0, 0.42, 1.8), `at ${sp.x},${sp.z}`);
  }
}
for (const o of OBJECTIVES) {
  check(`Objective ${o.id} reachable (not inside a collider)`, !collidesAt(statics, o.x, o.z, 0, 0.42, 1.8), `at ${o.x},${o.z}`);
}

console.log('== Waypoints ==');
{
  const doorsOpen = () => true;
  const doorsClosed = () => false;
  const from = nearestWaypoint(ATTACKER_SPAWNS[1].x, ATTACKER_SPAWNS[1].z).id;
  const alpha = nearestWaypoint(OBJECTIVES[0].x, OBJECTIVES[0].z).id;
  const bravo = nearestWaypoint(OBJECTIVES[1].x, OBJECTIVES[1].z).id;
  check('Path spawn → Alpha (doors open)', findPath(from, alpha, doorsOpen).length > 1);
  check('Path spawn → Bravo (doors open)', findPath(from, bravo, doorsOpen).length > 1);
  check('Path spawn → Alpha (doors closed, alternate route)', findPath(from, alpha, doorsClosed).length > 1);
  check('Path spawn → Bravo (doors closed, alternate route)', findPath(from, bravo, doorsClosed).length > 1);
  // Every waypoint reachable from spawn with doors open
  let allReachable = true;
  for (const w of WAYPOINTS) if (findPath(from, w.id, doorsOpen).length === 0) { allReachable = false; console.log(`  unreachable: ${w.id}`); }
  check('All waypoints reachable', allReachable);
}

console.log('== Protocol validators ==');
check('Valid input accepted', isValidInput({ type: 'input', seq: 1, moveX: 0.5, moveZ: 1, yaw: 1.2, pitch: 0.1, jump: false, sprint: false, crouch: false, fire: false, ads: false }));
check('Overspeed axes rejected', !isValidInput({ type: 'input', seq: 1, moveX: 5, moveZ: 0, yaw: 0, pitch: 0 } as never));
check('Impossible pitch rejected', !isValidInput({ type: 'input', seq: 1, moveX: 0, moveZ: 0, yaw: 0, pitch: 9 } as never));
check('Teleport movement rejected', !isPlausibleMovement(0, 0, 0, 50, 0, 0, 0.05));
check('Normal movement plausible', isPlausibleMovement(0, 0, 0, 0.3, 0, 0.2, 0.1));

console.log('== Physics ==');
{
  // Walking west into the Security Corridor wall (x=-18, z=-9.5 segment) must stop.
  const body: BodyState = { x: -16.2, y: 0, z: -9.5, vy: 0, grounded: true };
  for (let i = 0; i < 30; i++) moveBody(statics, body, -0.12, 0, 0.42, 1.8, -21, 1 / 60);
  check('Wall blocks movement', body.x > -17.55, `x=${body.x.toFixed(2)} (wall face -17.5, radius .42 → stop ≈ -17.08)`);
  check('Body stays grounded', body.grounded && body.y === 0);
  const hit = raycastWorld(statics, -20, 1.6, -9.5, 1, 0, 0, 20);
  check('Ray hits corridor wall', !!hit && hit.colliderId === 'seccorr_b' && Math.abs(hit.distance - 1.5) < 0.05, JSON.stringify(hit));
  check('LOS blocked by wall', !hasLineOfSight(statics, -20, 1.6, -9.5, 0, 1.6, -9.5));
  check('LOS through archway gap', hasLineOfSight(statics, -20, 1.6, -18, -10, 1.6, -18));
  check('Reactor core blocks LOS', !hasLineOfSight(statics, -6, 1.6, 0, 6, 1.6, 0));
}

console.log('== Duel map (1v1 bundle) ==');
check('Duel map is half-size 36x32', DUEL_BUNDLE.widthX === 36 && DUEL_BUNDLE.lengthZ === 32);
check('Duel colliders inside duel bounds', DUEL_BUNDLE.colliders.every((c) => c.x - c.w / 2 >= DUEL_BUNDLE.bounds.minX - 1 && c.x + c.w / 2 <= DUEL_BUNDLE.bounds.maxX + 1 && c.z - c.d / 2 >= DUEL_BUNDLE.bounds.minZ - 1 && c.z + c.d / 2 <= DUEL_BUNDLE.bounds.maxZ + 1));
for (const [label, spawns] of [['duel attacker', DUEL_BUNDLE.attackerSpawns], ['duel defender', DUEL_BUNDLE.defenderSpawns]] as const) {
  for (const [i, sp] of spawns.entries()) {
    check(`${label} spawn ${i} is clear`, !collidesAt(DUEL_BUNDLE.colliders, sp.x, sp.z, 0, 0.42, 1.8), `at ${sp.x},${sp.z}`);
  }
}
{
  const from = nearestWaypoint(DUEL_BUNDLE.attackerSpawns[1].x, DUEL_BUNDLE.attackerSpawns[1].z, DUEL_BUNDLE.waypoints).id;
  const gem = nearestWaypoint(DUEL_BUNDLE.gemPos.x, DUEL_BUNDLE.gemPos.z, DUEL_BUNDLE.waypoints).id;
  const east = nearestWaypoint(DUEL_BUNDLE.defenderSpawns[1].x, DUEL_BUNDLE.defenderSpawns[1].z, DUEL_BUNDLE.waypoints).id;
  check('Duel path spawn → GEM (doors closed)', findPath(from, gem, () => false, DUEL_BUNDLE.edges).length > 1);
  check('Duel path spawn → east spawn (doors closed)', findPath(from, east, () => false, DUEL_BUNDLE.edges).length > 1);
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.error('FAILURES:\n' + failures.join('\n'));
  process.exit(1);
}
console.log('ALL CHECKS PASSED');
