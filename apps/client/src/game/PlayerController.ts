import type { BoxCollider } from '@shared/types.js';
import { moveBody, type BodyState } from './Collision.js';

export interface PlayerInputState {
  forward: boolean; back: boolean; left: boolean; right: boolean;
  sprint: boolean; crouch: boolean; jumpPressed: boolean;
}

/**
 * First-person controller: pointer-lock mouse look (compass yawDeg convention:
 * 0 = facing -Z/north, 90 = facing +X/east), WASD with acceleration/friction
 * tuned for precise competitive movement (no floaty air drift), sprint/crouch/jump.
 */
export class PlayerController {
  body: BodyState = { x: -33, y: 0, z: 0, vy: 0, grounded: true };
  yawDeg = 90;
  pitchDeg = 0;
  velocity = { x: 0, z: 0 };
  crouching = false;
  sprinting = false;
  moving = false;
  grounded = true;
  private keys = new Set<string>();
  private onMouseMove = (e: MouseEvent) => {
    if (document.pointerLockElement !== this.lockTarget) return;
    const s = this.sensitivity * 0.11; // degrees per pixel at 1.0
    this.yawDeg = (this.yawDeg + e.movementX * s + 360) % 360;
    const dy = this.invertY ? -e.movementY : e.movementY;
    this.pitchDeg = Math.max(-89, Math.min(89, this.pitchDeg - dy * s));
  };
  private onKeyDown = (e: KeyboardEvent) => { this.keys.add(e.code); if (e.code === 'Space') e.preventDefault(); };
  private onKeyUp = (e: KeyboardEvent) => { this.keys.delete(e.code); };
  private lockTarget: HTMLElement | null = null;
  sensitivity = 1;
  invertY = false;
  /** Fired callbacks for audio: 'footstep' | 'jump' | 'land' */
  onEvent: ((kind: 'footstep' | 'jump' | 'land', running: boolean, crouched: boolean) => void) | null = null;
  private stepAcc = 0;
  private wasGrounded = true;

  attach(canvas: HTMLElement): void {
    this.lockTarget = canvas;
    document.addEventListener('mousemove', this.onMouseMove);
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
  }

  detach(): void {
    document.removeEventListener('mousemove', this.onMouseMove);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
  }

  clearKeys(): void { this.keys.clear(); }

  isLocked(): boolean { return this.lockTarget !== null && document.pointerLockElement === this.lockTarget; }

  teleport(x: number, z: number, yawDeg: number): void {
    this.body = { x, y: 0, z, vy: 0, grounded: true };
    this.yawDeg = ((yawDeg % 360) + 360) % 360;
    this.pitchDeg = 0;
    this.velocity = { x: 0, z: 0 };
    this.crouching = false; this.sprinting = false;
  }

  get eyeHeight(): number { return this.crouching ? 1.12 : 1.62; }
  get height(): number { return this.crouching ? 1.25 : 1.8; }
  get eyePos(): { x: number; y: number; z: number } { return { x: this.body.x, y: this.body.y + this.eyeHeight, z: this.body.z }; }

  /** Unit forward/right on XZ from compass yaw. */
  forwardVec(): { x: number; z: number } {
    const r = (this.yawDeg * Math.PI) / 180;
    return { x: Math.sin(r), z: -Math.cos(r) };
  }
  rightVec(): { x: number; z: number } {
    const r = (this.yawDeg * Math.PI) / 180;
    return { x: Math.cos(r), z: Math.sin(r) };
  }
  /** 3D look direction including pitch (for shooting). */
  lookDir(): { x: number; y: number; z: number } {
    const yaw = (this.yawDeg * Math.PI) / 180;
    const pitch = (this.pitchDeg * Math.PI) / 180;
    const cp = Math.cos(pitch);
    return { x: Math.sin(yaw) * cp, y: Math.sin(pitch), z: -Math.cos(yaw) * cp };
  }

  input(): PlayerInputState {
    return {
      forward: this.keys.has('KeyW'), back: this.keys.has('KeyS'),
      left: this.keys.has('KeyA'), right: this.keys.has('KeyD'),
      sprint: this.keys.has('ShiftLeft') || this.keys.has('ShiftRight'),
      crouch: this.keys.has('ControlLeft') || this.keys.has('ControlRight') || this.keys.has('KeyC'),
      jumpPressed: this.keys.has('Space'),
    };
  }

  keyDown(code: string): boolean { return this.keys.has(code); }

  update(dt: number, colliders: readonly BoxCollider[], opts: { speedFactor: number; canSprint: boolean; frozen: boolean }): void {
    const inp = this.input();
    const fwd = this.forwardVec(), right = this.rightVec();
    let wishX = 0, wishZ = 0;
    if (!opts.frozen) {
      if (inp.forward) { wishX += fwd.x; wishZ += fwd.z; }
      if (inp.back) { wishX -= fwd.x * 0.85; wishZ -= fwd.z * 0.85; }
      if (inp.right) { wishX += right.x; wishZ += right.z; }
      if (inp.left) { wishX -= right.x; wishZ -= right.z; }
    }
    const wishLen = Math.hypot(wishX, wishZ);
    if (wishLen > 0.001) { wishX /= wishLen; wishZ /= wishLen; }

    this.crouching = inp.crouch && !opts.frozen;
    const wantSprint = inp.sprint && opts.canSprint && inp.forward && !this.crouching;
    this.sprinting = wantSprint;

    const baseSpeed = this.crouching ? 2.5 : this.sprinting ? 7.3 : 4.7;
    const speed = baseSpeed * opts.speedFactor;
    const tx = wishX * speed, tz = wishZ * speed;

    const accel = this.body.grounded ? 26 : 3.2; // ground is responsive, air has limited control
    const blend = Math.min(1, accel * dt / Math.max(1, speed));
    const blendF = this.body.grounded ? Math.min(1, dt * 12) : Math.min(1, dt * 1.1);
    void blend;
    this.velocity.x += (tx - this.velocity.x) * blendF;
    this.velocity.z += (tz - this.velocity.z) * blendF;

    if (!opts.frozen && inp.jumpPressed && this.body.grounded) {
      this.body.vy = 5.6;
      this.body.grounded = false;
      this.onEvent?.('jump', this.sprinting, this.crouching);
    }

    const beforeY = this.body.y;
    const wasAir = !this.body.grounded;
    moveBody(colliders, this.body, this.velocity.x * dt, this.velocity.z * dt, 0.42, this.height, -21, dt);
    this.grounded = this.body.grounded;
    if (wasAir && this.body.grounded && this.body.vy === 0) {
      this.onEvent?.('land', this.sprinting, this.crouching);
      void beforeY;
    }
    this.wasGrounded = this.grounded;

    const hSpeed = Math.hypot(this.velocity.x, this.velocity.z);
    this.moving = hSpeed > 0.6;
    if (this.grounded && this.moving) {
      this.stepAcc += hSpeed * dt;
      const stride = this.crouching ? 1.5 : this.sprinting ? 2.9 : 2.1;
      if (this.stepAcc >= stride) {
        this.stepAcc = 0;
        this.onEvent?.('footstep', this.sprinting, this.crouching);
      }
    }
    // Syncing a stale flag when frozen still zeroes velocity targets above.
    void this.wasGrounded;
  }
}
