import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { Audio } from '@/editor/components/Audio';
import { Video } from '@/editor/components/Video';
import {
  bindBrowserBrainPrincipal,
  getControlPlane,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  installOfflineAssetFallback,
  readOfflineAssetForUrl,
  saveOfflineAsset,
} from '@/lib/offline-assets';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import soundUrl from '../../tests/stress/_fixtures/real-sound.mp3?url';
import videoUrl from '../../tests/stress/_fixtures/real-video.mp4?url';
import { AssetPreview } from './AssetPreview';

vi.mock('@/editor/components/Pdf', () => ({ PdfViewer: () => null }));

const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const BYTES = Uint8Array.from(atob(PIXEL), (character) => character.charCodeAt(0));
const MEDIA = [
  { kind: 'audio', path: 'media/sound.mp3', type: 'audio/mpeg', fixture: soundUrl },
  { kind: 'video', path: 'media/video.mp4', type: 'video/mp4', fixture: videoUrl },
] as const;
const originalLocation = location.href;
let uninstall = () => {};
let finishRestores = async () => {};
let releaseSavedRead = () => {};

beforeEach(async () => {
  const brainId = crypto.randomUUID();
  history.replaceState(null, '', `/projects/${brainId}/`);
  vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 10));
  switchBrainScope({ brainPath: `/projects/${brainId}` });
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal({
    id: 'offline-reader',
    displayName: 'Offline reader',
    displayEmail: '',
    display_name: 'Offline reader',
    display_email: '',
    source: 'synthesized',
    createdAt: '2026-11-10T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  expect(getControlPlane().kind).toBe('cloud');
  await commands.servePathBytes({
    pathname: `/v1/brains/${brainId}/assets/download`,
    contentType: 'application/octet-stream',
    body: 'unavailable',
  });
});

afterEach(async () => {
  await commands.stopServingPathBytes();
  releaseSavedRead();
  uninstall();
  cleanup();
  await finishRestores();
  switchBrainScope({ brainPath: null });
  history.replaceState(null, '', originalLocation);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function settleErrorsBeforeSavedReads(beforeRead = async () => {}) {
  const open = indexedDB.open.bind(indexedDB);
  const transaction = IDBDatabase.prototype.transaction;
  const held = new WeakSet<IDBDatabase>();
  let completed = 0;
  let delivery = Promise.resolve();
  const pending = new Set<Promise<void>>();
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
    this: IDBDatabase,
    ...args
  ) {
    const tx = transaction.call(this, ...args);
    if (held.has(this) && args[1] === 'readonly' && tx.objectStoreNames.contains('assets')) {
      tx.addEventListener('complete', () => {
        completed += 1;
      });
    }
    return tx;
  });
  vi.spyOn(indexedDB, 'open').mockImplementation((...args) => {
    const request = open(...args);
    const finished = Promise.withResolvers<void>();
    pending.add(finished.promise);
    request.addEventListener('error', () => finished.resolve(), { once: true });
    request.addEventListener(
      'success',
      (event) => {
        const notify = request.onsuccess;
        if (notify === null) {
          finished.resolve();
          return;
        }
        held.add(request.result);
        event.stopImmediatePropagation();
        delivery = delivery.then(async () => {
          await act(async () => {});
          await beforeRead();
          notify.call(request, event);
          finished.resolve();
        });
      },
      { once: true },
    );
    return request;
  });
  finishRestores = async () => {
    await Promise.all(pending);
    await delivery;
  };
  return () => completed;
}

async function saveAsset(path: string, bytes: Uint8Array<ArrayBuffer> = BYTES, type = 'image/png') {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const response = new Response(bytes, { headers: { 'content-type': type } });
      Object.defineProperty(response, 'url', {
        value: new URL(String(input), location.href).href,
      });
      return response;
    }),
  );
  expect(await saveOfflineAsset({ path, version: 'saved-image', size: bytes.length })).toBe(
    'cached',
  );
  const saved = await readOfflineAssetForUrl(
    `/v1/brains/local/assets/download?${new URLSearchParams({ path })}`,
  );
  expect(saved).not.toBeNull();
  expect(new Uint8Array(await (saved as Blob).arrayBuffer())).toEqual(bytes);
}

function renderView(content: ReactNode) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }),
  );
  uninstall = installOfflineAssetFallback();
  return renderWithI18n(<div style={{ width: 400, height: 300 }}>{content}</div>);
}

function renderFile(path: string, mediaKind: 'image' | 'audio' | 'video' = 'image') {
  return renderView(<AssetPreview assetPath={path} mediaKind={mediaKind} />);
}

function expectVisibleMedia(element: Element) {
  expect(element).toBeVisible();
  expect(element.checkVisibility({ opacityProperty: true, visibilityProperty: true })).toBe(true);
}

