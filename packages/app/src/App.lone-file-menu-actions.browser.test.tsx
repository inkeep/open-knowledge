import { loneFileDigest } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { installShellClients } from '@/cloud-web/shell-data';
import { subscribeToTerminalLaunchRequests } from '@/components/handoff/terminal-launch-events';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices as shownToasts } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

type DocTarget = { kind: 'doc'; target: string; documentPath: string };

const activeTarget: DocTarget = { kind: 'doc', target: 'todo.md', documentPath: 'todo.md' };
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
    usePageList: () => pageListDouble({ pages: new Set(['todo.md']) }),
    useOptionalPageList: () => pageListDouble({ pages: new Set(['todo.md']) }),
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

vi.doMock('@/lib/api-config', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    fetchApiConfig: () =>
      Promise.resolve({
        status: 'ok' as const,
        config: { collabUrl: null, previewUrl: null, port: 0, singleFile: true },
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
    useSingleFileMode: () => true,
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
const { emitLocalMenuAction, __resetLocalMenuActionBusForTests } = await import(
  '@/lib/local-menu-action-bus'
);

const FOLDER = '/Users/me/notes';
const LONE_FILE_SERVER = 'http://127.0.0.1:4310';
const LONE_FILE_PATH = `${FOLDER}/todo.md`;
const LONE_FILE_DIGEST = await loneFileDigest(LONE_FILE_PATH);
const showItemInFolder = vi.fn(async (_path: string) => {});
const writeText = vi.fn(async (_text: string) => {});

function inertMember(): unknown {
  return new Proxy(() => {}, {
    get: (_target, prop) =>
      typeof prop === 'symbol' || prop === 'then' ? undefined : inertMember(),
    apply: () => inertCallResult(),
  });
}

function inertCallResult(): unknown {
  const settled = Promise.resolve(inertMember());
  return new Proxy(() => {}, {
    get: (_target, prop) => {
      if (typeof prop === 'symbol') return undefined;
      if (prop === 'then' || prop === 'catch' || prop === 'finally')
        return settled[prop].bind(settled);
      return inertMember();
    },
    apply: () => inertCallResult(),
  });
}

function inertBridge(overrides: Record<string, unknown>): unknown {
  return new Proxy(overrides, {
    get: (target, prop) => {
      if (typeof prop === 'symbol') return undefined;
      if (prop in target) {
        const value = target[prop];
        return typeof value === 'object' &&
          value !== null &&
          !Array.isArray(value) &&
          prop !== 'config'
          ? inertBridge(value as Record<string, unknown>)
          : value;
      }
      return prop === 'then' ? undefined : inertMember();
    },
  });
}

function installDesktopBridge({ ptyAvailable }: { ptyAvailable: boolean }): void {
  (window as unknown as { okDesktop?: unknown }).okDesktop = inertBridge({
    platform: 'darwin',
    instanceLabel: null,
    appVersion: '9.9.9-test',
    windowKind: 'lone-file',
    config: { ptyAvailable },
    cliCommandName: null,
    shell: { showItemInFolder },
    clipboard: { writeText },
    terminal: { cliInstalledMap: async () => ({ claude: true }) },
  });
}

async function renderLoneFileApp(): Promise<void> {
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

beforeAll(() => {
  installShellClients();
});

beforeEach(() => {
  openTargetTransitionMock.mockClear();
  showItemInFolder.mockClear();
  writeText.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 204 })),
  );
  installDesktopBridge({ ptyAvailable: false });
  enterLoneFile(
    {
      origin: LONE_FILE_SERVER,
      documentName: 'todo.md',
      fileName: 'todo.md',
      path: LONE_FILE_PATH,
    },
    LONE_FILE_DIGEST,
  );
  window.history.replaceState(null, '', `${window.location.pathname}#/todo.md`);
  setBrainRuntime(true);
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  queryClient.clear();
  __resetLocalMenuActionBusForTests();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
  setBrainRuntime(false);
  switchBrainScope({ brainPath: null });
  (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
  window.history.replaceState(null, '', window.location.pathname);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('File menu commands in a lone-file window', () => {
  test('Reveal shows the open file in its folder', async () => {
    await renderLoneFileApp();

    emitLocalMenuAction('reveal-in-finder');

    await waitFor(() => expect(showItemInFolder).toHaveBeenCalledWith(`${FOLDER}/todo.md`));
  });

  test('Copy Full Path copies the open file’s path', async () => {
    await renderLoneFileApp();

    emitLocalMenuAction('copy-full-path');

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${FOLDER}/todo.md`));
  });

  test('Copy Relative Path copies the file’s name within its folder', async () => {
    await renderLoneFileApp();

    emitLocalMenuAction('copy-relative-path');

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('todo.md'));
  });

  test('Open with AI with no agent installed says so', async () => {
    await renderLoneFileApp();

    emitLocalMenuAction('send-to-ai');

    await waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'error', title: 'No AI agents installed', description: null },
      ]),
    );
  });

  test('Open with AI with only in-app agents says they do not work in a lone-file window', async () => {
    registerAgent({ source: 'registry', id: 'gemini', name: 'Gemini', supported: true });
    await renderLoneFileApp();

    emitLocalMenuAction('send-to-ai');

    await waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title: 'Agents in the app don’t work with a single file',
          description: null,
        },
      ]),
    );
  });

  test('Open with AI starts an installed terminal agent when the window has a terminal', async () => {
    installDesktopBridge({ ptyAvailable: true });
    const launches: string[] = [];
    const unsubscribe = subscribeToTerminalLaunchRequests((request) => {
      if (request.kind === 'cli') launches.push(request.cli);
    });
    try {
      await renderLoneFileApp();

      emitLocalMenuAction('send-to-ai');

      await waitFor(() => expect(launches).toEqual(['claude']));
      expect(shownToasts()).toEqual([]);
    } finally {
      unsubscribe();
    }
  });
});
