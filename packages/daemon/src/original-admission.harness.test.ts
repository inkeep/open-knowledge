import { randomUUID } from 'node:crypto';
import {
  existsSync,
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
import { DatabaseSync } from 'node:sqlite';
import { unknownRecoveryEvidence } from '@inkeep/openknowledge-sqlite-storage/local-projection/recovery-state';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import {
  agentWriteMdRequest,
  type beforeSyncPayload,
  createPageRequest,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  OutgoingMessage,
  pollUntil,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import { GuardedDocConnection } from './doc-connection.ts';
import { nodeDocReadFs } from './doc-target.ts';
import type { DaemonEvent } from './events.ts';
import { cloudDocumentText, leavePushUnconfirmed } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { daemonFsAdapter, Materializer } from './materializer.ts';
import { type SettlerTime, settlerTime } from './settler-time.test-helper.ts';
import { SyncCoordinator, type SyncCoordinatorConfig } from './sync-coordinator.ts';

let server: TestServer | undefined;
let folder: string;
let stateDir: string;
let prefix: string;
let time: SettlerTime;
const coordinators: SyncCoordinator[] = [];
const logger = createDaemonLogger('original-admission', { level: 'silent' });

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server?.cleanup();
});

beforeEach(() => {
  prefix = `original-${randomUUID()}`;
  time = settlerTime(10);
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-original-folder-')));
  stateDir = mkdtempSync(join(tmpdir(), 'ok-original-state-'));
});

