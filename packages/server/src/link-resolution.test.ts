import { expect, test } from 'vitest';
import { type CorpusMutation, expandMoves, generateLinkCorpus } from './link-corpus.test-helper.ts';
import {
  describeMismatch,
  type LinkGraphEngine,
  runLinkGraphEquality,
} from './link-graph-equality.test-helper.ts';
import {
  classifyPageLinks,
  extractRawLinks,
  fileDependencyKeys,
  pageCatalogKeys,
  pageDependencyKeys,
  resolveRawLinks,
} from './link-resolution.ts';
import { ReferenceLinkStore } from './reference-link-store.test-helper.ts';

const page = [
  '---',
  'tags: [guide]',
  '---',
  '# Setup',
  '',
  'Read [[Guides/Intro#Start|the intro]], [[intro]], [[guides]] and [[ref/api.md]].',
  '',
  'Plan [[future]] near ![[diagram.png]] and [[https://example.com/w]].',
  '',
  'See [auth](../ref/api.md#auth), [make](Makefile), [license](LICENSE) and [site](https://example.com/m).',
  '',
  '<Mirror src="ref/api" />',
  '',
  '<Excalidraw src="./board.excalidraw" />',
  '',
].join('\n');

const catalogPages: CorpusMutation[] = [
  { kind: 'write-page', name: 'guides/intro.md', markdown: '# Intro\n' },
  { kind: 'write-page', name: 'guides/index.md', markdown: '# Guides\n' },
  { kind: 'write-page', name: 'ref/api.md', markdown: '# API\n' },
];

function storeWith(mutations: readonly CorpusMutation[]): ReferenceLinkStore {
  const store = new ReferenceLinkStore();
  store.apply(mutations);
  return store;
}

function targets(markdown: string, source: string, store: ReferenceLinkStore) {
  return resolveRawLinks(extractRawLinks(markdown), source, store.catalog).edges.map((edge) => [
    edge.target,
    edge.resolved,
  ]);
}

test('extractRawLinks keeps each link as written, without positions or the page path', () => {
  expect(extractRawLinks(page)).toEqual([
    {
      form: 'wiki',
      target: 'Guides/Intro',
      anchor: 'Start',
      snippet: null,
    },
    {
      form: 'wiki',
      target: 'intro',
      anchor: null,
      snippet: null,
    },
    {
      form: 'wiki',
      target: 'guides',
      anchor: null,
      snippet: null,
    },
    {
      form: 'wiki',
      target: 'ref/api.md',
      anchor: null,
      snippet: null,
    },
    { form: 'wiki', target: 'future', anchor: null, snippet: null },
    {
      form: 'asset',
      target: 'diagram.png',
      anchor: null,
      snippet: null,
    },
    { form: 'markdown', href: '../ref/api.md#auth', snippet: null },
    { form: 'markdown', href: 'Makefile', snippet: null },
    { form: 'markdown', href: 'LICENSE', snippet: null },
    { form: 'jsx', tag: 'Mirror', src: 'ref/api', snippet: null },
    {
      form: 'jsx',
      tag: 'Excalidraw',
      src: './board.excalidraw',
      snippet: null,
    },
    {
      form: 'external',
      url: 'https://example.com/w',
      label: 'https://example.com/w',
      snippet: null,
    },
    {
      form: 'external',
      url: 'https://example.com/m',
      label: 'site',
      snippet: null,
    },
  ]);
});

test('extractRawLinks keeps a markdown link whose label escapes closing brackets', () => {
  expect(extractRawLinks(`${String.raw`see [a\]\]b](a%5D%5Db.md)`}\n`)).toEqual([
    { form: 'markdown', href: 'a%5D%5Db.md', snippet: null },
  ]);
});

