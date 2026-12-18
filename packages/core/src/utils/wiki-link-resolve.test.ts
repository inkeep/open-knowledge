import { describe, expect, test } from 'vitest';
import { classifyWikiLinkTarget } from './link-targets.ts';
import { createBasenameIndex } from './path-resolve.ts';
import { toWikiLinkSlug } from './slug.ts';
import { createTargetNamespace } from './target-namespace.ts';
import {
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  buildWikiLinkAssetTargetKeys,
  createWikiAssetResolver,
  createWikiEmbedResolver,
  isResolvedWikiLinkTarget,
  resolveWikiLinkAssetTarget,
  resolveWikiLinkTarget,
  resolveWikiLinkTargetPath,
  type WikiLinkLookupIndex,
  wikiLinkTargetForPage,
} from './wiki-link-resolve.ts';

const PAGES = [
  'README',
  'test-doc',
  'nonexistent-page',
  'BA_for_Depression_Research',
  'docs/getting-started',
  'packages/server/README',
  'team-data/project-x/analysis',
  'z/foo',
  'a/foo',
  'm/foo',
  'subfolder/Project X',
  'reports/index',
  'archive/reports',
  'docs/api/api',
  'notes/acp.daemon',
  'v1.2 release',
  'meeting.pdf',
  'Zebra',
  'apple',
  'Notes/Summary',
  'archive/summary',
  'deep/nested/index',
  'Release Index',
  'Atlas Index',
  'Atlas/index',
  'docs/guide-index',
];

const ASSETS = ['docs/public/Wide.png', 'images/photo.JPG', 'meeting.pdf', 'shared.png'];
const FILES = ['data/example.csv', 'src/components/FileTree.tsx', 'shared.png'];

type CorpusRow = [
  target: string,
  setDoc: string | null,
  indexDoc: string | null,
  asset: string | null,
  assetNoFiles: string | null,
  setResolved: boolean,
  indexResolved: boolean,
];

