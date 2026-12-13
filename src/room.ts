import { Room, type Client } from 'colyseus';
import {
  WEAPONS, falloffDamage, shotIntervalSeconds, computeRRDelta,
  createXCoreState, applyRoundWin,
  getMapBundle,
  moveBody, raycastWorld, raycastCapsule,
  isValidInput, sanitizeChat,
  type BoxCollider, type TeamSide, type WeaponId, type WeaponSlot, type XCoreState, type BodyState, type MapBundle,
} from '../../../packages/shared/src/index.js';

/**
 * Authoritative X-Core room.
 *
 * Trust model: clients send ONLY raw inputs (move axes, look angles, fire/reload/
 * switch/interact intents). The server integrates movement through the shared
 * physics, enforces fire-rate/magazine/reload/cooldown rules, raycasts shots
 * itself (shared raycast code) and owns every match outcome. A modified client
 * can at most miss its shots — it cannot fabricate kills, damage or RR.
 * Look convention: yaw = compass radians (0 = -Z/north, +PI/2 = +X/east), pitch = radians up.
 */

interface ServerPlayer {
  id: string;
  name: string;
  side: TeamSide;
  body: BodyState;
  yaw: number;
  pitch: number;
  hp: number;
  armor: number;
  alive: boolean;
  primary: WeaponId;
  secondary: WeaponId;
  slot: WeaponSlot;
  mags: Record<WeaponSlot, { mag: number; reserve: number }>;
  reloadingUntil: number;
  reloadSlot: WeaponSlot | null;
  lastShotAt: number;
  prevFire: boolean;
  lastSeq: number;
  lastInputAt: number;
  input: { moveX: number; moveZ: number; jump: boolean; sprint: boolean; crouch: boolean; fire: boolean; ads: boolean };
  kills: number; deaths: number; headshots: number; objectivesDone: number;
  abilityCdUntil: number;
  operatorId: string;
  channel: { kind: 'plant' | 'defuse'; siteId: string; progress: number; lastAt: number } | null;
  stunUntil: number;
  violations: number;
  lastChatAt: number;
  placement: boolean;
  crouching: boolean;
  /** Stable per-player recovery token (survives session changes within a room). */
  recoverToken: string;
  disconnected: boolean;
}

interface BarrierEnt { id: string; x: number; z: number; w: number; d: number; hp: number; expiresAt: number; team: TeamSide; }
interface PuckEnt { x: number; z: number; radius: number; expiresAt: number; team: TeamSide; lastPingAt: number; }

const BREACH_STATIC_IDS = new Set(['alpha_west_a', 'bravo_west_a']);

export class XCoreRoom extends Room {
  private players = new Map<string, ServerPlayer>();
  private joinOrder: string[] = [];
  private match: XCoreState = createXCoreState(7, 13);
  private phase: 'waiting' | 'pre_round' | 'active' | 'planted' | 'round_end' | 'match_end' = 'waiting';
  private phaseEndsAt = 0;
  private roundEndsAt = 0;
  private detonationEndsAt = 0;
  private plantedSite: string | null = null;
  private chosenSite = 'ALPHA';
  private doorsOpen: Record<string, boolean> = { door_security: false, door_alpha: false, door_bravo: false };
  private breachIntact: Record<string, boolean> = { breach_alpha: true, breach_bravo: true };
  private coverRaised: Record<string, boolean> = { cover_north: false, cover_south: false };
  private lightsOn = true;
  private barriers: BarrierEnt[] = [];
  private pucks: PuckEnt[] = [];
  private sensorCooldown = new Map<string, number>();
  private spectators = new Set<string>();
  private started = false;
  private createOptions: { allowPartialStart?: boolean; ranked?: boolean; map?: string } = {};
  /** Ranked queue (1v1): both real players must connect — bots never fill ranked. */
  private rankedQueue = false;
  private bundle: MapBundle = getMapBundle('blacksite');

  /** Players required to start: ranked 1v1 = 2, everything else = 6 (3v3 rooms). */
  private get queueNeeded(): number { return this.rankedQueue ? 2 : 6; }
  // GEM DUEL: mid gem pickup/carrier state (server-authoritative for ranked online).
  private gemMode = false;
  private gemCarrierId: string | null = null;
  private gemX = 0;
  private gemZ = 0;
  private pendingDraw = false;