afterEach(async () => {
  for (const coordinator of coordinators.splice(0)) await coordinator.stop();
  rmSync(folder, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

function fixtureServer(): TestServer {
  if (server === undefined) throw new Error('The real server did not start');
  return server;
}

async function seedCloudDocument(
  host: TestServer,
  docName: string,
  markdown: string,
): Promise<void> {
  const created = await createPageRequest(host, { path: `${docName}.md` });
  expect(created.ok).toBe(true);
  await created.body?.cancel();
  const written = await agentWriteMdRequest(host, { docName, markdown, position: 'replace' });
  expect(written.ok).toBe(true);
  await written.body?.cancel();
}

function readPublished(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function inspect(sql: string, docId: string) {
  const observer = new DatabaseSync(join(stateDir, 'custody.db'), { readOnly: true });
  try {
    return observer.prepare(sql).all(docId);
  } finally {
    observer.close();
  }
}

function expectAdmitted(docId: string): void {
  expect(
    inspect(
      "SELECT attempts, lifecycle FROM recovery_episode WHERE doc_id = ? AND lifecycle != 'completed'",
      docId,
    ),
  ).toEqual([{ attempts: 1, lifecycle: 'running' }]);
  expect(
    inspect(
      'SELECT completed_at FROM recovery_operation WHERE doc_id = ? AND completed_at IS NULL',
      docId,
    ),
  ).toEqual([{ completed_at: null }]);
}

async function start(overrides: Partial<SyncCoordinatorConfig> = {}): Promise<SyncCoordinator> {
  const coordinator = await SyncCoordinator.start({
    folder,
    stateDir,
    workspaceId: prefix,
    serverUrl: fixtureServer().baseUrl,
    folderSync: 'legacy-local',
    logger,
    changeDriven: false,
    reconcileIntervalMs: 600_000,
    inventoryIntervalMs: 600_000,
    ...time.options,
    docFilter: (name) => name.startsWith(prefix),
    ...overrides,
  });
  coordinators.push(coordinator);
  await coordinator.initialScanSettled;
  await time.idle(coordinator);
  return coordinator;
}

test.each(['missing', 'malformed'] as const)(
  'a %s capability does not bypass Cloud admission',
  async (capability) => {
    const docId = `${prefix}-unknown`;
    const content = '# Retained pending provider verification\n';
    writeFileSync(join(folder, `${docId}.md`), content);
    let creates = 0;
    const coordinator = await start({
      transport: {
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          if (new URL(input).pathname === '/api/server-info') {
            const body = await response.text();
            const value: unknown = JSON.parse(body, (key, value: unknown) =>
              key === 'storeOwnsDocIdentity'
                ? capability === 'missing'
                  ? undefined
                  : 'true'
                : value,
            );
            return Response.json(value);
          }
          if (new URL(input).pathname === '/api/create-page') creates++;
          return response;
        },
      },
    });
    await coordinator.rescan();
    expect(coordinator.documentRecoveryProvider.kind).toBe('unknown');
    expect(creates).toBe(0);
    expect(getServerState(fixtureServer(), docId)).toBeNull();
    expect(readFileSync(join(folder, `${docId}.md`), 'utf8')).toBe(content);
    expect(inspect('SELECT operation_id FROM recovery_operation WHERE doc_id = ?', docId)).toEqual(
      [],
    );
  },
);

test('a change an inventory pass carried while the capability was unknown is sent once the capability returns', async () => {
  const docId = `${prefix}-regained`;
  const content = '# Held until the server answers again\n';
  let capabilityKnown = false;
  const coordinator = await start({
    watchFolder: false,
    transport: {
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (!capabilityKnown && new URL(input).pathname === '/api/server-info') {
          const value: unknown = JSON.parse(await response.text(), (key, value: unknown) =>
            key === 'storeOwnsDocIdentity' ? undefined : value,
          );
          return Response.json(value);
        }
        return response;
      },
    },
  });
  writeFileSync(join(folder, `${docId}.md`), content);
  await coordinator.rescan();
  await time.idle(coordinator);
  expect(coordinator.documentRecoveryProvider.kind).toBe('unknown');
  expect(getServerState(fixtureServer(), docId)).toBeNull();

  capabilityKnown = true;
  await coordinator.rescan();
  await coordinator.rescan();

  expect(coordinator.documentRecoveryProvider).toEqual({ kind: 'supported' });
  await pollUntil(
    () => getServerState(fixtureServer(), docId)?.ytext.toString() === content,
    20_000,
  );
});

test('the coordinator reports its lifecycle and each push through its transition logs', async () => {
  const docName = `${prefix}-logged`;
  await seedCloudDocument(fixtureServer(), docName, '# Logged\n');
  const records: Record<string, unknown>[] = [];
  const at = (level: string) => (fields: object) =>
    records.push({ ...(fields as Record<string, unknown>), level });
  const coordinator = await start({
    watchFolder: false,
    logger: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') },
  });
  const relPath = `${docName}.md`;
  await coordinator.reconcileServerIndex();
  await pollUntil(() => readPublished(join(folder, relPath)) === '# Logged\n', 20_000);
  const edited = '# Logged\n\nedited here\n';
  writeFileSync(join(folder, relPath), edited);
  await coordinator.handleBatch([
    { kind: 'change', relPath, absPath: join(folder, relPath), content: edited },
  ]);
  await pollUntil(
    () => getServerState(fixtureServer(), docName)?.ytext.toString() === edited,
    20_000,
  );
  await pollUntil(
    () =>
      records.some(
        (fields) => fields.event === 'folder-sync.push.transition' && fields.to === 'none',
      ),
    20_000,
  );
  await coordinator.stop();
  coordinators.splice(coordinators.indexOf(coordinator), 1);

  const moves = (machine: string, level: string) =>
    records
      .filter((fields) => fields.event === `${machine}.transition` && fields.level === level)
      .map((fields) => `${String(fields.from)}>${String(fields.to)}`);
  expect(moves('folder-sync.coordinator', 'info')).toEqual([
    'starting>activating',
    'activating>waiting-for-initial-scan',
    'waiting-for-initial-scan>active',
    'active>stopping',
    'stopping>draining',
    'draining>stopped',
  ]);
  expect(moves('folder-sync.push', 'info')).toEqual([]);
  expect(moves('folder-sync.push', 'debug')[0]).toBe('none>pending');
  expect(moves('folder-sync.push', 'debug').at(-1)).toMatch(/>none$/);
  expect(
    records.filter((fields) => fields.event === 'folder-sync.push.transition')[0]?.docId,
  ).toEqual(expect.any(String));
  expect(records.filter((fields) => String(fields.event).endsWith('.refused'))).toEqual([]);
});

test('a stop that fails is logged as a failed stop, and later stops resolve', async () => {
  const records: Record<string, unknown>[] = [];
  const record = (fields: object) => records.push(fields as Record<string, unknown>);
  const coordinator = await start({
    watchFolder: false,
    logger: { debug: () => {}, info: record, warn: record, error: record },
  });
  coordinators.splice(coordinators.indexOf(coordinator), 1);
  const nativeClose = CustodyStore.prototype.close;
  const close = vi.spyOn(CustodyStore.prototype, 'close').mockImplementationOnce(function (
    this: CustodyStore,
  ) {
    nativeClose.call(this);
    throw new Error('custody close failed');
  });
  onTestFinished(() => close.mockRestore());

  await expect(coordinator.stop()).rejects.toThrow('custody close failed');

  expect(
    records.filter((fields) => fields.event === 'folder-sync.coordinator.transition').slice(-1),
  ).toEqual([expect.objectContaining({ trigger: 'stop-failed', from: 'draining', to: 'stopped' })]);
  await expect(coordinator.stop()).resolves.toBeUndefined();
});

test('a stop whose lifecycle bookkeeping throws still settles, with the bookkeeping error', async () => {
  const bookkeeping = new Error('the lifecycle log could not be written');
  const record = (fields: object) => {
    const entry = fields as Record<string, unknown>;
    if (entry.event === 'folder-sync.coordinator.transition' && entry.trigger === 'stop-finished')
      throw bookkeeping;
  };
  const coordinator = await start({
    watchFolder: false,
    logger: { debug: () => {}, info: record, warn: () => {}, error: () => {} },
  });
  coordinators.splice(coordinators.indexOf(coordinator), 1);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onTestFinished(() => clearTimeout(timer));
  const pending = new Promise<'pending'>((resolve) => {
    timer = setTimeout(() => resolve('pending'), 10_000);
  });

  const first = coordinator.stop().then(
    () => 'resolved',
    (error: unknown) => error,
  );

  expect(await Promise.race([first, pending])).toBe(bookkeeping);
});

test('a failing stop settles with its own error when recording the failure and its error log both throw', async () => {
  const unwritable = new Error('the log could not be written');
  const transition = (fields: object) => {
    if ((fields as Record<string, unknown>).trigger === 'stop-failed') throw unwritable;
  };
  const failureLog = (_fields: object, message?: string) => {
    if (message === 'folder sync could not record why its stop failed') throw unwritable;
  };
  const coordinator = await start({
    watchFolder: false,
    logger: { debug: () => {}, info: transition, warn: transition, error: failureLog },
  });
  coordinators.splice(coordinators.indexOf(coordinator), 1);
  const nativeClose = CustodyStore.prototype.close;
  const close = vi.spyOn(CustodyStore.prototype, 'close').mockImplementationOnce(function (
    this: CustodyStore,
  ) {
    nativeClose.call(this);
    throw new Error('custody close failed');
  });
  onTestFinished(() => close.mockRestore());
  let timer: ReturnType<typeof setTimeout> | undefined;
  onTestFinished(() => clearTimeout(timer));
  const pending = new Promise<'pending'>((resolve) => {
    timer = setTimeout(() => resolve('pending'), 10_000);
  });

  const outcome = coordinator.stop().then(
    () => 'resolved',
    (error: unknown) => error,
  );

  expect(await Promise.race([outcome, pending])).toMatchObject({
    message: 'custody close failed',
  });
});

test('a merged cloud change pushes the merge as a landing push, not as an agreed pending push', async () => {
  const docName = `${prefix}-landing`;
  const relPath = `${docName}.md`;
  await seedCloudDocument(fixtureServer(), docName, '# Landing\n\nalpha\n\nbravo\n');
  const records: Record<string, unknown>[] = [];
  const at = (level: string) => (fields: object) =>
    records.push({ ...(fields as Record<string, unknown>), level });
  const coordinator = await start({
    watchFolder: false,
    logger: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') },
  });
  await coordinator.reconcileServerIndex();
  await pollUntil(
    () => readPublished(join(folder, relPath)) === '# Landing\n\nalpha\n\nbravo\n',
    20_000,
  );
  writeFileSync(join(folder, relPath), '# Landing\n\nalpha\n\nbravo local\n');
  const written = await agentWriteMdRequest(fixtureServer(), {
    docName,
    markdown: '# Landing\n\nalpha cloud\n\nbravo\n',
    position: 'replace',
  });
  expect(written.ok).toBe(true);
  await written.body?.cancel();
  await coordinator.reconcileServerIndex();

  await pollUntil(
    () => readPublished(join(folder, relPath)) === '# Landing\n\nalpha cloud\n\nbravo local\n',
    20_000,
  );
  const firstPush = records.find((fields) => fields.event === 'folder-sync.push.transition');
  expect(firstPush).toMatchObject({ trigger: 'landing-pushed', from: 'none', to: 'unidentified' });
});

test('a stable-ID provider with missing document identity cannot fetch an unassociated body', async () => {
  const docId = `${prefix}-no-identity`;
  await seedCloudDocument(fixtureServer(), docId, '# Identity required\n');
  let bodyReads = 0;
  let identityReads = 0;
  const coordinator = await start({
    transport: {
      fetch: async (input, init) => {
        const path = new URL(input).pathname;
        const lookup = path.endsWith('/documents/lookup');
        const identified = lookup || path.endsWith('/files');
        if (path.endsWith('/documents/content')) bodyReads++;
        if (lookup) identityReads++;
        const response = await fetch(input, init);
        if (!(response.headers.get('content-type') ?? '').includes('json')) return response;
        const value: unknown = JSON.parse(await response.text(), (key, value: unknown) =>
          key === 'docId' || (identified && key === 'id') ? undefined : value,
        );
        return Response.json(value, { status: response.status });
      },
    },
  });
  expect(coordinator.documentRecoveryProvider).toEqual({ kind: 'supported' });
  await coordinator.reconcileServerIndex();
  expect(identityReads).toBeGreaterThan(0);
  expect(bodyReads).toBe(0);
  expect(existsSync(join(folder, `${docId}.md`))).toBe(false);
  expect(inspect('SELECT operation_id FROM recovery_operation WHERE doc_id = ?', docId)).toEqual(
    [],
  );
});

test.each(['watcher', 'inventory', 'startup'] as const)(
  '%s creation is charged before HTTP effects and nested binding settles one receipt',
  async (producer) => {
    const docId = `${prefix}-note`;
    const relPath = `${docId}.md`;
    const content = '# Original admission\n';
    let creates = 0;
    let admissions = 0;
    const afterCreation: string[] = [];
    const config: Partial<SyncCoordinatorConfig> = {
      ...(producer === 'inventory' ? { watchFolder: false } : {}),
      operationCheckpoint: async (checkpoint, operation) => {
        if (operation.docId !== docId || checkpoint !== 'after-admission') return;
        if (creates > 0) {
          afterCreation.push(operation.origin);
          return;
        }
        expectAdmitted(docId);
        admissions++;
      },
      transport: {
        fetch: (input, init) => {
          if (new URL(input).pathname === '/api/create-page') {
            expectAdmitted(docId);
            creates++;
          }
          return fetch(input, init);
        },
      },
    };
    if (producer === 'startup') writeFileSync(join(folder, relPath), content);
    const coordinator = await start(config);
    expect(coordinator.documentRecoveryProvider).toEqual({ kind: 'supported' });
    if (producer !== 'startup') {
      writeFileSync(join(folder, relPath), content);
      if (producer === 'inventory') await coordinator.rescan();
    }
    await pollUntil(
      () => getServerState(fixtureServer(), docId)?.ytext.toString() === content,
      20_000,
    );
    await pollUntil(
      () =>
        inspect('SELECT outcome FROM recovery_operation WHERE doc_id = ?', docId)[0]?.outcome ===
        'succeeded',
      20_000,
    );
    expect(creates).toBe(1);
    expect(admissions).toBe(1);
    expect(afterCreation.filter((origin) => origin !== 'startup-mapping')).toEqual([]);
    expect(coordinator.stuckDocs()).toEqual([]);
    expect(readFileSync(join(folder, relPath), 'utf8')).toBe(content);
  },
);

test('a refused SQLite admission leaves HTTP untouched and a healthy sibling can still start', async () => {
  const held = `${prefix}-held`;
  const sibling = `${prefix}-sibling`;
  const created: string[] = [];
  const events: DaemonEvent[] = [];
  const coordinator = await start({
    onEvent: (event) => events.push(event),
    transport: {
      fetch: (input, init) => {
        if (new URL(input).pathname === '/api/create-page') created.push(String(init?.body));
        return fetch(input, init);
      },
    },
  });
  const fault = new DatabaseSync(join(stateDir, 'custody.db'));
  try {
    fault.exec(
      `CREATE TRIGGER refuse_original BEFORE INSERT ON recovery_operation WHEN NEW.doc_id = '${held}' BEGIN SELECT RAISE(ABORT, 'admission unavailable'); END`,
    );
    writeFileSync(join(folder, `${held}.md`), '# Kept local\n');
    await coordinator.handleBatch([
      {
        kind: 'add',
        relPath: `${held}.md`,
        absPath: join(folder, `${held}.md`),
        content: '# Kept local\n',
      },
    ]);
    expect(created).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        message:
          "Folder sync couldn't record a change to this file on this computer, so it isn't synced yet.",
      }),
    );
    expect(inspect('SELECT operation_id FROM recovery_operation WHERE doc_id = ?', held)).toEqual(
      [],
    );
    expect(readFileSync(join(folder, `${held}.md`), 'utf8')).toBe('# Kept local\n');
    writeFileSync(join(folder, `${sibling}.md`), '# Healthy\n');
    await coordinator.handleBatch([
      {
        kind: 'add',
        relPath: `${sibling}.md`,
        absPath: join(folder, `${sibling}.md`),
        content: '# Healthy\n',
      },
    ]);
    await pollUntil(
      () => getServerState(fixtureServer(), sibling)?.ytext.toString() === '# Healthy\n',
      20_000,
    );
    expect(created).toHaveLength(1);
  } finally {
    fault.close();
  }
});

