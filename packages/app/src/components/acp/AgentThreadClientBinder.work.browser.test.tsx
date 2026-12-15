import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, render } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import {
  type AgentThreadClient,
  getAgentThreadClient,
  useOpenAgentThreadTabs,
} from '@/lib/acp/thread-client';
import { enterBrain, getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  bindPageAccount,
  endPageAccountSession,
  resetPageAccountForTests,
} from '@/lib/page-account';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { AgentThreadClientBinder } from './AgentThreadClientBinder';
import { threadStatusReached } from './thread-status-wait.test-helper';

vi.mock('@/lib/use-collab-url', () => ({ useCollabUrl: () => ({ collabUrl: null }) }));

const p = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ?? expect.unreachable();
const q = parseDeviceBrainId('9b2e1c44-7d3a-4f0e-8a51-2c6d0f9e1b77') ?? expect.unreachable();

function show(brainId: typeof p) {
  switchBrainScope({ brainPath: `/this-device/${brainId}` });
  enterBrain({ brain: { host: 'device', brainId }, server: 'http://127.0.0.1:4321' });
}

function AgentPage() {
  const tabs = useOpenAgentThreadTabs();
  return (
    <>
      <AgentThreadClientBinder />
      <output>{tabs.map((tab) => tab.threadId).join(',')}</output>
    </>
  );
}

const cloudServer = parseCloudServer('https://cloud.example') ?? expect.unreachable();
const account = { server: cloudServer, accountId: 'signed-in-account' };

function showCloud(id: string) {
  switchBrainScope({ brainPath: `/workspace/${id}` });
  enterBrain({
    brain: {
      host: 'cloud',
      account,
      workspaceId: 'workspace',
      brainId: parseCloudBrainId(id) ?? expect.unreachable(),
    },
    name: id,
  });
}

const watched = { connections: 1, subscribed: 1, removed: 0 };

async function answerPermissionRequest(
  client: AgentThreadClient,
  threadId: string,
  signal: AbortSignal,
) {
  const requestId = await new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    const ended = () => {
      unsubscribe();
      reject(new Error('No permission request was delivered', { cause: signal.reason }));
    };
    const check = () => {
      const request = client
        .getThread(threadId)
        ?.events.find((event) => event.kind === 'permission_request');
      if (request === undefined) return;
      unsubscribe();
      signal.removeEventListener('abort', ended);
      resolve(request.requestId);
    };
    const unsubscribe = client.subscribe(check);
    signal.addEventListener('abort', ended, { once: true });
    check();
  });
  await commands.agentThreadHosts({ kind: 'answer', threadId, requestId });
}

async function setupHosts() {
  const urls = await commands.agentThreadHosts({ kind: 'open' });
  onTestFinished(() => commands.agentThreadHosts({ kind: 'close' }));
  const endpoint = vi.fn(async () => {
    const shown = getShownBrain();
    if (!shown || shown.kind === 'lone-file')
      throw new Error('Endpoint requested without a shown brain');
    const url = urls[shown.brain.brainId === p ? 'p' : 'q'];
    return {
      brainId: shown.brain.brainId,
      endpoint: { threadUrl: url, apiBase: new URL(url).origin, token: 'fixture' },
    };
  });
  const banner = vi.fn(async () => {});
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  onTestFinished(() => vi.restoreAllMocks());
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      config: { mcpLauncher: 'cloud', cloudServer },
      agents: { endpoint },
      notifications: { show: banner, withdraw: async () => {} },
    },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(window, 'okDesktop');
    setBrainRuntime(false);
    switchBrainScope({ brainPath: null });
  });
  setBrainRuntime(true);
  return { urls, banner };
}

