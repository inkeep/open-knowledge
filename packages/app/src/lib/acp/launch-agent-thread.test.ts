import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { toast } from '@/lib/toast';

const createThread = vi.fn();
const createThreadOnAnotherPage = vi.fn();
const toastError = vi.fn((_message: string) => {});

type StoreListener = () => void;
const storeListeners = new Set<StoreListener>();
let threadCapabilities: Record<string, { image?: boolean } | null> = {};

function publishThreadUpdate(): void {
  for (const listener of storeListeners) listener();
}

const threadClients = [createThread, createThreadOnAnotherPage].map((createThread) => ({
  createThread,
  subscribe: (listener: StoreListener) => {
    storeListeners.add(listener);
    return () => storeListeners.delete(listener);
  },
  getThread: (threadId: string) =>
    threadId in threadCapabilities
      ? { info: { promptCapabilities: threadCapabilities[threadId] } }
      : null,
}));
let shownThreadClient = 0;

vi.mock('@/lib/acp/thread-client', async (importOriginal) => ({
  ThreadCreateError: (await importOriginal<typeof import('@/lib/acp/thread-client')>())
    .ThreadCreateError,
  threadInstallFailureOf: (await importOriginal<typeof import('@/lib/acp/thread-client')>())
    .threadInstallFailureOf,
  ThreadLaunchAbandonedError: (await importOriginal<typeof import('@/lib/acp/thread-client')>())
    .ThreadLaunchAbandonedError,
  getAgentThreadClient: () => threadClients[shownThreadClient],
  ThreadAttachmentsUnavailableError: class extends Error {},
  ThreadChannelUnavailableError: class extends Error {
    readonly code: string;
    constructor(code = 'channel-unavailable') {
      super(code);
      this.code = code;
    }
  },
}));
vi.mock('@/lib/acp/thread-draft-staging', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/thread-draft-staging')>()),
  stageThreadDraft: vi.fn(),
}));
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

const { launchAgentThread } = await import('@/lib/acp/launch-agent-thread');
const { setDetectedRegisteredAgentSuggestions } = await import('@/lib/acp/registered-agents');
const { ThreadChannelUnavailableError, ThreadCreateError, ThreadLaunchAbandonedError } =
  await import('@/lib/acp/thread-client');
const { isFirstMessageHeld } = await import('@/lib/acp/unsent-first-message');

let agentSeq = 0;
function nextAgent(): { source: 'registry'; id: string } {
  agentSeq += 1;
  return { source: 'registry', id: `agent-${agentSeq}` };
}

function startedThread(threadId: string, agentName = 'Claude Agent') {
  return { threadId, agent: { source: 'registry', id: 'claude-acp', name: agentName } };
}

const imagePart = {
  kind: 'image' as const,
  data: 'AAAA',
  mimeType: 'image/png',
  name: 'shot.png',
};

beforeEach(() => {
  createThread.mockReset();
  createThreadOnAnotherPage.mockReset();
  toast.clearAll();
  toastError.mockClear();
  storeListeners.clear();
  threadCapabilities = {};
  shownThreadClient = 0;
});

