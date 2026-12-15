import { HocuspocusProvider } from '@hocuspocus/provider';
import { ARRIVING_ASSET_LINK_GRACE_MS } from '@inkeep/openknowledge-core';
import { act, cleanup, render, screen } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';

const listBrainEntries =
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>();
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));

type ListingState = 'uploading' | 'incomplete';

let listing: PageList | 'provider' | null = null;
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
    useOptionalPageList: () => {
      const provided = actual.useOptionalPageList();
      const faked = useSyncExternalStore(subscribeListing, () => listing);
      return faked === 'provider' ? provided : faked;
    },
  };
});

const { PageHeader } = await import('./PageHeader');
const { PageListProvider } = await import('@/components/PageListContext');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');
const { resetArrivingAssetLinks } = await import('@/lib/arriving-asset-links');

const DUMMY_WS = 'ws://localhost:1/collab';
const SHOT = 'assets/shot.png';
const providers: HocuspocusProvider[] = [];

function pageWithCover(cover: string): HocuspocusProvider {
  const provider = new HocuspocusProvider({ url: DUMMY_WS, name: `cover-${providers.length}` });
  providers.push(provider);
  const source = provider.document.getText('source');
  provider.document.transact(() => {
    source.insert(0, `---\ncover: ${cover}\n---\n\nBody\n`);
  });
  return provider;
}

function banner(): HTMLElement {
  return screen.getByTestId('page-header-cover');
}

function coverImage(): HTMLImageElement | null {
  return banner().querySelector('img');
}

afterEach(() => {
  cleanup();
  listing = null;
  for (const provider of providers.splice(0)) {
    try {
      provider.destroy();
    } catch {}
  }
});

describe('the page cover seen by a collaborator', () => {
  test('a cover the listing still uploads shows Uploading instead of a broken image', () => {
    setListing([[SHOT, 'uploading']]);
    render(<PageHeader provider={pageWithCover(`./${SHOT}`)} />);

    expect(banner().getAttribute('data-upload-state')).toBe('uploading');
    expect(screen.getByText('Uploading')).toBeTruthy();
    expect(coverImage()).toBeNull();
  });

  test('an external cover image is never treated as an upload', () => {
    setListing([['example.com/a.png', 'uploading']]);
    render(<PageHeader provider={pageWithCover('https://example.com/a.png')} />);

    expect(coverImage()?.getAttribute('src')).toBe('https://example.com/a.png');
  });
});

