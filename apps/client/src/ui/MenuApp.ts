import {
  OPERATORS, OPERATOR_LIST, WEAPONS, PRIMARY_WEAPONS, RANKS, rankForRR, nextRank,
} from '@shared/index.js';
import type { MatchMode, OperatorId, WeaponId } from '@shared/index.js';
import {
  loadProfile, saveProfile, loadSettings, saveSettings, loadCareer, saveCareer,
  applyMatchOutcome, applyUnrankedOutcome, hashLocalPassword, loadLocalAccounts, saveLocalAccounts,
  loadTournament, saveTournament,
  type PlayerProfile, type Settings, type CareerRecord, type TournamentState,
} from '../storage/ProfileStore.js';
import { Game, type MatchResult } from '../game/Game.js';
import { AudioEngine } from '../game/AudioEngine.js';
import { fbLoadPlayer, fbSavePlayer, fbSetPresence, fbWatchPresenceCount, fbListEvents, fbListOfficialTournaments } from '../storage/FirebaseSync.js';

type View = 'play' | 'operators' | 'loadout' | 'ranked' | 'tournaments' | 'career' | 'store' | 'settings';

const API_BASE = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_API_URL ?? 'http://localhost:3001';
const GAME_WS = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_GAME_SERVER_URL ?? 'ws://localhost:2567';

const COSMETICS: { id: string; name: string; color: number; price: number; desc: string }[] = [
  { id: 'standard', name: 'Standard Issue', color: 0xff7a1a, price: 0, desc: 'Factory orange polymer accents.' },
  { id: 'inferno', name: 'Inferno', color: 0xff2a1e, price: 300, desc: 'Heat-treated crimson finish.' },
  { id: 'arctic', name: 'Arctic', color: 0xdfe9f2, price: 450, desc: 'Polar white cerakote.' },
  { id: 'toxic', name: 'Toxic', color: 0x39d98a, price: 600, desc: 'Reactor-green hazard tint.' },
  { id: 'void', name: 'Void', color: 0xb06bff, price: 800, desc: 'Deep ultraviolet void coat.' },
  { id: 'goldline', name: 'Goldline', color: 0xe8b93b, price: 1200, desc: 'Champion gold-line accents. Pure style — zero stat advantage.' },
];

const CAREER_TEAMS = ['SRS ACADEMY', 'NIGHTHAWK', 'IRONWOLVES', 'BLACKOUT', 'VIPER SQUAD', 'GHOSTLINE', 'REDLINE', 'TITAN FIVE'];
const HISTORY_KEY = 'arena-x-history-v1';
const FRIENDS_KEY = 'arena-x-friends-v1';

