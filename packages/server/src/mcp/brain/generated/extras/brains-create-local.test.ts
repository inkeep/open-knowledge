import type {
  CreateLocalBrainReply,
  CreateLocalBrainRequest,
} from '@inkeep/openknowledge-core/server';
import { afterEach, expect, test } from 'vitest';
import { connectFetchMcpClient } from '../../../client.test-helper.ts';
import { dispatchFederatedTool } from '../../federated/dispatch.ts';
import { createFederatedMcpFetch } from '../../federated/http.ts';
import type {
  FederatedApiCall,
  FederatedBrains,
  FederatedServeOptions,
} from '../../federated/types.ts';
import { isAccountApiTool, isCloudApiCall, isServableLocalOnlyCall } from '../definitions.ts';
import { cloudMcpTool, requiredGeneratedTool } from '../tools/assemble.ts';
import { apiOperationsOf } from '../tools/operations.ts';

const connections: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

const research = {
  id: '22222222-2222-4222-8222-222222222222',
  name: 'Research notes',
  alias: 'Research',
  qualifiedName: 'projects/Research',
  folder: '/Users/ana/Documents/OpenKnowledge/Research',
};

function host(answer: (request: CreateLocalBrainRequest) => CreateLocalBrainReply) {
  const asked: CreateLocalBrainRequest[] = [];
  const api: FederatedApiCall[] = [];
  const projects: FederatedBrains = {
    list: async () => [],
    call: async () => {
      throw new Error('Brain tools are not called here');
    },
    callApi: async (call) => {
      api.push(call);
      return { brainId: research.id, operationId: 'op_1', status: 'pending' };
    },
    createLocalBrain: async (request) => {
      asked.push(request);
      return answer(request);
    },
  };
  return { projects, asked, api };
}

async function connect(projects: FederatedBrains, options: FederatedServeOptions = {}) {
  const serve = createFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient('https://brains.invalid/mcp', async (url, init) => {
    const request = new Request(String(url), init as RequestInit);
    return serve(request, await request.clone().json(), projects, options);
  });
  connections.push({ close: () => client.close() });
  return {
    client,
    brains: async (op: Record<string, unknown>) => {
      const result = await client.callTool({ name: 'brains', arguments: { op } });
      return { isError: result.isError === true, answer: result.structuredContent };
    },
  };
}

test('create_local makes a new folder brain, answers a rerun with the same brain, and imports an existing folder', async () => {
  const seen = new Set<string>();
  const local = host((request) => {
    if (seen.has(request.folder)) return { kind: 'already-a-brain', brain: research };
    seen.add(request.folder);
    return { kind: 'created', brain: { ...research, folder: request.folder } };
  });
  const { brains } = await connect(local.projects);

  expect(
    await brains({
      kind: 'create_local',
      source: 'new',
      folder: research.folder,
      name: 'Research notes',
    }),
  ).toEqual({
    isError: false,
    answer: { result: 'created', folder: research.folder, brain: research },
  });
  expect(await brains({ kind: 'create_local', source: 'new', folder: research.folder })).toEqual({
    isError: false,
    answer: { result: 'already-a-brain', folder: research.folder, brain: research },
  });
  expect(await brains({ kind: 'create_local', source: 'existing', folder: 'notes' })).toMatchObject(
    { isError: false, answer: { result: 'created', folder: 'notes' } },
  );
  expect(local.asked).toEqual([
    { source: 'new', folder: research.folder, name: 'Research notes' },
    { source: 'new', folder: research.folder },
    { source: 'existing', folder: 'notes' },
  ]);
  expect(local.api).toEqual([]);
});

test('a rerun that asked for a different name answers the brain with a message that its name was not changed', async () => {
  const message = 'Its name was not changed to Other. Use brains update to change it.';
  const { brains } = await connect(
    host(() => ({ kind: 'already-a-brain', brain: research, message })).projects,
  );
  expect(
    await brains({
      kind: 'create_local',
      source: 'existing',
      folder: research.folder,
      name: 'Other',
    }),
  ).toEqual({
    isError: false,
    answer: { result: 'already-a-brain', folder: research.folder, brain: research, message },
  });
});

