import type { UploadListQuery, UploadPage } from '@inkeep/openknowledge-core/uploads';
import { sha256Hex } from '@inkeep/openknowledge-core/uploads';
import { afterEach, expect, test, vi } from 'vitest';
import {
  assetBytes,
  lifecycleCloud,
  testUploadClient,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import type {
  CloudUploadHandle,
  CloudUploadQueue,
  CloudUploadResult,
} from '@/editor/image-upload/cloud-upload-queue';
import { enqueueUploadRequestAttempt, landedForUploadRequest } from './upload-request-attempt';

function queueSettling(result: CloudUploadResult): CloudUploadQueue {
  const handle: CloudUploadHandle = {
    id: 'q1',
    settled: Promise.resolve(result),
    cancel: () => undefined,
  };
  return { enqueue: () => handle } as unknown as CloudUploadQueue;
}

function breadcrumbs(info: ReturnType<typeof vi.spyOn>, event: string): Record<string, unknown>[] {
  return info.mock.calls
    .map(([line]) => (typeof line === 'string' && line.startsWith('{') ? JSON.parse(line) : null))
    .filter((line): line is Record<string, unknown> => line?.event === event);
}

afterEach(() => {
  vi.restoreAllMocks();
});

test('a file sent from the upload page logs its attempt and where it was stored', async () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  const queue = queueSettling({
    kind: 'done',
    path: 'inbox/gate.png',
    src: 'gate.png',
    deduped: false,
  });

  const handle = enqueueUploadRequestAttempt(queue, new File(['png'], 'gate.png'), {
    page: { requestId: 'request-1', folder: 'inbox' },
    name: '',
    forRequest: true,
  });
  await handle.settled;

  await vi.waitFor(() => expect(breadcrumbs(info, 'ok-upload-stored')).toHaveLength(1));
  const [attempt] = breadcrumbs(info, 'ok-upload-attempt');
  expect(attempt).toEqual(
    expect.objectContaining({ entry: 'upload-page', targetFolder: 'inbox', assetName: 'gate.png' }),
  );
  expect(breadcrumbs(info, 'ok-upload-stored')).toEqual([
    expect.objectContaining({
      uploadId: attempt?.uploadId,
      route: 'cloud',
      assetPath: 'inbox/gate.png',
    }),
  ]);
});

test.each(['cancelled', 'ended'] as const)(
  'a file the upload page sees %s logs that reason, joined to its attempt',
  async (kind) => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    const handle = enqueueUploadRequestAttempt(
      queueSettling({ kind }),
      new File(['png'], 'gate.png'),
      { page: { requestId: 'request-1' }, name: 'scan.png', forRequest: false },
    );
    await handle.settled;

    await vi.waitFor(() => expect(breadcrumbs(info, 'ok-upload-failed')).toHaveLength(1));
    const [attempt] = breadcrumbs(info, 'ok-upload-attempt');
    expect(attempt).toEqual(expect.objectContaining({ entry: 'upload-page', targetFolder: '' }));
    expect(breadcrumbs(info, 'ok-upload-failed')).toEqual([
      expect.objectContaining({ uploadId: attempt?.uploadId, route: 'cloud', reason: kind }),
    ]);
  },
);

test('a request reads as landed only once the upload made for it completes, with its path and name', async () => {
  const client = testUploadClient(lifecycleCloud({ folder: 'inbox' }).fetch);
  const requestId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const bytes = assetBytes('png', 600);
  const sha256 = await sha256Hex(bytes);
  expect(await landedForUploadRequest(client, requestId)).toBeUndefined();

  const created = await client.create(
    {
      target: { kind: 'new', name: 'receipt.png' },
      size: bytes.byteLength,
      contentType: 'image/png',
      sha256,
    },
    { requestId },
  );
  if (!created.ok || created.value.kind !== 'upload') throw new Error('expected a created upload');
  expect((await client.putPart(created.value.id, 1, bytes, { sha256 })).ok).toBe(true);
  expect(await landedForUploadRequest(client, requestId)).toBeUndefined();

  expect((await client.complete(created.value.id)).ok).toBe(true);
  expect(await landedForUploadRequest(client, requestId)).toEqual({
    path: 'inbox/receipt.png',
    name: 'receipt.png',
  });
});

type ListedUpload = UploadPage['items'][number];

function listedUpload(status: ListedUpload['status'], name: string): ListedUpload {
  return { status, name, path: `inbox/${name}` } as ListedUpload;
}

function pagedListClient(pages: readonly UploadPage[]) {
  const queries: UploadListQuery[] = [];
  return {
    queries,
    async list(query: UploadListQuery) {
      queries.push(query);
      const index = query.cursor === undefined ? 0 : Number(query.cursor);
      const page = pages[index];
      if (page === undefined) throw new Error(`no page at cursor ${query.cursor}`);
      return { ok: true as const, value: page };
    },
  };
}

test('a request reads as landed when its completed upload sits past a first page of newer open attempts', async () => {
  const openAttempts = Array.from({ length: 50 }, (_, i) =>
    listedUpload('uploading', `retry-${i}.png`),
  );
  const client = pagedListClient([
    { items: openAttempts, nextCursor: '1' },
    { items: [listedUpload('complete', 'receipt.png')], nextCursor: null },
  ]);

  expect(await landedForUploadRequest(client, 'request-1')).toEqual({
    path: 'inbox/receipt.png',
    name: 'receipt.png',
  });
  expect(client.queries.map((query) => query.requestId)).toEqual(['request-1', 'request-1']);
});

test('a request reads as not landed when no page of its uploads holds a completed one', async () => {
  const client = pagedListClient([
    { items: [listedUpload('uploading', 'a.png')], nextCursor: '1' },
    { items: [listedUpload('uploading', 'b.png')], nextCursor: null },
  ]);

  expect(await landedForUploadRequest(client, 'request-1')).toBeUndefined();
  expect(client.queries).toHaveLength(2);
});
