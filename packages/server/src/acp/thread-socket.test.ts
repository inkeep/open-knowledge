import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hocuspocus } from '@hocuspocus/server';
import type {
  ThreadEvent,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, describe, expect, onTestFailed, onTestFinished, test, vi } from 'vitest';
import WebSocket from 'ws';
import type { AgentSessionManager } from '../agent-sessions.ts';
import { createCollaborationHost } from '../collaboration-host.ts';
import { getLogger, PinoLogger } from '../logger.ts';
import { getMetrics } from '../metrics.ts';
import { logsCurrentPath } from '../telemetry-file-sink.ts';
import { type AgentHostServer, startAgentHostServer } from './agent-host-server.ts';
import type { SettledOpen } from './open-timeline.ts';
import { AcpRegistry } from './registry.ts';
import { AcpThreadManager, type AcpThreadManagerOptions, ThreadOpError } from './thread-manager.ts';
import { attachAcpThreadSocket } from './thread-socket.ts';

const log = getLogger('acp-thread-socket-test');

const fakeSessionManager = {
  getSession: async () => {
    throw new Error('fixture agents never use client fs');
  },
  closeAllForAgent: async () => {},
} as unknown as AgentSessionManager;

let dirs: string[] = [];
let managers: AcpThreadManager[] = [];
let hosts: AgentHostServer[] = [];
let outstanding: Promise<unknown>[] = [];
let draining = false;
function tracked<T>(start: () => Promise<T>): Promise<T> {
  if (draining) throw new Error('the test already ended, so it starts no new work');
  const work = start();
  outstanding.push(work);
  return work;
}
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'acp-socket-test-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  draining = true;
  await Promise.allSettled(hosts.map((host) => host.close()));
  hosts = [];
  await Promise.allSettled(managers.map((m) => m.destroy()));
  managers = [];
  await Promise.allSettled(outstanding);
  outstanding = [];
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
  draining = false;
});

function writeFixtureAgent(
  localDir: string,
  caps: string,
  extraEnv?: Record<string, string>,
): void {
  const agentPath = join(localDir, 'fixture-agent.mjs');
  writeFileSync(
    agentPath,
    `
const caps = (process.env.FAKE_CAPS ?? '').split(',').filter(Boolean);
if (caps.includes('exit-on-start')) process.exit(1);
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf('\\n');
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\\n');
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
    if (msg.method === 'initialize') {
      const agentCapabilities = {};
      if (caps.includes('resume')) agentCapabilities.sessionCapabilities = { resume: {} };
      if (caps.includes('echo-blocks')) agentCapabilities.promptCapabilities = { embeddedContext: true, image: caps.includes('images') };
      const authMethods = caps.includes('terminal-login')
        ? [{ id: 'cli-login', name: 'CLI login', type: 'terminal', args: ['login'], env: { FROM_METHOD: '1' } }]
        : undefined;
      reply({ protocolVersion: 1, agentCapabilities, ...(authMethods ? { authMethods } : {}) });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 'sess-fixed' });
    } else if (msg.method === 'session/prompt') {
      if (caps.includes('fail-marked') && JSON.stringify(msg.params.prompt).includes('FAIL THIS TURN')) {
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'fixture prompt failure' } });
        continue;
      }
      if (caps.includes('echo-blocks')) {
        write({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: msg.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'blocks:' + JSON.stringify(msg.params.prompt) },
            },
          },
        });
      }
      if (caps.includes('gate-prompt')) {
        (async () => {
          const fs = await import('node:fs');
          while (!fs.existsSync(process.env.FAKE_RELEASE)) {
            await new Promise((r) => setTimeout(r, 20));
          }
          reply({ stopReason: 'end_turn' });
        })();
      } else {
        reply({ stopReason: 'end_turn' });
      }
    } else if (msg.method === 'session/resume') {
      reply({});
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([
      {
        id: 'fixture',
        name: 'Fixture',
        command: 'node',
        args: [agentPath],
        env: { FAKE_CAPS: caps, ...extraEnv },
      },
    ]),
  );
}

interface FakeSocket {
  frames: ThreadServerFrame[];
  emit(raw: string): void;
  close(): void;
  nextFrame<T extends ThreadServerFrame['op']>(
    op: T,
    matches?: (frame: Extract<ThreadServerFrame, { op: T }>) => boolean,
  ): Promise<Extract<ThreadServerFrame, { op: T }>>;
  awaitFrame<T extends ThreadServerFrame['op']>(
    op: T,
    ms?: number,
  ): Promise<Extract<ThreadServerFrame, { op: T }>>;
}

function attachFakeSocket(manager: AcpThreadManager): FakeSocket {
  const frames: ThreadServerFrame[] = [];
  const frameListeners = new Set<(frame: ThreadServerFrame) => void>();
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const ws = {
    send(data: string) {
      frames.push(JSON.parse(data) as ThreadServerFrame);
      for (const listener of frameListeners) listener(frames[frames.length - 1]);
    },
    close() {},
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
  };
  attachAcpThreadSocket(ws, manager, log);
  return {
    frames,
    emit: (raw) => {
      for (const l of listeners.get('message') ?? []) l(raw);
    },
    close: () => {
      for (const l of listeners.get('close') ?? []) l();
      frameListeners.clear();
    },
    nextFrame: (op, matches) =>
      new Promise((resolve, reject) => {
        let settled = false;
        const listener = (frame: ThreadServerFrame) => {
          if (frame.op === 'error' && op !== 'error') {
            settled = true;
            frameListeners.delete(listener);
            reject(new Error(`${frame.code}: ${frame.message}`));
            return;
          }
          if (frame.op !== op) return;
          const matched = frame as Extract<ThreadServerFrame, { op: typeof op }>;
          if (matches !== undefined && !matches(matched)) return;
          settled = true;
          frameListeners.delete(listener);
          resolve(matched);
        };
        frameListeners.add(listener);
        onTestFailed(() => {
          if (settled) return;
          throw new Error(
            `no ${matches === undefined ? '' : 'matching '}'${op}' frame; saw: ${frames.map((f) => f.op).join(',')}`,
          );
        });
      }),
    awaitFrame: async (op, ms = 20_000) => {
      const deadline = Date.now() + ms;
      let cursor = 0;
      for (;;) {
        for (; cursor < frames.length; cursor++) {
          const frame = frames[cursor];
          if (frame.op === op) {
            cursor++;
            // biome-ignore lint/suspicious/noExplicitAny: op-narrowed by the guard above
            return frame as any;
          }
        }
        if (Date.now() > deadline) {
          throw new Error(`no '${op}' frame; saw: ${frames.map((f) => f.op).join(',')}`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    },
  };
}

function makeManager(
  contentDir: string,
  localDir: string,
  logger = log,
  extra: Pick<
    AcpThreadManagerOptions,
    | 'idleReapMs'
    | 'agentCapabilities'
    | 'onThreadCreate'
    | 'onSessionEnd'
    | 'resolveCloudMcp'
    | 'readDocText'
    | 'resolveLoginShellPath'
    | 'onOpenSettled'
  > = {},
): AcpThreadManager {
  const manager = new AcpThreadManager({
    ...extra,
    attachmentSources: 'project',
    contentDir,
    localDir,
    projectSkillSourceDir: null,
    testAgentsFile: join(localDir, 'acp-agents.json'),
    globalDir: null,
    registry: new AcpRegistry({
      localDir,
      log: logger,
      fetchImpl: (async () => {
        throw new Error('offline test');
      }) as typeof fetch,
    }),
    sessionManager: fakeSessionManager,
    isExcludedPath: () => false,
    isIgnoredPath: () => false,
    log: logger,
    resolveLoginShellPath: extra.resolveLoginShellPath ?? (async () => null),
  });
  managers.push(manager);
  return manager;
}

async function waitStatus(
  manager: AcpThreadManager,
  threadId: string,
  status: string,
  ms = 15_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (manager.getInfo(threadId)?.status !== status) {
    if (Date.now() > deadline) {
      throw new Error(`status never became ${status}: ${manager.getInfo(threadId)?.status}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('/collab/thread socket — history ops', () => {
  test('resume round-trips as a resumed frame; delete refuses live and applies archived', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, 'resume');
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);

    socket.emit(
      JSON.stringify({ op: 'create', reqId: 'c1', agent: { source: 'custom', id: 'fixture' } }),
    );
    const created = await socket.awaitFrame('created');
    const threadId = created.info.threadId;
    await waitStatus(manager, threadId, 'ready');

    socket.emit(JSON.stringify({ op: 'prompt', threadId, reqId: 'p0', content: 'hello' }));
    await waitStatus(manager, threadId, 'ready');

    socket.emit(JSON.stringify({ op: 'delete', threadId }));
    const err1 = await socket.awaitFrame('error');
    expect(err1.code).toBe('not-ready');
    expect(manager.getInfo(threadId)).toBeDefined();

    socket.emit(JSON.stringify({ op: 'close', threadId }));
    const threadsAfterClose = await socket.awaitFrame('threads');
    expect(threadsAfterClose.threads[0]?.archived).toBe(true);

    socket.emit(JSON.stringify({ op: 'subscribe', threadId, sinceSeq: 0 }));
    await socket.awaitFrame('subscribed');
    socket.emit(JSON.stringify({ op: 'resume', threadId, reqId: 'r1', prompt: 'go' }));
    const resumed = await socket.awaitFrame('resumed');
    expect(resumed.reqId).toBe('r1');
    expect(resumed.info.archived).toBe(false);
    const resumedAt = socket.frames.indexOf(resumed);
    const echoAt = socket.frames.findIndex(
      (f) =>
        f.op === 'events' && f.events.some((e) => e.kind === 'user_message' && e.content === 'go'),
    );
    expect(echoAt).toBeGreaterThanOrEqual(0);
    expect(echoAt).toBeLessThan(resumedAt);
    await waitStatus(manager, threadId, 'ready');

    socket.emit(JSON.stringify({ op: 'close', threadId }));
    await waitStatus(manager, threadId, 'exited');
    socket.emit(JSON.stringify({ op: 'delete', threadId }));
    const deadline = Date.now() + 10_000;
    for (;;) {
      const listFrames = socket.frames.filter(
        (f): f is Extract<ThreadServerFrame, { op: 'threads' }> => f.op === 'threads',
      );
      const last = listFrames[listFrames.length - 1];
      if (listFrames.length >= 2 && last?.threads.length === 0) break;
      if (Date.now() > deadline) throw new Error('delete never refreshed the list');
      await new Promise((r) => setTimeout(r, 25));
    }
    socket.close();
  }, 45_000);

  test('a refused delete names its reason and keeps the chat subscribed', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, '');
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);

    socket.emit(
      JSON.stringify({ op: 'create', reqId: 'c1', agent: { source: 'custom', id: 'fixture' } }),
    );
    const threadId = (await socket.awaitFrame('created')).info.threadId;
    await socket.awaitFrame('subscribed');
    await waitStatus(manager, threadId, 'ready');

    socket.emit(JSON.stringify({ op: 'delete', threadId, reqId: 'd1' }));
    const refused = await socket.awaitFrame('error');
    expect(refused).toMatchObject({ code: 'not-ready', reason: 'not-archived', reqId: 'd1' });

    const seen = socket.frames.length;
    await manager.renameThread(threadId, 'Still watched');
    expect(
      socket.frames
        .slice(seen)
        .some((frame) => frame.op === 'info' && frame.info.title === 'Still watched'),
    ).toBe(true);
    socket.close();
  }, 45_000);

  test('a socket that closes while its chat is created leaves the chat unwatched, so the idle reaper can close it', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, '');
    const manager = makeManager(tmp(), localDir, log, { idleReapMs: 0 });
    await manager.init();
    const socket = attachFakeSocket(manager);

    socket.emit(
      JSON.stringify({ op: 'create', reqId: 'c1', agent: { source: 'custom', id: 'fixture' } }),
    );
    socket.close();
    const threadId = (await socket.awaitFrame('created')).info.threadId;
    await waitStatus(manager, threadId, 'ready');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(socket.frames.some((frame) => frame.op === 'subscribed')).toBe(false);

    await vi.waitFor(
      () => expect(manager.getInfo(threadId)?.lastActivityAt).toBeLessThan(Date.now()),
      { timeout: 1000 },
    );
    (manager as unknown as { reapIdleThreads: () => void }).reapIdleThreads();
    await vi.waitFor(() => expect(manager.getInfo(threadId)).toBeUndefined(), {
      timeout: 10_000,
    });
  }, 45_000);

  test('resume-unsupported surfaces as an error frame with the reqId', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, '');
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);

    socket.emit(
      JSON.stringify({ op: 'create', reqId: 'c1', agent: { source: 'custom', id: 'fixture' } }),
    );
    const created = await socket.awaitFrame('created');
    const threadId = created.info.threadId;
    await waitStatus(manager, threadId, 'ready');
    socket.emit(JSON.stringify({ op: 'prompt', threadId, reqId: 'p0', content: 'hello' }));
    await waitStatus(manager, threadId, 'ready');
    socket.emit(JSON.stringify({ op: 'close', threadId }));
    await socket.awaitFrame('threads');

    socket.emit(JSON.stringify({ op: 'resume', threadId, reqId: 'r9' }));
    const err = await socket.awaitFrame('error');
    expect(err.code).toBe('resume-unsupported');
    expect(err.reqId).toBe('r9');
    expect(manager.getInfo(threadId)?.archived).toBe(true);
    socket.close();
  }, 45_000);

  test('retry on a healthy thread answers the reqId with not-ready', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, '');
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);

    socket.emit(
      JSON.stringify({ op: 'create', reqId: 'c1', agent: { source: 'custom', id: 'fixture' } }),
    );
    const created = await socket.awaitFrame('created');
    const threadId = created.info.threadId;
    await waitStatus(manager, threadId, 'ready');

    socket.emit(JSON.stringify({ op: 'retry', threadId, reqId: 'rt1' }));
    const err = await socket.awaitFrame('error');
    expect(err.code).toBe('not-ready');
    expect(err.reason).toBe('not-failed');
    expect(err.reqId).toBe('rt1');
    socket.close();
  }, 45_000);

  test('a context window change is not a frame the agent host understands', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, '');
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);

    socket.emit(
      JSON.stringify({ op: 'create', reqId: 'c1', agent: { source: 'custom', id: 'fixture' } }),
    );
    const created = await socket.awaitFrame('created');
    const threadId = created.info.threadId;
    await waitStatus(manager, threadId, 'ready');

    socket.emit(
      JSON.stringify({ op: 'set_context_window', threadId, reqId: 'cw1', tokens: 272_000 }),
    );
    const err = await socket.awaitFrame('error');
    expect(err).toMatchObject({ code: 'bad-frame', reqId: 'cw1' });
    expect(manager.getInfo(threadId)?.status).toBe('ready');
    socket.close();
  }, 45_000);

  test('authenticate on a healthy thread answers the reqId with not-ready', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, '');
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);

    socket.emit(
      JSON.stringify({ op: 'create', reqId: 'c1', agent: { source: 'custom', id: 'fixture' } }),
    );
    const created = await socket.awaitFrame('created');
    const threadId = created.info.threadId;
    await waitStatus(manager, threadId, 'ready');

    socket.emit(
      JSON.stringify({ op: 'authenticate', threadId, reqId: 'au1', methodId: 'test_login' }),
    );
    const err = await socket.awaitFrame('error');
    expect(err.code).toBe('not-ready');
    expect(err.reqId).toBe('au1');
    socket.close();
  }, 45_000);

  test('terminal_auth_launch answers the reqId with the composed launch, and refuses an unknown method', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, 'terminal-login');
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);

    socket.emit(
      JSON.stringify({ op: 'create', reqId: 'c1', agent: { source: 'custom', id: 'fixture' } }),
    );
    const created = await socket.awaitFrame('created');
    const threadId = created.info.threadId;
    await waitStatus(manager, threadId, 'ready');

    socket.emit(
      JSON.stringify({ op: 'terminal_auth_launch', threadId, reqId: 'tl1', methodId: 'cli-login' }),
    );
    const ready = await socket.awaitFrame('terminal_auth_launch_ready');
    expect(ready.reqId).toBe('tl1');
    expect(ready.launch).toMatchObject({
      executable: 'node',
      args: [join(localDir, 'fixture-agent.mjs'), 'login'],
      env: { FAKE_CAPS: 'terminal-login', FROM_METHOD: '1' },
      pathPrepend: [],
    });

    socket.emit(
      JSON.stringify({ op: 'terminal_auth_launch', threadId, reqId: 'tl2', methodId: 'missing' }),
    );
    const err = await socket.awaitFrame('error');
    expect(err.code).toBe('not-ready');
    expect(err.reqId).toBe('tl2');
    socket.close();
  }, 45_000);

  test('rename round-trips live and archived; a manual title survives first-prompt adoption', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, '');
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);
    const createdFrame = socket.nextFrame('created');
    const readyFrame = socket.nextFrame('info', (frame) => frame.info.status === 'ready');

    socket.emit(
      JSON.stringify({ op: 'create', reqId: 'c1', agent: { source: 'custom', id: 'fixture' } }),
    );
    const [created] = await Promise.all([createdFrame, readyFrame]);
    const threadId = created.info.threadId;

    const liveRename = socket.nextFrame('info');
    socket.emit(JSON.stringify({ op: 'rename', threadId, title: 'Roadmap rewrite' }));
    expect((await liveRename).info.title).toBe('Roadmap rewrite');

    const firstTurn = socket.nextFrame('events', (frame) =>
      frame.events.some((event) => event.kind === 'turn_ended'),
    );
    socket.emit(JSON.stringify({ op: 'prompt', threadId, reqId: 'p1', content: 'do the thing' }));
    await firstTurn;
    expect(manager.getInfo(threadId)?.title).toBe('Roadmap rewrite');

    const closed = socket.nextFrame('threads');
    socket.emit(JSON.stringify({ op: 'close', threadId }));
    await closed;
    const lastActivityAt = manager.getInfo(threadId)?.lastActivityAt;
    const archivedRename = socket.nextFrame('info');
    socket.emit(JSON.stringify({ op: 'rename', threadId, title: 'Archived and renamed' }));
    expect((await archivedRename).info.title).toBe('Archived and renamed');
    expect(manager.getInfo(threadId)?.archived).toBe(true);
    expect(manager.getInfo(threadId)?.lastActivityAt).toBe(lastActivityAt);

    const unknownThread = socket.nextFrame('error');
    socket.emit(JSON.stringify({ op: 'rename', threadId: 'nope', title: 'x' }));
    const err = await unknownThread;
    expect(err.code).toBe('unknown-thread');
    socket.close();
  }, 45_000);

  test.each(['fresh', 'same'])(
    'archived subscribe replays the transcript through the %s socket',
    async (connection) => {
      const localDir = tmp();
      writeFixtureAgent(localDir, 'resume');
      const manager = makeManager(tmp(), localDir);
      await manager.init();
      const socket = attachFakeSocket(manager);

      socket.emit(
        JSON.stringify({
          op: 'create',
          reqId: 'c1',
          agent: { source: 'custom', id: 'fixture' },
          prompt: 'hello world',
        }),
      );
      const created = await socket.awaitFrame('created');
      const threadId = created.info.threadId;
      await waitStatus(manager, threadId, 'ready');
      await manager.closeThread(threadId);

      const viewer = connection === 'same' ? socket : attachFakeSocket(manager);
      const subscribed = viewer.nextFrame('subscribed');
      const replay = viewer.nextFrame('events');
      viewer.emit(JSON.stringify({ op: 'subscribe', threadId, sinceSeq: 0 }));
      await subscribed;
      const events = await replay;
      expect(events.fromSeq).toBe(0);
      const deadline = Date.now() + 10_000;
      for (;;) {
        const all = viewer.frames
          .filter((f): f is Extract<ThreadServerFrame, { op: 'events' }> => f.op === 'events')
          .flatMap((f) => f.events);
        if (all.some((e) => e.kind === 'user_message' && e.content === 'hello world')) break;
        if (Date.now() > deadline) throw new Error('replay never delivered the user message');
        await new Promise((r) => setTimeout(r, 25));
      }
      socket.close();
      viewer.close();
    },
    45_000,
  );

  test('a chat started for a comment thread lists that thread after it is archived and the app restarts', async () => {
    const localDir = tmp();
    const contentDir = tmp();
    writeFixtureAgent(localDir, 'resume');
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);
    const createdFrame = socket.nextFrame('created');
    const readyFrame = socket.nextFrame('info', (frame) => frame.info.status === 'ready');

    socket.emit(
      JSON.stringify({
        op: 'create',
        reqId: 'c1',
        agent: { source: 'custom', id: 'fixture' },
        commentThreadId: 'comment-thread-7',
      }),
    );
    const [created] = await Promise.all([createdFrame, readyFrame]);
    const threadId = created.info.threadId;
    expect(created.info.commentThreadId).toBe('comment-thread-7');

    const firstTurn = socket.nextFrame('events', (frame) =>
      frame.events.some((event) => event.kind === 'turn_ended'),
    );
    socket.emit(JSON.stringify({ op: 'prompt', threadId, reqId: 'p1', content: 'tighten it' }));
    await firstTurn;

    const closed = socket.nextFrame('threads');
    socket.emit(JSON.stringify({ op: 'close', threadId }));
    expect((await closed).threads.find((t) => t.threadId === threadId)).toMatchObject({
      archived: true,
      commentThreadId: 'comment-thread-7',
    });
    socket.close();

    const restarted = makeManager(contentDir, localDir);
    await restarted.init();
    const viewer = attachFakeSocket(restarted);
    const listed = viewer.nextFrame('threads');
    viewer.emit(JSON.stringify({ op: 'list' }));
    expect((await listed).threads.find((t) => t.threadId === threadId)).toMatchObject({
      archived: true,
      commentThreadId: 'comment-thread-7',
    });
    viewer.close();
  }, 45_000);
});