test('create_local still opening answers opening, and a refusal is a tool error with its reason as the code', async () => {
  const replies: CreateLocalBrainReply[] = [
    { kind: 'opening', folder: research.folder, message: 'The brain is still opening.' },
    {
      kind: 'refused',
      reason: 'folder-not-empty',
      message: 'The folder already has files. Use source existing to import it.',
    },
    {
      kind: 'refused',
      reason: 'folder-check-unavailable',
      message: 'The check did not finish. Retry.',
    },
  ];
  const { brains } = await connect(
    host(() => {
      const next = replies.shift();
      if (next === undefined) throw new Error('No reply is left');
      return next;
    }).projects,
  );
  const op = { kind: 'create_local', source: 'new', folder: research.folder };

  expect(await brains(op)).toEqual({
    isError: false,
    answer: { result: 'opening', folder: research.folder, message: 'The brain is still opening.' },
  });
  expect(await brains(op)).toEqual({
    isError: true,
    answer: {
      error: {
        code: 'folder-not-empty',
        message: 'The folder already has files. Use source existing to import it.',
        retryable: false,
      },
    },
  });
  expect(await brains(op)).toMatchObject({
    isError: true,
    answer: { error: { code: 'folder-check-unavailable', retryable: true } },
  });
});

test.each([
  ['a start that may still finish', 'start-timeout', 'brain-busy', true],
  ['a crash loop that clears after its wait', 'crash-loop', 'brain-busy', true],
  ['a brain open in another app', 'project-open-elsewhere', 'brain-open-failed', false],
  ['a converted brain', 'project-converted', 'brain-open-failed', false],
] as const)('%s answers %s as %s', async (_what, failure, code, retryable) => {
  const { brains } = await connect(
    host(() => ({ kind: 'refused', reason: 'open-failed', message: 'It did not open.', failure }))
      .projects,
  );
  expect(await brains({ kind: 'create_local', source: 'new', folder: research.folder })).toEqual({
    isError: true,
    answer: { error: { code, message: 'It did not open.', retryable } },
  });
});

test('a background process that fails while making the brain answers a coded error, not a bare message', async () => {
  const { brains } = await connect(
    host(() => {
      throw new Error('supervisor gone');
    }).projects,
  );
  const answer = await brains({ kind: 'create_local', source: 'new', folder: research.folder });
  expect(answer).toMatchObject({
    isError: true,
    answer: { error: { code: 'brain-unavailable', retryable: false } },
  });
});

test('a background process that fails after the client cancelled still answers its own failure, not a cancellation', async () => {
  const cancelled = new AbortController();
  const local = host(() => {
    cancelled.abort('client cancelled');
    throw new Error('supervisor gone');
  });
  const result = await dispatchFederatedTool(local.projects, {
    tool: 'brains',
    arguments: { op: { kind: 'create_local', source: 'new', folder: research.folder } },
    client: undefined,
    signal: cancelled.signal,
  });
  expect(cancelled.signal.aborted).toBe(true);
  expect(local.asked).toHaveLength(1);
  expect(result.structuredContent).toMatchObject({
    error: { code: 'brain-unavailable', retryable: false },
  });
});

test('on a connection that relays to the background process, create_local goes through the relay', async () => {
  const local = host(() => ({ kind: 'created', brain: research }));
  const relayed: string[] = [];
  const { brains } = await connect(local.projects, {
    relay: {
      call: async (call) => {
        relayed.push(call.tool);
        return {
          content: [{ type: 'text', text: 'relayed' }],
          structuredContent: { result: 'created', folder: research.folder, brain: research },
        };
      },
    },
  });
  expect(await brains({ kind: 'create_local', source: 'new', folder: research.folder })).toEqual({
    isError: false,
    answer: { result: 'created', folder: research.folder, brain: research },
  });
  expect(relayed).toEqual(['brains']);
  expect(local.asked).toEqual([]);
});

