import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  awaitFileWatcherIndexed,
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
  wait,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import { DocNotFoundError } from './doc-connection.ts';
import * as docTargets from './doc-target.ts';
import { isMissingEntry } from './errno.ts';
import type { DaemonEvent } from './events.ts';
import { DocConflictError, type FailureInjector } from './failure-classes.ts';
import { type ReadRefusal, WRITE_TARGET_REFUSED } from './folder-escape.ts';
import {
  cloudDocumentText,
  leavePushUnconfirmed,
  listCloudDocNames,
} from './harness-fixture.test-helper.ts';
import { createDaemonLogger, type DaemonLogger } from './logger.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

const documentOpens = vi.hoisted(() => [] as string[]);

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const open = ((path: Parameters<typeof actual.open>[0], ...rest: unknown[]) => {
    documentOpens.push(String(path));
    return (actual.open as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof actual.open;
  return { ...actual, open, default: { ...actual, open } };
});

const CANNOT_DENY_WRITE = process.platform === 'win32' || process.getuid?.() === 0;

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('server-originated writes stay inside the bound folder', () => {
  let folder: string;
  let outside: string;
  let stateDir: string;
  const coordinators: SyncCoordinator[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-symcontain-folder-')));
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-symcontain-outside-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-symcontain-state-'));
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    for (const dir of [folder, outside, stateDir]) rmSync(dir, { recursive: true, force: true });
  });

  const silent = createDaemonLogger('symlink-containment-e2e', { level: 'silent' });

  async function seedServerDoc(docName: string, body: string): Promise<void> {
    mkdirSync(join(server.contentDir, docName, '..'), { recursive: true });
    writeFileSync(join(server.contentDir, `${docName}.md`), body, 'utf-8');
    await awaitFileWatcherIndexed(server, docName);
  }

  function fileText(relPath: string): string | null {
    try {
      return readFileSync(join(folder, relPath), 'utf-8');
    } catch {
      return null;
    }
  }

  async function startCoordinator(
    prefix: string,
    logger: DaemonLogger = silent,
    events: DaemonEvent[] = [],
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
      reconcileIntervalMs: 300,
      logger,
      docFilter: (name) => name.startsWith(prefix),
      onEvent: (event) => events.push(event),
    });
    coordinators.push(coordinator);
    return coordinator;
  }

  function refusalNotices(prefix: string): string[] {
    const custody = CustodyStore.open(join(realpathSync(stateDir), 'custody.db'));
    try {
      return custody
        .readNotices(`ws-${prefix}`)
        .filter((row) => row.reason === WRITE_TARGET_REFUSED)
        .map((row) => row.doc ?? '');
    } finally {
      custody.close();
    }
  }

  const pathRefused = (coordinator: SyncCoordinator, docName: string) =>
    coordinator.stuckDocs().some((doc) => doc.docName === docName && doc.reason === 'path-refused');

  function refusedRowFor(coordinator: SyncCoordinator, docName: string, refusal: ReadRefusal) {
    expect(coordinator.stuckDocs().filter((doc) => doc.docName === docName)).toHaveLength(1);
    const row = coordinator.stuckDocs().find((doc) => doc.docName === docName);
    expect(row).toMatchObject({ reason: 'path-refused', owner: 'user' });
    expect(row?.detail).toContain(refusal);
  }

  test('a cloud doc under a symlinked directory writes nothing outside the folder', async () => {
    const prefix = `symcontain-${crypto.randomUUID().slice(0, 8)}`;
    symlinkSync(outside, join(folder, `${prefix}-vault`));
    await seedServerDoc(`${prefix}-vault/note`, '# Cloud\n\npayload\n');
    const anchorBody = '# Anchor\n\nordinary\n';
    await seedServerDoc(`${prefix}-anchor`, anchorBody);

    await startCoordinator(prefix);
    await pollUntil(() => fileText(`${prefix}-anchor.md`) === anchorBody, 45_000);
    await pollUntil(() => refusalNotices(prefix).length > 0, 45_000);

    expect(readdirSync(outside)).toEqual([]);
    expect(refusalNotices(prefix)).toContain(`${prefix}-vault/note`);
  }, 180_000);

  test('a cloud doc landing on an escaping symlink leaves the link and its target alone', async () => {
    const prefix = `symlink1-${crypto.randomUUID().slice(0, 8)}`;
    const vaultNote = join(outside, 'vault-note.md');
    writeFileSync(vaultNote, '# Vault\n\nuser content outside\n', 'utf-8');
    symlinkSync(vaultNote, join(folder, `${prefix}-note.md`));
    await seedServerDoc(`${prefix}-note`, '# Cloud\n\nfrom the cloud\n');

    const coordinator = await startCoordinator(prefix);
    await pollUntil(() => pathRefused(coordinator, `${prefix}-note`), 45_000);

    refusedRowFor(coordinator, `${prefix}-note`, 'symlink-escape');
    expect(lstatSync(join(folder, `${prefix}-note.md`)).isSymbolicLink()).toBe(true);
    expect(readFileSync(vaultNote, 'utf-8')).toBe('# Vault\n\nuser content outside\n');
  }, 180_000);

  test('a cloud doc landing on an in-folder alias is refused, keeping the link', async () => {
    const prefix = `symlink2-${crypto.randomUUID().slice(0, 8)}`;
    const realBody = '# Real\n\nold body\n';
    writeFileSync(join(folder, `${prefix}-real.md`), realBody, 'utf-8');
    symlinkSync(join(folder, `${prefix}-real.md`), join(folder, `${prefix}-alias.md`));
    await seedServerDoc(`${prefix}-alias`, '# Alias\n\nfrom the cloud\n');

    const coordinator = await startCoordinator(prefix);
    await pollUntil(() => pathRefused(coordinator, `${prefix}-alias`), 45_000);

    refusedRowFor(coordinator, `${prefix}-alias`, 'symlink-alias');
    expect(lstatSync(join(folder, `${prefix}-alias.md`)).isSymbolicLink()).toBe(true);
    expect(fileText(`${prefix}-real.md`)).toBe(realBody);
  }, 180_000);

  test('a path the guard cannot resolve skips one doc without stalling the tick', async () => {
    const prefix = `symcycle-${crypto.randomUUID().slice(0, 8)}`;
    const loop = join(folder, `${prefix}-aaa-loop.md`);
    symlinkSync(loop, loop);
    await seedServerDoc(`${prefix}-aaa-loop`, '# Loop\n\nunreachable\n');
    const anchorBody = '# Anchor\n\nordinary\n';
    await seedServerDoc(`${prefix}-zzz-anchor`, anchorBody);

    const coordinator = await startCoordinator(prefix);
    await pollUntil(() => fileText(`${prefix}-zzz-anchor.md`) === anchorBody, 45_000);

    refusedRowFor(coordinator, `${prefix}-aaa-loop`, 'symlink-cycle');
    expect(lstatSync(loop).isSymbolicLink()).toBe(true);
  }, 180_000);

  test('a server RENAME whose destination leaves the folder is refused', async () => {
    const prefix = `symrename-${crypto.randomUUID().slice(0, 8)}`;
    const body = '# Moving\n\ncarried across the rename\n';
    const from = `${prefix}-src`;
    await seedServerDoc(from, body);
    symlinkSync(outside, join(folder, `${prefix}-vault`));

    const coordinator = await startCoordinator(prefix);
    await coordinator.bindExisting(from, `${from}.md`);
    await pollUntil(() => fileText(`${from}.md`) === body, 45_000);

    const res = await fetch(`${server.baseUrl}/api/rename-path`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ kind: 'file', fromPath: from, toPath: `${prefix}-vault/moved` }),
    });
    expect(res.ok).toBe(true);

    await pollUntil(() => refusalNotices(prefix).length > 0, 45_000);
    expect(readdirSync(outside)).toEqual([]);
    expect(fileText(`${from}.md`)).toBe(body);
  }, 180_000);

  test('a directory in a document path skips that doc without stalling the tick', async () => {
    const prefix = `symdir-${crypto.randomUUID().slice(0, 8)}`;
    mkdirSync(join(folder, `${prefix}-aaa-dir.md`), { recursive: true });
    await seedServerDoc(`${prefix}-aaa-dir`, '# Dir\n\nunwritable\n');
    const anchorBody = '# Anchor\n\nordinary\n';
    await seedServerDoc(`${prefix}-zzz-anchor`, anchorBody);

    const coordinator = await startCoordinator(prefix);
    await pollUntil(() => fileText(`${prefix}-zzz-anchor.md`) === anchorBody, 45_000);

    refusedRowFor(coordinator, `${prefix}-aaa-dir`, 'not-a-file');
  }, 180_000);
});

