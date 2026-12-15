import { expect, test, vi } from 'vitest';
import { ExecQueue } from './exec-call.ts';

test('a custom bound admits one running call plus the configured waiters', async () => {
  const queue = new ExecQueue(2);
  const gate = Promise.withResolvers<void>();
  const first = queue.enter(() => gate.promise);
  const second = queue.enter(async () => 2);
  const third = queue.enter(async () => 3);

  expect(first).toBeDefined();
  expect(second).toBeDefined();
  expect(third).toBeDefined();
  expect(queue.enter(async () => 4)).toBeUndefined();

  gate.resolve();
  await expect(Promise.all([first, second, third])).resolves.toEqual([undefined, 2, 3]);
});

test.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])('refuses an invalid queue bound: %s', (bound) => {
  expect(() => new ExecQueue(bound)).toThrow(
    'Exec queue bound must be a non-negative safe integer.',
  );
});

test('a call whose turn arrives after the wait bound is answered by its expiry instead of running', async () => {
  const queue = new ExecQueue(4, 20);
  const gate = Promise.withResolvers<void>();
  const first = queue.enter(
    () => gate.promise,
    () => 'expired-first',
  );
  const late = vi.fn(async () => 'ran');
  const second = queue.enter(late, () => 'expired');
  await new Promise((resolve) => setTimeout(resolve, 40));
  gate.resolve();
  await expect(first).resolves.toBeUndefined();
  await expect(second).resolves.toBe('expired');
  expect(late).not.toHaveBeenCalled();
});

test('refuses at once when the measured run time says the queue cannot start it within the bound', async () => {
  const queue = new ExecQueue(16, 30);
  await queue.enter(
    () => new Promise((resolve) => setTimeout(resolve, 200)),
    () => undefined,
  );
  const gate = Promise.withResolvers<void>();
  const running = queue.enter(
    () => gate.promise,
    () => undefined,
  );
  expect(
    queue.enter(
      async () => 'never',
      () => 'expired',
    ),
  ).toBeUndefined();
  gate.resolve();
  await running;
});

test('a caller that supplies no expiry keeps waiting for its turn', async () => {
  const queue = new ExecQueue(4, 10);
  const gate = Promise.withResolvers<void>();
  const first = queue.enter(() => gate.promise);
  const second = queue.enter(async () => 'ran');
  await new Promise((resolve) => setTimeout(resolve, 30));
  gate.resolve();
  await expect(Promise.all([first, second])).resolves.toEqual([undefined, 'ran']);
});

test('the estimated wait grows with the queued calls times the measured run time', async () => {
  const queue = new ExecQueue(16, 60_000);
  expect(queue.estimatedWaitMs()).toBe(0);
  await queue.enter(
    () => new Promise((resolve) => setTimeout(resolve, 200)),
    () => undefined,
  );
  const gate = Promise.withResolvers<void>();
  const running = queue.enter(
    () => gate.promise,
    () => undefined,
  );
  const waiting = queue.enter(
    async () => undefined,
    () => undefined,
  );
  expect(queue.estimatedWaitMs()).toBeGreaterThanOrEqual(2 * 0.2 * 190);
  gate.resolve();
  await Promise.all([running, waiting]);
  expect(queue.estimatedWaitMs()).toBe(0);
});
