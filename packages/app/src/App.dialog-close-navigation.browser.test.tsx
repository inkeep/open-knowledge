import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/data/query-client';
import {
  clearHashWithoutNavigation,
  navigateToHash,
  pushHashWithoutNavigation,
} from '@/lib/doc-hash';
import { NEW_DOC_HASH } from '@/lib/new-doc-intent';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibilityRequest,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

type DocTarget = { kind: 'doc'; target: string; documentPath: string };

let activeTarget: DocTarget | null = null;
let openTargetTransitionMock = vi.fn(
  (_target: DocTarget, _options: { deliberate?: boolean }) => {},
);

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
      activePath: activeTarget?.documentPath ?? null,
      activeNewTabId: null,
      activeTabId: activeTarget?.documentPath ?? null,
      activeTarget,
      clearTarget: () => {},
      promoteAllPreviewTabs: () => {},
      syncOpenTabsWithKnownTargets: () => {},
      tabSessionLoaded: true,
      openTabs: [],
      closeDocument: () => {},
    }),
    useDocumentTransition: () => ({ openTargetTransition: openTargetTransitionMock }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    PageListProvider: ({ children }: { children: ReactNode }) => children,
    usePageList: () => pageListDouble({ pages: new Set(['page-a.md', 'page-b.md']) }),
    useOptionalPageList: () => pageListDouble({ pages: new Set(['page-a.md', 'page-b.md']) }),
  };
});

vi.doMock('@/components/navigation-targets', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    resolveNavigationTarget: (documentPath: string): DocTarget => ({
      kind: 'doc',
      target: documentPath,
      documentPath,
    }),
    downgradeFolderIndexForHashNav: (target: DocTarget) => target,
    withLargeFileOpenGuard: (target: DocTarget) => target,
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
vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, isNewItemShortcut: () => false, NewItemDialog: () => null };
});
vi.doMock('@/components/FileSidebar', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, FileSidebar: () => null };
});
vi.doMock('@/components/EditorPane', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, EditorPane: () => <div data-testid="editor-pane" /> };
});
vi.doMock('@/components/FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    FileSidebarProvider: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  };
});

const { App } = await import('./App');

const PAGE_A: DocTarget = { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' };
const PAGE_B: DocTarget = { kind: 'doc', target: 'page-b.md', documentPath: 'page-b.md' };

const DIALOG_HASHES = [
  ['upload request', '#upload-request=7c9e6679-7425-40de-944b-e07fc1f90ae7'],
  ['new document', NEW_DOC_HASH],
] as const;

function setHash(hash: string): void {
  window.history.replaceState(null, '', `${window.location.pathname}${hash}`);
}

function nextHashChange(): Promise<void> {
  return new Promise((resolve) => {
    window.addEventListener('hashchange', () => resolve(), { once: true });
  });
}

async function renderOnPageA(): Promise<void> {
  setHash('#/page-a.md');
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <App />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => {
    expect(openTargetTransitionMock).toHaveBeenCalledWith(
      PAGE_A,
      expect.objectContaining({ deliberate: false }),
    );
  });
  openTargetTransitionMock.mockClear();
}

async function openDialogThenCloseInPlace(dialogHash: string): Promise<void> {
  const entered = nextHashChange();
  window.location.hash = dialogHash;
  await entered;
  expect(openTargetTransitionMock).not.toHaveBeenCalled();
  clearHashWithoutNavigation();
  expect(window.location.hash).toBe('');
}

describe('navigating after an auxiliary dialog closes in place', () => {
  beforeEach(() => {
    activeTarget = PAGE_A;
    openTargetTransitionMock = vi.fn(
      (_target: DocTarget, _options: { deliberate?: boolean }) => {},
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))),
    );
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.unstubAllGlobals();
    setHash('');
  });

  test.each(DIALOG_HASHES)(
    'a document opened after the %s dialog closes is a deliberate open',
    async (_label, dialogHash) => {
      await renderOnPageA();
      await openDialogThenCloseInPlace(dialogHash);

      window.location.hash = '#/page-b.md';

      await waitFor(() => {
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          PAGE_B,
          expect.objectContaining({ deliberate: true }),
        );
      });
    },
  );

  test.each(DIALOG_HASHES)(
    'the first Back after the %s dialog closes is a deliberate open',
    async (_label, dialogHash) => {
      await renderOnPageA();
      pushHashWithoutNavigation('#/page-b.md', 'permanent');
      await openDialogThenCloseInPlace(dialogHash);

      window.history.back();

      await waitFor(() => {
        expect(window.location.hash).toBe('#/page-b.md');
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          PAGE_B,
          expect.objectContaining({ deliberate: true }),
        );
      });
    },
  );
});

describe('App startup navigation intent', () => {
  let requests: PaneVisibilityRequest[];
  let unsubscribe: () => void;

  beforeEach(() => {
    activeTarget = PAGE_A;
    openTargetTransitionMock = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))),
    );
    setHash('');
    __resetPaneVisibilityStoreForTests();
    paneVisibilityStore.publish({
      editor: { open: false, onScreen: false },
      agents: null,
      terminal: null,
    });
    requests = [];
    unsubscribe = paneVisibilityStore.subscribeRequests((request) => requests.push(request));
  });

  afterEach(() => {
    cleanup();
    unsubscribe();
    __resetPaneVisibilityStoreForTests();
    queryClient.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setHash('');
  });

  test('a restored tab address before App mounts does not ask a hidden editor to show', async () => {
    const navigation = performance.getEntriesByType('navigation')[0];
    expect(navigation).toMatchObject({ entryType: 'navigation', type: 'navigate' });
    expect(new URL(navigation.name).hash).toBe('');
    const changed = nextHashChange();

    navigateToHash('#/page-a.md');
    await changed;
    expect(window.location.hash).toBe('#/page-a.md');
    await renderOnPageA();

    expect(requests).toEqual([]);
  });

  test('an initial document address asks a hidden editor to show', async () => {
    const readEntries = performance.getEntriesByType.bind(performance);
    const navigation = readEntries('navigation')[0];
    expect(navigation).toMatchObject({ entryType: 'navigation', type: 'navigate' });
    const initialUrl = new URL(window.location.href);
    initialUrl.hash = '#/page-a.md';
    vi.spyOn(navigation, 'name', 'get').mockReturnValue(initialUrl.href);
    vi.spyOn(performance, 'getEntriesByType').mockImplementation((type) =>
      type === 'navigation' ? [navigation] : readEntries(type),
    );

    await renderOnPageA();

    expect(requests).toContainEqual({ pane: 'editor', open: true });
  });
});
