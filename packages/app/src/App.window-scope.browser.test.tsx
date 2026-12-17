import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useSyncExternalStore } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { AppHeaderHostContext } from '@/components/app-header-host';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { i18n } from '@/lib/i18n';
import { __resetLocalMenuActionBusForTests } from '@/lib/local-menu-action-bus';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';

type DocTarget = { kind: 'doc'; target: string; documentPath: string };

let tabSessionLoaded = true;
const tabSessionListeners = new Set<() => void>();

function setTabSessionLoaded(loaded: boolean): void {
  tabSessionLoaded = loaded;
  for (const listener of tabSessionListeners) listener();
}

function subscribeTabSession(listener: () => void): () => void {
  tabSessionListeners.add(listener);
  return () => {
    tabSessionListeners.delete(listener);
  };
}
let collabUrl: string | null | undefined;
let keepaliveUrls: Array<string | null | undefined> = [];
let backgroundThrottleReporterMounted = false;
let staleTabReloadPromptMounted = false;
const openTargetTransitionMock = vi.fn((_target: DocTarget, _options: unknown) => {});
const clearTargetMock = vi.fn(() => {});
const resolveNavigationTargetMock = vi.fn(
  (documentPath: string): DocTarget => ({ kind: 'doc', target: documentPath, documentPath }),
);

vi.doMock('@/lib/perf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/perf')>();
  return {
    ...actual,
    mark: () => {},
    ProfilerBoundary: ({ children }: { children: ReactNode }) => children,
  };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    DocumentProvider: ({ children }: { children: ReactNode }) => children,
    useDocumentContext: () => ({
      tabSessionLoaded: useSyncExternalStore(subscribeTabSession, () => tabSessionLoaded),
      collabUrl,
      activePath: null,
      activeProvider: null,
      systemProvider: null,
      activeNewTabId: null,
      activeTabId: null,
      activeTarget: null,
      clearTarget: clearTargetMock,
      promoteAllPreviewTabs: () => {},
      syncOpenTabsWithKnownTargets: () => {},
      openTabs: [],
      hasCommittedTab: () => false,
      closeDocument: () => {},
    }),
    useDocumentTransition: () => ({ openTargetTransition: openTargetTransitionMock }),
  };
});
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();

  const list = () =>
    pageListDouble({
      pages: new Set(['reports/index', '.editorconfig']),
      pageExtensions: new Map([['.editorconfig', '']]),
      folderPaths: new Set(['reports']),
    });
  return {
    ...actual,
    PageListProvider: ({ children }: { children: ReactNode }) => children,
    usePageList: list,
    useOptionalPageList: list,
  };
});
vi.doMock('@/components/navigation-targets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/navigation-targets')>();
  return {
    ...actual,
    resolveNavigationTarget: (documentPath: string) => resolveNavigationTargetMock(documentPath),
    downgradeFolderIndexForHashNav: (target: DocTarget) => target,
    withLargeFileOpenGuard: (target: DocTarget) => target,
  };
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
  return {
    ...actual,
    useServerKeepalive: (url: string | null | undefined) => {
      keepaliveUrls.push(url);
    },
  };
});
vi.doMock('@/components/ConnectingBanner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ConnectingBanner')>();
  return {
    ...actual,
    ConnectingBanner: () => <div data-testid="connecting-banner" />,
  };
});
vi.doMock('@/components/SystemDocSubscriber', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/SystemDocSubscriber')>();
  return {
    ...actual,
    SystemDocSubscriber: () => <div data-testid="system-doc-subscriber" />,
  };
});
vi.doMock('@/editor/EditorLifecycleFlush', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/EditorLifecycleFlush')>();
  return {
    ...actual,
    EditorLifecycleFlush: () => null,
  };
});
vi.doMock('@/editor/BackgroundThrottleReporter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/BackgroundThrottleReporter')>();
  return {
    ...actual,
    BackgroundThrottleReporter: () => {
      backgroundThrottleReporterMounted = true;
      return null;
    },
  };
});
vi.doMock('@/editor/StaleTabReloadPrompt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/StaleTabReloadPrompt')>();
  return {
    ...actual,
    StaleTabReloadPrompt: () => {
      staleTabReloadPromptMounted = true;
      return null;
    },
  };
});

vi.doMock('@/components/CommandPalette', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/CommandPalette')>();
  return {
    ...actual,
    CommandPalette: ({ open }: { open: boolean }) => (
      <div data-testid="command-palette" data-open={String(open)} />
    ),
  };
});
vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/NewItemDialog')>();
  return {
    ...actual,
    NewItemDialog: () => null,
  };
});
vi.doMock('@/components/FileSidebar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/FileSidebar')>();
  return {
    ...actual,
    FileSidebar: () => <div data-testid="file-sidebar">Sidebar</div>,
  };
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
        <div data-testid="editor-file-list-slot" ref={setSlot} />
      </div>
    );
  }
  return { ...actual, EditorPane };
});

