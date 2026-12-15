import { expect, test } from 'vitest';
import { publicApiContract } from './contract.ts';
import { FolderSyncOperationSchema } from './families/folder-sync.ts';
import {
  type FolderSyncAssetPublicationOperation,
  folderSyncUploadRequest,
} from './folder-sync-client.ts';

const association = {
  bindingId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01',
  incarnationId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a02',
  batchId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a03',
  operationId: 'create-a',
};

const operation = FolderSyncOperationSchema.parse({
  operationId: 'create-a',
  kind: 'asset_create',
  dependsOn: [],
  guards: [],
  path: 'images/a.png',
  destination: {
    resource: { kind: 'path', path: 'images/a.png', parent: { kind: 'root' } },
    predicate: 'absent',
    expected: { kind: 'snapshot', version: 'absent' },
  },
  effects: { createsFolders: ['images'] },
  content: { digest: `sha256:${'f'.repeat(64)}`, length: 3, contentType: 'image/png' },
}) as FolderSyncAssetPublicationOperation;

const [createInput] = publicApiContract.brains.uploads.create['~orpc'].inputSchemas ?? [];
if (createInput === undefined) throw new Error('brains.uploads.create declares no input schema');

function acceptedByCreate(request: object): boolean {
  const result = createInput['~standard'].validate({
    brainId: '00000000-0000-4000-8000-000000000002',
    ...request,
  });
  if (result instanceof Promise)
    throw new Error('the upload create input schema validates asynchronously');
  return result.issues === undefined;
}

test('a folder sync asset publication stages its bytes through a folder_sync create the API accepts', () => {
  const request = folderSyncUploadRequest(operation, association);

  expect(request).toEqual({
    target: { kind: 'folder_sync', name: 'a.png', operation: association },
    size: 3,
    contentType: 'image/png',
    sha256: 'f'.repeat(64),
  });
  expect(acceptedByCreate(request)).toBe(true);
});
