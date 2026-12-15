import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({
      pages: new Set(['docs/Active', 'docs/alone']),
      pageTitles: new Map([
        ['docs/Active', 'Active'],
        ['docs/alone', 'Alone'],
      ]),
    }),
}));
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/components/GraphView', () => ({
  GraphView: () => <div data-testid="graph-view" />,
}));

const { GraphPanel } = await import('./GraphPanel');
const { queryClient } = await import('@/lib/data/query-client');
const { invalidateChannelResources } = await import('@/lib/data/resource');

const SKILL_DOC = '.claude/skills/team-guide/SKILL';

function indexBuilding(retryAfterSeconds: number): Response {
  return Response.json(
    {
      defined: true,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Link index is building',
      data: { reason: 'index_building', retryAfterSeconds },
    },
    { status: 503, headers: { 'Retry-After': String(retryAfterSeconds) } },
  );
}

const ALONE_ID = '00000000-0000-4000-8000-0000000000a1';
const SKILL_ID = '00000000-0000-4000-8000-0000000000a2';

function orphansFound(): Response {
  return Response.json({ items: [{ id: ALONE_ID, path: 'docs/alone.md', title: 'Alone' }] });
}

function orphansWithSkills(): Response {
  return Response.json({
    items: [
      { id: ALONE_ID, path: 'docs/alone.md', title: 'Alone' },
      { id: SKILL_ID, path: `${SKILL_DOC}.md`, title: 'Team guide' },
    ],
  });
}

function graphReady(): Response {
  return Response.json({
    nodes: [
      {
        key: 'skill',
        kind: 'document',
        target: `${SKILL_DOC}.md`,
        id: SKILL_ID,
        path: `${SKILL_DOC}.md`,
        title: 'Team guide',
        anchor: null,
        cluster: null,
        category: null,
        tags: [],
        managed: false,
      },
    ],
    links: [],
    truncated: false,
  });
}

async function graphSettled(): Promise<void> {
  await vi.waitFor(() =>
    expect(
      queryClient
        .getQueryCache()
        .findAll({ predicate: (query) => query.meta?.diagnostic === 'fullscreen-graph-skills' })[0]
        ?.state.status,
    ).toBe('error'),
  );
  await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
}

let orphanAnswers: (() => Response)[];
let orphanRequests = 0;
let graphAnswers: (() => Response)[];
let graphRequests = 0;

async function mountOrphans(): Promise<void> {
  renderWithI18n(
    <TooltipProvider>
      <GraphPanel activeDocName="docs/Active" />
    </TooltipProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
  await userEvent.click(screen.getByRole('button', { name: 'Orphans' }));
}

beforeEach(() => {
  orphanRequests = 0;
  graphRequests = 0;
  graphAnswers = [() => Response.json({ nodes: [], links: [], truncated: false })];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      switch (brainApiRoute(input)) {
        case 'links/orphans':
          orphanRequests += 1;
          return orphanAnswers[Math.min(orphanRequests, orphanAnswers.length) - 1]();
        case 'links/graph':
          graphRequests += 1;
          return graphAnswers[Math.min(graphRequests, graphAnswers.length) - 1]();
        default:
          return new Response(null, { status: 404 });
      }
    }),
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe('the expanded graph orphans view while the link index is building', () => {
  test('shows one status when the list and graph are both building', async () => {
    orphanAnswers = [orphansWithSkills, () => indexBuilding(45)];
    graphAnswers = [() => indexBuilding(45)];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await mountOrphans();
      await screen.findByText('Preparing links');
      await graphSettled();
      expect(screen.getAllByText('Preparing links')).toHaveLength(1);
      expect(graphRequests).toBe(1);
      expect(warn).not.toHaveBeenCalled();
      invalidateChannelResources(['graph']);
      await vi.waitFor(() => expect(orphanRequests).toBe(2));
      await graphSettled();
      expect(screen.getAllByText('Preparing links')).toHaveLength(1);
      expect(graphRequests).toBe(2);
      expect(warn).not.toHaveBeenCalled();
      graphAnswers = [
        () =>
          Response.json(
            { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Unexpected graph failure' },
            { status: 500 },
          ),
      ];
      invalidateChannelResources(['graph']);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    } finally {
      warn.mockRestore();
    }
  });

  test('keeps ordinary rows and honors the graph-only building wait', async () => {
    orphanAnswers = [orphansWithSkills];
    graphAnswers = [() => indexBuilding(1), graphReady];
    await mountOrphans();
    await screen.findByText('Preparing links');
    expect(screen.getAllByText('Preparing links')).toHaveLength(1);
    expect(await screen.findByText('Alone')).toBeTruthy();
    expect(graphRequests).toBe(1);
    await vi.waitFor(() => expect(screen.queryByText('Preparing links')).toBeNull(), {
      timeout: 5000,
    });
    expect(graphRequests).toBe(2);
    expect(orphanRequests).toBe(1);
  });

  test('shows Preparing links as a status instead of the server message', async () => {
    orphanAnswers = [() => indexBuilding(45)];
    await mountOrphans();

    const status = await screen.findByText('Preparing links');
    expect(status.closest('[role="status"]')).not.toBeNull();
    expect(screen.queryByText('Link index is building')).toBeNull();
    expect(orphanRequests).toBe(1);
  });

  test('asks again after Retry-After and lists the orphans once the index answers', async () => {
    orphanAnswers = [() => indexBuilding(1), () => indexBuilding(1), orphansFound];
    await mountOrphans();

    await screen.findByText('Preparing links', {}, { timeout: 5_000 });
    expect(await screen.findByText('Alone', {}, { timeout: 5_000 })).toBeTruthy();
    expect(screen.queryByText('Preparing links')).toBeNull();
    expect(orphanRequests).toBe(3);
  });
});

expectPageListDoublesToConform('usePageList');
