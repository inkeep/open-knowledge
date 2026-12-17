import { createTargetNamespace, DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, test } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import {
  assetNavigationTarget,
  configContentNavigationTarget,
  createDirForNavigationTarget,
  deriveKnownFolderPaths,
  docNavigationTarget,
  documentPathForNavigationTarget,
  downgradeFolderIndexForHashNav,
  hashFromDocNavigationTarget,
  largeFileNavigationTarget,
  machineSkillOpen,
  resolveNavigationTarget,
  withLargeFileOpenGuard,
} from './navigation-targets';

describe('deriveKnownFolderPaths', () => {
  test('derives ancestor folders from admitted doc names', () => {
    const folderPaths = deriveKnownFolderPaths(new Set(['docs/index.md', 'reports/q1/REPORT.mdx']));

    expect(folderPaths).toEqual(new Set(['docs', 'reports', 'reports/q1']));
  });
});

function listedPages(...paths: string[]) {
  return createTargetNamespace('document', paths);
}

describe('resolveNavigationTarget', () => {
  test('slug-collision navigation agrees for reversed page inventories', () => {
    for (const order of [
      ['a/b.md', 'a-b.md'],
      ['a-b.md', 'a/b.md'],
    ]) {
      expect(resolveNavigationTarget('A B', { pages: listedPages(...order) })).toEqual({
        kind: 'doc',
        target: 'a-b.md',
        documentPath: 'a-b.md',
      });
    }
  });

  test('resolves managed-artifact docs as real doc targets (never missing)', () => {
    const documentPath = '__skill__/global/foo';
    expect(resolveNavigationTarget(documentPath, { pages: new Set() })).toEqual({
      kind: 'doc',
      target: documentPath,
      documentPath,
    });
  });

  test('resolves a PROJECT skill content doc without page-index membership', () => {
    const target = '.openknowledge/skills/new-skill/SKILL.md';
    expect(resolveNavigationTarget(target, { pages: new Set() })).toEqual({
      kind: 'doc',
      target,
      documentPath: target,
    });
  });

  test('resolves a GLOBAL skill bundle .md reference to an EDITABLE doc target', () => {
    expect(
      resolveNavigationTarget('__skill__/global/demo/references/notes.md', { pages: new Set() }),
    ).toEqual({
      kind: 'doc',
      target: '__skill__/global/demo/references/notes.md',
      documentPath: '__skill__/global/demo/references/notes.md',
    });
    expect(
      resolveNavigationTarget('__skill__/global/demo/references/sub/deep.mdx', {
        pages: new Set(),
      }),
    ).toEqual({
      kind: 'doc',
      target: '__skill__/global/demo/references/sub/deep.mdx',
      documentPath: '__skill__/global/demo/references/sub/deep.mdx',
    });
  });

  test('the GLOBAL SKILL doc itself stays a normal editor doc target (not skill-file)', () => {
    expect(resolveNavigationTarget('__skill__/global/demo', { pages: new Set() })).toEqual({
      kind: 'doc',
      target: '__skill__/global/demo',
      documentPath: '__skill__/global/demo',
    });
  });

  test('redirects a stale `__skill__/brain/<name>` deep-link to the content doc', () => {
    expect(resolveNavigationTarget('__skill__/project/foo', { pages: new Set() })).toEqual({
      kind: 'doc',
      target: '.openknowledge/skills/foo/SKILL.md',
      documentPath: '.openknowledge/skills/foo/SKILL.md',
    });
  });

  test('resolves skill file-path links as content docs', () => {
    const skillDoc = '.openknowledge/skills/open-knowledge-pack-knowledge-base/SKILL.md';
    expect(resolveNavigationTarget(skillDoc, { pages: listedPages(skillDoc) })).toEqual({
      kind: 'doc',
      target: skillDoc,
      documentPath: skillDoc,
    });
  });

  test('prefers an exact document over folder landing notes', () => {
    const resolved = resolveNavigationTarget('reports', {
      pages: listedPages('reports.md', 'reports/index.md', 'reports/reports.md'),
      folderPaths: new Set(['reports']),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'reports.md',
      documentPath: 'reports.md',
    });
  });

  test('an exact page path wins over the same stem under another page extension', () => {
    const resolved = resolveNavigationTarget('docs/guide.md', {
      pages: listedPages('docs/guide.md', 'docs/guide.mdx'),
      folderPaths: new Set(['docs']),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'docs/guide.md',
      documentPath: 'docs/guide.md',
    });
  });

  test('an exact page path outranks an extensionless text document with the same stem', () => {
    const resolved = resolveNavigationTarget('docs/guide.md', {
      pages: listedPages('docs/guide.md', 'docs/guide.mdx', 'docs/guide'),
      folderPaths: new Set(['docs']),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'docs/guide.md',
      documentPath: 'docs/guide.md',
    });
  });

  test.each(['docs/guide.md', 'docs/guide.mdx'])(
    'extensionless link text resolves to the full path of the page %s',
    (path) => {
      const resolved = resolveNavigationTarget('docs/guide', {
        pages: listedPages(path),
        folderPaths: new Set(['docs']),
      });

      expect(resolved).toEqual({ kind: 'doc', target: path, documentPath: path });
    },
  );

  test('prefers an exact document over a folder with the same basename', () => {
    const resolved = resolveNavigationTarget('hello', {
      pages: listedPages('hello.md'),
      folderPaths: new Set(['hello']),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'hello.md',
      documentPath: 'hello.md',
    });
  });

  test('uses trailing slash intent to open a folder with the same basename as a document', () => {
    const resolved = resolveNavigationTarget('hello/', {
      pages: listedPages('hello.md'),
      folderPaths: new Set(['hello']),
    });

    expect(resolved).toEqual({
      kind: 'folder',
      target: 'hello',
      folderPath: 'hello',
    });
  });

  test('resolves a canonical index note before a bare folder', () => {
    const resolved = resolveNavigationTarget('./reports/', {
      pages: listedPages('reports/index.md'),
    });

    expect(resolved).toEqual({
      kind: 'folder-index',
      target: 'reports',
      folderPath: 'reports',
      documentPath: 'reports/index.md',
      noteKind: 'canonical-index',
    });
  });

  test('falls back to the legacy folder note when no canonical index exists', () => {
    const resolved = resolveNavigationTarget('reports', {
      pages: listedPages('reports/reports.mdx'),
    });

    expect(resolved).toEqual({
      kind: 'folder-index',
      target: 'reports',
      folderPath: 'reports',
      documentPath: 'reports/reports.mdx',
      noteKind: 'legacy-folder-note',
    });
  });

  test('returns folder for a known folder with no landing note', () => {
    const resolved = resolveNavigationTarget('reports/', {
      pages: new Set(),
      folderPaths: new Set(['reports']),
    });

    expect(resolved).toEqual({
      kind: 'folder',
      target: 'reports',
      folderPath: 'reports',
    });
  });

  test('returns missing when neither a doc nor folder exists', () => {
    const resolved = resolveNavigationTarget('reports', {
      pages: listedPages('docs/index.md'),
    });

    expect(resolved).toEqual({
      kind: 'missing',
      target: 'reports',
    });
  });

  test('resolves a bare-name target to a same-basename file in a subfolder', () => {
    const resolved = resolveNavigationTarget('analysis', {
      pages: listedPages('team-data/project-x/analysis.md'),
      pagesByBasename: new Map([['analysis', 'team-data/project-x/analysis.md']]),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'team-data/project-x/analysis.md',
      documentPath: 'team-data/project-x/analysis.md',
    });
  });

  test('basename match is slug-normalized so [[Brain X]] resolves to subfolder/brain-x', () => {
    const resolved = resolveNavigationTarget('Project X', {
      pages: listedPages('subfolder/project-x.md'),
      pagesByBasename: new Map([['project-x', 'subfolder/project-x.md']]),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'subfolder/project-x.md',
      documentPath: 'subfolder/project-x.md',
    });
  });

  test('exact root match wins over a same-basename subfolder file', () => {
    const resolved = resolveNavigationTarget('analysis', {
      pages: listedPages('analysis.md', 'sub/analysis.md'),
      pagesByBasename: new Map([['analysis', 'sub/analysis.md']]),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'analysis.md',
      documentPath: 'analysis.md',
    });
  });

  test('full-path slug match wins over basename', () => {
    const resolved = resolveNavigationTarget('sub-analysis', {
      pages: new Set(['Sub-Analysis.md', 'other/analysis.md']),
      pagesBySlug: new Map([
        ['sub-analysis', 'Sub-Analysis.md'],
        ['other-analysis', 'other/analysis.md'],
      ]),
      pagesByBasename: new Map([
        ['sub-analysis', 'Sub-Analysis.md'],
        ['analysis', 'other/analysis.md'],
      ]),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'Sub-Analysis.md',
      documentPath: 'Sub-Analysis.md',
    });
  });

  test('canonical folder-index wins over basename', () => {
    const resolved = resolveNavigationTarget('reports', {
      pages: listedPages('reports/index.md', 'docs/reports.md'),
      pagesByBasename: new Map([
        ['index', 'reports/index.md'],
        ['reports', 'docs/reports.md'],
      ]),
    });

    expect(resolved).toEqual({
      kind: 'folder-index',
      target: 'reports',
      folderPath: 'reports',
      documentPath: 'reports/index.md',
      noteKind: 'canonical-index',
    });
  });

  test('legacy folder note wins over basename', () => {
    const resolved = resolveNavigationTarget('reports', {
      pages: listedPages('reports/reports.md', 'docs/reports.md'),
      pagesByBasename: new Map([['reports', 'docs/reports.md']]),
    });

    expect(resolved).toEqual({
      kind: 'folder-index',
      target: 'reports',
      folderPath: 'reports',
      documentPath: 'reports/reports.md',
      noteKind: 'legacy-folder-note',
    });
  });

  test('basename branch ignores path-shaped targets so [[sub/foo]] does not rewrite', () => {
    const resolved = resolveNavigationTarget('sub/foo', {
      pages: listedPages('other/foo.md'),
      pagesByBasename: new Map([['foo', 'other/foo.md']]),
    });

    expect(resolved).toEqual({
      kind: 'missing',
      target: 'sub/foo',
    });
  });

  test('basename wins over a bare-folder fallback so a file beats an empty container', () => {
    const resolved = resolveNavigationTarget('analysis', {
      pages: listedPages('analysis/sub.md', 'other/analysis.md'),
      folderPaths: new Set(['analysis', 'other']),
      pagesByBasename: new Map([
        ['sub', 'analysis/sub.md'],
        ['analysis', 'other/analysis.md'],
      ]),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'other/analysis.md',
      documentPath: 'other/analysis.md',
    });
  });

  test('without pagesByBasename, bare-name target in subfolder remains missing (backward compat)', () => {
    const resolved = resolveNavigationTarget('analysis', {
      pages: listedPages('sub/analysis.md'),
    });

    expect(resolved).toEqual({
      kind: 'missing',
      target: 'analysis',
    });
  });
});

