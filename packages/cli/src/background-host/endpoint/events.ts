import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  LOCAL_ENDPOINT_CLOSE_CODES,
  LOCAL_ENDPOINT_EVENTS_PATH,
  LOCAL_ENDPOINT_RELAY_SUBPROTOCOL,
  type LocalEndpointEvent,
  type LocalEndpointEventType,
} from '@inkeep/openknowledge-core/local-api';
import { WebSocketServer } from 'ws';

export interface LocalEndpointEvents {
  open(request: IncomingMessage, socket: Duplex, head: Buffer): void;
  send(type: LocalEndpointEventType): void;
  close(): Promise<void>;
}

export function servesEvents(target: string | undefined): boolean {
  const [path] = (target ?? '').split('?', 1);
  return path === LOCAL_ENDPOINT_EVENTS_PATH;
}

export function createLocalEndpointEvents(options: {
  readonly streamsChanged: (open: number) => void;
}): LocalEndpointEvents {
  const streams = new WebSocketServer({
    noServer: true,
    handleProtocols: () => LOCAL_ENDPOINT_RELAY_SUBPROTOCOL,
  });
  return {
    open: (request, socket, head) =>
      streams.handleUpgrade(request, socket, head, (stream) => {
        stream.on('error', () => stream.terminate());
        stream.once('close', () => options.streamsChanged(streams.clients.size));
        options.streamsChanged(streams.clients.size);
      }),
    send: (type) => {
      const message = JSON.stringify({ type } satisfies LocalEndpointEvent);
      for (const stream of streams.clients) stream.send(message);
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const stream of streams.clients) stream.close(LOCAL_ENDPOINT_CLOSE_CODES.goingAway);
        streams.close(() => resolve());
      }),
  };
}
