import type { HandoffHostPlatform } from '@inkeep/openknowledge-core/agent-registry';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { OkBugReportScreenshot } from '@inkeep/openknowledge-core/logger-types';
import {
  act,
  cleanup,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { resetBrainApiReportsForTests } from '@/lib/brain-api-support';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import type { BugReportCapture } from '@/lib/bug-report-capture';
import {
  __resetDocIdentityCapabilityStoreForTests,
  setStoreOwnsDocIdentity,
} from '@/lib/doc-identity-capability-store';
import { duplicateUnavailableHint, duplicateUnavailableMessage } from '@/lib/file-op-gating';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import {
  __resetLocalMenuActionBusForTests,
  subscribeLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { OK_MENU_ACTIONS } from '@/lib/ok-menu-actions.test-helper';
import { __resetPaneVisibilityStoreForTests } from '@/lib/pane-visibility-store';
import { installPointerPositionTracker } from '@/lib/pointer-position';
import { __resetViewMenuStateForTests, setViewMenuState } from '@/lib/view-menu-state-store';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import {
  restrictHandoffTargetPlatforms,
  withRestrictableHandoffPlatforms,
} from '@/test-utils/handoff-platforms.test-helper';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS,
  COMMAND_PALETTE_SEARCH_TIMEOUT_MS,
  COMMAND_PALETTE_SEARCH_WARMING_BUDGET_MS,
  fetchBrainSearchEntries,
} from './command-palette-search';

function jsonResponse(body: string, init?: ResponseInit): Response {
  return new Response(body, { ...init, headers: { 'content-type': 'application/json' } });
}

function isBrainSearch(input: unknown): boolean {
  return String(input).endsWith('/v1/brains/local/search');
}

function shellPage(): Response {
  return new Response('<!doctype html><div id="root"></div>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  });
}

function setDesktopWindow(okDesktop: unknown): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: okDesktop,
  });
}

const OUTDATED_RESTART_LABEL = "Restart with this app's version";

type CommandDialogProps = {
  children?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  title?: string;
  description?: string;
  className?: string;
  commandProps?: Record<string, unknown>;
  contentAttributes?: Record<string, string>;
  transition?: unknown;
  placement?: unknown;
};
type CommandItemProps = {
  children?: ReactNode;
  disabled?: boolean;
  onSelect?: () => void;
  value?: string;
  [key: string]: unknown;
};

let activeDocName: string | null = 'docs/active';
let activeTarget: { kind: string; [key: string]: unknown } | null = {
  kind: 'doc',
  docName: 'docs/active',
};
let requestDocPanelTabCalls: string[] = [];
let newItemDialogProps: Array<{ open: boolean; kind: string; initialDir: string }> = [];
let createBrainDialogProps: Array<{ open: boolean; bridge: unknown }> = [];
let reportBugDialogProps: Array<{ capture: BugReportCapture | null }> = [];
let feedbackDialogProps: Array<{ open: boolean; source?: string }> = [];
let commandDialogProps: CommandDialogProps[] = [];
const refreshInstallStates = () => {};
const installedAgentStates = {
  codex: { installed: false },
  'claude-code': { installed: false },
  cursor: { installed: false },
};
const workspaceValue = { rootPath: '/workspace' };
let pageListLoading = false;
let pageListPages = new Set<string>();
let pageListFilePaths = new Set<string>();
let pageListAssetPaths = new Set<string>();
let pageListTextFilePaths: string[] = [];
const COMMAND_PALETTE_POLL_GRACE_MS = 1400;

import * as actualLinguiMacro from '@lingui/react/macro';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { documentIndexOf } from '@/editor/document-index';

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Plural: ({ value, one, other }: { value: number; one: string; other: string }) => (
    <>{(value === 1 ? one : other).replace('#', String(value))}</>
  ),
  useLingui: () => ({ t: renderLinguiTemplate }),
}));

vi.doMock('@/components/ui/command', () => ({
  CommandDialog: (props: CommandDialogProps) => {
    commandDialogProps.push(props);
    return props.open ? (
      <div
        aria-describedby="command-palette-description"
        aria-label={props.title}
        className={props.className}
        role="dialog"
      >
        <p id="command-palette-description">{props.description}</p>
        {props.children}
      </div>
    ) : null;
  },
  CommandEmpty: ({ children }: { children?: ReactNode }) => <div role="status">{children}</div>,
  CommandGroup: ({ children, heading }: { children?: ReactNode; heading?: ReactNode }) => (
    <section aria-label={typeof heading === 'string' ? heading : undefined}>
      {heading ? <h2>{heading}</h2> : null}
      {children}
    </section>
  ),
  CommandInput: ({
    onValueChange,
    value,
    ...props
  }: {
    onValueChange?: (value: string) => void;
    value?: string;
    [key: string]: unknown;
  }) => (
    <input
      {...props}
      aria-label="Command search"
      value={value}
      onChange={(event) => onValueChange?.(event.currentTarget.value)}
    />
  ),
  CommandItem: ({ children, disabled, onSelect, ...props }: CommandItemProps) => (
    <button type="button" role="option" disabled={disabled} onClick={() => onSelect?.()} {...props}>
      {children}
    </button>
  ),
  CommandList: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => (
    <div role="listbox" {...props}>
      {children}
    </div>
  ),
  CommandShortcut: ({ children }: { children?: ReactNode }) => (
    <span data-testid="command-shortcut">{children}</span>
  ),
  useSelectFirstItemOn: () => {},
}));

vi.doMock('@/components/doc-panel-events', () => ({
  requestDocPanelTab: (tab: string) => {
    requestDocPanelTabCalls.push(tab);
  },
}));

vi.doMock('@/components/NewItemDialog', () => ({
  NewItemDialog: (props: { open: boolean; kind: string; initialDir: string }) => {
    newItemDialogProps.push(props);
    return (
      <div data-kind={props.kind} data-open={String(props.open)} data-testid="new-item-dialog" />
    );
  },
}));

vi.doMock('@/components/CreateBrainDialog', () => ({
  CreateBrainDialog: (props: { open: boolean; bridge: unknown }) => {
    createBrainDialogProps.push(props);
    return (
      <div
        data-open={String(props.open)}
        data-has-bridge={String(props.bridge !== null)}
        data-testid="create-project-dialog"
      />
    );
  },
}));

vi.doMock('@/components/ReportBugDialog', () => ({
  ReportBugDialog: (props: { capture: BugReportCapture | null }) => {
    reportBugDialogProps.push(props);
    return <div data-open={String(props.capture !== null)} data-testid="report-bug-dialog" />;
  },
}));

vi.doMock('@/components/BugReportHistoryDialog', () => ({
  default: (props: { open: boolean; onReportABug: () => void }) =>
    props.open ? (
      <button data-testid="history-report-cta" onClick={props.onReportABug} type="button">
        history-cta
      </button>
    ) : null,
}));

vi.doMock('@/components/FeedbackFormDialog', () => ({
  FeedbackFormDialog: (props: { open: boolean; source?: string }) => {
    feedbackDialogProps.push(props);
    return (
      <div
        data-open={String(props.open)}
        data-source={props.source}
        data-testid="feedback-form-dialog"
      />
    );
  },
}));

vi.doMock('@/components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({
      pages: pageListPages,
      filePaths: pageListFilePaths,
      assetPaths: pageListAssetPaths,
      loading: pageListLoading,
      ...(pageListTextFilePaths.length > 0
        ? {
            documentIndex: documentIndexOf(
              new Map(pageListTextFilePaths.map((path) => [path, storedDocumentPath(path)])),
              true,
            ),
          }
        : {}),
    }),
}));

vi.doMock('@/editor/DocumentContext', () => ({
  useOpenBlobRunner: () => null,
  useDocumentContext: () => ({
    activeDocName,
    activeTarget,
  }),
}));

vi.doMock('@/lib/use-brain', () => ({
  useBrain: () => workspaceValue,
}));

vi.doMock('@inkeep/openknowledge-core/agent-registry', async (importOriginal) =>
  withRestrictableHandoffPlatforms(
    await importOriginal<typeof import('@inkeep/openknowledge-core/agent-registry')>(),
  ),
);

vi.doMock('./handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({
    states: installedAgentStates,
    refresh: refreshInstallStates,
  }),
}));

vi.doMock('./handoff/useHandoffDispatch', () => ({
  buildHandoffInput: ({ docName, workspace }: { docName: string | null; workspace: unknown }) =>
    docName && workspace ? { docName, workspace } : null,
  useHandoffDispatch: () => ({
    dispatch: vi.fn(() => Promise.resolve()),
  }),
}));

vi.mock(import('./command-palette-search'), { spy: true });

vi.doMock('@/components/command-palette-tag-search', () => ({
  TAG_QUERY_PREFIX: 'tag:',
  parseTagPaletteQuery: () => ({ kind: 'normal' }),
  filterTagList: () => [],
  fetchTagsList: vi.fn(() => Promise.resolve([])),
  fetchDocsForTag: vi.fn(() => Promise.resolve([])),
}));

function recent(name: string, path = `/projects/${name.toLowerCase()}`) {
  return { name, path: path.replaceAll(' ', '-') };
}

function createBridge({
  ptyAvailable = true,
  terminalAvailable = true,
}: {
  ptyAvailable?: boolean;
  terminalAvailable?: boolean;
} = {}) {
  return {
    config: {
      projectName: 'Current Project',
      projectPath: '/projects/current',
      ptyAvailable,
      projectKind: 'local',
      capabilities: { localFs: true },
    },
    terminal: terminalAvailable ? {} : undefined,
    project: {
      listRecent: vi.fn(() =>
        Promise.resolve([
          recent('Current', '/projects/current'),
          recent('Alpha', '/projects/alpha'),
          recent('Omega', '/archive/proj-7'),
        ]),
      ),
      open: vi.fn(() => Promise.resolve()),
      openFile: vi.fn(() => Promise.resolve()),
      removeRecent: vi.fn(() => Promise.resolve()),
    },
    dialog: {
      openFolder: vi.fn(() => Promise.resolve('/chosen/folder')),
    },
    navigator: {
      open: vi.fn(() => Promise.resolve()),
    },
    update: {
      checkNow: vi.fn(() => Promise.resolve()),
    },
    mcpWiring: {
      reconfigure: vi.fn(() => Promise.resolve(true)),
    },
    spellcheck: {
      toggle: vi.fn(() => Promise.resolve(true)),
    },
    shell: {
      openExternal: vi.fn(() => Promise.resolve()),
    },
  };
}

