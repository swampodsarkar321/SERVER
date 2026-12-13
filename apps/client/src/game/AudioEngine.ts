/**
 * Procedural audio via WebAudio — no asset files required.
 * Weapon reports, footsteps, objectives and UI all synthesise from noise/oscillators
 * so the game is fully playable offline and ships without large media packages.
 */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private noiseBuf: AudioBuffer | null = null;
  private ambientStarted = false;
  volume = 0.8;

  ensure(): void {
    if (this.ctx) { if (this.ctx.state === 'suspended') void this.ctx.resume(); return; }
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    this.ctx = new AC();
    this.master = this.ctx.createGain();
    this.master.gain.value = this.volume;
    this.master.connect(this.ctx.destination);
    const len = this.ctx.sampleRate * 2;
    this.noiseBuf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const data = this.noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  }

  setVolume(v: number): void {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.master && this.ctx) this.master.gain.setValueAtTime(this.volume, this.ctx.currentTime);
  }

  private noise(dur: number, filterFreq: number, gain: number, type: BiquadFilterType = 'lowpass', when = 0, sweepTo?: number): void {
    if (!this.ctx || !this.master || !this.noiseBuf) return;
    const t0 = this.ctx.currentTime + when;
    const src = this.ctx.createBufferSource(); src.buffer = this.noiseBuf; src.loop = true;
    const f = this.ctx.createBiquadFilter(); f.type = type; f.frequency.setValueAtTime(filterFreq, t0);
    if (sweepTo) f.frequency.exponentialRampToValueAtTime(sweepTo, t0 + dur);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(gain, t0);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(f).connect(g).connect(this.master);
    src.start(t0); src.stop(t0 + dur + 0.05);
  }

  private tone(freq: number, dur: number, gain: number, type: OscillatorType = 'sine', when = 0, sweepTo?: number): void {
    if (!this.ctx || !this.master) return;
    const t0 = this.ctx.currentTime + when;
    const o = this.ctx.createOscillator(); o.type = type; o.frequency.setValueAtTime(freq, t0);
    if (sweepTo) o.frequency.exponentialRampToValueAtTime(Math.max(1, sweepTo), t0 + dur);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(gain, t0);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g).connect(this.master);
    o.start(t0); o.stop(t0 + dur + 0.05);
  }

  /** Distance-attenuated shot for remote players/bots (gain scales 1 -> 0.08). */
  shoot(profile: 'rifle' | 'smg' | 'dmr' | 'sniper' | 'shotgun' | 'pistol', distance = 0, local = false): void {
    if (!this.ctx) return;
    const att = local ? 1 : Math.max(0.07, 1 / (1 + distance * 0.09));
    switch (profile) {
      case 'rifle':
        this.noise(0.13, 4200, 0.5 * att, 'lowpass', 0, 500); this.tone(150, 0.09, 0.35 * att, 'triangle', 0, 60); break;
      case 'smg':
        this.noise(0.09, 5000, 0.4 * att, 'lowpass', 0, 700); this.tone(170, 0.06, 0.28 * att, 'triangle', 0, 80); break;
      case 'dmr':
        this.noise(0.2, 3500, 0.55 * att, 'lowpass', 0, 400); this.tone(120, 0.14, 0.4 * att, 'triangle', 0, 50); break;
      case 'sniper':
        this.noise(0.42, 2800, 0.7 * att, 'lowpass', 0, 200); this.tone(95, 0.3, 0.5 * att, 'triangle', 0, 35);
        this.noise(0.1, 6000, 0.25 * att, 'highpass', 0.05); break;
      case 'shotgun':
        this.noise(0.3, 2400, 0.65 * att, 'lowpass', 0, 250); this.tone(110, 0.2, 0.45 * att, 'triangle', 0, 45); break;
      case 'pistol':
        this.noise(0.1, 4600, 0.42 * att, 'lowpass', 0, 600); this.tone(180, 0.07, 0.3 * att, 'triangle', 0, 80); break;
    }
  }

  dryFire(): void { this.tone(900, 0.04, 0.12, 'square'); this.noise(0.03, 4000, 0.1, 'highpass'); }

  reload(): void {
    this.noise(0.06, 3000, 0.16, 'bandpass');           // mag out
    this.noise(0.06, 2200, 0.2, 'bandpass', 0.28);      // mag in
    this.noise(0.08, 3400, 0.24, 'bandpass', 0.55);     // charge
    this.tone(300, 0.05, 0.12, 'square', 0.58);
  }

  footstep(running: boolean, crouched: boolean): void {
    const g = crouched ? 0.035 : running ? 0.13 : 0.075;
    this.noise(0.07, 500 + Math.random() * 250, g, 'lowpass');
    if (running) this.noise(0.05, 1200, 0.04, 'bandpass');
  }

  jump(): void { this.noise(0.1, 700, 0.07, 'lowpass'); }
  land(): void { this.noise(0.12, 400, 0.16, 'lowpass'); }
  hitmarker(kill = false): void { this.tone(kill ? 1400 : 1100, 0.06, 0.16, 'square'); if (kill) this.tone(700, 0.12, 0.18, 'square', 0.05); }
  hurt(): void { this.tone(140, 0.12, 0.22, 'sawtooth', 0, 70); this.noise(0.1, 900, 0.12, 'lowpass'); }
  killConfirm(): void { this.tone(880, 0.09, 0.18, 'triangle'); this.tone(1320, 0.14, 0.18, 'triangle', 0.07); }

  interact(): void { this.tone(660, 0.07, 0.14, 'sine'); this.tone(990, 0.1, 0.12, 'sine', 0.06); }
  denied(): void { this.tone(180, 0.16, 0.18, 'square'); }
  doorServo(): void { this.tone(90, 0.7, 0.09, 'sawtooth', 0, 160); this.noise(0.65, 800, 0.06, 'bandpass', 0, 300); }
  explosion(): void { this.noise(0.9, 900, 0.8, 'lowpass', 0, 120); this.tone(60, 0.8, 0.6, 'sine', 0, 30); }
  sensorPing(): void { this.tone(1560, 0.1, 0.14, 'sine'); this.tone(1560, 0.1, 0.1, 'sine', 0.16); }
  ability(): void { this.tone(440, 0.12, 0.16, 'triangle', 0, 880); this.noise(0.15, 2500, 0.08, 'highpass'); }
  barrierDeploy(): void { this.tone(220, 0.25, 0.16, 'sawtooth', 0, 440); this.noise(0.3, 1800, 0.1, 'bandpass'); }
  plantBeep(final = false): void { this.tone(final ? 1760 : 1180, final ? 0.22 : 0.09, 0.2, 'square'); }
  roundStart(): void { this.tone(392, 0.18, 0.2, 'triangle'); this.tone(392, 0.18, 0.2, 'triangle', 0.22); this.tone(587, 0.4, 0.22, 'triangle', 0.44); }
  roundWin(): void { [523, 659, 784, 1046].forEach((f, i) => this.tone(f, 0.3, 0.18, 'triangle', i * 0.13)); }
  roundLose(): void { [392, 330, 262, 196].forEach((f, i) => this.tone(f, 0.3, 0.16, 'triangle', i * 0.14)); }
  countdownTick(): void { this.tone(1000, 0.05, 0.1, 'square'); }
  uiClick(): void { this.tone(800, 0.04, 0.08, 'sine'); this.noise(0.03, 3000, 0.05, 'highpass'); }
  uiConfirm(): void { this.tone(880, 0.08, 0.12, 'sine'); this.tone(1174, 0.12, 0.12, 'sine', 0.06); }
  matchEnd(win: boolean): void { win ? this.roundWin() : this.roundLose(); }

  startAmbient(): void {
    if (!this.ctx || !this.master || this.ambientStarted || !this.noiseBuf) return;
    this.ambientStarted = true;
    const src = this.ctx.createBufferSource(); src.buffer = this.noiseBuf; src.loop = true;
    const f = this.ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 220;
    const g = this.ctx.createGain(); g.gain.value = 0.035;
    src.connect(f).connect(g).connect(this.master); src.start();
    const hum = this.ctx.createOscillator(); hum.type = 'sine'; hum.frequency.value = 55;
    const hg = this.ctx.createGain(); hg.gain.value = 0.018;
    hum.connect(hg).connect(this.master); hum.start();
  }
}
