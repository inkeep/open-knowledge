import type { HeadingEntry } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf, listingUnreachable, symlinkRow } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import {
  autocompleteBoost,
  buildAnchorItems,
  buildSuggestionItems,
  computeFallbackAttrs,
  fetchPages,
  filterPages,
  isSkillFolderDoc,
  loadWikiLinkContext,
  type PageItem,
  parseQuery,
  type WikiLinkContext,
  wikiLinkMatcher,
} from './wiki-link-suggestion';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

const pages: PageItem[] = [
  { docName: 'test-doc.md', title: 'Test Document' },
  { docName: 'release-notes.md', title: 'Release Notes' },
  { docName: 'qa-source.mdx', title: 'QA Source File' },
];

describe('parseQuery', () => {
  test('page mode when query has no #', () => {
    expect(parseQuery('release-notes')).toEqual({
      mode: 'page',
      pageTarget: '',
      anchorQuery: '',
    });
  });

  test('anchor mode when # has non-empty left side', () => {
    expect(parseQuery('release-notes#changes')).toEqual({
      mode: 'anchor',
      pageTarget: 'release-notes',
      anchorQuery: 'changes',
    });
  });

  test('anchor mode with empty anchor query', () => {
    expect(parseQuery('release-notes#')).toEqual({
      mode: 'anchor',
      pageTarget: 'release-notes',
      anchorQuery: '',
    });
  });

  test('page mode when # is at position 0', () => {
    expect(parseQuery('#heading')).toEqual({
      mode: 'page',
      pageTarget: '',
      anchorQuery: '',
    });
  });

  test('page mode for empty query', () => {
    expect(parseQuery('')).toEqual({
      mode: 'page',
      pageTarget: '',
      anchorQuery: '',
    });
  });
});

describe('buildSuggestionItems', () => {
  test('returns all pages (up to MAX_ITEMS) when query is empty', () => {
    const items = buildSuggestionItems(pages, '');
    expect(items).toEqual([
      { kind: 'page', docName: 'test-doc.md', title: 'Test Document' },
      { kind: 'page', docName: 'release-notes.md', title: 'Release Notes' },
      { kind: 'page', docName: 'qa-source.mdx', title: 'QA Source File' },
    ]);
  });

  test('returns matching pages when results exist', () => {
    expect(buildSuggestionItems(pages, 'test')).toEqual([
      {
        kind: 'page',
        docName: 'test-doc.md',
        title: 'Test Document',
      },
    ]);
  });

  test('never emits a folder row, typed or empty query', () => {
    const withFolders: PageItem[] = [
      ...pages,
      { kind: 'folder', docName: '.claude', title: '.claude' },
      { kind: 'folder', docName: 'specs/foo', title: 'foo' },
    ];
    expect(buildSuggestionItems(withFolders, '')).toEqual(buildSuggestionItems(pages, ''));
    const folderOnly = buildSuggestionItems(withFolders, 'specs/foo');
    expect(folderOnly.every((item) => item.kind === 'create')).toBe(true);
  });

  test('matches by docName when title differs', () => {
    expect(buildSuggestionItems(pages, 'qa-source')).toEqual([
      {
        kind: 'page',
        docName: 'qa-source.mdx',
        title: 'QA Source File',
      },
    ]);
  });

  test('returns referenced asset suggestions', () => {
    expect(
      buildSuggestionItems(
        [...pages, { kind: 'asset', docName: '/docs/public/Wide.png', title: 'Wide.png' }],
        'wide',
      ),
    ).toEqual([
      {
        kind: 'asset',
        target: '/docs/public/Wide.png',
        path: 'docs/public/Wide.png',
        title: 'Wide.png',
      },
    ]);
  });

  test('returns a selectable create action when there are no matches', () => {
    expect(buildSuggestionItems(pages, 'A Brand New Page')).toEqual([
      {
        kind: 'create',
        docName: 'a-brand-new-page',
        title: 'A Brand New Page',
        actionLabel: 'Insert unresolved link "A Brand New Page"',
      },
    ]);
  });

  test('a single-file window offers to insert a link, naming no file, when there are no matches', () => {
    expect(buildSuggestionItems(pages, ' Packing List ', undefined, 'link')).toEqual([
      {
        kind: 'link',
        docName: 'packing-list',
        title: 'Packing List',
        actionLabel: 'Insert link to “Packing List”',
      },
    ]);
  });

  test('a single-file window still lists matching pages instead of the insert row', () => {
    expect(buildSuggestionItems(pages, 'release', undefined, 'link')).toEqual([
      { kind: 'page', docName: 'release-notes.md', title: 'Release Notes' },
    ]);
  });
});

