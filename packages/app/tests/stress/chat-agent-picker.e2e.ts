import { randomUUID } from 'node:crypto';
import type {
  ThreadClientFrame,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { Locator, Page } from '@playwright/test';
import {
  acpCatalogBody,
  test as base,
  expect,
  NAMED_THREAD_SOCKET_URL,
  setHeaderPane,
  waitForActiveProviderSynced,
} from './_helpers';
import { startHiddenChatAgent } from './hidden-chat-transport.test-helper';

type ChatAgent = Awaited<ReturnType<typeof startHiddenChatAgent>>;

const FIRST = 'Agent One';
const SECOND = 'Agent Two';
const DRAFT = 'Keep this draft';
const CAP_NOTE = 'Maximum agents already running';

const SETTINGS = [
  {
    id: 'model',
    name: 'Model',
    description: 'AI model to use',
    category: 'model',
    type: 'select',
    currentValue: 'opus',
    options: [
      { value: 'opus', name: 'Opus' },
      { value: 'haiku', name: 'Haiku' },
    ],
  },
  {
    id: 'effort',
    name: 'Effort',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'high', name: 'High' },
    ],
  },
];

function agentWithSettings(): string {
  return `const write = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
const configOptions = ${JSON.stringify(SETTINGS)};
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\\n');
  while (newline !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\\n');
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    const reply = (result) => write({ jsonrpc: '2.0', id: frame.id, result });
    if (frame.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {} });
    else if (frame.method === 'session/new') reply({ sessionId: 'settings-session', configOptions });
    else if (frame.method === 'session/set_config_option') reply({ configOptions });
    else if (frame.id !== undefined && frame.method !== 'session/prompt') reply({});
  }
});
`;
}

interface TwoAgents {
  readonly surface: Locator;
  readonly first: ChatAgent;
  readonly second: ChatAgent;
  readonly createsFor: (agent: ChatAgent) => ThreadClientFrame[];
}

interface OpenOptions {
  readonly maxThreads?: number;
  readonly withSettings?: boolean;
  readonly beforeOpen?: (
    page: Page,
    agents: { first: ChatAgent; second: ChatAgent },
  ) => Promise<void>;
}

const test = base.extend<{ openTwoAgents: (options?: OpenOptions) => Promise<TwoAgents> }>({
  openTwoAgents: async ({ page, api, workerServer }, provide) => {
    const started: ChatAgent[] = [];
    const failures: unknown[] = [];
    await provide(async (options = {}) => {
      const program = options.withSettings === false ? undefined : agentWithSettings();
      const first = await startHiddenChatAgent(workerServer, FIRST, program);
      started.push(first);
      const second = await startHiddenChatAgent(workerServer, SECOND, program);
      started.push(second);
      await second.closeThread(second.threadId);

      const rows = [first, second].map((agent, index) => ({
        id: agent.agentId,
        name: index === 0 ? FIRST : SECOND,
        version: 'custom',
        source: 'custom' as const,
        harness: undefined,
      }));
      await page.route('**/v1/local/agents/catalog', (route) =>
        route.fulfill({ json: acpCatalogBody(rows, { maxThreads: options.maxThreads ?? 8 }) }),
      );
      await page.addInitScript(
        (registered) => {
          localStorage.setItem(
            'ok-acp-registered-agents-v1',
            JSON.stringify({
              agents: registered.map(({ id, name }) => ({ source: 'custom', id, name })),
              defaultKey: `custom:${registered[0]?.id}`,
            }),
          );
        },
        rows.map(({ id, name }) => ({ id, name })),
      );
      const sent: ThreadClientFrame[] = [];
      page.on('websocket', (socket) => {
        if (!NAMED_THREAD_SOCKET_URL.test(socket.url())) return;
        socket.on('framesent', ({ payload }) => {
          if (typeof payload !== 'string') return;
          const frame = JSON.parse(payload) as ThreadClientFrame;
          if (frame.op === 'create') sent.push(frame);
        });
      });
      await options.beforeOpen?.(page, { first, second });
      if (options.beforeOpen === undefined) {
        first.trackBrowserLaunches(page);
        second.trackBrowserLaunches(page);
      }

      const documentPath = `agent-picker-${randomUUID()}`;
      await api.seedDocs([{ name: documentPath, markdown: '# Agent picker\n' }]);
      await page.goto(`/#/${documentPath}.md`);
      await waitForActiveProviderSynced(page);
      await setHeaderPane(page, 'agents', true);
      const surface = page.locator('[data-slot="pane-card"][data-pane="agents"]');
      await surface.locator(`[role="tab"][data-tab-id="${first.threadId}"]`).click();
      return {
        surface,
        first,
        second,
        createsFor: (agent) =>
          sent.filter((frame) => frame.op === 'create' && frame.agent.id === agent.agentId),
      };
    });
    for (const agent of started.reverse()) {
      await agent.close().catch((error: unknown) => failures.push(error));
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'agent picker cleanup failed');
  },
});

