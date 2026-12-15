import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/runtime-logger';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const accessLines: Record<string, unknown>[] = [];
let root: string;
let host: LocalFolderHost;
let runtimeLoggers: ReturnType<typeof setRuntimeLoggerFactory>;

beforeAll(async () => {
  runtimeLoggers = setRuntimeLoggerFactory(() => ({
    error: () => undefined,
    warn: () => undefined,
    debug: () => undefined,
    info: (data) => {
      if ((data as { event?: unknown }).event === 'api.access')
        accessLines.push(data as Record<string, unknown>);
    },
  }));
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-access-lines-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'guide.md'), '# Guide\n');
  host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  await host.settleProjection(10_000);
}, 60_000);

beforeEach(() => {
  accessLines.length = 0;
});

afterAll(async () => {
  await host?.close();
  await rm(root, { recursive: true, force: true });
  setRuntimeLoggerFactory(runtimeLoggers);
});

interface RefusedOrUnrouted {
  readonly request: string;
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly status: number;
  readonly route: string;
}

test.each<RefusedOrUnrouted>([
  {
    request: 'a /v1 path of no project family',
    method: 'GET',
    path: '/v1/brains/local/no-such-family',
    headers: {},
    status: 404,
    route: '/v1/*',
  },
  {
    request: 'a /v1 path outside the project routes',
    method: 'GET',
    path: '/v1/workspaces/w-1/brains',
    headers: {},
    status: 404,
    route: '/v1/*',
  },
  {
    request: 'a project family this host does not serve',
    method: 'GET',
    path: '/v1/brains/local/uploads',
    headers: {},
    status: 404,
    route: '/v1/*',
  },
  {
    request: 'a write refused for its Origin',
    method: 'POST',
    path: '/v1/brains/local/comments',
    headers: { origin: 'https://example.com' },
    status: 403,
    route: '/v1/brains/{brainId}/comments',
  },
  {
    request: 'a read refused for its Origin',
    method: 'GET',
    path: '/v1/brains/local/files',
    headers: { origin: 'https://example.com' },
    status: 403,
    route: '/v1/brains/{brainId}/files',
  },
  {
    request: 'an API document read refused for its Origin',
    method: 'GET',
    path: '/v1/openapi.json',
    headers: { origin: 'null' },
    status: 403,
    route: '/v1/*',
  },
  {
    request: 'a read refused for its Host',
    method: 'GET',
    path: '/v1/brains/local/files',
    headers: { host: 'rebind.example:4000' },
    status: 403,
    route: '/v1/brains/{brainId}/files',
  },
  {
    request: 'a local API read refused for its Host',
    method: 'GET',
    path: '/v1/local/metrics/reconciliation',
    headers: { host: 'rebind.example:4000' },
    status: 403,
    route: '/v1/local/metrics/reconciliation',
  },
  {
    request: 'a local API read through a dot segment refused for its Host',
    method: 'GET',
    path: '/v1/local/agents/../metrics/reconciliation',
    headers: { host: 'rebind.example:4000' },
    status: 403,
    route: '/v1/local/metrics/reconciliation',
  },
  {
    request: 'a project read through a dot segment refused for its Host',
    method: 'GET',
    path: '/v1/brains/local/documents/../files',
    headers: { host: 'rebind.example:4000' },
    status: 403,
    route: '/v1/brains/{brainId}/files',
  },
  {
    request: 'an unrouted path refused for its Host',
    method: 'GET',
    path: '/v1/workspaces/w-1/brains',
    headers: { host: 'rebind.example:4000' },
    status: 403,
    route: '/v1/*',
  },
])(
  '$request writes one access line with its status and a bounded route',
  async ({ method, path, headers, status, route }) => {
    const response = await rawRequest(host.port, path, {
      method,
      headers: { 'content-length': '0', ...headers },
    });

    expect(response.status, response.body).toBe(status);
    await vi.waitFor(() => expect(accessLines).toHaveLength(1));
    expect(accessLines).toEqual([
      {
        event: 'api.access',
        method,
        route,
        status,
        requestId: response.headers['x-request-id'],
        durationMs: expect.any(Number),
      },
    ]);
  },
);

test.each(['/v1/openapi.json', '/v1/docs'])(
  'an admitted read of %s answers with a request id and writes one access line for it',
  async (path) => {
    const response = await rawRequest(host.port, path);

    expect(response.status, response.body).toBe(200);
    await vi.waitFor(() => expect(accessLines).toHaveLength(1));
    expect({ requestId: response.headers['x-request-id'], accessLines }).toEqual({
      requestId: expect.stringMatching(/\S/),
      accessLines: [
        expect.objectContaining({
          event: 'api.access',
          method: 'GET',
          route: '/v1/*',
          status: 200,
          requestId: response.headers['x-request-id'],
        }),
      ],
    });
  },
);
