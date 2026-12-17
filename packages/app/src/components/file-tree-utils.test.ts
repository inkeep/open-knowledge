import { type DocumentListEntry, DocumentListEntrySchema } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  computeAncestors,
  defaultInitialDir,
  filterVisibleEntries,
  hasConfigPathSegment,
  isHiddenByHiddenFilesToggle,
  toFileEntries,
} from './file-tree-utils';

describe('hasConfigPathSegment', () => {
  test('matches a .openknowledge segment at root and nested depth', () => {
    expect(hasConfigPathSegment('.openknowledge')).toBe(true);
    expect(hasConfigPathSegment('.openknowledge/config.yml')).toBe(true);
    expect(hasConfigPathSegment('notes/.openknowledge/templates/starter')).toBe(true);
  });

  test('matches case variants, mirroring the server reserved-path guard', () => {
    expect(hasConfigPathSegment('.OPEN-KNOWLEDGE')).toBe(true);
    expect(hasConfigPathSegment('notes/.Open-Knowledge/templates')).toBe(true);
  });

  test('keeps the retired .ok name reserved', () => {
    expect(hasConfigPathSegment('notes/.ok/templates')).toBe(true);
  });

  test('does not match lookalike segments or substrings', () => {
    expect(hasConfigPathSegment('notes/.okay/file')).toBe(false);
    expect(hasConfigPathSegment('notes/.openknowledge-old/file')).toBe(false);
    expect(hasConfigPathSegment('book/chapter')).toBe(false);
    expect(hasConfigPathSegment('ok/file')).toBe(false);
  });
});

describe('computeAncestors', () => {
  test('returns empty array for null', () => {
    expect(computeAncestors(null)).toEqual([]);
  });

  test('returns empty array for empty string', () => {
    expect(computeAncestors('')).toEqual([]);
  });

  test('returns empty array for top-level documentPath', () => {
    expect(computeAncestors('README')).toEqual([]);
  });

  test('returns single ancestor for one-level nesting', () => {
    expect(computeAncestors('docs/guide')).toEqual(['docs']);
  });

  test('returns ancestors from shallowest to deepest for multi-level path', () => {
    expect(computeAncestors('a/b/c')).toEqual(['a', 'a/b']);
  });

  test('handles deeply nested paths', () => {
    expect(computeAncestors('a/b/c/d/e')).toEqual(['a', 'a/b', 'a/b/c', 'a/b/c/d']);
  });
});

describe('defaultInitialDir', () => {
  test('returns empty string for null', () => {
    expect(defaultInitialDir(null)).toBe('');
  });

  test('returns empty string for root-level file', () => {
    expect(defaultInitialDir('README')).toBe('');
  });

  test('returns parent directory for nested file', () => {
    expect(defaultInitialDir('docs/guide')).toBe('docs');
  });

  test('returns deepest parent for deeply nested file', () => {
    expect(defaultInitialDir('a/b/c/d')).toBe('a/b/c');
  });

  test('returns empty string for empty string', () => {
    expect(defaultInitialDir('')).toBe('');
  });
});

