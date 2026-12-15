import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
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
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { derivePhase } from './bindings/folder-bindings.ts';
import { CustodyStore } from './custody-store.ts';
import type { DaemonEvent } from './events.ts';
import { listCloudDocNames, seedCloudDocument } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { daemonFsAdapter } from './materializer.ts';
import { publicationArtifactPrefix } from './publication-artifact.test-helper.ts';
import { type StuckMark, StuckRegistry } from './stuck-registry.ts';
import { SyncCoordinator, type SyncCoordinatorConfig } from './sync-coordinator.ts';

let server: TestServer;
const silent = createDaemonLogger('excluded-stuck-test', { level: 'silent' });
const baseline = '# Shared\n\nSYNTHETIC-SHARED-BASELINE\n';
const privateText = '# Private\n\nSYNTHETIC-EXCLUDED-LOCAL-CONTENT\n';
const controlText = '# Control\n\nSYNTHETIC-ADMITTED-REPAIR\n';

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function fixture() {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'excluded-stuck-folder-')));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'excluded-stuck-state-')));
  const prefix = `excluded-stuck-${randomUUID()}`;
  const workspaceId = `ws-${prefix}`;
  const docName = `${prefix}-private`;
  const controlName = `${prefix}-control`;
  const relPath = `${docName}.md`;
  const key = { workspaceId, docId: docName };
  const coordinators: SyncCoordinator[] = [];
  const events: DaemonEvent[] = [];

  onTestFinished(async () => {
    for (const coordinator of coordinators) await coordinator.stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  function withCustody<T>(read: (store: CustodyStore) => T): T {
    const store = CustodyStore.open(join(stateDir, 'custody.db'), { logger: silent });
    try {
      return read(store);
    } finally {
      store.close();
    }
  }

  function custodySnapshot() {
    return withCustody((store) => ({
      mapping: store.readMapping(key),
      replica: store.readReplica(key),
      base: store.readBase(key),
      pending: store.readPendingOps(key),
      publication: store.readPublication(key),
      absence: store.readPublicationAbsence(key),
      conflicts: store.readConflicts(key, true),
      quarantine: store.readQuarantine(key),
    }));
  }

  function mark(input: Pick<StuckMark, 'reason' | 'owner' | 'shape'>) {
    return withCustody((store) =>
      new StuckRegistry({
        custody: store,
        workspaceId,
        emit: () => {},
        reachable: () => true,
        random: () => 0.5,
        backoffMs: [0],
      }).mark({ docId: docName, relPath, ...input }),
    );
  }

  async function start(options: Pick<SyncCoordinatorConfig, 'transport' | 'failureInjector'> = {}) {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      ...options,
      changeDriven: false,
      watchFolder: false,
      folder,
      stateDir,
      workspaceId,
      serverUrl: server.baseUrl,
      docFilter: (name) => name.startsWith(prefix),
      logger: silent,
      holdbackMs: 600_000,
      reconcileIntervalMs: 600_000,
      inventoryIntervalMs: 600_000,
      syncTimeoutMs: 15_000,
      onEvent: (event) => events.push(event),
    });
    coordinators.push(coordinator);
    await coordinator.initialScanSettled;
    await coordinator.reconcileServerIndex();
    return coordinator;
  }

  return {
    folder,
    docName,
    controlName,
    relPath,
    key,
    events,
    withCustody,
    custodySnapshot,
    mark,
    start,
  };
}

test('restart retires a status-only incident excluded by .gitignore without publishing its file', async () => {
  const rig = fixture();
  writeFileSync(join(rig.folder, rig.relPath), privateText);
  writeFileSync(join(rig.folder, '.gitignore'), `${rig.relPath}\n`);
  const incident = rig.mark({ reason: 'cloud-rejected', owner: 'system' });
  expect(rig.withCustody((store) => store.readDocStatus(rig.key))).toMatchObject({
    incidentId: incident.incidentId,
  });
  const emptyCustody = {
    mapping: null,
    replica: null,
    base: null,
    pending: [],
    publication: null,
    absence: null,
    conflicts: [],
    quarantine: null,
  };
  expect(rig.custodySnapshot()).toEqual(emptyCustody);
  await seedCloudDocument(server, rig.controlName, baseline);

  const coordinator = await rig.start();
  expect(readFileSync(join(rig.folder, `${rig.controlName}.md`), 'utf8')).toBe(baseline);
  expect.soft(coordinator.stuckDocs()).toEqual([]);
  expect.soft(rig.withCustody((store) => store.readDocStatus(rig.key))).toBeNull();
  expect
    .soft(coordinator.history())
    .toContainEqual(
      expect.objectContaining({ incidentId: incident.incidentId, relPath: rig.relPath }),
    );
  await coordinator.stop();

  expect(readFileSync(join(rig.folder, rig.relPath), 'utf8')).toBe(privateText);
  expect(rig.custodySnapshot()).toEqual(emptyCustody);
  const cloudNames = await listCloudDocNames(server.baseUrl);
  expect(cloudNames).toContain(rig.controlName);
  expect(cloudNames).not.toContain(rig.docName);
}, 60_000);