describe('/collab/thread socket: a create sent again with its submission id', () => {
  const FIRST_SEND = '5f0c2a0e-6c1d-4f6e-9a57-0c9b7a1d2e3f';
  const OTHER_SEND = '0b7e1c52-3d7a-4c0f-8f3e-6a1d9c2b4e5f';
  const fixture = { source: 'custom', id: 'fixture' };

  function createFrame(reqId: string, extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ op: 'create', reqId, agent: fixture, ...extra });
  }

  function eventsIn(frames: readonly ThreadServerFrame[]): ThreadEvent[] {
    return frames.flatMap((frame) =>
      frame.op === 'events' ? frame.events : frame.op === 'event' ? [frame.event] : [],
    );
  }

  function userMessages(events: readonly ThreadEvent[]): string[] {
    return events.flatMap((event) => (event.kind === 'user_message' ? [event.content] : []));
  }

  function promptsTheAgentAnswered(events: readonly ThreadEvent[]): number {
    return JSON.stringify(events).split('blocks:').length - 1;
  }

  async function transcript(manager: AcpThreadManager, threadId: string): Promise<ThreadEvent[]> {
    const frames: ThreadServerFrame[] = [];
    const sink = (frame: ThreadServerFrame): void => {
      frames.push(frame);
    };
    await manager.subscribe(threadId, 0, sink);
    manager.unsubscribe(threadId, sink);
    return eventsIn(frames);
  }

  type CreateReply = Extract<ThreadServerFrame, { op: 'created' | 'error' }>;

  function replyTo(socket: FakeSocket, reqId: string, ms = 15_000): Promise<CreateReply> {
    return vi.waitFor(
      () => {
        const reply = socket.frames.find(
          (frame): frame is CreateReply =>
            (frame.op === 'created' || frame.op === 'error') && frame.reqId === reqId,
        );
        if (reply === undefined) {
          throw new Error(
            `no reply to ${reqId}; saw: ${socket.frames.map((frame) => frame.op).join(',')}`,
          );
        }
        return reply;
      },
      { timeout: ms },
    );
  }

  async function answerTo(
    socket: FakeSocket,
    reqId: string,
  ): Promise<Extract<ThreadServerFrame, { op: 'created' }>> {
    const reply = await replyTo(socket, reqId);
    if (reply.op === 'error') {
      throw new Error(`${reqId} was refused: ${reply.code}: ${reply.message}`);
    }
    return reply;
  }

  async function startedManager(caps = ''): Promise<AcpThreadManager> {
    const localDir = tmp();
    writeFixtureAgent(localDir, caps);
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    return manager;
  }

  test('a socket that dropped before its answer gets the same chat from a second socket, and the agent gets the message once', async () => {
    const manager = await startedManager('echo-blocks');
    const dropped = attachFakeSocket(manager);
    dropped.emit(createFrame('c1', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
    dropped.close();
    await vi.waitFor(() => expect(manager.listThreads()).toHaveLength(1), { timeout: 10_000 });
    const first = manager.listThreads()[0]?.threadId;

    const reconnected = attachFakeSocket(manager);
    reconnected.emit(
      createFrame('c2', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }),
    );
    const answer = await reconnected.awaitFrame('created', 10_000);

    expect(answer.reqId).toBe('c2');
    expect(answer.info.threadId).toBe(first);
    expect(manager.listThreads().map((info) => info.threadId)).toEqual([first]);
    await vi.waitFor(
      () =>
        expect(['installing', 'spawning'], 'the fixture agent is still starting').not.toContain(
          manager.getInfo(answer.info.threadId)?.status,
        ),
      { timeout: 15_000 },
    );
    await vi.waitFor(
      () =>
        expect(
          promptsTheAgentAnswered(eventsIn(reconnected.frames)),
          'the started agent did not answer the first message',
        ).toBe(1),
      { timeout: 15_000 },
    );
    await waitStatus(manager, answer.info.threadId, 'ready', 5_000);
    const saved = await transcript(manager, answer.info.threadId);
    expect(promptsTheAgentAnswered(saved)).toBe(1);
    expect(userMessages(saved)).toEqual(['summarize the notes']);
    reconnected.close();
  }, 75_000);

  test('a repeat that arrives while the first create is still starting answers both with one chat', async () => {
    const manager = await startedManager();
    const first = attachFakeSocket(manager);
    const second = attachFakeSocket(manager);
    first.emit(createFrame('c1', { submissionId: FIRST_SEND }));
    second.emit(createFrame('c2', { submissionId: FIRST_SEND }));

    const [one, two] = await Promise.all([
      first.awaitFrame('created'),
      second.awaitFrame('created'),
    ]);

    expect(two.info.threadId).toBe(one.info.threadId);
    expect(manager.listThreads()).toHaveLength(1);
    first.close();
    second.close();
  }, 45_000);

  test('creates with different submission ids, or with none, each make their own chat', async () => {
    const manager = await startedManager();
    const socket = attachFakeSocket(manager);
    const created: string[] = [];
    for (const [reqId, extra] of [
      ['c1', { submissionId: FIRST_SEND }],
      ['c2', { submissionId: OTHER_SEND }],
      ['c3', {}],
      ['c4', {}],
    ] as const) {
      socket.emit(createFrame(reqId, extra));
      const frame = await socket.nextFrame('created', (answer) => answer.reqId === reqId);
      created.push(frame.info.threadId);
    }

    expect(new Set(created).size).toBe(4);
    expect(manager.listThreads()).toHaveLength(4);
    socket.close();
  }, 45_000);

  test('a create that failed does not hold its submission id: the next attempt starts the chat', async () => {
    const manager = await startedManager();
    const socket = attachFakeSocket(manager);
    socket.emit(
      JSON.stringify({
        op: 'create',
        reqId: 'c1',
        submissionId: FIRST_SEND,
        agent: { source: 'custom', id: 'gone' },
      }),
    );
    const refused = await socket.awaitFrame('error');
    expect(refused).toMatchObject({ code: 'unknown-agent', reqId: 'c1' });

    socket.emit(createFrame('c2', { submissionId: FIRST_SEND }));
    const answer = await socket.nextFrame('created');

    expect(answer.reqId).toBe('c2');
    expect(manager.listThreads().map((info) => info.threadId)).toEqual([answer.info.threadId]);
    socket.close();
  }, 45_000);

  test('a repeat after its unused chat was closed and discarded is refused, and no second chat starts', async () => {
    const manager = await startedManager();
    const socket = attachFakeSocket(manager);
    socket.emit(createFrame('c1', { submissionId: FIRST_SEND }));
    const first = (await socket.awaitFrame('created')).info.threadId;
    await waitStatus(manager, first, 'ready');
    await manager.closeThread(first);
    expect(manager.getInfo(first)).toBeUndefined();

    socket.emit(createFrame('c2', { submissionId: FIRST_SEND }));

    expect(await replyTo(socket, 'c2')).toMatchObject({ op: 'error', code: 'unknown-thread' });
    expect(manager.listThreads()).toEqual([]);
    socket.close();
  }, 45_000);

  test('a repeat is answered with the first chat for ten minutes after that chat was created, then starts a new one', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const manager = await startedManager();
    const socket = attachFakeSocket(manager);
    socket.emit(createFrame('c1', { submissionId: FIRST_SEND }));
    const first = (await socket.awaitFrame('created')).info.threadId;

    vi.advanceTimersByTime(9 * 60_000);
    socket.emit(createFrame('c2', { submissionId: FIRST_SEND }));
    const inside = await socket.nextFrame('created', (frame) => frame.reqId === 'c2');
    expect(inside.info.threadId).toBe(first);

    vi.advanceTimersByTime(2 * 60_000);
    socket.emit(createFrame('c3', { submissionId: FIRST_SEND }));
    const outside = await socket.nextFrame('created', (frame) => frame.reqId === 'c3');
    expect(outside.info.threadId).not.toBe(first);
    expect(manager.listThreads()).toHaveLength(2);
    socket.close();
  }, 45_000);

  test('repeats that arrive while their unused chat is closing are refused after the close, and no second chat starts', async () => {
    const manager = await startedManager();
    const socket = attachFakeSocket(manager);
    socket.emit(createFrame('c1', { submissionId: FIRST_SEND }));
    const first = (await socket.awaitFrame('created')).info.threadId;
    await waitStatus(manager, first, 'ready');

    const closing = manager.closeThread(first);
    try {
      socket.emit(createFrame('c2', { submissionId: FIRST_SEND }));
      socket.emit(createFrame('c3', { submissionId: FIRST_SEND }));
      const refused = { op: 'error', code: 'unknown-thread' };
      expect(await replyTo(socket, 'c2')).toMatchObject(refused);
      expect(await replyTo(socket, 'c3')).toMatchObject(refused);
    } finally {
      await closing;
    }
    expect(manager.listThreads()).toEqual([]);
    socket.close();
  }, 60_000);

  async function chatWithAnAnsweredMessage(
    manager: AcpThreadManager,
    socket: FakeSocket,
  ): Promise<string> {
    socket.emit(createFrame('c1', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
    const first = (await socket.awaitFrame('created', 10_000)).info.threadId;
    await vi.waitFor(() => expect(promptsTheAgentAnswered(eventsIn(socket.frames))).toBe(1), {
      timeout: 15_000,
    });
    await waitStatus(manager, first, 'ready', 5_000);
    return first;
  }

  function subscriptionsTo(socket: FakeSocket, threadId: string): number {
    return socket.frames.filter((frame) => frame.op === 'subscribed' && frame.threadId === threadId)
      .length;
  }

  async function archivedChatWithUnreadableHistory(
    caps: string,
    onSessionEnd?: AcpThreadManagerOptions['onSessionEnd'],
  ): Promise<{ manager: AcpThreadManager; first: string }> {
    const localDir = tmp();
    writeFixtureAgent(localDir, caps);
    const manager = makeManager(tmp(), localDir, log, { onSessionEnd });
    await manager.init();
    const socket = attachFakeSocket(manager);
    const first = await chatWithAnAnsweredMessage(manager, socket);
    await manager.closeThread(first);
    socket.close();
    const logPath = join(localDir, 'threads', `${first}.ndjson`);
    rmSync(logPath);
    mkdirSync(logPath);
    return { manager, first };
  }

  test('a repeat that arrives while its chat with a handled message is closing gets that chat as the close left it, and no second agent gets the message', async () => {
    const manager = await startedManager('echo-blocks');
    const socket = attachFakeSocket(manager);
    const first = await chatWithAnAnsweredMessage(manager, socket);
    socket.close();

    const closing = manager.closeThread(first);
    const retry = attachFakeSocket(manager);
    let answer: Extract<ThreadServerFrame, { op: 'created' }>;
    try {
      retry.emit(createFrame('c2', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
      answer = await answerTo(retry, 'c2');
    } finally {
      await closing;
    }

    const closedChat = { threadId: first, archived: true, status: 'exited' };
    expect(answer.info).toMatchObject(closedChat);
    expect((await retry.awaitFrame('subscribed', 5_000)).info).toMatchObject(closedChat);
    expect(manager.listThreads().map((info) => info.threadId)).toEqual([first]);
    await vi.waitFor(
      () => expect(userMessages(eventsIn(retry.frames))).toEqual(['summarize the notes']),
      { timeout: 5_000 },
    );
    expect(promptsTheAgentAnswered(await transcript(manager, first))).toBe(1);
    retry.close();
  }, 75_000);

  test('a repeat that arrives while its chat whose agent did not start is closing gets that chat, archived, and no second chat starts', async () => {
    const manager = await startedManager('exit-on-start');
    const socket = attachFakeSocket(manager);
    socket.emit(createFrame('c1', { submissionId: FIRST_SEND }));
    const first = (await socket.awaitFrame('created', 10_000)).info.threadId;
    await waitStatus(manager, first, 'error');
    socket.close();

    const closing = manager.closeThread(first);
    const retry = attachFakeSocket(manager);
    let answer: Extract<ThreadServerFrame, { op: 'created' }>;
    try {
      retry.emit(createFrame('c2', { submissionId: FIRST_SEND }));
      answer = await answerTo(retry, 'c2');
    } finally {
      await closing;
    }

    expect(answer.info).toMatchObject({ threadId: first, archived: true });
    expect(manager.listThreads().map((info) => info.threadId)).toEqual([first]);
    retry.close();
  }, 60_000);

  test('a close sent on the same socket after a repeat keeps that socket out of the chat', async () => {
    const manager = await startedManager('echo-blocks');
    const socket = attachFakeSocket(manager);
    const first = await chatWithAnAnsweredMessage(manager, socket);
    expect(subscriptionsTo(socket, first)).toBe(1);

    const closing = manager.closeThread(first);
    try {
      socket.emit(createFrame('c2', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
      socket.emit(JSON.stringify({ op: 'close', threadId: first }));
      expect((await answerTo(socket, 'c2')).info.threadId).toBe(first);
    } finally {
      await closing;
    }

    expect(subscriptionsTo(socket, first)).toBe(1);
    socket.close();
  }, 75_000);

  test('an unsubscribe sent on the same socket after a repeat keeps that socket out of the chat, and a later subscribe brings it back', async () => {
    const manager = await startedManager('echo-blocks');
    const socket = attachFakeSocket(manager);
    const first = await chatWithAnAnsweredMessage(manager, socket);

    const closing = manager.closeThread(first);
    try {
      socket.emit(createFrame('c2', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
      socket.emit(JSON.stringify({ op: 'unsubscribe', threadId: first }));
      expect((await answerTo(socket, 'c2')).info.threadId).toBe(first);
    } finally {
      await closing;
    }
    expect(subscriptionsTo(socket, first)).toBe(1);

    const framesBefore = socket.frames.length;
    socket.emit(JSON.stringify({ op: 'subscribe', threadId: first }));
    await vi.waitFor(() => expect(subscriptionsTo(socket, first)).toBe(2), { timeout: 5_000 });
    await vi.waitFor(
      () =>
        expect(userMessages(eventsIn(socket.frames.slice(framesBefore)))).toEqual([
          'summarize the notes',
        ]),
      { timeout: 5_000 },
    );
    socket.close();
  }, 75_000);

  test('a close sent right after a repeat on the same socket, which starts the close, keeps that socket out of the chat', async () => {
    const manager = await startedManager('echo-blocks');
    const socket = attachFakeSocket(manager);
    const first = await chatWithAnAnsweredMessage(manager, socket);
    expect(subscriptionsTo(socket, first)).toBe(1);

    const rosters = (): number => socket.frames.filter((frame) => frame.op === 'threads').length;
    const rostersBefore = rosters();
    socket.emit(createFrame('c2', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
    socket.emit(JSON.stringify({ op: 'close', threadId: first }));

    try {
      expect((await answerTo(socket, 'c2')).info.threadId).toBe(first);
    } finally {
      await vi.waitFor(() => expect(rosters()).toBe(rostersBefore + 1), { timeout: 15_000 });
    }
    expect(manager.getInfo(first)?.archived).toBe(true);
    expect(subscriptionsTo(socket, first)).toBe(1);
    socket.close();
  }, 75_000);

  function repliesTo(socket: FakeSocket, reqId: string): ThreadServerFrame[] {
    return socket.frames.filter((frame) => 'reqId' in frame && frame.reqId === reqId);
  }

  test('a repeat that waits for a close is refused if the archived chat is deleted during the wait, and a repeat sent after the delete is refused too while that close still cleans up', async ({
    signal,
  }) => {
    const localDir = tmp();
    writeFixtureAgent(localDir, 'echo-blocks');
    const archived = Promise.withResolvers<void>();
    const cleanupReleased = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => cleanupReleased.resolve(), { once: true });
    let sessionEnds = 0;
    const manager = makeManager(tmp(), localDir, log, {
      onSessionEnd: async () => {
        sessionEnds += 1;
        if (sessionEnds > 1) return;
        archived.resolve();
        await cleanupReleased.promise;
      },
    });
    const retry = attachFakeSocket(manager);
    let first: string;
    let closing: Promise<void> = Promise.resolve();
    try {
      await manager.init();
      const socket = attachFakeSocket(manager);
      first = await chatWithAnAnsweredMessage(manager, socket);
      socket.close();
      closing = tracked(() => manager.closeThread(first));
      await Promise.race([archived.promise, closing]);
      expect(manager.getInfo(first)?.archived).toBe(true);
      retry.emit(createFrame('c2', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(repliesTo(retry, 'c2')).toEqual([]);
      await tracked(() => manager.deleteThread(first));
      expect(manager.listThreads()).toEqual([]);

      retry.emit(createFrame('c3', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
      expect(await replyTo(retry, 'c3')).toMatchObject({ op: 'error', code: 'unknown-thread' });
      expect(repliesTo(retry, 'c2')).toEqual([]);
    } finally {
      cleanupReleased.resolve();
      await closing;
    }

    expect(await replyTo(retry, 'c2')).toMatchObject({ op: 'error', code: 'unknown-thread' });
    expect(manager.listThreads()).toEqual([]);
    retry.close();
  }, 75_000);

  function heldDelete(
    signal: AbortSignal,
    cleanupError?: Error,
  ): {
    onSessionEnd: NonNullable<AcpThreadManagerOptions['onSessionEnd']>;
    held: () => boolean;
    reached: Promise<void>;
    release: () => void;
  } {
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => released.resolve(), { once: true });
    let sessionEnds = 0;
    let held = false;
    return {
      onSessionEnd: async () => {
        sessionEnds += 1;
        if (sessionEnds !== 2) return;
        held = true;
        reached.resolve();
        await released.promise;
        held = false;
        if (cleanupError !== undefined) throw cleanupError;
      },
      held: () => held,
      reached: reached.promise,
      release: () => released.resolve(),
    };
  }

  async function repeatDuringAHeldDelete(hold: ReturnType<typeof heldDelete>): Promise<{
    manager: AcpThreadManager;
    retry: FakeSocket;
    chatStartsDuringTheHold: boolean[];
    deleting: Promise<void>;
  }> {
    const localDir = tmp();
    writeFixtureAgent(localDir, 'echo-blocks');
    const chatStartsDuringTheHold: boolean[] = [];
    const manager = makeManager(tmp(), localDir, log, {
      onSessionEnd: hold.onSessionEnd,
      resolveCloudMcp: async () => {
        chatStartsDuringTheHold.push(hold.held());
        return null;
      },
    });
    const retry = attachFakeSocket(manager);
    try {
      await manager.init();
      const socket = attachFakeSocket(manager);
      const first = await chatWithAnAnsweredMessage(manager, socket);
      socket.close();
      await tracked(() => manager.closeThread(first));
      const deleting = tracked(() => manager.deleteThread(first));
      await Promise.race([hold.reached, deleting]);
      expect(manager.listThreads()).toEqual([]);
      retry.emit(createFrame('c2', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(hold.held()).toBe(true);
      expect(repliesTo(retry, 'c2')).toEqual([]);
      return { manager, retry, chatStartsDuringTheHold, deleting };
    } catch (error) {
      hold.release();
      throw error;
    }
  }

  test('a repeat that arrives while a delete still runs waits for it, and is refused if that delete could not remove the saved files', async ({
    signal,
  }) => {
    const hold = heldDelete(signal);
    let deleting: Promise<void> = Promise.resolve();
    let manager: AcpThreadManager;
    let retry: FakeSocket;
    try {
      const archived = await archivedChatWithUnreadableHistory('echo-blocks', hold.onSessionEnd);
      manager = archived.manager;
      deleting = tracked(() => manager.deleteThread(archived.first));
      await Promise.race([hold.reached, deleting]);
      expect(manager.listThreads()).toEqual([]);
      retry = attachFakeSocket(manager);
      retry.emit(createFrame('c2', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(hold.held()).toBe(true);
      expect(repliesTo(retry, 'c2')).toEqual([]);
    } finally {
      hold.release();
      await deleting;
    }

    expect(await replyTo(retry, 'c2')).toMatchObject({ op: 'error', code: 'unknown-thread' });
    expect(manager.listThreads()).toEqual([]);
    retry.close();
  }, 75_000);

  test('a repeat that arrives while a delete still runs waits for it, and is refused also if that delete removed the saved files', async ({
    signal,
  }) => {
    const hold = heldDelete(signal);
    const { manager, retry, chatStartsDuringTheHold, deleting } =
      await repeatDuringAHeldDelete(hold);
    hold.release();
    await deleting;

    expect(await replyTo(retry, 'c2')).toMatchObject({ op: 'error', code: 'unknown-thread' });
    expect(chatStartsDuringTheHold).toEqual([false]);
    expect(manager.listThreads()).toEqual([]);
    retry.close();
  }, 75_000);

  test('a repeat that waits for a delete whose session cleanup then fails is refused, because the chat is gone', async ({
    signal,
  }) => {
    const hold = heldDelete(signal, new Error('session cleanup failed'));
    const { manager, retry, deleting } = await repeatDuringAHeldDelete(hold);
    hold.release();
    await expect(deleting).rejects.toThrow('session cleanup failed');

    expect(await replyTo(retry, 'c2')).toMatchObject({ op: 'error', code: 'unknown-thread' });
    expect(manager.listThreads()).toEqual([]);
    retry.close();
  }, 75_000);

  test('a repeat that waits for a close is refused after the archived chat is deleted, also when the session cleanup of the delete and of the close both fail', async ({
    signal,
  }) => {
    const localDir = tmp();
    writeFixtureAgent(localDir, 'echo-blocks');
    const archived = Promise.withResolvers<void>();
    const cleanupReleased = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => cleanupReleased.resolve(), { once: true });
    let sessionEnds = 0;
    const manager = makeManager(tmp(), localDir, log, {
      onSessionEnd: async () => {
        sessionEnds += 1;
        if (sessionEnds > 1) throw new Error('delete cleanup failed');
        archived.resolve();
        await cleanupReleased.promise;
        throw new Error('close cleanup failed');
      },
    });
    const retry = attachFakeSocket(manager);
    let closing: Promise<void> = Promise.resolve();
    try {
      await manager.init();
      const socket = attachFakeSocket(manager);
      const first = await chatWithAnAnsweredMessage(manager, socket);
      socket.close();
      closing = tracked(() => manager.closeThread(first));
      await Promise.race([archived.promise, closing]);
      retry.emit(createFrame('c2', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(repliesTo(retry, 'c2')).toEqual([]);
      await expect(tracked(() => manager.deleteThread(first))).rejects.toThrow(
        'delete cleanup failed',
      );
    } finally {
      cleanupReleased.resolve();
      await Promise.allSettled([closing]);
    }

    await expect(closing).rejects.toThrow('close cleanup failed');
    expect(await replyTo(retry, 'c2')).toMatchObject({ op: 'error', code: 'unknown-thread' });
    expect(manager.listThreads()).toEqual([]);
    retry.close();
  }, 75_000);

  test('a repeat that joins a close before the chat is archived is refused if the chat is archived and deleted during the wait', async ({
    signal,
  }) => {
    const localDir = tmp();
    writeFixtureAgent(localDir, 'echo-blocks');
    const archived = Promise.withResolvers<void>();
    const cleanupReleased = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => cleanupReleased.resolve(), { once: true });
    let sessionEnds = 0;
    const manager = makeManager(tmp(), localDir, log, {
      onSessionEnd: async () => {
        sessionEnds += 1;
        if (sessionEnds > 1) return;
        archived.resolve();
        await cleanupReleased.promise;
      },
    });
    const retry = attachFakeSocket(manager);
    let closing: Promise<void> = Promise.resolve();
    try {
      await manager.init();
      const socket = attachFakeSocket(manager);
      const first = await chatWithAnAnsweredMessage(manager, socket);
      socket.close();
      closing = tracked(() => manager.closeThread(first));
      expect(manager.getInfo(first)?.archived).not.toBe(true);
      retry.emit(createFrame('c2', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
      await Promise.race([archived.promise, closing]);
      expect(manager.getInfo(first)?.archived).toBe(true);
      expect(repliesTo(retry, 'c2')).toEqual([]);
      await tracked(() => manager.deleteThread(first));
    } finally {
      cleanupReleased.resolve();
      await closing;
    }

    expect(await replyTo(retry, 'c2')).toMatchObject({ op: 'error', code: 'unknown-thread' });
    expect(manager.listThreads()).toEqual([]);
    retry.close();
  }, 75_000);

  test('a repeat that joined a close is refused when that close ends, without a wait for a delete that started later', async ({
    signal,
  }) => {
    const localDir = tmp();
    writeFixtureAgent(localDir, 'echo-blocks');
    const archived = Promise.withResolvers<void>();
    const closeReleased = Promise.withResolvers<void>();
    const deleteReached = Promise.withResolvers<void>();
    const deleteReleased = Promise.withResolvers<void>();
    signal.addEventListener(
      'abort',
      () => {
        closeReleased.resolve();
        deleteReleased.resolve();
      },
      { once: true },
    );
    let sessionEnds = 0;
    let deleteHeld = false;
    const manager = makeManager(tmp(), localDir, log, {
      onSessionEnd: async () => {
        sessionEnds += 1;
        if (sessionEnds === 1) {
          archived.resolve();
          await closeReleased.promise;
          return;
        }
        deleteHeld = true;
        deleteReached.resolve();
        await deleteReleased.promise;
        deleteHeld = false;
      },
    });
    const retry = attachFakeSocket(manager);
    let closing: Promise<void> = Promise.resolve();
    let deleting: Promise<void> = Promise.resolve();
    try {
      await manager.init();
      const socket = attachFakeSocket(manager);
      const first = await chatWithAnAnsweredMessage(manager, socket);
      socket.close();
      closing = tracked(() => manager.closeThread(first));
      await Promise.race([archived.promise, closing]);
      retry.emit(createFrame('c2', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(repliesTo(retry, 'c2')).toEqual([]);
      deleting = tracked(() => manager.deleteThread(first));
      await Promise.race([deleteReached.promise, deleting]);
      closeReleased.resolve();
      await closing;

      expect(await replyTo(retry, 'c2', 2_000)).toMatchObject({
        op: 'error',
        code: 'unknown-thread',
      });
      expect(deleteHeld).toBe(true);
    } finally {
      closeReleased.resolve();
      deleteReleased.resolve();
      await Promise.allSettled([closing, deleting]);
    }

    expect(manager.listThreads()).toEqual([]);
    retry.close();
  }, 75_000);

  test('a chat whose close cleanup failed after it was archived can be resumed', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, 'echo-blocks,resume');
    let sessionEnds = 0;
    const manager = makeManager(tmp(), localDir, log, {
      onSessionEnd: async () => {
        sessionEnds += 1;
        if (sessionEnds === 1) throw new Error('close cleanup failed');
      },
    });
    await manager.init();
    const socket = attachFakeSocket(manager);
    const first = await chatWithAnAnsweredMessage(manager, socket);
    socket.close();

    await expect(tracked(() => manager.closeThread(first))).rejects.toThrow('close cleanup failed');
    expect(manager.getInfo(first)?.archived).toBe(true);

    const resumer = attachFakeSocket(manager);
    resumer.emit(JSON.stringify({ op: 'resume', reqId: 'r1', threadId: first }));
    const answer = await vi.waitFor(
      () => {
        const [reply] = repliesTo(resumer, 'r1');
        if (reply === undefined) throw new Error('no reply to the resume yet');
        return reply;
      },
      { timeout: 15_000 },
    );
    expect(answer).toMatchObject({ op: 'resumed', info: { threadId: first } });
    const saved = await transcript(manager, first);
    await vi.waitFor(
      () => expect(eventsIn(resumer.frames).length).toBeGreaterThanOrEqual(saved.length),
      { timeout: 15_000 },
    );
    resumer.close();
  }, 75_000);

  function heldNotesRead(signal: AbortSignal): {
    readDocText: (documentPath: string) => Promise<string | null>;
    started: Promise<void>;
    finish: (text: string | null) => void;
  } {
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<string | null>();
    signal.addEventListener('abort', () => finished.resolve(null), { once: true });
    return {
      readDocText: () => {
        started.resolve();
        return finished.promise;
      },
      started: started.promise,
      finish: (text) => finished.resolve(text),
    };
  }

  async function sendMessageWithTheNotes(
    socket: FakeSocket,
    threadId: string,
    notes: ReturnType<typeof heldNotesRead>,
  ): Promise<void> {
    const accepted = socket.nextFrame('message_accepted');
    socket.emit(
      JSON.stringify({
        op: 'prompt',
        reqId: 'notes',
        threadId,
        content: 'read the notes',
        attachments: [{ kind: 'file', path: 'notes.md', name: 'notes.md' }],
      }),
    );
    await accepted;
    await notes.started;
  }

  function eventsOfKind<K extends ThreadEvent['kind']>(
    events: readonly ThreadEvent[],
    kind: K,
  ): Extract<ThreadEvent, { kind: K }>[] {
    return events.filter(
      (event): event is Extract<ThreadEvent, { kind: K }> => event.kind === kind,
    );
  }

  function phaseWaiter(
    signal: AbortSignal,
    budgetMs = 60_000,
  ): (what: string, reached: () => boolean) => Promise<void> {
    const deadline = Date.now() + budgetMs;
    return async (what, reached) => {
      while (!reached()) {
        if (signal.aborted || Date.now() > deadline) {
          throw new Error(`timed out waiting for ${what}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
  }

  function heldAgentStart(signal: AbortSignal): {
    resolveLoginShellPath: () => Promise<string | null>;
    hold: () => void;
    asked: Promise<void>;
    release: () => void;
  } {
    const asked = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => released.resolve(), { once: true });
    let held = false;
    return {
      resolveLoginShellPath: async () => {
        if (held) {
          asked.resolve();
          await released.promise;
        }
        return null;
      },
      hold: () => {
        held = true;
      },
      asked: asked.promise,
      release: () => released.resolve(),
    };
  }

  function holdInstalledDiagnostics(
    manager: AcpThreadManager,
    threadId: string,
    released: Promise<void>,
  ): void {
    const chat = (
      manager as unknown as {
        threads: Map<string, { drainStderr: (() => Promise<void>) | null }>;
      }
    ).threads.get(threadId);
    const installed = chat?.drainStderr;
    if (chat === undefined || installed == null) {
      throw new Error('the agent of the chat installed no diagnostics drain');
    }
    chat.drainStderr = async () => {
      await installed();
      await released;
    };
  }

  test.for([
    { outcome: 'returns the document', text: 'NOTES BODY' },
    { outcome: 'finds no document', text: null },
  ])(
    'a message whose attachment read $outcome after its chat was closed and resumed reaches neither the agent nor the history',
    async ({ text }, { signal }) => {
      const localDir = tmp();
      const contentDir = tmp();
      writeFixtureAgent(localDir, 'echo-blocks,resume');
      writeFileSync(join(contentDir, 'notes.md'), '# Notes\n');
      const notes = heldNotesRead(signal);
      const logged = vi.spyOn(log, 'info');
      onTestFinished(() => logged.mockRestore());
      let sessionEnds = 0;
      const manager = makeManager(contentDir, localDir, log, {
        onSessionEnd: async () => {
          sessionEnds += 1;
          if (sessionEnds === 1) throw new Error('close cleanup failed');
        },
        readDocText: notes.readDocText,
      });
      await manager.init();
      const socket = attachFakeSocket(manager);
      const first = await chatWithAnAnsweredMessage(manager, socket);
      await sendMessageWithTheNotes(socket, first, notes);
      socket.close();
      await expect(tracked(() => manager.closeThread(first))).rejects.toThrow(
        'close cleanup failed',
      );

      const resumer = attachFakeSocket(manager);
      resumer.emit(JSON.stringify({ op: 'resume', reqId: 'r1', threadId: first }));
      await vi.waitFor(() => expect(subscriptionsTo(resumer, first)).toBe(1), { timeout: 15_000 });
      await waitStatus(manager, first, 'ready');
      notes.finish(text);
      await new Promise<void>((resolve) => setImmediate(resolve));
      resumer.emit(
        JSON.stringify({
          op: 'prompt',
          reqId: 'later',
          threadId: first,
          content: 'a later question',
        }),
      );
      await vi.waitFor(
        () =>
          expect(
            JSON.stringify(eventsOfKind(eventsIn(resumer.frames), 'session_update')),
          ).toContain('a later question'),
        { timeout: 15_000 },
      );
      await waitStatus(manager, first, 'ready');

      const events = await transcript(manager, first);
      expect(userMessages(events)).toEqual([
        'summarize the notes',
        'read the notes',
        'a later question',
      ]);
      expect(promptsTheAgentAnswered(events)).toBe(2);
      expect(JSON.stringify(events)).not.toContain('NOTES BODY');
      expect(eventsOfKind(events, 'attachment_dropped')).toEqual([]);
      expect(eventsOfKind(events, 'turn_ended').map((event) => event.stopReason)).toEqual([
        'end_turn',
        'cancelled',
        'end_turn',
      ]);
      expect(
        logged.mock.calls
          .filter((call) => call[1] === '[acp-threads] turn ended')
          .map((call) => call[0]),
      ).toMatchObject([
        { outcome: 'end_turn' },
        { outcome: 'cancelled', durationMs: expect.any(Number) },
        { outcome: 'end_turn' },
      ]);
      resumer.close();
    },
    75_000,
  );

  test('an attachment read that finds no document while its closed chat still cleans up adds nothing to the history', async ({
    signal,
  }) => {
    const localDir = tmp();
    const contentDir = tmp();
    writeFixtureAgent(localDir, 'echo-blocks');
    writeFileSync(join(contentDir, 'notes.md'), '# Notes\n');
    const notes = heldNotesRead(signal);
    const archived = Promise.withResolvers<void>();
    const cleanupReleased = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => cleanupReleased.resolve(), { once: true });
    const manager = makeManager(contentDir, localDir, log, {
      onSessionEnd: async () => {
        archived.resolve();
        await cleanupReleased.promise;
      },
      readDocText: notes.readDocText,
    });
    try {
      await manager.init();
      const socket = attachFakeSocket(manager);
      const first = await chatWithAnAnsweredMessage(manager, socket);
      await sendMessageWithTheNotes(socket, first, notes);
      socket.close();
      const closing = tracked(() => manager.closeThread(first));
      await Promise.race([archived.promise, closing]);
      notes.finish(null);
      await new Promise<void>((resolve) => setImmediate(resolve));
      cleanupReleased.resolve();
      await closing;

      const events = await transcript(manager, first);
      expect(eventsOfKind(events, 'attachment_dropped')).toEqual([]);
      expect(manager.getInfo(first)?.lastSeq).toBe(events.length - 1);
    } finally {
      cleanupReleased.resolve();
    }
  }, 75_000);

  test.for([
    { closed: 'after its turn started', closesAsTheTurnStarts: false },
    { closed: 'by a listener of its running status', closesAsTheTurnStarts: true },
  ])(
    'a message whose chat was closed $closed adds no second turn end and no failure if its attachment read ends while the reopened chat still starts its agent',
    async ({ closesAsTheTurnStarts }, { signal }) => {
      const localDir = tmp();
      const contentDir = tmp();
      writeFixtureAgent(localDir, 'echo-blocks,resume');
      writeFileSync(join(contentDir, 'notes.md'), '# Notes\n');
      const notes = heldNotesRead(signal);
      const reopening = Promise.withResolvers<void>();
      const workspaceReleased = Promise.withResolvers<void>();
      signal.addEventListener('abort', () => workspaceReleased.resolve(), { once: true });
      const manager = makeManager(contentDir, localDir, log, {
        onThreadCreate: async (_agent, _threadId, resumedFrom) => {
          if (resumedFrom === undefined) return undefined;
          reopening.resolve();
          await workspaceReleased.promise;
          return undefined;
        },
        readDocText: notes.readDocText,
      });
      try {
        await manager.init();
        const socket = attachFakeSocket(manager);
        const first = await chatWithAnAnsweredMessage(manager, socket);
        let closedByTheListener: Promise<void> | undefined;
        if (closesAsTheTurnStarts) {
          await manager.subscribe(first, manager.getInfo(first)?.lastSeq ?? 0, (frame) => {
            if (
              closedByTheListener === undefined &&
              frame.op === 'info' &&
              frame.info.status === 'running'
            ) {
              closedByTheListener = tracked(() => manager.closeThread(first));
            }
          });
        }
        await sendMessageWithTheNotes(socket, first, notes);
        socket.close();
        await (closedByTheListener ?? tracked(() => manager.closeThread(first)));
        expect(closedByTheListener !== undefined).toBe(closesAsTheTurnStarts);

        const resumed = tracked(() => manager.resumeThread(first));
        const heldInItsWorkspaceStep = await Promise.race([
          reopening.promise.then(() => true),
          resumed.then(() => false),
        ]);
        expect(heldInItsWorkspaceStep).toBe(true);
        notes.finish('NOTES BODY');
        await new Promise<void>((resolve) => setImmediate(resolve));
        workspaceReleased.resolve();
        await resumed;
        await waitStatus(manager, first, 'ready');

        const events = await transcript(manager, first);
        expect(eventsOfKind(events, 'turn_ended').map((event) => event.stopReason)).toEqual([
          'end_turn',
          'cancelled',
        ]);
        expect(eventsOfKind(events, 'status').map((event) => event.status)).not.toContain('error');
        expect(promptsTheAgentAnswered(events)).toBe(1);
      } finally {
        workspaceReleased.resolve();
      }
    },
    75_000,
  );

  test('a message whose attachment read ends during a retry of its reopened chat adds no second turn end and no second failure', async ({
    signal,
  }) => {
    const localDir = tmp();
    const contentDir = tmp();
    writeFixtureAgent(localDir, 'echo-blocks,resume,fail-marked');
    writeFileSync(join(contentDir, 'notes.md'), '# Notes\n');
    const notes = heldNotesRead(signal);
    const agentStart = heldAgentStart(signal);
    const until = phaseWaiter(signal);
    const manager = makeManager(contentDir, localDir, log, {
      readDocText: notes.readDocText,
      resolveLoginShellPath: agentStart.resolveLoginShellPath,
    });
    try {
      await manager.init();
      const socket = attachFakeSocket(manager);
      const first = await chatWithAnAnsweredMessage(manager, socket);
      await sendMessageWithTheNotes(socket, first, notes);
      socket.close();
      await tracked(() => manager.closeThread(first));
      await tracked(() => manager.resumeThread(first));
      await waitStatus(manager, first, 'ready');
      manager.sendPrompt(first, 'FAIL THIS TURN');
      await until('the marked prompt to fail', () => manager.getInfo(first)?.status === 'error');

      agentStart.hold();
      const retried = tracked(() => manager.retryThread(first));
      const heldBeforeItsAgentStarts = await Promise.race([
        agentStart.asked.then(() => true),
        retried.then(() => false),
      ]);
      expect(heldBeforeItsAgentStarts).toBe(true);
      notes.finish('NOTES BODY');
      await new Promise<void>((resolve) => setImmediate(resolve));
      agentStart.release();
      await retried;
      await waitStatus(manager, first, 'ready');

      const events = await transcript(manager, first);
      expect(eventsOfKind(events, 'turn_ended').map((event) => event.stopReason)).toEqual([
        'end_turn',
        'cancelled',
        'cancelled',
      ]);
      expect(
        eventsOfKind(events, 'status').filter((event) => event.status === 'error'),
      ).toHaveLength(1);
      expect(promptsTheAgentAnswered(events)).toBe(1);
    } finally {
      agentStart.release();
    }
  }, 75_000);

  test('a retry ends the turn of a message that still reads its attachment, and the late read adds nothing', async ({
    signal,
  }) => {
    const localDir = tmp();
    const contentDir = tmp();
    writeFixtureAgent(localDir, 'echo-blocks,fail-marked');
    writeFileSync(join(contentDir, 'notes.md'), '# Notes\n');
    const notes = heldNotesRead(signal);
    const agentStart = heldAgentStart(signal);
    const diagnosticsRead = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => diagnosticsRead.resolve(), { once: true });
    const until = phaseWaiter(signal);
    const manager = makeManager(contentDir, localDir, log, {
      readDocText: notes.readDocText,
      resolveLoginShellPath: agentStart.resolveLoginShellPath,
    });
    try {
      await manager.init();
      const socket = attachFakeSocket(manager);
      const first = await chatWithAnAnsweredMessage(manager, socket);
      holdInstalledDiagnostics(manager, first, diagnosticsRead.promise);
      manager.sendPrompt(first, 'FAIL THIS TURN');
      await until(
        'the marked prompt to end its turn',
        () => eventsOfKind(eventsIn(socket.frames), 'turn_ended').length === 2,
      );
      await sendMessageWithTheNotes(socket, first, notes);
      diagnosticsRead.resolve();
      await until('the marked prompt to fail', () => manager.getInfo(first)?.status === 'error');

      agentStart.hold();
      const retried = tracked(() => manager.retryThread(first));
      const heldBeforeItsAgentStarts = await Promise.race([
        agentStart.asked.then(() => true),
        retried.then(() => false),
      ]);
      expect(heldBeforeItsAgentStarts).toBe(true);
      notes.finish('NOTES BODY');
      await new Promise<void>((resolve) => setImmediate(resolve));
      agentStart.release();
      await retried;
      await waitStatus(manager, first, 'ready');

      const events = await transcript(manager, first);
      expect(userMessages(events)).toEqual([
        'summarize the notes',
        'FAIL THIS TURN',
        'read the notes',
      ]);
      expect(eventsOfKind(events, 'turn_ended').map((event) => event.stopReason)).toEqual([
        'end_turn',
        'cancelled',
        'cancelled',
      ]);
      expect(
        eventsOfKind(events, 'status').filter((event) => event.status === 'error'),
      ).toHaveLength(1);
      expect(promptsTheAgentAnswered(events)).toBe(1);
      socket.close();
    } finally {
      diagnosticsRead.resolve();
      agentStart.release();
    }
  }, 75_000);

  test('a prompt failure whose diagnostics end after its chat was closed and resumed is not shown in the resumed chat', async ({
    signal,
  }) => {
    const localDir = tmp();
    writeFixtureAgent(localDir, 'echo-blocks,resume,fail-marked');
    const manager = makeManager(tmp(), localDir, log);
    const logged = vi.spyOn(log, 'warn');
    onTestFinished(() => logged.mockRestore());
    const diagnosticsRead = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => diagnosticsRead.resolve(), { once: true });
    const until = phaseWaiter(signal);
    try {
      await manager.init();
      const socket = attachFakeSocket(manager);
      const first = await chatWithAnAnsweredMessage(manager, socket);
      holdInstalledDiagnostics(manager, first, diagnosticsRead.promise);
      manager.sendPrompt(first, 'FAIL THIS TURN');
      await until(
        'the marked prompt to end its turn',
        () => eventsOfKind(eventsIn(socket.frames), 'turn_ended').length === 2,
      );
      socket.close();
      await tracked(() => manager.closeThread(first));
      await tracked(() => manager.resumeThread(first));
      await waitStatus(manager, first, 'ready');

      diagnosticsRead.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(manager.getInfo(first)?.status).toBe('ready');
      const events = await transcript(manager, first);
      expect(eventsOfKind(events, 'status').map((event) => event.status)).not.toContain('error');
      expect(logged).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: first, suppressed: true, reason: 'prompt' }),
        '[acp-threads] status suppressed for a prompt whose agent session left the chat',
      );
    } finally {
      diagnosticsRead.resolve();
    }
  }, 75_000);

  test('a delete whose session cleanup fails after the saved files are gone reports that failure, and a repeat is refused', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, 'echo-blocks');
    let sessionEnds = 0;
    const manager = makeManager(tmp(), localDir, log, {
      onSessionEnd: async () => {
        sessionEnds += 1;
        if (sessionEnds === 2) throw new Error('session cleanup failed');
      },
    });
    await manager.init();
    const socket = attachFakeSocket(manager);
    const first = await chatWithAnAnsweredMessage(manager, socket);
    socket.close();
    await manager.closeThread(first);

    await expect(manager.deleteThread(first)).rejects.toThrow('session cleanup failed');
    expect(manager.listThreads()).toEqual([]);

    const retry = attachFakeSocket(manager);
    retry.emit(createFrame('c2', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
    expect(await replyTo(retry, 'c2')).toMatchObject({ op: 'error', code: 'unknown-thread' });
    expect(manager.listThreads()).toEqual([]);
    retry.close();
  }, 75_000);

  test('a repeat is refused, and no second chat starts, after a delete that could not remove the saved files of its chat', async () => {
    const { manager, first } = await archivedChatWithUnreadableHistory('echo-blocks');
    await manager.deleteThread(first);
    expect(manager.listThreads()).toEqual([]);

    const retry = attachFakeSocket(manager);
    retry.emit(createFrame('c2', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));

    expect(await replyTo(retry, 'c2')).toMatchObject({ op: 'error', code: 'unknown-thread' });
    expect(manager.listThreads()).toEqual([]);
    retry.close();
  }, 75_000);

  test('a create that is still starting after ten minutes is not forgotten: a repeat gets its chat', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const workspaceReady = Promise.withResolvers<void>();
    const workspaceAsked = Promise.withResolvers<void>();
    const localDir = tmp();
    const contentDir = tmp();
    writeFixtureAgent(localDir, '');
    const manager = makeManager(contentDir, localDir, log, {
      onThreadCreate: async () => {
        workspaceAsked.resolve();
        await workspaceReady.promise;
        return contentDir;
      },
    });
    await manager.init();
    const socket = attachFakeSocket(manager);
    socket.emit(createFrame('c1', { submissionId: FIRST_SEND }));
    await workspaceAsked.promise;

    vi.advanceTimersByTime(11 * 60_000);
    socket.emit(createFrame('c2', { submissionId: FIRST_SEND }));
    workspaceReady.resolve();
    const [one, two] = await Promise.all([
      socket.nextFrame('created', (frame) => frame.reqId === 'c1'),
      socket.nextFrame('created', (frame) => frame.reqId === 'c2'),
    ]);

    expect(two.info.threadId).toBe(one.info.threadId);
    expect(manager.listThreads()).toHaveLength(1);
    socket.close();
  }, 45_000);

  test('a repeat that gets an archived chat whose saved history cannot be read names that chat in the error', async () => {
    const { manager, first } = await archivedChatWithUnreadableHistory('echo-blocks');
    const logged = vi.spyOn(log, 'error');
    onTestFinished(() => logged.mockRestore());
    const retry = attachFakeSocket(manager);
    retry.emit(createFrame('c2', { submissionId: FIRST_SEND, prompt: 'summarize the notes' }));
    const answer = await retry.awaitFrame('created', 10_000);
    const failure = await retry.awaitFrame('error', 10_000);

    expect(answer.info.threadId).toBe(first);
    expect(failure).toMatchObject({ code: 'internal', threadId: first });
    expect(failure.reqId).toBeUndefined();
    expect(retry.frames.indexOf(answer)).toBeLessThan(retry.frames.indexOf(failure));
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'create', threadId: first }),
      expect.any(String),
    );
    retry.close();
  }, 75_000);

  test('a resume of an archived chat whose saved history cannot be read after the answer names that chat in an error with no request id', async () => {
    const { manager, first } = await archivedChatWithUnreadableHistory('echo-blocks,resume');
    const logged = vi.spyOn(log, 'error');
    onTestFinished(() => logged.mockRestore());
    const resumer = attachFakeSocket(manager);
    resumer.emit(JSON.stringify({ op: 'resume', reqId: 'r1', threadId: first }));
    const answer = await resumer.awaitFrame('resumed', 10_000);
    const failure = await resumer.awaitFrame('error', 10_000);

    expect(answer).toMatchObject({ reqId: 'r1', info: { threadId: first } });
    expect(failure).toMatchObject({ code: 'internal', threadId: first });
    expect(failure.reqId).toBeUndefined();
    expect(resumer.frames.indexOf(answer)).toBeLessThan(resumer.frames.indexOf(failure));
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'resume', threadId: first }),
      expect.any(String),
    );
    resumer.close();
  }, 75_000);

  test('the submission scope is the same on every connection to one host, and a host that replaces it for the same project names another', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const scopeOnNewConnection = async (manager: AcpThreadManager): Promise<unknown> => {
      const socket = attachFakeSocket(manager);
      socket.emit(JSON.stringify({ op: 'list' }));
      const roster = await socket.awaitFrame('threads');
      socket.close();
      return roster.attachmentCapabilities?.submissionScope;
    };
    const host = makeManager(contentDir, localDir);
    await host.init();
    const first = await scopeOnNewConnection(host);
    const second = await scopeOnNewConnection(host);
    await host.destroy();
    const replacement = makeManager(contentDir, localDir);
    await replacement.init();
    const afterReplacement = await scopeOnNewConnection(replacement);

    expect(first).toBeTypeOf('string');
    expect(second).toBe(first);
    expect(afterReplacement).toBeTypeOf('string');
    expect(afterReplacement).not.toBe(first);
  });
});

describe('/collab/thread socket — new chat settings', () => {
  test('the larger context window sent with create stays on the chat across an app restart', async () => {
    const localDir = tmp();
    const contentDir = tmp();
    writeFixtureAgent(localDir, 'resume');
    const capabilities: AcpThreadManagerOptions['agentCapabilities'] = (agentId) =>
      agentId !== 'fixture'
        ? {}
        : {
            modelCatalog: async () => ({
              reason: null,
              candidates: [{ value: 'm', contextChoices: [272_000, 872_000] }] as never,
            }),
            contextWindowLaunchEnv: (env) => env,
          };
    const manager = makeManager(contentDir, localDir, log, { agentCapabilities: capabilities });
    await manager.init();
    const socket = attachFakeSocket(manager);
    const createdFrame = socket.nextFrame('created');
    const readyFrame = socket.nextFrame('info', (frame) => frame.info.status === 'ready');

    socket.emit(
      JSON.stringify({
        op: 'create',
        reqId: 'c1',
        agent: { source: 'custom', id: 'fixture' },
        newChatSettings: { configOptions: {}, contextWindow: 'largest' },
      }),
    );
    const [created, ready] = await Promise.all([createdFrame, readyFrame]);
    const threadId = created.info.threadId;
    expect(ready.info.contextWindow).toBe(872_000);

    const firstTurn = socket.nextFrame('events', (frame) =>
      frame.events.some((event) => event.kind === 'turn_ended'),
    );
    socket.emit(JSON.stringify({ op: 'prompt', threadId, reqId: 'p1', content: 'hello' }));
    await firstTurn;

    const closed = socket.nextFrame('threads');
    socket.emit(JSON.stringify({ op: 'close', threadId }));
    await closed;
    socket.close();

    const restarted = makeManager(contentDir, localDir);
    await restarted.init();
    const viewer = attachFakeSocket(restarted);
    const listed = viewer.nextFrame('threads');
    viewer.emit(JSON.stringify({ op: 'list' }));
    expect((await listed).threads.find((t) => t.threadId === threadId)?.contextWindow).toBe(
      872_000,
    );
    viewer.close();
  }, 45_000);
});

describe('/collab/thread socket: the click lead of a create', () => {
  test('the time the app measured before its create frame is on the settled open of that chat', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, 'resume');
    const opens: SettledOpen[] = [];
    const manager = makeManager(tmp(), localDir, log, {
      onOpenSettled: (open) => opens.push(open),
    });
    await manager.init();
    const socket = attachFakeSocket(manager);
    const createdFrame = socket.nextFrame('created');

    socket.emit(
      JSON.stringify({
        op: 'create',
        reqId: 'c1',
        agent: { source: 'custom', id: 'fixture' },
        clickLead: { msToCreateCall: 310, msToCreateFrame: 355 },
      }),
    );
    const created = await createdFrame;
    await expect.poll(() => opens, { timeout: 15_000 }).toHaveLength(1);

    const [open] = opens;
    if (open === undefined) throw new Error('the create settled one open');
    expect(open).toMatchObject({
      threadId: created.info.threadId,
      openKind: 'new',
      clickLead: { msToCreateCall: 310, msToCreateFrame: 355 },
      msFromClick: 355 + open.msTotal,
    });
    socket.close();
  }, 45_000);
});

describe('/collab/thread socket: install failure reasons', () => {
  test('a resume while the agent registry is unreachable answers that the download failed', async () => {
    const localDir = tmp();
    const threadId = '0a1b2c3d-0000-4000-8000-0000000000d1';
    const threadsDir = join(localDir, 'threads');
    mkdirSync(threadsDir, { recursive: true });
    writeFileSync(
      join(threadsDir, `${threadId}.ndjson`),
      `${JSON.stringify({ kind: 'user_message', content: 'earlier', ts: 1 })}\n`,
    );
    writeFileSync(
      join(threadsDir, `${threadId}.meta.json`),
      JSON.stringify({
        version: 1,
        info: {
          threadId,
          agent: { id: 'codex-acp', name: 'Codex', source: 'registry' },
          title: 'Offline thread',
          status: 'exited',
          archived: true,
          resumable: true,
          createdAt: 1,
          lastActivityAt: 2,
          modes: null,
          configOptions: null,
          lastSeq: 0,
        },
        sessionId: 'sess-fixed',
        cwd: localDir,
        agentRef: { source: 'registry', id: 'codex-acp' },
      }),
    );
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);
    try {
      socket.emit(JSON.stringify({ op: 'subscribe', threadId, sinceSeq: 0 }));
      await socket.awaitFrame('subscribed');
      socket.emit(JSON.stringify({ op: 'resume', threadId, reqId: 'r1' }));
      expect(await socket.awaitFrame('error')).toMatchObject({
        code: 'install-failed',
        installReason: 'download-failed',
        message: expect.stringContaining('agent registry unavailable'),
        reqId: 'r1',
      });
    } finally {
      socket.close();
    }
  });
});

describe('/collab/thread socket: archived chat settings', () => {
  test.each([
    { op: 'set_mode', modeId: 'plan' },
    { op: 'set_config_option', configId: 'model', value: 'opus' },
  ])('a $op whose save fails answers with an error frame carrying its reqId', async (pick) => {
    const localDir = tmp();
    const threadId = '0a1b2c3d-0000-4000-8000-0000000000e1';
    const threadsDir = join(localDir, 'threads');
    mkdirSync(threadsDir, { recursive: true });
    writeFileSync(join(threadsDir, `${threadId}.ndjson`), '');
    const metaPath = join(threadsDir, `${threadId}.meta.json`);
    writeFileSync(
      metaPath,
      JSON.stringify({
        version: 1,
        info: {
          threadId,
          agent: { id: 'codex-acp', name: 'Codex', source: 'registry' },
          title: 'Archived settings',
          status: 'exited',
          archived: true,
          resumable: true,
          createdAt: 1,
          lastActivityAt: 2,
          modes: {
            currentModeId: 'ask',
            availableModes: [
              { id: 'ask', name: 'Ask' },
              { id: 'plan', name: 'Plan' },
            ],
          },
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              type: 'select',
              currentValue: 'sonnet',
              options: [
                { value: 'sonnet', name: 'Sonnet' },
                { value: 'opus', name: 'Opus' },
              ],
            },
          ],
          lastSeq: 0,
        },
        sessionId: 'sess-fixed',
        cwd: localDir,
        agentRef: { source: 'registry', id: 'codex-acp' },
      }),
    );
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    mkdirSync(`${metaPath}.tmp`);
    const socket = attachFakeSocket(manager);
    try {
      socket.emit(JSON.stringify({ ...pick, threadId, reqId: 'setting-1' }));
      expect(await socket.awaitFrame('error')).toMatchObject({
        code: 'not-ready',
        message: "This chat's settings could not be saved.",
        reqId: 'setting-1',
      });
    } finally {
      socket.close();
    }
  });
});

describe('/collab/thread socket — passages quoted from a document', () => {
  test('the agent receives the passage addressed by its document with its note right after it, naming the people it mentions, and the chat keeps both across a restart', async () => {
    const localDir = tmp();
    const contentDir = tmp();
    writeFixtureAgent(localDir, 'echo-blocks');
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);
    const createdFrame = socket.nextFrame('created');
    socket.emit(
      JSON.stringify({ op: 'create', reqId: 'c1', agent: { source: 'custom', id: 'fixture' } }),
    );
    const threadId = (await createdFrame).info.threadId;
    await waitStatus(manager, threadId, 'ready');

    const source = {
      docName: 'notes/trip.md',
      selection: { kind: 'anchor', markdown: 'Refunds are issued within 30 days.' },
    };
    const passage = {
      kind: 'blob',
      data: 'Refunds are issued within 30 days.',
      textPayload: true,
      mimeType: 'text/markdown',
      name: 'trip',
      source,
      note: 'Is this still true, <@usr_7km2xp9qa4ls>?',
      noteMentions: [{ userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully' }],
    };
    const echoed = socket.nextFrame('events', (frame) =>
      frame.events.some(
        (event) =>
          event.kind === 'session_update' &&
          event.update.sessionUpdate === 'agent_message_chunk' &&
          event.update.content.type === 'text' &&
          event.update.content.text.startsWith('blocks:'),
      ),
    );
    socket.emit(
      JSON.stringify({
        op: 'prompt',
        threadId,
        reqId: 'p1',
        content: 'make these consistent',
        attachments: [passage],
      }),
    );
    const chunk = (await echoed).events.find(
      (event) =>
        event.kind === 'session_update' && event.update.sessionUpdate === 'agent_message_chunk',
    );
    const text =
      chunk?.kind === 'session_update' &&
      chunk.update.sessionUpdate === 'agent_message_chunk' &&
      chunk.update.content.type === 'text'
        ? chunk.update.content.text
        : '';
    const blocks = JSON.parse(text.slice('blocks:'.length)) as Array<{ type: string }>;
    expect(blocks.slice(1)).toEqual([
      {
        type: 'resource',
        resource: {
          uri: pathToFileURL(join(realpathSync(contentDir), 'notes', 'trip.md')).href,
          text: 'Refunds are issued within 30 days.',
          mimeType: 'text/markdown',
        },
      },
      {
        type: 'text',
        text: '\n\nNote on the passage above: Is this still true, @Dana Scully (<@usr_7km2xp9qa4ls>)?',
      },
    ]);
    await waitStatus(manager, threadId, 'ready');
    socket.emit(JSON.stringify({ op: 'close', threadId }));
    await socket.awaitFrame('threads', 15_000);
    socket.close();

    const restarted = makeManager(contentDir, localDir);
    await restarted.init();
    const viewer = attachFakeSocket(restarted);
    viewer.emit(JSON.stringify({ op: 'subscribe', threadId, sinceSeq: 0 }));
    await viewer.awaitFrame('subscribed');
    const replayed = await viewer.awaitFrame('events');
    expect(replayed.events.find((event) => event.kind === 'user_message')).toMatchObject({
      content: 'make these consistent',
      attachments: [passage],
    });
    viewer.close();
  }, 45_000);
});

describe('/collab/thread socket — steer', () => {
  test('steer routes to the manager; unknown thread and empty content fail distinctly', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, '');
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);

    const errors = () =>
      socket.frames.filter(
        (f): f is Extract<ThreadServerFrame, { op: 'error' }> => f.op === 'error',
      );
    const awaitErrors = async (count: number): Promise<void> => {
      const deadline = Date.now() + 10_000;
      while (errors().length < count) {
        if (Date.now() > deadline) throw new Error(`saw ${errors().length}/${count} errors`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    socket.emit(
      JSON.stringify({ op: 'create', reqId: 'c1', agent: { source: 'custom', id: 'fixture' } }),
    );
    const created = await socket.awaitFrame('created', 20_000);
    const threadId = created.info.threadId;
    await waitStatus(manager, threadId, 'ready');

    socket.emit(JSON.stringify({ op: 'steer', threadId, reqId: 's0', content: '' }));
    socket.emit(
      JSON.stringify({ op: 'steer', threadId: 'missing', reqId: 's1', content: 'go left' }),
    );
    await awaitErrors(2);
    expect(errors().map((f) => f.code)).toEqual(['bad-frame', 'unknown-thread']);
    expect(errors()[0]).toMatchObject({ reqId: 's0' });
    expect(errors()[1]).toMatchObject({ reqId: 's1', threadId: 'missing' });

    socket.emit(JSON.stringify({ op: 'steer', threadId, reqId: 's2', content: 'go left' }));
    const deadline = Date.now() + 10_000;
    for (;;) {
      const echoed = socket.frames.some(
        (f) =>
          f.op === 'events' &&
          f.events.some((e) => e.kind === 'user_message' && e.content === 'go left'),
      );
      if (echoed) break;
      if (Date.now() > deadline) throw new Error('steer never reached the transcript');
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(errors()).toHaveLength(2);

    socket.close();
  }, 45_000);
});

describe('/collab/thread socket — queue ops', () => {
  test('queue_edit / queue_remove / queue_send_now route to the manager; unknown thread → error frame', async () => {
    const manager = makeManager(tmp(), tmp());
    await manager.init();
    const socket = attachFakeSocket(manager);

    const errors = () =>
      socket.frames.filter((f): f is Extract<ThreadServerFrame, { op: 'error' }> => {
        return f.op === 'error';
      });
    const awaitErrors = async (count: number): Promise<void> => {
      const deadline = Date.now() + 10_000;
      while (errors().length < count) {
        if (Date.now() > deadline) {
          throw new Error(`saw ${errors().length}/${count} errors`);
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    socket.emit(
      JSON.stringify({ op: 'queue_edit', threadId: 'missing', id: 'q1', content: 'new text' }),
    );
    socket.emit(JSON.stringify({ op: 'queue_remove', threadId: 'missing', id: 'q1' }));
    socket.emit(JSON.stringify({ op: 'queue_send_now', threadId: 'missing', id: 'q1' }));
    socket.emit(JSON.stringify({ op: 'queue_edit', threadId: 'missing', id: 'q1', content: '' }));
    await awaitErrors(4);

    expect(errors().map((f) => f.code)).toEqual([
      'unknown-thread',
      'unknown-thread',
      'unknown-thread',
      'bad-frame',
    ]);
    expect(errors()[0]?.threadId).toBe('missing');
  });

  test('queue_hold carries an edit pause through to the manager, and leaves it off otherwise', async () => {
    const manager = makeManager(tmp(), tmp());
    await manager.init();
    const hold = vi.spyOn(manager, 'holdQueued').mockImplementation(() => true);
    const socket = attachFakeSocket(manager);

    socket.emit(
      JSON.stringify({ op: 'queue_hold', threadId: 't1', id: 'q1', held: true, pause: 'edit' }),
    );
    socket.emit(JSON.stringify({ op: 'queue_hold', threadId: 't1', id: 'q1', held: false }));
    await vi.waitFor(() => expect(hold).toHaveBeenCalledTimes(2));

    expect(hold.mock.calls).toEqual([
      ['t1', 'q1', true, 'edit'],
      ['t1', 'q1', false, undefined],
    ]);
  });

  test('a queue_edit that lost its race answers the reqId; without one it stays silent', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, '');
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);

    socket.emit(
      JSON.stringify({ op: 'create', reqId: 'c1', agent: { source: 'custom', id: 'fixture' } }),
    );
    const created = await socket.awaitFrame('created', 20_000);
    const threadId = created.info.threadId;
    const errors = () =>
      socket.frames.filter(
        (f): f is Extract<ThreadServerFrame, { op: 'error' }> => f.op === 'error',
      );

    socket.emit(
      JSON.stringify({ op: 'queue_edit', threadId, id: 'gone', content: 'my correction' }),
    );
    socket.emit(JSON.stringify({ op: 'queue_hold', threadId, id: 'gone', held: true }));
    socket.emit(JSON.stringify({ op: 'queue_send_now', threadId, id: 'gone' }));
    socket.emit(
      JSON.stringify({
        op: 'queue_edit',
        threadId,
        id: 'gone',
        content: 'my correction',
        reqId: 'qe-1',
      }),
    );

    const deadline = Date.now() + 10_000;
    while (errors().length === 0) {
      if (Date.now() > deadline) throw new Error('no error frame for the reqId-carrying edit');
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(errors()).toHaveLength(1);
    expect(errors()[0]).toMatchObject({
      code: 'not-ready',
      reqId: 'qe-1',
      threadId,
      message: 'queued message already dispatched',
    });

    socket.close();
  }, 45_000);

  test('a settings change that names a reqId is answered with whether the agent took it', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, '');
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);

    socket.emit(
      JSON.stringify({ op: 'create', reqId: 'c1', agent: { source: 'custom', id: 'fixture' } }),
    );
    const threadId = (await socket.awaitFrame('created', 20_000)).info.threadId;
    const deadline = Date.now() + 15_000;
    while (manager.getInfo(threadId)?.status !== 'ready') {
      if (Date.now() > deadline) throw new Error('never ready');
      await new Promise((r) => setTimeout(r, 25));
    }

    socket.emit(JSON.stringify({ op: 'set_mode', threadId, modeId: 'plan', reqId: 'cfg-mode' }));
    expect(await socket.awaitFrame('configured', 10_000)).toEqual({
      op: 'configured',
      reqId: 'cfg-mode',
      threadId,
      applied: true,
    });
    socket.frames.length = 0;
    socket.emit(
      JSON.stringify({
        op: 'set_config_option',
        threadId,
        configId: 'model',
        value: 'opus',
        reqId: 'cfg-model',
      }),
    );
    expect(await socket.awaitFrame('configured', 10_000)).toEqual({
      op: 'configured',
      reqId: 'cfg-model',
      threadId,
      applied: false,
    });

    socket.close();
  }, 45_000);

  test('a queue_edit that applies answers its reqId with a queue_edited ack', async () => {
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeFixtureAgent(localDir, 'gate-prompt', { FAKE_RELEASE: releasePath });
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const socket = attachFakeSocket(manager);

    socket.emit(
      JSON.stringify({ op: 'create', reqId: 'c1', agent: { source: 'custom', id: 'fixture' } }),
    );
    const created = await socket.awaitFrame('created', 20_000);
    const threadId = created.info.threadId;
    const status = () => manager.getInfo(threadId)?.status;
    let deadline = Date.now() + 15_000;
    while (status() !== 'ready') {
      if (Date.now() > deadline) throw new Error(`never ready (status ${status()})`);
      await new Promise((r) => setTimeout(r, 25));
    }

    socket.emit(JSON.stringify({ op: 'prompt', threadId, reqId: 'p1', content: 'hold the turn' }));
    deadline = Date.now() + 10_000;
    while (status() !== 'running') {
      if (Date.now() > deadline) throw new Error('turn never opened');
      await new Promise((r) => setTimeout(r, 10));
    }
    socket.emit(JSON.stringify({ op: 'prompt', threadId, reqId: 'p2', content: 'queued text' }));
    deadline = Date.now() + 10_000;
    while ((manager.getInfo(threadId)?.queue ?? []).length === 0) {
      if (Date.now() > deadline) throw new Error('prompt never queued');
      await new Promise((r) => setTimeout(r, 10));
    }
    const queued = manager.getInfo(threadId)?.queue?.[0];
    if (queued === undefined) throw new Error('queue entry missing');

    socket.emit(
      JSON.stringify({
        op: 'queue_edit',
        threadId,
        id: queued.id,
        content: 'edited text',
        reqId: 'qe-ok',
      }),
    );
    const ack = await socket.awaitFrame('queue_edited', 10_000);
    expect(ack).toMatchObject({ op: 'queue_edited', reqId: 'qe-ok', threadId });
    expect(manager.getInfo(threadId)?.queue?.[0]?.content).toBe('edited text');

    writeFileSync(releasePath, 'go');
    socket.close();
  }, 45_000);
});

describe('/collab/thread socket — crash-recovered replay bound', () => {
  function writeCrashStaleThread(
    localDir: string,
    threadId: string,
    events: readonly ThreadEvent[],
    staleLastSeq: number,
  ): void {
    const threadsDir = join(localDir, 'threads');
    mkdirSync(threadsDir, { recursive: true });
    writeFileSync(
      join(threadsDir, `${threadId}.ndjson`),
      `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
    );
    writeFileSync(
      join(threadsDir, `${threadId}.meta.json`),
      JSON.stringify({
        version: 1,
        info: {
          threadId,
          agent: { id: 'codex-acp', name: 'Codex', source: 'registry' },
          title: 'Crashed thread',
          status: 'running',
          createdAt: 1,
          lastActivityAt: 2,
          modes: null,
          configOptions: null,
          lastSeq: staleLastSeq,
        },
        sessionId: 'sess-fixed',
        cwd: localDir,
        agentRef: { source: 'registry', id: 'codex-acp' },
      }),
    );
  }

  const MULTI_CHUNK_EVENTS: ThreadEvent[] = Array.from({ length: 600 }, (_, i) => ({
    kind: 'user_message',
    content: `m${i}`,
    ts: i + 1,
  }));

  test('subscribed announces the durable log end, ahead of every replayed event', async () => {
    const localDir = tmp();
    const threadId = '0a1b2c3d-0000-4000-8000-0000000000c1';
    writeCrashStaleThread(localDir, threadId, MULTI_CHUNK_EVENTS, 2);
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    expect(manager.getInfo(threadId)?.lastSeq).toBe(2);

    const socket = attachFakeSocket(manager);
    socket.emit(JSON.stringify({ op: 'subscribe', threadId, sinceSeq: 0 }));
    const subscribed = await socket.awaitFrame('subscribed');

    expect(subscribed.info.lastSeq).toBe(MULTI_CHUNK_EVENTS.length - 1);

    const deadline = Date.now() + 10_000;
    for (;;) {
      const replayed = socket.frames.filter(
        (f): f is Extract<ThreadServerFrame, { op: 'events' }> => f.op === 'events',
      );
      const delivered = replayed.reduce((n, f) => n + f.events.length, 0);
      if (delivered === MULTI_CHUNK_EVENTS.length) {
        expect(replayed.length).toBeGreaterThan(1);
        expect(replayed[0].fromSeq).toBe(0);
        break;
      }
      if (Date.now() > deadline) throw new Error(`replay stalled at ${delivered} events`);
      await new Promise((r) => setTimeout(r, 25));
    }
    const ops = socket.frames.map((f) => f.op);
    expect(ops.indexOf('subscribed')).toBeLessThan(ops.indexOf('events'));
    socket.close();
  }, 45_000);

  test('a failed log resolution is retried rather than cached for the process', async () => {
    const localDir = tmp();
    const threadId = '0a1b2c3d-0000-4000-8000-0000000000c2';
    const events: ThreadEvent[] = [{ kind: 'user_message', content: 'hello', ts: 1 }];
    writeCrashStaleThread(localDir, threadId, events, 0);
    const logPath = join(localDir, 'threads', `${threadId}.ndjson`);
    rmSync(logPath);
    mkdirSync(logPath);

    const manager = makeManager(tmp(), localDir);
    await manager.init();

    const failing = attachFakeSocket(manager);
    failing.emit(JSON.stringify({ op: 'subscribe', threadId, sinceSeq: 0 }));
    const failure = await failing.awaitFrame('error');
    expect(failure).toMatchObject({ code: 'internal', threadId });
    expect(failing.frames.map((f) => f.op)).not.toContain('subscribed');
    failing.close();

    rmSync(logPath, { recursive: true });
    writeFileSync(logPath, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);

    const retry = attachFakeSocket(manager);
    retry.emit(JSON.stringify({ op: 'subscribe', threadId, sinceSeq: 0 }));
    const subscribed = await retry.awaitFrame('subscribed');
    expect(subscribed.info.lastSeq).toBe(events.length - 1);
    retry.close();
  }, 45_000);

  test('subscribing to a thread that does not exist errors without announcing a window', async () => {
    const manager = makeManager(tmp(), tmp());
    await manager.init();
    const socket = attachFakeSocket(manager);

    socket.emit(JSON.stringify({ op: 'subscribe', threadId: 'nope', sinceSeq: 0 }));
    const err = await socket.awaitFrame('error');

    expect(err.code).toBe('unknown-thread');
    expect(socket.frames.map((f) => f.op)).not.toContain('subscribed');
    socket.close();
  }, 45_000);

  test.each(['succeeds', 'fails', 'is refused'])(
    'a superseded in-flight subscribe that %s cannot replay or retain a second listener',
    async (outcome) => {
      const localDir = tmp();
      const threadId = '0a1b2c3d-0000-4000-8000-0000000000c3';
      writeCrashStaleThread(localDir, threadId, MULTI_CHUNK_EVENTS, 2);
      const manager = makeManager(tmp(), localDir);
      await manager.init();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      const replacementFinished = Promise.withResolvers<void>();
      const obsoleteError = new Error('obsolete log read failed');
      const realSubscribe = manager.subscribe.bind(manager);
      const subscribe = vi
        .spyOn(manager, 'subscribe')
        .mockImplementation(async (...args) => {
          try {
            return await realSubscribe(...args);
          } finally {
            replacementFinished.resolve();
          }
        })
        .mockImplementationOnce(async (...args) => {
          entered.resolve();
          await release.promise;
          try {
            if (outcome === 'fails') throw obsoleteError;
            if (outcome === 'is refused') throw new ThreadOpError('unknown-thread', 'missing');
            return await realSubscribe(...args);
          } finally {
            finished.resolve();
          }
        });
      const unsubscribe = vi.spyOn(manager, 'unsubscribe');
      const loggedError = vi.spyOn(log, 'error');
      const socket = attachFakeSocket(manager);
      try {
        socket.emit(JSON.stringify({ op: 'subscribe', threadId, sinceSeq: 0 }));
        await entered.promise;
        const latest = socket.nextFrame('subscribed', (frame) => frame.fromSeq === 1);
        socket.emit(JSON.stringify({ op: 'subscribe', threadId, sinceSeq: 1 }));
        expect(subscribe).toHaveBeenCalledTimes(2);
        await latest;
        release.resolve();
        await finished.promise;
        await replacementFinished.promise;
        await Promise.resolve();

        expect(socket.frames.filter((frame) => frame.op === 'subscribed')).toEqual([
          expect.objectContaining({ fromSeq: 1 }),
        ]);
        expect(socket.frames.filter((frame) => frame.op === 'error')).toEqual([]);
        if (outcome === 'fails') {
          expect(loggedError).toHaveBeenCalledWith(
            { err: obsoleteError, threadId },
            '[acp-thread-socket] superseded subscription failed',
          );
        } else {
          expect(loggedError).not.toHaveBeenCalled();
        }
        const oldSink = subscribe.mock.calls[0][2];
        expect(unsubscribe.mock.calls.filter(([, sink]) => sink === oldSink)).toHaveLength(2);
        expect(unsubscribe).not.toHaveBeenCalledWith(threadId, subscribe.mock.calls[1][2]);
        const update = socket.nextFrame('info');
        await manager.renameThread(threadId, 'Renamed');
        await update;
        expect(socket.frames.filter((frame) => frame.op === 'info')).toHaveLength(1);
      } finally {
        release.resolve();
        socket.close();
        subscribe.mockRestore();
        unsubscribe.mockRestore();
        loggedError.mockRestore();
      }
    },
    45_000,
  );
});

describe('/collab/thread attachment contracts', () => {
  test.each([
    { op: 'create', images: true },
    { op: 'create', images: false },
    { op: 'prompt', images: true },
    { op: 'prompt', images: false },
    { op: 'steer', images: true },
    { op: 'steer', images: false },
    { op: 'resume', images: true },
    { op: 'resume', images: false },
  ] as const)(
    '$op delivers paths and preserves parts across restart (inline images: $images)',
    async ({ op, images }) => {
      const localDir = tmp();
      const contentDir = tmp();
      writeFixtureAgent(localDir, `echo-blocks,resume${images ? ',images' : ''}`);
      const manager = makeManager(contentDir, localDir);
      await manager.init();
      const socket = attachFakeSocket(manager);
      const attachments = [
        {
          kind: 'path',
          path: '/Downloads/nonce report #1.pdf',
          name: 'nonce report #1.pdf',
          attachmentKind: 'file',
          sizeBytes: 20_000_000,
        },
        {
          kind: 'image',
          path: '/Downloads/original image.png',
          name: 'original image.png',
          data: 'AAAA',
          mimeType: 'image/png',
        },
        {
          kind: 'blob',
          path: '/Downloads/notes.txt',
          name: 'notes.txt',
          data: 'small text',
          textPayload: true,
          mimeType: 'text/plain',
        },
      ];
      const nextEcho = () =>
        socket.nextFrame('events', (frame) =>
          frame.events.some(
            (event) =>
              event.kind === 'session_update' &&
              event.update.sessionUpdate === 'agent_message_chunk' &&
              event.update.content.type === 'text' &&
              event.update.content.text.startsWith('blocks:'),
          ),
        );
      let threadId: string;
      let echo: ReturnType<typeof nextEcho>;
      if (op === 'create') {
        echo = nextEcho();
        const created = socket.nextFrame('created');
        socket.emit(
          JSON.stringify({
            op,
            reqId: 'create-path',
            agent: { source: 'custom', id: 'fixture' },
            prompt: 'inspect it',
            attachments,
          }),
        );
        threadId = (await created).info.threadId;
      } else {
        const info = await manager.createThread({ agent: { source: 'custom', id: 'fixture' } });
        threadId = info.threadId;
        await waitStatus(manager, threadId, 'ready');
        socket.emit(JSON.stringify({ op: 'subscribe', threadId }));
        await socket.awaitFrame('subscribed');
        if (op === 'resume') {
          manager.sendPrompt(threadId, 'first turn');
          await waitStatus(manager, threadId, 'ready');
          await manager.closeThread(threadId);
        }
        echo = nextEcho();
        socket.emit(
          JSON.stringify({
            op,
            reqId: 'send-path',
            threadId,
            content: 'inspect it',
            prompt: 'inspect it',
            attachments,
          }),
        );
      }
      const chunk = (await echo).events.find(
        (event) =>
          event.kind === 'session_update' &&
          event.update.sessionUpdate === 'agent_message_chunk' &&
          event.update.content.type === 'text' &&
          event.update.content.text.startsWith('blocks:'),
      );
      if (
        chunk?.kind !== 'session_update' ||
        chunk.update.sessionUpdate !== 'agent_message_chunk' ||
        chunk.update.content.type !== 'text'
      )
        throw new Error('missing echo');
      const blocks: Array<{ type: string; text?: string }> = JSON.parse(
        chunk.update.content.text.slice('blocks:'.length),
      );
      expect(blocks[0]?.text).toContain('/Downloads/nonce report #1.pdf');
      expect(blocks[0]?.text).toContain('/Downloads/original image.png');
      expect(blocks[0]?.text).toContain('/Downloads/notes.txt');
      expect(blocks.some((block) => block.type === 'image')).toBe(images);
      expect(blocks).toContainEqual({
        type: 'resource',
        resource: { uri: 'attachment:///notes.txt', text: 'small text', mimeType: 'text/plain' },
      });
      await waitStatus(manager, threadId, 'ready');
      await manager.closeThread(threadId);
      socket.close();
      const restarted = makeManager(contentDir, localDir);
      await restarted.init();
      const viewer = attachFakeSocket(restarted);
      viewer.emit(JSON.stringify({ op: 'subscribe', threadId, sinceSeq: 0 }));
      await viewer.awaitFrame('subscribed');
      expect(
        (await viewer.awaitFrame('events')).events.filter((event) => event.kind === 'user_message'),
      ).toContainEqual(expect.objectContaining({ attachments }));
      viewer.close();
    },
    45_000,
  );

  test('the list handshake advertises path-only support and the local frame ceiling', async () => {
    const manager = makeManager(tmp(), tmp());
    await manager.init();
    const socket = attachFakeSocket(manager);
    socket.emit(JSON.stringify({ op: 'list' }));
    expect(await socket.awaitFrame('threads')).toMatchObject({
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
    });
    socket.close();
  });

  test('a dropped contained part produces a replayable bounded event and no path in logs or prompt', async () => {
    const localDir = tmp();
    const contentDir = tmp();
    writeFixtureAgent(localDir, 'echo-blocks');
    const logger = new PinoLogger('attachment-contract', {
      options: { level: 'info' },
      consoleFormat: 'json',
      fileSink: { projectDir: localDir, maxBytes: 1_000_000 },
    });
    const manager = makeManager(contentDir, localDir, logger);
    await manager.init();
    const socket = attachFakeSocket(manager);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'fixture' } });
    await waitStatus(manager, info.threadId, 'ready');
    socket.emit(JSON.stringify({ op: 'subscribe', threadId: info.threadId }));
    await socket.awaitFrame('subscribed');
    const echo = socket.nextFrame('events', (frame) =>
      frame.events.some(
        (event) =>
          event.kind === 'session_update' && event.update.sessionUpdate === 'agent_message_chunk',
      ),
    );
    const nonce = 'nonce-private-attachment-name.pdf';
    socket.emit(
      JSON.stringify({
        op: 'prompt',
        threadId: info.threadId,
        reqId: 'drop',
        content: 'inspect it',
        attachments: [{ kind: 'file', path: `../${nonce}`, name: nonce }],
      }),
    );
    const echoed = (await echo).events.filter((event) => event.kind === 'session_update');
    expect(JSON.stringify(echoed)).not.toContain(nonce);
    expect(
      socket.frames.flatMap((frame) => (frame.op === 'events' ? frame.events : [])),
    ).toContainEqual({
      kind: 'attachment_dropped',
      attachmentKind: 'file',
      reason: 'path-refused',
      ts: expect.any(Number),
    });
    await waitStatus(manager, info.threadId, 'ready');
    await logger.flushFileSink();
    const logs = readFileSync(logsCurrentPath(localDir), 'utf8');
    expect(logs).toContain('dropped attachment parts');
    expect(logs).not.toContain(nonce);
    await manager.closeThread(info.threadId);
    socket.close();
    const restarted = makeManager(contentDir, localDir);
    await restarted.init();
    const viewer = attachFakeSocket(restarted);
    viewer.emit(JSON.stringify({ op: 'subscribe', threadId: info.threadId, sinceSeq: 0 }));
    await viewer.awaitFrame('subscribed');
    expect((await viewer.awaitFrame('events')).events).toContainEqual({
      kind: 'attachment_dropped',
      attachmentKind: 'file',
      reason: 'path-refused',
      ts: expect.any(Number),
    });
    viewer.close();
  }, 45_000);
});

describe('cloud agent host attachment handshake', () => {
  test('the real cloud socket advertises its own frame ceiling and delivers path-only parts', async () => {
    const localDir = tmp();
    writeFixtureAgent(localDir, 'echo-blocks');
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const host = await startAgentHostServer({
      token: 'secret',
      log,
      manager: async () => manager,
      catalog: async () => ({
        agents: [],
        stale: false,
        registryUnreachable: false,
        maxThreads: 8,
      }),
      models: async (agentId) => ({ agentId, candidates: [], reason: 'unsupported' }),
    });
    hosts.push(host);
    const ws = new WebSocket(
      `${host.url.replace('http:', 'ws:')}/collab/thread?project=project&token=secret`,
    );
    await once(ws, 'open');
    const listing = once(ws, 'message');
    ws.send(JSON.stringify({ op: 'list' }));
    const [listed] = await listing;
    const frame: ThreadServerFrame = JSON.parse(String(listed));
    expect(frame).toMatchObject({
      op: 'threads',
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 8 * 1024 * 1024 },
    });
    const attachments = [
      {
        kind: 'path',
        path: '/Downloads/cloud nonce.pdf',
        name: 'cloud nonce.pdf',
        attachmentKind: 'file',
        sizeBytes: 900_000_000,
      },
    ];
    const received: ThreadServerFrame[] = [];
    const echo = new Promise<void>((resolve) =>
      ws.on('message', (raw) => {
        const next: ThreadServerFrame = JSON.parse(String(raw));
        received.push(next);
        if (
          next.op === 'events' &&
          next.events.some(
            (event) =>
              event.kind === 'session_update' &&
              event.update.sessionUpdate === 'agent_message_chunk',
          )
        )
          resolve();
      }),
    );
    ws.send(
      JSON.stringify({
        op: 'create',
        reqId: 'cloud-create',
        agent: { source: 'custom', id: 'fixture' },
        prompt: 'inspect',
        attachments,
      }),
    );
    await echo;
    const events = received.flatMap((next) => (next.op === 'events' ? next.events : []));
    expect(events).toContainEqual(expect.objectContaining({ kind: 'user_message', attachments }));
    const chunk = events.find(
      (event) =>
        event.kind === 'session_update' && event.update.sessionUpdate === 'agent_message_chunk',
    );
    if (
      chunk?.kind !== 'session_update' ||
      chunk.update.sessionUpdate !== 'agent_message_chunk' ||
      chunk.update.content.type !== 'text'
    )
      throw new Error('missing cloud echo');
    const blocks: Array<{ type: string; text?: string }> = JSON.parse(
      chunk.update.content.text.slice('blocks:'.length),
    );
    expect(blocks[0]?.text).toContain('/Downloads/cloud nonce.pdf');
    const closed = once(ws, 'close');
    ws.close();
    await closed;
  }, 45_000);
});

test.each(['local', 'cloud'] as const)(
  'real %s overflow logs a bounded kind without attachment identity',
  async (hostKind) => {
    const localDir = tmp();
    const logger = new PinoLogger('attachment-overflow', {
      options: { level: 'info' },
      consoleFormat: 'json',
      fileSink: { projectDir: localDir, maxBytes: 1_000_000 },
    });
    const manager = makeManager(tmp(), localDir, logger);
    await manager.init();
    let local: ReturnType<typeof createCollaborationHost> | undefined;
    let http: ReturnType<typeof createServer> | undefined;
    const beforeOverflow = getMetrics().threadMessageTooLargeCount;
    let url: string;
    const maximum = hostKind === 'local' ? 1024 * 1024 : 8 * 1024 * 1024;
    if (hostKind === 'local') {
      local = createCollaborationHost({
        hocuspocus: new Hocuspocus({ quiet: true }),
        acpThreadManager: manager,
        log: logger,
      });
      const collaboration = local;
      http = createServer();
      http.on('upgrade', (request, socket, head) =>
        collaboration.handleUpgrade(request, socket, head),
      );
      http.listen(0, '127.0.0.1');
      await once(http, 'listening');
      const address = http.address();
      if (typeof address === 'string' || address === null)
        throw new Error('No test socket address');
      url = `ws://127.0.0.1:${address.port}/collab/thread`;
    } else {
      const host = await startAgentHostServer({
        token: 'secret',
        log: logger,
        manager: async () => manager,
        catalog: async () => ({
          agents: [],
          stale: false,
          registryUnreachable: false,
          maxThreads: 8,
        }),
        models: async (agentId) => ({ agentId, candidates: [], reason: 'unsupported' }),
      });
      hosts.push(host);
      url = `${host.url.replace('http:', 'ws:')}/collab/thread?project=project&token=secret`;
    }
    const socket = new WebSocket(url);
    try {
      await once(socket, 'open');
      const accepted = once(socket, 'message');
      const shell = JSON.stringify({ op: 'list', padding: '' });
      const under = JSON.stringify({
        op: 'list',
        padding: 'x'.repeat(maximum - Buffer.byteLength(shell) - 1),
      });
      expect(Buffer.byteLength(under)).toBe(maximum - 1);
      socket.send(under);
      const [rawAccepted] = await accepted;
      expect(JSON.parse(String(rawAccepted))).toMatchObject({
        op: 'threads',
        attachmentCapabilities: { maxFrameBytes: maximum },
      });
      const closed = once(socket, 'close');
      socket.send(
        JSON.stringify({
          op: 'prompt',
          content: `nonce-overflow-private.pdf${'x'.repeat(maximum)}`,
        }),
      );
      expect((await closed)[0]).toBe(1009);
      expect(getMetrics().threadMessageTooLargeCount).toBe(
        beforeOverflow + (hostKind === 'local' ? 1 : 0),
      );
      await vi.waitFor(async () => {
        await logger.flushFileSink();
        expect(readFileSync(logsCurrentPath(localDir), 'utf8')).toContain(
          '[acp-thread-socket] socket error',
        );
      });
      const output = readFileSync(logsCurrentPath(localDir), 'utf8');
      const rows: Array<Record<string, unknown>> = output
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const overflow = rows.find((row) => row.msg === '[acp-thread-socket] socket error');
      expect(overflow).toMatchObject({ kind: 'frame-overflow' });
      expect(overflow).not.toHaveProperty('err');
      expect(output).not.toContain('nonce-overflow-private.pdf');
    } finally {
      socket.terminate();
      const localServer = local;
      if (localServer !== undefined) {
        await localServer.shutdown();
        const httpServer = http;
        if (httpServer !== undefined)
          await new Promise<void>((resolve, reject) =>
            httpServer.close((error) => (error ? reject(error) : resolve())),
          );
      }
    }
  },
);
