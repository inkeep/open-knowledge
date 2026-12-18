import {
  sha256Hex,
  type UploadClient,
  type UploadCompleted,
  type UploadCreateAnswer,
  type UploadPartResponse,
} from '@inkeep/openknowledge-core/uploads';
import { act, cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import {
  brainListingFake,
  expectSameAssetRequest,
  type ListedAssetReplaceStub,
  REPLACE_MODES,
  stubListedAssetReplace,
} from '@/components/listed-asset-replace.test-helper';
import { PageListProvider } from '@/components/PageListContext';
import { pageListListedRefreshAttempt } from '@/editor/page-list-cache';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { listedEntryOf } from '@/lib/listed-entry';
import { uploadedAssetItem, uploadingAssetItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';
import video from '../../../tests/stress/_fixtures/real-video.mp4?inline';
import { assetBytes, createdUploadAnswer } from '../image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  type CloudUploadConnectivity,
  createCloudUploadQueue,
} from '../image-upload/cloud-upload-queue';
import { Audio } from './Audio';
import { ASSET_LISTING_HOLD_MS } from './asset-upload-view';
import { BareImg } from './Image';
import { Video } from './Video';

vi.mock(
  '@/lib/brain-listing',
  async () => (await import('@/components/listed-asset-replace.test-helper')).brainListingFake,
);

async function serveMediaBytes() {
  onTestFinished(() => commands.stopServingPathBytes());
  await commands.servePathBytes({
    pathname: '/v1/brains/p1/assets/download',
    contentType: 'video/mp4',
    body: { base64: video.slice(video.indexOf(',') + 1) },
  });
}

interface MediaBlock {
  readonly name: string;
  readonly path: string;
  readonly block: ReactNode;
  readonly requestUrl: (container: HTMLElement) => string | null;
}

const BLOCKS: MediaBlock[] = [
  {
    name: 'image',
    path: 'assets/pic.png',
    block: <BareImg src="/assets/pic.png" alt="pic" />,
    requestUrl: (container) => container.querySelector('img')?.getAttribute('src') ?? null,
  },
  {
    name: 'video',
    path: 'assets/clip.mp4',
    block: <Video src="/assets/clip.mp4" />,
    requestUrl: (container) => container.querySelector('video')?.getAttribute('src') ?? null,
  },
  {
    name: 'video poster',
    path: 'assets/poster.png',
    block: <Video src="/assets/clip.mp4" poster="/assets/poster.png" />,
    requestUrl: (container) => container.querySelector('video')?.getAttribute('poster') ?? null,
  },
  {
    name: 'audio',
    path: 'assets/talk.mp3',
    block: <Audio src="/assets/talk.mp3" />,
    requestUrl: (container) => container.querySelector('audio')?.getAttribute('src') ?? null,
  },
];

describe.each(REPLACE_MODES)(
  '%s: an editor media block rendered before the listing first reports its asset',
  (mode) => {
    let stub: ListedAssetReplaceStub;

    beforeEach(() => {
      stub = stubListedAssetReplace(
        mode,
        Object.fromEntries(BLOCKS.map((block) => [block.path, ''])),
      );
    });

    afterEach(() => {
      cleanup();
      stub.uninstall();
    });

    test.each(BLOCKS)(
      'the $name issues no request before the first listing, first requests the version the listing reports, and requests the new bytes each time they change',
      async (media) => {
        if (mode !== 'local' && media.name !== 'image') await serveMediaBytes();
        const { container } = render(<PageListProvider>{media.block}</PageListProvider>);
        expect(
          media.requestUrl(container),
          `${media.name} request before the first listing`,
        ).toBeNull();

        await waitFor(() =>
          expect(
            media.requestUrl(container),
            `${media.name} request after the first listing`,
          ).not.toBeNull(),
        );
        const firstListed = media.requestUrl(container) ?? '';
        expect(
          new URL(firstListed, 'http://localhost').searchParams.get(
            mode === 'local' ? 'v' : 'etag',
          ),
          'the first request carries the listed version',
        ).not.toBeNull();
        expect(decodeURIComponent(firstListed), 'the first request addresses the asset').toContain(
          media.path,
        );

        stub.replaceBytes(media.path);
        await stub.announceFilesChanged();

        await waitFor(() =>
          expect(
            media.requestUrl(container),
            `${media.name} request after the bytes changed`,
          ).not.toBe(firstListed),
        );
        expectSameAssetRequest(firstListed, media.requestUrl(container) ?? '', media.path);
        const afterFirstReplace = media.requestUrl(container) ?? '';

        stub.replaceBytes(media.path);
        await stub.announceFilesChanged();

        await waitFor(() =>
          expect(
            media.requestUrl(container),
            `${media.name} request after the bytes changed again`,
          ).not.toBe(afterFirstReplace),
        );
        expectSameAssetRequest(afterFirstReplace, media.requestUrl(container) ?? '', media.path);
      },
    );
  },
);

function listedAssetRow(path: string, sha256: string) {
  const ext = path.slice(path.lastIndexOf('.'));
  return {
    kind: 'asset',
    documentPath: path,
    path,
    docExt: ext,
    assetExt: ext,
    size: 4096,
    modified: '2026-10-01T00:00:00.000Z',
    isSymlink: false,
    targetPath: null,
    assetId: `asset-${path}`,
    sha256,
  };
}

describe('cloud: an asset block mounted while the first listing is in flight', () => {
  const REPLACED_SHA = '2'.padStart(64, '0');
  let listedSha = '';
  let releaseListing: () => void = () => {};

  beforeEach(() => {
    listedSha = '1'.padStart(64, '0');
    const { promise: listingHeld, resolve } = Promise.withResolvers<void>();
    releaseListing = resolve;
    window.history.replaceState(null, '', '/projects/p1/');
    __resetDocumentListInflightForTests();
    brainListingFake.listBrainEntries.mockImplementation(async () => {
      await listingHeld;
      return listingOf(BLOCKS.map((block) => listedAssetRow(block.path, listedSha)));
    });
  });

  afterEach(() => {
    cleanup();
    releaseListing();
    brainListingFake.listBrainEntries.mockReset();
    window.history.replaceState(null, '', '/');
    __resetDocumentListInflightForTests();
  });

  test.each(BLOCKS.filter((block) => block.name === 'image' || block.name === 'video'))(
    'the $name requests nothing until the first listing lands, so a replace before it is served at the new version',
    async (media) => {
      if (media.name === 'video') await serveMediaBytes();
      const { container } = render(<PageListProvider>{media.block}</PageListProvider>);
      await waitFor(() => expect(brainListingFake.listBrainEntries).toHaveBeenCalled());
      expect(
        media.requestUrl(container),
        `${media.name} request while the first listing is in flight`,
      ).toBeNull();

      listedSha = REPLACED_SHA;
      await act(async () => {
        releaseListing();
      });

      await waitFor(() =>
        expect(
          media.requestUrl(container),
          `${media.name} request after the first listing`,
        ).not.toBeNull(),
      );
      const first = new URL(media.requestUrl(container) ?? '', 'http://localhost');
      expect(first.searchParams.get('etag'), 'the version on the first request').toBe(REPLACED_SHA);
      expect(decodeURIComponent(first.href), 'the first request addresses the asset').toContain(
        media.path,
      );
    },
  );

  test.each(BLOCKS.filter((block) => block.name === 'image' || block.name === 'video'))(
    'the $name is requested at its plain path once the first listing has stalled for the hold bound, and at the listed version once that listing lands',
    async (media) => {
      if (media.name === 'video') await serveMediaBytes();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let container: HTMLElement;
      try {
        container = render(<PageListProvider>{media.block}</PageListProvider>).container;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(ASSET_LISTING_HOLD_MS - 1);
        });
        expect(
          media.requestUrl(container),
          `${media.name} request just before the hold bound`,
        ).toBeNull();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
      } finally {
        vi.useRealTimers();
      }
      const stalled = media.requestUrl(container);
      expect(stalled, `${media.name} request once the hold bound passed`).not.toBeNull();
      expect(
        requestVersion(stalled),
        'the request while the first listing is stalled carries no version',
      ).toBeNull();
      expect(decodeURIComponent(stalled ?? ''), 'the request addresses the asset').toContain(
        media.path,
      );

      await act(async () => {
        releaseListing();
      });
      await waitFor(() =>
        expect(
          new URL(media.requestUrl(container) ?? '', 'http://localhost').searchParams.get('etag'),
          `${media.name} request once the stalled listing lands`,
        ).toBe(listedSha),
      );
    },
  );

  test('an image whose path changes while the first listing is stalled waits the full hold bound for its new path', async () => {
    const imageSrc = (container: HTMLElement) =>
      container.querySelector('img')?.getAttribute('src') ?? null;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const view = render(
        <PageListProvider>
          <BareImg src="/assets/pic.png" alt="pic" />
        </PageListProvider>,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ASSET_LISTING_HOLD_MS - 1);
      });
      view.rerender(
        <PageListProvider>
          <BareImg src="/assets/poster.png" alt="pic" />
        </PageListProvider>,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(
        imageSrc(view.container),
        'the new path once the bound of the old path has passed',
      ).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(ASSET_LISTING_HOLD_MS - 1);
      });
      const stalled = imageSrc(view.container);
      expect(stalled, 'the new path once its own bound has passed').not.toBeNull();
      expect(requestVersion(stalled), 'the stalled request carries no version').toBeNull();
      expect(decodeURIComponent(stalled ?? ''), 'the request addresses the new path').toContain(
        'assets/poster.png',
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

const UPLOADED_PATH = 'assets/clip.mp4';

function finishableUploadClient(publish: (asset: ReturnType<typeof uploadedAssetItem>) => void) {
  const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
  let sent = new Uint8Array();
  const client: UploadClient = {
    async create() {
      const created: UploadCreateAnswer = {
        ...createdUploadAnswer('u1', { path: UPLOADED_PATH, name: `/${UPLOADED_PATH}`, size: 16 }),
        mode: 'single',
        partSize: 16,
        partCount: 1,
        maxConcurrentParts: 1,
      };
      return { ok: true, status: 201, value: created };
    },
    async putPart(_uploadId, partNumber, bytes) {
      sent = bytes;
      const value: UploadPartResponse = { partNumber, size: bytes.byteLength };
      return { ok: true, status: 200, value };
    },
    get() {
      return Promise.reject(new Error('get is not part of this script'));
    },
    async complete() {
      await finished;
      const sha256 = await sha256Hex(sent);
      const etag = `"sha256-${sha256}"`;
      const asset = uploadedAssetItem(UPLOADED_PATH, {
        contentType: 'video/mp4',
        mediaKind: 'video',
        size: sent.byteLength,
        sha256,
        etag,
      });
      const value: UploadCompleted = {
        id: 'u1',
        brainId: 'project-1',
        status: 'complete',
        reason: null,
        path: UPLOADED_PATH,
        name: UPLOADED_PATH.slice(UPLOADED_PATH.lastIndexOf('/') + 1),
        size: sent.byteLength,
        mode: 'single',
        partSize: sent.byteLength,
        partCount: 1,
        maxConcurrentParts: 1,
        partsReceived: [],
        expiresAt: '2026-10-02T00:00:00.000Z',
        requestId: null,
        createdBy: { id: 'usr-test', name: '', image: null, email: '' },
        createdAt: '2026-10-01T00:00:00.000Z',
        result: {
          kind: 'asset',
          asset,
          digest: { kind: 'sha256', value: sha256 },
          storedEtag: etag,
          deduped: false,
          storedAssetReason: null,
        },
      };
      publish(asset);
      return { ok: true, status: 200, value };
    },
    end() {
      return Promise.reject(new Error('end is not part of this script'));
    },
    delete() {
      return Promise.reject(new Error('delete is not part of this script'));
    },
  };
  return { client, finish };
}

const ONLINE: CloudUploadConnectivity = {
  isOnline: () => true,
  onOnline: () => () => undefined,
};

describe('cloud: the uploader of a video the listing reported in flight', () => {
  let rows: ReturnType<typeof listedEntryOf>[] = [];

  async function announceFilesChanged() {
    const before = pageListListedRefreshAttempt();
    act(() => emitDocumentsChanged(['files']));
    await waitFor(() => expect(pageListListedRefreshAttempt()).toBeGreaterThan(before));
  }

  beforeEach(() => {
    rows = [];
    window.history.replaceState(null, '', '/projects/p1/');
    __resetDocumentListInflightForTests();
    __resetCloudUploadQueueForTests();
    brainListingFake.listBrainEntries.mockImplementation(async () => listingOf(rows));
  });

  afterEach(() => {
    cleanup();
    brainListingFake.listBrainEntries.mockReset();
    window.history.replaceState(null, '', '/');
    __resetDocumentListInflightForTests();
    __resetCloudUploadQueueForTests();
  });

  test('requests the same asset when the listing reports the completed file, and requests the new bytes once they change', async () => {
    await serveMediaBytes();
    const bytes = assetBytes('mp4', 16);
    const sha256 = await sha256Hex(bytes);
    rows = [listedEntryOf(uploadingAssetItem(UPLOADED_PATH, 'uploading', { size: bytes.length }))];
    const { client, finish } = finishableUploadClient((asset) => {
      rows = [listedEntryOf(asset)];
    });
    const queue = createCloudUploadQueue({
      client,
      newId: () => 'job-1',
      connectivity: ONLINE,
    });
    __resetCloudUploadQueueForTests(queue);
    const upload = queue.enqueue(new File([bytes], 'clip.mp4', { type: 'video/mp4' }), {
      parentPath: 'notes.md',
    });
    const beforeMount = pageListListedRefreshAttempt();
    const { container } = render(
      <PageListProvider>
        <Video src={`/${UPLOADED_PATH}`} />
      </PageListProvider>,
    );
    const videoSrc = () => container.querySelector('video')?.getAttribute('src') ?? null;
    const request = `/v1/brains/p1/assets/download?path=${encodeURIComponent(`/${UPLOADED_PATH}`)}`;
    const completedRequest = `${request}&etag=${encodeURIComponent(`"sha256-${sha256}"`)}`;

    try {
      await waitFor(() => expect(pageListListedRefreshAttempt()).toBeGreaterThan(beforeMount));
      expect(videoSrc(), 'the video waits while the upload is in flight').toBeNull();
    } finally {
      await act(async () => {
        finish();
        await upload.settled;
      });
    }
    expect(videoSrc(), 'the completed upload requests its file before the listing refreshes').toBe(
      request,
    );

    await announceFilesChanged();
    expect(videoSrc(), 'the listing confirms the version of the uploaded bytes').toBe(
      completedRequest,
    );
    await announceFilesChanged();
    expect(videoSrc(), 'an unchanged listing keeps the same request').toBe(completedRequest);

    const replacement = assetBytes('mp4', bytes.length + 1);
    const replacementSha = await sha256Hex(replacement);
    const replacementEtag = `"sha256-${replacementSha}"`;
    rows = [
      listedEntryOf(
        uploadedAssetItem(UPLOADED_PATH, {
          contentType: 'video/mp4',
          mediaKind: 'video',
          size: replacement.length,
          sha256: replacementSha,
          etag: replacementEtag,
        }),
      ),
    ];
    await announceFilesChanged();
    expect(videoSrc(), 'the replacement requests its new version').toBe(
      `${request}&etag=${encodeURIComponent(replacementEtag)}`,
    );
  });
});

function requestVersion(src: string | null): string | null {
  return src === null ? null : versionNamedBy(new URL(src, 'http://localhost'));
}

function versionNamedBy(url: URL): string | null {
  return url.searchParams.get('etag') ?? url.searchParams.get('v');
}
