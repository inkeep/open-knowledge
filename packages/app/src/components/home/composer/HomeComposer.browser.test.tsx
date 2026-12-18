import type {
  ChatAttachmentResult,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  type MockInstance,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  localBrain,
  renderThisMacHome,
  thisMacHomeInputs,
} from '@/cloud-web/this-mac-home.test-helper';
import { __resetComposerDraftForTests } from '@/components/composer-draft-store';
import { HelpPopover } from '@/components/HelpPopover';
import {
  subscribeToTerminalLaunchRequests,
  type TerminalLaunchRequest,
} from '@/components/handoff/terminal-launch-events';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { HomeComposer, type HomeComposerBrain } from '@/components/home/composer/HomeComposer';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { DROP_TEST_FILE_NAME, makeImageFile } from '@/editor/composer-drop.test-helper';
import { MAX_EMBEDDED_FILE_BYTES } from '@/lib/acp/image-attachment';
import { reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { peekHomeAsk, rememberHomeAsk } from '@/lib/home-ask';
import { saveStickyAgent } from '@/lib/unified-agent-store';

const MIGRATION_PROMPT =
  "Help me migrate from my earlier OpenKnowledge. Read the whole upgrade guide, which is Markdown: https://openknowledge.com/docs/migrate/v0-to-v1.md Run the migration with the `openknowledge-cloud` command, not an OpenKnowledge MCP server. Do every step you can yourself. Ask me only to approve your plan, to sign in, to run a step only the app can do, or before deleting, uploading or overwriting anything the plan didn't cover.";

const BRAINS: readonly HomeComposerBrain[] = [
  { id: 'alpha', name: 'field-notes', path: '/acme/field-notes/' },
  { id: 'beta', name: 'launch-plan', path: '/acme/launch-plan/' },
];

let query: QueryClient;
let launches: AgentThreadLaunchDetail[];
let stopListening: () => void;

interface DesktopOptions {
  readonly mcpLauncher?: 'cloud' | 'standard';
  readonly installedApp?: string;
  readonly installedCli?: TerminalCli;
  readonly terminalRuns?: boolean;
  readonly heldStage?: {
    readonly name: string;
    readonly until: Promise<void>;
    readonly returned: () => void;
  };
}

const stagingChannel = (
  heldStage: DesktopOptions['heldStage'],
): NonNullable<OkDesktopBridge['chatAttachments']> => ({
  dispatch: async (request): Promise<ChatAttachmentResult> => {
    switch (request.kind) {
      case 'create':
        return { ok: true, kind: 'create', draftId: 'home-draft', directory: '/staged/home-draft' };
      case 'stage':
        if (request.name === heldStage?.name) {
          await heldStage.until;
          heldStage.returned();
        }
        return {
          ok: true,
          kind: 'stage',
          path: `/staged/home-draft/${request.name}`,
          sizeBytes: request.bytes.byteLength,
          reused: false,
        };
      case 'stage-path':
        return { ok: false, reason: 'invalid-request' };
      case 'associate':
        return { ok: true, kind: 'associate', directory: '/staged/home-draft' };
      default:
        return { ok: true, kind: request.kind };
    }
  },
});

function installDesktop({
  mcpLauncher = 'cloud',
  installedApp,
  installedCli,
  terminalRuns = installedCli !== undefined,
  heldStage,
}: DesktopOptions = {}) {
  window.okDesktop = {
    platform: 'darwin',
    windowKind: 'main',
    cliCommandName: 'openknowledge-cloud',
    config: { mcpLauncher, ptyAvailable: terminalRuns },
    agents: { endpoint: () => new Promise(() => {}) },
    shell: { detectProtocol: async (scheme: string) => ({ installed: scheme === installedApp }) },
    terminal: { cliInstalledMap: async () => (installedCli ? { [installedCli]: true } : {}) },
    chatAttachments: stagingChannel(heldStage),
    getPathForFile: () => null,
  } as unknown as OkDesktopBridge;
}

function registerCodex() {
  localStorage.setItem(
    'ok-acp-registered-agents-v1',
    JSON.stringify({
      agents: [{ source: 'registry', id: 'codex-acp', name: 'Codex' }],
      defaultKey: 'registry:codex-acp',
    }),
  );
  reloadRegisteredAgentsFromStorage();
}

function installDesktopWithCodex(options: DesktopOptions = {}) {
  installDesktop(options);
  registerCodex();
}

function installDesktopWithMigrationOffer(options: DesktopOptions = {}) {
  installDesktopWithCodex(options);
  Object.assign(window.okDesktop ?? {}, {
    config: { ...window.okDesktop?.config, homeDirectory: '/Users/ana' },
    state: { query: async () => ({}) },
    fs: { folderState: async () => 'exists-nonempty' },
  });
}

function renderComposer(
  brains: readonly HomeComposerBrain[],
  onOpen: (brain: HomeComposerBrain) => void,
  seedText?: string,
) {
  const tree = (seed: string | undefined) => (
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <SettingsPageOpenerContext value={async () => {}}>
          <TooltipProvider>
            <HomeComposer brains={brains} onOpen={onOpen} seedText={seed} />
            <BaseToaster />
          </TooltipProvider>
        </SettingsPageOpenerContext>
      </QueryClientProvider>
    </I18nProvider>
  );
  const { rerender } = render(tree(seedText));
  return (seed: string | undefined) => rerender(tree(seed));
}

const askBox = () => page.getByRole('textbox', { name: 'Ask an agent' });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  __resetComposerDraftForTests();
  reloadRegisteredAgentsFromStorage();
  i18n.load('en', {});
  i18n.activate('en');
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  launches = [];
  stopListening = subscribeToAgentThreadLaunchRequests((detail) => {
    launches.push(detail);
    detail.onSettled?.(true);
  });
});

