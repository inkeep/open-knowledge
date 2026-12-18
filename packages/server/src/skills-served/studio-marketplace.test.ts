import { WebsiteSkillPolicyError } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { publicSkillFetchTransports } from '../skills-marketplace/fetch-transports.test-helper.ts';
import {
  acquireStudioSkill,
  discoverMarketplaceSource,
  marketplaceSkillDetail,
  popularMarketplaceSkills,
  previewMarketplaceSkill,
  searchMarketplaceSkills,
  searchMarketplaceSkillsWithGitHubFallback,
  skillSourceProblem,
} from './studio-marketplace.ts';

test('website admission refusal retains the URL-policy Problem type and message', () => {
  const message = 'Website skills require public addresses.';
  expect(skillSourceProblem(new WebsiteSkillPolicyError(message))).toMatchObject({
    problem: { status: 400, type: 'urn:openknowledge:error:url-not-allowed', title: message },
  });
});

const unreachable = { status: 503, type: 'urn:openknowledge:error:registry-unreachable' };

test.each([
  ['an HTML page', '<!doctype html><title>Down</title>'],
  ['a reshaped body', JSON.stringify({ skills: 'none' })],
])(
  'a skills.sh search that answers with %s is refused as registry-unreachable',
  async (_, body) => {
    const registry = (async () => new Response(body, { status: 200 })) as typeof fetch;
    await expect(searchMarketplaceSkills(registry, 'pdf')).rejects.toMatchObject({
      problem: unreachable,
    });
  },
);

const down = (async () => {
  throw new TypeError('fetch failed');
}) as typeof fetch;
const failing = (async () => new Response('busy', { status: 502 })) as typeof fetch;

test.each([
  ['popular', (registry: typeof fetch) => popularMarketplaceSkills(registry)],
  [
    'detail',
    (registry: typeof fetch) =>
      marketplaceSkillDetail(registry, { source: 'acme/tools', name: 'pdf' }),
  ],
  [
    'discover',
    (registry: typeof fetch) =>
      discoverMarketplaceSource(publicSkillFetchTransports(registry), 'acme/tools'),
  ],
  [
    'import',
    (registry: typeof fetch) =>
      acquireStudioSkill(publicSkillFetchTransports(registry), 'acme/tools', 'pdf'),
  ],
])('a skills.sh outage during %s answers 503 registry-unreachable', async (_, call) => {
  await expect(call(down)).rejects.toMatchObject({ problem: unreachable });
  await expect(call(failing)).rejects.toMatchObject({ problem: unreachable });
});

test.each([
  ['search', (registry: typeof fetch) => searchMarketplaceSkills(registry, 'pdf')],
  ['popular', (registry: typeof fetch) => popularMarketplaceSkills(registry)],
  [
    'discover',
    (registry: typeof fetch) =>
      discoverMarketplaceSource(publicSkillFetchTransports(registry), 'acme/tools'),
  ],
  [
    'import',
    (registry: typeof fetch) =>
      acquireStudioSkill(publicSkillFetchTransports(registry), 'acme/tools', 'pdf'),
  ],
])('a skills.sh outage during %s keeps the network failure as its cause', async (_, call) => {
  const dns = Object.assign(new Error('getaddrinfo ENOTFOUND skills.sh'), { code: 'ENOTFOUND' });
  const offline = (async () => {
    throw new TypeError('fetch failed', { cause: dns });
  }) as typeof fetch;
  const refusal: unknown = await call(offline).catch((error: unknown) => error);
  expect(refusal).toMatchObject({ problem: unreachable });
  const causes: unknown[] = [];
  for (let node = refusal; node instanceof Error; node = node.cause) causes.push(node);
  expect(causes).toContain(dns);
});

test.each([
  'https://www.skills.sh/site/127.0.0.1/pdf',
  'https://www.skills.sh/site/10.0.0.8/pdf',
  'https://www.skills.sh/site/printer.local/pdf',
  'https://www.skills.sh/site/metadata.internal/pdf',
])('a website source on an internal host is refused before any fetch: %s', async (source) => {
  const fetched: string[] = [];
  const registry = (async (input: RequestInfo | URL) => {
    fetched.push(String(input));
    return new Response('{}');
  }) as typeof fetch;
  await expect(
    acquireStudioSkill(publicSkillFetchTransports(registry), source, undefined),
  ).rejects.toMatchObject({
    problem: { status: 400, type: 'urn:openknowledge:error:url-not-allowed' },
  });
  expect(fetched).toEqual([]);
});

test.each([
  [0x00, 'not-text'],
  [0x01, 'invalid-markdown-content'],
  [0x08, 'invalid-markdown-content'],
  [0x0b, 'invalid-markdown-content'],
  [0x0c, 'invalid-markdown-content'],
  [0x1b, 'invalid-markdown-content'],
])('a preview refuses control character %i in SKILL.md as %s', async (code, type) => {
  const contents = `# Writer\nDraft${String.fromCharCode(code)}\n`;
  const transports = publicSkillFetchTransports(async () =>
    Response.json({ files: [{ path: 'SKILL.md', contents }] }),
  );
  await expect(
    previewMarketplaceSkill(transports, { source: 'acme/tools', name: 'writer' }),
  ).rejects.toMatchObject({
    problem: { status: 400, type: `urn:openknowledge:error:${type}` },
  });
});

const websiteCatalog = 'docs.example.com';

