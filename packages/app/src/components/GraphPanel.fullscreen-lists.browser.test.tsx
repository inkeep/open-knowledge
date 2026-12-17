import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { readLinkGraph } from '@/lib/link-graph-client';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/PageListContext', () => {
  const pages = pageListDouble({ pages: new Set(['docs/Active.md', 'docs/Destination.md']) });
  return { usePageList: () => pages };
});
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock(import('@/lib/link-graph-client'), { spy: true });

const { GraphPanel } = await import('./GraphPanel');
const { queryClient } = await import('@/lib/data/query-client');
const { invalidateChannelResources } = await import('@/lib/data/resource');

let builtinReferenced = true;
let graphFailure: Error | null = null;
let graphResponse: Promise<Response> | null = null;
let graphResponseFactory: (() => Response) | null = null;
let hubItems: readonly unknown[] | null = null;

const entries = [
  { documentPath: 'docs/Destination.md', title: 'Destination', count: 3 },
  { documentPath: '.claude/skills/team-guide/SKILL.md', title: 'Team guide', count: 2 },
  {
    documentPath: '.codex/skills/team-guide/references/checks.md',
    title: 'Skill reference',
    count: 1,
  },
  { documentPath: '__skill__/global/personal-guide', title: 'Personal guide', count: 1 },
  { documentPath: '.claude/skills/builtin-unused/SKILL.md', title: 'Unused builtin', count: 1 },
  {
    documentPath: '.claude/skills/builtin-unused/references/help.md',
    title: 'Unused reference',
    count: 1,
  },
  { documentPath: '__skill__/global/builtin-linked', title: 'Referenced builtin', count: 1 },
];
let listEntries = entries;

type Entry = (typeof entries)[number];

const documentIdOf = (documentPath: string): string =>
  `00000000-0000-4000-8000-${String(entries.findIndex((entry) => entry.documentPath === documentPath) + 1).padStart(12, '0')}`;

const hubRow = (entry: Entry) => ({
  kind: 'document',
  target: entry.documentPath,
  id: documentIdOf(entry.documentPath),
  path: entry.documentPath,
  title: entry.title,
  count: entry.count,
});

const orphanRow = (entry: Entry) => ({
  id: documentIdOf(entry.documentPath),
  path: entry.documentPath,
  title: entry.title,
});

const graphNode = (documentPath: string, title: string, managed: boolean) => ({
  key: `node:${documentPath}`,
  kind: 'document',
  target: documentPath,
  id: documentIdOf(documentPath),
  path: documentPath,
  title,
  anchor: null,
  cluster: null,
  category: null,
  tags: [],
  managed,
});

const EMPTY_GRAPH = { nodes: [], links: [], truncated: false };

beforeEach(() => {
  vi.mocked(readLinkGraph).mockClear();
  window.localStorage.clear();
  builtinReferenced = true;
  graphFailure = null;
  graphResponse = null;
  graphResponseFactory = null;
  listEntries = entries;
  hubItems = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      switch (brainApiRoute(input)) {
        case 'links/hubs':
          return Response.json({ items: hubItems ?? listEntries.map(hubRow) });
        case 'links/orphans':
          return Response.json({ items: listEntries.map(orphanRow) });
        case 'links/graph':
          if (graphResponseFactory !== null) return graphResponseFactory();
          if (graphResponse !== null) return graphResponse;
          if (graphFailure) throw graphFailure;
          return Response.json({
            nodes: entries.map((entry) =>
              graphNode(entry.documentPath, entry.title, entry.documentPath.includes('builtin-')),
            ),
            links: builtinReferenced
              ? [{ from: 'node:docs/Destination.md', to: 'node:__skill__/global/builtin-linked' }]
              : [],
            truncated: false,
          });
        default:
          return new Response(null, { status: 404 });
      }
    }),
  );
});

afterEach(async () => {
  cleanup();
  queryClient.clear();
  await Promise.allSettled(vi.mocked(readLinkGraph).mock.results.map((result) => result.value));
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.history.replaceState(null, '', window.location.pathname);
});

