import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { CollaborationLiveness } from '@inkeep/openknowledge-core/collaboration-liveness';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import {
  awaitFileWatcherIndexed,
  createTestClient,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  recheckLocalFiles,
  type TestClient,
  type TestServer,
  wait,
} from '../../app/tests/integration/test-harness.ts';
import { listedDocumentName } from './asset-http.ts';
import { bindGuardedDoc, type GuardedDocConnection, ResidentLimitError } from './doc-connection.ts';
import { FAILURE_FIXTURES } from './failure-classes.ts';
import {
  cloudDocumentText,
  isBrainListing,
  listBrainEntries,
  rewriteListingPage,
} from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import type { ServerChangeFeed } from './server-change-feed.ts';
import * as changeFeed from './server-change-feed.ts';
import { SyncCoordinator, type SyncCoordinatorConfig } from './sync-coordinator.ts';
import { DaemonAuthenticationError, type DaemonTransport } from './transport.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('document sockets the daemon holds against the real server', () => {
  let folder: string;
  let stateDir: string;
  const coordinators: SyncCoordinator[] = [];
  const clients: TestClient[] = [];
  const connections: GuardedDocConnection[] = [];
  const silent = createDaemonLogger('idle-bindings', { level: 'silent' });

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-idle-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-idle-state-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const connection of connections.splice(0)) connection.destroy();
    for (const client of clients.splice(0)) await client.cleanup();
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  async function startCoordinator(
    prefix: string,
    overrides: Partial<SyncCoordinatorConfig> = {},
  ): Promise<SyncCoordinator> {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${prefix}`,
      stateDir,
      holdbackMs: 25,
      syncTimeoutMs: 15_000,
      logger: silent,
      docFilter: (name) => name.startsWith(prefix),
      ...overrides,
    });
    coordinators.push(coordinator);
    return coordinator;
  }

  function fileText(relPath: string): string | null {
    const abs = join(folder, relPath);
    return existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
  }

  async function serverText(docName: string): Promise<string | null> {
    return cloudDocumentText(server.baseUrl, docName);
  }

  function serverSockets(docName: string): number {
    return getServerState(server, docName)?.connectionCount ?? 0;
  }

  function revisionTransport(revisions: ReadonlyMap<string, number>): DaemonTransport {
    return {
      async fetch(input, init) {
        const upstream = await globalThis.fetch(input, init);
        if (!isBrainListing(input)) return upstream;
        return rewriteListingPage(upstream, (page) => ({
          ...page,
          items: page.items.map((entry) => {
            const docName =
              entry.kind === 'document' ? listedDocumentName(entry.path, entry.documentType) : null;
            const revision = docName === null ? undefined : revisions.get(docName);
            return revision === undefined ? entry : { ...entry, version: `rev-${revision}` };
          }),
        }));
      },
    };
  }

  async function localEdit(
    coordinator: SyncCoordinator,
    docName: string,
    body: string,
  ): Promise<void> {
    writeFileSync(join(folder, `${docName}.md`), body, 'utf-8');
    await pollUntil(async () => {
      if ((await serverText(docName)) === body) return true;
      await coordinator.rescan();
      return (await serverText(docName)) === body;
    }, 30_000);
  }

  async function createServerDoc(docName: string): Promise<void> {
    const created = await fetch(`${server.baseUrl}/api/create-page`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ path: `${docName}.md` }),
    });
    expect(created.ok, await created.text()).toBe(true);
  }

  async function cloudEdit(docName: string, body: string): Promise<void> {
    const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
    clients.push(client);
    client.doc.transact(() => {
      client.ytext.delete(0, client.ytext.length);
      client.ytext.insert(0, body);
    });
    await pollUntil(async () => (await serverText(docName)) === body, 20_000);
  }

  test.each(['capability authentication', 'change-feed startup'])(
    'failed %s releases the brain owner and allows a fresh start',
    async (stage) => {
      const error = new DaemonAuthenticationError();
      if (stage === 'change-feed startup')
        vi.spyOn(changeFeed, 'openServerChangeFeed').mockImplementationOnce(() => {
          throw error;
        });
      await expect(
        startCoordinator(
          'failed-start',
          stage === 'capability authentication'
            ? {
                transport: {
                  fetch: async () => {
                    throw error;
                  },
                },
              }
            : {},
        ),
      ).rejects.toBe(error);
      const coordinator = await startCoordinator('failed-start');
      await coordinator.initialScanSettled;
      await coordinator.stop();
    },
  );

  test('heartbeats preserve the default 20 second document release and discover once per brain', async () => {
    const prefix = `heartbeat-idle-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-doc`;
    await createServerDoc(docName);
    let configReads = 0;
    const heartbeats = vi.spyOn(HocuspocusProvider.prototype, 'forceSync');
    const coordinator = await startCoordinator(prefix, {
      transport: {
        fetch: (input, init) => {
          if (new URL(input).pathname === '/api/config') configReads += 1;
          return fetch(input, init);
        },
      },
    });
    await coordinator.initialScanSettled;
    const boundAt = Date.now();
    let coordinatorNow = boundAt;
    vi.spyOn(Date, 'now').mockImplementation(() => coordinatorNow);
    await coordinator.bindExisting(docName, `${docName}.md`);
    expect(coordinator.residentBindingCount).toBe(1);
    expect(await serverText(docName)).toBe('');

    coordinatorNow = boundAt + 19_999;
    const pageHeartbeats = () =>
      heartbeats.mock.contexts.filter(
        (provider) =>
          provider instanceof HocuspocusProvider && provider.configuration.name === docName,
      ).length;
    const heartbeatsAtBind = pageHeartbeats();
    await expect.poll(pageHeartbeats, { timeout: 30_000 }).toBeGreaterThan(heartbeatsAtBind);
    expect(coordinator.residentBindingCount).toBe(1);
    expect(serverSockets(docName)).toBe(1);

    coordinatorNow = boundAt + 20_000;
    await expect.poll(() => coordinator.residentBindingCount, { timeout: 10_000 }).toBe(0);
    expect(await serverText(docName)).toBe('');
    expect(configReads).toBe(1);
    await expect.poll(() => serverSockets(docName), { timeout: 5_000 }).toBe(0);
  }, 60_000);

  test('a failed startup capability read is retried once the cloud is reachable', async () => {
    const setMode = vi.spyOn(CollaborationLiveness.prototype, 'setMode');
    let configReads = 0;
    const coordinator = await startCoordinator(`rediscover-${crypto.randomUUID().slice(0, 8)}`, {
      transport: {
        fetch: (input, init) => {
          if (new URL(input).pathname !== '/api/config') return fetch(input, init);
          configReads += 1;
          return Promise.resolve(
            configReads === 1
              ? new Response(null, { status: 503 })
              : Response.json({ collabLiveness: 'ping' }),
          );
        },
      },
    });
    expect(setMode).not.toHaveBeenCalled();
    await pollUntil(() => setMode.mock.calls.some(([mode]) => mode === 'ping'), 10_000);
    await coordinator.initialScanSettled;
    expect(configReads).toBe(2);
  });

  test('a first sync writes every cloud document to disk without opening a socket per document', async () => {
    const prefix = `first-${crypto.randomUUID().slice(0, 8)}`;
    const docs = Array.from({ length: 12 }, (_, index) => `${prefix}-${index}`);
    for (const doc of docs) {
      writeFileSync(join(server.contentDir, `${doc}.md`), `# ${doc}\n\nfrom the cloud\n`, 'utf-8');
    }
    for (const doc of docs) await awaitFileWatcherIndexed(server, doc);

    const initialScan = Promise.withResolvers<void>();

    const sockets: WebSocket[] = [];
    class TrackedSocket extends WebSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    }
    const coordinator = await startCoordinator(prefix, {
      bindingIdleMs: 60_000,
      onEvent: (event) => {
        if (event.kind === 'scan' && event.done === docs.length && event.total === docs.length)
          initialScan.resolve();
      },
      transport: {
        fetch: (input, init) => globalThis.fetch(input, init),
        WebSocketPolyfill: TrackedSocket,
      },
    });
    await coordinator.initialScanSettled;
    await initialScan.promise;
    for (const doc of docs) expect(fileText(`${doc}.md`)).toBe(`# ${doc}\n\nfrom the cloud\n`);

    expect({
      held: coordinator.residentBindingCount,
      serverSockets: docs.reduce((total, doc) => total + serverSockets(doc), 0),
      opened: sockets.length,
    }).toEqual({ held: 0, serverSockets: 0, opened: 1 });

    await coordinator.reconcileServerIndex();
    await coordinator.reconcileServerIndex();
    expect({ held: coordinator.residentBindingCount, opened: sockets.length }).toEqual({
      held: 0,
      opened: 1,
    });

    const edited = docs[0] as string;
    const body = `# ${edited}\n\nedited on disk after the first sync\n`;
    await localEdit(coordinator, edited, body);
    expect(await serverText(edited)).toBe(body);
    expect(coordinator.residentBindingCount).toBe(1);
  }, 120_000);

  test('a cloud document indexed after the first listing is recovered after feed subscription', async () => {
    const prefix = `late-${crypto.randomUUID().slice(0, 8)}`;
    const first = `${prefix}-first`;
    const late = `${prefix}-late`;
    const firstBody = `# ${first}\n`;
    const lateBody = `# ${late}\n`;
    const laterListing = Promise.withResolvers<void>();
    const initialScan = Promise.withResolvers<void>();
    const subscribed = Promise.withResolvers<void>();
    const materialized = Promise.withResolvers<void>();
    const originalOpen = changeFeed.openServerChangeFeed;
    let releaseFeed: (() => void) | null = null;
    let feed: ServerChangeFeed | null = null;
    let holdLaterListings = false;

    writeFileSync(join(server.contentDir, `${first}.md`), firstBody, 'utf-8');
    await recheckLocalFiles(server);
    expect(
      (await listBrainEntries(server.baseUrl)).some(
        (entry) => entry.kind === 'document' && entry.path === `${first}.md`,
      ),
    ).toBe(true);

    vi.spyOn(changeFeed, 'openServerChangeFeed').mockImplementation((config) => {
      releaseFeed = () => {
        feed = originalOpen({
          ...config,
          onChange: (reason, docs) => {
            if (reason === 'subscribed') subscribed.resolve();
            config.onChange(reason, docs);
          },
        });
      };
      return {
        get live() {
          return feed?.live ?? false;
        },
        stop() {
          feed?.stop();
        },
      };
    });

    const coordinator = await startCoordinator(prefix, {
      transport: {
        fetch: async (input, init) => {
          if (!isBrainListing(input)) return globalThis.fetch(input, init);
          if (holdLaterListings) await laterListing.promise;
          return globalThis.fetch(input, init);
        },
      },
      onEvent: (event) => {
        if (event.kind === 'scan' && event.done === 1 && event.total === 1) {
          holdLaterListings = true;
          initialScan.resolve();
        }
        if (event.kind === 'materialized' && event.docName === late) materialized.resolve();
      },
    });

    try {
      await initialScan.promise;
      writeFileSync(join(server.contentDir, `${late}.md`), lateBody, 'utf-8');
      await recheckLocalFiles(server);
      expect(
        (await listBrainEntries(server.baseUrl)).some(
          (entry) => entry.kind === 'document' && entry.path === `${late}.md`,
        ),
      ).toBe(true);
      expect(releaseFeed).not.toBeNull();
      releaseFeed?.();
      await subscribed.promise;
      holdLaterListings = false;
      laterListing.resolve();
      await materialized.promise;
      expect(fileText(`${late}.md`)).toBe(lateBody);
    } finally {
      await coordinator.stop();
    }
  });

  test('documents nobody is editing give back their sockets, and later edits on either side still sync', async () => {
    const prefix = `idle-${crypto.randomUUID().slice(0, 8)}`;
    const docs = ['a', 'b', 'c'].map((suffix) => `${prefix}-${suffix}`);
    for (const doc of docs) writeFileSync(join(folder, `${doc}.md`), `# ${doc}\n`, 'utf-8');

    const revisions = new Map(docs.map((doc) => [doc, 1]));
    const coordinator = await startCoordinator(prefix, {
      bindingIdleMs: 1_000,
      transport: revisionTransport(revisions),
    });
    await coordinator.initialScanSettled;
    await pollUntil(
      async () =>
        (await Promise.all(docs.map(serverText))).every(
          (text, index) => text === `# ${docs[index]}\n`,
        ),
      30_000,
    );

    await pollUntil(() => coordinator.residentBindingCount === 0, 20_000);
    await pollUntil(() => docs.every((doc) => serverSockets(doc) === 0), 20_000);

    const [cloudSide, localSide] = docs as [string, string, string];
    const cloudBody = `# ${cloudSide}\n\nedited in the cloud while the daemon held no socket\n`;
    await cloudEdit(cloudSide, cloudBody);
    revisions.set(cloudSide, 2);
    for (let attempt = 0; attempt < 10 && fileText(`${cloudSide}.md`) !== cloudBody; attempt++) {
      await coordinator.reconcileServerIndex();
      if (fileText(`${cloudSide}.md`) !== cloudBody) await wait(500);
    }
    expect(fileText(`${cloudSide}.md`)).toBe(cloudBody);

    const localBody = `# ${localSide}\n\nedited on disk while the daemon held no socket\n`;
    await localEdit(coordinator, localSide, localBody);

    await pollUntil(() => coordinator.residentBindingCount === 0, 20_000);
    expect(fileText(`${cloudSide}.md`)).toBe(cloudBody);
    expect(await serverText(localSide)).toBe(localBody);
  }, 120_000);

  test('a document that keeps receiving cloud edits keeps its socket', async () => {
    const prefix = `busy-${crypto.randomUUID().slice(0, 8)}`;
    const doc = `${prefix}-meeting`;
    writeFileSync(join(folder, `${doc}.md`), '# Meeting\n', 'utf-8');

    const coordinator = await startCoordinator(prefix, { bindingIdleMs: 5_000 });
    await coordinator.initialScanSettled;
    await pollUntil(async () => (await serverText(doc)) === '# Meeting\n', 30_000);

    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);
    let body = '# Meeting\n\nagenda\n';
    await localEdit(coordinator, doc, body);
    expect(coordinator.residentBindingCount).toBe(1);
    for (let line = 0; line < 8; line++) {
      body += `- note ${line}\n`;
      const next = body;
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, next);
      });
      await wait(1_000);
      expect(coordinator.residentBindingCount).toBe(1);
    }
    await pollUntil(() => fileText(`${doc}.md`) === body, 20_000);
  }, 120_000);

  test('a resident-limit refusal gives back one least recently used idle socket however often it is retried', async () => {
    const prefix = `resident-${crypto.randomUUID().slice(0, 8)}`;
    const roles = ['busy', 'refused', 'oldest', 'middle', 'newest'] as const;
    const doc = Object.fromEntries(roles.map((role) => [role, `${prefix}-${role}`])) as Record<
      (typeof roles)[number],
      string
    >;
    let denyingBusy = false;
    let refusing = false;
    const records: Array<Record<string, unknown>> = [];
    const coordinator = await startCoordinator(prefix, {
      bindingIdleMs: 600_000,
      retryBackoffMs: [50],
      retryEscalation: { attempts: 50, ms: 600_000 },
      logger: createDaemonLogger('resident-eviction', {
        level: 'info',
        destination: {
          write: (line: string): void => {
            records.push(JSON.parse(line) as Record<string, unknown>);
          },
        },
      }),
      failureInjector: (site, context) => {
        if (site !== 'batch-op') return null;
        if (denyingBusy && context.docName === doc.busy) return FAILURE_FIXTURES.permission();
        if (refusing && context.docName === doc.refused) return new ResidentLimitError(doc.refused);
        return null;
      },
    });
    await coordinator.initialScanSettled;
    for (const role of roles) await localEdit(coordinator, doc[role], `# ${role}\n`);
    expect(coordinator.residentBindingCount).toBe(roles.length);

    denyingBusy = true;
    writeFileSync(join(folder, `${doc.busy}.md`), '# busy\n\nedited\n', 'utf-8');
    await coordinator.rescan();
    await pollUntil(() => coordinator.stuckDocs().length > 0, 20_000);
    expect(coordinator.stuckDocs()).toEqual([
      expect.objectContaining({ docName: doc.busy, reason: 'permission' }),
    ]);

    refusing = true;
    writeFileSync(join(folder, `${doc.refused}.md`), '# refused\n\nedited\n', 'utf-8');
    await coordinator.rescan();
    await pollUntil(
      () =>
        (coordinator.stuckDocs().find((entry) => entry.docName === doc.refused)?.attempts ?? 0) >=
        4,
      30_000,
    );
    await pollUntil(
      () =>
        roles.filter((role) => serverSockets(doc[role]) > 0).length ===
        coordinator.residentBindingCount,
      10_000,
    );

    expect({
      resident: coordinator.residentBindingCount,
      bound: Object.fromEntries(roles.map((role) => [role, serverSockets(doc[role]) > 0])),
    }).toEqual({
      resident: 4,
      bound: { busy: true, refused: true, oldest: false, middle: true, newest: true },
    });
    expect(
      records.filter(
        (record) =>
          record.msg ===
          'released the least recently used idle document binding to free a resident slot',
      ),
    ).toEqual([
      expect.objectContaining({
        docName: doc.refused,
        evictedDocName: doc.oldest,
        resident: 4,
      }),
    ]);
  }, 120_000);

  test('a bound document announces no presence to the other collaborators on it', async () => {
    const doc = `presence-${crypto.randomUUID().slice(0, 8)}`;
    await createServerDoc(doc);
    const sentAwareness = new Set<number>();
    server.hocuspocus.configuration.extensions.push({
      async beforeHandleAwareness({ documentName, states }) {
        if (documentName !== doc) return;
        for (const clientId of states.keys()) sentAwareness.add(clientId);
      },
    });

    const daemonDoc = new Y.Doc();
    connections.push(
      await bindGuardedDoc({
        serverUrl: server.baseUrl,
        docName: doc,
        path: `${doc}.md`,
        doc: daemonDoc,
        ownsDoc: true,
      }),
    );
    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);
    client.provider.awareness?.setLocalStateField('user', { type: 'human', name: 'Teammate' });

    const announced = (): number[] => [
      ...(server.hocuspocus.documents.get(doc)?.awareness.getStates().keys() ?? []),
    ];
    await pollUntil(() => announced().includes(client.doc.clientID), 20_000);
    expect(announced()).not.toContain(daemonDoc.clientID);
    expect(sentAwareness).toContain(client.doc.clientID);
    expect(sentAwareness).not.toContain(daemonDoc.clientID);
  }, 60_000);
});