test('create_local without a folder, or with Cloud fields, is refused before the host is asked', async () => {
  const local = host(() => ({ kind: 'created', brain: research }));
  const { brains } = await connect(local.projects);

  expect((await brains({ kind: 'create_local', source: 'new' })).isError).toBe(true);
  expect(
    (
      await brains({
        kind: 'create_local',
        source: 'new',
        folder: research.folder,
        workspaceId: 'acme',
      })
    ).isError,
  ).toBe(true);
  expect(local.asked).toEqual([]);
});

test('a connection that does not reach the background process says so and points at the CLI without --port', async () => {
  const { createLocalBrain: _absent, ...direct } = host(() => ({
    kind: 'created',
    brain: research,
  })).projects;
  const { brains } = await connect(direct);

  const refused = await brains({ kind: 'create_local', source: 'new', folder: research.folder });
  expect(refused).toMatchObject({
    isError: true,
    answer: {
      error: {
        code: 'gateway-unavailable',
        retryable: false,
        message:
          'This connection does not reach the background process, which makes local brains, so nothing ran. Use the `mcp` command of the OpenKnowledge CLI without `--port`, or the CLI itself, on the computer that holds the folder.',
      },
    },
  });
});

test('create keeps the generated Cloud operation: its schema, and a call returning the operation to poll', async () => {
  const generated = apiOperationsOf('brains').find(({ op }) => op === 'create');
  const brains = requiredGeneratedTool('brains');
  expect(brains.ops.find(({ op }) => op === 'create')).toBe(generated);
  expect(brains.extras.map(({ op }) => op)).toEqual([
    'list',
    'create_local',
    'delete',
    'create_from_folder',
    'bind_folder',
    'sync_folder',
  ]);

  const local = host(() => ({ kind: 'created', brain: research }));
  const { brains: call } = await connect(local.projects);
  const cloud = { workspaceId: 'acme', name: 'Research', alias: 'research', idempotencyKey: 'k1' };
  expect(await call({ kind: 'create', ...cloud })).toEqual({
    isError: false,
    answer: { brainId: research.id, operationId: 'op_1', status: 'pending' },
  });
  expect(local.api).toEqual([
    {
      path: generated?.path,
      input: generated?.apiInput(cloud),
      identity: { mcpClient: { name: 'fetch-test-client', version: '0.0.0' } },
      signal: expect.any(AbortSignal),
    },
  ]);
  expect((await call({ kind: 'create', name: 'Research' })).isError).toBe(true);
  expect(local.asked).toEqual([]);
});

test('the hosted Cloud MCP does not list create_local, and answers a call to it as an unknown op', async () => {
  const { createLocalBrain: _absent, ...cloud } = host(() => ({
    kind: 'created',
    brain: research,
  })).projects;
  const { client, brains } = await connect(cloud, { cloudHosted: true });

  const listed = (await client.listTools()).tools.find(({ name }) => name === 'brains');
  expect(JSON.stringify(listed)).not.toContain('create_local');
  expect(JSON.stringify(listed)).toContain('"create"');
  expect(cloudMcpTool('brains').extras.map(({ op }) => op)).toEqual(['list', 'delete']);

  const refused = await brains({ kind: 'create_local', source: 'existing', folder: '/tmp/x' });
  expect(refused.isError).toBe(true);
  expect(JSON.stringify(refused)).not.toContain('"result"');
});

test('a Cloud create is a Cloud account API call, and only a well-formed create_local is a servable local-only call', () => {
  const cloud = { op: { kind: 'create', workspaceId: 'acme', name: 'Wine', alias: 'wine' } };
  const local = { op: { kind: 'create_local', source: 'new', folder: '/tmp/wine' } };
  const noFolder = { op: { kind: 'create_local', source: 'new' } };
  expect([
    isCloudApiCall('brains', cloud),
    isAccountApiTool('brains', cloud),
    isServableLocalOnlyCall('brains', cloud),
  ]).toEqual([true, true, false]);
  expect([
    isCloudApiCall('brains', local),
    isAccountApiTool('brains', local),
    isServableLocalOnlyCall('brains', local),
  ]).toEqual([false, false, true]);
  expect(isServableLocalOnlyCall('brains', noFolder)).toBe(false);
  expect(isServableLocalOnlyCall('brains')).toBe(false);
});
