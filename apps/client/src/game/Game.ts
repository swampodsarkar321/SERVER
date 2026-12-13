import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import {
  WEAPONS, falloffDamage, shotIntervalSeconds, OPERATORS,
} from '@shared/index.js';
import type {
  BoxCollider, DoorId, MatchMode, MatchSettings, OperatorId, TeamSide, WeaponId, WeaponSlot,
} from '@shared/index.js';
import {
  DEFAULT_XCORE_SETTINGS, createXCoreState, applyRoundWin,
  type XCoreState,
} from '@shared/index.js';
import { getMapBundle, type MapBundle } from '@shared/mapBundles.js';
import { MapBuilder, type TerrainVisualState } from './MapBuilder.js';
import { PlayerController } from './PlayerController.js';
import { WeaponView } from './WeaponView.js';
import { Effects } from './Effects.js';
import { AudioEngine } from './AudioEngine.js';
import { HUD } from './HUD.js';
import { Bot } from './Bots.js';
import { SoldierModel, yawFromDir } from './Soldier.js';
import { raycastWorld, raycastCapsule, hasLineOfSight } from './Collision.js';
import type { Settings } from '../storage/ProfileStore.js';
import type { NetClient } from './net.js';

export interface MatchResult {
  mode: MatchMode;
  /** True only for Ranked (and online) matches — RR may change. Classic/custom/practice: false. */
  ranked: boolean;
  won: boolean | null;
  roundsFor: number;
  roundsAgainst: number;
  kills: number;
  deaths: number;
  headshots: number;
  objectivesDone: number;
  durationSec: number;
  abandoned: boolean;
}

export interface GameConfig {
  mode: MatchMode;
  settingsData: Settings;
  operator: OperatorId;
  primary: WeaponId;
  secondary: WeaponId;
  username: string;
  cosmeticColor: number;
  custom?: Partial<MatchSettings>;
  onMatchEnd: (r: MatchResult) => void;
  onExit: () => void;
  onSettingsChanged: (s: Settings) => void;
  /** Present in online mode: the authoritative server session (see net.ts). */
  network?: NetClient;
  /** Drone spectator session: no player body, free-fly broadcast camera (tournaments). */
  spectator?: boolean;
  /** Ranked/X-Core ladder flag: only ranked (or online) results may change RR. */
  ranked?: boolean;
  /** Loading-screen progress (0..100 + stage label) while the scene builds. */
  onLoadProgress?: (pct: number, label: string) => void;
}

interface WeaponRuntime { id: WeaponId; mag: number; reserve: number; reloading: number; reloadDuration: number; }
interface BarrierEnt { id: string; x: number; z: number; w: number; d: number; hp: number; expiresAt: number; mesh: THREE.Mesh; team: TeamSide; }
interface PuckEnt { x: number; z: number; mesh: THREE.Group; expiresAt: number; team: TeamSide; lastPingAt: number; }
interface DummyEnt { model: SoldierModel; x: number; z: number; yaw: number; hp: number; alive: boolean; respawnAt: number; falling: number; }
interface RemoteEnt {
  id: string; name: string; side: TeamSide; model: SoldierModel;
  cur: { x: number; z: number; y: number; yaw: number; pitch: number; hp: number; alive: boolean; crouching: boolean };
  tgt: { x: number; z: number; y: number; yaw: number; pitch: number; hp: number; alive: boolean; crouching: boolean };
}
interface NetPlayerSnap { id: string; name: string; side: TeamSide; x: number; y: number; z: number; yaw: number; pitch: number; hp: number; armor: number; alive: boolean; crouching: boolean; slot: WeaponSlot; mag: number; reserve: number; abilityReadyIn: number; kills: number; deaths: number; headshots: number; objectivesDone: number; connected?: boolean; }
interface NetSnapshotLike {
  phase: string; timer: number; plantedSite: string | null;
  gem?: { x: number; z: number; carrierId: string | null; mode: boolean };
  queue?: { count: number; needed: number; state: string; ranked: boolean };
  match: { round: number; atkScore: number; defScore: number; inOvertime: boolean; winner: TeamSide | null };
  players: NetPlayerSnap[];
  barriers?: { id: string; x: number; z: number; w: number; d: number; hp: number; team: TeamSide }[];
  pucks?: { x: number; z: number; team: TeamSide }[];
  terrain: TerrainVisualState;
}

const BOT_LOADOUTS: { name: string; operator: OperatorId; weapon: WeaponId; skill: number }[] = [
  { name: 'VEGA', operator: 'SCOUT', weapon: 'AR-01', skill: 0.52 },
  { name: 'ORION', operator: 'SENTINEL', weapon: 'SMG-02', skill: 0.47 },
  { name: 'HAVOC-6', operator: 'BREACHER', weapon: 'SG-05', skill: 0.5 },
  { name: 'PYKE', operator: 'SENTINEL', weapon: 'AR-01', skill: 0.55 },
  { name: 'ONYX', operator: 'SCOUT', weapon: 'DMR-03', skill: 0.58 },
];

const DUMMY_SPOTS: { x: number; z: number; yaw: number }[] = [
  { x: -24, z: -18, yaw: -90 }, { x: -24, z: 0, yaw: -90 }, { x: -24, z: 18, yaw: -90 },
  { x: -4, z: -14, yaw: -90 }, { x: 2, z: 0, yaw: -135 }, { x: -4, z: 14, yaw: -90 },
  { x: 14, z: -19, yaw: -90 }, { x: 14, z: 19, yaw: -90 },
];

export class Game {
  private container: HTMLElement;
  private cfg: GameConfig;
  private settings: Settings;
  private renderer!: THREE.WebGLRenderer;
  private scene!: THREE.Scene;
  private camera!: THREE.PerspectiveCamera;
  private composer: EffectComposer | null = null;
  private bloomPass: UnrealBloomPass | null = null;
  private builder!: MapBuilder;
  private player = new PlayerController();
  private weaponView = new WeaponView();
  private effects!: Effects;
  private audio = new AudioEngine();
  private hud!: HUD;
  private raf = 0;
  private lastT = 0;
  private disposed = false;
  private started = false;

  // match config / state
  private matchSettings: MatchSettings;
  /** Active map: DUEL (36×32, 1v1 modes) or full BLACKSITE (practice/training). */
  private readonly mapBundle: MapBundle;
  private isCompetitive = false;
  private xcore: XCoreState = createXCoreState();
  private phase: 'briefing' | 'pre_round' | 'active' | 'planted' | 'round_end' | 'match_end' | 'free' = 'briefing';
  private phaseTimer = 0;
  private roundTimer = 0;
  private elapsed = 0;
  private playerRole: TeamSide = 'ATK';
  private chosenSite: 'ALPHA' | 'BRAVO' = 'ALPHA';
  private detonationTimer = 0;
  private plantedSiteId: 'ALPHA' | 'BRAVO' | null = null;
  private channel: { kind: 'plant' | 'defuse'; siteId: 'ALPHA' | 'BRAVO'; progress: number; byPlayer: boolean; bot?: Bot } | null = null;

  // player combat state
  private playerHp = 100;
  private playerArmor = 50;
  private playerAlive = true;
  private weapons: Record<WeaponSlot, WeaponRuntime>;
  private activeSlot: WeaponSlot = 'primary';
  private fireCooldown = 0;
  private triggerHeld = false;
  private triggerEdge = false;
  private adsHeld = false;
  private bloom = 0;
  private recoilKick = 0;
  private recoilOffsetDeg = 0;
  private swapTimer = 0;
  private abilityCooldown = 0;
  private playerSpeedNow = 0;
  private respawnTimer = 0;
  private lastPlayerFireAt = -99;
  private lastPlayerFirePos = { x: 0, z: 0 };
  private spectateIdx = 0;

  // stats
  private kills = 0; private deaths = 0; private headshots = 0; private objectivesDone = 0;
  private shotsFired = 0;

  // world entities
  private bots: Bot[] = [];
  private dummies: DummyEnt[] = [];
  private barriers: BarrierEnt[] = [];
  private pucks: PuckEnt[] = [];
  private terrain: TerrainVisualState = {
    doorsOpen: { door_security: false, door_alpha: false, door_bravo: false },
    breachIntact: { breach_alpha: true, breach_bravo: true },
    coverRaised: { cover_north: false, cover_south: false },
    lightsOn: true,
  };
  private frameColliders: BoxCollider[] = [];
  private sensorPingCooldown = new Map<string, number>();
  private minimapPings: { x: number; z: number; t: number }[] = [];
  private trainingTargetIdx = 0;
  private trainingStartAt = 0;
  private trainingBeacon!: THREE.Mesh;
  private eliminationKills = { ATK: 0, DEF: 0 };
  // ---- online session state (mode='online', server-authoritative) ----
  private readonly net: NetClient | null;
  private netSeq = 0;
  private lastNetSendAt = 0;
  private lastInteractSentAt = 0;
  private netSnapshot: NetSnapshotLike | null = null;
  private netPhase = 'waiting';
  private netPrevPhase = '';
  private netPlantedSite: string | null = null;
  private remotes = new Map<string, RemoteEnt>();
  private netBarrierMeshes = new Map<string, THREE.Mesh>();
  private netPuckMeshes = new Map<string, THREE.Group>();
  private lastTerrainJson = '';
  private netOverlay: HTMLDivElement | null = null;
  private netStatusText: HTMLElement | null = null;
  private queueSinceAt = 0;
  private mmOverlay: HTMLDivElement | null = null;
  private mmSlots: HTMLElement | null = null;
  private mmCount: HTMLElement | null = null;
  private mmTimer: HTMLElement | null = null;
  private mmList: HTMLElement | null = null;
  private mmStatus: HTMLElement | null = null;
  private mmNeededEl: HTMLElement | null = null;
  private queueNeeded = 2;
  private droneMode = false;
  private dronePos = new THREE.Vector3(0, 4, 8);
  // ---- GEM DUEL logic (centre gem: take it for benefits, hold it to the buzzer to win) ----
  private readonly gemEnabled: boolean;
  private gemCarrierId: string | null = null; // 'player' | bot id | remote session id
  private gemPosNow = { x: 0, z: 0 };
  private gemChannelT = 0;
  private gemBotChannelT = 0;
  private gemGroup: THREE.Group | null = null;
  private gemCrystal: THREE.Mesh | null = null;
  private pendingDraw = false;

  // DOM overlays
  private startOverlay!: HTMLDivElement;
  private pauseOverlay!: HTMLDivElement;
  private endOverlay!: HTMLDivElement;
  private scopeOverlay!: HTMLDivElement;
  private pauseSprintField: HTMLDivElement | null = null;

  constructor(container: HTMLElement, cfg: GameConfig) {
    this.container = container;
    this.cfg = cfg;
    this.settings = { ...cfg.settingsData };
    this.matchSettings = { ...DEFAULT_XCORE_SETTINGS, ...(cfg.custom ?? {}) };
    this.isCompetitive = cfg.mode === 'xcore' || cfg.mode === 'custom';
    this.mapBundle = getMapBundle(
      cfg.mode === 'xcore' || cfg.mode === 'custom' || cfg.mode === 'elimination' || cfg.mode === 'online' ? 'duel' : 'blacksite',
    );
    if (cfg.mode === 'elimination' && !cfg.custom?.eliminationTargetKills) this.matchSettings.eliminationTargetKills = 10;
    this.gemEnabled = cfg.mode === 'xcore' || cfg.mode === 'custom';
    this.gemPosNow = { ...this.mapBundle.gemPos };
    const prim = WEAPONS[cfg.primary], sec = WEAPONS[cfg.secondary];
    this.weapons = {
      primary: { id: cfg.primary, mag: prim.magazine, reserve: prim.reserveAmmo, reloading: 0, reloadDuration: prim.reloadTime },
      secondary: { id: cfg.secondary, mag: sec.magazine, reserve: sec.reserveAmmo, reloading: 0, reloadDuration: sec.reloadTime },
    };
    this.xcore = createXCoreState(this.matchSettings.roundsToWin, this.matchSettings.maxRounds);
    this.net = cfg.network ?? null;
  }

  // -------------------------------------------------------------- lifecycle
  /** Yield one frame between build stages so the loading screen can paint progress. */
  private async loadStage(pct: number, label: string): Promise<void> {
    this.cfg.onLoadProgress?.(pct, label);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (this.disposed) throw new Error('load-cancelled');
  }

  async start(): Promise<void> {
    this.container.innerHTML = '';
    this.container.style.position = 'absolute';
    this.container.style.inset = '0';

    this.renderer = new THREE.WebGLRenderer({ antialias: this.settings.graphics !== 'LOW', powerPreference: 'high-performance' });
    this.renderer.domElement.style.position = 'absolute';
    this.renderer.domElement.style.inset = '0';
    this.container.appendChild(this.renderer.domElement);
    await this.loadStage(8, 'Initializing renderer…');
    this.applyGraphics(this.settings.graphics, true);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x07080a);
    this.scene.fog = new THREE.FogExp2(0x0a0c0f, 0.0075);
    // Image-based lighting: a neutral room environment gives metals/concrete believable
    // ambient reflections (scene.environmentIntensity is tuned per graphics profile).
    {
      const pmrem = new THREE.PMREMGenerator(this.renderer);
      this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
      pmrem.dispose();
    }
    await this.loadStage(20, 'Preparing lighting & post-processing…');
    this.camera = new THREE.PerspectiveCamera(this.settings.fov, 1, 0.08, 240);
    this.setupPostProcessing();
    this.camera.rotation.order = 'YXZ';
    this.scene.add(this.camera);
    this.camera.add(this.weaponView.group);
    this.weaponView.setWeapon(this.cfg.primary);
    this.weaponView.setCosmetic(this.cfg.cosmeticColor);
    await this.loadStage(32, this.cfg.mode === 'online' ? 'Syncing with authoritative server…' : 'Loading weapons & operator kit…');

    await this.loadStage(42, 'Building BLACKSITE facility…');
    this.builder = new MapBuilder(this.settings.graphics, this.mapBundle);
    this.scene.add(this.builder.group);
    if (this.mapBundle.id === 'duel') this.createGemVisual();
    this.effects = new Effects(this.scene);
    await this.loadStage(64, 'Baking textures, lights & atmosphere…');

    this.hud = new HUD(this.container, this.mapBundle.colliders, this.mapBundle.bounds, this.mapBundle.objectives);
    this.hud.setMinimapVisible(this.settings.showMinimap);
    this.audio.setVolume(this.settings.volume);
    this.player.sensitivity = this.settings.sensitivity;
    this.player.invertY = this.settings.invertY;
    this.player.onEvent = (kind, running, crouched) => {
      if (!this.started || this.isPaused()) return;
      if (kind === 'footstep') this.audio.footstep(running, crouched);
      else if (kind === 'jump') this.audio.jump();
      else if (kind === 'land') this.audio.land();
    };

    await this.loadStage(74, 'HUD & audio systems ready…');

    // Training beacon for the ordered-targets course
    this.trainingBeacon = new THREE.Mesh(
      new THREE.CylinderGeometry(0.5, 0.5, 5, 14, 1, true),
      new THREE.MeshBasicMaterial({ color: 0x39d98a, transparent: true, opacity: 0.28, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide }),
    );
    this.trainingBeacon.visible = false;
    this.scene.add(this.trainingBeacon);