  onCreate(options: { roundsToWin?: number; maxRounds?: number; roundSeconds?: number; detonationSeconds?: number; allowPartialStart?: boolean; ranked?: boolean; map?: string; gem?: boolean } = {}): void {
    this.createOptions = options;
    this.rankedQueue = options.ranked === true;
    this.bundle = getMapBundle(options.map === 'duel' ? 'duel' : 'blacksite');
    this.gemMode = options.gem === true;
    this.gemX = this.bundle.gemPos.x;
    this.gemZ = this.bundle.gemPos.z;
    // Player slots + headroom for drone spectators (Colyseus counts every client).
    this.maxClients = this.queueNeeded + 4;
    this.match = createXCoreState(options.roundsToWin ?? 7, options.maxRounds ?? 13);
    this.setSimulationInterval((_dtMs: number) => this.tick(), 50); // 20 Hz snapshots, configurable via SNAPSHOT_MS env in index.ts tick divisor
    this.onMessage('input', (client: Client, msg: Record<string, unknown>) => this.onInput(client, msg));
    this.onMessage('reload', (client: Client) => this.startReload(client.sessionId));
    this.onMessage('weaponSwitch', (client: Client, msg: { slot?: WeaponSlot }) => {
      const p = this.players.get(client.sessionId);
      if (p && (msg?.slot === 'primary' || msg?.slot === 'secondary')) {
        p.slot = msg.slot; p.reloadSlot = null; p.reloadingUntil = 0;
      }
    });
    this.onMessage('interact', (client: Client, msg: { action?: string; targetId?: string }) => this.onInteract(client, msg ?? {}));
    this.onMessage('ability', (client: Client, msg: { operatorId?: string }) => this.onAbility(client, msg?.operatorId ?? ''));
    this.onMessage('chat', (client: Client, msg: { text?: string }) => this.onChat(client, msg?.text ?? ''));
    console.log(`[xcore] room ${this.roomId} created`);
  }

  onJoin(client: Client, options: { name?: string; primary?: WeaponId; secondary?: WeaponId; operator?: string; placement?: boolean; recoverToken?: string; spectator?: boolean } = {}): void {
    // Drone spectator (official tournament broadcast): view-only, never counted as a player.
    if (options.spectator === true) {
      this.spectators.add(client.sessionId);
      const dispName = sanitizeChat(options.name ?? 'DRONE').slice(0, 24) || 'DRONE';
      client.send('system', { text: 'Drone spectator connected — view only.' });
      this.broadcast('system', { text: `${dispName} entered drone view.` });
      console.log(`[xcore] spectator ${dispName} (${client.sessionId}) joined (drone view)`);
      this.broadcastSnapshot();
      return;
    }
    // ---- Room recovery: same recoverToken + a disconnected slot → rebind the
    // existing player record (side, stats, position) to the new session. This covers
    // reconnects after the Colyseus reconnection window or a server wake-from-sleep,
    // as long as the room itself is still joinable.
    const token = typeof options.recoverToken === 'string' && options.recoverToken.length >= 8 ? options.recoverToken : '';
    if (token) {
      const existing = [...this.players.values()].find((p) => p.recoverToken === token);
      if (existing && existing.disconnected) {
        const oldId = existing.id;
        this.players.delete(oldId);
        this.joinOrder = this.joinOrder.map((id) => (id === oldId ? client.sessionId : id));
        existing.id = client.sessionId;
        existing.disconnected = false;
        existing.channel = null;
        existing.input = { moveX: 0, moveZ: 0, jump: false, sprint: false, crouch: false, fire: false, ads: false };
        existing.lastInputAt = Date.now();
        this.players.set(client.sessionId, existing);
        console.log(`[xcore] ${existing.name} recovered session via token (old ${oldId} → ${client.sessionId}, side ${existing.side})`);
        client.send('system', { text: `Session recovered — welcome back, ${existing.name}.` });
        this.broadcast('system', { text: `${existing.name} reconnected and recovered their spot.` });
        this.broadcastSnapshot();
        this.broadcastQueue();
        return;
      }
    }
    const atkCount = [...this.players.values()].filter((p) => p.side === 'ATK').length;
    const defCount = this.players.size - atkCount;
    const side: TeamSide = atkCount <= defCount ? 'ATK' : 'DEF';
    const spawns = side === 'ATK' ? this.bundle.attackerSpawns : this.bundle.defenderSpawns;
    const spawn = spawns[this.joinOrder.length % spawns.length];
    const primary = (options.primary && WEAPONS[options.primary]?.slot === 'primary' ? options.primary : 'AR-01') as WeaponId;
    const secondary = (options.secondary && WEAPONS[options.secondary] ? options.secondary : 'P-01') as WeaponId;
    const p: ServerPlayer = {
      id: client.sessionId,
      name: sanitizeChat(options.name ?? 'OPERATOR').slice(0, 20) || 'OPERATOR',
      side,
      body: { x: spawn.x, y: 0, z: spawn.z, vy: 0, grounded: true },
      yaw: (spawn.yawDeg * Math.PI) / 180,
      pitch: 0,
      hp: 100, armor: 50, alive: true,
      primary, secondary, slot: 'primary',
      mags: {
        primary: { mag: WEAPONS[primary].magazine, reserve: WEAPONS[primary].reserveAmmo },
        secondary: { mag: WEAPONS[secondary].magazine, reserve: WEAPONS[secondary].reserveAmmo },
      },
      reloadingUntil: 0, reloadSlot: null,
      lastShotAt: 0, prevFire: false, lastSeq: -1, lastInputAt: Date.now(),
      input: { moveX: 0, moveZ: 0, jump: false, sprint: false, crouch: false, fire: false, ads: false },
      kills: 0, deaths: 0, headshots: 0, objectivesDone: 0,
      abilityCdUntil: 0, operatorId: options.operator ?? 'BREACHER',
      channel: null, stunUntil: 0, violations: 0, lastChatAt: 0,
      placement: options.placement === true,
      crouching: false,
      recoverToken: token,
      disconnected: false,
    };
    this.players.set(client.sessionId, p);
    this.joinOrder.push(client.sessionId);
    console.log(`[xcore] ${p.name} (${client.sessionId}) joined as ${side} — ${this.players.size}/${this.queueNeeded}`);
    client.send('system', { text: `Welcome ${p.name}. You are ${side === 'ATK' ? 'ATTACKER' : 'DEFENDER'}.` });
    this.maybeStartMatch();
    this.broadcastSnapshot();
    this.broadcastQueue();
  }

