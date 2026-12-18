import { isEditableTextDocFile } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { hashFromSkillPreview, skillPreviewFromHash } from '@/lib/doc-hash';
import { documentIndexOf } from './document-index';
import { NO_RECORDED_TAB_IDS } from './editor-panes';
import {
  addPinnedTab,
  applyDragPinMutation,
  assetTabId,
  createEditorTabSessionState,
  docTabId,
  documentPathForTabId,
  filterClosableTabIds,
  findLocalSkillPreviewTabId,
  folderTabId,
  getDocumentTabExtensionDisambiguations,
  getDocumentTabFolderHints,
  listedDocumentForFilePath,
  nextActiveTabAfterClose,
  nextActiveTabAfterCloseMany,
  normalizeOpenTabs,
  normalizePinnedTabIds,
  parseEditorTabId,
  parseEditorTabSessionState,
  readEditorTabSession,
  reconcileTabWithKnownTargets,
  reconcileVisibleTabOrder,
  remapOpenTabs,
  remapVisibleTabsForRename,
  removeOpenTab,
  removePinnedTab,
  shouldPersistTabSession,
  showsSkillChrome,
  skillFileTabId,
  skillPreviewTabId,
  storedFilePreviewForAddress,
  tabIdForNavigationTarget,
  tabParts,
} from './editor-tabs';

function reconcileEachTab(
  tabs: readonly string[],
  targets: Parameters<typeof reconcileTabWithKnownTargets>[1],
): string[] {
  return tabs.flatMap((tabId) => reconcileTabWithKnownTargets(tabId, targets) ?? []);
}

function persistedWorkspace(
  openTabs: string[],
  pinnedTabIds: string[],
  activeTabId: string | null,
) {
  return {
    panes: [
      {
        id: 'pane-main',
        openTabs,
        pinnedTabIds,
        activeTabId,
        size: 100,
      },
    ],
    focusedPaneId: 'pane-main',
  };
}

function editorWorkspace(openTabs: string[], pinnedTabIds: string[], activeTabId: string | null) {
  return {
    panes: [
      {
        ...persistedWorkspace(openTabs, pinnedTabIds, activeTabId).panes[0],
        previewTabId: null,
        newTabIds: [],
        activeNewTabId: null,
        activeTarget: null,
      },
    ],
    focusedPaneId: 'pane-main',
  };
}