describe('document reads stay inside the bound folder', () => {
  const PAUSED_MS = 600_000;
  const TICKS = 5;
  let folder: string;
  let outside: string;
  let stateDir: string;
  let createPages: string[];
  const coordinators: SyncCoordinator[] = [];
  const clients: TestClient[] = [];
  const silent = createDaemonLogger('symlink-read-e2e', { level: 'silent' });

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-symread-folder-')));
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-symread-outside-')));
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-symread-state-')));
    createPages = [];
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    for (const client of clients.splice(0)) await client.cleanup();
    for (const dir of [folder, outside, stateDir]) rmSync(dir, { recursive: true, force: true });
  });

  interface ReadRig {
    readonly failureInjector?: FailureInjector;
    readonly holdbackMs?: number;
    readonly initialScanChunk?: number;
    readonly inventoryIntervalMs?: number;
    readonly logger?: DaemonLogger;
    readonly maxResidentBindings?: number;
    readonly onCreatePage?: (body: string) => void;
    readonly onFetch?: (url: string) => void;
  }

  async function start(prefix: string, rig: ReadRig = {}): Promise<SyncCoordinator> {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${prefix}`,
      stateDir,
      ...(rig.holdbackMs === undefined ? { watchFolder: false } : { holdbackMs: rig.holdbackMs }),
      syncTimeoutMs: 15_000,
      reconcileIntervalMs: PAUSED_MS,
      inventoryIntervalMs: rig.inventoryIntervalMs ?? PAUSED_MS,
      logger: rig.logger ?? silent,
      docFilter: (name) => name.startsWith(prefix),
      transport: {
        fetch: (input, init) => {
          rig.onFetch?.(input);
          if (input.includes('/api/create-page')) {
            const body = String(init?.body);
            createPages.push(body);
            rig.onCreatePage?.(body);
          }
          return globalThis.fetch(input, init);
        },
      },
      ...(rig.failureInjector !== undefined && { failureInjector: rig.failureInjector }),
      ...(rig.initialScanChunk !== undefined && { initialScanChunk: rig.initialScanChunk }),
      ...(rig.maxResidentBindings !== undefined && {
        maxResidentBindings: rig.maxResidentBindings,
      }),
    });
    coordinators.push(coordinator);
    await coordinator.initialScanSettled;
    return coordinator;
  }

  async function stop(coordinator: SyncCoordinator): Promise<void> {
    coordinators.splice(coordinators.indexOf(coordinator), 1);
    await coordinator.stop();
  }

  async function seedServerDoc(docName: string, body: string): Promise<void> {
    mkdirSync(join(server.contentDir, docName, '..'), { recursive: true });
    writeFileSync(join(server.contentDir, `${docName}.md`), body, 'utf-8');
    await awaitFileWatcherIndexed(server, docName);
  }

  function fileText(relPath: string): string | null {
    try {
      return readFileSync(join(folder, relPath), 'utf-8');
    } catch {
      return null;
    }
  }

  function serverText(docName: string): Promise<string | null> {
    return cloudDocumentText(server.baseUrl, docName);
  }

  async function cloudText(docName: string): Promise<string | null> {
    return cloudDocumentText(server.baseUrl, docName);
  }

  async function cloudDocNames(prefix: string): Promise<string[]> {
    return (await listCloudDocNames(server.baseUrl)).filter((name) => name.startsWith(prefix));
  }

  async function cloudDocsCarrying(prefix: string, marker: string): Promise<string[]> {
    const carrying: string[] = [];
    for (const name of await cloudDocNames(prefix)) {
      const live = (await serverText(name)) ?? '';
      const stored = (await cloudText(name)) ?? '';
      if (live.includes(marker) || stored.includes(marker)) carrying.push(name);
    }
    return carrying;
  }

  function filesCarrying(root: string, marker: string): string[] {
    const carrying: string[] = [];
    const visit = (dir: string): void => {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        const abs = join(dir, entry);
        const stats = lstatSync(abs, { throwIfNoEntry: false });
        if (stats === undefined) continue;
        if (stats.isDirectory()) visit(abs);
        else if (stats.isFile() && textIfPresent(abs)?.includes(marker) === true) {
          carrying.push(abs);
        }
      }
    };
    visit(root);
    return carrying;
  }

  function textIfPresent(path: string): string | null {
    try {
      return readFileSync(path, 'utf-8');
    } catch (err) {
      if (isMissingEntry(err)) return null;
      throw err;
    }
  }

  async function syncDoc(coordinator: SyncCoordinator, docName: string, body: string) {
    await seedServerDoc(docName, body);
    await coordinator.bindExisting(docName, `${docName}.md`);
    await pollUntil(() => fileText(`${docName}.md`) === body, 30_000);
    await pollUntil(async () => (await cloudDocNames(docName)).includes(docName), 30_000);
  }

  function outsideSecret(relPath: string): { path: string; body: string; marker: string } {
    const marker = `outside-bytes-${crypto.randomUUID()}`;
    const path = join(outside, relPath);
    mkdirSync(join(path, '..'), { recursive: true });
    const body = `# Secret\n\n${marker}\n`;
    writeFileSync(path, body, 'utf-8');
    return { path, body, marker };
  }

  function replaceWithLink(relPath: string, target: string): void {
    rmSync(join(folder, relPath), { recursive: true, force: true });
    symlinkSync(target, join(folder, relPath));
  }

  async function insertCloudBlock(docName: string, block: string): Promise<void> {
    const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
    clients.push(client);
    client.doc.transact(() => {
      client.ytext.insert(client.ytext.length, block);
    });
    await pollUntil(async () => (await serverText(docName))?.includes(block) === true, 30_000);
  }

  async function expectNoOutsideBytes(
    coordinator: SyncCoordinator,
    prefix: string,
    marker: string,
  ): Promise<void> {
    for (let tick = 0; tick < TICKS; tick++) {
      await coordinator.reconcileServerIndex();
      expect(await cloudDocsCarrying(prefix, marker)).toEqual([]);
    }
    await wait(300);
    expect(await cloudDocsCarrying(prefix, marker)).toEqual([]);
    expect(filesCarrying(server.contentDir, marker)).toEqual([]);
    expect(createPages.filter((body) => body.includes(marker))).toEqual([]);
  }

  function opensOf(relPath: string): number {
    const abs = join(folder, relPath);
    return documentOpens.filter((path) => path === abs).length;
  }

  function isolatedFailureLog(): {
    logger: DaemonLogger;
    count: (docName: string) => number;
  } {
    const warnings: Array<{ obj: object; msg: string | undefined }> = [];
    return {
      logger: {
        debug: () => {},
        info: () => {},
        warn: (obj, msg) => warnings.push({ obj, msg }),
        error: () => {},
      },
      count: (docName) =>
        warnings.filter(
          ({ obj, msg }) =>
            msg === 'a sync operation failed and was isolated to its document' &&
            (obj as { docName?: unknown }).docName === docName,
        ).length,
    };
  }

  function expectRefusedRow(
    coordinator: SyncCoordinator,
    docName: string,
    refusal: ReadRefusal,
  ): void {
    const row = coordinator.stuckDocs().find((doc) => doc.docName === docName);
    expect(row).toMatchObject({ reason: 'path-refused', owner: 'user', nextRetryAt: null });
    expect(row?.detail).toContain(refusal);
  }

  test.skipIf(process.platform === 'win32')(
    'a FIFO named like a document is not read by the watcher and does not stall the edit beside it',
    async () => {
      const prefix = `symread-fifo-${crypto.randomUUID().slice(0, 8)}`;
      const note = `${prefix}-note`;
      const pipe = join(folder, `${prefix}-pipe.md`);
      const body = '# Note\n\nwritten beside a FIFO\n';
      await start(prefix, { holdbackMs: 25 });
      try {
        execFileSync('mkfifo', [pipe]);
        writeFileSync(join(folder, `${note}.md`), body, 'utf-8');
        await pollUntil(async () => (await cloudText(note)) === body, 30_000);
        expect(await cloudDocNames(prefix)).toEqual([note]);
      } finally {
        try {
          closeSync(openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK));
        } catch {}
      }
    },
    180_000,
  );

  test('a synced document replaced by a link to an outside file while stopped is refused, and neither a cloud edit nor Retry reads it', async () => {
    const prefix = `symread-file-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-note`;
    const cloudBody = '# Cloud\n\nfrom the cloud\n';
    const first = await start(prefix);
    await syncDoc(first, docName, cloudBody);
    await stop(first);

    const opensBeforeRefusal = opensOf(`${docName}.md`);
    const secret = outsideSecret('secret.md');
    replaceWithLink(`${docName}.md`, secret.path);
    const sibling = `${prefix}-sibling`;
    const siblingBody = '# Sibling\n\nHealthy local bytes.\n';
    writeFileSync(join(folder, `${sibling}.md`), siblingBody);

    const failures = isolatedFailureLog();
    const second = await start(prefix, { logger: failures.logger });
    await expectNoOutsideBytes(second, prefix, secret.marker);
    expectRefusedRow(second, docName, 'symlink-escape');
    expect(second.safetyStatus().holds).toEqual([]);
    await pollUntil(async () => (await cloudText(sibling)) === siblingBody, 30_000);
    expect(await cloudText(docName)).toBe(cloudBody);
    const persisted = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      expect(persisted.findMappingByPath(`ws-${prefix}`, `${docName}.md`)).not.toBeNull();
    } finally {
      persisted.close();
    }
    expect(opensOf(`${docName}.md`)).toBe(opensBeforeRefusal);

    await insertCloudBlock(docName, '\nadded by a collaborator\n');
    await expectNoOutsideBytes(second, prefix, secret.marker);
    expect(await second.retryDoc(docName)).toMatchObject({ ok: false, reason: 'path-refused' });
    await expectNoOutsideBytes(second, prefix, secret.marker);

    expectRefusedRow(second, docName, 'symlink-escape');
    expect(failures.count(docName)).toBe(1);
    expect(lstatSync(join(folder, `${docName}.md`)).isSymbolicLink()).toBe(true);
    expect(readFileSync(secret.path, 'utf-8')).toBe(secret.body);
    expect(createPages.filter((body) => body.includes(docName))).toEqual([]);
  }, 180_000);

  test('an unknown per-file admission error still holds the whole classification instead of publishing its sibling', async () => {
    const prefix = `symread-unknown-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-note`;
    const relPath = `${docName}.md`;
    const body = '# Original\n\nRetained cloud bytes.\n';
    const first = await start(prefix);
    await syncDoc(first, docName, body);
    await stop(first);
    renameSync(join(folder, relPath), join(outside, 'saved-original.md'));
    writeFileSync(join(folder, relPath), body);
    const locate = docTargets.locateDocTarget;
    const failure = new Error('unclassified admission failure');
    const spy = vi
      .spyOn(docTargets, 'locateDocTarget')
      .mockImplementation(async (...args) =>
        args[1] === relPath ? { kind: 'undetermined', cause: failure } : locate(...args),
      );
    try {
      const sibling = `${prefix}-sibling`;
      writeFileSync(join(folder, `${sibling}.md`), '# Healthy\n');
      const second = await start(prefix);
      expect(await cloudText(docName)).toBe(body);
      expect(fileText(relPath)).toBe(body);
      expect(second.safetyStatus().holds).toMatchObject([
        {
          kind: 'state-repair-needed',
          detail: { cause: 'classification-failed', scan: 'folder-observation' },
        },
      ]);
      expect(await cloudDocNames(sibling)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  }, 180_000);

  test('Retry on a refused link whose target has since gone keeps the row and the cloud document', async () => {
    const prefix = `symread-gone-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-note`;
    const cloudBody = '# Cloud\n\nfrom the cloud\n';
    const first = await start(prefix);
    await syncDoc(first, docName, cloudBody);
    await stop(first);

    const secret = outsideSecret('gone-secret.md');
    replaceWithLink(`${docName}.md`, secret.path);
    const second = await start(prefix);
    await second.reconcileServerIndex();
    expectRefusedRow(second, docName, 'symlink-escape');

    rmSync(secret.path);
    expect(await second.retryDoc(docName)).toMatchObject({ ok: false, reason: 'path-refused' });
    for (let tick = 0; tick < TICKS; tick++) await second.reconcileServerIndex();

    expectRefusedRow(second, docName, 'symlink-escape');
    expect(await cloudDocNames(prefix)).toEqual([docName]);
    expect(await cloudText(docName)).toBe(cloudBody);
    expect(lstatSync(join(folder, `${docName}.md`)).isSymbolicLink()).toBe(true);
  }, 180_000);

  test.skipIf(CANNOT_DENY_WRITE)(
    'a first bind whose write the folder refuses writes the file once the folder allows it',
    async () => {
      const prefix = `symread-deny-${crypto.randomUUID().slice(0, 8)}`;
      const dir = `${prefix}-dir`;
      const docName = `${dir}/note`;
      const body = '# Cloud\n\nwritten once the folder allows it\n';
      const coordinator = await start(prefix);
      mkdirSync(join(folder, dir));
      await seedServerDoc(docName, body);
      chmodSync(join(folder, dir), 0o555);
      try {
        await expect(coordinator.bindExisting(docName, `${docName}.md`)).rejects.toThrow();
        expect(fileText(`${docName}.md`)).toBeNull();
      } finally {
        chmodSync(join(folder, dir), 0o755);
      }

      await pollUntil(async () => {
        await coordinator.reconcileServerIndex();
        return fileText(`${docName}.md`) === body;
      }, 60_000);

      expect(fileText(`${docName}.md`)).toBe(body);
    },
    180_000,
  );

  test('a bound document whose file becomes a link to an outside file is not read when the cloud changes', async () => {
    const prefix = `symread-live-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-note`;
    const coordinator = await start(prefix);
    await syncDoc(coordinator, docName, '# Cloud\n\nfrom the cloud\n');

    const secret = outsideSecret('live-secret.md');
    replaceWithLink(`${docName}.md`, secret.path);
    await insertCloudBlock(docName, '\nadded by a collaborator\n');
    await pollUntil(() => coordinator.stuckDocs().some((doc) => doc.docName === docName), 30_000);

    await expectNoOutsideBytes(coordinator, prefix, secret.marker);
    expectRefusedRow(coordinator, docName, 'symlink-escape');
    expect(lstatSync(join(folder, `${docName}.md`)).isSymbolicLink()).toBe(true);
    expect(readFileSync(secret.path, 'utf-8')).toBe(secret.body);
  }, 180_000);

  test('a synced document under a directory replaced by a link to an outside directory is refused at restart', async () => {
    const prefix = `symread-dir-${crypto.randomUUID().slice(0, 8)}`;
    const dir = `${prefix}-notes`;
    const docName = `${dir}/note`;
    const first = await start(prefix);
    await syncDoc(first, docName, '# Cloud\n\nfrom the cloud\n');
    await stop(first);

    const secret = outsideSecret('vault/note.md');
    replaceWithLink(dir, join(outside, 'vault'));

    const second = await start(prefix);
    await expectNoOutsideBytes(second, prefix, secret.marker);
    expectRefusedRow(second, docName, 'symlink-escape');
    expect(readFileSync(secret.path, 'utf-8')).toBe(secret.body);
    expect(createPages).toEqual([]);
  }, 180_000);

  test('a file swapped for a link to an outside file after the initial walk is refused when it is read', async () => {
    const prefix = `symread-scan-${crypto.randomUUID().slice(0, 8)}`;
    const first = `${prefix}-aaa`;
    const second = `${prefix}-bbb`;
    const firstBody = '# First\n\nordinary\n';
    writeFileSync(join(folder, `${first}.md`), firstBody, 'utf-8');
    writeFileSync(join(folder, `${second}.md`), '# Second\n\nordinary\n', 'utf-8');
    const secret = outsideSecret('scan-secret.md');
    let swapped = false;

    const coordinator = await start(prefix, {
      initialScanChunk: 1,
      onCreatePage: (body) => {
        if (swapped || !body.includes(first)) return;
        swapped = true;
        replaceWithLink(`${second}.md`, secret.path);
      },
    });

    expect(swapped).toBe(true);
    await pollUntil(async () => (await cloudText(first)) === firstBody, 30_000);
    await expectNoOutsideBytes(coordinator, prefix, secret.marker);
    expectRefusedRow(coordinator, second, 'symlink-escape');
    expect(createPages.filter((body) => body.includes(second))).toEqual([]);
  }, 180_000);

  test('a file swapped for a link to an outside file between the inventory walk and its read is refused', async () => {
    const prefix = `symread-inv-${crypto.randomUUID().slice(0, 8)}`;
    const target = `${prefix}-new`;
    const secret = outsideSecret('inventory-secret.md');
    let swapped = false;
    const coordinator = await start(prefix, {
      inventoryIntervalMs: 0,
      failureInjector: (site, context) => {
        if (site === 'inventory' && context.relPath === `${target}.md` && !swapped) {
          swapped = true;
          replaceWithLink(`${target}.md`, secret.path);
        }
        return null;
      },
    });
    writeFileSync(join(folder, `${target}.md`), '# New\n\nwritten after the start\n', 'utf-8');

    await coordinator.rescan();

    expect(swapped).toBe(true);
    await expectNoOutsideBytes(coordinator, prefix, secret.marker);
    expectRefusedRow(coordinator, target, 'symlink-escape');
    expect(createPages).toEqual([]);
  }, 180_000);

  test('a synced document replaced by a symlink loop is refused as a cycle, answers Retry with a refusal and is not retried', async () => {
    const prefix = `symread-loop-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-note`;
    const cloudBody = '# Cloud\n\nfrom the cloud\n';
    const first = await start(prefix);
    await syncDoc(first, docName, cloudBody);
    await stop(first);

    const loop = join(folder, `${docName}.md`);
    rmSync(loop);
    symlinkSync(loop, loop);

    const second = await start(prefix);
    for (let tick = 0; tick < TICKS; tick++) await second.reconcileServerIndex();
    expectRefusedRow(second, docName, 'symlink-cycle');

    expect(await second.retryDoc(docName)).toMatchObject({ ok: false, reason: 'path-refused' });
    for (let tick = 0; tick < TICKS; tick++) await second.reconcileServerIndex();

    expectRefusedRow(second, docName, 'symlink-cycle');
    expect(await cloudDocNames(prefix)).toEqual([docName]);
    expect(await cloudText(docName)).toBe(cloudBody);
    expect(lstatSync(loop).isSymbolicLink()).toBe(true);
  }, 180_000);

  test('Repair on a document whose file became a link to an outside file answers path-refused and keeps the row', async () => {
    const prefix = `symread-repair-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-note`;
    const cloudBody = '# Cloud\n\nfrom the cloud\n';
    const coordinator = await start(prefix);
    await syncDoc(coordinator, docName, cloudBody);

    const secret = outsideSecret('repair-secret.md');
    replaceWithLink(`${docName}.md`, secret.path);

    expect(await coordinator.repairDoc(docName)).toMatchObject({
      ok: false,
      reason: 'path-refused',
    });
    expectRefusedRow(coordinator, docName, 'symlink-escape');
    await expectNoOutsideBytes(coordinator, prefix, secret.marker);
    expect(filesCarrying(stateDir, secret.marker)).toEqual([]);
    expect(await cloudText(docName)).toBe(cloudBody);
    expect(createPages).toEqual([]);
  }, 180_000);

  test('resolving a conflict whose local file became a link to an outside file is refused instead of reading it', async () => {
    const prefix = `symread-resolve-${crypto.randomUUID().slice(0, 8)}`;
    const coordinator = await start(prefix);
    const mine = `${prefix}-mine`;
    const both = `${prefix}-both`;
    const cloud = `${prefix}-cloud`;
    for (const doc of [mine, both, cloud]) {
      writeFileSync(join(folder, `${doc}.md`), '# Diverged\n\nthe cloud version\n', 'utf-8');
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });
      await pollUntil(async () => (await cloudText(doc)) !== null, 30_000);
      writeFileSync(join(folder, `${doc}.md`), '# Diverged\n\nthe local version\n', 'utf-8');
      expect(await coordinator.repairDoc(doc)).toEqual({ ok: true });
      expect(coordinator.stuckDocs().find((row) => row.docName === doc)).toMatchObject({
        reason: 'conflict',
      });
    }

    const secret = outsideSecret('conflict-secret.md');
    for (const doc of [mine, both, cloud]) replaceWithLink(`${doc}.md`, secret.path);

    expect((await coordinator.conflictContent(mine))?.ours).not.toContain(secret.marker);
    expect(await coordinator.resolveDoc(mine, { strategy: 'mine' })).toMatchObject({
      ok: false,
      reason: 'path-refused',
    });
    expect(await coordinator.resolveDoc(both, { strategy: 'both' })).toMatchObject({
      ok: false,
      reason: 'path-refused',
    });
    expect(await coordinator.resolveDoc(cloud, { strategy: 'cloud' })).toMatchObject({
      ok: false,
      reason: 'path-refused',
    });

    for (const doc of [mine, both, cloud])
      expect(coordinator.stuckDocs().find((row) => row.docName === doc)).toMatchObject({
        reason: 'conflict',
        owner: 'user',
      });
    await expectNoOutsideBytes(coordinator, prefix, secret.marker);
    expect(filesCarrying(stateDir, secret.marker)).toEqual([]);
    expect(readdirSync(folder).filter((name) => name.includes('.sync-conflict-'))).toEqual([]);
    expect(createPages.filter((body) => body.includes(secret.marker))).toEqual([]);
  }, 180_000);

  test('a stranded document replaced by a link to an outside file while stopped is refused by the heal pass', async () => {
    const prefix = `symread-heal-${crypto.randomUUID().slice(0, 8)}`;
    const anchor = `${prefix}-aaa`;
    const docName = `${prefix}-bbb`;
    const first = await start(prefix, { maxResidentBindings: 1 });
    await syncDoc(first, anchor, '# Anchor\n');
    await syncDoc(first, docName, '# Cloud\n\nfrom the cloud\n');
    await stop(first);

    const secret = outsideSecret('heal-secret.md');
    replaceWithLink(`${docName}.md`, secret.path);

    const second = await start(prefix, { maxResidentBindings: 1 });
    await expectNoOutsideBytes(second, prefix, secret.marker);
    expectRefusedRow(second, docName, 'symlink-escape');
    expect(readFileSync(secret.path, 'utf-8')).toBe(secret.body);
  }, 180_000);

  test('a stranded document swapped for a link while the heal pass fetches its cloud copy is refused on that pass', async () => {
    const prefix = `symread-healrace-${crypto.randomUUID().slice(0, 8)}`;
    const anchor = `${prefix}-aaa`;
    const docName = `${prefix}-bbb`;
    const first = await start(prefix, { maxResidentBindings: 1 });
    await syncDoc(first, anchor, '# Anchor\n');
    await syncDoc(first, docName, '# Cloud\n\nfrom the cloud\n');
    await stop(first);

    const secret = outsideSecret('heal-race-secret.md');
    let swapped = false;
    const second = await start(prefix, {
      maxResidentBindings: 1,
      onFetch: (url) => {
        if (
          swapped ||
          !url.includes(`/documents/content?${new URLSearchParams({ path: `${docName}.md` })}`)
        ) {
          return;
        }
        swapped = true;
        replaceWithLink(`${docName}.md`, secret.path);
      },
    });

    await second.reconcileServerIndex();
    expect(swapped).toBe(true);
    expectRefusedRow(second, docName, 'symlink-escape');
    await expectNoOutsideBytes(second, prefix, secret.marker);
  }, 180_000);

  test('a document with an unconfirmed push whose cloud copy is gone at restart is not read through a link that appears during the bind', async () => {
    const prefix = `symread-gone-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-note`;
    const first = await start(prefix);
    await syncDoc(first, docName, '# Cloud\n\nfrom the cloud\n');
    await stop(first);
    leavePushUnconfirmed(stateDir, `ws-${prefix}`, `${docName}.md`);

    const secret = outsideSecret('gone-secret.md');
    let swapped = false;
    const second = await start(prefix, {
      failureInjector: (site, context) => {
        if (swapped || site !== 'recover-bind' || context.docName !== docName) return null;
        swapped = true;
        replaceWithLink(`${docName}.md`, secret.path);
        return new DocNotFoundError(docName, server.baseUrl);
      },
    });

    expect(swapped).toBe(true);
    expectRefusedRow(second, docName, 'symlink-escape');
    expect(await second.conflictContent(docName)).toBeNull();
    await expectNoOutsideBytes(second, prefix, secret.marker);
  }, 180_000);

  test('recovery of an unconfirmed push refuses at its reconcile read when a link is swapped in during the bind', async () => {
    const prefix = `symread-bindswap-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-note`;
    const first = await start(prefix);
    await syncDoc(first, docName, '# Cloud\n\nfrom the cloud\n');
    await stop(first);
    leavePushUnconfirmed(stateDir, `ws-${prefix}`, `${docName}.md`);

    const secret = outsideSecret('bind-swap-secret.md');
    let swapped = false;
    const second = await start(prefix, {
      failureInjector: (site, context) => {
        if (swapped || site !== 'recover-bind' || context.docName !== docName) return null;
        swapped = true;
        replaceWithLink(`${docName}.md`, secret.path);
        return null;
      },
    });

    expect(swapped).toBe(true);
    expectRefusedRow(second, docName, 'symlink-escape');
    await expectNoOutsideBytes(second, prefix, secret.marker);
  }, 180_000);

  test.each(['mine', 'cloud', 'both'] as const)(
    'resolving with %s when no conflict sides were recorded refuses at the strategy read of a link out',
    async (strategy) => {
      const prefix = `symread-strategy-${strategy}-${crypto.randomUUID().slice(0, 8)}`;
      const docName = `${prefix}-note`;
      const coordinator = await start(prefix, {
        failureInjector: (site, context) =>
          site === 'batch-op' && context.docName === docName
            ? new DocConflictError('forced before any sides were recorded')
            : null,
      });
      await syncDoc(coordinator, docName, '# Cloud\n\nfrom the cloud\n');
      const edited = '# Local\n\nedited on disk\n';
      writeFileSync(join(folder, `${docName}.md`), edited, 'utf-8');
      await coordinator.handleBatch([
        {
          kind: 'change',
          relPath: `${docName}.md`,
          absPath: join(folder, `${docName}.md`),
          content: edited,
        },
      ]);
      expect(coordinator.stuckDocs().find((doc) => doc.docName === docName)).toMatchObject({
        reason: 'conflict',
      });
      expect(await coordinator.conflictContent(docName)).toBeNull();

      const secret = outsideSecret(`${strategy}-secret.md`);
      replaceWithLink(`${docName}.md`, secret.path);

      expect(await coordinator.resolveDoc(docName, { strategy })).toMatchObject({
        ok: false,
        reason: 'path-refused',
      });
      expectRefusedRow(coordinator, docName, 'symlink-escape');
      await expectNoOutsideBytes(coordinator, prefix, secret.marker);
      expect(filesCarrying(stateDir, secret.marker)).toEqual([]);
      expect(filesCarrying(folder, secret.marker)).toEqual([]);
    },
    180_000,
  );

  test('a path-refused row ends once the file is restored inside the folder, byte for byte', async () => {
    const prefix = `symread-restore-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-note`;
    const cloudBody = '# Cloud\n\nfrom the cloud\n';
    const first = await start(prefix);
    await syncDoc(first, docName, cloudBody);
    await stop(first);

    const parked = join(outside, 'parked.md');
    renameSync(join(folder, `${docName}.md`), parked);
    const secret = outsideSecret('restore-secret.md');
    symlinkSync(secret.path, join(folder, `${docName}.md`));

    const second = await start(prefix, { inventoryIntervalMs: 0 });
    await second.reconcileServerIndex();
    expectRefusedRow(second, docName, 'symlink-escape');

    rmSync(join(folder, `${docName}.md`));
    renameSync(parked, join(folder, `${docName}.md`));
    await second.rescan();

    expect(second.stuckDocs().filter((doc) => doc.docName === docName)).toEqual([]);
    expect(await cloudText(docName)).toBe(cloudBody);
    expect(fileText(`${docName}.md`)).toBe(cloudBody);
  }, 180_000);

  test('a bound document the inventory pass refused leaves its row once the same file is back', async () => {
    const prefix = `symread-back-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-note`;
    const relPath = `${docName}.md`;
    const cloudBody = '# Cloud\n\nfrom the cloud\n';
    const parked = join(outside, 'parked.md');
    const secret = outsideSecret('back-secret.md');
    let swapOnRead = false;
    const coordinator = await start(prefix, {
      failureInjector: (site, context) => {
        if (site === 'inventory' && context.relPath === relPath && swapOnRead) {
          swapOnRead = false;
          renameSync(join(folder, relPath), parked);
          symlinkSync(secret.path, join(folder, relPath));
        }
        return null;
      },
    });
    await syncDoc(coordinator, docName, cloudBody);
    const settled = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    utimesSync(join(folder, relPath), settled, settled);
    await coordinator.rescan();

    const touched = new Date(settled.getTime() + 30_000);
    utimesSync(join(folder, relPath), touched, touched);
    swapOnRead = true;
    await coordinator.rescan();
    expectRefusedRow(coordinator, docName, 'symlink-escape');

    unlinkSync(join(folder, relPath));
    renameSync(parked, join(folder, relPath));
    utimesSync(join(folder, relPath), settled, settled);
    await coordinator.rescan();

    expect(coordinator.stuckDocs().filter((doc) => doc.docName === docName)).toEqual([]);
    expect(fileText(relPath)).toBe(cloudBody);
    expect(await cloudText(docName)).toBe(cloudBody);
    expect(filesCarrying(server.contentDir, secret.marker)).toEqual([]);
  }, 180_000);

  test('a stranded document under a directory replaced by a symlink loop is refused as a cycle by the heal pass', async () => {
    const prefix = `symread-healloop-${crypto.randomUUID().slice(0, 8)}`;
    const anchor = `${prefix}-aaa`;
    const dir = `${prefix}-bbb`;
    const docName = `${dir}/note`;
    const first = await start(prefix, { maxResidentBindings: 1 });
    await syncDoc(first, anchor, '# Anchor\n');
    await syncDoc(first, docName, '# Cloud\n\nfrom the cloud\n');
    await stop(first);

    rmSync(join(folder, dir), { recursive: true, force: true });
    symlinkSync(join(folder, dir), join(folder, dir));

    const second = await start(prefix, { maxResidentBindings: 1 });
    for (let tick = 0; tick < TICKS; tick++) await second.reconcileServerIndex();

    expectRefusedRow(second, docName, 'symlink-cycle');
    expect(lstatSync(join(folder, dir)).isSymbolicLink()).toBe(true);
    expect(await cloudText(docName)).toBe('# Cloud\n\nfrom the cloud\n');
  }, 180_000);

  test('a stranded document the cloud has not changed is not read again by the heal pass', async () => {
    const prefix = `symread-healread-${crypto.randomUUID().slice(0, 8)}`;
    const anchor = `${prefix}-aaa`;
    const docName = `${prefix}-bbb`;
    const first = await start(prefix, { maxResidentBindings: 1 });
    await syncDoc(first, anchor, '# Anchor\n');
    await syncDoc(first, docName, '# Cloud\n\nfrom the cloud\n');
    await stop(first);

    const second = await start(prefix, { maxResidentBindings: 1 });
    await second.reconcileServerIndex();
    documentOpens.length = 0;
    for (let tick = 0; tick < TICKS; tick++) await second.reconcileServerIndex();

    expect(opensOf(`${docName}.md`)).toBe(0);
    expect(second.stuckDocs()).toEqual([]);
  }, 180_000);

  test('Repair on an unchanged document reads it once', async () => {
    const prefix = `symread-repread-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-note`;
    const coordinator = await start(prefix);
    await syncDoc(coordinator, docName, '# Cloud\n\nfrom the cloud\n');

    documentOpens.length = 0;
    expect(await coordinator.repairDoc(docName)).toEqual({ ok: true });
    expect(opensOf(`${docName}.md`)).toBe(1);
  }, 180_000);
});
