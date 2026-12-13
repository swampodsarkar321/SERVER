import * as THREE from 'three';
import type { BoxCollider, TeamSide, WeaponId, OperatorId, WaypointNode, WaypointEdge } from '@shared/types.js';
import { WEAPONS, shotIntervalSeconds } from '@shared/weapons.js';
import { nearestWaypoint, findPath, waypointById, WAYPOINTS, WAYPOINT_EDGES } from '@shared/mapConfig.js';
import { moveBody, type BodyState } from './Collision.js';
import { SoldierModel, yawFromDir } from './Soldier.js';

export type BotSpeedMode = 'hold' | 'walk' | 'sprint' | 'crouch';

const SPEED: Record<BotSpeedMode, number> = { hold: 0, walk: 3.4, sprint: 5.6, crouch: 1.9 };

/**
 * AI combatant. Movement follows the shared waypoint graph (BFS, door-aware),
 * combat cadence/ammo/reload is enforced here, hit resolution lives in Game
 * (so player and bots share identical damage rules).
 */
export class Bot {
  readonly id: string;
  readonly name: string;
  side: TeamSide;            // current role (swaps at side switch)
  readonly operator: OperatorId;
  readonly weaponId: WeaponId;
  readonly skill: number;    // 0..1 aim/reaction scaling per bot
  model: SoldierModel;
  body: BodyState = { x: 0, y: 0, z: 0, vy: 0, grounded: true };
  yaw = 0;                   // model yaw (atan2(dx,dz) convention)
  pitch = 0;
  alive = false;
  hp = 100; armor = 50;
  magAmmo: number; reserveAmmo: number;
  reloading = 0;             // seconds remaining
  crouching = false;
  speedMode: BotSpeedMode = 'hold';
  currentSpeed = 0;
  // combat timers
  reactionLeft = 0;
  burstLeft = 0;
  burstPause = 0;
  nextShotAt = 0;
  hasLOS = false;
  losTargetPos: { x: number; y: number; z: number } | null = null;
  losTargetId: string | null = null;
  // navigation
  private pathNodes: { x: number; z: number }[] = [];
  private goalKey = '';
  private stuckTime = 0;
  private lastPos = { x: 0, z: 0 };
  /** Navigation graph (BLACKSITE by default; DUEL bundle for 1v1 modes). */
  navNodes: readonly WaypointNode[] = WAYPOINTS;
  navEdges: readonly WaypointEdge[] = WAYPOINT_EDGES;
  /** Generic mission tag set by Game (e.g. 'plant', 'defuse', 'hold_site') */
  mission = 'patrol';
  objectiveId: 'ALPHA' | 'BRAVO' | null = null;
  reachedGoal = false;

  constructor(id: string, name: string, side: TeamSide, operator: OperatorId, weaponId: WeaponId, skill: number) {
    this.id = id; this.name = name; this.side = side; this.operator = operator;
    this.weaponId = weaponId; this.skill = skill;
    this.model = new SoldierModel(side, name);
    const w = WEAPONS[weaponId];
    this.magAmmo = w.magazine; this.reserveAmmo = w.reserveAmmo;
  }

  get height(): number { return this.crouching ? 1.25 : 1.8; }
  get eyeY(): number { return this.body.y + (this.crouching ? 1.05 : 1.58); }
  get pos(): { x: number; y: number; z: number } { return this.body; }
  get weapon() { return WEAPONS[this.weaponId]; }

  teleport(x: number, z: number, yawDeg: number): void {
    this.body = { x, y: 0, z, vy: 0, grounded: true };
    const yawRad = THREE.MathUtils.degToRad(yawDeg);
    // spawn yawDeg compass-style (90 = facing -Z? we define: dir = (sin? ) — use model convention directly below)
    this.yaw = yawRad;
    this.pitch = 0;
    this.hp = 100; this.armor = 50; this.alive = true;
    const w = this.weapon;
    this.magAmmo = w.magazine; this.reserveAmmo = w.reserveAmmo;
    this.reloading = 0; this.crouching = false;
    this.pathNodes = []; this.goalKey = ''; this.reachedGoal = false;
    this.reactionLeft = 0; this.burstLeft = 0; this.burstPause = 0;
    this.model.revive();
    this.syncModel(0);
  }

