import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { FileTreeTarget } from '@/components/file-tree-operations';
import {
  buildTrashConfirmCopyWeb as buildConfirmCopy,
  type DeleteDestination,
  deleteActionLabel,
  deleteBlockedByConflictsTitle,
  deleteDestination,
  deleteFailedTitle,
  folderPageThroughLinks,
  trashTargetDisplayName,
  treePathDisplayName,
} from '@/components/file-tree-trash-copy';
import type { FileEntry } from '@/components/file-tree-utils';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';

function buildTrashConfirmCopyWeb(...args: Parameters<typeof buildConfirmCopy>) {
  const copy = buildConfirmCopy(...args);
  return {
    ...copy,
    customTitle: copy.customTitle === undefined ? undefined : renderedMessageText(copy.customTitle),
    customDescription:
      copy.customDescription === undefined
        ? undefined
        : renderedMessageText(copy.customDescription),
    ...(copy.customDetail === undefined
      ? {}
      : { customDetail: renderedMessageText(copy.customDetail) }),
  };
}

function file(path: string): FileTreeTarget {
  return { kind: 'file', path, name: path.split('/').pop() ?? path };
}

function deletesTo(trashRetentionDays: number | undefined, deleteUndo: boolean): DeleteDestination {
  return deleteDestination({ trashRetentionDays, deleteUndo });
}

function folder(name: string): FileTreeTarget {
  return { kind: 'folder', path: name, name };
}

function asset(path: string): FileTreeTarget {
  return { kind: 'asset', path, name: path.split('/').pop() ?? path };
}

describe('the menu and toasts name the place the confirmation names', () => {
  test.each([
    ['a local folder brain, in the desktop app or a browser', deletesTo(30, true)],
    ['a Cloud project', deletesTo(undefined, true)],
  ])('%s goes to the Trash everywhere', (_case, destination) => {
    expect(buildTrashConfirmCopyWeb([file('a.md')], { destination }).customConfirmLabel).toBe(
      'Move to Trash',
    );
    expect(deleteActionLabel(destination)).toBe('Move to Trash');
    expect(deleteActionLabel(destination, 2)).toBe('Move 2 items to the Trash');
    expect(deleteBlockedByConflictsTitle(destination)).toBe(
      'Can’t move files with unresolved conflicts to the Trash',
    );
    expect(deleteFailedTitle(destination)).toBe('Couldn’t move to the Trash');
  });

  test('a brain that keeps no deleted items says Delete everywhere', () => {
    const destination = deletesTo(undefined, false);
    const confirm = buildTrashConfirmCopyWeb([folder('a')], { destination });
    expect(confirm.customConfirmLabel).toBeUndefined();
    expect(confirm.customDescription).toContain('This action cannot be undone.');
    expect(deleteActionLabel(destination)).toBe('Delete');
    expect(deleteActionLabel(destination, 2)).toBe('Delete 2 items');
    expect(deleteBlockedByConflictsTitle(destination)).toBe(
      'Cannot delete files with unresolved conflicts',
    );
    expect(deleteFailedTitle(destination)).toBe('Could not complete delete');
  });
});

describe('deleting drafts while a Brain is being set up', () => {
  test('even with a trash on the server, a draft says Delete and that it is only on this device and cannot be undone', () => {
    const destination = deleteDestination({
      trashRetentionDays: 30,
      deleteUndo: true,
      draftsOnThisDevice: true,
    });

    expect(deleteActionLabel(destination)).toBe('Delete');
    expect(buildTrashConfirmCopyWeb([file('untitled.md')], { destination })).toEqual({
      itemName: 'untitled.md',
      customTitle: undefined,
      customDescription:
        'untitled.md is saved only on this device and hasn’t reached the brain yet. Deleting it can’t be undone.',
    });
    expect(
      buildTrashConfirmCopyWeb([file('untitled.md'), file('ideas.md')], { destination }),
    ).toMatchObject({
      customTitle: 'Delete selected pages',
      customDescription:
        'These 2 pages are saved only on this device and haven’t reached the brain yet. Deleting them can’t be undone.',
    });
  });
});

