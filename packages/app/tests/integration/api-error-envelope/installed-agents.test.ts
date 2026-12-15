import { InstalledAgentsSuccessSchema } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import { createTestServer, type PublicApiErrorBody, type TestServer } from '../test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function route(): string {
  return `http://127.0.0.1:${server.port}/v1/local/agents/installed`;
}

describe('installed-agents /v1 envelope', () => {
  test('happy path emits flat boolean record with application/json', async () => {
    const res = await fetch(route());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');

    const body = await res.json();
    expect(InstalledAgentsSuccessSchema.safeParse(body).success).toBe(true);
    expect((body as Record<string, unknown>).ok).toBeUndefined();
    for (const scheme of ['claude', 'codex', 'cursor']) {
      expect(typeof (body as Record<string, unknown>)[scheme]).toBe('boolean');
    }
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

  test('cross-origin Origin emits the 403 FORBIDDEN envelope', async () => {
    const res = await fetch(route(), { headers: { Origin: 'https://evil.example.com' } });
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('INVALID_ORIGIN');
  });
});
