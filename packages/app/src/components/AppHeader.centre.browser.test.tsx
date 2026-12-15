import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/data/query-client';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const SEARCH_NAME = /^Search(\s|$)/;

const search = vi.hoisted(() => ({
  served: true,
  listeners: new Set<() => void>(),
}));

function serveSearch(served: boolean): void {
  search.served = served;
  for (const listener of search.listeners) listener();
}

vi.mock('@/lib/brain-capabilities', async () => {
  const actual = await vi.importActual<typeof import('@/lib/brain-capabilities')>(
    '@/lib/brain-capabilities',
  );
  const { useSyncExternalStore } = await vi.importActual<typeof import('react')>('react');
  const subscribe = (listener: () => void) => {
    search.listeners.add(listener);
    return () => search.listeners.delete(listener);
  };
  return {
    ...actual,
    useServerServesSearch: () => useSyncExternalStore(subscribe, () => search.served),
  };
});
vi.mock('@/lib/single-file-mode', () => ({ useSingleFileMode: () => false }));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeDocName: 'docs/notes',
    activeTarget: { kind: 'doc' },
    activeProvider: null,
  }),
}));
vi.mock('@/presence/PresenceBar', () => ({
  PresenceBar: () => <div data-testid="presence-bar" />,
}));
vi.mock('@/components/HelpPopover', () => ({
  HelpPopover: () => <button type="button">Resources</button>,
}));

const { AppHeader } = await import('./AppHeader');

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(): Promise<void> {
  await act(async () => {
    await nextFrame();
    await nextFrame();
    await nextFrame();
  });
}

function folded(): boolean {
  return screen.queryByTestId('header-overflow-actions-trigger') !== null;
}

function renderAt(width: number) {
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <div style={{ width: `${width}px` }}>
          <AppHeader onOpenSearch={() => {}} onSearchIntent={() => {}} />
        </div>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

function searchLabelShown(): boolean {
  const label = within(screen.getByRole('button', { name: SEARCH_NAME })).queryByText(SEARCH_NAME);
  const row = label?.parentElement;
  if (label == null || row == null) return false;
  const shown = label.getBoundingClientRect();
  const visible = row.getBoundingClientRect();
  return shown.width > 0 && shown.top >= visible.top && shown.bottom <= visible.bottom;
}

async function readingAt(width: number): Promise<{ folded: boolean; labelShown: boolean }> {
  const view = renderAt(width);
  await settle();
  await document.fonts.ready;
  await settle();
  const reading = { folded: folded(), labelShown: searchLabelShown() };
  view.unmount();
  return reading;
}

async function narrowestInline(): Promise<number> {
  let folds = 200;
  let fits = 2400;
  expect((await readingAt(folds)).folded, 'the header folds at its narrowest').toBe(true);
  expect((await readingAt(fits)).folded, 'the header stays inline when wide').toBe(false);
  while (fits - folds > 1) {
    const middle = Math.floor((folds + fits) / 2);
    if ((await readingAt(middle)).folded) folds = middle;
    else fits = middle;
  }
  return fits;
}

beforeEach(() => {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      platform: 'darwin',
      config: {},
      state: { query: () => Promise.resolve({}) },
    },
  });
});

afterEach(() => {
  cleanup();
  serveSearch(true);
  Reflect.deleteProperty(window, 'okDesktop');
});

test('the trailing group folds while the search bar still shows its label', async () => {
  const fits = await narrowestInline();

  expect(await readingAt(fits), 'at the narrowest inline width').toEqual({
    folded: false,
    labelShown: true,
  });
  expect(await readingAt(fits - 1), 'one pixel narrower').toEqual({
    folded: true,
    labelShown: true,
  });
});

test('a search bar that arrives after mount re-drives the fold', async () => {
  serveSearch(true);
  const width = (await narrowestInline()) - 1;

  serveSearch(false);
  renderAt(width);
  await settle();
  expect(folded(), 'without a search bar the trailing group keeps its room').toBe(false);

  act(() => serveSearch(true));

  await expect.poll(folded).toBe(true);
  expect(searchLabelShown()).toBe(true);
});
