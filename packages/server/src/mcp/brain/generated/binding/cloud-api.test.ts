import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import {
  brainCapabilities,
  brainMemberCapabilities,
} from '@inkeep/openknowledge-core/public-api/capabilities';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { ORPCError } from '@orpc/server';
import { afterEach, describe, expect, test } from 'vitest';
import { z } from 'zod';
import { connectFetchMcpClient, connectInMemoryMcpClient } from '../../../client.test-helper.ts';
import { brainsTool } from '../../definitions/brains.ts';
import { brainToolDefinitions } from '../../definitions.ts';
import { createFederatedMcpFetch } from '../../federated/http.ts';
import type {
  FederatedApiCall,
  FederatedBrains,
  FederatedRelayCall,
  FederatedServeOptions,
  ForwardedToolCall,
} from '../../federated/types.ts';
import { isAccountApiTool } from '../definitions.ts';
import { assembleApiTool } from '../tools/assemble.ts';
import { apiOperation, apiOperationsOf, generatedToolOf } from '../tools/operations.ts';
import { TOOL_TABLE } from '../tools/registry.ts';
import { registerFederatedApiTools } from './cloud-api.ts';

const connections: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

const projects: FederatedBrains = {
  list: async () => [],
  call: async () => {
    throw new Error('Brain tools are not called here');
  },
  callApi: async () => ({}),
};

const wine = { id: '11111111-1111-4111-8111-111111111111', scope: 'acme', name: 'wine' };

const brainHosted = new Set(brainToolDefinitions().map((tool) => tool.name));

const effects = new Map<string, string[]>();
for (const entry of listPublicApiProcedures(publicApiContract)) {
  const tool = generatedToolOf(entry.route.operationId);
  if (tool === undefined || brainHosted.has(tool)) continue;
  effects.set(tool, [...(effects.get(tool) ?? []), entry.meta.effect]);
}

async function publishedApiTools() {
  const connection = await connectInMemoryMcpClient((server) =>
    registerFederatedApiTools(server, projects, new AbortController().signal),
  );
  connections.push(connection);
  return (await connection.client.listTools()).tools;
}

type Branch = { properties?: Record<string, { const?: unknown }>; description?: string };

function branch(
  tool: { inputSchema: { properties?: Record<string, unknown> } } | undefined,
  kind: string,
): Branch | undefined {
  const op = tool?.inputSchema.properties?.op as { oneOf?: Branch[] } | undefined;
  return op?.oneOf?.find((entry) => entry.properties?.kind?.const === kind);
}

function decodedText(result: CallToolResult): unknown {
  expect(result.content).toHaveLength(1);
  const [block] = result.content;
  if (block?.type !== 'text') throw new Error('Expected one text block');
  return JSON.parse(block.text);
}

function answering(answer: (call: FederatedApiCall) => unknown) {
  const calls: FederatedApiCall[] = [];
  return {
    calls,
    projects: {
      list: async () => [wine],
      call: async () => {
        throw new Error('Brain tools are not called here');
      },
      callApi: async (call: FederatedApiCall) => {
        calls.push(call);
        return answer(call);
      },
    } satisfies FederatedBrains,
  };
}

async function connect(
  hosted: FederatedBrains,
  era: 'legacy' | 'modern' = 'modern',
  options: FederatedServeOptions = {},
) {
  const serve = createFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://api-tools.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), hosted, options);
    },
    { era },
  );
  connections.push({ close: () => client.close() });
  return client;
}

const workspaces = {
  items: [{ id: 'ws_1', name: 'Acme', alias: 'acme', role: 'owner' }],
  nextCursor: null,
};

const TRANSFER = {
  kind: 'transfer',
  targetWorkspaceId: 'wsp_01jcx3r7m8e9fq2v5w6yz0abcd',
  audience: 'team',
  preview: 'preview-token',
};

test('upload creation advertises an optional warnings list on every answer', () => {
  const create = apiOperationsOf('upload').find((operation) => operation.op === 'create');
  const branches = create?.output.oneOf ?? [];
  expect(branches.length).toBeGreaterThan(1);
  for (const branch of branches) {
    expect(branch.properties).toHaveProperty('warnings');
    expect(branch.required ?? []).not.toContain('warnings');
  }
});

