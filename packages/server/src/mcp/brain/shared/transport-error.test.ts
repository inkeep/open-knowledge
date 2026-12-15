import { describe, expect, test, vi } from 'vitest';
import { createBrainMcpServicesHandler } from '../handler.ts';
import { MAX_MCP_REQUEST_BYTES } from './request-body.ts';
import {
  type McpAccessStop,
  mcpAccessStopped,
  mcpAccessStoppedEvent,
  mcpClientOutdated,
  mcpRequestTooLarge,
} from './transport-error.ts';

const toolCall = {
  jsonrpc: '2.0',
  id: 7,
  method: 'tools/call',
  params: { name: 'exec', arguments: { command: 'rm -rf notes' } },
};

function declaring(version: string | undefined, body: unknown = toolCall): Request {
  return new Request('https://cloud.invalid/mcp', {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      'content-type': 'application/json',
      ...(version === undefined ? {} : { 'openknowledge-cloud-app-version': version }),
    },
    body: JSON.stringify(body),
  });
}

describe('the per-call app version floor', () => {
  test('an app below the floor is refused with update and Cloud MCP advice', async () => {
    const response = mcpClientOutdated(declaring('0.83.1-cloud.1595'), toolCall, '0.85.0');
    expect(await response?.json()).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: {
        code: -32000,
        message:
          'This OpenKnowledge app (0.83.1-cloud.1595) is older than this Cloud brain supports (0.85.0 or newer), so nothing ran. Update the app (run `openknowledge update`, or download it from https://openknowledge.ai/download), or connect your agent to the OpenKnowledge Cloud MCP at https://cloud.invalid/mcp.',
        data: {
          code: 'client-outdated',
          retryable: false,
          appliedNothing: true,
          minAppVersion: '0.85.0',
          appVersion: '0.83.1-cloud.1595',
        },
      },
    });
  });

  test.each([
    ['a development build that sends no version', undefined],
    ['a release at the floor', '0.85.0'],
    ['a later prerelease line', '0.86.0-beta.3'],
    ['an unreadable version', 'latest'],
  ])('%s is admitted', (_label, version) => {
    expect(mcpClientOutdated(declaring(version), toolCall, '0.85.0')).toBeUndefined();
  });

  test('an app released before the openknowledge- header names is refused by the version it declares under the earlier name', async () => {
    const earlier = new Request('https://cloud.invalid/mcp', {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
        'x-ok-cloud-app-version': '0.83.1',
      },
      body: JSON.stringify(toolCall),
    });
    expect(await mcpClientOutdated(earlier, toolCall, '0.85.0')?.json()).toMatchObject({
      error: { data: { code: 'client-outdated', minAppVersion: '0.85.0', appVersion: '0.83.1' } },
    });
  });

  test('no app is refused while the Cloud has no floor', async () => {
    expect(mcpClientOutdated(declaring('0.1.0'), toolCall, null)).toBeUndefined();
    const handle = createBrainMcpServicesHandler(
      { exec: {} as never },
      {
        version: '0.0.0',
        versionFloor: null,
      },
    );
    const response = await handle(declaring('0.1.0'), {
      principal: { id: 'principal-outdated' } as never,
    });
    expect(JSON.stringify(await response.json())).not.toContain('client-outdated');
  });

  test('a handler refuses below its own floor and a floorless handler answers the same call', async () => {
    const principal = { principal: { id: 'principal-outdated' } as never };
    const cloud = createBrainMcpServicesHandler(
      { exec: {} as never },
      {
        version: '0.0.0',
        versionFloor: '0.85.0',
      },
    );
    const local = createBrainMcpServicesHandler(
      { exec: {} as never },
      {
        version: '0.0.0',
        versionFloor: null,
      },
    );
    const refused = await (await cloud(declaring('0.1.0'), principal)).json();
    expect(refused).toMatchObject({ id: 7, error: { data: { code: 'client-outdated' } } });
    const accepted = declaring('0.1.0');
    accepted.headers.set('accept', 'application/json, text/event-stream');
    const answered = await (await local(accepted, principal)).text();
    expect(answered).toContain('"id":7');
    expect(answered).not.toContain('client-outdated');
  });

  test('the brain MCP refuses an app below the floor the deploy configured', async () => {
    vi.stubEnv('OK_MIN_APP_VERSION', '0.85.0');
    try {
      const handle = createBrainMcpServicesHandler(
        { exec: {} as never },
        {
          version: '0.0.0',
        },
      );
      const response = await handle(declaring('0.83.1'), {
        principal: { id: 'principal-outdated' } as never,
      });
      expect(await response.json()).toMatchObject({
        id: 7,
        error: { data: { code: 'client-outdated', minAppVersion: '0.85.0', appVersion: '0.83.1' } },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('a request other than a tool call is never refused', () => {
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    expect(mcpClientOutdated(declaring('0.1.0', list), list, '0.85.0')).toBeUndefined();
  });
});

test('the refusal is one 413 that names the limit', async () => {
  const response = mcpRequestTooLarge();
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({
    error: {
      data: { code: 'request-too-large' },
      message: expect.stringContaining(String(MAX_MCP_REQUEST_BYTES)),
    },
  });
});

const MAY_HAVE_RUN =
  'The tool may already have run, so read the current state before trying again.';

test.each([
  [{ outcome: 'unavailable', status: 503 }, 503, 'identity-unavailable'],
  [{ outcome: 'unavailable', status: 504 }, 504, 'identity-unavailable'],
  [{ outcome: 'lost', loss: 'access' }, 403, 'brain-access-denied'],
  [{ outcome: 'lost', loss: 'credential' }, 403, 'identity-refused'],
] satisfies [McpAccessStop, number, string][])(
  'an access stop after the call ran (%o) answers %i, says the tool may have run and invites no blind retry',
  async (stop, status, code) => {
    const response = mcpAccessStopped(stop, 'call-9');
    expect(response.status).toBe(status);
    expect(response.headers.get('retry-after')).toBeNull();
    const body = await response.json();
    expect(body).toMatchObject({
      jsonrpc: '2.0',
      id: 'call-9',
      error: { code: -32000, data: { code, retryable: false, status, appliedNothing: false } },
    });
    expect(body.error.message.endsWith(`. ${MAY_HAVE_RUN}`)).toBe(true);
    expect(body.error.message).not.toMatch(/Retry shortly|Brain access denied|Credential required/);
    const frame = mcpAccessStoppedEvent(stop, 'call-9');
    expect(frame.startsWith('event: message\ndata: ')).toBe(true);
    expect(JSON.parse(frame.slice('event: message\ndata: '.length))).toEqual(body);
  },
);

test.each([
  ['an object id', { id: 1 }],
  ['a boolean id', true],
  ['no id', undefined],
])('the outdated-client refusal answers a null id for %s', async (_label, id) => {
  const response = mcpClientOutdated(declaring('0.83.1'), { ...toolCall, id }, '0.85.0');
  expect(await response?.json()).toMatchObject({ id: null });
});