test('a collision notice failure keeps one charged subject after the conflict copy and reopen while a sibling syncs', async () => {
  const docId = `${prefix}-collision`;
  const relPath = `${docId}.md`;
  const conflictCopy = () =>
    join(
      folder,
      readdirSync(folder).find((name) => name.startsWith(`${relPath}.sync-conflict-`)) ?? '',
    );
  const body = '# Retained collision work\n';
  const checkpoints: string[] = [];
  const created: string[] = [];
  const config: Partial<SyncCoordinatorConfig> = {
    retryBackoffMs: [600_000],
    operationCheckpoint: async (checkpoint, operation) => {
      if (operation.docId !== docId) return;
      if (checkpoint === 'before-collision-rename') {
        expectAdmitted(docId);
        expect(readFileSync(join(folder, relPath), 'utf8')).toBe(body);
        expect(conflictCopy()).toBe(folder);
        checkpoints.push(checkpoint);
      }
      if (checkpoint === 'after-collision-rename' || checkpoint === 'after-effect-failure') {
        expectAdmitted(docId);
        expect(existsSync(join(folder, relPath))).toBe(false);
        expect(readFileSync(conflictCopy(), 'utf8')).toBe(body);
        checkpoints.push(checkpoint);
      }
    },
    transport: {
      fetch: (input, init) => {
        if (new URL(input).pathname === '/api/create-page') created.push(String(init?.body));
        return fetch(input, init);
      },
    },
  };
  let coordinator = await start(config);
  await seedCloudDocument(fixtureServer(), docId, '# Existing remote work\n');
  const fault = new DatabaseSync(join(stateDir, 'custody.db'));
  try {
    fault.exec(
      "CREATE TRIGGER refuse_collision_notice BEFORE INSERT ON notice WHEN NEW.reason = 'create-collision-suffixed' BEGIN SELECT RAISE(ABORT, 'notice unavailable'); END",
    );
    writeFileSync(join(folder, relPath), body);
    await coordinator.handleBatch([
      { kind: 'add', relPath, absPath: join(folder, relPath), content: body },
    ]);
    expect(checkpoints).toEqual([
      'before-collision-rename',
      'after-collision-rename',
      'after-effect-failure',
    ]);
    expect(inspect('SELECT attempts FROM recovery_episode WHERE doc_id = ?', docId)).toEqual([
      { attempts: 1 },
    ]);
    expect(inspect('SELECT outcome FROM recovery_operation WHERE doc_id = ?', docId)).toEqual([
      { outcome: 'failed' },
    ]);
    await coordinator.stop();
    coordinator = await start(config);
    await coordinator.rescan();
    expect(created).toEqual([]);
    expect(readFileSync(conflictCopy(), 'utf8')).toBe(body);
    expect(coordinator.stuckDocs()).toContainEqual(
      expect.objectContaining({ docName: docId, attempts: 1 }),
    );
    expect(inspect('SELECT doc_id FROM recovery_operation WHERE doc_id != ?', docId)).toEqual([]);
    expect(inspect('SELECT attempts FROM recovery_episode WHERE doc_id = ?', docId)).toEqual([
      { attempts: 1 },
    ]);
    const healthy = `${prefix}-healthy`;
    writeFileSync(join(folder, `${healthy}.md`), body);
    await coordinator.handleBatch([
      {
        kind: 'add',
        relPath: `${healthy}.md`,
        absPath: join(folder, `${healthy}.md`),
        content: body,
      },
    ]);
    await pollUntil(
      () => getServerState(fixtureServer(), healthy)?.ytext.toString() === body,
      20_000,
    );
    expect(created).toHaveLength(1);
    expect(readFileSync(conflictCopy(), 'utf8')).toBe(body);
  } finally {
    fault.close();
  }
});