describe('federated API tools', () => {
  test('group the account and brain operations into brains, members and invitations, each op its own branch', async () => {
    expect((await publishedApiTools()).map((tool) => tool.name).sort()).toEqual([
      'account',
      'bug_report',
      'invitations',
      'members',
      'publish',
      'share',
      'shared_with_me',
      'skill_registry',
      'workspaces',
    ]);
    const tools = (await (await connect(projects)).listTools()).tools;
    const kinds = (name: string) =>
      (
        (tools.find((tool) => tool.name === name)?.inputSchema.properties?.op as {
          oneOf: Branch[];
        }) ?? { oneOf: [] }
      ).oneOf
        .map((entry) => entry.properties?.kind?.const)
        .sort();
    expect(kinds('brains')).toEqual([
      'bind_folder',
      'create',
      'create_from_folder',
      'create_local',
      'delete',
      'get',
      'leave',
      'list',
      'preview_transfer',
      'sync_folder',
      'transfer',
      'update',
    ]);
    expect(kinds('members')).toEqual([
      'add',
      'get',
      'get_workspace',
      'list',
      'list_workspace',
      'remove',
      'update',
    ]);
    expect(kinds('share')).toEqual(['add', 'get', 'list', 'lookup_document', 'remove', 'update']);
    expect(kinds('invitations')).toEqual([
      'accept_my',
      'create',
      'decline_my',
      'delete',
      'get',
      'get_my',
      'list',
      'list_my',
      'resend',
      'update',
    ]);
    expect(kinds('shared_with_me')).toEqual([
      'find_replace_content',
      'get',
      'get_content',
      'list_headings',
      'list_my_shared',
      'lookup',
      'lookup_content',
      'undo',
      'write_content',
    ]);
    expect(kinds('skill_registry')).toEqual(['discover', 'get', 'list', 'search']);
    expect(kinds('workspaces')).toEqual([
      'get',
      'get_plan',
      'get_trial_offer',
      'join',
      'leave',
      'list',
      'list_my_joinable',
      'list_plans',
      'list_trial_offers',
      'update',
    ]);
    expect(kinds('account')).toEqual([
      'create_my_theme',
      'delete_my_theme',
      'get_my',
      'get_my_settings',
      'get_my_theme',
      'list_my_themes',
      'replace_my_theme',
      'update_my',
      'update_my_settings',
    ]);
  });

  test('skill updates require an edit and reject invalid property values', async () => {
    const tools = (await (await connect(projects)).listTools()).tools;
    const skills = tools.find((tool) => tool.name === 'skills');
    expect(branch(skills, 'update')).toMatchObject({
      anyOf: [{ required: ['frontmatter'] }, { required: ['body'] }, { required: ['listChanges'] }],
    });
    const update = apiOperationsOf('skills').find((operation) => operation.op === 'update')?.branch;
    const op = { kind: 'update', name: 'writer' };
    expect(update?.safeParse(op).success).toBe(false);
    expect(update?.safeParse({ ...op, frontmatter: { license: null } }).success).toBe(false);
    const listChanges = { tags: { add: ['new'] } };
    expect(update?.safeParse({ ...op, body: '', listChanges }).success).toBe(true);
    expect(update?.safeParse({ ...op, frontmatter: { tags: [] }, listChanges }).success).toBe(
      false,
    );
  });

  test('publish the current brain-member contract', async () => {
    const tools = await publishedApiTools();
    const members = tools.find((tool) => tool.name === 'members');
    expect(members?.description).not.toContain('feature_not_active');
    expect(branch(members, 'list')?.description).toContain('a conflict means the list changed');
  });

  test('publish a tool as destructive when any of its operations changes existing state, as MCP defines the hint', async () => {
    const tools = await publishedApiTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...effects.keys()].sort());
    for (const tool of tools)
      expect(tool.annotations?.destructiveHint, tool.name).toBe(
        (effects.get(tool.name) ?? []).some((effect) =>
          ['update', 'delete', 'action'].includes(effect),
        ),
      );
    expect(brainsTool.config.annotations.destructiveHint).toBe(true);
  });

  test('publish each operation output, open to fields a newer API adds, so that answer still reaches the agent', async () => {
    const tools = await publishedApiTools();
    for (const tool of tools) {
      const output = tool.outputSchema as { anyOf?: unknown[] } | undefined;
      const op = tool.inputSchema.properties?.op as { oneOf?: unknown[] } | undefined;
      expect(output?.anyOf?.length, tool.name).toBe((op?.oneOf?.length ?? 1) + 1);
      expect(JSON.stringify(output), tool.name).not.toContain('"additionalProperties":false');
    }
    const newer = { ...workspaces, items: [{ ...workspaces.items[0], plan: 'team' }] };
    const client = await connect(answering(() => newer).projects, 'legacy');
    const result = await client.callTool({
      name: 'workspaces',
      arguments: { op: { kind: 'list' } },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(newer);
  });

  test('call a workspace operation with its own arguments and refuse a brain it does not take', async () => {
    const member = {
      user: { id: 'usr_7km2xp9qa4ls', name: 'Ada', email: 'ada@example.com', image: null },
      role: 'member',
      status: 'active',
      removedAt: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: null,
      capabilities: {
        changeRole: { allowed: true, reasons: [], assignableRoles: ['admin'] },
        remove: { allowed: true, reasons: [] },
      },
    };
    const page = { items: [member], nextCursor: null };
    const hosted = answering(({ path }) => (path.at(-1) === 'get' ? member : page));
    const client = await connect(hosted.projects);

    const listed = await client.callTool({
      name: 'members',
      arguments: { op: { kind: 'list_workspace', workspaceId: 'acme' } },
    });
    expect(listed.structuredContent).toEqual(page);
    const found = await client.callTool({
      name: 'members',
      arguments: { op: { kind: 'get_workspace', workspaceId: 'acme', userId: member.user.id } },
    });
    expect(found.structuredContent).toEqual(member);
    const withBrain = await client.callTool({
      name: 'brains',
      arguments: {
        brain: 'acme/wine',
        op: { kind: 'create', workspaceId: 'acme', name: 'Wine', alias: 'wine' },
      },
    });
    const invitationWithBrain = await client.callTool({
      name: 'invitations',
      arguments: {
        brain: 'acme/wine',
        op: { kind: 'get', workspaceId: 'acme', invitationId: 'inv_1' },
      },
    });
    const withEarlierName = await client.callTool({
      name: 'brains',
      arguments: {
        project: 'acme/wine',
        op: { kind: 'create', workspaceId: 'acme', name: 'Wine', alias: 'wine' },
      },
    });

    expect(hosted.calls.map(({ path, input }) => ({ path, input }))).toEqual([
      {
        path: ['workspaces', 'members', 'list'],
        input: { workspaceId: 'acme', limit: 50, status: 'active', includeTotalCount: false },
      },
      {
        path: ['workspaces', 'members', 'get'],
        input: { workspaceId: 'acme', userId: member.user.id },
      },
    ]);
    expect(withBrain.isError).toBe(true);
    expect(invitationWithBrain.isError).toBe(true);
    expect(withEarlierName.isError).toBe(true);
    const refusalOf = (result: { structuredContent?: unknown }) =>
      (result.structuredContent as { error: { message: string } }).error.message;
    expect(refusalOf(withBrain)).toContain('remove `brain`');
    expect(JSON.stringify(withEarlierName.content)).toContain(
      '`brains` does not take `project`, the earlier name of `brain`.',
    );
  });

  test.each([
    { label: 'the hosted Cloud MCP', options: { cloudHosted: true } as const },
    { label: 'a local connection', options: {} },
  ])(
    'on $label, an account settings operation reaches the account API with no brain',
    async ({ options }) => {
      const hosted = answering(() => ({ revision: '1', settings: {} }));
      const client = await connect(hosted.projects, 'modern', options);

      const result = await client.callTool({
        name: 'account',
        arguments: { op: { kind: 'get_my_settings' } },
      });

      expect(result.isError).toBeFalsy();
      expect(hosted.calls.map(({ path }) => path)).toEqual([['me', 'settings', 'get']]);
    },
  );

  test('on the hosted Cloud MCP, brains list with a workspaceId pages that workspace through the Cloud API', async () => {
    const row = {
      id: wine.id,
      kind: 'cloud',
      workspaceId: 'acme',
      name: 'Wine',
      alias: 'wine',
      description: '',
      audience: 'team',
      status: 'ready',
      origin: 'https://app.openknowledge.com',
      url: 'https://app.openknowledge.com/acme/wine',
      collabUrl: 'wss://app.openknowledge.com/brains/wine/collab',
      ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
      lastOpenedAt: null,
      createdAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-10-02T10:30:00.000Z',
      owners: [],
    };
    const page = { items: [row], nextCursor: null };
    const hosted = answering(() => page);
    const client = await connect(hosted.projects, 'modern', { cloudHosted: true });

    const listed = await client.callTool({
      name: 'brains',
      arguments: { op: { kind: 'list', workspaceId: 'acme', includeUsage: true } },
    });
    const unscoped = await client.callTool({
      name: 'brains',
      arguments: { op: { kind: 'list', includeUsage: true } },
    });
    const unscopedPage = await client.callTool({
      name: 'brains',
      arguments: { op: { kind: 'list', limit: 5, includeTotalCount: true } },
    });
    const everyBrain = await client.callTool({ name: 'brains', arguments: {} });

    expect(listed.isError).toBeFalsy();
    expect(listed.structuredContent).toEqual(page);
    expect(hosted.calls.map(({ path, input }) => ({ path, input }))).toEqual([
      {
        path: ['brains', 'list'],
        input: { workspaceId: 'acme', includeUsage: true },
      },
    ]);
    expect(unscoped.structuredContent).toMatchObject({
      error: { code: 'invalid-request', message: expect.stringContaining('`workspaceId`') },
    });
    expect(unscopedPage.structuredContent).toMatchObject({
      error: {
        code: 'invalid-request',
        message: expect.stringContaining('`limit`, `includeTotalCount`'),
      },
    });
    expect(everyBrain.structuredContent).toMatchObject({
      brains: [{ name: 'wine', qualifiedName: 'acme/wine' }],
    });
  });

  test('a local connection lists its brains without offering or taking the Cloud workspace fields', async () => {
    const { callApi: _hosted, ...local } = answering(() => workspaces).projects;
    const client = await connect(local, 'modern');

    const listed = (await client.listTools()).tools.find((tool) => tool.name === 'brains');
    const refused = await client.callTool({
      name: 'brains',
      arguments: { op: { kind: 'list', workspaceId: 'acme' } },
    });
    const everyBrain = await client.callTool({
      name: 'brains',
      arguments: { op: { kind: 'list' } },
    });

    expect(Object.keys(branch(listed, 'list')?.properties ?? {})).toEqual(['kind']);
    expect(branch(listed, 'list')?.description).not.toContain('workspaceId');
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain('workspaceId');
    expect(everyBrain.structuredContent).toMatchObject({
      brains: [{ name: 'wine', qualifiedName: 'acme/wine' }],
    });
  });

  test('send a brain operation the resolved brain ID', async () => {
    const hosted = answering(() => ({
      brainId: wine.id,
      workspaceId: 'ws_1',
      name: 'Wine',
      alias: 'wine',
    }));
    const client = await connect(hosted.projects);

    const result = await client.callTool({
      name: 'brains',
      arguments: { brain: 'acme/wine', op: { kind: 'update', name: 'Wine' } },
    });

    expect(hosted.calls.map(({ input }) => input)).toEqual([{ name: 'Wine', brainId: wine.id }]);
    const renamed = { brainId: wine.id, workspaceId: 'ws_1', name: 'Wine', alias: 'wine' };
    expect(result.structuredContent).toEqual({ ...renamed, id: wine.id });
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify({ ...renamed, id: wine.id }) },
    ]);
  });

  test.each(['share', 'publish'])('%s looks a document ID up by its full path', async (name) => {
    const metadata = {
      kind: 'document',
      id: 'doc_01jcx3r7m8e9fq2v5w6yz0abcd',
      brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0brn1',
      path: 'notes/plan.md',
      title: 'Plan',
      documentType: 'markdown',
      size: 12,
      version: 'e1.1',
      executable: false,
      createdAt: '2026-11-06T00:00:00.000Z',
      updatedAt: '2026-11-06T00:00:00.000Z',
    };
    const hosted = answering(() => metadata);
    const client = await connect(hosted.projects);

    const result = await client.callTool({
      name,
      arguments: {
        brain: 'acme/wine',
        op: { kind: 'lookup_document', path: 'notes/plan.md' },
      },
    });

    expect(hosted.calls.map(({ path, input }) => ({ path, input }))).toEqual([
      {
        path: ['brains', 'documents', 'lookup'],
        input: { brainId: wine.id, path: 'notes/plan.md' },
      },
    ]);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(metadata);
  });

  test('let an agent undo a member change, sending params, query and body where the API reads them', async () => {
    const userId = 'user_2';
    const member = {
      user: { id: userId, name: 'Member', email: 'member@example.test', image: null },
      role: 'editor',
      etag: '"role-4"',
      accessFrom: 'brain',
      createdAt: null,
      updatedAt: null,
      ...brainMemberCapabilities({
        callerRole: 'owner',
        roster: [{ userId, role: 'editor' }],
        member: { userId, role: 'editor' },
      }),
    };
    const hosted = answering(() => member);
    const client = await connect(hosted.projects);

    const tools = await client.listTools();
    const members = tools.tools.find((tool) => tool.name === 'members');
    expect(Object.keys(branch(members, 'remove')?.properties ?? {}).sort()).toEqual([
      'ifMatch',
      'kind',
      'userId',
    ]);
    const removed = await client.callTool({
      name: 'members',
      arguments: { brain: 'acme/wine', op: { kind: 'remove', userId, ifMatch: '"role-3"' } },
    });
    const updated = await client.callTool({
      name: 'members',
      arguments: {
        brain: 'acme/wine',
        op: { kind: 'update', userId, role: 'editor', ifMatch: '"role-3"' },
      },
    });

    expect(removed.structuredContent).toEqual(member);
    expect(updated.structuredContent).toEqual(member);
    expect(hosted.calls.map(({ path, input }) => ({ path, input }))).toEqual([
      {
        path: ['brains', 'members', 'remove'],
        input: { params: { brainId: wine.id, userId }, query: { ifMatch: '"role-3"' } },
      },
      {
        path: ['brains', 'members', 'update'],
        input: {
          params: { brainId: wine.id, userId },
          query: {},
          body: { role: 'editor', ifMatch: '"role-3"' },
        },
      },
    ]);
  });

  test('fix the API invitation kind without replacing the MCP create discriminator', () => {
    const entry = listPublicApiProcedures(publicApiContract).find(
      (operation) => operation.route.operationId === 'workspaces_invitations_create',
    );
    expect(entry).toBeDefined();
    if (entry === undefined) return;
    const operation = apiOperation(entry, 'create');
    expect(
      operation.branch.safeParse({ kind: 'create', workspaceId: 'acme', email: 'ana@example.com' })
        .success,
    ).toBe(true);
    expect(
      operation.branch.safeParse({ kind: 'file', workspaceId: 'acme', email: 'ana@example.com' })
        .success,
    ).toBe(false);
    expect(
      operation.apiInput({ kind: 'create', workspaceId: 'acme', email: 'ana@example.com' }),
    ).toEqual({
      kind: 'workspace',
      workspaceId: 'acme',
      email: 'ana@example.com',
    });
    expect(() =>
      apiOperation(
        {
          ...entry,
          meta: {
            ...entry.meta,
            mcp: {},
          },
        },
        'create',
      ),
    ).toThrow('selected by fixed fields');
    const list = listPublicApiProcedures(publicApiContract).find(
      (operation) => operation.route.operationId === 'workspaces_invitations_list',
    );
    expect(list).toBeDefined();
    if (list === undefined) return;
    const listing = apiOperation(list, 'list');
    expect(listing.takesProject).toBe(true);
    expect(listing.projectOptional).toBe(true);
    expect(listing.branch.safeParse({ kind: 'list', workspaceId: 'acme' }).success).toBe(true);
    expect(listing.apiInput({ workspaceId: 'acme' })).toEqual({
      workspaceId: 'acme',
      kind: 'all',
    });
    expect(listing.apiInput({ workspaceId: 'acme', sender: 'me' })).toEqual({
      workspaceId: 'acme',
      sender: 'me',
      kind: 'all',
    });
    const mine = listPublicApiProcedures(publicApiContract).find(
      (operation) => operation.route.operationId === 'me_invitations_list',
    );
    expect(mine).toBeDefined();
    if (mine === undefined) return;
    const listingMine = apiOperation(mine, 'list_my');
    expect(listingMine.branch.safeParse({ kind: 'list_my' }).success).toBe(true);
    expect(listingMine.apiInput({})).toEqual({ kind: 'all' });
  });

  const invitationClients = [
    { label: 'hosted', options: { cloudHosted: true } as const },
    { label: 'local', options: {} },
  ];

  test.each(invitationClients)(
    'on $label MCP, route invitation IDs by recipient or sender without tokens',
    async ({ options }) => {
      const accepted = {
        id: 'inv_1',
        kind: 'document',
        status: 'accepted',
        url: 'https://example.com/docs/plan',
      };
      const hosted = answering(({ path }) => (path.at(-1) === 'accept' ? accepted : {}));
      const client = await connect(hosted.projects, 'modern', options);
      const mine = { invitationId: 'inv_1' };
      const sent = { workspaceId: 'acme', invitationId: 'inv_2' };
      for (const op of [
        { kind: 'get_my', ...mine },
        { kind: 'accept_my', ...mine },
        { kind: 'decline_my', ...mine },
        { kind: 'delete', ...sent },
      ]) {
        const result = await client.callTool({ name: 'invitations', arguments: { op } });
        expect(result.isError).toBeFalsy();
        if (op.kind === 'accept_my') expect(result.structuredContent).toEqual(accepted);
      }
      expect(hosted.calls.map(({ path, input }) => ({ path, input }))).toEqual([
        { path: ['me', 'invitations', 'get'], input: mine },
        { path: ['me', 'invitations', 'accept'], input: mine },
        { path: ['me', 'invitations', 'decline'], input: mine },
        { path: ['workspaces', 'invitations', 'delete'], input: sent },
      ]);
    },
  );

  const invitation = {
    email: 'ana@example.com',
    status: 'pending',
    createdAt: '2026-10-25T00:00:00.000Z',
    expiresAt: '2026-11-01T00:00:00.000Z',
  };

  const sentInvitation = {
    ...invitation,
    updatedAt: invitation.createdAt,
    workspaceId: 'acme',
    invitedBy: { id: 'user_1', name: 'Sam', image: null, email: 'sam@example.com' },
  };

  test('invite with optional brain selections, sending them empty when omitted', async () => {
    const hosted = answering(() => ({
      ...sentInvitation,
      kind: 'workspace',
      id: 'inv_1',
      role: 'member',
      brains: [],
      invitationUrl: 'https://example.com/invite/inv_1',
      emailDelivery: 'sent',
    }));
    const client = await connect(hosted.projects);

    const tools = await client.listTools();
    const invitations = tools.tools.find((tool) => tool.name === 'invitations');
    expect(branch(invitations, 'create')?.properties).toHaveProperty('brains');
    const invite = { kind: 'create', workspaceId: 'acme', email: 'ana@example.com' };
    await client.callTool({ name: 'invitations', arguments: { op: invite } });
    await client.callTool({
      name: 'invitations',
      arguments: { op: { ...invite, brains: [{ brainId: wine.id, role: 'editor' }] } },
    });
    expect(hosted.calls.map(({ input }) => input)).toEqual([
      {
        kind: 'workspace',
        workspaceId: 'acme',
        email: 'ana@example.com',
        role: 'member',
        brains: [],
      },
      {
        kind: 'workspace',
        workspaceId: 'acme',
        email: 'ana@example.com',
        role: 'member',
        brains: [{ brainId: wine.id, role: 'editor' }],
      },
    ]);
  });

  test.each(invitationClients)(
    'on $label MCP, list both invitation kinds with an optional brain and document filter',
    async ({ options }) => {
      const hosted = answering(() => ({ items: [], nextCursor: null }));
      const client = await connect(hosted.projects, 'modern', options);
      const op = { kind: 'list', workspaceId: 'acme' };
      const documentId = 'doc_01jcx3r7m8e9fq2v5w6yz0abcd';
      await client.callTool({ name: 'invitations', arguments: { op } });
      await client.callTool({
        name: 'invitations',
        arguments: { brain: 'acme/wine', op: { ...op, documentId, status: 'pending' } },
      });
      const path = ['workspaces', 'invitations', 'list'];
      const input = { workspaceId: 'acme', kind: 'all', limit: 50, includeTotalCount: false };
      expect(hosted.calls.map(({ path, input }) => ({ path, input }))).toEqual([
        { path, input },
        { path, input: { ...input, brainId: wine.id, documentId, status: 'pending' } },
      ]);
    },
  );

  test.each(invitationClients)(
    'on $label MCP, read and resend document invitations and update workspace offers',
    async ({ options }) => {
      const sent = { workspaceId: 'acme', invitationId: 'inv_1' };
      const document = {
        ...sentInvitation,
        id: 'inv_1',
        kind: 'document',
        role: 'viewer',
        brainId: wine.id,
        documentId: 'doc_01jcx3r7m8e9fq2v5w6yz0abcd',
      };
      const resent = {
        ...document,
        invitationUrl: 'https://example.com/invite/inv_1',
        emailDelivery: 'sent',
      };
      const updated = {
        ...sentInvitation,
        id: 'inv_2',
        kind: 'workspace',
        role: 'admin',
        brains: [],
      };
      const hosted = answering(({ path }) => {
        if (path.at(-1) === 'resend') return resent;
        if (path.at(-1) === 'update') return updated;
        return document;
      });
      const client = await connect(hosted.projects, 'modern', options);
      await client.listTools();
      const get = await client.callTool({
        name: 'invitations',
        arguments: { op: { kind: 'get', ...sent } },
      });
      const resend = await client.callTool({
        name: 'invitations',
        arguments: { op: { kind: 'resend', ...sent } },
      });
      const change = { workspaceId: 'acme', invitationId: 'inv_2', role: 'admin' };
      const update = await client.callTool({
        name: 'invitations',
        arguments: { op: { kind: 'update', ...change } },
      });
      expect(get.structuredContent).toEqual(document);
      expect(resend.structuredContent).toEqual(resent);
      expect(update.structuredContent).toEqual(updated);
      expect(hosted.calls.map(({ path, input }) => ({ path, input }))).toEqual([
        { path: ['workspaces', 'invitations', 'get'], input: sent },
        { path: ['workspaces', 'invitations', 'resend'], input: sent },
        { path: ['workspaces', 'invitations', 'update'], input: { ...change, kind: 'workspace' } },
      ]);
    },
  );

  const editedDocument = '22222222-2222-4222-8222-222222222222';

  test('answer an edit receipt from a brain still naming its time timestamp with the appliedAt the tool advertises', async () => {
    const hosted = answering(() => ({
      timestamp: '2026-12-04T10:00:00.000Z',
      brokenLinks: [],
      revision: 'r1',
      sessionId: 's1',
    }));
    const client = await connect(hosted.projects);

    const result = await client.callTool({
      name: 'shared_with_me',
      arguments: {
        brain: wine.id,
        op: {
          kind: 'write_content',
          documentId: editedDocument,
          content: 'Added.',
          mode: 'append',
        },
      },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ appliedAt: '2026-12-04T10:00:00.000Z' });
    expect(result.structuredContent).not.toHaveProperty('timestamp');
    const [text] = result.content as { type: string; text: string }[];
    expect(JSON.parse(text?.text ?? '{}')).toEqual(result.structuredContent);
  });

  test('generate an idempotency key for brain create, keep a given one, and refuse a local import', async () => {
    const hosted = answering(() => ({
      brainId: wine.id,
      status: 'pending',
    }));
    const client = await connect(hosted.projects);
    const create = { kind: 'create', workspaceId: 'acme', name: 'Wine', alias: 'wine' };

    await client.callTool({ name: 'brains', arguments: { op: create } });
    await client.callTool({
      name: 'brains',
      arguments: { op: { ...create, idempotencyKey: 'retry-1' } },
    });
    const localImport = await client.callTool({
      name: 'brains',
      arguments: { op: { ...create, contentSource: 'local_import' } },
    });

    const [generated, given] = hosted.calls.map(({ input }) => input.idempotencyKey);
    expect(generated).toMatch(/^[0-9a-f-]{36}$/);
    expect(given).toBe('retry-1');
    expect(hosted.calls).toHaveLength(2);
    expect(localImport.isError).toBe(true);
  });

  test('publish explains background progress and how to recover a build with or without its key', async () => {
    const publish = (await publishedApiTools()).find((tool) => tool.name === 'publish');
    expect(publish?.description).toContain('Publishing continues without polling.');
    expect(publish?.description).toContain('lastSnapshotId');
    expect(branch(publish, 'publish_page')?.properties?.idempotencyKey).toMatchObject({
      description: expect.stringContaining('idempotency-key-reused'),
    });
  });

  test('unpublish tells the agent how to check the page before retrying', async () => {
    const publish = (await publishedApiTools()).find((tool) => tool.name === 'publish');
    expect(branch(publish, 'unpublish_page')?.description).toContain(
      'call get_page before retrying',
    );
  });

  test('publish reports the generated key after a lost response and forwards it on retry', async () => {
    const hosted = answering(() => {
      throw new ORPCError('INTERNAL_SERVER_ERROR');
    });
    const client = await connect(hosted.projects);
    const op = { kind: 'publish_page', documentId: editedDocument };
    const result = await client.callTool({ name: 'publish', arguments: { brain: wine.id, op } });
    const idempotencyKey = z.uuid().parse(hosted.calls[0]?.input.idempotencyKey);
    expect(result.structuredContent).toMatchObject({
      error: { message: expect.stringContaining(idempotencyKey) },
    });
    await client.callTool({
      name: 'publish',
      arguments: { brain: wine.id, op: { ...op, idempotencyKey } },
    });
    expect(hosted.calls[1]?.input).toEqual(hosted.calls[0]?.input);
  });

  test('name the idempotency key a failed create used, so a retry applies it only once', async () => {
    const hosted = answering(() => {
      throw new TypeError('fetch failed');
    });
    const client = await connect(hosted.projects);

    const result = await client.callTool({
      name: 'brains',
      arguments: {
        op: {
          kind: 'create',
          workspaceId: 'acme',
          name: 'Wine',
          alias: 'wine',
          idempotencyKey: 'retry-2',
        },
      },
    });

    const error = (result.structuredContent as { error: { message: string } }).error;
    expect(result.isError).toBe(true);
    expect(error.message).toContain('idempotencyKey "retry-2"');
    expect((result.content as { text: string }[])[0]?.text).toContain('retry-2');
  });

  test.each([
    [
      'an outage the API will clear',
      new ORPCError('SERVICE_UNAVAILABLE', { message: 'Down.' }),
      true,
    ],
    [
      'a key reused with a different request',
      new ORPCError('CONFLICT', {
        defined: true,
        message: 'This key was used for another request.',
      }),
      false,
    ],
    [
      'a missing permission',
      new ORPCError('FORBIDDEN', { defined: true, message: 'Brain creation is not allowed.' }),
      false,
    ],
  ])(
    'names the idempotency key after %s only when a retry can help',
    async (_name, thrown, named) => {
      const hosted = answering(() => {
        throw thrown;
      });
      const client = await connect(hosted.projects);
      const result = await client.callTool({
        name: 'brains',
        arguments: {
          op: {
            kind: 'create',
            workspaceId: 'acme',
            name: 'Wine',
            alias: 'wine',
            idempotencyKey: 'retry-3',
          },
        },
      });
      const error = (result.structuredContent as { error: { message: string; retryable: boolean } })
        .error;
      expect(result.isError).toBe(true);
      expect(error.retryable).toBe(named);
      expect(error.message.includes('idempotencyKey "retry-3"')).toBe(named);
    },
  );

  const editKey = '33333333-3333-4333-8333-333333333333';
  const readEtag = `"sha256-${'7'.repeat(64)}"`;

  async function timedOutEdit(
    op: Record<string, unknown>,
    thrown: Error = new ORPCError('GATEWAY_TIMEOUT', { message: 'Gateway Timeout' }),
  ) {
    const hosted = answering(() => {
      throw thrown;
    });
    const client = await connect(hosted.projects);
    const result = await client.callTool({
      name: 'shared_with_me',
      arguments: { brain: wine.id, op: { ...op, idempotencyKey: editKey } },
    });
    expect(result.isError).toBe(true);
    expect(hosted.calls).toHaveLength(1);
    return (result.structuredContent as { error: { message: string; retryable: boolean } }).error;
  }

  test('show the undo key lifetime in the advertised input and after an unconfirmed undo', async () => {
    const tools = await publishedApiTools();
    const undo = branch(
      tools.find((tool) => tool.name === 'shared_with_me'),
      'undo',
    );
    const error = await timedOutEdit({
      kind: 'undo',
      documentId: editedDocument,
      sessionId: 'session-1',
    });
    expect(error.retryable).toBe(false);
    expect(error.message).toContain(editKey);
    expect(error.message).toContain('10 minutes');
    expect(undo?.properties?.idempotencyKey).toMatchObject({
      description: expect.stringContaining('10 minutes'),
    });
  });

  test('advertise the Cloud and local edit key lifetimes and explain an unknown write outcome', async () => {
    const tools = await publishedApiTools();
    const write = branch(
      tools.find((tool) => tool.name === 'shared_with_me'),
      'write_content',
    );
    const error = await timedOutEdit(
      { kind: 'write_content', documentId: editedDocument, content: 'Added.', mode: 'append' },
      new ORPCError('GATEWAY_TIMEOUT', {
        defined: true,
        message: 'Write outcome unknown.',
        data: { reason: 'write_outcome_unknown', type: 'urn:openknowledge:error:api-timeout' },
      }),
    );
    expect(error.retryable).toBe(false);
    expect(error.message).toContain(`idempotencyKey "${editKey}"`);
    for (const text of [
      'Cloud keeps edit keys for 10 minutes',
      'even if the brain unloads',
      'local server forgets them when it stops',
      'write_outcome_unknown',
      'read the document before using a new key',
    ]) {
      expect(error.message).toContain(text);
      expect(write?.properties?.idempotencyKey).toMatchObject({
        description: expect.stringContaining(text),
      });
    }
    expect(error.message).toContain('a new idempotencyKey and the etag you read as ifMatch');
    expect(error.message).toContain('If the document did not exist');
    expect(error.message).toContain('412');
  });

  test('an interrupted edit with ifMatch explains when a retry can apply again', async () => {
    const error = await timedOutEdit({
      kind: 'find_replace_content',
      documentId: editedDocument,
      find: 'old',
      replace: 'new',
      ifMatch: readEtag,
    });
    expect(error.retryable).toBe(false);
    expect(error.message).toContain(
      `idempotencyKey "${editKey}" and ifMatch ${JSON.stringify(readEtag)}`,
    );
    expect(error.message).toContain('same session');
    expect(error.message).toContain('storage-error');
    expect(error.message).toContain('do not send it again');
    expect(error.message).toContain('text returns to that etag');
    expect(error.message).toContain('412');
    expect(error.message).toContain('only if the document does not show the change');
  });

  test('tell an agent whose edit an outage refused to resend it with the key, without a promise the key cannot keep', async () => {
    const error = await timedOutEdit(
      { kind: 'write_content', documentId: editedDocument, content: 'Added.', mode: 'append' },
      new ORPCError('SERVICE_UNAVAILABLE', { message: 'Down.' }),
    );
    expect(error.retryable).toBe(true);
    expect(error.message).toContain(
      `This call used idempotencyKey "${editKey}"; pass the same key when you retry it.`,
    );
    expect(error.message).not.toContain('twice');
  });

  test.each([
    {
      tool: 'members',
      op: { kind: 'list_workspace', workspaceId: 'acme' },
      brain: 'acme/wine',
      code: 'invalid-arguments',
    },
    {
      tool: 'members',
      op: { kind: 'add', members: [{ userId: 'user_2', role: 'editor' }] },
      brain: 'acme/wine',
      answer: new ORPCError('CONFLICT', {
        defined: true,
        message: 'An access change is pending.',
      }),
      code: 'conflict',
    },
    {
      tool: 'members',
      op: { kind: 'list' },
      brain: 'acme/wine',
      answer: new TypeError('fetch failed'),
      code: 'internal',
    },
    {
      tool: 'invitations',
      op: { kind: 'list', workspaceId: 'acme' },
      answer: new ORPCError('FORBIDDEN', { message: 'Owners and administrators only.' }),
      code: 'forbidden',
    },
    {
      tool: 'invitations',
      op: { kind: 'create', workspaceId: 'acme', email: 'ana@example.com' },
      answer: new TypeError('fetch failed'),
      code: 'internal',
    },
    {
      tool: 'brains',
      op: { kind: 'create', workspaceId: 'acme', name: 'Wine', alias: 'wine' },
      brain: 'acme/wine',
      code: 'invalid-arguments',
    },
    {
      tool: 'brains',
      op: { kind: 'get' },
      brain: 'acme/wine',
      answer: new ORPCError('FORBIDDEN', { message: 'This account may not read brains.' }),
      code: 'forbidden',
    },
    {
      tool: 'brains',
      op: { kind: 'update', name: 'Wine' },
      brain: 'acme/wine',
      answer: new TypeError('fetch failed'),
      code: 'internal',
    },
  ])(
    'return $tool $op.kind failing with $code as an error an output-validating client reads',
    async ({ tool, op, brain, answer, code }) => {
      const hosted = answering(() => {
        throw answer ?? new Error('A refusal before the call never reaches the API');
      });
      const client = await connect(hosted.projects, 'legacy');
      await client.listTools();

      const result = await client.callTool({
        name: tool,
        arguments: { op, ...(brain === undefined ? {} : { brain }) },
      });

      expect(result.isError).toBe(true);
      expect((result.structuredContent as { error: { code: string } }).error.code).toBe(code);
      expect(hosted.calls).toHaveLength(answer === undefined ? 0 : 1);
    },
  );

  test('list every reachable brain when brains gets no op, and never call the API', async () => {
    const hosted = answering(() => workspaces);
    const client = await connect(hosted.projects);

    const listed = await client.callTool({ name: 'brains', arguments: {} });
    const listedByOp = await client.callTool({
      name: 'brains',
      arguments: { op: { kind: 'list' } },
    });

    const expected = {
      brains: [{ id: wine.id, name: 'wine', displayName: 'wine', qualifiedName: 'acme/wine' }],
    };
    expect(listed.structuredContent).toEqual(expected);
    expect(listedByOp.structuredContent).toEqual(expected);
    expect(hosted.calls).toEqual([]);
  });

  test('mark the brain the list names as pinned, and refuse one it cannot resolve', async () => {
    const client = await connect(answering(() => workspaces).projects);

    const named = await client.callTool({ name: 'brains', arguments: { brain: 'acme/wine' } });
    const unknown = await client.callTool({
      name: 'brains',
      arguments: { brain: 'acme/beer' },
    });

    expect(named.structuredContent).toEqual({
      brains: [
        {
          id: wine.id,
          name: 'wine',
          displayName: 'wine',
          qualifiedName: 'acme/wine',
          pinned: true,
        },
      ],
    });
    expect(unknown.isError).toBe(true);
  });

  test('refuse to build a tool whose operations derive the same name', () => {
    const members = TOOL_TABLE.find((row) => row.name === 'members');
    if (members === undefined) throw new Error('fixture');
    const ops = apiOperationsOf('members');
    expect(() => assembleApiTool(members, ops)).not.toThrow();
    const [first] = ops;
    if (first === undefined) throw new Error('fixture');
    expect(() => assembleApiTool(members, [...ops, first])).toThrow(
      `The members tool has two operations named ${first.op}.`,
    );
  });

  test('let a hand-written op replace only the operation it stands for', () => {
    const projects = TOOL_TABLE.find((row) => row.name === 'brains');
    const [list] = projects?.extras ?? [];
    if (projects === undefined || list === undefined) throw new Error('fixture');
    const ops = apiOperationsOf('brains');
    expect(ops.map(({ op }) => op)).toContain('list');
    expect(assembleApiTool(projects, ops).ops.map(({ op }) => op)).not.toContain('list');
    const { standsFor: _standsFor, ...unbacked } = list;
    expect(() =>
      assembleApiTool({ ...projects, extras: [{ ...unbacked, effect: 'read' }] }, ops),
    ).toThrow('The brains tool has two operations named list.');
  });

  test('refuse a hand-written op whose branch takes another kind', () => {
    const projects = TOOL_TABLE.find((row) => row.name === 'brains');
    const [list] = projects?.extras ?? [];
    if (projects === undefined || list === undefined) throw new Error('fixture');
    const mislabelled = { ...list, branch: z.strictObject({ kind: z.literal('listing') }) };
    expect(() =>
      assembleApiTool({ ...projects, extras: [mislabelled] }, apiOperationsOf('brains')),
    ).toThrow("The brains tool's list branch does not take kind list.");
  });

  test('send a brains op to its /v1 operation', async () => {
    const hosted = answering(() => ({ brainId: wine.id, name: 'Wine' }));
    const client = await connect(hosted.projects);

    const result = await client.callTool({
      name: 'brains',
      arguments: { brain: 'acme/wine', op: { kind: 'get' } },
    });

    expect(result.structuredContent).toEqual({ id: wine.id, brainId: wine.id, name: 'Wine' });
    expect(hosted.calls.map(({ path, input }) => ({ path, input }))).toEqual([
      { path: ['brains', 'get'], input: { brainId: wine.id } },
    ]);
  });

  test.each(['ready', 'failed'])(
    'poll a created brain by its exact ID until %s while listing is unavailable',
    async (status) => {
      const id = 'created-brain:2';
      const answers = [
        { id, status: 'pending' },
        { id, status },
      ];
      const hosted = answering(() => answers.shift());
      const client = await connect({
        ...hosted.projects,
        list: async () => {
          throw new Error('the brain list is unavailable');
        },
      });
      const read = () =>
        client.callTool({ name: 'brains', arguments: { brain: id, op: { kind: 'get' } } });

      expect((await read()).structuredContent).toEqual({ id, status: 'pending' });
      expect((await read()).structuredContent).toEqual({ id, status });
      expect(hosted.calls.map(({ path, input }) => ({ path, input }))).toEqual([
        { path: ['brains', 'get'], input: { brainId: id } },
        { path: ['brains', 'get'], input: { brainId: id } },
      ]);
    },
  );

  test('brains get resolves a short alias past a stale catalog entry for an ID that no longer exists', async () => {
    const hosted = answering(({ input }) => {
      if (input.brainId !== wine.id) throw new ORPCError('NOT_FOUND');
      return { id: wine.id, status: 'ready' };
    });
    const client = await connect({
      ...hosted.projects,
      list: async ({ fallback }) => {
        expect(fallback).toBe('after-lookup');
        return [{ id: wine.name, scope: 'acme', name: 'stale' }, wine];
      },
    });
    const result = await client.callTool({
      name: 'brains',
      arguments: { brain: wine.name, op: { kind: 'get' } },
    });

    expect(result.structuredContent).toMatchObject({ id: wine.id, status: 'ready' });
    expect(hosted.calls.map((call) => call.input.brainId)).toEqual([wine.name, wine.id]);
  });

  test('a brain mutation uses the exact ID before a matching cached alias', async () => {
    const hosted = answering(() => ({ displayName: 'Updated' }));
    const exact = { id: wine.name, scope: 'acme', name: 'exact' };
    const client = await connect({
      ...hosted.projects,
      findById: async (id) => (id === exact.id ? { ok: true, project: exact } : undefined),
    });

    const result = await client.callTool({
      name: 'brains',
      arguments: { brain: exact.id, op: { kind: 'update', name: 'Updated' } },
    });

    expect(result.isError, JSON.stringify(decodedText(result))).toBeFalsy();
    expect(hosted.calls.map((call) => call.input.brainId)).toEqual([exact.id]);
  });

  test('a brain mutation uses a fresh alias after an exact ID miss despite stale list entries', async () => {
    const hosted = answering(() => ({ displayName: 'Updated' }));
    const stale = { id: wine.name, scope: 'acme', name: 'stale' };
    const checkedIds: string[] = [];
    const client = await connect({
      ...hosted.projects,
      findById: async (id) => {
        checkedIds.push(id);
        return undefined;
      },
      list: async ({ fresh }) => (fresh ? [stale, wine] : [stale]),
    });

    const result = await client.callTool({
      name: 'brains',
      arguments: { brain: wine.name, op: { kind: 'update', name: 'Updated' } },
    });

    expect(result.isError, JSON.stringify(decodedText(result))).toBeFalsy();
    expect(checkedIds).toEqual([wine.name]);
    expect(hosted.calls.map((call) => call.input.brainId)).toEqual([wine.id]);
  });

  test('still refuses an unknown brain name for get, and an ID for any other op', async () => {
    const hosted = answering(() => ({}));
    const client = await connect(hosted.projects);

    const byName = await client.callTool({
      name: 'brains',
      arguments: { brain: 'acme/unknown', op: { kind: 'get' } },
    });
    const otherOp = await client.callTool({
      name: 'brains',
      arguments: { brain: 'brn_01m94hvfs4fkmtec5b6f2kkcbr', op: { kind: 'update', name: 'X' } },
    });

    expect(byName.isError).toBe(true);
    expect(otherOp.isError).toBe(true);
    expect(hosted.calls).toEqual([]);
  });

  test('refuses scoped file reads when API forwarding is unavailable', async () => {
    const local: FederatedBrains = { ...projects, list: async () => [wine], callApi: undefined };
    const client = await connect(local, 'modern');
    const result = await client.callTool({
      name: 'read_asset',
      arguments: {
        brain: wine.id,
        documentId: '22222222-2222-4222-8222-222222222222',
        path: 'image.png',
      },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: 'cloud-brain-required', retryable: false },
    });
  });

  test('let the relay answer a brains op first, and refuse it as Cloud-only where no API is served', async () => {
    const local: FederatedBrains = { ...projects, list: async () => [wine], callApi: undefined };
    const relayed: FederatedRelayCall[] = [];
    const answer: CallToolResult = {
      content: [{ type: 'text', text: '{"relayed":true}' }],
      structuredContent: { relayed: true },
    };
    const relay = {
      call: async (call: FederatedRelayCall) => {
        relayed.push(call);
        return call.arguments.brain === 'acme/relayed' ? answer : undefined;
      },
    };
    const client = await connect(local, 'modern', { relay });

    const viaRelay = await client.callTool({
      name: 'brains',
      arguments: { brain: 'acme/relayed', op: TRANSFER },
    });
    const refused = await client.callTool({
      name: 'brains',
      arguments: { brain: 'acme/wine', op: TRANSFER },
    });

    expect(viaRelay.structuredContent).toEqual(answer.structuredContent);
    expect(relayed.map(({ tool, readOnly }) => ({ tool, readOnly }))).toEqual([
      { tool: 'brains', readOnly: false },
      { tool: 'brains', readOnly: false },
    ]);
    expect(refused.isError).toBe(true);
    expect(
      (refused.structuredContent as { error: { code: string; retryable: boolean } }).error,
    ).toMatchObject({ code: 'cloud-brain-required', retryable: false });
  });

  test('a brains op a brain server hosts carries the calling client through the relay', async () => {
    const local: FederatedBrains = { ...projects, list: async () => [wine], callApi: undefined };
    const relayed: FederatedRelayCall[] = [];
    const relay = {
      call: async (call: FederatedRelayCall): Promise<CallToolResult> => {
        relayed.push(call);
        return { content: [{ type: 'text', text: '{}' }], structuredContent: {} };
      },
    };
    const client = await connect(local, 'modern', { relay });

    await client.callTool({
      name: 'brains',
      arguments: { brain: 'acme/wine', op: { kind: 'get' } },
    });

    expect(relayed).toHaveLength(1);
    expect(relayed[0]?.client).toEqual(expect.objectContaining({ name: expect.any(String) }));
  });

  test('send a brains op a brain server hosts to that brain, as the calling agent, where no API is served', async () => {
    const forwarded: (Pick<
      ForwardedToolCall,
      'tool' | 'arguments' | 'readOnly' | 'identity' | 'client'
    > & { readonly project: string })[] = [];
    const brain = { kind: 'local', id: 'wine', name: 'Wine', alias: 'wine', description: '' };
    const identity = { agentName: 'Synthetic agent', connectionId: 'connection-1' };
    const local: FederatedBrains = {
      list: async () => [wine],
      call: async (project, call) => {
        forwarded.push({
          project: project.id,
          tool: call.tool,
          arguments: call.arguments,
          readOnly: call.readOnly,
          identity: call.identity,
          client: call.client,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(brain) }],
          structuredContent: brain,
        };
      },
    };
    const client = await connect(local, 'modern', { identity });

    const hostedOps = [
      { op: { kind: 'get' }, readOnly: true },
      { op: { kind: 'update', name: 'Wine notes' }, readOnly: false },
    ];
    const answered = [];
    for (const { op } of hostedOps)
      answered.push(
        (await client.callTool({ name: 'brains', arguments: { brain: 'acme/wine', op } }))
          .structuredContent,
      );
    const refused = await client.callTool({
      name: 'brains',
      arguments: { brain: 'acme/wine', op: TRANSFER },
    });

    expect(answered).toEqual([brain, brain]);
    expect(forwarded).toEqual(
      hostedOps.map(({ op, readOnly }) => ({
        project: wine.id,
        tool: 'brains',
        arguments: { brain: 'acme/wine', op },
        readOnly,
        identity,
        client: expect.objectContaining({ name: expect.any(String) }),
      })),
    );
    expect(refused.structuredContent).toMatchObject({
      error: { code: 'cloud-brain-required', retryable: false },
    });
  });

  test('send an account brains op to the account call where no API is served, and keep brain ops off it', async () => {
    const accountCalls: Pick<ForwardedToolCall, 'tool' | 'arguments' | 'readOnly'>[] = [];
    const brainCalls: string[] = [];
    const created = { id: 'brn_01m94hvfs4fkmtec5b6f2kkcbr', status: 'pending' };
    const local: FederatedBrains = {
      list: async () => [wine],
      call: async (project, call) => {
        brainCalls.push(`${project.id} ${JSON.stringify(call.arguments.op)}`);
        return { content: [{ type: 'text', text: '{}' }], structuredContent: {} };
      },
      callAccount: async ({ tool, arguments: args, readOnly }) => {
        accountCalls.push({ tool, arguments: args, readOnly });
        return {
          content: [{ type: 'text', text: JSON.stringify(created) }],
          structuredContent: created,
        };
      },
    };
    const client = await connect(local, 'modern');
    const create = {
      kind: 'create',
      workspaceId: 'wsp_01jcx3r7m8e9fq2v5w6yz0abcd',
      name: 'fresh',
      alias: 'fresh',
      audience: 'restricted',
      idempotencyKey: 'key-0001',
    };

    const answer = await client.callTool({ name: 'brains', arguments: { op: create } });
    await client.callTool({
      name: 'brains',
      arguments: { brain: 'acme/wine', op: { kind: 'get' } },
    });
    const transfer = await client.callTool({
      name: 'brains',
      arguments: { brain: 'acme/wine', op: TRANSFER },
    });

    expect(answer.structuredContent).toEqual(created);
    expect(accountCalls).toEqual([{ tool: 'brains', arguments: { op: create }, readOnly: false }]);
    expect(brainCalls).toEqual([`${wine.id} {"kind":"get"}`]);
    expect(transfer.structuredContent).toMatchObject({
      error: { code: 'cloud-brain-required', retryable: false },
    });
  });

  test('keep a hosted brains op on the Cloud API where the API is served', async () => {
    const hosted = answering(() => ({}));
    const client = await connect(hosted.projects);

    await client.callTool({
      name: 'brains',
      arguments: { brain: 'acme/wine', op: { kind: 'get', includeUsage: true } },
    });

    expect(hosted.calls.map(({ path, input }) => ({ path, input }))).toEqual([
      { path: ['brains', 'get'], input: { brainId: wine.id, includeUsage: true } },
    ]);
  });
});