test('resolveRawLinks returns one edge per target, the externals and every dependency key', () => {
  const store = storeWith([...catalogPages, { kind: 'upload-file', path: 'guides/Makefile' }]);
  const resolved = resolveRawLinks(extractRawLinks(page), 'guides/setup.md', store.catalog);
  expect(
    resolved.edges.map(({ target, resolved, anchor, sourceForm }) => ({
      target,
      resolved,
      anchor,
      sourceForm,
    })),
  ).toEqual([
    { target: 'guides/intro.md', resolved: true, anchor: 'Start', sourceForm: 'wiki' },
    { target: 'guides/index.md', resolved: true, anchor: null, sourceForm: 'wiki' },
    { target: 'ref/api.md', resolved: true, anchor: 'auth', sourceForm: 'wiki' },
    { target: 'future', resolved: false, anchor: null, sourceForm: 'wiki' },
    { target: 'guides/LICENSE', resolved: false, anchor: null, sourceForm: 'markdown' },
    { target: 'guides/board.excalidraw', resolved: false, anchor: null, sourceForm: 'jsx' },
  ]);
  expect(resolved.externals.map((link) => link.url)).toEqual([
    'https://example.com/w',
    'https://example.com/m',
  ]);
  expect(resolved.dependencies).toEqual([
    'b:diagram-png',
    'b:future',
    'b:guides',
    'b:intro',
    'f:Guides/Intro',
    'f:diagram.png',
    'f:future',
    'f:guides',
    'f:intro',
    'f:ref/api',
    'f:ref/api.md',
    'p:diagram-png',
    'p:diagram-png-diagram-png',
    'p:diagram-png-index',
    'p:future',
    'p:future-future',
    'p:future-index',
    'p:guides',
    'p:guides-board-excalidraw',
    'p:guides-guides',
    'p:guides-index',
    'p:guides-intro',
    'p:guides-intro-index',
    'p:guides-intro-intro',
    'p:guides-license',
    'p:intro',
    'p:intro-index',
    'p:intro-intro',
    'p:ref-api',
    'p:ref-api-api',
    'p:ref-api-index',
    'p:ref-api-md',
    'p:ref-api-md-api',
    'p:ref-api-md-api-md',
    'p:ref-api-md-index',
    'x:guides/license',
    'x:guides/makefile',
  ]);
});

test('the same raw links resolve against the page path they are resolved from', () => {
  const store = storeWith(catalogPages);
  expect(targets('[auth](../ref/api.md) and [make](Makefile)', 'guides/setup.md', store)).toEqual([
    ['ref/api.md', true],
    ['guides/Makefile', false],
  ]);
  expect(
    targets('[auth](../ref/api.md) and [make](Makefile)', 'archive/old/setup.md', store),
  ).toEqual([
    ['archive/ref/api.md', false],
    ['archive/old/Makefile', false],
  ]);
});

test('a markdown link that names an existing file is dropped but keeps its file key', () => {
  const missing = storeWith(catalogPages);
  const present = storeWith([...catalogPages, { kind: 'upload-file', path: 'guides/makefile' }]);
  const raw = extractRawLinks('[make](Makefile)');
  expect(resolveRawLinks(raw, 'guides/setup.md', missing.catalog)).toMatchObject({
    edges: [{ target: 'guides/Makefile', resolved: false }],
    dependencies: ['p:guides-makefile', 'x:guides/makefile'],
  });
  expect(resolveRawLinks(raw, 'guides/setup.md', present.catalog)).toMatchObject({
    edges: [],
    dependencies: ['x:guides/makefile'],
  });
});

test('skill bundle links resolve inside the skill folder of the page that holds them', () => {
  const store = storeWith([
    {
      kind: 'write-page',
      name: '.openknowledge/skills/helper/references/usage.md',
      markdown: '# U\n',
    },
  ]);
  expect(targets('[[references/usage]]', '.openknowledge/skills/helper/SKILL.md', store)).toEqual([
    ['.openknowledge/skills/helper/references/usage.md', true],
  ]);
  expect(targets('[[references/usage]]', 'guides/setup.md', store)).toEqual([
    ['references/usage', false],
  ]);
});

test('catalog changes name the keys that find the pages they may re-resolve', () => {
  expect(pageDependencyKeys('guides/setup.md')).toEqual(['p:guides-setup', 'b:setup']);
  expect(pageDependencyKeys('guides/index.md')).toEqual(['p:guides-index', 'b:index', 'f:guides']);
  expect(pageDependencyKeys('guides/guides.mdx')).toEqual([
    'p:guides-guides',
    'b:guides',
    'f:guides',
  ]);
  expect(fileDependencyKeys('Guides/Makefile')).toEqual(['x:Guides/makefile']);
  expect(pageCatalogKeys('Guides/Intro Page.md')).toEqual({
    identity: 'Guides/Intro Page',
    pathSlug: 'guides-intro-page',
    basenameSlug: 'intro-page',
  });
  expect(pageCatalogKeys('__skill__/global/helper')).toEqual({
    identity: '__skill__/global/helper',
    pathSlug: null,
    basenameSlug: null,
  });
});

