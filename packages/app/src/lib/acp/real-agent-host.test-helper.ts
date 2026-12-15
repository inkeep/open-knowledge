import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PromptCapabilities } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { AgentSessionManager } from '@inkeep/openknowledge-server';
import {
  AcpRegistry,
  AcpThreadManager,
  attachAcpThreadSocket,
  getLogger,
} from '@inkeep/openknowledge-server';
import { createDocExtensions } from '@inkeep/openknowledge-server/doc-extensions';
import { vi } from 'vitest';
import { AgentThreadClient } from './thread-client';

const log = getLogger('real-agent-host-test');
const SOCKET_URL = 'ws://real-agent-host/collab/thread';

export interface ScriptedAgent {
  readonly id: string;
  readonly prompt: string;
}

export const ASKING_AGENT: ScriptedAgent = {
  id: 'asking-agent',
  prompt: `
  const said = JSON.stringify(msg.params.prompt);
  const ask = (n) =>
    request('session/request_permission', {
      toolCall: { toolCallId: 'w' + n, title: 'Write asked-' + n + '.txt', kind: 'edit' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
  if (said.includes('ask twice at once')) await Promise.all([ask(1), ask(2)]);
  else if (said.includes('ask twice in turn')) {
    await ask(1);
    await ask(2);
  } else if (said.includes('please ask')) await ask(1);
  else if (said.includes('work until cancelled')) {
    while (!cancelled) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (cancelled) finishCancelled();
  else finish();
`,
};

export const QUICK_AGENT: ScriptedAgent = {
  id: 'quick-agent',
  prompt: `
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done;' } });
  finish();
`,
};

export const ECHO_AGENT: ScriptedAgent = {
  id: 'echo-agent',
  prompt: `
  notify({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'SAW:' + JSON.stringify(msg.params.prompt) },
  });
  finish();
`,
};

export const CRASHING_AGENT: ScriptedAgent = {
  id: 'crashing-agent',
  prompt: `
  if (JSON.stringify(msg.params.prompt).includes('after finishing')) {
    finish();
    setTimeout(() => process.exit(3), 200);
    return;
  }
  process.exit(3);
`,
};

function agentScript(
  promptBody: string,
  promptCapabilities?: PromptCapabilities,
  resumable = false,
): string {
  return `
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let nextId = 1000;
const pending = new Map();
const request = (method, params) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    write({ jsonrpc: '2.0', id, method, params: { sessionId: 'sess-1', ...params } });
  });
const notify = (update) =>
  write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update } });
let cancelled = false;
async function handlePrompt(msg) {
  cancelled = false;
  const finish = () => write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  const finishCancelled = () =>
    write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
${promptBody}
}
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
    if (msg.method === undefined && msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
      continue;
    }
    const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
    if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: ${JSON.stringify({ ...(promptCapabilities === undefined ? {} : { promptCapabilities }), ...(resumable ? { sessionCapabilities: { resume: {} } } : {}) })} });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 'sess-1' });
    } else if (msg.method === 'session/cancel') {
      cancelled = true;
    } else if (msg.method === 'session/prompt') {
      handlePrompt(msg).catch(() => {
        write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`;
}

const fakeSessionManager = {
  getSession: async () => {
    throw new Error('scripted agents never use client fs');
  },
  closeAllForAgent: async () => {},
} as unknown as AgentSessionManager;

let boundManager: AcpThreadManager | null = null;
const openSockets = new Set<BridgedSocket>();

interface DeliveredFrame {
  readonly op: string;
  readonly threadId: string | null;
}

const deliveredFrames: DeliveredFrame[] = [];

class ServerEnd {
  readonly messageListeners: Array<(data: unknown) => void> = [];
  readonly closeListeners: Array<() => void> = [];
  private readonly client: BridgedSocket;

  constructor(client: BridgedSocket) {
    this.client = client;
  }

  send(data: string): void {
    this.client.receive(data);
  }

  close(): void {
    this.client.close();
  }

  on(event: 'message', listener: (data: unknown) => void): void;
  on(event: 'close', listener: () => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  on(event: 'message' | 'close' | 'error', listener: (arg: never) => void): void {
    if (event === 'message') this.messageListeners.push(listener as (data: unknown) => void);
    if (event === 'close') this.closeListeners.push(listener as () => void);
  }
}

class BridgedSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState: number = BridgedSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  private readonly server = new ServerEnd(this);