  async onLeave(client: Client): Promise<void> {
    if (this.spectators.delete(client.sessionId)) {
      this.broadcast('system', { text: 'A drone spectator left.' });
      return;
    }
    const p = this.players.get(client.sessionId);
    if (p) {
      // Generous window: free-tier hosts spin down, and the first post-wake clock jump
      // can eat short windows. 120s covers a typical wake + client retry cycle.
      p.disconnected = true;
      console.log(`[xcore] ${p.name} disconnected — awaiting reconnection (120s)`);
      try {
        await this.allowReconnection(client, 120);
        p.disconnected = false;
        console.log(`[xcore] ${p.name} reconnected (same session)`);
        return;
      } catch {
        console.log(`[xcore] ${p.name} did not reconnect — removed`);
      }
    }
    this.players.delete(client.sessionId);
    this.joinOrder = this.joinOrder.filter((id) => id !== client.sessionId);
    this.broadcast('system', { text: `${p?.name ?? 'A player'} left the match.` });
    this.broadcastSnapshot();
    this.broadcastQueue();
    this.checkRoundElimination();
  }

  onDispose(): void {
    console.log(`[xcore] room ${this.roomId} disposed`);
  }

  // ---------------------------------------------------------------- messages
  private onInput(client: Client, msg: Record<string, unknown>): void {
    const p = this.players.get(client.sessionId);
    if (!p) return;
    const input = msg as { type?: string; seq?: number; moveX?: number; moveZ?: number; yaw?: number; pitch?: number; jump?: boolean; sprint?: boolean; crouch?: boolean; fire?: boolean; ads?: boolean };
    if (!isValidInput(input as never)) {
      p.violations++;
      if (p.violations === 3 || p.violations === 10) console.warn(`[anticheat] invalid input from ${p.name} (violations=${p.violations})`);
      return;
    }
    const seq = input.seq as number;
    if (seq <= p.lastSeq) { p.violations++; return; } // replay/duplicate protection
    p.lastSeq = seq;
    p.lastInputAt = Date.now();
    p.yaw = input.yaw as number;
    p.pitch = input.pitch as number;
    p.input = {
      moveX: input.moveX as number, moveZ: input.moveZ as number,
      jump: input.jump === true, sprint: input.sprint === true,
      crouch: input.crouch === true, fire: input.fire === true, ads: input.ads === true,
    };
    p.crouching = p.input.crouch;
  }

  private onChat(client: Client, text: string): void {
    const p = this.players.get(client.sessionId);
    if (!p) return;
    const now = Date.now();
    if (now - p.lastChatAt < 800) return; // rate limit
    p.lastChatAt = now;
    const clean = sanitizeChat(text);
    if (!clean.trim()) return;
    this.broadcast('chat', { from: p.name, fromId: p.id, text: clean });
  }

  private startReload(id: string): void {
    const p = this.players.get(id);
    if (!p || !p.alive || p.reloadSlot) return;
    const def = WEAPONS[p.slot === 'primary' ? p.primary : p.secondary];
    const m = p.mags[p.slot];
    if (m.mag >= def.magazine || m.reserve <= 0) return;
    p.reloadSlot = p.slot;
    p.reloadingUntil = Date.now() + def.reloadTime * 1000;
  }

  private onInteract(client: Client, msg: { action?: string; targetId?: string }): void {
    const p = this.players.get(client.sessionId);
    if (!p || !p.alive) return;
    const now = Date.now();
    if (msg.action === 'terminal' && msg.targetId) { this.toggleTerminal(p, msg.targetId); return; }
    if (msg.action === 'gem' && this.gemMode && this.phase === 'active' && !this.gemCarrierId) {
      if (Math.hypot(this.gemX - p.body.x, this.gemZ - p.body.z) < 2.1) {
        this.gemCarrierId = p.id;
        p.armor = Math.min(100, p.armor + 50);
        p.objectivesDone++;
        this.broadcast('system', { text: `${p.name} took the GEM (+speed +damage +armor)` });
      } else {
        p.violations++;
      }
      return;
    }
    if (msg.action === 'plant' && this.phase === 'active' && p.side === 'ATK') {
      const site = this.bundle.objectives.find((o) => o.id === msg.targetId);
      if (site && Math.hypot(site.x - p.body.x, site.z - p.body.z) < site.radius + 0.5) {
        if (!p.channel || p.channel.kind !== 'plant' || p.channel.siteId !== site.id) p.channel = { kind: 'plant', siteId: site.id, progress: 0, lastAt: now };
        p.channel.lastAt = now;
      }
      return;
    }
    if (msg.action === 'defuse' && this.phase === 'planted' && p.side === 'DEF') {
      const site = this.bundle.objectives.find((o) => o.id === this.plantedSite);
      if (site && msg.targetId === site.id && Math.hypot(site.x - p.body.x, site.z - p.body.z) < site.radius + 0.5) {
        if (!p.channel || p.channel.kind !== 'defuse') p.channel = { kind: 'defuse', siteId: site.id, progress: 0, lastAt: now };
        p.channel.lastAt = now;
      }
    }
  }

