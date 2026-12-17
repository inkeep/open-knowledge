import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { type DocumentIndex, documentIndexOf } from '@/editor/document-index';
import { tabIdForNavigationTarget } from '@/editor/editor-tabs';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import { pushHashWithoutNavigation } from '@/lib/doc-hash';
import {
  __resetDocIdentityCapabilityStoreForTests,
  setStoreOwnsDocIdentity,
} from '@/lib/doc-identity-capability-store';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { matchesKeyboardShortcut, type ShortcutEventLike } from '@/lib/keyboard-shortcuts';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibilityRequest,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import {
  consumeHashNavigationSuppression,
  recordAppShellCrashTrip,
  resetTabSessionRestoreSuppression,
} from '@/lib/tab-session-restore-suppression';
import { noteWorkspaceHashWrite } from '@/lib/workspace-hash-writes';
import {
  expectVisualClassTokens,
  expectVisualClassTokensAbsent,
} from '@/test-utils/visual-contract';

function AppProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>{children}</TooltipProvider>
    </QueryClientProvider>
  );
}

type NavigationTarget =
  | { kind: 'doc'; target: string; documentPath: string }
  | { kind: 'folder-index'; target: string; documentPath: string; folderPath: string }
  | { kind: 'folder'; target: string; folderPath: string }
  | { kind: 'asset'; target: string; assetPath: string; mediaKind: string }
  | { kind: 'missing'; target: string };

let activeTarget: NavigationTarget | null = null;
let pages = new Set<string>();
let pageMeta = new Map<string, unknown>();
let pageExtensions = new Map<string, string>();
let filesListedByName = new Set<string>();
let indexedListing: {
  pages: ReadonlySet<string>;
  pageExtensions: ReadonlyMap<string, string>;
  filesListedByName: ReadonlySet<string>;
  savedListing: boolean;
  index: DocumentIndex;
} | null = null;

function listedDocumentIndex(): DocumentIndex {
  if (
    indexedListing?.pages !== pages ||
    indexedListing.pageExtensions !== pageExtensions ||
    indexedListing.filesListedByName !== filesListedByName ||
    indexedListing.savedListing !== savedListing
  ) {
    const paths = new Set([...pages, ...filesListedByName].map(storedDocumentPath));
    indexedListing = {
      pages,
      pageExtensions,
      filesListedByName,
      savedListing,
      index: documentIndexOf(paths, !savedListing),
    };
  }
  return indexedListing.index;
}
let pagesBySlug = new Map<string, unknown>();
let pagesByBasename = new Map<string, unknown>();
let folderPaths = new Set<string>();
let assetPaths = new Set<string>();
let filePaths = new Set<string>();
let assetSizes = new Map<string, number>();
let assetClasses = new Map<string, string>();
let uploadStates = new Map<string, never>();
let openTabs: string[] = [];
let loading = false;
let pageListError: string | null = null;
let savedListing = false;
let singleFileMode = false;
let tabSessionLoaded = true;
let collabUrl: string | null | undefined;
let mergedConfig: { editor: { previewTabs: boolean } } | null = null;
let fetchApiConfigMock = vi.fn(() =>
  Promise.resolve({
    status: 'ok' as const,
    config: {
      collabUrl: null,
      previewUrl: null,
      port: 0,
      singleFile: false,
    },
  }),
);
let clearTargetMock = vi.fn(() => {});
let syncOpenTabsWithKnownTargetsMock = vi.fn(() => {});
let promoteAllPreviewTabsMock = vi.fn(() => {});
type MockOpenTargetOptions = {
  disposition: 'preview' | 'permanent';
  consumeActiveNewTab: boolean;
  deliberate?: boolean;
  preserveActiveTarget?: boolean;
};

function selectedPathForMockTarget(target: NavigationTarget): string | null {
  return 'path' in target && typeof target.path === 'string' ? target.path : null;
}

function applyOpenTargetMock(target: NavigationTarget, options: MockOpenTargetOptions) {
  const activeTabId =
    activeTarget?.kind === 'doc'
      ? activeTarget.documentPath
      : activeTarget?.kind === 'missing'
        ? activeTarget.target
        : null;
  if (
    options.preserveActiveTarget &&
    tabIdForNavigationTarget(target) === activeTabId &&
    activeTarget?.kind === target.kind &&
    activeTarget.target === target.target &&
    selectedPathForMockTarget(activeTarget) === selectedPathForMockTarget(target)
  ) {
    if (options.deliberate !== false) paneVisibilityStore.request('editor', true);
  }
}

let openTargetTransitionMock = vi.fn(applyOpenTargetMock);
let resolveNavigationTargetMock = vi.fn(
  (documentPath: string): NavigationTarget => ({ kind: 'doc', target: documentPath, documentPath }),
);
let downgradeFolderIndexForHashNavMock = vi.fn((target: NavigationTarget) => target);
let withLargeFileOpenGuardMock = vi.fn((target: NavigationTarget) => target);

vi.doMock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));

vi.doMock('@/lib/perf', () => ({
  mark: () => {},
  ProfilerBoundary: ({ children }: { children: ReactNode }) => children,
}));

vi.doMock('@/editor/DocumentContext', () => ({
  DocumentProvider: ({ children }: { children: ReactNode }) => (
    <div data-testid="document-provider">{children}</div>
  ),
  useDocumentContext: () => ({
    activeProvider: null,
    collabUrl,
    activePath: activeTarget?.kind === 'doc' ? activeTarget.documentPath : null,
    activeNewTabId: null,
    activeTabId:
      activeTarget?.kind === 'doc'
        ? activeTarget.documentPath
        : activeTarget?.kind === 'missing'
          ? activeTarget.target
          : null,
    activeTarget,
    clearTarget: clearTargetMock,
    promoteAllPreviewTabs: promoteAllPreviewTabsMock,
    syncOpenTabsWithKnownTargets: syncOpenTabsWithKnownTargetsMock,
    tabSessionLoaded,
    openTabs,
    hasCommittedTab: (tabId: string) => openTabs.includes(tabId),
    closeDocument: () => {},
  }),
  useDocumentTransition: () => ({
    openTargetTransition: openTargetTransitionMock,
  }),
}));

vi.doMock('@/components/PageListContext', () => ({
  PageListProvider: ({ children }: { children: ReactNode }) => (
    <div data-testid="page-list-provider">{children}</div>
  ),
  usePageList: () =>
    pageListDouble({
      assetPaths,
      assetSizes,
      assetClasses,
      uploadStates,
      error: pageListError,
      filePaths,
      folderPaths,
      loading,
      documentIndex: listedDocumentIndex(),
      pageExtensions,
      pageMeta,
      pages,
      pagesBySlug,
      pagesByBasename,
      savedListing,
    }),
  useOptionalPageList: () =>
    pageListDouble({
      assetPaths,
      assetSizes,
      assetClasses,
      uploadStates,
      error: pageListError,
      filePaths,
      folderPaths,
      loading,
      documentIndex: listedDocumentIndex(),
      pageExtensions,
      pageMeta,
      pages,
      pagesBySlug,
      pagesByBasename,
      savedListing,
    }),
}));

