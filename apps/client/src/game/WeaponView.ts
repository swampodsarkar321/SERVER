import * as THREE from 'three';
import type { WeaponId } from '@shared/types.js';
import { WEAPONS } from '@shared/weapons.js';

let metalCache: THREE.CanvasTexture | null = null;
/** Brushed/worn metal micro bump for viewmodel receivers (shared, created once). */
function metalTexture(): THREE.CanvasTexture {
  if (metalCache) return metalCache;
  const c = document.createElement('canvas'); c.width = 256; c.height = 256;
  const g = c.getContext('2d')!;
  g.fillStyle = '#808080'; g.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 900; i++) {
    const y = Math.random() * 256;
    g.strokeStyle = Math.random() > 0.5 ? `rgba(255,255,255,${0.04 + Math.random() * 0.1})` : `rgba(0,0,0,${0.05 + Math.random() * 0.12})`;
    g.beginPath(); g.moveTo(Math.random() * 80, y); g.lineTo(120 + Math.random() * 136, y + (Math.random() - 0.5) * 3); g.stroke();
  }
  for (let i = 0; i < 40; i++) {
    g.strokeStyle = `rgba(230,235,240,${0.12 + Math.random() * 0.2})`;
    const x = Math.random() * 256, y = Math.random() * 256;
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + (Math.random() - 0.5) * 40, y + (Math.random() - 0.5) * 8); g.stroke();
  }
  metalCache = new THREE.CanvasTexture(c);
  metalCache.wrapS = metalCache.wrapT = THREE.RepeatWrapping;
  return metalCache;
}

/**
 * First-person weapon viewmodels, assembled procedurally per weapon class.
 * Cosmetic tint (store) changes only accent colour — never stats.
 */
export class WeaponView {
  group = new THREE.Group();
  muzzle = new THREE.Object3D();
  private models = new Map<WeaponId, THREE.Group>();
  private active: WeaponId = 'AR-01';
  private accentMats: THREE.MeshStandardMaterial[] = [];
  private flashMat!: THREE.MeshBasicMaterial;
  private flash!: THREE.Mesh;
  private flashLight!: THREE.PointLight;
  private flashT = 0;

  /** Last ADS 0..1 blend */
  adsBlend = 0;

