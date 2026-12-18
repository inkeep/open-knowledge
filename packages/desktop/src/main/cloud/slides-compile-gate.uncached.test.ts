import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { SlidePreviewSource } from '@inkeep/openknowledge-core/slides-preview';
import { createServer, resolveOptions } from '@inkeep/openknowledge-slidev-toolchain/payload.mjs';
import { createSlideCompileGate } from '@inkeep/openknowledge-slidev-toolchain/runner/compile-gate.mjs';
import { parseSync } from '@slidev/parser/core';
import type { ResolvedConfig } from 'vite';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { resolveDetachedNodeExecutable } from '../resolve-detached-spawn-args.ts';
import { admitDeck } from '../slides-preview/admission.ts';
import { createPreviewGateway } from '../slides-preview/gateway.ts';
import { PreviewManager, PreviewRuntimeStartError } from '../slides-preview/manager.ts';
import { probeSlidevReady, realSpawnSlidev, type SlidevProcess } from '../slidev-server.ts';
import { LocalSlidesRuntime, type LocalSlidevStarter, startLocalSlidev } from './local-deck.ts';
import { createLocalSlidevStarter } from './local-slidev-starter.ts';
import { workspaceSlidevToolchain } from './slidev-toolchain.test-helper.ts';

const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jw1kAAAAASUVORK5CYII=';
const SECOND_SLIDE = '---\nslides: true\n---\n\n# Intro\n\n---\n\n# Probe\n\n';
const SECOND_SLIDE_LINE = 8;
const fallback = (html: string) => `$\\$ \`\\badcmd ${html}\` x$\n`;

type Asset = SlidePreviewSource['assets'][number];

function deck(content: string, assets: Asset[] = [], name = 'deck.md'): SlidePreviewSource {
  return {
    projectId: randomUUID(),
    docId: randomUUID(),
    epoch: randomUUID(),
    seq: 0,
    name: storedDocumentPath(name),
    content,
    assets,
  };
}

function fetchText(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
      );
    });
    req.setTimeout(30_000, () => req.destroy(new Error('Preview request timed out')));
    req.on('error', reject);
    req.end();
  });
}

async function previewRig() {
  const starter = createLocalSlidevStarter({
    toolchain: workspaceSlidevToolchain(),
    isPackaged: false,
    nodeExecutable: process.execPath,
  });
  const workspace = await realpath(tmpdir());
  const runtimes: LocalSlidesRuntime[] = [];
  const manager = new PreviewManager('preview.localhost', Date.now, 120_000, 2, async (source) => {
    const runtime = await LocalSlidesRuntime.start(source, starter, workspace);
    runtimes.push(runtime);
    return runtime;
  });
  const gateway = createPreviewGateway({ manager, parentOrigin: 'http://localhost' });
  onTestFinished(() => gateway.close());
  const listening = once(gateway.server, 'listening');
  gateway.server.listen(0, '127.0.0.1');
  await listening;
  const address = gateway.server.address();
  if (!address || typeof address === 'string') throw new Error('Missing gateway listener address');
  const gatewayPort = address.port;
  return {
    manager,
    runtimes,
    async open(source: SlidePreviewSource) {
      await manager.publish(source);
      const lease = await manager.open(source.projectId, source.docId, 'fixture');
      const runtime = runtimes.at(-1);
      if (!runtime) throw new Error('Preview runtime did not start');
      return {
        lease,
        runtime,
        viaGateway: (path: string) => fetchText(gatewayPort, path, { host: lease.hostname }),
        direct: (path: string) =>
          fetchText(runtime.port, path, { 'openknowledge-slidev-compiler': runtime.upstreamToken }),
      };
    },
  };
}

async function compiledSlide(
  get: (path: string) => Promise<{ status: number; body: string }>,
  no: number,
) {
  const facade = await get(`/@slidev/slides/${no}/md`);
  expect(facade.status, `slide ${no} facade`).toBe(200);
  const path = /export \* from "([^"]+)"/.exec(facade.body)?.[1];
  if (!path) throw new Error(`Missing compiled slide ${no} import`);
  return get(path);
}

