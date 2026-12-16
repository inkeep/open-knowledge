import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AcpCatalogSuccessSchema,
  AgentIntegrationsApplySuccessSchema,
  EMPTY_DETECTION_SNAPSHOT,
  EMPTY_PROBE_SNAPSHOT,
  type StepExecutor,
} from '@inkeep/openknowledge-core';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { afterAll, afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { AcpRegistry } from '../acp/registry.ts';
import type { HandoffDispatchDeps, SpawnOutcome } from '../handoff-dispatch-api.ts';
import { loggerFactory } from '../logger.ts';
import type { LocalPrincipal } from '../principal.ts';
import type { LocalAgentsApiDeps } from './agents.ts';
import { useIsolatedHome } from './isolated-home.test-helper.ts';
import {
  buildProcedureRig,
  callProcedure,
  EXTERNAL_PEER,
  LOOPBACK_PEER,
  type ProcedureRigOptions,
  peer,
} from './procedure-rig.test-helper.ts';

const makeTempDir = createTempDirFactory(afterAll);
useIsolatedHome();

afterEach(() => {
  vi.restoreAllMocks();
});

const CATALOG_PATH = '/v1/local/agents/catalog';
const MODELS_PATH = '/v1/local/agents/models';
const INSTALLED_PATH = '/v1/local/agents/installed';
const APPLY_PATH = '/v1/local/agents/apply-integrations';
const HANDOFF_PATH = '/v1/local/agents/hand-off';

const CLAUDE_URL = 'claude://code/new?folder=%2Ftmp';
const CODEX_URL = 'codex://new?path=%2Ftmp';
const CURSOR_URL = 'cursor://anysphere.cursor-deeplink/prompt?text=hi';
const CLAUDE_BRAIN_MCP = 'claude/mcp/project/config-entry';

const REGISTRY_CATALOG = JSON.stringify({
  version: 1,
  agents: [
    {
      id: 'gemini',
      name: 'Gemini CLI',
      version: '1.0.0',
      distribution: { npx: { package: '@google/gemini-cli@1.0.0', args: ['--acp'] } },
    },
  ],
});

const FIXTURE_PRINCIPAL = {
  id: 'principal-real',
  display_name: 'Project User',
  display_email: 'project@example.com',
  source: 'synthesized',
  createdAt: '2026-09-10T00:00:00.000Z',
} satisfies LocalPrincipal;

function rig(
  agents: Partial<LocalAgentsApiDeps> = {},
  rest: Omit<ProcedureRigOptions, 'contentDir' | 'skillsHome' | 'agents'> = {},
) {
  const contentDir = makeTempDir('ok-agents-procedures-content-');
  const skillsHome = makeTempDir('ok-agents-procedures-home-');
  return {
    contentDir,
    skillsHome,
    api: buildProcedureRig({
      contentDir,
      skillsHome,
      agents,
      ...rest,
    }),
  };
}

function registry(fetchImpl: typeof fetch, localDir = makeTempDir('ok-agents-registry-')) {
  return new AcpRegistry({ localDir, log: loggerFactory.getLogger('test'), fetchImpl });
}

function handoffDeps(
  overrides: Partial<Omit<HandoffDispatchDeps, 'contentDir'>> = {},
): Partial<Omit<HandoffDispatchDeps, 'contentDir'>> {
  return {
    platform: 'darwin',
    sleep: async () => undefined,
    spawnDetached: async () => ({ ok: true }) as SpawnOutcome,
    resolveCursorBinary: async () => '/usr/local/bin/cursor',
    hostSnapshot: async () => ({
      probes: EMPTY_PROBE_SNAPSHOT,
      detection: EMPTY_DETECTION_SNAPSHOT,
    }),
    ...overrides,
  };
}

describe('local_agents_catalog_get', () => {
  test('answers 404 when this server runs no agents', async () => {
    const res = await callProcedure(rig().api, CATALOG_PATH);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      code: 'NOT_FOUND',
      message: 'This server runs no agents.',
      data: { type: 'urn:openknowledge:error:not-found' },
    });
  });

  test('lists the registry agents', async () => {
    const requests: string[] = [];
    const { api } = rig({
      acpRegistry: registry((async (input: Parameters<typeof fetch>[0]) => {
        requests.push(new Request(input as RequestInfo).url);
        return new Response(REGISTRY_CATALOG, { status: 200 });
      }) as typeof fetch),
    });

    const res = await callProcedure(api, CATALOG_PATH);

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const catalog = AcpCatalogSuccessSchema.parse(res.body);
    expect(catalog.registryUnreachable).toBe(false);
    expect(catalog.stale).toBe(false);
    expect(catalog.agents.map((agent) => [agent.id, agent.source])).toEqual([
      ['gemini', 'registry'],
    ]);
    expect(requests).toEqual([
      'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json',
    ]);
  });

  test('lists test agents as custom rows, even when the registry is unreachable', async () => {
    const testAgentsFile = join(makeTempDir('ok-agents-test-agents-'), 'agents.json');
    writeFileSync(
      testAgentsFile,
      JSON.stringify([{ id: 'fake', name: 'Fake', command: 'node', args: ['fake.mjs'] }]),
    );
    const { api } = rig({
      acpRegistry: registry((async () => {
        throw new Error('offline');
      }) as typeof fetch),
      testAgentsFile,
    });

    const res = await callProcedure(api, CATALOG_PATH);

    expect(res.status).toBe(200);
    const catalog = AcpCatalogSuccessSchema.parse(res.body);
    expect(catalog.registryUnreachable).toBe(true);
    expect(catalog.agents.map((agent) => [agent.id, agent.source])).toEqual([['fake', 'custom']]);
    expect(res.body).toMatchObject({
      agents: [{ description: null, license: null, iconUrl: null, website: null, harness: null }],
    });
  });

  test('serves the saved copy as stale when the registry cannot be reached', async () => {
    const localDir = makeTempDir('ok-agents-registry-cached-');
    writeFileSync(join(localDir, 'acp-registry-cache.json'), REGISTRY_CATALOG);
    const { api } = rig({
      acpRegistry: registry(
        (async () => {
          throw new Error('offline');
        }) as typeof fetch,
        localDir,
      ),
    });

    const res = await callProcedure(api, CATALOG_PATH);

    expect(res.status).toBe(200);
    expect(AcpCatalogSuccessSchema.parse(res.body)).toMatchObject({ stale: true });
  });

  test('answers 503 without retry guidance when the registry is unreachable and nothing is saved', async () => {
    const { api } = rig({
      acpRegistry: registry((async () => {
        throw new Error('offline');
      }) as typeof fetch),
    });

    const res = await callProcedure(api, CATALOG_PATH);

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Agent registry unreachable.',
    });
  });
});

