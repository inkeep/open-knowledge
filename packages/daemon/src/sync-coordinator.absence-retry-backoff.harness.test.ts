import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import {
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import * as docTargets from './doc-target.ts';
import type { DaemonEvent } from './events.ts';
import { seedCloudDocument, settleFolder } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { encodePublicationAbsence, PUBLICATION_ABSENCE_OP_ID } from './publication-absence.ts';
import type { RetryEscalation } from './stuck-registry.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;
beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
});

async function startOverUnreadableAbsence(
  retryBackoffMs: readonly number[],
  retryEscalation?: RetryEscalation,
) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-absence-backoff-folder-')));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-absence-backoff-state-')));
  const workspaceId = `absence-backoff-${crypto.randomUUID()}`;
  const docId = `${workspaceId}-unreadable`;
  const dbPath = join(stateDir, 'custody.db');
  const events: DaemonEvent[] = [];
  let coordinator: SyncCoordinator | undefined;
  onTestFinished(async () => {
    await coordinator?.stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  CustodyStore.open(dbPath).close();
  const raw = new DatabaseSync(dbPath);
  try {
    raw
      .prepare(
        'INSERT INTO pending_op (workspace_id, doc_id, op_id, seq, payload) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        workspaceId,
        docId,
        PUBLICATION_ABSENCE_OP_ID,
        1,
        new TextEncoder().encode('{"version":0}'),
      );
  } finally {
    raw.close();
  }
  coordinator = await SyncCoordinator.start({
    folderSync: 'legacy-local',
    folder,
    stateDir,
    workspaceId,
    serverUrl: server.baseUrl,
    changeDriven: false,
    retryBackoffMs,
    ...(retryEscalation !== undefined && { retryEscalation }),
    docFilter: (name) => name.startsWith(workspaceId),
    logger: createDaemonLogger('absence-backoff-test', { level: 'silent' }),
    onEvent: (event) => events.push(event),
  });
  await coordinator.initialScanSettled;
  const stuckEvents = () =>
    events.filter((event) => event.kind === 'doc-stuck' && event.docName === docId).length;
  const attempts = () =>
    coordinator?.stuckDocs().find((doc) => doc.docName === docId)?.attempts ?? null;
  return { coordinator, docId, stuckEvents, attempts };
}

test('a failing absence service waits for its stuck entry to come due before retrying', async () => {
  const { coordinator, stuckEvents, attempts } = await startOverUnreadableAbsence([3_600_000]);
  const attemptsBefore = attempts();
  const eventsBefore = stuckEvents();
  expect(attemptsBefore).not.toBeNull();
  for (let pass = 0; pass < 3; pass++) await coordinator.rescan();
  expect(attempts()).toBe(attemptsBefore);
  expect(stuckEvents()).toBe(eventsBefore);
});

test('a failing absence service escalated to the user is not retried by maintenance', async () => {
  const { coordinator, stuckEvents, attempts } = await startOverUnreadableAbsence([0], {
    attempts: 1,
    ms: 3_600_000,
  });
  const attemptsBefore = attempts();
  const eventsBefore = stuckEvents();
  expect(attemptsBefore).not.toBeNull();
  for (let pass = 0; pass < 3; pass++) await coordinator.rescan();
  expect(attempts()).toBe(attemptsBefore);
  expect(stuckEvents()).toBe(eventsBefore);
});

test('a failing absence service retries once its stuck entry is due', async () => {
  const { coordinator, stuckEvents } = await startOverUnreadableAbsence([0]);
  const eventsBefore = stuckEvents();
  await coordinator.rescan();
  expect(stuckEvents()).toBeGreaterThan(eventsBefore);
});

async function startOverBoundAbsence(
  payload: (relPath: string) => Uint8Array,
  beforeRestart: (target: string) => void,
  watchFolder?: boolean,
) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-absence-bound-folder-')));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-absence-bound-state-')));
  const docName = `absence-bound-${crypto.randomUUID()}`;
  const relPath = `${docName}.md`;
  const target = join(folder, relPath);
  const base = '# Absence\n\nThe base paragraph.\n';
  let coordinator: SyncCoordinator | undefined;
  onTestFinished(async () => {
    await coordinator?.stop();
    if (existsSync(target)) chmodSync(target, 0o644);
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  const start = () =>
    SyncCoordinator.start({
      folderSync: 'legacy-local',
      folder,
      stateDir,
      workspaceId: docName,
      serverUrl: server.baseUrl,
      changeDriven: false,
      ...(watchFolder === undefined ? {} : { watchFolder }),
      retryBackoffMs: [3_600_000],
      docFilter: (name) => name.startsWith(docName),
      logger: createDaemonLogger('absence-bound-test', { level: 'silent' }),
    });
  await seedCloudDocument(server, docName, base);
  coordinator = await start();
  await coordinator.initialScanSettled;
  await coordinator.bindExisting(docName, relPath);
  await coordinator.stop();
  const raw = new DatabaseSync(join(stateDir, 'custody.db'));
  try {
    raw
      .prepare(
        'INSERT INTO pending_op (workspace_id, doc_id, op_id, seq, payload) VALUES (?, ?, ?, ?, ?)',
      )
      .run(docName, docName, PUBLICATION_ABSENCE_OP_ID, 1, payload(relPath));
  } finally {
    raw.close();
  }
  beforeRestart(target);
  coordinator = await start();
  await coordinator.initialScanSettled;
  const row = () => coordinator?.stuckDocs().find((doc) => doc.docName === docName) ?? null;
  return { coordinator, docName, relPath, target, base, row, dbPath: join(stateDir, 'custody.db') };
}

test('a save at the path of an absence the user must fix is serviced without waiting for Retry', async () => {
  const { coordinator, docName, relPath, target, base, row } = await startOverBoundAbsence(
    (path) => encodePublicationAbsence({ publicationId: crypto.randomUUID(), relPath: path }),
    (path) => chmodSync(path, 0o000),
  );
  expect(row()).toMatchObject({ owner: 'user' });
  const saved = base.replace('base paragraph', 'saved paragraph');

  chmodSync(target, 0o644);
  writeFileSync(target, saved);
  await coordinator.handleBatch([{ kind: 'change', relPath, absPath: target, content: saved }]);
  await settleFolder(coordinator);

  expect(row()).toBeNull();
  const state = getServerState(server, docName);
  if (state === null) throw new Error('Missing real server state');
  const received = Promise.withResolvers<void>();
  const observe = () => {
    if (state.ytext.toString() === saved) received.resolve();
  };
  state.ytext.observe(observe);
  try {
    observe();
    await received.promise;
  } finally {
    state.ytext.unobserve(observe);
  }
});

test('a manual retry after the user restores a permission on an unchanged file ends the row and keeps the cloud text', async () => {
  const { coordinator, docName, target, base, row } = await startOverBoundAbsence(
    (path) => encodePublicationAbsence({ publicationId: crypto.randomUUID(), relPath: path }),
    (path) => chmodSync(path, 0o000),
    false,
  );
  expect(row()).toMatchObject({ owner: 'user', reason: 'permission' });

  chmodSync(target, 0o644);
  await settleFolder(coordinator);
  expect(coordinator.safetyStatus().phase).toBe('ready');
  expect(await coordinator.retryDoc(docName)).toEqual({ ok: true });
  await settleFolder(coordinator);

  expect(row()).toBeNull();
  expect(readFileSync(target, 'utf-8')).toBe(base);
  const state = getServerState(server, docName);
  if (state === null) throw new Error('Missing real server state');
  expect(state.ytext.toString()).toBe(base);
});

test('a manual retry over a saved file services a failing absence once', async () => {
  const { coordinator, docName, row } = await startOverBoundAbsence(
    () => new TextEncoder().encode('{"version":0}'),
    (path) => writeFileSync(path, '# Absence\n\nA paragraph saved while stopped.\n'),
  );
  expect(row()).not.toBeNull();
  expect(await coordinator.retryDoc(docName)).toEqual({ ok: true });
  await settleFolder(coordinator);
  expect(row()?.attempts).toBe(1);
});

test('a manual retry services a pending absence without waiting for the schedule', async () => {
  const { coordinator, docId, attempts } = await startOverUnreadableAbsence([3_600_000]);
  expect(attempts()).not.toBeNull();
  expect(await coordinator.retryDoc(docId)).toEqual({ ok: true });
  expect(attempts()).toBe(1);
});

test.each(['EACCES', 'EPERM'] as const)(
  'Retry clears an old %s absence failure after admission recovers and keeps a fresh failure',
  async (code) => {
    const locate = docTargets.locateDocTarget;
    const failure = Object.assign(new Error('per-file permission was refused'), { code });
    let denied = true;
    let failService = false;
    let retryReads = 0;
    let blockedPath = '';
    const spy = vi.spyOn(docTargets, 'locateDocTarget').mockImplementation(async (...args) => {
      if (args[1] === blockedPath && (denied || (failService && ++retryReads === 2)))
        return { kind: 'undetermined', cause: failure };
      return locate(...args);
    });
    try {
      const { coordinator, docName, target, base, row } = await startOverBoundAbsence(
        (path) => encodePublicationAbsence({ publicationId: crypto.randomUUID(), relPath: path }),
        (path) => {
          blockedPath = basename(path);
          const bytes = readFileSync(path);
          rmSync(path);
          writeFileSync(path, bytes);
        },
      );
      expect(row()).toMatchObject({ owner: 'user', reason: 'permission' });
      expect(coordinator.safetyStatus().holds).toEqual([]);
      denied = false;
      failService = true;
      expect(await coordinator.retryDoc(docName)).toEqual({ ok: true });
      expect(retryReads).toBe(2);
      expect(row()).toMatchObject({ owner: 'user', reason: 'permission' });
      failService = false;
      expect(await coordinator.retryDoc(docName)).toEqual({ ok: true });
      await settleFolder(coordinator);
      expect(row()).toBeNull();
      expect(readFileSync(target, 'utf8')).toBe(base);
      expect(getServerState(server, docName)?.ytext.toString()).toBe(base);
    } finally {
      spy.mockRestore();
    }
  },
);

test('Retry waits out new intake that closes admission before its absence service, then recovers', async () => {
  const { coordinator, docName, relPath, target, base, row, dbPath } = await startOverBoundAbsence(
    (path) => encodePublicationAbsence({ publicationId: crypto.randomUUID(), relPath: path }),
    (path) => chmodSync(path, 0o000),
    false,
  );
  const journal = new DatabaseSync(dbPath, { readOnly: true });
  onTestFinished(() => journal.close());
  const hasAbsence = () =>
    journal
      .prepare('SELECT 1 FROM pending_op WHERE workspace_id = ? AND doc_id = ? AND op_id = ?')
      .get(docName, docName, PUBLICATION_ABSENCE_OP_ID) !== undefined;
  expect(row()).toMatchObject({ owner: 'user', reason: 'permission' });
  expect(hasAbsence()).toBe(true);
  chmodSync(target, 0o644);
  await settleFolder(coordinator);
  expect(coordinator.safetyStatus().phase).toBe('ready');
  const locate = docTargets.locateDocTarget;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;
  let notification: Promise<void> | undefined;
  const spy = vi.spyOn(docTargets, 'locateDocTarget').mockImplementation(async (...args) => {
    const result = await locate(...args);
    if (!held && args[1] === relPath) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return result;
  });
  try {
    const retry = coordinator.retryDoc(docName);
    await entered.promise;
    notification = coordinator.handleBatch([
      { kind: 'change', relPath, absPath: target, content: base },
    ]);
    expect(coordinator.safetyStatus().phase).toBe('settling');
    const atSettle = coordinator.settled.then(() => ({ absence: hasAbsence(), row: row() }));
    release.resolve();
    expect(await retry).toEqual({ ok: true });
    expect(await atSettle).toMatchObject({
      absence: true,
      row: { owner: 'user', reason: 'permission' },
    });
    await notification;
    await settleFolder(coordinator);
    expect(row()).toBeNull();
    expect(hasAbsence()).toBe(false);
    expect(readFileSync(target, 'utf8')).toBe(base);
    expect(getServerState(server, docName)?.ytext.toString()).toBe(base);
  } finally {
    release.resolve();
    await notification;
    spy.mockRestore();
  }
});
