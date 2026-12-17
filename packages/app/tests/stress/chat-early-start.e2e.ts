import { randomUUID } from 'node:crypto';
import type {
  ThreadClientFrame,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { Page, WebSocketRoute } from '@playwright/test';
import { expect, NAMED_THREAD_SOCKET_URL, test, waitForActiveProviderSynced } from './_helpers';
import { hideRegistryAgents } from './agent-thread-launch.test-helper';
import { type EarlyStartAgent, registerEarlyStartAgent } from './early-start-agent.test-helper';

const AGENT_WAIT = { timeout: 30_000 };
const HOME_CLICK_LEAD_MS = 60_000;

async function stopFixtureAgents(
  page: Page,
  agents: readonly EarlyStartAgent[],
  created: readonly string[],
): Promise<void> {
  try {
    for (const agent of agents) await agent.closeChats(created);
    await page.close();
    for (const agent of agents)
      await expect
        .poll(
          () =>
            agent.events().filter(({ event }) => event === 'exit').length -
            agent.events().filter(({ event }) => event === 'start').length,
          AGENT_WAIT,
        )
        .toBe(0);
  } finally {
    for (const agent of agents) agent.unregister();
  }
}

test.beforeEach(async ({ page }) => {
  await hideRegistryAgents(page);
});

function threadFrames(page: Page) {
  const sent: ThreadClientFrame[] = [];
  const created: string[] = [];
  const createdFrames: Extract<ThreadServerFrame, { op: 'created' }>[] = [];
  const rosterSizes: number[] = [];
  page.on('websocket', (socket) => {
    if (!NAMED_THREAD_SOCKET_URL.test(socket.url())) return;
    socket.on('framesent', ({ payload }) => {
      if (typeof payload === 'string') sent.push(JSON.parse(payload) as ThreadClientFrame);
    });
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const frame = JSON.parse(payload) as ThreadServerFrame;
      if (frame.op === 'created') {
        created.push(frame.info.threadId);
        createdFrames.push(frame);
      }
      if (frame.op === 'threads') rosterSizes.push(frame.threads.length);
    });
  });
  return { sent, created, createdFrames, rosterSizes };
}

function chatOpenBreadcrumbs(page: Page): Array<Record<string, unknown>> {
  const opens: Array<Record<string, unknown>> = [];
  page.on('console', (message) => {
    const text = message.text();
    if (message.type() === 'info' && text.startsWith('{"event":"ok-agent-chat-open"'))
      opens.push(JSON.parse(text) as Record<string, unknown>);
  });
  return opens;
}

async function useOnlyAgent(page: Page, agent: { agentId: string; name: string }) {
  await page.addInitScript(
    ({ id, name }) => {
      localStorage.setItem(
        'ok-acp-registered-agents-v1',
        JSON.stringify({
          agents: [{ source: 'custom', id, name }],
          defaultKey: `custom:${id}`,
        }),
      );
    },
    { id: agent.agentId, name: agent.name },
  );
}

async function closeKeepingHistory(port: number, threadId: string): Promise<void> {
  const controller = new WebSocket(`ws://127.0.0.1:${port}/collab/thread`);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the chat was not saved in time')), 20_000);
      controller.addEventListener('open', () => {
        controller.send(JSON.stringify({ op: 'close', threadId }));
      });
      controller.addEventListener('message', ({ data }) => {
        const frame = JSON.parse(String(data)) as ThreadServerFrame;
        if (
          frame.op === 'threads' &&
          frame.threads.some((info) => info.threadId === threadId && info.archived === true)
        ) {
          clearTimeout(timer);
          resolve();
        }
      });
      controller.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('the close socket failed'));
      });
    });
  } finally {
    controller.close();
  }
}

