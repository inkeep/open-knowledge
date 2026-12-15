import { COMMAND_IDENTITIES, MENU_LABELS } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { documentIndexOf, UNLISTED_DOCUMENT_INDEX } from '@/editor/document-index';
import {
  BrainApiUnavailableError,
  onServerWithoutBrainApi,
  resetBrainApiReportsForTests,
} from '@/lib/brain-api-support';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients, type LocalEndpointFetch } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import {
  type BrainSearchEntry,
  buildWorkspaceEntries,
  classifyOmnibarSearchHint,
  documentEntryHash,
  EMPTY_QUERY_NAV_LIMIT,
  fetchBrainSearchEntries,
  mentionPagesRequest,
  rankCommandQuery,
  rankRows,
  readBrainSearchAnswer,
  readMentionPages,
  searchWorkspaceEntries,
  splitTextByQueryMatches,
} from './command-palette-search';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('buildWorkspaceEntries', () => {
  test('builds sorted file and folder entries from page and folder sets', () => {
    const entries = buildWorkspaceEntries(
      new Set(['notes/zebra', 'alpha', 'notes/atlas']),
      new Set(['notes', 'docs']),
    );

    expect(entries).toEqual([
      { kind: 'file', path: 'alpha', name: 'alpha' },
      { kind: 'folder', path: 'docs', name: 'docs' },
      { kind: 'folder', path: 'notes', name: 'notes' },
      { kind: 'file', path: 'notes/atlas', name: 'atlas' },
      { kind: 'file', path: 'notes/zebra', name: 'zebra' },
    ]);
  });
  test('admits non-markdown filePaths as kind:file entries with bodyIndexed:false', () => {
    const entries = buildWorkspaceEntries(
      new Set(['notes/guide']),
      new Set(['notes']),
      new Map(),
      new Map(),
      new Set(['data/example.csv', 'packages/app/src/index.ts']),
    );

    expect(entries).toEqual([
      {
        kind: 'file',
        path: 'data/example.csv',
        name: 'example.csv',
        bodyIndexed: false,
      },
      { kind: 'folder', path: 'notes', name: 'notes' },
      { kind: 'file', path: 'notes/guide', name: 'guide' },
      {
        kind: 'file',
        path: 'packages/app/src/index.ts',
        name: 'index.ts',
        bodyIndexed: false,
      },
    ]);
  });

  test('threads page docExt metadata onto markdown page entries', () => {
    const entries = buildWorkspaceEntries(
      new Set(['docs/component']),
      new Set(),
      new Map(),
      new Map([
        ['docs/component', { size: 100, modified: '2026-06-24T00:00:00.000Z', docExt: '.mdx' }],
      ]),
    );

    expect(entries[0]).toMatchObject({
      kind: 'file',
      path: 'docs/component',
      name: 'component',
      docExt: '.mdx',
    });
  });
  test('skips a non-markdown file already present in pages', () => {
    const entries = buildWorkspaceEntries(
      new Set(['data/example.csv']),
      new Set(),
      new Map(),
      new Map(),
      new Set(['data/example.csv']),
    );
    expect(entries).toEqual([{ kind: 'file', path: 'data/example.csv', name: 'example.csv' }]);
  });
});

