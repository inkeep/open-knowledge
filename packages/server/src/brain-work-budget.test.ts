import { afterEach, describe, expect, test, vi } from 'vitest';
import { BrainBusyError, BrainWorkBudget } from './brain-work-budget.ts';

afterEach(() => {
  vi.useRealTimers();
});

function held() {
  const gate = Promise.withResolvers<void>();
  let started = false;
  return {
    work: async () => {
      started = true;
      await gate.promise;
      return 'done';
    },
    started: () => started,
    release: () => gate.resolve(),
  };
}

describe('BrainWorkBudget', () => {
  test('runs work immediately while the cost fits the capacity', async () => {
    const budget = new BrainWorkBudget({ capacity: 4, maxQueued: 0, maxWaitMs: 1_000 });
    const first = held();
    const second = held();
    const running = [budget.run(2, first.work), budget.run(2, second.work)];
    await Promise.resolve();
    expect([first.started(), second.started(), budget.active]).toEqual([true, true, 4]);
    first.release();
    second.release();
    await expect(Promise.all(running)).resolves.toEqual(['done', 'done']);
    expect(budget.active).toBe(0);
  });

  test('refuses without running when the queue is full, before the work can mutate anything', async () => {
    const budget = new BrainWorkBudget({ capacity: 1, maxQueued: 0, maxWaitMs: 1_000 });
    const first = held();
    const running = budget.run(1, first.work);
    const refused = vi.fn(async () => 'never');
    const error = await budget.run(1, refused).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrainBusyError);
    expect(error).toMatchObject({ reason: 'queue-full', retryAfterSeconds: 1 });
    expect(refused).not.toHaveBeenCalled();
    first.release();
    await running;
  });

  test('starts queued work in arrival order as capacity frees', async () => {
    const budget = new BrainWorkBudget({ capacity: 1, maxQueued: 4, maxWaitMs: 60_000 });
    const order: string[] = [];
    const first = held();
    const runs = [
      budget.run(1, first.work),
      budget.run(1, async () => order.push('second')),
      budget.run(1, async () => order.push('third')),
    ];
    expect(budget.queued).toBe(2);
    first.release();
    await Promise.all(runs);
    expect(order).toEqual(['second', 'third']);
    expect([budget.active, budget.queued]).toEqual([0, 0]);
  });

  test('drops a queued write that waits past the deadline and frees its slot for later work', async () => {
    vi.useFakeTimers();
    const budget = new BrainWorkBudget({ capacity: 1, maxQueued: 4, maxWaitMs: 2_000 });
    const first = held();
    const running = budget.run(1, first.work);
    const late = vi.fn(async () => 'late');
    const waiting = budget.run(1, late).catch((caught: unknown) => caught);
    expect(budget.queued).toBe(1);
    await vi.advanceTimersByTimeAsync(2_001);
    await expect(waiting).resolves.toMatchObject({ reason: 'queue-timeout', retryAfterSeconds: 2 });
    expect(late).not.toHaveBeenCalled();
    expect(budget.queued).toBe(0);
    first.release();
    await running;
    await expect(budget.run(1, async () => 'after')).resolves.toBe('after');
  });

  test('refuses at once when the measured service time says the wait would exceed the deadline', async () => {
    const budget = new BrainWorkBudget({ capacity: 1, maxQueued: 100, maxWaitMs: 40 });
    const first = held();
    const running = budget.run(1, first.work);
    const error = await budget.run(1, async () => 'never').catch((caught: unknown) => caught);
    expect(error).toMatchObject({ reason: 'queue-timeout' });
    first.release();
    await running;
  });

  test('releases capacity when the work throws', async () => {
    const budget = new BrainWorkBudget({ capacity: 2, maxQueued: 0, maxWaitMs: 1_000 });
    await expect(
      budget.run(2, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(budget.active).toBe(0);
    await expect(budget.run(2, async () => 'ok')).resolves.toBe('ok');
  });

  test('clamps a cost larger than the capacity so it can still run alone', async () => {
    const budget = new BrainWorkBudget({ capacity: 2, maxQueued: 0, maxWaitMs: 1_000 });
    await expect(budget.run(10, async () => budget.active)).resolves.toBe(2);
  });

  test.each([
    { capacity: 0, maxQueued: 0, maxWaitMs: 1 },
    { capacity: 1, maxQueued: -1, maxWaitMs: 1 },
    { capacity: 1, maxQueued: 0, maxWaitMs: 0 },
    { capacity: 1.5, maxQueued: 0, maxWaitMs: 1 },
  ])('rejects an invalid configuration %o', (options) => {
    expect(() => new BrainWorkBudget(options)).toThrow(/must be a positive safe integer/);
  });
});
