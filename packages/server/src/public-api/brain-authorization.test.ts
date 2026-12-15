import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  listPublicApiProcedures,
  type PublicApiProcedure,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { type AnyRouter, implement, ORPCError } from '@orpc/server';
import { describe, expect, test } from 'vitest';
import * as brainPublicApi from '../brain-public-api.ts';
import { everyDocumentGranted } from '../document-grants.test-helper.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { parseDocId } from '../storage/doc-id.ts';
import { createBrainAssetLinksPublicApi } from './asset-links.ts';
import {
  type BrainPublicAuthorization,
  brainOwnership,
  createBrainPublicApiHandler,
} from './brain-authorization.ts';
import { createBrainSettingsPublicApi } from './brain-settings.ts';
import { createBrainCommentsPublicApi, DOCUMENT_COMMENT_OPERATION_IDS } from './comments.ts';
import { createDocumentAccessPublicApi, DOCUMENT_ACCESS_OPERATION_IDS } from './document-access.ts';
import { createBrainDocumentsPublicApi, DOCUMENT_SCOPED_OPERATION_IDS } from './documents.ts';
import { createBrainFileActionsPublicApi } from './file-actions.ts';
import { answeringCreatedOrExisting, createPublicApiPolicyHandler } from './handler.ts';
import { DOCUMENT_LINK_OPERATION_IDS } from './link-graph.ts';
import { localV1Routes } from './local-v1-routes.ts';
import { createBrainNamespacePublicApi } from './namespace.ts';
import { createBrainSearchPublicApi } from './search.ts';

const servedContracts = {
  brainSettings: localV1Routes.brainSettings.contract,
  comments: localV1Routes.comments.contract,
  documents: localV1Routes.documents.contract,
  access: { brains: { documents: { access: publicApiContract.brains.documents.access } } },
  assetLinks: { brains: { assetLinks: publicApiContract.brains.assetLinks } },
  fileActions: localV1Routes.fileActions.contract,
  files: localV1Routes.files.contract,
  search: localV1Routes.search.contract,
};

type RouterName = keyof typeof servedContracts;
type Tree = Record<string, unknown>;

const routerNames = Object.keys(servedContracts) as RouterName[];
const unknownBrain = { resource: 'brain', type: 'urn:openknowledge:error:unknown-brain' };
const missingBrainData: Partial<Record<RouterName, Record<string, string>>> = {
  brainSettings: unknownBrain,
  documents: unknownBrain,
  files: unknownBrain,
  fileActions: unknownBrain,
};

function at(root: unknown, path: readonly string[]): unknown {
  return path.reduce<unknown>((node, key) => (node as Tree)[key], root);
}

function place(root: Tree, path: readonly string[], value: unknown): void {
  let parent = root;
  for (const key of path.slice(0, -1)) {
    parent[key] ??= {};
    parent = parent[key] as Tree;
  }
  parent[path.at(-1) ?? ''] = value;
}

function routerFor(name: RouterName, bare?: string, unowned?: string) {
  const contract = servedContracts[name];
  const os = implement(contract).$context<{ request: Request }>();
  const authorized = os.middleware(({ next }) => next());
  const authorizedOnly = os.use(authorized);
  const api = authorizedOnly.use(brainOwnership({ projectId: 'local' }));
  const router: Tree = {};
  for (const { path, meta } of listPublicApiProcedures(contract)) {
    const key = path.join('.');
    const builder = at(key === bare ? os : key === unowned ? authorizedOnly : api, path) as {
      handler(run: () => Promise<never>): unknown;
    };
    const unused = async (): Promise<never> => {
      throw new Error('not called');
    };
    place(
      router,
      path,
      builder.handler(
        (meta.successStatuses?.length ?? 1) > 1 ? answeringCreatedOrExisting(unused) : unused,
      ),
    );
  }
  return { router: router as AnyRouter, authorized };
}

type Authorize = () => Promise<BrainPublicAuthorization>;

type RefusedOutcome = Exclude<BrainPublicAuthorization['outcome'], 'resolved'>;

const refusals: Record<
  RefusedOutcome,
  {
    readonly authorization: BrainPublicAuthorization;
    readonly status: number;
    readonly code: string;
    readonly message: string;
    readonly type: string;
  }
