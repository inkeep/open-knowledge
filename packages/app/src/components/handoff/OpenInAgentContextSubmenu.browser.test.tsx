import type { HandoffTarget, InstallState } from '@inkeep/openknowledge-core';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { DropdownMenu, DropdownMenuContent } from '@/components/ui/base-dropdown-menu';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { TerminalLaunchProvider } from './TerminalLaunchContext';
import type { HandoffDispatchInput } from './useHandoffDispatch';

vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return {
    ...actual,
    useTheme: () => ({ resolvedTheme: 'light' }),
  };
});

const agentSetup = { offered: true, open: vi.fn() };
beforeEach(() => agentSetup.open.mockClear());

vi.doMock('@/components/settings/settings-page-opener', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/settings/settings-page-opener')>();
  return {
    ...actual,
    useSettingsPageOpener: () => (agentSetup.offered ? agentSetup.open : null),
  };
});

const threadLaunchCalls: HandoffDispatchInput[] = [];
const threadLaunchOpts: Array<
  { agent?: { source: string; id: string }; chooseAgent?: boolean } | undefined
> = [];
const callOrder: string[] = [];
vi.doMock('./useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./useHandoffDispatch')>();
  return {
    ...actual,
    startAgentThreadForInput: (
      input: HandoffDispatchInput,
      opts?: { agent?: { source: string; id: string }; chooseAgent?: boolean },
    ) => {
      callOrder.push('launch');
      threadLaunchCalls.push(input);
      threadLaunchOpts.push(opts);
    },
    openInstallUrl: () => Promise.resolve(),
  };
});

const readyInput: HandoffDispatchInput = {
  docContext: { relativePath: 'notes/today.md' },
  docPath: '/project/notes/today.md',
  projectDir: '/project',
};

const launchCalls: Array<{ input: HandoffDispatchInput; cli: string }> = [];

function installStates(
  overrides: Partial<Record<HandoffTarget, InstallState>> = {},
): Record<HandoffTarget, InstallState> {
  return {
    'claude-code': { installed: false, lastChecked: 1 },
    codex: { installed: true, lastChecked: 1 },
    cursor: { installed: null, lastChecked: 1 },
    ...overrides,
  };
}

async function renderSubmenu({
  input = readyInput,
  states = installStates(),
  withTerminal = false,
  onBeforeLaunch,
  open = true,
}: {
  input?: HandoffDispatchInput | null;
  states?: Record<HandoffTarget, InstallState>;
  withTerminal?: boolean;
  onBeforeLaunch?: () => void;
  open?: boolean;
} = {}) {
  const { OpenInAgentContextSubmenu } = await import('./OpenInAgentContextSubmenu');
  const dispatchCalls: Array<{ input: HandoffDispatchInput; target: HandoffTarget }> = [];
  const dispatch = vi.fn(async (target: HandoffTarget, nextInput: HandoffDispatchInput) => {
    dispatchCalls.push({ input: nextInput, target });
    return { ok: true as const };
  });

  const submenu = (
    <DropdownMenu open={true}>
      <DropdownMenuContent>
        <OpenInAgentContextSubmenu
          dispatch={dispatch}
          input={input}
          installStates={states}
          isElectronHost={true}
          onBeforeLaunch={onBeforeLaunch}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );

  renderWithI18n(
    withTerminal ? (
      <TerminalLaunchProvider
        value={{
          launchInTerminal: (i, cli) => launchCalls.push({ input: i, cli }),
          installedClis: {},
        }}
      >
        {submenu}
      </TerminalLaunchProvider>
    ) : (
      submenu
    ),
  );

  if (!open) return { dispatch, dispatchCalls, trigger: null };
  const trigger = await screen.findByRole('menuitem', { name: 'Open with AI' });
  await userEvent.hover(trigger);
  await waitFor(
    () => {
      expect(document.querySelector('[data-slot="dropdown-menu-sub-content"]')).toBeTruthy();
    },
    { timeout: 5000 },
  );

  return { dispatch, dispatchCalls, trigger };
}

