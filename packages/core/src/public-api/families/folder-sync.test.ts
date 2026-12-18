import { describe, expect, test } from 'vitest';
import { resourceIdFromUuid } from '../../resource-id-format.ts';
import { publicApiContract } from '../contract.ts';
import { BRAIN_ACCESS_CAUSE_CODES } from '../errors/causes/brain.ts';
import { listPublicApiProcedures } from '../procedures.ts';
import {
  FolderSyncGuardResourceSchema,
  FolderSyncOperationSchema,
  FolderSyncPathSchema,
  FolderSyncReceiptSchema,
  getFolderSyncBatch,
  readFolderSyncRefusal,
} from './folder-sync.ts';

const ITEM = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01';

const deletion = {
  operationId: 'delete-a',
  kind: 'document_delete',
  dependsOn: [],
  guards: [],
  path: 'a.md',
  item: {
    resource: { kind: 'document', itemId: ITEM },
    expected: { kind: 'snapshot', version: 'v0' },
  },
};

describe('FolderSyncPathSchema', () => {
  test('accepts exact normalized brain-relative paths', () => {
    for (const path of [
      'a.md',
      'notes/plan.md',
      'Café/naïve.md',
      'a b/c.png',
      'c\\d.txt',
      'bell\u0007.txt',
    ])
      expect(FolderSyncPathSchema.safeParse(path).success, path).toBe(true);
  });

  test('refuses paths that do not name one exact location', () => {
    for (const path of [
      '',
      '/a.md',
      'a/',
      'a//b.md',
      './a.md',
      'a/../b.md',
      'a\u0000.md',
      'Café.md',
    ])
      expect(FolderSyncPathSchema.safeParse(path).success, JSON.stringify(path)).toBe(false);
  });
});

describe('FolderSyncOperationSchema', () => {
  test('accepts a fully conditioned operation', () => {
    expect(FolderSyncOperationSchema.parse(deletion)).toEqual(deletion);
  });

  test('refuses instead of stripping unknown keys or missing conditions', () => {
    const { item: _item, ...unguarded } = deletion;
    for (const candidate of [
      { ...deletion, extra: true },
      { ...deletion, item: { ...deletion.item, extra: true } },
      unguarded,
      {
        ...deletion,
        guards: [{ resource: { kind: 'namespace' }, expected: deletion.item.expected }],
      },
      {
        ...deletion,
        guards: [{ resource: { kind: 'path', path: 'a.md' }, expected: deletion.item.expected }],
      },
      { ...deletion, item: { ...deletion.item, expected: { kind: 'latest' } } },
      {
        ...deletion,
        item: { ...deletion.item, expected: { kind: 'snapshot', version: 'has space' } },
      },
      { ...deletion, kind: 'document-move' },
      { ...deletion, operationId: '-leading-dash' },
    ])
      expect(
        FolderSyncOperationSchema.safeParse(candidate).success,
        JSON.stringify(candidate),
      ).toBe(false);
  });

  test('requires exact intended content and destination absence for a create', () => {
    const create = {
      operationId: 'create-a',
      kind: 'asset_create',
      dependsOn: [],
      guards: [],
      path: 'a.png',
      destination: {
        resource: { kind: 'path', path: 'a.png', parent: { kind: 'root' } },
        predicate: 'absent',
        expected: { kind: 'snapshot', version: 'absent' },
      },
      effects: { createsFolders: [] },
      content: { digest: `sha256:${'f'.repeat(64)}`, length: 3, contentType: 'image/png' },
    };
    expect(FolderSyncOperationSchema.safeParse(create).success).toBe(true);
    const { contentType: _type, ...untyped } = create.content;
    for (const candidate of [
      { ...create, content: untyped },
      { ...create, content: { ...create.content, digest: 'abc' } },
      { ...create, destination: { ...create.destination, predicate: 'present' } },
      { ...create, effects: { createsFolders: [], rewritesReferences: true } },
      { ...create, effects: undefined },
    ])
      expect(
        FolderSyncOperationSchema.safeParse(candidate).success,
        JSON.stringify(candidate),
      ).toBe(false);
  });
});

