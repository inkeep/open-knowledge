import type { CreateScenario, InstallState } from '@inkeep/openknowledge-core';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { type Ref, useImperativeHandle, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { HandoffDispatchInput } from '@/components/handoff/useHandoffDispatch';
import { forgetAgentOffersForTests } from '@/lib/acp/agent-offers';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import type { Brain } from '@/lib/brain-paths';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

let states: Record<string, InstallState> = {};
vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states, refresh: () => Promise.resolve() }),
  };
});

let workspaceValue: Brain | null = null;
vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return {
    ...actual,
    useBrain: () => workspaceValue,
  };
});

vi.doMock('@/components/handoff/OpenInAgentMenuItem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/OpenInAgentMenuItem')>();
  return {
    ...actual,
    TargetIcon: ({ id }: { id: string }) => (
      <svg data-testid={`target-icon-${id}`} aria-hidden="true" />
    ),
  };
});

const threadLaunchCalls: unknown[] = [];
const dispatchCalls: Array<{ id: string; input: unknown }> = [];
vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    startAgentThreadForInput: (input: unknown) => {
      threadLaunchCalls.push(input);
    },
    useHandoffDispatch: () => ({
      dispatch: (id: string, input: unknown) => {
        dispatchCalls.push({ id, input });
        return Promise.resolve({ ok: true });
      },
    }),
  };
});

let mockMentions: string[] = [];
type MentionHandle = {
  focus: () => void;
  blur: () => void;
  clear: () => void;
  setText: (text: string) => void;
  getContent: () => { instruction: string; mentions: string[] };
};
vi.doMock('@/editor/ComposerMentionInput', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/ComposerMentionInput')>();
  return {
    ...actual,
    ComposerMentionInput: ({
      ref,
      ariaLabel,
      placeholder,
      onEmptyChange,
      onSubmit,
      className,
    }: {
      ref?: Ref<MentionHandle>;
      ariaLabel: string;
      placeholder?: string;
      onEmptyChange: (isEmpty: boolean) => void;
      onSubmit: () => void;
      className?: string;
    }) => {
      const localRef = useRef<HTMLTextAreaElement>(null);
      useImperativeHandle(ref, () => ({
        focus: () => localRef.current?.focus(),
        blur: () => localRef.current?.blur(),
        clear: () => {
          if (localRef.current) localRef.current.value = '';
          onEmptyChange(true);
        },
        setText: (text: string) => {
          if (localRef.current) localRef.current.value = text;
          onEmptyChange(text.trim() === '');
        },
        getContent: () => ({ instruction: localRef.current?.value ?? '', mentions: mockMentions }),
      }));
      return (
        <textarea
          ref={localRef}
          aria-label={ariaLabel}
          placeholder={placeholder}
          className={className}
          onChange={(event) => onEmptyChange(event.target.value.trim() === '')}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              onSubmit();
            }
          }}
        />
      );
    },
  };
});

const installedAll: Record<string, InstallState> = {
  'claude-code': { installed: true },
  codex: { installed: true },
  cursor: { installed: true },
};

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

const launchCalls: HandoffDispatchInput[] = [];

const { CreatePromptComposer } = await import('./CreatePromptComposer');
const { TerminalLaunchProvider } = await import('@/components/handoff/TerminalLaunchContext');
const { TooltipProvider } = await import('@/components/ui/tooltip');

async function renderComposer(
  opts: { withTerminal: boolean; scenario?: CreateScenario } = { withTerminal: true },
) {
  const value = opts.withTerminal
    ? {
        launchInTerminal: (
          i: HandoffDispatchInput,
          _cli: unknown,
          onSettled?: (started: boolean) => void,
        ) => {
          launchCalls.push(i);
          onSettled?.(true);
        },
        installedClis: {},
      }
    : null;
  renderWithI18n(
    <TooltipProvider>
      <TerminalLaunchProvider value={value}>
        <CreatePromptComposer scenario={opts.scenario ?? 'new-project'} />
      </TerminalLaunchProvider>
    </TooltipProvider>,
  );
  await waitFor(() => {
    expect(screen.getByTestId('create-with-agent-menu')).toBeTruthy();
  });
}

async function openAgentMenu(): Promise<HTMLElement> {
  await userEvent.click(screen.getByTestId('create-with-agent-menu'));
  return screen.findByTestId('create-with-agent-options');
}