describe('the stored file a link or a restored tab opens', () => {
  test.each([
    ['skills/demo/LOGO.PNG', 'skillfile', 'image'],
    ['skills/demo/logo.svg', 'skillfile', null],
    ['media/anim.png', 'apng', 'image'],
    ['icons/icon.bmp', 'bmp', 'image'],
    ['photos/photo.png', 'heic', null],
    ['scans/scan.tiff', 'tiff', null],
    ['flows/diagram.mmd', 'text', 'mermaid'],
    ['blobs/photo.png', 'generic', null],
  ] as const)('%s, listed as %s, opens with media kind %s', (assetPath, assetClass, mediaKind) => {
    expect(assetNavigationTarget(assetPath, assetClass)).toEqual({
      kind: 'asset',
      target: assetPath,
      assetPath,
      mediaKind,
    });
  });

  test.each([
    ['photo.png', 'image'],
    ['blob.dat', null],
    ['diagram.mmd', 'mermaid'],
    ['icon.bmp', 'image'],
    ['skills/demo/logo.svg', 'image'],
  ] as const)(
    '%s opens with media kind %s from its name while the listing has no class for it',
    (assetPath, mediaKind) => {
      expect(assetNavigationTarget(assetPath, undefined).mediaKind).toBe(mediaKind);
    },
  );
});

