import { randomUUID } from 'node:crypto';
import {
  LOCAL_CLOUD_SLIDE_SOURCE_PATH,
  LOCAL_ENDPOINT_STATE_HEADER,
} from '@inkeep/openknowledge-core/local-api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type EndpointAccount, localEndpointCloud } from './cloud.ts';
import {
  type CloudCall,
  type CloudReply,
  type CloudStandIn,
  startCloudStandIn,
} from './cloud-stand-in.test-helper.ts';
import { type LocalEndpoint, startLocalEndpoint } from './local-endpoint.ts';
import { NO_DEVICE_SETTINGS_CALLS, NO_SETTINGS_CALLS } from './me-settings.test-helper.ts';
import { openPageSession, type PageSession } from './page-stand-in.test-helper.ts';

const ASSET_TAG = 'a1'.repeat(32);

let cloud: CloudStandIn;
let endpoint: LocalEndpoint | undefined;
let session: PageSession | undefined;
let heldCallEnds: (() => void)[];

beforeEach(async () => {
  cloud = await startCloudStandIn();
  heldCallEnds = [];
});

afterEach(async () => {
  for (const end of heldCallEnds.splice(0)) end();
  await session?.close();
  session = undefined;
  await endpoint?.close();
  endpoint = undefined;
  await cloud.down();
});

const account: EndpointAccount = {
  apiToken: async () => ({
    kind: 'token',
    token: {
      accessToken: 'token-one',
      expiresAt: Date.now() + 600_000,
      clientId: 'test-desktop',
      issuer: 'https://issuer.example',
    },
  }),
  rejectToken: () => undefined,
  endRefusedSession: async () => undefined,
  signedInAccount: async () => ({
    status: 'signed-in',
    accountId: 'usr_slidesource',
    email: null,
    saved: true,
  }),
  onSignedInAccountChange: () => () => undefined,
  onAccountChange: () => () => undefined,
};

async function mainThroughTheEndpoint() {
  endpoint = await startLocalEndpoint({
    event: () => undefined,
    listBrains: async () => [],
    deviceSettings: NO_DEVICE_SETTINGS_CALLS,
    mySettings: NO_SETTINGS_CALLS,
    cloud: localEndpointCloud({ trustedOrigin: cloud.origin, frontDoor: account }, {}),
  });
  session = await openPageSession(endpoint.value);
  return session;
}

function slideSourcePath(query: Record<string, string>): string {
  return `${LOCAL_CLOUD_SLIDE_SOURCE_PATH}?${new URLSearchParams(query)}`;
}

function cloudAddress(call: CloudCall | undefined): URL {
  return new URL(call?.target ?? '', cloud.origin);
}

test('a slide source read reaches that brain’s slide source path on the Cloud with both conditional headers, its answer reaches main part by part as the Cloud writes it, with its ETag, and a 304 comes back as a 304', async () => {
  const brainId = randomUUID();
  let held: CloudReply | undefined;
  cloud.answerApi((call, reply) => {
    if (call !== cloud.calls[0])
      return reply.send(304, undefined, { etag: '"source-2"', 'cache-control': 'no-store' });
    reply.head(200, { 'content-type': 'application/json', etag: '"source-2"' });
    reply.write('{"source":');
    held = reply;
  });
  const main = await mainThroughTheEndpoint();

  const read = main.open({
    path: slideSourcePath({ brainId, documentId: 'doc_launch' }),
    headers: { 'if-none-match': '"source-1"', 'openknowledge-slide-assets': ASSET_TAG },
  });
  heldCallEnds.push(() => read.abort());
  await vi.waitFor(() => expect(read.received().toString('utf8')).toBe('{"source":'));
  held?.write('{"name":"decks/launch plan"},"subject":"usr_slidesource"}');
  held?.end();
  const head = await read.head;
  const outcome = await read.outcome;
  const unchanged = await main.request({
    path: slideSourcePath({ brainId, documentId: 'doc_launch' }),
    headers: { 'if-none-match': '"source-2"' },
  });

  const sent = cloud.calls[0];
  const address = cloudAddress(sent);
  expect(address.pathname).toBe(`/v1/brains/${brainId}/documents/doc_launch/slide-source`);
  expect(address.search).toBe('');
  expect(sent?.method).toBe('GET');
  expect(sent?.headers).toMatchObject({
    'if-none-match': '"source-1"',
    'openknowledge-slide-assets': ASSET_TAG,
    authorization: 'Bearer token-one',
  });
  expect(head[':status']).toBe(200);
  expect(head.etag).toBe('"source-2"');
  expect(outcome).toEqual({
    kind: 'ended',
    body: Buffer.from('{"source":{"name":"decks/launch plan"},"subject":"usr_slidesource"}'),
  });
  expect(cloud.calls[1]?.headers['if-none-match']).toBe('"source-2"');
  expect(unchanged).toMatchObject({ status: 304, body: '' });
  expect(unchanged.headers.etag).toBe('"source-2"');
});

test('a slide source the Cloud refuses reaches main with the Cloud’s own status and problem body', async () => {
  const problem = JSON.stringify({
    defined: true,
    code: 'SLIDE_SOURCE_REFUSED',
    message: 'The slide preview cannot show this deck.',
    data: { diagnostic: { code: 'limit' } },
  });
  cloud.answerApi((_call, reply) =>
    reply.send(400, problem, { 'content-type': 'application/json' }),
  );
  const main = await mainThroughTheEndpoint();

  const answer = await main.request({
    path: slideSourcePath({ brainId: randomUUID(), documentId: 'doc_deck' }),
  });

  expect(answer.status).toBe(400);
  expect(answer.body).toBe(problem);
  expect(answer.headers['content-type']).toBe('application/json');
  expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBeUndefined();
});

test('a brainId that is not one path segment, or a query that does not fit, is answered 400 and reaches nothing, while a brain id reaches only that brain’s slide source path', async () => {
  const main = await mainThroughTheEndpoint();
  const brainId = randomUUID();
  const refused: Record<string, string>[] = [
    { brainId: '..', documentId: 'doc_deck' },
    { brainId: '.', documentId: 'doc_deck' },
    { brainId: `../${brainId}`, documentId: 'doc_deck' },
    { brainId: `${brainId}/api/uploads/usage`, documentId: 'doc_deck' },
    { brainId, documentId: '..' },
    { brainId: '', documentId: 'doc_deck' },
    { documentId: 'doc_deck' },
    { brainId },
    { brainId, documentId: '' },
    { brainId, documentId: 'doc_deck', since: 'now' },
  ];

  const answers = [];
  for (const query of refused) answers.push(await main.request({ path: slideSourcePath(query) }));
  expect(cloud.calls).toEqual([]);
  const prefixed = 'brn_0123456789abcdefghjkmnpqrs';
  await main.request({ path: slideSourcePath({ brainId, documentId: 'doc_deck' }) });
  await main.request({ path: slideSourcePath({ brainId: prefixed, documentId: 'doc_deck' }) });

  for (const answer of answers) {
    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.body)).toMatchObject({ code: 'BAD_REQUEST' });
    expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBeUndefined();
  }
  expect(cloud.calls.map((call) => cloudAddress(call).pathname)).toEqual([
    `/v1/brains/${brainId}/documents/doc_deck/slide-source`,
    `/v1/brains/${prefixed}/documents/doc_deck/slide-source`,
  ]);
});
