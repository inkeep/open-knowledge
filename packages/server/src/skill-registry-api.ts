import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fetchWebsiteSkill } from '@inkeep/openknowledge-core/server';
import { implement } from '@orpc/server';
import { Hono } from 'hono';
import {
  type BrainAuthorizationOptions,
  brainAuthorization,
  createBrainPublicApiHandler,
  localBrainAuthorizer,
} from './public-api/brain-authorization.ts';
import { type PublicApiServedProcedures, publicApiRouteNotFound } from './public-api/handler.ts';
import { honoRouteLabel, type PublicApiHost } from './public-api/host.ts';
import type { LocalCallSemantics } from './public-api/local-call-semantics.ts';
import { localV1Routes } from './public-api/local-v1-routes.ts';
import { createSkillRegistryReader } from './public-api/skill-registry-reader.ts';
import { withoutLocalCallSemantics } from './public-api/without-local-call-semantics.ts';
import { createPublicApiDocs } from './public-api-docs.ts';

export function deriveLocalBrainId(brainDir: string): string {
  const bytes = createHash('sha256').update(resolve(brainDir)).digest('hex').slice(0, 32).split('');
  bytes[12] = '5';
  bytes[16] = ((Number.parseInt(bytes[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  const hex = bytes.join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createSkillRegistryApi(options: {
  projectDir: string;
  projectId?: string;
  authorize?: BrainAuthorizationOptions['authorize'];
  semantics?: LocalCallSemantics;
  fetch?: typeof fetch;
  skillSearchGitHubFallback?: boolean;
}): PublicApiHost & PublicApiServedProcedures {
  const brainId = options.projectId ?? deriveLocalBrainId(options.projectDir);
  const os = implement(localV1Routes.skillRegistry.contract).$context<{ request: Request }>();
  const authorized = brainAuthorization({
    authorize: options.authorize ?? localBrainAuthorizer(brainId),
  });
  const api = os.use(authorized).use(options.semantics ?? withoutLocalCallSemantics);
  const registry = createSkillRegistryReader(
    {
      registry: options.fetch ?? ((input, init) => fetch(input, init)),
      website: { fetch: fetchWebsiteSkill },
    },
    { skillSearchGitHubFallback: options.skillSearchGitHubFallback === true },
  );
  const router = os.router({
    skillRegistry: {
      search: api.skillRegistry.search.handler(({ input, errors, signal }) =>
        registry.search(input, errors, signal),
      ),
      list: api.skillRegistry.list.handler(({ input, errors, signal }) =>
        registry.list(input, errors, signal),
      ),
      get: api.skillRegistry.get.handler(({ input, errors, signal }) =>
        registry.get(input, errors, signal),
      ),
      discover: api.skillRegistry.discover.handler(({ input, errors, signal }) =>
        registry.discover(input, errors, signal),
      ),
    },
  });
  const handler = createBrainPublicApiHandler(router, authorized);
  const docs = createPublicApiDocs();
  const app = new Hono();
  app.route('/', docs);
  app.all(
    '/v1/*',
    async (context) =>
      (await handler.handle(context.req.raw, { request: context.req.raw })) ??
      publicApiRouteNotFound(),
  );
  const docsRouteLabel = honoRouteLabel(docs);
  return {
    app,
    procedures: handler.procedures,
    routeLabel: async (method, pathname) =>
      (await docsRouteLabel(method, pathname)) ?? (await handler.routeLabel(method, pathname)),
  };
}
