import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fallbackGraphPalette } from '@/components/graph-theme';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('react-force-graph-2d', () => ({ default: () => null }));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: new Set(['notes']) }),
}));

const { GraphView } = await import('./GraphView');
const { bindSystemChannel } = await import('@/lib/system-channel-liveness');

function graphRequests(): number {
  return vi.mocked(fetch).mock.calls.filter(([input]) => brainApiRoute(input) === 'links/graph')
    .length;
}

function returnToTab(): void {
  const visibility = vi.spyOn(document, 'visibilityState', 'get');
  window.dispatchEvent(new Event('blur'));
  for (const state of ['hidden', 'visible'] as const) {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  }
  window.dispatchEvent(new Event('focus'));
  visibility.mockRestore();
}

async function mountLoaded(): Promise<void> {
  renderWithI18n(<GraphView activeDocName="notes" palette={fallbackGraphPalette('light')} />);
  await screen.findByText('No links yet. Add wiki links or markdown links to build a graph.');
  expect(graphRequests()).toBe(1);
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      brainApiRoute(input) === 'links/graph'
        ? Response.json({ nodes: [], links: [], truncated: false })
        : new Response(null, { status: 404 }),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the link graph when the tab is resumed', () => {
  test('while the system socket stays live, tab switches never refetch the graph', async ({
    onTestFinished,
  }) => {
    const channel = bindSystemChannel(() => true);
    onTestFinished(() => channel.release());
    channel.live();
    await mountLoaded();

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await act(async () => {
      for (let switches = 0; switches < 5; switches += 1) returnToTab();
      await vi.advanceTimersByTimeAsync(20);
      await vi.dynamicImportSettled();
    });

    expect(graphRequests()).toBe(1);
  });

  test('without a system socket one tab switch refetches the graph once, not once per event', async () => {
    await mountLoaded();

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await act(async () => {
      returnToTab();
      await vi.advanceTimersByTimeAsync(20);
      await vi.dynamicImportSettled();
    });

    expect(graphRequests()).toBe(2);
  });
});

expectPageListDoublesToConform('usePageList');
