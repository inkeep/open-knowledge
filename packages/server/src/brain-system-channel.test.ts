import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { listenBrainCollab } from './brain-collab.test-helper.ts';
import { createBrainRuntime } from './brain-runtime.ts';
import { SYSTEM_DOC_NAME } from './cc1-broadcast.ts';
import { connectCollabDocClient } from './collab-doc-client.test-helper.ts';
import { createReadOnlyWhileExtension } from './read-only-while-extension.ts';
import { makeConformingProviderBundle } from './storage/conforming-provider-bundle.test-helper.ts';

const PERSON = { outcome: 'resolved', principal: { id: 'person', source: 'test' } } as const;

const EMPTY_STATE = Y.encodeStateAsUpdate(new Y.Doc());

function textUpdate(text: string): Uint8Array {
  const source = new Y.Doc();
  source.getText('notes').insert(0, text);
  const update = Y.encodeStateAsUpdate(source);
  source.destroy();
  return update;
}

async function startSystemChannel(writable?: () => boolean) {
  const storage = makeConformingProviderBundle();
  storage.docRegistry.list = () => [];
  const runtime = await createBrainRuntime({
    websiteTransport: { fetch: globalThis.fetch },
    principalResolver: { name: 'test', resolve: async () => PERSON },
    storage,
    maxResidentDocuments: 10,
    serverInstanceId: 'system-channel-test',
  });
  onTestFinished(() => runtime.destroy());
  if (writable !== undefined)
    runtime.hocuspocus.configuration.extensions.push(createReadOnlyWhileExtension(writable));
  const listener = await listenBrainCollab((socket, request) =>
    runtime.handleConnection(socket, request, { resolution: PERSON, admit: async () => true }),
  );
  onTestFinished(() => listener.close());
  return async (doc?: Y.Doc) => {
    const client = await connectCollabDocClient({
      port: listener.port,
      documentName: SYSTEM_DOC_NAME,
      ...(doc === undefined ? {} : { doc }),
    });
    onTestFinished(() => client.close());
    return client;
  };
}

test('the system channel refuses document content from a client that can edit', async () => {
  const connect = await startSystemChannel();
  const writer = await connect();
  expect(writer.scope).toBe('read-write');
  expect(await writer.handshake()).toBe(true);

  expect(await writer.sendUpdate(textUpdate('made-up text'))).toBe(false);

  const subscriber = await connect();
  expect(Y.encodeStateAsUpdate(subscriber.doc)).toEqual(EMPTY_STATE);
});

test('the system channel refuses document content a reconnecting client sends in its handshake reply', async () => {
  const connect = await startSystemChannel();
  const held = new Y.Doc();
  held.getText('notes').insert(0, 'text from an earlier server');
  const writer = await connect(held);
  expect(writer.scope).toBe('read-write');

  expect(await writer.handshake()).toBe(false);

  const subscriber = await connect();
  expect(Y.encodeStateAsUpdate(subscriber.doc)).toEqual(EMPTY_STATE);
});

test('the system channel refuses document content from a client its host made writable again', async () => {
  let writable = false;
  const connect = await startSystemChannel(() => writable);
  const writer = await connect();
  expect(await writer.handshake()).toBe(true);
  expect(await writer.sendUpdate(EMPTY_STATE)).toBe(false);
  writable = true;
  expect(await writer.sendUpdate(EMPTY_STATE)).toBe(true);

  expect(await writer.sendUpdate(textUpdate('made-up text'))).toBe(false);

  const subscriber = await connect();
  expect(Y.encodeStateAsUpdate(subscriber.doc)).toEqual(EMPTY_STATE);
});
