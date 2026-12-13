import * as THREE from 'three';

/**
 * Procedural soldier model (bots, teammates, enemies, training dummies).
 * Built from grouped primitives with pivots so walk cycle, crouch, aim and death
 * animate convincingly without external model/animation assets.
 */
export type SoldierKind = 'ATK' | 'DEF' | 'DUMMY';

let fabricCache: THREE.CanvasTexture | null = null;
/** Woven-fabric micro bump (shared by all soldier materials — created once). */
function fabricTexture(): THREE.CanvasTexture {
  if (fabricCache) return fabricCache;
  const c = document.createElement('canvas'); c.width = 128; c.height = 128;
  const g = c.getContext('2d')!;
  g.fillStyle = '#7a7a7a'; g.fillRect(0, 0, 128, 128);
  for (let y = 0; y < 128; y += 3) {
    g.fillStyle = y % 6 === 0 ? 'rgba(255,255,255,.16)' : 'rgba(0,0,0,.16)';
    g.fillRect(0, y, 128, 1);
  }
  for (let x = 0; x < 128; x += 3) {
    g.fillStyle = x % 6 === 0 ? 'rgba(0,0,0,.12)' : 'rgba(255,255,255,.1)';
    g.fillRect(x, 0, 1, 128);
  }
  for (let i = 0; i < 500; i++) {
    g.fillStyle = Math.random() > 0.5 ? 'rgba(255,255,255,.12)' : 'rgba(0,0,0,.12)';
    g.fillRect(Math.random() * 128, Math.random() * 128, 2, 1);
  }
  fabricCache = new THREE.CanvasTexture(c);
  fabricCache.wrapS = fabricCache.wrapT = THREE.RepeatWrapping;
  fabricCache.repeat.set(3, 3);
  return fabricCache;
}

function makeLabel(text: string, color: string): THREE.Sprite {
  const c = document.createElement('canvas'); c.width = 256; c.height = 56;
  const g = c.getContext('2d')!;
  g.font = 'bold 30px Arial'; g.textAlign = 'center';
  g.shadowColor = 'rgba(0,0,0,.9)'; g.shadowBlur = 6;
  g.fillStyle = color; g.fillText(text, 128, 38);
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
  const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
  spr.scale.set(1.7, 0.37, 1);
  return spr;
}

export class SoldierModel {
  group = new THREE.Group();
  muzzle = new THREE.Object3D();
  private legL!: THREE.Group; private legR!: THREE.Group;
  private armL!: THREE.Group; private armR!: THREE.Group;
  private torsoGrp!: THREE.Group;
  private gunGrp!: THREE.Group;
  private hpFg!: THREE.Sprite;
  private walkPhase = 0;
  private deathT = -1;
  private crouchBlend = 0;
  readonly kind: SoldierKind;

  constructor(kind: SoldierKind, name: string, tint = 0xff7a1a) {
    this.kind = kind;
    const isDummy = kind === 'DUMMY';
    const accent = kind === 'ATK' ? 0xff7a1a : kind === 'DEF' ? 0x4da3ff : 0xffb03d;
    const suit = isDummy ? 0x8a5a20 : kind === 'ATK' ? 0x35383d : 0x2e363f;
    const mat = (color: number, rough = 0.8, metal = 0.15) => new THREE.MeshStandardMaterial({
      color, roughness: rough, metalness: metal, bumpMap: fabricTexture(), bumpScale: 0.015, envMapIntensity: 0.45,
      transparent: isDummy, opacity: isDummy ? 0.92 : 1,
      emissive: isDummy ? 0xcc6a00 : 0x000000, emissiveIntensity: isDummy ? 0.3 : 0,
    });
    const accentMat = new THREE.MeshStandardMaterial({ color: accent, roughness: 0.5, metalness: 0.3, emissive: accent, emissiveIntensity: 0.22, transparent: isDummy, opacity: 0.95 });

    const box = (parent: THREE.Object3D, w: number, h: number, d: number, x: number, y: number, z: number, m: THREE.Material) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
      mesh.position.set(x, y, z); mesh.castShadow = !isDummy; parent.add(mesh); return mesh;
    };

