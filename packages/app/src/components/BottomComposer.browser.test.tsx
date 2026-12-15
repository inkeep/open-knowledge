import { EditorView as CodeMirrorView } from '@codemirror/view';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { type ComponentProps, type Ref, useEffect, useImperativeHandle, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { mentionRecencyAttribute } from '@/components/acp/composer-mention-input.test-helper';
import type { startAgentThreadForInput } from '@/components/handoff/useHandoffDispatch';
import type { PageMeta } from '@/components/PageListContext';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import type { ComposerMentionInputHandle } from '@/editor/ComposerMentionInput';
import { FULL_PAGE_CM_HOST_SELECTORS, type FullPageCmHost } from '@/editor/document-scrollports';
import type { EditorSurface } from '@/editor/selection-stats';
import {
  getDefaultRegisteredAgent,
  registerAgent,
  reloadRegisteredAgentsFromStorage,
} from '@/lib/acp/registered-agents';
import { VISIBLE_TARGETS } from '@/lib/handoff/targets';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import {
  loadStickyAgent as loadStickyDefaultAgent,
  saveStickyAgent as saveStickyDefaultAgent,
} from '@/lib/unified-agent-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

let mockInlineMentions: string[] = [];
let emitMentions: ((mentions: string[]) => void) | null = null;

vi.doMock('@/editor/ComposerMentionInput', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/ComposerMentionInput')>();
  return {
    ...actual,
    ComposerMentionInput: ({
      ref,
      ariaLabel,
      onEmptyChange,
      onMentionsChange,
      onSubmit,
      className,
      mentionRecency,
    }: {
      ref?: Ref<ComposerMentionInputHandle>;
      ariaLabel: string;
      onEmptyChange: (isEmpty: boolean) => void;
      onMentionsChange?: (mentions: string[]) => void;
      onSubmit: () => void;
      className?: string;
      mentionRecency?: { currentDocName: string | null; recentPaths: readonly string[] };
    }) => {
      const localRef = useRef<HTMLTextAreaElement>(null);
      useEffect(() => {
        emitMentions = onMentionsChange ?? null;
        onMentionsChange?.(mockInlineMentions);
      }, [onMentionsChange]);
      useImperativeHandle(ref, () => ({
        focus: () => localRef.current?.focus(),
        blur: () => localRef.current?.blur(),
        clear: () => {
          if (localRef.current) localRef.current.value = '';
          onEmptyChange(true);
          onMentionsChange?.([]);
        },
        getContent: () => ({
          instruction: localRef.current?.value ?? '',
          mentions: mockInlineMentions,
          attachments: [],
        }),
        focusEnd: () => localRef.current?.focus(),
        refuseDrop: () => {},
        setText: (text: string) => {
          if (localRef.current) localRef.current.value = text;
          onEmptyChange(text.trim() === '');
        },
        appendText: () => true,
        getDoc: () => null,
        setDoc: () => false,
        openMentionPicker: () => {},
        openSlashCommandPicker: () => {},
      }));
      return (
        <textarea
          ref={localRef}
          aria-label={ariaLabel}
          className={className}
          data-mention-recency={mentionRecencyAttribute(mentionRecency)}
          onChange={(event) => onEmptyChange(event.target.value.trim() === '')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              localRef.current?.blur();
            } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              onSubmit();
            }
          }}
        />
      );
    },
  };
});

let installStates: Record<string, { installed: boolean | null }> = {};
vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: installStates, refresh: () => Promise.resolve() }),
  };
});

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return {
    ...actual,
    useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }),
  };
});

let liveSelection: unknown = null;
let liveFrontmatterSelection: unknown = null;
let pageMeta: ReadonlyMap<string, PageMeta> = new Map();
const MDX_PAGE: PageMeta = { docExt: '.mdx', size: 0, modified: '2026-01-01T00:00:00.000Z' };
vi.doMock('@/hooks/use-selection-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-selection-context')>();
  return {
    ...actual,
    useSelectionContext: (_docName: string | null, surface: string) =>
      surface === 'frontmatter' ? liveFrontmatterSelection : liveSelection,
    usePublishFrontmatterSelection: () => {},
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () => pageListDouble({ pageMeta }),
  };
});

const recordAskedAiSpy = vi.fn(() => {});
vi.doMock('@/lib/onboarding-signals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/onboarding-signals')>();
  return { ...actual, recordOnboardingUsedAgents: recordAskedAiSpy };
});

type StartThreadOptions = Parameters<typeof startAgentThreadForInput>[1];

const dispatchCalls: Array<{ target: string; input: unknown }> = [];
const startThreadCalls: unknown[] = [];
const startThreadOpts: StartThreadOptions[] = [];
const buildArgs: Array<{
  docName: string | null;
  docRelativePath?: string;
  folderRelativePath?: string;
  workspace: unknown;
  instruction: string;
  mentions: readonly string[];
  selection?: unknown;
}> = [];
const toastErrors: string[] = [];
let dispatchImpl: () => Promise<{ ok: boolean }> = () => Promise.resolve({ ok: true });
let builderReturnsNull = false;
const terminalLaunchCalls: Array<{ input: unknown; cli: string | undefined }> = [];

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => ({
      dispatch: (target: string, input: unknown) => {
        dispatchCalls.push({ target, input });
        return dispatchImpl();
      },
    }),
    buildComposerHandoffInput: (args: {
      docName: string | null;
      docRelativePath?: string;
      folderRelativePath?: string;
      workspace: unknown;
      instruction: string;
      mentions: readonly string[];
      selection?: unknown;
    }) => {
      buildArgs.push(args);
      if (builderReturnsNull || !args.workspace) return null;
      return {
        compose: {
          instruction: args.instruction,
          mentions: args.mentions,
          selection: args.selection,
        },
      };
    },
    startAgentThreadForInput: (input: unknown, opts?: StartThreadOptions) => {
      startThreadCalls.push(input);
      startThreadOpts.push(opts);
    },
    openInstallUrl: () => Promise.resolve(),
  };
});

vi.doMock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (notice.tone === 'error' && typeof notice.title === 'string')
          toastErrors.push(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});
const { toast } = await import('@/lib/toast');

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

const { BottomComposer } = await import('./BottomComposer');
const { TerminalLaunchProvider } = await import('./handoff/TerminalLaunchContext');
const { TooltipProvider } = await import('@/components/ui/tooltip');
const { Dialog, DialogContent, DialogDescription, DialogTitle } = await import(
  '@/components/ui/dialog'
);

type ComposerProps = ComponentProps<typeof BottomComposer>;

function Composer(props: ComposerProps) {
  return (
    <TooltipProvider>
      <BottomComposer {...props} />
    </TooltipProvider>
  );
}

const DEFAULT_AGENT_NAME = VISIBLE_TARGETS[0]?.displayName;
const EXPECTED_COMPOSER_POPUP_LABELS = ['composer-mention', 'composer-slash'] as const;

const ALL_INSTALLED: Record<string, { installed: boolean | null }> = {
  'claude-code': { installed: true },
  codex: { installed: true },
  cursor: { installed: true },
};

function renderComposer(
  docName = 'notes',
  props: Partial<{
    dismissed: boolean;
    editorVisible: boolean;
    onDismiss: () => void;
    onReopen: () => void;
  }> = {},
  options: { strict?: boolean; surface?: EditorSurface } = {},
) {
  const view = renderWithI18n(
    <Composer docName={docName} surface={options.surface ?? 'wysiwyg'} {...props} />,
    { reactStrictMode: options.strict },
  );
  return {
    ...view,
    rerender: (next: ComposerProps) => view.rerender(<Composer {...next} />),
  };
}

function renderComposerWithTerminal(
  docName = 'notes',
  installedClis: Record<string, boolean> = {},
) {
  return renderWithI18n(
    <TooltipProvider>
      <TerminalLaunchProvider
        value={{
          launchInTerminal: (input, cli, onSettled) => {
            terminalLaunchCalls.push({ input, cli });
            onSettled?.(true);
          },
          installedClis,
        }}
      >
        <BottomComposer docName={docName} surface="wysiwyg" />
      </TerminalLaunchProvider>
    </TooltipProvider>,
  );
}

function renderComposerWithThrowingTerminal(docName = 'notes') {
  return renderWithI18n(
    <TooltipProvider>
      <TerminalLaunchProvider
        value={{
          launchInTerminal: () => {
            throw new Error('no terminal session');
          },
          installedClis: {},
        }}
      >
        <BottomComposer docName={docName} surface="wysiwyg" />
      </TerminalLaunchProvider>
    </TooltipProvider>,
  );
}

function renderComposerWithInstalledClis(installed: Record<string, boolean>) {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      config: { ptyAvailable: true },
      terminal: { cliInstalledMap: async () => installed },
    },
  });
  return renderComposerWithTerminal('notes', installed);
}

function renderFolderComposer(folderPath = 'specs/foo') {
  return renderWithI18n(<Composer folderPath={folderPath} />);
}

function getInput(): HTMLTextAreaElement {
  const input = screen.getByRole('textbox', { name: 'Ask AI' });
  if (!(input instanceof HTMLTextAreaElement))
    throw new Error('the Ask AI field is not a textarea');
  return input;
}

function sendButton(): HTMLButtonElement {
  const send = screen.getByTestId('ask-ai-send');
  if (!(send instanceof HTMLButtonElement)) throw new Error('Send is not a button');
  return send;
}

async function typePrompt(text: string): Promise<void> {
  await userEvent.fill(getInput(), text);
}

