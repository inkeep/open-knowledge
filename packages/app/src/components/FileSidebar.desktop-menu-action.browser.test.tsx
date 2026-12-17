import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createContext, type ReactNode, use, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { DesktopCloudHost } from '@/lib/desktop-cloud-host.test-helper';
import { i18n } from '@/lib/i18n';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibilityRequest,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import type { Notice } from '@/lib/toast';
import { render } from '@/test-utils/render-with-queries.test-helper';
import type { ResolvedNavigationTarget } from './navigation-targets';

type MenuAction =
  NonNullable<typeof window.okDesktop> extends { onMenuAction: (cb: infer C) => unknown }
    ? C extends (action: infer A) => unknown
      ? A
      : never
    : never;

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

function Button({
  children,
  asChild: _asChild,
  onCheckedChange: _onCheckedChange,
  size: _size,
  variant: _variant,
  ...props
}: {
  children?: ReactNode;
  asChild?: boolean;
  onCheckedChange?: unknown;
  size?: unknown;
  variant?: unknown;
  [key: string]: unknown;
}) {
  return (
    <button type="button" {...props}>
      {children}
    </button>
  );
}

const ACTIVE_TARGET = {
  kind: 'doc',
  target: 'notes/source',
  documentPath: 'notes/source',
} satisfies ResolvedNavigationTarget;
let activeTarget: ResolvedNavigationTarget | null = ACTIVE_TARGET;
const ActiveTargetContext = createContext<ResolvedNavigationTarget | null>(ACTIVE_TARGET);

const notifyViewMenuStateChangedMock = vi.fn(() => {});
const toggleSidebarMock = vi.fn(() => {});
const showItemInFolderMock = vi.fn((_path: string) => Promise.resolve());
const handoffDispatchMock = vi.fn((_target: string, _input: unknown) =>
  Promise.resolve({ ok: true }),
);
const treeCalls = {
  collapseAll: vi.fn(() => {}),
  expandAll: vi.fn(() => {}),
  startCreating: vi.fn((_kind: 'file' | 'folder', _parentDir: string) => {}),
};
const brainLocalPatch = vi.fn((_patch: unknown) => ({ ok: true as const }));
const brainLocalBindingStub = { patch: brainLocalPatch };
const DEFAULT_MERGED_CONFIG = { appearance: { sidebar: { showHiddenFiles: false } } };
let mergedConfig: { appearance?: { sidebar?: Record<string, boolean> } } = DEFAULT_MERGED_CONFIG;
let brainLocalSynced = true;
let menuActionCallback: ((action: MenuAction) => void) | null = null;

vi.doMock('@/lib/perf', () => ({
  ProfilerBoundary: PassThrough,
}));

vi.doMock('@/components/FileTree', () => ({
  FileTree: ({ ref }: { ref?: (handle: unknown) => void }) => {
    useEffect(() => {
      const handle = {
        collapseAll: treeCalls.collapseAll,
        expandAll: treeCalls.expandAll,
        getFolderState: () => ({ folderCount: 2, expandedCount: 1 }),
        isCreationTargetCleared: () => false,
        startCreating: treeCalls.startCreating,
        subscribe: () => () => {},
      };
      ref?.(handle);
      return () => ref?.(null);
    }, [ref]);
    return <div data-testid="file-tree-stub" />;
  },
}));

vi.doMock('@/components/ConflictsSection', () => ({
  ConflictsSection: () => null,
}));

vi.doMock('@/components/ui/button', () => ({
  Button,
}));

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
  FILE_SIDEBAR_ID: 'app-file-sidebar',
  FileSidebarFrame: ({ children }: { children?: import('react').ReactNode }) => children,
  FileSidebarRail: () => null,
  useFileSidebar: () => ({ state: 'expanded', toggleSidebar: toggleSidebarMock }),
}));

vi.doMock('@/components/SkillsSidebarSection', () => ({
  SkillsSidebarSection: () => null,
}));

vi.doMock('@/components/handoff/OpenInAgentEmptySpaceSubmenu', () => ({
  OpenInAgentEmptySpaceSubmenu: () => null,
}));