const { App } = await import('./App');

const BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');
const LOCAL_SERVER = 'http://127.0.0.1:4321';

function AppProviders({ children }: { children: ReactNode }) {
  return (
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>{children}</TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>
  );
}

function openDesktopWindow(windowKind: 'main' | 'note'): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      windowKind,
      config: { ptyAvailable: true },
      editor: {
        notifyActiveTargetChanged: () => {},
        notifyServerCapabilitiesChanged: () => {},
      },
      state: { query: () => Promise.resolve({}) },
      cloud: { convertStatus: () => Promise.resolve(null) },
    },
  });
}

function showLocalBrain(): void {
  if (BRAIN_ID === undefined) return;
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: LOCAL_SERVER,
    name: 'ok-project',
    folder: '/tmp/ok-project',
  });
}

function openLocalBrainWindow(): void {
  openDesktopWindow('main');
  showLocalBrain();
}

function openNoteWindow(): void {
  openDesktopWindow('note');
  showLocalBrain();
}

function renderApp() {
  return render(<App />, { wrapper: AppProviders });
}

function appMain(): HTMLElement {
  const main = document.querySelector<HTMLElement>('[data-app-main]');
  if (main == null) throw new Error('the app content wrapper is missing');
  return main;
}

describe('framed Cloud brain height', () => {
  let css: string;

  beforeAll(async () => {
    css = await commands.buildAppStylesheet();
  });

  test.for([402, 1024])('fills a shorter frame at %ipx', async (width, context) => {
    const { onTestFinished, signal } = context;
    const resized = page.viewport(width, 784);
    onTestFinished(() => resized);
    await resized;
    signal.throwIfAborted();

    const stylesheet = document.createElement('style');
    stylesheet.textContent = css;
    onTestFinished(() => stylesheet.remove());
    document.head.append(stylesheet);

    render(
      <AppHeaderHostContext
        value={{
          brainName: null,
          slots: null,
          onAccountSignOutChange: () => {},
          actions: null,
          joinAction: null,
          actionsUnread: 0,
          claimActions: () => () => {},
        }}
      >
        <App />
      </AppHeaderHostContext>,
      { wrapper: AppProviders },
    );
    const brain = appMain();
    const frame = brain.parentElement;
    if (frame === null) throw new Error('The project content has no frame');
    frame.style.height = '641px';
    frame.style.minHeight = '0';

    expect(window.innerWidth).toBe(width);
    expect(window.innerHeight).toBe(784);
    expect(frame.getBoundingClientRect().height).toBe(641);
    expect(brain.getBoundingClientRect().bottom).toBe(frame.getBoundingClientRect().bottom);
  });
});

beforeEach(async () => {
  await page.viewport(1280, 800);
  window.history.replaceState(null, '', '/');
  tabSessionLoaded = true;
  collabUrl = undefined;
  keepaliveUrls = [];
  backgroundThrottleReporterMounted = false;
  staleTabReloadPromptMounted = false;
  openTargetTransitionMock.mockClear();
  clearTargetMock.mockClear();
  resolveNavigationTargetMock.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 204 })),
  );
});

afterEach(() => {
  queryClient.clear();
  cleanup();
  __resetLocalMenuActionBusForTests();
  Reflect.deleteProperty(window, 'okDesktop');
  switchBrainScope({ brainPath: null });
  setBrainRuntime(false);
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('note window chrome reduction', () => {
  test('drops the sidebar, the palette, and agent-driven navigation', async () => {
    openNoteWindow();
    renderApp();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', code: 'KeyP', metaKey: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', code: 'KeyP', ctrlKey: true }));
    });
    await act(async () => {
      await import('@/components/CommandPalette');
    });

    expect(screen.getByTestId('editor-pane')).not.toBeNull();
    expect(screen.queryByTestId('file-sidebar')).toBeNull();
    expect(screen.queryByTestId('command-palette')).toBeNull();
    expect(screen.queryByTestId('system-doc-subscriber')).toBeNull();
    expect(appMain().getBoundingClientRect().height).toBe(window.innerHeight);
  });

  test('an ordinary editor window shows its sidebar inside the editor pane', () => {
    openLocalBrainWindow();
    renderApp();

    expect(
      screen.getByTestId('editor-file-list-slot').contains(screen.getByTestId('file-sidebar')),
    ).toBe(true);
    expect(screen.getByTestId('system-doc-subscriber')).not.toBeNull();
    expect(screen.getByTestId('editor-pane')).not.toBeNull();
    const header = screen.getByRole('banner');
    expect(appMain().getBoundingClientRect().height).toBe(
      window.innerHeight - header.getBoundingClientRect().height,
    );
  });
});

