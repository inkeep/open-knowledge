import {
  parseThreadClientFrame,
  type ThreadEvent,
  type ThreadInfo,
  type ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import {
  type BrainThreadServer,
  brainThreadServer,
} from '@/cloud-web/desktop-window/brain-thread-server.test-helper';
import { terminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { forgetAgentOffersForTests } from '@/lib/acp/agent-offers';
import type { RemoteModelCandidate } from '@/lib/acp/model-candidates';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { type BrainWindowOptions, openBrainWindow } from './brain-window.test-helper';
import { requestAgentThreadLaunch } from './handoff/thread-launch-events';
import { dispatchNoteWindowMainAction } from './NoteWindowMainActionReceiver';
import { openPaneDocument, paneButton } from './pane-window.test-helper';

const modelCandidates: { current: readonly RemoteModelCandidate[] } = { current: [] };

vi.mock('@/lib/acp/model-candidates', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/model-candidates')>()),
  useModelCandidates: () => modelCandidates.current,
  cachedModelCandidates: () => modelCandidates.current,
}));

const CLAUDE = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;
const OPEN_CHAT_DRAFT = 'half-written reply';
const COMPOSER_PROMPT = 'Draft a launch checklist';

const openChat: ThreadInfo = {
  threadId: 'open-chat',
  agent: CLAUDE,
  title: 'Weekly notes',
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: 1,
  archived: false,
};

const openChatTranscript: readonly ThreadEvent[] = [
  { kind: 'user_message', content: 'Summarize the weekly notes', ts: 2 },
  {
    kind: 'session_update',
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'The notes cover three launches.' },
    },
    ts: 3,
  },
];

function chatStartedFromComposer(threadId: string): ThreadInfo {
  return {
    threadId,
    agent: CLAUDE,
    title: CLAUDE.name,
    status: 'spawning',
    createdAt: 4,
    lastActivityAt: 4,
    lastSeq: -1,
    archived: false,
  };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  forgetAgentOffersForTests();
  reloadRegisteredAgentsFromStorage();
  onTestFinished(() => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
});

async function openBrainWithChatOpen(
  threads: readonly ThreadInfo[] = [openChat],
  prepare?: BrainWindowOptions['prepare'],
): Promise<BrainThreadServer> {
  registerAgent(CLAUDE);
  let created = 0;
  const server = brainThreadServer({
    threads,
    maxThreads: 8,
    transcripts: { [openChat.threadId]: openChatTranscript },
    createThread: () => {
      created += 1;
      return chatStartedFromComposer(`composer-chat-${created}`);
    },
  });
  await openBrainWindow({
    viewport: { width: 1600, height: 900 },
    documents: ['note.md', 'plans/roadmap.md'],
    threadServer: server,
    prepare,
  });
  return server;
}

function agentPanel() {
  return page.getByRole('region', { name: 'Agent panel', exact: true });
}

function openChatPanel() {
  return page.getByRole('tabpanel', { name: /^Weekly notes\b/ });
}

async function leaveDraftInOpenChat(): Promise<void> {
  const agents = paneButton('Agents');
  if (agents.element().getAttribute('aria-pressed') !== 'true') await agents.click();
  await expect.element(openChatPanel().getByText('The notes cover three launches.')).toBeVisible();
  const chatComposer = openChatPanel().getByRole('textbox', { name: 'Message Claude' });
  await chatComposer.click();
  await userEvent.keyboard(OPEN_CHAT_DRAFT);
  await expect.element(chatComposer).toHaveTextContent(OPEN_CHAT_DRAFT);
}

async function sendFromAskComposer(): Promise<void> {
  const ask = page.getByTestId('ask-ai-composer-card').getByRole('textbox', { name: 'Ask AI' });
  await ask.click();
  await userEvent.keyboard(COMPOSER_PROMPT);
  await userEvent.keyboard('{Enter}');
  await expect
    .element(agentPanel().getByRole('tab', { name: /^Claude Agent\b/ }))
    .toHaveAttribute('aria-selected', 'true');
  await expect.element(ask).toHaveTextContent('');
}

async function expectOpenChatUnchanged(server: BrainThreadServer): Promise<void> {
  await agentPanel()
    .getByRole('tab', { name: /^Weekly notes\b/ })
    .click();
  const panel = openChatPanel();
  await expect.element(panel.getByText('Summarize the weekly notes')).toBeVisible();
  await expect.element(panel.getByText('The notes cover three launches.')).toBeVisible();
  await expect
    .element(panel.getByRole('textbox', { name: 'Message Claude' }))
    .toHaveTextContent(OPEN_CHAT_DRAFT);
  expect(panel.getByText(COMPOSER_PROMPT).elements()).toHaveLength(0);
  const sentToOpenChat = server
    .received()
    .filter((frame) => 'threadId' in frame && frame.threadId === openChat.threadId)
    .map((frame) => frame.op);
  expect(sentToOpenChat).toContain('subscribe');
  expect(sentToOpenChat.filter((op) => op !== 'subscribe' && op !== 'unsubscribe')).toEqual([]);
}

