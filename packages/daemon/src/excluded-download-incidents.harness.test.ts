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
import { FilePageSchema } from '@inkeep/openknowledge-core/schemas/api';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import {
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import { serverDeleteClient } from './delete-sync.ts';
import { locateDocTarget } from './doc-target.ts';
import type { DaemonEvent } from './events.ts';
import { createFolderScope } from './folder-scope.ts';
import { seedCloudDocument } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { readServerText } from './public-api.ts';
import { StuckRegistry } from './stuck-registry.ts';
import { SyncCoordinator, type SyncCoordinatorConfig } from './sync-coordinator.ts';

let server: TestServer;
const silent = createDaemonLogger('excluded-download-incidents-test', { level: 'silent' });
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
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'excluded-download-folder-')));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'excluded-download-state-')));
  const prefix = `excluded-download-${randomUUID()}`;
  const workspaceId = `ws-${prefix}`;
  const docName = `${prefix}-target`;
  const retainedName = `${prefix}-retained`;
  const admittedName = `${prefix}-admitted`;
  const stopRuns: Array<() => Promise<void>> = [];

  onTestFinished(async () => {
    for (const stop of stopRuns) await stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  function path(name: string) {
    return join(folder, `${name}.md`);
  }

  function key(name: string) {
    return { workspaceId, docId: name };
  }

  function withCustody<T>(read: (store: CustodyStore) => T): T {
    const store = CustodyStore.open(join(stateDir, 'custody.db'), { logger: silent });
    try {
      return read(store);
    } finally {
      store.close();
    }
  }

  function custodySnapshot(name: string) {
    const docKey = key(name);
    return withCustody((store) => ({
      mapping: store.readMapping(docKey),
      replica: store.readReplica(docKey),
      base: store.readBase(docKey),
      pending: store.readPendingOps(docKey),
      publication: store.readPublication(docKey),
      absence: store.readPublicationAbsence(docKey),
      conflicts: store.readConflicts(docKey, true),
      quarantine: store.readQuarantine(docKey),
    }));
  }

  function retainConflict(name: string) {
    return withCustody((store) => {
      store.recordConflict(key(name), {
        reason: 'both-modified',
        base: baseline,
        ours: privateText,
        theirs: baseline,
      });
      const incident = new StuckRegistry({
        custody: store,
        workspaceId,
        emit: () => {},
        reachable: () => true,
      }).mark({
        docId: name,
        relPath: `${name}.md`,
        reason: 'conflict',
        owner: 'user',
        shape: 'both-modified',
        detail: 'Synthetic local and cloud edits require a decision',
      });
      const status = store.readDocStatus(key(name));
      assert(status !== null);
      expect(status).toMatchObject({
        incidentId: incident.incidentId,
        reason: 'conflict',
        owner: 'user',
        shape: 'both-modified',
        nextRetryAtMs: null,
      });
      return status;
    });
  }

  async function start(transport?: SyncCoordinatorConfig['transport']) {
    const events: DaemonEvent[] = [];
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      ...(transport === undefined ? {} : { transport }),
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
    let stopped: Promise<void> | undefined;
    const stop = () => {
      stopped ??= coordinator.stop();
      return stopped;
    };
    stopRuns.push(stop);
    await coordinator.initialScanSettled;
    await coordinator.reconcileServerIndex();
    return { coordinator, events, stop };
  }

  return {
    folder,
    docName,
    retainedName,
    admittedName,
    path,
    key,
    withCustody,
    custodySnapshot,
    retainConflict,
    start,
  };
}

function cancelDocumentReads(docName: string) {
  let enabled = true;
  let cancelledReads = 0;
  const transport: NonNullable<SyncCoordinatorConfig['transport']> = {
    fetch: (input, init) => {
      const url = new URL(input);
      if (
        enabled &&
        url.pathname === '/v1/brains/local/documents/content' &&
        url.searchParams.get('path') === `${docName}.md`
      ) {
        return fetch(input, { ...init, signal: AbortSignal.abort() }).catch((error: unknown) => {
          if (error instanceof Error && error.name === 'AbortError') cancelledReads += 1;
          throw error;
        });
      }
      return fetch(input, init);
    },
  };
  return {
    transport,
    assertEngaged() {
      expect(cancelledReads).toBeGreaterThan(0);
    },
    release() {
      enabled = false;
    },
  };
}

async function prepare() {
  const rig = fixture();
  await seedCloudDocument(server, rig.docName, baseline);
  await seedCloudDocument(server, rig.retainedName, baseline);
  await seedCloudDocument(server, rig.admittedName, controlText);
  const initial = await rig.start();
  expect(readFileSync(rig.path(rig.docName), 'utf8')).toBe(baseline);
  expect(readFileSync(rig.path(rig.retainedName), 'utf8')).toBe(baseline);
  expect(readFileSync(rig.path(rig.admittedName), 'utf8')).toBe(controlText);
  await initial.stop();
  for (const name of [rig.docName, rig.retainedName]) {
    const custody = rig.custodySnapshot(name);
    expect(custody.mapping).toMatchObject({ relPath: `${name}.md` });
    expect(custody.replica).not.toBeNull();
    expect(custody.base).not.toBeNull();
    expect(custody.pending).toEqual([]);
    expect(custody.publication).toBeNull();
    expect(custody.absence).toBeNull();
  }
  writeFileSync(
    join(rig.folder, '.gitignore'),
    `/.gitignore\n${rig.docName}.md\n${rig.retainedName}.md\n`,
  );
  writeFileSync(rig.path(rig.retainedName), privateText);
  unlinkSync(rig.path(rig.docName));
  expect(existsSync(rig.path(rig.docName))).toBe(false);
  const retainedStatus = rig.retainConflict(rig.retainedName);
  const retainedCustody = rig.custodySnapshot(rig.retainedName);
  expect(retainedCustody.conflicts).toHaveLength(1);
  return { ...rig, retainedStatus, retainedCustody };
}

async function assertControls(
  rig: Awaited<ReturnType<typeof prepare>>,
  run: Awaited<ReturnType<ReturnType<typeof fixture>['start']>>,
  cloudSources: 'present' | 'deleted' = 'present',
) {
  expect(rig.withCustody((store) => store.readDocStatus(rig.key(rig.retainedName)))).toEqual(
    rig.retainedStatus,
  );
  expect(run.coordinator.stuckDocs()).toContainEqual(
    expect.objectContaining({ incidentId: rig.retainedStatus.incidentId, owner: 'user' }),
  );
  expect(run.events).toContainEqual(
    expect.objectContaining({ kind: 'doc-stuck', incidentId: rig.retainedStatus.incidentId }),
  );
  expect(rig.custodySnapshot(rig.retainedName)).toEqual(rig.retainedCustody);
  expect(readFileSync(rig.path(rig.admittedName), 'utf8')).toBe(controlText);
  unlinkSync(rig.path(rig.admittedName));
  expect(existsSync(rig.path(rig.admittedName))).toBe(false);
  expect(await run.coordinator.repairDoc(rig.admittedName)).toEqual({ ok: true });
  expect(readFileSync(rig.path(rig.admittedName), 'utf8')).toBe(controlText);
  await run.stop();
  if (cloudSources === 'present') {
    expect(getServerState(server, rig.docName)?.ytext.toString()).toBe(baseline);
    expect(getServerState(server, rig.retainedName)?.ytext.toString()).toBe(baseline);
  } else {
    expect(await readServerText(server.baseUrl, `${rig.docName}.md`)).toBeNull();
    expect(await readServerText(server.baseUrl, `${rig.retainedName}.md`)).toBeNull();
  }
  expect(getServerState(server, rig.admittedName)?.ytext.toString()).toBe(controlText);
  expect(readFileSync(rig.path(rig.retainedName), 'utf8')).toBe(privateText);
  expect(rig.custodySnapshot(rig.retainedName)).toEqual(rig.retainedCustody);
}

test.each(['downloaded', 'occupied'])(
  '%s excluded destination preserves its same-document conflict after a failed download',
  async (outcome) => {
    const rig = await prepare();
    const status = rig.retainConflict(rig.docName);
    const custody = rig.custodySnapshot(rig.docName);
    expect(custody.conflicts).toHaveLength(1);
    const fault = cancelDocumentReads(rig.docName);
    const run = await rig.start(fault.transport);
    fault.assertEngaged();
    expect(existsSync(rig.path(rig.docName))).toBe(false);
    expect(run.events).toContainEqual(
      expect.objectContaining({ kind: 'doc-stuck', incidentId: status.incidentId }),
    );

    const expectedPublic = {
      incidentId: status.incidentId,
      relPath: `${rig.docName}.md`,
      reason: 'conflict',
      owner: 'user',
      shape: 'both-modified',
      detail: status.detail,
      nextRetryAt: null,
    };
    function assertPreserved() {
      expect
        .soft(rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName))))
        .toEqual(status);
      expect
        .soft(run.coordinator.stuckDocs())
        .toContainEqual(expect.objectContaining(expectedPublic));
      expect
        .soft(
          run.events.findLast(
            (event) => event.kind === 'doc-stuck' && event.incidentId === status.incidentId,
          ),
        )
        .toMatchObject(expectedPublic);
      expect
        .soft(run.coordinator.history())
        .not.toContainEqual(expect.objectContaining({ incidentId: status.incidentId }));
      expect
        .soft(run.events)
        .not.toContainEqual(
          expect.objectContaining({ kind: 'doc-unstuck', incidentId: status.incidentId }),
        );
      expect(rig.custodySnapshot(rig.docName)).toEqual(custody);
    }
    assertPreserved();

    fault.release();
    if (outcome === 'occupied') writeFileSync(rig.path(rig.docName), privateText);
    await run.coordinator.reconcileServerIndex();
    expect(readFileSync(rig.path(rig.docName), 'utf8')).toBe(
      outcome === 'occupied' ? privateText : baseline,
    );
    assertPreserved();
    await assertControls(rig, run);
    expect(rig.custodySnapshot(rig.docName)).toEqual(custody);
    expect(readFileSync(rig.path(rig.docName), 'utf8')).toBe(
      outcome === 'occupied' ? privateText : baseline,
    );
  },
  60_000,
);

