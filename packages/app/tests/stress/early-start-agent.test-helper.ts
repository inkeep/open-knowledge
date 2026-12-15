import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ThreadClientFrame,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { WorkerServer } from './_helpers';
import { closeThreadAndDelete } from './hidden-chat-transport.test-helper';

const FRAME_TIMEOUT_MS = 20_000;
const ROSTER_REFRESH_INTERVAL_MS = 50;

export interface EarlyStartAgentEvent {
  readonly event: 'start' | 'session' | 'session-failed' | 'prompt' | 'exit';
  readonly pid: number;
  readonly threadId: string | null;
  readonly at: number;
}

export interface EarlyStartAgent {
  readonly agentId: string;
  readonly name: string;
  events(): EarlyStartAgentEvent[];
  releaseSessions(): void;
  dropResumeCapability(): void;
  closeChats(threadIds: Iterable<string>): Promise<void>;
  unregister(): void;
}

export const EARLY_START_AGENT_SCRIPT = `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const threadId = process.env.OK_CONNECTION_ID ?? null;
const record = (event) =>
  appendFileSync(
    process.env.EARLY_START_LOG,
    JSON.stringify({ event, pid: process.pid, threadId, at: Date.now() }) + '\\n',
  );
record('start');
process.on('exit', () => record('exit'));
process.on('SIGTERM', () => process.exit(0));
const write = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
const after = (ms, fn) => (ms > 0 ? setTimeout(fn, ms) : fn());
process.stdin.on('end', () => process.exit(0));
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
    if (frame.method === 'initialize') {
      after(Number(process.env.EARLY_START_INIT_MS ?? 0), () =>
        reply({
          protocolVersion: 1,
          agentCapabilities:
            process.env.EARLY_START_RESUMABLE === '1' && !existsSync(process.env.EARLY_START_NO_RESUME)
              ? { loadSession: true }
              : {},
        }),
      );
    } else if (frame.method === 'session/new') {
      const failedSoFar = readFileSync(process.env.EARLY_START_LOG, 'utf8')
        .split('\\n')
        .filter((line) => line.includes('"session-failed"')).length;
      if (failedSoFar < Number(process.env.EARLY_START_FAILED_SESSIONS ?? 0)) {
        record('session-failed');
        const failure = process.env.EARLY_START_SESSION_FAILURE;
        const error =
          failure === 'auth'
            ? { code: -32000, message: 'Authentication required' }
            : { code: -32603, message: 'Session setup failed' };
        write({ jsonrpc: '2.0', id: frame.id, error });
        continue;
      }
      const answer = () =>
        after(Number(process.env.EARLY_START_SESSION_MS ?? 0), () => {
          reply({ sessionId: 'early-start-' + process.pid });
          record('session');
        });
      const release = process.env.EARLY_START_RELEASE;
      if (release === '') answer();
      else {
        const waiting = setInterval(() => {
          if (!existsSync(release)) return;
          clearInterval(waiting);
          answer();
        }, 20);
      }
    } else if (frame.method === 'session/load' && process.env.EARLY_START_FAIL_LOAD === '1') {
      write({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'Session not found' } });
    } else if (frame.method === 'session/prompt') {
      record('prompt');
      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: frame.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answered' } },
        },
      });
      reply({ stopReason: 'end_turn' });
    } else if (frame.id !== undefined) reply({});
  }
});
`;

