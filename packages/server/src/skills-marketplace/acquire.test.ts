import {
  SkillFetchError,
  SkillNotFoundError,
  SkillRegistryUnreachableError,
} from '@inkeep/openknowledge-core';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { previewMarketplaceSkill } from '../skills-served/studio-marketplace.ts';
import {
  acquireMarketplaceSkill,
  discoverMarketplaceCatalog,
  discoverMarketplaceSkills,
  isBinary,
  SourceNotAvailableError,
} from './acquire.ts';
import { publicSkillFetchTransports } from './fetch-transports.test-helper.ts';

const text = (value: string) => new TextEncoder().encode(value);

const LIMITS = { fileBytes: 1024, totalBytes: 4096 };

test('an explicitly supplied website-policy transport is separate from registry fetch', async () => {
  const origin = 'https://skills.fixture.example';
  const registry: typeof fetch = async () => {
    throw new Error('Registry transport used for a website');
  };
  const website = fakeFetch({
    [`${origin}/.well-known/agent-skills/index.json`]: () =>
      Response.json({ skills: [{ name: 'writer', files: ['SKILL.md'] }] }),
    [`${origin}/.well-known/agent-skills/writer/SKILL.md`]: () => new Response('# Writer\n'),
  });
  const acquired = await acquireMarketplaceSkill(
    'skills.fixture.example',
    'writer',
    { registry: registry, website: { fetch: website } },
    LIMITS,
    undefined,
  );
  expect(new TextDecoder().decode(acquired.files[0]?.bytes)).toBe('# Writer\n');
});

test('cancelling website discovery stops the current index and prevents a second candidate', async () => {
  const client = new AbortController();
  const entered = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  onTestFinished(() => release.resolve());
  const attempts: string[] = [];
  const website: typeof fetch = async (input, init) => {
    if (!init?.signal) throw new Error('Missing index deadline');
    attempts.push(String(input));
    entered.resolve(init.signal);
    await release.promise;
    init.signal.throwIfAborted();
    return new Response(null, { status: 404 });
  };
  const pending = discoverMarketplaceCatalog('docs.example.com', {
    ...publicSkillFetchTransports(website),
    signal: client.signal,
  });
  const upstream = await entered.promise;
  client.abort();
  release.resolve();
  await expect(pending).rejects.toBe(client.signal.reason);
  expect(upstream.reason).toBe(client.signal.reason);
  expect(attempts).toEqual(['https://docs.example.com/.well-known/agent-skills/index.json']);
});

test('a cancelled website preview stops all active file reads before starting queued files', async () => {
  const files = ['SKILL.md', ...Array.from({ length: 12 }, (_, index) => `${index}.md`)];
  const client = new AbortController();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  onTestFinished(() => release.resolve());
  const reads: AbortSignal[] = [];
  const website: typeof fetch = async (input, init) => {
    if (String(input).endsWith('index.json'))
      return Response.json({ skills: [{ name: 'writer', files }] });
    if (!init?.signal) throw new Error('Missing file deadline');
    reads.push(init.signal);
    started.resolve();
    await release.promise;
    init.signal.throwIfAborted();
    return new Response('body');
  };
  const pending = previewMarketplaceSkill(
    { ...publicSkillFetchTransports(website), signal: client.signal },
    { source: 'docs.example.com', name: 'writer' },
  );
  await started.promise;
  const active = reads.length;
  client.abort();
  release.resolve();
  await expect(pending).rejects.toBe(client.signal.reason);
  expect(active).toBeGreaterThan(1);
  expect(active).toBeLessThan(files.length);
  expect(reads).toHaveLength(active);
  for (const read of reads) expect(read.reason).toBe(client.signal.reason);
});

test('Node website-policy injection retains consumer streaming byte limits', async () => {
  const origin = 'https://skills.fixture.example';
  const website = fakeFetch({
    [`${origin}/.well-known/agent-skills/index.json`]: () =>
      Response.json({ skills: [{ name: 'writer', files: ['SKILL.md'] }] }),
    [`${origin}/.well-known/agent-skills/writer/SKILL.md`]: () =>
      new Response('x'.repeat(LIMITS.fileBytes + 1)),
  });
  await expect(
    acquireMarketplaceSkill(
      'skills.fixture.example',
      'writer',
      { registry: website, website: { fetch: website } },
      LIMITS,
      undefined,
    ),
  ).rejects.toThrow(/1024 bytes/);
});