async function pressEnterInPrompt(): Promise<void> {
  act(() => getInput().focus());
  await userEvent.keyboard('{Enter}');
}

async function pressOpenAskAiShortcut(): Promise<void> {
  await userEvent.keyboard('{Shift>}{ControlOrMeta>}L{/ControlOrMeta}{/Shift}');
}

function recordOpenAskAiClaims(): boolean[] {
  const claimed: boolean[] = [];
  const record = (event: KeyboardEvent) => {
    if (matchesKeyboardShortcut(event, 'open-ask-ai')) claimed.push(event.defaultPrevented);
  };
  window.addEventListener('keydown', record);
  onTestFinished(() => window.removeEventListener('keydown', record));
  return claimed;
}

async function emulateReducedMotion(value: 'reduce' | 'no-preference'): Promise<void> {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
  expect(matchMedia(`(prefers-reduced-motion: ${value})`).matches).toBe(true);
}

function openTooltip(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-slot="tooltip-content"]:not([data-closed])');
}

let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  installStates = { ...ALL_INSTALLED };
  dispatchImpl = () => Promise.resolve({ ok: true });
  builderReturnsNull = false;
  liveSelection = null;
  liveFrontmatterSelection = null;
  pageMeta = new Map();
  mockInlineMentions = [];
  emitMentions = null;
  dispatchCalls.length = 0;
  startThreadCalls.length = 0;
  startThreadOpts.length = 0;
  recordAskedAiSpy.mockClear();
  buildArgs.length = 0;
  terminalLaunchCalls.length = 0;
  toast.clearAll();
  toastErrors.length = 0;
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

afterEach(() => {
  cleanup();
  consoleErrorSpy.mockRestore();
  delete window.okDesktop;
});

describe('BottomComposer (shell behavior)', () => {
  test('exports the component', async () => {
    const mod = await import('./BottomComposer');
    expect(typeof mod.BottomComposer).toBe('function');
  });

  test('renders a persistent Ask AI field with picker + send, no idle pill and no shortcut badge', () => {
    renderComposer();

    expect(getInput()).toBeTruthy();
    expect(screen.getByTestId('ask-ai-send')).toBeTruthy();
    expect(screen.getByTestId('ask-ai-agent-trigger')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Ask AI' })).toBeNull();
    expect(screen.getByTestId('bottom-composer').querySelector('kbd')).toBeNull();
    if (DEFAULT_AGENT_NAME) {
      expect(screen.getByTestId('ask-ai-send').textContent).toContain(DEFAULT_AGENT_NAME);
    }
  });

  test('the ⇧⌘L shortcut focuses the persistent field', async () => {
    renderComposer();
    const input = getInput();
    expect(document.activeElement).not.toBe(input);

    await pressOpenAskAiShortcut();

    expect(document.activeElement).toBe(input);
  });

  test('mounting never steals focus, even under StrictMode effect double-invoke', () => {
    renderComposer('notes', {}, { strict: true });
    expect(document.activeElement).not.toBe(getInput());
  });

  test('⇧⌘L is ignored while a native form field is focused (no caret theft)', async () => {
    renderComposer();
    const composerInput = getInput();
    const nativeField = document.createElement('input');
    document.body.appendChild(nativeField);
    try {
      act(() => nativeField.focus());
      expect(document.activeElement).toBe(nativeField);
      const claims = recordOpenAskAiClaims();

      await pressOpenAskAiShortcut();

      expect(document.activeElement).toBe(nativeField);
      expect(document.activeElement).not.toBe(composerInput);
      expect(claims).toEqual([false]);
    } finally {
      nativeField.remove();
    }
  });

  test('Escape blurs the field but keeps it docked', async () => {
    renderComposer();
    const input = getInput();
    act(() => input.focus());
    expect(document.activeElement).toBe(input);

    await userEvent.keyboard('{Escape}');

    expect(getInput()).toBeTruthy();
    expect(document.activeElement).not.toBe(input);
  });

  test('the animated placeholder is an aria-hidden overlay over the input wrapper', async () => {
    await emulateReducedMotion('no-preference');
    renderComposer();
    const input = getInput();
    const overlay = input.parentElement?.querySelector('[aria-hidden="true"]');
    expect(overlay).toBeTruthy();
  });

  test('the Add to prompt tooltip closes once the pointer leaves the button, even toward the tooltip', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    renderComposer();
    const addToPrompt = screen.getByTestId('ask-ai-add-to-prompt');

    await userEvent.hover(addToPrompt);
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(openTooltip()).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(100));
    const tooltip = await expect.poll(openTooltip).not.toBeNull().then(openTooltip);
    if (tooltip === null) throw new Error('the Add to prompt tooltip did not open');
    vi.useRealTimers();
    const tooltipBounds = tooltip.getBoundingClientRect();
    const bodyBounds = document.body.getBoundingClientRect();

    await userEvent.unhover(addToPrompt, {
      force: true,
      position: {
        x: tooltipBounds.left - bodyBounds.left + tooltipBounds.width / 2,
        y: tooltipBounds.top - bodyBounds.top + tooltipBounds.height / 2,
      },
    });

    await expect.poll(openTooltip, { timeout: 200 }).toBeNull();
  });
});