test.each(['observation', 'stranded-reconcile'] as const)(
  '%s work retains its bytes and charges once before reading or binding',
  async (origin) => {
    const docId = `${prefix}-document`;
    const neighbor = `${prefix}-neighbor`;
    const relPath = `${docId}.md`;
    const base = '# Original base\n';
    const outside = `${base}An outside save.\n`;
    let armed = false;
    let bindingStarts = 0;
    let bodyReads = 0;
    class ObservedSocket extends WebSocket {
      constructor(url: string) {
        if (armed) {
          expectAdmitted(docId);
          expect(
            inspect(
              'SELECT origin FROM recovery_operation WHERE doc_id = ? AND completed_at IS NULL',
              docId,
            ),
          ).toEqual([{ origin }]);
          bindingStarts++;
        }
        super(url);
      }
    }
    await seedCloudDocument(fixtureServer(), docId, base);
    await seedCloudDocument(fixtureServer(), neighbor, '# Neighbor\n');
    const coordinator = await start({
      maxResidentBindings: 1,
      watchFolder: false,
      transport: {
        WebSocketPolyfill: ObservedSocket,
        fetch: (input, init) => {
          if (armed && new URL(input).pathname.endsWith('/documents/content')) {
            expectAdmitted(docId);
            bodyReads++;
          }
          return fetch(input, init);
        },
      },
    });
    await coordinator.bindExisting(docId, relPath);
    await coordinator.bindExisting(neighbor, `${neighbor}.md`);
    expect(coordinator.residentBindingCount).toBe(1);
    const previous = inspect('SELECT operation_id FROM recovery_operation WHERE doc_id = ?', docId);
    await time.idle(coordinator);
    armed = true;
    writeFileSync(join(folder, relPath), outside);
    if (origin === 'observation') {
      writeFileSync(join(folder, relPath), base);
      await coordinator.handleBatch([
        { kind: 'change', relPath, absPath: join(folder, relPath), content: outside },
      ]);
      armed = false;
      expect(readFileSync(join(folder, relPath), 'utf8')).toBe(base);
      expect(getServerState(fixtureServer(), docId)?.ytext.toString()).toBe(base);
      expect(await coordinator.conflictContent(docId)).toMatchObject({ ours: outside });
      expect(
        inspect('SELECT bytes FROM recovery_version WHERE doc_id = ?', docId).map((row) => {
          if (!(row.bytes instanceof Uint8Array)) throw new Error('Invalid retained bytes');
          return new TextDecoder().decode(row.bytes);
        }),
      ).toContain(outside);
    } else {
      await coordinator.reconcileServerIndex();
      armed = false;
      await pollUntil(
        () => getServerState(fixtureServer(), docId)?.ytext.toString() === outside,
        20_000,
      );
      expect(bodyReads).toBeGreaterThan(0);
      expect(readFileSync(join(folder, relPath), 'utf8')).toBe(outside);
    }
    armed = false;
    expect(bindingStarts).toBe(1);
    expect(
      inspect('SELECT operation_id FROM recovery_operation WHERE doc_id = ?', docId),
    ).toHaveLength(previous.length + 1);
  },
);