describe('launchAgentThread dedup guard', () => {
  test('a second launch for the same agent while one is in flight is dropped, not duplicated', async () => {
    const agent = nextAgent();
    const first = Promise.withResolvers<{ threadId: string }>();
    createThread.mockReturnValueOnce(first.promise);

    const inFlight = launchAgentThread({ agent: agent, prompt: 'first prompt' });
    const collided = await launchAgentThread({ agent: agent, prompt: 'second prompt' });

    expect(collided).toBe('deduped');
    expect(createThread).toHaveBeenCalledTimes(1);

    first.resolve({ threadId: 't1' });
    expect(await inFlight).toBe('started');
  });

  test('a launch in the previous brain lets the shown brain launch the same agent', async () => {
    const agent = nextAgent();
    const first = Promise.withResolvers<{ threadId: string }>();
    createThread.mockReturnValueOnce(first.promise).mockResolvedValueOnce(startedThread('second'));
    const launched = launchAgentThread({ agent, prompt: 'first' });
    switchBrainScope(getBrainScope());
    expect(await launchAgentThread({ agent, prompt: 'second' })).toBe('started');
    first.resolve(startedThread('first'));
    await launched;
  });

  test('a launch that still runs on one page of the app does not block the same agent on another page', async () => {
    const agent = nextAgent();
    const first = Promise.withResolvers<{ threadId: string }>();
    createThread.mockReturnValueOnce(first.promise);
    createThreadOnAnotherPage.mockResolvedValueOnce(startedThread('second'));
    const launched = launchAgentThread({ agent, prompt: 'first' });

    shownThreadClient = 1;

    expect(await launchAgentThread({ agent, prompt: 'second' })).toBe('started');
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(createThreadOnAnotherPage.mock.calls.map(([params]) => params.prompt)).toEqual([
      'second',
    ]);
    first.resolve(startedThread('first'));
    await launched;
  });

  test('a launch gives the thread client the lifetime of the brain that started it', async () => {
    const first = Promise.withResolvers<{ threadId: string }>();
    createThread.mockReturnValueOnce(first.promise);
    const launched = launchAgentThread({ agent: nextAgent(), prompt: 'first' });
    const [, , options] = createThread.mock.calls.at(-1) ?? [];
    expect(options?.repeatSignal?.aborted).toBe(false);

    switchBrainScope(getBrainScope());

    expect(options?.repeatSignal?.aborted).toBe(true);
    first.resolve(startedThread('first'));
    await launched;
  });

  test('a different agent is never blocked by the first one', async () => {
    const held = Promise.withResolvers<{ threadId: string }>();
    createThread.mockReturnValue(held.promise);
    const first = launchAgentThread({ agent: nextAgent(), prompt: 'prompt' });
    const other = launchAgentThread({ agent: nextAgent(), prompt: 'prompt' });

    expect(createThread).toHaveBeenCalledTimes(2);
    held.resolve({ threadId: 't1' });
    expect(await first).toBe('started');
    expect(await other).toBe('started');
  });

  test('the key is released once a launch settles — on success', async () => {
    const agent = nextAgent();
    createThread.mockResolvedValueOnce({ threadId: 't1' });
    expect(await launchAgentThread({ agent: agent, prompt: 'prompt' })).toBe('started');

    createThread.mockResolvedValueOnce({ threadId: 't2' });
    expect(await launchAgentThread({ agent: agent, prompt: 'prompt' })).toBe('started');
    expect(createThread).toHaveBeenCalledTimes(2);
  });

  test('the key is released once a launch settles — on failure too', async () => {
    const agent = nextAgent();
    createThread.mockRejectedValueOnce(new Error('spawn failed'));
    expect(await launchAgentThread({ agent: agent, prompt: 'prompt' })).toBe('failed');
    expect(toastError).toHaveBeenCalled();

    createThread.mockResolvedValueOnce({ threadId: 't2' });
    expect(await launchAgentThread({ agent: agent, prompt: 'prompt' })).toBe('started');
  });
});

describe('a launch carrying images the agent turns out not to accept', () => {
  test('says so once the handshake reports the capability, instead of dropping it silently', async () => {
    createThread.mockResolvedValueOnce(startedThread('cap-1'));
    await launchAgentThread({
      agent: nextAgent(),
      prompt: 'describe this',
      attachments: [imagePart],
    });

    expect(toastError).not.toHaveBeenCalled();

    threadCapabilities['cap-1'] = {};
    publishThreadUpdate();

    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0]?.[0]).toContain("doesn't accept image attachments");
    expect(toastError.mock.calls[0]?.[0]).toContain('Claude');
  });

  test('an image capability learned after leaving the chat does not warn in the next brain', async () => {
    createThread.mockResolvedValueOnce(startedThread('left'));
    await launchAgentThread({
      agent: nextAgent(),
      prompt: 'describe this',
      attachments: [imagePart],
    });
    expect(storeListeners.size).toBe(1);
    switchBrainScope(getBrainScope());
    threadCapabilities.left = {};
    publishThreadUpdate();
    expect(toastError).not.toHaveBeenCalled();
  });

  test('stays quiet when the agent does accept images', async () => {
    createThread.mockResolvedValueOnce(startedThread('cap-2'));
    await launchAgentThread({
      agent: nextAgent(),
      prompt: 'describe this',
      attachments: [imagePart],
    });

    threadCapabilities['cap-2'] = { image: true };
    publishThreadUpdate();

    expect(toastError).not.toHaveBeenCalled();
    expect(storeListeners.size).toBe(0);
  });

  test('gives up the watch after the timeout, leaving no listener behind', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      createThread.mockResolvedValueOnce(startedThread('cap-timeout'));
      await launchAgentThread({
        agent: nextAgent(),
        prompt: 'describe this',
        attachments: [imagePart],
      });
      expect(storeListeners.size).toBe(1);

      vi.advanceTimersByTime(60_000);

      expect(storeListeners.size).toBe(0);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      threadCapabilities['cap-timeout'] = {};
      publishThreadUpdate();
      expect(toastError).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  test('never watches a launch that carried no images', async () => {
    createThread.mockResolvedValueOnce(startedThread('cap-3'));
    await launchAgentThread({ agent: nextAgent(), prompt: 'no attachments here' });

    expect(storeListeners.size).toBe(0);

    threadCapabilities['cap-3'] = {};
    publishThreadUpdate();
    expect(toastError).not.toHaveBeenCalled();
  });
});

