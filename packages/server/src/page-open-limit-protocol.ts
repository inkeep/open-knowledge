import {
  IncomingMessage,
  MessageType,
  OutgoingMessage,
  type WebSocketLike,
} from '@hocuspocus/server';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { parseHocuspocusAuthToken } from './auth-token-schema.ts';

const AUTH_TOKEN = 0;
const AUTH_PERMISSION_DENIED = 1;

interface Negotiation {
  readonly understandsPageOpenLimit: boolean;
  readonly attached: boolean;
}

export function pageOpenLimitProtocol(socket: WebSocketLike, fileScoped = false) {
  const negotiations = new Map<string, Negotiation>();
  const send = socket.send.bind(socket);
  const close = socket.close.bind(socket);
  socket.close = (code?: number, reason?: string) => {
    negotiations.clear();
    close(code, reason);
  };
  socket.send = (data: Parameters<WebSocketLike['send']>[0]) => {
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : undefined;
    if (bytes !== undefined) {
      const message = new IncomingMessage(bytes);
      const address = message.readVarString();
      const type = message.readVarUint();
      const negotiation = negotiations.get(address);
      if (type === MessageType.CLOSE) negotiations.delete(address);
      else if (type !== MessageType.Auth && negotiation?.attached === false)
        negotiations.set(address, { ...negotiation, attached: true });
      if (type === MessageType.Auth && message.readVarUint() === AUTH_PERMISSION_DENIED) {
        if (negotiation?.attached !== true) negotiations.delete(address);
        const understandsPageOpenLimit = negotiation?.understandsPageOpenLimit === true;
        const reason = message.readVarString();
        if (fileScoped && reason === COLLABORATION_REJECTION.documentOpenFailed) {
          send(
            new OutgoingMessage(address)
              .writePermissionDenied(COLLABORATION_REJECTION.permissionDenied)
              .toUint8Array(),
          );
          return;
        }
        if (reason === COLLABORATION_REJECTION.documentOpenTooLarge && !understandsPageOpenLimit) {
          send(
            new OutgoingMessage(address)
              .writePermissionDenied(COLLABORATION_REJECTION.residentLimit)
              .toUint8Array(),
          );
          return;
        }
      }
    }
    send(data);
  };
  return {
    receive(data: Uint8Array): void {
      try {
        const message = new IncomingMessage(data);
        const address = message.readVarString();
        const type = message.readVarUint();
        if (type === MessageType.CLOSE) negotiations.delete(address);
        if (type !== MessageType.Auth || message.readVarUint() !== AUTH_TOKEN) return;
        const parsed = parseHocuspocusAuthToken(message.readVarString());
        negotiations.set(address, {
          understandsPageOpenLimit: parsed?.understandsPageOpenLimit === true,
          attached: negotiations.get(address)?.attached === true,
        });
      } catch {
        return;
      }
    },
    clear(): void {
      negotiations.clear();
    },
    socket,
  };
}
