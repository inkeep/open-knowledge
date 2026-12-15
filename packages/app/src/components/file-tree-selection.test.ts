import { afterEach, describe, expect, test, vi } from 'vitest';
import { documentsToTreePaths } from '@/components/file-tree-adapter';
import type { FileEntry } from '@/components/file-tree-utils';
import { assetTabId, docTabId, reconcileTabWithKnownTargets } from '@/editor/editor-tabs';
import { hashFromAssetPath } from '@/lib/doc-hash';
import {
  previewTabIdForTreePath,
  resolveFileTreeSelection,
  resolveFileTreeSelectionAction,
} from './file-tree-selection';

describe('resolveFileTreeSelection', () => {
  test('keeps a document row active for doc targets', () => {
    expect(
      resolveFileTreeSelection(
        {
          kind: 'doc',
          target: 'reports/index',
          docName: 'reports/index',
        },
        'reports/index',
      ),
    ).toEqual({
      selectedFilePath: 'reports/index',
      selectedFolderPath: null,
      navigationPath: 'reports/index',
    });
  });

  test('uses the active document when a doc target lags a tab switch', () => {
    expect(
      resolveFileTreeSelection(
        {
          kind: 'doc',
          target: 'AGENTS',
          docName: 'AGENTS',
        },
        'CLAUDE',
      ),
    ).toEqual({
      selectedFilePath: 'CLAUDE',
      selectedFolderPath: null,
      navigationPath: 'CLAUDE',
    });
  });

  test('uses the active document when a folder target lags a tab switch', () => {
    expect(
      resolveFileTreeSelection(
        {
          kind: 'folder-index',
          target: 'reports',
          folderPath: 'reports',
          docName: 'reports/index',
          noteKind: 'canonical-index',
        },
        'CLAUDE',
      ),
    ).toEqual({
      selectedFilePath: 'CLAUDE',
      selectedFolderPath: null,
      navigationPath: 'CLAUDE',
    });
  });

  test('keeps the folder row active when a folder click resolves to an index note', () => {
    expect(
      resolveFileTreeSelection(
        {
          kind: 'folder-index',
          target: 'reports',
          folderPath: 'reports',
          docName: 'reports/index',
          noteKind: 'canonical-index',
        },
        'reports/index',
      ),
    ).toEqual({
      selectedFilePath: null,
      selectedFolderPath: 'reports',
      navigationPath: 'reports',
    });
  });

  test('keeps the folder row active for folder overview targets', () => {
    expect(
      resolveFileTreeSelection(
        {
          kind: 'folder',
          target: 'reports',
          folderPath: 'reports',
        },
        null,
      ),
    ).toEqual({
      selectedFilePath: null,
      selectedFolderPath: 'reports',
      navigationPath: 'reports',
    });
  });

  test('clears sidebar selection for missing targets', () => {
    expect(
      resolveFileTreeSelection(
        {
          kind: 'missing',
          target: 'reports',
        },
        'reports',
      ),
    ).toEqual({
      selectedFilePath: null,
      selectedFolderPath: null,
      navigationPath: null,
    });
  });

  test('keeps a known document selected when route metadata temporarily says missing', () => {
    expect(
      resolveFileTreeSelection(
        {
          kind: 'missing',
          target: 'CLAUDE',
        },
        'CLAUDE',
        {
          isKnownDocument: (docName) => docName === 'CLAUDE',
        },
      ),
    ).toEqual({
      selectedFilePath: 'CLAUDE',
      selectedFolderPath: null,
      navigationPath: 'CLAUDE',
    });
  });
});