async function renderPalette({
  bridge = createBridge(),
  docName = 'docs/active',
  withSingleFileModeProvider = false,
}: {
  bridge?: (ReturnType<typeof createBridge> & { platform?: HandoffHostPlatform }) | null;
  docName?: string | null;
  withSingleFileModeProvider?: boolean;
} = {}) {
  activeDocName = docName;
  activeTarget = docName ? { kind: 'doc', docName } : null;
  const onOpenChange = vi.fn(() => {});
  const { CommandPalette } = await import('./CommandPalette');
  const palette = (
    <CommandPalette bridge={bridge as never} open={true} onOpenChange={onOpenChange} />
  );
  if (withSingleFileModeProvider) {
    const { SingleFileModeProvider } = await import('@/lib/single-file-mode');
    render(<SingleFileModeProvider>{palette}</SingleFileModeProvider>);
  } else {
    render(palette);
  }
  await waitFor(() => expect(screen.getByRole('dialog')).not.toBeNull());
  return { bridge, onOpenChange };
}

function useFakePollClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  return (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
}

function useFakeWarmingClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const firstSearch = vi.mocked(fetchBrainSearchEntries).mock.calls.length;
  const unfinishedSearches = () => {
    const searches = vi.mocked(fetchBrainSearchEntries).mock.settledResults.slice(firstSearch);
    expect(searches.length).toBeGreaterThan(0);
    return searches.filter(({ type }) => type === 'incomplete');
  };
  const searchesFinish = async () => {
    if (unfinishedSearches().length === 0) return;
    await waitFor(() => expect(unfinishedSearches()).toEqual([]), {
      timeout: COMMAND_PALETTE_SEARCH_TIMEOUT_MS,
    });
  };
  return async (ms: number) => {
    const until = Date.now() + ms;
    const deadline = setTimeout(() => {}, ms);
    while (Date.now() < until) {
      await searchesFinish();
      await act(() => vi.advanceTimersToNextTimerAsync());
    }
    clearTimeout(deadline);
    await searchesFinish();
  };
}

const SEARCH_UNAVAILABLE_CODES = {
  index_building: 'DERIVED_INDEX_BUILDING',
  transient: 'DERIVED_INDEX_UNAVAILABLE',
  index_paused: 'DERIVED_INDEX_PAUSED',
  disabled: 'FEATURE_DISABLED',
} as const;

const NAMES_A_WAIT: ReadonlySet<string> = new Set(['index_building', 'transient']);

const SERVER_DEFAULT_RETRY_AFTER_SECONDS = 2;

function searchUnavailableResponse(answer: {
  readonly reason: string;
  readonly retryAfterSeconds?: number;
}): Response {
  const retryAfterSeconds =
    answer.retryAfterSeconds ??
    (NAMES_A_WAIT.has(answer.reason) ? SERVER_DEFAULT_RETRY_AFTER_SECONDS : undefined);
  return new Response(
    JSON.stringify({
      defined: true,
      code: SEARCH_UNAVAILABLE_CODES[answer.reason as keyof typeof SEARCH_UNAVAILABLE_CODES],
      message: 'Project search unavailable',
      ...(retryAfterSeconds === undefined ? {} : { data: { retryAfterSeconds } }),
    }),
    {
      status: 503,
      headers: {
        'content-type': 'application/json',
        ...(retryAfterSeconds === undefined ? {} : { 'retry-after': String(retryAfterSeconds) }),
      },
    },
  );
}

const ARCH_RESULT = { items: [{ kind: 'document', path: 'arch', title: 'Arch' }] };

const SEARCH_STILL_PREPARING = 'Search is still being prepared. Try again in a few minutes.';

function stubBrainSearch(answer: (call: number) => Response): () => number {
  let calls = 0;
  globalThis.fetch = vi.fn((input: unknown) => {
    if (isBrainSearch(input)) {
      calls += 1;
      return Promise.resolve(answer(calls));
    }
    return Promise.resolve(jsonResponse(JSON.stringify({ items: [] }), { status: 200 }));
  }) as never;
  return () => calls;
}

async function setQuery(value: string) {
  fireEvent.change(screen.getByLabelText('Command search'), { target: { value } });
  await waitFor(() => {
    expect((screen.getByLabelText('Command search') as HTMLInputElement).value).toBe(value);
  });
}

const SCREENSHOT: OkBugReportScreenshot = {
  dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  width: 1200,
  height: 800,
};

function installCaptureBridge(onCapture: () => void): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      config: { ...createBridge().config, mode: 'editor' },
      bugReport: {
        captureScreenshot: () => {
          onCapture();
          return Promise.resolve(SCREENSHOT);
        },
      },
    },
  });
}

function clearCaptureBridge(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
}

