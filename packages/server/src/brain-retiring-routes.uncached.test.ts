import { readdirSync, readFileSync } from 'node:fs';
import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, it } from 'vitest';
import { brainServerInfoGetOperation } from './brain-api-contract.ts';
import type { BrainApplication } from './brain-application.ts';
import { createBrainHttp } from './brain-http.ts';
import {
  PACKAGES_SCAN_ROOT,
  SKIPPED_SCAN_PACKAGES,
  SOURCE_DIRECTORY,
} from './brain-retiring-routes.reads';
import { RETIRING_BRAIN_ROUTES } from './brain-retiring-routes.ts';

const PACKAGES = new URL(`../../../${PACKAGES_SCAN_ROOT}/`, import.meta.url);

const KEPT_BRAIN_ROUTES = [`GET ${brainServerInfoGetOperation.path}`];

const CLOUD_CALLERS = [
  'daemon/src/asset-http.ts /api/delete-path',
  'daemon/src/asset-http.ts /api/rename-path',
  'daemon/src/delete-sync.ts /api/delete-path',
  'daemon/src/rename-sync.ts /api/rename-path',
  'daemon/src/sync-coordinator.ts /api/create-page',
];

const SERVING_OR_TRANSLATING_PACKAGES = new Set(SKIPPED_SCAN_PACKAGES);

function brainHttp() {
  return createBrainHttp({ skills: {} } as unknown as BrainApplication, {
    resolver: { name: 'refusing', resolve: async () => ({ outcome: 'refused' }) } as never,
    admission: {} as never,
    serverInstanceId: 'retiring-routes',
  });
}

function registeredRetiringRoutes(): string[] {
  const registered = new Set(
    brainHttp()
      .routes.filter(
        ({ method, path }) =>
          ['GET', 'POST', 'PUT', 'DELETE'].includes(method) &&
          path.startsWith('/api/') &&
          !path.includes('*'),
      )
      .map(({ method, path }) => `${method} ${path}`),
  );
  return [...registered].filter((route) => !KEPT_BRAIN_ROUTES.includes(route)).sort();
}

function productionSources(directory: URL): URL[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory())
      return entry.name === 'node_modules'
        ? []
        : productionSources(new URL(`${entry.name}/`, directory));
    return /\.(?:ts|tsx|mts)$/.test(entry.name) &&
      !/\.(?:test|e2e|type-tests)\.|test-helper|\.d\.ts$/.test(entry.name)
      ? [new URL(entry.name, directory)]
      : [];
  });
}

function retiringRouteCallers(): string[] {
  const paths = [...new Set(RETIRING_BRAIN_ROUTES.map(({ path }) => path))];
  const callers = new Set<string>();
  for (const entry of readdirSync(PACKAGES, { withFileTypes: true })) {
    if (!entry.isDirectory() || SERVING_OR_TRANSLATING_PACKAGES.has(entry.name)) continue;
    const source = new URL(`${entry.name}/${SOURCE_DIRECTORY}/`, PACKAGES);
    let files: URL[];
    try {
      files = productionSources(source);
    } catch {
      continue;
    }
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const templated = text.includes('/api/${');
      for (const path of paths) {
        const tail = path.slice('/api/'.length);
        if (
          new RegExp(`${path.replaceAll('/', '\\/')}(?![\\w/.-])`).test(text) ||
          (templated && text.includes(`'${tail}'`))
        )
          callers.add(`${file.href.slice(PACKAGES.href.length)} ${path}`);
      }
    }
  }
  return [...callers].sort();
}

describe('the /api routes kept for installed 0.x apps', () => {
  it('are exactly the routes the brain host registers besides the kept ones', () => {
    expect(registeredRetiringRoutes()).toEqual(
      RETIRING_BRAIN_ROUTES.map(({ method, path }) => `${method} ${path}`).sort(),
    );
  });

  it('are called outside the app only by the known callers', () => {
    expect(retiringRouteCallers()).toEqual(CLOUD_CALLERS);
  });

  it('each names the /v1 operation that replaces it', () => {
    const operations = new Set(
      listPublicApiProcedures(publicApiContract).map(({ route }) => route.operationId),
    );
    expect(RETIRING_BRAIN_ROUTES.filter(({ replacement }) => !operations.has(replacement))).toEqual(
      [],
    );
  });

  it('tell every caller they are deprecated, and the kept routes do not', async () => {
    const app = brainHttp();
    const headersOf = async (method: string, path: string) => {
      const response = await app.request(`https://project.test${path}`, { method });
      return {
        deprecation: response.headers.get('deprecation'),
        link: response.headers.get('link'),
      };
    };
    for (const { method, path } of RETIRING_BRAIN_ROUTES)
      expect(await headersOf(method, path), `${method} ${path}`).toEqual({
        deprecation: '@1791849600',
        link: '</v1/docs>; rel="deprecation"',
      });
    for (const route of KEPT_BRAIN_ROUTES) {
      const [method, path] = route.split(' ') as [string, string];
      expect(await headersOf(method, path), route).toEqual({ deprecation: null, link: null });
    }
  });
});
