import { STORAGE_LIMIT_REACHED_MESSAGES } from '@inkeep/openknowledge-core/cloud-constants';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { queryClient } from '@/lib/data/query-client';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { toast } from '@/lib/toast';
import { brainApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

type DocTarget = { kind: 'doc'; target: string; documentPath: string };

const activeTarget: DocTarget = { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' };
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

const FAILED_OPEN: BrainOpenState = {
  phase: 'failed',
  failures: [{ file: 'notes.md', mismatch: 'stored-copy' }],
  failureCount: 1,
};

let createAnswer: () => Response = () => new Response(null, { status: 204 });
let creates = 0;

function answer(input: RequestInfo | URL, init?: RequestInit): Response {
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (brainApiRoute(input) === 'documents' && method === 'POST') {
    creates += 1;
    return createAnswer();
  }
  return new Response(null, { status: 204 });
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

async function pressNewFileShortcut(): Promise<void> {
  await userEvent.keyboard(isMacOS() ? '{Meta>}n{/Meta}' : '{Control>}n{/Control}');
}

beforeEach(() => {
  creates = 0;
  openTargetTransitionMock.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => answer(input, init)),
  );
  window.history.replaceState(null, '', `${window.location.pathname}#/page-a.md`);
  setBrainRuntime(true);
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  queryClient.clear();
  act(() => setBrainOpenState(BRAIN_OPEN));
  setBrainRuntime(false);
  window.history.replaceState(null, '', window.location.pathname);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a case-clashing address during setup identifies both filenames in the refusal', async ({
  onTestFinished,
}) => {
  await renderApp();
  onTestFinished(() => presentPendingBrain(null));
  act(() => presentPendingBrain('pending-brain'));
  window.location.hash = '#/Page-A.md';
  const heading = await screen.findByRole('heading', {
    name: 'Page-A.md clashes with page-a.md, whose name differs only by letter case or accents.',
  });
  expect([...heading.querySelectorAll('bdi')].map((name) => name.textContent)).toEqual([
    'Page-A.md',
    'page-a.md',
  ]);
});

describe('the New file shortcut when the server refuses the new page', () => {
  test('after a failed open says editing is off and opens no New file dialog', async () => {
    act(() => setBrainOpenState(FAILED_OPEN));
    createAnswer = () =>
      publicApiError(503, 'SERVICE_UNAVAILABLE', 'The project did not finish opening.', {
        reason: 'unavailable',
        type: 'urn:openknowledge:error:brain-open-failed',
      });
    await renderApp();

    await pressNewFileShortcut();

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        {
          type: 'error',
          title: "This brain couldn't finish opening, so editing is off.",
          description: null,
        },
      ]),
    );
    expect(creates).toBe(1);
    expect(screen.queryByRole('dialog', { name: 'New file' })).toBeNull();
  });

  test('because the workspace is out of storage for documents shows the out-of-storage notice and no New file dialog', async () => {
    createAnswer = () =>
      publicApiError(507, 'INSUFFICIENT_STORAGE', STORAGE_LIMIT_REACHED_MESSAGES.documentStorage, {
        type: 'urn:openknowledge:error:storage-limit-reached',
        reason: 'storage_limit_reached',
      });
    await renderApp();

    await pressNewFileShortcut();

    await waitFor(() =>
      expect(shownNotices().map((shown) => shown.title)).toEqual([
        'This workspace is out of storage',
      ]),
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(creates).toBe(1);
    expect(screen.queryByRole('dialog', { name: 'New file', hidden: true })).toBeNull();
  });

  test('for another reason opens the New file dialog to try a different name', async () => {
    createAnswer = () =>
      publicApiError(409, 'CONFLICT', 'A page with that name already exists.', {
        reason: 'conflict',
      });
    await renderApp();

    await pressNewFileShortcut();

    expect(await screen.findByRole('dialog', { name: 'New file' })).toBeTruthy();
    expect(creates).toBe(1);
  });
});
