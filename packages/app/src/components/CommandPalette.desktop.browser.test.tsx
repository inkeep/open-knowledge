import type {
  BackgroundHostStatus,
  CloudFolderState,
  CloudFolderStateEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  brainKey,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { RecentBrainEntry } from '@inkeep/openknowledge-core/shell-bridge';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices, waitForToastRemovals } from '@/components/ui/base-toast.test-helper';
import { _resetAppliedWindowView, noteAppliedReport } from '@/lib/applied-window-report';
import { resetBrainApiReportsForTests } from '@/lib/brain-api-support';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { _resetCloudFolderState, getCloudFolderState } from '@/lib/cloud-folder-state';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  restartDisruptionWarning,
  restartFailureMessage,
} from '@/lib/install-server-drift-listener';
import {
  __resetLocalMenuActionBusForTests,
  subscribeLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { OK_MENU_ACTIONS } from '@/lib/ok-menu-actions.test-helper';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { _resetSyncedFolder } from '@/lib/synced-folder';
import { toast } from '@/lib/toast';
import { __resetViewMenuStateForTests, setViewMenuState } from '@/lib/view-menu-state-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const BRAIN_SERVER = 'http://127.0.0.1:4555';
const CLOUD_SERVER = 'https://cloud.example';
const CURRENT_FOLDER = '/projects/current';
const PLACEHOLDER = 'Search files, folders, or commands';
const OUTDATED_RESTART_LABEL = "Restart with this app's version";
const OUTDATED_HINT =
  "This brain's server is older than this app, so search only matches file names, paths, and folders. Restart the server to search page contents.";

let pages = new Set<string>();
let refreshInstallStatesCalls = 0;

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () => pageListDouble({ pages }),
  };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useOpenBlobRunner: () => null,
    useDocumentContext: () => ({
      activePath: 'docs/active',
      activeTarget: { kind: 'doc', documentPath: 'docs/active' },
    }),
  };
});

const installedAgents = {
  states: {
    codex: { installed: false },
    'claude-code': { installed: false },
    cursor: { installed: false },
  },
  detects: true,
  refresh: async () => {
    refreshInstallStatesCalls += 1;
  },
};
vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => installedAgents,
  };
});

const handoffDispatch = { dispatch: async () => {} };
vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => handoffDispatch,
  };
});

vi.doMock('@/components/command-palette-tag-search', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/command-palette-tag-search')>();
  return {
    ...actual,
    parseTagPaletteQuery: () => ({ kind: 'normal' }),
    fetchTagsList: async () => [],
    fetchDocsForTag: async () => [],
  };
});

vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/NewItemDialog')>();
  return {
    ...actual,
    NewItemDialog: () => null,
  };
});
vi.doMock('@/components/CreateBrainDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/CreateBrainDialog')>();
  return {
    ...actual,
    CreateBrainDialog: () => null,
  };
});
vi.doMock('@/components/ReportBugDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ReportBugDialog')>();
  return {
    ...actual,
    ReportBugDialog: () => null,
  };
});
vi.doMock('@/components/FeedbackFormDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/FeedbackFormDialog')>();
  return {
    ...actual,
    FeedbackFormDialog: () => null,
  };
});

const { CommandPalette } = await import('./CommandPalette');

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const RECENT_BRAIN_IDS: Readonly<Record<string, string>> = {
  '/projects/alpha': '6fa459ea-ee8a-4ca4-894e-db77e160355e',
  '/archive/proj-7': '7c9e6679-7425-40de-944b-e07fc1f90ae7',
  '/projects/subalpha': '9b2c4a1e-3f5d-4e6a-8b7c-1d2e3f4a5b6c',
  '/archive/x': '0f8fad5b-d9cb-469f-a165-70867728950e',
};

function recentBrainOf(folder: string) {
  const id = folder === CURRENT_FOLDER ? BRAIN_ID : RECENT_BRAIN_IDS[folder];
  return { host: 'device', brainId: issued(parseDeviceBrainId(id ?? '')) } as const;
}

function recent(name: string, folder: string): RecentBrainEntry {
  return { brain: recentBrainOf(folder), name, folder };
}

