import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENKNOWLEDGE_PLUGINS_REPO } from '@inkeep/openknowledge-core/constants/skills';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  type LocalFolderHost,
  startLocalFolderHost,
} from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { testAuthorityRegistryPath } from '../../../../test-support/server-authority-registry.test-helper.ts';
import { getBrowserBrainPrincipal } from '../../src/lib/brain-capabilities';
import { queryClient } from '../../src/lib/data/query-client';
import { loadResource } from '../../src/lib/data/resource';
import { discoveredSkills } from '../../src/lib/data/resources/discovered-skills';
import { popularSkills } from '../../src/lib/data/resources/popular-skills';
import { setBrainRuntime } from '../../src/lib/runtime-profile';

const REGISTRY_ORIGIN = 'https://www.skills.sh';

const LEADERBOARD =
  '{"skillId":"pr-writer","source":"acme/review-kit","installs":120}' +
  '{"skillId":"design-notes","source":"acme/design","installs":50}';

const PUBLISHER_PAGE =
  `<a href="/${OPENKNOWLEDGE_PLUGINS_REPO}/open-knowledge-write-skill"><span>open-knowledge-write-skill</span>` +
  '<span class="font-mono">1,204</span></a>' +
  `<a href="/${OPENKNOWLEDGE_PLUGINS_REPO}/write-docs"><span>write-docs</span>` +
  '<span class="font-mono">87</span></a>';

const MARKETPLACE_URL = `https://raw.githubusercontent.com/${OPENKNOWLEDGE_PLUGINS_REPO}/HEAD/.claude-plugin/marketplace.json`;

const MARKETPLACE = {
  plugins: [
    {
      name: 'write-skill',
      description: 'Author a skill.',
      source: './plugins/open-knowledge-write-skill',
      skills: ['./skills/open-knowledge-write-skill'],
    },
  ],
};

const REGISTRY_PAGES: Readonly<Record<string, string>> = {
  '/': LEADERBOARD,
  [`/${OPENKNOWLEDGE_PLUGINS_REPO}`]: PUBLISHER_PAGE,
};

interface HostRequest {
  readonly path: string;
  readonly authorization: string | null;
  readonly cookie: string | null;
}

const nativeFetch = globalThis.fetch;
let sandbox: string;
let host: LocalFolderHost;
let advertisedProfile: unknown;
let hostRequests: HostRequest[];
let registryRequests: string[];

function folderHostWindowFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(
    input instanceof Request ? input : new URL(String(input), `${host.url}/`),
    init,
  );
  const url = new URL(request.url);
  if (url.origin === new URL(host.url).origin) {
    hostRequests.push({
      path: `${url.pathname}${url.search}`,
      authorization: request.headers.get('authorization'),
      cookie: request.headers.get('cookie'),
    });
    return nativeFetch(request);
  }
  if (url.href === MARKETPLACE_URL) {
    registryRequests.push(url.href);
    return Promise.resolve(Response.json(MARKETPLACE));
  }
  if (url.origin === REGISTRY_ORIGIN) {
    registryRequests.push(url.pathname);
    const page = REGISTRY_PAGES[url.pathname];
    return Promise.resolve(
      page === undefined ? new Response('', { status: 404 }) : new Response(page),
    );
  }
  return Promise.reject(new TypeError(`no route for ${url.href}`));
}

beforeAll(async () => {
  sandbox = await realpath(await mkdtemp(join(tmpdir(), 'ok-skill-registry-signed-out-')));
  await writeFile(join(sandbox, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(sandbox, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'notes.md'), '# Notes\n');
  host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(sandbox, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(sandbox, 'home'),
    port: 0,
  });
  const config = await nativeFetch(`${host.url}/v1/brains/local/bootstrap`);
  expect(config.status).toBe(200);
  advertisedProfile = ((await config.json()) as { readonly runtimeProfile?: unknown })
    .runtimeProfile;
}, 120_000);

afterAll(async () => {
  await host?.close();
  if (sandbox !== undefined) await rm(sandbox, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
  setBrainRuntime(false);
});

describe("a signed-out folder host window's Explore skills lists", () => {
  test('the folder host tells its windows they run the store-backed profile', () => {
    expect(advertisedProfile).toBe('store-backed');
  });

  test('load from the folder host with no principal and no credential, in the store-backed profile', async () => {
    hostRequests = [];
    registryRequests = [];
    vi.stubGlobal('window', { location: new URL(`${host.url}/`) });
    vi.stubGlobal('fetch', folderHostWindowFetch);
    setBrainRuntime(true);
    expect(getBrowserBrainPrincipal()).toBeNull();

    const popular = await loadResource(popularSkills, {}, 24);
    const discovered = await loadResource(discoveredSkills, {});

    expect(popular).toMatchObject({
      items: [
        { source: 'acme/review-kit', name: 'pr-writer', description: null, installs: 120 },
        { source: 'acme/design', name: 'design-notes', description: null, installs: 50 },
      ],
    });
    expect(discovered).toEqual({
      items: [
        {
          name: 'open-knowledge-write-skill',
          source: OPENKNOWLEDGE_PLUGINS_REPO,
          description: 'Author a skill.',
          installs: 1204,
        },
      ],
    });
    expect(hostRequests).toHaveLength(2);
    expect(hostRequests.every(({ authorization, cookie }) => !authorization && !cookie)).toBe(true);
    expect(registryRequests.sort()).toEqual(
      ['/', `/${OPENKNOWLEDGE_PLUGINS_REPO}`, MARKETPLACE_URL].sort(),
    );
  });
});