const CORPUS: readonly CorpusRow[] = [
  ['', null, null, null, null, false, false],
  ['   ', null, null, null, null, false, false],
  ['README', 'README', 'README', null, null, true, true],
  ['readme', 'README', 'README', null, null, true, true],
  ['ReAdMe', 'README', 'README', null, null, true, true],
  ['test-doc', 'test-doc', 'test-doc', null, null, true, true],
  ['Nonexistent Page', 'nonexistent-page', 'nonexistent-page', null, null, true, true],
  ['Missing Page', null, null, null, null, false, false],
  [
    'ba-for-depression-research',
    'BA_for_Depression_Research',
    'BA_for_Depression_Research',
    null,
    null,
    true,
    true,
  ],
  [
    'BA_for_Depression_Research',
    'BA_for_Depression_Research',
    'BA_for_Depression_Research',
    null,
    null,
    true,
    true,
  ],
  ['docs/getting-started', 'docs/getting-started', 'docs/getting-started', null, null, true, true],
  [
    'packages/server/readme',
    'packages/server/README',
    'packages/server/README',
    null,
    null,
    true,
    true,
  ],
  [
    'analysis',
    'team-data/project-x/analysis',
    'team-data/project-x/analysis',
    null,
    null,
    true,
    true,
  ],
  ['foo', 'a/foo', 'a/foo', null, null, true, true],
  ['project x', 'subfolder/Project X', 'subfolder/Project X', null, null, true, true],
  ['Project X', 'subfolder/Project X', 'subfolder/Project X', null, null, true, true],
  ['sub/foo', null, null, null, null, false, false],
  ['reports', 'reports/index', 'reports/index', null, null, true, true],
  ['Reports', 'reports/index', 'reports/index', null, null, true, true],
  ['docs/api', 'docs/api/api', 'docs/api/api', null, null, true, true],
  ['Docs/API', 'docs/api/api', 'docs/api/api', null, null, true, true],
  ['deep/nested', 'deep/nested/index', 'deep/nested/index', null, null, true, true],
  ['Deep/Nested', 'deep/nested/index', 'deep/nested/index', null, null, true, true],
  ['release', null, null, null, null, false, false],
  ['atlas', 'Atlas/index', 'Atlas/index', null, null, true, true],
  ['Docs/Guide', null, null, null, null, false, false],
  ['acp.daemon', 'notes/acp.daemon', 'notes/acp.daemon', null, null, true, true],
  ['ACP.Daemon', 'notes/acp.daemon', 'notes/acp.daemon', null, null, true, true],
  ['notes/acp.daemon', 'notes/acp.daemon', 'notes/acp.daemon', null, null, true, true],
  ['v1.2 release', 'v1.2 release', 'v1.2 release', null, null, true, true],
  ['v1-2-release', 'v1.2 release', 'v1.2 release', null, null, true, true],
  ['meeting.pdf', 'meeting.pdf', 'meeting.pdf', 'meeting.pdf', 'meeting.pdf', true, true],
  ['/meeting.pdf', 'meeting.pdf', 'meeting.pdf', 'meeting.pdf', 'meeting.pdf', true, true],
  ['Wide.png', null, null, 'docs/public/Wide.png', 'docs/public/Wide.png', true, true],
  ['docs/public/wide.png', null, null, 'docs/public/Wide.png', 'docs/public/Wide.png', true, true],
  ['/docs/public/Wide.png', null, null, 'docs/public/Wide.png', 'docs/public/Wide.png', true, true],
  ['other/Wide.png', null, null, null, null, false, false],
  ['Missing.png', null, null, null, null, false, false],
  ['photo.jpg', null, null, 'images/photo.JPG', 'images/photo.JPG', true, true],
  ['data/example.csv', null, null, 'data/example.csv', null, true, true],
  ['/data/example.csv', null, null, 'data/example.csv', null, true, true],
  ['FileTree.tsx', null, null, 'src/components/FileTree.tsx', null, true, true],
  ['filetree.tsx', null, null, 'src/components/FileTree.tsx', null, true, true],
  ['missing.csv', null, null, null, null, false, false],
  ['shared.png', null, null, 'shared.png', 'shared.png', true, true],
  ['Zebra', 'Zebra', 'Zebra', null, null, true, true],
  ['apple', 'apple', 'apple', null, null, true, true],
  ['summary', 'Notes/Summary', 'Notes/Summary', null, null, true, true],
  ['Summary', 'Notes/Summary', 'Notes/Summary', null, null, true, true],
  [
    'docs/public/Wide.png#frag',
    null,
    null,
    'docs/public/Wide.png',
    'docs/public/Wide.png',
    true,
    true,
  ],
  ['Wide.png?v=2', null, null, 'docs/public/Wide.png', 'docs/public/Wide.png', true, true],
];

function makeFixtures() {
  const pages = new Set(PAGES);
  const assetPaths = new Set(ASSETS);
  const filePaths = new Set(FILES);
  const index: WikiLinkLookupIndex = {
    pages,
    assetPaths,
    filePaths,
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
  };
  return { pages, assetPaths, filePaths, index };
}

describe('wiki-link resolution equivalence corpus', () => {
  test('every target resolves to the documentPath it resolved to before the chain moved', () => {
    const { pages, assetPaths, filePaths, index } = makeFixtures();

    const actual = CORPUS.map(([target]): CorpusRow => {
      return [
        target,
        resolveWikiLinkTargetPath(target, pages) ?? null,
        resolveWikiLinkTargetPath(target, index) ?? null,
        resolveWikiLinkAssetTarget(target, assetPaths, filePaths),
        resolveWikiLinkAssetTarget(target, assetPaths),
        isResolvedWikiLinkTarget(target, pages, assetPaths, filePaths),
        isResolvedWikiLinkTarget(target, index),
      ];
    });

    expect(actual).toEqual(CORPUS);
  });

  test('the bare-set scan and the precomputed index name the same document', () => {
    const { pages, index } = makeFixtures();
    for (const [target] of CORPUS) {
      expect(resolveWikiLinkTargetPath(target, index)).toBe(
        resolveWikiLinkTargetPath(target, pages),
      );
    }
  });
});

