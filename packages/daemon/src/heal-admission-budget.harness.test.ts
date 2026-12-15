import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import {
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import { isBrainListing, rewriteListingPage } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const lstat = vi.fn(actual.lstat);
  return { ...actual, lstat, default: { ...actual, lstat } };
});

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

test('heal limits publication-path disk checks to the cursor scan budget', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-heal-admission-budget-')));
  const folder = join(root, 'folder');
  const stateDir = join(root, 'state');
  const retainedDir = join(folder, 'retained');
  mkdirSync(retainedDir, { recursive: true });
  mkdirSync(stateDir);
  const workspaceId = `ws-${randomUUID()}`;
  const names = Array.from({ length: 257 }, (_, index) => `doc-${String(index).padStart(4, '0')}`);
  let listed = false;
  let coordinator: SyncCoordinator | undefined;
  try {
    coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      stateDir,
      workspaceId,
      serverUrl: server.baseUrl,
      logger: createDaemonLogger('heal-admission-budget-test', { level: 'silent' }),
      reconcileIntervalMs: 600_000,
      inventoryIntervalMs: 600_000,
      transport: {
        fetch: async (input, init) => {
          const response = await globalThis.fetch(input, init);
          if (!listed || !isBrainListing(input)) return response;
          return rewriteListingPage(response, (page) => ({
            ...page,
            items: names.map((docName) => ({
              kind: 'document',
              id: crypto.randomUUID(),
              brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
              path: `${docName}.md`,
              title: docName,
              documentType: 'markdown',
              size: 1,
              version: '1.1',
              executable: false,
              createdAt: '2026-11-01T00:00:00.000Z',
              updatedAt: '2026-11-01T00:00:00.000Z',
            })),
          }));
        },
      },
    });
    await coordinator.initialScanSettled;
    await coordinator.reconcileServerIndex();
    const store = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      for (const docId of names) {
        const key = { workspaceId, docId };
        expect(store.commitMapping(key, 1, { relPath: `${docId}.md` })).toBe(true);
        store.writePublication(key, {
          version: 2,
          id: randomUUID(),
          seq: 1,
          relPath: `retained/${docId}.md`,
          accountedBytes: null,
          incomingBytes: new TextEncoder().encode('# Synthetic retained publication\n'),
          displacedBytes: null,
          localBytes: null,
          stagedIdentity: null,
          publicationSucceeded: false,
          acknowledgedDestination: null,
          displacedIdentity: null,
          sourceRemoval: null,
          phase: 'held',
          holdReason: 'destination-recreated',
        });
      }
    } finally {
      store.close();
    }
    listed = true;
    const visited = () =>
      new Set(
        vi
          .mocked(lstat)
          .mock.calls.map(([path]) => String(path))
          .filter((path) => path.startsWith(`${retainedDir}${sep}`))
          .map((path) => basename(path)),
      );
    vi.mocked(lstat).mockClear();
    await coordinator.reconcileServerIndex();
    const first = visited();
    expect(first.size).toBeGreaterThan(0);
    expect(first.size).toBeLessThanOrEqual(256);
    vi.mocked(lstat).mockClear();
    await coordinator.reconcileServerIndex();
    const second = visited();
    expect(second.size).toBeGreaterThan(0);
    expect(second.size).toBeLessThanOrEqual(256);
    expect(new Set([...first, ...second])).toEqual(new Set(names.map((name) => `${name}.md`)));
    expect(coordinator.stuckDocs()).toEqual([]);
  } finally {
    try {
      await coordinator?.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
