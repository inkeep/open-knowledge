import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { getRequestListener } from '@hono/node-server';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { AGENT_READ_BUDGETS_MS } from '@inkeep/openknowledge-core/local-api';
import { WebSocketServer } from 'ws';
import { PUBLIC_API_CORS_EXPOSE_HEADERS } from '../http/api-cors.ts';
import { admitAgentHostOrigin, isHostAdmitted } from '../ingress-policy.ts';
import {
  agentReadBudgetMs,
  createLocalAgentReads,
  type LocalAgentReadsDeps,
} from '../local-server-api/agents.ts';
import { localAdmission } from '../local-server-api/implementer.ts';
import type { PinoLogger } from '../logger.ts';
import { createMutationGate } from '../mutation-gate.ts';
import {
  createPublicApiPolicyHandler,
  publicApiErrorEnvelope,
  publicApiRouteNotFound,
} from '../public-api/handler.ts';
import { localCallSemantics } from '../public-api/local-call-semantics.ts';
import type { AcpThreadManager } from './thread-manager.ts';
import { attachAcpThreadSocket } from './thread-socket.ts';

export interface AgentHostServerOptions {
  readonly token: string;
  readonly log: PinoLogger;
  readonly manager: (brain: string) => Promise<AcpThreadManager | undefined>;
  readonly catalog: NonNullable<LocalAgentReadsDeps['catalog']>;
  readonly models: LocalAgentReadsDeps['models'];
}

export interface AgentHostServer {
  readonly url: string;
  close(): Promise<void>;
}

function tokenMatches(given: string | null, expected: string): boolean {
  if (given === null) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearerToken(header: string | undefined): string | null {
  return header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null;
}

function refuse(
  res: ServerResponse,
  code: 'BAD_REQUEST' | 'FORBIDDEN' | 'UNAUTHORIZED',
  message: string,
): void {
  const { status, headers, body } = publicApiErrorEnvelope(code, message);
  res.writeHead(status, headers);
  res.end(body);
}

const AGENT_HOST_OPERATIONS: ReadonlySet<string> = new Set(Object.keys(AGENT_READ_BUDGETS_MS));

function agentReadsListener({ log, catalog, models }: AgentHostServerOptions) {
  const semantics = localCallSemantics({
    mutations: createMutationGate({ runWithinWriteWaitBudget: (fn) => fn() }),
    principalScope: undefined,
    previewWrites: new Set(),
    storeBackedOperations: AGENT_HOST_OPERATIONS,
  });
  const handler = createPublicApiPolicyHandler(
    createLocalAgentReads({ log, catalog, models }, semantics),
    { authorization: localAdmission, timeoutMs: agentReadBudgetMs },
  );
  return getRequestListener(
    async (request) => (await handler.handle(request, { request })) ?? publicApiRouteNotFound(),
    { overrideGlobalObjects: false },
  );
}

type CallerAdmission =
  | { readonly admitted: true; readonly corsOrigin: string | undefined }
  | {
      readonly admitted: false;
      readonly refusal: 'host-not-allowed' | 'invalid-origin';
      readonly title: string;
    };

function admitCaller(req: IncomingMessage): CallerAdmission {
  if (!isHostAdmitted(req.headers.host)) {
    return { admitted: false, refusal: 'host-not-allowed', title: 'Host header not allowed.' };
  }
  const { origin } = req.headers;
  const admission = admitAgentHostOrigin(origin, req.method);
  if (!admission.admitted) {
    return { admitted: false, refusal: 'invalid-origin', title: 'Origin not allowed.' };
  }
  return { admitted: true, corsOrigin: admission.corsGrant ? origin : undefined };
}

function refusalFields(
  req: IncomingMessage,
  refusal: 'host-not-allowed' | 'invalid-origin',
  path: string,
) {
  return { refusal, host: req.headers.host, origin: req.headers.origin, path };
}

export async function startAgentHostServer(
  options: AgentHostServerOptions,
): Promise<AgentHostServer> {
  const maxFrameBytes = 8 * 1024 * 1024;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: maxFrameBytes });
  const requestUrl = (raw: string | undefined) => URL.parse(raw ?? '/', 'http://127.0.0.1');
  const answerRead = agentReadsListener(options);
  const server = createServer((req, res) => {
    const url = requestUrl(req.url);
    if (url === null) {
      refuse(res, 'BAD_REQUEST', 'Invalid request target.');
      return;
    }
    res.setHeader('vary', 'Origin');
    const caller = admitCaller(req);
    if (!caller.admitted) {
      options.log.warn(
        refusalFields(req, caller.refusal, url.pathname),
        '[agent-host] request refused',
      );
      refuse(res, 'FORBIDDEN', caller.title);
      return;
    }
    if (caller.corsOrigin !== undefined) {
      res.setHeader('access-control-allow-origin', caller.corsOrigin);
      res.setHeader('access-control-expose-headers', PUBLIC_API_CORS_EXPOSE_HEADERS);
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'GET',
        'access-control-allow-headers': `authorization, content-type, ${CONNECTION_TYPE_HEADER}`,
        'access-control-max-age': '600',
      });
      res.end();
      return;
    }
    if (!tokenMatches(bearerToken(req.headers.authorization), options.token)) {
      refuse(res, 'UNAUTHORIZED', 'Unauthorized.');
      return;
    }
    void answerRead(req, res);
  });
  const connections = new Set<Socket>();
  server.on('connection', (socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  server.on('upgrade', (req, socket, head) => {
    const url = requestUrl(req.url);
    if (url === null || url.pathname !== '/collab/thread') {
      socket.destroy();
      return;
    }
    const caller = admitCaller(req);
    if (!caller.admitted) {
      options.log.warn(
        refusalFields(req, caller.refusal, url.pathname),
        '[agent-host] thread upgrade refused',
      );
      socket.destroy();
      return;
    }
    if (!tokenMatches(url.searchParams.get('token'), options.token)) {
      socket.destroy();
      return;
    }
    options.manager(url.searchParams.get('project') ?? '').then(
      (manager) => {
        if (manager === undefined) {
          socket.destroy();
          return;
        }
        sockets.handleUpgrade(req, socket, head, (ws) =>
          attachAcpThreadSocket(ws, manager, options.log, maxFrameBytes),
        );
      },
      (err: unknown) => {
        options.log.warn({ err }, '[agent-host] thread upgrade failed');
        socket.destroy();
      },
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP listener');
  return {
    url: `http://127.0.0.1:${address.port}`,
    async close() {
      for (const client of sockets.clients) client.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of connections) {
          if (socket.bytesRead === 0) socket.destroy();
        }
      });
    },
  };
}