async function expectWaitingBytesSentOnceIdleBindingFreed(
  fallsDue: 'before-listing-scan' | 'after-listing-scan-check' | 'during-spent-round-admission',
): Promise<void> {
  const host = fixtureServer();
  const docId = `${prefix}-waiting`;
  const neighbor = `${prefix}-neighbor`;
  const relPath = `${docId}.md`;
  const waitingPath = join(folder, relPath);
  const content = '# Waiting\n\nbytes that wait for editing capacity\n';
  let wall = Date.now();
  let dueAt: number | null = null;
  let waitingLocatesUntilDue: number | null = null;
  let dueOnAccountRead = false;
  const spentRound = fallsDue === 'during-spent-round-admission';
  const roundAttempts = 1;
  let capturing = false;
  let pageHoldsCapacity = true;
  let residentWithNeighbor: number | null = null;
  let waitingListingReplies = 0;
  let listingsAppliedWithWaiting = 0;
  const records: Record<string, unknown>[] = [];
  const at = (level: string) => (fields: object, message?: string) =>
    records.push({ ...(fields as Record<string, unknown>), level, message });
  const neighborSockets: CapacitySocket[] = [];
  class CapacitySocket extends WebSocket {
    closedByClient = false;
    constructor(url: string) {
      super(url);
      if (capturing) neighborSockets.push(this);
    }
    override close(...args: Parameters<WebSocket['close']>): void {
      this.closedByClient = true;
      super.close(...args);
    }
  }
  const fallDue = () => {
    if (dueAt === null) return;
    wall = dueAt;
    dueAt = null;
  };
  const capacityHeld = () =>
    pageHoldsCapacity ||
    neighborSockets.some((socket) => !socket.closedByClient) ||
    residentWithNeighbor === null ||
    coordinator.residentBindingCount > residentWithNeighbor;
  const extension = {
    async beforeSync({ documentName, connection, type }: beforeSyncPayload) {
      if (documentName !== docId || type !== 2 || !capacityHeld()) return;
      connection.send(
        new OutgoingMessage(connection.messageAddress)
          .writePermissionDenied('resident-limit')
          .toUint8Array(),
      );
      throw new Error('resident-limit');
    },
  };
  const extensions = host.hocuspocus.configuration.extensions;
  extensions.unshift(extension);
  onTestFinished(() => {
    extensions.splice(extensions.indexOf(extension), 1);
  });
  await seedCloudDocument(host, neighbor, '# Neighbor\n');
  const coordinator = await start({
    watchFolder: false,
    retryBackoffMs: [60_000],
    ...(spentRound && { retryEscalation: { attempts: roundAttempts, ms: 600_000 } }),
    logger: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') },
    principal: () => {
      if (dueOnAccountRead) {
        dueOnAccountRead = false;
        fallDue();
      }
      return `${prefix}-account`;
    },
    recoveryClock: { now: () => wall, awake: () => performance.now(), random: () => 0.5 },
    onEvent: (event) => {
      if (event.kind === 'server-index' && waitingListingReplies > 0) listingsAppliedWithWaiting++;
    },
    docReadFs: {
      ...nodeDocReadFs,
      realpath: (path) => {
        if (path === waitingPath && waitingLocatesUntilDue !== null) {
          waitingLocatesUntilDue -= 1;
          if (waitingLocatesUntilDue === 0) {
            waitingLocatesUntilDue = null;
            fallDue();
          }
        }
        return nodeDocReadFs.realpath(path);
      },
    },
    transport: {
      WebSocketPolyfill: CapacitySocket,
      fetch: async (input, init) => {
        const url = new URL(input);
        const listing =
          url.pathname.endsWith('/files') && url.searchParams.get('recursive') === 'true';
        if (listing) {
          if (fallsDue === 'before-listing-scan') fallDue();
          else if (fallsDue === 'after-listing-scan-check' && dueAt !== null)
            waitingLocatesUntilDue = 2;
        }
        const response = await fetch(input, init);
        if (listing && response.ok && (await response.clone().text()).includes(docId)) {
          waitingListingReplies++;
          if (spentRound && dueAt !== null) dueOnAccountRead = true;
        }
        return response;
      },
    },
  });

  writeFileSync(waitingPath, content);
  await coordinator.handleBatch([{ kind: 'add', relPath, absPath: waitingPath, content }]);
  await expect
    .poll(() => coordinator.stuckDocs().find((entry) => entry.docName === docId)?.reason, {
      timeout: 10_000,
      interval: 50,
    })
    .toBe('cloud-edit-capacity');
  await time.idle(coordinator);
  expect(await cloudDocumentText(host.baseUrl, docId)).toBe('');

  expect(coordinator.residentBindingCount).toBe(0);
  capturing = true;
  await coordinator.bindExisting(neighbor, `${neighbor}.md`);
  capturing = false;
  await time.idle(coordinator);
  expect(neighborSockets.length).toBeGreaterThan(0);
  expect(neighborSockets.every((socket) => !socket.closedByClient)).toBe(true);
  residentWithNeighbor = coordinator.residentBindingCount;

  pageHoldsCapacity = false;
  const waiting = coordinator.stuckDocs().find((entry) => entry.docName === docId);
  expect(waiting).toMatchObject({ reason: 'cloud-edit-capacity' });
  if (spentRound) expect(waiting?.attempts).toBeGreaterThanOrEqual(roundAttempts);
  dueAt = waiting?.nextRetryAt ?? null;
  expect(dueAt).toBeGreaterThan(wall);

  waitingListingReplies = 0;
  listingsAppliedWithWaiting = 0;
  records.length = 0;
  await coordinator.reconcileServerIndex();

  expect(listingsAppliedWithWaiting).toBeGreaterThan(0);
  expect(dueAt).toBeNull();
  if (fallsDue === 'after-listing-scan-check')
    expect(records).toContainEqual(
      expect.objectContaining({
        docName: docId,
        refusal: 'A due capacity retry belongs to the retry pass',
      }),
    );
  if (fallsDue !== 'before-listing-scan') {
    expect(records).toContainEqual(
      expect.objectContaining({
        docName: docId,
        level: 'debug',
        message: 'document work waits for its recovery turn',
      }),
    );
    expect(
      records.filter(
        (record) =>
          record.docName === docId &&
          record.message === 'stranded doc revision probe failed; retrying next reconcile',
      ),
    ).toEqual([]);
  }
  await expect
    .poll(() => cloudDocumentText(host.baseUrl, docId), { timeout: 10_000, interval: 100 })
    .toBe(content);
  await expect
    .poll(() => coordinator.stuckDocs().filter((entry) => entry.docName === docId), {
      timeout: 10_000,
      interval: 100,
    })
    .toEqual([]);
  expect(readFileSync(waitingPath, 'utf8')).toBe(content);
}

test('a due capacity retry the listing turn reaches first sends the waiting bytes once the idle binding beside it is freed', () =>
  expectWaitingBytesSentOnceIdleBindingFreed('before-listing-scan'));

test('a capacity retry that falls due after the listing turn checks it sends the waiting bytes once the idle binding beside it is freed', () =>
  expectWaitingBytesSentOnceIdleBindingFreed('after-listing-scan-check'));

