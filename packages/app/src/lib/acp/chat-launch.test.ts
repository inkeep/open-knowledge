import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { AgentThreadLaunchDetail } from '@/components/handoff/thread-launch-events';
import type { ChatLaunchRequest, ChatLaunchResult } from '@/lib/acp/chat-launch';
import { inAppEnabledKey } from '@/lib/acp/enabled-agents';
import type { ChatAgentRef } from '@/lib/acp/new-chat-draft';
import type { RegisteredAgent } from '@/lib/acp/registered-agents';

type CreateOptions = { readonly clickedAt?: number; readonly entryPoint?: string };

const createThread =
  vi.fn<
    (
      params: { readonly agent: { readonly id: string } },
      onCreated: ((info: ThreadInfo) => void) | undefined,
      options: CreateOptions,
    ) => Promise<ThreadInfo>
  >();
const signalIntent = vi.fn<(agent: { source: string; id: string }) => Promise<void>>();
const preloadThreadView = vi.fn<() => void>();
const toastError = vi.fn<(title: string) => void>();

vi.mock('@/lib/acp/thread-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/thread-client')>();
  const client = {
    createThread,
    subscribe: () => () => {},
    getThread: () => null,
  };
  return { ...actual, getAgentThreadClient: () => client };
});
vi.mock('@/components/acp/lazy-thread-view', () => ({ preloadThreadView }));
vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (notice.tone === 'error' && typeof notice.title === 'string') toastError(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});

const agents: {
  registered: RegisteredAgent[];
  overrides: Record<string, boolean>;
} = { registered: [], overrides: {} };

vi.mock('@/lib/acp/registered-agents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/registered-agents')>();
  return {
    ...actual,
    getRegisteredAgentOptions: () => agents.registered,
    getDefaultRegisteredAgent: () => null,
  };
});
vi.mock('@/lib/acp/enabled-agents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/enabled-agents')>();
  return { ...actual, getEnabledOverrides: () => agents.overrides };
});

const CLAUDE: RegisteredAgent = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' };

const { createChatLaunches, launchChat, prepareChatLaunch } = await import('@/lib/acp/chat-launch');
const { createThreadLaunchQueue } = await import('@/lib/acp/thread-launch-queue');
const { queryClient } = await import('@/lib/data/query-client');
const { DEVICE_SETTINGS_KEY } = await import('@/settings/root/device-settings');
const { ThreadCreateError } = await import('@/lib/acp/thread-client');

let agentSeq = 0;
function nextAgent(): { source: 'registry'; id: string } {
  agentSeq += 1;
  return { source: 'registry', id: `chat-launch-agent-${agentSeq}` };
}

function chatFor(agentId: string, threadId: string): ThreadInfo {
  return {
    threadId,
    agent: { source: 'registry', id: agentId, name: 'Fixture Agent' },
  } as ThreadInfo;
}

function opensChat(threadId: string): void {
  createThread.mockImplementationOnce(async (params, onCreated) => {
    const info = chatFor(params.agent.id, threadId);
    onCreated?.(info);
    return info;
  });
}

beforeEach(() => {
  agents.registered = [];
  agents.overrides = {};
  createThread.mockReset();
  signalIntent.mockReset();
  signalIntent.mockResolvedValue(undefined);
  preloadThreadView.mockReset();
  toastError.mockReset();
});