describe('a prompt sent from the Ask composer while a chat is open in the Agents panel', () => {
  test.each([
    { composer: 'document', open: openPaneDocument },
    {
      composer: 'folder',
      open: async () => {
        await page.getByRole('treeitem', { name: 'plans', exact: true }).click();
        await expect
          .element(page.getByRole('heading', { level: 1, name: /^plans$/i }))
          .toBeVisible();
      },
    },
  ])(
    'from the $composer composer opens a new chat tab and leaves the open chat as it was',
    async ({ open }) => {
      const server = await openBrainWithChatOpen();
      await open();
      await leaveDraftInOpenChat();

      const sentFrom = server.received().length;
      await sendFromAskComposer();
      await expectOpenChatUnchanged(server);

      const creates = server
        .received()
        .slice(sentFrom)
        .filter((frame) => frame.op === 'create');
      expect(creates).toHaveLength(1);
      expect(creates[0]).toMatchObject({ agent: { source: CLAUDE.source, id: CLAUDE.id } });
      expect(creates[0]?.prompt).toContain(COMPOSER_PROMPT);
      expect(agentPanel().getByRole('tab').elements()).toHaveLength(2);
    },
  );

  test('from the new tab composer opens a new chat tab and leaves the open chat as it was', async () => {
    const server = await openBrainWithChatOpen();
    await leaveDraftInOpenChat();
    const card = page.getByTestId('create-prompt-card');
    await expect.element(card).toBeVisible();

    const sentFrom = server.received().length;
    await card.getByRole('textbox').click();
    await userEvent.keyboard(COMPOSER_PROMPT);
    await card.getByTestId('create-with-agent').click();
    await expect
      .element(agentPanel().getByRole('tab', { name: /^Claude Agent\b/ }))
      .toHaveAttribute('aria-selected', 'true');
    await expectOpenChatUnchanged(server);

    const creates = server
      .received()
      .slice(sentFrom)
      .filter((frame) => frame.op === 'create');
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({ agent: { source: CLAUDE.source, id: CLAUDE.id } });
    expect(creates[0]?.prompt).toContain(COMPOSER_PROMPT);
    expect(agentPanel().getByRole('tab').elements()).toHaveLength(2);
  });
});

