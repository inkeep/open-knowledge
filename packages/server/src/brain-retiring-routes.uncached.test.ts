import { readdirSync, readFileSync } from 'node:fs';
import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, it } from 'vitest';
import type { BrainApplication } from './brain-application.ts';
import { createBrainHttp } from './brain-http.ts';
import {
  PACKAGES_SCAN_ROOT,
  SKIPPED_SCAN_PACKAGES,
  SOURCE_DIRECTORY,
} from './brain-retiring-routes.reads';
import { RETIRING_BRAIN_ROUTES } from './brain-retiring-routes.ts';

const PACKAGES = new URL(`../../../${PACKAGES_SCAN_ROOT}/`, import.meta.url);

const SERVING_OR_TRANSLATING_PACKAGES = new Set(SKIPPED_SCAN_PACKAGES);

function brainHttp() {
  return createBrainHttp({ skills: {} } as unknown as BrainApplication, {
    resolver: { name: 'refusing', resolve: async () => ({ outcome: 'refused' }) } as never,
    admission: {} as never,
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
  return [...registered].sort();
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

const RETIRING_PATHS = [...new Set(RETIRING_BRAIN_ROUTES.map(({ path }) => path))];

function routeCallsIn(text: string): string[] {
  const templated = text.includes('/api/${');
  return RETIRING_PATHS.filter((path) => {
    const tail = path.slice('/api/'.length);
    return (
      new RegExp(`${path.replaceAll('/', '\\/')}(?![\\w/.-])`).test(text) ||
      (templated && text.includes(`'${tail}'`))
    );
  });
}

function scanForRetiringRouteCallers(): { scanned: string[]; callers: string[] } {
  const scanned: string[] = [];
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
      const relative = file.href.slice(PACKAGES.href.length);
      scanned.push(relative);
      for (const path of routeCallsIn(readFileSync(file, 'utf8')))
        callers.add(`${relative} ${path}`);
    }
  }
  return { scanned, callers: [...callers].sort() };
}

describe('the /api routes kept for installed 0.x apps', () => {
  it('are exactly the /api routes the brain host registers', () => {
    expect(registeredRetiringRoutes()).toEqual(
      RETIRING_BRAIN_ROUTES.map(({ method, path }) => `${method} ${path}`).sort(),
    );
  });

  it('are not called outside the app', () => {
    const { scanned, callers } = scanForRetiringRouteCallers();
    expect(scanned).toContainEqual(expect.stringMatching(/^daemon\/src\//));
    expect(callers).toEqual([]);
  });

  it('are found by the caller scan in source that calls one', () => {
    expect(routeCallsIn("await fetch('/api/create-page', { method: 'POST' })")).toEqual([
      '/api/create-page',
    ]);
    expect(routeCallsIn(`const route = 'rename-path'; fetch(\`/api/\${route}\`)`)).toEqual([
      '/api/rename-path',
    ]);
    expect(routeCallsIn("fetch('/api/create-pages')")).toEqual([]);
  });

  it('each names the /v1 operation that replaces it', () => {
    const operations = new Set(
      listPublicApiProcedures(publicApiContract).map(({ route }) => route.operationId),
    );
    expect(RETIRING_BRAIN_ROUTES.filter(({ replacement }) => !operations.has(replacement))).toEqual(
      [],
    );
  });

  it('tell every caller they are deprecated', async () => {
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
  });
});
