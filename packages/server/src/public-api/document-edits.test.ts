import { ORPCError } from '@orpc/server';
import { describe, expect, test, vi } from 'vitest';
import {
  changedNothing,
  createDocumentEditIdempotency,
  type DocumentEditLimit,
  ForgottenAnswerError,
  refusedBeforeWriting,
} from './document-edits.ts';
import {
  createKeyedChangeLedger,
  type KeyedChangeBacking,
  type KeyedChangeLedger,
  type KeyedChangeRecord,
} from './keyed-changes.ts';
import type { OperationContext } from './operations.ts';

const KEY = '6f1c1a52-58f5-4f0f-9a43-2f1a3c0e9b11';
const OTHER_KEY = '0b7e2d5c-1a43-4c55-8f1e-7d9b2c3a4e66';

class Refusal extends Error {}

function refused(code: string, data?: object) {
  return Object.assign(new ORPCError(code, { message: code, data }), { defined: true });
}

function caller(id: string, session?: string): OperationContext {
  return {
    request: new Request('http://127.0.0.1/'),
    actor: { actor: { id } },
    ...(session === undefined ? {} : { agent: { session } }),
  } as unknown as OperationContext;
}

const refusals = {
  reused: (message: string) => new Refusal(`reused: ${message}`),
  full: (scope: DocumentEditLimit, message: string, retryAfterSeconds: number) =>
    new Refusal(`${scope} full after ${retryAfterSeconds}s: ${message}`),
  forgotten: () => undefined,
  replayed: (error: unknown) =>
    error instanceof ForgottenAnswerError
      ? refused('SERVICE_UNAVAILABLE', {
          reason: 'storage_error',
          ...(error.reportedCommit ? { committed: true } : {}),
        })
      : error,
};

