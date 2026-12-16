import { setTimeout as wait } from 'node:timers/promises';
import {
  type CloudBrainId,
  type CloudServer,
  type DeviceBrainId,
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import type { FetchApiConfigResult } from './api-config';
import { enterBrain, enterLoneFile, getShownBrain, switchBrainScope } from './brain-scope';
import {
  CLOUD_COLLAB_POLL_LIMITS,
  type CollabUrlError,
  initialCollabUrlState,
  loadCloudBrainConfig,
  runCollabUrlPoll,
  TERMINAL_AFTER_MS,
} from './use-collab-url';

const LONE_FILE_DIGEST = await loneFileDigest('/tmp/notes.md');

interface ManualScheduler {
  now: () => number;
  setTimeout: (cb: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout: (handle: ReturnType<typeof globalThis.setTimeout>) => void;
  advanceTime: (ms: number) => Promise<void>;
  pendingCount: () => number;
}

function createManualScheduler(): ManualScheduler {
  type Entry = { id: number; cb: () => void; dueAt: number };
  const queue: Entry[] = [];
  let now = 0;
  let nextId = 1;
  return {
    now: () => now,
    setTimeout: (cb, ms) => {
      const id = nextId++;
      queue.push({ id, cb, dueAt: now + ms });
      return id as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: (handle) => {
      const id = handle as unknown as number;
      const idx = queue.findIndex((e) => e.id === id);
      if (idx >= 0) queue.splice(idx, 1);
    },
    async advanceTime(ms) {
      const target = now + ms;
      for (let pass = 0; pass < 200; pass++) {
        const due = queue.filter((e) => e.dueAt <= target);
        if (due.length === 0) break;
        due.sort((a, b) => a.dueAt - b.dueAt);
        const next = due[0];
        if (!next) break;
        const idx = queue.indexOf(next);
        if (idx >= 0) queue.splice(idx, 1);
        now = next.dueAt;
        next.cb();
        await wait(0);
      }
      now = target;
    },
    pendingCount: () => queue.length,
  };
}

function makeDeps(overrides?: {
  fetchConfig?: (signal: AbortSignal) => Promise<FetchApiConfigResult>;
  fallbackUrl?: () => string;
  terminalAfterMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
}) {
  const scheduler = createManualScheduler();
  const states: Array<{
    collabUrl: string | null;
    attempts: number;
    terminal: boolean;
    lastError: unknown;
  }> = [];
  const logged: Array<{ level: 'info' | 'warn'; msg: string }> = [];
  const deps = {
    fetchConfig:
      overrides?.fetchConfig ??
      (async (): Promise<FetchApiConfigResult> => ({
        status: 'ok' as const,
        config: { collabUrl: 'ws://localhost:52000/collab', previewUrl: null, port: 3000 },
      })),
    fallbackUrl: overrides?.fallbackUrl ?? (() => 'ws://localhost:5173/collab'),
    now: scheduler.now,
    setTimeout: scheduler.setTimeout,
    clearTimeout: scheduler.clearTimeout,
    onStateChange: (next: {
      collabUrl: string | null;
      attempts: number;
      terminal: boolean;
      lastError: unknown;
    }) => {
      states.push({ ...next });
    },
    terminalAfterMs: overrides?.terminalAfterMs,
    initialDelayMs: overrides?.initialDelayMs,
    maxDelayMs: overrides?.maxDelayMs,
    log: {
      info: (msg: string) => logged.push({ level: 'info', msg }),
      warn: (msg: string) => logged.push({ level: 'warn', msg }),
    },
  };
  return { deps, scheduler, states, logged };
}

describe('runCollabUrlPoll', () => {
  test('resolves healthy /v1/brains/local/bootstrap with a real collabUrl on first tick', async () => {
    const { deps, scheduler, states } = makeDeps();
    const handle = runCollabUrlPoll(deps);
    await wait(0);
    await wait(0);

    expect(states.length).toBeGreaterThanOrEqual(1);
    const last = states[states.length - 1];
    expect(last?.collabUrl).toBe('ws://localhost:52000/collab');
    expect(last?.terminal).toBe(false);
    expect(last?.attempts).toBe(1);
    expect(scheduler.pendingCount()).toBe(0);
    handle.cancel();
  });

  test('falls back to same-origin WS URL when /v1/brains/local/bootstrap is absent (404)', async () => {
    const { deps, states } = makeDeps({
      fetchConfig: async (): Promise<FetchApiConfigResult> => ({ status: 'absent' }),
      fallbackUrl: () => 'ws://localhost:5173/collab',
    });
    const handle = runCollabUrlPoll(deps);
    await wait(0);
    await wait(0);

    const last = states[states.length - 1];
    expect(last?.collabUrl).toBe('ws://localhost:5173/collab');
    handle.cancel();
  });

  test('retries on null-collab and logs the missing port once across retries', async () => {
    let callCount = 0;
    const { deps, scheduler, states, logged } = makeDeps({
      fetchConfig: async (): Promise<FetchApiConfigResult> => {
        callCount += 1;
        if (callCount < 4) {
          return { status: 'ok', config: { collabUrl: null, previewUrl: null, port: 3000 } };
        }
        return {
          status: 'ok',
          config: { collabUrl: 'ws://localhost:52000/collab', previewUrl: null, port: 3000 },
        };
      },
    });
    runCollabUrlPoll(deps);
    await wait(0);
    await wait(0);
    await scheduler.advanceTime(2_100);
    await scheduler.advanceTime(4_100);
    await scheduler.advanceTime(8_100);

    const last = states[states.length - 1];
    expect(last?.collabUrl).toBe('ws://localhost:52000/collab');
    expect(callCount).toBe(4);

    const infoLogs = logged.filter((l) => l.level === 'info');
    expect(infoLogs.slice(0, -1)).toEqual([
      { level: 'info', msg: expect.stringContaining('no port yet') },
    ]);
  });

  test('a read that throws is logged as a failed read before the retry', async () => {
    let callCount = 0;
    const { deps, scheduler, states, logged } = makeDeps({
      fetchConfig: async (): Promise<FetchApiConfigResult> => {
        callCount += 1;
        if (callCount === 1) throw new Error('offline snapshot unreadable');
        return {
          status: 'ok',
          config: { collabUrl: 'ws://localhost:52000/collab', previewUrl: null, port: 3000 },
        };
      },
    });
    runCollabUrlPoll(deps);
    await wait(0);
    await wait(0);

    expect(states.at(-1)?.lastError).toEqual({ kind: 'error', code: 'network' });
    expect(logged.filter((l) => l.level === 'warn').map((l) => l.msg)).toEqual([
      expect.stringContaining('threw Error: offline snapshot unreadable'),
    ]);

    await scheduler.advanceTime(2_100);
    expect(states.at(-1)?.collabUrl).toBe('ws://localhost:52000/collab');
  });

  test('transitions to terminal when TERMINAL_AFTER_MS elapses without resolution', async () => {
    const { deps, scheduler, states } = makeDeps({
      fetchConfig: async (): Promise<FetchApiConfigResult> => ({
        status: 'ok',
        config: { collabUrl: null, previewUrl: null, port: 3000 },
      }),
      terminalAfterMs: 1_000,
      initialDelayMs: 100,
      maxDelayMs: 400,
    });
    runCollabUrlPoll(deps);
    await wait(0);
    await wait(0);
    await scheduler.advanceTime(150);
    await scheduler.advanceTime(250);
    await scheduler.advanceTime(500);
    await scheduler.advanceTime(500);

    const terminal = states.find((s) => s.terminal === true);
    expect(terminal).toBeDefined();
    expect(terminal?.collabUrl).toBe(null);
    expect(scheduler.pendingCount()).toBe(0);
  });

  test('TERMINAL_AFTER_MS default is 30s (matches doc constant)', () => {
    expect(TERMINAL_AFTER_MS).toBe(30_000);
  });

  test('cancel() aborts in-flight fetch and clears pending timer', async () => {
    let aborted = false;
    const { deps, scheduler } = makeDeps({
      fetchConfig: (signal: AbortSignal): Promise<FetchApiConfigResult> =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            const err = new Error('aborted') as Error & { name: string };
            err.name = 'AbortError';
            reject(err);
          });
        }),
      terminalAfterMs: 1_000,
    });
    const handle = runCollabUrlPoll(deps);
    await wait(0);
    handle.cancel();
    await wait(0);

    expect(aborted).toBe(true);
    const pendingBefore = scheduler.pendingCount();
    await scheduler.advanceTime(5_000);
    expect(scheduler.pendingCount()).toBeLessThanOrEqual(pendingBefore);
  });

  test('post-resolve: no further ticks are scheduled (terminal loop exit)', async () => {
    const { deps, scheduler } = makeDeps();
    runCollabUrlPoll(deps);
    await wait(0);
    await wait(0);

    expect(scheduler.pendingCount()).toBe(0);
    await scheduler.advanceTime(60_000);
    expect(scheduler.pendingCount()).toBe(0);
  });

  test('retry semantics — starting a second loop with fresh deps resets the wall-clock', async () => {
    const {
      deps: deps1,
      scheduler,
      states: states1,
    } = makeDeps({
      fetchConfig: async (): Promise<FetchApiConfigResult> => ({
        status: 'ok',
        config: { collabUrl: null, previewUrl: null, port: 3000 },
      }),
      terminalAfterMs: 300,
      initialDelayMs: 50,
      maxDelayMs: 200,
    });
    const handle1 = runCollabUrlPoll(deps1);
    await wait(0);
    await wait(0);
    await scheduler.advanceTime(60);
    await scheduler.advanceTime(110);
    await scheduler.advanceTime(250);
    expect(states1.some((s) => s.terminal)).toBe(true);
    handle1.cancel();

    let fetchCalls = 0;
    const deps2 = {
      ...deps1,
      fetchConfig: async (): Promise<FetchApiConfigResult> => {
        fetchCalls += 1;
        return {
          status: 'ok' as const,
          config: {
            collabUrl: 'ws://localhost:54000/collab',
            previewUrl: null,
            port: 3000,
          },
        };
      },
    };
    const secondStates: Array<{
      collabUrl: string | null;
      attempts: number;
      terminal: boolean;
    }> = [];
    deps2.onStateChange = (next) => {
      secondStates.push({
        collabUrl: next.collabUrl,
        attempts: next.attempts,
        terminal: next.terminal,
      });
    };
    runCollabUrlPoll(deps2);
    await wait(0);
    await wait(0);

    expect(fetchCalls).toBe(1);
    const lastSecond = secondStates[secondStates.length - 1];
    expect(lastSecond?.collabUrl).toBe('ws://localhost:54000/collab');
    expect(lastSecond?.attempts).toBe(1);
    expect(lastSecond?.terminal).toBe(false);
  });

  test('network error is captured as lastError:{kind:error,code:network} and retried', async () => {
    let callCount = 0;
    const { deps, scheduler, states } = makeDeps({
      fetchConfig: async (): Promise<FetchApiConfigResult> => {
        callCount += 1;
        if (callCount === 1) throw new Error('network down');
        return {
          status: 'ok',
          config: { collabUrl: 'ws://localhost:52000/collab', previewUrl: null, port: 3000 },
        };
      },
      initialDelayMs: 100,
    });
    runCollabUrlPoll(deps);
    await wait(0);
    await wait(0);

    const firstErroredState = states.find(
      (s) =>
        (s as { lastError: unknown }).lastError !== null &&
        (s as { lastError: { kind: string; code: unknown } }).lastError?.kind === 'error',
    );
    expect(firstErroredState).toBeDefined();

    await scheduler.advanceTime(150);
    await wait(0);

    const last = states[states.length - 1];
    expect(last?.collabUrl).toBe('ws://localhost:52000/collab');
    expect(callCount).toBe(2);
  });
});