describe('buildAnchorItems', () => {
  const headings: HeadingEntry[] = [
    { level: 1, text: 'Introduction', slug: 'introduction' },
    { level: 2, text: 'Getting Started', slug: 'getting-started' },
    { level: 3, text: 'Prerequisites', slug: 'prerequisites' },
  ];

  test('returns all headings when anchorQuery is empty', () => {
    expect(buildAnchorItems('release-notes', headings, '')).toEqual([
      {
        kind: 'anchor',
        docName: 'release-notes',
        level: 1,
        text: 'Introduction',
        slug: 'introduction',
      },
      {
        kind: 'anchor',
        docName: 'release-notes',
        level: 2,
        text: 'Getting Started',
        slug: 'getting-started',
      },
      {
        kind: 'anchor',
        docName: 'release-notes',
        level: 3,
        text: 'Prerequisites',
        slug: 'prerequisites',
      },
    ]);
  });

  test('filters headings by anchorQuery', () => {
    const items = buildAnchorItems('release-notes', headings, 'get');
    expect(items).toEqual([
      {
        kind: 'anchor',
        docName: 'release-notes',
        level: 2,
        text: 'Getting Started',
        slug: 'getting-started',
      },
    ]);
  });

  test('returns empty array when no headings match', () => {
    expect(buildAnchorItems('release-notes', headings, 'zzzznothing')).toEqual([]);
  });

  test('maps HeadingEntry fields correctly to WikiLinkSuggestionItem', () => {
    const single: HeadingEntry[] = [{ level: 4, text: 'Deep Section', slug: 'deep-section' }];
    expect(buildAnchorItems('my-doc', single, '')).toEqual([
      { kind: 'anchor', docName: 'my-doc', level: 4, text: 'Deep Section', slug: 'deep-section' },
    ]);
  });
});

describe('computeFallbackAttrs', () => {
  test('returns null for empty query (unslugable)', () => {
    expect(computeFallbackAttrs('')).toBeNull();
  });

  test('returns null for whitespace-only query', () => {
    expect(computeFallbackAttrs('   ')).toBeNull();
  });

  test('page mode: derives unresolved link attrs from query', () => {
    expect(computeFallbackAttrs('My New Page')).toEqual({
      target: 'my-new-page',
      alias: 'My New Page',
      anchor: null,
    });
  });

  test('page mode: slug equals original when already slugified', () => {
    expect(computeFallbackAttrs('already-slug')).toEqual({
      target: 'already-slug',
      alias: null,
      anchor: null,
    });
  });

  test('anchor mode: inserts target + anchor when both present', () => {
    expect(computeFallbackAttrs('release-notes#changes')).toEqual({
      target: 'release-notes',
      alias: null,
      anchor: 'changes',
    });
  });

  test('anchor mode: anchor null when only hash is typed', () => {
    expect(computeFallbackAttrs('release-notes#')).toEqual({
      target: 'release-notes',
      alias: null,
      anchor: null,
    });
  });

  test('anchor mode: anchor null when anchor query is whitespace-only', () => {
    expect(computeFallbackAttrs('release-notes#   ')).toEqual({
      target: 'release-notes',
      alias: null,
      anchor: null,
    });
  });

  test('leading hash is treated as page mode, not anchor mode', () => {
    expect(computeFallbackAttrs('#bar')).toEqual({
      target: 'bar',
      alias: '#bar',
      anchor: null,
    });
  });
});

