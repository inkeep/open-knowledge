import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { WebSocketServer } from 'ws';
import { admitAgentHostOrigin, isHostAdmitted } from '../ingress-policy.ts';
import type { PinoLogger } from '../logger.ts';
import type { AcpThreadManager } from './thread-manager.ts';
import { attachAcpThreadSocket } from './thread-socket.ts';

export interface AgentHostServerOptions {
  readonly token: string;
  readonly log: PinoLogger;
  readonly manager: (brain: string) => Promise<AcpThreadManager | undefined>;
  readonly catalog: () => Promise<unknown>;
  readonly models: (agentId: string) => Promise<unknown>;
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

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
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
  const server = createServer((req, res) => {
    const url = requestUrl(req.url);
    if (url === null) {
      json(res, 400, { title: 'Invalid request target.' });
      return;
    }
    res.setHeader('vary', 'Origin');
    const caller = admitCaller(req);
    if (!caller.admitted) {
      options.log.warn(
        refusalFields(req, caller.refusal, url.pathname),
        '[agent-host] request refused',
      );
      json(res, 403, { title: caller.title });
      return;
    }
    if (caller.corsOrigin !== undefined) {
      res.setHeader('access-control-allow-origin', caller.corsOrigin);
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'GET',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': '600',
      });
      res.end();
      return;
    }
    if (!tokenMatches(url.searchParams.get('token'), options.token)) {
      json(res, 401, { title: 'Unauthorized.' });
      return;
    }
    void (async () => {
      try {
        if (url.pathname === '/api/acp/catalog') return json(res, 200, await options.catalog());
        if (url.pathname === '/api/acp/models') {
          const agent = url.searchParams.get('agent') ?? '';
          if (agent === '') return json(res, 400, { title: 'An agent id is required.' });
          return json(res, 200, await options.models(agent));
        }
        json(res, 404, { title: 'Not found.' });
      } catch (err) {
        options.log.warn({ err, path: url.pathname }, '[agent-host] request failed');
        json(res, 502, { title: 'Agent registry unreachable.' });
      }
    })();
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
