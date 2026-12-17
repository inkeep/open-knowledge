import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  assetBytes,
  installTestCloudUploadQueue,
  lifecycleCloud,
} from './cloud-lifecycle.test-helper.ts';
import { __resetCloudUploadQueueForTests } from './cloud-upload-queue.ts';
import { uploadFile } from './upload-file.ts';

const BRAIN_PATHNAME = '/projects/12345678-1234-4234-8234-123456789012';
const realFetch = globalThis.fetch;

beforeEach(() => {
  window.history.replaceState(null, '', `${BRAIN_PATHNAME}#/docs/note.md`);
  installTestCloudUploadQueue();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  __resetCloudUploadQueueForTests();
  window.history.replaceState(null, '', '/');
});

function coverFile(): File {
  return new File([assetBytes('png')], 'cover.png', { type: 'image/png' });
}

test('a single-file preview refuses a cover before it reaches the network', async () => {
  const cloud = lifecycleCloud();
  globalThis.fetch = cloud.fetch;
  const pending = uploadFile(coverFile(), [], { documentPath: 'note.md', singleFile: true });
  await expect(pending).rejects.toMatchObject({ kind: 'single-file-mode' });
  expect(cloud.routes).toEqual([]);
});

test('a stored name with # or % comes back encoded so Src keeps naming the file', async () => {
  globalThis.fetch = lifecycleCloud({ folder: 'docs' }).fetch;
  const file = new File([new TextEncoder().encode('%PDF-1.4\n')], 'weekend #checklist 100%.pdf', {
    type: 'application/pdf',
  });
  const result = await uploadFile(file, ['application/pdf'], { documentPath: 'docs/note.md' });
  expect(result).toEqual({ url: '/docs/weekend %23checklist 100%25.pdf' });
});

test('a cover upload keeps the stored path as written, since cover values are paths, not URLs', async () => {
  globalThis.fetch = lifecycleCloud({ folder: 'assets/Q&A 100%' }).fetch;
  const result = await uploadFile(coverFile(), ['image/png'], {
    documentPath: 'docs/note.md',
    entry: 'cover',
  });
  expect(result).toEqual({ url: '/assets/Q&A 100%/cover.png' });
});
