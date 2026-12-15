import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
import {
  agentWriteMdRequest,
  createPageRequest,
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
  wait,
} from '../../app/tests/integration/test-harness.ts';
import { contentHash } from './content-hash.ts';
import * as docTarget from './doc-target.ts';
import { FAILURE_FIXTURES } from './failure-classes.ts';
import { fileIdOf } from './file-id.ts';
import { fileBirthAt } from './fs-identity.ts';
import {
  cloudDocumentsMatch,
  cloudDocumentText,
  listCloudDocNames,
} from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { SyncCoordinator, type SyncCoordinatorConfig } from './sync-coordinator.ts';
import type { DaemonTransport } from './transport.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

type CountedRoute = '/api/create-page' | '/api/rename-path' | '/api/delete-path';

interface CountingTransport {
  readonly transport: DaemonTransport;
  calls(route: CountedRoute): number;
  reset(): void;
}

function countingTransport(): CountingTransport {
  const counts = new Map<CountedRoute, number>();
  const routes: readonly CountedRoute[] = [
    '/api/create-page',
    '/api/rename-path',
    '/api/delete-path',
  ];
  return {
    transport: {
      fetch: (input, init) => {
        const route = routes.find((candidate) => input.includes(candidate));
        if (route !== undefined) counts.set(route, (counts.get(route) ?? 0) + 1);
        return globalThis.fetch(input, init);
      },
    },
    calls: (route) => counts.get(route) ?? 0,
    reset: () => counts.clear(),
  };
}

const UNWATCHED = { watchFolder: false } as const;

type SettlementRead = docTarget.DocTarget | docTarget.UnadmittedDoc<unknown>;

type WithinReadArgs = Parameters<typeof docTarget.resolveDocTargetWithin>;

