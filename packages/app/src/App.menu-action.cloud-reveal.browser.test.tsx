import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import { I18nProvider } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/data/query-client';
import type { DesktopCloudHost } from '@/lib/desktop-cloud-host.test-helper';
import { i18n } from '@/lib/i18n';
import { toast } from '@/lib/toast';
import { recordLiveRegions } from '@/test-utils/live-region-frames.test-helper';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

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
  target: 'showcase',
  documentPath: 'showcase',
} satisfies NavigationTarget;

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

vi.doMock('@/lib/perf', () => ({
  mark: () => {},
  ProfilerBoundary: PassThrough,
}));

vi.doMock('@/editor/DocumentContext', () => ({
  DocumentProvider: PassThrough,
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
    openTabs: activeTarget === null ? [] : [activeTarget.documentPath],
    closeDocument: () => {},
  }),
  useDocumentTransition: () => ({ openTargetTransition: () => {} }),
  isBlobRunnerNewTabId: () => false,
}));

vi.doMock('@/components/PageListContext', () => {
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
    PageListProvider: PassThrough,
    usePageList: pageList,
    useOptionalPageList: pageList,
  };
});

vi.doMock('@/components/navigation-targets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/navigation-targets')>()),
  resolveNavigationTarget: (documentPath: string): NavigationTarget => ({
    kind: 'doc',
    target: documentPath,
    documentPath,
  }),
  downgradeFolderIndexForHashNav: (target: NavigationTarget) => target,
  withLargeFileOpenGuard: (target: NavigationTarget) => target,
}));

const brainLocalBindingStub = { patch: () => ({ ok: true as const }) };
vi.doMock('@/lib/config-provider', () => ({
  ConfigProvider: PassThrough,
  useConfigContext: () => ({
    merged: null,
    projectLocalBinding: brainLocalBindingStub,
    projectLocalSynced: true,
  }),
}));

vi.doMock('@/lib/config-context', () => ({
  useConfigContext: () => ({ merged: null }),
  useSettingsLoadingReason: () => null,
  useSettingsUnavailableReason: () => null,
}));

vi.doMock('@/components/handoff/TerminalLaunchContext', () => ({
  TerminalLaunchProvider: PassThrough,
  useTerminalLaunch: () => null,
}));

vi.doMock('@/lib/api-config', () => ({
  fetchApiConfig: () =>
    Promise.resolve({
      status: 'ok' as const,
      config: { collabUrl: null, previewUrl: null, port: 0, singleFile: false },
    }),
}));

vi.doMock('@/lib/use-server-keepalive', () => ({
  useServerKeepalive: () => {},
}));

vi.doMock('@/lib/single-file-mode', () => ({
  SingleFileModeProvider: PassThrough,
  useSingleFileMode: () => false,
}));

vi.doMock('@/components/ConnectingBanner', () => ({ ConnectingBanner: () => null }));
vi.doMock('@/components/SystemDocSubscriber', () => ({ SystemDocSubscriber: () => null }));
vi.doMock('@/editor/EditorLifecycleFlush', () => ({ EditorLifecycleFlush: () => null }));
vi.doMock('@/editor/BackgroundThrottleReporter', () => ({
  BackgroundThrottleReporter: () => null,
}));
vi.doMock('@/editor/StaleTabReloadPrompt', () => ({ StaleTabReloadPrompt: () => null }));
vi.doMock('@/components/CommandPalette', () => ({ CommandPalette: () => null }));
vi.doMock('@/components/AuthModal', () => ({ AuthModal: () => null }));
vi.doMock('@/components/NewItemDialog', () => ({
  isNewItemShortcut: () => false,
  NewItemDialog: () => null,
}));
vi.doMock('@/lib/share/clone-controller', () => ({ createCloneController: () => ({}) }));
vi.doMock('@/lib/transports/auth-query-transport', () => ({
  httpAuthQueryTransport: () => ({}),
}));
vi.doMock('@/lib/transports/clone-transport', () => ({ httpCloneTransport: () => ({}) }));

vi.doMock('@/components/EditorPane', async () => {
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
  return { EditorPane };
});

vi.doMock('@/components/ui/base-sidebar', () => ({
  Sidebar: ElementPassThrough,
  SidebarContent: ElementPassThrough,
  SidebarFooter: ElementPassThrough,
  SidebarHeader: ElementPassThrough,
  SidebarMenu: ElementPassThrough,
  SidebarMenuItem: ElementPassThrough,
  SidebarGroup: ElementPassThrough,
  SidebarGroupContent: ElementPassThrough,
  SidebarGroupLabel: ElementPassThrough,
}));
vi.doMock('@/components/FileSidebarProvider', () => ({
  FileSidebarProvider: ElementPassThrough,
  FILE_SIDEBAR_ID: 'app-file-sidebar',
  FileSidebarFrame: ({ children }: { children?: import('react').ReactNode }) => children,
  FileSidebarRail: () => null,
  useFileSidebar: () => ({ state: 'expanded', toggleSidebar: () => {} }),
}));

vi.doMock('@/components/FileTree', () => ({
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
}));
vi.doMock('@/components/ConflictsSection', () => ({ ConflictsSection: () => null }));
vi.doMock('@/components/OnboardingCard', () => ({
  OnboardingCard: () => null,
}));
vi.doMock('@/components/SkillsSidebarSection', () => ({ SkillsSidebarSection: () => null }));
vi.doMock('@/components/handoff/OpenInAgentEmptySpaceSubmenu', () => ({
  OpenInAgentEmptySpaceSubmenu: () => null,
}));
vi.doMock('@/components/handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({ states: {} }),
}));