const threadLaunchMock = vi.fn(
  (_input: unknown, _opts?: { agent?: { source: string; id: string } }) => {},
);
const openInstallUrlMock = vi.fn((_target: unknown) => Promise.resolve());
vi.doMock('@/components/handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => ({ docContext: null, docPath: '', folderRelativePath: 'notes' }),
  buildHandoffInput: () => ({
    docContext: { documentPath: 'notes/source' },
    docPath: 'notes/source.md',
    projectDir: '/tmp/open-knowledge',
  }),
  buildBrainScopedHandoffInput: () => ({
    docContext: null,
    docPath: '',
    projectDir: '/tmp/open-knowledge',
  }),
  openInstallUrl: openInstallUrlMock,
  startAgentThreadForInput: threadLaunchMock,
  useHandoffDispatch: () => ({ dispatch: handoffDispatchMock }),
}));

const installedAgentStates = { codex: { installed: true } };
const noAgentStates = {
  'claude-code': { installed: false },
  codex: { installed: false },
  cursor: { installed: false },
};
let noAgentsInstalled = false;
vi.doMock('@/components/handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({ states: noAgentsInstalled ? noAgentStates : installedAgentStates }),
}));

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activePath: 'notes/source',
    activeTarget: use(ActiveTargetContext),
  }),
  isBlobRunnerNewTabId: () => false,
}));

vi.doMock('@/lib/config-provider', () => ({
  useConfigContext: () => ({
    projectLocalBinding: brainLocalBindingStub,
    projectLocalSynced: brainLocalSynced,
    merged: mergedConfig,
  }),
}));

const workspaceStub = {
  contentDir: '/tmp/open-knowledge',
  pathSeparator: '/',
};
let workspace: typeof workspaceStub | null = workspaceStub;
vi.doMock('@/lib/use-brain', () => ({
  useBrain: () => workspace,
}));

const toastInfoMock = vi.fn<(notice: Notice) => void>();
const toastErrorMock = vi.fn<(notice: Notice) => void>();
vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        if (notice.tone === 'error') toastErrorMock(notice);
        if (notice.tone === 'info') toastInfoMock(notice);
        return actual.toast.show(notice);
      },
    },
  };
});

const { FileSidebar } = await import('./FileSidebar');
const { FileTargetMenuActionHandler } = await import('./FileTargetMenuActionHandler');

function BrainWindowSidebar() {
  return (
    <>
      <FileSidebar />
      <FileTargetMenuActionHandler />
    </>
  );
}
const { AppMenubar } = await import('./AppMenubar');
const { DESKTOP_CLOUD_BRAIN_URL, installDesktopCloudHost } = await import(
  '@/lib/desktop-cloud-host.test-helper'
);
const { getCloudFolderState } = await import('@/lib/cloud-folder-state');
const { syncedFolderActive } = await import('@/lib/synced-folder');
const {
  subscribeToFileTreeMenuActionDelete,
  subscribeToFileTreeMenuActionDuplicate,
  subscribeToFileTreeMenuActionRename,
} = await import('@/lib/file-tree-menu-action-events');
const {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} = await import('@/lib/file-ops-capability-store');
const { registerAgent, reloadRegisteredAgentsFromStorage } = await import(
  '@/lib/acp/registered-agents'
);
const { saveStickyAgent } = await import('@/lib/unified-agent-store');

function SidebarLocale({ children }: { children: ReactNode }) {
  return (
    <I18nProvider i18n={i18n}>
      <TooltipProvider>{children}</TooltipProvider>
    </I18nProvider>
  );
}

function sidebarForActiveTarget() {
  return (
    <ActiveTargetContext value={activeTarget}>
      <BrainWindowSidebar />
    </ActiveTargetContext>
  );
}

function renderSidebar() {
  return render(sidebarForActiveTarget(), { wrapper: SidebarLocale });
}

function captureMenuAction(callback: (action: MenuAction) => void): () => void {
  menuActionCallback = callback;
  return () => {
    if (menuActionCallback === callback) menuActionCallback = null;
  };
}

