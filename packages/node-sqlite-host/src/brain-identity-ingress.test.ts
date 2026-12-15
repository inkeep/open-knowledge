import type { IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import { createLocalApiClient } from '@inkeep/openknowledge-core/local-api';
import {
  classifyPublicApiError,
  createPublicApiClient,
  publicApiCallMayHaveApplied,
} from '@inkeep/openknowledge-core/public-api';
import {
  parseResourceId,
  resourceIdFromUuid,
  uuidFromResourceId,
} from '@inkeep/openknowledge-core/resource-ids';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { getLogger, PinoLogger } from '../../server/src/logger.ts';
import { apiCallFailed } from '../../server/src/mcp/brain/federated/relay.ts';
import { type RawResponse, rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

const OTHER_BRAIN = '550e8400-e29b-41d4-a716-446655440000';
let rig: FolderHostRig;

beforeAll(async () => {
  rig = await bootFolderHostRig(
    { 'hello.md': '# Hello\n', 'attachment.txt': 'attachment body\n' },
    { devPageOrigin: 'http://localhost:45451' },
  );
}, 60_000);

afterAll(async () => {
  await rig?.close();
});

function expectNoBrainIds(response: RawResponse) {
  expect(response.body).not.toContain(OTHER_BRAIN);
  expect(response.body).not.toContain(rig.host.localBrain.project.projectId);
}

function expectMismatch(response: RawResponse) {
  expect(response.status, response.body).toBe(421);
  expect(response.headers['content-type']).toBe('application/problem+json');
  expect(JSON.parse(response.body)).toMatchObject({
    status: 421,
    type: 'urn:openknowledge:error:brain-mismatch',
  });
  expectNoBrainIds(response);
}

function expectV1Mismatch(response: RawResponse) {
  expect(response.status, response.body).toBe(421);
  expect(response.headers['content-type']).toBe('application/json');
  expect(JSON.parse(response.body)).toEqual({
    defined: false,
    code: 'BRAIN_MISMATCH',
    message: expect.any(String),
  });
  expectNoBrainIds(response);
}

function recorded(spy: { mock: { calls: unknown[][] } }, event: string, requestId: unknown) {
  return spy.mock.calls
    .map(([fields]) => fields as Record<string, unknown> | undefined)
    .filter((fields) => fields?.event === event && fields.requestId === requestId);
}

function ownBrain() {
  return rig.host.localBrain.project.projectId;
}

function ownBrainForms() {
  const own = ownBrain();
  const uuid = parseResourceId(own)?.form === 'prefixed' ? uuidFromResourceId('brain', own) : own;
  return [...new Set([own, uuid, uuid.toUpperCase(), resourceIdFromUuid('brain', uuid)])];
}

function docPath(brain: string, name: string) {
  return `/v1/brains/${brain}/documents/content?path=${name}.md`;
}

test.each(['own id', 'local'])(
  'brain header gates v1 reads and writes with %s in the path',
  async (form) => {
    const brain = form === 'own id' ? ownBrain() : 'local';
    const positiveName = `positive-${form.replace(' ', '-')}`;
    const refusedName = `refused-${form.replace(' ', '-')}`;
    const create = (name: string, headers: Record<string, string> = {}) =>
      rawRequest(rig.port, `/v1/brains/${brain}/documents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ path: `${name}.md`, content: '' }),
      });
    const positive = await create(positiveName);
    expect(positive.status, positive.body).toBe(201);
    expect((await rawRequest(rig.port, docPath(brain, positiveName))).status).toBe(200);
    const headers = { 'openknowledge-brain-id': OTHER_BRAIN };
    expectV1Mismatch(await create(refusedName, headers));
    expect((await rawRequest(rig.port, docPath(brain, refusedName))).status).toBe(404);
    expectV1Mismatch(await rawRequest(rig.port, docPath(brain, 'hello'), { headers }));
  },
);

const V1_REFUSALS = [
  { label: 'a brain document read', method: 'GET', path: () => docPath(ownBrain(), 'hello') },
  {
    label: 'a local call',
    method: 'POST',
    path: () => '/v1/local/client-logs/submit',
    body: JSON.stringify({ entries: [{ level: 'info', message: 'refused v1 client log' }] }),
  },
] as const;

test.each(V1_REFUSALS)(
  '$label naming another brain is refused in the v1 error shape, traceable by its request ID',
  async (refusal) => {
    const info = vi.spyOn(PinoLogger.prototype, 'info');
    const warn = vi.spyOn(PinoLogger.prototype, 'warn');
    onTestFinished(() => {
      info.mockRestore();
      warn.mockRestore();
    });
    const requestId = `brain-mismatch-${refusal.method.toLowerCase()}`;
    const response = await rawRequest(rig.port, refusal.path(), {
      method: refusal.method,
      headers: {
        'content-type': 'application/json',
        'openknowledge-brain-id': OTHER_BRAIN,
        'x-request-id': requestId,
      },
      ...('body' in refusal ? { body: refusal.body } : {}),
    });
    expectV1Mismatch(response);
    expect(response.headers['x-request-id']).toBe(requestId);
    expect(response.headers.connection).toBe('close');
    await vi.waitFor(() =>
      expect({
        access: recorded(info, 'api.access', requestId),
        errors: recorded(warn, 'api.error', requestId),
      }).toEqual({
        access: [expect.objectContaining({ status: 421 })],
        errors: [
          expect.objectContaining({
            type: 'urn:openknowledge:error:brain-mismatch',
            status: 421,
          }),
        ],
      }),
    );
  },
);

test('the typed clients read a v1 refusal naming another brain as an answer that applied nothing', async () => {
  const headers = { 'openknowledge-brain-id': OTHER_BRAIN };
  const calls = [
    () =>
      createPublicApiClient({
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: rig.url,
        headers,
      }).brains.documents.content.lookup({ brainId: ownBrain(), path: 'hello.md' }),
    () =>
      createLocalApiClient({ validation: 'full', origin: rig.url, headers }).clientLogs.submit({
        entries: [{ level: 'info', message: 'refused typed client log' }],
      }),
  ];
  for (const call of calls) {
    const error = await call().then(
      () => expect.unreachable('the call resolved'),
      (thrown: unknown) => thrown,
    );
    const failure = classifyPublicApiError(error);
    expect(failure).toMatchObject({
      source: 'api',
      kind: 'brain-mismatch',
      code: 'MISDIRECTED_REQUEST',
      status: 421,
      defined: true,
    });
    expect(publicApiCallMayHaveApplied(failure)).toBe(false);
    for (const read of [true, false]) {
      const relayed = apiCallFailed(error, read).structuredContent.error;
      expect(relayed).toMatchObject({ code: 'brain-mismatch', status: 421, retryable: false });
      expect(relayed.message).toBe((error as Error).message);
      expect(relayed.message).not.toMatch(/try again|read the current state/i);
    }
  }
});

test.each([
  { path: '/hello.md', expectRefusal: expectMismatch },
  { path: '/v1/brains/local/assets/download?path=attachment.txt', expectRefusal: expectV1Mismatch },
  { path: '/api/config', expectRefusal: expectMismatch },
])('$path refuses another brain without returning its content', async ({ path, expectRefusal }) => {
  const positive = await rawRequest(rig.port, path);
  expect(positive.status, positive.body).toBe(200);
  expect(positive.body.length).toBeGreaterThan(0);
  expectRefusal(
    await rawRequest(rig.port, path, { headers: { 'openknowledge-brain-id': OTHER_BRAIN } }),
  );
});

test('a file query names its brain and neither a header nor another query can override it', async () => {
  for (const query of [OTHER_BRAIN, ownBrain()]) {
    const header = query === OTHER_BRAIN ? ownBrain() : OTHER_BRAIN;
    expectMismatch(
      await rawRequest(rig.port, `/hello.md?openknowledge-brain-id=${query}`, {
        headers: { 'openknowledge-brain-id': header },
      }),
    );
  }
  expectMismatch(await rawRequest(rig.port, `/hello.md?openknowledge-brain-id=${OTHER_BRAIN}`));
  expectMismatch(
    await rawRequest(
      rig.port,
      `/hello.md?openknowledge-brain-id=${ownBrain()}&openknowledge-brain-id=${OTHER_BRAIN}`,
    ),
  );
});

test('the server accepts its own id in equivalent written forms in headers, queries and v1 paths', async () => {
  for (const [index, brain] of ownBrainForms().entries()) {
    const headers = { 'openknowledge-brain-id': brain };
    for (const path of [
      docPath(brain, 'hello'),
      '/hello.md',
      '/v1/brains/local/assets/download?path=attachment.txt',
      '/api/config',
    ]) {
      const response = await rawRequest(rig.port, path, { headers });
      expect(response.status, response.body).toBe(200);
    }
    const response = await rawRequest(rig.port, `/hello.md?openknowledge-brain-id=${brain}`, {
      headers,
    });
    expect(response.status, response.body).toBe(200);
    for (const [path, status, name] of [
      ['/api/create-page', 200, `same-api-${index}`],
      [`/v1/brains/${brain}/documents`, 201, `same-v1-${index}`],
    ] as const) {
      const created = await rawRequest(rig.port, path, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ path: `${name}.md`, content: '' }),
      });
      expect(created.status, created.body).toBe(status);
      expect((await rawRequest(rig.port, docPath(brain, name))).status).toBe(200);
    }
  }
});

test('brain mismatch is answered before malformed bodies and ingress refusals', async () => {
  const variants: Record<string, string>[] = [{}, { Host: 'other.example' }];
  for (const extraHeaders of variants) {
    expectMismatch(
      await rawRequest(rig.port, '/api/create-page', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'openknowledge-brain-id': OTHER_BRAIN,
          ...extraHeaders,
        },
        body: '{malformed',
      }),
    );
  }
});

test.each([
  ['ok-app://localhost', true],
  ['http://localhost:45451', true],
  ['own page', true],
  ['https://other.example', false],
  ['file://', false],
])('the mismatch response grants only the admitted origin %s', async (page, granted) => {
  const origin = page === 'own page' ? rig.url : page;
  const response = await rawRequest(rig.port, '/api/config', {
    headers: { Origin: origin, 'openknowledge-brain-id': OTHER_BRAIN },
  });
  expectMismatch(response);
  expect(response.headers['access-control-allow-origin']).toBe(granted ? origin : undefined);
  expect(response.headers.vary).toBe(granted ? 'Origin' : undefined);
});

test('a v1 refusal that grants a page lets it read the request ID it echoes', async () => {
  const response = await rawRequest(rig.port, `/v1/brains/${ownBrain()}/files`, {
    headers: { Origin: 'ok-app://localhost', 'openknowledge-brain-id': OTHER_BRAIN },
  });
  expectV1Mismatch(response);
  expect(response.headers['access-control-allow-origin']).toBe('ok-app://localhost');
  expect(response.headers['x-request-id']).toEqual(expect.any(String));
  expect(
    response.headers['access-control-expose-headers']?.toString().toLowerCase().split(/,\s*/),
  ).toContain('x-request-id');
});

test.each(['/v1/brains/local/documents', '/api/config'])(
  'preflight permits the brain header on %s',
  async (path) => {
    const response = await rawRequest(rig.port, path, {
      method: 'OPTIONS',
      headers: {
        Origin: 'ok-app://localhost',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'openknowledge-brain-id',
      },
    });
    expect(response.status, response.body).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe('ok-app://localhost');
    expect(
      response.headers['access-control-allow-headers']?.toString().toLowerCase().split(/,\s*/),
    ).toContain('openknowledge-brain-id');
  },
);

test('a local operation naming another brain produces no client log entry', async () => {
  const info = vi.spyOn(getLogger('renderer'), 'info');
  try {
    const send = (message: string, headers: Record<string, string> = {}) =>
      rawRequest(rig.port, '/v1/local/client-logs/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ entries: [{ level: 'info', message }] }),
      });
    const positive = await send('positive client log');
    expect(positive.status, positive.body).toBe(200);
    expect(info.mock.calls.some(([, message]) => message === 'positive client log')).toBe(true);
    for (const brain of ownBrainForms()) {
      const identified = await send('identified client log', { 'openknowledge-brain-id': brain });
      expect(identified.status, identified.body).toBe(200);
    }
    expectV1Mismatch(await send('refused client log', { 'openknowledge-brain-id': OTHER_BRAIN }));
    expect(info.mock.calls.some(([, message]) => message === 'refused client log')).toBe(false);
  } finally {
    info.mockRestore();
  }
});

test('/brain-mcp cannot write for another brain', async () => {
  const path = '/brain-mcp';
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-method': 'tools/call',
    'mcp-name': 'exec',
    'mcp-protocol-version': '2026-07-28',
  };
  const post = (name: string, identity: Record<string, string> = {}, brain?: string) =>
    rawRequest(
      rig.port,
      brain === undefined
        ? path
        : `${path}?${new URLSearchParams({ 'openknowledge-brain-id': brain })}`,
      {
        method: 'POST',
        headers: { ...headers, ...identity },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'exec',
            arguments: { command: `printf 'MCP content\\n' > ${name}.md` },
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': {
                name: 'brain-identity-test',
                version: '1.0.0',
              },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      },
    );
  const prefix = 'project-mcp';
  const positive = await post(`${prefix}-positive`);
  expect(positive.status, positive.body).toBe(200);
  const read = await rawRequest(rig.port, docPath(ownBrain(), `${prefix}-positive`));
  expect(read.status, read.body).toBe(200);
  expect(JSON.parse(read.body).content).toBe('MCP content\n');
  for (const [index, brain] of ownBrainForms().entries()) {
    const identified = await post(`${prefix}-same-${index}`, { 'openknowledge-brain-id': brain });
    expect(identified.status, identified.body).toBe(200);
    const found = await rawRequest(rig.port, docPath(ownBrain(), `${prefix}-same-${index}`));
    expect(found.status, found.body).toBe(200);
    expect(JSON.parse(found.body).content).toBe('MCP content\n');
    const queryName = `${prefix}-query-${index}`;
    const queryIdentified = await post(queryName, { Origin: 'ok-app://localhost' }, brain);
    expect(queryIdentified.status, queryIdentified.body).toBe(200);
    const queryFound = await rawRequest(rig.port, docPath(ownBrain(), queryName));
    expect(queryFound.status, queryFound.body).toBe(200);
    expect(JSON.parse(queryFound.body).content).toBe('MCP content\n');
  }
  expectMismatch(await post(`${prefix}-refused`, { 'openknowledge-brain-id': OTHER_BRAIN }));
  const missing = await rawRequest(rig.port, docPath(ownBrain(), `${prefix}-refused`));
  expect(missing.status, missing.body).toBe(404);
  const queryRefused = await post(
    `${prefix}-query-refused`,
    { Origin: 'ok-app://localhost' },
    OTHER_BRAIN,
  );
  expectMismatch(queryRefused);
  expect(queryRefused.headers['access-control-allow-origin']).toBe('ok-app://localhost');
  const queryMissing = await rawRequest(rig.port, docPath(ownBrain(), `${prefix}-query-refused`));
  expect(queryMissing.status, queryMissing.body).toBe(404);
});

async function handshake(path: string, brain: string) {
  const client = new WebSocket(
    `${rig.url.replace('http:', 'ws:')}${path}?openknowledge-brain-id=${brain}`,
  );
  onTestFinished(() => client.terminate());
  const closed = new Promise<void>((resolve) => client.once('close', () => resolve()));
  try {
    return await new Promise<number>((resolve, reject) => {
      client.once('error', reject);
      client.once('upgrade', (response) => {
        client.once('open', () => resolve(response.statusCode ?? 0));
      });
      client.once('unexpected-response', (_request, response) => {
        response.resume();
        response.once('end', () => resolve(response.statusCode ?? 0));
      });
    });
  } finally {
    client.terminate();
    await closed;
  }
}

test.each(['/collab', '/collab/thread', '/collab/keepalive', '/collab/__attach_probe__'])(
  'upgrades require the matching brain at %s',
  async (path) => {
    expect(await handshake(path, ownBrain())).toBe(101);
    expect(await handshake(path, OTHER_BRAIN)).toBe(421);
  },
);

test('a connection reset on a refused upgrade is absorbed and the host keeps serving upgrades', async () => {
  const server = rig.host.httpServer;
  const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  const outcome = new Promise<string>((resolve) => {
    const onUpgrade = (request: IncomingMessage, socket: Duplex) => {
      if (!request.url?.includes(OTHER_BRAIN)) return;
      server.off('upgrade', onUpgrade);
      try {
        socket.emit('error', reset);
        resolve('absorbed');
      } catch (error) {
        resolve(`escaped: ${String(error)}`);
      } finally {
        socket.destroy();
      }
    };
    server.on('upgrade', onUpgrade);
    onTestFinished(() => {
      server.off('upgrade', onUpgrade);
    });
  });
  await handshake('/collab', OTHER_BRAIN).catch(() => 0);
  expect(await outcome).toBe('absorbed');
  expect(await handshake('/collab', ownBrain())).toBe(101);
});

test('the server closes a refused upgrade even when the peer keeps its side open', async () => {
  const server = rig.host.httpServer;
  const refused = new Promise<Duplex>((resolve) => {
    const onUpgrade = (request: IncomingMessage, socket: Duplex) => {
      if (!request.url?.includes(OTHER_BRAIN)) return;
      server.off('upgrade', onUpgrade);
      resolve(socket);
    };
    server.on('upgrade', onUpgrade);
    onTestFinished(() => {
      server.off('upgrade', onUpgrade);
    });
  });
  const peer = connect({ port: rig.port, host: '127.0.0.1', allowHalfOpen: true });
  onTestFinished(() => {
    peer.destroy();
  });
  const answered = new Promise<string>((resolve) => {
    let received = '';
    peer.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1');
    });
    peer.once('end', () => resolve(received));
  });
  peer.write(
    `GET /collab?openknowledge-brain-id=${OTHER_BRAIN} HTTP/1.1\r\nHost: 127.0.0.1:${rig.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
  );
  const socket = await refused;
  expect(await answered).toMatch(/^HTTP\/1\.1 421 /);
  expect(peer.destroyed).toBe(false);
  await expect.poll(() => socket.destroyed, { timeout: 5_000 }).toBe(true);
});

test('a request naming another brain cannot create a page', async () => {
  const positive = await rawRequest(rig.port, '/api/create-page', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ path: 'positive.md' }),
  });
  expect(positive.status, positive.body).toBe(200);
  const found = await rawRequest(rig.port, '/v1/brains/local/documents/content?path=positive.md');
  expect(found.status, found.body).toBe(200);

  const refused = await rawRequest(rig.port, '/api/create-page', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-brain-id': OTHER_BRAIN },
    body: JSON.stringify({ path: 'refused.md' }),
  });
  console.info('brain identity reproduction', JSON.stringify(refused));
  expect(refused.status, refused.body).toBe(421);
  expect(JSON.parse(refused.body)).toMatchObject({
    status: 421,
    type: 'urn:openknowledge:error:brain-mismatch',
  });
  const missing = await rawRequest(rig.port, '/v1/brains/local/documents/content?path=refused.md');
  expect(missing.status, missing.body).toBe(404);
});
