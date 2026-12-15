import {
  type BigIntStats,
  mkdtempSync,
  type PathLike,
  realpathSync,
  renameSync,
  rmSync,
  type StatOptions,
  type Stats,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import type { FileId } from './file-id.ts';
import { cloudDocumentText, listCloudDocNames } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { SyncCoordinator } from './sync-coordinator.ts';
import type { DaemonTransport } from './transport.ts';

const fileIds = vi.hoisted(() => {
  const reported = new Map<bigint, bigint>();
  const exact: { lstat: ((path: string) => bigint) | null } = { lstat: null };
  const applied = <S extends Stats | BigIntStats>(stats: S, exactIno: bigint): S => {
    const id = reported.get(exactIno);
    if (id === undefined) return stats;
    return Object.assign(stats, {
      ino: typeof stats.ino === 'bigint' ? BigInt.asIntN(64, id) : Number(id),
    });
  };
  return { reported, exact, applied };
});

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  fileIds.exact.lstat = (path) => fs.lstatSync(path, { bigint: true }).ino;
  const reporting =
    (read: typeof fs.statSync) =>
    (path: PathLike, options?: StatOptions): Stats | BigIntStats | undefined => {
      const stats = read(path, options);
      if (fileIds.reported.size === 0 || stats === undefined) return stats;
      return fileIds.applied(
        stats,
        typeof stats.ino === 'bigint' ? stats.ino : read(path, { bigint: true }).ino,
      );
    };
  return {
    ...fs,
    statSync: reporting(fs.statSync) as typeof fs.statSync,
    lstatSync: reporting(fs.lstatSync) as typeof fs.lstatSync,
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const reported = async (stats: Stats | BigIntStats, exact: () => Promise<BigIntStats>) => {
    if (fileIds.reported.size === 0) return stats;
    return fileIds.applied(stats, typeof stats.ino === 'bigint' ? stats.ino : (await exact()).ino);
  };
  const lstat = async (path: PathLike, options?: StatOptions) =>
    reported(await fs.lstat(path, options), () => fs.lstat(path, { bigint: true }));
  const open = async (...args: Parameters<typeof fs.open>) => {
    const handle = await fs.open(...args);
    const stat = handle.stat.bind(handle);
    handle.stat = (async (options?: StatOptions) =>
      reported(await stat(options), () => stat({ bigint: true }))) as typeof handle.stat;
    return handle;
  };
  return { ...fs, lstat: lstat as typeof fs.lstat, open: open as typeof fs.open };
});

const ntfsFileId = (sequence: bigint, record: bigint): bigint => (sequence << 48n) | record;
const ROUNDS_WITH_A = ntfsFileId(86n, 629_005n);
const ROUNDS_WITH_B = ntfsFileId(86n, 629_004n);

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

type CountedRoute = '/api/create-page' | '/api/rename-path' | '/api/delete-path';

function countingTransport(): { transport: DaemonTransport; calls(route: CountedRoute): number } {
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
  };
}