test('an attachment create or rename destination may hold a backslash for the naming rules to judge, and a document one may not', () => {
  const named = 'c\\d.md';
  const destination = {
    resource: { kind: 'path', path: named, parent: { kind: 'root' } },
    predicate: 'absent',
    expected: { kind: 'snapshot', version: 'absent' },
  };
  const { item, ...unguarded } = deletion;
  const create = { ...unguarded, path: named, destination, effects: { createsFolders: [] } };
  const assetCreate = {
    ...create,
    kind: 'asset_create',
    content: { digest: `sha256:${'f'.repeat(64)}`, length: 3, contentType: 'text/markdown' },
  };
  const documentCreate = {
    ...create,
    kind: 'document_create',
    content: { digest: `sha256:${'f'.repeat(64)}`, length: 3 },
  };
  const rename = { ...deletion, fromPath: 'a.md', toPath: named, destination };
  const { path: _path, ...renameFields } = rename;
  const documentRename = {
    ...renameFields,
    kind: 'document_rename',
    effects: { createsFolders: [] },
  };
  const assetRename = {
    ...documentRename,
    kind: 'asset_rename',
    item: { ...item, resource: { kind: 'asset', itemId: ITEM } },
  };

  for (const operation of [assetCreate, assetRename])
    expect(FolderSyncOperationSchema.safeParse(operation).success, operation.kind).toBe(true);
  for (const operation of [documentCreate, documentRename])
    expect(FolderSyncOperationSchema.safeParse(operation).success, operation.kind).toBe(false);
});

test('an attachment create or update may say whether the file is executable, and no other operation may', () => {
  const content = { digest: `sha256:${'f'.repeat(64)}`, length: 3, contentType: 'image/png' };
  const destination = {
    resource: { kind: 'path', path: 'run.sh', parent: { kind: 'root' } },
    predicate: 'absent',
    expected: { kind: 'snapshot', version: 'absent' },
  };
  const { item: _item, ...unguarded } = deletion;
  const assetCreate = {
    ...unguarded,
    kind: 'asset_create',
    path: 'run.sh',
    destination,
    effects: { createsFolders: [] },
    content,
  };
  const assetUpdate = { ...deletion, kind: 'asset_update', path: 'run.sh', content };
  for (const operation of [assetCreate, assetUpdate]) {
    expect(FolderSyncOperationSchema.safeParse(operation).success, operation.kind).toBe(true);
    for (const executable of [true, false])
      expect(FolderSyncOperationSchema.parse({ ...operation, executable })).toMatchObject({
        executable,
      });
    expect(
      FolderSyncOperationSchema.safeParse({ ...operation, executable: 'yes' }).success,
      operation.kind,
    ).toBe(false);
  }
  const documentContent = { digest: `sha256:${'e'.repeat(64)}`, length: 10 };
  const others = [
    deletion,
    { ...deletion, kind: 'asset_delete', path: 'run.sh' },
    { ...deletion, kind: 'document_update', content: documentContent },
    {
      ...assetCreate,
      kind: 'document_create',
      path: 'a.md',
      destination: { ...destination, resource: { ...destination.resource, path: 'a.md' } },
      content: documentContent,
    },
  ];
  for (const operation of others) {
    expect(FolderSyncOperationSchema.safeParse(operation).success, operation.kind).toBe(true);
    expect(
      FolderSyncOperationSchema.safeParse({ ...operation, executable: true }).success,
      operation.kind,
    ).toBe(false);
  }
});

test('a document mode change carries its path, item guard and executable bit, and no content', () => {
  const modeChange = { ...deletion, kind: 'document_mode', executable: true };
  expect(FolderSyncOperationSchema.parse(modeChange)).toEqual(modeChange);
  expect(FolderSyncOperationSchema.parse({ ...modeChange, executable: false })).toMatchObject({
    executable: false,
  });
  const { executable: _executable, ...withoutBit } = modeChange;
  const { item: _item, ...unguarded } = modeChange;
  for (const candidate of [
    withoutBit,
    unguarded,
    { ...modeChange, executable: 'yes' },
    { ...modeChange, content: { digest: `sha256:${'e'.repeat(64)}`, length: 10 } },
  ])
    expect(FolderSyncOperationSchema.safeParse(candidate).success, JSON.stringify(candidate)).toBe(
      false,
    );
});