describe('wikiLinkMatcher', () => {
  function stubPosition(textBefore: string, blockStart: number) {
    const cursorPos = blockStart + textBefore.length;
    return {
      $position: {
        parent: {
          textBetween: () => textBefore,
        },
        parentOffset: textBefore.length,
        start: () => blockStart,
        pos: cursorPos,
      },
    };
  }

  test('matches [[ at start of block', () => {
    const result = wikiLinkMatcher(stubPosition('[[', 1) as never);
    expect(result).toEqual({
      range: { from: 1, to: 3 },
      query: '',
      text: '[[',
    });
  });

  test('matches [[ with query text', () => {
    const result = wikiLinkMatcher(stubPosition('[[release-notes', 1) as never);
    expect(result).toEqual({
      range: { from: 1, to: 16 },
      query: 'release-notes',
      text: '[[release-notes',
    });
  });

  test('matches [[ with anchor query (# included in query)', () => {
    const result = wikiLinkMatcher(stubPosition('[[page#heading', 1) as never);
    expect(result).toEqual({
      range: { from: 1, to: 15 },
      query: 'page#heading',
      text: '[[page#heading',
    });
  });

  test('matches [[ after preceding text', () => {
    const result = wikiLinkMatcher(stubPosition('some text [[foo', 1) as never);
    expect(result).toEqual({
      range: { from: 11, to: 16 },
      query: 'foo',
      text: '[[foo',
    });
  });

  test('returns null when no [[ found', () => {
    expect(wikiLinkMatcher(stubPosition('no brackets here', 1) as never)).toBeNull();
  });

  test('returns null when ] appears after [[ (closed bracket)', () => {
    expect(wikiLinkMatcher(stubPosition('[[done]', 1) as never)).toBeNull();
  });
});

