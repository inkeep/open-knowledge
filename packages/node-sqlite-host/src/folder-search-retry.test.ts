import { BULK_WRITE_CHECKPOINT_PAGES } from '@inkeep/openknowledge-sqlite-storage/db/wal-checkpoints';
import type { NodeBrainDb } from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { DEFAULT_SEARCH_DEBOUNCE } from '@inkeep/openknowledge-sqlite-storage/search-projection';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DUE_GRACE_MS, type FolderSearch, startFolderSearch } from './folder-search.ts';
import { SHUTDOWN_TIMEOUT_MS } from './shutdown.ts';

const SEARCH_JOB_MAX_ATTEMPTS = 8;
const SEARCH_JOB_QUARANTINE_MS = 3_600_000;

interface Job {
  id: string;
  due: number;
  attempts: number;
}

interface Queue {
  jobs: Job[];
  claimFails: boolean;
  jobFailures: number;
  failFrom: number;
  rowReadFailures: number;
  readFailures: number;
  headReadFailures: number;
  sizeRefreshFails: number;
  passes: number[];
  linkDue: number | null;
  linkQueueFails: boolean;
  linkRuns: number[];
  duringClaim?: () => void;
  duringHeadRead?: () => void;
  holdClaim?: Promise<void>;
  checkpointSize: number;
  truncations: number;
  checkpointSizeAtClaims: number[];
}

const START = Date.parse('2026-10-19T12:00:00Z');
const CLAIM_BACKOFF_MS = 30_000;

let queue: Queue;
let writeListeners: (() => void)[];
let search: FolderSearch | undefined;

function dueJobs(...attempts: number[]): Job[] {
  return attempts.map((tries, index) => ({ id: `doc-${index}`, due: START - 10, attempts: tries }));
}

const byQueueOrder = (a: Job, b: Job): number => a.due - b.due || a.id.localeCompare(b.id);