test('focus on the Ask AI composer starts the default agent, and Send uses that agent', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `early-start-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Early start fixture\n' }]);
  const agent = registerEarlyStartAgent(workerServer);
  const frames = threadFrames(page);
  const opens = chatOpenBreadcrumbs(page);
  try {
    await useOnlyAgent(page, agent);
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    expect(agent.events()).toEqual([]);

    const composer = page
      .getByTestId('ask-ai-composer-card')
      .getByRole('textbox', { name: 'Ask AI' });
    await composer.click();
    await expect(composer).toBeFocused();

    await expect
      .poll(() => agent.events().map(({ event }) => event), AGENT_WAIT)
      .toEqual(['start', 'session']);
    const [early] = agent.events();
    expect(frames.sent.filter((frame) => frame.op === 'create')).toEqual([]);
    expect(frames.rosterSizes.length).toBeGreaterThan(0);
    expect(frames.rosterSizes.filter((size) => size > 0)).toEqual([]);

    await composer.pressSequentially('Summarize this page');
    await page.keyboard.press('Enter');

    await expect
      .poll(() => agent.events().map(({ event }) => event), AGENT_WAIT)
      .toEqual(['start', 'session', 'prompt']);
    await expect.poll(() => frames.created, AGENT_WAIT).toEqual([early?.threadId]);
    expect(new Set(agent.events().map(({ pid }) => pid))).toEqual(new Set([early?.pid]));
    await expect(page.locator(`[role="tab"][data-tab-id="${early?.threadId}"]`)).toHaveCount(1);
    expect(frames.createdFrames).toEqual([expect.objectContaining({ earlyStart: 'claimed' })]);
    await expect
      .poll(() => opens, AGENT_WAIT)
      .toEqual([
        expect.objectContaining({
          threadId: early?.threadId,
          entryPoint: 'composer',
          earlyStart: 'claimed',
          msFromClickToRequest: expect.any(Number),
          msFromClickToPaint: expect.any(Number),
          msFromClickToSettled: expect.any(Number),
        }),
      ]);
  } finally {
    try {
      await agent.closeChats(frames.created);
    } finally {
      agent.unregister();
    }
  }
});

test('focus on the new tab composer starts the default agent, and Send uses that agent', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `early-start-new-tab-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Early start new tab fixture\n' }]);
  const agent = registerEarlyStartAgent(workerServer);
  const frames = threadFrames(page);
  const opens = chatOpenBreadcrumbs(page);
  try {
    await useOnlyAgent(page, agent);
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    await page.getByRole('main').getByTestId('editor-new-tab-button').click();
    const composer = page
      .getByTestId('create-prompt-card')
      .getByRole('textbox', { name: 'Ask an agent' });
    await expect(composer).toBeVisible();
    expect(agent.events()).toEqual([]);

    await composer.click();
    await expect(composer).toBeFocused();

    await expect
      .poll(() => agent.events().map(({ event }) => event), AGENT_WAIT)
      .toEqual(['start', 'session']);
    const [early] = agent.events();
    expect(frames.sent.filter((frame) => frame.op === 'create')).toEqual([]);

    await composer.pressSequentially('Summarize this page');
    await page.keyboard.press('Enter');

    await expect
      .poll(() => agent.events().map(({ event }) => event), AGENT_WAIT)
      .toEqual(['start', 'session', 'prompt']);
    await expect.poll(() => frames.created, AGENT_WAIT).toEqual([early?.threadId]);
    expect(new Set(agent.events().map(({ pid }) => pid))).toEqual(new Set([early?.pid]));
    expect(frames.createdFrames).toEqual([expect.objectContaining({ earlyStart: 'claimed' })]);
    await expect
      .poll(() => opens, AGENT_WAIT)
      .toEqual([
        expect.objectContaining({
          threadId: early?.threadId,
          entryPoint: 'empty-state',
          earlyStart: 'claimed',
          msFromClickToRequest: expect.any(Number),
          msFromClickToSettled: expect.any(Number),
        }),
      ]);
  } finally {
    try {
      await agent.closeChats(frames.created);
    } finally {
      agent.unregister();
    }
  }
});

