import { Client, type Room } from 'colyseus.js';

/**
 * Online client for the authoritative Colyseus server.
 *
 * Recovery model (built for free-tier hosts that spin down):
 *  1. `wakeServer()` — HTTP GET /health first; on Render-free this is the request
 *     that wakes the sleeping instance (can take ~50s). Status callbacks keep the
 *     player informed instead of a frozen screen.
 *  2. Join — restore a previous session if we have one: Colyseus `reconnect(token)`
 *     → `joinById(roomId)` (server rebinds by recoverToken) → `joinOrCreate`.
 *  3. On disconnect — exponential-backoff retry loop re-running the same ladder
 *     until the match is recovered or the player cancels/leaves.
 *
 * Events are forwarded through stable callbacks (`onSnapshot`, `onEvent`,
 * `onStatus`) so re-attaching to a fresh Room instance after recovery is transparent
 * to the Game.
 */

export type NetStatus = 'idle' | 'waking' | 'connecting' | 'connected' | 'reconnecting' | 'failed' | 'closed';

export interface NetJoinOptions {
  name: string;
  primary: string;
  secondary: string;
  operator: string;
  placement?: boolean;
  /** Ranked queue: server waits for both real players (1v1, no bots) before starting. */
  ranked?: boolean;
  /** Map bundle id on the server: 'duel' (1v1 compact) or 'blacksite'. */
  map?: string;
  /** Mid-gem duel logic on the server (pickup/benefits/buzzer win). */
  gem?: boolean;
  /** Drone spectator: view-only client, not counted as a player. */
  spectator?: boolean;
}

const TOKEN_KEY = 'arena-x-recover-token';
const SESSION_KEY = 'arena-x-online-session';
const BACKOFF_MS = [0, 2000, 4000, 8000, 12000, 20000, 30000];

interface StoredSession { roomId: string; reconnectionToken: string; }

