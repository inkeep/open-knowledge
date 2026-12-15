import { RENDERER_LOG_MAX_ENTRIES } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { fetchWithHostHeader } from './host-header-request.test-helper';
import { createTestServer, type PublicApiErrorBody, type TestServer } from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function route(): string {
  return `http://127.0.0.1:${server.port}/v1/local/client-logs/submit`;
}

function postLogs(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(route(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function expectBadRequest(res: Response): Promise<void> {
  expect(res.status).toBe(400);
  expect(res.headers.get('content-type')).toBe('application/json');
  expect(((await res.json()) as PublicApiErrorBody).code).toBe('BAD_REQUEST');
}

describe('POST /v1/local/client-logs/submit', () => {
  test('accepts a valid batch and returns the written count', async () => {
    const res = await postLogs({
      entries: [
        { level: 'warn', message: 'plain warning' },
        {
          level: 'info',
          message:
            '{"event":"ok-provider-server-driven-close-reauth","reason":"Failed to connect"}',
          event: 'ok-provider-server-driven-close-reauth',
          fields: { reason: 'Failed to connect', docName: 'notes.md' },
          sourceId: 'app.js',
          lineNumber: 1515,
        },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { accepted: number; ok?: unknown };
    expect(body.ok).toBeUndefined();
    expect(body.accepted).toBe(2);
  });

  test('accepts a batch carrying a droppedSinceLastFlush gap marker', async () => {
    const res = await postLogs({
      entries: [{ level: 'warn', message: 'after a reconnect storm' }],
      droppedSinceLastFlush: 7,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { accepted: number }).accepted).toBe(1);
  });

  test('rejects a negative droppedSinceLastFlush with 400 BAD_REQUEST', async () => {
    await expectBadRequest(
      await postLogs({
        entries: [{ level: 'warn', message: 'x' }],
        droppedSinceLastFlush: -1,
      }),
    );
  });

  test('accepts an empty batch (accepted: 0)', async () => {
    const res = await postLogs({ entries: [] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { accepted: number }).accepted).toBe(0);
  });

  test('rejects an unknown level with 400 BAD_REQUEST', async () => {
    await expectBadRequest(await postLogs({ entries: [{ level: 'debug', message: 'x' }] }));
  });

  test('rejects a batch over the entry cap with 400 BAD_REQUEST', async () => {
    const entries = Array.from({ length: RENDERER_LOG_MAX_ENTRIES + 1 }, () => ({
      level: 'info',
      message: 'x',
    }));
    await expectBadRequest(await postLogs({ entries }));
  });

  test('rejects a malformed JSON body with 400 BAD_REQUEST', async () => {
    await expectBadRequest(
      await fetch(route(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      }),
    );
  });

  test('rejects a non-JSON content type with 415 UNSUPPORTED_MEDIA_TYPE', async () => {
    const res = await fetch(route(), {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ entries: [] }),
    });
    expect(res.status).toBe(415);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  test('a non-POST method has no procedure and answers the 404 route-not-found envelope', async () => {
    const res = await fetch(route());
    expect(res.status).toBe(404);
    expect(res.headers.get('allow')).toBeNull();
    expect(await res.json()).toEqual({
      defined: false,
      code: 'NOT_FOUND',
      message: 'Route not found',
      data: { type: 'urn:openknowledge:error:not-found' },
    });
  });

  test('rejects a DNS-rebinding Host header with 403 even from a loopback peer', async () => {
    const res = await fetchWithHostHeader(route(), 'attacker.example.com', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entries: [] }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as PublicApiErrorBody;
    expect(body.code).toBe('HOST_NOT_ALLOWED');
    expect(body.message.startsWith('Host header not allowed.')).toBe(true);
  });
});
