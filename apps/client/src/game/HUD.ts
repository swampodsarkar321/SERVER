import type { BoxCollider } from '@shared/types.js';
import { STATIC_COLLIDERS, MAP, OBJECTIVES } from '@shared/mapConfig.js';
import type { ObjectiveSite } from '@shared/types.js';

/**
 * In-game HUD: crosshair with dynamic spread, vitals, ammo, round/timer/score,
 * team status, kill feed, objective status, ability cooldown, minimap, prompts.
 * All DOM, updated at most every frame with cheap style writes.
 */
export interface TeamMateHudInfo { name: string; alive: boolean; isPlayer: boolean; hpFrac: number; }

export class HUD {
  root: HTMLDivElement;
  private hpValue!: HTMLElement; private hpBar!: HTMLElement; private hpBox!: HTMLElement;
  private armorValue!: HTMLElement; private armorBar!: HTMLElement;
  private ammoValue!: HTMLElement; private weaponNameEl!: HTMLElement;
  private slot1!: HTMLElement; private slot2!: HTMLElement;
  private timerEl!: HTMLElement;
  private scoreAtk!: HTMLElement; private scoreDef!: HTMLElement;
  private roundLabel!: HTMLElement;
  private objStatusEl!: HTMLElement;
  private killfeedEl!: HTMLElement;
  private crosshairEl!: HTMLElement;
  private hitmarkerEl!: HTMLElement; private hitmarkerT = 0;
  private dmgDirEl!: HTMLElement; private dmgDirT = 0;
  private promptEl!: HTMLElement;
  private announceEl!: HTMLElement;
  private announceT = 0;
  private abilityEl!: HTMLElement;
  private teamStatusEl!: HTMLElement;
  private minimap!: HTMLCanvasElement;
  private minimapWrap!: HTMLElement;
  private spectateEl!: HTMLElement;
  private dmgFlashEl!: HTMLElement;
  private lowHpEl!: HTMLElement;
  private toastWrap!: HTMLElement;
  private staticColliders: readonly BoxCollider[] = STATIC_COLLIDERS;
  private mapBounds: { minX: number; maxX: number; minZ: number; maxZ: number } = MAP.bounds;
  private mapWidth: number = MAP.widthX;
  private mapLength: number = MAP.lengthZ;
  private mapObjectives: readonly ObjectiveSite[] = OBJECTIVES;