test.for(['running', 'awaiting_permission'] as const)(
  'a turn in state %s stays watched after switching brains and returns with its unread activity',
  async (status, { signal }) => {
    const { urls, banner } = await setupHosts();
    show(p);
    const page = render(<AgentPage />);
    onTestFinished(() => page.unmount());
    const pClient = getAgentThreadClient();
    onTestFinished(() => pClient.setUrl(null));
    await expect.poll(pClient.getThreadScope).toBe(urls.p);
    const { threadId } = await pClient.createThread({
      agent: { id: 'held', source: 'custom' },
      prompt: status === 'running' ? 'work' : 'ask permission',
    });
    await threadStatusReached(pClient, threadId, status, signal);
    const observeP = () => commands.agentThreadHosts({ kind: 'observe', brain: 'p', threadId });
    await expect.poll(observeP).toEqual({ connections: 1, subscribed: 1, removed: 0 });
    expect(page.getByRole('status').textContent).toBe(threadId);

    const other =
      status === 'running'
        ? await pClient.createThread({
            agent: { id: 'held', source: 'custom' },
          })
        : null;
    if (other) {
      await threadStatusReached(pClient, other.threadId, 'ready', signal);
      await expect
        .poll(() =>
          commands.agentThreadHosts({ kind: 'observe', brain: 'p', threadId: other.threadId }),
        )
        .toMatchObject({ subscribed: 1, removed: 0 });
      expect(await pClient.promptAndConfirm(other.threadId, 'ask permission')).toEqual({
        kind: 'accepted',
      });
      await threadStatusReached(pClient, other.threadId, 'awaiting_permission', signal);
      await expect
        .poll(() => banner.mock.calls)
        .toContainEqual([
          expect.objectContaining({
            content: { kind: 'agent-session', state: 'needs-input', session: other.threadId },
          }),
        ]);
      banner.mockClear();
    }

    await act(async () => show(q));
    const qClient = getAgentThreadClient();
    onTestFinished(() => qClient.setUrl(null));
    await expect.poll(qClient.getThreadScope).toBe(urls.q);
    await qClient.listThreads();
    expect(
      await commands.agentThreadHosts({ kind: 'observe', brain: 'q', threadId: '' }),
    ).toMatchObject({ connections: 1 });
    expect(page.getByRole('status').textContent).toBe('');
    expect(await observeP()).toEqual({ connections: 1, subscribed: 1, removed: 0 });

    if (other) {
      await answerPermissionRequest(pClient, other.threadId, signal);
      await threadStatusReached(pClient, other.threadId, 'ready', signal);
      expect(banner).not.toHaveBeenCalled();
    }
    if (status === 'awaiting_permission') {
      await answerPermissionRequest(pClient, threadId, signal);
      await threadStatusReached(pClient, threadId, 'ready', signal);
      await expect.poll(observeP).toEqual({ connections: 1, subscribed: 1, removed: 1 });
      await act(async () => show(p));
      await expect.poll(pClient.getThreadScope).toBe(urls.p);
      await pClient.listThreads();
      await expect.poll(() => page.getByRole('status').textContent).toBe(threadId);
      expect(getAgentThreadClient().getThreadUnread(threadId)).toBe(true);
      expect(await observeP()).toEqual({ connections: 2, subscribed: 2, removed: 1 });
    } else {
      await act(async () => show(p));
      await expect.poll(() => page.getByRole('status').textContent).toContain(threadId);
      expect(getAgentThreadClient()).toBe(pClient);
      if (!other) throw new Error('No second P chat');
      expect(pClient.getThreadUnread(other.threadId)).toBe(true);
      expect(banner).not.toHaveBeenCalled();
      expect(await observeP()).toEqual({ connections: 1, subscribed: 1, removed: 0 });
    }
    expect(qClient.getThreadScope()).toBeNull();
  },
);

