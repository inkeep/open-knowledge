import { describe, expect, test } from 'vitest';
import {
  ASSET_EXTENSIONS,
  AUDIO_EXTENSIONS,
  CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS,
  CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES,
  CLOUD_IMPORT_UPLOAD_SLOTS,
  CLOUD_INTAKE_MAX_ASSET_BYTES,
  CLOUD_UPLOAD_SINGLE_PART_MAX_BYTES,
  CLOUD_UPLOAD_SLOT_HOLD_SECONDS,
  cloudImportUploadHoldSeconds,
  cloudUploadHoldSeconds,
  EXCALIDRAW_FILE_EXTENSIONS,
  FILE_ATTACHMENT_EXTENSIONS,
  hasTextDocumentExtension,
  IMAGE_EXTENSIONS,
  INLINE_RENDERABLE_EXTENSIONS,
  isExcalidrawDocFile,
  isMarkdownDocFile,
  isMermaidDocFile,
  isTextDocumentName,
  LINKABLE_ASSET_EXTENSIONS,
  MERMAID_FILE_EXTENSIONS,
  mediaKindForSidebarAssetExtension,
  TEXT_VIEWER_FALLBACK_EXTENSIONS,
  textFileYieldsToPageSibling,
  textSiblingOfPage,
  VIDEO_EXTENSIONS,
  WIKI_EMBED_EXTENSIONS,
} from './upload.ts';

describe('cloud upload intake and slot holds', () => {
  test('import and local-project intake accept at most 20 MiB', () => {
    expect(CLOUD_INTAKE_MAX_ASSET_BYTES).toBe(20 * 1024 * 1024);
  });

  test('the default slot hold is 168 s, one 20 MiB single-part body at 1 Mbit/s', () => {
    expect(CLOUD_UPLOAD_SINGLE_PART_MAX_BYTES).toBe(20 * 1024 * 1024);
    expect(CLOUD_UPLOAD_SLOT_HOLD_SECONDS).toBe(168);
  });

  test('a hold lasts the body’s seconds at 1 Mbit/s, rounded up, never under one second', () => {
    expect(cloudUploadHoldSeconds(0)).toBe(1);
    expect(cloudUploadHoldSeconds(125_000)).toBe(1);
    expect(cloudUploadHoldSeconds(125_001)).toBe(2);
    expect(cloudUploadHoldSeconds(8 * 1024 * 1024)).toBe(68);
    expect(cloudUploadHoldSeconds(5 * 1024 * 1024 * 1024)).toBe(42_950);
  });

  test('a moving brain leaves one import slot spare, and its shared uploads finish within a quarter of their hold at 1 Mbit/s', () => {
    expect(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS).toBeLessThan(CLOUD_IMPORT_UPLOAD_SLOTS);
    expect(
      cloudUploadHoldSeconds(
        CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS * CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES,
      ) * 4,
    ).toBeLessThanOrEqual(cloudImportUploadHoldSeconds(CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES));
  });

  test('an import upload holds its slot four times as long as its body takes at 1 Mbit/s shared by every import slot, between 15 s and the default hold', () => {
    expect(cloudImportUploadHoldSeconds(0)).toBe(15);
    expect(cloudImportUploadHoldSeconds(20_000)).toBe(15);
    expect(cloudImportUploadHoldSeconds(200_000)).toBe(28);
    expect(cloudImportUploadHoldSeconds(1024 * 1024)).toBe(136);
    expect(cloudImportUploadHoldSeconds(CLOUD_INTAKE_MAX_ASSET_BYTES)).toBe(
      CLOUD_UPLOAD_SLOT_HOLD_SECONDS,
    );
  });
});