async function pick(testId: string): Promise<void> {
  await openAgentMenu();
  await userEvent.click(await screen.findByTestId(testId));
}

function briefField(): HTMLTextAreaElement {
  return screen.getByRole<HTMLTextAreaElement>('textbox');
}

async function pressEnterInBrief(): Promise<void> {
  await userEvent.click(briefField());
  await userEvent.keyboard('{Enter}');
}

describe('CreatePromptComposer External apps / Terminal sections', () => {
  afterEach(() => {
    cleanup();
    launchCalls.length = 0;
    threadLaunchCalls.length = 0;
    dispatchCalls.length = 0;
    states = {};
    workspaceValue = null;
    mockMentions = [];
    if (typeof localStorage !== 'undefined') localStorage.clear();
    reloadRegisteredAgentsFromStorage();
    forgetAgentOffersForTests();
  });

  test('renders External apps and Terminal sections with the CLI launch row when a launcher is present', async () => {
    states = { ...installedAll };
    workspaceValue = { contentDir: '/tmp/project', pathSeparator: '/' };
    await renderComposer({ withTerminal: true });
    const menu = await openAgentMenu();

    expect(within(menu).getByText('External apps')).toBeTruthy();
    expect(within(menu).getByText('Terminal')).toBeTruthy();
    expect(
      within(menu)
        .getByText('Terminal')
        .compareDocumentPosition(within(menu).getByText('External apps')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(within(menu).getByTestId('create-with-cli-claude')).toBeTruthy();
    expect(within(menu).queryAllByRole('separator')).toHaveLength(2);
    expect(screen.queryByTestId('create-agent-option-thread')).toBeNull();
  });

  test('omits the Terminal section (label, row) on the web host while keeping External apps', async () => {
    states = { ...installedAll };
    workspaceValue = { contentDir: '/tmp/project', pathSeparator: '/' };
    await renderComposer({ withTerminal: false });
    const menu = await openAgentMenu();

    expect(within(menu).getByText('External apps')).toBeTruthy();
    expect(within(menu).queryByText('Terminal')).toBeNull();
    expect(screen.queryByTestId('create-with-cli-claude')).toBeNull();
    expect(within(menu).queryAllByRole('separator')).toHaveLength(1);
  });

  test('picking an in-app agent row switches the Create button to that agent', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    states = { ...installedAll };
    workspaceValue = { contentDir: '/tmp/project', pathSeparator: '/' };
    await renderComposer({ withTerminal: true });

    await pick('create-agent-option-thread-registry:claude-acp');

    await waitFor(() => {
      expect(screen.getByTestId('create-with-agent').textContent).toContain('Ask Claude Agent');
    });
    expect(launchCalls).toEqual([]);
  });

  test('names the In-app section "In app" and carries no maturity badge', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    states = { ...installedAll };
    workspaceValue = { contentDir: '/tmp/project', pathSeparator: '/' };
    await renderComposer({ withTerminal: true });
    await openAgentMenu();

    const inApp = screen.getByRole('group', { name: 'In app' });
    expect(inApp.textContent).toContain('In app');
    expect(inApp.textContent).not.toContain('Beta');
  });

  test('Enter in thread mode starts the in-app agent — not an app-agent dispatch', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    states = { ...installedAll };
    workspaceValue = { contentDir: '/tmp/project', pathSeparator: '/' };
    await renderComposer({ withTerminal: true, scenario: 'new-project' });

    await userEvent.fill(briefField(), 'Build a coffee wiki');
    await pick('create-agent-option-thread-registry:claude-acp');
    await waitFor(() => {
      expect(screen.getByTestId('create-with-agent').textContent).toContain('Ask Claude Agent');
    });

    await pressEnterInBrief();
    expect(threadLaunchCalls).toHaveLength(1);
    expect(threadLaunchCalls[0]).toMatchObject({ createDescription: 'Build a coffee wiki' });
    expect(dispatchCalls).toEqual([]);
    expect(launchCalls).toEqual([]);
  });

  test('selecting the Terminal Claude row switches the button to CLI mode; Create launches with the typed brief', async () => {
    states = { ...installedAll };
    workspaceValue = { contentDir: '/tmp/project', pathSeparator: '/' };
    await renderComposer({ withTerminal: true, scenario: 'new-project' });

    await userEvent.fill(briefField(), 'Build a competitor wiki');

    await pick('create-with-cli-claude');
    await waitFor(() => {
      expect(screen.getByTestId('create-with-agent').textContent).toContain('Ask Claude CLI');
    });
    expect(launchCalls).toEqual([]);

    await userEvent.click(screen.getByTestId('create-with-agent'));
    expect(launchCalls).toEqual([
      {
        docContext: null,
        createDescription: 'Build a competitor wiki',
        createScenario: 'new-project',
        createMentions: [],
        projectDir: '/tmp/project',
        docPath: '',
      },
    ]);
  });

  test('CLI mode does not launch when the workspace is unresolved', async () => {
    states = { ...installedAll };
    workspaceValue = null;
    await renderComposer({ withTerminal: true });

    await userEvent.fill(briefField(), 'Build a wiki');
    await pick('create-with-cli-claude');
    await waitFor(() => {
      expect(screen.getByTestId('create-with-agent').textContent).toContain('Ask Claude CLI');
    });
    await userEvent.click(screen.getByTestId('create-with-agent'));
    expect(launchCalls).toEqual([]);
  });

  test('External-app selection items set the default and do not launch the terminal', async () => {
    states = { ...installedAll };
    workspaceValue = { contentDir: '/tmp/project', pathSeparator: '/' };
    await renderComposer({ withTerminal: true });

    await pick('create-agent-option-codex');

    await waitFor(() => {
      expect(screen.getByTestId('create-with-agent').textContent).toContain('Open ChatGPT Desktop');
    });
    expect(launchCalls).toEqual([]);
  });

  test('the Terminal row shows visible "Claude" with accessible name "Claude CLI"', async () => {
    states = { ...installedAll };
    workspaceValue = { contentDir: '/tmp/project', pathSeparator: '/' };
    await renderComposer({ withTerminal: true });
    await openAgentMenu();

    const row = screen.getByTestId('create-with-cli-claude');
    expect(row.textContent).toBe('Claude');
    expect(row.getAttribute('aria-label')).toBe('Claude CLI');
  });

  test('Enter in CLI mode launches the terminal with the typed brief', async () => {
    states = { ...installedAll };
    workspaceValue = { contentDir: '/tmp/project', pathSeparator: '/' };
    await renderComposer({ withTerminal: true, scenario: 'new-project' });

    await userEvent.fill(briefField(), 'Build a wiki');
    await pick('create-with-cli-claude');
    await waitFor(() => {
      expect(screen.getByTestId('create-with-agent').textContent).toContain('Ask Claude CLI');
    });

    await pressEnterInBrief();
    expect(launchCalls).toEqual([
      {
        docContext: null,
        createDescription: 'Build a wiki',
        createScenario: 'new-project',
        createMentions: [],
        projectDir: '/tmp/project',
        docPath: '',
      },
    ]);
  });

  test('selecting an external app after CLI reverts the button and does not launch', async () => {
    states = { ...installedAll };
    workspaceValue = { contentDir: '/tmp/project', pathSeparator: '/' };
    await renderComposer({ withTerminal: true });

    await pick('create-with-cli-claude');
    await waitFor(() => {
      expect(screen.getByTestId('create-with-agent').textContent).toContain('Ask Claude CLI');
    });

    await pick('create-agent-option-codex');
    await waitFor(() => {
      expect(screen.getByTestId('create-with-agent').textContent).toContain('Open ChatGPT Desktop');
    });
    expect(launchCalls).toEqual([]);
  });

  test('threads the inserted @-mentions through the create handoff input', async () => {
    states = { ...installedAll };
    workspaceValue = { contentDir: '/tmp/project', pathSeparator: '/' };
    mockMentions = ['notes/structure.md', 'glossary.md'];
    await renderComposer({ withTerminal: true, scenario: 'existing-repo' });

    await userEvent.fill(briefField(), 'draft a spec');
    await pick('create-with-cli-claude');
    await waitFor(() => {
      expect(screen.getByTestId('create-with-agent').textContent).toContain('Ask Claude CLI');
    });
    await pressEnterInBrief();

    expect(launchCalls).toEqual([
      {
        docContext: null,
        createDescription: 'draft a spec',
        createScenario: 'existing-repo',
        createMentions: ['notes/structure.md', 'glossary.md'],
        projectDir: '/tmp/project',
        docPath: '',
      },
    ]);
  });

  test('empty brief: no error by default; an empty create attempt surfaces the validation error and does not launch; valid input clears it', async () => {
    states = { ...installedAll };
    workspaceValue = { contentDir: '/tmp/project', pathSeparator: '/' };
    await renderComposer({ withTerminal: true });

    expect(screen.queryByTestId('create-input-required')).toBeNull();

    await pick('create-with-cli-claude');
    await waitFor(() => {
      expect(screen.getByTestId('create-with-agent').textContent).toContain('Ask Claude CLI');
    });

    await pressEnterInBrief();
    expect(launchCalls).toEqual([]);
    const enterError = screen.getByTestId('create-input-required');
    expect(enterError.textContent).toBe('Describe what you want to create to continue');
    expect(enterError.getAttribute('role')).toBe('alert');
    expect(enterError.className).toContain('text-destructive');

    await userEvent.click(screen.getByTestId('create-with-agent'));
    expect(launchCalls).toEqual([]);
    expect(screen.getByTestId('create-input-required').textContent).toBe(
      'Describe what you want to create to continue',
    );

    await userEvent.fill(briefField(), 'Build a wiki');
    await waitFor(() => {
      expect(screen.queryByTestId('create-input-required')).toBeNull();
    });

    await pressEnterInBrief();
    expect(launchCalls).toEqual([
      {
        docContext: null,
        createDescription: 'Build a wiki',
        createScenario: 'new-project',
        createMentions: [],
        projectDir: '/tmp/project',
        docPath: '',
      },
    ]);
  });

  test('a starter suggestion prefills the field (setText) and Create carries it', async () => {
    states = { ...installedAll };
    workspaceValue = { contentDir: '/tmp/project', pathSeparator: '/' };
    await renderComposer({ withTerminal: true, scenario: 'new-project' });

    const field = briefField();
    expect(field.value).toBe('');

    const chip = document.querySelector<HTMLButtonElement>('[data-testid^="create-suggestion-"]');
    expect(chip).not.toBeNull();
    await userEvent.click(chip as HTMLButtonElement);
    expect(field.value.length).toBeGreaterThan(0);
    const prefilled = field.value;

    await pick('create-with-cli-claude');
    await waitFor(() => {
      expect(screen.getByTestId('create-with-agent').textContent).toContain('Ask Claude CLI');
    });
    await pressEnterInBrief();
    expect(launchCalls[0]?.createDescription).toBe(prefilled);
  });

  test('renders the @-mention input in place of the plain textarea', async () => {
    states = { ...installedAll };
    workspaceValue = { contentDir: '/tmp/project', pathSeparator: '/' };
    await renderComposer({ withTerminal: true });
    expect(screen.getByLabelText('Ask an agent')).toBeTruthy();
  });
});

