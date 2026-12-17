import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { emitCreateUntitledFile } from '@/lib/create-file-events';
import { queryClient } from '@/lib/data/query-client';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

type DocTarget = { kind: 'doc'; target: string; documentPath: string };
const LISTED_PAGES: ReadonlySet<string> = new Set(['notes/page-a.md', 'guides/intro.md']);

const activeTarget: DocTarget = {
  kind: 'doc',
  target: 'notes/page-a.md',
  documentPath: 'notes/page-a.md',
};
const otherPaneTarget: DocTarget = {
  kind: 'doc',
  target: 'guides/intro.md',
  documentPath: 'guides/intro.md',
};
const focusPaneMock = vi.fn((_paneId: string) => {});
const openTargetTransitionMock = vi.fn(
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
      activePath: activeTarget.documentPath,
      activeNewTabId: null,
      activeTabId: activeTarget.documentPath,
      activeTarget,
      clearTarget: () => {},
      promoteAllPreviewTabs: () => {},
      syncOpenTabsWithKnownTargets: () => {},
      tabSessionLoaded: true,
      openTabs: [],
      closeDocument: () => {},
      panes: [
        { id: 'pane-a', activeTarget },
        { id: 'pane-b', activeTarget: otherPaneTarget },
      ],
      focusedPaneId: 'pane-a',
      focusPane: focusPaneMock,
    }),
    useDocumentTransition: () => ({ openTargetTransition: openTargetTransitionMock }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    PageListProvider: ({ children }: { children: ReactNode }) => children,
    usePageList: () => pageListDouble({ pages: LISTED_PAGES }),
    useOptionalPageList: () => pageListDouble({ pages: LISTED_PAGES }),
  };
});

vi.doMock('@/components/navigation-targets', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    resolveNavigationTarget: (
      documentPath: string,
    ): DocTarget | { kind: 'missing'; target: string } =>
      LISTED_PAGES.has(documentPath)
        ? { kind: 'doc', target: documentPath, documentPath }
        : { kind: 'missing', target: documentPath },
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
  return {
    ...actual,
    NewItemDialog: ({ open }: { open: boolean }) =>
      open ? <div role="dialog" aria-label="New file" /> : null,
  };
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

let createdPaths: string[] = [];
let duringCreate: () => void = () => {};

function answer(input: RequestInfo | URL, init?: RequestInit): Response {
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (brainApiRoute(input) === 'documents' && method === 'POST') {
    const body = JSON.parse(String(init?.body ?? '{}')) as { path?: string };
    const path = body.path ?? '';
    createdPaths.push(path);
    duringCreate();
    return Response.json({ document: documentItem(path) }, { status: 201 });
  }
  return new Response(null, { status: 204 });
}

function openedPaths(): string[] {
  return openTargetTransitionMock.mock.calls.map(([target]) =>
    target.kind === 'missing' ? target.target : target.documentPath,
  );
}

async function renderApp(): Promise<void> {
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <App />
        <BaseToaster />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(openTargetTransitionMock).toHaveBeenCalled());
}

beforeEach(() => {
  createdPaths = [];
  duringCreate = () => {};
  openTargetTransitionMock.mockClear();
  focusPaneMock.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => answer(input, init)),
  );
  window.history.replaceState(null, '', `${window.location.pathname}#/notes/page-a.md`);
  setBrainRuntime(true);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  setBrainRuntime(false);
  window.history.replaceState(null, '', window.location.pathname);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a New tab request for a new file', () => {
  test('from an unfocused pane focuses that pane and creates the file in its folder', async () => {
    await renderApp();

    emitCreateUntitledFile({ paneId: 'pane-b' });

    await waitFor(() => expect(createdPaths).toEqual(['guides/untitled.md']));
    expect(focusPaneMock).toHaveBeenCalledWith('pane-b');
    expect(focusPaneMock).not.toHaveBeenCalledWith('pane-a');
  });

  test('opens the file in the requested pane even if focus moved while it was created', async () => {
    duringCreate = () => focusPaneMock('pane-a');
    await renderApp();

    emitCreateUntitledFile({ paneId: 'pane-b' });

    await waitFor(() => expect(openedPaths()).toContain('guides/untitled.md'));
    expect(focusPaneMock.mock.calls).toEqual([['pane-b'], ['pane-a'], ['pane-b']]);
    const lastFocus = Math.max(...focusPaneMock.mock.invocationCallOrder);
    const openIndex = openedPaths().indexOf('guides/untitled.md');
    expect(lastFocus).toBeLessThan(
      openTargetTransitionMock.mock.invocationCallOrder[openIndex] ?? 0,
    );
  });
});
