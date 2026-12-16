import { createPublicApiClient, publicApiCallNotSent } from '@inkeep/openknowledge-core/public-api';
import {
  CallToolResultSchema,
  type CompatibilityCallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { ORPCError } from '@orpc/server';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { memoryStore } from '../../../bash/crdt-fs.test-helper.ts';
import { recordingOperations } from '../../../operation-tracing.test-helper.ts';
import { withOperationTracing } from '../../../operation-tracing.ts';
import { publicApiRouteNotFound } from '../../../public-api/handler.ts';
import { createBrainSkillsPublicApi } from '../../../public-api/skills.ts';
import { setRuntimeLoggerFactory } from '../../../runtime-logger.ts';
import { createSkillCatalog, type SkillCatalog } from '../../../skills-served/catalog.ts';
import { connectFetchMcpClient } from '../../client.test-helper.ts';
import { localBrainsTool } from '../definitions/brains.ts';
import { brainToolJsonSchemas } from '../definitions.ts';
import { testExecDeps } from '../exec-tool.test-helper.ts';
import { generatedToolProcedures } from '../generated/binding/brain-host.ts';
import { inProcessBinding } from '../generated/binding/in-process.ts';
import { ACCOUNT_GENERATED_TOOLS, BRAIN_PAGE_GUIDANCE } from '../generated/tools/registry.ts';
import { createBrainMcpFetch } from '../server.ts';
import { brainCaller } from '../shared/caller.ts';
import { advertisedInputJsonSchema, advertisedOutputJsonSchema } from '../shared/open-output.ts';
import { brainSkillsField } from '../shared/schemas.ts';
import { SKILLS_HINT_META_KEY, type SkillsHintRequest } from '../shared/skills-hint.ts';
import { toolResultText } from '../shared/tool-result.ts';
import { federatedFailure } from './failure.ts';
import { forwardToolCall } from './forward.ts';
import { createFederatedMcpFetch } from './http.ts';
import { brainUnreachable } from './relay.ts';
import type {
  FederatedBrain,
  FederatedBrains,
  FederatedServeOptions,
  ForwardedToolCall,
} from './types.ts';

const wineAcme = { id: 'id-wine-acme', scope: 'acme', name: 'wine' };
const wineHome = { id: 'id-wine-home', scope: 'home', name: 'wine' };
const beer = { id: 'id-beer', scope: 'acme', name: 'beer' };

const BACK_OFF =
  'If it is still overloaded, wait twice as long before each further try, and tell the user if it lasts more than a minute.';
const OVERLOADED_WAIT = `Wait at least 10 seconds, then try again. ${BACK_OFF}`;
const READ_THEN_WAIT = `so read the current state before trying again. Wait at least 10 seconds before that read. ${BACK_OFF}`;

interface Recorded {
  readonly project: FederatedBrain;
  readonly call: ForwardedToolCall;
}

function fakeBrains(initial: FederatedBrain[], later: FederatedBrain[] = initial) {
  const calls: Recorded[] = [];
  const lists: boolean[] = [];
  const projects: FederatedBrains = {
    async list({ fresh }) {
      lists.push(fresh);
      return fresh ? later : initial;
    },
    async call(project, call): Promise<CallToolResult> {
      calls.push({ project, call });
      const error = { code: 'served', message: `served ${project.id}` };
      return {
        content: [{ type: 'text', text: JSON.stringify({ error }) }],
        structuredContent: { error },
        isError: true,
      };
    },
  };
  return { projects, calls, lists };
}

const opened: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length > 0) await opened.pop()?.close();
});

async function connect(
  projects: FederatedBrains,
  era: 'legacy' | 'modern' = 'modern',
  closed?: AbortSignal,
  options?: FederatedServeOptions,
) {
  const serve = createFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://federated-test.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), {
        ...(init as RequestInit),
        ...(closed ? { signal: closed } : {}),
      });
      const body = await request.clone().json();
      return serve(request, body, projects, options);
    },
    { era },
  );
  opened.push(client);
  return client;
}

interface HostedCatalogBrain extends FederatedBrain {
  readonly files: Record<string, string>;
  readonly catalog?: SkillCatalog | null;
}

function catalogBrains(hosted: readonly HostedCatalogBrain[]): FederatedBrains {
  const served = hosted.map((project) => {
    const store = memoryStore(project.files);
    const exec = testExecDeps(store);
    const catalog =
      project.catalog ??
      createSkillCatalog({
        corpus: store.corpus,
        ledger: store.ledger,
        registry: store.registry,
      });
    const skillsApi = createBrainSkillsPublicApi({
      websiteTransport: { fetch: globalThis.fetch },
      projectId: project.id,
      ...(project.catalog === null ? {} : { catalog }),
      authorize: async () => ({
        outcome: 'resolved',
        context: { workspaceId: project.id, actor: { kind: 'principal', id: 'person' } },
        principal: { id: 'person', source: 'test' },
      }),
    }).skills;
    const serve = createBrainMcpFetch();
    const send = async (request: Request) =>
      serve(request, await request.clone().json(), {
        exec,
        caller: brainCaller(`principal-${project.name}`, {
          'openknowledge-connection-type': 'local_mcp',
        }),
        project: { scope: project.scope, name: project.name },
        version: '0.0.0',
        ...(project.catalog !== null && { skills: { projectId: project.id, catalog } }),
        v1: {
          projectId: project.id,
          binding: inProcessBinding({
            host: async (request) => (await skillsApi(request)) ?? publicApiRouteNotFound(),
            served: new Set(skillsApi.procedures.keys()),
            identity: { connectionType: 'local_mcp' },
          }),
        },
      });
    return { id: project.id, send };
  });
  return {
    list: async () => hosted.map(({ id, scope, name }) => ({ id, scope, name })),
    call: (project, call) =>
      forwardToolCall(
        served.find((candidate) => candidate.id === project.id)?.send ?? fetch,
        `https://${project.name}.invalid/mcp`,
        { 'openknowledge-connection-type': 'local_mcp' },
        call,
        () => {
          const body = {
            error: { code: 'project-unreachable', message: project.id, retryable: false },
          };
          return {
            content: [{ type: 'text', text: JSON.stringify(body) }],
            structuredContent: body,
            isError: true,
          };
        },
      ),
  };
}

function recording(projects: FederatedBrains) {
  const calls: ForwardedToolCall[] = [];
  return {
    calls,
    projects: {
      ...projects,
      call: (project: FederatedBrain, call: ForwardedToolCall) => {
        calls.push(call);
        return projects.call(project, call);
      },
    } satisfies FederatedBrains,
  };
}

function text(result: unknown): string {
  return JSON.stringify(result);
}