export function registerEarlyStartAgent(
  workerServer: WorkerServer,
  delays: {
    readonly initializeMs?: number;
    readonly sessionMs?: number;
    readonly resumable?: boolean;
    readonly holdSessions?: boolean;
    readonly failedSessions?: number;
    readonly sessionFailure?: 'error' | 'auth';
    readonly failedLoads?: boolean;
  } = {},
): EarlyStartAgent {
  const localDir = join(workerServer.contentDir, '.openknowledge', 'local');
  mkdirSync(localDir, { recursive: true });
  const agentId = `early-start-${randomUUID()}`;
  const name = 'Early start fixture';
  const scriptPath = join(localDir, `${agentId}.mjs`);
  const logPath = join(localDir, `${agentId}.jsonl`);
  const releasePath = join(localDir, `${agentId}.release`);
  const noResumePath = join(localDir, `${agentId}.no-resume`);
  const agentsPath = join(localDir, 'acp-agents.json');
  const agentsFileExisted = existsSync(agentsPath);
  const registered = (): Array<{ id?: unknown }> =>
    existsSync(agentsPath)
      ? (JSON.parse(readFileSync(agentsPath, 'utf8')) as Array<{ id?: unknown }>)
      : [];
  writeFileSync(scriptPath, EARLY_START_AGENT_SCRIPT);
  writeFileSync(
    agentsPath,
    JSON.stringify([
      ...registered(),
      {
        id: agentId,
        name,
        command: process.execPath,
        args: [scriptPath],
        env: {
          EARLY_START_LOG: logPath,
          EARLY_START_INIT_MS: String(delays.initializeMs ?? 0),
          EARLY_START_SESSION_MS: String(delays.sessionMs ?? 0),
          EARLY_START_RESUMABLE: delays.resumable === true ? '1' : '0',
          EARLY_START_RELEASE: delays.holdSessions === true ? releasePath : '',
          EARLY_START_NO_RESUME: noResumePath,
          EARLY_START_FAILED_SESSIONS: String(delays.failedSessions ?? 0),
          EARLY_START_SESSION_FAILURE: delays.sessionFailure ?? 'error',
          EARLY_START_FAIL_LOAD: delays.failedLoads === true ? '1' : '0',
        },
      },
    ]),
  );
  return {
    agentId,
    name,
    events: () => earlyStartAgentEvents(logPath),
    releaseSessions: () => writeFileSync(releasePath, ''),
    dropResumeCapability: () => writeFileSync(noResumePath, ''),
    closeChats: (threadIds) => closeChats(workerServer, agentId, threadIds),
    unregister: () => {
      const others = registered().filter((agent) => agent.id !== agentId);
      if (others.length === 0 && !agentsFileExisted) rmSync(agentsPath, { force: true });
      else writeFileSync(agentsPath, JSON.stringify(others));
      rmSync(scriptPath, { force: true });
      rmSync(logPath, { force: true });
      rmSync(releasePath, { force: true });
      rmSync(noResumePath, { force: true });
    },
  };
}

export function earlyStartAgentEvents(logPath: string): EarlyStartAgentEvent[] {
  return existsSync(logPath)
    ? readFileSync(logPath, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as EarlyStartAgentEvent)
    : [];
}

export async function closeChats(
  workerServer: WorkerServer,
  agentId: string,
  threadIds: Iterable<string>,
): Promise<void> {
  const socket = new WebSocket(`ws://127.0.0.1:${workerServer.port}/collab/thread`);
  const frames: ThreadServerFrame[] = [];
  const listeners = new Set<(frame: ThreadServerFrame) => void>();
  socket.addEventListener('message', (event) => {
    const frame = JSON.parse(String(event.data)) as ThreadServerFrame;
    frames.push(frame);
    for (const listener of listeners) listener(frame);
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('the cleanup thread socket did not open in time')),
      FRAME_TIMEOUT_MS,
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
        reject(new Error('the cleanup thread socket failed'));
      },
      { once: true },
    );
  });
  const waitForFrame = (
    matches: (frame: ThreadServerFrame) => boolean,
    fromIndex: number,
    deadline: number,
  ): Promise<ThreadServerFrame> =>
    new Promise((resolve, reject) => {
      const found = frames.slice(fromIndex).find(matches);
      if (found !== undefined) {
        resolve(found);
        return;
      }
      const listener = (frame: ThreadServerFrame): void => {
        if (!matches(frame)) return;
        clearTimeout(timer);
        listeners.delete(listener);
        resolve(frame);
      };
      const timer = setTimeout(
        () => {
          listeners.delete(listener);
          reject(new Error(`cleanup frame timeout; saw ${frames.map((f) => f.op).join(', ')}`));
        },
        Math.max(0, deadline - performance.now()),
      );
      listeners.add(listener);
    });
  try {
    const listedFrom = frames.length;
    socket.send(JSON.stringify({ op: 'list' } satisfies ThreadClientFrame));
    const roster = await waitForFrame(
      (frame) => frame.op === 'threads',
      listedFrom,
      performance.now() + FRAME_TIMEOUT_MS,
    );
    const agentChats =
      roster.op === 'threads'
        ? roster.threads
            .filter((thread) => thread.agent.id === agentId)
            .map((thread) => thread.threadId)
        : [];
    for (const id of new Set([...threadIds, ...agentChats])) {
      await closeThreadAndDelete(
        id,
        (frame: ThreadClientFrame) => socket.send(JSON.stringify(frame)),
        waitForFrame,
        () => frames.length,
        () => new Promise((resolve) => setTimeout(resolve, ROSTER_REFRESH_INTERVAL_MS)),
      );
    }
  } finally {
    socket.close();
  }
}
