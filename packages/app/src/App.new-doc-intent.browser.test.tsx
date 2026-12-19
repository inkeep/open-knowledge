import { act, cleanup, waitFor } from '@testing-library/react';
import { type ReactNode, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import type { createPageRequest as CreatePageRequest } from '@/lib/create-page-request';
import {
  NEW_DOC_HASH,
  rememberNewDocumentIntent,
  takeNewDocumentIntent,
} from '@/lib/new-doc-intent';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

let loading = true;
const loadingListeners = new Set<() => void>();

function finishLoadingPages() {
  loading = false;
  for (const listener of loadingListeners) listener();
}

function subscribeToLoading(listener: () => void) {
  loadingListeners.add(listener);
  return () => loadingListeners.delete(listener);
}

const createPageRequestMock = vi.fn<typeof CreatePageRequest>((args) =>
  Promise.resolve({ ok: true, path: args.path, documentId: 'doc-1' } as never),
);

vi.doMock('@/lib/create-page-request', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, createPageRequest: createPageRequestMock };
});

vi.doMock('@/lib/perf', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    mark: () => {},
    ProfilerBoundary: ({ children }: { children: ReactNode }) => children,
  };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    DocumentProvider: ({ children }: { children: ReactNode }) => children,
    useDocumentContext: () => ({
      activeProvider: null,
      collabUrl: undefined,
      activePath: null,
      activeNewTabId: null,
      activeTabId: null,
      activeTarget: null,
      clearTarget: () => {},
      promoteAllPreviewTabs: () => {},
      syncOpenTabsWithKnownTargets: () => {},
      tabSessionLoaded: true,
      openTabs: [],
      closeDocument: () => {},
    }),
    useDocumentTransition: () => ({ openTargetTransition: () => {} }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  const usePageListDouble = () =>
    pageListDouble({
      pages: new Set(['Meeting notes.md']),
      loading: useSyncExternalStore(subscribeToLoading, () => loading),
    });
  return {
    ...actual,
    PageListProvider: ({ children }: { children: ReactNode }) => children,
    usePageList: usePageListDouble,
    useOptionalPageList: usePageListDouble,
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

for (const [module, component] of [
  ['@/components/ConnectingBanner', 'ConnectingBanner'],
  ['@/components/SystemDocSubscriber', 'SystemDocSubscriber'],
  ['@/editor/EditorLifecycleFlush', 'EditorLifecycleFlush'],
  ['@/editor/BackgroundThrottleReporter', 'BackgroundThrottleReporter'],
  ['@/editor/StaleTabReloadPrompt', 'StaleTabReloadPrompt'],
  ['@/components/CommandPalette', 'CommandPalette'],
  ['@/components/FileSidebar', 'FileSidebar'],
  ['@/components/EditorPane', 'EditorPane'],
] as const) {
  vi.doMock(module, async (importOriginal) => {
    const actual = await importOriginal<object>();
    return { ...actual, [component]: () => null };
  });
}

vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, NewItemDialog: () => null };
});

vi.doMock('@/components/FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    FileSidebarProvider: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  };
});

const { App } = await import('./App');

function renderApp() {
  return renderWithI18n(
    <TooltipProvider>
      <App />
    </TooltipProvider>,
  );
}

describe('arriving from Home to create a named file', () => {
  beforeEach(() => {
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))),
    );
  });

  afterEach(() => {
    cleanup();
    setBrowserBrainEntryAccess(null);
    vi.unstubAllGlobals();
    takeNewDocumentIntent('');
    createPageRequestMock.mockClear();
    window.history.replaceState(null, '', window.location.pathname);
  });

  test('creates the file with the name typed on Home once the page list loads', async () => {
    loading = true;
    rememberNewDocumentIntent(window.location.pathname, 'Meeting notes.md');
    window.history.replaceState(null, '', `${window.location.pathname}${NEW_DOC_HASH}`);
    renderApp();

    expect(window.location.hash).toBe(NEW_DOC_HASH);
    expect(createPageRequestMock).not.toHaveBeenCalled();

    act(finishLoadingPages);

    await waitFor(() => expect(createPageRequestMock).toHaveBeenCalledTimes(1));
    expect(createPageRequestMock).toHaveBeenCalledWith({ path: 'Meeting notes-2.md' });
    expect(takeNewDocumentIntent(window.location.pathname)).toBeNull();
  });
});