describe('fetchPages', () => {
  function pageEntry(path: string, title: string) {
    return {
      kind: 'document',
      docName: path,
      path,
      title,
      docExt: path.endsWith('.mdx') ? '.mdx' : '.md',
      size: 1,
      modified: '2026-06-24T00:00:00.000Z',
    };
  }

  function stubListing(entries: unknown[]) {
    listBrainEntries.mockResolvedValue(listingOf(entries));
  }

  beforeEach(() => {
    stubListing([]);
  });

  afterEach(() => {
    listBrainEntries.mockReset();
    __resetDocumentListInflightForTests();
  });

  test('a folder row survives and maps to a kind:"folder" PageItem', async () => {
    stubListing([
      pageEntry('notes.md', 'Notes'),
      { kind: 'folder', path: 'specs/foo', size: 0, modified: '2026-06-24T00:00:00.000Z' },
    ]);

    const result = await fetchPages({ includeFolders: true });
    const folder = result.find((item) => item.kind === 'folder');
    expect(folder).toEqual({ kind: 'folder', docName: 'specs/foo', title: 'foo' });
  });

  test('a link is offered as no page, asset, file or folder', async () => {
    stubListing([
      pageEntry('docs/a.md', 'A'),
      { kind: 'folder', path: 'docs', size: 0, modified: '2026-06-24T00:00:00.000Z' },
      symlinkRow('notes', 'docs'),
    ]);

    expect((await fetchPages({ includeFolders: true })).map((item) => item.docName)).toEqual([
      'docs/a.md',
      'docs',
    ]);
  });

  test('folders are excluded by default — the wiki-link pickers must never see them', async () => {
    stubListing([
      pageEntry('notes.md', 'Notes'),
      { kind: 'folder', path: 'specs/foo', size: 0, modified: '2026-06-24T00:00:00.000Z' },
      { kind: 'folder', path: '.claude', size: 0, modified: '2026-06-24T00:00:00.000Z' },
    ]);

    const result = await fetchPages();
    expect(result.some((item) => item.kind === 'folder')).toBe(false);
    expect(result.map((item) => item.docName)).toEqual(['notes.md']);
  });

  test('a document becomes a page named by its path and carrying its title', async () => {
    stubListing([pageEntry('guides/intro.mdx', 'Introduction')]);

    expect(await fetchPages()).toEqual([
      { kind: 'page', docName: 'guides/intro.mdx', title: 'Introduction' },
    ]);
  });

  test('a document without a title is titled by its path', async () => {
    stubListing([{ kind: 'document', docName: 'untitled.md', path: 'untitled.md', docExt: '.md' }]);

    expect((await fetchPages())[0]?.title).toBe('untitled.md');
  });

  test('a symlink alias is not offered as a second page', async () => {
    stubListing([
      pageEntry('notes.md', 'Notes'),
      {
        kind: 'document',
        docName: 'alias.md',
        path: 'alias.md',
        docExt: '.md',
        isSymlink: true,
        targetPath: 'notes.md',
      },
    ]);

    expect((await fetchPages()).map((item) => item.docName)).toEqual(['notes.md']);
  });

  test('a listing that fails rejects, so the picker can offer a retry', async () => {
    listBrainEntries.mockRejectedValue(listingUnreachable());

    await expect(fetchPages()).rejects.toThrow('Failed to fetch');
  });

  test('a top-level folder titles from its bare path', async () => {
    stubListing([{ kind: 'folder', path: 'specs', modified: '2026-06-24T00:00:00.000Z' }]);

    const result = await fetchPages({ includeFolders: true });
    expect(result).toContainEqual({ kind: 'folder', docName: 'specs', title: 'specs' });
  });

  test('keeps pages, assets, files, and folders together', async () => {
    stubListing([
      { kind: 'folder', path: 'guides', modified: '2026-06-24T00:00:00.000Z' },
      { kind: 'asset', path: 'img/diagram.png' },
      { kind: 'file', path: 'data/track.gpx' },
      pageEntry('notes.md', 'Notes'),
    ]);

    const result = await fetchPages({ includeFolders: true });
    expect(result.map((item) => item.docName)).toEqual([
      'notes.md',
      '/img/diagram.png',
      '/data/track.gpx',
      'guides',
    ]);
  });

  test('an unreferenced file is surfaced as a suggestible asset', async () => {
    stubListing([{ kind: 'file', path: 'fishing-log/assets/2026-07-06-AM.gpx' }]);

    const result = await fetchPages();
    expect(result).toContainEqual({
      kind: 'asset',
      docName: '/fishing-log/assets/2026-07-06-AM.gpx',
      title: '2026-07-06-AM.gpx',
    });
  });

  test('hidden files are dropped: dot-segments and HIDDEN_CONFIG_BASENAMES', async () => {
    stubListing([
      { kind: 'file', path: 'assets/.DS_Store' },
      { kind: 'file', path: '.gitattributes' },
      { kind: 'file', path: '.openknowledge/skills/x.md' },
      { kind: 'file', path: '.vscode/mcp.json' },
      { kind: 'file', path: 'opencode.json' },
    ]);

    const result = await fetchPages();
    expect(result).toEqual([]);
  });

  test('a hidden path is kept as a referenced asset but dropped as an unreferenced file', async () => {
    stubListing([
      { kind: 'asset', path: '.obsidian/linked.png' },
      { kind: 'file', path: '.obsidian/unlinked.txt' },
    ]);

    const result = await fetchPages();
    expect(result).toEqual([
      { kind: 'asset', docName: '/.obsidian/linked.png', title: 'linked.png' },
    ]);
  });

  test('files with an empty path are dropped', async () => {
    stubListing([{ kind: 'file', path: '' }]);

    const result = await fetchPages();
    expect(result.some((item) => item.kind === 'asset')).toBe(false);
  });

  test('folders with an empty path are dropped', async () => {
    stubListing([{ kind: 'folder', path: '', modified: '2026-06-24T00:00:00.000Z' }]);

    const result = await fetchPages();
    expect(result.some((item) => item.kind === 'folder')).toBe(false);
  });
});