function fakeFetch(routes: Record<string, () => Response>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    const route = routes[url];
    if (!route) return new Response(`no route ${url}`, { status: 404 });
    return route();
  }) as typeof fetch;
}

const download = (repo: string, name: string) =>
  `https://skills.sh/api/download/acme/${repo}/${name}`;

const bundle = (files: Record<string, string>) => () =>
  Response.json({
    files: Object.entries(files).map(([path, contents]) => ({ path, contents })),
    hash: 'h',
  });

const listing = (repo: string, names: string[]) => () =>
  new Response(
    names
      .map((name) => `<a href="/acme/${repo}/${name}"><span class="font-mono text-sm">1</span></a>`)
      .join(''),
  );

const skillsSh = {
  'https://www.skills.sh/acme/kit': listing('kit', ['writer', 'reader']),
  [download('kit', 'writer')]: bundle({
    'SKILL.md': '---\nname: writer\n---\nWrite.\n',
    'refs/guide.md': '# Guide\n',
  }),
  [download('kit', 'reader')]: bundle({ 'SKILL.md': '---\nname: reader\n---\nRead.\n' }),
};

describe('acquireMarketplaceSkill', () => {
  test('an owner/repo shorthand with a skill name fetches that skill bundle from skills.sh', async () => {
    const skill = await acquireMarketplaceSkill(
      'acme/kit',
      'writer',
      publicSkillFetchTransports(fakeFetch(skillsSh)),
      LIMITS,
    );
    expect(skill.name).toBe('writer');
    expect(skill.files.map((file) => file.path).sort()).toEqual(['SKILL.md', 'refs/guide.md']);
    expect(
      new TextDecoder().decode(skill.files.find((f) => f.path === 'refs/guide.md')?.bytes),
    ).toBe('# Guide\n');
  });

  test('a subpath selects the skill without a skill name', async () => {
    const skill = await acquireMarketplaceSkill(
      'acme/kit/skills/writer',
      undefined,
      publicSkillFetchTransports(fakeFetch(skillsSh)),
      LIMITS,
    );
    expect(skill.name).toBe('writer');
    expect(skill.files).toHaveLength(2);
  });

  test('a single-skill repo without a skill name fetches the one listed skill', async () => {
    const skill = await acquireMarketplaceSkill(
      'acme/solo',
      undefined,
      {
        registry: fakeFetch({
          'https://www.skills.sh/acme/solo': listing('solo', ['only']),
          [download('solo', 'only')]: bundle({ 'SKILL.md': '---\nname: only\n---\n' }),
        }),
        website: {
          fetch: fakeFetch({
            'https://www.skills.sh/acme/solo': listing('solo', ['only']),
            [download('solo', 'only')]: bundle({ 'SKILL.md': '---\nname: only\n---\n' }),
          }),
        },
      },
      LIMITS,
    );
    expect(skill.name).toBe('only');
  });

  test('a multi-skill repo without a skill name names the choices', async () => {
    await expect(
      acquireMarketplaceSkill(
        'acme/kit',
        undefined,
        publicSkillFetchTransports(fakeFetch(skillsSh)),
        LIMITS,
      ),
    ).rejects.toThrow(
      /several skills; pass skill: writer, reader|several skills; pass skill: reader, writer/,
    );
  });

  test('a repo skills.sh lists no skill in, named without a skill, is reported as missing', async () => {
    await expect(
      acquireMarketplaceSkill(
        'acme/empty',
        undefined,
        publicSkillFetchTransports(
          fakeFetch({ 'https://www.skills.sh/acme/empty': listing('empty', []) }),
        ),
        LIMITS,
      ),
    ).rejects.toBeInstanceOf(SkillNotFoundError);
  });

  test('a skill skills.sh does not have is reported as missing', async () => {
    await expect(
      acquireMarketplaceSkill(
        'acme/kit',
        'ghost',
        publicSkillFetchTransports(fakeFetch(skillsSh)),
        LIMITS,
      ),
    ).rejects.toThrow(/No skill ghost in acme\/kit/);
  });

  test('a skills.sh URL resolves through the marketplace search', async () => {
    const skill = await acquireMarketplaceSkill(
      'https://skills.sh/acme/kit/writer',
      undefined,
      {
        registry: fakeFetch({
          ...skillsSh,
          'https://skills.sh/api/search?q=writer&limit=30': () =>
            Response.json({
              skills: [{ id: 'acme/kit/writer', name: 'writer', source: 'acme/kit', installs: 1 }],
            }),
        }),
        website: {
          fetch: fakeFetch({
            ...skillsSh,
            'https://skills.sh/api/search?q=writer&limit=30': () =>
              Response.json({
                skills: [
                  { id: 'acme/kit/writer', name: 'writer', source: 'acme/kit', installs: 1 },
                ],
              }),
          }),
        },
      },
      LIMITS,
    );
    expect(skill.files).toHaveLength(2);
  });

  test('checks UTF-8 file and bundle sizes before encoding the entry that crosses either limit', async () => {
    const first = 'a'.repeat(200);
    const overFile = '漢'.repeat(86);
    const overTotal = '🌱'.repeat(26);
    const limits = { fileBytes: 256, totalBytes: 300 };
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    onTestFinished(() => encode.mockRestore());
    const read = (contents: string) =>
      acquireMarketplaceSkill(
        'acme/kit',
        'writer',
        publicSkillFetchTransports(
          fakeFetch({
            [download('kit', 'writer')]: bundle({ 'SKILL.md': first, 'guide.md': contents }),
          }),
        ),
        limits,
      );
    await expect(read(overFile)).rejects.toThrow('Skill file exceeds 256 bytes: guide.md');
    await expect(read(overTotal)).rejects.toThrow('Skill bundle exceeds 300 bytes.');
    expect(encode.mock.calls.some(([value]) => value === first)).toBe(true);
    expect(encode.mock.calls.some(([value]) => value === overFile || value === overTotal)).toBe(
      false,
    );
    const exact = '🌱'.repeat(25);
    const acquired = await read(exact);
    expect(acquired.files[1]?.bytes).toEqual(text(exact));
  });

  test.each([
    '{',
    '{"files":[null]}',
    '{"files":[{"path":"x","contents":42}]}',
    '{"files":[{"path":"SKILL.md","contents":"a"},{"path":"SKILL.md","contents":"b"}]}',
    '{"files":[{"path":"SKILL.md","contents":"a"},{"path":"./SKILL.md","contents":"b"}]}',
    '{"files":[{"path":"refs/a.md","contents":"a"},{"path":"refs//a.md","contents":"b"}]}',
    '{"files":[{"path":"refs/a.md","contents":"a"},{"path":"refs\\\\a.md","contents":"b"}]}',
  ])('a malformed download is refused as a malformed bundle: %s', async (contents) => {
    await expect(
      acquireMarketplaceSkill(
        'acme/kit',
        'writer',
        publicSkillFetchTransports(async () => new Response(contents)),
        LIMITS,
      ),
    ).rejects.toThrow('skills.sh returned a malformed bundle for acme/kit/writer');
  });

  test('a download whose connection drops below the caps fails as an unreachable registry', async () => {
    const dropped = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"files":['));
            controller.error(new TypeError('connection lost'));
          },
        }),
      );
    const read = acquireMarketplaceSkill(
      'acme/kit',
      'writer',
      publicSkillFetchTransports(fakeFetch({ [download('kit', 'writer')]: dropped })),
      LIMITS,
    );
    await expect(read).rejects.toBeInstanceOf(SkillRegistryUnreachableError);
    await expect(read).rejects.toThrow(
      new SkillRegistryUnreachableError(
        'skills.sh stopped sending the download for acme/kit/writer.',
      ),
    );
  });

  const refusals = [
    ['HTTP 404', { status: 404 }, 'No skill writer in acme/kit'],
    ['HTTP 503', { status: 503 }, 'skills.sh download for acme/kit/writer returned HTTP 503'],
    ['HTTP 403', { status: 403 }, 'skills.sh download for acme/kit/writer returned HTTP 403'],
    [
      'an oversized declared length',
      { headers: { 'content-length': String(1024 * 1024) } },
      `Skill bundle exceeds ${LIMITS.totalBytes} bytes.`,
    ],
  ] as const;

  test.each(refusals)(
    'a download refused on %s keeps its refusal when its body already failed',
    async (_, init, refusal) => {
      const failed = () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new TypeError('terminated'));
            },
          }),
          init,
        );
      await expect(
        acquireMarketplaceSkill(
          'acme/kit',
          'writer',
          publicSkillFetchTransports(fakeFetch({ [download('kit', 'writer')]: failed })),
          LIMITS,
        ),
      ).rejects.toThrow(refusal);
    },
  );

  test.each(refusals)(
    'a download refused on %s releases its response body',
    async (_, init, refusal) => {
      let cancelled = false;
      const refused = () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new TextEncoder().encode(' '));
            },
            cancel() {
              cancelled = true;
            },
          }),
          init,
        );
      await expect(
        acquireMarketplaceSkill(
          'acme/kit',
          'writer',
          publicSkillFetchTransports(fakeFetch({ [download('kit', 'writer')]: refused })),
          LIMITS,
        ),
      ).rejects.toThrow(refusal);
      expect(cancelled).toBe(true);
    },
  );

  test('a bundle file over the per-file cap is refused', async () => {
    await expect(
      acquireMarketplaceSkill(
        'acme/big',
        'big',
        {
          registry: fakeFetch({
            [download('big', 'big')]: bundle({
              'SKILL.md': '---\nname: big\n---\n',
              'data.csv': 'x'.repeat(2048),
            }),
          }),
          website: {
            fetch: fakeFetch({
              [download('big', 'big')]: bundle({
                'SKILL.md': '---\nname: big\n---\n',
                'data.csv': 'x'.repeat(2048),
              }),
            }),
          },
        },
        LIMITS,
      ),
    ).rejects.toThrow(/Skill file exceeds 1024 bytes: data\.csv/);
  });

  test('a bundle whose files together pass the total cap is refused', async () => {
    await expect(
      acquireMarketplaceSkill(
        'acme/kit',
        'writer',
        {
          registry: fakeFetch({
            [download('kit', 'writer')]: bundle({
              'SKILL.md': 'x'.repeat(200),
              'b.md': 'y'.repeat(200),
            }),
          }),
          website: {
            fetch: fakeFetch({
              [download('kit', 'writer')]: bundle({
                'SKILL.md': 'x'.repeat(200),
                'b.md': 'y'.repeat(200),
              }),
            }),
          },
        },
        { fileBytes: 1024, totalBytes: 256 },
      ),
    ).rejects.toThrow(/Skill bundle exceeds 256 bytes/);
  });

  test('a download that streams past the caps is cut off even when its size was not declared', async () => {
    let pulled = 0;
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1024;
            if (pulled > 1024 * 1024) controller.close();
            else controller.enqueue(new Uint8Array(1024).fill(32));
          },
        }),
      );

    await expect(
      acquireMarketplaceSkill(
        'acme/kit',
        'writer',
        publicSkillFetchTransports(fakeFetch({ [download('kit', 'writer')]: endless })),
        LIMITS,
      ),
    ).rejects.toThrow(/Skill bundle exceeds 4096 bytes/);
    expect(pulled).toBeLessThan(64 * 1024);
  });

  test('a website index is cut off while it streams past its byte bound', async () => {
    let pulled = 0;
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 64 * 1024;
            if (pulled > 8 * 1024 * 1024) controller.close();
            else controller.enqueue(new Uint8Array(64 * 1024).fill(32));
          },
        }),
      );
    const routes = {
      'https://docs.example.com/.well-known/agent-skills/index.json': endless,
      'https://docs.example.com/.well-known/skills/index.json': endless,
    };

    await expect(
      acquireMarketplaceSkill(
        'docs.example.com',
        'writer',
        publicSkillFetchTransports(fakeFetch(routes)),
        LIMITS,
      ),
    ).rejects.toThrow(/No usable website skill index/);
    expect(pulled).toBeLessThan(4 * 1024 * 1024);
  });

  test('git URLs and local paths are not available', async () => {
    for (const source of [
      'https://gitlab.com/acme/kit.git',
      'git@github.com:acme/kit.git',
      './local',
      'file:///tmp/x',
    ]) {
      await expect(
        acquireMarketplaceSkill(
          source,
          undefined,
          publicSkillFetchTransports(fakeFetch({})),
          LIMITS,
        ),
      ).rejects.toBeInstanceOf(SourceNotAvailableError);
    }
  });
});

