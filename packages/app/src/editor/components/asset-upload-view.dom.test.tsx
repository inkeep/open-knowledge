import type {
  UploadCallResult,
  UploadClient,
  UploadCompleted,
  UploadCreateAnswer,
  UploadDeleteOptions,
  UploadEndOptions,
  UploadPartResponse,
} from '@inkeep/openknowledge-core/uploads';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';

type ListingState = 'uploading' | 'incomplete';
let listing: PageList | null = null;

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    useOptionalPageList: () => listing,
  };
});

const { BareImg } = await import('./Image');
const { Video } = await import('./Video');
const { Audio } = await import('./Audio');
const { File: FileBlock } = await import('./File');
const { assetBytes, createdUploadAnswer } = await import(
  '../image-upload/cloud-lifecycle.test-helper'
);
const { createCloudUploadQueue, __resetCloudUploadQueueForTests } = await import(
  '../image-upload/cloud-upload-queue'
);

function seedListing(states: [string, ListingState][]) {
  listing = pageListDouble({
    assetPaths: new Set(states.map(([path]) => path)),
    uploadStates: new Map(states),
  });
}

function gate<T>() {
  const { promise: opened, resolve: open } = Promise.withResolvers<T>();
  return { opened, open };
}

function heldUploadClient() {
  const secondPart = gate<void>();
  const completion = gate<void>();
  const ends: [string, UploadEndOptions | undefined][] = [];
  const discards: [string, UploadDeleteOptions | undefined][] = [];
  const held = <T,>(
    opened: Promise<void>,
    signal: AbortSignal | undefined,
    value: T,
  ): Promise<UploadCallResult<T>> =>
    new Promise((resolve) => {
      signal?.addEventListener('abort', () =>
        resolve({ ok: false, kind: 'network', error: new Error('aborted') }),
      );
      void opened.then(() => resolve({ ok: true, status: 200, value }));
    });
  const client: UploadClient = {
    async create() {
      const created: UploadCreateAnswer = {
        ...createdUploadAnswer('u1', {
          path: 'assets/clip.mp4',
          name: '/assets/clip.mp4',
          size: 16,
        }),
        mode: 'parts',
        partSize: 8,
        partCount: 2,
        maxConcurrentParts: 1,
      };
      return { ok: true, status: 201, value: created };
    },
    putPart(_uploadId, partNumber, bytes, options) {
      const value: UploadPartResponse = { partNumber, size: bytes.byteLength };
      if (partNumber === 1) return Promise.resolve({ ok: true, status: 200, value });
      return held(secondPart.opened, options.signal, value);
    },
    get() {
      return Promise.reject(new Error('get is not part of this script'));
    },
    complete(_uploadId, options) {
      const value = { uploadId: 'u1' } as UploadCompleted;
      return held(completion.opened, options?.signal, value);
    },
    async end(uploadId, options) {
      ends.push([uploadId, options]);
      return { ok: false, kind: 'network', error: new Error('end is not part of this script') };
    },
    async delete(uploadId, options) {
      discards.push([uploadId, options]);
      return { ok: false, kind: 'network', error: new Error('unanswered in this script') };
    },
    usage() {
      return Promise.reject(new Error('usage is not part of this script'));
    },
  };
  return { client, ends, discards, releaseSecondPart: () => secondPart.open() };
}

function startUpload(client: UploadClient) {
  const queue = createCloudUploadQueue({ client, newId: () => 'job-1' });
  __resetCloudUploadQueueForTests(queue);
  const file = new File([assetBytes('mp4', 16)], 'clip.mp4', { type: 'video/mp4' });
  return queue.enqueue(file, { parentDocName: 'notes.md' });
}

beforeEach(() => {
  listing = null;
  __resetCloudUploadQueueForTests();
});

afterEach(() => {
  cleanup();
  __resetCloudUploadQueueForTests();
});

