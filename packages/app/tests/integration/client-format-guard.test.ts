import { HocuspocusProvider } from '@hocuspocus/provider';
import { Hocuspocus } from '@hocuspocus/server';
import { clientVersionTokenFields, PROTOCOL_VERSION } from '@inkeep/openknowledge-core';
import {
  FRAGMENT_FORMAT_VERSION,
  fragmentFormatNotice,
} from '@inkeep/openknowledge-core/protocol-version';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { listenBrainCollab } from '../../../server/src/brain-collab.test-helper.ts';
import { codeBlockCommentProviders } from '../../src/lib/code-block-comment-support';
import { CollaborationLifecycle } from '../../src/lib/collaboration-lifecycle';
import { CollaborationSession } from '../../src/lib/collaboration-session';
import {
  createTestClient,
  createTestServer,
  type TestClient,
  type TestServer,
} from './test-harness.ts';

let server: TestServer | undefined;
const clients: TestClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.cleanup();
  await server?.cleanup();
  server = undefined;
});

test('the local server refuses an editor that predates nested component sources', async () => {
  server = await createTestServer();
  const documentPath = `test-${crypto.randomUUID()}.md`;
  const current = await createTestClient(server.port, documentPath, {
    token: JSON.stringify(
      clientVersionTokenFields({ connectionType: 'browser', runtimeVersion: '0.90.0' }),
    ),
  });
  clients.push(current);
  current.doc.transact(() => current.ytext.insert(0, '# Launch tracker\n'));

  const document = new Y.Doc();
  const answered = Promise.withResolvers<string>();
  const outdated = new HocuspocusProvider({
    url: `ws://127.0.0.1:${server.port}/collab`,
    name: documentPath,
    document,
    token: JSON.stringify({
      clientProtocolVersion: PROTOCOL_VERSION,
      clientConnectionType: 'browser',
    }),
    onAuthenticationFailed: ({ reason }) => answered.resolve(reason),
    onSynced: ({ state }) => {
      if (state) answered.resolve('synced');
    },
  });
  try {
    expect(await answered.promise).toBe('client-outdated');
    expect(document.getText('source').toString()).toBe('');
    expect(document.getXmlFragment('default').length).toBe(0);
  } finally {
    outdated.destroy();
    document.destroy();
  }
});

test('the local server serves the format it was built with, refusing an editor of the previous one', async () => {
  server = await createTestServer();
  const previous = new Y.Doc();
  const answered = Promise.withResolvers<string>();
  const outdated = new HocuspocusProvider({
    url: `ws://127.0.0.1:${server.port}/collab`,
    name: `test-${crypto.randomUUID()}.md`,
    document: previous,
    token: JSON.stringify({
      ...clientVersionTokenFields({ connectionType: 'browser', runtimeVersion: '0.89.0' }),
      clientFragmentFormat: FRAGMENT_FORMAT_VERSION - 1,
    }),
    onAuthenticationFailed: ({ reason }) => answered.resolve(reason),
    onSynced: ({ state }) => {
      if (state) answered.resolve('synced');
    },
  });
  try {
    expect(await answered.promise).toBe('client-outdated');
  } finally {
    outdated.destroy();
    previous.destroy();
  }
});

test('the local host announces its fragment format on the document connection', async () => {
  const host = await createTestServer();
  const session = new CollaborationSession(`${host.wsUrl}/collab`, new CollaborationLifecycle());
  const provider = session.createProvider({
    name: `test-${crypto.randomUUID()}.md`,
    token: JSON.stringify(
      clientVersionTokenFields({ connectionType: 'browser', runtimeVersion: '0.90.0' }),
    ),
  });
  onTestFinished(async () => {
    provider.destroy();
    session.dispose();
    provider.document.destroy();
    await host.cleanup();
  });

  await expect.poll(() => codeBlockCommentProviders.has(provider)).toBe(true);
});

test('rejoining a host that does not announce support holds pending code anchors and syncs ordinary edits', async () => {
  let advertisesFormat = true;
  let legacyDocument: Y.Doc | undefined;
  const host = new Hocuspocus({
    quiet: true,
    async connected({ connection }) {
      if (advertisesFormat) connection.sendStateless(fragmentFormatNotice(FRAGMENT_FORMAT_VERSION));
    },
    async onStateless({ document, payload }) {
      if (payload === 'check-legacy-document') legacyDocument = document;
    },
  });
  const listener = await listenBrainCollab((socket, request) =>
    host.handleConnection(socket, request),
  );
  const retained = await host.openDirectConnection('code');

  const session = new CollaborationSession(
    `ws://127.0.0.1:${listener.port}/collab`,
    new CollaborationLifecycle(),
    { websocket: { WebSocketPolyfill: WebSocket } },
  );
  const code = session.createProvider({ name: 'code' });
  const prose = session.createProvider({ name: 'prose' });
  onTestFinished(async () => {
    for (const provider of [code, prose]) {
      provider.destroy();
      provider.document.destroy();
    }
    session.dispose();
    await listener.close();
    await retained.disconnect();
  });

  const block = new Y.XmlElement('codeBlock');
  const line = new Y.XmlText();
  line.insert(0, 'const limit = 3;');
  block.insert(0, [line]);
  code.document.getXmlFragment('default').insert(0, [block]);
  await expect.poll(() => codeBlockCommentProviders.has(code) && code.isSynced).toBe(true);
  await expect.poll(() => codeBlockCommentProviders.has(prose) && prose.isSynced).toBe(true);
  const codeTextOnHost = () => host.documents.get('code')?.getXmlFragment('default').toString();
  await expect.poll(codeTextOnHost).toBe('<codeblock>const limit = 3;</codeblock>');

  session.detach(code);
  session.detach(prose);
  expect(codeBlockCommentProviders.has(code)).toBe(false);
  advertisesFormat = false;
  line.format(6, 5, { 'commentThread--fixture': { threadId: 'thread-1' } });
  session.attach(code);
  session.attach(prose);
  await expect.poll(() => code.isAuthenticated && prose.isSynced).toBe(true);
  prose.document.getText('source').insert(0, 'Ordinary edit on the legacy host');
  await expect
    .poll(() => host.documents.get('prose')?.getText('source').toString())
    .toBe('Ordinary edit on the legacy host');
  code.sendStateless('check-legacy-document');
  await expect
    .poll(() => legacyDocument?.getXmlFragment('default').toString())
    .toBe('<codeblock>const limit = 3;</codeblock>');

  expect(codeBlockCommentProviders.has(code)).toBe(false);
  expect(codeBlockCommentProviders.has(prose)).toBe(false);
  expect(code.isSynced).toBe(false);
  expect(code.document.getXmlFragment('default').toString()).toContain('commentThread');

  session.detach(code);
  advertisesFormat = true;
  session.attach(code);
  await expect.poll(() => codeBlockCommentProviders.has(code) && code.isSynced).toBe(true);
  await expect.poll(codeTextOnHost).toContain('commentThread');
});
