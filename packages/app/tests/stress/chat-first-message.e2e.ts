import { randomUUID } from 'node:crypto';
import type {
  ThreadClientFrame,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { Locator, Page } from '@playwright/test';
import { E2E_PAGE_MODULES_SOURCE } from '../../src/build/prebuilt-dev-contract.ts';
import type * as PageModules from '../../src/test-utils/e2e-page-modules.ts';
import {
  type ApiHelpers,
  expect,
  NAMED_THREAD_SOCKET_URL,
  servedModuleUrl,
  test,
  type WorkerServer,
  waitForActiveProviderSynced,
} from './_helpers';
import { hideRegistryAgents } from './agent-thread-launch.test-helper';
import { type EarlyStartAgent, registerEarlyStartAgent } from './early-start-agent.test-helper';

const AGENT_WAIT = { timeout: 30_000 };

test.beforeEach(async ({ page }) => {
  await hideRegistryAgents(page);
});

function createdChats(page: Page) {
  const created: Array<Extract<ThreadServerFrame, { op: 'created' }>> = [];
  page.on('websocket', (socket) => {
    if (!NAMED_THREAD_SOCKET_URL.test(socket.url())) return;
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const frame = JSON.parse(payload) as ThreadServerFrame;
      if (frame.op === 'created') created.push(frame);
    });
  });
  return created;
}

async function withoutEarlyStart(page: Page): Promise<void> {
  await page.routeWebSocket(NAMED_THREAD_SOCKET_URL, (route) => {
    const server = route.connectToServer();
    route.onMessage((message) => {
      if (typeof message === 'string' && (JSON.parse(message) as ThreadClientFrame).op === 'intent')
        return;
      server.send(message);
    });
  });
}

async function openAskAi(page: Page, documentPath: string, agent: EarlyStartAgent) {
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
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  return page.getByTestId('ask-ai-composer-card').getByRole('textbox', { name: 'Ask AI' });
}

async function askFirstMessage(page: Page, composer: Locator): Promise<void> {
  await composer.pressSequentially('Summarize this page');
  await expect(page.getByTestId('ask-ai-send')).toBeEnabled(AGENT_WAIT);
  await page.keyboard.press('Enter');
}

function eventsOf(agent: EarlyStartAgent, event: string) {
  return agent.events().filter((entry) => entry.event === event);
}

const starts = [
  { name: 'a cold start', earlyStart: null, failedSessions: 0 },
  { name: 'a claimed early start', earlyStart: 'claimed', failedSessions: 0 },
  { name: 'a missed early start', earlyStart: 'missed', failedSessions: 1 },
] as const;

for (const start of starts) {
  test(`the first message stays on screen while the agent starts, in ${start.name}`, async ({
    page,
    api,
    workerServer,
  }) => {
    const documentPath = `first-message-${randomUUID()}`;
    await api.seedDocs([{ name: documentPath, markdown: '# First message fixture\n' }]);
    const agent = registerEarlyStartAgent(workerServer, {
      holdSessions: true,
      failedSessions: start.failedSessions,
    });
    const created = createdChats(page);
    try {
      if (start.earlyStart === null) await withoutEarlyStart(page);
      const composer = await openAskAi(page, documentPath, agent);
      await composer.click();
      if (start.earlyStart === 'claimed') {
        await expect.poll(() => eventsOf(agent, 'start').length, AGENT_WAIT).toBe(1);
      }
      if (start.earlyStart === 'missed') {
        await expect.poll(() => eventsOf(agent, 'exit').length, AGENT_WAIT).toBe(1);
      }

      await askFirstMessage(page, composer);
      await expect.poll(() => created.length, AGENT_WAIT).toBe(1);
      expect(created[0]?.earlyStart).toBe(start.earlyStart ?? undefined);

      const chat = page.locator(`[data-agent-thread-root]`);
      const bubble = chat
        .getByTestId('agent-thread-user-message')
        .filter({ hasText: 'Summarize this page' });
      await expect(bubble).toBeVisible(AGENT_WAIT);
      expect(eventsOf(agent, 'session')).toEqual([]);
      expect(eventsOf(agent, 'prompt')).toEqual([]);

      agent.releaseSessions();
      await expect(chat.getByText('Answered', { exact: true })).toBeVisible(AGENT_WAIT);
      expect(eventsOf(agent, 'prompt')).toHaveLength(1);
      await expect(chat.getByTestId('agent-thread-user-message')).toHaveCount(1);
      await expect(bubble).toBeVisible();
      await expect(chat.getByTestId('agent-thread-unsent-first-message')).toHaveCount(0);
    } finally {
      try {
        await agent.closeChats(created.map((frame) => frame.info.threadId));
      } finally {
        agent.unregister();
      }
    }
  });
}