describe('runCollabUrlPoll with the OpenKnowledge Cloud limits', () => {
  const MINUTE = 60_000;
  const BOUND = 12 * MINUTE;
  const connected: FetchApiConfigResult = {
    status: 'ok',
    config: {
      collabUrl: 'wss://cloud.example.test/brains/b1/collab',
      previewUrl: null,
      port: 0,
      singleFile: false,
    },
  };
  const refused = (code: number | 'invalid-body'): FetchApiConfigResult => ({
    status: 'error',
    code,
  });

  function cloudPoll(answer: (msIntoPoll: number) => FetchApiConfigResult | Error) {
    let clock = () => 0;
    const readAt: number[] = [];
    const made = makeDeps({
      fetchConfig: async () => {
        readAt.push(clock());
        const result = answer(clock());
        if (result instanceof Error) throw result;
        return result;
      },
    });
    clock = made.scheduler.now;
    const start = async (extra: { liveCollabUrl?: string; random?: () => number } = {}) => {
      const handle = runCollabUrlPoll({ ...made.deps, ...CLOUD_COLLAB_POLL_LIMITS, ...extra });
      await wait(0);
      return handle;
    };
    const advanceMinutes = async (count: number) => {
      for (let minute = 0; minute < count; minute += 1) await made.scheduler.advanceTime(MINUTE);
    };
    return { ...made, readAt, start, advanceMinutes };
  }

  test.each([401, 403, 409, 500, 503, 'invalid-body'] as const)(
    'gives up at the first %s answer more than 12 minutes into a run of them',
    async (code) => {
      const poll = cloudPoll(() => refused(code));
      const handle = await poll.start();
      await poll.advanceMinutes(60);

      const terminal = poll.states.filter((state) => state.terminal);
      expect(terminal).toHaveLength(1);
      expect(terminal[0]).toMatchObject({ collabUrl: null, lastError: { kind: 'error', code } });
      expect(poll.readAt.at(-1)).toBeGreaterThan(BOUND);
      expect(poll.readAt.at(-2)).toBeLessThanOrEqual(BOUND);
      expect(poll.scheduler.pendingCount()).toBe(0);
      const lastLine = poll.logged.at(-1);
      expect(lastLine?.level).toBe('warn');
      expect(lastLine?.msg).toContain(String(code));
      expect(lastLine?.msg).not.toContain('retrying');
      handle.cancel();
    },
  );

  test('waits out refusals that clear within 12 minutes, as a Brain still finishing setup answers', async () => {
    const poll = cloudPoll((ms) => (ms < 11 * MINUTE ? refused(403) : connected));
    const handle = await poll.start();
    await poll.advanceMinutes(13);

    expect(poll.states.some((state) => state.terminal)).toBe(false);
    expect(poll.states.at(-1)).toMatchObject({
      collabUrl: 'wss://cloud.example.test/brains/b1/collab',
      terminal: false,
    });
    handle.cancel();
  });

  test('waits out a Brain still importing its content, however long the import runs', async () => {
    const poll = cloudPoll((ms) =>
      ms < 60 * MINUTE ? { status: 'error', code: 'brain-importing' } : connected,
    );
    const handle = await poll.start();
    await poll.advanceMinutes(61);

    expect(poll.readAt.length).toBeGreaterThan(200);
    expect(poll.states.some((state) => state.terminal)).toBe(false);
    expect(poll.states.at(-1)?.collabUrl).toBe('wss://cloud.example.test/brains/b1/collab');
    handle.cancel();
  });

  test('counts from the first refusal across unreachable reads and a change of answer', async () => {
    const poll = cloudPoll((ms) => {
      if (ms === 0) return refused(403);
      if (ms < 13 * MINUTE) return new TypeError('Failed to fetch');
      return refused(500);
    });
    const handle = await poll.start();
    await poll.advanceMinutes(20);

    const terminal = poll.states.filter((state) => state.terminal);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ lastError: { kind: 'error', code: 500 } });
    expect(poll.readAt.at(-1)).toBeGreaterThanOrEqual(13 * MINUTE);
    expect(poll.readAt.at(-2)).toBeLessThan(13 * MINUTE);
    handle.cancel();
  });

  test('never gives up on reads that cannot reach the server, even after a refusal', async () => {
    const poll = cloudPoll((ms) => {
      if (ms === 0) return refused(503);
      if (ms >= 60 * MINUTE) return connected;
      return Math.floor(ms / MINUTE) % 2 === 0
        ? new TypeError('Failed to fetch')
        : { status: 'error', code: 'network' };
    });
    const handle = await poll.start();
    await poll.advanceMinutes(61);

    expect(poll.readAt.length).toBeGreaterThan(200);
    expect(poll.states.some((state) => state.terminal)).toBe(false);
    expect(poll.states.at(-1)?.collabUrl).toBe('wss://cloud.example.test/brains/b1/collab');
    handle.cancel();
  });

  test('a poll started over a live collab URL keeps reporting it through refusals and never gives up, slowing to at most one read every 30 seconds', async () => {
    const live = 'wss://cloud.example.test/brains/b1/collab';
    const poll = cloudPoll(() => refused(503));
    let randomDraws = 0;
    const handle = await poll.start({
      liveCollabUrl: live,
      random: () => {
        randomDraws += 1;
        return 0;
      },
    });
    await poll.advanceMinutes(60);

    expect(randomDraws).toBeGreaterThan(0);
    const secondHalfHourReads = poll.readAt.filter((ms) => ms >= 30 * MINUTE);
    expect(secondHalfHourReads.length).toBeGreaterThanOrEqual(55);
    expect(secondHalfHourReads.length).toBeLessThanOrEqual(60);

    expect(poll.states.length).toBeGreaterThan(1);
    for (const state of poll.states) {
      expect(state).toMatchObject({
        collabUrl: live,
        terminal: false,
        lastError: { kind: 'error', code: 503 },
      });
    }
    expect(poll.readAt.at(-1)).toBeGreaterThan(BOUND);
    expect(poll.scheduler.pendingCount()).toBe(1);
    handle.cancel();
  });

  test('a poll over a live collab URL waits at least the 2 seconds Cloud asks for by default before its first retry, even at its lowest random draw', async () => {
    const poll = cloudPoll(() => refused(503));
    const handle = await poll.start({
      liveCollabUrl: 'wss://cloud.example.test/brains/b1/collab',
      random: () => 0,
    });
    await poll.scheduler.advanceTime(10_000);
    handle.cancel();

    expect(poll.readAt.length).toBeGreaterThanOrEqual(2);
    expect(poll.readAt[1] - poll.readAt[0]).toBeGreaterThanOrEqual(2_000);
  });

  test('two windows reading over a live collab URL with different random draws settle on different read spacing, so they stop reading in step', async () => {
    const live = 'wss://cloud.example.test/brains/b1/collab';
    const secondHalfHourSpacing = async (draw: number) => {
      const poll = cloudPoll(() => refused(503));
      const handle = await poll.start({ liveCollabUrl: live, random: () => draw });
      await poll.advanceMinutes(60);
      handle.cancel();
      const reads = poll.readAt.filter((ms) => ms >= 30 * MINUTE);
      return new Set(reads.slice(1).map((ms, index) => ms - reads[index]));
    };

    const lowestDraw = await secondHalfHourSpacing(0);
    const highestDraw = await secondHalfHourSpacing(0.999);

    expect(lowestDraw.size).toBeGreaterThan(0);
    expect(highestDraw.size).toBeGreaterThan(0);
    expect(highestDraw).not.toEqual(lowestDraw);
  });

  test.for([401, 403] as const)(
    'a poll over a live collab URL that is refused %s reports no collab URL from then on, even through later 503 answers',
    async (code) => {
      const live = 'wss://cloud.example.test/brains/b1/collab';
      const poll = cloudPoll((ms) => (ms === 0 ? refused(code) : refused(503)));
      const handle = await poll.start({ liveCollabUrl: live, random: () => 0 });
      await poll.advanceMinutes(20);

      expect(poll.states[0]).toMatchObject({
        collabUrl: null,
        terminal: false,
        lastError: { kind: 'error', code },
      });
      const afterRefusal = poll.states.slice(1);
      expect(afterRefusal.length).toBeGreaterThan(1);
      for (const state of afterRefusal) {
        expect(state).toMatchObject({ collabUrl: null, lastError: { kind: 'error', code: 503 } });
      }
      expect(poll.states.filter((state) => state.terminal)).toHaveLength(1);
      expect(poll.states.at(-1)?.terminal).toBe(true);
      expect(poll.scheduler.pendingCount()).toBe(0);
      handle.cancel();
    },
  );

  test('a poll over a live collab URL first refused after 13 minutes of 503 answers reads again within 15 seconds and waits 12 minutes from the refusal before giving up', async () => {
    const refusedFrom = 13 * MINUTE;
    const poll = cloudPoll((ms) => (ms < refusedFrom ? refused(503) : refused(403)));
    const handle = await poll.start({
      liveCollabUrl: 'wss://cloud.example.test/brains/b1/collab',
      random: () => 0,
    });
    await poll.advanceMinutes(40);

    const refusalRead = poll.readAt.findIndex((ms) => ms >= refusedFrom);
    expect(refusalRead).toBeGreaterThan(0);
    const refusedAt = poll.readAt[refusalRead];
    expect(poll.readAt[refusalRead + 1] - refusedAt).toBeLessThanOrEqual(15_000);
    const terminal = poll.states.filter((state) => state.terminal);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ collabUrl: null, lastError: { kind: 'error', code: 403 } });
    expect(poll.readAt.at(-1)).toBeGreaterThanOrEqual(refusedAt + 12 * MINUTE);
    handle.cancel();
  });

  test('a poll started again after giving up, as Try again starts one, waits its own 12 minutes', async () => {
    const poll = cloudPoll(() => refused(403));
    const first = await poll.start();
    await poll.advanceMinutes(13);
    expect(poll.states.filter((state) => state.terminal)).toHaveLength(1);
    first.cancel();

    const statesBefore = poll.states.length;
    const restartedAt = poll.scheduler.now();
    const second = await poll.start();
    await poll.advanceMinutes(11);
    expect(poll.states.slice(statesBefore).some((state) => state.terminal)).toBe(false);
    await poll.advanceMinutes(2);
    expect(poll.states.slice(statesBefore).filter((state) => state.terminal)).toHaveLength(1);
    expect((poll.readAt.at(-1) ?? 0) - restartedAt).toBeGreaterThan(BOUND);
    second.cancel();
  });
});

