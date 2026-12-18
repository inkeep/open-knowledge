import { cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import {
  expectSameAssetRequest,
  type ListedAssetReplaceStub,
  REPLACE_MODES,
  stubListedAssetReplace,
} from '@/components/listed-asset-replace.test-helper';
import { PageListProvider } from '@/components/PageListContext';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Audio } from './Audio';
import { BareImg } from './Image';
import { Pdf } from './Pdf';
import { Video } from './Video';

vi.mock(
  '@/lib/brain-listing',
  async () => (await import('@/components/listed-asset-replace.test-helper')).brainListingFake,
);

const pdfRequests = vi.hoisted((): string[] => []);

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.stub.mjs' },
  getDocument: ({ url }: { url: string }) => {
    pdfRequests.push(url);
    return { promise: new Promise(() => {}), destroy: async () => {} };
  },
}));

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
    name: 'image srcset candidate',
    path: 'assets/pic@2x.png',
    block: <BareImg src="/assets/pic.png" srcset="/assets/pic@2x.png 2x" alt="pic" />,
    requestUrl: (container) =>
      container.querySelector('img')?.getAttribute('srcset')?.replace(/ 2x$/, '') ?? null,
  },
  {
    name: 'video',
    path: 'assets/clip.mp4',
    block: <Video src="/assets/clip.mp4" preload="none" />,
    requestUrl: (container) => container.querySelector('video')?.getAttribute('src') ?? null,
  },
  {
    name: 'video poster',
    path: 'assets/poster.png',
    block: <Video src="/assets/clip.mp4" poster="/assets/poster.png" preload="none" />,
    requestUrl: (container) => container.querySelector('video')?.getAttribute('poster') ?? null,
  },
  {
    name: 'YouTube embed poster',
    path: 'assets/thumb.png',
    block: <Video src="https://www.youtube.com/watch?v=dQw4w9WgXcQ" poster="/assets/thumb.png" />,
    requestUrl: (container) => {
      const background =
        container.querySelector<HTMLElement>('.yt-lite')?.style.backgroundImage ?? '';
      return /url\(["']?([^"')]+)["']?\)/.exec(background)?.[1] ?? null;
    },
  },
  {
    name: 'audio',
    path: 'assets/talk.mp3',
    block: <Audio src="/assets/talk.mp3" preload="none" />,
    requestUrl: (container) => container.querySelector('audio')?.getAttribute('src') ?? null,
  },
  {
    name: 'pdf',
    path: 'assets/report.pdf',
    block: <Pdf src="/assets/report.pdf" />,
    requestUrl: () => pdfRequests.at(-1) ?? null,
  },
];

describe.each(REPLACE_MODES)(
  '%s: an editor media block whose bytes are replaced under the same path',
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
      pdfRequests.length = 0;
    });

    test.each(BLOCKS)(
      'the $name requests the new bytes of the same asset once the listing reports them, and nothing new while they are unchanged',
      async (media) => {
        if (media.name === 'YouTube embed poster') {
          await commands.servePathBytes({
            origin: 'https://i.ytimg.com',
            pathname: '/vi/dQw4w9WgXcQ/hqdefault.jpg',
            contentType: 'image/svg+xml',
            body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
          });
          onTestFinished(() => commands.stopServingPathBytes());
        }
        const { container } = renderWithI18n(<PageListProvider>{media.block}</PageListProvider>);
        await stub.announceFilesChanged();
        const before = await waitFor(() => {
          const url = media.requestUrl(container);
          if (url === null) throw new Error(`${media.name} did not render a request`);
          return url;
        });

        await stub.announceFilesChanged();
        expect(
          media.requestUrl(container),
          'a re-read with unchanged bytes keeps the request',
        ).toBe(before);

        stub.replaceBytes(media.path);
        await stub.announceFilesChanged();

        const after = await waitFor(() => {
          const url = media.requestUrl(container);
          if (url === null) throw new Error(`${media.name} lost its request after replacement`);
          expect(url, `${media.name} request after the bytes changed`).not.toBe(before);
          return url;
        });
        expectSameAssetRequest(before, after, media.path);
      },
    );
  },
);