describe('resolveFileTreeSelectionAction', () => {
  test.each([true, false])(
    'unsupported links cannot open as text or assets (catalog=%s)',
    (catalogDocuments) => {
      const entries: FileEntry[] = [
        {
          kind: 'asset',
          path: 'notes.txt',
          assetExt: '',
          mediaKind: null,
          size: 0,
          modified: '',
          link: { target: '../notes', broken: false, unsupported: true },
        },
      ];
      expect(resolveFileTreeSelectionAction('notes.txt', entries, { catalogDocuments })).toEqual({
        kind: 'none',
        reason: 'unsupported-link',
      });
      expect(previewTabIdForTreePath('notes.txt', entries, new Set())).toBeNull();
    },
  );

  test('routes asset rows to the standalone asset hash', () => {
    expect(
      resolveFileTreeSelectionAction('docs/photo.png', [
        {
          kind: 'asset',
          path: 'docs/photo.png',
          assetExt: '.png',
          mediaKind: 'image',
          size: 0,
          modified: '',
        },
      ]),
    ).toEqual({
      kind: 'asset',
      path: 'docs/photo.png',
      hash: '#/__asset__/docs/photo.png',
      mediaKind: 'image',
    });
  });

  test('routes known document rows to document navigation', () => {
    expect(
      resolveFileTreeSelectionAction('docs/guide.md', [
        {
          kind: 'document',
          docName: 'docs/guide',
          size: 0,
          modified: '',
        },
      ]),
    ).toEqual({
      kind: 'document',
      path: 'docs/guide',
    });
  });

  test('opens the base file from its own row when a doubled extension is listed first', () => {
    const doubled: FileEntry = {
      kind: 'document',
      docName: 'name.md',
      docExt: '.md',
      size: 20,
      modified: '',
    };
    const base: FileEntry = {
      kind: 'document',
      docName: 'name',
      docExt: '.md',
      size: 10,
      modified: '',
    };
    expect(resolveFileTreeSelectionAction('name.md', [doubled, base])).toEqual({
      kind: 'document',
      path: 'name',
    });
    expect(resolveFileTreeSelectionAction('name.md.md', [doubled, base])).toEqual({
      kind: 'document',
      path: 'name.md',
    });
    expect(resolveFileTreeSelectionAction('name.md', [base, doubled])).toEqual({
      kind: 'document',
      path: 'name',
    });
    expect(resolveFileTreeSelectionAction('name.md.md', [base, doubled])).toEqual({
      kind: 'document',
      path: 'name.md',
    });
  });

  test('routes extension-qualified document rows to their exact document identity', () => {
    expect(
      resolveFileTreeSelectionAction('docs/guide.mdx', [
        {
          kind: 'document',
          docName: 'docs/guide.mdx',
          docExt: '.mdx',
          size: 0,
          modified: '',
        },
      ]),
    ).toEqual({
      kind: 'document',
      path: 'docs/guide.mdx',
    });
  });

  test('routes an extension row beside the opposite document extension as an exact document', () => {
    expect(
      resolveFileTreeSelectionAction('docs/guide.md', [
        {
          kind: 'document',
          docName: 'docs/guide',
          docExt: '.mdx',
          size: 0,
          modified: '',
        },
        {
          kind: 'asset',
          path: 'docs/guide.md',
          assetExt: 'md',
          mediaKind: null,
          size: 0,
          modified: '',
        },
      ]),
    ).toEqual({
      kind: 'document',
      path: 'docs/guide.md',
    });
  });

  test('routes same-stem markdown generic rows as exact document identities', () => {
    expect(
      resolveFileTreeSelectionAction('docs/guide.md', [
        {
          kind: 'asset',
          path: 'docs/guide.md',
          assetExt: 'md',
          mediaKind: null,
          size: 0,
          modified: '',
        },
        {
          kind: 'asset',
          path: 'docs/guide.mdx',
          assetExt: 'mdx',
          mediaKind: null,
          size: 0,
          modified: '',
        },
      ]),
    ).toEqual({
      kind: 'document',
      path: 'docs/guide.md',
    });
  });

  test('drops transient unknown document and folder selections', () => {
    expect(resolveFileTreeSelectionAction('docs/missing.md', [])).toEqual({ kind: 'none' });
    expect(resolveFileTreeSelectionAction('docs/', [])).toEqual({ kind: 'none' });
  });

  test('routes known folder rows to folder navigation', () => {
    expect(
      resolveFileTreeSelectionAction('docs/', [
        {
          kind: 'folder',
          path: 'docs',
          size: 0,
          modified: '',
        },
      ]),
    ).toEqual({
      kind: 'folder',
      path: 'docs',
    });
  });
});

describe('documents whose name already carries the extension (docExt empty)', () => {
  const entries: FileEntry[] = [
    { kind: 'document', docName: 'notes.txt', docExt: '', size: 0, modified: '' },
    { kind: 'document', docName: 'LICENSE', docExt: '', size: 0, modified: '' },
    { kind: 'document', docName: 'notes', docExt: '.md', size: 0, modified: '' },
  ];

  test('list under their own name and open as that doc', () => {
    expect(documentsToTreePaths(entries)).toEqual(['notes.txt', 'LICENSE', 'notes.md']);
    expect(resolveFileTreeSelectionAction('notes.txt', entries)).toEqual({
      kind: 'document',
      path: 'notes.txt',
    });
    expect(resolveFileTreeSelectionAction('LICENSE', entries)).toEqual({
      kind: 'document',
      path: 'LICENSE',
    });
    expect(resolveFileTreeSelectionAction('notes.md', entries)).toEqual({
      kind: 'document',
      path: 'notes',
    });
  });
});

