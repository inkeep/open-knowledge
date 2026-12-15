import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { statMtimeMs } from '@inkeep/openknowledge-core/server';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import WebSocket from 'ws';
import {
  awaitFileWatcherIndexed,
  createTestClient,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
  wait,
} from '../../app/tests/integration/test-harness.ts';
import { AssetCustody } from './asset-custody.ts';
import { type AssetId, pathFold, type RelPath, sha256Bytes } from './asset-model.ts';
import { CustodyStore } from './custody-store.ts';
import { GuardedDocConnection } from './doc-connection.ts';
import type { DaemonEvent, DaemonEventListener } from './events.ts';
import { fileIdOf } from './file-id.ts';
import type { FolderEvent } from './folder-watcher.ts';
import {
  isBrainListing,
  listCloudDocNames,
  rewriteListingPage,
  settleFolder,
  transportToHostWithoutUploads,
  watcherNotifications,
} from './harness-fixture.test-helper.ts';
import { createDaemonLogger, type DaemonLogger } from './logger.ts';
import { isUnhiddenOrPublicationArtifact } from './publication-artifact.test-helper.ts';
import { FOLDER_MISSING, SyncCoordinator } from './sync-coordinator.ts';
import { DaemonAuthenticationError, type DaemonTransport } from './transport.ts';

let server: TestServer;

type MixedOrigin = 'disk' | 'server';
type MixedTarget = 'disk' | 'server' | 'client';
type MixedDocEvent = 'pushed' | 'acked' | 'push-dropped' | 'materialized';

interface MixedObservation {
  readonly disk: string | null;
  readonly server: string | null;
  readonly client: string;
  readonly events: readonly MixedDocEvent[];
}

interface MixedTrace {
  observed: MixedObservation;
  lastChangeMs: number | null;
  polling: boolean;
}

interface MixedBurst {
  until(target: MixedTarget, timeoutMs: number): Promise<void>;
}

const MIXED_TARGETS = {
  disk: 'the disk file',
  server: 'the server Y.Text',
  client: 'the client Y.Text',
} as const satisfies Record<MixedTarget, string>;

const MIXED_STAGES = {
  noPush: 'coordinator: no push since the write',
  pushUnacknowledged:
    'request or server: pushed with no acknowledgement since, so the request was not delivered or the server did not apply or acknowledge it',
  pushDropped: 'coordinator: the push was dropped before an acknowledgement',
  ackedOtherText:
    'coordinator or server: the push was acknowledged but the server holds other text',
  clientRelay: 'server to client: the server holds the write and the client does not',
  editNotOnServer: 'client to server: the server does not hold the client edit',
  editNotOnDisk:
    'server to coordinator or file write: the server holds the edit and the file does not',
} as const;

function mixedDocEvents(events: readonly DaemonEvent[], doc: string): MixedDocEvent[] {
  return events.flatMap((event) => {
    switch (event.kind) {
      case 'pushed':
      case 'acked':
      case 'push-dropped':
      case 'materialized':
        return event.docName === doc ? [event.kind] : [];
      default:
        return [];
    }
  });
}

function sameMixedObservation(a: MixedObservation, b: MixedObservation): boolean {
  return (
    a.disk === b.disk &&
    a.server === b.server &&
    a.client === b.client &&
    a.events.length === b.events.length
  );
}

function mixedStage(origin: MixedOrigin, expected: string, observed: MixedObservation): string {
  if (origin === 'server')
    return observed.server === expected ? MIXED_STAGES.editNotOnDisk : MIXED_STAGES.editNotOnServer;
  if (observed.server === expected) return MIXED_STAGES.clientRelay;
  if (!observed.events.includes('pushed')) return MIXED_STAGES.noPush;
  const last = observed.events.findLast((kind) => kind !== 'materialized');
  if (last === 'acked') return MIXED_STAGES.ackedOtherText;
  if (last === 'push-dropped') return MIXED_STAGES.pushDropped;
  return MIXED_STAGES.pushUnacknowledged;
}

