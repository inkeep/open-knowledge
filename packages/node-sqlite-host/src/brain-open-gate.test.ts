import { PUBLIC_API_CLIENT_TIMEOUT_MS } from '@inkeep/openknowledge-core/public-api';
import {
  BRAIN_OPEN_FAILED_TYPE,
  BrainOpenRefusal,
  getLogger,
  READ_TIMEOUT_MS,
  ServerMutationShuttingDownError,
} from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import {
  BRAIN_OPEN_ANSWER_MARGIN_MS,
  BRAIN_OPEN_HOLD_MS,
  BRAIN_OPEN_READ_HOLD_MS,
  createBrainOpenGate,
} from './brain-open-gate.ts';
import { sinceArrival } from './request-arrival.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const failures = [{ file: 'welcome.md', mismatch: 'stored-copy' }] as const;

async function refusalOf(write: Promise<unknown>) {
  const error = await write.then(
    () => undefined,
    (refused: unknown) => refused,
  );
  if (!(error instanceof BrainOpenRefusal)) throw new Error(`Expected a refusal, got ${error}`);
  return { ...error.failureClass(), lasting: error.lasting, data: error.data };
}

function recorder() {
  const ran: string[] = [];
  const write =
    (name: string, result: string = name) =>
    async () => {
      ran.push(name);
      return result;
    };
  return { ran, write };
}

test('writes held while the brain checks run in the order they were sent once it opens, and the open waits for them', async () => {
  const gate = createBrainOpenGate();
  const { ran, write } = recorder();

  const first = gate.admit(write('first'), { operationId: 'a' });
  const second = gate.admit(write('second'), { operationId: 'b' });
  const third = gate.admit(write('third'), {});
  await Promise.resolve();
  expect(ran).toEqual([]);

  await gate.open();
  expect(ran).toEqual(['first', 'second', 'third']);
  await expect(Promise.all([first, second, third])).resolves.toEqual(['first', 'second', 'third']);
  expect(gate.phase()).toEqual({ phase: 'open' });
  await expect(gate.settled).resolves.toBe('open');
});

test('a held write runs only after the one sent before it has finished', async () => {
  const gate = createBrainOpenGate();
  const order: string[] = [];
  const slow = Promise.withResolvers<void>();
  const first = gate.admit(async () => {
    order.push('first started');
    await slow.promise;
    order.push('first finished');
  }, {});
  const second = gate.admit(async () => {
    order.push('second started');
  }, {});

  const opened = gate.open();
  await vi.waitFor(() => expect(order).toEqual(['first started']));
  slow.resolve();
  await opened;
  await Promise.all([first, second]);
  expect(order).toEqual(['first started', 'first finished', 'second started']);
});

test('a write sent while the held writes are being applied waits behind them', async () => {
  const gate = createBrainOpenGate();
  const { ran, write } = recorder();
  const slow = Promise.withResolvers<void>();
  const held = gate.admit(async () => {
    await slow.promise;
    ran.push('held');
  }, {});

  const opened = gate.open();
  expect(gate.admitsNow({})).toBe(false);
  const later = gate.admit(write('later'), {});
  await Promise.resolve();
  expect(ran).toEqual([]);

  slow.resolve();
  await Promise.all([opened, held, later]);
  expect(ran).toEqual(['held', 'later']);
  expect(gate.admitsNow({})).toBe(true);
});

test('a write made from inside a held write runs at once rather than waiting behind it', async () => {
  const gate = createBrainOpenGate();
  const { ran, write } = recorder();
  const outer = gate.admit(async () => {
    expect(gate.admitsNow({})).toBe(true);
    const inner = await gate.admit(write('inner'), {});
    ran.push('outer');
    return inner;
  }, {});

  await gate.open();
  await expect(outer).resolves.toBe('inner');
  expect(ran).toEqual(['inner', 'outer']);
});

test('a failed check refuses every held write and every later one for good, and none of them runs', async () => {
  const gate = createBrainOpenGate();
  const { ran, write } = recorder();
  const held = gate.admit(write('held'), {});

  gate.fail(failures, 1);
  expect(await refusalOf(held)).toMatchObject({
    status: 503,
    type: BRAIN_OPEN_FAILED_TYPE,
    lasting: true,
  });
  expect(await refusalOf(gate.admit(write('later'), {}))).toMatchObject({
    type: BRAIN_OPEN_FAILED_TYPE,
    lasting: true,
  });
  expect(ran).toEqual([]);
  expect(gate.phase()).toEqual({
    phase: 'failed',
    reason: 'copy-mismatch',
    failures: [...failures],
    failureCount: 1,
  });
  await expect(gate.settled).resolves.toBe('failed');

  await gate.open();
  expect(gate.phase().phase).toBe('failed');
  expect(ran).toEqual([]);
});

