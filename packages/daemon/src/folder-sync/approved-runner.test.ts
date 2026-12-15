import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  FolderSyncOperation,
  FolderSyncReceipt,
  FolderSyncSnapshotEntry,
} from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type AssetId, type RelPath, type Sha256Hex, wholeFileEtag } from '../asset-model.ts';
import { CustodyStore } from '../custody-store.ts';
import { FolderSyncBatchRunner } from './approved-runner.ts';
import type { JournalOperation } from './journal.ts';
import { CustodyLocalPhases, type LocalPhaseHost, type RecoveredAsset } from './local-phases.ts';
import { ManifestBuilder, SnapshotIndex } from './manifest.ts';
import type { FolderSyncSession } from './session.ts';

const WORKSPACE = 'workspace-1';
const ASSET = '22222222-2222-4222-8222-222222222222' as AssetId;
const FOLDER = '99999999-9999-4999-8999-999999999999';
const hex = (text: string) => createHash('sha256').update(text).digest('hex') as Sha256Hex;
const SYNCED = hex('synced bytes');
const APPLIED = hex('applied bytes');
const COLLABORATOR = hex('collaborator bytes');
const HINTS = { ino: '7', size: 13, mtimeMs: 1000 };

let dir: string;
let custody: CustodyStore;
let recovered: { relPath: string; sha256: string; applied: RecoveredAsset }[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'approved-runner-'));
  custody = CustodyStore.open(join(dir, 'custody.db'));
  recovered = [];
  custody.assets.settle(WORKSPACE, {
    assetId: ASSET,
    relPath: 'pic.png' as RelPath,
    sha256: SYNCED,
    byteLength: 12,
    hints: { ino: '6', size: 12, mtimeMs: 900 },
  });
});

afterEach(() => {
  custody.close();
  rmSync(dir, { recursive: true, force: true });
});

function host(): LocalPhaseHost {
  const unexpected = (name: string) => () => {
    throw new Error(`${name} is not part of an attachment's local settlement`);
  };
  return {
    custody,
    workspaceId: WORKSPACE,
    boundFolder: dir,
    assertAdmitted: () => undefined,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    nextSeq: unexpected('nextSeq'),
    noteAssetCloudChange: () => undefined,
    settleRecoveredAsset: async (upload, applied) => {
      recovered.push({ relPath: upload.relPath, sha256: upload.sha256, applied });
    },
    dropBinding: unexpected('dropBinding'),
    clearStuck: unexpected('clearStuck'),
    relocateStuck: unexpected('relocateStuck'),
    completePageCreate: unexpected('completePageCreate'),
    documentKey: unexpected('documentKey'),
    settleCreatedPage: unexpected('settleCreatedPage'),
    settleDiskLink: unexpected('settleDiskLink'),
  };
}

function cloudAt(path: string, version: string, sha256: string): FolderSyncSnapshotEntry {
  return {
    index: 0,
    subject: { kind: 'item', item: { kind: 'asset', itemId: ASSET } },
    kind: 'asset',
    item: { kind: 'asset', itemId: ASSET },
    version,
    path,
    parent: { kind: 'root' },
    pathVersion: `path-${version}`,
    content: { digest: { kind: 'sha256', value: sha256 }, length: 13, contentType: 'image/png' },
  } as FolderSyncSnapshotEntry;
}

function automaticSettlement(entry: FolderSyncSnapshotEntry) {
  let applied:
    | ((op: JournalOperation, receipt: FolderSyncReceipt, batchKey: string) => Promise<string>)
    | undefined;
  const session = {
    identity: { bindingId: 'binding-1' },
    api: { snapshot: async () => ({ entries: [entry] }) },
    set approvedLocalPhases(_phases: unknown) {},
    set automaticLocalPhases(phases: typeof applied) {
      applied = phases;
    },
  } as unknown as FolderSyncSession;
  new FolderSyncBatchRunner({
    session,
    boundFolder: dir,
    assertAdmitted: () => undefined,
    serverUrl: 'http://cloud.invalid',
    fetch: async () => new Response(null, { status: 500 }),
    local: new CustodyLocalPhases(host()),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    channel: 'desktop_daemon',
  });
  return (
    operation: FolderSyncOperation,
    sourcePath: string,
    receipt: FolderSyncReceipt,
    uploadEtag: CloudEtag | null = null,
  ) => {
    if (applied === undefined) throw new Error('the runner registered no automatic settlement');
    return applied(
      {
        position: 0,
        operationId: operation.operationId,
        kind: operation.kind,
        operation,
        operationHash: 'hash',
        sourcePath,
        remote: 'applied',
        attempted: true,
        receipt,
        refusalReason: null,
        uploadId: null,
        uploadParts: null,
        uploadEtag,
        localPhase: 'pending',
      },
      receipt,
      'batch-1',
    );
  };
}

