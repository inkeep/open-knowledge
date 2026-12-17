import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import type { TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BottomComposer } from '@/components/BottomComposer';
import { __resetComposerDraftForTests } from '@/components/composer-draft-store';
import { CreatePromptComposer } from '@/components/empty-state/CreatePromptComposer';
import { ExternalHandoffGateProvider } from '@/components/handoff/ExternalHandoffGate';
import {
  type TerminalLaunchContextValue,
  TerminalLaunchProvider,
} from '@/components/handoff/TerminalLaunchContext';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import type { HandoffDispatchInput } from '@/components/handoff/useHandoffDispatch';
import { HomeComposer, type HomeComposerBrain } from '@/components/home/composer/HomeComposer';
import { PageListProvider } from '@/components/PageListContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { peekHomeAsk, queueHomeArrival, rememberHomeAsk, settleHomeAsk } from '@/lib/home-ask';
import {
  loadStickyAgent,
  saveStickyAgent,
  terminalCliId,
  threadAgentId,
  UNIFIED_AGENT_KEY,
} from '@/lib/unified-agent-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const BRAIN_DIR = '/tmp/agent-selection-fixture';
const PROMPT = 'Summarize the field notes';
const surfaces = [
  {
    name: 'document',
    composer: <BottomComposer documentPath="field-notes" surface="wysiwyg" />,
    inputName: 'Ask AI',
    sendId: 'ask-ai-send',
    pickerId: 'ask-ai-agent-trigger',
    input: { compose: expect.objectContaining({ instruction: PROMPT }) },
  },
  {
    name: 'new-page',
    composer: <CreatePromptComposer scenario="new-project" />,
    inputName: 'Ask an agent',
    sendId: 'create-with-agent',
    pickerId: 'create-with-agent-menu',
    input: { createDescription: PROMPT },
  },
] as const;

function resetFixture() {
  cleanup();
  const kept = peekHomeAsk();
  if (kept !== null) settleHomeAsk(kept.id);
  switchBrainScope({ brainPath: null });
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
  reloadRegisteredAgentsFromStorage();
  __resetComposerDraftForTests();
}

beforeEach(({ onTestFinished }) => {
  const previousDesktop = Object.getOwnPropertyDescriptor(window, 'okDesktop');
  onTestFinished(() => {
    resetFixture();
    if (previousDesktop === undefined) Reflect.deleteProperty(window, 'okDesktop');
    else Object.defineProperty(window, 'okDesktop', previousDesktop);
  });
  resetFixture();
  const desktop = {
    platform: 'linux',
    windowKind: 'main',
    config: { mcpLauncher: 'cloud' },
    shell: { detectProtocol: async () => ({ installed: true }) },
    agents: {
      endpoint: async () => ({ brainId: null, endpoint: null }),
      catalog: async () => null,
    },
  } satisfies Pick<OkDesktopBridge, 'platform' | 'windowKind' | 'agents'> & {
    config: Pick<OkDesktopBridge['config'], 'mcpLauncher'>;
    shell: Pick<OkDesktopBridge['shell'], 'detectProtocol'>;
  };
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: desktop });
});

function enterLocalFixture() {
  const brainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  if (brainId === undefined) throw new Error('Invalid fixture brain ID');
  queryClient.setQueryData(thisComputerBrainsReadOptions().queryKey, [
    {
      id: brainId,
      name: 'field-notes',
      description: '',
      folder: BRAIN_DIR,
      lastOpenedAt: null,
      createdAt: null,
      availability: { kind: 'available' },
    },
  ]);
  enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
}

function mountComposer(composer: ReactElement, terminal: TerminalLaunchContextValue | null) {
  return renderWithI18n(
    <TooltipProvider>
      <PageListProvider enabled={false}>
        <ExternalHandoffGateProvider>
          <TerminalLaunchProvider value={terminal}>{composer}</TerminalLaunchProvider>
        </ExternalHandoffGateProvider>
      </PageListProvider>
    </TooltipProvider>,
  );
}

function mountLocalComposer(composer: ReactElement) {
  enterLocalFixture();
  return mountWithTerminals(composer);
}

function mountWithTerminals(composer: ReactElement) {
  const launches: Array<{ cli: TerminalCli; input: HandoffDispatchInput }> = [];
  mountComposer(composer, {
    installedClis: {
      claude: true,
      codex: true,
      opencode: false,
      cursor: false,
      copilot: false,
      pi: false,
      antigravity: false,
      openclaw: false,
      hermes: false,
    },
    launchInTerminal: (input, cli, onSettled) => {
      launches.push({ input, cli });
      onSettled?.(true);
    },
  });
  return launches;
}