test('a link create whose target is absolute on any supported system is refused', () => {
  const create = {
    operationId: 'create-link',
    kind: 'symlink_create',
    dependsOn: [],
    guards: [],
    path: 'notes/key.md',
    destination: {
      resource: { kind: 'path', path: 'notes/key.md', parent: { kind: 'root' } },
      predicate: 'absent',
      expected: { kind: 'snapshot', version: 'absent' },
    },
    effects: { createsFolders: [] },
    target: '../docs/a.md',
  };
  expect(FolderSyncOperationSchema.safeParse(create).success).toBe(true);
  for (const target of ['/etc/passwd', 'C:/Users/x/.ssh/id_ed25519', 'c:id_ed25519'])
    expect(FolderSyncOperationSchema.safeParse({ ...create, target }).success, target).toBe(false);
});

test('reads folder sync refusals only when they match the shared contract', () => {
  const refusal = { reason: 'unavailable', retryable: true, cause: 'storage' };
  expect(readFolderSyncRefusal(refusal)).toEqual(refusal);
  for (const invalid of [
    undefined,
    null,
    {},
    { ...refusal, reason: 'unknown' },
    { ...refusal, retryable: 'true' },
    { ...refusal, cause: 'unknown' },
  ])
    expect(readFolderSyncRefusal(invalid)).toBeUndefined();
});

test('receipts also identify links and folders, but item guards accept only documents and assets', () => {
  const receipt = {
    item: { kind: 'canvas', itemId: ITEM },
    result: { state: 'present', path: 'board.canvas', version: 'v1' },
    produced: [],
    commitId: 'commit-1',
  };
  expect(FolderSyncReceiptSchema.safeParse(receipt).success).toBe(false);
  for (const kind of ['document', 'asset', 'symlink', 'folder'] as const) {
    const item = { kind, itemId: resourceIdFromUuid(kind, ITEM) };
    expect(FolderSyncReceiptSchema.parse({ ...receipt, item }).item).toEqual(item);
    expect(FolderSyncGuardResourceSchema.safeParse(item).success).toBe(
      kind === 'document' || kind === 'asset',
    );
  }
});

test('a staging batch reads as staging even when a newer server adds the fields of an executable batch', () => {
  const [batchSchema] = getFolderSyncBatch['~orpc'].outputSchemas ?? [];
  if (batchSchema === undefined) throw new Error('the batch read declares no output');
  const executableFields = {
    kind: 'staging' as const,
    batchId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a06',
    bindingId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a04',
    incarnationId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a05',
    sequence: 1,
    manifestHash: `sha256:${'a'.repeat(64)}`,
    status: 'staging',
    reviewId: 'review-1',
    operations: [],
  };
  const counters = { operationCount: 3, pagesReceived: 1 };
  expect(batchSchema['~standard'].validate({ ...executableFields, ...counters })).toMatchObject({
    value: { kind: 'staging', status: 'staging', pagesReceived: 1 },
  });
  expect(batchSchema['~standard'].validate(executableFields)).toHaveProperty('issues');
});

describe('the errors each folder sync operation declares', () => {
  const READS = new Set([
    'brains_folderSync_capabilities_get',
    'brains_folderSync_bindings_snapshot_get',
    'brains_folderSync_batches_get',
  ]);
  const procedures = listPublicApiProcedures({
    brains: { folderSync: publicApiContract.brains.folderSync },
  });
  const declared = (errorMap: object) => Object.keys(errorMap).toSorted();

  test.each(procedures.map(({ route, procedure }) => [route.operationId, procedure] as const))(
    '%s declares the brain access causes a Cloud request can reach: role and access currency, and a read-only workspace only on a write',
    (operationId, procedure) => {
      const brainAccess = declared(procedure['~orpc'].errorMap).filter((code) =>
        (BRAIN_ACCESS_CAUSE_CODES as readonly string[]).includes(code),
      );
      expect(brainAccess).toEqual(
        READS.has(String(operationId))
          ? ['BRAIN_ACTION_STALE', 'BRAIN_ACTION_SUPERSEDED', 'INSUFFICIENT_ROLE']
          : [
              'BRAIN_ACTION_STALE',
              'BRAIN_ACTION_SUPERSEDED',
              'INSUFFICIENT_ROLE',
              'WORKSPACE_READ_ONLY',
            ],
      );
    },
  );

  test('execute declares the two admission refusals it can answer and not the operation-required one uploads use', () => {
    const codes = declared(publicApiContract.brains.folderSync.batches.execute['~orpc'].errorMap);
    expect(codes).toEqual(
      expect.arrayContaining(['UPGRADE_REQUIRED', 'FOLDER_SYNC_BINDING_NOT_CURRENT']),
    );
    expect(codes).not.toContain('FOLDER_SYNC_OPERATION_REQUIRED');
  });
});
