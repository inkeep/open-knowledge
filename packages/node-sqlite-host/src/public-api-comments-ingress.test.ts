import { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterAll, beforeAll, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  HOST_NOT_ADMITTED_REMEDIATION,
  PAGE_NOT_ADMITTED_REMEDIATION,
} from '../../server/src/ingress-policy.ts';
import { type RawResponse, rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

const COMMENTS = '/v1/brains/local/comments';

let rig: FolderHostRig;
let docId: unknown;

beforeAll(async () => {
  rig = await bootFolderHostRig({ 'guide.md': '# Guide\n' });
  const connection = await rig.host.runtime.hocuspocus.openDirectConnection('guide.md');
  try {
    docId = connection.document?.getMap('lifecycle').get(LINEAGE_DOC_ID_KEY);
  } finally {
    await connection.disconnect();
  }
}, 60_000);

afterAll(async () => {
  await rig?.close();
});

function forbidden(res: RawResponse) {
  return { contentType: res.headers['content-type'], body: JSON.parse(res.body) };
}

function forbiddenEnvelope(message: string, code: string) {
  return {
    contentType: 'application/json',
    body: { defined: true, code, message },
  };
}

async function threadBodies(): Promise<string[]> {
  const listed = await rawRequest(rig.port, COMMENTS, {
    headers: { Host: `127.0.0.1:${rig.port}` },
  });
  expect(listed.status, listed.body).toBe(200);
  const page = JSON.parse(listed.body) as { items: Array<{ messages: Array<{ body: string }> }> };
  return page.items.flatMap((item) => item.messages.map((message) => message.body));
}

test('another brain ID answers the not-found envelope without caching', async () => {
  const wrongBrain = await fetch(`${rig.url}/v1/brains/other/comments`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(wrongBrain.status).toBe(404);
  expect(wrongBrain.headers.get('cache-control')).toBe('no-store');
  expect(await wrongBrain.json()).toEqual({
    defined: true,
    code: 'NOT_FOUND',
    message: 'Project not found',
    data: { type: 'urn:openknowledge:error:not-found' },
  });
});

test('the comments contract refuses a rebound Host or foreign Origin before any mutation', async () => {
  expect(docId).toEqual(expect.any(String));
  const comment = (text: string) =>
    JSON.stringify({
      documentId: docId,
      target: { kind: 'document' },
      visibility: 'shared',
      body: text,
      idempotencyKey: crypto.randomUUID(),
    });
  const body = comment('Written by a rebound page');
  const reboundHost = await rawRequest(rig.port, COMMENTS, {
    method: 'POST',
    headers: { Host: 'rebind.example:4000', 'Content-Type': 'application/json' },
    body,
  });
  expect(reboundHost.status).toBe(403);
  expect(forbidden(reboundHost)).toEqual(
    forbiddenEnvelope(
      `Host header not allowed. ${HOST_NOT_ADMITTED_REMEDIATION}`,
      'HOST_NOT_ALLOWED',
    ),
  );
  const foreignOrigin = await rawRequest(rig.port, COMMENTS, {
    method: 'POST',
    headers: {
      Host: `127.0.0.1:${rig.port}`,
      Origin: 'http://rebind.example:4000',
      'Content-Type': 'application/json',
    },
    body,
  });
  expect(foreignOrigin.status).toBe(403);
  expect(forbidden(foreignOrigin)).toEqual(
    forbiddenEnvelope(`Origin not allowed. ${PAGE_NOT_ADMITTED_REMEDIATION}`, 'INVALID_ORIGIN'),
  );
  const reboundRead = await rawRequest(rig.port, COMMENTS, {
    headers: { Host: 'rebind.example:4000' },
  });
  expect(reboundRead.status).toBe(403);
  const loopback = await rawRequest(rig.port, COMMENTS, {
    method: 'POST',
    headers: { Host: `127.0.0.1:${rig.port}`, 'Content-Type': 'application/json' },
    body: comment('Written by the local page'),
  });
  expect(loopback.status, loopback.body).toBe(201);
  expect(await threadBodies()).toEqual(['Written by the local page']);
});

test('a text thread’s passage reads lost until its mark is saved in the document, then current', async () => {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: rig.url,
  });
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `${rig.url.replace('http:', 'ws:')}/collab`,
    name: 'guide.md',
    document,
  });
  try {
    await expect.poll(() => provider.isSynced).toBe(true);
    expect(document.getMap('lifecycle').get(LINEAGE_DOC_ID_KEY)).toBe(docId);
    const thread = await api.brains.comments.create({
      brainId: 'local',
      documentId: String(docId),
      target: { kind: 'text' },
      visibility: 'shared',
      body: 'Anchored on the heading',
      idempotencyKey: crypto.randomUUID(),
    });
    const passage = async () =>
      (await api.brains.comments.get({ brainId: 'local', threadId: thread.id })).passage;
    expect(await passage()).toEqual({ kind: 'lost', reason: null });
    const heading = document.getXmlFragment('default').get(0);
    const text = heading instanceof Y.XmlElement ? heading.get(0) : undefined;
    if (!(text instanceof Y.XmlText)) throw new Error('expected the heading’s text');
    text.format(0, 'Guide'.length, { commentThread: { threadId: thread.id } });
    await expect
      .poll(passage, { timeout: 15_000, interval: 100 })
      .toEqual({ kind: 'current', text: 'Guide' });
  } finally {
    provider.destroy();
    document.destroy();
  }
});
