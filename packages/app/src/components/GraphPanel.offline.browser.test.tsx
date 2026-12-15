import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { notifyConnectionRecovered } from '@/lib/connectivity-retry';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: new Set(['notes']) }),
}));
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/components/GraphView', () => ({
  GraphView: () => <div data-testid="graph-view" />,
}));

const { GraphPanel } = await import('./GraphPanel');
const { queryClient } = await import('@/lib/data/query-client');

const OFFLINE = 'Not available offline. This will load when you reconnect.';
const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const AFTER_ONE_RETRY = { timeout: 4_000 };
let failure: Error | null;
let graphOnlyFailure = false;
let pendingGraph: Promise<Response> | null = null;
const SKILL_DOC = '.claude/skills/offline-team/SKILL';
const NOTES_ID = '00000000-0000-4000-8000-0000000000b1';
const SKILL_ID = '00000000-0000-4000-8000-0000000000b2';
const SKILL_NODE = {
  key: 'skill',
  kind: 'document',
  target: `${SKILL_DOC}.md`,
  id: SKILL_ID,
  path: `${SKILL_DOC}.md`,
  title: 'Team skill',
  anchor: null,
  cluster: null,
  category: null,
  tags: [],
  managed: false,
};

beforeEach(() => {
  setBrowserBrainId(BRAIN_ID);
  window.history.replaceState(null, '', '/');
  failure = new TypeError('Failed to fetch');
  graphOnlyFailure = false;
  pendingGraph = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const route = brainApiRoute(input);
      if (route === 'links/graph' && pendingGraph !== null) return pendingGraph;
      if (failure && (!graphOnlyFailure || route === 'links/graph')) throw failure;
      switch (route) {
        case 'links/orphans':
          return Response.json({
            items: graphOnlyFailure
              ? [
                  { id: NOTES_ID, path: 'notes.md', title: 'Notes' },
                  { id: SKILL_ID, path: `${SKILL_DOC}.md`, title: 'Team skill' },
                ]
              : [],
          });
        case 'links/hubs':
          return Response.json({
            items: graphOnlyFailure
              ? [
                  {
                    kind: 'document',
                    target: 'notes.md',
                    id: NOTES_ID,
                    path: 'notes.md',
                    title: 'Notes',
                    count: 2,
                  },
                  {
                    kind: 'document',
                    target: `${SKILL_DOC}.md`,
                    id: SKILL_ID,
                    path: `${SKILL_DOC}.md`,
                    title: 'Team skill',
                    count: 1,
                  },
                ]
              : [],
          });
        case 'links/graph':
          return Response.json({
            nodes: graphOnlyFailure ? [SKILL_NODE] : [],
            links: [],
            truncated: false,
          });
        default:
          return new Response(null, { status: 404 });
      }
    }),
  );
});

afterEach(() => {
  setBrowserBrainId(null);
  cleanup();
  queryClient.clear();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

const modes = [
  {
    mode: 'Orphans',
    empty:
      'No disconnected pages. Pages appear here only when they have no incoming and no outgoing graph edges.',
  },
  {
    mode: 'Hubs',
    empty: 'No hub pages yet. Hubs appear once pages accumulate inbound graph links.',
  },
];

describe.each(modes)('$mode offline loading', ({ mode, empty }) => {
  async function mount() {
    renderWithI18n(
      <TooltipProvider>
        <GraphPanel activeDocName="notes" />
      </TooltipProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    await userEvent.click(screen.getByRole('button', { name: mode }));
  }

  test('a graph-only offline failure keeps rows and recovers without a retry control', async () => {
    window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
    graphOnlyFailure = true;
    await mount();
    await screen.findByText(OFFLINE, {}, AFTER_ONE_RETRY);
    expect(screen.getByRole('button', { name: /Notes/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again', exact: true })).toBeNull();
    expect(screen.queryByText('No results')).toBeNull();
    const offlineNotice = screen.getByText(OFFLINE);
    const pending = Promise.withResolvers<Response>();
    pendingGraph = pending.promise;
    const attempts = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => brainApiRoute(input) === 'links/graph').length;
    await vi.waitFor(
      () =>
        expect(
          vi.mocked(fetch).mock.calls.filter(([input]) => brainApiRoute(input) === 'links/graph')
            .length,
        ).toBe(attempts + 1),
      { timeout: 4000 },
    );
    expect(screen.getByText(OFFLINE)).toBe(offlineNotice);
    expect(offlineNotice.isConnected).toBe(true);
    expect(screen.queryByRole('button', { name: 'Try again', exact: true })).toBeNull();
    failure = null;
    pending.resolve(Response.json({ nodes: [SKILL_NODE], links: [], truncated: false }));
    await screen.findByRole('button', { name: /Team skill/ });
    expect(screen.queryByText(OFFLINE)).toBeNull();
  });

  test('cloud network failure shows plain copy and reloads on reconnect', async () => {
    window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
    await mount();
    expect((await screen.findAllByText(OFFLINE, {}, AFTER_ONE_RETRY)).length).toBeGreaterThan(0);
    expect(screen.queryByText('Failed to fetch')).toBeNull();
    failure = null;
    act(() => notifyConnectionRecovered());
    await waitFor(() => expect(screen.queryByText(OFFLINE)).toBeNull());
    expect(await screen.findByText(empty)).toBeTruthy();
  });

  test.each([new Error('Permission denied'), new TypeError('Cannot read properties of undefined')])(
    'non-network failures retain the existing error: %s',
    async (error) => {
      window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
      failure = error;
      await mount();
      expect(
        (await screen.findAllByText(error.message, {}, AFTER_ONE_RETRY)).length,
      ).toBeGreaterThan(0);
      expect(screen.queryByText(OFFLINE)).toBeNull();
    },
  );

  test('local network failures retain the existing error', async () => {
    await mount();
    expect(
      (await screen.findAllByText('Failed to fetch', {}, AFTER_ONE_RETRY)).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(OFFLINE)).toBeNull();
    const attempts = vi.mocked(fetch).mock.calls.length;
    act(() => notifyConnectionRecovered());
    expect(vi.mocked(fetch).mock.calls.length).toBe(attempts);
  });
});

expectPageListDoublesToConform('usePageList');
