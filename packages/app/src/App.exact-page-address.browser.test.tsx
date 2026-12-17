import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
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

const listing = pageListDouble({
  pages: new Set(['docs/guide.md', 'notes/intro.mdx', 'beta.md.md']),
  pageExtensions: new Map([['notes/intro.mdx', '.mdx']]),
});

const useListing = () => listing;

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    PageListProvider: ({ children }: { children: ReactNode }) => children,
    usePageList: useListing,
    useOptionalPageList: useListing,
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

function TabsUnderTest() {
  const ctx = useDocumentContext();
  const unresolved = useUnresolvedPageAddress();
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
  settingsApi?.uninstall();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderAppAt(hash: string) {
  window.history.replaceState(null, '', `${window.location.pathname}${hash}`);
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <App />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

test.each([
  ['#/docs/guide.md', 'docs/guide.md'],
  ['#/notes/intro.mdx', 'notes/intro.mdx'],
  ['#/beta.md.md', 'beta.md.md'],
])('the address %s opens page %s, whose file is at that exact path', async (hash, documentPath) => {
  renderAppAt(hash);

  await waitFor(() =>
    expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(documentPath)),
  );
  expect(screen.getByTestId('unresolved-address').textContent).toBe('');
  expect(window.location.hash).toBe(hash);
});