  constructor() {
    const ids: WeaponId[] = ['AR-01', 'SMG-02', 'DMR-03', 'SR-04', 'SG-05', 'P-01'];
    for (const id of ids) {
      const m = this.buildModel(id);
      m.visible = false;
      this.models.set(id, m);
      this.group.add(m);
    }
    // Muzzle flash quad + light (shared, repositioned to active muzzle)
    this.flashMat = new THREE.MeshBasicMaterial({ color: 0xffc46b, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
    this.flash = new THREE.Mesh(new THREE.PlaneGeometry(0.34, 0.34), this.flashMat);
    this.flashLight = new THREE.PointLight(0xffa640, 0, 9, 2);
    this.group.add(this.flash, this.flashLight);
    this.setWeapon('AR-01');
    this.group.position.set(0.24, -0.235, -0.5);
    this.group.traverse((o) => { o.frustumCulled = false; });
  }

  setCosmetic(colorHex: number): void {
    for (const m of this.accentMats) m.color.setHex(colorHex);
  }

  setWeapon(id: WeaponId): void {
    this.active = id;
    for (const [wid, model] of this.models) model.visible = wid === id;
    const model = this.models.get(id)!;
    // Place shared flash at this weapon's muzzle (local model space, group space = model space)
    const mz = this.muzzleLocal(id);
    this.muzzle.position.copy(mz);
    this.flash.position.copy(mz);
    this.flash.position.z -= 0.12;
    this.flashLight.position.copy(mz);
    void model;
  }

  get weaponId(): WeaponId { return this.active; }

  private muzzleLocal(id: WeaponId): THREE.Vector3 {
    switch (id) {
      case 'SR-04': return new THREE.Vector3(0, 0.055, -1.25);
      case 'DMR-03': return new THREE.Vector3(0, 0.05, -1.12);
      case 'AR-01': return new THREE.Vector3(0, 0.045, -0.98);
      case 'SG-05': return new THREE.Vector3(0, 0.03, -0.95);
      case 'SMG-02': return new THREE.Vector3(0, 0.04, -0.82);
      case 'P-01': return new THREE.Vector3(0, 0.045, -0.52);
    }
    return new THREE.Vector3(0, 0.04, -0.8);
  }

  /** World-space muzzle position for tracers (camera-space group must be added to camera). */
  muzzleWorld(out: THREE.Vector3): THREE.Vector3 {
    return this.muzzle.getWorldPosition(out);
  }

  fireFlash(): void {
    this.flashT = 0.055;
    this.flashMat.opacity = 0.95;
    this.flash.rotation.z = Math.random() * Math.PI;
    const s = this.active === 'SR-04' ? 1.9 : this.active === 'SG-05' ? 1.6 : 1;
    this.flash.scale.setScalar(s * (0.8 + Math.random() * 0.5));
    this.flashLight.intensity = 9;
  }

  /**
   * Per-frame viewmodel animation: idle sway, walk bob, ADS blend to centre,
   * recoil kick recovery, reload dip/tilt.
   */
  update(dt: number, opts: {
    ads: boolean; moving: boolean; sprinting: boolean; grounded: boolean;
    reloading: boolean; reloadT: number; recoilKick: number; time: number; bobEnabled: boolean;
  }): void {
    const targetAds = opts.ads && !opts.sprinting ? 1 : 0;
    this.adsBlend += (targetAds - this.adsBlend) * Math.min(1, dt * 11);

    const bobAmp = (opts.bobEnabled && opts.moving && opts.grounded && this.adsBlend < 0.4) ? (opts.sprinting ? 0.028 : 0.016) : 0;
    const bobY = Math.sin(opts.time * (opts.sprinting ? 10.5 : 7.5)) * bobAmp;
    const bobX = Math.cos(opts.time * (opts.sprinting ? 5.2 : 3.8)) * bobAmp * 0.6;

    const hipPos = new THREE.Vector3(0.24 + bobX, -0.235 + bobY, -0.5);
    const adsPos = new THREE.Vector3(0, -0.148, -0.42);
    const pos = hipPos.lerp(adsPos, this.adsBlend);

    let reloadPitch = 0, reloadDip = 0, reloadRoll = 0;
    if (opts.reloading) {
      const t = opts.reloadT; // 0..1
      const dipCurve = Math.sin(Math.min(1, t) * Math.PI);
      reloadPitch = dipCurve * 0.55;
      reloadDip = dipCurve * 0.09;
      reloadRoll = dipCurve * 0.18;
    }
    const kick = opts.recoilKick;
    this.group.position.set(pos.x, pos.y - reloadDip + kick * 0.012, pos.z + kick * 0.045);
    this.group.rotation.set(
      reloadPitch + kick * 0.045 + (1 - this.adsBlend) * bobY * 0.35,
      (1 - this.adsBlend) * -0.02,
      reloadRoll,
    );

    if (this.flashT > 0) {
      this.flashT -= dt;
      if (this.flashT <= 0) { this.flashMat.opacity = 0; this.flashLight.intensity = 0; }
    }
    void WEAPONS;
  }

  private buildModel(id: WeaponId): THREE.Group {
    const g = new THREE.Group();
    const bodyMat = new THREE.MeshStandardMaterial({ color: 0x2e333a, roughness: 0.42, metalness: 0.88, bumpMap: metalTexture(), bumpScale: 0.008, envMapIntensity: 0.85 });
    const darkMat = new THREE.MeshStandardMaterial({ color: 0x1b1e23, roughness: 0.58, metalness: 0.72, bumpMap: metalTexture(), bumpScale: 0.008, envMapIntensity: 0.6 });
    const accentMat = new THREE.MeshStandardMaterial({ color: 0xff7a1a, roughness: 0.5, metalness: 0.4, emissive: 0x903d00, emissiveIntensity: 0.35 });
    this.accentMats.push(accentMat);
    const box = (w: number, h: number, d: number, x: number, y: number, z: number, mat: THREE.Material = bodyMat) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
      m.position.set(x, y, z); g.add(m); return m;
    };
    const cyl = (r: number, len: number, x: number, y: number, z: number, mat: THREE.Material = darkMat, axisZ = true) => {
      const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 14), mat);
      if (axisZ) m.rotation.x = Math.PI / 2;
      m.position.set(x, y, z); g.add(m); return m;
    };