test('an exclusion saved during Resolve preserves the retained conflict for readmission', async () => {
  const rig = fixture();
  await seedCloudDocument(server, rig.docName, baseline);
  const first = await rig.start();
  await first.stop();
  writeFileSync(join(rig.folder, rig.relPath), privateText);
  rig.withCustody((store) =>
    store.recordConflict(rig.key, {
      reason: 'both-modified',
      base: baseline,
      ours: privateText,
      theirs: baseline,
    }),
  );
  const incident = rig.mark({ reason: 'conflict', owner: 'user', shape: 'both-modified' });
  let armed = false;
  const coordinator = await rig.start({
    failureInjector: (site, target) => {
      if (armed && site === 'command' && target.docName === rig.docName) {
        armed = false;
        writeFileSync(join(rig.folder, '.gitignore'), `${rig.relPath}\n`);
      }
      return null;
    },
  });
  const retained = rig.custodySnapshot();
  const before = rig.withCustody((store) => store.readDocStatus(rig.key));
  expect(before).toMatchObject({
    incidentId: incident.incidentId,
    reason: 'conflict',
    shape: 'both-modified',
  });
  armed = true;
  expect(await coordinator.resolveDoc(rig.docName, { strategy: 'mine' })).toMatchObject({
    ok: false,
    reason: 'path-refused',
  });
  expect(armed).toBe(false);
  expect.soft(rig.withCustody((store) => store.readDocStatus(rig.key))).toEqual(before);
  expect.soft(coordinator.stuckDocs()).toContainEqual(
    expect.objectContaining({
      incidentId: incident.incidentId,
      reason: 'conflict',
      shape: 'both-modified',
      owner: 'user',
      nextRetryAt: null,
    }),
  );
  expect(rig.custodySnapshot()).toEqual(retained);
  expect(readFileSync(join(rig.folder, rig.relPath), 'utf8')).toBe(privateText);
  expect(getServerState(server, rig.docName)?.ytext.toString()).toBe(baseline);
  unlinkSync(join(rig.folder, '.gitignore'));
  const resumed = await coordinator.resolveDoc(rig.docName, { strategy: 'mine' });
  expect.soft(resumed).toMatchObject({ ok: true });
  await expect.poll(() => getServerState(server, rig.docName)?.ytext.toString()).toBe(privateText);
});

test('an exclusion during Cloud resolution keeps the native publication refusal and conflict', async () => {
  const rig = fixture();
  await seedCloudDocument(server, rig.docName, baseline);
  const first = await rig.start();
  await first.stop();
  writeFileSync(join(rig.folder, rig.relPath), privateText);
  rig.withCustody((store) =>
    store.recordConflict(rig.key, {
      reason: 'both-modified',
      base: baseline,
      ours: privateText,
      theirs: baseline,
    }),
  );
  const incident = rig.mark({ reason: 'conflict', owner: 'user', shape: 'both-modified' });
  const coordinator = await rig.start();
  const before = rig.withCustody((store) => store.readDocStatus(rig.key));
  const base = rig.withCustody((store) => store.readBase(rig.key));
  const write = daemonFsAdapter.writeFile;
  let exclusions = 0;
  const spy = vi
    .spyOn(daemonFsAdapter, 'writeFile')
    .mockImplementation(async (path, content, options) => {
      await write(path, content, options);
      if (
        exclusions === 0 &&
        path.startsWith(publicationArtifactPrefix(join(rig.folder, rig.relPath), 'draft'))
      ) {
        writeFileSync(join(rig.folder, '.gitignore'), `${rig.relPath}\n`);
        exclusions++;
      }
    });
  onTestFinished(() => spy.mockRestore());
  const result = await coordinator.resolveDoc(rig.docName, { strategy: 'cloud' });
  expect(exclusions).toBe(1);
  expect.soft(result).toMatchObject({ ok: false, reason: 'path-refused' });
  expect.soft(rig.withCustody((store) => store.readDocStatus(rig.key))).toEqual(before);
  expect.soft(coordinator.stuckDocs()).toContainEqual(
    expect.objectContaining({
      incidentId: incident.incidentId,
      reason: 'conflict',
      shape: 'both-modified',
      nextRetryAt: null,
    }),
  );
  expect(rig.withCustody((store) => store.readBase(rig.key))).toEqual(base);
  expect(rig.withCustody((store) => store.readPublication(rig.key))).not.toBeNull();
  expect(readFileSync(join(rig.folder, rig.relPath), 'utf8')).toBe(privateText);
  unlinkSync(join(rig.folder, '.gitignore'));
  expect
    .soft(await coordinator.resolveDoc(rig.docName, { strategy: 'cloud' }))
    .toEqual({ ok: true });
  expect(readFileSync(join(rig.folder, rig.relPath), 'utf8')).toBe(baseline);
});