  die(): void {
    this.alive = false;
    this.hp = 0;
    this.model.kill();
    this.model.setHealthFrac(0);
  }

  /** Apply damage with armour absorbing half until depleted. Returns HP damage dealt. */
  applyDamage(raw: number): number {
    if (!this.alive) return 0;
    let remaining = raw;
    if (this.armor > 0) {
      const absorbed = Math.min(this.armor, remaining * 0.5 / 0.5); // armor pool absorbs 50% of incoming
      const absorbAmt = Math.min(this.armor, remaining * 0.5);
      void absorbed;
      this.armor = Math.max(0, this.armor - absorbAmt);
      remaining -= absorbed;
    }
    this.hp -= remaining;
    this.model.setHealthFrac(Math.max(0, this.hp / 100));
    if (this.hp <= 0) { this.hp = 0; this.die(); }
    return remaining;
  }

  /** Face a world point with limited turn speed (skill-scaled). */
  aimAt(tx: number, ty: number, tz: number, dt: number): void {
    const dx = tx - this.body.x, dz = tz - this.body.z;
    const targetYaw = yawFromDir(dx, dz);
    let diff = targetYaw - this.yaw;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    const turn = (2.2 + this.skill * 2.4) * dt;
    this.yaw += THREE.MathUtils.clamp(diff, -turn, turn);
    const horiz = Math.sqrt(dx * dx + dz * dz);
    const targetPitch = horiz > 0.01 ? Math.atan2(ty - this.eyeY, horiz) : 0;
    this.pitch += (targetPitch - this.pitch) * Math.min(1, dt * 7);
  }

  /**
   * Navigate toward a goal (world coords) using the waypoint graph.
   * `isDoorOpen` lets BFS avoid closed doors; if no route exists the bot moves
   * as far as its current path takes it and re-plans next frame.
   */
  moveToward(
    goal: { x: number; z: number } | null, mode: BotSpeedMode,
    colliders: readonly BoxCollider[], isDoorOpen: (id: string) => boolean, dt: number,
  ): boolean {
    this.speedMode = mode;
    this.crouching = mode === 'crouch';
    this.reachedGoal = false;
    if (!goal || mode === 'hold') { this.currentSpeed = 0; this.updateModel(dt); return true; }

    const key = `${Math.round(goal.x * 2)}:${Math.round(goal.z * 2)}`;
    if (key !== this.goalKey || this.pathNodes.length === 0) {
      this.goalKey = key;
      const from = nearestWaypoint(this.body.x, this.body.z, this.navNodes);
      const to = nearestWaypoint(goal.x, goal.z, this.navNodes);
      const path = findPath(from.id, to.id, isDoorOpen, this.navEdges);
      this.pathNodes = path.map((id) => {
        const n = this.navNodes.find((w) => w.id === id) ?? waypointById(id);
        return { x: n.x, z: n.z };
      });
      this.pathNodes.push({ x: goal.x, z: goal.z });
    }

    let target = this.pathNodes[0];
    // Skip nodes we are basically on top of (but always keep the final goal node).
    while (this.pathNodes.length > 1 && target) {
      const d = Math.hypot(target.x - this.body.x, target.z - this.body.z);
      if (d < 0.9) { this.pathNodes.shift(); target = this.pathNodes[0]; }
      else break;
    }
    if (!target) { this.currentSpeed = 0; this.reachedGoal = true; this.updateModel(dt); return true; }

    const dx = target.x - this.body.x, dz = target.z - this.body.z;
    const dist = Math.hypot(dx, dz);
    const isFinal = this.pathNodes.length === 1;
    if (isFinal && dist < 0.55) {
      this.currentSpeed = 0; this.reachedGoal = true; this.updateModel(dt); return true;
    }
    const sp = SPEED[mode] * this.weapon.moveSpeedFactor;
    const ux = (dx / dist) * sp, uz = (dz / dist) * sp;
    const before = { x: this.body.x, z: this.body.z };
    moveBody(colliders, this.body, ux * dt, uz * dt, 0.42, this.height, -20, dt);
    this.currentSpeed = dt > 0 ? Math.hypot(this.body.x - before.x, this.body.z - before.z) / dt : 0;

    // Stuck detection: re-plan path (door may have changed, crate corner etc.)
    if (Math.hypot(this.body.x - this.lastPos.x, this.body.z - this.lastPos.z) < 0.05) {
      this.stuckTime += dt;
      if (this.stuckTime > 0.7) { this.pathNodes = []; this.goalKey = ''; this.stuckTime = 0; }
    } else this.stuckTime = 0;
    this.lastPos = { x: this.body.x, z: this.body.z };

    // Face movement direction when not aiming at a target
    if (!this.hasLOS) {
      const ty = yawFromDir(this.body.x - before.x, this.body.z - before.z);
      if (this.currentSpeed > 0.3) {
        let diff = ty - this.yaw;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        this.yaw += diff * Math.min(1, dt * 6);
        this.pitch *= 0.8;
      }
    }
    this.updateModel(dt);
    return this.reachedGoal;
  }