function confirmClisOnThisComputer(installed: Partial<Record<TerminalCli, boolean>>) {
  const desktop = window.okDesktop;
  if (desktop === undefined) throw new Error('The desktop stand-in is not installed');
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      ...desktop,
      config: { ...desktop.config, ptyAvailable: true },
      terminal: { cliInstalledMap: async () => installed },
    },
  });
}

async function changeSharedPick(id: string) {
  await act(async () => {
    saveStickyAgent(id);
  });
  expect(loadStickyAgent()).toBe(id);
}

async function changeSharedPickInAnotherWindow(id: string) {
  const heard = Promise.withResolvers<void>();
  const listener = (event: StorageEvent) => {
    if (event.key === UNIFIED_AGENT_KEY && event.newValue === id) heard.resolve();
  };
  window.addEventListener('storage', listener);
  onTestFinished(() => window.removeEventListener('storage', listener));
  const frame = document.createElement('iframe');
  document.body.append(frame);
  onTestFinished(() => frame.remove());
  const other = frame.contentWindow;
  if (other === null) throw new Error('the second window did not open');
  await act(async () => {
    other.localStorage.setItem(UNIFIED_AGENT_KEY, id);
    await heard.promise;
  });
  expect(loadStickyAgent()).toBe(id);
}

for (const surface of surfaces) {
  test(`${surface.name} composer follows the shared agent picked in another window while its draft is open`, async () => {
    saveStickyAgent(terminalCliId('claude'));
    const launches = mountLocalComposer(surface.composer);
    const send = page.getByTestId(surface.sendId);
    const draft = page.getByRole('textbox', { name: surface.inputName });
    await expect.element(send).toHaveAccessibleName('Ask Claude CLI');
    await draft.fill(PROMPT);
    await expect.element(send).toBeEnabled();

    await changeSharedPickInAnotherWindow(terminalCliId('codex'));

    await expect.element(draft).toHaveTextContent(PROMPT);
    expect.soft(send.element()).toHaveAccessibleName('Ask Codex CLI');
    await draft.click();
    await expect.element(draft).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => launches.length).toBe(1);
    expect(launches).toEqual([
      {
        cli: 'codex',
        input: expect.objectContaining({ projectDir: BRAIN_DIR, ...surface.input }),
      },
    ]);
  });

  test(`${surface.name} composer keeps its explicit CLI pick when the shared default changes`, async () => {
    saveStickyAgent(terminalCliId('claude'));
    const launches = mountLocalComposer(surface.composer);
    const send = page.getByTestId(surface.sendId);
    const draft = page.getByRole('textbox', { name: surface.inputName });
    await expect.element(send).toHaveAccessibleName('Ask Claude CLI');
    await page.getByTestId(surface.pickerId).click();
    await page.getByRole('menuitem', { name: 'Codex CLI', exact: true }).click();
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    await expect.element(send).toHaveAccessibleName('Ask Codex CLI');
    expect(loadStickyAgent()).toBe('terminal-cli:codex');
    await draft.fill(PROMPT);
    await expect.element(send).toBeEnabled();

    await changeSharedPick(terminalCliId('claude'));

    await expect.element(draft).toHaveTextContent(PROMPT);
    expect.soft(send.element()).toHaveAccessibleName('Ask Codex CLI');
    await draft.click();
    await expect.element(draft).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => launches.length).toBe(1);
    expect(launches).toEqual([
      {
        cli: 'codex',
        input: expect.objectContaining({ projectDir: BRAIN_DIR, ...surface.input }),
      },
    ]);
  });
}