test('a preview decodes a readable companion once, preserving order and stripping the BOM', async () => {
  const readable = '日本語 🌱\u0001';
  const registry = fakeFetch({
    [download('kit', 'writer')]: bundle({
      'first.txt': `\ufeff${readable}`,
      'SKILL.md': '\ufeff# Writer',
      'second.txt': 'has\0nul',
      'third.txt': '',
    }),
  });
  const decode = vi.spyOn(TextDecoder.prototype, 'decode');
  onTestFinished(() => decode.mockRestore());
  const preview = await previewMarketplaceSkill(publicSkillFetchTransports(registry), {
    source: 'acme/kit',
    name: 'writer',
  });
  expect(preview.skillMd).toBe('# Writer');
  expect(preview.files).toEqual([
    { relPath: 'first.txt', content: readable },
    { relPath: 'second.txt', content: null },
    { relPath: 'third.txt', content: '' },
  ]);
  expect(decode.mock.results.filter((result) => result.value === readable)).toHaveLength(1);
});

test('only the preview treats a companion just above 30% control bytes as binary', async () => {
  const contents = '\u0008'.repeat(31) + 'x'.repeat(69);
  const registry = fakeFetch({
    [download('kit', 'writer')]: bundle({ 'SKILL.md': '# Writer', 'data.txt': contents }),
  });
  expect(isBinary(text(contents))).toBe(false);
  const preview = await previewMarketplaceSkill(publicSkillFetchTransports(registry), {
    source: 'acme/kit',
    name: 'writer',
  });
  expect(preview.files).toEqual([{ relPath: 'data.txt', content: null }]);
});

