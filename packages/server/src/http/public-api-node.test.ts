import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getPublicApiMeta,
  listPublicApiProcedures,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { fetchWebsiteSkill } from '@inkeep/openknowledge-core/server';
import { BRAIN_SETTINGS, createSettingsService } from '@inkeep/openknowledge-core/settings';
import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { Hono } from 'hono';
import { describe, expect, test, vi } from 'vitest';
import { memoryStore } from '../bash/crdt-fs.test-helper.ts';
import { localPinResolver } from '../identity/principal-resolver.ts';
import { listenOnLoopback } from '../loopback-rig-test-helpers.ts';
import { createBrainBootstrapPublicApi } from '../public-api/bootstrap.ts';
import { localBrainAuthorizer } from '../public-api/brain-authorization.ts';
import { brainServerOf, createBrainServerPublicApi } from '../public-api/brain-server.ts';
import { createBrainSettingsPublicApi } from '../public-api/brain-settings.ts';
import { createBrainCommentsPublicApi } from '../public-api/comments.ts';
import { concretePath } from '../public-api/concrete-path.test-helper.ts';
import { createBrainDocumentsPublicApi } from '../public-api/documents.ts';
import { createBrainFileActionsPublicApi } from '../public-api/file-actions.ts';
import {
  brainPublicApiFamilies,
  composePublicApiHosts,
  composePublicApiOperations,
} from '../public-api/host.ts';
import { createBrainLinkGraphPublicApi } from '../public-api/link-graph.ts';
import { createLocalBrainPublicApi } from '../public-api/local-brain.ts';
import { createLocalFolderSyncCapabilitiesPublicApi } from '../public-api/local-folder-sync-capabilities.ts';
import { localV1ServedContract } from '../public-api/local-v1-routes.ts';
import { createBrainNamespacePublicApi } from '../public-api/namespace.ts';
import { createLocalOpenedBrainsApi } from '../public-api/opened-brains.ts';
import { createBrainSearchPublicApi } from '../public-api/search.ts';
import { memorySettingsStore } from '../public-api/settings-store-contract.test-helper.ts';
import { createBrainSkillsPublicApi } from '../public-api/skills.ts';
import { createBrainTrashPublicApi } from '../public-api/trash.ts';
import { withoutLocalCallSemantics } from '../public-api/without-local-call-semantics.ts';
import { createSkillRegistryApi } from '../skill-registry-api.ts';
import { createSkillCatalog } from '../skills-served/catalog.ts';
import { rawRequest } from '../synthetic-http.test-helper.ts';
import { createPublicApiNodeHandler } from './public-api-node.ts';

const registryFixture = vi.hoisted(() => {
  const calls: { url: string; rsc: string | undefined; redirect: RequestRedirect | undefined }[] =
    [];
  const fetchRegistry = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({
      url,
      rsc: (init?.headers as Record<string, string> | undefined)?.RSC,
      redirect: init?.redirect,
    });
    if (url !== 'https://www.skills.sh/') throw new Error('Unexpected skill registry request');
    return new Response('<html>no cards here</html>', { status: 200 });
  };
  return { calls, fetchRegistry };
});

vi.mock('../skill-registry-api.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../skill-registry-api.ts')>();
  return {
    ...original,
    createSkillRegistryApi: (options: Parameters<typeof original.createSkillRegistryApi>[0]) =>
      original.createSkillRegistryApi({
        ...options,
        fetch: options.fetch ?? (registryFixture.fetchRegistry as typeof fetch),
      }),
  };
});

function operationKey(route: { method: string; path: string }): string {
  return `${route.method} ${route.path}`;
}

const SERVED_PUBLIC_CONTRACT = localV1ServedContract(
  new Set(['standard-profile', 'comments-repository', 'namespace-repository']),
);

