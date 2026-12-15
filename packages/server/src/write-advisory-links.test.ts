import { buildPagesBySlugIndex, toWikiLinkSlug } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { createBrainAssetInventory } from './brain-asset-inventory.ts';
import { createDocExtensions } from './doc-extensions.ts';
import {
  computeWriteAdvisoryLinks,
  registryWriteAdvisoryTargets,
  type WriteAdvisoryLink,
  type WriteAdvisoryTargets,
} from './write-advisory-links.ts';

const docExtensions = createDocExtensions();

const NO_TARGETS: WriteAdvisoryTargets = {
  fileExists: null,
  folderExists: null,
  fileExcluded: null,
  imagePathExcluded: null,
  resolveWikiFile: null,
  resolveFileByBasename: null,
};

const NOTHING_TRACKED: WriteAdvisoryTargets = {
  fileExists: () => false,
  folderExists: () => false,
  fileExcluded: () => false,
  imagePathExcluded: () => false,
  resolveWikiFile: () => undefined,
  resolveFileByBasename: () => undefined,
};

function fileOracle(...paths: string[]): (rel: string) => boolean {
  const set = new Set(paths);
  return (rel) => set.has(rel);
}

describe('computeWriteAdvisoryLinks', () => {
  test("a code, config or diagram document's link forms are never reported as broken links", () => {
    const md = 'See [x](missing-target.md), [[missing-page]] and ![](missing.png).\n';
    expect(
      computeWriteAdvisoryLinks(docExtensions, md, 'notes', new Set<string>(), NOTHING_TRACKED)
        .length,
    ).toBeGreaterThan(0);
    for (const docName of ['src/app.ts', 'config.json', 'diagrams/flow.mmd']) {
      expect(
        computeWriteAdvisoryLinks(docExtensions, md, docName, new Set<string>(), NOTHING_TRACKED),
      ).toEqual([]);
    }
  });

  test('a folder oracle exempts wiki and inline links to existing folders (both planes)', () => {
    const md = 'See [[assets]] and [dir](./assets) and [[missing-folder]].';
    const links = computeWriteAdvisoryLinks(docExtensions, md, 'notes', new Set<string>(), {
      ...NO_TARGETS,
      folderExists: (folderPath) => folderPath === 'assets',
    });
    expect(links.map((link) => link.href)).toEqual(['[[missing-folder]]']);
  });

  test('NFC links to NFD documents and folders are not advisory', () => {
    const md = 'See [r](people/Ren\u00e9.md), [[people/Ren\u00e9]] and [dir](Ren\u00e9).';
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      md,
      'notes',
      new Set(['people/Rene\u0301', 'Rene\u0301/inner']),
      { ...NOTHING_TRACKED, fileExists: fileOracle() },
    );
    expect(links).toEqual([]);
  });

  test('a wiki asset target resolves across folder case through the wiki file resolver', () => {
    const md = 'See ![[pics/deep/x.png]], [[PICS/Deep/X.png]] and ![[pics/deep/nope.png]].\n';
    const tracked: Record<string, string> = { 'pics/deep/x.png': 'Pics/Deep/x.png' };
    const links = computeWriteAdvisoryLinks(docExtensions, md, 'notes', new Set<string>(), {
      ...NOTHING_TRACKED,
      fileExists: fileOracle('Pics/Deep/x.png'),
      resolveWikiFile: (rel) => tracked[rel.toLowerCase()],
    });
    expect(links.map((link) => link.href)).toEqual(['pics/deep/nope.png']);
  });

  test('reports graph-shaped links (doc, file, wiki) with no evidence, exactly as before', () => {
    const md = ['See [guide](./guide) and [data](./data.csv).', 'A [[Ghost]] wiki reference.'].join(
      '\n',
    );
    const links = computeWriteAdvisoryLinks(docExtensions, md, 'notes', new Set<string>(), {
      ...NOTHING_TRACKED,
      fileExists: fileOracle(),
    });
    expect(links).toEqual([
      { href: './guide', resolvedTo: 'guide', reason: 'no_such_document' },
      { href: './data.csv', resolvedTo: 'data.csv', reason: 'no_such_asset' },
      { href: '[[Ghost]]', resolvedTo: 'Ghost', reason: 'no_such_document' },
    ]);
    for (const link of links) expect(link.localTarget).toBeUndefined();
  });

  test('adds a missing Markdown image as a file finding with local-target evidence', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '![logo](./logo.png)\n',
      'notes',
      new Set<string>(),
      {
        ...NOTHING_TRACKED,
        fileExists: fileOracle(),
      },
    );
    expect(links).toEqual([
      {
        href: './logo.png',
        resolvedTo: 'logo.png',
        reason: 'no_such_asset',
        localTarget: {
          href: './logo.png',
          targetKind: 'file',
          role: 'image',
          sourceForm: 'markdown-inline',
          resolvedTarget: 'logo.png',
          reason: 'no_such_asset',
          resolutionMethod: 'source-relative',
        },
      },
    ] satisfies WriteAdvisoryLink[]);
  });

  test('retains the unavailable-image warning without flagging a plain link to its existing file', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '[source](./dist/logo.png)\n![image](./dist/logo.png)\n',
      'notes',
      new Set<string>(),
      {
        ...NOTHING_TRACKED,
        fileExists: fileOracle('dist/logo.png'),
        imagePathExcluded: (path) => path === 'dist/logo.png',
      },
    );

    expect(links).toEqual([
      {
        href: './dist/logo.png',
        resolvedTo: 'dist/logo.png',
        reason: 'no_such_asset',
        localTarget: {
          href: './dist/logo.png',
          targetKind: 'file',
          role: 'image',
          sourceForm: 'markdown-inline',
          resolvedTarget: 'dist/logo.png',
          reason: 'no_such_asset',
          resolutionMethod: 'source-relative',
        },
      },
    ] satisfies WriteAdvisoryLink[]);
  });

  test('adds a missing HTML img source as an html-img image finding', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '<img src="./banner.png" alt="banner">\n',
      'notes',
      new Set<string>(),
      { ...NOTHING_TRACKED, fileExists: fileOracle() },
    );
    expect(links).toHaveLength(1);
    expect(links[0]?.localTarget).toEqual({
      href: './banner.png',
      targetKind: 'file',
      role: 'image',
      sourceForm: 'html-img',
      resolvedTarget: 'banner.png',
      reason: 'no_such_asset',
      resolutionMethod: 'source-relative',
    });
  });

  test('adds a reference-style target once, pointing at its shared definition', () => {
    const md = ['See [the spec][spec] and [again][spec].', '', '[spec]: ./spec.pdf'].join('\n');
    const links = computeWriteAdvisoryLinks(docExtensions, md, 'notes', new Set<string>(), {
      ...NOTHING_TRACKED,
      fileExists: fileOracle(),
    });
    expect(links).toEqual([
      {
        href: './spec.pdf',
        resolvedTo: 'spec.pdf',
        reason: 'no_such_asset',
        localTarget: {
          href: './spec.pdf',
          targetKind: 'file',
          role: 'link',
          sourceForm: 'markdown-reference',
          resolvedTarget: 'spec.pdf',
          reason: 'no_such_asset',
          resolutionMethod: 'source-relative',
          definition: { line: 2, label: 'spec' },
        },
      },
    ] satisfies WriteAdvisoryLink[]);
  });

  test.for([
    { layout: 'same line', definition: '[^guide]: [source](https://example.com/source)' },
    { layout: 'next line', definition: '[^guide]:\n[source](https://example.com/source)' },
  ])('does not report external links after a footnote definition ($layout)', ({ definition }) => {
    const md = ['See the source.[^guide]', '', definition].join('\n');
    expect(computeWriteAdvisoryLinks(docExtensions, md, 'notes/page', [], NOTHING_TRACKED)).toEqual(
      [],
    );
  });

  test('reports the target of a missing link inside a footnote', () => {
    const md = 'See the source.[^guide]\n\n[^guide]: [source](missing.md)\n';
    expect(
      computeWriteAdvisoryLinks(docExtensions, md, 'notes/page', [], NOTHING_TRACKED),
    ).toMatchObject([
      { href: 'missing.md', resolvedTo: 'notes/missing', reason: 'no_such_document' },
    ]);
  });

  test.for([
    {
      layout: 'same line',
      reference: '[source][^reference label]',
      definition: '[^reference label]: ./missing.md',
    },
    {
      layout: 'next line',
      reference: '[source][^reference label]',
      definition: '[^reference label]:\n  ./missing.md',
    },
    { layout: 'sole caret', reference: '[source][^]', definition: '[^]: ./missing.md' },
  ])(
    'reports missing ordinary caret-led reference targets ($layout)',
    ({ reference, definition }) => {
      const md = [reference, '', definition].join('\n');
      expect(
        computeWriteAdvisoryLinks(docExtensions, md, 'notes/page', [], NOTHING_TRACKED),
      ).toMatchObject([
        {
          href: './missing.md',
          resolvedTo: 'notes/missing',
          reason: 'no_such_document',
          localTarget: { sourceForm: 'markdown-reference' },
        },
      ]);
    },
  );

  test('preserves a reference-style document fallback target without blessing it exact', () => {
    const md = ['See [the guide][guide].', '', '[guide]: guide'].join('\n');
    const links = computeWriteAdvisoryLinks(docExtensions, md, 'source', new Set(['Guide']), {
      ...NOTHING_TRACKED,
      fileExists: fileOracle(),
    });

    expect(links).toEqual([
      {
        href: 'guide',
        resolvedTo: 'guide',
        reason: 'no_such_document',
        localTarget: {
          href: 'guide',
          targetKind: 'document',
          role: 'link',
          sourceForm: 'markdown-reference',
          resolvedTarget: 'guide',
          reason: 'no_such_document',
          resolutionMethod: 'tolerant',
          fallbackTarget: 'Guide',
          definition: { line: 2, label: 'guide' },
        },
      },
    ] satisfies WriteAdvisoryLink[]);
  });

  test('two documents sharing a wiki slug give the fallback target the slug index picks, in either creation order', () => {
    const fallbackFor = (docs: readonly string[]) =>
      computeWriteAdvisoryLinks(
        docExtensions,
        ['See [the notes][notes].', '', '[notes]: guide_notes'].join('\n'),
        'source',
        Object.freeze([...docs]),
        { ...NOTHING_TRACKED, fileExists: fileOracle() },
      ).map((link) => link.localTarget?.fallbackTarget);
    const indexed = buildPagesBySlugIndex(new Set(['guide notes', 'Guide-Notes']), toWikiLinkSlug);

    expect(indexed.get('guide-notes')).toBe('Guide-Notes');
    expect(fallbackFor(['guide notes', 'Guide-Notes'])).toEqual(['Guide-Notes']);
    expect(fallbackFor(['Guide-Notes', 'guide notes'])).toEqual(['Guide-Notes']);
  });

  test('does not report an image whose target exists', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '![ok](./ok.png)\n',
      'notes',
      new Set<string>(),
      {
        ...NOTHING_TRACKED,
        fileExists: fileOracle('ok.png'),
      },
    );
    expect(links).toEqual([]);
  });

  test('reports a root-escaping image as unresolvable (path arithmetic, oracle-independent)', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '![out](../../../out.png)\n',
      'notes',
      new Set<string>(),
      { ...NOTHING_TRACKED, fileExists: fileOracle('anything') },
    );
    expect(links).toEqual([
      {
        href: '../../../out.png',
        resolvedTo: null,
        reason: 'unresolvable',
        localTarget: {
          href: '../../../out.png',
          targetKind: 'file',
          role: 'image',
          sourceForm: 'markdown-inline',
          resolvedTarget: null,
          reason: 'unresolvable',
          resolutionMethod: 'none',
        },
      },
    ] satisfies WriteAdvisoryLink[]);
  });

  test('preserves distinct link and image repair sites sharing one href', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '[x](./both.png) and ![y](./both.png)\n',
      'notes',
      new Set<string>(),
      { ...NOTHING_TRACKED, fileExists: fileOracle() },
    );
    expect(links).toHaveLength(2);
    expect(links[0]).toEqual({
      href: './both.png',
      resolvedTo: 'both.png',
      reason: 'no_such_asset',
    });
    expect(links[1]?.localTarget).toMatchObject({ role: 'image', href: './both.png' });
  });

  test('a badge link reports the outer link and nested image without a synthetic duplicate', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '[![badge](./badge.png)](./target.md)',
      'notes',
      new Set<string>(),
      { ...NOTHING_TRACKED, fileExists: fileOracle() },
    );

    expect(links).toHaveLength(2);
    expect(links.map((link) => [link.localTarget?.role, link.href])).toEqual([
      ['link', './target.md'],
      ['image', './badge.png'],
    ]);
  });

  test('does not report markdown-looking links from non-rendering contexts', () => {
    const markdown = [
      '<!-- [comment](./comment.pdf) -->',
      '    [indented](./indented.pdf)',
      '<pre>[raw](./raw.pdf)</pre>',
    ].join('\n');

    expect(
      computeWriteAdvisoryLinks(docExtensions, markdown, 'notes', new Set<string>(), {
        ...NOTHING_TRACKED,
        fileExists: fileOracle(),
      }),
    ).toEqual([]);
  });

  test('preserves separate reference definitions that share one missing href', () => {
    const md = ['[a][one] and [b][two]', '', '[one]: ./missing.pdf', '[two]: ./missing.pdf'].join(
      '\n',
    );
    const links = computeWriteAdvisoryLinks(docExtensions, md, 'notes', new Set<string>(), {
      ...NOTHING_TRACKED,
      fileExists: fileOracle(),
    });

    expect(links).toHaveLength(2);
    expect(links.map((link) => link.localTarget?.definition)).toEqual([
      { line: 2, label: 'one' },
      { line: 3, label: 'two' },
    ]);
  });

  test('dedups repeated uses of the same shared reference definition', () => {
    const md = '[a][same] and [b][same]\n\n[same]: ./missing.pdf';
    const links = computeWriteAdvisoryLinks(docExtensions, md, 'notes', new Set<string>(), {
      ...NOTHING_TRACKED,
      fileExists: fileOracle(),
    });

    expect(links).toHaveLength(1);
    expect(links[0]?.localTarget?.definition).toEqual({ line: 2, label: 'same' });
  });

  test('does not re-report an inline document link the graph scan already covered', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '[guide](./guide)\n',
      'notes',
      new Set<string>(),
      {
        ...NOTHING_TRACKED,
        fileExists: fileOracle(),
      },
    );
    expect(links).toEqual([{ href: './guide', resolvedTo: 'guide', reason: 'no_such_document' }]);
  });

  test('without a filesystem oracle, judges only document links that cannot name a file', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '[g](./g), [m](./Makefile), [r][g], [[w]], <Mirror src="m" /> and ![i](./i.png)\n\n[g]: ./g\n',
      'notes',
      new Set<string>(),
      { ...NOTHING_TRACKED, fileExists: null },
    );
    expect(links).toEqual([
      { href: '[[w]]', resolvedTo: 'w', reason: 'no_such_document' },
      { href: 'm', resolvedTo: 'm', reason: 'no_such_document', sourceForm: 'jsx' },
    ]);
  });

  test('without a file check, abstains on every link that may name a file', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '[g](./g) and ![i](./i.png) and [[Ghost]]\n',
      'notes',
      new Set<string>(),
      { ...NOTHING_TRACKED, fileExists: null },
    );
    expect(links).toEqual([{ href: '[[Ghost]]', resolvedTo: 'Ghost', reason: 'no_such_document' }]);
  });

  test('without a folder check, abstains on missing documents but keeps file findings', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '[g](./g) and ![i](./i.png) and [[Ghost]]\n',
      'notes',
      new Set<string>(),
      { ...NOTHING_TRACKED, folderExists: null },
    );
    expect(links.map((link) => [link.href, link.reason])).toEqual([['./i.png', 'no_such_asset']]);
  });

  test('does not report a resolved link/image mix (all targets exist)', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '[home](./home.md) and ![pic](./pic.png)\n',
      'notes',
      new Set(['home']),
      { ...NOTHING_TRACKED, fileExists: fileOracle('pic.png') },
    );
    expect(links).toEqual([]);
  });

  test('a JSX src-ref to a missing board survives the inline-href reconciliation filter', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '<Excalidraw src="board.excalidraw" />\n',
      'notes/index',
      new Set<string>(),
      { ...NOTHING_TRACKED, fileExists: fileOracle() },
    );
    expect(links).toEqual([
      {
        href: 'board.excalidraw',
        resolvedTo: 'notes/board.excalidraw',
        reason: 'no_such_asset',
        sourceForm: 'jsx',
      },
    ]);
  });

  test('a JSX src-ref to an existing board reports nothing', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '<Excalidraw src="board.excalidraw" /> and <Mirror src="api-spec" anchor="x" />\n',
      'notes/index',
      new Set(['api-spec']),
      { ...NOTHING_TRACKED, fileExists: fileOracle('notes/board.excalidraw') },
    );
    expect(links).toEqual([]);
  });

  test('a JSX src-ref survives when a markdown-looking link with the identical href scans first', () => {
    const md = ['<!-- [b](board.excalidraw) -->', '<Excalidraw src="board.excalidraw" />', ''].join(
      '\n',
    );
    const links = computeWriteAdvisoryLinks(docExtensions, md, 'notes/index', new Set<string>(), {
      ...NOTHING_TRACKED,
      fileExists: fileOracle(),
    });
    expect(links).toEqual([
      expect.objectContaining({
        href: 'board.excalidraw',
        resolvedTo: 'notes/board.excalidraw',
        reason: 'no_such_asset',
        sourceForm: 'jsx',
      }),
    ]);
  });
});

