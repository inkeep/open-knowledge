import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  ThreadAgentInfo,
  ThreadClientFrame,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { Page } from '@playwright/test';
import type { WorkerServer } from './_helpers';

const FIXTURE_FRAME_TIMEOUT_MS = 20_000;

interface HiddenChatAgent {
  readonly agent: ThreadAgentInfo;
  readonly agentId: string;
  readonly threadId: string;
  createThread(): Promise<string>;
  renameThread(threadId: string, title: string): Promise<void>;
  release(): void;
  waitForFinalChunk(targetThreadId?: string): Promise<void>;
  finish(): void;
  closeThread(threadId: string): Promise<void>;
  trackBrowserLaunches(page: Page): void;
  close(): Promise<void>;
}

function requestFrame(payload: string | Buffer): { op: string; reqId: string } | null {
  let frame: unknown;
  try {
    frame = JSON.parse(typeof payload === 'string' ? payload : payload.toString('utf8'));
  } catch {
    return null;
  }
  if (typeof frame !== 'object' || frame === null) return null;
  if (!('op' in frame) || !('reqId' in frame)) return null;
  if (typeof frame.op !== 'string' || typeof frame.reqId !== 'string') return null;
  return { op: frame.op, reqId: frame.reqId };
}

const ROSTER_REFRESH_INTERVAL_MS = 50;

const pauseBeforeRosterRefresh = () => delay(ROSTER_REFRESH_INTERVAL_MS);

export async function closeThreadAndDelete(
  id: string,
  send: (frame: ThreadClientFrame) => void,
  waitForFrame: (
    matches: (frame: ThreadServerFrame) => boolean,
    fromIndex: number,
    deadline: number,
  ) => Promise<ThreadServerFrame>,
  frameIndex: () => number,
  pauseBeforeRefresh: () => Promise<void>,
): Promise<void> {
  let rosterFromIndex = frameIndex();
  send({ op: 'close', threadId: id });
  const closeDeadline = performance.now() + FIXTURE_FRAME_TIMEOUT_MS;
  for (;;) {
    const roster = await waitForFrame(
      (frame) => frame.op === 'threads',
      rosterFromIndex,
      closeDeadline,
    );
    if (roster.op !== 'threads') {
      throw new Error(`thread fixture roster wait resolved a ${roster.op} frame`);
    }
    const thread = roster.threads.find((candidate) => candidate.threadId === id);
    if (thread === undefined) return;
    if (thread.archived === true) break;
    await pauseBeforeRefresh();
    rosterFromIndex = frameIndex();
    send({ op: 'list' });
  }
  const deleteFromIndex = frameIndex();
  send({ op: 'delete', threadId: id });
  await waitForFrame(
    (frame) => frame.op === 'threads' && !frame.threads.some((thread) => thread.threadId === id),
    deleteFromIndex,
    performance.now() + FIXTURE_FRAME_TIMEOUT_MS,
  );
}

