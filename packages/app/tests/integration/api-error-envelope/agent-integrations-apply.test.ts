import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentIntegrationsApplySuccessSchema } from '@inkeep/openknowledge-core';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import { fetchWithHostHeader } from '../host-header-request.test-helper';
import { createTestServer, type PublicApiErrorBody, type TestServer } from '../test-harness';

let server: TestServer;
const base = () => `http://127.0.0.1:${server.port}`;

const APPLY_PATH = '/v1/local/agents/apply-integrations';
const CLAUDE_PROJECT_MCP = 'claude/mcp/project/config-entry';
const ROUTE_NOT_FOUND = {
  code: 'NOT_FOUND',
  message: 'Route not found',
  data: { type: 'urn:openknowledge:error:not-found' },
};

function apply(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base()}${APPLY_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function errorBody(res: { json(): Promise<unknown> }): Promise<PublicApiErrorBody> {
  return (await res.json()) as PublicApiErrorBody;
}

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
});

describe('agent-integrations apply — a host with no writers injected', () => {
  test('refuses a JSON body that is not labeled JSON, the shapes a cross-site form, beacon or curl -d sends', async () => {
    const json = JSON.stringify({
      intents: [{ satisfierId: CLAUDE_PROJECT_MCP, desired: 'present' }],
    });
    const cases: Array<[string, RequestInit]> = [
      ['no Content-Type at all', { body: new TextEncoder().encode(json) }],
      ['text/plain', { headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: json }],
      [
        'form-urlencoded',
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: json },
      ],
    ];
    for (const [label, init] of cases) {
      const res = await fetch(`${base()}${APPLY_PATH}`, { method: 'POST', ...init });
      expect(res.status, label).toBe(415);
      const body = await errorBody(res);
      expect(body.code, label).toBe('UNSUPPORTED_MEDIA_TYPE');
      expect(body.message, label).toContain('application/json');
    }
    expect(existsSync(join(server.contentDir, '.mcp.json'))).toBe(false);
  });

  test('accepts loose intent fields and emits shared success headers', async () => {
    const res = await fetch(`${base()}${APPLY_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: base(),
        'X-Request-Id': 'apply-success-contract',
      },
      body: JSON.stringify({
        intents: [{ satisfierId: CLAUDE_PROJECT_MCP, desired: 'present', futureIntentField: true }],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-request-id')).toBe('apply-success-contract');
    expect(res.headers.get('access-control-allow-origin')).toBe(base());
    expect(res.headers.get('access-control-expose-headers')?.toLowerCase()).toContain(
      'x-request-id',
    );
    const parsed = AgentIntegrationsApplySuccessSchema.parse(await res.json());
    expect(parsed.actions[0]?.action).toBe('skipped_unsupported');
  });

  test('refuses an unknown top-level request field (strict input)', async () => {
    const res = await apply({
      intents: [{ satisfierId: CLAUDE_PROJECT_MCP, desired: 'present' }],
      futureRequestField: true,
    });
    expect(res.status).toBe(400);
    expect((await errorBody(res)).code).toBe('BAD_REQUEST');
    expect(existsSync(join(server.contentDir, '.mcp.json'))).toBe(false);
  });

  test('reports every step unwritable rather than failing the request', async () => {
    const res = await apply({ intents: [{ satisfierId: CLAUDE_PROJECT_MCP, desired: 'present' }] });
    expect(res.status).toBe(200);

    const parsed = AgentIntegrationsApplySuccessSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const step = parsed.data.actions.find((a) => a.satisfierId === CLAUDE_PROJECT_MCP);
    expect(step).toMatchObject({
      method: 'config-entry',
      action: 'skipped_unsupported',
      errorId: 'no-writer',
    });
    expect(step).not.toHaveProperty('kind');
    expect(existsSync(join(server.contentDir, '.mcp.json'))).toBe(false);
  });

  test('answers an empty batch with a snapshot instead of an error', async () => {
    const res = await apply({ intents: [] });
    expect(res.status).toBe(200);

    const parsed = AgentIntegrationsApplySuccessSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.actions).toEqual([]);
    expect(parsed.data.conflicts).toEqual([]);
    expect(parsed.data.withheld).toEqual([]);
    expect(parsed.data.snapshot.probes.env).toBe('local_web');
  });

  test('names an artifact the registry does not carry as a conflict, not a crash', async () => {
    const res = await apply({ intents: [{ satisfierId: 'nope/mcp/user/x', desired: 'present' }] });
    expect(res.status).toBe(200);

    const parsed = AgentIntegrationsApplySuccessSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.actions).toEqual([]);
    expect(parsed.data.conflicts).toMatchObject([{ code: 'unknown-satisfier' }]);
    expect(parsed.data.conflicts[0]).not.toHaveProperty('kind');
  });

  test('reports contradictory intents as a conflict without executing an action', async () => {
    const res = await apply({
      intents: [
        { satisfierId: CLAUDE_PROJECT_MCP, desired: 'present' },
        { satisfierId: CLAUDE_PROJECT_MCP, desired: 'absent' },
      ],
    });
    expect(res.status).toBe(200);

    const parsed = AgentIntegrationsApplySuccessSchema.parse(await res.json());
    expect(parsed.actions).toEqual([]);
    expect(parsed.conflicts.map((conflict) => conflict.code)).toContain('contradictory-intents');
  });

  test('matches the exact path with a query but not a neighboring path', async () => {
    const query = await fetch(`${base()}${APPLY_PATH}?source=test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ intents: [] }),
    });
    expect(query.status).toBe(200);
    expect(AgentIntegrationsApplySuccessSchema.safeParse(await query.json()).success).toBe(true);

    const neighbor = await fetch(`${base()}${APPLY_PATH}-other`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ intents: [] }),
    });
    expect(neighbor.status).toBe(404);
    expect(await neighbor.json()).toEqual(ROUTE_NOT_FOUND);
  });
});

