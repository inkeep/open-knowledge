import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MessageType } from '@hocuspocus/provider';
import { fileRouteOfName } from '@inkeep/openknowledge-core/route-admit';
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
import * as Y from 'yjs';
import { expectKnownBug } from '../../../test-support/known-bug.vitest.test-helper';
import {
  type beforeSyncPayload,
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  OutgoingMessage,
  pollUntil,
  type TestClient,
  type TestServer,
  wait,
} from '../../app/tests/integration/test-harness.ts';
import { bindingActor } from './asset-lane.ts';
import { applyPendingPathEvent } from './bindings/pending-paths.ts';
import { contentHash } from './content-hash.ts';
import { CustodyStore } from './custody-store.ts';
import { DocumentOpenFailedError, GuardedDocConnection } from './doc-connection.ts';
import type { DaemonEvent } from './events.ts';
import {
  DISK_FULL,
  FAILURE_FIXTURES,
  type FailureInjector,
  FOLDER_WIDE_FIXTURES,
} from './failure-classes.ts';
import {
  cloudDocumentText,
  isBrainListing,
  listCloudDocNames,
  settleFolder,
} from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { daemonFsAdapter } from './materializer.ts';
import { SyncCoordinator, type SyncCoordinatorConfig } from './sync-coordinator.ts';
import type { DaemonTransport } from './transport.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const PAUSED_MS = 600_000;
const EVENT_WAIT_TIMEOUT_MS = 20_000;

