import type { HandoffTarget, InstallState } from '@inkeep/openknowledge-core';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@/components/ui/base-context-menu';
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

vi.doMock('@/hooks/use-is-embedded', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-is-embedded')>();
  return {
    ...actual,
    useIsEmbedded: () => false,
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
vi.doMock('./useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./useHandoffDispatch')>();
  return {
    ...actual,
    startAgentThreadForInput: (
      input: HandoffDispatchInput,
      opts?: { agent?: { source: string; id: string }; chooseAgent?: boolean },
    ) => {
      threadLaunchCalls.push(input);
      threadLaunchOpts.push(opts);
    },
    openInstallUrl: () => Promise.resolve(),
  };
});

const readyInput: HandoffDispatchInput = {
  docContext: null,
  docPath: '',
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
}: {
  input?: HandoffDispatchInput | null;
  states?: Record<HandoffTarget, InstallState>;
  withTerminal?: boolean;
} = {}) {
  const { OpenInAgentEmptySpaceSubmenu } = await import('./OpenInAgentEmptySpaceSubmenu');
  const dispatchCalls: Array<{ input: HandoffDispatchInput; target: HandoffTarget }> = [];
  const dispatch = vi.fn(async (target: HandoffTarget, nextInput: HandoffDispatchInput) => {
    dispatchCalls.push({ input: nextInput, target });
    return { ok: true as const };
  });

  const menu = (
    <ContextMenu>
      <ContextMenuTrigger render={<span />}>Project files</ContextMenuTrigger>
      <ContextMenuContent>
        <OpenInAgentEmptySpaceSubmenu dispatch={dispatch} input={input} installStates={states} />
      </ContextMenuContent>
    </ContextMenu>
  );

  renderWithI18n(
    withTerminal ? (
      <TerminalLaunchProvider
        value={{
          launchInTerminal: (i, cli) => launchCalls.push({ input: i, cli }),
          installedClis: {},
        }}
      >
        {menu}
      </TerminalLaunchProvider>
    ) : (
      menu
    ),
  );

  await userEvent.click(screen.getByText('Project files'), { button: 'right' });
  await screen.findByRole('menu');

  return { dispatch, dispatchCalls };
}

async function openEmptySpaceSubmenu() {
  const trigger = screen.getByRole('menuitem', { name: 'Open with AI' });
  await userEvent.hover(trigger);
  await waitFor(
    () => {
      expect(document.querySelector('[data-slot="context-menu-sub-content"]')).toBeTruthy();
    },
    { timeout: 5000 },
  );
  return trigger;
}