describe('OpenInAgentContextSubmenu runtime behavior', () => {
  afterEach(() => {
    cleanup();
    agentSetup.offered = true;
    launchCalls.length = 0;
    threadLaunchCalls.length = 0;
    threadLaunchOpts.length = 0;
    callOrder.length = 0;
    if (typeof localStorage !== 'undefined') localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });

  test('renders only installed visible targets and dispatches the selected row', async () => {
    const { dispatchCalls } = await renderSubmenu();

    const trigger = document.querySelector('[data-slot="dropdown-menu-sub-trigger"]');
    expect(trigger?.textContent).toContain('Open with AI');
    expect(screen.getByTestId('file-tree-open-in-codex')).toBeTruthy();
    expect(screen.queryByTestId('file-tree-open-in-cursor') === null).toBe(true);
    expect(screen.queryByTestId('file-tree-open-in-claude-web-fallback') === null).toBe(true);

    await userEvent.click(screen.getByRole('menuitem', { name: 'Open with AI ChatGPT Desktop' }));

    expect(dispatchCalls).toEqual([{ input: readyInput, target: 'codex' }]);
  });

  test('keeps rows disabled with a No workspace label while input is missing', async () => {
    const { dispatch } = await renderSubmenu({ input: null });

    const codex = screen.getByRole('menuitem', {
      name: 'Open with AI ChatGPT Desktop, No workspace',
    });
    expect(codex.getAttribute('data-disabled')).toBe('');
    expect(codex.textContent).toContain('No workspace');

    await userEvent.click(codex, { force: true });

    expect(dispatch).not.toHaveBeenCalled();
  });

  test('renders an installed Claude row (no claude.ai fallback anywhere)', async () => {
    await renderSubmenu({
      states: installStates({
        'claude-code': { installed: true, lastChecked: 1 },
      }),
    });
    expect(screen.getByTestId('file-tree-open-in-claude-code')).toBeTruthy();
    expect(screen.queryByTestId('file-tree-open-in-claude-web-fallback') === null).toBe(true);
  });

  test('on the Cloud web app it offers no Configure agents row', async () => {
    agentSetup.offered = false;
    await renderSubmenu();

    expect(screen.queryByTestId('file-tree-open-in-settings')).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Configure agents' })).toBeNull();
  });

  test('on the Cloud web app, with nothing to open with, there is no Open with AI submenu', async () => {
    agentSetup.offered = false;
    await renderSubmenu({
      states: installStates({
        'claude-code': { installed: false, lastChecked: 1 },
        codex: { installed: false, lastChecked: 1 },
        cursor: { installed: false, lastChecked: 1 },
      }),
      open: false,
    });

    expect(screen.queryByRole('menuitem', { name: 'Open with AI' })).toBeNull();
  });

  test('hides the In-app section when nothing is enabled, keeping the Configure agents row', async () => {
    await renderSubmenu({
      states: installStates({
        'claude-code': { installed: false, lastChecked: 1 },
        codex: { installed: false, lastChecked: 1 },
        cursor: { installed: false, lastChecked: 1 },
      }),
    });
    expect(screen.queryByTestId('file-tree-open-in-thread')).toBeNull();
    expect(screen.queryByText('No installed agents found')).toBeNull();
    expect(screen.getByTestId('file-tree-open-in-settings')).toBeTruthy();
  });

  test('a per-agent row is disabled with a No workspace hint while input is missing', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    await renderSubmenu({ input: null });
    const row = screen.getByTestId('file-tree-open-in-thread-claude-acp');
    expect(row.getAttribute('data-disabled')).toBe('');
    expect(row.getAttribute('aria-label')).toBe('Ask Claude Agent, No workspace');
    await userEvent.click(row, { force: true });
    expect(threadLaunchCalls).toEqual([]);
  });

  test('registered agents render as one-click rows that launch that agent directly', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
    await renderSubmenu();

    expect(screen.queryByTestId('file-tree-open-in-thread')).toBeNull();
    const codexRow = screen.getByTestId('file-tree-open-in-thread-codex-acp');
    expect(codexRow.textContent).toContain('Codex');
    expect(codexRow.getAttribute('aria-label')).toBe('Ask Codex');

    await userEvent.click(screen.getByTestId('file-tree-open-in-thread-claude-acp'));
    expect(threadLaunchCalls).toEqual([readyInput]);
    expect(threadLaunchOpts).toEqual([{ agent: { source: 'registry', id: 'claude-acp' } }]);
  });

  test('the In app group is named "In app" and carries no maturity badge', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    await renderSubmenu();

    const group = document.querySelector<HTMLElement>(
      '[data-slot="dropdown-menu-group"][aria-label="In app"]',
    );
    expect(group).toBeTruthy();
    expect(group?.textContent).toContain('In app');
    expect(group?.textContent).not.toContain('Beta');
    expect(document.querySelector('[aria-label="In app (beta)"]')).toBeNull();
  });

  test('the Settings row opens Configure agents', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    await renderSubmenu();

    window.location.hash = '';
    await userEvent.click(screen.getByTestId('file-tree-open-in-settings'));
    expect(agentSetup.open).toHaveBeenCalledWith('agent-connections');
    expect(threadLaunchCalls).toEqual([]);
  });

  test('dismisses the host menu before launching a registered-agent row', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    await renderSubmenu({ onBeforeLaunch: () => callOrder.push('dismiss') });

    await userEvent.click(screen.getByTestId('file-tree-open-in-thread-claude-acp'));
    expect(callOrder).toEqual(['dismiss', 'launch']);
  });

  test('groups detected desktop apps under External apps and the CLI launch under Terminal', async () => {
    await renderSubmenu({ withTerminal: true });

    expect(screen.getByText('External apps')).toBeTruthy();
    expect(screen.getByText('Terminal')).toBeTruthy();
    expect(
      screen.getByText('Terminal').compareDocumentPosition(screen.getByText('External apps')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(document.querySelector('[data-slot="dropdown-menu-separator"]')).toBeTruthy();

    const terminalRow = screen.getByTestId('file-tree-open-in-terminal-claude');
    expect(terminalRow.textContent).toContain('Claude');
    expect(terminalRow.textContent).not.toContain('CLI');
    expect(terminalRow.getAttribute('aria-label')).toBe('Claude CLI');
    expect(screen.getByTestId('file-tree-open-in-terminal-codex').getAttribute('aria-label')).toBe(
      'Codex CLI',
    );
    expect(screen.getByTestId('file-tree-open-in-terminal-cursor').getAttribute('aria-label')).toBe(
      'Cursor CLI',
    );
  });

  test('terminal row launches via the terminal launcher and does not app-dispatch', async () => {
    const { dispatch } = await renderSubmenu({ withTerminal: true });

    await userEvent.click(screen.getByTestId('file-tree-open-in-terminal-codex'));

    expect(launchCalls).toEqual([{ input: readyInput, cli: 'codex' }]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  test('terminal row appends the No workspace hint to its accessible name and stays inert while input is missing', async () => {
    await renderSubmenu({ input: null, withTerminal: true });

    const terminalRow = screen.getByTestId('file-tree-open-in-terminal-claude');
    expect(terminalRow.getAttribute('aria-label')).toBe('Claude CLI, No workspace');
    expect(terminalRow.getAttribute('data-disabled')).toBe('');

    await userEvent.click(terminalRow, { force: true });
    expect(launchCalls).toEqual([]);
  });

  test('omits the Terminal section but keeps External apps when no terminal launcher is present', async () => {
    await renderSubmenu();

    expect(screen.getByText('External apps')).toBeTruthy();
    expect(screen.queryByText('Terminal')).toBeNull();
    expect(screen.queryByTestId('file-tree-open-in-terminal-claude')).toBeNull();
  });

  test('renders only the Terminal section (no In app, no External apps) when nothing else is enabled', async () => {
    await renderSubmenu({
      withTerminal: true,
      states: installStates({
        'claude-code': { installed: false, lastChecked: 1 },
        codex: { installed: false, lastChecked: 1 },
        cursor: { installed: false, lastChecked: 1 },
      }),
    });

    expect(screen.getByText('Terminal')).toBeTruthy();
    expect(screen.queryByText('External apps')).toBeNull();
    expect(screen.queryByText('In app')).toBeNull();
    expect(screen.getByTestId('file-tree-open-in-terminal-claude')).toBeTruthy();
    expect(document.querySelectorAll('[data-slot="dropdown-menu-separator"]').length).toBe(1);
  });
});
