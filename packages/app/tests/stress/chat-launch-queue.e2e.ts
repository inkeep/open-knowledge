import { randomUUID } from 'node:crypto';
import type {
  ThreadClientFrame,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { Page } from '@playwright/test';
import {
  expect,
  NAMED_THREAD_SOCKET_URL,
  setHeaderPane,
  test,
  waitForActiveProviderSynced,
} from './_helpers';
import {
  hideRegistryAgents,
  launchOutcomes,
  sendAgentThreadLaunches,
} from './agent-thread-launch.test-helper';
import { type EarlyStartAgent, registerEarlyStartAgent } from './early-start-agent.test-helper';

const AGENT_WAIT = { timeout: 30_000 };
const HOST_ANSWER_MS = 15_000;
const ALREADY_STARTING = 'Already starting a chat with this agent';
const REGISTERED_AGENTS_KEY = 'ok-acp-registered-agents-v1';

test.beforeEach(async ({ page }) => {
  await hideRegistryAgents(page);
});

interface ThreadSocket {
  readonly creates: Extract<ThreadClientFrame, { op: 'create' }>[];
  readonly created: string[];
  rosters(): number;
  holdCreates(): void;
  releaseCreates(): void;
  refuseNextCreate(): void;
  settleCreates(): Promise<void>;
}

async function routeThreadSocket(page: Page): Promise<ThreadSocket> {
  const creates: Extract<ThreadClientFrame, { op: 'create' }>[] = [];
  const created: string[] = [];
  const held: Array<() => void> = [];
  const unanswered = new Set<string>();
  let rosters = 0;
  let holding = false;
  let closing = false;
  let refusals = 0;
  await page.routeWebSocket(NAMED_THREAD_SOCKET_URL, (route) => {
    const server = route.connectToServer();
    route.onMessage((message) => {
      const frame = typeof message === 'string' ? (JSON.parse(message) as ThreadClientFrame) : null;
      if (frame?.op !== 'create') {
        server.send(message);
        return;
      }
      creates.push(frame);
      if (closing || refusals > 0) {
        if (!closing) refusals -= 1;
        route.send(
          JSON.stringify({
            op: 'error',
            code: 'capacity',
            message: 'maximum of 8 concurrent agent threads',
            reqId: frame.reqId,
          }),
        );
        return;
      }
      const forward = () => {
        unanswered.add(frame.reqId);
        server.send(message);
      };
      if (holding) held.push(forward);
      else forward();
    });
    server.onMessage((message) => {
      if (typeof message === 'string') {
        const frame = JSON.parse(message) as ThreadServerFrame;
        if ((frame.op === 'created' || frame.op === 'error') && frame.reqId !== undefined)
          unanswered.delete(frame.reqId);
        if (frame.op === 'created') created.push(frame.info.threadId);
        if (frame.op === 'threads') rosters += 1;
      }
      route.send(message);
    });
  });
  return {
    creates,
    created,
    rosters: () => rosters,
    holdCreates: () => {
      holding = true;
    },
    releaseCreates: () => {
      holding = false;
      for (const send of held.splice(0)) send();
    },
    refuseNextCreate: () => {
      refusals += 1;
    },
    settleCreates: async () => {
      closing = true;
      held.length = 0;
      const deadline = performance.now() + HOST_ANSWER_MS;
      while (unanswered.size > 0 && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect
        .soft([...unanswered], 'creates that the host did not answer before the cleanup')
        .toEqual([]);
    },
  };
}

function registeredAgentsValue(agent: EarlyStartAgent): string {
  return JSON.stringify({
    agents: [{ source: 'custom', id: agent.agentId, name: agent.name }],
    defaultKey: `custom:${agent.agentId}`,
  });
}

async function registerInPage(page: Page, agent: EarlyStartAgent): Promise<void> {
  await page.evaluate(
    ({ key, value }) => {
      localStorage.setItem(key, value);
      window.dispatchEvent(new StorageEvent('storage', { key }));
    },
    { key: REGISTERED_AGENTS_KEY, value: registeredAgentsValue(agent) },
  );
}

async function registerBeforeLoad(page: Page, agent: EarlyStartAgent): Promise<void> {
  await page.addInitScript(({ key, value }) => localStorage.setItem(key, value), {
    key: REGISTERED_AGENTS_KEY,
    value: registeredAgentsValue(agent),
  });
}

async function recordAlreadyStartingNotices(page: Page): Promise<() => Promise<number>> {
  await page.evaluate((text) => {
    const seen = { count: 0 };
    (window as unknown as { alreadyStartingNotices: typeof seen }).alreadyStartingNotices = seen;
    new MutationObserver(() => {
      if (document.body.textContent?.includes(text) === true) seen.count += 1;
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }, ALREADY_STARTING);
  return () =>
    page.evaluate(
      () =>
        (window as unknown as { alreadyStartingNotices: { count: number } }).alreadyStartingNotices
          .count,
    );
}

async function sendChat(
  page: Page,
  sender: string,
  agent: EarlyStartAgent | null,
  prompt: string,
): Promise<void> {
  await sendAgentThreadLaunches(page, [
    { sender, agentId: agent?.agentId ?? null, prompt, newChatSettings: { configOptions: {} } },
  ]);
}

async function openDoc(page: Page, documentPath: string): Promise<void> {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
}

test('a chat sent while the panel still starts a chat with the same agent waits for it, then starts', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `launch-queue-wait-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Launch queue wait\n' }]);
  const agent = registerEarlyStartAgent(workerServer);
  const frames = await routeThreadSocket(page);
  try {
    await registerBeforeLoad(page, agent);
    await openDoc(page, documentPath);
    const notices = await recordAlreadyStartingNotices(page);
    frames.holdCreates();
    await setHeaderPane(page, 'agents', true);
    await expect.poll(() => frames.creates.length, AGENT_WAIT).toBe(1);

    await sendChat(page, 'queued', agent, 'Summarize this page');
    frames.releaseCreates();
    await expect.poll(() => frames.created.length, AGENT_WAIT).toBe(2);
    expect(frames.creates.map((frame) => frame.prompt)).toEqual([undefined, 'Summarize this page']);
    await expect.poll(() => launchOutcomes(page), AGENT_WAIT).toEqual(['queued: true']);
    expect(await notices()).toBe(0);
  } finally {
    try {
      await frames.settleCreates();
      await agent.closeChats(frames.created);
    } finally {
      agent.unregister();
    }
  }
});

test('a sent chat that failed to start and is tried again from the empty panel tells its sender both outcomes', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `launch-queue-retry-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Launch queue retry\n' }]);
  const agent = registerEarlyStartAgent(workerServer);
  const frames = await routeThreadSocket(page);
  try {
    await registerBeforeLoad(page, agent);
    await openDoc(page, documentPath);
    await expect.poll(() => frames.rosters(), AGENT_WAIT).toBeGreaterThan(0);
    frames.refuseNextCreate();

    await sendChat(page, 'sender', agent, 'Sort my downloads');
    await expect.poll(() => launchOutcomes(page), AGENT_WAIT).toEqual(['sender: false']);
    await page.getByRole('button', { name: 'Try again' }).click();

    await expect
      .poll(() => launchOutcomes(page), AGENT_WAIT)
      .toEqual(['sender: false', 'sender: true']);
    expect(frames.creates.map((frame) => frame.prompt)).toEqual([
      'Sort my downloads',
      'Sort my downloads',
    ]);
  } finally {
    try {
      await frames.settleCreates();
      await agent.closeChats(frames.created);
    } finally {
      agent.unregister();
    }
  }
});

test('a chat sent with no agent set up waits, lets a chat that names its agent start, and starts once an agent is set up', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `launch-queue-no-agent-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Launch queue no agent\n' }]);
  const agent = registerEarlyStartAgent(workerServer);
  const frames = await routeThreadSocket(page);
  try {
    await openDoc(page, documentPath);

    await sendChat(page, 'pickerless', null, 'Count the folders');
    await expect(page.getByTestId('sessions-dock-no-agents')).toBeVisible();

    await sendChat(page, 'named', agent, 'Name the largest file');
    await expect.poll(() => launchOutcomes(page), AGENT_WAIT).toEqual(['named: true']);
    await registerInPage(page, agent);

    await expect
      .poll(() => launchOutcomes(page), AGENT_WAIT)
      .toEqual(['named: true', 'pickerless: true']);
    expect(frames.creates).toEqual([
      expect.objectContaining({ prompt: 'Name the largest file' }),
      expect.objectContaining({
        agent: { source: 'custom', id: agent.agentId },
        prompt: 'Count the folders',
      }),
    ]);
  } finally {
    try {
      await frames.settleCreates();
      await agent.closeChats(frames.created);
    } finally {
      agent.unregister();
    }
  }
});