function installSyncedCloudWindow(
  options: {
    readonly agent?: BackgroundHostStatus;
    readonly bound?: boolean;
    readonly platform?: 'darwin' | 'win32' | 'linux';
  } = {},
): DesktopCloudHost {
  workspace = null;
  const platform = options.platform ?? 'darwin';
  const host = installDesktopCloudHost({
    bound: options.bound ?? true,
    agent: options.agent ?? 'running',
    platform,
  });
  onTestFinished(() => host.uninstall());
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      ...window.okDesktop,
      platform,
      editor: { notifyViewMenuStateChanged: notifyViewMenuStateChangedMock },
      shell: { showItemInFolder: showItemInFolderMock },
      onMenuAction: captureMenuAction,
      menu: {
        dispatch: (request: { kind: string; action?: MenuAction }) => {
          if (request.kind === 'menu-action' && request.action !== undefined) {
            menuActionCallback?.(request.action);
          }
          return Promise.resolve(request.kind === 'query' ? null : undefined);
        },
      },
    },
  });
  return host;
}

async function settledSyncState(host: DesktopCloudHost, render: () => void): Promise<void> {
  const settleAgentStatusReads = host.holdAgentStatusReads();
  render();
  await act(settleAgentStatusReads);
  await waitFor(() => expect(getCloudFolderState(DESKTOP_CLOUD_BRAIN_URL)).not.toBeUndefined());
  await waitFor(() => expect(menuActionCallback).not.toBeNull());
}

function actWhenCalled(
  mock: { mockImplementation(fn: () => void): unknown; mockReset(): unknown },
  act: () => void,
): () => void {
  mock.mockImplementation(act);
  return () => {
    mock.mockReset();
  };
}

const REVEAL_BEFORE_ACTING: ReadonlyArray<{
  action: string;
  observeAct: (act: () => void) => () => void;
}> = [
  { action: 'new-doc', observeAct: (act) => actWhenCalled(treeCalls.startCreating, act) },
  { action: 'new-folder', observeAct: (act) => actWhenCalled(treeCalls.startCreating, act) },
  { action: 'rename', observeAct: (act) => subscribeToFileTreeMenuActionRename(act) },
  { action: 'duplicate', observeAct: (act) => subscribeToFileTreeMenuActionDuplicate(act) },
  { action: 'move-to-trash', observeAct: (act) => subscribeToFileTreeMenuActionDelete(act) },
  { action: 'toggle-sidebar', observeAct: (act) => actWhenCalled(toggleSidebarMock, act) },
];

