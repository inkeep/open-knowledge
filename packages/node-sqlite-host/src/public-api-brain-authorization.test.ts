import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import type { AnyProcedure } from '@orpc/server';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { publicApiRouterProcedures } from '../../server/src/public-api/handler.ts';
import { localV1ServedProcedures } from '../../server/src/public-api/local-v1-routes.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

const built = vi.hoisted(() => ({
  routers: [] as unknown[],
  authorizations: new Set<unknown>(),
}));

vi.mock('../../server/src/public-api/handler.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../server/src/public-api/handler.ts')>();
  return {
    ...actual,
    createPublicApiPolicyHandler: (
      ...args: Parameters<typeof actual.createPublicApiPolicyHandler>
    ) => {
      built.routers.push(args[0]);
      return actual.createPublicApiPolicyHandler(...args);
    },
  };
});

vi.mock('../../server/src/public-api/brain-authorization.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../server/src/public-api/brain-authorization.ts')>();
  return {
    ...actual,
    brainAuthorization: (...args: Parameters<typeof actual.brainAuthorization>) => {
      const middleware = actual.brainAuthorization(...args);
      built.authorizations.add(middleware);
      return middleware;
    },
  };
});

const BRAIN_ROUTE = /^\/v1\/brains\/\{brainId\}(?:\/|$)/;
const LOCALLY_SERVED: ReadonlySet<string> = localV1ServedProcedures(
  new Set([
    'standard-profile',
    'comments-repository',
    'namespace-repository',
    'asset-uploads',
  ] as const),
);

const CONTRACT_ROUTES = new Map(
  listPublicApiProcedures(publicApiContract).map(({ path, route }) => [path.join('.'), route.path]),
);

function runsBrainAuthorization(procedure: AnyProcedure): boolean {
  return procedure['~orpc'].orderedMiddlewares.some(({ middleware }) =>
    built.authorizations.has(middleware),
  );
}

let rig: FolderHostRig | undefined;

beforeAll(async () => {
  rig = await bootFolderHostRig({ 'alpha.md': '# Alpha\n' });
}, 120_000);

afterAll(async () => {
  await rig?.close();
});

describe('the folder host', () => {
  test('serves every brain-scoped /v1 route the local server served, and runs brain authorization on every brain route it builds', () => {
    const authorized = new Map<string, boolean>();
    for (const router of built.routers)
      for (const { path, procedure } of publicApiRouterProcedures(router)) {
        const name = path.join('.');
        if (!BRAIN_ROUTE.test(CONTRACT_ROUTES.get(name) ?? '')) continue;
        authorized.set(name, (authorized.get(name) ?? true) && runsBrainAuthorization(procedure));
      }
    const locallyServed = [...CONTRACT_ROUTES]
      .filter(([procedure, route]) => BRAIN_ROUTE.test(route) && LOCALLY_SERVED.has(procedure))
      .map(([procedure]) => procedure);
    expect(locallyServed.length).toBeGreaterThan(0);
    expect(locallyServed.filter((procedure) => !authorized.has(procedure))).toEqual([]);
    expect([...authorized].filter(([, runs]) => !runs).map(([procedure]) => procedure)).toEqual([]);
  });
});
