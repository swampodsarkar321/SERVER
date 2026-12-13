import * as THREE from 'three';
import { BLACKSITE_BUNDLE, type MapBundle } from '@shared/mapBundles.js';
import type { BoxCollider, DoorId, GraphicsQuality } from '@shared/types.js';

/** Static colliders that are actually breach panels (rendered + collided dynamically). */
const BREACH_STATIC_IDS = new Set(['alpha_west_a', 'bravo_west_a']);

export interface TerrainVisualState {
  doorsOpen: Record<DoorId, boolean>;
  breachIntact: Record<string, boolean>;
  coverRaised: Record<string, boolean>;
  lightsOn: boolean;
}

interface AnimatedDoor { id: DoorId; panel: THREE.Object3D; closedPos: THREE.Vector3; openPos: THREE.Vector3; t: number; target: number; }
interface AnimatedCover { id: string; panel: THREE.Mesh; loweredY: number; raisedY: number; t: number; target: number; }

function canvasTexture(size: number, draw: (g: CanvasRenderingContext2D, s: number) => void, repeatX = 1, repeatY = 1): THREE.CanvasTexture {
  const c = document.createElement('canvas'); c.width = size; c.height = size;
  const g = c.getContext('2d')!; draw(g, size);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8; // grazing-angle sharpness (floor plates stay readable down lanes)
  return tex;
}

function noiseOn(g: CanvasRenderingContext2D, s: number, base: string, speckles: number, alpha = 0.16): void {
  g.fillStyle = base; g.fillRect(0, 0, s, s);
  for (let i = 0; i < speckles; i++) {
    const v = Math.random();
    g.fillStyle = v > 0.5 ? `rgba(255,255,255,${Math.random() * alpha})` : `rgba(0,0,0,${Math.random() * alpha + 0.05})`;
    g.fillRect(Math.random() * s, Math.random() * s, 1 + Math.random() * 3, 1 + Math.random() * 3);
  }
}

/** Deterministic RNG so generated surfaces look identical on every load. */
function seededRand(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

function softBlotches(g: CanvasRenderingContext2D, s: number, count: number, rand: () => number, dark = true): void {
  for (let i = 0; i < count; i++) {
    const x = rand() * s, y = rand() * s, r = 20 + rand() * 90;
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    const a = 0.05 + rand() * 0.12;
    grad.addColorStop(0, dark ? `rgba(8,9,11,${a})` : `rgba(255,255,255,${a * 0.8})`);
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad;
    g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
  }
}

function rustStreaks(g: CanvasRenderingContext2D, s: number, count: number, rand: () => number): void {
  for (let i = 0; i < count; i++) {
    const x = rand() * s; const w = 2 + rand() * 7; const len = s * (0.2 + rand() * 0.7);
    const grad = g.createLinearGradient(0, 0, 0, len);
    grad.addColorStop(0, `rgba(96,56,30,${0.07 + rand() * 0.1})`);
    grad.addColorStop(1, 'rgba(96,56,30,0)');
    g.fillStyle = grad;
    g.fillRect(x, rand() * s * 0.3, w, len);
  }
}

function scratchLines(g: CanvasRenderingContext2D, s: number, count: number, rand: () => number, light = true): void {
  g.lineWidth = 1;
  for (let i = 0; i < count; i++) {
    const x = rand() * s, y = rand() * s, a = rand() * Math.PI, l = 8 + rand() * 46;
    g.strokeStyle = light ? `rgba(230,235,240,${0.03 + rand() * 0.07})` : `rgba(0,0,0,${0.08 + rand() * 0.14})`;
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * l, y + Math.sin(a) * l); g.stroke();
  }
}

/**
 * Box geometry with world-scaled UVs: texture density stays constant per metre
 * regardless of wall size (a 74m perimeter wall and a 1m pillar tile identically).
 * BoxGeometry faces are ordered +x,-x,+y,-y,+z,-z with 4 verts each.
 */
function scaledBoxGeometry(w: number, h: number, d: number, tileMetres = 4.5): THREE.BoxGeometry {
  const geo = new THREE.BoxGeometry(w, h, d);
  const uv = geo.getAttribute('uv') as THREE.BufferAttribute;
  const faceDims: [number, number][] = [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]];
  for (let f = 0; f < 6; f++) {
    for (let v = 0; v < 4; v++) {
      const idx = f * 4 + v;
      uv.setXY(idx, (uv.getX(idx) * faceDims[f][0]) / tileMetres, (uv.getY(idx) * faceDims[f][1]) / tileMetres);
    }
  }
  return geo;
}