    switch (id) {
      case 'AR-01': {
        box(0.075, 0.11, 0.62, 0, 0, -0.08);                 // receiver
        box(0.06, 0.09, 0.34, 0, -0.01, -0.52);              // handguard
        cyl(0.021, 0.34, 0, 0.01, -0.82);                    // barrel
        cyl(0.032, 0.09, 0, 0.01, -0.97, darkMat);           // muzzle brake
        box(0.055, 0.16, 0.09, 0, -0.13, -0.18).rotation.x = 0.22; // curved-ish mag
        box(0.05, 0.07, 0.2, 0, -0.015, 0.3);                // stock
        box(0.045, 0.09, 0.06, 0, -0.1, 0.08).rotation.x = -0.3;   // grip
        box(0.09, 0.03, 0.16, 0, 0.085, -0.1, accentMat);    // carry accents
        // red-dot sight
        box(0.03, 0.07, 0.03, 0, 0.1, -0.12, darkMat);
        const dot = new THREE.Mesh(new THREE.CircleGeometry(0.004, 8), new THREE.MeshBasicMaterial({ color: 0xff4030 }));
        dot.position.set(0, 0.148, -0.135); dot.rotation.y = Math.PI; g.add(dot);
        box(0.02, 0.035, 0.02, 0, 0.085, -0.66, darkMat);    // front post
        break;
      }
      case 'SMG-02': {
        box(0.07, 0.1, 0.45, 0, 0, -0.05);
        cyl(0.026, 0.3, 0, 0.01, -0.42, darkMat);            // shrouded barrel
        cyl(0.034, 0.08, 0, 0.01, -0.56, darkMat);
        box(0.05, 0.2, 0.07, 0, -0.15, -0.1, darkMat).rotation.x = 0.12; // long mag
        box(0.04, 0.08, 0.16, 0, -0.01, 0.24);
        box(0.045, 0.09, 0.06, 0, -0.1, 0.05).rotation.x = -0.3;
        box(0.085, 0.025, 0.14, 0, 0.075, -0.06, accentMat);
        box(0.028, 0.06, 0.028, 0, 0.09, -0.1, darkMat);
        break;
      }
      case 'DMR-03': {
        box(0.07, 0.1, 0.7, 0, 0, -0.14);
        cyl(0.019, 0.5, 0, 0.015, -0.72);
        cyl(0.028, 0.11, 0, 0.015, -1.0, darkMat);
        box(0.05, 0.14, 0.08, 0, -0.12, -0.22).rotation.x = 0.18;
        box(0.05, 0.08, 0.26, 0, -0.02, 0.34);
        box(0.045, 0.09, 0.06, 0, -0.1, 0.05).rotation.x = -0.3;
        // scope
        cyl(0.032, 0.2, 0, 0.115, -0.12, darkMat);
        cyl(0.038, 0.03, 0, 0.115, -0.23, darkMat);
        box(0.08, 0.02, 0.12, 0, 0.06, -0.35, accentMat);
        break;
      }
      case 'SR-04': {
        box(0.075, 0.11, 0.78, 0, 0, -0.2);
        cyl(0.017, 0.62, 0, 0.02, -0.88);
        cyl(0.026, 0.13, 0, 0.02, -1.22, darkMat);
        box(0.05, 0.1, 0.09, 0, -0.11, -0.24).rotation.x = 0.15;
        box(0.055, 0.09, 0.34, 0, -0.03, 0.36);              // skeleton stock hint
        box(0.045, 0.1, 0.06, 0, -0.11, 0.02).rotation.x = -0.32;
        // bipod
        const legL = box(0.018, 0.2, 0.018, -0.07, -0.13, -0.78, darkMat); legL.rotation.z = 0.5;
        const legR = box(0.018, 0.2, 0.018, 0.07, -0.13, -0.78, darkMat); legR.rotation.z = -0.5;
        // big scope
        cyl(0.04, 0.3, 0, 0.135, -0.1, darkMat);
        cyl(0.048, 0.04, 0, 0.135, -0.26, darkMat);
        cyl(0.045, 0.04, 0, 0.135, 0.05, accentMat);
        box(0.085, 0.02, 0.16, 0, 0.07, -0.45, accentMat);
        break;
      }
      case 'SG-05': {
        box(0.08, 0.1, 0.55, 0, 0, -0.1);
        cyl(0.03, 0.42, 0, 0.02, -0.58, darkMat);            // barrel
        cyl(0.028, 0.36, 0, -0.025, -0.52, darkMat);         // tube mag under barrel
        box(0.07, 0.09, 0.16, 0, -0.01, -0.42, accentMat);   // pump grip accent block
        box(0.05, 0.08, 0.24, 0, -0.04, 0.28);
        box(0.045, 0.1, 0.06, 0, -0.11, 0.06).rotation.x = -0.3;
        box(0.02, 0.04, 0.02, 0, 0.075, -0.74, darkMat);
        break;
      }
      case 'P-01': {
        box(0.055, 0.075, 0.24, 0, 0.01, -0.08, darkMat);    // slide
        box(0.05, 0.06, 0.2, 0, -0.045, -0.07, bodyMat);     // frame
        box(0.048, 0.13, 0.075, 0, -0.13, 0.02, darkMat).rotation.x = 0.18; // grip
        box(0.056, 0.02, 0.05, 0, 0.055, -0.18, accentMat);
        box(0.014, 0.03, 0.014, 0, 0.065, -0.19, darkMat);   // front sight
        cyl(0.016, 0.05, 0, 0.005, -0.21, darkMat);          // muzzle
        break;
      }
    }
    // Hands hint: simple gloved block under grip for rifles
    if (id !== 'P-01') {
      const glove = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.07, 0.11), new THREE.MeshStandardMaterial({ color: 0x3a352c, roughness: 0.9 }));
      glove.position.set(0, -0.1, -0.16); glove.rotation.x = -0.3; g.add(glove);
    }
    g.traverse((o) => { o.frustumCulled = false; });
    return g;
  }
}