describe('OpenInAgentEmptySpaceSubmenu runtime behavior', () => {
  afterEach(() => {
    cleanup();
    agentSetup.offered = true;
    launchCalls.length = 0;
    threadLaunchCalls.length = 0;
    threadLaunchOpts.length = 0;
    if (typeof localStorage !== 'undefined') localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });

  test('renders as a ContextMenu submenu, filters visible installed targets, and dispatches rows', async () => {
    const { dispatchCalls } = await renderSubmenu();
    const trigger = await openEmptySpaceSubmenu();

    expect(trigger.getAttribute('data-slot')).toBe('context-menu-sub-trigger');
    expect(document.querySelector('[data-slot="dropdown-menu-sub-trigger"]') === null).toBe(true);
    expect(screen.getByTestId('empty-space-open-in-codex')).toBeTruthy();
    expect(screen.queryByTestId('empty-space-open-in-cursor') === null).toBe(true);
    expect(screen.queryByTestId('empty-space-open-in-claude-web-fallback') === null).toBe(true);

    await userEvent.click(screen.getByRole('menuitem', { name: 'Open with AI ChatGPT Desktop' }));

    expect(dispatchCalls).toEqual([{ input: readyInput, target: 'codex' }]);
  });

  test('keeps rows disabled with a No workspace label while input is missing', async () => {
    const { dispatch } = await renderSubmenu({ input: null });
    await openEmptySpaceSubmenu();

    const codex = screen.getByRole('menuitem', {
      name: 'Open with AI ChatGPT Desktop, No workspace',
    });
    expect(codex.getAttribute('data-disabled')).toBe('');
    expect(codex.textContent).toContain('No workspace');

    await userEvent.click(codex, { force: true });

    expect(dispatch).not.toHaveBeenCalled();
  });

  test('on the Cloud web app it offers no Configure agents row', async () => {
    agentSetup.offered = false;
    await renderSubmenu();
    await openEmptySpaceSubmenu();

    expect(screen.queryByTestId('empty-space-open-in-settings')).toBeNull();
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
    await openEmptySpaceSubmenu();
    expect(screen.queryByTestId('empty-space-open-in-thread')).toBeNull();
    expect(screen.getByTestId('empty-space-open-in-settings')).toBeTruthy();
  });

  test('a per-agent row is disabled with a No workspace hint while input is missing', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    await renderSubmenu({ input: null });
    await openEmptySpaceSubmenu();
    const row = screen.getByTestId('empty-space-open-in-thread-claude-acp');
    expect(row.getAttribute('data-disabled')).toBe('');
    expect(row.getAttribute('aria-label')).toBe('Ask Claude Agent, No workspace');
    await userEvent.click(row, { force: true });
    expect(threadLaunchCalls).toEqual([]);
  });

  test('registered agents render as one-click rows that launch that agent directly', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    await renderSubmenu();
    await openEmptySpaceSubmenu();

    expect(screen.queryByTestId('empty-space-open-in-thread')).toBeNull();
    await userEvent.click(screen.getByTestId('empty-space-open-in-thread-claude-acp'));
    expect(threadLaunchCalls).toEqual([readyInput]);
    expect(threadLaunchOpts).toEqual([{ agent: { source: 'registry', id: 'claude-acp' } }]);
  });

  test('the In app group is named "In app" and carries no maturity badge', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    await renderSubmenu();
    await openEmptySpaceSubmenu();

    const group = document.querySelector<HTMLElement>(
      '[data-slot="context-menu-group"][aria-label="In app"]',
    );
    expect(group).toBeTruthy();
    expect(group?.textContent).toContain('In app');
    expect(group?.textContent).not.toContain('Beta');
    expect(document.querySelector('[aria-label="In app (beta)"]')).toBeNull();
  });

  test('the Settings row opens Configure agents', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    await renderSubmenu();
    await openEmptySpaceSubmenu();

    window.location.hash = '';
    await userEvent.click(screen.getByTestId('empty-space-open-in-settings'));
    expect(agentSetup.open).toHaveBeenCalledWith('agent-connections');
    expect(threadLaunchCalls).toEqual([]);
  });

  test('groups detected desktop apps under External apps and the CLI launch under Terminal', async () => {
    await renderSubmenu({ withTerminal: true });
    await openEmptySpaceSubmenu();

    expect(screen.getByText('External apps')).toBeTruthy();
    expect(screen.getByText('Terminal')).toBeTruthy();
    expect(
      screen.getByText('Terminal').compareDocumentPosition(screen.getByText('External apps')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(document.querySelector('[data-slot="context-menu-separator"]')).toBeTruthy();

    const terminalRow = screen.getByTestId('empty-space-open-in-terminal-claude');
    expect(terminalRow.textContent).toContain('Claude');
    expect(terminalRow.textContent).not.toContain('CLI');
    expect(terminalRow.getAttribute('aria-label')).toBe('Claude CLI');
    expect(
      screen.getByTestId('empty-space-open-in-terminal-codex').getAttribute('aria-label'),
    ).toBe('Codex CLI');
    expect(
      screen.getByTestId('empty-space-open-in-terminal-cursor').getAttribute('aria-label'),
    ).toBe('Cursor CLI');
  });

  test('terminal row launches via the terminal launcher and does not app-dispatch', async () => {
    const { dispatch } = await renderSubmenu({ withTerminal: true });
    await openEmptySpaceSubmenu();

    await userEvent.click(screen.getByTestId('empty-space-open-in-terminal-cursor'));

    expect(launchCalls).toEqual([{ input: readyInput, cli: 'cursor' }]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  test('terminal row appends the No workspace hint to its accessible name and stays inert while input is missing', async () => {
    await renderSubmenu({ input: null, withTerminal: true });
    await openEmptySpaceSubmenu();

    const terminalRow = screen.getByTestId('empty-space-open-in-terminal-claude');
    expect(terminalRow.getAttribute('aria-label')).toBe('Claude CLI, No workspace');
    expect(terminalRow.getAttribute('data-disabled')).toBe('');

    await userEvent.click(terminalRow, { force: true });
    expect(launchCalls).toEqual([]);
  });

  test('omits the Terminal section but keeps External apps when no terminal launcher is present', async () => {
    await renderSubmenu();
    await openEmptySpaceSubmenu();

    expect(screen.getByText('External apps')).toBeTruthy();
    expect(screen.queryByText('Terminal')).toBeNull();
    expect(screen.queryByTestId('empty-space-open-in-terminal-claude')).toBeNull();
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
    await openEmptySpaceSubmenu();

    expect(screen.getByText('Terminal')).toBeTruthy();
    expect(screen.queryByText('External apps')).toBeNull();
    expect(screen.queryByText('In app')).toBeNull();
    expect(screen.getByTestId('empty-space-open-in-terminal-claude')).toBeTruthy();
    expect(document.querySelectorAll('[data-slot="context-menu-separator"]').length).toBe(1);
  });
});