describe('filterVisibleEntries', () => {
  test('keeps top-level visible document and folder entries', () => {
    const entries = [
      { kind: 'document' as const, documentPath: 'README' },
      { kind: 'folder' as const, path: 'brain' },
    ];
    expect(filterVisibleEntries(entries)).toEqual(entries);
  });

  test('hides top-level dot-prefixed document and folder entries', () => {
    expect(
      filterVisibleEntries([
        { kind: 'document' as const, documentPath: 'README' },
        { kind: 'folder' as const, path: '.claude' },
        { kind: 'folder' as const, path: '.cursor' },
        { kind: 'document' as const, documentPath: '.config' },
      ]),
    ).toEqual([{ kind: 'document', documentPath: 'README' }]);
  });

  test('hides entries nested under a dot-prefixed ancestor at any depth', () => {
    expect(
      filterVisibleEntries([
        { kind: 'document' as const, documentPath: '.claude/agents/foo' },
        { kind: 'document' as const, documentPath: 'brain/.archived/note' },
        { kind: 'document' as const, documentPath: 'brain/visible' },
        { kind: 'folder' as const, path: 'brain/.archived' },
      ]),
    ).toEqual([{ kind: 'document', documentPath: 'brain/visible' }]);
  });

  test('shows disk-only dot entries, the OpenKnowledge folder included, only with hidden files shown', () => {
    const entries = [
      { kind: 'document' as const, documentPath: 'README' },
      { kind: 'folder' as const, path: '.git', localOnly: true as const },
      { kind: 'asset' as const, path: '.git/HEAD', localOnly: true as const },
      { kind: 'folder' as const, path: '.openknowledge', localOnly: true as const },
      { kind: 'asset' as const, path: '.openknowledge/config.yml', localOnly: true as const },
    ];

    expect(filterVisibleEntries(entries, { showHiddenFiles: true })).toEqual(entries);
    expect(filterVisibleEntries(entries, { showHiddenFiles: false })).toEqual([
      { kind: 'document', documentPath: 'README' },
    ]);
  });

  test('hides asset entries when an ancestor segment is dot-prefixed', () => {
    expect(
      filterVisibleEntries([
        { kind: 'asset' as const, path: 'images/logo.png' },
        { kind: 'asset' as const, path: '.attachments/secret.png' },
        { kind: 'asset' as const, path: 'brain/.private/diagram.svg' },
      ]),
    ).toEqual([{ kind: 'asset', path: 'images/logo.png' }]);
  });

  test('hides the non-dotted opencode.json agent config at root and nested', () => {
    expect(
      filterVisibleEntries([
        { kind: 'document' as const, documentPath: 'README' },
        { kind: 'asset' as const, path: 'opencode.json' },
        { kind: 'asset' as const, path: 'tools/opencode.json' },
      ]),
    ).toEqual([{ kind: 'document', documentPath: 'README' }]);
  });

  test('showHiddenFiles=true reveals opencode.json', () => {
    const entries = [
      { kind: 'document' as const, documentPath: 'README' },
      { kind: 'asset' as const, path: 'opencode.json' },
    ];
    expect(filterVisibleEntries(entries, { showHiddenFiles: true })).toEqual(entries);
  });

  test('skill folders and their files list only while hidden files are shown', () => {
    const readme = { kind: 'document' as const, documentPath: 'README' };
    const skillEntries = [
      { kind: 'folder' as const, path: '.agents/skills/consolidate-notes' },
      { kind: 'document' as const, documentPath: '.agents/skills/consolidate-notes/SKILL' },
      { kind: 'folder' as const, path: '.claude/skills/release-notes' },
      { kind: 'document' as const, documentPath: '.claude/skills/release-notes/SKILL' },
      { kind: 'document' as const, documentPath: '.claude/skills/release-notes/references/x' },
      { kind: 'asset' as const, path: '.codex/skills/release-notes/scripts/run.sh' },
    ];
    expect(filterVisibleEntries([readme, ...skillEntries], { showHiddenFiles: true })).toEqual([
      readme,
      ...skillEntries,
    ]);
    expect(filterVisibleEntries([readme, ...skillEntries], { showHiddenFiles: false })).toEqual([
      readme,
    ]);
  });

  test('returns empty array when every entry is hidden', () => {
    expect(
      filterVisibleEntries([
        { kind: 'folder' as const, path: '.claude' },
        { kind: 'document' as const, documentPath: '.claude/agents/foo' },
        { kind: 'folder' as const, path: '.codex' },
        { kind: 'asset' as const, path: 'opencode.json' },
      ]),
    ).toEqual([]);
  });

  test('default (showHiddenFiles unset) preserves today behavior — dot-segments dropped', () => {
    expect(
      filterVisibleEntries([
        { kind: 'document' as const, documentPath: 'README' },
        { kind: 'folder' as const, path: '.claude' },
      ]),
    ).toEqual([{ kind: 'document', documentPath: 'README' }]);
  });

  test('showHiddenFiles=false (explicit) preserves today behavior', () => {
    expect(
      filterVisibleEntries(
        [
          { kind: 'document' as const, documentPath: 'README' },
          { kind: 'folder' as const, path: '.claude' },
        ],
        { showHiddenFiles: false },
      ),
    ).toEqual([{ kind: 'document', documentPath: 'README' }]);
  });

  test('showHiddenFiles=true recovers top-level dot-prefixed entries', () => {
    const entries = [
      { kind: 'document' as const, documentPath: 'README' },
      { kind: 'folder' as const, path: '.claude' },
      { kind: 'document' as const, documentPath: '.config' },
    ];
    expect(filterVisibleEntries(entries, { showHiddenFiles: true })).toEqual(entries);
  });

  test('showHiddenFiles=true recovers entries nested under a dot-prefixed ancestor', () => {
    const entries = [
      { kind: 'document' as const, documentPath: '.claude/agents/foo' },
      { kind: 'document' as const, documentPath: 'brain/.archived/note' },
      { kind: 'document' as const, documentPath: 'brain/visible' },
      { kind: 'folder' as const, path: 'brain/.archived' },
    ];
    expect(filterVisibleEntries(entries, { showHiddenFiles: true })).toEqual(entries);
  });

  test('showHiddenFiles=true recovers asset entries with dot-prefixed ancestor', () => {
    const entries = [
      { kind: 'asset' as const, path: 'images/logo.png' },
      { kind: 'asset' as const, path: '.attachments/secret.png' },
      { kind: 'asset' as const, path: 'brain/.private/diagram.svg' },
    ];
    expect(filterVisibleEntries(entries, { showHiddenFiles: true })).toEqual(entries);
  });

  test('showHiddenFiles=true still rejects empty-ref entries', () => {
    expect(
      filterVisibleEntries(
        [
          { kind: 'document' as const, documentPath: '' },
          { kind: 'folder' as const, path: '' },
          { kind: 'document' as const, documentPath: 'README' },
        ],
        { showHiddenFiles: true },
      ),
    ).toEqual([{ kind: 'document', documentPath: 'README' }]);
  });

  test('showHiddenFiles toggle is idempotent — applying twice equals applying once', () => {
    const entries = [
      { kind: 'document' as const, documentPath: 'README' },
      { kind: 'folder' as const, path: '.claude' },
      { kind: 'document' as const, documentPath: 'brain/.archived/note' },
    ];
    const onceTrue = filterVisibleEntries(entries, { showHiddenFiles: true });
    expect(filterVisibleEntries(onceTrue, { showHiddenFiles: true })).toEqual(onceTrue);
    const onceFalse = filterVisibleEntries(entries, { showHiddenFiles: false });
    expect(filterVisibleEntries(onceFalse, { showHiddenFiles: false })).toEqual(onceFalse);
  });

  test('showHiddenFiles=true → false transition produces today behavior (no leak)', () => {
    const entries = [
      { kind: 'document' as const, documentPath: 'README' },
      { kind: 'folder' as const, path: '.claude' },
    ];
    const expanded = filterVisibleEntries(entries, { showHiddenFiles: true });
    expect(expanded).toEqual(entries);
    const reduced = filterVisibleEntries(expanded, { showHiddenFiles: false });
    expect(reduced).toEqual([{ kind: 'document', documentPath: 'README' }]);
  });
});

