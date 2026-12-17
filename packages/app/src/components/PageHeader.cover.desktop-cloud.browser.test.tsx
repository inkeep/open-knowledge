import { HocuspocusProvider } from '@hocuspocus/provider';
import { readFmMap } from '@inkeep/openknowledge-core';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
  LOCAL_RENDER_PREFIX,
} from '@/lib/desktop-cloud-host.test-helper';
import { assetIdOf } from '@/test-utils/asset-versions-fetch.test-helper';
import { assetItem } from '@/test-utils/file-items.test-helper';
import { markContrast } from '../../tests/foundation/painted-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { applyTheme, withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';

const listBrainEntries =
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>();
vi.doMock('@/lib/brain-listing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/brain-listing')>();
  return { ...actual, listBrainEntries };
});

type ListingState = 'uploading' | 'incomplete';

let listing: PageList | null = null;
const listingListeners = new Set<() => void>();

function setListing(entries: readonly [string, ListingState | null][]): void {
  const uploadStates = new Map<string, ListingState>();
  for (const [path, state] of entries) if (state !== null) uploadStates.set(path, state);
  listing = pageListDouble({
    assetPaths: new Set(entries.map(([path]) => path)),
    uploadStates,
  });
  for (const listener of listingListeners) listener();
}

function subscribeListing(listener: () => void): () => void {
  listingListeners.add(listener);
  return () => {
    listingListeners.delete(listener);
  };
}

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    useOptionalPageList: () => useSyncExternalStore(subscribeListing, () => listing),
  };
});

const { BareImg } = await import('@/editor/components/Image');
const { AssetPreview } = await import('./AssetPreview');
const { PageHeader } = await import('./PageHeader');
const { pickPageCover } = await import('./pending-page-covers');

const SHOT = 'assets/shot.png';
const PIXEL_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const providers: HocuspocusProvider[] = [];

function pageWithCover(cover: string, icon?: string): HocuspocusProvider {
  const provider = new HocuspocusProvider({
    url: 'ws://127.0.0.1:1/collab',
    name: `cloud-cover-${providers.length}`,
  });
  providers.push(provider);
  const iconLine = icon === undefined ? '' : `icon: ${icon}\n`;
  provider.document.transact(() => {
    provider.document.getText('source').insert(0, `---\ncover: ${cover}\n${iconLine}---\n\nBody\n`);
  });
  return provider;
}

function banner(): HTMLElement {
  return screen.getByTestId('page-header-cover');
}

function coverImage(): HTMLImageElement | null {
  return banner().querySelector('img');
}

async function coverShows(link: string): Promise<void> {
  await waitFor(() => {
    const image = coverImage();
    expect(image?.getAttribute('src')).toBe(link);
    expect(image?.complete === true && image.naturalWidth > 0).toBe(true);
  });
}

function answerCoverLink(host: DesktopCloudHost): void {
  host.endpoint.answerCloud('brains.assets.lookup', () =>
    assetItem(SHOT, {
      path: SHOT,
      id: assetIdOf(SHOT),
      contentType: 'image/png',
      size: 68,
      etag: '"shot"',
      link: PIXEL_PNG,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    }),
  );
}

async function localCopyUrl(): Promise<string> {
  const canvas = new OffscreenCanvas(2, 1);
  const paint = canvas.getContext('2d');
  if (!paint) throw new Error('Cannot paint the local copy');
  paint.fillRect(0, 0, 2, 1);
  const url = URL.createObjectURL(await canvas.convertToBlob());
  onTestFinished(() => URL.revokeObjectURL(url));
  return url;
}

function renderImageHosts() {
  return {
    embed: renderWithI18n(<BareImg src={`/${SHOT}`} alt="Page photo" />).container,
    preview: renderWithI18n(<AssetPreview assetPath={SHOT} mediaKind="image" />).container,
    cover: renderWithI18n(<PageHeader provider={pageWithCover(`/${SHOT}`)} />).container,
  };
}

async function expectRenameWaiting(container: HTMLElement) {
  const status = await within(container).findByRole('status', { name: 'shot.png, Rename waiting' });
  expect(within(status).getByText('Rename waiting')).toBeVisible();
  expect(status).toHaveAccessibleDescription(
    'The new name reaches the brain once the cloud can be reached.',
  );
  expect(
    within(status).getByText('The new name reaches the brain once the cloud can be reached.'),
  ).not.toBeVisible();
}

