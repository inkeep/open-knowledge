import type { CallToolResult } from '@inkeep/openknowledge-server/brain-forwarding';
import { runApiToolOperation } from '@inkeep/openknowledge-server/brain-mcp';
import { expect, test, vi } from 'vitest';
import { inProcessBinding } from '../../../server/src/mcp/brain/generated/binding/in-process.ts';
import { createMutationGate } from '../../../server/src/mutation-gate.ts';
import { localBrainAuthorizer } from '../../../server/src/public-api/brain-authorization.ts';
import { brainCallSemantics } from '../../../server/src/public-api/local-host-composition.ts';
import { createBrainSkillsPublicApi } from '../../../server/src/public-api/skills.ts';
import { callCloudApiTool } from './api-call.ts';
import { printBrainResult } from './output.ts';

function printed(result: CallToolResult, tool = 'skills') {
  const out: string[] = [];
  const exit = printBrainResult(tool, result, 'json', {
    out: (text) => out.push(text),
    err: () => {},
  });
  return { exit, body: JSON.parse(out.join('')) };
}

test.for([
  { kind: 'lasting', retryable: false, exit: 1, delay: null },
  { kind: 'temporary', retryable: true, exit: 75, delay: '2' },
])(
  'direct skill calls and MCP agree on a $kind refusal',
  async ({ retryable, exit, delay }, { signal }) => {
    const gate = createMutationGate({ runWithinWriteWaitBudget: (run) => run() });
    await gate.close();
    const { skills } = createBrainSkillsPublicApi({
      projectId: 'local',
      websiteTransport: { fetch },
      authorize: retryable
        ? async () => ({ outcome: 'unavailable', cause: new Error('Identity unavailable') })
        : localBrainAuthorizer('local'),
      semantics: brainCallSemantics(gate),
    });
    const refusal = await skills(
      new Request('https://brain.test/v1/brains/local/skills/sample/reimport', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: '{}',
      }),
    );
    expect(refusal.status).toBe(503);
    expect(refusal.headers.get('retry-after')).toBe(delay);

    const args = { op: { kind: 'reimport', name: 'sample' } };
    const binding = inProcessBinding({
      served: new Set(skills.procedures.keys()),
      host: async () => refusal.clone(),
    });
    const mcp = await runApiToolOperation('skills', args, 'local', binding.call, signal);
    const direct = await callCloudApiTool('skills', args, signal, {
      resource: 'https://cloud.test/mcp',
      brainId: 'local',
      token: 'test',
      headers: {},
      fetch: async () => refusal,
      refused: () => {
        throw new Error('Unexpected sign-in refusal');
      },
      unsent: () => undefined,
    });
    const expected = printed(mcp);
    expect(expected).toMatchObject({
      exit,
      body: { error: { code: 'api-unavailable', retryable } },
    });
    expect(printed(direct)).toEqual(expected);
  },
);

test('a gateway 503 on a direct skill read stays retryable', async ({ signal }) => {
  const result = await callCloudApiTool(
    'skills',
    { op: { kind: 'get_upstream', name: 'sample' } },
    signal,
    {
      resource: 'https://cloud.test/mcp',
      brainId: 'local',
      token: 'test',
      headers: {},
      fetch: async () => new Response('Service Unavailable', { status: 503 }),
      refused: () => expect.unreachable('Unexpected sign-in refusal'),
      unsent: () => undefined,
    },
  );
  expect(printed(result)).toMatchObject({
    exit: 75,
    body: { error: { code: 'api-unreachable', retryable: true } },
  });
});

test('a direct registry search carries the API retry delay', async ({ signal }) => {
  const result = await callCloudApiTool(
    'skill_registry',
    { op: { kind: 'search', query: 'synthetic' } },
    signal,
    {
      resource: 'https://cloud.test/mcp',
      brainId: undefined,
      token: 'test',
      headers: {},
      fetch: async () =>
        Response.json(
          {
            defined: true,
            code: 'SERVICE_UNAVAILABLE',
            message: 'skills.sh search is unavailable.',
            data: {
              reason: 'registry_unreachable',
              type: 'urn:openknowledge:error:registry-unreachable',
            },
          },
          { status: 503, headers: { 'retry-after': '2' } },
        ),
      refused: () => expect.unreachable('Unexpected sign-in refusal'),
      unsent: () => undefined,
    },
  );
  expect(result.structuredContent).toMatchObject({
    error: {
      code: 'registry-unreachable',
      retryable: true,
      message: expect.stringContaining('2 seconds'),
    },
  });
});

async function directFailure(
  tool: 'skills' | 'skill_registry',
  op: Record<string, string>,
  response: Response,
  signal: AbortSignal,
) {
  const result = await callCloudApiTool(tool, { op }, signal, {
    resource: 'https://cloud.test/mcp',
    brainId: tool === 'skills' ? 'local' : undefined,
    token: 'test',
    headers: {},
    fetch: async () => response,
    refused: () => expect.unreachable('Unexpected sign-in refusal'),
    unsent: () => undefined,
  });
  return printed(result, tool);
}