function harness(
  options: {
    capacityPerCaller?: number;
    capacity?: number;
    ledger?: KeyedChangeLedger;
    answerBudget?: number;
    answerBudgetPerCaller?: number;
    runningReservation?: number;
  } = {},
) {
  let clock = 0;
  const idempotency = createDocumentEditIdempotency({ now: () => clock, ...options });
  let applied = 0;
  const run = (
    edit: { idempotencyKey?: string; request?: unknown; kind?: string; context?: OperationContext },
    apply: () => Promise<unknown> = async () => ({ applied: ++applied }),
  ) =>
    idempotency.run(
      {
        kind: edit.kind ?? 'agent-write-md',
        idempotencyKey: edit.idempotencyKey,
        request: edit.request ?? { documentPath: 'a', body: { markdown: 'x' } },
        context: edit.context ?? caller('alice'),
      },
      refusals,
      apply,
    );
  return {
    run,
    applied: () => applied,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('document edit idempotency', () => {
  function persistedEdits() {
    const rows = new Map<string, KeyedChangeRecord>();
    const backing: KeyedChangeBacking = {
      list: () => rows.entries(),
      put: (key, record) => rows.set(key, structuredClone(record)),
      delete: (key) => rows.delete(key),
    };
    const restart = (options: Parameters<typeof harness>[0] = {}) =>
      harness({ ...options, ledger: createKeyedChangeLedger(backing, () => 0) });
    return { restart, backing, rows };
  }

  test('a replay fills in the summary and link fields missing from an earlier answer', async () => {
    const { restart } = persistedEdits();
    const edit = { idempotencyKey: KEY };
    await restart().run(edit, async () => ({
      summary: { value: 'Fix typo' },
      brokenLinks: [{ localTarget: { href: 'logo.png' } }],
    }));
    expect(await restart().run(edit)).toEqual({
      answer: {
        summary: { value: 'Fix typo', hint: null, truncatedFrom: null },
        brokenLinks: [{ localTarget: { href: 'logo.png', fallbackTarget: null } }],
      },
      replay: 'replayed',
    });
  });

  test('a restart replays the original edit without renewing its expiry', async () => {
    const { restart, rows } = persistedEdits();
    const edit = { idempotencyKey: KEY };
    const first = await restart().run(edit);
    const next = restart();
    next.advance(599_999);
    expect(await next.run(edit)).toEqual({ answer: first.answer, replay: 'replayed' });
    await expect(next.run({ ...edit, request: { text: 'different' } })).rejects.toThrow(/^reused:/);
    expect(next.applied()).toBe(0);
    next.advance(1);
    expect((await next.run(edit)).replay).toBe('applied');
    expect(next.applied()).toBe(1);
    expect(rows.size).toBe(1);
  });

  test('a restart during an edit refuses to guess whether the edit landed', async () => {
    const { restart } = persistedEdits();
    const pending = Promise.withResolvers<string>();
    const edit = { idempotencyKey: KEY };
    const first = restart().run(edit, () => pending.promise);
    const next = restart();
    try {
      await expect(next.run(edit)).rejects.toMatchObject({
        code: 'WRITE_OUTCOME_UNKNOWN',
      });
      expect(next.applied()).toBe(0);
    } finally {
      pending.resolve('done');
      await first;
    }
  });

  test('advancing the local wall clock cannot expire an in-memory edit early', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const edits = createDocumentEditIdempotency();
      const edit = {
        kind: 'agent-write-md',
        idempotencyKey: KEY,
        request: { documentPath: 'a' },
        context: caller('alice'),
      };
      const apply = vi.fn(async () => 'done');
      await edits.run(edit, refusals, apply);
      clock.mockReturnValue(3_600_000);
      await edits.run(edit, refusals, apply);
      expect(apply).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  test('a storage error cannot start an unrecorded edit or repeat a committed one', async () => {
    const { backing, restart } = persistedEdits();
    const { put } = backing;
    const edit = { idempotencyKey: KEY };
    const unavailable = new Error('KV write failed');
    backing.put = () => {
      throw unavailable;
    };
    const before = restart();
    await expect(before.run(edit)).rejects.toBe(unavailable);
    expect(before.applied()).toBe(0);
    backing.put = (key, record) => {
      if (record.state === 'answered') throw unavailable;
      put(key, record);
    };
    const after = restart();
    await expect(after.run(edit)).rejects.toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' });
    expect(after.applied()).toBe(1);
    const retry = restart();
    await expect(retry.run(edit)).rejects.toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' });
    expect(retry.applied()).toBe(0);
  });

  test('an edit without a key works even when the replay store is unavailable', async () => {
    const { backing, restart } = persistedEdits();
    backing.list = () => {
      throw new Error('KV read failed');
    };
    const edits = restart();
    await expect(edits.run({ idempotencyKey: KEY })).rejects.toThrow('KV read failed');
    expect(await edits.run({})).toEqual({ answer: { applied: 1 }, replay: 'applied' });
  });

  test('a restart releases a prewrite refusal and preserves a failure reporting a commit', async () => {
    const { restart } = persistedEdits();
    const edit = { idempotencyKey: KEY };
    const failure = refused('SERVICE_UNAVAILABLE', { reason: 'storage_error', committed: true });
    await expect(
      restart().run(edit, async () => {
        throw refused('NOT_FOUND');
      }),
    ).rejects.toThrow('NOT_FOUND');
    await expect(
      restart().run(edit, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    await expect(restart().run(edit)).rejects.toMatchObject({
      code: failure.code,
      data: failure.data,
    });
  });

  test('a restart remembers that an applied answer exceeded the UTF-8 byte limit', async () => {
    const { restart } = persistedEdits();
    const large = { idempotencyKey: OTHER_KEY };
    await restart({ answerBudgetPerCaller: 100, runningReservation: 1 }).run(large, async () =>
      '文'.repeat(50),
    );
    const retry = restart();
    await expect(retry.run(large)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      data: { committed: true },
    });
    expect(retry.applied()).toBe(0);
  });

  test('a full brain refuses another caller without losing an earlier edit', async () => {
    const { restart } = persistedEdits();
    await restart().run({ idempotencyKey: KEY });
    const next = restart({ capacity: 1 });
    await expect(next.run({ idempotencyKey: OTHER_KEY, context: caller('bob') })).rejects.toThrow(
      /^project-keys full after 600s:/,
    );
    expect((await next.run({ idempotencyKey: KEY })).replay).toBe('replayed');
    next.advance(600_000);
    expect((await next.run({ idempotencyKey: OTHER_KEY, context: caller('bob') })).replay).toBe(
      'applied',
    );
  });

  test('applies every request that names no key', async () => {
    const { run, applied } = harness();
    expect((await run({})).replay).toBe('applied');
    expect((await run({})).replay).toBe('applied');
    expect(applied()).toBe(2);
  });

  test('answers a repeat with the first answer for ten minutes, then applies again', async () => {
    const { run, applied, advance } = harness();
    const first = await run({ idempotencyKey: KEY });
    advance(10 * 60 * 1000 - 1);
    expect(await run({ idempotencyKey: KEY })).toEqual({
      answer: first.answer,
      replay: 'replayed',
    });
    expect(applied()).toBe(1);
    advance(1);
    expect(await run({ idempotencyKey: KEY })).toEqual({
      answer: { applied: 2 },
      replay: 'applied',
    });
  });

  test('joins a retry that arrives while the first request is still applying', async () => {
    const { run } = harness();
    let finish: (value: unknown) => void = () => {};
    let calls = 0;
    const slow = () => {
      calls += 1;
      const { promise, resolve } = Promise.withResolvers<unknown>();
      finish = resolve;
      return promise;
    };
    const first = run({ idempotencyKey: KEY }, slow);
    const retry = run({ idempotencyKey: KEY }, slow);
    finish('done');
    expect(await first).toEqual({ answer: 'done', replay: 'applied' });
    expect(await retry).toEqual({ answer: 'done', replay: 'replayed' });
    expect(calls).toBe(1);
  });

  test('refuses the key for a different payload, kind or agent session', async () => {
    const { run, applied } = harness();
    await run({ idempotencyKey: KEY });
    await expect(
      run({ idempotencyKey: KEY, request: { documentPath: 'a', body: { markdown: 'y' } } }),
    ).rejects.toThrow(/^reused: .*already used/);
    await expect(run({ idempotencyKey: KEY, kind: 'agent-patch' })).rejects.toThrow(/^reused/);
    await expect(
      run({ idempotencyKey: KEY, context: caller('alice', 'other-session') }),
    ).rejects.toThrow(/^reused/);
    expect(applied()).toBe(1);
  });

  test('keeps each caller its own keys', async () => {
    const { run, applied } = harness();
    await run({ idempotencyKey: KEY });
    expect((await run({ idempotencyKey: KEY, context: caller('bob') })).replay).toBe('applied');
    expect(applied()).toBe(2);
  });

  test('frees the key after a refusal that changed nothing so a corrected retry applies', async () => {
    const { run } = harness();
    await expect(
      run({ idempotencyKey: KEY }, () =>
        Promise.reject(refused('PRECONDITION_FAILED', { currentRevision: 'r2' })),
      ),
    ).rejects.toThrow('PRECONDITION_FAILED');
    expect(
      await run(
        { idempotencyKey: KEY, request: { documentPath: 'a', revision: 'r2' } },
        async () => 'ok',
      ),
    ).toEqual({ answer: 'ok', replay: 'applied' });
  });

  test('frees the key after a busy refusal that saved nothing so a retry after Retry-After applies', async () => {
    const { run } = harness();
    await expect(
      run({ idempotencyKey: KEY }, () =>
        Promise.reject(refused('SERVICE_UNAVAILABLE', { reason: 'busy', committed: false })),
      ),
    ).rejects.toThrow('SERVICE_UNAVAILABLE');
    expect(await run({ idempotencyKey: KEY }, async () => 'ok')).toEqual({
      answer: 'ok',
      replay: 'applied',
    });
  });

  test.each([
    ['an undeclared error', () => new Error('lost the connection after saving')],
    [
      'a failure reporting the change as saved',
      () => refused('SERVICE_UNAVAILABLE', { reason: 'storage_error', committed: true }),
    ],
    ['a refusal reporting the change as saved', () => refused('CONFLICT', { committed: true })],
    ['an undefined refusal code', () => new ORPCError('CONFLICT', { message: 'CONFLICT' })],
    [
      'a failure that makes no claim about saving',
      () => refused('SERVICE_UNAVAILABLE', { reason: 'unavailable' }),
    ],
  ])('replays %s rather than applying the change a second time', async (_, failure) => {
    const { run } = harness();
    let calls = 0;
    const fail = () => {
      calls += 1;
      return Promise.reject(failure());
    };
    const first = await run({ idempotencyKey: KEY }, fail).catch((error: unknown) => error);
    const again = await run({ idempotencyKey: KEY }, fail).catch((error: unknown) => error);
    expect(again).not.toBe(first);
    expect(again).toMatchObject({
      code: first instanceof ORPCError ? first.code : 'INTERNAL_SERVER_ERROR',
      message: first.message,
    });
    expect(calls).toBe(1);
  });

  test('counts only a defined refusal that saved nothing as having changed nothing', () => {
    expect(changedNothing(refused('NOT_FOUND'))).toBe(true);
    expect(changedNothing(refused('CONFLICT', { reason: 'in_conflict', committed: false }))).toBe(
      true,
    );
    expect(changedNothing(refused('CONFLICT', { committed: true }))).toBe(false);
    expect(
      changedNothing(refused('SERVICE_UNAVAILABLE', { reason: 'busy', committed: false })),
    ).toBe(true);
    expect(
      changedNothing(refused('SERVICE_UNAVAILABLE', { reason: 'storage_error', committed: false })),
    ).toBe(true);
    expect(changedNothing(refused('SERVICE_UNAVAILABLE', { reason: 'unavailable' }))).toBe(false);
    expect(changedNothing(refused('INSUFFICIENT_STORAGE'))).toBe(false);
    expect(changedNothing(new ORPCError('NOT_FOUND', { message: 'NOT_FOUND' }))).toBe(false);
    expect(changedNothing(new Error('NOT_FOUND'))).toBe(false);
  });

  test('refuses a caller a new key at its capacity until its oldest key expires', async () => {
    const THIRD_KEY = '9d2a4f60-3b1c-4e7a-8c55-1f0e6b2d7a39';
    const { run, applied, advance } = harness({ capacityPerCaller: 2 });
    await run({ idempotencyKey: KEY });
    advance(4 * 60 * 1000);
    await run({ idempotencyKey: OTHER_KEY });
    advance(60 * 1000);
    await expect(run({ idempotencyKey: THIRD_KEY })).rejects.toThrow(
      /^caller-keys full after 300s: /,
    );
    expect((await run({ idempotencyKey: KEY })).replay).toBe('replayed');
    expect((await run({})).replay).toBe('applied');
    expect((await run({ idempotencyKey: THIRD_KEY, context: caller('bob') })).replay).toBe(
      'applied',
    );
    advance(5 * 60 * 1000);
    expect((await run({ idempotencyKey: THIRD_KEY })).replay).toBe('applied');
    expect(applied()).toBe(5);
  });

  test('refuses every caller a new key while remembered answers fill the brain budget, until one expires', async () => {
    const { run, applied, advance } = harness({ answerBudget: 75, runningReservation: 1 });
    await run({ idempotencyKey: KEY }, async () => ({ text: 'x'.repeat(64) }));
    advance(60 * 1000);
    await expect(run({ idempotencyKey: OTHER_KEY, context: caller('bob') })).rejects.toThrow(
      /^project-answers full after 540s: This brain/,
    );
    expect((await run({ idempotencyKey: KEY })).replay).toBe('replayed');
    expect((await run({ context: caller('bob') })).replay).toBe('applied');
    advance(9 * 60 * 1000);
    expect((await run({ idempotencyKey: OTHER_KEY, context: caller('bob') })).replay).toBe(
      'applied',
    );
    expect(applied()).toBe(2);
  });

  test('counts an edit that is still running against the budget it may fill', async () => {
    const THIRD_KEY = '9d2a4f60-3b1c-4e7a-8c55-1f0e6b2d7a39';
    const { run } = harness({ answerBudget: 100, runningReservation: 40 });
    const finishes: Array<(value: unknown) => void> = [];
    const slow = () =>
      new Promise((resolve) => {
        finishes.push(resolve);
      });
    const first = run({ idempotencyKey: KEY }, slow);
    const second = run({ idempotencyKey: OTHER_KEY, context: caller('bob') }, slow);
    await expect(run({ idempotencyKey: THIRD_KEY, context: caller('carol') })).rejects.toThrow(
      /^project-answers full after 25s: This brain/,
    );
    for (const finish of finishes) finish({ ok: true });
    await Promise.all([first, second]);
    expect((await run({ idempotencyKey: THIRD_KEY, context: caller('carol') })).replay).toBe(
      'applied',
    );
  });

  test('keeps one caller from filling the answers every other caller shares', async () => {
    const { run, advance } = harness({
      answerBudget: 1000,
      answerBudgetPerCaller: 90,
      runningReservation: 1,
    });
    await run({ idempotencyKey: KEY }, async () => ({ text: 'x'.repeat(79) }));
    advance(60 * 1000);
    await expect(run({ idempotencyKey: OTHER_KEY })).rejects.toThrow(
      /^caller-answers full after 540s: Too many of your keyed answers/,
    );
    expect((await run({ idempotencyKey: OTHER_KEY, context: caller('bob') })).replay).toBe(
      'applied',
    );
  });

  test('answers a repeat with a copy of the applied answer, not the object the edit returned', async () => {
    const { run } = harness();
    const first = await run({ idempotencyKey: KEY }, async () => ({
      nested: { text: 'x'.repeat(64) },
    }));
    const again = await run({ idempotencyKey: KEY });
    expect(again.answer).toEqual({ nested: { text: 'x'.repeat(64) } });
    expect(again.answer).not.toBe(first.answer);
  });

  test('forgets a settled answer that outgrows the caller share while the brain budget holds it', async () => {
    const { run } = harness({
      answerBudget: 1000,
      answerBudgetPerCaller: 100,
      runningReservation: 1,
    });
    let keyRuns = 0;
    const first = await run({ idempotencyKey: KEY }, async () => {
      keyRuns += 1;
      return { text: 'x'.repeat(120) };
    });
    expect(first.answer).toEqual({ text: 'x'.repeat(120) });
    await expect(run({ idempotencyKey: KEY })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      data: { reason: 'storage_error', committed: true },
    });
    expect(keyRuns).toBe(1);
    expect((await run({ idempotencyKey: OTHER_KEY }, async () => 'ok')).replay).toBe('applied');
  });

  test('forgets a settled answer too large for a budget but keeps the key from re-executing', async () => {
    const { run } = harness({ answerBudget: 100, runningReservation: 1 });
    let keyRuns = 0;
    const first = await run({ idempotencyKey: KEY }, async () => {
      keyRuns += 1;
      return { text: 'x'.repeat(200) };
    });
    expect(first.answer).toEqual({ text: 'x'.repeat(200) });
    const again = await run({ idempotencyKey: KEY }).catch((error: unknown) => error);
    expect(again).toMatchObject({ code: 'SERVICE_UNAVAILABLE', data: { committed: true } });
    expect(keyRuns).toBe(1);
    expect((await run({ idempotencyKey: OTHER_KEY, context: caller('bob') })).replay).toBe(
      'applied',
    );
  });

  test('frees a refused edit’s reservation so the budget recovers before its window ends', async () => {
    const { run } = harness({ answerBudget: 64, runningReservation: 64 });
    let refuseKey: () => void = () => {};
    const first = run(
      { idempotencyKey: KEY },
      () =>
        new Promise((_resolve, reject) => {
          refuseKey = () => reject(refused('NOT_FOUND'));
        }),
    );
    await expect(run({ idempotencyKey: OTHER_KEY, context: caller('bob') })).rejects.toThrow(
      /^project-answers full after 25s: This brain/,
    );
    refuseKey();
    await first.catch(() => undefined);
    expect((await run({ idempotencyKey: OTHER_KEY, context: caller('bob') })).replay).toBe(
      'applied',
    );
  });

  test('recovers the budget when a running edit’s window expires, without counting its late answer twice', async () => {
    const THIRD_KEY = '9d2a4f60-3b1c-4e7a-8c55-1f0e6b2d7a39';
    const { run, advance } = harness({ answerBudget: 100, runningReservation: 100 });
    const deferred: Array<(value: unknown) => void> = [];
    const pending = () =>
      new Promise((resolve) => {
        deferred.push(resolve);
      });
    const first = run({ idempotencyKey: KEY }, pending);
    advance(10 * 60 * 1000);
    expect((await run({ idempotencyKey: OTHER_KEY, context: caller('bob') })).replay).toBe(
      'applied',
    );
    deferred[0]?.({ text: 'x'.repeat(478) });
    await first;
    await expect(run({ idempotencyKey: THIRD_KEY, context: caller('carol') })).rejects.toThrow(
      /^project-answers full after \d+s: This brain/,
    );
  });

  test('hands a replayed failure to the caller as a detached replay', async () => {
    const replays: unknown[] = [];
    const failure = Object.assign(
      new ORPCError('SERVICE_UNAVAILABLE', {
        message: 'storage failed',
        data: { reason: 'storage_error', committed: true },
        cause: new Error('disk full'),
      }),
      undefined,
    );
    const marking = {
      ...refusals,
      replayed: (error: unknown) => {
        replays.push(error);
        return error;
      },
    };
    const apply = () => Promise.reject(failure);
    const edit = {
      kind: 'agent-write-md',
      idempotencyKey: KEY,
      request: { documentPath: 'a' },
      context: caller('alice'),
    };
    const idempotency = createDocumentEditIdempotency();
    await expect(idempotency.run(edit, marking, apply)).rejects.toBe(failure);
    expect(replays).toEqual([]);
    await expect(idempotency.run(edit, marking, apply)).rejects.not.toBe(failure);
    const [replayed] = replays;
    expect(replayed).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: failure.message,
      data: { reason: 'storage_error', committed: true },
    });
    expect(replays).toEqual([replayed]);
    expect((replayed as { cause?: unknown }).cause).toBeUndefined();
  });

  test('charges a kept failure to the answer budgets like a success', async () => {
    const failure = refused('SERVICE_UNAVAILABLE', {
      reason: 'storage_error',
      committed: true,
      pad: 'x'.repeat(120),
    });
    const record = {
      code: failure.code,
      message: failure.message,
      data: failure.data as object,
    };
    const budget = JSON.stringify(record).length + 20;
    const { run } = harness({
      answerBudget: budget * 4,
      answerBudgetPerCaller: budget,
      runningReservation: 1,
    });
    let keyRuns = 0;
    await expect(
      run({ idempotencyKey: KEY }, () => {
        keyRuns += 1;
        return Promise.reject(failure);
      }),
    ).rejects.toBe(failure);
    expect(keyRuns).toBe(1);
    await expect(run({ idempotencyKey: KEY })).rejects.not.toBe(failure);
    expect(keyRuns).toBe(1);
    const second = await run({ idempotencyKey: OTHER_KEY }, async () => ({ text: 'x'.repeat(40) }));
    expect(second.replay).toBe('applied');
    await expect(run({ idempotencyKey: OTHER_KEY })).rejects.toBeInstanceOf(ORPCError);
    await expect(run({ idempotencyKey: KEY })).rejects.not.toBe(failure);
  });

  test.each([
    ['claims no commit for a failure that made no claim', {}, undefined],
    ['claims the commit a dropped failure reported', { committed: true }, true],
  ])('an over-budget kept failure %s on its replay', async (_name, claim, committed) => {
    const failure = refused('SERVICE_UNAVAILABLE', {
      reason: 'unavailable',
      ...claim,
      pad: 'x'.repeat(200),
    });
    const { run } = harness({ answerBudgetPerCaller: 100, runningReservation: 1 });
    let keyRuns = 0;
    const fail = () => {
      keyRuns += 1;
      return Promise.reject(failure);
    };
    await expect(run({ idempotencyKey: KEY }, fail)).rejects.toBe(failure);
    const replay = run({ idempotencyKey: KEY }, fail);
    await expect(replay).rejects.toBeInstanceOf(ORPCError);
    const answer = (await replay.catch((error: unknown) => error)) as ORPCError<string, object>;
    expect(answer.data).toEqual({
      reason: 'storage_error',
      ...(committed === undefined ? {} : { committed }),
    });
    expect(keyRuns).toBe(1);
  });

  test('keeps the commit claim of a kept failure whose data cannot be serialized', async () => {
    const failure = refused('SERVICE_UNAVAILABLE', {
      reason: 'storage_error',
      committed: true,
      size: 1n,
    });
    const { run } = harness();
    await expect(run({ idempotencyKey: KEY }, () => Promise.reject(failure))).rejects.toBe(failure);
    const replay = (await run({ idempotencyKey: KEY }).catch(
      (error: unknown) => error,
    )) as ORPCError<string, object>;
    expect(replay).not.toBe(failure);
    expect(replay).toMatchObject({ code: 'SERVICE_UNAVAILABLE', data: { committed: true } });
  });
});

test('only a proven prewrite refusal releases a 503 key', () => {
  const ambiguous = new ORPCError('SERVICE_UNAVAILABLE');
  const committed = new ORPCError('SERVICE_UNAVAILABLE', { data: { committed: true } });
  expect(changedNothing(ambiguous)).toBe(false);
  expect(changedNothing(refusedBeforeWriting(ambiguous))).toBe(true);
  expect(refusedBeforeWriting(committed)).toBe(committed);
  expect(changedNothing(committed)).toBe(false);
  expect(changedNothing(refusedBeforeWriting(new TypeError('unexpected')))).toBe(false);
});

test('prewrite provenance preserves typed refusal identity and strict wire data', () => {
  const error = refused('FORBIDDEN', {
    reason: 'permission',
    permission: 'can_edit',
    retryable: false,
  });
  const data = error.data;
  expect(refusedBeforeWriting(error)).toBe(error);
  expect(error.defined).toBe(true);
  expect(error.data).toBe(data);
  expect(error.data).toEqual({ reason: 'permission', permission: 'can_edit', retryable: false });
  expect(changedNothing(error)).toBe(true);
});