afterEach(() => {
  cleanup();
  listing = null;
  for (const provider of providers.splice(0)) provider.destroy();
});

describe('the page cover of a Desktop drop', () => {
  let host: DesktopCloudHost;

  beforeEach(() => {
    host = installDesktopCloudHost({ bound: true });
    answerCoverLink(host);
  });

  afterEach(() => host.uninstall());

  test('an offline rename is explained in the page, preview and cover, with the local image still on the page', async () => {
    host.seed([
      {
        kind: 'status',
        relPath: SHOT,
        root: 'folder',
        status: { kind: 'pending-rename', from: 'assets/old.png' },
      },
    ]);
    const localCopy = await localCopyUrl();
    host.renderLocally({
      prefix: LOCAL_RENDER_PREFIX,
      files: [{ path: SHOT, root: 'folder', url: localCopy }],
    });
    setListing([['assets/old.png', null]]);
    const hosts = renderImageHosts();
    for (const container of Object.values(hosts)) await expectRenameWaiting(container);
    const copy = within(hosts.embed).getByTestId('asset-pending-local-copy');
    await waitFor(() => {
      const image = copy.querySelector('img');
      expect(image?.getAttribute('src')).toBe(localCopy);
      expect(image?.hidden).toBe(false);
      expect(image?.complete).toBe(true);
      expect(image?.naturalWidth).toBe(2);
      expect(within(copy).queryByRole('status', { name: 'Loading image' })).toBeNull();
    });
    expect(hosts.embed.querySelectorAll('img')).toHaveLength(1);
    expect(hosts.preview.querySelector('img')).toBeNull();
    expect(hosts.cover.querySelector('img')).toBeNull();
  });

  test('a pending delete keeps the listed cloud image available in the page, preview and cover', async () => {
    host.seed([
      { kind: 'status', relPath: SHOT, root: 'folder', status: { kind: 'pending-rename' } },
    ]);
    setListing([[SHOT, null]]);
    const hosts = renderImageHosts();
    for (const container of Object.values(hosts)) await expectRenameWaiting(container);
    act(() =>
      host.emit({
        kind: 'status',
        relPath: SHOT,
        root: 'folder',
        status: { kind: 'pending-delete' },
      }),
    );
    for (const container of Object.values(hosts)) {
      await waitFor(() => {
        const images = container.querySelectorAll('img');
        expect(images).toHaveLength(1);
        const image = images.item(0);
        expect(image.getAttribute('src')).toBe(PIXEL_PNG);
        expect(image.complete && image.naturalWidth > 0).toBe(true);
        expect(within(container).queryByTestId('asset-upload-placeholder')).toBeNull();
      });
    }
  });

  test('shows Waiting to upload while the daemon waits, then the image once created and listed', async () => {
    host.seed([{ kind: 'status', relPath: SHOT, status: { kind: 'waiting-for-connection' } }]);
    setListing([]);
    renderWithI18n(<PageHeader provider={pageWithCover(`/${SHOT}`)} />);

    expect(await screen.findByText('Waiting to upload')).toBeTruthy();
    expect(banner().getAttribute('data-upload-state')).toBe('waiting-for-connection');
    expect(coverImage()).toBeNull();

    act(() =>
      host.emit({
        kind: 'created',
        relPath: SHOT,
        reservedPath: SHOT,
        uploadId: 'u1',
        deduped: false,
      }),
    );
    expect(screen.getByText('Uploading')).toBeTruthy();
    expect(banner().getAttribute('data-upload-state')).toBe('uploading');
    expect(coverImage()).toBeNull();

    act(() => {
      setListing([[SHOT, 'uploading']]);
      host.emit({ kind: 'settled', relPath: SHOT, finalPath: SHOT });
    });
    expect(banner().getAttribute('data-upload-state')).toBe('uploading');

    act(() => setListing([[SHOT, null]]));

    expect(banner().getAttribute('data-upload-state')).toBeNull();
    await coverShows(PIXEL_PNG);
    expect(screen.queryByTestId('asset-upload-placeholder')).toBeNull();
  });

  describe('a held file over a picked cover', () => {
    withAppStylesheet();

    test.each([
      {
        name: 'shot.png',
        hold: 'name-refused',
        reasonText: "The cloud won't accept this file's name. Rename it to sync it",
      },
      {
        name: `${'W'.repeat(220)}.png`,
        hold: 'too-large',
        reasonText: 'This file is too large to upload',
      },
    ] as const)(
      'the title, reason and three recovery buttons fit on a phone-width cover ($hold)',
      async ({ name, hold, reasonText }) => {
        const path = `assets/${name}`;
        const original = { width: innerWidth, height: innerHeight };
        await page.viewport(390, 640);
        onTestFinished(() => page.viewport(original.width, original.height));
        host.seed([
          {
            kind: 'status',
            relPath: path,
            root: 'folder',
            status: { kind: 'held', reason: hold },
          },
        ]);
        setListing([]);
        renderWithI18n(<PageHeader provider={pageWithCover(`/${path}`)} />);
        const status = await screen.findByRole('status', { name: `Couldn't sync ${name}` });
        const title = status.querySelector<HTMLElement>('[data-slot="notice-title"]');
        if (!title) throw new Error('Missing failure title');
        expect(title.textContent).toBe(`Couldn't sync ${name}`);
        const reason = within(status).getByText(reasonText);
        const buttons = within(status).getAllByRole('button');
        expect(buttons.map((button) => button.textContent)).toEqual([
          'Remove',
          'Reveal in Finder',
          'Try again',
        ]);
        const bounds = banner().getBoundingClientRect();
        let previous = { top: -Infinity, right: 0 };
        for (const button of buttons) {
          const box = button.getBoundingClientRect();
          expect(box.width).toBeGreaterThanOrEqual(24);
          expect(box.height).toBeGreaterThanOrEqual(24);
          expect(box.top > previous.top || box.left >= previous.right).toBe(true);
          previous = box;
        }
        for (const piece of [title, reason, ...buttons]) {
          expect(piece).toBeVisible();
          const box = piece.getBoundingClientRect();
          expect(box.left).toBeGreaterThanOrEqual(bounds.left);
          expect(box.right).toBeLessThanOrEqual(bounds.right);
          expect(box.top).toBeGreaterThanOrEqual(bounds.top);
          expect(box.bottom).toBeLessThanOrEqual(bounds.bottom);
          expect(piece.scrollWidth).toBeLessThanOrEqual(piece.clientWidth);
          expect(piece.scrollHeight).toBeLessThanOrEqual(piece.clientHeight);
        }
        expect(banner().scrollWidth).toBeLessThanOrEqual(banner().clientWidth);
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
      },
    );

    test.each(['shot.png', `${'W'.repeat(220)}.png`])(
      'every recovery button takes presses over the page icon on a phone-width cover (%s)',
      async (name) => {
        const path = `assets/${name}`;
        const original = { width: innerWidth, height: innerHeight };
        await page.viewport(390, 640);
        onTestFinished(() => page.viewport(original.width, original.height));
        host.seed([
          {
            kind: 'status',
            relPath: path,
            root: 'folder',
            status: { kind: 'held', reason: 'too-large' },
          },
        ]);
        setListing([]);
        renderWithI18n(<PageHeader provider={pageWithCover(`/${path}`, '🚀')} />);
        const status = await screen.findByRole('status', { name: `Couldn't sync ${name}` });
        const icon = screen.getByTestId('page-header-icon');
        expect(icon).toBeVisible();
        const buttons = within(status).getAllByRole('button');
        expect(buttons.map((button) => button.textContent)).toEqual([
          'Remove',
          'Reveal in Finder',
          'Try again',
        ]);
        for (const button of buttons) {
          const box = button.getBoundingClientRect();
          expect(box.left).toBeGreaterThanOrEqual(0);
          expect(box.top).toBeGreaterThanOrEqual(0);
          expect(box.right).toBeLessThanOrEqual(innerWidth);
          expect(box.bottom).toBeLessThanOrEqual(innerHeight);
          const inset = Math.max(
            1,
            Math.min(
              Number.parseFloat(getComputedStyle(button).borderTopLeftRadius),
              box.width / 2,
              box.height / 2,
            ),
          );
          const points = [
            [box.left + inset, box.top + inset],
            [box.right - inset, box.top + inset],
            [box.left + inset, box.bottom - inset],
            [box.right - inset, box.bottom - inset],
            [box.left + box.width / 2, box.top + 1],
            [box.left + box.width / 2, box.bottom - 1],
            [box.left + box.width / 2, box.top + box.height / 2],
          ] as const;
          for (const [x, y] of points) {
            const hit = document.elementFromPoint(x, y);
            expect(
              hit !== null && button.contains(hit),
              `${button.textContent} at ${x},${y} hit ${hit?.outerHTML.slice(0, 80)}`,
            ).toBe(true);
          }
        }
      },
    );

    test.each(['light', 'dark'] as const)(
      'both lines stay legible over a matching image in the %s theme',
      async (kind) => {
        applyTheme({ id: 'default', kind });
        host.seed([
          {
            kind: 'status',
            relPath: SHOT,
            root: 'folder',
            status: { kind: 'held', reason: 'too-large' },
          },
        ]);
        setListing([]);
        const provider = pageWithCover(`/${SHOT}`);
        renderWithI18n(<PageHeader provider={provider} />);
        await screen.findByRole('status', { name: "Couldn't sync shot.png" });
        const readValue = (key: string) =>
          readFmMap(provider.document.getText('source').toString())[key];
        for (const slot of ['notice-title', 'entity-name', 'notice-description']) {
          const line = screen
            .getByTestId('asset-upload-placeholder')
            .querySelector<HTMLElement>(`[data-slot="${slot}"]`);
          if (!line) throw new Error(`Missing cover text: ${slot}`);
          const canvas = new OffscreenCanvas(1, 1);
          const paint = canvas.getContext('2d');
          if (!paint) throw new Error('Cannot paint the picked cover');
          paint.fillStyle = getComputedStyle(line).color;
          paint.fillRect(0, 0, 1, 1);
          const picked = new File([await canvas.convertToBlob()], 'background.png', {
            type: 'image/png',
          });
          const previous = coverImage()?.src;
          act(() => {
            const pick = pickPageCover(
              { documentPath: provider.configuration.name, readValue },
              'cover',
              picked,
            );
            pick.uploaded(`/${SHOT}`);
            onTestFinished(pick.withdraw);
          });
          await waitFor(() => {
            const image = coverImage();
            expect(image?.src).toMatch(/^blob:/);
            expect(image?.src).not.toBe(previous);
            expect(image?.complete && image.naturalWidth).toBe(1);
          });
          const current = screen
            .getByTestId('asset-upload-placeholder')
            .querySelector<HTMLElement>(`[data-slot="${slot}"]`);
          if (!current) throw new Error(`Missing text over the picked image: ${slot}`);
          const textRange = document.createRange();
          textRange.selectNodeContents(current);
          if (slot === 'notice-title') {
            textRange.setEndBefore(within(current).getByText('shot.png'));
            expect(textRange.toString().trim()).toBe("Couldn't sync");
          }
          expect.soft(await markContrast(current, textRange), slot).toBeGreaterThanOrEqual(4.5);
        }
      },
    );
  });

  test('a held cover file names the failed file with its reason and actions', async () => {
    host.seed([
      {
        kind: 'status',
        relPath: SHOT,
        status: { kind: 'held', reason: 'cloud-removed-by-member' },
      },
    ]);
    renderWithI18n(<PageHeader provider={pageWithCover(`"[[${SHOT}]]"`)} />);

    expect(await screen.findByText('Removed from the cloud')).toBeTruthy();
    expect(banner().getAttribute('data-upload-state')).toBe('failed');
    expect(screen.getByRole('status', { name: "Couldn't sync shot.png" })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove shot.png' })).toBeTruthy();
  });

  test('Remove on a held cover asks main to remove the file, which takes the cover out of the page through the sync daemon', async () => {
    host.seed([
      {
        kind: 'status',
        relPath: SHOT,
        status: { kind: 'held', reason: 'cloud-folder-deleted' },
      },
    ]);
    renderWithI18n(<PageHeader provider={pageWithCover(`/${SHOT}`)} />);
    await screen.findByText('Its folder was deleted in the cloud');

    act(() => screen.getByTestId('asset-upload-remove').click());

    await vi.waitFor(() => expect(host.removes).toEqual([SHOT]));
  });

  test.each([
    [{ kind: 'retrying' } as const, 'Uploading', 'retrying'],
    [{ kind: 'leg-paused', cause: 'storage-full' } as const, 'Waiting to upload', 'storage-full'],
  ])(
    'a staged cover file reads %j on the banner with no percentage',
    async (fileStatus, label, state) => {
      host.seed([{ kind: 'status', relPath: SHOT, root: 'staging', status: fileStatus }]);
      setListing([]);
      renderWithI18n(<PageHeader provider={pageWithCover(`/${SHOT}`)} />);

      expect(await screen.findByText(label)).toBeTruthy();
      expect(banner().getAttribute('data-upload-state')).toBe(state);
      expect(banner().textContent).not.toMatch(/%/);
      expect(screen.queryByRole('progressbar')).toBeNull();
    },
  );

  test('a staged cover file the cloud refuses offers Remove and Try again without a reveal action', async () => {
    host.seed([
      {
        kind: 'status',
        relPath: SHOT,
        root: 'staging',
        status: { kind: 'held', reason: 'unsupported-file' },
      },
    ]);
    renderWithI18n(<PageHeader provider={pageWithCover(`/${SHOT}`)} />);

    expect(await screen.findByText("The cloud can't store this kind of file")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again: shot.png' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove shot.png' })).toBeTruthy();
    expect(
      within(banner())
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Remove', 'Try again']);
  });

  test('a picked cover stays on the banner until the uploaded cover shows, when the first read of its link fails', async () => {
    let reads = 0;
    host.endpoint.answerCloud('brains.assets.lookup', () => {
      reads += 1;
      return assetItem(SHOT, {
        path: SHOT,
        id: assetIdOf(SHOT),
        contentType: 'image/png',
        size: 68,
        etag: `"shot-${reads}"`,
        link: reads === 1 ? `${location.origin}/expired-cover-link.png` : PIXEL_PNG,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      });
    });
    setListing([[SHOT, null]]);
    const provider = pageWithCover("''");
    renderWithI18n(<PageHeader provider={provider} />);
    const source = provider.document.getText('source');
    const picked = await fetch(PIXEL_PNG).then((response) => response.blob());
    const pick = pickPageCover(
      {
        documentPath: provider.configuration.name ?? '',
        readValue: (key) => readFmMap(source.toString())[key],
      },
      'cover',
      new File([picked], 'cover.png', { type: 'image/png' }),
    );
    await waitFor(() => {
      const image = coverImage();
      expect(image?.getAttribute('src')).toMatch(/^blob:/);
      expect(image?.complete === true && image.naturalWidth > 0).toBe(true);
    });
    const frames: boolean[] = [];
    let watching = true;
    const sample = () => {
      if (!watching) return;
      frames.push(
        [...banner().querySelectorAll('img')].some(
          (image) => image.complete && image.naturalWidth > 0,
        ),
      );
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);

    act(() => {
      const at = source.toString().indexOf("cover: ''");
      provider.document.transact(() => {
        source.delete(at, "cover: ''".length);
        source.insert(at, `cover: /${SHOT}`);
      });
      pick.uploaded(`/${SHOT}`);
    });

    await coverShows(PIXEL_PNG);
    await waitFor(() =>
      expect(
        [...banner().querySelectorAll('img')].some((image) =>
          image.getAttribute('src')?.startsWith('blob:'),
        ),
      ).toBe(false),
    );
    watching = false;
    expect(reads).toBe(2);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.filter((painted) => !painted)).toHaveLength(0);
  });

  test('a cover the daemon knows nothing about renders the image as before', async () => {
    host.seed([{ kind: 'status', relPath: 'assets/other.png', status: { kind: 'retrying' } }]);
    setListing([[SHOT, null]]);
    renderWithI18n(<PageHeader provider={pageWithCover(`/${SHOT}`)} />);

    await coverShows(PIXEL_PNG);
    expect(screen.queryByTestId('asset-upload-placeholder')).toBeNull();
  });
});
