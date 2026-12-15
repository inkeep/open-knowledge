import { describe, expect, test } from 'vitest';
import { mapWithConcurrency } from './concurrency.ts';

describe('mapWithConcurrency', () => {
  test('returns every result in input order regardless of completion order', async () => {
    const gates = [
      Promise.withResolvers<string>(),
      Promise.withResolvers<string>(),
      Promise.withResolvers<string>(),
    ];
    const run = mapWithConcurrency([0, 1, 2], 3, async (index) => gates[index].promise);

    gates[2].resolve('c');
    gates[1].resolve('b');
    gates[0].resolve('a');

    expect(await run).toEqual(['a', 'b', 'c']);
  });

  test('never truncates: a set larger than the limit still yields one result per item', async () => {
    const items = Array.from({ length: 25 }, (_, i) => i);
    const results = await mapWithConcurrency(items, 4, async (i) => i * 2);
    expect(results).toEqual(items.map((i) => i * 2));
  });

  test('holds in-flight calls at the limit', async () => {
    const gates = Array.from({ length: 10 }, () => Promise.withResolvers<number>());
    let inFlight = 0;
    let peak = 0;

    const run = mapWithConcurrency(gates, 3, async (gate) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      const value = await gate.promise;
      inFlight -= 1;
      return value;
    });

    for (const [index, gate] of gates.entries()) {
      gate.resolve(index);
      await Promise.resolve();
    }

    await run;
    expect(peak).toBe(3);
  });

  test('a limit above the item count does not over-provision workers', async () => {
    let started = 0;
    await mapWithConcurrency([1, 2], 64, async (value) => {
      started += 1;
      return value;
    });
    expect(started).toBe(2);
  });

  test('rejects with the lowest-index failure so the thrown error does not depend on scheduling', async () => {
    const boom = new Error('doc 3 failed');
    await expect(
      mapWithConcurrency([0, 1, 2, 3, 4], 5, async (index) => {
        if (index === 3) throw boom;
        if (index === 4) throw new Error('doc 4 failed');
        return index;
      }),
    ).rejects.toBe(boom);
  });

  test('a failure rejects rather than handing back a partial array', async () => {
    await expect(
      mapWithConcurrency([0, 1, 2], 2, async (index) => {
        if (index === 1) throw new Error('nope');
        return index;
      }),
    ).rejects.toThrow('nope');
  });

  test('stops dispatching once a call has failed', async () => {
    const seen: number[] = [];
    await expect(
      mapWithConcurrency(
        Array.from({ length: 20 }, (_, i) => i),
        1,
        async (index) => {
          seen.push(index);
          if (index === 0) throw new Error('first');
          return index;
        },
      ),
    ).rejects.toThrow('first');
    expect(seen).toEqual([0]);
  });

  test('settles in-flight work before rejecting, so no call escapes as an unhandled rejection', async () => {
    const slow = Promise.withResolvers<number>();
    let slowSettled = false;

    const run = mapWithConcurrency([0, 1], 2, async (index) => {
      if (index === 0) throw new Error('fast failure');
      await slow.promise;
      slowSettled = true;
      throw new Error('slow failure');
    });

    slow.resolve(1);
    await expect(run).rejects.toThrow('fast failure');
    expect(slowSettled).toBe(true);
  });

  test('an empty input resolves to an empty array without calling the mapper', async () => {
    let called = false;
    const results = await mapWithConcurrency([], 4, async () => {
      called = true;
      return 1;
    });
    expect(results).toEqual([]);
    expect(called).toBe(false);
  });
});
