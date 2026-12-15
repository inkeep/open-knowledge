import { DocNoticesSuccessSchema } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import { createTestServer, type TestServer } from '../test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function route(): string {
  return `http://127.0.0.1:${server.port}/v1/local/doc-notices`;
}

describe('doc-notices /v1 envelope', () => {
  test('happy path emits a flat empty notice list', async () => {
    const res = await fetch(route());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');

    const body = await res.json();
    const parsed = DocNoticesSuccessSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual({ items: [], nextCursor: null });
    }
    expect((body as Record<string, unknown>).ok).toBeUndefined();
  });

  test('a malformed cursor is refused with the /v1 bad-request envelope', async () => {
    const res = await fetch(`${route()}?cursor=not-a-cursor`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'BAD_REQUEST' });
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

  test('a page on another website is refused', async () => {
    const res = await fetch(route(), { headers: { Origin: 'https://site.example.com' } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'INVALID_ORIGIN' });
  });
});