test('accepted creation stages the current request draft', async () => {
  createThread.mockResolvedValueOnce(startedThread('accepted'));
  expect(await launchAgentThread({ agent: nextAgent(), stageDraft: 'newer draft' })).toBe(
    'started',
  );
  const { stageThreadDraft } = await import('@/lib/acp/thread-draft-staging');
  expect(stageThreadDraft).toHaveBeenCalledWith('accepted', 'newer draft');
  expect(createThread).toHaveBeenCalledTimes(1);
});

test('the launch caller hears about its created thread through onCreated', async () => {
  const created = startedThread('created-thread');
  createThread.mockImplementationOnce(
    async (_params: unknown, onCreated?: (info: typeof created) => void) => {
      onCreated?.(created);
      return created;
    },
  );
  const onCreated = vi.fn();
  expect(await launchAgentThread({ agent: nextAgent(), onCreated })).toBe('started');
  expect(onCreated).toHaveBeenCalledWith(created);
});

test('a chat whose connection dropped after the request went out says it may still appear', async () => {
  createThread.mockRejectedValueOnce(new ThreadChannelUnavailableError('channel-dropped'));
  const onFailure = vi.fn();
  expect(await launchAgentThread({ agent: nextAgent(), prompt: 'prompt', onFailure })).toBe(
    'failed',
  );
  const dropped =
    "The connection dropped before the chat started. Your draft was kept. If the chat doesn't appear, try again.";
  expect(onFailure).toHaveBeenCalledWith(dropped, { kind: 'unconfirmed' });
  expect(toastError).toHaveBeenCalledWith(dropped);
});

test('a chat that the host refuses because it was deleted in another window says so and keeps the draft', async () => {
  createThread.mockRejectedValueOnce(
    new ThreadCreateError('unknown-thread', 'the chat this create made was deleted'),
  );
  const onFailure = vi.fn();
  expect(await launchAgentThread({ agent: nextAgent(), prompt: 'prompt', onFailure })).toBe(
    'failed',
  );
  const deleted = 'This chat was deleted in another window. Your draft was kept.';
  expect(onFailure).toHaveBeenCalledWith(deleted, {
    kind: 'refused',
    message: 'the chat this create made was deleted',
    installReason: null,
  });
  expect(toastError).toHaveBeenCalledWith(deleted);
});

test('a chat the agent host could not install says why, keeping the raw message', async () => {
  createThread.mockRejectedValueOnce(
    new ThreadCreateError(
      'install-failed',
      'agent registry unavailable: offline',
      'download-failed',
    ),
  );
  const onFailure = vi.fn();
  const agent = nextAgent();
  expect(
    await launchAgentThread({ agent, agentName: 'Claude Agent', prompt: 'prompt', onFailure }),
  ).toBe('failed');
  const copy = "Claude couldn't be downloaded. Check your internet connection and try again.";
  expect(onFailure).toHaveBeenCalledWith(`${copy} agent registry unavailable: offline`, {
    kind: 'refused',
    message: 'agent registry unavailable: offline',
    installReason: 'download-failed',
  });
  expect(toastError).toHaveBeenCalledWith(copy);
  expect(createThread).toHaveBeenCalledWith(
    expect.objectContaining({ agent: { source: agent.source, id: agent.id } }),
    expect.any(Function),
    { repeatSignal: expect.any(AbortSignal) },
  );
});