describe('resolveFileTreeSelectionAction — Mermaid assets', () => {
  test('routes a mermaid asset row to document navigation (not the asset hash)', () => {
    expect(
      resolveFileTreeSelectionAction('assets/flow.mmd', [
        {
          kind: 'asset',
          path: 'assets/flow.mmd',
          assetExt: '.mmd',
          mediaKind: 'mermaid',
          size: 0,
          modified: '',
        },
      ]),
    ).toEqual({ kind: 'document', path: 'assets/flow.mmd' });
  });
});

describe('resolveFileTreeSelectionAction — editable text assets', () => {
  test('routes a code-file asset row to document navigation (not the asset hash)', () => {
    expect(
      resolveFileTreeSelectionAction('src/util.ts', [
        {
          kind: 'asset',
          path: 'src/util.ts',
          assetExt: '.ts',
          mediaKind: 'text',
          size: 0,
          modified: '',
        },
      ]),
    ).toEqual({ kind: 'document', path: 'src/util.ts' });
  });

  test('an everyday-large lockfile still opens as an editable doc', () => {
    expect(
      resolveFileTreeSelectionAction('pnpm-lock.yaml', [
        {
          kind: 'asset',
          path: 'pnpm-lock.yaml',
          assetExt: '.yaml',
          mediaKind: 'text',
          size: 900 * 1024,
          modified: '',
        },
      ]),
    ).toEqual({ kind: 'document', path: 'pnpm-lock.yaml' });
  });

  test.each([
    ['test.py', '.py'],
    ['README', ''],
  ])(
    'a %s file beside its own page stays on the asset viewer instead of opening the page',
    (path, assetExt) => {
      const entries: FileEntry[] = [
        { kind: 'document', docName: path, docExt: '.md', size: 0, modified: '' },
        { kind: 'asset', path, assetExt, mediaKind: 'text', size: 10, modified: '' },
      ];
      expect(resolveFileTreeSelectionAction(path, entries)).toMatchObject({ kind: 'asset', path });
      expect(resolveFileTreeSelectionAction(`${path}.md`, entries)).toEqual({
        kind: 'document',
        path,
      });
    },
  );

  test('a pathologically large text asset stays on the read-only asset viewer', () => {
    expect(
      resolveFileTreeSelectionAction('big/data.json', [
        {
          kind: 'asset',
          path: 'big/data.json',
          assetExt: '.json',
          mediaKind: 'text',
          size: 20 * 1024 * 1024,
          modified: '',
        },
      ]),
    ).toMatchObject({ kind: 'asset', path: 'big/data.json' });
  });
});

