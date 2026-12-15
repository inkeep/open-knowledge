import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { listingOf } from '@/lib/brain-listing.test-helper';

const listBrainEntries = vi.fn();
vi.doMock('@/lib/brain-listing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/brain-listing')>();
  return { ...actual, listBrainEntries };
});

const { PageListProvider } = await import('@/components/PageListContext');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');
const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
const { loadBrainListing } = await import('@/lib/brain-listing-loader');
const { useAssetUploadViewForPath } = await import('./asset-upload-view');
const { assetBytes, lifecycleCloud, testUploadClient } = await import(
  '../image-upload/cloud-lifecycle.test-helper'
);
const { __resetCloudUploadQueueForTests, cloudUploadQueue, createCloudUploadQueue } = await import(
  '../image-upload/cloud-upload-queue'
);

await loadBrainListing();

type ListedState = 'ready' | 'uploading';

function assetRow(path: string, state: ListedState) {
  return {
    kind: 'asset',
    docName: path,
    path,
    docExt: '.png',
    assetExt: '.png',
    size: 64,
    modified: '2026-11-01T00:00:00.000Z',
    isSymlink: false,
    canonicalDocName: null,
    targetPath: null,
    assetId: `asset-${path}`,
    etag: '"sha256-listed"',
    ...(state === 'uploading' ? { state: 'uploading' } : {}),
  };
}

function listing(path: string, state: ListedState) {
  listBrainEntries.mockImplementation(async () => listingOf([assetRow(path, state)]));
}

async function uploadedHere(name: string): Promise<string> {
  const queue = createCloudUploadQueue({
    client: testUploadClient(lifecycleCloud().fetch),
    sleep: async () => undefined,
  });
  __resetCloudUploadQueueForTests(queue);
  const result = await queue.enqueue(new File([assetBytes('png')], name, { type: 'image/png' }), {
    parentDocName: 'docs/note.md',
  }).settled;
  if (result.kind !== 'done') throw new Error(`expected ${name} to finish, got ${result.kind}`);
  return result.path;
}

function UploadView({ path }: { path: string }) {
  return <output data-testid="upload-view">{useAssetUploadViewForPath(path).kind}</output>;
}

let previousUrl = '';

beforeEach(() => {
  previousUrl = window.location.href;
  window.history.replaceState(null, '', '/projects/p1/');
  setBrowserBrainId('p1');
  __resetDocumentListInflightForTests();
});

afterEach(() => {
  cleanup();
  __resetCloudUploadQueueForTests();
  __resetDocumentListInflightForTests();
  setBrowserBrainId(null);
  listBrainEntries.mockReset();
  window.history.replaceState(null, '', previousUrl);
});

test('a finished upload that no placeholder shows leaves the queue once a later listing reports its path', async () => {
  const path = await uploadedHere('unseen.png');
  expect(cloudUploadQueue().jobForPath(path)?.phase.kind).toBe('done');
  listing(path, 'ready');

  render(<PageListProvider>{null}</PageListProvider>);

  await expect.poll(() => listBrainEntries.mock.calls.length).toBeGreaterThan(0);
  await expect.poll(() => cloudUploadQueue().jobForPath(path)).toBeUndefined();
});

test('a finished upload cannot answer for its path over a later listing that says the path is uploading', async () => {
  const path = await uploadedHere('shared.png');
  listing(path, 'uploading');

  render(
    <PageListProvider>
      <UploadView path={path} />
    </PageListProvider>,
  );

  await expect.poll(() => listBrainEntries.mock.calls.length).toBeGreaterThan(0);
  await expect.poll(() => screen.getByTestId('upload-view').textContent).toBe('uploading');
});