describe('upload extension sets', () => {
  test('VIDEO_EXTENSIONS contains expected browser-renderable containers', () => {
    expect(VIDEO_EXTENSIONS.has('mp4')).toBe(true);
    expect(VIDEO_EXTENSIONS.has('webm')).toBe(true);
    expect(VIDEO_EXTENSIONS.has('mov')).toBe(true);
    expect(VIDEO_EXTENSIONS.has('m4v')).toBe(true);
    expect(VIDEO_EXTENSIONS.has('mkv')).toBe(true);
  });

  test('AUDIO_EXTENSIONS contains expected browser-renderable codecs', () => {
    expect(AUDIO_EXTENSIONS.has('mp3')).toBe(true);
    expect(AUDIO_EXTENSIONS.has('wav')).toBe(true);
    expect(AUDIO_EXTENSIONS.has('ogg')).toBe(true);
    expect(AUDIO_EXTENSIONS.has('m4a')).toBe(true);
    expect(AUDIO_EXTENSIONS.has('flac')).toBe(true);
    expect(AUDIO_EXTENSIONS.has('aac')).toBe(true);
    expect(AUDIO_EXTENSIONS.has('opus')).toBe(true);
  });

  test('VIDEO_EXTENSIONS and AUDIO_EXTENSIONS are disjoint from IMAGE_EXTENSIONS', () => {
    for (const ext of VIDEO_EXTENSIONS) {
      expect(IMAGE_EXTENSIONS.has(ext)).toBe(false);
    }
    for (const ext of AUDIO_EXTENSIONS) {
      expect(IMAGE_EXTENSIONS.has(ext)).toBe(false);
    }
  });

  test('VIDEO_EXTENSIONS and AUDIO_EXTENSIONS are disjoint from each other', () => {
    for (const ext of VIDEO_EXTENSIONS) {
      expect(AUDIO_EXTENSIONS.has(ext)).toBe(false);
    }
  });

  test('IMAGE ∪ VIDEO ∪ AUDIO ∪ FILE_ATTACHMENT === WIKI_EMBED_EXTENSIONS (set equality)', () => {
    const union = new Set<string>([
      ...IMAGE_EXTENSIONS,
      ...VIDEO_EXTENSIONS,
      ...AUDIO_EXTENSIONS,
      ...FILE_ATTACHMENT_EXTENSIONS,
    ]);

    for (const ext of union) {
      expect(WIKI_EMBED_EXTENSIONS.has(ext)).toBe(true);
    }

    for (const ext of WIKI_EMBED_EXTENSIONS) {
      expect(union.has(ext)).toBe(true);
    }

    expect(union.size).toBe(WIKI_EMBED_EXTENSIONS.size);
  });

  test('FILE_ATTACHMENT_EXTENSIONS is disjoint from IMAGE / VIDEO / AUDIO', () => {
    for (const ext of FILE_ATTACHMENT_EXTENSIONS) {
      expect(IMAGE_EXTENSIONS.has(ext)).toBe(false);
      expect(VIDEO_EXTENSIONS.has(ext)).toBe(false);
      expect(AUDIO_EXTENSIONS.has(ext)).toBe(false);
    }
  });

  test('WIKI_EMBED_EXTENSIONS ⊆ ASSET_EXTENSIONS (embeddable ⇒ servable + resolvable)', () => {
    for (const ext of WIKI_EMBED_EXTENSIONS) {
      expect(ASSET_EXTENSIONS.has(ext)).toBe(true);
    }
  });

  test('ASSET_EXTENSIONS admits user-linked non-embed types (html/htm/gpx)', () => {
    expect(ASSET_EXTENSIONS.has('html')).toBe(true);
    expect(ASSET_EXTENSIONS.has('htm')).toBe(true);
    expect(ASSET_EXTENSIONS.has('gpx')).toBe(true);
  });
});