describe('configContentNavigationTarget (read-only .openknowledge routing)', () => {
  const pages = new Set(['notes/real.md', '.openknowledge/skills/writer/SKILL.md']);

  test('targets without a .openknowledge path segment are not governed', () => {
    expect(configContentNavigationTarget('notes/real.md', { pages })).toBeNull();
    expect(configContentNavigationTarget('brand-new/idea.md', { pages })).toBeNull();
    expect(configContentNavigationTarget('docs/ok/guide.md', { pages })).toBeNull();
  });

  test('page-list members stay normal content docs (skills carve-out)', () => {
    expect(
      configContentNavigationTarget('.openknowledge/skills/writer/SKILL.md', { pages }),
    ).toBeNull();
  });

  test('.openknowledge pages resolve to the read-only text viewer on their own path', () => {
    expect(configContentNavigationTarget('.openknowledge/raw-probe.md', { pages })).toEqual({
      kind: 'asset',
      target: '.openknowledge/raw-probe.md',
      assetPath: '.openknowledge/raw-probe.md',
      mediaKind: 'text',
    });
    expect(
      configContentNavigationTarget('notes/.openknowledge/frontmatter.mdx', { pages }),
    ).toEqual({
      kind: 'asset',
      target: 'notes/.openknowledge/frontmatter.mdx',
      assetPath: 'notes/.openknowledge/frontmatter.mdx',
      mediaKind: 'text',
    });
  });

  test('an extensionless .openknowledge file opens at its own path', () => {
    expect(configContentNavigationTarget('.openknowledge/LICENSE', { pages })).toMatchObject({
      kind: 'asset',
      target: '.openknowledge/LICENSE',
      assetPath: '.openknowledge/LICENSE',
    });
  });

  test('nested template paths are not template files — they land on the viewer', () => {
    expect(
      configContentNavigationTarget('.openknowledge/templates/a/b.md', { pages }),
    ).toMatchObject({
      kind: 'asset',
      assetPath: '.openknowledge/templates/a/b.md',
    });
  });

  test('extension-carrying .openknowledge leaves resolve as their own asset path', () => {
    expect(configContentNavigationTarget('.openknowledge/config.yml', { pages })).toEqual({
      kind: 'asset',
      target: '.openknowledge/config.yml',
      assetPath: '.openknowledge/config.yml',
      mediaKind: 'text',
    });
    expect(
      configContentNavigationTarget('.openknowledge/assets/logo.png', { pages }),
    ).toMatchObject({
      kind: 'asset',
      assetPath: '.openknowledge/assets/logo.png',
      mediaKind: 'image',
    });
  });

  test('worktrees and local paths land read-only even though listings exclude them', () => {
    for (const target of [
      '.openknowledge/worktrees/checkout/README.md',
      '.openknowledge/local/config.yml',
    ]) {
      expect(configContentNavigationTarget(target, { pages })?.kind).toBe('asset');
    }
  });
});

