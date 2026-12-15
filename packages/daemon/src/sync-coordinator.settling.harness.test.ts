import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFailed,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import {
  awaitFileWatcherIndexed,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import type { DaemonEvent } from './events.ts';
import type { FolderEvent } from './folder-watcher.ts';
import * as folderWatcher from './folder-watcher.ts';
import { cloudDocumentText, listCloudDocNames } from './harness-fixture.test-helper.ts';
import type { DaemonLogger } from './logger.ts';
import { assembleReviewPages, type ReviewPage } from './review-snapshot.ts';
import { type ManualTime, manualTime } from './settler-time.test-helper.ts';
import { SyncCoordinator } from './sync-coordinator.ts';
import type { DaemonTransport } from './transport.ts';
import { Trash } from './trash.ts';

let server: TestServer;

const WATCHER_HOLDBACK_MS = 25;
const BULK_CASE_AFTER_WAIT_RESERVE_MS = 60_000;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

interface QuietLimit {
  readonly endsAt: number;
  readonly name: string;
}

interface Rig {
  readonly folder: string;
  readonly stateDir: string;
  readonly events: DaemonEvent[];
  readonly requests: string[];
  readonly coordinators: SyncCoordinator[];
}

const logLines: string[] = [];

const capture = (level: string) => (obj: object, msg?: string) => {
  logLines.push(
    `${level} ${msg ?? ''} ${JSON.stringify(obj, (_key, value) => (value instanceof Error ? value.message : value))}`,
  );
};

const silent: DaemonLogger = {
  debug: capture('debug'),
  info: capture('info'),
  warn: capture('warn'),
  error: capture('error'),
};

describe('whole-binding settling and bulk review', () => {
  let base: string;
  let rig: Rig;
  const clients: TestClient[] = [];

  beforeEach(() => {
    logLines.length = 0;
    onTestFailed(() => {
      process.stderr.write(`${logLines.slice(-150).join('\n')}\n`);
    });
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-settling-')));
    const folder = join(base, 'folder');
    mkdirSync(folder);
    rig = {
      folder,
      stateDir: join(base, 'state'),
      events: [],
      requests: [],
      coordinators: [],
    };
  });

  afterEach(async () => {
    for (const coordinator of rig.coordinators.splice(0)) await coordinator.stop();
    for (const client of clients.splice(0)) await client.cleanup();
    rmSync(base, { recursive: true, force: true });
  });

  function recordingTransport(requests: string[]): DaemonTransport {
    return {
      fetch: (input, init) => {
        const method = init?.method ?? 'GET';
        if (method !== 'GET') requests.push(`${method} ${new URL(input).pathname}`);
        return globalThis.fetch(input, init);
      },
    };
  }

  async function startCoordinator(
    prefix: string,
    time: ManualTime,
    options: { folder?: string; stateDir?: string; events?: DaemonEvent[] } = {},
  ): Promise<SyncCoordinator> {
    const events = options.events ?? rig.events;
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder: options.folder ?? rig.folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${prefix}`,
      stateDir: options.stateDir ?? rig.stateDir,
      holdbackMs: WATCHER_HOLDBACK_MS,
      syncTimeoutMs: 15_000,
      reconcileIntervalMs: 600_000,
      inventoryIntervalMs: 600_000,
      logger: silent,
      docFilter: (name) => name.startsWith(prefix),
      onEvent: (event) => events.push(event),
      transport: recordingTransport(rig.requests),
      settlerClock: time.clock,
      settlerTimers: time.timers,
    });
    rig.coordinators.push(coordinator);
    return coordinator;
  }

  async function stopCoordinator(coordinator: SyncCoordinator): Promise<void> {
    rig.coordinators.splice(rig.coordinators.indexOf(coordinator), 1);
    await coordinator.stop();
  }

  async function intakeIdle(coordinator: SyncCoordinator, minHints = 0): Promise<void> {
    try {
      await pollUntil(() => {
        const detail = coordinator.settlingDetail();
        return (
          detail.pendingRelevance === 0 && (detail.rescanRequired || detail.hintCount >= minHints)
        );
      }, 15_000);
    } catch (error) {
      process.stderr.write(
        `intakeIdle ${JSON.stringify({ minHints, detail: coordinator.settlingDetail() })}\n`,
      );
      throw error;
    }
  }

  interface ExpectedWatcherEvent {
    readonly path: string;
    readonly kinds: readonly FolderEvent['kind'][];
    readonly content?: string;
  }

  function observeWatcherIntake(coordinator: SyncCoordinator) {
    const batches = vi.spyOn(coordinator, 'handleBatch');
    onTestFinished(() => batches.mockRestore());
    const watcherEvents = () =>
      batches.mock.calls.flatMap(([batch]) => batch.filter((event) => event.signals !== undefined));
    return async (
      {
        written,
        removed,
        addedDirectories = [],
        removedDirectories = [],
      }: {
        written: readonly (string | { path: string; content: string })[];
        removed: readonly string[];
        addedDirectories?: readonly string[];
        removedDirectories?: readonly string[];
      },
      phase: string,
    ): Promise<void> => {
      const expected: ExpectedWatcherEvent[] = [
        ...written.map<ExpectedWatcherEvent>((file) => ({
          ...(typeof file === 'string' ? { path: file } : file),
          kinds: ['add', 'change'],
        })),
        ...removed.map<ExpectedWatcherEvent>((path) => ({ path, kinds: ['unlink'] })),
        ...addedDirectories.map<ExpectedWatcherEvent>((path) => ({ path, kinds: ['addDir'] })),
        ...removedDirectories.map<ExpectedWatcherEvent>((path) => ({ path, kinds: ['unlinkDir'] })),
      ];
      const missing = (events: readonly FolderEvent[]) =>
        expected.filter(
          ({ path, kinds, content }) =>
            !events.some(
              (event) =>
                event.relPath === path &&
                kinds.includes(event.kind) &&
                (content === undefined || ('content' in event && event.content === content)),
            ),
        );
      try {
        await pollUntil(
          () =>
            coordinator.settlingDetail().pendingRelevance === 0 &&
            missing(watcherEvents()).length === 0,
          15_000,
          undefined,
          phase,
        );
      } catch (error) {
        const events = watcherEvents();
        const unmatched = missing(events).map(({ path, kinds, content }) => ({
          path,
          expected: kinds.join(' or '),
          content,
          observed: events.filter((event) => event.relPath === path).map((event) => event.kind),
        }));
        process.stderr.write(
          `observeWatcherIntake ${JSON.stringify({ phase, unmatched, detail: coordinator.settlingDetail() })}\n`,
        );
        throw error;
      }
      batches.mockClear();
    };
  }

  async function observed(
    coordinator: SyncCoordinator,
    write: () => void,
    signals = 1,
  ): Promise<void> {
    const before = coordinator.settlingDetail().generation;
    write();
    await pollUntil(() => {
      const detail = coordinator.settlingDetail();
      return detail.generation >= before + signals && detail.pendingRelevance === 0;
    }, 15_000);
  }

  async function rawQuiet(
    coordinator: SyncCoordinator,
    limit: QuietLimit = { endsAt: Date.now() + 15_000, name: 'its 15000ms cap' },
  ): Promise<void> {
    const startedAt = Date.now();
    let lastGeneration = -1;
    let lastPending = Number.POSITIVE_INFINITY;
    let progressedAt = startedAt;
    let credited = 'none';
    for (;;) {
      const detail = coordinator.settlingDetail();
      const progress =
        detail.generation !== lastGeneration
          ? `a generation change to ${detail.generation}`
          : detail.pendingRelevance < lastPending
            ? `pending relevance falling to ${detail.pendingRelevance}`
            : null;
      if (progress !== null) {
        progressedAt = Date.now();
        credited = `${progress} at ${progressedAt - startedAt}ms`;
      }
      const stable = detail.generation === lastGeneration && detail.pendingRelevance === 0;
      lastGeneration = detail.generation;
      lastPending = detail.pendingRelevance;
      if (stable) return;
      const now = Date.now();
      const state = `generation ${detail.generation}, pending relevance ${detail.pendingRelevance}, last progress credited: ${credited}`;
      if (now - progressedAt >= 15_000)
        throw new Error(
          `rawQuiet gave up after ${now - startedAt}ms: no generation change or falling pending relevance for 15000ms (${state})`,
        );
      if (now >= limit.endsAt)
        throw new Error(
          `rawQuiet gave up after ${now - startedAt}ms: it reached ${limit.name} while still progressing (${state})`,
        );
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async function settle(coordinator: SyncCoordinator, time: ManualTime): Promise<void> {
    await intakeIdle(coordinator);
    time.advance(1_000);
    await advanceThrough(coordinator, time, coordinator.settled);
  }

  async function rejectOnceSettled(
    coordinator: SyncCoordinator,
    time: ManualTime,
  ): Promise<Awaited<ReturnType<SyncCoordinator['reviewReject']>>> {
    for (let attempt = 0; ; attempt += 1) {
      let current = await coordinator.reviewStatus(expectation(coordinator));
      if (current.ok && current.review?.stale === true)
        current = await advanceThrough(
          coordinator,
          time,
          coordinator.reviewRefresh(expectation(coordinator)),
        );
      if (!current.ok || current.review === null) throw new Error('no review is waiting to reject');
      const result = await coordinator.reviewReject({
        ...expectation(coordinator),
        reviewId: current.review.reviewId,
        revision: current.review.revision,
      });
      if (result.ok || result.reason !== 'settling' || attempt >= 20) return result;
      await settle(coordinator, time);
    }
  }

  async function startSettled(prefix: string, time: ManualTime): Promise<SyncCoordinator> {
    const coordinator = await startCoordinator(prefix, time);
    time.advance(1_000);
    await coordinator.initialScanSettled;
    return coordinator;
  }

  async function generationAdvancesWithin(
    coordinator: SyncCoordinator,
    generation: number,
  ): Promise<boolean> {
    const deadline = Date.now() + WATCHER_HOLDBACK_MS + 200;
    while (coordinator.settlingDetail().generation === generation && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    return coordinator.settlingDetail().generation > generation;
  }

  async function establishWatcherLiveness(
    coordinator: SyncCoordinator,
    prefix: string,
  ): Promise<string> {
    const probePrefix = `watch-probe-${crypto.randomUUID()}`;
    expect(probePrefix.startsWith(prefix)).toBe(false);
    for (let attempt = 0; attempt < 50; attempt++) {
      const probeName = `${probePrefix}-${attempt}`;
      const relPath = `${probeName}.md`;
      const generation = coordinator.settlingDetail().generation;
      writeFileSync(join(rig.folder, relPath), '# Watcher readiness\n');
      const observed = await generationAdvancesWithin(coordinator, generation);
      rmSync(join(rig.folder, relPath), { force: true });
      if (!observed) {
        await rawQuiet(coordinator);
        continue;
      }
      await pollUntil(() => {
        const detail = coordinator.settlingDetail();
        return detail.generation >= generation + 2 && detail.pendingRelevance === 0;
      }, 15_000);
      await rawQuiet(coordinator);
      expect(fileText(relPath)).toBeNull();
      return probeName;
    }
    throw new Error('the coordinator watcher never reported a probe write');
  }

  async function startLiveSettled(
    prefix: string,
    time: ManualTime,
  ): Promise<{ coordinator: SyncCoordinator; probeName: string }> {
    const coordinator = await startSettled(prefix, time);
    const probeName = await establishWatcherLiveness(coordinator, prefix);
    time.advance(1_000);
    await advanceThrough(coordinator, time, coordinator.settled);
    return { coordinator, probeName };
  }

  function save(relPath: string, content: string): void {
    const staged = join(base, `staged-${crypto.randomUUID()}`);
    writeFileSync(staged, content);
    renameSync(staged, join(rig.folder, relPath));
  }

  function fileText(relPath: string): string | null {
    const abs = join(rig.folder, relPath);
    return existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
  }

  function cloudFileText(docName: string): string | null {
    const abs = join(server.contentDir, `${docName}.md`);
    return existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
  }

  function serverText(docName: string): Promise<string | null> {
    return cloudDocumentText(server.baseUrl, docName);
  }

  async function cloudDocs(prefix: string): Promise<string[]> {
    return (await listCloudDocNames(server.baseUrl))
      .filter((name) => name.startsWith(prefix))
      .sort();
  }

  async function expectProbeUnpublished(probeName: string): Promise<void> {
    expect(fileText(`${probeName}.md`)).toBeNull();
    expect(await serverText(probeName)).toBeNull();
    expect(created(probeName)).toEqual([]);
    expect(await cloudDocs(probeName)).toEqual([]);
  }

  function holdKinds(coordinator: SyncCoordinator): string[] {
    return coordinator
      .safetyStatus()
      .holds.map((hold) => hold.kind)
      .sort();
  }

  function expectation(coordinator: SyncCoordinator) {
    const status = coordinator.safetyStatus();
    return { bindingId: status.bindingId ?? '', generation: status.generation };
  }

  function created(prefix: string): string[] {
    return rig.events.flatMap((event) =>
      event.kind === 'created' && event.docName.startsWith(prefix) ? [event.docName] : [],
    );
  }

  async function seedServerDocs(names: readonly string[], bodyOf: (name: string) => string) {
    for (const name of names) writeFileSync(join(server.contentDir, `${name}.md`), bodyOf(name));
    for (const name of names) await awaitFileWatcherIndexed(server, name);
  }

  async function syncedDocsQuiet(
    prefix: string,
    count: number,
    time: ManualTime,
    bind = false,
  ): Promise<{ coordinator: SyncCoordinator; names: string[]; bodyOf: (name: string) => string }> {
    const synced = await syncedDocs(prefix, count, time, bind);
    await rawQuiet(synced.coordinator);
    await settle(synced.coordinator, time);
    return synced;
  }

  async function syncedDocs(
    prefix: string,
    count: number,
    time: ManualTime,
    bind = false,
  ): Promise<{ coordinator: SyncCoordinator; names: string[]; bodyOf: (name: string) => string }> {
    const names = Array.from(
      { length: count },
      (_, index) => `${prefix}-${String(index).padStart(2, '0')}`,
    );
    const bodyOf = (name: string) => `# ${name}\n\nseeded body\n`;
    await seedServerDocs(names, bodyOf);
    const coordinator = await startSettled(prefix, time);
    await coordinator.reconcileServerIndex();
    await pollUntil(() => names.every((name) => fileText(`${name}.md`) === bodyOf(name)), 30_000);
    if (bind) for (const name of names) await coordinator.bindExisting(name, `${name}.md`);
    await settle(coordinator, time);
    expect(coordinator.safetyStatus()).toMatchObject({ phase: 'ready', holds: [] });
    return { coordinator, names, bodyOf };
  }

  test('a single save publishes only once the binding has been quiet for a second', async () => {
    const prefix = `single-${crypto.randomUUID().slice(0, 8)}`;
    const time = manualTime();
    const { coordinator, probeName } = await startLiveSettled(prefix, time);
    const body = '# Single\n\none save\n';
    writeFileSync(join(rig.folder, `${prefix}-note.md`), body);
    await intakeIdle(coordinator, 1);
    expect(coordinator.safetyStatus().phase).toBe('settling');

    time.advance(999);
    await coordinator.reconcileServerIndex();
    expect(created(prefix)).toEqual([]);
    expect(await serverText(`${prefix}-note`)).toBeNull();

    time.advance(1);
    await pollUntil(async () => (await serverText(`${prefix}-note`)) === body, 15_000);
    await coordinator.settled;
    expect(created(prefix)).toEqual([`${prefix}-note`]);
    expect(coordinator.safetyStatus()).toMatchObject({ phase: 'ready', holds: [] });
    await expectProbeUnpublished(probeName);
  }, 60_000);

  test('twelve creates paced 150 ms apart publish nothing until the last is quiet, then publish together without a review', async () => {
    const prefix = `paced-${crypto.randomUUID().slice(0, 8)}`;
    const time = manualTime();
    const { coordinator, probeName } = await startLiveSettled(prefix, time);
    const names = Array.from(
      { length: 12 },
      (_, index) => `${prefix}-${String(index).padStart(2, '0')}`,
    );
    for (const [index, name] of names.entries()) {
      writeFileSync(join(rig.folder, `${name}.md`), `# ${name}\n`);
      await intakeIdle(coordinator, index + 1);
      time.advance(150);
      expect(created(prefix)).toEqual([]);
      expect(coordinator.safetyStatus().phase).toBe('settling');
    }
    time.advance(849);
    await coordinator.reconcileServerIndex();
    expect(created(prefix)).toEqual([]);
    expect(await cloudDocs(prefix)).toEqual([]);

    time.advance(1);
    await pollUntil(async () => (await cloudDocs(prefix)).length === names.length, 30_000);
    await coordinator.settled;
    expect(await cloudDocs(prefix)).toEqual(names);
    expect([...created(prefix)].sort()).toEqual(names);
    expect(coordinator.safetyStatus()).toMatchObject({ phase: 'ready', holds: [] });
    expect(names).not.toContain(probeName);
    await expectProbeUnpublished(probeName);
  }, 90_000);

  test('a first import into a new binding publishes every added file without a review', async () => {
    const prefix = `import-${crypto.randomUUID().slice(0, 8)}`;
    const time = manualTime();
    const names = Array.from(
      { length: 12 },
      (_, index) => `${prefix}-${String(index).padStart(2, '0')}`,
    );
    for (const name of names) writeFileSync(join(rig.folder, `${name}.md`), `# ${name}\n`);
    const coordinator = await startSettled(prefix, time);

    expect(holdKinds(coordinator)).toEqual([]);
    await pollUntil(async () => (await cloudDocs(prefix)).length === names.length, 30_000);
    expect(await cloudDocs(prefix)).toEqual(names);
    expect(coordinator.safetyStatus()).toMatchObject({ phase: 'ready', holds: [] });
  }, 90_000);

  test('a binding with synced pages and no review records keeps its synced baseline, so fifty deletes made while it was stopped hold for review', async () => {
    const prefix = `upgraded-${crypto.randomUUID().slice(0, 8)}`;
    const time = manualTime();
    const { coordinator: first, names } = await syncedDocs(prefix, 52, time);
    await stopCoordinator(first);

    const custody = new DatabaseSync(join(rig.stateDir, 'custody.db'));
    try {
      for (const table of [
        'binding_review',
        'binding_review_state',
        'binding_unacked_push',
        'folder_sync_operation',
        'folder_sync_batch',
        'folder_sync_binding',
        'binding_staged_choice',
        'binding_local_step',
      ])
        custody.exec(`DELETE FROM ${table}`);
    } finally {
      custody.close();
    }
    const deleted = names.slice(0, 50);
    for (const name of deleted) rmSync(join(rig.folder, `${name}.md`));

    const time2 = manualTime();
    const second = await startSettled(prefix, time2);

    expect(holdKinds(second)).toEqual(['bulk-review-required']);
    const held = await second.reviewStatus(expectation(second));
    if (!held.ok || held.review === null) throw new Error('no review was recorded');
    expect(held.review.counts).toMatchObject({ affected: 50, deleted: 50 });
    await second.reconcileServerIndex();
    expect(rig.requests.filter((request) => request.includes('delete-path'))).toEqual([]);
    expect(await cloudDocs(prefix)).toEqual(names);
  }, 120_000);

  async function replacedRoot(
    prefix: string,
    count: number,
    fill: (names: readonly string[], bodyOf: (name: string) => string) => void,
  ): Promise<{
    coordinator: SyncCoordinator;
    names: string[];
    bodyOf: (name: string) => string;
    time: ManualTime;
    before: number;
  }> {
    const { coordinator: first, names, bodyOf } = await syncedDocs(prefix, count, manualTime());
    await stopCoordinator(first);
    mkdirSync(`${rig.folder}-replacement`);
    rmSync(rig.folder, { recursive: true, force: true });
    renameSync(`${rig.folder}-replacement`, rig.folder);
    fill(names, bodyOf);
    const time = manualTime();
    const coordinator = await startCoordinator(prefix, time);
    expect(holdKinds(coordinator)).toEqual(['root-replaced']);
    const before = rig.requests.length;
    expect(coordinator.confirmRootReplacement(expectation(coordinator)).ok).toBe(true);
    expect(holdKinds(coordinator)).toEqual([]);
    return { coordinator, names, bodyOf, time, before };
  }

  async function advanceUntil(time: ManualTime, done: () => boolean): Promise<void> {
    await pollUntil(() => {
      if (done()) return true;
      time.advance(1_000);
      return false;
    }, 30_000);
  }

  async function advanceThrough<T>(
    coordinator: SyncCoordinator,
    time: ManualTime,
    pending: Promise<T>,
  ): Promise<T> {
    let done = false;
    const driving = pollUntil(
      () => {
        if (done) return true;
        const detail = coordinator.settlingDetail();
        if (detail.phase === 'settling' && detail.pendingRelevance === 0) time.advance(1_000);
        return false;
      },
      30_000,
      undefined,
      'a step that waits for quiet on the test clock',
    );
    try {
      return await Promise.race([pending, driving.then(() => pending)]);
    } finally {
      done = true;
    }
  }

  test.each(['empty', 'identical'] as const)(
    'a confirmed replacement folder that is %s resumes without a review, sends nothing and ends with every synced file on disk',
    async (contents) => {
      const prefix = `replaced-${contents}-${crypto.randomUUID().slice(0, 8)}`;
      const { coordinator, names, bodyOf, time, before } = await replacedRoot(
        prefix,
        12,
        (all, body) => {
          if (contents === 'identical')
            for (const name of all) writeFileSync(join(rig.folder, `${name}.md`), body(name));
        },
      );

      await advanceUntil(
        time,
        () =>
          !coordinator.safety.replacementRestorePending &&
          names.every((name) => fileText(`${name}.md`) === bodyOf(name)),
      );
      await coordinator.releaseSettled;
      expect(coordinator.safetyStatus()).toMatchObject({ phase: 'ready', holds: [] });
      await coordinator.reconcileServerIndex();
      expect(rig.requests.slice(before)).toEqual([]);
      expect(await cloudDocs(prefix)).toEqual(names);
      for (const name of names) expect(cloudFileText(name)).toBe(bodyOf(name));
    },
    120_000,
  );

  test('a confirmed replacement folder with many edited files is held for review by the detector, and the files it lacks are still not planned as deletes', async () => {
    const prefix = `replaced-edits-${crypto.randomUUID().slice(0, 8)}`;
    const { coordinator, names, bodyOf, time, before } = await replacedRoot(
      prefix,
      51,
      (all, body) => {
        for (const [index, name] of all.entries()) {
          if (index === all.length - 1) continue;
          writeFileSync(join(rig.folder, `${name}.md`), `${body(name)}edited in the replacement\n`);
        }
      },
    );

    await advanceUntil(time, () => holdKinds(coordinator).length > 0);
    expect(holdKinds(coordinator)).toEqual(['bulk-review-required']);
    const held = await coordinator.reviewStatus(expectation(coordinator));
    if (!held.ok || held.review === null) throw new Error('no review was recorded');
    expect(held.review.counts).toMatchObject({ affected: 50, deleted: 0, byClass: { edits: 50 } });
    expect(coordinator.safety.replacementRestorePending).toBe(true);
    await coordinator.reconcileServerIndex();
    expect(rig.requests.slice(before)).toEqual([]);
    expect(await cloudDocs(prefix)).toEqual(names);
    for (const name of names) expect(cloudFileText(name)).toBe(bodyOf(name));
  }, 120_000);

  test('a file rewritten continuously holds every other document and attachment upload until it stops, without a maximum wait; excluded activity and another binding do not extend it', async () => {
    const prefix = `busy-${crypto.randomUUID().slice(0, 8)}`;
    const otherDocName = `${prefix}-other-busy`;
    const time = manualTime();
    const coordinator = await startSettled(prefix, time);
    const otherTime = manualTime();
    const otherFolder = join(base, 'other');
    mkdirSync(otherFolder);
    const other = await startCoordinator(`${prefix}-other`, otherTime, {
      folder: otherFolder,
      stateDir: join(base, 'other-state'),
      events: [],
    });
    otherTime.advance(1_000);
    await other.initialScanSettled;

    const waiting = '# Waiting\n\nstable since the start\n';
    writeFileSync(join(rig.folder, `${prefix}-waiting.md`), waiting);
    writeFileSync(
      join(rig.folder, `${prefix}-photo.png`),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]),
    );
    await intakeIdle(coordinator, 2);
    for (let round = 0; round < 20; round++) {
      await observed(coordinator, () =>
        writeFileSync(join(rig.folder, `${prefix}-busy.md`), `# Busy\n\nrevision ${round}\n`),
      );
      await observed(other, () =>
        writeFileSync(join(otherFolder, `${prefix}-other-busy.md`), `# Other\n\n${round}\n`),
      );
      time.advance(300);
      otherTime.advance(300);
    }
    await coordinator.reconcileServerIndex();
    expect(await serverText(`${prefix}-waiting`)).toBeNull();
    expect(await serverText(`${prefix}-busy`)).toBeNull();
    expect(rig.requests.filter((request) => request.includes('/uploads'))).toEqual([]);
    expect(rig.events.filter((event) => event.kind === 'upload-status')).toEqual([
      {
        kind: 'upload-status',
        relPath: `${prefix}-photo.png`,
        status: { kind: 'settling' },
      },
    ]);
    expect(coordinator.settlingDetail()).toMatchObject({ phase: 'settling', outboundOpen: false });

    const waitForOtherIntake = observeWatcherIntake(other);
    mkdirSync(join(rig.folder, 'node_modules', 'pkg'), { recursive: true });
    for (let round = 0; round < 5; round++) {
      writeFileSync(join(rig.folder, 'node_modules', 'pkg', 'readme.md'), `${round}`);
      writeFileSync(join(otherFolder, `${prefix}-other-busy.md`), `# Other\n\nlater ${round}\n`);
      time.advance(200);
    }
    await pollUntil(async () => (await serverText(`${prefix}-waiting`)) === waiting, 15_000);
    await pollUntil(
      async () => (await serverText(`${prefix}-busy`)) === '# Busy\n\nrevision 19\n',
      15_000,
    );
    await pollUntil(async () => {
      await coordinator.reconcileServerIndex();
      return rig.requests.some((request) => request.includes('/uploads'));
    }, 15_000);
    expect(await serverText(otherDocName)).toBeNull();
    await waitForOtherIntake(
      { written: [{ path: `${otherDocName}.md`, content: '# Other\n\nlater 4\n' }], removed: [] },
      'watcher intake for the final write in the other binding',
    );
    otherTime.advance(1_000);
    await pollUntil(
      async () => (await serverText(otherDocName)) === '# Other\n\nlater 4\n',
      15_000,
    );
  }, 120_000);

  test('more than 4,096 changed paths collapse into one rescan marker that still holds, and the bulk review fifty deletes among them raise pages back as one revision', async (context) => {
    const caseStartedAt = Date.now();
    const prefix = `overflow-${crypto.randomUUID().slice(0, 8)}`;
    const time = manualTime();
    const count = 4_100;
    const groupCount = 64;
    const groupName = (index: number) => `${prefix}-group-${index}`;
    for (let index = 0; index < groupCount; index++) mkdirSync(join(rig.folder, groupName(index)));
    const observedUnlinks = new Set<string>();
    const startFolderWatcher = folderWatcher.startFolderWatcher;
    const watcher = vi
      .spyOn(folderWatcher, 'startFolderWatcher')
      .mockImplementationOnce((config) => {
        const { intake } = config;
        if (intake === undefined)
          throw new Error('the overflow case did not register watcher intake');
        return startFolderWatcher({
          ...config,
          intake: {
            ...intake,
            signal(kind, relPath) {
              const signal = intake.signal(kind, relPath);
              if (kind === 'unlink') observedUnlinks.add(relPath);
              return signal;
            },
          },
        });
      });
    onTestFinished(() => watcher.mockRestore());
    const { coordinator, names: synced } = await syncedDocsQuiet(prefix, 50, time);
    const generation = coordinator.settlingDetail().generation;
    const batch: { kind: 'add'; relPath: string; absPath: string; content: string }[] = [];
    for (let index = 0; index < count; index++) {
      const relPath = join(groupName(index % groupCount), `${String(index).padStart(4, '0')}.md`);
      const content = `# ${index}\n`;
      const absPath = join(rig.folder, relPath);
      writeFileSync(absPath, content);
      batch.push({ kind: 'add', relPath, absPath, content });
    }
    observedUnlinks.clear();
    for (const name of synced) rmSync(join(rig.folder, `${name}.md`));
    const intake = coordinator.handleBatch(batch);
    await pollUntil(() => coordinator.settlingDetail().rescanRequired, 60_000);
    expect(coordinator.settlingDetail().pendingRelevance).toBeGreaterThan(0);
    await rawQuiet(coordinator, {
      endsAt: caseStartedAt + context.task.timeout - BULK_CASE_AFTER_WAIT_RESERVE_MS,
      name: `the bulk case's ${context.task.timeout}ms timeout less the ${BULK_CASE_AFTER_WAIT_RESERVE_MS}ms kept for the steps after the wait`,
    });
    expect(coordinator.settlingDetail().generation).toBeGreaterThanOrEqual(generation + count);
    expect(coordinator.settlingDetail()).toMatchObject({
      phase: 'settling',
      outboundOpen: false,
      rescanRequired: true,
      hintCount: 0,
    });
    await coordinator.reconcileServerIndex();
    expect(created(prefix)).toEqual([]);

    await pollUntil(
      () =>
        coordinator.settlingDetail().pendingRelevance === 0 &&
        synced.every((name) => observedUnlinks.has(`${name}.md`)),
      15_000,
      undefined,
      'watcher intake for the deletes in the overflow case',
    );
    time.advance(1_000);
    await advanceThrough(coordinator, time, coordinator.settled);
    await intake;
    expect(holdKinds(coordinator)).toEqual(['bulk-review-required']);
    const status = await coordinator.reviewStatus(expectation(coordinator));
    if (!status.ok || status.review === null) throw new Error('no review was recorded');
    expect(status.review.counts).toMatchObject({
      affected: count + synced.length,
      deleted: synced.length,
      byClass: { additions: count, deletions: synced.length },
    });
    const pages: ReviewPage[] = [];
    let cursor: string | null = null;
    do {
      const result = coordinator.reviewPage({ ...expectation(coordinator), cursor });
      if (!result.ok) throw new Error(result.message);
      pages.push(result.page);
      cursor = result.page.next;
    } while (cursor !== null);
    expect(pages.length).toBeGreaterThan(1);
    expect(new Set(pages.map((page) => page.revision))).toEqual(new Set([status.review.revision]));
    const assembled = assembleReviewPages(pages);
    if (assembled.kind !== 'complete') throw new Error(`pages were ${assembled.kind}`);
    expect(assembled.snapshot.operations).toHaveLength(count + synced.length);
    expect(created(prefix)).toEqual([]);
    expect(rig.requests.filter((request) => request.includes('/api/create-page'))).toEqual([]);
    expect(rig.requests.filter((request) => request.includes('delete-path'))).toEqual([]);
  }, 300_000);

  test('a restart in the middle of settling rescans and publishes the whole set only once it is quiet, never the partial set', async () => {
    const prefix = `restart-${crypto.randomUUID().slice(0, 8)}`;
    const time = manualTime();
    const { coordinator: first, probeName: firstProbe } = await startLiveSettled(prefix, time);
    for (let index = 0; index < 6; index++)
      writeFileSync(join(rig.folder, `${prefix}-${index}.md`), `# ${index}\n`);
    await intakeIdle(first, 6);
    time.advance(500);
    await stopCoordinator(first);
    expect(created(prefix)).toEqual([]);

    const later = manualTime();
    const second = await startCoordinator(prefix, later);
    const secondProbe = await establishWatcherLiveness(second, prefix);
    await observed(
      second,
      () => {
        for (let index = 6; index < 12; index++)
          writeFileSync(join(rig.folder, `${prefix}-${index}.md`), `# ${index}\n`);
      },
      6,
    );
    later.advance(999);
    await second.reconcileServerIndex();
    expect(created(prefix)).toEqual([]);
    expect(await cloudDocs(prefix)).toEqual([]);

    later.advance(1);
    await second.initialScanSettled;
    const names = Array.from({ length: 12 }, (_, index) => `${prefix}-${index}`).sort();
    await pollUntil(async () => (await cloudDocs(prefix)).length === names.length, 30_000);
    await second.settled;
    expect(await cloudDocs(prefix)).toEqual(names);
    expect([...created(prefix)].sort()).toEqual(names);
    expect(second.safetyStatus()).toMatchObject({ phase: 'ready', holds: [] });
    await expectProbeUnpublished(firstProbe);
    await expectProbeUnpublished(secondProbe);
  }, 90_000);

  test('fifty deletes in a fifty-two-document folder hold for review, survive a restart as an inspectable but stale revision, page as one revision, go stale on a local change, refresh, and resume only once corrected', async ({
    onTestFinished,
  }) => {
    const prefix = `deletes-${crypto.randomUUID().slice(0, 8)}`;
    const time = manualTime();
    const { coordinator: first, names, bodyOf } = await syncedDocsQuiet(prefix, 52, time);
    const deleted = names.slice(0, 50);
    const batches = vi.spyOn(first, 'handleBatch');
    onTestFinished(() => batches.mockRestore());
    for (const name of deleted) rmSync(join(rig.folder, `${name}.md`));
    await pollUntil(
      () => {
        const unlinks = new Set(
          batches.mock.calls
            .flatMap(([batch]) => batch)
            .filter((event) => event.kind === 'unlink')
            .map((event) => event.relPath),
        );
        return (
          first.settlingDetail().pendingRelevance === 0 &&
          deleted.every((name) => unlinks.has(`${name}.md`))
        );
      },
      15_000,
      undefined,
      'watcher intake for all fifty deleted documents',
    );
    time.advance(1_000);
    await advanceThrough(first, time, first.settled);

    expect(holdKinds(first)).toEqual(['bulk-review-required']);
    const held = await first.reviewStatus(expectation(first));
    if (!held.ok || held.review === null) throw new Error('no review was recorded');
    expect(held.review.counts).toMatchObject({ affected: 50, deleted: 50 });
    expect(held.review.classification).toMatchObject({
      reviewRequired: true,
      edited: 0,
    });
    expect(held.freshness).toMatchObject({ checked: true, stale: false });
    const approved = await first.reviewApprove({
      ...expectation(first),
      reviewId: held.review.reviewId,
      revision: held.review.revision,
    });
    expect(approved).toMatchObject({
      ok: false,
      reason: 'upgrade-required',
      missingVariants: ['document_delete'],
    });
    expect(holdKinds(first)).toEqual(['bulk-review-required']);
    await stopCoordinator(first);
    expect(rig.requests.filter((request) => request.includes('delete-path'))).toEqual([]);
    expect(await cloudDocs(prefix)).toEqual(names);

    const time2 = manualTime();
    const second = await startCoordinator(prefix, time2);
    expect(holdKinds(second)).toEqual(['bulk-review-required']);
    const reloaded = await second.reviewStatus(expectation(second));
    if (!reloaded.ok || reloaded.review === null) throw new Error('the review did not survive');
    expect(reloaded.review.revision).toBe(held.review.revision);
    expect(reloaded.freshness).toEqual({
      checked: true,
      stale: true,
      reasons: [{ code: 'generation-changed', subject: null }],
    });
    const pages: ReviewPage[] = [];
    let cursor: string | null = null;
    do {
      const result = second.reviewPage({ ...expectation(second), cursor });
      if (!result.ok) throw new Error(result.message);
      pages.push(result.page);
      cursor = result.page.next;
    } while (cursor !== null);
    const assembled = assembleReviewPages(pages);
    if (assembled.kind !== 'complete') throw new Error(`pages were ${assembled.kind}`);
    expect(assembled.snapshot.revision).toBe(held.review.revision);
    expect(new Set(pages.map((page) => page.revision))).toEqual(new Set([held.review.revision]));
    expect(assembled.snapshot.operations.map((op) => op.sourcePath).sort()).toEqual(
      deleted.map((name) => `${name}.md`),
    );

    const afterRestart = await advanceThrough(
      second,
      time2,
      second.reviewRefresh(expectation(second)),
    );
    if (!afterRestart.ok || afterRestart.review === null) throw new Error('refresh failed');
    expect(afterRestart.review.revision).not.toBe(held.review.revision);
    expect(afterRestart.review.counts).toMatchObject({ affected: 50, deleted: 50 });

    const [restored] = deleted;
    if (restored === undefined) throw new Error('no deleted document');
    writeFileSync(join(rig.folder, `${restored}.md`), bodyOf(restored));
    await intakeIdle(second, 1);
    time2.advance(1_000);
    const stale = await second.reviewApprove({
      ...expectation(second),
      reviewId: afterRestart.review.reviewId,
      revision: afterRestart.review.revision,
    });
    expect(stale).toMatchObject({ ok: false, reason: 'review-stale' });
    if (stale.ok) throw new Error('a stale review was approved');
    expect(stale.staleReasons?.map((reason) => reason.code)).toContain('local-changed');

    const refreshed = await advanceThrough(
      second,
      time2,
      second.reviewRefresh(expectation(second)),
    );
    if (!refreshed.ok || refreshed.review === null) throw new Error('refresh failed');
    expect(refreshed.review.revision).not.toBe(afterRestart.review.revision);
    expect(refreshed.review.sequence).toBeGreaterThan(afterRestart.review.sequence);
    expect(refreshed.review.counts).toMatchObject({ affected: 49, deleted: 49 });
    expect(
      await second.reviewResume({
        ...expectation(second),
        reviewId: refreshed.review.reviewId,
        revision: refreshed.review.revision,
      }),
    ).toMatchObject({ ok: false, reason: 'not-zero-change' });

    for (const name of deleted.slice(1))
      writeFileSync(join(rig.folder, `${name}.md`), bodyOf(name));
    await intakeIdle(second, deleted.length - 1);
    time2.advance(1_000);
    expect(second.safety.raise('branch-mismatch', { repository: '.' })).toBe(true);
    const corrected = await advanceThrough(
      second,
      time2,
      second.reviewRefresh(expectation(second)),
    );
    if (!corrected.ok || corrected.review === null) throw new Error('refresh failed');
    expect(corrected.review).toMatchObject({ zeroChange: true, counts: { affected: 0 } });
    const resumed = await second.reviewResume({
      ...expectation(second),
      reviewId: corrected.review.reviewId,
      revision: corrected.review.revision,
    });
    expect(resumed).toMatchObject({ ok: true, status: { phase: 'paused' } });
    expect(holdKinds(second)).toEqual(['branch-mismatch']);

    expect(second.safety.clear('branch-mismatch')).toBe(true);
    await settle(second, time2);
    expect(second.safetyStatus()).toMatchObject({ phase: 'ready', holds: [] });
    await second.reconcileServerIndex();
    expect(await cloudDocs(prefix)).toEqual(names);
    expect(rig.requests.filter((request) => request.includes('delete-path'))).toEqual([]);
  }, 180_000);

  test('rejecting a bulk review puts the folder back the way the cloud has it, keeps what it removed in the sync trash, and sends nothing to the cloud', async () => {
    const prefix = `reject-${crypto.randomUUID().slice(0, 8)}`;
    const time = manualTime();
    const { coordinator, names, bodyOf } = await syncedDocsQuiet(prefix, 51, time);
    const [edited, editedToo, moved, ...rest] = names;
    if (edited === undefined || editedToo === undefined || moved === undefined)
      throw new Error('too few documents');
    const deleted = rest.slice(0, 48);
    const added = ['one', 'two', 'three'].map((name) => `${prefix}-new/${prefix}-${name}.md`);
    const waitForIntake = observeWatcherIntake(coordinator);
    mkdirSync(join(rig.folder, `${prefix}-new`));
    for (const relPath of added) save(relPath, `# ${relPath}\n\nnew locally\n`);
    writeFileSync(join(rig.folder, `${edited}.md`), `# ${edited}\n\nlocal edit\n`);
    writeFileSync(join(rig.folder, `${editedToo}.md`), `# ${editedToo}\n\nanother edit\n`);
    renameSync(join(rig.folder, `${moved}.md`), join(rig.folder, `${moved}-renamed.md`));
    for (const name of deleted) rmSync(join(rig.folder, `${name}.md`));
    await waitForIntake(
      {
        written: [...added, `${edited}.md`, `${editedToo}.md`, `${moved}-renamed.md`],
        removed: [...deleted, moved].map((name) => `${name}.md`),
        addedDirectories: [`${prefix}-new`],
      },
      'watcher intake for the bulk review changes',
    );
    time.advance(1_000);
    await advanceThrough(coordinator, time, coordinator.settled);

    expect(holdKinds(coordinator)).toEqual(['bulk-review-required']);
    const held = await coordinator.reviewStatus(expectation(coordinator));
    if (!held.ok || held.review === null) throw new Error('no review was recorded');
    expect(held.review.counts.byClass).toMatchObject({
      additions: 3,
      edits: 2,
      renames: 1,
      deletions: 48,
    });

    const rejected = await rejectOnceSettled(coordinator, time);
    expect(rejected).toMatchObject({ ok: true, review: null });
    expect(holdKinds(coordinator)).toEqual([]);
    for (const relPath of [...added, `${edited}.md`, `${editedToo}.md`, `${moved}-renamed.md`])
      expect(fileText(relPath)).toBeNull();
    expect(existsSync(join(rig.folder, `${prefix}-new`))).toBe(false);

    await advanceUntil(time, () => names.every((name) => fileText(`${name}.md`) === bodyOf(name)));
    await waitForIntake(
      { written: [], removed: [], removedDirectories: [`${prefix}-new`] },
      'watcher intake for the directory removed by the reject',
    );
    time.advance(1_000);
    await advanceThrough(coordinator, time, coordinator.settled);
    expect(coordinator.safetyStatus()).toMatchObject({ phase: 'ready', holds: [] });

    expect(await cloudDocs(prefix)).toEqual(names);
    for (const name of names) expect(cloudFileText(name)).toBe(bodyOf(name));
    expect(created(prefix)).toEqual([]);
    expect(rig.requests.filter((request) => request.includes('delete-path'))).toEqual([]);

    const trashed = (dir: string): string[] =>
      existsSync(dir)
        ? readdirSync(dir, { recursive: true, encoding: 'utf-8' }).map((entry) =>
            entry.split(sep).join('/'),
          )
        : [];
    const inTrash = trashed(join(rig.stateDir, 'trash'));
    for (const relPath of [...added, `${edited}.md`, `${editedToo}.md`, `${moved}-renamed.md`])
      expect(inTrash.some((entry) => entry.endsWith(relPath))).toBe(true);
  }, 180_000);

  test('a reject stopped by a document edited while it runs leaves the document it already handled put back and the edited one in place, so the rebuilt review deletes neither from the cloud', async () => {
    const prefix = `reject-stop-${crypto.randomUUID().slice(0, 8)}`;
    const time = manualTime();
    const { coordinator, names, bodyOf } = await syncedDocsQuiet(prefix, 50, time);
    const [first, second, ...rest] = names;
    if (first === undefined || second === undefined) throw new Error('too few documents');
    const edited = [`${first}.md`, `${second}.md`];
    const deleted = rest.slice(0, 48).map((name) => `${name}.md`);
    const waitForIntake = observeWatcherIntake(coordinator);
    for (const relPath of edited)
      writeFileSync(join(rig.folder, relPath), `# ${relPath}\n\nlocal edit\n`);
    for (const relPath of deleted) rmSync(join(rig.folder, relPath));
    await waitForIntake(
      { written: edited, removed: deleted },
      'watcher intake before the interrupted reject',
    );
    time.advance(1_000);
    await advanceThrough(coordinator, time, coordinator.settled);

    expect(holdKinds(coordinator)).toEqual(['bulk-review-required']);
    const held = await coordinator.reviewStatus(expectation(coordinator));
    if (!held.ok || held.review === null) throw new Error('no review was recorded');
    expect(held.review.counts.byClass).toMatchObject({ edits: 2, deletions: 48 });

    let handled: string | null = null;
    const recover = Trash.prototype.recover;
    const trash = vi.spyOn(Trash.prototype, 'recover').mockImplementation(async function (
      this: Trash,
      relPath,
      absPath,
      assertAdmitted,
    ) {
      const trashed = await recover.call(this, relPath, absPath, assertAdmitted);
      if (handled === null && edited.includes(relPath)) {
        handled = relPath;
        for (const other of edited)
          if (other !== relPath) writeFileSync(join(rig.folder, other), 'edited during reject\n');
      }
      return trashed;
    });
    let stopped: Awaited<ReturnType<SyncCoordinator['reviewReject']>>;
    try {
      stopped = await coordinator.reviewReject({
        ...expectation(coordinator),
        reviewId: held.review.reviewId,
        revision: held.review.revision,
      });
    } finally {
      trash.mockRestore();
    }
    const raced = edited.find((relPath) => relPath !== handled);
    if (handled === null || raced === undefined) throw new Error('no edited document was handled');
    expect(fileText(raced)).toBe('edited during reject\n');
    expect(holdKinds(coordinator)).toEqual(['bulk-review-required']);

    await waitForIntake(
      { written: [{ path: raced, content: 'edited during reject\n' }], removed: [] },
      'watcher intake for the edit that interrupted the reject',
    );
    time.advance(1_000);
    await advanceThrough(coordinator, time, coordinator.settled);
    const rebuilt = await advanceThrough(
      coordinator,
      time,
      coordinator.reviewRefresh(expectation(coordinator)),
    );
    if (!rebuilt.ok || rebuilt.review === null) throw new Error('the review was not rebuilt');
    const pages: ReviewPage[] = [];
    let cursor: string | null = null;
    do {
      const result = coordinator.reviewPage({ ...expectation(coordinator), cursor });
      if (!result.ok) throw new Error(result.message);
      pages.push(result.page);
      cursor = result.page.next;
    } while (cursor !== null);
    const assembled = assembleReviewPages(pages);
    if (assembled.kind !== 'complete') throw new Error(`pages were ${assembled.kind}`);
    const deletes = assembled.snapshot.operations
      .filter((op) => op.kind === 'delete')
      .map((op) => op.sourcePath);
    expect(deletes).not.toContain(handled);
    expect(deletes).not.toContain(raced);
    expect(
      assembled.snapshot.operations.some(
        (op) => op.kind === 'update' && op.destinationPath === raced,
      ),
    ).toBe(true);

    expect(stopped).toMatchObject({ ok: false, reason: 'interrupted' });
    if (stopped.ok) throw new Error('a stopped reject succeeded');
    expect(stopped.message).toContain(`${raced} changed after the review was shown`);
    expect(stopped.message).toContain(`${raced} was left as it is`);

    const finished = await rejectOnceSettled(coordinator, time);
    expect(finished).toMatchObject({ ok: true, review: null });
    await advanceUntil(time, () => names.every((name) => fileText(`${name}.md`) === bodyOf(name)));
    expect(await cloudDocs(prefix)).toEqual(names);
    for (const name of names) expect(cloudFileText(name)).toBe(bodyOf(name));
    expect(rig.requests.filter((request) => request.includes('delete-path'))).toEqual([]);
  }, 180_000);

  async function rejectFailingAfterItMovesAnEdit(prefix: string, putBack: 'works' | 'blocked') {
    const time = manualTime();
    const { coordinator, names, bodyOf } = await syncedDocsQuiet(prefix, 50, time);
    const [name, ...rest] = names;
    if (name === undefined) throw new Error('too few documents');
    const edited = `${name}.md`;
    const edit = `# ${edited}\n\nlocal edit\n`;
    const waitForIntake = observeWatcherIntake(coordinator);
    writeFileSync(join(rig.folder, edited), edit);
    for (const other of rest) rmSync(join(rig.folder, `${other}.md`));
    await waitForIntake(
      { written: [edited], removed: rest.map((name) => `${name}.md`) },
      'watcher intake before the reject that fails after moving an edit',
    );
    time.advance(1_000);
    await advanceThrough(coordinator, time, coordinator.settled);

    expect(holdKinds(coordinator)).toEqual(['bulk-review-required']);
    const held = await coordinator.reviewStatus(expectation(coordinator));
    if (!held.ok || held.review === null) throw new Error('no review was recorded');
    expect(held.review.counts.byClass).toMatchObject({ edits: 1, deletions: 49 });

    const trashed: string[] = [];
    const recover = Trash.prototype.recover;
    const moves = vi.spyOn(Trash.prototype, 'recover').mockImplementation(async function (
      this: Trash,
      relPath,
      absPath,
      assertAdmitted,
    ) {
      const moved = await recover.call(this, relPath, absPath, assertAdmitted);
      if (relPath === edited) {
        trashed.push(moved);
        if (putBack === 'blocked') writeFileSync(absPath, 'written while the reject ran\n');
      }
      return moved;
    });
    const purgeDoc = CustodyStore.prototype.purgeDoc;
    let failed = false;
    const purges = vi.spyOn(CustodyStore.prototype, 'purgeDoc').mockImplementation(function (
      this: CustodyStore,
      key,
    ) {
      if (trashed.length > 0 && !failed) {
        failed = true;
        throw new Error('SQLITE_IOERR: disk I/O error');
      }
      purgeDoc.call(this, key);
    });
    let stopped: Awaited<ReturnType<SyncCoordinator['reviewReject']>>;
    try {
      stopped = await coordinator.reviewReject({
        ...expectation(coordinator),
        reviewId: held.review.reviewId,
        revision: held.review.revision,
      });
    } finally {
      moves.mockRestore();
      purges.mockRestore();
    }
    const [inTrash] = trashed;
    if (inTrash === undefined || !failed)
      throw new Error(`the reject did not fail after moving ${edited}: ${JSON.stringify(stopped)}`);
    expect(holdKinds(coordinator)).toEqual(['bulk-review-required']);
    return {
      time,
      coordinator,
      held,
      stopped,
      edited,
      edit,
      inTrash,
      names,
      bodyOf,
      waitForIntake,
    };
  }

  test('a reject that fails after it moved an edited document puts that document back, says nothing was put back, and can then be finished', async () => {
    const { time, coordinator, stopped, edited, edit, inTrash, names, bodyOf, waitForIntake } =
      await rejectFailingAfterItMovesAnEdit(
        `reject-undo-${crypto.randomUUID().slice(0, 8)}`,
        'works',
      );
    expect(stopped).toMatchObject({ ok: false, reason: 'failed' });
    if (stopped.ok) throw new Error('a stopped reject succeeded');
    expect(stopped.message).toBe(
      `Nothing was put back because ${edited} could not be put back. Try again.`,
    );
    expect(fileText(edited)).toBe(edit);
    expect(existsSync(inTrash)).toBe(false);

    await waitForIntake(
      { written: [{ path: edited, content: edit }], removed: [] },
      'watcher intake for the edit put back after the failed reject',
    );
    time.advance(1_000);
    await advanceThrough(coordinator, time, coordinator.settled);
    const finished = await rejectOnceSettled(coordinator, time);
    expect(finished).toMatchObject({ ok: true, review: null });
    await advanceUntil(time, () => names.every((name) => fileText(`${name}.md`) === bodyOf(name)));
    expect(rig.requests.filter((request) => request.includes('delete-path'))).toEqual([]);
  }, 180_000);

  test('a reject whose put-back is blocked by a newer file names the document left in the sync trash and rebuilds the review without deleting it from the cloud', async () => {
    const { time, coordinator, held, stopped, edited, edit, inTrash, waitForIntake } =
      await rejectFailingAfterItMovesAnEdit(
        `reject-stuck-${crypto.randomUUID().slice(0, 8)}`,
        'blocked',
      );
    expect(stopped).toMatchObject({ ok: false, reason: 'interrupted' });
    if (stopped.ok) throw new Error('a stopped reject succeeded');
    expect(stopped.message).toContain(`because ${edited} could not be put back`);
    expect(stopped.message).toContain(`${edited} was left in the sync trash`);
    expect(readFileSync(inTrash, 'utf-8')).toBe(edit);
    expect(fileText(edited)).toBe('written while the reject ran\n');
    const status = await coordinator.reviewStatus(expectation(coordinator));
    if (!status.ok || status.review === null) throw new Error('the review was dropped');
    expect(status.review.stale).toBe(true);

    await waitForIntake(
      { written: [{ path: edited, content: 'written while the reject ran\n' }], removed: [] },
      'watcher intake for the newer file that blocked put-back',
    );
    time.advance(1_000);
    await advanceThrough(coordinator, time, coordinator.settled);
    const rebuilt = await advanceThrough(
      coordinator,
      time,
      coordinator.reviewRefresh(expectation(coordinator)),
    );
    if (!rebuilt.ok || rebuilt.review === null) throw new Error('the review was not rebuilt');
    expect(rebuilt.review.revision).not.toBe(held.review?.revision);
    const pages: ReviewPage[] = [];
    let cursor: string | null = null;
    do {
      const result = coordinator.reviewPage({ ...expectation(coordinator), cursor });
      if (!result.ok) throw new Error(result.message);
      pages.push(result.page);
      cursor = result.page.next;
    } while (cursor !== null);
    const assembled = assembleReviewPages(pages);
    if (assembled.kind !== 'complete') throw new Error(`pages were ${assembled.kind}`);
    const deletes = assembled.snapshot.operations
      .filter((op) => op.kind === 'delete')
      .map((op) => op.sourcePath);
    expect(deletes).toHaveLength(49);
    expect(deletes).not.toContain(edited);
    expect(
      assembled.snapshot.operations.some(
        (op) => op.kind === 'update' && op.destinationPath === edited,
      ),
    ).toBe(true);
    expect(rig.requests.filter((request) => request.includes('delete-path'))).toEqual([]);
  }, 180_000);

  test('documents under a folder ignored while sync was stopped are never planned as cloud deletes, while a deleted document still in scope is', async () => {
    const prefix = `ignored-${crypto.randomUUID().slice(0, 8)}`;
    const dir = `${prefix}-dir`;
    const inside = ['a', 'b', 'c'].map((name) => `${dir}/${name}`);
    const outside = [`${prefix}-kept`, `${prefix}-gone`];
    const bodyOf = (name: string) => `# ${name}\n\nseeded body\n`;
    mkdirSync(join(server.contentDir, dir), { recursive: true });
    await seedServerDocs([...inside, ...outside], bodyOf);
    const time = manualTime();
    const first = await startSettled(prefix, time);
    await pollUntil(async () => {
      time.advance(1_000);
      await first.reconcileServerIndex();
      return [...inside, ...outside].every((name) => fileText(`${name}.md`) === bodyOf(name));
    }, 30_000);
    await rawQuiet(first);
    await settle(first, time);
    await stopCoordinator(first);

    writeFileSync(join(rig.folder, '.gitignore'), `${dir}/\n`);
    for (const name of inside) rmSync(join(rig.folder, `${name}.md`));
    rmSync(join(rig.folder, `${prefix}-gone.md`));
    const time2 = manualTime();
    const second = await startSettled(prefix, time2);
    await pollUntil(async () => !(await cloudDocs(prefix)).includes(`${prefix}-gone`), 20_000);

    expect(holdKinds(second)).toEqual([]);
    expect(await cloudDocs(prefix)).toEqual([...inside, `${prefix}-kept`].sort());
    expect(rig.requests.filter((request) => request.includes('delete-path'))).toHaveLength(1);
  }, 120_000);
});