describe('searchWorkspaceEntries with non-markdown files', () => {
  const entries = buildWorkspaceEntries(
    new Set(['notes/guide', 'roadmap']),
    new Set(['notes', 'docs']),
    new Map(),
    new Map(),
    new Set(['data/example.csv', 'packages/app/src/components/FileTree.tsx']),
  );

  test('finds a non-markdown file by basename', () => {
    const results = searchWorkspaceEntries(entries, 'FileTree');
    expect(results.map((entry) => entry.path)).toContain(
      'packages/app/src/components/FileTree.tsx',
    );
  });

  test('finds a non-markdown file by extension', () => {
    const results = searchWorkspaceEntries(entries, 'csv');
    expect(results.map((entry) => entry.path)).toContain('data/example.csv');
  });

  test('finds a non-markdown file by partial folder path', () => {
    const results = searchWorkspaceEntries(entries, 'components');
    expect(results.map((entry) => entry.path)).toContain(
      'packages/app/src/components/FileTree.tsx',
    );
  });

  test('a markdown page maps to the page tier and outranks a lexically-tied non-markdown sibling', () => {
    const tieEntries: WorkspaceEntry[] = [
      { kind: 'file', path: 'data/alpha', name: 'alpha', bodyIndexed: false },
      { kind: 'file', path: 'notes/alpha', name: 'alpha' },
    ];
    const results = searchWorkspaceEntries(tieEntries, 'alpha');
    expect(results[0]).toEqual({ kind: 'file', path: 'notes/alpha', name: 'alpha' });
  });
});

describe('searchWorkspaceEntries', () => {
  const entries = buildWorkspaceEntries(
    new Set(['architecture/overview', 'docs/api', 'docs/graph-guide', 'notes/graphing', 'roadmap']),
    new Set(['architecture', 'docs', 'notes']),
  );

  test('returns a capped alphabetical list for the empty query', () => {
    const results = searchWorkspaceEntries(entries, '');
    expect(results.length).toBeLessThanOrEqual(EMPTY_QUERY_NAV_LIMIT);
    expect(results[0]?.path).toBe('architecture');
  });

  test('prefers exact basename match over prefix and substring matches', () => {
    const results = searchWorkspaceEntries(entries, 'api');
    expect(results.map((entry) => entry.path)).toEqual(['docs/api']);
  });

  test('prefers basename prefix matches before plain substring path matches', () => {
    const results = searchWorkspaceEntries(entries, 'graph');
    expect(results.map((entry) => entry.path)).toEqual(['docs/graph-guide', 'notes/graphing']);
  });

  test('matches folder paths as well as files', () => {
    const results = searchWorkspaceEntries(entries, 'arch');
    expect(results[0]).toEqual({ kind: 'folder', path: 'architecture', name: 'architecture' });
  });

  test('breaks ties alphabetically by path', () => {
    const tieEntries = buildWorkspaceEntries(new Set(['b/docs', 'a/docs']), new Set());
    const results = searchWorkspaceEntries(tieEntries, 'docs');
    expect(results.map((entry) => entry.path)).toEqual(['a/docs', 'b/docs']);
  });
});

describe('classifyOmnibarSearchHint', () => {
  test('idle on empty / whitespace query regardless of results', () => {
    expect(classifyOmnibarSearchHint('', [])).toBe('idle');
    expect(classifyOmnibarSearchHint('   ', [])).toBe('idle');
    const someResults: WorkspaceEntry[] = [{ kind: 'file', path: 'notes/foo', name: 'foo' }];
    expect(classifyOmnibarSearchHint('', someResults)).toBe('idle');
  });

  test('empty on non-empty query with zero results', () => {
    expect(classifyOmnibarSearchHint('mystery', [])).toBe('empty');
  });

  test('no empty verdict while the search has not answered yet', () => {
    expect(classifyOmnibarSearchHint('check', [], { pending: true })).toBe('idle');
    const results: WorkspaceEntry[] = [{ kind: 'file', path: 'notes/check', name: 'check' }];
    expect(classifyOmnibarSearchHint('check', results, { pending: true })).toBe('name-only');
  });

  test('name-only when results exist but no entry carries a snippet', () => {
    const results: WorkspaceEntry[] = [
      { kind: 'file', path: 'notes/foo', name: 'foo' },
      { kind: 'folder', path: 'notes', name: 'notes' },
      { kind: 'file', path: 'data/example.csv', name: 'example.csv', bodyIndexed: false },
    ];
    expect(classifyOmnibarSearchHint('foo', results)).toBe('name-only');
  });

  test('content when at least one entry carries a non-empty snippet', () => {
    const results: BrainSearchEntry[] = [
      {
        kind: 'file',
        path: 'notes/foo',
        name: 'foo',
        snippet: '… the matched body fragment …',
      },
    ];
    expect(classifyOmnibarSearchHint('matched', results)).toBe('content');
  });

  test('an empty-string snippet does NOT count as a content hit', () => {
    const results: BrainSearchEntry[] = [
      { kind: 'file', path: 'notes/foo', name: 'foo', snippet: '' },
    ];
    expect(classifyOmnibarSearchHint('foo', results)).toBe('name-only');
  });

  test('mixed name-only + one content hit still classifies as content (hint absent)', () => {
    const results: Array<WorkspaceEntry | BrainSearchEntry> = [
      { kind: 'folder', path: 'docs', name: 'docs' },
      { kind: 'file', path: 'notes/x', name: 'x' },
      { kind: 'file', path: 'notes/body-match', name: 'body-match', snippet: '… excerpt …' },
    ];
    expect(classifyOmnibarSearchHint('excerpt', results)).toBe('content');
  });
});

