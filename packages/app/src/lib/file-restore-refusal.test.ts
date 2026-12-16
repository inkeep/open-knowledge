import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { AssetItem } from '@inkeep/openknowledge-core/schemas/api';
import { expect, test } from 'vitest';
import { assertAssetReady } from '@/lib/asset-read';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { uploadingAssetItem } from '@/test-utils/file-items.test-helper';
import { fileRestoreRefusalOf } from './file-restore-refusal';

function refusalOfRead(read: AssetItem) {
  try {
    assertAssetReady(read);
  } catch (error) {
    return fileRestoreRefusalOf(error, 'read');
  }
  throw new Error('the asset read was ready');
}

test.each([
  ['incomplete', 'upload-unfinished'],
  ['uploading', 'uploading'],
] as const)(
  'a restore that reads a file whose status is %s is refused as %s',
  (status, refusal) => {
    expect(refusalOfRead(uploadingAssetItem('media/clip.mp4', status))).toBe(refusal);
  },
);

function laterOutageApi() {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () =>
      publicApiError(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', 'A_CODE_THIS_BUILD_DOES_NOT_KNOW'),
  });
}

async function failureOf(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => expect.unreachable('the call resolved'),
    (error: unknown) => error,
  );
}

test('a restore answered 503 under a code this build does not know may have applied', async () => {
  const error = await failureOf(
    laterOutageApi().brains.assets.versions.restore({
      params: { brainId: 'brain-one', assetId: 'asset-one', version: 'v-1' },
      body: { ifMatch: '"etag-one"' },
    }),
  );
  expect(fileRestoreRefusalOf(error, 'write')).toBe('unconfirmed');
});

test('the lookup before a restore, answered 503 under a code this build does not know, reads as unavailable', async () => {
  const error = await failureOf(
    laterOutageApi().brains.assets.lookup({ brainId: 'brain-one', path: 'media/clip.mp4' }),
  );
  expect(fileRestoreRefusalOf(error, 'read')).toBe('unavailable');
});