describe('a cover a collaborator sets while the page is open', () => {
  const NEW = 'assets/new.png';
  const OLD = 'assets/old.png';
  const listingRequests: ((listed: readonly string[]) => void)[] = [];

  function assetRow(path: string) {
    return {
      kind: 'asset',
      docName: path,
      path,
      docExt: '.png',
      assetExt: '.png',
      mediaKind: 'image',
      size: 5,
      modified: '2026-01-01T00:00:00.000Z',
      isSymlink: false,
      canonicalDocName: null,
      targetPath: null,
    };
  }

  async function flush(): Promise<void> {
    for (let round = 0; round < 6; round++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }
  }

  async function elapse(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    await flush();
  }

  async function answerListing(listed: readonly string[]): Promise<void> {
    const answer = listingRequests.shift();
    if (answer === undefined) throw new Error('no listing request is waiting for an answer');
    answer(listed);
    await flush();
  }

  function page(frontmatter: string): HocuspocusProvider {
    const provider = new HocuspocusProvider({ url: DUMMY_WS, name: `cover-${providers.length}` });
    providers.push(provider);
    provider.document.getText('source').insert(0, `---\n${frontmatter}---\n\nBody\n`);
    return provider;
  }

  async function openPage(provider: HocuspocusProvider, listed: readonly string[] = []) {
    render(
      <PageListProvider>
        <PageHeader provider={provider} />
      </PageListProvider>,
    );
    await flush();
    while (listingRequests.length > 0) await answerListing(listed);
  }

  async function peerWritesFrontmatter(
    provider: HocuspocusProvider,
    frontmatter: string,
  ): Promise<void> {
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(provider.document));
    const source = peer.getText('source');
    peer.transact(() => {
      source.delete(0, source.length);
      source.insert(0, `---\n${frontmatter}---\n\nBody\n`);
    });
    act(() =>
      Y.applyUpdate(
        provider.document,
        Y.encodeStateAsUpdate(peer, Y.encodeStateVector(provider.document)),
        'peer',
      ),
    );
    await flush();
  }

  function shown(): string {
    const header = screen.queryByTestId('page-header-cover');
    if (header === null) return 'nothing';
    const state = header.getAttribute('data-upload-state');
    if (state !== null) return state;
    return header.querySelector('img') === null ? 'nothing' : 'image';
  }

  beforeEach(() => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
    listing = 'provider';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    __resetDocumentListInflightForTests();
    listingRequests.length = 0;
    listBrainEntries.mockImplementation(
      () =>
        new Promise<BrainListing>((resolve) => {
          listingRequests.push((listed) =>
            resolve(listingOf(listed.map((path) => assetRow(path)))),
          );
        }),
    );
  });

  afterEach(() => {
    cleanup();
    resetArrivingAssetLinks();
    listBrainEntries.mockReset();
    vi.useRealTimers();
    window.history.replaceState(null, '', '/');
  });

  test('a cover naming a path the listing lacks shows Uploading until a listing fetched after the change still lacks it, plus the grace', async () => {
    const provider = page('title: Notes\n');
    await openPage(provider);
    expect(shown()).toBe('nothing');

    await peerWritesFrontmatter(provider, `title: Notes\ncover: /${NEW}\n`);
    expect(shown()).toBe('uploading');
    expect(screen.getByText('Uploading')).toBeTruthy();

    await elapse(300);
    expect(listingRequests).toHaveLength(1);
    await answerListing([]);
    expect(shown()).toBe('uploading');

    await elapse(ARRIVING_ASSET_LINK_GRACE_MS - 1);
    expect(shown()).toBe('uploading');

    await elapse(1);
    expect(shown()).toBe('image');

    await peerWritesFrontmatter(provider, `title: Renamed\ncover: /${NEW}\n`);
    expect(shown()).toBe('image');
  });

  test('a cover changed to another file shows Uploading for the new file and the image once a later listing has it', async () => {
    const provider = page(`cover: /${OLD}\n`);
    await openPage(provider, [OLD]);
    expect(shown()).toBe('image');

    await peerWritesFrontmatter(provider, `cover: "[[${NEW}]]"\n`);
    expect(shown()).toBe('uploading');

    await elapse(300);
    await answerListing([OLD, NEW]);
    expect(shown()).toBe('image');
  });

  test('a cover naming a path the listing already holds renders the image at once', async () => {
    const provider = page('title: Notes\n');
    await openPage(provider, [NEW]);

    await peerWritesFrontmatter(provider, `title: Notes\ncover: /${NEW}\n`);

    expect(shown()).toBe('image');
  });

  test('a collaborator editing other frontmatter keeps a cover the page opened with as it was', async () => {
    const provider = page(`title: Notes\ncover: /${NEW}\n`);
    await openPage(provider);
    expect(shown()).toBe('image');

    await peerWritesFrontmatter(provider, `title: Renamed\ncover: /${NEW}\n`);

    expect(shown()).toBe('image');
    await elapse(300);
    expect(listingRequests).toHaveLength(0);
  });

  test('a cover set in this window is not treated as arriving', async () => {
    const provider = page('title: Notes\n');
    await openPage(provider);

    act(() => {
      const source = provider.document.getText('source');
      provider.document.transact(() => {
        source.delete(0, source.length);
        source.insert(0, `---\ntitle: Notes\ncover: /${NEW}\n---\n\nBody\n`);
      });
    });
    await flush();

    expect(shown()).toBe('image');
  });
});

expectPageListDoublesToConform('useOptionalPageList');