function recentRow(folder: string): string {
  return `command-palette-recent-${brainKey(recentBrainOf(folder))}`;
}

function setDesktopWindow(okDesktop: unknown): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: okDesktop,
  });
}

function installDesktopClients(): void {
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer(CLOUD_SERVER)),
      ...createLocalEndpointStandIn().inputs,
      fetch: (url, init) => fetch(url, init),
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
}

function isBrainSearch(input: RequestInfo | URL): boolean {
  const url = input instanceof Request ? input.url : String(input);
  return url.endsWith(`/v1/brains/${BRAIN_ID}/search`);
}

function emptyAnswer(): Response {
  return Response.json({ items: [], skills: [], truncated: false });
}

function shellPage(): Response {
  return new Response('<!doctype html><div id="root"></div>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  });
}

function answerSearches(answer: (input: RequestInfo | URL) => Promise<Response> | Response): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      isBrainSearch(input) ? answer(input) : emptyAnswer(),
    ),
  );
}

type RestartOutcome = { ok: true } | { ok: false; reason: 'other' };

function showLocalBrainWindow({
  windowKind = 'main',
  recents = [
    recent('Current', CURRENT_FOLDER),
    recent('Alpha', '/projects/alpha'),
    recent('Omega', '/archive/proj-7'),
  ],
  restartOutcome = { ok: true },
}: {
  windowKind?: 'main' | 'lone-file';
  recents?: ReturnType<typeof recent>[];
  restartOutcome?: RestartOutcome;
} = {}) {
  installDesktopClients();
  enterListedBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
    server: BRAIN_SERVER,
    name: 'Current',
    folder: CURRENT_FOLDER,
  });
  const bridge = {
    platform: 'darwin',
    windowKind,
    config: {
      projectPath: CURRENT_FOLDER,
      ptyAvailable: true,
      capabilities: { localFs: true },
    },
    terminal: {},
    project: { openFile: vi.fn(async () => {}) },
    landing: {
      recentBrains: vi.fn(async () => recents),
      land: vi.fn(async () => {}),
      forgetRecent: vi.fn(async () => {}),
    },
    localBrains: {
      openFolder: vi.fn(async () => ({ kind: 'dismissed' }) as const),
      onOpenEvent: vi.fn(() => () => {}),
      leave: vi.fn(async () => {}),
    },
    menu: { dispatch: vi.fn(async () => undefined) },
    update: { checkNow: vi.fn(async () => {}) },
    mcpWiring: { reconfigure: vi.fn(async () => true) },
    spellcheck: { toggle: vi.fn(async () => true) },
    shell: { openExternal: vi.fn(async () => {}), detectProtocol: async () => false },
    restartServer: vi.fn(async (): Promise<RestartOutcome> => restartOutcome),
  };
  setDesktopWindow(bridge);
  return bridge;
}

function boundFolderState(brainUrl: string): CloudFolderState {
  return {
    projectUrl: brainUrl,
    folder: '/Users/someone/Knowledge',
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 0,
  };
}

