import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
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

function brainRoute(port: number): string {
  return `http://127.0.0.1:${port}/v1/brains/local`;
}

describe('GET /v1/brains/local', () => {
  test('answers the local brain with its canonical folder', async () => {
    const res = await fetch(brainRoute(server.port), {
      headers: { [CONNECTION_TYPE_HEADER]: 'cli' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { kind: string; folder: string; ok?: unknown };
    expect(body.ok).toBeUndefined();
    expect(body.kind).toBe('local');
    expect(body.folder).toBe(server.contentDir);
  });

  test('a POST has no procedure and answers the 404 route-not-found envelope', async () => {
    const res = await fetch(brainRoute(server.port), { method: 'POST' });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('allow')).toBeNull();
    expect(await res.json()).toEqual({
      defined: false,
      code: 'NOT_FOUND',
      message: 'Route not found',
      data: { type: 'urn:openknowledge:error:not-found' },
    });
  });

  test('rejects DNS-rebinding Host header with 403 even from loopback peer', async () => {
    const res = await fetchWithHostHeader(brainRoute(server.port), 'attacker.example.com');
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as PublicApiErrorBody;
    expect(body.code).toBe('HOST_NOT_ALLOWED');
    expect(body.message.startsWith('Host header not allowed.')).toBe(true);
  });

  test('Host-header check fires before method dispatch (no verb fingerprinting)', async () => {
    const getRes = await fetchWithHostHeader(brainRoute(server.port), 'attacker.example.com');
    const postRes = await fetchWithHostHeader(brainRoute(server.port), 'attacker.example.com', {
      method: 'POST',
    });
    expect(getRes.status).toBe(403);
    expect(postRes.status).toBe(403);
    const getBody = (await getRes.json()) as PublicApiErrorBody;
    const postBody = (await postRes.json()) as PublicApiErrorBody;
    expect(getBody.code).toBe('HOST_NOT_ALLOWED');
    expect(postBody.code).toBe('HOST_NOT_ALLOWED');
    expect(postBody.message).toBe(getBody.message);
  });
});
