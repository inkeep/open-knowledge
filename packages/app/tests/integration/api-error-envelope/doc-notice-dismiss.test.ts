import { DismissDocNoticeSuccessSchema } from '@inkeep/openknowledge-core';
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

function dismiss(body: unknown, method = 'POST'): Promise<Response> {
  return fetch(`http://127.0.0.1:${server.port}/v1/local/doc-notices/dismiss`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  });
}

describe('doc-notice-dismiss /v1 envelope', () => {
  test('dismissing a notice that does not exist is a flat success that dismissed nothing', async () => {
    const res = await dismiss({ path: 'notes.md', id: 'no-such-notice' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');

    const body = await res.json();
    const parsed = DismissDocNoticeSuccessSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.dismissed).toBe(false);
    }
    expect((body as Record<string, unknown>).ok).toBeUndefined();
  });

  test('a body without an id is rejected with a 400 BAD_REQUEST', async () => {
    const res = await dismiss({ path: 'notes.md' });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toBe('application/json');
    const body = (await res.json()) as PublicApiErrorBody;
    expect(body.code).toBe('BAD_REQUEST');
  });

  test('GET has no procedure and emits the 404 route-not-found envelope', async () => {
    const res = await dismiss(undefined, 'GET');
    expect(res.status).toBe(404);
    expect(res.headers.get('allow')).toBeNull();
    expect(await res.json()).toEqual({
      defined: false,
      code: 'NOT_FOUND',
      message: 'Route not found',
      data: { type: 'urn:openknowledge:error:not-found' },
    });
  });
});