describe('indexed asset target keys', () => {
  test('answer every asset target exactly as the path scan does', () => {
    const assetPaths = new Set(['images/Cover.PNG', 'docs/guide.pdf']);
    const filePaths = new Set(['data/Table.csv']);
    const scanned: WikiLinkLookupIndex = {
      pages: new Set(['notes/a']),
      pagesBySlug: new Map(),
      pagesByBasename: new Map(),
      assetPaths,
      filePaths,
    };
    const keyed: WikiLinkLookupIndex = {
      ...scanned,
      assetTargetKeys: buildWikiLinkAssetTargetKeys(assetPaths, filePaths),
    };
    for (const [target, expected] of [
      ['Cover.PNG', true],
      ['cover.png', true],
      ['/images/cover.png?x#y', true],
      ['IMAGES/COVER.PNG', true],
      ['images/COVER.PNG', true],
      ['guide.pdf#page=2', true],
      ['table.csv', true],
      ['data/table.csv', true],
      ['missing.png', false],
      ['images/missing.png', false],
      ['other/cover.png', false],
    ] as const) {
      expect(isResolvedWikiLinkTarget(target, scanned), target).toBe(expected);
      expect(isResolvedWikiLinkTarget(target, keyed), target).toBe(expected);
    }
  });
});

describe('derived index construction', () => {
  test('slug collisions choose the code-unit minimum regardless of inventory order', () => {
    for (const order of [
      ['a/b.md', 'a-b.md'],
      ['a-b.md', 'a/b.md'],
    ]) {
      const pages = new Set(order);
      const index: WikiLinkLookupIndex = {
        pages,
        pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
        pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
      };
      expect(index.pagesBySlug.get('a-b')).toBe('a-b.md');
      for (const input of [pages, index]) {
        for (const spelling of ['A B', 'A B.md']) {
          expect(resolveWikiLinkTargetPath(spelling, input)).toBe('a-b.md');
        }
        expect(resolveWikiLinkTargetPath('A B.mdx', input)).toBeUndefined();
        expect(resolveWikiLinkTargetPath('a/b', input)).toBe('a/b.md');
      }
    }
  });

  test('basename index keys the leaf segment so a bare name finds a subfolder doc', () => {
    const index = buildPagesByBasenameIndex(
      new Set(['team-data/project-x/analysis', 'notes/acp.daemon']),
      toWikiLinkSlug,
    );
    expect(index.get('analysis')).toBe('team-data/project-x/analysis');
    expect(index.get('acp-daemon')).toBe('notes/acp.daemon');
  });
});

describe('ambiguous-basename tie-break', () => {
  const COLLIDING = ['archive/summary', 'Notes/Summary'];

  test('two documents sharing a basename resolve to one winner, whatever the insertion order', () => {
    for (const order of [COLLIDING, [...COLLIDING].reverse()]) {
      const index = buildPagesByBasenameIndex(new Set(order), toWikiLinkSlug);
      expect(index.get('summary')).toBe('Notes/Summary');
    }
  });

  test('the winner is the code-unit minimum, so no runtime locale can change it', () => {
    const pages = new Set([
      'archive/summary',
      'Notes/Summary',
      'z/foo',
      'a/foo',
      'M/foo',
      'README',
      'packages/server/README',
    ]);
    const index = buildPagesByBasenameIndex(pages, toWikiLinkSlug);

    for (const [key, winner] of index) {
      const bucket = [...pages].filter((page) => {
        const slash = page.lastIndexOf('/');
        return toWikiLinkSlug(slash === -1 ? page : page.slice(slash + 1)) === key;
      });
      const codeUnitMinimum = bucket.reduce((lowest, page) => (page < lowest ? page : lowest));
      expect(winner).toBe(codeUnitMinimum);
    }
  });

  test('the bare-set scan and the index agree on the winner for a mixed-case collision', () => {
    const pages = new Set(COLLIDING);
    const index: WikiLinkLookupIndex = {
      pages,
      pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
      pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
    };
    expect(resolveWikiLinkTargetPath('summary', pages)).toBe('Notes/Summary');
    expect(resolveWikiLinkTargetPath('summary', index)).toBe('Notes/Summary');
  });

  test('an ambiguous asset basename resolves to one winner too', () => {
    const assets = new Set(['archive/Report.pdf', 'Notes/report.pdf']);
    expect(resolveWikiLinkAssetTarget('report.pdf', assets)).toBe('Notes/report.pdf');
  });
});