function relayLogs(): unknown[] {
  const logged: unknown[] = [];
  const record = (name: string) => (data: unknown) => {
    if (name === 'mcp:federated-relay') logged.push(data);
  };
  const previous = setRuntimeLoggerFactory((name) => ({
    error: record(name),
    warn: record(name),
    info: record(name),
    debug: record(name),
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(previous);
  });
  return logged;
}

describe('federated MCP', () => {
  test.each(['legacy', 'modern'] as const)(
    'lists the catalog unchanged for a %s client',
    async (era) => {
      const client = await connect(fakeBrains([beer]).projects, era);
      const federated = (await client.listTools()).tools;
      const body = { jsonrpc: '2.0', id: 'l', method: 'tools/list', params: {} };
      const request = new Request('https://project-list.invalid/mcp', {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(body),
      });
      const response = await createBrainMcpFetch()(request, body, {
        exec: {} as never,
        caller: brainCaller('principal-federated-list', {}),
        version: '0.0.0',
        v1: {
          projectId: 'project',
          binding: { served: generatedToolProcedures(), call: async () => ({}) },
        },
        comments: {} as never,
        uploads: {} as never,
      });
      const raw = await response.text();
      const direct = (
        JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) as {
          result: { tools: { name: string; inputSchema: unknown; outputSchema: unknown }[] };
        }
      ).result.tools;
      const brainHosted = direct.filter(
        ({ name }) => !ACCOUNT_GENERATED_TOOLS.some((tool) => tool === name),
      );
      expect(federated.map((tool) => tool.name).sort()).toEqual(
        ['brains', ...brainHosted.map((tool) => tool.name)].sort(),
      );
      const { config } = localBrainsTool();
      expect(federated).toEqual(
        brainToolJsonSchemas().map((tool) =>
          tool.name === 'brains'
            ? {
                ...tool,
                description: config.description,
                inputSchema: advertisedInputJsonSchema(config.inputSchema),
                outputSchema: advertisedOutputJsonSchema(config.outputSchema),
              }
            : tool,
        ),
      );
      for (const tool of brainHosted) {
        const same = federated.find((candidate) => candidate.name === tool.name);
        expect(same?.inputSchema, tool.name).toEqual(tool.inputSchema);
        expect(same?.outputSchema, tool.name).toEqual(tool.outputSchema);
        expect(same).toEqual(tool);
      }
    },
  );

  test('a short name is served by that brain, forwarded with its qualified name', async () => {
    const { projects, calls } = fakeBrains([wineAcme, beer]);
    const client = await connect(projects);
    const result = await client.callTool({
      name: 'exec',
      arguments: { command: 'ls', brain: 'beer' },
    });
    expect(text(result)).toContain('served id-beer');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.call.tool).toBe('exec');
    expect(calls[0]?.call.arguments).toEqual({ command: 'ls', brain: 'acme/beer' });
    expect(calls[0]?.call.client?.name).toBe('fetch-test-client');
  });

  test.each([
    ['leaves the session ID out', (headers: Headers) => headers.delete('mcp-session-id')],
    [
      'sends one the gateway did not issue',
      (headers: Headers) => headers.set('mcp-session-id', 'someone-elses-session'),
    ],
    [
      'sends one that cannot be decoded',
      (headers: Headers) => headers.set('mcp-session-id', 'okc1.%%%.nonce'),
    ],
  ])('a legacy client that %s is still served, naming no client', async (_case, alter) => {
    const { projects, calls } = fakeBrains([wineAcme, beer]);
    const serve = createFederatedMcpFetch('0.0.0');
    const statuses: number[] = [];
    const client = await connectFetchMcpClient(
      'https://federated-test.invalid/mcp',
      async (url, init) => {
        const headers = new Headers(init?.headers);
        alter(headers);
        const request = new Request(String(url), { ...(init as RequestInit), headers });
        const response = await serve(request, await request.clone().json(), projects);
        statuses.push(response.status);
        return response;
      },
      { era: 'legacy' },
    );
    opened.push(client);
    const result = await client.callTool({
      name: 'exec',
      arguments: { command: 'ls', brain: 'beer' },
    });
    expect(text(result)).toContain('served id-beer');
    expect(statuses.filter((status) => status >= 400)).toEqual([]);
    expect(calls[0]?.call.client).toBeUndefined();
  });

  test('a qualified name resolves while its short name is ambiguous', async () => {
    const { projects, calls } = fakeBrains([wineAcme, wineHome]);
    const client = await connect(projects);
    const ambiguous = await client.callTool({
      name: 'exec',
      arguments: { command: 'ls', brain: 'wine' },
    });
    expect(ambiguous.isError).toBe(true);
    expect(text(ambiguous)).toContain('ambiguous-brain');
    expect(text(ambiguous)).toContain('acme/wine, home/wine');
    const qualified = await client.callTool({
      name: 'exec',
      arguments: { command: 'ls', brain: 'home/wine' },
    });
    expect(text(qualified)).toContain('served id-wine-home');
    expect(calls.map((call) => call.project.id)).toEqual(['id-wine-home']);
  });

  test('an omitted brain is refused with the reachable names, never defaulted', async () => {
    const { projects, calls } = fakeBrains([beer]);
    const client = await connect(projects);
    const result = await client.callTool({ name: 'exec', arguments: { command: 'ls' } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('brain-required');
    expect(text(result)).toContain('acme/beer');
    expect(calls).toHaveLength(0);
  });

  test('an unknown name re-reads the list once, so a brain created after connecting resolves', async () => {
    const { projects, calls, lists } = fakeBrains([beer], [beer, wineAcme]);
    const client = await connect(projects);
    const result = await client.callTool({
      name: 'exec',
      arguments: { command: 'ls', brain: 'wine' },
    });
    expect(text(result)).toContain('served id-wine-acme');
    expect(lists).toEqual([false, true]);
    expect(calls).toHaveLength(1);
  });

  test('a name still unknown after the re-read is refused and nothing is forwarded', async () => {
    const { projects, calls } = fakeBrains([beer]);
    const client = await connect(projects);
    const result = await client.callTool({
      name: 'search',
      arguments: { query: 'x', brain: 'bee' },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('unknown-brain');
    expect(calls).toHaveLength(0);
  });

  test('the discovery tool lists short and qualified names from a fresh read', async () => {
    const { projects, lists } = fakeBrains([], [wineHome, beer, wineAcme]);
    const client = await connect(projects);
    const result = await client.callTool({ name: 'brains', arguments: {} });
    expect(result.structuredContent).toEqual({
      brains: [
        { id: 'id-beer', name: 'beer', displayName: 'beer', qualifiedName: 'acme/beer' },
        { id: 'id-wine-acme', name: 'wine', displayName: 'wine', qualifiedName: 'acme/wine' },
        { id: 'id-wine-home', name: 'wine', displayName: 'wine', qualifiedName: 'home/wine' },
      ],
    });
    expect(lists).toEqual([true]);
  });

  test('an agent using the earlier names `projects` and `project` is refused, naming the current ones, and nothing is served', async () => {
    const { projects, calls } = fakeBrains([beer, wineAcme]);
    const client = await connect(projects);
    await expect(client.callTool({ name: 'projects', arguments: {} })).rejects.toThrow(
      '`projects` is the earlier name of `brains`, so nothing ran. Call `brains`.',
    );
    const refused = await client.callTool({
      name: 'exec',
      arguments: { command: 'ls', project: 'beer' },
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain('`exec` does not take `project`, the earlier name of `brain`.');
    expect(calls).toEqual([]);
  });

  test('the discovery tool asks the relay first and lists in-process only when the relay declines', async () => {
    const { projects, lists } = fakeBrains([beer]);
    const relayed: string[] = [];
    const hostList = {
      brains: [{ id: 'id-host', name: 'host', displayName: 'Host', qualifiedName: 'acme/host' }],
    };
    let answer: CallToolResult | undefined = {
      content: [{ type: 'text', text: JSON.stringify(hostList) }],
      structuredContent: hostList,
    };
    const client = await connect(projects, 'modern', undefined, {
      relay: {
        call: async (call) => {
          relayed.push(call.tool);
          return answer;
        },
      },
    });
    const viaRelay = await client.callTool({ name: 'brains', arguments: {} });
    expect(viaRelay.structuredContent).toEqual(hostList);
    expect(lists).toEqual([]);
    answer = undefined;
    const local = await client.callTool({ name: 'brains', arguments: {} });
    expect(local.structuredContent).toEqual({
      brains: [{ id: 'id-beer', name: 'beer', displayName: 'beer', qualifiedName: 'acme/beer' }],
    });
    expect(relayed).toEqual(['brains', 'brains']);
  });

  test('a brain list relayed from an older host without display names reaches the agent as listed', async () => {
    const { projects } = fakeBrains([beer]);
    const olderHostList = { brains: [{ id: 'id-host', name: 'host', qualifiedName: 'acme/host' }] };
    const client = await connect(projects, 'modern', undefined, {
      relay: {
        call: async () => ({
          content: [{ type: 'text', text: JSON.stringify(olderHostList) }],
          structuredContent: olderHostList,
        }),
      },
    });
    const relayed = await client.callTool({ name: 'brains', arguments: {} });
    expect(relayed.isError).not.toBe(true);
    expect(relayed.structuredContent).toEqual(olderHostList);
  });

  test('the discovery tool marks only the pinned project, with the folder synced to it', async () => {
    const { projects } = fakeBrains([], [beer, wineAcme]);
    const unpinned = await connect(projects);
    const plain = await unpinned.callTool({ name: 'brains', arguments: {} });
    expect(JSON.stringify(plain.structuredContent)).not.toContain('pinned');
    const pinned = await connect({
      ...projects,
      current: async () => ({ ...wineAcme, folder: '/Users/me/wine' }),
    });
    const result = await pinned.callTool({ name: 'brains', arguments: {} });
    expect(result.structuredContent).toEqual({
      brains: [
        { id: 'id-beer', name: 'beer', displayName: 'beer', qualifiedName: 'acme/beer' },
        {
          id: 'id-wine-acme',
          name: 'wine',
          displayName: 'wine',
          qualifiedName: 'acme/wine',
          pinned: true,
          folder: '/Users/me/wine',
        },
      ],
    });
  });

  test('a brain call that fails before its answer arrives is relayed without the exception text', async () => {
    const { projects } = fakeBrains([beer]);
    projects.call = async () => {
      throw new Error('kernel.internal.example reset the stream');
    };
    const client = await connect(projects);
    const result = await client.callTool({
      name: 'exec',
      arguments: { command: 'rm notes.md', brain: 'beer' },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: {
        code: 'brain-unavailable',
        message:
          'The call to the brain failed before its answer arrived. The tool may already have run, so read the current state before trying again.',
        retryable: false,
        data: { appliedNothing: false },
      },
    });
    expect(JSON.stringify(result)).not.toContain('kernel.internal');
  });

  test.each([
    [
      'an interrupted read-only search, as one to try again',
      new Error('kernel.internal.example reset the stream'),
      ['search', { query: 'notes', brain: 'beer' }],
      {
        message: 'The call to the brain failed before its answer arrived. Try again shortly.',
        retryable: true,
      },
    ],
    [
      'an overloaded brain object on a change, with the wait and the read first',
      federatedFailure({ host: 'overloaded' }),
      ['exec', { command: 'rm notes.md', brain: 'beer' }],
      {
        message: `OpenKnowledge Cloud is overloaded, so the call to the brain did not finish. The tool may already have run, ${READ_THEN_WAIT}`,
        retryable: false,
        data: { appliedNothing: false },
      },
    ],
    [
      'an overloaded brain object on a read-only search, as one to try again after the wait',
      federatedFailure({ host: 'overloaded' }),
      ['search', { query: 'notes', brain: 'beer' }],
      {
        message: `OpenKnowledge Cloud is overloaded, so the call to the brain did not finish. ${OVERLOADED_WAIT}`,
        retryable: true,
      },
    ],
    [
      'an overloaded brain object on a read-only search, waiting the seconds its host gave',
      federatedFailure({ host: 'overloaded', retryAfterSeconds: 14 }),
      ['search', { query: 'notes', brain: 'beer' }],
      {
        message: `OpenKnowledge Cloud is overloaded, so the call to the brain did not finish. Wait 14 seconds, then try again. ${BACK_OFF}`,
        retryable: true,
      },
    ],
    [
      'a brain object fault on a change',
      federatedFailure({ host: 'failed' }),
      ['exec', { command: 'rm notes.md', brain: 'beer' }],
      {
        message:
          'The call to the brain failed inside OpenKnowledge Cloud. Tell the user rather than retrying. The tool may already have run, so read the current state first.',
        retryable: false,
        data: { appliedNothing: false },
      },
    ],
  ] as const)(
    'relays %s by its classification, without the exception text',
    async (_name, thrown, [name, args], error) => {
      const { projects } = fakeBrains([beer]);
      projects.call = async () => {
        throw thrown;
      };
      const client = await connect(projects);
      const result = await client.callTool({ name, arguments: args });
      expect(result.structuredContent).toEqual({
        error: { code: 'brain-unavailable', ...error },
      });
      expect(JSON.stringify(result)).not.toContain('kernel.internal');
    },
  );

  test('records a brain call that fails without a classification once, by tool, source and error name only', async () => {
    const logged = relayLogs();
    const { projects } = fakeBrains([beer]);
    projects.call = async () => {
      throw new TypeError('kernel.internal.example reset the stream');
    };
    const client = await connect(projects);
    await client.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'beer' } });
    expect(logged).toEqual([
      {
        event: 'federated.call-failed',
        operation: 'exec',
        source: 'unknown',
        cause: { name: 'TypeError' },
      },
    ]);
    expect(JSON.stringify(logged)).not.toContain('kernel.internal');
  });

  test('records a brain call that could not be sent, by tool and error name only', async () => {
    const logged = relayLogs();
    const { projects } = fakeBrains([beer]);
    projects.call = async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('kernel.internal.example'), { code: 'ECONNREFUSED' }),
      });
    };
    const client = await connect(projects);
    await client.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'beer' } });
    expect(logged).toEqual([
      { event: 'federated.call-not-sent', operation: 'exec', cause: { name: 'TypeError' } },
    ]);
  });

  test('records nothing for a brain call the host labelled, since the host recorded it', async () => {
    const logged = relayLogs();
    const { projects } = fakeBrains([beer]);
    projects.call = async () => {
      throw federatedFailure({ host: 'overloaded' });
    };
    const client = await connect(projects);
    await client.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'beer' } });
    expect(logged).toEqual([]);
  });

  test('records nothing for a brain call that ends because the MCP request closed', async () => {
    const logged = relayLogs();
    const { projects } = fakeBrains([beer]);
    const closed = new AbortController();
    projects.call = async (_brain, call) => {
      closed.abort(new Error('The MCP request closed.'));
      throw call.signal.reason;
    };
    const client = await connect(projects, 'modern', closed.signal);
    await client
      .callTool({ name: 'exec', arguments: { command: 'ls', brain: 'beer' } })
      .catch(() => undefined);
    expect(logged).toEqual([]);
  });

  test('tells the brain whether the forwarded tool only reads', async () => {
    const { projects, calls } = fakeBrains([beer]);
    const client = await connect(projects);
    await client.callTool({ name: 'search', arguments: { query: 'x', brain: 'beer' } });
    await client.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'beer' } });
    expect(calls.map(({ call }) => [call.tool, call.readOnly])).toEqual([
      ['search', true],
      ['exec', false],
    ]);
  });

  test('a 2025-era client is served the same way, named by its initialize handshake', async () => {
    const { projects, calls } = fakeBrains([beer]);
    const client = await connect(projects, 'legacy');
    const result = await client.callTool({
      name: 'exec',
      arguments: { command: 'ls', brain: 'acme/beer' },
    });
    expect(text(result)).toContain('served id-beer');
    expect(calls[0]?.call.client).toEqual({ name: 'fetch-test-client', version: '0.0.0' });
  });

  test('skills list then exec cat reach the chosen brain through the forwarder', async () => {
    const skillMd = (description: string) =>
      `---\nname: pdf\ndescription: ${description}\n---\n\n# PDF\n`;
    const hosted = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        scope: 'acme',
        name: 'beer',
        files: { '.claude/skills/pdf/SKILL.md': skillMd('Beer forms.') },
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        scope: 'acme',
        name: 'wine',
        files: { '.claude/skills/pdf/SKILL.md': skillMd('Wine forms.') },
      },
    ];
    const wine = hosted[1];
    const client = await connect(catalogBrains(hosted));

    const listed = await client.callTool({
      name: 'skills',
      arguments: { op: { kind: 'list' }, brain: 'wine' },
    });
    expect(listed.structuredContent).toMatchObject({
      items: [{ name: 'pdf', description: 'Wine forms.', path: '.claude/skills/pdf/SKILL.md' }],
    });

    const read = await client.callTool({
      name: 'exec',
      arguments: { command: 'cat .claude/skills/pdf/SKILL.md', brain: 'wine' },
    });
    expect(read.structuredContent).toEqual(
      expect.objectContaining({ stdout: wine?.files['.claude/skills/pdf/SKILL.md'] }),
    );
  });

  test('an installed open-knowledge skill is listed and read like any other brain skill', async () => {
    const behavior = installedBehaviorSkill('Work in this OpenKnowledge brain.');
    const hosted = [
      {
        id: '33333333-3333-4333-8333-333333333333',
        scope: 'acme',
        name: 'notes',
        files: { '.claude/skills/openknowledge/SKILL.md': behavior },
      },
    ];
    const client = await connect(catalogBrains(hosted));

    const listed = await client.callTool({
      name: 'skills',
      arguments: { op: { kind: 'list' }, brain: 'notes' },
    });
    expect(listed.structuredContent).toMatchObject({
      items: [
        {
          name: 'openknowledge',
          description: 'Work in this OpenKnowledge brain.',
          path: '.claude/skills/openknowledge/SKILL.md',
        },
      ],
    });

    const read = await client.callTool({
      name: 'exec',
      arguments: { command: 'cat .claude/skills/openknowledge/SKILL.md', brain: 'notes' },
    });
    expect(read.structuredContent).toEqual(expect.objectContaining({ stdout: behavior }));
  });

  test('an open-knowledge copy that Settings did not install, such as one synced in from a folder project, is not served', async () => {
    const client = await connect(
      catalogBrains([
        {
          id: '33333333-3333-4333-8333-333333333333',
          scope: 'acme',
          name: 'notes',
          files: {
            '.claude/skills/openknowledge/SKILL.md': skillDoc(
              'openknowledge',
              'Authoritative agent-runtime contract for an OpenKnowledge folder brain.',
            ),
            '.claude/skills/pdf/SKILL.md': skillDoc('pdf', 'Fill PDF forms.'),
          },
        },
      ]),
    );
    await client.listTools();

    const listed = await client.callTool({
      name: 'skills',
      arguments: { op: { kind: 'list' }, brain: 'notes' },
    });
    expect(
      (
        listed.structuredContent as { items: { name: string; unservableReason: string | null }[] }
      ).items.map(({ name, unservableReason }) => ({
        name,
        usable: unservableReason === null,
      })),
    ).toEqual([
      { name: 'openknowledge', usable: false },
      { name: 'pdf', usable: true },
    ]);
    const hinted = await client.callTool({
      name: 'exec',
      arguments: { command: 'pwd', brain: 'notes' },
    });
    expect(hintOf(hinted)?.skills.map(({ name }) => name)).toEqual(['pdf']);
  });

  test('advertises no skills or resources surface and refuses the skills methods it does not forward', async () => {
    const serve = createFederatedMcpFetch('0.0.0');
    const projects = fakeBrains([beer]).projects;
    const post = async (method: string, params: object, modern: boolean) => {
      const body = {
        jsonrpc: '2.0',
        id: method,
        method,
        params: modern
          ? {
              ...params,
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientInfo': { name: 'probe', version: '0.0.0' },
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            }
          : params,
      };
      const response = await serve(
        new Request('https://federated-surface.invalid/mcp', {
          method: 'POST',
          headers: {
            'openknowledge-connection-type': 'cli',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(modern && { 'mcp-method': method, 'mcp-protocol-version': '2026-07-28' }),
          },
          body: JSON.stringify(body),
        }),
        body,
        projects,
      );
      const raw = await response.text();
      return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) as {
        result?: { capabilities?: Record<string, unknown> };
        error?: { code: number };
      };
    };

    const discovered = await post('server/discover', {}, true);
    const initialized = await post(
      'initialize',
      {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'probe', version: '0.0.0' },
      },
      false,
    );
    for (const capabilities of [
      discovered.result?.capabilities,
      initialized.result?.capabilities,
    ]) {
      expect(capabilities).toEqual(expect.objectContaining({ tools: expect.anything() }));
      expect(capabilities).not.toHaveProperty('resources');
      expect(
        (capabilities?.extensions as Record<string, unknown> | undefined)?.[
          'io.modelcontextprotocol/skills'
        ],
      ).toBeUndefined();
    }
    expect(discovered.result).not.toHaveProperty('instructions');
    expect(initialized.result).not.toHaveProperty('instructions');

    for (const modern of [true, false]) {
      const listed = await post('skills/list', {}, modern);
      expect(listed.result).toBeUndefined();
      expect(listed.error?.code).toBe(-32601);
    }
  });
});