function loadToken(): string {
  try {
    let t = localStorage.getItem(TOKEN_KEY);
    if (!t) {
      t = (crypto.randomUUID?.() ?? `tok-${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/-/g, '');
      localStorage.setItem(TOKEN_KEY, t);
    }
    return t;
  } catch {
    return `tok-ephemeral-${Date.now()}`;
  }
}
function loadSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? (JSON.parse(raw) as StoredSession) : null;
  } catch { return null; }
}
function saveSession(s: StoredSession | null): void {
  try {
    if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else localStorage.removeItem(SESSION_KEY);
  } catch { /* private mode */ }
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, rej) => window.setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}
const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

export class NetClient {
  room: Room | null = null;
  readonly endpoint: string;
  readonly recoverToken = loadToken();
  lastStatus: NetStatus = 'idle';
  lastStatusMessage = '';

  onStatus: ((status: NetStatus, message: string) => void) | null = null;
  onSnapshot: ((snapshot: unknown) => void) | null = null;
  onEvent: ((type: string, data: unknown) => void) | null = null;

  private client: Client | null = null;
  private destroyed = false;
  private intentionalLeave = false;
  private reconnecting = false;
  private abortController: AbortController | null = null;
  private joinOptions: NetJoinOptions | null = null;
  private telemetryTimer: number | undefined;

  constructor(endpoint: string) {
    this.endpoint = endpoint;
  }

  get sessionId(): string { return this.room?.sessionId ?? ''; }
  get roomId(): string { return this.room?.roomId ?? ''; }
  get connected(): boolean { return this.room !== null && this.lastStatus === 'connected'; }

  private setStatus(status: NetStatus, message: string): void {
    this.lastStatus = status;
    this.lastStatusMessage = message;
    this.onStatus?.(status, message);
  }

  /** HTTP base derived from the ws endpoint (same host/port serves /health). */
  private healthUrl(): string {
    const httpBase = this.endpoint.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:');
    return `${httpBase.replace(/\/$/, '')}/health`;
  }

  /**
   * Wake a sleeping free-tier instance. Resolves true when /health answered.
   * A single long fetch is deliberate: the request itself triggers the wake,
   * and the response only arrives once the process is up (~50s on Render free).
   */
  async wakeServer(timeoutMs = 60000): Promise<boolean> {
    this.setStatus('waking', 'Server is asleep — waking it up… (free-tier hosts can take ~50s)');
    const controller = new AbortController();
    this.abortController = controller;
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(this.healthUrl(), { signal: controller.signal });
      window.clearTimeout(timer);
      return res.ok;
    } catch {
      window.clearTimeout(timer);
      return false;
    } finally {
      if (this.abortController === controller) this.abortController = null;
    }
  }

  async connect(options: NetJoinOptions): Promise<Room> {
    this.joinOptions = options;
    this.destroyed = false;
    this.intentionalLeave = false;
    this.setStatus('waking', 'Server wake check…');
    await this.wakeServer();
    if (this.destroyed) throw new Error('Connection cancelled by player');
    this.setStatus('connecting', 'Connecting to the authoritative server…');
    this.client = new Client(this.endpoint);
    const room = await this.joinWithRecoveryLadder(options);
    this.attachRoom(room);
    this.setStatus('connected', `Connected — room ${room.roomId}`);
    return room;
  }

  /** reconnect(token) → joinById(roomId) → joinOrCreate('xcore'). */
  private async joinWithRecoveryLadder(options: NetJoinOptions): Promise<Room> {
    const stored = loadSession();
    const client = this.client!;
    if (stored?.reconnectionToken) {
      try {
        const room = await withTimeout(client.reconnect(stored.reconnectionToken), 20000, 'Session reconnect');
        return room;
      } catch { /* fall through to room-id rejoin */ }
    }
    if (stored?.roomId) {
      try {
        const room = await withTimeout(
          client.joinById(stored.roomId, { ...options, recoverToken: this.recoverToken, allowPartialStart: options.ranked ? false : true }),
          20000, 'Room rejoin',
        );
        return room;
      } catch { /* server restarted / room gone → create fresh below */ }
    }
    return withTimeout(
      client.joinOrCreate('xcore', { ...options, recoverToken: this.recoverToken, allowPartialStart: options.ranked ? false : true }),
      30000, 'Room join',
    );
  }

  private attachRoom(room: Room): void {
    this.room = room;
    const persist = () => {
      try {
        saveSession({ roomId: room.roomId, reconnectionToken: room.reconnectionToken });
      } catch { /* token may rotate after reconnect; snapshot handler re-persists */ }
    };
    persist();
    room.onMessage('snapshot', (snap: unknown) => {
      persist();
      this.onSnapshot?.(snap);
    });
    for (const type of ['hit', 'kill', 'damageTaken', 'roundEnd', 'matchEnd', 'terrainSync', 'sensorPing', 'system', 'chat', 'queue']) {
      room.onMessage(type, (data: unknown) => this.onEvent?.(type, data));
    }
    room.onLeave((code: number) => {
      if (this.intentionalLeave || this.destroyed) return;
      console.warn(`[net] left room (code ${code}) — starting recovery`);
      void this.reconnectLoop(code);
    });
    room.onError((err: unknown) => {
      console.warn('[net] room error:', err);
    });
  }

  private async reconnectLoop(code: number): Promise<void> {
    if (this.reconnecting || this.destroyed || this.intentionalLeave) return;
    this.reconnecting = true;
    this.setStatus('reconnecting', `Connection lost (code ${code}) — recovery attempt 1/${BACKOFF_MS.length}…`);
    try {
      for (let attempt = 0; attempt < BACKOFF_MS.length; attempt++) {
        if (this.destroyed || this.intentionalLeave) return;
        const delay = BACKOFF_MS[attempt];
        if (delay > 0) await sleep(delay);
        if (this.destroyed || this.intentionalLeave) return;
        this.setStatus('reconnecting', `Recovery attempt ${attempt + 1}/${BACKOFF_MS.length} — server wake/reconnect…`);
        // Nudge the HTTP health endpoint too: on sleeping hosts this is what wakes the process.
        await this.wakeServer(15000);
        try {
          const opts = this.joinOptions ?? { name: 'OPERATOR', primary: 'AR-01', secondary: 'P-01', operator: 'BREACHER' };
          const room = await this.joinWithRecoveryLadder(opts);
          this.attachRoom(room);
          this.setStatus('connected', `Recovered — rejoined room ${room.roomId}`);
          this.onEvent?.('recovered', { roomId: room.roomId });
          return;
        } catch (e) {
          console.warn(`[net] recovery attempt ${attempt + 1} failed:`, e);
        }
      }
      this.setStatus('failed', 'Could not reach the server — returning to menu. Try Classic Match offline.');
      this.onEvent?.('connectionFailed', {});
    } finally {
      this.reconnecting = false;
    }
  }

  send(type: string, data: unknown): void {
    try { this.room?.send(type, data); } catch { /* room gone; recovery loop owns resync */ }
  }

  sendInput(input: Record<string, unknown>): void {
    this.send('input', input);
  }

  async leave(): Promise<void> {
    this.intentionalLeave = true;
    this.destroyed = true;
    this.abortController?.abort();
    saveSession(null);
    this.setStatus('closed', 'Disconnected');
    try { await this.room?.leave(true); } catch { /* already gone */ }
    this.room = null;
  }

  /** Cancel an in-flight connect/reconnect without a match (Menu cancel button). */
  abort(): void {
    this.destroyed = true;
    this.intentionalLeave = true;
    this.abortController?.abort();
    void this.room?.leave(true).catch(() => undefined);
    this.room = null;
  }
}