vi.doMock('@/components/navigation-targets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/navigation-targets')>()),
  resolveNavigationTarget: (...args: Parameters<typeof resolveNavigationTargetMock>) =>
    resolveNavigationTargetMock(...args),
  downgradeFolderIndexForHashNav: (target: NavigationTarget) =>
    downgradeFolderIndexForHashNavMock(target),
  withLargeFileOpenGuard: (target: NavigationTarget) => withLargeFileOpenGuardMock(target),
}));

vi.doMock('@/lib/config-provider', () => ({
  ConfigProvider: ({ children }: { children: ReactNode }) => (
    <div data-testid="config-provider">{children}</div>
  ),
  useConfigContext: () => ({ merged: mergedConfig }),
}));

vi.doMock('@/lib/config-context', () => ({
  useConfigContext: () => ({ merged: mergedConfig }),
}));

vi.doMock('@/components/handoff/TerminalLaunchContext', () => ({
  TerminalLaunchProvider: ({ value, children }: { value: unknown; children: ReactNode }) => (
    <div data-testid="terminal-launch-provider" data-enabled={String(value !== null)}>
      {children}
    </div>
  ),
  useTerminalLaunch: () => null,
}));

vi.doMock('@/lib/api-config', () => ({
  fetchApiConfig: (...args: Parameters<typeof fetchApiConfigMock>) => fetchApiConfigMock(...args),
}));

vi.doMock('@/lib/use-server-keepalive', () => ({
  useServerKeepalive: () => {},
}));

vi.doMock('@/lib/single-file-mode', () => ({
  SingleFileModeProvider: ({ children }: { children: ReactNode }) => (
    <div data-testid="single-file-mode-provider">{children}</div>
  ),
  useSingleFileMode: () => singleFileMode,
}));

vi.doMock('@/components/ConnectingBanner', () => ({
  ConnectingBanner: () => <div data-testid="connecting-banner" />,
}));

vi.doMock('@/components/SystemDocSubscriber', () => ({
  SystemDocSubscriber: () => <div data-testid="system-doc-subscriber" />,
}));

vi.doMock('@/editor/EditorLifecycleFlush', () => ({
  EditorLifecycleFlush: () => null,
}));
vi.doMock('@/editor/BackgroundThrottleReporter', () => ({
  BackgroundThrottleReporter: () => null,
}));
vi.doMock('@/editor/StaleTabReloadPrompt', () => ({
  StaleTabReloadPrompt: () => null,
}));

vi.doMock('@/components/CommandPalette', () => ({
  CommandPalette: ({ open }: { open: boolean }) => (
    <div data-testid="command-palette" data-open={String(open)} />
  ),
}));

vi.doMock('@/components/NewItemDialog', () => ({
  isNewItemShortcut: (event: ShortcutEventLike) =>
    matchesKeyboardShortcut(event, 'new-item', 'mac'),
  NewItemDialog: ({ open, initialDir }: { open: boolean; initialDir: string }) => (
    <div data-testid="new-item-dialog" data-open={String(open)} data-initial-dir={initialDir} />
  ),
}));

vi.doMock('@/components/FileSidebar', () => ({
  FileSidebar: () => <div data-testid="file-sidebar">Sidebar</div>,
}));

vi.doMock('@/components/EditorPane', async () => {
  const { useState } = await import('react');
  const { useAttachFileListHost, useFileListHost } = await import('@/components/FileListHost');
  function EditorPane() {
    const host = useFileListHost();
    const [slot, setSlot] = useState<HTMLDivElement | null>(null);
    useAttachFileListHost(host, slot);
    return (
      <div data-testid="editor-pane">
        <div data-testid="editor-file-list-slot" ref={setSlot} />
      </div>
    );
  }
  return { EditorPane };
});

vi.doMock('@/components/FileSidebarProvider', () => ({
  FileSidebarProvider: ({ children, className }: { children: ReactNode; className?: string }) => (
    <section data-testid="sidebar-provider" className={className}>
      {children}
    </section>
  ),
}));

const { App } = await import('./App');

function createBridgeConfig({
  mode = 'editor' as 'editor' | 'note',
  ptyAvailable = true,
}: {
  mode?: 'editor' | 'note';
  ptyAvailable?: boolean;
} = {}) {
  return {
    mode,
    ptyAvailable,
    projectPath: '/tmp/ok-project',
    projectKind: 'local' as const,
    capabilities: { localFs: true },
    cloudProject: null,
  };
}

function createCloudNamespace() {
  return {
    open: vi.fn(() => Promise.resolve({ ok: true, projectUrl: '' })),
    confirmIssuer: vi.fn(() => Promise.resolve()),
    cancelSignIn: vi.fn(() => Promise.resolve()),
    signOut: vi.fn(() => Promise.resolve()),
    getAuthState: vi.fn(() => Promise.resolve(null)),
    onAuthState: vi.fn(() => () => {}),
  };
}

function createBridge({
  mode,
  ptyAvailable,
}: {
  mode?: 'editor' | 'note';
  ptyAvailable?: boolean;
} = {}) {
  return {
    editor: {
      notifyActiveTargetChanged: vi.fn(() => {}),
      notifyServerCapabilitiesChanged: vi.fn(() => {}),
    },
    cloud: createCloudNamespace(),
    config: createBridgeConfig({ mode, ptyAvailable }),
    state: {
      query: () => Promise.resolve({}),
    },
  };
}

function createNoteWindowBridge() {
  return { ...createBridge({ mode: 'note' }), windowKind: 'note' as const };
}

function createLegacyBridge() {
  const { editor, ...rest } = createBridge();
  return {
    ...rest,
    editor: { notifyActiveTargetChanged: editor.notifyActiveTargetChanged },
  };
}

type TestBridge =
  | ReturnType<typeof createBridge>
  | ReturnType<typeof createLegacyBridge>
  | ReturnType<typeof createNoteWindowBridge>;

function appMain(): HTMLElement {
  const main = document.querySelector<HTMLElement>('[data-app-main]');
  if (main == null) throw new Error('the app content wrapper is missing');
  expect(main.getAttribute('role')).toBeNull();
  expect(main.tagName).toBe('DIV');
  return main;
}

function renderApp({ bridge = null }: { bridge?: TestBridge | null } = {}) {
  if (bridge) {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: bridge,
    });
  }
  return render(<App />, { wrapper: AppProviders });
}

