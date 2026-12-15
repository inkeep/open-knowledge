import { Hocuspocus, MessageType } from '@hocuspocus/server';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { expect, onTestFinished, test } from 'vitest';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { settleReceivedEditsOf } from './received-edits.ts';

function frame(key: string, type: number, write: (encoder: encoding.Encoder) => void) {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, key);
  encoding.writeVarUint(encoder, type);
  write(encoder);
  return encoding.toUint8Array(encoder);
}

async function attachedClient(hocuspocus: Hocuspocus, documentName: string) {
  const synced = Promise.withResolvers<void>();
  const websocket = {
    readyState: 1,
    send(data: Uint8Array) {
      const decoder = decoding.createDecoder(data);
      if (decoding.readVarString(decoder) !== documentName) return;
      if (decoding.readVarUint(decoder) === MessageType.Sync) synced.resolve();
    },
    close() {
      websocket.readyState = 3;
    },
  };
  const client = hocuspocus.handleConnection(websocket, new Request('http://localhost/'));
  onTestFinished(() => client.handleClose({ code: 1000, reason: 'test finished' }));
  client.handleMessage(
    frame(documentName, MessageType.Auth, (encoder) => {
      encoding.writeVarUint(encoder, 0);
      encoding.writeVarString(encoder, 'token');
    }),
  );
  client.handleMessage(
    frame(documentName, MessageType.Sync, (encoder) =>
      syncProtocol.writeSyncStep1(encoder, new Y.Doc()),
    ),
  );
  await synced.promise;
  return client;
}

test('settling a document resolves only once the edits its release hands the server are applied', async () => {
  const hocuspocus = new Hocuspocus({
    quiet: true,
    extensions: [
      {
        beforeHandleMessage: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
      },
    ],
  });
  const client = await attachedClient(hocuspocus, 'README.md');
  const typist = new Y.Doc();
  typist.getText('source').insert(0, 'received;');
  const held = frame('README.md', MessageType.Sync, (encoder) =>
    syncProtocol.writeUpdate(encoder, Y.encodeStateAsUpdate(typist)),
  );
  const settle = settleReceivedEditsOf(hocuspocus, (documentName) => {
    if (documentName === 'README.md') client.handleMessage(held);
  });

  await settle(storedDocumentPath('README.md'));

  expect(hocuspocus.documents.get('README.md')?.getText('source').toString()).toBe('received;');
});