describe('rankCommandQuery matching', () => {
  const matchesCommandQuery = (label: string, query: string, keywords: readonly string[] = []) =>
    rankCommandQuery(label, query, keywords) !== null;

  test('matches empty query', () => {
    expect(matchesCommandQuery('New file', '')).toBe(true);
  });

  test('matches label text and keyword text case-insensitively', () => {
    expect(matchesCommandQuery('Open graph', 'graph')).toBe(true);
    expect(matchesCommandQuery('Open graph', 'claude', ['open in claude code'])).toBe(true);
  });

  test('returns false when neither label nor keywords include the query', () => {
    expect(matchesCommandQuery('Open graph', 'cursor')).toBe(false);
  });

  const REPORT_BUG_KEYWORDS = ['bug report issue feedback problem'];
  const WORKTREE_KEYWORDS = ['worktree', 'branch', 'new'];

  test('matches when every query term is present, whatever their order and spacing', () => {
    expect(matchesCommandQuery('Report a bug', 'report bug', REPORT_BUG_KEYWORDS)).toBe(true);
    expect(matchesCommandQuery('Report a bug', 'bug report', REPORT_BUG_KEYWORDS)).toBe(true);
    expect(
      matchesCommandQuery('Switch worktree', 'branch switch', ['worktree', 'switch', 'branch']),
    ).toBe(true);
  });

  test('matches a term that occurs inside a longer word', () => {
    expect(matchesCommandQuery('New worktree', 'work tree', WORKTREE_KEYWORDS)).toBe(true);
  });

  test('matches each term case-insensitively', () => {
    expect(matchesCommandQuery('Report a bug', 'REPORT Bug', REPORT_BUG_KEYWORDS)).toBe(true);
  });

  test('rejects when a single term is absent, even when the others match', () => {
    expect(matchesCommandQuery('Report a bug', 'report cursor', REPORT_BUG_KEYWORDS)).toBe(false);
    expect(matchesCommandQuery('Report a bug', 'cursor bug', REPORT_BUG_KEYWORDS)).toBe(false);
    expect(matchesCommandQuery('New worktree', 'work tree cursor', WORKTREE_KEYWORDS)).toBe(false);
  });

  test('a destructive phrasing also reaches its reversible sibling', () => {
    const killTerminal = COMMAND_IDENTITIES.find((command) => command.id === 'kill-terminal');
    const toggleTerminal = COMMAND_IDENTITIES.find((command) => command.id === 'toggle-terminal');
    const labelOf = (key: string | undefined) =>
      key ? ((MENU_LABELS as Record<string, string>)[key] ?? '') : '';

    expect(
      matchesCommandQuery(
        labelOf(killTerminal?.labelKey),
        'close terminal',
        killTerminal?.keywords ?? [],
      ),
    ).toBe(true);
    expect(
      matchesCommandQuery(
        labelOf(toggleTerminal?.labelKey),
        'close terminal',
        toggleTerminal?.keywords ?? [],
      ),
    ).toBe(true);
  });
});

