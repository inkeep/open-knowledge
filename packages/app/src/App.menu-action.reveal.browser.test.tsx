import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import type { DesktopCloudHost } from '@/lib/desktop-cloud-host.test-helper';
import { i18n } from '@/lib/i18n';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';

function AppProviders({ children }: { children: ReactNode }) {
  return (
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>{children}</TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>
  );
}

type NavigationTarget = { kind: 'doc'; target: string; documentPath: string };

const NOTE_DOCUMENT = {
  kind: 'doc',
  target: 'showcase.md',
  documentPath: 'showcase.md',
} satisfies NavigationTarget;
const LOCAL_BRAIN_DIR = '/tmp/ok-project';

let activeTarget: NavigationTarget | null = NOTE_DOCUMENT;

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

function ElementPassThrough({
  children,
  asChild: _asChild,
  ...props
}: {
  children?: ReactNode;
  asChild?: boolean;
  [key: string]: unknown;
}) {
  return <div {...props}>{children}</div>;
}

vi.doMock('@/lib/perf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/perf')>();
  return { ...actual, mark: () => {}, ProfilerBoundary: PassThrough };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    DocumentProvider: PassThrough,
    useDocumentContext: () => ({
      collabUrl: undefined,
      activePath: activeTarget?.documentPath ?? null,
      activeProvider: null,
      systemProvider: null,
      activeNewTabId: null,
      activeTabId: activeTarget?.documentPath ?? null,
      activeTarget,
      clearTarget: () => {},
      promoteAllPreviewTabs: () => {},
      syncOpenTabsWithKnownTargets: () => {},
      tabSessionLoaded: true,
      openTabs: activeTarget === null ? [] : [activeTarget.documentPath],
      closeDocument: () => {},
    }),
    useDocumentTransition: () => ({ openTargetTransition: () => {} }),
    isBlobRunnerNewTabId: () => false,
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  const pageList = () =>
    pageListDouble({
      assetPaths: new Set(),
      error: null,
      filePaths: new Set(),
      folderPaths: new Set(),
      loading: false,
      pageMeta: new Map(),
      pages: new Set([NOTE_DOCUMENT.documentPath]),
      pagesBySlug: new Map(),
      pagesByBasename: new Map(),
    });
  return {
    ...actual,
    PageListProvider: PassThrough,
    usePageList: pageList,
    useOptionalPageList: pageList,
  };
});

vi.doMock('@/components/navigation-targets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/navigation-targets')>();
  return {
    ...actual,
    resolveNavigationTarget: (documentPath: string): NavigationTarget => ({
      kind: 'doc',
      target: documentPath,
      documentPath,
    }),
    downgradeFolderIndexForHashNav: (target: NavigationTarget) => target,
    withLargeFileOpenGuard: (target: NavigationTarget) => target,
  };
});

vi.doMock('@/lib/use-settings-loading-reason', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-settings-loading-reason')>();
  return {
    ...actual,
    useSettingsLoadingReason: () => null,
  };
});

vi.doMock('@/components/handoff/TerminalLaunchContext', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/handoff/TerminalLaunchContext')>();
  return { ...actual, TerminalLaunchProvider: PassThrough, useTerminalLaunch: () => null };
});

vi.doMock('@/lib/api-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-config')>();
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
  const actual = await importOriginal<typeof import('@/lib/use-server-keepalive')>();
  return { ...actual, useServerKeepalive: () => {} };
});

vi.doMock('@/lib/single-file-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/single-file-mode')>();
  return { ...actual, SingleFileModeProvider: PassThrough, useSingleFileMode: () => false };
});