describe('agent-integrations apply — refusals use the shared envelope', () => {
  test('a verb with no procedure answers route-not-found before parsing malformed JSON', async () => {
    const res = await fetch(`${base()}${APPLY_PATH}`, {
      method: 'PATCH',
      headers: { 'X-Request-Id': 'apply-method-contract' },
      body: '{',
    });
    expect(res.status).toBe(404);
    expect(res.headers.get('allow')).toBeNull();
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-request-id')).toBe('apply-method-contract');
    expect(await res.json()).toEqual(ROUTE_NOT_FOUND);
  });

  test('HEAD carries no body and an admitted preflight answers 204', async () => {
    const head = await fetch(`${base()}${APPLY_PATH}`, { method: 'HEAD' });
    expect(head.status).toBe(404);
    expect(await head.text()).toBe('');

    const options = await fetch(`${base()}${APPLY_PATH}`, {
      method: 'OPTIONS',
      headers: {
        Origin: base(),
        'Access-Control-Request-Method': 'POST',
        'X-Request-Id': 'apply-preflight',
      },
    });
    expect(options.status).toBe(204);
    expect(options.headers.get('access-control-allow-origin')).toBe(base());
    expect(options.headers.get('access-control-allow-methods')).toContain('POST');
    expect(await options.text()).toBe('');
  });

  test('a body with no intents list is refused with BAD_REQUEST', async () => {
    const res = await apply({});
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await errorBody(res)).code).toBe('BAD_REQUEST');
  });

  test.each([
    ['an absent body', undefined],
    ['malformed JSON', '{'],
  ])('rejects %s with BAD_REQUEST', async (_label, body) => {
    const res = await fetch(`${base()}${APPLY_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body }),
    });
    expect(res.status).toBe(400);
    expect((await errorBody(res)).code).toBe('BAD_REQUEST');
  });

  test('an intent that names no artifact is refused with BAD_REQUEST', async () => {
    const res = await apply({ intents: [{ desired: 'present' }] });
    expect(res.status).toBe(400);
    expect((await errorBody(res)).code).toBe('BAD_REQUEST');
  });

  test.each([
    ['an empty satisfier ID', { intents: [{ satisfierId: '', desired: 'present' }] }],
    [
      'an unsupported desired state',
      { intents: [{ satisfierId: CLAUDE_PROJECT_MCP, desired: 'later' }] },
    ],
    [
      'a summary field, which the procedure does not take',
      { intents: [{ satisfierId: CLAUDE_PROJECT_MCP, desired: 'present' }], summary: 42 },
    ],
  ])('rejects %s at input validation', async (_label, body) => {
    const res = await apply(body);
    expect(res.status).toBe(400);
    expect((await errorBody(res)).code).toBe('BAD_REQUEST');
  });

  test('rejects a body larger than one mebibyte', async () => {
    const res = await fetch(`${base()}${APPLY_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ intents: [], extra: 'x'.repeat(1_048_576) }),
    });
    expect(res.status).toBe(413);
    expect((await errorBody(res)).code).toBe('PAYLOAD_TOO_LARGE');
  });

  test.each([
    ['a rebound Host', 'attacker.example', {}, 'HOST_NOT_ALLOWED'],
    ['a cross-origin caller', '127.0.0.1', { Origin: 'http://attacker.example' }, 'INVALID_ORIGIN'],
    ['a forwarding header', '127.0.0.1', { 'X-Forwarded-For': '203.0.113.8' }, 'HOST_NOT_ALLOWED'],
  ])('refuses %s before malformed-body parsing', async (_label, host, headers, code) => {
    const res = await fetchWithHostHeader(`${base()}${APPLY_PATH}`, host, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: '{',
    });
    expect(res.status).toBe(403);
    expect((await errorBody(res)).code).toBe(code);
    expect(existsSync(join(server.contentDir, '.mcp.json'))).toBe(false);
  });

  test('refuses forwarded preflight at the outer listener', async () => {
    const res = await fetchWithHostHeader(`${base()}${APPLY_PATH}`, '127.0.0.1', {
      method: 'OPTIONS',
      headers: {
        Origin: base(),
        'Access-Control-Request-Method': 'POST',
        'X-Forwarded-For': '203.0.113.8',
      },
    });
    expect(res.status).toBe(403);
    expect((await errorBody(res)).code).toBe('HOST_NOT_ALLOWED');
  });
});

describe('agent-integrations apply — ephemeral admission', () => {
  test('retains apply without adding a single-file-mode prohibition', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'ok-apply-ephemeral-'));
    writeFileSync(join(sandbox, LOCAL_HOST_SANDBOX_MARKER), '');
    const contentDir = join(sandbox, 'content');
    mkdirSync(contentDir);
    writeFileSync(join(contentDir, 'note.md'), '# Note\n', 'utf8');
    let ephemeral: TestServer | undefined;
    try {
      ephemeral = await createTestServer({
        contentDir,
        ephemeral: true,
        keepContentDir: true,
        singleDocRelPath: 'note.md',
      });
      const res = await fetch(`http://127.0.0.1:${ephemeral.port}${APPLY_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ intents: [] }),
      });
      expect(res.status).toBe(200);
      const parsed = AgentIntegrationsApplySuccessSchema.parse(await res.json());
      expect(parsed.actions).toEqual([]);
      expect(parsed.snapshot.probes.env).toBe('local_web');
    } finally {
      await ephemeral?.cleanup();
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