describe('CommandPalette DOM behavior', () => {
  beforeEach(() => {
    cleanup();
    __resetDocIdentityCapabilityStoreForTests();
    __resetFileOpsCapabilityStoreForTests();
    __resetPaneVisibilityStoreForTests();
    activeDocName = 'docs/active';
    activeTarget = { kind: 'doc', docName: 'docs/active' };
    pageListLoading = false;
    pageListPages = new Set<string>();
    pageListFilePaths = new Set<string>();
    pageListAssetPaths = new Set<string>();
    pageListTextFilePaths = [];
    window.localStorage.clear();
    requestDocPanelTabCalls = [];
    newItemDialogProps = [];
    createBrainDialogProps = [];
    reportBugDialogProps = [];
    clearCaptureBridge();
    feedbackDialogProps = [];
    commandDialogProps = [];
    setDesktopWindow(undefined);
    resetBrainApiReportsForTests();

    window.location.hash = '';
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse(JSON.stringify({ items: [] }), { status: 200 })),
    ) as never;
  });

  describe('search offline loading', () => {
    afterEach(async () => {
      window.history.replaceState(null, '', '/');
      const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
      setBrowserBrainId(null);
    });
    test.each(['needle', '#', '#topic'])('cloud %s loads again on reconnect', async (query) => {
      window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
      const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
      setBrowserBrainId('0195ca00-0000-7000-8000-000000000001');
      let offline = true;
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        if (offline) throw new TypeError('Failed to fetch');
        const route = brainApiRoute(input);
        return Response.json(
          route === 'tags'
            ? { items: [], truncated: false }
            : route === 'tags/documents'
              ? { items: [], truncated: false }
              : { items: [] },
        );
      });
      await renderPalette({ bridge: null });
      await setQuery(query);
      expect(
        await screen.findByText('Not available offline. This will load when you reconnect.'),
      ).toBeTruthy();
      const attempts = vi.mocked(fetch).mock.calls.length;
      offline = false;
      const { notifyConnectionRecovered } = await import('@/lib/connectivity-retry');
      act(() => notifyConnectionRecovered());
      await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThan(attempts));
      await waitFor(() =>
        expect(
          screen.queryByText('Not available offline. This will load when you reconnect.'),
        ).toBeNull(),
      );
    });
    test.each([false, true])(
      'local/non-network search retains existing copy (cloud: %s)',
      async (cloud) => {
        if (cloud) {
          window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
          setBrowserBrainId('0195ca00-0000-7000-8000-000000000001');
        }
        globalThis.fetch = vi.fn(async () => {
          throw cloud ? new Error('Permission denied') : new TypeError('Failed to fetch');
        });
        await renderPalette({ bridge: null });
        await setQuery('needle');
        expect(await screen.findByText('Try again later.')).toBeTruthy();
        expect(
          screen.queryByText('Not available offline. This will load when you reconnect.'),
        ).toBeNull();
      },
    );
  });

  afterEach(() => {
    setDesktopWindow(undefined);
  });

  test('hides active-document commands without an active doc and opens the graph panel when one exists', async () => {
    await renderPalette({ bridge: null, docName: null });

    expect(document.body.textContent).not.toContain('No active doc');
    expect(screen.queryByTestId('command-palette-open-graph')).toBeNull();
    expect(screen.queryByText('Open with AI ChatGPT Desktop')).toBeNull();

    cleanup();
    await renderPalette({ bridge: null, docName: 'docs/active' });

    fireEvent.click(screen.getByTestId('command-palette-open-graph'));

    expect(requestDocPanelTabCalls).toEqual(['graph']);
  });

  test('new-folder shortcut is desktop-only while new-file shortcut is always visible', async () => {
    await renderPalette({ bridge: null });

    expect(screen.getByTestId('command-palette-new-file').textContent).toMatch(/⌘ N|Ctrl N/);
    expect(screen.getByTestId('command-palette-new-folder').textContent).not.toMatch(
      /⇧⌘ N|Ctrl Shift N/,
    );
  });

  test('report-bug row shows its chord on the desktop host', async () => {
    await renderPalette({ bridge: createBridge() });

    expect(screen.getByTestId('command-palette-report-bug').textContent).toMatch(
      /⇧⌘ D|Ctrl Shift D/,
    );
  });

  test('report-bug row is absent on the web host, so its desktop-only chord never shows there', async () => {
    await renderPalette({ bridge: null });

    expect(screen.queryByTestId('command-palette-report-bug')).toBeNull();
  });

  test('new-file command closes the palette and opens the New Item dialog with kind file', async () => {
    const { onOpenChange } = await renderPalette({ bridge: null });

    fireEvent.click(screen.getByTestId('command-palette-new-file'));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    const dialogKind = (kind: 'file' | 'folder') =>
      screen.getAllByTestId('new-item-dialog').find((el) => el.getAttribute('data-kind') === kind);
    await waitFor(() => expect(dialogKind('file')?.getAttribute('data-open')).toBe('true'));
    expect(dialogKind('folder')?.getAttribute('data-open')).toBe('false');
  });

  test('new-folder command closes the palette and opens the New Item dialog with kind folder', async () => {
    const { onOpenChange } = await renderPalette({ bridge: null });

    fireEvent.click(screen.getByTestId('command-palette-new-folder'));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    const dialogKind = (kind: 'file' | 'folder') =>
      screen.getAllByTestId('new-item-dialog').find((el) => el.getAttribute('data-kind') === kind);
    await waitFor(() => expect(dialogKind('folder')?.getAttribute('data-open')).toBe('true'));
    expect(dialogKind('file')?.getAttribute('data-open')).toBe('false');
  });

  test('settings command is searchable by preferences/config, closes the palette, and routes through the canonical hash', async () => {
    const { onOpenChange } = await renderPalette({ bridge: null });

    await setQuery('preferences');
    const settingsByPreference = screen.getByTestId('command-palette-settings');
    expect(settingsByPreference.textContent).toContain('Settings');
    expect(settingsByPreference.textContent).toMatch(/⌘\s*,|Ctrl ,/);
    expect(settingsByPreference.querySelector('svg[aria-hidden="true"]')).not.toBeNull();

    const { useBrainSettingsPanel, closeBrainSettingsPanel } = await import(
      '@/settings/today/brain-settings-panel-store'
    );
    closeBrainSettingsPanel();
    const panel = renderHook(useBrainSettingsPanel);
    await setQuery('config');
    expect(screen.getByTestId('command-palette-settings')).not.toBeNull();

    fireEvent.click(screen.getByTestId('command-palette-settings'));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(panel.result.current.open).toBe(true);
  });

  test('report-a-bug command is desktop-only, searchable by issue tokens, leaves the palette out of the shot, then closes it', async () => {
    await renderPalette({ bridge: null });

    await setQuery('bug');
    expect(screen.queryByTestId('command-palette-report-bug')).toBeNull();
    expect(screen.queryByTestId('report-bug-dialog')).toBeNull();

    cleanup();
    const bridge = createBridge();
    const { onOpenChange } = await renderPalette({ bridge });

    await setQuery('issue');
    const reportBug = screen.getByTestId('command-palette-report-bug');
    expect(reportBug.textContent).toContain('Report a bug');

    const stopPointerTracking = installPointerPositionTracker();
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 40, clientY: 50 }));
    let paletteAtCapture: {
      inDocument: boolean;
      hiddenAsLauncher: boolean;
      closeRequested: boolean;
    } | null = null;
    installCaptureBridge(() => {
      const palette = screen.queryByRole('dialog', { name: 'Workspace Command Palette' });
      paletteAtCapture = {
        inDocument: palette !== null,
        hiddenAsLauncher:
          document.documentElement.hasAttribute('data-bug-report-capturing') &&
          commandDialogProps.at(-1)?.contentAttributes?.['data-bug-report-launcher'] === '',
        closeRequested: onOpenChange.mock.calls.length > 0,
      };
    });
    try {
      fireEvent.click(reportBug);

      await waitFor(() => {
        expect(screen.getByTestId('report-bug-dialog').getAttribute('data-open')).toBe('true');
      });
    } finally {
      stopPointerTracking();
    }
    expect(paletteAtCapture).toEqual({
      inDocument: true,
      hiddenAsLauncher: true,
      closeRequested: false,
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(reportBugDialogProps.at(-1)?.capture).toEqual({
      screenshot: SCREENSHOT,
      pointerMarked: false,
    });
  });

  test('the bug-report-history CTA captures with the history still up, pointer marked, then opens', async () => {
    const bridge = createBridge();
    await renderPalette({ bridge });

    await setQuery('bug report history');
    fireEvent.click(screen.getByTestId('command-palette-bug-report-history'));

    const cta = await screen.findByTestId('history-report-cta');
    const stopPointerTracking = installPointerPositionTracker();
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 40, clientY: 50 }));
    let historyAtCapture: boolean | null = null;
    installCaptureBridge(() => {
      historyAtCapture = screen.queryByTestId('history-report-cta') !== null;
    });
    try {
      fireEvent.click(cta);

      await waitFor(() => {
        expect(screen.getByTestId('report-bug-dialog').getAttribute('data-open')).toBe('true');
      });
    } finally {
      stopPointerTracking();
    }
    expect(historyAtCapture).toBe(true);
    expect(screen.queryByTestId('history-report-cta')).toBeNull();
    expect(reportBugDialogProps.at(-1)?.capture).toEqual({
      screenshot: SCREENSHOT,
      pointerMarked: true,
    });
  });

  test('send-feedback command renders on both hosts and opens FeedbackFormDialog', async () => {
    const web = await renderPalette({ bridge: null });

    await setQuery('feedback');
    const webRow = screen.getByTestId('command-palette-send-feedback');
    expect(webRow.textContent).toContain('Send feedback');

    fireEvent.click(webRow);

    expect(web.onOpenChange).toHaveBeenCalledWith(false);
    await waitFor(() => {
      expect(screen.getByTestId('feedback-form-dialog').getAttribute('data-open')).toBe('true');
    });
    expect(feedbackDialogProps.at(-1)?.source).toBe('command_palette');

    cleanup();
    await renderPalette({ bridge: createBridge() });
    await setQuery('suggestion');
    expect(screen.getByTestId('command-palette-send-feedback')).not.toBeNull();
  });

  test('CommandDialog receives no transition or placement prop from CommandPalette', async () => {
    await renderPalette();

    expect(commandDialogProps.at(-1)?.transition).toBeUndefined();
    expect(commandDialogProps.at(-1)?.placement).toBeUndefined();
  });

  test('CommandPalette opts out of cmdk vim bindings', async () => {
    await renderPalette();

    expect(commandDialogProps.at(-1)?.commandProps?.vimBindings).toBe(false);
  });

  test('during cold load, a typed query shows a preparing state and never fires the body search', async () => {
    pageListLoading = true;
    await renderPalette({ bridge: null });

    await setQuery('rename');

    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );
    expect(screen.queryByText('Try again later.')).toBeNull();
    expect(screen.queryByText('No matching commands.')).toBeNull();

    const fetchMock = globalThis.fetch as unknown as { mock: { calls: unknown[][] } };
    expect(fetchMock.mock.calls.some((call) => isBrainSearch(call[0]))).toBe(false);
  });

  test('once the page list has loaded, a typed query fires the body search with no preparing state', async () => {
    await renderPalette({ bridge: null });

    await setQuery('rename');

    await waitFor(() => {
      const fetchMock = globalThis.fetch as unknown as { mock: { calls: unknown[][] } };
      expect(fetchMock.mock.calls.some((call) => isBrainSearch(call[0]))).toBe(true);
    });
    expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();
  });

  test('a query typed during cold load auto-fires the body search once the page list loads', async () => {
    pageListLoading = true;
    const { CommandPalette } = await import('./CommandPalette');
    const onOpenChange = vi.fn(() => {});
    const { rerender } = render(
      <CommandPalette bridge={null} open={true} onOpenChange={onOpenChange} />,
    );
    await waitFor(() => expect(screen.getByRole('dialog')).not.toBeNull());

    await setQuery('rename');
    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );
    const fetchMock = globalThis.fetch as unknown as { mock: { calls: unknown[][] } };
    expect(fetchMock.mock.calls.some((call) => isBrainSearch(call[0]))).toBe(false);

    pageListLoading = false;
    rerender(<CommandPalette bridge={null} open={true} onOpenChange={onOpenChange} />);

    await waitFor(() =>
      expect(fetchMock.mock.calls.some((call) => isBrainSearch(call[0]))).toBe(true),
    );
    expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();
  });

  test('closing the palette mid-warming stops the poll (no further search calls)', async () => {
    const advance = useFakePollClock();
    globalThis.fetch = vi.fn((input: unknown) => {
      if (isBrainSearch(input)) {
        return Promise.resolve(searchUnavailableResponse({ reason: 'index_building' }));
      }
      return Promise.resolve(jsonResponse(JSON.stringify({ items: [] }), { status: 200 }));
    }) as never;

    const { CommandPalette } = await import('./CommandPalette');
    const onOpenChange = vi.fn(() => {});
    const { rerender } = render(
      <CommandPalette bridge={null} open={true} onOpenChange={onOpenChange} />,
    );
    await waitFor(() => expect(screen.getByRole('dialog')).not.toBeNull());
    const fetchMock = globalThis.fetch as unknown as { mock: { calls: unknown[][] } };
    const searchCalls = () => fetchMock.mock.calls.filter((call) => isBrainSearch(call[0])).length;

    fireEvent.change(screen.getByLabelText('Command search'), { target: { value: 'arch' } });
    await vi.waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );
    const callsAtClose = searchCalls();
    expect(callsAtClose).toBeGreaterThanOrEqual(1);

    rerender(<CommandPalette bridge={null} open={false} onOpenChange={onOpenChange} />);

    await advance(COMMAND_PALETTE_POLL_GRACE_MS * 5);
    expect(searchCalls()).toBe(callsAtClose);
  });

  test('a transient error while warming keeps polling and recovers, never showing "Try again later."', async () => {
    const advance = useFakePollClock();
    let call = 0;
    globalThis.fetch = vi.fn((input: unknown) => {
      if (isBrainSearch(input)) {
        call += 1;
        if (call === 1) {
          return Promise.resolve(searchUnavailableResponse({ reason: 'index_building' }));
        }
        if (call === 2) return Promise.reject(new Error('network blip'));
        return Promise.resolve(
          jsonResponse(
            JSON.stringify({ items: [{ kind: 'document', path: 'arch', title: 'Arch' }] }),
            {
              status: 200,
            },
          ),
        );
      }
      return Promise.resolve(jsonResponse(JSON.stringify({ items: [] }), { status: 200 }));
    }) as never;

    await renderPalette({ bridge: null });
    await setQuery('arch');
    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );

    await advance(3000);
    await waitFor(() => expect(call).toBeGreaterThanOrEqual(3));
    expect(screen.queryByText('Try again later.')).toBeNull();
    await waitFor(() =>
      expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull(),
    );
  });

  test('a search index that is still building shows the preparing state, asks again after the wait the server named, then shows results', async () => {
    const advance = useFakeWarmingClock();
    const callTimes: number[] = [];
    stubBrainSearch((call) => {
      callTimes.push(Date.now());
      return call === 1
        ? searchUnavailableResponse({ reason: 'index_building', retryAfterSeconds: 2 })
        : jsonResponse(JSON.stringify(ARCH_RESULT), { status: 200 });
    });

    await renderPalette({ bridge: null });
    await setQuery('arch');

    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );
    expect(screen.queryByText('Try again later.')).toBeNull();

    await advance(2100);
    await waitFor(() => expect(screen.getByTestId('command-palette-nav-file-arch')).not.toBeNull());
    expect(callTimes).toHaveLength(2);
    const [firstCall = 0, secondCall = 0] = callTimes;
    expect(secondCall - firstCall).toBeGreaterThanOrEqual(2000);
    expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();
    expect(screen.queryByText('Try again later.')).toBeNull();
  });

  test.each([
    {
      reason: 'transient',
      data: { reason: 'transient', retryAfterSeconds: 2 },
      hint: 'failed',
      says: 'Try again later.',
    },
    {
      reason: 'disabled',
      data: { reason: 'disabled' },
      hint: 'disabled',
      says: 'Search is turned off in this brain.',
    },
  ])(
    'a $reason search 503 reports a failed search, not the preparing state',
    async ({ data, hint, says }) => {
      const advance = useFakeWarmingClock();
      const searchCalls = stubBrainSearch(() => searchUnavailableResponse(data));

      await renderPalette({ bridge: null });
      await setQuery('arch');

      const shown = await screen.findByTestId(`command-palette-search-hint-${hint}`);
      expect(shown.textContent).toBe(says);
      expect(screen.getAllByText(says)).toHaveLength(1);
      expect(screen.queryByTestId('command-palette-search-hint-empty')).toBeNull();
      expect(document.body.textContent).not.toContain('No matches.');
      expect(screen.queryByText('No matching commands.')).toBeNull();
      expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();
      await advance(5000);
      expect(searchCalls()).toBe(1);
    },
  );

  test('a failed search keeps name matches and still says the search failed', async () => {
    useFakeWarmingClock();
    pageListPages = new Set(['arch-notes']);
    stubBrainSearch(() => searchUnavailableResponse({ reason: 'disabled' }));

    await renderPalette({ bridge: null });
    await setQuery('arch');

    const hint = await screen.findByTestId('command-palette-search-hint-disabled');
    expect(hint.textContent).toBe('Search is turned off in this brain.');
    expect(screen.getByTestId('command-palette-nav-file-arch-notes')).not.toBeNull();
    expect(screen.queryByTestId('command-palette-search-hint-name-only')).toBeNull();
  });

  test.each([
    {
      reason: 'work_cap',
      hint: 'refused-too-broad',
      text: 'This search matches too much of the brain to check. Search for whole words, or use fewer word fragments or fewer excluded terms.',
    },
    {
      reason: 'terms',
      hint: 'refused-too-long',
      text: 'This search is too long or too complex to check. Use fewer or more specific words.',
    },
    {
      reason: 'sql_size',
      hint: 'refused-too-long',
      text: 'This search is too long or too complex to check. Use fewer or more specific words.',
    },
  ])(
    'a query search refuses as $reason keeps name matches, names its remedy and does not ask again',
    async ({ reason, hint: mode, text }) => {
      const advance = useFakeWarmingClock();
      pageListPages = new Set(['arch-notes']);
      const searchCalls = stubBrainSearch(() =>
        jsonResponse(
          JSON.stringify({
            defined: true,
            code: 'BAD_REQUEST',
            message: 'Search query refused.',
            data: { reason, retryable: false },
          }),
          { status: 400 },
        ),
      );

      await renderPalette({ bridge: null });
      await setQuery('arch');

      const hint = await screen.findByTestId(`command-palette-search-hint-${mode}`);
      expect(hint.textContent).toBe(text);
      expect(screen.getByTestId('command-palette-nav-file-arch-notes')).not.toBeNull();
      expect(screen.queryByText('Try again later.')).toBeNull();
      await advance(5000);
      expect(searchCalls()).toBe(1);
    },
  );

  test('a refused search announces its hint through a live region that was already mounted', async () => {
    stubBrainSearch(() =>
      jsonResponse(
        JSON.stringify({
          defined: true,
          code: 'BAD_REQUEST',
          message: 'Search query refused.',
          data: { reason: 'work_cap', retryable: false },
        }),
        { status: 400 },
      ),
    );

    await renderPalette({ bridge: null });
    const regionsBeforeSearch = Array.from(document.querySelectorAll('[aria-live="polite"]'));
    await setQuery('arch');

    const hint = await screen.findByTestId('command-palette-search-hint-refused-too-broad');
    expect(hint.getAttribute('aria-live')).toBe('polite');
    expect(regionsBeforeSearch).toContain(hint);
  });

  test('a search that matches only file names says search covers names, not that it failed', async () => {
    stubBrainSearch(() => jsonResponse(JSON.stringify(ARCH_RESULT), { status: 200 }));

    await renderPalette({ bridge: null });
    await setQuery('arch');

    const hint = await screen.findByTestId('command-palette-search-hint-name-only');
    expect(hint.textContent).toContain(
      'Search matches file names, paths, folders, and page contents.',
    );
    expect(screen.getByTestId('command-palette-nav-file-arch')).not.toBeNull();
    expect(screen.queryByText('Try again later.')).toBeNull();
  });

  test('a search that matches nothing says there are no matches', async () => {
    stubBrainSearch(() => jsonResponse(JSON.stringify({ items: [] }), { status: 200 }));

    await renderPalette({ bridge: null });
    await setQuery('qzxv');

    const hint = await screen.findByTestId('command-palette-search-hint-empty');
    expect(hint.textContent).toBe(
      'No matches. Some files are excluded from search (hidden or ignored files).',
    );
    expect(screen.getByText('No matching commands.')).not.toBeNull();
  });

  test('a paused search index says to try again later and does not ask again', async () => {
    const advance = useFakeWarmingClock();
    const searchCalls = stubBrainSearch(() =>
      searchUnavailableResponse({ reason: 'index_paused' }),
    );

    await renderPalette({ bridge: null });
    await setQuery('arch');

    const hint = await screen.findByTestId('command-palette-search-hint-paused');
    expect(hint.textContent).toBe('Try again later.');
    expect(screen.getAllByText('Try again later.')).toHaveLength(1);
    expect(screen.queryByTestId('command-palette-search-hint-empty')).toBeNull();
    expect(document.body.textContent).not.toContain('No matches.');
    expect(screen.queryByText('No matching commands.')).toBeNull();
    expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();
    await advance(5000);
    expect(searchCalls()).toBe(1);
  });

  test.each([
    { reason: 'index_paused', says: 'Try again later.', hint: 'paused' },
    { reason: 'disabled', says: 'Search is turned off in this brain.', hint: 'disabled' },
  ])(
    'a search index that answers $reason while it builds stops asking and says "$says"',
    async ({ reason, says, hint }) => {
      const advance = useFakeWarmingClock();
      const searchCalls = stubBrainSearch((call) =>
        searchUnavailableResponse(
          call === 1 ? { reason: 'index_building', retryAfterSeconds: 2 } : { reason },
        ),
      );

      await renderPalette({ bridge: null });
      await setQuery('arch');
      await waitFor(() =>
        expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
      );

      await advance(2100);
      const footer = await screen.findByTestId(`command-palette-search-hint-${hint}`);
      expect(footer.textContent).toBe(says);
      expect(screen.getAllByText(says)).toHaveLength(1);
      expect(document.body.textContent).not.toContain('No matches.');
      expect(screen.queryByText('No matching commands.')).toBeNull();
      expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();
      await advance(10_000);
      expect(searchCalls()).toBe(2);
    },
  );

  test('a search index still building after the warming budget says search is still being prepared', async () => {
    const advance = useFakeWarmingClock();
    const searchCalls = stubBrainSearch(() =>
      searchUnavailableResponse({ reason: 'index_building', retryAfterSeconds: 2 }),
    );

    await renderPalette({ bridge: null });
    await setQuery('arch');
    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );

    await advance(60_000);
    expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull();
    expect(screen.queryByTestId('command-palette-search-hint-not-ready')).toBeNull();

    await advance(62_000);
    const hint = await screen.findByTestId('command-palette-search-hint-not-ready');
    expect(hint.textContent).toBe(SEARCH_STILL_PREPARING);
    expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();
    expect(screen.queryByTestId('command-palette-search-hint-empty')).toBeNull();
    expect(document.body.textContent).not.toContain('No matches.');
    expect(screen.queryByText('No matching commands.')).toBeNull();
    expect(screen.queryByText('Try again later.')).toBeNull();
    const callsAtExhaustion = searchCalls();
    expect(callsAtExhaustion).toBeGreaterThan(50);
    expect(callsAtExhaustion).toBeLessThanOrEqual(61);
    await advance(10_000);
    expect(searchCalls()).toBe(callsAtExhaustion);
  });

  test('a search that stops while still preparing keeps name matches and still says search is being prepared', async () => {
    const advance = useFakeWarmingClock();
    pageListPages = new Set(['arch-notes']);
    stubBrainSearch(() => searchUnavailableResponse({ reason: 'index_building' }));

    await renderPalette({ bridge: null });
    await setQuery('arch');
    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );

    await advance(COMMAND_PALETTE_SEARCH_WARMING_BUDGET_MS);
    const hint = await screen.findByTestId('command-palette-search-hint-not-ready');
    expect(hint.textContent).toBe(SEARCH_STILL_PREPARING);
    expect(screen.getByTestId('command-palette-nav-file-arch-notes')).not.toBeNull();
    expect(screen.queryByTestId('command-palette-search-hint-name-only')).toBeNull();
    expect(document.body.textContent).not.toContain('No matches.');
  });

  test.each([
    {
      answer: 'an API 401',
      respond: () =>
        jsonResponse(JSON.stringify({ defined: false, code: 'UNAUTHORIZED', message: 'Refused' }), {
          status: 401,
        }),
    },
    {
      answer: 'an API 429',
      respond: () =>
        jsonResponse(
          JSON.stringify({ defined: false, code: 'TOO_MANY_REQUESTS', message: 'Refused' }),
          { status: 429 },
        ),
    },
    {
      answer: 'a sign-in page 401',
      respond: () =>
        new Response('<!doctype html><p>Sign in</p>', {
          status: 401,
          headers: { 'content-type': 'text/html' },
        }),
    },
    {
      answer: 'a busy 429 from in front of the API',
      respond: () =>
        new Response(
          JSON.stringify({
            type: 'urn:openknowledge:error:brain-busy',
            title: 'This brain is busy with other requests. Nothing was done.',
            status: 429,
            reason: 'request_limit',
            retryAfterSeconds: 1,
          }),
          {
            status: 429,
            headers: { 'content-type': 'application/problem+json', 'retry-after': '1' },
          },
        ),
    },
  ])(
    '$answer while search warms reports a failed search without asking again',
    async ({ respond }) => {
      const advance = useFakeWarmingClock();
      const searchCalls = stubBrainSearch((call) =>
        call === 1 ? searchUnavailableResponse({ reason: 'index_building' }) : respond(),
      );

      await renderPalette({ bridge: null });
      await setQuery('arch');
      await waitFor(() =>
        expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
      );

      await advance(SERVER_DEFAULT_RETRY_AFTER_SECONDS * 1000);
      await waitFor(() => expect(searchCalls()).toBe(2));
      expect(await screen.findByText('Try again later.')).not.toBeNull();
      await advance(10_000);
      expect(searchCalls()).toBe(2);
    },
  );

  test.each([
    {
      kind: 'timeout',
      respond: () =>
        jsonResponse(
          JSON.stringify({
            defined: false,
            code: 'GATEWAY_TIMEOUT',
            message: 'Project search timed out',
          }),
          { status: 504 },
        ),
    },
    {
      kind: 'unavailable',
      respond: () =>
        new Response(
          JSON.stringify({
            defined: false,
            code: 'SERVICE_UNAVAILABLE',
            message: 'Service unavailable',
          }),
          { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '2' } },
        ),
    },
    {
      kind: 'internal',
      respond: () =>
        jsonResponse(
          JSON.stringify({
            defined: false,
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Internal server error',
          }),
          { status: 500 },
        ),
    },
    {
      kind: 'malformed-response',
      respond: () => jsonResponse('{"items": [', { status: 200 }),
    },
  ])(
    'a $kind failure while search warms keeps polling and reaches results',
    async ({ respond }) => {
      const advance = useFakeWarmingClock();
      stubBrainSearch((call) => {
        if (call === 1) return searchUnavailableResponse({ reason: 'index_building' });
        if (call === 2) return respond();
        return jsonResponse(JSON.stringify(ARCH_RESULT), { status: 200 });
      });

      await renderPalette({ bridge: null });
      await setQuery('arch');
      await waitFor(() =>
        expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
      );

      await advance(3 * SERVER_DEFAULT_RETRY_AFTER_SECONDS * 1000);
      await waitFor(() =>
        expect(screen.getByTestId('command-palette-nav-file-arch')).not.toBeNull(),
      );
      expect(screen.queryByText('Try again later.')).toBeNull();
    },
  );

  test('a 503 that names no wait while search warms is asked again no sooner than the poll interval and stops at the poll limit', async () => {
    const advance = useFakeWarmingClock();
    const callTimes: number[] = [];
    stubBrainSearch((call) => {
      callTimes.push(Date.now());
      if (call === 1) return searchUnavailableResponse({ reason: 'index_building' });
      if (call < 25)
        return new Response('Project is temporarily unavailable', {
          status: 503,
          headers: { 'retry-after': '0' },
        });
      return jsonResponse(JSON.stringify(ARCH_RESULT), { status: 200 });
    });

    await renderPalette({ bridge: null });
    await setQuery('arch');
    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );

    await advance(15_000);
    expect(await screen.findByText('Try again later.')).not.toBeNull();
    expect(callTimes.length).toBeLessThanOrEqual(COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS + 2);
    const gaps = callTimes.slice(1).map((at, index) => at - (callTimes[index] ?? at));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(600);
    const callsAtLimit = callTimes.length;
    await advance(10_000);
    expect(callTimes).toHaveLength(callsAtLimit);
  });

  test('a 503 with Retry-After from in front of the API while search warms asks again no sooner than that wait', async () => {
    const advance = useFakeWarmingClock();
    const callTimes: number[] = [];
    stubBrainSearch((call) => {
      callTimes.push(Date.now());
      if (call === 1) return searchUnavailableResponse({ reason: 'index_building' });
      if (call === 2)
        return new Response('Project is temporarily unavailable', {
          status: 503,
          headers: { 'retry-after': '3' },
        });
      return jsonResponse(JSON.stringify(ARCH_RESULT), { status: 200 });
    });

    await renderPalette({ bridge: null });
    await setQuery('arch');
    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );

    await advance(SERVER_DEFAULT_RETRY_AFTER_SECONDS * 1000 + 100);
    await waitFor(() => expect(callTimes).toHaveLength(2));
    await advance(3100);
    await waitFor(() => expect(screen.getByTestId('command-palette-nav-file-arch')).not.toBeNull());
    expect(callTimes).toHaveLength(3);
    const [, refusedCall = 0, retryCall = 0] = callTimes;
    expect(retryCall - refusedCall).toBeGreaterThanOrEqual(3000);
  });

  test('a transient refusal while the index builds asks again after the wait it names', async () => {
    const advance = useFakeWarmingClock();
    const callTimes: number[] = [];
    stubBrainSearch((call) => {
      callTimes.push(Date.now());
      if (call === 1)
        return searchUnavailableResponse({ reason: 'index_building', retryAfterSeconds: 2 });
      if (call === 2)
        return searchUnavailableResponse({ reason: 'transient', retryAfterSeconds: 3 });
      return jsonResponse(JSON.stringify(ARCH_RESULT), { status: 200 });
    });

    await renderPalette({ bridge: null });
    await setQuery('arch');
    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );

    await advance(2100);
    await waitFor(() => expect(callTimes).toHaveLength(2));
    await advance(3100);
    await waitFor(() => expect(screen.getByTestId('command-palette-nav-file-arch')).not.toBeNull());
    expect(callTimes).toHaveLength(3);
    const [, transientCall = 0, retryCall = 0] = callTimes;
    expect(retryCall - transientCall).toBeGreaterThanOrEqual(3000);
  });

  test('a browser tab whose server answers with a web page shows no restart hint', async () => {
    pageListPages = new Set(['arch-notes']);
    globalThis.fetch = vi.fn((input: unknown) =>
      Promise.resolve(
        isBrainSearch(input)
          ? shellPage()
          : jsonResponse(JSON.stringify({ items: [] }), { status: 200 }),
      ),
    ) as never;

    await renderPalette({ bridge: null });
    await setQuery('arch');

    await screen.findByTestId('command-palette-search-hint-failed');
    expect(screen.queryByTestId('command-palette-search-hint-server-outdated')).toBeNull();
    expect(screen.queryByRole('button', { name: OUTDATED_RESTART_LABEL })).toBeNull();
    expect(screen.queryByTestId('outdated-server-restart')).toBeNull();
  });

  describe('without a project id', () => {
    const brainIdUnavailableLog = JSON.stringify({
      event: 'brain-api-unavailable',
      reason: 'no-project-id',
    });

    beforeEach(() => {
      window.history.pushState({}, '', '/projects/acme/notes');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.useRealTimers();
      window.history.pushState({}, '', '/');
      setBrowserBrainId(null);
      vi.restoreAllMocks();
    });

    function brainSearchCalls(): number {
      const fetchMock = globalThis.fetch as unknown as { mock: { calls: unknown[][] } };
      return fetchMock.mock.calls.filter((call) => String(call[0]).includes('/v1/brains/')).length;
    }

    function typeQueryWithFakeTimers(value: string): void {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      fireEvent.change(screen.getByLabelText('Command search'), { target: { value } });
    }

    async function advance(ms: number): Promise<void> {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }

    test('search ends in the error state after a bounded wait, never as a warming index', async () => {
      await renderPalette({ bridge: null });
      typeQueryWithFakeTimers('zebra');

      await advance(0);
      expect(screen.queryByText('Try again later.')).toBeNull();
      await advance(10_000);

      expect(screen.queryByText('Try again later.')).not.toBeNull();
      expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();
      expect(brainSearchCalls()).toBe(0);
    });

    test('a project id that arrives during the bounded wait runs the search', async () => {
      globalThis.fetch = vi.fn((input: unknown) =>
        Promise.resolve(
          jsonResponse(
            JSON.stringify(
              String(input).endsWith('/v1/brains/acme-id/search')
                ? { items: [{ kind: 'document', path: 'zebra', title: 'Zebra page' }] }
                : { items: [] },
            ),
            { status: 200 },
          ),
        ),
      ) as never;
      await renderPalette({ bridge: null });
      typeQueryWithFakeTimers('zebra');

      await advance(0);
      expect(console.warn).toHaveBeenCalledWith(brainIdUnavailableLog);
      expect(brainSearchCalls()).toBe(0);
      setBrowserBrainId('acme-id');
      await advance(1000);
      vi.useRealTimers();

      await screen.findByTestId('command-palette-nav-file-zebra');
      expect(screen.queryByText('Try again later.')).toBeNull();
    });

    test('the page-name fallback list stays visible while search has no project id and after it settles', async () => {
      pageListPages = new Set(['arch-notes']);
      await renderPalette({ bridge: null });
      typeQueryWithFakeTimers('arch');

      await advance(0);
      expect(screen.getByTestId('command-palette-nav-file-arch-notes')).not.toBeNull();
      await advance(10_000);

      expect(screen.getByTestId('command-palette-nav-file-arch-notes')).not.toBeNull();
      expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(brainIdUnavailableLog);
      expect(brainSearchCalls()).toBe(0);
    });
  });

  test('fixed command rows match multi-word queries whose terms are not adjacent', async () => {
    await renderPalette({ bridge: createBridge() });

    await setQuery('report bug');
    expect(screen.getByTestId('command-palette-report-bug').textContent).toContain('Report a bug');

    await setQuery('bug report');
    expect(screen.queryByTestId('command-palette-report-bug')).not.toBeNull();

    await setQuery('report zzzznomatch');
    expect(screen.queryByTestId('command-palette-report-bug')).toBeNull();
  });

  test('a command whose label matches leads a command that matched only a keyword', async () => {
    pageListLoading = true;
    await renderPalette({ bridge: createBridge() });

    await setQuery('folder');

    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );
    const commandIds = screen
      .getAllByRole('option')
      .map((option) => option.getAttribute('data-testid'))
      .filter((id) => id?.startsWith('command-palette-'));
    expect(commandIds).toContain('command-palette-rename');
    expect(commandIds).toContain('command-palette-new-folder');
    expect(commandIds.indexOf('command-palette-new-folder')).toBeLessThan(
      commandIds.indexOf('command-palette-rename'),
    );
    expect(screen.queryByTestId('command-palette-search-hint-empty')).toBeNull();
  });

  test('within a group, label matches lead keyword-only matches', async () => {
    await renderPalette({ bridge: createBridge() });

    await setQuery('copy');

    const commandIds = screen
      .getAllByRole('option')
      .map((option) => option.getAttribute('data-testid'));
    expect(commandIds[0]).toBe('command-palette-copy-full-path');
    expect(commandIds).toContain('command-palette-duplicate');
    expect(commandIds.indexOf('command-palette-copy-relative-path')).toBeLessThan(
      commandIds.indexOf('command-palette-duplicate'),
    );
  });

  test('open-with-AI rows match multi-word queries spanning the label and its keywords', async () => {
    await renderPalette({ bridge: createBridge() });

    await setQuery('open cursor');
    expect(screen.queryByTestId('command-palette-open-in-cursor')).not.toBeNull();
    expect(screen.queryByTestId('command-palette-open-in-claude-code')).toBeNull();
  });

  test('selecting a name-only media row opens the asset preview route', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse(
          JSON.stringify({
            items: [{ kind: 'asset', path: 'assets/photo.png', title: 'photo.png' }],
          }),
          { status: 200 },
        ),
      ),
    ) as never;
    await renderPalette({ bridge: null });
    await setQuery('photo');

    fireEvent.click(await screen.findByTestId('command-palette-nav-file-assets/photo.png'));

    expect(window.location.hash).toBe('#/__asset__/assets/photo.png');
  });

  test('selecting a name-only editable text row keeps the document route', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse(
          JSON.stringify({ items: [{ kind: 'asset', path: 'src/index.ts', title: 'index.ts' }] }),
          { status: 200 },
        ),
      ),
    ) as never;
    pageListTextFilePaths = ['src/index.ts'];
    await renderPalette({ bridge: null });
    await setQuery('index');

    fireEvent.click(await screen.findByTestId('command-palette-nav-file-src/index.ts'));

    expect(window.location.hash).toBe('#/src/index.ts');
  });

  test('selecting a listed asset hit with no extension opens the asset preview route', async () => {
    pageListAssetPaths = new Set(['scans/receipt']);
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse(
          JSON.stringify({ items: [{ kind: 'asset', path: 'scans/receipt', title: 'receipt' }] }),
          { status: 200 },
        ),
      ),
    ) as never;
    await renderPalette({ bridge: null });
    await setQuery('receipt');

    fireEvent.click(await screen.findByTestId('command-palette-nav-file-scans/receipt'));

    expect(window.location.hash).toBe('#/__asset__/scans/receipt');
  });

  test('selecting a page hit the page list has not caught up with keeps the document route', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse(
          JSON.stringify({ items: [{ kind: 'document', path: 'notes/fresh', title: 'Fresh' }] }),
          { status: 200 },
        ),
      ),
    ) as never;
    await renderPalette({ bridge: null });
    await setQuery('fresh');

    fireEvent.click(await screen.findByTestId('command-palette-nav-file-notes/fresh'));

    expect(window.location.hash).toBe('#/notes/fresh');
  });

  test('selecting an mdx page hit keeps the document route', async () => {
    pageListPages = new Set(['guide']);
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse(
          JSON.stringify({ items: [{ kind: 'document', path: 'guide.mdx', title: 'Guide' }] }),
          { status: 200 },
        ),
      ),
    ) as never;
    await renderPalette({ bridge: null });
    await setQuery('guide');

    fireEvent.click(await screen.findByTestId('command-palette-nav-file-guide.mdx'));

    expect(window.location.hash).toBe('#/guide.mdx');
  });
});

