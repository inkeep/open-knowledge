import {
  type FolderSyncAssetPublicationOperation,
  type FolderSyncBatch,
  type FolderSyncOperation,
  FolderSyncOperationSchema,
  folderSyncManifestHash,
  folderSyncOperationHash,
  folderSyncSummaryDigest,
  folderSyncTerminalSummary,
  folderSyncUploadRequest,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import {
  canonicalJson,
  type FolderSyncTerminalSummary,
  folderSyncSummaryDigest as serverSummaryDigest,
} from './digest.ts';
import { prepareFolderSyncManifest } from './manifest.ts';
import { resolveFolderSyncUploadTarget } from './upload-association.ts';

const DOCUMENT = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01';
const ASSET = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a02';
const FOLDER = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a03';
const BINDING = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a04';
const INCARNATION = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a05';
const BATCH = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a06';
const SOURCE_DIGEST = `sha256:${'a'.repeat(64)}`;
const ASSET_HEX = 'b'.repeat(64);
const snapshot = (version: string) => ({ kind: 'snapshot', version }) as const;

function operation(input: unknown): FolderSyncOperation {
  return FolderSyncOperationSchema.parse(input);
}

const MANIFEST: FolderSyncOperation[] = [
  operation({
    operationId: 'rename',
    kind: 'asset_rename',
    dependsOn: [],
    guards: [
      {
        resource: { kind: 'references', target: { kind: 'asset', itemId: ASSET } },
        expected: snapshot('ofs1.references'),
      },
    ],
    fromPath: 'media/photo.png',
    toPath: 'media/ünïcode "photo".png',
    item: { resource: { kind: 'asset', itemId: ASSET }, expected: snapshot('ofs1.asset') },
    destination: {
      resource: {
        kind: 'path',
        path: 'media/ünïcode "photo".png',
        parent: { kind: 'folder', folderId: FOLDER },
      },
      predicate: 'absent',
      expected: snapshot('ofs1.absent'),
    },
    effects: { createsFolders: [] },
  }),
  operation({
    operationId: 'repair',
    kind: 'document_update',
    dependsOn: ['rename'],
    guards: [],
    path: 'notes/page.md',
    item: { resource: { kind: 'document', itemId: DOCUMENT }, expected: snapshot('ofs1.doc') },
    content: { digest: SOURCE_DIGEST, length: 42 },
  }),
  operation({
    operationId: 'create',
    kind: 'asset_create',
    dependsOn: [],
    guards: [],
    path: 'art/new/image.png',
    destination: {
      resource: {
        kind: 'path',
        path: 'art/new/image.png',
        parent: { kind: 'new_folder', path: 'art/new' },
      },
      predicate: 'absent',
      expected: snapshot('ofs1.absent-new'),
    },
    effects: { createsFolders: ['art', 'art/new'] },
    content: { digest: `sha256:${ASSET_HEX}`, length: 2048, contentType: 'image/png' },
  }),
];

function prepared() {
  const result = prepareFolderSyncManifest(MANIFEST);
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.manifest;
}

describe('core folder sync client helpers', () => {
  test('hash each operation and the manifest exactly as registration does', async () => {
    const manifest = prepared();
    const operationHashes = await Promise.all(MANIFEST.map(folderSyncOperationHash));
    expect(operationHashes).toEqual([
      'sha256:4edd42038ad20e10a98fcb627a0dfbb510a071f5eed5e35f428ac2b3521b66a4',
      'sha256:68fe49c207f204b8be85999a74b5e4fe841d0db6243439fd85f838eded767a91',
      'sha256:d29be5c703ee6cf9bc0cbc4339d026f9da9abc5e848ed4005c5c3ecc2c6da7f5',
    ]);
    expect(operationHashes).toEqual(manifest.operations.map(({ operationHash }) => operationHash));
    expect(await folderSyncManifestHash(MANIFEST)).toBe(manifest.manifestHash);
    expect(manifest.manifestHash).toBe(
      'sha256:986029f3be026218610251f0254c332331ac805d2d1e38d155dbb2684cb05ca5',
    );
    expect(await folderSyncManifestHash(MANIFEST.toReversed())).not.toBe(manifest.manifestHash);
  });

  test('digest the terminal summary of a closed batch exactly as acknowledgment checks it', async () => {
    const receipt = {
      item: { kind: 'asset' as const, itemId: ASSET },
      result: { state: 'present' as const, path: 'media/ünïcode "photo".png', version: 'v1' },
      produced: [{ resource: { kind: 'asset' as const, itemId: ASSET }, version: 'v1' }],
      commitId: 'commit-1',
    };
    const [renameHash, repairHash, createHash] = prepared().operations.map(
      ({ operationHash }) => operationHash,
    );
    if (!renameHash || !repairHash || !createHash) throw new Error('unreachable');
    const batch: FolderSyncBatch = {
      kind: 'detailed',
      id: BATCH,
      bindingId: BINDING,
      incarnationId: INCARNATION,
      sequence: 3,
      manifestHash: prepared().manifestHash,
      status: 'sealed',
      reviewId: 'review-1',
      executionGeneration: 2,
      operations: [
        {
          operationId: 'rename',
          operationKind: 'asset_rename',
          operationHash: renameHash,
          kind: 'applied',
          receipt,
          cleanup: 'pending',
        },
        {
          operationId: 'repair',
          operationKind: 'document_update',
          operationHash: repairHash,
          kind: 'refused',
          reason: 'stale_version',
          cleanup: 'none',
        },
        {
          operationId: 'create',
          operationKind: 'asset_create',
          operationHash: createHash,
          kind: 'refused',
          reason: 'batch_sealed',
          cleanup: 'none',
        },
      ],
    };
    const fenced: FolderSyncTerminalSummary = {
      batchId: BATCH,
      bindingId: BINDING,
      incarnationId: INCARNATION,
      sequence: 3,
      manifestHash: prepared().manifestHash,
      operations: [
        { operationId: 'rename', operationHash: renameHash, state: 'applied', receipt },
        {
          operationId: 'repair',
          operationHash: repairHash,
          state: 'refused',
          reason: 'stale_version',
        },
        {
          operationId: 'create',
          operationHash: createHash,
          state: 'refused',
          reason: 'batch_sealed',
        },
      ],
    };
    const summary = folderSyncTerminalSummary(batch);
    expect(summary).toEqual(fenced);
    if (summary === undefined) throw new Error('unreachable');
    expect(await folderSyncSummaryDigest(summary)).toBe(serverSummaryDigest(fenced));
    expect(await folderSyncSummaryDigest(summary)).toBe(
      'sha256:a250fe2be7e9d2c6e299b9b2437aeaa5951d8406e53518894454258a10598eff',
    );
    const completed = folderSyncTerminalSummary({
      ...batch,
      status: 'completed',
      operations: batch.operations.map((outcome) => ({ ...outcome, cleanup: 'complete' })),
    });
    expect(completed).toEqual(fenced);
    expect(folderSyncTerminalSummary({ ...batch, status: 'open' })).toBeUndefined();
    expect(
      folderSyncTerminalSummary({
        ...batch,
        operations: [
          {
            operationId: 'rename',
            operationKind: 'asset_rename',
            operationHash: renameHash,
            kind: 'pending',
            cleanup: 'none',
          },
        ],
      }),
    ).toBeUndefined();
  });

  test('summarize an unknown refusal reason verbatim, and no batch whose status is unknown', () => {
    const batch: FolderSyncBatch = {
      kind: 'detailed',
      id: BATCH,
      bindingId: BINDING,
      incarnationId: INCARNATION,
      sequence: 4,
      manifestHash: SOURCE_DIGEST,
      status: 'completed',
      reviewId: 'review-2',
      executionGeneration: 1,
      operations: [
        {
          operationId: 'repair',
          operationKind: 'document-merge',
          operationHash: SOURCE_DIGEST,
          kind: 'refused',
          reason: 'quota_exhausted',
          cleanup: 'none',
        },
      ],
    };
    expect(folderSyncTerminalSummary(batch)).toEqual({
      batchId: BATCH,
      bindingId: BINDING,
      incarnationId: INCARNATION,
      sequence: 4,
      manifestHash: SOURCE_DIGEST,
      operations: [
        {
          operationId: 'repair',
          operationHash: SOURCE_DIGEST,
          state: 'refused',
          reason: 'quota_exhausted',
        },
      ],
    });
    expect(folderSyncTerminalSummary({ ...batch, status: 'archived' })).toBeUndefined();
  });

  test('build the upload request that staging accepts for the registered asset operation', async () => {
    const create = MANIFEST[2] as FolderSyncAssetPublicationOperation;
    const association = {
      bindingId: BINDING,
      incarnationId: INCARNATION,
      batchId: BATCH,
      operationId: 'create',
    };
    const store = {
      readOperation: async () => ({
        ok: true as const,
        kind: create.kind,
        operationHash: await folderSyncOperationHash(create),
        descriptor: canonicalJson(create),
        state: 'pending' as const,
      }),
    };
    const { target, ...content } = folderSyncUploadRequest(create, association);
    expect({ target, ...content }).toEqual({
      target: { kind: 'folder_sync', name: 'image.png', operation: association },
      size: 2048,
      contentType: 'image/png',
      sha256: ASSET_HEX,
    });
    if (target.kind !== 'folder_sync' || content.sha256 === undefined)
      throw new Error('not a folder sync staging request');
    const staging = {
      principalId: 'owner',
      association: target.operation,
      name: target.name,
      size: content.size,
      contentType: content.contentType,
      sha256: content.sha256,
    };
    expect(await resolveFolderSyncUploadTarget(store, staging)).toEqual({
      ok: true,
      kind: 'asset_create',
      path: 'art/new/image.png',
    });
    expect(
      await resolveFolderSyncUploadTarget(store, { ...staging, name: 'new/image.png' }),
    ).toEqual({ ok: false, reason: 'name-mismatch' });
  });
});