describe('mediaKindForSidebarAssetExtension', () => {
  test.each([
    ['png', 'image'],
    ['jpg', 'image'],
    ['jpeg', 'image'],
    ['gif', 'image'],
    ['webp', 'image'],
    ['avif', 'image'],
    ['svg', 'image'],
    ['mp4', 'video'],
    ['webm', 'video'],
    ['mov', 'video'],
    ['m4v', 'video'],
    ['mp3', 'audio'],
    ['wav', 'audio'],
    ['ogg', 'audio'],
    ['m4a', 'audio'],
    ['flac', 'audio'],
    ['aac', 'audio'],
    ['opus', 'audio'],
    ['pdf', 'pdf'],
  ] as const)('classifies %s → %s', (ext, expected) => {
    expect(mediaKindForSidebarAssetExtension(ext)).toBe(expected);
  });

  test.each([
    ['json', 'text'],
    ['toml', 'text'],
    ['lock', 'text'],
  ] as const)('classifies %s → %s (text-data formats)', (ext, expected) => {
    expect(mediaKindForSidebarAssetExtension(ext)).toBe(expected);
  });

  test.each([
    ['base', 'text'],
    ['canvas', 'text'],
  ] as const)('classifies %s → %s (text-viewer fallback set)', (ext, expected) => {
    expect(mediaKindForSidebarAssetExtension(ext)).toBe(expected);
  });

  test.each([
    ['mmd', 'mermaid'],
    ['mermaid', 'mermaid'],
  ] as const)('classifies %s → %s (mermaid diagram files)', (ext, expected) => {
    expect(mediaKindForSidebarAssetExtension(ext)).toBe(expected);
  });

  test('normalizes mermaid extension casing and leading dot', () => {
    expect(mediaKindForSidebarAssetExtension('.MMD')).toBe('mermaid');
    expect(mediaKindForSidebarAssetExtension('.MERMAID')).toBe('mermaid');
  });

  test('mmd and mermaid are absent from ASSET_EXTENSIONS and INLINE_RENDERABLE_EXTENSIONS', () => {
    for (const ext of MERMAID_FILE_EXTENSIONS) {
      expect(ASSET_EXTENSIONS.has(ext)).toBe(false);
      expect(INLINE_RENDERABLE_EXTENSIONS.has(ext)).toBe(false);
      expect(LINKABLE_ASSET_EXTENSIONS.has(ext)).toBe(true);
    }
  });

  test('base and canvas are absent from ASSET_EXTENSIONS and INLINE_RENDERABLE_EXTENSIONS', () => {
    expect(ASSET_EXTENSIONS.has('base')).toBe(false);
    expect(ASSET_EXTENSIONS.has('canvas')).toBe(false);
    expect(INLINE_RENDERABLE_EXTENSIONS.has('base')).toBe(false);
    expect(INLINE_RENDERABLE_EXTENSIONS.has('canvas')).toBe(false);
  });

  test('TEXT_VIEWER_FALLBACK_EXTENSIONS contains exactly base and canvas', () => {
    expect(TEXT_VIEWER_FALLBACK_EXTENSIONS.has('base')).toBe(true);
    expect(TEXT_VIEWER_FALLBACK_EXTENSIONS.has('canvas')).toBe(true);
    expect(TEXT_VIEWER_FALLBACK_EXTENSIONS.size).toBe(2);
  });

  describe('LINKABLE_ASSET_EXTENSIONS', () => {
    test('is a strict superset of ASSET_EXTENSIONS', () => {
      for (const ext of ASSET_EXTENSIONS) {
        expect(LINKABLE_ASSET_EXTENSIONS.has(ext)).toBe(true);
      }
      expect(LINKABLE_ASSET_EXTENSIONS.size).toBeGreaterThan(ASSET_EXTENSIONS.size);
    });

    test('contains base and canvas (text-viewer-fallback members)', () => {
      expect(LINKABLE_ASSET_EXTENSIONS.has('base')).toBe(true);
      expect(LINKABLE_ASSET_EXTENSIONS.has('canvas')).toBe(true);
    });

    test('size equals ASSET_EXTENSIONS + TEXT_VIEWER_FALLBACK_EXTENSIONS + MERMAID_FILE_EXTENSIONS + EXCALIDRAW_FILE_EXTENSIONS', () => {
      expect(LINKABLE_ASSET_EXTENSIONS.size).toBe(
        ASSET_EXTENSIONS.size +
          TEXT_VIEWER_FALLBACK_EXTENSIONS.size +
          MERMAID_FILE_EXTENSIONS.size +
          EXCALIDRAW_FILE_EXTENSIONS.size,
      );
    });

    test('contains mmd and mermaid (mermaid-file members)', () => {
      expect(LINKABLE_ASSET_EXTENSIONS.has('mmd')).toBe(true);
      expect(LINKABLE_ASSET_EXTENSIONS.has('mermaid')).toBe(true);
    });

    test('contains excalidraw (excalidraw-file member)', () => {
      expect(LINKABLE_ASSET_EXTENSIONS.has('excalidraw')).toBe(true);
    });
  });

  describe('EXCALIDRAW_FILE_EXTENSIONS', () => {
    test('scoped to `.excalidraw` only — `.canvas` stays with the text-viewer fallback set', () => {
      expect(EXCALIDRAW_FILE_EXTENSIONS.has('excalidraw')).toBe(true);
      expect(EXCALIDRAW_FILE_EXTENSIONS.has('canvas')).toBe(false);
      expect(TEXT_VIEWER_FALLBACK_EXTENSIONS.has('canvas')).toBe(true);
    });

    test('mediaKindForSidebarAssetExtension routes `.excalidraw` to "excalidraw"', () => {
      expect(mediaKindForSidebarAssetExtension('.excalidraw')).toBe('excalidraw');
      expect(mediaKindForSidebarAssetExtension('excalidraw')).toBe('excalidraw');
      expect(mediaKindForSidebarAssetExtension('.EXCALIDRAW')).toBe('excalidraw');
      expect(mediaKindForSidebarAssetExtension('.canvas')).toBe('text');
    });

    test('isExcalidrawDocFile matches by trailing extension', () => {
      expect(isExcalidrawDocFile('assets/board.excalidraw')).toBe(true);
      expect(isExcalidrawDocFile('board.EXCALIDRAW')).toBe(true);
      expect(isExcalidrawDocFile('board.canvas')).toBe(false);
      expect(isExcalidrawDocFile('board.mmd')).toBe(false);
      expect(isExcalidrawDocFile('board')).toBe(false);
    });

    test('excalidraw is absent from ASSET_EXTENSIONS and INLINE_RENDERABLE_EXTENSIONS (XSS boundary)', () => {
      for (const ext of EXCALIDRAW_FILE_EXTENSIONS) {
        expect(ASSET_EXTENSIONS.has(ext)).toBe(false);
        expect(INLINE_RENDERABLE_EXTENSIONS.has(ext)).toBe(false);
        expect(LINKABLE_ASSET_EXTENSIONS.has(ext)).toBe(true);
      }
    });
  });

  test('lock files dispatch to TextViewer regardless of stem prefix', () => {
    expect(mediaKindForSidebarAssetExtension('lock')).toBe('text');
    expect(mediaKindForSidebarAssetExtension('.lock')).toBe('text');
    expect(mediaKindForSidebarAssetExtension('LOCK')).toBe('text');
  });

  test.each(['csv', 'docx', 'zip', 'mkv', 'tiff'])(
    'returns null for non-sidebar-renderable extension %s',
    (ext) => {
      expect(mediaKindForSidebarAssetExtension(ext)).toBeNull();
    },
  );

  test('normalizes leading dot + case', () => {
    expect(mediaKindForSidebarAssetExtension('.MP3')).toBe('audio');
    expect(mediaKindForSidebarAssetExtension('.PDF')).toBe('pdf');
    expect(mediaKindForSidebarAssetExtension('.PnG')).toBe('image');
    expect(mediaKindForSidebarAssetExtension('PDF')).toBe('pdf');
  });
});