afterEach(() => {
  stopListening();
  vi.restoreAllMocks();
  cleanup();
  query.clear();
  delete window.okDesktop;
  localStorage.clear();
  sessionStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

describe('Home composer', () => {
  test('with no brains there is no brain picker, and Enter starts a chat on Home', async () => {
    installDesktopWithCodex({ installedApp: 'cursor' });
    saveStickyAgent('cursor');
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer([], onOpen);

    await askBox().fill('Help me migrate');
    await userEvent.keyboard('{Enter}');

    await vi.waitFor(() => expect(launches).toHaveLength(1));
    expect(launches[0]).toMatchObject({
      agent: { source: 'registry', id: 'codex-acp' },
      prompt: 'Help me migrate',
    });
    expect(onOpen).not.toHaveBeenCalled();
    expect(page.getByTestId('home-brain-picker').query()).toBeNull();
  });

  test('with brains and none chosen, the picker asks for one and Send stays on Home', async () => {
    installDesktopWithCodex();
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer(BRAINS, onOpen);

    await expect.element(page.getByRole('button', { name: 'Choose a brain' })).toBeVisible();
    await askBox().fill('Sort my downloads');
    await page.getByRole('button', { name: 'Ask Codex' }).click();

    await vi.waitFor(() => expect(launches).toHaveLength(1));
    expect(onOpen).not.toHaveBeenCalled();
  });

  test('with no brain chosen, the picker chevron darkens with its label on hover', async () => {
    installDesktopWithCodex();
    renderComposer(BRAINS, vi.fn());
    const picker = page.getByRole('button', { name: 'Choose a brain' });
    await expect.element(picker).toBeVisible();
    const label = picker.element().querySelector('span');
    const chevron = picker.element().querySelector('svg');
    if (label === null || chevron === null) throw new Error('picker has no label or chevron');
    await userEvent.unhover(picker);
    await expect.poll(() => picker.element().matches(':hover')).toBe(false);
    const restColor = getComputedStyle(label).color;

    await userEvent.hover(picker);

    await vi.waitFor(() => {
      expect(getComputedStyle(label).color).not.toBe(restColor);
      expect(getComputedStyle(chevron).color).toBe(getComputedStyle(label).color);
    });
  });

  test('a brain picked from the menu is opened with the prompt carried into it', async () => {
    installDesktopWithCodex();
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer(BRAINS, onOpen);

    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: 'launch-plan' }).click();
    await askBox().fill('Draft the launch post');
    await page.getByRole('button', { name: 'Ask Codex' }).click();

    expect(onOpen).toHaveBeenCalledExactlyOnceWith(BRAINS[1]);
    expect(peekHomeAsk('/acme/launch-plan/')).toMatchObject({
      prompt: 'Draft the launch post',
      agentName: 'Codex',
    });
    expect(launches).toHaveLength(0);
  });

  test('with a brain chosen, Home lists no terminal CLI it cannot start, and never asks for a synced folder', async () => {
    installDesktopWithCodex({ installedCli: 'claude' });
    renderComposer(BRAINS, vi.fn<(brain: HomeComposerBrain) => void>());

    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: 'launch-plan' }).click();
    await page.getByRole('button', { name: 'Choose agent' }).click();
    const menu = page.getByRole('menu');
    await expect.element(menu.getByRole('menuitem', { name: 'Configure agents' })).toBeVisible();

    expect(menu.getByRole('menuitem', { name: /Claude CLI/ }).query()).toBeNull();
    expect(menu.getByText(/synced folder/).query()).toBeNull();
  });

  test('carries the selected terminal CLI and prompt to a writable folder brain on This computer', async () => {
    installDesktopWithCodex({ installedCli: 'codex' });
    const brain = localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Maple Notebook');
    const inputs = thisMacHomeInputs({ brains: [brain] });
    const { container } = renderThisMacHome(inputs);
    container.style.height = '100vh';

    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: brain.name }).click();
    await expect.element(page.getByRole('button', { name: `Brain: ${brain.name}` })).toBeVisible();
    const prompt = 'Summarize the maple notes.';
    await askBox().fill(prompt);
    await page.getByRole('button', { name: 'Choose agent' }).click();
    const menu = page.getByRole('menu', { name: 'Choose agent' });
    await expect.element(menu.getByRole('menuitem', { name: 'Codex', exact: true })).toBeVisible();
    const cli = menu.getByRole('menuitem', { name: 'Codex CLI', exact: true });
    await expect.element(cli).toHaveLength(1);
    await cli.click();
    await page.getByRole('button', { name: 'Ask Codex CLI' }).click();

    expect(inputs.askIn).toHaveBeenCalledExactlyOnceWith(brain.id);
    expect(peekHomeAsk(`/this-device/${brain.id}/`)).toMatchObject({
      agent: 'terminal-cli:codex',
      prompt,
    });
  });

  test('a listed folder whose availability is not yet known stays selectable but offers no terminal CLI', async () => {
    installDesktopWithCodex({ installedCli: 'codex' });
    const brain = localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Maple Notebook', {
      availability: { kind: 'unchecked' },
    });
    const { container } = renderThisMacHome(thisMacHomeInputs({ brains: [brain] }));
    container.style.height = '100vh';

    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: brain.name }).click();
    await expect.element(page.getByRole('button', { name: `Brain: ${brain.name}` })).toBeVisible();
    await page.getByRole('button', { name: 'Choose agent' }).click();
    const menu = page.getByRole('menu', { name: 'Choose agent' });
    await expect.element(menu.getByRole('menuitem', { name: 'Codex', exact: true })).toBeVisible();

    expect(menu.getByRole('menuitem', { name: 'Codex CLI', exact: true }).query()).toBeNull();
  });

  test('sends to the explicitly chosen local CLI while its installation is being rechecked', async () => {
    installDesktopWithCodex({ installedCli: 'codex' });
    const brain = localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Maple Notebook');
    const { container } = renderThisMacHome(thisMacHomeInputs({ brains: [brain] }));
    container.style.height = '100vh';
    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: brain.name }).click();
    await askBox().fill('Summarize the maple notes.');
    await page.getByRole('button', { name: 'Choose agent' }).click();
    await page.getByRole('menuitem', { name: 'Codex CLI', exact: true }).click();
    await expect.element(page.getByRole('button', { name: 'Ask Codex CLI' })).toBeVisible();

    const refresh = Promise.withResolvers<{ codex: boolean }>();
    const terminal = window.okDesktop?.terminal;
    if (!terminal) throw new Error('expected the installed desktop fixture');
    const probe = vi.spyOn(terminal, 'cliInstalledMap').mockReturnValue(refresh.promise);
    try {
      await act(() => {
        window.dispatchEvent(new FocusEvent('focus'));
      });
      expect(probe).toHaveBeenCalled();
      await page.getByTestId('create-with-agent').click();
      expect(peekHomeAsk(`/this-device/${brain.id}/`)?.agent).toBe('terminal-cli:codex');
    } finally {
      await act(async () => {
        refresh.resolve({ codex: true });
      });
    }
  });

  test.each([
    {
      refresh: 'cannot verify it',
      settle: (r: PromiseWithResolvers<Partial<Record<TerminalCli, boolean>>>) => r.resolve({}),
    },
    {
      refresh: 'fails',
      settle: (r: PromiseWithResolvers<Partial<Record<TerminalCli, boolean>>>) =>
        r.reject(new Error('probe unavailable')),
    },
  ])('keeps the explicitly chosen local CLI when a recheck $refresh', async ({ settle }) => {
    installDesktopWithCodex({ installedCli: 'codex' });
    const brain = localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Maple Notebook');
    const { container } = renderThisMacHome(thisMacHomeInputs({ brains: [brain] }));
    container.style.height = '100vh';
    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: brain.name }).click();
    await askBox().fill('Summarize the maple notes.');
    await page.getByRole('button', { name: 'Choose agent' }).click();
    await page.getByRole('menuitem', { name: 'Codex CLI', exact: true }).click();
    await expect.element(page.getByRole('button', { name: 'Ask Codex CLI' })).toBeVisible();

    const refresh = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
    const terminal = window.okDesktop?.terminal;
    if (!terminal) throw new Error('expected the installed desktop fixture');
    const probe = vi.spyOn(terminal, 'cliInstalledMap').mockReturnValue(refresh.promise);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await act(() => {
      window.dispatchEvent(new FocusEvent('focus'));
    });
    expect(probe).toHaveBeenCalled();
    await act(async () => {
      settle(refresh);
      await new Promise((drained) => setTimeout(drained, 0));
    });

    await expect.element(page.getByRole('button', { name: 'Ask Codex CLI' })).toBeVisible();
    await page.getByTestId('create-with-agent').click();
    expect(peekHomeAsk(`/this-device/${brain.id}/`)?.agent).toBe('terminal-cli:codex');
  });

  test('stops offering a local CLI nobody chose once a recheck cannot verify it', async () => {
    installDesktopWithCodex({ installedCli: 'codex' });
    const brain = localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Maple Notebook');
    const { container } = renderThisMacHome(thisMacHomeInputs({ brains: [brain] }));
    container.style.height = '100vh';
    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: brain.name }).click();
    await page.getByRole('button', { name: 'Choose agent' }).click();
    const menu = page.getByRole('menu', { name: 'Choose agent' });
    await expect
      .element(menu.getByRole('menuitem', { name: 'Codex CLI', exact: true }))
      .toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(menu).not.toBeInTheDocument();

    const refresh = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
    const terminal = window.okDesktop?.terminal;
    if (!terminal) throw new Error('expected the installed desktop fixture');
    const probe = vi.spyOn(terminal, 'cliInstalledMap').mockReturnValue(refresh.promise);
    await act(() => {
      window.dispatchEvent(new FocusEvent('focus'));
    });
    expect(probe).toHaveBeenCalled();
    await act(async () => {
      refresh.resolve({});
      await new Promise((drained) => setTimeout(drained, 0));
    });

    await page.getByRole('button', { name: 'Choose agent' }).click();
    await expect.element(menu.getByRole('menuitem', { name: 'Codex', exact: true })).toBeVisible();
    expect(menu.getByRole('menuitem', { name: 'Codex CLI', exact: true }).query()).toBeNull();
  });

  test('drops the explicitly chosen local CLI when a recheck finds it is not installed', async () => {
    installDesktopWithCodex({ installedCli: 'codex' });
    const brain = localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Maple Notebook');
    const { container } = renderThisMacHome(thisMacHomeInputs({ brains: [brain] }));
    container.style.height = '100vh';
    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: brain.name }).click();
    await askBox().fill('Summarize the maple notes.');
    await page.getByRole('button', { name: 'Choose agent' }).click();
    await page.getByRole('menuitem', { name: 'Codex CLI', exact: true }).click();
    await expect.element(page.getByRole('button', { name: 'Ask Codex CLI' })).toBeVisible();

    const refresh = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
    const terminal = window.okDesktop?.terminal;
    if (!terminal) throw new Error('expected the installed desktop fixture');
    const probe = vi.spyOn(terminal, 'cliInstalledMap').mockReturnValue(refresh.promise);
    await act(() => {
      window.dispatchEvent(new FocusEvent('focus'));
    });
    expect(probe).toHaveBeenCalled();
    await act(async () => {
      refresh.resolve({ codex: false });
      await new Promise((drained) => setTimeout(drained, 0));
    });

    await expect
      .element(page.getByRole('button', { name: 'Ask Codex', exact: true }))
      .toBeVisible();
    expect(page.getByRole('button', { name: 'Ask Codex CLI', exact: true }).query()).toBeNull();
    await page.getByTestId('create-with-agent').click();
    const ask = peekHomeAsk(`/this-device/${brain.id}/`);
    expect(ask?.prompt).toBe('Summarize the maple notes.');
    expect(ask?.agent).not.toBe('terminal-cli:codex');
  });

  test('a prompt this window cannot keep for the chosen brain stays in the box, unsent, with the reason', async () => {
    installDesktopWithCodex();
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer(BRAINS, onOpen);
    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: 'launch-plan' }).click();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });

    await askBox().fill('Draft the launch post');
    await page.getByRole('button', { name: 'Ask Codex' }).click();

    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent(
        'Not sent: this request is too large to carry into the brain. Shorten it, then send.',
      );
    expect(onOpen).not.toHaveBeenCalled();
    expect(launches).toHaveLength(0);
    await expect.element(askBox()).toHaveTextContent('Draft the launch post');
  });

  test('None after a brain was picked sends the chat to Home instead', async () => {
    installDesktopWithCodex();
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer(BRAINS, onOpen);

    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: 'field-notes' }).click();
    await page.getByRole('button', { name: 'Brain: field-notes' }).click();
    await page.getByRole('menuitemradio', { name: 'None' }).click();
    await askBox().fill('What can you do?');
    await userEvent.keyboard('{Enter}');

    await vi.waitFor(() => expect(launches).toHaveLength(1));
    expect(onOpen).not.toHaveBeenCalled();
  });

  test('a send still starting on Home is not also carried into a brain', async () => {
    stopListening();
    stopListening = subscribeToAgentThreadLaunchRequests((detail) => {
      launches.push(detail);
    });
    installDesktopWithCodex();
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer(BRAINS, onOpen);

    await askBox().fill('Sort my downloads');
    await userEvent.keyboard('{Enter}');
    await vi.waitFor(() => expect(launches).toHaveLength(1));
    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: 'launch-plan' }).click();
    await expect.element(askBox()).toHaveTextContent('Sort my downloads');
    await askBox().click();
    await userEvent.keyboard('{Enter}');

    expect(onOpen).not.toHaveBeenCalled();
    expect(peekHomeAsk('/acme/launch-plan/')).toBeNull();
  });

  test('with only an outside app, a brain can still be chosen and the ask carried into it', async () => {
    installDesktop({ installedApp: 'cursor' });
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer(BRAINS, onOpen);

    await expect.element(page.getByTestId('create-no-agents')).toBeVisible();
    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: 'launch-plan' }).click();
    await askBox().fill('Draft the launch post');
    await page.getByRole('button', { name: 'Open Cursor Desktop' }).click();

    expect(onOpen).toHaveBeenCalledExactlyOnceWith(BRAINS[1]);
    expect(peekHomeAsk('/acme/launch-plan/')).toMatchObject({
      prompt: 'Draft the launch post',
      agentName: 'Cursor Desktop',
    });
  });

  test('emptying a recovered ask takes its staged files out at once and drops the ones still staging', async () => {
    const planStage = Promise.withResolvers<void>();
    const planStaged = Promise.withResolvers<void>();
    installDesktopWithCodex({
      heldStage: { name: 'plan.md', until: planStage.promise, returned: planStaged.resolve },
    });
    rememberHomeAsk(
      {
        brainPath: '/acme/launch-plan/',
        prompt: 'Compare the notes and the plan',
        agent: 'registry:codex-acp',
        agentName: 'Codex',
      },
      [
        new File(['# Notes'], 'notes.md', { type: 'text/markdown' }),
        new File(['#'.repeat(MAX_EMBEDDED_FILE_BYTES + 1)], 'plan.md', { type: 'text/markdown' }),
      ],
    );
    renderComposer(BRAINS, vi.fn());
    const status = page.getByTestId('composer-attachment-status');
    const notes = page.getByRole('button', { name: 'Remove notes.md' });
    await expect.element(notes).toBeVisible();
    await expect.element(status).toHaveTextContent('Uploading 1 attachment');

    await askBox().fill('');

    await expect.element(notes).not.toBeInTheDocument();
    await expect.element(status).toBeEmptyDOMElement();
    planStage.resolve();
    await planStaged.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(page.getByRole('button', { name: 'Remove plan.md' }).query()).toBeNull();
    await expect.element(status).toBeEmptyDOMElement();
  });

  test('a prefill is in the box, ready to send', async () => {
    installDesktopWithCodex();
    renderComposer([], vi.fn(), 'Help me migrate from my earlier OpenKnowledge');

    await expect
      .element(askBox())
      .toHaveTextContent('Help me migrate from my earlier OpenKnowledge');
    await page.getByRole('button', { name: 'Ask Codex' }).click();

    await vi.waitFor(() => expect(launches).toHaveLength(1));
    expect(launches[0]?.prompt).toBe('Help me migrate from my earlier OpenKnowledge');
  });

  test('a failed chat keeps the migration offer until a replacement prompt is sent successfully', async () => {
    installDesktopWithMigrationOffer();
    stopListening();
    stopListening = subscribeToAgentThreadLaunchRequests((detail) => {
      launches.push(detail);
      detail.onSettled?.(launches.length > 1);
    });
    const home = renderThisMacHome(thisMacHomeInputs());
    home.container.style.height = '100vh';
    const notice = page.getByRole('link', { name: 'Read the upgrade guide' });
    const send = page.getByRole('button', { name: 'Ask Codex' });
    await expect.element(notice).toBeVisible();
    await expect.element(askBox()).toHaveTextContent(MIGRATION_PROMPT);
    await askBox().fill('');
    await askBox().fill('Plan my week');
    await send.click();

    await expect.element(page.getByText(/Message not sent/)).toBeVisible();
    await expect.element(askBox()).toHaveTextContent('Plan my week');
    await expect.element(notice).toBeVisible();
    await send.click();

    await expect.element(askBox()).toHaveTextContent('');
    expect(notice.query()).toBeNull();
    home.update({ brains: [localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Notes')] });
    await expect.element(page.getByRole('button', { name: 'Choose a brain' })).toBeVisible();
    home.update({ brains: [] });
    await expect
      .element(page.getByRole('button', { name: 'Choose a brain' }))
      .not.toBeInTheDocument();
    await expect.element(askBox()).toHaveTextContent('');
    expect(notice.query()).toBeNull();
  });

  test('Help reopens the editable migration prompt after dismissing the offer and adding a brain', async () => {
    installDesktopWithMigrationOffer();
    const land = vi.fn();
    Object.assign(window.okDesktop ?? {}, { landing: { land } });
    vi.spyOn(window, 'fetch').mockResolvedValue(Response.json({ stargazers_count: 1 }));
    const home = renderThisMacHome(thisMacHomeInputs());
    home.container.style.height = '90vh';
    render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={query}>
          <TooltipProvider>
            <HelpPopover />
          </TooltipProvider>
        </QueryClientProvider>
      </I18nProvider>,
    );
    await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
    home.update({ brains: [localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Notes')] });
    await askBox().fill('Plan my week');
    await page.getByRole('button', { name: 'Resources' }).click();
    await page.getByRole('button', { name: 'Migrate projects' }).click();
    const arrival = { kind: 'migrate-projects' } as const;
    expect(land).toHaveBeenCalledWith({ kind: 'this-mac-home', arrival });
    home.update({ arrival, dismissArrival: () => home.update({ arrival: null }) });
    const dialog = page.getByRole('dialog', { name: 'Migrate projects' });
    await expect.element(dialog).not.toBeInTheDocument();
    const input = askBox();
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveTextContent(MIGRATION_PROMPT);
    expect(page.getByRole('link', { name: 'Read the upgrade guide' }).query()).toBeNull();
    expect(page.getByRole('button', { name: 'Cancel' }).query()).toBeNull();
    await input.fill('Migrate only my meeting notes');
    expect(launches).toHaveLength(0);
    await page.getByRole('button', { name: 'Ask Codex' }).click();
    await vi.waitFor(() =>
      expect(launches.map(({ prompt }) => prompt)).toEqual(['Migrate only my meeting notes']),
    );
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(askBox()).toHaveTextContent('Plan my week');
  });

  test('a migration request with no in-app agent waits for an agent to be enabled', async () => {
    installDesktop({ installedCli: 'codex', installedApp: 'cursor' });
    const home = renderThisMacHome(thisMacHomeInputs({ arrival: { kind: 'migrate-projects' } }));
    home.container.style.height = '100vh';
    await expect.element(page.getByText('Turn on an agent to create with AI')).toBeVisible();
    expect(askBox().query()).toBeNull();
    registerCodex();
    await expect.element(askBox()).toHaveTextContent(MIGRATION_PROMPT);
    expect(launches).toHaveLength(0);
  });

  test('a prefill waiting behind the agent notice is in the box once an agent is added', async () => {
    installDesktop();
    renderComposer([], vi.fn(), 'Help me migrate from my earlier OpenKnowledge');

    await expect.element(page.getByTestId('create-no-agents')).toBeVisible();
    registerCodex();

    await expect
      .element(askBox())
      .toHaveTextContent('Help me migrate from my earlier OpenKnowledge');
  });

  test('a dismissed migration offer takes its untouched prompt out of the box', async () => {
    installDesktopWithCodex();
    const setSeed = renderComposer([], vi.fn(), 'Help me migrate from my earlier OpenKnowledge');
    await expect
      .element(askBox())
      .toHaveTextContent('Help me migrate from my earlier OpenKnowledge');

    setSeed(undefined);

    await expect.element(askBox()).toHaveTextContent('');
  });

  test('an edited migration prompt stays in the box after the offer is dismissed', async () => {
    installDesktopWithCodex();
    const setSeed = renderComposer([], vi.fn(), 'Help me migrate from my earlier OpenKnowledge');
    await expect
      .element(askBox())
      .toHaveTextContent('Help me migrate from my earlier OpenKnowledge');
    await askBox().fill('Migrate only my meeting notes');

    setSeed(undefined);

    await expect.element(askBox()).toHaveTextContent('Migrate only my meeting notes');
  });

  test('an untouched migration prompt is not restored once the first brain appears', async () => {
    installDesktopWithCodex();
    renderComposer([], vi.fn(), 'Help me migrate from my earlier OpenKnowledge');
    await expect
      .element(askBox())
      .toHaveTextContent('Help me migrate from my earlier OpenKnowledge');
    cleanup();

    renderComposer(BRAINS, vi.fn());

    await expect.element(askBox()).toBeVisible();
    await expect.element(askBox()).toHaveTextContent('');
  });

  test('clearing a recovered ask lets it go, so it does not return', async () => {
    installDesktopWithCodex();
    rememberHomeAsk({
      brainPath: '/acme/launch-plan/',
      prompt: 'Draft the launch post',
      agent: 'registry:codex-acp',
      agentName: 'Codex',
    });
    renderComposer(BRAINS, vi.fn());
    await expect.element(askBox()).toHaveTextContent('Draft the launch post');

    await askBox().fill('');

    await vi.waitFor(() => expect(peekHomeAsk()).toBeNull());
  });

  test('a recovered ask sent on Home does not return', async () => {
    installDesktopWithCodex();
    rememberHomeAsk({
      brainPath: '/acme/launch-plan/',
      prompt: 'Draft the launch post',
      agent: 'registry:codex-acp',
      agentName: 'Codex',
    });
    renderComposer([], vi.fn());
    await expect.element(askBox()).toHaveTextContent('Draft the launch post');

    await page.getByRole('button', { name: 'Ask Codex' }).click();

    await vi.waitFor(() => expect(launches).toHaveLength(1));
    expect(peekHomeAsk()).toBeNull();
  });

  test('the Stable app offers the composer on Home', async () => {
    installDesktopWithCodex({ mcpLauncher: 'standard' });
    renderComposer(BRAINS, vi.fn());

    await expect.element(askBox()).toBeVisible();
  });

  test('a window that cannot run agents shows no composer', async () => {
    renderComposer(BRAINS, vi.fn());

    expect(page.getByTestId('home-composer').query()).toBeNull();
  });
});

describe("Home's Ask box with no brain chosen, where Home has a terminal", () => {
  const MAPLE = localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Maple Notebook');

  function openThisMacHome(brains = [MAPLE]) {
    const inputs = thisMacHomeInputs({ brains });
    const { container } = renderThisMacHome(inputs);
    container.style.height = '100vh';
    return inputs;
  }

  const agentMenu = () => page.getByRole('menu', { name: 'Choose agent' });

  async function openAgentMenu() {
    await page.getByRole('button', { name: 'Choose agent' }).click();
    await expect
      .element(agentMenu().getByRole('menuitem', { name: 'Codex', exact: true }))
      .toBeVisible();
  }

  test('lists the installed terminal CLI beside the in-app agents, and no outside app', async () => {
    installDesktopWithCodex({ installedCli: 'claude', installedApp: 'cursor' });
    openThisMacHome();

    await openAgentMenu();

    await expect
      .element(agentMenu().getByRole('menuitem', { name: 'Claude CLI', exact: true }))
      .toBeVisible();
    expect(
      agentMenu()
        .getByRole('menuitem', { name: /Cursor/ })
        .query(),
    ).toBeNull();

    await userEvent.keyboard('{Escape}');
    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: MAPLE.name }).click();
    await openAgentMenu();
    await expect.element(agentMenu().getByRole('menuitem', { name: /Cursor/ })).toBeVisible();
  });

  function recordTerminalLaunches(): TerminalLaunchRequest[] {
    const requests: TerminalLaunchRequest[] = [];
    onTestFinished(subscribeToTerminalLaunchRequests((request) => requests.push(request)));
    return requests;
  }

  async function chooseClaudeCli() {
    await openAgentMenu();
    await agentMenu().getByRole('menuitem', { name: 'Claude CLI', exact: true }).click();
    await expect.element(page.getByRole('button', { name: 'Ask Claude CLI' })).toBeVisible();
  }

  test('sending the migration prompt to a terminal CLI dismisses the offer', async () => {
    installDesktopWithMigrationOffer({ installedCli: 'claude' });
    openThisMacHome([]);
    await expect.element(askBox()).toHaveTextContent(MIGRATION_PROMPT);
    await chooseClaudeCli();
    await page.getByRole('button', { name: 'Ask Claude CLI' }).click();

    await expect.element(askBox()).toHaveTextContent('');
    expect(page.getByRole('link', { name: 'Read the upgrade guide' }).query()).toBeNull();
  });

  test("a prompt sent to a terminal CLI reaches Home's terminal dock as a launch request, and the box clears", async () => {
    installDesktopWithCodex({ installedCli: 'claude' });
    const terminalLaunches = recordTerminalLaunches();
    const inputs = openThisMacHome();
    await chooseClaudeCli();
    await askBox().fill('Sort my downloads by project');

    await page.getByRole('button', { name: 'Ask Claude CLI' }).click();

    expect(terminalLaunches).toHaveLength(1);
    expect(terminalLaunches[0]).toMatchObject({ kind: 'cli', cli: 'claude', stage: false });
    expect(terminalLaunches[0]?.kind === 'cli' && terminalLaunches[0].prompt).toContain(
      'Sort my downloads by project',
    );
    await expect.element(askBox()).toHaveTextContent('');
    expect(inputs.askIn).not.toHaveBeenCalled();
    expect(peekHomeAsk()).toBeNull();
    expect(launches).toHaveLength(0);
  });

  function dropImageOnAskBox() {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(makeImageFile());
    const box = askBox().element();
    act(() => {
      for (const type of ['dragenter', 'dragover', 'drop']) {
        box.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
      }
    });
  }

  test('a send the terminal CLI cannot take stays in the box: an empty prompt, then pending attachments, until they are removed', async () => {
    installDesktopWithCodex({ installedCli: 'claude' });
    const terminalLaunches = recordTerminalLaunches();
    openThisMacHome();
    await expect.element(askBox()).toBeVisible();
    dropImageOnAskBox();
    const attachment = page.getByRole('button', { name: `Remove ${DROP_TEST_FILE_NAME}` });
    await expect.element(attachment).toBeVisible();
    await chooseClaudeCli();

    await page.getByRole('button', { name: 'Ask Claude CLI' }).click();
    await expect.element(page.getByText('Type a question or request to continue')).toBeVisible();
    expect(terminalLaunches).toEqual([]);

    await askBox().fill('Describe this screenshot');
    await page.getByRole('button', { name: 'Ask Claude CLI' }).click();
    await expect
      .element(
        page.getByText(
          "This agent doesn't accept attachments — remove them or choose an in-app agent.",
        ),
      )
      .toBeVisible();
    expect(terminalLaunches).toEqual([]);
    await expect.element(askBox()).toHaveTextContent('Describe this screenshot');
    await expect.element(attachment).toBeVisible();

    await attachment.click();
    await expect.element(attachment).not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Ask Claude CLI' }).click();

    expect(terminalLaunches).toHaveLength(1);
    expect(terminalLaunches[0]).toMatchObject({ kind: 'cli', cli: 'claude' });
    await expect.element(askBox()).toHaveTextContent('');
  });

  async function afterCliProbesSettle(
    probes: MockInstance<OkDesktopBridge['terminal']['cliInstalledMap']>,
  ) {
    await expect.poll(() => probes.mock.results.length).toBeGreaterThan(0);
    await act(async () => {
      await Promise.all(probes.mock.results.map((result) => result.value));
    });
  }

  test('with no terminal on this machine, lists the in-app agents only', async () => {
    installDesktopWithCodex({ installedCli: 'claude', terminalRuns: false });
    const terminal = window.okDesktop?.terminal;
    if (terminal === undefined) throw new Error('The desktop stand-in has no terminal bridge');
    const probes = vi.spyOn(terminal, 'cliInstalledMap');
    openThisMacHome();

    await openAgentMenu();
    await afterCliProbesSettle(probes);

    await expect
      .element(agentMenu().getByRole('menuitem', { name: 'Codex', exact: true }))
      .toBeVisible();
    expect(
      agentMenu().getByRole('menuitem', { name: 'Claude CLI', exact: true }).query(),
    ).toBeNull();
  });

  test('choosing None after a brain that offers no terminal CLI lists the terminal CLI again', async () => {
    installDesktopWithCodex({ installedCli: 'claude' });
    const unchecked = localBrain('5a1c9e4e-2b6f-4f0e-9d7a-6c1f0b8e2d41', 'Unchecked Folder', {
      availability: { kind: 'unchecked' },
    });
    openThisMacHome([unchecked]);
    const claudeCli = () => agentMenu().getByRole('menuitem', { name: 'Claude CLI', exact: true });
    await openAgentMenu();
    await expect.element(claudeCli()).toBeVisible();
    await userEvent.keyboard('{Escape}');

    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: unchecked.name }).click();
    await openAgentMenu();
    expect(claudeCli().query()).toBeNull();
    await userEvent.keyboard('{Escape}');

    await page.getByRole('button', { name: `Brain: ${unchecked.name}` }).click();
    await page.getByRole('menuitemradio', { name: 'None' }).click();
    await openAgentMenu();

    await expect.element(claudeCli()).toBeVisible();
  });
});
