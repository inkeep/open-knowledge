import { randomUUID } from 'node:crypto';
import type {
  ThreadClientFrame,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { expect, NAMED_THREAD_SOCKET_URL, test, waitForActiveProviderSynced } from './_helpers';
import {
  hideRegistryAgents,
  launchOutcomes as readLaunchOutcomes,
  sendAgentThreadLaunches,
} from './agent-thread-launch.test-helper';
import { startHiddenChatAgent } from './hidden-chat-transport.test-helper';

const LAUNCH_SETTLE_MS = 75_000;
const HOST_ANSWER_MS = 15_000;

test.beforeEach(async ({ page }) => {
  await hideRegistryAgents(page);
});

test('a new chat whose socket drops before the answer becomes one chat, and its sender hears that it started', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `socket-drop-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Socket drop fixture\n' }]);
  const fixture = await startHiddenChatAgent(workerServer);
  const answeredChats: string[] = [];
  let socketsOpened = 0;
  let forwardsCreates = true;
  const unansweredCreates = new Set<string>();
  try {
    await page.addInitScript((id) => {
      localStorage.setItem(
        'ok-acp-registered-agents-v1',
        JSON.stringify({
          agents: [{ source: 'custom', id, name: 'Hidden activity fixture' }],
          defaultKey: `custom:${id}`,
        }),
      );
    }, fixture.agentId);
    await page.routeWebSocket(NAMED_THREAD_SOCKET_URL, (browserSide) => {
      socketsOpened += 1;
      const host = browserSide.connectToServer();
      browserSide.onMessage((message) => {
        const frame =
          typeof message === 'string' ? (JSON.parse(message) as ThreadClientFrame) : null;
        if (frame?.op === 'create') {
          if (!forwardsCreates) return;
          unansweredCreates.add(frame.reqId);
        }
        host.send(message);
      });
      host.onMessage((message) => {
        const frame =
          typeof message === 'string' ? (JSON.parse(message) as ThreadServerFrame) : null;
        if ((frame?.op === 'created' || frame?.op === 'error') && frame.reqId !== undefined) {
          unansweredCreates.delete(frame.reqId);
        }
        if (frame?.op !== 'created') {
          browserSide.send(message);
          return;
        }
        answeredChats.push(frame.info.threadId);
        if (answeredChats.length === 1) void browserSide.close();
        else browserSide.send(message);
      });
    });
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    const tabs = page.locator('[data-agents-panel-mount] [role="tab"][data-tab-id]');
    await expect(page.locator(`[role="tab"][data-tab-id="${fixture.threadId}"]`)).toHaveCount(1);

    await sendAgentThreadLaunches(page, [
      { sender: 'new chat', agentId: fixture.agentId, documentPath },
    ]);

    const launchOutcomes = () => readLaunchOutcomes(page);
    await expect
      .poll(async () => (await launchOutcomes()).length, { timeout: LAUNCH_SETTLE_MS })
      .toBeGreaterThan(0);
    expect(await launchOutcomes()).toEqual(['new chat: true']);
    expect(socketsOpened, 'the thread socket was opened again after the drop').toBeGreaterThan(1);
    expect(answeredChats).toHaveLength(2);
    expect(answeredChats[1]).toBe(answeredChats[0]);
    await expect(tabs).toHaveCount(2);
  } finally {
    forwardsCreates = false;
    const answersDeadline = performance.now() + HOST_ANSWER_MS;
    while (unansweredCreates.size > 0 && performance.now() < answersDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect
      .soft([...unansweredCreates], 'creates that the host did not answer before the cleanup')
      .toEqual([]);
    await fixture.close();
  }
});