describe('resolveNavigationTarget — folder-shaped .openknowledge targets', () => {
  const options = {
    pages: listedPages('articles/intro.md'),
    folderPaths: new Set(['articles']),
  };

  test('a revealed .openknowledge directory does not resolve to a phantom .md asset', () => {
    for (const target of [
      'articles/.openknowledge/',
      'articles/.openknowledge/templates/',
      '.openknowledge/',
    ]) {
      expect(resolveNavigationTarget(target, options).kind).not.toBe('asset');
    }
  });

  test('folder-shaped misses resolve the same inside and outside .openknowledge', () => {
    expect(resolveNavigationTarget('articles/nope/', options)).toEqual({
      kind: 'missing',
      target: 'articles/nope',
    });
    expect(resolveNavigationTarget('articles/.openknowledge/', options)).toEqual({
      kind: 'missing',
      target: 'articles/.openknowledge',
    });
    expect(resolveNavigationTarget('articles/.openknowledge/templates/', options)).toEqual({
      kind: 'missing',
      target: 'articles/.openknowledge/templates',
    });
    expect(resolveNavigationTarget('.openknowledge/', options)).toEqual({
      kind: 'missing',
      target: '.openknowledge',
    });
  });

  test('.openknowledge folders backed by indexed skill docs still resolve as folders', () => {
    const skillOptions = { pages: listedPages('.openknowledge/skills/writer/SKILL.md') };
    for (const folderPath of [
      '.openknowledge',
      '.openknowledge/skills',
      '.openknowledge/skills/writer',
    ]) {
      expect(resolveNavigationTarget(`${folderPath}/`, skillOptions)).toEqual({
        kind: 'folder',
        target: folderPath,
        folderPath,
      });
    }
  });

  test('doc-shaped .openknowledge targets keep their read-only routing', () => {
    expect(
      resolveNavigationTarget('.openknowledge/skills/writer/SKILL.md', {
        pages: listedPages('.openknowledge/skills/writer/SKILL.md'),
      }),
    ).toEqual({
      kind: 'doc',
      target: '.openknowledge/skills/writer/SKILL.md',
      documentPath: '.openknowledge/skills/writer/SKILL.md',
    });
    expect(resolveNavigationTarget('articles/.openknowledge/notes.md', options)).toMatchObject({
      kind: 'asset',
      assetPath: 'articles/.openknowledge/notes.md',
    });
  });

  test('a trailing-slash template path returns missing (folder-shaped, not a doc)', () => {
    expect(resolveNavigationTarget('articles/.openknowledge/templates/meeting/', options)).toEqual({
      kind: 'missing',
      target: 'articles/.openknowledge/templates/meeting',
    });
  });
});