describe('FileSidebar menu-action runtime routing', () => {
  beforeEach(() => {
    menuActionCallback = null;
    workspace = workspaceStub;
    activeTarget = ACTIVE_TARGET;
    mergedConfig = DEFAULT_MERGED_CONFIG;
    brainLocalSynced = true;
    noAgentsInstalled = false;
    if (typeof localStorage !== 'undefined') localStorage.clear();
    reloadRegisteredAgentsFromStorage();
    for (const fn of [
      notifyViewMenuStateChangedMock,
      toggleSidebarMock,
      showItemInFolderMock,
      handoffDispatchMock,
      threadLaunchMock,
      openInstallUrlMock,
      toastInfoMock,
      toastErrorMock,
      brainLocalPatch,
      treeCalls.collapseAll,
      treeCalls.expandAll,
      treeCalls.startCreating,
    ]) {
      fn.mockClear();
    }
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(() => Promise.resolve()),
      },
    });
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: {
        platform: 'darwin',
        editor: {
          notifyViewMenuStateChanged: notifyViewMenuStateChangedMock,
        },
        shell: {
          showItemInFolder: showItemInFolderMock,
        },
        onMenuAction: (callback: (action: MenuAction) => void) => {
          menuActionCallback = callback;
          return () => {
            if (menuActionCallback === callback) menuActionCallback = null;
          };
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    __resetFileOpsCapabilityStoreForTests();
    __resetPaneVisibilityStoreForTests();
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: undefined,
    });
  });

  test.each(REVEAL_BEFORE_ACTING)(
    '$action shows a hidden editor before acting',
    async ({ action, observeAct }) => {
      const log: Array<PaneVisibilityRequest | 'act'> = [];
      paneVisibilityStore.subscribeRequests((request) => log.push(request));
      paneVisibilityStore.publish({
        editor: { open: false, onScreen: false },
        agents: null,
        terminal: null,
      });
      const stopObserving = observeAct(() => log.push('act'));
      onTestFinished(stopObserving);
      renderSidebar();
      await waitFor(() => expect(menuActionCallback).not.toBeNull());

      menuActionCallback?.(action as MenuAction);

      expect(log).toEqual([{ pane: 'editor', open: true }, 'act']);
    },
  );

  test('duplicate menu action emits the active target on the FileTree event bus', async () => {
    const received: ResolvedNavigationTarget[] = [];
    const unsubscribe = subscribeToFileTreeMenuActionDuplicate((target) => {
      received.push(target);
    });

    try {
      renderSidebar();
      await waitFor(() => expect(menuActionCallback).not.toBeNull());

      menuActionCallback?.('duplicate' as MenuAction);

      expect(received).toEqual([ACTIVE_TARGET]);
    } finally {
      unsubscribe();
    }
  });

  test('duplicate menu action hands an asset to the FileTree even on a server without document Duplicate', async () => {
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, duplicate: false }, true);
    const imageTarget = {
      kind: 'asset',
      target: 'images/logo.png',
      assetPath: 'images/logo.png',
      mediaKind: 'image',
    } satisfies ResolvedNavigationTarget;
    const received: ResolvedNavigationTarget[] = [];
    const unsubscribe = subscribeToFileTreeMenuActionDuplicate((target) => {
      received.push(target);
    });

    try {
      const rendered = renderSidebar();
      await waitFor(() => expect(menuActionCallback).not.toBeNull());
      menuActionCallback?.('duplicate' as MenuAction);
      expect(received).toEqual([]);

      activeTarget = imageTarget;
      rendered.rerender(sidebarForActiveTarget());
      await waitFor(() => expect(menuActionCallback).not.toBeNull());
      menuActionCallback?.('duplicate' as MenuAction);

      expect(received).toEqual([imageTarget]);
    } finally {
      unsubscribe();
    }
  });

  test('toggle-sidebar menu action invokes useSidebar().toggleSidebar()', async () => {
    renderSidebar();
    await waitFor(() => expect(menuActionCallback).not.toBeNull());

    menuActionCallback?.('toggle-sidebar' as MenuAction);

    expect(toggleSidebarMock).toHaveBeenCalledTimes(1);
  });

  test('create and tree-state actions route through the FileTree handle', async () => {
    renderSidebar();
    await waitFor(() => expect(menuActionCallback).not.toBeNull());

    menuActionCallback?.('new-doc' as MenuAction);
    menuActionCallback?.('new-folder' as MenuAction);
    menuActionCallback?.('expand-all-tree' as MenuAction);
    menuActionCallback?.('collapse-all-tree' as MenuAction);

    expect(treeCalls.startCreating).toHaveBeenCalledWith('file', 'notes');
    expect(treeCalls.startCreating).toHaveBeenCalledWith('folder', 'notes');
    expect(treeCalls.expandAll).toHaveBeenCalledTimes(1);
    expect(treeCalls.collapseAll).toHaveBeenCalledTimes(1);
  });

  test('rename and move-to-trash menu actions emit the active target on FileTree event buses', async () => {
    const renamed: ResolvedNavigationTarget[] = [];
    const deleted: ResolvedNavigationTarget[] = [];
    const unsubscribeRename = subscribeToFileTreeMenuActionRename((target) => renamed.push(target));
    const unsubscribeDelete = subscribeToFileTreeMenuActionDelete((target) => deleted.push(target));

    try {
      renderSidebar();
      await waitFor(() => expect(menuActionCallback).not.toBeNull());

      menuActionCallback?.('rename' as MenuAction);
      menuActionCallback?.('move-to-trash' as MenuAction);

      expect(renamed).toEqual([ACTIVE_TARGET]);
      expect(deleted).toEqual([ACTIVE_TARGET]);
    } finally {
      unsubscribeRename();
      unsubscribeDelete();
    }
  });

  test('rename and move-to-trash menu actions admit an asset by the asset grants and a document by the document grants', async () => {
    setFileOpsCapabilities(
      {
        ...DISK_FILE_OPS_CAPABILITIES,
        rename: false,
        delete: false,
        assetRename: true,
        assetDelete: true,
      },
      true,
    );
    const imageTarget = {
      kind: 'asset',
      target: 'images/logo.png',
      assetPath: 'images/logo.png',
      mediaKind: 'image',
    } satisfies ResolvedNavigationTarget;
    const renamed: ResolvedNavigationTarget[] = [];
    const deleted: ResolvedNavigationTarget[] = [];
    const unsubscribeRename = subscribeToFileTreeMenuActionRename((target) => renamed.push(target));
    const unsubscribeDelete = subscribeToFileTreeMenuActionDelete((target) => deleted.push(target));

    try {
      const rendered = renderSidebar();
      await waitFor(() => expect(menuActionCallback).not.toBeNull());
      menuActionCallback?.('rename' as MenuAction);
      menuActionCallback?.('move-to-trash' as MenuAction);
      expect(renamed).toEqual([]);
      expect(deleted).toEqual([]);

      activeTarget = imageTarget;
      rendered.rerender(sidebarForActiveTarget());
      await waitFor(() => expect(menuActionCallback).not.toBeNull());
      menuActionCallback?.('rename' as MenuAction);
      menuActionCallback?.('move-to-trash' as MenuAction);
      expect(renamed).toEqual([imageTarget]);
      expect(deleted).toEqual([imageTarget]);

      setFileOpsCapabilities(
        { ...DISK_FILE_OPS_CAPABILITIES, assetRename: false, assetDelete: false },
        true,
      );
      await waitFor(() => expect(menuActionCallback).not.toBeNull());
      menuActionCallback?.('rename' as MenuAction);
      menuActionCallback?.('move-to-trash' as MenuAction);
      expect(renamed).toEqual([imageTarget]);
      expect(deleted).toEqual([imageTarget]);
    } finally {
      unsubscribeRename();
      unsubscribeDelete();
    }
  });

  test('mutating menu actions quietly no-op on a revealed .openknowledge folder while create falls back to root', async () => {
    activeTarget = {
      kind: 'folder',
      target: 'notes/.openknowledge/templates',
      folderPath: 'notes/.openknowledge/templates',
    };
    const renamed: ResolvedNavigationTarget[] = [];
    const duplicated: ResolvedNavigationTarget[] = [];
    const deleted: ResolvedNavigationTarget[] = [];
    const unsubscribeRename = subscribeToFileTreeMenuActionRename((target) => renamed.push(target));
    const unsubscribeDuplicate = subscribeToFileTreeMenuActionDuplicate((target) =>
      duplicated.push(target),
    );
    const unsubscribeDelete = subscribeToFileTreeMenuActionDelete((target) => deleted.push(target));

    try {
      renderSidebar();
      await waitFor(() => expect(menuActionCallback).not.toBeNull());

      menuActionCallback?.('rename' as MenuAction);
      menuActionCallback?.('duplicate' as MenuAction);
      menuActionCallback?.('move-to-trash' as MenuAction);

      expect(renamed).toEqual([]);
      expect(duplicated).toEqual([]);
      expect(deleted).toEqual([]);

      menuActionCallback?.('new-doc' as MenuAction);
      expect(treeCalls.startCreating).toHaveBeenCalledWith('file', '');

      menuActionCallback?.('copy-relative-path' as MenuAction);
      await waitFor(() =>
        expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
          'notes/.openknowledge/templates',
        ),
      );
    } finally {
      unsubscribeRename();
      unsubscribeDuplicate();
      unsubscribeDelete();
    }
  });

  test('mutating menu actions no-op on an opened .openknowledge asset but stay live for other assets', async () => {
    activeTarget = {
      kind: 'asset',
      target: '.openknowledge/raw-probe.md',
      assetPath: '.openknowledge/raw-probe.md',
      mediaKind: null,
    };
    const renamed: ResolvedNavigationTarget[] = [];
    const deleted: ResolvedNavigationTarget[] = [];
    const unsubscribeRename = subscribeToFileTreeMenuActionRename((target) => renamed.push(target));
    const unsubscribeDelete = subscribeToFileTreeMenuActionDelete((target) => deleted.push(target));

    try {
      const rendered = renderSidebar();
      await waitFor(() => expect(menuActionCallback).not.toBeNull());

      menuActionCallback?.('rename' as MenuAction);
      menuActionCallback?.('move-to-trash' as MenuAction);

      expect(renamed).toEqual([]);
      expect(deleted).toEqual([]);

      const imageTarget = {
        kind: 'asset',
        target: 'images/logo.png',
        assetPath: 'images/logo.png',
        mediaKind: 'image',
      } satisfies ResolvedNavigationTarget;
      activeTarget = imageTarget;
      rendered.rerender(sidebarForActiveTarget());
      await waitFor(() => expect(menuActionCallback).not.toBeNull());

      menuActionCallback?.('rename' as MenuAction);

      expect(renamed).toEqual([imageTarget]);
    } finally {
      unsubscribeRename();
      unsubscribeDelete();
    }
  });

  test('send-to-ai prefers an enabled in-app agent over an installed external app', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    renderSidebar();
    await waitFor(() => expect(menuActionCallback).not.toBeNull());

    menuActionCallback?.('send-to-ai' as MenuAction);

    expect(threadLaunchMock).toHaveBeenCalledWith(
      expect.objectContaining({ docPath: 'notes/source.md' }),
      { agent: { source: 'registry', id: 'claude-acp' } },
    );
    expect(handoffDispatchMock).not.toHaveBeenCalled();
  });

  test('send-to-ai still honors an explicit saved external-app choice', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    saveStickyAgent('codex');
    renderSidebar();
    await waitFor(() => expect(menuActionCallback).not.toBeNull());

    menuActionCallback?.('send-to-ai' as MenuAction);

    expect(handoffDispatchMock).toHaveBeenCalledWith(
      'codex',
      expect.objectContaining({ docPath: 'notes/source.md' }),
      expect.objectContaining({ installState: expect.objectContaining({ installed: true }) }),
    );
    expect(threadLaunchMock).not.toHaveBeenCalled();
  });

  test('send-to-ai sends an uninstalled saved external app to its installer and says so', async () => {
    saveStickyAgent('claude-code');
    renderSidebar();
    await waitFor(() => expect(menuActionCallback).not.toBeNull());

    menuActionCallback?.('send-to-ai' as MenuAction);

    expect(openInstallUrlMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'claude-code' }));
    expect(handoffDispatchMock).not.toHaveBeenCalled();
    expect(threadLaunchMock).not.toHaveBeenCalled();
    expect(toastInfoMock).toHaveBeenCalledTimes(1);
    expect(String(toastInfoMock.mock.calls[0]?.[0].title)).toContain("isn't installed yet");
  });

  test('send-to-ai reports when no route is available at all', async () => {
    noAgentsInstalled = true;
    renderSidebar();
    await waitFor(() => expect(menuActionCallback).not.toBeNull());

    menuActionCallback?.('send-to-ai' as MenuAction);

    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(handoffDispatchMock).not.toHaveBeenCalled();
    expect(threadLaunchMock).not.toHaveBeenCalled();
    expect(openInstallUrlMock).not.toHaveBeenCalled();
  });

  test.each([
    {
      label: 'a document',
      target: ACTIVE_TARGET,
      item: { kind: 'document', documentPath: 'notes/source' },
    },
    {
      label: 'a folder index note',
      target: {
        kind: 'folder-index',
        target: 'notes',
        folderPath: 'notes',
        documentPath: 'notes/index',
        noteKind: 'canonical-index',
      },
      item: { kind: 'document', documentPath: 'notes/index' },
    },
    {
      label: 'a folder',
      target: { kind: 'folder', target: 'notes/drafts', folderPath: 'notes/drafts' },
      item: { kind: 'folder', relPath: 'notes/drafts' },
    },
    {
      label: 'an asset',
      target: {
        kind: 'asset',
        target: 'images/logo.png',
        assetPath: 'images/logo.png',
        mediaKind: 'image',
      },
      item: { kind: 'asset', relPath: 'images/logo.png' },
    },
    { label: 'nothing active', target: null, item: { kind: 'root' } },
    {
      label: 'a document too large to open, as local windows reveal the project root for it,',
      target: {
        kind: 'large-file',
        target: 'notes/huge',
        documentPath: 'notes/huge',
        size: 20_000_000,
        limit: 10_000_000,
      },
      item: { kind: 'root' },
    },
  ] satisfies ReadonlyArray<{
    label: string;
    target: ResolvedNavigationTarget | null;
    item: unknown;
  }>)(
    'reveal-in-finder in a synced and running cloud window reveals $label by its cloud identity',
    async ({ target, item }) => {
      activeTarget = target;
      const host = installSyncedCloudWindow();
      renderSidebar();
      await waitFor(() => expect(syncedFolderActive()).toBe(true));
      await waitFor(() => expect(menuActionCallback).not.toBeNull());

      act(() => menuActionCallback?.('reveal-in-finder' as MenuAction));

      await waitFor(() => expect(host.syncedReveals).toEqual([item]));
      expect(showItemInFolderMock).not.toHaveBeenCalled();
    },
  );

  test('reveal-in-finder for an item the sync agent has not put on disk shows the short message', async () => {
    const host = installSyncedCloudWindow();
    host.answerSyncedReveal({ ok: false, reason: 'not-in-folder' });
    renderSidebar();
    await waitFor(() => expect(syncedFolderActive()).toBe(true));
    await waitFor(() => expect(menuActionCallback).not.toBeNull());

    act(() => menuActionCallback?.('reveal-in-finder' as MenuAction));

    await waitFor(() =>
      expect(toastInfoMock.mock.calls.map(([{ title }]) => title)).toEqual([
        "This item isn't on this computer yet",
      ]),
    );
    expect(showItemInFolderMock).not.toHaveBeenCalled();
  });

  test.each([{ label: 'folder sync is off', bound: false, agent: 'running' }] as const)(
    'reveal-in-finder in a cloud window does nothing while $label',
    async ({ bound, agent }) => {
      const host = installSyncedCloudWindow({ bound, agent });
      await settledSyncState(host, renderSidebar);

      act(() => menuActionCallback?.('reveal-in-finder' as MenuAction));
      expect(host.syncedReveals).toEqual([]);
      expect(showItemInFolderMock).not.toHaveBeenCalled();

      act(() => {
        host.setBound(true);
        host.setAgent('running');
      });
      await waitFor(() => expect(syncedFolderActive()).toBe(true));
      act(() => menuActionCallback?.('reveal-in-finder' as MenuAction));
      await waitFor(() =>
        expect(host.syncedReveals).toEqual([{ kind: 'document', documentPath: 'notes/source' }]),
      );
    },
  );

  test.each([
    { platform: 'win32', label: 'Reveal in File Explorer' },
    { platform: 'linux', label: 'Open containing folder' },
  ] as const)(
    'the $platform in-window File menu reads "$label" and reveals the active document\'s synced copy',
    async ({ platform, label }) => {
      const user = userEvent.setup();
      const host = installSyncedCloudWindow({ platform });
      render(
        <>
          <AppMenubar />
          <BrainWindowSidebar />
        </>,
        { wrapper: SidebarLocale },
      );
      await waitFor(() => expect(syncedFolderActive()).toBe(true));

      await user.click(screen.getByRole('menuitem', { name: 'File' }));
      await user.click(await screen.findByRole('menuitem', { name: label }));

      await waitFor(() =>
        expect(host.syncedReveals).toEqual([{ kind: 'document', documentPath: 'notes/source' }]),
      );
      expect(showItemInFolderMock).not.toHaveBeenCalled();
    },
  );
});