describe('Configure agents in the create composer', () => {
  afterEach(() => {
    cleanup();
    agentSetup.offered = true;
    states = {};
    if (typeof localStorage !== 'undefined') localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });

  test('the agent menu offers Configure agents, except on the Cloud web app', async () => {
    states = installedAll;
    await renderComposer();
    await openAgentMenu();
    expect(screen.getByTestId('create-agent-option-settings')).toBeTruthy();
    cleanup();

    agentSetup.offered = false;
    await renderComposer();
    await openAgentMenu();
    expect(screen.queryByTestId('create-agent-option-settings')).toBeNull();
  });

  test('with no agent installed it offers Configure agents, except on the Cloud web app', async () => {
    states = {
      'claude-code': { installed: false },
      codex: { installed: false },
      cursor: { installed: false },
    };
    const renderNoAgents = () =>
      renderWithI18n(
        <TooltipProvider>
          <TerminalLaunchProvider value={null}>
            <CreatePromptComposer scenario="new-project" />
          </TerminalLaunchProvider>
        </TooltipProvider>,
      );

    renderNoAgents();
    expect(await screen.findByTestId('create-no-agents')).toBeTruthy();
    expect(screen.getByTestId('create-configure-agents')).toBeTruthy();
    cleanup();

    agentSetup.offered = false;
    renderNoAgents();
    expect(await screen.findByTestId('create-no-agents')).toBeTruthy();
    expect(screen.queryByTestId('create-configure-agents')).toBeNull();
  });
});