describe('the bug_report tool', () => {
  const receipt = { reference: 'PRD-1234', reportId: '33333333-3333-4333-8333-333333333333' };
  const report = {
    summary: 'exec timed out reading a large page',
    details: 'exec cat guides/setup.md answered timeout after 30 seconds.',
    approval: 'asked',
  };

  test('is listed on the hosted Cloud MCP as a tool that files outside the brain and changes nothing in it', async () => {
    const client = await connect(answering(() => receipt).projects, 'modern', {
      cloudHosted: true,
    });
    const tool = (await client.listTools()).tools.find(({ name }) => name === 'bug_report');

    expect(tool?.annotations).toMatchObject({
      title: 'Bug Reports',
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    });
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
      'approval',
      'attachments',
      'brain',
      'details',
      'summary',
    ]);
    expect(tool?.inputSchema.required?.sort()).toEqual(['approval', 'details', 'summary']);
  });

  test('sends the report with the ID of the brain it names, and with no brain when it names none', async () => {
    const hosted = answering(() => receipt);
    const client = await connect(hosted.projects, 'modern', { cloudHosted: true });

    const inBrain = await client.callTool({
      name: 'bug_report',
      arguments: { ...report, brain: 'acme/wine' },
    });
    const noBrain = await client.callTool({ name: 'bug_report', arguments: report });

    expect(inBrain.isError).toBeFalsy();
    expect(inBrain.structuredContent).toEqual(receipt);
    expect(noBrain.isError).toBeFalsy();
    expect(hosted.calls.map(({ path, input }) => ({ path, input }))).toEqual([
      { path: ['me', 'bugReports', 'create'], input: { ...report, brainId: wine.id } },
      { path: ['me', 'bugReports', 'create'], input: report },
    ]);
  });

  const mayBeFiled =
    'The change may already have been applied, and there is no state to read that shows whether it was. The ticket may already be filed: do not send the report again, and tell the user it may have been filed.';

  test.each([
    {
      answer: 'a refusal that filed nothing',
      thrown: new ORPCError('SERVICE_UNAVAILABLE', { message: 'Refused.' }),
      retryable: true,
      mayHaveFiled: false,
      message: expect.any(String),
    },
    {
      answer: 'a lost answer from the ticket service',
      thrown: new ORPCError('GATEWAY_TIMEOUT', {
        message: 'The answer was lost.',
        data: { reason: 'write_outcome_unknown' },
      }),
      retryable: false,
      mayHaveFiled: true,
      message: `The OpenKnowledge Cloud API did not answer in time. ${mayBeFiled}`,
    },
    {
      answer: 'a failure inside the Cloud API',
      thrown: new ORPCError('INTERNAL_SERVER_ERROR', { message: 'Internal server error.' }),
      retryable: false,
      mayHaveFiled: true,
      message: `Internal server error. ${mayBeFiled}`,
    },
  ])(
    'after $answer, tells the agent whether it may send the report again',
    async ({ thrown, retryable, mayHaveFiled, message }) => {
      const hosted = answering(() => {
        throw thrown;
      });
      const client = await connect(hosted.projects, 'modern', { cloudHosted: true });

      const result = await client.callTool({ name: 'bug_report', arguments: report });

      const error = (result.structuredContent as { error: { message: string; retryable: boolean } })
        .error;
      expect(result.isError).toBe(true);
      expect(hosted.calls).toHaveLength(1);
      expect(error.retryable).toBe(retryable);
      expect(error.message.includes('may already have been applied')).toBe(mayHaveFiled);
      expect(error.message).toEqual(message);
    },
  );

  test('goes to the account API whether or not it names a brain', () => {
    expect(isAccountApiTool('bug_report', report)).toBe(true);
    expect(isAccountApiTool('bug_report', { ...report, brain: 'acme/wine' })).toBe(true);
    expect(isAccountApiTool('members', { brain: 'acme/wine', op: { kind: 'list' } })).toBe(false);
  });

  test('refuses a brain it cannot resolve before sending anything', async () => {
    const hosted = answering(() => receipt);
    const client = await connect(hosted.projects, 'modern', { cloudHosted: true });

    const result = await client.callTool({
      name: 'bug_report',
      arguments: { ...report, brain: 'acme/missing' },
    });

    expect(result.isError).toBe(true);
    expect(hosted.calls).toEqual([]);
  });
});

