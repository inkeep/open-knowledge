import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { type AssetId, type RelPath, sha256Bytes } from './asset-model.ts';
import { CustodyStore } from './custody-store.ts';
import { isBrainListing, transportToHostWithoutUploads } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { SyncCoordinator } from './sync-coordinator.ts';
import type { DaemonTransport } from './transport.ts';

const fileReads = vi.hoisted(() => [] as string[]);
const rangeReads = vi.hoisted(() => [] as string[]);
const textReads = vi.hoisted(() => [] as string[]);
const documentReads = vi.hoisted(() => [] as string[]);
const openedFiles = vi.hoisted(() => [] as string[]);

function decodesAsText(options: unknown): boolean {
  if (typeof options === 'string') return true;
  return (
    typeof options === 'object' &&
    options !== null &&
    typeof (options as { encoding?: unknown }).encoding === 'string'
  );
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = ((path: Parameters<typeof actual.readFile>[0], ...rest: unknown[]) => {
    fileReads.push(String(path));
    if (decodesAsText(rest[0])) textReads.push(String(path));
    return (actual.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof actual.readFile;
  const open = ((path: Parameters<typeof actual.open>[0], ...rest: unknown[]) => {
    openedFiles.push(String(path));
    return (actual.open as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof actual.open;
  return { ...actual, readFile, open, default: { ...actual, readFile, open } };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const openAsBlob = ((path: Parameters<typeof actual.openAsBlob>[0], ...rest: unknown[]) => {
    rangeReads.push(String(path));
    return (actual.openAsBlob as (...args: unknown[]) => Promise<Blob>)(path, ...rest);
  }) as typeof actual.openAsBlob;
  return { ...actual, openAsBlob, default: { ...actual, openAsBlob } };
});

vi.mock('./doc-target.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./doc-target.ts')>();
  return {
    ...actual,
    resolveDocTarget: (...args: Parameters<typeof actual.resolveDocTarget>) => {
      documentReads.push(args[1]);
      return actual.resolveDocTarget(...args);
    },
    resolveDocTargetWithin: (...args: Parameters<typeof actual.resolveDocTargetWithin>) => {
      documentReads.push(args[1]);
      return actual.resolveDocTargetWithin(...args);
    },
  };
});

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0xff, 0xfe, 0x00, 0xc3, 0x28, 0xa0, 0xa1,
]);

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('lane routing keeps asset files out of the document lane', () => {
  let folder: string;
  let stateDir: string;
  const coordinators: SyncCoordinator[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-lanes-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-lanes-state-'));
    fileReads.length = 0;
    rangeReads.length = 0;
    textReads.length = 0;
    documentReads.length = 0;
    openedFiles.length = 0;
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  const silent = createDaemonLogger('lanes-e2e', { level: 'silent' });

  function countingTransport(): {
    transport: DaemonTransport;
    createPages: string[];
    listings: () => number;
  } {
    const createPages: string[] = [];
    let listings = 0;
    const transport: DaemonTransport = {
      fetch: (input, init) => {
        if (input.includes('/api/create-page')) {
          createPages.push((JSON.parse(String(init?.body)) as { path: string }).path);
        }
        if (isBrainListing(input)) listings += 1;
        return globalThis.fetch(input, init);
      },
    };
    return { transport, createPages, listings: () => listings };
  }

  async function startCoordinator(
    prefix: string,
    transport: DaemonTransport,
  ): Promise<SyncCoordinator> {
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
      logger: silent,
      docFilter: (name) => name.startsWith(prefix),
      transport: transportToHostWithoutUploads(transport),
    });
    coordinators.push(coordinator);
    return coordinator;
  }

  function serverText(docName: string): string | null {
    return getServerState(server, docName)?.ytext.toString() ?? null;
  }

  function pngTextReads(): string[] {
    return textReads.filter((path) => path.endsWith('.png'));
  }

  function pngByteReads(): string[] {
    return [...fileReads, ...rangeReads].filter(
      (path) => path.endsWith('.png') && !textReads.includes(path),
    );
  }

  test('a dropped photo is never read, never minted, and keeps its bytes', async () => {
    const prefix = `lanes-${crypto.randomUUID().slice(0, 8)}`;
    const seeded = join(folder, `${prefix}-seeded.png`);
    const dropped = join(folder, `${prefix}-photo.png`);
    writeFileSync(seeded, PNG_BYTES);
    const { transport, createPages, listings } = countingTransport();

    const coordinator = await startCoordinator(prefix, transport);
    await coordinator.initialScanSettled;
    writeFileSync(dropped, PNG_BYTES);
    const noteBody = '# Beside the photo\n\nsynced as a document\n';
    writeFileSync(join(folder, `${prefix}-note.md`), noteBody, 'utf-8');

    await pollUntil(() => serverText(`${prefix}-note`) === noteBody, 20_000);
    const listingsAtSync = listings();
    await pollUntil(() => listings() >= listingsAtSync + 6, 20_000);

    expect(createPages).toEqual([`${prefix}-note.md`]);
    expect(pngTextReads()).toEqual([]);
    expect(pngByteReads()).toContain(dropped);
    expect(documentReads).toContain(`${prefix}-note.md`);
    expect(documentReads.filter((path) => path.endsWith('.png'))).toEqual([]);
    expect(openedFiles).toContain(dropped);
    expect(readFileSync(dropped)).toEqual(PNG_BYTES);
    expect(readFileSync(seeded)).toEqual(PNG_BYTES);
    expect(getServerState(server, `${prefix}-photo.png`)).toBeNull();
  }, 60_000);

  test('a stuck entry whose path leaves the document lane at runtime clears on retry instead of holding a retry slot', async () => {
    const prefix = `lanesoff-${crypto.randomUUID().slice(0, 8)}`;
    const claimed = `${prefix}-claimed.md`;
    const workspaceId = `ws-${prefix}`;
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      custody.upsertDocStatus(workspaceId, {
        docId: claimed,
        incidentId: crypto.randomUUID(),
        relPath: claimed,
        reason: 'cloud-rejected',
        owner: 'system',
        shape: null,
        detail: 'create-page failed: 400',
        attempts: 1,
        firstSeenMs: Date.now(),
        nextRetryAtMs: Date.now() + 3_600_000,
      });
    } finally {
      custody.close();
    }
    const { transport } = countingTransport();
    const coordinator = await startCoordinator(prefix, transport);
    await coordinator.initialScanSettled;
    expect(coordinator.stuckDocs().map((doc) => doc.relPath)).toEqual([claimed]);

    const claimant = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      claimant.assets.settle(workspaceId, {
        assetId: crypto.randomUUID() as AssetId,
        relPath: claimed as RelPath,
        sha256: sha256Bytes(PNG_BYTES),
        byteLength: PNG_BYTES.byteLength,
        hints: { ino: '1', size: PNG_BYTES.byteLength, mtimeMs: 1 },
      });
    } finally {
      claimant.close();
    }

    expect(await coordinator.retryDoc(`${prefix}-claimed`)).toEqual({ ok: true });
    expect(coordinator.stuckDocs()).toEqual([]);
    expect(coordinator.history().map((row) => `${row.relPath}:${row.outcome}`)).toEqual([
      `${claimed}:local`,
    ]);
  });

  test('stuck entries left at non-document paths clear at start and free the retry slots', async () => {
    const prefix = `lanesstuck-${crypto.randomUUID().slice(0, 8)}`;
    const retried = `${prefix}-retried.png`;
    const repaired = `${prefix}-repaired.png`;
    const license = `${prefix}-LICENSE`;
    const vanished = `${prefix}-vanished.png`;
    const gone = `${prefix}-gone.md`;
    const held = `${prefix}-held.png`;
    writeFileSync(join(folder, retried), PNG_BYTES);
    writeFileSync(join(folder, repaired), PNG_BYTES);
    const workspaceId = `ws-${prefix}`;
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      const stuckAt = (docId: string, relPath: string, nextRetryAtMs: number): void =>
        custody.upsertDocStatus(workspaceId, {
          docId,
          incidentId: crypto.randomUUID(),
          relPath,
          reason: 'cloud-rejected',
          owner: 'system',
          shape: null,
          detail: 'create-page failed: 400',
          attempts: 1,
          firstSeenMs: Date.now(),
          nextRetryAtMs,
        });
      for (const relPath of [retried, repaired, license, vanished]) stuckAt(relPath, relPath, 0);
      stuckAt(`${prefix}-gone`, gone, 1);
      stuckAt(`asset:${held}`, held, 0);
    } finally {
      custody.close();
    }
    const { transport, createPages, listings } = countingTransport();

    const coordinator = await startCoordinator(prefix, transport);
    expect(
      coordinator
        .stuckDocs()
        .map((doc) => doc.relPath)
        .sort(),
    ).toEqual([gone, held].sort());
    await coordinator.initialScanSettled;
    const listingsAtStart = listings();
    await pollUntil(() => listings() >= listingsAtStart + 6, 20_000);

    expect(
      coordinator
        .stuckDocs()
        .map((doc) => doc.relPath)
        .filter((relPath) => relPath !== held),
    ).toEqual([]);

    expect(
      coordinator
        .history()
        .filter((row) => row.relPath !== held)
        .map((row) => `${row.relPath}:${row.outcome}`)
        .sort(),
    ).toEqual(
      [
        `${gone}:retry`,
        `${license}:local`,
        `${repaired}:local`,
        `${retried}:local`,
        `${vanished}:local`,
      ].sort(),
    );
    expect(await coordinator.retryDoc(retried)).toEqual({
      ok: false,
      reason: 'not-bound',
      message: `'${retried}' is not part of this folder.`,
    });
    expect(await coordinator.repairFolder()).toEqual({ ok: true });
    expect(coordinator.stuckDocs().filter((doc) => doc.relPath !== held)).toEqual([]);
    expect(createPages).toEqual([]);
    expect(pngTextReads()).toEqual([]);
    expect(readFileSync(join(folder, retried))).toEqual(PNG_BYTES);
    expect(readFileSync(join(folder, repaired))).toEqual(PNG_BYTES);
  }, 60_000);
});