    await this.loadStage(82, 'Preparing briefing…');
    this.buildOverlays();
    await this.loadStage(90, this.cfg.mode === 'online' ? 'Joining live match…' : 'Spawning squads & objectives…');
    this.setupMatchEntities();
    await this.loadStage(97, 'Finalizing deployment…');
    this.attachInput();
    this.resize();
    window.addEventListener('resize', this.onResize);
    this.player.attach(this.renderer.domElement);
    this.rebuildFrameColliders();
    this.lastT = performance.now();
    const loop = (t: number) => {
      if (this.disposed) return;
      const dt = Math.min(0.05, (t - this.lastT) / 1000);
      this.lastT = t;
      this.update(dt);
      if (this.composer && this.settings.graphics !== 'LOW') this.composer.render();
      else this.renderer.render(this.scene, this.camera);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  private onResize = (): void => this.resize();
  private resize(): void {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.composer?.setSize(w, h);
  }

  /** HDR selective bloom chain (MEDIUM/HIGH): only emissive sources above threshold bloom. */
  private setupPostProcessing(): void {
    if (this.settings.graphics === 'LOW' || this.composer) return;
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      samples: this.settings.graphics === 'HIGH' ? 4 : 0,
    });
    this.composer = new EffectComposer(this.renderer, rt);
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.composer.setSize(w, h);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(w, h),
      this.settings.graphics === 'HIGH' ? 0.5 : 0.38, // strength
      0.65,                                          // radius
      0.82,                                          // threshold — reactor/objectives/screens only
    );
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(new OutputPass());
  }

  /** Pointer lock can reject (e.g. re-lock too soon, embedded preview origins) — never let it surface as an error. */
  private requestLock(): void {
    try {
      const r = this.renderer.domElement.requestPointerLock() as unknown as Promise<void> | undefined;
      if (r && typeof r.catch === 'function') r.catch(() => undefined);
    } catch { /* user can click again to lock */ }
  }

  private isPaused(): boolean {
    return this.started && !this.player.isLocked() && this.phase !== 'match_end' && !this.disposed;
  }

  private attachInput(): void {
    const canvas = this.renderer.domElement;
    canvas.addEventListener('mousedown', (e) => {
      this.audio.ensure(); this.audio.startAmbient();
      if (!this.player.isLocked() && this.phase !== 'match_end') {
        this.requestLock();
        return;
      }
      if (e.button === 0) { this.triggerHeld = true; this.triggerEdge = true; }
      if (e.button === 2) this.adsHeld = true;
    });
    document.addEventListener('mouseup', (e) => {
      if (e.button === 0) this.triggerHeld = false;
      if (e.button === 2) this.adsHeld = false;
    });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    document.addEventListener('pointerlockchange', () => {
      if (this.player.isLocked()) {
        this.started = true;
        this.startOverlay.classList.add('hidden');
        this.pauseOverlay.classList.add('hidden');
        this.audio.ensure(); this.audio.startAmbient();
      } else {
        this.triggerHeld = false; this.adsHeld = false;
        if (this.started && this.phase !== 'match_end' && !this.disposed) {
          this.pauseOverlay.classList.remove('hidden');
        }
        this.player.clearKeys();
      }
    });
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', (e) => { if (e.code === 'KeyE') this.channel = this.channel?.byPlayer ? null : this.channel; });
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (!this.started || this.isPaused() || this.disposed) return;
    if (e.repeat) return;
    if (e.code === 'KeyV') { this.toggleDrone(); return; }
    if (this.droneMode) {
      if (e.code === 'Digit1') this.focusDrone('player');
      else if (e.code === 'Digit2') this.focusDrone('rival');
      else if (e.code === 'Digit3') this.focusDrone('gem');
      return;
    }
    if (e.code === 'Digit1') this.switchWeapon('primary');
    else if (e.code === 'Digit2') this.switchWeapon('secondary');
    else if (e.code === 'KeyR') this.startReloadPlayer();
    else if (e.code === 'KeyQ') this.useAbility();
    else if (e.code === 'KeyE') this.tryInteractPress();
    else if (e.code === 'KeyT') this.cycleSpectate();
  };

  /** Free-fly broadcast drone camera (tournament spectating). V toggles, 1/2/3 focus. */
  private toggleDrone(): void {
    this.droneMode = !this.droneMode;
    if (this.droneMode) {
      this.dronePos.copy(this.camera.position);
      this.weaponView.group.visible = false;
      this.scopeOverlay.style.display = 'none';
      this.hud.toast('DRONE VIEW — WASD fly · Space up · Ctrl down · Shift boost · 1/2/3 focus player/rival/gem · V exit', true);
      this.audio.uiClick();
    } else {
      this.hud.toast('Returned to player view', true);
    }
  }

  private focusDrone(kind: 'player' | 'rival' | 'gem'): void {
    let tx = 0, ty = 1.4, tz = 0;
    if (kind === 'player') { tx = this.player.body.x; ty = this.player.body.y + 1.4; tz = this.player.body.z; }
    else if (kind === 'gem') { tx = this.gemPosNow.x; ty = 1.2; tz = this.gemPosNow.z; }
    else {
      const bot = this.bots[0];
      const remote = [...this.remotes.values()][0];
      if (bot) { tx = bot.body.x; ty = bot.body.y + 1.4; tz = bot.body.z; }
      else if (remote) { tx = remote.cur.x; ty = remote.cur.y + 1.4; tz = remote.cur.z; }
      else { tx = this.gemPosNow.x; ty = 1.2; tz = this.gemPosNow.z; }
    }
    const dir = new THREE.Vector3(this.dronePos.x - tx, this.dronePos.y - ty, this.dronePos.z - tz);
    if (dir.lengthSq() < 0.01) dir.set(-1, 0.4, 0);
    dir.normalize();
    this.dronePos.set(tx + dir.x * 7, Math.min(this.mapBundle.height - 0.5, ty + dir.y * 7 + 2.2), tz + dir.z * 7);
    const dx = tx - this.dronePos.x, dy = ty - this.dronePos.y, dz = tz - this.dronePos.z;
    this.player.yawDeg = ((Math.atan2(dx, -dz) * 180) / Math.PI % 360 + 360) % 360;
    this.player.pitchDeg = THREE.MathUtils.clamp((Math.atan2(dy, Math.hypot(dx, dz)) * 180) / Math.PI, -89, 89);
  }

  private updateDroneMovement(dt: number): void {
    const boost = this.player.keyDown('ShiftLeft') || this.player.keyDown('ShiftRight') ? 2.6 : 1;
    const speed = 13 * boost;
    const yaw = (this.player.yawDeg * Math.PI) / 180;
    const pitch = (this.player.pitchDeg * Math.PI) / 180;
    const fwd = new THREE.Vector3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
    const right = new THREE.Vector3(Math.cos(yaw), 0, Math.sin(yaw));
    const move = new THREE.Vector3();
    if (this.player.keyDown('KeyW')) move.add(fwd);
    if (this.player.keyDown('KeyS')) move.sub(fwd);
    if (this.player.keyDown('KeyD')) move.add(right);
    if (this.player.keyDown('KeyA')) move.sub(right);
    if (this.player.keyDown('Space')) move.y += 1;
    if (this.player.keyDown('ControlLeft') || this.player.keyDown('ControlRight') || this.player.keyDown('KeyC')) move.y -= 1;
    if (move.lengthSq() > 0) {
      move.normalize().multiplyScalar(speed * dt);
      this.dronePos.add(move);
    }
    const b = this.mapBundle.bounds;
    this.dronePos.x = THREE.MathUtils.clamp(this.dronePos.x, b.minX + 0.5, b.maxX - 0.5);
    this.dronePos.z = THREE.MathUtils.clamp(this.dronePos.z, b.minZ + 0.5, b.maxZ - 0.5);
    this.dronePos.y = THREE.MathUtils.clamp(this.dronePos.y, 0.5, this.mapBundle.height - 0.4);
  }

  private cycleSpectate(): void {
    if (this.playerAlive) return;
    const mates = this.teammates();
    if (mates.length) this.spectateIdx = (this.spectateIdx + 1) % mates.length;
  }

  private buildOverlays(): void {
    const modeNames: Record<MatchMode, string> = {
      practice: 'PRACTICE RANGE', training: 'TRAINING GROUND', elimination: 'ELIMINATION',
      xcore: this.cfg.ranked ? 'X-CORE RANKED' : 'X-CORE CLASSIC', custom: 'CUSTOM MATCH (CLASSIC)', online: 'X-CORE ONLINE · RANKED',
    };
    const objectivesText = this.cfg.mode === 'online'
      ? 'Ranked 1v1 matchmaking: the match starts when <b style="color:#ffb03d">both real players</b> connect — no bots in ranked. Best of 13 rounds on the DUEL map: take the <b style="color:#67e8f9">mid GEM</b> (+speed, +damage, +armor) and hold it to the buzzer, or eliminate your rival.'
      : this.gemEnabled
      ? `1v1 GEM DUEL — best of ${this.matchSettings.maxRounds}, first to ${this.matchSettings.roundsToWin} rounds. The <b style="color:#67e8f9">GEM</b> spawns at mid: whoever takes it gains <b>+speed, +15% damage, +50 armor</b>. Hold it until the buzzer to win the round — if you die, the gem drops for your rival. Eliminate your opponent to win instantly.`
      : this.isCompetitive
      ? `Best of ${this.matchSettings.maxRounds} · first to ${this.matchSettings.roundsToWin}. You are <b style="color:#ffb03d">${this.playerRole === 'ATK' ? 'ATTACKER' : 'DEFENDER'}</b>.
         ${this.playerRole === 'ATK' ? 'Reach Alpha or Bravo and hold <span class="kbd">E</span> for 4s to activate the X-Core, then defend it for 35s.' : 'Hold both sites. If the Core activates, hold <span class="kbd">E</span> at it for 5s to defuse.'}`
      : this.cfg.mode === 'practice' ? 'Shoot the holographic dummies. Test every weapon (<span class="kbd">1</span>/<span class="kbd">2</span>), reload with <span class="kbd">R</span>, master recoil and ADS.'
      : this.cfg.mode === 'training' ? 'Destroy the dummies in order — follow the green beacon. Your time is announced on completion.'
      : 'First team to 20 eliminations wins. You respawn after 3 seconds. Fight with <b style="color:#ffb03d">orange-marked allies</b>.';
    this.startOverlay = document.createElement('div');
    this.startOverlay.className = 'overlay';
    this.startOverlay.innerHTML = `
      <div class="sheet">
        <div class="tag orange">${modeNames[this.cfg.mode]} · BLACKSITE</div>
        <h2 style="margin-top:10px">${this.cfg.mode === 'practice' || this.cfg.mode === 'training' ? 'RANGE LIVE' : 'ROUND 1'}</h2>
        <p class="mut" style="margin-top:6px">${objectivesText}</p>
        ${this.cfg.mode === 'xcore' || this.cfg.mode === 'online'
          ? (this.cfg.ranked === true || this.cfg.mode === 'online'
            ? '<p class="mut" style="margin-top:6px;color:#ffb03d">Ranked match — win/loss will change your RR.</p>'
            : '<p class="mut" style="margin-top:6px;color:#9aa3ad">Classic match — rank rating will NOT change.</p>')
          : ''}
        <p class="mut" style="margin-top:8px">Operator <b style="color:#fff">${OPERATORS[this.cfg.operator].callsign}</b> — ${OPERATORS[this.cfg.operator].abilityName} on <span class="kbd">Q</span>. Power terminals (<span class="kbd">E</span>) control doors, barriers and facility lights.</p>
        <div class="stack"><button class="btn primary" id="deploy-btn">▶ DEPLOY</button></div>
        <p class="mut" style="margin-top:12px;font-size:12px">WASD move · Mouse aim · LMB fire · RMB ADS · Shift sprint · Ctrl crouch · Space jump · R reload · 1/2 weapons · Esc pause</p>
      </div>`;
    this.container.appendChild(this.startOverlay);
    this.startOverlay.querySelector('#deploy-btn')?.addEventListener('click', () => {
      this.audio.ensure(); this.audio.startAmbient();
      this.requestLock();
    });

    this.pauseOverlay = document.createElement('div');
    this.pauseOverlay.className = 'overlay hidden';
    this.pauseOverlay.innerHTML = `
      <div class="sheet">
        <h2>PAUSED</h2><p class="mut">Match simulation is held while paused (offline practice).</p>
        <div class="stack">
          <button class="btn primary" id="resume-btn">RESUME</button>
        </div>
        <div style="margin-top:18px">
          <div class="field"><label>Mouse sensitivity <span class="val" id="sens-val"></span></label><input type="range" id="pause-sens" min="0.3" max="2.5" step="0.05"></div>
          <div class="field"><label>Master volume <span class="val" id="vol-val"></span></label><input type="range" id="pause-vol" min="0" max="1" step="0.05"></div>
          <div class="field"><label>Field of view <span class="val" id="fov-val"></span></label><input type="range" id="pause-fov" min="70" max="105" step="1"></div>
          <div class="field"><label>Graphics quality</label><select id="pause-gfx"><option>LOW</option><option>MEDIUM</option><option>HIGH</option></select></div>
          <label class="checkrow"><input type="checkbox" id="pause-invert"> Invert Y</label>
          <label class="checkrow"><input type="checkbox" id="pause-minimap"> Tactical minimap</label>
          <label class="checkrow"><input type="checkbox" id="pause-bob"> Weapon bob</label>
        </div>
        <div class="h-title" style="margin-top:16px">CONTROLS</div>
        <div class="ctrlrow"><span>Move / Sprint / Crouch / Jump</span><span><span class="kbd">W A S D</span> <span class="kbd">Shift</span> <span class="kbd">Ctrl</span> <span class="kbd">Space</span></span></div>
        <div class="ctrlrow"><span>Fire / Aim down sights</span><span><span class="kbd">LMB</span> <span class="kbd">RMB</span></span></div>
        <div class="ctrlrow"><span>Reload / Weapons / Ability / Interact</span><span><span class="kbd">R</span> <span class="kbd">1</span><span class="kbd">2</span> <span class="kbd">Q</span> <span class="kbd">E</span></span></div>
        <div class="stack" style="margin-top:16px"><button class="btn danger" id="leave-btn">LEAVE MATCH</button></div>
      </div>`;
    this.container.appendChild(this.pauseOverlay);
    const sens = this.pauseOverlay.querySelector('#pause-sens') as HTMLInputElement;
    const vol = this.pauseOverlay.querySelector('#pause-vol') as HTMLInputElement;
    const fov = this.pauseOverlay.querySelector('#pause-fov') as HTMLInputElement;
    const gfx = this.pauseOverlay.querySelector('#pause-gfx') as HTMLSelectElement;
    const inv = this.pauseOverlay.querySelector('#pause-invert') as HTMLInputElement;
    const mm = this.pauseOverlay.querySelector('#pause-minimap') as HTMLInputElement;
    const bob = this.pauseOverlay.querySelector('#pause-bob') as HTMLInputElement;
    const syncPause = () => {
      sens.value = String(this.settings.sensitivity); vol.value = String(this.settings.volume); fov.value = String(this.settings.fov);
      gfx.value = this.settings.graphics; inv.checked = this.settings.invertY; mm.checked = this.settings.showMinimap; bob.checked = this.settings.weaponBob;
      (this.pauseOverlay.querySelector('#sens-val') as HTMLElement).textContent = `${this.settings.sensitivity.toFixed(2)}x`;
      (this.pauseOverlay.querySelector('#vol-val') as HTMLElement).textContent = `${Math.round(this.settings.volume * 100)}%`;
      (this.pauseOverlay.querySelector('#fov-val') as HTMLElement).textContent = `${this.settings.fov}°`;
    };
    syncPause();
    const apply = () => {
      this.settings.sensitivity = parseFloat(sens.value);
      this.settings.volume = parseFloat(vol.value);
      this.settings.fov = parseInt(fov.value, 10);
      this.settings.invertY = inv.checked; this.settings.showMinimap = mm.checked; this.settings.weaponBob = bob.checked;
      this.player.sensitivity = this.settings.sensitivity;
      this.player.invertY = this.settings.invertY;
      this.audio.setVolume(this.settings.volume);
      this.hud.setMinimapVisible(this.settings.showMinimap);
      if (gfx.value !== this.settings.graphics) { this.settings.graphics = gfx.value as Settings['graphics']; this.applyGraphics(this.settings.graphics, false); }
      syncPause();
      this.cfg.onSettingsChanged({ ...this.settings });
    };
    for (const el of [sens, vol, fov, gfx]) el.addEventListener('input', apply);
    for (const el of [inv, mm, bob]) el.addEventListener('change', apply);
    this.pauseOverlay.querySelector('#resume-btn')?.addEventListener('click', () => this.requestLock());
    this.pauseOverlay.querySelector('#leave-btn')?.addEventListener('click', () => {
      this.finishMatch(false, true);
    });
    // Re-sync when opened again
    const obs = new MutationObserver(() => { if (!this.pauseOverlay.classList.contains('hidden')) syncPause(); });
    obs.observe(this.pauseOverlay, { attributes: true, attributeFilter: ['class'] });

    this.endOverlay = document.createElement('div');
    this.endOverlay.className = 'overlay hidden';
    this.container.appendChild(this.endOverlay);

    if (this.net) {
      // Connection-lost / waking overlay (server sleep + recovery status).
      this.netOverlay = document.createElement('div');
      this.netOverlay.className = 'overlay hidden';
      this.netOverlay.innerHTML = `
        <div class="sheet" style="text-align:center;width:min(480px,92vw)">
          <div class="tag orange">ONLINE · CONNECTION</div>
          <h2 style="margin-top:10px">RECONNECTING…</h2>
          <p class="mut" id="net-status-text" style="margin-top:8px">Server wake/recovery in progress…</p>
          <p class="mut" style="font-size:12px;margin-top:6px">Free-tier servers sleep after inactivity. Keep this tab open — your spot in the room is held while recovery runs.</p>
          <div class="stack"><button class="btn danger" id="net-leave-btn">LEAVE MATCH</button></div>
        </div>`;
      this.container.appendChild(this.netOverlay);
      this.netStatusText = this.netOverlay.querySelector('#net-status-text') as HTMLElement;
      this.netOverlay.querySelector('#net-leave-btn')?.addEventListener('click', () => {
        void this.net?.leave();
        this.cfg.onExit();
      });

      // Dedicated ranked matchmaking window (PUBG/FF-style search: slots, timer, player list).
      this.mmOverlay = document.createElement('div');
      this.mmOverlay.className = 'overlay hidden';
      this.mmOverlay.style.zIndex = '45'; // above the briefing overlay (z-40) so searching is visible pre-deploy too
      this.mmOverlay.innerHTML = `
        <div class="sheet mm-sheet">
          <div class="tag orange">RANKED MATCHMAKING</div>
          <h2>SEARCHING PLAYERS</h2>
          <div class="mm-slots" id="mm-slots">${'<span class="mm-slot"></span>'.repeat(6)}</div>
          <div class="mm-countline"><span><b id="mm-count">0</b><span id="mm-needed">/2</span> REAL PLAYERS FOUND</span><span class="mm-timer" id="mm-timer">00:00</span></div>
          <ul class="mm-list" id="mm-list"></ul>
          <p class="mut mm-status" id="mm-status">Real players only — ranked never fills with bots.</p>
          <p class="mut" style="font-size:11.5px">Match starts instantly when the 6th real player connects. Keep this tab open; your spot is held if the server sleeps.</p>
          <div class="stack"><button class="btn danger" id="mm-cancel-btn">CANCEL SEARCH</button></div>
        </div>`;
      this.container.appendChild(this.mmOverlay);
      this.mmSlots = this.mmOverlay.querySelector('#mm-slots') as HTMLElement;
      this.mmCount = this.mmOverlay.querySelector('#mm-count') as HTMLElement;
      this.mmTimer = this.mmOverlay.querySelector('#mm-timer') as HTMLElement;
      this.mmList = this.mmOverlay.querySelector('#mm-list') as HTMLElement;
      this.mmStatus = this.mmOverlay.querySelector('#mm-status') as HTMLElement;
      this.mmNeededEl = this.mmOverlay.querySelector('#mm-needed') as HTMLElement;
      this.mmOverlay.querySelector('#mm-cancel-btn')?.addEventListener('click', () => {
        void this.net?.leave();
        this.cfg.onExit();
      });
    }

    this.scopeOverlay = document.createElement('div');
    this.scopeOverlay.style.cssText = 'position:absolute;inset:0;z-index:15;pointer-events:none;display:none;background:radial-gradient(circle at 50% 50%, transparent 32vh, rgba(0,0,0,.97) 36vh);';
    this.scopeOverlay.innerHTML = '<div style="position:absolute;left:50%;top:50%;width:64vh;height:64vh;transform:translate(-50%,-50%);border:2px solid rgba(20,20,20,.9);border-radius:50%"></div>'
      + '<div style="position:absolute;left:50%;top:50%;width:64vh;height:1px;background:rgba(255,60,40,.75);transform:translate(-50%,-50%)"></div>'
      + '<div style="position:absolute;left:50%;top:50%;width:1px;height:64vh;background:rgba(255,60,40,.75);transform:translate(-50%,-50%)"></div>';
    this.container.appendChild(this.scopeOverlay);
  }

  private applyGraphics(q: Settings['graphics'], initial: boolean): void {
    if (!this.renderer) return;
    const dpr = window.devicePixelRatio || 1;
    if (q === 'LOW') { this.renderer.setPixelRatio(1); this.renderer.shadowMap.enabled = false; }
    else if (q === 'MEDIUM') { this.renderer.setPixelRatio(Math.min(dpr, 1.5)); this.renderer.shadowMap.enabled = true; }
    else { this.renderer.setPixelRatio(Math.min(dpr, 2)); this.renderer.shadowMap.enabled = true; }
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // Filmic tone mapping is the single biggest realism lever: prevents blown emissives
    // and crushed shadows that make CG lighting look fake.
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = q === 'HIGH' ? 1.04 : q === 'MEDIUM' ? 1.0 : 0.96;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    if (this.scene) {
      this.scene.environmentIntensity = q === 'HIGH' ? 0.3 : q === 'MEDIUM' ? 0.22 : 0.12;
      if (this.scene.fog instanceof THREE.FogExp2) {
        this.scene.fog.density = q === 'HIGH' ? 0.0085 : q === 'MEDIUM' ? 0.006 : 0.0045;
      }
    }
    if (!initial) {
      this.scene?.traverse((o) => { const m = (o as THREE.Mesh).material as THREE.Material | undefined; if (m) m.needsUpdate = true; });
      if (q !== 'LOW' && !this.composer && this.scene && this.camera) this.setupPostProcessing();
      this.composer?.setPixelRatio(this.renderer.getPixelRatio());
      this.resize();
    }
  }

  // -------------------------------------------------------------- setup
  private setupMatchEntities(): void {
    // Terrain initial
    this.applyTerrainVisuals(true);
    if (this.cfg.mode === 'online' && this.net) {
      // Server-authoritative session: no local bots — remote players arrive via NetClient
      // snapshots, and the server owns rounds, damage, terrain and channels.
      this.phase = 'active';
      const s = this.mapBundle.attackerSpawns[1];
      this.player.teleport(s.x, s.z, s.yawDeg);
      if (this.cfg.spectator) {
        // Drone spectator: start in free-fly broadcast camera overlooking the arena.
        this.droneMode = true;
        this.dronePos.set(0, this.mapBundle.height - 1.6, this.mapBundle.lengthZ * 0.32);
        this.player.yawDeg = 180; // south → looking north across the arena/gem
        this.player.pitchDeg = -18;
      }
      this.net.onSnapshot = (snap) => {
        this.netSnapshot = snap as NetSnapshotLike;
        this.applyNetSnapshot(this.netSnapshot);
      };
      this.net.onEvent = (type, data) => this.handleNetEvent(type, data as Record<string, unknown>);
      this.net.onStatus = (status, message) => this.showNetStatus(status, message);
      if (this.net.lastStatus === 'reconnecting' || this.net.lastStatus === 'waking' || this.net.lastStatus === 'failed') {
        this.showNetStatus(this.net.lastStatus, this.net.lastStatusMessage);
      }
      return;
    }
    if (this.cfg.mode === 'practice' || this.cfg.mode === 'training') {
      this.phase = 'free';
      this.spawnDummySet();
      const s = this.mapBundle.attackerSpawns[1];
      this.player.teleport(s.x, s.z, s.yawDeg);
      if (this.cfg.mode === 'training') {
        this.trainingBeacon.visible = true;
        this.trainingStartAt = this.elapsed;
        this.updateTrainingBeacon();
      }
      return;
    }
    // 1v1 modes: exactly one enemy bot (no ally bots, no bot teammates).
    const mkBot = (idx: number, side: TeamSide) => {
      const spec = BOT_LOADOUTS[idx % BOT_LOADOUTS.length];
      const bot = new Bot(`bot${idx}`, spec.name, side, spec.operator, spec.weapon, spec.skill);
      bot.navNodes = this.mapBundle.waypoints;
      bot.navEdges = this.mapBundle.edges;
      bot.mission = 'patrol';
      this.scene.add(bot.model.group);
      return bot;
    };
    this.bots = [mkBot(3, this.playerRole === 'ATK' ? 'DEF' : 'ATK')];
    if (this.cfg.mode === 'elimination') {
      this.phase = 'free';
      this.resetPositionsForRound(true);
      this.hud.announce('DUEL', `FIRST TO ${this.matchSettings.eliminationTargetKills} KILLS WINS`, 3);
    } else {
      this.startRound(true);
    }
  }

  // -------------------------------------------------------------- online session
  private showNetStatus(status: string, message: string): void {
    if (!this.netOverlay || !this.netStatusText) return;
    if (status === 'connected') { this.netOverlay.classList.add('hidden'); return; }
    if (status === 'closed') return;
    this.netOverlay.classList.remove('hidden');
    this.netStatusText.textContent = message;
  }

  private compassToModelYaw(yawRad: number): number {
    // Server yaw is compass (0=-Z, +π/2=+X). SoldierModel faces +Z at yaw 0.
    return Math.atan2(Math.sin(yawRad), -Math.cos(yawRad));
  }

  private applyNetSnapshot(s: NetSnapshotLike): void {
    if (!s || !Array.isArray(s.players)) return;
    this.netPhase = s.phase;
    this.netPlantedSite = s.plantedSite ?? null;
    const own = s.players.find((p) => p.id === this.net?.sessionId);
    if (own) {
      this.playerRole = own.side;
      this.playerHp = own.hp;
      this.playerArmor = own.armor;
      this.kills = own.kills ?? this.kills;
      this.deaths = own.deaths ?? this.deaths;
      this.headshots = own.headshots ?? this.headshots;
      this.objectivesDone = own.objectivesDone ?? this.objectivesDone;
      if (own.slot === 'primary' || own.slot === 'secondary') {
        const w = this.weapons[own.slot];
        w.mag = own.mag; w.reserve = own.reserve;
      }
      this.abilityCooldown = own.abilityReadyIn ?? 0;
      if (own.alive && !this.playerAlive) { this.playerAlive = true; this.hud.spectate(null); }
      if (!own.alive && this.playerAlive) { this.playerAlive = false; this.channel = null; }
      if (this.playerAlive || own.alive) {
        const dx = own.x - this.player.body.x;
        const dz = own.z - this.player.body.z;
        const dist = Math.hypot(dx, dz);
        const yawDeg = ((own.yaw * 180) / Math.PI % 360 + 360) % 360;
        if (dist > 2.5) this.player.teleport(own.x, own.z, yawDeg);
        else if (dist > 0.35) { this.player.body.x += dx * 0.18; this.player.body.z += dz * 0.18; }
        this.player.body.y = own.y;
      }
    }
    // Terrain (doors/breaches/covers/lights) — applied only when it actually changes.
    if (s.terrain) {
      const tj = JSON.stringify(s.terrain);
      if (tj !== this.lastTerrainJson) {
        this.lastTerrainJson = tj;
        this.terrain.doorsOpen = { ...s.terrain.doorsOpen };
        this.terrain.breachIntact = { ...s.terrain.breachIntact };
        this.terrain.coverRaised = { ...s.terrain.coverRaised };
        this.terrain.lightsOn = s.terrain.lightsOn;
        for (const d of ['door_security', 'door_alpha', 'door_bravo'] as DoorId[]) this.builder.setDoor(d, this.terrain.doorsOpen[d]);
        for (const c of ['cover_north', 'cover_south']) this.builder.setCover(c, this.terrain.coverRaised[c]);
        this.builder.setLights(this.terrain.lightsOn);
        for (const b of this.mapBundle.breach) {
          if (this.terrain.breachIntact[b.id]) this.builder.resetBreach(b.id);
          else this.builder.breach(b.id);
        }
        this.rebuildFrameColliders();
      }
    }
    if (s.queue && Number(s.queue.needed) > 0) this.queueNeeded = Number(s.queue.needed);
    if (s.gem) {
      this.gemPosNow = { x: Number(s.gem.x ?? 0), z: Number(s.gem.z ?? 0) };
      this.gemCarrierId = s.gem.carrierId ? (s.gem.carrierId === this.net?.sessionId ? 'player' : String(s.gem.carrierId)) : null;
    }
    this.syncNetBarriers(s);
    this.syncNetPucks(s);
    // Remote players.
    const seen = new Set<string>();
    for (const p of s.players) {
      if (p.id === this.net?.sessionId) continue;
      seen.add(p.id);
      let r = this.remotes.get(p.id);
      const snapState = { x: p.x, z: p.z, y: p.y, yaw: p.yaw, pitch: p.pitch, hp: p.hp, alive: p.alive, crouching: p.crouching };
      if (!r) {
        const model = new SoldierModel(p.side, p.name);
        model.group.position.set(p.x, p.y, p.z);
        this.scene.add(model.group);
        r = { id: p.id, name: p.name, side: p.side, model, cur: { ...snapState }, tgt: { ...snapState } };
        this.remotes.set(p.id, r);
      }
      const wasAlive = r.tgt.alive;
      r.tgt = snapState;
      r.side = p.side; r.name = p.name;
      if (p.alive && !wasAlive) { r.model.revive(); r.cur = { ...snapState }; }
      if (!p.alive && wasAlive) r.model.kill();
      r.model.setHealthFrac(Math.max(0, p.hp / 100));
    }
    for (const id of [...this.remotes.keys()]) {
      if (!seen.has(id)) {
        const r = this.remotes.get(id)!;
        this.scene.remove(r.model.group);
        this.remotes.delete(id);
      }
    }
    // Ranked matchmaking queue: while the server waits for 6 real players, show the
    // dedicated matchmaking window (slots + timer + player list). Hidden at match start.
    if (s.phase === 'waiting') {
      // Searching happens in the PLAY lobby (rival card + timer) — no separate in-game screen.
      if (!this.queueSinceAt) this.queueSinceAt = performance.now();
    } else {
      this.queueSinceAt = 0;
      this.mmOverlay?.classList.add('hidden');
    }
    // Phase transition announcements (server-owned clocks).
    if (this.netPrevPhase && this.netPrevPhase !== s.phase) {
      if (s.phase === 'active') { this.hud.announce('ROUND LIVE', '', 1.6); this.audio.countdownTick(); }
      if (s.phase === 'planted') { this.hud.announce('X-CORE ACTIVATED', `${s.plantedSite ?? ''} — ${Math.ceil(s.timer)}s TO DETONATION`, 2.6); this.audio.plantBeep(true); }
    }
    this.netPrevPhase = s.phase;
  }

  private syncNetBarriers(s: NetSnapshotLike): void {
    const list = s.barriers ?? [];
    const seen = new Set<string>();
    for (const b of list) {
      seen.add(b.id);
      if (!this.netBarrierMeshes.has(b.id)) {
        const friendly = b.team === this.playerRole;
        const mat = new THREE.MeshStandardMaterial({
          color: friendly ? 0x2b6ea8 : 0x8a4a1d, emissive: friendly ? 0x1d4a7a : 0x7a3a10,
          emissiveIntensity: 0.9, transparent: true, opacity: 0.42, roughness: 0.2, metalness: 0.3, side: THREE.DoubleSide,
        });
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(Math.max(0.1, b.w), 2.1, Math.max(0.1, b.d)), mat);
        mesh.position.set(b.x, 1.05, b.z);
        this.scene.add(mesh);
        this.netBarrierMeshes.set(b.id, mesh);
      }
    }
    for (const [id, mesh] of [...this.netBarrierMeshes.entries()]) {
      if (!seen.has(id)) { this.scene.remove(mesh); this.netBarrierMeshes.delete(id); }
    }
  }

  private syncNetPucks(s: NetSnapshotLike): void {
    const list = s.pucks ?? [];
    const seen = new Set<string>();
    for (const pk of list) {
      const key = `${Math.round(pk.x * 10)}:${Math.round(pk.z * 10)}`;
      seen.add(key);
      if (!this.netPuckMeshes.has(key)) {
        const grp = new THREE.Group();
        const base = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.3, 0.18, 12), new THREE.MeshStandardMaterial({ color: 0x23262b, roughness: 0.4, metalness: 0.7 }));
        base.position.y = 0.09; grp.add(base);
        const eye = new THREE.Mesh(new THREE.SphereGeometry(0.11, 12, 10), new THREE.MeshStandardMaterial({ color: 0x39d98a, emissive: 0x1fae5c, emissiveIntensity: 2.4 }));
        eye.position.y = 0.26; grp.add(eye);
        grp.position.set(pk.x, 0, pk.z);
        this.scene.add(grp);
        this.netPuckMeshes.set(key, grp);
      }
    }
    for (const [key, grp] of [...this.netPuckMeshes.entries()]) {
      if (!seen.has(key)) { this.scene.remove(grp); this.netPuckMeshes.delete(key); }
    }
  }

  private updateRemotes(dt: number): void {
    for (const r of this.remotes.values()) {
      const k = Math.min(1, dt * 10);
      const prevX = r.cur.x, prevZ = r.cur.z;
      r.cur.x += (r.tgt.x - r.cur.x) * k;
      r.cur.z += (r.tgt.z - r.cur.z) * k;
      r.cur.y += (r.tgt.y - r.cur.y) * k;
      let dyaw = r.tgt.yaw - r.cur.yaw;
      while (dyaw > Math.PI) dyaw -= Math.PI * 2;
      while (dyaw < -Math.PI) dyaw += Math.PI * 2;
      r.cur.yaw += dyaw * k;
      r.cur.pitch = r.tgt.pitch;
      r.cur.alive = r.tgt.alive;
      r.cur.crouching = r.tgt.crouching;
      r.cur.hp = r.tgt.hp;
      r.model.group.position.set(r.cur.x, r.cur.y, r.cur.z);
      const speed = dt > 0 ? Math.hypot(r.cur.x - prevX, r.cur.z - prevZ) / dt : 0;
      r.model.update(dt, speed, r.cur.crouching, -r.cur.pitch, this.compassToModelYaw(r.cur.yaw));
    }
  }

  /** Refresh the ranked matchmaking window (slots, timer, queued player names). */
  private updateMatchmaking(players: { name: string; side: TeamSide }[], elapsedSec: number, needed = this.queueNeeded): void {
    if (!this.mmOverlay || !this.mmSlots || !this.mmCount || !this.mmTimer || !this.mmList || !this.mmStatus) return;
    this.mmOverlay.classList.remove('hidden');
    if (this.mmSlots.children.length !== needed) {
      this.mmSlots.innerHTML = '<span class="mm-slot"></span>'.repeat(needed);
    }
    if (this.mmNeededEl) this.mmNeededEl.textContent = `/${needed}`;
    const slots = this.mmSlots.children;
    for (let i = 0; i < slots.length; i++) slots[i].classList.toggle('filled', i < players.length);
    this.mmCount.textContent = String(players.length);
    const mm = String(Math.floor(elapsedSec / 60)).padStart(2, '0');
    const ss = String(elapsedSec % 60).padStart(2, '0');
    this.mmTimer.textContent = `${mm}:${ss}`;
    this.mmStatus.textContent = players.length >= needed
      ? 'Match found — starting…'
      : 'Real players only — ranked never fills with bots. The match starts the moment both players connect.';
    const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
    this.mmList.innerHTML = players.map((p, i) =>
      `<li><span class="mm-num">${i + 1}</span><span class="mm-name">${esc(p.name)}</span><span class="mm-side">${p.side}</span></li>`,
    ).join('');
  }

  private handleNetEvent(type: string, data: Record<string, unknown>): void {
    const selfId = this.net?.sessionId ?? '';
    switch (type) {
      case 'hit':
        if (data.shooterId === selfId) { this.hud.hitmarker(false); this.audio.hitmarker(false); }
        break;
      case 'kill': {
        const mine = data.killerId === selfId;
        this.hud.killfeed(String(data.killerName ?? 'OPERATOR'), String(data.victimName ?? 'OPERATOR'), String(data.weaponId ?? ''), mine);
        if (mine) this.audio.killConfirm();
        break;
      }
      case 'damageTaken':
        this.hud.damageDirection(Number(data.fromYaw ?? 0), this.player.yawDeg);
        this.audio.hurt();
        break;
      case 'roundEnd': {
        if (data.draw) { this.hud.announce('ROUND DRAW', 'THE GEM WAS NOT TAKEN — REPLAY', 2.6); this.audio.countdownTick(); break; }
        const wonRound = data.winner === this.playerRole;
        this.hud.announce(wonRound ? 'ROUND WON' : 'ROUND LOST', String(data.reason ?? '').toUpperCase(), 3);
        if (wonRound) this.audio.roundWin(); else this.audio.roundLose();
        break;
      }
      case 'matchEnd': {
        const wonMatch = data.winner === this.playerRole;
        if (this.netSnapshot) {
          this.netSnapshot.match.atkScore = Number(data.atkScore ?? 0);
          this.netSnapshot.match.defScore = Number(data.defScore ?? 0);
        }
        this.finishMatch(wonMatch, false);
        break;
      }
      case 'sensorPing':
        this.hud.toast(`Motion sensor — ${String(data.zoneLabel ?? 'area')} area`, true);
        this.audio.sensorPing();
        this.minimapPings.push({ x: Number(data.x ?? 0), z: Number(data.z ?? 0), t: 1 });
        break;
      case 'system':
        if (data.text) this.hud.toast(String(data.text), true);
        break;
      case 'chat':
        this.hud.toast(`${String(data.from ?? 'OPERATOR')}: ${String(data.text ?? '')}`, true);
        break;
      case 'queue': {
        const count = Number(data.count ?? 0);
        if (Number(data.needed) > 0) this.queueNeeded = Number(data.needed);
        if (data.state === 'found') {
          this.queueSinceAt = 0;
          this.netOverlay?.classList.add('hidden');
          this.mmOverlay?.classList.add('hidden');
          this.hud.toast(`Match found — ${count}/6 players! Get ready…`, true);
          this.audio.sensorPing();
        } else {
          // Lobby already showed the search; in-game we only react to 'found'.
        }
        break;
      }
      case 'recovered':
        this.hud.toast('Connection recovered — match state re-synced', true);
        break;
      case 'connectionFailed':
        this.showNetStatus('failed', 'Server unreachable after recovery attempts. Returning to menu…');
        window.setTimeout(() => { if (!this.disposed) this.cfg.onExit(); }, 2500);
        break;
      default:
        break; // terrainSync etc. are applied from the next snapshot
    }
  }

  private sendNetInput(): void {
    if (!this.net?.room) return;
    const now = performance.now() / 1000;
    if (now - this.lastNetSendAt < 0.05) return;
    this.lastNetSendAt = now;
    const inp = this.player.input();
    this.net.sendInput({
      type: 'input',
      seq: ++this.netSeq,
      moveX: (inp.right ? 1 : 0) - (inp.left ? 1 : 0),
      moveZ: (inp.forward ? 1 : 0) - (inp.back ? 1 : 0),
      yaw: (this.player.yawDeg * Math.PI) / 180,
      pitch: (this.player.pitchDeg * Math.PI) / 180,
      jump: inp.jumpPressed,
      sprint: this.player.sprinting,
      crouch: this.player.crouching,
      fire: this.triggerHeld,
      ads: this.adsHeld,
    });
  }

  private spawnDummySet(): void {
    for (const spot of DUMMY_SPOTS) {
      const model = new SoldierModel('DUMMY', 'TARGET');
      model.group.position.set(spot.x, 0, spot.z);
      this.scene.add(model.group);
      this.dummies.push({ model, x: spot.x, z: spot.z, yaw: spot.yaw, hp: 60, alive: true, respawnAt: 0, falling: -1 });
    }
  }

  private teammates(): Bot[] { return this.bots.filter((b) => b.side === this.playerRole); }
  private enemies(): Bot[] { return this.bots.filter((b) => b.side !== this.playerRole); }
  private enemyOf(side: TeamSide): Bot[] { return this.bots.filter((b) => b.side !== side); }

  private spawnsFor(role: TeamSide) { return role === 'ATK' ? this.mapBundle.attackerSpawns : this.mapBundle.defenderSpawns; }

  private resetPositionsForRound(first = false): void {
    void first;
    const atkSpawns = this.spawnsFor('ATK'), defSpawns = this.spawnsFor('DEF');
    const mySpawns = this.spawnsFor(this.playerRole);
    // Player
    this.player.teleport(mySpawns[1].x, mySpawns[1].z, mySpawns[1].yawDeg);
    this.playerAlive = true;
    this.playerHp = 100; this.playerArmor = 50;
    for (const slot of ['primary', 'secondary'] as WeaponSlot[]) {
      const w = this.weapons[slot]; const def = WEAPONS[w.id];
      w.mag = def.magazine; w.reserve = def.reserveAmmo; w.reloading = 0;
    }
    this.activeSlot = 'primary';
    this.weaponView.setWeapon(this.weapons.primary.id);
    this.bloom = 0; this.recoilKick = 0; this.abilityCooldown = 0;
    this.channel = null;
    // Bots by side index
    let ai = 0, di = 0;
    for (const bot of this.bots) {
      const spawns = bot.side === 'ATK' ? atkSpawns : defSpawns;
      const idx = bot.side === 'ATK' ? (ai++) % spawns.length : (di++) % spawns.length;
      const s = spawns[idx];
      bot.teleport(s.x + (idx - 1) * 0.8, s.z, s.yawDeg);
      bot.mission = 'patrol';
      bot.hasLOS = false; bot.losTargetId = null; bot.losTargetPos = null;
    }
    // Terrain reset each round (competitive reset)
    this.terrain = {
      doorsOpen: { door_security: false, door_alpha: false, door_bravo: false },
      breachIntact: { breach_alpha: true, breach_bravo: true },
      coverRaised: { cover_north: false, cover_south: false },
      lightsOn: true,
    };
    this.applyTerrainVisuals(true);
    for (const b of this.mapBundle.breach) this.builder.resetBreach(b.id);
    for (const o of this.mapBundle.objectives) this.builder.setObjectiveState(o.id, 'idle');
    this.plantedSiteId = null;
    this.detonationTimer = 0;
    // clear barriers/pucks
    for (const b of this.barriers) this.scene.remove(b.mesh);
    this.barriers = [];
    for (const p of this.pucks) this.scene.remove(p.mesh);
    this.pucks = [];
    this.rebuildFrameColliders();
  }

  private applyTerrainVisuals(_snap = false): void {
    for (const d of ['door_security', 'door_alpha', 'door_bravo'] as DoorId[]) this.builder.setDoor(d, this.terrain.doorsOpen[d]);
    for (const c of ['cover_north', 'cover_south']) this.builder.setCover(c, this.terrain.coverRaised[c]);
    this.builder.setLights(this.terrain.lightsOn);
  }

  private rebuildFrameColliders(): void {
    const extras: BoxCollider[] = this.barriers.map((b) => ({
      id: b.id, x: b.x, z: b.z, w: b.w, d: b.d, y0: 0, y1: 2.1, material: 'glass', solid: true,
    }));
    this.frameColliders = [...this.builder.staticColliders(), ...this.builder.dynamicColliders(this.terrain, extras)];
  }

  // -------------------------------------------------------------- rounds
  private startRound(first = false): void {
    this.resetPositionsForRound(first);
    this.xcore.phase = 'PRE_ROUND';
    this.phase = 'pre_round';
    this.phaseTimer = 5;
    this.roundTimer = this.matchSettings.roundSeconds;
    this.gemCarrierId = null;
    this.gemPosNow = { ...this.mapBundle.gemPos };
    this.gemChannelT = 0;
    this.gemBotChannelT = 0;
    this.chosenSite = Math.random() < 0.5 ? 'ALPHA' : 'BRAVO';
    // Assign attacker bots: one planter to chosen site, others support other site or chosen
    const atkBots = this.bots.filter((b) => b.side === 'ATK');
    atkBots.forEach((b, i) => {
      b.objectiveId = i === 0 ? this.chosenSite : (Math.random() < 0.65 ? this.chosenSite : (this.chosenSite === 'ALPHA' ? 'BRAVO' : 'ALPHA'));
      b.mission = i === 0 ? 'plant' : 'attack';
    });
    const defBots = this.bots.filter((b) => b.side === 'DEF');
    defBots.forEach((b, i) => {
      b.objectiveId = i % 2 === 0 ? 'ALPHA' : 'BRAVO';
      b.mission = 'defend';
    });
    this.channel = null;
    this.spectateIdx = 0;
    this.hud.spectate(null);
    this.hud.announce(`ROUND ${this.xcore.round}`, this.gemEnabled ? 'TAKE THE MID GEM — HOLD IT TO THE BUZZER' : (this.playerRole === 'ATK' ? `ATTACK ${this.chosenSite === 'ALPHA' ? 'ALPHA' : 'BRAVO'} — ACTIVATE THE X-CORE` : 'DEFEND ALPHA & BRAVO'), 2.8);
    this.audio.roundStart();
  }

  private endRound(winner: TeamSide, reason: string): void {
    if (this.phase === 'round_end' || this.phase === 'match_end') return;
    this.phase = 'round_end';
    this.phaseTimer = 3.6;
    this.channel = null;
    const res = applyRoundWin(this.xcore, winner);
    const playerWon = winner === this.playerRole;
    this.hud.announce(playerWon ? 'ROUND WON' : 'ROUND LOST', reason.toUpperCase(), 3.2);
    if (playerWon) this.audio.roundWin(); else this.audio.roundLose();
    if (winner === 'ATK' && this.plantedSiteId) {
      const site = this.mapBundle.objectives.find((o) => o.id === this.plantedSiteId)!;
      this.effects.explosion(new THREE.Vector3(site.x, 1.4, site.z));
      this.audio.explosion();
      this.builder.setObjectiveState(site.id, 'detonated');
    }
    if (res.matchFinished) {
      // phaseTimer handle transitions to match_end screen
      this.phaseTimer = 1.6;
      (this as unknown as { pendingMatchEnd: boolean }).pendingMatchEnd = true;
    } else if (res.sideSwitch) {
      (this as unknown as { pendingSideSwitch: boolean }).pendingSideSwitch = true;
    }
  }

  private finishMatch(won: boolean, abandoned: boolean): void {
    if (this.phase === 'match_end' && !abandoned) return;
    this.phase = 'match_end';
    document.exitPointerLock?.();
    const result: MatchResult = {
      mode: this.cfg.mode,
      ranked: this.cfg.ranked === true || this.cfg.mode === 'online',
      won: abandoned ? false : won,
      roundsFor: this.cfg.mode === 'online' && this.netSnapshot
        ? (this.playerRole === 'ATK' ? this.netSnapshot.match.atkScore : this.netSnapshot.match.defScore)
        : this.isCompetitive ? (this.playerRole === 'ATK' ? this.xcore.atkScore : this.xcore.defScore) : this.eliminationKills[this.playerRole],
      roundsAgainst: this.cfg.mode === 'online' && this.netSnapshot
        ? (this.playerRole === 'ATK' ? this.netSnapshot.match.defScore : this.netSnapshot.match.atkScore)
        : this.isCompetitive ? (this.playerRole === 'ATK' ? this.xcore.defScore : this.xcore.atkScore) : this.eliminationKills[this.playerRole === 'ATK' ? 'DEF' : 'ATK'],
      kills: this.kills, deaths: this.deaths, headshots: this.headshots,
      objectivesDone: this.objectivesDone, durationSec: Math.round(this.elapsed), abandoned,
    };
    this.cfg.onMatchEnd(result);
    const acc = this.shotsFired > 0 ? Math.round((this.kills + this.headshots) * 0 + (this.kills / Math.max(1, this.kills + this.deaths)) * 100) : 0;
    void acc;
    const title = abandoned ? 'MATCH ABANDONED' : result.won ? 'VICTORY' : 'DEFEAT';
    const rankNote = result.ranked ? ' · Ranked — RR updated' : ' · Classic — RR unchanged';
    const subtitle = abandoned ? 'Progress from this match was not recorded.'
      : this.isCompetitive
        ? `Final score ${this.xcore.atkScore} — ${this.xcore.defScore} · K/D ${result.kills}/${result.deaths} · Headshots ${result.headshots} · Objectives ${result.objectivesDone}${rankNote}`
        : `K/D ${result.kills}/${result.deaths} · Headshots ${result.headshots}${rankNote}`;
    this.endOverlay.innerHTML = `
      <div class="sheet" style="text-align:center">
        <div class="tag ${result.won && !abandoned ? 'orange' : 'blue'}">MATCH RESULT · ${this.cfg.mode.toUpperCase()}</div>
        <h2 style="font-size:54px;margin:12px 0 4px;color:${result.won && !abandoned ? '#ff9a3d' : '#e8ecf1'}">${title}</h2>
        <p class="mut">${subtitle}</p>
        <p class="mut" style="margin-top:6px">${abandoned ? 'Your placement, RR and career stats were left unchanged.' : 'Stats recorded locally. Connect the API/ranked service for global ladder play — see docs/MULTIPLAYER.md.'}</p>
        <div class="stack"><button class="btn primary" id="end-continue">RETURN TO MENU</button><button class="btn" id="end-replay">PLAY AGAIN</button></div>
      </div>`;
    this.endOverlay.classList.remove('hidden');
    this.endOverlay.querySelector('#end-continue')?.addEventListener('click', () => this.cfg.onExit());
    this.endOverlay.querySelector('#end-replay')?.addEventListener('click', () => this.cfg.onExit());
    this.audio.matchEnd(result.won === true);
  }

  // -------------------------------------------------------------- weapons/combat
  private activeWeapon(): WeaponRuntime { return this.weapons[this.activeSlot]; }
  private activeDef() { return WEAPONS[this.activeWeapon().id]; }

  private switchWeapon(slot: WeaponSlot): void {
    if (slot === this.activeSlot || this.swapTimer > 0) return;
    const cur = this.activeWeapon();
    cur.reloading = 0; // cancel reload on swap (partial mag kept)
    this.activeSlot = slot;
    this.weaponView.setWeapon(this.activeWeapon().id);
    this.swapTimer = 0.32;
    this.bloom = Math.max(0, this.bloom * 0.5);
    this.audio.uiClick();
    if (this.cfg.mode === 'online') this.net?.send('weaponSwitch', { slot });
  }

  private startReloadPlayer(): void {
    const w = this.activeWeapon(); const def = this.activeDef();
    if (w.reloading > 0 || w.mag >= def.magazine || w.reserve <= 0 || !this.playerAlive) return;
    if (this.cfg.mode === 'online') this.net?.send('reload', {});
    w.reloading = def.reloadTime; w.reloadDuration = def.reloadTime;
    this.audio.reload();
  }

  private spreadDirection(): THREE.Vector3 {
    const def = this.activeDef();
    const ads = this.weaponView.adsBlend;
    let spreadDeg = def.spreadHip + (def.spreadAds - def.spreadHip) * ads;
    spreadDeg += this.bloom * 1.6;
    const speed = this.playerSpeedNow;
    if (!this.player.grounded) spreadDeg += 1.6;
    else if (speed > 5) spreadDeg += 1.1;
    else if (speed > 1.5) spreadDeg += 0.5;
    if (this.player.crouching) spreadDeg *= 0.8;
    const look = this.player.lookDir();
    const dir = new THREE.Vector3(look.x, look.y, look.z).normalize();
    // apply recoil offset visually by adding to pitch temporarily for the shot line
    const yawRad = (this.player.yawDeg * Math.PI) / 180;
    const fwd = new THREE.Vector3(Math.sin(yawRad), 0, -Math.cos(yawRad));
    const right = new THREE.Vector3(Math.cos(yawRad), 0, Math.sin(yawRad));
    const up = new THREE.Vector3().crossVectors(right, fwd).normalize();
    // up from cross may point down depending handedness; ensure positive Y component
    if (up.y < 0) up.negate();
    const recoilPitchRad = (this.recoilOffsetDeg * Math.PI) / 180;
    dir.addScaledVector(new THREE.Vector3(0, 1, 0), Math.tan(recoilPitchRad) * 0.6);
    const spreadRad = (spreadDeg * Math.PI) / 180;
    const a = Math.random() * Math.PI * 2;
    const r = Math.tan(spreadRad) * Math.sqrt(Math.random());
    dir.addScaledVector(right, Math.cos(a) * r).addScaledVector(up, Math.sin(a) * r);
    return dir.normalize();
  }

  private tryFirePlayer(now: number): void {
    const def = this.activeDef(); const w = this.activeWeapon();
    if (!this.playerAlive || this.swapTimer > 0) return;
    if (this.phase === 'pre_round' || this.phase === 'round_end' || this.phase === 'match_end') return;
    const wantFire = def.automatic ? this.triggerHeld : this.triggerEdge;
    if (!wantFire) { this.triggerEdge = false; return; }
    this.triggerEdge = false;
    if (this.fireCooldown > 0) return;
    if (w.reloading > 0) return;
    if (w.mag <= 0) { this.audio.dryFire(); this.fireCooldown = 0.25; this.startReloadPlayer(); return; }

    this.fireCooldown = shotIntervalSeconds(def);
    w.mag--;
    this.shotsFired += def.pellets;
    this.lastPlayerFireAt = now; this.lastPlayerFirePos = { x: this.player.body.x, z: this.player.body.z };
    this.bloom = Math.min(2.2, this.bloom + def.bloomPerShot);
    this.recoilKick = Math.min(1.4, this.recoilKick + def.recoilPitch * 0.55);
    this.recoilOffsetDeg = Math.min(4.5, this.recoilOffsetDeg + def.recoilPitch * 0.5);
    this.player.pitchDeg = Math.max(-89, Math.min(89, this.player.pitchDeg + def.recoilPitch * 0.32));
    this.weaponView.fireFlash();
    this.audio.shoot(def.soundProfile, 0, true);

    const camPos = this.player.eyePos;
    this.camera.updateMatrixWorld(true);
    const muzzle = this.weaponView.muzzleWorld(new THREE.Vector3());
    const origin = new THREE.Vector3(camPos.x, camPos.y, camPos.z);

    let anyHit = false; let anyKill = false;
    for (let p = 0; p < def.pellets; p++) {
      const dir = this.spreadDirection();
      const wallHit = raycastWorld(this.frameColliders, origin.x, origin.y, origin.z, dir.x, dir.y, dir.z, def.range);
      const wallDist = wallHit ? wallHit.distance : def.range;
      let bestBot: Bot | null = null; let bestDummy: DummyEnt | null = null;
      let bestDist = wallDist; let bestHead = false; let remoteHit = false;
      for (const bot of this.bots) {
        if (!bot.alive || bot.side === this.playerRole) continue;
        const hit = raycastCapsule(origin.x, origin.y, origin.z, dir.x, dir.y, dir.z, bot.body.x, bot.body.z, bot.body.y, bot.height, 0.46, wallDist);
        if (hit && hit.distance < bestDist) { bestDist = hit.distance; bestBot = bot; bestDummy = null; bestHead = hit.headshot; remoteHit = false; }
      }
      // Online: remote players stop the visual tracer; damage itself is server-decided
      // (hitmarker arrives via the server 'hit' event). Friendly remotes are pass-through.
      for (const r of this.remotes.values()) {
        if (!r.cur.alive || r.side === this.playerRole) continue;
        const hit = raycastCapsule(origin.x, origin.y, origin.z, dir.x, dir.y, dir.z, r.cur.x, r.cur.z, r.cur.y, r.cur.crouching ? 1.25 : 1.8, 0.46, wallDist);
        if (hit && hit.distance < bestDist) { bestDist = hit.distance; bestBot = null; bestDummy = null; bestHead = hit.headshot; remoteHit = true; }
      }
      for (const d of this.dummies) {
        if (!d.alive) continue;
        const hit = raycastCapsule(origin.x, origin.y, origin.z, dir.x, dir.y, dir.z, d.x, d.z, 0, 1.8, 0.46, wallDist);
        if (hit && hit.distance < bestDist) { bestDist = hit.distance; bestDummy = d; bestBot = null; bestHead = hit.headshot; remoteHit = false; }
      }
      const end = origin.clone().addScaledVector(dir, bestDist);
      this.effects.tracer(muzzle, end, def.pellets > 1 ? 0xffb03d : 0xffc46b);
      if (bestBot) {
        const raw = falloffDamage(def, bestDist) * (bestHead ? def.headshotMultiplier : 1) * (this.gemCarrierId === 'player' ? 1.15 : 1);
        const dealt = bestBot.applyDamage(raw);
        void dealt;
        anyHit = true;
        if (bestHead) this.headshots += 0; // headshot kill stat counted on kill below
        this.effects.impact(end, dir.clone().negate(), bestHead ? 0xff5533 : 0xffd27a);
        if (!bestBot.alive) {
          anyKill = true;
          this.onPlayerKill(bestBot, def.id, bestHead);
        }
      } else if (bestDummy) {
        anyHit = true;
        bestDummy.hp -= falloffDamage(def, bestDist) * (bestHead ? def.headshotMultiplier : 1);
        this.effects.impact(end, dir.clone().negate(), 0x39d98a);
        if (bestDummy.hp <= 0 && bestDummy.alive) {
          bestDummy.alive = false; bestDummy.falling = 0; bestDummy.respawnAt = now + 2.5;
          this.kills++;
          if (this.cfg.mode === 'training') this.advanceTraining();
        }
      } else if (remoteHit) {
        this.effects.impact(end, dir.clone().negate(), bestHead ? 0xff5533 : 0xffd27a);
      } else if (wallHit) {
        // Barrier integrity
        const barrier = this.barriers.find((b) => b.id === wallHit.colliderId);
        if (barrier) {
          barrier.hp -= falloffDamage(def, wallDist); this.effects.impact(end, dir.clone().negate(), 0x4da3ff);
          if (barrier.hp <= 0) this.destroyBarrier(barrier, true);
        } else {
          this.effects.impact(end, dir.clone().negate());
        }
      }
    }
    if (anyHit) { this.hud.hitmarker(anyKill); this.audio.hitmarker(anyKill); if (anyKill) this.audio.killConfirm(); }
    if (w.mag === 0) this.startReloadPlayer();
  }

  private onPlayerKill(bot: Bot, weaponId: WeaponId, headshot: boolean): void {
    if (this.gemCarrierId === bot.id) this.dropGemAt(bot.body.x, bot.body.z);
    bot.die();
    this.kills++;
    if (headshot) this.headshots++;
    this.hud.killfeed(this.cfg.username, bot.name, weaponId, true);
    this.checkEliminationEnd();
    this.checkRoundElimination();
    void THREE;
  }

  private destroyBarrier(b: BarrierEnt, byPlayer: boolean): void {
    this.scene.remove(b.mesh);
    this.barriers = this.barriers.filter((x) => x !== b);
    this.rebuildFrameColliders();
    const at = new THREE.Vector3(b.x, 1.2, b.z);
    this.effects.impact(at, new THREE.Vector3(0, 1, 0), 0x4da3ff);
    if (byPlayer) this.hud.toast('Enemy barrier destroyed');
  }

  private damagePlayer(raw: number, attacker: Bot | null, headshot = false, fromPos?: { x: number; z: number }): void {
    if (!this.playerAlive || this.phase === 'free' && !this.isCompetitive && this.cfg.mode !== 'elimination') return;
    if (!this.playerAlive) return;
    let remaining = raw;
    if (this.playerArmor > 0) {
      const absorbed = Math.min(this.playerArmor, remaining * 0.5);
      this.playerArmor = Math.max(0, this.playerArmor - absorbed);
      remaining -= absorbed;
    }
    this.playerHp -= remaining;
    this.audio.hurt();
    if (fromPos) {
      // compass bearing to attacker
      const dx = fromPos.x - this.player.body.x, dz = fromPos.z - this.player.body.z;
      const bearing = (Math.atan2(dx, -dz) * 180) / Math.PI;
      this.hud.damageDirection(bearing, this.player.yawDeg);
    }
    if (this.playerHp <= 0) {
      this.playerHp = 0;
      this.playerAlive = false;
      if (this.gemCarrierId === 'player') this.dropGemAt(this.player.body.x, this.player.body.z);
      this.deaths++;
      this.hud.killfeed(attacker ? attacker.name : 'HOSTILE', this.cfg.username, attacker ? attacker.weaponId : '—', false);
      this.channel = null;
      if (attacker?.side === this.playerRole) { /* friendly fire off, unreachable */ }
      if (this.cfg.mode === 'elimination') {
        this.respawnTimer = this.matchSettings.respawnSeconds;
        this.eliminationKills[attacker?.side ?? (this.playerRole === 'ATK' ? 'DEF' : 'ATK')]++;
        this.checkEliminationEnd();
      } else if (this.isCompetitive) {
        this.spectateIdx = 0;
        this.checkRoundElimination();
      }
    }
    void headshot;
  }

  private respawnPlayer(): void {
    const spawns = this.spawnsFor(this.playerRole);
    const s = spawns[Math.floor(Math.random() * spawns.length)];
    this.player.teleport(s.x, s.z, s.yawDeg);
    this.playerHp = 100; this.playerArmor = 50; this.playerAlive = true;
    for (const slot of ['primary', 'secondary'] as WeaponSlot[]) {
      const w = this.weapons[slot]; const def = WEAPONS[w.id];
      if (w.reserve < def.magazine) w.reserve = def.reserveAmmo;
      if (w.mag <= 0) w.mag = def.magazine;
      w.reloading = 0;
    }
    this.hud.spectate(null);
    this.hud.toast('Redeployed');
  }

  // -------------------------------------------------------------- abilities & terrain
  private nearestBreachPoint(maxDist = 3.4): string | null {
    let best: string | null = null; let bd = maxDist;
    for (const b of this.mapBundle.breach) {
      if (!this.terrain.breachIntact[b.id]) continue;
      const d = Math.hypot(b.x - this.player.body.x, b.z - this.player.body.z);
      if (d < bd) { bd = d; best = b.id; }
    }
    return best;
  }

  private nearestClosedDoor(maxDist = 3.6): DoorId | null {
    const doors: { id: DoorId; x: number; z: number }[] = [
      { id: 'door_security', x: -18, z: 0 }, { id: 'door_alpha', x: 12, z: -18 }, { id: 'door_bravo', x: 12, z: 18 },
    ];
    let best: DoorId | null = null; let bd = maxDist;
    for (const d of doors) {
      if (this.terrain.doorsOpen[d.id]) continue;
      const dist = Math.hypot(d.x - this.player.body.x, d.z - this.player.body.z);
      if (dist < bd) { bd = dist; best = d.id; }
    }
    return best;
  }

  private useAbility(): void {
    if (!this.playerAlive || this.abilityCooldown > 0 || this.swapTimer > 0) return;
    if (this.phase === 'pre_round' || this.phase === 'round_end') return;
    if (this.cfg.mode === 'online') {
      // Server validates range/cooldown and broadcasts the effect; snapshot syncs cooldown.
      this.net?.send('ability', { operatorId: this.cfg.operator });
      this.abilityCooldown = Math.max(this.abilityCooldown, 1);
      return;
    }
    const op = OPERATORS[this.cfg.operator];
    if (this.cfg.operator === 'BREACHER') {
      const breachId = this.nearestBreachPoint();
      const doorId = breachId ? null : this.nearestClosedDoor();
      if (breachId) {
        this.terrain.breachIntact[breachId] = false;
        this.builder.breach(breachId);
        const bp = this.mapBundle.breach.find((b) => b.id === breachId)!;
        this.effects.explosion(new THREE.Vector3(bp.x, 1.5, bp.z));
        this.audio.explosion();
        this.abilityCooldown = op.cooldownSeconds;
        this.rebuildFrameColliders();
        const siteLabel = breachId === 'breach_alpha' ? 'Alpha' : 'Bravo';
        if (this.playerRole === 'DEF') this.hud.toast(`BREACH — ${siteLabel} panel blown`);
        else this.hud.toast('Breach opened');
        // Enemy bots converge on the breach (alerted)
        for (const b of this.enemyOf(this.playerRole)) {
          if (b.alive) { b.mission = 'investigate'; }
        }
        this.objectivesDone += 0;
      } else if (doorId) {
        this.terrain.doorsOpen[doorId] = true;
        this.builder.setDoor(doorId, true);
        const dp = { door_security: [-18, 0], door_alpha: [12, -18], door_bravo: [12, 18] }[doorId];
        this.effects.explosion(new THREE.Vector3(dp[0], 1.5, dp[1]));
        this.audio.explosion();
        this.abilityCooldown = op.cooldownSeconds;
        this.rebuildFrameColliders();
        // Stun enemies nearby (reaction reset) — breaching is loud, counterplay = audio cue.
        for (const b of this.enemyOf(this.playerRole)) {
          if (b.alive && Math.hypot(b.body.x - dp[0], b.body.z - dp[1]) < 6) b.reactionLeft = Math.max(b.reactionLeft, 1.4);
        }
        this.hud.toast('Door breached open');
      } else {
        this.hud.toast('No breach panel or closed door within 3m', true);
        this.audio.denied();
        return;
      }
    } else if (this.cfg.operator === 'SENTINEL') {
      this.deployBarrier(this.playerRole, this.player.body.x, this.player.body.z, this.player.yawDeg);
      this.abilityCooldown = op.cooldownSeconds;
      this.audio.barrierDeploy();
    } else if (this.cfg.operator === 'SCOUT') {
      this.deployPuck(this.playerRole, this.player.body.x, this.player.body.z);
      this.abilityCooldown = op.cooldownSeconds;
      this.audio.ability();
    } else {
      this.audio.ability();
      this.abilityCooldown = op.cooldownSeconds;
    }
    this.hud.toast(`${op.abilityName} deployed`, true);
  }

  private deployBarrier(team: TeamSide, x: number, z: number, yawDeg: number): void {
    const fwd = { x: Math.sin((yawDeg * Math.PI) / 180), z: -Math.cos((yawDeg * Math.PI) / 180) };
    const bx = x + fwd.x * 2.0, bz = z + fwd.z * 2.0;
    const horizontal = Math.abs(fwd.x) > Math.abs(fwd.z); // barrier runs perpendicular to facing
    const w = horizontal ? 0.35 : 3.2;
    const d = horizontal ? 3.2 : 0.35;
    const mat = new THREE.MeshStandardMaterial({
      color: team === this.playerRole ? 0x2b6ea8 : 0x8a4a1d, emissive: team === this.playerRole ? 0x1d4a7a : 0x7a3a10,
      emissiveIntensity: 0.9, transparent: true, opacity: 0.42, roughness: 0.2, metalness: 0.3, side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, 2.1, d), mat);
    mesh.position.set(bx, 1.05, bz);
    this.scene.add(mesh);
    // emitter posts
    for (const off of [-1.45, 1.45]) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.16, 2.2, 0.16), new THREE.MeshStandardMaterial({ color: 0x39404a, roughness: 0.4, metalness: 0.8 }));
      post.position.set(bx + (horizontal ? 0 : off), 1.1, bz + (horizontal ? off : 0));
      this.scene.add(post);
      mesh.userData[`post${off}`] = post;
    }
    this.barriers.push({ id: `barrier_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, x: bx, z: bz, w, d, hp: 300, expiresAt: this.elapsed + 18, mesh, team });
    this.rebuildFrameColliders();
  }

  private deployPuck(team: TeamSide, x: number, z: number): void {
    const grp = new THREE.Group();
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.3, 0.18, 12), new THREE.MeshStandardMaterial({ color: 0x23262b, roughness: 0.4, metalness: 0.7 }));
    base.position.y = 0.09; grp.add(base);
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.11, 12, 10), new THREE.MeshStandardMaterial({ color: 0x39d98a, emissive: 0x1fae5c, emissiveIntensity: 2.4 }));
    eye.position.y = 0.26; grp.add(eye);
    grp.position.set(x, this.player.body.y, z);
    this.scene.add(grp);
    this.pucks.push({ x, z, mesh: grp, expiresAt: this.elapsed + 25, team, lastPingAt: 0 });
    this.hud.toast('Motion sensor deployed (9m)');
  }

  private tryInteractPress(): void {
    // Terminals are instant on press; objectives are hold-channels handled in update via key state.
    const near = this.nearestTerminal(2.6);
    if (!near) return;
    if (this.cfg.mode === 'online') {
      this.net?.send('interact', { action: 'terminal', targetId: near });
      this.audio.interact();
      return;
    }
    this.toggleTerminal(near);
  }

  private nearestTerminal(maxDist: number): string | null {
    let best: string | null = null; let bd = maxDist;
    for (const t of this.mapBundle.terminals) {
      const d = Math.hypot(t.x - this.player.body.x, t.z - this.player.body.z);
      if (d < bd) { bd = d; best = t.id; }
    }
    return best;
  }

  private toggleTerminal(id: string): void {
    const t = this.mapBundle.terminals.find((x) => x.id === id)!;
    this.audio.interact();
    switch (t.controls) {
      case 'door_security': case 'door_alpha': case 'door_bravo': {
        const open = !this.terrain.doorsOpen[t.controls];
        this.terrain.doorsOpen[t.controls] = open;
        this.builder.setDoor(t.controls, open);
        this.audio.doorServo();
        this.hud.toast(`${t.label} — ${open ? 'OPEN' : 'CLOSED'}`, true);
        break;
      }
      case 'lights': {
        this.terrain.lightsOn = !this.terrain.lightsOn;
        this.builder.setLights(this.terrain.lightsOn);
        this.hud.toast(this.terrain.lightsOn ? 'Facility lights ON — sensors online' : 'Facility lights OFF — sensors offline, harder to see', true);
        break;
      }
      case 'cover_north': case 'cover_south': {
        const raised = !this.terrain.coverRaised[t.controls];
        this.terrain.coverRaised[t.controls] = raised;
        this.builder.setCover(t.controls, raised);
        this.audio.doorServo();
        this.hud.toast(`${t.label} — ${raised ? 'RAISED' : 'LOWERED'}`, true);
        break;
      }
    }
    this.rebuildFrameColliders();
  }

  // -------------------------------------------------------------- bot combat resolution
  private resolveBotShot(bot: Bot, now: number): void {
    const def = bot.weapon;
    const targetId = bot.losTargetId;
    const targetPos = bot.losTargetPos;
    if (!targetPos) return;
    const muzzle = bot.muzzleWorld(new THREE.Vector3());
    this.audio.shoot(def.soundProfile, Math.hypot(bot.body.x - this.player.body.x, bot.body.z - this.player.body.z), false);

    const isPlayerTarget = targetId === 'player';
    const targetBot = !isPlayerTarget ? this.bots.find((b) => b.id === targetId && b.alive) ?? null : null;
    if (!isPlayerTarget && !targetBot) return;
    const tPos = isPlayerTarget
      ? { x: this.player.body.x, y: this.player.body.y, z: this.player.body.z, h: this.player.height }
      : { x: targetBot!.body.x, y: targetBot!.body.y, z: targetBot!.body.z, h: targetBot!.height };
    const dist = Math.hypot(tPos.x - bot.body.x, tPos.z - bot.body.z);

    const pellets = def.pellets;
    let hitCount = 0; let headshotHit = false;
    let endPoint = new THREE.Vector3(tPos.x, tPos.y + tPos.h * 0.55, tPos.z);
    for (let p = 0; p < pellets; p++) {
      let chance = 0.68 - dist * 0.007 + bot.skill * 0.22;
      if (isPlayerTarget) {
        if (this.player.crouching) chance -= 0.07;
        if (this.playerSpeedNow > 5) chance -= 0.12;
        else if (this.playerSpeedNow > 1.5) chance -= 0.06;
        if (!this.player.grounded) chance -= 0.1;
        if (pellets > 1) chance *= 0.55;
      } else {
        if (targetBot!.crouching) chance -= 0.06;
        if (targetBot!.currentSpeed > 4) chance -= 0.1;
        if (pellets > 1) chance *= 0.55;
      }
      chance = THREE.MathUtils.clamp(chance, 0.04, 0.82);
      if (Math.random() < chance) {
        hitCount++;
        if (Math.random() < 0.13) headshotHit = true;
      }
    }
    const spreadErr = pellets > 1 ? 0.8 : Math.max(0.25, dist * 0.012 * (1.25 - bot.skill));
    if (hitCount === 0) {
      endPoint = new THREE.Vector3(
        tPos.x + (Math.random() - 0.5) * spreadErr * 2,
        tPos.y + tPos.h * (0.3 + Math.random() * 0.7),
        tPos.z + (Math.random() - 0.5) * spreadErr * 2,
      );
      // snap tracer to wall if the missed line hits sooner
      const dirv = endPoint.clone().sub(muzzle).normalize();
      const wh = raycastWorld(this.frameColliders, muzzle.x, muzzle.y, muzzle.z, dirv.x, dirv.y, dirv.z, def.range);
      if (wh) { endPoint = new THREE.Vector3(wh.x, wh.y, wh.z); this.effects.impact(endPoint, dirv.negate()); }
    } else {
      endPoint = new THREE.Vector3(tPos.x, tPos.y + tPos.h * (headshotHit ? 0.88 : 0.55), tPos.z);
    }
    this.effects.tracer(muzzle, endPoint, bot.side === this.playerRole ? 0x8fc2ff : 0xff9a5a);
    if (hitCount === 0) return;

    const perPellet = falloffDamage(def, dist) * (headshotHit ? def.headshotMultiplier : 1) * (this.gemCarrierId === bot.id ? 1.15 : 1);
    const total = perPellet * hitCount;
    this.effects.impact(endPoint, new THREE.Vector3(0, 1, 0), 0xffd27a);
    if (isPlayerTarget) {
      this.damagePlayer(total, bot, headshotHit, { x: bot.body.x, z: bot.body.z });
    } else if (targetBot) {
      const wasAlive = targetBot.alive;
      targetBot.applyDamage(total);
      if (wasAlive && !targetBot.alive) {
        const killerFriendly = bot.side === this.playerRole;
        this.hud.killfeed(bot.name, targetBot.name, def.id, killerFriendly);
        if (killerFriendly && this.cfg.mode === 'elimination') {
          this.eliminationKills[this.playerRole]++;
          this.checkEliminationEnd();
        }
        this.checkRoundElimination();
        this.checkEliminationEnd();
      }
    }
    void now;
  }

  private checkEliminationEnd(): void {
    if (this.cfg.mode !== 'elimination' || this.phase === 'match_end') return;
    const target = this.matchSettings.eliminationTargetKills;
    if (this.eliminationKills[this.playerRole] >= target) this.finishMatch(true, false);
    else if (this.eliminationKills[this.playerRole === 'ATK' ? 'DEF' : 'ATK'] >= target) this.finishMatch(false, false);
  }

  private checkRoundElimination(): void {
    if (!this.isCompetitive) return;
    if (this.phase !== 'active' && this.phase !== 'planted') return;
    const atkAlive = this.bots.filter((b) => b.side === 'ATK' && b.alive).length + (this.playerRole === 'ATK' && this.playerAlive ? 1 : 0);
    const defAlive = this.bots.filter((b) => b.side === 'DEF' && b.alive).length + (this.playerRole === 'DEF' && this.playerAlive ? 1 : 0);
    if (this.phase === 'active') {
      if (defAlive === 0) this.endRound('ATK', 'Defenders eliminated');
      else if (atkAlive === 0) this.endRound('DEF', 'Attackers eliminated');
    } else if (this.phase === 'planted') {
      if (defAlive === 0) this.endRound('ATK', 'Core detonated — defenders eliminated');
    }
  }

  // -------------------------------------------------------------- sensor system
  private updateSensors(dt: number): void {
    void dt;
    if (!this.terrain.lightsOn) return; // sensors need facility power
    const checkTeam = (observing: TeamSide, targets: { id: string; x: number; y: number; z: number; speed: number; isPlayer: boolean }[]) => {
      for (const zone of this.mapBundle.sensors) {
        const inZone = targets.filter((t) => Math.hypot(t.x - zone.x, t.z - zone.z) < zone.radius && t.speed > 0.8);
        if (!inZone.length) continue;
        const key = `${observing}:${zone.id}`;
        const last = this.sensorPingCooldown.get(key) ?? -99;
        if (this.elapsed - last < 3) continue;
        this.sensorPingCooldown.set(key, this.elapsed);
        this.builder.pingSensor(zone.id);
        if (observing === this.playerRole) {
          this.hud.toast(`Motion sensor — ${zone.label.replace(' Sensor', '')} area`, true);
          this.audio.sensorPing();
          this.minimapPings.push({ x: zone.x, z: zone.z, t: 1 });
        } else {
          // Enemy team gets area intel on the player: nearest defender investigates the zone.
          for (const b of this.enemyOf(observing)) {
            if (b.alive && b.mission !== 'plant' && b.mission !== 'defuse') b.mission = 'investigate';
          }
          void inZone;
        }
      }
    };
    // Player team senses enemies
    checkTeam(this.playerRole, [
      ...this.enemies().filter((b) => b.alive).map((b) => ({ id: b.id, x: b.body.x, y: b.body.y, z: b.body.z, speed: b.currentSpeed, isPlayer: false })),
    ]);
    // Enemy team senses the player (area intel only)
    checkTeam(this.playerRole === 'ATK' ? 'DEF' : 'ATK', [
      { id: 'player', x: this.player.body.x, y: this.player.body.y, z: this.player.body.z, speed: this.playerAlive ? this.playerSpeedNow : 0, isPlayer: true },
    ]);
    // Scout pucks
    for (const puck of this.pucks) {
      if (this.elapsed - puck.lastPingAt < 2.5) continue;
      const foes = puck.team === this.playerRole ? this.enemies() : this.teammates();
      const seen = foes.some((b) => b.alive && b.currentSpeed > 0.8 && Math.hypot(b.body.x - puck.x, b.body.z - puck.z) < 9);
      const playerSeen = puck.team !== this.playerRole && this.playerAlive && this.playerSpeedNow > 0.8 && Math.hypot(this.player.body.x - puck.x, this.player.body.z - puck.z) < 9;
      if (seen || playerSeen) {
        puck.lastPingAt = this.elapsed;
        if (puck.team === this.playerRole) {
          this.hud.toast('Scout sensor — movement detected nearby', true);
          this.audio.sensorPing();
          this.minimapPings.push({ x: puck.x, z: puck.z, t: 1 });
        }
      }
    }
    for (const p of this.minimapPings) p.t -= dt * 0.5;
    this.minimapPings = this.minimapPings.filter((p) => p.t > 0);
  }

  // -------------------------------------------------------------- bot brain
  private siteVec(siteId: 'ALPHA' | 'BRAVO') {
    // Duel arena has no Alpha/Bravo sites (gem logic instead) — fall back to the gem point.
    return this.mapBundle.objectives.find((o) => o.id === siteId)
      ?? { id: siteId, label: 'GEM', x: this.mapBundle.gemPos.x, z: this.mapBundle.gemPos.z, radius: 2 };
  }

  private updateBots(dt: number, now: number): void {
    const doorOpen = (id: string) => this.terrain.doorsOpen[id as DoorId];
    for (const bot of this.bots) {
      bot.model.group.visible = true;
      if (!bot.alive) {
        bot.model.update(dt, 0, false, 0, bot.yaw);
        if (this.cfg.mode === 'elimination') {
          // respawn handled by timer below via bot.respawnAtTeam? use simple: revive after delay stored on bot
          const ra = (bot as unknown as { respawnAt?: number }).respawnAt ?? 0;
          if (now >= ra) {
            const spawns = this.spawnsFor(bot.side);
            const s = spawns[Math.floor(Math.random() * spawns.length)];
            bot.teleport(s.x, s.z, s.yawDeg);
            bot.model.revive();
          }
        }
        continue;
      }
      // --- perception (staggered) ---
      const scanAt = (bot as unknown as { scanAt?: number }).scanAt ?? 0;
      if (now >= scanAt) {
        (bot as unknown as { scanAt: number }).scanAt = now + 0.12 + Math.random() * 0.08;
        this.botPerception(bot);
      }
      // --- decide goal by mission ---
      let goal: { x: number; z: number } | null = null;
      let mode: 'hold' | 'walk' | 'sprint' | 'crouch' = 'walk';
      const engaged = bot.hasLOS && !!bot.losTargetPos;
      if (engaged) {
        bot.aimAt(bot.losTargetPos!.x, bot.losTargetPos!.y + 1.3, bot.losTargetPos!.z, dt);
        const d = Math.hypot(bot.losTargetPos!.x - bot.body.x, bot.losTargetPos!.z - bot.body.z);
        mode = d < 16 ? 'crouch' : 'hold';
        goal = null;
        if (bot.mission === 'plant' && this.phase === 'active' && this.plantedSiteId === null) {
          const site = this.siteVec(bot.objectiveId ?? 'ALPHA');
          if (Math.hypot(site.x - bot.body.x, site.z - bot.body.z) < site.radius) goal = { x: site.x, z: site.z };
        }
      } else if (this.phase === 'pre_round') {
        mode = 'hold'; goal = null;
      } else if (this.isCompetitive && (this.phase === 'active' || this.phase === 'planted')) {
        const res = this.competitiveGoal(bot);
        goal = res.goal; mode = res.mode;
      } else if (this.cfg.mode === 'elimination' || this.phase === 'free') {
        // hunt nearest enemy area
        const foes = this.enemyOf(bot.side).filter((b) => b.alive);
        if (foes.length) {
          let near = foes[0]; let bd = Infinity;
          for (const f of foes) { const d = Math.hypot(f.body.x - bot.body.x, f.body.z - bot.body.z); if (d < bd) { bd = d; near = f; } }
          goal = { x: near.body.x, z: near.body.z };
          mode = bd > 14 ? 'sprint' : 'walk';
        } else if (this.playerAlive) {
          // 1v1 duel: the only opponent is the player.
          const bd = Math.hypot(this.player.body.x - bot.body.x, this.player.body.z - bot.body.z);
          goal = { x: this.player.body.x, z: this.player.body.z };
          mode = bd > 14 ? 'sprint' : 'walk';
        } else { goal = null; mode = 'hold'; }
      }
      // investigate override (sensor/breach intel): head to zone centre for a few seconds
      if (bot.mission === 'investigate' && !engaged) {
        const inv = (bot as unknown as { investigateUntil?: number }).investigateUntil ?? 0;
        if (now < inv) { /* goal set by competitiveGoal/elimination fallback */ }
        else bot.mission = 'patrol';
      }
      const arrived = bot.moveToward(goal, mode, this.frameColliders, doorOpen, dt);
      void arrived;
      // --- combat ---
      if (engaged && bot.losTargetPos && this.phase !== 'pre_round' && this.phase !== 'round_end') {
        bot.aimAt(bot.losTargetPos.x, bot.losTargetPos.y + 1.3, bot.losTargetPos.z, dt);
        if (bot.updateCombat(dt, now, true)) this.resolveBotShot(bot, now);
      } else {
        bot.updateCombat(dt, now, false);
      }
      bot.syncModel(dt);
      // Bot abilities (simplified doctrine)
      this.botAbilities(bot, now);
    }
    // player-as-target LOS refresh is inside perception
  }

  private botAbilities(bot: Bot, now: number): void {
    const key = (bot as unknown as { abilityAt?: number }).abilityAt ?? (6 + Math.random() * 8);
    if (now < key || !bot.alive) return;
    if (this.phase === 'pre_round') return;
    if (bot.operator === 'SENTINEL' && (bot.mission === 'defend' || bot.mission === 'defend_site')) {
      const site = this.siteVec(bot.objectiveId ?? 'ALPHA');
      if (Math.hypot(bot.body.x - site.x, bot.body.z - site.z) < 10 && !this.barriers.some((b) => b.team === bot.side)) {
        const yawDeg = (Math.atan2(site.x - bot.body.x, -(site.z - bot.body.z)) * 180) / Math.PI;
        this.deployBarrier(bot.side, bot.body.x, bot.body.z, ((yawDeg % 360) + 360) % 360);
      }
    } else if (bot.operator === 'SCOUT' && bot.mission === 'defend') {
      const site = this.siteVec(bot.objectiveId ?? 'ALPHA');
      if (Math.hypot(bot.body.x - site.x, bot.body.z - site.z) < 8 && !this.pucks.some((p) => p.team === bot.side)) {
        this.deployPuck(bot.side, site.x + 2, site.z);
      }
    } else if (bot.operator === 'BREACHER' && bot.side === 'DEF') {
      // Enemy breacher blows the site breach panel mid-round once, telegraphed by sound.
      const panelId = bot.objectiveId === 'ALPHA' ? 'breach_alpha' : 'breach_bravo';
      if (this.terrain.breachIntact[panelId] && this.phase === 'active' && Math.random() < 0.5) {
        const bp = this.mapBundle.breach.find((b) => b.id === panelId)!;
        if (Math.hypot(bp.x - bot.body.x, bp.z - bot.body.z) < 9) {
          this.terrain.breachIntact[panelId] = false;
          this.builder.breach(panelId);
          this.effects.explosion(new THREE.Vector3(bp.x, 1.5, bp.z));
          this.audio.explosion();
          this.rebuildFrameColliders();
          if (this.playerRole === 'DEF') this.hud.toast(`BREACH DETECTED — ${bot.objectiveId} panel`, true);
        }
      }
    }
    (bot as unknown as { abilityAt: number }).abilityAt = now + 26 + Math.random() * 18;
  }

  private competitiveGoal(bot: Bot): { goal: { x: number; z: number } | null; mode: 'hold' | 'walk' | 'sprint' | 'crouch' } {
    // GEM DUEL doctrine: race the mid gem; carrier falls back home and holds; hunter chases carrier.
    if (this.gemEnabled) {
      if (this.gemCarrierId === bot.id) {
        const home = this.spawnsFor(bot.side)[1];
        const d = Math.hypot(home.x - bot.body.x, home.z - bot.body.z);
        return { goal: d > 2 ? { x: home.x, z: home.z } : null, mode: d > 2 ? 'sprint' : 'crouch' };
      }
      if (this.gemCarrierId === 'player') {
        const d = Math.hypot(this.player.body.x - bot.body.x, this.player.body.z - bot.body.z);
        return { goal: { x: this.player.body.x, z: this.player.body.z }, mode: d > 16 ? 'sprint' : 'walk' };
      }
      const gd = Math.hypot(this.gemPosNow.x - bot.body.x, this.gemPosNow.z - bot.body.z);
      return { goal: { x: this.gemPosNow.x, z: this.gemPosNow.z }, mode: gd > 10 ? 'sprint' : 'walk' };
    }
    const siteId = this.plantedSiteId ?? bot.objectiveId ?? this.chosenSite;
    const site = this.siteVec(siteId);
    if (bot.side === 'ATK') {
      if (this.phase === 'planted') {
        // defend the core: hold angles around the site
        const holdSpots: Record<string, { x: number; z: number }> = {
          ALPHA: { x: 20, z: -13 }, BRAVO: { x: 20, z: 13 },
        };
        const spot = holdSpots[siteId];
        const d = Math.hypot(spot.x - bot.body.x, spot.z - bot.body.z);
        return { goal: d > 2 ? spot : null, mode: d > 2 ? 'walk' : 'crouch' };
      }
      if (bot.mission === 'plant') {
        const d = Math.hypot(site.x - bot.body.x, site.z - bot.body.z);
        if (d < site.radius) {
          // channel handled in updateChannels
          return { goal: { x: site.x, z: site.z }, mode: 'crouch' };
        }
        return { goal: { x: site.x, z: site.z }, mode: d > 16 ? 'sprint' : 'walk' };
      }
      // support attackers: push toward their site approaches, one may follow the player
      if (bot.mission === 'attack') {
        const mySite = this.siteVec(bot.objectiveId ?? siteId);
        const d = Math.hypot(mySite.x - bot.body.x, mySite.z - bot.body.z);
        if (d < 7) return { goal: null, mode: 'crouch' };
        return { goal: { x: mySite.x, z: mySite.z }, mode: d > 18 ? 'sprint' : 'walk' };
      }
      return { goal: null, mode: 'hold' };
    }
    // DEFENDERS
    if (this.phase === 'planted') {
      const d = Math.hypot(site.x - bot.body.x, site.z - bot.body.z);
      if (d < site.radius && bot.mission !== 'defuse') bot.mission = 'defuse';
      if (bot.mission === 'defuse' && d < site.radius) return { goal: { x: site.x, z: site.z }, mode: 'crouch' };
      return { goal: { x: site.x, z: site.z }, mode: d > 14 ? 'sprint' : 'walk' };
    }
    if (bot.mission === 'investigate') {
      // converge toward the centre lanes to hunt intel
      const inv = (bot as unknown as { investigateTarget?: { x: number; z: number } }).investigateTarget;
      if (inv) return { goal: inv, mode: 'walk' };
      return { goal: { x: 0, z: bot.body.z > 0 ? 12 : -12 }, mode: 'walk' };
    }
    // hold assigned site; late round, one defender pushes out
    const mySite = this.siteVec(bot.objectiveId ?? 'ALPHA');
    const dSite = Math.hypot(mySite.x - bot.body.x, mySite.z - bot.body.z);
    if (this.roundTimer < 25 && bot.objectiveId !== this.chosenSite) {
      return { goal: { x: 8, z: mySite.z * 0.6 }, mode: 'walk' };
    }
    if (dSite < 3.5) return { goal: null, mode: 'crouch' };
    return { goal: { x: mySite.x, z: mySite.z }, mode: dSite > 16 ? 'sprint' : 'walk' };
  }

  private botPerception(bot: Bot): void {
    const foes: { id: string; x: number; y: number; z: number; h: number }[] = [];
    if (this.playerAlive && bot.side !== this.playerRole &&
        (this.phase === 'active' || this.phase === 'planted' || this.phase === 'free')) {
      foes.push({ id: 'player', x: this.player.body.x, y: this.player.body.y, z: this.player.body.z, h: this.player.height });
    }
    for (const f of this.enemyOf(bot.side)) {
      if (f.alive) foes.push({ id: f.id, x: f.body.x, y: f.body.y, z: f.body.z, h: f.height });
    }
    let best: { id: string; x: number; y: number; z: number; h: number } | null = null;
    let bd = Infinity;
    for (const f of foes) {
      const d = Math.hypot(f.x - bot.body.x, f.z - bot.body.z);
      if (d > 65 || d >= bd) continue;
      const ty = f.y + f.h * 0.62;
      if (hasLineOfSight(this.frameColliders, bot.body.x, bot.eyeY, bot.body.z, f.x, ty, f.z)) { best = f; bd = d; }
    }
    if (best) {
      const wasNew = bot.losTargetId !== best.id;
      bot.hasLOS = true;
      bot.losTargetId = best.id;
      bot.losTargetPos = { x: best.x, y: best.y, z: best.z };
      if (wasNew) bot.reactionLeft = (0.35 + (1 - bot.skill) * 0.45) * (best.id === 'player' ? 1 : 0.8);
    } else {
      // Hearing: recent player gunfire nearby gives area awareness (aim/move toward, no free shots)
      bot.hasLOS = false; bot.losTargetId = null; bot.losTargetPos = null;
      if (bot.side === this.playerRole ? false : true) {
        const sinceFire = performance.now() / 1000 - this.lastPlayerFireAt;
        void sinceFire;
      }
      if (bot.side !== this.playerRole && this.playerAlive && this.elapsed - this.lastPlayerFireAt < 3) {
        const d = Math.hypot(this.lastPlayerFirePos.x - bot.body.x, this.lastPlayerFirePos.z - bot.body.z);
        if (d < 22) (bot as unknown as { investigateTarget?: { x: number; z: number } }).investigateTarget = { x: this.lastPlayerFirePos.x, z: this.lastPlayerFirePos.z };
      }
    }
  }

  // -------------------------------------------------------------- GEM DUEL (mid gem logic)
  private createGemVisual(): void {
    const grp = new THREE.Group();
    const pedestal = new THREE.Mesh(
      new THREE.CylinderGeometry(0.85, 1.05, 0.5, 20),
      new THREE.MeshStandardMaterial({ color: 0x2c333c, roughness: 0.4, metalness: 0.85 }),
    );
    pedestal.position.y = 0.25;
    grp.add(pedestal);
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(1.15, 0.045, 8, 40),
      new THREE.MeshStandardMaterial({ color: 0x22d3ee, emissive: 0x0e9db8, emissiveIntensity: 1.6 }),
    );
    ring.rotation.x = Math.PI / 2; ring.position.y = 0.06;
    grp.add(ring);
    this.gemCrystal = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.42),
      new THREE.MeshStandardMaterial({ color: 0x67e8f9, emissive: 0x0899c4, emissiveIntensity: 2.4, roughness: 0.15, metalness: 0.2 }),
    );
    this.gemCrystal.position.y = 1.05;
    grp.add(this.gemCrystal);
    const light = new THREE.PointLight(0x38cfef, 16, 10, 1.8);
    light.position.y = 1.4;
    grp.add(light);
    grp.position.set(this.gemPosNow.x, 0, this.gemPosNow.z);
    this.scene.add(grp);
    this.gemGroup = grp;
  }

  private updateGemVisual(dt: number): void {
    if (!this.gemGroup) return;
    let gx = this.gemPosNow.x, gz = this.gemPosNow.z, gy = 0;
    if (this.gemCarrierId === 'player') {
      gx = this.player.body.x; gz = this.player.body.z; gy = this.player.body.y;
    } else if (this.gemCarrierId) {
      const bot = this.bots.find((b) => b.id === this.gemCarrierId);
      if (bot) { gx = bot.body.x; gz = bot.body.z; gy = bot.body.y; }
    }
    if (!this.gemCarrierId) {
      // free/dropped gem stays at gemPosNow (gx/gz already set)
    } else if (this.gemCarrierId !== 'player' && !this.bots.some((b) => b.id === this.gemCarrierId)) {
      const r = this.remotes.get(this.gemCarrierId);
      if (r) { gx = r.cur.x; gz = r.cur.z; gy = r.cur.y; }
    }
    const bob = this.gemCarrierId ? 0 : Math.sin(this.elapsed * 2.2) * 0.08;
    this.gemGroup.position.set(gx, gy + bob, gz);
    // Pedestal stays at the drop point visually irrelevant when carried: lift whole group.
    if (this.gemCrystal) this.gemCrystal.rotation.y += dt * 2.4;
  }

  private pickupGem(who: 'player' | 'bot' | string): void {
    this.gemCarrierId = who;
    this.gemChannelT = 0;
    this.gemBotChannelT = 0;
    if (who === 'player') {
      this.playerArmor = Math.min(100, this.playerArmor + 50);
      this.hud.toast('GEM SECURED — +speed, +15% damage, +50 armor. Survive to the buzzer!', true);
      this.audio.sensorPing();
    } else {
      const bot = this.bots.find((b) => b.id === who);
      if (bot) bot.armor = Math.min(100, bot.armor + 50);
      this.hud.toast('Enemy took the GEM — hunt them down!', true);
      this.audio.denied();
    }
  }

  private dropGemAt(x: number, z: number): void {
    if (!this.gemCarrierId) return;
    this.gemCarrierId = null;
    this.gemPosNow = { x, z };
    this.gemChannelT = 0;
    this.gemBotChannelT = 0;
    this.hud.toast('GEM DROPPED', true);
  }

  /** Offline (Classic/Custom vs bot) gem pickup channels. Online pickup is server-driven. */
  private updateGem(dt: number): void {
    if (this.phase !== 'active') { this.gemChannelT = 0; this.gemBotChannelT = 0; return; }
    if (this.gemCarrierId) return;
    // Player channel (hold E near the gem)
    if (this.playerAlive && this.player.keyDown('KeyE')) {
      const d = Math.hypot(this.player.body.x - this.gemPosNow.x, this.player.body.z - this.gemPosNow.z);
      if (d < 2.1) {
        this.gemChannelT += dt;
        this.hud.setPrompt(`<span class="key">E</span>TAKING THE GEM<div class="bar"><i style="width:${Math.min(100, (this.gemChannelT / 0.8) * 100)}%"></i></div>`);
        if (this.gemChannelT >= 0.8) this.pickupGem('player');
        return;
      }
    }
    this.gemChannelT = 0;
    // Bot channel
    const bot = this.bots[0];
    if (bot?.alive) {
      const d = Math.hypot(bot.body.x - this.gemPosNow.x, bot.body.z - this.gemPosNow.z);
      if (d < 2.1) {
        this.gemBotChannelT += dt;
        if (this.gemBotChannelT >= 0.9) this.pickupGem(bot.id);
      } else this.gemBotChannelT = 0;
    }
  }

  private drawRound(): void {
    this.phase = 'round_end';
    this.phaseTimer = 2.5;
    this.pendingDraw = true;
    this.channel = null;
    this.hud.announce('ROUND DRAW', 'THE GEM WAS NOT TAKEN — REPLAY', 2.6);
    this.audio.countdownTick();
  }

  // -------------------------------------------------------------- channels (plant/defuse)
  private updateChannels(dt: number): void {
    if (this.cfg.mode === 'online') {
      // Server-owned channels: stream hold-intent while E is held near a site.
      const holdingE = this.player.keyDown('KeyE');
      if (this.playerAlive && holdingE && this.net) {
        // GEM DUEL (online): take the mid gem (server validates distance + pickup).
        if (this.netPhase === 'active' && !this.gemCarrierId &&
            Math.hypot(this.player.body.x - this.gemPosNow.x, this.player.body.z - this.gemPosNow.z) < 2.2) {
          this.hud.setPrompt('<span class="key">E</span>TAKING THE GEM…');
          const now = performance.now();
          if (now - this.lastInteractSentAt > 120) {
            this.lastInteractSentAt = now;
            this.net.send('interact', { action: 'gem', targetId: 'gem' });
          }
          return;
        }
        const site = this.nearestSiteInRadius();
        const kind = site && this.netPhase === 'active' && this.playerRole === 'ATK' ? 'plant'
          : site && this.netPhase === 'planted' && this.playerRole === 'DEF' ? 'defuse' : null;
        if (site && kind) {
          this.hud.setPrompt(`<span class="key">E</span>${kind === 'plant' ? 'ACTIVATING X-CORE…' : 'DEFUSING X-CORE…'}`);
          const now = performance.now();
          if (now - this.lastInteractSentAt > 120) {
            this.lastInteractSentAt = now;
            this.net.send('interact', { action: kind, targetId: site.id });
          }
        }
      }
      return;
    }
    if (this.gemEnabled) { this.updateGem(dt); return; }
    if (!this.isCompetitive) return;
    // Player channel (hold E)
    const holdingE = this.player.keyDown('KeyE');
    if (this.playerAlive && holdingE && (this.phase === 'active' || this.phase === 'planted')) {
      const site = this.nearestSiteInRadius();
      if (site) {
        const kind = this.phase === 'active' && this.playerRole === 'ATK' ? 'plant'
          : this.phase === 'planted' && this.playerRole === 'DEF' ? 'defuse' : null;
        if (kind) {
          if (!this.channel?.byPlayer) this.channel = { kind, siteId: site.id, progress: 0, byPlayer: true };
          if (this.channel && this.channel.siteId === site.id) {
            this.channel.progress += dt;
            const need = kind === 'plant' ? this.matchSettings.activationSeconds : this.matchSettings.defuseSeconds;
            this.hud.setPrompt(`<span class="key">E</span>${kind === 'plant' ? 'ACTIVATING X-CORE' : 'DEFUSING X-CORE'}<div class="bar"><i style="width:${Math.min(100, (this.channel.progress / need) * 100)}%"></i></div>`);
            if (this.channel.progress >= need) {
              if (kind === 'plant') { this.completePlant(site.id, null); this.objectivesDone++; }
              else { this.completeDefuse(site.id, null); this.objectivesDone++; }
              this.channel = null;
            }
            return;
          }
        }
      }
    }
    if (this.channel?.byPlayer && !holdingE) this.channel = null;

    // Bot channels
    if (this.phase === 'active' && !this.plantedSiteId) {
      for (const bot of this.bots) {
        if (!bot.alive || bot.side !== 'ATK' || bot.mission !== 'plant') continue;
        const site = this.siteVec(bot.objectiveId ?? this.chosenSite);
        if (Math.hypot(site.x - bot.body.x, site.z - bot.body.z) < site.radius) {
          if (!this.channel || this.channel.byPlayer === false) {
            if (!this.channel || this.channel.bot !== bot || this.channel.siteId !== site.id) {
              this.channel = { kind: 'plant', siteId: site.id, progress: 0, byPlayer: false, bot };
            }
          }
          if (this.channel?.bot === bot) {
            this.channel.progress += dt;
            if (this.channel.progress >= this.matchSettings.activationSeconds) {
              this.completePlant(site.id, bot);
              this.channel = null;
              if (bot.side === this.playerRole) this.objectivesDone += 0; // player stats only for own actions
            }
          }
          break;
        }
      }
    } else if (this.phase === 'planted' && this.plantedSiteId) {
      for (const bot of this.bots) {
        if (!bot.alive || bot.side !== 'DEF' || bot.mission !== 'defuse') continue;
        const site = this.siteVec(this.plantedSiteId);
        if (Math.hypot(site.x - bot.body.x, site.z - bot.body.z) < site.radius) {
          if (!this.channel || this.channel.byPlayer === false) {
            if (!this.channel || this.channel.bot !== bot) this.channel = { kind: 'defuse', siteId: site.id, progress: 0, byPlayer: false, bot };
          }
          if (this.channel?.bot === bot) {
            this.channel.progress += dt;
            if (this.channel.progress >= this.matchSettings.defuseSeconds) {
              this.completeDefuse(site.id, bot);
              this.channel = null;
            }
          }
          break;
        }
      }
    }
  }

  private nearestSiteInRadius(): { id: 'ALPHA' | 'BRAVO'; x: number; z: number; radius: number } | null {
    for (const s of this.mapBundle.objectives) {
      if (Math.hypot(s.x - this.player.body.x, s.z - this.player.body.z) < s.radius) return s;
    }
    return null;
  }

  private completePlant(siteId: 'ALPHA' | 'BRAVO', byBot: Bot | null): void {
    this.plantedSiteId = siteId;
    this.phase = 'planted';
    this.detonationTimer = this.matchSettings.detonationSeconds;
    this.builder.setObjectiveState(siteId, 'planted');
    this.audio.plantBeep(true);
    const byPlayerTeam = byBot ? byBot.side === this.playerRole : this.playerRole === 'ATK';
    this.hud.announce('X-CORE ACTIVATED', `${siteId} — DETONATION IN ${this.matchSettings.detonationSeconds}s`, 3);
    this.hud.toast(byPlayerTeam ? 'Core activated — defend the site!' : 'Core activated — retake and defuse!', true);
    // Defenders converge; attackers hold
    for (const b of this.bots) {
      if (b.side === 'DEF') { b.objectiveId = siteId; b.mission = 'defend'; }
      if (b.side === 'ATK') b.mission = 'defend_site';
    }
    void byBot;
  }

  private completeDefuse(siteId: 'ALPHA' | 'BRAVO', _byBot: Bot | null): void {
    this.builder.setObjectiveState(siteId, 'idle');
    this.audio.roundStart();
    this.endRound('DEF', `X-Core defused at ${siteId}`);
    void _byBot;
  }

  // -------------------------------------------------------------- training mode
  private updateTrainingBeacon(): void {
    const order = this.dummies.map((d, i) => i);
    void order;
    let idx = this.trainingTargetIdx;
    // find idx-th alive dummy in spawn order sequence starting at trainingTargetIdx
    for (let k = 0; k < this.dummies.length; k++) {
      const d = this.dummies[(this.trainingTargetIdx + k) % this.dummies.length];
      if (d.alive) { idx = (this.trainingTargetIdx + k) % this.dummies.length; break; }
    }
    const d = this.dummies[idx];
    if (d) this.trainingBeacon.position.set(d.x, 2.5, d.z);
  }

  private advanceTraining(): void {
    this.trainingTargetIdx = (this.trainingTargetIdx + 1) % Math.max(1, this.dummies.length);
    this.updateTrainingBeacon();
    const aliveLeft = this.dummies.filter((d) => d.alive).length;
    if (aliveLeft === 0) {
      const secs = (this.elapsed - this.trainingStartAt).toFixed(1);
      this.hud.announce('COURSE CLEAR', `TIME ${secs}s — RESETTING TARGETS`, 3);
      this.hud.toast(`Training course complete in ${secs}s`, true);
      for (const d of this.dummies) { d.hp = 60; d.alive = true; d.model.revive(); d.falling = -1; }
      this.trainingStartAt = this.elapsed;
      this.trainingTargetIdx = 0;
      this.updateTrainingBeacon();
    } else {
      this.hud.toast(`Target down — ${aliveLeft} remaining`, true);
    }
  }

  // -------------------------------------------------------------- main update
  private update(dt: number): void {
    if (this.disposed) return;
    const now = this.elapsed + dt;
    this.elapsed = now;
    const paused = this.isPaused();

    // Expiry of barriers/pucks
    let changed = false;
    for (const b of [...this.barriers]) if (this.elapsed >= b.expiresAt) { this.destroyBarrier(b, false); changed = true; }
    for (const p of [...this.pucks]) {
      const eye = p.mesh.children[1] as THREE.Mesh | undefined;
      if (eye) (eye.material as THREE.MeshStandardMaterial).emissiveIntensity = Math.sin(this.elapsed * 6) > 0 ? 2.4 : 0.5;
      if (this.elapsed >= p.expiresAt) { this.scene.remove(p.mesh); this.pucks = this.pucks.filter((x) => x !== p); changed = true; }
    }
    if (changed) this.rebuildFrameColliders();

    if (!paused && this.started) {
      this.updateTimers(dt);
      this.updatePlayer(dt, now);
      this.updateBots(dt, now);
      if (this.cfg.mode === 'online') this.updateRemotes(dt);
      this.updateGemVisual(dt);
      this.updateChannels(dt);
      this.updateSensors(dt);
      this.updateDummies(dt, now);
    } else if (!this.started) {
      // Briefing backdrop: slow cinematic drift down the central lane toward the reactor
      // (fixed inside the attacker spawn so the camera never clips walls/ducts).
      const drift = Math.sin(this.elapsed * 0.11);
      this.camera.position.set(-this.mapBundle.widthX / 2 + 6 + drift * 1.6, 2.1 + Math.sin(this.elapsed * 0.07) * 0.25, drift * 2.2);
      this.camera.lookAt(2, 1.7, drift * 0.8);
      this.weaponView.group.visible = false;
    }
    this.builder.update(paused ? 0 : dt);
    this.effects.update(paused ? 0 : dt);

    if (this.started && !paused) {
      this.refreshHud(dt);
    } else if (this.started) {
      this.hud.update(dt);
    }
  }

  private updateTimers(dt: number): void {
    if (this.abilityCooldown > 0) this.abilityCooldown = Math.max(0, this.abilityCooldown - dt);
    if (this.fireCooldown > 0) this.fireCooldown -= dt;
    if (this.swapTimer > 0) this.swapTimer -= dt;
    this.bloom = Math.max(0, this.bloom - dt * 2.4);
    this.recoilKick = Math.max(0, this.recoilKick - dt * 7);
    this.recoilOffsetDeg = Math.max(0, this.recoilOffsetDeg - dt * 9);
    // weapon reloads
    const w = this.activeWeapon();
    if (w.reloading > 0) {
      w.reloading -= dt;
      if (w.reloading <= 0) {
        const def = this.activeDef();
        const need = def.magazine - w.mag;
        const take = Math.min(need, w.reserve);
        w.mag += take; w.reserve -= take;
      }
    }
    // elimination respawn (player)
    if (this.cfg.mode === 'elimination' && !this.playerAlive) {
      this.respawnTimer -= dt;
      if (this.respawnTimer <= 0) this.respawnPlayer();
    }
    // bot elimination respawns are scheduled in updateBots via respawnAt set here at death time in onPlayerKill paths;
    // set them generically:
    for (const b of this.bots) {
      if (!b.alive && this.cfg.mode === 'elimination') {
        const ra = (b as unknown as { respawnAt?: number }).respawnAt;
        if (!ra) (b as unknown as { respawnAt: number }).respawnAt = this.elapsed + this.matchSettings.respawnSeconds;
      } else if (b.alive) {
        (b as unknown as { respawnAt?: number }).respawnAt = undefined;
      }
    }

    // Online: the server owns pre_round/active/planted/round_end clocks entirely.
    if (this.cfg.mode === 'online') return;

    if (this.phase === 'pre_round') {
      this.phaseTimer -= dt;
      if (this.phaseTimer <= 0) {
        this.phase = 'active';
        this.hud.announce('ROUND LIVE', `${this.matchSettings.roundSeconds} SECONDS`, 1.6);
        this.audio.countdownTick();
      }
    } else if (this.phase === 'active') {
      this.roundTimer -= dt;
      if (this.roundTimer <= 0) {
        this.roundTimer = 0;
        if (this.gemEnabled) {
          if (this.gemCarrierId === 'player') this.endRound(this.playerRole, 'Gem secured to the buzzer');
          else if (this.gemCarrierId) {
            const carrierBot = this.bots.find((b) => b.id === this.gemCarrierId);
            if (carrierBot) this.endRound(carrierBot.side, 'Gem secured to the buzzer');
            else this.drawRound();
          } else this.drawRound();
        } else {
          this.endRound('DEF', 'Time expired — site held');
        }
      }
    } else if (this.phase === 'planted') {
      this.detonationTimer -= dt;
      this.roundTimer = this.detonationTimer;
      const whole = Math.ceil(this.detonationTimer);
      const prevWhole = Math.ceil(this.detonationTimer + dt);
      if (whole !== prevWhole && whole <= 5 && whole > 0) this.audio.plantBeep(true);
      else if (whole !== prevWhole && whole % 5 === 0) this.audio.plantBeep(false);
      if (this.detonationTimer <= 0) this.endRound('ATK', `X-Core detonated at ${this.plantedSiteId}`);
    } else if (this.phase === 'round_end') {
      this.phaseTimer -= dt;
      if (this.phaseTimer <= 0) {
        const pending = this as unknown as { pendingMatchEnd?: boolean; pendingSideSwitch?: boolean };
        if (this.pendingDraw) {
          this.pendingDraw = false;
          this.startRound(false);
        } else if (pending.pendingMatchEnd) {
          pending.pendingMatchEnd = false;
          this.finishMatch(this.xcore.winner === this.playerRole, false);
        } else if (pending.pendingSideSwitch) {
          pending.pendingSideSwitch = false;
          // Swap roles: player + bot sides flip (rebuild bot models with correct team colours)
          this.playerRole = this.playerRole === 'ATK' ? 'DEF' : 'ATK';
          for (const bot of this.bots) {
            bot.side = bot.side === 'ATK' ? 'DEF' : 'ATK';
            const oldModel = bot.model;
            const nm = new SoldierModel(bot.side, bot.name);
            nm.group.position.copy(oldModel.group.position);
            this.scene.remove(oldModel.group);
            this.scene.add(nm.group);
            bot.model = nm;
          }
          this.hud.announce('SIDES SWITCHED', `YOU ARE NOW ${this.playerRole === 'ATK' ? 'ATTACKER' : 'DEFENDER'}`, 2.8);
          this.startRound(false);
        } else {
          this.startRound(false);
        }
      }
    }
  }

  private updatePlayer(dt: number, now: number): void {
    const def = this.activeDef();
    const frozen = this.droneMode || (this.cfg.mode === 'online'
      ? (this.netPhase === 'pre_round' || this.netPhase === 'waiting' || this.netPhase === 'match_end')
      : (this.phase === 'pre_round' || this.phase === 'round_end' || this.phase === 'match_end'));
    const adsRequested = this.adsHeld && this.playerAlive && !frozen;
    const canSprint = !adsRequested && this.swapTimer <= 0;
    this.player.update(dt, this.frameColliders, {
      speedFactor: def.moveSpeedFactor * (adsRequested ? 0.86 : 1) * (this.gemCarrierId === 'player' ? 1.15 : 1),
      canSprint, frozen: frozen || !this.playerAlive,
    });
    this.playerSpeedNow = Math.hypot(this.player.velocity.x, this.player.velocity.z);

    // Drone/spectator camera: free-fly broadcast view, no weapon, no firing.
    if (this.droneMode) {
      this.updateDroneMovement(dt);
      this.camera.position.copy(this.dronePos);
      this.camera.rotation.set((this.player.pitchDeg * Math.PI) / 180, (-this.player.yawDeg * Math.PI) / 180, 0);
      this.weaponView.group.visible = false;
      this.scopeOverlay.style.display = 'none';
      this.hud.spectate(this.cfg.spectator
        ? 'DRONE SPECTATOR · WASD fly · Space/Ctrl up/down · 1/2/3 focus · V exit'
        : 'DRONE VIEW · WASD fly · 1/2/3 focus · V exit');
      return;
    }

    // Spectate camera when dead in competitive rounds
    if (!this.playerAlive && this.isCompetitive) {
      const mates = this.teammates().filter((b) => b.alive);
      if (mates.length) {
        if (this.spectateIdx >= mates.length) this.spectateIdx = 0;
        const mate = mates[this.spectateIdx];
        const back = 4.2;
        this.camera.position.set(
          mate.body.x - Math.sin(mate.yaw) * back,
          mate.body.y + 2.4,
          mate.body.z - Math.cos(mate.yaw) * back,
        );
        this.camera.lookAt(mate.body.x + Math.sin(mate.yaw) * 8, mate.body.y + 1.4, mate.body.z + Math.cos(mate.yaw) * 8);
        const playerBot = this.teammates()[this.spectateIdx];
        void playerBot;
        this.hud.spectate(`SPECTATING ${mate.name} · Press T to switch teammate`);
        this.weaponView.group.visible = false;
        this.updateWeaponView(dt);
        return;
      }
      this.hud.spectate('YOUR TEAM HAS BEEN ELIMINATED');
    } else {
      this.hud.spectate(null);
    }
    if (this.cfg.mode === 'online' && !this.playerAlive) {
      this.hud.spectate('ELIMINATED · waiting for the round to reset…');
    }
    this.weaponView.group.visible = this.playerAlive;

    // Camera transform from player
    const eye = this.player.eyePos;
    const bobY = this.settings.weaponBob && this.player.moving && this.player.grounded && !this.player.crouching
      ? Math.sin(now * (this.player.sprinting ? 10.2 : 7.4)) * 0.028 : 0;
    this.camera.position.set(eye.x, eye.y + bobY, eye.z);
    const pitchWithRecoil = this.player.pitchDeg + this.recoilOffsetDeg;
    this.camera.rotation.set((pitchWithRecoil * Math.PI) / 180, (-this.player.yawDeg * Math.PI) / 180, 0);

    // FOV zoom for ADS (sniper scope overlay at full ADS)
    const targetFov = this.weaponView.adsBlend > 0.75
      ? Math.max(18, this.settings.fov / def.adsZoom * (def.id === 'SR-04' ? 0.55 : 1))
      : this.settings.fov;
    if (Math.abs(this.camera.fov - targetFov) > 0.1) {
      this.camera.fov += (targetFov - this.camera.fov) * Math.min(1, dt * 12);
      this.camera.updateProjectionMatrix();
    }
    this.scopeOverlay.style.display = def.id === 'SR-04' && this.weaponView.adsBlend > 0.85 && this.playerAlive ? 'block' : 'none';
    if (this.scopeOverlay.style.display === 'block') this.weaponView.group.visible = false;

    if (this.cfg.mode === 'online' && !this.cfg.spectator) this.sendNetInput();
    this.updateWeaponView(dt);
    if (this.playerAlive && !frozen) this.tryFirePlayer(now);
    this.triggerEdge = false;

    // Contextual prompts (terminals / objectives)
    this.updatePrompts();
  }

  private updateWeaponView(dt: number): void {
    const w = this.activeWeapon();
    const def = this.activeDef();
    const ads = this.adsHeld && this.playerAlive && !this.player.sprinting && this.swapTimer <= 0;
    this.weaponView.update(dt, {
      ads,
      moving: this.player.moving,
      sprinting: this.player.sprinting,
      grounded: this.player.grounded,
      reloading: w.reloading > 0,
      reloadT: w.reloading > 0 ? 1 - w.reloading / Math.max(0.01, w.reloadDuration) : 0,
      recoilKick: this.recoilKick * def.recoilPitch,
      time: this.elapsed,
      bobEnabled: this.settings.weaponBob,
    });
  }

  private updatePrompts(): void {
    if (this.gemEnabled && this.phase === 'active' && this.playerAlive && !this.gemCarrierId &&
        Math.hypot(this.player.body.x - this.gemPosNow.x, this.player.body.z - this.gemPosNow.z) < 2.4) {
      this.hud.setPrompt('<span class="key">E</span>HOLD TO TAKE THE GEM — +SPEED +DAMAGE +ARMOR');
      return;
    }
    let html = '';
    if (this.playerAlive && (this.phase === 'active' || this.phase === 'planted')) {
      const site = this.nearestSiteInRadius();
      const term = this.nearestTerminal(2.6);
      if (site && this.phase === 'active' && this.playerRole === 'ATK') html = `<span class="key">E</span>HOLD TO ACTIVATE X-CORE — ${site.id}`;
      else if (site && this.phase === 'planted' && this.playerRole === 'DEF') html = `<span class="key">E</span>HOLD TO DEFUSE X-CORE — ${site.id}`;
      else if (term) {
        const t = this.mapBundle.terminals.find((x) => x.id === term)!;
        html = `<span class="key">E</span>${t.hint}`;
      } else if (this.nearestBreachPoint()) {
        html = `<span class="key">Q</span>SHAPED CHARGE — BREACH PANEL IN RANGE`;
      } else if (this.cfg.operator === 'BREACHER' && this.nearestClosedDoor()) {
        html = `<span class="key">Q</span>BREACH DOOR`;
      }
    }
    if (html && !this.channel?.byPlayer) this.hud.setPrompt(html);
    else if (!this.channel?.byPlayer) this.hud.setPrompt('');
  }

  private updateDummies(dt: number, now: number): void {
    for (const d of this.dummies) {
      if (!d.alive && d.respawnAt && now >= d.respawnAt && this.cfg.mode !== 'training') {
        d.alive = true; d.hp = 60; d.falling = -1; d.model.revive();
      }
      if (d.falling >= 0) {
        d.falling = Math.min(1, d.falling + dt * 2.4);
        d.model.group.rotation.x = -d.falling * (Math.PI / 2) * 0.9;
        d.model.group.position.y = 0.15 * (1 - d.falling);
      }
      d.model.update(dt, 0, false, 0, (d.yaw * Math.PI) / 180);
    }
    if (this.cfg.mode === 'training' && this.trainingBeacon.visible) {
      this.trainingBeacon.material && ((this.trainingBeacon.material as THREE.MeshBasicMaterial).opacity = 0.2 + Math.sin(now * 5) * 0.08);
    }
  }

  private refreshHud(dt: number): void {
    const w = this.activeWeapon(); const def = this.activeDef();
    this.hud.setVitals(this.playerAlive ? this.playerHp : 0, this.playerArmor, this.playerAlive ? w.mag : 0, w.reserve, def.name, this.activeSlot, w.reloading > 0);
    // Round info
    let timer = 0; let phaseLabel = '';
    if (this.phase === 'pre_round') { timer = this.phaseTimer; phaseLabel = 'ROUND STARTS'; }
    else if (this.phase === 'active') { timer = this.roundTimer; }
    else if (this.phase === 'planted') { timer = this.detonationTimer; phaseLabel = this.plantedSiteId ? `${this.plantedSiteId} CORE` : 'CORE'; }
    else if (this.phase === 'round_end') { timer = Math.max(0, this.phaseTimer); phaseLabel = 'ROUND OVER'; }
    else if (this.cfg.mode === 'elimination') { timer = 0; phaseLabel = `FIRST TO ${this.matchSettings.eliminationTargetKills}`; }
    else { timer = this.elapsed; phaseLabel = this.cfg.mode === 'training' ? 'TRAINING' : 'PRACTICE'; }
    // Online: round/score/timer come from the authoritative snapshot.
    if (this.cfg.mode === 'online' && this.netSnapshot) {
      const s = this.netSnapshot;
      const pLabel = s.phase === 'pre_round' ? 'ROUND STARTS'
        : s.phase === 'planted' ? `${s.plantedSite ?? 'CORE'} CORE`
        : s.phase === 'round_end' ? 'ROUND OVER'
        : s.phase === 'waiting' ? 'WAITING FOR PLAYERS' : '';
      this.hud.setRoundInfo(s.match.atkScore, s.match.defScore, s.match.round, s.timer, pLabel, this.playerRole === 'ATK', s.match.inOvertime);
      if (s.gem?.mode && s.phase === 'active') {
        this.hud.setObjectiveStatus(s.gem.carrierId === this.net?.sessionId
          ? '◆ GEM CARRIED BY YOU — survive to the buzzer!'
          : s.gem.carrierId ? '◆ GEM CARRIED BY ENEMY — hunt them down!' : '◆ GEM AT MID — take it: +speed +damage +armor');
      }
      else if (s.phase === 'planted') this.hud.setObjectiveStatus(`⚠ X-CORE ACTIVE — ${s.plantedSite} · ${Math.ceil(s.timer)}s`);
      else if (s.phase === 'active') this.hud.setObjectiveStatus(this.playerRole === 'ATK' ? 'ACTIVATE ALPHA OR BRAVO' : 'PROTECT ALPHA & BRAVO');
      else if (s.phase === 'waiting') this.hud.setObjectiveStatus('WAITING FOR OPPONENTS — MOVE TO TEST SYNC');
      else this.hud.setObjectiveStatus('');
    } else {
    const atkScore = this.isCompetitive ? this.xcore.atkScore : this.eliminationKills.ATK;
    const defScore = this.isCompetitive ? this.xcore.defScore : this.eliminationKills.DEF;
    this.hud.setRoundInfo(atkScore, defScore, this.isCompetitive ? this.xcore.round : 1, timer, phaseLabel, this.playerRole === 'ATK', this.xcore.inOvertime);
    // objective status line
    if (this.gemEnabled) {
      if (this.gemCarrierId === 'player') this.hud.setObjectiveStatus('◆ GEM CARRIED BY YOU — survive to the buzzer to win the round');
      else if (this.gemCarrierId) this.hud.setObjectiveStatus('◆ GEM CARRIED BY ENEMY — hunt them down!');
      else this.hud.setObjectiveStatus('◆ GEM AT MID — take it: +speed +damage +armor');
    } else if (this.isCompetitive) {
      if (this.phase === 'planted' && this.plantedSiteId) this.hud.setObjectiveStatus(`⚠ X-CORE ACTIVE — ${this.plantedSiteId} · ${Math.ceil(this.detonationTimer)}s`);
      else if (this.phase === 'active') this.hud.setObjectiveStatus(this.playerRole === 'ATK' ? `ACTIVATE ALPHA OR BRAVO · TEAM TARGET: ${this.chosenSite}` : 'PROTECT ALPHA & BRAVO');
      else this.hud.setObjectiveStatus('');
    } else if (this.cfg.mode === 'elimination') {
      this.hud.setObjectiveStatus(`KILLS ${this.kills} · DEATHS ${this.deaths}`);
    } else if (this.cfg.mode === 'training') {
      const left = this.dummies.filter((d) => d.alive).length;
      this.hud.setObjectiveStatus(`TARGETS ${left} · TIME ${(this.elapsed - this.trainingStartAt).toFixed(1)}s`);
    } else {
      this.hud.setObjectiveStatus('RANGE LIVE — 1/2 SWITCH · R RELOAD · Q ABILITY NEAR PANELS');
    }
    } // end offline HUD branch
    // team status: own team (player + allies/remotes on the same side)
    const mates: { name: string; alive: boolean; isPlayer: boolean; hpFrac: number }[] = [
      { name: this.cfg.username, alive: this.playerAlive, isPlayer: true, hpFrac: this.playerHp / 100 },
      ...this.teammates().map((b) => ({ name: b.name, alive: b.alive, isPlayer: false, hpFrac: Math.max(0, b.hp / 100) })),
      ...[...this.remotes.values()].filter((r) => r.side === this.playerRole)
        .map((r) => ({ name: r.name, alive: r.tgt.alive, isPlayer: false, hpFrac: Math.max(0, r.tgt.hp / 100) })),
    ];
    if (this.cfg.mode === 'online' || this.phase === 'active' || this.phase === 'planted' || this.phase === 'pre_round') this.hud.setTeamStatus(mates);
    else if (this.cfg.mode === 'elimination') this.hud.setTeamStatus(mates);
    else this.hud.setTeamStatus([]);
    // ability
    const op = OPERATORS[this.cfg.operator];
    this.hud.setAbility(op.abilityName, this.abilityCooldown, this.abilityCooldown <= 0);
    // crosshair
    const spreadPx = 4 + this.bloom * 9 + (this.weaponView.adsBlend > 0.7 ? -2 : 0) + (this.playerSpeedNow > 5 ? 5 : 0);
    this.hud.setCrosshairSpread(Math.max(1, spreadPx), this.weaponView.adsBlend > 0.7);
    this.hud.setLowHp(this.playerHp / 100);
    // minimap
    const enemyBlips = this.isCompetitive || this.cfg.mode === 'elimination'
      ? this.enemies().filter((b) => b.alive && this.elapsed - this.lastPlayerFireAt < 2 && Math.hypot(b.body.x - this.player.body.x, b.body.z - this.player.body.z) < 26)
        .map((b) => ({ x: b.body.x, z: b.body.z }))
      : [];
    this.hud.drawMinimap({
      playerX: this.player.body.x, playerZ: this.player.body.z, playerYawDeg: this.player.yawDeg,
      teammates: [
        ...this.teammates().map((b) => ({ x: b.body.x, z: b.body.z, alive: b.alive })),
        ...[...this.remotes.values()].filter((r) => r.side === this.playerRole).map((r) => ({ x: r.cur.x, z: r.cur.z, alive: r.cur.alive })),
        ...this.dummies.filter((d) => d.alive).map((d) => ({ x: d.x, z: d.z, alive: true })),
      ],
      enemiesVisible: this.cfg.mode === 'online' ? [] : enemyBlips,
      sensorPings: this.minimapPings,
      objectivePlanted: this.cfg.mode === 'online'
        ? (this.netPhase === 'planted' ? (this.netPlantedSite as 'ALPHA' | 'BRAVO' | null) : null)
        : (this.phase === 'planted' ? this.plantedSiteId : null),
      showEnemiesExact: false,
    });
    this.hud.update(dt);
    if (this.playerAlive) this.hud.spectate(null);
    // (colliders/objectives come from this.mapBundle)
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    window.removeEventListener('resize', this.onResize);
    window.removeEventListener('keydown', this.onKeyDown);
    this.player.detach();
    if (document.pointerLockElement) document.exitPointerLock();
    if (this.net) { void this.net.leave().catch(() => undefined); this.net.onSnapshot = null; this.net.onEvent = null; this.net.onStatus = null; }
    try { this.bloomPass?.dispose(); } catch { /* noop */ }
    try { (this.composer as unknown as { dispose?: () => void } | null)?.dispose?.(); } catch { /* noop */ }
    this.composer = null; this.bloomPass = null;
    this.renderer?.dispose();
    this.renderer?.domElement.remove();
    this.hud?.dispose();
    this.container.innerHTML = '';
  }
}