describe('registryWriteAdvisoryTargets', () => {
  const registry = {
    folderGraph: () => [
      { path: '', childFolders: ['images', 'tools'], docs: [], assets: [asset('LICENSE')] },
      { path: 'images', childFolders: [], docs: [], assets: [asset('images/Logo.png')] },
      {
        path: 'tools',
        childFolders: [],
        docs: [],
        assets: [{ ...asset('tools/Makefile'), state: 'uploading' as const }],
      },
    ],
  };

  function asset(path: string) {
    return { path, ext: '', byteLength: 1, updatedAt: 0 };
  }

  test('answers from the registry folder graph, folding only the file leaf case', () => {
    const { fileExists, folderExists } = registryWriteAdvisoryTargets(registry);
    expect(['LICENSE', 'images/logo.png', 'Images/Logo.png'].map((p) => fileExists?.(p))).toEqual([
      true,
      true,
      false,
    ]);
    expect(['images', 'tools', 'Images', 'nowhere'].map((p) => folderExists?.(p))).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  test('an upload still in flight is not yet an existing file', () => {
    expect(registryWriteAdvisoryTargets(registry).fileExists?.('tools/Makefile')).toBe(false);
  });

  test('a wiki embed naming an asset that is not there is a missing file', () => {
    const advisories = computeWriteAdvisoryLinks(
      docExtensions,
      'See ![[gone.png]], ![[images/gone.png]], ![[Logo.png]] and ![[images/Logo.png]].\n',
      'notes/m',
      [],
      registryWriteAdvisoryTargets(registry),
    );
    expect(advisories.map(({ href, reason }) => [href, reason])).toEqual([
      ['gone.png', 'no_such_asset'],
      ['images/gone.png', 'no_such_asset'],
    ]);
  });

  test('resolves wiki embeds the way the brain asset inventory does', () => {
    const graph = [
      { path: '', assets: [asset('cat.png'), asset('Café.png')] },
      {
        path: 'notes',
        assets: [
          asset('notes/cat.png'),
          { ...asset('notes/late.png'), state: 'uploading' as const },
        ],
      },
      { path: 'Images', assets: [asset('Images/Dog.png')] },
    ];
    const inventory = createBrainAssetInventory({
      folderGraph: () => graph as never,
      onChange: () => () => {},
    });
    const targets = registryWriteAdvisoryTargets({ folderGraph: () => graph });
    const embeds: Array<[string, string]> = [
      ['cat.png', 'notes/m'],
      ['cat.png', 'top'],
      ['CAT.PNG', 'notes/m'],
      ['dog.png', 'notes/m'],
      ['Café.png', 'top'],
      ['gone.png', 'top'],
      ['late.png', 'notes/m'],
    ];
    expect(embeds.map(([name, source]) => targets.resolveFileByBasename?.(name, source))).toEqual(
      embeds.map(([name, source]) => inventory.resolveFileByBasename(name, source)),
    );
    const paths = [
      'Images/Dog.png',
      'images/dog.png',
      'notes/cat.png',
      'Notes/Cat.png',
      'notes/late.png',
      'x/y.png',
    ];
    expect(paths.map((path) => targets.resolveWikiFile?.(path))).toEqual(
      paths.map((path) => inventory.resolveWikiFile(path)),
    );
  });

  test('a wiki embed does not resolve to a page or code document by its file name', () => {
    const withCatalog = {
      ...registry,
      catalogSnapshot: () => [
        { id: 'd1', name: 'src/probe.py', suffix: '.py', canonicalPath: 'src/probe.py' },
      ],
    } as unknown as Parameters<typeof registryWriteAdvisoryTargets>[0];
    const targets = registryWriteAdvisoryTargets(withCatalog);
    expect(targets.resolveFileByBasename?.('probe.py', 'notes/m')).toBeUndefined();
    expect(targets.resolveWikiFile?.('src/probe.py')).toBeUndefined();
    expect(targets.resolveFileByBasename?.('Logo.png', 'notes/m')).toBe('images/Logo.png');
    expect(targets.resolveWikiFile?.('images/Logo.png')).toBe('images/Logo.png');
  });

  test('an editable code document in the catalog is an existing file target', () => {
    const withCatalog = {
      ...registry,
      catalogSnapshot: () => [
        { id: 'd1', name: 'src/probe.py', suffix: '.py', canonicalPath: 'src/probe.py' },
      ],
    } as unknown as Parameters<typeof registryWriteAdvisoryTargets>[0];
    const targets = registryWriteAdvisoryTargets(withCatalog);
    expect(targets.fileExists?.('src/probe.py')).toBe(true);
    expect(
      computeWriteAdvisoryLinks(
        docExtensions,
        '[probe](../src/probe.py) and [gone](../src/gone.py)\n',
        'wiki/m',
        ['src/probe.py'],
        targets,
      ).map((link) => link.href),
    ).toEqual(['../src/gone.py']);
  });
});

test('a JSX reference to an excluded board answers excluded in brokenLinks, and a missing one no_such_asset', () => {
  const md = '<Excalidraw src="ig.excalidraw" /> and <Excalidraw src="gone.excalidraw" />\n';
  const targets = {
    ...NOTHING_TRACKED,
    fileExcluded: (rel: string) => rel === 'ig.excalidraw',
  };
  expect(
    computeWriteAdvisoryLinks(docExtensions, md, 'notes', ['notes'], targets).map((link) => [
      link.href,
      link.reason,
    ]),
  ).toEqual([
    ['ig.excalidraw', 'excluded'],
    ['gone.excalidraw', 'no_such_asset'],
  ]);
});

describe('file targets that exist but are excluded by ignore rules (PRD-8896)', () => {
  test('reports excluded on both the graph plane and the evidence plane; missing stays no_such_asset', () => {
    const excluded = new Set(['ig.png']);
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '[d](./ig.png)\n![e](./ig.png)\n[m](./missing.png)\n',
      'notes',
      new Set<string>(),
      { ...NOTHING_TRACKED, fileExists: fileOracle(), fileExcluded: (rel) => excluded.has(rel) },
    );
    expect(links).toEqual([
      { href: './ig.png', resolvedTo: 'ig.png', reason: 'excluded' },
      { href: './missing.png', resolvedTo: 'missing.png', reason: 'no_such_asset' },
      {
        href: './ig.png',
        resolvedTo: 'ig.png',
        reason: 'excluded',
        localTarget: {
          href: './ig.png',
          targetKind: 'file',
          role: 'image',
          sourceForm: 'markdown-inline',
          resolvedTarget: 'ig.png',
          reason: 'excluded',
          resolutionMethod: 'source-relative',
        },
      },
    ] satisfies WriteAdvisoryLink[]);
  });

  test('a Markdown link naming no document is judged as the file it names', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '[m](./Makefile), [n](./ignored/NOTICE) and [g](./gone)\n',
      'notes',
      new Set<string>(),
      {
        ...NOTHING_TRACKED,
        fileExists: fileOracle('Makefile'),
        fileExcluded: (rel) => rel === 'ignored/NOTICE',
      },
    );
    expect(links).toEqual([
      { href: './ignored/NOTICE', resolvedTo: 'ignored/NOTICE', reason: 'excluded' },
      { href: './gone', resolvedTo: 'gone', reason: 'no_such_document' },
    ] satisfies WriteAdvisoryLink[]);
  });

  test('without the exclusion probe a file missing from the list gets no verdict', () => {
    const links = computeWriteAdvisoryLinks(
      docExtensions,
      '[d](./ig.png)\n',
      'notes',
      new Set<string>(),
      {
        ...NOTHING_TRACKED,
        fileExcluded: null,
        imagePathExcluded: null,
      },
    );
    expect(links).toEqual([]);
  });
});