const refusedAtSecondSlide: [string, string][] = [
  ['a display math opener that carries options', "$$ {1} {a:'$'.length}\nx = 1\n$$\n"],
  ['inline math that falls back to text holding an interpolation', fallback('{{ 1+1 }}')],
  ['a slot marker that splits inline code', '`a\n::right::\n{{ 1 + 1 }}`\n'],
  [
    'a script block lifted out of a math fallback',
    fallback('<script setup>const okProbeMarker = 1</script>'),
  ],
  [
    'a diagram component carrying configuration attributes',
    fallback('<Mermaid securityLevel="loose" code-lz="x"/>'),
  ],
  ['a link whose scheme is split by a tab', fallback('<a href="java&#9;script:void(0)">x</a>')],
  [
    'a link whose scheme follows a control character',
    fallback('<a href="&#1;javascript:void(0)">x</a>'),
  ],
  [
    'an image that imports another slide module',
    fallback('<img src="/@slidev/a__slidev_1.md?q=__slidev_2.md">'),
  ],
  [
    'an image source set that imports another slide module',
    fallback('<img srcset="/@slidev/a__slidev_1.md?q=__slidev_2.md 1x">'),
  ],
  [
    'an animated code block hidden behind a longer math fence',
    '$$$\nx\n$$\n````md magic-move\n<<< @/package.json\n````\n$$$\n',
  ],
  [
    'an animated code block that names a missing file',
    '$$$\nx\n$$\n````md magic-move\n<<< @/missing.txt\n````\n$$$\n',
  ],
];

