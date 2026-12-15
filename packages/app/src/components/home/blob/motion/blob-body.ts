export interface Perch {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly name: string | null;
}

export interface Bounds {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly floor: number;
}

export type BodyEvent =
  | { readonly kind: 'launched' }
  | { readonly kind: 'landed'; readonly perch: Perch | null }
  | { readonly kind: 'bounced'; readonly impact: number };

export const BLOB_PHYSICS = {
  gravity: 2600,
  bounce: 0.45,
  bounceAbove: 650,
  crouchSeconds: 0.14,
  crouchDepth: 0.32,
  launchKick: 2.2,
  landingSquashPer: 1 / 130,
  landingSquashMax: 12,
  spring: 420,
  damping: 13,
  throwSpeedCap: 3200,
  hopLift: 70,
} as const;

type Phase = 'sit' | 'crouch' | 'air' | 'drag';

export class BlobBody {
  x: number;
  y: number;
  vx = 0;
  vy = 0;
  squash = 0;
  tilt = 0;
  phase: Phase = 'sit';
  perch: Perch | null = null;
  private squashVelocity = 0;
  private target: { x: number; perch: Perch } | null = null;
  private thrown = false;
  private crouchLeft = 0;

  constructor(x: number, y: number) {
    this.x = x;
    this.y = y;
  }

  get busy(): boolean {
    return this.phase !== 'sit';
  }

  get heading(): Perch | null {
    return this.target?.perch ?? null;
  }

  hopTo(perch: Perch, x: number): boolean {
    if (this.busy) return false;
    this.target = { x, perch };
    this.phase = 'crouch';
    this.crouchLeft = BLOB_PHYSICS.crouchSeconds;
    return true;
  }

  grab(): void {
    this.phase = 'drag';
    this.perch = null;
    this.target = null;
  }

  dragTo(x: number, y: number, dt: number): void {
    const follow = Math.min(1, 30 * dt);
    const nx = this.x + (x - this.x) * follow;
    const ny = this.y + (y - this.y) * follow;
    this.vx = (nx - this.x) / Math.max(dt, 0.001);
    this.vy = (ny - this.y) / Math.max(dt, 0.001);
    this.x = nx;
    this.y = ny;
  }

  throw(vx: number, vy: number): void {
    const speed = Math.hypot(vx, vy);
    const scale = speed > BLOB_PHYSICS.throwSpeedCap ? BLOB_PHYSICS.throwSpeedCap / speed : 1;
    this.vx = vx * scale;
    this.vy = vy * scale;
    this.phase = 'air';
    this.thrown = true;
  }

  step(dt: number, perches: readonly Perch[], bounds: Bounds, lean = 0): BodyEvent | null {
    let event: BodyEvent | null = null;
    if (this.phase === 'crouch') {
      this.squashVelocity += (-BLOB_PHYSICS.crouchDepth - this.squash) * 60 * dt;
      this.crouchLeft -= dt;
      if (this.crouchLeft <= 0) event = this.launch();
    } else if (this.phase === 'air') {
      event = this.fall(dt, perches, bounds);
    } else if (this.phase === 'sit' && this.perch === null) {
      this.vx *= 0.02 ** dt;
      this.x += this.vx * dt;
    }
    this.settleShape(dt, lean);
    return event;
  }

  private launch(): BodyEvent {
    const target = this.target;
    if (target === null) {
      this.phase = 'sit';
      return { kind: 'launched' };
    }
    const g = BLOB_PHYSICS.gravity;
    const top = target.perch.top;
    const apex =
      Math.min(this.y, top) - (BLOB_PHYSICS.hopLift + Math.abs(target.x - this.x) * 0.08);
    const vy = -Math.sqrt(2 * g * (this.y - apex));
    const flight = -vy / g + Math.sqrt((2 * (top - apex)) / g);
    this.vx = (target.x - this.x) / flight;
    this.vy = vy;
    this.phase = 'air';
    this.thrown = false;
    this.perch = null;
    this.squashVelocity += BLOB_PHYSICS.launchKick;
    return { kind: 'launched' };
  }