test.each([
  {
    scenario: 'reopening Agents',
    outcome: 'focuses its composer',
    closeOldChat: false,
    resumeEditing: false,
  },
  {
    scenario: 'reopening Agents',
    outcome: 'respects a return to Ask AI',
    closeOldChat: false,
    resumeEditing: true,
  },
  {
    scenario: 'reopening Agents after last-tab close',
    outcome: 'focuses its composer',
    closeOldChat: true,
    resumeEditing: false,
  },
  {
    scenario: 'reopening Agents after last-tab close',
    outcome: 'respects a return to Ask AI',
    closeOldChat: true,
    resumeEditing: true,
  },
])('New Chat after $scenario $outcome', async ({ closeOldChat, resumeEditing }) => {
  registerAgent(CLAUDE);
  const chat = { ...chatStartedFromComposer('chat-through-reopen'), status: 'ready' } as const;
  const threadServer = brainThreadServer({
    threads: closeOldChat ? [openChat] : [],
    maxThreads: 8,
    transcripts: { [openChat.threadId]: openChatTranscript },
    createThread: () => chat,
  });
  const heldCreates: Array<{ requestId: string; deliver: () => void }> = [];
  const closedThreadIds: string[] = [];
  class HeldCreateSocket extends threadServer.WebSocket {
    override send(raw: string) {
      const frame = parseThreadClientFrame(raw);
      if (frame?.op === 'create') {
        heldCreates.push({ requestId: frame.reqId, deliver: () => super.send(raw) });
      } else if (frame?.op === 'close') {
        closedThreadIds.push(frame.threadId);
        const roster: ThreadServerFrame = {
          op: 'threads',
          threads: [{ ...openChat, status: 'closed', archived: true }],
        };
        queueMicrotask(() =>
          this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(roster) })),
        );
      } else {
        super.send(raw);
      }
    }
  }
  await openBrainWindow({
    viewport: { width: 1600, height: 900 },
    documents: ['note.md'],
    terminal: terminalPaneAnswers(),
    threadServer: { ...threadServer, WebSocket: HeldCreateSocket },
  });
  await openPaneDocument();

  const agents = paneButton('Agents');
  const panel = agentPanel();
  const ask = askComposer().getByRole('textbox', { name: 'Ask AI' });
  const selected = panel.getByRole('tab', { selected: true });
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  if (closeOldChat) {
    await agents.click();
    await expect.element(selected).toHaveAttribute('data-tab-id', openChat.threadId);
    await expect.element(panel.getByRole('tab')).toHaveLength(1);
  }
  const documentUrl = window.location.href;
  await ask.click();
  const originalEditor = ask.element();
  await expect.element(ask).toHaveFocus();
  await userEvent.keyboard('Draft');
  await expect.element(ask).toHaveTextContent('Draft');
  expect(window.getSelection()?.isCollapsed).toBe(true);

  const modifier = primaryModifierKey();
  await userEvent.keyboard(`{${modifier}>}{Shift>}j{/Shift}{/${modifier}}`);
  await expect.element(panel).toBeVisible();
  await expect.poll(() => heldCreates.length).toBe(1);
  const [create] = heldCreates;
  assert(create);

  if (closeOldChat) {
    await expect.element(selected).toHaveAttribute('data-tab-id', openChat.threadId);
    await panel.getByRole('button', { name: 'Close Weekly notes', exact: true }).click();
    expect(closedThreadIds).toEqual([openChat.threadId]);
  } else {
    await agents.click();
  }
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  await expect.element(panel).not.toBeInTheDocument();
  await agents.click();
  await expect.element(agents).toHaveAttribute('aria-pressed', 'true');
  await expect.element(panel.getByRole('button', { name: 'New chat', exact: true })).toHaveFocus();
  expect(selected.query()).toBeNull();

  if (resumeEditing) {
    await ask.click();
    expect(originalEditor).toHaveFocus();
    await userEvent.keyboard('{End} before');
    await expect.element(ask).toHaveTextContent('Draft before');
  }

  expect(heldCreates).toHaveLength(1);
  expect(threadServer.received().filter((frame) => frame.op === 'create')).toHaveLength(0);
  create.deliver();

  await expect.element(selected).toHaveAttribute('data-tab-id', chat.threadId);
  const composer = panel.getByRole('tabpanel').getByRole('textbox', { name: 'Message Claude' });
  await expect.element(composer).toBeVisible();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  expect(window.location.href).toBe(documentUrl);
  expect(ask.element()).toBe(originalEditor);
  expect(threadServer.received().filter((frame) => frame.op === 'create')).toMatchObject([
    { reqId: create.requestId },
  ]);

  const destination = resumeEditing ? originalEditor : composer.element();
  expect.soft(destination).toHaveFocus();
  await userEvent.keyboard(resumeEditing ? ' after' : 'New prompt');
  expect(destination).toHaveTextContent(resumeEditing ? 'Draft before after' : 'New prompt');
});

