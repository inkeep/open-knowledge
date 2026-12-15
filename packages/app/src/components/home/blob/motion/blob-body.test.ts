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