test.each([
  ['tab', '\t'],
  ['line feed', '\n'],
  ['form feed', '\f'],
  ['carriage return', '\r'],
  ['escape', '\u001b'],
])('a preview keeps a companion with frequent %s characters as text', async (_, character) => {
  const contents = `${character.repeat(4)}sample`;
  const registry = fakeFetch({
    [download('kit', 'writer')]: bundle({ 'SKILL.md': '# Writer', 'sample.txt': contents }),
  });
  const preview = await previewMarketplaceSkill(publicSkillFetchTransports(registry), {
    source: 'acme/kit',
    name: 'writer',
  });
  expect(preview.files).toEqual([{ relPath: 'sample.txt', content: contents }]);
});

test('a website preview returns null for an invalid UTF-8 companion', async () => {
  const base = 'https://docs.example.com/.well-known/agent-skills';
  const site = fakeFetch({
    [`${base}/index.json`]: () =>
      Response.json({ skills: [{ name: 'writer', files: ['SKILL.md', 'bad.bin'] }] }),
    [`${base}/writer/SKILL.md`]: () => new Response('# Writer'),
    [`${base}/writer/bad.bin`]: () => new Response(new Uint8Array([0xff])),
  });
  const preview = await previewMarketplaceSkill(publicSkillFetchTransports(site), {
    source: 'docs.example.com',
    name: 'writer',
  });
  expect(preview.skillMd).toBe('# Writer');
  expect(preview.files).toEqual([{ relPath: 'bad.bin', content: null }]);
});