describe('resolveFileTreeSelectionAction — a host whose catalog decides documents', () => {
  const stored = (
    path: string,
    size = 1024,
    extra: Partial<Extract<FileEntry, { kind: 'asset' }>> = {},
  ): FileEntry => ({
    kind: 'asset',
    path,
    assetExt: path.includes('.') ? path.slice(path.lastIndexOf('.') + 1) : '',
    mediaKind: 'text',
    size,
    modified: '',
    ...extra,
  });
  const onCloud = { catalogDocuments: true } as const;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('a page beside stored files still opens as a document', () => {
    expect(
      resolveFileTreeSelectionAction(
        'docs/guide.md',
        [{ kind: 'document', docName: 'docs/guide', size: 0, modified: '' }],
        onCloud,
      ),
    ).toEqual({ kind: 'document', path: 'docs/guide' });
  });

  test.each(['src/app.ts', 'config.json', 'flows/flow.mmd', 'boards/board.excalidraw', 'Makefile'])(
    'the text document %s the catalog lists opens as a document',
    (path) => {
      expect(
        resolveFileTreeSelectionAction(
          path,
          [{ kind: 'document', docName: path, docExt: '', size: 10, modified: '' }],
          onCloud,
        ),
      ).toEqual({ kind: 'document', path });
    },
  );

  test.each([
    { path: 'src/a.ts', size: 1024 },
    { path: 'fixtures.json', size: 700 * 1024 },
    { path: 'notes.txt', size: 64 },
    { path: 'diagram.mmd', size: 1024 },
    { path: 'flow.mermaid', size: 1024 },
    { path: 'board.excalidraw', size: 1024 },
    { path: 'icons/arch.svg', size: 1024 },
    { path: 'README', size: 1024 },
    { path: '.gitignore', size: 10 },
    { path: 'notes/demoted.md', size: 10 },
  ])(
    'the stored file $path opens the read-only viewer, never a session or a document',
    ({ path, size }) => {
      expect(resolveFileTreeSelectionAction(path, [stored(path, size)], onCloud)).toEqual({
        kind: 'asset',
        path,
        hash: hashFromAssetPath(path),
        mediaKind: 'text',
      });
    },
  );

  test('a stored README beside its page opens its own bytes, and the page opens the page', () => {
    const entries: FileEntry[] = [
      { kind: 'document', docName: 'README', docExt: '.md', size: 0, modified: '' },
      stored('README', 10),
    ];
    expect(resolveFileTreeSelectionAction('README', entries, onCloud)).toMatchObject({
      kind: 'asset',
      path: 'README',
    });
    expect(resolveFileTreeSelectionAction('README.md', entries, onCloud)).toEqual({
      kind: 'document',
      path: 'README',
    });
  });

  test('a file still uploading opens the stored file view, which shows its upload', () => {
    expect(
      resolveFileTreeSelectionAction(
        'src/a.ts',
        [stored('src/a.ts', 10, { uploadState: 'uploading' })],
        onCloud,
      ),
    ).toMatchObject({ kind: 'asset', path: 'src/a.ts' });
  });

  test('a cloud host lets the catalog decide by default', () => {
    vi.stubGlobal('window', { location: { pathname: '/projects/proj-1/' } });
    expect(resolveFileTreeSelectionAction('diagram.mmd', [stored('diagram.mmd')])).toMatchObject({
      kind: 'asset',
      path: 'diagram.mmd',
    });
    expect(resolveFileTreeSelectionAction('src/a.ts', [stored('src/a.ts')])).toMatchObject({
      kind: 'asset',
      path: 'src/a.ts',
    });
  });

  test('a local host keeps opening text files as documents by name', () => {
    expect(resolveFileTreeSelectionAction('src/a.ts', [stored('src/a.ts')])).toEqual({
      kind: 'document',
      path: 'src/a.ts',
    });
  });
});

describe('resolveFileTreeSelectionAction — a local host and allowlisted bare-name text files', () => {
  const onLocal = { catalogDocuments: false } as const;
  const listedFile = (path: string, assetExt: string, size = 64): FileEntry => ({
    kind: 'asset',
    entryKey: `path:${path}`,
    path,
    assetExt,
    mediaKind: null,
    size,
    modified: '',
    referencedBy: [],
  });

  test.each([
    { path: 'README', assetExt: 'file' },
    { path: 'Makefile', assetExt: 'file' },
    { path: 'LICENSE', assetExt: 'file' },
    { path: 'Dockerfile', assetExt: 'file' },
    { path: 'bare/Makefile', assetExt: 'file' },
    { path: 'docker/Dockerfile', assetExt: 'file' },
    { path: '.gitignore', assetExt: 'gitignore' },
    { path: 'bare/.gitignore', assetExt: 'gitignore' },
  ])(
    'the text file $path the tree lists as a file opens as that document',
    ({ path, assetExt }) => {
      expect(resolveFileTreeSelectionAction(path, [listedFile(path, assetExt)], onLocal)).toEqual({
        kind: 'document',
        path,
      });
    },
  );

  test('the hover preview of a bare-name text file the tree lists is its document tab', () => {
    expect(
      previewTabIdForTreePath('bare/Makefile', [listedFile('bare/Makefile', 'file')], new Set()),
    ).toBe(docTabId('bare/Makefile'));
  });

  test('a bare-name text file over the open-size limit stays on the read-only viewer', () => {
    expect(
      resolveFileTreeSelectionAction(
        'bare/Makefile',
        [listedFile('bare/Makefile', 'file', 20 * 1024 * 1024)],
        onLocal,
      ),
    ).toMatchObject({ kind: 'asset', path: 'bare/Makefile' });
  });
});

