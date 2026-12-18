import { FolderSyncOperationSchema } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import type {
  FolderSyncAssetObservation,
  FolderSyncCatalog,
  FolderSyncDocumentObservation,
  FolderSyncFence,
} from '../storage/folder-sync-store.ts';
import { checkFolderSyncGuards, type FolderSyncGuardContext } from './guards.ts';
import { assetVersion, documentVersion, pathVersion } from './versions.ts';

const BRAIN = 'project';
const ITEM = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01';
const OTHER = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a02';

const document = (changes: Partial<FolderSyncDocumentObservation> = {}) => ({
  docId: ITEM,
  epoch: 'epoch',
  headSeq: 7,
  pathRevision: 3,
  deleted: false,
  parentFolderId: null,
  path: 'README',
  ...changes,
});

const rootPath = (itemId: string | null) => ({
  parent: { kind: 'root' } as const,
  occupant: itemId === null ? null : ({ kind: 'document', itemId } as const),
});

function context(
  observed = document(),
  occupant = observed.docId,
  additional: readonly FolderSyncDocumentObservation[] = [],
): FolderSyncGuardContext {
  const documents = new Map(
    [observed, ...additional].map((candidate) => [candidate.docId, candidate]),
  );
  const catalog: FolderSyncCatalog = {
    document: (_transaction, docId) => documents.get(docId),
    asset: () => undefined,
    path: () => rootPath(occupant),
    ancestors: () => [],
  };
  const fence: FolderSyncFence = {
    assertOperationExecutable: () => {
      throw new Error('unused');
    },
    recordOperationReceipt: () => {
      throw new Error('unused');
    },
    recordOperationRefusal: () => {
      throw new Error('unused');
    },
    readPredecessorPostState: () => {
      throw new Error('unused');
    },
    readOperationOutcome: () => {
      throw new Error('unused');
    },
    completeOperationCleanup: () => {
      throw new Error('unused');
    },
  };
  return {
    projectId: BRAIN,
    catalog,
    fence,
    bindingId: 'binding',
    batchId: 'batch',
    referenceDigests: new Map(),
  };
}

function create(overrides: { readonly path?: string; readonly siblingPath?: string } = {}) {
  const observed = document();
  const path = overrides.path ?? 'README.md';
  const siblingPath = overrides.siblingPath ?? 'README';
  return FolderSyncOperationSchema.parse({
    operationId: 'create',
    kind: 'document_create',
    dependsOn: [],
    guards: [
      {
        resource: { kind: 'document', itemId: ITEM },
        expected: { kind: 'snapshot', version: documentVersion(BRAIN, observed) },
      },
      {
        resource: { kind: 'path', path: siblingPath, parent: { kind: 'root' } },
        expected: {
          kind: 'snapshot',
          version: pathVersion(BRAIN, rootPath(ITEM)),
        },
      },
    ],
    path,
    destination: {
      resource: { kind: 'path', path, parent: { kind: 'root' } },
      predicate: 'absent',
      expected: {
        kind: 'snapshot',
        version: pathVersion(BRAIN, rootPath(null)),
      },
    },
    effects: { createsFolders: [] },
    content: { digest: `sha256:${'a'.repeat(64)}`, length: 4 },
  });
}

describe('document create guards when destination is occupied', () => {
  test('refuses an occupied destination regardless of sibling guards', () => {
    expect(checkFolderSyncGuards(context(), undefined, create())).toBe('destination_conflict');
    expect(checkFolderSyncGuards(context(document({ headSeq: 8 })), undefined, create())).toBe(
      'destination_conflict',
    );
    expect(checkFolderSyncGuards(context(document(), OTHER), undefined, create())).toBe(
      'destination_conflict',
    );
  });

  test('does not admit a different sibling guard or a non-page destination', () => {
    expect(checkFolderSyncGuards(context(), undefined, create({ siblingPath: 'OTHER' }))).toBe(
      'destination_conflict',
    );
    expect(checkFolderSyncGuards(context(), undefined, create({ path: 'README.txt' }))).toBe(
      'destination_conflict',
    );
  });

  test('refuses an ambiguous multi-document guard set independent of guard order', () => {
    const sibling = document();
    const unrelated = document({ docId: OTHER, path: 'OTHER' });
    const base = create();
    const unrelatedGuard = {
      resource: { kind: 'document' as const, itemId: OTHER },
      expected: { kind: 'snapshot' as const, version: documentVersion(BRAIN, unrelated) },
    };
    for (const guards of [
      [unrelatedGuard, ...base.guards],
      [...base.guards, unrelatedGuard],
    ]) {
      const operation = FolderSyncOperationSchema.parse({ ...base, guards });
      expect(checkFolderSyncGuards(context(sibling, ITEM, [unrelated]), undefined, operation)).toBe(
        'destination_conflict',
      );
    }
  });
});

function renameTo(
  toPath: string,
  expectedOccupant: string | null = ITEM,
  observed = document({ path: 'README.md' }),
) {
  return FolderSyncOperationSchema.parse({
    operationId: 'rename',
    kind: 'document_rename',
    dependsOn: [],
    guards: [],
    fromPath: observed.path,
    toPath,
    item: {
      resource: { kind: 'document', itemId: ITEM },
      expected: { kind: 'snapshot', version: documentVersion(BRAIN, observed) },
    },
    destination: {
      resource: { kind: 'path', path: toPath, parent: { kind: 'root' } },
      predicate: 'absent',
      expected: { kind: 'snapshot', version: pathVersion(BRAIN, rootPath(expectedOccupant)) },
    },
    effects: { createsFolders: [] },
  });
}

