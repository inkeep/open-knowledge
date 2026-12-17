import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  assetBytes,
  lifecycleCloud,
  testUploadClient,
  uploadRefusal,
} from '../image-upload/cloud-lifecycle.test-helper';
import type { CloudMarkdownImporter } from '../image-upload/cloud-markdown-import';
import type { CloudUploadConnectivity } from '../image-upload/cloud-upload-queue';

let listing: PageList = pageListDouble();
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, useOptionalPageList: () => listing };
});

const { useAssetUploadViewForPath } = await import('./asset-upload-view');
const { __resetCloudUploadQueueForTests, createCloudUploadQueue } = await import(
  '../image-upload/cloud-upload-queue'
);
const { cloudUploadRetryingPaths, cloudUploadWaitingPaths } = await import(
  '../image-upload/cloud-upload-queue-state'
);
const { startCloudSidebarUpload } = await import('@/components/file-tree-cloud-upload');

function UploadView({ path }: { path: string }) {
  return <output data-testid="upload-view">{useAssetUploadViewForPath(path).kind}</output>;
}

const shownView = () => screen.getByTestId('upload-view').textContent;

const ONLINE: CloudUploadConnectivity = { isOnline: () => true, onOnline: () => () => undefined };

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

const listedAs = (path: string, state?: 'uploading' | 'incomplete'): PageList =>
  pageListDouble({
    assetPaths: createTargetNamespace('file', [path]),
    uploadStates: new Map(state === undefined ? [] : [[path, state]]),
  });

const rateLimitedCloud = () =>
  lifecycleCloud({
    refuseCreate: () =>
      uploadRefusal('urn:openknowledge:error:rate-limited', {
        retryAfterSeconds: 60,
      }),
  });

const unavailableCloud = () =>
  lifecycleCloud({
    refuseCreate: () =>
      new Response('unavailable', { status: 503, headers: { 'retry-after': '5' } }),
  });

const pngNamed = (name: string) => new File([assetBytes('png')], name, { type: 'image/png' });

const busyImporter: CloudMarkdownImporter = {
  attachmentFolderPath: async () => './',
  importDocument: async () => ({
    ok: false,
    kind: 'unexpected',
    status: 503,
    body: 'busy',
    retryAfterMs: 5000,
  }),
};