describe('NavigationItem path subtitle', () => {
  beforeEach(() => {
    cleanup();
  });

  test('a file result row renders its path so same-named siblings are distinguishable', async () => {
    const { NavigationItem } = await import('./CommandPalette');
    const fileA = {
      kind: 'file' as const,
      path: 'reports/q3/data.csv',
      name: 'data.csv',
      title: 'data.csv',
    };
    const fileB = {
      kind: 'file' as const,
      path: 'exports/legacy/data.csv',
      name: 'data.csv',
      title: 'data.csv',
    };
    render(
      <>
        <NavigationItem entry={fileA as never} query="data.csv" onSelect={() => {}} />
        <NavigationItem entry={fileB as never} query="data.csv" onSelect={() => {}} />
      </>,
    );

    const rowA = screen.getByTestId('command-palette-nav-file-reports/q3/data.csv');
    const rowB = screen.getByTestId('command-palette-nav-file-exports/legacy/data.csv');
    expect(rowA.textContent).toContain('reports/q3/data.csv');
    expect(rowB.textContent).toContain('exports/legacy/data.csv');
  });

  test('a file name with a bidi override shows escaped in its title and path', async () => {
    const { NavigationItem } = await import('./CommandPalette');
    const rlo = String.fromCodePoint(0x202e);
    const shown = `${String.fromCharCode(92)}u202e`;
    const path = `bills/inv${rlo}fdp.exe`;
    render(
      <>
        <NavigationItem
          entry={{
            kind: 'file' as const,
            path,
            name: `inv${rlo}fdp.exe`,
            title: `inv${rlo}fdp.exe`,
          }}
          query="inv"
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{ kind: 'folder' as const, path: `dir${rlo}x`, name: `dir${rlo}x` }}
          onSelect={() => {}}
        />
      </>,
    );

    const row = screen.getByTestId(`command-palette-nav-file-${path}`);
    expect(row.textContent).toContain(`inv${shown}fdp.exe`);
    expect(row.textContent).toContain(`bills/inv${shown}fdp.exe`);
    expect(screen.getByTestId(`command-palette-nav-folder-dir${rlo}x`).textContent).toContain(
      `dir${shown}x`,
    );
    expect(document.body.textContent).not.toContain(rlo);
  });

  test('file and folder rows render sidebar-aligned icons and extension badges', async () => {
    const { NavigationItem } = await import('./CommandPalette');
    render(
      <>
        <NavigationItem
          entry={{ kind: 'file' as const, path: 'notes/readme.md', name: 'readme.md' }}
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{
            kind: 'file' as const,
            path: 'docs/component.mdx',
            name: 'component.mdx',
            docExt: '.mdx',
          }}
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{
            kind: 'file' as const,
            path: 'assets/photo.png',
            name: 'photo.png',
            bodyIndexed: false,
          }}
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{
            kind: 'file' as const,
            path: 'media/demo.mp4',
            name: 'demo.mp4',
            bodyIndexed: false,
          }}
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{
            kind: 'file' as const,
            path: 'audio/theme.mp3',
            name: 'theme.mp3',
            bodyIndexed: false,
          }}
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{
            kind: 'file' as const,
            path: 'src/index.ts',
            name: 'index.ts',
            bodyIndexed: false,
          }}
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{
            kind: 'file' as const,
            path: 'recents/screenshot.png',
            name: 'screenshot.png',
          }}
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{ kind: 'folder' as const, path: 'docs', name: 'docs' }}
          onSelect={() => {}}
        />
      </>,
    );

    const markdownRow = screen.getByTestId('command-palette-nav-file-notes/readme.md');
    expect(markdownRow.querySelector('[data-testid="file-entry-icon-markdown"]')).not.toBeNull();
    expect(markdownRow.querySelector('[data-testid="file-entry-extension-badge"]')).toBeNull();

    const mdxRow = screen.getByTestId('command-palette-nav-file-docs/component.mdx');
    expect(mdxRow.querySelector('[data-testid="file-entry-icon-markdown"]')).not.toBeNull();
    expect(mdxRow.textContent).toContain('MDX');

    const pngRow = screen.getByTestId('command-palette-nav-file-assets/photo.png');
    expect(pngRow.querySelector('[data-testid="file-entry-icon-image"]')).not.toBeNull();
    expect(pngRow.textContent).toContain('PNG');

    const videoRow = screen.getByTestId('command-palette-nav-file-media/demo.mp4');
    expect(videoRow.querySelector('[data-testid="file-entry-icon-video"]')).not.toBeNull();
    expect(videoRow.textContent).toContain('MP4');

    const audioRow = screen.getByTestId('command-palette-nav-file-audio/theme.mp3');
    expect(audioRow.querySelector('[data-testid="file-entry-icon-audio"]')).not.toBeNull();
    expect(audioRow.textContent).toContain('MP3');

    const genericFileRow = screen.getByTestId('command-palette-nav-file-src/index.ts');
    expect(genericFileRow.querySelector('[data-testid="file-entry-icon-file"]')).not.toBeNull();
    expect(genericFileRow.querySelector('[data-testid="file-entry-icon-image"]')).toBeNull();
    expect(genericFileRow.textContent).toContain('TS');

    const recentPngRow = screen.getByTestId('command-palette-nav-file-recents/screenshot.png');
    expect(recentPngRow.querySelector('[data-testid="file-entry-icon-image"]')).not.toBeNull();
    expect(recentPngRow.querySelector('[data-testid="file-entry-icon-markdown"]')).toBeNull();

    const folderRow = screen.getByTestId('command-palette-nav-folder-docs');
    expect(folderRow.querySelector('[data-file-entry-icon="folder"]')).not.toBeNull();
    expect(folderRow.querySelector('[data-testid="file-entry-extension-badge"]')).toBeNull();
  });
});