describe('isSkillFolderDoc', () => {
  test('matches docs under .agents / .claude / .cursor at any depth', () => {
    expect(isSkillFolderDoc('.claude/skills/foo/SKILL.md')).toBe(true);
    expect(isSkillFolderDoc('.agents/rules/bar.md')).toBe(true);
    expect(isSkillFolderDoc('.cursor/rules/baz.mdc')).toBe(true);
    expect(isSkillFolderDoc('public/openknowledge/.claude/skills/x/SKILL.md')).toBe(true);
  });

  test('does not match ordinary docs or look-alike folder names', () => {
    expect(isSkillFolderDoc('guides/getting-started.md')).toBe(false);
    expect(isSkillFolderDoc('claude/notes.md')).toBe(false);
    expect(isSkillFolderDoc('agents-overview.md')).toBe(false);
  });
});

describe('autocompleteBoost', () => {
  const ctx = (over: Partial<WikiLinkContext> = {}): WikiLinkContext => ({
    currentDocName: null,
    connectedDocNames: new Set(),
    ...over,
  });

  test('penalizes skill-folder docs', () => {
    expect(autocompleteBoost('.claude/skills/foo/SKILL.md', ctx())).toBe(-200);
  });

  test('boosts the current page and link-graph neighbors, neighbor > current', () => {
    expect(autocompleteBoost('current.md', ctx({ currentDocName: 'current.md' }))).toBe(50);
    expect(
      autocompleteBoost('neighbor.md', ctx({ connectedDocNames: new Set(['neighbor.md']) })),
    ).toBe(100);
  });

  test('combines penalty and link boost additively (a linked skill is still demoted)', () => {
    const linkedSkill = autocompleteBoost(
      '.claude/skills/foo/SKILL.md',
      ctx({ connectedDocNames: new Set(['.claude/skills/foo/SKILL.md']) }),
    );
    expect(linkedSkill).toBe(-100);
  });

  test('returns 0 for an ordinary doc with empty context', () => {
    expect(autocompleteBoost('guides/intro.md', ctx())).toBe(0);
  });
});

describe('context-aware ranking', () => {
  test('empty query: neighbors and current page float up, skills sink', () => {
    const corpus: PageItem[] = [
      { docName: 'alpha.md', title: 'Alpha' },
      { docName: '.claude/skills/foo/SKILL.md', title: 'Foo' },
      { docName: 'beta.md', title: 'Beta' },
      { docName: 'gamma.md', title: 'Gamma' },
    ];
    const context: WikiLinkContext = {
      currentDocName: 'beta.md',
      connectedDocNames: new Set(['gamma.md']),
    };
    expect(filterPages(corpus, '', context).map((p) => p.docName)).toEqual([
      'gamma.md',
      'beta.md',
      'alpha.md',
      '.claude/skills/foo/SKILL.md',
    ]);
  });

  test('empty query without context preserves source order (byte-identical to slice)', () => {
    const corpus: PageItem[] = [
      { docName: 'alpha.md', title: 'Alpha' },
      { docName: 'beta.md', title: 'Beta' },
      { docName: 'gamma.md', title: 'Gamma' },
    ];
    expect(filterPages(corpus, '').map((p) => p.docName)).toEqual([
      'alpha.md',
      'beta.md',
      'gamma.md',
    ]);
  });

  test('typed query: a skill is deprioritized below a stronger non-skill match but still listed', () => {
    const corpus: PageItem[] = [
      { docName: '.claude/skills/notes/SKILL.md', title: 'Project notes overview' },
      { docName: 'notes.md', title: 'Notes' },
    ];
    expect(filterPages(corpus, 'notes').map((p) => p.docName)).toEqual([
      'notes.md',
      '.claude/skills/notes/SKILL.md',
    ]);
  });

  test('typed query: a linked neighbor outranks an equal-tier non-linked match', () => {
    const corpus: PageItem[] = [
      { docName: 'guide-alpha.md', title: 'Guide alpha' },
      { docName: 'guide-beta.md', title: 'Guide beta' },
    ];
    const context: WikiLinkContext = {
      currentDocName: 'somewhere-else.md',
      connectedDocNames: new Set(['guide-beta.md']),
    };
    expect(filterPages(corpus, 'guide', context).map((p) => p.docName)).toEqual([
      'guide-beta.md',
      'guide-alpha.md',
    ]);
  });

  test('typed query: a boosted neighbor ranked outside the natural top-8 still surfaces', () => {
    const corpus: PageItem[] = Array.from({ length: 9 }, (_, i) => ({
      docName: `item-${i + 1}.md`,
      title: `Item ${i + 1}`,
    }));
    const noContext = filterPages(corpus, 'item').map((p) => p.docName);
    expect(noContext).toHaveLength(8);
    expect(noContext).not.toContain('item-9.md');

    const withNeighbor = filterPages(corpus, 'item', {
      currentDocName: 'elsewhere.md',
      connectedDocNames: new Set(['item-9.md']),
    }).map((p) => p.docName);
    expect(withNeighbor).toContain('item-9.md');
  });
});

