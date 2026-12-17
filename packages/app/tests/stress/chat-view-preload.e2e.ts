import { randomUUID } from 'node:crypto';
import type {
  ThreadClientFrame,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { Page, Route, WebSocketRoute } from '@playwright/test';
import {
  expect,
  NAMED_THREAD_SOCKET_URL,
  test,
  threadRosterDelivered,
  waitForActiveProviderSynced,
} from './_helpers';
import { hideRegistryAgents } from './agent-thread-launch.test-helper';
import { type EarlyStartAgent, registerEarlyStartAgent } from './early-start-agent.test-helper';

const AGENT_WAIT = { timeout: 30_000 };
const CHAT_VIEW_MODULE =
  /\/components\/acp\/ThreadView\.tsx(\?|$)|\/assets\/ThreadView-[\w-]+\.js$/;

test.beforeEach(async ({ page }) => {
  await hideRegistryAgents(page);
});

async function holdChatView(page: Page) {
  const requested: string[] = [];
  const held: Route[] = [];
  let holding = true;
  await page.route(CHAT_VIEW_MODULE, async (route) => {
    requested.push(route.request().url());
    if (holding) held.push(route);
    else await route.continue();
  });
  return {
    requested,
    release: async () => {
      holding = false;
      for (const route of held.splice(0)) await route.continue();
    },
  };
}

function threadFrames(page: Page) {
  const sent: ThreadClientFrame[] = [];
  const created: string[] = [];
  page.on('websocket', (socket) => {
    if (!NAMED_THREAD_SOCKET_URL.test(socket.url())) return;
    socket.on('framesent', ({ payload }) => {
      if (typeof payload === 'string') sent.push(JSON.parse(payload) as ThreadClientFrame);
    });
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const frame = JSON.parse(payload) as ThreadServerFrame;
      if (frame.op === 'created') created.push(frame.info.threadId);
    });
  });
  return { sent, created };
}

async function openDocWithOnlyAgent(page: Page, documentPath: string, agent: EarlyStartAgent) {
  await page.addInitScript(
    ({ id, name }) => {
      localStorage.setItem(
        'ok-acp-registered-agents-v1',
        JSON.stringify({ agents: [{ source: 'custom', id, name }], defaultKey: `custom:${id}` }),
      );
    },
    { id: agent.agentId, name: agent.name },
  );
  await page.setViewportSize({ width: 1600, height: 900 });
  const roster = threadRosterDelivered(page);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await roster;
}

test('focus on the Ask AI composer starts loading the chat view before any chat exists', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `chat-view-preload-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Chat view preload\n' }]);
  const agent = registerEarlyStartAgent(workerServer);
  const { sent, created } = threadFrames(page);
  const chatView = await holdChatView(page);
  try {
    await openDocWithOnlyAgent(page, documentPath, agent);
    expect(chatView.requested).toEqual([]);

    const composer = page
      .getByTestId('ask-ai-composer-card')
      .getByRole('textbox', { name: 'Ask AI' });
    await composer.click();
    await expect(composer).toBeFocused();

    await expect.poll(() => chatView.requested.length, AGENT_WAIT).toBe(1);
    expect(sent.filter((frame) => frame.op === 'create')).toEqual([]);

    await chatView.release();
    await composer.pressSequentially('Summarize this page');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('agent-thread-composer')).toBeVisible(AGENT_WAIT);
    expect(chatView.requested).toHaveLength(1);
  } finally {
    try {
      await agent.closeChats(created);
    } finally {
      agent.unregister();
    }
  }
});

test('opening the Agents pane starts loading the chat view before the host answers the new chat', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `chat-view-preload-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Chat view preload\n' }]);
  const agent = registerEarlyStartAgent(workerServer);
  const heldAnswers: string[] = [];
  const created: string[] = [];
  const routes: WebSocketRoute[] = [];
  let createSent = false;
  let holdingAnswers = true;
  await page.routeWebSocket(NAMED_THREAD_SOCKET_URL, (route) => {
    routes.push(route);
    const server = route.connectToServer();
    route.onMessage((message) => {
      if (typeof message === 'string' && (JSON.parse(message) as ThreadClientFrame).op === 'create')
        createSent = true;
      server.send(message);
    });
    server.onMessage((message) => {
      const frame = typeof message === 'string' ? (JSON.parse(message) as ThreadServerFrame) : null;
      if (frame?.op === 'created') created.push(frame.info.threadId);
      if (createSent && holdingAnswers) {
        heldAnswers.push(message as string);
        return;
      }
      route.send(message);
    });
  });
  const chatView = await holdChatView(page);
  try {
    await openDocWithOnlyAgent(page, documentPath, agent);
    expect(chatView.requested).toEqual([]);

    await page.getByTestId('header-pane-button-agents').click();
    await expect.poll(() => created.length, AGENT_WAIT).toBe(1);
    await expect.poll(() => chatView.requested.length, AGENT_WAIT).toBe(1);

    await chatView.release();
    const route = routes.at(-1);
    if (route === undefined) throw new Error('the thread socket was never routed');
    for (const answer of heldAnswers.splice(0)) route.send(answer);
    holdingAnswers = false;
    await expect(
      page.locator('[data-agents-panel-mount]').getByTestId('agent-thread-composer'),
    ).toBeVisible(AGENT_WAIT);
    expect(chatView.requested).toHaveLength(1);
  } finally {
    try {
      await agent.closeChats(created);
    } finally {
      agent.unregister();
    }
  }
});

test('a chat that opened before its view code arrived shows once the code arrives, with no timer to wait for', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `chat-view-preload-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Chat view preload\n' }]);
  const agent = registerEarlyStartAgent(workerServer);
  const { created } = threadFrames(page);
  await page.clock.install();
  const chatView = await holdChatView(page);
  try {
    await openDocWithOnlyAgent(page, documentPath, agent);
    const pausedAt = await page.evaluate(() => Date.now());
    await page.clock.setFixedTime(pausedAt);
    await page.clock.pauseAt(pausedAt);
    await page.clock.setSystemTime(pausedAt);

    await page.getByTestId('header-pane-button-agents').click();
    const panel = page.locator('[data-agents-panel-mount]');
    await expect.poll(() => created.length, AGENT_WAIT).toBe(1);
    await expect(panel.getByRole('tab')).toHaveCount(1);
    await expect(panel.locator('[role="status"][aria-busy="true"]')).toBeVisible();
    expect(chatView.requested).toHaveLength(1);

    await chatView.release();

    await expect(panel.getByTestId('agent-thread-composer')).toBeVisible(AGENT_WAIT);
  } finally {
    try {
      await agent.closeChats(created);
    } finally {
      agent.unregister();
    }
  }
});

test('a chat whose view code fails to load reaches the app error page, not an endless spinner', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `chat-view-preload-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Chat view preload\n' }]);
  const agent = registerEarlyStartAgent(workerServer);
  const { created } = threadFrames(page);
  await page.route(CHAT_VIEW_MODULE, (route) => route.abort('internetdisconnected'));
  try {
    await openDocWithOnlyAgent(page, documentPath, agent);

    await page.getByTestId('header-pane-button-agents').click();

    const failure = page.locator('[data-slot="app-error-boundary"]');
    await expect(failure).toContainText("Couldn't load part of the app", AGENT_WAIT);
    await expect(page.getByRole('button', { name: 'Reload' })).toBeVisible();
  } finally {
    try {
      await agent.closeChats(created);
    } finally {
      agent.unregister();
    }
  }
});