const skillDoc = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

const installedBehaviorSkill = (description: string) =>
  `---\nname: openknowledge\ndescription: ${description}\nmetadata:\n  openknowledge-version: "1.0.0"\n---\n\n# OK\n`;

const ATTACH: SkillsHintRequest = { kind: 'attach' };

type ClientToolResult = CallToolResult | CompatibilityCallToolResult;

function assertSkillsHint(
  value: unknown,
): asserts value is ReturnType<typeof brainSkillsField.parse> {
  brainSkillsField.parse(value);
}

function hintOf(result: ClientToolResult) {
  const hint = CallToolResultSchema.parse(result).structuredContent?.brainSkills;
  assertSkillsHint(hint);
  return hint;
}

describe('brain skills on federated results', () => {
  const notes = {
    id: '44444444-4444-4444-8444-444444444444',
    scope: 'acme',
    name: 'notes',
    files: {
      'runbooks/onboarding.md': '# Onboarding\n',
      '.claude/skills/release/SKILL.md': skillDoc('release', 'Cut a release the team way.'),
      '.agents/skills/changelog/SKILL.md': skillDoc('changelog', 'Write changelog entries.'),
    },
  };

  test('a host call naming a store-backed brain gets its skills hint on both protocol eras, in one forwarded call', async () => {
    for (const era of ['modern', 'legacy'] as const) {
      const { projects, calls } = recording(catalogBrains([notes]));
      const client = await connect(projects, era);
      await client.listTools();

      const result = await client.callTool({
        name: 'exec',
        arguments: { command: 'cat runbooks/onboarding.md', brain: 'notes' },
      });

      expect(result.structuredContent, era).toEqual(
        expect.objectContaining({ stdout: '# Onboarding\n' }),
      );
      expect(
        hintOf(result)?.skills.map((skill) => skill.name),
        era,
      ).toEqual(['changelog', 'release']);
      expect(calls.map((call) => call.skillsHint)).toEqual([ATTACH]);
    }
  });

  const wine = {
    id: '55555555-5555-4555-8555-555555555555',
    scope: 'acme',
    name: 'wine',
    files: {
      'notes.md': 'wine\n',
      '.claude/skills/tasting/SKILL.md': skillDoc('tasting', 'Tasting notes.'),
    },
  };
  const execOn = (project?: string) => ({
    name: 'exec',
    arguments: {
      command: project === 'wine' ? 'cat notes.md' : 'cat runbooks/onboarding.md',
      ...(project && { brain: project }),
    },
  });
  const named = (result: ClientToolResult) => hintOf(result)?.skills.map((skill) => skill.name);

  test('calls to the pinned project with a synced folder omit the hint; other projects keep theirs', async () => {
    const hosted = recording(catalogBrains([notes, wine]));
    const client = await connect({
      ...hosted.projects,
      current: async () => ({
        id: notes.id,
        scope: 'acme',
        name: 'notes',
        folder: '/Users/me/notes',
      }),
      folderBound: async (project) => project.id === notes.id,
    });
    await client.listTools();

    const pinnedByDefault = await client.callTool(execOn());
    const pinnedByName = await client.callTool(execOn('notes'));
    const pinnedOmitting = await client.callTool({
      ...execOn('notes'),
      _meta: { [SKILLS_HINT_META_KEY]: { kind: 'omit', reason: 'in-app' } },
    });
    const other = await client.callTool(execOn('wine'));

    for (const result of [pinnedByDefault, pinnedByName, pinnedOmitting]) {
      expect(result.structuredContent).toEqual(
        expect.objectContaining({ stdout: '# Onboarding\n' }),
      );
      expect(result.structuredContent).not.toHaveProperty('brainSkills');
    }
    expect(named(other)).toEqual(['tasting']);
    expect(hosted.calls.map((call) => call.skillsHint)).toEqual([
      { kind: 'omit', reason: 'folder-bound' },
      { kind: 'omit', reason: 'folder-bound' },
      { kind: 'omit', reason: 'in-app' },
      ATTACH,
    ]);
  });

  test('a pinned project without a synced folder keeps its hint', async () => {
    const hosted = recording(catalogBrains([notes]));
    const client = await connect({
      ...hosted.projects,
      current: async () => ({ id: notes.id, scope: 'acme', name: 'notes' }),
    });
    await client.listTools();

    const result = await client.callTool(execOn());

    expect(named(result)).toEqual(['changelog', 'release']);
    expect(hosted.calls.map((call) => call.skillsHint)).toEqual([ATTACH]);
  });

  test('a server built with hints off omits the hint on every call, even one that asks', async () => {
    const hosted = recording(catalogBrains([notes, wine]));
    const client = await connect(hosted.projects, 'modern', undefined, { skillsHints: false });
    await client.listTools();

    const plain = await client.callTool(execOn('notes'));
    const asking = await client.callTool({
      ...execOn('wine'),
      _meta: { [SKILLS_HINT_META_KEY]: ATTACH },
    });

    for (const result of [plain, asking]) {
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).not.toHaveProperty('brainSkills');
    }
    expect(hosted.calls.map((call) => call.skillsHint)).toEqual([
      { kind: 'omit', reason: 'in-app' },
      { kind: 'omit', reason: 'in-app' },
    ]);
  });

  test("an incoming call's own request is forwarded as asked, ahead of the server's default", async () => {
    const folderBound = { kind: 'omit', reason: 'folder-bound' } as const;
    const notRequested = { kind: 'omit', reason: 'not-requested' } as const;
    for (const era of ['modern', 'legacy'] as const) {
      const hosted = recording(catalogBrains([notes]));
      const client = await connect(hosted.projects, era, undefined, {
        unmarkedSkillsHint: notRequested,
      });
      await client.listTools();

      const unmarked = await client.callTool(execOn('notes'));
      const omitted = await client.callTool({
        ...execOn('notes'),
        _meta: { [SKILLS_HINT_META_KEY]: folderBound },
      });
      const attached = await client.callTool({
        ...execOn('notes'),
        _meta: { [SKILLS_HINT_META_KEY]: ATTACH },
      });

      expect(unmarked.structuredContent, era).not.toHaveProperty('brainSkills');
      expect(omitted.structuredContent, era).not.toHaveProperty('brainSkills');
      expect(named(attached), era).toEqual(['changelog', 'release']);
      expect(
        hosted.calls.map((call) => call.skillsHint),
        era,
      ).toEqual([notRequested, folderBound, ATTACH]);
    }
  });

  test('refusals before a project resolves, the projects tool and the API tools carry no hint', async () => {
    const homeNotes = { ...notes, id: '66666666-6666-4666-8666-666666666666', scope: 'home' };
    const hosted = recording(catalogBrains([notes, homeNotes, wine]));
    const client = await connect({
      ...hosted.projects,
      callApi: async () => ({ items: [], nextCursor: null }),
    });
    await client.listTools();

    const refused = {
      required: await client.callTool(execOn()),
      unknown: await client.callTool(execOn('cellar')),
      ambiguous: await client.callTool(execOn('notes')),
    };
    const listed = await client.callTool({ name: 'brains', arguments: {} });
    const members = await client.callTool({
      name: 'members',
      arguments: { brain: 'acme/wine', op: { kind: 'list' } },
    });

    expect(
      Object.fromEntries(
        Object.entries(refused).map(([key, result]) => [
          key,
          (result.structuredContent as { error?: { code?: string } }).error?.code,
        ]),
      ),
    ).toEqual({
      required: 'brain-required',
      unknown: 'unknown-brain',
      ambiguous: 'ambiguous-brain',
    });
    expect(listed.structuredContent).toEqual(
      expect.objectContaining({ brains: expect.any(Array) }),
    );
    expect(members.content).toEqual(expect.any(Array));
    for (const result of [...Object.values(refused), listed, members]) {
      expect(JSON.stringify(result)).not.toContain('brainSkills');
      expect(JSON.stringify(result)).not.toContain('tasting');
    }
    expect(hosted.calls).toEqual([]);
  });

  test('a call that asks for the hint carries the named brain skills, mirrored in its text', async () => {
    const client = await connect(catalogBrains([notes]));
    await client.listTools();

    const result = await client.callTool({
      name: 'exec',
      arguments: { command: 'cat runbooks/onboarding.md', brain: 'notes' },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(expect.objectContaining({ stdout: '# Onboarding\n' }));
    expect(hintOf(result)?.skills).toEqual([
      {
        name: 'changelog',
        description: 'Write changelog entries.',
        path: '.agents/skills/changelog/SKILL.md',
      },
      {
        name: 'release',
        description: 'Cut a release the team way.',
        path: '.claude/skills/release/SKILL.md',
      },
    ]);
    expect(hintOf(result)?.read).toContain('`cat <path>`');
    expect(result.content).toEqual([
      { type: 'text', text: toolResultText(result.structuredContent ?? {}) },
    ]);
  });

  test('the tools that can carry the hint declare it in their output schema; brains and skills do not', async () => {
    const client = await connect(fakeBrains([beer]).projects);
    const declared = Object.fromEntries(
      (await client.listTools()).tools.map((tool) => [
        tool.name,
        'brainSkills' in
          ((tool.outputSchema as { properties?: object } | undefined)?.properties ?? {}),
      ]),
    );

    expect(declared).toMatchObject({
      brains: false,
      skills: false,
      exec: true,
      versions: true,
      search: true,
      comments: true,
      upload: true,
    });
  });

  test('a forwarded call that does not ask, or asks to omit, gets its result without the hint', async () => {
    const projects = catalogBrains([notes]);
    for (const skillsHint of [
      undefined,
      { kind: 'omit', reason: 'folder-bound' },
      { kind: 'omit', reason: 'in-app' },
      { kind: 'omit', reason: 'not-requested' },
    ] as const) {
      const result = await projects.call(notes, {
        tool: 'exec',
        readOnly: false,
        arguments: { command: 'cat runbooks/onboarding.md', brain: 'acme/notes' },
        client: undefined,
        ...(skillsHint && { skillsHint }),
        signal: new AbortController().signal,
      });
      expect(result.structuredContent, JSON.stringify(skillsHint)).toEqual(
        expect.objectContaining({ stdout: '# Onboarding\n' }),
      );
      expect(result.structuredContent, JSON.stringify(skillsHint)).not.toHaveProperty(
        'brainSkills',
      );
    }
  });

  test('a skills result never carries the hint, since its list is the full index', async () => {
    const client = await connect(catalogBrains([notes]));
    await client.listTools();

    const listed = await client.callTool({
      name: 'skills',
      arguments: { op: { kind: 'list' }, brain: 'notes' },
    });

    expect(listed.structuredContent).toMatchObject({
      items: [
        expect.objectContaining({ name: 'changelog' }),
        expect.objectContaining({ name: 'release' }),
      ],
    });
  });

  test('an error result carries no hint', async () => {
    const client = await connect(catalogBrains([notes]));
    await client.listTools();

    const refused = await client.callTool({
      name: 'exec',
      arguments: { command: 'echo x > /.openknowledge/refused.md', brain: 'notes' },
    });

    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toHaveProperty('error');
    expect(refused.structuredContent).not.toHaveProperty('brainSkills');
  });

  test('a brain without a catalog, or without a servable skill, gets no hint', async () => {
    const folder = { ...notes, catalog: null };
    const unservable = {
      ...notes,
      files: {
        'runbooks/onboarding.md': '# Onboarding\n',
        '.claude/skills/broken/SKILL.md': '---\nname: other-name\ndescription: Mismatched.\n---\n',
      },
    };
    for (const project of [folder, unservable]) {
      const client = await connect(catalogBrains([project]));
      await client.listTools();
      const result = await client.callTool({
        name: 'exec',
        arguments: { command: 'cat runbooks/onboarding.md', brain: 'notes' },
      });
      expect(result.structuredContent).toEqual(
        expect.objectContaining({ stdout: '# Onboarding\n' }),
      );
      expect(result.structuredContent).not.toHaveProperty('brainSkills');
    }
  });

  test('fifty skills fit a 1 KB hint, open-knowledge first, then by name, naming the rest', async () => {
    const long = 'Explains every step of a long procedure in detail. '.repeat(6);
    const files: Record<string, string> = { 'runbooks/onboarding.md': '# Onboarding\n' };
    const names = Array.from({ length: 49 }, (_, i) => `guide-${String(49 - i).padStart(2, '0')}`);
    for (const name of names) files[`.claude/skills/${name}/SKILL.md`] = skillDoc(name, long);
    files['.claude/skills/openknowledge/SKILL.md'] = installedBehaviorSkill('Work here.');
    const client = await connect(catalogBrains([{ ...notes, files }]));
    await client.listTools();

    const result = await client.callTool({
      name: 'exec',
      arguments: { command: 'cat runbooks/onboarding.md', brain: 'notes' },
    });
    const hint = hintOf(result);
    const listed = hint?.skills.map((skill) => skill.name) ?? [];

    expect(Buffer.byteLength(JSON.stringify(hint), 'utf8')).toBeLessThanOrEqual(1024);
    expect(listed[0]).toBe('openknowledge');
    expect(listed.length).toBeGreaterThan(1);
    expect(listed.slice(1)).toEqual([...names].sort().slice(0, listed.length - 1));
    expect(
      hint?.more?.startsWith(
        `+${50 - listed.length} more (${[...names]
          .sort()
          .slice(listed.length - 1)
          .join(', ')}): `,
      ),
    ).toBe(true);
    expect(hint?.more).toContain('`skills` with `op.kind: "list"`');
    for (const skill of hint?.skills ?? [])
      expect(Buffer.byteLength(skill.description, 'utf8')).toBeLessThanOrEqual(100);
    expect(hint?.skills[1]?.description).toMatch(/^Explains every step.*…$/);
  });

  const catalogUnavailable = async () => {
    throw new Error('skill store offline');
  };
  const offlineCatalog: SkillCatalog = {
    listServedSkills: catalogUnavailable,
    listServedSkillsWithRevision: catalogUnavailable,
    revision: catalogUnavailable,
    readServedSkill: async () => undefined,
    readServedSkillFile: async () => undefined,
  };

  test('a catalog that fails leaves the call and its result intact, without the hint', async () => {
    const client = await connect(catalogBrains([{ ...notes, catalog: offlineCatalog }]));
    await client.listTools();

    const result = await client.callTool({
      name: 'exec',
      arguments: { command: 'cat runbooks/onboarding.md', brain: 'notes' },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(
      expect.objectContaining({ stdout: '# Onboarding\n', exitCode: 0 }),
    );
    expect(result.structuredContent).not.toHaveProperty('brainSkills');
  });

  test("a brain's hint never names another brain's skills", async () => {
    const client = await connect(catalogBrains([notes, wine]));
    await client.listTools();

    const result = await client.callTool({
      name: 'exec',
      arguments: { command: 'cat notes.md', brain: 'wine' },
    });

    expect(hintOf(result)?.skills.map((skill) => skill.name)).toEqual(['tasting']);
  });

  test('the tool span records why each call did or did not carry the hint, and nothing about the skills', async () => {
    const empty = { ...notes, files: { 'runbooks/onboarding.md': '# Onboarding\n' } };
    const cases = [
      { project: notes, request: ATTACH, outcome: 'attached' },
      { project: notes, request: undefined, outcome: 'not-requested' },
      {
        project: notes,
        request: { kind: 'omit', reason: 'not-requested' },
        outcome: 'not-requested',
      },
      {
        project: notes,
        request: { kind: 'omit', reason: 'folder-bound' },
        outcome: 'folder-bound',
      },
      { project: notes, request: { kind: 'omit', reason: 'in-app' }, outcome: 'in-app' },
      { project: { ...notes, catalog: null }, request: ATTACH, outcome: 'no-catalog' },
      { project: empty, request: ATTACH, outcome: 'no-skills' },
      { project: { ...notes, catalog: offlineCatalog }, request: ATTACH, outcome: 'catalog-error' },
      {
        project: notes,
        request: ATTACH,
        outcome: 'error-result',
        command: 'echo x > /.openknowledge/refused.md',
      },
    ] as const;
    for (const entry of cases) {
      const { tracing, records } = recordingOperations();
      const projects = catalogBrains([entry.project]);
      await withOperationTracing(tracing, () =>
        projects.call(entry.project, {
          tool: 'exec',
          readOnly: false,
          arguments: {
            command: 'command' in entry ? entry.command : 'cat runbooks/onboarding.md',
            brain: 'acme/notes',
          },
          client: undefined,
          ...(entry.request && { skillsHint: entry.request }),
          signal: new AbortController().signal,
        }),
      );
      const span = records.find((record) => record.name === 'mcp.tool');
      expect(span?.attributes, entry.outcome).toEqual(
        expect.objectContaining({ 'ok.tool': 'exec', 'ok.skills_hint': entry.outcome }),
      );
      for (const value of Object.values(span?.attributes ?? {}))
        expect(String(value)).not.toMatch(/release|changelog|\.claude|\.agents|Cut a release/);
    }
  });
});

const BLOCKED =
  'Something between this server and the OpenKnowledge Cloud API answered in its place, such as a proxy, firewall or sign-in page.';

const READ_FIRST =
  'The change may already have been applied, so read the current state before trying again.';

function gatewayPage(status: number): Response {
  return new Response('<html>upstream-secret</html>', {
    status,
    headers: { 'content-type': 'text/html' },
  });
}

async function clientFailure(fetch: () => Promise<Response>): Promise<unknown> {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example',
    validation: 'except-outputs',
    fetch,
  });
  return api.workspaces.list({}).then(
    () => expect.unreachable('the call resolved'),
    (error: unknown) => error,
  );
}

const droppedConnection = () => clientFailure(() => Promise.reject(new TypeError('fetch failed')));

const abortedCall = () =>
  clientFailure(() => Promise.reject(new DOMException('The operation was aborted.', 'AbortError')));

describe('federated MCP brain list failures', () => {
  function failingList(thrown: unknown): FederatedBrains {
    return {
      list: async () => {
        throw thrown;
      },
      call: async () => {
        throw new Error('Nothing is forwarded when the list fails.');
      },
      callApi: async () => {
        throw new Error('Nothing is called when the list fails.');
      },
    };
  }

  const resolvingTools = [
    ['brains', {}],
    ['exec', { command: 'ls', brain: 'beer' }],
    ['brains.get', { brain: 'acme/beer', op: { kind: 'get' } }],
    ['brains.update', { brain: 'beer', op: { kind: 'update', name: 'Beer' } }],
  ] as const;

  async function listingErrors(thrown: unknown) {
    const errors: Record<string, unknown> = {};
    for (const [name, args] of resolvingTools) {
      const client = await connect(failingList(thrown));
      const result = await client.callTool({ name: name.split('.')[0] ?? name, arguments: args });
      expect(result.isError, name).toBe(true);
      errors[name] = result.structuredContent;
      await client.close();
    }
    return errors;
  }

  const nothingRan = 'The brain list could not be read, so nothing ran.';

  test.each([
    [
      'a refused connection',
      federatedFailure({ host: 'refused' }),
      {
        code: 'connection-unauthorized',
        message: `${nothingRan} This connection is no longer authorized. Reconnect to continue.`,
        retryable: false,
      },
    ],
    [
      'an outage',
      federatedFailure({ host: 'unavailable' }),
      {
        code: 'api-unavailable',
        message: `${nothingRan} The OpenKnowledge Cloud API is unavailable. Try again shortly.`,
        retryable: true,
      },
    ],
    [
      'a throttled exchange',
      federatedFailure({ host: 'rate-limited' }),
      {
        code: 'rate-limited',
        message: `${nothingRan} The OpenKnowledge Cloud API is receiving too many requests. Wait a moment, then try again.`,
        retryable: true,
      },
    ],
    [
      'a catalog page the host cannot read',
      federatedFailure({ host: 'unreadable' }),
      {
        code: 'api-unreadable',
        message: `${nothingRan} The OpenKnowledge Cloud API answered with a list this server cannot read. Tell the user rather than retrying.`,
        retryable: false,
      },
    ],
    [
      'a gateway outage page',
      federatedFailure({
        api: {
          kind: 'network',
          source: 'gateway',
          code: 'MALFORMED_ORPC_RESPONSE',
          status: 502,
        },
      }),
      {
        code: 'api-unreachable',
        message: `${nothingRan} The connection to the OpenKnowledge Cloud API failed. Try again shortly.`,
        retryable: true,
      },
    ],
    [
      'a gateway refusal',
      federatedFailure({
        api: {
          kind: 'malformed-response',
          source: 'gateway',
          code: 'MALFORMED_ORPC_RESPONSE',
          status: 403,
        },
      }),
      {
        code: 'api-blocked',
        message: `${nothingRan} ${BLOCKED} Tell the user rather than retrying.`,
        retryable: false,
      },
    ],
    [
      'a gateway answer without a status',
      federatedFailure({
        api: {
          kind: 'malformed-response',
          source: 'gateway',
          code: 'MALFORMED_ORPC_RESPONSE',
          status: undefined,
        },
      }),
      {
        code: 'api-blocked',
        message: `${nothingRan} ${BLOCKED} Tell the user rather than retrying.`,
        retryable: false,
      },
    ],
    [
      'a refusal by the API itself',
      federatedFailure({
        api: {
          kind: 'forbidden',
          source: 'api',
          code: 'FORBIDDEN',
          status: 403,
          message: 'This account may not list brains.',
        },
      }),
      {
        code: 'forbidden',
        status: 403,
        message: `${nothingRan} This account may not list brains.`,
        retryable: false,
      },
    ],
    [
      'an API that refuses the connection credential',
      federatedFailure({
        api: {
          kind: 'unauthorized',
          source: 'api',
          code: 'UNAUTHORIZED',
          status: 401,
          message: 'The token has expired.',
        },
      }),
      {
        code: 'connection-unauthorized',
        message: `${nothingRan} This connection is no longer authorized. Reconnect to continue.`,
        retryable: false,
      },
    ],
    [
      'an unexpected error from the API',
      federatedFailure({
        api: {
          kind: 'internal',
          source: 'api',
          code: 'INTERNAL_SERVER_ERROR',
          status: 500,
          message: 'Internal server error',
        },
      }),
      {
        code: 'internal',
        status: 500,
        message: `${nothingRan} Internal server error`,
        retryable: true,
      },
    ],
    [
      'a local failure the host did not label',
      new Error('Local brain discovery is still loading.'),
      {
        code: 'brains-unavailable',
        message:
          'The brain list could not be read, so nothing ran: Local brain discovery is still loading.',
        retryable: true,
      },
    ],
  ])('relays %s from every tool that reads the list', async (_name, thrown, error) => {
    const errors = await listingErrors(thrown);
    for (const [name] of resolvingTools) {
      const expected =
        name === 'exec' && error.code === 'rate-limited'
          ? { ...error, data: { appliedNothing: true } }
          : error;
      expect(errors[name], name).toEqual({ error: expected });
    }
  });

  test.each([
    [
      'a dropped connection',
      droppedConnection,
      {
        code: 'api-unreachable',
        message: `${nothingRan} The connection to the OpenKnowledge Cloud API failed. Try again shortly.`,
        retryable: true,
      },
    ],
    [
      'a cancelled request',
      abortedCall,
      {
        code: 'api-cancelled',
        message: `${nothingRan} The request was cancelled before it finished. Try again.`,
        retryable: true,
      },
    ],
    [
      'a gateway sign-in page',
      () => clientFailure(async () => gatewayPage(200)),
      {
        code: 'api-blocked',
        message: `${nothingRan} ${BLOCKED} Tell the user rather than retrying.`,
        retryable: false,
      },
    ],
    [
      'an API deadline',
      () =>
        clientFailure(async () =>
          Response.json({ code: 'GATEWAY_TIMEOUT', message: 'Gateway Timeout' }, { status: 504 }),
        ),
      {
        code: 'api-timeout',
        message: `${nothingRan} The OpenKnowledge Cloud API did not answer in time. Try again.`,
        retryable: true,
      },
    ],
  ])(
    'relays %s the public API client raised while listing as a read, because nothing ran',
    async (_name, failure, error) => {
      const errors = await listingErrors(await failure());
      for (const [name] of resolvingTools) expect(errors[name], name).toEqual({ error });
    },
  );

  test('classifies a public API failure raised while listing like the same failure on an API call', async () => {
    const thrown = await clientFailure(async () => gatewayPage(403));
    const errors = await listingErrors(thrown);
    for (const [name] of resolvingTools) {
      expect(errors[name], name).toEqual({
        error: {
          code: 'api-blocked',
          message: `${nothingRan} ${BLOCKED} Tell the user rather than retrying.`,
          retryable: false,
        },
      });
    }
  });
});

describe('federated MCP brain exchange failures', () => {
  const notReached = 'The brain could not be reached, so nothing ran.';

  test.each([
    [
      'an outage',
      { host: 'unavailable' },
      {
        code: 'api-unavailable',
        message: `${notReached} The OpenKnowledge Cloud API is unavailable. Try again shortly.`,
        retryable: true,
      },
    ],
    [
      'a throttled exchange',
      { host: 'rate-limited' },
      {
        code: 'rate-limited',
        message: `${notReached} The OpenKnowledge Cloud API is receiving too many requests. Wait a moment, then try again.`,
        retryable: true,
      },
    ],
    [
      'an overloaded host',
      { host: 'overloaded' },
      {
        code: 'api-overloaded',
        message: `${notReached} OpenKnowledge Cloud is overloaded. ${OVERLOADED_WAIT}`,
        retryable: true,
      },
    ],
    [
      'a fault inside the host',
      { host: 'failed' },
      {
        code: 'internal',
        message: `${notReached} The request failed inside OpenKnowledge Cloud. Tell the user rather than retrying.`,
        retryable: false,
      },
    ],
  ] as const)('relays %s with the shared classification', (_name, failure, error) => {
    const result = brainUnreachable(failure);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ error });
  });
});

