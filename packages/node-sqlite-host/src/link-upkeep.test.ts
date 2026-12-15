import { PinoLogger } from '@inkeep/openknowledge-server';
import type { WritesListener } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import type { NodeBrainDb } from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type LinkUpkeep, linkReadWarmer, startLinkUpkeep } from './link-upkeep.ts';

const START = Date.parse('2026-11-04T12:00:00Z');

interface Fake {
  passes: number[];
  rearms: number;
  rearmFails: number;
  writeListeners: WritesListener[];
  holdResolve?: Promise<void>;
}

let fake: Fake;
let upkeep: LinkUpkeep | undefined;

function fakeDb(): NodeBrainDb {
  const tx = { query: () => ({ rows: [], rowCount: 0 }) };
  const db = {
    now: () => Date.now(),
    query: async (sql: string) => {
      if (sql.startsWith('SELECT MIN(due) AS due FROM ('))
        return { rows: [{ due: null }], rowCount: 1 };
      if (sql.includes('FROM link_resolve_queue WHERE available_at <= ?')) {
        fake.passes.push(Date.now() - START);
        await fake.holdResolve;
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    },
    transaction: async (body: (t: typeof tx) => unknown, options?: { mode?: string }) => {
      if (options?.mode === 'immediate') {
        fake.rearms += 1;
        if (fake.rearmFails > 0) {
          fake.rearmFails -= 1;
          throw new Error('database is locked');
        }
      }
      return body(tx);
    },
    onWrites: (listener: WritesListener) => {
      fake.writeListeners.push(listener);
      return () => {
        fake.writeListeners = fake.writeListeners.filter((other) => other !== listener);
      };
    },
  };
  return db as unknown as NodeBrainDb;
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  fake = { passes: [], rearms: 0, rearmFails: 0, writeListeners: [] };
});

afterEach(async () => {
  await upkeep?.close();
  upkeep = undefined;
  vi.useRealTimers();
});

const settled = () => vi.advanceTimersByTimeAsync(0);

test('parked link work is re-armed once per process, before the first pass, and again after a failed attempt', async () => {
  fake.rearmFails = 1;
  upkeep = startLinkUpkeep({ db: fakeDb() });
  await settled();
  expect({ rearms: fake.rearms, passes: fake.passes }).toEqual({ rearms: 1, passes: [0] });

  await vi.advanceTimersByTimeAsync(2_000);
  for (const listener of fake.writeListeners) listener(new Set(['link-index']));
  await vi.advanceTimersByTimeAsync(50);
  expect({ rearms: fake.rearms, passes: fake.passes }).toEqual({ rearms: 2, passes: [0, 2_050] });

  for (const listener of fake.writeListeners) listener(new Set(['link-index']));
  await vi.advanceTimersByTimeAsync(50);
  expect({ rearms: fake.rearms, passes: fake.passes }).toEqual({
    rearms: 2,
    passes: [0, 2_050, 2_100],
  });
});

test('a close during a pass runs no later pass, even after a write arrived during that pass', async () => {
  const held = Promise.withResolvers<void>();
  fake.holdResolve = held.promise;
  upkeep = startLinkUpkeep({ db: fakeDb() });
  await settled();
  expect(fake.passes).toEqual([0]);

  for (const listener of fake.writeListeners) listener(new Set(['document-head']));
  const closing = upkeep.close();
  fake.holdResolve = undefined;
  held.resolve();
  await closing;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fake.passes).toEqual([0]);
});

test('a write during a pass causes one follow-up pass once the running pass settles', async () => {
  const held = Promise.withResolvers<void>();
  fake.holdResolve = held.promise;
  upkeep = startLinkUpkeep({ db: fakeDb() });
  await settled();
  expect(fake.passes).toEqual([0]);

  for (const listener of fake.writeListeners) listener(new Set(['document-head']));
  await vi.advanceTimersByTimeAsync(60);
  expect(fake.passes).toEqual([0]);

  fake.holdResolve = undefined;
  held.resolve();
  await vi.advanceTimersByTimeAsync(50);
  expect(fake.passes).toEqual([0, 110]);

  await vi.advanceTimersByTimeAsync(60_000);
  expect(fake.passes).toEqual([0, 110]);
});

test('a link read whose mirroring step fails logs the failure and still settles the link tables', async () => {
  const warned = vi.spyOn(PinoLogger.prototype, 'warn').mockImplementation(() => undefined);
  let settles = 0;
  try {
    await linkReadWarmer({
      mirrorWaitingPages: () => Promise.reject(new Error('database is locked')),
      settle: async () => {
        settles += 1;
      },
      budgetMs: 2_000,
    })();
    expect(settles).toBe(1);
    expect(warned.mock.calls.map(([, message]) => message)).toEqual([
      'A link read could not mirror the pages the link tables wait for; it settles them as they are',
    ]);
  } finally {
    warned.mockRestore();
  }
});