describe('rankCommandQuery', () => {
  const SWITCH_WORKTREE_KEYWORDS = ['worktree', 'switch', 'branch', 'change', 'checkout'];

  test('returns null when the command does not match', () => {
    expect(rankCommandQuery('Open graph', 'cursor')).toBeNull();
  });

  test('ranks every command equally on an empty query', () => {
    expect(rankCommandQuery('New file', '')).toBe(rankCommandQuery('Switch worktree', '  '));
  });

  test('a label word match outranks a match found only in keywords', () => {
    const labelRank = rankCommandQuery('Check for updates', 'check', ['update', 'check']);
    const keywordRank = rankCommandQuery('Switch worktree', 'check', SWITCH_WORKTREE_KEYWORDS);
    expect(labelRank).not.toBeNull();
    expect(keywordRank).not.toBeNull();
    expect(labelRank as number).toBeLessThan(keywordRank as number);
  });

  test('a term starting a label word outranks one found mid-word', () => {
    const wordStart = rankCommandQuery('New worktree', 'work');
    const midWord = rankCommandQuery('Show Terminal', 'min');
    const keywordOnly = rankCommandQuery('Report a bug', 'issue', ['bug report issue']);
    expect(wordStart as number).toBeLessThan(midWord as number);
    expect(midWord as number).toBeLessThan(keywordOnly as number);
  });

  test('a term after a combining mark inside a word is not a word start', () => {
    expect(rankCommandQuery('किताब', 'ताब')).toBe(rankCommandQuery('Show Terminal', 'min'));
  });

  test('a multi-word query ranks by its weakest term', () => {
    expect(rankCommandQuery('Report a bug', 'report bug', ['bug report issue'])).toBe(
      rankCommandQuery('Report a bug', 'bug'),
    );
    expect(rankCommandQuery('Report a bug', 'report issue', ['bug report issue'])).toBe(
      rankCommandQuery('Report a bug', 'issue', ['bug report issue']),
    );
  });
});

describe('rankRows', () => {
  const rows = [
    { label: 'dev', keywords: ['worktree branch'] },
    { label: 'Open graph', keywords: [] },
    { label: 'worktree-cleanup', keywords: ['worktree branch'] },
    { label: 'main', keywords: ['worktree branch'] },
  ];

  test('drops unmatched rows and orders the rest by rank, keeping source order on ties', () => {
    expect(rankRows(rows, 'worktree', (row) => row).map(({ row }) => row.label)).toEqual([
      'worktree-cleanup',
      'dev',
      'main',
    ]);
  });

  test('keeps every row in source order on an empty query', () => {
    expect(rankRows(rows, '', (row) => row).map(({ row }) => row.label)).toEqual(
      rows.map((row) => row.label),
    );
  });
});

describe('splitTextByQueryMatches', () => {
  test('marks query words case-insensitively', () => {
    expect(splitTextByQueryMatches('Homepage content on the home page', 'homepage home')).toEqual([
      { text: 'Homepage', match: true, start: 0 },
      { text: ' content on the ', match: false, start: 8 },
      { text: 'home', match: true, start: 24 },
      { text: ' page', match: false, start: 28 },
    ]);
  });

  test('treats regex metacharacters as literal query text', () => {
    expect(splitTextByQueryMatches('Use api/search?query=home', 'api/search?query=home')).toEqual([
      { text: 'Use ', match: false, start: 0 },
      { text: 'api/search?query=home', match: true, start: 4 },
    ]);
  });
});

const LOCAL_ORIGIN = 'http://127.0.0.1:5173';
const BRAIN_ID = '0b5a3c64-1f43-4f7e-9f0a-6a0c2b9c7d11';

interface SentSearch {
  url: string;
  method: string | undefined;
  body: unknown;
  signal: AbortSignal | null | undefined;
}

function searchResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(status === 200 ? { items: [], ...body } : body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stubSearchServer(respond: () => Response = () => searchResponse({})): SentSearch[] {
  const sent: SentSearch[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      url: String(input),
      method: init?.method,
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      signal: init?.signal,
    });
    return respond();
  }) as typeof fetch;
  return sent;
}

function stubBrowserWindow(pathname = '/'): void {
  vi.stubGlobal('window', {
    location: { origin: LOCAL_ORIGIN, pathname, protocol: 'http:' },
  });
}

const CLOUD_SERVER =
  parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses');
const CLOUD_BRAIN_ID = 'abcdef01-2345-4234-8234-123456789012';
const LOCAL_BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function stubDesktopWindow(fetch?: LocalEndpointFetch): LocalEndpointStandIn {
  vi.stubGlobal('window', {
    location: { origin: 'file://', pathname: '/index.html', protocol: 'file:' },
    okDesktop: {},
  });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      ...(fetch === undefined ? {} : { fetch }),
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  return endpoint;
}

function stubDesktopLocalWindow(): void {
  stubDesktopWindow((url, init) => globalThis.fetch(url, init));
  enterListedBrain({
    brain: {
      host: 'device',
      brainId: parseDeviceBrainId(LOCAL_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
    },
    server: 'http://127.0.0.1:4555',
    name: 'Field notes',
    folder: '/Users/a/notes',
  });
}

function shellPage(): Response {
  return new Response('<!doctype html><div id="root"></div>', {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

function legacyNotFound(): Response {
  return new Response(
    JSON.stringify({
      type: 'urn:ok:error:not-found',
      title: 'Not found.',
      status: 404,
      detail: 'No handler for /v1/brains/local/search',
    }),
    { status: 404, headers: { 'content-type': 'application/problem+json' } },
  );
}

function unavailableReason(error: unknown): string | null {
  return error instanceof BrainApiUnavailableError ? error.reason : null;
}

describe('a document search result opens the file it names', () => {
  test.each([
    ['notes/draft.mdx', '#/notes/draft.mdx'],
    ['guides/setup.md', '#/guides/setup.md'],
  ])('%s opens %s', (path, hash) => {
    const [entry] = readBrainSearchAnswer({ items: [{ kind: 'document', path }] }).entries;
    expect(entry && documentEntryHash(entry, UNLISTED_DOCUMENT_INDEX)).toBe(hash);
  });

  test('a page-list entry opens at the path the document index lists for it', () => {
    const index = documentIndexOf(new Map([['beta.md', storedDocumentPath('beta.md.md')]]), true);
    expect(documentEntryHash({ path: 'beta.md' }, index)).toBe('#/beta.md.md');
    expect(documentEntryHash({ path: 'unlisted' }, index)).toBeNull();
  });
});

describe('fetchBrainSearchEntries', () => {
  afterEach(() => {
    switchBrainScope({ brainPath: null });
    setBrowserBrainId(null);
    resetBrainApiReportsForTests();
    vi.unstubAllGlobals();
  });

  test('posts a full-text search to the local brain and maps server rows to palette entries', async () => {
    stubBrowserWindow();
    const sent = stubSearchServer(() =>
      searchResponse({
        items: [
          {
            kind: 'document',
            path: 'THIRD_PARTY_NOTICES.md',
            title: 'Third Party Notices',
            snippet: 'Homepage: https://example.test',
          },
          { kind: 'folder', path: 'docs', title: 'docs' },
        ],
      }),
    );

    const { entries } = await fetchBrainSearchEntries('homepage');

    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`${LOCAL_ORIGIN}/v1/brains/local/search`);
    expect(sent[0]?.method).toBe('QUERY');
    expect(sent[0]?.body).toEqual({
      query: 'homepage',
      intent: 'full_text',
      ranking: 'navigation',
      scopes: ['document', 'folder', 'content', 'asset'],
      limit: 50,
    });
    expect(entries).toEqual([
      {
        kind: 'file',
        path: 'THIRD_PARTY_NOTICES',
        documentPath: 'THIRD_PARTY_NOTICES.md',
        name: 'THIRD_PARTY_NOTICES',
        title: 'Third Party Notices',
        snippet: 'Homepage: https://example.test',
      },
      { kind: 'folder', path: 'docs', name: 'docs', title: 'docs' },
    ]);
  });

  test('searches the project the server published once its id is known', async () => {
    stubBrowserWindow();
    setBrowserBrainId(BRAIN_ID);
    const sent = stubSearchServer();

    await fetchBrainSearchEntries('homepage');

    expect(sent.map((request) => request.url)).toEqual([
      `${LOCAL_ORIGIN}/v1/brains/${BRAIN_ID}/search`,
    ]);
  });

  test('a local Desktop window searches its own server before the brain id is known', async () => {
    stubDesktopLocalWindow();
    const sent = stubSearchServer();

    const result = await fetchBrainSearchEntries('homepage');

    expect(sent.map((request) => request.url)).toEqual([
      `http://127.0.0.1:4555/v1/brains/${LOCAL_BRAIN_ID}/search`,
    ]);
    expect(result.entries).toEqual([]);
  });

  test('a Desktop cloud window never searches the local alias', async () => {
    const endpoint = stubDesktopWindow();
    endpoint.answerCloud('brains.search', () => searchResponse({}));
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: CLOUD_SERVER, accountId: 'account-a' },
        workspaceId: 'wsp_atlas',
        brainId: parseCloudBrainId(CLOUD_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
      },
      name: 'Atlas',
    });
    const sent = stubSearchServer();

    const result = await fetchBrainSearchEntries('homepage');

    expect(endpoint.requests.map((request) => request.url.pathname)).toEqual([
      `/v1/brains/${CLOUD_BRAIN_ID}/search`,
    ]);
    expect(sent).toEqual([]);
    expect(result.entries).toEqual([]);
  });

  test('a cloud project tab fails as having no project id, not as an index still warming', async () => {
    stubBrowserWindow('/projects/acme/notes');
    const sent = stubSearchServer();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const failure = await fetchBrainSearchEntries('homepage').catch((error: unknown) => error);

    expect(unavailableReason(failure)).toBe('no-project-id');
    expect(sent).toEqual([]);
  });

  test('fails as having no project id outside a browser window', async () => {
    const sent = stubSearchServer();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const failure = await fetchBrainSearchEntries('homepage').catch((error: unknown) => error);

    expect(unavailableReason(failure)).toBe('no-project-id');
    expect(sent).toEqual([]);
  });

  test('logs a missing project id once, however often search runs without one', async () => {
    stubBrowserWindow('/projects/acme/notes');
    stubSearchServer();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await fetchBrainSearchEntries('first').catch(() => undefined);
    await fetchBrainSearchEntries('second').catch(() => undefined);

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ event: 'brain-api-unavailable', reason: 'no-project-id' }),
    );
  });

  test.each([
    ['answers with its web app shell', shellPage],
    ['answers with its own not-found problem', legacyNotFound],
  ])(
    'a local server without the /v1 project routes that %s is reported as needing a restart',
    async (_label, respond) => {
      stubDesktopLocalWindow();
      const sent = stubSearchServer(respond);
      const reported = vi.fn();
      const stop = onServerWithoutBrainApi(reported);
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const first = await fetchBrainSearchEntries('homepage').catch((error: unknown) => error);
      const second = await fetchBrainSearchEntries('homepage').catch((error: unknown) => error);
      stop();

      expect(sent.map((request) => request.url)).toEqual([
        `http://127.0.0.1:4555/v1/brains/${LOCAL_BRAIN_ID}/search`,
        `http://127.0.0.1:4555/v1/brains/${LOCAL_BRAIN_ID}/search`,
      ]);
      expect(unavailableReason(first)).toBe('server-outdated');
      expect(unavailableReason(second)).toBe('server-outdated');
      expect(reported).toHaveBeenCalledOnce();
    },
  );

  test('an unknown route on a server that serves the project API stays an ordinary failure', async () => {
    stubDesktopLocalWindow();
    stubSearchServer(() =>
      searchResponse({ defined: false, code: 'NOT_FOUND', message: 'Route not found' }, 404),
    );
    const reported = vi.fn();
    const stop = onServerWithoutBrainApi(reported);

    const failure = await fetchBrainSearchEntries('homepage').catch((error: unknown) => error);
    stop();

    expect(failure).not.toBeInstanceOf(BrainApiUnavailableError);
    expect(classifyPublicApiError(failure)).toMatchObject({ kind: 'not-found', source: 'api' });
    expect(reported).not.toHaveBeenCalled();
  });

  test('a cloud project answered by a web page stays an ordinary failure', async () => {
    stubBrowserWindow();
    setBrowserBrainId(BRAIN_ID);
    stubSearchServer(shellPage);
    const reported = vi.fn();
    const stop = onServerWithoutBrainApi(reported);

    const failure = await fetchBrainSearchEntries('homepage').catch((error: unknown) => error);
    stop();

    expect(failure).not.toBeInstanceOf(BrainApiUnavailableError);
    expect(reported).not.toHaveBeenCalled();
  });

  test('a blank query resolves locally without a request', async () => {
    stubBrowserWindow();
    const sent = stubSearchServer();

    const result = await fetchBrainSearchEntries('   ');

    expect(result).toEqual({
      entries: [],
      pageFiles: [],
      rows: 0,
    });
    expect(sent).toEqual([]);
  });

  test('sends the requested limit unchanged and leaves its range to the project API contract', async () => {
    stubBrowserWindow();
    const sent = stubSearchServer();

    await fetchBrainSearchEntries('widest', { limit: 100 });
    const failure = await fetchBrainSearchEntries('wide', { limit: 101 }).catch(
      (error: unknown) => error,
    );

    expect(sent.map((request) => (request.body as { limit: number }).limit)).toEqual([100]);
    expect(classifyPublicApiError(failure)).toMatchObject({
      kind: 'invalid-request',
      source: 'client',
    });
  });

  test('searches the first 200 characters of a longer query instead of failing', async () => {
    stubBrowserWindow();
    const sent = stubSearchServer();
    const head = `${'a'.repeat(199)} `;
    const query = `  ${head}${'b'.repeat(300)}  `;

    const result = await fetchBrainSearchEntries(query);

    expect(result.entries).toEqual([]);
    expect(sent.map((request) => (request.body as { query: string }).query)).toEqual([
      'a'.repeat(199),
    ]);
  });

  test('keeps the rows it knows when a newer server returns a result kind it does not', async () => {
    stubBrowserWindow();
    stubSearchServer(() =>
      searchResponse({
        items: [
          { kind: 'tag', path: 'tags/auth', title: 'auth' },
          { kind: 'document', path: 'auth.md', title: 'Auth' },
        ],
      }),
    );

    const { entries } = await fetchBrainSearchEntries('auth');

    expect(entries.map((entry) => entry.path)).toEqual(['auth']);
  });

  test('maps a kind:asset server row to a client kind:file name-only entry', async () => {
    stubBrowserWindow();
    stubSearchServer(() =>
      searchResponse({
        items: [
          {
            kind: 'asset',
            path: 'assets/photo.png',
            title: 'assets/photo.png',
          },
        ],
      }),
    );

    const { entries } = await fetchBrainSearchEntries('csv');

    expect(entries).toEqual([
      {
        kind: 'file',
        path: 'assets/photo.png',
        name: 'photo.png',
        bodyIndexed: false,
        title: 'assets/photo.png',
      },
    ]);
  });

  test('rejects when the project API answers with an error', async () => {
    stubBrowserWindow();
    stubSearchServer(() =>
      searchResponse(
        {
          defined: true,
          code: 'SERVICE_UNAVAILABLE',
          message: 'Search is unavailable',
        },
        503,
      ),
    );

    const failure = await fetchBrainSearchEntries('homepage').catch((error: unknown) => error);

    expect(classifyPublicApiError(failure)).toMatchObject({
      kind: 'unavailable',
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
    });
  });

  test('cancels the request when the caller aborts', async () => {
    stubBrowserWindow();
    let requestSignal: AbortSignal | null | undefined;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      requestSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }) as typeof fetch;
    const controller = new AbortController();

    const pending = fetchBrainSearchEntries('homepage', { signal: controller.signal });
    await vi.waitFor(() => expect(requestSignal).toBeDefined());
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(requestSignal?.aborted).toBe(true);
  });

  test('leaves out a search row without a path and keeps the rest of the answer, without a warning', async () => {
    stubBrowserWindow();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubSearchServer(() =>
      searchResponse({
        items: [
          { kind: 'document', title: 'No path' },
          { kind: 'document', path: 'notes.md', title: 'Notes' },
        ],
      }),
    );

    const { entries } = await fetchBrainSearchEntries('note');

    expect(entries.map((entry) => entry.path)).toEqual(['notes']);
    expect(warn).not.toHaveBeenCalled();
  });

  test('an abort while reading the search answer reaches the caller as the abort', async () => {
    stubBrowserWindow();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const abort = new DOMException('The operation was aborted.', 'AbortError');
    stubSearchServer(() => {
      const response = searchResponse({});
      vi.spyOn(response, 'text').mockRejectedValue(abort);
      return response;
    });

    await expect(fetchBrainSearchEntries('note')).rejects.toBe(abort);
    expect(warn).not.toHaveBeenCalled();
  });

  test('a local browser tab answered with a body that is not JSON fails as an answer from outside the project API', async () => {
    stubBrowserWindow();
    const reported = vi.fn();
    const stop = onServerWithoutBrainApi(reported);
    stubSearchServer(() => new Response('<html>', { status: 200 }));

    const failure = await fetchBrainSearchEntries('note').catch((error: unknown) => error);
    stop();

    expect(failure).not.toBeInstanceOf(BrainApiUnavailableError);
    expect(classifyPublicApiError(failure)).toMatchObject({
      source: 'gateway',
      kind: 'malformed-response',
    });
    expect(reported).not.toHaveBeenCalled();
  });
});

