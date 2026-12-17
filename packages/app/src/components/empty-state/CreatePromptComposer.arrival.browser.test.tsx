import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type CreateScenario,
  TERMINAL_CLI_IDS,
  type TerminalCli,
} from '@inkeep/openknowledge-core/handoff';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { JSONContent } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { localBrainHref } from '@/cloud-web/this-computer-paths';
import {
  __resetComposerDraftForTests,
  getComposerDraft,
  setComposerDraftDoc,
} from '@/components/composer-draft-store';
import { TerminalLaunchProvider } from '@/components/handoff/TerminalLaunchContext';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import { TooltipProvider } from '@/components/ui/tooltip';
import { reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { sessionItem } from '@/lib/browser-storage/web-storage';
import {
  peekHomeAsk,
  queueHomeArrival,
  rememberHomeAsk,
  settleHomeAsk,
  takeArrivalPrompt,
} from '@/lib/home-ask';
import {
  IN_APP_THREAD_ID,
  loadStickyAgent,
  saveStickyAgent,
  terminalCliId,
  threadAgentId,
} from '@/lib/unified-agent-store';

const brainFolder = vi.hoisted(() => {
  const known = { contentDir: '/tmp/field-notes', pathSeparator: '/' };
  let shown: typeof known | null = known;
  const listeners = new Set<() => void>();
  return {
    known,
    get: () => shown,
    set(next: typeof known | null) {
      shown = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});
vi.mock('@/lib/use-brain', async () => {
  const { useSyncExternalStore } = await import('react');
  return { useBrain: () => useSyncExternalStore(brainFolder.subscribe, brainFolder.get) };
});
const { dispatch } = vi.hoisted(() => ({
  dispatch: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
}));
vi.mock('@/components/handoff/useHandoffDispatch', async () => ({
  ...(await vi.importActual('@/components/handoff/useHandoffDispatch')),
  useHandoffDispatch: () => ({ dispatch }),
}));
const { recordOnboardingUsedAgents } = vi.hoisted(() => ({ recordOnboardingUsedAgents: vi.fn() }));
vi.mock('@/lib/onboarding-signals', () => ({ recordOnboardingUsedAgents }));

vi.mock('@/lib/documents-fetch', async () => ({
  ...(await vi.importActual('@/lib/documents-fetch')),
  fetchDocumentListShared: async () => ({ entries: [], request: 1, listed: null }),
}));

const { CreatePromptComposer } = await import('./CreatePromptComposer');
const { EmptyEditorState } = await import('@/components/EmptyEditorState');
const { PageListProvider } = await import('@/components/PageListContext');

function heldFile(name: string): { file: File; release: () => void } {
  const file = new File(['# Notes'], name, { type: 'text/markdown' });
  const read = Promise.withResolvers<void>();
  const bytes = file.arrayBuffer.bind(file);
  file.arrayBuffer = async () => {
    await read.promise;
    return bytes();
  };
  return { file, release: () => read.resolve() };
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const CODEX = threadAgentId({ source: 'registry', id: 'codex-acp' });

function arriveFromHome(
  ask: { prompt: string; agent: string; agentName: string },
  files: readonly File[] = [],
) {
  rememberHomeAsk({ brainPath: window.location.pathname, ...ask }, files);
  queueHomeArrival();
}

let query: QueryClient;
let launches: AgentThreadLaunchDetail[] = [];
let stopListening: () => void = () => {};

function installDesktopAppDetection(
  cliInstalledMap?: OkDesktopBridge['terminal']['cliInstalledMap'],
) {
  const detectProtocol = vi.fn(async (_scheme: string) => ({ installed: true }));
  window.okDesktop = {
    platform: 'darwin',
    windowKind: 'main',
    config: { ptyAvailable: cliInstalledMap !== undefined },
    shell: { detectProtocol },
    ...(cliInstalledMap && { terminal: { cliInstalledMap } }),
  } as unknown as OkDesktopBridge;
  return detectProtocol;
}

function enterCloudBrainOnDesktop() {
  const detectProtocol = installDesktopAppDetection();
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://cloud.example')), accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
    },
    name: 'field-notes',
  });
  return detectProtocol;
}

function settlingTerminalLaunch(started = true) {
  return vi.fn((_input: unknown, _cli: unknown, onSettled?: (started: boolean) => void) => {
    onSettled?.(started);
  });
}

function heldTerminalLaunch() {
  const replies: Array<(started: boolean) => void> = [];
  const launchInTerminal = vi.fn(
    (_input: unknown, _cli: unknown, onSettled?: (started: boolean) => void) => {
      if (onSettled !== undefined) replies.push(onSettled);
    },
  );
  const reply = (started: boolean) => {
    const settle = replies.shift();
    if (settle === undefined) throw new Error('the composer passed no reply callback');
    act(() => settle(started));
  };
  return { launchInTerminal, reply };
}

function renderComposer(
  terminal: Parameters<typeof TerminalLaunchProvider>[0]['value'] = null,
  scenario: CreateScenario = 'existing-repo',
) {
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TerminalLaunchProvider value={terminal}>
          <TooltipProvider>
            <CreatePromptComposer scenario={scenario} />
          </TooltipProvider>
        </TerminalLaunchProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

beforeEach(() => {
  localStorage.setItem(
    'ok-acp-registered-agents-v1',
    JSON.stringify({
      agents: [{ source: 'registry', id: 'codex-acp', name: 'Codex' }],
      defaultKey: 'registry:codex-acp',
    }),
  );
  reloadRegisteredAgentsFromStorage();
  i18n.load('en', {});
  i18n.activate('en');
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  dispatch.mockClear();
  launches = [];
  stopListening = subscribeToAgentThreadLaunchRequests((detail) => launches.push(detail));
});

afterEach(() => {
  brainFolder.set(brainFolder.known);
  stopListening();
  cleanup();
  query.clear();
  const kept = peekHomeAsk();
  if (kept !== null) settleHomeAsk(kept.id);
  takeArrivalPrompt(window.location.pathname);
  sessionStorage.clear();
  delete window.okDesktop;
  switchBrainScope({ brainPath: null });
  localStorage.clear();
  __resetComposerDraftForTests();
  reloadRegisteredAgentsFromStorage();
  recordOnboardingUsedAgents.mockClear();
});

const SAVED_DRAFT: JSONContent = {
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Finish the onboarding notes' }] },
  ],
};

function storedDraft(): JSONContent | null {
  __resetComposerDraftForTests();
  return getComposerDraft().doc;
}

describe('a prompt sent from Home', () => {
  test('starts a chat with the chosen agent, carrying only what was typed', async () => {
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]).toMatchObject({
      agent: { source: 'registry', id: 'codex-acp' },
      prompt: 'Summarize this week',
    });
  });

  test('sends a Home ask to an in-app agent while the brain folder is still unknown', async () => {
    brainFolder.set(null);
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]).toMatchObject({ prompt: 'Summarize this week', entryPoint: 'home' });
  });

  test('sends a Home ask with files once they are read, when nothing changed meanwhile', async () => {
    const { file, release } = heldFile('notes.md');
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [file]);
    renderComposer();

    expect(await screen.findByText('Summarize these notes')).toBeVisible();
    expect(launches).toEqual([]);
    release();

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]).toMatchObject({ prompt: 'Summarize these notes', entryPoint: 'home' });
  });

  test('keeps a Home ask with files for an explicit Send when it is edited while they are read', async () => {
    setComposerDraftDoc(SAVED_DRAFT);
    const { file, release } = heldFile('notes.md');
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [file]);
    renderComposer();

    await userEvent.click(await screen.findByText('Summarize these notes'));
    await userEvent.keyboard('{End} briefly');
    expect(await screen.findByText('Summarize these notes briefly')).toBeVisible();
    await act(async () => release());
    await screen.findByRole('button', { name: /Remove notes\.md/ });
    await act(async () => {});

    expect(launches).toEqual([]);
    expect(screen.getByText('Summarize these notes briefly')).toBeVisible();
    expect(storedDraft()).toEqual(SAVED_DRAFT);
  });

  test('keeps a Home ask with files for an explicit Send when the agent is changed while they are read', async () => {
    localStorage.setItem(
      'ok-acp-registered-agents-v1',
      JSON.stringify({
        agents: [
          { source: 'registry', id: 'codex-acp', name: 'Codex' },
          { source: 'registry', id: 'claude-acp', name: 'Claude Agent' },
        ],
        defaultKey: 'registry:codex-acp',
      }),
    );
    reloadRegisteredAgentsFromStorage();
    const { file, release } = heldFile('notes.md');
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [file]);
    renderComposer();

    await screen.findByText('Summarize these notes');
    await userEvent.click(screen.getByRole('button', { name: 'Choose agent' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: /Claude/ }));
    await act(async () => release());
    await screen.findByRole('button', { name: /Remove notes\.md/ });
    await act(async () => {});

    expect(launches).toEqual([]);
  });

  test('still sends a Home ask with files when another surface changes the saved agent while they are read', async () => {
    const launchInTerminal = settlingTerminalLaunch();
    const { file, release } = heldFile('notes.md');
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [file]);
    renderComposer({ launchInTerminal, installedClis: { claude: true } });

    await screen.findByText('Summarize these notes');
    act(() => saveStickyAgent(terminalCliId('claude')));
    release();

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]).toMatchObject({ agent: { source: 'registry', id: 'codex-acp' } });
    expect(launchInTerminal).not.toHaveBeenCalled();
  });

  test('keeps a Home ask with files for an explicit Send when a file is swapped while another is read', async () => {
    const ready = new File(['# Ready'], 'ready.md', { type: 'text/markdown' });
    const { file: held, release } = heldFile('held.md');
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [
      ready,
      held,
    ]);
    renderComposer();

    await userEvent.click(await screen.findByRole('button', { name: /Remove ready\.md/ }));
    const dropped = new DataTransfer();
    dropped.items.add(new File(['# Swap'], 'swap.md', { type: 'text/markdown' }));
    const box = screen.getByRole('textbox');
    act(() => {
      for (const type of ['dragenter', 'dragover', 'drop'])
        box.dispatchEvent(
          new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dropped }),
        );
    });
    await screen.findByRole('button', { name: /Remove swap\.md/ });
    await act(async () => release());
    await screen.findByRole('button', { name: /Remove held\.md/ });
    await act(async () => {});

    expect(launches).toEqual([]);
  });

  test('reports an automatic send of an ask stored without its click as a Home launch', async () => {
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    const { askedAt: _dropped, ...stored } = JSON.parse(
      sessionStorage.getItem('ok-home-ask-v1') ?? expect.unreachable(),
    ) as Record<string, unknown>;
    sessionStorage.setItem('ok-home-ask-v1', JSON.stringify(stored));
    renderComposer();

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]).toMatchObject({ entryPoint: 'home', clickedAt: expect.any(Number) });
  });

  test('starts the chat in a desktop Cloud brain once its installed apps have been checked', async () => {
    const detectProtocol = enterCloudBrainOnDesktop();
    arriveFromHome({ prompt: 'Draft the launch post', agent: CODEX, agentName: 'Codex' });
    renderComposer();

    await expect.poll(() => launches.length).toBe(1);
    expect(detectProtocol).toHaveBeenCalled();
    expect(launches[0]?.prompt).toBe('Draft the launch post');
  });

  test('hands the prompt to the external app Home showed', async () => {
    enterCloudBrainOnDesktop();
    saveStickyAgent('codex');
    arriveFromHome({
      prompt: 'Draft the launch post',
      agent: 'cursor',
      agentName: 'Cursor Desktop',
    });
    renderComposer();

    await expect.poll(() => dispatch.mock.calls.length).toBe(1);
    expect(dispatch.mock.calls[0]?.[0]).toBe('cursor');
    expect(dispatch.mock.calls[0]?.[1]).toMatchObject({
      createDescription: 'Draft the launch post',
    });
    expect(dispatch.mock.calls[0]?.[2]).toMatchObject({ failureShownBy: 'caller' });
    expect(launches).toEqual([]);
    await expect.poll(() => peekHomeAsk()).toBeNull();
    expect(loadStickyAgent()).toBe('codex');
    expect(recordOnboardingUsedAgents).toHaveBeenCalledTimes(1);
  });

  test.each([
    { installed: true, outcome: 'sends to the requested CLI' },
    { installed: false, outcome: 'keeps the prompt editable' },
  ])('$outcome when installation detection finishes in the local brain', async ({ installed }) => {
    const probe = Promise.withResolvers<{ codex: boolean }>();
    const desktopDiscovery = Promise.withResolvers<{ installed: boolean }>();
    const detectProtocol = installDesktopAppDetection(() => probe.promise);
    detectProtocol.mockImplementation(() => desktopDiscovery.promise);
    const brainId = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
    const url = window.location.href;
    const state = window.history.state;
    onTestFinished(() => window.history.replaceState(state, '', url));
    window.history.replaceState(null, '', localBrainHref(brainId));
    enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
    saveStickyAgent('codex');
    const launchInTerminal = settlingTerminalLaunch();
    const prompt = 'Summarize the maple notes.';
    arriveFromHome({ prompt, agent: terminalCliId('codex'), agentName: 'Codex CLI' });
    renderComposer({ launchInTerminal, installedClis: { codex: true } });
    expect(await screen.findByRole('button', { name: 'Open ChatGPT Desktop' })).toBeVisible();
    expect(detectProtocol).toHaveBeenCalled();
    await act(async () => {
      desktopDiscovery.resolve({ installed: true });
      await new Promise((drained) => setTimeout(drained, 0));
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('textbox')).not.toHaveTextContent(prompt);
    expect(peekHomeAsk()?.prompt).toBe(prompt);
    expect(launchInTerminal).not.toHaveBeenCalled();

    probe.resolve({ codex: installed });
    if (installed) {
      await expect.poll(() => peekHomeAsk()).toBeNull();
      expect(launchInTerminal).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ createDescription: prompt }),
        'codex',
        expect.any(Function),
      );
    } else {
      expect(await screen.findByRole('alert')).toHaveTextContent(
        "Not sent: Codex CLI isn't available in this brain, which would use ChatGPT Desktop. Choose an agent, then send.",
      );
      expect(screen.getByRole('textbox')).toHaveTextContent(prompt);
      expect(peekHomeAsk()?.prompt).toBe(prompt);
      expect(launchInTerminal).not.toHaveBeenCalled();
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(launches).toEqual([]);
  });

  test.each([
    {
      recheck: 'cannot verify it',
      settle: (r: PromiseWithResolvers<Partial<Record<TerminalCli, boolean>>>) => r.resolve({}),
    },
    {
      recheck: 'fails',
      settle: (r: PromiseWithResolvers<Partial<Record<TerminalCli, boolean>>>) =>
        r.reject(new Error('probe unavailable')),
    },
  ])(
    'keeps the prompt editable when the latest installation recheck $recheck before detection finishes',
    async ({ settle }) => {
      const first = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
      const recheck = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
      const cliInstalledMap = vi
        .fn<OkDesktopBridge['terminal']['cliInstalledMap']>()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(recheck.promise);
      const desktopDiscovery = Promise.withResolvers<{ installed: boolean }>();
      const detectProtocol = installDesktopAppDetection(cliInstalledMap);
      detectProtocol.mockImplementation(() => desktopDiscovery.promise);
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warned.mockRestore());
      const brainId = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
      const url = window.location.href;
      const state = window.history.state;
      onTestFinished(() => window.history.replaceState(state, '', url));
      window.history.replaceState(null, '', localBrainHref(brainId));
      enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
      saveStickyAgent('codex');
      const launchInTerminal = settlingTerminalLaunch();
      const prompt = 'Summarize the maple notes.';
      arriveFromHome({ prompt, agent: terminalCliId('codex'), agentName: 'Codex CLI' });
      renderComposer({ launchInTerminal, installedClis: { codex: true } });
      expect(await screen.findByRole('button', { name: 'Open ChatGPT Desktop' })).toBeVisible();
      await act(async () => {
        first.resolve({ codex: true });
        await new Promise((drained) => setTimeout(drained, 0));
      });
      await act(() => {
        window.dispatchEvent(new FocusEvent('focus'));
      });
      expect(cliInstalledMap).toHaveBeenCalledTimes(2);
      await act(async () => {
        settle(recheck);
        await new Promise((drained) => setTimeout(drained, 0));
      });
      expect(peekHomeAsk()?.prompt).toBe(prompt);

      await act(async () => {
        desktopDiscovery.resolve({ installed: true });
        await new Promise((drained) => setTimeout(drained, 0));
      });

      expect(await screen.findByRole('alert')).toHaveTextContent(
        "Not sent: Codex CLI isn't available in this brain, which would use ChatGPT Desktop. Choose an agent, then send.",
      );
      expect(screen.getByRole('textbox')).toHaveTextContent(prompt);
      expect(peekHomeAsk()?.prompt).toBe(prompt);
      expect(launchInTerminal).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect(launches).toEqual([]);
    },
  );

  function enterLocalBrainOnDesktop(
    cliInstalledMap: OkDesktopBridge['terminal']['cliInstalledMap'],
  ) {
    const detectProtocol = installDesktopAppDetection(cliInstalledMap);
    const brainId = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
    const url = window.location.href;
    const state = window.history.state;
    onTestFinished(() => window.history.replaceState(state, '', url));
    window.history.replaceState(null, '', localBrainHref(brainId));
    enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
    return detectProtocol;
  }

  test('never sends a CLI prompt from a later tab once the tab it arrived in was closed, and keeps it on Home', async () => {
    const probe = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
    const cliInstalledMap = vi.fn(() => probe.promise);
    const desktopDiscovery = Promise.withResolvers<{ installed: boolean }>();
    const detectProtocol = enterLocalBrainOnDesktop(cliInstalledMap);
    detectProtocol.mockImplementation(() => desktopDiscovery.promise);
    saveStickyAgent('codex');
    const launchInTerminal = settlingTerminalLaunch();
    const prompt = 'Summarize the maple notes.';
    arriveFromHome({ prompt, agent: terminalCliId('codex'), agentName: 'Codex CLI' });
    renderComposer({ launchInTerminal, installedClis: { codex: true } });
    expect(await screen.findByRole('button', { name: 'Open ChatGPT Desktop' })).toBeVisible();
    await act(async () => {
      desktopDiscovery.resolve({ installed: true });
      await new Promise((drained) => setTimeout(drained, 0));
    });
    expect(cliInstalledMap).toHaveBeenCalledTimes(1);
    expect(launchInTerminal).not.toHaveBeenCalled();
    expect(peekHomeAsk()?.prompt).toBe(prompt);

    cleanup();
    renderComposer({ launchInTerminal, installedClis: { codex: true } });
    expect(await screen.findByRole('button', { name: 'Open ChatGPT Desktop' })).toBeVisible();
    await act(async () => {
      await new Promise((drained) => setTimeout(drained, 0));
    });
    expect(cliInstalledMap).toHaveBeenCalledTimes(2);
    await act(async () => {
      probe.resolve({ codex: true });
      await new Promise((drained) => setTimeout(drained, 0));
    });

    expect(launchInTerminal).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox')).not.toMatchTextContent(prompt);
    expect(peekHomeAsk()?.prompt).toBe(prompt);
    expect(dispatch).not.toHaveBeenCalled();
    expect(launches).toEqual([]);
  });

  test('sends a prompt for a CLI that arrives while a chat is starting, once that chat has started', async () => {
    const probe = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
    const cliInstalledMap = vi.fn(() => probe.promise);
    enterLocalBrainOnDesktop(cliInstalledMap);
    saveStickyAgent(IN_APP_THREAD_ID);
    setComposerDraftDoc(SAVED_DRAFT);
    const launchInTerminal = settlingTerminalLaunch();
    renderComposer({ launchInTerminal, installedClis: { codex: true } });
    expect(await screen.findByText('Finish the onboarding notes')).toBeVisible();
    await act(async () => {
      probe.resolve({ codex: true });
      await new Promise((drained) => setTimeout(drained, 0));
    });
    await expect
      .poll(() => (screen.getByTestId('create-with-agent') as HTMLButtonElement).disabled)
      .toBe(false);
    screen.getByTestId('create-with-agent').click();
    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]?.prompt).toBe('Finish the onboarding notes');

    const prompt = 'Summarize the maple notes.';
    await act(async () => {
      arriveFromHome({ prompt, agent: terminalCliId('codex'), agentName: 'Codex CLI' });
      await new Promise((drained) => setTimeout(drained, 0));
    });
    expect(peekHomeAsk()?.prompt).toBe(prompt);
    await act(async () => {
      launches[0]?.onSettled?.(true);
      await new Promise((drained) => setTimeout(drained, 0));
    });

    await expect.poll(() => launchInTerminal.mock.calls.length).toBe(1);
    expect(launchInTerminal).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ createDescription: prompt }),
      'codex',
      expect.any(Function),
    );
    await expect.poll(() => peekHomeAsk()).toBeNull();
    expect(launches.length).toBe(1);
    expect(dispatch).not.toHaveBeenCalled();
  });

  test("keeps the prompt with a reason, and nothing to send to, when Home's CLI isn't available and no other agent is", async () => {
    localStorage.setItem(
      'ok-acp-registered-agents-v1',
      JSON.stringify({ agents: [], defaultKey: null }),
    );
    reloadRegisteredAgentsFromStorage();
    const noClis: Partial<Record<TerminalCli, boolean>> = Object.fromEntries(
      TERMINAL_CLI_IDS.map((cli) => [cli, false]),
    );
    const cliInstalledMap = vi.fn(async () => noClis);
    const detectProtocol = enterLocalBrainOnDesktop(cliInstalledMap);
    detectProtocol.mockImplementation(async () => ({ installed: false }));
    saveStickyAgent(terminalCliId('codex'));
    const launchInTerminal = settlingTerminalLaunch();
    const prompt = 'Summarize the maple notes.';
    arriveFromHome({ prompt, agent: terminalCliId('codex'), agentName: 'Codex CLI' });
    renderComposer({ launchInTerminal, installedClis: noClis });
    await expect.poll(() => cliInstalledMap.mock.calls.length).toBeGreaterThan(0);
    await expect.poll(() => detectProtocol.mock.calls.length).toBeGreaterThan(0);

    const reason = await screen.findByRole('alert');
    expect(reason).toMatchTextContent(/Not sent/);
    expect(reason).toMatchTextContent(/Codex CLI/);
    expect(screen.getByRole('textbox')).toHaveTextContent(prompt);
    expect(screen.getByTestId('create-with-agent')).toBeDisabled();
    expect(peekHomeAsk()?.prompt).toBe(prompt);
    expect(launchInTerminal).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(launches).toEqual([]);
  });

  test('offers Configure agents beside a held prompt when no agent is turned on', async () => {
    localStorage.setItem(
      'ok-acp-registered-agents-v1',
      JSON.stringify({ agents: [], defaultKey: null }),
    );
    reloadRegisteredAgentsFromStorage();
    const noClis: Partial<Record<TerminalCli, boolean>> = Object.fromEntries(
      TERMINAL_CLI_IDS.map((cli) => [cli, false]),
    );
    const cliInstalledMap = vi.fn(async () => noClis);
    const detectProtocol = enterLocalBrainOnDesktop(cliInstalledMap);
    detectProtocol.mockImplementation(async () => ({ installed: false }));
    saveStickyAgent(terminalCliId('codex'));
    const openSettingsPage = vi.fn(async (_section: unknown) => undefined);
    const prompt = 'Summarize the maple notes.';
    arriveFromHome({ prompt, agent: terminalCliId('codex'), agentName: 'Codex CLI' });
    render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={query}>
          <SettingsPageOpenerContext value={openSettingsPage}>
            <TerminalLaunchProvider value={{ launchInTerminal: vi.fn(), installedClis: noClis }}>
              <TooltipProvider>
                <CreatePromptComposer
                  scenario="existing-repo"
                  peek={<div data-testid="peek" className="absolute -top-7 size-9" />}
                />
              </TooltipProvider>
            </TerminalLaunchProvider>
          </SettingsPageOpenerContext>
        </QueryClientProvider>
      </I18nProvider>,
    );

    expect(await screen.findByRole('alert')).toMatchTextContent(/Turn one on, then send/);
    const cardTop = screen.getByTestId('create-prompt-card').getBoundingClientRect().top;
    const peek = screen.getByTestId('peek').getBoundingClientRect();
    expect(peek.top).toBeLessThan(cardTop);
    expect(peek.bottom).toBeGreaterThan(cardTop);
    const notice = screen.getByTestId('create-no-agents').getBoundingClientRect();
    expect(peek.top).toBeGreaterThanOrEqual(notice.bottom);
    expect(screen.getByRole('textbox')).toHaveTextContent(prompt);
    await userEvent.click(screen.getByRole('button', { name: 'Configure agents' }));
    expect(openSettingsPage).toHaveBeenCalledExactlyOnceWith('agent-connections');
    expect(screen.getByRole('textbox')).toHaveTextContent(prompt);
    expect(peekHomeAsk()?.prompt).toBe(prompt);
  });

  test('exposes the CLI check status to assistive technology before it says anything', async () => {
    const probe = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
    onTestFinished(() => probe.resolve({}));
    const detectProtocol = enterLocalBrainOnDesktop(vi.fn(() => probe.promise));
    detectProtocol.mockImplementation(async () => ({ installed: false }));
    saveStickyAgent('codex');
    renderComposer({ launchInTerminal: settlingTerminalLaunch(), installedClis: { codex: true } });
    await screen.findByRole('textbox');
    const [checkStatus, ...others] = screen
      .getAllByRole('status', { hidden: true })
      .filter((region) => region.dataset.testid === undefined);
    expect(others).toEqual([]);
    expect(checkStatus).toBeEmptyDOMElement();
    expect(screen.getAllByRole('status')).toContain(checkStatus);

    act(() =>
      arriveFromHome({
        prompt: 'Summarize the maple notes.',
        agent: terminalCliId('codex'),
        agentName: 'Codex CLI',
      }),
    );
    await expect
      .poll(() => checkStatus?.textContent)
      .toBe('Checking that Codex CLI is on this computer before sending your prompt from Home.');
  });

  test('opens ChatGPT Desktop for a Home prompt when the local brain has Codex CLI selected', async () => {
    installDesktopAppDetection();
    const brainId = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
    enterBrain({
      brain: { host: 'device', brainId },
      server: window.location.origin,
    });
    saveStickyAgent(terminalCliId('codex'));
    const launchInTerminal = settlingTerminalLaunch();
    renderComposer({ launchInTerminal, installedClis: { codex: true } });
    expect(await screen.findByRole('button', { name: 'Ask Codex CLI' })).toBeVisible();
    const prompt = 'Summarize the maple notes.';
    arriveFromHome({ prompt, agent: 'codex', agentName: 'ChatGPT Desktop' });

    await expect.poll(() => peekHomeAsk()).toBeNull();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      'codex',
      expect.objectContaining({ createDescription: prompt }),
      expect.anything(),
    );
    expect(launchInTerminal).not.toHaveBeenCalled();
  });

  test('keeps the prompt in the box and on Home, with a reason, when the external app is not opened', async () => {
    enterCloudBrainOnDesktop();
    saveStickyAgent('codex');
    dispatch.mockResolvedValueOnce({ ok: false, reason: 'setup-canceled' });
    arriveFromHome({
      prompt: 'Draft the launch post',
      agent: 'cursor',
      agentName: 'Cursor Desktop',
    });
    renderComposer();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Not sent: Cursor didn't open. Send again when you're ready.",
    );
    expect(screen.getByText('Draft the launch post')).toBeVisible();
    expect(peekHomeAsk()?.prompt).toBe('Draft the launch post');
    expect(loadStickyAgent()).toBe('codex');
    expect(recordOnboardingUsedAgents).not.toHaveBeenCalled();
  });

  test('keeps the prompt on Home when the chat does not start', async () => {
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();

    await expect.poll(() => launches.length).toBe(1);
    launches[0]?.onSettled?.(false);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Message not sent. Your draft was kept. Reconnect and try again.',
    );
    expect(screen.getByText('Summarize this week')).toBeVisible();
    expect(peekHomeAsk()?.prompt).toBe('Summarize this week');
    expect(recordOnboardingUsedAgents).not.toHaveBeenCalled();
  });

  test('lets the prompt go from Home once the chat starts, even if the box was edited meanwhile', async () => {
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();
    await expect.poll(() => launches.length).toBe(1);

    await userEvent.click(screen.getByText('Summarize this week'));
    await userEvent.keyboard('{End} in detail');
    expect(await screen.findByText('Summarize this week in detail')).toBeVisible();
    launches[0]?.onSettled?.(true);

    expect(peekHomeAsk()).toBeNull();
    expect(recordOnboardingUsedAgents).toHaveBeenCalledTimes(1);
  });

  test('hands a prompt from Home to the external app only once while the app is opening', async () => {
    enterCloudBrainOnDesktop();
    saveStickyAgent('codex');
    let finish: (outcome: { ok: boolean; reason?: string }) => void = () => {};
    dispatch.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    arriveFromHome({
      prompt: 'Draft the launch post',
      agent: 'cursor',
      agentName: 'Cursor Desktop',
    });
    renderComposer();
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);

    expect(dispatch.mock.calls[0]?.[0]).toBe('cursor');
    await waitFor(() =>
      expect(screen.getByTestId('create-with-agent')).toHaveAccessibleName('Open Cursor Desktop'),
    );
    await userEvent.click(screen.getByText('Draft the launch post'));
    await userEvent.keyboard('{Enter}');
    expect(dispatch.mock.calls.length).toBe(1);

    finish({ ok: false, reason: 'dispatch-error' });
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.getByTestId('create-with-agent')).toHaveAccessibleName('Open ChatGPT Desktop');
    await userEvent.keyboard('{Enter}');
    expect(dispatch.mock.calls.map((call) => call[0])).toEqual(['cursor', 'codex']);
  });

  test('keeps what was typed while the external app opened, and Home lets the prompt go', async () => {
    enterCloudBrainOnDesktop();
    let finish: (outcome: { ok: boolean }) => void = () => {};
    dispatch.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    arriveFromHome({
      prompt: 'Draft the launch post',
      agent: 'cursor',
      agentName: 'Cursor Desktop',
    });
    renderComposer();
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);

    await userEvent.click(screen.getByText('Draft the launch post'));
    await userEvent.keyboard('{End} for Friday');
    expect(await screen.findByText('Draft the launch post for Friday')).toBeVisible();
    finish({ ok: true });

    await expect.poll(() => peekHomeAsk()).toBeNull();
    expect(screen.getByText('Draft the launch post for Friday')).toBeVisible();
    expect(JSON.stringify(storedDraft())).toContain('Draft the launch post for Friday');
  });

  test('says the prompt was not sent, and keeps it, when handing it to the external app fails outright', async () => {
    enterCloudBrainOnDesktop();
    saveStickyAgent('cursor');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    dispatch.mockRejectedValueOnce(new URIError('URI malformed'));
    arriveFromHome({
      prompt: 'Draft the launch post',
      agent: 'cursor',
      agentName: 'Cursor Desktop',
    });
    renderComposer();

    expect((await screen.findByRole('alert')).textContent).toBe('Not sent');
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining('[handoff]'),
      expect.objectContaining({ target: 'cursor', detail: 'URIError: URI malformed' }),
    );
    expect(peekHomeAsk()?.prompt).toBe('Draft the launch post');
    await userEvent.click(screen.getByText('Draft the launch post'));
    await userEvent.keyboard('{Enter}');
    expect(dispatch.mock.calls.length).toBe(2);
  });

  test('lets the prompt go from Home once a prompt this brain refused is sent to a terminal CLI', async () => {
    saveStickyAgent(terminalCliId('claude'));
    const launchInTerminal = settlingTerminalLaunch();
    arriveFromHome({
      prompt: 'Summarize this week',
      agent: threadAgentId({ source: 'registry', id: 'retired-acp' }),
      agentName: 'Retired',
    });
    renderComposer({ launchInTerminal, installedClis: { claude: true } });
    expect(await screen.findByRole('alert')).toBeVisible();

    await userEvent.click(screen.getByTestId('create-with-agent'));

    expect(launchInTerminal).toHaveBeenCalledTimes(1);
    expect(peekHomeAsk()).toBeNull();
    expect(recordOnboardingUsedAgents).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['records Ask AI once the external app opens', { ok: true }, 1],
    [
      'does not record Ask AI when the external app is not opened',
      { ok: false, reason: 'setup-canceled' },
      0,
    ],
  ] as const)('a prompt typed here for an external app %s', async (_, outcome, recorded) => {
    enterCloudBrainOnDesktop();
    saveStickyAgent('codex');
    dispatch.mockResolvedValueOnce(outcome);
    renderComposer();
    await waitFor(() =>
      expect(screen.getByTestId('create-with-agent')).toHaveAccessibleName('Open ChatGPT Desktop'),
    );
    await userEvent.click(screen.getByRole('textbox'));
    await userEvent.keyboard('Draft the launch post');

    await userEvent.click(screen.getByTestId('create-with-agent'));

    await expect.poll(() => dispatch.mock.calls.length).toBe(1);
    expect(dispatch.mock.calls[0]?.[0]).toBe('codex');
    await expect.poll(() => dispatch.mock.results[0]?.type).toBe('return');
    await dispatch.mock.results[0]?.value;
    await expect.poll(() => recordOnboardingUsedAgents.mock.calls.length).toBe(recorded);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recordOnboardingUsedAgents).toHaveBeenCalledTimes(recorded);
  });

  test('keeps what was typed and says it was not sent when the main window declines a terminal send', async () => {
    saveStickyAgent(terminalCliId('claude'));
    const launchInTerminal = settlingTerminalLaunch(false);
    renderComposer({ launchInTerminal, installedClis: { claude: true } });
    await userEvent.click(screen.getByRole('textbox'));
    await userEvent.keyboard('Summarize this week');

    await userEvent.click(screen.getByTestId('create-with-agent'));

    expect(launchInTerminal).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByText('Message not sent. Your draft was kept. Reconnect and try again.'),
    ).toBeVisible();
    expect(screen.getByRole('textbox')).toHaveTextContent('Summarize this week');
    expect(recordOnboardingUsedAgents).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('create-with-agent'));
    expect(launchInTerminal).toHaveBeenCalledTimes(2);
  });

  test('sends a terminal prompt once when it is submitted again before the main window answers', async () => {
    saveStickyAgent(terminalCliId('claude'));
    const { launchInTerminal, reply } = heldTerminalLaunch();
    renderComposer({ launchInTerminal, installedClis: { claude: true } });
    await userEvent.click(screen.getByRole('textbox'));
    await userEvent.keyboard('Summarize this week');

    await userEvent.click(screen.getByTestId('create-with-agent'));
    await userEvent.click(screen.getByTestId('create-with-agent'));

    expect(launchInTerminal).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox')).toHaveTextContent('Summarize this week');
    reply(true);
    await waitFor(() => expect(screen.getByRole('textbox').textContent).toBe(''));
    expect(launchInTerminal).toHaveBeenCalledTimes(1);
  });

  test('keeps an edit made before the main window accepts a terminal send', async () => {
    saveStickyAgent(terminalCliId('claude'));
    const { launchInTerminal, reply } = heldTerminalLaunch();
    renderComposer({ launchInTerminal, installedClis: { claude: true } });
    await userEvent.click(screen.getByRole('textbox'));
    await userEvent.keyboard('Summarize this week');
    await userEvent.click(screen.getByTestId('create-with-agent'));
    expect(launchInTerminal).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole('textbox'));
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
    await userEvent.keyboard('Summarize this week and last week');
    await waitFor(() =>
      expect(screen.getByRole('textbox').textContent).toBe('Summarize this week and last week'),
    );
    reply(true);

    expect(screen.getByRole('textbox').textContent).toBe('Summarize this week and last week');
    await userEvent.click(screen.getByTestId('create-with-agent'));
    expect(launchInTerminal).toHaveBeenCalledTimes(2);
  });

  function renderNewTab(panels: { agentsOpen?: boolean } = {}) {
    render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={query}>
          <TerminalLaunchProvider value={null}>
            <TooltipProvider>
              <PageListProvider>
                <EmptyEditorState {...panels} />
              </PageListProvider>
            </TooltipProvider>
          </TerminalLaunchProvider>
        </QueryClientProvider>
      </I18nProvider>,
    );
  }

  test('keeps what was typed while a chat starts from a new tab', async () => {
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderNewTab();
    await expect.poll(() => launches.length).toBe(1);

    await userEvent.click(screen.getByText('Summarize this week'));
    await userEvent.keyboard('{End} in detail');
    expect(await screen.findByText('Summarize this week in detail')).toBeVisible();
    expect(screen.getByTestId('create-prompt-card')).toBeVisible();
    launches[0]?.onSettled?.(true);

    await expect.poll(() => peekHomeAsk()).toBeNull();
    expect(screen.getByRole('textbox')).toHaveTextContent('Summarize this week in detail');
    expect(JSON.stringify(storedDraft())).toContain('Summarize this week in detail');
  });

  test("opens a fresh composer after a refused prompt's tab is closed", async () => {
    arriveFromHome({
      prompt: 'Summarize this week',
      agent: threadAgentId({ source: 'registry', id: 'retired-acp' }),
      agentName: 'Retired',
    });
    renderNewTab();
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.getByTestId('create-prompt-card')).toBeVisible();

    cleanup();
    renderNewTab();

    expect(await screen.findByRole('textbox')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(launches).toHaveLength(0);
  });

  test('starts the chat from a new tab even while the Agents panel is open', async () => {
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderNewTab({ agentsOpen: true });

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]?.prompt).toBe('Summarize this week');
  });

  test('stages carried files and starts the chat from a new tab while the Agents panel is open', async () => {
    const notes = new File(['# Notes'], 'notes.md', { type: 'text/markdown' });
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [notes]);
    renderNewTab({ agentsOpen: true });

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]?.attachments?.length).toBe(1);
  });

  test("shows why it didn't send in a new tab while the Agents panel is open", async () => {
    arriveFromHome({
      prompt: 'Summarize this week',
      agent: threadAgentId({ source: 'registry', id: 'retired-acp' }),
      agentName: 'Retired',
    });
    renderNewTab({ agentsOpen: true });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Not sent: Retired isn't available in this brain, which would use Codex. Choose an agent, then send.",
    );
    expect(screen.getByText('Summarize this week')).toBeVisible();
  });

  test('stages files carried from Home and sends them with the chat', async () => {
    const notes = new File(['# Notes'], 'notes.md', { type: 'text/markdown' });
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [notes]);
    renderComposer();

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]?.prompt).toBe('Summarize these notes');
    expect(launches[0]?.attachments?.length).toBe(1);
  });

  test("starts the chat with the agent Home showed when this brain's last pick is a terminal CLI", async () => {
    saveStickyAgent(terminalCliId('claude'));
    const launchInTerminal = settlingTerminalLaunch();
    const notes = new File(['# Notes'], 'notes.md', { type: 'text/markdown' });
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [notes]);
    renderComposer({ launchInTerminal, installedClis: { claude: true } });

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]).toMatchObject({
      agent: { source: 'registry', id: 'codex-acp' },
      prompt: 'Summarize these notes',
    });
    expect(launches[0]?.attachments?.length).toBe(1);
    expect(launchInTerminal).not.toHaveBeenCalled();
  });

  test("stays unsent, naming both agents and keeping the files, when Home's agent isn't in this brain", async () => {
    const notes = new File(['# Notes'], 'notes.md', { type: 'text/markdown' });
    arriveFromHome(
      {
        prompt: 'Summarize these notes',
        agent: threadAgentId({ source: 'registry', id: 'retired-acp' }),
        agentName: 'Retired',
      },
      [notes],
    );
    renderComposer();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Not sent: Retired isn't available in this brain, which would use Codex. Choose an agent, then send.",
    );
    expect(screen.getByText('Summarize these notes')).toBeVisible();
    expect(
      within(screen.getByTestId('create-prompt-pending-images')).getByTitle('notes.md'),
    ).toBeVisible();
    expect(launches).toEqual([]);
    expect(peekHomeAsk()).toMatchObject({ prompt: 'Summarize these notes', files: [notes] });
  });

  test("stays unsent, naming both agents, when Home's agent isn't in this brain and nothing was attached", async () => {
    arriveFromHome({
      prompt: 'Summarize this week',
      agent: threadAgentId({ source: 'registry', id: 'retired-acp' }),
      agentName: 'Retired',
    });
    renderComposer();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Not sent: Retired isn't available in this brain, which would use Codex. Choose an agent, then send.",
    );
    expect(screen.getByText('Summarize this week')).toBeVisible();
    expect(launches).toEqual([]);
    expect(peekHomeAsk()?.prompt).toBe('Summarize this week');
  });

  test('stays unsent with a reason when files picked on Home did not come through', async () => {
    sessionItem('ok-home-ask-v1', {
      per: 'app',
      because: 'the test plays a reload that lost the files',
    }).write(
      JSON.stringify({
        id: 'reloaded-ask',
        brainPath: window.location.pathname,
        prompt: 'Summarize these notes',
        agent: CODEX,
        agentName: 'Codex',
        fileCount: 2,
      }),
    );
    queueHomeArrival();
    renderComposer();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Not sent: the files you picked on Home didn't come through. Attach them again, then send.",
    );
    expect(screen.getByText('Summarize these notes')).toBeVisible();
    expect(launches).toEqual([]);
  });

  test('stays unsent with a reason when a file carried from Home cannot be attached', async () => {
    const broken = new File(['II*'], 'scan.tiff', { type: 'image/tiff' });
    arriveFromHome({ prompt: 'Describe this scan', agent: CODEX, agentName: 'Codex' }, [broken]);
    renderComposer();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Not sent: the files you picked on Home didn't come through. Attach them again, then send.",
    );
    expect(launches).toEqual([]);
  });

  test("leaves the brain's saved draft as it was once the chat starts, shows it again, and Home lets the prompt go", async () => {
    setComposerDraftDoc(SAVED_DRAFT);
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();

    await expect.poll(() => launches.length).toBe(1);
    expect(peekHomeAsk()?.prompt).toBe('Summarize this week');
    launches[0]?.onSettled?.(true);

    expect(storedDraft()).toEqual(SAVED_DRAFT);
    expect(await screen.findByText('Finish the onboarding notes')).toBeVisible();
    expect(screen.queryByText('Summarize this week')).toBeNull();
    expect(peekHomeAsk()).toBeNull();
  });

  test("leaves the brain's saved draft as it was when an attachment changes while the chat starts", async () => {
    setComposerDraftDoc(SAVED_DRAFT);
    const notes = new File(['# Notes'], 'notes.md', { type: 'text/markdown' });
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [notes]);
    renderComposer();
    await expect.poll(() => launches.length).toBe(1);

    await userEvent.click(screen.getByRole('button', { name: 'Remove notes.md' }));
    expect(screen.queryByRole('button', { name: 'Remove notes.md' })).toBeNull();
    launches[0]?.onSettled?.(true);

    expect(storedDraft()).toEqual(SAVED_DRAFT);
    expect(peekHomeAsk()).toBeNull();
  });

  test('saves what is typed after the chat starts, in a composer that stays open', async () => {
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();
    await expect.poll(() => launches.length).toBe(1);
    await userEvent.click(screen.getByText('Summarize this week'));
    await userEvent.keyboard('{End} in detail');
    expect(await screen.findByText('Summarize this week in detail')).toBeVisible();
    launches[0]?.onSettled?.(true);

    await userEvent.keyboard(' today');

    expect(await screen.findByText('Summarize this week in detail today')).toBeVisible();
    expect(JSON.stringify(storedDraft())).toContain('Summarize this week in detail today');
  });

  test("leaves the brain's saved draft as it was, and the prompt on Home, while the prompt stays unsent", async () => {
    setComposerDraftDoc(SAVED_DRAFT);
    const notes = new File(['# Notes'], 'notes.md', { type: 'text/markdown' });
    arriveFromHome(
      {
        prompt: 'Summarize these notes',
        agent: threadAgentId({ source: 'registry', id: 'retired-acp' }),
        agentName: 'Retired',
      },
      [notes],
    );
    renderComposer();

    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.getByText('Summarize these notes')).toBeVisible();
    expect(storedDraft()).toEqual(SAVED_DRAFT);
    expect(peekHomeAsk()?.prompt).toBe('Summarize these notes');
  });

  test("a prompt from the brain's own draft still clears that draft once its chat starts", async () => {
    setComposerDraftDoc(SAVED_DRAFT);
    renderComposer();

    await expect
      .poll(() => (screen.getByTestId('create-with-agent') as HTMLButtonElement).disabled)
      .toBe(false);
    screen.getByTestId('create-with-agent').click();
    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]?.prompt).toBe('Finish the onboarding notes');
    launches[0]?.onSettled?.(true);

    expect(storedDraft()).toBeNull();
  });

  test('a new tab opened with nothing carried over starts no chat', async () => {
    renderComposer();

    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(launches).toEqual([]);
  });
});

