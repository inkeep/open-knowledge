import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fallbackGraphPalette } from '@/components/graph-theme';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('react-force-graph-2d', () => ({ default: () => null }));
vi.mock('@/lib/documents-events', () => ({
  subscribeToDocumentsChanged: () => () => {},
}));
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
  window.dispatchEvent(new Event('blur'));
  for (const state of ['hidden', 'visible'] as const) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  }
  window.dispatchEvent(new Event('focus'));
}

async function quiet(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

async function mountLoaded(): Promise<void> {
  render(<GraphView activeDocName="notes" palette={fallbackGraphPalette('light')} />);
  await waitFor(() => expect(graphRequests()).toBe(1));
  await quiet();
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
  vi.unstubAllGlobals();
});

describe('the link graph when the tab is resumed', () => {
  test('while the system socket stays live, tab switches never refetch the graph', async () => {
    const channel = bindSystemChannel(() => true);
    channel.live();
    await mountLoaded();

    for (let switches = 0; switches < 5; switches += 1) returnToTab();
    await quiet();

    expect(graphRequests()).toBe(1);
    channel.release();
  });

  test('without a system socket one tab switch refetches the graph once, not once per event', async () => {
    await mountLoaded();

    returnToTab();
    await quiet();

    expect(graphRequests()).toBe(2);
  });
});

expectPageListDoublesToConform('usePageList');