describe('local_agents_models_list', () => {
  test.each([
    ['a missing agent', MODELS_PATH],
    ['an empty agent', `${MODELS_PATH}?agent=`],
  ])('refuses %s with 400', async (_label, path) => {
    const res = await callProcedure(rig().api, path);

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('reports an agent whose models are not listed as unsupported', async () => {
    const res = await callProcedure(rig().api, `${MODELS_PATH}?agent=gemini`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      agentId: 'gemini',
      items: [],
      nextCursor: null,
      reason: 'unsupported',
    });
  });

  test('reports codex as unavailable when its command line tool is not present', async () => {
    const { api } = rig({
      acpHarnessAvailability: async () => ({
        codex: { availability: 'not_found', credentials: 'unknown' },
      }),
    });

    const res = await callProcedure(api, `${MODELS_PATH}?agent=codex-acp`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      agentId: 'codex-acp',
      items: [],
      nextCursor: null,
      reason: 'unavailable',
    });
  });

  test('refuses a malformed cursor before asking the agent', async () => {
    const acpHarnessAvailability = vi.fn(async () => ({}));
    const { api } = rig({ acpHarnessAvailability });

    const res = await callProcedure(api, `${MODELS_PATH}?agent=codex-acp&cursor=bm9wZQ`);

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'BAD_REQUEST' });
    expect(acpHarnessAvailability).not.toHaveBeenCalled();
  });
});