vi.doMock('@/components/ConnectingBanner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ConnectingBanner')>();
  return { ...actual, ConnectingBanner: () => null };
});
vi.doMock('@/components/SystemDocSubscriber', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/SystemDocSubscriber')>();
  return { ...actual, SystemDocSubscriber: () => null };
});
vi.doMock('@/editor/EditorLifecycleFlush', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/EditorLifecycleFlush')>();
  return { ...actual, EditorLifecycleFlush: () => null };
});
vi.doMock('@/editor/BackgroundThrottleReporter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/BackgroundThrottleReporter')>();
  return { ...actual, BackgroundThrottleReporter: () => null };
});
vi.doMock('@/editor/StaleTabReloadPrompt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/StaleTabReloadPrompt')>();
  return { ...actual, StaleTabReloadPrompt: () => null };
});
vi.doMock('@/components/CommandPalette', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/CommandPalette')>();
  return { ...actual, CommandPalette: () => null };
});
vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/NewItemDialog')>();
  return { ...actual, isNewItemShortcut: () => false, NewItemDialog: () => null };
});

vi.doMock('@/components/EditorPane', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/EditorPane')>();
  const { useState } = await import('react');
  const { useAttachFileListHost, useFileListHost } = await import('@/components/FileListHost');
  function EditorPane() {
    const host = useFileListHost();
    const [slot, setSlot] = useState<HTMLDivElement | null>(null);
    useAttachFileListHost(host, slot);
    return (
      <div data-testid="editor-pane">
        <div ref={setSlot} />
      </div>
    );
  }
  return { ...actual, EditorPane };
});

vi.doMock('@/components/ui/base-sidebar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-sidebar')>();
  return {
    ...actual,
    Sidebar: ElementPassThrough,
    SidebarContent: ElementPassThrough,
    SidebarFooter: ElementPassThrough,
    SidebarHeader: ElementPassThrough,
    SidebarMenu: ElementPassThrough,
    SidebarMenuItem: ElementPassThrough,
    SidebarGroup: ElementPassThrough,
    SidebarGroupContent: ElementPassThrough,
    SidebarGroupLabel: ElementPassThrough,
  };
});
vi.doMock('@/components/FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/FileSidebarProvider')>();
  return {
    ...actual,
    FileSidebarProvider: ElementPassThrough,
    FileSidebarFrame: ({ children }: { children?: ReactNode }) => children,
    FileSidebarRail: () => null,
    useFileSidebar: () => ({ state: 'expanded', toggleSidebar: () => {} }),
  };
});

vi.doMock('@/components/FileTree', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/FileTree')>();
  return {
    ...actual,
    FileTree: ({ ref }: { ref?: (handle: unknown) => void }) => {
      useEffect(() => {
        ref?.({
          collapseAll: () => {},
          expandAll: () => {},
          getFolderState: () => ({ folderCount: 0, expandedCount: 0 }),
          isCreationTargetCleared: () => false,
          startCreating: () => {},
          subscribe: () => () => {},
        });
        return () => ref?.(null);
      }, [ref]);
      return <div data-testid="file-tree" />;
    },
  };
});
vi.doMock('@/components/ConflictsSection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ConflictsSection')>();
  return { ...actual, ConflictsSection: () => null };
});
vi.doMock('@/components/OnboardingCard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/OnboardingCard')>();
  return { ...actual, OnboardingCard: () => null };
});
vi.doMock('@/components/SkillsSidebarSection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/SkillsSidebarSection')>();
  return { ...actual, SkillsSidebarSection: () => null };
});
vi.doMock('@/components/handoff/OpenInAgentEmptySpaceSubmenu', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/handoff/OpenInAgentEmptySpaceSubmenu')>();
  return { ...actual, OpenInAgentEmptySpaceSubmenu: () => null };
});
vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return { ...actual, useInstalledAgents: () => ({ states: {} }) };
});

const { App } = await import('./App');
const { installDesktopCloudHost } = await import('@/lib/desktop-cloud-host.test-helper');
const { subscribeSyncedFolderActive, syncedFolderActive } = await import('@/lib/synced-folder');
const { __resetLocalMenuActionBusForTests } = await import('@/lib/local-menu-action-bus');
const { __resetFileOpsCapabilityStoreForTests } = await import('@/lib/file-ops-capability-store');

type MenuCallback = (action: string, origin: { launcherBorne: boolean }) => void;

let menuCallback: MenuCallback | null = null;
const showItemInFolder = vi.fn((_path: string) => Promise.resolve());