  private toggleTerminal(p: ServerPlayer, terminalId: string): void {
    if (this.phase === 'pre_round' || this.phase === 'match_end') return;
    const t = this.bundle.terminals.find((x) => x.id === terminalId);
    if (!t) return;
    if (Math.hypot(t.x - p.body.x, t.z - p.body.z) > 3.2) { p.violations++; return; } // must stand at the terminal
    if (t.controls.startsWith('door')) this.doorsOpen[t.controls] = !this.doorsOpen[t.controls];
    else if (t.controls === 'lights') this.lightsOn = !this.lightsOn;
    else this.coverRaised[t.controls] = !this.coverRaised[t.controls];
    this.broadcast('terrainSync', { targetId: t.controls, by: p.name, doorsOpen: this.doorsOpen, coverRaised: this.coverRaised, lightsOn: this.lightsOn });
    this.broadcast('system', { text: `${p.name} used ${t.label}` });
  }

  private onAbility(client: Client, operatorId: string): void {
    const p = this.players.get(client.sessionId);
    if (!p || !p.alive) return;
    const now = Date.now();
    if (now < p.abilityCdUntil) { p.violations++; return; }
    const cd = operatorId === 'SENTINEL' ? 45000 : 40000;
    if (operatorId === 'BREACHER') {
      // breach panel first, else door blast
      for (const b of this.bundle.breach) {
        if (this.breachIntact[b.id] && Math.hypot(b.x - p.body.x, b.z - p.body.z) < 3.6) {
          this.breachIntact[b.id] = false;
          p.abilityCdUntil = now + cd;
          p.objectivesDone += 0;
          this.broadcast('terrainSync', { targetId: b.id, breached: true, by: p.name, breachIntact: this.breachIntact });
          this.broadcast('system', { text: `BREACH at ${b.label} — blown by ${p.name}` });
          return;
        }
      }
      const doorSpots: Record<string, [number, number]> = { door_security: [-18, 0], door_alpha: [12, -18], door_bravo: [12, 18] };
      for (const [doorId, [dx, dz]] of Object.entries(doorSpots)) {
        if (!this.doorsOpen[doorId] && Math.hypot(dx - p.body.x, dz - p.body.z) < 3.8) {
          this.doorsOpen[doorId] = true;
          p.abilityCdUntil = now + cd;
          for (const e of this.players.values()) {
            if (e.side !== p.side && Math.hypot(e.body.x - dx, e.body.z - dz) < 6) e.stunUntil = now + 1500;
          }
          this.broadcast('terrainSync', { targetId: doorId, forcedOpen: true, by: p.name, doorsOpen: this.doorsOpen });
          this.broadcast('system', { text: `${p.name} breached a door open` });
          return;
        }
      }
      client.send('system', { text: 'No breach panel or closed door within range.' });
      return;
    }
    if (operatorId === 'SENTINEL') {
      const fx = Math.sin(p.yaw), fz = -Math.cos(p.yaw);
      const bx = p.body.x + fx * 2, bz = p.body.z + fz * 2;
      const horizontal = Math.abs(fx) > Math.abs(fz);
      this.barriers.push({
        id: `barrier_${p.id}_${now}`, x: bx, z: bz,
        w: horizontal ? 0.35 : 3.2, d: horizontal ? 3.2 : 0.35,
        hp: 300, expiresAt: now + 18000, team: p.side,
      });
      p.abilityCdUntil = now + cd;
      this.broadcast('terrainSync', { targetId: 'barrier', by: p.name, barriers: this.barriers });
      return;
    }
    if (operatorId === 'SCOUT') {
      this.pucks.push({ x: p.body.x, z: p.body.z, radius: 9, expiresAt: now + 25000, team: p.side, lastPingAt: 0 });
      p.abilityCdUntil = now + cd;
      this.broadcast('terrainSync', { targetId: 'sensor_puck', by: p.name });
      return;
    }
    p.violations++;
  }

  // ---------------------------------------------------------------- tick loop
  private collidersNow(): BoxCollider[] {
    const out: BoxCollider[] = this.bundle.colliders.filter((c) => !BREACH_STATIC_IDS.has(c.id));
    for (const d of this.bundle.doors) if (!this.doorsOpen[d.id]) out.push({ id: d.id, x: d.x, z: d.z, w: d.w, d: d.d, y0: 0, y1: d.h, material: 'metal', solid: true });
    for (const b of this.bundle.breach) if (this.breachIntact[b.id]) out.push({ id: b.id, x: b.x, z: b.z, w: b.w, d: b.d, y0: 0, y1: b.h, material: 'hazard', solid: true });
    for (const c of this.bundle.covers) if (this.coverRaised[c.id]) out.push({ id: `cover_${c.id}`, x: c.x, z: c.z, w: c.w, d: c.d, y0: 0, y1: c.raisedHeight, material: 'metal', solid: true });
    for (const b of this.barriers) out.push({ id: b.id, x: b.x, z: b.z, w: b.w, d: b.d, y0: 0, y1: 2.1, material: 'glass', solid: true });
    return out;
  }