test('a Home ask starts its agent while the brain loads, and the arrival claims that agent', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `early-start-home-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Early start Home fixture\n' }]);
  const agent = registerEarlyStartAgent(workerServer, { initializeMs: 300, sessionMs: 1_500 });
  const frames = threadFrames(page);
  const opens = chatOpenBreadcrumbs(page);
  try {
    await useOnlyAgent(page, agent);
    await page.addInitScript(
      ({ agentId, name, leadMs }) => {
        if (sessionStorage.getItem('early-start-home-asked') === '1') return;
        sessionStorage.setItem('early-start-home-asked', '1');
        sessionStorage.setItem(
          'ok-home-ask-v1',
          JSON.stringify({
            id: 'early-start-home-ask',
            brainPath: '/',
            prompt: 'Summarize this brain',
            agent: `in-app-thread:custom:${agentId}`,
            agentName: name,
            fileCount: 0,
            askedAt: performance.timeOrigin + performance.now() - leadMs,
          }),
        );
      },
      { agentId: agent.agentId, name: agent.name, leadMs: HOME_CLICK_LEAD_MS },
    );
    const listHolds: boolean[] = [];
    await page.route(
      (url) => /^\/v1\/brains\/[^/]+\/files$/.test(url.pathname),
      async (route) => {
        listHolds.push(
          await expect
            .poll(() => frames.sent.some((frame) => frame.op === 'intent'), AGENT_WAIT)
            .toBe(true)
            .then(
              () => true,
              () => false,
            ),
        );
        await route.continue();
      },
    );
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto('/#ask');

    await expect.poll(() => eventsOf(agent, 'prompt').length, AGENT_WAIT).toBe(1);
    expect(listHolds.length).toBeGreaterThan(0);
    expect(listHolds.every((intentFirst) => intentFirst)).toBe(true);
    const intent = frames.sent.findIndex((frame) => frame.op === 'intent');
    const create = frames.sent.findIndex((frame) => frame.op === 'create');
    expect(intent).toBeGreaterThanOrEqual(0);
    expect(intent).toBeLessThan(create);
    const [early] = agent.events();
    await expect.poll(() => frames.created, AGENT_WAIT).toEqual([early?.threadId]);
    expect(new Set(agent.events().map(({ pid }) => pid))).toEqual(new Set([early?.pid]));
    expect(frames.createdFrames).toEqual([expect.objectContaining({ earlyStart: 'claimed' })]);
    await expect
      .poll(() => opens, AGENT_WAIT)
      .toEqual([
        expect.objectContaining({
          threadId: early?.threadId,
          entryPoint: 'home',
          earlyStart: 'claimed',
          msFromClickToRequest: expect.any(Number),
          msFromClickToSettled: expect.any(Number),
        }),
      ]);
    expect(opens[0]?.msFromClickToRequest).toBeGreaterThanOrEqual(HOME_CLICK_LEAD_MS);
  } finally {
    await stopFixtureAgents(page, [agent], frames.created);
  }
});

test('a new chat with no early start, a click on it once saved, and its first message each report an open', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `chat-reopen-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Reopen fixture\n' }]);
  const agent = registerEarlyStartAgent(workerServer, { resumable: true });
  const frames = threadFrames(page);
  const opens = chatOpenBreadcrumbs(page);
  try {
    await useOnlyAgent(page, agent);
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);

    await page.getByTestId('header-pane-button-agents').click();
    await expect.poll(() => frames.created, AGENT_WAIT).toHaveLength(1);
    const [threadId] = frames.created;
    expect(frames.createdFrames[0]).not.toHaveProperty('earlyStart');
    await expect
      .poll(() => opens, AGENT_WAIT)
      .toEqual([
        expect.objectContaining({
          threadId,
          entryPoint: 'seed',
          earlyStart: null,
          status: 'ready',
        }),
      ]);
    if (threadId === undefined) throw new Error('the Agents pane opened no chat');

    const panel = page.locator('[data-agents-panel-mount]');
    const composer = panel.getByTestId('agent-thread-composer');
    await composer.fill('Start the chat');
    await composer.press('Enter');
    await expect(panel.getByText('Answered', { exact: true })).toBeVisible(AGENT_WAIT);
    await closeKeepingHistory(workerServer.port, threadId);
    await expect(panel.getByRole('tab')).toHaveCount(0);
    await panel.getByRole('button', { name: 'Chat history' }).click();
    await page.getByTestId(`agent-thread-history-open-${threadId}`).click();
    await expect
      .poll(() => opens.slice(1), AGENT_WAIT)
      .toEqual([
        expect.objectContaining({
          threadId,
          entryPoint: 'saved-chat',
          earlyStart: null,
          msFromClickToPaint: expect.any(Number),
          msFromClickToSettled: expect.any(Number),
        }),
      ]);

    await composer.fill('Continue the saved chat');
    await composer.press('Enter');
    await expect
      .poll(() => frames.sent.find((frame) => frame.op === 'resume'), AGENT_WAIT)
      .toMatchObject({
        threadId,
        clickLead: { msToCreateCall: expect.any(Number), msToCreateFrame: expect.any(Number) },
      });
    await expect
      .poll(() => opens.slice(2), AGENT_WAIT)
      .toEqual([
        expect.objectContaining({
          threadId,
          entryPoint: 'resume',
          msFromClickToRequest: expect.any(Number),
          msFromClickToSettled: expect.any(Number),
        }),
      ]);
  } finally {
    try {
      await agent.closeChats(frames.created);
    } finally {
      agent.unregister();
    }
  }
});