describe('compiled slide admission', () => {
  test('registers browser paths for Windows slide hot updates before the first page load', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'slide-paths-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const entry = join(directory, '@Roadmap.md');
    await writeFile(entry, SECOND_SLIDE);
    const options = await resolveOptions({ entry, base: '/', theme: 'none' }, 'dev');
    const root = 'C:/decks';
    const filepath = `${root}/@Roadmap.md`;
    for (const slide of options.data.slides) slide.source.filepath = filepath;
    const gate = createSlideCompileGate(options, () => undefined);
    vi.stubEnv('EDITOR', 'code');
    onTestFinished(() => vi.unstubAllEnvs());
    const server = await createServer(options, {
      cacheDir: join(directory, '.vite'),
      slidev: { unocss: { inspector: false } },
      server: { middlewareMode: true, watch: null, ws: false, preTransformRequests: false },
      plugins: [
        {
          name: 'windows-deck-root',
          configResolved(config: ResolvedConfig) {
            config.root = root;
          },
        },
        gate.plugin,
      ],
    });
    onTestFinished(() => server.close());
    expect((await gate.check(server)).refusal).toBeNull();
    for (const no of [1, 2]) {
      const slide = server.moduleGraph.getModuleById(`${filepath}__slidev_${no}.md`);
      expect(slide?.url).toBe(`/@Roadmap.md__slidev_${no}.md`);
      expect(slide?.transformResult).toBeTruthy();
    }
  });

  test.each(refusedAtSecondSlide)(
    'refuses %s at the slide that holds it',
    async (_name, body) => {
      const source = deck(`${SECOND_SLIDE}${body}`);
      expect(admitDeck(source).content).toBe(source.content);
      const rig = await previewRig();
      await expect(rig.open(source)).rejects.toMatchObject({
        diagnostic: { code: 'syntax', line: SECOND_SLIDE_LINE, column: 1 },
      });
      expect(rig.runtimes).toEqual([]);
    },
    60_000,
  );

  test('refuses a heading that would compile into the slide title list', async () => {
    const source = deck(
      `---\nslides: true\n---\n\n# Intro\n\n---\n\n# T ${fallback('{{ 2+2 }}').trimEnd()}\n\nbody\n`,
    );
    expect(admitDeck(source).content).toBe(source.content);
    const rig = await previewRig();
    await expect(rig.open(source)).rejects.toMatchObject({
      diagnostic: { code: 'syntax', line: SECOND_SLIDE_LINE, column: 1 },
    });
  }, 60_000);

  test('names the slide whose frontmatter title the compiled title list refuses', async () => {
    const content =
      "---\nslides: true\n---\n\n# Intro\n\n---\n\n# Plain\n\n---\ntitle: '[Call](tel:123)'\n---\n\nbody\n";
    const source = deck(content);
    expect(admitDeck(source).content).toBe(source.content);
    const third = parseSync(content, 'deck.md').slides[2];
    if (!third) throw new Error('Missing third slide');
    const rig = await previewRig();
    await expect(rig.open(source)).rejects.toMatchObject({
      diagnostic: { code: 'syntax', line: third.start + 1, column: 1 },
    });
  }, 60_000);

  const fencedTitle = '---\ntitle: |\n  Run\n  ```ruby\n  puts 1\n  ```\n---\n\nbody\n';
  test.each([
    [
      'only that title is refused',
      `---\nslides: true\n---\n\n# Intro\n\n---\n\n# Plain\n\n${fencedTitle}`,
      2,
    ],
    [
      'an earlier slide body is also refused',
      `${SECOND_SLIDE}${fallback('{{ 6+6 }}')}\n${fencedTitle}`,
      1,
    ],
  ])(
    'names the first refused slide when a later title holds a refused code block and %s',
    async (_name, content, refusedIndex) => {
      const source = deck(content);
      expect(admitDeck(source).content).toBe(source.content);
      const slides = parseSync(content, 'deck.md').slides;
      expect(slides[2]?.title).toContain('```ruby');
      const refused = slides[refusedIndex];
      if (!refused) throw new Error('Missing refused slide');
      const rig = await previewRig();
      await expect(rig.open(source)).rejects.toMatchObject({
        diagnostic: { code: 'syntax', line: refused.start + 1, column: 1 },
      });
    },
    60_000,
  );

  test('names the refused slide line when a hidden slide comes before it', async () => {
    const source = deck(
      `---\nslides: true\n---\n\n# Intro\n\n---\nhide: true\n---\n\n# Hidden\n\n---\n\n# Probe\n\n${fallback('{{ 3+3 }}')}`,
    );
    expect(admitDeck(source).content).toBe(source.content);
    const rig = await previewRig();
    await expect(rig.open(source)).rejects.toMatchObject({
      diagnostic: { code: 'syntax', line: 14, column: 1 },
    });
  }, 60_000);

  test.each([
    ['with options', '<<< @/package.json json {1}{x:1}'],
    ['without options', '<<< @/package.json'],
  ])(
    'shows a snippet line %s inside inline code as text without reading the file',
    async (_name, line) => {
      const source = deck(`${SECOND_SLIDE}\`a\n${line}\nb\`\n`);
      expect(admitDeck(source).content).toBe(source.content);
      const rig = await previewRig();
      const preview = await rig.open(source);
      const slide = await compiledSlide(preview.viaGateway, 2);
      expect(slide.status).toBe(200);
      expect(slide.body).toContain(
        `_createElementVNode("code", null, ${JSON.stringify(`a ${line} b`)})`,
      );
      expect(slide.body).not.toContain('_mergeProps');
    },
    60_000,
  );

  test('serves every slide of a deck whose name starts with an at sign', async () => {
    const rig = await previewRig();
    const source = deck(
      '---\nslides: true\n---\n\n# Native one\n\n---\n\n# Native two\n',
      [],
      '@Roadmap.md',
    );
    const preview = await rig.open(source);
    for (const no of [1, 2]) {
      const slide = await compiledSlide(preview.viaGateway, no);
      expect(slide.status, `slide ${no}`).toBe(200);
    }
    expect((await compiledSlide(preview.viaGateway, 2)).body).toContain('Native two');
    await rig.manager.publish({
      ...source,
      seq: 1,
      content: `${source.content}\n---\n\n# Added\n`,
    });
    expect((await compiledSlide(preview.viaGateway, 3)).body).toContain('Added');
  }, 60_000);

  test('serves only the slide modules the deck itself imports', async () => {
    const source = deck('---\nslides: true\n---\n\n# Native one\n\n---\n\n# Native two\n');
    const rig = await previewRig();
    const preview = await rig.open(source);
    const canonical = await compiledSlide(preview.direct, 2);
    expect(canonical.status).toBe(200);
    expect(canonical.body).toContain('Native two');
    for (const path of [
      '/zzz__slidev_1.md?import',
      '/@slidev/a__slidev_1.md?import&q=__slidev_2.md',
      '/deck.md__slidev_2.md?import&q=1',
    ]) {
      expect(await preview.direct(path), path).toEqual({ status: 404, body: '' });
      expect(await preview.viaGateway(path), path).toEqual({ status: 404, body: '' });
    }
  }, 60_000);

  test('stops the compiler and removes its folder when the first compile refuses the deck', async () => {
    const location = await workspaceSlidevToolchain().resolve();
    if (!location) throw new Error('Workspace Slidev toolchain is not installed');
    const spawned: SlidevProcess[] = [];
    let entry = '';
    const starter: LocalSlidevStarter = (docPath, directory, compilerToken, previewPreset) => {
      entry = docPath;
      return startLocalSlidev({
        findFreePort: async () => 0,
        portFromProcess: true,
        spawnSlidev: (port) =>
          realSpawnSlidev(
            {
              projectRoot: directory,
              docPath,
              nodeExecutable: resolveDetachedNodeExecutable(
                process.platform,
                false,
                process.execPath,
              ),
              runnerScript: location.runnerScript,
              payloadRoot: location.payloadRoot,
              compilerToken,
              previewPreset,
            },
            port,
          ),
        probeReady: (port) => probeSlidevReady(port, compilerToken),
        now: Date.now,
        delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        onSpawned: (child) => spawned.push(child),
      });
    };
    const started = LocalSlidesRuntime.start(
      deck(`${SECOND_SLIDE}${fallback('{{ 4+4 }}')}`),
      starter,
    );
    onTestFinished(() =>
      started.then(
        (runtime) => runtime.stop(),
        (error: unknown) =>
          error instanceof PreviewRuntimeStartError ? error.cleanup.stop() : undefined,
      ),
    );
    await expect(started).rejects.toMatchObject({
      diagnostic: { code: 'syntax', line: SECOND_SLIDE_LINE },
    });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.pid).toBeTypeOf('number');
    expect(spawned[0]?.isAlive()).toBe(false);
    await expect(access(entry)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 60_000);

  test('fails a live preview on a refused edit and recovers on the next valid edit', async () => {
    const source = deck('---\nslides: true\n---\n\n# Intro\n\n---\n\n# Before edit\n');
    const rig = await previewRig();
    const { lease } = await rig.open(source);
    const first = rig.runtimes[0];
    await rig.manager.publish({
      ...source,
      seq: 1,
      content: `${SECOND_SLIDE}${fallback('{{ 5+5 }}')}`,
    });
    expect(rig.manager.state(lease.id, source.projectId, 'fixture')).toMatchObject({
      status: 'failed',
      retryable: false,
      diagnostic: { code: 'syntax', line: SECOND_SLIDE_LINE, column: 1 },
    });
    expect(first?.isAlive()).toBe(false);
    await rig.manager.publish({
      ...source,
      seq: 2,
      content: '---\nslides: true\n---\n\n# Intro\n\n---\n\n# After recovery\n',
    });
    await rig.manager.open(source.projectId, source.docId, 'fixture', lease.id);
    expect(rig.manager.state(lease.id, source.projectId, 'fixture')?.status).toBe('ready');
    const runtime = rig.runtimes.at(-1);
    if (!runtime || runtime === first) throw new Error('Preview did not restart');
    const slide = await compiledSlide(
      (path) =>
        fetchText(runtime.port, path, { 'openknowledge-slidev-compiler': runtime.upstreamToken }),
      2,
    );
    expect(slide.status).toBe(200);
    expect(slide.body).toContain('After recovery');
  }, 90_000);
});