test.each(['complete listing', 'missing content'])(
  '%s retires an excluded-download incident when its Cloud source disappears',
  async (observation) => {
    const rig = await prepare();
    const custody = rig.custodySnapshot(rig.docName);
    expect(rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)))).toBeNull();
    expect(custody.conflicts).toEqual([]);
    expect(custody.quarantine).toBeNull();
    const fault = cancelDocumentReads(rig.docName);
    const failed = await rig.start(fault.transport);
    fault.assertEngaged();
    const incident = rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)));
    assert(incident !== null);
    expect(incident).toMatchObject({
      origin: 'excluded-download',
      reason: 'unreachable',
      owner: 'user',
      nextRetryAtMs: null,
    });
    expect(failed.coordinator.stuckDocs()).toContainEqual(
      expect.objectContaining({ incidentId: incident.incidentId, owner: 'user' }),
    );
    expect(failed.events).toContainEqual(
      expect.objectContaining({ kind: 'doc-stuck', incidentId: incident.incidentId }),
    );
    await failed.stop();
    expect(rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)))).toEqual(incident);
    expect(existsSync(rig.path(rig.docName))).toBe(false);
    expect(rig.custodySnapshot(rig.docName)).toEqual(custody);

    const listings: Array<ReturnType<typeof FilePageSchema.parse>> = [];
    const missingReads: Array<{ status: number; body: unknown }> = [];
    let deleteBeforeRead = false;
    async function deleteSources() {
      const client = serverDeleteClient(server.baseUrl);
      await client.deletePath(`${rig.docName}.md`);
      await client.deletePath(`${rig.retainedName}.md`);
    }
    const transport: NonNullable<SyncCoordinatorConfig['transport']> = {
      fetch: async (input, init) => {
        const url = new URL(input);
        if (
          deleteBeforeRead &&
          url.pathname === '/v1/brains/local/documents/content' &&
          url.searchParams.get('path') === `${rig.docName}.md`
        ) {
          deleteBeforeRead = false;
          await deleteSources();
          const response = await fetch(input, init);
          missingReads.push({ status: response.status, body: await response.clone().json() });
          return response;
        }
        const response = await fault.transport.fetch(input, init);
        if (url.pathname === '/v1/brains/local/files') {
          expect(response.ok).toBe(true);
          listings.push(FilePageSchema.parse(await response.clone().json()));
        }
        return response;
      },
    };
    const restarted = await rig.start(transport);
    expect(rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)))).toMatchObject({
      incidentId: incident.incidentId,
      origin: 'excluded-download',
      owner: 'user',
      nextRetryAtMs: null,
    });
    expect(listings.flatMap((page) => page.items)).toContainEqual(
      expect.objectContaining({ kind: 'document', path: `${rig.docName}.md` }),
    );
    const listingStart = listings.length;
    const eventStart = restarted.events.length;
    if (observation === 'complete listing') await deleteSources();
    else deleteBeforeRead = true;
    fault.release();
    await restarted.coordinator.reconcileServerIndex();

    expect(listings.length).toBeGreaterThan(listingStart);
    for (const page of listings) {
      expect(page.nextCursor).toBeNull();
    }
    expect(restarted.events.slice(eventStart)).toContainEqual(
      expect.objectContaining({
        kind: 'server-index',
        total: observation === 'complete listing' ? 1 : 3,
      }),
    );
    if (observation === 'complete listing') {
      const items = listings.slice(listingStart).flatMap((page) => page.items);
      expect(items).toContainEqual(
        expect.objectContaining({ kind: 'document', path: `${rig.admittedName}.md` }),
      );
      expect(items).not.toContainEqual(expect.objectContaining({ path: `${rig.docName}.md` }));
      expect(items).not.toContainEqual(expect.objectContaining({ path: `${rig.retainedName}.md` }));
      expect(missingReads).toEqual([]);
    } else {
      expect(deleteBeforeRead).toBe(false);
      expect(missingReads).toEqual([
        {
          status: 404,
          body: expect.objectContaining({
            code: 'NOT_FOUND',
            data: { resource: 'document', type: 'urn:openknowledge:error:doc-not-found' },
          }),
        },
      ]);
    }
    expect(await readServerText(server.baseUrl, `${rig.docName}.md`)).toBeNull();
    expect(existsSync(rig.path(rig.docName))).toBe(false);
    expect(rig.custodySnapshot(rig.docName)).toEqual(custody);
    expect.soft(rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)))).toBeNull();
    expect
      .soft(restarted.coordinator.stuckDocs())
      .not.toContainEqual(expect.objectContaining({ incidentId: incident.incidentId }));
    expect
      .soft(restarted.coordinator.history())
      .toContainEqual(
        expect.objectContaining({ incidentId: incident.incidentId, relPath: `${rig.docName}.md` }),
      );
    expect
      .soft(restarted.events.slice(eventStart))
      .toContainEqual(
        expect.objectContaining({ kind: 'doc-unstuck', incidentId: incident.incidentId }),
      );
    expect(restarted.coordinator.history()).not.toContainEqual(
      expect.objectContaining({ incidentId: rig.retainedStatus.incidentId }),
    );
    expect(restarted.events).not.toContainEqual(
      expect.objectContaining({ kind: 'doc-unstuck', incidentId: rig.retainedStatus.incidentId }),
    );
    await restarted.stop();
    expect.soft(rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)))).toBeNull();

    const settled = await rig.start();
    expect.soft(rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)))).toBeNull();
    expect
      .soft(settled.coordinator.stuckDocs())
      .not.toContainEqual(expect.objectContaining({ incidentId: incident.incidentId }));
    expect
      .soft(settled.coordinator.history())
      .toContainEqual(expect.objectContaining({ incidentId: incident.incidentId }));
    expect
      .soft(settled.events)
      .not.toContainEqual(
        expect.objectContaining({ kind: 'doc-stuck', incidentId: incident.incidentId }),
      );
    await assertControls(rig, settled, 'deleted');
    expect(existsSync(rig.path(rig.docName))).toBe(false);
    expect(rig.custodySnapshot(rig.docName)).toEqual(custody);
  },
  60_000,
);