describe.each(['Hubs', 'Orphans'])('fullscreen %s', (mode) => {
  test('retains skill rows missing from the graph answer', async () => {
    graphResponseFactory = () =>
      Response.json({
        nodes: [graphNode('.claude/skills/builtin-unused/SKILL.md', 'Unused builtin', true)],
        links: [],
        truncated: false,
      });
    renderWithI18n(<GraphPanel activePath="docs/Active.md" />);
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    await userEvent.click(screen.getByRole('button', { name: mode, exact: true }));
    await screen.findByRole('button', { name: /Team guide/ });
    expect(screen.queryByRole('button', { name: /Unused builtin/ })).toBeNull();
  });

  test('keeps skill rows when the graph is truncated and still respects hiding all skills', async () => {
    graphResponseFactory = () =>
      Response.json({
        nodes: [graphNode('__skill__/global/builtin-linked', 'Referenced builtin', true)],
        links: [],
        truncated: true,
      });
    renderWithI18n(<GraphPanel activePath="docs/Active.md" />);
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    await userEvent.click(screen.getByRole('button', { name: mode, exact: true }));
    await screen.findByRole('button', { name: /Referenced builtin/ });
    expect(screen.getByRole('button', { name: /Team guide/ })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Hide skill nodes' }));
    expect(screen.queryByRole('button', { name: /Referenced builtin/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Team guide/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Destination/ })).toBeTruthy();
  });

  test('keeps an empty list empty without a skill failure notice', async () => {
    listEntries = [];
    graphFailure = new Error('Graph classification unavailable');
    renderWithI18n(<GraphPanel activePath="docs/Active.md" />);
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    await userEvent.click(screen.getByRole('button', { name: mode, exact: true }));
    await screen.findByText(
      mode === 'Hubs'
        ? 'No hub pages yet. Hubs appear once pages accumulate inbound graph links.'
        : 'No disconnected pages. Pages appear here only when they have no incoming and no outgoing graph edges.',
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('keeps cached skill classification usable after a failed refresh', async () => {
    renderWithI18n(<GraphPanel activePath="docs/Active.md" />);
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    await userEvent.click(screen.getByRole('button', { name: mode, exact: true }));
    await screen.findByRole('button', { name: /Team guide/ });
    graphResponse = Promise.resolve(
      Response.json(
        { code: 'INTERNAL_SERVER_ERROR', message: 'Graph unavailable' },
        { status: 500 },
      ),
    );
    invalidateChannelResources(['graph']);
    await vi.waitFor(() =>
      expect(
        queryClient.getQueryCache().findAll({
          predicate: (query) => query.meta?.diagnostic === 'fullscreen-graph-skills',
        })[0]?.state.status,
      ).toBe('error'),
    );
    expect(screen.getByRole('button', { name: /Team guide/ })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  test('keeps unavailable skill rows distinct from an empty result', async () => {
    listEntries = entries.filter((entry) => entry.documentPath !== 'docs/Destination.md');
    graphFailure = new Error('Graph classification unavailable');
    renderWithI18n(<GraphPanel activePath="docs/Active.md" />);
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    await userEvent.click(screen.getByRole('button', { name: mode, exact: true }));
    await screen.findByText(
      "Couldn't load skill pages. Try again or hide skill nodes.",
      {},
      { timeout: 4000 },
    );
    expect(screen.queryByText('No results')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Hide skill nodes' }));
    await screen.findByText('No results');
    expect(screen.queryByText(/Couldn't load skill pages/)).toBeNull();
  });

  test('reports no results when the skill toggle hides every row', async () => {
    listEntries = entries.filter((entry) => entry.documentPath !== 'docs/Destination.md');
    window.localStorage.setItem('ok-graph-fullscreen-skill-nodes-v1', 'false');
    renderWithI18n(<GraphPanel activePath="docs/Active.md" />);
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    await userEvent.click(screen.getByRole('button', { name: mode, exact: true }));
    await screen.findByText('No results');
    expect(screen.queryByRole('button', { name: /Team guide/ })).toBeNull();
  });

  test('hides skill pages and references when skills are off, and restores them when on', async () => {
    renderWithI18n(<GraphPanel activePath="docs/Active.md" />);
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    await userEvent.click(screen.getByRole('button', { name: mode, exact: true }));
    await screen.findByRole('button', { name: /Team guide/ });
    await screen.findByRole('button', { name: /Personal guide/ });
    await screen.findByRole('button', { name: /Skill reference/ });

    await userEvent.click(screen.getByRole('button', { name: 'Hide skill nodes' }));

    expect(screen.queryByRole('button', { name: /Team guide/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Personal guide/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Skill reference/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Destination/ })).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Show skill nodes' }));
    expect(screen.getByRole('button', { name: /Team guide/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Personal guide/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Skill reference/ })).toBeTruthy();
  });

  test('hides unused built-in bundles while retaining referenced and custom skills', async () => {
    renderWithI18n(<GraphPanel activePath="docs/Active.md" />);
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    await userEvent.click(screen.getByRole('button', { name: mode, exact: true }));
    await screen.findByRole('button', { name: /Referenced builtin/ });
    expect(screen.queryByRole('button', { name: /Unused builtin/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Unused reference/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Team guide/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Personal guide/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Destination/ })).toBeTruthy();

    builtinReferenced = false;
    invalidateChannelResources(['graph']);
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Referenced builtin/ })).toBeNull();
    });

    builtinReferenced = true;
    invalidateChannelResources(['files']);
    await screen.findByRole('button', { name: /Referenced builtin/ });
  });

  test('keeps fullscreen open until the destination is ready', async () => {
    let complete = () => {};
    const requested = vi.fn();
    renderWithI18n(
      <GraphPanel
        activePath="docs/Active.md"
        onDestinationRequested={(documentPath, onComplete) => {
          requested(documentPath);
          complete = () => onComplete?.();
        }}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    await userEvent.click(screen.getByRole('button', { name: mode, exact: true }));
    await userEvent.click(await screen.findByRole('button', { name: /Destination/ }));
    expect(window.location.hash).toBe('#/docs/Destination.md');
    expect(requested).toHaveBeenCalledWith('docs/Destination.md');
    expect(screen.getByRole('button', { name: 'Collapse graph' })).toBeTruthy();

    complete();

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Collapse graph' })).toBeNull();
    });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Expand graph' }));
  });

  test('preserves focus placed on the destination by the host', async () => {
    const destination = document.createElement('div');
    destination.tabIndex = 0;
    document.body.appendChild(destination);
    try {
      renderWithI18n(
        <GraphPanel
          activePath="docs/Active.md"
          onDestinationRequested={(_documentPath, onComplete) => {
            destination.focus();
            onComplete?.();
          }}
        />,
      );
      await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
      await userEvent.click(screen.getByRole('button', { name: mode, exact: true }));
      await userEvent.click(await screen.findByRole('button', { name: /Destination/ }));
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Collapse graph' })).toBeNull(),
      );
      expect(document.activeElement).toBe(destination);
    } finally {
      destination.remove();
    }
  });

  test('keeps a new manual retry pending after a background failure settles', async () => {
    graphFailure = new Error('Graph classification unavailable');
    renderWithI18n(<GraphPanel activePath="docs/Active.md" />);
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    await userEvent.click(screen.getByRole('button', { name: mode, exact: true }));
    await screen.findByRole('alert', {}, { timeout: 4000 });
    const firstAlert = screen.getByRole('alert');
    const pending = Promise.withResolvers<Response>();
    const graphRequestCount = () =>
      vi.mocked(fetch).mock.calls.filter(([input]) => brainApiRoute(input) === 'links/graph')
        .length;
    const requestsBefore = graphRequestCount();
    screen.getByRole('button', { name: 'Try again', exact: true }).focus();
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (
        event.type !== 'updated' ||
        event.action.type !== 'error' ||
        event.query.meta?.diagnostic !== 'fullscreen-graph-skills'
      )
        return;
      unsubscribe();
      graphResponse = pending.promise;
      screen.getByRole('button', { name: 'Try again', exact: true }).click();
    });
    try {
      graphResponse = Promise.resolve(
        Response.json(
          { code: 'INTERNAL_SERVER_ERROR', message: 'Graph unavailable' },
          { status: 500 },
        ),
      );
      await act(async () => {
        invalidateChannelResources(['graph']);
        await vi.waitFor(() => expect(graphRequestCount()).toBe(requestsBefore + 2));
      });
      expect(screen.getByRole('button', { name: 'Retrying', exact: true })).toBe(
        document.activeElement,
      );
      expect(screen.getByRole('alert')).toBe(firstAlert);
      pending.resolve(
        Response.json(
          { code: 'INTERNAL_SERVER_ERROR', message: 'Graph unavailable' },
          { status: 500 },
        ),
      );
      await screen.findByRole('button', { name: 'Try again', exact: true });
      expect(screen.getByRole('alert')).not.toBe(firstAlert);
    } finally {
      unsubscribe();
      pending.resolve(Response.json(EMPTY_GRAPH));
    }
  });

  test.each([false, true])(
    'keeps ordinary rows available when only the graph read fails (join background: %s)',
    async (joinBackground) => {
      graphFailure = new Error('Graph classification unavailable');
      renderWithI18n(<GraphPanel activePath="docs/Active.md" />);
      await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
      await userEvent.click(screen.getByRole('button', { name: mode, exact: true }));
      await screen.findByText(
        "Couldn't load skill pages. Try again or hide skill nodes.",
        {},
        { timeout: 4000 },
      );
      expect(screen.getByRole('button', { name: /Destination/ })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Unused builtin/ })).toBeNull();
      expect(screen.queryByText('No results')).toBeNull();
      expect(screen.queryByRole('button', { name: /Team guide/ })).toBeNull();
      const firstAlert = screen.getByRole('alert');
      const graphRequestCount = () =>
        vi.mocked(fetch).mock.calls.filter(([input]) => brainApiRoute(input) === 'links/graph')
          .length;
      const requestsBeforeBackground = graphRequestCount();
      const background = Promise.withResolvers<Response>();
      graphResponse = background.promise;
      screen.getByRole('button', { name: 'Try again', exact: true }).focus();
      await act(async () => {
        invalidateChannelResources(['graph']);
        await vi.waitFor(() => expect(graphRequestCount()).toBe(requestsBeforeBackground + 1));
      });
      const backgroundRetry = screen.getByRole('button', { name: 'Try again', exact: true });
      expect(document.activeElement).toBe(backgroundRetry);
      expect(screen.getByRole('alert')).toBe(firstAlert);
      background.resolve(
        Response.json(
          { code: 'INTERNAL_SERVER_ERROR', message: 'Graph unavailable' },
          { status: 500 },
        ),
      );
      await act(async () => {
        await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
      });
      const settledAlert = screen.getByRole('alert');
      expect(settledAlert).toBe(firstAlert);
      expect(screen.getByRole('button', { name: 'Try again', exact: true })).toBe(backgroundRetry);
      expect(document.activeElement).toBe(backgroundRetry);
      const pending = Promise.withResolvers<Response>();
      graphResponse = pending.promise;
      const requestsBeforeManual = graphRequestCount();
      if (joinBackground) {
        await act(async () => {
          invalidateChannelResources(['graph']);
          await vi.waitFor(() => expect(graphRequestCount()).toBe(requestsBeforeManual + 1));
        });
      }
      await userEvent.click(screen.getByRole('button', { name: 'Try again', exact: true }));
      await vi.waitFor(() => expect(graphRequestCount()).toBe(requestsBeforeManual + 1));
      const retrying = await screen.findByRole('button', { name: 'Retrying', exact: true });
      expect(retrying.getAttribute('aria-disabled')).toBe('true');
      expect(document.activeElement).toBe(retrying);
      const requestsBeforeEnter = graphRequestCount();
      await userEvent.keyboard('{Enter}');
      expect(graphRequestCount()).toBe(requestsBeforeEnter);
      const replacement = Promise.withResolvers<Response>();
      graphResponse = replacement.promise;
      const requestsBeforeReplacement = graphRequestCount();
      await act(async () => {
        invalidateChannelResources(['graph']);
        await vi.waitFor(() => expect(graphRequestCount()).toBe(requestsBeforeReplacement + 1));
      });
      expect(screen.getByRole('button', { name: 'Retrying', exact: true })).toBe(retrying);
      expect(document.activeElement).toBe(retrying);
      expect(screen.getByRole('alert')).toBe(settledAlert);
      pending.resolve(Response.json(EMPTY_GRAPH));
      replacement.resolve(
        Response.json(
          { code: 'INTERNAL_SERVER_ERROR', message: 'Graph unavailable' },
          { status: 500 },
        ),
      );
      const tryAgain = await screen.findByRole('button', { name: 'Try again', exact: true });
      expect(document.activeElement).toBe(tryAgain);
      expect(screen.getByRole('alert')).not.toBe(settledAlert);
      const listsBeforeRetry = vi
        .mocked(fetch)
        .mock.calls.filter(([input]) =>
          ['links/hubs', 'links/orphans'].includes(brainApiRoute(input) ?? ''),
        ).length;
      graphFailure = null;
      graphResponse = null;
      graphResponseFactory = null;
      await userEvent.click(tryAgain);
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      await screen.findByRole('button', { name: /Team guide/ });
      await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Collapse graph' }));
      expect(
        vi
          .mocked(fetch)
          .mock.calls.filter(([input]) =>
            ['links/hubs', 'links/orphans'].includes(brainApiRoute(input) ?? ''),
          ).length,
      ).toBe(listsBeforeRetry);
    },
  );
});