function heldSidebarUpload(cloudFetch: typeof fetch, file: File, markdown?: CloudMarkdownImporter) {
  const queue = createCloudUploadQueue({
    client: testUploadClient(cloudFetch),
    ...(markdown === undefined ? {} : { markdown }),
    sleep: (_ms, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  });
  __resetCloudUploadQueueForTests(queue);
  onTestFinished(() => {
    queue.stopAll();
  });
  void startCloudSidebarUpload(file, 'docs').then(({ settled }) => settled.catch(() => undefined));
  return queue;
}

afterEach(() => {
  cleanup();
  __resetCloudUploadQueueForTests();
  listing = pageListDouble();
});

test('a file this tab just finished reads as ready while the listing still shows it uploading', async () => {
  const path = await uploadedHere('fresh.png');
  listing = listedAs(path, 'uploading');

  render(<UploadView path={path} />);

  expect(shownView()).toBe('ready');
});

test('a file this tab is retrying after the cloud rate-limited its create reads as retrying, as the file tree shows it', async () => {
  const queue = heldSidebarUpload(rateLimitedCloud().fetch, pngNamed('slow.png'));

  await vi.waitFor(() => expect(cloudUploadRetryingPaths(queue.jobs()).size).toBe(1));
  const [path] = [...cloudUploadRetryingPaths(queue.jobs())];
  if (path === undefined) throw new Error('expected the queue to report one retrying path');

  render(<UploadView path={path} />);

  expect(shownView()).toBe('retrying');
});

test.each([
  { listed: 'a settled file', name: 'logo.png', state: undefined, shown: 'ready' },
  {
    listed: 'a settled file whose name has a #',
    name: 'Report #3.png',
    state: undefined,
    shown: 'ready',
  },
  { listed: 'an uploading file', name: 'logo.png', state: 'uploading', shown: 'retrying' },
  { listed: 'an unfinished file', name: 'logo.png', state: 'incomplete', shown: 'retrying' },
] as const)(
  'when the listing holds $listed at the path of a create this tab is retrying, the open file reads $shown',
  async ({ name, state, shown }) => {
    const path = `docs/${name}`;
    const queue = heldSidebarUpload(rateLimitedCloud().fetch, pngNamed(name));

    await vi.waitFor(() => expect([...cloudUploadRetryingPaths(queue.jobs())]).toEqual([path]));
    listing = listedAs(path, state);

    render(<UploadView path={path} />);

    expect(shownView()).toBe(shown);
  },
);

test('when the listing holds a settled file whose name differs only by case from a create this tab is retrying, the open file reads retrying', async () => {
  const queue = heldSidebarUpload(unavailableCloud().fetch, pngNamed('logo.png'));

  await vi.waitFor(() =>
    expect([...cloudUploadRetryingPaths(queue.jobs())]).toEqual(['docs/logo.png']),
  );
  listing = listedAs('docs/Logo.png');

  render(<UploadView path="docs/logo.png" />);

  expect(shownView()).toBe('retrying');
});

test.each([
  {
    listed: 'a settled text document',
    holding: () =>
      pageListDouble({
        pageMeta: new Map([['docs/notes.json', { size: 7, modified: '', docExt: '' }]]),
      }),
  },
  {
    listed: 'a settled stored file',
    holding: () => pageListDouble({ filePaths: new Set(['docs/notes.json']) }),
  },
])(
  'when the listing holds $listed at the path of an import this tab is retrying, the open file reads ready',
  async ({ holding }) => {
    const queue = heldSidebarUpload(
      lifecycleCloud().fetch,
      new File(['{"a":1}'], 'notes.json', { type: 'application/json' }),
      busyImporter,
    );

    await vi.waitFor(() =>
      expect([...cloudUploadRetryingPaths(queue.jobs())]).toEqual(['docs/notes.json']),
    );
    listing = holding();

    render(<UploadView path="docs/notes.json" />);

    expect(shownView()).toBe('ready');
  },
);

function goOffline() {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  onTestFinished(() => online.mockRestore());
  return () => {
    online.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
  };
}

test('a file this tab is holding offline before its create was sent reads waiting for connection, as the file tree shows it, then retrying once the connection returns to a cloud that rate-limits it', async () => {
  const reconnect = goOffline();
  const queue = heldSidebarUpload(rateLimitedCloud().fetch, pngNamed('offline.png'));

  await vi.waitFor(() =>
    expect([...cloudUploadWaitingPaths(queue.jobs())]).toEqual(['docs/offline.png']),
  );
  expect(cloudUploadRetryingPaths(queue.jobs()).size).toBe(0);

  render(<UploadView path="docs/offline.png" />);

  expect(shownView()).toBe('waiting-for-connection');

  reconnect();

  await vi.waitFor(() => expect(shownView()).toBe('retrying'));
});

test('when the listing holds a settled file at the path of an upload this tab is holding offline, the open file reads ready', async () => {
  goOffline();
  const queue = heldSidebarUpload(lifecycleCloud().fetch, pngNamed('logo.png'));

  await vi.waitFor(() =>
    expect([...cloudUploadWaitingPaths(queue.jobs())]).toEqual(['docs/logo.png']),
  );
  listing = listedAs('docs/logo.png');

  render(<UploadView path="docs/logo.png" />);

  expect(shownView()).toBe('ready');
});

function UploadProgressView({ path }: { path: string }) {
  const view = useAssetUploadViewForPath(path);
  const shown =
    view.kind === 'uploading' && view.local !== undefined
      ? `uploading ${view.local.bytesSent}/${view.local.totalBytes}${view.local.completing ? ' completing' : ''}`
      : view.kind;
  return <output data-testid="upload-view">{shown}</output>;
}

test('a file this tab is sending keeps its progress while a refused part waits to retry, though the file tree reads it as retrying', async () => {
  const cloud = lifecycleCloud();
  const partRefusingFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) =>
    (init.method ?? 'GET') === 'PUT'
      ? new Response('unavailable', { status: 503, headers: { 'retry-after': '5' } })
      : cloud.fetch(input, init)) as typeof fetch;
  const queue = heldSidebarUpload(partRefusingFetch, pngNamed('sending.png'));

  await vi.waitFor(() => {
    expect([...queue.jobs().values()].map((job) => job.phase.kind)).toEqual(['uploading']);
    expect(cloudUploadRetryingPaths(queue.jobs()).size).toBe(1);
  });
  const [path] = [...cloudUploadRetryingPaths(queue.jobs())];
  if (path === undefined) throw new Error('expected the queue to report one retrying path');

  render(<UploadProgressView path={path} />);

  expect(shownView()).toMatch(/^uploading \d+\/\d+$/);
});

