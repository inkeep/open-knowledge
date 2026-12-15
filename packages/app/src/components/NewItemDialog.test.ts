import { describe, expect, test } from 'vitest';

import {
  composeNewItemPath,
  ensureMdExtension,
  isNewItemShortcut,
  validatePath,
} from './NewItemDialog';

describe('validatePath', () => {
  test('rejects empty / whitespace-only', () => {
    expect(validatePath('')).toBe('empty');
    expect(validatePath('   ')).toBe('empty');
  });

  test('rejects "..', () => {
    expect(validatePath('foo/../bar.md')).toBe('dotdot');
    expect(validatePath('..')).toBe('dotdot');
  });

  test('rejects leading /', () => {
    expect(validatePath('/abs.md')).toBe('leading-slash');
  });

  test('rejects backslashes', () => {
    expect(validatePath('a\\b.md')).toBe('backslash');
  });

  test('rejects null bytes', () => {
    expect(validatePath('a\0b.md')).toBe('null-byte');
  });

  test('accepts regular names', () => {
    expect(validatePath('notes.md')).toBeNull();
    expect(validatePath('docs/nested.md')).toBeNull();
    expect(validatePath('my-page')).toBeNull();
  });
});

describe('ensureMdExtension', () => {
  test('appends .md when missing', () => {
    expect(ensureMdExtension('foo')).toBe('foo.md');
  });
  test('leaves .md in place', () => {
    expect(ensureMdExtension('foo.md')).toBe('foo.md');
  });
  test('leaves .mdx in place (first-class admission)', () => {
    expect(ensureMdExtension('foo.mdx')).toBe('foo.mdx');
  });
  test('does not double-append', () => {
    expect(ensureMdExtension('foo.md')).toBe('foo.md');
  });
  test('preserves an already-qualified extension like .md.md', () => {
    expect(ensureMdExtension('foo.md.md')).toBe('foo.md.md');
  });
});

describe('composeNewItemPath — kind=file', () => {
  test('root: fileName only', () => {
    expect(composeNewItemPath({ kind: 'file', initialDir: '', fileName: 'note.md' })).toBe(
      'note.md',
    );
  });

  test('root: auto-appends .md', () => {
    expect(composeNewItemPath({ kind: 'file', initialDir: '', fileName: 'my-note' })).toBe(
      'my-note.md',
    );
  });

  test('subdir: joins with slash', () => {
    expect(composeNewItemPath({ kind: 'file', initialDir: 'docs', fileName: 'guide.md' })).toBe(
      'docs/guide.md',
    );
  });

  test('trims fileName whitespace', () => {
    expect(composeNewItemPath({ kind: 'file', initialDir: 'docs', fileName: '  guide  ' })).toBe(
      'docs/guide.md',
    );
  });

  test('nested dir', () => {
    expect(composeNewItemPath({ kind: 'file', initialDir: 'a/b/c', fileName: 'leaf.md' })).toBe(
      'a/b/c/leaf.md',
    );
  });

  test('explicit .mdx via fileExtension state produces a .mdx path', () => {
    expect(
      composeNewItemPath({
        kind: 'file',
        initialDir: '',
        fileName: 'component',
        fileExtension: '.mdx',
      }),
    ).toBe('component.mdx');
  });

  test('typed-in extension wins over fileExtension state (Finder-like)', () => {
    expect(
      composeNewItemPath({
        kind: 'file',
        initialDir: '',
        fileName: 'foo.mdx',
        fileExtension: '.md',
      }),
    ).toBe('foo.mdx');
  });

  test.each([
    ['test.py', 'test.py'],
    ['flow.mmd', 'flow.mmd'],
    ['board.excalidraw', 'board.excalidraw'],
    ['config.YAML', 'config.YAML'],
  ])('a typed name %s with a known text extension keeps its name, %s', (fileName, path) => {
    expect(composeNewItemPath({ kind: 'file', initialDir: '', fileName })).toBe(path);
  });

  test.each([
    ['notes', 'notes.md'],
    ['notes.md', 'notes.md'],
    ['Release v1.2', 'Release v1.2.md'],
    ['v2.final', 'v2.final.md'],
    ['Meeting 10.22 notes', 'Meeting 10.22 notes.md'],
    ['.gitignore', '.gitignore.md'],
    ['Makefile', 'Makefile.md'],
    ['arch.svg', 'arch.svg.md'],
  ])('a typed name %s without a known text extension becomes the page %s', (fileName, path) => {
    expect(composeNewItemPath({ kind: 'file', initialDir: '', fileName })).toBe(path);
  });

  test('a known text extension keeps its name whatever the fileExtension state', () => {
    expect(
      composeNewItemPath({
        kind: 'file',
        initialDir: 'tools',
        fileName: 'test.py',
        fileExtension: '.mdx',
      }),
    ).toBe('tools/test.py');
  });

  test('fileExtension defaults to .md when omitted (backward-compat)', () => {
    expect(composeNewItemPath({ kind: 'file', initialDir: '', fileName: 'bare' })).toBe('bare.md');
  });
});