test('a relayed share removal preserves the removed entry', async () => {
  const earlier = {
    entry: {
      kind: 'guest',
      user: { id: 'guest-a', name: 'Guest', image: null, email: 'guest-a@example.test' },
      role: 'viewer',
      direct: { role: 'viewer', etag: '"3"' },
      accessFrom: 'document',
    },
  };
  const hosted = answering(() => {
    throw new Error('The relay should answer this share removal.');
  });
  const client = await connect(hosted.projects, 'modern', {
    relay: {
      async call() {
        return {
          content: [{ type: 'text', text: JSON.stringify(earlier) }],
          structuredContent: earlier,
        };
      },
    },
  });

  const result = await client.callTool({
    name: 'share',
    arguments: {
      brain: 'acme/wine',
      op: {
        kind: 'remove',
        documentId: '22222222-2222-4222-8222-222222222222',
        userId: 'guest-a',
        ifMatch: '"3"',
      },
    },
  });
  const expected = earlier;
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toEqual(expected);
  expect(decodedText(result)).toEqual(expected);
  expect(hosted.calls).toEqual([]);
});

test('file access uses the same typed API operations and grant version as HTTP', async () => {
  const documentId = '22222222-2222-4222-8222-222222222222';
  const hosted = answering(() => ({
    entry: {
      kind: 'guest',
      user: { id: 'guest-a', name: 'Guest', image: null, email: 'guest-a@example.test' },
      role: 'viewer',
      direct: { role: 'viewer', etag: '"3"' },
      accessFrom: 'document',
    },
  }));
  const client = await connect(hosted.projects);
  const result = await client.callTool({
    name: 'share',
    arguments: {
      brain: 'acme/wine',
      op: { kind: 'remove', documentId, userId: 'guest-a', ifMatch: '"3"' },
    },
  });
  expect(result.isError).not.toBe(true);
  expect(hosted.calls.map(({ path, input }) => ({ path, input }))).toEqual([
    {
      path: ['brains', 'documents', 'access', 'remove'],
      input: {
        params: { brainId: wine.id, documentId, userId: 'guest-a' },
        query: { ifMatch: '"3"' },
      },
    },
  ]);
});