test('closing the brain while it checks refuses held and later writes as shutting down, and none of them runs', async () => {
  const gate = createBrainOpenGate();
  const { ran, write } = recorder();
  const held = gate.admit(write('held'), {});

  gate.close();
  await expect(held).rejects.toBeInstanceOf(ServerMutationShuttingDownError);
  await expect(gate.admit(write('later'), {})).rejects.toBeInstanceOf(
    ServerMutationShuttingDownError,
  );
  await gate.open();
  expect(ran).toEqual([]);
  await expect(gate.settled).resolves.toBe('closed');
});

test('a write held past the deadline is refused as busy with a retry hint and does not run when the brain opens', async () => {
  vi.useFakeTimers();
  const gate = createBrainOpenGate();
  const { ran, write } = recorder();
  const held = refusalOf(gate.admit(write('held'), { operationId: 'a' }));

  await vi.advanceTimersByTimeAsync(BRAIN_OPEN_HOLD_MS - 1);
  const later = gate.admit(write('later'), {});
  await vi.advanceTimersByTimeAsync(1);
  expect(await held).toMatchObject({
    status: 503,
    type: 'urn:openknowledge:error:brain-busy',
    lasting: false,
    data: { retryAfterSeconds: 2 },
  });

  await gate.open();
  await expect(later).resolves.toBe('later');
  expect(ran).toEqual(['later']);
});

test('after the open a queued write waits behind slower ones, and is applied when its turn comes within the limit it got on arrival', async () => {
  vi.useFakeTimers();
  const gate = createBrainOpenGate({ holdMs: 1_000 });
  const slow = Promise.withResolvers<void>();
  const first = gate.admit(() => slow.promise, {});
  const second = gate.admit(async () => 'second', {});

  await vi.advanceTimersByTimeAsync(400);
  const opened = gate.open();
  await vi.advanceTimersByTimeAsync(500);
  slow.resolve();
  await opened;
  await expect(Promise.all([first, second])).resolves.toEqual([undefined, 'second']);
});

test('the limit runs from when a write arrived, across the open, so a write held most of it before the open is refused soon after', async () => {
  vi.useFakeTimers();
  const gate = createBrainOpenGate({ holdMs: 1_000 });
  const { ran, write } = recorder();
  const slow = Promise.withResolvers<void>();
  const first = gate.admit(() => slow.promise, {});
  const second = refusalOf(gate.admit(write('second'), {}));

  await vi.advanceTimersByTimeAsync(900);
  const opened = gate.open();
  await vi.advanceTimersByTimeAsync(100);
  expect(await second).toMatchObject({
    status: 503,
    type: 'urn:openknowledge:error:brain-busy',
    data: { detail: expect.stringContaining('still saving changes sent while it checked') },
  });

  slow.resolve();
  await Promise.all([opened, first]);
  expect(ran).toEqual([]);
});

test('the hold always answers before the app stops waiting for a request', () => {
  expect(BRAIN_OPEN_HOLD_MS + BRAIN_OPEN_ANSWER_MARGIN_MS).toBeLessThanOrEqual(
    PUBLIC_API_CLIENT_TIMEOUT_MS,
  );
  expect(BRAIN_OPEN_ANSWER_MARGIN_MS).toBeGreaterThanOrEqual(5_000);
});

test('a held read always answers before the server gives up on a read', () => {
  expect(BRAIN_OPEN_READ_HOLD_MS + BRAIN_OPEN_ANSWER_MARGIN_MS).toBeLessThanOrEqual(
    READ_TIMEOUT_MS,
  );
  expect(BRAIN_OPEN_READ_HOLD_MS).toBeLessThanOrEqual(BRAIN_OPEN_HOLD_MS);
});

test('a read held while the brain checks is refused with the read text at its own limit, while a write sent with it keeps waiting', async () => {
  vi.useFakeTimers();
  const gate = createBrainOpenGate();
  const { ran, write } = recorder();
  const read = refusalOf(gate.waitToRead({ operationId: 'read' }));
  const held = gate.admit(write('held'), {});

  await vi.advanceTimersByTimeAsync(BRAIN_OPEN_READ_HOLD_MS);
  expect(await read).toMatchObject({
    status: 503,
    type: 'urn:openknowledge:error:brain-busy',
    lasting: false,
    data: {
      retryAfterSeconds: 2,
      detail: expect.stringContaining('has not loaded this one yet'),
    },
  });

  await gate.open();
  await expect(held).resolves.toBe('held');
  expect(ran).toEqual(['held']);
});

