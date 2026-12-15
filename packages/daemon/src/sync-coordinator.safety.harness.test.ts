import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unknownRecoveryEvidence } from '@inkeep/openknowledge-sqlite-storage/local-projection/recovery-state';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  awaitFileWatcherIndexed,
  type beforeSyncPayload,
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  OutgoingMessage,
  pollUntil,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { BindingSafetyGate } from './binding-safety/binding-safety-gate.ts';
import { contentHash } from './content-hash.ts';
import { CustodyStore } from './custody-store.ts';
import { RESIDENT_LIMIT_REASON } from './doc-connection.ts';
import type { DaemonEvent } from './events.ts';
import { cloudDocumentText, listCloudDocNames } from './harness-fixture.test-helper.ts';
import type { DaemonLogger } from './logger.ts';
import { FOLDER_MISSING, SyncCoordinator, type SyncCoordinatorConfig } from './sync-coordinator.ts';

const DEFERRED = 'sync work waits until folder sync resumes';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

interface LogLine {
  readonly msg: string | undefined;
  readonly obj: Record<string, unknown>;
}

describe('SyncCoordinator under durable safety holds', () => {
  let base: string;
  let folder: string;
  let moved: string;
  let stateDir: string;
  let events: DaemonEvent[];
  let lines: LogLine[];
  let onLog: ((line: LogLine) => void) | undefined;
  const coordinators: SyncCoordinator[] = [];
  const clients: TestClient[] = [];

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-safety-')));
    folder = join(base, 'folder');
    moved = join(base, 'folder-moved');
    stateDir = join(base, 'state');
    mkdirSync(folder);
    events = [];
    lines = [];
    onLog = undefined;
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    for (const client of clients.splice(0)) await client.cleanup();
    rmSync(base, { recursive: true, force: true });
  });

  const capture = (msg: string | undefined, obj: object): void => {
    const line = { msg, obj: obj as Record<string, unknown> };
    lines.push(line);
    onLog?.(line);
  };
  const logger: DaemonLogger = {
    debug: (obj, msg) => capture(msg, obj),
    info: (obj, msg) => capture(msg, obj),
    warn: (obj, msg) => capture(msg, obj),
    error: (obj, msg) => capture(msg, obj),
  };

  function deferrals(kind: string, docName?: string): number {
    return lines.filter(
      (line) =>
        line.msg === DEFERRED &&
        line.obj.deferred === kind &&
        (docName === undefined || line.obj.docName === docName),
    ).length;
  }

  async function startCoordinator(
    prefix: string,
    overrides: Pick<SyncCoordinatorConfig, 'retryBackoffMs'> = {},
  ): Promise<SyncCoordinator> {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${prefix}`,
      stateDir,
      holdbackMs: 25,
      syncTimeoutMs: 15_000,
      reconcileIntervalMs: 60_000,
      logger,
      docFilter: (name) => name.startsWith(prefix),
      onEvent: (event) => events.push(event),
      ...overrides,
    });
    coordinators.push(coordinator);
    await coordinator.initialScanSettled;
    return coordinator;
  }

  async function stopCoordinator(coordinator: SyncCoordinator): Promise<void> {
    coordinators.splice(coordinators.indexOf(coordinator), 1);
    await coordinator.stop();
  }

  async function seedServerDoc(docName: string, body: string): Promise<void> {
    writeFileSync(join(server.contentDir, `${docName}.md`), body, 'utf-8');
    await awaitFileWatcherIndexed(server, docName);
  }

  async function syncedDoc(
    prefix: string,
    body: string,
    overrides: Pick<SyncCoordinatorConfig, 'retryBackoffMs'> = {},
  ): Promise<SyncCoordinator> {
    const doc = `${prefix}-doc`;
    await seedServerDoc(doc, body);
    const coordinator = await startCoordinator(prefix, overrides);
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === body);
    return coordinator;
  }

  function fileText(relPath: string): string | null {
    const abs = join(folder, relPath);
    return existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
  }

  async function serverText(docName: string): Promise<string | null> {
    return cloudDocumentText(server.baseUrl, docName);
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

  test('a folder missing at start keeps the daemon up and paused; the folder returning and a restart do not resume it, reconnect-root does', async () => {
    const prefix = `missing-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const body = '# Missing\n\nseeded body\n';
    const first = await syncedDoc(prefix, body);
    await stopCoordinator(first);

    renameSync(folder, moved);
    const away = await startCoordinator(prefix);
    expect(holdKinds(away)).toEqual(['root-missing']);
    expect(away.safetyStatus().phase).toBe('paused');
    expect(events.filter((event) => event.kind === 'error').map((event) => event.message)).toEqual([
      FOLDER_MISSING,
    ]);
    expect(events.filter((event) => event.kind === 'safety').at(-1)).toMatchObject({
      kind: 'safety',
      phase: 'paused',
      holds: [{ kind: 'root-missing' }],
    });
    await away.reconcileServerIndex();
    expect(existsSync(folder)).toBe(false);
    await stopCoordinator(away);

    renameSync(moved, folder);
    const restored = await startCoordinator(prefix);
    expect(holdKinds(restored)).toEqual(['root-missing']);
    const edited = '# Missing\n\nedited after the folder came back\n';
    writeFileSync(join(folder, `${doc}.md`), edited, 'utf-8');
    const before = deferrals('local-change');
    await restored.handleBatch([
      { kind: 'change', relPath: `${doc}.md`, absPath: join(folder, `${doc}.md`), content: edited },
    ]);
    expect(deferrals('local-change')).toBeGreaterThan(before);
    await restored.reconcileServerIndex();
    expect(await serverText(doc)).toBe(body);

    const reconnected = restored.reconnectRoot(expectation(restored));
    expect(reconnected).toMatchObject({ ok: true, status: { holds: [], phase: 'checking' } });
    await pollUntil(() => restored.safetyStatus().phase === 'ready');
    await pollUntil(async () => (await serverText(doc)) === edited, 30_000);
    await restored.releaseSettled;
    expect(restored.safetyStatus().rescanRequired).toBe(false);
  }, 120_000);

  test('recovery work recorded under another state directory, as a stop between moving the state and recording it can leave, is claimed by this state directory at start', async () => {
    const prefix = `claimed-${crypto.randomUUID()}`;
    mkdirSync(stateDir);
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      custody.startOriginalOperation({
        workspaceId: `ws-${prefix}`,
        docId: `${prefix}-doc`,
        accountId: 'account',
        bindingId: join(base, 'state-it-moved-from'),
        operationId: 'operation',
        incidentId: 'incident',
        origin: 'watcher',
        evidence: {
          ...unknownRecoveryEvidence(),
          local: { kind: 'present', digest: 'sha256', identity: 'inode-1' },
          build: 'build-1',
        },
        startedAtMs: Date.now(),
        deadlineAtMs: Date.now() + 900_000,
        maxAttempts: 6,
      });
    } finally {
      custody.close();
    }

    await startCoordinator(prefix);

    const raw = new DatabaseSync(join(stateDir, 'custody.db'), { readOnly: true });
    try {
      expect(
        raw
          .prepare('SELECT binding_id FROM recovery_operation WHERE operation_id = ?')
          .all('operation'),
      ).toEqual([{ binding_id: realpathSync(stateDir) }]);
      expect(
        raw
          .prepare('SELECT binding_id FROM recovery_episode WHERE incident_id = ?')
          .all('incident'),
      ).toEqual([{ binding_id: realpathSync(stateDir) }]);
    } finally {
      raw.close();
    }
  }, 120_000);

  test('a watched folder that disappears is held as missing by the running daemon, and once reconnected its edits are watched again', async () => {
    const prefix = `gone-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const coordinator = await syncedDoc(prefix, '# Gone\n\nseeded body\n');

    renameSync(folder, moved);
    writeFileSync(join(moved, `${doc}.md`), '# Gone\n\nwritten while away\n', 'utf-8');
    await pollUntil(() => holdKinds(coordinator).includes('root-missing'));
    expect(
      events.filter((event) => event.kind === 'error').map((event) => event.message),
    ).toContain(FOLDER_MISSING);

    renameSync(moved, folder);
    expect(coordinator.reconnectRoot(expectation(coordinator))).toMatchObject({ ok: true });
    await coordinator.releaseSettled;
    const later = '# Gone\n\nedited once reconnected\n';
    writeFileSync(join(folder, `${doc}.md`), later, 'utf-8');
    await pollUntil(async () => (await serverText(doc)) === later, 30_000);
  }, 120_000);

  test('a different, empty folder at the same path is a replacement that reconnect refuses, and confirming it restores the synced files from the cloud without deleting cloud content or holding for review', async () => {
    const prefix = `replaced-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const body = '# Replaced\n\nseeded body\n';
    const first = await syncedDoc(prefix, body);
    await stopCoordinator(first);

    mkdirSync(`${folder}-replacement`);
    rmSync(folder, { recursive: true, force: true });
    renameSync(`${folder}-replacement`, folder);
    const replaced = await startCoordinator(prefix);
    expect(holdKinds(replaced)).toEqual(['root-replaced']);
    expect(replaced.reconnectRoot(expectation(replaced))).toMatchObject({
      ok: false,
      reason: 'identity-changed',
    });
    expect(holdKinds(replaced)).toEqual(['root-replaced']);

    const confirmed = replaced.confirmRootReplacement(expectation(replaced));
    expect(confirmed.ok).toBe(true);
    expect(replaced.safety.replacementRestorePending).toBe(true);
    await pollUntil(() => fileText(`${doc}.md`) === body, 30_000);
    await replaced.releaseSettled;
    expect(holdKinds(replaced)).toEqual([]);
    expect(replaced.safety.replacementRestorePending).toBe(false);
    await replaced.reconcileServerIndex();
    expect(await listCloudDocNames(server.baseUrl)).toContain(doc);
    expect(await serverText(doc)).toBe(body);
    expect(events.filter((event) => event.kind === 'deleted')).toEqual([]);
  }, 120_000);

  test('a held binding neither lands an incoming cloud edit nor uploads a local one, reconnect clears only its own hold, and clearing the last hold reconciles both', async () => {
    const prefix = `incoming-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const body = '# Held\n\nline one\n\nline two\n';
    const coordinator = await syncedDoc(prefix, body);

    let finish!: () => void;
    const active = coordinator.safety.require('baseline-advance').cross(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      finish = resolve;
      return promise;
    });
    try {
      expect(coordinator.safety.raise('branch-mismatch', { repository: '.' })).toBe(true);
      expect(coordinator.safetyStatus().phase).toBe('pausing');
    } finally {
      finish();
    }
    await active;
    await pollUntil(() => coordinator.safetyStatus().phase === 'paused');

    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);
    const incomingBefore = deferrals('incoming-change', doc);
    const fromCloud = '# Held\n\nline one from the cloud\n\nline two\n';
    client.doc.transact(() => {
      client.ytext.delete(0, client.ytext.length);
      client.ytext.insert(0, fromCloud);
    });
    await pollUntil(async () => (await serverText(doc)) === fromCloud);
    await pollUntil(() => deferrals('incoming-change', doc) > incomingBefore, 15_000);
    expect(fileText(`${doc}.md`)).toBe(body);

    const localBefore = deferrals('local-change');
    const fromDisk = '# Held\n\nline one\n\nline two from disk\n';
    writeFileSync(join(folder, `${doc}.md`), fromDisk, 'utf-8');
    await pollUntil(() => deferrals('local-change') > localBefore, 15_000);
    await coordinator.reconcileServerIndex();
    expect(await serverText(doc)).toBe(fromCloud);
    expect(fileText(`${doc}.md`)).toBe(fromDisk);

    renameSync(folder, moved);
    expect(coordinator.safety.checkRoot()).toBe('held');
    renameSync(moved, folder);
    expect(holdKinds(coordinator)).toEqual(['branch-mismatch', 'root-missing']);
    expect(coordinator.reconnectRoot(expectation(coordinator))).toMatchObject({ ok: true });
    expect(holdKinds(coordinator)).toEqual(['branch-mismatch']);
    await coordinator.reconcileServerIndex();
    expect(await serverText(doc)).toBe(fromCloud);
    expect(fileText(`${doc}.md`)).toBe(fromDisk);

    expect(coordinator.safety.clear('branch-mismatch')).toBe(true);
    const merged = '# Held\n\nline one from the cloud\n\nline two from disk\n';
    await pollUntil(
      async () => (await serverText(doc)) === merged && fileText(`${doc}.md`) === merged,
      30_000,
    );
  }, 120_000);

  function recordUnackedPush(prefix: string, doc: string, edited: string): void {
    const workspaceId = `ws-${prefix}`;
    const key = { workspaceId, docId: doc };
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      const saved = custody.readReplica(key);
      if (saved === null) throw new Error('the synced document left no saved replica');
      const replica = new Y.Doc();
      Y.applyUpdate(replica, saved.updateBytes);
      const source = replica.getText('source');
      source.delete(0, source.length);
      source.insert(0, edited);
      custody.unackedPushesFor(workspaceId).note(doc);
      custody.commitReplicaPhase({
        key,
        seq: saved.seq + 1,
        replicaUpdate: Y.encodeStateAsUpdate(replica),
        baseBytes: custody.readBase(key)?.baseBytes ?? new Uint8Array(),
      });
      replica.destroy();
      const gate = BindingSafetyGate.load({
        store: custody.safetyFor(workspaceId),
        folder,
        identity: { serverUrl: server.baseUrl, workspaceId, principalId: null },
        logger,
      });
      gate.raise('branch-mismatch', { repository: '.' });
      gate.dispose();
    } finally {
      custody.close();
    }
  }

  function custodyRows(prefix: string, sql: string): Record<string, unknown>[] {
    const raw = new DatabaseSync(join(stateDir, 'custody.db'), { readOnly: true });
    try {
      return raw.prepare(sql).all(`ws-${prefix}`);
    } finally {
      raw.close();
    }
  }

  function unsentKept(prefix: string): string[] {
    return custodyRows(
      prefix,
      "SELECT bytes FROM recovery_version WHERE workspace_id = ? AND reason = 'unsent-before-hold'",
    ).map((row) => new TextDecoder().decode(row.bytes as Uint8Array));
  }

  function fencedDocs(prefix: string): unknown[] {
    return custodyRows(
      prefix,
      'SELECT doc_id FROM binding_unacked_push WHERE workspace_id = ? AND fenced = 1',
    ).map((row) => row.doc_id);
  }

  async function heldWithUnackedPush(
    prefix: string,
    body: string,
    edited: string,
  ): Promise<{ held: SyncCoordinator; doc: string }> {
    const doc = `${prefix}-doc`;
    const first = await syncedDoc(prefix, body);
    await stopCoordinator(first);
    recordUnackedPush(prefix, doc, edited);
    const held = await startCoordinator(prefix);
    expect(holdKinds(held)).toEqual(['branch-mismatch']);
    expect(fencedDocs(prefix)).toEqual([doc]);
    expect(unsentKept(prefix)).toEqual([edited]);
    return { held, doc };
  }

  test('an edit the cloud never acknowledged before a branch switch is not replayed when the hold releases; it is kept for recovery and the file on disk without it publishes nothing', async () => {
    const prefix = `unsent-gone-${crypto.randomUUID()}`;
    const body = '# Unsent\n\nseeded body\n';
    const edited = `${body}unsent line\n`;
    const { held, doc } = await heldWithUnackedPush(prefix, body, edited);
    expect(fileText(`${doc}.md`)).toBe(body);
    await held.reconcileServerIndex();
    expect(await serverText(doc)).toBe(body);

    expect(held.safety.clear('branch-mismatch')).toBe(true);
    await held.releaseSettled;
    await pollUntil(() => fencedDocs(prefix).length === 0, 30_000);
    await pollUntil(() => held.safetyStatus().phase === 'ready', 30_000);
    await held.reconcileServerIndex();
    await held.releaseSettled;

    expect(await serverText(doc)).toBe(body);
    expect(fileText(`${doc}.md`)).toBe(body);
    expect(unsentKept(prefix)).toEqual([edited]);
    expect(holdKinds(held)).toEqual([]);
  }, 120_000);

  test('an edit the cloud never acknowledged before a branch switch publishes once through the rescan when the file returns with it, after the other branch changed it meanwhile', async () => {
    const prefix = `unsent-back-${crypto.randomUUID()}`;
    const body = '# Unsent\n\nseeded body\n';
    const edited = `${body}unsent line\n`;
    const { held, doc } = await heldWithUnackedPush(prefix, body, edited);
    writeFileSync(join(folder, `${doc}.md`), '# Other branch\n\nits own text\n', 'utf-8');
    await held.reconcileServerIndex();
    writeFileSync(join(folder, `${doc}.md`), edited, 'utf-8');
    await held.reconcileServerIndex();
    expect(await serverText(doc)).toBe(body);

    expect(held.safety.clear('branch-mismatch')).toBe(true);
    await pollUntil(async () => (await serverText(doc)) === edited, 30_000);
    await pollUntil(() => held.safetyStatus().phase === 'ready', 30_000);
    await held.reconcileServerIndex();
    await held.releaseSettled;

    expect(await serverText(doc)).toBe(edited);
    expect(fileText(`${doc}.md`)).toBe(edited);
    expect(fencedDocs(prefix)).toEqual([]);
    expect(unsentKept(prefix)).toEqual([edited]);
  }, 120_000);

  test('a live edit refusal whose recovery runs after a hold appears leaves custody unclaimed; once released the refusal is retained', async () => {
    const prefix = `refused-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    const body = '# Refused\n\naccepted body\n';
    const coordinator = await syncedDoc(prefix, body, { retryBackoffMs: [10_000] });
    const mappedHash = (): unknown => {
      const raw = new DatabaseSync(join(stateDir, 'custody.db'), { readOnly: true });
      try {
        return raw
          .prepare('SELECT content_hash FROM doc_mapping WHERE workspace_id = ? AND doc_id = ?')
          .get(`ws-${prefix}`, doc)?.content_hash;
      } finally {
        raw.close();
      }
    };
    await pollUntil(() => mappedHash() === contentHash(body), 15_000);
    expect(mappedHash()).toBe(contentHash(body));

    let refusals = 0;
    const extension = {
      async beforeSync({ documentName, connection, type }: beforeSyncPayload) {
        if (documentName !== doc || type !== 2) return;
        refusals++;
        connection.send(
          new OutgoingMessage(connection.messageAddress)
            .writePermissionDenied(RESIDENT_LIMIT_REASON)
            .toUint8Array(),
        );
        throw new Error(RESIDENT_LIMIT_REASON);
      },
    };
    let raised = false;
    onLog = ({ msg, obj }) => {
      if (raised || msg !== 'a sync operation failed and was isolated to its document') return;
      if (obj.docName !== doc || obj.site !== 'reconcile-doc') return;
      raised = true;
      coordinator.safety.raise('branch-mismatch', { repository: '.' });
    };
    const extensions = server.hocuspocus.configuration.extensions;
    extensions.unshift(extension);
    try {
      const refused = '# Refused\n\nrefused local body\n';
      writeFileSync(join(folder, `${doc}.md`), refused, 'utf-8');
      await coordinator.rescan();
      await pollUntil(
        () =>
          raised && coordinator.stuckDocs().some((entry) => entry.reason === 'cloud-edit-capacity'),
        15_000,
      );
      await coordinator.reconcileServerIndex();
      expect(holdKinds(coordinator)).toEqual(['branch-mismatch']);
      expect(mappedHash()).toBe(contentHash(body));
      expect(fileText(`${doc}.md`)).toBe(refused);
      expect(await serverText(doc)).toBe(body);

      const refusalsWhileHeld = refusals;
      expect(coordinator.safety.clear('branch-mismatch')).toBe(true);
      await pollUntil(() => refusals > refusalsWhileHeld, 30_000);
      await pollUntil(() => mappedHash() === contentHash(refused), 15_000);
      expect(fileText(`${doc}.md`)).toBe(refused);
      expect(await serverText(doc)).toBe(body);
    } finally {
      extensions.splice(extensions.indexOf(extension), 1);
    }
  }, 120_000);
});