describe('editor media blocks render the not-ready states instead of the media', () => {
  test('a peer sees "Uploading" in every block kind, with no media element to fetch bytes', () => {
    seedListing([
      ['assets/pic.png', 'uploading'],
      ['assets/clip.mp4', 'uploading'],
      ['assets/talk.mp3', 'uploading'],
      ['assets/report.pdf', 'uploading'],
    ]);
    const { container } = render(
      <>
        <BareImg src="/assets/pic.png" />
        <Video src="/assets/clip.mp4" />
        <Audio src="/assets/talk.mp3" />
        <FileBlock src="/assets/report.pdf" />
      </>,
    );

    const placeholders = screen.getAllByTestId('asset-upload-placeholder');
    expect(placeholders.map((node) => node.getAttribute('data-upload-state'))).toEqual([
      'uploading',
      'uploading',
      'uploading',
      'uploading',
    ]);
    expect(placeholders.map((node) => node.textContent)).toEqual([
      'Uploading',
      'Uploading',
      'Uploading',
      'Uploading',
    ]);
    expect(container.querySelectorAll('img, video, audio, a[href]')).toHaveLength(0);
    expect(screen.queryByTestId('asset-upload-progress')).toBeNull();
    expect(screen.queryByTestId('asset-upload-cancel')).toBeNull();
  });

  test('a ready asset renders its media element with its src in every block kind', () => {
    seedListing([]);
    const { container } = render(
      <>
        <BareImg src="/assets/pic.png" />
        <Video src="/assets/clip.mp4" />
        <Audio src="/assets/talk.mp3" />
        <FileBlock src="/assets/report.pdf" />
      </>,
    );

    expect(screen.queryByTestId('asset-upload-placeholder')).toBeNull();
    expect(container.querySelector('img')?.getAttribute('src')).toBe('/assets/pic.png');
    expect(container.querySelector('video')?.getAttribute('src')).toBe('/assets/clip.mp4');
    expect(container.querySelector('audio')?.getAttribute('src')).toBe('/assets/talk.mp3');
    expect(container.querySelector('a.ok-file-attachment')?.getAttribute('href')).toBe(
      '/assets/report.pdf',
    );
  });

  test('a mounted video swaps the placeholder for the player when the upload completes', () => {
    seedListing([['assets/clip.mp4', 'uploading']]);
    const { container, rerender } = render(<Video src="/assets/clip.mp4" />);
    expect(container.querySelector('video')).toBeNull();

    seedListing([]);
    rerender(<Video src="/assets/clip.mp4" />);

    expect(screen.queryByTestId('asset-upload-placeholder')).toBeNull();
    expect(container.querySelector('video')?.getAttribute('src')).toBe('/assets/clip.mp4');
  });
});

describe('the uploader sees its own upload over the listing', () => {
  test('progress counts bytes sent, and Cancel ends the job cancelled and discards the upload', async () => {
    seedListing([['assets/clip.mp4', 'uploading']]);
    const { client, ends, discards } = heldUploadClient();
    const handle = startUpload(client);
    render(<Video src="/assets/clip.mp4" />);

    await waitFor(() => {
      expect(screen.getByTestId('asset-upload-progress').getAttribute('aria-valuenow')).toBe('50');
    });
    const progress = screen.getByRole('progressbar', { name: 'Upload progress' });
    expect(progress.getAttribute('aria-valuemax')).toBe('100');
    expect(screen.getByTestId('asset-upload-placeholder').getAttribute('role')).toBe('status');

    fireEvent.click(screen.getByTestId('asset-upload-cancel'));

    await expect(handle.settled).resolves.toEqual({ kind: 'cancelled' });
    expect(discards).toEqual([['u1', undefined]]);
    expect(ends).toEqual([]);
    expect(screen.queryByTestId('asset-upload-progress')).toBeNull();
    expect(screen.queryByTestId('asset-upload-cancel')).toBeNull();
    expect(screen.getByTestId('asset-upload-placeholder').textContent).toBe('Uploading');
  });

  test('while the upload completes, the bar is full and Cancel is gone', async () => {
    seedListing([]);
    const { client, releaseSecondPart } = heldUploadClient();
    startUpload(client);
    render(<Video src="/assets/clip.mp4" />);
    await waitFor(() => {
      expect(screen.getByTestId('asset-upload-cancel')).not.toBeNull();
    });

    await act(async () => {
      releaseSecondPart();
    });

    await waitFor(() => {
      expect(screen.queryByTestId('asset-upload-cancel')).toBeNull();
    });
    expect(screen.getByTestId('asset-upload-progress').getAttribute('aria-valuenow')).toBe('100');
    expect(screen.getByTestId('asset-upload-placeholder').getAttribute('data-upload-state')).toBe(
      'uploading',
    );
  });
});

expectPageListDoublesToConform('useOptionalPageList');