const OPEN_FROM_ADDRESS = {
  deliberate: false,
  disposition: 'permanent',
  consumeActiveNewTab: true,
  preserveActiveTarget: true,
} as const;

function setHash(hash: string) {
  window.history.replaceState(null, '', `${window.location.pathname}${hash}`);
}

describe('App runtime wiring', () => {
  beforeEach(() => {
    cleanup();
    __resetLocalMenuActionBusForTests();
    __resetDocIdentityCapabilityStoreForTests();
    __resetFileOpsCapabilityStoreForTests();
    Reflect.deleteProperty(window, 'okDesktop');
    setHash('');
    activeTarget = null;
    pages = new Set([
      'reports/index.md',
      'page-a.md',
      'page-b.md',
      'page-c.md',
      'poison-doc.md',
      'other-doc.md',
      'kept-doc.md',
    ]);
    pageMeta = new Map();
    pageExtensions = new Map();
    filesListedByName = new Set();
    pagesBySlug = new Map();
    pagesByBasename = new Map();
    folderPaths = new Set(['reports']);
    assetPaths = new Set();
    filePaths = new Set();
    assetSizes = new Map();
    assetClasses = new Map();
    uploadStates = new Map();
    openTabs = [];
    loading = false;
    pageListError = null;
    savedListing = false;
    singleFileMode = false;
    tabSessionLoaded = true;
    collabUrl = undefined;
    mergedConfig = null;
    fetchApiConfigMock = vi.fn(() =>
      Promise.resolve({
        status: 'ok' as const,
        config: {
          collabUrl: null,
          previewUrl: null,
          port: 0,
          singleFile: false,
        },
      }),
    );
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))) as never;
    clearTargetMock = vi.fn(() => {});
    syncOpenTabsWithKnownTargetsMock = vi.fn(() => {});
    promoteAllPreviewTabsMock = vi.fn(() => {});
    openTargetTransitionMock = vi.fn(applyOpenTargetMock);
    resolveNavigationTargetMock = vi.fn(
      (documentPath: string): NavigationTarget => ({
        kind: 'doc',
        target: documentPath,
        documentPath,
      }),
    );
    downgradeFolderIndexForHashNavMock = vi.fn((target: NavigationTarget) => target);
    withLargeFileOpenGuardMock = vi.fn((target: NavigationTarget) => target);
  });

  afterEach(() => {
    queryClient.clear();
    cleanup();
    __resetLocalMenuActionBusForTests();
    vi.restoreAllMocks();
  });

  describe('cloud project landing document', () => {
    beforeEach(() => {
      window.history.replaceState(null, '', '/projects/12345678-1234-4234-8234-123456789012');
      setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    });

    afterEach(() => {
      setBrowserBrainEntryAccess(null);
      window.history.replaceState(null, '', '/');
    });

    test('opens the root README ahead of a root index and nested READMEs', async () => {
      pages = new Set(['docs/README.md', 'index.md', 'README.md']);
      renderApp();

      await waitFor(() =>
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: 'README.md', documentPath: 'README.md' },
          { disposition: 'permanent', consumeActiveNewTab: true, sidebarActivation: 'automatic' },
        ),
      );
      expect(window.location.hash).toBe('#/README.md');
    });

    test('opens a root index when there is no root README', async () => {
      pages = new Set(['docs/README.md', 'index.md']);
      renderApp();

      await waitFor(() =>
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: 'index.md', documentPath: 'index.md' },
          { disposition: 'permanent', consumeActiveNewTab: true, sidebarActivation: 'automatic' },
        ),
      );
    });

    test('accepts a case-insensitive README.md entry and lands only once', async () => {
      pages = new Set(['readme.md']);
      pageExtensions = new Map([['readme.md', '']]);
      const view = renderApp();

      await waitFor(() => expect(window.location.hash).toBe('#/readme.md'));
      expect(openTargetTransitionMock).toHaveBeenCalledOnce();
      setHash('');
      view.rerender(<App />);
      expect(openTargetTransitionMock).toHaveBeenCalledOnce();
    });

    test('does not replace an explicit link or restored tab', async () => {
      pages = new Set(['README.md', 'docs/guide.md']);
      setHash('#/docs/guide.md');
      renderApp();
      await waitFor(() => expect(openTargetTransitionMock).toHaveBeenCalled());
      expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
        { kind: 'doc', target: 'README.md', documentPath: 'README.md' },
        expect.anything(),
      );
      cleanup();

      setHash('');
      activeTarget = { kind: 'doc', target: 'docs/guide.md', documentPath: 'docs/guide.md' };
      renderApp();
      await Promise.resolve();
      expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
        { kind: 'doc', target: 'README.md', documentPath: 'README.md' },
        expect.anything(),
      );
    });

    test('does not open a nested README or an MDX-only root README', async () => {
      pages = new Set(['docs/README.md', 'README.mdx']);
      pageMeta = new Map([['README.mdx', { docExt: '.mdx' }]]);
      renderApp();

      await Promise.resolve();
      expect(openTargetTransitionMock).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('');
    });

    test('leaves the explicit root folder route alone', async () => {
      pages = new Set(['README.md']);
      setHash('#/');
      renderApp();

      await waitFor(() => expect(openTargetTransitionMock).toHaveBeenCalled());
      expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
        { kind: 'doc', target: 'README.md', documentPath: 'README.md' },
        expect.anything(),
      );
      expect(window.location.hash).toBe('#/');
    });

    test('leaves the local project startup unchanged', async () => {
      window.history.replaceState(null, '', '/');
      pages = new Set(['README.md']);
      renderApp();

      await Promise.resolve();
      expect(openTargetTransitionMock).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('');
    });

    test('waits for the page list and restored tab session', async () => {
      pages = new Set(['README.md']);
      loading = true;
      tabSessionLoaded = false;
      const view = renderApp();
      expect(openTargetTransitionMock).not.toHaveBeenCalled();

      loading = false;
      pageListError = 'Pages unavailable';
      view.rerender(<App />);
      expect(openTargetTransitionMock).not.toHaveBeenCalled();

      tabSessionLoaded = true;
      view.rerender(<App />);
      expect(openTargetTransitionMock).not.toHaveBeenCalled();

      pageListError = null;
      view.rerender(<App />);
      await waitFor(() => expect(window.location.hash).toBe('#/README.md'));
    });
  });

  describe('note window chrome reduction', () => {
    test('single-file windows reserve the shared header height like ordinary windows', () => {
      singleFileMode = true;
      renderApp({ bridge: createBridge() });

      expect(screen.queryByTestId('file-sidebar')).toBeNull();
      expectVisualClassTokens(appMain().className, [
        'h-[calc(100vh-var(--ok-app-header-height,0px))]',
      ]);
      expectVisualClassTokensAbsent(appMain().className, ['h-screen']);
    });

    test('keeps the editor and the connecting banner', () => {
      renderApp({ bridge: createNoteWindowBridge() as ReturnType<typeof createBridge> });

      expect(screen.getByTestId('editor-pane')).not.toBeNull();
      expect(screen.getByTestId('connecting-banner')).not.toBeNull();
    });

    test('the global command-palette shortcut opens search in a web project', async () => {
      renderApp({ bridge: null });

      expect(screen.queryByTestId('command-palette')).toBeNull();
      fireEvent.keyDown(window, { key: 'p', code: 'KeyP', metaKey: true });
      fireEvent.keyDown(window, { key: 'p', code: 'KeyP', ctrlKey: true });

      expect((await screen.findByTestId('command-palette')).getAttribute('data-open')).toBe('true');
    });
  });

  test('a desktop host without PTY capability keeps terminal launching disabled', () => {
    renderApp({ bridge: createBridge({ ptyAvailable: false }) });

    expect(screen.getByTestId('terminal-launch-provider').getAttribute('data-enabled')).toBe(
      'false',
    );
  });

  test('passes tracked non-markdown files to tab reconciliation', async () => {
    filePaths = new Set(['LICENSE', 'pnpm-workspace.yaml']);
    pageMeta = new Map([['reports/index.md', { docExt: '' }]]);

    const view = renderApp();

    await waitFor(() => {
      expect(syncOpenTabsWithKnownTargetsMock).toHaveBeenCalledWith({
        index: listedDocumentIndex(),
        pages,
        folderPaths,
        assetPaths,
        filePaths,
        pageExtensions: new Map([['reports/index.md', '']]),
      });
    });

    pageMeta = new Map([['reports/index.md', { docExt: '.md' }]]);
    view.rerender(<App />);

    await waitFor(() => {
      expect(syncOpenTabsWithKnownTargetsMock).toHaveBeenLastCalledWith({
        index: listedDocumentIndex(),
        pages,
        folderPaths,
        assetPaths,
        filePaths,
        pageExtensions: new Map([['reports/index.md', '.md']]),
      });
    });
  });

  test('a #new-doc link from elsewhere only opens the project', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    globalThis.fetch = fetchMock as never;
    setHash('#new-doc');
    renderApp();
    await waitFor(() => expect(window.location.hash).toBe(''));
    expect(screen.getByTestId('new-item-dialog').getAttribute('data-open')).not.toBe('true');
    expect(fetchMock.mock.calls.map(([url]) => String(url))).not.toContain('brain:createPage');
  });

  test('waits for the page list before creating the document the launcher asked for', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    globalThis.fetch = fetchMock as never;
    const creates = () =>
      fetchMock.mock.calls.filter(([url]) => String(url) === 'brain:createPage');
    loading = true;
    sessionStorage.setItem('ok-new-doc-intent', window.location.pathname);
    setHash('#new-doc');
    const view = renderApp();
    expect(screen.getByTestId('new-item-dialog')).toBeTruthy();
    expect(window.location.hash).toBe('#new-doc');
    expect(creates()).toHaveLength(0);
    loading = false;
    view.rerender(<App />);
    await waitFor(() => expect(creates()).toHaveLength(1));
    expect(window.location.hash).toBe('');
    expect(sessionStorage.getItem('ok-new-doc-intent')).toBeNull();
  });

  test('opens New file from the macOS Option+Cmd+N fallback, which reports a dead key', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    globalThis.fetch = fetchMock as never;
    const requestedUrls = () => fetchMock.mock.calls.map(([url]) => String(url));
    renderApp();
    expect(requestedUrls()).not.toContain('brain:createPage');
    fireEvent.keyDown(window, { key: 'Dead', code: 'KeyN', metaKey: true, altKey: true });
    await waitFor(() => expect(requestedUrls()).toContain('brain:createPage'));
  });

  test('does not claim Cmd+Shift+N from the desktop new-folder accelerator', () => {
    renderApp({ bridge: createBridge() });

    const event = new KeyboardEvent('keydown', {
      key: 'N',
      metaKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    fireEvent(window, event);

    expect(event.defaultPrevented).toBe(false);
    expect(screen.getByTestId('new-item-dialog').getAttribute('data-open')).toBe('false');
  });

  test('hash navigation opens the downgraded folder-index target, not the pre-downgrade result', async () => {
    setHash('#/reports/');

    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'folder', target: 'reports', folderPath: 'reports' },
        OPEN_FROM_ADDRESS,
      );
    });
  });

  test('hash navigation defers an unresolvable folder hash instead of opening a tab', async () => {
    setHash('#/articles/.openknowledge/');

    renderApp();
    await act(async () => {});

    expect(openTargetTransitionMock).not.toHaveBeenCalled();
    expect(clearTargetMock).not.toHaveBeenCalled();

    await act(async () => {
      window.history.pushState(null, '', `${window.location.pathname}#/reports/`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'folder', target: 'reports', folderPath: 'reports' },
        expect.objectContaining({ preserveActiveTarget: true }),
      );
    });
  });

  test('hash navigation still opens an unresolvable document hash in create mode', async () => {
    const missing: NavigationTarget = { kind: 'missing', target: 'articles/brand-new' };
    resolveNavigationTargetMock = vi.fn(() => missing);

    for (const hash of ['#/articles/brand-new', '#/articles/brand-new.mdx', '#/page-a.mdx']) {
      setHash(hash);
      renderApp();
      await act(async () => {});
      expect(openTargetTransitionMock).not.toHaveBeenCalled();
      expect(clearTargetMock).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(hash);
      cleanup();
    }

    setHash('#/articles/brand-new.md');
    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'missing', target: 'articles/brand-new.md' },
        OPEN_FROM_ADDRESS,
      );
    });
  });

  test('a document whose name contains a "#" opens instead of clearing the target', async () => {
    pages = new Set(['# 2 - Tokens.md']);
    setHash('#/%23%202%20-%20Tokens.md');

    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: '# 2 - Tokens.md', documentPath: '# 2 - Tokens.md' },
        OPEN_FROM_ADDRESS,
      );
    });
    expect(clearTargetMock).not.toHaveBeenCalled();
  });

  test('delegates an already-active hash target to the provider without reopening it', async () => {
    activeTarget = { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' };
    setHash('#/page-a.md');

    renderApp();

    await Promise.resolve();
    expect(openTargetTransitionMock).toHaveBeenCalledWith(
      { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' },
      {
        deliberate: false,
        disposition: 'permanent',
        consumeActiveNewTab: true,
        preserveActiveTarget: true,
      },
    );
  });

  test('refreshes an active missing target after the page list resolves it', async () => {
    activeTarget = { kind: 'missing', target: 'page-a.md' };
    setHash('#/page-a.md');

    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' },
        {
          deliberate: false,
          disposition: 'permanent',
          consumeActiveNewTab: true,
          preserveActiveTarget: true,
        },
      );
    });
  });

  describe('an address to a stored file on a cloud project', () => {
    beforeEach(() => {
      window.history.replaceState(null, '', '/projects/12345678-1234-4234-8234-123456789012');
      setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    });

    afterEach(() => {
      setBrowserBrainEntryAccess(null);
      window.history.replaceState(null, '', '/');
    });

    test('a typed address to a stored diagram opens its read-only view, never a session', async () => {
      pages = new Set(['notes.md']);
      assetPaths = new Set(['flows/a.mmd']);
      assetSizes = new Map([['flows/a.mmd', 40]]);
      setHash('#/flows/a.mmd');

      renderApp();

      await waitFor(() => expect(window.location.hash).toBe('#/__asset__/flows/a.mmd'));
      await waitFor(() =>
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'asset', assetPath: 'flows/a.mmd' }),
          expect.objectContaining({ consumeActiveNewTab: true, preserveActiveTarget: true }),
        ),
      );
      expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'doc' }),
        expect.anything(),
      );
    });

    test('a session address to a file that is now a text document opens the document', async () => {
      pages = new Set(['config.json']);
      pageExtensions = new Map([['config.json', '']]);
      setHash('#/__file__/config.json');

      renderApp();

      await waitFor(() => expect(window.location.hash).toBe('#/config.json'));
      await waitFor(() =>
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'doc', documentPath: 'config.json' }),
          expect.anything(),
        ),
      );
      expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ documentPath: '__file__/config.json' }),
        expect.anything(),
      );
    });

    test('a typed address to a stored code file opens its read-only view, never a session or a page', async () => {
      pages = new Set(['notes.md']);
      assetPaths = new Set(['src/a.ts']);
      assetSizes = new Map([['src/a.ts', 40]]);
      setHash('#/src/a.ts');

      renderApp();

      await waitFor(() => expect(window.location.hash).toBe('#/__asset__/src/a.ts'));
      expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'doc' }),
        expect.anything(),
      );
    });

    test('a session address to a stored code file opens its read-only view', async () => {
      assetPaths = new Set(['src/a.ts']);
      setHash('#/__file__/src/a.ts');

      renderApp();

      await waitFor(() => expect(window.location.hash).toBe('#/__asset__/src/a.ts'));
      expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'doc' }),
        expect.anything(),
      );
    });

    test('a shared address opened before the listing loads opens the file once it loads', async () => {
      loading = true;
      assetPaths = new Set(['flows/a.mmd', 'src/a.py']);
      setHash('#/flows/a.mmd');
      const view = renderApp();
      expect(openTargetTransitionMock).not.toHaveBeenCalled();

      loading = false;
      view.rerender(<App />);

      await waitFor(() => expect(window.location.hash).toBe('#/__asset__/flows/a.mmd'));
      cleanup();

      loading = true;
      setHash('#/src/a.py');
      const code = renderApp();
      loading = false;
      code.rerender(<App />);
      await waitFor(() => expect(window.location.hash).toBe('#/__asset__/src/a.py'));
      code.unmount();
    });

    test('an address to a stored file the editor cannot keep opens the file view', async () => {
      assetPaths = new Set(['big.ts', 'photo.png']);
      assetSizes = new Map([['big.ts', 900 * 1024]]);
      setHash('#/big.ts');
      const view = renderApp();
      await waitFor(() => expect(window.location.hash).toBe('#/__asset__/big.ts'));
      cleanup();

      setHash('#/photo.png');
      renderApp();
      await waitFor(() => expect(window.location.hash).toBe('#/__asset__/photo.png'));
      view.unmount();
    });

    test('a page of the same name keeps priority over the stored file', async () => {
      pages = new Set(['src/a.ts']);
      pageExtensions = new Map([['src/a.ts', '']]);
      assetPaths = new Set(['src/a.ts']);
      setHash('#/src/a.ts');

      renderApp();

      await waitFor(() =>
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'doc', documentPath: 'src/a.ts' }),
          expect.objectContaining({ preserveActiveTarget: true }),
        ),
      );
      expect(window.location.hash).toBe('#/src/a.ts');
    });

    test('an address that names no page and no stored file is left to the page route', async () => {
      assetPaths = new Set(['src/a.ts']);
      setHash('#/src/b.ts');

      renderApp();
      await act(async () => {});

      expect(openTargetTransitionMock).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('#/src/b.ts');
    });
  });

  test('a local project keeps opening a typed text-file address as a document', async () => {
    assetPaths = new Set(['src/a.ts']);
    filesListedByName = new Set(['src/a.ts']);
    setHash('#/src/a.ts');

    renderApp();

    await waitFor(() =>
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'doc', documentPath: 'src/a.ts' }),
        expect.anything(),
      ),
    );
    expect(window.location.hash).toBe('#/src/a.ts');
  });

  test('an asset link to a path the listing knows only as a document opens that document', async () => {
    pages = new Set(['settings.json']);
    pageExtensions = new Map([['settings.json', '']]);
    pageMeta = new Map([['settings.json', { docExt: '.json' }]]);
    setHash('#/__asset__/settings.json');

    renderApp();

    await waitFor(() => expect(window.location.hash).toBe('#/settings.json'));
    await waitFor(() =>
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'settings.json', documentPath: 'settings.json' },
        expect.objectContaining({ consumeActiveNewTab: true, preserveActiveTarget: true }),
      ),
    );
    expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'asset' }),
      expect.anything(),
    );
  });

  test('an asset link to a path the listing knows as a file keeps opening the file', async () => {
    pages = new Set(['settings.json']);
    filePaths = new Set(['settings.json']);
    setHash('#/__asset__/settings.json');

    renderApp();

    await waitFor(() =>
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'asset', assetPath: 'settings.json' }),
        expect.objectContaining({ consumeActiveNewTab: true, preserveActiveTarget: true }),
      ),
    );
    expect(window.location.hash).toBe('#/__asset__/settings.json');
  });

  test('an asset link opened before the listing loads moves to the document once the listing knows it', async () => {
    loading = true;
    pages = new Set(['config.json']);
    pageExtensions = new Map([['config.json', '']]);
    setHash('#/__asset__/config.json');
    const view = renderApp();

    await waitFor(() =>
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'asset', assetPath: 'config.json' }),
        expect.anything(),
      ),
    );
    expect(window.location.hash).toBe('#/__asset__/config.json');

    loading = false;
    view.rerender(<App />);

    await waitFor(() => expect(window.location.hash).toBe('#/config.json'));
  });

  test.each([
    [
      'a saved offline listing',
      () => {
        savedListing = true;
      },
    ],
    [
      'a failed listing',
      () => {
        pageListError = 'listing failed';
      },
    ],
  ])(
    'an asset link waits for the live listing over %s before it moves to the document',
    async (_label, arrange) => {
      pages = new Set(['config.json']);
      pageExtensions = new Map([['config.json', '']]);
      arrange();
      setHash('#/__asset__/config.json');
      const view = renderApp();

      await waitFor(() =>
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'asset', assetPath: 'config.json' }),
          expect.objectContaining({ preserveActiveTarget: true }),
        ),
      );
      expect(window.location.hash).toBe('#/__asset__/config.json');

      savedListing = false;
      pageListError = null;
      view.rerender(<App />);

      await waitFor(() => expect(window.location.hash).toBe('#/config.json'));
    },
  );

  test('navigation-history subscription cleans up before remount and invokes each action once', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const forward = vi.spyOn(window.history, 'forward').mockImplementation(() => {});
    renderApp();
    cleanup();
    renderApp();

    emitLocalMenuAction('navigate-back');
    expect(back).toHaveBeenCalledOnce();
    expect(forward).not.toHaveBeenCalled();

    emitLocalMenuAction('navigate-forward');
    expect(back).toHaveBeenCalledOnce();
    expect(forward).toHaveBeenCalledOnce();
  });

  test('history traversal reuses the preview slot instead of opening a permanent tab', async () => {
    setHash('#/page-a.md');
    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        {
          kind: 'doc',
          target: 'page-a.md',
          documentPath: 'page-a.md',
        },
        {
          deliberate: false,
          disposition: 'permanent',
          consumeActiveNewTab: true,
          preserveActiveTarget: true,
        },
      );
    });

    pushHashWithoutNavigation('#/page-b.md', 'permanent');
    pushHashWithoutNavigation('#/page-c.md', 'permanent');
    openTargetTransitionMock.mockClear();

    window.history.back();

    await waitFor(() => {
      expect(window.location.hash).toBe('#/page-b.md');
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        {
          kind: 'doc',
          target: 'page-b.md',
          documentPath: 'page-b.md',
        },
        expect.objectContaining({
          deliberate: true,
          disposition: 'preview',
          consumeActiveNewTab: true,
          preserveActiveTarget: true,
        }),
      );
    });

    openTargetTransitionMock.mockClear();
    window.history.back();

    await waitFor(() => {
      expect(window.location.hash).toBe('#/page-a.md');
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        {
          kind: 'doc',
          target: 'page-a.md',
          documentPath: 'page-a.md',
        },
        expect.objectContaining({
          deliberate: true,
          disposition: 'preview',
          consumeActiveNewTab: true,
          preserveActiveTarget: true,
        }),
      );
    });

    openTargetTransitionMock.mockClear();
    window.history.forward();

    await waitFor(() => {
      expect(window.location.hash).toBe('#/page-b.md');
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        {
          kind: 'doc',
          target: 'page-b.md',
          documentPath: 'page-b.md',
        },
        expect.objectContaining({
          deliberate: true,
          disposition: 'preview',
          consumeActiveNewTab: true,
          preserveActiveTarget: true,
        }),
      );
    });
  });

  test('a traversal whose open changed nothing opens as a preview again on the next render', async () => {
    setHash('#/page-a.md');
    const view = renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' },
        expect.objectContaining({ disposition: 'permanent' }),
      );
    });

    pushHashWithoutNavigation('#/page-b.md', 'permanent');
    pushHashWithoutNavigation('#/page-c.md', 'permanent');
    openTargetTransitionMock.mockClear();

    window.history.back();

    await waitFor(() => {
      expect(window.location.hash).toBe('#/page-b.md');
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'page-b.md', documentPath: 'page-b.md' },
        expect.objectContaining({ disposition: 'preview' }),
      );
    });
    expect(openTargetTransitionMock).toHaveBeenCalledTimes(1);

    const retryTransitionMock = vi.fn(
      (
        _: NavigationTarget,
        _options: { disposition: 'preview' | 'permanent'; consumeActiveNewTab: boolean },
      ) => {},
    );
    openTargetTransitionMock = retryTransitionMock;
    view.rerender(<App />);

    await waitFor(() => expect(retryTransitionMock).toHaveBeenCalledTimes(1));
    expect(retryTransitionMock).toHaveBeenCalledWith(
      { kind: 'doc', target: 'page-b.md', documentPath: 'page-b.md' },
      expect.objectContaining({ disposition: 'preview' }),
    );

    activeTarget = { kind: 'doc', target: 'page-b.md', documentPath: 'page-b.md' };
    view.rerender(<App />);
    retryTransitionMock.mockClear();

    window.location.hash = '#/page-c.md';
    await waitFor(() => {
      expect(retryTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'page-c.md', documentPath: 'page-c.md' },
        expect.objectContaining({ disposition: 'permanent' }),
      );
    });
  });

  test('a traversal deferred while the page list loads opens as a preview once it loads', async () => {
    setHash('#/page-a.md');
    const view = renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' },
        expect.objectContaining({ disposition: 'permanent' }),
      );
    });

    pushHashWithoutNavigation('#/page-b.md', 'permanent');
    pushHashWithoutNavigation('#/page-c.md', 'permanent');
    loading = true;
    view.rerender(<App />);
    openTargetTransitionMock.mockClear();

    const traversalHandled = new Promise<void>((resolve) => {
      window.addEventListener('hashchange', () => resolve(), { once: true });
    });
    window.history.back();
    await traversalHandled;

    expect(window.location.hash).toBe('#/page-b.md');
    expect(openTargetTransitionMock).not.toHaveBeenCalled();

    loading = false;
    view.rerender(<App />);

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'page-b.md', documentPath: 'page-b.md' },
        expect.objectContaining({ disposition: 'preview' }),
      );
    });
  });

  test('direct hash navigation preserves the active tab', async () => {
    setHash('#/page-a.md');
    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        {
          kind: 'doc',
          target: 'page-a.md',
          documentPath: 'page-a.md',
        },
        {
          deliberate: false,
          disposition: 'permanent',
          consumeActiveNewTab: true,
          preserveActiveTarget: true,
        },
      );
    });

    openTargetTransitionMock.mockClear();
    window.history.pushState(null, '', `${window.location.pathname}#/page-b.md`);
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    window.dispatchEvent(new HashChangeEvent('hashchange'));

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        {
          kind: 'doc',
          target: 'page-b.md',
          documentPath: 'page-b.md',
        },
        {
          deliberate: true,
          disposition: 'permanent',
          consumeActiveNewTab: true,
          preserveActiveTarget: true,
        },
      );
    });
  });

  test('keeps a sidebar preview disposition while the active workspace publication lags', async () => {
    activeTarget = { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' };
    openTabs = ['page-a.md'];
    setHash('#/page-a.md');
    const view = renderApp();

    await Promise.resolve();
    openTargetTransitionMock.mockClear();

    pushHashWithoutNavigation('#/page-b.md', 'preview');
    openTabs = ['page-a.md', 'page-b.md'];
    view.rerender(<App />);

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'page-b.md', documentPath: 'page-b.md' },
        expect.objectContaining({ disposition: 'preview' }),
      );
    });
  });

  function editorRequestsFromClick(
    href: string,
    init: MouseEventInit = {},
    options: { readonly alreadyPrevented?: boolean } = {},
  ): PaneVisibilityRequest[] {
    renderApp();
    __resetPaneVisibilityStoreForTests();
    const requests: PaneVisibilityRequest[] = [];
    paneVisibilityStore.subscribeRequests((request) => requests.push(request));
    paneVisibilityStore.publish({
      editor: { open: false, onScreen: false },
      agents: null,
      terminal: null,
    });
    const link = document.createElement('a');
    link.setAttribute('href', href);
    const label = document.createElement('span');
    link.append(label);
    document.body.append(link);
    if (options.alreadyPrevented) link.addEventListener('click', (event) => event.preventDefault());

    fireEvent.click(label, init);

    link.remove();
    __resetPaneVisibilityStoreForTests();
    return requests;
  }

  test('a plain click on an in-app document link asks a hidden editor to show', () => {
    expect(editorRequestsFromClick('#/page-a.md')).toEqual([{ pane: 'editor', open: true }]);
  });

  test.each<[string, string, MouseEventInit, boolean]>([
    ['a Cmd click', '#/page-a.md', { metaKey: true }, false],
    ['a Ctrl click', '#/page-a.md', { ctrlKey: true }, false],
    ['a Shift click', '#/page-a.md', { shiftKey: true }, false],
    ['an Alt click', '#/page-a.md', { altKey: true }, false],
    ['a middle-button click', '#/page-a.md', { button: 1 }, false],
    ['a click something already handled', '#/page-a.md', {}, true],
    ['a click on a web link', 'https://example.com/docs', {}, false],
    ['a click on an email link', 'mailto:someone@example.com', {}, false],
    ['a click on an in-page fragment', '#section', {}, false],
  ])('%s leaves a hidden editor hidden', (_label, href, init, alreadyPrevented) => {
    expect(editorRequestsFromClick(href, init, { alreadyPrevented })).toEqual([]);
  });

  test('an address change to the document already open shows a hidden editor unless the workspace wrote it', async () => {
    activeTarget = { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' };
    setHash('#/page-a.md');
    renderApp();
    await Promise.resolve();
    __resetPaneVisibilityStoreForTests();
    const requests: PaneVisibilityRequest[] = [];
    paneVisibilityStore.subscribeRequests((request) => requests.push(request));

    noteWorkspaceHashWrite('#/page-a.md');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(requests).toEqual([]);

    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(requests).toEqual([{ pane: 'editor', open: true }]);
    expect(openTargetTransitionMock).toHaveBeenCalledWith(
      { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' },
      {
        deliberate: true,
        disposition: 'permanent',
        consumeActiveNewTab: true,
        preserveActiveTarget: true,
      },
    );
    __resetPaneVisibilityStoreForTests();
  });

  test('active doc and folder targets are pushed to the desktop bridge', async () => {
    const bridge = createBridge();
    activeTarget = { kind: 'doc', target: 'docs/readme.mdx', documentPath: 'docs/readme.mdx' };

    renderApp({ bridge });
    await act(async () => {});
    expect(bridge.editor.notifyActiveTargetChanged).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'doc' }),
    );

    cleanup();
    pages = new Set(['docs/readme.mdx']);
    pageExtensions = new Map([['docs/readme.mdx', '.mdx']]);
    renderApp({ bridge });

    await waitFor(() => {
      expect(bridge.editor.notifyActiveTargetChanged).toHaveBeenCalledWith({
        kind: 'doc',
        identifier: 'docs/readme.mdx',
      });
    });

    cleanup();
    activeTarget = { kind: 'folder', target: 'docs', folderPath: 'docs' };

    renderApp({ bridge });

    await waitFor(() => {
      expect(bridge.editor.notifyActiveTargetChanged).toHaveBeenCalledWith({
        kind: 'folder',
        identifier: 'docs',
      });
    });
  });

  test('server capability flags are pushed to the desktop bridge as they arrive', async () => {
    const bridge = createBridge();
    renderApp({ bridge });

    await waitFor(() => {
      expect(bridge.editor.notifyServerCapabilitiesChanged).toHaveBeenCalledWith({
        storeOwnsDocIdentity: false,
        fileOps: DISK_FILE_OPS_CAPABILITIES,
        canEdit: true,
      });
    });

    act(() => {
      setStoreOwnsDocIdentity(true);
      setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, duplicate: false }, true);
    });

    await waitFor(() => {
      expect(bridge.editor.notifyServerCapabilitiesChanged).toHaveBeenCalledWith({
        storeOwnsDocIdentity: true,
        fileOps: { ...DISK_FILE_OPS_CAPABILITIES, duplicate: false },
        canEdit: true,
      });
    });
  });

  test('the capability push is inert on a shell whose bridge lacks the channel', async () => {
    const bridge = createLegacyBridge();

    expect(() => renderApp({ bridge })).not.toThrow();

    await waitFor(() => {
      expect(bridge.editor.notifyActiveTargetChanged).toHaveBeenCalled();
    });
    act(() => setStoreOwnsDocIdentity(true));

    expect(screen.getByTestId('document-provider')).not.toBeNull();
    expect(screen.getByTestId('file-sidebar')).not.toBeNull();
    expect(screen.getByTestId('editor-pane')).not.toBeNull();
  });

  test('active asset targets are pushed to the desktop bridge', async () => {
    const bridge = createBridge();
    activeTarget = {
      kind: 'asset',
      target: 'images/logo.png',
      assetPath: 'images/logo.png',
      mediaKind: 'image',
    };

    renderApp({ bridge });

    await waitFor(() => {
      expect(bridge.editor.notifyActiveTargetChanged).toHaveBeenCalledWith({
        kind: 'asset',
        identifier: 'images/logo.png',
      });
    });
  });

  test('missing and folder-index targets collapse to the project-scope desktop snapshot', async () => {
    const bridge = createBridge();
    activeTarget = { kind: 'missing', target: 'missing/path' };

    renderApp({ bridge });

    await waitFor(() => {
      expect(bridge.editor.notifyActiveTargetChanged).toHaveBeenCalledWith({ kind: null });
    });
  });

  test('active-target push is a web-mode no-op without the desktop bridge', () => {
    activeTarget = { kind: 'doc', target: 'docs/readme.mdx', documentPath: 'docs/readme.mdx' };

    renderApp();

    expect(screen.getByTestId('file-sidebar')).not.toBeNull();
  });

  test('the app header supersedes the drag strip in an ordinary editor window', () => {
    renderApp({ bridge: createBridge() });

    expect(screen.getByRole('banner')).not.toBeNull();
    expect(screen.queryByTestId('editor-window-chrome-drag-strip')).toBeNull();
  });

  test('web host does not render the Electron-only drag strip', () => {
    renderApp();

    expect(screen.queryByTestId('editor-window-chrome-drag-strip')).toBeNull();
  });

  describe('application header placement', () => {
    test('paints above both the file list and the editor, in document order', () => {
      renderApp();

      const header = screen.getByRole('banner');
      const shell = screen.getByTestId('sidebar-provider');
      expect(header.compareDocumentPosition(shell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(
        header.compareDocumentPosition(screen.getByTestId('file-sidebar')) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        header.compareDocumentPosition(screen.getByTestId('editor-pane')) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    test('takes its height out of the shell below it so nothing overflows the viewport', () => {
      renderApp();

      const shellRoot = document.querySelector<HTMLElement>('[data-app-shell]');
      expect(shellRoot?.style.getPropertyValue('--ok-app-header-height')).toBe('2.75rem');
      expectVisualClassTokens(screen.getByTestId('sidebar-provider').className, [
        'h-[calc(100vh-var(--ok-app-header-height,0px))]',
        'min-h-[calc(100svh-var(--ok-app-header-height,0px))]',
      ]);
      expectVisualClassTokens(appMain().className, [
        'ps-2',
        'pb-2',
        'pe-2',
        'h-[calc(100vh-var(--ok-app-header-height,0px))]',
      ]);
      expectVisualClassTokensAbsent(appMain().className, ['overflow-hidden', 'rounded-e-xl']);
    });

    test('a single-file window shows the shared application header', () => {
      singleFileMode = true;

      renderApp({ bridge: createBridge() });

      expect(screen.getByRole('banner')).not.toBeNull();
    });

    test('its search button opens the command palette', async () => {
      renderApp();

      expect(screen.queryByTestId('command-palette')).toBeNull();
      fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: 'Search' }));
      expect((await screen.findByTestId('command-palette')).getAttribute('data-open')).toBe('true');
    });
  });

  describe('repeat-crash recovery hash suppression', () => {
    afterEach(() => {
      resetTabSessionRestoreSuppression();
      consumeHashNavigationSuppression();
      window.history.replaceState(null, '', '/');
    });

    test('a suppressed cloud mount does not reopen the root README', async () => {
      pages = new Set(['README.md']);
      window.history.replaceState(null, '', '/projects/12345678-1234-4234-8234-123456789012');
      recordAppShellCrashTrip(new Error('same shell crash'));
      recordAppShellCrashTrip(new Error('same shell crash'));
      setHash('#/README.md');

      renderApp();

      await Promise.resolve();
      expect(window.location.hash).toBe('');
      expect(openTargetTransitionMock).not.toHaveBeenCalled();
    });

    test('a mount after a repeat app-shell crash does not reopen the document named in the hash', async () => {
      recordAppShellCrashTrip(new Error('same shell crash'));
      recordAppShellCrashTrip(new Error('same shell crash'));
      setHash('#/poison-doc.md');

      renderApp();

      await Promise.resolve();
      expect(openTargetTransitionMock).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('');
    });

    test('desktop mode: the suppressed mount drops the hash before the session gate lifts', async () => {
      recordAppShellCrashTrip(new Error('same shell crash'));
      recordAppShellCrashTrip(new Error('same shell crash'));
      tabSessionLoaded = false;
      setHash('#/poison-doc.md');

      const view = renderApp({ bridge: createBridge() });

      await Promise.resolve();
      expect(window.location.hash).toBe('');

      tabSessionLoaded = true;
      view.rerender(<App />);

      await Promise.resolve();
      expect(openTargetTransitionMock).not.toHaveBeenCalled();
    });

    test('hash navigation resumes immediately after the suppressed mount', async () => {
      recordAppShellCrashTrip(new Error('same shell crash'));
      recordAppShellCrashTrip(new Error('same shell crash'));
      setHash('#/poison-doc.md');
      renderApp();
      await Promise.resolve();
      openTargetTransitionMock.mockClear();

      window.history.pushState(null, '', `${window.location.pathname}#/other-doc.md`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));

      await waitFor(() => {
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: 'other-doc.md', documentPath: 'other-doc.md' },
          {
            deliberate: true,
            disposition: 'permanent',
            consumeActiveNewTab: true,
            preserveActiveTarget: true,
          },
        );
      });
    });

    test('a single crash trip leaves mount-time hash navigation intact', async () => {
      recordAppShellCrashTrip(new Error('one-off crash'));
      setHash('#/kept-doc.md');

      renderApp();

      await waitFor(() => {
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: 'kept-doc.md', documentPath: 'kept-doc.md' },
          {
            deliberate: false,
            disposition: 'permanent',
            consumeActiveNewTab: true,
            preserveActiveTarget: true,
          },
        );
      });
      expect(window.location.hash).toBe('#/kept-doc.md');
    });

    test('an overlay-dialog hash survives the suppressed mount and still consumes the latch', async () => {
      recordAppShellCrashTrip(new Error('same shell crash'));
      recordAppShellCrashTrip(new Error('same shell crash'));
      setHash('#upload-request=7c9e6679-7425-40de-944b-e07fc1f90ae7');

      renderApp();

      await Promise.resolve();
      expect(window.location.hash).toBe('#upload-request=7c9e6679-7425-40de-944b-e07fc1f90ae7');

      cleanup();
      setHash('#/kept-doc.md');
      renderApp();

      await waitFor(() => {
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: 'kept-doc.md', documentPath: 'kept-doc.md' },
          {
            deliberate: false,
            disposition: 'permanent',
            consumeActiveNewTab: true,
            preserveActiveTarget: true,
          },
        );
      });
      expect(window.location.hash).toBe('#/kept-doc.md');
    });

    test('suppression is one-mount-scoped: a fresh mount navigates the hash normally', async () => {
      recordAppShellCrashTrip(new Error('same shell crash'));
      recordAppShellCrashTrip(new Error('same shell crash'));
      setHash('#/poison-doc.md');
      renderApp();
      await Promise.resolve();
      cleanup();

      setHash('#/poison-doc.md');
      renderApp();

      await waitFor(() => {
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: 'poison-doc.md', documentPath: 'poison-doc.md' },
          {
            deliberate: false,
            disposition: 'permanent',
            consumeActiveNewTab: true,
            preserveActiveTarget: true,
          },
        );
      });
    });
  });
});

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');
