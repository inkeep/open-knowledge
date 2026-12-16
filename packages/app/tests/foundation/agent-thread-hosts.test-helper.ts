import { randomUUID } from 'node:crypto';
import { tracingChannel } from 'node:diagnostics_channel';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { type IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AcpThreadManager } from '@inkeep/openknowledge-server';
import type { BrowserCommand } from 'vitest/node';

type Brain = 'p' | 'q';
type HostRequest =
  | { kind: 'open' }
  | { kind: 'close' }
  | { kind: 'observe'; brain: Brain; threadId: string }
  | { kind: 'answer'; threadId: string; requestId: string };

interface Observation {
  readonly connections: number;
  readonly subscribed: number;
  readonly removed: number;
}

declare module 'vitest/browser' {
  interface BrowserCommands {
    agentThreadHosts: {
      (request: { kind: 'open' }): Promise<Record<Brain, string>>;
      (request: Extract<HostRequest, { kind: 'observe' }>): Promise<Observation>;
      (request: Extract<HostRequest, { kind: 'answer' | 'close' }>): Promise<void>;
    };
  }
}

interface Connection {
  readonly requests: Map<IncomingMessage, string | null>;
  path: string | null;
  upgraded: boolean;
}

interface ConnectionSnapshot {
  readonly kind: 'request' | 'upgraded' | 'idle';
  readonly paths: (string | null)[];
}

function observeConnections(server: Server) {
  const connections = new Map<Socket, Connection>();
  const requestPath = (request: IncomingMessage) =>
    URL.parse(request.url ?? '/', 'http://127.0.0.1')?.pathname ?? null;

  server.on('connection', (socket) => {
    connections.set(socket, { requests: new Map(), path: null, upgraded: false });
    socket.once('close', () => connections.delete(socket));
  });
  server.prependListener('request', (request, response) => {
    const connection = connections.get(request.socket);
    if (!connection) return;
    connection.path = requestPath(request);
    connection.requests.set(request, connection.path);
    const complete = () => connection.requests.delete(request);
    response.once('finish', complete);
    response.once('close', complete);
  });
  server.prependListener('upgrade', (request) => {
    const connection = connections.get(request.socket);
    if (!connection) return;
    connection.path = requestPath(request);
    connection.upgraded = true;
  });

  return (): ConnectionSnapshot[] =>
    [...connections.values()].map(({ requests, path, upgraded }) => ({
      kind: upgraded ? 'upgraded' : requests.size > 0 ? 'request' : 'idle',
      paths: requests.size > 0 ? [...requests.values()] : [path],
    }));
}