describe('a null capability gives the targets it judges no verdict, never missing (PRD-8896)', () => {
  const rows: Array<[keyof WriteAdvisoryTargets, string, string[], WriteAdvisoryTargets?]> = [
    ['fileExists', 'See ![i](./i.png) and [m](./Makefile).\n', ['./Makefile', './i.png']],
    ['folderExists', 'See [dir](./assets) and [[assets]].\n', ['./assets', '[[assets]]']],
    [
      'fileExcluded',
      'See [d](./ig.png), ![e](./ig.png) and [m](./Makefile).\n',
      ['./ig.png', './Makefile', './ig.png'],
    ],
    [
      'imagePathExcluded',
      '![image](./i.png)\n',
      ['./i.png'],
      {
        ...NOTHING_TRACKED,
        fileExists: fileOracle('i.png'),
        imagePathExcluded: (path) => path === 'i.png',
      },
    ],
    ['resolveWikiFile', 'See ![[Images/cat.png]].\n', ['Images/cat.png']],
    ['resolveFileByBasename', 'See ![[cat.png]].\n', ['cat.png']],
  ];

  test('every capability has a row', () => {
    expect(rows.map(([capability]) => capability).sort()).toEqual(Object.keys(NO_TARGETS).sort());
  });

  for (const [capability, md, expectedHrefs, knownTargets = NOTHING_TRACKED] of rows) {
    test(`${capability}: null withholds the verdict that requires it`, () => {
      const hrefs = (targets: WriteAdvisoryTargets): string[] =>
        computeWriteAdvisoryLinks(docExtensions, md, 'notes', new Set<string>(), targets).map(
          (link) => link.href,
        );
      expect(hrefs(knownTargets)).toEqual(expectedHrefs);
      expect(hrefs({ ...knownTargets, [capability]: null })).toEqual([]);
    });
  }
});
