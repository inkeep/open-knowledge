import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/runtime-logger';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { startNodeBrain } from './boot.ts';
import { localTokenResolver } from './token-resolver.ts';

const BRAIN_ID = '42345678-1234-4234-8234-123456789012';
const TOKEN = 'boundary-secret';
const AUTHORIZED = { authorization: `Bearer ${TOKEN}` };
const CONTENT_URL = `http://127.0.0.1/v1/brains/${BRAIN_ID}/documents/content?path=present.md`;

interface ResolutionGate {
  readonly entered: PromiseWithResolvers<void>;
  readonly release: PromiseWithResolvers<void>;
  readonly settled: PromiseWithResolvers<void>;
}

const tokenResolver = localTokenResolver(TOKEN, 'boundary-user');
let gate: ResolutionGate | undefined;

const accessLogs: Array<Record<string, unknown>> = [];

beforeEach(({ onTestFinished }) => {
  accessLogs.length = 0;
  const runtimeLoggers = setRuntimeLoggerFactory((name) => ({
    error: () => undefined,
    warn: () => undefined,
    debug: () => undefined,
    info: (data) => {
      if (name === 'http' && (data as { event?: unknown }).event === 'api.access')
        accessLogs.push(data as Record<string, unknown>);
    },
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
});

let directory: string;
let brain: Awaited<ReturnType<typeof startNodeBrain>>;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'node-public-api-boundary-'));
  brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId: BRAIN_ID,
    principalResolver: {
      name: 'gated',
      resolve: async (evidence) => {
        const held = gate;
        gate = undefined;
        if (held === undefined) return tokenResolver.resolve(evidence);
        held.entered.resolve();
        await held.release.promise;
        try {
          return await tokenResolver.resolve(evidence);
        } finally {
          held.settled.resolve();
        }
      },
    },
  });
  const created = await brain.fetch(
    new Request(`http://127.0.0.1/v1/brains/${BRAIN_ID}/documents`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        ...AUTHORIZED,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ content: '', path: 'present.md' }),
    }),
  );
  expect(created.status, await created.text()).toBe(201);
}, 60_000);

afterAll(async () => {
  await brain?.close();
  await rm(directory, { recursive: true, force: true });
});

test('a /v1 answer without a caller request id carries the id the boundary logs', async () => {
  const response = await brain.runtime.httpApi(
    new Request(`http://127.0.0.1/v1/brains/${BRAIN_ID}/files`, {
      headers: { 'openknowledge-connection-type': 'cli', ...AUTHORIZED },
    }),
  );
  expect(response.status).toBe(200);
  const requestId = response.headers.get('x-request-id');
  expect(requestId).toEqual(expect.stringMatching(/^[A-Za-z0-9._-]{1,128}$/));
  expect(accessLogs).toEqual([
    expect.objectContaining({
      event: 'api.access',
      route: '/v1/brains/{brainId}/files',
      status: 200,
      requestId,
    }),
  ]);
});

test('a valid caller request id comes back on the /v1 answer and in the access log', async () => {
  const callerId = 'gateway-req.42_A';
  const response = await brain.runtime.httpApi(
    new Request(`http://127.0.0.1/v1/brains/${BRAIN_ID}/files`, {
      headers: { 'openknowledge-connection-type': 'cli', ...AUTHORIZED, 'x-request-id': callerId },
    }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('x-request-id')).toBe(callerId);
  expect(accessLogs).toEqual([
    expect.objectContaining({ event: 'api.access', status: 200, requestId: callerId }),
  ]);
});

test('an invalid caller request id is replaced by a minted one and never echoed or logged', async () => {
  const callerId = 'not a valid id';
  const response = await brain.runtime.httpApi(
    new Request(`http://127.0.0.1/v1/brains/${BRAIN_ID}/files`, {
      headers: { 'openknowledge-connection-type': 'cli', ...AUTHORIZED, 'x-request-id': callerId },
    }),
  );
  expect(response.status).toBe(200);
  const minted = response.headers.get('x-request-id');
  expect(minted).toEqual(expect.stringMatching(/^[A-Za-z0-9._-]{1,128}$/));
  expect(minted).not.toBe(callerId);
  expect(accessLogs).toEqual([
    expect.objectContaining({ event: 'api.access', status: 200, requestId: minted }),
  ]);
  expect(JSON.stringify(accessLogs)).not.toContain(callerId);
  expect([...response.headers.values()].join('\n')).not.toContain(callerId);
});

test('a client that leaves during authorization ends with CLIENT_CLOSED_REQUEST and reads nothing', async () => {
  const readDoc = vi.spyOn(brain.runtime.application.documentReadService, 'readDoc');
  try {
    const read = await brain.runtime.httpApi(
      new Request(CONTENT_URL, {
        headers: { 'openknowledge-connection-type': 'cli', ...AUTHORIZED },
      }),
    );
    expect(read.status).toBe(200);
    expect(readDoc).toHaveBeenCalledTimes(1);
    readDoc.mockClear();

    const held: ResolutionGate = {
      entered: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
      settled: Promise.withResolvers<void>(),
    };
    gate = held;
    const client = new AbortController();
    const pending = brain.runtime.httpApi(
      new Request(CONTENT_URL, {
        headers: { 'openknowledge-connection-type': 'cli', ...AUTHORIZED },
        signal: client.signal,
      }),
    );
    await held.entered.promise;
    client.abort();
    held.release.resolve();
    const response = await pending;
    await held.settled.promise;
    await new Promise((resolve) => setImmediate(resolve));

    expect(response.status).toBe(499);
    expect(await response.json()).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
    expect(readDoc).not.toHaveBeenCalled();
  } finally {
    readDoc.mockRestore();
  }
});