describe('previewTabIdForTreePath', () => {
  test('a markdown row resolves to its extension-less document tab', () => {
    expect(
      previewTabIdForTreePath(
        'docs/guide.md',
        [{ kind: 'document', docName: 'docs/guide', size: 0, modified: '' }],
        new Set<string>(),
      ),
    ).toBe(docTabId('docs/guide'));
  });

  test('on the cloud a stored code row and a stored diagram row both resolve to their asset tabs', () => {
    vi.stubGlobal('window', { location: { pathname: '/projects/proj-1/' } });
    try {
      const row = (path: string): FileEntry => ({
        kind: 'asset',
        path,
        assetExt: path.slice(path.lastIndexOf('.') + 1),
        mediaKind: 'text',
        size: 10,
        modified: '',
      });
      expect(previewTabIdForTreePath('src/a.ts', [row('src/a.ts')], new Set())).toBe(
        assetTabId('src/a.ts'),
      );
      expect(previewTabIdForTreePath('diagram.mmd', [row('diagram.mmd')], new Set())).toBe(
        assetTabId('diagram.mmd'),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('an image row resolves to its asset tab', () => {
    expect(
      previewTabIdForTreePath(
        'docs/photo.png',
        [
          {
            kind: 'asset',
            path: 'docs/photo.png',
            assetExt: '.png',
            mediaKind: 'image',
            size: 0,
            modified: '',
          },
        ],
        new Set<string>(),
      ),
    ).toBe(assetTabId('docs/photo.png'));
  });

  test('a mermaid row resolves to a DOCUMENT tab despite being an asset entry', () => {
    expect(
      previewTabIdForTreePath(
        'assets/flow.mmd',
        [
          {
            kind: 'asset',
            path: 'assets/flow.mmd',
            assetExt: '.mmd',
            mediaKind: 'mermaid',
            size: 0,
            modified: '',
          },
        ],
        new Set<string>(),
      ),
    ).toBe(docTabId('assets/flow.mmd'));
  });

  test('an oversized text row resolves to its asset tab, matching where it opens', () => {
    expect(
      previewTabIdForTreePath(
        'big/data.json',
        [
          {
            kind: 'asset',
            path: 'big/data.json',
            assetExt: '.json',
            mediaKind: 'text',
            size: 20 * 1024 * 1024,
            modified: '',
          },
        ],
        new Set<string>(),
      ),
    ).toBe(assetTabId('big/data.json'));
  });

  test('a folder row resolves to nothing', () => {
    expect(
      previewTabIdForTreePath(
        'docs/',
        [{ kind: 'folder', path: 'docs', modified: '' }],
        new Set<string>(),
      ),
    ).toBeNull();
  });

  test('an unknown row resolves to nothing', () => {
    expect(previewTabIdForTreePath('ghost.md', [], new Set<string>())).toBeNull();
    expect(previewTabIdForTreePath(undefined, [], new Set<string>())).toBeNull();
  });
});

describe('previewTabIdForTreePath — revealed .openknowledge rows', () => {
  test('a non-page .openknowledge doc row resolves to the read-only asset tab', () => {
    expect(
      previewTabIdForTreePath(
        '.openknowledge/notes/scratch.md',
        [
          {
            kind: 'document',
            docName: '.openknowledge/notes/scratch',
            docExt: '.md',
            size: 0,
            modified: '',
          },
        ],
        new Set<string>(),
      ),
    ).toBe(assetTabId('.openknowledge/notes/scratch.md'));
  });

  test('an indexed .openknowledge page keeps the ordinary doc tab', () => {
    expect(
      previewTabIdForTreePath(
        '.openknowledge/skills/thing/SKILL.md',
        [
          {
            kind: 'document',
            docName: '.openknowledge/skills/thing/SKILL',
            docExt: '.md',
            size: 0,
            modified: '',
          },
        ],
        new Set<string>(['.openknowledge/skills/thing/SKILL']),
      ),
    ).toBe(docTabId('.openknowledge/skills/thing/SKILL'));
  });
});

describe('a stored text file the local tree opens as a document', () => {
  const storedLatin1: FileEntry = {
    kind: 'asset',
    entryKey: 'path:latin1.txt',
    path: 'latin1.txt',
    assetExt: 'txt',
    mediaKind: 'text',
    size: 64,
    modified: '',
    referencedBy: [],
  };

  test('keeps that tab when the listing changes while it is in the background', () => {
    const action = resolveFileTreeSelectionAction('latin1.txt', [storedLatin1], {
      catalogDocuments: false,
    });
    expect(action).toEqual({ kind: 'document', path: 'latin1.txt' });
    const tabId = docTabId('latin1.txt');

    expect(
      reconcileTabWithKnownTargets(tabId, {
        pages: new Set(['alpha', 'gamma']),
        folderPaths: new Set<string>(),
        assetPaths: new Set(['latin1.txt']),
        filePaths: new Set<string>(),
        keepHashDocName: 'alpha',
      }),
    ).toBe(tabId);
  });
});