test('a write and a read that waited before this gate existed keep the time already spent, so each is refused when its one limit runs out', async () => {
  vi.useFakeTimers();
  const gate = createBrainOpenGate();
  const { ran, write } = recorder();
  const arrived = performance.now() - 20_000;
  let writeSettled = false;
  const held = refusalOf(sinceArrival(arrived, () => gate.admit(write('held'), {}))).finally(() => {
    writeSettled = true;
  });
  const read = refusalOf(sinceArrival(arrived, () => gate.waitToRead({})));

  await vi.advanceTimersByTimeAsync(0);
  expect(await read).toMatchObject({
    status: 503,
    type: 'urn:openknowledge:error:brain-busy',
    data: { retryAfterSeconds: 2, detail: expect.stringContaining('has not loaded this one yet') },
  });
  await vi.advanceTimersByTimeAsync(BRAIN_OPEN_HOLD_MS - 20_000 - 1);
  expect(writeSettled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await held).toMatchObject({
    status: 503,
    type: 'urn:openknowledge:error:brain-busy',
    data: { retryAfterSeconds: 2 },
  });

  await gate.open();
  expect(ran).toEqual([]);
});

test('a held read goes on once the brain opens, and is refused with the read text after a failed check or as shutting down after a close', async () => {
  const opening = createBrainOpenGate();
  const waited = opening.waitToRead({});
  await opening.open();
  await expect(waited).resolves.toBeUndefined();

  const failing = createBrainOpenGate();
  const heldThroughFailure = refusalOf(failing.waitToRead({}));
  failing.fail(failures, 1);
  const failedRead = {
    type: BRAIN_OPEN_FAILED_TYPE,
    lasting: true,
    data: { detail: expect.stringContaining('cannot load this file') },
  };
  expect(await heldThroughFailure).toMatchObject(failedRead);
  expect(await refusalOf(failing.waitToRead({}))).toMatchObject(failedRead);

  const closing = createBrainOpenGate();
  const heldThroughClose = closing.waitToRead({});
  closing.close();
  await expect(heldThroughClose).rejects.toBeInstanceOf(ServerMutationShuttingDownError);
  await expect(closing.waitToRead({})).rejects.toBeInstanceOf(ServerMutationShuttingDownError);
});

test('a held read whose caller gives up leaves the queue with the reason it gave', async () => {
  const gate = createBrainOpenGate();
  const controller = new AbortController();
  const read = gate.waitToRead({ signal: controller.signal });
  const reason = new Error('client went away');
  controller.abort(reason);
  await expect(read).rejects.toBe(reason);
});

test('a write still queued behind a slow one when its limit passes after the open is refused as busy saving earlier changes, and never runs', async () => {
  vi.useFakeTimers();
  const gate = createBrainOpenGate({ holdMs: 1_000 });
  const { ran, write } = recorder();
  const slow = Promise.withResolvers<void>();
  const first = gate.admit(() => slow.promise, {});
  const second = refusalOf(gate.admit(write('second'), {}));

  const opened = gate.open();
  const later = refusalOf(gate.admit(write('later'), {}));
  await vi.advanceTimersByTimeAsync(1_000);
  const busySavingEarlierChanges = {
    status: 503,
    type: 'urn:openknowledge:error:brain-busy',
    lasting: false,
    data: {
      retryAfterSeconds: 2,
      detail: expect.stringContaining('still saving changes sent while it checked'),
    },
  };
  expect(await second).toMatchObject(busySavingEarlierChanges);
  expect(await later).toMatchObject(busySavingEarlierChanges);

  slow.resolve();
  await opened;
  await first;
  expect(ran).toEqual([]);
  expect(gate.admitsNow({})).toBe(true);
});

test('a write sent while the held writes are being applied leaves the queue when its caller gives up, and never runs', async () => {
  const gate = createBrainOpenGate();
  const { ran, write } = recorder();
  const slow = Promise.withResolvers<void>();
  const held = gate.admit(() => slow.promise, {});

  const opened = gate.open();
  const controller = new AbortController();
  const abandoned = gate.admit(write('abandoned'), { signal: controller.signal });
  const kept = gate.admit(write('kept'), {});
  const reason = new Error('client went away');
  controller.abort(reason);
  await expect(abandoned).rejects.toBe(reason);

  slow.resolve();
  await Promise.all([opened, held]);
  await expect(kept).resolves.toBe('kept');
  expect(ran).toEqual(['kept']);
});

test('a write sent as the last held write finishes, or before an open with nothing held has begun applying, is still applied', async () => {
  const gate = createBrainOpenGate();
  const { ran, write } = recorder();
  const held = gate.admit(write('held'), {});
  const chained = held.then(() => gate.admit(write('chained'), {}));

  await gate.open();
  await expect(chained).resolves.toBe('chained');

  const empty = createBrainOpenGate();
  const opening = empty.open();
  const early = empty.admit(write('early'), {});
  await opening;
  await expect(early).resolves.toBe('early');
  expect(ran).toEqual(['held', 'chained', 'early']);
});