describe('the offline file image view', () => {
  test('shows its saved image when error handling finishes before the saved read', async () => {
    await saveAsset('images/offline.png');
    const completedReads = settleErrorsBeforeSavedReads();
    renderFile('images/offline.png');

    await waitFor(() => expect(completedReads()).toBeGreaterThan(0));
    await waitFor(() => {
      const image = screen.getByRole<HTMLImageElement>('img', { name: 'offline.png' });
      expect(image.complete).toBe(true);
      expect(image.naturalWidth).toBe(1);
      expectVisibleMedia(image);
    });
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  test('shows Retry and Download when no saved image exists', async () => {
    const completedReads = settleErrorsBeforeSavedReads();
    renderFile('images/missing.png');

    expect(await screen.findByRole('button', { name: 'Retry' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Download' })).toBeVisible();
    expect(completedReads()).toBeGreaterThan(0);
    expect(screen.queryByRole('img', { name: 'missing.png' })).toBeNull();
  });

  test('shows Retry and Download when saved bytes cannot be decoded', async () => {
    await saveAsset('images/corrupt.png', new Uint8Array([1, 2, 3]));
    const completedReads = settleErrorsBeforeSavedReads();
    renderFile('images/corrupt.png');

    expect(await screen.findByRole('button', { name: 'Retry' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Download' })).toBeVisible();
    expect(completedReads()).toBeGreaterThan(0);
    expect(screen.queryByRole('img', { name: 'corrupt.png' })).toBeNull();
  });
});

describe.each(MEDIA)('the offline file $kind view', ({ kind, path, type, fixture }) => {
  test('shows its saved media when error handling finishes before the saved read', async () => {
    const response = await fetch(fixture);
    const bytes = new Uint8Array(await response.arrayBuffer());
    await saveAsset(path, bytes, type);
    const completedReads = settleErrorsBeforeSavedReads();
    const view = renderFile(path, kind);

    await waitFor(() => expect(completedReads()).toBeGreaterThan(0));
    await waitFor(() => {
      const media = view.container.querySelector(kind);
      expect(media).toBeInstanceOf(HTMLMediaElement);
      expect((media as HTMLMediaElement).readyState).toBeGreaterThanOrEqual(
        HTMLMediaElement.HAVE_METADATA,
      );
      expectVisibleMedia(media as HTMLMediaElement);
    });
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  test('shows Retry and Download when no saved media exists', async () => {
    const completedReads = settleErrorsBeforeSavedReads();
    const view = renderFile(path, kind);

    await waitFor(() => expect(completedReads()).toBeGreaterThan(0));
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Download' })).toBeVisible();
    expect(completedReads()).toBeGreaterThan(0);
    expect(view.container.querySelector(kind)).toBeNull();
  });

  test('shows saved media in its page embed before terminal error handling', async () => {
    const response = await fetch(fixture);
    const bytes = new Uint8Array(await response.arrayBuffer());
    await saveAsset(path, bytes, type);
    const completedReads = settleErrorsBeforeSavedReads();
    const src = `/${path}`;
    const view = renderView(kind === 'audio' ? <Audio src={src} /> : <Video src={src} />);
    expect(view.container.querySelector(kind)).toHaveAttribute('src', assetHref(src));

    await waitFor(() => expect(completedReads()).toBeGreaterThan(0));
    await waitFor(() => {
      const media = view.container.querySelector(kind);
      expect(media).toBeInstanceOf(HTMLMediaElement);
      expect((media as HTMLMediaElement).readyState).toBeGreaterThanOrEqual(
        HTMLMediaElement.HAVE_METADATA,
      );
      expectVisibleMedia(media as HTMLMediaElement);
    });
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});

describe('an offline image whose source changes', () => {
  test.each([
    { cached: true, outcome: 'hit' },
    { cached: false, outcome: 'miss' },
  ])('keeps the newer source after a saved $outcome completes', async ({ cached }) => {
    const path = 'images/changing.png';
    if (cached) await saveAsset(path);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    releaseSavedRead = resume.resolve;
    const completedReads = settleErrorsBeforeSavedReads(async () => {
      started.resolve();
      await resume.promise;
    });
    const next = `data:image/png;base64,${PIXEL}`;
    let lateErrors = 0;
    renderView(
      <img
        alt="changing source"
        src={assetHref(path)}
        onError={(event) => {
          if (event.currentTarget.getAttribute('src') === next) lateErrors += 1;
        }}
      />,
    );
    await started.promise;
    const image = screen.getByRole<HTMLImageElement>('img', { name: 'changing source' });
    image.src = next;
    resume.resolve();

    await waitFor(() => expect(completedReads()).toBeGreaterThan(0));
    expect(image.getAttribute('src')).toBe(next);
    await image.decode();
    expect(image.naturalWidth).toBe(1);
    expect(lateErrors).toBe(0);
  });
});
