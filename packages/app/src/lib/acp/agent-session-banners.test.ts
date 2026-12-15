import type {
  ThreadEvent,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkDesktopNotificationShowRequest } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type AgentSessionBannerSink,
  agentSessionBannerSubject,
  startAgentSessionBanners,
} from './agent-session-banners';
import { type AgentSessionBannerChange, AgentSessionSignalTracker } from './agent-session-signals';
import {
  ASKING_AGENT,
  CRASHING_AGENT,
  QUICK_AGENT,
  type RealAgentHost,
  startRealAgentHost,
} from './real-agent-host.test-helper';
import type { AgentThreadClient } from './thread-client';

type BannerCall =
  | { readonly kind: 'show'; readonly subject: string; readonly content: unknown }
  | { readonly kind: 'withdraw'; readonly subject: string };

function recordingNotifications(): { calls: BannerCall[]; sink: AgentSessionBannerSink } {
  const calls: BannerCall[] = [];
  return {
    calls,
    sink: {
      show: async (request: OkDesktopNotificationShowRequest) => {
        calls.push({ kind: 'show', subject: request.subject, content: request.content });
      },
      withdraw: async (subject: string) => {
        calls.push({ kind: 'withdraw', subject });
      },
    },
  };
}

async function until(predicate: () => boolean, label: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function shown(threadId: string, state: string): BannerCall {
  return {
    kind: 'show',
    subject: agentSessionBannerSubject(threadId),
    content: { kind: 'agent-session', state, session: threadId },
  };
}

function withdrawn(threadId: string): BannerCall {
  return { kind: 'withdraw', subject: agentSessionBannerSubject(threadId) };
}

function pendingRequestId(client: AgentThreadClient, threadId: string): string | null {
  const events = client.getThread(threadId)?.events ?? [];
  const resolved = new Set(
    events.flatMap((event) => (event.kind === 'permission_resolved' ? [event.requestId] : [])),
  );
  const open = events.find(
    (event) => event.kind === 'permission_request' && !resolved.has(event.requestId),
  );
  return open?.kind === 'permission_request' ? open.requestId : null;
}

function openRequests(client: AgentThreadClient, threadId: string): string[] {
  const events = client.getThread(threadId)?.events ?? [];
  const resolved = new Set(
    events.flatMap((event) => (event.kind === 'permission_resolved' ? [event.requestId] : [])),
  );
  return events.flatMap((event) =>
    event.kind === 'permission_request' && !resolved.has(event.requestId) ? [event.requestId] : [],
  );
}

function requestsSeen(client: AgentThreadClient, threadId: string): number {
  return (client.getThread(threadId)?.events ?? []).filter(
    (event) => event.kind === 'permission_request',
  ).length;
}

function turnsEnded(client: AgentThreadClient, threadId: string): number {
  return (client.getThread(threadId)?.events ?? []).filter((event) => event.kind === 'turn_ended')
    .length;
}

let host: RealAgentHost | null = null;
const stops: Array<() => void> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await host?.close();
  host = null;
});

async function windowWatching(options: {
  permissionTimeoutMs?: number;
  focused?: () => boolean;
}): Promise<{ client: AgentThreadClient; calls: BannerCall[] }> {
  host = await startRealAgentHost({
    agents: [ASKING_AGENT, QUICK_AGENT, CRASHING_AGENT],
    brainSkillSourceDir: null,
    ...(options.permissionTimeoutMs === undefined
      ? {}
      : { permissionTimeoutMs: options.permissionTimeoutMs }),
  });
  const client = host.connect();
  const { calls, sink } = recordingNotifications();
  stops.push(
    startAgentSessionBanners({
      source: client,
      notifications: sink,
      isFocused: options.focused ?? (() => false),
    }),
  );
  return { client, calls };
}

async function askingSession(client: AgentThreadClient): Promise<{ threadId: string }> {
  const info = await client.createThread({
    agent: { source: 'custom', id: ASKING_AGENT.id },
    prompt: 'please ask before writing the file',
  });
  await until(() => pendingRequestId(client, info.threadId) !== null, 'the permission request');
  return { threadId: info.threadId };
}

