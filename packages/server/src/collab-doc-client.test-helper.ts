import { MessageType } from '@hocuspocus/server';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { WebSocket } from 'ws';
import {
  messageYjsSyncStep1,
  messageYjsUpdate,
  readSyncMessage,
  writeSyncStep1,
} from 'y-protocols/sync';
import * as Y from 'yjs';

const AUTH_TOKEN = 0;
const AUTH_PERMISSION_DENIED = 1;
const AUTH_AUTHENTICATED = 2;
const SERVER = Symbol('server');

interface CollabDocClient {
  readonly doc: Y.Doc;
  readonly scope: 'readonly' | 'read-write';
  replaceSource(text: string): Promise<boolean>;
  sendUpdate(update: Uint8Array): Promise<boolean>;
  handshake(): Promise<boolean>;
  closedByServer(): Promise<string>;
  close(): void;
}

interface CollabDocClientOptions {
  readonly port: number;
  readonly documentName: string;
  readonly origin?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly token?: string;
  readonly doc?: Y.Doc;
}

function header(documentName: string, type: number): encoding.Encoder {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, documentName);
  encoding.writeVarUint(encoder, type);
  return encoder;
}

export async function connectCollabDocClient(
  options: CollabDocClientOptions,
): Promise<CollabDocClient> {
  const { port, documentName, origin, headers, timeoutMs = 10_000 } = options;
  const token = JSON.stringify({
    clientConnectionType: 'browser',
    ...(options.token ? (JSON.parse(options.token) as object) : {}),
  });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/collab`, {
    ...(origin === undefined ? {} : { origin }),
    ...(headers === undefined ? {} : { headers }),
  });
  const doc = options.doc ?? new Y.Doc();
  const acks: Array<(saved: boolean) => void> = [];
  const expectAck = (): Promise<boolean> => new Promise((resolve) => acks.push(resolve));
  const handshake = Promise.withResolvers<boolean>();
  const serverClosed = Promise.withResolvers<string>();
  let handshakeReplied = false;
  const { promise: failure, reject: fail } = Promise.withResolvers<never>();
  failure.catch(() => {});
  const { promise: scope, resolve: authenticated } = Promise.withResolvers<
    'readonly' | 'read-write'
  >();
  const { promise: firstSync, resolve: synced } = Promise.withResolvers<void>();
  const within = async <T>(promise: Promise<T>, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        failure,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${what} timed out after ${timeoutMs}ms`)),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  ws.on('error', (error) => fail(error));
  ws.on('close', (code) => fail(new Error(`collab socket closed (${code})`)));
  ws.on('message', (data: Buffer) => {
    const decoder = decoding.createDecoder(new Uint8Array(data));
    decoding.readVarString(decoder);
    const type = decoding.readVarUint(decoder);
    if (type === MessageType.Auth) {
      const kind = decoding.readVarUint(decoder);
      if (kind === AUTH_AUTHENTICATED) {
        authenticated(decoding.readVarString(decoder) === 'readonly' ? 'readonly' : 'read-write');
      } else if (kind === AUTH_PERMISSION_DENIED) {
        fail(new Error(`collab permission denied: ${decoding.readVarString(decoder)}`));
      }
      return;
    }
    if (type === MessageType.CLOSE) {
      serverClosed.resolve(decoding.readVarString(decoder));
      return;
    }
    if (type === MessageType.SyncStatus) {
      acks.shift()?.(decoding.readVarUint(decoder) === 1);
      return;
    }
    if (type !== MessageType.Sync && type !== MessageType.SyncReply) return;
    const reply = header(documentName, MessageType.Sync);
    const syncType = readSyncMessage(decoder, reply, doc, SERVER);
    if (syncType === messageYjsSyncStep1) {
      const acknowledged = expectAck();
      if (!handshakeReplied) {
        handshakeReplied = true;
        void acknowledged.then(handshake.resolve);
      }
      ws.send(encoding.toUint8Array(reply));
    } else {
      synced();
    }
  });

  await within(
    new Promise<void>((resolve) => ws.once('open', () => resolve())),
    'collab socket open',
  );
  const auth = header(documentName, MessageType.Auth);
  encoding.writeVarUint(auth, AUTH_TOKEN);
  encoding.writeVarString(auth, token);
  ws.send(encoding.toUint8Array(auth));
  const granted = await within(scope, 'collab authentication');
  const step1 = header(documentName, MessageType.Sync);
  writeSyncStep1(step1, doc);
  ws.send(encoding.toUint8Array(step1));
  await within(firstSync, 'first collab sync');

  doc.on('update', (update: Uint8Array, updateOrigin: unknown) => {
    if (updateOrigin === SERVER) return;
    const frame = header(documentName, MessageType.Sync);
    encoding.writeVarUint(frame, messageYjsUpdate);
    encoding.writeVarUint8Array(frame, update);
    ws.send(encoding.toUint8Array(frame));
  });

  return {
    doc,
    scope: granted,
    replaceSource(text) {
      const saved = expectAck();
      const source = doc.getText('source');
      doc.transact(() => {
        source.delete(0, source.length);
        source.insert(0, text);
      });
      return within(saved, 'collab update acknowledgement');
    },
    sendUpdate(update) {
      const saved = expectAck();
      const frame = header(documentName, MessageType.Sync);
      encoding.writeVarUint(frame, messageYjsUpdate);
      encoding.writeVarUint8Array(frame, update);
      ws.send(encoding.toUint8Array(frame));
      return within(saved, 'collab update acknowledgement');
    },
    handshake() {
      return within(handshake.promise, 'collab handshake acknowledgement');
    },
    closedByServer() {
      return within(serverClosed.promise, 'collab document close');
    },
    close() {
      ws.removeAllListeners('close');
      ws.terminate();
      doc.destroy();
    },
  };
}
