import type WebSocket from 'ws';
import { createAuthenticatedTransport, type DaemonTransport } from './transport.ts';

export interface OpenedSocket {
  readonly socket: WebSocket;
  readonly at: number;
}

export function recordingCloudTransport(
  serverUrl: string,
  onOpened: (socket: WebSocket) => void = () => {},
): {
  transport: DaemonTransport;
  opened: OpenedSocket[];
} {
  const opened: OpenedSocket[] = [];
  const authenticated = createAuthenticatedTransport(serverUrl, async () => ({}));
  const ProductionWebSocket = authenticated.WebSocketPolyfill;
  if (ProductionWebSocket === undefined) throw new Error('The cloud transport has no WebSocket');
  class RecordingWebSocket extends ProductionWebSocket {
    constructor(url: string) {
      super(url);
      opened.push({ socket: this, at: Date.now() });
      onOpened(this);
    }
  }
  return {
    transport: { ...authenticated, WebSocketPolyfill: RecordingWebSocket },
    opened,
  };
}
