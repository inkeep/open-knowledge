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
  docNameForNavigationTarget,
  docNavigationTarget,
  downgradeFolderIndexForHashNav,
  hashFromDocNavigationTarget,
  largeFileNavigationTarget,
  machineSkillOpen,
  resolveNavigationTarget,
  withLargeFileOpenGuard,
} from './navigation-targets';

describe('deriveKnownFolderPaths', () => {
  test('derives ancestor folders from admitted doc names', () => {
    const folderPaths = deriveKnownFolderPaths(new Set(['docs/index', 'reports/q1/REPORT']));

    expect(folderPaths).toEqual(new Set(['docs', 'reports', 'reports/q1']));
  });
});

describe('resolveNavigationTarget', () => {
  test('slug-collision navigation agrees for reversed page inventories', () => {
    for (const order of [
      ['a/b', 'a-b'],
      ['a-b', 'a/b'],
    ]) {
      expect(resolveNavigationTarget('A B', { pages: new Set(order) })).toEqual({
        kind: 'doc',
        target: 'a-b',
        docName: 'a-b',
      });
    }
  });

  test('resolves managed-artifact docs as real doc targets (never missing)', () => {
    const docName = '__skill__/global/foo';
    expect(resolveNavigationTarget(docName, { pages: new Set() })).toEqual({
      kind: 'doc',
      target: docName,
      docName,
    });
  });

  test('resolves a PROJECT skill content doc without page-index membership', () => {
    const target = '.openknowledge/skills/new-skill/SKILL';
    expect(resolveNavigationTarget(target, { pages: new Set() })).toEqual({
      kind: 'doc',
      target,
      docName: target,
    });
  });

  test('resolves a GLOBAL skill bundle .md reference to an EDITABLE doc target', () => {
    expect(
      resolveNavigationTarget('__skill__/global/demo/references/notes', { pages: new Set() }),
    ).toEqual({
      kind: 'doc',
      target: '__skill__/global/demo/references/notes',
      docName: '__skill__/global/demo/references/notes',
    });
    expect(
      resolveNavigationTarget('__skill__/global/demo/references/sub/deep', { pages: new Set() }),
    ).toEqual({
      kind: 'doc',
      target: '__skill__/global/demo/references/sub/deep',
      docName: '__skill__/global/demo/references/sub/deep',
    });
  });

  test('the GLOBAL SKILL doc itself stays a normal editor doc target (not skill-file)', () => {
    expect(resolveNavigationTarget('__skill__/global/demo', { pages: new Set() })).toEqual({
      kind: 'doc',
      target: '__skill__/global/demo',
      docName: '__skill__/global/demo',
    });
  });

  test('redirects a stale `__skill__/brain/<name>` deep-link to the content doc', () => {
    expect(resolveNavigationTarget('__skill__/project/foo', { pages: new Set() })).toEqual({
      kind: 'doc',
      target: '.openknowledge/skills/foo/SKILL',
      docName: '.openknowledge/skills/foo/SKILL',
    });
  });

  test('resolves skill file-path links as content docs', () => {
    const skillDoc = '.openknowledge/skills/open-knowledge-pack-knowledge-base/SKILL';
    expect(resolveNavigationTarget(skillDoc, { pages: new Set([skillDoc]) })).toEqual({
      kind: 'doc',
      target: skillDoc,
      docName: skillDoc,
    });
  });

  test('prefers an exact document over folder landing notes', () => {
    const resolved = resolveNavigationTarget('reports', {
      pages: new Set(['reports', 'reports/index', 'reports/reports']),
      folderPaths: new Set(['reports']),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'reports',
      docName: 'reports',
    });
  });

  test('two double-extension files under one stem keep their qualified names', () => {
    const resolved = resolveNavigationTarget('docs/guide.md', {
      pages: new Set(['docs/guide.md', 'docs/guide.mdx']),
      folderPaths: new Set(['docs']),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'docs/guide.md',
      docName: 'docs/guide.md',
    });
  });

  test('an exact dotted identity outranks the extension-less page for the same stem', () => {
    const resolved = resolveNavigationTarget('docs/guide.md', {
      pages: new Set(['docs/guide.md', 'docs/guide.mdx', 'docs/guide']),
      folderPaths: new Set(['docs']),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'docs/guide.md',
      docName: 'docs/guide.md',
    });
  });

  test('falls back to extensionless document targets when no exact extension page exists', () => {
    const resolved = resolveNavigationTarget('docs/guide.md', {
      pages: new Set(['docs/guide']),
      folderPaths: new Set(['docs']),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'docs/guide',
      docName: 'docs/guide',
    });
  });

  test('prefers an exact document over a folder with the same basename', () => {
    const resolved = resolveNavigationTarget('hello', {
      pages: new Set(['hello']),
      folderPaths: new Set(['hello']),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'hello',
      docName: 'hello',
    });
  });

  test('uses trailing slash intent to open a folder with the same basename as a document', () => {
    const resolved = resolveNavigationTarget('hello/', {
      pages: new Set(['hello']),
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
      pages: new Set(['reports/index']),
    });

    expect(resolved).toEqual({
      kind: 'folder-index',
      target: 'reports',
      folderPath: 'reports',
      docName: 'reports/index',
      noteKind: 'canonical-index',
    });
  });

  test('falls back to the legacy folder note when no canonical index exists', () => {
    const resolved = resolveNavigationTarget('reports', {
      pages: new Set(['reports/reports']),
    });

    expect(resolved).toEqual({
      kind: 'folder-index',
      target: 'reports',
      folderPath: 'reports',
      docName: 'reports/reports',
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
      pages: new Set(['docs/index']),
    });

    expect(resolved).toEqual({
      kind: 'missing',
      target: 'reports',
    });
  });

  test('resolves a bare-name target to a same-basename file in a subfolder', () => {
    const resolved = resolveNavigationTarget('analysis', {
      pages: new Set(['andrew-data/project-x/analysis']),
      pagesByBasename: new Map([['analysis', 'andrew-data/project-x/analysis']]),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'andrew-data/project-x/analysis',
      docName: 'andrew-data/project-x/analysis',
    });
  });

  test('basename match is slug-normalized so [[Brain X]] resolves to subfolder/brain-x', () => {
    const resolved = resolveNavigationTarget('Project X', {
      pages: new Set(['subfolder/project-x']),
      pagesByBasename: new Map([['project-x', 'subfolder/project-x']]),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'subfolder/project-x',
      docName: 'subfolder/project-x',
    });
  });

  test('exact root match wins over a same-basename subfolder file', () => {
    const resolved = resolveNavigationTarget('analysis', {
      pages: new Set(['analysis', 'sub/analysis']),
      pagesByBasename: new Map([['analysis', 'sub/analysis']]),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'analysis',
      docName: 'analysis',
    });
  });

  test('full-path slug match wins over basename', () => {
    const resolved = resolveNavigationTarget('sub-analysis', {
      pages: new Set(['Sub-Analysis', 'other/analysis']),
      pagesBySlug: new Map([
        ['sub-analysis', 'Sub-Analysis'],
        ['other-analysis', 'other/analysis'],
      ]),
      pagesByBasename: new Map([
        ['sub-analysis', 'Sub-Analysis'],
        ['analysis', 'other/analysis'],
      ]),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'Sub-Analysis',
      docName: 'Sub-Analysis',
    });
  });

  test('canonical folder-index wins over basename', () => {
    const resolved = resolveNavigationTarget('reports', {
      pages: new Set(['reports/index', 'docs/reports']),
      pagesByBasename: new Map([
        ['index', 'reports/index'],
        ['reports', 'docs/reports'],
      ]),
    });

    expect(resolved).toEqual({
      kind: 'folder-index',
      target: 'reports',
      folderPath: 'reports',
      docName: 'reports/index',
      noteKind: 'canonical-index',
    });
  });

  test('legacy folder note wins over basename', () => {
    const resolved = resolveNavigationTarget('reports', {
      pages: new Set(['reports/reports', 'docs/reports']),
      pagesByBasename: new Map([['reports', 'docs/reports']]),
    });

    expect(resolved).toEqual({
      kind: 'folder-index',
      target: 'reports',
      folderPath: 'reports',
      docName: 'reports/reports',
      noteKind: 'legacy-folder-note',
    });
  });

  test('basename branch ignores path-shaped targets so [[sub/foo]] does not rewrite', () => {
    const resolved = resolveNavigationTarget('sub/foo', {
      pages: new Set(['other/foo']),
      pagesByBasename: new Map([['foo', 'other/foo']]),
    });

    expect(resolved).toEqual({
      kind: 'missing',
      target: 'sub/foo',
    });
  });

  test('basename wins over a bare-folder fallback so a file beats an empty container', () => {
    const resolved = resolveNavigationTarget('analysis', {
      pages: new Set(['analysis/sub', 'other/analysis']),
      folderPaths: new Set(['analysis', 'other']),
      pagesByBasename: new Map([
        ['sub', 'analysis/sub'],
        ['analysis', 'other/analysis'],
      ]),
    });

    expect(resolved).toEqual({
      kind: 'doc',
      target: 'other/analysis',
      docName: 'other/analysis',
    });
  });

  test('without pagesByBasename, bare-name target in subfolder remains missing (backward compat)', () => {
    const resolved = resolveNavigationTarget('analysis', {
      pages: new Set(['sub/analysis']),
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
  const pages = new Set(['notes/real', '.openknowledge/skills/writer/SKILL']);

  test('targets without a .openknowledge path segment are not governed', () => {
    expect(configContentNavigationTarget('notes/real', { pages })).toBeNull();
    expect(configContentNavigationTarget('brand-new/idea', { pages })).toBeNull();
    expect(configContentNavigationTarget('docs/ok/guide', { pages })).toBeNull();
  });

  test('page-list members stay normal content docs (skills carve-out)', () => {
    expect(
      configContentNavigationTarget('.openknowledge/skills/writer/SKILL', { pages }),
    ).toBeNull();
  });

  test('doc-shaped .openknowledge targets resolve to the read-only text viewer on their .md path', () => {
    expect(configContentNavigationTarget('.openknowledge/raw-probe', { pages })).toEqual({
      kind: 'asset',
      target: '.openknowledge/raw-probe.md',
      assetPath: '.openknowledge/raw-probe.md',
      mediaKind: 'text',
    });
    expect(configContentNavigationTarget('notes/.openknowledge/frontmatter', { pages })).toEqual({
      kind: 'asset',
      target: 'notes/.openknowledge/frontmatter.md',
      assetPath: 'notes/.openknowledge/frontmatter.md',
      mediaKind: 'text',
    });
  });

  test('a known on-disk extension overrides the .md default', () => {
    expect(
      configContentNavigationTarget('.openknowledge/templates/a/b', { pages, docExt: '.mdx' }),
    ).toEqual({
      kind: 'asset',
      target: '.openknowledge/templates/a/b.mdx',
      assetPath: '.openknowledge/templates/a/b.mdx',
      mediaKind: 'text',
    });
  });

  test('an empty extension means the doc name already is the on-disk path', () => {
    expect(
      configContentNavigationTarget('.openknowledge/LICENSE', { pages, docExt: '' }),
    ).toMatchObject({
      kind: 'asset',
      target: '.openknowledge/LICENSE',
      assetPath: '.openknowledge/LICENSE',
    });
  });

  test('nested template paths are not template files — they land on the viewer', () => {
    expect(configContentNavigationTarget('.openknowledge/templates/a/b', { pages })).toMatchObject({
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
      '.openknowledge/worktrees/checkout/README',
      '.openknowledge/local/config.yml',
    ]) {
      expect(configContentNavigationTarget(target, { pages })?.kind).toBe('asset');
    }
  });

  test('the docName contract is file-shaped: a leaf still gains its .md extension', () => {
    expect(configContentNavigationTarget('articles/.openknowledge', { pages })).toMatchObject({
      kind: 'asset',
      assetPath: 'articles/.openknowledge.md',
    });
  });
});

describe('resolveNavigationTarget — folder-shaped .openknowledge targets', () => {
  const options = {
    pages: new Set(['articles/intro']),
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
    const skillOptions = { pages: new Set(['.openknowledge/skills/writer/SKILL']) };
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
      resolveNavigationTarget('.openknowledge/skills/writer/SKILL', {
        pages: new Set(['.openknowledge/skills/writer/SKILL']),
      }),
    ).toEqual({
      kind: 'doc',
      target: '.openknowledge/skills/writer/SKILL',
      docName: '.openknowledge/skills/writer/SKILL',
    });
    expect(resolveNavigationTarget('articles/.openknowledge', options)).toMatchObject({
      kind: 'asset',
      assetPath: 'articles/.openknowledge.md',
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
  const options = { pages: new Set(['notes/real', '.openknowledge/skills/writer/SKILL']) };

  test('doc-shaped .openknowledge targets never resolve to missing — the viewer replaces create-mode', () => {
    expect(resolveNavigationTarget('.openknowledge/raw-probe', options)).toEqual({
      kind: 'asset',
      target: '.openknowledge/raw-probe.md',
      assetPath: '.openknowledge/raw-probe.md',
      mediaKind: 'text',
    });
    expect(resolveNavigationTarget('notes/.openknowledge/frontmatter', options)).toMatchObject({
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
    expect(resolveNavigationTarget('.openknowledge/skills/writer/SKILL', options)).toEqual({
      kind: 'doc',
      target: '.openknowledge/skills/writer/SKILL',
      docName: '.openknowledge/skills/writer/SKILL',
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

describe('docNameForNavigationTarget', () => {
  test('returns null for folder targets so folder navigation stays doc-free', () => {
    expect(
      docNameForNavigationTarget({
        kind: 'folder',
        target: 'reports',
        folderPath: 'reports',
      }),
    ).toBeNull();
  });

  test('returns the editable doc name for live and missing targets', () => {
    expect(
      docNameForNavigationTarget({
        kind: 'folder-index',
        target: 'reports',
        folderPath: 'reports',
        docName: 'reports/index',
        noteKind: 'canonical-index',
      }),
    ).toBe('reports/index');

    expect(
      docNameForNavigationTarget({
        kind: 'missing',
        target: 'reports/new-note',
      }),
    ).toBe('reports/new-note');
  });

  test('returns the represented doc name for large-file targets', () => {
    expect(
      docNameForNavigationTarget({
        kind: 'large-file',
        target: 'big',
        docName: 'big',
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
        docName: 'Cabinet/huge',
        size: 101,
        limit: 100,
      }),
    ).toBe('Cabinet');
    expect(
      createDirForNavigationTarget({
        kind: 'doc',
        target: 'notes/q1/plan',
        docName: 'notes/q1/plan',
      }),
    ).toBe('notes/q1');
    expect(createDirForNavigationTarget({ kind: 'missing', target: 'reports/new-note' })).toBe(
      'reports',
    );
  });

  test('a selected root-level file or no selection places new items at the root', () => {
    expect(createDirForNavigationTarget({ kind: 'doc', target: 'README', docName: 'README' })).toBe(
      '',
    );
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
        docName: 'reports/index',
        noteKind: 'canonical-index',
      }),
    ).toBe('reports');
    expect(
      createDirForNavigationTarget({
        kind: 'folder-index',
        target: 'reports',
        folderPath: 'reports',
        docName: 'reports/reports',
        noteKind: 'legacy-folder-note',
      }),
    ).toBe('reports');
  });

  test('a selection inside a reserved configuration folder places new items at the root', () => {
    expect(
      createDirForNavigationTarget({
        kind: 'doc',
        target: '.openknowledge/skills/writer/SKILL',
        docName: '.openknowledge/skills/writer/SKILL',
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
          docName: 'big',
        },
        new Map([['big', { size: 101 }]]),
        100,
      ),
    ).toEqual({
      kind: 'large-file',
      target: 'big',
      docName: 'big',
      size: 101,
      limit: 100,
    });
  });

  test('passes through documents at the exact byte limit', () => {
    const target = {
      kind: 'doc',
      target: 'exact',
      docName: 'exact',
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
          docName: 'reports/index',
          noteKind: 'canonical-index',
        },
        new Map([['reports/index', { size: 101 }]]),
        100,
      ),
    ).toEqual({
      kind: 'large-file',
      target: 'reports/index',
      docName: 'reports/index',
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
          docName: 'oversized',
        },
        new Map([['oversized', { size: oversizedBytes }]]),
      ),
    ).toEqual({
      kind: 'large-file',
      target: 'oversized',
      docName: 'oversized',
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
        docName: 'reports/index',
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
        docName: 'reports/reports',
        noteKind: 'legacy-folder-note',
      }),
    ).toEqual({
      kind: 'folder',
      target: 'reports',
      folderPath: 'reports',
    });
  });

  test('passes through non-folder-index targets unchanged', () => {
    const doc = { kind: 'doc', target: 'foo', docName: 'foo' } as const;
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
      docName: 'assets/flow.mmd',
    });
    expect(resolveNavigationTarget('diagrams/seq.mermaid', { pages })).toEqual({
      kind: 'doc',
      target: 'diagrams/seq.mermaid',
      docName: 'diagrams/seq.mermaid',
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
    expect(target).toMatchObject({ kind: 'doc', docName: 'src/util.ts' });
  });
});

describe('markdown-extension normalization preserves document identity', () => {
  test('a managed-artifact skill reference normalizes before the early return', () => {
    expect(
      resolveNavigationTarget('__skill__/global/my-skill/references/guide.md', {
        pages: new Set<string>(),
      }),
    ).toEqual({
      kind: 'doc',
      target: '__skill__/global/my-skill/references/guide',
      docName: '__skill__/global/my-skill/references/guide',
    });
  });

  test('an external-skill bundle reference normalizes too', () => {
    expect(
      resolveNavigationTarget('__extskill__/my-skill/references/guide.mdx', {
        pages: new Set<string>(),
      }),
    ).toMatchObject({
      kind: 'doc',
      docName: '__extskill__/my-skill/references/guide',
    });
  });

  test('an exact dotted identity wins over its stripped twin', () => {
    const pages = new Set(['specs/demo/SPEC', 'specs/demo/SPEC.md']);
    expect(resolveNavigationTarget('specs/demo/SPEC.md', { pages })).toEqual({
      kind: 'doc',
      target: 'specs/demo/SPEC.md',
      docName: 'specs/demo/SPEC.md',
    });
  });

  test('only one terminal Markdown extension is removed', () => {
    const pages = new Set(['notes/idea']);
    expect(resolveNavigationTarget('notes/idea.md.md', { pages })).toMatchObject({
      kind: 'missing',
    });
    pages.add('notes/idea.md');
    expect(resolveNavigationTarget('notes/idea.md.md', { pages })).toMatchObject({
      kind: 'doc',
      docName: 'notes/idea.md',
    });
  });

  test('a file whose own name ends in .md keeps that extension', () => {
    const pages = new Set(['specs/demo/NOTE.md']);
    expect(resolveNavigationTarget('specs/demo/NOTE.md', { pages })).toEqual({
      kind: 'doc',
      target: 'specs/demo/NOTE.md',
      docName: 'specs/demo/NOTE.md',
    });
  });

  test('the system document name passes through untouched', () => {
    const docName = '__system__';
    expect(resolveNavigationTarget(docName, { pages: new Set([docName]) })).toEqual({
      kind: 'doc',
      target: docName,
      docName,
    });
    expect(resolveNavigationTarget(docName, { pages: new Set<string>() }).target).toBe(docName);
  });

  test('non-markdown doc names keep their extension', () => {
    expect(resolveNavigationTarget('assets/flow.mmd', { pages: new Set<string>() })).toMatchObject({
      kind: 'doc',
      docName: 'assets/flow.mmd',
    });
  });
});

describe('resolveNavigationTarget across canonically equivalent spellings', () => {
  const NFC = 'people/Ren\u00e9';
  const NFD = 'people/Rene\u0301';

  test('a document requested in NFC navigates to the stored NFD document', () => {
    expect(
      resolveNavigationTarget(NFC, { pages: createTargetNamespace('document', [NFD, 'notes']) }),
    ).toEqual({ kind: 'doc', target: NFD, docName: NFD });
  });

  test('a folder-shaped target resolves its index note under the stored spelling', () => {
    const pages = createTargetNamespace('document', [`${NFD}/index`, 'notes']);
    expect(resolveNavigationTarget(`${NFC}/`, { pages })).toEqual({
      kind: 'folder-index',
      target: NFC,
      folderPath: NFD,
      docName: `${NFD}/index`,
      noteKind: 'canonical-index',
    });
    expect(resolveNavigationTarget(NFC, { pages })).toEqual({
      kind: 'folder-index',
      target: NFC,
      folderPath: NFD,
      docName: `${NFD}/index`,
      noteKind: 'canonical-index',
    });
  });

  test('a folder requested in NFC resolves to the stored NFD folder path', () => {
    expect(
      resolveNavigationTarget(NFC, {
        pages: createTargetNamespace('document', [`${NFD}/notes`]),
        folderPaths: createTargetNamespace('folder', [NFD, 'people']),
      }),
    ).toEqual({ kind: 'folder', target: NFC, folderPath: NFD });
  });

  test('plain sets keep exact matching', () => {
    expect(resolveNavigationTarget(NFC, { pages: new Set([NFD]) })).toEqual({
      kind: 'missing',
      target: NFC,
    });
  });
});

describe('machineSkillOpen', () => {
  test('a global skill document opens its SKILL.md file, keeping the host', () => {
    expect(
      machineSkillOpen({
        kind: 'doc',
        target: '__skill__/global/demo@codex',
        docName: '__skill__/global/demo@codex',
      }),
    ).toEqual({
      kind: 'file',
      target: {
        kind: 'skill-file',
        target: 'global/demo:codex/SKILL.md',
        scope: 'global',
        name: 'demo',
        path: 'SKILL.md',
        host: 'codex',
      },
    });
  });

  test('a global reference document leaves its extension to be resolved', () => {
    expect(
      machineSkillOpen({
        kind: 'doc',
        target: '__skill__/global/demo@codex/references/notes',
        docName: '__skill__/global/demo@codex/references/notes',
      }),
    ).toEqual({
      kind: 'reference',
      name: 'demo',
      host: 'codex',
      stem: 'references/notes',
      missingPath: 'references/notes.md',
    });
  });

  test('project skills, ordinary documents and other targets are left alone', () => {
    for (const docName of ['__skill__/project/demo', '.claude/skills/demo/SKILL', 'notes/a']) {
      expect(machineSkillOpen({ kind: 'doc', target: docName, docName })).toBeNull();
    }
    expect(machineSkillOpen({ kind: 'folder', target: 'notes', folderPath: 'notes' })).toBeNull();
  });
});

describe('the view a document opens in', () => {
  test("a brain skill's SKILL.md opens in Skills Studio at its Studio address", () => {
    const target = docNavigationTarget('.claude/skills/run tests/SKILL', 'studio');
    expect(target).toEqual({
      kind: 'doc',
      target: '.claude/skills/run tests/SKILL',
      docName: '.claude/skills/run tests/SKILL',
      view: 'studio',
    });
    expect(hashFromDocNavigationTarget(target)).toBe(
      '#/__skills__/.claude/skills/run%20tests/SKILL',
    );
  });

  function listDocuments(documents: Readonly<Record<string, string>>) {
    const paths = new Map(
      Object.entries(documents).map(([docName, path]) => [docName, storedDocumentPath(path)]),
    );
    setPageListCache({
      pages: new Set(paths.keys()),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(paths, true),
    });
  }

  afterEach(() => {
    __resetPageListCacheForTests();
  });

  test.each([
    ['.agents/skills/demo/references/notes', '#/.agents/skills/demo/references/notes.mdx'],
    ['notes/SKILL', '#/notes/SKILL.md'],
    ['__skill__/global/demo', '#/__skill__/global/demo'],
  ])('%s has only the plain view, at its file address %s', (docName, address) => {
    listDocuments({
      '.agents/skills/demo/references/notes': '.agents/skills/demo/references/notes.mdx',
      'notes/SKILL': 'notes/SKILL.md',
    });
    const target = docNavigationTarget(docName, 'studio');
    expect(target).toEqual({ kind: 'doc', target: docName, docName });
    expect(hashFromDocNavigationTarget(target)).toBe(address);
  });

  test('a SKILL.md opened in the plain view stays at its file address', () => {
    listDocuments({ '.agents/skills/demo/SKILL': '.agents/skills/demo/SKILL.md' });
    const target = docNavigationTarget('.agents/skills/demo/SKILL', 'plain');
    expect(target).toEqual({
      kind: 'doc',
      target: '.agents/skills/demo/SKILL',
      docName: '.agents/skills/demo/SKILL',
    });
    expect(hashFromDocNavigationTarget(target)).toBe('#/.agents/skills/demo/SKILL.md');
  });

  test('a page that is not listed yet is addressed at the .md file creating it would make', () => {
    listDocuments({});
    expect(hashFromDocNavigationTarget(docNavigationTarget('notes/Untitled', 'plain'))).toBe(
      '#/notes/Untitled.md',
    );
  });
});
