import { createServer } from 'node:http';
import { type WebSocket, WebSocketServer } from 'ws';
import type { BrainConnection } from './brain-runtime.ts';

export async function listenBrainCollab(
  connect: (socket: WebSocket, request: Request) => BrainConnection,
) {
  const server = createServer((_request, response) => response.writeHead(404).end());
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket, incoming) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (typeof value === 'string') headers.set(name, value);
    }
    const connection = connect(socket, new Request(`http://127.0.0.1${incoming.url}`, { headers }));
    socket.on('message', (data: Buffer) => connection.handleMessage(new Uint8Array(data)));
    socket.on('close', () => connection.handleClose());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No collab listener.');
  return {
    port: address.port,
    async close() {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((resolve, reject) => {
        sockets.close((error) => (error ? reject(error) : resolve()));
      });
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
