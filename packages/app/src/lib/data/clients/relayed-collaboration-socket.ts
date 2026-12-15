import { localEndpointSubprotocols } from '@inkeep/openknowledge-core/local-api';
import { publicApiCallNotSent } from '@inkeep/openknowledge-core/public-api';
import type { RelayedCollaborationSocketClass } from './clients';
import type { LocalEndpointSource } from './desktop-clients';

export interface RelaySocket {
  binaryType: BinaryType;
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'error', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(
    type: 'close',
    listener: (event: {
      readonly code: number;
      readonly reason: string;
      readonly wasClean: boolean;
    }) => void,
  ): void;
}

export type RelaySocketClass = new (url: string, protocols: string[]) => RelaySocket;

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

function relayAddress(requested: string | URL, endpointOrigin: string): string {
  const target = new URL(requested);
  const endpoint = new URL(endpointOrigin);
  target.protocol = 'wss:';
  target.host = endpoint.host;
  return target.href;
}

export function relayedCollaborationSocket(
  endpoint: LocalEndpointSource,
  Socket: RelaySocketClass,
): RelayedCollaborationSocketClass {
  return class RelayedCollaborationSocket extends EventTarget {
    static readonly CONNECTING = CONNECTING;
    static readonly OPEN = OPEN;
    static readonly CLOSING = CLOSING;
    static readonly CLOSED = CLOSED;
    readonly #socket: RelaySocket;
    #readyState = CONNECTING;
    #joined = false;

    constructor(url: string | URL) {
      super();
      const read = endpoint.current();
      if (read.state !== 'available')
        throw publicApiCallNotSent(
          new Error('The desktop app’s background process is not available, so no socket opened.'),
        );
      const socket = new Socket(relayAddress(url, read.endpoint.origin), [
        ...localEndpointSubprotocols(read.endpoint.capability),
      ]);
      this.#socket = socket;
      socket.addEventListener('message', ({ data }) => {
        if (this.#joined) {
          this.dispatchEvent(new MessageEvent('message', { data }));
          return;
        }
        this.#joined = true;
        if (this.#readyState !== CONNECTING) return;
        this.#readyState = OPEN;
        this.dispatchEvent(new Event('open'));
      });
      socket.addEventListener('error', () => {
        this.dispatchEvent(new Event('error'));
      });
      socket.addEventListener('close', ({ code, reason, wasClean }) => {
        this.#readyState = CLOSED;
        this.dispatchEvent(new CloseEvent('close', { code, reason, wasClean }));
      });
    }

    get readyState(): number {
      return this.#readyState;
    }

    get binaryType(): BinaryType {
      return this.#socket.binaryType;
    }

    set binaryType(type: BinaryType) {
      this.#socket.binaryType = type;
    }

    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      this.#socket.send(data);
    }

    close(code?: number, reason?: string): void {
      if (this.#readyState !== CLOSED) this.#readyState = CLOSING;
      this.#socket.close(code, reason);
    }
  };
}