describe('local_agents_models_list through an installed command line tool', () => {
  test.skipIf(process.platform === 'win32')(
    'pages the models in the order the tool lists them, following each issued cursor to a null one',
    async () => {
      const bin = makeTempDir('ok-agents-fake-codex-');
      const slugs = ['gpt-e', 'gpt-b', 'gpt-d', 'gpt-a', 'gpt-c'];
      writeFileSync(
        join(bin, 'codex'),
        `#!/bin/sh\nprintf '%s' '${JSON.stringify({ models: slugs.map((slug) => ({ slug })) })}'\n`,
        { mode: 0o755 },
      );
      vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
      onTestFinished(() => vi.unstubAllEnvs());
      const { api } = rig({
        acpHarnessAvailability: async () => ({
          codex: { availability: 'present', credentials: 'unknown' },
        }),
      });

      const pages: string[][] = [];
      let query = `${MODELS_PATH}?agent=codex-acp&limit=2`;
      for (let read = 0; read < 5; read++) {
        const res = await callProcedure(api, query);
        expect(res.status).toBe(200);
        const body = res.body as { items: { value: string }[]; nextCursor: string | null };
        pages.push(body.items.map((item) => item.value));
        if (body.nextCursor === null) break;
        query = `${MODELS_PATH}?agent=codex-acp&limit=2&cursor=${encodeURIComponent(body.nextCursor)}`;
      }

      expect(pages).toEqual([['gpt-e', 'gpt-b'], ['gpt-d', 'gpt-a'], ['gpt-c']]);
    },
  );
});

describe('local_agents_models_list includeTotalCount', () => {
  test.skipIf(process.platform === 'win32')(
    'counts exactly the models a full cursor walk lists, on every page and with two limits, leaving out a model the tool hides',
    async () => {
      const bin = makeTempDir('ok-agents-fake-codex-');
      const models = [
        { slug: 'gpt-e' },
        { slug: 'gpt-b' },
        { slug: 'gpt-hidden', visibility: 'hide' },
        { slug: 'gpt-d' },
        { slug: 'gpt-a' },
        { slug: 'gpt-c' },
      ];
      writeFileSync(
        join(bin, 'codex'),
        `#!/bin/sh\nprintf '%s' '${JSON.stringify({ models })}'\n`,
        { mode: 0o755 },
      );
      vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
      onTestFinished(() => vi.unstubAllEnvs());
      const { api } = rig({
        acpHarnessAvailability: async () => ({
          codex: { availability: 'present', credentials: 'unknown' },
        }),
      });
      type Page = { items: { value: string }[]; nextCursor: string | null; totalCount?: number };
      const walk = async (query: string) => {
        const pages: Page[] = [];
        let cursor: string | null = null;
        do {
          const after: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
          const res = await callProcedure(api, `${MODELS_PATH}?agent=codex-acp&${query}${after}`);
          expect(res.status).toBe(200);
          const page = res.body as Page;
          pages.push(page);
          cursor = page.nextCursor;
        } while (cursor !== null);
        return pages;
      };

      for (const limit of [2, 3]) {
        const pages = await walk(`limit=${limit}&includeTotalCount=true`);
        const walked = pages.flatMap((page) => page.items.map((item) => item.value));
        expect(walked).toEqual(['gpt-e', 'gpt-b', 'gpt-d', 'gpt-a', 'gpt-c']);
        expect(pages.map((page) => page.totalCount)).toEqual(pages.map(() => walked.length));
      }
      for (const query of ['limit=2', 'limit=2&includeTotalCount=false'])
        for (const page of await walk(query)) expect(page).not.toHaveProperty('totalCount');
    },
  );

  test('counts no models for an agent whose models are not listed', async () => {
    const res = await callProcedure(
      rig().api,
      `${MODELS_PATH}?agent=gemini&includeTotalCount=true`,
    );

    expect([res.status, res.body]).toEqual([
      200,
      { agentId: 'gemini', items: [], nextCursor: null, reason: 'unsupported', totalCount: 0 },
    ]);
  });
});