async function typeDraft(surface: Locator, agentName: string): Promise<Locator> {
  const composer = surface.getByRole('textbox', { name: `Message ${agentName}` });
  await composer.click();
  await composer.page().keyboard.insertText(DRAFT);
  await expect(composer).toHaveText(DRAFT);
  return composer;
}

function settingsButton(surface: Locator): Locator {
  return surface.getByTestId('agent-thread-settings').filter({ visible: true });
}

async function openSettings(surface: Locator): Promise<Locator> {
  await settingsButton(surface).click();
  const menu = surface.page().getByTestId('agent-thread-settings-popover');
  await expect(menu).toBeVisible();
  return menu;
}

async function openAgentMenu(surface: Locator, agentName: string): Promise<Locator> {
  const settings = await openSettings(surface);
  const agentRow = settings.getByTestId('agent-thread-agent-picker');
  await expect(agentRow).toHaveText(`Agent${agentName}`);
  await agentRow.click();
  const agents = surface.page().getByTestId('agent-thread-agent-menu');
  await expect(agents).toBeVisible();
  return agents;
}

test('the agents pane opens a new chat from one button, with no agent menu beside it', async ({
  openTwoAgents,
}) => {
  const { surface, first } = await openTwoAgents();
  const tabs = surface.locator('[role="tab"][data-tab-id]');
  await expect(tabs).toHaveCount(1);

  await expect(surface.getByTestId('terminal-new-chat-menu')).toHaveCount(0);
  const newChat = surface.getByRole('button', { name: 'New chat', exact: true });
  await expect(newChat.locator('svg.lucide-bot')).toHaveCount(0);
  await newChat.click();

  await expect(tabs).toHaveCount(2);
  await expect(tabs.last()).not.toHaveAttribute('data-tab-id', first.threadId);
  await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');
  await expect(
    surface.getByRole('textbox', { name: `Message ${FIRST}` }).filter({ visible: true }),
  ).toBeVisible();
});

test('the settings button shows the agent logo with the model and effort, and its menu starts with the agent', async ({
  openTwoAgents,
}) => {
  const { surface } = await openTwoAgents();

  const settings = settingsButton(surface);
  await expect(settings).toHaveText('OpusHigh');
  await expect(settings.locator('svg.lucide-bot')).toHaveCount(1);

  const menu = await openSettings(surface);
  const rows = menu.getByRole('menuitem');
  await expect(rows.first()).toHaveText(`Agent${FIRST}`);
  await expect(rows.nth(1)).toHaveText('ModelOpus');
});

test('the Agent row moves an unsent chat to another agent with its draft and focus, and + then starts that agent', async ({
  openTwoAgents,
}) => {
  const { surface, first, second, createsFor } = await openTwoAgents();
  await typeDraft(surface, FIRST);

  const current = await openAgentMenu(surface, FIRST);
  const currentRow = current.getByRole('menuitemradio', { name: FIRST });
  await expect(currentRow).toHaveAttribute('aria-checked', 'true');
  await currentRow.click();
  await expect(current).toBeHidden();
  await expect(surface.locator('[role="tab"][data-tab-id]')).toHaveCount(1);
  expect(createsFor(first)).toHaveLength(0);

  const menu = await openAgentMenu(surface, FIRST);
  await menu.getByRole('menuitemradio', { name: SECOND }).click();

  await expect(surface.locator(`[role="tab"][data-tab-id="${first.threadId}"]`)).toHaveCount(0);
  await expect(surface.locator('[role="tab"][data-tab-id]')).toHaveCount(1);
  const composer = surface.getByRole('textbox', { name: `Message ${SECOND}` });
  await expect(composer).toHaveText(DRAFT);
  await expect(composer).toBeFocused();
  const creates = createsFor(second);
  expect(creates).toHaveLength(1);
  expect(creates[0]).toMatchObject({
    clickLead: { msToCreateCall: expect.any(Number), msToCreateFrame: expect.any(Number) },
  });
  const settings = await openSettings(surface);
  await expect(settings.getByTestId('agent-thread-agent-picker')).toHaveText(`Agent${SECOND}`);
  await surface.page().keyboard.press('Escape');

  await surface.getByRole('button', { name: 'New chat', exact: true }).click();
  await expect(surface.locator('[role="tab"][data-tab-id]')).toHaveCount(2);
  await expect(
    surface.getByRole('textbox', { name: `Message ${SECOND}` }).filter({ visible: true }),
  ).toBeVisible();
  await expect.poll(() => createsFor(second).length).toBe(2);
  expect(createsFor(first)).toHaveLength(0);
});