describe('file-scoped API tools', () => {
  test('reads an explicit brain file without brain discovery or execution', async () => {
    const calls: FederatedApiCall[] = [];
    const client = await connect({
      list: async () => {
        throw new Error('File access must not list brains');
      },
      call: async () => {
        throw new Error('File access must not execute brain tools');
      },
      callApi: async (call) => {
        calls.push(call);
        return {
          document: {
            kind: 'document',
            id: 'doc_01jcx3r7m8e9fq2v5w6yz0abcd',
            brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0brn1',
            path: 'shared.md',
            title: 'Shared',
            documentType: 'markdown',
            size: 6,
            version: 'e1.1',
            executable: false,
            createdAt: '2026-10-07T00:00:00.000Z',
            updatedAt: '2026-10-07T00:00:00.000Z',
          },
          content: 'Shared',
          etag: '"sha256-1"',
        };
      },
    });
    const result = await client.callTool({
      name: 'shared_with_me',
      arguments: {
        brain: wine.id,
        op: { kind: 'lookup_content', path: 'shared.md' },
      },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ content: 'Shared', etag: '"sha256-1"' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      path: ['brains', 'documents', 'content', 'lookup'],
      input: {
        brainId: wine.id,
        path: 'shared.md',
      },
    });
  });
});

function guestAsset(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'asset',
    id: 'ast_01jxk2m3n4p5q6r7s8t9v0w1x2',
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    path: 'img/chart.png',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    size: 80,
    contentType: 'image/png',
    assetClass: 'png',
    mediaKind: 'image',
    sha256: null,
    etag: '"etag"',
    executable: false,
    status: 'complete',
    assetReason: null,
    link: 'https://files.example.test/chart',
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
    ...fields,
  };
}