describe('a chat started from the composer', () => {
  async function sendDraft() {
    await expect
      .poll(() => (screen.getByTestId('create-with-agent') as HTMLButtonElement).disabled)
      .toBe(false);
    screen.getByTestId('create-with-agent').click();
    await expect.poll(() => launches.length).toBe(1);
  }

  test('sends a new brain prompt exactly as typed, with no setup instructions added', async () => {
    setComposerDraftDoc({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'a wiki for my D&D campaign' }] },
      ],
    });
    renderComposer(null, 'new-project');
    await screen.findByText('a wiki for my D&D campaign');

    await sendDraft();
    expect(launches[0]?.prompt).toBe('a wiki for my D&D campaign');
  });

  test('announces the send as busy while the chat is starting', async () => {
    enterCloudBrainOnDesktop();
    setComposerDraftDoc(SAVED_DRAFT);
    renderComposer();

    await sendDraft();

    expect(screen.getByTestId('create-with-agent')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('create-with-agent')).toHaveAttribute('aria-disabled', 'true');
  });

  test('sends a message of only @-mentions as typed, followed by the files to reference', async () => {
    setComposerDraftDoc({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'composerMention', attrs: { path: 'notes/plan.md', label: 'Plan' } }],
        },
      ],
    });
    renderComposer();
    await screen.findByRole('button', { name: 'Remove Plan from context' });

    await sendDraft();
    expect(launches[0]?.prompt).toBe('@notes/plan.md\n\nAlso reference:\n\n@notes/plan.md');
  });
});