> = {
  anonymous: {
    authorization: { outcome: 'anonymous' },
    status: 401,
    code: 'UNAUTHORIZED',
    message: 'A project credential is required',
    type: 'urn:openknowledge:error:connection-unauthorized',
  },
  refused: {
    authorization: { outcome: 'refused' },
    status: 401,
    code: 'UNAUTHORIZED',
    message: 'A project credential is required',
    type: 'urn:openknowledge:error:connection-unauthorized',
  },
  forbidden: {
    authorization: { outcome: 'forbidden' },
    status: 403,
    code: 'FORBIDDEN',
    message: 'Project access denied',
    type: 'urn:openknowledge:error:forbidden',
  },
  unavailable: {
    authorization: { outcome: 'unavailable', cause: new Error('identity store offline') },
    status: 503,
    code: 'SERVICE_UNAVAILABLE',
    message: 'Project identity unavailable',
    type: 'urn:openknowledge:error:api-unavailable',
  },
};

const refusedOutcomes = Object.keys(refusals) as RefusedOutcome[];

function untouchable<T extends object>(touched: string[]): T {
  return new Proxy({} as T, {
    get: (_target, key) => () => {
      touched.push(String(key));
      throw new Error('provider reached');
    },
  });
}

const shippedRoutes: Record<
  RouterName,
  (authorize: Authorize, touched: string[]) => (request: Request) => Promise<Response>
> = {
  brainSettings: (authorize, touched) =>
    createBrainSettingsPublicApi({ projectId: 'local', settings: untouchable(touched), authorize }),
  comments: (authorize, touched) =>
    createBrainCommentsPublicApi({
      projectId: 'local',
      providers: untouchable(touched),
      registry: untouchable(touched),
      authorize,
    }),
  documents: (authorize, touched) =>
    createBrainDocumentsPublicApi({
      projectId: 'local',
      documents: untouchable(touched),
      registry: untouchable(touched),
      authorize,
    }),
  access: (authorize, touched) =>
    createDocumentAccessPublicApi({
      projectId: 'local',
      registry: untouchable(touched),
      documents: untouchable(touched),
      authorize,
    }),
  assetLinks: (authorize, touched) =>
    createBrainAssetLinksPublicApi({
      projectId: 'local',
      application: untouchable(touched),
      authorize,
    }),
  fileActions: (authorize, touched) =>
    createBrainFileActionsPublicApi({
      projectId: 'local',
      application: untouchable(touched),
      files: { namespace: untouchable(touched), items: untouchable(touched) },
      documentItem: untouchable(touched),
      authorize,
    }),
  files: (authorize, touched) =>
    createBrainNamespacePublicApi({
      projectId: 'local',
      files: { namespace: untouchable(touched), items: untouchable(touched) },
      authorize,
    }),
  search: (authorize, touched) =>
    createBrainSearchPublicApi({ projectId: 'local', search: untouchable(touched), authorize }),
};

const CLI = { 'openknowledge-connection-type': 'cli' };

function requestFor({ route }: PublicApiProcedure): Request {
  const url = new URL(
    route.path.replace('{brainId}', 'local').replace(/\{[^}]+\}/g, 'x'),
    'https://project.example',
  );
  return route.method === 'GET'
    ? new Request(url, { headers: { 'openknowledge-connection-type': 'cli' } })
    : new Request(url, {
        method: route.method,
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: '{}',
      });
}

