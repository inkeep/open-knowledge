import { randomUUID } from 'node:crypto';
import type {
  ThreadClientFrame,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { Page } from '@playwright/test';
import type { AgentCatalog } from '@/lib/acp/catalog';
import { expect, NAMED_THREAD_SOCKET_URL, test, waitForActiveProviderSynced } from './_helpers';
import {
  type EarlyStartBinaryAgent,
  registerEarlyStartBinaryAgent,
} from './early-start-binary-agent.test-helper';

const AGENT_WAIT = { timeout: 30_000 };

test.skip(process.platform === 'win32', 'the binary fixture agent is a shell script');

function threadFrames(page: Page) {
  const sent: ThreadClientFrame[] = [];
  const created: Extract<ThreadServerFrame, { op: 'created' }>[] = [];
  page.on('websocket', (socket) => {
    if (!NAMED_THREAD_SOCKET_URL.test(socket.url())) return;
    socket.on('framesent', ({ payload }) => {
      if (typeof payload === 'string') sent.push(JSON.parse(payload) as ThreadClientFrame);
    });
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const frame = JSON.parse(payload) as ThreadServerFrame;
      if (frame.op === 'created') created.push(frame);
    });
  });
  return { sent, created, threadIds: () => created.map((frame) => frame.info.threadId) };
}

async function openAskAiWith(page: Page, documentPath: string, agent: EarlyStartBinaryAgent) {
  await page.addInitScript(
    ({ id, name }) => {
      localStorage.setItem(
        'ok-acp-registered-agents-v1',
        JSON.stringify({
          agents: [{ source: 'registry', id, name }],
          defaultKey: `registry:${id}`,
        }),
      );
    },
    { id: agent.agentId, name: agent.name },
  );
  await page.setViewportSize({ width: 1600, height: 900 });
  const catalog = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/v1/local/agents/catalog' && response.ok(),
  );
  await page.goto(`/#/${documentPath}.md`);
  const { agents } = (await (await catalog).json()) as AgentCatalog;
  expect(agents).toContainEqual(expect.objectContaining({ id: agent.agentId, source: 'registry' }));
  await waitForActiveProviderSynced(page);
  return page.getByTestId('ask-ai-composer-card').getByRole('textbox', { name: 'Ask AI' });
}

const eventNames = (agent: EarlyStartBinaryAgent) => agent.events().map(({ event }) => event);

test('focus on the Ask AI composer starts an installed registry binary agent early, and Send uses that agent', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `early-start-binary-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Early start binary fixture\n' }]);
  const agent = await registerEarlyStartBinaryAgent(workerServer, { installed: true });
  const frames = threadFrames(page);
  try {
    const composer = await openAskAiWith(page, documentPath, agent);
    expect(agent.events()).toEqual([]);

    await composer.click();
    await expect.poll(() => eventNames(agent), AGENT_WAIT).toEqual(['start', 'session']);
    const [early] = agent.events();
    expect(frames.sent.filter((frame) => frame.op === 'create')).toEqual([]);

    await composer.pressSequentially('Summarize this page');
    await page.keyboard.press('Enter');

    await expect(page.getByText('Answered', { exact: true })).toBeVisible(AGENT_WAIT);
    expect(eventNames(agent)).toEqual(['start', 'session', 'prompt']);
    expect(new Set(agent.events().map(({ pid }) => pid))).toEqual(new Set([early?.pid]));
    expect(frames.threadIds()).toEqual([early?.threadId]);
    expect(frames.created).toEqual([expect.objectContaining({ earlyStart: 'claimed' })]);
    expect(agent.archiveDownloads()).toBe(0);
  } finally {
    try {
      await agent.closeChats(frames.threadIds());
    } finally {
      await agent.unregister();
    }
  }
});

test('focus on the Ask AI composer starts no early agent for a registry binary agent that is not installed, and Send installs it', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `early-start-binary-missing-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Early start binary fixture\n' }]);
  const agent = await registerEarlyStartBinaryAgent(workerServer, { installed: false });
  const frames = threadFrames(page);
  try {
    const composer = await openAskAiWith(page, documentPath, agent);

    await composer.click();
    await expect
      .poll(() => frames.sent.filter((frame) => frame.op === 'intent'), AGENT_WAIT)
      .toEqual([expect.objectContaining({ agent: { source: 'registry', id: agent.agentId } })]);
    await composer.pressSequentially('Summarize this page');
    expect(agent.events()).toEqual([]);
    expect(agent.archiveDownloads()).toBe(0);
    await page.keyboard.press('Enter');

    await expect(page.getByText('Answered', { exact: true })).toBeVisible(AGENT_WAIT);
    expect(eventNames(agent)).toEqual(['start', 'session', 'prompt']);
    expect(frames.created).toHaveLength(1);
    expect(frames.created[0]).not.toHaveProperty('earlyStart');
    expect(agent.events()[0]?.threadId).toBe(frames.threadIds()[0]);
    expect(agent.archiveDownloads()).toBe(1);
  } finally {
    try {
      await agent.closeChats(frames.threadIds());
    } finally {
      await agent.unregister();
    }
  }
});
