import { MessageType } from '@hocuspocus/provider';
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import {
  createEncoder,
  toUint8Array,
  writeVarInt,
  writeVarString,
  writeVarUint,
} from 'lib0/encoding';
import { onTestFinished } from 'vitest';
import { messageYjsSyncStep1, readSyncMessage } from 'y-protocols/sync';
import * as Y from 'yjs';
import { FakeCollabSocket } from '@/lib/fake-collab-socket.test-helper';

export function brainDocumentSocket(
  text: string | ((documentPath: string) => string),
  onOpen: (socket: FakeCollabSocket) => void = () => {},
): typeof WebSocket {
  const sockets: FakeCollabSocket[] = [];
  const documents = new Map<string, Y.Doc>();
  onTestFinished(() => {
    for (const socket of sockets) socket.close();
    for (const document of documents.values()) document.destroy();
  });
  class BrainSocket extends FakeCollabSocket {
    constructor(url: string | URL) {
      super(String(url));
      sockets.push(this);
      this.answerPings = true;
      queueMicrotask(() => {
        this.open();
        onOpen(this);
      });
    }

    override send(data: unknown): void {
      super.send(data);
      if (!(data instanceof Uint8Array)) return;
      const decoder = createDecoder(data);
      const routingKey = readVarString(decoder);
      const kind = readVarUint(decoder);
      const encoder = createEncoder();
      writeVarString(encoder, routingKey);
      writeVarUint(encoder, kind);
      if (kind === MessageType.Auth) {
        writeVarUint(encoder, 2);
        writeVarString(encoder, 'read-write');
      } else if (kind === MessageType.Sync) {
        const [documentPath = ''] = routingKey.split('\u0000', 1);
        let document = documents.get(documentPath);
        if (document === undefined) {
          document = new Y.Doc();
          const body = typeof text === 'string' ? text : text(documentPath);
          const paragraph = new Y.XmlElement('paragraph');
          const content = new Y.XmlText();
          content.insert(0, body);
          paragraph.insert(0, [content]);
          document.getXmlFragment('default').insert(0, [paragraph]);
          document.getText('source').insert(0, body);
          documents.set(documentPath, document);
        }
        const syncKind = readSyncMessage(decoder, encoder, document, this);
        if (syncKind !== messageYjsSyncStep1) {
          const acknowledgement = createEncoder();
          writeVarString(acknowledgement, routingKey);
          writeVarUint(acknowledgement, MessageType.SyncStatus);
          writeVarInt(acknowledgement, 1);
          this.receive(toUint8Array(acknowledgement).buffer);
          return;
        }
      } else return;
      queueMicrotask(() => this.receive(toUint8Array(encoder).buffer));
    }
  }
  return BrainSocket as unknown as typeof WebSocket;
}