function windowBridgeExtras() {
  return {
    editor: {
      notifyActiveTargetChanged: () => {},
      notifyServerCapabilitiesChanged: () => {},
      notifyViewMenuStateChanged: () => {},
    },
    shell: { showItemInFolder },
    state: { query: () => Promise.resolve({}) },
    onMenuAction: (callback: MenuCallback) => {
      menuCallback = callback;
      return () => {
        if (menuCallback === callback) menuCallback = null;
      };
    },
  };
}

function installCloudNoteWindow(): DesktopCloudHost {
  const host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
  onTestFinished(() => host.uninstall());
  const installed = window.okDesktop;
  if (installed === undefined) throw new Error('the cloud host did not install a bridge');
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      ...installed,
      ...windowBridgeExtras(),
      windowKind: 'note',
      config: { ...installed.config, ptyAvailable: false },
    },
  });
  return host;
}

function installLocalEditorWindow(): { readonly syncedReveals: unknown[] } {
  const syncedReveals: unknown[] = [];
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      ...windowBridgeExtras(),
      windowKind: 'main',
      config: { ptyAvailable: false },
      cloud: {
        convertStatus: async () => null,
        revealSyncedItem: async (item: unknown) => {
          syncedReveals.push(item);
          return { ok: true };
        },
      },
    },
  });
  enterListedBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    server: 'http://127.0.0.1:5200',
    name: 'ok-project',
    folder: LOCAL_BRAIN_DIR,
  });
  onTestFinished(() => {
    switchBrainScope({ brainPath: null });
    Object.defineProperty(window, 'okDesktop', { configurable: true, value: undefined });
  });
  return { syncedReveals };
}

function followWindowSyncStateLikeTheOpenEditor(): void {
  onTestFinished(subscribeSyncedFolderActive(() => {}));
}

function renderWindow() {
  return render(<App />, { wrapper: AppProviders });
}

async function menuForwarderAttached(): Promise<void> {
  await waitFor(() => expect(menuCallback).not.toBeNull());
}

function chooseFileMenuItem(action: string): void {
  act(() => menuCallback?.(action, { launcherBorne: false }));
}

async function dispatchSettled(): Promise<void> {
  await act(async () => {});
}
describe('App menu actions: reveal-in-finder by window kind', () => {
  beforeEach(() => {
    cleanup();
    __resetLocalMenuActionBusForTests();
    __resetFileOpsCapabilityStoreForTests();
    Reflect.deleteProperty(window, 'okDesktop');
    window.history.replaceState(null, '', '/');
    activeTarget = NOTE_DOCUMENT;
    menuCallback = null;
    showItemInFolder.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))),
    );
  });

  afterEach(() => {
    queryClient.clear();
    cleanup();
    __resetLocalMenuActionBusForTests();
    __resetFileOpsCapabilityStoreForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test("a cloud note window with folder sync on and running reveals its document's synced copy", async () => {
    const host = installCloudNoteWindow();
    followWindowSyncStateLikeTheOpenEditor();
    renderWindow();
    await waitFor(() => expect(syncedFolderActive()).toBe(true));
    await menuForwarderAttached();
    expect(screen.queryByTestId('file-tree')).toBeNull();

    chooseFileMenuItem('reveal-in-finder');

    await waitFor(() =>
      expect(host.syncedReveals).toEqual([{ kind: 'document', documentPath: 'showcase.md' }]),
    );
    expect(host.syncedOpens).toEqual([]);
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  test('a local editor window reveals its active document on disk exactly once', async () => {
    const local = installLocalEditorWindow();
    renderWindow();
    await screen.findByTestId('file-tree');
    await menuForwarderAttached();

    chooseFileMenuItem('reveal-in-finder');
    await waitFor(() => expect(showItemInFolder).toHaveBeenCalled());
    await dispatchSettled();

    expect(showItemInFolder.mock.calls).toEqual([[`${LOCAL_BRAIN_DIR}/showcase.md`]]);
    expect(local.syncedReveals).toEqual([]);
  });
});

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');