describe('BottomComposer (dispatch + picker + sticky default)', () => {
  test('Enter dispatches to the first-installed default carrying the typed instruction', async () => {
    renderComposer('specs/foo/SPEC');

    await typePrompt('condense this doc');
    await pressEnterInPrompt();

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(dispatchCalls[0]?.target).toBe('claude-code');
    expect(buildArgs[0]).toMatchObject({
      docName: 'specs/foo/SPEC',
      workspace: { contentDir: '/tmp/project', pathSeparator: '/' },
      instruction: 'condense this doc',
    });
    expect(dispatchCalls[0]?.input).toMatchObject({
      compose: { instruction: 'condense this doc' },
    });
  });

  test('clicking Send dispatches the same way as Enter', async () => {
    renderComposer();
    await typePrompt('hello');
    await userEvent.click(sendButton());

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(dispatchCalls[0]?.target).toBe('claude-code');
  });

  test('a successful dispatch records the Ask-AI onboarding step', async () => {
    renderComposer('specs/foo/SPEC');
    await typePrompt('condense this doc');
    await pressEnterInPrompt();

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    await waitFor(() => expect(recordAskedAiSpy).toHaveBeenCalledTimes(1));
  });

  test('an aborted submit (null compose input) does not record the Ask-AI step', async () => {
    builderReturnsNull = true;
    renderComposer('specs/foo/SPEC');
    await typePrompt('this submit aborts');
    await pressEnterInPrompt();

    await waitFor(() => expect(toastErrors.length).toBeGreaterThan(0));
    expect(dispatchCalls).toHaveLength(0);
    expect(recordAskedAiSpy).not.toHaveBeenCalled();
  });

  test('picking a non-default agent dispatches to it and persists the choice', async () => {
    renderComposer();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-codex'));

    expect(loadStickyDefaultAgent()).toBe('codex');

    await typePrompt('do the thing');
    await pressEnterInPrompt();

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(dispatchCalls[0]?.target).toBe('codex');
  });

  test('the agent menu carries the marker the scroll clamp treats as composer-owned', async () => {
    renderComposer();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    const menu = await screen.findByTestId('ask-ai-agent-menu');

    expect(
      menu.closest('[data-composer-portal]'),
      'the menu is a portalled popup that renders outside the card, so the clamp cannot ' +
        'recognise it by containment and matches this marker instead. Matching a generic popup ' +
        "attribute instead would exempt every popup in the app, so the composer's own menu has " +
        'to be marked at the call site',
    ).not.toBeNull();
  });

  test('picking an in-app agent launches a thread and persists the choice', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    renderComposer();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(
      await screen.findByTestId('ask-ai-agent-option-thread-registry:claude-acp'),
    );

    expect(loadStickyDefaultAgent()).toBe('in-app-thread');
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('Ask Claude Agent');

    await typePrompt('summarize this doc');
    await pressEnterInPrompt();

    await waitFor(() => expect(startThreadCalls).toHaveLength(1));
    expect(startThreadCalls[0]).toMatchObject({ compose: { instruction: 'summarize this doc' } });
    expect(dispatchCalls).toHaveLength(0);
    expect(recordAskedAiSpy).not.toHaveBeenCalled();
    act(() => {
      startThreadOpts[0]?.onSettled?.(true);
    });
    await waitFor(() => expect(recordAskedAiSpy).toHaveBeenCalledTimes(1));
  });

  test('with a registered agent and nothing picked, the primary defaults to in-app thread', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    renderComposer();

    expect(loadStickyDefaultAgent()).toBeNull();
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('Ask Claude Agent');

    await typePrompt('summarize this doc');
    await pressEnterInPrompt();

    await waitFor(() => expect(startThreadCalls).toHaveLength(1));
    expect(startThreadOpts[0]).toMatchObject({ agent: { source: 'registry', id: 'claude-acp' } });
    expect(dispatchCalls).toHaveLength(0);
  });

  test('registered agents get their own thread rows; picking one becomes the default', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    registerAgent({ source: 'registry', id: 'cursor-acp', name: 'Cursor Agent' });
    renderComposer();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    expect(screen.queryByTestId('ask-ai-agent-option-thread')).toBeNull();
    await userEvent.click(
      await screen.findByTestId('ask-ai-agent-option-thread-registry:claude-acp'),
    );

    expect(loadStickyDefaultAgent()).toBe('in-app-thread');
    expect(getDefaultRegisteredAgent()).toMatchObject({ id: 'claude-acp' });
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('Ask Claude Agent');

    await typePrompt('summarize this doc');
    await pressEnterInPrompt();
    await waitFor(() => expect(startThreadCalls).toHaveLength(1));
  });

  test('on the Cloud web app the agent menu has no Configure agents row', async () => {
    agentSetup.offered = false;
    onTestFinished(() => {
      agentSetup.offered = true;
    });
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    renderComposer();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await screen.findAllByRole('menuitem');

    expect(screen.queryByTestId('ask-ai-agent-option-settings')).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Configure agents' })).toBeNull();
  });

  test('the Settings row opens Configure agents', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    renderComposer();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-settings'));

    expect(agentSetup.open).toHaveBeenCalledWith('agent-connections');
    expect(startThreadCalls).toHaveLength(0);
    expect(dispatchCalls).toHaveLength(0);
  });

  test('the Claude CLI option launches in the docked terminal, not a deep-link dispatch', async () => {
    renderComposerWithTerminal();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-terminal'));

    expect(loadStickyDefaultAgent()).toBe('terminal-cli:claude');

    await typePrompt('summarize this doc');
    await pressEnterInPrompt();

    await waitFor(() => expect(terminalLaunchCalls).toHaveLength(1));
    expect(terminalLaunchCalls[0]?.cli).toBe('claude');
    expect(terminalLaunchCalls[0]?.input).toMatchObject({
      compose: { instruction: 'summarize this doc' },
    });
    expect(dispatchCalls).toHaveLength(0);
    expect(recordAskedAiSpy).toHaveBeenCalledTimes(1);
  });

  test('a terminal launch that throws keeps the draft, toasts, and records no Ask-AI step', async () => {
    renderComposerWithThrowingTerminal();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-terminal'));

    await typePrompt('summarize this doc');
    await pressEnterInPrompt();

    await waitFor(() => expect(toastErrors.length).toBeGreaterThan(0));
    expect(toastErrors.some((m) => m.includes('open the terminal'))).toBe(true);
    expect(getInput().value).toBe('summarize this doc');
    expect(recordAskedAiSpy).not.toHaveBeenCalled();
    expect(dispatchCalls).toHaveLength(0);
  });

  test('the Codex CLI option launches the docked terminal with cli=codex', async () => {
    renderComposerWithTerminal();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-terminal-codex'));

    expect(loadStickyDefaultAgent()).toBe('terminal-cli:codex');
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('Codex CLI');

    await typePrompt('do the codex thing');
    await pressEnterInPrompt();

    await waitFor(() => expect(terminalLaunchCalls).toHaveLength(1));
    expect(terminalLaunchCalls[0]?.cli).toBe('codex');
    expect(dispatchCalls).toHaveLength(0);
  });

  test('the Cursor CLI option launches the docked terminal with cli=cursor', async () => {
    renderComposerWithTerminal();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-terminal-cursor'));

    expect(loadStickyDefaultAgent()).toBe('terminal-cli:cursor');

    await typePrompt('do the cursor thing');
    await pressEnterInPrompt();

    await waitFor(() => expect(terminalLaunchCalls).toHaveLength(1));
    expect(terminalLaunchCalls[0]?.cli).toBe('cursor');
    expect(dispatchCalls).toHaveLength(0);
  });

  test('a sticky per-CLI pick from a prior session preselects that CLI on mount', () => {
    saveStickyDefaultAgent('terminal-cli:cursor');
    renderComposerWithTerminal();
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('Cursor CLI');
  });

  test('picking a CLI persists on pick alone — no submit required (4b)', async () => {
    renderComposerWithTerminal();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-terminal-codex'));

    expect(loadStickyDefaultAgent()).toBe('terminal-cli:codex');
    expect(terminalLaunchCalls).toHaveLength(0);
  });

  test('desktop with no sticky pick leads with the first-installed CLI (Codex when Claude is absent)', async () => {
    renderComposerWithInstalledClis({
      claude: false,
      codex: true,
      opencode: false,
      cursor: true,
    });
    await waitFor(() =>
      expect(screen.getByTestId('ask-ai-send').textContent).toContain('Codex CLI'),
    );
  });

  test('no CLI installed and no in-app agent shows a plain Ask — no forced Claude CLI', async () => {
    renderComposerWithInstalledClis({
      claude: false,
      codex: false,
      opencode: false,
      cursor: false,
    });
    await waitFor(() => expect(screen.getByTestId('ask-ai-send').textContent).toContain('Ask'));
    expect(screen.getByTestId('ask-ai-send').textContent).not.toContain('Claude CLI');
  });

  test('the Ask X picker lists the Terminal section before the External apps section (Terminal-first)', async () => {
    renderComposerWithTerminal();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    const terminalLabel = await screen.findByText('Terminal');
    const desktopLabel = screen.getByText('External apps');
    expect(
      terminalLabel.compareDocumentPosition(desktopLabel) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  test('without a docked terminal (web host) all Terminal CLI options are absent', async () => {
    renderComposer();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await screen.findByTestId('ask-ai-agent-option-codex');
    expect(screen.queryByTestId('ask-ai-agent-option-terminal')).toBeNull();
    expect(screen.queryByTestId('ask-ai-agent-option-terminal-codex')).toBeNull();
    expect(screen.queryByTestId('ask-ai-agent-option-terminal-cursor')).toBeNull();
  });

  test('a sticky agent from a prior session is preselected on mount', () => {
    saveStickyDefaultAgent('codex');
    renderComposer();
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('ChatGPT');
  });

  test('a sticky agent that is no longer installed falls back to first-installed', () => {
    saveStickyDefaultAgent('cursor');
    installStates = { ...ALL_INSTALLED, cursor: { installed: false } };
    renderComposer();

    const send = screen.getByTestId('ask-ai-send');
    expect(send.textContent).toContain('Claude');
    expect(send.textContent).not.toContain('Cursor');
  });

  test('after a resolved dispatch the field clears but stays docked', async () => {
    renderComposer();
    await typePrompt('summarize');
    await userEvent.click(sendButton());

    await waitFor(() => expect(getInput().value).toBe(''));
    expect(getInput()).toBeTruthy();
  });

  test('Send shows a pending state while the dispatch is in flight', async () => {
    let resolveDispatch: (value: { ok: boolean }) => void = () => {};
    dispatchImpl = () => {
      const { promise, resolve } = Promise.withResolvers<{ ok: boolean }>();
      resolveDispatch = resolve;
      return promise;
    };

    saveStickyDefaultAgent('cursor');
    renderComposer();
    await typePrompt('in flight');
    await userEvent.click(sendButton());

    expect(sendButton().disabled).toBe(true);
    expect(getInput().value).toBe('in flight');

    expect(dispatchCalls.map((call) => call.target)).toEqual(['cursor']);
    act(() => saveStickyDefaultAgent('codex'));
    expect(sendButton()).toHaveAccessibleName('Open Cursor Desktop');

    act(() => {
      resolveDispatch({ ok: true });
    });

    await waitFor(() => expect(getInput().value).toBe(''));
    expect(sendButton()).toHaveAccessibleName('Open ChatGPT Desktop');
  });

  test('Send is disabled and Enter is a no-op while the field is empty', async () => {
    renderComposer();

    expect(sendButton().disabled).toBe(true);
    await pressEnterInPrompt();
    expect(dispatchCalls).toHaveLength(0);
  });
});

describe('BottomComposer (selection pill)', () => {
  const inlineSel = {
    surface: 'wysiwyg',
    docName: 'notes',
    markdown: 'hello world',
    charLen: 11,
    lineCount: 1,
  };
  const linesSel = {
    surface: 'source',
    docName: 'notes',
    markdown: 'a\nb\nc',
    charLen: 5,
    lineCount: 3,
    sourceLineStart: 10,
    sourceLineEnd: 12,
  };

  test('a live single-line selection renders a removable pill with a compact label (no raw text)', () => {
    liveSelection = inlineSel;
    renderComposer();
    const pill = screen.getByTestId('composer-selection-pill');
    expect(pill.textContent).toContain('notes.md');
    expect(pill.textContent).not.toContain('hello world');
    expect(screen.getByRole('button', { name: 'Remove selection' })).toBeTruthy();
  });

  test('a multi-line source selection shows a compact line-range label', () => {
    liveSelection = linesSel;
    renderComposer();
    expect(screen.getByTestId('composer-selection-pill').textContent).toContain('notes.md (10-12)');
  });

  test('removing the pill clears it', async () => {
    liveSelection = inlineSel;
    renderComposer();
    await userEvent.click(screen.getByRole('button', { name: 'Remove selection' }));
    expect(screen.queryByTestId('composer-selection-pill')).toBeNull();
  });

  test('submit threads the selection (as inline) into the dispatch input', async () => {
    liveSelection = inlineSel;
    renderComposer('notes');
    await typePrompt('summarize this');
    await userEvent.click(sendButton());

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(buildArgs[0]?.selection).toEqual({ kind: 'inline', markdown: 'hello world' });
    expect(dispatchCalls[0]?.input).toMatchObject({
      compose: { selection: { kind: 'inline', markdown: 'hello world' } },
    });
  });

  test('a pinned selection alone (empty instruction) enables Send and dispatches', async () => {
    liveSelection = inlineSel;
    renderComposer();
    expect(sendButton().disabled).toBe(false);
    await userEvent.click(sendButton());
    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(buildArgs[0]?.selection).toEqual({ kind: 'inline', markdown: 'hello world' });
  });

  test('the lead doc is the SELECTION’s own doc, not the active doc (cross-doc pin)', async () => {
    liveSelection = { ...inlineSel, docName: 'docA' };
    renderComposer('docB');
    await typePrompt('explain this passage');
    await userEvent.click(sendButton());

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(buildArgs[0]?.docName).toBe('docA');
    expect(buildArgs[0]?.mentions).not.toContain('docA.md');
  });

  test('the pill clears after a resolved dispatch', async () => {
    liveSelection = inlineSel;
    renderComposer();
    await userEvent.click(sendButton());
    await waitFor(() => expect(screen.queryByTestId('composer-selection-pill')).toBeNull());
  });
});

describe('BottomComposer (folder mode)', () => {
  test('shows the folder as a top-row context chip from the first render (basename label)', async () => {
    renderFolderComposer('specs/foo');
    const chip = await screen.findByTestId('composer-context-chip-file-specs/foo');
    expect(chip.textContent).toContain('foo');
    expect(screen.getByRole('button', { name: /Remove foo from context/i })).toBeTruthy();
  });

  test('does not render the collapse handle (folder view has no footer to reopen from)', () => {
    renderFolderComposer('specs/foo');
    expect(screen.queryByTestId('ask-ai-collapse')).toBeNull();
  });

  test('Send dispatches folder scope: null docName + folderRelativePath, folder not in mentions', async () => {
    renderFolderComposer('specs/foo');
    await typePrompt('audit this folder');
    await userEvent.click(sendButton());

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(buildArgs[0]).toMatchObject({
      docName: null,
      folderRelativePath: 'specs/foo',
      instruction: 'audit this folder',
    });
    expect(buildArgs[0]?.mentions).not.toContain('specs/foo');
    expect(dispatchCalls[0]?.target).toBe('claude-code');
  });

  test('X-ing the folder chip sticky-drops it (to project scope) for the draft', async () => {
    renderFolderComposer('specs/foo');
    await screen.findByTestId('composer-context-chip-file-specs/foo');
    await userEvent.click(screen.getByRole('button', { name: /Remove foo from context/i }));
    expect(screen.queryByTestId('composer-context-chip-file-specs/foo')).toBeNull();
  });
});

describe('BottomComposer (top-row file-context chips lifecycle)', () => {
  test('an empty prompt shows NO file chip', () => {
    renderComposer('specs/foo/SPEC');
    expect(screen.queryByTestId('composer-context-chips')).toBeNull();
    expect(screen.queryByTestId('composer-context-chip-file-specs/foo/SPEC.md')).toBeNull();
  });

  test('the first keystroke adds the active file as a top-row chip (basename label)', async () => {
    renderComposer('specs/foo/SPEC');
    await typePrompt('do a thing');
    const chip = await screen.findByTestId('composer-context-chip-file-specs/foo/SPEC.md');
    expect(chip.textContent).toContain('SPEC.md');
    expect(screen.getByRole('button', { name: /Remove SPEC\.md from context/i })).toBeTruthy();
  });

  test('the first keystroke uses docExt metadata for an active .mdx document', async () => {
    pageMeta = new Map([['foo', MDX_PAGE]]);
    renderComposer('foo');
    await typePrompt('do a thing');

    expect(await screen.findByTestId('composer-context-chip-file-foo.mdx')).toBeTruthy();
    expect(screen.queryByTestId('composer-context-chip-file-foo.md')).toBeNull();
  });

  test('extension-qualified and extensionless routes for the same .mdx doc do not duplicate chips', async () => {
    pageMeta = new Map([['foo', MDX_PAGE]]);
    const { rerender } = renderComposer('foo.mdx');
    await typePrompt('drafting');
    await screen.findByTestId('composer-context-chip-file-foo.mdx');

    rerender({ docName: 'foo', surface: 'wysiwyg' });

    expect(screen.getByTestId('composer-context-chip-file-foo.mdx')).toBeTruthy();
    expect(screen.queryByTestId('composer-context-chip-file-foo.md')).toBeNull();
  });

  test('switching same-stem md/mdx documents replaces the prior file chip', async () => {
    const { rerender } = renderComposer('foo.md');
    await typePrompt('drafting');
    await screen.findByTestId('composer-context-chip-file-foo.md');

    rerender({ docName: 'foo.mdx', surface: 'wysiwyg' });

    await screen.findByTestId('composer-context-chip-file-foo.mdx');
    expect(screen.queryByTestId('composer-context-chip-file-foo.md')).toBeNull();
  });

  test('switching files while drafting accumulates a chip for each touched file', async () => {
    const { rerender } = renderComposer('fileA');
    await typePrompt('drafting');
    await screen.findByTestId('composer-context-chip-file-fileA.md');

    rerender({ docName: 'fileB', surface: 'wysiwyg' });

    await screen.findByTestId('composer-context-chip-file-fileB.md');
    expect(screen.getByTestId('composer-context-chip-file-fileA.md')).toBeTruthy();
  });

  test('X-ing a chip sticky-dismisses it — never re-added for this draft', async () => {
    const { rerender } = renderComposer('fileA');
    await typePrompt('drafting');
    await screen.findByTestId('composer-context-chip-file-fileA.md');

    await userEvent.click(screen.getByRole('button', { name: /Remove fileA\.md from context/i }));
    expect(screen.queryByTestId('composer-context-chip-file-fileA.md')).toBeNull();

    rerender({ docName: 'fileB', surface: 'wysiwyg' });
    await screen.findByTestId('composer-context-chip-file-fileB.md');
    rerender({ docName: 'fileA', surface: 'wysiwyg' });
    expect(screen.queryByTestId('composer-context-chip-file-fileA.md')).toBeNull();
  });

  test('a file referenced inline as an @-mention is NOT shown as a top chip (inline wins)', async () => {
    mockInlineMentions = ['fileA.md'];
    renderComposer('fileA');
    await typePrompt('@fileA do it');
    expect(screen.queryByTestId('composer-context-chip-file-fileA.md')).toBeNull();
  });

  test('removing the inline mention lets the file (re)appear as a top chip (live invariant)', async () => {
    mockInlineMentions = ['fileA.md'];
    renderComposer('fileA');
    await typePrompt('@fileA do it');
    expect(screen.queryByTestId('composer-context-chip-file-fileA.md')).toBeNull();

    act(() => emitMentions?.([]));
    expect(await screen.findByTestId('composer-context-chip-file-fileA.md')).toBeTruthy();
  });

  test('dispatch carries the file-chip set as @path mentions (active doc is the lead)', async () => {
    const { rerender } = renderComposer('fileA');
    await typePrompt('drafting');
    await screen.findByTestId('composer-context-chip-file-fileA.md');
    rerender({ docName: 'fileB', surface: 'wysiwyg' });
    await screen.findByTestId('composer-context-chip-file-fileB.md');

    await userEvent.click(sendButton());
    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(buildArgs[0]?.docName).toBe('fileB');
    expect(buildArgs[0]?.mentions).toContain('fileA.md');
    expect(buildArgs[0]?.mentions).not.toContain('fileB.md');
  });

  test('dispatch carries the .mdx relative path for an active .mdx lead', async () => {
    pageMeta = new Map([['fileA', MDX_PAGE]]);
    renderComposer('fileA');
    await typePrompt('drafting');
    await screen.findByTestId('composer-context-chip-file-fileA.mdx');

    await userEvent.click(sendButton());
    await waitFor(() => expect(dispatchCalls).toHaveLength(1));

    expect(buildArgs[0]?.docName).toBe('fileA');
    expect(buildArgs[0]?.docRelativePath).toBe('fileA.mdx');
    expect(buildArgs[0]?.mentions).not.toContain('fileA.mdx');
  });

  test('dismissing all file chips with no inline mentions falls back to project scope', async () => {
    renderComposer('fileA');
    await typePrompt('drafting');
    await screen.findByTestId('composer-context-chip-file-fileA.md');
    await userEvent.click(screen.getByRole('button', { name: /Remove fileA\.md from context/i }));

    await userEvent.click(sendButton());
    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(buildArgs[0]?.docName).toBeNull();
    expect(buildArgs[0]?.mentions).toEqual([]);
  });

  test('the file-chip set + dismissals reset after a dispatch', async () => {
    renderComposer('fileA');
    await typePrompt('drafting');
    await screen.findByTestId('composer-context-chip-file-fileA.md');

    await userEvent.click(sendButton());
    await waitFor(() => expect(getInput().value).toBe(''));
    expect(screen.queryByTestId('composer-context-chips')).toBeNull();

    await typePrompt('again');
    expect(await screen.findByTestId('composer-context-chip-file-fileA.md')).toBeTruthy();
  });
});

describe('BottomComposer (compact selection chip + preview)', () => {
  const headingSel = {
    surface: 'wysiwyg',
    docName: 'notes',
    markdown: '## Heading\n- item one\n- item two',
    charLen: 30,
    lineCount: 3,
  };
  const linesSel = {
    surface: 'source',
    docName: 'notes',
    markdown: 'a\nb\nc',
    charLen: 5,
    lineCount: 3,
    sourceLineStart: 10,
    sourceLineEnd: 12,
  };
  const frontmatterSel = {
    surface: 'frontmatter',
    docName: 'notes',
    markdown: 'a long description value',
    charLen: 24,
    lineCount: 1,
  };

  test('the chip label is compact (name + range), never raw markdown', () => {
    liveSelection = headingSel;
    renderComposer('notes');
    const pill = screen.getByTestId('composer-selection-pill');
    expect(pill.textContent).not.toContain('##');
    expect(pill.textContent).not.toContain('- item');
    expect(screen.getByTestId('composer-selection-peek').textContent).toContain('notes.md');
  });

  test('a source line selection labels the real line range', () => {
    liveSelection = linesSel;
    renderComposer('notes');
    expect(screen.getByTestId('composer-selection-peek').textContent).toContain('notes.md (10-12)');
  });

  test('expanding the chip peeks the light-rendered preview (no literal ## / -)', async () => {
    liveSelection = headingSel;
    renderComposer('notes');
    expect(screen.queryByTestId('composer-selection-preview')).toBeNull();

    await userEvent.click(screen.getByTestId('composer-selection-peek'));
    const preview = screen.getByTestId('composer-selection-preview');
    expect(preview.textContent).toContain('Heading');
    expect(preview.textContent).toContain('• item one');
    expect(preview.textContent).not.toContain('##');
    expect(preview.textContent).not.toContain('- item');
  });

  test('a frontmatter-surface selection pins the same pill as a body selection', async () => {
    liveFrontmatterSelection = frontmatterSel;
    renderComposer('notes');
    const pill = screen.getByTestId('composer-selection-pill');
    expect(pill).toBeTruthy();
    await userEvent.click(sendButton());
    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(buildArgs[0]?.selection).toMatchObject({ kind: 'inline' });
  });
});

describe('BottomComposer (dismiss / reopen)', () => {
  test('clicking the collapse handle calls onDismiss', async () => {
    const onDismiss = vi.fn(() => {});
    renderComposer('notes', { onDismiss });

    await userEvent.click(screen.getByRole('button', { name: 'Collapse Ask AI' }));

    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  test('when dismissed, the field renders nothing', () => {
    renderComposer('notes', { dismissed: true });

    expect(screen.queryByTestId('bottom-composer')).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Ask AI' })).toBeNull();
  });

  test('⇧⌘L while dismissed reopens (calls onReopen) instead of focusing', async () => {
    const onReopen = vi.fn(() => {});
    renderComposer('notes', { dismissed: true, onReopen });

    await pressOpenAskAiShortcut();

    expect(onReopen).toHaveBeenCalledTimes(1);
  });

  test('⇧⌘L reads the current dismissed state, so a dismiss on a live instance still reopens', async () => {
    const onReopen = vi.fn(() => {});
    const { rerender } = renderComposer('notes', { onReopen });

    rerender({ docName: 'notes', surface: 'wysiwyg', onReopen, dismissed: true });
    await pressOpenAskAiShortcut();

    expect(
      onReopen,
      'the open-Ask-AI subscription has no deps, so it is built once at mount and never rebuilt, ' +
        'and dismissing returns null only after every hook has run, which keeps that one ' +
        'subscription alive on the same instance. Reading `dismissed` and `onReopen` out of the ' +
        'mount closure instead of at call time would route a post-dismiss ⇧⌘L to the focus ' +
        'branch, where the input ref is already null, and the composer would never reopen',
    ).toHaveBeenCalledTimes(1);
  });
});

describe('BottomComposer (collapse tab)', () => {
  test('the collapse tab paints its own opaque fill, so the border it straddles cannot show through', () => {
    renderComposer('notes');

    const tab = screen.getByTestId('ask-ai-collapse');
    expect(tab.className).toContain('dark:bg-background');
    expect(tab.className).toContain('dark:hover:bg-muted');
    expect(tab.className).not.toMatch(/dark:bg-input\/30/);
  });
});

describe('BottomComposer (conflict footer stacking)', () => {
  test('the wrapper anchors its bottom to --conflict-footer-height, not a hard bottom-0', () => {
    renderComposer('notes');

    const wrapper = screen.getByTestId('bottom-composer');
    expect(wrapper.className).toContain('bottom-[var(--conflict-footer-height,0px)]');
    expect(wrapper.className).not.toMatch(/(?:^|\s)bottom-0(?:\s|$)/);
  });
});

describe('BottomComposer (failure + defensive guards)', () => {
  test.each(['setup-canceled', 'superseded'] as const)(
    '%s preserves the typed prompt for another send',
    async (reason) => {
      dispatchImpl = () => Promise.resolve({ ok: false, reason });

      renderComposer();
      await typePrompt('condense this doc');
      await userEvent.click(sendButton());

      await waitFor(() => expect(dispatchCalls).toHaveLength(1));
      await waitFor(() => expect(sendButton().disabled).toBe(false));
      expect(getInput().value).toBe('condense this doc');
      expect(recordAskedAiSpy).not.toHaveBeenCalled();
    },
  );

  test('an unsuccessful ({ok:false}) dispatch still clears the field and adds no bespoke toast', async () => {
    dispatchImpl = () => Promise.resolve({ ok: false });

    renderComposer();
    await typePrompt('condense this doc');
    await userEvent.click(sendButton());

    await waitFor(() => expect(getInput().value).toBe(''));
    expect(dispatchCalls).toHaveLength(1);
    expect(toastErrors).toHaveLength(0);
  });

  test('an unsuccessful ({ok:false}) dispatch does not record the Ask-AI onboarding step', async () => {
    dispatchImpl = () => Promise.resolve({ ok: false });

    renderComposer();
    await typePrompt('condense this doc');
    await userEvent.click(sendButton());

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    await waitFor(() => expect(getInput().value).toBe(''));
    expect(recordAskedAiSpy).not.toHaveBeenCalled();
  });

  test('a null build result surfaces a toast instead of a silent no-op', async () => {
    builderReturnsNull = true;

    renderComposer();
    await typePrompt('do the thing');
    await pressEnterInPrompt();

    await waitFor(() => expect(toastErrors).toHaveLength(1));
    expect(toastErrors[0]).toContain('send your prompt');
    expect(dispatchCalls).toHaveLength(0);
  });

  test('Enter committing an IME composition does not submit; a following plain Enter does', async () => {
    renderComposer();
    const input = getInput();
    await typePrompt('にほんご');

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(dispatchCalls).toHaveLength(0);

    await pressEnterInPrompt();
    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
  });
});

describe('BottomComposer ⇧⌘L — overlay gate', () => {
  test('claims ⇧⌘L with no overlay open', async () => {
    renderComposer();
    const claims = recordOpenAskAiClaims();

    await pressOpenAskAiShortcut();

    expect(claims).toEqual([true]);
  });

  test('declines ⇧⌘L while an overlay owns the keyboard', async () => {
    renderWithI18n(
      <TooltipProvider>
        <BottomComposer docName="notes" surface="wysiwyg" />
        <Dialog open>
          <DialogContent>
            <DialogTitle>Command palette</DialogTitle>
            <DialogDescription>Search files and commands</DialogDescription>
          </DialogContent>
        </Dialog>
      </TooltipProvider>,
    );
    await waitFor(() => expect(screen.getByRole('dialog')).not.toBeNull());
    const composerInput = document.querySelector('textarea');
    expect(composerInput).not.toBeNull();
    const claims = recordOpenAskAiClaims();

    await pressOpenAskAiShortcut();

    expect(claims).toEqual([false]);
    expect(document.activeElement).not.toBe(composerInput);
  });
});

describe('BottomComposer (end-of-document scroll compensation)', () => {
  const PORT_BOTTOM = 700;
  const CARD_TOP = 600;
  const CARET_INSIDE_THE_GAP = 700;
  const CARET_INSIDE_THE_GAP_AFTER_A_REVEAL = 900;
  const planted: HTMLElement[] = [];
  const editors: Editor[] = [];
  const cmViews: CodeMirrorView[] = [];
  const registered: Array<{ docName: string; editor: Editor }> = [];
  const registeredCmViews: Array<{ docName: string; view: CodeMirrorView }> = [];

  async function registerCaseEditor(docName: string, editor: Editor): Promise<void> {
    const { registerEditor } = await import('@/editor/active-editor');
    registerEditor(docName, editor);
    registered.push({ docName, editor });
  }

  async function registerCaseCmView(
    docName: string,
    host: FullPageCmHost,
    view: CodeMirrorView,
  ): Promise<void> {
    const { registerFullPageCmView } = await import('@/editor/full-page-cm-views');
    registerFullPageCmView(docName, view, host);
    registeredCmViews.push({ docName, view });
  }

  function trackScroll(el: HTMLElement, scrollTop: number): number[] {
    const writes: number[] = [];
    let current = scrollTop;
    Object.defineProperty(el, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => current,
      set: (next: number) => {
        current = next;
        writes.push(next);
      },
    });
    el.getBoundingClientRect = () => new DOMRect(0, 0, 0, PORT_BOTTOM);
    return writes;
  }

  function plantScrollport(scrollTop: number): { el: HTMLElement; writes: number[] } {
    const el = document.createElement('div');
    el.className = 'editor-doc-scroll';
    const writes = trackScroll(el, scrollTop);
    document.body.appendChild(el);
    planted.push(el);
    return { el, writes };
  }

  function plantCmScrollport(
    host: FullPageCmHost,
    scrollTop: number,
    caretDocY: number,
  ): { view: CodeMirrorView; writes: number[] } {
    const outer = document.createElement('div');
    outer.className = 'editor-doc-scroll';
    const selector = FULL_PAGE_CM_HOST_SELECTORS[host];
    const hostEl = document.createElement('div');
    if (selector.startsWith('[')) hostEl.setAttribute(selector.slice(1, -1), '');
    else hostEl.className = selector.slice(1);
    outer.append(hostEl);
    document.body.append(outer);
    planted.push(outer);
    const view = new CodeMirrorView({ parent: hostEl, doc: 'caret' });
    cmViews.push(view);
    const writes = trackScroll(view.scrollDOM, scrollTop);
    vi.spyOn(view, 'coordsAtPos').mockImplementation(() => ({
      top: caretDocY - view.scrollDOM.scrollTop - 18,
      bottom: caretDocY - view.scrollDOM.scrollTop,
      left: 0,
      right: 0,
    }));
    return { view, writes };
  }

  function plantPortal(attributes: Record<string, string>): HTMLElement {
    const portal = document.createElement('div');
    for (const [name, value] of Object.entries(attributes)) portal.setAttribute(name, value);
    const row = document.createElement('button');
    row.type = 'button';
    portal.appendChild(row);
    document.body.appendChild(portal);
    planted.push(portal);
    return row;
  }

  function caretEditor(port: { el: HTMLElement }, caretDocY: number): Editor {
    const element = document.createElement('div');
    port.el.appendChild(element);
    const editor = new Editor({ element, extensions: [StarterKit], content: '<p>caret</p>' });
    editors.push(editor);
    vi.spyOn(editor.view, 'coordsAtPos').mockImplementation(() => ({
      top: caretDocY - port.el.scrollTop - 18,
      bottom: caretDocY - port.el.scrollTop,
      left: 0,
      right: 0,
    }));
    return editor;
  }

  let nowSpy: ReturnType<typeof vi.spyOn> | null = null;
  let realGetBoundingClientRect: (this: Element) => DOMRect;

  function giveTheCardALayoutBox(): void {
    realGetBoundingClientRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      return this.matches('[data-testid="ask-ai-composer-card"]')
        ? new DOMRect(0, CARD_TOP, 0, PORT_BOTTOM - CARD_TOP)
        : realGetBoundingClientRect.call(this);
    };
  }

  function holdTheBackstopTimer(): void {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  }

  async function cardResizeDelivered(): Promise<void> {
    const card = screen.getByTestId('ask-ai-composer-card');
    await act(
      () =>
        new Promise<void>((resolve) => {
          const observer = new ResizeObserver(() => {
            observer.disconnect();
            resolve();
          });
          observer.observe(card);
        }),
    );
  }

  const nextFrame = () =>
    act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

  beforeEach(async () => {
    const { __resetScrollRestoreCoordination } = await import(
      '@/editor/scroll-restore-coordination'
    );
    __resetScrollRestoreCoordination();
    nowSpy = vi.spyOn(performance, 'now').mockReturnValue(0);
    giveTheCardALayoutBox();
  });

  afterEach(async () => {
    cleanup();
    Element.prototype.getBoundingClientRect = realGetBoundingClientRect;
    vi.useRealTimers();
    nowSpy?.mockRestore();
    nowSpy = null;
    const { unregisterEditor } = await import('@/editor/active-editor');
    for (const { docName, editor } of registered.splice(0)) unregisterEditor(docName, editor);
    const { unregisterFullPageCmView } = await import('@/editor/full-page-cm-views');
    for (const { docName, view } of registeredCmViews.splice(0)) {
      unregisterFullPageCmView(docName, view);
    }
    const { __resetScrollRestoreCoordination } = await import(
      '@/editor/scroll-restore-coordination'
    );
    __resetScrollRestoreCoordination();
    for (const editor of editors.splice(0)) editor.destroy();
    for (const view of cmViews.splice(0)) view.destroy();
    for (const el of planted.splice(0)) el.remove();
  });

  test('clamps only the scrollport the reader had already parked at its end', async () => {
    holdTheBackstopTimer();
    const nearEnd = plantScrollport(380);
    const midDocument = plantScrollport(100);

    renderComposer();
    await nextFrame();

    expect(
      nearEnd.writes,
      'a reader already at the end of the document has to be carried down as the card grows, ' +
        'which is the whole compensation this component performs',
    ).not.toHaveLength(0);
    expect(
      nearEnd.el.scrollTop,
      'the clamp target is `scrollHeight - clientHeight`, 1000 - 600 here, and the reader started ' +
        'at 380 — inside the 40px slack but not at the end. Writing back the position already ' +
        'held under-clamps by the difference, which the e2e oracle tolerates up to the resting ' +
        'clearance',
    ).toBe(400);
    expect(
      midDocument.writes,
      'a scrollport parked mid-document must be left alone. Dropping the pinned filter turns ' +
        'every composer resize into a scroll-jack to the end of every enumerated surface',
    ).toHaveLength(0);
  });

  test('reveals the caret when the composer opens and leaves the scrollport alone on a document switch', async () => {
    const port = plantScrollport(100);
    await registerCaseEditor('opened-doc', caretEditor(port, CARET_INSIDE_THE_GAP));
    await registerCaseEditor(
      'switched-doc',
      caretEditor(port, CARET_INSIDE_THE_GAP_AFTER_A_REVEAL),
    );

    const { rerender } = renderComposer('opened-doc', {}, { strict: true });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes,
      'the composer arriving over the document is the transition this reveal exists for. This ' +
        'case renders with `reactStrictMode` because the reveal effect schedules a frame its own ' +
        'cleanup cancels: a double-invoked mount has to re-schedule and still reveal',
    ).not.toHaveLength(0);

    const afterOpen = port.writes.length;
    rerender({ docName: 'switched-doc', surface: 'wysiwyg' });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes.length,
      'switching documents under an already-mounted, already-open composer is not the card ' +
        'arriving over a caret. Scrolling `.editor-doc-scroll` here is a delta ' +
        'ScrollPreservingContainer did not write, so it reads as an external scroll and abandons ' +
        'the restore it is mid-way through. The completed arrival has consumed its reveal, so ' +
        '`switched-doc` must keep its viewport even with a caret below the occlusion line',
    ).toBe(afterOpen);
  });

  test('a document switch inside the pending reveal frame reveals neither document', async () => {
    const port = plantScrollport(100);
    await registerCaseEditor('arrived-over-doc', caretEditor(port, CARET_INSIDE_THE_GAP));
    await registerCaseEditor(
      'switched-under-doc',
      caretEditor(port, CARET_INSIDE_THE_GAP_AFTER_A_REVEAL),
    );

    const { rerender } = renderComposer('arrived-over-doc');
    rerender({ docName: 'switched-under-doc', surface: 'wysiwyg' });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes,
      'the reveal reads the card geometry a frame after the effect schedules it, and a switch ' +
        'inside that window re-aims it: the frame was scheduled for the document the card ' +
        'arrived over, and the document under the card is now a different one. Revealing either ' +
        'scrolls `.editor-doc-scroll` during the switch restore, which is the write the ' +
        'doc-switch case above exists to forbid',
    ).toHaveLength(0);
  });

  test('a surface toggle under a mounted composer reveals neither surface', async () => {
    const wysiwygPort = plantScrollport(100);
    const cmPort = plantCmScrollport('textDocEditor', 100, CARET_INSIDE_THE_GAP);
    await registerCaseEditor('toggled-doc', caretEditor(wysiwygPort, CARET_INSIDE_THE_GAP));
    await registerCaseCmView('toggled-doc', 'textDocEditor', cmPort.view);

    const { rerender } = renderComposer('toggled-doc');
    await nextFrame();
    await nextFrame();
    const afterOpen = wysiwygPort.writes.length;

    rerender({ docName: 'toggled-doc', surface: 'source' });
    await nextFrame();
    await nextFrame();

    expect(
      cmPort.writes,
      'toggling into source mode under an already-open card is not the card arriving. ' +
        'mode-switch-landing owns where the source view lands, and a reveal firing here writes a ' +
        'scroll delta that landing did not make. The completed arrival has consumed its reveal, ' +
        'so the source viewport must stay with its mode-switch landing',
    ).toHaveLength(0);
    expect(wysiwygPort.writes.length).toBe(afterOpen);
  });

  test('a surface toggle inside the pending reveal frame reveals neither surface', async () => {
    const wysiwygPort = plantScrollport(100);
    const cmPort = plantCmScrollport('textDocEditor', 100, CARET_INSIDE_THE_GAP);
    await registerCaseEditor('mid-frame-doc', caretEditor(wysiwygPort, CARET_INSIDE_THE_GAP));
    await registerCaseCmView('mid-frame-doc', 'textDocEditor', cmPort.view);

    const { rerender } = renderComposer('mid-frame-doc');
    rerender({ docName: 'mid-frame-doc', surface: 'source' });
    await nextFrame();
    await nextFrame();

    expect(
      wysiwygPort.writes,
      'the frame was scheduled for the surface the card arrived over, and the surface under the ' +
        'card is now a different one. Dropping the surface half of the in-frame staleness check ' +
        'lets that frame reveal the visual editor caret while the document is painting its ' +
        'source view',
    ).toHaveLength(0);
    expect(cmPort.writes).toHaveLength(0);
  });

  test('reveals the caret on a CodeMirror surface, not only in the visual editor', async () => {
    const port = plantCmScrollport('textDocEditor', 100, CARET_INSIDE_THE_GAP);
    await registerCaseCmView('text-doc', 'textDocEditor', port.view);

    renderComposer('text-doc', {}, { surface: 'source' });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes,
      'the component has to forward the surface it was given rather than reveal only on ' +
        'wysiwyg. Restoring a wysiwyg-only guard here leaves every CodeMirror surface with the ' +
        'caret under the card, which is the bug, and the module-level caret-reveal tests cannot ' +
        'see it because they call the module directly',
    ).not.toHaveLength(0);
  });

  test('a CodeMirror host that registers after the arrival frame is not chased', async () => {
    const port = plantCmScrollport('textDocEditor', 100, CARET_INSIDE_THE_GAP);

    renderComposer('late-host-doc', {}, { surface: 'source' });
    await nextFrame();
    await nextFrame();

    await registerCaseCmView('late-host-doc', 'textDocEditor', port.view);
    await nextFrame();
    await nextFrame();

    expect(
      port.writes,
      'a lazily loaded text or Mermaid host can finish mounting after the one reveal frame. ' +
        'Leaving that arrival alone is deliberate. All three full-page CodeMirror hosts build ' +
        'their EditorView with no selection, so a view that registers this late has its caret ' +
        'at position 0, which a bottom-anchored card cannot occlude. Subscribing to ' +
        'subscribeFullPageCmViewRegistry to retry would turn the one-shot reveal into a ' +
        'deferred write against a scrollport that mode-switch landing or scroll restore is ' +
        'still placing, which is the write the document-switch cases above and the ' +
        'yielded-frame cases below forbid. The stub caret here sits inside the gap, so a retry ' +
        'implementation reds this',
    ).toHaveLength(0);
  });

  test('a remount with the composer still open reveals again', async () => {
    const port = plantScrollport(100);
    await registerCaseEditor('remounted-doc', caretEditor(port, CARET_INSIDE_THE_GAP));

    const { unmount } = renderComposer('remounted-doc', {}, { strict: true });
    await nextFrame();
    await nextFrame();
    expect(port.writes).not.toHaveLength(0);

    unmount();
    port.el.scrollTop = 100;
    const beforeRemount = port.writes.length;

    renderComposer('remounted-doc', {}, { strict: true });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes.length,
      'the composer unmounts whenever the terminal or agents column opens, so closing one puts ' +
        'the card back over a document it never left. That is the card arriving, not a switch ' +
        'underneath a mounted one, so a fresh mount reveals again',
    ).toBeGreaterThan(beforeRemount);
  });

  test('a composer mounted under a hidden editor reveals on its first visible arrival, and a later hide and show does not reveal again', async () => {
    const port = plantScrollport(100);
    await registerCaseEditor('hidden-mount-doc', caretEditor(port, CARET_INSIDE_THE_GAP));

    const { rerender } = renderComposer(
      'hidden-mount-doc',
      { editorVisible: false },
      { strict: true },
    );
    await nextFrame();
    await nextFrame();
    expect(
      port.writes,
      'a hidden editor card has no caret on screen for the composer to clear, so a mount under ' +
        'it has to leave the scrollport alone',
    ).toHaveLength(0);

    rerender({ docName: 'hidden-mount-doc', surface: 'wysiwyg', editorVisible: true });
    await nextFrame();
    await nextFrame();
    expect(
      port.writes,
      'the editor showing for the first time under a composer that mounted while it was hidden ' +
        'is the card arriving over a caret it has never revealed. Gating the reveal on the ' +
        'mount-time visibility alone leaves that caret under the card',
    ).not.toHaveLength(0);

    port.el.scrollTop = 100;
    const beforeRoundTrip = port.writes.length;
    rerender({ docName: 'hidden-mount-doc', surface: 'wysiwyg', editorVisible: false });
    await nextFrame();
    rerender({ docName: 'hidden-mount-doc', surface: 'wysiwyg', editorVisible: true });
    await nextFrame();
    await nextFrame();
    expect(
      port.writes.length,
      'a Chat visit hides and shows the editor under a composer that already revealed. That is ' +
        'not an arrival, and a reveal here writes a delta the viewport restore did not make. The ' +
        'scroll is reset into the gap first, so a reveal on every show reds this',
    ).toBe(beforeRoundTrip);
  });

  test('a reveal frame yields to a held scroll suppression, and a reopen recovers it', async () => {
    const { acquireScrollRestoreSuppression } = await import(
      '@/editor/scroll-restore-coordination'
    );
    const port = plantScrollport(100);
    await registerCaseEditor('held-doc', caretEditor(port, CARET_INSIDE_THE_GAP));
    const held = acquireScrollRestoreSuppression('held-doc', 'navigation');

    const { rerender } = renderComposer('held-doc', {}, { strict: true });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes,
      'a landing or a navigation seam owns the scrollport while it holds a suppression, and it ' +
        'will place the document itself. The reveal has to yield rather than fight it',
    ).toHaveLength(0);

    held.release();
    rerender({ docName: 'held-doc', surface: 'wysiwyg', dismissed: true });
    await nextFrame();
    rerender({ docName: 'held-doc', surface: 'wysiwyg' });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes,
      'yielding costs the caret its reveal for that arrival, so it stays where the seam left it ' +
        'until the card arrives again. Closing and reopening flips `dismissed`, which marks the ' +
        'arrival reveal owed again and re-runs the effect, so it reveals',
    ).not.toHaveLength(0);
  });

  test('a reveal frame that yielded does not fire on the next document switch', async () => {
    const { acquireScrollRestoreSuppression } = await import(
      '@/editor/scroll-restore-coordination'
    );
    const port = plantScrollport(100);
    await registerCaseEditor('yielded-doc', caretEditor(port, CARET_INSIDE_THE_GAP));
    await registerCaseEditor(
      'after-yield-doc',
      caretEditor(port, CARET_INSIDE_THE_GAP_AFTER_A_REVEAL),
    );
    const held = acquireScrollRestoreSuppression('yielded-doc', 'navigation');

    const { rerender } = renderComposer('yielded-doc', {}, { strict: true });
    await nextFrame();
    await nextFrame();
    expect(
      port.writes,
      'precondition: the frame has to reach the held suppression and yield, or the switch ' +
        'below measures a latch that was never at risk',
    ).toHaveLength(0);

    held.release();
    rerender({ docName: 'after-yield-doc', surface: 'wysiwyg' });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes,
      'a frame that yielded to a seam must not be retried on the next document switch, or the ' +
        'reveal lands against a scrollport ScrollPreservingContainer is restoring and the ' +
        'restore is abandoned. The effect does not re-run on a switch, so a yield costs that ' +
        'arrival its reveal and nothing carries over',
    ).toHaveLength(0);
  });

  test('stops clamping once the 300ms compensation budget is spent', async () => {
    holdTheBackstopTimer();
    const atEnd = plantScrollport(380);

    renderComposer();
    await cardResizeDelivered();
    await nextFrame();
    const beforeDeadline = atEnd.writes.length;
    expect(beforeDeadline).not.toBe(0);

    nowSpy?.mockReturnValue(301);
    await nextFrame();
    await nextFrame();

    expect(
      atEnd.writes.length,
      'without the elapsed-time exit the compensator stops being a burst that tracks one card ' +
        'resize and becomes a permanent clamp, holding every pinned scrollport at its end for the ' +
        'life of the mount and fighting every programmatic scroll that fires none of the four ' +
        'cancel events — CodeMirror reveal, outline navigation, find-jump, scroll restore',
    ).toBe(beforeDeadline);
  });

  const CANCEL_EVENTS = [
    ['keydown', (target: HTMLElement) => fireEvent.keyDown(target, { key: 'PageUp' })],
    ['mousedown', (target: HTMLElement) => fireEvent.mouseDown(target)],
    ['wheel', (target: HTMLElement) => fireEvent.wheel(target, { deltaY: 64 })],
    ['touchstart', (target: HTMLElement) => fireEvent.touchStart(target)],
  ] as const;

  test.each(CANCEL_EVENTS)(
    'a %s outside the card cancels the clamp, one inside it does not',
    async (eventName, fire) => {
      holdTheBackstopTimer();
      const atEnd = plantScrollport(400);

      renderComposer();
      await cardResizeDelivered();
      await nextFrame();
      const beforeInside = atEnd.writes.length;
      expect(beforeInside).not.toBe(0);

      fire(getInput());
      await nextFrame();
      expect(
        atEnd.writes.length,
        `driving the composer is what grows the card, so a ${eventName} inside it must not stop ` +
          'the clamp that tracks the growth',
      ).toBeGreaterThan(beforeInside);

      const beforeOutside = atEnd.writes.length;
      fire(document.body);
      await nextFrame();
      await nextFrame();
      expect(
        atEnd.writes.length,
        `a ${eventName} outside the card is the reader taking over the scroll, so without it in ` +
          'the cancel set the clamp fights them for the rest of its 300ms budget',
      ).toBe(beforeOutside);
    },
  );

  test.each(CANCEL_EVENTS)(
    'a %s in a composer-owned portal keeps the clamp, the same event in a document popup cancels it',
    async (eventName, fire) => {
      holdTheBackstopTimer();
      const atEnd = plantScrollport(400);
      const composerPortalRow = plantPortal({
        'data-radix-popper-content-wrapper': '',
        'data-composer-portal': '',
      });
      const documentPopupRow = plantPortal({ 'data-suggestion-popup': 'tag-suggestion' });

      renderComposer();
      await cardResizeDelivered();
      await nextFrame();
      const beforePortal = atEnd.writes.length;
      expect(beforePortal).not.toBe(0);

      fire(composerPortalRow);
      await nextFrame();
      expect(
        atEnd.writes.length,
        `the composer's own agent menu is portalled out of the card, so a ${eventName} inside it ` +
          'is still the author driving the composer and must not stop the clamp that tracks the ' +
          'growth that click causes',
      ).toBeGreaterThan(beforePortal);

      const beforeDocumentPopup = atEnd.writes.length;
      fire(documentPopupRow);
      await nextFrame();
      await nextFrame();
      expect(
        atEnd.writes.length,
        `a ${eventName} in the document body's own tag/slash/wiki-link popup is the reader ` +
          'working in the document, not in the composer. Matching bare [data-suggestion-popup] ' +
          'or bare [data-radix-popper-content-wrapper] exempts every popup and every Radix ' +
          'surface in the app, so the clamp keeps forcing pinned scrollports to their end while ' +
          'the reader interacts with something else entirely',
      ).toBe(beforeDocumentPopup);
    },
  );

  test('the composer portal exemption covers exactly the popups the composer owns', async () => {
    const { COMPOSER_SUGGESTION_POPUP_LABELS } = await import('./BottomComposer');
    expect(
      [...COMPOSER_SUGGESTION_POPUP_LABELS].toSorted(),
      'this list is the whole definition of which suggestion popups the clamp treats as the ' +
        "author's own surface. Dropping a member silently reclassifies a popup the composer owns " +
        'as a foreign surface, so picking a row in it cancels the clamp and drops the last line ' +
        'back under the growing card. The per-label cases below also cover that direction. Each ' +
        'row still plants its own popup, so dropping a member from production reds there too. ' +
        'What only this equality catches is production growing past this expectation, which then ' +
        'gets no case of its own, and this expectation shrinking below production. An edit that ' +
        'drops a label from both lists at once is invisible to both, which is why membership ' +
        'stays a judgment call',
    ).toEqual([...EXPECTED_COMPOSER_POPUP_LABELS].toSorted());
  });

  test.each(EXPECTED_COMPOSER_POPUP_LABELS)(
    'a mousedown in the %s popup keeps the clamp, because the composer owns that popup',
    async (label) => {
      holdTheBackstopTimer();
      const atEnd = plantScrollport(400);
      const composerPopupRow = plantPortal({ 'data-suggestion-popup': label });

      renderComposer();
      await cardResizeDelivered();
      await nextFrame();
      const before = atEnd.writes.length;
      expect(before).not.toBe(0);

      fireEvent.mouseDown(composerPopupRow);
      await nextFrame();
      await nextFrame();
      expect(
        atEnd.writes.length,
        `the ${label} popup is the composer's own suggestion menu, portalled to the body rather ` +
          'than nested in the card, so picking a row in it is the author driving the composer. ' +
          'A selector fragment that no longer matches this label silently reclassifies a popup ' +
          'the composer owns as a foreign surface and cancels the clamp on the click that grows ' +
          'the card',
      ).toBeGreaterThan(before);
    },
  );

  test('a dep change mid-burst supersedes the in-flight clamp instead of stacking a second loop on it', async () => {
    holdTheBackstopTimer();
    const atEnd = plantScrollport(400);
    const { rerender } = renderComposer();
    await cardResizeDelivered();
    await nextFrame();
    expect(atEnd.writes.length).not.toBe(0);

    rerender({ docName: 'notes', surface: 'wysiwyg', dismissed: true });
    await nextFrame();

    const beforeSettleFrame = atEnd.writes.length;
    await nextFrame();
    expect(
      atEnd.writes.length - beforeSettleFrame,
      'React tears the old effect down before it sets the new one up, and the destructor runs a ' +
        'settle pass for the collapsing card. If the disposal token lives inside the effect ' +
        'callback the incoming run starts blind to that settle pass, so dismiss, reopen, a ' +
        'markdown-mode toggle and a document switch each leave a second per-frame writer and a ' +
        'second set of four window listeners on the same scrollport. The token has to outlive a ' +
        'single effect run for the incoming run to supersede the outgoing one',
    ).toBe(1);
  });

  test('unmounting supersedes the in-flight clamp instead of stacking a second loop on it', async () => {
    holdTheBackstopTimer();
    const atEnd = plantScrollport(400);

    const { unmount } = renderComposer();
    await cardResizeDelivered();
    await nextFrame();
    expect(atEnd.writes.length).not.toBe(0);

    unmount();
    await nextFrame();

    const beforeSettleFrame = atEnd.writes.length;
    await nextFrame();
    expect(
      atEnd.writes.length - beforeSettleFrame,
      'the destructor runs a settle pass for the collapsing card, so it must first dispose the ' +
        'burst it is replacing. Without a shared disposal token both loops keep writing, so every ' +
        'unmount and every coalesced resize adds another window listener set and another writer ' +
        'to the same scrollport',
    ).toBe(1);

    nowSpy?.mockReturnValue(301);
    await nextFrame();
    const afterDeadline = atEnd.writes.length;
    await nextFrame();
    expect(
      atEnd.writes.length,
      'the post-unmount settle pass is a burst like any other, so it has to stop writing at the ' +
        'same 300ms deadline rather than owning the scrollport for the life of the page',
    ).toBe(afterDeadline);
  });

  test('unmounting a dismissed composer releases the settle clamp instead of leaving it ownerless', async () => {
    holdTheBackstopTimer();
    const atEnd = plantScrollport(400);
    const { rerender, unmount } = renderComposer();
    await cardResizeDelivered();
    await nextFrame();
    rerender({ docName: 'notes', surface: 'wysiwyg', dismissed: true });
    await nextFrame();
    unmount();
    await nextFrame();
    const afterUnmount = atEnd.writes.length;
    await nextFrame();
    await nextFrame();
    expect(
      atEnd.writes.length,
      'the collapsed branch installs a clamp of its own, four window listeners, a per-frame ' +
        'writer and a 400ms backstop, so unmounting out of it has to release the token. Without ' +
        'a destructor the burst keeps pinning live document scrollports after the component is gone',
    ).toBe(afterUnmount);
  });

  test('the 400ms backstop tears the clamp down when the elapsed-time deadline never arms', async () => {
    holdTheBackstopTimer();
    const atEnd = plantScrollport(400);

    renderComposer();
    await cardResizeDelivered();
    await nextFrame();
    expect(atEnd.writes.length).not.toBe(0);

    act(() => {
      vi.advanceTimersByTime(400);
    });

    const afterBackstop = atEnd.writes.length;
    await nextFrame();
    await nextFrame();
    expect(
      atEnd.writes.length,
      'the elapsed-time deadline only arms once the clock advances, and a clock that never ' +
        'advances is exactly the case where a frozen tab, a paused debugger or a machine that ' +
        'stops painting leaves the burst alive. The 400ms timer is the wall-clock backstop that ' +
        'ends it anyway, so without it the four window listeners and the per-frame writer outlive ' +
        'the card resize they were installed for. This case holds performance.now at 0 so the ' +
        'deadline arm cannot fire, and fakes only setTimeout and clearTimeout so that ' +
        'requestAnimationFrame keeps producing real frames',
    ).toBe(afterBackstop);
  });
});