test.each([
  [
    'discover',
    (site: typeof fetch) =>
      discoverMarketplaceSource(publicSkillFetchTransports(site), websiteCatalog),
  ],
  [
    'get with content',
    (site: typeof fetch) =>
      previewMarketplaceSkill(publicSkillFetchTransports(site), {
        source: websiteCatalog,
        name: 'pdf',
      }),
  ],
])(
  'a %s of a website that has no skill index answers 404, and one with an unreadable index answers 400',
  async (_, call) => {
    const noIndex = (async () => new Response('', { status: 404 })) as typeof fetch;
    await expect(call(noIndex)).rejects.toMatchObject({
      problem: { status: 404, type: 'urn:openknowledge:error:not-found' },
    });
    const unreadable = (async () => new Response('<!doctype html>')) as typeof fetch;
    await expect(call(unreadable)).rejects.toMatchObject({
      problem: { status: 400, type: 'urn:openknowledge:error:invalid-request' },
    });
  },
);

function skillsShDown(gitHub: () => Response): {
  readonly fetch: typeof fetch;
  readonly requested: string[];
} {
  const requested: string[] = [];
  const stub = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    requested.push(url);
    if (url.startsWith('https://api.github.com/')) return gitHub();
    return new Response('busy', { status: 503 });
  }) as typeof fetch;
  return { fetch: stub, requested };
}

const rateLimitedGitHub = () =>
  new Response('{"message":"API rate limit exceeded"}', { status: 403 });

const unreachableGitHub = (): Response => {
  throw new TypeError('fetch failed');
};

test('a skills.sh search outage falls back to a GitHub topic search and reports it as degraded', async () => {
  const registry = skillsShDown(() =>
    Response.json({
      items: [{ full_name: 'acme/pdf-tools', name: 'pdf-tools', description: 'PDF skills' }],
    }),
  );
  await expect(
    searchMarketplaceSkillsWithGitHubFallback(registry.fetch, ' pdf ', 5),
  ).resolves.toEqual({
    items: [
      {
        id: 'acme/pdf-tools',
        name: 'pdf-tools',
        source: 'acme/pdf-tools',
        description: 'PDF skills',
        installs: null,
        publisher: 'acme',
      },
    ],
    backend: 'github_fallback',
    degraded: true,
  });
  expect(registry.requested).toEqual([
    'https://skills.sh/api/search?q=pdf&limit=5',
    'https://api.github.com/search/repositories?q=pdf%20topic%3Aagent-skills&per_page=5',
  ]);
});

test.each([
  ['a rate limit', rateLimitedGitHub, 'GitHub fallback returned 403.'],
  ['a network failure', unreachableGitHub, 'GitHub fallback request failed.'],
])('a search whose GitHub fallback also fails with %s is refused', async (_, gitHub, detail) => {
  await expect(
    searchMarketplaceSkillsWithGitHubFallback(skillsShDown(gitHub).fetch, 'pdf'),
  ).rejects.toMatchObject({
    problem: {
      status: 502,
      type: 'urn:openknowledge:error:internal',
      options: { detail },
    },
  });
  await expect(
    searchMarketplaceSkillsWithGitHubFallback(
      skillsShDown(gitHub).fetch,
      'pdf',
      30,
      'registry-unreachable',
    ),
  ).rejects.toMatchObject({ problem: unreachable });
});

test('a search aborted while skills.sh is answering never falls back to GitHub', async () => {
  const requested: string[] = [];
  const registry = ((input: RequestInfo | URL, init?: RequestInit) => {
    requested.push(String(input));
    return new Promise<Response>((_, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }) as typeof fetch;
  const closing = new AbortController();
  const search = searchMarketplaceSkillsWithGitHubFallback(
    registry,
    'pdf',
    5,
    'registry-unreachable',
    closing.signal,
  );
  closing.abort(new Error('the project is closing'));
  await expect(search).rejects.toMatchObject({ problem: unreachable });
  expect(requested).toEqual(['https://skills.sh/api/search?q=pdf&limit=5']);
});

test('a search aborted while its GitHub fallback is answering is refused as unreachable, not as a GitHub failure', async () => {
  const requested: string[] = [];
  const closing = new AbortController();
  const registry = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requested.push(url);
    if (!url.startsWith('https://api.github.com/'))
      return Promise.resolve(new Response('busy', { status: 503 }));
    setTimeout(() => closing.abort(new Error('the project is closing')), 0);
    return new Promise<Response>((_, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }) as typeof fetch;
  await expect(
    searchMarketplaceSkillsWithGitHubFallback(registry, 'pdf', 5, 'internal', closing.signal),
  ).rejects.toMatchObject({ problem: unreachable });
  expect(requested).toEqual([
    'https://skills.sh/api/search?q=pdf&limit=5',
    'https://api.github.com/search/repositories?q=pdf%20topic%3Aagent-skills&per_page=5',
  ]);
});

test('a search reaches GitHub only when skills.sh is unreachable', async () => {
  const requested: string[] = [];
  const registry = (async (input: RequestInfo | URL) => {
    requested.push(String(input));
    return Response.json({ skills: [{ id: 'acme/tools/pdf', name: 'pdf', source: 'acme/tools' }] });
  }) as typeof fetch;
  await expect(searchMarketplaceSkillsWithGitHubFallback(registry, 'pdf')).resolves.toMatchObject({
    backend: 'skills.sh',
    degraded: false,
    items: [{ name: 'pdf', source: 'acme/tools' }],
  });
  await expect(searchMarketplaceSkillsWithGitHubFallback(registry, 'p')).rejects.toMatchObject({
    problem: { status: 400, type: 'urn:openknowledge:error:invalid-request' },
  });
  expect(requested).toEqual(['https://skills.sh/api/search?q=pdf&limit=30']);
});