const legitSlide = (i: number) =>
  `# Slide ${i}\n\nInline $x_${i}^2$ and \`{{ code }}\` text, a [link](https://example.com) and [next](${i + 1}).\n\n- [ ] task\n- [x] done\n\n> [!NOTE]\n> An alert\n\n\`\`\`ts {1,3-4}\nconst a = '{{ 1 }}'\n<<< @/package.json\nconst b = 2\nconst c = 3\n\`\`\`\n\n$$\n\\int_0^1 \\sqrt{x}\\,dx\n$$\n\n<v-clicks>\n\n- First\n- Second\n\n</v-clicks>\n`;
const slides = (...bodies: string[]) => `---\nslides: true\n---\n\n${bodies.join('\n\n---\n\n')}\n`;

const PARITY_DECKS: [string, SlidePreviewSource][] = [
  ['a bounded click value', deck(slides('<v-click at="2">Reveal</v-click>'))],
  [
    'code kept inert in tables and fences',
    deck(
      slides(
        '| A | B |\n| --- | --- |\n| `x \\| {{title}}` | y |',
        '| A | B |\n| --- | --- |\n| `{{title}}` | y |',
        '```text\n| A | B |\n| --- | --- |\n| `x | {{title}} ` |\n```',
        '# Example\n\n```html\n<script>alert(1)</script>\n```',
      ),
    ),
  ],
  [
    'ordinary math and escaped currency',
    deck(
      slides(
        '$E = mc^2$',
        '$$E = mc^2$$',
        '$$\nE = mc^2\n$$',
        '$\\frac{a}{b}$',
        '$x < y$',
        '$$\na <b <c\n$$',
        '\\$5 and \\$10',
        '# Math\n\nInline $x^2$ and $a_i$.\n\n$$\\sum_{i=1}^n i$$\n\n$$\n\\frac{a}{b}\n$$',
      ),
    ),
  ],
  [
    'slide frontmatter, layouts and click lists',
    deck(
      '---\nslides: true\ntheme: default\n---\n# Deck\n\n---\nlayout: center\n---\n# Second\n\n<v-clicks>\n\n- First\n- Second\n\n</v-clicks>\n',
    ),
  ],
  [
    'math, diagrams and declarative code highlights',
    deck(
      slides(
        '# Math\n\n$E = mc^2$\n\n```mermaid\nflowchart LR\n A --> B\n```\n\n```ts {1,3-5}\nconst a = 1\n```',
        '```mermaid\nflowchart LR\n A[elk] --> B\n```',
        "# Code\n\n```js {1,2}\nconst a = '{{ 1+1 }}'\n<<< @/package.json\n```\n\nInline `{{ 1+1 }}` and `<<< x`.",
      ),
    ),
  ],
  [
    'declared raster images and reference definitions',
    deck(
      slides(
        '![Image](/assets/image.png)',
        '![Image](/assets/image.avif)',
        '![image][same]\n\n[same]: first.png\n[same]: second.png',
      ),
      [
        { path: '/assets/image.png', mediaType: 'image/png', base64: PIXEL },
        { path: '/assets/image.avif', mediaType: 'image/avif', base64: 'AAAAGGZ0eXBhdmlm' },
        {
          path: '/assets/first.png',
          mediaType: 'image/png',
          references: ['first.png'],
          base64: PIXEL,
        },
      ],
    ),
  ],
  [
    'rich text, a two column slot and a diagram',
    deck(
      `${slides(
        '# Rich\n\n- one\n- [two](https://example.com)\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n<v-click>later</v-click>\n\n```mermaid\ngraph TD\nA-->B\n```',
      )}\n---\nlayout: two-cols\n---\n\nleft\n\n::right::\n\nright\n`,
    ),
  ],
  [
    'formatted titles',
    deck(
      slides(
        '# Title **bold** $x^2$ `{{ c }}` [l](https://e.com)\n\nbody',
        '# Second',
        '## $\\frac{a}{b}$ heading\n\ntext',
      ).replace('\n---\n\n# Second', '\n---\ntitle: Front *matter* title\n---\n\n# Second'),
    ),
  ],
  [
    'click depth, ranges, plain fences, quotes and links',
    deck(
      slides(
        '# C\n\n<v-clicks depth="2">\n\n- a\n  - b\n\n</v-clicks>\n\n<v-after>\n\nafter\n\n</v-after>\n\n```ts {all}\nconst a = 1\n```\n\n```\nplain\n```\n\n```py {none}\nx = 1\n```\n\n> quote\n\n***\n\n1. one\n2. two\n\n[anchor](#x) and [rel](./other) and <https://auto.example>',
      ),
    ),
  ],
  [
    'sixty rich slides',
    deck(slides(...Array.from({ length: 60 }, (_, index) => legitSlide(index + 1)))),
  ],
];

describe('compiled slide parity', () => {
  test.each(PARITY_DECKS)(
    'serves every slide of a deck with %s',
    async (_name, source) => {
      const admitted = admitDeck(source);
      const rig = await previewRig();
      const preview = await rig.open(admitted);
      const count = parseSync(admitted.content, 'slides.md', { noParseYAML: true }).slides.length;
      expect(count).toBeGreaterThan(0);
      for (let no = 1; no <= count; no++)
        expect((await compiledSlide(preview.viaGateway, no)).status, `slide ${no}`).toBe(200);
      expect((await preview.viaGateway('/@slidev/title-renderer.md?import')).status).toBe(200);
    },
    120_000,
  );
});