test('a website preview refuses invalid UTF-8 in SKILL.md', async () => {
  const base = 'https://docs.example.com/.well-known/agent-skills';
  const site = fakeFetch({
    [`${base}/index.json`]: () =>
      Response.json({ skills: [{ name: 'writer', files: ['SKILL.md'] }] }),
    [`${base}/writer/SKILL.md`]: () => new Response(new Uint8Array([0xff])),
  });
  await expect(
    previewMarketplaceSkill(publicSkillFetchTransports(site), {
      source: 'docs.example.com',
      name: 'writer',
    }),
  ).rejects.toMatchObject({
    problem: { status: 400, type: 'urn:openknowledge:error:not-text' },
  });
});

describe('isBinary', () => {
  test('a zero byte or invalid UTF-8 is binary; UTF-8 text is not', () => {
    expect(isBinary(text('plain ünïcödé\n'))).toBe(false);
    expect(isBinary(new Uint8Array([104, 0, 105]))).toBe(true);
    expect(isBinary(new Uint8Array([0xff, 0xfe, 0x41]))).toBe(true);
  });
});

describe('discoverMarketplaceSkills', () => {
  const marketplaceUrl =
    'https://raw.githubusercontent.com/inkeep/openknowledge-plugins/HEAD/.claude-plugin/marketplace.json';
  const marketplace = {
    name: 'openknowledge-plugins',
    plugins: [
      {
        name: 'openknowledge',
        description: 'Routes an agent.',
        source: './',
        skills: ['./skills/openknowledge'],
      },
      {
        name: 'write-skill',
        description: 'Author a skill.',
        source: './plugins/openknowledge-write-skill',
        skills: ['./skills/openknowledge-write-skill'],
      },
      {
        name: 'elsewhere',
        description: 'Hosted elsewhere.',
        source: { source: 'github', repo: 'acme/elsewhere' },
        skills: ['./skills/elsewhere'],
      },
      {
        name: 'no-source',
        description: 'Names no source.',
        skills: ['./skills/no-source'],
      },
    ],
  };

  test.each(['inkeep/openknowledge-plugins', 'inkeep/open-knowledge-plugins'])(
    'the OpenKnowledge plugins repo named %s lists its marketplace skills in order with install counts where skills.sh has them',
    async (source) => {
      const asked: string[] = [];
      const registry = (async (input: RequestInfo | URL) => {
        asked.push(String(input));
        return String(input) === marketplaceUrl
          ? Response.json(marketplace)
          : new Response('', { status: 404 });
      }) as typeof fetch;

      const listed = await discoverMarketplaceSkills(source, publicSkillFetchTransports(registry));

      expect(listed).toEqual([
        { name: 'openknowledge', description: 'Routes an agent.', installs: null },
        { name: 'openknowledge-write-skill', description: 'Author a skill.', installs: null },
      ]);
      expect(asked.sort()).toEqual([marketplaceUrl, `https://www.skills.sh/${source}`].sort());
    },
  );

  test.each([
    [404, SkillFetchError],
    [503, SkillRegistryUnreachableError],
  ])(
    'a marketplace answer of HTTP %i fails as the skills.sh listing would',
    async (status, error) => {
      const registry = (async () => new Response('', { status })) as typeof fetch;
      await expect(
        discoverMarketplaceSkills(
          'inkeep/openknowledge-plugins',
          publicSkillFetchTransports(registry),
        ),
      ).rejects.toBeInstanceOf(error);
    },
  );

  test('the plugins repo answers a skills.sh outage instead of listing its skills without install counts', async () => {
    const registry = (async (input: RequestInfo | URL) =>
      String(input) === marketplaceUrl
        ? Response.json(marketplace)
        : new Response('', { status: 503 })) as typeof fetch;
    await expect(
      discoverMarketplaceSkills(
        'inkeep/openknowledge-plugins',
        publicSkillFetchTransports(registry),
      ),
    ).rejects.toBeInstanceOf(SkillRegistryUnreachableError);
  });

  test('a malformed plugins marketplace fails as malformed even when skills.sh answers its outage first', async () => {
    const registry = (async (input: RequestInfo | URL) => {
      if (String(input) !== marketplaceUrl) return new Response('', { status: 503 });
      await new Promise((resolve) => setImmediate(resolve));
      return new Response('{not json');
    }) as typeof fetch;
    await expect(
      discoverMarketplaceSkills(
        'inkeep/openknowledge-plugins',
        publicSkillFetchTransports(registry),
      ),
    ).rejects.toThrow('has a malformed plugin marketplace');
  });

  test('a malformed plugins marketplace fails as malformed without waiting for a skills.sh read that has not answered', async () => {
    const skillsSh = Promise.withResolvers<Response>();
    onTestFinished(() => skillsSh.resolve(new Response('', { status: 503 })));
    let stopped: unknown;
    const registry: typeof fetch = async (input, init) => {
      if (String(input) === marketplaceUrl) return new Response('{not json');
      const signal = init?.signal;
      if (!signal) throw new Error('Missing listing deadline');
      signal.addEventListener('abort', () => skillsSh.reject(signal.reason), { once: true });
      try {
        return await skillsSh.promise;
      } finally {
        await new Promise((resolve) => setImmediate(resolve));
        stopped = signal.aborted ? signal.reason : undefined;
      }
    };
    await expect(
      discoverMarketplaceSkills(
        'inkeep/openknowledge-plugins',
        publicSkillFetchTransports(registry),
      ),
    ).rejects.toThrow('has a malformed plugin marketplace');
    expect(stopped).toMatchObject({ name: 'AbortError' });
  });

  test('another repo still lists from skills.sh', async () => {
    const listed = await discoverMarketplaceSkills(
      'acme/kit',
      publicSkillFetchTransports(fakeFetch(skillsSh)),
    );
    expect(listed.map((skill) => skill.name)).toEqual(['writer', 'reader']);
  });

  test('a website skill whose index entry has no description lists a null description', async () => {
    const origin = 'https://skills.fixture.example';
    const website = fakeFetch({
      [`${origin}/.well-known/agent-skills/index.json`]: () =>
        Response.json({ skills: [{ name: 'writer', files: ['SKILL.md'] }] }),
    });
    const listed = await discoverMarketplaceSkills('skills.fixture.example', {
      registry: website,
      website: { fetch: website },
    });
    expect(listed).toEqual([{ name: 'writer', description: null }]);
  });
});