describe('filterVisibleEntries — hidden files and configuration folders', () => {
  const shows = (
    entry: { documentPath?: string; path?: string },
    showHiddenFiles = false,
  ): boolean => filterVisibleEntries([entry], { showHiddenFiles }).length === 1;

  const visibleDoc = { kind: 'document' as const, documentPath: 'notes/todo', docExt: '.md' };
  const visibleAsset = { kind: 'asset' as const, path: 'src/main.rs' };
  const visibleWireFile = { kind: 'file' as const, path: 'LICENSE' };
  const dotDoc = { kind: 'document' as const, documentPath: '.scratch/note', docExt: '.md' };
  const dotAsset = { kind: 'asset' as const, path: '.scratch/data.csv' };
  const visibleFolder = { kind: 'folder' as const, path: 'guides' };
  const dotFolder = { kind: 'folder' as const, path: '.scratch' };

  test('visible entries of every kind show whatever hidden files says', () => {
    for (const entry of [visibleDoc, visibleAsset, visibleWireFile, visibleFolder]) {
      expect(shows(entry)).toBe(true);
      expect(shows(entry, true)).toBe(true);
    }
  });

  test('only the leading dot makes a newly named page hidden', () => {
    for (const documentPath of ['planning .md', 'planning.md', 'notes..v2.md', '.private.md']) {
      expect(shows({ documentPath })).toBe(documentPath !== '.private.md');
      expect(shows({ documentPath }, true)).toBe(true);
    }
  });

  test('dot-path entries follow hidden files', () => {
    for (const entry of [dotDoc, dotAsset, dotFolder]) {
      expect(shows(entry)).toBe(false);
      expect(shows(entry, true)).toBe(true);
    }
  });

  test('configuration folders and everything under them never show, even with hidden files on', () => {
    for (const entry of [
      { kind: 'folder' as const, path: '.openknowledge' },
      { kind: 'document' as const, documentPath: '.openknowledge/templates/meeting-notes' },
      { kind: 'asset' as const, path: '.openknowledge/config.yml' },
      { kind: 'document' as const, documentPath: 'docs/.openknowledge/templates/spec' },
      { kind: 'document' as const, documentPath: '.scratch/.openknowledge/wip' },
      { kind: 'folder' as const, path: '.ok' },
      { kind: 'document' as const, documentPath: 'docs/.ok/templates/spec' },
      { kind: 'folder' as const, path: '.OPEN-KNOWLEDGE' },
      { kind: 'asset' as const, path: 'docs/.OK/config.yml' },
    ]) {
      expect({ entry, defaults: shows(entry), hiddenFiles: shows(entry, true) }).toEqual({
        entry,
        defaults: false,
        hiddenFiles: false,
      });
    }
  });

  test('empty refs stay rejected with hidden files on', () => {
    expect(shows({ kind: 'document' as const, documentPath: '' }, true)).toBe(false);
  });

  test('defaults keep exactly the visible entries', () => {
    const entries = [
      visibleDoc,
      visibleAsset,
      visibleWireFile,
      visibleFolder,
      dotDoc,
      dotFolder,
      { kind: 'asset' as const, path: 'opencode.json' },
      { kind: 'document' as const, documentPath: '.openknowledge/templates/meeting-notes' },
      { kind: 'document' as const, documentPath: '' },
    ];
    expect(filterVisibleEntries(entries)).toEqual([
      visibleDoc,
      visibleAsset,
      visibleWireFile,
      visibleFolder,
    ]);
  });
});