describe('isMermaidDocFile', () => {
  test('true for .mmd / .mermaid paths (any casing)', () => {
    expect(isMermaidDocFile('assets/flow.mmd')).toBe(true);
    expect(isMermaidDocFile('diagram.mermaid')).toBe(true);
    expect(isMermaidDocFile('deep/nested/chart.MMD')).toBe(true);
  });

  test('false for markdown + other extensions + extension-less names', () => {
    expect(isMermaidDocFile('notes/todo.md')).toBe(false);
    expect(isMermaidDocFile('docs/guide.mdx')).toBe(false);
    expect(isMermaidDocFile('assets/photo.png')).toBe(false);
    expect(isMermaidDocFile('reports/index')).toBe(false);
    expect(isMermaidDocFile('README')).toBe(false);
  });

  test('matches only the final extension segment', () => {
    expect(isMermaidDocFile('mmd-notes/plan')).toBe(false);
    expect(isMermaidDocFile('flow.mmd.md')).toBe(false);
  });
});

describe('isMarkdownDocFile', () => {
  test('true for extension-less documentPaths and markdown extensions (any casing)', () => {
    expect(isMarkdownDocFile('notes/today')).toBe(true);
    expect(isMarkdownDocFile('a.md')).toBe(true);
    expect(isMarkdownDocFile('a.mdx')).toBe(true);
    expect(isMarkdownDocFile('A.MD')).toBe(true);
  });

  test('false for the sibling doc classes (boards, diagrams, text docs)', () => {
    expect(isMarkdownDocFile('board.excalidraw')).toBe(false);
    expect(isMarkdownDocFile('flow.mmd')).toBe(false);
    expect(isMarkdownDocFile('notes.txt')).toBe(false);
  });

  test('allowlisted extensionless text names are not markdown', () => {
    for (const path of ['.gitignore', 'Makefile', 'docker/Dockerfile', 'LICENSE', 'README']) {
      expect(isMarkdownDocFile(path), path).toBe(false);
    }
  });

  test('unlisted extensionless names and dotfiles stay markdown', () => {
    expect(isMarkdownDocFile('.prettierrc.json.bak')).toBe(true);
    expect(isMarkdownDocFile('notes/README-old')).toBe(true);
    expect(isMarkdownDocFile('.hidden')).toBe(true);
  });

  test('dotted stems without a recognized doc-class extension are markdown', () => {
    expect(isMarkdownDocFile('release-v1.2')).toBe(true);
    expect(isMarkdownDocFile('spec.draft')).toBe(true);
  });

  test('classifies by basename, not by dots in directory segments', () => {
    expect(isMarkdownDocFile('a.md/util.ts')).toBe(false);
    expect(isMarkdownDocFile('flow.mmd.md')).toBe(true);
  });
});