describe('resolution chain boundaries', () => {
  test('a document whose filename contains a dot resolves by bare name', () => {
    const { pages, index } = makeFixtures();
    expect(resolveWikiLinkTargetPath('acp.daemon', pages)).toBe('notes/acp.daemon');
    expect(resolveWikiLinkTargetPath('acp.daemon', index)).toBe('notes/acp.daemon');
  });

  test('a path-shaped target does not fall back to a same-basename document', () => {
    const pages = new Set(['a/foo']);
    expect(resolveWikiLinkTargetPath('sub/foo', pages)).toBeUndefined();
  });

  test('a voiced kana target does not fall back to the unvoiced page', () => {
    const pages = new Set(['カラス', 'notes/ハン']);
    const index: WikiLinkLookupIndex = {
      pages,
      pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
      pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
    };
    for (const input of [pages, index]) {
      expect(resolveWikiLinkTargetPath('ガラス', input)).toBeUndefined();
      expect(resolveWikiLinkTargetPath('パン', input)).toBeUndefined();
      expect(resolveWikiLinkTargetPath('カラス', input)).toBe('カラス');
      expect(resolveWikiLinkTargetPath('ハン', input)).toBe('notes/ハン');
    }
  });

  test('a Devanagari target does not fall back to a page missing its vowel signs', () => {
    const pages = new Set(['कतब', 'किताब']);
    expect(resolveWikiLinkTargetPath('किताब', new Set(['कतब']))).toBeUndefined();
    expect(resolveWikiLinkTargetPath('किताब', pages)).toBe('किताब');
  });

  test('an asset that shares a name with a document resolves as the asset', () => {
    const pages = new Set(['meeting.pdf']);
    const assets = new Set(['meeting.pdf']);
    expect(resolveWikiLinkAssetTarget('meeting.pdf', assets)).toBe('meeting.pdf');
    expect(isResolvedWikiLinkTarget('meeting.pdf', pages, assets)).toBe(true);
  });
});