describe('discoverMarketplaceCatalog', () => {
  const site = 'skills.fixture.example';
  const siteIndex = fakeFetch({
    [`https://${site}/.well-known/agent-skills/index.json`]: () =>
      Response.json({ skills: [{ name: 'writer', files: ['SKILL.md'] }] }),
  });

  test.each([
    ['acme/kit', ['writer', 'reader']],
    ['acme/kit/skills/writer', ['writer']],
    ['github acme/kit.git', ['writer', 'reader']],
  ])('%s answers the acme/kit catalog with the skills it names', async (source, names) => {
    const found = await discoverMarketplaceCatalog(
      source,
      publicSkillFetchTransports(fakeFetch(skillsSh)),
    );
    expect(found.source).toBe('acme/kit');
    expect(found.skills.map((skill) => skill.name)).toEqual(names);
  });

  test.each([site, `https://www.skills.sh/site/${site}/writer`])(
    '%s answers the site hostname as its source',
    async (source) => {
      const found = await discoverMarketplaceCatalog(source, {
        registry: siteIndex,
        website: { fetch: siteIndex },
      });
      expect(found).toEqual({ source: site, skills: [{ name: 'writer', description: null }] });
    },
  );

  test('the legacy plugins repo name answers the repository its marketplace was read from', async () => {
    const registry = (async (input: RequestInfo | URL) =>
      String(input).startsWith('https://raw.githubusercontent.com/inkeep/openknowledge-plugins/')
        ? Response.json({ plugins: [{ name: 'a', source: './', skills: ['./skills/a'] }] })
        : new Response('', { status: 404 })) as typeof fetch;
    const found = await discoverMarketplaceCatalog(
      'inkeep/open-knowledge-plugins',
      publicSkillFetchTransports(registry),
    );
    expect(found.source).toBe('inkeep/openknowledge-plugins');
    expect(found.skills.map((skill) => skill.name)).toEqual(['a']);
  });

  test.each(['https://github.com/acme/kit.git', './skills/writer'])(
    'refuses %s as a source it cannot browse',
    async (source) => {
      await expect(
        discoverMarketplaceCatalog(source, publicSkillFetchTransports(fakeFetch(skillsSh))),
      ).rejects.toBeInstanceOf(SourceNotAvailableError);
    },
  );
});
