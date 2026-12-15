import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import type { PageMeta } from '@/components/PageListContext';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { queryClient } from '@/lib/data/query-client';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

vi.doMock('@/lib/perf', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    ProfilerBoundary: ({ children }: { children: ReactNode }) => children,
  };
});

vi.doMock('@/lib/use-collab-url', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useCollabUrl: () => ({
      collabUrl: 'ws://localhost:1/collab',
      attempts: 0,
      terminal: false,
      lastError: null,
      retry: () => {},
    }),
  };
});

const PLAN = 'notes/plan';

const listingAsMarkdown = pageListDouble({
  pages: new Set([PLAN]),
  pageExtensions: new Map([[PLAN, '.md']]),
  folderPaths: new Set(['notes']),
});

const listingAsMdx = pageListDouble({
  pages: new Set([PLAN]),
  pageExtensions: new Map([[PLAN, '.mdx']]),
  folderPaths: new Set(['notes']),
});

let shownListing = listingAsMarkdown;
const listingSubscribers = new Set<() => void>();

function publishListing(listing: PageList) {
  setPageListCache({
    pages: listing.pages,
    folderPaths: listing.folderPaths,
    pagesBySlug: listing.pagesBySlug,
    pageExtensions: listing.pageExtensions,
    assetPaths: listing.assetPaths,
    filePaths: listing.filePaths,
    documentIndex: listing.documentIndex,
  });
}

function showListing(listing: PageList) {
  shownListing = listing;
  publishListing(listing);
  for (const notify of listingSubscribers) notify();
}

function subscribeToListing(notify: () => void) {
  listingSubscribers.add(notify);
  return () => {
    listingSubscribers.delete(notify);
  };
}

function useShownListing() {
  return useSyncExternalStore(subscribeToListing, () => shownListing);
}

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    PageListProvider: ({ children }: { children: ReactNode }) => children,
    usePageList: useShownListing,
    useOptionalPageList: useShownListing,
  };
});

vi.doMock('@/components/handoff/TerminalLaunchContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, TerminalLaunchProvider: ({ children }: { children: ReactNode }) => children };
});

vi.doMock('@/lib/api-config', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    fetchApiConfig: () =>
      Promise.resolve({
        status: 'ok' as const,
        config: { collabUrl: null, previewUrl: null, port: 0, singleFile: false },
      }),
  };
});

vi.doMock('@/lib/use-server-keepalive', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, useServerKeepalive: () => {} };
});

vi.doMock('@/lib/single-file-mode', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    SingleFileModeProvider: ({ children }: { children: ReactNode }) => children,
    useSingleFileMode: () => false,
  };
});

vi.doMock('@/components/ConnectingBanner', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, ConnectingBanner: () => null };
});

vi.doMock('@/components/SystemDocSubscriber', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, SystemDocSubscriber: () => null };
});

vi.doMock('@/editor/EditorLifecycleFlush', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, EditorLifecycleFlush: () => null };
});

vi.doMock('@/editor/BackgroundThrottleReporter', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, BackgroundThrottleReporter: () => null };
});

vi.doMock('@/editor/StaleTabReloadPrompt', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, StaleTabReloadPrompt: () => null };
});

vi.doMock('@/components/CommandPalette', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, CommandPalette: () => null };
});

vi.doMock('@/components/FileSidebar', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, FileSidebar: () => null };
});

vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, isNewItemShortcut: () => false, NewItemDialog: () => null };
});

vi.doMock('@/components/FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    FileSidebarProvider: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  };
});

const { useDocumentContext } = await import('@/editor/DocumentContext');
const { docTabId } = await import('@/editor/editor-tabs');
const { useUnresolvedPageAddress } = await import('@/lib/unresolved-page-address');
const { hashFromAssetPath } = await import('@/lib/doc-hash');

type ProviderPool = NonNullable<ReturnType<typeof useDocumentContext>['providerPool']>;
let renderedPool: ProviderPool | null = null;

function TabsUnderTest() {
  const ctx = useDocumentContext();
  const unresolved = useUnresolvedPageAddress();
  renderedPool = ctx.providerPool;
  return (
    <>
      <span data-testid="active-tab">{ctx.activeTabId ?? ''}</span>
      <span data-testid="unresolved-address">{unresolved ?? ''}</span>
    </>
  );
}