describe('composed wiki-link resolution', () => {
  const BRAIN = (() => {
    const pages = new Set(['notes/acp.daemon', 'v1.2 release', 'guides/install']);
    return {
      pages,
      assetPaths: new Set(['docs/public/Wide.png']),
      filePaths: new Set(['data/example.csv']),
      pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
      pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
    } satisfies WikiLinkLookupIndex;
  })();

  test('the bare classifier reads a dotted document name as an asset', () => {
    expect(classifyWikiLinkTarget('acp.daemon', null)).toEqual({
      kind: 'asset',
      url: 'acp.daemon',
      ext: 'daemon',
      literal: true,
    });
  });

  test('a dotted target naming an existing document resolves as a document', () => {
    expect(resolveWikiLinkTarget('acp.daemon', null, BRAIN)).toEqual({
      kind: 'doc',
      documentPath: 'acp.daemon',
      anchor: null,
    });
  });

  test('promotion carries the anchor through', () => {
    expect(resolveWikiLinkTarget('acp.daemon', ' setup ', BRAIN)).toEqual({
      kind: 'doc',
      documentPath: 'acp.daemon',
      anchor: 'setup',
    });
  });

  test('a dotted target naming a document with a space and a version resolves too', () => {
    expect(resolveWikiLinkTarget('v1.2 release', null, BRAIN)).toEqual({
      kind: 'doc',
      documentPath: 'v1.2 release',
      anchor: null,
    });
  });

  test('a target naming a real asset stays an asset', () => {
    expect(resolveWikiLinkTarget('Wide.png', null, BRAIN)).toEqual({
      kind: 'asset',
      url: 'Wide.png',
      ext: 'png',
      literal: true,
    });
  });

  test('a target naming a tracked non-markdown file stays an asset', () => {
    expect(resolveWikiLinkTarget('data/example.csv', null, BRAIN)).toEqual({
      kind: 'asset',
      url: 'data/example.csv',
      ext: 'csv',
      literal: true,
    });
  });

  test('a target naming neither stays an asset, exactly as before', () => {
    expect(resolveWikiLinkTarget('missing.pdf', null, BRAIN)).toEqual({
      kind: 'asset',
      url: 'missing.pdf',
      ext: 'pdf',
      literal: true,
    });
  });

  test('an asset wins over a document of the same name', () => {
    const pages = new Set(['meeting.pdf']);
    const lookup: WikiLinkLookupIndex = {
      pages,
      assetPaths: new Set(['meeting.pdf']),
      pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
      pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
    };
    expect(resolveWikiLinkTarget('meeting.pdf', null, lookup)).toEqual({
      kind: 'asset',
      url: 'meeting.pdf',
      ext: 'pdf',
      literal: true,
    });
  });

  test('a tracked non-markdown file wins over a same-basename document', () => {
    const pages = new Set(['archive/data.csv']);
    const lookup: WikiLinkLookupIndex = {
      pages,
      filePaths: new Set(['notes/data.csv']),
      pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
      pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
    };
    expect(resolveWikiLinkTarget('data.csv', null, lookup)).toEqual({
      kind: 'asset',
      url: 'data.csv',
      ext: 'csv',
      literal: true,
    });
  });

  test('a document-classified target passes through untouched', () => {
    expect(resolveWikiLinkTarget('guides/install', 'intro', BRAIN)).toEqual({
      kind: 'doc',
      documentPath: 'guides/install',
      anchor: 'intro',
    });
    expect(resolveWikiLinkTarget('does-not-exist', null, BRAIN)).toEqual({
      kind: 'doc',
      documentPath: 'does-not-exist',
      anchor: null,
    });
  });

  test('external and empty targets pass through untouched', () => {
    expect(resolveWikiLinkTarget('https://example.com/a.pdf', 'x', BRAIN)).toEqual({
      kind: 'external',
      url: 'https://example.com/a.pdf#x',
    });
    expect(resolveWikiLinkTarget('', null, BRAIN)).toBeNull();
    expect(resolveWikiLinkTarget('   ', null, BRAIN)).toBeNull();
  });

  test('every target the classifier already resolves is returned unchanged', () => {
    for (const target of [
      'guides/install',
      'does-not-exist',
      'Wide.png',
      'data/example.csv',
      'missing.pdf',
      'https://example.com/x',
      '',
    ]) {
      expect(resolveWikiLinkTarget(target, null, BRAIN)).toEqual(
        classifyWikiLinkTarget(target, null),
      );
    }
  });

  test('resolution works from a bare Set with no precomputed index', () => {
    expect(resolveWikiLinkTarget('acp.daemon', null, new Set(['notes/acp.daemon']))).toEqual({
      kind: 'doc',
      documentPath: 'acp.daemon',
      anchor: null,
    });
  });
});

