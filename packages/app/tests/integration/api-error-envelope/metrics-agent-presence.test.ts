import { MetricsAgentPresenceSuccessSchema } from '@inkeep/openknowledge-core';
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
  return `http://127.0.0.1:${server.port}/v1/local/metrics/agent-presence`;
}

describe('metrics-agent-presence /v1 envelope', () => {
  test('happy path emits flat success body with application/json', async () => {
    const res = await fetch(route());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');

    const body = await res.json();
    expect(MetricsAgentPresenceSuccessSchema.safeParse(body).success).toBe(true);
    expect((body as Record<string, unknown>).ok).toBeUndefined();
  });

  test('DNS-rebinding Host emits the 403 FORBIDDEN envelope BEFORE route matching', async () => {
    const res = await fetchWithHostHeader(route(), 'evil.example.com', { method: 'POST' });
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toBe('application/json');

    const body = (await res.json()) as PublicApiErrorBody;
    expect(body).toMatchObject({ defined: true, code: 'HOST_NOT_ALLOWED' });
    expect(body.message.startsWith('Host header not allowed.')).toBe(true);
  });

  test('POST (with valid Host) has no procedure and emits the 404 route-not-found envelope', async () => {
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
