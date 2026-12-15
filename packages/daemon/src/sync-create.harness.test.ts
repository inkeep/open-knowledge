import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_DOCUMENT_MAX_BYTES } from '@inkeep/openknowledge-core';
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
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import * as docTargets from './doc-target.ts';
import type { DaemonEvent } from './events.ts';
import { createDaemonLogger } from './logger.ts';
import { StuckRegistry } from './stuck-registry.ts';
import { SyncCoordinator, type SyncCoordinatorConfig } from './sync-coordinator.ts';
import type { DaemonTransport } from './transport.ts';
import { sentUploadTarget } from './upload-create-contract.test-helper.ts';

const UPLOAD_CREATE_PATH = /\/v1\/brains\/[^/]+\/uploads$/;

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const RESERVED_NAME_PROBLEM = {
  type: 'urn:openknowledge:error:reserved-doc-name',
  title: 'Reserved document name.',
  status: 400,
};

describe('the create lane against the real server', () => {
  let folder: string;
  let stateDir: string;
  const coordinators: SyncCoordinator[] = [];
  const silent = createDaemonLogger('create-lane-e2e', { level: 'silent' });

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-create-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-create-state-'));
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  interface Rig {
    readonly coordinator: SyncCoordinator;
    readonly createPages: string[];
    readonly uploadCreates: string[];
    readonly events: DaemonEvent[];
    inventoryTicks(): number;
  }

  async function startRig(
    prefix: string,
    fetch: DaemonTransport['fetch'],
    overrides: Partial<SyncCoordinatorConfig> = {},
  ): Promise<Rig> {
    const createPages: string[] = [];
    const uploadCreates: string[] = [];
    const events: DaemonEvent[] = [];
    let inventoryTicks = 0;
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${prefix}`,
      stateDir,
      syncTimeoutMs: 15_000,
      reconcileIntervalMs: 100,
      inventoryIntervalMs: 100,
      retryBackoffMs: [100],
      logger: silent,
      docFilter: (name) => name.startsWith(prefix),
      onEvent: (event) => events.push(event),
      failureInjector: (site, context) => {
        if (site === 'inventory' && context.relPath === null) inventoryTicks += 1;
        return null;
      },
      transport: {
        fetch: (input, init) => {
          if (input.includes('/api/create-page')) {
            createPages.push((JSON.parse(String(init?.body)) as { path: string }).path);
          }
          if (UPLOAD_CREATE_PATH.test(new URL(input).pathname) && init?.method === 'POST') {
            const target = sentUploadTarget(String(init.body));
            if (target.kind !== 'replace') uploadCreates.push(target.name);
          }
          return fetch(input, init);
        },
      },
      ...overrides,
    });
    coordinators.push(coordinator);
    return {
      coordinator,
      createPages,
      uploadCreates,
      events,
      inventoryTicks: () => inventoryTicks,
    };
  }

  function rejecting(relPath: string): DaemonTransport['fetch'] {
    return (input, init) => {
      if (
        input.includes('/api/create-page') &&
        (JSON.parse(String(init?.body)) as { path: string }).path === relPath
      ) {
        return Promise.resolve(
          new Response(JSON.stringify(RESERVED_NAME_PROBLEM), {
            status: 400,
            headers: { 'content-type': 'application/problem+json' },
          }),
        );
      }
      return globalThis.fetch(input, init);
    };
  }

  async function awaitInventoryTicks(rig: Rig, count: number): Promise<void> {
    const from = rig.inventoryTicks();
    await pollUntil(() => rig.inventoryTicks() >= from + count, 20_000);
  }

  function serverText(docName: string): string | null {
    return getServerState(server, docName)?.ytext.toString() ?? null;
  }

  async function cloudHas(docName: string): Promise<boolean> {
    const response = await globalThis.fetch(
      `${server.baseUrl}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${docName}.md` })}`,
      { headers: { 'openknowledge-connection-type': 'cli' } },
    );
    await response.body?.cancel();
    return response.ok;
  }

  test('a create the cloud rejects is sent once and no inventory tick re-sends it until the file changes (PRD-8887)', async () => {
    const prefix = `rejected-${crypto.randomUUID().slice(0, 8)}`;
    const relPath = `${prefix}-template.md`;
    const rig = await startRig(prefix, rejecting(relPath));
    await rig.coordinator.initialScanSettled;
    const sent = () => rig.createPages.filter((path) => path === relPath).length;

    writeFileSync(join(folder, relPath), '# Template\n', 'utf-8');
    await pollUntil(() => rig.coordinator.stuckDocs().length > 0, 20_000);
    await awaitInventoryTicks(rig, 5);

    expect(sent()).toBe(1);
    expect(rig.coordinator.stuckDocs()).toEqual([
      expect.objectContaining({
        relPath,
        reason: 'cloud-rejected',
        owner: 'user',
        attempts: 1,
        nextRetryAt: null,
      }),
    ]);

    writeFileSync(join(folder, relPath), '# Template\n\nedited\n', 'utf-8');
    await pollUntil(() => sent() === 2, 20_000);
    await awaitInventoryTicks(rig, 5);

    expect(sent()).toBe(2);
    expect(rig.coordinator.stuckDocs()).toEqual([
      expect.objectContaining({ relPath, reason: 'cloud-rejected', owner: 'user' }),
    ]);
  }, 60_000);

  test('a rejected create stops needing attention once its file leaves the folder', async () => {
    const prefix = `vanished-${crypto.randomUUID().slice(0, 8)}`;
    const relPath = `${prefix}-template.md`;
    const rig = await startRig(prefix, rejecting(relPath));
    await rig.coordinator.initialScanSettled;

    writeFileSync(join(folder, relPath), '# Template\n', 'utf-8');
    await pollUntil(() => rig.coordinator.stuckDocs().length > 0, 20_000);
    unlinkSync(join(folder, relPath));
    await pollUntil(() => rig.coordinator.stuckDocs().length === 0, 20_000);

    expect(rig.coordinator.history()).toEqual([
      expect.objectContaining({ relPath, reason: 'cloud-rejected', outcome: 'local' }),
    ]);
    expect(rig.createPages.filter((path) => path === relPath)).toHaveLength(1);
  }, 60_000);

  test('a bound page that grows past the page line stays a page, keeps its cloud text and lists the page line', async () => {
    const prefix = `grown-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-doc`;
    const relPath = `${docName}.md`;
    const rig = await startRig(prefix, globalThis.fetch);
    await rig.coordinator.initialScanSettled;

    writeFileSync(join(folder, relPath), '# Small\n', 'utf-8');
    await pollUntil(() => serverText(docName) === '# Small\n', 20_000);
    const grown = `# Grown\n${'x'.repeat(600 * 1024)}\n`;
    writeFileSync(join(folder, relPath), grown, 'utf-8');
    await pollUntil(
      () =>
        rig.coordinator
          .stuckDocs()
          .some((row) => row.relPath === relPath && row.reason === 'page-too-large'),
      30_000,
    );

    expect(serverText(docName)).toBe('# Small\n');
    expect(rig.uploadCreates).not.toContain(relPath);
    expect(rig.coordinator.stuckDocs().filter((row) => row.relPath === relPath)).toMatchObject([
      { reason: 'page-too-large', owner: 'user', limitBytes: 512 * 1024 },
    ]);
  }, 60_000);

  test('syncing a fresh folder creates no .openknowledge folder in it', async () => {
    const prefix = `no-dot-folder-${crypto.randomUUID().slice(0, 8)}`;
    const relPath = `${prefix}-doc.md`;
    const rig = await startRig(prefix, globalThis.fetch);
    await rig.coordinator.initialScanSettled;

    writeFileSync(join(folder, relPath), '# Notes\n', 'utf-8');
    await pollUntil(() => rig.createPages.includes(relPath), 20_000);
    await awaitInventoryTicks(rig, 3);

    expect(existsSync(join(folder, '.openknowledge'))).toBe(false);
  }, 60_000);

  test('an oversized new Markdown file creates no page, goes to the file lane and needs no attention', async () => {
    const prefix = `oversized-${crypto.randomUUID().slice(0, 8)}`;
    const relPath = `${prefix}-doc.md`;
    const rig = await startRig(prefix, globalThis.fetch);
    await rig.coordinator.initialScanSettled;

    writeFileSync(join(folder, relPath), 'x'.repeat(CLOUD_DOCUMENT_MAX_BYTES + 1), 'utf-8');
    await pollUntil(() => rig.uploadCreates.includes(relPath), 20_000);
    await awaitInventoryTicks(rig, 3);

    expect(rig.createPages).toEqual([]);
    expect(rig.coordinator.stuckDocs()).toEqual([]);
    expect(rig.coordinator.history()).toEqual([]);
  }, 60_000);

  test('Retry sends a rejected create exactly once more and leaves it with the user', async () => {
    const prefix = `retried-${crypto.randomUUID().slice(0, 8)}`;
    const relPath = `${prefix}-template.md`;
    writeFileSync(join(folder, relPath), '# Template\n', 'utf-8');
    const rig = await startRig(prefix, rejecting(relPath));
    await rig.coordinator.initialScanSettled;
    const sent = () => rig.createPages.filter((path) => path === relPath).length;

    await pollUntil(() => rig.coordinator.stuckDocs().length > 0, 20_000);
    await rig.coordinator.rescan();
    await rig.coordinator.settled;
    expect(sent()).toBe(1);
    await rig.coordinator.settled;

    expect(await rig.coordinator.retryDoc(`${prefix}-template`)).toEqual({ ok: true });
    await awaitInventoryTicks(rig, 5);

    expect(sent()).toBe(2);
    expect(rig.coordinator.stuckDocs()).toEqual([
      expect.objectContaining({ relPath, reason: 'cloud-rejected', owner: 'user', attempts: 1 }),
    ]);
  }, 60_000);

  test('Retry keeps waiting when a local change lands the moment the previous changes settle', async () => {
    const prefix = `resettled-${crypto.randomUUID().slice(0, 8)}`;
    const relPath = `${prefix}-template.md`;
    const absPath = join(folder, relPath);
    const rig = await startRig(prefix, rejecting(relPath));
    await rig.coordinator.initialScanSettled;
    const sent = () => rig.createPages.filter((path) => path === relPath).length;

    writeFileSync(absPath, '# Template\n', 'utf-8');
    await pollUntil(() => rig.coordinator.stuckDocs().length > 0, 20_000);
    await rig.coordinator.settled;
    expect(sent()).toBe(1);

    const touch = () =>
      rig.coordinator.handleBatch([{ kind: 'change', relPath, absPath, content: '# Template\n' }]);
    void touch();
    expect(rig.coordinator.safety.phase).toBe('settling');
    let reentered = false;
    void rig.coordinator.settled.then(() => {
      void touch();
      reentered = rig.coordinator.safety.phase === 'settling';
    });

    expect(await rig.coordinator.retryDoc(`${prefix}-template`)).toEqual({ ok: true });
    expect(reentered).toBe(true);
    await awaitInventoryTicks(rig, 5);
    expect(sent()).toBe(2);
    expect(rig.coordinator.stuckDocs()).toEqual([
      expect.objectContaining({ relPath, reason: 'cloud-rejected', owner: 'user', attempts: 1 }),
    ]);
  }, 60_000);

  test('Retry keeps waiting when a local change starts settling while the retry admits the page', async () => {
    const prefix = `admitting-${crypto.randomUUID().slice(0, 8)}`;
    const relPath = `${prefix}-template.md`;
    const absPath = join(folder, relPath);
    const rig = await startRig(prefix, rejecting(relPath));
    await rig.coordinator.initialScanSettled;
    const sent = () => rig.createPages.filter((path) => path === relPath).length;

    writeFileSync(absPath, '# Template\n', 'utf-8');
    await pollUntil(() => rig.coordinator.stuckDocs().length > 0, 20_000);
    await rig.coordinator.settled;
    expect(sent()).toBe(1);

    const locate = docTargets.locateDocTarget;
    let touchedWhileAdmitting = false;
    let armed = true;
    const spy = vi.spyOn(docTargets, 'locateDocTarget').mockImplementation((...args) => {
      if (armed && args[1] === relPath) {
        armed = false;
        void rig.coordinator.handleBatch([
          { kind: 'change', relPath, absPath, content: '# Template\n' },
        ]);
        touchedWhileAdmitting = rig.coordinator.safety.phase === 'settling';
      }
      return locate(...args);
    });
    onTestFinished(() => spy.mockRestore());

    expect(await rig.coordinator.retryDoc(`${prefix}-template`)).toEqual({ ok: true });
    expect(touchedWhileAdmitting).toBe(true);
    await awaitInventoryTicks(rig, 5);
    expect(sent()).toBe(2);
    expect(rig.coordinator.stuckDocs()).toEqual([
      expect.objectContaining({ relPath, reason: 'cloud-rejected', owner: 'user', attempts: 1 }),
    ]);
  }, 60_000);

  test('Retry on a rejected page whose row clears during the settle it waits out finds nothing left to retry', async () => {
    const prefix = `cleared-${crypto.randomUUID().slice(0, 8)}`;
    const relPath = `${prefix}-template.md`;
    const absPath = join(folder, relPath);
    const docName = `${prefix}-template`;
    const rig = await startRig(prefix, rejecting(relPath));
    await rig.coordinator.initialScanSettled;

    writeFileSync(absPath, '# Template\n', 'utf-8');
    await pollUntil(() => rig.coordinator.stuckDocs().length > 0, 20_000);
    await rig.coordinator.settled;

    const lookup = StuckRegistry.prototype.byDocName;
    let settleEnded = false;
    let cleared = false;
    const spy = vi.spyOn(StuckRegistry.prototype, 'byDocName').mockImplementation(function (
      this: StuckRegistry,
      name: string,
    ) {
      const entry = lookup.call(this, name);
      if (!settleEnded || cleared || entry === null || name !== docName) return entry;
      this.clear(entry.docId, 'local');
      cleared = true;
      return null;
    });
    onTestFinished(() => spy.mockRestore());

    void rig.coordinator.handleBatch([
      { kind: 'change', relPath, absPath, content: '# Template\n' },
    ]);
    expect(rig.coordinator.safety.phase).toBe('settling');
    void rig.coordinator.settled.then(() => {
      settleEnded = true;
    });

    expect(await rig.coordinator.retryDoc(docName)).toEqual({ ok: true });
    expect(cleared).toBe(true);
    expect(rig.coordinator.stuckDocs()).toEqual([]);
    expect(rig.createPages.filter((path) => path === relPath)).toHaveLength(1);
  }, 60_000);

  test('Retry waiting on a settle answers that folder sync is stopping as soon as it stops', async () => {
    const prefix = `stopping-${crypto.randomUUID().slice(0, 8)}`;
    const relPath = `${prefix}-template.md`;
    const absPath = join(folder, relPath);
    const rig = await startRig(prefix, rejecting(relPath));
    await rig.coordinator.initialScanSettled;

    writeFileSync(absPath, '# Template\n', 'utf-8');
    await pollUntil(() => rig.coordinator.stuckDocs().length > 0, 20_000);
    await rig.coordinator.settled;

    void rig.coordinator.handleBatch([
      { kind: 'change', relPath, absPath, content: '# Template\n' },
    ]);
    expect(rig.coordinator.safety.phase).toBe('settling');
    const retried = rig.coordinator.retryDoc(`${prefix}-template`);
    const started = Date.now();
    const [answer] = await Promise.all([retried, rig.coordinator.stop()]);

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(answer).toEqual({
      ok: false,
      reason: 'error',
      message: 'Folder sync is stopping, so nothing was changed.',
    });
  }, 60_000);

  test('Retry answers that folder sync is waiting when local changes keep settling past its wait', async () => {
    const prefix = `unsettled-${crypto.randomUUID().slice(0, 8)}`;
    const relPath = `${prefix}-template.md`;
    const absPath = join(folder, relPath);
    const rig = await startRig(prefix, rejecting(relPath));
    await rig.coordinator.initialScanSettled;
    const sent = () => rig.createPages.filter((path) => path === relPath).length;

    writeFileSync(absPath, '# Template\n', 'utf-8');
    await pollUntil(() => rig.coordinator.stuckDocs().length > 0, 20_000);
    await rig.coordinator.settled;
    expect(sent()).toBe(1);

    let answered = false;
    const keepSettling = (): void => {
      if (answered) return;
      void rig.coordinator.handleBatch([
        { kind: 'change', relPath, absPath, content: '# Template\n' },
      ]);
      void rig.coordinator.settled.then(keepSettling);
    };
    keepSettling();
    expect(rig.coordinator.safety.phase).toBe('settling');

    const started = Date.now();
    const answer = await rig.coordinator.retryDoc(`${prefix}-template`);
    answered = true;
    expect(Date.now() - started).toBeGreaterThanOrEqual(10_000);
    expect(answer).toEqual({
      ok: false,
      reason: 'error',
      message: 'Folder sync is waiting for local changes to finish, so nothing was changed.',
    });
    await rig.coordinator.settled;
    expect(sent()).toBe(1);
    expect(rig.coordinator.stuckDocs()).toEqual([
      expect.objectContaining({ relPath, reason: 'cloud-rejected', owner: 'user' }),
    ]);
  }, 60_000);

  test('a saved row for the .openknowledge skills store clears at start and the file is never sent', async () => {
    const prefix = `sidecar-${crypto.randomUUID().slice(0, 8)}`;
    const relPath = `${prefix}/.openknowledge/skills/notes/SKILL.md`;
    mkdirSync(join(folder, `${prefix}/.openknowledge/skills/notes`), { recursive: true });
    writeFileSync(join(folder, relPath), '---\nname: notes\ndescription: Notes\n---\n', 'utf-8');
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    new StuckRegistry({
      custody,
      workspaceId: `ws-${prefix}`,
      emit: () => {},
      reachable: () => true,
    }).mark({
      docId: `${prefix}/.openknowledge/skills/notes/SKILL`,
      relPath,
      reason: 'cloud-rejected',
      owner: 'system',
    });
    custody.close();

    const rig = await startRig(prefix, globalThis.fetch);
    await rig.coordinator.initialScanSettled;
    await awaitInventoryTicks(rig, 5);

    expect(rig.coordinator.stuckDocs()).toEqual([]);
    expect(rig.createPages).toEqual([]);
  }, 60_000);

  test('a first bind that fails after create-page succeeded resumes the upload instead of raising a conflict (PRD-8791)', async () => {
    const prefix = `firstbind-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-note`;
    const relPath = `${docName}.md`;
    const body = '# New page\n\nwritten before the first bind failed\n';
    let created = false;
    let severed = 0;
    const rig = await startRig(prefix, async (input, init) => {
      if (
        created &&
        severed === 0 &&
        input.includes(`/documents/lookup?${new URLSearchParams({ path: relPath })}`)
      ) {
        severed += 1;
        throw new TypeError('fetch failed');
      }
      const response = await globalThis.fetch(input, init);
      if (input.includes('/api/create-page') && response.ok) created = true;
      return response;
    });
    await rig.coordinator.initialScanSettled;

    writeFileSync(join(folder, relPath), body, 'utf-8');
    await pollUntil(() => severed === 1, 20_000);
    await pollUntil(() => serverText(docName) === body, 20_000);
    await pollUntil(() => rig.coordinator.stuckDocs().length === 0, 20_000);

    expect(rig.createPages).toEqual([relPath]);
    expect(readFileSync(join(folder, relPath), 'utf-8')).toBe(body);
    expect(
      rig.events.filter((event) => event.kind === 'doc-stuck' && event.reason === 'conflict'),
    ).toEqual([]);
  }, 60_000);

  test('deleting a new page whose first bind failed removes the empty cloud page instead of orphaning it', async () => {
    const prefix = `orphan-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-note`;
    const relPath = `${docName}.md`;
    let created = false;
    let severing = true;
    let severed = 0;
    const rig = await startRig(prefix, async (input, init) => {
      if (
        created &&
        severing &&
        input.includes(`/documents/lookup?${new URLSearchParams({ path: relPath })}`)
      ) {
        severed += 1;
        throw new TypeError('fetch failed');
      }
      const response = await globalThis.fetch(input, init);
      if (input.includes('/api/create-page') && response.ok) created = true;
      return response;
    });
    await rig.coordinator.initialScanSettled;

    writeFileSync(join(folder, relPath), '# Short-lived page\n', 'utf-8');
    await pollUntil(() => severed > 0 && rig.coordinator.stuckDocs().length > 0, 20_000);
    expect(await cloudHas(docName)).toBe(true);
    unlinkSync(join(folder, relPath));
    severing = false;

    await pollUntil(async () => !(await cloudHas(docName)), 20_000);
    await pollUntil(() => rig.coordinator.stuckDocs().length === 0, 20_000);
    expect(rig.createPages).toEqual([relPath]);
  }, 60_000);

  test('deleting a new page while the heal pass re-binds it removes the cloud page instead of restoring the file', async () => {
    const prefix = `orphan-heal-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-note`;
    const relPath = `${docName}.md`;
    const existenceCheck = `/documents/lookup?${new URLSearchParams({ path: relPath })}`;
    let phase: 'creating' | 'severing' | 'deleting-on-bind' | 'open' = 'creating';
    let severed = 0;
    const rig = await startRig(prefix, async (input, init) => {
      if (input.includes(existenceCheck)) {
        if (phase === 'severing') {
          severed += 1;
          throw new TypeError('fetch failed');
        }
        if (phase === 'deleting-on-bind') {
          phase = 'open';
          unlinkSync(join(folder, relPath));
        }
      }
      const response = await globalThis.fetch(input, init);
      if (phase === 'creating' && input.includes('/api/create-page') && response.ok) {
        phase = 'severing';
      }
      return response;
    });
    await rig.coordinator.initialScanSettled;

    writeFileSync(join(folder, relPath), '# Short-lived page\n', 'utf-8');
    await pollUntil(() => severed > 0 && rig.coordinator.stuckDocs().length > 0, 20_000);
    phase = 'deleting-on-bind';
    await pollUntil(() => phase === 'open', 20_000);

    await pollUntil(async () => !(await cloudHas(docName)), 20_000);
    await pollUntil(() => rig.coordinator.stuckDocs().length === 0, 20_000);
    expect(existsSync(join(folder, relPath))).toBe(false);
    expect(rig.createPages).toEqual([relPath]);
  }, 60_000);
});