describe('isHiddenByHiddenFilesToggle', () => {
  test('a dot-path entry is hidden by the toggle until hidden files is on', () => {
    for (const entry of [
      { kind: 'document' as const, documentPath: '.scratch/note' },
      { kind: 'asset' as const, path: '.scratch/data.csv' },
    ]) {
      expect(isHiddenByHiddenFilesToggle(entry, false)).toBe(true);
      expect(isHiddenByHiddenFilesToggle(entry, true)).toBe(false);
    }
  });

  test('entries the toggle cannot reveal are never attributed to it', () => {
    for (const entry of [
      { kind: 'document' as const, documentPath: '.openknowledge/skills/writer/SKILL' },
      { kind: 'asset' as const, path: 'docs/.openknowledge/config.yml' },
      { kind: 'document' as const, documentPath: '__skill__/global/writer' },
      { kind: 'document' as const, documentPath: '__template__/.private/meeting-notes' },
      { kind: 'document' as const, documentPath: '' },
    ]) {
      expect(isHiddenByHiddenFilesToggle(entry, false)).toBe(false);
    }
  });

  test('agrees with filterVisibleEntries for entries the toggle governs', () => {
    for (const entry of [
      { kind: 'document' as const, documentPath: 'notes/todo' },
      { kind: 'document' as const, documentPath: '.scratch/note' },
      { kind: 'asset' as const, path: 'data.csv' },
      { kind: 'asset' as const, path: '.scratch/data.csv' },
      { kind: 'file' as const, path: 'LICENSE' },
      { kind: 'folder' as const, path: 'guides' },
      { kind: 'folder' as const, path: '.scratch' },
      { kind: 'asset' as const, path: 'opencode.json' },
      { kind: 'folder' as const, path: '.agents/skills/consolidate-notes' },
      { kind: 'document' as const, documentPath: '.agents/skills/consolidate-notes/SKILL' },
      { kind: 'document' as const, documentPath: '.claude/skills/ai-sdk/references/gateway' },
      { kind: 'asset' as const, path: '.codex/skills/ai-sdk/scripts/run.sh' },
    ]) {
      for (const showHiddenFiles of [false, true]) {
        expect(isHiddenByHiddenFilesToggle(entry, showHiddenFiles)).toBe(
          filterVisibleEntries([entry], { showHiddenFiles }).length === 0,
        );
      }
    }
  });
});

