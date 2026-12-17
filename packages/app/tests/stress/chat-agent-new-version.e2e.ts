import { randomUUID } from 'node:crypto';
import type { ThreadServerFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { Page } from '@playwright/test';
import type { AgentCatalog } from '@/lib/acp/catalog';
import { expect, NAMED_THREAD_SOCKET_URL, test, waitForActiveProviderSynced } from './_helpers';
import { type PublishedAgentVersion, publishAgentVersion } from './agent-new-version.test-helper';
import {
  type EarlyStartBinaryAgent,
  registerEarlyStartBinaryAgent,
} from './early-start-binary-agent.test-helper';

const AGENT_WAIT = { timeout: 30_000 };
const INSTALL_WAIT = { timeout: 60_000 };

test.skip(process.platform === 'win32', 'the binary fixture agent is a shell script');

function createdThreadIds(page: Page): () => string[] {
  const created: string[] = [];
  page.on('websocket', (socket) => {
    if (!NAMED_THREAD_SOCKET_URL.test(socket.url())) return;
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const frame = JSON.parse(payload) as ThreadServerFrame;
      if (frame.op === 'created') created.push(frame.info.threadId);
    });
  });
  return () => [...created];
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
  await waitForActiveProviderSynced(page);
  return {
    agents,
    composer: page.getByTestId('ask-ai-composer-card').getByRole('textbox', { name: 'Ask AI' }),
  };
}

test('a catalog that shows a new version of a registry binary agent in use installs it before the next Send', async ({
  page,
  api,
  workerServer,
}) => {
  const firstDoc = `agent-new-version-${randomUUID()}`;
  const nextDoc = `agent-new-version-next-${randomUUID()}`;
  await api.seedDocs([
    { name: firstDoc, markdown: '# New agent version fixture\n' },
    { name: nextDoc, markdown: '# New agent version fixture, next chat\n' },
  ]);
  const agent = await registerEarlyStartBinaryAgent(workerServer, { installed: false });
  const threadIds = createdThreadIds(page);
  let nextVersion: PublishedAgentVersion | undefined;
  try {
    const first = await openAskAiWith(page, firstDoc, agent);
    expect(first.agents).toContainEqual(
      expect.objectContaining({ id: agent.agentId, source: 'registry' }),
    );
    await first.composer.click();
    await first.composer.pressSequentially('Summarize this page');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Answered', { exact: true })).toBeVisible(AGENT_WAIT);
    expect(agent.archiveDownloads()).toBe(1);

    nextVersion = await publishAgentVersion(workerServer.contentDir, agent.agentId, {
      from: '1.0.0',
      to: '1.1.0',
    });
    await page.goto('about:blank');
    const next = await openAskAiWith(page, nextDoc, agent);
    expect(next.agents).toContainEqual(
      expect.objectContaining({ id: agent.agentId, version: '1.1.0' }),
    );
    await expect.poll(() => nextVersion?.installed(), INSTALL_WAIT).toBe(true);
    expect(nextVersion.archiveDownloads()).toBe(1);
    expect(nextVersion.events()).toEqual([]);

    await next.composer.click();
    await next.composer.pressSequentially('Summarize this page too');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Answered', { exact: true })).toHaveCount(2, AGENT_WAIT);
    expect(nextVersion.events()).toContain('prompt');
    expect(agent.events().filter(({ event }) => event === 'prompt')).toHaveLength(1);
    expect(nextVersion.archiveDownloads()).toBe(1);
    expect(agent.archiveDownloads()).toBe(1);
  } finally {
    try {
      await agent.closeChats(threadIds());
    } finally {
      try {
        await nextVersion?.close();
      } finally {
        await agent.unregister();
      }
    }
  }
});