  private tick(): void {
    const now = Date.now();
    const dt = 0.05;
    // Expire barriers/pucks
    const beforeB = this.barriers.length;
    this.barriers = this.barriers.filter((b) => b.hp > 0 && now < b.expiresAt);
    this.pucks = this.pucks.filter((pk) => now < pk.expiresAt);
    void beforeB;

    if (this.phase === 'pre_round' && now >= this.phaseEndsAt) {
      this.phase = 'active';
      this.roundEndsAt = now + 100000;
      this.broadcast('system', { text: `Round ${this.match.round} is live.` });
    } else if (this.phase === 'active' && now >= this.roundEndsAt) {
      if (this.gemMode) {
        const carrier = this.gemCarrierId ? this.players.get(this.gemCarrierId) : undefined;
        if (carrier) this.endRound(carrier.side, 'Gem secured to the buzzer');
        else {
          this.phase = 'round_end';
          this.phaseEndsAt = now + 3000;
          this.pendingDraw = true;
          this.broadcast('roundEnd', { winner: null, draw: true, reason: 'Round draw — gem not taken', atkScore: this.match.atkScore, defScore: this.match.defScore });
        }
      } else {
        this.endRound('DEF', 'Time expired — site held');
      }
    } else if (this.phase === 'planted' && now >= this.detonationEndsAt) {
      this.endRound('ATK', `X-Core detonated at ${this.plantedSite}`);
    } else if (this.phase === 'round_end' && now >= this.phaseEndsAt) {
      this.advanceAfterRound();
    }

    if (this.phase === 'active' || this.phase === 'planted' || this.phase === 'pre_round') {
      this.stepPlayers(dt, now);
    }
    this.stepChannels(now);
    this.stepSensors(now);
    // Broadcast whenever anyone is in the room — including the ranked queue
    // (waiting) phase and spectator-only rooms, otherwise searching/drone
    // clients never see queue/snapshot updates.
    if (this.players.size > 0 || this.spectators.size > 0) this.broadcastSnapshot();
  }

  private stepPlayers(dt: number, now: number): void {
    const colliders = this.collidersNow();
    const frozen = this.phase === 'pre_round';
    for (const p of this.players.values()) {
      // reload completion (server-timed)
      if (p.reloadSlot && now >= p.reloadingUntil) {
        const def = WEAPONS[p.reloadSlot === 'primary' ? p.primary : p.secondary];
        const m = p.mags[p.reloadSlot];
        const need = def.magazine - m.mag;
        const take = Math.min(need, m.reserve);
        m.mag += take; m.reserve -= take;
        p.reloadSlot = null;
      }
      if (!p.alive) continue;
      const weaponId = p.slot === 'primary' ? p.primary : p.secondary;
      const def = WEAPONS[weaponId];
      // movement integration (server-authoritative position)
      if (!frozen) {
        const fwd = { x: Math.sin(p.yaw), z: -Math.cos(p.yaw) };
        const right = { x: Math.cos(p.yaw), z: Math.sin(p.yaw) };
        let wishX = fwd.x * p.input.moveZ + right.x * p.input.moveX;
        let wishZ = fwd.z * p.input.moveZ + right.z * p.input.moveX;
        const len = Math.hypot(wishX, wishZ);
        if (len > 0.001) { wishX /= len; wishZ /= len; }
        const base = p.input.crouch ? 2.5 : (p.input.sprint && p.input.moveZ > 0.3 && !p.input.ads) ? 7.3 : 4.7;
        const speed = base * def.moveSpeedFactor * (p.input.ads ? 0.86 : 1) * (this.gemCarrierId === p.id ? 1.15 : 1);
        if (p.input.jump && p.body.grounded) { p.body.vy = 5.6; p.body.grounded = false; }
        const height = p.input.crouch ? 1.25 : 1.8;
        moveBody(colliders, p.body, wishX * speed * dt, wishZ * speed * dt, 0.42, height, -21, dt);
      }
      // firing (server-validated cadence + ammo)
      const firing = p.input.fire && !frozen && now >= p.stunUntil;
      const edgeOk = def.automatic || !p.prevFire;
      p.prevFire = p.input.fire;
      if (firing && edgeOk && !p.reloadSlot && now >= p.lastShotAt + shotIntervalSeconds(def) * 1000) {
        // NOTE: lastShotAt uses server clock; a client flooding fire cannot exceed the weapon interval.
        const m = p.mags[p.slot];
        if (m.mag <= 0) {
          p.lastShotAt = now; // dry-fire cooldown
          this.startReload(p.id);
        } else {
          p.lastShotAt = now;
          m.mag--;
          this.resolveShot(p, def, colliders, now);
          if (m.mag <= 0) this.startReload(p.id);
        }
      }
    }
  }

