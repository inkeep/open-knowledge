import { IncomingMessage, MessageType, OutgoingMessage } from '@hocuspocus/server';
import { expect, test, vi } from 'vitest';
import { pageOpenLimitProtocol } from './page-open-limit-protocol.ts';

function request(address: string, token: unknown): Uint8Array {
  const message = new IncomingMessage(new Uint8Array());
  message.writeVarString(address);
  message.writeVarUint(MessageType.Auth);
  message.writeVarUint(0);
  message.writeVarString(JSON.stringify(token));
  return message.toUint8Array();
}

function fixture() {
  const send = vi.fn();
  const protocol = pageOpenLimitProtocol({ send, close() {}, readyState: 1 });
  const refuse = (address: string) => {
    protocol.socket.send(
      new OutgoingMessage(address).writePermissionDenied('document-open-too-large').toUint8Array(),
    );
    const reply = new IncomingMessage(send.mock.calls.at(-1)?.[0]);
    expect(reply.readVarString()).toBe(address);
    expect(reply.readVarUint()).toBe(MessageType.Auth);
    expect(reply.readVarUint()).toBe(1);
    return reply.readVarString();
  };
  return { protocol, send, refuse };
}

test('multiplexed sessions negotiate their page-open reason independently', () => {
  const { protocol, refuse } = fixture();
  protocol.receive(request('page\0updated', { understandsPageOpenLimit: true }));
  protocol.receive(request('page\0legacy', {}));
  expect(refuse('page\0legacy')).toBe('resident-limit');
  expect(refuse('page\0updated')).toBe('document-open-too-large');
});

test('a replacement token without the capability resets the negotiation', () => {
  const { protocol, refuse } = fixture();
  protocol.receive(request('page', { understandsPageOpenLimit: true }));
  protocol.receive(request('page', {}));
  expect(refuse('page')).toBe('resident-limit');
});

test('unrelated server frames retain their original bytes and object identity', () => {
  const { protocol, send } = fixture();
  const unrelated = new OutgoingMessage('page')
    .writePermissionDenied('permission-denied')
    .toUint8Array();
  protocol.socket.send(unrelated);
  expect(send).toHaveBeenCalledExactlyOnceWith(unrelated);
  expect(send.mock.calls[0]?.[0]).toBe(unrelated);
});

test('malformed optional inspection advertises no capability and clearing retires prior sessions', () => {
  const { protocol, refuse } = fixture();
  protocol.receive(Uint8Array.of(255));
  expect(refuse('page')).toBe('resident-limit');
  protocol.receive(request('page', { understandsPageOpenLimit: true }));
  protocol.clear();
  expect(refuse('page')).toBe('resident-limit');
});

test('a capable attachment retains the precise reason across repeated refusals', () => {
  const { protocol, refuse } = fixture();
  protocol.receive(request('page', { understandsPageOpenLimit: true }));
  expect(refuse('page')).toBe('document-open-too-large');
  expect(refuse('page')).toBe('document-open-too-large');
  const close = new IncomingMessage(new Uint8Array());
  close.writeVarString('page');
  close.writeVarUint(MessageType.CLOSE);
  protocol.receive(close.toUint8Array());
  expect(refuse('page')).toBe('resident-limit');
});

test('a server-ended attachment retires its capability', () => {
  const { protocol, refuse } = fixture();
  protocol.receive(request('page', { understandsPageOpenLimit: true }));
  const close = new IncomingMessage(new Uint8Array());
  close.writeVarString('page');
  close.writeVarUint(MessageType.CLOSE);
  protocol.socket.send(close.toUint8Array());
  expect(refuse('page')).toBe('resident-limit');
});