test('read_asset media uses the scoped asset API without brain discovery', async () => {
  const documentId = '22222222-2222-4222-8222-222222222222';
  const calls: FederatedApiCall[] = [];
  const client = await connect({
    list: async () => {
      throw new Error('Guest media must not list brains');
    },
    call: async () => {
      throw new Error('Guest media must not execute brain tools');
    },
    callApi: async (call) => {
      calls.push(call);
      return guestAsset();
    },
  });
  const result = await client.callTool({
    name: 'read_asset',
    arguments: { brain: wine.id, documentId, path: 'img/chart.png' },
  });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toMatchObject({
    assetId: 'ast_01jxk2m3n4p5q6r7s8t9v0w1x2',
    contentType: 'image/png',
    link: 'https://files.example.test/chart',
  });
  for (const target of [
    {},
    { path: 'img/chart.png', assetId: 'asset' },
    { reference: 'chart.png', path: 'img/chart.png' },
  ]) {
    const refused = await client.callTool({
      name: 'read_asset',
      arguments: { brain: wine.id, documentId, ...target },
    });
    expect(refused.structuredContent).toMatchObject({ error: { code: 'invalid-arguments' } });
  }
  const referenced = await client.callTool({
    name: 'read_asset',
    arguments: { brain: wine.id, documentId, reference: 'chart.png' },
  });
  expect(referenced.isError).not.toBe(true);
  expect(calls).toHaveLength(2);
  expect(calls[1]?.input).toEqual({
    brainId: wine.id,
    documentId,
    reference: 'chart.png',
    includeDownloadLink: true,
  });
  expect(calls.slice(0, 1)).toMatchObject([
    {
      path: ['brains', 'assets', 'lookup'],
      input: { brainId: wine.id, documentId, path: 'img/chart.png', includeDownloadLink: true },
    },
  ]);
});

