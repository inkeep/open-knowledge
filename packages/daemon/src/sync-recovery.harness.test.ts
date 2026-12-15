import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  createTestClient,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
  wait,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import { DocumentOpenFailedError, ResidentLimitError } from './doc-connection.ts';
import type { DaemonEvent } from './events.ts';
import {
  DISK_FULL,
  FAILURE_FIXTURES,
  type FailureContext,
  type FailureInjector,
  type FailureSite,
  FOLDER_WIDE_FIXTURES,
  RESIDENT_LIMIT,
} from './failure-classes.ts';
import {
  isBrainListing,
  leavePushUnconfirmed,
  listCloudDocNames,
  rewriteListingPage,
  seedCloudDocument,
} from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { SyncCoordinator, type SyncCoordinatorConfig } from './sync-coordinator.ts';
import type { DaemonTransport } from './transport.ts';

const UNWATCHED = { watchFolder: false } as const;

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('cloud sync failure recovery against the real server', () => {
  let folder: string;
  let stateDir: string;
  let events: DaemonEvent[];
  const coordinators: SyncCoordinator[] = [];
  const clients: TestClient[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-recovery-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-recovery-state-'));
    events = [];
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    for (const client of clients.splice(0)) await client.cleanup();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  const silent = createDaemonLogger('recovery-e2e', { level: 'silent' });

  type Overrides = Partial<
    Pick<
      SyncCoordinatorConfig,
      | 'transport'
      | 'failureInjector'
      | 'reconcileIntervalMs'
      | 'inventoryIntervalMs'
      | 'retryBackoffMs'
      | 'retryEscalation'
      | 'retryMaxPerTick'
      | 'holdbackMs'
      | 'watchFolder'
      | 'maxResidentBindings'
      | 'logger'
    >
  >;

  async function startCoordinator(prefix: string, overrides: Overrides = {}) {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${prefix}`,
      stateDir,
      holdbackMs: overrides.holdbackMs ?? 25,
      ...(overrides.watchFolder !== undefined && { watchFolder: overrides.watchFolder }),
      syncTimeoutMs: 15_000,
      logger: overrides.logger ?? silent,
      docFilter: (name) => name.startsWith(prefix),
      onEvent: (event) => events.push(event),
      reconcileIntervalMs: overrides.reconcileIntervalMs ?? 200,
      inventoryIntervalMs: overrides.inventoryIntervalMs ?? 60_000,
      ...(overrides.transport !== undefined && { transport: overrides.transport }),
      ...(overrides.failureInjector !== undefined && {
        failureInjector: overrides.failureInjector,
      }),
      ...(overrides.retryBackoffMs !== undefined && { retryBackoffMs: overrides.retryBackoffMs }),
      ...(overrides.retryEscalation !== undefined && {
        retryEscalation: overrides.retryEscalation,
      }),
      ...(overrides.retryMaxPerTick !== undefined && {
        retryMaxPerTick: overrides.retryMaxPerTick,
      }),
      ...(overrides.maxResidentBindings !== undefined && {
        maxResidentBindings: overrides.maxResidentBindings,
      }),
    });
    coordinators.push(coordinator);
    await coordinator.initialScanSettled;
    return coordinator;
  }

  function newPrefix(label: string): string {
    return `${label}-${crypto.randomUUID().slice(0, 8)}`;
  }

  function fileText(relPath: string): string | null {
    const abs = join(folder, relPath);
    return existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
  }

  function serverText(docName: string): string | null {
    return getServerState(server, docName)?.ytext.toString() ?? null;
  }

  function recordedRevision(prefix: string, relPath: string): string | null | undefined {
    const custody = CustodyStore.open(join(stateDir, 'custody.db'), { logger: silent });
    try {
      return custody.findMappingByPath(`ws-${prefix}`, relPath)?.remoteRevision;
    } finally {
      custody.close();
    }
  }

  function seedServerDoc(docName: string, body: string): void {
    writeFileSync(join(server.contentDir, `${docName}.md`), body, 'utf-8');
  }

  async function listServerDocs(): Promise<string[]> {
    return listCloudDocNames(server.baseUrl);
  }

  function eventsOfKind<K extends DaemonEvent['kind']>(
    kind: K,
  ): Array<Extract<DaemonEvent, { kind: K }>> {
    return events.filter(
      (event): event is Extract<DaemonEvent, { kind: K }> => event.kind === kind,
    );
  }

  interface TrackedTransport {
    readonly transport: DaemonTransport;
    renamePathCalls(): number;
  }

  function trackingTransport(delayFor?: (url: string) => number): TrackedTransport {
    let renames = 0;
    return {
      transport: {
        fetch: async (input, init) => {
          if (input.includes('/api/rename-path')) renames++;
          const delay = delayFor?.(input) ?? 0;
          if (delay > 0) await wait(delay);
          return globalThis.fetch(input, init);
        },
      },
      renamePathCalls: () => renames,
    };
  }

  function injectOnce(rules: {
    readonly site: FailureSite;
    readonly matches: (context: FailureContext) => boolean;
    readonly times: number;
    readonly error: () => Error;
  }): FailureInjector {
    let fired = 0;
    return (site, context) => {
      if (site !== rules.site || fired >= rules.times || !rules.matches(context)) return null;
      fired++;
      return rules.error();
    };
  }

  async function seedLocalDoc(prefix: string, docName: string, body: string): Promise<void> {
    writeFileSync(join(folder, `${docName}.md`), body, 'utf-8');
    await pollUntil(() => serverText(docName) === body, 20_000);
    await pollUntil(() => eventsOfKind('acked').some((event) => event.docName === docName), 20_000);
    expect(prefix).not.toBe('');
  }

  describe('R1 a recreated file is created, never renamed from a deleted cloud document', () => {
    test('a same-path recreate with identical bytes converges without a rename', async () => {
      const prefix = newPrefix('recreate-same');
      const doc = `${prefix}-hii`;
      const body = '# Hii\n\nthe body that survives a checkout\n';
      const tracked = trackingTransport();
      const coordinator = await startCoordinator(prefix, { transport: tracked.transport });
      expect(coordinator.safetyStatus().phase).toBe('ready');

      await seedLocalDoc(prefix, doc, body);
      rmSync(join(folder, `${doc}.md`));
      await pollUntil(async () => !(await listServerDocs()).includes(doc), 20_000);

      writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
      await pollUntil(async () => (await listServerDocs()).includes(doc), 20_000);
      await pollUntil(() => serverText(doc) === body, 20_000);

      expect(tracked.renamePathCalls()).toBe(0);
      expect(eventsOfKind('doc-stuck')).toEqual([]);
    }, 90_000);

    test('a same-path recreate with changed bytes converges without a rename', async () => {
      const prefix = newPrefix('recreate-changed');
      const doc = `${prefix}-hii`;
      const tracked = trackingTransport();
      await startCoordinator(prefix, { transport: tracked.transport });

      await seedLocalDoc(prefix, doc, '# Hii\n\nbefore the checkout\n');
      rmSync(join(folder, `${doc}.md`));
      await pollUntil(async () => !(await listServerDocs()).includes(doc), 20_000);

      const rewritten = '# Hii\n\nafter the checkout, with new content\n';
      writeFileSync(join(folder, `${doc}.md`), rewritten, 'utf-8');
      await pollUntil(() => serverText(doc) === rewritten, 20_000);

      expect(tracked.renamePathCalls()).toBe(0);
      expect(eventsOfKind('doc-stuck')).toEqual([]);
    }, 90_000);

    test('deleting one file and creating another with identical bytes never rebinds', async () => {
      const prefix = newPrefix('recreate-elsewhere');
      const first = `${prefix}-a`;
      const second = `${prefix}-b`;
      const body = 'identical bytes on both sides\n';
      const tracked = trackingTransport();
      await startCoordinator(prefix, { transport: tracked.transport });

      await seedLocalDoc(prefix, first, body);
      rmSync(join(folder, `${first}.md`));
      await pollUntil(async () => !(await listServerDocs()).includes(first), 20_000);

      writeFileSync(join(folder, `${second}.md`), body, 'utf-8');
      await pollUntil(() => serverText(second) === body, 20_000);

      expect(await listServerDocs()).not.toContain(first);
      expect(tracked.renamePathCalls()).toBe(0);
      expect(eventsOfKind('doc-stuck')).toEqual([]);
    }, 90_000);

    test('a recreate observed only after a restart is a create, not a rename', async () => {
      const prefix = newPrefix('recreate-restart');
      const doc = `${prefix}-hii`;
      const body = '# Hii\n\nsurvives a stop and a start\n';
      const tracked = trackingTransport();
      const first = await startCoordinator(prefix, { transport: tracked.transport });

      await seedLocalDoc(prefix, doc, body);
      rmSync(join(folder, `${doc}.md`));
      await pollUntil(async () => !(await listServerDocs()).includes(doc), 20_000);
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);

      writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
      await startCoordinator(prefix, { transport: tracked.transport });
      await pollUntil(() => serverText(doc) === body, 20_000);

      expect(tracked.renamePathCalls()).toBe(0);
      expect(eventsOfKind('doc-stuck')).toEqual([]);
    }, 90_000);

    test('a recreate that races an in-flight cloud delete still converges', async () => {
      const prefix = newPrefix('recreate-inflight');
      const doc = `${prefix}-hii`;
      const body = '# Hii\n\nrecreated while the delete was still in flight\n';
      const tracked = trackingTransport((url) => (url.includes('/api/delete-path') ? 700 : 0));
      await startCoordinator(prefix, { transport: tracked.transport });

      await seedLocalDoc(prefix, doc, body);
      rmSync(join(folder, `${doc}.md`));
      await wait(60);
      writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');

      await pollUntil(async () => (await listServerDocs()).includes(doc), 30_000);
      await pollUntil(() => serverText(doc) === body, 20_000);
      expect(fileText(`${doc}.md`)).toBe(body);
      expect(tracked.renamePathCalls()).toBe(0);
      expect(eventsOfKind('doc-stuck')).toEqual([]);
    }, 90_000);
  });

  describe('R2 and R3 one failing operation never blocks the rest of its batch', () => {
    test('two of three files converge while the third is marked with its own path', async () => {
      const prefix = newPrefix('isolation');
      const names = [`${prefix}-one`, `${prefix}-two`, `${prefix}-three`];
      await startCoordinator(prefix, {
        holdbackMs: 200,
        failureInjector: injectOnce({
          site: 'batch-op',
          matches: (context) => context.docName === names[1],
          times: 1,
          error: FAILURE_FIXTURES.internal,
        }),
      });

      for (const name of names) {
        writeFileSync(join(folder, `${name}.md`), `# ${name}\n\nbody\n`, 'utf-8');
      }

      await pollUntil(() => serverText(names[0] ?? '') !== null, 20_000);
      await pollUntil(() => serverText(names[2] ?? '') !== null, 20_000);
      await pollUntil(() => eventsOfKind('doc-stuck').length > 0, 20_000);

      const stuck = eventsOfKind('doc-stuck')[0];
      expect(stuck).toMatchObject({
        docName: names[1],
        relPath: `${names[1]}.md`,
        reason: 'internal',
        owner: 'system',
        attempts: 1,
      });
      expect(stuck?.incidentId).toMatch(/[0-9a-f-]{36}/);
      expect(stuck?.detail).not.toBeNull();
    }, 90_000);
  });

  describe('R5 the retry scheduler re-derives a stuck document from current state', () => {
    test('a transient operation failure is retried and unsticks itself', async () => {
      const prefix = newPrefix('retry-heals');
      const doc = `${prefix}-note`;
      const body = '# Retry\n\nthis lands on the second attempt\n';
      await startCoordinator(prefix, {
        retryBackoffMs: [50],
        retryEscalation: { attempts: 20, ms: 600_000 },
        failureInjector: injectOnce({
          site: 'batch-op',
          matches: (context) => context.docName === doc,
          times: 1,
          error: FAILURE_FIXTURES.internal,
        }),
      });

      writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
      await pollUntil(() => eventsOfKind('doc-stuck').length > 0, 20_000);
      await pollUntil(() => eventsOfKind('doc-unstuck').length > 0, 30_000);
      await pollUntil(() => serverText(doc) === body, 20_000);

      const unstuck = eventsOfKind('doc-unstuck')[0];
      expect(unstuck?.docName).toBe(doc);
      expect(unstuck?.incidentId).toBe(eventsOfKind('doc-stuck')[0]?.incidentId);
    }, 90_000);
  });

  describe('R6 reachability is a phase, not a row', () => {
    test('two consecutive list failures go offline and the first success comes back', async () => {
      const prefix = newPrefix('offline');
      let failList = true;
      const transport: DaemonTransport = {
        fetch: async (input, init) => {
          if (failList && isBrainListing(input)) {
            throw new TypeError('fetch failed');
          }
          return globalThis.fetch(input, init);
        },
      };
      const coordinator = await startCoordinator(prefix, { transport });

      await pollUntil(() => eventsOfKind('reachability').length > 0, 20_000);
      expect(coordinator.reachable).toBe(false);

      failList = false;
      await pollUntil(() => eventsOfKind('reachability').length > 1, 20_000);

      expect(eventsOfKind('reachability').map((event) => event.reachable)).toEqual([false, true]);
      expect(eventsOfKind('error')).toEqual([]);
      expect(eventsOfKind('doc-stuck')).toEqual([]);
      expect(coordinator.reachable).toBe(true);
    }, 90_000);

    test('a listing whose documents carry no revision neither goes offline nor discards the listing', async () => {
      const prefix = newPrefix('unrevisioned');
      const doc = `${prefix}-note`;
      const body = '# Pages\n\nthe listing a missing revision must not discard\n';
      seedServerDoc(doc, body);
      await pollUntil(async () => (await listServerDocs()).includes(doc), 45_000);

      let probes = 0;
      const transport: DaemonTransport = {
        fetch: async (input, init) => {
          const res = await globalThis.fetch(input, init);
          if (!isBrainListing(input)) return res;
          probes++;
          return rewriteListingPage(res, (page) => ({
            ...page,
            items: page.items.map(({ version: _version, ...entry }) => entry),
          }));
        },
      };
      const coordinator = await startCoordinator(prefix, { transport });

      await pollUntil(() => probes >= 2, 20_000);
      await pollUntil(
        () => eventsOfKind('server-index').some((event) => event.total === 1),
        20_000,
      );
      await pollUntil(() => fileText(`${doc}.md`) === body, 30_000);
      expect(eventsOfKind('reachability')).toEqual([]);
      expect(coordinator.reachable).toBe(true);
    }, 90_000);
  });

  describe('R21 local preconditions', () => {
    test('EACCES on a document is a user-owned permission row', async () => {
      const prefix = newPrefix('permission');
      const doc = `${prefix}-note`;
      await startCoordinator(prefix, {
        failureInjector: injectOnce({
          site: 'batch-op',
          matches: (context) => context.docName === doc,
          times: 1,
          error: FAILURE_FIXTURES.permission,
        }),
      });

      writeFileSync(join(folder, `${doc}.md`), '# Permission\n\nbody\n', 'utf-8');
      await pollUntil(() => eventsOfKind('doc-stuck').length > 0, 20_000);

      expect(eventsOfKind('doc-stuck')[0]).toMatchObject({
        docName: doc,
        reason: 'permission',
        owner: 'user',
      });
    }, 90_000);

    const CANNOT_DENY_READ = process.platform === 'win32' || process.getuid?.() === 0;

    async function cloudEdit(docName: string, body: string): Promise<void> {
      const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
      clients.push(client);
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, body);
      });
      await pollUntil(() => serverText(docName) === body, 20_000);
    }

    test.skipIf(CANNOT_DENY_READ)(
      'a directory the heal cannot list is a permission row, and a stranded document still heals',
      async () => {
        const prefix = newPrefix('heal-eacces');
        const dir = `${prefix}-sub`;
        const denied = `${dir}/note`;
        const stranded = `${prefix}-yyy`;
        const resident = `${prefix}-zzz`;
        const body = '# Body\n\nseeded\n';
        mkdirSync(join(server.contentDir, dir), { recursive: true });
        for (const doc of [denied, stranded, resident]) await seedCloudDocument(server, doc, body);

        await pollUntil(
          async () => {
            const names = new Set(await listServerDocs());
            return [denied, stranded, resident].every((doc) => names.has(doc));
          },
          45_000,
          100,
          'the three Cloud documents to be indexed',
        );
        const coordinator = await startCoordinator(prefix, {
          ...UNWATCHED,
          maxResidentBindings: 1,
          reconcileIntervalMs: 600_000,
          inventoryIntervalMs: 600_000,
        });
        await coordinator.initialScanSettled;
        for (const doc of [denied, stranded, resident]) {
          await coordinator.bindExisting(doc, `${doc}.md`);
          await pollUntil(() => fileText(`${doc}.md`) === body, 45_000, 100, `${doc} to land`);
        }
        expect(coordinator.residentBindingCount).toBe(1);
        await coordinator.reconcileServerIndex();

        rmSync(join(folder, `${denied}.md`));
        chmodSync(join(folder, dir), 0o111);
        const edited = '# Body\n\nedited in the cloud while unbound\n';
        try {
          await cloudEdit(stranded, edited);
          await pollUntil(async () => {
            await coordinator.reconcileServerIndex();
            return fileText(`${stranded}.md`) === edited;
          }, 45_000);

          expect(eventsOfKind('doc-stuck')).toContainEqual(
            expect.objectContaining({ docName: denied, reason: 'permission', owner: 'user' }),
          );
          expect(fileText(`${stranded}.md`)).toBe(edited);
        } finally {
          chmodSync(join(folder, dir), 0o755);
        }
      },
      90_000,
    );

    test.skipIf(CANNOT_DENY_READ)(
      'startup recovery refuses a document whose directory it cannot list, and the sibling mapping still recovers',
      async () => {
        const prefix = newPrefix('recover-eacces');
        const dir = `${prefix}-sub`;
        const denied = `${dir}/note`;
        const deniedRel = `${denied}.md`;
        const sibling = `${prefix}-sibling`;
        const body = '# Body\n\nseeded\n';
        mkdirSync(join(server.contentDir, dir), { recursive: true });
        for (const doc of [denied, sibling]) seedServerDoc(doc, body);

        const first = await startCoordinator(prefix, { reconcileIntervalMs: 600_000 });
        await pollUntil(async () => {
          await first.reconcileServerIndex();
          return fileText(deniedRel) === body && fileText(`${sibling}.md`) === body;
        }, 45_000);
        await first.stop();
        coordinators.splice(coordinators.indexOf(first), 1);

        events = [];
        rmSync(join(folder, deniedRel));
        let permissionRevoked = false;
        try {
          const second = await startCoordinator(prefix, {
            reconcileIntervalMs: 600_000,
            transport: {
              async fetch(input, init) {
                if (!permissionRevoked && new URL(input).pathname === '/api/server-info') {
                  permissionRevoked = true;
                  chmodSync(join(folder, dir), 0o311);
                }
                return globalThis.fetch(input, init);
              },
            },
          });
          await pollUntil(() => second.stuckDocs().length > 0, 20_000);

          expect(second.stuckDocs()).toEqual([
            expect.objectContaining({ docName: denied, reason: 'permission', owner: 'user' }),
          ]);
          expect(fileText(deniedRel)).toBeNull();
          expect(fileText(`${sibling}.md`)).toBe(body);
        } finally {
          chmodSync(join(folder, dir), 0o755);
        }
      },
      90_000,
    );

    test.skipIf(CANNOT_DENY_READ)(
      'Retry refuses while the directory is unlistable instead of propagating a cloud delete',
      async () => {
        const prefix = newPrefix('retry-eacces');
        const dir = `${prefix}-sub`;
        const doc = `${dir}/note`;
        const relPath = `${doc}.md`;
        const body = '# Body\n\nseeded\n';
        mkdirSync(join(server.contentDir, dir), { recursive: true });
        seedServerDoc(doc, body);

        let refuseBatchOps = true;
        const coordinator = await startCoordinator(prefix, {
          ...UNWATCHED,
          reconcileIntervalMs: 600_000,
          inventoryIntervalMs: 600_000,
          failureInjector: (site, context) =>
            refuseBatchOps && site === 'batch-op' && context.docName === doc
              ? FAILURE_FIXTURES.permission()
              : null,
        });
        await pollUntil(async () => {
          await coordinator.reconcileServerIndex();
          return fileText(relPath) === body;
        }, 45_000);
        await coordinator.settled;

        const edited = `${body}edited on disk\n`;
        writeFileSync(join(folder, relPath), edited, 'utf-8');
        await coordinator.handleBatch([
          { kind: 'change', relPath, absPath: join(folder, relPath), content: edited },
        ]);
        expect(coordinator.stuckDocs()[0]).toMatchObject({ docName: doc, reason: 'permission' });

        rmSync(join(folder, relPath));
        chmodSync(join(folder, dir), 0o311);
        refuseBatchOps = false;
        try {
          const result = await coordinator.retryDoc(doc);

          expect(result.ok).toBe(false);
          expect(await listServerDocs()).toContain(doc);
          expect(eventsOfKind('deleted')).toEqual([]);
          expect(coordinator.stuckDocs()).toEqual([
            expect.objectContaining({ docName: doc, reason: 'permission', owner: 'user' }),
          ]);
        } finally {
          chmodSync(join(folder, dir), 0o755);
        }
      },
      90_000,
    );

    test.each([true, false])(
      'ENOSPC pauses the folder and an inventory tick resumes it (watchFolder=%s)',
      async (watchFolder) => {
        const prefix = newPrefix('disk-full');
        const doc = `${prefix}-note`;
        const body = '# Disk\n\nlands once there is room again\n';
        const logs: string[] = [];
        const checkpoints: Array<{ site: FailureSite; context: FailureContext; at: number }> = [];
        let injecting = true;
        await startCoordinator(prefix, {
          watchFolder,
          inventoryIntervalMs: 100,
          logger: createDaemonLogger('recovery-r21', {
            level: 'debug',
            destination: { write: (chunk) => logs.push(chunk) },
          }),
          failureInjector: (site, context) => {
            checkpoints.push({ site, context: { ...context }, at: Date.now() });
            if (!injecting || site !== 'batch-op' || context.docName !== doc) return null;
            injecting = false;
            return FOLDER_WIDE_FIXTURES[DISK_FULL]?.() ?? new Error('missing fixture');
          },
        });

        writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
        let lastServerObservation: { text: string | null; at: number } | null = null;
        try {
          await pollUntil(
            () => eventsOfKind('error').some((event) => event.message === DISK_FULL),
            20_000,
            100,
            'R21 ENOSPC arming (disk-full error event)',
          );
          expect(
            eventsOfKind('error').find((event) => event.message === DISK_FULL)?.docName,
          ).toBeNull();
          expect(eventsOfKind('doc-stuck')).toEqual([]);

          await pollUntil(
            () => {
              lastServerObservation = { text: serverText(doc), at: Date.now() };
              return lastServerObservation.text === body;
            },
            30_000,
            100,
            'R21 ENOSPC landing (server document body)',
          );
        } catch (error) {
          console.error(
            'R21 ENOSPC recovery diagnostics',
            JSON.stringify({
              watchFolder,
              lastServerObservation,
              events,
              notices: eventsOfKind('notice'),
              checkpoints,
              logs,
            }),
          );
          throw error;
        }
        expect(
          eventsOfKind('notice').some((event) => event.reason === 'disk-space-available'),
        ).toBe(true);
      },
      90_000,
    );
  });

  describe('the resident limit is a per-document retry, not a folder pause', () => {
    test('a resident-limit refusal is retried as unreachable and the document reaches the server', async () => {
      const prefix = newPrefix('resident-limit');
      const doc = `${prefix}-note`;
      const body = '# Resident\n\nlands once a slot frees\n';
      await startCoordinator(prefix, {
        retryBackoffMs: [50],
        retryEscalation: { attempts: 20, ms: 600_000 },
        failureInjector: injectOnce({
          site: 'batch-op',
          matches: (context) => context.docName === doc,
          times: 1,
          error: () => new ResidentLimitError(doc),
        }),
      });

      writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
      await pollUntil(() => eventsOfKind('doc-stuck').length > 0, 20_000);
      expect(eventsOfKind('doc-stuck')[0]).toMatchObject({
        docName: doc,
        reason: 'unreachable',
        owner: 'system',
      });

      await pollUntil(() => serverText(doc) === body, 30_000);
      expect(eventsOfKind('error').filter((event) => event.message === RESIDENT_LIMIT)).toEqual([]);
      expect(eventsOfKind('auth-error')).toEqual([]);
    }, 90_000);
  });

  describe('a page the server cannot open stays unsynced on that page alone', () => {
    test('an open refusal leaves a user-owned stuck row with no automatic retry and no sign-in pause', async () => {
      const prefix = newPrefix('open-failed');
      const doc = `${prefix}-note`;
      const relPath = `${doc}.md`;
      const body = '# Unopenable\n\nonly on disk until the page syncs\n';
      let refusals = 0;
      const coordinator = await startCoordinator(prefix, {
        ...UNWATCHED,
        reconcileIntervalMs: 600_000,
        inventoryIntervalMs: 600_000,
        retryBackoffMs: [50],
        failureInjector: (site, context) => {
          if (site !== 'batch-op' || context.docName !== doc) return null;
          refusals++;
          return new DocumentOpenFailedError(doc);
        },
      });

      writeFileSync(join(folder, relPath), body, 'utf-8');
      await coordinator.handleBatch([
        { kind: 'add', relPath, absPath: join(folder, relPath), content: body },
      ]);

      expect(refusals).toBe(1);
      expect(coordinator.stuckDocs()).toEqual([
        expect.objectContaining({
          docName: doc,
          relPath,
          reason: 'cloud-open-failed',
          owner: 'user',
          nextRetryAt: null,
        }),
      ]);
      expect(eventsOfKind('doc-stuck')).toEqual([
        expect.objectContaining({ docName: doc, reason: 'cloud-open-failed', owner: 'user' }),
      ]);
      expect(eventsOfKind('auth-error')).toEqual([]);
      expect(serverText(doc)).toBeNull();
    }, 90_000);

    test('an open refusal after startup admits a page with an unconfirmed push leaves one user-owned row on that incident, settles the operation and recovers the rest', async () => {
      const prefix = newPrefix('open-failed-admitted');
      const docs = [`${prefix}-a`, `${prefix}-b`];
      const first = await startCoordinator(prefix);
      for (const doc of docs)
        await seedLocalDoc(prefix, doc, `# ${doc}\n\nsynced before a restart\n`);
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);
      for (const doc of docs) leavePushUnconfirmed(stateDir, `ws-${prefix}`, `${doc}.md`);

      events = [];
      const refused: string[] = [];
      const second = await startCoordinator(prefix, {
        ...UNWATCHED,
        reconcileIntervalMs: 600_000,
        inventoryIntervalMs: 600_000,
        retryBackoffMs: [600_000],
        failureInjector: (site, context) => {
          if (site !== 'recover-bind' || context.docName === null || refused.length > 0)
            return null;
          refused.push(context.docName);
          return new DocumentOpenFailedError(context.docName);
        },
      });
      await pollUntil(
        () =>
          eventsOfKind('recovering').some((event) => event.total > 0 && event.done === event.total),
        20_000,
        100,
        'startup recovery to finish every mapping',
      );

      expect(refused).toHaveLength(1);
      const [refusedDoc] = refused;
      expect(second.stuckDocs()).toEqual([
        expect.objectContaining({
          docName: refusedDoc,
          reason: 'cloud-open-failed',
          owner: 'user',
          nextRetryAt: null,
        }),
      ]);
      expect(eventsOfKind('auth-error')).toEqual([]);
      const [row] = second.stuckDocs();
      const custody = CustodyStore.open(join(stateDir, 'custody.db'), { logger: silent });
      try {
        const operations = custody.recoveryOperationsNewestFirst(row?.incidentId ?? '');
        expect(operations).toEqual([
          expect.objectContaining({
            origin: 'startup-mapping',
            outcome: 'failed',
            completedAtMs: expect.any(Number),
          }),
        ]);
      } finally {
        custody.close();
      }
    }, 90_000);
  });

  describe('R17 every system-owned reason lands in its own bucket', () => {
    test('an injected failure per reason produces the classified stuck row', async () => {
      const prefix = newPrefix('buckets');
      const cases = [
        { reason: 'internal', docName: `${prefix}-internal` },
        { reason: 'cloud-rejected', docName: `${prefix}-rejected` },
        { reason: 'unreachable', docName: `${prefix}-unreachable` },
      ] as const;
      const fired = new Set<string>();
      await startCoordinator(prefix, {
        holdbackMs: 200,
        retryEscalation: { attempts: 50, ms: 600_000 },
        retryBackoffMs: [600_000],
        failureInjector: (site, context) => {
          if (site !== 'batch-op' || context.docName === null) return null;
          const match = cases.find((entry) => entry.docName === context.docName);
          if (match === undefined || fired.has(match.docName)) return null;
          fired.add(match.docName);
          return FAILURE_FIXTURES[match.reason]();
        },
      });

      for (const entry of cases) {
        writeFileSync(join(folder, `${entry.docName}.md`), `# ${entry.reason}\n`, 'utf-8');
      }

      await pollUntil(() => eventsOfKind('doc-stuck').length >= cases.length, 30_000);
      const byDoc = new Map(
        eventsOfKind('doc-stuck').map((event) => [event.docName, event.reason]),
      );
      for (const entry of cases) {
        expect(byDoc.get(entry.docName), entry.reason).toBe(entry.reason);
      }
    }, 90_000);
  });

  describe('R11 and R22 durable active state and history', () => {
    test('a stuck document survives a restart and is announced again', async () => {
      const prefix = newPrefix('durable');
      const doc = `${prefix}-note`;
      const alwaysFail: FailureInjector = (site, context) =>
        site === 'batch-op' && context.docName === doc ? FAILURE_FIXTURES.permission() : null;

      const first = await startCoordinator(prefix, { failureInjector: alwaysFail });
      writeFileSync(join(folder, `${doc}.md`), '# Durable\n\nbody\n', 'utf-8');
      await pollUntil(() => eventsOfKind('doc-stuck').length > 0, 20_000);
      const before = first.stuckDocs();
      expect(before).toHaveLength(1);
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);

      events = [];
      const second = await startCoordinator(prefix, { failureInjector: alwaysFail });
      await pollUntil(() => eventsOfKind('doc-stuck').length > 0, 20_000);

      expect(second.stuckDocs()[0]).toMatchObject({
        incidentId: before[0]?.incidentId,
        docName: doc,
        reason: 'permission',
        owner: 'user',
      });
    }, 90_000);

    test('a resolved incident leaves the active set and stays in history', async () => {
      const prefix = newPrefix('history');
      const doc = `${prefix}-note`;
      const body = '# History\n\nbody\n';
      const coordinator = await startCoordinator(prefix, {
        retryBackoffMs: [50],
        retryEscalation: { attempts: 20, ms: 600_000 },
        failureInjector: injectOnce({
          site: 'batch-op',
          matches: (context) => context.docName === doc,
          times: 1,
          error: FAILURE_FIXTURES.internal,
        }),
      });

      writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
      await pollUntil(() => eventsOfKind('doc-unstuck').length > 0, 30_000);
      await pollUntil(() => coordinator.stuckDocs().length === 0, 10_000);

      const history = coordinator.history();
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ docName: doc, reason: 'internal', owner: 'system' });
      expect(history[0]?.resolvedAt).toBeGreaterThanOrEqual(history[0]?.since ?? 0);
    }, 90_000);
  });

  describe('a recorded cloud revision means the document reached it', () => {
    test('a tick the disk-full pause skipped records no revision for that document', async () => {
      const prefix = newPrefix('revision-gate');
      const doc = `${prefix}-note`;
      const landed = '# Revision\n\nthe bytes the daemon landed\n';
      const advanced = '# Revision\n\nthe bytes the cloud moved on to\n';
      seedServerDoc(doc, landed);
      await pollUntil(async () => (await listServerDocs()).includes(doc), 45_000);

      let revision = 'rev-1';
      let blocking = false;
      const transport: DaemonTransport = {
        fetch: async (input, init) => {
          const res = await globalThis.fetch(input, init);
          if (!isBrainListing(input)) return res;
          return rewriteListingPage(res, (page) => ({
            ...page,
            items: page.items.map((entry) =>
              entry.kind === 'document' && entry.path === `${doc}.md`
                ? { ...entry, version: revision }
                : entry,
            ),
          }));
        },
      };
      const coordinator = await startCoordinator(prefix, {
        transport,
        reconcileIntervalMs: 60_000,
        inventoryIntervalMs: 60_000,
        failureInjector: (site, context) =>
          blocking && site === 'server-change' && context.docName === doc
            ? (FOLDER_WIDE_FIXTURES[DISK_FULL]?.() ?? new Error('missing fixture'))
            : null,
      });

      await coordinator.bindExisting(doc, `${doc}.md`);
      await pollUntil(() => fileText(`${doc}.md`) === landed, 30_000);
      await coordinator.reconcileServerIndex();
      expect(recordedRevision(prefix, `${doc}.md`)).toBe('rev-1');

      blocking = true;
      seedServerDoc(doc, advanced);
      await pollUntil(
        () => eventsOfKind('error').some((event) => event.message === DISK_FULL),
        20_000,
      );
      revision = 'rev-2';
      await coordinator.reconcileServerIndex();

      expect(fileText(`${doc}.md`)).toBe(landed);
      expect(recordedRevision(prefix, `${doc}.md`)).toBe('rev-1');
    }, 90_000);

    test('a heal re-bind the cloud markers quarantined records no revision either', async () => {
      const prefix = newPrefix('heal-gate');
      const doc = `${prefix}-note`;
      const filler = `${prefix}-other`;
      const landed = '# Heal\n\nthe bytes the daemon landed\n';
      const marked = '# Heal\n\n<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> theirs\n';
      seedServerDoc(doc, landed);
      seedServerDoc(filler, '# Other\n\nholds the only binding slot\n');
      await pollUntil(async () => {
        const names = await listServerDocs();
        return names.includes(doc) && names.includes(filler);
      }, 45_000);

      let revision = 'rev-1';
      const transport: DaemonTransport = {
        fetch: async (input, init) => {
          const res = await globalThis.fetch(input, init);
          if (!isBrainListing(input)) return res;
          return rewriteListingPage(res, (page) => ({
            ...page,
            items: page.items.map((entry) =>
              entry.kind === 'document' && entry.path === `${doc}.md`
                ? { ...entry, version: revision }
                : entry,
            ),
          }));
        },
      };
      const coordinator = await startCoordinator(prefix, {
        transport,
        maxResidentBindings: 1,
        reconcileIntervalMs: 60_000,
        inventoryIntervalMs: 60_000,
      });

      await coordinator.bindExisting(doc, `${doc}.md`);
      await pollUntil(() => fileText(`${doc}.md`) === landed, 30_000);
      await coordinator.reconcileServerIndex();
      expect(recordedRevision(prefix, `${doc}.md`)).toBe('rev-1');

      await coordinator.bindExisting(filler, `${filler}.md`);
      expect(coordinator.residentBindingCount).toBe(1);

      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, marked);
      });
      await pollUntil(() => serverText(doc) === marked, 20_000);

      revision = 'rev-2';
      await coordinator.reconcileServerIndex();

      expect(
        coordinator.stuckDocs().map((entry) => ({ docName: entry.docName, reason: entry.reason })),
      ).toContainEqual({ docName: doc, reason: 'cloud-conflict-markers' });
      expect(fileText(`${doc}.md`)).toBe(landed);
      expect(recordedRevision(prefix, `${doc}.md`)).toBe('rev-1');
    }, 90_000);
  });

  describe('the heal reads the cloud copy of a stranded document', () => {
    async function healWithCloudReadAnswer(
      label: string,
      message: string,
    ): Promise<{
      readonly prefix: string;
      readonly doc: string;
      readonly landed: string;
      readonly edited: string;
    }> {
      const prefix = newPrefix(label);
      const doc = `${prefix}-note`;
      const filler = `${prefix}-other`;
      const landed = '# Heal\n\nthe bytes the daemon landed\n';
      const edited = '# Heal\n\nedited in the cloud while unbound\n';
      seedServerDoc(doc, landed);
      seedServerDoc(filler, '# Other\n\nholds the only binding slot\n');
      await pollUntil(async () => {
        const names = await listServerDocs();
        return names.includes(doc) && names.includes(filler);
      }, 45_000);

      let revision = 'rev-1';
      let answering = false;
      let reads = 0;
      const transport: DaemonTransport = {
        fetch: async (input, init) => {
          if (
            answering &&
            input.includes(`/documents/content?${new URLSearchParams({ path: `${doc}.md` })}`)
          ) {
            reads += 1;
            return Response.json({ defined: false, code: 'NOT_FOUND', message }, { status: 404 });
          }
          const res = await globalThis.fetch(input, init);
          if (!isBrainListing(input)) return res;
          return rewriteListingPage(res, (page) => ({
            ...page,
            items: page.items.map((entry) =>
              entry.kind === 'document' && entry.path === `${doc}.md`
                ? { ...entry, version: revision }
                : entry,
            ),
          }));
        },
      };
      const coordinator = await startCoordinator(prefix, {
        transport,
        maxResidentBindings: 1,
        reconcileIntervalMs: 60_000,
        inventoryIntervalMs: 60_000,
      });

      await coordinator.bindExisting(doc, `${doc}.md`);
      await pollUntil(() => fileText(`${doc}.md`) === landed, 30_000);
      await coordinator.reconcileServerIndex();
      await coordinator.bindExisting(filler, `${filler}.md`);
      expect(coordinator.residentBindingCount).toBe(1);

      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, edited);
      });
      await pollUntil(() => serverText(doc) === edited, 20_000);

      revision = 'rev-2';
      answering = true;
      await coordinator.reconcileServerIndex();
      expect(reads).toBeGreaterThan(0);
      return { prefix, doc, landed, edited };
    }

    test('a cloud read that finds no such document still re-binds it', async () => {
      const { edited, doc } = await healWithCloudReadAnswer('heal-missing', 'Document not found');

      expect(fileText(`${doc}.md`)).toBe(edited);
    }, 90_000);

    test('a cloud read that reaches no route leaves the document for a later pass', async () => {
      const { prefix, doc, landed } = await healWithCloudReadAnswer(
        'heal-misrouted',
        'Route not found',
      );

      expect(fileText(`${doc}.md`)).toBe(landed);
      expect(recordedRevision(prefix, `${doc}.md`)).toBe('rev-1');
    }, 90_000);
  });

  describe('a moved cloud revision is healed ahead of the unrevisioned backlog', () => {
    test('an unbound document whose cloud revision moved lands in the next reconcile behind a full backlog', async () => {
      const prefix = newPrefix('heal-priority');
      const target = `${prefix}-0000`;
      const backlog = Array.from(
        { length: 96 },
        (_, index) => `${prefix}-${String(index + 1).padStart(4, '0')}`,
      );
      const landed = '# Target\n\nthe bytes the daemon landed\n';
      const edited = '# Target\n\nedited in the cloud while unbound\n';
      seedServerDoc(target, landed);
      for (const doc of backlog) seedServerDoc(doc, `# ${doc}\n`);
      await pollUntil(async () => {
        const names = new Set(await listServerDocs());
        return [target, ...backlog].every((name) => names.has(name));
      }, 45_000);

      let revision = 'rev-1';
      let reads: string[] = [];
      const unrevisioned = new Set(backlog);
      const transport: DaemonTransport = {
        fetch: async (input, init) => {
          const url = new URL(input);
          const read = url.pathname.endsWith('/documents/content')
            ? url.searchParams.get('path')
            : null;
          if (read !== null) reads.push(read);
          const res = await globalThis.fetch(input, init);
          if (!isBrainListing(input)) return res;
          return rewriteListingPage(res, (page) => ({
            ...page,
            items: page.items.map((entry) =>
              entry.path === `${target}.md`
                ? { ...entry, version: revision }
                : typeof entry.path === 'string' &&
                    unrevisioned.has(entry.path.replace(/\.md$/, ''))
                  ? (({ version: _version, ...rest }) => rest)(entry)
                  : entry,
            ),
          }));
        },
      };
      const coordinator = await startCoordinator(prefix, {
        transport,
        reconcileIntervalMs: 600_000,
        inventoryIntervalMs: 600_000,
      });
      await coordinator.initialScanSettled;

      await coordinator.reconcileServerIndex();
      expect(backlog.filter((doc) => fileText(`${doc}.md`) !== `# ${doc}\n`)).toEqual([]);
      expect(fileText(`${target}.md`)).toBe(landed);
      expect(recordedRevision(prefix, `${target}.md`)).toBe('rev-1');

      reads = [];
      await coordinator.reconcileServerIndex();
      const admitted = [...reads].sort();
      expect(admitted.length).toBeGreaterThan(0);
      expect(admitted).toEqual(backlog.slice(0, admitted.length).map((doc) => `${doc}.md`));
      expect(backlog.length - admitted.length).toBeGreaterThanOrEqual(admitted.length);

      const client = await createTestClient(server.port, target, { skipInvariantWatcher: true });
      clients.push(client);
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, edited);
      });
      await pollUntil(() => serverText(target) === edited, 20_000);
      expect(coordinator.residentBindingCount).toBe(0);

      revision = 'rev-2';
      await coordinator.reconcileServerIndex();

      expect(fileText(`${target}.md`)).toBe(edited);
    }, 90_000);
  });

  describe('a stop while a restart re-binds documents after it started', () => {
    test('stops re-binding at the next document', async () => {
      const prefix = newPrefix('recover-stop');
      const docs = [1, 2, 3, 4].map((n) => `${prefix}-note-${n}`);
      const first = await startCoordinator(prefix);
      for (const doc of docs) await seedLocalDoc(prefix, doc, `# ${doc}\n`);
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);
      for (const doc of docs) leavePushUnconfirmed(stateDir, `ws-${prefix}`, `${doc}.md`);

      let stopping: Promise<void> | null = null;
      const recovered: string[] = [];
      await startCoordinator(prefix, {
        failureInjector: (site, context) => {
          if (site !== 'recover-bind') return null;
          recovered.push(context.docName);
          const started = coordinators.at(-1);
          if (started !== undefined) stopping ??= started.stop();
          return null;
        },
      });

      expect(stopping).not.toBeNull();
      await stopping;
      expect(recovered).toHaveLength(1);
      expect(docs).toContain(recovered[0]);
    }, 90_000);
  });

  describe('a restart leaves documents that already reached the cloud alone', () => {
    test('a restart re-binds no document that already reached the cloud and reports no push', async () => {
      const prefix = newPrefix('recover-quiet');
      const docs = [1, 2, 3].map((n) => `${prefix}-note-${n}`);
      const first = await startCoordinator(prefix);
      for (const doc of docs) await seedLocalDoc(prefix, doc, `# ${doc}\n`);
      await pollUntil(
        () =>
          docs.every((doc) =>
            events.some((event) => event.kind === 'acked' && event.docName === doc),
          ),
        20_000,
      );
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);
      events.length = 0;

      const second = await startCoordinator(prefix);
      await second.reconcileServerIndex();

      expect(events.some((event) => event.kind === 'server-index')).toBe(true);
      expect(
        events.filter((event) => event.kind === 'recovering' || event.kind === 'pushed'),
      ).toEqual([]);
      expect(second.residentBindingCount).toBe(0);
    }, 90_000);
  });

  describe('a restart reports how far its document check has got', () => {
    test('counts each document with pending work against the total before the folder is ready, and no unchanged one', async () => {
      const prefix = newPrefix('recover-count');
      const docs = [1, 2, 3].map((n) => `${prefix}-note-${n}`);
      const first = await startCoordinator(prefix);
      for (const doc of docs) await seedLocalDoc(prefix, doc, `# ${doc}\n`);
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);
      for (const doc of docs.slice(0, 2))
        leavePushUnconfirmed(stateDir, `ws-${prefix}`, `${doc}.md`);
      events.length = 0;

      await startCoordinator(prefix);

      const counts = events.flatMap((event) =>
        event.kind === 'recovering' ? [[event.done, event.total]] : [],
      );
      expect(counts).toEqual([
        [0, 2],
        [1, 2],
        [2, 2],
      ]);
    }, 90_000);
  });

  describe('a file deleted while its document re-binds stays deleted', () => {
    test('a file deleted while the restart re-binds its unconfirmed push is deleted in the cloud, not restored', async () => {
      const prefix = newPrefix('recover-delete');
      const doc = `${prefix}-note`;
      const first = await startCoordinator(prefix);
      await seedLocalDoc(prefix, doc, '# Note\n\nlanded before the restart\n');
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);
      leavePushUnconfirmed(stateDir, `ws-${prefix}`, `${doc}.md`);

      let deleted = false;
      await startCoordinator(prefix, {
        inventoryIntervalMs: 100,
        failureInjector: (site, context) => {
          if (!deleted && site === 'recover-bind' && context.docName === doc) {
            deleted = true;
            rmSync(join(folder, `${doc}.md`));
          }
          return null;
        },
      });

      await pollUntil(() => deleted, 20_000);
      await pollUntil(async () => !(await listServerDocs()).includes(doc), 20_000);
      expect(fileText(`${doc}.md`)).toBeNull();
    }, 90_000);
  });

  describe('commands refuse unknown documents', () => {
    test('retry, repair and resolve all answer not-bound', async () => {
      const prefix = newPrefix('unknown');
      const coordinator = await startCoordinator(prefix);

      expect(await coordinator.retryDoc('nothing-here')).toMatchObject({
        ok: false,
        reason: 'not-bound',
      });
      expect(await coordinator.repairDoc('nothing-here')).toMatchObject({
        ok: false,
        reason: 'not-bound',
      });
      expect(await coordinator.resolveDoc('nothing-here', { strategy: 'mine' })).toMatchObject({
        ok: false,
        reason: 'not-bound',
      });
      expect(await coordinator.conflictContent('nothing-here')).toBeNull();
    }, 60_000);
  });
});