  constructor(_url: string) {
    if (boundManager === null) throw new Error('no agent host is running');
    attachAcpThreadSocket(this.server, boundManager, log);
    openSockets.add(this);
    this.readyState = BridgedSocket.OPEN;
    queueMicrotask(() => this.onopen?.());
  }

  receive(data: string): void {
    if (this.readyState !== BridgedSocket.OPEN) return;
    const frame = JSON.parse(data) as { op: string; threadId?: string };
    deliveredFrames.push({ op: frame.op, threadId: frame.threadId ?? null });
    this.onmessage?.({ data });
  }

  send(data: string): void {
    for (const listener of this.server.messageListeners) listener(data);
  }

  close(): void {
    if (this.readyState === BridgedSocket.CLOSED) return;
    this.readyState = BridgedSocket.CLOSED;
    openSockets.delete(this);
    for (const listener of this.server.closeListeners) listener();
    this.onclose?.();
  }
}

export interface RealAgentHost {
  readonly manager: AcpThreadManager;
  readonly deliveredFrames: readonly DeliveredFrame[];
  connect(): AgentThreadClient;
  dropConnections(): void;
  restart(): Promise<void>;
  close(): Promise<void>;
}

export async function startRealAgentHost(options: {
  readonly agents: readonly ScriptedAgent[];
  readonly brainSkillSourceDir?: null;
  readonly permissionTimeoutMs?: number;
  readonly globalDir?: string;
  readonly log?: ReturnType<typeof getLogger>;
  readonly promptCapabilities?: PromptCapabilities;
  readonly resumable?: boolean;
}): Promise<RealAgentHost> {
  if (boundManager !== null) throw new Error('an agent host is already running');
  const hostLog = options.log ?? log;
  const docExtensions = createDocExtensions();
  const dirs = [0, 1].map(() => mkdtempSync(join(tmpdir(), 'real-agent-host-')));
  const [contentDir, localDir] = dirs as [string, string];
  for (const agent of options.agents) {
    writeFileSync(
      join(localDir, `${agent.id}.mjs`),
      agentScript(agent.prompt, options.promptCapabilities, options.resumable),
    );
  }
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify(
      options.agents.map((agent) => ({
        id: agent.id,
        name: `Scripted ${agent.id}`,
        command: process.execPath,
        args: [join(localDir, `${agent.id}.mjs`)],
      })),
    ),
  );
  const makeManager = () =>
    new AcpThreadManager({
      attachmentSources: 'project',
      contentDir,
      localDir,
      projectSkillSourceDir: options.brainSkillSourceDir,
      testAgentsFile: join(localDir, 'acp-agents.json'),
      globalDir: options.globalDir ?? null,
      registry: new AcpRegistry({
        localDir,
        log: hostLog,
        fetchImpl: (async () => {
          throw new Error('offline test');
        }) as typeof fetch,
      }),
      sessionManager: fakeSessionManager,
      docExtensions,
      isExcludedPath: () => false,
      isIgnoredPath: () => false,
      log: hostLog,
      resolveLoginShellPath: async () => null,
      ...(options.permissionTimeoutMs === undefined
        ? {}
        : { permissionTimeoutMs: options.permissionTimeoutMs }),
    });
  let manager = makeManager();
  await manager.init();
  boundManager = manager;
  vi.stubGlobal('WebSocket', BridgedSocket);
  const clients: AgentThreadClient[] = [];

  deliveredFrames.length = 0;

  return {
    get manager() {
      return manager;
    },
    deliveredFrames,
    connect(client = new AgentThreadClient()) {
      client.setUrl(SOCKET_URL);
      clients.push(client);
      return client;
    },
    dropConnections() {
      for (const socket of openSockets) socket.close();
    },
    async restart() {
      for (const client of clients) client.setUrl(null);
      await manager.destroy();
      manager = makeManager();
      await manager.init();
      boundManager = manager;
    },
    async close() {
      for (const client of clients) client.setUrl(null);
      await manager.destroy();
      boundManager = null;
      vi.unstubAllGlobals();
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    },
  };
}