describe('resolveNavigationTarget .openknowledge guard', () => {
  const options = {
    pages: listedPages('notes/real.md', '.openknowledge/skills/writer/SKILL.md'),
  };

  test('doc-shaped .openknowledge targets never resolve to missing — the viewer replaces create-mode', () => {
    expect(resolveNavigationTarget('.openknowledge/raw-probe.md', options)).toEqual({
      kind: 'asset',
      target: '.openknowledge/raw-probe.md',
      assetPath: '.openknowledge/raw-probe.md',
      mediaKind: 'text',
    });
    expect(resolveNavigationTarget('notes/.openknowledge/frontmatter.md', options)).toMatchObject({
      kind: 'asset',
      assetPath: 'notes/.openknowledge/frontmatter.md',
    });
    expect(
      resolveNavigationTarget('.openknowledge/worktrees/checkout/README', options),
    ).toMatchObject({
      kind: 'asset',
    });
  });

  test('sanctioned .openknowledge resolutions: skills stay content docs', () => {
    expect(resolveNavigationTarget('.openknowledge/skills/writer/SKILL.md', options)).toEqual({
      kind: 'doc',
      target: '.openknowledge/skills/writer/SKILL.md',
      documentPath: '.openknowledge/skills/writer/SKILL.md',
    });
  });

  test('.openknowledge folder targets keep resolving to the folder overview', () => {
    expect(resolveNavigationTarget('.openknowledge', options)).toEqual({
      kind: 'folder',
      target: '.openknowledge',
      folderPath: '.openknowledge',
    });
  });

  test('non-.openknowledge misses keep the create-mode missing resolution', () => {
    expect(resolveNavigationTarget('brand-new/idea', options)).toEqual({
      kind: 'missing',
      target: 'brand-new/idea',
    });
  });
});

describe('documentPathForNavigationTarget', () => {
  test('returns null for folder targets so folder navigation stays doc-free', () => {
    expect(
      documentPathForNavigationTarget({
        kind: 'folder',
        target: 'reports',
        folderPath: 'reports',
      }),
    ).toBeNull();
  });

  test('returns the editable doc name for live and missing targets', () => {
    expect(
      documentPathForNavigationTarget({
        kind: 'folder-index',
        target: 'reports',
        folderPath: 'reports',
        documentPath: 'reports/index',
        noteKind: 'canonical-index',
      }),
    ).toBe('reports/index');

    expect(
      documentPathForNavigationTarget({
        kind: 'missing',
        target: 'reports/new-note',
      }),
    ).toBe('reports/new-note');
  });

  test('returns the represented doc name for large-file targets', () => {
    expect(
      documentPathForNavigationTarget({
        kind: 'large-file',
        target: 'big',
        documentPath: 'big',
        size: 101,
        limit: 100,
      }),
    ).toBe('big');
  });
});

describe('createDirForNavigationTarget', () => {
  test('a selected file places new items in the folder that holds it', () => {
    expect(
      createDirForNavigationTarget({
        kind: 'asset',
        target: 'Cabinet/drawer/diagram.png',
        assetPath: 'Cabinet/drawer/diagram.png',
        mediaKind: 'image',
      }),
    ).toBe('Cabinet/drawer');
    expect(
      createDirForNavigationTarget({
        kind: 'large-file',
        target: 'Cabinet/huge',
        documentPath: 'Cabinet/huge',
        size: 101,
        limit: 100,
      }),
    ).toBe('Cabinet');
    expect(
      createDirForNavigationTarget({
        kind: 'doc',
        target: 'notes/q1/plan',
        documentPath: 'notes/q1/plan',
      }),
    ).toBe('notes/q1');
    expect(createDirForNavigationTarget({ kind: 'missing', target: 'reports/new-note' })).toBe(
      'reports',
    );
  });

  test('a selected root-level file or no selection places new items at the root', () => {
    expect(
      createDirForNavigationTarget({ kind: 'doc', target: 'README', documentPath: 'README' }),
    ).toBe('');
    expect(
      createDirForNavigationTarget({
        kind: 'asset',
        target: 'logo.png',
        assetPath: 'logo.png',
        mediaKind: 'image',
      }),
    ).toBe('');
    expect(createDirForNavigationTarget(null)).toBe('');
  });

  test('a selected folder or folder index page places new items inside that folder', () => {
    expect(
      createDirForNavigationTarget({
        kind: 'folder',
        target: 'reports/q1',
        folderPath: 'reports/q1',
      }),
    ).toBe('reports/q1');
    expect(
      createDirForNavigationTarget({
        kind: 'folder-index',
        target: 'reports',
        folderPath: 'reports',
        documentPath: 'reports/index',
        noteKind: 'canonical-index',
      }),
    ).toBe('reports');
    expect(
      createDirForNavigationTarget({
        kind: 'folder-index',
        target: 'reports',
        folderPath: 'reports',
        documentPath: 'reports/reports',
        noteKind: 'legacy-folder-note',
      }),
    ).toBe('reports');
  });

  test('a selection inside a reserved configuration folder places new items at the root', () => {
    expect(
      createDirForNavigationTarget({
        kind: 'doc',
        target: '.openknowledge/skills/writer/SKILL',
        documentPath: '.openknowledge/skills/writer/SKILL',
      }),
    ).toBe('');
    expect(
      createDirForNavigationTarget({
        kind: 'asset',
        target: 'notes/.openknowledge/frontmatter.md',
        assetPath: 'notes/.openknowledge/frontmatter.md',
        mediaKind: 'text',
      }),
    ).toBe('');
    expect(
      createDirForNavigationTarget({
        kind: 'folder',
        target: 'notes/.ok',
        folderPath: 'notes/.ok',
      }),
    ).toBe('');
  });
});