const { App } = await import('./App');
const { DESKTOP_CLOUD_BRAIN_URL, installDesktopCloudHost } = await import(
  '@/lib/desktop-cloud-host.test-helper'
);
const { getCloudFolderState } = await import('@/lib/cloud-folder-state');
const { subscribeSyncedFolderActive, syncedFolderActive } = await import('@/lib/synced-folder');
const { __resetLocalMenuActionBusForTests } = await import('@/lib/local-menu-action-bus');
const { __resetFileOpsCapabilityStoreForTests } = await import('@/lib/file-ops-capability-store');

type MenuCallback = (action: string, origin: { launcherBorne: boolean }) => void;
type WindowMode = 'editor' | 'note';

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

function installCloudWindow(
  mode: WindowMode,
  options: { readonly bound?: boolean; readonly agent?: BackgroundHostStatus } = {},
): DesktopCloudHost {
  const host = installDesktopCloudHost({
    bound: options.bound ?? true,
    agent: options.agent ?? 'running',
    platform: 'darwin',
  });
  onTestFinished(() => host.uninstall());
  const installed = window.okDesktop;
  if (installed === undefined) throw new Error('the cloud host did not install a bridge');
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      ...installed,
      ...windowBridgeExtras(),
      config: {
        ...installed.config,
        mode,
        ptyAvailable: false,
        projectPath: DESKTOP_CLOUD_BRAIN_URL,
      },
      cloud: {
        ...installed.cloud,
        getAuthState: () => Promise.resolve(null),
      },
    },
  });
  return host;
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

async function settledSyncState(host: DesktopCloudHost): Promise<void> {
  const settleAgentStatusReads = host.holdAgentStatusReads();
  followWindowSyncStateLikeTheOpenEditor();
  renderWindow();
  await act(settleAgentStatusReads);
  await waitFor(() => expect(getCloudFolderState(DESKTOP_CLOUD_BRAIN_URL)).not.toBeUndefined());
  await menuForwarderAttached();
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
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))) as never;
  });

  afterEach(() => {
    toast.clearAll();
    queryClient.clear();
    cleanup();
    __resetLocalMenuActionBusForTests();
    __resetFileOpsCapabilityStoreForTests();
    vi.restoreAllMocks();
  });

  test('a cloud note window with folder sync on and running shows the short message for a document the sync agent has not put on disk', async () => {
    renderWithI18n(<BaseToaster />);
    const host = installCloudWindow('note');
    host.answerSyncedReveal({ ok: false, reason: 'not-in-folder' });
    followWindowSyncStateLikeTheOpenEditor();
    renderWindow();
    await waitFor(() => expect(syncedFolderActive()).toBe(true));
    await menuForwarderAttached();

    chooseFileMenuItem('reveal-in-finder');

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'info', title: "This item isn't on this computer yet", description: null },
      ]),
    );
    expect(host.syncedReveals).toEqual([{ kind: 'document', documentPath: 'showcase' }]);
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  test.each([{ label: 'folder sync is off', bound: false, agent: 'running' }] as const)(
    'a cloud note window does nothing while $label, then reveals its document once sync is on and running',
    async ({ bound, agent }) => {
      renderWithI18n(<BaseToaster />);
      const read = recordLiveRegions();
      const known = 'Known reveal notice';
      const id = toast.show({ title: known, tone: 'info' });
      const writes = () =>
        read().flatMap(({ kind, element, state }) =>
          kind === 'write' && element.matches('[data-slot="toast-viewport"]') && state.text
            ? [state.text]
            : [],
        );
      await vi.waitFor(() => expect(writes()).toContain(known));
      toast.clear(id);
      await vi.waitFor(() => expect(shownNotices()).toEqual([]));
      const baseline = writes();
      const host = installCloudWindow('note', { bound, agent });
      await settledSyncState(host);
      expect(syncedFolderActive()).toBe(false);

      chooseFileMenuItem('reveal-in-finder');
      await dispatchSettled();

      expect(host.syncedReveals).toEqual([]);
      expect(host.syncedOpens).toEqual([]);
      expect(showItemInFolder).not.toHaveBeenCalled();
      expect(writes()).toEqual(baseline);

      act(() => {
        host.setBound(true);
        host.setAgent('running');
      });
      await waitFor(() => expect(syncedFolderActive()).toBe(true));
      chooseFileMenuItem('reveal-in-finder');

      await waitFor(() =>
        expect(host.syncedReveals).toEqual([{ kind: 'document', documentPath: 'showcase' }]),
      );
    },
  );

  test("a synced cloud editor window reveals its active document's synced copy exactly once", async () => {
    const host = installCloudWindow('editor');
    followWindowSyncStateLikeTheOpenEditor();
    renderWindow();
    await screen.findByTestId('file-tree');
    await waitFor(() => expect(syncedFolderActive()).toBe(true));
    await menuForwarderAttached();

    chooseFileMenuItem('reveal-in-finder');
    await waitFor(() => expect(host.syncedReveals).not.toEqual([]));
    await dispatchSettled();

    expect(host.syncedReveals).toEqual([{ kind: 'document', documentPath: 'showcase' }]);
    expect(showItemInFolder).not.toHaveBeenCalled();
  });
});

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');
