import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { RecoveryOperation } from '@inkeep/openknowledge-sqlite-storage/local-projection/recovery-state';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import {
  agentWriteMdRequest,
  createPageRequest,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import type { DaemonEvent } from './events.ts';
import { FolderSyncCreateRefusedError } from './failure-classes.ts';
import { leavePushUnconfirmed } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { type SettlerTime, settlerTime } from './settler-time.test-helper.ts';
import { RETRY_ESCALATION_MS } from './stuck-registry.ts';
import {
  type RecoveryClock,
  SyncCoordinator,
  type SyncCoordinatorConfig,
} from './sync-coordinator.ts';

let server: TestServer | undefined;
let folder: string;
let stateDir: string;
let prefix: string;
let time: SettlerTime;
let events: DaemonEvent[];
const coordinators: SyncCoordinator[] = [];
const logger = createDaemonLogger('cloud-recovery-budget', { level: 'silent' });
const unforeseenFailure = () => new Error('an unforeseen daemon failure');
let failure: () => Error = unforeseenFailure;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server?.cleanup();
});

beforeEach(() => {
  prefix = `budget-${randomUUID()}`;
  time = settlerTime(10);
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-budget-folder-')));
  stateDir = mkdtempSync(join(tmpdir(), 'ok-budget-state-'));
  events = [];
  failure = unforeseenFailure;
});