const { ID_BACKED } = await import('@/lib/command-menu-parity.test-helper');

describe('Cmd+K menu-parity backfill', () => {
  let busActions: string[];
  let unsubscribeBus: (() => void) | null = null;

  beforeEach(() => {
    cleanup();
    __resetLocalMenuActionBusForTests();
    __resetViewMenuStateForTests();
    activeDocName = 'docs/active';
    activeTarget = { kind: 'doc', docName: 'docs/active' };
    pageListLoading = false;
    window.location.hash = '';
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse(JSON.stringify({ items: [] }), { status: 200 })),
    ) as never;
    setViewMenuState({
      sidebarVisible: true,
      docPanelVisible: true,
      terminalVisible: true,
      terminalPlacement: 'bottom',
      terminalLive: true,
    });
    busActions = [];
    unsubscribeBus = subscribeLocalMenuAction(OK_MENU_ACTIONS, (action) => busActions.push(action));
  });

  afterEach(() => {
    unsubscribeBus?.();
    unsubscribeBus = null;
    __resetLocalMenuActionBusForTests();
    __resetViewMenuStateForTests();
    __resetDocIdentityCapabilityStoreForTests();
    __resetFileOpsCapabilityStoreForTests();
  });

  test('Duplicate greys with its reason when the server does not offer it', async () => {
    setStoreOwnsDocIdentity(true);
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, duplicate: false }, true);
    await renderPalette();
    await setQuery('duplicate');

    const row = (await screen.findByTestId('command-palette-duplicate')) as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    expect(row.getAttribute('aria-label')).toBe(duplicateUnavailableMessage());
    expect(row.textContent).toContain(duplicateUnavailableHint());

    fireEvent.click(row);
    expect(busActions).not.toContain('duplicate');
  });

  test("Rename carries its own reason, not Duplicate's, when the server withholds it", async () => {
    setStoreOwnsDocIdentity(true);
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, rename: false }, true);
    await renderPalette();
    await setQuery('rename');

    const row = (await screen.findByTestId('command-palette-rename')) as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    expect(row.getAttribute('aria-label')).toBe('Rename is unavailable on this server');
    expect(row.getAttribute('aria-label')).not.toBe(duplicateUnavailableMessage());
    expect(row.textContent).toContain(duplicateUnavailableHint());
  });

  test('an asset target greys Duplicate when the server offers Duplicate but not asset Duplicate', async () => {
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, assetDuplicate: false }, false);
    await renderPalette();
    activeTarget = { kind: 'asset', assetPath: 'img/john.png' };
    await setQuery('duplicate');

    const row = (await screen.findByTestId('command-palette-duplicate')) as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    expect(row.getAttribute('aria-label')).toBe(duplicateUnavailableMessage());
    expect(row.textContent).toContain(duplicateUnavailableHint());

    fireEvent.click(row);
    expect(busActions).not.toContain('duplicate');
  });

  test('an asset target duplicates on a server that offers asset Duplicate without Duplicate', async () => {
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, duplicate: false }, false);
    await renderPalette();
    activeTarget = { kind: 'asset', assetPath: 'img/john.png' };
    await setQuery('duplicate');

    const row = (await screen.findByTestId('command-palette-duplicate')) as HTMLButtonElement;
    expect(row.disabled).toBe(false);
    expect(row.getAttribute('aria-label')).toBeNull();

    fireEvent.click(row);
    expect(busActions).toContain('duplicate');
  });

  test('a document target keeps Duplicate on a server without asset Duplicate', async () => {
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, assetDuplicate: false }, false);
    await renderPalette();
    await setQuery('duplicate');

    const row = (await screen.findByTestId('command-palette-duplicate')) as HTMLButtonElement;
    expect(row.disabled).toBe(false);
    expect(row.getAttribute('aria-label')).toBeNull();
  });

  test('Duplicate stays actionable and unlabelled on a disk-backed server', async () => {
    await renderPalette();
    await setQuery('duplicate');

    const row = (await screen.findByTestId('command-palette-duplicate')) as HTMLButtonElement;
    expect(row.disabled).toBe(false);
    expect(row.getAttribute('aria-label')).toBeNull();
    expect(row.textContent).not.toContain(duplicateUnavailableHint());

    fireEvent.click(row);
    expect(busActions).toContain('duplicate');
  });

  for (const { testid, query, id } of ID_BACKED) {
    test(`AC1: "${id}" renders on query and emits on the bus`, async () => {
      await renderPalette({ bridge: createBridge() });
      await setQuery(query);
      const row = screen.getByTestId(testid);
      expect(row).not.toBeNull();
      fireEvent.click(row);
      expect(busActions).toContain(id);
    });
  }

  test('navigation-history rows expose their native platform shortcuts on desktop', async () => {
    await renderPalette({ bridge: createBridge() });

    await setQuery('back');
    expect(screen.getByTestId('command-palette-navigate-back').textContent).toMatch(/⌘ \[|Alt ←/);

    await setQuery('forward');
    expect(screen.getByTestId('command-palette-navigate-forward').textContent).toMatch(
      /⌘ \]|Alt →/,
    );
  });

  test('each pane toggle row wears the glyph its header pane button wears', async () => {
    await renderPalette({ bridge: createBridge() });

    await setQuery('agents');
    const agents = screen.getByTestId('command-palette-toggle-agent-panel').querySelector('svg');
    expect(agents?.classList.contains('lucide-sparkles')).toBe(true);

    await setQuery('hide terminal');
    const terminal = screen.getByTestId('command-palette-toggle-terminal').querySelector('svg');
    expect(terminal?.classList.contains('lucide-square-terminal')).toBe(true);
  });

  test('AC1: check-for-updates invokes bridge.update.checkNow', async () => {
    const { bridge } = await renderPalette({ bridge: createBridge() });
    await setQuery('check for updates');
    fireEvent.click(screen.getByTestId('command-palette-check-for-updates'));
    await waitFor(() => expect(bridge?.update.checkNow).toHaveBeenCalledTimes(1));
  });

  test('AC1: set-up-integrations invokes bridge.mcpWiring.reconfigure', async () => {
    const { bridge } = await renderPalette({ bridge: createBridge() });
    await setQuery('set up openknowledge integrations');
    fireEvent.click(screen.getByTestId('command-palette-set-up-integrations'));
    await waitFor(() => expect(bridge?.mcpWiring.reconfigure).toHaveBeenCalledTimes(1));
  });

  test('Documentation opens the OpenKnowledge docs', async () => {
    const bridge = createBridge();
    await renderPalette({ bridge });
    await setQuery('documentation');
    fireEvent.click(screen.getByTestId('command-palette-open-docs'));
    expect(bridge.shell.openExternal).toHaveBeenCalledWith('https://openknowledge.com/docs');
  });

  test('AC1: OpenKnowledge on GitHub opens the repository URL', async () => {
    const { bridge } = await renderPalette({ bridge: createBridge() });
    await setQuery('github');
    fireEvent.click(screen.getByTestId('command-palette-open-github'));
    expect(bridge?.shell.openExternal).toHaveBeenCalledWith(
      'https://github.com/inkeep/openknowledge',
    );
  });

  test('AC1: OpenKnowledge on GitHub falls back to window.open on the web host', async () => {
    const openSpy = vi.fn(() => null);
    const originalOpen = window.open;
    window.open = openSpy as unknown as typeof window.open;
    try {
      await renderPalette({ bridge: null });
      await setQuery('github');
      fireEvent.click(screen.getByTestId('command-palette-open-github'));
      expect(openSpy).toHaveBeenCalledWith(
        'https://github.com/inkeep/openknowledge',
        '_blank',
        'noopener,noreferrer',
      );
    } finally {
      window.open = originalOpen;
    }
  });

  test('AC1: with no prop bridge, GitHub takes the web fallback and never the ambient window.okDesktop', async () => {
    const openSpy = vi.fn(() => null);
    const ambientOpenExternal = vi.fn(() => Promise.resolve());
    const originalOpen = window.open;
    window.open = openSpy as unknown as typeof window.open;
    (window as { okDesktop?: unknown }).okDesktop = {
      config: { ...createBridge().config, mode: 'editor' },
      shell: { openExternal: ambientOpenExternal },
    };
    try {
      await renderPalette({ bridge: null });
      await setQuery('github');
      fireEvent.click(screen.getByTestId('command-palette-open-github'));
      expect(openSpy).toHaveBeenCalledWith(
        'https://github.com/inkeep/openknowledge',
        '_blank',
        'noopener,noreferrer',
      );
      expect(ambientOpenExternal).not.toHaveBeenCalled();
    } finally {
      window.open = originalOpen;
      delete (window as { okDesktop?: unknown }).okDesktop;
    }
  });

  test('AC3: web host shows host-agnostic toggles but hides desktop-only commands', async () => {
    await renderPalette({ bridge: null });

    await setQuery('sidebar');
    expect(screen.queryByTestId('command-palette-toggle-sidebar')).not.toBeNull();
    await setQuery('expand all');
    expect(screen.queryByTestId('command-palette-expand-all-tree')).not.toBeNull();

    await setQuery('new terminal');
    expect(screen.queryByTestId('command-palette-new-terminal')).toBeNull();
    await setQuery('check for updates');
    expect(screen.queryByTestId('command-palette-check-for-updates')).toBeNull();
    await setQuery('rename');
    expect(screen.queryByTestId('command-palette-rename')).toBeNull();
    await setQuery('back');
    expect(screen.queryByTestId('command-palette-navigate-back')).toBeNull();
    await setQuery('forward');
    expect(screen.queryByTestId('command-palette-navigate-forward')).toBeNull();
  });

  test('AC5: the sidebar toggle label reflects view-menu-state', async () => {
    setViewMenuState({ sidebarVisible: true });
    await renderPalette({ bridge: createBridge() });
    await setQuery('sidebar');
    expect(screen.getByTestId('command-palette-toggle-sidebar').textContent).toContain(
      'Hide sidebar',
    );

    cleanup();
    setViewMenuState({ sidebarVisible: false });
    await renderPalette({ bridge: createBridge() });
    await setQuery('sidebar');
    expect(screen.getByTestId('command-palette-toggle-sidebar').textContent).toContain(
      'Show sidebar',
    );
  });

  test('AC5: doc-panel and terminal toggle labels reflect view-menu-state', async () => {
    setViewMenuState({ docPanelVisible: true, terminalVisible: true });
    await renderPalette({ bridge: createBridge() });
    await setQuery('document panel');
    expect(screen.getByTestId('command-palette-toggle-doc-panel').textContent).toContain(
      'Hide document panel',
    );
    await setQuery('hide terminal');
    expect(screen.getByTestId('command-palette-toggle-terminal').textContent).toContain(
      'Hide Terminal',
    );

    cleanup();
    setViewMenuState({ docPanelVisible: false, terminalVisible: false });
    await renderPalette({ bridge: createBridge() });
    await setQuery('document panel');
    expect(screen.getByTestId('command-palette-toggle-doc-panel').textContent).toContain(
      'Show document panel',
    );
    await setQuery('show terminal');
    expect(screen.getByTestId('command-palette-toggle-terminal').textContent).toContain(
      'Show Terminal',
    );
  });

  test('a browser window offers to move the editor and not to hide it', async () => {
    await renderPalette({ bridge: null });
    await setQuery('editor');
    const rows = screen.getAllByRole('option').map((row) => row.textContent ?? '');
    expect(rows.some((row) => row.includes('Move Editor to'))).toBe(true);
    expect(rows.filter((row) => /(Show|Hide) Editor/.test(row))).toEqual([]);
  });

  test('terminal placement label and action invert with the current home', async () => {
    setViewMenuState({ terminalPlacement: 'bottom' });
    await renderPalette({ bridge: createBridge() });
    await setQuery('move terminal');
    const moveRight = screen.getByTestId('command-palette-move-terminal');
    expect(moveRight.textContent).toContain('Move Terminal to right');
    fireEvent.click(moveRight);
    expect(busActions).toContain('move-terminal');

    cleanup();
    setViewMenuState({ terminalPlacement: 'right' });
    await renderPalette({ bridge: createBridge() });
    await setQuery('move terminal');
    expect(screen.getByTestId('command-palette-move-terminal').textContent).toContain(
      'Move Terminal to bottom',
    );
  });

  test('AC5: the Terminal toggle stays reachable by its established queries', async () => {
    setViewMenuState({ terminalVisible: false });
    await renderPalette({ bridge: createBridge() });
    for (const query of [
      'terminal',
      'show terminal',
      'hide terminal',
      'toggle terminal',
      'bottom dock',
      'toggle bottom dock',
      'shell',
    ]) {
      await setQuery(query);
      expect(
        screen.queryByTestId('command-palette-toggle-terminal'),
        `query "${query}" should surface the Terminal toggle`,
      ).not.toBeNull();
    }
  });

  test('PTY-less and incomplete desktop bridges hide every PTY-backed palette command', async () => {
    const terminalCommands = [
      ['show terminal', 'toggle-terminal'],
      ['new terminal', 'new-terminal'],
      ['move terminal', 'move-terminal'],
      ['kill terminal', 'kill-terminal'],
    ] as const;

    setViewMenuState({ terminalLive: true });
    await renderPalette({ bridge: createBridge({ ptyAvailable: false }) });
    for (const [query, id] of terminalCommands) {
      await setQuery(query);
      expect(screen.queryByTestId(`command-palette-${id}`)).toBeNull();
    }

    cleanup();
    await renderPalette({ bridge: createBridge({ terminalAvailable: false }) });
    for (const [query, id] of terminalCommands) {
      await setQuery(query);
      expect(screen.queryByTestId(`command-palette-${id}`)).toBeNull();
    }
  });

  test('AC5: kill-terminal is search-visible only when a terminal is live', async () => {
    setViewMenuState({ terminalLive: true });
    await renderPalette({ bridge: createBridge() });
    await setQuery('kill terminal');
    expect(screen.queryByTestId('command-palette-kill-terminal')).not.toBeNull();

    cleanup();
    setViewMenuState({ terminalLive: false });
    await renderPalette({ bridge: createBridge() });
    await setQuery('kill terminal');
    expect(screen.queryByTestId('command-palette-kill-terminal')).toBeNull();
  });

  test('"close terminal" puts the reversible row ahead of the destructive one', async () => {
    setViewMenuState({ terminalLive: true });
    await renderPalette({ bridge: createBridge() });
    await setQuery('close terminal');

    const reversible = screen.getByTestId('command-palette-toggle-terminal');
    const destructive = screen.getByTestId('command-palette-kill-terminal');

    const reversibleComesFirst =
      reversible.compareDocumentPosition(destructive) & Node.DOCUMENT_POSITION_FOLLOWING;
    expect(reversibleComesFirst).toBeTruthy();
  });

  test('AC7: contextual commands gate on the active editor target', async () => {
    await renderPalette({ bridge: createBridge(), docName: null });
    await setQuery('rename');
    expect(screen.queryByTestId('command-palette-rename')).toBeNull();
    await setQuery('duplicate');
    expect(screen.queryByTestId('command-palette-duplicate')).toBeNull();

    cleanup();
    await renderPalette({ bridge: createBridge(), docName: 'docs/thing' });
    await setQuery('rename');
    expect(screen.queryByTestId('command-palette-rename')).not.toBeNull();
    await setQuery('duplicate');
    expect(screen.queryByTestId('command-palette-duplicate')).not.toBeNull();

    activeTarget = { kind: 'asset', assetPath: 'img.png' };
    await setQuery('');
    await setQuery('duplicate');
    expect(screen.queryByTestId('command-palette-duplicate')).not.toBeNull();
    await setQuery('rename');
    expect(screen.queryByTestId('command-palette-rename')).not.toBeNull();

    for (const target of [
      { kind: 'skill-file', scope: 'project', name: 'demo', path: 'scripts/run.py' },
      { kind: 'large-file', docName: 'notes/huge', size: 20_000_000, limit: 10_000_000 },
    ]) {
      activeTarget = target;
      await setQuery('');
      await setQuery('duplicate');
      expect({
        kind: target.kind,
        duplicate: screen.queryByTestId('command-palette-duplicate'),
      }).toEqual({
        kind: target.kind,
        duplicate: null,
      });
      await setQuery('rename');
      expect(screen.queryByTestId('command-palette-rename')).not.toBeNull();
    }

    activeTarget = { kind: 'folder', folderPath: 'docs/notes' };
    await setQuery('');
    await setQuery('duplicate');
    expect(screen.queryByTestId('command-palette-duplicate')).not.toBeNull();
  });

  test('AC8: backfilled rows do not render on empty open', async () => {
    await renderPalette({ bridge: createBridge() });
    expect(screen.queryByTestId('command-palette-rename')).toBeNull();
    expect(screen.queryByTestId('command-palette-toggle-sidebar')).toBeNull();
    expect(screen.queryByTestId('command-palette-check-for-updates')).toBeNull();
    expect(screen.queryByTestId('command-palette-new-terminal')).toBeNull();
  });
});