test('direct registry search reports the remaining rate limit window', async ({ signal }) => {
  const response = Response.json(
    {
      defined: true,
      code: 'TOO_MANY_REQUESTS',
      message: 'Skill registry read limit reached. Retry shortly.',
      data: { type: 'urn:openknowledge:error:rate-limited' },
    },
    { status: 429, headers: { 'retry-after': '37' } },
  );
  const result = await directFailure(
    'skill_registry',
    { kind: 'search', query: 'synthetic' },
    response,
    signal,
  );
  expect(result).toMatchObject({
    exit: 75,
    body: {
      error: {
        code: 'rate-limited',
        data: { type: 'urn:openknowledge:error:rate-limited', retryAfterSeconds: 37 },
        retryable: true,
        message: expect.stringMatching(/\b37 seconds\b/),
      },
    },
  });
});

test.for([
  { header: '60', seconds: 60 },
  { header: 'later', seconds: undefined },
])('direct brain rate limit with Retry-After $header', async ({ header, seconds }, { signal }) => {
  const response = Response.json(
    { defined: false, code: 'TOO_MANY_REQUESTS', message: 'Too Many Requests' },
    { status: 429, headers: { 'retry-after': header } },
  );
  const result = await directFailure(
    'skills',
    { kind: 'get_upstream', name: 'sample' },
    response,
    signal,
  );
  expect(result.body.error).toMatchObject({ code: 'rate-limited', retryable: true });
  expect(result.body.error.data?.retryAfterSeconds).toBe(seconds);
});

test('direct skill reimport reports the wait while the brain is moving', async ({ signal }) => {
  const response = Response.json(
    {
      defined: true,
      code: 'BRAIN_BUSY',
      message: 'Brain Busy',
    },
    { status: 429, headers: { 'retry-after': '15' } },
  );
  const result = await directFailure(
    'skills',
    { kind: 'reimport', name: 'sample' },
    response,
    signal,
  );
  expect(result).toMatchObject({
    exit: 75,
    body: {
      error: {
        code: 'brain-busy',
        retryable: true,
        message: expect.stringMatching(/\b15 seconds\b/),
      },
    },
  });
  expect(result.body.error).not.toHaveProperty('data.retryAfterSeconds');
});

test.for([429, 502, 503])(
  'direct skill read reports the wait on a gateway %i',
  async (status, { signal }) => {
    const response = new Response('Service unavailable', {
      status,
      headers: { 'retry-after': '19' },
    });
    const result = await directFailure(
      'skills',
      { kind: 'get_upstream', name: 'sample' },
      response,
      signal,
    );
    expect(result).toMatchObject({
      exit: 75,
      body: {
        error: {
          code: 'api-unreachable',
          retryable: true,
          message: expect.stringMatching(/\b19 seconds\b/),
        },
      },
    });
  },
);

test('direct registry search reports the wait until an HTTP date', async ({
  signal,
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2025, 0, 1) });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const response = Response.json(
    {
      defined: false,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Service Unavailable',
      data: { type: 'urn:openknowledge:error:api-unavailable' },
    },
    { status: 503, headers: { 'retry-after': 'Wed, 01 Jan 2025 00:01:01 GMT' } },
  );
  const result = await directFailure(
    'skill_registry',
    { kind: 'search', query: 'synthetic' },
    response,
    signal,
  );
  expect(result).toMatchObject({
    exit: 75,
    body: {
      error: {
        code: 'api-unavailable',
        retryable: true,
        message: expect.stringMatching(/\b61 seconds\b/),
      },
    },
  });
});

test.for([
  { kind: 'a missing', headers: new Headers() },
  { kind: 'an invalid', headers: new Headers({ 'retry-after': '1e3' }) },
  { kind: 'a zero', headers: new Headers({ 'retry-after': '0' }) },
  { kind: 'an unsafe', headers: new Headers({ 'retry-after': '9007199254740992' }) },
])(
  'direct skill read gives no numeric wait for $kind Retry-After',
  async ({ headers }, { signal }) => {
    const response = new Response('Service unavailable', { status: 503, headers });
    const result = await directFailure(
      'skills',
      { kind: 'get_upstream', name: 'sample' },
      response,
      signal,
    );
    expect(result).toMatchObject({
      exit: 75,
      body: { error: { code: 'api-unreachable', retryable: true, message: expect.any(String) } },
    });
    expect(result.body.error.message).not.toMatch(/\d+ seconds?\b/);
  },
);

test('direct skill reimport still requires a read after a gateway failure with a wait', async ({
  signal,
}) => {
  const response = new Response('Service unavailable', {
    status: 503,
    headers: { 'retry-after': '19' },
  });
  const result = await directFailure(
    'skills',
    { kind: 'reimport', name: 'sample' },
    response,
    signal,
  );
  expect(result).toMatchObject({
    exit: 69,
    body: {
      error: {
        code: 'api-unreachable',
        retryable: false,
        message: expect.stringContaining('read the current state'),
      },
    },
  });
  expect(result.body.error.message).not.toMatch(/\d+ seconds?\b/);
});

test('direct skill read rounds up the remaining fraction of a second on a gateway date', async ({
  signal,
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2025, 0, 1, 0, 0, 0, 900) });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const result = await directFailure(
    'skills',
    { kind: 'get_upstream', name: 'sample' },
    new Response('Service unavailable', {
      status: 503,
      headers: { 'retry-after': 'Wed, 01 Jan 2025 00:00:01 GMT' },
    }),
    signal,
  );
  expect(result).toMatchObject({
    exit: 75,
    body: {
      error: {
        code: 'api-unreachable',
        retryable: true,
        message: expect.stringMatching(/\b1 second\b/),
      },
    },
  });
});