describe('isTextDocumentName', () => {
  test('names a text document by extension, diagram kind or the extensionless allowlist', () => {
    for (const path of [
      'src/app.ts',
      'config.yaml',
      'flow.mmd',
      'board.excalidraw',
      'Makefile',
      'Dockerfile',
      'LICENSE',
      'README',
      '.gitignore',
    ]) {
      expect(isTextDocumentName(path), path).toBe(true);
    }
  });

  test('leaves pages, SVG, secrets and unlisted bare names out', () => {
    for (const path of ['README.md', 'notes.mdx', 'arch.svg', '.env', '.npmrc', 'notes']) {
      expect(isTextDocumentName(path), path).toBe(false);
    }
  });
});

describe('hasTextDocumentExtension', () => {
  test('a name ending in a known text, Mermaid or Excalidraw extension has one, in any case', () => {
    for (const path of [
      'test.py',
      'src/app.ts',
      'config.yaml',
      'notes/data.JSON',
      'flow.mmd',
      'diagrams/board.excalidraw',
      'Release v1.2/run.sh',
    ]) {
      expect(hasTextDocumentExtension(path), path).toBe(true);
    }
  });

  test('dotted titles, bare text names, pages, SVG and other files have none', () => {
    for (const path of [
      'Release v1.2',
      'v2.final',
      'Meeting 10.22 notes',
      'Dr. Smith',
      'notes',
      'Makefile',
      'README',
      '.gitignore',
      '.mmd',
      'notes.md',
      'guide.mdx',
      'arch.svg',
      'photo.png',
      'src.py/notes',
    ]) {
      expect(hasTextDocumentExtension(path), path).toBe(false);
    }
  });
});

describe('a text file beside a page with its name', () => {
  const pagesOn =
    (...pages: string[]) =>
    (path: string) =>
      pages.includes(path);

  test('a text file stays a file when its .md or .mdx page sibling exists', () => {
    expect(textFileYieldsToPageSibling('README', pagesOn('README.md'))).toBe(true);
    expect(textFileYieldsToPageSibling('docs/LICENSE', pagesOn('docs/LICENSE.mdx'))).toBe(true);
    expect(textFileYieldsToPageSibling('test.py', pagesOn('test.py.md'))).toBe(true);
    expect(textFileYieldsToPageSibling('flow.mmd', pagesOn('flow.mmd.md'))).toBe(true);
  });

  test('a text file with no page sibling, or only a page in another folder, keeps its route', () => {
    expect(textFileYieldsToPageSibling('README', pagesOn())).toBe(false);
    expect(
      textFileYieldsToPageSibling('README', pagesOn('docs/README.md', 'README.markdown')),
    ).toBe(false);
    expect(textFileYieldsToPageSibling('test.py', pagesOn('test.md'))).toBe(false);
  });

  test('pages, SVG and names that are not text never yield to a sibling', () => {
    expect(textFileYieldsToPageSibling('notes.md', pagesOn('notes.md.md'))).toBe(false);
    expect(textFileYieldsToPageSibling('arch.svg', pagesOn('arch.svg.md'))).toBe(false);
    expect(textFileYieldsToPageSibling('photo.png', pagesOn('photo.png.md'))).toBe(false);
    expect(textFileYieldsToPageSibling('.env', pagesOn('.env.md'))).toBe(false);
  });

  test('a page names the text file it displaces', () => {
    expect(textSiblingOfPage('README.md')).toBe('README');
    expect(textSiblingOfPage('docs/LICENSE.mdx')).toBe('docs/LICENSE');
    expect(textSiblingOfPage('test.py.md')).toBe('test.py');
    expect(textSiblingOfPage('board.excalidraw.md')).toBe('board.excalidraw');
    expect(textSiblingOfPage('README.MD')).toBe('README');
    expect(textSiblingOfPage('test.py.MdX')).toBe('test.py');
  });

  test('a page whose stem is not a text name, or a non-page, displaces nothing', () => {
    expect(textSiblingOfPage('notes.md')).toBeUndefined();
    expect(textSiblingOfPage('arch.svg.md')).toBeUndefined();
    expect(textSiblingOfPage('.env.md')).toBeUndefined();
    expect(textSiblingOfPage('README')).toBeUndefined();
    expect(textSiblingOfPage('test.py')).toBeUndefined();
  });
});
