import * as renameLinks from '@inkeep/openknowledge-core/rename-links';
import { afterEach, expect, test, vi } from 'vitest';
import { createWikiRenameContext } from '../managed-rename-rewrite.ts';
import * as assetNaming from '../storage/asset-naming-policy.ts';
import { referenceRewriter } from './store-rename-references.ts';

vi.mock('@inkeep/openknowledge-core/rename-links', async (importOriginal) => {
  const actual = await importOriginal<typeof renameLinks>();
  return {
    ...actual,
    stripFrontmatter: vi.fn(actual.stripFrontmatter),
    resolveInternalHrefPath: vi.fn(actual.resolveInternalHrefPath),
  };
});

vi.mock('../storage/asset-naming-policy.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof assetNaming>();
  return { ...actual, foldCatalogName: vi.fn(actual.foldCatalogName) };
});

afterEach(() => {
  vi.mocked(renameLinks.stripFrontmatter).mockClear();
  vi.mocked(renameLinks.resolveInternalHrefPath).mockClear();
  vi.mocked(assetNaming.foldCatalogName).mockClear();
});

function pageLinking(relativeHref: string): string {
  return [
    '---',
    'cover: docs/img/pic-1.png',
    '---',
    '',
    `See [one](/docs/area-1/page-1), [two](${relativeHref}) and [[docs/area-3/page-3|three]].`,
    '![pic](/docs/img/pic-2.png) <Mirror src="docs/area-4/page-4" anchor="a" />',
    '',
  ].join('\n');
}

function folderMove(renamedDocs: number, renamedAssets: number) {
  const renames = new Map<string, string>();
  for (let index = 1; index <= renamedDocs; index++) {
    const name = `docs/area-${index % 50}/page-${index}.md`;
    renames.set(name, name.replace(/^docs\//, 'archive/'));
  }
  const assets = Array.from({ length: renamedAssets }, (_, index) => ({
    fromPath: `docs/img/pic-${index + 1}.png`,
    toPath: `archive/img/pic-${index + 1}.png`,
  }));
  const names = new Set([...renames.keys(), 'notes/a.md', 'notes/b.md']);
  return referenceRewriter(
    createWikiRenameContext(names, renames),
    assets,
    [],
    assets.map(({ fromPath }) => fromPath),
  );
}

function perPageWork(
  renamedDocs: number,
  renamedAssets: number,
  page: { readonly from: string; readonly to: string; readonly content: string },
) {
  const rewrite = folderMove(renamedDocs, renamedAssets);
  rewrite(page.content, 'notes/b.md', 'notes/b.md');
  rewrite(page.content, 'docs/area-8/page-8.md', 'archive/area-8/page-8.md');
  vi.mocked(renameLinks.stripFrontmatter).mockClear();
  vi.mocked(renameLinks.resolveInternalHrefPath).mockClear();
  vi.mocked(assetNaming.foldCatalogName).mockClear();
  const result = rewrite(page.content, page.from, page.to);
  return {
    result,
    passes: vi.mocked(renameLinks.stripFrontmatter).mock.calls.length,
    linkResolutions: vi.mocked(renameLinks.resolveInternalHrefPath).mock.calls.length,
    assetLookups: vi.mocked(assetNaming.foldCatalogName).mock.calls.length,
  };
}

test.each([
  {
    kind: 'a page outside the moved folder',
    page: {
      from: 'notes/a.md',
      to: 'notes/a.md',
      content: pageLinking('../docs/area-2/page-2.md#part'),
    },
  },
  {
    kind: 'a page moved with the folder',
    page: {
      from: 'docs/area-9/page-9.md',
      to: 'archive/area-9/page-9.md',
      content: pageLinking('../area-2/page-2.md#part'),
    },
  },
])(
  'rewriting $kind does the same work whether the folder moves 10 or 10,000 docs and assets',
  ({ page }) => {
    const small = perPageWork(10, 10, page);
    const large = perPageWork(10_000, 10_000, page);

    expect(small.result.rewrites).toBeGreaterThanOrEqual(5);
    expect(small.result.markdown).not.toContain('docs/');
    expect(large).toEqual(small);
  },
);