export async function startHiddenChatAgent(
  workerServer: WorkerServer,
  name = 'Hidden activity fixture',
  program?: string,
): Promise<HiddenChatAgent> {
  const localDir = join(workerServer.contentDir, '.openknowledge', 'local');
  mkdirSync(localDir, { recursive: true });
  const agentId = `hidden-chat-${randomUUID()}`;
  const scriptPath = join(localDir, `${agentId}.mjs`);
  const releasePath = join(localDir, `${agentId}.release`);
  const finishPath = join(localDir, `${agentId}.finish`);
  writeFileSync(
    scriptPath,
    program ??
      `import { existsSync, watch } from 'node:fs';
import { dirname } from 'node:path';
const releasePath = ${JSON.stringify(releasePath)};
const finishPath = ${JSON.stringify(finishPath)};
const write = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
const notify = (text) => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'hidden-chat-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\\n');
  while (newline !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\\n');
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    const reply = (result) => write({ jsonrpc: '2.0', id: frame.id, result });
    if (frame.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {} });
    else if (frame.method === 'session/new') reply({ sessionId: 'hidden-chat-session' });
    else if (frame.method === 'session/prompt') {
      let released = false;
      const watcher = watch(dirname(releasePath), { persistent: false }, () => complete());
      const complete = () => {
        if (released || !existsSync(releasePath)) return;
        released = true;
        watcher.close();
        notify(' and completed while hidden');
        const finishWatcher = watch(dirname(finishPath), { persistent: false }, () => finish());
        const finish = () => {
          if (!existsSync(finishPath)) return;
          finishWatcher.close();
          reply({ stopReason: 'end_turn' });
        };
        finish();
      };
      notify('Streaming');
      complete();
    } else if (frame.id !== undefined) reply({});
  }
});
`,
  );
  const agentsPath = join(localDir, 'acp-agents.json');
  const agentsFileExisted = existsSync(agentsPath);
  const failuresOf = (steps: ReadonlyArray<() => void>): unknown[] =>
    steps.flatMap((step) => {
      try {
        step();
        return [];
      } catch (error) {
        return [error];
      }
    });
  const removeOwnFiles = (): unknown[] =>
    failuresOf(
      [scriptPath, releasePath, finishPath].map((path) => () => rmSync(path, { force: true })),
    );
  const unregister = (): void => {
    const otherAgents = existsSync(agentsPath)
      ? (JSON.parse(readFileSync(agentsPath, 'utf8')) as Array<{ id?: unknown }>).filter(
          (agent) => agent.id !== agentId,
        )
      : [];
    if (otherAgents.length === 0 && !agentsFileExisted) rmSync(agentsPath, { force: true });
    else writeFileSync(agentsPath, JSON.stringify(otherAgents));
  };
  const reclaimFiles = (): unknown[] => [...removeOwnFiles(), ...failuresOf([unregister])];
  const setupFailure = (error: unknown, cleanupFailures: readonly unknown[]): unknown =>
    cleanupFailures.length === 0
      ? error
      : new AggregateError([error, ...cleanupFailures], 'hidden chat agent setup failed', {
          cause: error,
        });
  let registryBefore: string | null = null;
  try {
    registryBefore = agentsFileExisted ? readFileSync(agentsPath, 'utf8') : null;
    const registeredAgents =
      registryBefore === null ? [] : (JSON.parse(registryBefore) as unknown[]);
    writeFileSync(
      agentsPath,
      JSON.stringify([
        ...registeredAgents,
        {
          id: agentId,
          name,
          command: process.execPath,
          args: [scriptPath],
        },
      ]),
    );
  } catch (error) {
    const registryAsBefore = (): void => {
      if (!agentsFileExisted) rmSync(agentsPath, { force: true });
      else if (registryBefore !== null) writeFileSync(agentsPath, registryBefore);
    };
    throw setupFailure(error, [...failuresOf([registryAsBefore]), ...removeOwnFiles()]);
  }
  const socket = new WebSocket(`ws://127.0.0.1:${workerServer.port}/collab/thread`);
  const orReclaim = async <T>(
    step: Promise<T>,
    undoFirst: () => Promise<void> = async () => {},
  ): Promise<T> => {
    try {
      return await step;
    } catch (error) {
      const cleanupFailures: unknown[] = [];
      await undoFirst().catch((undoError: unknown) => cleanupFailures.push(undoError));
      socket.close();
      throw setupFailure(error, [...cleanupFailures, ...reclaimFiles()]);
    }
  };
  const frames: ThreadServerFrame[] = [];
  const listeners = new Set<(frame: ThreadServerFrame) => void>();
  socket.addEventListener('message', (event) => {
    const frame = JSON.parse(String(event.data)) as ThreadServerFrame;
    frames.push(frame);
    for (const listener of listeners) listener(frame);
  });
  await orReclaim(
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('thread fixture socket did not open in time')),
        FIXTURE_FRAME_TIMEOUT_MS,
      );
      socket.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      socket.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error('thread fixture socket failed'));
        },
        { once: true },
      );
    }),
  );
  const send = (frame: ThreadClientFrame) => socket.send(JSON.stringify(frame));
  const waitForFrame = (
    matches: (frame: ThreadServerFrame) => boolean,
    fromIndex = 0,
    deadline = performance.now() + FIXTURE_FRAME_TIMEOUT_MS,
  ) =>
    new Promise<ThreadServerFrame>((resolve, reject) => {
      const found = frames.slice(fromIndex).find(matches);
      if (found !== undefined) {
        resolve(found);
        return;
      }
      const timer = setTimeout(
        () => {
          listeners.delete(listener);
          reject(
            new Error(
              `thread fixture frame timeout; saw ${frames.map((frame) => frame.op).join(', ')}`,
            ),
          );
        },
        Math.max(0, deadline - performance.now()),
      );
      const listener = (frame: ThreadServerFrame) => {
        if (!matches(frame)) return;
        clearTimeout(timer);
        listeners.delete(listener);
        resolve(frame);
      };
      listeners.add(listener);
    });
  const closeThread = (id: string): Promise<void> =>
    closeThreadAndDelete(id, send, waitForFrame, () => frames.length, pauseBeforeRosterRefresh);
  const reqId = `create-${randomUUID()}`;
  send({ op: 'create', reqId, agent: { source: 'custom', id: agentId } });
  const created = await orReclaim(
    waitForFrame((frame) => frame.op === 'created' && frame.reqId === reqId),
  );
  if (created.op !== 'created') throw new Error('fixture thread did not return its created frame');
  const threadId = created.info.threadId;
  await orReclaim(
    waitForFrame(
      (frame) =>
        frame.op === 'info' && frame.info.threadId === threadId && frame.info.status === 'ready',
    ),
    () => closeThread(threadId),
  );

  const pendingBrowserLaunches = new Set<string>();
  const launchListeners = new Set<() => void>();
  const settleBrowserLaunch = (launchReqId: string) => {
    if (!pendingBrowserLaunches.delete(launchReqId)) return;
    for (const listener of launchListeners) listener();
  };
  const browserLaunchesSettled = () =>
    new Promise<void>((resolve, reject) => {
      if (pendingBrowserLaunches.size === 0) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        launchListeners.delete(listener);
        reject(
          new Error(
            `browser thread launches never answered: ${[...pendingBrowserLaunches].join(', ')}`,
          ),
        );
      }, FIXTURE_FRAME_TIMEOUT_MS);
      const listener = () => {
        if (pendingBrowserLaunches.size > 0) return;
        clearTimeout(timer);
        launchListeners.delete(listener);
        resolve();
      };
      launchListeners.add(listener);
    });
  const trackBrowserLaunches = (page: Page) => {
    page.on('websocket', (browserSocket) => {
      if (!new URL(browserSocket.url()).pathname.endsWith('/collab/thread')) return;
      const sentLaunches = new Set<string>();
      const settleSentLaunches = () => {
        for (const reqId of sentLaunches) settleBrowserLaunch(reqId);
      };
      browserSocket.on('framesent', ({ payload }) => {
        const frame = requestFrame(payload);
        if (frame?.op !== 'create') return;
        sentLaunches.add(frame.reqId);
        pendingBrowserLaunches.add(frame.reqId);
      });
      browserSocket.on('framereceived', ({ payload }) => {
        const frame = requestFrame(payload);
        if (frame?.op === 'created' || frame?.op === 'error') settleBrowserLaunch(frame.reqId);
      });
      browserSocket.on('close', settleSentLaunches);
      page.once('close', settleSentLaunches);
    });
  };

  return {
    agent: created.info.agent,
    agentId,
    threadId,
    renameThread: async (id, title) => {
      const from = frames.length;
      send({ op: 'rename', threadId: id, title });
      await waitForFrame(
        (frame) =>
          (frame.op === 'info' && frame.info.threadId === id && frame.info.title === title) ||
          (frame.op === 'threads' &&
            frame.threads.some((thread) => thread.threadId === id && thread.title === title)),
        from,
      );
    },
    createThread: async () => {
      const nextReqId = `create-${randomUUID()}`;
      send({ op: 'create', reqId: nextReqId, agent: { source: 'custom', id: agentId } });
      const nextCreated = await waitForFrame(
        (frame) => frame.op === 'created' && frame.reqId === nextReqId,
      );
      if (nextCreated.op !== 'created') throw new Error('fixture thread was not created');
      return nextCreated.info.threadId;
    },
    release: () => writeFileSync(releasePath, 'ready'),
    waitForFinalChunk: async (targetThreadId = threadId) => {
      if (targetThreadId !== threadId) {
        const subscribeFromIndex = frames.length;
        send({ op: 'subscribe', threadId: targetThreadId, sinceSeq: 0 });
        await waitForFrame(
          (frame) => frame.op === 'subscribed' && frame.threadId === targetThreadId,
          subscribeFromIndex,
        );
      }
      await waitForFrame(
        (frame) =>
          frame.op === 'events' &&
          frame.threadId === targetThreadId &&
          frame.events.some(
            (event) =>
              event.kind === 'session_update' &&
              event.update.sessionUpdate === 'agent_message_chunk' &&
              event.update.content.type === 'text' &&
              event.update.content.text === ' and completed while hidden',
          ),
      );
    },
    finish: () => writeFileSync(finishPath, 'ready'),
    closeThread,
    trackBrowserLaunches,
    close: async () => {
      const failures: unknown[] = [];
      await browserLaunchesSettled().catch((error: unknown) => failures.push(error));
      const roster = await (async () => {
        const listFromIndex = frames.length;
        send({ op: 'list' });
        return waitForFrame((frame) => frame.op === 'threads', listFromIndex);
      })().catch((error: unknown) => {
        failures.push(error);
        return undefined;
      });
      const agentThreadIds =
        roster?.op === 'threads'
          ? roster.threads
              .filter((thread) => thread.agent.id === agentId)
              .map((thread) => thread.threadId)
          : [];
      for (const id of new Set([threadId, ...agentThreadIds])) {
        await closeThread(id).catch((error: unknown) => failures.push(error));
      }
      socket.close();
      failures.push(...reclaimFiles());
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'hidden chat agent close failed');
    },
  };
}

export async function withHiddenChatAgent(
  workerServer: WorkerServer,
  use: (agent: HiddenChatAgent) => Promise<void>,
  name?: string,
  program?: string,
): Promise<void> {
  const agent = await startHiddenChatAgent(workerServer, name, program);
  const createdThreadIds: string[] = [];
  const failures: unknown[] = [];
  await use({
    ...agent,
    createThread: async () => {
      const id = await agent.createThread();
      createdThreadIds.push(id);
      return id;
    },
  }).catch((error: unknown) => failures.push(error));
  for (const id of createdThreadIds) {
    await agent.closeThread(id).catch((error: unknown) => failures.push(error));
  }
  await agent.close().catch((error: unknown) => failures.push(error));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, 'hidden chat run and its cleanup failed');
}