test('a spent capacity round whose retry falls due while the listing turn admits the file sends the waiting bytes once the idle binding beside it is freed', () =>
  expectWaitingBytesSentOnceIdleBindingFreed('during-spent-round-admission'));

test('Cloud reads, startup binding of an unconfirmed push and remote changes retain pre-effect admission while provider reconnect adds no start', async () => {
  const identityHost = await createTestServer({ debounce: 80, maxDebounce: 400 });
  onTestFinished(() => identityHost.cleanup());
  const docId = `${prefix}-cloud`;
  const renamed = `${prefix}-moved`;
  const relPath = `${docId}.md`;
  const content = '# Cloud original\n';
  const changed = '# Cloud changed\n';
  const sockets: WebSocket[] = [];
  let opened = 0;
  let requireBindingReceipt = false;
  let bodies = 0;
  const origins: string[] = [];
  class ObservedSocket extends WebSocket {
    constructor(url: string) {
      if (requireBindingReceipt) expectAdmitted(docId);
      super(url);
      sockets.push(this);
      this.on('open', () => {
        opened++;
      });
    }
  }
  const config: Partial<SyncCoordinatorConfig> = {
    serverUrl: identityHost.baseUrl,
    operationCheckpoint: async (checkpoint, operation) => {
      if (checkpoint !== 'after-admission' || operation.docId !== docId) return;
      expectAdmitted(docId);
      origins.push(operation.origin);
      if (operation.origin === 'server-change')
        expect(readFileSync(join(folder, relPath), 'utf8')).toBe(content);
      if (operation.origin === 'cloud-delete')
        expect(existsSync(join(folder, `${renamed}.md`))).toBe(true);
    },
    transport: {
      WebSocketPolyfill: ObservedSocket,
      fetch: (input, init) => {
        if (new URL(input).pathname.endsWith('/documents/content')) {
          expectAdmitted(docId);
          bodies++;
        }
        return fetch(input, init);
      },
    },
  };
  await seedCloudDocument(identityHost, docId, content);
  let coordinator = await start(config);
  await coordinator.reconcileServerIndex();
  expect(readFileSync(join(folder, relPath), 'utf8')).toBe(content);
  expect(bodies).toBeGreaterThan(0);
  await coordinator.stop();
  leavePushUnconfirmed(stateDir, prefix, relPath);
  requireBindingReceipt = true;
  coordinator = await start(config);
  requireBindingReceipt = false;
  expect(origins).toContain('startup-mapping');
  const startsBeforeReconnect = inspect(
    'SELECT operation_id FROM recovery_operation WHERE doc_id = ?',
    docId,
  );
  const openedBeforeReconnect = opened;
  for (const socket of sockets.splice(0)) socket.terminate();
  await pollUntil(() => opened > openedBeforeReconnect, 20_000);
  expect(inspect('SELECT operation_id FROM recovery_operation WHERE doc_id = ?', docId)).toEqual(
    startsBeforeReconnect,
  );
  const written = await agentWriteMdRequest(identityHost, {
    docName: docId,
    markdown: changed,
    position: 'replace',
  });
  expect(written.ok).toBe(true);
  await written.body?.cancel();
  await pollUntil(() => readPublished(join(folder, relPath)) === changed, 20_000);
  expect(origins).toContain('server-change');
  expect(
    inspect('SELECT operation_id FROM recovery_operation WHERE doc_id = ?', docId),
  ).toHaveLength(startsBeforeReconnect.length + 1);
  const moved = await fetch(`${identityHost.baseUrl}/api/rename-path`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ kind: 'file', fromPath: relPath, toPath: `${renamed}.md` }),
  });
  expect(moved.ok).toBe(true);
  await moved.body?.cancel();
  await coordinator.reconcileServerIndex();
  expect(readFileSync(join(folder, `${renamed}.md`), 'utf8')).toBe(changed);
  expect(inspect('SELECT rel_path FROM doc_mapping WHERE doc_id = ?', docId)).toEqual([
    { rel_path: `${renamed}.md` },
  ]);
  const removed = await fetch(`${identityHost.baseUrl}/api/delete-path`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ kind: 'file', path: `${renamed}.md` }),
  });
  expect(removed.ok).toBe(true);
  await removed.body?.cancel();
  await coordinator.reconcileServerIndex();
  expect(existsSync(join(folder, `${renamed}.md`))).toBe(false);
  expect(origins).toContain('cloud-delete');
});

test('startup rolls back an already charged capture and retains incoming custody when SQLite refuses fresh starts', async () => {
  const docId = `${prefix}-publication`;
  const relPath = `${docId}.md`;
  const base = '# Publication base\n';
  const incoming = '# Publication incoming\n';
  await seedCloudDocument(fixtureServer(), docId, incoming);
  const remote = fixtureServer().hocuspocus.documents.get(docId);
  if (remote === undefined) throw new Error('The seeded real document is not resident');
  const key = { workspaceId: prefix, docId };
  const store = CustodyStore.open(join(stateDir, 'custody.db'), { logger });
  const operationId = randomUUID();
  const startedAtMs = Date.now();
  const interrupted = new Error('Interrupted after real destination capture');
  writeFileSync(join(folder, relPath), base);
  try {
    store.startOriginalOperation({
      ...key,
      operationId,
      incidentId: randomUUID(),
      accountId: 'local-anonymous',
      bindingId: stateDir,
      origin: 'server-change',
      evidence: unknownRecoveryEvidence(),
      startedAtMs,
      deadlineAtMs: startedAtMs + 900_000,
      maxAttempts: 6,
    });
    store.commit({
      key,
      seq: 1,
      replicaUpdate: Y.encodeStateAsUpdate(remote),
      baseBytes: new TextEncoder().encode(base),
      mapping: { relPath },
    });
    await expect(
      new Materializer({
        boundFolder: folder,
        custody: store,
        fsAdapter: {
          ...daemonFsAdapter,
          rename: async (from, to) => {
            await daemonFsAdapter.rename(from, to);
            throw interrupted;
          },
        },
      }).materialize({
        key,
        seq: 2,
        relPath,
        absPath: join(folder, relPath),
        content: incoming,
        replicaUpdate: Y.encodeStateAsUpdate(remote),
        accountedBytes: new TextEncoder().encode(base),
      }),
    ).rejects.toBe(interrupted);
    expect(store.readPublication(key)).toMatchObject({
      phase: 'prepared',
      publicationSucceeded: false,
    });
  } finally {
    store.close();
  }
  const fault = new DatabaseSync(join(stateDir, 'custody.db'));
  try {
    fault.exec(
      "CREATE TRIGGER refuse_new_original BEFORE INSERT ON recovery_operation BEGIN SELECT RAISE(ABORT, 'fresh admission unavailable'); END",
    );
    let bodyReads = 0;
    await start({
      transport: {
        fetch: (input, init) => {
          if (new URL(input).pathname.endsWith('/documents/content')) bodyReads++;
          return fetch(input, init);
        },
      },
    });
    expect(readFileSync(join(folder, relPath), 'utf8')).toBe(base);
    expect(bodyReads).toBe(0);
    const retained = CustodyStore.open(join(stateDir, 'custody.db'), { logger });
    try {
      expect(retained.readPublication(key)).toBeNull();
      expect(retained.readBase(key)).toMatchObject({
        seq: 1,
        baseBytes: new TextEncoder().encode(base),
      });
      const replica = retained.readReplica(key);
      expect(replica?.seq).toBe(2);
      if (replica === null) throw new Error('Incoming publication custody was lost');
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, replica.updateBytes);
        expect(doc.getText('source').toString()).toBe(incoming);
      } finally {
        doc.destroy();
      }
    } finally {
      retained.close();
    }
    expect(
      inspect('SELECT operation_id, outcome FROM recovery_operation WHERE doc_id = ?', docId),
    ).toEqual([{ operation_id: operationId, outcome: 'succeeded' }]);
    expect(
      inspect('SELECT attempts, lifecycle FROM recovery_episode WHERE doc_id = ?', docId),
    ).toEqual([{ attempts: 1, lifecycle: 'completed' }]);
  } finally {
    fault.close();
  }
});

