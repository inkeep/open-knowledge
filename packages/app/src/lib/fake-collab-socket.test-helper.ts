import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';

type Listener = (event: unknown) => void;

const CLOSED = 3;

export function tracedSocketUrl(base: string): RegExp {
  const literal = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${literal}\\?traceparent=00-[0-9a-f]{32}-[0-9a-f]{16}-01$`);
}

export class FakeCollabSocket {
  readonly url: string;
  readyState = 0;
  binaryType = 'blob';
  readonly sent: unknown[] = [];
  answerPings = false;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: unknown): void {
    this.sent.push(data);
    if (this.answerPings && data === 'ok-ping') this.receive('1');
  }

  close(): void {
    if (this.readyState === CLOSED) return;
    this.closeFromServer(1005, '');
  }

  open(): void {
    this.readyState = 1;
    this.dispatch('open', {});
  }

  receive(data: string | ArrayBuffer | Uint8Array): void {
    this.dispatch('message', { data });
  }

  closeFromServer(code: number, reason: string): void {
    this.readyState = CLOSED;
    this.dispatch('close', { code, reason });
  }

  sentKinds(): string[] {
    return this.sent.map((data) => {
      if (typeof data === 'string') return `text:${data}`;
      if (!(data instanceof Uint8Array)) return 'unknown';
      const decoder = decoding.createDecoder(data);
      decoding.readVarString(decoder);
      return String(decoding.readVarUint(decoder));
    });
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

export const SYNC_FRAME = '0';
export const AWARENESS_FRAME = '1';
export const AUTH_FRAME = '2';

export function serverMessage(documentName: string, type: number, text: string): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, documentName);
  encoding.writeVarUint(encoder, type);
  encoding.writeVarString(encoder, text);
  return encoding.toUint8Array(encoder);
}

export function fakeCollabSockets() {
  const sockets: FakeCollabSocket[] = [];
  class Socket extends FakeCollabSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  }
  const latest = (): FakeCollabSocket => {
    const socket = sockets.at(-1);
    if (socket === undefined) throw new Error('No collaboration socket was opened');
    return socket;
  };
  return { Socket, sockets, latest };
}