describe('local_agents_installed_get', () => {
  function probed(result: { claude: boolean; codex: boolean; cursor: boolean }) {
    const probeAll = vi.fn(async () => result);
    return {
      probeAll,
      api: rig({ installedAgentsCache: { probeAll, probeWithCache: async () => false } }).api,
    };
  }

  test('a request to this machine reports the probed apps', async () => {
    const { api, probeAll } = probed({ claude: true, codex: false, cursor: true });

    const res = await callProcedure(api, INSTALLED_PATH, {
      incoming: peer(LOOPBACK_PEER, { host: 'localhost:5173' }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.body).toEqual({ claude: true, codex: false, cursor: true });
    expect(probeAll).toHaveBeenCalledTimes(1);
  });

  test('without a Node request it still reports the probed apps', async () => {
    const { api, probeAll } = probed({ claude: false, codex: true, cursor: false });

    const res = await callProcedure(api, INSTALLED_PATH, { incoming: null });

    expect(res.body).toEqual({ claude: false, codex: true, cursor: false });
    expect(probeAll).toHaveBeenCalledTimes(1);
  });

  test('a failing probe answers 500 rather than a made-up record', async () => {
    const { api } = rig({
      installedAgentsCache: {
        probeAll: async () => {
          throw new Error('unexpected');
        },
        probeWithCache: async () => false,
      },
    });

    const res = await callProcedure(api, INSTALLED_PATH);

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  });
});

describe('local_agents_applyIntegrations', () => {
  test('answers an empty batch with the flat report and a snapshot', async () => {
    const res = await callProcedure(rig().api, APPLY_PATH, { body: { intents: [] } });

    expect(res.status).toBe(200);
    const parsed = AgentIntegrationsApplySuccessSchema.parse(res.body);
    expect(parsed.actions).toEqual([]);
    expect(parsed.conflicts).toEqual([]);
    expect(parsed.withheld).toEqual([]);
    expect(parsed.snapshot.probes.env).toBe('local_web');
    expect(res.body).not.toHaveProperty('report');
  });

  test('a remote peer is served at the remote tier and user-scope items stay unprobed', async () => {
    const probedScopes: string[] = [];
    const { api } = rig({
      agentIntegrations: {
        probe: (item) => {
          probedScopes.push(item.scope);
          return { state: 'absent' };
        },
      },
    });

    const res = await callProcedure(api, APPLY_PATH, {
      body: { intents: [] },
      incoming: peer(EXTERNAL_PEER, { host: 'integrations.example.com' }),
    });

    expect(res.status).toBe(200);
    const parsed = AgentIntegrationsApplySuccessSchema.parse(res.body);
    expect(parsed.snapshot.probes.env).toBe('remote_web');
    expect(parsed.snapshot.probes.satisfiers['claude/skill/user/skill-bundle-copy']).toEqual({
      state: 'unprobed',
      strictness: [],
    });
    expect(probedScopes).not.toContain('user');
  });

  test.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])(
    'loopback socket %s is served at the local tier despite forwarded metadata',
    async (remoteAddress) => {
      const probedScopes: string[] = [];
      const { api } = rig({
        agentIntegrations: {
          probe: (item) => {
            probedScopes.push(item.scope);
            return { state: 'absent' };
          },
        },
      });

      const res = await callProcedure(api, APPLY_PATH, {
        body: { intents: [] },
        incoming: peer(remoteAddress, { 'x-forwarded-for': '203.0.113.8' }),
      });

      expect(res.status).toBe(200);
      expect(AgentIntegrationsApplySuccessSchema.parse(res.body).snapshot.probes.env).toBe(
        'local_web',
      );
      expect(probedScopes).toContain('user');
    },
  );

  test.each([
    {
      label: 'the server principal is the actor when one is loaded',
      getPrincipal: () => FIXTURE_PRINCIPAL,
      expectedActor: 'principal',
    },
    {
      label: 'the actor is anonymous without a principal',
      getPrincipal: undefined,
      expectedActor: 'anonymous',
    },
  ])('$label, and identity never reaches the executor', async (actorCase) => {
    const log = loggerFactory.getLogger(`agent-integrations-${actorCase.expectedActor}-test`);
    const info = vi.spyOn(log, 'info');
    const executorCalls: Parameters<StepExecutor>[] = [];
    const { api } = rig({
      log,
      getPrincipal: actorCase.getPrincipal,
      agentIntegrations: {
        execute: (...args) => {
          executorCalls.push(args);
          return { action: 'written' };
        },
        probe: () => ({ state: 'absent' }),
      },
    });

    const res = await callProcedure(api, APPLY_PATH, {
      body: { intents: [{ satisfierId: CLAUDE_BRAIN_MCP, desired: 'present' }] },
    });

    expect(res.status).toBe(200);
    const { actions } = AgentIntegrationsApplySuccessSchema.parse(res.body);
    expect(actions).toMatchObject([
      { satisfierId: CLAUDE_BRAIN_MCP, method: 'config-entry', action: 'written', errorId: null },
    ]);
    expect(actions[0]).not.toHaveProperty('kind');
    expect(executorCalls).toHaveLength(1);
    const step = executorCalls[0]?.[0];
    expect(step).not.toHaveProperty('actor');
    expect(step).not.toHaveProperty('principalId');
    expect(step).not.toHaveProperty('writerId');
    expect(JSON.stringify(step)).not.toContain('principal-real');
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      { actor: actorCase.expectedActor, applied: 1, failed: 0, conflicts: [] },
      '[agent-integrations] batch applied',
    );
  });

  test('the agent named by the agent headers is the actor', async () => {
    const log = loggerFactory.getLogger('agent-integrations-header-agent-test');
    const info = vi.spyOn(log, 'info');
    const { api } = rig({ log, getPrincipal: () => FIXTURE_PRINCIPAL });

    const res = await callProcedure(api, APPLY_PATH, {
      body: { intents: [] },
      headers: { [SESSION_ID_HEADER]: 'agent-7', [SESSION_NAME_HEADER]: 'Release bot' },
    });

    expect(res.status).toBe(200);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ actor: 'agent' }),
      '[agent-integrations] batch applied',
    );
  });

  test('a blank agent name answers 400 without applying anything', async () => {
    const executorCalls: Parameters<StepExecutor>[] = [];
    const { api } = rig({
      agentIntegrations: {
        execute: (...args) => {
          executorCalls.push(args);
          return { action: 'written' };
        },
        probe: () => ({ state: 'absent' }),
      },
    });

    const res = await callProcedure(api, APPLY_PATH, {
      body: { intents: [{ satisfierId: CLAUDE_BRAIN_MCP, desired: 'present' }] },
      headers: { [SESSION_NAME_HEADER]: '   ' },
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'BAD_REQUEST' });
    expect(executorCalls).toEqual([]);
  });

  test.each([
    ['identity fields', { agentId: 'codex-actor', principalId: 'principal-spoof' }],
    ['a summary', { summary: 42 }],
    ['an unknown field', { futureRequestField: true }],
  ])('refuses a body carrying %s with 400 before any execution', async (_label, extra) => {
    const log = loggerFactory.getLogger('agent-integrations-strict-input-test');
    const info = vi.spyOn(log, 'info');
    let principalReads = 0;
    let executorCalls = 0;
    const { api } = rig({
      log,
      getPrincipal: () => {
        principalReads += 1;
        return FIXTURE_PRINCIPAL;
      },
      agentIntegrations: {
        execute: () => {
          executorCalls += 1;
          return { action: 'written' };
        },
        probe: () => ({ state: 'absent' }),
      },
    });

    const res = await callProcedure(api, APPLY_PATH, {
      body: { intents: [{ satisfierId: CLAUDE_BRAIN_MCP, desired: 'present' }], ...extra },
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'BAD_REQUEST' });
    expect(principalReads).toBe(0);
    expect(executorCalls).toBe(0);
    expect(info).not.toHaveBeenCalled();
  });

  test('runs in a single-file preview', async () => {
    const { api } = rig({}, { semantics: { singleFile: true } });

    const res = await callProcedure(api, APPLY_PATH, { body: { intents: [] } });

    expect(res.status).toBe(200);
    expect(AgentIntegrationsApplySuccessSchema.parse(res.body).actions).toEqual([]);
  });
});