test('an unreachable upload part shows Waiting to upload over an uploading listing', async () => {
  const cloud = lifecycleCloud();
  let refusedParts = 0;
  const client = testUploadClient(async (input, init) => {
    if (init.method === 'PUT') {
      refusedParts += 1;
      throw new TypeError('Failed to fetch');
    }
    return cloud.fetch(input, init);
  });
  const queue = createCloudUploadQueue({
    client,
    connectivity: ONLINE,
    sleep: async () => undefined,
  });
  __resetCloudUploadQueueForTests(queue);
  const handle = queue.enqueue(pngNamed('offline.png'), {
    parentDocName: 'docs/note.md',
    folder: 'docs',
  });
  onTestFinished(() => {
    handle.cancel();
    queue.stopAll();
  });
  listing = listedAs('docs/offline.png', 'uploading');
  const { BareImg } = await import('./Image');
  renderWithI18n(<BareImg src="/docs/offline.png" />);
  const status = await screen.findByRole('status', { name: 'offline.png, Waiting to upload' });
  expect(refusedParts).toBeGreaterThan(0);
  expect(status.getAttribute('data-upload-state')).toBe('waiting-for-connection');
  expect(screen.queryByRole('progressbar')).toBeNull();
});

test('the sender can cancel the active upload over an unfinished listing', async () => {
  const cloud = lifecycleCloud();
  const part = Promise.withResolvers<void>();
  const queue = createCloudUploadQueue({
    client: testUploadClient(async (url, init) => {
      if (init.method === 'PUT') await part.promise;
      return cloud.fetch(url, init);
    }),
    connectivity: ONLINE,
  });
  __resetCloudUploadQueueForTests(queue);
  listing = listedAs('docs/sending.png', 'incomplete');
  const { BareImg } = await import('./Image');
  renderWithI18n(<BareImg src="/docs/sending.png" />);
  expect(
    screen.getByRole('status', { name: "Couldn't finish uploading sending.png" }),
  ).toBeVisible();
  const handle = queue.enqueue(pngNamed('sending.png'), {
    parentDocName: 'docs/note.md',
    folder: 'docs',
  });
  onTestFinished(async () => {
    handle.cancel();
    part.resolve();
    await handle.settled;
  });
  await vi.waitFor(() =>
    expect(queue.jobForPath('docs/sending.png')?.phase.kind).toBe('uploading'),
  );
  const strip = await screen.findByRole('status', { name: 'sending.png, Uploading' });
  expect(strip.getAttribute('data-upload-state')).toBe('uploading');
  const cancel = screen.getByRole('button', { name: 'Cancel upload of sending.png' });
  expect(cancel.textContent).toBe('Cancel');
  await userEvent.click(cancel);
  part.resolve();
  await expect(handle.settled).resolves.toEqual({ kind: 'cancelled' });
  expect(screen.queryByRole('progressbar')).toBeNull();
});