test.each(['downloaded', 'occupied'])(
  '%s excluded destination retires its failed-download incident after restart',
  async (outcome) => {
    const rig = await prepare();
    expect(rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)))).toBeNull();
    const custody = rig.custodySnapshot(rig.docName);
    expect(custody.conflicts).toEqual([]);
    expect(custody.quarantine).toBeNull();
    const fault = cancelDocumentReads(rig.docName);
    const failed = await rig.start(fault.transport);
    fault.assertEngaged();
    expect(existsSync(rig.path(rig.docName))).toBe(false);
    const incident = rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)));
    assert(incident !== null);
    expect(incident.reason).toBe('unreachable');
    expect(failed.coordinator.stuckDocs()).toContainEqual(
      expect.objectContaining({ incidentId: incident.incidentId, reason: 'unreachable' }),
    );
    expect(failed.events).toContainEqual(
      expect.objectContaining({ kind: 'doc-stuck', incidentId: incident.incidentId }),
    );
    await failed.stop();
    expect(rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)))).toEqual(incident);
    expect(existsSync(rig.path(rig.docName))).toBe(false);
    expect(rig.custodySnapshot(rig.docName)).toEqual(custody);

    fault.release();
    if (outcome === 'occupied') writeFileSync(rig.path(rig.docName), privateText);
    const restarted = await rig.start(fault.transport);
    expect(readFileSync(rig.path(rig.docName), 'utf8')).toBe(
      outcome === 'occupied' ? privateText : baseline,
    );
    expect.soft(rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)))).toBeNull();
    expect
      .soft(restarted.coordinator.stuckDocs())
      .not.toContainEqual(expect.objectContaining({ incidentId: incident.incidentId }));
    expect
      .soft(restarted.coordinator.history())
      .toContainEqual(
        expect.objectContaining({ incidentId: incident.incidentId, relPath: `${rig.docName}.md` }),
      );
    expect
      .soft(restarted.events)
      .toContainEqual(
        expect.objectContaining({ kind: 'doc-unstuck', incidentId: incident.incidentId }),
      );
    expect(rig.custodySnapshot(rig.docName)).toEqual(custody);
    await assertControls(rig, restarted);
    expect(readFileSync(rig.path(rig.docName), 'utf8')).toBe(
      outcome === 'occupied' ? privateText : baseline,
    );
  },
  60_000,
);