test('ending the page account releases its background Cloud chat and keeps its shown Cloud chat connected', async ({
  signal,
}) => {
  const { urls } = await setupHosts();
  onTestFinished(resetPageAccountForTests);
  expect(bindPageAccount(account.accountId)).toBe(true);
  showCloud(p);
  const page = render(<AgentPage />);
  onTestFinished(() => page.unmount());
  const first = getAgentThreadClient();
  onTestFinished(() => first.setUrl(null));
  await expect.poll(first.getThreadScope).toBe(urls.p);
  const waiting = await first.createThread({
    agent: { id: 'held', source: 'custom' },
    prompt: 'ask permission',
  });
  await threadStatusReached(first, waiting.threadId, 'awaiting_permission', signal);

  await act(async () => showCloud(q));
  const shown = getAgentThreadClient();
  onTestFinished(() => shown.setUrl(null));
  await expect.poll(shown.getThreadScope).toBe(urls.q);
  const foreground = await shown.createThread({ agent: { id: 'held', source: 'custom' } });
  const observeP = () =>
    commands.agentThreadHosts({ kind: 'observe', brain: 'p', threadId: waiting.threadId });
  const observeQ = () =>
    commands.agentThreadHosts({ kind: 'observe', brain: 'q', threadId: foreground.threadId });
  await expect.poll(observeQ).toEqual(watched);
  expect(await observeP()).toEqual(watched);

  act(() => {
    expect(endPageAccountSession()).toBe(true);
  });
  await expect.poll(observeP).toEqual({ ...watched, removed: 1 });
  expect(first.getThreadScope()).toBeNull();
  expect(shown.getThreadScope()).toBe(urls.q);
  expect((await shown.refreshThreads()).map((thread) => thread.threadId)).toContain(
    foreground.threadId,
  );
  expect(await observeQ()).toEqual(watched);
});

test('a Cloud chat shown when the page account ends is released once the window moves to another brain', async ({
  signal,
}) => {
  const { urls } = await setupHosts();
  onTestFinished(resetPageAccountForTests);
  expect(bindPageAccount(account.accountId)).toBe(true);
  showCloud(p);
  const page = render(<AgentPage />);
  onTestFinished(() => page.unmount());
  const cloud = getAgentThreadClient();
  onTestFinished(() => cloud.setUrl(null));
  await expect.poll(cloud.getThreadScope).toBe(urls.p);
  const waiting = await cloud.createThread({
    agent: { id: 'held', source: 'custom' },
    prompt: 'ask permission',
  });
  await threadStatusReached(cloud, waiting.threadId, 'awaiting_permission', signal);
  const observeP = () =>
    commands.agentThreadHosts({ kind: 'observe', brain: 'p', threadId: waiting.threadId });
  await expect.poll(observeP).toEqual(watched);

  act(() => {
    expect(endPageAccountSession()).toBe(true);
  });
  expect(cloud.getThreadScope()).toBe(urls.p);

  await act(async () => show(q));
  const local = getAgentThreadClient();
  onTestFinished(() => local.setUrl(null));
  await expect.poll(() => local.getThreadScope()).toBe(urls.q);
  await expect.poll(observeP).toEqual({ ...watched, removed: 1 });
  expect(cloud.getThreadScope()).toBeNull();
});

test('ending the page account keeps a waiting chat of a brain on this computer connected', async ({
  signal,
}) => {
  const { urls } = await setupHosts();
  onTestFinished(resetPageAccountForTests);
  expect(bindPageAccount(account.accountId)).toBe(true);
  show(q);
  const page = render(<AgentPage />);
  onTestFinished(() => page.unmount());
  const local = getAgentThreadClient();
  onTestFinished(() => local.setUrl(null));
  await expect.poll(local.getThreadScope).toBe(urls.q);
  const waiting = await local.createThread({
    agent: { id: 'held', source: 'custom' },
    prompt: 'ask permission',
  });
  await threadStatusReached(local, waiting.threadId, 'awaiting_permission', signal);
  const observeQ = () =>
    commands.agentThreadHosts({ kind: 'observe', brain: 'q', threadId: waiting.threadId });
  await expect.poll(observeQ).toEqual(watched);

  await act(async () => showCloud(p));
  const cloud = getAgentThreadClient();
  onTestFinished(() => cloud.setUrl(null));
  await expect.poll(cloud.getThreadScope).toBe(urls.p);
  await cloud.listThreads();
  expect(await observeQ()).toEqual(watched);

  act(() => {
    expect(endPageAccountSession()).toBe(true);
  });
  expect(local.getThreadScope()).toBe(urls.q);
  expect(cloud.getThreadScope()).toBe(urls.p);
  await cloud.refreshThreads();
  expect(await observeQ()).toEqual(watched);
});
