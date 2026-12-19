import { describe, expect, test } from 'vitest';
import { BLOB_PHYSICS, BlobBody, type BodyEvent, type Perch } from './blob-body';

const LEFT: Perch = { left: 0, right: 200, top: 400, name: 'left' };
const RIGHT: Perch = { left: 400, right: 600, top: 400, name: 'right' };
const ON_THE_WAY: Perch = { left: 380, right: 480, top: 350, name: 'on the way' };
const BOUNDS = { left: 0, right: 1000, top: 0, floor: 800 };
const DT = 1 / 120;

function run(body: BlobBody, perches: readonly Perch[], seconds: number, dt = DT) {
  const events: BodyEvent[] = [];
  let lowest = 0;
  for (let t = 0; t < seconds; t += dt) {
    const event = body.step(dt, perches, BOUNDS);
    if (event !== null) events.push(event);
    lowest = Math.min(lowest, body.squash);
  }
  return { events, lowest };
}

describe('the blob body', () => {
  test('a hop lands on the card it aimed for, squashing on landing and settling back', () => {
    const body = new BlobBody(100, 400);
    expect(body.hopTo(RIGHT, 500)).toBe(true);
    const { events, lowest } = run(body, [LEFT, RIGHT], 3);
    expect(events.map((event) => event.kind)).toEqual(['launched', 'landed']);
    expect(body.perch).toBe(RIGHT);
    expect(body.x).toBeCloseTo(500, 0);
    expect(lowest).toBeLessThan(-0.15);
    expect(Math.abs(body.squash)).toBeLessThan(0.01);
  });

  test('a hop passes through cards it is not aiming for', () => {
    const body = new BlobBody(100, 400);
    body.hopTo(RIGHT, 500);
    let crossedIt = false;
    for (let t = 0; t < 3; t += DT) {
      const fromY = body.y;
      body.step(DT, [LEFT, ON_THE_WAY, RIGHT], BOUNDS);
      crossedIt ||=
        fromY < ON_THE_WAY.top &&
        body.y >= ON_THE_WAY.top &&
        body.x > ON_THE_WAY.left &&
        body.x < ON_THE_WAY.right;
    }
    expect(crossedIt).toBe(true);
    expect(body.perch).toBe(RIGHT);
  });

  test('a hard throw bounces before it comes to rest on the floor', () => {
    const body = new BlobBody(300, 300);
    body.grab();
    body.throw(0, 2500);
    const { events } = run(body, [], 4);
    expect(events[0]?.kind).toBe('bounced');
    expect(events.at(-1)).toEqual({ kind: 'landed', perch: null });
    expect(body.y).toBe(BOUNDS.floor);
  });

  test('a throw is capped and bounces off the window sides', () => {
    const body = new BlobBody(900, 300);
    body.grab();
    body.throw(90000, 0);
    expect(Math.hypot(body.vx, body.vy)).toBeCloseTo(3200, 0);
    run(body, [], 0.2);
    expect(body.vx).toBeLessThan(0);
    expect(body.x).toBeLessThanOrEqual(BOUNDS.right);
  });

  test('he will not start a hop while one is under way', () => {
    const body = new BlobBody(100, 400);
    body.hopTo(RIGHT, 500);
    expect(body.hopTo(LEFT, 100)).toBe(false);
  });

  test('a hop can rise above the window top, since only throws hit the ceiling', () => {
    const body = new BlobBody(100, 400);
    const high: Perch = { left: 300, right: 400, top: -50, name: null };
    body.hopTo(high, 350);
    run(body, [high], 3);
    expect(body.perch).toBe(high);
  });

  const FRAME_STEPS = [1 / 120, 1 / 60, 1 / 30];

  test.each([
    { reason: 'below the viewport', card: { ...RIGHT, top: BOUNDS.floor + 100 } },
    { reason: 'too narrow to catch him', card: { ...RIGHT, left: 510, right: 490 } },
  ])('a hop to a card $reason stops at the visible floor', ({ card }) => {
    for (const dt of FRAME_STEPS) {
      const body = new BlobBody(100, 400);
      body.hopTo(card, 500);
      const { events } = run(body, [card], 2, dt);
      expect(events).toEqual([{ kind: 'launched' }, { kind: 'landed', perch: null }]);
      expect(body.y).toBe(BOUNDS.floor);
      expect(body.x).not.toBeCloseTo(500);
      expect(body.vx).toBe(0);
      expect(body.busy).toBe(false);
    }
  });

  test.each([600, -1200])('a %i px/s throw slides to a finite stop under floor friction', (vx) => {
    for (const dt of FRAME_STEPS) {
      const body = new BlobBody(500, BOUNDS.floor - 0.05);
      body.throw(vx, 0);
      expect(body.step(dt, [], BOUNDS)).toEqual({ kind: 'landed', perch: null });
      const contact = body.x;
      const speed = Math.abs(body.vx);
      expect(speed).toBeGreaterThan(Math.abs(vx) * 0.8);
      expect(body.hopTo(LEFT, 100)).toBe(false);
      expect(run(body, [], 0.1, dt).events).toEqual([]);
      expect((body.x - contact) * Math.sign(vx)).toBeGreaterThan(0);
      expect(Math.abs(body.vx)).toBeLessThan(speed);
      run(body, [], 1, dt);
      expect(body.vx).toBe(0);
      expect(body.x).toBeCloseTo(
        contact +
          (Math.sign(vx) * speed ** 2) / (2 * BLOB_PHYSICS.floorFriction * BLOB_PHYSICS.gravity),
      );
      expect(body.y).toBe(BOUNDS.floor);
      expect(body.busy).toBe(false);
    }
  });

  test('a sliding throw rebounds from the wall and compresses horizontally', () => {
    const { gravity, floorFriction, wallRestitution } = BLOB_PHYSICS;
    const deceleration = gravity * floorFriction;
    const contact = 0.02;
    const distance = 200 * contact - (deceleration * contact ** 2) / 2;
    const body = new BlobBody(BOUNDS.right - distance, BOUNDS.floor);
    body.throw(200, 0);
    body.step(1 / 30, [], BOUNDS);
    const rebound = (200 - deceleration * contact) * wallRestitution;
    const remaining = 1 / 30 - contact;
    expect(body.vx).toBeCloseTo(-rebound + deceleration * remaining);
    expect(body.x).toBeCloseTo(
      BOUNDS.right - rebound * remaining + (deceleration * remaining ** 2) / 2,
    );
    expect(body.squash).toBeGreaterThan(0);
    run(body, [], 2);
    expect(body.vx).toBe(0);
    expect(body.squash).toBeCloseTo(0);
  });

  test('friction can stop a slide short of a wall within one frame', () => {
    const body = new BlobBody(BOUNDS.right - 1, BOUNDS.floor);
    body.throw(50, 0);
    body.step(1 / 30, [], BOUNDS);
    expect(body.vx).toBe(0);
    expect(body.x).toBeLessThan(BOUNDS.right);
    expect(body.squash).toBe(0);
  });

  test('a ceiling hit compresses vertically and sends him down at the reflected speed', () => {
    const { gravity, ceilingRestitution } = BLOB_PHYSICS;
    const contact = 0.02;
    const height = 1000 * contact - (gravity * contact ** 2) / 2;
    const body = new BlobBody(300, BOUNDS.top + height);
    body.throw(0, -1000);
    body.step(1 / 30, [], BOUNDS);
    const rebound = (1000 - gravity * contact) * ceilingRestitution;
    const remaining = 1 / 30 - contact;
    expect(body.vy).toBeCloseTo(rebound + gravity * remaining);
    expect(body.y).toBeCloseTo(BOUNDS.top + rebound * remaining + (gravity * remaining ** 2) / 2);
    expect(body.squash).toBeLessThan(0);
  });

  test('the skin lags a sideways pull, oscillates after release, then settles', () => {
    const body = new BlobBody(300, 300);
    body.grab();
    body.dragTo(400, 300, 1 / 30);
    body.step(1 / 30, [], BOUNDS);
    expect(body.bulgeX).toBeLessThan(0);
    expect(body.bulgeY).toBe(0);
    expect(body.squash).toBeLessThan(0);
    body.throw(0, 0);
    run(body, [], 0.1);
    expect(body.bulgeX).toBeGreaterThan(0);
    run(body, [], 3);
    expect(body.bulgeX).toBeCloseTo(0);
    expect(body.bulgeY).toBeCloseTo(0);
  });

  test('the earliest surface wins even if a lower card is listed first', () => {
    const body = new BlobBody(100, 398);
    const upper = { ...LEFT, top: 399 };
    body.throw(400, 300);
    expect(body.step(1 / 30, [LEFT, upper], BOUNDS)).toEqual({ kind: 'landed', perch: upper });
    expect(body.vx).toBe(0);
    expect(body.y).toBe(upper.top);
  });

  test('a bounce uses the speed at contact and integrates the remaining flight', () => {
    const body = new BlobBody(300, BOUNDS.floor - 10);
    body.throw(0, 1000);
    const { gravity, bounce } = BLOB_PHYSICS;
    const impact = Math.sqrt(1000 ** 2 + 2 * gravity * 10);
    const remaining = 1 / 30 - (impact - 1000) / gravity;
    const event = body.step(1 / 30, [], BOUNDS);
    expect(event?.kind === 'bounced' && event.impact).toBeCloseTo(impact);
    expect(body.y).toBeCloseTo(
      BOUNDS.floor - impact * bounce * remaining + (gravity * remaining ** 2) / 2,
    );
    expect(body.squash).toBeLessThan(0);
  });

  test('ceiling, wall and floor impacts give the same motion and deformation at 30, 60 and 120 Hz', () => {
    const bodies = FRAME_STEPS.map(() => new BlobBody(960, 24));
    for (const body of bodies) body.throw(1000, -2000);
    for (let frame = 0; frame < 60; frame++) {
      for (const [index, dt] of FRAME_STEPS.entries()) {
        const body = bodies[index];
        for (let i = 0; i < Math.round(1 / (30 * dt)); i++) body.step(dt, [], BOUNDS);
        for (const key of ['x', 'y', 'vx', 'vy', 'squash', 'tilt', 'bulgeX', 'bulgeY'] as const) {
          expect(body[key]).toBeCloseTo(bodies[0][key], 6);
        }
      }
    }
  });

  test.each([
    { across: 1000, rise: 0 },
    { across: 600, rise: 200 },
    { across: -800, rise: -150 },
  ])(
    'a hop $across px across and $rise px up lands on a narrow card at every frame step',
    ({ across, rise }) => {
      for (const dt of FRAME_STEPS) {
        const start = across > 0 ? 100 : 900;
        const aim = start + across;
        const card: Perch = { left: aim - 18, right: aim + 18, top: 400 - rise, name: 'card' };
        const body = new BlobBody(start, 400);
        body.hopTo(card, aim);
        const { events } = run(body, [card], 3, dt);
        expect({ dt, events: events.map((event) => event.kind) }).toEqual({
          dt,
          events: ['launched', 'landed'],
        });
        expect(body.perch).toBe(card);
      }
    },
  );

  test.each([
    { from: 355, speed: 1505 },
    { from: 360, speed: 1640 },
  ])(
    'a throw from $from at $speed px/s crosses a card top inside its edge and lands on it at every frame step',
    ({ from, speed }) => {
      const card: Perch = { left: 0, right: 300, top: 400, name: 'card' };
      for (const dt of FRAME_STEPS) {
        const body = new BlobBody(0, from);
        body.grab();
        body.throw(speed, 0);
        const { events } = run(body, [card], 2, dt);
        expect({ dt, events }).toEqual({ dt, events: [{ kind: 'landed', perch: card }] });
      }
    },
  );

  test.each([
    { order: 'before', fromX: 945, crossAt: 0.017, left: 985, right: 1000 },
    { order: 'after', fromX: 970, crossAt: 0.022, left: 960, right: 985 },
  ])(
    'a throw that crosses a card top just $order meeting the side wall lands on the card at every frame step',
    ({ fromX, crossAt, left, right }) => {
      const card: Perch = { left, right, top: 400, name: 'card' };
      const vx = 3000;
      const vy = 300;
      const fromY = card.top - (vy * crossAt + 0.5 * BLOB_PHYSICS.gravity * crossAt * crossAt);
      for (const dt of FRAME_STEPS) {
        const body = new BlobBody(fromX, fromY);
        body.grab();
        body.throw(vx, vy);
        const { events } = run(body, [card], 2, dt);
        expect({ dt, events }).toEqual({ dt, events: [{ kind: 'landed', perch: card }] });
      }
    },
  );
});