test.each(['retry', 'repair', 'resolve'] as const)(
  '%s refuses excluded retained custody truthfully while admitted repair still works',
  async (command) => {
    const rig = fixture();
    await seedCloudDocument(server, rig.docName, baseline);
    await seedCloudDocument(server, rig.controlName, controlText);
    const first = await rig.start();
    expect(readFileSync(join(rig.folder, rig.relPath), 'utf8')).toBe(baseline);
    await first.stop();
    const established = rig.custodySnapshot();
    expect(established.mapping).toMatchObject({ relPath: rig.relPath });
    expect(established.replica).not.toBeNull();
    expect(established.base).not.toBeNull();
    writeFileSync(join(rig.folder, '.gitignore'), `/.gitignore\n${rig.relPath}\n`);
    writeFileSync(join(rig.folder, rig.relPath), privateText);
    if (command === 'resolve') {
      rig.withCustody((store) =>
        store.recordConflict(rig.key, {
          reason: 'both-modified',
          base: baseline,
          ours: privateText,
          theirs: baseline,
        }),
      );
    }
    const incident = rig.mark(
      command === 'resolve'
        ? { reason: 'conflict', owner: 'user', shape: 'both-modified' }
        : { reason: 'unreachable', owner: 'system' },
    );
    const retained = rig.custodySnapshot();
    const coordinator = await rig.start();
    expect(coordinator.stuckDocs()).toContainEqual(
      expect.objectContaining({ incidentId: incident.incidentId, relPath: rig.relPath }),
    );
    expect
      .soft(coordinator.stuckDocs())
      .toContainEqual(
        expect.objectContaining({ incidentId: incident.incidentId, nextRetryAt: null }),
      );
    const expectedStatus = {
      incidentId: incident.incidentId,
      owner: 'user',
      nextRetryAtMs: null,
    };
    expect
      .soft(rig.withCustody((store) => store.readDocStatus(rig.key)))
      .toMatchObject(expectedStatus);
    const hydrated = rig.withCustody((store) => {
      const registry = new StuckRegistry({
        custody: store,
        workspaceId: rig.key.workspaceId,
        emit: () => {},
        reachable: () => true,
      });
      registry.hydrate();
      return { entry: registry.get(rig.docName), entries: registry.all() };
    });
    expect.soft(hydrated.entry).toMatchObject(expectedStatus);
    expect.soft(hydrated.entries).toContainEqual(expect.objectContaining(expectedStatus));
    expect.soft(coordinator.stuckDocs()).toContainEqual(
      expect.objectContaining({
        incidentId: incident.incidentId,
        owner: 'user',
        nextRetryAt: null,
      }),
    );
    expect
      .soft(
        rig.events.findLast(
          (event) => event.kind === 'doc-stuck' && event.incidentId === incident.incidentId,
        ),
      )
      .toMatchObject({ owner: 'user', nextRetryAt: null });
    expect(coordinator.reachable).toBe(true);
    expect(retained.pending).toEqual([]);
    expect
      .soft(
        derivePhase({
          lastError: null,
          pauseReason: null,
          hostReady: true,
          scanSettled: true,
          progress: null,
          pending: 0,
          heldPending: 0,
          reachable: coordinator.reachable,
          stuck: coordinator.stuckDocs(),
        }),
      )
      .toEqual({ phase: 'needs-attention', pauseReason: null });

    const result =
      command === 'retry'
        ? await coordinator.retryDoc(rig.docName)
        : command === 'repair'
          ? await coordinator.repairDoc(rig.docName)
          : await coordinator.resolveDoc(rig.docName, { strategy: 'mine' });
    expect.soft(result.ok).toBe(false);
    if (!result.ok) expect.soft(result.reason).not.toBe('not-bound');
    expect.soft(result).toMatchObject({ ok: false, reason: 'path-refused' });
    expect
      .soft(coordinator.stuckDocs())
      .toContainEqual(
        expect.objectContaining({ incidentId: incident.incidentId, nextRetryAt: null }),
      );
    expect(rig.custodySnapshot()).toEqual(retained);

    const controlPath = join(rig.folder, `${rig.controlName}.md`);
    expect(readFileSync(controlPath, 'utf8')).toBe(controlText);
    unlinkSync(controlPath);
    expect(existsSync(controlPath)).toBe(false);
    expect(await coordinator.repairDoc(rig.controlName)).toEqual({ ok: true });
    expect(readFileSync(controlPath, 'utf8')).toBe(controlText);
    await coordinator.stop();
    expect(getServerState(server, rig.docName)?.ytext.toString()).toBe(baseline);
    expect(readFileSync(join(rig.folder, rig.relPath), 'utf8')).toBe(privateText);
    expect(rig.custodySnapshot()).toEqual(retained);
  },
  60_000,
);