function mixedReport(
  origin: MixedOrigin,
  expected: string,
  observed: MixedObservation,
  lastChangeMs: number | null,
): string {
  return [
    `stalled stage: ${mixedStage(origin, expected, observed)}`,
    `observed: disk=${JSON.stringify(observed.disk)}, server=${JSON.stringify(observed.server)}, client=${JSON.stringify(observed.client)}`,
    `doc events since the write: ${observed.events.length === 0 ? 'none' : observed.events.join(', ')}`,
    lastChangeMs === null
      ? 'observed state unchanged during the wait'
      : `observed state last changed ${lastChangeMs}ms into the wait`,
  ].join('; ');
}

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('SyncCoordinator against the real server', () => {
  let folder: string;
  let stateDir: string;
  let events: DaemonEvent[];
  const coordinators: SyncCoordinator[] = [];
  const clients: TestClient[] = [];
  const listingGateReleases = new Set<() => void>();

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-sync-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-sync-state-'));
    events = [];
    expect(folder).not.toBe(realpathSync(server.contentDir));
  });

  afterEach(async () => {
    for (const release of listingGateReleases) release();
    listingGateReleases.clear();
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    for (const client of clients.splice(0)) await client.cleanup();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  const silent = createDaemonLogger('sync-e2e', { level: 'silent' });

  function newDocName(prefix: string): string {
    return `${prefix}-${crypto.randomUUID()}`;
  }

  async function seedServerDoc(
    docName: string,
    body: string,
    ext: '.md' | '.mdx' = '.md',
  ): Promise<void> {
    writeFileSync(join(server.contentDir, `${docName}${ext}`), body, 'utf-8');
    await awaitFileWatcherIndexed(server, docName);
  }

  interface CoordinatorOverrides {
    readonly onEvent?: DaemonEventListener;
    readonly transport?: DaemonTransport;
    readonly logger?: DaemonLogger;
  }

  async function startCoordinator(
    docPrefix: string,
    reconcileIntervalMs?: number,
    overrides: CoordinatorOverrides = {},
  ): Promise<SyncCoordinator> {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${docPrefix}`,
      stateDir,
      holdbackMs: 25,
      syncTimeoutMs: 15_000,
      logger: overrides.logger ?? silent,
      docFilter: (name) => name.startsWith(docPrefix),
      onEvent: overrides.onEvent ?? ((event) => events.push(event)),
      ...(reconcileIntervalMs !== undefined && { reconcileIntervalMs }),
      transport: transportToHostWithoutUploads(overrides.transport),
    });
    coordinators.push(coordinator);
    await coordinator.initialScanSettled;
    return coordinator;
  }

  function eventsOfKind<K extends DaemonEvent['kind']>(
    kind: K,
  ): Array<Extract<DaemonEvent, { kind: K }>> {
    return events.filter(
      (event): event is Extract<DaemonEvent, { kind: K }> => event.kind === kind,
    );
  }

  function fileText(relPath: string): string | null {
    try {
      return readFileSync(join(folder, relPath), 'utf-8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
      throw error;
    }
  }

  function serverText(docName: string): string | null {
    return getServerState(server, docName)?.ytext.toString() ?? null;
  }

  function editServer(client: TestClient, body: string): void {
    client.doc.transact(() => {
      client.ytext.delete(0, client.ytext.length);
      client.ytext.insert(0, body);
    });
  }

  function writeMixedBurst(
    doc: string,
    client: TestClient,
    burst: string,
    origin: MixedOrigin,
    body: string,
  ): MixedBurst {
    const baseline = events.length;
    if (origin === 'disk') writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
    else editServer(client, body);
    const observe = (): MixedObservation => ({
      disk: fileText(`${doc}.md`),
      server: serverText(doc),
      client: client.ytext.toString(),
      events: mixedDocEvents(events.slice(baseline), doc),
    });
    return {
      async until(target, timeoutMs) {
        const started = Date.now();
        const trace: MixedTrace = { observed: observe(), lastChangeMs: null, polling: false };
        try {
          await pollUntil(
            () => {
              trace.polling = true;
              const current = observe();
              if (!sameMixedObservation(trace.observed, current))
                trace.lastChangeMs = Date.now() - started;
              trace.observed = current;
              trace.polling = false;
              return current[target] === body;
            },
            timeoutMs,
            100,
            `${burst} from ${origin} to reach ${MIXED_TARGETS[target]}`,
          );
        } catch (error) {
          if (trace.polling || !(error instanceof Error)) throw error;
          throw new Error(
            `${error.message}; ${mixedReport(origin, body, trace.observed, trace.lastChangeMs)}`,
            { cause: error },
          );
        }
      },
    };
  }

  async function listServerDocs(): Promise<string[]> {
    return listCloudDocNames(server.baseUrl);
  }

  function atomicWriteOverTrackedPath(relPath: string, content: string): void {
    const staging = join(folder, `.tmp-${crypto.randomUUID()}.part`);
    writeFileSync(staging, content, 'utf-8');
    renameSync(staging, join(folder, relPath));
  }

  async function typeIntoServerDoc(client: TestClient, sentence: string): Promise<void> {
    for (const character of sentence) {
      client.doc.transact(() => {
        client.ytext.insert(client.ytext.length, character);
      });
      await wait(2);
    }
  }

  function attentionEvents(): DaemonEvent[] {
    return events.filter(
      (event) => event.kind === 'doc-stuck' || event.kind === 'notice' || event.kind === 'error',
    );
  }

  test('a harness client edit reaches disk and a disk edit reaches the server', async () => {
    const doc = newDocName('twoway');
    const initial = '# Two Way\n\nseed body\n';
    await seedServerDoc(doc, initial);

    const coordinator = await startCoordinator('twoway');
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === initial);

    const fromDisk = '# Two Way\n\nedited on disk\n';
    writeFileSync(join(folder, `${doc}.md`), fromDisk, 'utf-8');
    await pollUntil(() => serverText(doc) === fromDisk);
    expect(fileText(`${doc}.md`)).toBe(serverText(doc));

    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);
    const fromServer = '# Two Way\n\nedited on server\n';
    editServer(client, fromServer);
    await pollUntil(() => fileText(`${doc}.md`) === fromServer);
    expect(fileText(`${doc}.md`)).toBe(serverText(doc));
  });

  test('a cloud edit to the first line of an unedited page that starts with a byte order mark lands on disk byte for byte', async () => {
    const doc = newDocName('bom');
    const initial = '\uFEFF# Title\n\nbody\n';
    await seedServerDoc(doc, initial);

    const coordinator = await startCoordinator('bom');
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === initial);

    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);
    const edited = '\uFEFF# Title edited\n\nbody\n';
    editServer(client, edited);
    await pollUntil(() => fileText(`${doc}.md`) === edited);
    expect(serverText(doc)).toBe(edited);
    expect(attentionEvents()).toEqual([]);
  });

  test('a disk edit made the moment a server edit lands on disk still reaches the server', async () => {
    const doc = newDocName('blindwrite');
    await seedServerDoc(doc, '# Blind\n\nseed\n');
    const fromServer = '# Blind\n\nfrom server\n';
    const fromDisk = '# Blind\n\nfrom server\n\nfrom disk\n';
    let wroteLocal = false;
    const coordinator = await startCoordinator('blindwrite', undefined, {
      onEvent: (event) => {
        events.push(event);
        if (
          !wroteLocal &&
          event.kind === 'materialized' &&
          event.docName === doc &&
          fileText(`${doc}.md`) === fromServer
        ) {
          wroteLocal = true;
          setTimeout(() => writeFileSync(join(folder, `${doc}.md`), fromDisk, 'utf-8'), 35);
        }
      },
    });
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) !== null);

    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);
    editServer(client, fromServer);
    await pollUntil(() => wroteLocal);
    await pollUntil(() => serverText(doc) === fromDisk, 10_000);
    expect(fileText(`${doc}.md`)).toBe(fromDisk);
  });

  test('a watcher snapshot read before a server edit landed on disk does not revert that edit', async () => {
    const doc = newDocName('stale-snapshot');
    const relPath = `${doc}.md`;
    const seeded = '# Stale\n\nseed\n';
    const fromServer = `${seeded}from server\n`;
    const notifications = watcherNotifications(folder);
    const release = Promise.withResolvers<void>();
    let delayed = Promise.resolve();
    let restoreBatch: (() => void) | undefined;
    const cleanup = () => {
      restoreBatch?.();
      restoreBatch = undefined;
      notifications.restore();
      release.resolve();
    };
    onTestFinished(cleanup);
    try {
      await seedServerDoc(doc, seeded);
      const coordinator = await startCoordinator('stale-snapshot');
      await coordinator.bindExisting(doc, relPath);
      await pollUntil(() => fileText(relPath) === seeded);
      const captured = Promise.withResolvers<Extract<FolderEvent, { content: string }>>();
      const actualBatch = SyncCoordinator.prototype.handleBatch;
      let intercepted = false;
      const batchSpy = vi
        .spyOn(SyncCoordinator.prototype, 'handleBatch')
        .mockImplementation(function (this: SyncCoordinator, batch) {
          const snapshot = batch.find(
            (event): event is Extract<FolderEvent, { content: string }> =>
              (event.kind === 'change' || event.kind === 'add') &&
              event.relPath === relPath &&
              event.content === seeded,
          );
          if (this === coordinator && !intercepted && snapshot !== undefined) {
            intercepted = true;
            delayed = release.promise.then(() => actualBatch.call(this, batch));
            captured.resolve(snapshot);
            return delayed;
          }
          return actualBatch.call(this, batch);
        });
      restoreBatch = () => batchSpy.mockRestore();
      notifications.notify('change', join(folder, relPath));
      notifications.notify('add', join(folder, relPath));
      await pollUntil(() => intercepted, 10_000, 25, 'the exact seeded watcher snapshot');
      const snapshot = await captured.promise;
      expect(snapshot.content).toBe(seeded);
      expect(snapshot.observation?.accounted).toBe(true);
      if (snapshot.observation === undefined)
        throw new Error('Expected an observed watcher snapshot');
      const custody = CustodyStore.open(join(stateDir, 'custody.db'));
      try {
        const key = { workspaceId: 'ws-stale-snapshot', docId: doc };
        expect(custody.readPublication(key)).toBeNull();
        expect(custody.readBase(key)?.baseBytes).toEqual(new TextEncoder().encode(seeded));
        expect(custody.readAcknowledgedFile(key)).toMatchObject(snapshot.observation.local.file);
      } finally {
        custody.close();
      }

      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      client.doc.transact(() => {
        client.ytext.insert(client.ytext.length, 'from server\n');
      });
      await pollUntil(() => fileText(relPath) === fromServer);

      const pushesBefore = eventsOfKind('pushed').length;
      release.resolve();
      await delayed;
      await pollUntil(() => fileText(relPath) === fromServer);
      expect(eventsOfKind('pushed').slice(pushesBefore)).toEqual([]);

      client.doc.transact(() => {
        client.ytext.insert(client.ytext.length, 'later\n');
      });
      const both = `${fromServer}later\n`;
      await pollUntil(() => fileText(relPath) === both && serverText(doc) === both, 15_000);
    } finally {
      cleanup();
      await delayed;
    }
  }, 60_000);

  test('reconcile catches a server edit when its source-change notification is missed', async () => {
    const doc = newDocName('missed-change');
    const initial = '# Missed Change\n\nseed\n';
    const updated = '# Missed Change\n\nupdated\n';
    await seedServerDoc(doc, initial);
    const observer = vi
      .spyOn(GuardedDocConnection.prototype, 'observeServerSourceChange')
      .mockImplementation(() => () => {});
    try {
      const coordinator = await startCoordinator('missed-change', 60_000);
      await coordinator.bindExisting(doc, `${doc}.md`);
      await pollUntil(() => fileText(`${doc}.md`) === initial);
      await pollUntil(() => coordinator.safetyStatus().phase === 'ready');
      await coordinator.releaseSettled;
      let lastGeneration = -1;
      await pollUntil(
        () => {
          const detail = coordinator.settlingDetail();
          const quiet =
            detail.phase === 'settled' &&
            detail.pendingRelevance === 0 &&
            detail.generation === lastGeneration;
          lastGeneration = detail.generation;
          return quiet;
        },
        15_000,
        300,
      );
      await coordinator.settled;
      expect(fileText(`${doc}.md`)).toBe(initial);

      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      editServer(client, updated);
      await pollUntil(() => serverText(doc) === updated);
      expect(fileText(`${doc}.md`)).toBe(initial);

      await pollUntil(async () => {
        await coordinator.reconcileServerIndex();
        return fileText(`${doc}.md`) === updated;
      }, 15_000);
      expect(fileText(`${doc}.md`)).toBe(updated);
    } finally {
      observer.mockRestore();
    }
  });

  test('file bytes equal the server Y.Text across 10 mixed edit bursts', async () => {
    const doc = newDocName('bursts');
    await seedServerDoc(doc, '# Bursts\n\nseed\n');

    const coordinator = await startCoordinator('bursts');
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === '# Bursts\n\nseed\n');

    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);

    for (let burst = 0; burst < 10; burst++) {
      const fromDisk = burst % 2 === 0;
      const body = `# Bursts\n\nburst ${burst} from ${fromDisk ? 'disk' : 'server'}\n`;
      const write = writeMixedBurst(
        doc,
        client,
        `burst ${burst}`,
        fromDisk ? 'disk' : 'server',
        body,
      );
      if (fromDisk) {
        await write.until('server', 15_000);
        await write.until('client', 15_000);
      } else {
        await write.until('disk', 15_000);
      }
      expect(fileText(`${doc}.md`)).toBe(body);
      expect(serverText(doc)).toBe(body);
    }
  }, 60_000);

  test('a mixed burst wait reports pushed without an acknowledgement when the disk push frames are discarded', async () => {
    const doc = newDocName('diagnostic');
    const seed = '# Diagnostic\n\nseed\n';
    const first = '# Diagnostic\n\nfirst\n';
    const held = '# Diagnostic\n\nheld\n';
    await seedServerDoc(doc, seed);
    let dropOutbound = false;
    let droppedFrames = 0;
    class DroppingSocket extends WebSocket {
      override send(
        data: Parameters<WebSocket['send']>[0],
        optionsOrCallback?: Parameters<WebSocket['send']>[1] | Parameters<WebSocket['send']>[2],
        callback?: Parameters<WebSocket['send']>[2],
      ): void {
        if (dropOutbound) {
          droppedFrames += 1;
          return;
        }
        if (typeof optionsOrCallback === 'function' || optionsOrCallback === undefined)
          super.send(data, optionsOrCallback);
        else super.send(data, optionsOrCallback, callback);
      }
    }
    const coordinator = await startCoordinator('diagnostic', undefined, {
      transport: {
        fetch: (input, init) => globalThis.fetch(input, init),
        WebSocketPolyfill: DroppingSocket,
      },
    });
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === seed);
    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);
    const acknowledged = writeMixedBurst(doc, client, 'burst 0', 'disk', first);
    await acknowledged.until('server', 15_000);
    await acknowledged.until('client', 15_000);
    await pollUntil(
      () => eventsOfKind('acked').some((event) => event.docName === doc),
      15_000,
      100,
      'the acknowledgement of burst 0',
    );
    try {
      dropOutbound = true;
      const pushesBefore = eventsOfKind('pushed').length;
      const stalled = writeMixedBurst(doc, client, 'burst 1', 'disk', held);
      await pollUntil(
        () => droppedFrames > 0 && eventsOfKind('pushed').length > pushesBefore,
        15_000,
        100,
        'a push of burst 1 and an outbound frame dropped after it',
      );
      await expect(stalled.until('server', 1_000)).rejects.toThrow(
        `pollUntil timed out after 1000ms waiting for burst 1 from disk to reach the server Y.Text; stalled stage: ${MIXED_STAGES.pushUnacknowledged}; observed: disk=${JSON.stringify(held)}, server=${JSON.stringify(first)}, client=${JSON.stringify(first)}; doc events since the write: pushed;`,
      );
    } finally {
      dropOutbound = false;
    }
  });

  test('a local create mints a server doc and a server create materializes a file', async () => {
    await startCoordinator('create', 300);

    const local = newDocName('create-local');
    const localBody = '# Local Create\n\nminted from disk\n';
    writeFileSync(join(folder, `${local}.md`), localBody, 'utf-8');
    await pollUntil(() => serverText(local) === localBody, 15_000);

    const remote = newDocName('create-remote');
    const remoteBody = '# Remote Create\n\nappeared on server\n';
    await seedServerDoc(remote, remoteBody);
    await pollUntil(() => fileText(`${remote}.md`) === remoteBody, 45_000);
  }, 60_000);

  test('a server rename still pairs correctly when many docs appear alongside it', async () => {
    const body = '# Wide\n\ncarried across the rename\n';
    const from = newDocName('wide-src');
    const listingGate = Promise.withResolvers<void>();
    let holdListing = false;
    let listingHeld = false;
    const releaseListing = () => {
      holdListing = false;
      listingGate.resolve();
    };
    listingGateReleases.add(releaseListing);
    await seedServerDoc(from, body);
    const transport: DaemonTransport = {
      fetch: async (input, init) => {
        if (holdListing && isBrainListing(input)) {
          listingHeld = true;
          await listingGate.promise;
        }
        return globalThis.fetch(input, init);
      },
    };
    const coordinator = await startCoordinator('wide', 2_000, { transport });
    await coordinator.bindExisting(from, `${from}.md`);
    await pollUntil(() => fileText(`${from}.md`) === body, 15_000);

    const batch = Array.from({ length: 12 }, (_, i) => ({
      name: newDocName(`wide-batch-${String(i).padStart(2, '0')}`),
      body: i % 5 === 0 ? '# Wide Batch\n\nshared body\n' : `# Wide Batch ${i}\n\nbody ${i}\n`,
    }));
    const to = newDocName('wide-dst');
    holdListing = true;
    const blockedReconcile = coordinator.reconcileServerIndex();
    try {
      await pollUntil(() => listingHeld, 15_000);
      await Promise.all(batch.map((doc) => seedServerDoc(doc.name, doc.body)));
      const res = await fetch(`${server.baseUrl}/api/rename-path`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: JSON.stringify({ kind: 'file', fromPath: from, toPath: to }),
      });
      expect(res.ok).toBe(true);
      await pollUntil(async () => {
        const names = await listServerDocs();
        return (
          !names.includes(from) &&
          names.includes(to) &&
          batch.every((doc) => names.includes(doc.name))
        );
      }, 45_000);
    } finally {
      releaseListing();
      listingGateReleases.delete(releaseListing);
      await blockedReconcile;
    }

    await pollUntil(() => fileText(`${to}.md`) === body, 45_000);
    expect(fileText(`${from}.md`)).toBeNull();
    expect(eventsOfKind('renamed')).toContainEqual({
      kind: 'renamed',
      from: `${from}.md`,
      to: `${to}.md`,
      direction: 'remote',
    });

    expect(existsSync(join(stateDir, 'trash'))).toBe(false);

    await pollUntil(() => batch.every((doc) => fileText(`${doc.name}.md`) === doc.body), 45_000);
    expect(readdirSync(folder).sort()).toEqual(
      [`${to}.md`, ...batch.map((doc) => `${doc.name}.md`)].sort(),
    );
  }, 90_000);

  test('a disk rename preserves the server document, composing with a prior remote edit', async () => {
    const from = newDocName('rename-src');
    await seedServerDoc(from, '# Rename\n\noriginal\n');
    const coordinator = await startCoordinator('rename', 300);
    await coordinator.bindExisting(from, `${from}.md`);
    await pollUntil(() => fileText(`${from}.md`) === '# Rename\n\noriginal\n');

    const client = await createTestClient(server.port, from, { skipInvariantWatcher: true });
    clients.push(client);
    const edited = '# Rename\n\nedited before rename\n';
    editServer(client, edited);
    await pollUntil(() => fileText(`${from}.md`) === edited, 15_000);
    await coordinator.reconcileServerIndex();

    const to = newDocName('rename-dst');
    writeFileSync(join(folder, `${to}.md`), edited, 'utf-8');
    rmSync(join(folder, `${from}.md`));
    await pollUntil(() => serverText(to) === edited, 15_000);
    expect(serverText(to)).toBe(edited);
    await pollUntil(async () => !(await listServerDocs()).includes(from), 15_000);
    await coordinator.reconcileServerIndex();

    const back = newDocName('rename-back');
    const res = await fetch(`${server.baseUrl}/api/rename-path`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ kind: 'file', fromPath: to, toPath: back }),
    });
    expect(res.ok).toBe(true);
    await pollUntil(
      () =>
        fileText(`${back}.md`) === edited &&
        eventsOfKind('renamed').some(
          (event) =>
            event.direction === 'remote' && event.from === `${to}.md` && event.to === `${back}.md`,
        ),
      15_000,
    );
    expect(fileText(`${to}.md`)).toBeNull();
    expect(existsSync(join(stateDir, 'trash'))).toBe(false);
  }, 60_000);

  test('a disk delete propagates and a server delete moves the file to a recoverable location', async () => {
    const local = newDocName('del-local');
    const localBody = '# Delete Local\n\nbody\n';
    await seedServerDoc(local, localBody);
    writeFileSync(join(folder, `${local}.md`), localBody, 'utf-8');
    const coordinator = await startCoordinator('del', 300);
    await coordinator.bindExisting(local, `${local}.md`);
    rmSync(join(folder, `${local}.md`));
    await pollUntil(() => !existsSync(join(server.contentDir, `${local}.md`)), 15_000);
    await pollUntil(async () => !(await listServerDocs()).includes(local), 15_000);

    const remote = newDocName('del-remote');
    const remoteBody = '# Delete Remote\n\nkeep me\n';
    await seedServerDoc(remote, remoteBody);
    await pollUntil(async () => (await listServerDocs()).includes(remote), 45_000);
    await coordinator.bindExisting(remote, `${remote}.md`);
    await pollUntil(() => fileText(`${remote}.md`) === remoteBody);

    const del = await fetch(`${server.baseUrl}/api/delete-path`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ kind: 'file', path: `${remote}.md` }),
    });
    expect(del.ok).toBe(true);
    await pollUntil(() => fileText(`${remote}.md`) === null, 15_000);

    const trashed = readdirSync(join(stateDir, 'trash'), { recursive: true }) as string[];
    const recovered = trashed
      .map((entry) => join(stateDir, 'trash', entry))
      .filter((abs) => existsSync(abs) && abs.endsWith(`${remote}.md`))
      .map((abs) => readFileSync(abs, 'utf-8'));
    expect(recovered).toContain(remoteBody);

    await pollUntil(() => eventsOfKind('deleted').some((e) => e.relPath === `${remote}.md`));
    const deletedEvents = eventsOfKind('deleted');
    expect(deletedEvents.find((e) => e.relPath === `${local}.md`)).toEqual({
      kind: 'deleted',
      relPath: `${local}.md`,
      direction: 'local',
      trashedPath: null,
    });
    const remoteTrash = deletedEvents.find((e) => e.relPath === `${remote}.md`)?.trashedPath;
    expect(remoteTrash?.startsWith(join(realpathSync(stateDir), 'trash'))).toBe(true);
    expect(readFileSync(remoteTrash ?? '', 'utf-8')).toBe(remoteBody);
  }, 60_000);

  test('a disk edit reports pushed and then acked once the server acknowledges it', async () => {
    const prefix = `ack-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const body = '# Ack\n\nseeded body\n';
    await seedServerDoc(doc, body);

    const coordinator = await startCoordinator(prefix, 60_000);
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === body);

    const edited = '# Ack\n\nedited on disk\n';
    writeFileSync(join(folder, `${doc}.md`), edited, 'utf-8');
    await pollUntil(() => serverText(doc) === edited, 15_000);
    await pollUntil(() => eventsOfKind('acked').length > 0, 15_000);

    const delivery = events.filter(
      (event) => (event.kind === 'pushed' || event.kind === 'acked') && event.docName === doc,
    );
    try {
      expect(delivery.map((event) => event.kind)).toEqual(['pushed', 'acked']);
      expect(eventsOfKind('pushed')[0]?.relPath).toBe(`${doc}.md`);
      expect(eventsOfKind('acked')[0]?.relPath).toBe(`${doc}.md`);
    } catch (error) {
      process.stderr.write(
        `${JSON.stringify({
          event: 'disk-edit-delivery-assertion',
          delivery: delivery.slice(-16),
          settling: coordinator.settlingDetail(),
          safety: coordinator.safety.status,
        })}\n`,
      );
      throw error;
    }
  }, 45_000);

  test('a queued disk edit after publication recovery reports only its real source write', async () => {
    const prefix = `ack-retry-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const relPath = `${doc}.md`;
    const body = '# Ack\n\nseeded body\n';
    const edited = '# Ack\n\nedited on disk\n';
    await seedServerDoc(doc, body);
    const notifications = watcherNotifications(folder);
    const coordinator = await startCoordinator(prefix, 60_000);
    await coordinator.bindExisting(doc, relPath);
    await coordinator.initialScanSettled;
    await coordinator.reconcileServerIndex();
    await pollUntil(() => fileText(relPath) === body);
    const incoming = '# Ack\n\npeer body\n';
    const peer = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(peer);
    let interrupt = true;
    const writePublication = CustodyStore.prototype.writePublication;
    const publication = vi
      .spyOn(CustodyStore.prototype, 'writePublication')
      .mockImplementation(function (this: CustodyStore, key, record) {
        writePublication.call(this, key, record);
        if (interrupt && key.docId === doc && record.publicationSucceeded) {
          interrupt = false;
          throw new Error('synthetic post-publication interruption');
        }
      });
    onTestFinished(() => publication.mockRestore());
    editServer(peer, incoming);
    await pollUntil(() => !interrupt && fileText(relPath) === incoming, 15_000);
    await pollUntil(() => coordinator.stuckDocs().some((row) => row.docName === doc), 15_000);
    const transitions: { before: string; after: string }[] = [];
    const originalTransact = GuardedDocConnection.prototype.transactSource;
    const transaction = vi
      .spyOn(GuardedDocConnection.prototype, 'transactSource')
      .mockImplementation(function (this: GuardedDocConnection, mutator) {
        const before = this.readSource();
        originalTransact.call(this, mutator);
        if (this.docName === doc) transitions.push({ before, after: this.readSource() });
      });
    onTestFinished(() => transaction.mockRestore());
    const pending = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      const key = { workspaceId: `ws-${prefix}`, docId: doc };
      expect(pending.readPublication(key)).toMatchObject({
        phase: 'published',
        publicationSucceeded: true,
        incomingBytes: new TextEncoder().encode(incoming),
      });
      expect(new TextDecoder().decode(pending.readBase(key)?.baseBytes)).toBe(body);
    } finally {
      pending.close();
    }
    const observed = vi.spyOn(coordinator, 'handleBatch');
    onTestFinished(() => observed.mockRestore());
    writeFileSync(join(folder, relPath), edited, 'utf-8');
    notifications.notify('change', join(folder, relPath));
    await pollUntil(
      () =>
        observed.mock.calls.some(([batch]) =>
          batch.some(
            (event) =>
              event.relPath === relPath &&
              (event.kind === 'add' || event.kind === 'change') &&
              event.content === edited,
          ),
        ),
      15_000,
    );
    observed.mockRestore();
    await settleFolder(coordinator);
    expect(coordinator.settlingDetail()).toMatchObject({ outboundOpen: true, pendingRelevance: 0 });
    await pollUntil(() => serverText(doc) === edited, 15_000);
    await pollUntil(() => eventsOfKind('acked').some((event) => event.docName === doc), 15_000);
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      const key = { workspaceId: `ws-${prefix}`, docId: doc };
      await coordinator.reconcileServerIndex();
      expect(coordinator.stuckDocs().filter((row) => row.docName === doc)).toEqual([]);
      expect(new TextDecoder().decode(custody.readBase(key)?.baseBytes)).toBe(edited);
      expect(fileText(relPath)).toBe(edited);
      expect(serverText(doc)).toBe(edited);
      expect(transitions).toEqual([{ before: incoming, after: edited }]);
      expect(
        events
          .filter(
            (event) => (event.kind === 'pushed' || event.kind === 'acked') && event.docName === doc,
          )
          .map((event) => event.kind),
      ).toEqual(['pushed', 'acked']);
    } finally {
      custody.close();
    }
  }, 45_000);

  test('the initial download reports scan progress and flags its materializations initial', async () => {
    const prefix = `scan-${crypto.randomUUID()}`;
    const docs = ['alpha', 'beta', 'gamma'].map((name) => ({
      docName: `${prefix}-${name}`,
      body: `# ${name}\n\nseeded on the server\n`,
    }));
    for (const doc of docs) await seedServerDoc(doc.docName, doc.body);
    await pollUntil(
      async () =>
        (await listServerDocs()).filter((name) => name.startsWith(prefix)).length === docs.length,
      45_000,
    );

    await startCoordinator(prefix, 300);
    await pollUntil(() => docs.every((doc) => fileText(`${doc.docName}.md`) === doc.body), 45_000);

    await pollUntil(() => eventsOfKind('server-index').length > 0, 15_000);
    const scans = eventsOfKind('scan');
    expect(scans.every((scan) => scan.total === 3)).toBe(true);
    expect(scans.map((scan) => scan.done)).toEqual([0, 1, 2, 3, 3]);
    expect(
      eventsOfKind('materialized')
        .filter((event) => event.initial)
        .map((event) => event.relPath)
        .sort(),
    ).toEqual(docs.map((doc) => `${doc.docName}.md`).sort());
    await pollUntil(() => eventsOfKind('server-index').length > 0, 15_000);
    expect(eventsOfKind('server-index')[0]?.total).toBe(3);
  }, 90_000);

  test('a server edit after the first reconcile materializes as a non-initial event', async () => {
    const prefix = `later-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const body = '# Later\n\nseeded on the server\n';
    await seedServerDoc(doc, body);
    await pollUntil(async () => (await listServerDocs()).includes(doc), 45_000);

    await startCoordinator(prefix, 300);
    await pollUntil(() => fileText(`${doc}.md`) === body, 45_000);
    await pollUntil(() => eventsOfKind('server-index').length > 0, 15_000);

    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);
    const edited = '# Later\n\nedited on the server\n';
    const materializedBeforeEdit = eventsOfKind('materialized').filter(
      (event) => event.docName === doc,
    ).length;
    editServer(client, edited);
    await pollUntil(
      () =>
        fileText(`${doc}.md`) === edited &&
        eventsOfKind('materialized').filter((event) => event.docName === doc).length >
          materializedBeforeEdit,
      15_000,
    );

    const materialized = eventsOfKind('materialized').filter((event) => event.docName === doc);
    expect(materialized.at(0)?.initial).toBe(true);
    expect(materialized.some((event) => !event.initial)).toBe(true);
    expect(materialized.every((event) => event.relPath === `${doc}.md`)).toBe(true);
  }, 90_000);

  test('an .mdx document materializes as .mdx rather than being flattened to .md', async () => {
    const prefix = `mdx-${crypto.randomUUID()}`;
    const doc = `${prefix}-page`;
    const body = '# Mdx\n\n<Callout type="note">Body.</Callout>\n';
    await seedServerDoc(doc, body, '.mdx');
    await pollUntil(async () => (await listServerDocs()).includes(doc), 45_000);

    await startCoordinator(prefix, 300);
    await pollUntil(
      () =>
        fileText(`${doc}.mdx`) === body &&
        eventsOfKind('materialized').some((event) => event.docName === doc),
      45_000,
    );

    expect(existsSync(join(folder, `${doc}.md`))).toBe(false);
    expect(
      eventsOfKind('materialized')
        .filter((event) => event.docName === doc)
        .every((event) => event.relPath === `${doc}.mdx`),
    ).toBe(true);
  }, 90_000);

  test('a server duplicate mirrors the copies onto disk with their Copy names', async () => {
    const prefix = `dupe-${crypto.randomUUID()}`;
    const doc = `${prefix}-source`;
    const body = '# Source\n\nseeded on the server\n';
    await seedServerDoc(doc, body);
    await pollUntil(async () => (await listServerDocs()).includes(doc), 45_000);

    await startCoordinator(prefix, 300);
    await pollUntil(() => fileText(`${doc}.md`) === body, 45_000);

    const duplicated = await fetch(`${server.baseUrl}/api/duplicate-path`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ kind: 'file', path: doc }),
    });
    expect(duplicated.status, await duplicated.clone().text()).toBe(200);
    const { path: copyName } = (await duplicated.json()) as { path: string };
    expect(copyName).toBe(`${doc} copy`);

    await pollUntil(
      () =>
        fileText(`${copyName}.md`) === body &&
        eventsOfKind('materialized').some((event) => event.docName === copyName),
      45_000,
    );
    expect(eventsOfKind('materialized').some((event) => event.relPath === `${copyName}.md`)).toBe(
      true,
    );
  }, 90_000);

  test('a transport auth failure reaches the listener and is unsubscribed on stop', async () => {
    const listeners = new Set<(error: DaemonAuthenticationError) => void>();
    const transport: DaemonTransport = {
      fetch: (input, init) => globalThis.fetch(input, init),
      onAuthFailure: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    const prefix = `authevt-${crypto.randomUUID()}`;
    const coordinator = await startCoordinator(prefix, 60_000, { transport });
    expect(listeners.size).toBe(1);

    for (const listener of listeners) listener(new DaemonAuthenticationError('credential expired'));
    expect(eventsOfKind('auth-error')).toEqual([
      { kind: 'auth-error', message: 'credential expired' },
    ]);

    await coordinator.stop();
    expect(listeners.size).toBe(0);
  }, 30_000);

  test('a server-info read that never answers holds start back only by the startup bound', async () => {
    let abortedAfterMs: number | null = null;
    const transport: DaemonTransport = {
      fetch: (input, init) => {
        if (!input.endsWith('/api/server-info')) return globalThis.fetch(input, init);
        const askedAt = Date.now();
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener(
            'abort',
            () => {
              abortedAfterMs = Date.now() - askedAt;
              reject(signal.reason);
            },
            { once: true },
          );
        });
      },
    };

    const startedAt = Date.now();
    await startCoordinator(`limits-hang-${crypto.randomUUID()}`, 60_000, { transport });

    expect(abortedAfterMs).toBeGreaterThanOrEqual(4_000);
    expect(abortedAfterMs).toBeLessThan(10_000);
    expect(Date.now() - startedAt).toBeLessThan(15_000);
    expect(eventsOfKind('error')).toEqual([
      expect.objectContaining({
        message: 'Folder sync is holding new changes until it can check the Cloud server again.',
      }),
    ]);
  }, 60_000);

  test('server-info is read at start and on a reconnect, never by the polling reconciles', async () => {
    let reads = 0;
    const transport: DaemonTransport = {
      fetch: (input, init) => {
        if (input.endsWith('/api/server-info')) reads++;
        return globalThis.fetch(input, init);
      },
    };

    const coordinator = await startCoordinator(`limits-reads-${crypto.randomUUID()}`, 200, {
      transport,
    });
    expect(reads).toBe(2);
    await coordinator.reconcileServerIndex();
    await wait(1_000);
    await coordinator.reconcileServerIndex();
    expect(reads).toBe(2);

    await coordinator.reconcileNow();
    expect(reads).toBe(3);
  }, 30_000);

  test('an edit that never reached the cloud survives a restart and is delivered on reconnect', async () => {
    const prefix = `undelivered-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const body = '# Undelivered\n\nseeded body\n';
    await seedServerDoc(doc, body);

    let dropOutbound = false;
    class DroppingSocket extends WebSocket {
      override send(
        data: Parameters<WebSocket['send']>[0],
        optionsOrCallback?: Parameters<WebSocket['send']>[1] | Parameters<WebSocket['send']>[2],
        callback?: Parameters<WebSocket['send']>[2],
      ): void {
        if (dropOutbound) return;
        if (typeof optionsOrCallback === 'function' || optionsOrCallback === undefined)
          super.send(data, optionsOrCallback);
        else super.send(data, optionsOrCallback, callback);
      }
    }
    const transport: DaemonTransport = {
      fetch: (input, init) => globalThis.fetch(input, init),
      WebSocketPolyfill: DroppingSocket,
    };

    const first = await startCoordinator(prefix, 60_000, { transport });
    await first.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === body);

    dropOutbound = true;
    const edited = '# Undelivered\n\nwritten while the socket was one-way\n';
    writeFileSync(join(folder, `${doc}.md`), edited, 'utf-8');
    await pollUntil(() => eventsOfKind('pushed').length > 0, 15_000);
    expect(serverText(doc)).toBe(body);
    expect(eventsOfKind('acked')).toEqual([]);
    await first.stop();

    dropOutbound = false;
    const afterRestart = events.length;
    await startCoordinator(prefix, 300, { transport });
    await pollUntil(() => serverText(doc) === edited, 30_000);
    expect(fileText(`${doc}.md`)).toBe(edited);

    await pollUntil(
      () => events.slice(afterRestart).some((event) => event.kind === 'acked'),
      15_000,
    );
    const recovery = events
      .slice(afterRestart)
      .filter(
        (event) => (event.kind === 'pushed' || event.kind === 'acked') && event.docName === doc,
      )
      .map((event) => event.kind);
    expect(recovery).toEqual(['pushed', 'acked']);
  }, 90_000);

  test('a cloud edit after the folder moves away never recreates the folder', async () => {
    const prefix = `remote-gone-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const body = '# Remote Gone\n\nseeded body\n';
    await seedServerDoc(doc, body);

    const coordinator = await startCoordinator(prefix, 60_000);
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === body);

    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);

    const moved = `${folder}-moved-remote`;
    renameSync(folder, moved);
    try {
      editServer(client, '# Remote Gone\n\nedited while the folder was elsewhere\n');
      await pollUntil(
        () => eventsOfKind('error').some((event) => event.message === FOLDER_MISSING),
        15_000,
      );
      await wait(1_000);
      expect(existsSync(folder)).toBe(false);
    } finally {
      renameSync(moved, folder);
    }
  }, 60_000);

  test('an initial download interrupted part-way isolates the file and finishes on the retry', async () => {
    const prefix = `retry-${crypto.randomUUID()}`;
    const docs = ['one', 'two', 'three'].map((name) => ({
      docName: `${prefix}-${name}`,
      body: `# ${name}\n\nseeded on the server\n`,
    }));
    for (const doc of docs) await seedServerDoc(doc.docName, doc.body);
    await pollUntil(
      async () =>
        (await listServerDocs()).filter((name) => name.startsWith(prefix)).length === docs.length,
      45_000,
    );

    let failTarget: string | null = docs[1]?.docName ?? null;
    const transport: DaemonTransport = {
      fetch: async (input, init) => {
        const target = failTarget;
        if (target !== null && input.includes(encodeURIComponent(target))) {
          return new Response('interrupted', { status: 500 });
        }
        return globalThis.fetch(input, init);
      },
    };

    await startCoordinator(prefix, 300, { transport });
    await pollUntil(() => eventsOfKind('doc-stuck').length > 0, 30_000);
    const interrupted = docs.filter((doc) => fileText(`${doc.docName}.md`) === doc.body);
    expect(interrupted.length).toBeLessThan(docs.length);
    expect(eventsOfKind('doc-stuck')[0]).toMatchObject({
      docName: docs[1]?.docName,
      relPath: `${docs[1]?.docName}.md`,
      owner: 'system',
    });
    expect(eventsOfKind('error')).toEqual([]);
    expect(eventsOfKind('scan').at(-1)).toEqual({ kind: 'scan', done: 3, total: 3 });

    failTarget = null;
    await pollUntil(() => docs.every((doc) => fileText(`${doc.docName}.md`) === doc.body), 45_000);
    await pollUntil(() => eventsOfKind('doc-unstuck').length > 0, 30_000);
    expect(eventsOfKind('doc-unstuck')[0]?.docName).toBe(docs[1]?.docName);
  }, 120_000);

  test('watcher events after the bound folder moves away are dropped, not turned into cloud deletes', async () => {
    const prefix = `gone-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const body = '# Gone\n\nseeded body\n';
    await seedServerDoc(doc, body);

    await pollUntil(async () => (await listServerDocs()).includes(doc), 45_000);

    const coordinator = await startCoordinator(prefix, 60_000);
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === body);

    const moved = `${folder}-moved`;
    const orphaned = {
      kind: 'unlink' as const,
      relPath: `${doc}.md`,
      absPath: join(folder, `${doc}.md`),
    };
    renameSync(folder, moved);
    try {
      await coordinator.handleBatch([orphaned]);
      await coordinator.handleBatch([orphaned]);

      expect(await listServerDocs()).toContain(doc);
      expect(serverText(doc)).toBe(body);
      expect(eventsOfKind('error').map((event) => event.message)).toEqual([FOLDER_MISSING]);
    } finally {
      renameSync(moved, folder);
    }
  }, 45_000);

  test('a push made while the socket is down is acked only once the server has it', async () => {
    const prefix = `recon-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const body = '# Reconnect\n\nseeded body\n';
    await seedServerDoc(doc, body);

    const sockets: WebSocket[] = [];
    class TrackedSocket extends WebSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    }
    const transport: DaemonTransport = {
      fetch: (input, init) => globalThis.fetch(input, init),
      WebSocketPolyfill: TrackedSocket,
    };
    const serverTextAtAck: Array<string | null> = [];

    const coordinator = await startCoordinator(prefix, 60_000, {
      transport,
      onEvent: (event) => {
        events.push(event);
        if (event.kind === 'acked') serverTextAtAck.push(serverText(doc));
      },
    });
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === body);
    const openedBefore = sockets.length;
    expect(openedBefore).toBeGreaterThan(0);

    for (const socket of sockets) socket.terminate();
    const edited = '# Reconnect\n\nreconnect-edit\n';
    writeFileSync(join(folder, `${doc}.md`), edited, 'utf-8');

    await pollUntil(() => eventsOfKind('pushed').length > 0, 15_000);
    await pollUntil(() => sockets.length > openedBefore, 30_000);
    await pollUntil(() => eventsOfKind('acked').length > 0, 30_000);

    expect(serverTextAtAck.length).toBeGreaterThan(0);
    expect(serverTextAtAck.every((text) => text?.includes('reconnect-edit') === true)).toBe(true);
    await pollUntil(() => serverText(doc) === edited, 15_000);
  }, 90_000);

  function listingSplice(rewrite: (items: unknown[]) => unknown[]): {
    transport: DaemonTransport;
    splices: () => number;
  } {
    let splices = 0;
    const transport: DaemonTransport = {
      fetch: async (input, init) => {
        const response = await globalThis.fetch(input, init);
        if (!isBrainListing(input)) return response;
        splices += 1;
        return rewriteListingPage(response, (page) => ({ ...page, items: rewrite(page.items) }));
      },
    };
    return { transport, splices: () => splices };
  }

  test('a listed upload that has not completed materializes nothing, and a dropped png mints nothing', async () => {
    const prefix = `assetrow-${crypto.randomUUID()}`;
    const doc = `${prefix}-note`;
    const body = '# Asset Row\n\nseeded body\n';
    await seedServerDoc(doc, body);
    await pollUntil(async () => (await listServerDocs()).includes(doc), 45_000);

    const assetRow = {
      kind: 'asset',
      id: crypto.randomUUID(),
      brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
      path: `${prefix}-beach.png`,
      createdAt: new Date(1_700_000_000_000).toISOString(),
      updatedAt: new Date(1_700_000_000_000).toISOString(),
      size: 2048,
      contentType: null,
      assetClass: 'png',
      mediaKind: 'image',
      sha256: null,
      etag: null,
      executable: false,
      status: 'uploading',
      assetReason: null,
    };
    const { transport, splices } = listingSplice((items) => [...items, assetRow]);

    const coordinator = await startCoordinator(prefix, 400, { transport });
    await coordinator.reconcileServerIndex();
    await pollUntil(() => fileText(`${doc}.md`) === body, 30_000);

    const dropped = `${prefix}-drop.png`;
    writeFileSync(join(folder, dropped), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]));
    await wait(1_500);
    await coordinator.reconcileServerIndex();
    await coordinator.reconcileServerIndex();

    expect(splices()).toBeGreaterThan(0);
    expect(readdirSync(folder).filter(isUnhiddenOrPublicationArtifact).sort()).toEqual([
      dropped,
      `${doc}.md`,
    ]);
    expect((await listServerDocs()).filter((name) => name.startsWith(prefix))).toEqual([doc]);
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      expect(custody.assets.settlements(`ws-${prefix}`)).toEqual([]);
      expect(custody.findMappingByPath(`ws-${prefix}`, dropped)).toBeNull();
    } finally {
      custody.close();
    }
    expect(eventsOfKind('scan').at(-1)).toEqual({ kind: 'scan', done: 1, total: 1 });
    expect(eventsOfKind('error')).toEqual([]);
  }, 90_000);

  test('an incomplete listing moves nothing on either lane, and a well-formed one still does', async () => {
    const prefix = `incomplete-${crypto.randomUUID()}`;
    const doc = `${prefix}-note`;
    const body = '# Incomplete\n\nseeded body\n';
    await seedServerDoc(doc, body);
    await pollUntil(async () => (await listServerDocs()).includes(doc), 45_000);

    const asset = `${prefix}-keep.png` as RelPath;
    const assetBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x01]);
    writeFileSync(join(folder, asset), assetBytes);
    const info = lstatSync(join(folder, asset), { bigint: true });
    const settled = {
      assetId: crypto.randomUUID() as AssetId,
      relPath: asset,
      sha256: sha256Bytes(assetBytes),
      byteLength: assetBytes.byteLength,
      hints: { ino: fileIdOf(info), size: Number(info.size), mtimeMs: statMtimeMs(info) },
    };
    const seeded = CustodyStore.open(join(stateDir, 'custody.db'), { logger: silent });
    seeded.assets.settle(`ws-${prefix}`, settled);
    seeded.close();
    const assetRow = {
      kind: 'asset',
      id: settled.assetId,
      brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
      path: asset,
      createdAt: new Date(1_700_000_000_000).toISOString(),
      updatedAt: new Date(1_700_000_000_000).toISOString(),
      size: settled.byteLength,
      contentType: 'image/png',
      assetClass: 'png',
      mediaKind: 'image',
      sha256: settled.sha256,
      etag: null,
      executable: false,
      status: 'complete',
      assetReason: null,
    };

    let serve: 'complete' | 'empty' | 'malformed' | 'without-asset' = 'complete';
    const transport: DaemonTransport = {
      fetch: async (input, init) => {
        const response = await globalThis.fetch(input, init);
        if (!isBrainListing(input)) return response;
        return rewriteListingPage(response, (page) => {
          if (serve === 'empty') return {};
          if (serve === 'malformed')
            return { ...page, items: [...page.items, { ...assetRow, sha256: 'torn' }] };
          if (serve === 'without-asset') return page;
          return { ...page, items: [...page.items, assetRow] };
        });
      },
    };

    const coordinator = await startCoordinator(prefix, 60_000, { transport });
    await coordinator.reconcileServerIndex();
    await pollUntil(() => fileText(`${doc}.md`) === body, 30_000);

    for (const incomplete of ['empty', 'malformed'] as const) {
      serve = incomplete;
      for (let tick = 0; tick < 4; tick++) {
        await coordinator.reconcileServerIndex();
        await wait(150);
      }
    }
    expect(coordinator.reachable).toBe(false);
    expect(
      eventsOfKind('error').filter((event) => event.message.includes('on this computer')),
    ).toEqual([]);

    expect(fileText(`${doc}.md`)).toBe(body);
    expect(new Uint8Array(readFileSync(join(folder, asset)))).toEqual(assetBytes);
    expect((await listServerDocs()).filter((name) => name.startsWith(prefix))).toEqual([doc]);
    expect(eventsOfKind('deleted')).toEqual([]);
    expect(eventsOfKind('notice')).toEqual([]);

    serve = 'without-asset';
    await coordinator.reconcileServerIndex();
    await pollUntil(async () => {
      await coordinator.reconcileServerIndex();
      return !existsSync(join(folder, asset));
    }, 30_000);

    expect(eventsOfKind('deleted').map(({ relPath, direction }) => [relPath, direction])).toEqual([
      [asset, 'remote'],
    ]);
    expect(fileText(`${doc}.md`)).toBe(body);
  }, 90_000);

  test('against a server that holds no text documents, a cloud document with an empty extension stays in the cloud, and one with .md materializes (R25)', async () => {
    const prefix = `docext-${crypto.randomUUID()}`;
    const notes = `${prefix}-notes.txt`;
    const plan = `${prefix}-plan.txt`;
    const junk = `${prefix}-junk.png`;
    await seedServerDoc(notes, 'plain text notes\n');
    await seedServerDoc(plan, '# Plan\n\nmarkdown about a txt file\n');
    await seedServerDoc(junk, 'mangled bytes minted before routing\n');
    await pollUntil(async () => {
      const names = await listServerDocs();
      return [notes, plan, junk].every((name) => names.includes(name));
    }, 45_000);

    const { transport } = listingSplice((documents) =>
      documents.map((row) => {
        const path = (row as { path?: unknown }).path;
        return path === `${notes}.md` || path === `${junk}.md`
          ? { ...(row as object), path: String(path).slice(0, -'.md'.length), documentType: 'text' }
          : row;
      }),
    );

    const coordinator = await startCoordinator(prefix, 60_000, { transport });
    await coordinator.reconcileServerIndex();
    await pollUntil(() => fileText(`${plan}.md`) !== null, 30_000);

    expect(fileText(`${plan}.md`)).toBe('# Plan\n\nmarkdown about a txt file\n');
    expect(readdirSync(folder).filter(isUnhiddenOrPublicationArtifact).sort()).toEqual([
      `${plan}.md`,
    ]);
    expect(await listServerDocs()).toContain(notes);
    expect(eventsOfKind('scan').at(-1)).toEqual({ kind: 'scan', done: 1, total: 1 });
  }, 90_000);

  test('against a server that holds no text documents, a code file stays local with no stuck row while a page beside it syncs', async () => {
    const prefix = `localcode-${crypto.randomUUID()}`;
    const code = `${prefix}-app.ts`;
    const codeBytes = 'export const ready = true;\n';
    const page = `${prefix}-notes`;
    const pageBody = '# Notes\n\nwritten before the folder was bound\n';
    writeFileSync(join(folder, code), codeBytes, 'utf-8');
    writeFileSync(join(folder, `${page}.md`), pageBody, 'utf-8');

    const coordinator = await startCoordinator(prefix, 60_000);
    await coordinator.initialScanSettled;
    await pollUntil(async () => (await listServerDocs()).includes(page), 30_000);

    expect(serverText(page)).toBe(pageBody);
    expect(coordinator.stuckDocs()).toEqual([]);
    expect(attentionEvents()).toEqual([]);
    expect((await listServerDocs()).filter((name) => name.startsWith(prefix))).toEqual([page]);
    expect(readdirSync(folder).filter(isUnhiddenOrPublicationArtifact).sort()).toEqual([
      code,
      `${page}.md`,
    ]);
    expect(fileText(code)).toBe(codeBytes);
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      expect(custody.findMappingByPath(`ws-${prefix}`, code)).toBeNull();
      expect(custody.assets.settlements(`ws-${prefix}`)).toEqual([]);
    } finally {
      custody.close();
    }
  }, 90_000);

  test('a bound document whose listing row the router skips stays on disk and in the cloud', async () => {
    const prefix = `skipped-${crypto.randomUUID()}`;
    const license = `${prefix}-LICENSE`;
    const body = 'Permission is hereby granted, free of charge.\n';
    await seedServerDoc(license, body);
    await pollUntil(async () => (await listServerDocs()).includes(license), 45_000);

    let bareExtension = false;
    const { transport } = listingSplice((documents) =>
      documents.map((row) =>
        bareExtension && (row as { path?: unknown }).path === `${license}.md`
          ? { ...(row as object), path: license, documentType: 'text' }
          : row,
      ),
    );
    const coordinator = await startCoordinator(prefix, 60_000, { transport });
    await coordinator.reconcileServerIndex();
    await pollUntil(() => fileText(`${license}.md`) === body, 30_000);

    bareExtension = true;
    for (let tick = 0; tick < 10; tick++) await coordinator.reconcileServerIndex();

    expect(fileText(`${license}.md`)).toBe(body);
    expect(readdirSync(folder).filter(isUnhiddenOrPublicationArtifact).sort()).toEqual([
      `${license}.md`,
    ]);
    expect(readFileSync(join(server.contentDir, `${license}.md`), 'utf-8')).toBe(body);
    expect((await listServerDocs()).filter((name) => name.startsWith(prefix))).toEqual([license]);
    expect(eventsOfKind('notice')).toEqual([]);
  }, 90_000);

  test('a thousand-row listing costs one claimed-folds query per reconcile, not one per row', async () => {
    const prefix = `rowcost-${crypto.randomUUID()}`;
    const doc = `${prefix}-note`;
    const body = '# Row Cost\n\nseeded body\n';
    await seedServerDoc(doc, body);
    await pollUntil(async () => (await listServerDocs()).includes(doc), 45_000);

    let padded = true;
    const padding = Array.from({ length: 1_000 }, (_, index) => ({
      kind: 'document',
      id: crypto.randomUUID(),
      brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
      path: `${prefix}-LICENSE-${index}`,
      documentType: 'text',
      version: '1.1',
      executable: false,
    }));
    const paddingFolds = new Set(padding.map(({ path }) => pathFold(path)));
    const deliveredPaddingRows = { padded: [] as number[], bare: [] as number[] };
    const conditionalRequests = { padded: [] as boolean[], bare: [] as boolean[] };
    let measuredSample: 'padded' | 'bare' | undefined;
    const transport: DaemonTransport = {
      fetch: async (input, init) => {
        const response = await globalThis.fetch(input, init);
        if (!isBrainListing(input)) return response;
        if (measuredSample)
          conditionalRequests[measuredSample].push(new Headers(init?.headers).has('if-none-match'));
        return rewriteListingPage(response, (page) => {
          const items = padded ? [...page.items, ...padding] : page.items;
          if (measuredSample) {
            deliveredPaddingRows[measuredSample].push(
              items.filter(
                (item) =>
                  typeof item === 'object' &&
                  item !== null &&
                  'path' in item &&
                  typeof item.path === 'string' &&
                  paddingFolds.has(pathFold(item.path)),
              ).length,
            );
          }
          return { ...page, items };
        });
      },
    };
    const notifications = watcherNotifications(folder);
    const coordinator = await startCoordinator(prefix, 60_000, { transport });
    notifications.restore();
    const watched = vi.spyOn(coordinator, 'handleBatch');
    await coordinator.reconcileServerIndex();
    await pollUntil(() => fileText(`${doc}.md`) === body, 30_000);
    notifications.notify('change', join(folder, `${doc}.md`));
    await pollUntil(
      () => watched.mock.calls.some(([batch]) => batch.some((e) => e.relPath === `${doc}.md`)),
      10_000,
    );
    watched.mockRestore();
    await notifications.stop();
    await coordinator.handleBatch([]);

    await coordinator.bindExisting(doc, `${doc}.md`);
    const boundFold = pathFold(`${doc}.md`);
    const byFold = vi.spyOn(AssetCustody.prototype, 'byFold');
    const settlements = vi.spyOn(AssetCustody.prototype, 'settlements');
    try {
      let paddedBoundCalls = 0;
      let bareBoundCalls = 0;
      const reconcileCost = async (
        sample: 'padded' | 'bare',
      ): Promise<{ byFold: number; settlements: number }> => {
        byFold.mockClear();
        settlements.mockClear();
        measuredSample = sample;
        for (let tick = 0; tick < 3; tick++) await coordinator.reconcileServerIndex();
        measuredSample = undefined;
        const boundCalls = byFold.mock.calls.filter(
          ([workspaceId, fold]) => workspaceId === coordinator.workspaceId && fold === boundFold,
        ).length;
        if (sample === 'padded') paddedBoundCalls = boundCalls;
        else bareBoundCalls = boundCalls;
        return {
          byFold: byFold.mock.calls.filter(
            ([workspaceId, fold]) =>
              workspaceId === coordinator.workspaceId && paddingFolds.has(fold),
          ).length,
          settlements: settlements.mock.calls.filter(
            ([workspaceId]) => workspaceId === coordinator.workspaceId,
          ).length,
        };
      };
      const paddedCost = await reconcileCost('padded');
      padded = false;
      const bareCost = await reconcileCost('bare');

      expect(deliveredPaddingRows.padded.length).toBeGreaterThan(0);
      expect(deliveredPaddingRows.bare.length).toBeGreaterThan(0);
      expect(deliveredPaddingRows.padded.every((count) => count === padding.length)).toBe(true);
      expect(deliveredPaddingRows.bare.every((count) => count === 0)).toBe(true);
      expect(conditionalRequests.padded).not.toContain(true);
      expect(conditionalRequests.bare).not.toContain(true);
      expect(paddedBoundCalls).toBeGreaterThan(0);
      expect(bareBoundCalls).toBeGreaterThan(0);
      expect(paddedCost.settlements).toBe(6);
      expect(paddedCost.byFold).toBe(0);
      expect(paddedCost).toEqual(bareCost);
    } finally {
      byFold.mockRestore();
      settlements.mockRestore();
    }
    expect(readdirSync(folder).filter(isUnhiddenOrPublicationArtifact).sort()).toEqual([
      `${doc}.md`,
    ]);
    expect(eventsOfKind('server-index').at(-1)).toEqual({ kind: 'server-index', total: 1 });
  }, 90_000);

  test('a custody read that throws at the top of an asset tick surfaces an error and keeps ticking', async () => {
    const prefix = `assettick-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const body = '# Asset tick\n\nseeded body\n';
    await seedServerDoc(doc, body);
    const coordinator = await startCoordinator(prefix, 60_000);
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === body, 30_000);

    const boom = new Error('custody read failed inside the asset tick');
    const holds = vi.spyOn(AssetCustody.prototype, 'holds').mockImplementation(() => {
      throw boom;
    });
    try {
      await coordinator.reconcileServerIndex();
    } finally {
      holds.mockRestore();
    }

    expect(eventsOfKind('error').map((event) => event.message)).toContain(boom.message);

    const indexedBefore = eventsOfKind('server-index').length;
    await coordinator.reconcileServerIndex();
    expect(eventsOfKind('server-index').length).toBeGreaterThan(indexedBefore);
  }, 90_000);

  test('an onEvent listener that throws on every event does not stall the sync loop', async () => {
    const prefix = `throws-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const body = '# Throwing\n\nseeded body\n';
    await seedServerDoc(doc, body);

    const coordinator = await startCoordinator(prefix, 300, {
      onEvent: () => {
        throw new Error('listener exploded');
      },
    });
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === body, 15_000);

    const edited = '# Throwing\n\nedited on disk\n';
    writeFileSync(join(folder, `${doc}.md`), edited, 'utf-8');
    await pollUntil(() => serverText(doc) === edited, 15_000);
    expect(fileText(`${doc}.md`)).toBe(edited);
  }, 45_000);

  test('a zero-byte rewrite of a synced doc does not propagate a whole-doc delete', async () => {
    const doc = newDocName('empty');
    const body = '# Substantial\n\nthis document has real content that must not vanish\n';
    await seedServerDoc(doc, body);
    const coordinator = await startCoordinator('empty');
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(
      () =>
        fileText(`${doc}.md`) === body &&
        eventsOfKind('materialized').some((event) => event.docName === doc),
    );

    writeFileSync(join(folder, `${doc}.md`), '', 'utf-8');
    await pollUntil(() => fileText(`${doc}.md`) === body, 15_000);
    expect(serverText(doc)).toBe(body);
  }, 30_000);

  test('a burst of one-character server transactions materializes once, not once per keystroke', async ({
    signal,
  }) => {
    const prefix = `burst-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const body = '# Burst\n\nseeded body\n';
    const delivered: string[] = [];
    let deliverSourceChange = (listener: () => void) => listener();
    const observeSourceChange = GuardedDocConnection.prototype.observeServerSourceChange;
    const sourceObserver = vi
      .spyOn(GuardedDocConnection.prototype, 'observeServerSourceChange')
      .mockImplementation(function (this: GuardedDocConnection, listener) {
        return observeSourceChange.call(this, () => {
          deliverSourceChange(listener);
          delivered.push(this.readSource());
        });
      });
    onTestFinished(() => sourceObserver.mockRestore());
    await seedServerDoc(doc, body);

    const coordinator = await startCoordinator(prefix, 60_000);
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === body);

    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);
    await coordinator.rescan();
    signal.throwIfAborted();
    const settled = events.length;
    delivered.length = 0;
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
      fakeNodeBuiltins: false,
      shouldClearNativeTimers: true,
    });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const controlledSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = realSetTimeout;
    deliverSourceChange = (listener) => {
      const previousSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = controlledSetTimeout;
      try {
        listener();
      } finally {
        globalThis.setTimeout = previousSetTimeout;
      }
    };
    const sentence = 'hello world';
    let typed = '';
    for (const character of sentence) {
      signal.throwIfAborted();
      typed += character;
      client.doc.transact(() => {
        client.ytext.insert(client.ytext.length, character);
      });
      await pollUntil(() => serverText(doc) === body + typed, 5_000, 1);
      await pollUntil(() => delivered.at(-1) === body + typed, 5_000, 1);
      signal.throwIfAborted();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(0);
      await coordinator.handleBatch([]);
    }
    signal.throwIfAborted();
    expect(delivered).toEqual(
      Array.from(sentence, (_, index) => body + sentence.slice(0, index + 1)),
    );
    await vi.runOnlyPendingTimersAsync();
    await coordinator.handleBatch([]);

    const burstMaterializations = events
      .slice(settled)
      .filter((event) => event.kind === 'materialized' && event.docName === doc);
    expect(fileText(`${doc}.md`)).toBe(body + sentence);
    expect(fileText(`${doc}.md`)).toBe(serverText(doc));
    expect(burstMaterializations).toHaveLength(1);
  }, 60_000);

  test('an atomic rewrite and a typed burst leave the doc converged and raise nothing', async () => {
    const prefix = `clean-${crypto.randomUUID()}`;
    const doc = `${prefix}-seed`;
    const body = '# Clean Round Trip\n\nseeded on the server for the local folder\n';
    await seedServerDoc(doc, body);
    await pollUntil(async () => (await listServerDocs()).includes(doc), 45_000);

    await startCoordinator(prefix, 300);
    await pollUntil(() => fileText(`${doc}.md`) === body, 45_000);

    const rewritten = `${body}\nadded by the person, written atomically\n`;
    atomicWriteOverTrackedPath(`${doc}.md`, rewritten);
    await pollUntil(() => serverText(doc) === rewritten, 15_000);

    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);
    const sentence = 'typed by an agent';
    await typeIntoServerDoc(client, sentence);
    await pollUntil(() => {
      const onDisk = fileText(`${doc}.md`);
      return onDisk === serverText(doc) && (onDisk?.includes(sentence) ?? false);
    }, 20_000);

    const appeared = `${prefix}-appeared`;
    const appearedBody = '# Appeared\n\ncreated on the server after the burst\n';
    await seedServerDoc(appeared, appearedBody);
    await pollUntil(() => fileText(`${appeared}.md`) === appearedBody, 45_000);

    await wait(1_500);
    expect(attentionEvents()).toEqual([]);
    expect(fileText(`${doc}.md`)).toBe(serverText(doc));
  }, 120_000);

  test('a watcher batch that lands after stop() is dropped instead of reading the closed custody store', async () => {
    const doc = newDocName('late-batch');
    const relPath = `${doc}.md`;
    const body = '# Late\n\nbody\n';
    await seedServerDoc(doc, body);

    const coordinator = await startCoordinator('late-batch');
    await coordinator.bindExisting(doc, relPath);
    await pollUntil(() => fileText(relPath) === body, 15_000);
    await coordinator.stop();

    await expect(
      coordinator.handleBatch([
        { kind: 'change', relPath, absPath: join(folder, relPath), content: `${body}late\n` },
      ]),
    ).resolves.toBeUndefined();
    expect(serverText(doc)).toBe(body);
  }, 60_000);

  test('an emptying that happens while stopped is refused by recovery, not dropped', async () => {
    const doc = newDocName('recover-empty');
    const body = '# Substantial\n\nthis document has real content that must not vanish\n';
    await seedServerDoc(doc, body);

    const first = await startCoordinator('recover-empty');
    await first.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === body);
    await first.stop();

    writeFileSync(join(folder, `${doc}.md`), '', 'utf-8');

    const second = await startCoordinator('recover-empty');
    await pollUntil(() => fileText(`${doc}.md`) === body, 15_000);
    expect(serverText(doc)).toBe(body);

    await second.stop();
    const custody = CustodyStore.open(join(realpathSync(stateDir), 'custody.db'));
    try {
      const conflicts = custody.readConflicts({
        workspaceId: 'ws-recover-empty',
        docId: doc,
      });
      expect(conflicts.map((c) => c.reason)).toContain('suspect-emptying');
    } finally {
      custody.close();
    }
  }, 60_000);
});
