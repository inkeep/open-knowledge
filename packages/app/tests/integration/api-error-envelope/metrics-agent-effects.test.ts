import { MetricsAgentEffectsSuccessSchema } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import { fetchWithHostHeader } from '../host-header-request.test-helper';
import {
  agentWriteMdRequest,
  createTestServer,
  type PublicApiErrorBody,
  type TestServer,
} from '../test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function route(): string {
  return `http://127.0.0.1:${server.port}/v1/local/metrics/agent-effects`;
}

describe('metrics-agent-effects /v1 envelope', () => {
  test('happy path emits flat success body with application/json', async () => {
    const res = await fetch(route());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');

    const body = await res.json();
    expect(MetricsAgentEffectsSuccessSchema.safeParse(body).success).toBe(true);
    expect((body as Record<string, unknown>).ok).toBeUndefined();
  });

  test('an agent write surfaces as a summarized per-doc block (no raw delta text)', async () => {
    const docName = `agent-effects-populated-${crypto.randomUUID().slice(0, 8)}.md`;
    const written = '# Agent effects probe\n';
    const writeRes = await agentWriteMdRequest(server.port, {
      markdown: written,
      position: 'replace',
      docName,
    });
    expect(writeRes.status).toBe(200);

    const res = await fetch(route());
    expect(res.status).toBe(200);
    const parsed = MetricsAgentEffectsSuccessSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const block = parsed.data.effects.find((b) => b['doc.name'] === docName);
    expect(block).toBeDefined();
    expect(block?.entries.length).toBeGreaterThan(0);
    const entry = block?.entries[0];
    expect(entry?.insertedChars).toBeGreaterThan(0);
    expect(JSON.stringify(parsed.data)).not.toContain('Agent effects probe');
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