async function openHosts(report: (line: string) => void, testPath: string | undefined) {
  const {
    AcpRegistry,
    AcpThreadManager: Manager,
    getLogger,
    startAgentHostServer,
  } = await import('@inkeep/openknowledge-server');
  const log = getLogger('agent-thread-host-test');
  const token = randomUUID();
  await using resources = new AsyncDisposableStack();
  const elapsedMs: Record<string, number> = {};
  const serverConnections: {
    atClose: ConnectionSnapshot[] | null;
    atHttpClose: ConnectionSnapshot[] | null;
  } = { atClose: null, atHttpClose: null };
  resources.defer(() => {
    report(
      `[agent-thread-hosts-close] ${JSON.stringify({ testPath, elapsedMs, serverConnections })}`,
    );
  });
  async function time(step: string, dispose: () => Promise<void>) {
    const start = performance.now();
    try {
      await dispose();
    } finally {
      elapsedMs[step] = Math.round(performance.now() - start);
    }
  }
  const root = await mkdtemp(join(tmpdir(), 'agent-thread-hosts-'));
  resources.defer(() => time('tempDirectory', () => rm(root, { recursive: true, force: true })));
  const entry = join(root, 'agents.json');
  await writeFile(
    entry,
    JSON.stringify([
      {
        id: 'held',
        name: 'Held',
        command: process.execPath,
        args: [fileURLToPath(new URL('./fixtures/held-agent.mjs', import.meta.url))],
      },
    ]),
  );
  const hosts = new Map<string, AcpThreadManager>();
  const connections = new Map<string, number>();
  const observations = new Map<string, { subscribed: number; removed: number }>();
  for (const brain of ['p', 'q']) {
    const dir = await mkdtemp(join(root, brain));
    const manager = new Manager({
      contentDir: dir,
      localDir: dir,
      globalDir: null,
      hostFileAccess: false,
      attachmentSources: 'embedded',
      registry: new AcpRegistry({ localDir: dir, log }),
      testAgentsFile: entry,
      isExcludedPath: () => false,
      isIgnoredPath: () => false,
      log,
      resolveLoginShellPath: async () => null,
    });
    resources.defer(() => time(`manager:${brain}`, () => manager.destroy()));
    await manager.init();
    const subscribe = manager.subscribe.bind(manager);
    manager.subscribe = async (id, from, sink) => {
      const info = await subscribe(id, from, sink);
      const previous = observations.get(id) ?? { subscribed: 0, removed: 0 };
      observations.set(id, { ...previous, subscribed: previous.subscribed + 1 });
      return info;
    };
    const unsubscribe = manager.unsubscribe.bind(manager);
    manager.unsubscribe = (id, sink) => {
      unsubscribe(id, sink);
      const observed = observations.get(id);
      if (observed) observed.removed++;
    };
    hosts.set(brain, manager);
  }
  const listening = tracingChannel('net.server.listen').asyncEnd;
  const listeningServers: Server[] = [];
  const onListening = (message: unknown) => {
    if (
      message &&
      typeof message === 'object' &&
      'server' in message &&
      message.server instanceof Server
    ) {
      listeningServers.push(message.server);
    }
  };
  listening.subscribe(onListening);
  const server = await startAgentHostServer({
    token,
    log,
    catalog: async () => ({ agents: [], stale: false, registryUnreachable: false, maxThreads: 8 }),
    models: async (agentId) => ({ agentId, candidates: [], reason: 'unsupported' }),
    manager: async (brain) => {
      connections.set(brain, (connections.get(brain) ?? 0) + 1);
      return hosts.get(brain);
    },
  }).finally(() => listening.unsubscribe(onListening));
  const httpServer = listeningServers.find((candidate) => {
    const address = candidate.address();
    return (
      address && typeof address !== 'string' && String(address.port) === new URL(server.url).port
    );
  });
  const snapshot = httpServer && observeConnections(httpServer);
  resources.defer(() =>
    time('serverClose', async () => {
      const serverCloseStart = performance.now();
      serverConnections.atClose = snapshot?.() ?? null;
      let httpCloseStart: number | undefined;
      const close = httpServer?.close;
      if (httpServer && close && snapshot) {
        httpServer.close = function (callback) {
          httpCloseStart = performance.now();
          elapsedMs.websocketClose = Math.round(httpCloseStart - serverCloseStart);
          serverConnections.atHttpClose = snapshot();
          return close.call(this, callback);
        };
      }
      try {
        await server.close();
      } finally {
        if (httpCloseStart !== undefined) {
          elapsedMs.httpClose = Math.round(performance.now() - httpCloseStart);
        }
        if (httpServer && close) httpServer.close = close;
      }
    }),
  );
  const address = (brain: Brain) =>
    server.url.replace(/^http/, 'ws') +
    '/collab/thread?' +
    new URLSearchParams({ project: brain, token });
  return {
    urls: { p: address('p'), q: address('q') },
    resources: resources.move(),
    observe(brain: Brain, threadId: string): Observation {
      return {
        connections: connections.get(brain) ?? 0,
        ...(observations.get(threadId) ?? { subscribed: 0, removed: 0 }),
      };
    },
    answer(threadId: string, requestId: string) {
      const manager = hosts.get('p');
      if (!manager) throw new Error('Missing P host');
      manager.respondPermission(threadId, requestId, { kind: 'selected', optionId: 'allow' });
    },
  };
}

const fixtures = new Map<string, Awaited<ReturnType<typeof openHosts>>>();

export const agentThreadHosts: BrowserCommand<[HostRequest]> = async (
  { project: brain, sessionId, testPath },
  request,
) => {
  if (request.kind === 'open') {
    const hosts = await openHosts((line) => brain.vitest.logger.log(line), testPath);
    fixtures.set(sessionId, hosts);
    brain.vitest.onClose(() => hosts.resources.disposeAsync());
    return hosts.urls;
  }
  const hosts = fixtures.get(sessionId);
  if (hosts === undefined) throw new Error('Agent host fixture is not open');
  switch (request.kind) {
    case 'observe':
      return hosts.observe(request.brain, request.threadId);
    case 'answer':
      return hosts.answer(request.threadId, request.requestId);
    case 'close':
      fixtures.delete(sessionId);
      await hosts.resources.disposeAsync();
  }
};
