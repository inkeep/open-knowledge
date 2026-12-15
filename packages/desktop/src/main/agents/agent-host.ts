import { createInterface } from 'node:readline';
import {
  LOGGER_OWNED_FIELDS,
  RENDERER_LOG_MAX_MESSAGE_BYTES,
  scrubSecrets,
  type TerminalCli,
  truncateLogMessage,
} from '@inkeep/openknowledge-core';
import {
  type AcpCatalogSuccess,
  AcpCatalogSuccessSchema,
} from '@inkeep/openknowledge-core/schemas/api';
import type { AppChat } from '@inkeep/openknowledge-core/server';
import type {
  AgentBrain,
  AgentHostEndpoint,
  AgentHostIncoming,
  AgentHostOutgoing,
  TerminalSessionId,
} from '../../shared/agent-host.ts';
import type { DesktopLogger } from '../desktop-logger.ts';
import { createTerminalFolderRequests } from './terminal-folder-requests.ts';

type ForwardLog = Pick<DesktopLogger, 'debug' | 'info' | 'warn' | 'error'>;

function levelOf(level: unknown): keyof ForwardLog {
  if (typeof level !== 'number') return 'info';
  if (level < 30) return 'debug';
  if (level < 40) return 'info';
  if (level < 50) return 'warn';
  return 'error';
}