describe('readMentionPages', () => {
  const pages = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      kind: 'file' as const,
      path: `page-${index}`,
      name: `page-${index}`,
    }));

  test('exactly 50 pages are a complete list', () => {
    const answer = readMentionPages({ entries: pages(50) });

    expect(answer.entries).toHaveLength(50);
    expect(answer.truncated).toBe(false);
  });

  test('a 51st page marks the list as cut and is not listed', () => {
    const answer = readMentionPages({ entries: pages(51) });

    expect(answer.entries).toHaveLength(50);
    expect(answer.entries.at(0)?.path).toBe('page-0');
    expect(answer.entries.at(-1)?.path).toBe('page-49');
    expect(answer.truncated).toBe(true);
  });

  test('folders and stored files do not count toward the limit', () => {
    const answer = readMentionPages({
      entries: [
        ...pages(50),
        { kind: 'folder', path: 'usr_1', name: 'usr_1' },
        { kind: 'file', path: 'usr_1/a.png', name: 'a.png', bodyIndexed: false },
      ],
    });

    expect(answer.entries).toHaveLength(50);
    expect(answer.truncated).toBe(false);
  });

  test('the request asks for one page more than the list shows, in page content only', () => {
    expect(mentionPagesRequest('usr_1')).toMatchObject({
      query: 'usr_1',
      limit: 51,
      ranking: 'relevance',
      scopes: ['content'],
    });
  });
});
