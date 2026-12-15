import { describe, expect, test } from 'vitest';
import { createMutationGate, type WriteWaitBudget } from './mutation-gate.ts';
import { ServerMutationShuttingDownError } from './server-content-policy.ts';

function recordingBudget() {
  const state = { depth: 0, entries: 0 };
  const budget: WriteWaitBudget = {
    runWithinWriteWaitBudget(fn) {
      state.entries += 1;
      state.depth += 1;
      try {
        return fn();
      } finally {
        state.depth -= 1;
      }
    },
  };
  return { budget, state };
}

describe('createMutationGate', () => {
  test('run returns the value of an operation it starts inside the write-wait budget', async () => {
    const { budget, state } = recordingBudget();
    const gate = createMutationGate(budget);
    let depthDuringOperation: number | undefined;

    const value = await gate.run(async () => {
      depthDuringOperation = state.depth;
      return 'written';
    });

    expect(value).toBe('written');
    expect(state.entries).toBe(1);
    expect(depthDuringOperation).toBe(1);
  });

  test('run propagates the rejection of a failing operation', async () => {
    const gate = createMutationGate(recordingBudget().budget);
    const failure = new Error('write failed');

    await expect(gate.run(() => Promise.reject(failure))).rejects.toBe(failure);
  });

  test('run refuses with a concurrent-operation shutdown error once close has begun', async () => {
    const { budget, state } = recordingBudget();
    const gate = createMutationGate(budget);
    let ran = false;

    await gate.close();
    const refusal = gate.run(async () => {
      ran = true;
    });

    await expect(refusal).rejects.toBeInstanceOf(ServerMutationShuttingDownError);
    await expect(refusal).rejects.toMatchObject({
      message: 'The server is shutting down.',
      problemType: 'urn:openknowledge:error:concurrent-operation',
    });
    expect(ran).toBe(false);
    expect(state.entries).toBe(0);
  });

  test('run refuses an operation that arrives while close is still draining', async () => {
    const gate = createMutationGate(recordingBudget().budget);
    const pending = Promise.withResolvers<void>();
    const inFlight = gate.run(() => pending.promise);

    const closing = gate.close();

    await expect(gate.run(async () => 'late')).rejects.toBeInstanceOf(
      ServerMutationShuttingDownError,
    );
    pending.resolve();
    await inFlight;
    await closing;
  });

  test('close resolves only after every pending operation settles, including a rejecting one', async () => {
    const gate = createMutationGate(recordingBudget().budget);
    const succeeding = Promise.withResolvers<string>();
    const rejecting = Promise.withResolvers<string>();
    const first = gate.run(() => succeeding.promise);
    const second = gate.run(() => rejecting.promise);
    second.catch(() => {});
    let closed = false;

    const closing = gate.close().then(() => {
      closed = true;
    });

    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);

    rejecting.reject(new Error('write failed'));
    await expect(second).rejects.toThrow('write failed');
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);

    succeeding.resolve('done');
    await expect(first).resolves.toBe('done');
    await closing;
    expect(closed).toBe(true);
  });

  test('close resolves immediately when nothing is pending', async () => {
    const gate = createMutationGate(recordingBudget().budget);

    await expect(gate.close()).resolves.toBeUndefined();
  });

  test('a settled operation no longer holds close open', async () => {
    const gate = createMutationGate(recordingBudget().budget);
    await gate.run(async () => 'done');
    await expect(gate.run(() => Promise.reject(new Error('failed')))).rejects.toThrow('failed');

    await expect(gate.close()).resolves.toBeUndefined();
  });
});
