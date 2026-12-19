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
  wallRestitution: 0.6,
  ceilingRestitution: 0.4,
  floorFriction: 0.85,
  impactFriction: 0.18,
  crouchSeconds: 0.14,
  crouchDepth: 0.22,
  launchKick: 2.2,
  compressionPer: 1 / 130,
  compressionMax: 12,
  spring: 420,
  damping: 13,
  rippleRate: 1.7,
  throwSpeedCap: 3200,
  hopLift: 70,
} as const;

type Phase = 'sit' | 'crouch' | 'air' | 'drag' | 'slide';

const MAX_CONTACTS_PER_FRAME = 8;
const SLIDE_DECELERATION = BLOB_PHYSICS.floorFriction * BLOB_PHYSICS.gravity;
const DAMPED_FREQUENCY = Math.sqrt(BLOB_PHYSICS.spring - (BLOB_PHYSICS.damping / 2) ** 2);

function slow(velocity: number, loss: number): number {
  return Math.abs(velocity) <= loss ? 0 : velocity - Math.sign(velocity) * loss;
}

class DampedSpring {
  value = 0;
  velocity = 0;

  step(dt: number, rest: number): void {
    const { damping, spring } = BLOB_PHYSICS;
    const offset = this.value - rest;
    const decay = Math.exp((-damping * dt) / 2);
    const cos = Math.cos(DAMPED_FREQUENCY * dt);
    const sin = Math.sin(DAMPED_FREQUENCY * dt) / DAMPED_FREQUENCY;
    this.value = rest + decay * (offset * cos + (this.velocity + (damping * offset) / 2) * sin);
    this.velocity =
      decay * (this.velocity * cos - (spring * offset + (damping * this.velocity) / 2) * sin);
  }
}

export class BlobBody {
  x: number;
  y: number;
  vx = 0;
  vy = 0;
  phase: Phase = 'sit';
  perch: Perch | null = null;
  private readonly strain = new DampedSpring();
  private readonly pitch = new DampedSpring();
  private readonly rippleX = new DampedSpring();
  private readonly rippleY = new DampedSpring();
  private target: { x: number; perch: Perch } | null = null;
  private crouchLeft = 0;

  constructor(x: number, y: number) {
    this.x = x;
    this.y = y;
  }

  get busy(): boolean {
    return this.phase !== 'sit';
  }

  get squash(): number {
    return Math.max(-0.4, Math.min(0.5, this.strain.value));
  }

  get tilt(): number {
    return Math.max(-28, Math.min(28, this.pitch.value));
  }

  get bulgeX(): number {
    return this.rippleX.value;
  }

  get bulgeY(): number {
    return this.rippleY.value;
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
    const follow = 1 - Math.exp(-40 * dt);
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
    this.target = null;
    this.perch = null;
  }

  step(dt: number, perches: readonly Perch[], bounds: Bounds, lean = 0): BodyEvent | null {
    let event: BodyEvent | null = null;
    if (this.phase === 'crouch') {
      const held = Math.min(dt, this.crouchLeft);
      this.settleShape(held, lean);
      dt -= held;
      this.crouchLeft -= held;
      if (this.crouchLeft === 0) event = this.launch();
    }
    if (this.target === null && (this.phase === 'air' || this.phase === 'slide')) {
      this.x = Math.max(bounds.left, Math.min(this.x, bounds.right));
      if (bounds.right <= bounds.left) this.vx = 0;
      this.y =
        this.phase === 'slide'
          ? bounds.floor
          : Math.min(bounds.floor, Math.max(bounds.top, this.y));
    }

    for (let hits = 0; dt > 0 && hits < MAX_CONTACTS_PER_FRAME; hits++) {
      if (this.phase !== 'air' && this.phase !== 'slide') {
        this.settleShape(dt, lean);
        break;
      }
      const free = this.target === null;
      const wall = this.vx < 0 ? bounds.left : bounds.right;
      const wallAt = free && this.vx !== 0 ? this.timeToWall(wall) : Infinity;
      const ceilingAt =
        free && this.vy < 0 && bounds.top < bounds.floor
          ? this.timeToCeiling(bounds.top)
          : Infinity;
      const limit = Math.min(dt, wallAt, ceilingAt);
      const landing = this.phase === 'air' ? this.firstLanding(limit, perches, bounds.floor) : null;
      const until = landing?.at ?? limit;
      if (this.phase === 'slide') {
        this.slide(until);
      } else {
        this.settleShape(until, lean);
        this.x += this.vx * until;
        this.y += this.vy * until + 0.5 * BLOB_PHYSICS.gravity * until ** 2;
        this.vy += BLOB_PHYSICS.gravity * until;
      }
      dt -= until;
      if (until === wallAt) {
        this.x = wall;
        this.compress('x', this.vx);
        this.vx *= -BLOB_PHYSICS.wallRestitution;
      }
      if (until === ceilingAt) {
        this.y = bounds.top;
        this.compress('y', this.vy);
        this.vy *= -BLOB_PHYSICS.ceilingRestitution;
      }
      if (landing !== null) {
        this.y = landing.perch?.top ?? bounds.floor;
        event = this.land(landing.perch);
      }
    }
    return event;
  }