const openChatWithChoices: ThreadInfo = {
  ...openChat,
  configOptions: [
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'medium',
      options: [
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
    {
      id: 'fast',
      name: 'Fast mode',
      description: 'Faster responses on supported models',
      category: 'model_config',
      type: 'boolean',
      currentValue: false,
    },
  ],
};

function askComposer() {
  return page.getByTestId('ask-ai-composer-card');
}

async function openGear(card = askComposer()): Promise<Locator> {
  const trigger = card.getByRole('button', { name: /^New Claude Agent chat settings — / });
  await trigger.click();
  await expect.element(trigger).toHaveAttribute('aria-expanded', 'true');
  const menu = page.getByTestId('create-chat-settings-menu');
  await expect.element(menu).toBeVisible();
  return menu;
}

async function pickInGearRow(row: RegExp, choice: string, card = askComposer()): Promise<void> {
  const menu = await openGear(card);
  const trigger = menu.getByRole('menuitem', { name: row });
  await expect.element(trigger).toBeEnabled();
  trigger.element().focus();
  await userEvent.keyboard('{ArrowRight}');
  await page.getByRole('menuitemradio', { name: choice, exact: true }).click();
  await expect.element(menu).not.toBeInTheDocument();
}

async function moveFocusByKeys(
  menu: Locator,
  key: string,
  ...stops: readonly Locator[]
): Promise<void> {
  await expect.poll(() => menu.element().contains(document.activeElement)).toBe(true);
  for (const stop of stops) {
    await userEvent.keyboard(key);
    await expect.element(stop).toHaveFocus();
  }
}

describe("the Ask composer's chat settings gear", () => {
  test('does not show for an agent that has not run a chat on this computer', async () => {
    await openBrainWithChatOpen([]);
    const newTabCard = page.getByTestId('create-prompt-card');
    await expect.element(newTabCard.getByTestId('create-with-agent')).toBeVisible();
    expect(newTabCard.getByTestId('create-chat-settings').elements()).toHaveLength(0);

    await openPaneDocument();
    await expect.element(askComposer().getByRole('textbox', { name: 'Ask AI' })).toBeVisible();
    expect(askComposer().getByTestId('create-chat-settings').elements()).toHaveLength(0);
  });

  test("lists the choices from the agent's last chat here, without description text under any row", async () => {
    await openBrainWithChatOpen([openChatWithChoices]);
    await openPaneDocument();

    await askComposer()
      .getByRole('button', { name: /^New Claude Agent chat settings — / })
      .click();
    const menu = page.getByTestId('create-chat-settings-menu');
    await expect.element(menu.getByRole('menuitem', { name: /^Effort\b/ })).toBeVisible();
    const fast = menu.getByTestId('agent-thread-config-fast');
    await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
    await moveFocusByKeys(
      menu,
      '{ArrowDown}',
      menu.getByTestId('agent-thread-config-effort'),
      fast,
    );
    await expect.element(fast).toHaveAccessibleDescription('Faster responses on supported models');
    expect(menu.getByTestId('agent-thread-new-chats-reset').elements()).toHaveLength(0);
    expect(menu.element().textContent).not.toContain('chats start with');
  });

  test("an agent's own Default choice is listed once, as the gear's Default", async () => {
    await openBrainWithChatOpen([openChatWithOwnDefault]);
    await openPaneDocument();

    const menu = await openGear();
    await menu.getByRole('menuitem', { name: /^Effort\b/ }).click();
    await expect.element(page.getByRole('menuitemradio', { name: 'High' })).toBeVisible();
    expect(
      page.getByRole('menuitemradio', { name: 'Default', exact: true }).elements(),
    ).toHaveLength(1);
  });

  test("a saved default mode or value shows the agent's own choice it names, and a saved value that means the agent default shows the gear's Default", async () => {
    await openBrainWithChatOpen([openChatWithModeOption], (endpoint) => {
      void endpoint.personalSettings.set({
        'agents.newChats': {
          'claude-acp': { configOptions: { mode: 'default', effort: 'default' } },
        },
      });
    });
    await openPaneDocument();

    const menu = await openGear();
    await expect
      .element(menu.getByTestId('agent-thread-config-mode'))
      .toHaveTextContent('ModeManual');
    const reset = menu.getByRole('menuitem', { name: "Reset to Claude Agent's defaults" });
    await moveFocusByKeys(menu, '{ArrowUp}', reset);
    await expect
      .element(reset)
      .toHaveAccessibleDescription('New Claude Agent chats start with Manual.');
    await menu.getByRole('menuitem', { name: /^Mode\b/ }).click();
    await expect
      .element(page.getByRole('menuitemradio', { name: 'Manual' }))
      .toHaveAttribute('aria-checked', 'true');
    await expect
      .element(page.getByRole('menuitemradio', { name: 'Default', exact: true }))
      .toHaveAttribute('aria-checked', 'false');
    await userEvent.keyboard('{Escape}');

    await expect
      .element(menu.getByTestId('agent-thread-config-effort'))
      .toHaveTextContent('EffortDefault');
    await menu.getByRole('menuitem', { name: /^Effort\b/ }).click();
    await expect.element(page.getByRole('menuitemradio', { name: 'High' })).toBeVisible();
    expect(
      page.getByRole('menuitemradio', { name: 'Default', exact: true }).elements(),
    ).toHaveLength(1);
    await expect
      .element(page.getByRole('menuitemradio', { name: 'Default', exact: true }))
      .toHaveAttribute('aria-checked', 'true');
  });

  test("a saved default session mode shows the agent's own mode it names", async () => {
    await openBrainWithChatOpen([openChatWithSessionModes], (endpoint) => {
      void endpoint.personalSettings.set({
        'agents.newChats': { 'claude-acp': { mode: 'default' } },
      });
    });
    await openPaneDocument();

    const menu = await openGear();
    const row = menu.getByTestId('agent-thread-config-legacy-mode');
    await expect.element(row).toHaveTextContent('Agent modeManual');
    await row.click();
    await expect
      .element(page.getByRole('menuitemradio', { name: 'Manual' }))
      .toHaveAttribute('aria-checked', 'true');
    await expect
      .element(page.getByRole('menuitemradio', { name: 'Default', exact: true }))
      .toHaveAttribute('aria-checked', 'false');
  });

  test("an agent's own choice named Default is told apart from the gear's Default", async () => {
    await openBrainWithChatOpen([openChatWithDefaultNamedMode]);
    await openPaneDocument();

    const menu = await openGear();
    const row = menu.getByTestId('agent-thread-config-legacy-mode');
    await row.click();
    const agentsOwn = page.getByRole('menuitemradio', { name: 'Default (Claude Agent)' });
    await expect.element(agentsOwn).toBeVisible();
    expect(
      page.getByRole('menuitemradio', { name: 'Default', exact: true }).elements(),
    ).toHaveLength(1);
    await agentsOwn.click();
    await expect.element(menu).not.toBeInTheDocument();

    await openGear();
    await expect.element(row).toHaveTextContent('Agent modeDefault (Claude Agent)');
  });

  test('shows Larger context window only once a model with a larger window is saved', async () => {
    modelCandidates.current = [
      { value: 'sonnet', label: 'Sonnet', contextChoices: [200_000, 1_000_000], context: null },
    ];
    onTestFinished(() => {
      modelCandidates.current = [];
    });
    await openBrainWithChatOpen([openChatOnSonnet]);
    await openPaneDocument();

    await askComposer()
      .getByRole('button', { name: /^New Claude Agent chat settings — / })
      .click();
    const menu = page.getByTestId('create-chat-settings-menu');
    await expect.element(menu.getByRole('menuitem', { name: /^Model\b/ })).toBeVisible();
    expect(menu.getByTestId('agent-thread-larger-context').elements()).toHaveLength(0);

    await menu.getByRole('menuitem', { name: /^Model\b/ }).click();
    await page.getByRole('menuitemradio', { name: 'Sonnet' }).click();
    await askComposer()
      .getByRole('button', { name: /^New Claude Agent chat settings — / })
      .click();
    await expect.element(menu.getByTestId('agent-thread-larger-context')).toBeVisible();
  });

  test('clearing the model, or saving one without a larger window, also turns Larger context window off', async () => {
    modelCandidates.current = [
      { value: 'sonnet', label: 'Sonnet', contextChoices: [200_000, 1_000_000], context: null },
      { value: 'opus', label: 'Opus', contextChoices: [200_000], context: null },
    ];
    onTestFinished(() => {
      modelCandidates.current = [];
    });
    await openBrainWithChatOpen([openChatOnSonnet]);
    await openPaneDocument();
    const largerContext = page.getByTestId('agent-thread-larger-context');

    await pickInGearRow(/^Model\b/, 'Sonnet');
    await openGear();
    await largerContext.click();
    await expect.element(largerContext).toHaveAttribute('aria-checked', 'true');
    await userEvent.keyboard('{Escape}');
    await pickInGearRow(/^Model\b/, 'Opus');
    await pickInGearRow(/^Model\b/, 'Sonnet');
    await openGear();
    await expect.element(largerContext).toHaveAttribute('aria-checked', 'false');

    await largerContext.click();
    await expect.element(largerContext).toHaveAttribute('aria-checked', 'true');
    await userEvent.keyboard('{Escape}');
    await pickInGearRow(/^Model\b/, 'Default');
    const menu = await openGear();
    await expect
      .element(menu.getByTestId('agent-thread-config-model'))
      .toHaveTextContent('ModelDefault');
    expect(menu.getByTestId('agent-thread-new-chats-reset').elements()).toHaveLength(0);
  });

  test('a model saved in the gear before the model list loads also turns a saved larger context window off', async () => {
    const server = await openBrainWithChatOpen([openChatOnSonnet], (endpoint) => {
      void endpoint.personalSettings.set({
        'agents.newChats': {
          'claude-acp': { configOptions: { model: 'sonnet' }, contextWindow: 'largest' },
        },
      });
    });
    await openPaneDocument();
    await openGear();
    await expect
      .element(page.getByTestId('agent-thread-config-model'))
      .toHaveTextContent('ModelSonnet');
    await userEvent.keyboard('{Escape}');
    await pickInGearRow(/^Model\b/, 'Opus');
    const sentFrom = server.received().length;

    await sendFromAskComposer();

    const creates = server
      .received()
      .slice(sentFrom)
      .filter((frame) => frame.op === 'create');
    expect(creates).toHaveLength(1);
    expect(creates[0]?.newChatSettings).toEqual({ configOptions: { model: 'opus' } });
  });

  test.each([
    {
      composer: 'document',
      card: askComposer,
      send: async () => {
        await openPaneDocument();
        await pickInGearRow(/^Effort\b/, 'High');
        await askComposer().getByRole('textbox', { name: 'Ask AI' }).click();
        await userEvent.keyboard(COMPOSER_PROMPT);
        await userEvent.keyboard('{Enter}');
      },
    },
    {
      composer: 'new tab',
      card: () => page.getByTestId('create-prompt-card'),
      send: async () => {
        const card = page.getByTestId('create-prompt-card');
        await pickInGearRow(/^Effort\b/, 'High', card);
        await card.getByRole('textbox').click();
        await userEvent.keyboard(COMPOSER_PROMPT);
        await card.getByTestId('create-with-agent').click();
      },
    },
  ])(
    'a pick in the $composer gear starts the next chat with it, and Reset then shows with what new chats start with',
    async ({ card, send }) => {
      const server = await openBrainWithChatOpen([openChatWithChoices]);
      const sentFrom = server.received().length;

      await send();

      await expect
        .element(agentPanel().getByRole('tab', { name: /^Claude Agent\b/ }))
        .toHaveAttribute('aria-selected', 'true');
      const creates = server
        .received()
        .slice(sentFrom)
        .filter((frame) => frame.op === 'create');
      expect(creates).toHaveLength(1);
      expect(creates[0]).toMatchObject({
        newChatSettings: { configOptions: { effort: 'high' } },
      });

      await card()
        .getByRole('button', { name: /^New Claude Agent chat settings — / })
        .click();
      const menu = page.getByTestId('create-chat-settings-menu');
      await expect
        .poll(() => menu.getByTestId('agent-thread-config-effort').element().textContent)
        .toBe('EffortHigh');
      const reset = menu.getByRole('menuitem', { name: "Reset to Claude Agent's defaults" });
      await expect.element(reset).toBeVisible();
      await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
      await moveFocusByKeys(menu, '{ArrowUp}', reset);
      await expect
        .element(reset)
        .toHaveAccessibleDescription('New Claude Agent chats start with High.');
    },
  );

  test('keeps the Effort target in place between submenu visits', async () => {
    const endpointReady = Promise.withResolvers<LocalEndpointStandIn>();
    await openBrainWithChatOpen([openChatWithChoices], endpointReady.resolve);
    const endpoint = await endpointReady.promise;
    await openPaneDocument();

    const menu = await openGear();
    const effort = menu.getByRole('menuitem', { name: /^Effort\b/ });
    const high = page.getByRole('menuitemradio', { name: 'High', exact: true });
    const reset = menu.getByRole('menuitem', { name: "Reset to Claude Agent's defaults" });
    await effort.hover();
    await expect.element(high).toBeVisible();
    high.element().focus();
    await userEvent.keyboard('{ArrowLeft}');
    await expect.element(high).not.toBeInTheDocument();
    await expect.element(menu).toBeVisible();

    const row = effort.element();
    const before = row.getBoundingClientRect();
    const target = { x: before.x + before.width / 2, y: before.y + before.height / 2 };
    expect(row.contains(document.elementFromPoint(target.x, target.y))).toBe(true);
    await expect.element(reset).not.toBeInTheDocument();
    await endpoint.personalSettings.set({
      'agents.newChats': { 'claude-acp': { configOptions: { effort: 'medium' } } },
    });
    endpoint.sendEvent('settings');
    await expect.element(effort).toHaveTextContent('EffortMedium');
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });

    expect(row.contains(document.elementFromPoint(target.x, target.y))).toBe(true);
    await expect.element(reset).not.toBeInTheDocument();

    const popup = menu.element();
    const outsideMenu = { x: 0, y: 0 };
    expect(popup.contains(document.elementFromPoint(outsideMenu.x, outsideMenu.y))).toBe(false);
    await userEvent.pointer({ coords: outsideMenu });
    expect(popup.matches(':hover')).toBe(false);
    await expect.element(popup).toBeVisible();
    await expect.element(reset).toBeVisible();
    await expect.element(reset).toBeEnabled();
  });

  test('keeps a pressed Effort choice through a settings refresh', async ({ signal }) => {
    const endpointReady = Promise.withResolvers<LocalEndpointStandIn>();
    const server = await openBrainWithChatOpen([openChatWithChoices], endpointReady.resolve);
    const endpoint = await endpointReady.promise;
    await openPaneDocument();

    const menu = await openGear();
    const effort = menu.getByRole('menuitem', { name: /^Effort\b/ });
    const high = page.getByRole('menuitemradio', { name: 'High', exact: true });
    await expect.element(effort).toBeEnabled();
    await effort.hover();
    await high.hover();
    const radio = high.element();
    const { x, y, width, height } = radio.getBoundingClientRect();
    const coords = { x: x + width / 2, y: y + height / 2 };
    const pressed = vi.fn();
    radio.addEventListener('pointerdown', pressed, { once: true });
    onTestFinished(() => radio.removeEventListener('pointerdown', pressed));

    const pointerDown = userEvent.pointer({ coords, keys: '[MouseLeft>]' });
    let pointerUp: Promise<void> | undefined;
    const release = (position: typeof coords) =>
      (pointerUp ??= pointerDown.finally(() =>
        userEvent.pointer({ coords: position, keys: '[/MouseLeft]' }),
      ));
    onTestFinished(() => release({ x: 0, y: 0 }));
    await pointerDown;
    signal.throwIfAborted();
    expect(pressed).toHaveBeenCalledTimes(1);
    await endpoint.personalSettings.set({
      'agents.newChats': { 'claude-acp': { configOptions: { effort: 'medium' } } },
    });
    signal.throwIfAborted();
    endpoint.sendEvent('settings');
    await expect.element(effort).toHaveTextContent('EffortMedium');
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    signal.throwIfAborted();
    expect(radio.contains(document.elementFromPoint(coords.x, coords.y))).toBe(true);
    await release(coords);

    await expect.element(menu).not.toBeInTheDocument();
    signal.throwIfAborted();
    await sendFromAskComposer();
    expect(server.received().filter((frame) => frame.op === 'create')).toMatchObject([
      { newChatSettings: { configOptions: { effort: 'high' } } },
    ]);
  });

  test('a chat sent while the gear pick is still being saved starts with that pick', async () => {
    const saveReached = Promise.withResolvers<void>();
    const saveAnswered = Promise.withResolvers<void>();
    const saveDone = Promise.withResolvers<void>();
    onTestFinished(() => saveAnswered.resolve());
    const server = await openBrainWithChatOpen([openChatWithChoices], (endpoint) => {
      endpoint.answerLocal('me.settings.update', async (request) => {
        saveReached.resolve();
        await saveAnswered.promise;
        try {
          return await endpoint.personalSettings.change(request);
        } finally {
          saveDone.resolve();
        }
      });
    });
    await openPaneDocument();
    const sentFrom = server.received().length;

    await pickInGearRow(/^Effort\b/, 'High');
    await saveReached.promise;
    await askComposer().getByRole('textbox', { name: 'Ask AI' }).click();
    await userEvent.keyboard(COMPOSER_PROMPT);
    await userEvent.keyboard('{Enter}');

    await expect
      .element(agentPanel().getByRole('tab', { name: /^Claude Agent\b/ }))
      .toHaveAttribute('aria-selected', 'true');
    const creates = server
      .received()
      .slice(sentFrom)
      .filter((frame) => frame.op === 'create');
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({ newChatSettings: { configOptions: { effort: 'high' } } });
    saveAnswered.resolve();
    await saveDone.promise;
  });

  test("a chat a note window sends starts with that window's gear choice, not this window's", async () => {
    const server = await openBrainWithChatOpen([openChatWithChoices]);
    await openPaneDocument();
    await pickInGearRow(/^Effort\b/, 'Medium');
    const sentFrom = server.received().length;

    dispatchNoteWindowMainAction(
      {
        kind: 'agent-thread',
        agentSource: CLAUDE.source,
        agentId: CLAUDE.id,
        prompt: COMPOSER_PROMPT,
        documentPath: null,
        titleHint: null,
        newChatSettings: { configOptions: { effort: 'high' } },
      },
      window,
    );

    await expect
      .element(agentPanel().getByRole('tab', { name: /^Claude Agent\b/ }))
      .toHaveAttribute('aria-selected', 'true');
    const creates = server
      .received()
      .slice(sentFrom)
      .filter((frame) => frame.op === 'create');
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({ newChatSettings: { configOptions: { effort: 'high' } } });
  });
});