    this.torsoGrp = new THREE.Group(); this.torsoGrp.position.y = 0.98; this.group.add(this.torsoGrp);
    // torso + vest + pouches
    box(this.torsoGrp, 0.52, 0.62, 0.3, 0, 0.28, 0, mat(suit));
    box(this.torsoGrp, 0.56, 0.4, 0.36, 0, 0.3, 0, mat(0x23262b, 0.7));       // plate carrier
    box(this.torsoGrp, 0.58, 0.09, 0.38, 0, 0.52, 0, accentMat);                  // team chest stripe
    box(this.torsoGrp, 0.16, 0.2, 0.1, -0.14, 0.05, 0.2, mat(suit));              // mag pouches
    box(this.torsoGrp, 0.16, 0.2, 0.1, 0.14, 0.05, 0.2, mat(suit));
    box(this.torsoGrp, 0.3, 0.18, 0.12, 0, 0.02, -0.2, mat(0x23262b));            // backpack
    // head + helmet + visor
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.17, 14, 12), mat(0xb08a68, 0.65));
    head.position.y = 0.78; head.castShadow = true; this.torsoGrp.add(head);
    const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.205, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.55), mat(suit, 0.55, 0.3));
    helmet.position.y = 0.8; this.torsoGrp.add(helmet);
    box(this.torsoGrp, 0.26, 0.09, 0.06, 0, 0.76, 0.15, new THREE.MeshStandardMaterial({ color: accent, emissive: accent, emissiveIntensity: 0.9, roughness: 0.2, metalness: 0.4 })); // visor glow
    box(this.torsoGrp, 0.1, 0.12, 0.1, 0, 0.62, 0.16, mat(0x8a6a4e, 0.7));        // lower face cover hint

    // arms (shoulder pivots)
    const limb = (w: number, len: number, m: THREE.Material) => {
      const piv = new THREE.Group();
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, len, w), m);
      mesh.position.y = -len / 2; mesh.castShadow = true; piv.add(mesh);
      return piv;
    };
    this.armL = limb(0.15, 0.62, mat(suit)); this.armL.position.set(-0.34, 0.5, 0); this.torsoGrp.add(this.armL);
    this.armR = limb(0.15, 0.62, mat(suit)); this.armR.position.set(0.34, 0.5, 0); this.torsoGrp.add(this.armR);
    box(this.armL, 0.17, 0.16, 0.17, 0, -0.6, 0, mat(0x1c1e22));                  // gloves
    box(this.armR, 0.17, 0.16, 0.17, 0, -0.6, 0, mat(0x1c1e22));

    // legs (hip pivots at pelvis)
    this.legL = limb(0.19, 0.95, mat(suit, 0.85)); this.legL.position.set(-0.15, 0.98, 0); this.group.add(this.legL);
    this.legR = limb(0.19, 0.95, mat(suit, 0.85)); this.legR.position.set(0.15, 0.98, 0); this.group.add(this.legR);
    box(this.legL, 0.2, 0.12, 0.3, 0, -0.95, 0.05, mat(0x1c1e22));                // boots
    box(this.legR, 0.2, 0.12, 0.3, 0, -0.95, 0.05, mat(0x1c1e22));
    box(this.group, 0.5, 0.22, 0.3, 0, 1.0, 0, mat(suit));                        // pelvis

    // weapon in right hand (soldier carries rifle across body)
    this.gunGrp = new THREE.Group();
    const gunMat = mat(0x22262c, 0.4, 0.7);
    const gbox = (w: number, h: number, d: number, x: number, y: number, z: number, m: THREE.Material = gunMat) => box(this.gunGrp, w, h, d, x, y, z, m);
    gbox(0.07, 0.11, 0.72, 0, 0, -0.18);
    gbox(0.05, 0.15, 0.08, 0, -0.12, -0.05);
    gbox(0.05, 0.07, 0.22, 0, -0.02, 0.28);
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.3, 8), gunMat);
    barrel.rotation.x = Math.PI / 2; barrel.position.set(0, 0.015, -0.66); this.gunGrp.add(barrel);
    gbox(0.09, 0.025, 0.18, 0, 0.08, 0.02, accentMat);
    this.gunGrp.position.set(0.16, 0.42, 0.34); // relative to torsoGrp
    this.gunGrp.rotation.y = Math.PI; // barrel local -Z now points along model forward (+Z)
    this.gunGrp.rotation.order = 'YXZ';
    this.torsoGrp.add(this.gunGrp);
    this.muzzle.position.set(0, 0.015, -0.85);
    this.gunGrp.add(this.muzzle);
    if (isDummy) {
      // target rings on chest
      for (const [r, col] of [[0.13, 0xff5533], [0.09, 0xffdd55], [0.045, 0xff2222]] as [number, number][]) {
        const ring = new THREE.Mesh(new THREE.TorusGeometry(r, 0.016, 6, 24), new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 1.4 }));
        ring.position.set(0, 0.3, 0.21); this.torsoGrp.add(ring);
      }
      this.gunGrp.visible = false;
    }

    // name + health bar
    const label = makeLabel(name, isDummy ? '#ffb03d' : kind === 'ATK' ? '#ffb27a' : '#9fd0ff');
    label.position.y = 2.28; this.torsoGrp.add(label);
    const hpBg = new THREE.Sprite(new THREE.SpriteMaterial({ color: 0x11151a, transparent: true, opacity: 0.85, depthWrite: false }));
    hpBg.scale.set(0.92, 0.09, 1); hpBg.position.y = 2.05; this.torsoGrp.add(hpBg);
    this.hpFg = new THREE.Sprite(new THREE.SpriteMaterial({ color: accent, transparent: true, opacity: 0.95, depthWrite: false }));
    this.hpFg.center.set(0, 0.5);
    this.hpFg.scale.set(0.88, 0.055, 1);
    this.hpFg.position.set(-0.44, 2.05, 0.01);
    this.torsoGrp.add(this.hpFg);
    void tint;
  }

  setHealthFrac(f: number): void {
    this.hpFg.scale.x = Math.max(0.001, 0.88 * Math.max(0, Math.min(1, f)));
    this.hpFg.visible = f > 0;
  }

  /** Reset pose (respawn). */
  revive(): void {
    this.deathT = -1;
    this.group.rotation.set(0, this.group.rotation.y, 0);
    this.group.position.y = 0;
    this.setHealthFrac(1);
  }

  kill(): void { if (this.deathT < 0) this.deathT = 0; }

  /**
   * Animate: walk cycle from horizontal speed, crouch blend, aim pitch.
   * Facing convention: model faces +Z when rotation.y = 0 (Three.js lookAt style handled by caller).
   */
  update(dt: number, speed: number, crouching: boolean, aimPitchRad: number, yawRad: number): void {
    if (this.deathT >= 0) {
      this.deathT = Math.min(1, this.deathT + dt * 2.2);
      const t = this.deathT;
      this.group.rotation.x = -t * (Math.PI / 2) * 0.92;
      this.group.position.y = 0.25 * (1 - t) + 0.12;
      return;
    }
    this.crouchBlend += ((crouching ? 1 : 0) - this.crouchBlend) * Math.min(1, dt * 9);
    this.walkPhase += dt * (2 + speed * 1.9);
    const sw = Math.min(1, speed / 4);
    const swing = Math.sin(this.walkPhase) * 0.62 * sw;
    const crouchK = this.crouchBlend;
    this.legL.rotation.x = swing * (1 - crouchK * 0.55) - crouchK * 0.7;
    this.legR.rotation.x = -swing * (1 - crouchK * 0.55) + crouchK * 0.25;
    const bob = Math.abs(Math.sin(this.walkPhase)) * 0.05 * sw;
    this.torsoGrp.position.y = 0.98 - crouchK * 0.34 + bob;
    this.torsoGrp.rotation.x = crouchK * 0.28 + sw * 0.07 + aimPitchRad * 0.35;
    // Arms hold rifle forward; slight sway opposite legs
    this.armR.rotation.x = -Math.PI / 2 + 0.18 + aimPitchRad * 0.7 - swing * 0.06;
    this.armR.rotation.z = 0.12;
    this.armL.rotation.x = -Math.PI / 2 + 0.3 + aimPitchRad * 0.7 + swing * 0.06;
    this.armL.rotation.z = -0.42;
    this.gunGrp.rotation.x = -aimPitchRad * 0.85;
    this.group.rotation.y = yawRad;
  }
}

export function yawFromDir(dx: number, dz: number): number {
  // Model faces +Z at yaw 0; Three convention: rotation.y = atan2(dx, dz)
  return Math.atan2(dx, dz);
}