  constructor(parent: HTMLElement, colliders?: readonly BoxCollider[], bounds?: { minX: number; maxX: number; minZ: number; maxZ: number }, objectives?: readonly ObjectiveSite[]) {
    if (colliders) this.staticColliders = colliders;
    if (objectives) this.mapObjectives = objectives;
    if (bounds) {
      this.mapBounds = bounds;
      this.mapWidth = bounds.maxX - bounds.minX;
      this.mapLength = bounds.maxZ - bounds.minZ;
    }
    this.root = document.createElement('div');
    this.root.id = 'hud';
    this.root.innerHTML = `
      <div id="damageflash"></div><div id="lowhp"></div>
      <div class="crosshair" id="crosshair"><i class="t"></i><i class="b"></i><i class="l"></i><i class="r"></i><i class="dotc"></i></div>
      <div id="hitmarker"><i></i><i></i><i></i><i></i></div>
      <div id="dmgdir"><div class="arc"></div></div>
      <div id="minimapwrap"><div class="lb">TACTICAL // BLACKSITE</div><canvas id="minimap" width="168" height="148"></canvas></div>
      <div class="hud-tl"></div>
      <div class="hud-tc">
        <div class="roundbox">
          <div class="half atk"><div class="lb" id="atk-label">ATK</div><div class="sc" id="score-atk">0</div></div>
          <div class="half"><div class="lb" id="round-label">ROUND 1</div><div class="sc" id="score-mid" style="font-size:15px;padding-top:5px">VS</div></div>
          <div class="half def"><div class="lb" id="def-label">DEF</div><div class="sc" id="score-def">0</div></div>
        </div>
        <div id="roundtimer">1:40</div>
        <div class="objstatus" id="objstatus"></div>
      </div>
      <div class="hud-tr">
        <div class="teamstatus" id="teamstatus"></div>
        <div id="abilitybox"><div class="ab" id="ability-el">ABILITY READY</div></div>
      </div>
      <div id="killfeed"></div>
      <div class="hud-bl">
        <div class="vitals">
          <div class="vital" id="hp-box"><div class="k">INTEGRITY</div><div class="v" id="hp-value">100</div><div class="bar"><i id="hp-bar"></i></div></div>
          <div class="vital"><div class="k">ARMOR</div><div class="v" id="armor-value">50</div><div class="bar"><i id="armor-bar" style="background:#4da3ff"></i></div></div>
        </div>
      </div>
      <div class="hud-br">
        <div class="weaponname" id="weapon-name">AR-01</div>
        <div class="ammo"><span id="ammo-value">30</span><small id="ammo-reserve"> / 120</small></div>
        <div class="swslots"><div class="swslot" id="slot1">1 · PRIMARY</div><div class="swslot" id="slot2">2 · SIDEARM</div></div>
      </div>
      <div id="centerprompt"></div>
      <div id="announce"><div class="big" id="announce-big"></div><div class="sub" id="announce-sub"></div></div>
      <div id="spectatebar" class="hidden"></div>
      <div id="toastwrap"></div>
    `;
    parent.appendChild(this.root);
    const q = <T extends HTMLElement>(sel: string) => this.root.querySelector(sel) as T;
    this.hpValue = q('#hp-value'); this.hpBar = q('#hp-bar'); this.hpBox = q('#hp-box');
    this.armorValue = q('#armor-value'); this.armorBar = q('#armor-bar');
    this.ammoValue = q('#ammo-value'); this.weaponNameEl = q('#weapon-name');
    this.slot1 = q('#slot1'); this.slot2 = q('#slot2');
    this.timerEl = q('#roundtimer');
    this.scoreAtk = q('#score-atk'); this.scoreDef = q('#score-def'); this.roundLabel = q('#round-label');
    this.objStatusEl = q('#objstatus');
    this.killfeedEl = q('#killfeed');
    this.crosshairEl = q('#crosshair'); this.hitmarkerEl = q('#hitmarker'); this.dmgDirEl = q('#dmgdir');
    this.promptEl = q('#centerprompt'); this.announceEl = q('#announce');
    this.abilityEl = q('#ability-el'); this.teamStatusEl = q('#teamstatus');
    this.minimap = q<HTMLCanvasElement>('#minimap'); this.minimapWrap = q('#minimapwrap');
    this.spectateEl = q('#spectatebar'); this.dmgFlashEl = q('#damageflash'); this.lowHpEl = q('#lowhp');
    this.toastWrap = q('#toastwrap');
    // Per-lane labels on minimap frame handled in draw.
  }

  setMinimapVisible(v: boolean): void { this.minimapWrap.style.display = v ? '' : 'none'; }

  setVitals(hp: number, armor: number, mag: number, reserve: number, weaponName: string, slot: 'primary' | 'secondary', reloading: boolean): void {
    this.hpValue.textContent = String(Math.max(0, Math.ceil(hp)));
    this.hpBar.style.width = `${Math.max(0, Math.min(100, hp))}%`;
    this.hpBox.classList.toggle('low', hp <= 30);
    this.armorValue.textContent = String(Math.max(0, Math.ceil(armor)));
    this.armorBar.style.width = `${Math.max(0, Math.min(100, armor * 2))}%`;
    const reserveEl = this.root.querySelector('#ammo-reserve') as HTMLElement;
    this.ammoValue.textContent = String(mag);
    this.ammoValue.style.color = mag === 0 ? '#ff4747' : mag <= 5 ? '#ffb03d' : '#fff';
    reserveEl.textContent = reloading ? '  RELOADING…' : ` / ${reserve}`;
    this.weaponNameEl.textContent = weaponName;
    this.slot1.classList.toggle('on', slot === 'primary');
    this.slot2.classList.toggle('on', slot === 'secondary');
  }

