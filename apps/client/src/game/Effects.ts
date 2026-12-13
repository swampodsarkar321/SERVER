import * as THREE from 'three';

/** Pooled tracers, impact sparks/debris and smoke puffs — zero allocation in the hot loop. */
export class Effects {
  private group = new THREE.Group();
  private tracers: { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; life: number; maxLife: number }[] = [];
  private sparks: { pts: THREE.Points; vel: Float32Array; life: number; maxLife: number }[] = [];
  private smokePool: { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; life: number; maxLife: number; grow: number }[] = [];

  constructor(scene: THREE.Scene) {
    scene.add(this.group);
    const tracerGeo = new THREE.CylinderGeometry(0.008, 0.008, 1, 5, 1, true);
    tracerGeo.rotateX(Math.PI / 2); // align Z axis with length
    tracerGeo.translate(0, 0, 0.5);
    for (let i = 0; i < 64; i++) {
      const mat = new THREE.MeshBasicMaterial({ color: 0xffc46b, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false });
      const mesh = new THREE.Mesh(tracerGeo, mat);
      mesh.visible = false; mesh.frustumCulled = false;
      this.group.add(mesh);
      this.tracers.push({ mesh, mat, life: 0, maxLife: 0.06 });
    }
    for (let i = 0; i < 10; i++) {
      const mat = new THREE.MeshBasicMaterial({ color: 0x9aa3ad, transparent: true, opacity: 0, depthWrite: false });
      const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.5, 10, 8), mat);
      mesh.visible = false;
      this.group.add(mesh);
      this.smokePool.push({ mesh, mat, life: 0, maxLife: 1, grow: 1.6 });
    }
  }

  tracer(from: THREE.Vector3, to: THREE.Vector3, color = 0xffc46b): void {
    const t = this.tracers.find((x) => x.life <= 0) ?? this.tracers[0];
    const len = from.distanceTo(to);
    t.mesh.visible = true;
    t.mesh.position.copy(from);
    t.mesh.lookAt(to);
    t.mesh.scale.set(1, 1, Math.max(0.1, len));
    t.mat.color.setHex(color);
    t.mat.opacity = 0.85;
    t.life = t.maxLife = 0.055 + Math.min(0.05, len * 0.0006);
  }

  impact(at: THREE.Vector3, normalish?: THREE.Vector3, color = 0xffd27a): void {
    // Reuse a spark pool slot
    let slot = this.sparks.find((s) => s.life <= 0);
    if (!slot) {
      const count = 26;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
      const mat = new THREE.PointsMaterial({ color, size: 0.045, transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false });
      const pts = new THREE.Points(geo, mat);
      pts.frustumCulled = false;
      this.group.add(pts);
      slot = { pts, vel: new Float32Array(count * 3), life: 0, maxLife: 0.35 };
      this.sparks.push(slot);
    }
    const pos = (slot.pts.geometry.getAttribute('position') as THREE.BufferAttribute);
    const n = normalish ?? new THREE.Vector3(0, 1, 0);
    for (let i = 0; i < pos.count; i++) {
      pos.setXYZ(i, at.x, at.y, at.z);
      const sp = 1 + Math.random() * 3.2;
      slot.vel[i * 3] = n.x * sp * 0.4 + (Math.random() - 0.5) * 3;
      slot.vel[i * 3 + 1] = Math.abs(n.y) * sp * 0.6 + Math.random() * 2.4;
      slot.vel[i * 3 + 2] = n.z * sp * 0.4 + (Math.random() - 0.5) * 3;
    }
    pos.needsUpdate = true;
    (slot.pts.material as THREE.PointsMaterial).color.setHex(color);
    (slot.pts.material as THREE.PointsMaterial).opacity = 1;
    slot.pts.visible = true;
    slot.life = slot.maxLife = 0.3 + Math.random() * 0.12;
  }

  explosion(at: THREE.Vector3): void {
    this.impact(at, new THREE.Vector3(0, 1, 0), 0xff8a3d);
    const s = this.smokePool.find((x) => x.life <= 0);
    if (s) {
      s.mesh.visible = true;
      s.mesh.position.copy(at).add(new THREE.Vector3(0, 0.5, 0));
      s.mesh.scale.setScalar(1.2);
      s.mat.opacity = 0.5;
      s.life = s.maxLife = 1.6;
      s.grow = 2.6;
    }
  }

  update(dt: number): void {
    for (const t of this.tracers) {
      if (t.life <= 0) continue;
      t.life -= dt;
      t.mat.opacity = Math.max(0, 0.85 * (t.life / t.maxLife));
      if (t.life <= 0) t.mesh.visible = false;
    }
    for (const s of this.sparks) {
      if (s.life <= 0) continue;
      s.life -= dt;
      const pos = s.pts.geometry.getAttribute('position') as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) {
        s.vel[i * 3 + 1] -= 9.5 * dt;
        pos.setXYZ(i,
          pos.getX(i) + s.vel[i * 3] * dt,
          Math.max(0.03, pos.getY(i) + s.vel[i * 3 + 1] * dt),
          pos.getZ(i) + s.vel[i * 3 + 2] * dt);
      }
      pos.needsUpdate = true;
      (s.pts.material as THREE.PointsMaterial).opacity = Math.max(0, s.life / s.maxLife);
      if (s.life <= 0) s.pts.visible = false;
    }
    for (const s of this.smokePool) {
      if (s.life <= 0) continue;
      s.life -= dt;
      const k = s.life / s.maxLife;
      s.mat.opacity = 0.42 * k;
      s.mesh.scale.addScalar(s.grow * dt * 0.35);
      s.mesh.position.y += dt * 0.5;
      if (s.life <= 0) s.mesh.visible = false;
    }
  }
}