interface HistoryEntry { date: string; mode: string; won: boolean | null; score: string; kd: string; rrDelta?: number; }
interface Friend { name: string; status: string; }

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
function fmtTime(sec: number): string {
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

export class MenuApp {
  private root: HTMLElement;
  private profile: PlayerProfile;
  private settings: Settings;
  private career: CareerRecord;
  private view: View = 'play';
  private apiOnline = false;
  private gameServerOnline = false;
  private activeGame: Game | null = null;
  private gameHost: HTMLDivElement | null = null;
  private pendingTournament = false;
  private toastTimer: number | undefined;
  /** Selected queue on the Valorant-style PLAY lobby (START button follows this). */
  private queueMode: 'ranked' | 'classic' | 'practice' = 'ranked';
  // Lobby matchmaking session (search happens on the rival card, no separate screen).
  private lobbyNet: import('../game/net.js').NetClient | null = null;
  private lobbySearching = false;
  private lobbyQueueSince = 0;
  private lobbyTimerId: number | undefined;
  // Firebase cloud session (set at the username gate; null = local-only play)
  private cloudUser: string | null = null;
  private cloudEnabled = false;
  private lastCloudJson = '';
  private cloudTimer: number | undefined;
  private menuAudio = new AudioEngine();

  constructor(root: HTMLElement) {
    this.root = root;
    this.profile = loadProfile();
    this.settings = loadSettings();
    this.career = loadCareer();
  }

  async init(): Promise<void> {
    this.probeApi();
    // Menu click feedback (created on first user gesture by AudioEngine.ensure).
    this.root.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) {
        this.menuAudio.ensure();
        this.menuAudio.uiClick();
      }
    });
    this.renderGate();
  }

  // ------------------------------------------------------------------ username gate + Firebase session
  private renderGate(): void {
    this.root.innerHTML = '';
    const saved = (() => { try { return localStorage.getItem('arena-x-username') ?? ''; } catch { return ''; } })();
    const gate = document.createElement('div');
    gate.className = 'gate-screen';
    gate.innerHTML = `
      <div class="gate-art">
        <div class="gate-art-inner">
          <div class="gate-kicker">SRS · SAIRAH LABS</div>
          <div class="gate-big">ARENA<br><span>X</span></div>
          <div class="gate-sub">TACTICAL COMBAT. PURE SKILL.<br>GLOBAL DOMINATION.</div>
          <div class="gate-coords">BLACKSITE // SEASON 0</div>
        </div>
      </div>
      <div class="gate-form-wrap">
        <div class="gate-card">
          <div class="tag orange">OPERATOR LOGIN</div>
          <h2>ENTER CALLSIGN</h2>
          <p class="mut">A username is required before entering the game. Your profile, rank and settings are saved to Firebase Realtime Database — sign in with the same username on any device to restore your data.</p>
          <div class="field" style="margin-top:16px">
            <label>Username</label>
            <input id="gate-name" placeholder="e.g. SHADOW-7" maxlength="16" autocomplete="username" value="${esc(saved)}" />
          </div>
          <div class="err hidden" id="gate-err"></div>
          <div class="ok hidden" id="gate-ok"></div>
          <button class="btn primary" id="gate-enter" style="width:100%;padding:14px">▶ ENTER ARENA X</button>
          <button class="btn ghost" id="gate-skip" style="width:100%;margin-top:8px">PLAY OFFLINE (LOCAL ONLY)</button>
          <p class="mut" style="font-size:11.5px;margin-top:12px">Username-only entry (prototype): saved data is public to anyone who knows the callsign — never store secrets. Real accounts can migrate to Firebase Auth later.</p>
        </div>
      </div>`;
    this.root.appendChild(gate);
    const input = gate.querySelector('#gate-name') as HTMLInputElement;
    const errEl = gate.querySelector('#gate-err') as HTMLElement;
    const okEl = gate.querySelector('#gate-ok') as HTMLElement;
    const showErr = (m: string) => { errEl.textContent = m; errEl.classList.remove('hidden'); okEl.classList.add('hidden'); };
    const showOk = (m: string) => { okEl.textContent = m; okEl.classList.remove('hidden'); errEl.classList.add('hidden'); };
    const enter = async () => {
      const name = input.value.trim();
      if (!/^[A-Za-z0-9 _-]{3,16}$/.test(name)) { showErr('Username must be 3–16 characters (letters, numbers, spaces, _ or -).'); return; }
      const btn = gate.querySelector('#gate-enter') as HTMLButtonElement;
      btn.disabled = true;
      showOk('Loading player data from Firebase…');
      const { ok, data } = await fbLoadPlayer(name);
      const bannedInfo = (data as { banned?: boolean; banReason?: string } | null)?.banned;
      if (bannedInfo) {
        const reason = (data as { banReason?: string }).banReason;
        btn.disabled = false;
        showErr(`This account is banned${reason ? `: ${reason}` : ''}. You can only play offline (local).`);
        return;
      }
      this.cloudUser = name;
      this.cloudEnabled = ok;
      this.profile.username = name.toUpperCase();
      try { localStorage.setItem('arena-x-username', name); } catch { /* ignore */ }
      if (data) {
        this.mergeCloudData(data);
        showOk(ok ? `Welcome back, ${name.toUpperCase()} — cloud data synced.` : `Welcome back, ${name.toUpperCase()} (local copy).`);
      } else {
        showOk(ok ? `New operator registered: ${name.toUpperCase()} — cloud save on.` : `Cloud database blocked or unreachable — entering as ${name.toUpperCase()} with local save only.`);
      }
      saveProfile(this.profile);
      this.enterGame();
    };
    gate.querySelector('#gate-enter')?.addEventListener('click', () => { void enter(); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') void enter(); });
    gate.querySelector('#gate-skip')?.addEventListener('click', () => {
      this.cloudUser = null;
      this.cloudEnabled = false;
      this.enterGame();
    });
    window.setTimeout(() => input.focus(), 50);
  }

  private mergeCloudData(data: { profile?: Record<string, unknown>; career?: Record<string, unknown>; settings?: Record<string, unknown>; history?: unknown[] }): void {
    const rp = data.profile as unknown as PlayerProfile | undefined;
    if (rp && ((rp.matchesPlayed ?? 0) >= (this.profile.matchesPlayed ?? 0))) {
      this.profile = { ...this.profile, ...rp, username: this.profile.username };
    }
    const rc = data.career as Partial<CareerRecord> | undefined;
    if (rc) {
      const merged = { ...this.career };
      (Object.keys(merged) as (keyof CareerRecord)[]).forEach((k) => {
        const v = rc[k];
        if (typeof v === 'number') merged[k] = Math.max(merged[k] as number, v);
      });
      this.career = merged;
    }
    if (data.settings) this.settings = { ...this.settings, ...(data.settings as Partial<Settings>) };
    if (Array.isArray(data.history) && data.history.length > this.loadHistory().length) {
      try { localStorage.setItem(HISTORY_KEY, JSON.stringify(data.history)); } catch { /* ignore */ }
    }
    saveProfile(this.profile);
    saveSettings(this.settings);
    saveCareer(this.career);
  }

  private enterGame(): void {
    this.render();
    // Admin "Watch Drone" deep link: ?spectate=1 auto-joins as drone spectator after login.
    try {
      if (new URLSearchParams(window.location.search).get('spectate') === '1') {
        window.setTimeout(() => { void this.watchTournamentDrone(); }, 700);
      }
    } catch { /* no URL API in odd embeddings */ }
    if (this.cloudEnabled && this.cloudUser) {
      void fbSetPresence(this.cloudUser, true);
      void fbWatchPresenceCount((count) => {
        const pill = this.root.querySelector('#presence-pill') as HTMLElement | null;
        if (pill && count !== null) {
          pill.classList.remove('hidden');
          pill.innerHTML = `<span class="dot"></span>${count} ONLINE`;
        }
      });
      void this.syncCloudNow(true);
      window.clearInterval(this.cloudTimer);
      this.cloudTimer = window.setInterval(() => { void this.syncCloudNow(false); }, 8000);
      window.addEventListener('beforeunload', () => {
        void this.syncCloudNow(true);
        if (this.cloudUser) void fbSetPresence(this.cloudUser, false);
      }, { once: true });
    }
  }

  /** Push profile/career/settings/history to Firebase RTDB when changed (or forced). */
  private async syncCloudNow(force: boolean): Promise<void> {
    if (!this.cloudEnabled || !this.cloudUser) return;
    const payload = {
      profile: { ...this.profile },
      career: { ...this.career },
      settings: { ...this.settings },
      history: this.loadHistory().slice(0, 12),
    };
    const json = JSON.stringify(payload);
    if (!force && json === this.lastCloudJson) return;
    const ok = await fbSavePlayer(this.cloudUser, payload);
    if (ok) this.lastCloudJson = json;
  }

  private async probeApi(): Promise<void> {
    try {
      const ctrl = new AbortController();
      const t = window.setTimeout(() => ctrl.abort(), 1800);
      const res = await fetch(`${API_BASE}/health`, { signal: ctrl.signal });
      window.clearTimeout(t);
      this.apiOnline = res.ok;
    } catch { this.apiOnline = false; }
    this.renderTopStatus();
  }

  private loadHistory(): HistoryEntry[] {
    try { return JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]') as HistoryEntry[]; } catch { return []; }
  }
  private pushHistory(e: HistoryEntry): void {
    const h = [e, ...this.loadHistory()].slice(0, 12);
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(h)); } catch { /* ignore */ }
  }
  private loadFriends(): Friend[] {
    try {
      const raw = localStorage.getItem(FRIENDS_KEY);
      if (raw) return JSON.parse(raw) as Friend[];
    } catch { /* ignore */ }
    return [
      { name: 'VEGA', status: 'Offline (local)' },
      { name: 'ORION', status: 'Offline (local)' },
      { name: 'PYKE', status: 'Offline (local)' },
    ];
  }
  private saveFriends(f: Friend[]): void {
    try { localStorage.setItem(FRIENDS_KEY, JSON.stringify(f)); } catch { /* ignore */ }
  }

  private toast(msg: string): void {
    let el = this.root.querySelector('#menu-toast') as HTMLElement | null;
    if (!el) {
      el = document.createElement('div');
      el.id = 'menu-toast';
      el.style.cssText = 'position:absolute;left:50%;bottom:26px;transform:translateX(-50%);z-index:90;background:#151a20;border:1px solid #ff7a1a;color:#fff;padding:11px 20px;font-family:monospace;font-size:13px;box-shadow:0 10px 30px rgba(0,0,0,.5)';
      this.root.appendChild(el);
    }
    el.textContent = msg;
    el.style.display = 'block';
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => { if (el) el.style.display = 'none'; }, 3200);
  }

  // ------------------------------------------------------------------ chrome
  private renderTopStatus(): void {
    const el = this.root.querySelector('#server-status');
    if (el) {
      el.innerHTML = `<span class="pill"><span class="dot ${this.apiOnline ? '' : 'off'}"></span>API ${this.apiOnline ? 'ONLINE' : 'OFFLINE'}</span>
        <span class="pill"><span class="dot ${this.gameServerOnline ? '' : 'off'}"></span>GAME SERVER ${this.gameServerOnline ? 'ONLINE' : 'OFFLINE'}</span>`;
    }
  }

  render(): void {
    this.root.innerHTML = '';
    const screen = document.createElement('div');
    screen.className = 'screen';
    screen.innerHTML = `
      <div class="topbar">
        <div class="logo"><div class="mark">X</div><div>ARENA&nbsp;X<small>SRS · SAIRAH LABS</small></div></div>
        <div class="top-spacer"></div>
        <div id="server-status"></div>
        <span class="pill hidden" id="presence-pill"><span class="dot"></span>— ONLINE</span>
        <span class="pill" title="Local credits earned by playing">⬡ <span id="credits-val">${this.profile.credits}</span> CR</span>
        <span class="pill" id="top-profile">${esc(this.profile.username)}</span>
        <button class="btn small" id="account-btn">${this.apiOnline ? 'ACCOUNT' : 'LOGIN / REGISTER'}</button>
      </div>
      <nav class="valo-topnav shell-topnav" id="topnav"></nav>
      <div class="body">
        <main class="maincol" id="maincol"></main>
      </div>`;
    this.root.appendChild(screen);
    this.renderTopStatus();
    screen.querySelector('#account-btn')?.addEventListener('click', () => this.showAccountModal());
    this.renderNav();
    this.renderView();
    this.renderSide();
  }

  /** Single persistent top navigation (all screens) — there is no left rail anymore. */
  private renderNav(): void {
    const nav = this.root.querySelector('#topnav') as HTMLElement | null;
    if (!nav) return;
    const items: { v: View; label: string; icon: string }[] = [
      { v: 'play', label: 'PLAY', icon: '⌂' },
      { v: 'operators', label: 'AGENTS', icon: '⬢' },
      { v: 'loadout', label: 'LOADOUT', icon: '⌖' },
      { v: 'ranked', label: 'RANKED', icon: '★' },
      { v: 'tournaments', label: 'TOURNAMENTS', icon: '♛' },
      { v: 'career', label: 'CAREER', icon: '▤' },
      { v: 'store', label: 'STORE', icon: '⬣' },
      { v: 'settings', label: 'SETTINGS', icon: '⚙' },
    ];
    nav.innerHTML = items.map((i) =>
      `<button class="${this.view === i.v ? 'on' : ''}" data-view="${i.v}"><small>${i.icon}</small>${i.label}</button>`).join('');
    nav.querySelectorAll('button[data-view]').forEach((b) => b.addEventListener('click', () => {
      const next = (b as HTMLElement).dataset.view as View;
      if (next !== 'play' && this.lobbySearching) this.cancelLobbySearch(false);
      this.view = next;
      this.renderNav(); this.renderView();
    }));
  }

  private renderSide(): void {
    const side = this.root.querySelector('#sidecol') as HTMLElement;
    if (!side) return;
    const rank = rankForRR(this.profile.rankRR);
    const next = nextRank(this.profile.rankRR);
    const prog = next ? Math.min(100, ((this.profile.rankRR - rank.minRR) / (next.minRR - rank.minRR)) * 100) : 100;
    const friends = this.loadFriends();
    const history = this.loadHistory();
    side.innerHTML = `
      <div class="h-title">OPERATOR <span>PROFILE</span></div>
      <div class="panel">
        <div class="profilecard">
          <div class="avatar">${esc(this.profile.username.slice(0, 2).toUpperCase())}</div>
          <div style="min-width:0">
            <div style="font-family:var(--font-d);font-size:19px;font-weight:700;letter-spacing:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(this.profile.username)}</div>
            <div style="color:${rank.color};font-size:12px;font-weight:700;letter-spacing:1.5px">${rank.name.toUpperCase()} · ${this.profile.rankRR} RR</div>
            <div style="color:#9aa3ad;font-size:11.5px">W ${this.profile.wins} · L ${this.profile.losses} · K/D ${(this.profile.kills / Math.max(1, this.profile.deaths)).toFixed(2)}</div>
          </div>
        </div>
        <div class="rankbar"><i style="width:${prog}%"></i></div>
        <div style="display:flex;justify-content:space-between;font-size:11px;color:#5f6a75;margin-top:5px"><span>${rank.name}</span><span>${next ? `${next.minRR - this.profile.rankRR} RR TO ${next.name.toUpperCase()}` : 'MAX RANK'}</span></div>
        <div style="margin-top:10px;display:flex;gap:8px"><button class="btn small" id="side-edit-name" style="flex:1">CHANGE CALLSIGN</button></div>
        <p class="mut" style="font-size:11px;margin-top:8px">${this.apiOnline ? 'Connected to ARENA X API (account sync enabled).' : 'Offline profile (local). Start the API server for accounts: <span style="font-family:monospace">npm run dev:api</span>'}</p>
      </div>
      <div class="h-title" style="margin-top:18px">SQUAD <span>CONTACTS</span></div>
      <div class="panel" style="padding:8px 14px">
        ${friends.map((f, i) => `<div class="friendrow"><span class="pdot off"></span><span style="flex:1">${esc(f.name)}</span><span style="color:#5f6a75;font-size:11px">${esc(f.status)}</span><button class="btn small ghost" data-remove-friend="${i}">✕</button></div>`).join('') || '<p class="mut">No contacts yet.</p>'}
        <div style="display:flex;gap:7px;margin-top:10px"><input id="friend-name" placeholder="Add callsign…" style="flex:1;background:#0d1014;border:1px solid #39414c;color:#fff;padding:8px 10px;font-size:13px;min-width:0"><button class="btn small" id="friend-add">ADD</button></div>
        <p class="mut" style="font-size:11px;margin-top:8px">Contacts are local in offline mode. Party invites & online presence activate with the game server.</p>
      </div>
      <div class="h-title" style="margin-top:18px">LIVE <span>EVENTS</span></div>
      <div class="panel" style="padding:8px 14px" id="events-panel"><p class="mut">Loading events…</p></div>
      <div class="h-title" style="margin-top:18px">LATEST <span>MATCHES</span></div>
      <div class="panel" style="padding:8px 14px">
        ${history.slice(0, 5).map((h) => `<div class="feedrow"><span class="tag ${h.won ? 'green' : 'orange'}">${h.won === null ? '—' : h.won ? 'WIN' : 'LOSS'}</span><span style="flex:1">${esc(h.mode)} · ${esc(h.score)}</span><span style="font-family:monospace;font-size:11px;color:#9aa3ad">${esc(h.kd)}${h.rrDelta !== undefined ? ` · ${h.rrDelta >= 0 ? '+' : ''}${h.rrDelta}RR` : ''}</span></div>`).join('') || '<p class="mut">No matches played yet. Deploy to BLACKSITE.</p>'}
      </div>`;
    // Live events from Firebase (managed in the admin panel).
    void fbListEvents().then((events) => {
      const panel = this.root.querySelector('#events-panel') as HTMLElement | null;
      if (!panel) return;
      panel.innerHTML = events.length
        ? events.map((e) => `<div class="feedrow"><span style="flex:1"><b style="color:#ffb03d">${esc(e.title)}</b><br><span style="color:#9aa3ad;font-size:11.5px">${esc(e.desc)}</span></span><span style="font-family:monospace;font-size:11px;color:#5f6a75">${esc(e.date)}${e.reward ? `<br><span style="color:#39d98a">${esc(e.reward)}</span>` : ''}</span></div>`).join('')
        : '<p class="mut">No live events right now.</p>';
    }).catch(() => undefined);
    side.querySelector('#side-edit-name')?.addEventListener('click', () => {
      const name = window.prompt('New callsign (3–16 chars):', this.profile.username);
      if (name && /^[A-Za-z0-9 _-]{3,16}$/.test(name.trim())) {
        this.profile.username = name.trim().toUpperCase();
        saveProfile(this.profile);
        this.render();
        this.toast(`Callsign set to ${this.profile.username}`);
      } else if (name !== null) this.toast('Invalid callsign — use 3–16 letters, numbers, spaces, _ or -');
    });
    side.querySelector('#friend-add')?.addEventListener('click', () => {
      const input = side.querySelector('#friend-name') as HTMLInputElement;
      const name = input.value.trim().toUpperCase();
      if (!name) return;
      const fs = [...this.loadFriends(), { name, status: 'Offline (local)' }];
      this.saveFriends(fs);
      this.renderSide();
      this.toast(`${name} added to contacts`);
    });
    side.querySelectorAll('[data-remove-friend]').forEach((b) => b.addEventListener('click', () => {
      const fs = this.loadFriends();
      fs.splice(parseInt((b as HTMLElement).dataset.removeFriend ?? '0', 10), 1);
      this.saveFriends(fs);
      this.renderSide();
    }));
  }

  private renderView(): void {
    const main = this.root.querySelector('#maincol') as HTMLElement;
    if (!main) return;
    // PLAY gets the full-screen lobby (rails hidden); other screens get the full shell.
    this.root.querySelector('.screen')?.classList.toggle('is-play', this.view === 'play');
    switch (this.view) {
      case 'play': this.viewPlay(main); break;
      case 'operators': this.viewOperators(main); break;
      case 'loadout': this.viewLoadout(main); break;
      case 'ranked': this.viewRanked(main); break;
      case 'tournaments': this.viewTournaments(main); break;
      case 'career': this.viewCareer(main); break;
      case 'store': this.viewStore(main); break;
      case 'settings': this.viewSettings(main); break;
    }
  }

  // ------------------------------------------------------------------ PLAY
  private viewPlay(main: HTMLElement): void {
    const rank = rankForRR(this.profile.rankRR);
    const op = OPERATORS[this.profile.favoriteOperator];
    const emblemSvg = (kind: OperatorId, color: string): string => {
      if (kind === 'BREACHER') return `<svg viewBox="0 0 100 100" fill="${color}"><polygon points="50,4 59,36 92,27 65,48 80,80 50,62 20,80 35,48 8,27 41,36"/></svg>`;
      if (kind === 'SENTINEL') return `<svg viewBox="0 0 100 100" fill="none" stroke="${color}" stroke-width="5"><path d="M50 6 L86 20 V48 C86 74 68 88 50 96 C32 88 14 74 14 48 V20 Z" fill="${color}" fill-opacity="0.25"/><path d="M50 24 L72 32 V50 C72 64 62 72 50 78 C38 72 28 64 28 50 V32 Z" fill="${color}" fill-opacity="0.55"/></svg>`;
      return `<svg viewBox="0 0 100 100" fill="none" stroke="${color}" stroke-width="5"><ellipse cx="50" cy="50" rx="40" ry="23"/><circle cx="50" cy="50" r="11" fill="${color}"/><circle cx="50" cy="50" r="3.5" fill="#0b0e12"/></svg>`;
    };
    const tickerItems = 'SEASON 0 <b>//</b> 1V1 GEM DUEL <b>//</b> RANKED QUEUE OPEN — REAL PLAYERS ONLY <b>//</b> MID GEM WINS ROUNDS <b>//</b> NO PAY-TO-WIN <b>//</b> ';
    const ticker = `<div class="valo-ticker-inner"><span>${tickerItems.repeat(2)}</span><span>${tickerItems.repeat(2)}</span></div>`;
    main.innerHTML = `
      <div class="valo-full">
        <div class="valo-banner"><span class="valo-banner-side">SEASON 0</span><div class="valo-banner-mid"><b>JOIN THE DUEL</b><small>1V1 · GEM DUEL · DUEL ARENA</small></div><span class="valo-banner-side">BLACKSITE</span></div>
        <div class="valo-ticker">${ticker}</div>
        <div class="valo-stage">
          <div class="valo-left">
            <div class="valo-qlabel">QUEUE</div>
            <div class="valo-modebig">${this.queueMode.toUpperCase()}</div>
            <button class="valo-qmode ${this.queueMode === 'ranked' ? 'on' : ''}" data-qmode="ranked">RANKED<small>real players · RR +/−</small></button>
            <button class="valo-qmode ${this.queueMode === 'classic' ? 'on' : ''}" data-qmode="classic">CLASSIC<small>1v1 vs bot · no RR</small></button>
            <button class="valo-qmode ${this.queueMode === 'practice' ? 'on' : ''}" data-qmode="practice">PRACTICE<small>range · free</small></button>
            <div class="valo-partyrow" style="margin-top:14px"><span>PARTY CODE</span><b>1V1-GEM</b></div>
            <div class="valo-partyrow"><span>PARTY</span><b>${this.queueMode === 'ranked' ? 'REAL PLAYERS ONLY' : this.queueMode === 'classic' ? 'CPU OPPONENT' : 'SOLO'}</b></div>
            <div class="valo-partyrow"><span>RANK CHANGE</span><b>${this.queueMode === 'ranked' ? 'RR +/−' : 'NONE'}</b></div>
          <div class="valo-partyrow"><span>LIVE EVENTS</span><b id="lobby-events">—</b></div>
          </div>
          <div class="valo-cards2">
            <div class="valo-slot-empty"><span>+</span></div>
            <div class="valo-agentwrap">
              <div class="valo-agent2 you" style="--glow:${op.color}66">
                <div class="valo-agent-badge" style="color:${rank.color}">${rank.name.toUpperCase()} · ${this.profile.rankRR} RR</div>
                <div class="valo-agent-art" style="background:linear-gradient(165deg, ${op.color}66, #10141a 72%)">
                  ${emblemSvg(op.id, op.color)}
                  <span class="valo-agent-initials">${op.callsign.slice(0, 3)}</span>
                  <div class="valo-agent-ready">READY</div>
                </div>
                <div class="valo-nameplate you"><span>${esc(this.profile.username)}</span></div>
                <div class="valo-agent-sub2">${OPERATORS[this.profile.favoriteOperator].callsign} · W ${this.profile.wins} · L ${this.profile.losses}</div>
              </div>
              <div class="valo-mic"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 19v3"/></svg></div>
            </div>
            <div class="valo-agentwrap">
              <div class="valo-agent2 enemy ${this.queueMode === 'ranked' ? 'searching' : ''}" style="--glow:#ff7a1a55">
                <div class="valo-agent-badge">1V1</div>
                <div class="valo-agent-art" style="background:linear-gradient(165deg, ${this.queueMode === 'classic' ? '#ff7a1a55' : '#2a323d'}, #10141a 72%)">
                  ${this.queueMode === 'classic' ? emblemSvg('SENTINEL', '#ff7a1a') + '<span class="valo-agent-initials">PYKE</span>' : `<span>${this.queueMode === 'practice' ? '◎' : '?'}</span>`}
                  <div class="valo-agent-ready" id="valo-rival-state">${this.queueMode === 'classic' ? 'READY · CPU' : this.queueMode === 'practice' ? 'RANGE LIVE' : 'SEARCHING…'}</div>
                  <div class="valo-agent-timer hidden" id="valo-rival-timer">00:00</div>
                </div>
                <div class="valo-nameplate enemy"><span>${this.queueMode === 'classic' ? 'PYKE' : this.queueMode === 'practice' ? 'TARGETS' : 'YOUR RIVAL'}</span></div>
                <div class="valo-agent-sub2" id="valo-rival-sub">${this.queueMode === 'ranked' ? 'Real player — no bots' : this.queueMode === 'classic' ? 'Sentinel bot · AR-01' : 'Dummies & timed course'}</div>
              </div>
              <div class="valo-mic"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 19v3"/></svg></div>
            </div>
            <div class="valo-slot-empty"><span>+</span></div>
          </div>
          <div class="valo-rail">
            ${this.loadFriends().map((f) => `<div class="valo-friend" title="${esc(f.name)}"><span>${esc(f.name.slice(0, 2).toUpperCase())}</span><i class="pdot off"></i></div>`).join('')}
          </div>
        </div>
        <div class="valo-bottom2">
          <button class="btn valo-start2" id="valo-start">START</button>
        </div>
        <div class="valo-note" id="valo-note">${this.queueMode === 'ranked' ? 'RANKED — real players only · win/loss changes your RR' : this.queueMode === 'classic' ? 'CLASSIC — vs bot · rank RR will not change' : 'PRACTICE — free training · no rank impact'}</div>
        <div class="valo-subs"><span data-sub="elimination">ELIMINATION DUEL</span> · <span data-sub="custom">CUSTOM SETTINGS</span> · <span data-sub="training">TRAINING GROUND</span></div>
        <div class="valo-chat">
          <div id="valo-chat-log" class="valo-chat-log"></div>
          <div class="valo-chat-row"><span>Party:</span><input id="valo-chat-input" placeholder="Type a message and press Enter…" maxlength="120" /></div>
        </div>
      </div>
`;
    main.querySelectorAll('[data-qmode]').forEach((b) => b.addEventListener('click', () => {
      if (this.lobbySearching) this.cancelLobbySearch(false);
      this.queueMode = (b as HTMLElement).dataset.qmode as 'ranked' | 'classic' | 'practice';
      this.renderView();
    }));
    main.querySelector('#valo-start')?.addEventListener('click', () => this.startSelectedQueue());
    main.querySelector('#valo-practice')?.addEventListener('click', () => this.launchGame('practice'));
    main.querySelector('#valo-classic')?.addEventListener('click', () => this.launchGame('xcore', undefined, undefined, { ranked: false }));
    main.querySelectorAll('[data-sub]').forEach((b) => b.addEventListener('click', () => {
      const mode = (b as HTMLElement).dataset.sub as string;
      if (mode === 'custom') this.showCustomSetup();
      else this.launchGame(mode as MatchMode);
    }));
    void fbListEvents().then((events) => {
      const el = main.querySelector('#lobby-events') as HTMLElement | null;
      if (el) el.textContent = events.length ? events.map((e) => e.title).join(' · ') : 'NONE';
    }).catch(() => undefined);
    const chatInput = main.querySelector('#valo-chat-input') as HTMLInputElement | null;
    chatInput?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const v = chatInput.value.trim();
      if (!v) return;
      const log = main.querySelector('#valo-chat-log') as HTMLElement | null;
      if (log) {
        const line = document.createElement('div');
        line.innerHTML = `<b>${esc(this.profile.username)}:</b> ${esc(v)}`;
        log.appendChild(line);
        log.scrollTop = log.scrollHeight;
      }
      chatInput.value = '';
    });
  }

  /** Official-tournament drone view: join the live match as a spectator (free-fly camera). */
  private async watchTournamentDrone(): Promise<void> {
    if (this.activeGame) return;
    this.toast('Connecting drone spectator…');
    try {
      const { NetClient } = await import('../game/net.js');
      const net = new NetClient(GAME_WS);
      await net.connect({
        name: `${this.profile.username} (DRONE)`,
        primary: this.profile.primaryWeapon,
        secondary: this.profile.secondaryWeapon,
        operator: this.profile.favoriteOperator,
        ranked: true,
        map: 'duel',
        gem: true,
        spectator: true,
      });
      this.gameServerOnline = true;
      this.renderTopStatus();
      this.launchGame('online', undefined, net, { spectator: true });
    } catch (e) {
      console.warn('[drone] spectator connect failed:', e);
      this.toast('Drone view unavailable — game server unreachable.');
    }
  }

  private startSelectedQueue(): void {
    if (this.queueMode === 'ranked') void this.startRankedLobbySearch(); // search happens on the lobby rival card
    else if (this.queueMode === 'classic') this.launchGame('xcore', undefined, undefined, { ranked: false });
    else this.launchGame('practice');
  }

  // ---- Lobby matchmaking: START searches on the rival card (timer counts up), no separate screen ----
  private setLobbyRival(stateText?: string, subText?: string): void {
    const st = this.root.querySelector('#valo-rival-state');
    if (st && stateText) st.textContent = stateText;
    const sub = this.root.querySelector('#valo-rival-sub');
    if (sub && subText) sub.textContent = subText;
  }

  private startLobbyTimer(): void {
    this.stopLobbyTimer();
    this.lobbyQueueSince = performance.now();
    const timerEl = this.root.querySelector('#valo-rival-timer') as HTMLElement | null;
    timerEl?.classList.remove('hidden');
    this.lobbyTimerId = window.setInterval(() => {
      const el = this.root.querySelector('#valo-rival-timer') as HTMLElement | null;
      if (!el) return;
      const secs = Math.floor((performance.now() - this.lobbyQueueSince) / 1000);
      el.textContent = `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`;
    }, 250);
  }

  private stopLobbyTimer(): void {
    if (this.lobbyTimerId) { window.clearInterval(this.lobbyTimerId); this.lobbyTimerId = undefined; }
    this.root.querySelector('#valo-rival-timer')?.classList.add('hidden');
  }

  private cancelLobbySearch(rerender = true): void {
    const wasSearching = this.lobbySearching;
    this.lobbySearching = false;
    this.stopLobbyTimer();
    const net = this.lobbyNet;
    this.lobbyNet = null;
    net?.abort();
    if (!wasSearching) return;
    const btn = this.root.querySelector('#valo-start') as HTMLElement | null;
    if (btn) { btn.textContent = 'START'; btn.classList.remove('searching'); }
    if (rerender && this.view === 'play') this.renderView();
  }

  private onLobbyMatchFound(net: import('../game/net.js').NetClient): void {
    if (!this.lobbySearching) return;
    this.lobbySearching = false;
    this.stopLobbyTimer();
    this.lobbyNet = null; // ownership transfers to the Game
    const btn = this.root.querySelector('#valo-start') as HTMLElement | null;
    if (btn) { btn.textContent = 'MATCH FOUND!'; btn.classList.remove('searching'); }
    this.setLobbyRival('FOUND!', 'Starting match…');
    this.toast('Match found — 1v1 GEM DUEL starting!');
    window.setTimeout(() => this.launchGame('online', undefined, net), 900);
  }

  /** Ranked search runs in the lobby itself: rival card shows SEARCHING + counting timer until found. */
  private async startRankedLobbySearch(): Promise<void> {
    if (this.lobbySearching) { this.cancelLobbySearch(); return; }
    this.lobbySearching = true;
    const startBtn = this.root.querySelector('#valo-start') as HTMLElement | null;
    if (startBtn) { startBtn.textContent = 'CANCEL SEARCH'; startBtn.classList.add('searching'); }
    this.setLobbyRival('CONNECTING…', 'Waking server…');
    this.startLobbyTimer();
    let net: import('../game/net.js').NetClient | null = null;
    try {
      const { NetClient } = await import('../game/net.js');
      net = new NetClient(GAME_WS);
      this.lobbyNet = net;
      net.onStatus = (status, message) => {
        if (!this.lobbySearching) return;
        if (status === 'waking') this.setLobbyRival('WAKING SERVER…', message);
        else if (status === 'connecting') this.setLobbyRival('CONNECTING…', message);
        else if (status === 'connected') {
          this.gameServerOnline = true;
          this.renderTopStatus();
          this.setLobbyRival('SEARCHING…', 'Waiting for a real opponent — 1/2');
        } else if (status === 'failed') {
          this.lobbySearching = false;
          this.stopLobbyTimer();
          this.lobbyNet = null;
          if (startBtn) { startBtn.textContent = 'START'; startBtn.classList.remove('searching'); }
          this.setLobbyRival('OFFLINE', 'Server unreachable — try again');
          this.toast('Game server unreachable — check the connection and try again.');
        }
      };
      net.onEvent = (type, data) => {
        if (!this.lobbySearching) return;
        const q = data as { count?: number; needed?: number; state?: string };
        if (type === 'queue' && q.state === 'found') this.onLobbyMatchFound(net!);
        else if (type === 'queue') this.setLobbyRival('SEARCHING…', `${q.count ?? 1}/${q.needed ?? 2} real players found`);
      };
      net.onSnapshot = (snap) => {
        if (!this.lobbySearching) return;
        const s = snap as { phase?: string; queue?: { count: number; needed: number; state: string }; players?: unknown[] };
        if (s?.queue) this.setLobbyRival(s.queue.state === 'found' ? 'FOUND!' : 'SEARCHING…', `${s.queue.count}/${s.queue.needed} real players found`);
        if (s?.phase && s.phase !== 'waiting') this.onLobbyMatchFound(net!);
      };
      await net.connect({
        name: this.profile.username,
        primary: this.profile.primaryWeapon,
        secondary: this.profile.secondaryWeapon,
        operator: this.profile.favoriteOperator,
        placement: this.profile.placementMatches < 5,
        ranked: true,
        map: 'duel',
        gem: true,
      });
    } catch (e) {
      console.warn('[lobby-search] connect failed:', e);
      if (this.lobbySearching) {
        this.lobbySearching = false;
        this.stopLobbyTimer();
        this.lobbyNet = null;
        if (startBtn) { startBtn.textContent = 'START'; startBtn.classList.remove('searching'); }
        this.setLobbyRival('OFFLINE', 'Server unreachable — try again');
        this.toast('Could not connect to the game server.');
      }
    }
  }

  /**
   * Quick Match = real online prototype: wake the server (free hosts sleep, first
   * request wakes them), join the authoritative xcore room (recovering any previous
   * session), then deploy into the online rendering of the same match.
   */
  private async quickMatch(): Promise<void> {
    const old = this.root.querySelector('#online-modal'); old?.remove();
    const modal = document.createElement('div');
    modal.id = 'online-modal';
    modal.className = 'overlay';
    modal.innerHTML = `
      <div class="sheet" style="width:min(520px,92vw);text-align:center">
        <div class="tag orange">QUICK MATCH · AUTHORITATIVE SERVER</div>
        <h2 style="margin-top:10px">CONNECTING…</h2>
        <p class="mut" id="online-status" style="margin-top:8px">Server wake check…</p>
        <p class="mut" style="font-size:12px;margin-top:6px">Free-tier servers sleep after inactivity — the first connection wakes them and can take ~50 seconds. Keep this tab open.</p>
        <div class="stack"><button class="btn danger" id="online-cancel">CANCEL</button></div>
      </div>`;
    this.root.appendChild(modal);
    const statusEl = modal.querySelector('#online-status') as HTMLElement;
    let cancelled = false;
    let net: InstanceType<typeof import('../game/net.js').NetClient> | null = null;
    modal.querySelector('#online-cancel')?.addEventListener('click', () => {
      cancelled = true;
      net?.abort();
      modal.remove();
    });
    try {
      const { NetClient } = await import('../game/net.js');
      net = new NetClient(GAME_WS);
      net.onStatus = (status, message) => {
        statusEl.textContent = message;
        (modal.querySelector('h2') as HTMLElement).textContent =
          status === 'waking' ? 'WAKING SERVER…' : status === 'reconnecting' ? 'RECONNECTING…' : status === 'connected' ? 'CONNECTED' : 'CONNECTING…';
        if (status === 'connected') { this.gameServerOnline = true; this.renderTopStatus(); }
      };
      await net.connect({
        name: this.profile.username,
        primary: this.profile.primaryWeapon,
        secondary: this.profile.secondaryWeapon,
        operator: this.profile.favoriteOperator,
        placement: this.profile.placementMatches < 5,
        ranked: true,
        map: 'duel',
        gem: true,
      });
      if (cancelled) return;
      this.gameServerOnline = true;
      this.renderTopStatus();
      modal.remove();
      this.launchGame('online', undefined, net);
    } catch (e) {
      modal.remove();
      if (!cancelled) {
        console.warn('[quickmatch] online join failed:', e);
        this.showServerModal(false);
      }
    }
  }

  private showServerModal(reachable: boolean): void {
    const old = this.root.querySelector('#server-modal'); old?.remove();
    const modal = document.createElement('div');
    modal.id = 'server-modal';
    modal.className = 'overlay';
    modal.innerHTML = `
      <div class="sheet" style="width:min(540px,92vw)">
        <div class="tag ${reachable ? 'green' : 'orange'}">${reachable ? 'SERVER REACHABLE' : 'SERVER OFFLINE'}</div>
        <h2 style="margin-top:10px">${reachable ? 'AUTHORITATIVE SERVER ONLINE' : 'GAME SERVER OFFLINE'}</h2>
        <p class="mut" style="margin-top:8px">${reachable
          ? 'The authoritative server answered at <span style="font-family:monospace">' + esc(GAME_WS) + '</span>. Press Quick Match again to deploy into the live 3v3 prototype.'
          : 'No authoritative game server answered at <span style="font-family:monospace">' + esc(GAME_WS) + '</span> (it may still be waking up — wait ~1 minute and retry, or start it locally with <span style="font-family:monospace">npm run dev:server</span>). Offline Practice vs AI uses the identical shared rules, weapons and map — nothing is faked.'
        }</p>
        <div class="stack">
          <button class="btn primary" id="modal-offline">LAUNCH OFFLINE PRACTICE VS AI</button>
          <button class="btn" id="modal-close">CLOSE</button>
        </div>
      </div>`;
    this.root.appendChild(modal);
    modal.querySelector('#modal-close')?.addEventListener('click', () => modal.remove());
    modal.querySelector('#modal-offline')?.addEventListener('click', () => { modal.remove(); this.launchGame('xcore'); });
  }

  private showCustomSetup(): void {
    const old = this.root.querySelector('#custom-modal'); old?.remove();
    const modal = document.createElement('div');
    modal.id = 'custom-modal';
    modal.className = 'overlay';
    modal.innerHTML = `
      <div class="sheet" style="width:min(560px,92vw)">
        <div class="tag orange">CUSTOM MATCH · BLACKSITE</div>
        <h2 style="margin-top:10px">MATCH SETTINGS</h2>
        <p class="mut" style="margin-top:6px">Private lobby rules for your offline custom match (online private rooms use the same settings schema on the server).</p>
        <div class="banner" style="margin-top:12px">ROOM CARDS: <b id="c-cards">${this.profile.customRoomCards ?? 3}</b> · First 3 custom rooms are free — after that, buy Room Cards in the STORE.</div>
        <div style="margin-top:14px">
          <div class="field"><label>Rounds to win <span class="val" id="c-rtw-val">7</span></label><input type="range" id="c-rtw" min="3" max="9" step="1" value="7"></div>
          <div class="field"><label>Round duration (seconds) <span class="val" id="c-rsec-val">100</span></label><input type="range" id="c-rsec" min="40" max="150" step="5" value="100"></div>
          <div class="field"><label>Detonation countdown (seconds) <span class="val" id="c-det-val">35</span></label><input type="range" id="c-det" min="15" max="60" step="5" value="35"></div>
          <label class="checkrow"><input type="checkbox" id="c-hard" checked> Veteran AI (higher skill)</label>
        </div>
        <div class="err hidden" id="c-err"></div>
        <div class="stack">
          <button class="btn primary" id="c-start">START CUSTOM MATCH</button>
          <button class="btn" id="c-cancel">CANCEL</button>
        </div>
      </div>`;
    this.root.appendChild(modal);
    const bind = (id: string, valId: string) => {
      const el = modal.querySelector(id) as HTMLInputElement;
      const val = modal.querySelector(valId) as HTMLElement;
      el.addEventListener('input', () => { val.textContent = el.value; });
    };
    bind('#c-rtw', '#c-rtw-val'); bind('#c-rsec', '#c-rsec-val'); bind('#c-det', '#c-det-val');
    modal.querySelector('#c-cancel')?.addEventListener('click', () => modal.remove());
    modal.querySelector('#c-start')?.addEventListener('click', () => {
      const cards = this.profile.customRoomCards ?? 3;
      if (cards <= 0) {
        const errEl = modal.querySelector('#c-err') as HTMLElement;
        errEl.textContent = 'No room cards left. Buy a Room Card in the STORE (200 CR) to create another custom match.';
        errEl.classList.remove('hidden');
        return;
      }
      this.profile.customRoomCards = cards - 1;
      saveProfile(this.profile);
      const rtw = parseInt((modal.querySelector('#c-rtw') as HTMLInputElement).value, 10);
      const rsec = parseInt((modal.querySelector('#c-rsec') as HTMLInputElement).value, 10);
      const det = parseInt((modal.querySelector('#c-det') as HTMLInputElement).value, 10);
      modal.remove();
      this.launchGame('custom', {
        roundsToWin: rtw, maxRounds: rtw * 2 - 1, roundSeconds: rsec, detonationSeconds: det,
      });
    });
  }

  // ------------------------------------------------------------------ OPERATORS
  private viewOperators(main: HTMLElement): void {
    main.innerHTML = `
      <div class="h-title">CHOOSE YOUR <span>OPERATOR</span></div>
      <p class="mut" style="margin-bottom:14px;max-width:760px">Three tactical roles. Abilities are utility only — cooldowns, audio cues and counterplay are built in, and no operator ships with a damage advantage.</p>
      <div class="cardgrid">
        ${OPERATOR_LIST.map((op) => `
          <div class="card ${this.profile.favoriteOperator === op.id ? 'selected' : ''}">
            <div class="art" style="background:linear-gradient(135deg,#232a33,#14181e);color:${op.color}">${op.callsign.slice(0, 3)}</div>
            <div class="body2">
              <div class="rl">${op.role}</div>
              <div class="nm">${op.callsign}</div>
              <p class="ds">${op.description}</p>
              <div style="border-top:1px solid #2a3038;padding-top:9px;margin-top:4px">
                <div style="font-family:var(--mono);font-size:11px;color:${op.color};letter-spacing:1px">Q · ${op.abilityName}</div>
                <p class="mut" style="font-size:12px;margin-top:5px">${op.abilityDescription}</p>
                <p class="mut" style="font-size:11.5px;margin-top:5px">Cooldown: <b style="color:#fff">${op.cooldownSeconds}s</b></p>
              </div>
              <button class="btn small ${this.profile.favoriteOperator === op.id ? 'primary' : ''}" data-op="${op.id}" style="margin-top:12px;width:100%">${this.profile.favoriteOperator === op.id ? '✓ SELECTED' : 'SELECT OPERATOR'}</button>
            </div>
          </div>`).join('')}
      </div>
      <div class="panel" style="margin-top:16px"><button class="btn primary" id="op-deploy">DEPLOY WITH ${OPERATORS[this.profile.favoriteOperator].callsign} — X-CORE</button></div>`;
    main.querySelectorAll('[data-op]').forEach((b) => b.addEventListener('click', () => {
      this.profile.favoriteOperator = (b as HTMLElement).dataset.op as OperatorId;
      saveProfile(this.profile);
      this.renderView(); this.renderNav();
      this.toast(`${OPERATORS[this.profile.favoriteOperator].callsign} selected`);
    }));
    main.querySelector('#op-deploy')?.addEventListener('click', () => this.launchGame('xcore'));
  }

  // ------------------------------------------------------------------ LOADOUT
  private statBar(label: string, frac: number, text: string): string {
    return `<div style="display:flex;align-items:center;gap:9px;font-size:11px;margin-top:5px"><span style="width:86px;color:#9aa3ad;letter-spacing:1px">${label}</span><div class="barmini" style="flex:1"><i style="width:${Math.round(Math.max(3, Math.min(100, frac * 100)))}%"></i></div><span style="font-family:monospace;width:52px;text-align:right">${text}</span></div>`;
  }

  private viewLoadout(main: HTMLElement): void {
    main.innerHTML = `
      <div class="h-title">PRIMARY <span>WEAPON</span> · SLOT 1</div>
      <div class="cardgrid">
        ${PRIMARY_WEAPONS.map((id) => {
          const w = WEAPONS[id];
          const sel = this.profile.primaryWeapon === id;
          return `<div class="card ${sel ? 'selected' : ''}">
            <div class="art" style="background:linear-gradient(135deg,#20262f,#12161c);color:#ffb03d;font-size:26px">${id}</div>
            <div class="body2">
              <div class="rl">${w.role}</div><div class="nm" style="font-size:17px">${w.name}</div>
              <p class="ds" style="min-height:44px">${w.description}</p>
              ${this.statBar('DAMAGE', w.damage * w.pellets / 120, `${w.damage}${w.pellets > 1 ? `×${w.pellets}` : ''}`)}
              ${this.statBar('FIRE RATE', w.fireRate / 900, `${w.fireRate}`)}
              ${this.statBar('RANGE', w.effectiveRange / 60, `${w.effectiveRange}m`)}
              ${this.statBar('MAGAZINE', w.magazine / 40, `${w.magazine}`)}
              ${this.statBar('RELOAD', 1 - w.reloadTime / 3.2, `${w.reloadTime}s`)}
              <button class="btn small ${sel ? 'primary' : ''}" data-primary="${id}" style="margin-top:12px;width:100%">${sel ? '✓ EQUIPPED' : 'EQUIP'}</button>
            </div></div>`;
        }).join('')}
      </div>
      <div class="h-title" style="margin-top:22px">SECONDARY <span>WEAPON</span> · SLOT 2</div>
      <div class="cardgrid">
        <div class="card selected">
          <div class="art" style="background:linear-gradient(135deg,#20262f,#12161c);color:#ffb03d;font-size:26px">P-01</div>
          <div class="body2"><div class="rl">Pistol</div><div class="nm" style="font-size:17px">${WEAPONS['P-01'].name}</div>
          <p class="ds" style="min-height:44px">${WEAPONS['P-01'].description}</p>
          ${this.statBar('DAMAGE', 26 / 120, '26')}${this.statBar('FIRE RATE', 400 / 900, '400')}${this.statBar('MAGAZINE', 12 / 40, '12')}
          <button class="btn small primary" style="margin-top:12px;width:100%" disabled>✓ EQUIPPED</button></div>
        </div>
      </div>
      <div class="panel" style="margin-top:16px">
        <h3>OPERATOR & COSMETIC</h3>
        <p class="mut">Operator: <b style="color:#fff">${OPERATORS[this.profile.favoriteOperator].callsign}</b> (change in OPERATORS). Cosmetic finish: <b style="color:#fff">${this.cosmeticName()}</b> (change in STORE). Cosmetics never alter damage, recoil or handling.</p>
        <div style="display:flex;gap:9px;margin-top:12px;flex-wrap:wrap"><button class="btn primary" id="loadout-test">TEST IN RANGE</button><button class="btn" id="loadout-deploy">DEPLOY X-CORE</button></div>
      </div>`;
    main.querySelectorAll('[data-primary]').forEach((b) => b.addEventListener('click', () => {
      this.profile.primaryWeapon = (b as HTMLElement).dataset.primary as WeaponId;
      saveProfile(this.profile);
      this.renderView(); this.renderNav();
      this.toast(`${this.profile.primaryWeapon} equipped`);
    }));
    main.querySelector('#loadout-test')?.addEventListener('click', () => this.launchGame('practice'));
    main.querySelector('#loadout-deploy')?.addEventListener('click', () => this.launchGame('xcore'));
  }

  private cosmeticName(): string {
    return COSMETICS.find((c) => c.id === this.profile.equippedCosmetic)?.name ?? 'Standard Issue';
  }
  private cosmeticColor(): number {
    return COSMETICS.find((c) => c.id === this.profile.equippedCosmetic)?.color ?? 0xff7a1a;
  }

  // ------------------------------------------------------------------ RANKED
  private viewRanked(main: HTMLElement): void {
    const rank = rankForRR(this.profile.rankRR);
    const next = nextRank(this.profile.rankRR);
    const prog = next ? Math.min(100, ((this.profile.rankRR - rank.minRR) / (next.minRR - rank.minRR)) * 100) : 100;
    const standings = [
      { name: 'KROSS', rr: 2240 }, { name: 'MIRA', rr: 1985 }, { name: 'SOLEN', rr: 1760 },
      { name: this.profile.username, rr: this.profile.rankRR, you: true },
      { name: 'DRAY', rr: Math.max(0, this.profile.rankRR - 120) }, { name: 'IVO', rr: 640 }, { name: 'NUL', rr: 310 },
    ].sort((a, b) => b.rr - a.rr);
    main.innerHTML = `
      <div class="h-title">COMPETITIVE <span>LADDER</span></div>
      <div class="grid2" style="margin-top:0">
        <div class="panel">
          <h3>YOUR RANK</h3>
          <div style="display:flex;align-items:center;gap:16px">
            <div style="width:76px;height:76px;border:2px solid ${rank.color};display:grid;place-items:center;font-family:var(--font-d);font-size:28px;font-weight:700;color:${rank.color};clip-path:polygon(50% 0,100% 50%,50% 100%,0 50%)">${rank.name.slice(0, 2).toUpperCase()}</div>
            <div>
              <div style="font-family:var(--font-d);font-size:32px;font-weight:700;color:${rank.color}">${rank.name.toUpperCase()}</div>
              <div class="mut">${this.profile.rankRR} Rank Rating · MMR ${this.profile.mmr}</div>
              <div class="mut">W ${this.profile.wins} · L ${this.profile.losses} · Placement ${this.profile.placementMatches}/5</div>
            </div>
          </div>
          <div class="rankbar" style="height:9px"><i style="width:${prog}%;background:${rank.color}"></i></div>
          <p class="mut" style="font-size:12px;margin-top:6px">${next ? `${next.minRR - this.profile.rankRR} RR to ${next.name}` : 'Maximum rank reached.'} RR is earned from round differential, objective play and efficiency — not kill-farming.</p>
          <button class="btn primary" id="ranked-play" style="margin-top:12px">${this.profile.placementMatches < 5 ? '▶ PLAY PLACEMENT MATCH' : '▶ PLAY RANKED X-CORE'}</button>
          <p class="mut" style="font-size:11.5px;margin-top:8px">${this.apiOnline ? 'Online ladder syncs with the API server.' : 'Offline ladder: RR is computed locally with the same server-side formula (packages/shared/ranks.ts) and stored on this device.'}</p>
        </div>
        <div class="panel">
          <h3>SEASON 0 LEADERBOARD <span class="tag" style="float:right">${this.apiOnline ? 'LIVE' : 'LOCAL'}</span></h3>
          <table class="spectable"><tr><th>#</th><th>OPERATOR</th><th>RANK</th><th style="text-align:right">RR</th></tr>
          ${standings.map((s, i) => `<tr ${s.you ? 'style="color:#ffb03d;font-weight:700"' : ''}><td>${i + 1}</td><td>${esc(s.name)}${s.you ? ' (YOU)' : ''}</td><td style="color:${rankForRR(s.rr).color}">${rankForRR(s.rr).name}</td><td style="text-align:right">${s.rr}</td></tr>`).join('')}
          </table>
          <h3 style="margin-top:16px">RANK TIERS</h3>
          <div style="display:flex;flex-wrap:wrap;gap:6px">${RANKS.map((r) => `<span class="tag" style="color:${r.color};border-color:${r.color}66">${r.name} · ${r.minRR}+</span>`).join('')}</div>
        </div>
      </div>
      <div class="panel" style="margin-top:14px">
        <h3>MATCH HISTORY</h3>
        ${this.loadHistory().slice(0, 8).map((h) => `<div class="feedrow"><span class="tag ${h.won ? 'green' : 'orange'}">${h.won ? 'WIN' : 'LOSS'}</span><span style="flex:1">${esc(h.mode)} · ${esc(h.score)}</span><span style="font-family:monospace;font-size:11px;color:#9aa3ad">${esc(h.kd)}${h.rrDelta !== undefined ? ` · ${h.rrDelta >= 0 ? '+' : ''}${h.rrDelta} RR` : ''}</span><span style="color:#5f6a75;font-size:11px">${esc(h.date)}</span></div>`).join('') || '<p class="mut">No matches recorded yet.</p>'}
      </div>`;
    main.querySelector('#ranked-play')?.addEventListener('click', () => {
      this.view = 'play';
      this.queueMode = 'ranked';
      this.renderNav();
      this.renderView();
      window.setTimeout(() => { void this.startRankedLobbySearch(); }, 80);
    });
  }

  // ------------------------------------------------------------------ TOURNAMENTS
  private viewTournaments(main: HTMLElement): void {
    // Official tournaments (admin-managed via Firebase) on top, local bracket below.
    const wrap = document.createElement('div');
    main.innerHTML = ''; // clear previous view first (appending caused the old window to stay visible)
    wrap.innerHTML = `
      <div class="tn-hero">
        <div class="tn-kicker">OFFICIAL LEAGUE · SEASON 0</div>
        <h1>TOURNAMENTS</h1>
        <p>1v1 GEM DUEL brackets. Official events are hosted from the admin panel with live drone broadcast — bracket matches never change ladder RR.</p>
        <div class="tn-stats">
          <div><b id="tn-official-count">—</b><span>OFFICIAL EVENTS</span></div>
          <div><b>${loadTournament() ? 'ACTIVE' : 'NONE'}</b><span>YOUR BRACKET</span></div>
          <div><b>1V1</b><span>FORMAT</span></div>
          <div><b>DRONE</b><span>LIVE VIEW</span></div>
        </div>
      </div>
      <div class="h-title" style="margin-top:20px">OFFICIAL <span>TOURNAMENTS</span></div>
      <div id="official-list" style="margin-bottom:18px"><p class="mut">Loading official tournaments…</p></div>
      <div class="h-title">YOUR <span>BRACKET</span></div>
      <div id="tourney-local"></div>`;
    main.appendChild(wrap);
    void fbListOfficialTournaments().then((list) => {
      const cnt = wrap.querySelector('#tn-official-count');
      if (cnt) cnt.textContent = String(list.length);
      const el = wrap.querySelector('#official-list') as HTMLElement | null;
      if (!el) return;
      el.innerHTML = list.length
        ? `<div class="cardgrid">${list.map((t) => `
          <div class="card"><div class="art" style="background:linear-gradient(135deg,#3a2b12,#14181e);color:#ffb03d;font-size:22px">${esc(t.name.slice(0, 14).toUpperCase())}</div>
          <div class="body2"><div class="rl">${esc(t.format)} · ${esc(t.status)}</div><div class="nm" style="font-size:17px">${esc(t.name)}</div>
          <p class="ds">Prize: <b style="color:#39d98a">${esc(t.prize || '—')}</b></p>
          <p class="mut" style="font-size:12px">Date: ${esc(t.date || 'TBA')} · Official ARENA X tournament — registration via admin announcement.</p>
          <button class="btn small" data-watch="${esc(t.id || '')}" style="margin-top:10px;width:100%">▶ WATCH · DRONE VIEW</button></div></div>`).join('')}</div>`
        : '<div class="panel"><p class="mut">No official tournaments announced yet. Create one from the admin panel.</p></div>';
      el.querySelectorAll('[data-watch]').forEach((b) => b.addEventListener('click', () => { void this.watchTournamentDrone(); }));
    }).catch(() => undefined);
    main = wrap.querySelector('#tourney-local') as HTMLElement;
    const t = loadTournament();
    if (!t) {
      main.innerHTML = `
        <div class="h-title">ARENA X <span>TOURNAMENTS</span></div>
        <div class="panel" style="max-width:640px">
          <h3>CREATE A BRACKET</h3>
          <p class="mut">Single-elimination X-Core at standardized settings (first to 7, best of 13). You play every match yourself; other bracket results are simulated.</p>
          <div class="field" style="margin-top:12px"><label>Your team name</label><input id="t-team" value="${esc(this.profile.username)} TEAM" maxlength="24"></div>
          <div class="field"><label>Bracket size</label><select id="t-size"><option value="4">4 teams — Quick Cup</option><option value="8" selected>8 teams — BLACKSITE Invitational</option></select></div>
          <button class="btn primary" id="t-create">CREATE TOURNAMENT</button>
          <div class="err hidden" id="t-err" style="margin-top:10px"></div>
        </div>
        <div class="panel" style="margin-top:14px;max-width:640px">
          <h3>FORMAT</h3>
          <p class="mut">Quarter-finals → Semi-finals → Final. Win your matches to advance; lose once and you are out. Admin-verified match reporting applies to online tournaments on the server (apps/api).</p>
        </div>`;
      main.querySelector('#t-create')?.addEventListener('click', () => {
        const name = (main.querySelector('#t-team') as HTMLInputElement).value.trim();
        const size = parseInt((main.querySelector('#t-size') as HTMLSelectElement).value, 10) as 4 | 8;
        const err = main.querySelector('#t-err') as HTMLElement;
        if (name.length < 3) { err.textContent = 'Team name needs at least 3 characters.'; err.classList.remove('hidden'); return; }
        const pool = CAREER_TEAMS.filter((x) => x !== name.toUpperCase());
        const teams = [name.toUpperCase(), ...pool.slice(0, size - 1)];
        // seed player mid-bracket for interesting path
        const matches: TournamentState['rounds'][number]['matches'] = [];
        for (let i = 0; i < size / 2; i++) matches.push({ a: teams[i * 2], b: teams[i * 2 + 1], ready: true });
        const rounds: TournamentState['rounds'] = [{ name: size === 8 ? 'Quarter-Finals' : 'Semi-Finals', matches }];
        if (size === 8) rounds.push({ name: 'Semi-Finals', matches: [] }, { name: 'Final', matches: [] });
        else rounds.push({ name: 'Final', matches: [] });
        saveTournament({ teamName: name.toUpperCase(), size, rounds, champion: null, playerAlive: true });
        this.renderView();
        this.toast('Tournament created — good luck, Operator.');
      });
      return;
    }
    const roundHtml = t.rounds.map((r, ri) => `
      <div class="bcol"><div class="h-title" style="font-size:12px;text-align:center">${esc(r.name.toUpperCase())}</div>
      ${r.matches.map((m, mi) => {
        const isPlayerMatch = m.a === t.teamName || m.b === t.teamName;
        const decided = m.scoreA !== undefined;
        const winner = decided ? (m.scoreA! > m.scoreB! ? m.a : m.b) : null;
        return `<div class="bmatch">
          <div class="bteam ${winner === m.a ? 'win' : decided ? 'lose' : ''}"><span>${esc(m.a)}</span><span class="sc">${m.scoreA ?? '—'}</span></div>
          <div class="bteam ${winner === m.b ? 'win' : decided ? 'lose' : ''}"><span>${esc(m.b)}</span><span class="sc">${m.scoreB ?? '—'}</span></div>
          ${isPlayerMatch && !decided && t.playerAlive ? `<button class="btn small primary" data-tmatch="${ri}:${mi}" style="width:100%;margin-top:7px">▶ PLAY THIS MATCH</button>` : ''}
          ${!isPlayerMatch && !decided ? '<div style="font-size:10.5px;color:#5f6a75;padding:5px 8px 0;font-family:monospace">RESULT PENDING — SIMULATES AFTER YOUR MATCH</div>' : ''}
        </div>`;
      }).join('') || '<p class="mut" style="text-align:center">TBD</p>'}
      </div>`).join('');
    main.innerHTML = `
      <div class="h-title">ARENA X <span>TOURNAMENTS</span> · ${esc(t.teamName)}</div>
      ${t.champion ? `<div class="banner">🏆 CHAMPION: <b>${esc(t.champion)}</b>${t.champion === t.teamName ? ' — your squad takes the BLACKSITE Invitational!' : ''}</div>` : ''}
      ${!t.playerAlive && !t.champion ? `<div class="banner">Your team has been eliminated. The bracket will complete without you — or abandon and start a new cup.</div>` : ''}
      <div class="panel"><div class="bracket">${roundHtml}</div></div>
      <div style="display:flex;gap:9px;margin-top:14px"><button class="btn danger" id="t-abandon">ABANDON TOURNAMENT</button></div>`;
    main.querySelector('#t-abandon')?.addEventListener('click', () => {
      if (window.confirm('Abandon this tournament? Progress will be deleted.')) {
        saveTournament(null);
        this.renderView();
      }
    });
    main.querySelectorAll('[data-tmatch]').forEach((b) => b.addEventListener('click', () => {
      this.pendingTournament = true;
      this.launchGame('xcore');
    }));
  }

  private processTournamentResult(won: boolean): void {
    const t = loadTournament();
    if (!t || !this.pendingTournament) return;
    this.pendingTournament = false;
    // find player's undecided match
    for (let ri = 0; ri < t.rounds.length; ri++) {
      const round = t.rounds[ri];
      for (let mi = 0; mi < round.matches.length; mi++) {
        const m = round.matches[mi];
        const isPlayer = m.a === t.teamName || m.b === t.teamName;
        if (!isPlayer || m.scoreA !== undefined) continue;
        const scoreFor = won ? this.lastRoundsFor : 3;
        const scoreAgainst = won ? 5 : 7;
        if (m.a === t.teamName) { m.scoreA = scoreFor; m.scoreB = scoreAgainst; }
        else { m.scoreB = scoreFor; m.scoreA = scoreAgainst; }
        const playerWonMatch = (m.a === t.teamName && won) || (m.b === t.teamName && won);
        if (!playerWonMatch) t.playerAlive = false;
        break;
      }
    }
    // simulate all other undecided matches in the current round
    const simRound = (ri: number) => {
      for (const m of t.rounds[ri].matches) {
        if (m.scoreA === undefined) {
          m.scoreA = 7; m.scoreB = Math.floor(Math.random() * 6);
          if (Math.random() < 0.3) { const tmp = m.scoreA; m.scoreA = m.scoreB; m.scoreB = tmp; }
        }
      }
    };
    const buildNext = (ri: number) => {
      if (ri + 1 >= t.rounds.length) {
        const final = t.rounds[ri].matches[0];
        if (final && final.scoreA !== undefined) t.champion = final.scoreA > final.scoreB! ? final.a : final.b;
        return;
      }
      const winners: string[] = [];
      for (const m of t.rounds[ri].matches) winners.push(m.scoreA! > m.scoreB! ? m.a : m.b);
      const next = t.rounds[ri + 1];
      next.matches = [];
      for (let i = 0; i + 1 < winners.length; i += 2) next.matches.push({ a: winners[i], b: winners[i + 1], ready: true });
    };
    for (let ri = 0; ri < t.rounds.length; ri++) {
      const allDecided = t.rounds[ri].matches.length > 0 && t.rounds[ri].matches.every((m) => m.scoreA !== undefined);
      const anyPlayerPending = t.rounds[ri].matches.some((m) => (m.a === t.teamName || m.b === t.teamName) && m.scoreA === undefined);
      if (allDecided) { buildNext(ri); continue; }
      if (!anyPlayerPending && !t.playerAlive) { simRound(ri); buildNext(ri); continue; }
      // if player alive and this round has a pending player match, stop advancing
      if (anyPlayerPending) break;
      simRound(ri); buildNext(ri);
    }
    saveTournament(t);
    if (t.champion === t.teamName) {
      this.profile.credits += 1000;
      saveProfile(this.profile);
      this.toast('🏆 Tournament champions! +1000 CR');
    }
  }
  private lastRoundsFor = 7;

  // ------------------------------------------------------------------ CAREER
  private viewCareer(main: HTMLElement): void {
    const p = this.profile, c = this.career;
    const kd = (p.kills / Math.max(1, p.deaths)).toFixed(2);
    main.innerHTML = `
      <div class="h-title">OPERATOR <span>CAREER</span></div>
      <div class="statgrid" style="margin-top:0">
        <div class="statbox"><div class="v">${fmtTime(c.totalPlaySeconds)}</div><div class="k">Time Deployed</div></div>
        <div class="statbox"><div class="v">${kd}</div><div class="k">K / D Ratio</div></div>
        <div class="statbox"><div class="v">${p.headshots}</div><div class="k">Headshots</div></div>
        <div class="statbox"><div class="v">${c.bestKillsInMatch}</div><div class="k">Best Match Kills</div></div>
        <div class="statbox"><div class="v">${c.objectivesActivated}</div><div class="k">X-Cores Activated</div></div>
        <div class="statbox"><div class="v">${c.objectivesDefused}</div><div class="k">X-Cores Defused</div></div>
        <div class="statbox"><div class="v">${c.xcoreMatches}</div><div class="k">X-Core Matches</div></div>
        <div class="statbox"><div class="v">${c.eliminationKills}</div><div class="k">Elimination Kills</div></div>
      </div>
      <div class="grid2">
        <div class="panel"><h3>COMBAT RECORD</h3>
          <table class="spectable">
            <tr><td>Matches played</td><td style="text-align:right">${p.matchesPlayed}</td></tr>
            <tr><td>Wins / Losses</td><td style="text-align:right">${p.wins} / ${p.losses}</td></tr>
            <tr><td>Eliminations</td><td style="text-align:right">${p.kills}</td></tr>
            <tr><td>Deaths</td><td style="text-align:right">${p.deaths}</td></tr>
            <tr><td>Rank rating</td><td style="text-align:right">${p.rankRR} RR</td></tr>
            <tr><td>Peak RR (local)</td><td style="text-align:right">${c.highestRankRR}</td></tr>
            <tr><td>Credits</td><td style="text-align:right">${p.credits} CR</td></tr>
          </table>
        </div>
        <div class="panel"><h3>DATA</h3>
          <p class="mut">Career stats are stored locally in offline mode and sync to your account when the API server is running and you are signed in.</p>
          <div style="display:flex;gap:9px;margin-top:12px;flex-wrap:wrap">
            <button class="btn" id="career-export">EXPORT PROFILE JSON</button>
            <button class="btn danger" id="career-reset">RESET CAREER DATA</button>
          </div>
          <div class="ok hidden" id="career-msg" style="margin-top:12px"></div>
        </div>
      </div>`;
    main.querySelector('#career-export')?.addEventListener('click', () => {
      const data = JSON.stringify({ profile: this.profile, career: this.career }, null, 2);
      const blob = new Blob([data], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `arena-x-${this.profile.username}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      this.toast('Profile exported');
    });
    main.querySelector('#career-reset')?.addEventListener('click', () => {
      if (!window.confirm('Reset career data, rank and credits to defaults? This cannot be undone.')) return;
      this.profile = { ...this.profile, rankRR: 0, wins: 0, losses: 0, kills: 0, deaths: 0, headshots: 0, matchesPlayed: 0, placementMatches: 0, credits: 250, customRoomCards: 3 };
      this.career = { bestKillsInMatch: 0, bestHeadshotsInMatch: 0, objectivesActivated: 0, objectivesDefused: 0, breachesUsed: 0, totalPlaySeconds: 0, xcoreMatches: 0, eliminationKills: 0, highestRankRR: 0 };
      saveProfile(this.profile); saveCareer(this.career);
      try { localStorage.removeItem(HISTORY_KEY); } catch { /* ignore */ }
      this.render();
      this.toast('Career data reset');
    });
  }

  // ------------------------------------------------------------------ STORE
  private viewStore(main: HTMLElement): void {
    main.innerHTML = `
      <div class="h-title">STORE <span>· COSMETICS + ROOM CARDS</span></div>
      <div class="banner" style="max-width:900px">ARENA X has <b>no pay-to-win</b>: every weapon shares identical stats for every player. Credits balance: <b>${this.profile.credits} CR</b> · Room Cards: <b>${this.profile.customRoomCards ?? 3}</b></div>
      <div class="h-title" style="margin-top:6px">ROOM <span>CARDS</span></div>
      <p class="mut" style="margin-bottom:12px;max-width:820px">Creating a <b style="color:#fff">Custom Match</b> uses 1 room card. Your first 3 cards are free — after that, buy more here with credits earned from playing. Classic, Ranked and Practice never need a card.</p>
      <div class="cardgrid" style="margin-bottom:18px">
        <div class="card">
          <div class="art" style="background:linear-gradient(135deg,#2b6ea833,#12161c);color:#4da3ff;font-size:24px">CARD ×1</div>
          <div class="body2"><div class="nm" style="font-size:18px">Room Card</div><p class="ds">One custom-room creation. 200 CR.</p>
          <button class="btn small" data-roomcard="1" ${this.profile.credits < 200 ? 'disabled' : ''}>BUY · 200 CR</button></div>
        </div>
        <div class="card">
          <div class="art" style="background:linear-gradient(135deg,#ff7a1a33,#12161c);color:#ffb03d;font-size:24px">CARD ×3</div>
          <div class="body2"><div class="nm" style="font-size:18px">Room Card Pack</div><p class="ds">Three custom-room creations — best value. 500 CR.</p>
          <button class="btn small primary" data-roomcard="3" ${this.profile.credits < 500 ? 'disabled' : ''}>BUY PACK · 500 CR</button></div>
        </div>
      </div>
      <div class="h-title">COSMETIC <span>FINISHES</span></div>
      <div class="cardgrid">
        ${COSMETICS.map((c) => {
          const owned = this.profile.ownedCosmetics.includes(c.id);
          const equipped = this.profile.equippedCosmetic === c.id;
          return `<div class="card ${equipped ? 'selected' : ''}">
            <div class="art" style="background:linear-gradient(135deg,#${c.color.toString(16).padStart(6, '0')}22,#12161c);color:#${c.color.toString(16).padStart(6, '0')};font-size:24px">${c.name.slice(0, 4).toUpperCase()}</div>
            <div class="body2"><div class="nm" style="font-size:18px">${c.name}</div><p class="ds">${c.desc}</p>
            <div style="display:flex;justify-content:space-between;align-items:center;margin-top:8px">
              <span style="font-family:var(--mono);font-size:13px;color:${owned ? '#39d98a' : '#ffd9a0'}">${owned ? 'OWNED' : `${c.price} CR`}</span>
              ${equipped ? '<span class="tag orange">EQUIPPED</span>' : owned
                ? `<button class="btn small" data-equip="${c.id}">EQUIP</button>`
                : `<button class="btn small ${this.profile.credits >= c.price ? '' : ''}" data-buy="${c.id}" ${this.profile.credits < c.price ? 'disabled' : ''}>BUY</button>`}
            </div></div></div>`;
        }).join('')}
      </div>
      <div class="panel" style="margin-top:16px;max-width:900px"><h3>EARN CREDITS</h3><p class="mut">Completing matches pays 60–120 CR plus 5 CR per elimination and 25 CR per objective action. Tournament championship pays 1,000 CR. There is nothing to buy with real money in this build.</p></div>`;
    main.querySelectorAll('[data-roomcard]').forEach((b) => b.addEventListener('click', () => {
      const qty = parseInt((b as HTMLElement).dataset.roomcard ?? '1', 10);
      const price = qty === 3 ? 500 : 200;
      if (this.profile.credits < price) { this.toast('Not enough credits — play matches to earn more'); return; }
      this.profile.credits -= price;
      this.profile.customRoomCards = (this.profile.customRoomCards ?? 3) + qty;
      saveProfile(this.profile);
      this.render();
      this.toast(`Room Card ×${qty} purchased — balance ${this.profile.customRoomCards} cards`);
    }));
    main.querySelectorAll('[data-buy]').forEach((b) => b.addEventListener('click', () => {
      const item = COSMETICS.find((c) => c.id === (b as HTMLElement).dataset.buy)!;
      if (this.profile.credits < item.price) { this.toast('Not enough credits — play matches to earn more'); return; }
      this.profile.credits -= item.price;
      this.profile.ownedCosmetics.push(item.id);
      this.profile.equippedCosmetic = item.id;
      saveProfile(this.profile);
      this.render();
      this.toast(`${item.name} purchased and equipped`);
    }));
    main.querySelectorAll('[data-equip]').forEach((b) => b.addEventListener('click', () => {
      this.profile.equippedCosmetic = (b as HTMLElement).dataset.equip ?? 'standard';
      saveProfile(this.profile);
      this.renderView();
      this.toast(`${this.cosmeticName()} equipped`);
    }));
  }

  // ------------------------------------------------------------------ SETTINGS
  private viewSettings(main: HTMLElement): void {
    const s = this.settings;
    main.innerHTML = `
      <div class="h-title">SETTINGS</div>
      <div class="grid2" style="margin-top:0">
        <div class="panel">
          <h3>CONTROLS & DISPLAY</h3>
          <div class="field"><label>Mouse sensitivity <span class="val" id="s-sens-val">${s.sensitivity.toFixed(2)}x</span></label><input type="range" id="s-sens" min="0.3" max="2.5" step="0.05" value="${s.sensitivity}"></div>
          <div class="field"><label>Field of view <span class="val" id="s-fov-val">${s.fov}°</span></label><input type="range" id="s-fov" min="70" max="105" step="1" value="${s.fov}"></div>
          <div class="field"><label>Master volume <span class="val" id="s-vol-val">${Math.round(s.volume * 100)}%</span></label><input type="range" id="s-vol" min="0" max="1" step="0.05" value="${s.volume}"></div>
          <label class="checkrow"><input type="checkbox" id="s-invert" ${s.invertY ? 'checked' : ''}> Invert Y axis</label>
          <label class="checkrow"><input type="checkbox" id="s-minimap" ${s.showMinimap ? 'checked' : ''}> Tactical minimap</label>
          <label class="checkrow"><input type="checkbox" id="s-bob" ${s.weaponBob ? 'checked' : ''}> Weapon bob animation</label>
        </div>
        <div class="panel">
          <h3>GRAPHICS</h3>
          <div class="field"><label>Quality profile</label><select id="s-gfx">
            <option ${s.graphics === 'LOW' ? 'selected' : ''}>LOW</option>
            <option ${s.graphics === 'MEDIUM' ? 'selected' : ''}>MEDIUM</option>
            <option ${s.graphics === 'HIGH' ? 'selected' : ''}>HIGH</option></select></div>
          <p class="mut">LOW: capped pixel ratio, shadows off · MEDIUM: 1.5× PR, soft shadows · HIGH: up to 2× PR, full shadows. Target is a smooth 60 FPS on mid-range PCs — identical performance across devices is not promised.</p>
          <h3 style="margin-top:16px">KEYBINDS</h3>
          <div class="ctrlrow"><span>Move</span><span class="kbd">W A S D</span></div>
          <div class="ctrlrow"><span>Sprint (forward only)</span><span class="kbd">SHIFT</span></div>
          <div class="ctrlrow"><span>Crouch</span><span class="kbd">CTRL</span> / <span class="kbd">C</span></div>
          <div class="ctrlrow"><span>Jump</span><span class="kbd">SPACE</span></div>
          <div class="ctrlrow"><span>Fire / ADS</span><span><span class="kbd">LMB</span> <span class="kbd">RMB</span></span></div>
          <div class="ctrlrow"><span>Reload · Weapons · Ability · Interact</span><span><span class="kbd">R</span> <span class="kbd">1</span><span class="kbd">2</span> <span class="kbd">Q</span> <span class="kbd">E</span></span></div>
          <div class="ctrlrow"><span>Pause</span><span class="kbd">ESC</span></div>
          <button class="btn" id="s-reset" style="margin-top:14px">RESET SETTINGS</button>
        </div>
      </div>`;
    const save = () => {
      this.settings.sensitivity = parseFloat((main.querySelector('#s-sens') as HTMLInputElement).value);
      this.settings.fov = parseInt((main.querySelector('#s-fov') as HTMLInputElement).value, 10);
      this.settings.volume = parseFloat((main.querySelector('#s-vol') as HTMLInputElement).value);
      this.settings.graphics = (main.querySelector('#s-gfx') as HTMLSelectElement).value as Settings['graphics'];
      this.settings.invertY = (main.querySelector('#s-invert') as HTMLInputElement).checked;
      this.settings.showMinimap = (main.querySelector('#s-minimap') as HTMLInputElement).checked;
      this.settings.weaponBob = (main.querySelector('#s-bob') as HTMLInputElement).checked;
      (main.querySelector('#s-sens-val') as HTMLElement).textContent = `${this.settings.sensitivity.toFixed(2)}x`;
      (main.querySelector('#s-fov-val') as HTMLElement).textContent = `${this.settings.fov}°`;
      (main.querySelector('#s-vol-val') as HTMLElement).textContent = `${Math.round(this.settings.volume * 100)}%`;
      saveSettings(this.settings);
    };
    main.querySelectorAll('input,select').forEach((el) => el.addEventListener('input', save));
    main.querySelector('#s-reset')?.addEventListener('click', () => {
      this.settings = { sensitivity: 1, volume: 0.8, graphics: 'HIGH', fov: 90, invertY: false, showMinimap: true, weaponBob: true };
      saveSettings(this.settings);
      this.renderView();
      this.toast('Settings reset to defaults');
    });
  }

  // ------------------------------------------------------------------ ACCOUNT
  private showAccountModal(): void {
    const old = this.root.querySelector('#account-modal'); old?.remove();
    const modal = document.createElement('div');
    modal.id = 'account-modal';
    modal.className = 'overlay';
    modal.innerHTML = `
      <div class="sheet" style="width:min(480px,92vw)">
        <div class="tag ${this.apiOnline ? 'green' : 'orange'}">${this.apiOnline ? 'API CONNECTED' : 'LOCAL MODE'}</div>
        <h2 style="margin-top:10px">OPERATOR ACCOUNT</h2>
        <p class="mut" style="margin-top:6px">${this.apiOnline
          ? 'Sign in against the ARENA X API server (passwords scrypt-hashed server-side, never stored in plaintext).'
          : 'The API server is offline, so accounts are stored locally with SHA-256 hashing on this device. Start it with <span style="font-family:monospace">npm run dev:api</span> for server accounts.'}</p>
        <div style="margin-top:14px">
          <div class="field"><label>Callsign</label><input id="acc-name" placeholder="3–16 characters" autocomplete="username"></div>
          <div class="field"><label>Password</label><input id="acc-pass" type="password" placeholder="Minimum 6 characters" autocomplete="current-password"></div>
          <div class="err hidden" id="acc-err"></div>
          <div class="ok hidden" id="acc-ok"></div>
          <div class="stack">
            <button class="btn primary" id="acc-login">LOGIN</button>
            <button class="btn" id="acc-register">REGISTER NEW ACCOUNT</button>
            <button class="btn ghost" id="acc-close">CLOSE</button>
          </div>
        </div>
      </div>`;
    this.root.appendChild(modal);
    const errEl = modal.querySelector('#acc-err') as HTMLElement;
    const okEl = modal.querySelector('#acc-ok') as HTMLElement;
    const showErr = (m: string) => { errEl.textContent = m; errEl.classList.remove('hidden'); okEl.classList.add('hidden'); };
    const showOk = (m: string) => { okEl.textContent = m; okEl.classList.remove('hidden'); errEl.classList.add('hidden'); };
    modal.querySelector('#acc-close')?.addEventListener('click', () => modal.remove());

    const doLoginLocal = async (name: string, pass: string): Promise<boolean> => {
      const accounts = loadLocalAccounts();
      const acc = accounts.find((a) => a.username.toLowerCase() === name.toLowerCase());
      if (!acc) return false;
      const hash = await hashLocalPassword(pass);
      if (hash !== acc.passwordHash) { showErr('Incorrect password for this local account.'); return true; }
      this.profile.username = name.toUpperCase();
      saveProfile(this.profile);
      showOk(`Welcome back, ${name.toUpperCase()} (local account).`);
      window.setTimeout(() => { modal.remove(); this.render(); }, 700);
      return true;
    };
    const doRegisterLocal = async (name: string, pass: string): Promise<void> => {
      const accounts = loadLocalAccounts();
      if (accounts.some((a) => a.username.toLowerCase() === name.toLowerCase())) {
        const handled = await doLoginLocal(name, pass);
        if (!handled) showErr('Callsign already taken locally — try logging in.');
        return;
      }
      accounts.push({ username: name, passwordHash: await hashLocalPassword(pass), createdAt: Date.now() });
      saveLocalAccounts(accounts);
      this.profile.username = name.toUpperCase();
      saveProfile(this.profile);
      showOk(`Local account created for ${name.toUpperCase()}.`);
      window.setTimeout(() => { modal.remove(); this.render(); }, 700);
    };

    const validate = (): { name: string; pass: string } | null => {
      const name = (modal.querySelector('#acc-name') as HTMLInputElement).value.trim();
      const pass = (modal.querySelector('#acc-pass') as HTMLInputElement).value;
      if (!/^[A-Za-z0-9 _-]{3,16}$/.test(name)) { showErr('Callsign must be 3–16 letters, numbers, spaces, _ or -.'); return null; }
      if (pass.length < 6) { showErr('Password must be at least 6 characters.'); return null; }
      return { name, pass };
    };

    modal.querySelector('#acc-login')?.addEventListener('click', async () => {
      const v = validate(); if (!v) return;
      if (this.apiOnline) {
        try {
          const res = await fetch(`${API_BASE}/auth/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: v.name, password: v.pass }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) { showErr(data?.error ?? 'Login failed on the server.'); return; }
          this.profile.username = String(data.username ?? v.name).toUpperCase();
          saveProfile(this.profile);
          showOk(`Welcome, ${this.profile.username}. Session token issued by API.`);
          window.setTimeout(() => { modal.remove(); this.render(); }, 700);
          return;
        } catch { showErr('Could not reach the API server — falling back to local accounts.'); return; }
      }
      await doLoginLocal(v.name, v.pass).then((handled) => { if (!handled) showErr('No local account with that callsign. Register first.'); });
    });
    modal.querySelector('#acc-register')?.addEventListener('click', async () => {
      const v = validate(); if (!v) return;
      if (this.apiOnline) {
        try {
          const res = await fetch(`${API_BASE}/auth/register`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: v.name, password: v.pass }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) { showErr(data?.error ?? 'Registration failed on the server.'); return; }
          this.profile.username = String(data.username ?? v.name).toUpperCase();
          saveProfile(this.profile);
          showOk(`Account created for ${this.profile.username} on the API server.`);
          window.setTimeout(() => { modal.remove(); this.render(); }, 700);
          return;
        } catch { showErr('Could not reach the API server — falling back to local registration.'); }
        return;
      }
      await doRegisterLocal(v.name, v.pass);
    });
  }

  // ------------------------------------------------------------------ LAUNCH
  private showLoadingScreen(mode: MatchMode): { el: HTMLDivElement; fill: HTMLElement; pct: HTMLElement; status: HTMLElement; errorBtn: HTMLElement } {
    this.root.querySelector('#loading-screen')?.remove();
    const modeNames: Record<MatchMode, string> = {
      practice: 'PRACTICE RANGE', training: 'TRAINING GROUND', elimination: 'GEM DUEL · ELIMINATION',
      xcore: 'GEM DUEL · CLASSIC', custom: 'CUSTOM MATCH', online: 'GEM DUEL · RANKED ONLINE',
    };
    const tips = [
      'Use <b>power terminals</b> to move doors, raise barriers and cut/restore facility lights.',
      'Sensors only report an <b>area</b> — never an exact position. Lights off = sensors off.',
      'Hold <b>E</b> at Alpha/Bravo to activate the X-Core. Defenders: hold E to defuse.',
      'Breach panels are loud. The enemy will hear you coming — breach with a plan.',
      'Right-click to ADS. The SR-04 scope rewards patience.',
    ];
    const el = document.createElement('div');
    el.id = 'loading-screen';
    el.innerHTML = `
      <div class="load-inner">
        <div class="load-mark">X</div>
        <div class="load-title">ARENA <em>X</em></div>
        <div class="load-mode">LOADING · ${modeNames[mode]} · BLACKSITE</div>
        <div class="load-barwrap"><div class="load-fill" id="load-fill"></div></div>
        <div class="load-meta"><span id="load-status">Initializing…</span><span class="load-pct" id="load-pct">0%</span></div>
        <div class="load-ring" id="load-ring"></div>
        <div class="load-tip">${tips[Math.floor(Math.random() * tips.length)]}</div>
        <button class="btn danger hidden" id="load-error-btn" style="margin-top:16px">RETURN TO MENU</button>
      </div>`;
    this.root.appendChild(el);
    const refs = {
      el,
      fill: el.querySelector('#load-fill') as HTMLElement,
      pct: el.querySelector('#load-pct') as HTMLElement,
      status: el.querySelector('#load-status') as HTMLElement,
      errorBtn: el.querySelector('#load-error-btn') as HTMLElement,
    };
    refs.errorBtn.addEventListener('click', () => this.closeGame());
    return refs;
  }

  private setLoadingProgress(refs: { fill: HTMLElement; pct: HTMLElement; status: HTMLElement }, pct: number, label: string): void {
    refs.fill.style.width = `${Math.round(pct)}%`;
    refs.pct.textContent = `${Math.round(pct)}%`;
    if (label) refs.status.textContent = label;
  }

  private hideLoadingScreen(el: HTMLElement): void {
    el.classList.add('fade');
    window.setTimeout(() => el.remove(), 500);
  }

  private launchGame(mode: MatchMode, custom?: Partial<{ roundsToWin: number; maxRounds: number; roundSeconds: number; detonationSeconds: number }>, network?: import('../game/net.js').NetClient, opts?: { ranked?: boolean; spectator?: boolean }): void {
    if (this.activeGame) return;
    const host = document.createElement('div');
    host.style.cssText = 'position:absolute;inset:0;z-index:50;background:#000';
    this.root.appendChild(host);
    this.gameHost = host;
    // Loading screen first: the whole scene builds behind it (staged progress from Game).
    const loading = this.showLoadingScreen(mode);
    const startedAt = performance.now();
    const game = new Game(host, {
      mode,
      settingsData: { ...this.settings },
      operator: this.profile.favoriteOperator,
      primary: this.profile.primaryWeapon,
      secondary: this.profile.secondaryWeapon,
      username: this.profile.username,
      cosmeticColor: this.cosmeticColor(),
      custom,
      network,
      ranked: opts?.ranked,
      spectator: opts?.spectator,
      onLoadProgress: (pct, label) => this.setLoadingProgress(loading, pct, label),
      onSettingsChanged: (s) => { this.settings = { ...s }; saveSettings(this.settings); },
      onMatchEnd: (r) => this.handleMatchEnd(r),
      onExit: () => this.closeGame(),
    });
    this.activeGame = game;
    void game.start().then(async () => {
      // Minimum believable loading time so fast machines still show a readable sequence.
      const wait = Math.max(0, 1300 - (performance.now() - startedAt));
      if (wait > 0) await new Promise((r) => window.setTimeout(r, wait));
      if (this.activeGame !== game) return; // user backed out meanwhile
      this.setLoadingProgress(loading, 100, 'Ready — press DEPLOY');
      this.hideLoadingScreen(loading.el);
    }).catch((err: unknown) => {
      if (this.activeGame !== game) return;
      console.error('[launch] scene load failed:', err);
      this.setLoadingProgress(loading, 100, 'Scene load failed — check the console and try again.');
      loading.errorBtn.classList.remove('hidden');
      const ring = loading.el.querySelector('#load-ring'); ring?.remove();
    });
  }

  private handleMatchEnd(r: MatchResult): void {
    this.lastRoundsFor = r.roundsFor;
    this.career.totalPlaySeconds += r.durationSec;
    this.career.bestKillsInMatch = Math.max(this.career.bestKillsInMatch, r.kills);
    if ((r.mode === 'xcore' || r.mode === 'custom' || r.mode === 'online') && !r.abandoned) {
      this.career.xcoreMatches++;
      if (r.won) this.career.objectivesActivated += Math.min(1, r.objectivesDone);
    }
    if (r.mode === 'elimination') this.career.eliminationKills += r.kills;
    saveCareer(this.career);

    // Rank rules: ONLY Ranked (and online) matches move RR. Classic/custom/elimination
    // record the result without any rank change; practice/training never touch the ladder.
    const displayMode = r.mode === 'xcore' ? (r.ranked ? 'RANKED' : 'CLASSIC') : r.mode.toUpperCase();
    const appliesRR = !r.abandoned && (r.ranked === true || r.mode === 'online');
    if (appliesRR) {
      const rrDelta = applyMatchOutcome(this.profile, {
        won: r.won === true, roundsFor: r.roundsFor, roundsAgainst: r.roundsAgainst,
        playerRounds: Math.max(1, r.roundsFor + r.roundsAgainst), kills: r.kills, deaths: r.deaths,
        headshots: r.headshots, objectivesDone: r.objectivesDone,
      });
      this.career.highestRankRR = Math.max(this.career.highestRankRR, this.profile.rankRR);
      saveCareer(this.career);
      this.pushHistory({
        date: new Date().toLocaleDateString(), mode: displayMode,
        won: r.won, score: `${r.roundsFor}–${r.roundsAgainst}`, kd: `${r.kills}/${r.deaths}`, rrDelta,
      });
    } else if (!r.abandoned && (r.mode === 'xcore' || r.mode === 'custom' || r.mode === 'elimination')) {
      applyUnrankedOutcome(this.profile, {
        won: r.won === true, roundsFor: r.roundsFor, roundsAgainst: r.roundsAgainst,
        playerRounds: Math.max(1, r.roundsFor + r.roundsAgainst), kills: r.kills, deaths: r.deaths,
        headshots: r.headshots, objectivesDone: r.objectivesDone,
      });
      this.pushHistory({
        date: new Date().toLocaleDateString(), mode: displayMode,
        won: r.won, score: `${r.roundsFor}–${r.roundsAgainst}`, kd: `${r.kills}/${r.deaths}`,
      });
    } else {
      // Practice/training still record kills to career totals lightly (no RR)
      if (!r.abandoned) this.pushHistory({ date: new Date().toLocaleDateString(), mode: r.mode.toUpperCase(), won: null, score: `${r.kills} kills`, kd: `${r.kills}/${r.deaths}` });
    }
    if (this.pendingTournament && r.mode === 'xcore' && !r.abandoned) {
      this.processTournamentResult(r.won === true);
    } else {
      this.pendingTournament = false;
    }
  }

  private closeGame(): void {
    this.root.querySelector('#loading-screen')?.remove();
    try { this.activeGame?.dispose(); } catch { /* ignore */ }
    this.activeGame = null;
    this.gameHost?.remove();
    this.gameHost = null;
    this.profile = loadProfile();
    this.career = loadCareer();
    this.settings = loadSettings();
    this.render();
  }
}