describe('createPublicApiNodeHandler brain dispatch', () => {
  interface LoggedError {
    readonly fields: Record<string, unknown>;
    readonly message: string;
  }

  async function serve(brainFetch: (request: Request) => Promise<Response | null>) {
    const errors: LoggedError[] = [];
    const log = {
      error: (fields: Record<string, unknown>, message: string) => errors.push({ fields, message }),
      warn: () => {},
      info: () => {},
      debug: () => {},
      child: () => log,
    };
    const local = new Hono();
    local.all('/v1/*', async (context) =>
      context.json({ servedBy: 'local', body: await context.req.text() }),
    );
    const handler = createPublicApiNodeHandler(
      { app: local, routeLabel: async () => undefined },
      {
        log: log as never,
        projectPublicApi: Object.assign(brainFetch, { routeLabel: async () => undefined }),
      },
    );
    const server = createServer((request, response) => {
      void handler(request, response).then((handled) => {
        if (handled) return;
        response.writeHead(418);
        response.end();
      });
    });
    const { port } = await listenOnLoopback(server);
    return {
      port,
      errors,
      close: () =>
        new Promise<void>((resolvePromise, reject) => {
          server.close((err) => (err ? reject(err) : resolvePromise()));
        }),
    };
  }

  test('the brain handler answers first and a miss leaves the body for the local handler', async () => {
    const seen: string[] = [];
    const rig = await serve(async (request) => {
      const path = new URL(request.url).pathname;
      seen.push(path);
      if (!path.endsWith('/search')) return null;
      return Response.json({ servedBy: 'project', body: await request.text() });
    });
    try {
      const payload = JSON.stringify({ query: 'q'.repeat(200 * 1024) });
      const project = await rawRequest(rig.port, '/v1/brains/p/search', {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: payload,
      });
      expect(project.status).toBe(200);
      expect(JSON.parse(project.body)).toEqual({ servedBy: 'project', body: payload });

      const local = await rawRequest(rig.port, '/v1/local/example', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: payload,
      });
      expect(local.status).toBe(200);
      expect(JSON.parse(local.body)).toEqual({ servedBy: 'local', body: payload });
      expect(seen).toEqual(['/v1/brains/p/search', '/v1/local/example']);
    } finally {
      await rig.close();
    }
  });

  test('a refused request never reaches the brain handler', async () => {
    let calls = 0;
    const rig = await serve(async () => {
      calls += 1;
      return Response.json({ servedBy: 'project' });
    });
    try {
      const rebound = await rawRequest(rig.port, '/v1/brains/p/files', {
        headers: { host: 'attacker.example' },
      });
      expect(rebound.status).toBe(403);
      const crossSite = await rawRequest(rig.port, '/v1/brains/p/search', {
        method: 'QUERY',
        headers: { origin: 'http://evil.example', 'content-type': 'text/plain' },
        body: 'query=x',
      });
      expect(crossSite.status).toBe(403);
      expect(calls).toBe(0);
      const outside = await rawRequest(rig.port, '/api/v1/projects/p/documents');
      expect(outside.status).toBe(418);
      expect(calls).toBe(0);
    } finally {
      await rig.close();
    }
  });

  test('a throwing brain handler answers a fixed 500 envelope and logs a bounded record', async () => {
    const secret = 'SENTINEL /Users/someone/private token=abc123';
    const rig = await serve(async () => {
      throw new Error(secret);
    });
    try {
      const failed = await rawRequest(rig.port, '/v1/brains/p/files', {
        headers: { 'x-request-id': 'throwing-req-1' },
      });
      expect(failed.status).toBe(500);
      const body = JSON.parse(failed.body);
      expect(body).toEqual({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Internal Server Error',
        data: {
          type: 'urn:openknowledge:error:internal',
        },
      });
      expect(failed.headers['cache-control']).toContain('no-store');
      expect(failed.headers['x-request-id']).toBe('throwing-req-1');
      expect(failed.body).not.toContain('SENTINEL');
      expect(JSON.stringify(failed.headers)).not.toContain('SENTINEL');
      expect(rig.errors).toStrictEqual([
        {
          fields: {
            procedure: undefined,
            code: 'INTERNAL_SERVER_ERROR',
            status: 500,
            requestId: 'throwing-req-1',
            cause: { name: 'Error', stack: expect.any(String) },
          },
          message: 'project public API request failed',
        },
      ]);
      expect(JSON.stringify(rig.errors)).not.toContain('SENTINEL');
    } finally {
      await rig.close();
    }
  });
});