for (const transition of ['save', 'recreated-new', 'recreated-same'] as const) {
  test.each([
    { refuseFresh: false, existingFailure: false },
    { refuseFresh: true, existingFailure: false },
    { refuseFresh: false, existingFailure: true },
  ])(
    `publication ${transition} charges fresh work after settling the published original with refusal=$refuseFresh and existingFailure=$existingFailure`,
    async ({ refuseFresh, existingFailure }) => {
      const docId = `${prefix}-publication`;
      const relPath = `${docId}.md`;
      const target = join(folder, relPath);
      const base = '# Publication\n\nBase content.\n';
      const incoming = `Remote line.\n${base}`;
      const outside = transition === 'recreated-same' ? incoming : `${incoming}External save.\n`;
      const origin = transition === 'save' ? 'publication-save' : 'publication-recreated';
      let armed = false;
      let changed = false;
      let recreated = false;
      let originalId: string | null = null;
      let freshStarts = 0;
      let pushes = 0;
      let failures = 0;
      const priorOutcome = existingFailure ? 'failed' : 'succeeded';
      const displaced = Promise.withResolvers<void>();
      const beforeFreshPush = () => {
        expect(
          inspect('SELECT operation_id, outcome FROM recovery_operation WHERE doc_id = ?', docId),
        ).toContainEqual({ operation_id: originalId, outcome: priorOutcome });
        expect(
          inspect(
            'SELECT origin FROM recovery_operation WHERE doc_id = ? AND completed_at IS NULL',
            docId,
          ),
        ).toEqual([{ origin }]);
      };
      const nativePush = GuardedDocConnection.prototype.transactSource;
      const push = vi
        .spyOn(GuardedDocConnection.prototype, 'transactSource')
        .mockImplementation(function (this: GuardedDocConnection, mutator) {
          if (armed && this.docName === docId) {
            beforeFreshPush();
            pushes++;
          }
          return nativePush.call(this, mutator);
        });
      const nativePublish = daemonFsAdapter.publish;
      if (nativePublish === undefined) throw new Error('Missing production publication seam');
      const publish = vi.spyOn(daemonFsAdapter, 'publish').mockImplementation(async (from, to) => {
        if (armed && !changed && to === target) {
          const rows = inspect(
            'SELECT operation_id, origin FROM recovery_operation WHERE doc_id = ? AND completed_at IS NULL',
            docId,
          );
          expect(rows).toEqual([{ operation_id: expect.any(String), origin: 'server-change' }]);
          const id = rows[0]?.operation_id;
          if (typeof id !== 'string') throw new Error('Missing published original');
          originalId = id;
        }
        await nativePublish(from, to);
        if (!armed || changed || to !== target) return;
        expect(readFileSync(target, 'utf8')).toBe(incoming);
        changed = true;
        if (refuseFresh) {
          const fault = new DatabaseSync(join(stateDir, 'custody.db'));
          try {
            fault.exec(
              "CREATE TRIGGER refuse_descendant BEFORE INSERT ON recovery_operation BEGIN SELECT RAISE(ABORT, 'fresh admission unavailable'); END",
            );
          } finally {
            fault.close();
          }
        }
        if (transition === 'save') writeFileSync(target, outside);
        else unlinkSync(target);
        displaced.resolve();
      });
      const nativeRetire = Materializer.prototype.retirePublication;
      const retire = vi
        .spyOn(Materializer.prototype, 'retirePublication')
        .mockImplementation(async function (this: Materializer, key, accounting) {
          const result = await nativeRetire.call(this, key, accounting);
          if (
            armed &&
            transition !== 'save' &&
            !recreated &&
            key.docId === docId &&
            accounting.destination === null &&
            result === null
          ) {
            expect(inspect('SELECT op_id FROM pending_op WHERE doc_id = ?', docId)).toContainEqual({
              op_id: 'ok:publication-absence:v1',
            });
            writeFileSync(target, outside, { flag: 'wx' });
            recreated = true;
          }
          return result;
        });
      onTestFinished(() => {
        push.mockRestore();
        publish.mockRestore();
        retire.mockRestore();
      });
      await seedCloudDocument(fixtureServer(), docId, base);
      const coordinator = await start({
        watchFolder: false,
        ...(existingFailure ? { retryBackoffMs: [0] } : {}),
        onEvent: (event) => {
          if (
            !existingFailure ||
            failures > 0 ||
            event.kind !== 'doc-stuck' ||
            event.docName !== docId
          )
            return;
          const fault = new DatabaseSync(join(stateDir, 'custody.db'));
          try {
            fault.exec('DROP TRIGGER refuse_first_publication');
            failures++;
          } finally {
            fault.close();
          }
        },
        operationCheckpoint: async (checkpoint, operation) => {
          if (
            operation.docId === docId &&
            operation.origin === origin &&
            checkpoint === 'after-admission'
          ) {
            beforeFreshPush();
            freshStarts++;
          }
        },
      });
      await coordinator.bindExisting(docId, relPath);
      expect(coordinator.documentRecoveryProvider).toEqual({ kind: 'supported' });
      const observer = new DatabaseSync(join(stateDir, 'custody.db'));
      try {
        if (existingFailure)
          observer.exec(
            "CREATE TRIGGER refuse_first_publication BEFORE INSERT ON recovery_version WHEN NEW.reason LIKE 'original-publication:%' BEGIN SELECT RAISE(ABORT, 'first publication capture unavailable'); END",
          );
        if (transition !== 'save')
          observer.exec(
            `CREATE TRIGGER require_recreated_receipt BEFORE DELETE ON pending_op WHEN OLD.doc_id = '${docId}' AND OLD.op_id = 'ok:publication-absence:v1' BEGIN SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM recovery_operation WHERE doc_id = OLD.doc_id AND origin = 'publication-recreated' AND completed_at IS NULL) THEN RAISE(ABORT, 'recreated save has no fresh receipt') END; END`,
          );
        armed = true;
        const written = await agentWriteMdRequest(fixtureServer(), {
          docName: docId,
          markdown: incoming,
          position: 'replace',
        });
        expect(written.ok).toBe(true);
        await written.body?.cancel();
        if (existingFailure) {
          await coordinator.reconcileServerIndex();
          await coordinator.reconcileServerIndex();
        }
        await displaced.promise;
        await coordinator.handleBatch([]);
        await coordinator.settled;
        await coordinator.rescan();
        expect(changed).toBe(true);
        expect(readFileSync(target, 'utf8')).toBe(outside);
        expect(
          inspect('SELECT operation_id, outcome FROM recovery_operation WHERE doc_id = ?', docId),
        ).toContainEqual({ operation_id: originalId, outcome: priorOutcome });
        if (refuseFresh) {
          expect(pushes).toBe(0);
          expect(freshStarts).toBe(0);
          expect(getServerState(fixtureServer(), docId)?.ytext.toString()).toBe(incoming);
          const custody = CustodyStore.open(join(stateDir, 'custody.db'));
          try {
            if (transition === 'save')
              expect(custody.readPublication({ workspaceId: prefix, docId })).not.toBeNull();
            else expect(custody.hasPublicationAbsence({ workspaceId: prefix, docId })).toBe(true);
          } finally {
            custody.close();
          }
          observer.exec('DROP TRIGGER refuse_descendant');
          await coordinator.rescan();
        }
        await pollUntil(
          () => getServerState(fixtureServer(), docId)?.ytext.toString() === outside,
          20_000,
        );
        await coordinator.handleBatch([]);
        for (let pass = 0; pass < 10 && freshStarts === 0; pass++) {
          await coordinator.settled;
          await coordinator.reconcileServerIndex();
        }
        expect(freshStarts).toBe(1);
        expect(pushes).toBe(transition === 'recreated-same' ? 0 : 1);
        expect(
          inspect(
            "SELECT origin, outcome FROM recovery_operation WHERE doc_id = ? AND origin LIKE 'publication-%'",
            docId,
          ),
        ).toEqual([{ origin, outcome: 'succeeded' }]);
        expect(
          inspect(
            "SELECT op_id FROM pending_op WHERE doc_id = ? AND op_id IN ('ok:publication:v1', 'ok:publication-absence:v1')",
            docId,
          ),
        ).toEqual([]);
        expect(coordinator.stuckDocs()).toEqual([]);
        if (existingFailure) {
          expect(failures).toBe(1);
          expect(
            inspect(
              "SELECT attempts, lifecycle FROM recovery_episode WHERE doc_id = ? AND origin = 'original' AND trigger = 'server-change'",
              docId,
            ),
          ).toEqual([
            { attempts: transition === 'recreated-same' ? 2 : 3, lifecycle: 'completed' },
          ]);
        }
        expect(readFileSync(target, 'utf8')).toBe(outside);
        expect(
          inspect('SELECT bytes FROM recovery_version WHERE doc_id = ?', docId).map((row) => {
            if (!(row.bytes instanceof Uint8Array))
              throw new Error('Missing retained publication bytes');
            return new TextDecoder().decode(row.bytes);
          }),
        ).toContain(outside);
      } finally {
        observer.close();
      }
    },
  );
}

