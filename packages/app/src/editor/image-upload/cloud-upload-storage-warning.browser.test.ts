import type { StorageUsage } from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { __resetStorageUsageForTests, getStorageUsage } from '@/lib/storage-usage-store';
import type { Notice } from '@/lib/toast';
import {
  assetBytes,
  installTestCloudUploadQueue,
  lifecycleCloud,
  TEST_UPLOADS,
} from './cloud-lifecycle.test-helper.ts';
import { __resetCloudUploadQueueForTests } from './cloud-upload-queue.ts';
import { uploadFile } from './upload-file.ts';

const warnings: string[] = [];

vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show: ({ title, description, tone }: Notice) => {
        if (tone === 'warning' && typeof title === 'string')
          warnings.push(typeof description === 'string' ? `${title} ${description}` : title);
      },
    },
  };
});

const BRAIN_PATHNAME = '/projects/12345678-1234-4234-8234-123456789012';
const LIMIT = 10_000;
const WARN_AT = 8_000;

beforeEach(() => {
  window.history.replaceState(null, '', `${BRAIN_PATHNAME}#/docs/note.md`);
  installTestCloudUploadQueue();
  warnings.length = 0;
});

afterEach(() => {
  __resetCloudUploadQueueForTests();
  __resetStorageUsageForTests();
  window.history.replaceState(null, '', '/');
});

function usageAt(usedBytes: number): StorageUsage {
  return { usedBytes, reservedBytes: 0, limitBytes: LIMIT, warnAtBytes: WARN_AT };
}

function cloudAnswering(...figures: Array<number | undefined>) {
  let creates = 0;
  return lifecycleCloud({
    folder: 'assets',
    storageWarning: () => {
      const used = figures[creates++];
      return used === undefined ? undefined : usageAt(used);
    },
  });
}

function cover(name: string): File {
  return new File([assetBytes('png')], name, { type: 'image/png' });
}

async function upload(name: string): Promise<void> {
  await uploadFile(cover(name), ['image/png'], { docName: 'docs/note.md' });
}

test('an upload whose create crosses 80% of the storage limit warns once with a localized title and the English detail', async () => {
  globalThis.fetch = cloudAnswering(8_500).fetch;
  await upload('first.png');
  expect(warnings).toEqual([
    'This brain is nearly out of storage. When this upload was reserved, this brain used 8.5 KB of its 10 KB storage limit, including 0 B reserved by uploads then in progress.',
  ]);
});

test('the warning shows once per crossing: again only after usage drops below 80% and crosses back', async () => {
  globalThis.fetch = cloudAnswering(8_100, 8_600, undefined, 9_000).fetch;
  await upload('one.png');
  await upload('two.png');
  expect(warnings).toHaveLength(1);
  await upload('three.png');
  expect(warnings).toHaveLength(1);
  await upload('four.png');
  expect(warnings).toEqual([
    'This brain is nearly out of storage. When this upload was reserved, this brain used 8.1 KB of its 10 KB storage limit, including 0 B reserved by uploads then in progress.',
    'This brain is nearly out of storage. When this upload was reserved, this brain used 9 KB of its 10 KB storage limit, including 0 B reserved by uploads then in progress.',
  ]);
});

test('an upload whose create stays below 80% shows no warning and records no figure', async () => {
  const cloud = cloudAnswering(undefined);
  globalThis.fetch = cloud.fetch;
  await upload('small.png');
  expect(cloud.routes).toContain(`POST ${TEST_UPLOADS}/u1/complete`);
  expect(warnings).toEqual([]);
  expect(getStorageUsage()).toBeUndefined();
});
