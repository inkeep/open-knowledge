import type { AssetItem } from '@inkeep/openknowledge-core/schemas/api';
import { expect, test } from 'vitest';
import { assertAssetReady } from '@/lib/asset-read';
import { uploadingAssetItem } from '@/test-utils/file-items.test-helper';
import { fileRestoreRefusalOf } from './file-restore-refusal';

function refusalOfRead(read: AssetItem) {
  try {
    assertAssetReady(read);
  } catch (error) {
    return fileRestoreRefusalOf(error);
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