describe('R7 to R10 repair, conflicts and quarantine', () => {
  let folder: string;
  let stateDir: string;
  let events: DaemonEvent[];
  const eventWaiters: Array<{
    readonly matches: (event: DaemonEvent) => boolean;
    readonly timer: ReturnType<typeof setTimeout>;
    readonly resolve: () => void;
  }> = [];
  const coordinators: SyncCoordinator[] = [];
  const clients: TestClient[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-repair-folder-')));
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-repair-state-')));
    events = [];
    eventWaiters.length = 0;
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    for (const client of clients.splice(0)) await client.cleanup();
    for (const waiter of eventWaiters) clearTimeout(waiter.timer);
    eventWaiters.length = 0;
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  const silent = createDaemonLogger('repair-e2e', { level: 'silent' });

  type Overrides = Partial<
    Pick<
      SyncCoordinatorConfig,
      | 'transport'
      | 'failureInjector'
      | 'reconcileIntervalMs'
      | 'inventoryIntervalMs'
      | 'holdbackMs'
      | 'logger'
      | 'retryBackoffMs'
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
      ...(overrides.holdbackMs === undefined ? { watchFolder: false } : {}),
      ...(overrides.holdbackMs === undefined ? {} : { holdbackMs: overrides.holdbackMs }),
      ...(overrides.retryBackoffMs === undefined
        ? {}
        : { retryBackoffMs: overrides.retryBackoffMs }),
      syncTimeoutMs: 15_000,
      logger: overrides.logger ?? silent,
      docFilter: (name) => name.startsWith(prefix),
      onEvent: (event) => {
        events.push(event);
        for (let index = eventWaiters.length - 1; index >= 0; index--) {
          const waiter = eventWaiters[index];
          if (!waiter.matches(event)) continue;
          eventWaiters.splice(index, 1);
          clearTimeout(waiter.timer);
          waiter.resolve();
        }
      },
      reconcileIntervalMs: overrides.reconcileIntervalMs ?? PAUSED_MS,
      inventoryIntervalMs: overrides.inventoryIntervalMs ?? PAUSED_MS,
      ...(overrides.transport !== undefined && { transport: overrides.transport }),
      ...(overrides.failureInjector !== undefined && {
        failureInjector: overrides.failureInjector,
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

  async function serverText(docName: string): Promise<string | null> {
    return cloudDocumentText(server.baseUrl, docName);
  }

  function conflictCopiesOf(relPath: string): string[] {
    const copy = new RegExp(
      `^${relPath.replaceAll('.', '\\.')}\\.sync-conflict-\\d{8}-\\d{6}-${bindingActor(stateDir)}$`,
    );
    return readdirSync(folder).filter((name) => copy.test(name));
  }

  async function listServerDocs(): Promise<string[]> {
    return listCloudDocNames(server.baseUrl);
  }

  async function deleteCloudDoc(relPath: string): Promise<void> {
    const res = await fetch(`${server.baseUrl}/api/delete-path`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ kind: 'file', path: relPath }),
    });
    await res.body?.cancel();
  }

  function seedServerDoc(docName: string, body: string): void {
    writeFileSync(join(server.contentDir, `${docName}.md`), body, 'utf-8');
  }

  function eventsOfKind<K extends DaemonEvent['kind']>(
    kind: K,
  ): Array<Extract<DaemonEvent, { kind: K }>> {
    return events.filter(
      (event): event is Extract<DaemonEvent, { kind: K }> => event.kind === kind,
    );
  }

  function waitForEvent(
    matches: (event: DaemonEvent) => boolean,
    label = 'matching daemon event',
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = eventWaiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) eventWaiters.splice(index, 1);
        reject(new Error(`Timed out after ${EVENT_WAIT_TIMEOUT_MS}ms waiting for ${label}`));
      }, EVENT_WAIT_TIMEOUT_MS);
      eventWaiters.push({ matches, resolve, timer });
    });
  }

  function trashFiles(): Array<{ relPath: string; content: string }> {
    const root = join(stateDir, 'trash');
    if (!existsSync(root)) return [];
    const out: Array<{ relPath: string; content: string }> = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const abs = join(dir, entry);
        if (statSync(abs).isDirectory()) walk(abs);
        else out.push({ relPath: relative(root, abs), content: readFileSync(abs, 'utf-8') });
      }
    };
    walk(root);
    return out;
  }

  function trashBytes(): Buffer[] {
    const root = join(stateDir, 'trash');
    if (!existsSync(root)) return [];
    const out: Buffer[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const abs = join(dir, entry);
        if (statSync(abs).isDirectory()) walk(abs);
        else out.push(readFileSync(abs));
      }
    };
    walk(root);
    return out;
  }

  function custodyReplicaSource(workspaceId: string, docId: string): string | null {
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    const replica = custody.readReplica({ workspaceId, docId });
    if (replica === null) {
      custody.close();
      return null;
    }
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, replica.updateBytes);
      return doc.getText('source').toString();
    } finally {
      doc.destroy();
      custody.close();
    }
  }

  function custodyUnackedFence(workspaceId: string, docId: string): number | null {
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      return custody.unackedPushesFor(workspaceId).isFenced(docId) ? 1 : 0;
    } finally {
      custody.close();
    }
  }

  function custodyDeleteUnsent(workspaceId: string, docId: string): string {
    const custody = new DatabaseSync(join(stateDir, 'custody.db'), { readOnly: true });
    try {
      const retained = custody
        .prepare(
          "SELECT bytes FROM recovery_version WHERE workspace_id = ? AND doc_id = ? AND reason LIKE 'delete-unsent:%'",
        )
        .get(workspaceId, docId) as { bytes?: Uint8Array } | undefined;
      return Buffer.from(retained?.bytes ?? []).toString('utf8');
    } finally {
      custody.close();
    }
  }

  async function waitForCustodyReplicaSource(
    workspaceId: string,
    docId: string,
    expected: string,
  ): Promise<void> {
    await pollUntil(
      () => custodyReplicaSource(workspaceId, docId) === expected,
      EVENT_WAIT_TIMEOUT_MS,
    );
  }

  function isDocumentUpdate(data: unknown): boolean {
    if (!(data instanceof Uint8Array)) return false;
    let offset = 0;
    const readUint = (): number => {
      let value = 0;
      let shift = 0;
      let byte: number;
      do {
        byte = data[offset++] ?? 0;
        value += (byte & 0x7f) * 2 ** shift;
        shift += 7;
      } while (byte & 0x80);
      return value;
    };
    const nameLength = readUint();
    offset += nameLength;
    return readUint() === MessageType.Sync && readUint() === 2;
  }

  function updatePayload(frame: Uint8Array): Uint8Array {
    let offset = 0;
    const readUint = (): number => {
      let value = 0;
      let shift = 0;
      let byte: number;
      do {
        byte = frame[offset++] ?? 0;
        value += (byte & 0x7f) * 2 ** shift;
        shift += 7;
      } while (byte & 0x80);
      return value;
    };
    const nameLength = readUint();
    offset += nameLength;
    readUint();
    readUint();
    const length = readUint();
    return frame.slice(offset, offset + length);
  }

  function interceptedTransport(
    mode: 'drop' | 'hold',
    onDocumentUpdate?: (frame: Uint8Array) => void,
  ): {
    transport: DaemonTransport;
    setOutbound: (enabled: boolean) => void;
  } {
    let interceptOutbound = false;
    const pending: Array<() => void> = [];
    class InterceptingWebSocket extends WebSocket {
      constructor(url: string) {
        super(url);
        const forward = this.send.bind(this) as (...args: unknown[]) => void;
        Object.defineProperty(this, 'send', {
          value: (...args: unknown[]) => {
            if (isDocumentUpdate(args[0])) {
              const frame =
                args[0] instanceof Uint8Array
                  ? new Uint8Array(args[0])
                  : args[0] instanceof ArrayBuffer
                    ? new Uint8Array(args[0])
                    : null;
              if (frame !== null) onDocumentUpdate?.(frame);
            }
            if (interceptOutbound && isDocumentUpdate(args[0])) {
              if (mode === 'hold') pending.push(() => forward(...args));
              return;
            }
            forward(...args);
          },
        });
      }
    }
    return {
      transport: {
        fetch: (input, init) => globalThis.fetch(input, init),
        WebSocketPolyfill: InterceptingWebSocket,
      },
      setOutbound: (enabled: boolean) => {
        interceptOutbound = enabled;
        if (!enabled && mode === 'hold') {
          for (const send of pending.splice(0)) send();
        }
      },
    };
  }

  function droppingTransport(): {
    transport: DaemonTransport;
    drop: (outbound: boolean) => void;
  } {
    const intercepted = interceptedTransport('drop');
    return { transport: intercepted.transport, drop: intercepted.setOutbound };
  }

  function holdingTransport(onDocumentUpdate?: (frame: Uint8Array) => void): {
    transport: DaemonTransport;
    hold: (outbound: boolean) => void;
  } {
    const intercepted = interceptedTransport('hold', onDocumentUpdate);
    return { transport: intercepted.transport, hold: intercepted.setOutbound };
  }

  async function mintLocalDoc(
    coordinator: SyncCoordinator,
    docName: string,
    body: string,
  ): Promise<void> {
    writeFileSync(join(folder, `${docName}.md`), body, 'utf-8');
    await settleFolder(coordinator);
    expect(await coordinator.repairDoc(docName)).toEqual({ ok: true });
    await pollUntil(async () => (await serverText(docName)) === body, 30_000);
  }

  async function liveRefusal(
    reason: string,
    stuckReason: string,
    blockSnapshot: boolean,
    breakCustody: boolean,
  ): Promise<void> {
    const prefix = newPrefix('live-refusal');
    const doc = `${prefix}-note`;
    const seed = '# Seed\n\naccepted content\n';
    const local = '# Local\n\nrefused content\n';
    let blockReads = false;
    let blockedReads = 0;
    const failureLog: string[] = [];
    let custodyFailureStatus: ReturnType<SyncCoordinator['stuckDocs']>[number] | undefined;
    const first: SyncCoordinator = await startCoordinator(prefix, {
      ...(breakCustody
        ? {
            logger: createDaemonLogger('refusal-custody', {
              level: 'warn',
              destination: {
                write: (line) => {
                  failureLog.push(line);
                  if (line.includes('"step":"custody"')) {
                    queueMicrotask(() => {
                      custodyFailureStatus = first
                        .stuckDocs()
                        .find((entry) => entry.docName === doc);
                    });
                  }
                },
              },
            }),
          }
        : {}),
      transport: {
        fetch: (input, init) => {
          if (blockReads && input.includes(encodeURIComponent(doc))) {
            blockedReads++;
            return Promise.resolve(new Response('snapshot unavailable', { status: 503 }));
          }
          return globalThis.fetch(input, init);
        },
      },
    });
    await mintLocalDoc(first, doc, seed);
    await pollUntil(() => eventsOfKind('acked').some((event) => event.docName === doc), 10_000);
    let refused = 0;
    let enforce = true;
    let failingDb: DatabaseSync | undefined;
    const priorAcks = eventsOfKind('acked').length;
    const extension = {
      async beforeSync({ documentName, connection, type }: beforeSyncPayload) {
        if (!enforce || documentName !== doc || type !== 2) return;
        refused++;
        blockReads = blockSnapshot;
        if (breakCustody && failingDb === undefined) {
          failingDb = new DatabaseSync(join(stateDir, 'custody.db'));
          failingDb.exec(
            "CREATE TRIGGER refuse_replica BEFORE INSERT ON replica BEGIN SELECT RAISE(ABORT, 'synthetic replica custody failure'); END",
          );
        }
        connection.send(
          new OutgoingMessage(connection.messageAddress)
            .writePermissionDenied(reason)
            .toUint8Array(),
        );
        throw new Error(reason);
      },
    };
    const extensions = server.hocuspocus.configuration.extensions;
    extensions.unshift(extension);
    try {
      writeFileSync(join(folder, `${doc}.md`), local);
      await first.rescan();
      await pollUntil(() => refused > 0, 10_000);
      await pollUntil(() => first.stuckDocs().some((entry) => entry.reason === stuckReason), 3_000);
      expect(eventsOfKind('push-dropped')).toContainEqual(
        expect.objectContaining({ docName: doc }),
      );
      if (breakCustody) {
        await pollUntil(
          () =>
            failureLog.some(
              (line) =>
                line.includes('"step":"custody"') &&
                line.includes('synthetic replica custody failure'),
            ),
          3_000,
        );
        await pollUntil(() => custodyFailureStatus !== undefined, 3_000);
        expect(custodyFailureStatus).toMatchObject({ attempts: 1 });
        expect(custodyFailureStatus?.detail).not.toContain('synthetic replica custody failure');
        failingDb?.exec('DROP TRIGGER refuse_replica');
        failingDb?.close();
        failingDb = undefined;
      }
      expect(eventsOfKind('acked')).toHaveLength(priorAcks);
      expect(fileText(`${doc}.md`)).toBe(local);
      expect(await serverText(doc)).toBe(seed);
      if (blockSnapshot) await pollUntil(() => blockedReads > 0, 3_000);
      const refusalCount = refused;
      await first.stop();
      if (blockSnapshot) {
        const custody = CustodyStore.open(join(stateDir, 'custody.db'));
        const saved = new Y.Doc();
        try {
          const key = { workspaceId: `ws-${prefix}`, docId: doc };
          const replica = custody.readReplica(key);
          expect(replica).not.toBeNull();
          if (replica === null) throw new Error('missing retained refused replica');
          Y.applyUpdate(saved, replica.updateBytes);
          expect(saved.getText('source').toString()).toBe(local);
        } finally {
          saved.destroy();
          custody.close();
        }
      }
      const second = await startCoordinator(prefix);
      expect(refused, 'restart does not replay the rejected update').toBe(refusalCount);
      expect(second.stuckDocs()).toEqual(
        expect.arrayContaining([expect.objectContaining({ reason: stuckReason })]),
      );
      expect(fileText(`${doc}.md`)).toBe(local);
      expect(await serverText(doc)).toBe(seed);
      enforce = false;
      const smaller = '# Fixed\n\nsmaller local content\n';
      writeFileSync(join(folder, `${doc}.md`), smaller);
      await second.rescan();
      await pollUntil(async () => (await serverText(doc)) === smaller, 10_000);
      expect(fileText(`${doc}.md`)).toBe(smaller);
    } finally {
      if (failingDb !== undefined) {
        failingDb.exec('DROP TRIGGER IF EXISTS refuse_replica');
        failingDb.close();
      }
      extensions.splice(extensions.indexOf(extension), 1);
    }
  }

  test.each([
    ['document-open-too-large', 'cloud-edit-too-large', false, false],
    ['document-open-too-large', 'cloud-edit-too-large', true, false],
    ['resident-limit', 'cloud-edit-capacity', false, false],
    ['resident-limit', 'cloud-edit-capacity', true, false],
    ['resident-limit', 'cloud-edit-capacity', false, true],
  ] as const)(
    'live %s refusal preserves the file and drops the outstanding push across restart (%s, snapshot unavailable: %s, custody failure: %s)',
    liveRefusal,
    45_000,
  );

  test('a capacity retry restored at restart lands an edit made before it is due', async () => {
    const prefix = newPrefix('capacity-restored-retry');
    const doc = `${prefix}-note`;
    const seed = '# Seed\n\naccepted content\n';
    const smaller = '# Fixed\n\nsmaller local content\n';
    const first = await startCoordinator(prefix, { retryBackoffMs: [6_000] });
    await mintLocalDoc(first, doc, seed);
    await pollUntil(() => eventsOfKind('acked').some((event) => event.docName === doc), 10_000);
    const extension = {
      async beforeSync({ documentName, connection, type }: beforeSyncPayload) {
        if (documentName !== doc || type !== 2) return;
        connection.send(
          new OutgoingMessage(connection.messageAddress)
            .writePermissionDenied('resident-limit')
            .toUint8Array(),
        );
        throw new Error('resident-limit');
      },
    };
    const extensions = server.hocuspocus.configuration.extensions;
    extensions.unshift(extension);
    try {
      writeFileSync(join(folder, `${doc}.md`), '# Local\n\nrefused content\n');
      await first.rescan();
      await pollUntil(
        () => first.stuckDocs().some((entry) => entry.reason === 'cloud-edit-capacity'),
        10_000,
      );
      await first.stop();
    } finally {
      extensions.splice(extensions.indexOf(extension), 1);
    }

    const second = await startCoordinator(prefix);
    writeFileSync(join(folder, `${doc}.md`), smaller);
    const restored = second.stuckDocs();
    expect(restored).toEqual([
      expect.objectContaining({ docName: doc, reason: 'cloud-edit-capacity' }),
    ]);
    expect(restored[0]?.nextRetryAt).toBeGreaterThan(Date.now());
    await second.rescan();

    await expect.poll(() => serverText(doc), { timeout: 15_000, interval: 100 }).toBe(smaller);
    await expect.poll(() => second.stuckDocs(), { timeout: 5_000, interval: 100 }).toEqual([]);
    expect(fileText(`${doc}.md`)).toBe(smaller);
  }, 45_000);

  test('a local edit does not re-admit a live capacity refusal before it is due when only its own connection was released', async () => {
    const prefix = newPrefix('capacity-own-teardown');
    const doc = `${prefix}-note`;
    const seed = '# Seed\n\naccepted content\n';
    const refused = '# Local\n\nrefused content\n';
    const first = await startCoordinator(prefix, { retryBackoffMs: [600_000] });
    await mintLocalDoc(first, doc, seed);
    await pollUntil(() => eventsOfKind('acked').some((event) => event.docName === doc), 10_000);
    const extension = {
      async beforeSync({ documentName, connection, type }: beforeSyncPayload) {
        if (documentName !== doc || type !== 2) return;
        connection.send(
          new OutgoingMessage(connection.messageAddress)
            .writePermissionDenied('resident-limit')
            .toUint8Array(),
        );
        throw new Error('resident-limit');
      },
    };
    const extensions = server.hocuspocus.configuration.extensions;
    extensions.unshift(extension);
    try {
      writeFileSync(join(folder, `${doc}.md`), refused);
      await first.rescan();
      await pollUntil(
        () => first.stuckDocs().some((entry) => entry.reason === 'cloud-edit-capacity'),
        10_000,
      );
      await first.settled;
      const [waiting, ...others] = first.stuckDocs();
      expect(others).toEqual([]);
      expect(waiting).toMatchObject({ docName: doc, reason: 'cloud-edit-capacity' });
      expect(waiting?.nextRetryAt).toBeGreaterThan(Date.now());

      const edited = '# Local\n\nedit made while waiting\n';
      writeFileSync(join(folder, `${doc}.md`), edited);
      await first.rescan();
      await first.settled;

      expect(first.stuckDocs()).toEqual([waiting]);
      expect(fileText(`${doc}.md`)).toBe(edited);
    } finally {
      extensions.splice(extensions.indexOf(extension), 1);
    }
  }, 45_000);

  async function refusalRebind(mode: 'live-size' | 'live-capacity'): Promise<() => Promise<void>> {
    const prefix = newPrefix('refusal-base');
    const doc = `${prefix}-note`;
    const seed = '# Shared\n\nfirst paragraph\n\nlast paragraph\n';
    const cloud = seed.replace('last paragraph', 'cloud change must survive');
    const local = seed.replace('first paragraph', 'local change must survive');
    const first = await startCoordinator(prefix);
    await mintLocalDoc(first, doc, seed);
    await pollUntil(() => eventsOfKind('acked').some((event) => event.docName === doc), 10_000);
    const reason = mode === 'live-size' ? 'document-open-too-large' : 'resident-limit';
    const extension = {
      async beforeSync({ documentName, connection, type }: beforeSyncPayload) {
        if (documentName !== doc || type !== 2) return;
        connection.send(
          new OutgoingMessage(connection.messageAddress)
            .writePermissionDenied(reason)
            .toUint8Array(),
        );
        throw new Error(reason);
      },
    };
    const extensions = server.hocuspocus.configuration.extensions;
    extensions.unshift(extension);
    try {
      writeFileSync(join(folder, `${doc}.md`), `${seed}refused change\n`);
      await first.rescan();
      await pollUntil(() => first.stuckDocs().length > 0, 10_000);
      await first.stop();
    } finally {
      extensions.splice(extensions.indexOf(extension), 1);
    }
    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);
    client.doc.transact(() => {
      client.ytext.delete(0, client.ytext.length);
      client.ytext.insert(0, cloud);
    });
    await pollUntil(async () => (await serverText(doc)) === cloud, 10_000);
    writeFileSync(join(folder, `${doc}.md`), local);
    const second = await startCoordinator(prefix);
    return async () => {
      await expect
        .poll(
          async () => {
            const text = await serverText(doc);
            const rows = second.stuckDocs();
            return text?.includes('local change must survive') === true ||
              rows.some((entry) => entry.reason === 'conflict')
              ? 'uploaded or conflicted'
              : { cloud: text, rows };
          },
          { timeout: 10_000, interval: 100 },
        )
        .toBe('uploaded or conflicted');
      expect(await serverText(doc)).toContain('cloud change must survive');
      await expect
        .poll(() => fileText(`${doc}.md`), { timeout: 10_000, interval: 100 })
        .toContain('local change must survive');
    };
  }

  test.each(['live-size', 'live-capacity'] as const)(
    'refusal rebind keeps the confirmed merge base across restart: %s',
    async (mode) => {
      const converges = await refusalRebind(mode);
      await converges();
    },
    45_000,
  );

  describe('R7 repair this file', () => {
    test('a local file the cloud has never seen is minted', async () => {
      const prefix = newPrefix('repair-local-only');
      const doc = `${prefix}-note`;
      const body = '# Local only\n\nnever reached the cloud\n';
      const coordinator = await startCoordinator(prefix);

      writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });

      await pollUntil(async () => (await serverText(doc)) === body, 20_000);
      expect(eventsOfKind('repair').at(-1)).toMatchObject({
        scope: 'file',
        docName: doc,
        outcome: 'bound',
      });
    }, 60_000);

    test('a cloud document with no local file is downloaded', async () => {
      const prefix = newPrefix('repair-cloud-only');
      const doc = `${prefix}-note`;
      const body = '# Cloud only\n\nnever reached the folder\n';
      seedServerDoc(doc, body);
      await pollUntil(async () => (await listServerDocs()).includes(doc), 30_000);

      const coordinator = await startCoordinator(prefix);
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });

      expect(fileText(`${doc}.md`)).toBe(body);
      expect(eventsOfKind('repair').at(-1)).toMatchObject({ outcome: 'downloaded' });
    }, 60_000);

    test('identical sides adopt, and a second run is a no-op', async () => {
      const prefix = newPrefix('repair-identical');
      const doc = `${prefix}-note`;
      const body = '# Identical\n\nboth sides agree\n';
      const coordinator = await startCoordinator(prefix);
      await mintLocalDoc(coordinator, doc, body);

      events = [];
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });
      expect(eventsOfKind('repair').at(-1)).toMatchObject({ outcome: 'bound' });
      expect(fileText(`${doc}.md`)).toBe(body);
      expect(await serverText(doc)).toBe(body);
      expect(eventsOfKind('doc-stuck')).toEqual([]);
    }, 60_000);

    test('diverged sides raise a conflict and preserve the local bytes', async () => {
      const prefix = newPrefix('repair-diverged');
      const doc = `${prefix}-note`;
      const cloudBody = '# Diverged\n\nthe version the cloud kept\n';
      const localBody = '# Diverged\n\nthe version only this computer has\n';
      const coordinator = await startCoordinator(prefix, { reconcileIntervalMs: 200 });
      writeFileSync(join(folder, `${doc}.md`), cloudBody, 'utf-8');
      await coordinator.rescan();
      await settleFolder(coordinator);
      expect(coordinator.settlingDetail()).toMatchObject({
        outboundOpen: true,
        pendingRelevance: 0,
      });
      expect(fileText(`${doc}.md`)).toBe(cloudBody);
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });
      await pollUntil(async () => (await serverText(doc)) === cloudBody, 30_000);

      events = [];
      writeFileSync(join(folder, `${doc}.md`), localBody, 'utf-8');
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });

      expect(eventsOfKind('repair').at(-1)).toMatchObject({ outcome: 'conflict' });
      expect(eventsOfKind('doc-stuck').at(-1)).toMatchObject({
        docName: doc,
        reason: 'conflict',
        owner: 'user',
        shape: 'both-modified',
      });
      expect(fileText(`${doc}.md`)).toBe(localBody);
      expect(await serverText(doc)).toBe(cloudBody);
      expect(trashFiles().map((entry) => entry.content)).toContain(localBody);

      const content = await coordinator.conflictContent(doc);
      expect(content).toMatchObject({
        docName: doc,
        relPath: `${doc}.md`,
        base: cloudBody,
        ours: localBody,
        theirs: cloudBody,
        shape: 'both-modified',
      });

      events = [];
      await wait(1_500);
      expect(fileText(`${doc}.md`)).toBe(localBody);
      expect(await serverText(doc)).toBe(cloudBody);
      expect(coordinator.stuckDocs()).toHaveLength(1);
      expect(eventsOfKind('materialized').filter((event) => event.docName === doc)).toEqual([]);
      expect(eventsOfKind('doc-unstuck')).toEqual([]);
    }, 60_000);

    test('the trash keeps local bytes that are not valid UTF-8 exactly, through Repair and Use the cloud version', async () => {
      const prefix = newPrefix('repair-bytes');
      const doc = `${prefix}-note`;
      const cloudBody = '# Bytes\n\nthe version the cloud kept\n';
      const localBytes = Buffer.concat([
        Buffer.from('# Bytes\n\nlatin-1 caf'),
        Buffer.from([0xe9, 0x0a]),
      ]);
      const coordinator = await startCoordinator(prefix, { reconcileIntervalMs: 200 });
      await coordinator.rescan();
      await mintLocalDoc(coordinator, doc, cloudBody);

      writeFileSync(join(folder, `${doc}.md`), localBytes);
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });
      expect(coordinator.stuckDocs()).toMatchObject([{ docName: doc, reason: 'conflict' }]);
      expect(trashBytes().filter((bytes) => bytes.equals(localBytes))).toHaveLength(1);

      expect(await coordinator.resolveDoc(doc, { strategy: 'cloud' })).toEqual({ ok: true });
      expect(fileText(`${doc}.md`)).toBe(cloudBody);
      expect(trashBytes().filter((bytes) => bytes.equals(localBytes))).toHaveLength(2);
    }, 60_000);

    test('a document that is gone on both sides repairs to nothing', async () => {
      const prefix = newPrefix('repair-nothing');
      const doc = `${prefix}-note`;
      const coordinator = await startCoordinator(prefix);
      await mintLocalDoc(coordinator, doc, '# Gone\n\nbody\n');

      rmSync(join(folder, `${doc}.md`));
      await deleteCloudDoc(`${doc}.md`);
      await pollUntil(async () => !(await listServerDocs()).includes(doc), 20_000);

      events = [];
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });
      expect(eventsOfKind('repair').at(-1)).toMatchObject({ outcome: 'nothing' });
    }, 60_000);

    test('a document gone on both sides repairs to nothing while the cloud metadata still finds it', async () => {
      const prefix = newPrefix('repair-removing');
      const doc = `${prefix}-note`;
      let metadataLags = false;
      let laggedMetadataAnswers = 0;
      const transport: DaemonTransport = {
        fetch: (input, init) => {
          if (metadataLags && input.includes('/documents/lookup') && input.includes(doc)) {
            laggedMetadataAnswers += 1;
            return Promise.resolve(Response.json({}));
          }
          return globalThis.fetch(input, init);
        },
      };
      const coordinator = await startCoordinator(prefix, { transport });
      await mintLocalDoc(coordinator, doc, '# Gone\n\nbody\n');

      rmSync(join(folder, `${doc}.md`));
      await deleteCloudDoc(`${doc}.md`);
      await pollUntil(async () => !(await listServerDocs()).includes(doc), 20_000);

      metadataLags = true;
      events = [];
      const repaired = await coordinator.repairDoc(doc);
      expect(laggedMetadataAnswers).toBeGreaterThan(0);
      expect(repaired).toEqual({ ok: true });
      expect(eventsOfKind('repair').at(-1)).toMatchObject({ outcome: 'nothing' });
    }, 60_000);

    test('repair refuses while the cloud is unreachable', async () => {
      const prefix = newPrefix('repair-offline');
      let failList = true;
      const transport: DaemonTransport = {
        fetch: async (input, init) => {
          if (failList && isBrainListing(input)) throw new TypeError('fetch failed');
          return globalThis.fetch(input, init);
        },
      };
      const coordinator = await startCoordinator(prefix, {
        transport,
        reconcileIntervalMs: 120,
      });

      await pollUntil(() => coordinator.reachable === false, 20_000);
      expect(await coordinator.repairDoc('anything')).toMatchObject({
        ok: false,
        reason: 'offline',
      });
      expect(await coordinator.repairFolder()).toMatchObject({ ok: false, reason: 'offline' });
      failList = false;
    }, 60_000);

    test('a local failure after the cloud answers the listing keeps the cloud reachable and repair names the local problem', async () => {
      const prefix = newPrefix('repair-local-listing');
      const workspaceId = `ws-${prefix}`;
      const coordinator = await startCoordinator(prefix, { reconcileIntervalMs: PAUSED_MS });
      await coordinator.reconcileServerIndex();

      const writeCustody = (sql: string, ...params: string[]) => {
        const db = new DatabaseSync(join(stateDir, 'custody.db'));
        try {
          db.prepare(sql).run(...params);
        } finally {
          db.close();
        }
      };
      writeCustody(
        `INSERT INTO asset_custody
           (workspace_id, asset_id, rel_path, rel_path_fold, sha256, byte_length, seq, etag)
         VALUES (?, 'unreadable', 'unreadable.png', 'unreadable.png', ?, 1, 1, 'not-an-etag')`,
        workspaceId,
        'a'.repeat(64),
      );

      events = [];
      for (let pass = 0; pass < 3; pass++) await coordinator.reconcileServerIndex();

      const localProblem = expect.stringMatching(
        /^Folder sync is retrying after a problem on this computer: .*malformed etag column/,
      );
      expect(coordinator.reachable).toBe(true);
      expect(events).not.toContainEqual(
        expect.objectContaining({ kind: 'reachability', reachable: false }),
      );
      expect(
        events.filter(
          (event) =>
            event.kind === 'error' && event.message.startsWith('Folder sync is retrying after'),
        ),
      ).toEqual([{ kind: 'error', message: localProblem, docName: null }]);
      expect(await coordinator.repairFolder()).toEqual({
        ok: false,
        reason: 'error',
        message: expect.stringContaining('malformed etag column'),
      });

      writeCustody(
        "DELETE FROM asset_custody WHERE workspace_id = ? AND asset_id = 'unreadable'",
        workspaceId,
      );
      await coordinator.reconcileServerIndex();
      expect(await coordinator.repairFolder()).toEqual({ ok: true });
    }, 60_000);
  });

  test('legacy folder Repair does not dispatch a manual Retry for a scheduled create', async () => {
    const prefix = newPrefix('legacy-repair');
    const doc = `${prefix}-note`;
    let failCreate = true;
    let manualRetries = 0;
    const coordinator = await startCoordinator(prefix, {
      retryBackoffMs: [PAUSED_MS],
      failureInjector: (site, context) => {
        if (context.docName !== doc) return null;
        if (site === 'command') manualRetries++;
        if (site !== 'batch-op' || !failCreate) return null;
        failCreate = false;
        return FAILURE_FIXTURES.internal();
      },
    });

    writeFileSync(join(folder, `${doc}.md`), '# Stuck\n\nbody\n', 'utf-8');
    await coordinator.rescan();
    await pollUntil(() => coordinator.stuckDocs().length === 1, 20_000);
    expect(coordinator.stuckDocs()).toMatchObject([
      { docName: doc, owner: 'system', recovery: { lifecycle: 'scheduled' } },
    ]);
    expect(await serverText(doc)).toBeNull();

    expect(await coordinator.repairFolder()).toEqual({ ok: true });
    expect(manualRetries).toBe(0);
  }, 60_000);

  describe('R9 and R19 resolving a conflict', () => {
    async function divergedDoc(
      prefix: string,
      doc: string,
      overrides: Overrides = {},
    ): Promise<{ coordinator: SyncCoordinator; cloudBody: string; localBody: string }> {
      const cloudBody = '# Diverged\n\nthe cloud version\n';
      const localBody = '# Diverged\n\nthe local version\n';
      const coordinator = await startCoordinator(prefix, {
        reconcileIntervalMs: 200,
        ...overrides,
      });
      await coordinator.rescan();
      await mintLocalDoc(coordinator, doc, cloudBody);
      writeFileSync(join(folder, `${doc}.md`), localBody, 'utf-8');
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });
      expect(coordinator.stuckDocs()).toHaveLength(1);
      return { coordinator, cloudBody, localBody };
    }

    test('keep my version pushes the local bytes to the cloud', async () => {
      const prefix = newPrefix('resolve-mine');
      const doc = `${prefix}-note`;
      const { coordinator, localBody } = await divergedDoc(prefix, doc);

      expect(await coordinator.resolveDoc(doc, { strategy: 'mine' })).toEqual({ ok: true });
      await pollUntil(async () => (await serverText(doc)) === localBody, 20_000);

      expect(fileText(`${doc}.md`)).toBe(localBody);
      expect(coordinator.stuckDocs()).toEqual([]);
      expect(eventsOfKind('doc-unstuck').at(-1)).toMatchObject({ docName: doc, how: 'resolve' });
      expect(await coordinator.conflictContent(doc)).toBeNull();
    }, 60_000);

    test('keep my version of a file grown past the page line is refused with the line, and the conflict and the cloud text stay', async () => {
      const prefix = newPrefix('resolve-mine-oversize');
      const doc = `${prefix}-note`;
      const { coordinator, cloudBody, localBody } = await divergedDoc(prefix, doc);
      const grown = `# Diverged\n\n${'a'.repeat(512 * 1024)}\n`;
      writeFileSync(join(folder, `${doc}.md`), grown, 'utf-8');

      const result = await coordinator.resolveDoc(doc, { strategy: 'mine' });

      expect(result).toMatchObject({ ok: false, reason: 'too-large', limitBytes: 524288 });
      expect(result.ok === false && result.message).toContain(`'${doc}.md'`);
      expect(result.ok === false && result.message).toContain('512 KiB page limit');
      expect(await coordinator.conflictContent(doc)).toMatchObject({ ours: localBody });
      expect(await serverText(doc)).toBe(cloudBody);
      expect(fileText(`${doc}.md`)).toBe(grown);
      expect(coordinator.stuckDocs()).toMatchObject([{ docName: doc, reason: 'conflict' }]);
    }, 60_000);

    test('a page the server cannot open while resolving keeps the conflict, its shape and its Resolve, and reports the failure', async () => {
      const prefix = newPrefix('resolve-open-refused');
      const doc = `${prefix}-note`;
      let refuseOpen = false;
      const { coordinator, cloudBody, localBody } = await divergedDoc(prefix, doc, {
        failureInjector: (site, context) =>
          refuseOpen && site === 'command' && context.docName === doc
            ? new DocumentOpenFailedError(doc)
            : null,
      });
      const [conflict] = coordinator.stuckDocs();
      expect(conflict).toMatchObject({
        docName: doc,
        reason: 'conflict',
        shape: expect.any(String),
      });

      refuseOpen = true;
      const refused = await coordinator.resolveDoc(doc, { strategy: 'cloud' });
      refuseOpen = false;

      expect(refused).toMatchObject({ ok: false, message: expect.stringContaining(doc) });
      expect(coordinator.stuckDocs()).toEqual([
        expect.objectContaining({ docName: doc, reason: 'conflict', shape: conflict?.shape }),
      ]);
      expect(await coordinator.conflictContent(doc)).toMatchObject({ ours: localBody });
      expect(await coordinator.resolveDoc(doc, { strategy: 'cloud' })).toEqual({ ok: true });
      expect(fileText(`${doc}.md`)).toBe(cloudBody);
      expect(coordinator.stuckDocs()).toEqual([]);
    }, 60_000);

    test('use the cloud version trashes the local copy and materialises the cloud text', async () => {
      const prefix = newPrefix('resolve-cloud');
      const doc = `${prefix}-note`;
      const { coordinator, cloudBody, localBody } = await divergedDoc(prefix, doc);

      expect(await coordinator.resolveDoc(doc, { strategy: 'cloud' })).toEqual({ ok: true });

      expect(fileText(`${doc}.md`)).toBe(cloudBody);
      expect(await serverText(doc)).toBe(cloudBody);
      expect(trashFiles().map((entry) => entry.content)).toContain(localBody);
      expect(coordinator.stuckDocs()).toEqual([]);
    }, 60_000);

    test('keep both writes the local version to a conflict copy that stays a file, and keeps the cloud text in place', async () => {
      const prefix = newPrefix('resolve-both');
      const doc = `${prefix}-note`;
      const { coordinator, cloudBody, localBody } = await divergedDoc(prefix, doc);

      expect(await coordinator.resolveDoc(doc, { strategy: 'both' })).toEqual({ ok: true });

      expect(fileText(`${doc}.md`)).toBe(cloudBody);
      const copies = conflictCopiesOf(`${doc}.md`);
      expect(copies).toHaveLength(1);
      const [copy = ''] = copies;
      expect(fileText(copy)).toBe(localBody);
      expect(fileRouteOfName(copy)).toBe('file');
      expect(await serverText(doc)).toBe(cloudBody);
      expect((await listServerDocs()).filter((name) => name.startsWith(prefix))).toEqual([doc]);
      expect(coordinator.stuckDocs()).toEqual([]);
    }, 60_000);

    test.skipIf(process.platform === 'win32')(
      "keep both gives the conflict copy the file's own mode and the rewritten file keeps it",
      async () => {
        const prefix = newPrefix('resolve-both-mode');
        const doc = `${prefix}-note`;
        const { coordinator, cloudBody, localBody } = await divergedDoc(prefix, doc);
        chmodSync(join(folder, `${doc}.md`), 0o750);

        expect(await coordinator.resolveDoc(doc, { strategy: 'both' })).toEqual({ ok: true });

        expect(fileText(`${doc}.md`)).toBe(cloudBody);
        const [copy = ''] = conflictCopiesOf(`${doc}.md`);
        expect(fileText(copy)).toBe(localBody);
        expect(statSync(join(folder, copy)).mode & 0o7777).toBe(0o750);
        expect(statSync(join(folder, `${doc}.md`)).mode & 0o7777).toBe(0o750);
      },
      60_000,
    );

    test('a merged text is written to disk and pushed to the cloud', async () => {
      const prefix = newPrefix('resolve-content');
      const doc = `${prefix}-note`;
      const { coordinator } = await divergedDoc(prefix, doc);
      const merged = '# Diverged\n\nthe cloud version\n\nthe local version\n';

      const shown = await coordinator.conflictContent(doc);
      expect(
        await coordinator.resolveDoc(
          doc,
          { strategy: 'content', content: merged },
          shown?.revision,
        ),
      ).toEqual({
        ok: true,
      });
      await pollUntil(async () => (await serverText(doc)) === merged, 20_000);
      expect(fileText(`${doc}.md`)).toBe(merged);
      expect(coordinator.stuckDocs()).toEqual([]);
    }, 60_000);

    test('resolving a document with no conflict answers not-stuck', async () => {
      const prefix = newPrefix('resolve-not-stuck');
      const doc = `${prefix}-note`;
      const coordinator = await startCoordinator(prefix, {
        failureInjector: (site, context) =>
          site === 'batch-op' && context.docName === doc ? FAILURE_FIXTURES.permission() : null,
      });
      writeFileSync(join(folder, `${doc}.md`), '# Not stuck\n\nbody\n', 'utf-8');
      await coordinator.rescan();
      await pollUntil(() => coordinator.stuckDocs().length === 1, 20_000);

      expect(await coordinator.resolveDoc(doc, { strategy: 'mine' })).toMatchObject({
        ok: false,
        reason: 'not-stuck',
      });
    }, 60_000);

    test('a cloud delete of a locally edited file is a modify-delete conflict', {
      timeout: 90_000,
    }, async () => {
      const prefix = newPrefix('modify-delete');
      const doc = `${prefix}-note`;
      const body = '# Modify delete\n\nthe synced body\n';
      const edited = '# Modify delete\n\nedited here after the cloud deleted it\n';
      const first = await startCoordinator(prefix);
      await mintLocalDoc(first, doc, body);
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);

      await deleteCloudDoc(`${doc}.md`);
      await pollUntil(async () => !(await listServerDocs()).includes(doc), 20_000);
      writeFileSync(join(folder, `${doc}.md`), edited, 'utf-8');

      events = [];
      const second = await startCoordinator(prefix, { reconcileIntervalMs: 200 });
      await pollUntil(() => second.stuckDocs().length === 1, 20_000);

      expect(second.stuckDocs()[0]).toMatchObject({
        docName: doc,
        reason: 'conflict',
        owner: 'user',
        shape: 'modify-delete',
      });
      const content = await second.conflictContent(doc);
      expect(content).toMatchObject({ ours: edited, theirs: '', shape: 'modify-delete' });

      await wait(1_500);
      expect(fileText(`${doc}.md`)).toBe(edited);
      expect(second.stuckDocs()).toHaveLength(1);
      expect(
        eventsOfKind('notice').filter((event) => event.reason === 'delete-lost-to-edit').length,
      ).toBeLessThanOrEqual(1);

      expect(await second.resolveDoc(doc, { strategy: 'mine' })).toEqual({ ok: true });
      await pollUntil(async () => (await serverText(doc)) === edited, 20_000);
      expect(second.stuckDocs()).toEqual([]);
    });

    test('a cloud delete of an untouched local file is propagated, not raised as a conflict', async () => {
      const prefix = newPrefix('delete-untouched');
      const doc = `${prefix}-note`;
      const body = '# Untouched\n\nnever edited locally\n';
      const first = await startCoordinator(prefix);
      await mintLocalDoc(first, doc, body);
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);

      await deleteCloudDoc(`${doc}.md`);
      await pollUntil(async () => !(await listServerDocs()).includes(doc), 20_000);

      const second = await startCoordinator(prefix, { reconcileIntervalMs: 200 });
      await pollUntil(() => !existsSync(join(folder, `${doc}.md`)), 20_000);
      expect(second.stuckDocs()).toEqual([]);
    }, 90_000);

    test('use the cloud version on a modify-delete trashes the local file', async () => {
      const prefix = newPrefix('modify-delete-cloud');
      const doc = `${prefix}-note`;
      const body = '# Modify delete\n\nthe synced body\n';
      const edited = '# Modify delete\n\nedited here after the cloud deleted it\n';
      const first = await startCoordinator(prefix);
      await mintLocalDoc(first, doc, body);
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);

      await deleteCloudDoc(`${doc}.md`);
      await pollUntil(async () => !(await listServerDocs()).includes(doc), 20_000);
      writeFileSync(join(folder, `${doc}.md`), edited, 'utf-8');

      const second = await startCoordinator(prefix, { reconcileIntervalMs: 200 });
      await pollUntil(() => second.stuckDocs().length === 1, 20_000);

      expect(await second.resolveDoc(doc, { strategy: 'cloud' })).toEqual({ ok: true });
      expect(existsSync(join(folder, `${doc}.md`))).toBe(false);
      expect(trashFiles().map((entry) => entry.content)).toContain(edited);
      expect(second.stuckDocs()).toEqual([]);
    }, 90_000);
  });

  describe('R10 quarantine is enforced and self-clearing', () => {
    test('cloud conflict markers are never written to disk and clear themselves', async () => {
      const prefix = newPrefix('quarantine');
      const doc = `${prefix}-note`;
      const clean = '# Quarantine\n\nthe clean body\n';
      seedServerDoc(doc, clean);
      await pollUntil(async () => (await listServerDocs()).includes(doc), 30_000);

      const coordinator = await startCoordinator(prefix);
      await coordinator.bindExisting(doc, `${doc}.md`);
      await pollUntil(() => fileText(`${doc}.md`) === clean, 20_000);

      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      const marked = '# Quarantine\n\n<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> theirs\n';
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, marked);
      });

      await pollUntil(() => coordinator.stuckDocs().length === 1, 20_000);
      expect(coordinator.stuckDocs()[0]).toMatchObject({
        docName: doc,
        reason: 'cloud-conflict-markers',
        owner: 'user',
      });
      await wait(400);
      expect(fileText(`${doc}.md`)).toBe(clean);

      const repaired = '# Quarantine\n\nfixed in the cloud editor\n';
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, repaired);
      });

      await pollUntil(() => fileText(`${doc}.md`) === repaired, 20_000);
      expect(coordinator.stuckDocs()).toEqual([]);
      expect(eventsOfKind('doc-unstuck').at(-1)).toMatchObject({ docName: doc, how: 'server' });
    }, 90_000);
  });

  describe('N1 repair never discards bytes the cloud has not acknowledged', () => {
    test('repair preserves an unacknowledged replica that the disk has since overwritten', async () => {
      const prefix = newPrefix('repair-unsent');
      const doc = `${prefix}-note`;
      const settled = '# Unsent\n\nthe version both sides agreed on\n';
      const unsent = '# Unsent\n\nthe push the cloud never received\n';
      const typed = '# Unsent\n\nthe version typed after that push\n';
      const dropping = droppingTransport();
      const coordinator = await startCoordinator(prefix, { transport: dropping.transport });
      await mintLocalDoc(coordinator, doc, settled);

      dropping.drop(true);
      writeFileSync(join(folder, `${doc}.md`), unsent, 'utf-8');
      await coordinator.rescan();
      await settleFolder(coordinator);
      expect(await serverText(doc)).toBe(settled);

      writeFileSync(join(folder, `${doc}.md`), typed, 'utf-8');
      dropping.drop(false);
      events = [];
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });

      const trashed = trashFiles();
      expect(trashed.map((entry) => entry.content)).toContain(typed);
      expect(trashed.map((entry) => entry.content)).toContain(unsent);
      expect(trashed.some((entry) => entry.relPath.endsWith(`${doc}.md.unsent`))).toBe(true);
      expect(eventsOfKind('push-dropped').at(-1)).toMatchObject({
        docName: doc,
        relPath: `${doc}.md`,
      });
      expect(fileText(`${doc}.md`)).toBe(typed);
      expect(await serverText(doc)).toBe(settled);
    }, 90_000);

    test('an unacknowledged replica equal to the local file is not duplicated into the trash', async () => {
      const prefix = newPrefix('repair-unsent-equal');
      const doc = `${prefix}-note`;
      const settled = '# Settled\n\nthe version both sides agreed on\n';
      const unsent = '# Settled\n\nthe push the cloud never received\n';
      const dropping = droppingTransport();
      const coordinator = await startCoordinator(prefix, { transport: dropping.transport });
      await mintLocalDoc(coordinator, doc, settled);

      dropping.drop(true);
      writeFileSync(join(folder, `${doc}.md`), unsent, 'utf-8');
      await coordinator.rescan();
      await settleFolder(coordinator);
      expect(await serverText(doc)).toBe(settled);

      dropping.drop(false);
      events = [];
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });

      const trashed = trashFiles();
      expect(trashed.filter((entry) => entry.relPath.endsWith('.unsent'))).toEqual([]);
      expect(trashed.filter((entry) => entry.content === unsent)).toHaveLength(1);
      expect(eventsOfKind('push-dropped').at(-1)).toMatchObject({ docName: doc });
      expect(eventsOfKind('repair').at(-1)).toMatchObject({ outcome: 'conflict' });
      expect(fileText(`${doc}.md`)).toBe(unsent);
      expect(await serverText(doc)).toBe(settled);
    }, 90_000);

    test('a cloud document created during the mint is adopted or raised, never overwritten', async () => {
      const prefix = newPrefix('mint-race');
      const doc = `${prefix}-note`;
      const localBody = '# Race\n\nthe version this computer minted\n';
      const cloudBody = '# Race\n\nthe version another writer created first\n';
      let raced = false;
      const coordinator = await startCoordinator(prefix, {
        transport: {
          fetch: async (input, init) => {
            if (!raced && input.includes('/api/create-page')) {
              raced = true;
              seedServerDoc(doc, cloudBody);
              await pollUntil(async () => (await listServerDocs()).includes(doc), 30_000);
            }
            return globalThis.fetch(input, init);
          },
        },
      });

      writeFileSync(join(folder, `${doc}.md`), localBody, 'utf-8');
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });

      expect(raced).toBe(true);
      expect(await serverText(doc)).toBe(cloudBody);
      expect(fileText(`${doc}.md`)).toBe(localBody);
      expect(eventsOfKind('repair').at(-1)).toMatchObject({ outcome: 'conflict' });
      expect(coordinator.stuckDocs()[0]).toMatchObject({
        docName: doc,
        reason: 'conflict',
        owner: 'user',
        shape: 'both-modified',
      });
      expect(await coordinator.conflictContent(doc)).toMatchObject({
        ours: localBody,
        theirs: cloudBody,
      });
    }, 90_000);
  });

  describe('R7 a repair conflict survives a restart', () => {
    test('a restart re-announces the conflict instead of clearing it', async () => {
      const prefix = newPrefix('repair-restart');
      const doc = `${prefix}-note`;
      const cloudBody = '# Restart\n\nthe cloud version\n';
      const localBody = '# Restart\n\nthe local version\n';
      const first = await startCoordinator(prefix);
      await mintLocalDoc(first, doc, cloudBody);
      writeFileSync(join(folder, `${doc}.md`), localBody, 'utf-8');
      expect(await first.repairDoc(doc)).toEqual({ ok: true });
      expect(first.stuckDocs()).toHaveLength(1);
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);

      events = [];
      const second = await startCoordinator(prefix);
      expect(second.stuckDocs()).toMatchObject([
        { docName: doc, reason: 'conflict', owner: 'user', shape: 'both-modified' },
      ]);
      expect(await second.conflictContent(doc)).toMatchObject({
        ours: localBody,
        theirs: cloudBody,
      });
      expect(eventsOfKind('doc-stuck').at(-1)).toMatchObject({ docName: doc, reason: 'conflict' });
      expect(eventsOfKind('doc-unstuck')).toEqual([]);
      expect(fileText(`${doc}.md`)).toBe(localBody);
      expect(await serverText(doc)).toBe(cloudBody);
    }, 90_000);
  });

  describe('R9 an edit between the preview and Apply', () => {
    async function divergedConflict(
      prefix: string,
      doc: string,
      cloudBody: string,
      localBody: string,
    ): Promise<SyncCoordinator> {
      const coordinator = await startCoordinator(prefix);
      await mintLocalDoc(coordinator, doc, cloudBody);
      writeFileSync(join(folder, `${doc}.md`), localBody, 'utf-8');
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });
      expect(await coordinator.conflictContent(doc)).toMatchObject({ ours: localBody });
      return coordinator;
    }

    test('the revision that was shown is refused until the renderer reloads the sides', async () => {
      const prefix = newPrefix('resolve-revision');
      const doc = `${prefix}-note`;
      const cloudBody = '# Diverged\n\nthe cloud version\n';
      const localBody = '# Diverged\n\nthe local version\n';
      const coordinator = await divergedConflict(prefix, doc, cloudBody, localBody);

      const shown = await coordinator.conflictContent(doc);
      expect(shown?.revision).toBeTruthy();
      const typed = '# Diverged\n\nthe version typed while the diff view was open\n';
      writeFileSync(join(folder, `${doc}.md`), typed, 'utf-8');
      const merged = `${cloudBody}\n${localBody}`;

      expect(
        await coordinator.resolveDoc(
          doc,
          { strategy: 'content', content: merged },
          shown?.revision,
        ),
      ).toEqual({
        ok: false,
        reason: 'stale',
        message: expect.stringContaining(`${doc}.md`),
      });
      expect(fileText(`${doc}.md`)).toBe(typed);
      expect(trashFiles().map((entry) => entry.content)).toContain(typed);
      expect(coordinator.stuckDocs()).toHaveLength(1);

      expect(
        await coordinator.resolveDoc(
          doc,
          { strategy: 'content', content: merged },
          shown?.revision,
        ),
      ).toMatchObject({ ok: false, reason: 'stale' });
      expect(await serverText(doc)).toBe(cloudBody);
      expect(coordinator.stuckDocs()).toHaveLength(1);

      const reloaded = await coordinator.conflictContent(doc);
      expect(reloaded).toMatchObject({ ours: typed, theirs: cloudBody });
      expect(reloaded?.revision).not.toBe(shown?.revision);

      expect(
        await coordinator.resolveDoc(
          doc,
          { strategy: 'content', content: merged },
          reloaded?.revision,
        ),
      ).toEqual({ ok: true });
      await pollUntil(async () => (await serverText(doc)) === merged, 20_000);
      expect(fileText(`${doc}.md`)).toBe(merged);
      expect(coordinator.stuckDocs()).toEqual([]);
      expect(trashFiles().filter((entry) => entry.content === typed)).toHaveLength(1);
    }, 120_000);

    test('a merged Apply needs the revision it was built from, and a shortcut rechecks the sides', async () => {
      const prefix = newPrefix('resolve-stale');
      const doc = `${prefix}-note`;
      const cloudBody = '# Diverged\n\nthe cloud version\n';
      const localBody = '# Diverged\n\nthe local version\n';
      const coordinator = await divergedConflict(prefix, doc, cloudBody, localBody);

      const typed = '# Diverged\n\nthe version typed while the diff view was open\n';
      writeFileSync(join(folder, `${doc}.md`), typed, 'utf-8');
      const merged = `${cloudBody}\n${localBody}`;

      expect(await coordinator.resolveDoc(doc, { strategy: 'content', content: merged })).toEqual({
        ok: false,
        reason: 'error',
        message: expect.stringContaining(`${doc}.md`),
      });
      expect(fileText(`${doc}.md`)).toBe(typed);
      expect(await serverText(doc)).toBe(cloudBody);

      expect(await coordinator.resolveDoc(doc, { strategy: 'content', content: merged })).toEqual({
        ok: false,
        reason: 'error',
        message: expect.stringContaining(`${doc}.md`),
      });
      expect(await serverText(doc)).toBe(cloudBody);
      expect(coordinator.stuckDocs()).toHaveLength(1);

      expect(await coordinator.resolveDoc(doc, { strategy: 'mine' })).toEqual({
        ok: false,
        reason: 'stale',
        message: expect.stringContaining(`${doc}.md`),
      });
      expect(trashFiles().map((entry) => entry.content)).toContain(typed);
      expect(await coordinator.conflictContent(doc)).toMatchObject({
        ours: typed,
        theirs: cloudBody,
      });
      expect(coordinator.stuckDocs()).toHaveLength(1);

      expect(await coordinator.resolveDoc(doc, { strategy: 'mine' })).toEqual({ ok: true });
      await pollUntil(async () => (await serverText(doc)) === typed, 20_000);
      expect(fileText(`${doc}.md`)).toBe(typed);
      expect(coordinator.stuckDocs()).toEqual([]);
    }, 90_000);

    test('keep my version keeps the text on disk after the file is edited back to the base', async () => {
      const prefix = newPrefix('resolve-mine-base');
      const doc = `${prefix}-note`;
      const cloudBody = '# Diverged\n\nthe cloud version\n';
      const localBody = '# Diverged\n\nthe local version\n';
      const coordinator = await divergedConflict(prefix, doc, cloudBody, localBody);

      writeFileSync(join(folder, `${doc}.md`), cloudBody, 'utf-8');
      const shown = await coordinator.conflictContent(doc);
      expect(shown).toMatchObject({ base: cloudBody, ours: localBody, theirs: cloudBody });

      events = [];
      expect(await coordinator.resolveDoc(doc, { strategy: 'mine' }, shown?.revision)).toEqual({
        ok: true,
      });
      expect(fileText(`${doc}.md`)).toBe(cloudBody);
      await pollUntil(
        () =>
          !eventsOfKind('pushed').some((event) => event.docName === doc) ||
          eventsOfKind('acked').some((event) => event.docName === doc),
        20_000,
      );
      expect(await serverText(doc)).toBe(cloudBody);
      expect(coordinator.stuckDocs()).toEqual([]);
    }, 90_000);
  });

  describe('R10 quarantine is enforced at the materialisation boundary', () => {
    test('repair refuses to download a cloud copy that carries conflict markers', async () => {
      const prefix = newPrefix('quarantine-repair');
      const doc = `${prefix}-note`;
      const marked = '# Quarantine\n\n<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> theirs\n';
      seedServerDoc(doc, marked);
      await pollUntil(async () => (await listServerDocs()).includes(doc), 30_000);

      const coordinator = await startCoordinator(prefix);
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });

      expect(fileText(`${doc}.md`)).toBeNull();
      expect(eventsOfKind('repair').at(-1)).toMatchObject({ scope: 'file', outcome: 'conflict' });
      expect(coordinator.stuckDocs()).toMatchObject([
        { docName: doc, reason: 'cloud-conflict-markers', owner: 'user' },
      ]);
    }, 90_000);
  });

  describe('R19 deletion-shaped resolutions', () => {
    async function modifyDeleteDoc(
      prefix: string,
      doc: string,
      body: string,
      edited: string,
    ): Promise<SyncCoordinator> {
      const first = await startCoordinator(prefix);
      await mintLocalDoc(first, doc, body);
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);

      await deleteCloudDoc(`${doc}.md`);
      await pollUntil(async () => !(await listServerDocs()).includes(doc), 20_000);
      await pollUntil(async () => (await serverText(doc)) === null, 20_000);
      writeFileSync(join(folder, `${doc}.md`), edited, 'utf-8');

      const second = await startCoordinator(prefix, { reconcileIntervalMs: 200 });
      await second.initialScanSettled;
      await pollUntil(() => second.stuckDocs().length === 1, 20_000);
      expect(second.stuckDocs()[0]).toMatchObject({ shape: 'modify-delete' });
      expect(await serverText(doc)).toBeNull();
      return second;
    }

    async function deleteModifyDoc(
      prefix: string,
      doc: string,
      body: string,
    ): Promise<SyncCoordinator> {
      const first = await startCoordinator(prefix);
      await mintLocalDoc(first, doc, body);
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);

      rmSync(join(folder, `${doc}.md`));
      await wait(200);
      const custody = CustodyStore.open(join(stateDir, 'custody.db'));
      const workspaceId = `ws-${prefix}`;
      try {
        custody.recordConflict(
          { workspaceId, docId: doc },
          { reason: 'local-deleted', base: body, ours: '', theirs: body },
          2,
        );
        custody.upsertDocStatus(workspaceId, {
          docId: doc,
          incidentId: crypto.randomUUID(),
          relPath: `${doc}.md`,
          reason: 'conflict',
          owner: 'user',
          shape: 'delete-modify',
          detail: 'the cloud changed this file after it was deleted here',
          attempts: 1,
          firstSeenMs: Date.now(),
          nextRetryAtMs: null,
        });
      } finally {
        custody.close();
      }

      events = [];
      const second = await startCoordinator(prefix);
      expect(second.stuckDocs()).toMatchObject([
        { docName: doc, reason: 'conflict', shape: 'delete-modify' },
      ]);
      return second;
    }

    test('keep both on a modify-delete recreates the cloud copy and keeps the only local file', {
      timeout: 120_000,
    }, async () => {
      const prefix = newPrefix('md-both');
      const doc = `${prefix}-note`;
      const edited = '# Modify delete\n\nedited here after the cloud deleted it\n';
      const coordinator = await modifyDeleteDoc(prefix, doc, '# Modify delete\n\nbody\n', edited);

      expect(await coordinator.resolveDoc(doc, { strategy: 'both' })).toEqual({ ok: true });
      await pollUntil(async () => (await serverText(doc)) === edited, 20_000);
      expect(fileText(`${doc}.md`)).toBe(edited);
      expect(conflictCopiesOf(`${doc}.md`)).toEqual([]);
      expect(coordinator.stuckDocs()).toEqual([]);
    });

    test('a merged text on a modify-delete is written to disk and recreated in the cloud', {
      tags: ['known-bug'],
      meta: {
        issue: 'https://linear.app/inkeep/issue/PRD-10951',
        owner: 'known-reds',
        until: '2027-01-31',
      },
      timeout: 120_000,
    }, async () => {
      const prefix = newPrefix('md-content');
      const doc = `${prefix}-note`;
      const edited = '# Modify delete\n\nedited here after the cloud deleted it\n';
      const merged = '# Modify delete\n\nthe text the user settled on\n';
      const coordinator = await modifyDeleteDoc(prefix, doc, '# Modify delete\n\nbody\n', edited);

      const shown = await coordinator.conflictContent(doc);
      await expectKnownBug(
        /expected \{ ok: false, reason: 'error', …\(1\) \} to deeply equal \{ ok: true \}/,
        async () => {
          expect(
            await coordinator.resolveDoc(
              doc,
              { strategy: 'content', content: merged },
              shown?.revision,
            ),
          ).toEqual({
            ok: true,
          });
          await pollUntil(async () => (await serverText(doc)) === merged, 20_000);
          expect(fileText(`${doc}.md`)).toBe(merged);
          expect(coordinator.stuckDocs()).toEqual([]);
        },
      );
    });

    test('keep my version on a delete-modify confirms the deletion in the cloud', async () => {
      const prefix = newPrefix('dm-mine');
      const doc = `${prefix}-note`;
      const body = '# Delete modify\n\nthe cloud version\n';
      const coordinator = await deleteModifyDoc(prefix, doc, body);

      expect(await coordinator.resolveDoc(doc, { strategy: 'mine' })).toEqual({ ok: true });
      await pollUntil(async () => !(await listServerDocs()).includes(doc), 20_000);
      expect(fileText(`${doc}.md`)).toBeNull();
      expect(coordinator.stuckDocs()).toEqual([]);
      expect(eventsOfKind('deleted').at(-1)).toMatchObject({
        relPath: `${doc}.md`,
        direction: 'local',
      });
    }, 120_000);

    test('a cloud edit after the preview refuses the deletion until the sides are reloaded', async () => {
      const prefix = newPrefix('dm-mine-stale');
      const doc = `${prefix}-note`;
      const body = '# Delete modify\n\nthe cloud version\n';
      const edited = '# Delete modify\n\nthe cloud version, edited again\n';
      const coordinator = await deleteModifyDoc(prefix, doc, body);

      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, edited);
      });
      await pollUntil(async () => (await serverText(doc)) === edited, 20_000);

      expect(await coordinator.resolveDoc(doc, { strategy: 'mine' })).toMatchObject({
        ok: false,
        reason: 'stale',
      });
      expect(await listServerDocs()).toContain(doc);
      expect(coordinator.stuckDocs()).toMatchObject([{ docName: doc, reason: 'conflict' }]);
      expect(await coordinator.conflictContent(doc)).toMatchObject({ theirs: edited });

      expect(await coordinator.resolveDoc(doc, { strategy: 'mine' })).toEqual({ ok: true });
      await pollUntil(async () => !(await listServerDocs()).includes(doc), 20_000);
      expect(fileText(`${doc}.md`)).toBeNull();
      expect(coordinator.stuckDocs()).toEqual([]);
    }, 120_000);

    test('use the cloud version on a delete-modify brings the cloud text back to disk', async () => {
      const prefix = newPrefix('dm-cloud');
      const doc = `${prefix}-note`;
      const body = '# Delete modify\n\nthe cloud version\n';
      const coordinator = await deleteModifyDoc(prefix, doc, body);

      expect(await coordinator.resolveDoc(doc, { strategy: 'cloud' })).toEqual({ ok: true });
      expect(fileText(`${doc}.md`)).toBe(body);
      expect(await serverText(doc)).toBe(body);
      expect(coordinator.stuckDocs()).toEqual([]);
    }, 120_000);

    test('keep both on a delete-modify brings the cloud text back, since nothing local survives', async () => {
      const prefix = newPrefix('dm-both');
      const doc = `${prefix}-note`;
      const body = '# Delete modify\n\nthe cloud version\n';
      const coordinator = await deleteModifyDoc(prefix, doc, body);

      expect(await coordinator.resolveDoc(doc, { strategy: 'both' })).toEqual({ ok: true });
      expect(fileText(`${doc}.md`)).toBe(body);
      expect(conflictCopiesOf(`${doc}.md`)).toEqual([]);
      expect(await serverText(doc)).toBe(body);
      expect(coordinator.stuckDocs()).toEqual([]);
    }, 120_000);

    test('a merged text on a delete-modify is written to disk and pushed', async () => {
      const prefix = newPrefix('dm-content');
      const doc = `${prefix}-note`;
      const body = '# Delete modify\n\nthe cloud version\n';
      const merged = '# Delete modify\n\nthe text the user settled on\n';
      const coordinator = await deleteModifyDoc(prefix, doc, body);

      const shown = await coordinator.conflictContent(doc);
      expect(
        await coordinator.resolveDoc(
          doc,
          { strategy: 'content', content: merged },
          shown?.revision,
        ),
      ).toEqual({
        ok: true,
      });
      await pollUntil(async () => (await serverText(doc)) === merged, 20_000);
      expect(fileText(`${doc}.md`)).toBe(merged);
      expect(coordinator.stuckDocs()).toEqual([]);
    }, 120_000);

    test('keep my version with nothing on disk answers an error instead of throwing', async () => {
      const prefix = newPrefix('both-modified-gone');
      const doc = `${prefix}-note`;
      const cloudBody = '# Gone\n\nthe cloud version\n';
      const localBody = '# Gone\n\nthe local version\n';
      const coordinator = await startCoordinator(prefix);
      await mintLocalDoc(coordinator, doc, cloudBody);
      writeFileSync(join(folder, `${doc}.md`), localBody, 'utf-8');
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });

      rmSync(join(folder, `${doc}.md`));
      expect(await coordinator.resolveDoc(doc, { strategy: 'mine' })).toMatchObject({
        ok: false,
        reason: 'error',
      });
      expect(coordinator.stuckDocs()).toMatchObject([{ docName: doc, reason: 'conflict' }]);
    }, 90_000);
  });

  describe('R4 a stuck row carries the timing the renderer shows', () => {
    test('doc-stuck reports when the incident started and when the next retry is due', async () => {
      const prefix = newPrefix('stuck-timing');
      const systemDoc = `${prefix}-system`;
      const userDoc = `${prefix}-user`;
      const coordinator = await startCoordinator(prefix, {
        failureInjector: (site, context) => {
          if (site !== 'batch-op') return null;
          if (context.docName === systemDoc) return FAILURE_FIXTURES.internal();
          if (context.docName === userDoc) return FAILURE_FIXTURES.permission();
          return null;
        },
      });

      const before = Date.now();
      writeFileSync(join(folder, `${systemDoc}.md`), '# System\n\nbody\n', 'utf-8');
      writeFileSync(join(folder, `${userDoc}.md`), '# User\n\nbody\n', 'utf-8');
      await coordinator.rescan();
      await pollUntil(() => coordinator.stuckDocs().length === 2, 20_000);

      const latestStuck = (incidentId: string) =>
        eventsOfKind('doc-stuck')
          .filter((event) => event.incidentId === incidentId)
          .at(-1);
      const rowFor = (docName: string) =>
        coordinator.stuckDocs().find((row) => row.docName === docName);

      const systemRow = rowFor(systemDoc);
      const system = latestStuck(systemRow?.incidentId ?? '');
      expect(system?.since).toBeGreaterThanOrEqual(before);
      expect(system?.nextRetryAt).toBeGreaterThanOrEqual(system?.since ?? 0);

      const userRow = rowFor(userDoc);
      const user = latestStuck(userRow?.incidentId ?? '');
      expect(user?.since).toBeGreaterThanOrEqual(before);
      expect(user?.nextRetryAt).toBeNull();

      for (const row of coordinator.stuckDocs()) {
        const event = latestStuck(row.incidentId);
        expect({ since: row.since, nextRetryAt: row.nextRetryAt }).toEqual({
          since: event?.since,
          nextRetryAt: event?.nextRetryAt,
        });
      }
    }, 90_000);
  });

  describe('R5 a manual retry resets the budget and runs at once', () => {
    test('retry re-ingests the document and clears the row', async () => {
      const prefix = newPrefix('manual-retry');
      const doc = `${prefix}-note`;
      const body = '# Manual\n\nbody\n';
      let injecting = true;
      const coordinator = await startCoordinator(prefix, {
        failureInjector: (site, context) => {
          if (!injecting || site !== 'batch-op' || context.docName !== doc) return null;
          injecting = false;
          return FAILURE_FIXTURES.internal();
        },
      });

      writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
      await coordinator.rescan();
      await pollUntil(() => coordinator.stuckDocs().length === 1, 20_000);

      expect(await coordinator.retryDoc(doc)).toEqual({ ok: true });
      await pollUntil(async () => (await serverText(doc)) === body, 20_000);
      expect(coordinator.stuckDocs()).toEqual([]);
      expect(coordinator.history().at(0)).toMatchObject({ docName: doc, reason: 'internal' });
    }, 60_000);
  });

  describe('N1 repair preserves the versions a conflict record was holding', () => {
    test('the conflict sides are copied to the trash before the record is purged', async () => {
      const prefix = newPrefix('repair-conflict-purge');
      const doc = `${prefix}-note`;
      const cloudBody = '# Purge\n\nthe cloud version\n';
      const localBody = '# Purge\n\nthe version only this computer had\n';
      const coordinator = await startCoordinator(prefix);
      await mintLocalDoc(coordinator, doc, cloudBody);

      writeFileSync(join(folder, `${doc}.md`), localBody, 'utf-8');
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });
      expect(await coordinator.conflictContent(doc)).toMatchObject({
        ours: localBody,
        theirs: cloudBody,
      });

      writeFileSync(join(folder, `${doc}.md`), cloudBody, 'utf-8');
      events = [];
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });

      expect(eventsOfKind('repair').at(-1)).toMatchObject({ outcome: 'bound' });
      const preserved = trashFiles().filter((entry) => entry.relPath.endsWith(`${doc}.md.ours`));
      expect(preserved.map((entry) => entry.content)).toEqual([localBody]);
      expect(trashFiles().filter((entry) => entry.relPath.endsWith('.theirs'))).toEqual([]);
      expect(coordinator.stuckDocs()).toEqual([]);
    }, 90_000);
  });

  describe('N1 a mint never overwrites a document another writer filled in', () => {
    test('a page populated between the create and the bind raises a conflict', async () => {
      const prefix = newPrefix('mint-filled');
      const doc = `${prefix}-note`;
      const localBody = '# Filled\n\nthe version this computer minted\n';
      const cloudBody = '# Filled\n\nthe version another writer typed first\n';
      let raced = false;
      const coordinator = await startCoordinator(prefix, {
        transport: {
          fetch: async (input, init) => {
            const response = await globalThis.fetch(input, init);
            if (!raced && input.includes('/api/create-page')) {
              raced = true;
              const client = await createTestClient(server.port, doc, {
                skipInvariantWatcher: true,
              });
              clients.push(client);
              client.doc.transact(() => {
                client.ytext.insert(0, cloudBody);
              });
              await pollUntil(async () => (await serverText(doc)) === cloudBody, 20_000);
            }
            return response;
          },
        },
      });

      writeFileSync(join(folder, `${doc}.md`), localBody, 'utf-8');
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });

      expect(raced).toBe(true);
      expect(await serverText(doc)).toBe(cloudBody);
      expect(fileText(`${doc}.md`)).toBe(localBody);
      expect(eventsOfKind('repair').at(-1)).toMatchObject({ outcome: 'conflict' });
      expect(coordinator.stuckDocs()).toMatchObject([
        { docName: doc, reason: 'conflict', owner: 'user', shape: 'both-modified' },
      ]);
      expect(await coordinator.conflictContent(doc)).toMatchObject({
        ours: localBody,
        theirs: cloudBody,
      });
    }, 90_000);
  });

  describe('R10 quarantine wins over every repair branch', () => {
    test('a local file identical to a cloud copy with markers is quarantined, never bound', async () => {
      const prefix = newPrefix('quarantine-identical');
      const doc = `${prefix}-note`;
      const marked = '# Identical\n\n<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> theirs\n';
      seedServerDoc(doc, marked);
      await pollUntil(async () => (await listServerDocs()).includes(doc), 30_000);

      const coordinator = await startCoordinator(prefix);
      writeFileSync(join(folder, `${doc}.md`), marked, 'utf-8');
      events = [];
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });

      expect(eventsOfKind('repair').at(-1)).toMatchObject({ scope: 'file', outcome: 'conflict' });
      expect(coordinator.stuckDocs()).toMatchObject([
        { docName: doc, reason: 'cloud-conflict-markers', owner: 'user' },
      ]);
      expect(fileText(`${doc}.md`)).toBe(marked);
    }, 90_000);
  });

  describe('R2 an unacknowledged push is reported when a local delete does not propagate', () => {
    test('a delete that loses to a newer cloud edit reports the push it dropped', async () => {
      const prefix = newPrefix('delete-kept-push');
      const doc = `${prefix}-note`;
      const settled = '# Kept\n\nthe version both sides agreed on\n';
      const unsent = '# Kept\n\nthe push the cloud never received\n';
      const newerCloud = '# Kept\n\nthe newer cloud version\n';
      const dropping = droppingTransport();
      const coordinator = await startCoordinator(prefix, {
        transport: dropping.transport,
        holdbackMs: 50,
      });
      await mintLocalDoc(coordinator, doc, settled);

      dropping.drop(true);
      events = [];
      writeFileSync(join(folder, `${doc}.md`), unsent, 'utf-8');
      await coordinator.handleBatch([
        {
          kind: 'change',
          relPath: `${doc}.md`,
          absPath: join(folder, `${doc}.md`),
          content: unsent,
        },
      ]);
      await pollUntil(() => eventsOfKind('pushed').some((event) => event.docName === doc), 20_000);
      await waitForCustodyReplicaSource(`ws-${prefix}`, doc, unsent);
      expect(await serverText(doc)).toBe(settled);

      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      const cloudMaterialized = waitForEvent(
        (event) => event.kind === 'materialized' && event.docName === doc,
        `materialization of ${doc}`,
      );
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, newerCloud);
      });
      await Promise.all([
        pollUntil(async () => (await serverText(doc)) === newerCloud, 20_000),
        cloudMaterialized,
      ]);
      events = [];
      const pushDropped = waitForEvent(
        (event) => event.kind === 'push-dropped' && event.docName === doc,
        `push-dropped for ${doc}`,
      );
      rmSync(join(folder, `${doc}.md`));

      await pushDropped;
      expect(eventsOfKind('push-dropped').at(-1)).toMatchObject({
        docName: doc,
        relPath: `${doc}.md`,
      });
      dropping.drop(false);
      await coordinator.rescan();
      await pollUntil(() => fileText(`${doc}.md`) === newerCloud, 20_000);
      expect(trashFiles()).toContainEqual(
        expect.objectContaining({
          relPath: expect.stringContaining(`${doc}.md.unsent`),
          content: unsent,
        }),
      );
      await settleFolder(coordinator);
      expect(await serverText(doc)).toBe(newerCloud);
      expect(await listServerDocs()).toContain(doc);
      await coordinator.settled;
      await pollUntil(() => {
        const current = new DatabaseSync(join(stateDir, 'custody.db'), { readOnly: true });
        try {
          return (
            current
              .prepare(
                'SELECT doc_id FROM binding_unacked_push WHERE workspace_id = ? AND fenced = 0',
              )
              .all(`ws-${prefix}`).length === 0
          );
        } finally {
          current.close();
        }
      }, 20_000);
      const custody = new DatabaseSync(join(stateDir, 'custody.db'), { readOnly: true });
      try {
        expect(
          custody
            .prepare('SELECT doc_id, fenced FROM binding_unacked_push WHERE workspace_id = ?')
            .all(`ws-${prefix}`),
        ).toEqual([]);
        expect(custodyDeleteUnsent(`ws-${prefix}`, doc)).toBe(unsent);
      } finally {
        custody.close();
      }
    }, 90_000);

    test('a failed trash copy still reports a dropped push and resolves the delete', async () => {
      const prefix = newPrefix('delete-trash-failure');
      const doc = `${prefix}-note`;
      const settled = '# Kept\n\nthe version both sides agreed on\n';
      const unsent = '# Kept\n\nthe push the cloud never received\n';
      const newerCloud = '# Kept\n\nthe newer cloud version\n';
      const dropping = holdingTransport();
      const coordinator = await startCoordinator(prefix, {
        transport: dropping.transport,
        holdbackMs: 50,
      });
      await mintLocalDoc(coordinator, doc, settled);

      dropping.hold(true);
      writeFileSync(join(folder, `${doc}.md`), unsent, 'utf-8');
      await coordinator.handleBatch([
        {
          kind: 'change',
          relPath: `${doc}.md`,
          absPath: join(folder, `${doc}.md`),
          content: unsent,
        },
      ]);
      await pollUntil(() => eventsOfKind('pushed').some((event) => event.docName === doc), 20_000);
      await waitForCustodyReplicaSource(`ws-${prefix}`, doc, unsent);

      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      const cloudMaterialized = waitForEvent(
        (event) => event.kind === 'materialized' && event.docName === doc,
        `materialization of ${doc}`,
      );
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, newerCloud);
      });
      await Promise.all([
        pollUntil(async () => (await serverText(doc)) === newerCloud, 20_000),
        cloudMaterialized,
      ]);
      writeFileSync(join(stateDir, 'trash'), 'trash unavailable', 'utf-8');
      events = [];
      const pushDropped = waitForEvent(
        (event) => event.kind === 'push-dropped' && event.docName === doc,
        `push-dropped for ${doc}`,
      );
      rmSync(join(folder, `${doc}.md`));

      await pushDropped;
      expect(custodyUnackedFence(`ws-${prefix}`, doc)).toBe(1);
      dropping.hold(false);
      await coordinator.rescan();
      await pollUntil(() => fileText(`${doc}.md`) === newerCloud, 20_000);
      expect(custodyDeleteUnsent(`ws-${prefix}`, doc)).toBe(unsent);
      expect(eventsOfKind('push-dropped').at(-1)).toMatchObject({ docName: doc });
      expect(await listServerDocs()).toContain(doc);
    }, 90_000);

    test('a push accepted after a cloud edit is acknowledged', async () => {
      const prefix = newPrefix('accepted-merged-push');
      const doc = `${prefix}-note`;
      const settled = '# Accepted\n\nthe first agreed paragraph\n\nthe second agreed paragraph\n';
      const unsent = '# Accepted\n\nthe local paragraph\n\nthe second agreed paragraph\n';
      const newerCloud = '# Accepted\n\nthe first agreed paragraph\n\nthe cloud paragraph\n';
      const holding = holdingTransport();
      const coordinator = await startCoordinator(prefix, {
        transport: holding.transport,
        holdbackMs: 50,
      });
      await mintLocalDoc(coordinator, doc, settled);

      holding.hold(true);
      writeFileSync(join(folder, `${doc}.md`), unsent, 'utf-8');
      await pollUntil(() => eventsOfKind('pushed').some((event) => event.docName === doc), 20_000);
      await waitForCustodyReplicaSource(`ws-${prefix}`, doc, unsent);
      expect(await serverText(doc)).toBe(settled);

      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      const cloudMaterialized = waitForEvent(
        (event) => event.kind === 'materialized' && event.docName === doc,
        `materialization of ${doc}`,
      );
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, newerCloud);
      });
      await Promise.all([
        pollUntil(async () => (await serverText(doc)) === newerCloud, 20_000),
        cloudMaterialized,
      ]);
      const acknowledged = waitForEvent(
        (event) => event.kind === 'acked' && event.docName === doc,
        `acked for ${doc}`,
      );
      holding.hold(false);
      await acknowledged;
      expect(eventsOfKind('acked').at(-1)).toMatchObject({ docName: doc });
      await coordinator.settled;
    }, 90_000);

    test('a custody failure after landing keeps materialization and retries acknowledgement', async () => {
      const prefix = newPrefix('landing-ack-failure');
      const doc = `${prefix}-note`;
      const settled = '# Landing\n\nsettled content\n';
      const unsent = '# Landing\n\nunsent content\n';
      const newerCloud = '# Landing\n\nnewer cloud content\n';
      const latestCloud = '# Landing\n\nlatest cloud content\n';
      const ackWarnings: string[] = [];
      let releaseDuringLanding = false;
      let heldFrame: Uint8Array | null = null;
      const holding = holdingTransport((frame) => {
        heldFrame = frame;
      });
      const observe = GuardedDocConnection.prototype.observeServerSourceChange;
      const bound = new Map<string, GuardedDocConnection>();
      const observeSpy = vi
        .spyOn(GuardedDocConnection.prototype, 'observeServerSourceChange')
        .mockImplementation(function (this: GuardedDocConnection, listener) {
          bound.set(this.docName, this);
          return observe.call(this, listener);
        });
      onTestFinished(() => observeSpy.mockRestore());
      const writeDraft = daemonFsAdapter.writeFile;
      const draftSpy = vi
        .spyOn(daemonFsAdapter, 'writeFile')
        .mockImplementation(async (path, content, opts) => {
          const text = typeof content === 'string' ? content : new TextDecoder().decode(content);
          if (releaseDuringLanding && text === newerCloud) {
            releaseDuringLanding = false;
            holding.hold(false);
            await pollUntil(
              () => bound.get(doc)?.hasUnsyncedChanges === false,
              20_000,
              50,
              'the held push to be accepted while the cloud edit lands',
            );
          }
          return writeDraft(path, content, opts);
        });
      onTestFinished(() => draftSpy.mockRestore());
      const coordinator = await startCoordinator(prefix, {
        transport: holding.transport,
        logger: createDaemonLogger('landing-ack-failure', {
          level: 'warn',
          destination: { write: (line) => ackWarnings.push(line) },
        }),
        holdbackMs: 50,
      });
      await mintLocalDoc(coordinator, doc, settled);

      holding.hold(true);
      writeFileSync(join(folder, `${doc}.md`), unsent, 'utf-8');
      await coordinator.handleBatch([
        {
          kind: 'change',
          relPath: `${doc}.md`,
          absPath: join(folder, `${doc}.md`),
          content: unsent,
        },
      ]);
      await pollUntil(() => eventsOfKind('pushed').some((event) => event.docName === doc), 20_000);
      await waitForCustodyReplicaSource(`ws-${prefix}`, doc, unsent);
      expect(heldFrame).not.toBeNull();

      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      Y.applyUpdate(client.doc, updatePayload(heldFrame as Uint8Array));
      client.provider.flushPendingUpdates();
      await pollUntil(async () => (await serverText(doc)) === unsent, 20_000);
      releaseDuringLanding = true;

      const materialized = waitForEvent(
        (event) => event.kind === 'materialized' && event.docName === doc,
        `materialization of ${doc}`,
      );
      const failingDb = new DatabaseSync(join(stateDir, 'custody.db'));
      failingDb.exec(
        "CREATE TABLE ack_guard (count INTEGER NOT NULL); INSERT INTO ack_guard VALUES (0); CREATE TRIGGER refuse_unacked_ack AFTER UPDATE ON base_content BEGIN UPDATE ack_guard SET count = count + 1; SELECT CASE WHEN (SELECT count FROM ack_guard) >= 2 THEN RAISE(ABORT, 'synthetic acknowledgement custody failure') END; END",
      );
      try {
        client.doc.transact(() => {
          client.ytext.delete(0, client.ytext.length);
          client.ytext.insert(0, newerCloud);
        });
        client.provider.flushPendingUpdates();
        await Promise.all([
          pollUntil(async () => (await serverText(doc)) === newerCloud, 20_000),
          materialized,
        ]);
        expect(coordinator.stuckDocs()).toEqual([]);
        expect(ackWarnings.some((line) => line.includes(doc))).toBe(true);
      } finally {
        failingDb.exec('DROP TRIGGER IF EXISTS refuse_unacked_ack');
        failingDb.close();
      }

      const acknowledged = waitForEvent(
        (event) => event.kind === 'acked' && event.docName === doc,
        `acked for ${doc}`,
      );
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, latestCloud);
      });
      client.provider.flushPendingUpdates();
      await Promise.all([
        pollUntil(async () => (await serverText(doc)) === latestCloud, 20_000),
        acknowledged,
      ]);
    }, 90_000);

    test('a push accepted during evidence materialization is acknowledged after landing', async () => {
      const prefix = newPrefix('accepted-during-evidence');
      const doc = `${prefix}-note`;
      const settled = '# Accepted\n\nbase paragraph\n';
      const unsent = '# Accepted\n\nlocal paragraph\n';
      const newerCloud = '# Accepted\n\ncloud paragraph\n';
      let heldFrame: Uint8Array | null = null;
      let evidenceReadArmed = false;
      let evidenceReadHeld = false;
      let releasedDuringEvidence = false;
      const evidenceReadStarted = Promise.withResolvers<void>();
      const releaseEvidenceRead = Promise.withResolvers<void>();
      const holding = holdingTransport((frame) => {
        heldFrame = frame;
      });
      const transport: DaemonTransport = {
        ...holding.transport,
        fetch: async (input, init) => {
          const url = new URL(input);
          if (
            evidenceReadArmed &&
            !evidenceReadHeld &&
            url.pathname.endsWith('/documents/lookup') &&
            url.searchParams.get('path') === `${doc}.md`
          ) {
            evidenceReadHeld = true;
            evidenceReadStarted.resolve();
            await releaseEvidenceRead.promise;
          }
          return holding.transport.fetch(input, init);
        },
      };
      const coordinator = await startCoordinator(prefix, {
        transport,
        holdbackMs: 50,
      });
      await mintLocalDoc(coordinator, doc, settled);

      holding.hold(true);
      writeFileSync(join(folder, `${doc}.md`), unsent, 'utf-8');
      await coordinator.handleBatch([
        {
          kind: 'change',
          relPath: `${doc}.md`,
          absPath: join(folder, `${doc}.md`),
          content: unsent,
        },
      ]);
      await pollUntil(() => eventsOfKind('pushed').some((event) => event.docName === doc), 20_000);
      await waitForCustodyReplicaSource(`ws-${prefix}`, doc, unsent);
      expect(heldFrame).not.toBeNull();
      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      Y.applyUpdate(client.doc, updatePayload(heldFrame as Uint8Array));
      client.provider.flushPendingUpdates();
      await pollUntil(async () => (await serverText(doc)) === unsent, 20_000);

      const cloudMaterialized = waitForEvent(
        (event) => event.kind === 'materialized' && event.docName === doc,
        `materialization of ${doc}`,
      );
      const acknowledged = waitForEvent(
        (event) => event.kind === 'acked' && event.docName === doc,
        `acked for ${doc}`,
      );
      evidenceReadArmed = true;
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, newerCloud);
      });
      await evidenceReadStarted.promise;
      expect(evidenceReadHeld).toBe(true);
      holding.hold(false);
      releasedDuringEvidence = true;
      releaseEvidenceRead.resolve();
      await Promise.all([
        pollUntil(async () => (await serverText(doc)) === newerCloud, 20_000),
        cloudMaterialized,
      ]);
      await acknowledged;
      expect(evidenceReadHeld).toBe(true);
      expect(releasedDuringEvidence).toBe(true);
    }, 90_000);

    test('a later local edit is retained when its losing delete does not propagate', async () => {
      const prefix = newPrefix('newest-unsent');
      const doc = `${prefix}-note`;
      const settled = '# Ordering\n\nbase one\n\nbase two\n\nbase three\n\nbase four\n';
      const firstLocal = '# Ordering\n\nlocal one\n\nbase two\n\nbase three\n\nbase four\n';
      const firstCloud = '# Ordering\n\nbase one\n\ncloud two\n\nbase three\n\nbase four\n';
      const newerCloud = '# Ordering\n\nbase one\n\ncloud two\n\ncloud three\n\nbase four\n';
      const secondLocal = '# Ordering\n\nbase one\n\ncloud two\n\ncloud three\n\nlocal four\n';
      const dropping = droppingTransport();
      const coordinator = await startCoordinator(prefix, {
        transport: dropping.transport,
        holdbackMs: 50,
      });
      await mintLocalDoc(coordinator, doc, settled);

      dropping.drop(true);
      writeFileSync(join(folder, `${doc}.md`), firstLocal, 'utf-8');
      await coordinator.handleBatch([
        {
          kind: 'change',
          relPath: `${doc}.md`,
          absPath: join(folder, `${doc}.md`),
          content: firstLocal,
        },
      ]);
      await pollUntil(() => eventsOfKind('pushed').some((event) => event.docName === doc), 20_000);
      await waitForCustodyReplicaSource(`ws-${prefix}`, doc, firstLocal);

      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      events = [];
      const firstMaterialized = waitForEvent(
        (event) => event.kind === 'materialized' && event.docName === doc,
        `first materialization of ${doc}`,
      );
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, firstCloud);
      });
      client.provider.flushPendingUpdates();
      await Promise.all([
        pollUntil(async () => (await serverText(doc)) === firstCloud, 20_000),
        firstMaterialized,
      ]);

      const secondMaterialized = waitForEvent(
        (event) => event.kind === 'materialized' && event.docName === doc,
        `second materialization of ${doc}`,
      );
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, newerCloud);
      });
      client.provider.flushPendingUpdates();
      await Promise.all([
        pollUntil(async () => (await serverText(doc)) === newerCloud, 20_000),
        secondMaterialized,
      ]);

      writeFileSync(join(folder, `${doc}.md`), secondLocal, 'utf-8');
      await coordinator.handleBatch([
        {
          kind: 'change',
          relPath: `${doc}.md`,
          absPath: join(folder, `${doc}.md`),
          content: secondLocal,
        },
      ]);
      await pollUntil(() => eventsOfKind('pushed').some((event) => event.docName === doc), 20_000);
      await waitForCustodyReplicaSource(`ws-${prefix}`, doc, secondLocal);

      events = [];
      const pushDropped = waitForEvent(
        (event) => event.kind === 'push-dropped' && event.docName === doc,
        `push-dropped for ${doc}`,
      );
      rmSync(join(folder, `${doc}.md`));
      await coordinator.handleBatch([
        {
          kind: 'unlink',
          relPath: `${doc}.md`,
          absPath: join(folder, `${doc}.md`),
        },
      ]);
      await pushDropped;
      await coordinator.rescan();
      await pollUntil(() => fileText(`${doc}.md`) === newerCloud, 20_000);
      expect(trashFiles()).toContainEqual(
        expect.objectContaining({
          relPath: expect.stringContaining(`${doc}.md.unsent`),
          content: secondLocal,
        }),
      );
      expect(custodyDeleteUnsent(`ws-${prefix}`, doc)).toBe(secondLocal);
    }, 90_000);

    test('a later local edit is retained when its losing delete follows unknown evidence', async () => {
      const prefix = newPrefix('newest-unknown');
      const doc = `${prefix}-note`;
      const settled = '# Note\n\nalpha\n\nbravo\n\ncharlie\n';
      const firstLocal = '# Note\n\nalpha one\n\nbravo\n\ncharlie\n';
      const firstCloud = '# Note\n\nAlpha\n\nbravo\n\ncharlie\n';
      const secondLocal = '# Note\n\nAlpha\n\nbravo edited locally\n\ncharlie\n';
      const evidenceWarnings: string[] = [];
      const holding = holdingTransport();
      let evidenceFailure: 'materialize' | 'batch-op' | 'fetch' | null = null;
      let evidenceFailed = 0;
      const transport: DaemonTransport = {
        ...holding.transport,
        fetch: async (input, init) => {
          const url = new URL(input);
          if (
            evidenceFailure === 'fetch' &&
            url.pathname.endsWith('/documents/lookup') &&
            url.searchParams.get('path') === `${doc}.md`
          ) {
            evidenceFailure = null;
            evidenceFailed++;
            throw new Error('synthetic evidence fetch failure');
          }
          return holding.transport.fetch(input, init);
        },
      };
      const coordinator = await startCoordinator(prefix, {
        transport,
        failureInjector: (site, context) => {
          if (site === evidenceFailure && context.docName === doc) evidenceFailure = 'fetch';
          return null;
        },
        logger: createDaemonLogger('unknown-evidence', {
          level: 'warn',
          destination: { write: (line) => evidenceWarnings.push(line) },
        }),
        holdbackMs: 50,
      });
      await mintLocalDoc(coordinator, doc, settled);

      holding.hold(true);
      writeFileSync(join(folder, `${doc}.md`), firstLocal, 'utf-8');
      await coordinator.handleBatch([
        {
          kind: 'change',
          relPath: `${doc}.md`,
          absPath: join(folder, `${doc}.md`),
          content: firstLocal,
        },
      ]);
      await pollUntil(() => eventsOfKind('pushed').some((event) => event.docName === doc), 20_000);
      await waitForCustodyReplicaSource(`ws-${prefix}`, doc, firstLocal);

      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      events = [];
      evidenceFailure = 'materialize';
      const firstMaterialized = waitForEvent(
        (event) => event.kind === 'materialized' && event.docName === doc,
        `first materialization of ${doc}`,
      );
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, firstCloud);
      });
      client.provider.flushPendingUpdates();
      await Promise.all([
        pollUntil(async () => (await serverText(doc)) === firstCloud, 20_000),
        firstMaterialized,
      ]);
      await pollUntil(
        () =>
          evidenceWarnings.some((line) =>
            line.includes('could not fetch or decode server evidence'),
          ),
        3_000,
      );
      expect(evidenceFailed).toBe(1);

      writeFileSync(join(folder, `${doc}.md`), secondLocal, 'utf-8');
      events = [];
      await coordinator.rescan();
      await pollUntil(() => eventsOfKind('pushed').some((event) => event.docName === doc), 20_000);
      const newestLocal = fileText(`${doc}.md`);
      if (newestLocal === null) throw new Error('newest local text was not retained on disk');

      events = [];
      evidenceFailure = 'batch-op';
      const pushDropped = waitForEvent(
        (event) => event.kind === 'push-dropped' && event.docName === doc,
        `push-dropped for ${doc}`,
      );
      rmSync(join(folder, `${doc}.md`));
      await coordinator.handleBatch([
        {
          kind: 'unlink',
          relPath: `${doc}.md`,
          absPath: join(folder, `${doc}.md`),
        },
      ]);
      await pushDropped;
      expect(evidenceFailed).toBe(2);
      holding.hold(false);
      await coordinator.rescan();
      await pollUntil(() => fileText(`${doc}.md`) === firstCloud, 20_000);
      expect(trashFiles()).toContainEqual(
        expect.objectContaining({
          relPath: expect.stringContaining(`${doc}.md.unsent`),
          content: newestLocal,
        }),
      );
      expect(custodyDeleteUnsent(`ws-${prefix}`, doc)).toBe(newestLocal);
    }, 90_000);

    test('a delete after an unconfirmed append retains the dropped push without Yjs deletions', async () => {
      const prefix = newPrefix('delete-kept-append');
      const doc = `${prefix}-note`;
      const settled = '# Kept\n\nbase paragraph\n';
      const unsent = '# Kept\n\nbase paragraph\n\nlocal append\n';
      const newerCloud = '# Kept\n\nbase paragraph\n\ncloud append\n';
      const holding = holdingTransport();
      const coordinator = await startCoordinator(prefix, {
        transport: holding.transport,
        holdbackMs: 50,
      });
      await mintLocalDoc(coordinator, doc, settled);

      holding.hold(true);
      writeFileSync(join(folder, `${doc}.md`), unsent, 'utf-8');
      await coordinator.handleBatch([
        {
          kind: 'change',
          relPath: `${doc}.md`,
          absPath: join(folder, `${doc}.md`),
          content: unsent,
        },
      ]);
      await pollUntil(() => eventsOfKind('pushed').some((event) => event.docName === doc), 20_000);
      await waitForCustodyReplicaSource(`ws-${prefix}`, doc, unsent);

      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      const cloudMaterialized = waitForEvent(
        (event) => event.kind === 'materialized' && event.docName === doc,
        `materialization of ${doc}`,
      );
      client.doc.transact(() => {
        client.ytext.insert(client.ytext.length, '\ncloud append\n');
      });
      await Promise.all([
        pollUntil(async () => (await serverText(doc)) === newerCloud, 20_000),
        cloudMaterialized,
      ]);

      events = [];
      const pushDropped = waitForEvent(
        (event) => event.kind === 'push-dropped' && event.docName === doc,
        `push-dropped for ${doc}`,
      );
      rmSync(join(folder, `${doc}.md`));
      await pushDropped;

      expect(custodyUnackedFence(`ws-${prefix}`, doc)).toBe(1);
      expect(trashFiles()).toContainEqual(
        expect.objectContaining({
          relPath: expect.stringContaining(`${doc}.md.unsent`),
          content: unsent,
        }),
      );
      expect(custodyDeleteUnsent(`ws-${prefix}`, doc)).toBe(unsent);
    }, 90_000);
  });

  describe('R19 a resolution that collides after a local rename', () => {
    test('the open incident survives the collision instead of being cleared', async () => {
      const prefix = newPrefix('rename-collision');
      const doc = `${prefix}-note`;
      const renamed = `${prefix}-renamed`;
      const body = '# Rename\n\nthe synced body\n';
      const edited = '# Rename\n\nedited here after the cloud deleted it\n';
      const cloudBody = '# Rename\n\nthe name another writer already owns\n';

      seedServerDoc(renamed, cloudBody);
      await pollUntil(async () => (await listServerDocs()).includes(renamed), 30_000);

      const workspaceId = `ws-${prefix}`;
      const custody = CustodyStore.open(join(stateDir, 'custody.db'));
      try {
        custody.commitMapping({ workspaceId, docId: doc }, 5, {
          relPath: `${renamed}.md`,
          contentHash: contentHash(edited),
          inode: null,
          size: null,
          mtimeMs: null,
        });
        custody.recordConflict(
          { workspaceId, docId: doc },
          { reason: 'cloud-deleted', base: body, ours: edited, theirs: '' },
          6,
        );
        custody.upsertDocStatus(workspaceId, {
          docId: doc,
          incidentId: crypto.randomUUID(),
          relPath: `${renamed}.md`,
          reason: 'conflict',
          owner: 'user',
          shape: 'modify-delete',
          detail: 'the cloud copy was deleted',
          attempts: 1,
          firstSeenMs: Date.now(),
          nextRetryAtMs: null,
        });
      } finally {
        custody.close();
      }

      events = [];
      const second = await startCoordinator(prefix);
      await second.initialScanSettled;
      const before = second.stuckDocs();
      expect(before).toMatchObject([
        { docName: renamed, reason: 'conflict', shape: 'modify-delete' },
      ]);

      writeFileSync(join(folder, `${renamed}.md`), edited, 'utf-8');
      expect(await second.resolveDoc(renamed, { strategy: 'mine' })).toMatchObject({ ok: false });

      expect(eventsOfKind('doc-unstuck')).toEqual([]);
      expect(second.stuckDocs()).toMatchObject([
        { incidentId: before[0]?.incidentId, docName: renamed, reason: 'conflict' },
      ]);
      expect(await second.conflictContent(renamed)).toMatchObject({
        ours: edited,
        theirs: cloudBody,
      });
      expect(fileText(`${renamed}.md`)).toBe(edited);
      expect(await serverText(renamed)).toBe(cloudBody);
    }, 120_000);
  });

  describe('R9 the sides a resolution is checked against', () => {
    async function conflicted(
      prefix: string,
      doc: string,
      cloudBody: string,
      localBody: string,
      overrides: Overrides = {},
    ): Promise<SyncCoordinator> {
      const coordinator = await startCoordinator(prefix, overrides);
      await mintLocalDoc(coordinator, doc, cloudBody);
      writeFileSync(join(folder, `${doc}.md`), localBody, 'utf-8');
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });
      expect(coordinator.stuckDocs()).toHaveLength(1);
      return coordinator;
    }

    async function editCloud(doc: string, body: string): Promise<void> {
      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      client.doc.transact(() => {
        client.ytext.delete(0, client.ytext.length);
        client.ytext.insert(0, body);
      });
      await pollUntil(async () => (await serverText(doc)) === body, 20_000);
    }

    test('the preview shows the cloud version as it is now, and an older revision is refused', async () => {
      const prefix = newPrefix('preview-cloud-moved');
      const doc = `${prefix}-note`;
      const cloudBody = '# Moved\n\nthe cloud version\n';
      const localBody = '# Moved\n\nthe local version\n';
      const movedCloud = '# Moved\n\nthe cloud version, edited again\n';
      const merged = `${cloudBody}\n${localBody}`;
      const coordinator = await conflicted(prefix, doc, cloudBody, localBody);

      const shown = await coordinator.conflictContent(doc);
      expect(shown).toMatchObject({ ours: localBody, theirs: cloudBody });

      await editCloud(doc, movedCloud);

      const reloaded = await coordinator.conflictContent(doc);
      expect(reloaded).toMatchObject({ ours: localBody, theirs: movedCloud });
      expect(reloaded?.revision).not.toBe(shown?.revision);

      expect(
        await coordinator.resolveDoc(
          doc,
          { strategy: 'content', content: merged },
          shown?.revision,
        ),
      ).toMatchObject({ ok: false, reason: 'stale' });
      expect(await serverText(doc)).toBe(movedCloud);
      expect(coordinator.stuckDocs()).toHaveLength(1);

      expect(
        await coordinator.resolveDoc(
          doc,
          { strategy: 'content', content: merged },
          reloaded?.revision,
        ),
      ).toEqual({ ok: true });
      await pollUntil(async () => (await serverText(doc)) === merged, 20_000);
      expect(fileText(`${doc}.md`)).toBe(merged);
    }, 120_000);

    test('a cloud copy that cannot be read refuses the resolution instead of reading as gone', async () => {
      const prefix = newPrefix('verify-unreadable');
      const doc = `${prefix}-note`;
      const cloudBody = '# Unreadable\n\nthe cloud version\n';
      const localBody = '# Unreadable\n\nthe local version\n';
      let blocked = false;
      const coordinator = await conflicted(prefix, doc, cloudBody, localBody, {
        transport: {
          fetch: (input, init) => {
            if (blocked && input.includes(`path=${encodeURIComponent(`${doc}.md`)}`)) {
              return Promise.reject(new Error('the cloud copy could not be read'));
            }
            return globalThis.fetch(input, init);
          },
        },
      });
      const shown = await coordinator.conflictContent(doc);

      blocked = true;
      expect(
        await coordinator.resolveDoc(doc, { strategy: 'cloud' }, shown?.revision),
      ).toMatchObject({ ok: false, reason: 'error' });
      expect(fileText(`${doc}.md`)).toBe(localBody);
      expect(await serverText(doc)).toBe(cloudBody);
      expect(coordinator.stuckDocs()).toHaveLength(1);

      blocked = false;
      expect(await coordinator.resolveDoc(doc, { strategy: 'cloud' }, shown?.revision)).toEqual({
        ok: true,
      });
      expect(fileText(`${doc}.md`)).toBe(cloudBody);
    }, 120_000);

    test('a cloud deletion after the preview reshapes the conflict before the cloud version applies', async () => {
      const prefix = newPrefix('preview-cloud-deleted');
      const doc = `${prefix}-note`;
      const cloudBody = '# Deleted\n\nthe cloud version\n';
      const localBody = '# Deleted\n\nthe local version\n';
      const coordinator = await conflicted(prefix, doc, cloudBody, localBody);
      const shown = await coordinator.conflictContent(doc);
      expect(shown).toMatchObject({ theirs: cloudBody, shape: 'both-modified' });

      await deleteCloudDoc(`${doc}.md`);
      await pollUntil(async () => !(await listServerDocs()).includes(doc), 20_000);
      await pollUntil(async () => (await serverText(doc)) === null, 20_000);

      events = [];
      expect(
        await coordinator.resolveDoc(doc, { strategy: 'cloud' }, shown?.revision),
      ).toMatchObject({ ok: false, reason: 'stale' });
      expect(eventsOfKind('doc-stuck').at(-1)).toMatchObject({
        docName: doc,
        reason: 'conflict',
        shape: 'modify-delete',
      });
      expect(fileText(`${doc}.md`)).toBe(localBody);

      const reloaded = await coordinator.conflictContent(doc);
      expect(reloaded).toMatchObject({ ours: localBody, theirs: '', shape: 'modify-delete' });

      expect(await coordinator.resolveDoc(doc, { strategy: 'cloud' }, reloaded?.revision)).toEqual({
        ok: true,
      });
      expect(existsSync(join(folder, `${doc}.md`))).toBe(false);
      expect(trashFiles().map((entry) => entry.content)).toContain(localBody);
      expect(coordinator.stuckDocs()).toEqual([]);
    }, 120_000);

    test('a disk edit during the cloud check is preserved rather than overwritten', async () => {
      const prefix = newPrefix('resolve-disk-race');
      const doc = `${prefix}-note`;
      const cloudBody = '# Race\n\nthe cloud version\n';
      const localBody = '# Race\n\nthe local version\n';
      const raced = '# Race\n\nthe version typed while the cloud was being checked\n';
      const merged = `${cloudBody}\n${localBody}`;
      let armed = false;
      let fired = false;
      const coordinator = await conflicted(prefix, doc, cloudBody, localBody, {
        transport: {
          fetch: (input, init) => {
            if (armed && !fired && input.includes(`path=${encodeURIComponent(`${doc}.md`)}`)) {
              fired = true;
              writeFileSync(join(folder, `${doc}.md`), raced, 'utf-8');
            }
            return globalThis.fetch(input, init);
          },
        },
      });
      const shown = await coordinator.conflictContent(doc);

      armed = true;
      expect(
        await coordinator.resolveDoc(
          doc,
          { strategy: 'content', content: merged },
          shown?.revision,
        ),
      ).toMatchObject({ ok: false, reason: 'stale' });
      expect(fired).toBe(true);
      expect(fileText(`${doc}.md`)).toBe(raced);
      expect(await serverText(doc)).toBe(cloudBody);
      expect(trashFiles().map((entry) => entry.content)).toContain(raced);
      expect(coordinator.stuckDocs()).toHaveLength(1);
    }, 120_000);

    test('repair preserves every captured conflict version, not only the last one', async () => {
      const prefix = newPrefix('repair-preserve-all');
      const doc = `${prefix}-note`;
      const cloudBody = '# Versions\n\nthe first cloud version\n';
      const localBody = '# Versions\n\nthe first local version\n';
      const typed = '# Versions\n\nthe second local version\n';
      const movedCloud = '# Versions\n\nthe second cloud version\n';
      const finalLocal = '# Versions\n\nthe version on disk now\n';
      const finalCloud = '# Versions\n\nthe version in the cloud now\n';
      const coordinator = await conflicted(prefix, doc, cloudBody, localBody);

      writeFileSync(join(folder, `${doc}.md`), typed, 'utf-8');
      await editCloud(doc, movedCloud);
      expect(await coordinator.resolveDoc(doc, { strategy: 'mine' })).toMatchObject({
        ok: false,
        reason: 'stale',
      });
      expect(await coordinator.conflictContent(doc)).toMatchObject({
        ours: typed,
        theirs: movedCloud,
      });

      writeFileSync(join(folder, `${doc}.md`), finalLocal, 'utf-8');
      await editCloud(doc, finalCloud);
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });

      const preserved = trashFiles();
      const side = (suffix: string): string | undefined =>
        preserved.find((entry) => entry.relPath.endsWith(`${doc}.md${suffix}`))?.content;
      expect(side('.ours')).toBe(localBody);
      expect(side('.ours.2')).toBe(typed);
      expect(side('.theirs')).toBe(cloudBody);
      expect(side('.theirs.2')).toBe(movedCloud);
      expect(preserved.filter((entry) => entry.content === finalLocal)).toHaveLength(1);
    }, 150_000);

    test('a rename whose replacement binding fails reports the push it dropped', async () => {
      const prefix = newPrefix('rename-drop');
      const doc = `${prefix}-note`;
      const renamed = `${prefix}-note-moved`;
      const body = '# Rename\n\nthe synced body\n';
      const unsent = '# Rename\n\nthe push the cloud never received\n';
      const dropping = droppingTransport();
      let blockRebind = false;
      const coordinator = await startCoordinator(prefix, {
        holdbackMs: 25,
        transport: {
          fetch: (input, init) => {
            if (blockRebind && input.includes(`path=${encodeURIComponent(`${renamed}.md`)}`)) {
              return Promise.resolve(new Response('blocked', { status: 503 }));
            }
            return globalThis.fetch(input, init);
          },
          ...(dropping.transport.WebSocketPolyfill !== undefined && {
            WebSocketPolyfill: dropping.transport.WebSocketPolyfill,
          }),
        },
      });
      await mintLocalDoc(coordinator, doc, body);

      dropping.drop(true);
      writeFileSync(join(folder, `${doc}.md`), unsent, 'utf-8');
      await coordinator.rescan();
      await settleFolder(coordinator);
      expect(await serverText(doc)).toBe(body);

      const dropsBefore = eventsOfKind('push-dropped').length;
      blockRebind = true;
      renameSync(join(folder, `${doc}.md`), join(folder, `${renamed}.md`));

      await pollUntil(() => eventsOfKind('push-dropped').length > dropsBefore, 30_000);
      expect(eventsOfKind('pushed').map((event) => event.relPath)).toContain(`${doc}.md`);
      expect(eventsOfKind('renamed')).toEqual([
        expect.objectContaining({ from: `${doc}.md`, to: `${renamed}.md` }),
      ]);
      const pending = new Set<string>();
      for (const event of events) applyPendingPathEvent(pending, event);
      expect([...pending]).toEqual([]);
      expect(fileText(`${renamed}.md`)).toBe(unsent);
    }, 120_000);
  });

  describe('R9 a resolution whose write is held or refused answers with its own cause', () => {
    const cloudBody = '# Diverged\n\nthe cloud version\n';
    const localBody = '# Diverged\n\nthe local version\n';
    const merged = `${cloudBody}\n${localBody}`;

    async function divergedConflict(
      prefix: string,
      doc: string,
      failureInjector: FailureInjector,
      ours: string = localBody,
    ): Promise<SyncCoordinator> {
      const coordinator = await startCoordinator(prefix, { failureInjector });
      await mintLocalDoc(coordinator, doc, cloudBody);
      writeFileSync(join(folder, `${doc}.md`), ours, 'utf-8');
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });
      return coordinator;
    }

    async function retainedLocalConflict(
      prefix: string,
      doc: string,
      failureInjector: FailureInjector,
      ours: string = localBody,
    ): Promise<SyncCoordinator> {
      const first = await startCoordinator(prefix);
      await mintLocalDoc(first, doc, cloudBody);
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);

      const workspaceId = `ws-${prefix}`;
      const custody = CustodyStore.open(join(stateDir, 'custody.db'));
      try {
        custody.recordConflict(
          { workspaceId, docId: doc },
          { reason: 'block-conflict', base: cloudBody, ours, theirs: cloudBody },
        );
        custody.upsertDocStatus(workspaceId, {
          docId: doc,
          incidentId: crypto.randomUUID(),
          relPath: `${doc}.md`,
          reason: 'conflict',
          owner: 'user',
          shape: 'both-modified',
          detail: 'block-conflict',
          attempts: 1,
          firstSeenMs: Date.now(),
          nextRetryAtMs: null,
        });
      } finally {
        custody.close();
      }
      return startCoordinator(prefix, { failureInjector });
    }

    const resolutions = [
      { strategy: 'mine', conflict: retainedLocalConflict, liveFile: cloudBody, pushesFirst: true },
      { strategy: 'cloud', conflict: divergedConflict, liveFile: localBody, pushesFirst: false },
      { strategy: 'both', conflict: divergedConflict, liveFile: localBody, pushesFirst: false },
      { strategy: 'content', conflict: divergedConflict, liveFile: localBody, pushesFirst: false },
    ] as const;

    function resolutionFor(strategy: (typeof resolutions)[number]['strategy']) {
      return strategy === 'content' ? { strategy, content: merged } : { strategy };
    }

    function duringWrite(doc: string, change: () => void) {
      let armed = false;
      let fired = false;
      const failureInjector: FailureInjector = (site, context) => {
        if (armed && site === 'materialize' && context.docName === doc) {
          armed = false;
          fired = true;
          change();
        }
        return null;
      };
      return {
        failureInjector,
        arm: () => {
          armed = true;
        },
        fired: () => fired,
      };
    }

    test.each(resolutions)(
      'resolving with $strategy answers stale when this computer saves the file during the write',
      async ({ strategy, conflict, liveFile, pushesFirst }) => {
        const prefix = newPrefix(`resolve-held-${strategy}`);
        const doc = `${prefix}-note`;
        const newer = '# Diverged\n\na save on this computer during the resolution\n';
        const write = duringWrite(doc, () => {
          writeFileSync(join(folder, `${doc}.md`), newer, 'utf-8');
        });
        const coordinator = await conflict(prefix, doc, write.failureInjector);
        expect(fileText(`${doc}.md`)).toBe(liveFile);
        const shown = await coordinator.conflictContent(doc);
        expect(shown).toMatchObject({ ours: localBody, theirs: cloudBody });

        write.arm();
        const answer = await coordinator.resolveDoc(doc, resolutionFor(strategy), shown?.revision);

        expect(write.fired()).toBe(true);
        expect(answer).toMatchObject({
          ok: false,
          reason: 'stale',
          message: expect.stringContaining(`${doc}.md`),
        });
        expect(answer.ok ? '' : answer.message).not.toContain('changed in the cloud');
        expect(fileText(`${doc}.md`)).toBe(newer);
        if (!pushesFirst) expect(await serverText(doc)).toBe(cloudBody);
        expect(coordinator.stuckDocs()).toMatchObject([{ docName: doc, reason: 'conflict' }]);
        const reloaded = await coordinator.conflictContent(doc);
        expect(reloaded).toMatchObject({ ours: newer });
        expect(reloaded?.revision).not.toBe(shown?.revision);
        if (pushesFirst) return;

        expect(reloaded).toMatchObject({ theirs: cloudBody });
        expect(
          await coordinator.resolveDoc(doc, resolutionFor(strategy), reloaded?.revision),
        ).toEqual({ ok: true });
        expect(coordinator.stuckDocs()).toEqual([]);
      },
      120_000,
    );

    test.each(resolutions)(
      'resolving with $strategy answers path-refused when the file becomes a link out of the folder during the write',
      async ({ strategy, conflict, liveFile, pushesFirst }) => {
        const prefix = newPrefix(`resolve-link-${strategy}`);
        const doc = `${prefix}-note`;
        const outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-repair-outside-')));
        onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
        const outsideFile = join(outside, 'target.md');
        const outsideBody = '# Outside\n\na file outside the bound folder\n';
        writeFileSync(outsideFile, outsideBody, 'utf-8');
        const write = duringWrite(doc, () => {
          unlinkSync(join(folder, `${doc}.md`));
          symlinkSync(outsideFile, join(folder, `${doc}.md`));
        });
        const coordinator = await conflict(prefix, doc, write.failureInjector);
        expect(fileText(`${doc}.md`)).toBe(liveFile);
        const shown = await coordinator.conflictContent(doc);
        expect(shown).toMatchObject({ ours: localBody, theirs: cloudBody });

        write.arm();
        const answer = await coordinator.resolveDoc(doc, resolutionFor(strategy), shown?.revision);

        expect(write.fired()).toBe(true);
        expect(answer).toMatchObject({
          ok: false,
          reason: 'path-refused',
          message: expect.stringContaining(`${doc}.md`),
        });
        expect(answer.ok ? '' : answer.message).not.toContain('changed in the cloud');
        expect(readFileSync(outsideFile, 'utf-8')).toBe(outsideBody);
        if (!pushesFirst) expect(await serverText(doc)).toBe(cloudBody);
        expect(coordinator.stuckDocs()).toMatchObject([{ docName: doc, reason: 'conflict' }]);
      },
      120_000,
    );

    test.each(resolutions)(
      'resolving with $strategy answers an error when the folder disappears during the write',
      async ({ strategy, conflict, liveFile, pushesFirst }) => {
        const prefix = newPrefix(`resolve-folder-${strategy}`);
        const doc = `${prefix}-note`;
        const moved = `${folder}-moved`;
        onTestFinished(() => rmSync(moved, { recursive: true, force: true }));
        const write = duringWrite(doc, () => {
          renameSync(folder, moved);
        });
        const coordinator = await conflict(prefix, doc, write.failureInjector);
        expect(fileText(`${doc}.md`)).toBe(liveFile);
        const shown = await coordinator.conflictContent(doc);
        expect(shown).toMatchObject({ ours: localBody, theirs: cloudBody });

        write.arm();
        const answer = await coordinator.resolveDoc(doc, resolutionFor(strategy), shown?.revision);

        expect(write.fired()).toBe(true);
        expect(answer).toMatchObject({
          ok: false,
          reason: 'error',
          message: expect.stringMatching(/\S/),
        });
        expect(answer.ok ? '' : answer.message).not.toContain('changed in the cloud');
        expect(existsSync(folder)).toBe(false);
        expect(readFileSync(join(moved, `${doc}.md`), 'utf-8')).toBe(liveFile);
        if (!pushesFirst) expect(await serverText(doc)).toBe(cloudBody);
        expect(coordinator.stuckDocs()).toMatchObject([{ docName: doc, reason: 'conflict' }]);
      },
      120_000,
    );

    test.each(resolutions)(
      'resolving with $strategy answers an error when the disk is full',
      async ({ strategy, conflict, liveFile, pushesFirst }) => {
        const prefix = newPrefix(`resolve-disk-${strategy}`);
        const doc = `${prefix}-note`;
        const fullDisk = FOLDER_WIDE_FIXTURES[DISK_FULL];
        let failNextCommand = false;
        const coordinator = await conflict(prefix, doc, (site, context) => {
          if (!failNextCommand || site !== 'command' || context.docName !== doc) return null;
          failNextCommand = false;
          return fullDisk?.() ?? null;
        });
        expect(fileText(`${doc}.md`)).toBe(liveFile);
        const shown = await coordinator.conflictContent(doc);
        expect(shown).toMatchObject({ ours: localBody, theirs: cloudBody });
        failNextCommand = true;
        await coordinator.resolveDoc(doc, resolutionFor(strategy), shown?.revision);
        expect(eventsOfKind('error')).toContainEqual(
          expect.objectContaining({ message: DISK_FULL }),
        );

        const answer = await coordinator.resolveDoc(doc, resolutionFor(strategy), shown?.revision);

        expect(answer).toMatchObject({
          ok: false,
          reason: 'error',
          message: expect.stringMatching(/\S/),
        });
        expect(answer.ok ? '' : answer.message).not.toContain('changed in the cloud');
        expect(fileText(`${doc}.md`)).toBe(liveFile);
        if (!pushesFirst) expect(await serverText(doc)).toBe(cloudBody);
        expect(coordinator.stuckDocs()).toMatchObject([{ docName: doc, reason: 'conflict' }]);
      },
      120_000,
    );

    test.each([
      {
        strategy: 'mine',
        conflict: retainedLocalConflict,
        chosenIsLocal: true,
        liveFile: cloudBody,
      },
      {
        strategy: 'content',
        conflict: divergedConflict,
        chosenIsLocal: false,
        liveFile: localBody,
      },
    ] as const)(
      'resolving with $strategy a chosen text that holds a complete conflict block answers an error, not the cloud-change answer, and leaves the file, the cloud and the conflict unchanged',
      async ({ strategy, conflict, chosenIsLocal, liveFile }) => {
        const prefix = newPrefix(`resolve-markers-${strategy}`);
        const doc = `${prefix}-note`;
        const marked =
          '# Diverged\n\n<<<<<<< ours\nthe local version\n=======\nthe cloud version\n>>>>>>> theirs\n';
        const coordinator = await conflict(
          prefix,
          doc,
          () => null,
          chosenIsLocal ? marked : localBody,
        );
        expect(fileText(`${doc}.md`)).toBe(liveFile);
        const shown = await coordinator.conflictContent(doc);
        expect(shown).toMatchObject({
          ours: chosenIsLocal ? marked : localBody,
          theirs: cloudBody,
        });

        const answer = await coordinator.resolveDoc(
          doc,
          strategy === 'content' ? { strategy, content: marked } : { strategy },
          shown?.revision,
        );

        expect(answer).toMatchObject({
          ok: false,
          reason: 'error',
          message: expect.stringContaining(`${doc}.md`),
        });
        expect(answer.ok ? '' : answer.message).not.toContain('changed in the cloud');
        expect(fileText(`${doc}.md`)).toBe(liveFile);
        expect(await serverText(doc)).toBe(cloudBody);
        expect(coordinator.stuckDocs()).toMatchObject([{ docName: doc, reason: 'conflict' }]);
        if (chosenIsLocal) return;

        const reloaded = await coordinator.conflictContent(doc);
        expect(
          await coordinator.resolveDoc(
            doc,
            { strategy: 'content', content: merged },
            reloaded?.revision,
          ),
        ).toEqual({ ok: true });
        expect(coordinator.stuckDocs()).toEqual([]);
      },
      120_000,
    );

    test('a document another writer creates while a resolution re-creates it is still answered as a cloud change', {
      timeout: 120_000,
    }, async () => {
      const prefix = newPrefix('resolve-recreate-race');
      const doc = `${prefix}-note`;
      const body = '# Recreate\n\nthe synced body\n';
      const edited = '# Recreate\n\nedited here after the cloud deleted it\n';
      const created = '# Recreate\n\nthe version another writer created meanwhile\n';
      const first = await startCoordinator(prefix);
      await mintLocalDoc(first, doc, body);
      await first.stop();
      coordinators.splice(coordinators.indexOf(first), 1);

      await deleteCloudDoc(`${doc}.md`);
      await pollUntil(async () => !(await listServerDocs()).includes(doc), 20_000);
      await pollUntil(async () => (await serverText(doc)) === null, 20_000);
      writeFileSync(join(folder, `${doc}.md`), edited, 'utf-8');

      let racing = false;
      let raced = false;
      const second = await startCoordinator(prefix, {
        transport: {
          fetch: async (input, init) => {
            if (racing && !raced && input.includes('/api/create-page')) {
              raced = true;
              seedServerDoc(doc, created);
              await pollUntil(async () => (await listServerDocs()).includes(doc), 30_000);
            }
            return globalThis.fetch(input, init);
          },
        },
      });
      await second.reconcileServerIndex();
      await pollUntil(() => second.stuckDocs().length === 1, 20_000);
      const shown = await second.conflictContent(doc);
      expect(shown).toMatchObject({ ours: edited, theirs: '', shape: 'modify-delete' });

      racing = true;
      expect(await second.resolveDoc(doc, { strategy: 'mine' }, shown?.revision)).toEqual({
        ok: false,
        reason: 'busy',
        message: `'${doc}.md' changed in the cloud while it was being resolved; reload the versions and try again.`,
      });
      expect(raced).toBe(true);
      expect(await serverText(doc)).toBe(created);
      expect(fileText(`${doc}.md`)).toBe(edited);
      expect(second.stuckDocs()).toMatchObject([{ docName: doc, reason: 'conflict' }]);
    });
  });
});