test.each(['downloaded', 'occupied'] as const)(
  '%s excluded destination retires only its recovered download incident',
  async (outcome) => {
    const rig = fixture();
    const downloadPath = join(rig.folder, `${rig.controlName}.md`);
    const downloadKey = { ...rig.key, docId: rig.controlName };
    const admittedName = `${rig.controlName}-admitted`;
    const admittedPath = join(rig.folder, `${admittedName}.md`);
    await seedCloudDocument(server, rig.docName, baseline);
    await seedCloudDocument(server, rig.controlName, baseline);
    await seedCloudDocument(server, admittedName, controlText);
    const first = await rig.start();
    expect(readFileSync(downloadPath, 'utf8')).toBe(baseline);
    await first.stop();
    expect(rig.withCustody((store) => store.readMapping(downloadKey))).toMatchObject({
      relPath: `${rig.controlName}.md`,
    });
    writeFileSync(
      join(rig.folder, '.gitignore'),
      `/.gitignore\n${rig.relPath}\n${rig.controlName}.md\n`,
    );
    writeFileSync(join(rig.folder, rig.relPath), privateText);
    unlinkSync(downloadPath);
    rig.withCustody((store) =>
      store.recordConflict(rig.key, {
        reason: 'both-modified',
        base: baseline,
        ours: privateText,
        theirs: baseline,
      }),
    );
    const retainedIncident = rig.mark({
      reason: 'conflict',
      owner: 'user',
      shape: 'both-modified',
    });
    const retained = rig.custodySnapshot();
    let abortDownload = true;
    let abortedReads = 0;
    const coordinator = await rig.start({
      transport: {
        fetch: (input, init) => {
          const url = new URL(input);
          if (
            abortDownload &&
            url.pathname === '/v1/brains/local/documents/content' &&
            url.searchParams.get('path') === `${rig.controlName}.md`
          ) {
            abortedReads += 1;
            return fetch(input, { ...init, signal: AbortSignal.abort() });
          }
          return fetch(input, init);
        },
      },
    });
    expect(abortedReads).toBeGreaterThan(0);
    expect(existsSync(downloadPath)).toBe(false);
    const downloadIncident = rig.withCustody((store) => store.readDocStatus(downloadKey));
    assert(downloadIncident !== null);
    expect(downloadIncident).toMatchObject({ reason: 'unreachable' });
    expect(coordinator.stuckDocs()).toContainEqual(
      expect.objectContaining({ incidentId: downloadIncident.incidentId }),
    );
    expect(readFileSync(admittedPath, 'utf8')).toBe(controlText);

    abortDownload = false;
    if (outcome === 'occupied') writeFileSync(downloadPath, privateText);
    await coordinator.reconcileServerIndex();
    expect(readFileSync(downloadPath, 'utf8')).toBe(
      outcome === 'occupied' ? privateText : baseline,
    );
    expect.soft(rig.withCustody((store) => store.readDocStatus(downloadKey))).toBeNull();
    expect
      .soft(coordinator.stuckDocs())
      .not.toContainEqual(expect.objectContaining({ incidentId: downloadIncident.incidentId }));
    expect
      .soft(coordinator.history())
      .toContainEqual(expect.objectContaining({ incidentId: downloadIncident.incidentId }));
    expect
      .soft(rig.events)
      .toContainEqual(
        expect.objectContaining({ kind: 'doc-unstuck', incidentId: downloadIncident.incidentId }),
      );
    expect(coordinator.stuckDocs()).toContainEqual(
      expect.objectContaining({ incidentId: retainedIncident.incidentId, owner: 'user' }),
    );
    expect(rig.withCustody((store) => store.readDocStatus(rig.key))).toMatchObject({
      incidentId: retainedIncident.incidentId,
    });
    expect(rig.custodySnapshot()).toEqual(retained);
    unlinkSync(admittedPath);
    expect(await coordinator.repairDoc(admittedName)).toEqual({ ok: true });
    expect(readFileSync(admittedPath, 'utf8')).toBe(controlText);
    await coordinator.stop();
    expect(getServerState(server, rig.docName)?.ytext.toString()).toBe(baseline);
    expect(getServerState(server, rig.controlName)?.ytext.toString()).toBe(baseline);
    expect(readFileSync(join(rig.folder, rig.relPath), 'utf8')).toBe(privateText);
    expect(readFileSync(downloadPath, 'utf8')).toBe(
      outcome === 'occupied' ? privateText : baseline,
    );
    expect(rig.custodySnapshot()).toEqual(retained);
  },
  60_000,
);
