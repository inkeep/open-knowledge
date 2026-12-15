import { describe, expect, test } from 'vitest';
import {
  createKeyedChangeLedger,
  createKeyedChanges,
  type KeyedChangeBacking,
  type KeyedChangeMemory,
  type KeyedChangeRecord,
  type KeyedChangeSettled,
} from './keyed-changes.ts';

const KEY = '6f1c1a52-58f5-4f0f-9a43-2f1a3c0e9b11';
const OTHER_KEY = '0b7e2d5c-1a43-4c55-8f1e-7d9b2c3a4e66';

function storedBacking() {
  const stored = new Map<string, KeyedChangeRecord>();
  const backing: KeyedChangeBacking = {
    list: () => stored.entries(),
    put: (name, record) => {
      stored.set(name, record);
    },
    delete: (name) => {
      stored.delete(name);
    },
  };
  return { stored, backing };
}

const remember = (settled: KeyedChangeSettled<unknown>): KeyedChangeMemory =>
  settled.ok ? { kind: 'answer', answer: JSON.stringify(settled.value) } : { kind: 'forget' };

function harness(options: Parameters<typeof createKeyedChanges>[0] = {}) {
  let clock = 1_000;
  const changes = createKeyedChanges({ now: () => clock, ...options });
  let applied = 0;
  const run = (
    change: { key?: string; request?: unknown; caller?: string; operation?: string } = {},
    apply: () => Promise<unknown> = async () => ({ copy: `Note ${++applied}.md` }),
    keep: (settled: KeyedChangeSettled<unknown>) => KeyedChangeMemory = remember,
  ) =>
    changes.run(
      {
        caller: change.caller ?? 'user-a',
        operation: change.operation ?? 'brains_documents_duplicate',
        key: 'key' in change ? change.key : KEY,
        request: change.request ?? { path: 'Note.md' },
      },
      { apply, remember: keep },
    );
  return {
    run,
    applied: () => applied,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('keyed changes', () => {
  test('a repeat with the same key answers the first answer without applying again', async () => {
    const { run, applied } = harness();
    const first = await run();
    const second = await run();
    expect(first).toEqual({ kind: 'applied', settled: { ok: true, value: { copy: 'Note 1.md' } } });
    expect(second).toEqual({
      kind: 'replayed',
      answer: JSON.stringify({ copy: 'Note 1.md' }),
      joined: false,
    });
    expect(applied()).toBe(1);
  });

  test('a repeat while the first is running waits for it and answers its answer', async () => {
    const { run, applied } = harness();
    const { promise: release, resolve } = Promise.withResolvers<void>();
    const first = run({}, async () => {
      await release;
      return { copy: 'Held.md' };
    });
    const second = run();
    resolve();
    expect(await first).toMatchObject({ kind: 'applied' });
    expect(await second).toEqual({
      kind: 'replayed',
      answer: JSON.stringify({ copy: 'Held.md' }),
      joined: true,
    });
    expect(applied()).toBe(0);
  });

  test('a retry that joined before expiry still receives the first answer after cleanup', async () => {
    const { run, applied, advance } = harness({ windowMs: 1_000 });
    const original = Promise.withResolvers<string>();
    const first = run({}, () => original.promise);
    const retry = run();
    advance(1_000);
    await run({ key: OTHER_KEY }, async () => 'unrelated');
    original.resolve('first');
    await first;
    expect(await retry).toEqual({
      kind: 'replayed',
      answer: JSON.stringify('first'),
      joined: true,
    });
    expect(applied()).toBe(0);
  });

  test('the same key with another request is refused and stays bound to the first', async () => {
    const { run, applied } = harness();
    await run();
    expect(await run({ request: { path: 'Other.md' } })).toEqual({ kind: 'reused' });
    expect(await run({ operation: 'brains_documents_move' })).toEqual({ kind: 'reused' });
    expect(await run()).toMatchObject({ kind: 'replayed' });
    expect(applied()).toBe(1);
  });

  test('keys of different callers do not meet', async () => {
    const { run, applied } = harness();
    await run({ caller: 'user-a' });
    expect(await run({ caller: 'user-b' })).toMatchObject({ kind: 'applied' });
    expect(applied()).toBe(2);
  });

  test('a failure the attempt does not remember frees the key for a retry', async () => {
    const { run, applied } = harness();
    const refused = await run({}, () => Promise.reject(new Error('name taken')));
    expect(refused).toMatchObject({ kind: 'applied', settled: { ok: false } });
    expect(await run()).toMatchObject({ kind: 'applied', settled: { ok: true } });
    expect(applied()).toBe(1);
  });

  test('a request without a key applies every time', async () => {
    const { run, applied } = harness();
    expect(await run({ key: undefined })).toMatchObject({ kind: 'unkeyed' });
    expect(await run({ key: undefined })).toMatchObject({ kind: 'unkeyed' });
    expect(applied()).toBe(2);
  });

  test('a key is forgotten after the window, so a repeat then applies again', async () => {
    const { run, applied, advance } = harness({ windowMs: 1_000 });
    await run();
    advance(999);
    expect(await run()).toMatchObject({ kind: 'replayed' });
    advance(1);
    expect(await run()).toMatchObject({ kind: 'applied' });
    expect(applied()).toBe(2);
  });

  test('a late answer cannot replace the answer of a new attempt under the expired key', async () => {
    const { run, advance } = harness({ windowMs: 1_000 });
    const original = Promise.withResolvers<string>();
    const first = run({}, () => original.promise);
    advance(1_000);
    const current = Promise.withResolvers<string>();
    const second = run({}, () => current.promise);
    original.resolve('expired');
    await first;
    const retry = run();
    current.resolve('current');
    await second;
    expect(await retry).toEqual({
      kind: 'replayed',
      answer: JSON.stringify('current'),
      joined: true,
    });
    expect(await run()).toEqual({
      kind: 'replayed',
      answer: JSON.stringify('current'),
      joined: false,
    });
  });

  test('a caller at its key limit gives up the oldest answered key instead of refusing a new one', async () => {
    const { run, applied, advance } = harness({ maxKeysPerCaller: 1, windowMs: 60_000 });
    await run();
    advance(15_000);
    expect(await run({ key: OTHER_KEY })).toMatchObject({ kind: 'applied' });
    expect(await run({ key: OTHER_KEY })).toMatchObject({ kind: 'replayed' });
    expect(await run()).toMatchObject({ kind: 'applied' });
    expect(applied()).toBe(3);
  });

  test('a key whose repeat answers unknown is kept when the store is full, so it is never applied again', async () => {
    const { run, applied, advance } = harness({ maxKeysPerCaller: 1, windowMs: 60_000 });
    await run(
      {},
      async () => 'failed',
      () => ({ kind: 'unknown' }),
    );
    advance(15_000);
    expect(await run({ key: OTHER_KEY })).toEqual({ kind: 'full', retryAfterSeconds: 45 });
    expect(await run()).toEqual({ kind: 'interrupted' });
    expect(applied()).toBe(0);
  });

  test('a caller whose remembered keys are all still running is told when the oldest frees', async () => {
    const { run, advance } = harness({ maxKeysPerCaller: 1, windowMs: 60_000 });
    void run({}, () => new Promise<never>(() => {}));
    advance(15_000);
    expect(await run({ key: OTHER_KEY })).toEqual({ kind: 'full', retryAfterSeconds: 45 });
  });

  test('an answer over the budget is applied but a repeat cannot answer it again', async () => {
    const { run, applied } = harness({ answerBudgetPerCaller: 8 });
    const first = run();
    const retry = run();
    expect(await first).toMatchObject({ kind: 'applied', settled: { ok: true } });
    expect(await retry).toEqual({ kind: 'interrupted' });
    expect(await run()).toEqual({ kind: 'interrupted' });
    expect(applied()).toBe(1);
  });

  test('the caller and brain budgets count UTF-8 bytes of new and saved answers', async () => {
    const { run } = harness({ answerBudgetPerCaller: 10, answerBudget: 15 });
    const copy = async () => '文文';
    const one = async () => '文';
    await run({}, copy);
    expect(await run()).toMatchObject({ kind: 'replayed' });
    await run({ key: OTHER_KEY }, one);
    expect(await run({ key: OTHER_KEY })).toEqual({ kind: 'interrupted' });
    await run({ caller: 'user-b' }, copy);
    expect(await run({ caller: 'user-b' })).toEqual({ kind: 'interrupted' });
  });
});

describe('keyed changes over stored records', () => {
  test('a settled answer survives a new ledger over the same storage', async () => {
    const { backing } = storedBacking();
    let applied = 0;
    const apply = async () => ({ copy: `Note ${++applied}.md` });
    const change = { caller: 'user-a', operation: 'op', key: KEY, request: { path: 'Note.md' } };
    await createKeyedChanges({ ledger: createKeyedChangeLedger(backing) }).run(change, {
      apply,
      remember,
    });
    const restarted = createKeyedChanges({ ledger: createKeyedChangeLedger(backing) });
    expect(await restarted.run(change, { apply, remember })).toEqual({
      kind: 'replayed',
      answer: JSON.stringify({ copy: 'Note 1.md' }),
      joined: false,
    });
    expect(applied).toBe(1);
  });

  test('a first attempt cut off before its answer is never applied again', async () => {
    const { backing } = storedBacking();
    const change = { caller: 'user-a', operation: 'op', key: KEY, request: { path: 'Note.md' } };
    void createKeyedChanges({ ledger: createKeyedChangeLedger(backing) }).run(change, {
      apply: () => new Promise<never>(() => {}),
      remember,
    });
    let applied = 0;
    const restarted = createKeyedChanges({ ledger: createKeyedChangeLedger(backing) });
    expect(
      await restarted.run(change, {
        apply: async () => ({ applied: ++applied }),
        remember,
      }),
    ).toEqual({ kind: 'interrupted' });
    expect(applied).toBe(0);
  });

  test('expired records leave storage when it is read and on the next keyed change', async () => {
    const { stored, backing } = storedBacking();
    let clock = 0;
    const now = () => clock;
    const changes = createKeyedChanges({
      ledger: createKeyedChangeLedger(backing, now),
      now,
      windowMs: 1_000,
    });
    for (let index = 0; index < 50; index += 1)
      await changes.run(
        {
          caller: 'user-a',
          operation: 'op',
          key: crypto.randomUUID(),
          request: { index },
        },
        { apply: async () => index, remember },
      );
    expect(stored.size).toBe(50);
    clock = 1_000;
    expect(createKeyedChangeLedger(backing, now).size()).toBe(0);
    expect(stored.size).toBe(0);
    await changes.run(
      { caller: 'user-a', operation: 'op', key: KEY, request: {} },
      { apply: async () => 'last', remember },
    );
    expect(stored.size).toBe(1);
  });

  test('stored records stay within the key limit however many keys arrive', async () => {
    const { stored, backing } = storedBacking();
    const changes = createKeyedChanges({
      ledger: createKeyedChangeLedger(backing),
      maxKeys: 10,
    });
    for (let index = 0; index < 40; index += 1)
      await changes.run(
        {
          caller: `user-${index}`,
          operation: 'op',
          key: crypto.randomUUID(),
          request: { index },
        },
        { apply: async () => index, remember },
      );
    expect(stored.size).toBe(10);
  });
});