describe('PRD-10181 page file IDs above 2^53', () => {
  let folder: string;
  let stateDir: string;
  const coordinators: SyncCoordinator[] = [];
  const silent = createDaemonLogger('file-ids-e2e', { level: 'silent' });

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-file-ids-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-file-ids-state-'));
  });

  afterEach(async () => {
    fileIds.reported.clear();
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  async function startCoordinator(prefix: string, transport: DaemonTransport) {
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
      watchFolder: false,
    });
    coordinators.push(coordinator);
    await coordinator.initialScanSettled;
    return coordinator;
  }

  function writeWithFileId(relPath: string, body: string, id: bigint): FileId {
    const path = join(folder, relPath);
    writeFileSync(path, body, 'utf-8');
    const exactIno = fileIds.exact.lstat;
    if (exactIno === null) throw new Error('node:fs was never loaded through its mock');
    fileIds.reported.set(exactIno(path), id);
    return `${BigInt.asIntN(64, id)}`;
  }

  async function syncAdd(coordinator: SyncCoordinator, relPath: string, body: string) {
    await coordinator.handleBatch([
      { kind: 'add', relPath, absPath: join(folder, relPath), content: body },
    ]);
    await pollUntil(
      async () => (await cloudDocumentText(server.baseUrl, relPath.replace(/\.md$/, ''))) === body,
      20_000,
    );
  }

  function mappedInode(prefix: string, relPath: string): FileId | null | undefined {
    const custody = CustodyStore.open(join(stateDir, 'custody.db'), { logger: silent });
    try {
      return custody.findMappingByPath(`ws-${prefix}`, relPath)?.inode;
    } finally {
      custody.close();
    }
  }

  test('a page whose file ID is above 2^53 keeps that exact ID and stays the same document when renamed and edited on disk', async () => {
    const prefix = `big-id-${crypto.randomUUID().slice(0, 8)}`;
    const counting = countingTransport();
    const coordinator = await startCoordinator(prefix, counting.transport);
    const exact = writeWithFileId(`${prefix}-a.md`, '# Before\n', ROUNDS_WITH_A);
    await syncAdd(coordinator, `${prefix}-a.md`, '# Before\n');
    expect(mappedInode(prefix, `${prefix}-a.md`)).toBe(exact);

    renameSync(join(folder, `${prefix}-a.md`), join(folder, `${prefix}-b.md`));
    writeFileSync(join(folder, `${prefix}-b.md`), '# After\n\nedited under its new name\n');
    await coordinator.handleBatch([
      { kind: 'unlink', relPath: `${prefix}-a.md`, absPath: join(folder, `${prefix}-a.md`) },
      {
        kind: 'add',
        relPath: `${prefix}-b.md`,
        absPath: join(folder, `${prefix}-b.md`),
        content: '# After\n\nedited under its new name\n',
      },
    ]);
    await pollUntil(
      async () =>
        (await cloudDocumentText(server.baseUrl, `${prefix}-b`)) ===
        '# After\n\nedited under its new name\n',
      20_000,
    );

    expect(counting.calls('/api/create-page')).toBe(1);
    expect(counting.calls('/api/rename-path')).toBe(1);
    expect(counting.calls('/api/delete-path')).toBe(0);
    expect(await listCloudDocNames(server.baseUrl)).not.toContain(`${prefix}-a`);
    expect(mappedInode(prefix, `${prefix}-b.md`)).toBe(exact);
  }, 60_000);

  test('a new page is not taken for a removed page whose file ID rounds to the same number', async () => {
    const prefix = `round-id-${crypto.randomUUID().slice(0, 8)}`;
    const counting = countingTransport();
    const coordinator = await startCoordinator(prefix, counting.transport);
    writeWithFileId(`${prefix}-a.md`, '# Removed\n', ROUNDS_WITH_B);
    await syncAdd(coordinator, `${prefix}-a.md`, '# Removed\n');

    rmSync(join(folder, `${prefix}-a.md`));
    const replacement = writeWithFileId(`${prefix}-b.md`, '# Unrelated\n', ROUNDS_WITH_A);
    await coordinator.handleBatch([
      { kind: 'unlink', relPath: `${prefix}-a.md`, absPath: join(folder, `${prefix}-a.md`) },
      {
        kind: 'add',
        relPath: `${prefix}-b.md`,
        absPath: join(folder, `${prefix}-b.md`),
        content: '# Unrelated\n',
      },
    ]);
    await pollUntil(async () => {
      const listed = await listCloudDocNames(server.baseUrl);
      return listed.includes(`${prefix}-b`) && !listed.includes(`${prefix}-a`);
    }, 20_000);

    expect(counting.calls('/api/rename-path')).toBe(0);
    expect(counting.calls('/api/create-page')).toBe(2);
    expect(counting.calls('/api/delete-path')).toBe(1);
    expect(mappedInode(prefix, `${prefix}-b.md`)).toBe(replacement);
  }, 60_000);
});