function parseRecord(text: string): Record<string, unknown> | null {
  if (!text.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function boundedFields(fields: Record<string, unknown>): Record<string, unknown> {
  const encoded = JSON.stringify(fields);
  return encoded.length <= RENDERER_LOG_MAX_MESSAGE_BYTES
    ? fields
    : { hostFields: truncateLogMessage(encoded) };
}

function forwardLine(line: string, stream: 'stdout' | 'stderr', log: ForwardLog): void {
  if (line === '') return;
  const scrubbed = scrubSecrets(line);
  const record = parseRecord(scrubbed);
  if (record === null || typeof record.msg !== 'string') {
    log[stream === 'stderr' ? 'warn' : 'info']({ stream }, truncateLogMessage(scrubbed));
    return;
  }
  const { level, pid, name, msg, err, error } = record;
  const fields: Record<string, unknown> = { ...record };
  for (const key of [...LOGGER_OWNED_FIELDS, 'err', 'error']) delete fields[key];
  if (err !== undefined) fields.hostErr = err;
  if (error !== undefined) fields.hostError = error;
  log[levelOf(level)](
    {
      ...boundedFields(fields),
      ...(typeof name === 'string' ? { hostLogger: name } : {}),
      hostPid: pid,
    },
    truncateLogMessage(msg),
  );
}

export function forwardAgentHostOutput(
  child: {
    readonly stdout?: NodeJS.ReadableStream | null;
    readonly stderr?: NodeJS.ReadableStream | null;
  },
  log: ForwardLog,
): Promise<void> {
  const streams = (['stdout', 'stderr'] as const).flatMap((name) => {
    const input = child[name];
    if (!input) return [];
    const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    lines.on('line', (line) => {
      try {
        forwardLine(line, name, log);
      } catch (err) {
        log.warn({ err, stream: name }, '[agent-host] output line could not be forwarded');
      }
    });
    return [
      new Promise<void>((resolve) => {
        lines.once('close', () => resolve());
        lines.on('error', (err) => {
          log.warn({ err, stream: name }, '[agent-host] output stream failed');
          lines.close();
          resolve();
        });
      }),
    ];
  });
  return Promise.all(streams).then(() => undefined);
}

export interface AgentHostChild {
  on(event: 'message', listener: (message: AgentHostOutgoing) => void): void;
  on(event: 'exit', listener: (code: number) => void): void;
  postMessage(message: AgentHostIncoming): void;
  kill(): boolean;
}

export const CATALOG_READ_TIMEOUT_MS = 15_000;

export interface AgentHostDeps {
  readonly fork: () => AgentHostChild;
  readonly onThreadStarted?: (key: string) => void;
  readonly onChats?: (chats: readonly AppChat[]) => void;
  readonly fetchFrom?: typeof fetch;
  readonly log: Pick<DesktopLogger, 'info' | 'warn'>;
}

export function createAgentHost({
  fork,
  onThreadStarted = () => {},
  onChats = () => {},
  fetchFrom = fetch,
  log,
}: AgentHostDeps) {
  let child: AgentHostChild | undefined;
  let ready: Promise<{ url: string; token: string }> | undefined;
  const terminalFolders = createTerminalFolderRequests<AgentHostChild>();

  const ensure = () => {
    if (ready === undefined || child === undefined) {
      const forkedAt = performance.now();
      const started = fork();
      let answered = false;
      child = started;
      ready = new Promise((resolve, reject) => {
        started.on('message', (message) => {
          if (message?.type === 'ready') {
            answered = true;
            log.info(
              { event: 'agent-host.ready', elapsedMs: Math.round(performance.now() - forkedAt) },
              '[agent-host] ready',
            );
            resolve({ url: message.url, token: message.token });
          }
          if (message?.type === 'thread-started') onThreadStarted(message.key);
          if (message?.type === 'chats') onChats(message.chats);
          if (message?.type === 'terminal-folder' || message?.type === 'terminal-folder-failed')
            terminalFolders.answer(message);
        });
        started.on('exit', (code) => {
          terminalFolders.hostExited(started, code);
          if (child === started) {
            child = undefined;
            ready = undefined;
            onChats([]);
            if (!answered)
              log.warn(
                {
                  event: 'agent-host.exited-before-ready',
                  code,
                  elapsedMs: Math.round(performance.now() - forkedAt),
                },
                '[agent-host] exited before it was ready',
              );
          }
          reject(new Error(`The agent host exited with code ${code} before it was ready.`));
        });
      });
    }
    return { child, ready };
  };

  return {
    warm(): void {
      try {
        void ensure().ready.catch(() => undefined);
      } catch (err) {
        log.warn({ event: 'agent-host.start-failed', err }, '[agent-host] could not start');
      }
    },
    async endpointFor(brain: AgentBrain): Promise<AgentHostEndpoint> {
      const running = ensure();
      const { url, token } = await running.ready;
      running.child.postMessage({ type: 'register', project: brain });
      const threadUrl = new URL('/collab/thread', url.replace(/^http/, 'ws'));
      threadUrl.searchParams.set('project', brain.key);
      threadUrl.searchParams.set('token', token);
      return { threadUrl: threadUrl.toString(), apiBase: url, token };
    },
    async catalog(): Promise<AcpCatalogSuccess> {
      const abort = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(new Error('The agent host did not answer in time.'));
        }, CATALOG_READ_TIMEOUT_MS);
      });
      try {
        const { url, token } = await Promise.race([ensure().ready, deadline]);
        const target = new URL('/api/acp/catalog', url);
        target.searchParams.set('token', token);
        const response = await Promise.race([
          fetchFrom(target, { signal: abort.signal }),
          deadline,
        ]);
        if (!response.ok) throw new Error(`The agent host answered ${response.status}.`);
        return AcpCatalogSuccessSchema.parse(await Promise.race([response.json(), deadline]));
      } finally {
        clearTimeout(timer);
      }
    },
    async terminalSession(
      project: AgentBrain,
      cli: TerminalCli,
      sessionId: TerminalSessionId,
    ): Promise<string> {
      const running = ensure();
      return terminalFolders.request(running.child, running.ready, (requestId) =>
        running.child.postMessage({
          type: 'prepare-terminal-session',
          requestId,
          project,
          cli,
          sessionId,
        }),
      );
    },
    stop() {
      child?.kill();
      child = undefined;
      ready = undefined;
    },
  };
}
