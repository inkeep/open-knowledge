import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { StoredUploadDigestSchema } from '../schemas/api/uploads.ts';
import {
  FolderSyncOperationSchema,
  FolderSyncStoredOperationSchema,
  FolderSyncStoredReceiptSchema,
  folderSyncOperationKindOf,
} from './families/folder-sync.ts';
import {
  folderSyncManifestHash,
  folderSyncOperationHash,
  folderSyncSummaryDigest,
} from './folder-sync-client.ts';
import { folderSyncCanonicalJson } from './folder-sync-protocol.ts';
import {
  earlierSpelledAssetDigest,
  earlierSpelledFolderSyncOperation,
  earlierSpelledFolderSyncOperationKind,
  earlierSpelledFolderSyncReceipt,
} from './folder-sync-spellings.ts';

const ITEM = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01';
const BATCH = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a06';
const BINDING = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a04';
const INCARNATION = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a05';
const DIGEST = `sha256:${'a'.repeat(64)}`;

function releasedDigest(value: unknown): string {
  return `sha256:${createHash('sha256').update(folderSyncCanonicalJson(value)).digest('hex')}`;
}

function rename(spelling: { kind: string; after: string; newFolder: string }) {
  return {
    operationId: 'document-create',
    kind: spelling.kind,
    dependsOn: ['asset-create'],
    guards: [
      {
        resource: {
          kind: 'path',
          path: 'new-folder/afterOperation.md',
          parent: { kind: spelling.newFolder, path: 'new-folder' },
        },
        expected: { kind: spelling.after, operationId: 'asset-create' },
      },
    ],
    fromPath: 'document-create.md',
    toPath: 'new-folder/afterOperation.md',
    item: {
      resource: { kind: 'document', itemId: ITEM },
      expected: { kind: spelling.after, operationId: 'asset-create' },
    },
    destination: {
      resource: {
        kind: 'path',
        path: 'new-folder/afterOperation.md',
        parent: { kind: spelling.newFolder, path: 'new-folder' },
      },
      predicate: 'absent',
      expected: { kind: 'snapshot', version: 'absent.1' },
    },
    effects: { createsFolders: ['new-folder'] },
  };
}

const earlierRename = rename({
  kind: 'document-rename',
  after: 'afterOperation',
  newFolder: 'new-folder',
});
const publishedRename = rename({
  kind: 'document_rename',
  after: 'after_operation',
  newFolder: 'new_folder',
});

describe('folder sync values spelled before the snake_case rename', () => {
  test('a stored operation in the earlier spellings reads as the published one, changing only its declared kinds, and a request in them is refused', () => {
    expect(FolderSyncStoredOperationSchema.parse(earlierRename)).toEqual(publishedRename);
    expect(FolderSyncStoredOperationSchema.parse(publishedRename)).toEqual(publishedRename);
    expect(FolderSyncOperationSchema.safeParse(earlierRename).success).toBe(false);
  });

  test('a stored receipt and a stored digest in the earlier spellings read as published', () => {
    const receipt = (newFolder: string) => ({
      item: { kind: 'document', itemId: ITEM },
      result: { state: 'present', path: 'moved/a.md', version: 'v1' },
      produced: [
        {
          resource: {
            kind: 'path',
            path: 'moved/a.md',
            parent: { kind: newFolder, path: 'moved' },
          },
          version: 'v1',
        },
      ],
      commitId: 'commit',
    });
    expect(FolderSyncStoredReceiptSchema.parse(receipt('new-folder'))).toEqual(
      receipt('new_folder'),
    );
    expect(
      StoredUploadDigestSchema.parse({ kind: 'sha256-parts', value: 'b'.repeat(64), partSize: 8 }),
    ).toEqual({ kind: 'sha256_parts', value: 'b'.repeat(64), partSize: 8 });
  });

  test('an operation and its manifest hash the same whichever spelling they were sent in, as released daemons computed them', async () => {
    const released = releasedDigest(earlierRename);
    expect(
      await folderSyncOperationHash(FolderSyncStoredOperationSchema.parse(earlierRename)),
    ).toBe(released);
    expect(await folderSyncOperationHash(FolderSyncOperationSchema.parse(publishedRename))).toBe(
      released,
    );
    expect(await folderSyncManifestHash([FolderSyncOperationSchema.parse(publishedRename)])).toBe(
      releasedDigest({ protocol: 1, operations: [released] }),
    );
  });

  test('a terminal summary whose receipt names a new folder parent digests as released daemons digested it', async () => {
    const summary = <Parent extends string>(newFolder: Parent) => ({
      batchId: BATCH,
      bindingId: BINDING,
      incarnationId: INCARNATION,
      sequence: 1,
      manifestHash: DIGEST,
      operations: [
        {
          operationId: 'move',
          operationHash: DIGEST,
          state: 'applied' as const,
          receipt: {
            item: { kind: 'document' as const, itemId: ITEM },
            result: { state: 'present' as const, path: 'moved/a.md', version: 'v1' },
            produced: [
              {
                resource: {
                  kind: 'path' as const,
                  path: 'moved/a.md',
                  parent: { kind: newFolder, path: 'moved' },
                },
                version: 'v1',
              },
            ],
            commitId: 'commit',
          },
        },
      ],
    });
    expect(await folderSyncSummaryDigest(summary('new_folder'))).toBe(
      releasedDigest({ protocol: 1, summary: summary('new-folder') }),
    );
  });

  test('values stored for builds that read only the launch spellings take those spellings, at their declared fields only', () => {
    expect(earlierSpelledFolderSyncOperation(publishedRename)).toEqual(earlierRename);
    expect(earlierSpelledFolderSyncOperation(earlierRename)).toEqual(earlierRename);
    expect(earlierSpelledFolderSyncOperationKind('document_mode')).toBe('document_mode');
    expect(earlierSpelledFolderSyncOperationKind('folder_delete')).toBe('folder-delete');
    const produced = (newFolder: string) => ({
      item: { kind: 'document', itemId: ITEM },
      result: { state: 'present', path: 'new_folder/a.md', version: 'v1' },
      produced: [
        {
          resource: {
            kind: 'path',
            path: 'new_folder/a.md',
            parent: { kind: newFolder, path: 'x' },
          },
          version: 'v1',
        },
      ],
      commitId: 'commit',
    });
    expect(earlierSpelledFolderSyncReceipt(produced('new_folder'))).toEqual(produced('new-folder'));
    expect(earlierSpelledAssetDigest({ kind: 'sha256_parts', value: 'v', partSize: 8 })).toEqual({
      kind: 'sha256-parts',
      value: 'v',
      partSize: 8,
    });
  });

  test('an operation kind reads in either spelling and an unknown one reads as unknown', () => {
    expect(folderSyncOperationKindOf('symlink-create')).toBe('symlink_create');
    expect(folderSyncOperationKindOf('symlink_create')).toBe('symlink_create');
    expect(folderSyncOperationKindOf('document_mode')).toBe('document_mode');
    expect(folderSyncOperationKindOf('future-kind')).toBeUndefined();
  });
});
