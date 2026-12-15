import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import { fetchWithHostHeader } from '../host-header-request.test-helper';
import { createTestServer, type PublicApiErrorBody, type TestServer } from '../test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function route(): string {
  return `http://127.0.0.1:${server.port}/v1/brains/local`;
}

describe('brain /v1 envelope', () => {
  test('happy path emits flat success body with application/json', async () => {
    const res = await fetch(route(), { headers: { [CONNECTION_TYPE_HEADER]: 'cli' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
    const body = (await res.json()) as { kind: string; folder: string; ok?: unknown };
    expect(body.kind).toBe('local');
    expect(body.folder.length).toBeGreaterThan(0);
    expect(body.ok).toBeUndefined();
  });

  test('non-loopback Host header emits the 403 FORBIDDEN envelope', async () => {
    const res = await fetchWithHostHeader(route(), 'attacker.example.com');
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toBe('application/json');
    const body = (await res.json()) as PublicApiErrorBody;
    expect(body).toMatchObject({ defined: false, code: 'HOST_NOT_ALLOWED' });
    expect(body.message.startsWith('Host header not allowed.')).toBe(true);
  });

  test('a forwarded request without exposure consent emits the 403 FORBIDDEN envelope', async () => {
    const res = await fetch(route(), { headers: { 'X-Forwarded-For': '203.0.113.7' } });
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toBe('application/json');
    const body = (await res.json()) as PublicApiErrorBody;
    expect(body).toMatchObject({ defined: false, code: 'HOST_NOT_ALLOWED' });
    expect(body.message.startsWith('Proxied request refused')).toBe(true);
  });

  test('POST has no procedure and emits the 404 route-not-found envelope', async () => {
    const res = await fetch(route(), { method: 'POST' });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('allow')).toBeNull();
    expect(await res.json()).toEqual({
      defined: false,
      code: 'NOT_FOUND',
      message: 'Route not found',
      data: { type: 'urn:openknowledge:error:not-found' },
    });
  });
});