describe('createPublicApiNodeHandler route labels', () => {
  const project = {
    projectId: 'local',
    acceptLocalAlias: true,
    authorize: localBrainAuthorizer('local'),
  };

  function servedLocally(dir: string, log: unknown) {
    const { corpus, ledger, registry } = memoryStore({});
    const catalog = createSkillCatalog({ corpus, ledger, registry });
    const unexpectedWrite = (): never => {
      throw new Error('The route sweep must not write skills');
    };
    const linkGraph = createBrainLinkGraphPublicApi({
      ...project,
      links: undefined,
      registry: { resolvePath: () => ({ ok: false, reason: 'not-found' }) },
    });
    const namespace = createBrainNamespacePublicApi({
      ...project,
      files: { namespace: {} as never, items: {} as never },
    });
    const fileActions = createBrainFileActionsPublicApi(project);
    const namespaceAndActions = composePublicApiOperations(namespace, fileActions);
    const documents = createBrainDocumentsPublicApi({
      ...project,
      documents: {} as never,
      registry: {} as never,
    });
    const brainSettings = createSettingsService({
      settings: BRAIN_SETTINGS,
      store: memorySettingsStore({}),
    });
    return createPublicApiNodeHandler(
      composePublicApiHosts(
        createLocalOpenedBrainsApi({
          projectId: project.projectId,
          acceptLocalAlias: project.acceptLocalAlias,
          principalResolver: localPinResolver(() => ({ id: 'local-person' })),
          semantics: withoutLocalCallSemantics,
          recordOpen: async () => 0,
        }),
        createSkillRegistryApi({ projectDir: dir, projectId: 'local' }),
      ),
      {
        log: log as never,
        projectPublicApi: brainPublicApiFamilies({
          bootstrap: createBrainBootstrapPublicApi({
            ...project,
            bootstrap: () => ({
              collabUrl: null,
              previewUrl: null,
              port: 4000,
              singleFile: false,
              runtimeProfile: 'store-backed',
            }),
          }),
          settings: createBrainSettingsPublicApi({
            ...project,
            settings: {
              read: async () => ({
                service: brainSettings,
                access: { kind: 'local', gitHeld: false },
              }),
              change: async () => brainSettings,
            },
          }),
          server: createBrainServerPublicApi({
            ...project,
            server: brainServerOf({
              serverInstanceId: 'route-label-server',
              runtimeVersion: '0.0.0-unknown',
              comments: true,
              search: false,
              uploads: false,
              uploadLimits: undefined,
              trashRetentionDays: undefined,
              deleteUndo: false,
              linkGraph: false,
              agentThreads: false,
              skillMoves: false,
              collaborationKeepAlive: undefined,
              editorOpenByteLimit: null,
            }),
          }),
          search: createBrainSearchPublicApi({ ...project, search: undefined }),
          ...createBrainSkillsPublicApi({
            ...project,
            websiteTransport: { fetch: fetchWebsiteSkill },
            catalog,
            namespace: { fileById: async () => undefined, fileAtPath: async () => undefined },
            stores: () => ({
              catalog,
              paths: () => [],
              documentPaths: () => [],
              readStoredHead: ledger.readStoredHead,
              historyEntries: async () => 0,
              run: unexpectedWrite,
              exclusive: (write) => write(),
              documents: {
                renameFolder: unexpectedWrite,
                renameFile: unexpectedWrite,
                deleteFolder: unexpectedWrite,
                deleteFile: unexpectedWrite,
                patchFrontmatter: unexpectedWrite,
                replaceMarkdown: unexpectedWrite,
              },
            }),
          }),
          brain: createLocalBrainPublicApi({
            ...project,
            brain: {
              folder: '/brain',
              alias: () => 'brain',
              readDetails: async () => ({ name: 'Brain', description: '' }),
              updateDetails: async ({ name = 'Brain', description = '' }) => ({
                name,
                description,
              }),
              changeAlias: async () => 'changed',
            },
          }),
          links: linkGraph,
          tags: linkGraph,
          comments: createBrainCommentsPublicApi({
            ...project,
            providers: {} as never,
            registry: {} as never,
          }),
          files: composePublicApiOperations(namespaceAndActions, documents),
          folders: namespaceAndActions,
          symlinks: namespaceAndActions,
          assets: fileActions,
          documents: composePublicApiOperations(documents, fileActions),
          trash: createBrainTrashPublicApi({
            ...project,
            operations: {} as never,
            semantics: withoutLocalCallSemantics,
          }),
          folderSync: createLocalFolderSyncCapabilitiesPublicApi(project),
        }),
      },
    );
  }

  test('every signed-in operation the local server serves refuses an unlisted connection type and none asks for a missing one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-public-api-connection-type-'));
    const log = {
      error: () => {},
      warn: () => {},
      info: () => {},
      debug: () => {},
      child: () => log,
    };
    const server = createServer((request, response) => {
      void servedLocally(dir, log)(request, response);
    });
    const { port } = await listenOnLoopback(server);
    try {
      const signedIn = listPublicApiProcedures(SERVED_PUBLIC_CONTRACT).filter(
        ({ procedure }) => getPublicApiMeta(procedure)?.permission.exempt === undefined,
      );
      expect(signedIn.length).toBeGreaterThan(0);
      const accepted: string[] = [];
      const refusedUntyped: string[] = [];
      const refusesType = async (route: (typeof signedIn)[number]['route'], type?: string) => {
        const answer = await rawRequest(port, concretePath(route.path), {
          method: route.method,
          headers: {
            'content-type': 'application/json',
            'content-length': '2',
            'openknowledge-connection-type': type,
          },
          body: route.method === 'GET' ? undefined : '{}',
        });
        return answer.status === 400 && answer.body.includes('openknowledge-connection-type');
      };
      for (const { route } of signedIn) {
        const operation = `${route.method} ${route.path}`;
        if (!(await refusesType(route, 'made-up'))) accepted.push(operation);
        if (await refusesType(route)) refusedUntyped.push(operation);
      }
      expect(accepted).toEqual([]);
      expect(refusedUntyped).toEqual([]);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('labels a request by the operation dispatch sends it to, and every request dispatch answers with no operation /v1/*', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-public-api-labels-'));
    const spans = new InMemorySpanExporter();
    const tracer = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] });
    trace.setGlobalTracerProvider(tracer);
    const access: { method: string; route: string }[] = [];
    const log = {
      error: () => {},
      warn: () => {},
      info: (fields: { event?: string; method: string; route: string }) => {
        if (fields.event === 'api.access')
          access.push({ method: fields.method, route: fields.route });
      },
      debug: () => {},
      child: () => log,
    };
    registryFixture.calls.length = 0;
    const handler = servedLocally(dir, log);
    const server = createServer((request, response) => {
      void handler(request, response);
    });
    const { port } = await listenOnLoopback(server);
    try {
      const served = new Set(
        listPublicApiProcedures(SERVED_PUBLIC_CONTRACT).map(({ route }) => operationKey(route)),
      );
      const operations = listPublicApiProcedures(publicApiContract).map(({ route }) => ({
        method: route.method,
        path: concretePath(route.path),
        route: served.has(operationKey(route)) ? route.path : '/v1/*',
      }));
      expect(operations.filter(({ route }) => route !== '/v1/*')).toHaveLength(served.size);
      expect(operations.filter(({ route }) => route === '/v1/*').length).toBeGreaterThan(0);
      const extra = [
        { method: 'GET', path: '/v1/openapi.json', route: '/v1/openapi.json' },
        { method: 'GET', path: '/v1/docs', route: '/v1/docs' },
        { method: 'GET', path: '/v1/brains/local/no-such-surface', route: '/v1/*' },
        { method: 'GET', path: '/v1/brains/local/documents/doc-id/no-such-read', route: '/v1/*' },
        {
          method: 'OPTIONS',
          path: '/v1/brains/local/search',
          route: '/v1/brains/{brainId}/search',
        },
        {
          method: 'OPTIONS',
          path: '/v1/brains/local/comments',
          route: '/v1/brains/{brainId}/comments',
        },
        { method: 'OPTIONS', path: '/v1/brains/local/no-such-surface', route: '/v1/*' },
        { method: 'HEAD', path: '/v1/brains/local/settings', route: '/v1/*' },
        { method: 'HEAD', path: '/v1/openapi.json', route: '/v1/openapi.json' },
        { method: 'GET', path: '/v1/docs/', route: '/v1/*' },
        {
          method: 'QUERY',
          path: '/v1/brains/local/search/',
          route: '/v1/brains/{brainId}/search',
        },
        {
          method: 'GET',
          path: '/v1/brains/local/comments/',
          route: '/v1/brains/{brainId}/comments',
        },
        {
          method: 'GET',
          path: '/v1/brains/local/files/',
          route: '/v1/brains/{brainId}/files',
        },
        {
          method: 'GET',
          path: '/v1/brains/local/documents/content/',
          route: '/v1/brains/{brainId}/documents/content',
        },
        {
          method: 'GET',
          path: '/v1/brains/local/./settings',
          route: '/v1/brains/{brainId}/settings',
        },
        {
          method: 'GET',
          path: '/v1/brains/local/trash/../settings',
          route: '/v1/brains/{brainId}/settings',
        },
        {
          method: 'QUERY',
          path: '/v1/brains/local/%2e/search',
          route: '/v1/brains/{brainId}/search',
        },
        {
          method: 'GET',
          path: '/v1/brains/local/%2E/settings',
          route: '/v1/brains/{brainId}/settings',
        },
      ];
      const requests = [...operations, ...extra];
      const unrouted: string[] = [];
      for (const { method, path } of requests) {
        const answer = await rawRequest(port, path, {
          method,
          headers: {
            'content-type': 'application/json',
            'content-length': '2',
            'openknowledge-connection-type': 'cli',
          },
          body: ['GET', 'HEAD', 'OPTIONS'].includes(method) ? undefined : '{}',
        });
        if (answer.status === 404 && answer.body.includes('"Route not found"'))
          unrouted.push(`${method} ${path}`);
      }
      await expect.poll(() => access.length).toBe(requests.length);
      expect(access).toEqual(requests.map(({ method, route }) => ({ method, route })));
      expect(
        requests
          .filter(({ method }) => method !== 'OPTIONS' && method !== 'HEAD')
          .filter(({ route }) => route === '/v1/*')
          .map(({ method, path }) => `${method} ${path}`),
      ).toEqual(unrouted.filter((request) => !request.startsWith('HEAD ')));
      const labels = access
        .slice(0, operations.length)
        .filter(({ route }) => route !== '/v1/*')
        .map(({ method, route }) => `${method} ${route}`);
      expect(new Set(labels).size).toBe(served.size);
      expect(registryFixture.calls).toEqual([
        { url: 'https://www.skills.sh/', rsc: '1', redirect: 'manual' },
      ]);
      await tracer.forceFlush();
      expect(
        spans
          .getFinishedSpans()
          .map((span) => [span.attributes['http.request.method'], span.attributes['http.route']]),
      ).toEqual(
        requests
          .filter(({ method }) => method !== 'OPTIONS')
          .map(({ method, route }) => [method, route]),
      );
    } finally {
      await new Promise<void>((resolvePromise, reject) => {
        server.close((err) => (err ? reject(err) : resolvePromise()));
      });
      await tracer.shutdown();
      trace.disable();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
