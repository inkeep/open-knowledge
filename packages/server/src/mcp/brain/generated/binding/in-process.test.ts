import {
  classifyPublicApiError,
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
} from '@inkeep/openknowledge-core/public-api';
import { expect, test, vi } from 'vitest';
import { inProcessBinding } from './in-process.ts';

const page = { items: [], nextCursor: null };

function fakeHost() {
  const requests: Request[] = [];
  return {
    requests,
    host: async (request: Request) => {
      requests.push(request);
      return Response.json(page);
    },
  };
}

const signal = new AbortController().signal;

test('a brain rename served in process keeps the 30 second deadline', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const binding = inProcessBinding({
    served: new Set(['brains.update']),
    host: () => new Promise<Response>(() => {}),
  });
  const rejected = vi.fn();
  const result = binding
    .call({
      path: ['brains', 'update'],
      input: { brainId: 'local', name: 'Notes' },
      signal,
    })
    .catch(rejected);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ name: 'TimeoutError' }));
  await result;
});

test('a served procedure reaches the host and returns its answer', async () => {
  const { requests, host } = fakeHost();
  const binding = inProcessBinding({ host, served: new Set(['workspaces.list']) });
  await expect(
    binding.call({ path: ['workspaces', 'list'], input: { limit: 5 }, signal }),
  ).resolves.toEqual(page);
  expect(requests).toHaveLength(1);
  const url = new URL(requests[0]?.url ?? '');
  expect(url.origin).toBe('http://project.local');
  expect(url.pathname).toBe('/v1/workspaces');
  expect(url.searchParams.get('limit')).toBe('5');
  expect([...binding.served]).toEqual(['workspaces.list']);
});

test('a procedure the host does not serve is refused without reaching it', async () => {
  const { requests, host } = fakeHost();
  const binding = inProcessBinding({ host, served: new Set(['workspaces.list']) });
  const refused = binding.call({
    path: ['members', 'list'],
    input: { projectId: '11111111-1111-4111-8111-111111111111', limit: 5 },
    signal,
  });
  await expect(refused).rejects.toThrow('members.list is not served by this host.');
  const error = await refused.catch((caught: unknown) => caught);
  expect(classifyPublicApiError(error).code).toBe('NOT_FOUND');
  expect(requests).toHaveLength(0);
});

test('the caller agent identity reaches the host as identity headers', async () => {
  const { requests, host } = fakeHost();
  const binding = inProcessBinding({
    host,
    served: new Set(['workspaces.list']),
    identity: { connectionId: 'conn_1', agentName: 'Claude Code' },
  });
  await binding.call({ path: ['workspaces', 'list'], input: { limit: 5 }, signal });
  expect(requests[0]?.headers.get(SESSION_ID_HEADER)).toBe('conn_1');
  expect(requests[0]?.headers.get(SESSION_NAME_HEADER)).toBe('Claude Code');
});

test('header identity wins field by field over the session identity of the call', async () => {
  const { requests, host } = fakeHost();
  await inProcessBinding({
    host,
    served: new Set(['workspaces.list']),
    identity: { connectionId: 'conn_header' },
  }).call({
    path: ['workspaces', 'list'],
    input: { limit: 5 },
    identity: { connectionId: 'conn_session', agentName: 'session-client' },
    signal,
  });
  expect(requests[0]?.headers.get(SESSION_ID_HEADER)).toBe('conn_header');
  expect(requests[0]?.headers.get(SESSION_NAME_HEADER)).toBe('session-client');
});

test('no identity sends no identity headers', async () => {
  const { requests, host } = fakeHost();
  await inProcessBinding({ host, served: new Set(['workspaces.list']) }).call({
    path: ['workspaces', 'list'],
    input: { limit: 5 },
    signal,
  });
  expect(requests[0]?.headers.has(SESSION_ID_HEADER)).toBe(false);
  expect(requests[0]?.headers.has(SESSION_NAME_HEADER)).toBe(false);
});

async function sentHeaders(identity: { connectionId?: string; agentName?: string }) {
  const { requests, host } = fakeHost();
  await inProcessBinding({ host, served: new Set(['workspaces.list']), identity }).call({
    path: ['workspaces', 'list'],
    input: { limit: 5 },
    signal,
  });
  return {
    connectionId: requests[0]?.headers.get(SESSION_ID_HEADER) ?? null,
    agentName: requests[0]?.headers.get(SESSION_NAME_HEADER) ?? null,
  };
}

test('an agent name without a connection id is still sent', async () => {
  await expect(sentHeaders({ agentName: 'Claude Code' })).resolves.toEqual({
    connectionId: null,
    agentName: 'Claude Code',
  });
});

test('a connection id the host would refuse is left out and the agent name is still sent', async () => {
  await expect(sentHeaders({ connectionId: 'conn 1', agentName: 'Claude Code' })).resolves.toEqual({
    connectionId: null,
    agentName: 'Claude Code',
  });
  await expect(
    sentHeaders({ connectionId: 'c'.repeat(65), agentName: 'Claude Code' }),
  ).resolves.toEqual({ connectionId: null, agentName: 'Claude Code' });
});

test('an agent name that cannot be a header value is left out and the call still reaches the host', async () => {
  await expect(sentHeaders({ connectionId: 'conn_1', agentName: 'Claude 🚀' })).resolves.toEqual({
    connectionId: 'conn_1',
    agentName: null,
  });
});

test('the agent name is sent in the form the host normalizes it to', async () => {
  await expect(
    sentHeaders({ connectionId: 'conn_1', agentName: '  <Claude Code>  ' }),
  ).resolves.toEqual({ connectionId: 'conn_1', agentName: 'Claude Code' });
});