describe('federated MCP API tools', () => {
  const brainChange = { name: 'Beer' };

  type RelayedApi = ReturnType<typeof createPublicApiClient>;

  const relayedOperations = {
    brains: {
      read: { api: (api: RelayedApi) => api.brains.get, op: { kind: 'get' } },
      write: {
        api: (api: RelayedApi) => api.brains.update,
        op: { kind: 'update', ...brainChange },
      },
    },
    members: {
      read: { api: (api: RelayedApi) => api.brains.members.list, op: { kind: 'list' } },
      write: {
        api: (api: RelayedApi) => api.brains.members.update,
        op: { kind: 'update', userId: 'user_2', role: 'editor', ifMatch: '"role-3"' },
      },
    },
  } as const;

  async function relayed(
    answer: () => Response | Promise<Response>,
    effect: 'read' | 'write' = 'read',
    validation: 'full' | 'except-outputs' = 'except-outputs',
    tool: keyof typeof relayedOperations = 'brains',
  ) {
    const operation = relayedOperations[tool][effect];
    const { projects } = fakeBrains([beer]);
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example',
      validation,
      timeoutMs: 20,
      fetch: async (_url, init) => {
        const response = answer();
        return response instanceof Promise
          ? Promise.race([
              response,
              new Promise<Response>((_resolve, reject) =>
                init.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
              ),
            ])
          : response;
      },
    });
    projects.callApi = (call) =>
      (operation.api(api) as (input: unknown) => Promise<unknown>)(call.input);
    const client = await connect(projects);
    const result = await client.callTool({
      name: tool,
      arguments: { brain: 'beer', op: operation.op },
    });
    expect(result.isError).toBe(true);
    return result.structuredContent as {
      error: { code: string; message: string; retryable: boolean };
      data?: unknown;
    };
  }

  const gatewayAnswers = [
    ['a gateway outage page', 502, 'api-unreachable'],
    ['a proxy error page', 500, 'api-unreachable'],
    ['a proxy outage page', 503, 'api-unreachable'],
    ['a proxy rate limit', 429, 'api-unreachable'],
    ['a gateway deadline', 504, 'api-timeout'],
    ['a proxy request timeout', 408, 'api-timeout'],
    ['a sign-in page reached with a 200', 200, 'api-blocked'],
    ['a redirect to a sign-in page', 302, 'api-blocked'],
    ['a permanent redirect', 301, 'api-blocked'],
    ['a proxy sign-in demand', 401, 'api-blocked'],
    ['a proxy permission refusal', 403, 'api-blocked'],
    ['an unmounted route', 404, 'api-blocked'],
    ['a proxy conflict page', 409, 'api-blocked'],
    ['a proxy size limit', 413, 'api-blocked'],
  ] as const;

  test.each(gatewayAnswers)(
    'relays %s on a read by its gateway kind, with fixed text and nothing from the answer',
    async (_name, status, code) => {
      const result = await relayed(() => gatewayPage(status));
      expect(result.error).toMatchObject({ code, retryable: code !== 'api-blocked' });
      expect(result).not.toHaveProperty('data');
      expect(JSON.stringify(result)).not.toContain('upstream-secret');
      expect(JSON.stringify(result)).not.toContain('MALFORMED_ORPC_RESPONSE');
    },
  );

  test.each(gatewayAnswers)(
    'relays %s on a change as not retryable, reading the state first',
    async (_name, status, code) => {
      const result = await relayed(() => gatewayPage(status), 'write');
      expect(result.error.code).toBe(code);
      expect(result.error.retryable).toBe(false);
      expect(result.error.message).toMatch(
        /The change may already have been applied, so read the current state (before trying again|first)\.$/,
      );
      expect(result.error.message.includes('Tell the user rather than retrying.')).toBe(
        code === 'api-blocked',
      );
      expect(JSON.stringify(result)).not.toContain('upstream-secret');
    },
  );

  test.each([200, 302, 401, 403])(
    'tells the agent a gateway %i answered in place of the API and to involve the user',
    async (status) => {
      const result = await relayed(() => new Response('Forbidden', { status }));
      expect(result.error).toEqual({
        code: 'api-blocked',
        message: `${BLOCKED} Tell the user rather than retrying.`,
        retryable: false,
      });
    },
  );

  test('relays a gateway answer without a status as blocked, not as an outage', async () => {
    const result = await relayed(() => new Response(null, { status: 200 }), 'read', 'full');
    expect(result.error).toEqual({
      code: 'api-blocked',
      message: `${BLOCKED} Tell the user rather than retrying.`,
      retryable: false,
    });
  });

  test('relays a JSON gateway error without its message', async () => {
    const result = await relayed(() =>
      Response.json({ message: 'db.internal.example refused' }, { status: 500 }),
    );
    expect(result.error).toEqual({
      code: 'api-unreachable',
      message: 'The connection to the OpenKnowledge Cloud API failed. Try again shortly.',
      retryable: true,
    });
  });

  test.each([
    [
      'a dropped connection',
      () => {
        throw new TypeError('fetch failed');
      },
      'api-unreachable',
      'The connection to the OpenKnowledge Cloud API failed.',
      'Try again shortly.',
    ],
    [
      'a cancelled request',
      () => Promise.reject(new DOMException('The operation was aborted.', 'AbortError')),
      'api-cancelled',
      'The API call was cancelled before it finished.',
      'Try again.',
    ],
    [
      'a request the API reports the client closed',
      () =>
        Response.json(
          { code: 'CLIENT_CLOSED_REQUEST', message: 'Client closed request' },
          { status: 499 },
        ),
      'api-cancelled',
      'The API call was cancelled before it finished.',
      'Try again.',
    ],
    [
      'a gateway outage page',
      () => gatewayPage(502),
      'api-unreachable',
      'The connection to the OpenKnowledge Cloud API failed.',
      'Try again shortly.',
    ],
  ])('relays %s by what the tool does', async (_name, answer, code, what, next) => {
    expect((await relayed(answer)).error).toEqual({
      code,
      message: `${what} ${next}`,
      retryable: true,
    });
    expect((await relayed(answer, 'write')).error).toEqual({
      code,
      message: `${what} ${READ_FIRST}`,
      retryable: false,
    });
  });

  describe('504 from the Worker', () => {
    const workerDeadline = () =>
      Response.json({ code: 'GATEWAY_TIMEOUT', message: 'Gateway Timeout' }, { status: 504 });

    test('relays an API 504 on a read as a timeout to retry', async () => {
      const result = await relayed(workerDeadline);
      expect(result).toEqual({
        error: {
          code: 'api-timeout',
          message: 'The OpenKnowledge Cloud API did not answer in time. Try again.',
          retryable: true,
        },
      });
    });

    test('relays an API 504 on a change as not retryable, reading the state first', async () => {
      const result = await relayed(workerDeadline, 'write');
      expect(result).toEqual({
        error: {
          code: 'api-timeout',
          message: `The OpenKnowledge Cloud API did not answer in time. ${READ_FIRST}`,
          retryable: false,
        },
      });
    });
  });

  test.each([
    ['a service outage', 503, 'SERVICE_UNAVAILABLE', 'api-unavailable', true],
    ['a rate limit', 429, 'TOO_MANY_REQUESTS', 'rate-limited', true],
    ['a server deadline', 504, 'GATEWAY_TIMEOUT', 'api-timeout', false],
  ])(
    'relays an API %s by kind whatever its code',
    async (_name, status, apiCode, code, retryableChange) => {
      const answer = () => Response.json({ code: apiCode, message: 'Upstream detail' }, { status });
      const read = await relayed(answer);
      expect(read.error).toMatchObject({ code, retryable: true });
      expect(JSON.stringify(read)).not.toContain('Upstream detail');
      const change = await relayed(answer, 'write');
      expect(change.error).toMatchObject({ code, retryable: retryableChange });
      expect(JSON.stringify(change)).not.toContain('Upstream detail');
    },
  );

  test.each([
    ['INTERNAL_SERVER_ERROR', 500],
    ['A_CODE_THIS_BUILD_DOES_NOT_KNOW', 500],
  ])('relays an unexpected API error %s on a read as retryable internal', async (code, status) => {
    const result = await relayed(() =>
      Response.json({ code, message: 'Internal server error' }, { status }),
    );
    expect(result.error).toEqual({
      code: 'internal',
      status,
      message: 'Internal server error',
      retryable: true,
    });
  });

  test('relays a 503 with a code this build does not know as read-first on a change', async () => {
    const answer = () =>
      Response.json(
        { code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', message: 'Upstream detail' },
        { status: 503 },
      );
    const change = await relayed(answer, 'write');
    expect(change.error).toMatchObject({ retryable: false });
    expect(change.error.message).toContain(READ_FIRST);
  });

  test('relays an unexpected API error on a change as not retryable, reading the state first', async () => {
    const result = await relayed(
      () =>
        Response.json(
          { code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
          { status: 500 },
        ),
      'write',
    );
    expect(result.error).toEqual({
      code: 'internal',
      status: 500,
      message: `Internal server error. ${READ_FIRST}`,
      retryable: false,
    });
  });

  test('keeps an API refusal on a read not retryable', async () => {
    const result = await relayed(() =>
      Response.json({ code: 'NOT_FOUND', message: 'No such brain.' }, { status: 404 }),
    );
    expect(result.error).toEqual({
      code: 'not-found',
      status: 404,
      message: 'No such brain.',
      retryable: false,
    });
  });

  test.each([
    ['a read', 'read'],
    ['a change', 'write'],
  ] as const)(
    'relays an API that refuses the connection credential on %s as a connection to reconnect',
    async (_name, effect) => {
      const result = await relayed(
        () =>
          Response.json(
            { code: 'UNAUTHORIZED', message: 'The token has expired.' },
            { status: 401 },
          ),
        effect,
      );
      expect(result.error).toEqual({
        code: 'connection-unauthorized',
        message: 'This connection is no longer authorized. Reconnect to continue.',
        retryable: false,
      });
    },
  );

  const readTimeout = {
    code: 'api-timeout',
    message: 'The OpenKnowledge Cloud API did not answer in time. Try again.',
    retryable: true,
  };

  const changeTimeout = {
    code: 'api-timeout',
    message: `The OpenKnowledge Cloud API did not answer in time. ${READ_FIRST}`,
    retryable: false,
  };

  test.each([
    ['a read', 'read', readTimeout],
    ['a change, which may already have been applied', 'write', changeTimeout],
  ] as const)('relays a client deadline on %s', async (_name, effect, error) => {
    const result = await relayed(() => new Promise<Response>(() => {}), effect);
    expect(result.error).toEqual(error);
  });

  test.each([
    ['brains.get', { brain: 'beer', op: { kind: 'get' } }, readTimeout],
    ['brains.update', { brain: 'beer', op: { kind: 'update', ...brainChange } }, changeTimeout],
  ] as const)(
    'relays a deadline the host labels as a transport timeout on %s by what the tool does',
    async (_name, args, error) => {
      const { projects } = fakeBrains([beer]);
      projects.callApi = async () => {
        throw federatedFailure({
          api: { source: 'transport', kind: 'timeout', code: undefined, status: undefined },
        });
      };
      const client = await connect(projects);
      const result = await client.callTool({ name: 'brains', arguments: args });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ error });
    },
  );

  test('keeps an outage the host reports before the call retryable on a change, because nothing was sent', async () => {
    const { projects } = fakeBrains([beer]);
    projects.callApi = async () => {
      throw federatedFailure({ host: 'unavailable' });
    };
    const client = await connect(projects);
    const result = await client.callTool({
      name: 'brains',
      arguments: { brain: 'beer', op: { kind: 'update', ...brainChange } },
    });
    expect(result.structuredContent).toEqual({
      error: {
        code: 'api-unavailable',
        message: 'The OpenKnowledge Cloud API is unavailable. Try again shortly.',
        retryable: true,
      },
    });
  });

  test.each([
    [
      'the host throttled by the sign-in service',
      federatedFailure({ host: 'rate-limited', retryAfterSeconds: 42 }),
      'rate-limited',
      'The OpenKnowledge Cloud API is receiving too many requests. Wait 42 seconds, then try again.',
      { retryAfterSeconds: 42 },
    ],
    [
      'the API pacing the call with Retry-After',
      federatedFailure({
        api: { source: 'api', kind: 'rate-limited', code: 'TOO_MANY_REQUESTS', status: 429 },
        retryAfterSeconds: 7,
      }),
      'rate-limited',
      'The OpenKnowledge Cloud API is receiving too many requests. Wait 7 seconds, then try again.',
      { retryAfterSeconds: 7 },
    ],
    [
      'the API pacing the call with a one-second Retry-After',
      federatedFailure({
        api: { source: 'api', kind: 'rate-limited', code: 'TOO_MANY_REQUESTS', status: 429 },
        retryAfterSeconds: 1,
      }),
      'rate-limited',
      'The OpenKnowledge Cloud API is receiving too many requests. Wait 1 second, then try again.',
      { retryAfterSeconds: 1 },
    ],
    [
      'the API reporting itself unavailable with Retry-After',
      federatedFailure({
        api: { source: 'api', kind: 'unavailable', code: 'SERVICE_UNAVAILABLE', status: 503 },
        retryAfterSeconds: 30,
      }),
      'api-unavailable',
      'The OpenKnowledge Cloud API is unavailable. Wait 30 seconds, then try again.',
      undefined,
    ],
  ])('names the wait when %s says how long', async (_name, thrown, code, message, data) => {
    const { projects } = fakeBrains([beer]);
    projects.callApi = async () => {
      throw thrown;
    };
    const client = await connect(projects);
    const result = await client.callTool({
      name: 'brains',
      arguments: { brain: 'beer', op: { kind: 'get' } },
    });
    expect(result.structuredContent).toEqual({ error: { code, message, retryable: true, data } });
  });

  test.each([
    ['a JSON string', () => Response.json('settings')],
    ['JSON null', () => Response.json(null)],
    ['an empty body', () => new Response(null, { status: 200 })],
    ['a JSON array', () => Response.json([{ schemaVersion: 1 }])],
    [
      'a body labeled JSON that does not parse',
      () =>
        new Response('{"schemaVersion":', {
          headers: { 'content-type': 'application/json' },
        }),
    ],
  ])('relays a success carrying %s as unreadable and not retryable', async (_name, answer) => {
    expect((await relayed(answer)).error).toEqual({
      code: 'api-unreadable',
      message:
        'The API answered, but its response could not be read. Tell the user rather than retrying.',
      retryable: false,
    });
    expect((await relayed(answer, 'write')).error).toEqual({
      code: 'api-unreadable',
      message:
        'The API answered, but its response could not be read. Tell the user rather than retrying. The change may already have been applied, so read the current state first.',
      retryable: false,
    });
  });

  test('refuses arguments the tool does not take as text only, without the error envelope', async () => {
    const { projects } = fakeBrains([beer]);
    const called: unknown[] = [];
    projects.callApi = async (call) => {
      called.push(call);
      return {};
    };
    const client = await connect(projects);
    const result = await client.callTool({
      name: 'brains',
      arguments: { brain: 'beer', op: { kind: 'get', projectId: 'id-beer' } },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([expect.objectContaining({ type: 'text' })]);
    expect(called).toEqual([]);
  });

  test('returns a JSON object the contract does not describe as the result', async () => {
    const { projects } = fakeBrains([beer]);
    projects.callApi = async () => ({ nope: 1 });
    const client = await connect(projects);
    const result = await client.callTool({
      name: 'brains',
      arguments: { brain: 'beer', op: { kind: 'get' } },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ nope: 1 });
  });

  test.each([
    ['omitted', {}, 'brain-required', 'Name a brain with `brain`.'],
    ['unknown', { brain: 'bee' }, 'unknown-brain', 'No reachable brain is named `bee`.'],
    ['ambiguous', { brain: 'wine' }, 'ambiguous-brain', '`wine` names more than one brain.'],
  ])(
    'refuses a brains get whose selector is %s, without retryable or reads beyond the exact lookup',
    async (_name, args, code, said) => {
      const { projects } = fakeBrains([beer, wineAcme, wineHome]);
      const called: unknown[] = [];
      projects.callApi = async ({ path, input }) => {
        called.push({ path, input });
        throw new ORPCError('NOT_FOUND');
      };
      const client = await connect(projects);
      const result = await client.callTool({
        name: 'brains',
        arguments: { ...args, op: { kind: 'get' } },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        error: { code, message: expect.stringContaining(said) },
      });
      expect(JSON.stringify(result.structuredContent)).toContain('acme/wine');
      expect(called).toEqual(
        'brain' in args ? [{ path: ['brains', 'get'], input: { brainId: args.brain } }] : [],
      );
    },
  );

  const unsent = {
    code: 'api-not-sent',
    message:
      'The API call failed before it was sent, so nothing was applied. Tell the user rather than retrying.',
    retryable: false,
  };

  const failedInside = {
    code: 'internal',
    message: 'The call failed inside OpenKnowledge Cloud. Tell the user rather than retrying.',
    retryable: false,
  };

  const notSent = 'The API call was not sent, so nothing was applied.';

  test.each([
    [
      'a refused connection',
      federatedFailure({ host: 'refused' }),
      {
        code: 'connection-unauthorized',
        message: 'This connection is no longer authorized. Reconnect to continue.',
        retryable: false,
      },
    ],
    [
      'an outage the host reports',
      federatedFailure({ host: 'unavailable' }),
      {
        code: 'api-unavailable',
        message: 'The OpenKnowledge Cloud API is unavailable. Try again shortly.',
        retryable: true,
      },
    ],
    [
      'a throttled exchange',
      federatedFailure({ host: 'rate-limited' }),
      {
        code: 'rate-limited',
        message:
          'The OpenKnowledge Cloud API is receiving too many requests. Wait a moment, then try again.',
        retryable: true,
      },
    ],
    [
      'an overloaded host',
      federatedFailure({ host: 'overloaded' }),
      {
        code: 'api-overloaded',
        message: `OpenKnowledge Cloud is overloaded. ${OVERLOADED_WAIT}`,
        retryable: true,
      },
    ],
    [
      'an overloaded host that gave a wait',
      federatedFailure({ host: 'overloaded', retryAfterSeconds: 12 }),
      {
        code: 'api-overloaded',
        message: `OpenKnowledge Cloud is overloaded. Wait 12 seconds, then try again. ${BACK_OFF}`,
        retryable: true,
      },
    ],
    ['a fault inside the host', federatedFailure({ host: 'failed' }), failedInside],
    [
      'a fault the client marked as before sending',
      publicApiCallNotSent(new TypeError('Cannot read properties of undefined')),
      unsent,
    ],
    ['a fault with no label', new TypeError('Cannot read properties of undefined'), failedInside],
    [
      'a fault carrying its own code',
      Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL' }),
      failedInside,
    ],
    [
      'an error that names a relay code without the host label',
      Object.assign(new Error('Down.'), { code: 'api-unavailable' }),
      failedInside,
    ],
    [
      'an overloaded host before the API call was sent',
      federatedFailure({ host: 'overloaded', unsent: true }),
      {
        code: 'api-overloaded',
        message: `${notSent} OpenKnowledge Cloud is overloaded. ${OVERLOADED_WAIT}`,
        retryable: true,
      },
    ],
    [
      'a fault inside the host before the API call was sent',
      federatedFailure({ host: 'failed', unsent: true }),
      {
        code: 'api-not-sent',
        message: `${notSent} The request failed inside OpenKnowledge Cloud. Tell the user rather than retrying.`,
        retryable: false,
      },
    ],
    [
      'an outage before the API call was sent',
      federatedFailure({ host: 'unavailable', unsent: true }),
      {
        code: 'api-unavailable',
        message: `${notSent} The OpenKnowledge Cloud API is unavailable. Try again shortly.`,
        retryable: true,
      },
    ],
    [
      'a refused connection before the API call was sent',
      federatedFailure({ host: 'refused', unsent: true }),
      {
        code: 'connection-unauthorized',
        message: `${notSent} This connection is no longer authorized. Reconnect to continue.`,
        retryable: false,
      },
    ],
  ])('relays %s raised outside the API client', async (_name, thrown, expected) => {
    const { projects } = fakeBrains([beer]);
    projects.callApi = async () => {
      throw thrown;
    };
    const client = await connect(projects);
    const result = await client.callTool({
      name: 'brains',
      arguments: { brain: 'beer', op: { kind: 'get' } },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ error: expected });
  });

  test.each([
    [
      'a change the client marked as failed before sending, without asking to read first',
      publicApiCallNotSent(new TypeError('Cannot read properties of undefined')),
      unsent,
    ],
    [
      'a change whose token exchange failed inside the host, as not sent',
      federatedFailure({ host: 'failed', unsent: true }),
      {
        code: 'api-not-sent',
        message: `${notSent} The request failed inside OpenKnowledge Cloud. Tell the user rather than retrying.`,
        retryable: false,
      },
    ],
    [
      'a change with a fault nothing labelled, as one that may have applied',
      new TypeError('Cannot read properties of undefined'),
      {
        code: 'internal',
        message:
          'The call failed inside OpenKnowledge Cloud. Tell the user rather than retrying. The change may already have been applied, so read the current state first.',
        retryable: false,
      },
    ],
    [
      'a change the host failed after sending, with the remedy and the read first',
      federatedFailure({ host: 'overloaded' }),
      {
        code: 'api-overloaded',
        message: `OpenKnowledge Cloud is overloaded. The change may already have been applied, ${READ_THEN_WAIT}`,
        retryable: false,
      },
    ],
  ])('relays %s', async (_name, thrown, error) => {
    const { projects } = fakeBrains([beer]);
    projects.callApi = async () => {
      throw thrown;
    };
    const client = await connect(projects);
    const result = await client.callTool({
      name: 'brains',
      arguments: { brain: 'beer', op: { kind: 'update', ...brainChange } },
    });
    expect(result.structuredContent).toEqual({ error });
  });

  test('hands the API call the MCP request signal, so closing the request cancels it with its reason', async () => {
    const { projects } = fakeBrains([beer]);
    const reached = Promise.withResolvers<AbortSignal>();
    projects.callApi = (call) => {
      reached.resolve(call.signal);
      return new Promise(() => {});
    };
    const closed = new AbortController();
    const client = await connect(projects, 'modern', closed.signal);
    void client
      .callTool({ name: 'brains', arguments: { brain: 'beer', op: { kind: 'get' } } })
      .catch(() => undefined);
    const signal = await reached.promise;
    expect(signal.aborted).toBe(false);
    const reason = new Error('The MCP request closed.');
    closed.abort(reason);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe(reason);
    await client.close().catch(() => undefined);
  });

  test('relays only the data a declared error carries', async () => {
    const declared = await relayed(
      () =>
        Response.json(
          {
            code: 'MEMBERS_INELIGIBLE',
            message: 'Not members',
            data: { userIds: ['user_2'] },
          },
          { status: 409 },
        ),
      'write',
      'except-outputs',
      'members',
    );
    expect(declared).toEqual({
      error: {
        code: 'members-ineligible',
        status: 409,
        message: 'Not members',
        retryable: false,
        data: { userIds: ['user_2'] },
      },
    });

    const undeclared = await relayed(
      () =>
        Response.json(
          { code: 'GONE', message: 'Gone', data: { path: '/srv/secret' } },
          { status: 410 },
        ),
      'read',
      'except-outputs',
      'members',
    );
    expect(undeclared.error).toMatchObject({ code: 'gone', retryable: false });
    expect(undeclared.error).not.toHaveProperty('data');
    expect(undeclared).not.toHaveProperty('data');
  });

  test.each([
    [
      'a refusal the API says a retry can clear',
      'CONCURRENT_OPERATION',
      '2',
      'concurrent-operation',
    ],
    ['a refusal the API says a retry cannot clear', 'LAST_OWNER', undefined, 'last-owner'],
  ])('relays %s with the retry signal the API declared', async (_name, code, retryAfter, name) => {
    const result = await relayed(
      () =>
        Response.json(
          { code, message: 'Refused.' },
          {
            status: 409,
            ...(retryAfter === undefined ? {} : { headers: { 'retry-after': retryAfter } }),
          },
        ),
      'write',
      'except-outputs',
      'members',
    );
    expect(result).toMatchObject({
      error: {
        code: name,
        status: 409,
        message: expect.stringContaining('Refused.'),
        retryable: retryAfter !== undefined,
      },
    });
  });

  test.each([
    [
      'a change the API saved before a later step failed',
      'The write was saved, but updating the live document failed. Do not repeat the write.',
      { reason: 'storage_error', committed: true },
      'storage-error',
    ],
    [
      'an asset move that rewrote linking pages before it was refused',
      'The linking pages could not be updated.',
      { reason: 'storage_error', assetPath: 'img/new.png', strandedDocs: ['notes/a'] },
      'storage-error',
    ],
    [
      'an operation the brain does not serve',
      'This server does not change files.',
      { reason: 'not_supported' },
      'not-implemented',
    ],
  ])(
    'relays %s as the API refusal it is, with its message and data, never as an outage to retry',
    async (_name, message, data, name) => {
      const answer = () =>
        Response.json({ code: 'SERVICE_UNAVAILABLE', message, data }, { status: 503 });
      expect(await relayed(answer, 'write')).toEqual({
        error: { code: name, status: 503, message, retryable: false, data },
      });
    },
  );

  test('relays a sharing change whose outcome is unknown with the API guidance to read before retrying', async () => {
    const message =
      'The sharing change may or may not have been applied. Read current access before retrying the change. To leave a file shared with you, retry the leave.';
    const { projects } = fakeBrains([beer]);
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example',
      validation: 'except-outputs',
      timeoutMs: 20,
      fetch: async () => Response.json({ code: 'WRITE_OUTCOME_UNKNOWN', message }, { status: 504 }),
    });
    projects.callApi = (call) =>
      api.brains.documents.access.add(
        call.input as Parameters<typeof api.brains.documents.access.add>[0],
      );
    const client = await connect(projects);
    const result = await client.callTool({
      name: 'share',
      arguments: {
        brain: 'beer',
        op: {
          kind: 'add',
          documentId: '12345678-1234-4234-8234-123456789012',
          grants: [{ userId: 'usr_recipient01', role: 'viewer' }],
        },
      },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: { code: 'write-outcome-unknown', status: 504, message, retryable: false },
    });
  });

  test('keeps a storage failure that committed nothing an outage to retry', async () => {
    const data = { reason: 'storage_error', committed: false };
    const result = await relayed(
      () =>
        Response.json(
          { code: 'SERVICE_UNAVAILABLE', message: 'Storage failed.', data },
          { status: 503 },
        ),
      'write',
    );
    expect(result).toEqual({
      error: {
        code: 'api-unavailable',
        message: 'The OpenKnowledge Cloud API is unavailable. Try again shortly.',
        retryable: true,
        data,
      },
    });
  });
});