function updateOperation(path: string) {
  const builder = new ManifestBuilder(new SnapshotIndex([]));
  builder.update('asset_update', path, { kind: 'asset', itemId: ASSET }, 'v1', {
    digest: `sha256:${APPLIED}`,
    length: 13,
    contentType: 'image/png',
  });
  const [operation] = builder.operations();
  if (operation?.kind !== 'asset_update') throw new Error('the builder produced no update');
  return operation;
}

function renameOperation() {
  const builder = new ManifestBuilder(
    new SnapshotIndex([
      { ...cloudAt('pic.png', 'v1', SYNCED), subject: { kind: 'path', path: 'pic.png' } },
      {
        index: 1,
        subject: { kind: 'path', path: 'moved.png' },
        kind: 'absent',
        path: 'moved.png',
        parent: { kind: 'folder', folderId: FOLDER },
        pathVersion: 'path-absent-moved.png',
      } as FolderSyncSnapshotEntry,
    ]),
  );
  builder.rename(
    'asset_rename',
    'pic.png',
    'moved.png',
    { kind: 'asset', itemId: ASSET },
    'v1',
    null,
  );
  const [operation] = builder.operations();
  if (operation?.kind !== 'asset_rename') throw new Error('the builder produced no rename');
  return operation;
}

const appliedAt = (path: string, version: string): FolderSyncReceipt => ({
  item: { kind: 'asset', itemId: ASSET },
  result: { state: 'present', path, version },
  produced: [],
  commitId: 'commit',
});

function uploadedEdit() {
  custody.assets.openUpload(WORKSPACE, {
    relPath: 'pic.png' as RelPath,
    cloudName: 'pic.png' as RelPath,
    intent: { kind: 'replace', assetId: ASSET, ifMatch: wholeFileEtag(SYNCED) },
    idempotencyKey: 'key-1',
    sha256: APPLIED,
    hints: HINTS,
    createdMs: 100,
  });
}

test('a recovered automatic attachment edit hands its own upload and applied version to the lane even after a collaborator edited it again in the cloud', async () => {
  uploadedEdit();
  const settle = automaticSettlement(cloudAt('pic.png', 'v3', COLLABORATOR));

  await expect(
    settle(updateOperation('pic.png'), 'pic.png', appliedAt('pic.png', 'v2')),
  ).resolves.toBe('done');

  expect(recovered).toEqual([
    {
      relPath: 'pic.png',
      sha256: APPLIED,
      applied: { assetId: ASSET, path: 'pic.png', etag: wholeFileEtag(APPLIED) },
    },
  ]);
});

test('a recovered automatic attachment rename moves the synced record even after a collaborator edited it again in the cloud', async () => {
  const settle = automaticSettlement(cloudAt('moved.png', 'v3', COLLABORATOR));

  await expect(settle(renameOperation(), 'moved.png', appliedAt('moved.png', 'v2'))).resolves.toBe(
    'done',
  );

  expect(custody.assets.byAssetId(WORKSPACE, ASSET)).toMatchObject({
    relPath: 'moved.png',
    sha256: SYNCED,
  });
});

test('a recovered automatic attachment edit hands the lane the local upload and the cloud spelling when they differ', async () => {
  custody.assets.settle(WORKSPACE, {
    assetId: ASSET,
    relPath: 'Photo.png' as RelPath,
    cloudPath: 'photo.png' as RelPath,
    sha256: SYNCED,
    byteLength: 12,
    hints: { ino: '6', size: 12, mtimeMs: 900 },
  });
  custody.assets.openUpload(WORKSPACE, {
    relPath: 'Photo.png' as RelPath,
    cloudName: 'photo.png' as RelPath,
    intent: { kind: 'replace', assetId: ASSET, ifMatch: wholeFileEtag(SYNCED) },
    idempotencyKey: 'key-1',
    sha256: APPLIED,
    hints: HINTS,
    createdMs: 100,
  });
  const settle = automaticSettlement(cloudAt('photo.png', 'v2', APPLIED));

  await expect(
    settle(updateOperation('photo.png'), 'Photo.png', appliedAt('photo.png', 'v2')),
  ).resolves.toBe('done');

  expect(recovered).toEqual([
    {
      relPath: 'Photo.png',
      sha256: APPLIED,
      applied: { assetId: ASSET, path: 'photo.png', etag: wholeFileEtag(APPLIED) },
    },
  ]);
});

test('a recovered automatic parts-mode attachment edit hands the lane the etag the cloud published for its parts', async () => {
  uploadedEdit();
  const settle = automaticSettlement(cloudAt('pic.png', 'v3', COLLABORATOR));
  const partsEtag =
    '"sha256-parts-8-c7a6a2963d0a7b08e43c16de8bb01be87ba36c107febe0c06bc69e14981c081f"' as CloudEtag;

  await expect(
    settle(updateOperation('pic.png'), 'pic.png', appliedAt('pic.png', 'v2'), partsEtag),
  ).resolves.toBe('done');

  expect(recovered).toEqual([
    {
      relPath: 'pic.png',
      sha256: APPLIED,
      applied: { assetId: ASSET, path: 'pic.png', etag: partsEtag },
    },
  ]);
});