function showCloudBrainWindow({ bound }: { bound: boolean }) {
  _resetSyncedFolder();
  _resetCloudFolderState();
  onTestFinished(() => {
    _resetSyncedFolder();
    _resetCloudFolderState();
    _resetAppliedWindowView();
  });
  const brainId = issued(parseCloudBrainId(BRAIN_ID));
  const brainUrl = `${CLOUD_SERVER}/brains/${brainId}`;
  const shown = {
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: 'a-1' },
      workspaceId: 'w-1',
      brainId,
    },
    name: 'Cloud brain',
  } as const;
  enterBrain(shown);
  let folderBound = bound;
  let agent: BackgroundHostStatus = 'running';
  const folderListeners = new Set<(event: CloudFolderStateEvent) => void>();
  const agentListeners = new Set<(status: BackgroundHostStatus) => void>();
  const bridge = {
    platform: 'darwin',
    windowKind: 'main',
    config: { ptyAvailable: false, capabilities: { localFs: false } },
    shell: { openExternal: vi.fn(async () => {}) },
    cloud: {
      getFolderState: async (input: { projectUrl: string }) =>
        folderBound && input.projectUrl === brainUrl ? boundFolderState(brainUrl) : null,
      onFolderState: (listener: (event: CloudFolderStateEvent) => void) => {
        folderListeners.add(listener);
        return () => {
          folderListeners.delete(listener);
        };
      },
      backgroundHost: {
        status: async () => agent,
        onStatus: (listener: (status: BackgroundHostStatus) => void) => {
          agentListeners.add(listener);
          return () => {
            agentListeners.delete(listener);
          };
        },
      },
    },
  };
  setDesktopWindow(bridge);
  noteAppliedReport({ kind: 'brain', ...shown });
  return {
    bridge,
    projectUrl: brainUrl,
    setBound(next: boolean) {
      folderBound = next;
      for (const listener of folderListeners)
        listener({ projectUrl: brainUrl, state: next ? boundFolderState(brainUrl) : null });
    },
    setAgent(next: BackgroundHostStatus) {
      agent = next;
      for (const listener of agentListeners) listener(next);
    },
  };
}

function renderPalette(bridge: unknown, { loneFile = false }: { loneFile?: boolean } = {}) {
  const onOpenChange = vi.fn((_open: boolean) => {});
  const palette = <CommandPalette bridge={bridge as never} open onOpenChange={onOpenChange} />;
  const view = renderWithI18n(
    <>
      {loneFile ? <SingleFileModeProvider>{palette}</SingleFileModeProvider> : palette}
      <BaseToaster />
    </>,
  );
  return { onOpenChange, view };
}

async function setQuery(value: string): Promise<void> {
  await userEvent.fill(screen.getByPlaceholderText(PLACEHOLDER), value);
  await waitFor(() =>
    expect((screen.getByPlaceholderText(PLACEHOLDER) as HTMLInputElement).value).toBe(value),
  );
}

function optionIds(): (string | null)[] {
  return screen.getAllByRole('option').map((option) => option.getAttribute('data-testid'));
}

beforeEach(() => {
  pages = new Set();
  refreshInstallStatesCalls = 0;
  window.localStorage.clear();
  window.location.hash = '';
  resetBrainApiReportsForTests();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => emptyAnswer()),
  );
});

afterEach(async () => {
  act(() => {});
  await waitForToastRemovals();
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  __resetViewMenuStateForTests();
  switchBrainScope({ brainPath: null });
  resetBrainApiReportsForTests();
  setDesktopWindow(undefined);
  window.location.hash = '';
});

