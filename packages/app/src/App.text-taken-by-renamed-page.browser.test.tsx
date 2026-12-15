import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { Button } from '@/components/ui/base-button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { queryClient } from '@/lib/data/query-client';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

const README = 'guide/README';
const DRAFT = 'guide/draft';

vi.doMock('@/lib/perf', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    ProfilerBoundary: ({ children }: { children: ReactNode }) => children,
  };
});

const stripWhenAddressHandled: (string | null)[] = [];

let hashChangeBeforeRender = false;

vi.doMock('@/lib/doc-hash', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/doc-hash')>();
  return {
    ...actual,
    navigateToHash: (nextHash: string, beforeWrite?: (hash: string) => void) => {
      const oldURL = window.location.href;
      actual.navigateToHash(nextHash, beforeWrite);
      if (!hashChangeBeforeRender || beforeWrite === undefined || window.location.href === oldURL) {
        return;
      }
      stripWhenAddressHandled.push(screen.queryByTestId('visible-tabs')?.textContent ?? null);
      window.dispatchEvent(
        new HashChangeEvent('hashchange', { oldURL, newURL: window.location.href }),
      );
    },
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

const listingBeforeTheRename = pageListDouble({
  pages: new Set([README, DRAFT]),
  pageExtensions: new Map([[README, '']]),
  pageMeta: new Map([
    [README, { size: 0, modified: '', docExt: '' }],
    [DRAFT, { size: 0, modified: '', docExt: '.md' }],
  ]),
  folderPaths: new Set(['guide']),
});

const listingAfterTheTakeover = pageListDouble({
  pages: new Set([README]),
  pageMeta: new Map([[README, { size: 0, modified: '', docExt: '.md' }]]),
  assetPaths: new Set([README]),
  folderPaths: new Set(['guide']),
});

const listingAfterTheStoredFileIsRemoved = pageListDouble({
  pages: new Set([README]),
  pageMeta: new Map([[README, { size: 0, modified: '', docExt: '.md' }]]),
  folderPaths: new Set(['guide']),
});

let shownListing = listingBeforeTheRename;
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
const { assetTabId, docTabId } = await import('@/editor/editor-tabs');

function TabsUnderTest() {
  const ctx = useDocumentContext();
  const { assetPaths } = useShownListing();
  return (
    <>
      <span data-testid="visible-tabs">{ctx.visibleTabIds.join('|')}</span>
      <span data-testid="active-tab">{ctx.activeTabId ?? ''}</span>
      <span data-testid="listed-stored-files">{[...assetPaths].join('|')}</span>
      <Button
        onClick={() => {
          setTimeout(() => {
            void ctx.reconcileLocalRename({ renamed: [{ fromDocName: DRAFT, toDocName: README }] });
          }, 0);
        }}
      >
        Rename draft.md to README.md
      </Button>
      <Button onClick={() => ctx.closeTab(assetTabId(README))}>Close the stored file README</Button>
      <Button onClick={() => showListing(listingAfterTheStoredFileIsRemoved)}>
        Remove the stored file README
      </Button>
      <Button onClick={() => ctx.reopenClosedTab()}>Reopen the closed tab</Button>
    </>
  );
}

vi.doMock('@/components/EditorPane', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, EditorPane: TabsUnderTest };
});

const { App } = await import('./App');
const { installSettingsApi } = await import('@/lib/data/settings-api.test-helper');

async function click(name: string) {
  await userEvent.click(await screen.findByRole('button', { name }));
}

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
  stripWhenAddressHandled.length = 0;
  hashChangeBeforeRender = false;
  shownListing = listingBeforeTheRename;
  settingsApi?.uninstall();
  vi.unstubAllGlobals();
});

function renderApp() {
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <App />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

test('the README tab stays on its read-only file when the background page draft.md is renamed to README.md, even if the address change is handled before React renders', async () => {
  window.history.replaceState(null, '', `${window.location.pathname}#/guide/draft.md`);
  publishListing(shownListing);
  renderApp();
  await waitFor(() => expect(screen.getByTestId('visible-tabs').textContent).toBe(docTabId(DRAFT)));
  window.location.hash = '#/guide/README';
  await waitFor(() =>
    expect(screen.getByTestId('visible-tabs').textContent).toBe(
      `${docTabId(DRAFT)}|${docTabId(README)}`,
    ),
  );
  await waitFor(() => expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(README)));
  hashChangeBeforeRender = true;

  await click('Rename draft.md to README.md');

  await waitFor(() =>
    expect(screen.getByTestId('visible-tabs').textContent).toContain(assetTabId(README)),
  );
  expect(stripWhenAddressHandled[0]).toBe(`${docTabId(DRAFT)}|${docTabId(README)}`);
  expect(window.location.hash).toBe(`#/__asset__/${README}`);
  expect(screen.getByTestId('active-tab').textContent).toBe(assetTabId(README));
  expect(screen.getByTestId('visible-tabs').textContent).toBe(
    `${docTabId(README)}|${assetTabId(README)}`,
  );
});

test('reopening the closed stored-file tab README after the file was removed opens the page README.md that holds the name', async () => {
  shownListing = listingAfterTheTakeover;
  window.history.replaceState(null, '', `${window.location.pathname}#/guide/README.md`);
  publishListing(shownListing);
  renderApp();
  await waitFor(() =>
    expect(screen.getByTestId('visible-tabs').textContent).toBe(docTabId(README)),
  );
  window.location.hash = `#/__asset__/${README}`;
  await waitFor(() => {
    expect(screen.getByTestId('visible-tabs').textContent).toBe(
      `${docTabId(README)}|${assetTabId(README)}`,
    );
    expect(screen.getByTestId('active-tab').textContent).toBe(assetTabId(README));
  });
  await click('Close the stored file README');
  await waitFor(() => {
    expect(screen.getByTestId('visible-tabs').textContent).toBe(docTabId(README));
    expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(README));
  });
  await click('Remove the stored file README');
  await waitFor(() => expect(screen.getByTestId('listed-stored-files').textContent).toBe(''));

  await click('Reopen the closed tab');

  await waitFor(() => {
    expect(screen.getByTestId('visible-tabs').textContent).toBe(
      `${docTabId(README)}|${assetTabId(README)}`,
    );
    expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(README));
  });
  expect(window.location.hash).toBe('#/guide/README.md');
});