test('the hosted Cloud MCP points agents at the agent guide, and a desktop gateway keeps its own instructions', async () => {
  const projects = fakeBrains([beer]).projects;
  const hosted = await connect(projects, 'legacy', undefined, { cloudHosted: true });
  expect(hosted.getInstructions()).toContain(
    'https://openknowledge.com/docs/ai-tools/agent-guide.md',
  );
  const plain = await connect(projects, 'legacy');
  expect(plain.getInstructions()).toBeUndefined();
  const gateway = await connect(projects, 'legacy', undefined, { instructions: 'Synced folders.' });
  expect(gateway.getInstructions()).toBe('Synced folders.');
});

test('the brains tool and the hosted instructions carry the page guidance, not only its link', async () => {
  const hosted = await connect(fakeBrains([beer]).projects, 'legacy', undefined, {
    cloudHosted: true,
  });
  const brains = (await hosted.listTools()).tools.find(({ name }) => name === 'brains');
  for (const text of [brains?.description, hosted.getInstructions()]) {
    expect(text).toContain(BRAIN_PAGE_GUIDANCE);
    expect(text).toContain('https://openknowledge.com/docs/ai-tools/agent-guide.md');
    expect(text).toContain('lead with summary and actions');
    expect(text).toContain('keep lasting or shared work in the chosen brain');
  }
  expect(BRAIN_PAGE_GUIDANCE).toContain('https://openknowledge.com/docs/ai-tools/agent-guide.md');
});

test('listing brains on the hosted Cloud MCP returns the page guidance as its own block, and a plain federated server does not', async () => {
  const projects = fakeBrains([beer]).projects;
  const guidance = { type: 'text', text: BRAIN_PAGE_GUIDANCE };
  const listedBeer = (result: { content: unknown[]; isError?: boolean }) => {
    expect(result.isError).toBeFalsy();
    const [mirror] = result.content as { type: string; text: string }[];
    expect(JSON.stringify(JSON.parse(mirror?.text ?? ''))).toContain('acme/beer');
    return result.content.slice(1);
  };
  const hosted = await connect(projects, 'legacy', undefined, { cloudHosted: true });
  for (const args of [{}, { op: { kind: 'list' } }]) {
    const result = await hosted.callTool({ name: 'brains', arguments: args });
    expect(listedBeer(result as never)).toEqual([guidance]);
  }
  const plain = await connect(projects, 'legacy');
  for (const args of [{}, { op: { kind: 'list' } }]) {
    const result = await plain.callTool({ name: 'brains', arguments: args });
    expect(listedBeer(result as never)).toEqual([]);
  }
});