describe('local renames pair by identity at production watcher timing', () => {
  let folder: string;
  let stateDir: string;
  const coordinators: SyncCoordinator[] = [];
  const clients: TestClient[] = [];
  const heldReads: { release(): void; restore(): void }[] = [];

  function settlementRead(args: WithinReadArgs, relPath: string): boolean {
    const [boundFolder, readPath, admission] = args;
    return boundFolder === folder && readPath === relPath && admission.ofBytes === undefined;
  }

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-pairing-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-pairing-state-'));
  });

  afterEach(async () => {
    const reads = heldReads.splice(0);
    for (const read of reads) read.release();
    try {
      for (const coordinator of coordinators.splice(0)) await coordinator.stop();
      for (const client of clients.splice(0)) await client.cleanup();
      rmSync(folder, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    } finally {
      for (const read of reads) read.restore();
    }
  });

  const silent = createDaemonLogger('pairing-e2e', { level: 'silent' });

  async function startCoordinator(
    prefix: string,
    transport: DaemonTransport,
    overrides: Pick<
      SyncCoordinatorConfig,
      'failureInjector' | 'initialScanChunk' | 'holdbackMs' | 'watchFolder' | 'logger' | 'onEvent'
    > = {},
  ): Promise<SyncCoordinator> {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${prefix}`,
      stateDir,
      syncTimeoutMs: 15_000,
      logger: silent,
      docFilter: (name) => name.startsWith(prefix),
      reconcileIntervalMs: 600_000,
      inventoryIntervalMs: 600_000,
      transport,
      ...overrides,
    });
    coordinators.push(coordinator);
    await coordinator.initialScanSettled;
    return coordinator;
  }

  function newPrefix(label: string): string {
    return `${label}-${crypto.randomUUID().slice(0, 8)}`;
  }

  async function seedByBatch(
    coordinator: SyncCoordinator,
    relPath: string,
    body: string,
  ): Promise<void> {
    writeFileSync(join(folder, relPath), body, 'utf-8');
    await coordinator.handleBatch([
      { kind: 'add', relPath, absPath: join(folder, relPath), content: body },
    ]);
    await pollUntil(async () => (await serverText(relPath)) === body, 20_000);
  }

  function fileText(relPath: string): string | null {
    try {
      return readFileSync(join(folder, relPath), 'utf-8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function serverText(docName: string): Promise<string | null> {
    return cloudDocumentText(server.baseUrl, docName);
  }

  async function listServerDocs(): Promise<string[]> {
    return listCloudDocNames(server.baseUrl);
  }

  async function seedLocal(relPath: string, body: string): Promise<void> {
    writeFileSync(join(folder, relPath), body, 'utf-8');
    await pollUntil(async () => (await serverText(relPath)) === body, 20_000);
  }

  async function settled(docs: { present: readonly string[]; absent: readonly string[] }) {
    await pollUntil(async () => {
      const listed = await listServerDocs();
      return (
        docs.present.every((doc) => listed.includes(doc)) &&
        docs.absent.every((doc) => !listed.includes(doc))
      );
    }, 20_000);
    await wait(600);
  }

  test('mv a.md b.md renames the cloud document once and creates or deletes nothing', async () => {
    const prefix = newPrefix('mv-file');
    const counting = countingTransport();
    await startCoordinator(prefix, counting.transport);
    const body = '# Moved\n\nthe same bytes under a new name\n';
    await seedLocal(`${prefix}-a.md`, body);
    counting.reset();

    renameSync(join(folder, `${prefix}-a.md`), join(folder, `${prefix}-b.md`));
    await settled({ present: [`${prefix}-b.md`], absent: [`${prefix}-a.md`] });
    await pollUntil(async () => (await serverText(`${prefix}-b.md`)) === body, 20_000);

    expect(counting.calls('/api/rename-path')).toBe(1);
    expect(counting.calls('/api/create-page')).toBe(0);
    expect(counting.calls('/api/delete-path')).toBe(0);
  }, 60_000);

  test('moving a directory renames each document inside it and creates or deletes nothing', async () => {
    const prefix = newPrefix('mv-dir');
    const counting = countingTransport();
    await startCoordinator(prefix, counting.transport);
    const from = `${prefix}-from`;
    const to = `${prefix}-to`;
    const names = ['one', 'two', 'three'];
    mkdirSync(join(folder, from));
    for (const name of names) await seedLocal(`${from}/${name}.md`, `# ${name}\n\nbody\n`);
    counting.reset();

    renameSync(join(folder, from), join(folder, to));
    await settled({
      present: names.map((name) => `${to}/${name}.md`),
      absent: names.map((name) => `${from}/${name}.md`),
    });

    await pollUntil(
      () =>
        cloudDocumentsMatch(
          server.baseUrl,
          names.map((name) => [`${to}/${name}.md`, `# ${name}\n\nbody\n`] as const),
        ),
      20_000,
    );
    expect(counting.calls('/api/rename-path')).toBe(names.length);
    expect(counting.calls('/api/create-page')).toBe(0);
    expect(counting.calls('/api/delete-path')).toBe(0);
  }, 90_000);

  test.each([
    { label: 'in the order the watcher delivers them', unlinksFirst: false },
    { label: 'with every unlink reaching the coordinator first', unlinksFirst: true },
  ])(
    'moving 300 files one by one into an existing directory publishes 300 renames without a review, $label',
    async ({ unlinksFirst }) => {
      const prefix = newPrefix('mv-many');
      const counting = countingTransport();
      const dest = `${prefix}-dest`;
      mkdirSync(join(folder, dest));
      const names = Array.from(
        { length: 300 },
        (_, i) => `${prefix}-${String(i).padStart(3, '0')}`,
      );
      for (const name of names) writeFileSync(join(folder, `${name}.md`), `# ${name}\n`, 'utf-8');
      const coordinator = await startCoordinator(prefix, counting.transport);
      await pollUntil(
        () =>
          cloudDocumentsMatch(
            server.baseUrl,
            names.map((name) => [`${name}.md`, `# ${name}\n`] as const),
          ),
        120_000,
      );
      counting.reset();

      for (const name of names) {
        renameSync(join(folder, `${name}.md`), join(folder, dest, `${name}.md`));
      }
      if (unlinksFirst) {
        await coordinator.handleBatch(
          names.map((name) => ({
            kind: 'unlink' as const,
            relPath: `${name}.md`,
            absPath: join(folder, `${name}.md`),
          })),
        );
        expect(counting.calls('/api/delete-path')).toBe(0);
      }
      for (const name of names)
        await pollUntil(
          async () => (await serverText(`${dest}/${name}.md`)) === `# ${name}\n`,
          20_000,
        );
      const listed = new Set(await listServerDocs());
      expect(
        names.every((name) => !listed.has(`${name}.md`) && listed.has(`${dest}/${name}.md`)),
      ).toBe(true);
      expect(coordinator.safetyStatus().holds.map((hold) => hold.kind)).not.toContain(
        'bulk-review-required',
      );
      expect(counting.calls('/api/rename-path')).toBe(names.length);
      expect(counting.calls('/api/create-page')).toBe(0);
      expect(counting.calls('/api/delete-path')).toBe(0);
    },
    600_000,
  );

  test.each([
    { label: 'unchanged', edit: null },
    {
      label: 'edited after the move',
      edit: '# Early unlink\n\nedited at its new name, so a new size\n',
    },
  ])(
    'an unlink that reaches the coordinator before its add still pairs as a rename ($label)',
    async ({ edit }) => {
      const prefix = newPrefix('unlink-first');
      const counting = countingTransport();
      const coordinator = await startCoordinator(prefix, counting.transport);
      const body = '# Early unlink\n\nthe add is still on its way\n';
      await seedLocal(`${prefix}-a.md`, body);
      counting.reset();

      renameSync(join(folder, `${prefix}-a.md`), join(folder, `${prefix}-b.md`));
      if (edit !== null) writeFileSync(join(folder, `${prefix}-b.md`), edit, 'utf-8');
      await coordinator.handleBatch([
        { kind: 'unlink', relPath: `${prefix}-a.md`, absPath: join(folder, `${prefix}-a.md`) },
      ]);

      expect(counting.calls('/api/rename-path')).toBe(1);
      expect(counting.calls('/api/delete-path')).toBe(0);
      await settled({ present: [`${prefix}-b.md`], absent: [`${prefix}-a.md`] });
      await pollUntil(async () => (await serverText(`${prefix}-b.md`)) === (edit ?? body), 20_000);
      expect(counting.calls('/api/rename-path')).toBe(1);
      expect(counting.calls('/api/create-page')).toBe(0);
      expect(counting.calls('/api/delete-path')).toBe(0);
    },
    60_000,
  );

  test.each([
    { label: 'unchanged during upload settlement', edit: false, moveDuringRead: true },
    { label: 'edited during upload settlement', edit: true, moveDuringRead: true },
    { label: 'edited after upload settlement', edit: true, moveDuringRead: false },
  ])(
    'an unlink-first move preserves its document ($label)',
    async ({ edit, moveDuringRead }) => {
      const prefix = newPrefix('unlink-settlement');
      const from = `${prefix}-a.md`;
      const to = `${prefix}-b.md`;
      const body = '# Early unlink\n\nthe add is still on its way\n';
      const movedBody = edit ? '# Early unlink\n\nedited at its new name, so a new size\n' : body;
      const counting = countingTransport();
      let pushed = false;
      const coordinator = await startCoordinator(prefix, counting.transport, {
        onEvent: (event) => {
          if (event.kind === 'pushed' && event.relPath === from) pushed = true;
        },
      });
      const entered = Promise.withResolvers<SettlementRead>();
      const release = Promise.withResolvers<void>();
      const read = docTarget.resolveDocTargetWithin;
      let held = false;
      const readSpy = vi
        .spyOn(docTarget, 'resolveDocTargetWithin')
        .mockImplementation(async (...args) => {
          const selected = pushed && !held && settlementRead(args, from);
          if (selected) held = true;
          const result = await read(...args);
          if (selected) {
            entered.resolve(result);
            await release.promise;
          }
          return result;
        });
      heldReads.push({ release: () => release.resolve(), restore: () => readSpy.mockRestore() });
      await seedLocal(from, body);
      const observed = await entered.promise;
      const identity = statSync(join(folder, from), { bigint: true });
      expect(observed).toMatchObject({
        kind: 'found',
        text: body,
        file: { fileIdentity: `${identity.dev}:${identity.ino}` },
      });
      if (!moveDuringRead) {
        release.resolve();
        await coordinator.handleBatch([]);
      }
      counting.reset();

      renameSync(join(folder, from), join(folder, to));
      if (edit) writeFileSync(join(folder, to), movedBody, 'utf-8');
      expect(statSync(join(folder, to), { bigint: true }).ino).toBe(identity.ino);
      release.resolve();
      await coordinator.handleBatch([
        { kind: 'unlink', relPath: from, absPath: join(folder, from) },
      ]);

      expect(counting.calls('/api/rename-path')).toBe(1);
      expect(counting.calls('/api/delete-path')).toBe(0);
      await settled({ present: [`${prefix}-b.md`], absent: [`${prefix}-a.md`] });
      await pollUntil(async () => (await serverText(`${prefix}-b.md`)) === movedBody, 20_000);
      expect(counting.calls('/api/rename-path')).toBe(1);
      expect(counting.calls('/api/create-page')).toBe(0);
      expect(counting.calls('/api/delete-path')).toBe(0);
    },
    60_000,
  );

  test('an unlink-first move preserves its document (edited before upload settlement reads)', async () => {
    const prefix = newPrefix('unlink-before-read');
    const from = `${prefix}-a.md`;
    const to = `${prefix}-b.md`;
    const body = '# Early unlink\n\nthe add is still on its way\n';
    const movedBody = '# Early unlink\n\nedited at its new name, so a new size\n';
    const counting = countingTransport();
    let pushed = false;
    const coordinator = await startCoordinator(prefix, counting.transport, {
      onEvent: (event) => {
        if (event.kind === 'pushed' && event.relPath === from) pushed = true;
      },
    });
    const entered = Promise.withResolvers<void>();
    const allowRead = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<SettlementRead>();
    const release = Promise.withResolvers<void>();
    const read = docTarget.resolveDocTargetWithin;
    let held = false;
    const readSpy = vi
      .spyOn(docTarget, 'resolveDocTargetWithin')
      .mockImplementation(async (...args) => {
        const selected = pushed && !held && settlementRead(args, from);
        if (selected) {
          held = true;
          entered.resolve();
          await allowRead.promise;
        }
        const result = await read(...args);
        if (selected) {
          observed.resolve(result);
          await release.promise;
        }
        return result;
      });
    heldReads.push({
      release: () => {
        allowRead.resolve();
        release.resolve();
      },
      restore: () => readSpy.mockRestore(),
    });
    await seedLocal(from, body);
    await entered.promise;
    const identity = statSync(join(folder, from), { bigint: true });
    counting.reset();

    renameSync(join(folder, from), join(folder, to));
    writeFileSync(join(folder, to), movedBody, 'utf-8');
    expect(statSync(join(folder, to), { bigint: true }).ino).toBe(identity.ino);
    allowRead.resolve();
    expect(await observed.promise).toEqual({ kind: 'absent' });
    release.resolve();
    await coordinator.handleBatch([{ kind: 'unlink', relPath: from, absPath: join(folder, from) }]);

    expect(counting.calls('/api/rename-path')).toBe(1);
    expect(counting.calls('/api/delete-path')).toBe(0);
    await settled({ present: [`${prefix}-b.md`], absent: [`${prefix}-a.md`] });
    await pollUntil(async () => (await serverText(`${prefix}-b.md`)) === movedBody, 20_000);
    expect(counting.calls('/api/rename-path')).toBe(1);
    expect(counting.calls('/api/create-page')).toBe(0);
    expect(counting.calls('/api/delete-path')).toBe(0);
  }, 60_000);

  test('an unlink-first move preserves its document (add and change in one batch, edited before upload settlement reads)', async () => {
    const prefix = newPrefix('unlink-add-change');
    const from = `${prefix}-a.md`;
    const to = `${prefix}-b.md`;
    const body = '# Early unlink\n\nthe add is still on its way\n';
    const movedBody = '# Early unlink\n\nedited at its new name, so a new size\n';
    const counting = countingTransport();
    let pushed = false;
    const coordinator = await startCoordinator(prefix, counting.transport, {
      ...UNWATCHED,
      onEvent: (event) => {
        if (event.kind === 'pushed' && event.relPath === from) pushed = true;
      },
    });
    const entered = Promise.withResolvers<void>();
    const allowRead = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<SettlementRead>();
    const release = Promise.withResolvers<void>();
    const read = docTarget.resolveDocTargetWithin;
    let held = false;
    const readSpy = vi
      .spyOn(docTarget, 'resolveDocTargetWithin')
      .mockImplementation(async (...args) => {
        const selected = pushed && !held && settlementRead(args, from);
        if (selected) {
          held = true;
          entered.resolve();
          await allowRead.promise;
        }
        const result = await read(...args);
        if (selected) {
          observed.resolve(result);
          await release.promise;
        }
        return result;
      });
    heldReads.push({
      release: () => {
        allowRead.resolve();
        release.resolve();
      },
      restore: () => readSpy.mockRestore(),
    });
    const absFrom = join(folder, from);
    writeFileSync(absFrom, body, 'utf-8');
    const seeded = coordinator.handleBatch([
      { kind: 'add', relPath: from, absPath: absFrom, content: body },
      { kind: 'change', relPath: from, absPath: absFrom, content: body },
    ]);
    await entered.promise;
    const identity = statSync(absFrom, { bigint: true });
    counting.reset();

    renameSync(absFrom, join(folder, to));
    writeFileSync(join(folder, to), movedBody, 'utf-8');
    expect(statSync(join(folder, to), { bigint: true }).ino).toBe(identity.ino);
    allowRead.resolve();
    expect(await observed.promise).toEqual({ kind: 'absent' });
    release.resolve();
    await seeded;
    await coordinator.handleBatch([{ kind: 'unlink', relPath: from, absPath: absFrom }]);

    expect(counting.calls('/api/rename-path')).toBe(1);
    expect(counting.calls('/api/delete-path')).toBe(0);
    await settled({ present: [`${prefix}-b.md`], absent: [`${prefix}-a.md`] });
    await pollUntil(async () => (await serverText(`${prefix}-b.md`)) === movedBody, 20_000);
    expect(counting.calls('/api/rename-path')).toBe(1);
    expect(counting.calls('/api/create-page')).toBe(0);
    expect(counting.calls('/api/delete-path')).toBe(0);
  }, 60_000);

  test('an unlink-first move preserves its document (edited replacement after matching observation)', async () => {
    const prefix = newPrefix('unlink-replacement');
    const from = `${prefix}-a.md`;
    const to = `${prefix}-b.md`;
    const body = '# Replacement\n\noriginal bytes\n';
    const replacementBody = '# Replacement\n\nnew bytes at the original name\n';
    const movedBody = '# Replacement\n\nlatest bytes at the new name\n';
    const counting = countingTransport();
    let trackSettlement = false;
    let pushed = false;
    const coordinator = await startCoordinator(prefix, counting.transport, {
      onEvent: (event) => {
        if (trackSettlement && event.kind === 'pushed' && event.relPath === from) pushed = true;
      },
    });
    const entered = Promise.withResolvers<SettlementRead>();
    const release = Promise.withResolvers<void>();
    const read = docTarget.resolveDocTargetWithin;
    let held = false;
    const readSpy = vi
      .spyOn(docTarget, 'resolveDocTargetWithin')
      .mockImplementation(async (...args) => {
        const selected = trackSettlement && pushed && !held && settlementRead(args, from);
        if (selected) held = true;
        const result = await read(...args);
        if (selected) {
          entered.resolve(result);
          await release.promise;
        }
        return result;
      });
    heldReads.push({ release: () => release.resolve(), restore: () => readSpy.mockRestore() });
    await seedLocal(from, body);
    const priorIdentity = statSync(join(folder, from), { bigint: true });

    const staging = join(folder, `${prefix}-replacement.part`);
    writeFileSync(staging, replacementBody, 'utf-8');
    renameSync(staging, join(folder, from));
    const replacementIdentity = statSync(join(folder, from), { bigint: true });
    expect(`${replacementIdentity.dev}:${replacementIdentity.ino}`).not.toBe(
      `${priorIdentity.dev}:${priorIdentity.ino}`,
    );
    trackSettlement = true;
    counting.reset();

    const changePromise = coordinator.handleBatch([
      { kind: 'change', relPath: from, absPath: join(folder, from), content: replacementBody },
    ]);
    const observed = await entered.promise;
    expect(observed).toMatchObject({
      kind: 'found',
      text: replacementBody,
      file: { fileIdentity: `${replacementIdentity.dev}:${replacementIdentity.ino}` },
    });

    renameSync(join(folder, from), join(folder, to));
    writeFileSync(join(folder, to), movedBody, 'utf-8');
    release.resolve();
    await changePromise;
    await coordinator.handleBatch([{ kind: 'unlink', relPath: from, absPath: join(folder, from) }]);

    expect(counting.calls('/api/rename-path')).toBe(1);
    expect(counting.calls('/api/create-page')).toBe(0);
    expect(counting.calls('/api/delete-path')).toBe(0);
    await settled({ present: [`${prefix}-b.md`], absent: [`${prefix}-a.md`] });
    await pollUntil(async () => (await serverText(`${prefix}-b.md`)) === movedBody, 20_000);
  }, 60_000);

  test('an unlink-first move preserves its document (replaced again before upload settlement reads)', async () => {
    const prefix = newPrefix('unlink-rereplaced');
    const from = `${prefix}-a.md`;
    const to = `${prefix}-b.md`;
    const body = '# Replacement\n\noriginal bytes\n';
    const replacementBody = '# Replacement\n\nnew bytes at the original name\n';
    const latestBody = '# Replacement\n\nnewer bytes saved over the replacement, so a new size\n';
    const counting = countingTransport();
    let trackSettlement = false;
    let pushed = false;
    const coordinator = await startCoordinator(prefix, counting.transport, {
      ...UNWATCHED,
      onEvent: (event) => {
        if (trackSettlement && event.kind === 'pushed' && event.relPath === from) pushed = true;
      },
    });
    const entered = Promise.withResolvers<void>();
    const allowRead = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<SettlementRead>();
    const release = Promise.withResolvers<void>();
    const read = docTarget.resolveDocTargetWithin;
    let held = false;
    const readSpy = vi
      .spyOn(docTarget, 'resolveDocTargetWithin')
      .mockImplementation(async (...args) => {
        const selected = trackSettlement && pushed && !held && settlementRead(args, from);
        if (selected) {
          held = true;
          entered.resolve();
          await allowRead.promise;
        }
        const result = await read(...args);
        if (selected) {
          observed.resolve(result);
          await release.promise;
        }
        return result;
      });
    heldReads.push({
      release: () => {
        allowRead.resolve();
        release.resolve();
      },
      restore: () => readSpy.mockRestore(),
    });
    await seedByBatch(coordinator, from, body);
    const priorIdentity = statSync(join(folder, from), { bigint: true });
    const priorLinkDir = mkdtempSync(join(tmpdir(), 'ok-daemon-pairing-prior-'));
    onTestFinished(() => rmSync(priorLinkDir, { recursive: true, force: true }));
    linkSync(join(folder, from), join(priorLinkDir, 'prior'));

    const replaceAtomically = (text: string) => {
      const staging = join(folder, `${prefix}-replacement.part`);
      writeFileSync(staging, text, 'utf-8');
      renameSync(staging, join(folder, from));
      return statSync(join(folder, from), { bigint: true });
    };
    replaceAtomically(replacementBody);
    trackSettlement = true;
    counting.reset();

    const changePromise = coordinator.handleBatch([
      { kind: 'change', relPath: from, absPath: join(folder, from), content: replacementBody },
    ]);
    await entered.promise;
    const latestIdentity = replaceAtomically(latestBody);
    expect(latestIdentity.ino).not.toBe(priorIdentity.ino);
    allowRead.resolve();
    expect(await observed.promise).toMatchObject({
      kind: 'found',
      text: latestBody,
      file: { fileIdentity: `${latestIdentity.dev}:${latestIdentity.ino}` },
    });

    renameSync(join(folder, from), join(folder, to));
    release.resolve();
    await changePromise;
    await coordinator.handleBatch([{ kind: 'unlink', relPath: from, absPath: join(folder, from) }]);

    expect(counting.calls('/api/rename-path')).toBe(1);
    expect(counting.calls('/api/create-page')).toBe(0);
    expect(counting.calls('/api/delete-path')).toBe(0);
    await settled({ present: [`${prefix}-b.md`], absent: [`${prefix}-a.md`] });
    await pollUntil(async () => (await serverText(`${prefix}-b.md`)) === latestBody, 20_000);
  }, 60_000);

  test('a move that lands before a cloud edit reaches disk keeps the cloud edit', async () => {
    const prefix = newPrefix('mv-cloud-edit');
    const counting = countingTransport();
    let heldServerChanges = 0;
    await startCoordinator(prefix, counting.transport, {
      failureInjector: (site, target) => {
        if (site !== 'server-change' || target.docName !== `${prefix}-a.md`) return null;
        heldServerChanges += 1;
        return FAILURE_FIXTURES.internal();
      },
    });
    const body = '# Moved\n\nthe text on disk\n';
    const cloudEdit = '# Moved\n\nthe text a collaborator wrote in the cloud\n';
    await seedLocal(`${prefix}-a.md`, body);
    counting.reset();

    const client = await createTestClient(server.port, `${prefix}-a.md`, {
      skipInvariantWatcher: true,
    });
    clients.push(client);
    client.doc.transact(() => {
      client.ytext.delete(0, client.ytext.length);
      client.ytext.insert(0, cloudEdit);
    });
    await pollUntil(() => heldServerChanges > 0, 20_000);
    expect(fileText(`${prefix}-a.md`)).toBe(body);

    renameSync(join(folder, `${prefix}-a.md`), join(folder, `${prefix}-b.md`));
    await settled({ present: [`${prefix}-b.md`], absent: [`${prefix}-a.md`] });
    await pollUntil(() => fileText(`${prefix}-b.md`) === cloudEdit, 20_000);

    expect(await serverText(`${prefix}-b.md`)).toBe(cloudEdit);
    expect(counting.calls('/api/rename-path')).toBe(1);
    expect(counting.calls('/api/create-page')).toBe(0);
  }, 60_000);

  test('a new directory is rescanned, so a child the watcher never reported still syncs', async () => {
    const prefix = newPrefix('new-dir');
    const counting = countingTransport();
    const coordinator = await startCoordinator(prefix, counting.transport, UNWATCHED);
    const dir = `${prefix}-dir`;
    const body = '# Child\n\nwritten before the watcher looked\n';

    mkdirSync(join(folder, dir));
    writeFileSync(join(folder, dir, 'note.md'), body, 'utf-8');
    await coordinator.handleBatch([{ kind: 'addDir', relPath: dir, absPath: join(folder, dir) }]);

    expect(counting.calls('/api/create-page')).toBe(1);
    await pollUntil(async () => (await serverText(`${dir}/note.md`)) === body, 20_000);
    await wait(600);
    expect(counting.calls('/api/create-page')).toBe(1);
  }, 60_000);

  test('a new directory larger than one chunk is published across several turns and every file reaches the cloud once', async () => {
    const prefix = newPrefix('new-dir-chunks');
    const counting = countingTransport();
    const coordinator = await startCoordinator(prefix, counting.transport, {
      ...UNWATCHED,
      initialScanChunk: 2,
    });
    const dir = `${prefix}-dir`;
    const names = ['a', 'b', 'c', 'd'];

    mkdirSync(join(folder, dir));
    for (const name of names)
      writeFileSync(join(folder, dir, `${name}.md`), `# ${name}\n`, 'utf-8');
    await coordinator.handleBatch([{ kind: 'addDir', relPath: dir, absPath: join(folder, dir) }]);

    expect(counting.calls('/api/create-page')).toBe(names.length);
    await pollUntil(
      () =>
        cloudDocumentsMatch(
          server.baseUrl,
          names.map((name) => [`${dir}/${name}.md`, `# ${name}\n`] as const),
        ),
      20_000,
    );
    await wait(600);
    expect(counting.calls('/api/create-page')).toBe(names.length);
  }, 60_000);

  test('a re-created directory whose file already has a mapping syncs the changed bytes', async () => {
    const prefix = newPrefix('rescan-changed');
    const counting = countingTransport();
    const coordinator = await startCoordinator(prefix, counting.transport, UNWATCHED);
    const dir = `${prefix}-dir`;
    mkdirSync(join(folder, dir));
    await seedByBatch(coordinator, `${dir}/note.md`, '# Note\n\nbefore\n');

    rmSync(join(folder, dir), { recursive: true });
    mkdirSync(join(folder, dir));
    writeFileSync(join(folder, dir, 'note.md'), '# Note\n\nwritten again with more bytes\n');
    await coordinator.handleBatch([{ kind: 'addDir', relPath: dir, absPath: join(folder, dir) }]);

    const rewritten = '# Note\n\nwritten again with more bytes\n';
    await pollUntil(async () => (await serverText(`${dir}/note.md`)) === rewritten, 20_000);
    expect(await serverText(`${dir}/note.md`)).toBe(rewritten);
  }, 60_000);

  test('a copy then remove delivered unlink-first pairs by content, and an unrelated file of the same size is left alone', async () => {
    const prefix = newPrefix('copy-remove');
    const counting = countingTransport();
    const coordinator = await startCoordinator(prefix, counting.transport, UNWATCHED);
    const body = '# Copied\n\nthe bytes survive a copy\n';
    await seedByBatch(coordinator, `${prefix}-a.md`, body);
    counting.reset();

    copyFileSync(join(folder, `${prefix}-a.md`), join(folder, `${prefix}-b.md`));
    writeFileSync(join(folder, `${prefix}-c.md`), body.replace('survive', 'SURVIVE'), 'utf-8');
    rmSync(join(folder, `${prefix}-a.md`));
    await coordinator.handleBatch([
      { kind: 'unlink', relPath: `${prefix}-a.md`, absPath: join(folder, `${prefix}-a.md`) },
    ]);

    expect(counting.calls('/api/rename-path')).toBe(1);
    expect(counting.calls('/api/create-page')).toBe(0);
    expect(counting.calls('/api/delete-path')).toBe(0);
    await pollUntil(async () => (await serverText(`${prefix}-b.md`)) === body, 20_000);
  }, 60_000);

  test('an extension-only rename delivered unlink-first is sent to the Cloud as one rename and deletes nothing', async () => {
    const prefix = newPrefix('mv-mdx');
    const counting = countingTransport();
    const coordinator = await startCoordinator(prefix, counting.transport, UNWATCHED);
    const body = '# Note\n\nthe same page as MDX\n';
    await seedByBatch(coordinator, `${prefix}-note.md`, body);
    counting.reset();

    renameSync(join(folder, `${prefix}-note.md`), join(folder, `${prefix}-note.mdx`));
    await coordinator.handleBatch([
      { kind: 'unlink', relPath: `${prefix}-note.md`, absPath: join(folder, `${prefix}-note.md`) },
    ]);
    expect(coordinator.stuckDocs()).toEqual([]);
    await coordinator.handleBatch([
      {
        kind: 'add',
        relPath: `${prefix}-note.mdx`,
        absPath: join(folder, `${prefix}-note.mdx`),
        content: body,
      },
    ]);

    expect(counting.calls('/api/delete-path')).toBe(0);
    expect(counting.calls('/api/rename-path')).toBe(1);
    expect(counting.calls('/api/create-page')).toBe(0);
    expect(coordinator.stuckDocs()).toEqual([]);
    await settled({ present: [`${prefix}-note.mdx`], absent: [`${prefix}-note.md`] });
    expect(await serverText(`${prefix}-note.mdx`)).toBe(body);
    expect(counting.calls('/api/rename-path')).toBe(1);
  }, 60_000);

  test('a cloud edit reaches a file renamed to another extension at its new path', async () => {
    const prefix = newPrefix('mv-mdx-edit');
    const coordinator = await startCoordinator(prefix, countingTransport().transport, UNWATCHED);
    const body = '# Note\n\nthe same page as MDX\n';
    const cloudEdit = '# Note\n\nthe text a collaborator wrote in the cloud\n';
    await seedByBatch(coordinator, `${prefix}-note.md`, body);

    renameSync(join(folder, `${prefix}-note.md`), join(folder, `${prefix}-note.mdx`));
    await coordinator.handleBatch([
      { kind: 'unlink', relPath: `${prefix}-note.md`, absPath: join(folder, `${prefix}-note.md`) },
    ]);
    await coordinator.handleBatch([
      {
        kind: 'add',
        relPath: `${prefix}-note.mdx`,
        absPath: join(folder, `${prefix}-note.mdx`),
        content: body,
      },
    ]);
    expect(coordinator.stuckDocs()).toEqual([]);
    await settled({ present: [`${prefix}-note.mdx`], absent: [`${prefix}-note.md`] });

    const client = await createTestClient(server.port, `${prefix}-note.mdx`, {
      skipInvariantWatcher: true,
    });
    clients.push(client);
    client.doc.transact(() => {
      client.ytext.delete(0, client.ytext.length);
      client.ytext.insert(0, cloudEdit);
    });
    await pollUntil(() => fileText(`${prefix}-note.mdx`) === cloudEdit, 20_000);
  }, 60_000);

  test('a local create that meets a cloud page of the other extension moves to its conflict copy and the cloud page keeps the name', async () => {
    const prefix = newPrefix('create-mdx');
    const counting = countingTransport();
    const coordinator = await startCoordinator(prefix, counting.transport, UNWATCHED);
    const body = '# Guide\n\nthe same page on both sides\n';
    expect((await createPageRequest(server, { path: `${prefix}-guide.mdx` })).ok).toBe(true);
    expect(
      (
        await agentWriteMdRequest(server, {
          docName: `${prefix}-guide.mdx`,
          markdown: body,
          position: 'replace',
        })
      ).ok,
    ).toBe(true);
    counting.reset();

    writeFileSync(join(folder, `${prefix}-guide.md`), body, 'utf-8');
    await coordinator.handleBatch([
      {
        kind: 'add',
        relPath: `${prefix}-guide.md`,
        absPath: join(folder, `${prefix}-guide.md`),
        content: body,
      },
    ]);

    expect(coordinator.stuckDocs()).toEqual([]);
    expect(counting.calls('/api/create-page')).toBe(1);
    expect((await listServerDocs()).filter((doc) => doc.startsWith(prefix))).toEqual([
      `${prefix}-guide.mdx`,
    ]);
    expect(existsSync(join(folder, `${prefix}-guide.md`))).toBe(false);
    const copies = readdirSync(folder).filter((name) =>
      name.startsWith(`${prefix}-guide.md.sync-conflict-`),
    );
    expect(copies).toHaveLength(1);
    expect(fileText(copies[0] ?? '')).toBe(body);
  }, 60_000);

  function mappingRow(
    workspaceId: string,
    relPath: string,
  ): { readonly fileBirth: string | null; readonly contentHash: string | null } | null {
    const db = new DatabaseSync(join(stateDir, 'custody.db'));
    try {
      const row = db
        .prepare(
          'SELECT file_birth, content_hash FROM doc_mapping WHERE workspace_id = ? AND rel_path = ?',
        )
        .get(workspaceId, relPath);
      if (row === undefined) return null;
      return {
        fileBirth: typeof row.file_birth === 'string' ? row.file_birth : null,
        contentHash: typeof row.content_hash === 'string' ? row.content_hash : null,
      };
    } finally {
      db.close();
    }
  }

  function updateMapping(sql: string, ...params: (string | number | bigint | null)[]): void {
    const db = new DatabaseSync(join(stateDir, 'custody.db'));
    try {
      expect(db.prepare(sql).run(...params).changes).toBe(1);
    } finally {
      db.close();
    }
  }

  function birthOf(relPath: string): string | null {
    const abs = join(folder, relPath);
    return fileBirthAt(abs, fileIdOf(statSync(abs, { bigint: true })));
  }

  function reuseDeletedInode(workspaceId: string, deletedPath: string, newPath: string): void {
    const recorded = mappingRow(workspaceId, deletedPath)?.fileBirth;
    const reused = birthOf(newPath);
    expect(recorded).toEqual(expect.any(String));
    expect(reused).toEqual(expect.any(String));
    expect(reused).not.toBe(recorded);
    updateMapping(
      'UPDATE doc_mapping SET inode = ? WHERE workspace_id = ? AND rel_path = ?',
      statSync(join(folder, newPath)).ino,
      workspaceId,
      deletedPath,
    );
  }

  test.runIf(process.platform === 'linux').each([
    { label: 'the add arrives with the unlink', withAdd: true, fromCloud: false },
    { label: 'only the unlink arrives', withAdd: false, fromCloud: false },
    { label: 'the deleted file was last written from the cloud', withAdd: true, fromCloud: true },
  ])(
    "an unrelated file on a deleted document's reused inode syncs as a new document when $label",
    async ({ withAdd, fromCloud }) => {
      const prefix = newPrefix('inode-reuse');
      const counting = countingTransport();
      const coordinator = await startCoordinator(prefix, counting.transport, UNWATCHED);
      const deleted = `${prefix}-note.md`;
      const created = `${prefix}-unrelated.md`;
      await seedByBatch(coordinator, deleted, '# Note\n\nthe page that gets deleted\n');
      if (fromCloud) {
        const cloudEdit = '# Note\n\nthe text a collaborator wrote in the cloud\n';
        const client = await createTestClient(server.port, `${prefix}-note.md`, {
          skipInvariantWatcher: true,
        });
        clients.push(client);
        client.doc.transact(() => {
          client.ytext.delete(0, client.ytext.length);
          client.ytext.insert(0, cloudEdit);
        });
        await pollUntil(() => fileText(deleted) === cloudEdit, 20_000);
        await pollUntil(() => {
          const row = mappingRow(`ws-${prefix}`, deleted);
          return row?.contentHash === contentHash(cloudEdit) && row.fileBirth === birthOf(deleted);
        }, 20_000);
      }
      counting.reset();

      rmSync(join(folder, deleted));
      const body = '# Unrelated\n\na different page that took the freed inode\n';
      writeFileSync(join(folder, created), body, 'utf-8');
      reuseDeletedInode(`ws-${prefix}`, deleted, created);
      await coordinator.handleBatch([
        { kind: 'unlink', relPath: deleted, absPath: join(folder, deleted) },
        ...(withAdd
          ? [
              {
                kind: 'add' as const,
                relPath: created,
                absPath: join(folder, created),
                content: body,
              },
            ]
          : []),
      ]);

      expect(counting.calls('/api/rename-path')).toBe(0);
      expect(counting.calls('/api/delete-path')).toBe(1);
      if (withAdd) expect(counting.calls('/api/create-page')).toBe(1);
      await settled({
        present: withAdd ? [`${prefix}-unrelated.md`] : [],
        absent: [`${prefix}-note.md`],
      });
    },
    60_000,
  );

  test.runIf(process.platform === 'linux' && process.getuid?.() !== 0)(
    'a document mapped before birth times were recorded gains one without an edit or a read, and an unrelated file on its reused inode then syncs as a new document',
    async () => {
      const prefix = newPrefix('birth-backfill');
      const counting = countingTransport();
      const coordinator = await startCoordinator(prefix, counting.transport, UNWATCHED);
      const deleted = `${prefix}-note.md`;
      const created = `${prefix}-unrelated.md`;
      await seedByBatch(
        coordinator,
        deleted,
        '# Note\n\nmapped before birth times were recorded\n',
      );
      updateMapping(
        'UPDATE doc_mapping SET file_birth = NULL WHERE workspace_id = ? AND rel_path = ?',
        `ws-${prefix}`,
        deleted,
      );
      const birth = birthOf(deleted);
      expect(birth).toEqual(expect.any(String));
      expect(mappingRow(`ws-${prefix}`, deleted)?.fileBirth).toBeNull();

      chmodSync(join(folder, deleted), 0o000);
      try {
        await coordinator.rescan();
        await pollUntil(() => mappingRow(`ws-${prefix}`, deleted)?.fileBirth === birth, 20_000);
      } finally {
        chmodSync(join(folder, deleted), 0o644);
      }
      counting.reset();

      rmSync(join(folder, deleted));
      const body = '# Unrelated\n\na different page that took the freed inode\n';
      writeFileSync(join(folder, created), body, 'utf-8');
      reuseDeletedInode(`ws-${prefix}`, deleted, created);
      await coordinator.handleBatch([
        { kind: 'unlink', relPath: deleted, absPath: join(folder, deleted) },
        { kind: 'add', relPath: created, absPath: join(folder, created), content: body },
      ]);

      expect(counting.calls('/api/rename-path')).toBe(0);
      expect(counting.calls('/api/delete-path')).toBe(1);
      expect(counting.calls('/api/create-page')).toBe(1);
    },
    60_000,
  );

  test.runIf(process.platform === 'linux')(
    'a birth time that fails to record leaves the inventory pass whole, and the next pass records it',
    async () => {
      const prefix = newPrefix('birth-record-fails');
      const note = `${prefix}-note.md`;
      const errors: string[] = [];
      let armed = false;
      let failed = 0;
      const coordinator = await startCoordinator(prefix, countingTransport().transport, {
        ...UNWATCHED,
        onEvent: (event) => {
          if (event.kind === 'error') errors.push(event.message);
        },
        failureInjector: (site, target) => {
          if (!armed || site !== 'inventory' || target.relPath !== note || failed > 0) return null;
          failed += 1;
          return FAILURE_FIXTURES.internal();
        },
      });
      await seedByBatch(coordinator, note, '# Note\n\nmapped before birth times were recorded\n');
      updateMapping(
        'UPDATE doc_mapping SET file_birth = NULL WHERE workspace_id = ? AND rel_path = ?',
        `ws-${prefix}`,
        note,
      );
      const birth = birthOf(note);
      expect(birth).toEqual(expect.any(String));
      armed = true;

      await coordinator.rescan();
      await pollUntil(() => failed === 1, 20_000);
      expect(mappingRow(`ws-${prefix}`, note)?.fileBirth).toBeNull();
      expect(errors).toEqual([]);

      await coordinator.rescan();
      await pollUntil(() => mappingRow(`ws-${prefix}`, note)?.fileBirth === birth, 20_000);
      expect(failed).toBe(1);
      expect(errors).toEqual([]);
    },
    60_000,
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a pairing check that cannot list the source directory logs it once per batch and pairs nothing',
    async () => {
      const prefix = newPrefix('undetermined');
      const counting = countingTransport();
      const warnings: string[] = [];
      const coordinator = await startCoordinator(prefix, counting.transport, {
        ...UNWATCHED,
        logger: {
          debug: () => {},
          info: () => {},
          warn: (_obj, msg) => warnings.push(msg ?? ''),
          error: () => {},
        },
      });
      const body = '# Locked\n\nbehind a folder the daemon cannot list\n';
      mkdirSync(join(folder, `${prefix}-locked`));
      await seedByBatch(coordinator, `${prefix}-locked/note.md`, body);
      await seedByBatch(
        coordinator,
        `${prefix}-gone.md`,
        '# Gone\n\nmoved before its add arrived\n',
      );
      counting.reset();

      writeFileSync(join(folder, `${prefix}-copy.md`), body, 'utf-8');
      renameSync(join(folder, `${prefix}-gone.md`), join(folder, `${prefix}-gone-moved.md`));
      chmodSync(join(folder, `${prefix}-locked`), 0o000);
      try {
        await coordinator.handleBatch([
          {
            kind: 'add',
            relPath: `${prefix}-copy.md`,
            absPath: join(folder, `${prefix}-copy.md`),
            content: body,
          },
          {
            kind: 'unlink',
            relPath: `${prefix}-gone.md`,
            absPath: join(folder, `${prefix}-gone.md`),
          },
        ]);
      } finally {
        chmodSync(join(folder, `${prefix}-locked`), 0o755);
      }

      expect(
        warnings.filter((msg) => msg.startsWith('a rename pairing check could not tell')),
      ).toHaveLength(1);
      expect(counting.calls('/api/rename-path')).toBe(1);
      expect(counting.calls('/api/create-page')).toBe(1);
      expect(counting.calls('/api/delete-path')).toBe(0);
      expect(coordinator.stuckDocs()).toEqual([]);
    },
    60_000,
  );
});