describe('explicit Markdown suffix precedence', () => {
  test.each([
    ['x.md', ['x.md', 'x.md.md'], 'x.md'],
    ['x.md.md', ['x.md', 'x.md.md', 'x.md.md.md'], 'x.md.md'],
    ['x.md.md', ['x.md', 'x.md.md'], 'x.md.md'],
    ['x.md.md', ['x.md'], undefined],
    ['notes/beta.md', ['notes/beta.md', 'notes/beta-md.md'], 'notes/beta.md'],
    ['notes/beta.md', ['Notes/Beta.md', 'notes/beta-md.md'], 'Notes/Beta.md'],
    ['Beta Guide.MDX', ['notes/Beta Guide.md', 'beta-guide-mdx.md'], 'beta-guide-mdx.md'],
    ['Beta Guide.MDX', ['notes/Beta Guide.md', 'notes/Beta Guide.mdx'], 'notes/Beta Guide.mdx'],
    ['guides/setup.md', ['guides/setup.mdx'], undefined],
    ['plan', ['plan.md', 'plan.mdx'], 'plan.md'],
    ['plan.md', ['plan.md', 'plan.mdx'], 'plan.md'],
    ['plan.mdx', ['plan.md', 'plan.mdx'], 'plan.mdx'],
    ['README', ['README', 'README.md'], 'README'],
    ['README.md', ['README', 'README.md'], 'README.md'],
    ['README.md', ['README'], undefined],
    ['reports.md', ['reports/index.md', 'reports-md.md'], 'reports/index.md'],
    ['reports.mdx', ['reports/reports.md', 'reports-mdx.md'], 'reports-mdx.md'],
    ['beta.md', ['notes/beta.md', 'beta-md.md'], 'notes/beta.md'],
    ['notes/beta.md', ['notes/beta-md.md'], 'notes/beta-md.md'],
    ['beta.md', ['notes/beta-md.md'], 'notes/beta-md.md'],
    ['reports.md', ['reports.md/index.md'], 'reports.md/index.md'],
    ['missing.md', ['notes/exists.md'], undefined],
  ] satisfies Array<[string, string[], string | undefined]>)(
    '%s in %j resolves to %s',
    (target, documentPaths, expected) => {
      const pages = new Set(documentPaths);
      const index: WikiLinkLookupIndex = {
        pages,
        pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
        pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
      };
      for (const input of [pages, index]) {
        expect(resolveWikiLinkTargetPath(target, input)).toBe(expected);
        expect(isResolvedWikiLinkTarget(target, input)).toBe(expected !== undefined);
      }
    },
  );
  test.each(['missing', 'missing.md'])(
    '%s finds no page in another folder when the index carries no name-only lookups',
    (target) => {
      const pages = new Set(['elsewhere/missing.md']);
      const index: WikiLinkLookupIndex = { pages, pagesBySlug: new Map() };
      expect(resolveWikiLinkTargetPath(target, index)).toBeUndefined();
    },
  );
  test.each(['team alpha/reports', 'team alpha/reports.md'])(
    '%s finds no folder note the index leaves out of its slug lookups',
    (target) => {
      const pages = new Set(['team-alpha/reports/index.md']);
      const index: WikiLinkLookupIndex = { pages, pagesBySlug: new Map() };
      expect(resolveWikiLinkTargetPath(target, index)).toBeUndefined();
    },
  );
  test('wikiLinkTargetForPage keeps the extension only when a same-stem sibling exists', () => {
    expect(wikiLinkTargetForPage('guides/plan.md', ['guides/plan.md'])).toBe('guides/plan');
    expect(wikiLinkTargetForPage('guides/plan.md', ['guides/plan.md', 'guides/plan.mdx'])).toBe(
      'guides/plan.md',
    );
    expect(wikiLinkTargetForPage('guides/plan.mdx', ['guides/plan.md', 'guides/plan.mdx'])).toBe(
      'guides/plan.mdx',
    );
    expect(wikiLinkTargetForPage('README.md', ['README', 'README.md'])).toBe('README.md');
    expect(wikiLinkTargetForPage('README', ['README', 'README.md'])).toBe('README');
  });
  test('wikiLinkTargetForPage keeps the extension when the shortened target is another page', () => {
    expect(wikiLinkTargetForPage('plan.md.mdx', ['plan.md', 'plan.md.mdx'])).toBe('plan.md.mdx');
    expect(wikiLinkTargetForPage('x.md.md', ['x.md', 'x.md.md'])).toBe('x.md.md');
    expect(wikiLinkTargetForPage('plan.md.mdx', ['plan.md.mdx'])).toBe('plan.md');
  });
});