function defined<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`The test's ${what} does not parse.`);
  return value;
}

const CLOUD_SERVER: CloudServer = defined(parseCloudServer('https://ok.example.com'), 'server');
const CLOUD_BRAIN_ID: CloudBrainId = defined(
  parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4'),
  'Cloud brain id',
);
const DEVICE_BRAIN_ID: DeviceBrainId = defined(
  parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'),
  'device brain id',
);

describe('the collaboration address a window starts with', () => {
  afterEach(() => {
    switchBrainScope({ brainPath: null });
  });

  test('a local brain starts with its server collaboration address before effects run', () => {
    enterListedBrain({
      brain: { host: 'device', brainId: DEVICE_BRAIN_ID },
      server: 'http://127.0.0.1:52000',
      name: 'Project',
      folder: '/tmp/project',
    });
    expect(initialCollabUrlState(getShownBrain())).toEqual({
      collabUrl: 'ws://127.0.0.1:52000/collab',
      localServer: { origin: 'http://127.0.0.1:52000', brainId: DEVICE_BRAIN_ID },
      attempts: 0,
      terminal: false,
      lastError: null,
    });
  });

  test('a lone file starts with its server collaboration address', () => {
    enterLoneFile(
      {
        origin: 'http://127.0.0.1:52001',
        documentName: 'notes',
        fileName: 'notes.md',
        path: '/tmp/notes.md',
      },
      LONE_FILE_DIGEST,
    );
    expect(initialCollabUrlState(getShownBrain())).toEqual({
      collabUrl: 'ws://127.0.0.1:52001/collab',
      attempts: 0,
      terminal: false,
      lastError: null,
    });
  });

  test('a Cloud brain starts with no collaboration address until its configuration is read', () => {
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: CLOUD_SERVER, accountId: 'account-a' },
        workspaceId: 'workspace-1',
        brainId: CLOUD_BRAIN_ID,
      },
      name: 'Cloud workspace',
    });
    expect(initialCollabUrlState(getShownBrain())).toEqual({
      collabUrl: null,
      attempts: 0,
      terminal: false,
      lastError: null,
    });
  });

  test('a window showing no brain starts with no collaboration address', () => {
    expect(initialCollabUrlState(null)).toEqual({
      collabUrl: null,
      attempts: 0,
      terminal: false,
      lastError: null,
    });
  });
});