  private resolveShot(p: ServerPlayer, def: (typeof WEAPONS)[WeaponId], colliders: BoxCollider[], now: number): void {
    void now;
    const height = p.input.crouch ? 1.25 : 1.8;
    const eyeY = p.body.y + (p.input.crouch ? 1.12 : 1.62);
    const yaw = p.yaw, pitch = p.pitch;
    const cp = Math.cos(pitch);
    let dx = Math.sin(yaw) * cp, dy = Math.sin(pitch), dz = -Math.cos(yaw) * cp;
    // server-side spread (no client claim accepted)
    const spreadDeg = p.input.ads ? def.spreadAds : def.spreadHip;
    const sr = (spreadDeg * Math.PI) / 180;
    dx += (Math.random() - 0.5) * 2 * Math.tan(sr) * 0.7;
    dy += (Math.random() - 0.5) * 2 * Math.tan(sr) * 0.7;
    dz += (Math.random() - 0.5) * 2 * Math.tan(sr) * 0.7;
    const dl = Math.hypot(dx, dy, dz); dx /= dl; dy /= dl; dz /= dl;

    for (let pellet = 0; pellet < def.pellets; pellet++) {
      const wall = raycastWorld(colliders, p.body.x, eyeY, p.body.z, dx, dy, dz, def.range);
      const wallDist = wall ? wall.distance : def.range;
      let victim: ServerPlayer | null = null;
      let bestDist = wallDist;
      let headshot = false;
      for (const e of this.players.values()) {
        if (!e.alive || e.side === p.side || e.id === p.id) continue;
        const eHeight = e.input.crouch ? 1.25 : 1.8;
        const hit = raycastCapsule(p.body.x, eyeY, p.body.z, dx, dy, dz, e.body.x, e.body.z, e.body.y, eHeight, 0.46, wallDist);
        if (hit && hit.distance < bestDist) { bestDist = hit.distance; victim = e; headshot = hit.headshot; }
      }
      void height;
      if (victim) {
        let raw = falloffDamage(def, bestDist) * (headshot ? def.headshotMultiplier : 1) * (this.gemCarrierId === p.id ? 1.15 : 1);
        let remaining = raw;
        if (victim.armor > 0) {
          const absorbed = Math.min(victim.armor, remaining * 0.5);
          victim.armor = Math.max(0, victim.armor - absorbed);
          remaining -= absorbed;
        }
        victim.hp -= remaining;
        this.broadcast('hit', { victimId: victim.id, shooterId: p.id, damage: Math.round(remaining), headshot });
        victimClient(this, victim)?.send('damageTaken', { fromId: p.id, amount: Math.round(remaining), fromYaw: (Math.atan2(p.body.x - victim.body.x, -(p.body.z - victim.body.z)) * 180) / Math.PI });
        if (victim.hp <= 0 && victim.alive) {
          if (this.gemCarrierId === victim.id) {
            this.gemCarrierId = null;
            this.gemX = victim.body.x; this.gemZ = victim.body.z;
            this.broadcast('system', { text: 'The GEM was dropped!' });
          }
          victim.alive = false; victim.hp = 0; victim.deaths++;
          p.kills++; if (headshot) p.headshots++;
          this.broadcast('kill', { killerId: p.id, killerName: p.name, victimId: victim.id, victimName: victim.name, weaponId: def.id, headshot });
          this.checkRoundElimination();
        }
        raw = remaining; void raw;
      } else if (wall && wall.colliderId) {
        const barrier = this.barriers.find((b) => b.id === wall.colliderId);
        if (barrier) {
          barrier.hp -= falloffDamage(def, wallDist);
          if (barrier.hp <= 0) {
            this.barriers = this.barriers.filter((b) => b !== barrier);
            this.broadcast('terrainSync', { targetId: 'barrier_destroyed', barrierId: barrier.id });
          }
        }
      }
    }
  }

  private stepChannels(now: number): void {
    for (const p of this.players.values()) {
      if (!p.channel) continue;
      const stale = now - p.channel.lastAt > 350 || !p.alive;
      const site = this.bundle.objectives.find((o) => o.id === p.channel!.siteId);
      const inRange = site ? Math.hypot(site.x - p.body.x, site.z - p.body.z) < site.radius + 0.8 : false;
      if (stale || !inRange) { p.channel = null; continue; }
      p.channel.progress += 0.05;
      const need = p.channel.kind === 'plant' ? 4 : 5;
      if (p.channel.progress >= need) {
        const kind = p.channel.kind; const siteId = p.channel.siteId;
        p.channel = null;
        p.objectivesDone++;
        if (kind === 'plant') this.completePlant(siteId, p);
        else this.completeDefuse(siteId, p);
      }
    }
  }

  private completePlant(siteId: string, by: ServerPlayer): void {
    this.phase = 'planted';
    this.plantedSite = siteId;
    this.detonationEndsAt = Date.now() + 35000;
    this.broadcast('system', { text: `X-CORE ACTIVATED at ${siteId} by ${by.name} — 35 seconds to detonation` });
    this.broadcast('terrainSync', { targetId: 'objective', siteId, state: 'planted' });
  }

  private completeDefuse(siteId: string, by: ServerPlayer): void {
    this.broadcast('terrainSync', { targetId: 'objective', siteId, state: 'defused' });
    this.endRound('DEF', `X-Core defused at ${siteId} by ${by.name}`);
  }