  private fall(dt: number, perches: readonly Perch[], bounds: Bounds): BodyEvent | null {
    const g = BLOB_PHYSICS.gravity;
    const fromX = this.x;
    const fromY = this.y;
    const fromVx = this.vx;
    const fromVy = this.vy;
    const wall = this.thrown ? this.wallContact(dt, bounds) : null;
    const xAt = (t: number) =>
      wall === null || t <= wall.at ? fromX + fromVx * t : wall.x + wall.vx * (t - wall.at);
    this.y += fromVy * dt + 0.5 * g * dt * dt;
    this.vy += g * dt;
    if (this.thrown && this.y < bounds.top && this.vy < 0) {
      this.y = bounds.top;
      this.vy = -this.vy * 0.4;
    }
    let landing: { perch: Perch; at: number } | null = null;
    if (this.vy > 0) {
      const candidates = this.thrown || this.target === null ? perches : [this.target.perch];
      for (const perch of candidates) {
        if (fromY > perch.top || this.y < perch.top) continue;
        const at = (-fromVy + Math.sqrt(fromVy * fromVy + 2 * g * (perch.top - fromY))) / g;
        const x = xAt(at);
        if (x >= perch.left && x <= perch.right) {
          landing = { perch, at };
          break;
        }
      }
    }
    const until = landing?.at ?? dt;
    this.x = xAt(until);
    if (wall !== null && wall.at <= until) {
      this.vx = wall.vx;
      this.squashVelocity -= 2;
    }
    if (landing !== null) return this.land(landing.perch, landing.perch.top, this.x);
    if (this.vy > 0 && this.y >= bounds.floor) return this.land(null, bounds.floor, this.x);
    return null;
  }

  private wallContact(dt: number, bounds: Bounds): { at: number; x: number; vx: number } | null {
    const toX = this.x + this.vx * dt;
    if (toX >= bounds.left && toX <= bounds.right) return null;
    const fromLeft = toX < bounds.left;
    const x = fromLeft ? bounds.left : bounds.right;
    const startsOutside = fromLeft ? this.x <= x : this.x >= x;
    return {
      at: startsOutside ? 0 : (x - this.x) / this.vx,
      x,
      vx: (fromLeft ? 1 : -1) * Math.abs(this.vx) * 0.6,
    };
  }

  private land(perch: Perch | null, top: number, x: number): BodyEvent {
    const impact = this.vy;
    this.x = x;
    this.y = top;
    this.squashVelocity -= Math.min(
      impact * BLOB_PHYSICS.landingSquashPer,
      BLOB_PHYSICS.landingSquashMax,
    );
    if (this.thrown && impact > BLOB_PHYSICS.bounceAbove) {
      this.vy = -impact * BLOB_PHYSICS.bounce;
      this.vx *= 0.8;
      return { kind: 'bounced', impact };
    }
    if (this.target !== null && perch === this.target.perch) this.x = this.target.x;
    this.vx = 0;
    this.vy = 0;
    this.phase = 'sit';
    this.perch = perch;
    this.thrown = false;
    this.target = null;
    return { kind: 'landed', perch };
  }

  private settleShape(dt: number, lean: number): void {
    if (this.phase === 'air') {
      const stretch = Math.max(
        -0.12,
        Math.min(0.28, (-this.vy / BLOB_PHYSICS.gravity) * 0.55 + Math.abs(this.vx) / 9000),
      );
      this.squashVelocity += ((stretch - this.squash) * 40 - this.squashVelocity * 4) * dt * 10;
    } else if (this.phase === 'drag') {
      const stretch = Math.min(Math.hypot(this.vx, this.vy) / 3500, 0.3);
      this.squashVelocity += ((stretch - this.squash) * 60 - this.squashVelocity * 6) * dt * 10;
    } else if (this.phase === 'sit') {
      this.squashVelocity +=
        (-BLOB_PHYSICS.spring * this.squash - BLOB_PHYSICS.damping * this.squashVelocity) * dt;
    }
    this.squash = Math.max(-0.45, Math.min(0.5, this.squash + this.squashVelocity * dt));
    const moving = this.phase === 'air' || this.phase === 'drag';
    const tiltTo = moving ? Math.max(-28, Math.min(28, this.vx * 0.018)) : lean;
    this.tilt += (tiltTo - this.tilt) * Math.min(1, 10 * dt);
  }
}
