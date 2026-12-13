/**
 * Firebase Realtime Database sync for ARENA X (project config provided by the team).
 *
 * Data layout:
 *   players/{usernameKey}  → { v, username, profile, career, settings, history, updatedAt }
 *   presence/{usernameKey} → true while the client is open (onDisconnect removes it)
 *
 * Username-only entry (no password) is a convenience login for this prototype build:
 * anyone who knows a callsign can load it, so treat the data as public and never store
 * secrets in it. For real accounts, migrate to Firebase Auth (uid-keyed rules) — see
 * database/firebase.rules.json notes.
 *
 * Everything fails soft: if Firebase is unreachable or rules deny access, the game
 * continues on local storage and the caller is told via `ok:false`.
 */
const firebaseConfig = {
  apiKey: 'AIzaSyD1o0lIozPuVztWVtLOlJtwCjxe4GtdBT0',
  authDomain: 'strikex-29776.firebaseapp.com',
  databaseURL: 'https://strikex-29776-default-rtdb.asia-southeast1.firebasedatabase.app',
  projectId: 'strikex-29776',
  storageBucket: 'strikex-29776.firebasestorage.app',
  messagingSenderId: '32371795404',
  appId: '1:32371795404:web:e7c9b671eb1f0b589c2969',
  measurementId: 'G-WYEV9WY647',
};

export interface CloudPlayerData {
  v: number;
  username: string;
  profile: Record<string, unknown>;
  career: Record<string, unknown>;
  settings: Record<string, unknown>;
  history: unknown[];
  updatedAt: number;
}

interface FirebaseApi {
  db: unknown;
  ref: (db: unknown, path: string) => unknown;
  get: (ref: unknown) => Promise<{ exists: () => boolean; val: () => unknown }>;
  set: (ref: unknown, value: unknown) => Promise<void>;
  update: (ref: unknown, values: Record<string, unknown>) => Promise<void>;
  onValue: (ref: unknown, cb: (snap: { val: () => unknown }) => void, errCb?: (e: Error) => void) => void;
  onDisconnect: (ref: unknown) => { remove: () => Promise<void> };
}

let api: FirebaseApi | null = null;
let apiFailed = false;

async function loadApi(): Promise<FirebaseApi | null> {
  if (api) return api;
  if (apiFailed) return null;
  try {
    const [{ initializeApp }, database] = await Promise.all([
      import('firebase/app'),
      import('firebase/database'),
    ]);
    const app = initializeApp(firebaseConfig);
    const db = database.getDatabase(app);
    api = {
      db,
      ref: database.ref as FirebaseApi['ref'],
      get: database.get as FirebaseApi['get'],
      set: database.set as FirebaseApi['set'],
      update: database.update as FirebaseApi['update'],
      onValue: database.onValue as FirebaseApi['onValue'],
      onDisconnect: ((r: unknown) => database.onDisconnect(r as never)) as FirebaseApi['onDisconnect'],
    };
    return api;
  } catch (e) {
    apiFailed = true;
    console.warn('[firebase] init failed, continuing locally:', e);
    return null;
  }
}

export function usernameKey(username: string): string {
  return username.trim().toLowerCase().replace(/\s+/g, '_').replace(/[.#$[\]]/g, '');
}

/** Load a player's cloud record. Returns null data when the callsign is new/unreachable. */
export async function fbLoadPlayer(username: string): Promise<{ ok: boolean; data: CloudPlayerData | null }> {
  const fb = await loadApi();
  if (!fb) return { ok: false, data: null };
  try {
    const snap = await fb.get(fb.ref(fb.db, `players/${usernameKey(username)}`));
    if (!snap.exists()) return { ok: true, data: null };
    return { ok: true, data: snap.val() as CloudPlayerData };
  } catch (e) {
    console.warn('[firebase] load denied/failed:', e);
    return { ok: false, data: null };
  }
}

export async function fbSavePlayer(username: string, payload: Omit<CloudPlayerData, 'v' | 'username' | 'updatedAt'>): Promise<boolean> {
  const fb = await loadApi();
  if (!fb) return false;
  try {
    // update() merges top-level fields so admin-owned siblings (e.g. banned) survive saves.
    await fb.update(fb.ref(fb.db, `players/${usernameKey(username)}`), {
      v: 1,
      username,
      ...payload,
      updatedAt: Date.now(),
    });
    return true;
  } catch (e) {
    console.warn('[firebase] save denied/failed:', e);
    return false;
  }
}

/** Mark presence + auto-remove on disconnect. Returns unsubscribe-ish cleanup. */
export async function fbSetPresence(username: string, online: boolean): Promise<boolean> {
  const fb = await loadApi();
  if (!fb) return false;
  try {
    const presenceRef = fb.ref(fb.db, `presence/${usernameKey(username)}`);
    if (online) {
      await fb.set(presenceRef, true);
      void fb.onDisconnect(presenceRef).remove().catch(() => undefined);
    } else {
      await fb.set(presenceRef, false);
    }
    return true;
  } catch (e) {
    console.warn('[firebase] presence failed:', e);
    return false;
  }
}

/** Generic node read (events/tournaments/admin lists). Null when missing/denied. */
export async function fbGetNode(path: string): Promise<unknown> {
  const fb = await loadApi();
  if (!fb) return null;
  try {
    const snap = await fb.get(fb.ref(fb.db, path));
    return snap.exists() ? snap.val() : null;
  } catch (e) {
    console.warn(`[firebase] read ${path} failed:`, e);
    return null;
  }
}

export interface GameEventItem { id?: string; title: string; desc: string; date: string; reward?: string; }
export interface OfficialTournamentItem { id?: string; name: string; format: string; prize: string; date: string; status: string; }

export async function fbListEvents(): Promise<GameEventItem[]> {
  const v = await fbGetNode('events') as Record<string, GameEventItem> | null;
  if (!v) return [];
  return Object.entries(v).map(([id, e]) => ({ ...e, id })).sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

export async function fbListOfficialTournaments(): Promise<OfficialTournamentItem[]> {
  const v = await fbGetNode('officialTournaments') as Record<string, OfficialTournamentItem> | null;
  if (!v) return [];
  return Object.entries(v).map(([id, t]) => ({ ...t, id }));
}

/** Live online-player count from RTDB presence. cb receives null on error/denied. */
export async function fbWatchPresenceCount(cb: (count: number | null) => void): Promise<void> {
  const fb = await loadApi();
  if (!fb) { cb(null); return; }
  try {
    fb.onValue(
      fb.ref(fb.db, 'presence'),
      (snap) => {
        const v = snap.val() as Record<string, unknown> | null;
        cb(v ? Object.values(v).filter((x) => x === true).length : 0);
      },
      () => cb(null),
    );
  } catch {
    cb(null);
  }
}