describe('CommandPalette DOM behavior', () => {
  test('the spelling action remains visible but unavailable during native contact loss', async () => {
    renderPalette({
      ...showLocalBrainWindow(),
      menu: { dispatch: async () => ({ canChangeSpellCheck: false, spellCheckEnabled: false }) },
      spellcheck: { toggle: vi.fn(), onChanged: () => () => {} },
    });
    await setQuery('check spelling while typing');
    const command = await screen.findByTestId('command-palette-toggle-spell-check');
    expect(command).toHaveAttribute('aria-disabled', 'true');
  });
  test('the spelling command uses the native command while its main-process answer permits changes', async () => {
    const toggle = vi.fn(async () => false);
    const bridge = {
      ...showLocalBrainWindow(),
      menu: { dispatch: async () => ({ canChangeSpellCheck: true }) },
      spellcheck: { toggle, onChanged: () => () => {} },
    };
    renderPalette(bridge);
    await setQuery('check spelling while typing');
    await userEvent.click(await screen.findByTestId('command-palette-toggle-spell-check'));
    expect(toggle).toHaveBeenCalledOnce();
  });

  test('routes brain commands through runtime bridge entry points and offers no Switch brain', async () => {
    const bridge = showLocalBrainWindow();
    const { onOpenChange } = renderPalette(bridge);
    await waitFor(() => expect(bridge.landing.recentBrains).toHaveBeenCalledTimes(1));
    expect(refreshInstallStatesCalls).toBeGreaterThan(0);

    const newFile = await screen.findByTestId('command-palette-new-file');
    expect(screen.queryByTestId('command-palette-switch-project')).toBeNull();
    expect(document.body.textContent).not.toContain('Switch brain');
    expect(document.body.textContent).not.toContain('Start fresh in a new folder');

    expect(newFile.textContent).toMatch(/⌘ N|Ctrl N/);
    expect(screen.getByTestId('command-palette-new-folder').textContent).not.toMatch(
      /⇧⌘ N|Ctrl Shift N/,
    );
    expect(screen.getByTestId('command-palette-open-folder').textContent).toMatch(/⌘ O|Ctrl O/);
    expect(screen.getByTestId('command-palette-open-file').textContent).toMatch(
      /⇧⌘ O|Ctrl Shift O/,
    );

    await userEvent.click(screen.getByTestId('command-palette-open-folder'));
    await waitFor(() =>
      expect(bridge.menu.dispatch).toHaveBeenCalledWith({
        kind: 'command',
        command: 'open-folder-dialog',
      }),
    );

    await userEvent.click(screen.getByTestId('command-palette-open-file'));
    await waitFor(() => expect(bridge.project.openFile).toHaveBeenCalledTimes(1));

    await userEvent.click(screen.getByTestId(recentRow('/projects/alpha')));
    await waitFor(() =>
      expect(bridge.landing.land).toHaveBeenCalledWith({
        kind: 'brain',
        brain: recentBrainOf('/projects/alpha'),
      }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('the per-row × prunes a recent, keeps the palette open, and does not open it', async () => {
    const bridge = showLocalBrainWindow();
    const { onOpenChange } = renderPalette(bridge);
    await waitFor(() => expect(bridge.landing.recentBrains).toHaveBeenCalledTimes(1));

    fireEvent.click(
      await screen.findByTestId(
        `command-palette-recent-remove-${brainKey(recentBrainOf('/projects/alpha'))}`,
      ),
    );
    await waitFor(() =>
      expect(bridge.landing.forgetRecent).toHaveBeenCalledWith({
        brain: recentBrainOf('/projects/alpha'),
      }),
    );
    expect(bridge.landing.land).not.toHaveBeenCalled();

    await waitFor(() => expect(screen.queryByTestId(recentRow('/projects/alpha'))).toBeNull());
    expect(screen.queryByTestId(recentRow('/archive/proj-7'))).not.toBeNull();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  test('a Desktop server without the /v1 brain routes keeps name matches and offers the restart prompt the toast offers', async () => {
    const bridge = showLocalBrainWindow({ restartOutcome: { ok: false, reason: 'other' } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const shown = vi.spyOn(toast, 'show');
    pages = new Set(['arch-notes']);
    answerSearches(() => shellPage());

    renderPalette(bridge);
    await setQuery('arch');

    const hint = await screen.findByTestId('command-palette-search-hint-server-outdated');
    expect(hint.textContent).toBe(OUTDATED_HINT);
    expect(screen.getByTestId('command-palette-nav-file-arch-notes')).not.toBeNull();
    expect(screen.queryByTestId('command-palette-search-hint-name-only')).toBeNull();
    expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();

    const restart = screen.getByRole('button', { name: OUTDATED_RESTART_LABEL });
    expect(screen.queryByRole('button', { name: 'Restart server' })).toBeNull();
    expect(screen.getByTestId('outdated-server-restart').textContent).toContain(
      restartDisruptionWarning(),
    );
    expect(restartDisruptionWarning()).toContain('OpenKnowledge MCP connection');
    expect(restart.closest('[role="listbox"]')).toBeNull();

    await userEvent.click(restart);
    await waitFor(() => expect(bridge.restartServer).toHaveBeenCalledWith());
    const failure = restartFailureMessage({ ok: false, reason: 'other' });
    await waitFor(() =>
      expect(shownNotices()).toEqual([{ type: 'error', title: failure, description: null }]),
    );
    expect(shown.mock.calls.filter(([notice]) => notice.tone === 'error')).toEqual([
      [expect.objectContaining({ title: failure, lifetime: { kind: 'until-closed' } })],
    ]);
  });

  test('a query that matches no file name on an older Desktop server still names the cause and offers the restart, not "No matches"', async () => {
    const bridge = showLocalBrainWindow();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    pages = new Set(['arch-notes']);
    answerSearches(() => shellPage());

    renderPalette(bridge);
    await setQuery('retry budget');

    const hint = await screen.findByTestId('command-palette-search-hint-server-outdated');
    expect(hint.textContent).toBe(OUTDATED_HINT);
    expect(screen.queryByTestId('command-palette-nav-file-arch-notes')).toBeNull();
    expect(screen.getByRole('button', { name: OUTDATED_RESTART_LABEL })).not.toBeNull();
    expect(screen.queryByTestId('command-palette-search-hint-empty')).toBeNull();
    expect(document.body.textContent).not.toContain('No matches.');
    expect(screen.queryByText('Try again later.')).toBeNull();
    expect(screen.queryByText('No matching commands.')).toBeNull();
  });

  test('the outdated-server hint stays while the next query searches and leaves once a search succeeds', async () => {
    const bridge = showLocalBrainWindow();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    pages = new Set(['arch-notes.md', 'archive.md']);
    const held: Array<(response: Response) => void> = [];
    let holdSearches = false;
    answerSearches(() => {
      if (!holdSearches) return shellPage();
      return new Promise<Response>((resolve) => held.push(resolve));
    });
    onTestFinished(() => {
      for (const resolve of held) resolve(emptyAnswer());
    });

    renderPalette(bridge);
    await setQuery('arch');
    await screen.findByTestId('command-palette-search-hint-server-outdated');

    holdSearches = true;
    await setQuery('archi');
    await waitFor(() => expect(held).toHaveLength(1));
    expect(screen.getByTestId('command-palette-search-hint-server-outdated')).not.toBeNull();
    expect(screen.queryByTestId('command-palette-search-hint-name-only')).toBeNull();

    held[0]?.(
      Response.json({
        items: [
          { kind: 'document', path: 'archive.md', title: 'Archive', snippet: 'archived notes' },
        ],
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('command-palette-search-hint-server-outdated')).toBeNull(),
    );
    expect(screen.getByTestId('command-palette-nav-file-archive.md')).not.toBeNull();
  });

  test('a dynamic block leads with its strongest row, not its source order', async () => {
    const bridge = showLocalBrainWindow({
      recents: [recent('Notebook', '/projects/subalpha'), recent('Alpha', '/archive/x')],
    });
    renderPalette(bridge);
    await waitFor(() => expect(bridge.landing.recentBrains).toHaveBeenCalledTimes(1));
    await screen.findByTestId(recentRow('/archive/x'));

    await setQuery('alpha');

    await waitFor(() => {
      const ids = optionIds();
      expect(ids).toContain(recentRow('/projects/subalpha'));
      expect(ids[0]).toBe(recentRow('/archive/x'));
    });
  });

  test('a dynamic block whose rows match only by keyword follows a label-matching command group', async () => {
    const bridge = showLocalBrainWindow({ recents: [recent('Omega', '/archive/proj-7')] });
    renderPalette(bridge);
    await waitFor(() => expect(bridge.landing.recentBrains).toHaveBeenCalledTimes(1));
    await screen.findByTestId(recentRow('/archive/proj-7'));

    await setQuery('project');

    await waitFor(() => expect(optionIds()).toContain(recentRow('/archive/proj-7')));
    const ids = optionIds();
    expect(ids).toContain('command-palette-open-folder');
    expect(ids.indexOf('command-palette-open-folder')).toBeLessThan(
      ids.indexOf(recentRow('/archive/proj-7')),
    );
  });

  test('recent-brain rows match multi-word queries spanning the name and the path', async () => {
    const bridge = showLocalBrainWindow();
    renderPalette(bridge);
    await waitFor(() => expect(bridge.landing.recentBrains).toHaveBeenCalledTimes(1));
    await screen.findByTestId(recentRow('/projects/alpha'));

    await setQuery('omega archive');
    await waitFor(() => {
      expect(screen.queryByTestId(recentRow('/archive/proj-7'))).not.toBeNull();
      expect(screen.queryByTestId(recentRow('/projects/alpha'))).toBeNull();
    });
  });
});

describe('Cmd+K menu-parity backfill', () => {
  let busActions: string[];

  beforeEach(() => {
    __resetLocalMenuActionBusForTests();
    __resetViewMenuStateForTests();
    setViewMenuState({
      sidebarVisible: true,
      docPanelVisible: true,
      terminalVisible: true,
      terminalPlacement: 'bottom',
      terminalLive: true,
    });
    busActions = [];
    const unsubscribe = subscribeLocalMenuAction(OK_MENU_ACTIONS, (action) =>
      busActions.push(action),
    );
    onTestFinished(() => {
      unsubscribe();
      __resetLocalMenuActionBusForTests();
    });
  });

  test('a cloud window lists Reveal while its folder sync is on and running and drops it when the agent stops, without reopening', async () => {
    const host = showCloudBrainWindow({ bound: true });
    renderPalette(host.bridge);
    await setQuery('reveal');

    const row = await screen.findByTestId('command-palette-reveal-in-finder');
    expect(row.textContent).toContain('Reveal in Finder');

    act(() => host.setAgent('could-not-start'));
    await waitFor(() =>
      expect(screen.queryByTestId('command-palette-reveal-in-finder')).toBeNull(),
    );

    act(() => host.setAgent('running'));
    await userEvent.click(await screen.findByTestId('command-palette-reveal-in-finder'));
    expect(busActions).toContain('reveal-in-finder');
  });

  test('a cloud window whose folder sync is off lists no Reveal until sync turns on while the palette is open', async () => {
    const host = showCloudBrainWindow({ bound: false });
    renderPalette(host.bridge);
    await setQuery('reveal');
    await waitFor(() => expect(getCloudFolderState(host.projectUrl)).toBeNull());

    expect(screen.queryByTestId('command-palette-reveal-in-finder')).toBeNull();

    act(() => host.setBound(true));
    expect((await screen.findByTestId('command-palette-reveal-in-finder')).textContent).toContain(
      'Reveal in Finder',
    );
  });

  test('a brain window offers to move the editor and not to hide it', async () => {
    renderPalette(showLocalBrainWindow());
    await setQuery('editor');
    await screen.findByTestId('command-palette-move-editor-left');
    const rows = screen.getAllByRole('option').map((row) => row.textContent ?? '');
    expect(rows.filter((row) => /(Show|Hide) Editor/.test(row))).toEqual([]);
  });
});

describe('Enter on a control inside the palette', () => {
  async function renderPaletteWithHighlightedResult() {
    const bridge = showLocalBrainWindow({ recents: [] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    pages = new Set(['arch-notes']);
    answerSearches(() => shellPage());
    const { onOpenChange } = renderPalette(bridge);
    const input = screen.getByPlaceholderText(PLACEHOLDER) as HTMLInputElement;
    await setQuery('arch');
    await screen.findByRole('button', { name: OUTDATED_RESTART_LABEL });
    const result = await screen.findByTestId('command-palette-nav-file-arch-notes');
    input.focus();
    await userEvent.keyboard('{ArrowDown}');
    await waitFor(() => expect(result.getAttribute('aria-selected')).toBe('true'));
    return { input, onOpenChange, restartServer: bridge.restartServer };
  }

  test('Enter on the "By tag" chip adds the tag badge instead of opening the highlighted result', async () => {
    const { input, onOpenChange } = await renderPaletteWithHighlightedResult();

    screen.getByTestId('command-palette-filter-tag').focus();
    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(screen.getByTestId('command-palette-badge-tag')).toBeVisible());
    expect(input.value).toBe('');
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
  });

  test('Enter on the restart button restarts the server instead of opening the highlighted result', async () => {
    const { onOpenChange, restartServer } = await renderPaletteWithHighlightedResult();

    screen.getByRole('button', { name: OUTDATED_RESTART_LABEL }).focus();
    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(restartServer).toHaveBeenCalledExactlyOnceWith());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
  });
});