describe('composeNewItemPath — kind=folder (composite)', () => {
  test('root: folder + first file', () => {
    expect(
      composeNewItemPath({
        kind: 'folder',
        initialDir: '',
        folderName: 'proj',
        fileName: 'index.md',
      }),
    ).toBe('proj/index.md');
  });

  test('nested: dir + folder + first file', () => {
    expect(
      composeNewItemPath({
        kind: 'folder',
        initialDir: 'docs',
        folderName: 'guides',
        fileName: 'index.md',
      }),
    ).toBe('docs/guides/index.md');
  });

  test('auto .md on first file', () => {
    expect(
      composeNewItemPath({
        kind: 'folder',
        initialDir: 'docs',
        folderName: 'guides',
        fileName: 'home',
      }),
    ).toBe('docs/guides/home.md');
  });

  test('trims folder and file names', () => {
    expect(
      composeNewItemPath({
        kind: 'folder',
        initialDir: 'docs',
        folderName: '  guides  ',
        fileName: '  home  ',
      }),
    ).toBe('docs/guides/home.md');
  });
});

describe('isNewItemShortcut', () => {
  const base = { metaKey: false, ctrlKey: false, altKey: false, key: 'n', code: 'KeyN' };

  test('Cmd+N on BODY matches', () => {
    expect(
      isNewItemShortcut(
        {
          ...base,
          metaKey: true,
          target: { tagName: 'BODY' },
        },
        'mac',
      ),
    ).toBe(true);
  });

  test('Ctrl+N on BODY matches on Windows/Linux', () => {
    expect(
      isNewItemShortcut(
        {
          ...base,
          ctrlKey: true,
          target: { tagName: 'BODY' },
        },
        'windowsLinux',
      ),
    ).toBe(true);
  });

  test('Ctrl+Alt+N browser fallback still matches', () => {
    expect(
      isNewItemShortcut({
        ...base,
        ctrlKey: true,
        altKey: true,
        target: { tagName: 'DIV' },
      }),
    ).toBe(true);
  });

  test('Cmd+Alt+N browser fallback still matches', () => {
    expect(
      isNewItemShortcut({
        ...base,
        metaKey: true,
        altKey: true,
        key: 'Dead',
        target: { tagName: 'BODY' },
      }),
    ).toBe(true);
  });

  test('uppercase key value still matches when Shift is not held', () => {
    expect(
      isNewItemShortcut(
        {
          ...base,
          metaKey: true,
          key: 'N',
          target: { tagName: 'BODY' },
        },
        'mac',
      ),
    ).toBe(true);
  });

  test('does not match Cmd+Shift+N because New Folder owns that shortcut', () => {
    expect(
      isNewItemShortcut(
        {
          ...base,
          metaKey: true,
          shiftKey: true,
          key: 'N',
          target: { tagName: 'BODY' },
        },
        'mac',
      ),
    ).toBe(false);
  });

  test('blocked when target is INPUT', () => {
    expect(
      isNewItemShortcut({
        ...base,
        metaKey: true,
        target: { tagName: 'INPUT' },
      }),
    ).toBe(false);
  });

  test('blocked when target is TEXTAREA', () => {
    expect(
      isNewItemShortcut({
        ...base,
        ctrlKey: true,
        target: { tagName: 'TEXTAREA' },
      }),
    ).toBe(false);
  });

  test('blocked when target is contenteditable', () => {
    expect(
      isNewItemShortcut({
        ...base,
        metaKey: true,
        target: { tagName: 'DIV', isContentEditable: true },
      }),
    ).toBe(false);
  });

  test('does not match without Cmd/Ctrl', () => {
    expect(
      isNewItemShortcut({
        ...base,
        altKey: true,
        key: 'n',
        target: { tagName: 'BODY' },
      }),
    ).toBe(false);
  });

  test('does not match other keys', () => {
    expect(
      isNewItemShortcut({
        ...base,
        metaKey: true,
        altKey: true,
        key: 'm',
        code: 'KeyM',
        target: { tagName: 'BODY' },
      }),
    ).toBe(false);
  });

  test('tolerates null target', () => {
    expect(
      isNewItemShortcut({
        ...base,
        metaKey: true,
        altKey: true,
        target: null,
      }),
    ).toBe(true);
  });
});