describe('launchChat', () => {
  test('returns the chat it opened', async () => {
    opensChat('thread-opened');

    const launched = await launchChat({ agent: nextAgent(), entryPoint: 'thread-view' });

    expect(launched).toEqual({
      kind: 'started',
      chat: expect.objectContaining({ threadId: 'thread-opened' }),
    });
  });

  test('stamps a launch that brings no click stamp at the call, and passes its entry point', async () => {
    opensChat('thread-stamped');
    const before = performance.now();

    await launchChat({ agent: nextAgent(), entryPoint: 'seed' });

    const [, , options] = createThread.mock.calls[0] ?? [];
    expect(options?.entryPoint).toBe('seed');
    expect(options?.clickedAt).toBeGreaterThanOrEqual(before);
    expect(options?.clickedAt).toBeLessThanOrEqual(performance.now());
  });

  test('keeps the click stamp an entry took at the click', async () => {
    opensChat('thread-clicked');

    await launchChat({ agent: nextAgent(), entryPoint: 'empty-state', clickedAt: 12.5 });

    expect(createThread.mock.calls[0]?.[2]).toMatchObject({
      clickedAt: 12.5,
      entryPoint: 'empty-state',
    });
  });

  test('a second launch for the same agent while the first is open is deduped once, says so, and reports busy', async () => {
    const agent = nextAgent();
    const { promise: created, resolve: create } = Promise.withResolvers<ThreadInfo>();
    createThread.mockImplementationOnce(() => created);
    const onFailure = vi.fn();

    const first = launchChat({ agent, entryPoint: 'sessions' });
    const second = await launchChat({ agent, entryPoint: 'thread-view', onFailure });

    expect(second).toEqual({ kind: 'deduped' });
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith(
      'Already starting a chat with this agent — try again in a moment.',
      { kind: 'busy' },
    );
    expect(toastError.mock.calls).toEqual([
      ['Already starting a chat with this agent — try again in a moment.'],
    ]);
    create(chatFor(agent.id, 'thread-first'));
    expect(await first).toMatchObject({ kind: 'started' });
  });

  test('a deduped launch that shows no toasts reports busy and stays quiet', async () => {
    const agent = nextAgent();
    const { promise: created, resolve: create } = Promise.withResolvers<ThreadInfo>();
    createThread.mockImplementationOnce(() => created);
    const onFailure = vi.fn();

    const first = launchChat({ agent, entryPoint: 'sessions' });
    const second = await launchChat({
      agent,
      entryPoint: 'thread-view',
      toastOnFailure: false,
      onFailure,
    });

    expect(second).toEqual({ kind: 'deduped' });
    expect(onFailure).toHaveBeenCalledWith(expect.any(String), { kind: 'busy' });
    expect(toastError).not.toHaveBeenCalled();
    create(chatFor(agent.id, 'thread-quiet'));
    await first;
  });

  test('a refused launch returns why it failed', async () => {
    createThread.mockRejectedValueOnce(new ThreadCreateError('spawn-failed', 'the agent refused'));

    const launched = await launchChat({
      agent: nextAgent(),
      entryPoint: 'thread-view',
      toastOnFailure: false,
    });

    expect(launched).toEqual({
      kind: 'failed',
      failure: { kind: 'refused', message: 'the agent refused', installReason: null },
    });
  });
});

describe('prepareChatLaunch', () => {
  test('starts the agent early and loads the chat view', () => {
    const agent = nextAgent();

    prepareChatLaunch(agent, { signalIntent });

    expect(signalIntent).toHaveBeenCalledWith(agent);
    expect(preloadThreadView).toHaveBeenCalledTimes(1);
  });

  test('a refused early start is not an error for the composer', async () => {
    signalIntent.mockRejectedValueOnce(new Error('no channel'));

    expect(() => prepareChatLaunch(nextAgent(), { signalIntent })).not.toThrow();
    await Promise.resolve();
  });
});

function sentLaunch(
  prompt: string,
  agent: ChatAgentRef | null = { source: 'registry', id: 'acme-agent' },
): AgentThreadLaunchDetail {
  return { agent, prompt, documentPath: null, titleHint: null, attachments: null };
}

function servingHost() {
  const started: Array<{
    readonly request: ChatLaunchRequest;
    readonly settle: (outcome: ChatLaunchResult['kind']) => void;
  }> = [];
  return {
    started,
    prompts: () => started.map(({ request }) => request.prompt),
    host: {
      launch: (
        request: ChatLaunchRequest,
        onSettled: (outcome: ChatLaunchResult['kind']) => void,
      ) => {
        started.push({
          request,
          settle: onSettled,
        });
      },
      openAgentSettings: () => {},
    },
  };
}

describe('createChatLaunches', () => {
  const noSettings = () => createThreadLaunchQueue(() => undefined);

  test('keeps a chat until a host serves it', () => {
    const launches = createChatLaunches({ queue: noSettings() });
    launches.request(sentLaunch('waits for the panel'));
    expect(launches.waiting()?.prompt).toBe('waits for the panel');

    const { host, prompts } = servingHost();
    launches.serve(host);

    expect(prompts()).toEqual(['waits for the panel']);
    expect(launches.waiting()).toBeNull();
  });

  test('a chat that waits for an agent starts when the device setting shows one again', async () => {
    agents.registered = [CLAUDE];
    agents.overrides = { [inAppEnabledKey('registry', 'claude-acp')]: false };
    const launches = createChatLaunches({ queue: noSettings() });
    const { host, prompts } = servingHost();
    const stop = launches.serve(host);
    onTestFinished(() => {
      stop();
      queryClient.removeQueries({ queryKey: DEVICE_SETTINGS_KEY });
    });
    launches.request(sentLaunch('waits for the menus', null));

    agents.overrides = {};
    queryClient.setQueryData(['another-read'], {});
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(prompts()).toEqual([]);

    queryClient.setQueryData(DEVICE_SETTINGS_KEY, {});
    await vi.waitFor(() => expect(prompts()).toEqual(['waits for the menus']));
  });

  test('a host that stops serving starts nothing more', () => {
    const launches = createChatLaunches({ queue: noSettings() });
    const { host, prompts, started } = servingHost();
    const stop = launches.serve(host);
    launches.request(sentLaunch('first'));
    launches.request(sentLaunch('second'));

    stop();
    started[0]?.settle('started');

    expect(prompts()).toEqual(['first']);
  });
});