  /** Reload bookkeeping. Returns true when a reload just completed this frame. */
  updateReload(dt: number): boolean {
    if (this.reloading > 0) {
      this.reloading -= dt;
      if (this.reloading <= 0) {
        const w = this.weapon;
        const need = w.magazine - this.magAmmo;
        const take = Math.min(need, this.reserveAmmo);
        this.magAmmo += take; this.reserveAmmo -= take;
        return true;
      }
    }
    return false;
  }

  startReload(): void {
    const w = this.weapon;
    if (this.reloading > 0 || this.magAmmo >= w.magazine || this.reserveAmmo <= 0) return;
    this.reloading = w.reloadTime * (0.85 + (1 - this.skill) * 0.3);
  }

  /**
   * Combat cadence: reaction delay after first LOS, bursts with pauses.
   * Returns true on frames where a shot should be resolved by Game.
   */
  updateCombat(dt: number, now: number, engaged: boolean): boolean {
    this.updateReload(dt);
    if (!this.alive || this.reloading > 0) return false;
    if (!engaged || !this.losTargetPos) {
      this.reactionLeft = 0.3 + (1 - this.skill) * 0.5;
      this.burstLeft = 0; this.burstPause = 0;
      return false;
    }
    if (this.reactionLeft > 0) { this.reactionLeft -= dt; return false; }
    if (this.burstPause > 0) { this.burstPause -= dt; return false; }
    if (this.burstLeft <= 0) this.burstLeft = 3 + Math.floor(Math.random() * 4);
    if (now < this.nextShotAt) return false;
    if (this.magAmmo <= 0) { this.startReload(); return false; }

    const w = this.weapon;
    this.nextShotAt = now + shotIntervalSeconds(w) * (0.9 + Math.random() * 0.25);
    this.magAmmo--;
    this.burstLeft--;
    if (this.burstLeft <= 0) this.burstPause = 0.55 + Math.random() * 0.8;
    if (this.magAmmo <= 0) this.startReload();
    return true;
  }

  muzzleWorld(out: THREE.Vector3): THREE.Vector3 {
    return this.model.muzzle.getWorldPosition(out);
  }

  syncModel(_dt: number): void {
    this.model.group.position.set(this.body.x, this.body.y, this.body.z);
  }

  private updateModel(dt: number): void {
    this.model.group.position.set(this.body.x, this.body.y, this.body.z);
    this.model.update(dt, this.currentSpeed, this.crouching || this.body.y > 0.01 ? this.crouching : false, -this.pitch, this.yaw);
  }
}
