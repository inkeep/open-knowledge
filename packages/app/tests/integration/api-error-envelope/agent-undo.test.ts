import { AgentUndoSuccessSchema, ProblemDetailsSchema } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  agentWriteMdRequest,
  agentWriteSession,
  brainApiUrl,
  cliFetch,
  createTestServer,
  type TestServer,
} from '../test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const UUID_RE = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function postUndo(body: Record<string, unknown>): Promise<Response> {
  return cliFetch(`http://127.0.0.1:${server.port}/api/agent-undo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function contentOf(docName: string): Promise<string> {
  const res = await cliFetch(
    brainApiUrl(server.port, 'documents/content', { path: `${docName}.md` }),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { content: string }).content;
}

describe('agent-undo envelope (RFC 9457)', () => {
  test('count undoes that many edits and file undoes the rest, each echoed as its scope', async () => {
    const docName = `agent-undo-scopes-${crypto.randomUUID().slice(0, 8)}`;
    const agentId = `undo-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
    let connectionId = '';
    for (const markdown of ['# Scopes\n', 'One.\n', 'Two.\n', 'Three.\n']) {
      const written = await agentWriteMdRequest(server, {
        markdown,
        docName,
        position: 'append',
        agentId,
      });
      expect(written.ok).toBe(true);
      connectionId = await agentWriteSession(written);
      await new Promise((resolve) => setTimeout(resolve, 700));
    }

    const counted = await postUndo({ docName, connectionId, scope: 'count', count: 2 });
    expect(await counted.json()).toMatchObject({ docName, scope: 'count', undone: true });
    expect(await contentOf(docName)).toBe('# Scopes\n\nOne.\n');

    const rest = await postUndo({ docName, connectionId, scope: 'file' });
    expect(await rest.json()).toMatchObject({ docName, scope: 'session', undone: true });
    expect(await contentOf(docName)).toBe('');
  });

  test('happy path emits flat success body with application/json', async () => {
    const docName = `agent-undo-success-${crypto.randomUUID().slice(0, 8)}`;
    const agentIdSuffix = `undo-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const written = await agentWriteMdRequest(server, {
      markdown: '# initial\n',
      docName,
      position: 'replace',
      agentId: agentIdSuffix,
    });
    expect(written.ok).toBe(true);
    const connectionId = await agentWriteSession(written);

    const res = await postUndo({ docName, connectionId, scope: 'last' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');

    const body = await res.json();
    const parsed = AgentUndoSuccessSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.docName).toBe(docName);
      expect(parsed.data.scope).toBe('last');
      expect(typeof parsed.data.undone).toBe('boolean');
    }
    expect((body as Record<string, unknown>).ok).toBeUndefined();
  });

  test('no active session emits 404 urn:openknowledge:error:no-active-session', async () => {
    const docName = `agent-undo-no-session-${crypto.randomUUID().slice(0, 8)}`;
    const res = await postUndo({ docName, connectionId: 'agent-nonexistent', scope: 'last' });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('application/problem+json');

    const body = await res.json();
    const parsed = ProblemDetailsSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('urn:openknowledge:error:no-active-session');
      expect(parsed.data.status).toBe(404);
      expect(parsed.data.instance).toBeDefined();
      if (parsed.data.instance) expect(parsed.data.instance).toMatch(UUID_RE);
    }
  });

  test('missing connectionId emits urn:openknowledge:error:invalid-request (pre-identity)', async () => {
    const res = await postUndo({ scope: 'last' });
    expect(res.status).toBe(400);
    const body = await res.json();
    const parsed = ProblemDetailsSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('urn:openknowledge:error:invalid-request');
    }
  });

  test('reserved docname emits urn:openknowledge:error:reserved-doc-name', async () => {
    const res = await postUndo({
      docName: '__system__',
      connectionId: 'agent-anyone',
      scope: 'last',
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    const parsed = ProblemDetailsSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('urn:openknowledge:error:reserved-doc-name');
    }
  });

  test('unknown scope enum value fails schema', async () => {
    const res = await postUndo({ connectionId: 'agent-x', scope: 'all' });
    expect(res.status).toBe(400);
    const body = await res.json();
    const parsed = ProblemDetailsSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('urn:openknowledge:error:invalid-request');
    }
  });

  test('method-not-allowed on GET emits problem+json with Allow: POST', async () => {
    const res = await cliFetch(`http://127.0.0.1:${server.port}/api/agent-undo`, { method: 'GET' });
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