describe('CommandPalette ⌘K — overlay gate', () => {
  beforeEach(() => {
    cleanup();
    activeDocName = 'docs/active';
    activeTarget = { kind: 'doc', docName: 'docs/active' };
    pageListLoading = false;
    commandDialogProps = [];
    window.location.hash = '';
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse(JSON.stringify({ items: [] }), { status: 200 })),
    ) as never;
  });

  function pressCommandK() {
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true });
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true });
  }

  function pressCommandP() {
    fireEvent.keyDown(document.body, { key: 'p', metaKey: true });
    fireEvent.keyDown(document.body, { key: 'p', ctrlKey: true });
  }

  test('closes itself on ⌘K while it is the open layer', async () => {
    const { onOpenChange } = await renderPalette({ bridge: createBridge() });

    pressCommandK();

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('does not open on ⌘K while another dialog owns the keyboard', async () => {
    const { Dialog, DialogContent, DialogDescription, DialogTitle } = await import(
      '@/components/ui/dialog'
    );
    const { CommandPalette } = await import('./CommandPalette');
    const onOpenChange = vi.fn(() => {});
    render(
      <>
        <CommandPalette bridge={createBridge() as never} open={false} onOpenChange={onOpenChange} />
        <Dialog open>
          <DialogContent>
            <DialogTitle>Settings</DialogTitle>
            <DialogDescription>Settings body</DialogDescription>
          </DialogContent>
        </Dialog>
      </>,
    );
    await waitFor(() => expect(screen.getByRole('dialog')).not.toBeNull());

    pressCommandK();

    expect(onOpenChange).not.toHaveBeenCalled();
  });

  test('opens on ⌘K with nothing else open', async () => {
    const { CommandPalette } = await import('./CommandPalette');
    const onOpenChange = vi.fn(() => {});
    render(
      <CommandPalette bridge={createBridge() as never} open={false} onOpenChange={onOpenChange} />,
    );

    pressCommandK();

    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  test('opens on ⌘P with nothing else open', async () => {
    const { CommandPalette } = await import('./CommandPalette');
    const onOpenChange = vi.fn(() => {});
    render(
      <CommandPalette bridge={createBridge() as never} open={false} onOpenChange={onOpenChange} />,
    );

    pressCommandP();

    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  test('closes itself on ⌘P while it is the open layer', async () => {
    const { onOpenChange } = await renderPalette({ bridge: createBridge() });

    pressCommandP();

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('suppresses the browser default on the palette chord even when another dialog owns the keyboard', async () => {
    const { Dialog, DialogContent, DialogDescription, DialogTitle } = await import(
      '@/components/ui/dialog'
    );
    const { CommandPalette } = await import('./CommandPalette');
    const onOpenChange = vi.fn(() => {});
    render(
      <>
        <CommandPalette bridge={createBridge() as never} open={false} onOpenChange={onOpenChange} />
        <Dialog open>
          <DialogContent>
            <DialogTitle>Settings</DialogTitle>
            <DialogDescription>Settings body</DialogDescription>
          </DialogContent>
        </Dialog>
      </>,
    );
    await waitFor(() => expect(screen.getByRole('dialog')).not.toBeNull());

    const cmdP = new KeyboardEvent('keydown', {
      key: 'p',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    const ctrlP = new KeyboardEvent('keydown', {
      key: 'p',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    fireEvent(document.body, cmdP);
    fireEvent(document.body, ctrlP);

    expect(cmdP.defaultPrevented || ctrlP.defaultPrevented).toBe(true);
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});

describe('CommandPalette Open with AI on the host OS', () => {
  beforeEach(() => {
    cleanup();
    restrictHandoffTargetPlatforms({ codex: ['darwin', 'win32'] });
  });

  afterEach(() => {
    restrictHandoffTargetPlatforms({});
  });

  test('leaves out an app the host OS has no build for', async () => {
    await renderPalette({ bridge: { ...createBridge(), platform: 'linux' } });
    expect(screen.getByTestId('command-palette-open-in-cursor')).toBeTruthy();
    expect(screen.queryByTestId('command-palette-open-in-codex')).toBeNull();
  });

  test('lists the same app on a host OS it supports', async () => {
    await renderPalette({ bridge: { ...createBridge(), platform: 'darwin' } });
    expect(screen.getByTestId('command-palette-open-in-codex')).toBeTruthy();
  });

  test('keeps an app detected on the host listed and enabled even without an official build', async () => {
    installedAgentStates.codex = { installed: true };
    try {
      await renderPalette({ bridge: { ...createBridge(), platform: 'linux' } });
      const item = screen.getByTestId('command-palette-open-in-codex') as HTMLButtonElement;
      expect(item.disabled).toBe(false);
    } finally {
      installedAgentStates.codex = { installed: false };
    }
  });

  test('shows the Open with AI heading over the apps when the host OS has a build of them', async () => {
    restrictHandoffTargetPlatforms({
      'claude-code': ['darwin', 'win32'],
      codex: ['darwin', 'win32'],
      cursor: ['darwin', 'win32'],
    });
    await renderPalette({ bridge: { ...createBridge(), platform: 'darwin' } });
    const agentGroup = screen.getByRole('region', { name: 'Open with AI' });
    expect(within(agentGroup).getByRole('heading', { name: 'Open with AI' })).toBeTruthy();
    expect(within(agentGroup).getByTestId('command-palette-open-in-codex')).toBeTruthy();
  });

  test('shows no Open with AI heading when the host OS has a build of none of the apps', async () => {
    restrictHandoffTargetPlatforms({
      'claude-code': ['darwin', 'win32'],
      codex: ['darwin', 'win32'],
      cursor: ['darwin', 'win32'],
    });
    await renderPalette({ bridge: { ...createBridge(), platform: 'linux' } });
    expect(screen.queryByRole('region', { name: 'Open with AI' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Open with AI' })).toBeNull();
  });
});

expectPageListDoublesToConform('usePageList');