describe('file-tree-trash-copy — trashTargetDisplayName', () => {
  test('folder gets trailing slash', () => {
    expect(trashTargetDisplayName(folder('drafts'))).toBe('drafts/');
  });

  test('a file shows its file name', () => {
    expect(trashTargetDisplayName(file('docs/notes.md'))).toBe('notes.md');
    expect(trashTargetDisplayName(file('docs/notes.mdx'))).toBe('notes.mdx');
  });

  test('a file whose name has no extension shows that name', () => {
    expect(trashTargetDisplayName({ kind: 'file', path: 'x', name: 'x' })).toBe('x');
  });

  test('asset shows its filename without markdown extension synthesis', () => {
    expect(trashTargetDisplayName(asset('images/logo.png'))).toBe('logo.png');
  });
});

describe('file-tree-trash-copy — names with a bidi override show escaped', () => {
  const rlo = String.fromCodePoint(0x202e);
  const shown = `${String.fromCharCode(92)}u202e`;

  test('the listed names and the operation labels', () => {
    expect(trashTargetDisplayName(file(`inv${rlo}fdp.md`))).toBe(`inv${shown}fdp.md`);
    expect(trashTargetDisplayName(folder(`dir${rlo}x`))).toBe(`dir${shown}x/`);
    expect(trashTargetDisplayName(asset(`img/a${rlo}gnp.exe`))).toBe(`a${shown}gnp.exe`);
    expect(treePathDisplayName(`docs/inv${rlo}fdp.md`)).toBe(`inv${shown}fdp.md`);
    expect(treePathDisplayName(`docs/dir${rlo}x/`)).toBe(`dir${shown}x/`);
  });

  test.each([
    ['a file kept in the trash', [file(`inv${rlo}fdp.md`)], 30],
    ['a folder kept in the trash', [folder(`dir${rlo}x`)], 30],
    ['a file deleted for good', [file(`inv${rlo}fdp.md`)], undefined],
    ['a folder deleted for good', [folder(`dir${rlo}x`)], undefined],
  ])('the web confirmation for %s', (_case, targets, trashRetentionDays) => {
    const copy = buildTrashConfirmCopyWeb(targets, {
      destination: deletesTo(trashRetentionDays, false),
    });
    const text = [copy.itemName, copy.customTitle, copy.customDescription].join(' ');
    expect(text).toContain(shown);
    expect(text).not.toContain(rlo);
  });

  test('the web confirmation for one file in a trash moves it to the Trash', () => {
    expect(
      buildTrashConfirmCopyWeb([file('notes.md')], { destination: deletesTo(30, false) }),
    ).toEqual({
      itemName: 'notes.md',
      customTitle: 'Move notes.md to the Trash',
      customDescription:
        'Are you sure you want to move notes.md to the Trash? You can restore it from the Trash in brain settings for 30 days.',
      customConfirmLabel: 'Move to Trash',
      customConfirmLabelBusy: 'Moving',
    });
    expect(
      buildTrashConfirmCopyWeb([file('a.md'), folder('b')], {
        destination: deletesTo(undefined, false),
      }),
    ).toEqual({
      itemName: undefined,
      customTitle: 'Delete selected items',
      customDescription:
        'Are you sure you want to delete 2 selected items? Folders and all files inside them will be deleted. This action cannot be undone.',
    });
  });

  test.each([
    [
      'a page',
      [file('notes.md')],
      'Are you sure you want to move notes.md to the Trash? You can restore it from the Trash in brain settings.',
    ],
    [
      'an attachment',
      [asset('img/logo.png')],
      'Are you sure you want to move logo.png to the Trash? You can restore it from the Trash in brain settings.',
    ],
    [
      'a folder',
      [folder('trip')],
      'Are you sure you want to move trip/ and all files inside to the Trash? You can restore it from the Trash in brain settings.',
    ],
    [
      'several items',
      [asset('img/logo.png'), file('notes.md')],
      'Are you sure you want to move 2 selected items to the Trash? Folders and all files inside them will be moved too. You can restore them from the Trash in brain settings.',
    ],
  ])(
    'a Cloud brain moves %s to the Trash and points to the Trash in brain settings',
    (_case, targets, description) => {
      const copy = buildTrashConfirmCopyWeb(targets, {
        destination: deletesTo(undefined, true),
      });
      expect(copy.customDescription).toBe(description);
      expect(copy.customConfirmLabel).toBe('Move to Trash');
    },
  );
});

