import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  agentWriteMdRequest,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import { isMissingEntry } from './errno.ts';
import { seedCloudDocument, settleFolder } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('a page that takes the name a renamed page started with', () => {
  let folder: string;
  let stateDir: string;
  let running: SyncCoordinator | undefined;
  const silent = createDaemonLogger('renamed-page-key', { level: 'silent' });
  const firstText = '# First page\n';

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-renamed-key-folder-')));
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-renamed-key-state-')));
  });

  afterEach(async () => {
    await running?.stop();
    running = undefined;
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  function names() {
    const prefix = `renamed-key-${crypto.randomUUID().slice(0, 8)}`;
    return { prefix, untitled: `${prefix}-Untitled`, renamed: `${prefix}-d` };
  }

  async function start(prefix: string, bindingIdleMs?: number): Promise<SyncCoordinator> {
    running = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      stateDir,
      workspaceId: `ws-${prefix}`,
      serverUrl: server.baseUrl,
      syncTimeoutMs: 15_000,
      logger: silent,
      docFilter: (name) => name.startsWith(prefix),
      ...(bindingIdleMs !== undefined && { bindingIdleMs, reconcileIntervalMs: 100 }),
    });
    await running.initialScanSettled;
    return running;
  }

  async function stop(): Promise<void> {
    await running?.stop();
    running = undefined;
  }

  async function renameCloud(from: string, to: string): Promise<void> {
    const response = await fetch(`${server.baseUrl}/api/rename-path`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ kind: 'file', fromPath: from, toPath: to }),
    });
    expect(response.ok).toBe(true);
    await response.body?.cancel();
  }

  function fileText(relPath: string): string | null {
    const absPath = join(folder, relPath);
    try {
      return readFileSync(absPath, 'utf8');
    } catch (error) {
      if (isMissingEntry(error)) return null;
      throw error;
    }
  }

  function folderEntries(): string[] {
    return readdirSync(folder).sort();
  }

  function readCustody<T>(read: (custody: CustodyStore) => T): T {
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      return read(custody);
    } finally {
      custody.close();
    }
  }

  function mappedKeys(prefix: string, relPaths: readonly string[]): (string | null)[] {
    return readCustody((custody) =>
      relPaths.map((relPath) => custody.findMappingByPath(`ws-${prefix}`, relPath)?.docId ?? null),
    );
  }

  function baseText(prefix: string, docId: string): string | null {
    return readCustody((custody) => {
      const base = custody.readBase({ workspaceId: `ws-${prefix}`, docId });
      return base === null ? null : new TextDecoder().decode(base.baseBytes);
    });
  }

  async function writeCloud(docName: string, markdown: string): Promise<void> {
    const written = await agentWriteMdRequest(server, { docName, markdown, position: 'replace' });
    expect(written.ok).toBe(true);
    await written.body?.cancel();
  }

  async function renameFirstPage(
    prefix: string,
    untitled: string,
    renamed: string,
    bindingIdleMs?: number,
  ) {
    await seedCloudDocument(server, untitled, firstText);
    const coordinator = await start(prefix, bindingIdleMs);
    await coordinator.reconcileServerIndex();
    expect(fileText(`${untitled}.md`)).toBe(firstText);
    await renameCloud(untitled, renamed);
    await coordinator.reconcileServerIndex();
    expect(fileText(`${renamed}.md`)).toBe(firstText);
    expect(fileText(`${untitled}.md`)).toBeNull();
    return coordinator;
  }

  test('a new cloud page lands as its own file under its own key', async () => {
    const { prefix, untitled, renamed } = names();
    const coordinator = await renameFirstPage(prefix, untitled, renamed, 0);
    await pollUntil(
      () => coordinator.residentBindingCount === 0,
      20_000,
      100,
      'the renamed page binding goes idle',
    );
    const secondText = '# Second page\n';
    await seedCloudDocument(server, untitled, secondText);

    const relPath = `${untitled}.md`;
    let lastPollText: string | null | undefined;
    try {
      await coordinator.reconcileServerIndex();
      await pollUntil(
        () => {
          lastPollText = fileText(relPath);
          return lastPollText === secondText;
        },
        20_000,
        100,
        'the new cloud page text lands at the reused path',
      );
      await coordinator.reconcileServerIndex();

      expect(folderEntries()).toEqual([`${renamed}.md`, `${untitled}.md`].sort());
      expect(coordinator.stuckDocs()).toEqual([]);
      expect(fileText(`${untitled}.md`)).toBe(secondText);
      expect(fileText(`${renamed}.md`)).toBe(firstText);
    } catch (error) {
      try {
        const workspaceId = `ws-${prefix}`;
        const custody = readCustody((store) => ({
          mappedKey: store.findMappingByPath(workspaceId, relPath)?.docId ?? null,
          publications: store
            .listPublications(workspaceId)
            .filter(({ record }) => record.relPath === relPath)
            .map(({ key, record }) => ({ docId: key.docId, phase: record.phase })),
        }));
        process.stderr.write(
          `${JSON.stringify({
            event: 'renamed-page-publication-failure',
            relPath,
            lastPollText,
            assertionActual: error instanceof Error && 'actual' in error ? error.actual : undefined,
            current: {
              settling: coordinator.settlingDetail(),
              safety: coordinator.safety.status,
              entries: folderEntries(),
              diskText: fileText(relPath),
              serverText: getServerState(server, untitled)?.ytext.toString() ?? null,
              ...custody,
            },
          })}\n`,
        );
      } catch (diagnosticError) {
        console.error('Could not read renamed page publication state', diagnosticError);
      }
      throw error;
    }
    await stop();
    const [renamedKey, newcomerKey] = mappedKeys(prefix, [`${renamed}.md`, `${untitled}.md`]);
    expect(renamedKey).not.toBeNull();
    expect(newcomerKey).not.toBeNull();
    expect(newcomerKey).not.toBe(renamedKey);

    const restarted = await start(prefix);
    const editedText = '# Second page\n\nedited in the cloud\n';
    await writeCloud(untitled, editedText);
    await pollUntil(
      async () => {
        await restarted.reconcileServerIndex();
        return fileText(`${untitled}.md`) === editedText;
      },
      20_000,
      100,
      'the cloud edit to the new page lands after a restart',
    );
    expect(fileText(`${renamed}.md`)).toBe(firstText);
    expect(restarted.stuckDocs()).toEqual([]);
    await stop();
    expect(mappedKeys(prefix, [`${renamed}.md`, `${untitled}.md`])).toEqual([
      renamedKey,
      newcomerKey,
    ]);
  }, 60_000);

  test('a new local file mints its page under its own key', async () => {
    const { prefix, untitled, renamed } = names();
    await renameFirstPage(prefix, untitled, renamed);
    const localText = '# Local page\n';

    writeFileSync(join(folder, `${untitled}.md`), localText, 'utf-8');
    await pollUntil(
      () =>
        getServerState(server, untitled)?.ytext.toString() === localText ||
        fileText(`${untitled}.md`) === null,
      20_000,
      100,
      'the local file reaches the cloud or leaves its path',
    );
    if (running === undefined) throw new Error('Fixture coordinator is not running');
    await settleFolder(running);

    expect(folderEntries()).toEqual([`${renamed}.md`, `${untitled}.md`].sort());
    expect(running?.stuckDocs()).toEqual([]);
    expect(getServerState(server, untitled)?.ytext.toString()).toBe(localText);
    expect(getServerState(server, renamed)?.ytext.toString()).toBe(firstText);
    expect(fileText(`${renamed}.md`)).toBe(firstText);
    await stop();
    const [renamedKey, newcomerKey] = mappedKeys(prefix, [`${renamed}.md`, `${untitled}.md`]);
    expect(renamedKey).not.toBeNull();
    expect(newcomerKey).not.toBeNull();
    expect(newcomerKey).not.toBe(renamedKey);
  }, 60_000);

  test('a new cloud page lands while the renamed page stays connected', async () => {
    const { prefix, untitled, renamed } = names();
    const coordinator = await renameFirstPage(prefix, untitled, renamed);
    expect(coordinator.residentBindingCount).toBeGreaterThan(0);
    const secondText = '# Second page\n';
    await seedCloudDocument(server, untitled, secondText);

    await coordinator.reconcileServerIndex();

    expect(folderEntries()).toEqual([`${renamed}.md`, `${untitled}.md`].sort());
    expect(coordinator.stuckDocs()).toEqual([]);
    expect(fileText(`${untitled}.md`)).toBe(secondText);
    expect(fileText(`${renamed}.md`)).toBe(firstText);
    await stop();
    const [renamedKey, newcomerKey] = mappedKeys(prefix, [`${renamed}.md`, `${untitled}.md`]);
    expect(renamedKey).not.toBeNull();
    expect(newcomerKey).not.toBeNull();
    expect(newcomerKey).not.toBe(renamedKey);
  }, 60_000);

  test('repairing the new page leaves the renamed page custody and binding alone', async () => {
    const { prefix, untitled, renamed } = names();
    const coordinator = await renameFirstPage(prefix, untitled, renamed);
    const secondText = '# Second page\n';
    await seedCloudDocument(server, untitled, secondText);
    await coordinator.reconcileServerIndex();
    expect(fileText(`${untitled}.md`)).toBe(secondText);
    const [renamedKey] = mappedKeys(prefix, [`${renamed}.md`]);
    if (renamedKey === null) throw new Error('Fixture renamed page has no custody mapping');

    expect(await coordinator.repairDoc(untitled)).toEqual({ ok: true });

    expect(mappedKeys(prefix, [`${renamed}.md`])).toEqual([renamedKey]);
    expect(baseText(prefix, renamedKey)).toBe(firstText);
    expect(fileText(`${renamed}.md`)).toBe(firstText);
    expect(fileText(`${untitled}.md`)).toBe(secondText);
    expect(coordinator.stuckDocs()).toEqual([]);
    const renamedEdit = '# First page\n\nedited after the repair\n';
    await writeCloud(renamed, renamedEdit);
    await pollUntil(
      () => fileText(`${renamed}.md`) === renamedEdit,
      10_000,
      100,
      'the renamed page binding delivers a cloud edit without a reconcile pass',
    );
    await stop();
    const [renamedAfter, newcomerAfter] = mappedKeys(prefix, [`${renamed}.md`, `${untitled}.md`]);
    expect(renamedAfter).toBe(renamedKey);
    expect(newcomerAfter).not.toBeNull();
    expect(newcomerAfter).not.toBe(renamedKey);
  }, 60_000);

  test('two new cloud pages in one pass never share a key', async () => {
    const { prefix, untitled, renamed } = names();
    const coordinator = await renameFirstPage(prefix, untitled, renamed);
    const suffixed = `${untitled}~2`;
    const secondText = '# Second page\n';
    const thirdText = '# Third page\n';
    await seedCloudDocument(server, untitled, secondText);
    await seedCloudDocument(server, suffixed, thirdText);

    await coordinator.reconcileServerIndex();

    expect(folderEntries()).toEqual([`${renamed}.md`, `${suffixed}.md`, `${untitled}.md`].sort());
    expect(coordinator.stuckDocs()).toEqual([]);
    expect(fileText(`${untitled}.md`)).toBe(secondText);
    expect(fileText(`${suffixed}.md`)).toBe(thirdText);
    expect(fileText(`${renamed}.md`)).toBe(firstText);
    await stop();
    const keys = mappedKeys(prefix, [`${renamed}.md`, `${untitled}.md`, `${suffixed}.md`]);
    expect(keys).not.toContain(null);
    expect(new Set(keys).size).toBe(3);
  }, 60_000);
});