test('a held write whose caller gives up leaves the queue with the reason it gave and never runs', async () => {
  const gate = createBrainOpenGate();
  const { ran, write } = recorder();
  const controller = new AbortController();
  const abandoned = gate.admit(write('abandoned'), { signal: controller.signal });
  const kept = gate.admit(write('kept'), {});

  const reason = new Error('client went away');
  controller.abort(reason);
  await expect(abandoned).rejects.toBe(reason);
  await gate.open();
  await expect(kept).resolves.toBe('kept');
  expect(ran).toEqual(['kept']);

  const gone = new AbortController();
  gone.abort(reason);
  const closedGate = createBrainOpenGate();
  await expect(closedGate.admit(write('never'), { signal: gone.signal })).rejects.toBe(reason);
  await closedGate.open();
  expect(ran).toEqual(['kept']);
});

test('retrying the open, sending client logs and handing a task to an agent app pass the window and a failed check', async () => {
  const gate = createBrainOpenGate();
  const { ran, write } = recorder();
  for (const operationId of [
    'local_brainOpen_retry',
    'local_clientLogs_submit',
    'local_agents_handOff',
  ]) {
    expect(gate.admitsNow({ operationId })).toBe(true);
    await expect(gate.admit(write(operationId), { operationId })).resolves.toBe(operationId);
  }
  expect(gate.admitsNow({ operationId: 'local_agents_applyIntegrations' })).toBe(false);

  gate.fail(failures, 1);
  await expect(
    gate.admit(write('retry after failure'), { operationId: 'local_brainOpen_retry' }),
  ).resolves.toBe('retry after failure');
  expect(ran).toEqual([
    'local_brainOpen_retry',
    'local_clientLogs_submit',
    'local_agents_handOff',
    'retry after failure',
  ]);
});

test('listeners hear each phase change until the brain closes', async () => {
  const gate = createBrainOpenGate();
  const heard: string[] = [];
  gate.onPhase((phase) =>
    heard.push(phase.phase === 'checking' ? `checking ${phase.done}/${phase.total}` : phase.phase),
  );

  gate.checking(10, 100);
  await gate.open();
  gate.checking(20, 100);
  gate.close();
  expect(heard).toEqual(['checking 10/100', 'open']);
  expect(gate.phase()).toEqual({ phase: 'open' });
});

test('clients hear the open only once the writes held during the window are applied', async () => {
  const gate = createBrainOpenGate();
  const heard: string[] = [];
  gate.onPhase((phase) => heard.push(phase.phase));
  const slow = Promise.withResolvers<void>();
  const held = gate.admit(async () => {
    heard.push('held write started');
    await slow.promise;
    heard.push('held write finished');
  }, {});

  const opened = gate.open();
  await vi.waitFor(() => expect(heard).toEqual(['held write started']));
  expect(gate.phase()).toEqual({ phase: 'open' });
  expect(gate.clientPhase().phase).toBe('checking');
  const sentMeanwhile = gate.admit(async () => {
    heard.push('write sent meanwhile');
  }, {});

  slow.resolve();
  await opened;
  await Promise.all([held, sentMeanwhile]);
  expect(heard).toEqual([
    'held write started',
    'held write finished',
    'write sent meanwhile',
    'open',
  ]);
  expect(gate.clientPhase()).toEqual({ phase: 'open' });
});

test('a gate that starts open admits every write at once', async () => {
  const gate = createBrainOpenGate({ initial: { phase: 'open' } });
  expect(gate.admitsNow({})).toBe(true);
  await expect(gate.admit(async () => 'now', {})).resolves.toBe('now');
  await expect(gate.opened).resolves.toBeUndefined();
  await expect(gate.settled).resolves.toBe('open');
});

test('each change of open state is logged with what moved it, and progress within the check is not', async () => {
  const info = vi.spyOn(getLogger('brain-open'), 'info');
  const transitions = () =>
    info.mock.calls
      .map(([fields]) => fields as unknown as Record<string, unknown>)
      .filter((fields) => fields.event === 'project-open.transition')
      .map(({ trigger, from, to }) => ({ trigger, from, to }));

  const opening = createBrainOpenGate();
  opening.checking(1, 2);
  opening.checking(2, 2);
  await opening.open();
  opening.close();
  const failing = createBrainOpenGate();
  failing.fail(failures, 1);

  expect(transitions()).toEqual([
    { trigger: 'check-passed', from: 'checking', to: 'applying' },
    { trigger: 'held-applied', from: 'applying', to: 'open' },
    { trigger: 'brain-closed', from: 'open', to: 'closed' },
    { trigger: 'check-failed', from: 'checking', to: 'failed' },
  ]);
});