test.each([
  ['a reason this app does not know', null, 'Claude Agent'],
  ['no agent name', 'download-failed', undefined],
] as const)("a refused chat with %s keeps today's text", async (_case, installReason, name) => {
  createThread.mockRejectedValueOnce(
    new ThreadCreateError('install-failed', 'agent registry unavailable: offline', installReason),
  );
  const onFailure = vi.fn();
  expect(
    await launchAgentThread({
      agent: nextAgent(),
      ...(name === undefined ? {} : { agentName: name }),
      prompt: 'prompt',
      onFailure,
    }),
  ).toBe('failed');
  expect(onFailure).toHaveBeenCalledWith('agent registry unavailable: offline', {
    kind: 'refused',
    message: 'agent registry unavailable: offline',
    installReason,
  });
  expect(toastError).toHaveBeenCalledWith(
    expect.stringMatching(/^Couldn't start the agent thread/),
  );
});

test('a chat started without a name says why using the registered agent name', async () => {
  createThread.mockRejectedValueOnce(
    new ThreadCreateError(
      'install-failed',
      'agent registry unavailable: offline',
      'download-failed',
    ),
  );
  const agent = nextAgent();
  setDetectedRegisteredAgentSuggestions([{ ...agent, name: 'Codex' }]);
  onTestFinished(() => setDetectedRegisteredAgentSuggestions([]));
  expect(await launchAgentThread({ agent, prompt: 'prompt' })).toBe('failed');
  expect(toastError).toHaveBeenCalledWith(
    "Codex couldn't be downloaded. Check your internet connection and try again.",
  );
});

test('a chat refused as too large for the agent host is named too large, not as a refusal to read out', async () => {
  createThread.mockRejectedValueOnce(
    new ThreadCreateError('bad-frame', 'Message too large', null, true),
  );
  const onFailure = vi.fn();
  expect(await launchAgentThread({ agent: nextAgent(), prompt: 'prompt', onFailure })).toBe(
    'failed',
  );
  expect(onFailure).toHaveBeenCalledWith('Message too large', { kind: 'too-large' });
});

test('a chat that never reached the agent service still points at the server', async () => {
  createThread.mockRejectedValueOnce(new ThreadChannelUnavailableError('channel-unavailable'));
  expect(await launchAgentThread({ agent: nextAgent(), prompt: 'prompt' })).toBe('failed');
  expect(toastError).toHaveBeenCalledWith(
    expect.stringMatching(/^Couldn't connect to the agent service/),
  );
});

test('a launch that fails after its brain was left shows nothing and still logs why', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  const held = Promise.withResolvers<never>();
  createThread.mockReturnValueOnce(held.promise);
  const onFailure = vi.fn();
  const launched = launchAgentThread({ agent: nextAgent(), prompt: 'prompt', onFailure });
  switchBrainScope(getBrainScope());

  held.reject(new ThreadCreateError('install-failed', 'agent registry unavailable: offline', null));

  expect(await launched).toBe('failed');
  expect(logged).toHaveBeenCalledWith(expect.any(String), {
    kind: 'thread-launch-failed',
    brainLeft: true,
  });
  expect(onFailure).not.toHaveBeenCalled();
  expect(toastError).not.toHaveBeenCalled();
});

test('a chat holds its first message as soon as it is created, before its launch settles', async () => {
  const created = startedThread('held-at-creation');
  const settled = Promise.withResolvers<typeof created>();
  let heldWhenCreated = false;
  createThread.mockImplementationOnce(
    (_params: unknown, onCreated?: (info: typeof created) => void) => {
      onCreated?.(created);
      heldWhenCreated = isFirstMessageHeld(created.threadId);
      return settled.promise;
    },
  );
  const launched = launchAgentThread({ agent: nextAgent(), prompt: 'Summarize the notes' });

  expect(heldWhenCreated).toBe(true);
  settled.resolve(created);
  expect(await launched).toBe('started');
});

test('a launch the caller no longer wants before it is sent ends quietly', async () => {
  createThread.mockRejectedValueOnce(new ThreadLaunchAbandonedError());
  const onFailure = vi.fn();
  expect(await launchAgentThread({ agent: nextAgent(), prompt: 'prompt', onFailure })).toBe(
    'failed',
  );
  expect(onFailure).not.toHaveBeenCalled();
  expect(toastError).not.toHaveBeenCalled();
});

test.each([
  ['a create that went unanswered', new Error('thread creation timed out'), 'unconfirmed'],
  [
    'a channel that never opened',
    new ThreadChannelUnavailableError('channel-unavailable'),
    'not-sent',
  ],
] as const)('a failure from %s is reported as %s', async (_case, error, kind) => {
  createThread.mockRejectedValueOnce(error);
  const onFailure = vi.fn();
  expect(await launchAgentThread({ agent: nextAgent(), prompt: 'prompt', onFailure })).toBe(
    'failed',
  );
  expect(onFailure).toHaveBeenCalledWith(expect.any(String), { kind });
});

test('a caller that shows its own failure gets the reason without a toast', async () => {
  createThread.mockRejectedValueOnce(new ThreadChannelUnavailableError('channel-dropped'));
  const onFailure = vi.fn();
  expect(
    await launchAgentThread({
      agent: nextAgent(),
      prompt: 'prompt',
      onFailure,
      toastOnFailure: false,
    }),
  ).toBe('failed');
  expect(onFailure).toHaveBeenCalledWith(expect.any(String), { kind: 'unconfirmed' });
  expect(toastError).not.toHaveBeenCalled();
});