describe('a document rename to another extension or kind with the same stem', () => {
  const page = document({ path: 'README.md' });

  test('succeeds when the destination path is unoccupied', () => {
    expect(
      checkFolderSyncGuards(context(page, null), undefined, renameTo('README', null)),
    ).toBeUndefined();
    expect(
      checkFolderSyncGuards(context(page, null), undefined, renameTo('README.mdx', null)),
    ).toBeUndefined();
  });

  test('is refused when any item occupies the destination path', () => {
    expect(checkFolderSyncGuards(context(page), undefined, renameTo('README'))).toBe(
      'destination_conflict',
    );
    expect(checkFolderSyncGuards(context(page, OTHER), undefined, renameTo('README'))).toBe(
      'destination_conflict',
    );
    expect(checkFolderSyncGuards(context(page, null), undefined, renameTo('README', OTHER))).toBe(
      'destination_conflict',
    );
  });

  test('is refused when the destination is another spelling of the name', () => {
    expect(checkFolderSyncGuards(context(page), undefined, renameTo('readme'))).toBe(
      'destination_conflict',
    );
  });

  test('is refused when the destination is another page extension of the name', () => {
    expect(checkFolderSyncGuards(context(page), undefined, renameTo('README.mdx'))).toBe(
      'destination_conflict',
    );
  });

  test('is refused when the destination is a bare name that is not a text document name', () => {
    const notes = document({ path: 'Notes.md' });
    expect(checkFolderSyncGuards(context(notes), undefined, renameTo('Notes', ITEM, notes))).toBe(
      'destination_conflict',
    );
  });
});

describe('an attachment rename onto another spelling of its own name', () => {
  const photo: FolderSyncAssetObservation = {
    assetId: ITEM,
    contentRevision: 1,
    pathRevision: 2,
    deleted: false,
    parentFolderId: null,
    path: 'Photo.png',
    sha256: 'a'.repeat(64),
    digestKind: 'sha256',
    partSize: null,
    byteLength: 4,
    contentType: 'image/png',
  };
  const heldBy = (itemId: string) => ({
    parent: { kind: 'root' } as const,
    occupant: { kind: 'asset', itemId } as const,
  });
  const assetContext = (occupant: string): FolderSyncGuardContext => ({
    ...context(),
    catalog: {
      document: () => undefined,
      asset: (_transaction, assetId) => (assetId === ITEM ? photo : undefined),
      path: () => heldBy(occupant),
      ancestors: () => [],
      folderHolds: () => false,
    },
  });
  const respell = (toPath: string, expectedOccupant: string) =>
    FolderSyncOperationSchema.parse({
      operationId: 'rename',
      kind: 'asset_rename',
      dependsOn: [],
      guards: [],
      fromPath: photo.path,
      toPath,
      item: {
        resource: { kind: 'asset', itemId: ITEM },
        expected: { kind: 'snapshot', version: assetVersion(BRAIN, photo) },
      },
      destination: {
        resource: { kind: 'path', path: toPath, parent: { kind: 'root' } },
        predicate: 'absent',
        expected: { kind: 'snapshot', version: pathVersion(BRAIN, heldBy(expectedOccupant)) },
      },
      effects: { createsFolders: [] },
    });

  test('is not refused while the attachment itself holds the name', () => {
    expect(
      checkFolderSyncGuards(assetContext(ITEM), undefined, respell('photo.png', ITEM)),
    ).toBeUndefined();
  });

  test('is refused when another item holds the name', () => {
    expect(checkFolderSyncGuards(assetContext(OTHER), undefined, respell('photo.png', ITEM))).toBe(
      'destination_conflict',
    );
    expect(checkFolderSyncGuards(assetContext(OTHER), undefined, respell('photo.png', OTHER))).toBe(
      'destination_conflict',
    );
  });
});

function deleteAt(path: string, observed: FolderSyncDocumentObservation) {
  return FolderSyncOperationSchema.parse({
    operationId: 'delete',
    kind: 'document_delete',
    dependsOn: [],
    guards: [],
    path,
    item: {
      resource: { kind: 'document', itemId: ITEM },
      expected: { kind: 'snapshot', version: documentVersion(BRAIN, observed) },
    },
  });
}

describe('a document stored under the decomposed (NFD) spelling of its name', () => {
  const stored = document({
    path: 'Café.md'.normalize('NFD'),
  });

  test('is matched by the composed (NFC) spelling of its path', () => {
    expect(
      checkFolderSyncGuards(
        context(stored),
        undefined,
        deleteAt('Café.md'.normalize('NFC'), stored),
      ),
    ).toBeUndefined();
  });

  test('is not matched by a path that differs in letter case', () => {
    expect(
      checkFolderSyncGuards(
        context(stored),
        undefined,
        deleteAt('café.md'.normalize('NFC'), stored),
      ),
    ).toBe('stale_version');
  });
});

describe('a page stored under one page extension', () => {
  test('is not matched by its path with the other page extension', () => {
    const stored = document({ name: 'Guide', path: 'Guide.mdx' });
    expect(checkFolderSyncGuards(context(stored), undefined, deleteAt('Guide.md', stored))).toBe(
      'stale_version',
    );
  });

  test('is not matched by the text file path its name spells', () => {
    const stored = document({ name: 'notes.txt', path: 'notes.txt.md' });
    expect(checkFolderSyncGuards(context(stored), undefined, deleteAt('notes.txt', stored))).toBe(
      'stale_version',
    );
  });
});