describe('what the Ask AI @ picker is told to list first', () => {
  test('a doc view hands the picker the open doc and no chat attachments', () => {
    renderComposer('foo');

    const handed = screen
      .getByRole('textbox', { name: 'Ask AI' })
      .getAttribute('data-mention-recency');
    expect(JSON.parse(handed ?? 'null')).toEqual({ currentDocName: 'foo', recentPaths: [] });
  });

  test('a folder view has no doc to pin', () => {
    renderWithI18n(<Composer folderPath="specs" />);

    const handed = screen
      .getByRole('textbox', { name: 'Ask AI' })
      .getAttribute('data-mention-recency');
    expect(JSON.parse(handed ?? 'null')).toEqual({ currentDocName: null, recentPaths: [] });
  });
});

expectPageListDoublesToConform('usePageList');
describe('BottomComposer (composer inset publication)', () => {
  test('publishes its height to the inset surfaces without restyling the document root', async () => {
    const { ASK_COMPOSER_HEIGHT_VAR, publishedAskComposerHeightPx } = await import(
      '@/editor/ask-composer-inset'
    );
    const scroller = document.createElement('div');
    scroller.className = 'editor-doc-scroll';
    document.body.append(scroller);
    try {
      const { unmount } = renderComposer();
      const published = publishedAskComposerHeightPx();
      expect(published).toBeGreaterThan(0);
      expect(
        document.documentElement.style.getPropertyValue(ASK_COMPOSER_HEIGHT_VAR),
        'an inline custom property on <html> changes the style of every element in the ' +
          'document, so each composer resize restyled the whole open document',
      ).toBe('');
      expect(getComputedStyle(scroller).getPropertyValue(ASK_COMPOSER_HEIGHT_VAR)).toBe(
        `${published}px`,
      );
      unmount();
      expect(publishedAskComposerHeightPx()).toBe(0);
      expect(
        getComputedStyle(scroller).getPropertyValue(ASK_COMPOSER_HEIGHT_VAR),
        'withdrawing the inset leaves the scrollport on the initial value the app stylesheet ' +
          'registers for the property, not on the height the composer published',
      ).toBe('0px');
    } finally {
      scroller.remove();
    }
  });

  test('dismissing a live composer withdraws the inset it published', async () => {
    const { publishedAskComposerHeightPx } = await import('@/editor/ask-composer-inset');
    const { rerender } = renderComposer();
    expect(publishedAskComposerHeightPx()).toBeGreaterThan(0);
    rerender({ docName: 'notes', surface: 'wysiwyg', dismissed: true });
    expect(
      publishedAskComposerHeightPx(),
      'a dismissed card that keeps its published height leaves the document padded for a ' +
        'composer that is no longer there',
    ).toBe(0);
  });
});