describe.skipIf(process.platform === 'win32')('agent session banners', () => {
  test('a waiting agent raises "needs input", answering withdraws it, and the finished turn says so', async () => {
    const { client, calls } = await windowWatching({});
    const { threadId } = await askingSession(client);
    await until(() => calls.length === 1, 'the needs-input banner');
    expect(calls).toEqual([shown(threadId, 'needs-input')]);

    const requestId = pendingRequestId(client, threadId);
    if (requestId === null) throw new Error('no pending request');
    client.respondPermission(threadId, requestId, { kind: 'selected', optionId: 'allow' });
    await until(() => turnsEnded(client, threadId) === 1, 'the turn to end');
    await until(() => calls.length === 3, 'the finished banner');

    expect(calls).toEqual([
      shown(threadId, 'needs-input'),
      withdrawn(threadId),
      shown(threadId, 'finished'),
    ]);
  }, 60_000);

  test('an unanswered request is replaced by a quiet "stopped waiting", and the turn ending says the agent stopped', async () => {
    const { client, calls } = await windowWatching({ permissionTimeoutMs: 300 });
    const { threadId } = await askingSession(client);
    await until(() => turnsEnded(client, threadId) === 1, 'the turn to end');

    expect(calls).toEqual([
      shown(threadId, 'needs-input'),
      shown(threadId, 'stopped-waiting'),
      shown(threadId, 'stopped-unanswered'),
    ]);
  }, 60_000);

  test("a focused window raises no banners, and an expiry it is looking at withdraws the request's banner", async () => {
    const { client, calls } = await windowWatching({
      permissionTimeoutMs: 300,
      focused: () => true,
    });
    const { threadId } = await askingSession(client);
    await until(() => turnsEnded(client, threadId) === 1, 'the turn to end');

    expect(calls).toEqual([withdrawn(threadId)]);
  }, 60_000);

  test('a request that arrived while the window was focused still says the agent stopped waiting once the person left', async () => {
    let focused = true;
    const { client, calls } = await windowWatching({
      permissionTimeoutMs: 1_000,
      focused: () => focused,
    });
    const { threadId } = await askingSession(client);
    focused = false;
    await until(() => turnsEnded(client, threadId) === 1, 'the turn to end');

    expect(calls).toEqual([
      shown(threadId, 'stopped-waiting'),
      shown(threadId, 'stopped-unanswered'),
    ]);
  }, 60_000);

  const personEnds: ReadonlyArray<{
    readonly name: string;
    readonly end: (client: AgentThreadClient, threadId: string) => void;
    readonly turns: number;
    readonly after: (threadId: string) => readonly BannerCall[];
  }> = [
    {
      name: 'cancels the turn',
      end: (client, threadId) => client.cancel(threadId),
      turns: 1,
      after: () => [],
    },
    {
      name: 'sends a new message',
      end: (client, threadId) => client.steer(threadId, 'carry on without asking'),
      turns: 2,
      after: (threadId) => [shown(threadId, 'finished')],
    },
  ];

  for (const { name, end, turns, after } of personEnds) {
    test(`when the person ${name}, the request's banner is withdrawn and the turn they ended raises nothing`, async () => {
      const { client, calls } = await windowWatching({});
      const { threadId } = await askingSession(client);
      await until(() => calls.length === 1, 'the needs-input banner');
      end(client, threadId);
      await until(() => turnsEnded(client, threadId) === turns, 'the turns to end');

      expect(calls).toEqual([
        shown(threadId, 'needs-input'),
        withdrawn(threadId),
        ...after(threadId),
      ]);
      expect(client.getThreadStoppedWaiting(threadId)).toBe(false);
    }, 60_000);
  }

  test('closing a waiting session in this window withdraws its banner and raises no failure', async () => {
    const { client, calls } = await windowWatching({});
    const { threadId } = await askingSession(client);
    await until(() => calls.length === 1, 'the needs-input banner');
    client.closeThread(threadId);
    await until(() => client.getThread(threadId)?.info.archived === true, 'the session to close');

    expect(calls).toEqual([shown(threadId, 'needs-input'), withdrawn(threadId)]);
  }, 60_000);

  test('a waiting session closed from another window withdraws the banner here and raises no failure', async () => {
    const { client, calls } = await windowWatching({});
    const { threadId } = await askingSession(client);
    await until(() => calls.length === 1, 'the needs-input banner');
    const elsewhere = host?.connect();
    if (elsewhere === undefined) throw new Error('no agent host');
    await until(
      () => elsewhere.getThread(threadId) !== null,
      'the other window to see the session',
    );
    elsewhere.closeThread(threadId);
    await until(() => client.getThread(threadId)?.info.archived === true, 'the session to close');

    expect(calls).toEqual([shown(threadId, 'needs-input'), withdrawn(threadId)]);
  }, 60_000);

  test('a session started from a comment raises its finished banner like any other', async () => {
    const { client, calls } = await windowWatching({});
    const info = await client.createThread({
      agent: { source: 'custom', id: QUICK_AGENT.id },
      prompt: 'answer the comment',
      commentThreadId: 'comment-thread-1',
    });
    await until(() => turnsEnded(client, info.threadId) === 1, 'the turn to end');

    expect(client.getThread(info.threadId)?.info.commentThreadId).toBe('comment-thread-1');
    expect(calls).toEqual([shown(info.threadId, 'finished')]);
  }, 60_000);

  test('an agent that dies mid-turn raises one "failed" banner', async () => {
    const { client, calls } = await windowWatching({});
    const info = await client.createThread({
      agent: { source: 'custom', id: CRASHING_AGENT.id },
      prompt: 'do the work',
    });
    await until(() => calls.length > 0, 'the failure banner');
    await until(
      () => host?.manager.getInfo(info.threadId)?.status === 'error',
      'the session to report the failure',
    );

    expect(calls).toEqual([shown(info.threadId, 'failed')]);
  }, 60_000);

  test('a reconnect does not repeat a banner, and later events still arrive', async () => {
    const { client, calls } = await windowWatching({});
    const { threadId } = await askingSession(client);
    await until(() => calls.length === 1, 'the needs-input banner');
    const agentHost = host;
    if (agentHost === null) throw new Error('no agent host');
    const mark = agentHost.deliveredFrames.length;
    agentHost.dropConnections();
    await until(
      () =>
        agentHost.deliveredFrames
          .slice(mark)
          .some((frame) => frame.op === 'subscribed' && frame.threadId === threadId),
      'the window to resubscribe',
    );
    const requestId = pendingRequestId(client, threadId);
    if (requestId === null) throw new Error('no pending request');
    client.respondPermission(threadId, requestId, { kind: 'selected', optionId: 'allow' });
    await until(() => turnsEnded(client, threadId) === 1, 'the turn to end');

    expect(calls).toEqual([
      shown(threadId, 'needs-input'),
      withdrawn(threadId),
      shown(threadId, 'finished'),
    ]);
  }, 60_000);

  test('a reloaded window replays the session without raising anything and still shows it stopped waiting', async () => {
    const { client } = await windowWatching({ permissionTimeoutMs: 300 });
    const { threadId } = await askingSession(client);
    await until(() => turnsEnded(client, threadId) === 1, 'the turn to end');
    expect(client.getThreadStoppedWaiting(threadId)).toBe(true);

    const reloaded = host?.connect();
    if (reloaded === undefined) throw new Error('no agent host');
    const replay = recordingNotifications();
    stops.push(
      startAgentSessionBanners({
        source: reloaded,
        notifications: replay.sink,
        isFocused: () => false,
      }),
    );
    await until(
      () => reloaded.getThread(threadId)?.lastSeq === client.getThread(threadId)?.lastSeq,
      'the replay',
    );

    expect(reloaded.getThread(threadId)?.events.length).toBeGreaterThan(0);
    expect(replay.calls).toEqual([]);
    expect(reloaded.getThreadStoppedWaiting(threadId)).toBe(true);
  }, 60_000);

  test('a reloaded window does not repeat the failure a session ended with', async () => {
    const { client, calls } = await windowWatching({});
    const info = await client.createThread({
      agent: { source: 'custom', id: CRASHING_AGENT.id },
      prompt: 'do the work',
    });
    await until(
      () => host?.manager.getInfo(info.threadId)?.status === 'error',
      'the session to report the failure',
    );
    await until(() => calls.length === 1, 'the failure banner');
    const last = client.getThread(info.threadId)?.events.at(-1);
    expect(last?.kind === 'status' ? last.status : last?.kind).toBe('error');

    const reloaded = host?.connect();
    if (reloaded === undefined) throw new Error('no agent host');
    const replay = recordingNotifications();
    stops.push(
      startAgentSessionBanners({
        source: reloaded,
        notifications: replay.sink,
        isFocused: () => false,
      }),
    );
    await until(
      () => reloaded.getThread(info.threadId)?.lastSeq === client.getThread(info.threadId)?.lastSeq,
      'the replay',
    );

    expect(replay.calls).toEqual([]);
  }, 60_000);

  test('a new message after an expiry clears "stopped waiting" and its turn finishes normally', async () => {
    const { client, calls } = await windowWatching({ permissionTimeoutMs: 300 });
    const { threadId } = await askingSession(client);
    await until(() => turnsEnded(client, threadId) === 1, 'the turn to end');
    expect(client.getThreadStoppedWaiting(threadId)).toBe(true);

    client.prompt(threadId, 'carry on without asking');
    await until(() => turnsEnded(client, threadId) === 2, 'the second turn to end');

    expect(client.getThreadStoppedWaiting(threadId)).toBe(false);
    expect(calls).toEqual([
      shown(threadId, 'needs-input'),
      shown(threadId, 'stopped-waiting'),
      shown(threadId, 'stopped-unanswered'),
      shown(threadId, 'finished'),
    ]);
  }, 60_000);

  test('a closed session is not marked stopped waiting, even when reopened from history', async () => {
    const { client } = await windowWatching({ permissionTimeoutMs: 300 });
    const { threadId } = await askingSession(client);
    await until(() => turnsEnded(client, threadId) === 1, 'the turn to end');
    expect(client.getThreadStoppedWaiting(threadId)).toBe(true);
    const lastSeq = client.getThread(threadId)?.lastSeq ?? -1;

    client.closeThread(threadId);
    await until(() => client.getThread(threadId)?.info.archived === true, 'the session to close');
    client.openArchivedThread(threadId);
    await until(
      () => (client.getThread(threadId)?.lastSeq ?? -1) > lastSeq,
      'the closed session to replay',
    );

    expect(client.getThreadStoppedWaiting(threadId)).toBe(false);
  }, 60_000);

  test('with two requests open at once, the banner stays until both are answered', async () => {
    const { client, calls } = await windowWatching({});
    const info = await client.createThread({
      agent: { source: 'custom', id: ASKING_AGENT.id },
      prompt: 'ask twice at once',
    });
    const threadId = info.threadId;
    await until(() => openRequests(client, threadId).length === 2, 'both requests');
    const [first, second] = openRequests(client, threadId);
    if (first === undefined || second === undefined) throw new Error('two requests expected');
    client.respondPermission(threadId, first, { kind: 'selected', optionId: 'allow' });
    await until(() => openRequests(client, threadId).length === 1, 'the first answer');
    expect(calls).toEqual([shown(threadId, 'needs-input')]);

    client.respondPermission(threadId, second, { kind: 'selected', optionId: 'allow' });
    await until(() => turnsEnded(client, threadId) === 1, 'the turn to end');

    expect(calls).toEqual([
      shown(threadId, 'needs-input'),
      withdrawn(threadId),
      shown(threadId, 'finished'),
    ]);
  }, 60_000);

  test('after one request expired, answering the next one clears "stopped waiting" but the turn still says the agent stopped', async () => {
    const { client, calls } = await windowWatching({ permissionTimeoutMs: 800 });
    const info = await client.createThread({
      agent: { source: 'custom', id: ASKING_AGENT.id },
      prompt: 'ask twice in turn',
    });
    const threadId = info.threadId;
    await until(() => requestsSeen(client, threadId) === 2, 'the second request');
    expect(client.getThreadStoppedWaiting(threadId)).toBe(false);
    const second = pendingRequestId(client, threadId);
    if (second === null) throw new Error('no second request');
    client.respondPermission(threadId, second, { kind: 'selected', optionId: 'allow' });
    await until(() => turnsEnded(client, threadId) === 1, 'the turn to end');

    expect(calls).toEqual([
      shown(threadId, 'needs-input'),
      shown(threadId, 'stopped-waiting'),
      shown(threadId, 'needs-input'),
      withdrawn(threadId),
      shown(threadId, 'stopped-unanswered'),
    ]);
    expect(client.getThreadStoppedWaiting(threadId)).toBe(false);
  }, 60_000);

  const actsAfterExpiry: ReadonlyArray<{
    readonly name: string;
    readonly act: (client: AgentThreadClient, threadId: string) => void;
    readonly turns: number;
    readonly after: (threadId: string) => readonly BannerCall[];
  }> = [
    {
      name: 'sends a new message, the turn they ended raises nothing',
      act: (client, threadId) => client.steer(threadId, 'carry on without asking'),
      turns: 2,
      after: (threadId) => [shown(threadId, 'finished')],
    },
    {
      name: 'cancels the turn, the turn they ended raises nothing',
      act: (client, threadId) => client.cancel(threadId),
      turns: 1,
      after: () => [],
    },
    {
      name: 'dismisses only the next request, the turn still says the agent stopped',
      act: (client, threadId) => {
        const second = pendingRequestId(client, threadId);
        if (second === null) throw new Error('no second request');
        client.respondPermission(threadId, second, { kind: 'cancelled' });
      },
      turns: 1,
      after: (threadId) => [shown(threadId, 'stopped-unanswered')],
    },
  ];

  for (const { name, act: end, turns, after } of actsAfterExpiry) {
    test(`after one request expired and the person ${name}`, async () => {
      const { client, calls } = await windowWatching({ permissionTimeoutMs: 800 });
      const info = await client.createThread({
        agent: { source: 'custom', id: ASKING_AGENT.id },
        prompt: 'ask twice in turn',
      });
      const threadId = info.threadId;
      await until(() => requestsSeen(client, threadId) === 2, 'the second request');
      end(client, threadId);
      await until(() => turnsEnded(client, threadId) === turns, 'the turns to end');

      expect(calls).toEqual([
        shown(threadId, 'needs-input'),
        shown(threadId, 'stopped-waiting'),
        shown(threadId, 'needs-input'),
        withdrawn(threadId),
        ...after(threadId),
      ]);
    }, 60_000);
  }

  test('the person cancelling a working turn raises nothing', async () => {
    const { client, calls } = await windowWatching({});
    const info = await client.createThread({
      agent: { source: 'custom', id: ASKING_AGENT.id },
      prompt: 'work until cancelled',
    });
    await until(
      () => client.getThread(info.threadId)?.info.status === 'running',
      'the agent to start working',
    );
    client.cancel(info.threadId);
    await until(() => turnsEnded(client, info.threadId) === 1, 'the turn to end');

    expect(calls).toEqual([]);
  }, 60_000);

  test('closing a session after one of its requests expired ends the turn without a banner', async () => {
    host = await startRealAgentHost({
      agents: [ASKING_AGENT],
      permissionTimeoutMs: 800,
      brainSkillSourceDir: null,
    });
    const manager = host.manager;
    const info = await manager.createThread({
      agent: { source: 'custom', id: ASKING_AGENT.id },
      prompt: 'ask twice in turn',
    });
    const produced: ThreadEvent[] = [];
    await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
      if (frame.op === 'event') produced.push(frame.event);
      if (frame.op === 'events') produced.push(...frame.events);
    });
    await until(
      () => produced.filter((event) => event.kind === 'permission_request').length === 2,
      'the second request',
    );
    await manager.closeThread(info.threadId);
    await until(
      () => produced.some((event) => event.kind === 'status' && event.status === 'exited'),
      'the close to be recorded',
    );

    const banners: AgentSessionBannerChange[] = [];
    new AgentSessionSignalTracker().sync(produced, (_index, change) => banners.push(change));
    expect(banners).toEqual([
      { kind: 'raise', state: 'needs-input' },
      { kind: 'raise', state: 'stopped-waiting' },
      { kind: 'raise', state: 'needs-input' },
      { kind: 'withdraw' },
    ]);
  }, 60_000);

  test('an agent that dies while idle after finishing raises "failed" after "finished"', async () => {
    const { client, calls } = await windowWatching({});
    const info = await client.createThread({
      agent: { source: 'custom', id: CRASHING_AGENT.id },
      prompt: 'exit after finishing',
    });
    await until(
      () => host?.manager.getInfo(info.threadId)?.status === 'exited',
      'the agent to exit',
    );
    await until(() => calls.length === 2, 'the failure banner');

    expect(calls).toEqual([shown(info.threadId, 'finished'), shown(info.threadId, 'failed')]);
  }, 60_000);
});
