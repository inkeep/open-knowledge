import { randomUUID } from 'node:crypto';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  BrainSearchRefusedError,
  BrainSearchWaitError,
  paletteBrainSearchQuery,
} from './command-palette-brain-search.ts';
import { type PaletteBrainSearch, PaletteBrainSearchFailure } from './palette-brain-switch.ts';

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

async function busyAnswer(): Promise<unknown> {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://cloud.example',
    fetch: async () =>
      Response.json(
        { defined: false, code: 'SERVICE_UNAVAILABLE', message: 'Busy' },
        { status: 503 },
      ),
  });
  return api.brains.search({ brainId: 'brain', query: 'plan' }).catch((error: unknown) => error);
}

function busyThenReady(): { brainSearch: PaletteBrainSearch; sends: () => number } {
  let sends = 0;
  const brainSearch: PaletteBrainSearch = {
    current: null,
    brains: [],
    queryKey: (brainKey, query) => ['account', 'search', brainKey, query],
    search: async () => {
      sends += 1;
      if (sends === 1) throw new PaletteBrainSearchFailure(await busyAnswer(), 10_000);
      return { entries: [], pageFiles: [], rows: 0 };
    },
    open: () => {},
  };
  return { brainSearch, sends: () => sends };
}

test('a search of the same brain with a new text still waits as long as the server asked', async () => {
  const { brainSearch, sends } = busyThenReady();
  const brain = `brain-${randomUUID()}`;
  const { queryFn } = paletteBrainSearchQuery(brainSearch, brain, 'plan', true);

  await expect(queryFn({ signal: new AbortController().signal })).rejects.toBeInstanceOf(
    BrainSearchWaitError,
  );
  const startedAgain = paletteBrainSearchQuery(brainSearch, brain, 'plans', true).queryFn({
    signal: new AbortController().signal,
  });
  await vi.advanceTimersByTimeAsync(9_900);
  expect(sends()).toBe(1);

  await vi.advanceTimersByTimeAsync(200);
  await expect(startedAgain).resolves.toEqual({ entries: [], truncated: false });
  expect(sends()).toBe(2);
});

test('a read that waited for a free slot does not reach a brain that asked for a wait meanwhile', async () => {
  const brain = `brain-${randomUUID()}`;
  const held: (() => void)[] = [];
  let brainSends = 0;
  const failFirst = Promise.withResolvers<void>();
  const brainSearch: PaletteBrainSearch = {
    current: null,
    brains: [],
    queryKey: (brainKey, query) => ['account', 'search', brainKey, query],
    search: async (brainKey) => {
      if (brainKey !== brain) {
        await new Promise<void>((release) => held.push(release));
        return { entries: [], pageFiles: [], rows: 0 };
      }
      brainSends += 1;
      if (brainSends > 1) return { entries: [], pageFiles: [], rows: 0 };
      await failFirst.promise;
      throw new PaletteBrainSearchFailure(await busyAnswer(), 10_000);
    },
    open: () => {},
  };
  const cancel = new AbortController();
  const start = (brainKey: string, text: string) =>
    paletteBrainSearchQuery(brainSearch, brainKey, text, true).queryFn({ signal: cancel.signal });
  const others = [1, 2, 3].map((index) => start(`other-${randomUUID()}`, `held ${index}`));
  const first = start(brain, 'plan');
  const queued = start(brain, 'plans');

  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(brainSends).toBe(1);
    failFirst.resolve();
    await expect(first).rejects.toBeInstanceOf(BrainSearchWaitError);
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(9_900);
    expect(brainSends).toBe(1);

    await vi.advanceTimersByTimeAsync(200);
    expect(brainSends).toBe(2);
    await expect(queued).resolves.toEqual({ entries: [], truncated: false });
  } finally {
    failFirst.resolve();
    cancel.abort();
    for (const release of held) release();
    await Promise.allSettled([first, queued, ...others]);
  }
});

test('a search that waits out a server wait stops when it is cancelled', async () => {
  const { brainSearch, sends } = busyThenReady();
  const { queryFn } = paletteBrainSearchQuery(brainSearch, `brain-${randomUUID()}`, 'plan', true);
  await expect(queryFn({ signal: new AbortController().signal })).rejects.toBeInstanceOf(
    BrainSearchWaitError,
  );

  const cancel = new AbortController();
  const startedAgain = queryFn({ signal: cancel.signal });
  cancel.abort();

  await expect(startedAgain).rejects.toThrow();
  expect(sends()).toBe(1);
});

async function refusedAnswer(status: number, code: string, data: unknown): Promise<unknown> {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://cloud.example',
    fetch: async () => Response.json({ defined: true, code, message: 'Refused', data }, { status }),
  });
  return api.brains.search({ brainId: 'brain', query: 'plan' }).catch((error: unknown) => error);
}

function failingOnce(answer: () => Promise<unknown>): PaletteBrainSearch {
  return {
    current: null,
    brains: [],
    queryKey: (brainKey, query) => ['account', 'search', brainKey, query],
    search: async () => {
      throw new PaletteBrainSearchFailure(await answer(), undefined);
    },
    open: () => {},
  };
}

function searchOnce(brainSearch: PaletteBrainSearch): Promise<unknown> {
  const { queryFn } = paletteBrainSearchQuery(brainSearch, `brain-${randomUUID()}`, 'plan', true);
  return queryFn({ signal: new AbortController().signal });
}

test('an unavailable search with a reason the app does not know waits when the server says retrying helps', async () => {
  const failure = searchOnce(
    failingOnce(() =>
      refusedAnswer(503, 'SERVICE_UNAVAILABLE', {
        reason: 'index_resharding',
        retryable: true,
        retryAfterSeconds: 3,
      }),
    ),
  );
  await expect(failure).rejects.toBeInstanceOf(BrainSearchWaitError);
  await expect(failure).rejects.toMatchObject({ reason: 'transient', serverWaitMs: 3_000 });
});

test('an unavailable search with a reason the app does not know is not waited on when retrying does not help', async () => {
  const failure = searchOnce(
    failingOnce(() =>
      refusedAnswer(503, 'SERVICE_UNAVAILABLE', { reason: 'index_retired', retryable: false }),
    ),
  );
  await expect(failure).rejects.not.toBeInstanceOf(BrainSearchWaitError);
  await expect(failure).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
});

test('a refused search with a reason the app does not know asks for a shorter query', async () => {
  const failure = searchOnce(
    failingOnce(() =>
      refusedAnswer(400, 'BAD_REQUEST', { reason: 'too_many_scopes', retryable: false }),
    ),
  );
  await expect(failure).rejects.toBeInstanceOf(BrainSearchRefusedError);
  await expect(failure).rejects.toMatchObject({ hint: 'refused-too-long' });
});