test.each(['legacy', 'modern'] as const)(
  'a %s client’s shared_with_me write is forwarded with the MCP client it named',
  async (era) => {
    const hosted = answering(() => ({}));
    const client = await connect(hosted.projects, era);
    await client.callTool({
      name: 'shared_with_me',
      arguments: {
        brain: wine.id,
        op: {
          kind: 'write_content',
          documentId: '22222222-2222-4222-8222-222222222222',
          content: 'Added.',
          mode: 'append',
        },
      },
    });
    expect(hosted.calls).toHaveLength(1);
    expect(hosted.calls[0]?.identity?.mcpClient?.name).toBe('fetch-test-client');
  },
);

test('shared_with_me tool refuses unscoped and brain-wide operations before forwarding', async () => {
  const hosted = answering(() => ({}));
  const client = await connect(hosted.projects);
  for (const args of [
    { brain: wine.id, op: { kind: 'comments_list' } },
    ...['exec', 'list', 'delete', 'share', 'history', 'upload'].map((kind) => ({
      brain: wine.id,
      op: { kind },
    })),
  ]) {
    expect(await client.callTool({ name: 'shared_with_me', arguments: args })).toMatchObject({
      isError: true,
    });
  }
  expect(hosted.calls).toEqual([]);
});

test('shared_with_me lists the files shared with you with no brain, and its document ops still need one', async () => {
  const hosted = answering(() => ({ items: [], nextCursor: null }));
  const client = await connect(hosted.projects);
  const listed = await client.callTool({
    name: 'shared_with_me',
    arguments: { op: { kind: 'list_my_shared' } },
  });
  expect(listed.isError).not.toBe(true);
  expect(listed.structuredContent).toMatchObject({ items: [] });
  expect(hosted.calls).toHaveLength(1);
  expect(hosted.calls[0]?.path).toEqual(['me', 'sharedDocuments', 'list']);
  const unscoped = await client.callTool({
    name: 'shared_with_me',
    arguments: { op: { kind: 'lookup_content', path: 'shared.md' } },
  });
  expect(unscoped).toMatchObject({ isError: true });
  expect(hosted.calls).toHaveLength(1);
});