describe('large-file open guard', () => {
  test('rewrites an oversized document target to a non-opening large-file target', () => {
    expect(
      withLargeFileOpenGuard(
        {
          kind: 'doc',
          target: 'big',
          documentPath: 'big',
        },
        new Map([['big', { size: 101 }]]),
        100,
      ),
    ).toEqual({
      kind: 'large-file',
      target: 'big',
      documentPath: 'big',
      size: 101,
      limit: 100,
    });
  });

  test('passes through documents at the exact byte limit', () => {
    const target = {
      kind: 'doc',
      target: 'exact',
      documentPath: 'exact',
    } as const;

    expect(withLargeFileOpenGuard(target, new Map([['exact', { size: 100 }]]), 100)).toBe(target);
  });

  test('rewrites an oversized folder-index target to a large-file target', () => {
    expect(
      withLargeFileOpenGuard(
        {
          kind: 'folder-index',
          target: 'reports',
          folderPath: 'reports',
          documentPath: 'reports/index',
          noteKind: 'canonical-index',
        },
        new Map([['reports/index', { size: 101 }]]),
        100,
      ),
    ).toEqual({
      kind: 'large-file',
      target: 'reports/index',
      documentPath: 'reports/index',
      size: 101,
      limit: 100,
    });
  });

  test('blocks documents over the default cap', () => {
    const oversizedBytes = DOCUMENT_OPEN_BYTE_LIMIT + 1;

    expect(
      withLargeFileOpenGuard(
        {
          kind: 'doc',
          target: 'oversized',
          documentPath: 'oversized',
        },
        new Map([['oversized', { size: oversizedBytes }]]),
      ),
    ).toEqual({
      kind: 'large-file',
      target: 'oversized',
      documentPath: 'oversized',
      size: oversizedBytes,
      limit: DOCUMENT_OPEN_BYTE_LIMIT,
    });
  });

  test('largeFileNavigationTarget ignores missing metadata', () => {
    expect(largeFileNavigationTarget('unknown', undefined, 100)).toBeNull();
  });
});

describe('downgradeFolderIndexForHashNav', () => {
  test('rewrites a canonical-index target to its folder overview', () => {
    expect(
      downgradeFolderIndexForHashNav({
        kind: 'folder-index',
        target: 'reports',
        folderPath: 'reports',
        documentPath: 'reports/index',
        noteKind: 'canonical-index',
      }),
    ).toEqual({
      kind: 'folder',
      target: 'reports',
      folderPath: 'reports',
    });
  });

  test('rewrites a legacy-folder-note target to its folder overview', () => {
    expect(
      downgradeFolderIndexForHashNav({
        kind: 'folder-index',
        target: 'reports',
        folderPath: 'reports',
        documentPath: 'reports/reports',
        noteKind: 'legacy-folder-note',
      }),
    ).toEqual({
      kind: 'folder',
      target: 'reports',
      folderPath: 'reports',
    });
  });

  test('passes through non-folder-index targets unchanged', () => {
    const doc = { kind: 'doc', target: 'foo', documentPath: 'foo' } as const;
    expect(downgradeFolderIndexForHashNav(doc)).toBe(doc);

    const folder = { kind: 'folder', target: 'reports', folderPath: 'reports' } as const;
    expect(downgradeFolderIndexForHashNav(folder)).toBe(folder);

    const missing = { kind: 'missing', target: 'gone' } as const;
    expect(downgradeFolderIndexForHashNav(missing)).toBe(missing);
  });
});