test('the Agent row says it waits for a dropped file, then moves it with the unsent chat', async ({
  page,
  openTwoAgents,
}) => {
  const fileName = 'held-notes.txt';
  await page.addInitScript((heldName) => {
    const read = Blob.prototype.arrayBuffer;
    const { promise: held, resolve } = Promise.withResolvers<void>();
    Object.assign(window, { releaseHeldFileRead: resolve });
    Blob.prototype.arrayBuffer = async function heldArrayBuffer(this: Blob) {
      if (this instanceof File && this.name === heldName) await held;
      return read.call(this);
    };
  }, fileName);
  const { surface, first, createsFor, second } = await openTwoAgents();

  await surface
    .locator('[data-agent-thread-root]')
    .filter({ visible: true })
    .evaluate((root, name) => {
      const data = new DataTransfer();
      data.items.add(new File(['meeting notes'], name, { type: 'text/plain' }));
      root.dispatchEvent(
        new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }),
      );
    }, fileName);
  await expect(
    surface.getByTestId('agent-thread-pending-upload').filter({ visible: true }),
  ).toBeVisible();

  const settings = await openSettings(surface);
  const agentRow = settings.getByTestId('agent-thread-agent-picker');
  await expect(agentRow).toBeDisabled();
  await expect(agentRow).toHaveText('AgentReading file…');
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();

  await page.evaluate(() =>
    (window as unknown as { releaseHeldFileRead: () => void }).releaseHeldFileRead(),
  );
  const attached = surface.getByTestId('agent-thread-pending-images').filter({ visible: true });
  await expect(attached.getByTitle(fileName)).toBeVisible();
  await expect(surface.getByTestId('agent-thread-pending-upload')).toHaveCount(0);

  const menu = await openAgentMenu(surface, FIRST);
  await menu.getByRole('menuitemradio', { name: SECOND }).click();

  await expect(surface.locator(`[role="tab"][data-tab-id="${first.threadId}"]`)).toHaveCount(0);
  await expect(surface.getByRole('textbox', { name: `Message ${SECOND}` })).toBeVisible();
  await expect(attached.getByTitle(fileName)).toBeVisible();
  expect(createsFor(second)).toHaveLength(1);
});

test('after a sent message, the Agent row opens a new chat and keeps this one', async ({
  openTwoAgents,
}) => {
  const { surface, first } = await openTwoAgents();
  await typeDraft(surface, FIRST);
  await surface.getByTestId('agent-thread-send').click();
  await expect(
    surface.getByTestId('agent-thread-user-message').filter({ hasText: DRAFT }),
  ).toBeVisible();

  const agents = await openAgentMenu(surface, FIRST);
  await expect(agents.getByText('New chat', { exact: true })).toBeVisible();
  await agents.getByRole('menuitemradio', { name: SECOND }).click();

  const tabs = surface.locator('[role="tab"][data-tab-id]');
  await expect(tabs).toHaveCount(2);
  await expect(surface.locator(`[role="tab"][data-tab-id="${first.threadId}"]`)).toHaveCount(1);
  await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');
  await expect(
    surface.getByRole('textbox', { name: `Message ${SECOND}` }).filter({ visible: true }),
  ).toBeVisible();
});

test('a settings row shows its description as a native title, not a styled tooltip', async ({
  openTwoAgents,
}) => {
  const { surface } = await openTwoAgents();

  const menu = await openSettings(surface);
  const modelRow = menu.getByTestId('agent-thread-config-model');
  await expect(modelRow).toHaveAttribute('title', 'AI model to use');
  await modelRow.hover();
  await surface.page().evaluate(() => new Promise((resolve) => setTimeout(resolve, 1_000)));
  await expect(surface.page().getByRole('tooltip')).toHaveCount(0);
});