  private stepSensors(now: number): void {
    if (!this.lightsOn) return;
    const check = (observing: TeamSide, targets: ServerPlayer[]) => {
      for (const zone of this.bundle.sensors) {
        const anyIn = targets.some((t) => {
          const dx = t.body.x - zone.x, dz = t.body.z - zone.z;
          const moving = Math.hypot(t.input.moveX, t.input.moveZ) > 0.1;
          return moving && Math.hypot(dx, dz) < zone.radius;
        });
        if (!anyIn) continue;
        const key = `${observing}:${zone.id}`;
        if (now - (this.sensorCooldown.get(key) ?? 0) < 3000) continue;
        this.sensorCooldown.set(key, now);
        for (const c of this.clients) {
          const pl = this.players.get(c.sessionId);
          if (pl && pl.side === observing) c.send('sensorPing', { zoneLabel: zone.label, x: zone.x, z: zone.z });
        }
      }
    };
    check('ATK', [...this.players.values()].filter((p) => p.side === 'DEF'));
    check('DEF', [...this.players.values()].filter((p) => p.side === 'ATK'));
    for (const puck of this.pucks) {
      if (now - puck.lastPingAt < 2500) continue;
      const foes = [...this.players.values()].filter((p) => p.side !== puck.team && Math.hypot(p.input.moveX, p.input.moveZ) > 0.1 && Math.hypot(p.body.x - puck.x, p.body.z - puck.z) < puck.radius);
      if (!foes.length) continue;
      puck.lastPingAt = now;
      for (const c of this.clients) {
        const pl = this.players.get(c.sessionId);
        if (pl && pl.side === puck.team) c.send('sensorPing', { zoneLabel: 'Scout Sensor', x: puck.x, z: puck.z });
      }
    }
  }

  // ---------------------------------------------------------------- rounds
  private broadcastQueue(): void {
    this.broadcast('queue', {
      count: this.players.size,
      needed: this.queueNeeded,
      state: this.started ? 'found' : 'searching',
      ranked: this.rankedQueue,
    });
  }

  private maybeStartMatch(): void {
    if (this.started) return;
    const total = this.players.size;
    const atk = [...this.players.values()].filter((p) => p.side === 'ATK').length;
    const def = total - atk;
    // Ranked (PUBG/FF-style 1v1): queue until BOTH real players connect — never bot-fill.
    // Non-ranked rooms may start partial when the creator opted in (dev/tests).
    const canStart = this.rankedQueue
      ? total >= 2 && atk >= 1 && def >= 1
      : total >= 6 || (total >= 2 && atk >= 1 && def >= 1 && this.createOptions.allowPartialStart);
    if (canStart) {
      this.started = true;
      this.lock(); // matchmaking closed; reconnections still allowed
      this.startRound();
    }
  }

  private resetRoundState(): void {
    this.doorsOpen = { door_security: false, door_alpha: false, door_bravo: false };
    this.breachIntact = { breach_alpha: true, breach_bravo: true };
    this.coverRaised = { cover_north: false, cover_south: false };
    this.lightsOn = true;
    this.barriers = []; this.pucks = [];
    this.plantedSite = null;
    this.gemCarrierId = null;
    this.gemX = this.bundle.gemPos.x;
    this.gemZ = this.bundle.gemPos.z;
    let ai = 0, di = 0;
    for (const p of this.players.values()) {
      const spawns = p.side === 'ATK' ? this.bundle.attackerSpawns : this.bundle.defenderSpawns;
      const s = spawns[p.side === 'ATK' ? (ai++) % spawns.length : (di++) % spawns.length];
      p.body = { x: s.x, y: 0, z: s.z, vy: 0, grounded: true };
      p.yaw = (s.yawDeg * Math.PI) / 180; p.pitch = 0;
      p.hp = 100; p.armor = 50; p.alive = true;
      p.mags.primary = { mag: WEAPONS[p.primary].magazine, reserve: WEAPONS[p.primary].reserveAmmo };
      p.mags.secondary = { mag: WEAPONS[p.secondary].magazine, reserve: WEAPONS[p.secondary].reserveAmmo };
      p.slot = 'primary'; p.reloadSlot = null; p.channel = null; p.crouching = false;
      p.input = { moveX: 0, moveZ: 0, jump: false, sprint: false, crouch: false, fire: false, ads: false };
    }
    this.chosenSite = Math.random() < 0.5 ? 'ALPHA' : 'BRAVO';
  }

  private startRound(): void {
    this.resetRoundState();
    this.phase = 'pre_round';
    this.phaseEndsAt = Date.now() + 5000;
    this.broadcast('system', { text: `Round ${this.match.round} — attackers target ${this.chosenSite}. Round starts in 5s.` });
    this.broadcastSnapshot();
  }

  private endRound(winner: TeamSide, reason: string): void {
    if (this.phase === 'round_end' || this.phase === 'match_end') return;
    const res = applyRoundWin(this.match, winner);
    this.phase = 'round_end';
    this.phaseEndsAt = Date.now() + 3500;
    for (const p of this.players.values()) p.channel = null;
    this.broadcast('roundEnd', { winner, reason, atkScore: this.match.atkScore, defScore: this.match.defScore, matchFinished: res.matchFinished, sideSwitch: res.sideSwitch });
    if (res.matchFinished) {
      // phaseEndsAt already set; advanceAfterRound will finish the match
    }
  }