describe('file-tree-trash-copy — ICU escape regression guard', () => {
  const localeDir = fileURLToPath(new URL('../locales/', import.meta.url));
  const shippedLocales = readdirSync(localeDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== 'pseudo')
    .map((entry) => entry.name);

  function loadCatalog(locale: string): { messages: Record<string, unknown> } {
    return JSON.parse(
      readFileSync(new URL(`../locales/${locale}/messages.json`, import.meta.url), 'utf8'),
    ) as { messages: Record<string, unknown> };
  }

  function joinFlat(entry: unknown): string {
    if (Array.isArray(entry)) {
      return entry.filter((part): part is string => typeof part === 'string').join('');
    }
    return typeof entry === 'string' ? entry : '';
  }

  function joinWithSlots(entry: unknown): string {
    if (Array.isArray(entry)) {
      return entry
        .map((part) => {
          if (typeof part === 'string') return part;
          if (Array.isArray(part) && typeof part[0] === 'string') return `{${part[0]}}`;
          return '';
        })
        .join('');
    }
    return typeof entry === 'string' ? entry : '';
  }

  const enCatalog = loadCatalog('en');
  const trashFileEntry = Object.entries(enCatalog.messages).find(
    ([, entry]) => joinWithSlots(entry) === 'Move {itemName} to the Trash',
  );
  const trashFolderEntry = Object.entries(enCatalog.messages).find(
    ([, entry]) =>
      joinWithSlots(entry) ===
      'Are you sure you want to move {folderName}/ and all files inside to the Trash? You can restore it from the Trash in brain settings.',
  );

  test('anchor lookup finds both trash-copy entries in the en catalog', () => {
    expect(trashFileEntry, 'single-file trash-copy entry not found in en catalog').toBeDefined();
    expect(
      trashFolderEntry,
      'single-folder trash-copy entry not found in en catalog',
    ).toBeDefined();
  });

  const fileId = trashFileEntry?.[0];
  const folderId = trashFolderEntry?.[0];

  function assertInterpolatingSlot(entry: unknown, slot: string, msgLocation: string): void {
    expect(Array.isArray(entry), `${msgLocation}: entry is not an array`).toBe(true);
    if (!Array.isArray(entry)) return;
    const hasSlot = entry.some((part) => Array.isArray(part) && part[0] === slot);
    const flat = joinFlat(entry);
    const hasLiteralPlaceholder = /\{[a-zA-Z_][a-zA-Z0-9_]*\}/.test(flat);
    expect(hasSlot, `${msgLocation}: no ["${slot}"] interpolation slot`).toBe(true);
    expect(
      hasLiteralPlaceholder,
      `${msgLocation}: has literal {…} in flat text — ICU escape hazard`,
    ).toBe(false);
  }

  test.each(shippedLocales)(
    'compiled `%s` catalog: single-file trash-copy entry has an interpolation slot',
    (locale) => {
      if (fileId === undefined)
        throw new Error('anchor missing — earlier test surfaces the root cause');
      const entry = loadCatalog(locale).messages[fileId];
      assertInterpolatingSlot(entry, 'itemName', `${locale}/${fileId}`);
    },
  );

  test.each(shippedLocales)(
    'compiled `%s` catalog: single-folder trash-copy entry has an interpolation slot',
    (locale) => {
      if (folderId === undefined)
        throw new Error('anchor missing — earlier test surfaces the root cause');
      const entry = loadCatalog(locale).messages[folderId];
      assertInterpolatingSlot(entry, 'folderName', `${locale}/${folderId}`);
    },
  );
});