describe('resolveNavigationTarget — Mermaid docs', () => {
  test('resolves a .mmd / .mermaid path to a doc target even when absent from pages', () => {
    const pages = new Set<string>();
    expect(resolveNavigationTarget('assets/flow.mmd', { pages })).toEqual({
      kind: 'doc',
      target: 'assets/flow.mmd',
      documentPath: 'assets/flow.mmd',
    });
    expect(resolveNavigationTarget('diagrams/seq.mermaid', { pages })).toEqual({
      kind: 'doc',
      target: 'diagrams/seq.mermaid',
      documentPath: 'diagrams/seq.mermaid',
    });
  });

  test('a trailing-slash (folder) form is not treated as a Mermaid doc', () => {
    expect(resolveNavigationTarget('assets/flow.mmd/', { pages: new Set() }).kind).not.toBe('doc');
  });
});

describe('editable text docs resolve as doc targets', () => {
  test('a .ts target opens the editable doc, not the asset viewer', () => {
    const target = resolveNavigationTarget('src/util.ts', {
      pages: new Set<string>(),
      pageMeta: new Map(),
      folderPaths: new Set<string>(),
      assetPaths: new Set<string>(['src/util.ts']),
    } as never);
    expect(target).toMatchObject({ kind: 'doc', documentPath: 'src/util.ts' });
  });
});

describe('markdown-extension normalization preserves document identity', () => {
  test('a managed-artifact skill reference keeps the extension its file has', () => {
    expect(
      resolveNavigationTarget('__skill__/global/my-skill/references/guide.mdx', {
        pages: new Set<string>(),
      }),
    ).toEqual({
      kind: 'doc',
      target: '__skill__/global/my-skill/references/guide.mdx',
      documentPath: '__skill__/global/my-skill/references/guide.mdx',
    });
  });

  test('an external-skill bundle reference keeps its extension too', () => {
    expect(
      resolveNavigationTarget('__extskill__/my-skill/references/guide.mdx', {
        pages: new Set<string>(),
      }),
    ).toMatchObject({
      kind: 'doc',
      documentPath: '__extskill__/my-skill/references/guide.mdx',
    });
  });

  test('an exact dotted identity wins over its stripped twin', () => {
    const pages = new Set(['specs/demo/SPEC', 'specs/demo/SPEC.md']);
    expect(resolveNavigationTarget('specs/demo/SPEC.md', { pages })).toEqual({
      kind: 'doc',
      target: 'specs/demo/SPEC.md',
      documentPath: 'specs/demo/SPEC.md',
    });
  });

  test('only one terminal Markdown extension is removed', () => {
    const pages = new Set(['notes/idea.md']);
    expect(resolveNavigationTarget('notes/idea.md.md', { pages })).toMatchObject({
      kind: 'missing',
    });
    pages.add('notes/idea.md.md');
    expect(resolveNavigationTarget('notes/idea.md.md', { pages })).toMatchObject({
      kind: 'doc',
      documentPath: 'notes/idea.md.md',
    });
  });

  test('a file whose own name ends in .md keeps that extension', () => {
    const pages = new Set(['specs/demo/NOTE.md']);
    expect(resolveNavigationTarget('specs/demo/NOTE.md', { pages })).toEqual({
      kind: 'doc',
      target: 'specs/demo/NOTE.md',
      documentPath: 'specs/demo/NOTE.md',
    });
  });

  test('the system document name passes through untouched', () => {
    const documentPath = '__system__';
    expect(resolveNavigationTarget(documentPath, { pages: new Set([documentPath]) })).toEqual({
      kind: 'doc',
      target: documentPath,
      documentPath,
    });
    expect(resolveNavigationTarget(documentPath, { pages: new Set<string>() }).target).toBe(
      documentPath,
    );
  });

  test('non-markdown doc names keep their extension', () => {
    expect(resolveNavigationTarget('assets/flow.mmd', { pages: new Set<string>() })).toMatchObject({
      kind: 'doc',
      documentPath: 'assets/flow.mmd',
    });
  });
});

describe('resolveNavigationTarget across canonically equivalent spellings', () => {
  const NFC = 'people/Ren\u00e9';
  const NFD = 'people/Rene\u0301';

  test('a document requested in NFC navigates to the stored NFD document', () => {
    expect(
      resolveNavigationTarget(NFC, {
        pages: createTargetNamespace('document', [`${NFD}.md`, 'notes.md']),
      }),
    ).toEqual({ kind: 'doc', target: `${NFD}.md`, documentPath: `${NFD}.md` });
  });

  test('a folder-shaped target resolves its index note under the stored spelling', () => {
    const pages = createTargetNamespace('document', [`${NFD}/index.md`, 'notes.md']);
    expect(resolveNavigationTarget(`${NFC}/`, { pages })).toEqual({
      kind: 'folder-index',
      target: NFC,
      folderPath: NFD,
      documentPath: `${NFD}/index.md`,
      noteKind: 'canonical-index',
    });
    expect(resolveNavigationTarget(NFC, { pages })).toEqual({
      kind: 'folder-index',
      target: NFC,
      folderPath: NFD,
      documentPath: `${NFD}/index.md`,
      noteKind: 'canonical-index',
    });
  });

  test('a folder requested in NFC resolves to the stored NFD folder path', () => {
    expect(
      resolveNavigationTarget(NFC, {
        pages: createTargetNamespace('document', [`${NFD}/notes.md`]),
        folderPaths: createTargetNamespace('folder', [NFD, 'people']),
      }),
    ).toEqual({ kind: 'folder', target: NFC, folderPath: NFD });
  });

  test('plain sets keep exact matching', () => {
    expect(resolveNavigationTarget(`${NFC}.md`, { pages: new Set([`${NFD}.md`]) })).toEqual({
      kind: 'missing',
      target: `${NFC}.md`,
    });
  });
});