describe('toFileEntries', () => {
  const modified = '2026-06-12T00:00:00.000Z';

  test('maps schema-parsed wire entries to per-kind FileEntry shapes', () => {
    const wire = [
      {
        kind: 'document',
        documentPath: 'brain/note',
        path: 'brain/note.mdx',
        docExt: '.mdx',
        size: 7,
        modified,
        isSymlink: true,
        targetPath: 'brain/canonical.mdx',
      },
      {
        kind: 'asset',
        path: 'images/logo.png',
        assetExt: '.png',
        referencedBy: ['brain/note'],
        size: 9,
        modified,
      },
      { kind: 'folder', path: 'team', size: 0, modified, hasChildren: true },
    ].map((entry) => DocumentListEntrySchema.parse(entry));

    expect(toFileEntries(wire)).toEqual([
      {
        kind: 'document',
        documentPath: 'brain/note',
        docExt: '.mdx',
        size: 7,
        modified,
        isSymlink: true,
        targetPath: 'brain/canonical.mdx',
      },
      {
        kind: 'asset',
        path: 'images/logo.png',
        assetExt: '.png',
        mediaKind: null,
        size: 9,
        modified,
        referencedBy: ['brain/note'],
      },
      {
        kind: 'folder',
        path: 'team',
        size: 0,
        modified,
        hasChildren: true,
        isSymlink: false,
        targetPath: null,
      },
    ]);
  });

  test('carries isSymlink + targetPath through for a symlinked folder', () => {
    const wire = [
      DocumentListEntrySchema.parse({
        kind: 'folder',
        path: 'alias-A',
        size: 0,
        modified,
        hasChildren: true,
        isSymlink: true,
        targetPath: 'canonical-folder',
      }),
    ];
    expect(toFileEntries(wire)).toEqual([
      {
        kind: 'folder',
        path: 'alias-A',
        size: 0,
        modified,
        hasChildren: true,
        isSymlink: true,
        targetPath: 'canonical-folder',
      },
    ]);
  });

  test('carries a populated asset mediaKind through unchanged', () => {
    const wire = [
      DocumentListEntrySchema.parse({
        kind: 'asset',
        path: 'images/demo.mp4',
        assetExt: '.mp4',
        mediaKind: 'video',
        referencedBy: [],
        size: 3,
        modified,
      }),
    ];
    expect(toFileEntries(wire)).toEqual([
      {
        kind: 'asset',
        path: 'images/demo.mp4',
        assetExt: '.mp4',
        mediaKind: 'video',
        size: 3,
        modified,
        referencedBy: [],
      },
    ]);
  });

  test('carries the listing upload state onto uploading and unfinished assets only', () => {
    const wire = [
      {
        kind: 'asset',
        path: 'clips/demo.mp4',
        assetExt: '.mp4',
        referencedBy: [],
        state: 'uploading',
        modified,
      },
      {
        kind: 'asset',
        path: 'docs/spec.pdf',
        assetExt: '.pdf',
        referencedBy: ['notes/spec'],
        state: 'incomplete',
        modified,
      },
      {
        kind: 'asset',
        path: 'images/logo.png',
        assetExt: '.png',
        referencedBy: [],
        size: 9,
        modified,
      },
    ].map((entry) => DocumentListEntrySchema.parse(entry));

    expect(toFileEntries(wire)).toEqual([
      {
        kind: 'asset',
        path: 'clips/demo.mp4',
        assetExt: '.mp4',
        mediaKind: null,
        size: 0,
        modified,
        referencedBy: [],
        uploadState: 'uploading',
      },
      {
        kind: 'asset',
        path: 'docs/spec.pdf',
        assetExt: '.pdf',
        mediaKind: null,
        size: 0,
        modified,
        referencedBy: ['notes/spec'],
        uploadState: 'incomplete',
      },
      {
        kind: 'asset',
        path: 'images/logo.png',
        assetExt: '.png',
        mediaKind: null,
        size: 9,
        modified,
        referencedBy: [],
      },
    ]);
    expect(toFileEntries(wire)[2]).not.toHaveProperty('uploadState');
  });

  test('lists an entry of a kind it does not know as a plain file, drops a preview type it does not know, and shows an upload state it does not know as uploading', () => {
    const wire = [
      { kind: 'mount', path: 'shared/drive.bin', size: 4, modified },
      {
        kind: 'asset',
        path: 'models/cube.glb',
        assetExt: '.glb',
        mediaKind: 'model',
        referencedBy: [],
        state: 'scanning',
        modified,
      },
    ].map((entry) => DocumentListEntrySchema.parse(entry));

    expect(toFileEntries(wire)).toEqual([
      {
        kind: 'asset',
        path: 'shared/drive.bin',
        assetExt: 'bin',
        mediaKind: null,
        size: 4,
        modified,
        referencedBy: [],
      },
      {
        kind: 'asset',
        path: 'models/cube.glb',
        assetExt: '.glb',
        mediaKind: null,
        size: 0,
        modified,
        referencedBy: [],
        uploadState: 'uploading',
      },
    ]);
  });

  test('skips entries the static type admits but the wire refine forbids', () => {
    const malformed: DocumentListEntry[] = [
      {
        kind: 'document',
        docExt: '.md',
        size: 1,
        modified,
        isSymlink: false,
        targetPath: null,
      },
      {
        kind: 'asset',
        path: 'images/orphan.png',
        docExt: '.md',
        size: 1,
        modified,
        isSymlink: false,
        targetPath: null,
      },
      {
        kind: 'folder',
        docExt: '.md',
        size: 0,
        modified,
        isSymlink: false,
        targetPath: null,
      },
    ];
    expect(toFileEntries(malformed)).toEqual([]);
  });
});