test('creating a page re-resolves only the pages whose keys name it', () => {
  const store = storeWith([
    { kind: 'write-page', name: 'a.md', markdown: '[[target]]' },
    { kind: 'write-page', name: 'b.md', markdown: '[[other]]' },
    { kind: 'write-page', name: 'c.md', markdown: '[x](notes/target.md)' },
  ]);
  const before = store.resolvedSourceCount;
  store.apply([{ kind: 'write-page', name: 'notes/target.md', markdown: '# Target\n' }]);
  expect(store.resolvedSourceCount - before).toBe(3);
  expect(targets('[[target]]', 'a.md', store)).toEqual([['notes/target.md', true]]);
  expect(targets('[x](notes/target.md)', 'c.md', store)).toEqual([['notes/target.md', true]]);
});

test('creating a folder index re-resolves a link written with a space before .md', async () => {
  const store = storeWith([{ kind: 'write-page', name: 'notes.md', markdown: '[[a .md]]' }]);
  store.apply([{ kind: 'write-page', name: 'a/index.md', markdown: '# A\n' }]);
  expect(targets('[[a .md]]', 'notes.md', store)).toEqual([['a/index.md', true]]);
  const { items: backlinks } = await store.reads.backlinks('a/index.md');
  expect(backlinks.map((entry) => entry.path)).toEqual(['notes.md']);
});

test('creating a same-name page re-resolves a spaced .md link to a folder whose name has no slug', async () => {
  const store = storeWith([{ kind: 'write-page', name: 'notes.md', markdown: '[[!!! .md]]' }]);
  store.apply([{ kind: 'write-page', name: '!!!/!!!.md', markdown: '# Bangs\n' }]);
  const { items: backlinks } = await store.reads.backlinks('!!!/!!!.md');
  expect(backlinks.map((entry) => entry.path)).toEqual(['notes.md']);
});

test('a link that names a folder in another case follows its index page as it comes and goes', async () => {
  const store = storeWith([
    { kind: 'write-page', name: 'a.md', markdown: '[[Guides/Setup]]' },
    { kind: 'write-page', name: 'guides/setup/index.md', markdown: '# Setup\n' },
  ]);
  const sources = async () =>
    (await store.reads.backlinks('guides/setup/index.md')).items.map((entry) => entry.path);
  expect(await sources()).toEqual(['a.md']);
  store.apply([{ kind: 'delete-page', name: 'guides/setup/index.md' }]);
  expect(await sources()).toEqual([]);
  store.apply([{ kind: 'write-page', name: 'guides/setup/index.md', markdown: '# Setup\n' }]);
  expect(await sources()).toEqual(['a.md']);
});

test('a flat page whose name slugs like a folder index does not hide that index', async () => {
  const store = storeWith([
    { kind: 'write-page', name: 'a.md', markdown: '[[Guides/Setup]]' },
    { kind: 'write-page', name: 'guides/setup/index.md', markdown: '# Setup\n' },
  ]);
  const sources = async () =>
    (await store.reads.backlinks('guides/setup/index.md')).items.map((entry) => entry.path);
  store.apply([{ kind: 'write-page', name: 'guides-setup-index.md', markdown: '# Twin\n' }]);
  expect(await sources()).toEqual(['a.md']);
});

const corpus = generateLinkCorpus({ seed: 7, areas: 5, pagesPerArea: 6 });

function freshBuild(): LinkGraphEngine {
  let pages = new Map<string, string>();
  const files = new Set<string>();
  let store = new ReferenceLinkStore();
  return {
    get reads() {
      return store.reads;
    },
    apply: (mutations) => {
      for (const mutation of mutations.flatMap((m) => expandMoves(m, pages.keys(), files))) {
        switch (mutation.kind) {
          case 'write-page':
            pages.set(mutation.name, mutation.markdown);
            break;
          case 'delete-page':
            pages.delete(mutation.name);
            break;
          case 'rename-page': {
            const { from, to } = mutation;
            pages = new Map(
              [...pages].map(([name, markdown]) => [name === from ? to : name, markdown]),
            );
            break;
          }
          case 'upload-file':
            files.add(mutation.path);
            break;
          case 'delete-file':
            files.delete(mutation.path);
            break;
        }
      }
      store = new ReferenceLinkStore();
      store.apply([
        ...[...files].map((path): CorpusMutation => ({ kind: 'upload-file', path })),
        ...[...pages].map(
          ([name, markdown]): CorpusMutation => ({ kind: 'write-page', name, markdown }),
        ),
      ]);
    },
  };
}

