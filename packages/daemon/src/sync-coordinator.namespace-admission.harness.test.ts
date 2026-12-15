import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import {
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import type { DaemonEvent } from './events.ts';
import type { FolderEvent } from './folder-watcher.ts';
import {
  listCloudDocNames,
  seedCloudDocument,
  watcherNotifications,
} from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { readServerText } from './public-api.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;
beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
});

async function rig() {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-namespace-admission-folder-')));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-namespace-admission-state-')));
  const docName = `namespace-admission-${crypto.randomUUID()}`;
  const relPath = `${docName}.md`;
  const path = join(folder, relPath);
  const base = '# Accounted cloud version\n';
  const key = { workspaceId: docName, docId: docName };
  const events: DaemonEvent[] = [];
  let initial = Promise.withResolvers<void>();
  const retired = new Set<SyncCoordinator>();
  const notifications = watcherNotifications(folder);
  const waiting: Array<{
    predicate: (event: FolderEvent) => boolean;
    resolve: (event: FolderEvent) => void;
  }> = [];
  let holding = false;
  let announced = false;
  let coordinator: SyncCoordinator | undefined;
  const original = SyncCoordinator.prototype.handleBatch;
  const spy = vi.spyOn(SyncCoordinator.prototype, 'handleBatch').mockImplementation(function (
    this: SyncCoordinator,
    batch,
  ) {
    if (retired.has(this)) return original.call(this, batch);
    if (holding) {
      for (const event of batch) {
        if (event.relPath !== relPath) continue;
        for (const waiter of waiting) {
          if (waiter.predicate(event)) waiter.resolve(event);
        }
      }
      return Promise.resolve();
    }
    const result = original.call(this, batch);
    if (batch.some((event) => 'content' in event && event.content === base)) {
      const observed = initial;
      void result.then(() => observed.resolve());
    }
    return result;
  });
  onTestFinished(async () => {
    spy.mockRestore();
    notifications.restore();
    await coordinator?.stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  await seedCloudDocument(server, docName, base);
  const start = () =>
    SyncCoordinator.start({
      folderSync: 'legacy-local',
      folder,
      stateDir,
      workspaceId: docName,
      serverUrl: server.baseUrl,
      changeDriven: false,
      docFilter: (name) => name.startsWith(docName),
      logger: createDaemonLogger('namespace-admission-test', { level: 'silent' }),
      onEvent: (event) => {
        events.push(event);
        if (event.kind === 'materialized' && event.docName === docName && !announced) {
          announced = true;
          notifications.notify('add', path);
        }
      },
    });
  coordinator = await start();
  await coordinator.initialScanSettled;
  await coordinator.bindExisting(docName, relPath);
  await initial.promise;
  retired.add(coordinator);
  await coordinator.stop();
  coordinator = undefined;
  const settled = lstatSync(path, { bigint: true });
  initial = Promise.withResolvers<void>();
  coordinator = await start();
  await coordinator.initialScanSettled;
  await coordinator.bindExisting(docName, relPath);
  notifications.notify('change', path);
  await initial.promise;
  const recovered = lstatSync(path, { bigint: true });
  expect([recovered.dev, recovered.ino, recovered.mtimeNs, recovered.ctimeNs]).toEqual([
    settled.dev,
    settled.ino,
    settled.mtimeNs,
    settled.ctimeNs,
  ]);
  expect(readFileSync(path, 'utf8')).toBe(base);
  const active = coordinator;
  holding = true;
  const waitFor = (predicate: (event: FolderEvent) => boolean): Promise<FolderEvent> =>
    new Promise((resolve) => waiting.push({ predicate, resolve }));
  const store = () => CustodyStore.open(join(stateDir, 'custody.db'));
  const quiesce = async () => {
    let last = -1;
    await pollUntil(
      () => {
        const detail = active.settlingDetail();
        const stable = detail.generation === last && detail.pendingRelevance === 0;
        last = detail.generation;
        return stable;
      },
      15_000,
      250,
    );
    await active.settled;
  };
  return {
    quiesce,
    base,
    stateDir,
    events,
    path,
    docName,
    key,
    coordinator: active,
    store,
    async waitForCloud(content: string) {
      expect(server.readLineage(docName)?.docId).toBeDefined();
      const state = getServerState(server, docName);
      if (state === null) {
        console.error(
          JSON.stringify({
            event: 'namespace-admission-missing-resident',
            phase: 'waitForCloud',
            docName,
            residentBindingCount: active.residentBindingCount,
            stuckDocs: active.stuckDocs(),
            events,
            residentDocNames: [...server.hocuspocus.documents.keys()].filter((name) =>
              name.startsWith(docName),
            ),
          }),
        );
      }
      assert(state !== null, 'Expected an admitted cloud document to be bound');
      const arrived = Promise.withResolvers<void>();
      let watching = true;
      const stopWatching = () => {
        if (!watching) return;
        watching = false;
        state.ytext.unobserve(observed);
      };
      const observed = () => {
        if (state.ytext.toString() !== content) return;
        stopWatching();
        arrived.resolve();
      };
      state.ytext.observe(observed);
      onTestFinished(stopWatching);
      observed();
      await arrived.promise;
      expect(await readServerText(server.baseUrl, relPath)).toBe(content);
      const custody = store();
      try {
        expect(custody.readMapping(key)).toMatchObject({ relPath });
        expect(custody.readBase(key)?.baseBytes).toEqual(new TextEncoder().encode(content));
      } finally {
        custody.close();
      }
      expect(active.residentBindingCount).toBe(1);
    },
    async capture(content: string, kind: 'add' | 'change' = 'change') {
      const sampled = lstatSync(path, { bigint: true });
      const next = waitFor((event) => {
        if (event.kind !== kind || event.content !== content) return false;
        const file = event.observation?.local.file;
        return (
          file?.fileIdentity === `${sampled.dev}:${sampled.ino}` &&
          file.mtimeNs === sampled.mtimeNs.toString() &&
          file.ctimeNs === sampled.ctimeNs.toString()
        );
      });
      notifications.notify(kind, path);
      const event = await next;
      if (event.kind !== 'add' && event.kind !== 'change')
        throw new Error('Expected content observation');
      expect(event.observation).toBeDefined();
      return event;
    },
    async unlink() {
      const next = waitFor((event) => event.kind === 'unlink');
      unlinkSync(path);
      return next;
    },
    async deliver(batch: FolderEvent[]) {
      await original.call(
        active,
        batch.map((event) => ({ ...event, signals: undefined })),
      );
      await quiesce();
    },
    async listed() {
      return (await listCloudDocNames(server.baseUrl)).includes(docName);
    },
  };
}

test('a deletion admitted before a genuine captured save keeps the later conflict and cloud version', async () => {
  const r = await rig();
  const local = '# Genuine captured save\n';
  writeFileSync(r.path, local);
  const saved = await r.capture(local);
  expect(saved.observation?.accounted).toBe(false);
  const removed = await r.unlink();
  expect(existsSync(r.path)).toBe(false);
  expect(getServerState(server, r.docName)?.ytext.toString()).toBe(r.base);
  await r.deliver([removed, saved]);
  const visible = await r.coordinator.conflictContent(r.docName);
  const custody = r.store();
  try {
    expect(custody.readConflicts(r.key)).toContainEqual(expect.objectContaining({ ours: local }));
    expect(custody.readMapping(r.key)).not.toBeNull();
    expect(
      visible,
      JSON.stringify({ stuck: r.coordinator.stuckDocs(), conflicts: custody.readConflicts(r.key) }),
    ).toMatchObject({ ours: local, theirs: r.base });
  } finally {
    custody.close();
  }
  expect(await r.listed()).toBe(true);
  expect(r.coordinator.residentBindingCount).toBe(1);
});

test('applying the displayed captured version restores it after its file was removed', async () => {
  const r = await rig();
  const local = '# Genuine captured save\n';
  writeFileSync(r.path, local);
  const saved = await r.capture(local);
  expect(saved.observation?.accounted).toBe(false);
  const removed = await r.unlink();
  await r.deliver([removed, saved]);
  const shown = await r.coordinator.conflictContent(r.docName);
  assert(shown !== null, 'Expected the captured version to be visible');
  expect(shown).toMatchObject({ ours: local, theirs: r.base, shape: 'both-modified' });
  expect(
    await r.coordinator.resolveDoc(
      r.docName,
      { strategy: 'content', content: shown.ours },
      shown.revision,
    ),
  ).toEqual({ ok: true });
  expect(readFileSync(r.path, 'utf8')).toBe(local);
  await r.waitForCloud(local);
  const copies = readdirSync(join(r.stateDir, 'trash'), { recursive: true, withFileTypes: true });
  expect(
    copies.some(
      (copy) => copy.isFile() && readFileSync(join(copy.parentPath, copy.name), 'utf8') === r.base,
    ),
  ).toBe(true);
  expect(await r.coordinator.conflictContent(r.docName)).toBeNull();
  expect(r.coordinator.stuckDocs()).toEqual([]);
});

test('a delayed acknowledged observation does not recreate a deleted document', async () => {
  const r = await rig();
  const own = await r.capture(r.base);
  expect(own.observation?.accounted).toBe(true);
  const removed = await r.unlink();
  await r.deliver([removed]);
  expect(await r.listed()).toBe(false);
  const custody = r.store();
  try {
    expect(custody.readMapping(r.key)).toBeNull();
  } finally {
    custody.close();
  }
  await r.deliver([own]);
  const retired = r.store();
  try {
    expect(retired.readMapping(r.key)).toBeNull();
  } finally {
    retired.close();
  }
  expect(await r.listed()).toBe(false);
  expect(existsSync(r.path)).toBe(false);
});

test.each(['same bytes', 'different bytes'])(
  'a genuine recreation after deletion reaches the cloud with %s',
  async (version) => {
    const r = await rig();
    const removed = await r.unlink();
    await r.deliver([removed]);
    expect(await r.listed()).toBe(false);
    const content = version === 'same bytes' ? r.base : '# Genuine recreated version\n';
    writeFileSync(r.path, content);
    const recreated = await r.capture(content, 'add');
    expect(recreated.observation?.accounted).toBe(false);
    await r.deliver([recreated]);
    await r.waitForCloud(content);
    expect(getServerState(server, r.docName)?.ytext.toString()).toBe(content);
    expect(readFileSync(r.path, 'utf8')).toBe(content);
    expect(r.coordinator.stuckDocs()).toEqual([]);
  },
);

test('a mapped own observation still admits a newer live save', async () => {
  const r = await rig();
  const own = await r.capture(r.base);
  expect(own.observation?.accounted).toBe(true);
  const current = '# New live save after the own observation\n';
  writeFileSync(r.path, current);
  await r.deliver([own]);
  await r.waitForCloud(current);
  expect(getServerState(server, r.docName)?.ytext.toString()).toBe(current);
  expect(readFileSync(r.path, 'utf8')).toBe(current);
  expect(r.coordinator.stuckDocs()).toEqual([]);
});

test.each(['same bytes', 'different bytes'])(
  'a retired own observation admits a genuine live recreation with %s',
  async (version) => {
    const r = await rig();
    const own = await r.capture(r.base);
    expect(own.observation?.accounted).toBe(true);
    const removed = await r.unlink();
    await r.deliver([removed]);
    expect(await r.listed()).toBe(false);
    const retired = r.store();
    try {
      expect(retired.readMapping(r.key)).toBeNull();
    } finally {
      retired.close();
    }
    const content = version === 'same bytes' ? r.base : '# Live recreation after retirement\n';
    writeFileSync(r.path, content);
    await r.deliver([own]);
    await r.waitForCloud(content);
    expect(getServerState(server, r.docName)?.ytext.toString()).toBe(content);
    expect(readFileSync(r.path, 'utf8')).toBe(content);
    expect(r.coordinator.stuckDocs()).toEqual([]);
  },
);