  setRoundInfo(atkScore: number, defScore: number, round: number, timerSeconds: number, phaseLabel: string, playerIsAtk: boolean, overtime: boolean): void {
    this.scoreAtk.textContent = String(atkScore);
    this.scoreDef.textContent = String(defScore);
    this.roundLabel.textContent = overtime ? `OVERTIME · R${round}` : `ROUND ${round}`;
    (this.root.querySelector('#atk-label') as HTMLElement).textContent = playerIsAtk ? 'YOU · ATK' : 'ATK';
    (this.root.querySelector('#def-label') as HTMLElement).textContent = playerIsAtk ? 'DEF' : 'YOU · DEF';
    const t = Math.max(0, Math.ceil(timerSeconds));
    this.timerEl.textContent = phaseLabel ? `${phaseLabel} · ${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}` : `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
    this.timerEl.classList.toggle('urgent', timerSeconds <= 10 && timerSeconds > 0);
  }

  setObjectiveStatus(text: string): void { this.objStatusEl.textContent = text; }

  setTeamStatus(mates: TeamMateHudInfo[]): void {
    this.teamStatusEl.innerHTML = mates.map((m) =>
      `<div class="ts-row"><span>${m.name}</span><div class="ts-pip ${m.isPlayer ? 'you' : m.alive ? '' : 'dead'}"></div><span style="width:26px">${m.alive ? Math.round(m.hpFrac * 100) : 'KIA'}</span></div>`,
    ).join('');
  }

  setAbility(name: string, cooldownFrac: number, ready: boolean): void {
    this.abilityEl.innerHTML = ready
      ? `<b>Q</b> · ${name} — READY<div class="cdbar"><i style="width:100%"></i></div>`
      : `${name} — ${Math.ceil(cooldownFrac)}s<div class="cdbar"><i style="width:${Math.max(0, 100 - cooldownFrac * 2)}%"></i></div>`;
  }

  setPrompt(html: string): void {
    if (this.promptEl.innerHTML !== html) this.promptEl.innerHTML = html;
  }

  setCrosshairSpread(px: number, ads: boolean): void {
    this.crosshairEl.style.opacity = ads ? '0.25' : '1';
    const parts = this.crosshairEl.querySelectorAll('i');
    const gap = 6 + px;
    (parts[0] as HTMLElement).style.top = `${-px}px`;
    (parts[1] as HTMLElement).style.bottom = `${-px}px`;
    (parts[2] as HTMLElement).style.left = `${-px}px`;
    (parts[3] as HTMLElement).style.right = `${-px}px`;
    void gap;
  }

  hitmarker(kill: boolean): void {
    this.hitmarkerT = 0.22;
    this.hitmarkerEl.style.opacity = '1';
    this.hitmarkerEl.classList.toggle('kill', kill);
  }

  damageDirection(fromYawDeg: number, playerYawDeg: number): void {
    // Arc rotated so the red arc sits toward the attacker relative to view.
    const rel = fromYawDeg - playerYawDeg;
    this.dmgDirEl.style.transform = `translate(-50%,-50%) rotate(${rel}deg)`;
    this.dmgDirT = 0.65;
    this.dmgDirEl.style.opacity = '1';
    this.dmgFlashEl.style.opacity = '0.9';
  }

  killfeed(killer: string, victim: string, weapon: string, killerFriendly: boolean): void {
    const el = document.createElement('div');
    el.className = `kf ${killerFriendly ? 'friendly' : ''}`;
    el.innerHTML = `<span class="kil">${killer}</span> <span class="wp">[${weapon}]</span> <span class="vic">${victim}</span>`;
    this.killfeedEl.prepend(el);
    while (this.killfeedEl.children.length > 5) this.killfeedEl.lastChild?.remove();
    window.setTimeout(() => { el.style.transition = 'opacity .6s'; el.style.opacity = '0'; window.setTimeout(() => el.remove(), 650); }, 4200);
  }

  announce(big: string, sub = '', seconds = 2.6): void {
    (this.root.querySelector('#announce-big') as HTMLElement).textContent = big;
    (this.root.querySelector('#announce-sub') as HTMLElement).textContent = sub;
    this.announceEl.style.display = big ? 'block' : 'none';
    this.announceT = seconds;
  }

  spectate(text: string | null): void {
    if (text) { this.spectateEl.textContent = text; this.spectateEl.classList.remove('hidden'); }
    else this.spectateEl.classList.add('hidden');
  }

  toast(text: string, info = false): void {
    const el = document.createElement('div');
    el.className = `toast ${info ? 'info' : ''}`;
    el.textContent = text;
    this.toastWrap.appendChild(el);
    window.setTimeout(() => { el.style.transition = 'opacity .5s'; el.style.opacity = '0'; window.setTimeout(() => el.remove(), 550); }, 2600);
  }

  drawMinimap(opts: {
    playerX: number; playerZ: number; playerYawDeg: number;
    teammates: { x: number; z: number; alive: boolean }[];
    enemiesVisible?: { x: number; z: number }[];   // only sensor pings / recent fire — area-level intel
    sensorPings?: { x: number; z: number; t: number }[];
    objectivePlanted: 'ALPHA' | 'BRAVO' | null;
    showEnemiesExact: boolean;
  }): void {
    if (this.minimapWrap.style.display === 'none') return;
    const g = this.minimap.getContext('2d');
    if (!g) return;
    const W = this.minimap.width, H = this.minimap.height;
    const sx = (x: number) => ((x - this.mapBounds.minX) / this.mapWidth) * W;
    const sz = (z: number) => ((z - this.mapBounds.minZ) / this.mapLength) * H;
    g.clearRect(0, 0, W, H);
    g.fillStyle = 'rgba(16,20,25,0.9)'; g.fillRect(0, 0, W, H);
    // walls
    g.fillStyle = '#3d4652';
    for (const c of this.staticColliders) {
      if (c.y1 < 2.2) continue; // low cover not drawn as wall
      g.fillRect(sx(c.x - c.w / 2), sz(c.z - c.d / 2), (c.w / this.mapWidth) * W, (c.d / this.mapLength) * H);
    }
    // objectives
    for (const o of this.mapObjectives) {
      const planted = opts.objectivePlanted === o.id;
      g.fillStyle = planted ? '#ff2222' : '#ff7a1a';
      g.beginPath(); g.arc(sx(o.x), sz(o.z), planted ? 5 : 3.5, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#ffd9b0'; g.font = 'bold 8px monospace'; g.textAlign = 'center';
      g.fillText(o.id === 'ALPHA' ? 'A' : 'B', sx(o.x), sz(o.z) - 6);
    }
    // sensor pings (area blips only)
    for (const p of opts.sensorPings ?? []) {
      g.strokeStyle = `rgba(57,217,138,${Math.max(0, p.t)})`;
      g.lineWidth = 2;
      g.beginPath(); g.arc(sx(p.x), sz(p.z), 6 + (1 - p.t) * 8, 0, Math.PI * 2); g.stroke();
    }
    // teammates
    for (const t of opts.teammates) {
      if (!t.alive) continue;
      g.fillStyle = '#8fc2ff';
      g.beginPath(); g.arc(sx(t.x), sz(t.z), 2.6, 0, Math.PI * 2); g.fill();
    }
    // enemies only when intel allows (recently fired within earshot / in sensor zone centre)
    for (const e of opts.enemiesVisible ?? []) {
      g.fillStyle = '#ff5a4d';
      g.beginPath(); g.arc(sx(e.x), sz(e.z), 2.6, 0, Math.PI * 2); g.fill();
    }
    // player arrow
    const px = sx(opts.playerX), py = sz(opts.playerZ);
    const a = (opts.playerYawDeg * Math.PI) / 180;
    g.save(); g.translate(px, py); g.rotate(a + Math.PI / 2);
    g.fillStyle = '#ffb03d';
    g.beginPath(); g.moveTo(0, -5); g.lineTo(3.6, 4); g.lineTo(-3.6, 4); g.closePath(); g.fill();
    g.restore();
    g.strokeStyle = 'rgba(255,255,255,.14)'; g.strokeRect(0.5, 0.5, W - 1, H - 1);
  }

  update(dt: number): void {
    if (this.hitmarkerT > 0) {
      this.hitmarkerT -= dt;
      if (this.hitmarkerT <= 0) this.hitmarkerEl.style.opacity = '0';
    }
    if (this.dmgDirT > 0) {
      this.dmgDirT -= dt;
      this.dmgDirEl.style.opacity = String(Math.max(0, Math.min(1, this.dmgDirT * 1.6)));
      this.dmgFlashEl.style.opacity = String(Math.max(0, this.dmgDirT * 1.3));
      if (this.dmgDirT <= 0) { this.dmgDirEl.style.opacity = '0'; this.dmgFlashEl.style.opacity = '0'; }
    }
    if (this.announceT > 0) {
      this.announceT -= dt;
      if (this.announceT <= 0) this.announceEl.style.display = 'none';
    }
  }

  setLowHp(frac: number): void {
    this.lowHpEl.style.opacity = frac > 0 && frac <= 0.3 ? String(0.6 + Math.sin(performance.now() / 180) * 0.3) : '0';
  }

  dispose(): void { this.root.remove(); }
}