describe('createBrainPublicApiHandler', () => {
  test.each(routerNames)(
    'accepts a %s router whose every procedure runs the authorization middleware',
    (name) => {
      const { router, authorized } = routerFor(name);
      expect(() => createBrainPublicApiHandler(router, authorized)).not.toThrow();
    },
  );

  test.each(
    routerNames.flatMap((name) =>
      listPublicApiProcedures(servedContracts[name]).map(({ path }) => [name, path.join('.')]),
    ),
  )('refuses a %s router whose %s comes from the bare implementer', (name, bare) => {
    const { router, authorized } = routerFor(name as RouterName, bare);
    expect(() => createBrainPublicApiHandler(router, authorized)).toThrow(
      `Public API procedure "${bare}" serves a route without the authorization middleware`,
    );
  });

  test.each(
    routerNames.flatMap((name) =>
      listPublicApiProcedures(servedContracts[name]).map(({ path }) => [name, path.join('.')]),
    ),
  )('refuses a %s router whose %s is authorized but checks no brain ownership', (name, unowned) => {
    const { router, authorized } = routerFor(name as RouterName, undefined, unowned);
    expect(() => createBrainPublicApiHandler(router, authorized)).toThrow(
      `Public API procedure "${unowned}" serves a brain route without a brainOwnership check after its authorization`,
    );
  });

  test('refuses a brain route whose ownership check runs before its authorization', () => {
    const os = implement(servedContracts.search).$context<{ request: Request }>();
    const authorized = os.middleware(({ next }) => next());
    const router = os.router({
      brains: {
        search: os
          .use(brainOwnership({ projectId: 'local' }))
          .use(authorized)
          .brains.search.handler(() => Promise.reject(new Error('not called'))),
      },
    });
    expect(() => createBrainPublicApiHandler(router, authorized)).toThrow(
      'Public API procedure "brains.search" serves a brain route without a brainOwnership check after its authorization',
    );
  });

  test('refuses a router whose procedures run a different middleware', () => {
    const { router } = routerFor('search');
    const other = implement(servedContracts.search).middleware(({ next }) => next());
    expect(() => createBrainPublicApiHandler(router, other)).toThrow(
      'Public API procedure "brains.search" serves a route without the authorization middleware',
    );
  });

  test('refuses an account route served beside brain routes without the authorization middleware', () => {
    const contract = {
      me: { settings: { get: publicApiContract.me.settings.get } },
      brains: { settings: { get: publicApiContract.brains.settings.get } },
    };
    const os = implement(contract).$context<{ request: Request }>();
    const authorized = os.middleware(({ next }) => next());
    const accountApi = os.use(authorized);
    const api = accountApi.use(brainOwnership({ projectId: 'local' }));
    const unused = () => Promise.reject(new Error('not called'));
    const project = { settings: { get: api.brains.settings.get.handler(unused) } };
    const covered = os.router({
      me: { settings: { get: accountApi.me.settings.get.handler(unused) } },
      brains: project,
    });
    expect(() => createBrainPublicApiHandler(covered, authorized)).not.toThrow();
    const bareAccount = os.router({
      me: { settings: { get: os.me.settings.get.handler(unused) } },
      brains: project,
    });
    expect(() => createBrainPublicApiHandler(bareAccount, authorized)).toThrow(
      'Public API procedure "me.settings.get" serves a route without the authorization middleware',
    );
  });

  test.each(routerNames)(
    'the unguarded policy handler refuses a %s router built with no authorization',
    (name) => {
      const { router } = routerFor(name);
      const [first] = listPublicApiProcedures(servedContracts[name]);
      expect(() => createPublicApiPolicyHandler(router)).toThrow(
        `Public API procedure "${first?.path.join('.')}" serves a brain route without an authorization middleware`,
      );
    },
  );

  test.each(
    routerNames.flatMap((name) =>
      listPublicApiProcedures(servedContracts[name]).map(({ path }) => [name, path.join('.')]),
    ),
  )(
    'the unguarded policy handler given the authorization still refuses a %s router whose %s checks no brain ownership',
    (name, unowned) => {
      const { router, authorized } = routerFor(name as RouterName, undefined, unowned);
      expect(() => createPublicApiPolicyHandler(router, { authorization: authorized })).toThrow(
        `Public API procedure "${unowned}" serves a brain route without a brainOwnership check after its authorization`,
      );
    },
  );

  test('the unguarded policy handler serves a router with no brain route and no authorization', () => {
    const contract = { me: { settings: { get: publicApiContract.me.settings.get } } };
    const os = implement(contract).$context<{ request: Request }>();
    const router = os.router({
      me: {
        settings: {
          get: os.me.settings.get.handler(() => Promise.reject(new Error('not called'))),
        },
      },
    });
    expect(() => createPublicApiPolicyHandler(router)).not.toThrow();
  });

  test('a host builds a brain router from the package subpath and its ownership check refuses another brain', async () => {
    const os = implement(servedContracts.search).$context<{ request: Request }>();
    const hostAuthorization = os.middleware(({ next }) => next());
    const searched: string[] = [];
    const router = os.router({
      brains: {
        search: os
          .use(hostAuthorization)
          .use(brainPublicApi.brainOwnership({ projectId: 'host-project' }))
          .brains.search.handler(({ input }) => {
            searched.push(input.brainId);
            return { items: [] };
          }),
      },
    });
    const handler = brainPublicApi.createBrainPublicApiHandler(router, hostAuthorization);
    const search = async (projectId: string) => {
      const request = new Request(`https://host.example/v1/brains/${projectId}/search`, {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'alpha' }),
      });
      const response = await handler.handle(request, { request });
      return { status: response?.status, body: await response?.json() };
    };
    expect(await search('other-project')).toEqual({
      status: 404,
      body: {
        defined: true,
        code: 'NOT_FOUND',
        message: 'Project not found',
        data: { type: 'urn:openknowledge:error:not-found' },
      },
    });
    expect(await search('host-project')).toMatchObject({ status: 200 });
    expect(searched).toEqual(['host-project']);
    const unowned = os.router({
      brains: {
        search: os
          .use(hostAuthorization)
          .brains.search.handler(() => Promise.reject(new Error('not called'))),
      },
    });
    expect(() => brainPublicApi.createBrainPublicApiHandler(unowned, hostAuthorization)).toThrow(
      'Public API procedure "brains.search" serves a brain route without a brainOwnership check after its authorization',
    );
  });

  test('a multi-brain host passes its brain access check as both authorization and ownership, and it refuses a brain the caller cannot reach', async () => {
    const os = implement(servedContracts.search).$context<{
      request: Request;
      reachable: readonly string[];
    }>();
    const access = brainPublicApi.brainAccess<{ reachable: readonly string[] }>(
      async (projectId, context) => context.reachable.includes(projectId),
    );
    const searched: string[] = [];
    const router = os.router({
      brains: {
        search: os.use(access).brains.search.handler(({ input }) => {
          searched.push(input.brainId);
          return { items: [] };
        }),
      },
    });
    const handler = createPublicApiPolicyHandler(router, { authorization: access });
    const search = async (projectId: string) => {
      const request = new Request(`https://host.example/v1/brains/${projectId}/search`, {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'alpha' }),
      });
      const response = await handler.handle(request, { request, reachable: ['first', 'second'] });
      return { status: response?.status, body: await response?.json() };
    };
    expect(await search('third')).toEqual({
      status: 404,
      body: {
        defined: true,
        code: 'NOT_FOUND',
        message: 'Project not found',
        data: { type: 'urn:openknowledge:error:not-found' },
      },
    });
    expect(await search('second')).toMatchObject({ status: 200 });
    expect(searched).toEqual(['second']);
  });

  test('refuses a lazy router entry rather than skipping it', () => {
    const os = implement(servedContracts.search).$context<{ request: Request }>();
    const authorized = os.middleware(({ next }) => next());
    const search = os
      .use(authorized)
      .brains.search.handler(() => Promise.reject(new Error('not called')));
    const lazy = { brains: os.brains.lazy(async () => ({ default: { search } })) };
    expect(() => createBrainPublicApiHandler(lazy, authorized)).toThrow(TypeError);
  });

  test.each(
    routerNames.flatMap((name) =>
      refusedOutcomes.map((outcome) => [name, outcome, refusals[outcome].status] as const),
    ),
  )(
    'the shipped %s router answers a %s caller with %i on every procedure it serves',
    async (name, outcome) => {
      const touched: string[] = [];
      const route = shippedRoutes[name](async () => refusals[outcome].authorization, touched);
      const procedures = listPublicApiProcedures(servedContracts[name]);
      expect(procedures.length).toBeGreaterThan(0);
      const { status, code, message, type } = refusals[outcome];
      for (const procedure of procedures) {
        const response = await route(requestFor(procedure));
        expect({
          procedure: procedure.path.join('.'),
          status: response.status,
          body: await response.json(),
        }).toEqual({
          procedure: procedure.path.join('.'),
          status,
          body: { defined: true, code, message, data: { type } },
        });
      }
      expect(touched).toEqual([]);
    },
  );

  test.each(routerNames)(
    'the shipped %s router answers another brain ID with 404 on every procedure, before reading the input or a provider',
    async (name) => {
      const touched: string[] = [];
      const route = shippedRoutes[name](
        async () => ({
          outcome: 'resolved',
          context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
        }),
        touched,
      );
      const procedures = listPublicApiProcedures(servedContracts[name]);
      const answers = [];
      for (const procedure of procedures) {
        const request = requestFor(procedure);
        const foreign = new Request(
          request.url.replace('/brains/local/', '/brains/other/'),
          request,
        );
        const response = await route(foreign);
        answers.push({
          procedure: procedure.path.join('.'),
          status: response.status,
          body: await response.json(),
        });
      }
      const data = missingBrainData[name];
      expect(answers).toEqual(
        procedures.map(({ path }) => ({
          procedure: path.join('.'),
          status: 404,
          body: {
            defined: true,
            code: 'NOT_FOUND',
            message: 'Project not found',
            data: data ?? { type: 'urn:openknowledge:error:not-found' },
          },
        })),
      );
      expect(touched).toEqual([]);
    },
  );

  test.each(routerNames)(
    'document-scoped callers cannot enter unsupported %s operations',
    async (name) => {
      const touched: string[] = [];
      const route = shippedRoutes[name](
        async () => ({
          outcome: 'resolved',
          context: { workspaceId: 'local', actor: { kind: 'principal', id: 'guest' } },
          resourceAccess: {
            scope: 'documents',
            grantedDocumentIds: everyDocumentGranted,
            documentAccess: {
              assertRequestCurrent() {},
              requireDocument: async () => {
                throw new Error('must not acquire');
              },
            },
          },
        }),
        touched,
      );
      const supported = new Set<string>([
        ...DOCUMENT_SCOPED_OPERATION_IDS,
        ...DOCUMENT_ACCESS_OPERATION_IDS,
        ...DOCUMENT_COMMENT_OPERATION_IDS,
        ...DOCUMENT_LINK_OPERATION_IDS,
      ]);
      for (const procedure of listPublicApiProcedures(servedContracts[name])) {
        if (supported.has(procedure.route.operationId)) continue;
        const response = await route(requestFor(procedure));
        expect(response.status, procedure.path.join('.')).toBe(403);
      }
      expect(touched).toEqual([]);
    },
  );

  test('document-scoped callers reach the sharing service refusal on every access operation', async () => {
    const documentId = '22222222-2222-4222-8222-222222222222';
    const calls: string[] = [];
    const refuse = async (kind: string): Promise<never> => {
      calls.push(kind);
      throw new ORPCError('FORBIDDEN', { message: 'Guests cannot manage sharing' });
    };
    const serve = createDocumentAccessPublicApi({
      projectId: 'local',
      authorize: async () => ({
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'guest' } },
        resourceAccess: {
          scope: 'documents',
          grantedDocumentIds: everyDocumentGranted,
          documentAccess: {
            assertRequestCurrent() {},
            requireDocument: async () => {
              throw new Error('must not acquire');
            },
          },
        },
        documentAccessService: {
          list: () => refuse('list'),
          get: () => refuse('get'),
          change: (input) => refuse(input.kind),
          remove: (input) => refuse(input.kind),
        },
      }),
      registry: {
        idForPath: () => parseDocId(documentId),
        pathForId: () => storedDocumentPath('guide.md'),
      },
      documents: { exists: () => true },
    });
    const path = `https://project.example/v1/brains/local/documents/${documentId}/access`;
    const requests = [
      new Request(path, { headers: CLI }),
      new Request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...CLI },
        body: JSON.stringify({ grants: [{ userId: 'recipient', role: 'viewer' }] }),
      }),
      new Request(`${path}/recipient`, { headers: CLI }),
      new Request(`${path}/recipient?grantVersion=grant`, { method: 'DELETE', headers: CLI }),
    ];
    for (const request of requests) {
      const response = await serve(request);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        code: 'FORBIDDEN',
        message: 'Guests cannot manage sharing',
      });
    }
    expect(calls).toEqual(['list', 'add', 'get', 'remove']);
  });

  test.each(routerNames)(
    'the shipped %s router records the identity store error code without its message',
    async (name) => {
      const logged: unknown[] = [];
      const ignore = () => {};
      setRuntimeLoggerFactory((logger) => ({
        error: (data) => {
          if (logger === 'public-api') logged.push(data);
        },
        warn: ignore,
        info: ignore,
        debug: ignore,
      }));
      const cause = Object.assign(new Error('identity store at 10.0.0.7 refused'), {
        code: 'ECONNREFUSED',
      });
      const route = shippedRoutes[name](async () => ({ outcome: 'unavailable', cause }), []);
      const [procedure] = listPublicApiProcedures(servedContracts[name]);
      if (procedure === undefined) throw new Error(`${name} serves no procedure`);
      const response = await route(requestFor(procedure));
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('2');
      expect(logged).toEqual([
        expect.objectContaining({ cause: { name: 'Error', code: 'ECONNREFUSED' } }),
      ]);
      expect(JSON.stringify(logged)).not.toContain('10.0.0.7');
    },
  );
});