test('a lost creation response retains one charged local hold through reopen while unrelated Cloud discovery progresses', async () => {
  const docId = `${prefix}-uncertain`;
  const relPath = `${docId}.md`;
  const content = '# Preserve after lost response\n';
  let creates = 0;
  const config: Partial<SyncCoordinatorConfig> = {
    transport: {
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (
          new URL(input).pathname === '/api/create-page' &&
          String(init?.body).includes(relPath)
        ) {
          creates++;
          expectAdmitted(docId);
          await response.body?.cancel();
          throw new Error('Creation response lost after the real server committed');
        }
        return response;
      },
    },
  };
  let coordinator = await start(config);
  writeFileSync(join(folder, relPath), content);
  await coordinator.handleBatch([
    { kind: 'add', relPath, absPath: join(folder, relPath), content },
  ]);
  expect(creates).toBe(1);
  expect(coordinator.stuckDocs()).toContainEqual(
    expect.objectContaining({
      docName: docId,
      attempts: 1,
      nextRetryAt: null,
      detail: expect.stringContaining('identity'),
    }),
  );
  const renamed = `${prefix}-renamed`;
  const rename = await fetch(`${fixtureServer().baseUrl}/api/rename-path`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ kind: 'file', fromPath: relPath, toPath: `${renamed}.md` }),
  });
  expect(rename.ok).toBe(true);
  await rename.body?.cancel();
  const sibling = `${prefix}-cloud-sibling`;
  await seedCloudDocument(fixtureServer(), sibling, '# Cloud sibling\n');
  for (let reopen = 0; reopen < 2; reopen++) {
    await coordinator.stop();
    coordinator = await start(config);
    await coordinator.reconcileServerIndex();
    expect(creates).toBe(1);
    expect(
      inspect('SELECT attempts, outcome FROM recovery_episode WHERE doc_id = ?', docId),
    ).toEqual([{ attempts: 1, outcome: 'identity-uncertain' }]);
    expect(readFileSync(join(folder, relPath), 'utf8')).toBe(content);
    expect(readFileSync(join(folder, `${sibling}.md`), 'utf8')).toBe('# Cloud sibling\n');
    expect(coordinator.stuckDocs()).toContainEqual(
      expect.objectContaining({ docName: docId, attempts: 1, nextRetryAt: null }),
    );
  }
});