test('the incremental store answers every corpus read as a fresh build does', async () => {
  const report = await runLinkGraphEquality({ corpus, candidate: freshBuild() });
  expect(report.mismatches.map(describeMismatch)).toEqual([]);
});

test('control: a catalog without basename lookup fails with named mismatches', async () => {
  const report = await runLinkGraphEquality({
    corpus,
    candidate: new ReferenceLinkStore({
      catalog: (catalog) => ({ ...catalog, pageWithBasenameSlug: () => undefined }),
    }),
  });
  const names = report.mismatches.map(describeMismatch);
  console.info(`control without basename lookup: ${names.length} mismatches, first ${names[0]}`);
  expect(names).toContain('seed: backlinks(area-0/page-1.md)');
});

test('control: stored dependencies without b: keys miss a new basename winner', async () => {
  const report = await runLinkGraphEquality({
    corpus,
    candidate: new ReferenceLinkStore({
      storedDependencies: (keys) => keys.filter((key) => !key.startsWith('b:')),
    }),
  });
  const names = report.mismatches.map(describeMismatch);
  console.info(`control without b: keys: ${names.length} mismatches, first ${names[0]}`);
  expect(report.mismatches[0]?.step).toBe('create a basename winner');
  expect(names).toContain('create a basename winner: backlinks(aaa/page-1.md)');
});

test('control: stored dependencies without x: keys miss a file upload and delete', async () => {
  const report = await runLinkGraphEquality({
    corpus,
    candidate: new ReferenceLinkStore({
      storedDependencies: (keys) => keys.filter((key) => !key.startsWith('x:')),
    }),
  });
  expect(report.mismatches[0]?.step).toBe('upload a linked file');
  expect(report.mismatches.map(describeMismatch)).toContain(
    'delete a linked file: backlinks(area-0/Makefile)',
  );
});

test('control: stored dependencies without p: keys miss a slug twin', async () => {
  const report = await runLinkGraphEquality({
    corpus,
    candidate: new ReferenceLinkStore({
      storedDependencies: (keys) => keys.filter((key) => !key.startsWith('p:')),
    }),
  });
  expect(report.mismatches.map(describeMismatch)[0]).toBe(
    'create a dead target: backlinkCounts(130 names)',
  );
  expect(report.mismatches.map((mismatch) => mismatch.step)).toContain('create a slug twin');
});

test('control: stored dependencies without f: or p: keys miss a new folder index', async () => {
  const report = await runLinkGraphEquality({
    corpus,
    candidate: new ReferenceLinkStore({
      storedDependencies: (keys) =>
        keys.filter((key) => !key.startsWith('f:') && !key.startsWith('p:')),
    }),
  });
  expect(report.mismatches.map(describeMismatch)[0]).toBe(
    'create a dead target: backlinkCounts(130 names)',
  );
  expect(report.mismatches.map(describeMismatch)).toContain(
    'create a folder index: backlinks(area-1/index.md)',
  );
});

test('resolveRawLinks keeps the last label for a repeated external URL', () => {
  const raw = extractRawLinks(
    'First [early](https://example.com/dup) one.\n\nSecond [late](https://example.com/dup) two.\n',
  );
  expect(resolveRawLinks(raw, 'notes/page.md', storeWith([]).catalog).externals).toEqual([
    { url: 'https://example.com/dup', label: 'late', snippet: null },
  ]);
});

test('extractRawLinks keeps no markdown link whose href is a bare hash, an anchor or external', () => {
  expect(
    extractRawLinks('[top](#), [sec](#setup), [up](../a.md) and [site](https://x.test).'),
  ).toEqual([
    {
      form: 'markdown',
      href: '../a.md',
      snippet: null,
    },
    {
      form: 'external',
      url: 'https://x.test',
      label: 'site',
      snippet: null,
    },
  ]);
});

test('classifyPageLinks keeps repeated JSX links in order after preferred wiki links', () => {
  const mirror = '<Mirror src="b" />';
  const mirrors = `${mirror}\n`.repeat(131_000);
  const markdown = `[[a]]\n<Mirror src="a" />\n${mirrors}`;
  const { linksByTarget } = classifyPageLinks(markdown, 'page.md', undefined);
  expect(linksByTarget).toStrictEqual([
    { target: 'a', anchor: null, snippet: 'a', sourceForm: 'wiki', line: 0, column: 0 },
    ...Array.from({ length: 131_000 }, (_, i) => ({
      target: 'b',
      anchor: null,
      snippet: mirror,
      sourceForm: 'jsx',
      line: i + 2,
      column: 0,
    })),
  ]);
});