const openChatWithOwnDefault: ThreadInfo = {
  ...openChat,
  configOptions: [
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'high', name: 'High' },
      ],
    },
  ],
};

const openChatWithModeOption: ThreadInfo = {
  ...openChat,
  configOptions: [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'auto',
      options: [
        { value: 'auto', name: 'Auto' },
        { value: 'default', name: 'Manual' },
        { value: 'plan', name: 'Plan' },
      ],
    },
    ...(openChatWithOwnDefault.configOptions ?? []),
  ],
};

const openChatWithSessionModes: ThreadInfo = {
  ...openChat,
  modes: {
    currentModeId: 'plan',
    availableModes: [
      { id: 'default', name: 'Manual' },
      { id: 'plan', name: 'Plan' },
      { id: 'yolo', name: 'Yolo' },
    ],
  },
};

const openChatWithDefaultNamedMode: ThreadInfo = {
  ...openChat,
  modes: {
    currentModeId: 'default',
    availableModes: [
      { id: 'default', name: 'Default', description: 'Prompts for approval' },
      { id: 'plan', name: 'Plan' },
    ],
  },
};

const openChatOnSonnet: ThreadInfo = {
  ...openChat,
  configOptions: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'sonnet',
      options: [
        { value: 'sonnet', name: 'Sonnet' },
        { value: 'opus', name: 'Opus' },
      ],
    },
  ],
};