describe('machineSkillOpen', () => {
  test('a global skill document opens its SKILL.md file, keeping the host', () => {
    expect(
      machineSkillOpen({
        kind: 'doc',
        target: '__skill__/global/demo@codex',
        documentPath: '__skill__/global/demo@codex',
      }),
    ).toEqual({
      kind: 'skill-file',
      target: 'global/demo:codex/SKILL.md',
      scope: 'global',
      name: 'demo',
      path: 'SKILL.md',
      host: 'codex',
    });
  });

  test('a global reference document opens the exact file its name gives', () => {
    for (const path of ['references/notes.mdx', 'references/notes', 'scripts/run.sh']) {
      expect(
        machineSkillOpen({
          kind: 'doc',
          target: `__skill__/global/demo@codex/${path}`,
          documentPath: `__skill__/global/demo@codex/${path}`,
        }),
      ).toMatchObject({ kind: 'skill-file', name: 'demo', host: 'codex', path });
    }
  });

  test('project skills, ordinary documents and other targets are left alone', () => {
    for (const documentPath of [
      '__skill__/project/demo',
      '.claude/skills/demo/SKILL.md',
      'notes/a.md',
    ]) {
      expect(machineSkillOpen({ kind: 'doc', target: documentPath, documentPath })).toBeNull();
    }
    expect(machineSkillOpen({ kind: 'folder', target: 'notes', folderPath: 'notes' })).toBeNull();
  });
});

describe('the view a document opens in', () => {
  test("a brain skill's SKILL.md opens in Skills Studio at its Studio address", () => {
    const target = docNavigationTarget('.claude/skills/run tests/SKILL.md', 'studio');
    expect(target).toEqual({
      kind: 'doc',
      target: '.claude/skills/run tests/SKILL.md',
      documentPath: '.claude/skills/run tests/SKILL.md',
      view: 'studio',
    });
    expect(hashFromDocNavigationTarget(target)).toBe(
      '#/__skills__/.claude/skills/run%20tests/SKILL.md',
    );
  });

  function listDocuments(documents: readonly string[]) {
    const paths = new Set(documents.map(storedDocumentPath));
    setPageListCache({
      pages: paths,
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(paths, true),
    });
  }

  afterEach(() => {
    __resetPageListCacheForTests();
  });

  test.each([
    ['.agents/skills/demo/references/notes.mdx', '#/.agents/skills/demo/references/notes.mdx'],
    ['notes/SKILL.md', '#/notes/SKILL.md'],
    ['__skill__/global/demo', '#/__skill__/global/demo'],
  ])('%s has only the plain view, at its file address %s', (documentPath, address) => {
    listDocuments(['.agents/skills/demo/references/notes.mdx', 'notes/SKILL.md']);
    const target = docNavigationTarget(documentPath, 'studio');
    expect(target).toEqual({ kind: 'doc', target: documentPath, documentPath });
    expect(hashFromDocNavigationTarget(target)).toBe(address);
  });

  test('a SKILL.md opened in the plain view stays at its file address', () => {
    listDocuments(['.agents/skills/demo/SKILL.md']);
    const target = docNavigationTarget('.agents/skills/demo/SKILL.md', 'plain');
    expect(target).toEqual({
      kind: 'doc',
      target: '.agents/skills/demo/SKILL.md',
      documentPath: '.agents/skills/demo/SKILL.md',
    });
    expect(hashFromDocNavigationTarget(target)).toBe('#/.agents/skills/demo/SKILL.md');
  });

  test('a page that is not listed yet is addressed at the .md file creating it would make', () => {
    listDocuments([]);
    expect(hashFromDocNavigationTarget(docNavigationTarget('notes/Untitled.md', 'plain'))).toBe(
      '#/notes/Untitled.md',
    );
  });
});