const failedResumes = [
  { name: 'the agent cannot load its session', cause: 'failed-load' },
  { name: 'the agent no longer offers to resume', cause: 'dropped-capability' },
] as const;

for (const failure of failedResumes) {
  test(`a message sent to a saved chat stays in its transcript when ${failure.name}`, async ({
    page,
    api,
    workerServer,
  }) => {
    const documentPath = `chat-resume-failed-${randomUUID()}`;
    await api.seedDocs([{ name: documentPath, markdown: '# Resume fixture\n' }]);
    const agent = registerEarlyStartAgent(workerServer, {
      resumable: true,
      failedLoads: failure.cause === 'failed-load',
    });
    const frames = threadFrames(page);
    try {
      await useOnlyAgent(page, agent);
      await page.setViewportSize({ width: 1600, height: 900 });
      await page.goto(`/#/${documentPath}.md`);
      await waitForActiveProviderSynced(page);

      await page.getByTestId('header-pane-button-agents').click();
      await expect.poll(() => frames.created, AGENT_WAIT).toHaveLength(1);
      const [threadId] = frames.created;
      if (threadId === undefined) throw new Error('the Agents pane opened no chat');
      const panel = page.locator('[data-agents-panel-mount]');
      const composer = panel.getByTestId('agent-thread-composer');
      await composer.fill('Start the chat');
      await composer.press('Enter');
      await expect(panel.getByText('Answered', { exact: true })).toBeVisible(AGENT_WAIT);
      await closeKeepingHistory(workerServer.port, threadId);
      if (failure.cause === 'dropped-capability') agent.dropResumeCapability();
      await expect(panel.getByRole('tab')).toHaveCount(0);
      const openSaved = async () => {
        await panel.getByRole('button', { name: 'Chat history' }).click();
        await page.getByTestId(`agent-thread-history-open-${threadId}`).click();
      };
      await openSaved();

      await composer.fill('Continue the saved chat');
      await composer.press('Enter');

      const sent = panel
        .getByTestId('agent-thread-user-message')
        .filter({ hasText: 'Continue the saved chat' });
      await expect(panel.getByTestId('agent-thread-resume-failed')).toBeVisible(AGENT_WAIT);
      await expect(sent).toBeVisible();
      expect(eventsOf(agent, 'prompt')).toHaveLength(1);

      await page.reload();
      await waitForActiveProviderSynced(page);
      if (!(await panel.isVisible())) await page.getByTestId('header-pane-button-agents').click();
      await openSaved();
      await expect(sent).toBeVisible(AGENT_WAIT);
    } finally {
      try {
        await agent.closeChats(frames.created);
      } finally {
        agent.unregister();
      }
    }
  });
}

async function openWithAgents(
  page: Page,
  documentPath: string,
  agents: readonly EarlyStartAgent[],
) {
  await page.addInitScript(
    ({ registered }) => {
      if (sessionStorage.getItem('early-start-seeded') === '1') return;
      sessionStorage.setItem('early-start-seeded', '1');
      localStorage.setItem(
        'ok-acp-registered-agents-v1',
        JSON.stringify({
          agents: registered.map(({ id, name }) => ({ source: 'custom', id, name })),
          defaultKey: `custom:${registered[0]?.id}`,
        }),
      );
    },
    { registered: agents.map(({ agentId, name }) => ({ id: agentId, name })) },
  );
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const composer = page
    .getByTestId('ask-ai-composer-card')
    .getByRole('textbox', { name: 'Ask AI' });
  return composer;
}