describe('canonically equivalent spellings', () => {
  const RENE_NFC = 'People/René';
  const RENE_NFD = 'People/René';
  const CAFE_NFC = 'assets/Café.png';
  const CAFE_NFD = 'assets/Café.png';

  function indexOver(pageNames: readonly string[]): WikiLinkLookupIndex {
    const pages = createTargetNamespace('document', pageNames);
    return {
      pages,
      pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
      pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
    };
  }

  test('identity beats the slug bucket: an NFC target lands on the NFD page, not its accent-stripped sibling', () => {
    const lookup = indexOver([`${RENE_NFD}.md`, 'People/Rene.md']);
    expect(lookup.pagesBySlug.get(toWikiLinkSlug(RENE_NFC))).toBe('People/Rene.md');
    expect(resolveWikiLinkTargetPath(RENE_NFC, lookup)).toBe(`${RENE_NFD}.md`);
    expect(resolveWikiLinkTargetPath(`${RENE_NFC}.md`, lookup)).toBe(`${RENE_NFD}.md`);
    expect(resolveWikiLinkTargetPath(`${RENE_NFC}.mdx`, lookup)).toBeUndefined();
    expect(resolveWikiLinkTargetPath(RENE_NFD, lookup)).toBe(`${RENE_NFD}.md`);
    expect(resolveWikiLinkTargetPath('People/Rene', lookup)).toBe('People/Rene.md');
  });

  test('keeps spaces before a Markdown suffix distinct from outer padding and plain siblings', () => {
    const lookup = indexOver(['planning.md', 'planning .md']);
    for (const input of [lookup.pages, lookup]) {
      expect(resolveWikiLinkTargetPath(' planning ', input)).toBe('planning.md');
      expect(resolveWikiLinkTargetPath(' planning .md ', input)).toBe('planning .md');
      expect(resolveWikiLinkTargetPath('planning .mdx', input)).toBeUndefined();
    }
  });

  test('an NFD target lands on the NFC page and folder notes resolve through identity too', () => {
    expect(resolveWikiLinkTargetPath(RENE_NFD, indexOver([RENE_NFC]))).toBe(RENE_NFC);
    expect(resolveWikiLinkTargetPath(RENE_NFC, indexOver([`${RENE_NFD}/index`]))).toBe(
      `${RENE_NFD}/index`,
    );
  });

  test('asset targets resolve by NFC and by case across the whole path, folders included', () => {
    const assets = new Set([CAFE_NFD]);
    expect(resolveWikiLinkAssetTarget(CAFE_NFC, assets)).toBe(CAFE_NFD);
    expect(resolveWikiLinkAssetTarget('assets/CAFÉ.PNG', assets)).toBe(CAFE_NFD);
    expect(resolveWikiLinkAssetTarget('/Café.png', assets)).toBe(CAFE_NFD);
    expect(resolveWikiLinkAssetTarget('Assets/Café.png', assets)).toBe(CAFE_NFD);
    expect(resolveWikiLinkAssetTarget('ASSETS/CAFÉ.PNG', assets)).toBe(CAFE_NFD);
    expect(resolveWikiLinkAssetTarget('ﬁle.png', new Set(['file.png']))).toBeNull();
    expect(resolveWikiLinkAssetTarget(CAFE_NFC, new Set(), assets)).toBe(CAFE_NFD);
  });

  test('indexed asset keys agree with the asset resolver', () => {
    const lookup: WikiLinkLookupIndex = {
      pages: new Set(),
      pagesBySlug: new Map(),
      assetTargetKeys: buildWikiLinkAssetTargetKeys([CAFE_NFD]),
    };
    expect(isResolvedWikiLinkTarget(CAFE_NFC, lookup)).toBe(true);
    expect(isResolvedWikiLinkTarget('assets/CAFÉ.PNG', lookup)).toBe(true);
    expect(isResolvedWikiLinkTarget('Café.png', lookup)).toBe(true);
    expect(isResolvedWikiLinkTarget('Assets/Café.png', lookup)).toBe(true);
    expect(isResolvedWikiLinkTarget('ASSETS/CAFÉ.PNG', lookup)).toBe(true);
    expect(isResolvedWikiLinkTarget('Other/Café.png', lookup)).toBe(false);
  });

  test('the wiki asset resolver ignores input order and prefers the lowest folded twin', () => {
    const paths = ['assets/a.png', 'Assets/a.png', CAFE_NFD, 'Pics/Deep/x.png', 'data/T.csv'];
    const expected: Array<[string, string | undefined]> = [
      ['assets/A.png', 'assets/a.png'],
      ['ASSETS/a.png', 'Assets/a.png'],
      [CAFE_NFC, CAFE_NFD],
      ['ASSETS/CAFÉ.PNG', CAFE_NFD],
      ['pics/deep/X.PNG', 'Pics/Deep/x.png'],
      ['DATA/t.CSV', 'data/T.csv'],
      ['pics/x.png', undefined],
    ];
    for (const order of [paths, [...paths].reverse()]) {
      const resolver = createWikiAssetResolver(order);
      for (const [target, want] of expected) {
        expect(resolver(target), target).toBe(want);
        expect(resolveWikiLinkAssetTarget(target, new Set(order)) ?? undefined, target).toBe(want);
      }
    }
  });

  test('an identity match beats a folder-case match, and folder-case twins pick one winner', () => {
    const twins = ['assets/a.png', 'Assets/a.png'];
    for (const order of [twins, [...twins].reverse()]) {
      const assets = new Set(order);
      expect(resolveWikiLinkAssetTarget('assets/A.png', assets)).toBe('assets/a.png');
      expect(resolveWikiLinkAssetTarget('Assets/A.png', assets)).toBe('Assets/a.png');
      expect(resolveWikiLinkAssetTarget('ASSETS/a.png', assets)).toBe('Assets/a.png');
    }
  });
});