/** Soft transparent grime decal (radial falloff + drips), used on wall bases/skirting. */
function stainAlphaTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas'); c.width = 256; c.height = 256;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(128, 150, 10, 128, 150, 150);
  grad.addColorStop(0, 'rgba(5,6,7,0.62)');
  grad.addColorStop(0.55, 'rgba(5,6,7,0.32)');
  grad.addColorStop(1, 'rgba(5,6,7,0)');
  g.fillStyle = grad; g.fillRect(0, 0, 256, 256);
  const rand = seededRand(99);
  for (let i = 0; i < 26; i++) {
    g.fillStyle = `rgba(5,6,7,${0.06 + rand() * 0.14})`;
    g.beginPath(); g.arc(40 + rand() * 176, 70 + rand() * 150, 4 + rand() * 22, 0, Math.PI * 2); g.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export class MapBuilder {
  readonly group = new THREE.Group();
  private doors = new Map<DoorId, AnimatedDoor>();
  private covers = new Map<string, AnimatedCover>();
  private breachPanels = new Map<string, THREE.Group>();
  private breachLights = new Map<string, THREE.Mesh[]>();
  private terminalScreens = new Map<string, THREE.MeshStandardMaterial>();
  private sensorMeshes = new Map<string, { led: THREE.MeshStandardMaterial; ring: THREE.Mesh; pulse: number }>();
  private pointLights: THREE.PointLight[] = [];
  private stripMats: THREE.MeshStandardMaterial[] = [];
  private ambient!: THREE.AmbientLight;
  private hemi!: THREE.HemisphereLight;
  private reactorCoreMat!: THREE.MeshStandardMaterial;
  private reactorRings: THREE.Object3D[] = [];
  private objectiveCores = new Map<string, THREE.MeshStandardMaterial>();
  private objectiveRings = new Map<string, THREE.Mesh>();
  private shaftMats: THREE.MeshBasicMaterial[] = [];
  private dust: THREE.Points | null = null;
  private dustSpeeds: Float32Array | null = null;
  private faultyLight: THREE.PointLight | null = null;
  private faultyMat: THREE.MeshStandardMaterial | null = null;
  private flickerTimer = 0;
  private flickerLevel = 1;
  private reactorLightRef: THREE.PointLight | null = null;
  private lightsOnState = true;
  private time = 0;

  readonly bundle: MapBundle;

  constructor(quality: GraphicsQuality, bundle: MapBundle = BLACKSITE_BUNDLE) {
    this.bundle = bundle;
    this.build(quality);
  }

  /** Static colliders actually used for physics (breach duplicates excluded). */
  staticColliders(): BoxCollider[] {
    return this.bundle.colliders.filter((c) => !BREACH_STATIC_IDS.has(c.id));
  }

  /** Colliders for dynamic entities under the given state. Called per-physics-step by the game. */
  dynamicColliders(state: TerrainVisualState, extras: readonly BoxCollider[] = []): BoxCollider[] {
    const out: BoxCollider[] = [];
    for (const d of this.bundle.doors) {
      if (!state.doorsOpen[d.id]) out.push({ id: d.id, x: d.x, z: d.z, w: d.w, d: d.d, y0: 0, y1: d.h, material: 'metal', solid: true });
    }
    for (const b of this.bundle.breach) {
      if (state.breachIntact[b.id]) out.push({ id: b.id, x: b.x, z: b.z, w: b.w, d: b.d, y0: 0, y1: b.h, material: 'hazard', solid: true });
    }
    for (const c of this.bundle.covers) {
      if (state.coverRaised[c.id]) out.push({ id: `cover_${c.id}`, x: c.x, z: c.z, w: c.w, d: c.d, y0: 0, y1: c.raisedHeight, material: 'metal', solid: true });
    }
    for (const e of extras) out.push(e);
    return out;
  }

  // ------------------------------------------------------------------ build
  private build(quality: GraphicsQuality): void {
    const B = this.bundle;
    const ts = quality === 'LOW' ? 256 : 512;
    const concreteTex = canvasTexture(ts, (g, s) => {
      const rand = seededRand(1234);
      noiseOn(g, s, '#565d64', 9000, 0.13);
      // per-panel tonal variation so large walls don't read as one flat repeat
      for (let px = 0; px < 2; px++) for (let py = 0; py < 2; py++) {
        g.fillStyle = rand() > 0.5 ? `rgba(255,255,255,${0.03 + rand() * 0.05})` : `rgba(0,0,0,${0.04 + rand() * 0.07})`;
        g.fillRect((px * s) / 2, (py * s) / 2, s / 2, s / 2);
      }
      softBlotches(g, s, 14, rand, true); softBlotches(g, s, 8, rand, false);
      rustStreaks(g, s, 10, rand);
      // hairline cracks
      g.strokeStyle = 'rgba(10,11,13,.3)'; g.lineWidth = 1.2;
      for (let i = 0; i < 5; i++) {
        let x = rand() * s, y = rand() * s;
        g.beginPath(); g.moveTo(x, y);
        for (let j = 0; j < 6; j++) { x += (rand() - 0.5) * 60; y += rand() * 44; g.lineTo(x, y); }
        g.stroke();
      }
      scratchLines(g, s, 60, rand, true); scratchLines(g, s, 50, rand, false);
      g.strokeStyle = 'rgba(0,0,0,.3)'; g.lineWidth = Math.max(2, s / 130);
      g.strokeRect(2, 2, s - 4, s - 4);
      g.fillStyle = 'rgba(15,16,19,.4)';
      for (const [x, y] of [[14, 14], [s - 14, 14], [14, s - 14], [s - 14, s - 14], [s / 2, 14], [s / 2, s - 14], [14, s / 2], [s - 14, s / 2]]) { g.beginPath(); g.arc(x, y, Math.max(3, s / 64), 0, 7); g.fill(); }
      g.fillStyle = 'rgba(20,22,25,.4)'; g.fillRect(0, s - s / 10, s, s / 10); // scuffed skirting band
      g.fillStyle = 'rgba(255,255,255,.06)';
      for (let i = 0; i < 40; i++) g.fillRect(rand() * s, s - s / 10 + rand() * s / 10, 6 + rand() * 30, 2);
    });
    const floorTex = canvasTexture(ts, (g, s) => {
      const rand = seededRand(777);
      noiseOn(g, s, '#3d4249', 7000, 0.12);
      for (let px = 0; px < 2; px++) for (let py = 0; py < 2; py++) {
        g.fillStyle = rand() > 0.5 ? `rgba(255,255,255,${0.02 + rand() * 0.04})` : `rgba(0,0,0,${0.05 + rand() * 0.06})`;
        g.fillRect((px * s) / 2, (py * s) / 2, s / 2, s / 2);
      }
      // anti-slip tread dots
      g.fillStyle = 'rgba(255,255,255,.07)';
      const step = s / 16;
      for (let x = step / 2; x < s; x += step) for (let y = step / 2; y < s; y += step) {
        g.save(); g.translate(x, y); g.rotate(0.6); g.fillRect(-2, -1, 5, 2.4); g.restore();
      }
      softBlotches(g, s, 16, rand, true);
      scratchLines(g, s, 55, rand, true); scratchLines(g, s, 40, rand, false);
      g.strokeStyle = 'rgba(0,0,0,.55)'; g.lineWidth = Math.max(2, s / 85); g.strokeRect(1, 1, s - 2, s - 2);
      g.fillStyle = 'rgba(10,11,13,.55)';
      for (const [x, y] of [[12, 12], [s - 12, 12], [12, s - 12], [s - 12, s - 12]]) { g.beginPath(); g.arc(x, y, Math.max(3, s / 70), 0, 7); g.fill(); }
    });
    floorTex.repeat.set(18, 16);
    const crateTex = canvasTexture(ts, (g, s) => {
      const rand = seededRand(4242);
      noiseOn(g, s, '#4c4436', 4200, 0.12);
      // horizontal planks with tonal variation
      const rows = 5;
      for (let i = 0; i < rows; i++) {
        g.fillStyle = rand() > 0.5 ? `rgba(255,255,255,${0.02 + rand() * 0.05})` : `rgba(0,0,0,${0.04 + rand() * 0.08})`;
        g.fillRect(0, (i * s) / rows, s, s / rows);
        g.fillStyle = 'rgba(0,0,0,.4)'; g.fillRect(0, (i * s) / rows, s, 3);
      }
      softBlotches(g, s, 8, rand, true);
      scratchLines(g, s, 70, rand, true);
      g.strokeStyle = 'rgba(0,0,0,.6)'; g.lineWidth = Math.max(4, s / 26); g.strokeRect(6, 6, s - 12, s - 12);
      g.lineWidth = Math.max(3, s / 42); g.beginPath(); g.moveTo(6, 6); g.lineTo(s - 6, s - 6); g.moveTo(s - 6, 6); g.lineTo(6, s - 6); g.stroke();
      const fs = Math.max(16, s / 10);
      g.fillStyle = 'rgba(255,196,64,.85)'; g.font = `bold ${fs}px monospace`; g.fillText('SRS', s * 0.07, s * 0.18);
      g.font = `${Math.max(10, s / 16)}px monospace`; g.fillStyle = 'rgba(255,255,255,.55)'; g.fillText('AX-07 // BLACKSITE', s * 0.07, s * 0.27);
    });
    const hazardTex = canvasTexture(ts, (g, s) => {
      const rand = seededRand(31337);
      g.fillStyle = '#8a6d1d'; g.fillRect(0, 0, s, s);
      g.fillStyle = '#15161a';
      const stripe = s / 8;
      for (let i = -s; i < s * 2; i += stripe * 2) { g.save(); g.translate(i, 0); g.rotate(Math.PI / 4); g.fillRect(0, -s, stripe * 0.95, s * 3); g.restore(); }
      noiseOn(g, s, 'rgba(0,0,0,0)', 1400, 0.12);
      softBlotches(g, s, 10, rand, true);
      rustStreaks(g, s, 12, rand);
      scratchLines(g, s, 80, rand, true);
      g.strokeStyle = 'rgba(0,0,0,.75)'; g.lineWidth = Math.max(3, s / 52); g.strokeRect(4, 4, s - 8, s - 8);
    });

    // PBR surfaces: colour map + bump from the same procedural canvas (bump avoids the
    // roughness-map trap of dark albedo reading as glossy).
    const concreteMat = new THREE.MeshStandardMaterial({ map: concreteTex, bumpMap: concreteTex, bumpScale: 0.05, roughness: 0.94, metalness: 0.04, envMapIntensity: 0.35 });
    const metalMat = new THREE.MeshStandardMaterial({ color: 0x767e89, roughness: 0.42, metalness: 0.88, envMapIntensity: 0.9 });
    const darkMetalMat = new THREE.MeshStandardMaterial({ color: 0x363c44, roughness: 0.52, metalness: 0.82, envMapIntensity: 0.7 });
    const crateMat = new THREE.MeshStandardMaterial({ map: crateTex, bumpMap: crateTex, bumpScale: 0.03, roughness: 0.88, metalness: 0.08, envMapIntensity: 0.3 });
    const hazardMat = new THREE.MeshStandardMaterial({ map: hazardTex, bumpMap: hazardTex, bumpScale: 0.02, roughness: 0.72, metalness: 0.35, envMapIntensity: 0.5 });
    const glassMat = new THREE.MeshStandardMaterial({ color: 0x1c2f3f, roughness: 0.12, metalness: 0.4, transparent: true, opacity: 0.75, envMapIntensity: 1.1 });
    const stainMat = new THREE.MeshBasicMaterial({ map: stainAlphaTexture(), transparent: true, opacity: 0.55, depthWrite: false });

    // Floor & ceiling
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(B.widthX + 2, B.lengthZ + 2), new THREE.MeshStandardMaterial({ map: floorTex, bumpMap: floorTex, bumpScale: 0.025, roughness: 0.46, metalness: 0.62, envMapIntensity: 0.75 }));
    floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; this.group.add(floor);

    const ceil = new THREE.Mesh(new THREE.PlaneGeometry(B.widthX + 2, B.lengthZ + 2), new THREE.MeshStandardMaterial({ map: concreteTex, bumpMap: concreteTex, bumpScale: 0.04, color: 0x646c74, roughness: 0.95, metalness: 0.25, envMapIntensity: 0.25 }));
    ceil.rotation.x = Math.PI / 2; ceil.position.y = B.height; this.group.add(ceil);
    // Ceiling beams + service ducts
    const beamGeo = new THREE.BoxGeometry(1, 0.7, B.lengthZ);
    const beamCount = Math.max(3, Math.round(B.widthX / 8) + 1);
    const beams = new THREE.InstancedMesh(beamGeo, darkMetalMat, beamCount);
    const m4 = new THREE.Matrix4();
    for (let i = 0; i < beamCount; i++) {
      const bx = beamCount > 1 ? -B.widthX / 2 + 4 + (i * (B.widthX - 8)) / (beamCount - 1) : 0;
      m4.makeTranslation(bx, B.height - 0.4, 0); beams.setMatrixAt(i, m4);
    }
    this.group.add(beams);
    for (const z of [-B.lengthZ * 0.28, 0, B.lengthZ * 0.28]) {
      const duct = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.45, B.widthX - 4, 12), metalMat);
      duct.rotation.z = Math.PI / 2; duct.position.set(0, B.height - 1.1, z); this.group.add(duct);
      const pipe2 = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.22, B.widthX - 4, 10), darkMetalMat);
      pipe2.rotation.z = Math.PI / 2; pipe2.position.set(0, B.height - 1.7, z + 0.9); this.group.add(pipe2);
    }

    // Static collider geometry
    for (const c of B.colliders) {
      if (BREACH_STATIC_IDS.has(c.id)) continue; // rendered as breach panel below
      if (c.material === 'reactor') continue;    // custom cylindrical reactor below
      const h = c.y1 - c.y0;
      let mat: THREE.Material = concreteMat;
      if (c.material === 'metal' || c.material === 'machine') mat = (c.id.includes('mach') ? darkMetalMat : metalMat);
      else if (c.material === 'crate') mat = crateMat;
      else if (c.material === 'hazard') mat = hazardMat;
      const mesh = new THREE.Mesh(
        c.material === 'crate'
          ? new THREE.BoxGeometry(Math.max(c.w, 0.05), h, Math.max(c.d, 0.05))
          : scaledBoxGeometry(Math.max(c.w, 0.05), h, Math.max(c.d, 0.05)),
        mat,
      );
      mesh.position.set(c.x, c.y0 + h / 2, c.z);
      mesh.castShadow = quality !== 'LOW'; mesh.receiveShadow = true;
      this.group.add(mesh);
      // Industrial dressing on tall walls: skirting band + mid rail break up the slab faces.
      if (h >= 3 && c.y0 === 0 && (c.material === 'concrete' || c.material === 'metal')) {
        const skirt = new THREE.Mesh(new THREE.BoxGeometry(c.w + 0.07, 0.3, c.d + 0.07), darkMetalMat);
        skirt.position.set(c.x, 0.15, c.z); skirt.receiveShadow = true; this.group.add(skirt);
        const rail = new THREE.Mesh(new THREE.BoxGeometry(c.w + 0.07, 0.15, c.d + 0.07), darkMetalMat);
        rail.position.set(c.x, Math.min(2.7, h - 0.5), c.z); this.group.add(rail);
        // Grime decal on the interior face near the floor (deterministic per wall id).
        if (quality !== 'LOW') {
          const hash = [...c.id].reduce((a, ch) => a + ch.charCodeAt(0), 0);
          const alongX = c.w >= c.d;
          const pw = Math.min(Math.max(c.w, c.d) * 0.55, 3.6);
          const plane = new THREE.Mesh(new THREE.PlaneGeometry(pw, 1.7), stainMat);
          plane.renderOrder = 2;
          const off = (((hash % 10) / 10) - 0.5) * Math.max(c.w, c.d) * 0.45;
          if (alongX) {
            const interiorSign = c.z < 0 ? 1 : -1;
            plane.position.set(c.x + off, 0.88, c.z + interiorSign * (c.d / 2 + 0.04));
            plane.rotation.y = interiorSign > 0 ? 0 : Math.PI;
          } else {
            const interiorSign = c.x < 0 ? 1 : -1;
            plane.position.set(c.x + interiorSign * (c.w / 2 + 0.04), 0.88, c.z + off);
            plane.rotation.y = interiorSign > 0 ? Math.PI / 2 : -Math.PI / 2;
          }
          this.group.add(plane);
        }
      }
      // Safety-yellow edge strip on low barriers (visual affordance: "you can shoot over this" cue)
      if (c.y1 <= 2.6 && c.y0 === 0 && c.material !== 'crate') {
        const strip = new THREE.Mesh(new THREE.BoxGeometry(c.w + 0.04, 0.09, c.d + 0.04), new THREE.MeshStandardMaterial({ color: 0xd8a41e, roughness: 0.6 }));
        strip.position.set(c.x, c.y1 - 0.05, c.z); this.group.add(strip);
      }
    }

    // ---- Reactor (centrepiece, BLACKSITE only — duel centre stays open for the GEM) ----
    if (B.id !== 'duel') {
    const reactor = new THREE.Group();
    const frameMat = new THREE.MeshStandardMaterial({ color: 0x4a5058, roughness: 0.4, metalness: 0.9 });
    const base = new THREE.Mesh(new THREE.CylinderGeometry(3, 3.5, 0.8, 24), frameMat); base.position.y = 0.4; reactor.add(base);
    const topCap = new THREE.Mesh(new THREE.CylinderGeometry(2.6, 3, 0.7, 24), frameMat); topCap.position.y = 5.2; reactor.add(topCap);
    this.reactorCoreMat = new THREE.MeshStandardMaterial({ color: 0xff8a2a, emissive: 0xff6a00, emissiveIntensity: 2.4, roughness: 0.3 });
    const core = new THREE.Mesh(new THREE.CylinderGeometry(1.7, 1.7, 4.2, 24), this.reactorCoreMat); core.position.y = 2.9; reactor.add(core);
    for (let i = 0; i < 3; i++) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(2.35, 0.14, 10, 40), frameMat);
      ring.rotation.x = Math.PI / 2; ring.position.y = 1.6 + i * 1.5; reactor.add(ring); this.reactorRings.push(ring);
      for (let j = 0; j < 4; j++) {
        const strut = new THREE.Mesh(new THREE.BoxGeometry(0.22, 4.4, 0.22), frameMat);
        const a = (j / 4) * Math.PI * 2 + i * 0.4;
        strut.position.set(Math.cos(a) * 2.35, 2.9, Math.sin(a) * 2.35); reactor.add(strut);
      }
    }
    const stack = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 1.2, 2.6, 16), frameMat); stack.position.y = 6.8; reactor.add(stack);
    reactor.traverse((o) => { o.castShadow = quality !== 'LOW'; });
    this.group.add(reactor);
    const reactorLight = new THREE.PointLight(0xff8a3d, 60, 22, 1.8); reactorLight.position.set(0, 3.2, 0); this.group.add(reactorLight);
    this.pointLights.push(reactorLight);
    this.reactorLightRef = reactorLight;
    }

    // ---- Lane floor markings + spawn pads ----
    const stripeMat = (color: number, op = 0.85) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity: op });
    const addStripe = (w: number, d: number, x: number, z: number, color: number, rotY = 0) => {
      const s = new THREE.Mesh(new THREE.PlaneGeometry(w, d), stripeMat(color));
      s.rotation.x = -Math.PI / 2; s.rotation.z = rotY; s.position.set(x, 0.02, z); this.group.add(s);
    };
    const MS = B.widthX / 72;
    addStripe(30 * MS, 0.5, -12 * MS, -18 * MS, 0xff7a1a); addStripe(30 * MS, 0.5, -12 * MS, 18 * MS, 0xff7a1a);
    addStripe(0.5, 40 * MS, -18 * MS, 0, 0x4da3ff); addStripe(0.5, 30 * MS, 20 * MS, 0, 0xffcf3d);
    addStripe(6, 0.7, -33 * MS, 0, 0xff7a1a); addStripe(6, 0.7, 33 * MS, 0, 0x4da3ff);

    // ---- Doors ----
    const doorMat = new THREE.MeshStandardMaterial({ color: 0x707a85, roughness: 0.38, metalness: 0.9, bumpMap: floorTex, bumpScale: 0.008, envMapIntensity: 0.85 });
    const doorGlowMat = new THREE.MeshStandardMaterial({ color: 0x33ff88, emissive: 0x1fae5c, emissiveIntensity: 1.6 });
    for (const d of this.bundle.doors) {
      const grp = new THREE.Group();
      const panel = new THREE.Mesh(new THREE.BoxGeometry(d.w + 0.12, d.h, d.d), doorMat);
      panel.position.set(d.x, d.h / 2, d.z); panel.castShadow = quality !== 'LOW';
      const glow = new THREE.Mesh(new THREE.BoxGeometry(d.w + 0.2, 0.12, d.d * 0.8), doorGlowMat);
      glow.position.set(d.x, d.h - 0.3, d.z);
      const frameTop = new THREE.Mesh(new THREE.BoxGeometry(d.w + 0.7, 0.5, d.d + 0.7), darkMetalMat);
      frameTop.position.set(d.x, d.h + 0.25, d.z);
      grp.add(panel, glow, frameTop);
      // pocket housing it slides into
      const pocket = new THREE.Mesh(new THREE.BoxGeometry(d.w + 0.5, d.h + 0.4, 1.1), darkMetalMat);
      pocket.position.set(d.x, (d.h + 0.4) / 2, d.z + d.d / 2 + 0.5); grp.add(pocket);
      this.group.add(grp);
      this.doors.set(d.id, {
        id: d.id, panel: grp, closedPos: new THREE.Vector3(0, 0, 0),
        openPos: new THREE.Vector3(0, 0, d.d + 1.0), t: 0, target: 0,
      });
      // Doors start closed (Game drives them via setDoor).
    }

    // ---- Breach panels ----
    for (const b of this.bundle.breach) {
      const grp = new THREE.Group();
      const panel = new THREE.Mesh(new THREE.BoxGeometry(b.w, b.h, b.d), hazardMat);
      panel.position.set(b.x, b.h / 2, b.z); panel.castShadow = quality !== 'LOW'; grp.add(panel);
      const seam = new THREE.Mesh(new THREE.BoxGeometry(b.w + 0.15, b.h, 0.18), darkMetalMat);
      seam.position.set(b.x, b.h / 2, b.z + b.d / 2 - 0.1); grp.add(seam);
      const lamps: THREE.Mesh[] = [];
      for (const dz of [-1.6, 1.6]) {
        const lm = new THREE.MeshStandardMaterial({ color: 0xff3b30, emissive: 0xff2015, emissiveIntensity: 2 });
        const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.16), lm);
        lamp.position.set(b.x - b.w / 2 - 0.16, 2.9, b.z + dz); grp.add(lamp); lamps.push(lamp);
      }
      this.breachLights.set(b.id, lamps);
      this.breachPanels.set(b.id, grp);
      this.group.add(grp);
    }

    // ---- Dynamic cover ----
    const coverMat = new THREE.MeshStandardMaterial({ color: 0x5a626d, roughness: 0.45, metalness: 0.85, bumpMap: floorTex, bumpScale: 0.008, envMapIntensity: 0.7 });
    for (const c of this.bundle.covers) {
      const basePlate = new THREE.Mesh(new THREE.BoxGeometry(c.w, 0.18, c.d + 0.3), darkMetalMat);
      basePlate.position.set(c.x, 0.09, c.z); this.group.add(basePlate);
      const panel = new THREE.Mesh(new THREE.BoxGeometry(c.w, c.raisedHeight, c.d), coverMat);
      panel.position.set(c.x, -c.raisedHeight / 2 + 0.1, c.z); panel.castShadow = quality !== 'LOW';
      const topStrip = new THREE.Mesh(new THREE.BoxGeometry(c.w, 0.1, c.d + 0.06), new THREE.MeshStandardMaterial({ color: 0xff7a1a, emissive: 0xcc5500, emissiveIntensity: 0.7 }));
      topStrip.position.y = c.raisedHeight / 2 - 0.05; panel.add(topStrip);
      this.group.add(panel);
      this.covers.set(c.id, { id: c.id, panel, loweredY: -c.raisedHeight / 2 + 0.1, raisedY: c.raisedHeight / 2 + 0.05, t: 0, target: 0 });
    }

    // ---- Power terminals ----
    const screenTex = canvasTexture(256, (g, s) => {
      g.fillStyle = '#04120a'; g.fillRect(0, 0, s, s);
      g.fillStyle = '#39d98a'; g.font = 'bold 22px monospace';
      g.fillText('SRS POWER GRID', 16, 36);
      g.font = '15px monospace'; g.fillStyle = '#1f7a4d';
      for (let i = 0; i < 9; i++) g.fillText(`> SYS.CHECK ${i} ... OK`, 16, 70 + i * 20);
    });
    for (const t of B.terminals) {
      const grp = new THREE.Group(); grp.position.set(t.x, 0, t.z);
      const ped = new THREE.Mesh(new THREE.BoxGeometry(0.9, 1.15, 0.55), darkMetalMat); ped.position.y = 0.58; grp.add(ped);
      const scrMat = new THREE.MeshStandardMaterial({ map: screenTex, emissive: 0x2bd67f, emissiveMap: screenTex, emissiveIntensity: 0.9, roughness: 0.4 });
      const scr = new THREE.Mesh(new THREE.PlaneGeometry(0.78, 0.62), scrMat);
      scr.position.set(0, 1.28, 0.29); scr.rotation.x = -0.42; grp.add(scr);
      this.terminalScreens.set(t.id, scrMat);
      const knob = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.12, 10), new THREE.MeshStandardMaterial({ color: 0xff7a1a, emissive: 0xcc5500, emissiveIntensity: 1 }));
      knob.rotation.x = Math.PI / 2; knob.position.set(0.22, 1.05, 0.3); grp.add(knob);
      // Face the room centre roughly: terminals stand against walls; rotate group toward -x/+x handled by game prompt anyway.
      grp.traverse((o) => { o.castShadow = quality !== 'LOW'; });
      this.group.add(grp);
    }

    // ---- Objective devices ----
    for (const o of B.objectives) {
      const grp = new THREE.Group(); grp.position.set(o.x, 0, o.z);
      const pad = new THREE.Mesh(new THREE.CylinderGeometry(2.2, 2.4, 0.14, 28), new THREE.MeshStandardMaterial({ color: 0x2b3038, roughness: 0.5, metalness: 0.7 }));
      pad.position.y = 0.07; grp.add(pad);
      const ringMat = new THREE.MeshStandardMaterial({ color: 0xff7a1a, emissive: 0xff6a00, emissiveIntensity: 1.4 });
      const ring = new THREE.Mesh(new THREE.TorusGeometry(2.25, 0.07, 8, 48), ringMat);
      ring.rotation.x = Math.PI / 2; ring.position.y = 0.16; grp.add(ring);
      this.objectiveRings.set(o.id, ring);
      const pillar = new THREE.Mesh(new THREE.BoxGeometry(1.1, 1.35, 1.1), new THREE.MeshStandardMaterial({ color: 0x39404a, roughness: 0.45, metalness: 0.8 }));
      pillar.position.y = 0.8; pillar.castShadow = true; grp.add(pillar);
      const coreMat = new THREE.MeshStandardMaterial({ color: 0xffb03d, emissive: 0xff7a00, emissiveIntensity: 2.2 });
      const core = new THREE.Mesh(new THREE.OctahedronGeometry(0.42), coreMat);
      core.position.y = 1.85; grp.add(core);
      this.objectiveCores.set(o.id, coreMat);
      this.group.add(grp);
      const light = new THREE.PointLight(0xff8a2a, 18, 10, 1.8); light.position.set(o.x, 2.4, o.z); this.group.add(light);
      this.pointLights.push(light);
    }

    // ---- Sensors (decorative hardware; logic lives in Game) ----
    for (const s of B.sensors) {
      const grp = new THREE.Group(); grp.position.set(s.x, 3.1, s.z);
      const box = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.4, 0.7), darkMetalMat); grp.add(box);
      const dome = new THREE.Mesh(new THREE.SphereGeometry(0.3, 16, 10, 0, Math.PI * 2, 0, Math.PI / 2), glassMat);
      dome.rotation.x = Math.PI; dome.position.y = -0.15; grp.add(dome);
      const ledMat = new THREE.MeshStandardMaterial({ color: 0x39d98a, emissive: 0x1fae5c, emissiveIntensity: 1.8 });
      const led = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.16, 0.16), ledMat); led.position.set(0.3, 0.12, 0.3); grp.add(led);
      const ring = new THREE.Mesh(new THREE.TorusGeometry(s.radius, 0.05, 6, 48), new THREE.MeshBasicMaterial({ color: 0x39d98a, transparent: true, opacity: 0.0 }));
      ring.rotation.x = Math.PI / 2; ring.position.y = -3.0; grp.add(ring);
      this.sensorMeshes.set(s.id, { led: ledMat, ring, pulse: 0 });
      this.group.add(grp);
      const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, B.height - 3.1, 8), darkMetalMat);
      rod.position.set(s.x, (B.height + 3.1) / 2, s.z); this.group.add(rod);
    }

    // ---- Consoles, barrels, signage (decorative dressing against walls) ----
    this.addDressing(quality, glassMat, darkMetalMat);

    // ---- Lighting ----
    this.ambient = new THREE.AmbientLight(0x8fa3b8, 0.34);
    this.hemi = new THREE.HemisphereLight(0xbfd4e6, 0x2a241c, 0.3);
    this.group.add(this.ambient, this.hemi);
    const lightSpots: [number, number][] = B.id === 'duel'
      ? [[-12, -9], [-12, 9], [-6, 0], [0, -9], [0, 9], [7, -9], [7, 9], [12, 0], [16, 0], [-6, -13], [3, -10], [1, 10]]
      : [[-25, -18], [-25, 18], [-12, 0], [0, -19], [0, 19], [14, -19], [14, 19], [25, 0], [33, 0], [-12, -26], [6, -21], [2, 21]];
    const stripGeo = new THREE.BoxGeometry(3.2, 0.12, 0.5);
    const shaftBaseOpacity = quality === 'HIGH' ? 0.075 : 0.05;
    // Vertical alpha gradient so shafts dissolve into the air instead of ending in a hard cone edge.
    const shaftAlpha = (() => {
      const c = document.createElement('canvas'); c.width = 2; c.height = 128;
      const g = c.getContext('2d')!;
      const grad = g.createLinearGradient(0, 0, 0, 128);
      grad.addColorStop(0, '#ffffff'); grad.addColorStop(0.35, '#3d3d3d'); grad.addColorStop(1, '#000000');
      g.fillStyle = grad; g.fillRect(0, 0, 2, 128);
      return new THREE.CanvasTexture(c);
    })();
    for (const [lx, lz] of lightSpots) {
      const mat = new THREE.MeshStandardMaterial({ color: 0xdfe9f2, emissive: 0xcfe4ff, emissiveIntensity: 2.2 });
      const strip = new THREE.Mesh(stripGeo, mat); strip.position.set(lx, B.height - 0.85, lz); this.group.add(strip);
      this.stripMats.push(mat);
      const pl = new THREE.PointLight(0xdcecf5, 26, 19, 1.7);
      pl.position.set(lx, B.height - 1.4, lz);
      if (quality === 'HIGH' && (lx === -12 || lx === 25)) { pl.castShadow = true; pl.shadow.mapSize.set(1024, 1024); pl.shadow.bias = -0.004; }
      this.group.add(pl);
      this.pointLights.push(pl);
      // One ageing fitting on the south lane: faulty ballast, flickers in update().
      if (lx === 0 && lz === 19) { this.faultyLight = pl; this.faultyMat = mat; }
      // Fake volumetric shaft under each fitting (additive cone; cheap and reads as dusty air).
      if (quality !== 'LOW') {
        const shaftMat = new THREE.MeshBasicMaterial({
          color: 0x9fc0dd, transparent: true, opacity: shaftBaseOpacity, alphaMap: shaftAlpha,
          blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.FrontSide, fog: false,
        });
        shaftMat.userData.baseOpacity = shaftBaseOpacity;
        const shaft = new THREE.Mesh(new THREE.ConeGeometry(1.15, 6.4, 20, 1, true), shaftMat);
        shaft.position.set(lx, B.height - 0.85 - 3.2, lz);
        shaft.renderOrder = 4;
        this.group.add(shaft);
        this.shaftMats.push(shaftMat);
      }
    }
    // Drifting dust motes suspended in the facility air.
    if (quality !== 'LOW') {
      const count = quality === 'HIGH' ? 800 : 450;
      const positions = new Float32Array(count * 3);
      const speeds = new Float32Array(count);
      const rand = seededRand(2024);
      for (let i = 0; i < count; i++) {
        positions[i * 3] = -34 + rand() * 68;
        positions[i * 3 + 1] = 0.2 + rand() * 7.0;
        positions[i * 3 + 2] = -30 + rand() * 60;
        speeds[i] = 0.02 + rand() * 0.07;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      const mat = new THREE.PointsMaterial({
        color: 0xffe2b8, size: 0.032, sizeAttenuation: true, transparent: true, opacity: 0.32,
        blending: THREE.AdditiveBlending, depthWrite: false,
      });
      this.dust = new THREE.Points(geo, mat);
      this.dust.frustumCulled = false;
      this.dustSpeeds = speeds;
      this.group.add(this.dust);
    }
    // Emergency reds above objective rooms
    for (const o of B.objectives) {
      const em = new THREE.Mesh(new THREE.SphereGeometry(0.16, 10, 8), new THREE.MeshStandardMaterial({ color: 0xff2a1e, emissive: 0xff2010, emissiveIntensity: 2.4 }));
      em.position.set(o.x, B.height - 1.2, o.z); this.group.add(em);
    }
  }

  private addDressing(quality: GraphicsQuality, glassMat: THREE.Material, darkMetalMat: THREE.Material): void {
    if (this.bundle.id === 'duel') return; // compact duel arena: dressing positions are BLACKSITE-tuned
    const barrelMat = new THREE.MeshStandardMaterial({ color: 0x5d6b4f, roughness: 0.6, metalness: 0.5 });
    const barrel = (x: number, z: number) => {
      const b = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.42, 1.15, 14), barrelMat);
      b.position.set(x, 0.58, z); b.castShadow = quality !== 'LOW'; this.group.add(b);
      for (const y of [0.3, 0.85]) {
        const rib = new THREE.Mesh(new THREE.TorusGeometry(0.43, 0.035, 6, 18), darkMetalMat);
        rib.rotation.x = Math.PI / 2; rib.position.set(x, y, z); this.group.add(rib);
      }
    };
    barrel(-34.6, -12); barrel(34.6, 12); barrel(11, -26.8); barrel(-16.4, 30.8);

    const signTex = (text: string, color: string) => canvasTexture(512, (g, s) => {
      g.fillStyle = '#101318'; g.fillRect(0, 0, s, s / 3);
      g.fillStyle = color; g.font = 'bold 74px Arial'; g.textAlign = 'center';
      g.fillText(text, s / 2, s / 6 + 26);
      g.fillStyle = 'rgba(255,255,255,.35)'; g.fillRect(20, s / 3 - 14, s - 40, 6);
    });
    const sign = (text: string, color: string, x: number, y: number, z: number, rotY: number, w = 6) => {
      const tex = signTex(text, color);
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, w / 3), new THREE.MeshStandardMaterial({ map: tex, emissive: 0xffffff, emissiveMap: tex, emissiveIntensity: 0.55, roughness: 0.6 }));
      m.position.set(x, y, z); m.rotation.y = rotY; this.group.add(m);
    };
    sign('REACTOR HALL', '#ff9a3d', 0, 4.6, -7.4, 0, 7);
    sign('SECURITY CORRIDOR', '#7fb8ff', -17.4, 4.4, 0, Math.PI / 2, 6);
    sign('ALPHA >>', '#ffb03d', 11.4, 4.2, -18, -Math.PI / 2, 5);
    sign('BRAVO >>', '#ffb03d', 11.4, 4.2, 18, -Math.PI / 2, 5);
    sign('RESEARCH WING', '#8fd6ff', 5, 4.4, -27.4, 0, 6);
    sign('CONTROL ROOM', '#8fd6ff', 2, 4.4, 27.4, Math.PI, 6);
    sign('ATTACKER SPAWN', '#ff7a1a', -35.9, 4.2, 0, Math.PI / 2, 6);
    sign('DEFENDER SPAWN', '#4da3ff', 35.9, 4.2, 0, -Math.PI / 2, 6);
    sign('MAINTENANCE', '#c8d2dc', -14, 3.4, 31.9, Math.PI, 5);

    // Wall consoles with live screens along research/control rooms
    const consoleScreen = canvasTexture(256, (g, s) => {
      g.fillStyle = '#06121e'; g.fillRect(0, 0, s, s);
      g.fillStyle = '#4da3ff'; g.font = 'bold 20px monospace'; g.fillText('BLACKSITE SYS', 14, 32);
      g.strokeStyle = '#2b6ea8'; g.lineWidth = 2;
      for (let i = 0; i < 6; i++) {
        g.beginPath();
        for (let x = 0; x < s; x += 8) g.lineTo(x, 90 + i * 26 + Math.sin(x * 0.05 + i) * 9);
        g.stroke();
      }
      g.fillStyle = '#ff7a1a'; g.fillText('X-CORE : ARMED', 14, s - 18);
    });
    const consoleAt = (x: number, z: number, rotY: number) => {
      const grp = new THREE.Group(); grp.position.set(x, 0, z); grp.rotation.y = rotY;
      const body = new THREE.Mesh(new THREE.BoxGeometry(2.4, 1.0, 0.7), darkMetalMat); body.position.y = 0.5; grp.add(body);
      const scr = new THREE.Mesh(new THREE.PlaneGeometry(2.1, 1.5), new THREE.MeshStandardMaterial({ map: consoleScreen, emissive: 0x9fd0ff, emissiveMap: consoleScreen, emissiveIntensity: 0.8 }));
      scr.position.set(0, 1.75, 0.05); scr.rotation.x = -0.18; grp.add(scr);
      const glass = new THREE.Mesh(new THREE.PlaneGeometry(2.1, 1.5), glassMat);
      glass.position.set(0, 1.75, 0.09); glass.rotation.x = -0.18; grp.add(glass);
      this.group.add(grp);
    };
    consoleAt(5, -27.2, 0); consoleAt(8.5, -27.2, 0); consoleAt(2, 27.2, Math.PI); consoleAt(-2.5, 27.2, Math.PI);
    consoleAt(-35.4, -6, Math.PI / 2); consoleAt(35.4, 6, -Math.PI / 2);

    // Extra dressing removed for a cleaner map (cables/sandbags/oil/junction clutter cut).
    return;
    // ---- Extra industrial dressing (disabled) ----
    const rubberMat = new THREE.MeshStandardMaterial({ color: 0x141518, roughness: 0.92, metalness: 0.05 });
    const cableRun = (pts: [number, number][]): void => {
      const curve = new THREE.CatmullRomCurve3(pts.map(([x, z]) => new THREE.Vector3(x, 0.05, z)));
      const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 40, 0.04, 7), rubberMat);
      tube.receiveShadow = true;
      this.group.add(tube);
    };
    cableRun([[-32, -30.6], [-16, -31.0], [0, -30.6], [16, -31.0], [30, -30.6]]);
    cableRun([[-30, 30.8], [-12, 31.1], [4, 30.7], [22, 31.0]]);
    cableRun([[-3.5, -5.5], [-1, -11], [1.5, -16], [3, -21]]);
    cableRun([[34.9, -8], [34.9, 0], [34.9, 8]]);

    const oilMat = new THREE.MeshStandardMaterial({ color: 0x0a0b0c, roughness: 0.16, metalness: 0.25, transparent: true, opacity: 0.62, envMapIntensity: 1.2 });
    const oilStain = (x: number, z: number, r: number): void => {
      const m = new THREE.Mesh(new THREE.CircleGeometry(r, 22), oilMat);
      m.rotation.x = -Math.PI / 2; m.position.set(x, 0.015, z); m.receiveShadow = true;
      this.group.add(m);
    };
    oilStain(-10, -20.6, 1.5); oilStain(-10, 20.6, 1.3); oilStain(3, -23.5, 1.1); oilStain(4, 21.5, 1.4); oilStain(-23, 27.8, 1.2); oilStain(18, -26.8, 1.0);

    // Ventilation grilles with angled slats.
    const vent = (x: number, y: number, z: number, rotY: number): void => {
      const grp = new THREE.Group(); grp.position.set(x, y, z); grp.rotation.y = rotY;
      const frame = new THREE.Mesh(new THREE.BoxGeometry(2.0, 1.15, 0.16), darkMetalMat); grp.add(frame);
      for (let i = 0; i < 5; i++) {
        const slat = new THREE.Mesh(new THREE.BoxGeometry(1.75, 0.1, 0.05), new THREE.MeshStandardMaterial({ color: 0x59616a, roughness: 0.5, metalness: 0.8 }));
        slat.position.set(0, -0.42 + i * 0.21, 0.1); slat.rotation.x = 0.55; grp.add(slat);
      }
      this.group.add(grp);
    };
    vent(-12, 3.9, -31.85, 0); vent(-12, 3.9, 31.85, Math.PI);
    vent(35.85, 3.9, -12, -Math.PI / 2); vent(35.85, 3.9, 12, -Math.PI / 2); vent(-35.85, 3.9, 12, Math.PI / 2);

    // Junction boxes with status LEDs on perimeter walls.
    const junction = (x: number, y: number, z: number, rotY: number, ledColor: number): void => {
      const grp = new THREE.Group(); grp.position.set(x, y, z); grp.rotation.y = rotY;
      const box = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.75, 0.18), darkMetalMat); grp.add(box);
      const led = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.09, 0.04),
        new THREE.MeshStandardMaterial({ color: ledColor, emissive: ledColor, emissiveIntensity: 2.2 }));
      led.position.set(0.12, 0.2, 0.11); grp.add(led);
      const conduit = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 1.6, 8), darkMetalMat);
      conduit.position.set(0, 1.05, 0); grp.add(conduit);
      this.group.add(grp);
    };
    junction(-18, 1.7, -31.85, 0, 0x39d98a); junction(10, 1.7, -31.85, 0, 0xffb03d);
    junction(-18, 1.7, 31.85, Math.PI, 0x39d98a); junction(35.85, 1.7, -4, -Math.PI / 2, 0x4da3ff);
    junction(-35.85, 1.7, 6, Math.PI / 2, 0x39d98a); junction(0, 1.7, -31.85, 0, 0xff4747);

    // Fire extinguishers against walls near spawns/terminals.
    const extinguisher = (x: number, z: number): void => {
      const grp = new THREE.Group(); grp.position.set(x, 0, z);
      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.1, 0.46, 12),
        new THREE.MeshStandardMaterial({ color: 0xb02020, roughness: 0.35, metalness: 0.5, envMapIntensity: 0.8 }));
      body.position.y = 0.23; grp.add(body);
      const top = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.05, 0.12, 8), darkMetalMat);
      top.position.y = 0.52; grp.add(top);
      const hose = new THREE.Mesh(new THREE.TorusGeometry(0.11, 0.022, 6, 14, Math.PI * 1.4), rubberMat);
      hose.position.set(0.1, 0.42, 0); hose.rotation.z = -0.6; grp.add(hose);
      this.group.add(grp);
    };
    extinguisher(-35.5, -3); extinguisher(35.5, 3); extinguisher(-16.7, -25); extinguisher(11.2, 26.5); extinguisher(-16.7, 25);

    // Sandbag stacks tight against perimeter/site walls (visual cover only, no collision change).
    if (quality !== 'LOW') {
      const bagMat = new THREE.MeshStandardMaterial({ color: 0x4d4f3a, roughness: 1.0, metalness: 0.0 });
      const bagGeo = new THREE.SphereGeometry(0.5, 12, 9);
      const sandbags = (x: number, z: number, rotY: number, rows = 3): void => {
        const grp = new THREE.Group(); grp.position.set(x, 0, z); grp.rotation.y = rotY;
        for (let r = 0; r < rows; r++) {
          for (let cIdx = -1; cIdx <= 1; cIdx++) {
            const bag = new THREE.Mesh(bagGeo, bagMat);
            bag.scale.set(1.15, 0.42, 0.62);
            bag.position.set(cIdx * 0.62 + (r % 2 ? 0.16 : -0.1), 0.2 + r * 0.3, (r % 2 ? 0.12 : -0.05));
            bag.rotation.y = (cIdx * 0.14) + (r % 2 ? 0.2 : -0.12);
            bag.castShadow = true; bag.receiveShadow = true;
            grp.add(bag);
          }
        }
        this.group.add(grp);
      };
      sandbags(31.5, -26.9, 0); sandbags(31.5, 26.9, 0);
      sandbags(-34.9, -22, Math.PI / 2); sandbags(-34.9, 22, Math.PI / 2);
      sandbags(17, -26.9, 0, 2); sandbags(17, 26.9, 0, 2);
    }
  }

  // ------------------------------------------------------------------ runtime controls
  setDoor(id: DoorId, open: boolean): void {
    const d = this.doors.get(id); if (d) d.target = open ? 1 : 0;
    const scr = this.terminalScreens.get(id === 'door_security' ? 'term_security' : id === 'door_alpha' ? 'term_alpha' : 'term_bravo');
    if (scr) { scr.emissive.setHex(open ? 0xff6a00 : 0x2bd67f); }
  }

  setCover(id: string, raised: boolean): void {
    const c = this.covers.get(id); if (c) c.target = raised ? 1 : 0;
  }

  breach(id: string): void {
    const grp = this.breachPanels.get(id);
    if (grp) grp.visible = false;
  }
  resetBreach(id: string): void {
    const grp = this.breachPanels.get(id);
    if (grp) grp.visible = true;
  }

  setLights(on: boolean): void {
    this.lightsOnState = on;
    const k = on ? 1 : 0.16;
    this.ambient.intensity = 0.34 * (on ? 1 : 0.35);
    this.hemi.intensity = 0.3 * k + 0.06;
    for (const m of this.stripMats) m.emissiveIntensity = on ? 2.2 : 0.15;
    this.pointLights.forEach((pl, i) => { if (i > 2) pl.intensity = (i < 5 ? 18 : 26) * k; });
    for (const m of this.shaftMats) m.opacity = on ? (m.userData.baseOpacity as number) : 0;
    if (this.dust) (this.dust.material as THREE.PointsMaterial).opacity = on ? 0.32 : 0.07;
    const scr = this.terminalScreens.get('term_lights');
    if (scr) scr.emissive.setHex(on ? 0x2bd67f : 0x8a2b1d);
  }

  pingSensor(id: string): void {
    const s = this.sensorMeshes.get(id);
    if (s) s.pulse = 1;
  }
  setSensorPower(id: string, on: boolean): void {
    const s = this.sensorMeshes.get(id);
    if (s) s.led.emissiveIntensity = on ? 1.8 : 0.15;
  }

  setObjectiveState(siteId: string, mode: 'idle' | 'planted' | 'defused' | 'detonated'): void {
    const mat = this.objectiveCores.get(siteId);
    if (!mat) return;
    if (mode === 'planted') { mat.emissive.setHex(0xff2200); mat.emissiveIntensity = 3.4; }
    else if (mode === 'detonated') { mat.emissive.setHex(0xffffff); mat.emissiveIntensity = 5; }
    else { mat.emissive.setHex(0xff7a00); mat.emissiveIntensity = 2.2; }
  }

  update(dt: number): void {
    this.time += dt;
    for (const d of this.doors.values()) {
      d.t += (d.target - d.t) * Math.min(1, dt * 3.2);
      if (Math.abs(d.target - d.t) < 0.002) d.t = d.target;
      d.panel.position.lerpVectors(d.closedPos, d.openPos, d.t);
    }
    for (const c of this.covers.values()) {
      c.t += (c.target - c.t) * Math.min(1, dt * 2.6);
      if (Math.abs(c.target - c.t) < 0.002) c.t = c.target;
      c.panel.position.y = c.loweredY + (c.raisedY - c.loweredY) * c.t;
    }
    if (this.reactorCoreMat) this.reactorCoreMat.emissiveIntensity = 2.2 + Math.sin(this.time * 2.4) * 0.5;
    if (this.reactorLightRef) this.reactorLightRef.intensity = 56 + Math.sin(this.time * 2.4) * 11;
    // Faulty south-lane fitting: random dropouts with fast buzzing recovery.
    if (this.faultyLight && this.faultyMat && this.lightsOnState) {
      this.flickerTimer -= dt;
      if (this.flickerTimer <= 0) {
        this.flickerLevel = Math.random() < 0.14 ? 0.12 + Math.random() * 0.3 : 1;
        this.flickerTimer = this.flickerLevel < 1 ? 0.04 + Math.random() * 0.22 : 0.6 + Math.random() * 2.4;
      }
      const buzz = this.flickerLevel < 1 ? 0.75 + Math.random() * 0.25 : 1;
      this.faultyLight.intensity = 26 * this.flickerLevel * buzz;
      this.faultyMat.emissiveIntensity = 2.2 * this.flickerLevel * buzz;
    }
    // Dust drift: slow fall with gentle lateral sway, wrapped at the floor.
    if (this.dust && this.dustSpeeds && dt > 0) {
      const pos = this.dust.geometry.getAttribute('position') as THREE.BufferAttribute;
      const n = pos.count;
      for (let i = 0; i < n; i++) {
        let y = pos.getY(i) - this.dustSpeeds[i] * dt;
        if (y < 0.06) y = 7.2;
        pos.setY(i, y);
        pos.setX(i, pos.getX(i) + Math.sin(this.time * 0.4 + i * 1.7) * dt * 0.03);
      }
      pos.needsUpdate = true;
    }
    this.reactorRings.forEach((r, i) => { r.rotation.z = this.time * (0.25 + i * 0.12) * (i % 2 ? -1 : 1); });
    for (const [, s] of this.sensorMeshes) {
      if (s.pulse > 0) {
        s.pulse = Math.max(0, s.pulse - dt * 0.55);
        (s.ring.material as THREE.MeshBasicMaterial).opacity = s.pulse * 0.75;
        s.ring.scale.setScalar(1 + (1 - s.pulse) * 0.15);
        s.led.emissiveIntensity = 1.8 + s.pulse * 5;
      }
    }
    const blink = Math.sin(this.time * 5) > 0 ? 2.6 : 0.4;
    for (const [, lamps] of this.breachLights) {
      for (const l of lamps) (l.material as THREE.MeshStandardMaterial).emissiveIntensity = blink;
    }
    for (const [, ring] of this.objectiveRings) {
      ring.rotation.z = this.time * 0.7;
    }
  }
}