function eventsOf(agent: EarlyStartAgent, event: string) {
  return agent.events().filter((entry) => entry.event === event);
}

async function earlyAgentStarted(agent: EarlyStartAgent, count = 1) {
  await expect.poll(() => eventsOf(agent, 'session').length, AGENT_WAIT).toBe(count);
  const session = eventsOf(agent, 'session').at(-1);
  if (session === undefined) throw new Error('no early session');
  return session;
}

test('an agent change after focus stops the first early agent, and Send uses the early start of the new agent', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `early-start-switch-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Early start fixture\n' }]);
  const first = registerEarlyStartAgent(workerServer);
  const second = registerEarlyStartAgent(workerServer);
  const frames = threadFrames(page);
  try {
    const composer = await openWithAgents(page, documentPath, [first, second]);
    await composer.click();
    const replaced = await earlyAgentStarted(first);

    await page.getByTestId('ask-ai-agent-trigger').click();
    await page.getByTestId(`ask-ai-agent-option-thread-custom:${second.agentId}`).click();
    const early = await earlyAgentStarted(second);
    await expect.poll(() => eventsOf(first, 'exit').length, AGENT_WAIT).toBe(1);
    expect(eventsOf(first, 'exit')[0]?.pid).toBe(replaced.pid);

    await composer.click();
    await composer.pressSequentially('For the second agent');
    await page.keyboard.press('Enter');

    await expect.poll(() => eventsOf(second, 'prompt').length, AGENT_WAIT).toBe(1);
    await expect.poll(() => frames.created, AGENT_WAIT).toEqual([early.threadId]);
    expect(new Set(second.events().map(({ pid }) => pid))).toEqual(new Set([early.pid]));
    expect(eventsOf(first, 'start')).toHaveLength(1);
  } finally {
    try {
      await second.closeChats(frames.created);
    } finally {
      first.unregister();
      second.unregister();
    }
  }
});

test('a dropped connection between focus and Send still leaves an early agent for Send to claim', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `early-start-reconnect-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Early start fixture\n' }]);
  const agent = registerEarlyStartAgent(workerServer);
  const frames = threadFrames(page);
  const routes: WebSocketRoute[] = [];
  await page.routeWebSocket(NAMED_THREAD_SOCKET_URL, (route) => {
    routes.push(route);
    route.connectToServer();
  });
  try {
    const composer = await openWithAgents(page, documentPath, [agent]);
    await composer.click();
    const lost = await earlyAgentStarted(agent);

    const socketsBefore = routes.length;
    await routes.at(-1)?.close();
    await expect.poll(() => routes.length, AGENT_WAIT).toBeGreaterThan(socketsBefore);
    const early = await earlyAgentStarted(agent, 2);
    await expect
      .poll(() => eventsOf(agent, 'exit').map(({ pid }) => pid), AGENT_WAIT)
      .toEqual([lost.pid]);

    await composer.pressSequentially('After the reconnect');
    await page.keyboard.press('Enter');

    await expect.poll(() => eventsOf(agent, 'prompt').length, AGENT_WAIT).toBe(1);
    await expect.poll(() => frames.created, AGENT_WAIT).toEqual([early.threadId]);
    expect(eventsOf(agent, 'prompt')[0]?.pid).toBe(early.pid);
    expect(eventsOf(agent, 'start')).toHaveLength(2);
  } finally {
    try {
      await agent.closeChats(frames.created);
    } finally {
      agent.unregister();
    }
  }
});