vi.doMock('@/components/EditorPane', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, EditorPane: TabsUnderTest };
});

const { App } = await import('./App');
const { installSettingsApi } = await import('@/lib/data/settings-api.test-helper');

let settingsApi: SettingsApiFake | undefined;

beforeEach(() => {
  settingsApi = installSettingsApi({ brainSettings: { local: {} } });
});

afterEach(() => {
  cleanup();
  __resetPageListCacheForTests();
  queryClient.clear();
  window.localStorage.clear();
  window.history.replaceState(null, '', window.location.pathname);
  shownListing = listingAsMarkdown;
  renderedPool = null;
  settingsApi?.uninstall();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function pageMetaOf(docId: string, docExt: string): Map<string, PageMeta> {
  return new Map([[PLAN, { size: 1, modified: '2026-12-01T00:00:00.000Z', docId, docExt }]]);
}

function listingOf(docExt: string, docId: string, extra: Partial<PageList> = {}): PageList {
  return pageListDouble({
    pages: new Set([PLAN]),
    pageExtensions: new Map([[PLAN, docExt]]),
    pageMeta: pageMetaOf(docId, docExt),
    folderPaths: new Set(['notes']),
    ...extra,
  });
}

function showSyncedPlanWithLineage(lineageId: string) {
  const pool = renderedPool;
  if (pool === null) throw new Error('the app rendered no provider pool');
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, lineageId);
  const synced = { kind: 'active', docName: PLAN, hasSynced: true, provider: { document } };
  vi.spyOn(pool, 'getActive').mockReturnValue(
    synced as unknown as ReturnType<ProviderPool['getActive']>,
  );
}

async function renderAppAt(hash: string, listing: PageList) {
  shownListing = listing;
  window.history.replaceState(null, '', `${window.location.pathname}${hash}`);
  publishListing(listing);
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <App />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(PLAN)));
}

test('an open, synced page renamed from notes/plan.md to notes/plan.mdx moves its address to the new file', async () => {
  await renderAppAt('#/notes/plan.md#goals', listingOf('.md', 'doc-plan'));
  showSyncedPlanWithLineage('doc-plan');

  showListing(listingOf('.mdx', 'doc-plan'));

  await waitFor(() => expect(window.location.hash).toBe('#/notes/plan.mdx#goals'));
  expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(PLAN));
});

test('a different page listed under the open page name at notes/plan.mdx does not take the notes/plan.md address', async () => {
  await renderAppAt('#/notes/plan.md#goals', listingOf('.md', 'doc-plan'));
  showSyncedPlanWithLineage('doc-plan');

  showListing(listingOf('.mdx', 'doc-unrelated'));

  await waitFor(() =>
    expect(screen.getByTestId('unresolved-address').textContent).toBe('not-found'),
  );
  expect(window.location.hash).toBe('#/notes/plan.md#goals');
});

test('going back to notes/plan.md from a file after the page became notes/plan.mdx shows the old address as not found', async () => {
  const diagram = 'notes/diagram.png';
  await renderAppAt(
    '#/notes/plan.md',
    pageListDouble({ ...listingAsMarkdown, assetPaths: new Set([diagram]) }),
  );
  window.location.hash = hashFromAssetPath(diagram);
  await waitFor(() =>
    expect(screen.getByTestId('active-tab').textContent).not.toBe(docTabId(PLAN)),
  );

  act(() => showListing(pageListDouble({ ...listingAsMdx, assetPaths: new Set([diagram]) })));
  window.location.hash = '#/notes/plan.md';

  await waitFor(() =>
    expect(screen.getByTestId('unresolved-address').textContent).toBe('not-found'),
  );
  expect(window.location.hash).toBe('#/notes/plan.md');
});

test('renaming the open page notes/plan.md to notes/plan.mdx moves the address to the new file', async () => {
  window.history.replaceState(null, '', `${window.location.pathname}#/notes/plan.md#goals`);
  publishListing(shownListing);
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <App />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(PLAN)));

  showListing(listingAsMdx);

  await waitFor(() => expect(window.location.hash).toBe('#/notes/plan.mdx#goals'));
  expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(PLAN));
});