describe('wiki embed targets with a folder', () => {
  const CAFE_NFD = 'media/Cafe\u0301.png';
  const CAFE_NFC = 'media/Caf\u00e9.png';
  const files = ['media/photo.png', 'Assets/Mixed/pic.png', CAFE_NFD, 'docs/archive.zip'];

  test('resolve from the project root by identity, then by NFC and case across the whole path', () => {
    const resolve = createWikiEmbedResolver(files);
    expect(resolve('media/photo.png', 'R2Wiki')).toBe('media/photo.png');
    expect(resolve('media/photo.png', 'sub/deep/Rel')).toBe('media/photo.png');
    expect(resolve('/media/photo.png', 'R2Wiki')).toBe('media/photo.png');
    expect(resolve('assets/mixed/pic.png', 'R2Wiki')).toBe('Assets/Mixed/pic.png');
    expect(resolve(CAFE_NFC, 'R2Wiki')).toBe(CAFE_NFD);
    expect(resolve('docs/archive.zip', 'R2Wiki')).toBe('docs/archive.zip');
    expect(resolve('media/nothere.png', 'R2Wiki')).toBeNull();
    expect(resolve('sub/media/photo.png', 'sub/Doc')).toBeNull();
  });

  test('an identity match beats a folder-case match, and folder-case twins pick one winner', () => {
    const twins = ['assets/a.png', 'Assets/a.png'];
    for (const order of [twins, [...twins].reverse()]) {
      const resolve = createWikiAssetResolver(order);
      expect(resolve('assets/A.png')).toBe('assets/a.png');
      expect(resolve('Assets/A.png')).toBe('Assets/a.png');
      expect(resolve('ASSETS/a.png')).toBe('Assets/a.png');
      expect(resolve('other/a.png')).toBeUndefined();
    }
  });
});

describe('wiki embed targets that are a bare file name', () => {
  const files = ['media/photo.png', 'sub/deep/nested.png', 'a/b/twin.png', 'zz/twin.png'];

  test('resolve to the unique file of that name, or the nearest one to the source document', () => {
    const resolve = createWikiEmbedResolver(files);
    expect(resolve('photo.png', 'R2Wiki')).toBe('media/photo.png');
    expect(resolve('PHOTO.png', 'R2Wiki')).toBe('media/photo.png');
    expect(resolve('nested.png', 'R2Wiki')).toBe('sub/deep/nested.png');
    expect(resolve('twin.png', 'R2Wiki')).toBe('zz/twin.png');
    expect(resolve('twin.png', 'a/Near')).toBe('a/b/twin.png');
    expect(resolve('twin.png', 'sub/deep/Rel')).toBe('zz/twin.png');
    expect(resolve('nothere.png', 'R2Wiki')).toBeNull();
  });

  test('match the file name across NFC and NFD, as wiki links do', () => {
    const resolve = createWikiEmbedResolver(['media/Cafe\u0301.png', 'zz/Zo\u00eb.png']);
    expect(resolve('Caf\u00e9.png', 'R2Wiki')).toBe('media/Cafe\u0301.png');
    expect(resolve('Zoe\u0308.png', 'R2Wiki')).toBe('zz/Zo\u00eb.png');
  });

  test('answer exactly as the server basename index does', () => {
    const index = createBasenameIndex();
    for (const path of files) index.add(path);
    const resolve = createWikiEmbedResolver(files);
    for (const target of ['photo.png', 'nested.png', 'twin.png', 'TWIN.PNG', 'nothere.png']) {
      for (const source of ['R2Wiki', 'a/Near', 'a/b/Deep', 'sub/deep/Rel', 'zz/Doc']) {
        expect(resolve(target, source), `${target} from ${source}`).toBe(
          index.resolveEmbed(target, source),
        );
      }
    }
  });
});