describe('editor tab state', () => {
  test('normalizes persisted tabs by filtering invalid and duplicate entries', () => {
    expect(normalizeOpenTabs(['a', '', 'a', 'b', 42, 'c'], 3)).toEqual(['a', 'b', 'c']);
  });

  test('normalizes folder tabs alongside document tabs', () => {
    const folder = folderTabId('docs/guides');
    expect(normalizeOpenTabs(['a', folder, folder, 42, 'b'], 10)).toEqual(['a', folder, 'b']);
  });

  test('keeps the content root folder through persisted tab normalization', () => {
    const root = folderTabId('');
    expect(normalizeOpenTabs(['a', root, root], 10)).toEqual(['a', root]);
    expect(parseEditorTabId(root)).toEqual({ kind: 'folder', folderPath: '' });
  });

  test('normalizes asset tabs alongside document tabs', () => {
    const asset = assetTabId('docs/photo.png');
    expect(normalizeOpenTabs(['a', asset, asset, 42, 'b'], 10)).toEqual(['a', asset, 'b']);
  });

  test('normalizes pinned tabs against the open tab set', () => {
    expect(normalizePinnedTabIds(['b', 'missing', 'b', '', 42], ['a', 'b', 'c'])).toEqual(['b']);
  });

  test('adds and removes pinned tabs only when the tab is open', () => {
    expect(addPinnedTab(['a'], 'b', ['a', 'b'])).toEqual(['a', 'b']);
    expect(addPinnedTab(['a'], 'missing', ['a', 'b'])).toEqual(['a']);
    expect(removePinnedTab(['a', 'b'], 'a')).toEqual(['b']);
  });

  test('filters close batches so pinned tabs survive close-all and close-others actions', () => {
    expect(filterClosableTabIds(['a', 'b', 'c', 'b'], ['b'])).toEqual(['a', 'c']);
  });

  test('derives tab ids for document, folder, and asset navigation targets', () => {
    expect(
      tabIdForNavigationTarget({ kind: 'doc', target: 'docs/a', documentPath: 'docs/a' }),
    ).toBe(docTabId('docs/a'));
    expect(
      tabIdForNavigationTarget({
        kind: 'folder',
        target: 'docs',
        folderPath: 'docs',
      }),
    ).toBe(folderTabId('docs'));
    expect(
      tabIdForNavigationTarget({
        kind: 'asset',
        target: 'docs/photo.png',
        assetPath: 'docs/photo.png',
      }),
    ).toBe(assetTabId('docs/photo.png'));
    expect(tabIdForNavigationTarget({ kind: 'skills', target: 'skills' })).toBeNull();
  });

  test('parses tab ids back to their navigation payload', () => {
    expect(parseEditorTabId(docTabId('docs/a'))).toEqual({ kind: 'doc', documentPath: 'docs/a' });
    expect(parseEditorTabId(folderTabId('docs'))).toEqual({
      kind: 'folder',
      folderPath: 'docs',
    });
    expect(parseEditorTabId(assetTabId('docs/photo.png'))).toEqual({
      kind: 'asset',
      assetPath: 'docs/photo.png',
    });
    expect(documentPathForTabId(folderTabId('docs'))).toBeNull();
    expect(documentPathForTabId(assetTabId('docs/photo.png'))).toBeNull();
    expect(parseEditorTabId('skills:hub')).toEqual({ kind: 'doc', documentPath: 'skills:hub' });
  });

  test('round-trips a skill-file tab id (scope / name / nested path)', () => {
    const tabId = skillFileTabId({ scope: 'global', name: 'trip-log', path: 'references/x.md' });
    expect(parseEditorTabId(tabId)).toEqual({
      kind: 'skill-file',
      scope: 'global',
      name: 'trip-log',
      path: 'references/x.md',
    });
    expect(documentPathForTabId(tabId)).toBeNull();
  });

  test('a skill-file tab id with an unknown scope is not parsed as a skill-file', () => {
    const bogus = `\u0000skill-file:personal/trip-log/references/x.md`;
    expect(parseEditorTabId(bogus).kind).toBe('doc');
  });

  test('removeOpenTab removes only the requested tab', () => {
    expect(removeOpenTab(['a', 'b', 'c'], 'b')).toEqual(['a', 'c']);
  });

  test('reconcileVisibleTabOrder preserves interleaved blank-tab positions', () => {
    expect(
      reconcileVisibleTabOrder(['doc-a', 'new-tab:1', 'doc-b'], ['doc-a', 'doc-b'], ['new-tab:1']),
    ).toEqual(['doc-a', 'new-tab:1', 'doc-b']);
  });

  test('reconcileVisibleTabOrder appends newly-created ids and drops stale ids', () => {
    expect(
      reconcileVisibleTabOrder(
        ['stale-doc', 'doc-a', 'new-tab:1', 'stale-new'],
        ['doc-a', 'doc-b'],
        ['new-tab:1', 'new-tab:2'],
      ),
    ).toEqual(['doc-a', 'new-tab:1', 'doc-b', 'new-tab:2']);
  });

  test('reconcileTabWithKnownTargets drops stale folder tabs', () => {
    expect(
      reconcileEachTab(['docs/a', folderTabId('hello'), folderTabId('hello2'), 'missing'], {
        pages: new Set(['docs/a']),
        folderPaths: new Set(['hello']),
        assetPaths: new Set(),
      }),
    ).toEqual(['docs/a', folderTabId('hello')]);
  });

  test('reconcileTabWithKnownTargets keeps a displayed folder absent from folderPaths', () => {
    expect(
      reconcileEachTab([folderTabId('hello')], {
        pages: new Set(),
        folderPaths: new Set(),
        assetPaths: new Set(),
        keepFolderPaths: new Set(['hello']),
      }),
    ).toEqual([folderTabId('hello')]);
    expect(
      reconcileEachTab([folderTabId('hello'), folderTabId('old-folder')], {
        pages: new Set(),
        folderPaths: new Set(),
        assetPaths: new Set(),
        keepFolderPaths: new Set(['hello']),
      }),
    ).toEqual([folderTabId('hello')]);
    expect(
      reconcileEachTab([folderTabId('hello')], {
        pages: new Set(),
        folderPaths: new Set(),
        assetPaths: new Set(),
        keepFolderPaths: new Set<string>(),
      }),
    ).toEqual([]);
  });

  test('reconcileTabWithKnownTargets keeps the SKILL doc that left the page list', () => {
    expect(
      reconcileEachTab(['.claude/skills/demo/SKILL.md', 'docs/a.md', 'deleted.md'], {
        pages: new Set(['docs/a.md']),
        folderPaths: new Set(),
        assetPaths: new Set(),
      }),
    ).toEqual(['.claude/skills/demo/SKILL.md', 'docs/a.md']);
  });

  test('reconcileTabWithKnownTargets still prunes a bundle FILE tab', () => {
    expect(
      reconcileEachTab(['.claude/skills/demo/references/notes'], {
        pages: new Set(),
        folderPaths: new Set(),
        assetPaths: new Set(),
      }),
    ).toEqual([]);
  });

  test('reconcileTabWithKnownTargets does not exempt a shape the reconciler cannot parse', () => {
    expect(
      reconcileEachTab(['plugins/ok/skills/demo/SKILL'], {
        pages: new Set(),
        folderPaths: new Set(),
        assetPaths: new Set(),
      }),
    ).toEqual([]);
    expect(
      reconcileEachTab(['plugins/ok/skills/demo/SKILL'], {
        pages: new Set(['plugins/ok/skills/demo/SKILL']),
        folderPaths: new Set(),
        assetPaths: new Set(),
      }),
    ).toEqual(['plugins/ok/skills/demo/SKILL']);
  });

  test('reconcileTabWithKnownTargets preserves the active missing document draft', () => {
    expect(
      reconcileEachTab(['docs/a', 'Untitled', 'deleted'], {
        pages: new Set(['docs/a']),
        folderPaths: new Set(),
        assetPaths: new Set(),
        keepMissingPath: 'Untitled',
      }),
    ).toEqual(['docs/a', 'Untitled']);
  });

  test('reconcileTabWithKnownTargets keeps the hash doc even when absent from pages', () => {
    expect(
      reconcileEachTab(['event_watcher'], {
        pages: new Set(),
        folderPaths: new Set(),
        assetPaths: new Set(),
        keepHashPath: 'event_watcher',
      }),
    ).toEqual(['event_watcher']);
    expect(
      reconcileEachTab(['event_watcher', 'old-doc'], {
        pages: new Set(),
        folderPaths: new Set(),
        assetPaths: new Set(),
        keepHashPath: 'event_watcher',
      }),
    ).toEqual(['event_watcher']);
  });

  test('reconcileTabWithKnownTargets keeps a template content tab once it lands in pages', () => {
    expect(
      reconcileEachTab(['docs/.openknowledge/templates/spec'], {
        pages: new Set(['docs/.openknowledge/templates/spec']),
        folderPaths: new Set(),
        assetPaths: new Set(),
      }),
    ).toEqual(['docs/.openknowledge/templates/spec']);
  });

  test('reconcileTabWithKnownTargets drops stale asset tabs', () => {
    expect(
      reconcileEachTab(['docs/a', assetTabId('docs/photo.png'), assetTabId('docs/deleted.png')], {
        pages: new Set(['docs/a']),
        folderPaths: new Set(),
        assetPaths: new Set(['docs/photo.png']),
      }),
    ).toEqual(['docs/a', assetTabId('docs/photo.png')]);
  });

  test('reconcileTabWithKnownTargets keeps generic file tabs from filePaths', () => {
    expect(
      reconcileEachTab(['docs/a', assetTabId('LICENSE'), assetTabId('pnpm-workspace.yaml')], {
        pages: new Set(['docs/a']),
        folderPaths: new Set(),
        assetPaths: new Set(),
        filePaths: new Set(['LICENSE', 'pnpm-workspace.yaml']),
      }),
    ).toEqual(['docs/a', assetTabId('LICENSE'), assetTabId('pnpm-workspace.yaml')]);
  });

  test('reconcileTabWithKnownTargets turns an asset tab the listing knows as a document into that document tab', () => {
    expect(
      reconcileEachTab(['docs/a', assetTabId('settings.json'), assetTabId('docs/photo.png')], {
        pages: new Set(['docs/a', 'settings.json']),
        folderPaths: new Set(),
        assetPaths: new Set(['docs/photo.png']),
        filePaths: new Set(),
      }),
    ).toEqual(['docs/a', docTabId('settings.json'), assetTabId('docs/photo.png')]);
  });

  test('reconcileTabWithKnownTargets keeps a path the listing knows as a file and as a document on its file tab', () => {
    expect(
      reconcileEachTab([assetTabId('settings.json')], {
        pages: new Set(['settings.json']),
        folderPaths: new Set(),
        assetPaths: new Set(),
        filePaths: new Set(['settings.json']),
      }),
    ).toEqual([assetTabId('settings.json')]);
  });

  test('reconcileTabWithKnownTargets drops a doc tab named notes.md when only the page notes is listed', () => {
    const listing = {
      pages: new Set(['notes']),
      folderPaths: new Set<string>(),
      assetPaths: new Set<string>(),
      filePaths: new Set<string>(),
    };
    expect(reconcileTabWithKnownTargets(docTabId('notes.md'), listing)).toBeNull();
    expect(reconcileTabWithKnownTargets(docTabId('notes'), listing)).toBe('notes');
  });

  test('reconcileTabWithKnownTargets keeps both tabs of a same-stem pair listed under their own names', () => {
    expect(
      reconcileEachTab([docTabId('foo.md'), docTabId('foo.mdx'), docTabId('foo')], {
        pages: new Set(['foo.md', 'foo.mdx']),
        folderPaths: new Set(),
        assetPaths: new Set(),
        filePaths: new Set(),
      }),
    ).toEqual(['foo.md', 'foo.mdx']);
  });

  test('reconcileTabWithKnownTargets still drops an asset tab the listing knows as nothing', () => {
    expect(
      reconcileEachTab([assetTabId('gone.json'), assetTabId('notes.md')], {
        pages: new Set(['notes']),
        folderPaths: new Set(),
        assetPaths: new Set(),
        filePaths: new Set(),
      }),
    ).toEqual([]);
  });

  test('listedDocumentForFilePath names the document only when no asset or file row claims the path', () => {
    const targets = {
      pages: new Set(['settings.json', 'both.json', 'docs/a']),
      assetPaths: new Set(['docs/photo.png']),
      filePaths: new Set(['both.json']),
    };
    expect(listedDocumentForFilePath('settings.json', targets)).toBe('settings.json');
    expect(listedDocumentForFilePath('both.json', targets)).toBeUndefined();
    expect(listedDocumentForFilePath('docs/photo.png', targets)).toBeUndefined();
    expect(listedDocumentForFilePath('missing.json', targets)).toBeUndefined();
  });

  test('remapOpenTabs preserves tab order and dedupes renamed destinations', () => {
    expect(
      remapOpenTabs(
        ['docs/a.md', 'docs/b.md', 'other.md'],
        [
          { fromPath: 'docs/a.md', toPath: 'notes/a.md' },
          { fromPath: 'docs/b.md', toPath: 'other.md' },
        ],
        10,
      ),
    ).toEqual(['notes/a.md', 'other.md']);
  });

  test('remapOpenTabs remaps folder tabs after folder rename', () => {
    expect(
      remapOpenTabs(
        [
          folderTabId('docs'),
          folderTabId('docs/guides'),
          assetTabId('docs/guides/photo.png'),
          'docs/guides/a.md',
        ],
        [{ fromPath: 'docs/guides/a.md', toPath: 'notes/guides/a.md' }],
        10,
        [{ fromPath: 'docs', toPath: 'notes' }],
      ),
    ).toEqual([
      folderTabId('notes'),
      folderTabId('notes/guides'),
      assetTabId('notes/guides/photo.png'),
      'notes/guides/a.md',
    ]);
  });

  test('remapOpenTabs remaps asset tabs after asset rename', () => {
    expect(
      remapOpenTabs(
        [assetTabId('docs/photo.png'), 'docs/a'],
        [],
        10,
        [],
        [],
        [{ fromPath: 'docs/photo.png', toPath: 'assets/hero.png' }],
      ),
    ).toEqual([assetTabId('assets/hero.png'), 'docs/a']);
  });

  test('remapOpenTabs converts document tabs after document-to-file rename', () => {
    expect(
      remapOpenTabs(
        ['docs/a.md', 'docs/b.md'],
        [],
        10,
        [],
        [],
        [{ fromPath: 'docs/a.md', toPath: 'docs/a.txt' }],
      ),
    ).toEqual([assetTabId('docs/a.txt'), 'docs/b.md']);
  });

  test('remapOpenTabs converts asset tabs after file-to-document rename', () => {
    expect(
      remapOpenTabs(
        [assetTabId('docs/a.txt'), 'docs/b.md'],
        [],
        10,
        [],
        [],
        [{ fromPath: 'docs/a.txt', toPath: 'docs/a.md' }],
      ),
    ).toEqual(['docs/a.md', 'docs/b.md']);
  });

  test('remapOpenTabs preserves pinned tabs while capping unpinned tabs', () => {
    expect(
      remapOpenTabs(
        ['pinned.md', 'a.md', 'b.md'],
        [{ fromPath: 'pinned.md', toPath: 'renamed.md' }],
        1,
        [],
        ['pinned.md'],
      ),
    ).toEqual(['renamed.md', 'b.md']);
  });

  test('remapVisibleTabsForRename — doc rename preserves slot order', () => {
    expect(
      remapVisibleTabsForRename(
        ['foo.md', 'bar.md', 'baz.md'],
        [{ fromPath: 'foo.md', toPath: 'bazz.md' }],
      ),
    ).toEqual(['bazz.md', 'bar.md', 'baz.md']);
  });

  test('remapVisibleTabsForRename — uncapped (no limit applied to visible tabs)', () => {
    const many = Array.from({ length: 100 }, (_, i) => `doc${i}.md`);
    const result = remapVisibleTabsForRename(many, [
      { fromPath: 'doc0.md', toPath: 'renamed0.md' },
      { fromPath: 'doc99.md', toPath: 'renamed99.md' },
    ]);
    expect(result).toHaveLength(100);
    expect(result[0]).toBe('renamed0.md');
    expect(result[99]).toBe('renamed99.md');
    expect(result.slice(1, 99)).toEqual(many.slice(1, 99));
  });

  test('remapVisibleTabsForRename — folder rename remaps every nested visible tab', () => {
    expect(
      remapVisibleTabsForRename(
        [folderTabId('docs'), folderTabId('docs/guides'), 'docs/guides/a.md', 'other.md'],
        [{ fromPath: 'docs/guides/a.md', toPath: 'notes/guides/a.md' }],
        [{ fromPath: 'docs', toPath: 'notes' }],
      ),
    ).toEqual([folderTabId('notes'), folderTabId('notes/guides'), 'notes/guides/a.md', 'other.md']);
  });

  test('remapVisibleTabsForRename — asset rename remaps asset visible tabs', () => {
    expect(
      remapVisibleTabsForRename(
        [assetTabId('docs/photo.png'), 'other.md'],
        [],
        [],
        [{ fromPath: 'docs/photo.png', toPath: 'assets/hero.png' }],
      ),
    ).toEqual([assetTabId('assets/hero.png'), 'other.md']);
  });

  test('remapVisibleTabsForRename — multiple renames apply atomically', () => {
    expect(
      remapVisibleTabsForRename(
        ['a.md', 'b.md', 'c.md'],
        [
          { fromPath: 'a.md', toPath: 'x.md' },
          { fromPath: 'c.md', toPath: 'z.md' },
        ],
      ),
    ).toEqual(['x.md', 'b.md', 'z.md']);
  });

  test('remapVisibleTabsForRename — empty rename list is a no-op', () => {
    expect(remapVisibleTabsForRename(['a.md', 'b.md'], [])).toEqual(['a.md', 'b.md']);
  });

  test('remapVisibleTabsForRename — new-tab placeholder is preserved through rename', () => {
    expect(
      remapVisibleTabsForRename(
        ['foo.md', 'new-tab:1', 'bar.md'],
        [{ fromPath: 'foo.md', toPath: 'bazz.md' }],
      ),
    ).toEqual(['bazz.md', 'new-tab:1', 'bar.md']);
  });

  test('nextActiveTabAfterClose prefers the tab to the right, then left', () => {
    expect(nextActiveTabAfterClose(['a', 'b', 'c'], 'b', 'b')).toBe('c');
    expect(nextActiveTabAfterClose(['a', 'b'], 'b', 'b')).toBe('a');
    expect(nextActiveTabAfterClose(['a'], 'a', 'a')).toBeNull();
  });

  test('nextActiveTabAfterClose preserves active tab when closing an inactive tab', () => {
    expect(nextActiveTabAfterClose(['a', 'b', 'c'], 'a', 'c')).toBe('a');
  });

  test('nextActiveTabAfterCloseMany chooses the nearest surviving tab', () => {
    expect(nextActiveTabAfterCloseMany(['a', 'b', 'c', 'd'], 'b', ['b', 'c'])).toBe('d');
    expect(nextActiveTabAfterCloseMany(['a', 'b', 'c'], 'c', ['b', 'c'])).toBe('a');
    expect(nextActiveTabAfterCloseMany(['a', 'b'], 'a', ['a', 'b'])).toBeNull();
  });

  test('nextActiveTabAfterCloseMany preserves active tab when it survives', () => {
    expect(nextActiveTabAfterCloseMany(['a', 'b', 'c'], 'a', ['b', 'c'])).toBe('a');
  });

  test('parseEditorTabSessionState falls back when the active tab is not open', () => {
    expect(
      parseEditorTabSessionState({
        ...persistedWorkspace(['a', 'b'], [], 'missing'),
        updatedAt: '2026-05-06T00:00:00Z',
      }),
    ).toEqual({
      updatedAt: '2026-05-06T00:00:00Z',
      ...persistedWorkspace(['a', 'b'], [], 'a'),
    });
  });

  test('parseEditorTabSessionState preserves all persisted pane tabs', () => {
    expect(
      parseEditorTabSessionState({
        ...persistedWorkspace(['pinned', 'a', 'b', 'c'], ['pinned'], 'c'),
        updatedAt: '2026-05-06T00:00:00Z',
      }),
    ).toEqual({
      updatedAt: '2026-05-06T00:00:00Z',
      ...persistedWorkspace(['pinned', 'a', 'b', 'c'], ['pinned'], 'c'),
    });
  });

  test('parseEditorTabSessionState ignores flat legacy session fields', () => {
    expect(
      parseEditorTabSessionState({
        openTabs: ['a', 'b'],
        pinnedTabIds: ['a'],
        activePath: 'b',
        activeTabId: 'b',
        updatedAt: '2026-05-06T00:00:00Z',
      }),
    ).toEqual({
      updatedAt: null,
      ...persistedWorkspace([], [], null),
    });
  });

  test('parseEditorTabSessionState drops legacy occurrence ids without transforming them', () => {
    expect(
      parseEditorTabSessionState({
        panes: [
          {
            id: 'pane-a',
            openTabs: ['docs/a', 'docs/a\u0000doc-tab:1', 'docs/b'],
            pinnedTabIds: ['docs/a'],
            activeTabId: 'docs/a',
            size: 1,
          },
          {
            id: 'pane-b',
            openTabs: ['docs/b\u0000doc-tab:1', 'docs/c'],
            pinnedTabIds: ['docs/b\u0000doc-tab:1', 'docs/c'],
            activeTabId: 'docs/c',
            size: 1,
          },
        ],
        focusedPaneId: 'pane-b',
        updatedAt: '2026-05-06T00:00:00Z',
      }),
    ).toEqual({
      updatedAt: '2026-05-06T00:00:00Z',
      panes: [
        {
          id: 'pane-a',
          openTabs: ['docs/a', 'docs/b'],
          pinnedTabIds: ['docs/a'],
          activeTabId: 'docs/a',
          size: 50,
        },
        {
          id: 'pane-b',
          openTabs: ['docs/c'],
          pinnedTabIds: ['docs/c'],
          activeTabId: 'docs/c',
          size: 50,
        },
      ],
      focusedPaneId: 'pane-b',
    });
  });

  test('createEditorTabSessionState timestamps serializable state', () => {
    const state = createEditorTabSessionState(
      editorWorkspace(['a', 'b'], ['a'], 'b'),
      NO_RECORDED_TAB_IDS,
      () => new Date('2026-05-06T00:00:00Z'),
    );
    expect(state).toEqual({
      updatedAt: '2026-05-06T00:00:00.000Z',
      ...persistedWorkspace(['a', 'b'], ['a'], 'b'),
    });
  });

  test('createEditorTabSessionState saves the listed path of the active page, and reading keeps it', () => {
    const listed = new Map([['b', storedDocumentPath('b.md.md')]]);
    const state = createEditorTabSessionState(
      editorWorkspace(['a', 'b'], [], 'b'),
      NO_RECORDED_TAB_IDS,
      () => new Date('2026-05-06T00:00:00Z'),
      (documentPath) => listed.get(documentPath),
    );
    expect(state.activeDocumentPath).toBe('b.md.md');
    expect(parseEditorTabSessionState(JSON.parse(JSON.stringify(state))).activeDocumentPath).toBe(
      'b.md.md',
    );
    expect(
      createEditorTabSessionState(
        editorWorkspace(['a', 'b'], [], 'a'),
        NO_RECORDED_TAB_IDS,
        () => new Date('2026-05-06T00:00:00Z'),
        (documentPath) => listed.get(documentPath),
      ),
    ).not.toHaveProperty('activeDocumentPath');
  });
});

