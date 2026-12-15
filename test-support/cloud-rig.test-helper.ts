import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { mcpClientOutdated } from '../packages/server/src/mcp/brain/shared/transport-error.ts';

type CloudRigMode = 'up' | 'down' | 'stall';

export type CloudRigHandler = (request: Request) => Response | Promise<Response>;

export interface CloudRigOptions {
  readonly floor?: string | null;
}

export interface CloudRig {
  readonly origin: string;
  readonly requests: readonly Request[];
  mode(): CloudRigMode;
  set(mode: CloudRigMode): Promise<void>;
  setFloor(floor: string | null): void;
  close(): Promise<void>;
}

async function toRequest(origin: string, incoming: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers))
    if (typeof value === 'string') headers.set(name, value);
    else if (Array.isArray(value)) for (const entry of value) headers.append(name, entry);
  const method = incoming.method ?? 'GET';
  return new Request(new URL(incoming.url ?? '/', origin), {
    method,
    headers,
    ...(method === 'GET' || method === 'HEAD' ? {} : { body: Buffer.concat(chunks) }),
  });
}

async function send(outgoing: ServerResponse, response: Response): Promise<void> {
  outgoing.statusCode = response.status;
  for (const [name, value] of response.headers) outgoing.setHeader(name, value);
  outgoing.end(Buffer.from(await response.arrayBuffer()));
}

export async function startCloudRig(
  handler: CloudRigHandler,
  options: CloudRigOptions = {},
): Promise<CloudRig> {
  let mode: CloudRigMode = 'up';
  let floor = options.floor ?? null;
  let port = 0;
  const requests: Request[] = [];
  const sockets = new Set<Socket>();
  const stalled = new Set<ServerResponse>();

  const listen = async (): Promise<Server> => {
    const server = createServer((incoming, outgoing) => {
      void (async () => {
        const request = await toRequest(`http://127.0.0.1:${port}`, incoming);
        requests.push(request);
        if (mode === 'stall') {
          stalled.add(outgoing);
          return;
        }
        const body =
          request.method === 'POST'
            ? await request
                .clone()
                .json()
                .catch(() => undefined)
            : undefined;
        const outdated = mcpClientOutdated(request, body, floor);
        await send(outgoing, outdated ?? (await handler(request)));
      })().catch(() => outgoing.destroy());
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (address && typeof address !== 'string') port = address.port;
    return server;
  };

  const drop = async (target: Server) => {
    for (const response of stalled) response.destroy();
    stalled.clear();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  };

  let server: Server | null = await listen();

  return {
    get origin() {
      return `http://127.0.0.1:${port}`;
    },
    requests,
    mode: () => mode,
    async set(next) {
      if (next === mode) return;
      if (next === 'down') {
        if (server) await drop(server);
        server = null;
      } else if (server === null) {
        server = await listen();
      }
      if (next !== 'stall') {
        for (const response of stalled) response.destroy();
        stalled.clear();
      }
      mode = next;
    },
    setFloor(next) {
      floor = next;
    },
    async close() {
      if (server) await drop(server);
      server = null;
    },
  };
}
