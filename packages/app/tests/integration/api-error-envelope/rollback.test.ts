import { ProblemDetailsSchema } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import { cliFetch, createTestServer, type TestServer } from '../test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const UUID_RE = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function postRollback(body: Record<string, unknown>): Promise<Response> {
  return cliFetch(`http://127.0.0.1:${server.port}/api/rollback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('rollback envelope (RFC 9457)', () => {
  test('missing version emits urn:openknowledge:error:invalid-request', async () => {
    const res = await postRollback({ docName: 'foo' });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toBe('application/problem+json');

    const body = await res.json();
    const parsed = ProblemDetailsSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('urn:openknowledge:error:invalid-request');
      if (parsed.data.instance) expect(parsed.data.instance).toMatch(UUID_RE);
    }
  });

  test('URL-unsafe version emits urn:openknowledge:error:invalid-request', async () => {
    const res = await postRollback({ docName: 'foo', version: 'bad/sha' });
    expect(res.status).toBe(400);
    const body = await res.json();
    const parsed = ProblemDetailsSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('urn:openknowledge:error:invalid-request');
    }
  });

  test('non-hex but URL-safe version is not-found, not a format rejection', async () => {
    const res = await postRollback({ docName: 'test-doc', version: 'not-a-hex-version' });
    expect(res.status).toBe(404);
    const body = await res.json();
    const parsed = ProblemDetailsSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('urn:openknowledge:error:version-not-found');
    }
  });

  test('non-existent SHA in shadow repo emits urn:openknowledge:error:version-not-found', async () => {
    const res = await postRollback({ docName: 'test-doc', version: 'a'.repeat(40) });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('application/problem+json');

    const body = await res.json();
    const parsed = ProblemDetailsSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('urn:openknowledge:error:version-not-found');
    }
  });

  test('the pre-rename commitSha spelling is refused as invalid-request', async () => {
    const res = await postRollback({ docName: 'test-doc', commitSha: 'b'.repeat(40) });
    expect(res.status).toBe(400);
    const body = await res.json();
    const parsed = ProblemDetailsSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('urn:openknowledge:error:invalid-request');
    }
  });

  test('non-string summary emits urn:openknowledge:error:invalid-request', async () => {
    const res = await postRollback({
      docName: 'foo',
      version: 'a'.repeat(40),
      summary: 42,
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    const parsed = ProblemDetailsSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('urn:openknowledge:error:invalid-request');
    }
  });

  test('method-not-allowed on GET emits problem+json with Allow: POST', async () => {
    const res = await cliFetch(`http://127.0.0.1:${server.port}/api/rollback`, { method: 'GET' });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
    const body = await res.json();
    const parsed = ProblemDetailsSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('urn:openknowledge:error:method-not-allowed');
    }
  });
});