  private launch(): BodyEvent {
    const target = this.target;
    if (target === null) {
      this.phase = 'sit';
      return { kind: 'launched' };
    }
    const { gravity } = BLOB_PHYSICS;
    const top = target.perch.top;
    const apex =
      Math.min(this.y, top) - (BLOB_PHYSICS.hopLift + Math.abs(target.x - this.x) * 0.08);
    const vy = -Math.sqrt(2 * gravity * (this.y - apex));
    const flight = -vy / gravity + Math.sqrt((2 * (top - apex)) / gravity);
    this.vx = (target.x - this.x) / flight;
    this.vy = vy;
    this.phase = 'air';
    this.perch = null;
    this.strain.velocity += BLOB_PHYSICS.launchKick;
    return { kind: 'launched' };
  }

  private slide(dt: number): void {
    const moving = Math.min(dt, Math.abs(this.vx) / SLIDE_DECELERATION);
    this.settleShape(moving, 0);
    const vx = slow(this.vx, SLIDE_DECELERATION * dt);
    this.x += ((this.vx + vx) * moving) / 2;
    this.vx = vx;
    if (vx === 0) {
      this.phase = 'sit';
      this.settleShape(dt - moving, 0);
    }
  }

  private firstLanding(limit: number, perches: readonly Perch[], floor: number) {
    const floorAt = this.timeToLand(Math.max(this.y, floor));
    let landing: { at: number; perch: Perch | null } | null =
      floorAt <= limit ? { at: floorAt, perch: null } : null;
    for (const perch of this.target ? [this.target.perch] : perches) {
      if (this.y > perch.top) continue;
      const at = this.timeToLand(perch.top);
      if (at > (landing?.at ?? limit)) continue;
      const x = this.x + this.vx * at;
      if (x >= perch.left && x <= perch.right) landing = { at, perch };
    }
    return landing;
  }

  private timeToWall(wall: number): number {
    const distance = Math.abs(wall - this.x);
    const speed = Math.abs(this.vx);
    if (this.phase !== 'slide') return distance / speed;
    const squared = speed ** 2 - 2 * SLIDE_DECELERATION * distance;
    return squared < 0 ? Infinity : (2 * distance) / (speed + Math.sqrt(squared));
  }

  private timeToCeiling(top: number): number {
    const { gravity } = BLOB_PHYSICS;
    const squared = this.vy ** 2 - 2 * gravity * (this.y - top);
    return squared <= 0 ? Infinity : (-this.vy - Math.sqrt(squared)) / gravity;
  }

  private timeToLand(top: number): number {
    const { gravity } = BLOB_PHYSICS;
    return (Math.sqrt(this.vy ** 2 + 2 * gravity * (top - this.y)) - this.vy) / gravity;
  }

  private land(perch: Perch | null): BodyEvent {
    const impact = this.vy;
    this.compress('y', impact);
    if (this.target === null && impact > BLOB_PHYSICS.bounceAbove) {
      this.vy = -impact * BLOB_PHYSICS.bounce;
      this.vx = slow(this.vx, BLOB_PHYSICS.impactFriction * (impact - this.vy));
      return { kind: 'bounced', impact };
    }
    if (this.target !== null && perch === this.target.perch) this.x = this.target.x;
    this.vx =
      this.target === null && perch === null
        ? slow(this.vx, BLOB_PHYSICS.impactFriction * impact)
        : 0;
    this.vy = 0;
    this.phase = this.vx === 0 ? 'sit' : 'slide';
    this.perch = perch;
    this.target = null;
    return { kind: 'landed', perch };
  }

  private compress(axis: 'x' | 'y', speed: number): void {
    const impulse = Math.min(
      Math.abs(speed) * BLOB_PHYSICS.compressionPer,
      BLOB_PHYSICS.compressionMax,
    );
    this.strain.velocity += axis === 'x' ? impulse : -impulse;
    const wave = axis === 'x' ? this.rippleX : this.rippleY;
    wave.velocity += Math.sign(speed) * impulse;
  }

  private settleShape(dt: number, lean: number): void {
    const pull = this.phase === 'drag' ? 1 / Math.max(3500, Math.hypot(this.vx, this.vy) / 0.3) : 0;
    this.rippleX.step(dt * BLOB_PHYSICS.rippleRate, -this.vx * pull);
    this.rippleY.step(dt * BLOB_PHYSICS.rippleRate, -this.vy * pull);
    const rest =
      this.phase === 'crouch'
        ? -BLOB_PHYSICS.crouchDepth
        : (Math.abs(this.vy) - Math.abs(this.vx)) * pull;
    this.strain.step(dt, rest);
    const tiltTo =
      this.phase === 'slide'
        ? Math.sign(this.vx) * 10
        : this.phase === 'sit'
          ? lean
          : Math.max(-22, Math.min(22, this.vx * 0.018));
    this.pitch.step(dt, tiltTo);
  }
}
