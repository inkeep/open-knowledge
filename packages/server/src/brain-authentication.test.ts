import type { WebSocketLike } from '@hocuspocus/server';
import { MessageType } from '@hocuspocus/server';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, expect, test } from 'vitest';
import { createBrainRuntime, createDocExtensions } from './brain-runtime.ts';
import { makeConformingProviderBundle } from './storage/conforming-provider-bundle.test-helper.ts';
import { parseDocId } from './storage/doc-id.ts';

const BRAIN_ID = '6a180af0-2b4b-4a53-8c3e-ef94e501a212';
const OTHER_BRAIN_ID = '6a180af0-2b4b-4a53-8c3e-ef94e501a213';
const cleanup: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function authenticate(
  documentName: string,
  claim: Record<string, string | null | undefined>,
) {
  const storage = makeConformingProviderBundle();
  storage.docRegistry.list = () => ['page'];
  storage.docRegistry.idForName = (name) => parseDocId(name);
  const runtime = await createBrainRuntime({
    projectId: BRAIN_ID,
    websiteTransport: { fetch: globalThis.fetch },
    principalResolver: {
      name: 'test',
      resolve: async () => ({
        outcome: 'resolved',
        principal: { id: 'person', sessionId: 'session', source: 'test' },
      }),
    },
    docExtensions: createDocExtensions(),
    storage,
    maxResidentDocuments: 10,
    serverInstanceId: 'this-instance',
  });
  cleanup.push(() => runtime.destroy());
  const answers: Array<{ kind: number; reason: string | null }> = [];
  const socket: WebSocketLike = {
    readyState: 1,
    send(data) {
      const decoder = decoding.createDecoder(new Uint8Array(data));
      decoding.readVarString(decoder);
      if (decoding.readVarUint(decoder) !== MessageType.Auth) return;
      const kind = decoding.readVarUint(decoder);
      answers.push({ kind, reason: kind === 1 ? decoding.readVarString(decoder) : null });
    },
    close() {
      this.readyState = 3;
    },
  };
  const connection = runtime.hocuspocus.handleConnection(
    socket,
    new Request('http://localhost/collab'),
  );
  cleanup.push(async () => connection.handleClose());
  const message = encoding.createEncoder();
  encoding.writeVarString(message, documentName);
  encoding.writeVarUint(message, MessageType.Auth);
  encoding.writeVarUint(message, 0);
  encoding.writeVarString(message, JSON.stringify({ clientConnectionType: 'browser', ...claim }));
  encoding.writeVarString(message, '4.7.1');
  connection.handleMessage(encoding.toUint8Array(message));
  await expect.poll(() => answers.length).toBe(1);
  expect(socket.readyState).toBe(1);
  return answers[0];
}

test.each(['page', '__system__'])('refuses a different brain before opening %s', async (name) => {
  expect(await authenticate(name, { expectedBrainId: OTHER_BRAIN_ID })).toEqual({
    kind: 1,
    reason: 'brain-mismatch',
  });
});

test('a different brain takes precedence over a different server instance', async () => {
  expect(
    await authenticate('page', {
      expectedBrainId: OTHER_BRAIN_ID,
      expectedServerInstanceId: 'another-instance',
    }),
  ).toEqual({ kind: 1, reason: 'brain-mismatch' });
});

test('admits a socket whose token names no connection type', async () => {
  expect(await authenticate('page', { clientConnectionType: undefined })).toEqual({
    kind: 2,
    reason: null,
  });
});

test.each(['made-up', null])(
  'refuses a socket whose token names the connection type %j as client-outdated',
  async (clientConnectionType) => {
    expect(await authenticate('page', { clientConnectionType })).toEqual({
      kind: 1,
      reason: 'client-outdated',
    });
  },
);

test.each([BRAIN_ID, BRAIN_ID.toUpperCase(), resourceIdFromUuid('brain', BRAIN_ID)])(
  'admits the same brain written as %s',
  async (expectedBrainId) => {
    expect(await authenticate('page', { expectedBrainId })).toEqual({ kind: 2, reason: null });
  },
);