async function withUnsentFirstMessage(
  { page, api, workerServer }: { page: Page; api: ApiHelpers; workerServer: WorkerServer },
  sessionFailure: 'error' | 'auth',
  check: (opened: { chat: Locator; unsent: Locator; agent: EarlyStartAgent }) => Promise<void>,
): Promise<void> {
  const documentPath = `first-message-failed-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# First message fixture\n' }]);
  const agent = registerEarlyStartAgent(workerServer, { failedSessions: 1, sessionFailure });
  const created = createdChats(page);
  try {
    await withoutEarlyStart(page);
    const composer = await openAskAi(page, documentPath, agent);
    await composer.click();
    await askFirstMessage(page, composer);
    await expect.poll(() => created.length, AGENT_WAIT).toBe(1);
    const chat = page.locator('[data-agent-thread-root]');
    const unsent = chat.getByTestId('agent-thread-unsent-first-message');
    await expect(unsent).toContainText("Your message wasn't sent.", AGENT_WAIT);
    await check({ chat, unsent, agent });
  } finally {
    try {
      await agent.closeChats(created.map((frame) => frame.info.threadId));
    } finally {
      agent.unregister();
    }
  }
}

test('a start that fails before ready offers the first message again, and Send it sends it once', async ({
  page,
  api,
  workerServer,
}) => {
  await withUnsentFirstMessage(
    { page, api, workerServer },
    'error',
    async ({ chat, unsent, agent }) => {
      await expect(unsent).toContainText('Summarize this page');
      await expect(chat.getByTestId('agent-thread-user-message')).toHaveCount(0);
      expect(eventsOf(agent, 'prompt')).toEqual([]);

      await chat.getByTestId('agent-thread-retry').click();
      const sendIt = chat.getByRole('button', { name: 'Send it' });
      await expect(sendIt).toBeVisible(AGENT_WAIT);
      expect(eventsOf(agent, 'prompt')).toEqual([]);

      await sendIt.click();
      await expect(chat.getByText('Answered', { exact: true })).toBeVisible(AGENT_WAIT);
      expect(eventsOf(agent, 'prompt')).toHaveLength(1);
      await expect(chat.getByTestId('agent-thread-user-message')).toHaveCount(1);
      await expect(chat.getByTestId('agent-thread-user-message')).toContainText(
        'Summarize this page',
      );
      await expect(unsent).toHaveCount(0);
    },
  );
});

test('the not-sent bar follows a language change while nothing else about it changes', async ({
  page,
  api,
  workerServer,
}) => {
  await withUnsentFirstMessage({ page, api, workerServer }, 'error', async ({ unsent }) => {
    await page.evaluate(async (moduleUrl) => {
      const { dynamicActivate }: typeof PageModules = await import(moduleUrl);
      await dynamicActivate('fr');
    }, servedModuleUrl(E2E_PAGE_MODULES_SOURCE));

    await expect(unsent).toContainText('Votre message n’a pas été envoyé.');
    await expect(page.getByTestId('agent-thread-unsent-first-message-status')).toContainText(
      'Votre message n’a pas été envoyé.',
    );
    await expect(unsent).toContainText('Summarize this page');
  });
});

test('a start that stops at auth_required before ready shows the first message as not sent', async ({
  page,
  api,
  workerServer,
}) => {
  await withUnsentFirstMessage(
    { page, api, workerServer },
    'auth',
    async ({ chat, unsent, agent }) => {
      await expect(unsent).toContainText('Summarize this page');
      await expect(chat.getByTestId('agent-thread-user-message')).toHaveCount(0);
      expect(eventsOf(agent, 'prompt')).toEqual([]);
    },
  );
});

test('after a failed start, another message from the composer does not count as the first one', async ({
  page,
  api,
  workerServer,
}) => {
  await withUnsentFirstMessage(
    { page, api, workerServer },
    'error',
    async ({ chat, unsent, agent }) => {
      await chat.getByTestId('agent-thread-retry').click();
      await expect(chat.getByRole('button', { name: 'Send it' })).toBeVisible(AGENT_WAIT);

      const threadComposer = chat.getByTestId('agent-thread-composer');
      await threadComposer.fill('List the headings');
      await threadComposer.press('Enter');

      await expect(chat.getByText('Answered', { exact: true })).toBeVisible(AGENT_WAIT);
      expect(eventsOf(agent, 'prompt')).toHaveLength(1);
      await expect(chat.getByTestId('agent-thread-user-message')).toHaveCount(1);
      await expect(chat.getByTestId('agent-thread-user-message')).toContainText(
        'List the headings',
      );
      await expect(unsent).toContainText('Summarize this page');
      await expect(chat.getByRole('button', { name: 'Send it' })).toBeVisible();
    },
  );
});