test('an agent with no settings still opens a menu with the Agent row', async ({
  openTwoAgents,
}) => {
  const { surface } = await openTwoAgents({ withSettings: false });

  const settings = settingsButton(surface);
  await expect(settings).toHaveText('Settings');
  await expect(settings).not.toHaveAttribute('aria-disabled', 'true');
  const menu = await openSettings(surface);
  await expect(menu.getByTestId('agent-thread-agent-picker')).toHaveText(`Agent${FIRST}`);
  await expect(menu).toContainText(`${FIRST} doesn't offer any settings to adjust`);
});

type SecondCreate = (
  frame: Extract<ThreadClientFrame, { op: 'create' }>,
  answer: {
    readonly forward: () => void;
    readonly refuse: (refusal: ThreadServerFrame) => void;
  },
) => void;

function routeSecondAgentCreates(onCreate: SecondCreate): OpenOptions['beforeOpen'] {
  return async (page, { second }) => {
    await page.routeWebSocket(NAMED_THREAD_SOCKET_URL, (browserSide) => {
      const host = browserSide.connectToServer();
      browserSide.onMessage((message) => {
        const frame =
          typeof message === 'string' ? (JSON.parse(message) as ThreadClientFrame) : null;
        if (frame?.op !== 'create' || frame.agent.id !== second.agentId) {
          host.send(message);
          return;
        }
        onCreate(frame, {
          forward: () => host.send(message),
          refuse: (refusal) => browserSide.send(JSON.stringify(refusal)),
        });
      });
      host.onMessage((message) => browserSide.send(message));
    });
  };
}

test('while a switch starts, the Agent row says so and the unsent chat stays open', async ({
  openTwoAgents,
}) => {
  const held = Promise.withResolvers<() => void>();
  const { surface, first } = await openTwoAgents({
    beforeOpen: routeSecondAgentCreates((_frame, { forward }) => held.resolve(forward)),
  });
  await typeDraft(surface, FIRST);

  const menu = await openAgentMenu(surface, FIRST);
  await menu.getByRole('menuitemradio', { name: SECOND }).click();
  const forward = await held.promise;

  const firstTab = surface.locator(`[role="tab"][data-tab-id="${first.threadId}"]`);
  await expect(firstTab).toHaveAttribute('aria-selected', 'true');
  const settings = await openSettings(surface);
  const agentRow = settings.getByTestId('agent-thread-agent-picker');
  await expect(agentRow).toHaveAttribute('aria-disabled', 'true');
  await expect(agentRow).toHaveAttribute('aria-busy', 'true');
  await expect(agentRow).toHaveText('AgentStarting…');
  await surface.page().keyboard.press('Escape');

  forward();
  await expect(firstTab).toHaveCount(0);
  await expect(surface.getByRole('textbox', { name: `Message ${SECOND}` })).toHaveText(DRAFT);
});

test('a switch whose new chat fails to start keeps the unsent chat and its draft', async ({
  openTwoAgents,
}) => {
  const refused: string[] = [];
  const { surface, first } = await openTwoAgents({
    beforeOpen: routeSecondAgentCreates((frame, { refuse }) => {
      refused.push(frame.reqId);
      refuse({
        op: 'error',
        code: 'spawn-failed',
        message: `${SECOND} could not start`,
        reqId: frame.reqId,
      });
    }),
  });
  const composer = await typeDraft(surface, FIRST);

  const menu = await openAgentMenu(surface, FIRST);
  await menu.getByRole('menuitemradio', { name: SECOND }).click();
  await expect.poll(() => refused.length).toBe(1);

  await expect(surface.locator(`[role="tab"][data-tab-id="${first.threadId}"]`)).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(composer).toHaveText(DRAFT);
  const toast = surface
    .page()
    .getByRole('dialog', { name: "Couldn't start the agent thread — please try again." });
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: 'Close toast' }).click();
  const settings = await openSettings(surface);
  const agentRow = settings.getByTestId('agent-thread-agent-picker');
  await expect(agentRow).toHaveText(`Agent${FIRST}`);
  await expect(agentRow).not.toHaveAttribute('aria-disabled', 'true');
});

test('at the agent cap the Agent menu blocks the other agents and says why', async ({
  openTwoAgents,
}) => {
  const { surface } = await openTwoAgents({ maxThreads: 1 });

  const menu = await openAgentMenu(surface, FIRST);

  const blocked = menu.getByRole('menuitemradio', { name: SECOND });
  await expect(blocked).toHaveAttribute('aria-disabled', 'true');
  await expect(blocked).toHaveAccessibleDescription(CAP_NOTE);
  await expect(menu.getByRole('menuitemradio', { name: FIRST })).not.toHaveAttribute(
    'aria-disabled',
    'true',
  );
});