test('new-page composer keeps a pending Home prompt for retry when the default switches to a CLI', async ({
  onTestFinished,
}) => {
  const launches = mountLocalComposer(<CreatePromptComposer scenario="new-project" />);
  const threadLaunches: AgentThreadLaunchDetail[] = [];
  onTestFinished(subscribeToAgentThreadLaunchRequests((request) => threadLaunches.push(request)));
  const agent = { source: 'registry', id: 'codex-acp', name: 'Codex' } as const;
  const agentId = threadAgentId(agent);
  await act(async () => {
    registerAgent(agent);
    saveStickyAgent(agentId);
    expect(
      rememberHomeAsk({
        brainPath: window.location.pathname,
        prompt: PROMPT,
        agent: agentId,
        agentName: agent.name,
      }),
    ).toBe(true);
    queueHomeArrival();
  });

  const draft = page.getByRole('textbox', { name: 'Ask an agent' });
  const send = page.getByTestId('create-with-agent');
  await expect.element(draft).toHaveTextContent(PROMPT);
  await expect.element(send).toHaveAttribute('aria-busy', 'true');
  expect(threadLaunches).toMatchObject([
    { agent: { source: agent.source, id: agent.id }, prompt: PROMPT },
  ]);

  await changeSharedPick(terminalCliId('codex'));
  await expect.element(send).toHaveAccessibleName('Ask Codex');
  await draft.click();
  await expect.element(draft).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  const settle = threadLaunches[0]?.onSettled;
  if (settle === undefined)
    throw new Error('the Home thread request carried no settlement callback');
  await act(async () => settle(false));

  expect(launches).toEqual([]);
  await expect.element(draft).toHaveTextContent(PROMPT);
  expect(peekHomeAsk()?.prompt).toBe(PROMPT);
  await expect.element(send).toBeEnabled();
  await expect.element(send).toHaveAccessibleName('Ask Codex CLI');
  await draft.click();
  await expect.element(draft).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  expect(launches).toEqual([
    { cli: 'codex', input: expect.objectContaining({ createDescription: PROMPT }) },
  ]);
  expect(peekHomeAsk()).toBeNull();
});

test('document composer follows an in-app agent picked elsewhere while its draft is open', async ({
  onTestFinished,
}) => {
  saveStickyAgent(terminalCliId('claude'));
  const cliLaunches = mountLocalComposer(
    <BottomComposer documentPath="field-notes" surface="wysiwyg" />,
  );
  const threadLaunches: AgentThreadLaunchDetail[] = [];
  onTestFinished(
    subscribeToAgentThreadLaunchRequests((request) => {
      threadLaunches.push(request);
      request.onSettled?.(true);
    }),
  );
  const send = page.getByTestId('ask-ai-send');
  const draft = page.getByRole('textbox', { name: 'Ask AI' });
  await expect.element(send).toHaveAccessibleName('Ask Claude CLI');
  await draft.fill(PROMPT);
  await expect.element(send).toBeEnabled();

  const agent = { source: 'registry', id: 'codex-acp', name: 'Codex' } as const;
  await act(async () => {
    registerAgent(agent);
    saveStickyAgent(threadAgentId(agent));
  });
  expect(loadStickyAgent()).toBe('in-app-thread:registry:codex-acp');

  await expect.element(draft).toHaveTextContent(PROMPT);
  expect.soft(send.element()).toHaveAccessibleName('Ask Codex');
  await draft.click();
  await expect.element(draft).toHaveFocus();
  await userEvent.keyboard('{Enter}');

  await expect.poll(() => cliLaunches.length + threadLaunches.length).toBe(1);
  expect({ cliLaunches, threadLaunches }).toMatchObject({
    cliLaunches: [],
    threadLaunches: [
      {
        agent: { source: 'registry', id: 'codex-acp' },
        prompt: expect.stringContaining(PROMPT),
      },
    ],
  });
});

test('Home composer follows the shared agent picked in another window and carries it into the chosen brain', async () => {
  saveStickyAgent(terminalCliId('claude'));
  confirmClisOnThisComputer({ claude: true, codex: true });
  const brain = { id: 'fixture', name: 'field-notes', path: BRAIN_DIR, acceptsTerminalCli: true };
  const opened: HomeComposerBrain[] = [];
  const launches = mountWithTerminals(
    <HomeComposer brains={[brain]} onOpen={(value) => opened.push(value)} />,
  );
  const send = page.getByTestId('create-with-agent');
  const draft = page.getByRole('textbox', { name: 'Ask an agent' });
  await page.getByRole('button', { name: 'Choose a brain' }).click();
  await page.getByRole('menuitemradio', { name: brain.name }).click();
  await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
  await expect.element(send).toHaveAccessibleName('Ask Claude CLI');
  await draft.fill(PROMPT);
  await expect.element(send).toBeEnabled();

  await changeSharedPickInAnotherWindow(terminalCliId('codex'));

  await expect.element(draft).toHaveTextContent(PROMPT);
  expect.soft(send.element()).toHaveAccessibleName('Ask Codex CLI');
  await draft.click();
  await expect.element(draft).toHaveFocus();
  await userEvent.keyboard('{Enter}');

  await expect.poll(() => opened).toEqual([brain]);
  expect(peekHomeAsk(BRAIN_DIR)).toMatchObject({
    brainPath: BRAIN_DIR,
    prompt: PROMPT,
    agent: terminalCliId('codex'),
    agentName: 'Codex CLI',
  });
  expect(launches).toEqual([]);
});