describe('loading the configuration of a shown Cloud brain', () => {
  const MINUTE = 60_000;
  const CLOUD_COLLAB = `wss://ok.example.com/brains/${CLOUD_BRAIN_ID}/collab`;
  const configured: FetchApiConfigResult = {
    status: 'ok',
    config: { collabUrl: CLOUD_COLLAB, previewUrl: null, port: 0, singleFile: false },
  };

  test('fetches once and publishes the collaboration address the configuration names', async () => {
    const calls: AbortSignal[] = [];
    const states: Array<string | null> = [];
    const fetchConfig = async (signal: AbortSignal): Promise<FetchApiConfigResult> => {
      calls.push(signal);
      return configured;
    };

    const handle = loadCloudBrainConfig(fetchConfig, (state) => states.push(state.collabUrl));
    await wait(0);

    expect(calls).toHaveLength(1);
    expect(states).toEqual([CLOUD_COLLAB]);
    handle.cancel();
  });

  test('cancel aborts the in-flight request', async () => {
    let seen: AbortSignal | null = null;
    const fetchConfig = async (signal: AbortSignal): Promise<FetchApiConfigResult> => {
      seen = signal;
      return { status: 'error', code: 'network' };
    };

    const handle = loadCloudBrainConfig(fetchConfig);
    handle.cancel();
    await wait(0);

    expect((seen as AbortSignal | null)?.aborted).toBe(true);
  });

  test('an unreachable cloud keeps retrying past the local terminal window and recovers on its own', async () => {
    vi.useFakeTimers();
    try {
      let online = false;
      const fetchConfig = async (): Promise<FetchApiConfigResult> =>
        online ? configured : { status: 'error', code: 'network' };
      const states: Array<{ collabUrl: string | null; terminal: boolean }> = [];
      const handle = loadCloudBrainConfig(fetchConfig, (state) => states.push(state));
      await vi.advanceTimersByTimeAsync(TERMINAL_AFTER_MS * 10);
      expect(states.length).toBeGreaterThan(3);
      expect(states.some((state) => state.terminal)).toBe(false);
      online = true;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(states.at(-1)).toMatchObject({ collabUrl: CLOUD_COLLAB, terminal: false });
      handle.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([
    {
      answer: '403',
      result: { status: 'error', code: 403 },
      lastError: { kind: 'error', code: 403 },
    },
    {
      answer: '404',
      result: { status: 'absent' },
      lastError: { kind: 'error', code: 'invalid-body' },
    },
  ] satisfies ReadonlyArray<{
    answer: string;
    result: FetchApiConfigResult;
    lastError: CollabUrlError;
  }>)(
    'gives up at the first $answer answer more than 12 minutes into a run of them',
    async ({ result, lastError }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        let reads = 0;
        const fetchConfig = async (): Promise<FetchApiConfigResult> => {
          reads += 1;
          return result;
        };
        const states: Array<{ terminal: boolean; lastError: CollabUrlError | null }> = [];
        const handle = loadCloudBrainConfig(fetchConfig, (state) => states.push(state));
        await vi.advanceTimersByTimeAsync(11 * MINUTE);
        expect(states.some((state) => state.terminal)).toBe(false);

        await vi.advanceTimersByTimeAsync(2 * MINUTE);
        expect(states.filter((state) => state.terminal)).toEqual([
          expect.objectContaining({ collabUrl: null, lastError }),
        ]);
        const readsWhenGaveUp = reads;
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        expect(reads).toBe(readsWhenGaveUp);
        handle.cancel();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test('waits out a brain still importing its content, however long the import runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let imported = false;
      const fetchConfig = async (): Promise<FetchApiConfigResult> =>
        imported ? configured : { status: 'error', code: 'brain-importing' };
      const states: Array<{ collabUrl: string | null; terminal: boolean }> = [];
      const handle = loadCloudBrainConfig(fetchConfig, (state) => states.push(state));
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      expect(states.some((state) => state.terminal)).toBe(false);
      imported = true;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(states.at(-1)).toMatchObject({ collabUrl: CLOUD_COLLAB, terminal: false });
      handle.cancel();
    } finally {
      vi.useRealTimers();
    }
  });
});