describe('reconcileTabWithKnownTargets and a document tab on a file the listing stores', () => {
  const localTreeListing = {
    pages: new Set(['alpha', 'gamma', 'raw.txt']),
    folderPaths: new Set<string>(),
    assetPaths: new Set(['latin1.txt', 'photo.png']),
    filePaths: new Set<string>(),
    keepHashPath: 'alpha',
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('a local host keeps a background document tab on a text file the listing stores', () => {
    expect(reconcileTabWithKnownTargets(docTabId('latin1.txt'), localTreeListing)).toBe(
      docTabId('latin1.txt'),
    );
  });

  test('a local host keeps a background document tab on a text file the listing lists as a document', () => {
    expect(reconcileTabWithKnownTargets(docTabId('raw.txt'), localTreeListing)).toBe(
      docTabId('raw.txt'),
    );
  });

  test('a local host still drops a document tab on a stored file that is not a text document', () => {
    expect(reconcileTabWithKnownTargets(docTabId('photo.png'), localTreeListing)).toBeNull();
  });

  test('a local host still drops a background document tab on a text file the listing no longer has', () => {
    expect(reconcileTabWithKnownTargets(docTabId('removed.txt'), localTreeListing)).toBeNull();
  });

  test('a cloud host does not keep a document tab on a file its catalog stores', () => {
    vi.stubGlobal('window', { location: { pathname: '/projects/p1/' } });
    expect(reconcileTabWithKnownTargets(docTabId('latin1.txt'), localTreeListing)).not.toBe(
      docTabId('latin1.txt'),
    );
  });
});

describe('storedFilePreviewForAddress', () => {
  const at = storedDocumentPath;
  const indexOf = (documents: Readonly<Record<string, string>>) =>
    documentIndexOf(new Set(Object.values(documents).map(at)), true);
  const listing = {
    index: indexOf({
      'notes.md': 'notes.md',
      'shared.svg': 'shared.svg',
      'latin1.txt': 'latin1.txt',
      'arch.svg': 'arch.svg',
    }),
    pages: new Set(['notes.md', 'shared.svg']),
    assetPaths: new Set(['arch.svg', 'docs/flow.svg', 'photo.png', 'latin1.txt', 'shared.svg']),
    filePaths: new Set(['assets/logo.svg']),
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('a local host opens the preview of a listed file it does not open as a document', () => {
    expect(storedFilePreviewForAddress(at('arch.svg'), listing)).toBe('arch.svg');
    expect(storedFilePreviewForAddress(at('docs/flow.svg'), listing)).toBe('docs/flow.svg');
    expect(storedFilePreviewForAddress(at('photo.png'), listing)).toBe('photo.png');
    expect(storedFilePreviewForAddress(at('assets/logo.svg'), listing)).toBe('assets/logo.svg');
  });

  test('a local host keeps an address that names a listed text file, a page, or nothing listed', () => {
    expect(storedFilePreviewForAddress(at('latin1.txt'), listing)).toBeUndefined();
    expect(storedFilePreviewForAddress(at('shared.svg'), listing)).toBeUndefined();
    expect(storedFilePreviewForAddress(at('notes.md'), listing)).toBeUndefined();
    expect(storedFilePreviewForAddress(at('ghost.svg'), listing)).toBeUndefined();
  });

  test('a cloud host opens the preview of every listed stored file, text-named or not', () => {
    vi.stubGlobal('window', { location: { pathname: '/projects/p1/' } });
    expect(storedFilePreviewForAddress(at('latin1.txt'), listing)).toBe('latin1.txt');
    expect(storedFilePreviewForAddress(at('arch.svg'), listing)).toBe('arch.svg');
  });

  test('a cloud host keeps an address a document at that path owns, and one that names nothing listed', () => {
    vi.stubGlobal('window', { location: { pathname: '/projects/p1/' } });
    expect(
      storedFilePreviewForAddress(at('src/a.ts'), {
        index: indexOf({ 'notes.md': 'notes.md' }),
        pages: new Set(['notes.md']),
        assetPaths: new Set(['src/a.ts']),
      }),
    ).toBe('src/a.ts');
    expect(
      storedFilePreviewForAddress(at('src/a.ts'), {
        index: indexOf({ 'src/a.ts': 'src/a.ts' }),
        pages: new Set(['src/a.ts']),
        assetPaths: new Set(['src/a.ts']),
      }),
    ).toBeUndefined();
    expect(
      storedFilePreviewForAddress(at('notes.md'), {
        index: indexOf({ 'notes.md': 'notes.md' }),
        pages: new Set(['notes.md']),
        assetPaths: new Set(['notes.md']),
      }),
    ).toBeUndefined();
    expect(
      storedFilePreviewForAddress(at('big.md'), {
        index: indexOf({}),
        pages: new Set(),
        assetPaths: new Set(['big.md']),
      }),
    ).toBe('big.md');
    expect(
      storedFilePreviewForAddress(at('src/b.ts'), {
        index: indexOf({}),
        pages: new Set(),
        assetPaths: new Set(['src/a.ts']),
      }),
    ).toBeUndefined();
  });

  test('a stored file at the bare name of a page is still previewed, since the page lives at another path', () => {
    vi.stubGlobal('window', { location: { pathname: '/projects/p1/' } });
    expect(
      storedFilePreviewForAddress(at('notes'), {
        index: indexOf({ 'notes.md': 'notes.md' }),
        pages: new Set(['notes.md']),
        assetPaths: new Set(['notes']),
      }),
    ).toBe('notes');
  });
});

describe('preview-tab integration', () => {
  test('local skill previews deduplicate across source-path drift', () => {
    const first = skillPreviewTabId({
      flavor: 'builtin',
      source: '/a/.openknowledge/skills/write-skill',
      name: 'write-skill',
      subtitle: '',
      level: 'global',
    });
    const second = skillPreviewTabId({
      flavor: 'builtin',
      source: '/b/.openknowledge/skills/write-skill',
      name: 'write-skill',
      subtitle: '',
      level: 'global',
    });

    expect(
      findLocalSkillPreviewTabId([first, second], 'builtin', 'write-skill', '', 'global'),
    ).toBe(first);
    expect(
      findLocalSkillPreviewTabId([first, second], 'builtin', 'write-skill', 'claude', 'global'),
    ).toBeNull();
  });

  test('session persistence waits after a failed empty restore but resumes after a tab opens', () => {
    expect(shouldPersistTabSession('unread', 0)).toBe(false);
    expect(shouldPersistTabSession('unread', 1)).toBe(true);
    expect(shouldPersistTabSession('applied', 0)).toBe(true);
  });

  test('a suppressed restore never persists, however many tabs the user opens', () => {
    expect(shouldPersistTabSession('suppressed', 0)).toBe(false);
    expect(shouldPersistTabSession('suppressed', 1)).toBe(false);
    expect(shouldPersistTabSession('suppressed', 12)).toBe(false);
  });
});

describe('applyDragPinMutation — drag-mutable pin state', () => {
  test('pinned tab dragged out of the (size-1) pinned zone unpins; only it changes', () => {
    expect(applyDragPinMutation(['B', 'A', 'C'], ['A'], 'A')).toEqual([]);
  });

  test('unpinned tab dragged into the pinned zone pins; others keep state', () => {
    expect(applyDragPinMutation(['D', 'A', 'B', 'C'], ['A', 'B'], 'D')).toEqual(['A', 'B', 'D']);
  });

  test('pinned tab dragged past the divide into the unpinned region unpins', () => {
    expect(applyDragPinMutation(['B', 'C', 'A', 'D'], ['A', 'B'], 'A')).toEqual(['B']);
  });

  test('swapping two pinned tabs within the zone keeps both pinned', () => {
    expect(applyDragPinMutation(['B', 'A', 'C', 'D'], ['A', 'B'], 'A')).toEqual(['A', 'B']);
  });

  test('reordering unpinned tabs among themselves never touches pin state', () => {
    expect(applyDragPinMutation(['A', 'B', 'D', 'C'], ['A', 'B'], 'C')).toEqual(['A', 'B']);
  });

  test('with no pinned tabs, dragging any tab cannot pin it (no pinned position to cross)', () => {
    expect(applyDragPinMutation(['C', 'A', 'B'], [], 'C')).toEqual([]);
  });

  test('dragged id that is not an open tab (placeholder/unknown) never mutates pin state', () => {
    expect(applyDragPinMutation(['A', 'B'], ['A'], 'new-tab:placeholder')).toEqual(['A']);
  });

  test('normalizes inputs: stale pinned ids not in openTabs are dropped', () => {
    expect(applyDragPinMutation(['A', 'B'], ['A', 'Z'], 'B')).toEqual(['A']);
  });
});

describe('tabParts — non-`.md` call-site shapes (folder + asset)', () => {
  test('folder shape: docExt `/` produces baseName-with-trailing-slash label', () => {
    expect(tabParts('docs/guides', '/')).toEqual({
      baseName: 'guides',
      extension: '/',
      label: 'guides/',
      prefix: 'docs/',
    });
  });

  test('asset shape: docExt empty string produces label equal to baseName', () => {
    expect(tabParts('images/cat.jpg', '')).toEqual({
      baseName: 'cat.jpg',
      extension: '',
      label: 'cat.jpg',
      prefix: 'images/',
    });
  });

  test('page shape: the label is the full file name and the page extension is split off for display', () => {
    expect(tabParts('docs/guide.md', '.md')).toEqual({
      baseName: 'guide',
      extension: '.md',
      label: 'guide.md',
      prefix: 'docs/',
    });
  });

  test('page shape: an .mdx page keeps .mdx in its label', () => {
    expect(tabParts('docs/guide.mdx', '.mdx')).toEqual({
      baseName: 'guide',
      extension: '.mdx',
      label: 'guide.mdx',
      prefix: 'docs/',
    });
  });

  test('page shape: a page whose stem looks like a code file splits only its page extension', () => {
    expect(isEditableTextDocFile('notes.ts')).toBe(true);
    expect(tabParts('notes.ts.md', '.md')).toEqual({
      baseName: 'notes.ts',
      extension: '.md',
      label: 'notes.ts.md',
      prefix: '',
    });
  });

  test('folder shape at top-level (no slash) has empty prefix', () => {
    expect(tabParts('drafts', '/')).toEqual({
      baseName: 'drafts',
      extension: '/',
      label: 'drafts/',
      prefix: '',
    });
  });
});

describe('skill chrome on a document tab', () => {
  test('a project skill document shows skill chrome only in the Studio view', () => {
    expect(showsSkillChrome('.claude/skills/tdd/SKILL', true)).toBe(true);
    expect(showsSkillChrome('.claude/skills/tdd/SKILL', false)).toBe(false);
    expect(showsSkillChrome('.claude/skills/tdd/references/mocking', false)).toBe(false);
  });

  test('a Global skill document always shows skill chrome', () => {
    expect(showsSkillChrome('__skill__/global/tdd', false)).toBe(true);
  });

  test('template content documents never show skill chrome', () => {
    for (const doc of [
      '.openknowledge/templates/daily',
      'docs/.openknowledge/templates/note',
      'a/b/.openknowledge/templates/x',
    ])
      expect(showsSkillChrome(doc, false)).toBe(false);
  });
});
test('a global-level skill-preview tab id round-trips its level through the hash', () => {
  const tabId = skillPreviewTabId({
    flavor: 'detected',
    source: '/cache/eng/1.2.725/skills/ai-sdk',
    name: 'ai-sdk',
    subtitle: 'claude',
    level: 'global',
  });
  const tab = parseEditorTabId(tabId);
  if (tab.kind !== 'skill-preview') throw new Error('expected skill-preview');
  expect(tab.level).toBe('global');
  const hash = hashFromSkillPreview({
    flavor: tab.flavor,
    source: tab.source,
    name: tab.name,
    subtitle: tab.subtitle,
    level: tab.level,
  });
  expect(skillPreviewFromHash(hash)?.level).toBe('global');
});

describe('persisted tab ids are repaired on read', () => {
  const session = (
    openTabs: string[],
    extras: { pinnedTabIds?: string[]; activeTabId?: string } = {},
  ) => ({
    panes: [
      {
        id: 'pane-main',
        openTabs,
        pinnedTabIds: extras.pinnedTabIds ?? [],
        activeTabId: extras.activeTabId ?? openTabs[0],
        size: 100,
      },
    ],
    focusedPaneId: 'pane-main',
  });

  test('a doc tab whose name ends in a page extension restores under that same name', () => {
    const state = parseEditorTabSessionState(session(['specs/demo/SPEC.md']));
    expect(state.panes[0].openTabs).toEqual(['specs/demo/SPEC.md']);
    expect(state.panes[0].activeTabId).toBe('specs/demo/SPEC.md');
  });

  test('a document whose name is only an extension keeps its name', () => {
    expect(parseEditorTabSessionState(session(['notes/.mdx', '.md'])).panes[0].openTabs).toEqual([
      'notes/.mdx',
      '.md',
    ]);
  });

  test('a name with repeated extensions is kept whole', () => {
    expect(parseEditorTabSessionState(session(['notes/idea.md.mdx'])).panes[0].openTabs).toEqual([
      'notes/idea.md.mdx',
    ]);
  });

  test('a managed-artifact skill reference tab keeps its name', () => {
    expect(
      parseEditorTabSessionState(session(['__skill__/global/my-skill/references/guide.md']))
        .panes[0].openTabs,
    ).toEqual(['__skill__/global/my-skill/references/guide.md']);
  });

  test('a page and a document named with its extension stay two tabs', () => {
    const state = parseEditorTabSessionState(
      session(['specs/demo/SPEC', 'specs/demo/SPEC.md'], {
        pinnedTabIds: ['specs/demo/SPEC.md'],
        activeTabId: 'specs/demo/SPEC.md',
      }),
    );
    expect(state.panes[0].openTabs).toEqual(['specs/demo/SPEC', 'specs/demo/SPEC.md']);
    expect(state.panes[0].pinnedTabIds).toEqual(['specs/demo/SPEC.md']);
    expect(state.panes[0].activeTabId).toBe('specs/demo/SPEC.md');
  });

  test('the system document tab passes through untouched', () => {
    const tabs = ['__system__'];
    expect(parseEditorTabSessionState(session(tabs)).panes[0].openTabs).toEqual(tabs);
  });

  test('two double-extension files under one stem keep their tab ids apart', () => {
    const state = parseEditorTabSessionState(
      session(['notes/foo.md', 'notes/foo.mdx'], { activeTabId: 'notes/foo.mdx' }),
    );
    expect(state.panes[0].openTabs).toEqual(['notes/foo.md', 'notes/foo.mdx']);
    expect(state.panes[0].activeTabId).toBe('notes/foo.mdx');
  });

  test('an Excalidraw board saved as an asset tab restores as the board tab', () => {
    const board = 'fishing-log/assets/2026-08/test2.Excalidraw';
    const state = parseEditorTabSessionState(
      session([assetTabId(board)], { activeTabId: assetTabId(board) }),
    );
    expect(state.panes[0].openTabs).toEqual([board]);
    expect(state.panes[0].activeTabId).toBe(board);
  });

  test('on the cloud an Excalidraw board saved as an asset tab restores as its stored file tab', () => {
    vi.stubGlobal('window', { location: { pathname: '/projects/p1/' } });
    try {
      const board = 'boards/plan.excalidraw';
      const state = parseEditorTabSessionState(
        session([assetTabId(board)], { activeTabId: assetTabId(board) }),
      );
      expect(state.panes[0].openTabs).toEqual([assetTabId(board)]);
      expect(state.panes[0].activeTabId).toBe(assetTabId(board));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('a board saved as both an asset tab and a board tab restores as one tab', () => {
    const state = parseEditorTabSessionState(
      session([assetTabId('board.excalidraw'), 'board.excalidraw'], {
        pinnedTabIds: [assetTabId('board.excalidraw')],
        activeTabId: assetTabId('board.excalidraw'),
      }),
    );
    expect(state.panes[0].openTabs).toEqual(['board.excalidraw']);
    expect(state.panes[0].pinnedTabIds).toEqual(['board.excalidraw']);
    expect(state.panes[0].activeTabId).toBe('board.excalidraw');
  });

  test('folder and asset tab ids keep their path verbatim', () => {
    const ids = [folderTabId('specs/demo'), assetTabId('.openknowledge/local/notes.md')];
    expect(parseEditorTabSessionState(session(ids)).panes[0].openTabs).toEqual(ids);
  });

  test('the local-storage read path repairs a board saved as an asset tab and keeps doc names', () => {
    const item = {
      read: () => JSON.stringify(session(['specs/demo/SPEC.md', assetTabId('board.excalidraw')])),
      write: () => true,
      remove: () => true,
      watch: () => () => {},
    };
    expect(readEditorTabSession(item).panes[0].openTabs).toEqual([
      'specs/demo/SPEC.md',
      'board.excalidraw',
    ]);
  });

  test('a tab whose stem is another open tab file name shows its extension', () => {
    const panes = [{ openTabs: ['notes/plan.md', 'notes/plan.mdx', 'notes/plan.md.md'] }];
    expect([...getDocumentTabExtensionDisambiguations(panes, new Set())].sort()).toEqual([
      'notes/plan.md',
      'notes/plan.md.md',
      'notes/plan.mdx',
    ]);
  });

  test('a tab whose expanded file name matches a tab in another folder gets a folder hint', () => {
    const panes = [{ openTabs: ['a/plan.md', 'a/plan.md.md', 'b/plan.md.md.md'] }];
    const hints = getDocumentTabFolderHints(panes, new Set());
    expect(hints.get('a/plan.md.md')).toBe('a');
    expect(hints.get('b/plan.md.md.md')).toBe('b');
  });

  test('a tab in two label groups keeps the hint that tells it apart in both', () => {
    const panes = [
      {
        openTabs: ['shared/plan.md.md', 'x/shared/plan.md', 'x/shared/plan.mdx', 'z/other/plan.md'],
      },
    ];
    const hints = getDocumentTabFolderHints(panes, new Set());
    expect(hints.get('x/shared/plan.md')).toBe('x/shared');
    expect(hints.get('shared/plan.md.md')).not.toBe(hints.get('x/shared/plan.md'));
  });

  test('same-folder tabs differing only by extension disambiguate by extension without redundant folder hints', () => {
    const panes = [{ openTabs: ['notes/plan.md', 'notes/plan.mdx'] }];
    expect([...getDocumentTabExtensionDisambiguations(panes, new Set())].sort()).toEqual([
      'notes/plan.md',
      'notes/plan.mdx',
    ]);
    expect(getDocumentTabFolderHints(panes, new Set()).size).toBe(0);

    const mixed = [{ openTabs: ['notes/plan.md', 'notes/plan.mdx', 'archive/plan.md'] }];
    expect([...getDocumentTabExtensionDisambiguations(mixed, new Set())].sort()).toEqual([
      'notes/plan.md',
      'notes/plan.mdx',
    ]);
    expect(getDocumentTabFolderHints(mixed, new Set())).toEqual(
      new Map([
        ['notes/plan.md', 'notes'],
        ['notes/plan.mdx', 'notes'],
        ['archive/plan.md', 'archive'],
      ]),
    );
  });
});