describe('page/folder docName collision', () => {
  const collisionCorpus: PageItem[] = [
    { kind: 'page', docName: '_tbd/2026-07-03-alpha.md', title: 'Alpha note' },
    { kind: 'page', docName: '_tbd/2026-07-03-beta.md', title: 'Beta note' },
    { kind: 'page', docName: 'conferences/conference-schedule.md', title: 'Conference Schedule' },
    { kind: 'page', docName: 'wiki.md', title: 'Wiki' },
    { kind: 'folder', docName: 'wiki', title: 'wiki' },
  ];

  test('typed query filters instead of throwing', () => {
    expect(filterPages(collisionCorpus, 'confe').map((p) => p.docName)).toEqual([
      'conferences/conference-schedule.md',
    ]);
  });

  test('query matching the colliding name returns page and folder as distinct items', () => {
    const results = filterPages(collisionCorpus, 'wiki');
    expect(results.map((p) => ({ kind: p.kind, docName: p.docName }))).toEqual([
      { kind: 'page', docName: 'wiki.md' },
      { kind: 'folder', docName: 'wiki' },
    ]);
  });

  test('folders and assets stay suggestible under the explicit scopes', () => {
    const corpus: PageItem[] = [
      { kind: 'page', docName: 'notes.md', title: 'Notes' },
      { kind: 'folder', docName: 'projects', title: 'projects' },
      { kind: 'asset', docName: '/img/diagram.png', title: 'diagram.png' },
    ];
    expect(filterPages(corpus, 'projects').map((p) => p.docName)).toEqual(['projects']);
    expect(filterPages(corpus, 'diagram').map((p) => p.docName)).toEqual(['/img/diagram.png']);
  });
});