test('a reconnect after the early start lifetime starts no new early agent until the next focus', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `early-start-expired-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Early start fixture\n' }]);
  const agent = registerEarlyStartAgent(workerServer);
  const frames = threadFrames(page);
  const routes: WebSocketRoute[] = [];
  await page.routeWebSocket(NAMED_THREAD_SOCKET_URL, (route) => {
    routes.push(route);
    route.connectToServer();
  });
  await page.clock.install();
  try {
    const composer = await openWithAgents(page, documentPath, [agent]);
    await composer.click();
    const lost = await earlyAgentStarted(agent);
    const intents = () => frames.sent.filter((frame) => frame.op === 'intent').length;
    expect(intents()).toBe(1);

    await page.clock.fastForward('05:01');
    const rostersBefore = frames.rosterSizes.length;
    const socketsBefore = routes.length;
    await routes.at(-1)?.close();
    await expect.poll(() => routes.length, AGENT_WAIT).toBeGreaterThan(socketsBefore);
    await expect.poll(() => frames.rosterSizes.length, AGENT_WAIT).toBeGreaterThan(rostersBefore);
    await expect
      .poll(() => eventsOf(agent, 'exit').map(({ pid }) => pid), AGENT_WAIT)
      .toEqual([lost.pid]);
    const beforeFocus = frames.sent.length;
    await composer.blur();
    await composer.click();
    const refocused = await earlyAgentStarted(agent, 2);

    const intentsIn = (sent: readonly ThreadClientFrame[]) =>
      sent.filter((frame) => frame.op === 'intent').length;
    expect(intentsIn(frames.sent.slice(0, beforeFocus))).toBe(1);
    expect(intentsIn(frames.sent.slice(beforeFocus))).toBe(1);
    expect(refocused.pid).not.toBe(lost.pid);
  } finally {
    agent.unregister();
  }
});

test('picking a handoff agent after the early start lifetime still stops the early agent', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `early-start-handoff-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Early start fixture\n' }]);
  const agent = registerEarlyStartAgent(workerServer);
  const frames = threadFrames(page);
  await page.route('**/v1/local/agents/installed', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ cursor: true }),
    }),
  );
  await page.clock.install();
  try {
    const composer = await openWithAgents(page, documentPath, [agent]);
    await composer.click();
    const early = await earlyAgentStarted(agent);

    await page.clock.fastForward('06:00');
    await page.getByTestId('ask-ai-agent-trigger').click();
    await page.getByTestId('ask-ai-agent-option-cursor').click();

    await expect
      .poll(() => frames.sent.filter((frame) => frame.op === 'intent_withdraw').length, AGENT_WAIT)
      .toBe(1);
    await expect
      .poll(() => eventsOf(agent, 'exit').map(({ pid }) => pid), AGENT_WAIT)
      .toEqual([early.pid]);
  } finally {
    agent.unregister();
  }
});

test('a press on an agent row starts that agent, and the new chat claims it', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `early-start-picker-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Early start picker fixture\n' }]);
  const first = registerEarlyStartAgent(workerServer);
  const second = registerEarlyStartAgent(workerServer, { initializeMs: 300, sessionMs: 1_500 });
  const frames = threadFrames(page);
  const opens = chatOpenBreadcrumbs(page);
  try {
    await openWithAgents(page, documentPath, [first, second]);
    await page.getByTestId('header-pane-button-agents').click();
    await expect.poll(() => frames.created, AGENT_WAIT).toHaveLength(1);
    const panel = page.locator('[data-agents-panel-mount]');
    await panel.getByTestId('agent-thread-settings').filter({ visible: true }).click();
    await page.getByTestId('agent-thread-agent-picker').click();
    const row = page.getByTestId(`agent-thread-agent-option-${second.agentId}`);
    await row.hover();

    await page.mouse.down();
    const early = await earlyAgentStarted(second);
    expect(frames.sent.filter((frame) => frame.op === 'create')).toHaveLength(1);
    await page.mouse.up();

    await expect.poll(() => frames.created, AGENT_WAIT).toHaveLength(2);
    expect(frames.created[1]).toBe(early.threadId);
    expect(frames.createdFrames[1]).toMatchObject({ earlyStart: 'claimed' });
    expect(eventsOf(second, 'start')).toHaveLength(1);
    await expect
      .poll(() => opens.find((open) => open.threadId === early.threadId), AGENT_WAIT)
      .toMatchObject({ entryPoint: 'thread-view', earlyStart: 'claimed' });
  } finally {
    await stopFixtureAgents(page, [first, second], frames.created);
  }
});