const ROW_TIMES = { createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' };

test.each([
  {
    label: 'upload in progress',
    outcome: 'retires',
    row: (name) => ({
      kind: 'asset',
      id: '5f0f7c2e-8c3a-4b0e-9c1d-2a6f9e7b1c3d',
      path: `${name}.png`,
      ...ROW_TIMES,
      size: 8,
      contentType: null,
      assetClass: 'png',
      mediaKind: 'image',
      sha256: null,
      etag: null,
      executable: false,
      status: 'uploading',
      assetReason: null,
    }),
  },
  {
    label: 'link',
    outcome: 'retires',
    row: (name) => ({
      kind: 'symlink',
      id: '6f0f7c2e-8c3a-4b0e-9c1d-2a6f9e7b1c3d',
      path: `${name}-link`,
      ...ROW_TIMES,
      linkTarget: `${name}.md`,
      resolved: null,
    }),
  },
  {
    label: 'link without a target',
    outcome: 'retains',
    row: (name) => ({ kind: 'symlink', path: `${name}-link` }),
  },
  { label: 'nonrecord', outcome: 'retains', row: () => null },
  {
    label: 'kindless',
    outcome: 'retains',
    row: (name) => ({ path: `${name}.md`, documentType: 'markdown' }),
  },
  {
    label: 'unknown kind',
    outcome: 'retains',
    row: (name) => ({ kind: 'unknown', path: `${name}.md`, documentType: 'markdown' }),
  },
  {
    label: 'document without a path',
    outcome: 'retains',
    row: () => ({ kind: 'document', documentType: 'markdown' }),
  },
  {
    label: 'document with a numeric path',
    outcome: 'retains',
    row: () => ({ kind: 'document', path: 42, documentType: 'markdown' }),
  },
  {
    label: 'document with an empty path',
    outcome: 'retains',
    row: () => ({ kind: 'document', path: '', documentType: 'markdown' }),
  },
  {
    label: 'Markdown document whose path has no .md or .mdx',
    outcome: 'retains',
    row: (name) => ({ kind: 'document', path: name, documentType: 'markdown' }),
  },
  {
    label: 'document without a path',
    outcome: 'retains',
    row: (name) => ({ kind: 'document', docName: name, docExt: '.md' }),
  },
] as const satisfies ReadonlyArray<{
  label: string;
  outcome: 'retires' | 'retains';
  row: (docName: string) => unknown;
}>)(
  'a $label listing row $outcome a missing-source excluded-download incident',
  async ({ outcome, row }) => {
    const rig = await prepare();
    const custody = rig.custodySnapshot(rig.docName);
    expect(custody.pending).toEqual([]);
    expect(custody.publication).toBeNull();
    expect(custody.absence).toBeNull();
    expect(custody.conflicts).toEqual([]);
    expect(custody.quarantine).toBeNull();
    expect(createFolderScope(rig.folder).isIgnoredByRules(`${rig.docName}.md`, 'file')).toBe(true);
    expect(await locateDocTarget(rig.folder, `${rig.docName}.md`)).toEqual({ kind: 'absent' });
    expect(rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)))).toBeNull();
    const fault = cancelDocumentReads(rig.docName);
    const failed = await rig.start(fault.transport);
    fault.assertEngaged();
    const incident = rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)));
    assert(incident !== null);
    expect(incident).toMatchObject({
      origin: 'excluded-download',
      reason: 'unreachable',
      owner: 'user',
      nextRetryAtMs: null,
    });
    expect(failed.coordinator.stuckDocs()).toContainEqual(
      expect.objectContaining({ incidentId: incident.incidentId }),
    );
    expect(failed.events).toContainEqual(
      expect.objectContaining({ kind: 'doc-stuck', incidentId: incident.incidentId }),
    );
    await failed.stop();
    expect(rig.custodySnapshot(rig.docName)).toEqual(custody);

    const injectedRow = row(rig.docName);
    const deliveries: Array<{
      page: ReturnType<typeof FilePageSchema.parse>;
      body: unknown;
    }> = [];
    let injectRow = false;
    const transport: NonNullable<SyncCoordinatorConfig['transport']> = {
      fetch: async (input, init) => {
        const response = await fault.transport.fetch(input, init);
        if (!injectRow || new URL(input).pathname !== '/v1/brains/local/files') return response;
        expect(response.ok).toBe(true);
        const page = FilePageSchema.parse(await response.json());
        const delivered = Response.json({ ...page, items: [...page.items, injectedRow] });
        deliveries.push({ page, body: await delivered.clone().json() });
        return delivered;
      },
    };
    const restarted = await rig.start(transport);
    const retainedIncident = rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)));
    assert(retainedIncident !== null);
    expect(retainedIncident).toMatchObject({
      incidentId: incident.incidentId,
      origin: 'excluded-download',
      owner: 'user',
      nextRetryAtMs: null,
    });
    expect(await readServerText(server.baseUrl, `${rig.docName}.md`)).toBe(baseline);
    expect(await readServerText(server.baseUrl, `${rig.retainedName}.md`)).toBe(baseline);
    const client = serverDeleteClient(server.baseUrl);
    await client.deletePath(`${rig.docName}.md`);
    await client.deletePath(`${rig.retainedName}.md`);
    expect(await readServerText(server.baseUrl, `${rig.docName}.md`)).toBeNull();
    expect(await readServerText(server.baseUrl, `${rig.retainedName}.md`)).toBeNull();
    const freshName = `${rig.admittedName}-fresh`;
    await seedCloudDocument(server, freshName, controlText);
    expect(existsSync(rig.path(freshName))).toBe(false);
    const eventStart = restarted.events.length;
    injectRow = true;
    fault.release();
    await restarted.coordinator.reconcileServerIndex();

    expect(deliveries.length).toBeGreaterThan(0);
    for (const { page, body } of deliveries) {
      expect(page.nextCursor).toBeNull();
      expect(body).toEqual({ ...page, items: [...page.items, injectedRow] });
      expect(page.items).toContainEqual(
        expect.objectContaining({ kind: 'document', path: `${freshName}.md` }),
      );
      expect(page.items).not.toContainEqual(expect.objectContaining({ path: `${rig.docName}.md` }));
      expect(page.items).not.toContainEqual(
        expect.objectContaining({ path: `${rig.retainedName}.md` }),
      );
    }
    expect(restarted.events.slice(eventStart)).toContainEqual({ kind: 'server-index', total: 2 });

    function assertPersistentIncident() {
      const status = rig.withCustody((store) => store.readDocStatus(rig.key(rig.docName)));
      if (outcome === 'retires') expect.soft(status).toBeNull();
      else expect.soft(status).toEqual(retainedIncident);
    }
    function assertIncident(run: Awaited<ReturnType<typeof rig.start>>) {
      assertPersistentIncident();
      const matching = expect.objectContaining({ incidentId: incident.incidentId });
      if (outcome === 'retires') {
        expect.soft(run.coordinator.stuckDocs()).not.toContainEqual(matching);
        expect.soft(run.coordinator.history()).toContainEqual(matching);
      } else {
        expect.soft(run.coordinator.stuckDocs()).toContainEqual(matching);
        expect.soft(run.coordinator.history()).not.toContainEqual(matching);
      }
    }
    assertIncident(restarted);
    const retiredEvent = expect.objectContaining({
      kind: 'doc-unstuck',
      incidentId: incident.incidentId,
    });
    if (outcome === 'retires') {
      expect.soft(restarted.events.slice(eventStart)).toContainEqual(retiredEvent);
    } else {
      expect.soft(restarted.events.slice(eventStart)).not.toContainEqual(retiredEvent);
    }
    expect(readFileSync(rig.path(freshName), 'utf8')).toBe(controlText);
    expect(rig.custodySnapshot(rig.docName)).toEqual(custody);
    expect(rig.custodySnapshot(rig.retainedName)).toEqual(rig.retainedCustody);
    expect(readFileSync(rig.path(rig.retainedName), 'utf8')).toBe(privateText);
    expect(existsSync(rig.path(rig.docName))).toBe(false);
    expect(restarted.coordinator.history()).not.toContainEqual(
      expect.objectContaining({ incidentId: rig.retainedStatus.incidentId }),
    );
    expect(restarted.events).not.toContainEqual(
      expect.objectContaining({ kind: 'doc-unstuck', incidentId: rig.retainedStatus.incidentId }),
    );
    await restarted.stop();
    assertPersistentIncident();

    const settled = await rig.start(transport);
    assertIncident(settled);
    if (outcome === 'retires') {
      expect
        .soft(settled.events)
        .not.toContainEqual(
          expect.objectContaining({ kind: 'doc-stuck', incidentId: incident.incidentId }),
        );
    } else {
      expect
        .soft(settled.events)
        .toContainEqual(
          expect.objectContaining({ kind: 'doc-stuck', incidentId: incident.incidentId }),
        );
    }
    await assertControls(rig, settled, 'deleted');
    expect(await readServerText(server.baseUrl, `${freshName}.md`)).toBe(controlText);
    expect(readFileSync(rig.path(freshName), 'utf8')).toBe(controlText);
    expect(existsSync(rig.path(rig.docName))).toBe(false);
    expect(rig.custodySnapshot(rig.docName)).toEqual(custody);
  },
  60_000,
);