describe('local_agents_handOff', () => {
  test('opens the app and answers an empty object', async () => {
    const calls: Array<{ exec: string; args: ReadonlyArray<string> }> = [];
    const { api } = rig({
      handoff: handoffDeps({
        spawnDetached: async (exec, args) => {
          calls.push({ exec, args: [...args] });
          return { ok: true };
        },
      }),
    });

    const res = await callProcedure(api, HANDOFF_PATH, {
      body: { target: 'claude-code', url: CLAUDE_URL },
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({});
    expect(calls).toEqual([
      { exec: '/usr/bin/open', args: ['-a', 'Claude'] },
      { exec: '/usr/bin/open', args: [CLAUDE_URL] },
    ]);
  });

  test.each([
    ['a missing target', { url: CLAUDE_URL }],
    ['an unknown target', { target: 'lovable', url: 'lovable://x' }],
    ['the removed Claude Cowork target', { target: 'claude-cowork', url: CLAUDE_URL }],
    ['a missing url', { target: 'claude-code' }],
    ['an empty url', { target: 'claude-code', url: '' }],
    ['an over-long url', { target: 'claude-code', url: `claude://${'x'.repeat(4096)}` }],
  ])('refuses %s with 400 before any spawn', async (_label, body) => {
    const spawnDetached = vi.fn(async () => ({ ok: true }) as SpawnOutcome);
    const { api } = rig({ handoff: handoffDeps({ spawnDetached }) });

    const res = await callProcedure(api, HANDOFF_PATH, { body });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'BAD_REQUEST' });
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  test('refuses malformed JSON with 400 before any spawn', async () => {
    const spawnDetached = vi.fn(async () => ({ ok: true }) as SpawnOutcome);
    const { api } = rig({ handoff: handoffDeps({ spawnDetached }) });

    const res = await callProcedure(api, HANDOFF_PATH, { rawBody: 'not-json{{' });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'BAD_REQUEST' });
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  test.each([
    ['codex', CLAUDE_URL, 'URL scheme must be codex: for target codex.'],
    ['claude-code', 'https://claude.ai/', 'URL scheme must be claude: for target claude-code.'],
  ])('refuses a %s link with the wrong scheme with 400', async (target, url, message) => {
    const spawnDetached = vi.fn(async () => ({ ok: true }) as SpawnOutcome);
    const { api } = rig({ handoff: handoffDeps({ spawnDetached }) });

    const res = await callProcedure(api, HANDOFF_PATH, { body: { target, url } });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      code: 'BAD_REQUEST',
      message,
      data: { type: 'urn:openknowledge:error:invalid-request' },
    });
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  test('refuses a cursor handoff without a workspacePath with 400', async () => {
    const spawnDetached = vi.fn(async () => ({ ok: true }) as SpawnOutcome);
    const { api } = rig({ handoff: handoffDeps({ spawnDetached }) });

    const res = await callProcedure(api, HANDOFF_PATH, {
      body: { target: 'cursor', url: CURSOR_URL },
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      code: 'BAD_REQUEST',
      message: 'workspacePath is required for cursor handoff.',
      data: { type: 'urn:openknowledge:error:invalid-request' },
    });
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  test('refuses a workspacePath outside the content directory with 403', async () => {
    const spawnDetached = vi.fn(async () => ({ ok: true }) as SpawnOutcome);
    const { api } = rig({ handoff: handoffDeps({ spawnDetached }) });

    const res = await callProcedure(api, HANDOFF_PATH, {
      body: { target: 'cursor', url: CURSOR_URL, workspacePath: '/etc/passwd' },
    });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      code: 'FORBIDDEN',
      message: 'Path escapes the content directory.',
      data: { type: 'urn:openknowledge:error:forbidden' },
    });
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  test('opens cursor on a folder inside the content directory', async () => {
    const calls: Array<{ exec: string; args: ReadonlyArray<string> }> = [];
    const contentDir = makeTempDir('ok-agents-handoff-cursor-');
    const workspacePath = join(contentDir, 'specs');
    mkdirSync(workspacePath);
    const api = buildProcedureRig({
      contentDir,
      skillsHome: makeTempDir('ok-agents-handoff-cursor-home-'),
      agents: {
        handoff: handoffDeps({
          spawnDetached: async (exec, args) => {
            calls.push({ exec, args: [...args] });
            return { ok: true };
          },
        }),
      },
    });

    const res = await callProcedure(api, HANDOFF_PATH, {
      body: { target: 'cursor', url: CURSOR_URL, workspacePath },
    });

    expect(res.status).toBe(200);
    expect(calls).toEqual([
      { exec: '/usr/local/bin/cursor', args: [workspacePath] },
      { exec: '/usr/bin/open', args: [CURSOR_URL] },
    ]);
  });

  test.each([
    {
      label: 'an app that does not open',
      handoff: handoffDeps({ spawnDetached: async () => ({ ok: false, reason: 'not-installed' }) }),
      target: 'claude-code',
      url: CLAUDE_URL,
    },
    {
      label: 'an unregistered scheme off macOS',
      handoff: handoffDeps({ platform: 'linux', isSchemeRegistered: async () => false }),
      target: 'codex',
      url: CODEX_URL,
    },
  ])('answers 404 naming the target for $label', async ({ handoff, target, url }) => {
    const { api } = rig({ handoff });

    const res = await callProcedure(api, HANDOFF_PATH, { body: { target, url } });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      code: 'NOT_FOUND',
      message: 'Required binary or application not found.',
      data: { target, type: 'urn:openknowledge:error:not-found' },
    });
  });

  test('answers 404 naming cursor when its command line tool is missing', async () => {
    const contentDir = makeTempDir('ok-agents-handoff-no-cursor-');
    const api = buildProcedureRig({
      contentDir,
      skillsHome: makeTempDir('ok-agents-handoff-no-cursor-home-'),
      agents: { handoff: handoffDeps({ resolveCursorBinary: async () => null }) },
    });

    const res = await callProcedure(api, HANDOFF_PATH, {
      body: { target: 'cursor', url: CURSOR_URL, workspacePath: contentDir },
    });

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND', data: { target: 'cursor' } });
  });

  test.each([
    ['timeout', 'Opening claude-code did not finish in time.'],
    ['spawn-error', 'Opening claude-code failed.'],
  ] as const)(
    'answers 503 without Retry-After when the open step ends in %s',
    async (reason, message) => {
      let call = 0;
      const { api } = rig({
        handoff: handoffDeps({
          spawnDetached: async () => {
            call += 1;
            return call === 1 ? { ok: true } : { ok: false, reason };
          },
        }),
      });

      const res = await callProcedure(api, HANDOFF_PATH, {
        body: { target: 'claude-code', url: CLAUDE_URL },
      });

      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBeNull();
      expect(res.body).toEqual({
        code: 'SERVICE_UNAVAILABLE',
        message,
        data: { type: 'urn:openknowledge:error:api-unavailable' },
      });
    },
  );

  test('runs in a single-file preview', async () => {
    const { api } = rig({ handoff: handoffDeps() }, { semantics: { singleFile: true } });

    const res = await callProcedure(api, HANDOFF_PATH, {
      body: { target: 'claude-code', url: CLAUDE_URL },
    });

    expect(res.status).toBe(200);
  });
});

describe('agents under the store-backed runtime', () => {
  test('every agents procedure is served', async () => {
    const { api } = rig(
      {
        acpRegistry: registry((async () => new Response(REGISTRY_CATALOG)) as typeof fetch),
        installedAgentsCache: { probeAll: async () => ({}), probeWithCache: async () => false },
        handoff: handoffDeps(),
      },
      {},
    );
    const calls: Array<[string, Parameters<typeof callProcedure>[2]]> = [
      [CATALOG_PATH, {}],
      [`${MODELS_PATH}?agent=gemini`, {}],
      [INSTALLED_PATH, {}],
      [APPLY_PATH, { body: { intents: [] } }],
      [HANDOFF_PATH, { body: { target: 'claude-code', url: CLAUDE_URL } }],
    ];

    for (const [path, init] of calls) {
      const res = await callProcedure(api, path, init);
      expect(res.body, path).not.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    }
  });
});