afterEach(async () => {
  for (const coordinator of coordinators.splice(0)) await coordinator.stop();
  rmSync(folder, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

function host(): TestServer {
  if (server === undefined) throw new Error('The real server did not start');
  return server;
}

async function seedCloudDocument(docName: string, markdown: string): Promise<void> {
  const created = await createPageRequest(host(), { path: docName });
  expect(created.ok).toBe(true);
  await created.body?.cancel();
  const written = await agentWriteMdRequest(host(), { docName, markdown, position: 'replace' });
  expect(written.ok).toBe(true);
  await written.body?.cancel();
}

function inspect(sql: string, ...params: string[]) {
  const observer = new DatabaseSync(join(stateDir, 'custody.db'), { readOnly: true });
  try {
    return observer.prepare(sql).all(...params);
  } finally {
    observer.close();
  }
}

function episodes(docId: string) {
  return inspect(
    'SELECT attempts, lifecycle, outcome, trigger, next_due_at AS nextDue, deadline_at AS deadline FROM recovery_episode WHERE doc_id = ? ORDER BY rowid',
    docId,
  ) as {
    attempts: number;
    lifecycle: string;
    outcome: string | null;
    trigger: string | null;
    nextDue: number | null;
    deadline: number;
  }[];
}

class TestClock implements RecoveryClock {
  #wall = Date.now();
  #awake = 0;
  readonly now = (): number => this.#wall;
  readonly awake = (): number => this.#awake;
  readonly random = (): number => 0.5;

  advance(ms: number): void {
    this.#wall += ms;
    this.#awake += ms;
  }

  suspend(ms: number): void {
    this.#wall += ms;
  }
}

interface Rig {
  readonly coordinator: SyncCoordinator;
  readonly starts: (docId: string) => number;
}

async function start(
  clock: TestClock,
  failing: Set<string>,
  overrides: Partial<SyncCoordinatorConfig> = {},
): Promise<Rig> {
  const starts = new Map<string, number>();
  const coordinator = await SyncCoordinator.start({
    folder,
    stateDir,
    workspaceId: prefix,
    serverUrl: host().baseUrl,
    folderSync: 'legacy-local',
    logger,
    changeDriven: false,
    watchFolder: false,
    reconcileIntervalMs: 600_000,
    inventoryIntervalMs: 3_600_000_000,
    recoveryClock: clock,
    ...time.options,
    docFilter: (name) => name.startsWith(prefix),
    onEvent: (event) => events.push(event),
    operationCheckpoint: async (checkpoint, operation: RecoveryOperation) => {
      if (checkpoint !== 'after-admission') return;
      starts.set(operation.docId, (starts.get(operation.docId) ?? 0) + 1);
      if (failing.has(operation.docId)) throw failure();
    },
    ...overrides,
  });
  coordinators.push(coordinator);
  await coordinator.initialScanSettled;
  await coordinator.reconcileServerIndex();
  await time.idle(coordinator);
  return { coordinator, starts: (docId) => starts.get(docId) ?? 0 };
}

async function editLocally(coordinator: SyncCoordinator, relPath: string, content: string) {
  writeFileSync(join(folder, relPath), content);
  await coordinator.handleBatch([
    { kind: 'change', relPath, absPath: join(folder, relPath), content },
  ]);
  await time.idle(coordinator);
}

async function downloaded(docId: string, markdown: string): Promise<string> {
  await seedCloudDocument(docId, markdown);
  return docId;
}

test('a repeatedly failing Cloud edit waits the jittered backoff, stops after six charged starts and stays stopped across restart', async () => {
  const clock = new TestClock();
  const docId = `${prefix}-note.md`;
  const relPath = await downloaded(docId, '# One\n');
  const failing = new Set<string>();
  const first = await start(clock, failing);
  expect(readFileSync(join(folder, relPath), 'utf8')).toBe('# One\n');
  const before = first.starts(docId);

  failing.add(docId);
  await editLocally(first.coordinator, relPath, '# Two\n');
  const waits: number[] = [];
  for (const backoff of [2_000, 10_000, 30_000, 120_000, 300_000]) {
    const due = episodes(docId).at(-1)?.nextDue;
    if (due == null) throw new Error('A scheduled retry has no persisted due time');
    waits.push(due - clock.now());
    clock.advance(backoff - 1);
    await first.coordinator.reconcileServerIndex();
    expect(first.starts(docId) - before).toBe(waits.length);
    clock.advance(1);
    await first.coordinator.reconcileServerIndex();
  }

  expect(waits).toEqual([2_000, 10_000, 30_000, 120_000, 300_000]);
  expect(first.starts(docId) - before).toBe(6);
  expect(episodes(docId).at(-1)).toMatchObject({
    attempts: 6,
    lifecycle: 'exhausted',
    outcome: 'attempts',
    nextDue: null,
  });
  expect(first.coordinator.stuckDocs()).toEqual([
    expect.objectContaining({
      docName: docId,
      owner: 'system',
      attempts: 6,
      nextRetryAt: null,
      recovery: expect.objectContaining({ lifecycle: 'exhausted', stop: 'attempts' }),
    }),
  ]);
  clock.advance(3_600_000);
  await first.coordinator.reconcileServerIndex();
  expect(first.starts(docId) - before).toBe(6);
  await first.coordinator.stop();

  const second = await start(clock, failing);
  clock.advance(3_600_000);
  await second.coordinator.reconcileServerIndex();
  expect(second.starts(docId)).toBe(0);
  expect(episodes(docId).at(-1)).toMatchObject({ attempts: 6, lifecycle: 'exhausted' });
  expect(getServerState(host(), docId)?.ytext.toString()).toBe('# One\n');
}, 60_000);

test('every producer shares four recovery starts per maintenance tick and the rest wait their turn', async () => {
  const clock = new TestClock();
  const docIds = Array.from({ length: 6 }, (_, index) => `${prefix}-fair-${index}.md`);
  for (const docId of docIds) await downloaded(docId, `# ${docId}\n`);
  const failing = new Set<string>();
  const rig = await start(clock, failing);
  for (const docId of docIds) {
    failing.add(docId);
    await editLocally(rig.coordinator, docId, `# ${docId} changed\n`);
  }
  const startsOf = () => docIds.map((docId) => rig.starts(docId));
  const originals = startsOf();

  clock.advance(2_000);
  await rig.coordinator.reconcileServerIndex();
  const afterTick = startsOf().map((count, index) => count - (originals[index] ?? 0));
  expect(afterTick.reduce((sum, count) => sum + count, 0)).toBe(4);
  const waiting = docIds.filter((_, index) => afterTick[index] === 0);
  expect(waiting).toHaveLength(2);

  const [watched] = waiting;
  if (watched === undefined) throw new Error('No subject waited');
  await editLocally(rig.coordinator, watched, `# ${watched} changed\n`);
  expect(rig.starts(watched)).toBe(originals[docIds.indexOf(watched)]);

  clock.advance(2_000);
  await rig.coordinator.reconcileServerIndex();
  for (const docId of waiting)
    expect(rig.starts(docId)).toBe((originals[docIds.indexOf(docId)] ?? 0) + 1);
}, 60_000);

test('pages waiting for slow retries take one start per maintenance tick between them', async () => {
  const clock = new TestClock();
  failure = () => new Error('save failed: 503 Service Unavailable');
  const docIds = Array.from({ length: 3 }, (_, index) => `${prefix}-slow-${index}.md`);
  for (const docId of docIds) await downloaded(docId, `# ${docId}\n`);
  const failing = new Set<string>();
  const rig = await start(clock, failing);
  for (const docId of docIds) {
    failing.add(docId);
    await editLocally(rig.coordinator, docId, `# ${docId} changed\n`);
  }
  for (const backoff of [2_000, 10_000, 30_000, 120_000, 300_000]) {
    clock.advance(backoff);
    await rig.coordinator.reconcileServerIndex();
  }
  for (const docId of docIds)
    expect(episodes(docId).at(-1)).toMatchObject({
      attempts: 6,
      lifecycle: 'scheduled',
      nextDue: clock.now() + 600_000,
    });
  const startsOf = () => docIds.reduce((sum, docId) => sum + rig.starts(docId), 0);
  const before = startsOf();

  clock.advance(600_000);
  await rig.coordinator.reconcileServerIndex();
  expect(startsOf() - before).toBe(1);
  await rig.coordinator.reconcileServerIndex();
  expect(startsOf() - before).toBe(1);
  clock.advance(2_000);
  await rig.coordinator.reconcileServerIndex();
  expect(startsOf() - before).toBe(2);
  clock.advance(2_000);
  await rig.coordinator.reconcileServerIndex();
  expect(startsOf() - before).toBe(3);
}, 60_000);

test.each(['offline', 'asleep'] as const)(
  'time spent %s does not use up the recovery deadline',
  async (pause) => {
    const clock = new TestClock();
    const docId = `${prefix}-paused.md`;
    const relPath = await downloaded(docId, '# Before\n');
    const failing = new Set<string>();
    let offline = false;
    const rig = await start(clock, failing, {
      transport: {
        fetch: async (input, init) => {
          if (offline) throw new TypeError('fetch failed');
          return fetch(input, init);
        },
      },
    });
    failing.add(docId);
    await editLocally(rig.coordinator, relPath, '# After\n');
    const before = rig.starts(docId);
    const deadline = episodes(docId).at(-1)?.deadline ?? 0;

    if (pause === 'offline') {
      offline = true;
      await rig.coordinator.reconcileServerIndex();
      await rig.coordinator.reconcileServerIndex();
      expect(rig.coordinator.reachable).toBe(false);
      clock.advance(3_600_000);
      await rig.coordinator.reconcileServerIndex();
      expect(rig.starts(docId)).toBe(before);
      failing.delete(docId);
      offline = false;
    } else {
      clock.suspend(3_600_000);
      failing.delete(docId);
    }
    await rig.coordinator.reconcileServerIndex();

    expect(rig.starts(docId)).toBe(before + 1);
    expect(episodes(docId).at(-1)?.deadline ?? 0).toBeGreaterThanOrEqual(deadline + 3_600_000);
    expect(rig.coordinator.stuckDocs()).toEqual([]);
    expect(getServerState(host(), docId)?.ytext.toString()).toBe('# After\n');
  },
  60_000,
);

async function exhaust(rig: Rig, docId: string): Promise<void> {
  for (const backoff of [2_000, 10_000, 30_000, 120_000, 300_000]) {
    clockOf(rig).advance(backoff);
    await rig.coordinator.reconcileServerIndex();
  }
  expect(episodes(docId).at(-1)).toMatchObject({ attempts: 6, lifecycle: 'exhausted' });
}

const clocks = new WeakMap<Rig, TestClock>();

function clockOf(rig: Rig): TestClock {
  const clock = clocks.get(rig);
  if (clock === undefined) throw new Error('The rig has no clock');
  return clock;
}

async function rigged(
  clock: TestClock,
  failing: Set<string>,
  overrides: Partial<SyncCoordinatorConfig> = {},
): Promise<Rig> {
  const rig = await start(clock, failing, overrides);
  clocks.set(rig, clock);
  return rig;
}

function historyOf(rig: Rig, docId: string) {
  return rig.coordinator.history().filter((row) => row.docName === docId);
}

test('an incoming Cloud page that never reached this folder stops as absent here, never as a deletion waiting to be sent', async () => {
  const clock = new TestClock();
  const failing = new Set<string>();
  const rig = await rigged(clock, failing);
  const docId = `${prefix}-incoming.md`;
  failing.add(docId);
  await seedCloudDocument(docId, '# Incoming\n');
  await rig.coordinator.reconcileServerIndex();
  await time.idle(rig.coordinator);
  await exhaust(rig, docId);

  expect(rig.coordinator.stuckDocs()).toEqual([
    expect.objectContaining({
      docName: docId,
      owner: 'system',
      recovery: expect.objectContaining({ lifecycle: 'exhausted', localCopy: 'absent' }),
    }),
  ]);
  expect(rig.coordinator.stuckDocs()[0]?.recovery).not.toHaveProperty('unsentLocalChange');
  expect(() => readFileSync(join(folder, docId))).toThrow();
  expect(getServerState(host(), docId)?.ytext.toString()).toBe('# Incoming\n');
}, 60_000);

test('a file deleted in this folder whose deletion stops retrying reports that deletion as the change not sent', async () => {
  const clock = new TestClock();
  const docId = `${prefix}-deleted.md`;
  const relPath = await downloaded(docId, '# One\n');
  const failing = new Set<string>();
  const rig = await rigged(clock, failing);
  expect(readFileSync(join(folder, relPath), 'utf8')).toBe('# One\n');

  failing.add(docId);
  unlinkSync(join(folder, relPath));
  await rig.coordinator.handleBatch([{ kind: 'unlink', relPath, absPath: join(folder, relPath) }]);
  await time.idle(rig.coordinator);
  for (const backoff of [2_000, 10_000, 30_000, 120_000, 300_000]) {
    clock.advance(backoff);
    await rig.coordinator.rescan();
    await time.idle(rig.coordinator);
  }
  expect(episodes(docId).at(-1)).toMatchObject({
    attempts: 6,
    lifecycle: 'exhausted',
    trigger: 'local-delete',
  });

  expect(rig.coordinator.stuckDocs()).toEqual([
    expect.objectContaining({
      docName: docId,
      owner: 'system',
      recovery: expect.objectContaining({
        lifecycle: 'exhausted',
        localCopy: 'absent',
        unsentLocalChange: 'deletion',
      }),
    }),
  ]);
  expect(getServerState(host(), docId)?.ytext.toString()).toBe('# One\n');
}, 60_000);

test('an outside local edit reopens a stopped file while the unchanged content stays stopped', async () => {
  const clock = new TestClock();
  const docId = `${prefix}-local.md`;
  const relPath = await downloaded(docId, '# One\n');
  const failing = new Set<string>();
  const rig = await rigged(clock, failing);
  failing.add(docId);
  await editLocally(rig.coordinator, relPath, '# Two\n');
  await exhaust(rig, docId);
  const stopped = rig.starts(docId);

  await editLocally(rig.coordinator, relPath, '# Two\n');
  clock.advance(60_000);
  await rig.coordinator.reconcileServerIndex();
  expect(rig.starts(docId)).toBe(stopped);

  failing.delete(docId);
  await editLocally(rig.coordinator, relPath, '# Three\n');
  expect(rig.starts(docId)).toBe(stopped + 1);
  await pollUntil(() => getServerState(host(), docId)?.ytext.toString() === '# Three\n', 20_000);
  expect(rig.coordinator.stuckDocs()).toEqual([]);
  expect(historyOf(rig, docId)).toEqual([expect.objectContaining({ outcome: 'local' })]);
}, 60_000);

test('an outside Cloud edit reopens a stopped file and merges with the unsent local work', async () => {
  const clock = new TestClock();
  const docId = `${prefix}-cloud.md`;
  const relPath = await downloaded(docId, '# One\n\nshared\n');
  const failing = new Set<string>();
  const rig = await rigged(clock, failing);
  failing.add(docId);
  await editLocally(rig.coordinator, relPath, '# One\n\nshared\n\nlocal line\n');
  await exhaust(rig, docId);
  await rig.coordinator.settled;
  const stopped = rig.starts(docId);

  failing.delete(docId);
  const written = await agentWriteMdRequest(host(), {
    docName: docId,
    markdown: '# Cloud title\n\nshared\n',
    position: 'replace',
  });
  expect(written.ok).toBe(true);
  await written.body?.cancel();
  await pollUntil(async () => {
    await rig.coordinator.reconcileServerIndex();
    return rig.starts(docId) > stopped;
  }, 20_000);
  const merged = '# Cloud title\n\nshared\n\nlocal line\n';
  await pollUntil(() => getServerState(host(), docId)?.ytext.toString() === merged, 20_000);
  expect(readFileSync(join(folder, relPath), 'utf8')).toBe(merged);
  expect(rig.coordinator.stuckDocs()).toEqual([]);
  expect(episodes(docId)).toContainEqual(
    expect.objectContaining({ trigger: 'rearm:cloud-change', lifecycle: 'completed' }),
  );
  expect(historyOf(rig, docId)).toHaveLength(1);
}, 60_000);

test('a new supported build reopens a stopped file once, and the same build restarting does not', async () => {
  const clock = new TestClock();
  const docId = `${prefix}-build.md`;
  const relPath = await downloaded(docId, '# One\n');
  const failing = new Set<string>();
  const first = await rigged(clock, failing, { buildIdentity: 'build-1' });
  failing.add(docId);
  await editLocally(first.coordinator, relPath, '# Two\n');
  await exhaust(first, docId);
  await first.coordinator.stop();

  const same = await rigged(clock, failing, { buildIdentity: 'build-1' });
  clock.advance(60_000);
  await same.coordinator.reconcileServerIndex();
  expect(same.starts(docId)).toBe(0);
  await same.coordinator.stop();

  failing.delete(docId);
  const upgraded = await rigged(clock, failing, { buildIdentity: 'build-2' });
  expect(episodes(docId)).toContainEqual(
    expect.objectContaining({ trigger: 'rearm:build-change', attempts: 1, lifecycle: 'completed' }),
  );
  await pollUntil(() => getServerState(host(), docId)?.ytext.toString() === '# Two\n', 20_000);
  expect(upgraded.coordinator.stuckDocs()).toEqual([]);
  expect(historyOf(upgraded, docId)).toHaveLength(1);
}, 60_000);

test('a file still retrying when the app quits gets a try on a new build even after its retry window ran out while closed', async () => {
  const clock = new TestClock();
  const docId = `${prefix}-build-scheduled.md`;
  const relPath = await downloaded(docId, '# One\n');
  const failing = new Set<string>();
  const first = await rigged(clock, failing, { buildIdentity: 'build-1' });
  failing.add(docId);
  await editLocally(first.coordinator, relPath, '# Two\n');
  expect(episodes(docId).at(-1)).toMatchObject({ lifecycle: 'scheduled', attempts: 1 });
  await first.coordinator.stop();

  clock.advance(RETRY_ESCALATION_MS + 60_000);
  failing.delete(docId);
  const upgraded = await rigged(clock, failing, { buildIdentity: 'build-2' });
  expect(episodes(docId)).toContainEqual(
    expect.objectContaining({ trigger: 'rearm:build-change', lifecycle: 'completed' }),
  );
  await pollUntil(() => getServerState(host(), docId)?.ytext.toString() === '# Two\n', 20_000);
  expect(upgraded.coordinator.stuckDocs()).toEqual([]);
}, 60_000);

test('a deletion still retrying when the app quits is still reported as not sent after a new build stops retrying it', async () => {
  const clock = new TestClock();
  const docId = `${prefix}-deleted-build.md`;
  const relPath = await downloaded(docId, '# One\n');
  const failing = new Set<string>();
  const first = await rigged(clock, failing, { buildIdentity: 'build-1' });
  expect(readFileSync(join(folder, relPath), 'utf8')).toBe('# One\n');

  failing.add(docId);
  unlinkSync(join(folder, relPath));
  await first.coordinator.handleBatch([
    { kind: 'unlink', relPath, absPath: join(folder, relPath) },
  ]);
  await time.idle(first.coordinator);
  expect(episodes(docId).at(-1)).toMatchObject({ lifecycle: 'scheduled', trigger: 'local-delete' });
  await first.coordinator.stop();

  const upgraded = await rigged(clock, failing, { buildIdentity: 'build-2' });
  expect(episodes(docId).at(-1)).toMatchObject({ trigger: 'rearm:build-change' });
  for (const backoff of [0, 2_000, 10_000, 30_000, 120_000, 300_000]) {
    clock.advance(backoff);
    await upgraded.coordinator.rescan();
    await time.idle(upgraded.coordinator);
  }
  expect(episodes(docId).at(-1)).toMatchObject({ lifecycle: 'exhausted' });

  expect(upgraded.coordinator.stuckDocs()).toEqual([
    expect.objectContaining({
      docName: docId,
      owner: 'system',
      recovery: expect.objectContaining({
        lifecycle: 'exhausted',
        localCopy: 'absent',
        unsentLocalChange: 'deletion',
      }),
    }),
  ]);
  expect(getServerState(host(), docId)?.ytext.toString()).toBe('# One\n');
}, 60_000);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'restoring folder permission reopens a permission hold without any change to the file',
  async () => {
    const clock = new TestClock();
    const dir = `${prefix}-locked`;
    const docId = `${dir}/note.md`;
    const relPath = await downloaded(docId, '# Before\n');
    const rig = await rigged(clock, new Set());
    expect(readFileSync(join(folder, relPath), 'utf8')).toBe('# Before\n');
    chmodSync(join(folder, dir), 0o555);
    try {
      const written = await agentWriteMdRequest(host(), {
        docName: docId,
        markdown: '# After\n',
        position: 'replace',
      });
      expect(written.ok).toBe(true);
      await written.body?.cancel();
      await pollUntil(async () => {
        await rig.coordinator.reconcileServerIndex();
        return rig.coordinator
          .stuckDocs()
          .some((entry) => entry.docName === docId && entry.reason === 'permission');
      }, 20_000);
      const held = rig.starts(docId);
      clock.advance(30_000);
      await rig.coordinator.reconcileServerIndex();
      expect(rig.starts(docId)).toBe(held);

      chmodSync(join(folder, dir), 0o755);
      clock.advance(30_000);
      await pollUntil(async () => {
        await rig.coordinator.reconcileServerIndex();
        return readFileSync(join(folder, relPath), 'utf8') === '# After\n';
      }, 20_000);
      expect(rig.coordinator.stuckDocs()).toEqual([]);
    } finally {
      chmodSync(join(folder, dir), 0o755);
    }
  },
  60_000,
);

function custodyWriter(): DatabaseSync {
  return new DatabaseSync(join(stateDir, 'custody.db'));
}

test('a damaged saved copy of a page with an unconfirmed push is kept byte for byte and the file keeps syncing from the Cloud copy and the local file', async () => {
  const clock = new TestClock();
  const docId = `${prefix}-damaged.md`;
  const relPath = await downloaded(docId, '# Saved\n');
  const first = await rigged(clock, new Set());
  await editLocally(first.coordinator, relPath, '# Saved\n\nlocal edit\n');
  await pollUntil(
    () => getServerState(host(), docId)?.ytext.toString() === '# Saved\n\nlocal edit\n',
    20_000,
  );
  await first.coordinator.stop();
  leavePushUnconfirmed(stateDir, prefix, relPath);
  const damaged = new Uint8Array([0, 255, 1, 254, 7]);
  const writer = custodyWriter();
  try {
    writer.prepare('UPDATE replica SET update_bytes = ? WHERE doc_id = ?').run(damaged, docId);
  } finally {
    writer.close();
  }

  const second = await rigged(clock, new Set());
  await editLocally(second.coordinator, relPath, '# Saved\n\nlocal edit\n\nafter damage\n');
  await pollUntil(
    () =>
      getServerState(host(), docId)?.ytext.toString() === '# Saved\n\nlocal edit\n\nafter damage\n',
    20_000,
  );
  const kept = inspect(
    "SELECT bytes FROM recovery_version WHERE doc_id = ? AND reason LIKE 'opaque-replica:%'",
    docId,
  ) as { bytes: Uint8Array }[];
  expect(kept.map((row) => [...new Uint8Array(row.bytes)])).toEqual([[...damaged]]);
  expect(second.coordinator.stuckDocs()).toEqual([]);
}, 60_000);

test('a damaged saved copy of a page with an unconfirmed push that cannot be kept is not replaced and the file stops with a visible failure', async () => {
  const clock = new TestClock();
  const docId = `${prefix}-unkept.md`;
  const relPath = await downloaded(docId, '# Saved\n');
  const first = await rigged(clock, new Set());
  await first.coordinator.stop();
  leavePushUnconfirmed(stateDir, prefix, relPath);
  const damaged = new Uint8Array([9, 9, 9]);
  const writer = custodyWriter();
  try {
    writer.prepare('UPDATE replica SET update_bytes = ? WHERE doc_id = ?').run(damaged, docId);
    writer.exec(
      "CREATE TRIGGER refuse_opaque BEFORE INSERT ON recovery_version WHEN NEW.reason LIKE 'opaque-replica:%' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
  } finally {
    writer.close();
  }

  const second = await rigged(clock, new Set());
  await editLocally(second.coordinator, relPath, '# Saved\n\nedit\n');
  expect(second.coordinator.stuckDocs()).toEqual([
    expect.objectContaining({ docName: docId, owner: 'system' }),
  ]);
  const replica = inspect('SELECT update_bytes FROM replica WHERE doc_id = ?', docId) as {
    update_bytes: Uint8Array;
  }[];
  expect(replica.map((row) => [...new Uint8Array(row.update_bytes)])).toEqual([[...damaged]]);
  expect(getServerState(host(), docId)?.ytext.toString()).toBe('# Saved\n');
}, 60_000);

test('a retry whose Cloud existence check never answers lets go of the shared queue within the recovery deadline', async () => {
  const clock = new TestClock();
  const held = `${prefix}-held.md`;
  const sibling = `${prefix}-sibling.md`;
  const heldPath = await downloaded(held, '# Held\n');
  const siblingPath = await downloaded(sibling, '# Sibling\n');
  const failing = new Set<string>();
  let hang = false;
  const rig = await rigged(clock, failing, {
    maxResidentBindings: 1,
    transport: {
      fetch: (input, init) => {
        const url = new URL(input);
        if (hang && url.pathname.endsWith('/documents/lookup') && url.search.includes(held)) {
          return new Promise<Response>((_, reject) => {
            const signal = init?.signal;
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        return fetch(input, init);
      },
    },
  });
  failing.add(held);
  await editLocally(rig.coordinator, heldPath, '# Held\n\nchanged\n');
  await editLocally(rig.coordinator, siblingPath, '# Sibling\n\nfirst\n');
  await pollUntil(
    () => getServerState(host(), sibling)?.ytext.toString() === '# Sibling\n\nfirst\n',
    20_000,
  );
  failing.delete(held);
  hang = true;
  clock.advance(2_000);
  const startedAt = performance.now();
  const edit = editLocally(rig.coordinator, siblingPath, '# Sibling\n\nsecond\n');
  await pollUntil(async () => {
    await rig.coordinator.reconcileServerIndex();
    return rig.coordinator
      .stuckDocs()
      .some((doc) => doc.docName === held && doc.reason === 'unreachable');
  }, 30_000);
  await edit;
  expect(performance.now() - startedAt).toBeLessThan(25_000);
  await pollUntil(
    () => getServerState(host(), sibling)?.ytext.toString() === '# Sibling\n\nsecond\n',
    20_000,
  );
  expect(rig.coordinator.stuckDocs()).toEqual([
    expect.objectContaining({ docName: held, reason: 'unreachable', owner: 'system' }),
  ]);
}, 60_000);

test('an upgraded incident with no recorded evidence learns the file first and reopens on a later edit', async () => {
  const clock = new TestClock();
  const docId = `${prefix}-legacy.md`;
  const relPath = await downloaded(docId, '# One\n');
  const failing = new Set<string>();
  const rig = await rigged(clock, failing);
  failing.add(docId);
  await editLocally(rig.coordinator, relPath, '# Two\n');
  await exhaust(rig, docId);
  const writer = custodyWriter();
  try {
    writer
      .prepare(
        `UPDATE recovery_episode SET origin = 'legacy-system', started_at = ?,
          evidence = json_set(evidence, '$.local', json('{"kind":"unknown"}'), '$.cloudRevision', NULL)
          WHERE doc_id = ? AND lifecycle = 'exhausted'`,
      )
      .run(Date.now() + 3_600_000, docId);
  } finally {
    writer.close();
  }
  const stopped = rig.starts(docId);

  await editLocally(rig.coordinator, relPath, '# Two\n');
  expect(rig.starts(docId)).toBe(stopped);
  const learned = inspect(
    "SELECT json_extract(evidence, '$.local.kind') AS kind FROM recovery_episode WHERE doc_id = ? AND lifecycle = 'exhausted'",
    docId,
  );
  expect(learned).toEqual([{ kind: 'present' }]);

  failing.delete(docId);
  await editLocally(rig.coordinator, relPath, '# Three\n');
  expect(rig.starts(docId)).toBe(stopped + 1);
  await pollUntil(() => getServerState(host(), docId)?.ytext.toString() === '# Three\n', 20_000);
}, 60_000);

test.each(['connection refused', 'rate limited'] as const)(
  'a new file whose creation the Cloud never processed (%s) retries on its budget instead of holding as an interrupted creation',
  async (failure) => {
    const clock = new TestClock();
    const docId = `${prefix}-unsent-${failure.replace(' ', '-')}.md`;
    const relPath = docId;
    let refuse = true;
    const rig = await start(clock, new Set(), {
      transport: {
        fetch: async (input, init) => {
          if (refuse && new URL(input).pathname === '/api/create-page') {
            if (failure === 'rate limited') return new Response('slow down', { status: 429 });
            throw new TypeError('fetch failed', {
              cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
            });
          }
          return fetch(input, init);
        },
      },
    });
    writeFileSync(join(folder, relPath), '# Unsent\n');
    await rig.coordinator.handleBatch([
      { kind: 'add', relPath, absPath: join(folder, relPath), content: '# Unsent\n' },
    ]);
    expect(rig.coordinator.stuckDocs()).toEqual([
      expect.objectContaining({
        docName: docId,
        owner: 'system',
        recovery: expect.objectContaining({ lifecycle: 'scheduled', identityUncertain: false }),
      }),
    ]);

    refuse = false;
    clock.advance(2_000);
    await rig.coordinator.reconcileServerIndex();
    await pollUntil(() => getServerState(host(), docId)?.ytext.toString() === '# Unsent\n', 20_000);
    await pollUntil(() => rig.coordinator.stuckDocs().length === 0, 20_000);
  },
  60_000,
);

test('a disk-full failure during an admitted edit pauses the folder without a per-file incident', async () => {
  const clock = new TestClock();
  const docId = `${prefix}-full.md`;
  const relPath = await downloaded(docId, '# One\n');
  let full = false;
  const rig = await start(clock, new Set(), {
    operationCheckpoint: async (checkpoint, operation: RecoveryOperation) => {
      if (checkpoint !== 'after-admission' || operation.docId !== docId || !full) return;
      full = false;
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    },
  });
  full = true;
  await editLocally(rig.coordinator, relPath, '# Two\n');
  expect(rig.coordinator.stuckDocs()).toEqual([]);
  expect(episodes(docId).at(-1)).toMatchObject({ lifecycle: 'completed', outcome: 'prerequisite' });
  expect(events.some((event) => event.kind === 'error')).toBe(true);
}, 60_000);

test('a disk-full failure whose receipt cannot be closed still lets a later edit sync once the disk has room', async () => {
  const clock = new TestClock();
  const docId = `${prefix}-unclosed.md`;
  const relPath = await downloaded(docId, '# One\n');
  let full = false;
  const rig = await start(clock, new Set(), {
    operationCheckpoint: async (checkpoint, operation: RecoveryOperation) => {
      if (checkpoint !== 'after-admission' || operation.docId !== docId || !full) return;
      full = false;
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    },
  });
  const custody = new DatabaseSync(join(stateDir, 'custody.db'));
  try {
    custody.exec('PRAGMA busy_timeout = 5000');
    custody.exec(`CREATE TRIGGER refuse_close BEFORE UPDATE OF completed_at ON recovery_operation
      WHEN NEW.doc_id = '${docId}' AND NEW.completed_at IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
    full = true;
    await editLocally(rig.coordinator, relPath, '# Two\n');
    expect(episodes(docId).at(-1)).toMatchObject({ lifecycle: 'running' });
    custody.exec('DROP TRIGGER refuse_close');
  } finally {
    custody.close();
  }

  await editLocally(rig.coordinator, relPath, '# Three\n');
  await rig.coordinator.rescan();
  await pollUntil(
    () =>
      getServerState(host(), docId)?.ytext.toString() === '# Three\n' &&
      episodes(docId).every((episode) => episode.lifecycle === 'completed'),
    20_000,
  );
  expect(episodes(docId)).toContainEqual(
    expect.objectContaining({ lifecycle: 'completed', outcome: 'prerequisite' }),
  );
  expect(episodes(docId).filter((episode) => episode.lifecycle !== 'completed')).toEqual([]);
  expect(rig.coordinator.stuckDocs()).toEqual([]);
}, 60_000);

test('a receipt that could not be closed and is then settled by a later failure still lets the file sync', async () => {
  const clock = new TestClock();
  const docId = `${prefix}-taken.md`;
  const relPath = await downloaded(docId, '# One\n');
  let full = false;
  let unreadable = false;
  const rig = await start(clock, new Set(), {
    operationCheckpoint: async (checkpoint, operation: RecoveryOperation) => {
      if (checkpoint !== 'after-admission' || operation.docId !== docId || !full) return;
      full = false;
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    },
    failureInjector: (site, context) => {
      if (site !== 'inventory' || context.relPath !== relPath || !unreadable) return null;
      unreadable = false;
      return new Error('the file could not be read');
    },
  });
  const custody = new DatabaseSync(join(stateDir, 'custody.db'));
  try {
    custody.exec('PRAGMA busy_timeout = 5000');
    custody.exec(`CREATE TRIGGER refuse_close BEFORE UPDATE OF completed_at ON recovery_operation
      WHEN NEW.doc_id = '${docId}' AND NEW.completed_at IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
    full = true;
    await editLocally(rig.coordinator, relPath, '# Two\n');
    expect(episodes(docId).at(-1)).toMatchObject({ lifecycle: 'running' });
    custody.exec('DROP TRIGGER refuse_close');
  } finally {
    custody.close();
  }
  unreadable = true;
  await rig.coordinator.rescan();
  await pollUntil(
    () => rig.coordinator.stuckDocs().some((entry) => entry.docName === docId),
    20_000,
  );

  await editLocally(rig.coordinator, relPath, '# Three\n');
  await pollUntil(async () => {
    clock.advance(60_000);
    await rig.coordinator.reconcileServerIndex();
    return getServerState(host(), docId)?.ytext.toString() === '# Three\n';
  }, 30_000);
  expect(episodes(docId).filter((episode) => episode.lifecycle !== 'completed')).toEqual([]);
}, 60_000);

test.each([
  ['storage_full', 'project-storage-full'],
  ['storage_limit_reached', 'page-storage-limit'],
  ['permission_changed', 'lost-access'],
] as const)(
  'a page create held for a %s refusal clears once its file is gone',
  async (refusal, reason) => {
    const clock = new TestClock();
    const relPath = `${prefix}-full.md`;
    let refuse = true;
    const rig = await start(clock, new Set(), {
      failureInjector: (site, context) => {
        if (site !== 'batch-op' || context.relPath !== relPath || !refuse) return null;
        refuse = false;
        return new FolderSyncCreateRefusedError(relPath, refusal);
      },
    });
    writeFileSync(join(folder, relPath), '# Full\n');
    await rig.coordinator.handleBatch([
      { kind: 'add', relPath, absPath: join(folder, relPath), content: '# Full\n' },
    ]);
    expect(rig.coordinator.stuckDocs()).toEqual([
      expect.objectContaining({ relPath, reason, owner: 'user' }),
    ]);

    unlinkSync(join(folder, relPath));
    await rig.coordinator.rescan();
    await pollUntil(() => rig.coordinator.stuckDocs().length === 0, 20_000);
  },
  60_000,
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a manual retry after the person fixes a permission hold runs at once and syncs',
  async () => {
    const clock = new TestClock();
    const dir = `${prefix}-manual`;
    const docId = `${dir}/note.md`;
    const relPath = await downloaded(docId, '# Before\n');
    const rig = await rigged(clock, new Set());
    chmodSync(join(folder, dir), 0o555);
    try {
      const written = await agentWriteMdRequest(host(), {
        docName: docId,
        markdown: '# After\n',
        position: 'replace',
      });
      expect(written.ok).toBe(true);
      await written.body?.cancel();
      await pollUntil(async () => {
        await rig.coordinator.reconcileServerIndex();
        return rig.coordinator
          .stuckDocs()
          .some((entry) => entry.docName === docId && entry.reason === 'permission');
      }, 20_000);

      chmodSync(join(folder, dir), 0o755);
      expect(await rig.coordinator.retryDoc(docId)).toEqual({ ok: true });
      await pollUntil(() => readFileSync(join(folder, relPath), 'utf8') === '# After\n', 20_000);
      expect(rig.coordinator.stuckDocs()).toEqual([]);
    } finally {
      chmodSync(join(folder, dir), 0o755);
    }
  },
  60_000,
);