function fakeDb(): NodeBrainDb {
  const tx = { query: () => ({ rows: [], rowCount: 0 }) };
  const db = {
    now: () => Date.now(),
    query: async (sql: string, params: readonly unknown[] = []) => {
      if (sql === 'PRAGMA wal_autocheckpoint')
        return { rows: [{ wal_autocheckpoint: queue.checkpointSize }], rowCount: 1 };
      const resized = /^PRAGMA wal_autocheckpoint = (\d+)$/.exec(sql);
      if (resized) {
        queue.checkpointSize = Number(resized[1]);
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'PRAGMA wal_checkpoint(TRUNCATE)') {
        queue.truncations += 1;
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('json_each')) {
        const rows = (JSON.parse(String(params[0])) as string[]).map((path) => ({ path }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('ORDER BY available_at, doc_id LIMIT 1')) {
        if (queue.headReadFailures > 0) {
          queue.headReadFailures -= 1;
          throw new Error('disk I/O error');
        }
        await queue.duringHeadRead?.();
        const head = queue.jobs.toSorted(byQueueOrder)[0];
        const rows = head === undefined ? [] : [{ doc_id: head.id, attempts: head.attempts }];
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('WHERE doc_id=?')) {
        if (queue.rowReadFailures > 0) {
          queue.rowReadFailures -= 1;
          throw new Error('disk I/O error');
        }
        const rows = queue.jobs
          .filter((job) => job.id === params[0])
          .map((job) => ({ attempts: job.attempts }));
        return { rows, rowCount: rows.length };
      }
      if (sql.startsWith('SELECT MIN(due) AS due FROM (')) {
        return { rows: [{ due: queue.linkDue }], rowCount: 1 };
      }
      if (sql.includes('FROM link_resolve_queue WHERE available_at <= ?')) {
        queue.linkRuns.push(Date.now() - START);
        if (queue.linkQueueFails) throw new Error('database disk image is malformed');
        if (queue.linkDue !== null && queue.linkDue <= Date.now()) queue.linkDue = null;
        return { rows: [{ due: 0 }], rowCount: 1 };
      }
      if (sql.includes('MIN(available_at) AS due FROM search_jobs')) {
        if (queue.readFailures > 0) {
          queue.readFailures -= 1;
          throw new Error('disk I/O error');
        }
        const due = queue.jobs.toSorted((a, b) => a.due - b.due)[0]?.due ?? null;
        return { rows: [{ due }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    transaction: async (
      body: (t: typeof tx) => unknown,
      options?: { alarmScheduling?: boolean },
    ) => {
      if (options?.alarmScheduling) {
        queue.passes.push(Date.now() - START);
        queue.checkpointSizeAtClaims.push(queue.checkpointSize);
        queue.duringClaim?.();
        await queue.holdClaim;
        if (queue.claimFails) throw new Error('disk I/O error');
        let processed = 0;
        for (let claim = 0; claim < 8; claim += 1) {
          const now = Date.now();
          const job = queue.jobs.filter((other) => other.due <= now).toSorted(byQueueOrder)[0];
          if (!job) return body(tx);
          if (job.attempts === SEARCH_JOB_MAX_ATTEMPTS) {
            job.attempts = SEARCH_JOB_MAX_ATTEMPTS + 1;
            job.due = now + SEARCH_JOB_QUARANTINE_MS;
            continue;
          }
          processed += 1;
          if (queue.jobFailures > 0 && processed > queue.failFrom) {
            queue.jobFailures -= 1;
            job.attempts += 1;
            job.due = now + CLAIM_BACKOFF_MS;
            throw new Error('this document fails to index');
          }
          queue.jobs = queue.jobs.filter((other) => other !== job);
        }
        return body(tx);
      }
      if (queue.claimFails) throw new Error('disk I/O error');
      return body(tx);
    },
  };
  return db as unknown as NodeBrainDb;
}

function start(extra: Partial<Parameters<typeof startFolderSearch>[0]> = {}): void {
  search = startFolderSearch({
    db: fakeDb(),
    brainId: 'project',
    ...extra,
    storage: {
      changeSignal: {
        loadMarkdownBytes: async () => {
          if (queue.sizeRefreshFails > 0) {
            queue.sizeRefreshFails -= 1;
            throw new Error('disk I/O error');
          }
        },
      },
      collaborationPersistence: {
        onAppended: (listener) => {
          writeListeners.push(() => listener('doc' as Parameters<typeof listener>[0]));
          return () => {};
        },
      },
      docRegistry: { onChange: () => () => {} },
    },
  });
}

async function passes(times: number[], stepMs = 1): Promise<void> {
  const deadline = Date.now() + (times[times.length - 1] ?? 0) + 120_000;
  while (Date.now() < deadline && queue.passes.length < times.length) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  expect(queue.passes).toEqual(times);
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  queue = {
    jobs: [],
    claimFails: false,
    jobFailures: 0,
    failFrom: 0,
    rowReadFailures: 0,
    readFailures: 0,
    headReadFailures: 0,
    sizeRefreshFails: 0,
    passes: [],
    linkDue: null,
    linkQueueFails: false,
    linkRuns: [],
    checkpointSize: 1_000,
    truncations: 0,
    checkpointSizeAtClaims: [],
  };
  writeListeners = [];
});

afterEach(async () => {
  vi.useRealTimers();
  await search?.close();
  search = undefined;
});

test('a pass that fails without progress retries after a growing delay and recovers without a write', async () => {
  queue.jobs = dueJobs(0, 0, 0);
  queue.claimFails = true;
  start();

  await passes([0, 2_000]);

  queue.claimFails = false;
  await passes([0, 2_000, 6_000]);

  await vi.advanceTimersByTimeAsync(120_000);
  expect(queue.passes).toEqual([0, 2_000, 6_000]);
});

test('a write that lands during a failing pass arms an early timer the retry floor holds', async () => {
  queue.jobs = dueJobs(0, 0, 0, 0);
  queue.claimFails = true;
  start();
  await passes([0]);

  let writeAt = 0;
  writeListeners.push(() => {
    writeAt = Date.now();
    for (const job of queue.jobs) if (job.attempts === 0) job.due = Date.now() + 2_000;
  });
  queue.duringClaim = () => {
    for (const write of writeListeners) write();
  };

  await passes([0, 2_000]);

  const earlyAt = writeAt + DEFAULT_SEARCH_DEBOUNCE.trailingMs + DUE_GRACE_MS;
  expect(earlyAt).toBeLessThan(Date.now() + 4_000);
  await vi.advanceTimersByTimeAsync(earlyAt - Date.now());
  expect(queue.passes).toEqual([0, 2_000]);
  await vi.advanceTimersByTimeAsync(1);
  expect(queue.passes).toEqual([0, 2_000]);

  await passes([0, 2_000, 6_000]);
});

test('a failing pass whose per-job claim moved re-arms at once while tied jobs stay due', async () => {
  queue.jobs = dueJobs(0, 0, 0);
  queue.jobFailures = 1;
  start();

  await passes([0, 1]);
});

test('a failing pass whose head job completed re-arms at once', async () => {
  queue.jobs = dueJobs(0, 0, 0);
  queue.jobFailures = 1;
  queue.failFrom = 1;
  start();

  await passes([0, 1]);
});

test('a failed progress reread retries after the backoff instead of scoring as progress', async () => {
  queue.jobs = dueJobs(0, 0);
  queue.claimFails = true;
  queue.rowReadFailures = 1;
  start();

  await passes([0, 2_000]);

  queue.claimFails = false;
  queue.rowReadFailures = 0;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(queue.jobs).toEqual([]);
});

test('a close landing during the first-job read starts no pass', async () => {
  queue.jobs = dueJobs(0);
  queue.duringHeadRead = () => {
    void search?.close();
  };
  start();

  await vi.advanceTimersByTimeAsync(120_000);
  expect(queue.passes).toEqual([]);
  expect(queue.jobs).toHaveLength(1);
});

test('a failing re-claim of an already attempted job re-arms at once while a tied job stays due', async () => {
  queue.jobs = dueJobs(1, 0);
  queue.jobFailures = 1;
  start();

  await passes([0, 1]);
});

test('a failed post-pass read still retries after the backoff', async () => {
  queue.jobs = dueJobs(0);
  queue.readFailures = 1;
  start();

  await passes([0, 2_000]);
  expect(queue.jobs).toEqual([]);
});

test('a failed baseline read retries after the backoff instead of scoring as progress', async () => {
  queue.jobs = dueJobs(0, 0, 0);
  queue.claimFails = true;
  queue.headReadFailures = 1;
  start();

  await vi.advanceTimersByTimeAsync(1_500);
  expect(queue.passes).toEqual([]);

  await passes([2_000, 6_000, 14_000], 1_000);
  expect(queue.jobs).toHaveLength(3);
});

test('a failed document-size refresh is absorbed and the scheduled retry still runs', async () => {
  queue.jobs = dueJobs(0, 0);
  queue.claimFails = true;
  queue.sizeRefreshFails = 1;
  start();

  await passes([0, 2_000]);

  queue.claimFails = false;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(queue.passes).toEqual([0, 2_000, 6_000]);
});

test('close waits for the in-flight pass and no later pass follows', async () => {
  queue.jobs = dueJobs(0);
  const { promise, resolve: releaseClaim } = Promise.withResolvers<void>();
  queue.holdClaim = promise;
  start();

  await passes([0]);
  let closeResolved = false;
  const closing = search?.close().then(() => {
    closeResolved = true;
  });
  await vi.advanceTimersByTimeAsync(1);
  expect(closeResolved).toBe(false);

  releaseClaim();
  await closing;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(queue.passes).toEqual([0]);
});

test('close stops waiting for a pass that outlasts the shutdown budget and no later pass follows', async () => {
  queue.jobs = dueJobs(0);
  const { promise, resolve: releaseClaim } = Promise.withResolvers<void>();
  queue.holdClaim = promise;
  start();

  await passes([0]);
  let closeResolved = false;
  const closing = search?.close().then(() => {
    closeResolved = true;
  });
  search = undefined;
  await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1);
  expect(closeResolved).toBe(true);
  expect(queue.jobs).toHaveLength(1);
  await closing;

  releaseClaim();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(queue.passes).toEqual([0]);
});

test('the backlog at start drains at the larger checkpoint size, and the usual size and an empty log return before search reports caught up', async () => {
  queue.jobs = dueJobs(0, 0);
  const atCaughtUp: { size: number; truncations: number }[] = [];
  start({
    onCaughtUp: () =>
      atCaughtUp.push({ size: queue.checkpointSize, truncations: queue.truncations }),
  });
  await passes([0]);
  for (let step = 0; step < 100 && atCaughtUp.length === 0; step += 1)
    await vi.advanceTimersByTimeAsync(1);

  expect(queue.checkpointSizeAtClaims).toEqual([BULK_WRITE_CHECKPOINT_PAGES]);
  expect(atCaughtUp).toEqual([{ size: 1_000, truncations: 1 }]);
});

test('consecutive failed passes land at the 60-second retry cap', async () => {
  queue.jobs = dueJobs(0, 0);
  queue.claimFails = true;
  start();

  await passes([0, 2_000, 6_000, 14_000, 30_000, 62_000, 122_000, 182_000], 1_000);
});

test('a quarantined job arms the loop at its next availability instead of retry-looping', async () => {
  queue.jobs = dueJobs(SEARCH_JOB_MAX_ATTEMPTS);
  start();

  await passes([0, SEARCH_JOB_QUARANTINE_MS + DUE_GRACE_MS], 1_000);
});

test('a failing link pass backs its due work off and stops once it drains', async () => {
  queue.linkDue = START;
  queue.linkQueueFails = true;
  start();

  await passes([0, 3_000, 8_000], 1_000);

  queue.linkQueueFails = false;
  await passes([0, 3_000, 8_000, 17_000], 1_000);

  await vi.advanceTimersByTimeAsync(120_000);
  expect(queue.passes).toEqual([0, 3_000, 8_000, 17_000]);
});

test('a page written while link work backs off runs the search pass and leaves the failing link work waiting', async () => {
  queue.linkDue = START;
  queue.linkQueueFails = true;
  start();
  await passes([0, 3_000], 1_000);

  for (const write of writeListeners) write();
  const writePass = 3_000 + DEFAULT_SEARCH_DEBOUNCE.trailingMs + DUE_GRACE_MS;
  expect(writePass).toBeLessThan(8_000);
  await passes([0, 3_000, writePass]);
  expect(queue.linkRuns).toEqual([0, 3_000]);

  await passes([0, 3_000, writePass, 8_000], 1_000);
  expect(queue.linkRuns).toEqual([0, 3_000, 8_000]);
});

test.each([
  ['search work is due before link work', { search: 5_000, link: 10_000 }],
  ['link work is due before search work', { search: 10_000, link: 5_000 }],
] as const)('when %s, the timer wakes for each in turn', async (_case, due) => {
  queue.jobs = [{ id: 'doc-0', due: START + due.search, attempts: 0 }];
  queue.linkDue = START + due.link;
  start();

  await passes([0, 6_000, 11_000], 1_000);
  expect(queue.linkRuns).toEqual([0, 6_000, 11_000]);

  await vi.advanceTimersByTimeAsync(120_000);
  expect(queue.passes).toEqual([0, 6_000, 11_000]);
});

test('due link work alone arms a pass, and the pass that drains it arms nothing', async () => {
  queue.linkDue = START + 5_000;
  start();

  await passes([0, 6_000], 1_000);

  await vi.advanceTimersByTimeAsync(120_000);
  expect(queue.passes).toEqual([0, 6_000]);
});