test('defers hash navigation until the persisted tab session has restored', async () => {
  setTabSessionLoaded(false);
  window.history.replaceState(null, '', '/#/.editorconfig');
  openLocalBrainWindow();
  renderApp();

  await Promise.resolve();
  expect(resolveNavigationTargetMock).not.toHaveBeenCalled();
  expect(openTargetTransitionMock).not.toHaveBeenCalled();

  act(() => setTabSessionLoaded(true));

  await waitFor(() => {
    expect(openTargetTransitionMock).toHaveBeenCalledWith(
      { kind: 'doc', target: '.editorconfig', documentPath: '.editorconfig' },
      {
        deliberate: false,
        disposition: 'permanent',
        consumeActiveNewTab: true,
        preserveActiveTarget: true,
      },
    );
  });
});

test('a web page also leaves an empty address alone until the persisted tab session has restored', async () => {
  setTabSessionLoaded(false);
  renderApp();

  await Promise.resolve();
  expect(clearTargetMock).not.toHaveBeenCalled();
  expect(openTargetTransitionMock).not.toHaveBeenCalled();

  act(() => setTabSessionLoaded(true));

  await waitFor(() => expect(clearTargetMock).toHaveBeenCalledOnce());
});

test('a note window keeps the drag strip with fixed 8px chrome geometry', () => {
  openNoteWindow();
  renderApp();

  const strip = screen.getByTestId('editor-window-chrome-drag-strip');
  expect(strip.getAttribute('aria-hidden')).toBe('true');
  expect(strip.getAttribute('data-electron-drag')).toBe('');
  const box = strip.getBoundingClientRect();
  expect({ top: box.top, left: box.left, width: box.width, height: box.height }).toEqual({
    top: 0,
    left: 0,
    width: window.innerWidth,
    height: 8,
  });
  const style = getComputedStyle(strip);
  expect(style.position).toBe('fixed');
  expect(style.pointerEvents).toBe('none');
  expect(style.getPropertyValue('-webkit-app-region')).toBe('drag');
});

describe('local server reporters', () => {
  test('a local folder window on the store-backed host keeps its server alive and reports throttling and stale tabs', () => {
    setBrainRuntime(true);
    collabUrl = 'ws://127.0.0.1:4321/collab';
    openLocalBrainWindow();
    renderApp();

    expect(keepaliveUrls).toContain('ws://127.0.0.1:4321/collab');
    expect(backgroundThrottleReporterMounted).toBe(true);
    expect(staleTabReloadPromptMounted).toBe(true);
  });

  test('a Cloud brain window opens no keepalive and mounts neither local server reporter', () => {
    setBrainRuntime(true);
    collabUrl = 'wss://cloud.example/collab';
    openDesktopWindow('main');
    const server = parseCloudServer('https://cloud.example');
    const brainId = parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4');
    if (server === undefined || brainId === undefined)
      throw new Error('a fixture value was refused');
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server, accountId: 'account-a' },
        workspaceId: 'workspace',
        brainId,
      },
      name: 'Cloud brain',
    });
    renderApp();

    expect(screen.getByTestId('editor-pane')).not.toBeNull();
    expect(keepaliveUrls).toContain(null);
    expect(keepaliveUrls.every((url) => url === null)).toBe(true);
    expect(backgroundThrottleReporterMounted).toBe(false);
    expect(staleTabReloadPromptMounted).toBe(false);
  });
});

describe('application header placement', () => {
  test('a note window has no application header and no header height to subtract', () => {
    openNoteWindow();
    renderApp();

    expect(screen.getByTestId('editor-pane')).not.toBeNull();
    expect(screen.queryByRole('banner')).toBeNull();
    const shellRoot = document.querySelector<HTMLElement>('[data-app-shell]');
    expect(shellRoot?.style.getPropertyValue('--ok-app-header-height')).toBe('');
    expect(appMain().getBoundingClientRect().height).toBe(window.innerHeight);
  });
});

describe('connection banners', () => {
  test('an ordinary editor window leaves update required to its sync dot, with no banner', () => {
    openLocalBrainWindow();
    renderApp();

    expect(screen.getByTestId('editor-pane')).not.toBeNull();
    expect(screen.getByRole('banner')).not.toBeNull();
    expect(screen.queryByTestId('connecting-banner')).toBeNull();
  });

  test('a note window, which has no sync dot, keeps the banner that says an update is required', () => {
    openNoteWindow();
    renderApp();

    expect(screen.getByTestId('editor-pane')).not.toBeNull();
    expect(screen.queryByRole('banner')).toBeNull();
    expect(screen.getByTestId('connecting-banner')).not.toBeNull();
  });
});
