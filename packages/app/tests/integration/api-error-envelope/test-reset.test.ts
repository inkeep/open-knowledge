import { ProblemDetailsSchema, TestResetSuccessSchema } from '@inkeep/openknowledge-core';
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

describe('test-reset envelope (RFC 9457)', () => {
  test('happy path emits flat success body with application/json', async () => {
    const documentPath = `test-reset-target-${crypto.randomUUID().slice(0, 8)}.md`;
    const res = await fetch(
      `http://127.0.0.1:${server.port}/api/test-reset?documentPath=${documentPath}`,
      {
        method: 'POST',
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');

    const body = await res.json();
    expect(TestResetSuccessSchema.safeParse(body).success).toBe(true);
    expect((body as Record<string, unknown>).ok).toBeUndefined();
  });

  test('path-traversal documentPath emits 400 urn:openknowledge:error:invalid-request', async () => {
    const res = await fetch(
      `http://127.0.0.1:${server.port}/api/test-reset?documentPath=${encodeURIComponent('../escape')}`,
      { method: 'POST' },
    );
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toBe('application/problem+json');

    const parsed = ProblemDetailsSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('urn:openknowledge:error:invalid-request');
    }
  });

  test('method-not-allowed on GET emits problem+json with Allow: POST', async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/api/test-reset`);
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');

    const parsed = ProblemDetailsSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('urn:openknowledge:error:method-not-allowed');
    }
  });
});