test('shared_with_me lists shared files and takes no change token', async () => {
  const hosted = answering(() => ({ items: [], nextCursor: null }));
  const client = await connect(hosted.projects);
  const tool = (await client.listTools()).tools.find(({ name }) => name === 'shared_with_me');

  expect(branch(tool, 'list_my_shared')?.properties).toHaveProperty('limit');
  expect(branch(tool, 'list_my_shared')?.properties).not.toHaveProperty('changeToken');
  expect(JSON.stringify(tool?.outputSchema)).toContain('nextCursor');
  const withToken = await client.callTool({
    name: 'shared_with_me',
    arguments: { op: { kind: 'list_my_shared', changeToken: '1.mgy7a0w0.opaque' } },
  });
  expect(withToken).toMatchObject({ isError: true });
  expect(hosted.calls).toEqual([]);
  const listed = await client.callTool({
    name: 'shared_with_me',
    arguments: { op: { kind: 'list_my_shared' } },
  });
  expect(listed.structuredContent).toEqual({ items: [], nextCursor: null });
  expect(hosted.calls).toHaveLength(1);
  expect(hosted.calls[0]?.input).not.toHaveProperty('changeToken');
});

test('fails closed for a fixed-field operation without an output and preserves outputs across route renames', () => {
  const entry = listPublicApiProcedures(publicApiContract).find(
    ({ route }) => route.operationId === 'workspaces_invitations_create',
  );
  if (!entry) throw new Error('Missing invitation creation operation');
  const moved = { ...entry, path: ['workspaces', 'invitations', 'moved'] };
  expect(() => apiOperation(moved, 'create')).toThrow('has no output schema mapping');
  const renamed = { ...entry, route: { ...entry.route, operationId: 'renamedInvitationCreation' } };
  expect(apiOperation(renamed, 'create').output).toEqual(apiOperation(entry, 'create').output);
});

test('scoped read_asset preserves upload retryability', async () => {
  let status = 'uploading';
  const client = await connect({
    list: async () => {
      throw new Error('No brain discovery');
    },
    call: async () => {
      throw new Error('No brain tool fallback');
    },
    callApi: async () => {
      return guestAsset({ status, contentType: null, etag: null, link: null, expiresAt: null });
    },
  });
  const args = { documentId: '22222222-2222-4222-8222-222222222222', path: 'img/chart.png' };
  expect(
    (await client.callTool({ name: 'read_asset', arguments: { ...args, brain: wine.id } }))
      .structuredContent,
  ).toMatchObject({ error: { code: 'asset-not-ready', retryable: true } });
  status = 'incomplete';
  expect(
    (await client.callTool({ name: 'read_asset', arguments: { ...args, brain: wine.id } }))
      .structuredContent,
  ).toMatchObject({
    error: {
      code: 'asset-not-ready',
      retryable: false,
      message: expect.stringContaining('someone with edit access'),
    },
  });
});

test('reference without documentId names the missing scope before brain validation', async () => {
  const hosted = answering(() => ({}));
  const client = await connect(hosted.projects);
  for (const project of ['acme/wine', wine.id]) {
    expect(
      (
        await client.callTool({
          name: 'read_asset',
          arguments: { brain: project, reference: 'chart.png' },
        })
      ).structuredContent,
    ).toMatchObject({
      error: {
        code: 'invalid-arguments',
        retryable: false,
        message:
          "reference requires documentId. Supply the id that shared_with_me lookup returns for the document's full path, or the `id` that shared_with_me list_my_shared gives for a document shared with you.",
      },
    });
  }
  expect(hosted.calls).toEqual([]);
});

test('scoped read_asset reports the documented asset-not-found code', async () => {
  const client = await connect({
    list: async () => {
      throw new Error('No brain discovery');
    },
    call: async () => {
      throw new Error('No brain fallback');
    },
    callApi: async () => {
      const error = new ORPCError('NOT_FOUND', {
        data: { type: 'urn:openknowledge:error:asset-not-found' },
      });
      error.defined = true;
      throw error;
    },
  });
  expect(
    (
      await client.callTool({
        name: 'read_asset',
        arguments: {
          brain: wine.id,
          documentId: '22222222-2222-4222-8222-222222222222',
          reference: 'missing.png',
        },
      })
    ).structuredContent,
  ).toMatchObject({ error: { code: 'asset-not-found', retryable: false } });
});