describe('fullscreen Hubs with a target no page exists at', () => {
  test('lists the missing target as text that says it is not written yet, not as a button', async () => {
    const [destination] = entries;
    hubItems = [
      { kind: 'missing_document', target: 'docs/Someday', count: 4 },
      hubRow(destination),
    ];
    renderWithI18n(<GraphPanel activePath="docs/Active.md" />);
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    await userEvent.click(screen.getByRole('button', { name: 'Hubs', exact: true }));

    const written = await screen.findByRole('button', { name: /Destination/ });
    expect(within(written).queryByText('Not written yet')).toBeNull();

    const missingTitle = screen.getByText('docs/Someday');
    expect(missingTitle.closest('button')).toBeNull();
    expect(screen.queryByRole('button', { name: /docs\/Someday/ })).toBeNull();
    const missingRow = missingTitle.parentElement?.parentElement;
    if (!(missingRow instanceof HTMLElement))
      throw new Error('the missing hub row is not rendered');
    expect(within(missingRow).getByText('Not written yet')).toBeTruthy();
    expect(within(missingRow).getByText('4')).toBeTruthy();
    expect(screen.getAllByText('Not written yet')).toHaveLength(1);
  });
});

describe('fullscreen Hubs with a folder target', () => {
  test('names the folder row by its path once and says it is a folder', async () => {
    const [destination] = entries;
    hubItems = [
      { kind: 'folder', target: 'guides', path: 'guides', count: 3 },
      hubRow(destination),
    ];
    renderWithI18n(<GraphPanel activePath="docs/Active.md" />);
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    await userEvent.click(screen.getByRole('button', { name: 'Hubs', exact: true }));

    const folder = await screen.findByRole('button', { name: 'guides Folder 3' });
    expect(within(folder).getAllByText('guides')).toHaveLength(1);
  });
});

expectPageListDoublesToConform('usePageList');