function createFrames(server: BrainThreadServer, sentFrom = 0) {
  return server
    .received()
    .slice(sentFrom)
    .filter((frame) => frame.op === 'create');
}

const A_CLICK_LEAD = { msToCreateCall: expect.any(Number), msToCreateFrame: expect.any(Number) };

describe('the time since the click that a new chat sends with its create frame', () => {
  test('is sent for a prompt sent from the Ask composer', async () => {
    const server = await openBrainWithChatOpen();
    await openPaneDocument();
    const sentFrom = server.received().length;

    await sendFromAskComposer();

    const creates = createFrames(server, sentFrom);
    expect(creates).toHaveLength(1);
    expect(creates[0]?.clickLead).toEqual(A_CLICK_LEAD);
  });
});

async function openBrainWithChatSettingsReadHeld(): Promise<{
  server: BrainThreadServer;
  finishSettingsRead: () => void;
}> {
  const settingsRead = Promise.withResolvers<void>();
  onTestFinished(() => settingsRead.resolve());
  const server = await openBrainWithChatOpen([], (endpoint) => {
    void endpoint.personalSettings.set({
      'agents.newChats': { 'claude-acp': { configOptions: { effort: 'high' } } },
    });
    endpoint.answerLocal('me.settings.get', async () => {
      await settingsRead.promise;
      return endpoint.personalSettings.read();
    });
  });
  await expect
    .poll(() => server.received().some((frame) => frame.op === 'list'), { timeout: 15_000 })
    .toBe(true);
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'false');
  return { server, finishSettingsRead: settingsRead.resolve };
}

