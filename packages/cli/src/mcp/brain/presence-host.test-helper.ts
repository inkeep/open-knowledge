import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { attachNodeBrain, startNodeBrain } from '@inkeep/openknowledge-node-sqlite-host';
import { BRAIN_MCP_CONTRACT } from '@inkeep/openknowledge-server/brain-mcp';

export async function serveBrain(
  directory: string,
  brainId: string,
  options: { folderPath?: boolean } = { folderPath: true },
) {
  const mcpRequests: IncomingHttpHeaders[] = [];
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, `${brainId}.sqlite`),
    brainId,
    localPrincipal: {
      id: 'principal-presence',
      displayName: 'Sam',
      displayEmail: 'sam@example.test',
      display_name: 'Sam',
      display_email: 'sam@example.test',
      source: 'synthesized',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  });
  const server = createServer();
  const attachment = attachNodeBrain(server, brain, { keepaliveGraceMs: 20 });
  let keepalives = 0;
  const keepaliveSockets = new Set<{ destroy(): void }>();
  let holdNext: (() => void) | undefined;
  let readinessStatus: number | undefined;
  let readinessRequests = 0;
  let holdReadiness: ((response: ServerResponse) => void) | undefined;
  server.on('upgrade', (request, socket) => {
    if (!request.url?.startsWith('/collab/keepalive')) return;
    keepalives++;
    keepaliveSockets.add(socket);
    socket.once('close', () => {
      keepalives--;
      keepaliveSockets.delete(socket);
    });
  });
  server.on('request', (request, response) => {
    if (options.folderPath && request.url === '/brain-mcp') request.url = '/mcp';
    const isMcpPost = request.url === '/mcp' && request.method === 'POST';
    if (isMcpPost) mcpRequests.push(request.headers);
    if (readinessStatus !== undefined && request.url === '/mcp') {
      readinessRequests++;
      if (holdReadiness) {
        const hold = holdReadiness;
        holdReadiness = undefined;
        hold(response);
        return;
      }
      response
        .writeHead(readinessStatus, {
          'openknowledge-brain-contract': BRAIN_MCP_CONTRACT,
          'openknowledge-brain-id': brainId,
        })
        .end();
      return;
    }
    if (holdNext && isMcpPost && request.headers['mcp-method'] === 'tools/call') {
      const held = holdNext;
      holdNext = undefined;
      held();
      return;
    }
    attachment.middleware(request, response, () =>
      attachment.serveContent(request, response, () => response.writeHead(404).end()),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing TCP address');
  const base = `http://127.0.0.1:${address.port}`;
  let closing: Promise<void> | undefined;
  return {
    server,
    mcpRequests,
    keepalives: () => keepalives,
    disconnectKeepalives: () => {
      for (const socket of keepaliveSockets) socket.destroy();
    },
    readinessRequests: () => readinessRequests,
    setReadinessStatus: (status: number | undefined) => {
      readinessStatus = status;
    },
    holdNextReadinessRequest: () => {
      let respond: () => void = () => undefined;
      const { promise: enteredPromise, resolve: entered } = Promise.withResolvers<void>();
      const { promise: abortedPromise, resolve: aborted } = Promise.withResolvers<void>();
      holdReadiness = (response) => {
        respond = () =>
          response
            .writeHead(readinessStatus ?? 503, {
              'openknowledge-brain-contract': BRAIN_MCP_CONTRACT,
              'openknowledge-brain-id': brainId,
            })
            .end();
        response.once('close', () => {
          if (!response.writableEnded) aborted();
        });
        entered();
      };
      return { entered: enteredPromise, aborted: abortedPromise, release: () => respond() };
    },
    project: brain,
    base,
    holdNextToolCall: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      holdNext = resolve;
      return promise;
    },
    close() {
      closing ??= (async () => {
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        await attachment.close();
        await closed;
        await brain.close();
      })();
      return closing;
    },
  };
}