describe('loadWikiLinkContext', () => {
  const realFetch = globalThis.fetch;

  function stubLinks(routes: {
    forward?: { status?: number; body: unknown };
    back?: { status?: number; body: unknown };
  }) {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const route =
        url.searchParams.get('path') !== 'me.md'
          ? undefined
          : url.pathname === '/v1/brains/local/links/forward'
            ? routes.forward
            : url.pathname === '/v1/brains/local/links/backlinks'
              ? routes.back
              : undefined;
      const status = route?.status ?? (route ? 200 : 404);
      return new Response(JSON.stringify(route?.body ?? {}), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof globalThis.fetch;
  }

  beforeEach(() => {
    vi.stubGlobal('window', { location: new URL('http://local/') });
    setPageListCache({
      pages: new Set(['me.md']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(new Map([['me.md', storedDocumentPath('me.md')]]), true),
    });
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    __resetPageListCacheForTests();
    vi.unstubAllGlobals();
  });

  test('returns an empty context for a null docName without fetching', async () => {
    let called = false;
    globalThis.fetch = vi.fn(async () => {
      called = true;
      return new Response('{}', { status: 200 });
    }) as typeof globalThis.fetch;
    const ctx = await loadWikiLinkContext(null);
    expect(ctx).toEqual({ currentDocName: null, connectedDocNames: new Set() });
    expect(called).toBe(false);
  });

  test('merges outgoing doc links with incoming sources and excludes external links', async () => {
    stubLinks({
      forward: {
        body: {
          items: [
            {
              kind: 'document',
              target: 'out-a.md',
              id: '00000000-0000-4000-8000-00000000000a',
              path: 'out-a.md',
              title: 'A',
              anchor: null,
            },
            { kind: 'external', url: 'https://example.com', title: 'x' },
          ],
        },
      },
      back: {
        body: {
          items: [
            {
              id: '00000000-0000-4000-8000-00000000000b',
              path: 'in-b.md',
              title: 'B',
              anchor: null,
            },
          ],
          unindexedDocuments: [],
          unindexedDocumentCount: 0,
        },
      },
    });
    const ctx = await loadWikiLinkContext('me.md');
    expect(ctx.currentDocName).toBe('me.md');
    expect([...ctx.connectedDocNames].sort()).toEqual(['in-b.md', 'out-a.md']);
  });

  test('drops a self-link so the current page earns the current-page boost, not the neighbor boost', async () => {
    stubLinks({
      forward: {
        body: {
          items: [
            {
              kind: 'document',
              target: 'me.md',
              id: '00000000-0000-4000-8000-00000000000c',
              path: 'me.md',
              title: 'self',
              anchor: null,
            },
            {
              kind: 'document',
              target: 'friend.md',
              id: '00000000-0000-4000-8000-00000000000f',
              path: 'friend.md',
              title: 'F',
              anchor: null,
            },
          ],
        },
      },
      back: { body: { items: [], unindexedDocuments: [], unindexedDocumentCount: 0 } },
    });
    const ctx = await loadWikiLinkContext('me.md');
    expect(ctx.connectedDocNames.has('me.md')).toBe(false);
    expect(autocompleteBoost('me.md', ctx)).toBe(50);
    expect(autocompleteBoost('friend.md', ctx)).toBe(100);
  });

  test('degrades to the still-successful side when one endpoint errors (HTTP 500)', async () => {
    stubLinks({
      forward: {
        status: 500,
        body: { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
      },
      back: {
        body: {
          items: [
            {
              id: '00000000-0000-4000-8000-00000000000b',
              path: 'in-b.md',
              title: 'B',
              anchor: null,
            },
          ],
          unindexedDocuments: [],
          unindexedDocumentCount: 0,
        },
      },
    });
    const ctx = await loadWikiLinkContext('me.md');
    expect(ctx.currentDocName).toBe('me.md');
    expect([...ctx.connectedDocNames]).toEqual(['in-b.md']);
  });

  test('degrades to no neighbors when a response body is malformed', async () => {
    stubLinks({ forward: { body: { wrong: 'shape' } }, back: { body: { nope: true } } });
    const ctx = await loadWikiLinkContext('me.md');
    expect(ctx.currentDocName).toBe('me.md');
    expect(ctx.connectedDocNames.size).toBe(0);
  });
});

test('a server without a link graph is not asked for link graph enrichment', async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return Response.json({});
  };
  setAdvertisedServerCapabilities({ linkGraph: false });
  try {
    const context = await loadWikiLinkContext('notes.md');
    expect(context.connectedDocNames.size).toBe(0);
    expect(requests).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
    __resetServerCapabilitiesStoreForTests();
  }
});
