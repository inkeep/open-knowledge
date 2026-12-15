import { MetricsReconciliationSuccessSchema } from '@inkeep/openknowledge-core';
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
  return `http://127.0.0.1:${server.port}/v1/local/metrics/reconciliation`;
}

describe('metrics-reconciliation /v1 envelope', () => {
  test('happy path emits flat success body with application/json', async () => {
    const res = await fetch(route());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');

    const body = await res.json();
    expect(MetricsReconciliationSuccessSchema.safeParse(body).success).toBe(true);
    expect((body as Record<string, unknown>).ok).toBeUndefined();
    expect(typeof (body as Record<string, unknown>).reconcileCount).toBe('number');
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
