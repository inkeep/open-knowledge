import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createSkillRegistryApi } from './skill-registry-api.ts';
import { skillRegistryPagesContract } from './skill-registry-pages.test-helper.ts';

function fixture(options: { fetch?: typeof fetch; skillSearchGitHubFallback?: boolean } = {}) {
  return { app: createSkillRegistryApi({ projectDir: '/skill-registry', ...options }).app };
}

describe('local v1 API documentation', () => {
  test('serves the Swagger document', async () => {
    const { app } = await fixture();
    expect(
      (
        await app.request('/v1/openapi.json', {
          headers: { 'openknowledge-connection-type': 'cli' },
        })
      ).status,
    ).toBe(200);
    expect(
      (await app.request('/v1/docs', { headers: { 'openknowledge-connection-type': 'cli' } }))
        .status,
    ).toBe(200);
    const specification = (await (
      await app.request('/v1/openapi.json', { headers: { 'openknowledge-connection-type': 'cli' } })
    ).json()) as {
      paths: Record<string, unknown>;
    };
    expect(specification.paths).toHaveProperty('/v1/me/settings/themes/{themeId}');
  });
});

describe('local v1 skill registry', () => {
  test.each([
    '/v1/skill-registry/search?query=trips',
    '/v1/skill-registry?limit=5',
    '/v1/skill-registry/skill?source=acme/tools&name=writer',
    '/v1/skill-registry/skill?source=acme/tools&name=writer&includeContent=true',
    '/v1/skill-registry/discover?source=acme/tools',
  ])('serves %s as an account read, answering a skills.sh outage as retryable', async (path) => {
    const { app } = await fixture({
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    const response = await app.request(path, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).not.toBeNull();
    expect(await response.json()).toMatchObject({ code: 'REGISTRY_UNREACHABLE' });
  });

  test.each([
    ['/search?query=trips', 1],
    ['?limit=5', 1],
    ['/skill?source=acme/tools/writer', 1],
    ['/skill?source=acme/tools/writer&includeContent=true', 2],
    ['/discover?source=acme/tools', 1],
  ])('cancels the active upstream reads for %s', async (path, count) => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    onTestFinished(() => release.resolve());
    const signals: AbortSignal[] = [];
    const { app } = fixture({
      skillSearchGitHubFallback: true,
      fetch: async (_input, init) => {
        if (!init?.signal) throw new Error('Missing fetch deadline');
        signals.push(init.signal);
        if (signals.length === count) started.resolve();
        await release.promise;
        init.signal.throwIfAborted();
        return new Response(null, { status: 503 });
      },
    });
    const client = new AbortController();
    const pending = app.request(`/v1/skill-registry${path}`, {
      headers: { [CONNECTION_TYPE_HEADER]: 'cli' },
      signal: client.signal,
    });
    await started.promise;
    client.abort();
    const response = await pending;
    const reasons = signals.map((signal) => signal.reason);
    release.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(response.status).toBe(499);
    expect(await response.json()).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
    expect(signals).toHaveLength(count);
    expect(reasons).toEqual(Array.from({ length: count }, () => client.signal.reason));
  });

  test('pages the leaderboard most installs first, counting it on request', async () => {
    let answer = (_url: string) => new Response('');
    const { app } = await fixture({
      fetch: async (input) => answer(String(input instanceof Request ? input.url : input)),
    });
    await skillRegistryPagesContract({
      request: async (path) =>
        app.request(path, { headers: { 'openknowledge-connection-type': 'cli' } }),
      answerUpstream: (next) => {
        answer = next;
      },
    });
  });

  test('refuses a publisher source that climbs out of skills.sh before fetching it', async () => {
    const fetched: string[] = [];
    const { app } = await fixture({
      fetch: async (input) => {
        fetched.push(String(input instanceof Request ? input.url : input));
        return new Response('');
      },
    });
    const response = await app.request('/v1/skill-registry/discover?source=..%2Fx', {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(response.status).toBe(400);
    expect(fetched).toEqual([]);
  });

  test('with the GitHub fallback, a skills.sh search outage answers from GitHub until GitHub fails too', async () => {
    let gitHub = (): Response =>
      Response.json({ items: [{ full_name: 'acme/trips', name: 'trips' }] });
    const { app } = await fixture({
      skillSearchGitHubFallback: true,
      fetch: async (input) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.startsWith('https://api.github.com/')) return gitHub();
        return new Response('upstream down', { status: 503 });
      },
    });

    const degraded = await app.request('/v1/skill-registry/search?query=trips', {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(degraded.status).toBe(200);
    expect(await degraded.json()).toMatchObject({
      degraded: true,
      items: [{ source: 'acme/trips', name: 'trips' }],
    });

    gitHub = () => new Response('{"message":"API rate limit exceeded"}', { status: 403 });
    const down = await app.request('/v1/skill-registry/search?query=trips', {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(down.status).toBe(503);
    expect(down.headers.get('retry-after')).not.toBeNull();
    expect(await down.json()).toMatchObject({ code: 'REGISTRY_UNREACHABLE' });
  });
});

const writerListing = 'https://www.skills.sh/acme/tools/writer';
const writerCard = {
  title: 'Writer',
  description: 'Writes drafts.',
  image: 'https://img.example/writer.png',
  listingUrl: writerListing,
};
const writerSkillMd =
  '---\nname: writer\ndescription: Writes drafts and edits them.\n---\n# Writer\n';
const writerFiles = [
  { path: 'SKILL.md', text: writerSkillMd },
  { path: 'refs/guide.md', text: '# Guide\n' },
];
const bundle = (files: Record<string, string>) => () =>
  Response.json({
    files: Object.entries(files).map(([path, contents]) => ({ path, contents })),
  });
const upstreamRoutes: Record<string, () => Response | Promise<Response>> = {
  [writerListing]: () =>
    new Response(
      `<meta property="og:title" content="Writer"><meta property="og:description" content="${writerCard.description}"><meta property="og:image" content="${writerCard.image}">`,
    ),
  'https://skills.sh/api/download/acme/tools/writer': bundle({
    'SKILL.md': writerSkillMd,
    'refs/guide.md': '# Guide\n',
  }),
  'https://skills.sh/api/download/acme/tools/unlisted': bundle({
    'SKILL.md': '---\nname: unlisted\n---\n',
  }),
  'https://www.skills.sh/acme/locked': () => new Response('', { status: 403 }),
};

function upstream(
  overrides: Record<string, (signal?: AbortSignal | null) => Response | Promise<Response>> = {},
) {
  const routes = { ...upstreamRoutes, ...overrides };
  const fetched: string[] = [];
  const { app } = fixture({
    fetch: async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      fetched.push(url);
      return routes[url]?.(init?.signal) ?? new Response('', { status: 404 });
    },
  });
  return {
    fetched,
    answer: async (path: string) => {
      const response = await app.request(path, {
        headers: { [CONNECTION_TYPE_HEADER]: 'desktop' },
      });
      return { status: response.status, body: await response.json() };
    },
  };
}

describe('local v1 skill registry get and discover', () => {
  test('a preview distinguishes empty text and binary files by the original file bytes', async () => {
    const markdown = '# Writer\r\n\tDraft\n';
    const atThirtyPercent = '\u0001\u000b\u001féguide';
    const { answer } = upstream({
      'https://skills.sh/api/download/acme/tools/writer': bundle({
        'SKILL.md': `\ufeff${markdown}`,
        'empty.txt': '',
        'guide.txt': atThirtyPercent,
        'data.txt': '\u0001\u000b\u001f\u0008sample',
      }),
    });
    expect(
      await answer('/v1/skill-registry/skill?source=acme/tools&name=writer&includeContent=true'),
    ).toEqual({
      status: 200,
      body: {
        ...writerCard,
        files: [
          { path: 'SKILL.md', text: markdown },
          { path: 'empty.txt', text: '' },
          { path: 'guide.txt', text: atThirtyPercent },
          { path: 'data.txt', text: null },
        ],
      },
    });
  });

  test.each([
    ['# Writer\0', 'not-text'],
    ['# Writer\f', 'invalid-markdown-content'],
  ])(
    'SKILL.md %j prevents a content preview as %s but leaves the listing available',
    async (skillMd, type) => {
      const { answer } = upstream({
        'https://skills.sh/api/download/acme/tools/writer': bundle({ 'SKILL.md': skillMd }),
      });
      const path = '/v1/skill-registry/skill?source=acme/tools&name=writer';
      expect(await answer(path)).toEqual({ status: 200, body: writerCard });
      expect(await answer(`${path}&includeContent=true`)).toMatchObject({
        status: 400,
        body: { code: 'BAD_REQUEST', data: { type: `urn:openknowledge:error:${type}` } },
      });
    },
  );

  test('a get answers the listing card for every source that names the skill, and includeContent adds the files', async () => {
    const { answer } = upstream();
    for (const query of [
      'source=acme/tools&name=writer',
      `source=${encodeURIComponent(writerListing)}`,
      'source=acme/tools/skills/writer',
    ])
      expect(await answer(`/v1/skill-registry/skill?${query}`), query).toEqual({
        status: 200,
        body: writerCard,
      });
    expect(
      await answer('/v1/skill-registry/skill?source=acme/tools&name=writer&includeContent=true'),
    ).toEqual({ status: 200, body: { ...writerCard, files: writerFiles } });
  });

  test('a skill the registry does not list answers the no-listing card, and only includeContent answers 404 for a missing one', async () => {
    const { answer } = upstream();
    const unlisted = { title: 'unlisted', description: null, image: null, listingUrl: null };
    expect(await answer('/v1/skill-registry/skill?source=acme/tools&name=unlisted')).toEqual({
      status: 200,
      body: unlisted,
    });
    expect(
      await answer('/v1/skill-registry/skill?source=acme/tools&name=unlisted&includeContent=true'),
    ).toEqual({
      status: 200,
      body: { ...unlisted, files: [{ path: 'SKILL.md', text: '---\nname: unlisted\n---\n' }] },
    });
    expect(
      await answer('/v1/skill-registry/skill?source=acme/tools&name=ghost&includeContent=true'),
    ).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
  });

  test('a get with includeContent on a listing URL reads the files from the repository the listing names', async () => {
    const { answer } = upstream({
      'https://skills.sh/api/search?q=writer&limit=30': () =>
        Response.json({
          skills: [
            { id: 'acme/drafts/writer', name: 'writer', source: 'acme/drafts', installs: 9 },
          ],
        }),
      'https://skills.sh/api/download/acme/drafts/writer': bundle({
        'SKILL.md': '---\nname: writer\n---\n# Another repository\n',
      }),
    });
    expect(
      await answer(
        `/v1/skill-registry/skill?source=${encodeURIComponent(writerListing)}&includeContent=true`,
      ),
    ).toEqual({ status: 200, body: { ...writerCard, files: writerFiles } });
  });

  test('a get with includeContent on a listing URL answers 404 when the repository it names lacks the skill', async () => {
    const { answer } = upstream({
      'https://skills.sh/api/search?q=ghost&limit=30': () => Response.json({ skills: [] }),
    });
    expect(
      await answer(
        `/v1/skill-registry/skill?source=${encodeURIComponent('https://www.skills.sh/acme/tools/ghost')}&includeContent=true`,
      ),
    ).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
  });

  test('a get with includeContent on a listing URL whose skill name is percent-encoded reads that skill', async () => {
    const listingUrl = 'https://www.skills.sh/acme/tools/caf%C3%A9';
    const { answer } = upstream({
      [listingUrl]: () => new Response('<meta property="og:title" content="Café">'),
      'https://skills.sh/api/download/acme/tools/caf%C3%A9': bundle({
        'SKILL.md': '---\nname: café\n---\n',
      }),
    });
    expect(
      await answer(
        `/v1/skill-registry/skill?source=${encodeURIComponent(listingUrl)}&includeContent=true`,
      ),
    ).toEqual({
      status: 200,
      body: {
        title: 'Café',
        description: null,
        image: null,
        listingUrl,
        files: [{ path: 'SKILL.md', text: '---\nname: café\n---\n' }],
      },
    });
  });

  test('discover items carry the catalog source the caller can import them from', async () => {
    const { answer } = upstream({
      'https://www.skills.sh/acme/tools': () =>
        new Response('<a href="/acme/tools/writer"><span class="font-mono text-sm">7</span></a>'),
    });
    for (const source of ['acme/tools', 'acme/tools/skills/writer'])
      expect(
        await answer(`/v1/skill-registry/discover?source=${encodeURIComponent(source)}`),
        source,
      ).toEqual({
        status: 200,
        body: {
          items: [{ name: 'writer', source: 'acme/tools', description: null, installs: 7 }],
        },
      });
  });

  test.each([
    'https://www.skills.sh/site/docs.example.com/bad%',
    'skills.sh/site/docs.example.com/bad%',
  ])(
    'get and discover answer a malformed percent escape in %s as one invalid request, before fetching',
    async (source) => {
      const { answer, fetched } = upstream();
      const malformed = {
        status: 400,
        body: {
          code: 'BAD_REQUEST',
          message: 'The listing URL in source has a malformed percent-encoded character.',
        },
      };
      for (const path of ['/v1/skill-registry/skill', '/v1/skill-registry/discover'])
        expect(await answer(`${path}?source=${encodeURIComponent(source)}`), path).toMatchObject(
          malformed,
        );
      expect(fetched).toEqual([]);
    },
  );

  test('discover answers 404 for a repository the registry has no listing for, and 400 for another refusal', async () => {
    const { answer } = upstream();
    expect(await answer('/v1/skill-registry/discover?source=acme/ghost')).toMatchObject({
      status: 404,
      body: { code: 'NOT_FOUND' },
    });
    expect(await answer('/v1/skill-registry/discover?source=acme/locked')).toMatchObject({
      status: 400,
    });
  });

  test.each([503, 429])(
    'a listing HTTP %i keeps the preview files and only fails the card-only request',
    async (status) => {
      const { answer } = upstream({ [writerListing]: () => new Response(null, { status }) });
      const path = `/v1/skill-registry/skill?source=${encodeURIComponent(writerListing)}`;
      expect(await answer(path)).toMatchObject({
        status: 503,
        body: { code: 'REGISTRY_UNREACHABLE' },
      });
      expect(await answer(`${path}&includeContent=true`)).toEqual({
        status: 200,
        body: {
          title: 'writer',
          description: null,
          image: null,
          listingUrl: null,
          files: writerFiles,
        },
      });
    },
  );

  test.each([
    ['network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['timeout', () => Promise.reject(new DOMException('deadline', 'TimeoutError'))],
    [
      'read error',
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError('connection lost'));
            },
          }),
        ),
    ],
    [
      'excessive declared size',
      () => new Response('x', { headers: { 'content-length': '4194305' } }),
    ],
  ])('a listing %s leaves the downloaded preview available', async (_, listing) => {
    const { answer } = upstream({ [writerListing]: listing });
    const path = '/v1/skill-registry/skill?source=acme/tools&name=writer';
    expect(await answer(path)).toMatchObject({
      status: 503,
      body: { code: 'REGISTRY_UNREACHABLE' },
    });
    expect(await answer(`${path}&includeContent=true`)).toEqual({
      status: 200,
      body: {
        title: 'writer',
        description: null,
        image: null,
        listingUrl: null,
        files: writerFiles,
      },
    });
  });

  test('a listing that outlives its own deadline leaves the downloaded preview available', async () => {
    const deadlines = new Map<number, AbortController>();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) => {
      const controller = new AbortController();
      deadlines.set(milliseconds, controller);
      return controller.signal;
    });
    onTestFinished(() => timeout.mockRestore());
    const listing = Promise.withResolvers<AbortSignal | null | undefined>();
    const { answer } = upstream({
      [writerListing]: (signal) => {
        listing.resolve(signal);
        return new Promise<Response>((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    });
    const preview = answer(
      '/v1/skill-registry/skill?source=acme/tools&name=writer&includeContent=true',
    );
    const listingSignal = await listing.promise;
    const listingDeadline = deadlines.get(8_000);
    expect(listingDeadline).toBeDefined();
    expect(listingSignal?.aborted).toBe(false);
    listingDeadline?.abort(new DOMException('The deadline expired', 'TimeoutError'));
    expect(await preview).toEqual({
      status: 200,
      body: {
        title: 'writer',
        description: null,
        image: null,
        listingUrl: null,
        files: writerFiles,
      },
    });
  });

  test('bounds undeclared listing and leaderboard pages and keeps acquired files on overflow', async () => {
    const card = '/v1/skill-registry/skill?source=acme/tools&name=writer';
    const pageBytes = 4 * 1024 * 1024;
    const chunk = new Uint8Array(64 * 1024).fill(32);
    let cancelled = 0;
    const oversized = () => {
      let sent = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= pageBytes * 2) return controller.close();
            controller.enqueue(chunk);
            sent += chunk.byteLength;
          },
          cancel() {
            cancelled++;
          },
        }),
      );
    };
    const { answer } = upstream({
      [writerListing]: oversized,
      'https://www.skills.sh/': oversized,
    });
    for (const path of [card, '/v1/skill-registry'])
      expect(await answer(path)).toMatchObject({
        status: 503,
        body: { code: 'REGISTRY_UNREACHABLE' },
      });
    expect(await answer(`${card}&includeContent=true`)).toEqual({
      status: 200,
      body: {
        title: 'writer',
        description: null,
        image: null,
        listingUrl: null,
        files: writerFiles,
      },
    });
    expect(cancelled).toBe(3);
    const atLimit = upstream({
      [writerListing]: () =>
        new Response('<meta property="og:title" content="Full">'.padEnd(pageBytes)),
    });
    expect(await atLimit.answer(card)).toMatchObject({ status: 200, body: { title: 'Full' } });
  });

  test('a preview closes an unused listing body when the registry is unavailable', async () => {
    let closed = false;
    const { answer } = upstream({
      [writerListing]: () =>
        new Response(
          new ReadableStream({
            cancel() {
              closed = true;
            },
          }),
          { status: 503 },
        ),
    });
    expect(
      await answer('/v1/skill-registry/skill?source=acme/tools/writer&includeContent=true'),
    ).toMatchObject({ status: 200, body: { listingUrl: null, files: writerFiles } });
    expect(closed).toBe(true);
  });

  test('a get with includeContent reads the card while the files are still coming, and a missing skill answers 404 over a listing outage', async () => {
    const listingRead = Promise.withResolvers<void>();
    const downloadRead = Promise.withResolvers<void>();
    const { answer } = upstream({
      'https://www.skills.sh/acme/tools/ghost': async () => {
        listingRead.resolve();
        await downloadRead.promise;
        return new Response('', { status: 503 });
      },
      'https://skills.sh/api/download/acme/tools/ghost': async () => {
        downloadRead.resolve();
        await listingRead.promise;
        await new Promise((resolve) => setImmediate(resolve));
        return new Response('', { status: 404 });
      },
    });
    expect(
      await answer('/v1/skill-registry/skill?source=acme/tools&name=ghost&includeContent=true'),
    ).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
  });

  test('a get with includeContent answers a missing skill without waiting for a listing read that has not answered', async () => {
    const listing = Promise.withResolvers<Response>();
    onTestFinished(() => listing.resolve(new Response('', { status: 503 })));
    let stopped: unknown;
    const { answer } = upstream({
      'https://www.skills.sh/acme/tools/ghost': async (signal) => {
        if (!signal) throw new Error('Expected a listing signal');
        signal.addEventListener('abort', () => listing.reject(signal.reason), { once: true });
        try {
          return await listing.promise;
        } finally {
          await new Promise((resolve) => setImmediate(resolve));
          stopped = signal.aborted ? signal.reason : undefined;
        }
      },
      'https://skills.sh/api/download/acme/tools/ghost': () => new Response('', { status: 404 }),
    });
    expect(
      await answer('/v1/skill-registry/skill?source=acme/tools&name=ghost&includeContent=true'),
    ).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    expect(stopped).toMatchObject({ name: 'AbortError' });
  });

  test('a get that names no skill, or names a source the registry cannot read, answers 400 before fetching', async () => {
    const { answer, fetched } = upstream();
    for (const [query, code] of [
      ['source=acme/tools', 'BAD_REQUEST'],
      ['source=acme/tools&includeContent=true', 'BAD_REQUEST'],
      [
        `source=${encodeURIComponent('https://www.skills.sh/acme/tools/caf%C3')}&includeContent=true`,
        'BAD_REQUEST',
      ],
      [
        `source=${encodeURIComponent('https://github.com/acme/tools')}&name=writer`,
        'URL_NOT_ALLOWED',
      ],
    ])
      expect(await answer(`/v1/skill-registry/skill?${query}`), query).toMatchObject({
        status: 400,
        body: { code },
      });
    expect(fetched).toEqual([]);
  });
});
