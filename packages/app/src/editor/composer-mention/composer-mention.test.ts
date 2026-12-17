import { afterEach, describe, expect, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import type { PageItem } from '../extensions/wiki-link-suggestion';
import { createMentionCorpus, pageItemToPath } from './composer-mention';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

describe('pageItemToPath', () => {
  test('a page serializes to its exact path', () => {
    const item: PageItem = { kind: 'page', documentPath: 'specs/foo/SPEC.mdx', title: 'SPEC' };
    expect(pageItemToPath(item)).toBe('specs/foo/SPEC.mdx');
  });

  test('an asset strips its leading slash and keeps its extension', () => {
    const item: PageItem = {
      kind: 'asset',
      documentPath: '/docs/public/Wide.png',
      title: 'Wide.png',
    };
    expect(pageItemToPath(item)).toBe('docs/public/Wide.png');
  });

  test('a folder serializes to its bare path with no .md suffix', () => {
    const item: PageItem = { kind: 'folder', documentPath: 'specs/foo', title: 'foo' };
    expect(pageItemToPath(item)).toBe('specs/foo');
  });

  test('a top-level folder serializes to its bare name', () => {
    const item: PageItem = { kind: 'folder', documentPath: 'specs', title: 'specs' };
    expect(pageItemToPath(item)).toBe('specs');
  });
});

describe('createMentionCorpus — default corpus', () => {
  afterEach(() => {
    listBrainEntries.mockReset();
    __resetDocumentListInflightForTests();
  });

  test('the default fetch opts into folders — the composer is the one folder consumer', async () => {
    listBrainEntries.mockResolvedValue(
      listingOf([
        {
          kind: 'document',
          documentPath: 'notes.md',
          path: 'notes.md',
          title: 'Notes',
          docExt: '.md',
          size: 1,
          modified: '2026-06-24T00:00:00.000Z',
        },
        { kind: 'folder', path: 'specs/foo', size: 0, modified: '2026-06-24T00:00:00.000Z' },
      ]),
    );

    const corpus = createMentionCorpus();
    const items = await corpus.getItems('');
    expect(items.map((item) => item.path)).toEqual(['notes.md', 'specs/foo']);
  });
});

describe('createMentionCorpus — fetch retry contract', () => {
  const PAGE: PageItem = { kind: 'page', documentPath: 'notes.md', title: 'Notes' };

  test('a rejected first fetch leaves the corpus unloaded so the next @ re-fetches', async () => {
    let calls = 0;
    const fetch = () => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error('network down')) : Promise.resolve([PAGE]);
    };
    const corpus = createMentionCorpus(fetch);

    const first = await corpus.getItems('');
    expect(calls).toBe(1);
    expect(first).toEqual([]);
    expect(corpus.snapshot()).toEqual({ loaded: false, error: true });

    const second = await corpus.getItems('');
    expect(calls).toBe(2);
    expect(second.map((i) => i.path)).toEqual(['notes.md']);
    expect(corpus.snapshot()).toEqual({ loaded: true, error: false });
  });

  test('the corpus assigns `kind: file` to pages/assets and `kind: folder` to folders', async () => {
    const items: PageItem[] = [
      { kind: 'page', documentPath: 'notes.md', title: 'Notes' },
      { kind: 'asset', documentPath: '/assets/logo.png', title: 'logo.png' },
      { kind: 'folder', documentPath: 'specs', title: 'specs' },
    ];
    const corpus = createMentionCorpus(() => Promise.resolve(items));
    const first = await corpus.getItems('');
    expect(first.map((i) => ({ path: i.path, kind: i.kind }))).toEqual([
      { path: 'notes.md', kind: 'file' },
      { path: 'assets/logo.png', kind: 'file' },
      { path: 'specs', kind: 'folder' },
    ]);
  });

  test('a successful fetch loads once and caches — no re-fetch on the next @', async () => {
    let calls = 0;
    const fetch = () => {
      calls += 1;
      return Promise.resolve([PAGE]);
    };
    const corpus = createMentionCorpus(fetch);

    await corpus.getItems('');
    await corpus.getItems('not');
    expect(calls).toBe(1);
    expect(corpus.snapshot()).toEqual({ loaded: true, error: false });
  });

  test('reset() clears the cache so the next @ re-fetches', async () => {
    let calls = 0;
    const fetch = () => {
      calls += 1;
      return Promise.resolve([PAGE]);
    };
    const corpus = createMentionCorpus(fetch);

    await corpus.getItems('');
    corpus.reset();
    expect(corpus.snapshot()).toEqual({ loaded: false, error: false });
    await corpus.getItems('');
    expect(calls).toBe(2);
  });
});

describe('createMentionCorpus — what the empty picker shows first', () => {
  const pages: PageItem[] = [
    { documentPath: 'changesets/a.md', title: 'A' },
    { documentPath: 'changesets/b.md', title: 'B' },
    { documentPath: 'plan.md', title: 'Plan' },
    { documentPath: 'notes/today.md', title: 'Today' },
    { documentPath: 'specs/api.md', title: 'API' },
  ];
  const corpus = () => createMentionCorpus(async () => pages);

  test('the document being edited comes first, then what the chat already attached', async () => {
    const items = await corpus().getItems('', {
      currentPath: 'notes/today.md',
      recentPaths: ['specs/api.md', 'plan.md'],
    });

    expect(items.map((item) => item.path)).toEqual([
      'notes/today.md',
      'specs/api.md',
      'plan.md',
      'changesets/a.md',
      'changesets/b.md',
    ]);
  });

  test('with nothing to go on, the order is the workspace order as before', async () => {
    const items = await corpus().getItems('');

    expect(items.map((item) => item.path)).toEqual([
      'changesets/a.md',
      'changesets/b.md',
      'plan.md',
      'notes/today.md',
      'specs/api.md',
    ]);
  });

  test('a typed query searches as it always did and ignores recency', async () => {
    const items = await corpus().getItems('changesets', {
      currentPath: 'notes/today.md',
      recentPaths: ['plan.md'],
    });

    expect(items.map((item) => item.path)).toEqual(['changesets/a.md', 'changesets/b.md']);
  });

  test('an attached path that is no longer in the workspace is simply skipped', async () => {
    const items = await corpus().getItems('', {
      currentPath: null,
      recentPaths: ['gone.md', 'plan.md'],
    });

    expect(items[0]?.path).toBe('plan.md');
    expect(items).toHaveLength(5);
  });

  test('a folder the chat attached is pinned like a file', async () => {
    const withFolder: PageItem[] = [
      ...pages,
      { kind: 'folder', documentPath: 'specs', title: 'specs' },
    ];
    const items = await createMentionCorpus(async () => withFolder).getItems('', {
      currentPath: null,
      recentPaths: ['specs'],
    });

    expect(items[0]).toMatchObject({ path: 'specs', kind: 'folder' });
  });

  test('a long chat cannot push the workspace out of the default list', async () => {
    const many: PageItem[] = Array.from({ length: 12 }, (_, i) => ({
      documentPath: `a/${i}.md`,
      title: `A${i}`,
    }));
    const attached = many
      .slice(3)
      .reverse()
      .map((page) => page.documentPath);
    const items = await createMentionCorpus(async () => many).getItems('', {
      currentPath: null,
      recentPaths: attached,
    });

    expect(items.map((i) => i.path)).toEqual([
      'a/11.md',
      'a/10.md',
      'a/9.md',
      'a/8.md',
      'a/0.md',
      'a/1.md',
      'a/2.md',
      'a/3.md',
    ]);
  });
});