describe('file-tree-trash-copy — deleting links', () => {
  const options = { destination: deletesTo(undefined, false) };
  const entries: FileEntry[] = [
    {
      kind: 'folder',
      path: 'notes',
      size: 0,
      modified: '',
      hasChildren: true,
      link: { target: 'docs', broken: false },
    },
    {
      kind: 'folder',
      path: '.claude/skills',
      size: 0,
      modified: '',
      hasChildren: true,
      link: { target: '../notes/skills', broken: false },
    },
    {
      kind: 'document',
      documentPath: 'CLAUDE.md',
      docExt: '',
      size: 0,
      modified: '',
      link: { target: 'AGENTS.md', broken: false },
    },
    { kind: 'document', documentPath: 'notes/a.md', docExt: '.md', size: 0, modified: '' },
  ];

  test('deleting a folder link names only the link and says what it points to stays', () => {
    expect(buildTrashConfirmCopyWeb([folder('notes')], { ...options, entries })).toEqual({
      itemName: 'notes',
      customTitle: 'Delete link notes',
      customDescription:
        'Are you sure you want to delete the link notes? Only the link is deleted; what it points to stays.',
    });
  });

  test('deleting a page link names only the link', () => {
    expect(
      buildTrashConfirmCopyWeb([{ kind: 'file', path: 'CLAUDE.md', name: 'CLAUDE.md' }], {
        ...options,
        entries,
      }).customDescription,
    ).toBe(
      'Are you sure you want to delete the link CLAUDE.md? Only the link is deleted; what it points to stays.',
    );
  });

  test('deleting a page reached through a folder link names the real page and its real path', () => {
    expect(
      buildTrashConfirmCopyWeb([{ kind: 'file', path: 'notes/a.md', name: 'a.md' }], {
        ...options,
        entries,
      }),
    ).toEqual({
      itemName: 'a.md',
      customTitle: undefined,
      customDescription: undefined,
      customDetail:
        'You reached this item through the link notes. Deleting it deletes the real item at docs/a.md, not the link.',
    });
  });

  test('a path through a chain of folder links names the path at the end of the chain', () => {
    expect(
      buildTrashConfirmCopyWeb([folder('.claude/skills/s')], { ...options, entries }).customDetail,
    ).toBe(
      'You reached this item through the link .claude/skills. Deleting it deletes the real item at docs/skills/s/, not the link.',
    );
  });

  test('an item that is no link and sits under none keeps the ordinary copy', () => {
    expect(
      buildTrashConfirmCopyWeb([folder('docs')], { ...options, entries }).customDetail,
    ).toBeUndefined();
  });
});

describe('file-tree-trash-copy — deleting several items with links among them', () => {
  const options = { destination: deletesTo(undefined, false) };
  const entries: FileEntry[] = [
    {
      kind: 'folder',
      path: 'notes',
      size: 0,
      modified: '',
      hasChildren: true,
      link: { target: 'docs', broken: false },
    },
    { kind: 'folder', path: 'docs', size: 0, modified: '', hasChildren: true },
    { kind: 'folder', path: 'other', size: 0, modified: '', hasChildren: true },
  ];
  const notice =
    'Some of these items are links or are reached through a link. Deleting a link deletes only the link. Deleting an item reached through a link deletes the real item, not the link.';

  test('a selection with an item reached through a link carries the notice', () => {
    expect(
      buildTrashConfirmCopyWeb([folder('notes/a'), folder('other')], { ...options, entries })
        .customDetail,
    ).toBe(notice);
  });

  test('a selection with a link carries the notice', () => {
    expect(
      buildTrashConfirmCopyWeb([folder('notes'), folder('other')], { ...options, entries })
        .customDetail,
    ).toBe(notice);
  });

  test('a selection with no link and nothing under one has no notice', () => {
    expect(
      buildTrashConfirmCopyWeb([folder('docs'), folder('other')], { ...options, entries })
        .customDetail,
    ).toBeUndefined();
  });
});

describe('folderPageThroughLinks', () => {
  const entries: FileEntry[] = [
    {
      kind: 'folder',
      path: '.claude/skills/demo',
      size: 0,
      modified: '',
      hasChildren: true,
      link: { target: '../../.agents/skills/demo', broken: false },
    },
    {
      kind: 'folder',
      path: '.claude/skills/gone',
      size: 0,
      modified: '',
      hasChildren: true,
      link: { target: '../../.agents/skills/gone', broken: true },
    },
  ];

  test.each([
    ['.claude/skills/demo', '.agents/skills/demo'],
    ['.claude/skills/demo/references', '.agents/skills/demo/references'],
    ['.claude/skills/gone', '.claude/skills/gone'],
    ['notes', 'notes'],
  ])('the folder page for %s is %s', (path, page) => {
    expect(folderPageThroughLinks(path, entries)).toBe(page);
  });
});