function requestComposerChat(): void {
  requestAgentThreadLaunch({
    agent: { source: CLAUDE.source, id: CLAUDE.id },
    prompt: COMPOSER_PROMPT,
    documentPath: null,
    titleHint: null,
    attachments: null,
  });
}

describe('a chat sent to the editor while its saved chat settings are still being read', () => {
  test('starts one chat with the saved choice, and the panel that opens for it starts no chat of its own', async () => {
    const { server, finishSettingsRead } = await openBrainWithChatSettingsReadHeld();
    const creates = () => createFrames(server);

    requestComposerChat();
    await expect.element(agentPanel().getByRole('status')).toHaveTextContent('Starting the agent…');
    expect(creates()).toEqual([]);
    finishSettingsRead();

    await expect
      .element(agentPanel().getByRole('tab', { name: /^Claude Agent\b/ }))
      .toHaveAttribute('aria-selected', 'true');
    expect(creates()).toHaveLength(1);
    expect(creates()[0]).toMatchObject({
      prompt: COMPOSER_PROMPT,
      newChatSettings: { configOptions: { effort: 'high' } },
    });
    expect(agentPanel().getByRole('tab').elements()).toHaveLength(1);
  });

  test('counts the time its launch waited for that read in the time since the click', async () => {
    const heldForMs = 60;
    const { server, finishSettingsRead } = await openBrainWithChatSettingsReadHeld();

    requestComposerChat();
    const requestedAt = performance.now();
    await expect.element(agentPanel().getByRole('status')).toHaveTextContent('Starting the agent…');
    await expect.poll(() => performance.now() - requestedAt).toBeGreaterThanOrEqual(heldForMs);
    finishSettingsRead();

    await expect.poll(() => createFrames(server), { timeout: 15_000 }).toHaveLength(1);
    const lead = createFrames(server)[0]?.clickLead;
    expect(lead?.msToCreateCall).toBeGreaterThanOrEqual(heldForMs);
    expect(lead?.msToCreateFrame).toBeGreaterThanOrEqual(lead?.msToCreateCall ?? Number.NaN);
  });
});