  private advanceAfterRound(): void {
    if (this.pendingDraw) { this.pendingDraw = false; this.startRound(); return; }
    if (this.match.phase === 'MATCH_FINISHED' || this.match.winner) { this.finishMatch(); return; }
    // side switch feedback is implicit in the next snapshot sides (swapped in startRound via side flip below)
    if (this.match.phase === 'SIDE_SWITCH') {
      for (const p of this.players.values()) p.side = p.side === 'ATK' ? 'DEF' : 'ATK';
      this.broadcast('system', { text: 'Sides switched.' });
    }
    if (this.match.atkScore >= this.match.roundsToWin || this.match.defScore >= this.match.roundsToWin) { this.finishMatch(); return; }
    this.startRound();
  }

  private finishMatch(): void {
    this.phase = 'match_end';
    const winner = this.match.winner ?? (this.match.atkScore > this.match.defScore ? 'ATK' : 'DEF');
    const perPlayer = [...this.players.values()].map((p) => {
      const won = p.side === winner;
      const rrDelta = computeRRDelta({
        won, roundsFor: winner === 'ATK' ? this.match.atkScore : this.match.defScore,
        roundsAgainst: winner === 'ATK' ? this.match.defScore : this.match.atkScore,
        playerRounds: this.match.round, kills: p.kills, deaths: p.deaths,
        objectivesDone: p.objectivesDone, placement: p.placement,
      });
      return { id: p.id, name: p.name, side: p.side, won, kills: p.kills, deaths: p.deaths, headshots: p.headshots, objectivesDone: p.objectivesDone, rrDelta };
    });
    this.broadcast('matchEnd', { winner, atkScore: this.match.atkScore, defScore: this.match.defScore, players: perPlayer });
    console.log(`[xcore] match finished ${winner} wins ${this.match.atkScore}-${this.match.defScore}`);
  }

  private checkRoundElimination(): void {
    if (this.phase !== 'active' && this.phase !== 'planted') return;
    const atkAlive = [...this.players.values()].filter((p) => p.side === 'ATK' && p.alive).length;
    const defAlive = [...this.players.values()].filter((p) => p.side === 'DEF' && p.alive).length;
    if (this.phase === 'active') {
      if (defAlive === 0 && atkAlive > 0) this.endRound('ATK', 'Defenders eliminated');
      else if (atkAlive === 0 && defAlive > 0) this.endRound('DEF', 'Attackers eliminated');
    } else if (this.phase === 'planted' && defAlive === 0) {
      this.endRound('ATK', 'Detonation — defenders eliminated');
    }
  }

  // ---------------------------------------------------------------- snapshot
  private broadcastSnapshot(): void {
    if (!this.clients.length) return;
    const now = Date.now();
    const players = [...this.players.values()].map((p) => ({
      id: p.id, name: p.name, side: p.side,
      x: +p.body.x.toFixed(2), y: +p.body.y.toFixed(2), z: +p.body.z.toFixed(2),
      yaw: +p.yaw.toFixed(3), pitch: +p.pitch.toFixed(3),
      hp: Math.max(0, Math.round(p.hp)), armor: Math.max(0, Math.round(p.armor)), alive: p.alive,
      crouching: p.crouching, slot: p.slot,
      mag: p.mags[p.slot].mag, reserve: p.mags[p.slot].reserve,
      reloading: p.reloadSlot !== null,
      abilityReadyIn: Math.max(0, Math.ceil((p.abilityCdUntil - now) / 1000)),
      channelProgress: p.channel ? p.channel.progress : 0,
      kills: p.kills, deaths: p.deaths, headshots: p.headshots, objectivesDone: p.objectivesDone,
      connected: !p.disconnected,
    }));
    let timer = 0;
    if (this.phase === 'pre_round') timer = Math.max(0, (this.phaseEndsAt - now) / 1000);
    else if (this.phase === 'active') timer = Math.max(0, (this.roundEndsAt - now) / 1000);
    else if (this.phase === 'planted') timer = Math.max(0, (this.detonationEndsAt - now) / 1000);
    else if (this.phase === 'round_end') timer = Math.max(0, (this.phaseEndsAt - now) / 1000);
    this.broadcast('snapshot', {
      phase: this.phase,
      timer: +timer.toFixed(1),
      match: { round: this.match.round, atkScore: this.match.atkScore, defScore: this.match.defScore, inOvertime: this.match.inOvertime, winner: this.match.winner },
      plantedSite: this.plantedSite,
      queue: { count: this.players.size, needed: this.queueNeeded, state: this.started ? 'found' : 'searching', ranked: this.rankedQueue },
      gem: { x: this.gemX, z: this.gemZ, carrierId: this.gemCarrierId, mode: this.gemMode },
      players,
      barriers: this.barriers.map((b) => ({ id: b.id, x: b.x, z: b.z, w: b.w, d: b.d, hp: Math.max(0, Math.round(b.hp)), team: b.team })),
      pucks: this.pucks.map((pk) => ({ x: pk.x, z: pk.z, team: pk.team })),
      terrain: { doorsOpen: this.doorsOpen, breachIntact: this.breachIntact, coverRaised: this.coverRaised, lightsOn: this.lightsOn },
    });
  }
}

function victimClient(room: XCoreRoom, victim: ServerPlayer): Client | undefined {
  return room.clients.find((c) => c.sessionId === victim.id);
}
