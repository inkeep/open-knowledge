import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  classifyDiskEntry,
  type DiskLinkFs,
  linkTargetInFolder,
  NODE_DISK_LINK_FS,
  removeDiskLink,
  writeDiskLink,
} from './disk-links.ts';
import { WriteEscapeError } from './folder-escape.ts';
import { contentFingerprint } from './managed-copies.ts';

let base: string;
let root: string;
let outside: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-disk-links-')));
  root = join(base, 'folder');
  outside = join(base, 'outside');
  mkdirSync(join(root, '.agents', 'skills', 'pdf'), { recursive: true });
  writeFileSync(join(root, '.agents', 'skills', 'pdf', 'SKILL.md'), '# pdf\n');
  mkdirSync(join(root, '.claude'));
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs', 'a.md'), '# a\n');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.md'), 'secret\n');
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function link(target: string, relPath: string): void {
  symlinkSync(target, join(root, relPath));
}

function recordingFs(): { fs: DiskLinkFs; read: string[] } {
  const read: string[] = [];
  return {
    read,
    fs: {
      ...NODE_DISK_LINK_FS,
      lstat: (path) => {
        read.push(path);
        return NODE_DISK_LINK_FS.lstat(path);
      },
      readlink: (path) => {
        read.push(path);
        return NODE_DISK_LINK_FS.readlink(path);
      },
    },
  };
}

describe('classifying an entry of the bound folder', () => {
  test('a relative link to a folder inside the folder is a link with its target text and a folder target', () => {
    link('../.agents/skills', '.claude/skills');

    expect(classifyDiskEntry(root, '.claude/skills')).toEqual({
      kind: 'link',
      target: '../.agents/skills',
      diskTarget: join('..', '.agents', 'skills'),
      targetKind: 'folder',
      fileId: String(lstatSync(join(root, '.claude/skills'), { bigint: true }).ino),
    });
  });

  test('a link to a page is a link with a file target, and a link whose target is missing is a link with an unknown target', () => {
    link('docs/a.md', 'top.md');
    link('not-yet', 'dangling');

    expect(classifyDiskEntry(root, 'top.md')).toMatchObject({
      kind: 'link',
      target: 'docs/a.md',
      targetKind: 'file',
    });
    expect(classifyDiskEntry(root, 'dangling')).toMatchObject({
      kind: 'link',
      target: 'not-yet',
      targetKind: 'unknown',
    });
  });

  test('a file and a folder are not links, and a missing path or a path reached through a folder link is absent', () => {
    link('../docs', '.claude/docs');

    expect(classifyDiskEntry(root, 'docs/a.md')).toEqual({ kind: 'not-link' });
    expect(classifyDiskEntry(root, 'docs')).toEqual({ kind: 'not-link' });
    expect(classifyDiskEntry(root, 'missing.md')).toEqual({ kind: 'absent' });
    expect(classifyDiskEntry(root, '.claude/docs/a.md')).toEqual({ kind: 'absent' });
  });

  test('an absolute link target under the bound folder becomes text relative to the link’s own folder', () => {
    link(join(root, '.agents', 'skills'), '.claude/skills');
    link(join(root, 'docs', 'a.md'), 'docs/b.md');

    expect(classifyDiskEntry(root, '.claude/skills')).toMatchObject({
      kind: 'link',
      target: '../.agents/skills',
      diskTarget: join(root, '.agents', 'skills'),
      targetKind: 'folder',
    });
    expect(classifyDiskEntry(root, 'docs/b.md')).toMatchObject({ kind: 'link', target: 'a.md' });
  });

  test('a link that leaves the folder, directly or through another link, is outside and nothing outside the folder is read', () => {
    link('../outside', 'up');
    link(outside, 'absolute');
    link(join(outside, 'secret.md'), 'docs/secret.md');
    link('up/secret.md', 'through-link.md');
    link('docs/../../outside', 'climbs');
    const { fs, read } = recordingFs();

    for (const [relPath, diskTarget] of [
      ['up', '../outside'],
      ['absolute', outside],
      ['docs/secret.md', join(outside, 'secret.md')],
      ['through-link.md', 'up/secret.md'],
      ['climbs', 'docs/../../outside'],
    ] as const) {
      expect(classifyDiskEntry(root, relPath, fs)).toEqual({
        kind: 'outside',
        diskTarget: diskTarget.replaceAll('/', sep),
      });
    }
    expect(read).toContain(join(root, 'up'));
    expect(read.filter((path) => !path.startsWith(`${root}${sep}`))).toEqual([]);
  });

  test('links that point at each other, at themselves or into themselves are loops', () => {
    link('b', 'a');
    link('a', 'b');
    link('self', 'self');
    link('into/child', 'into');

    expect(classifyDiskEntry(root, 'a')).toEqual({ kind: 'loop', diskTarget: 'b' });
    expect(classifyDiskEntry(root, 'self')).toEqual({ kind: 'loop', diskTarget: 'self' });
    expect(classifyDiskEntry(root, 'into')).toEqual({
      kind: 'loop',
      diskTarget: join('into', 'child'),
    });
  });

  test('an entry lstat reports as a link whose target cannot be read stays a plain entry', () => {
    link('docs', 'reparse-point');
    const fs: DiskLinkFs = {
      ...NODE_DISK_LINK_FS,
      readlink: (path) => {
        if (path === join(root, 'reparse-point')) {
          throw Object.assign(new Error('not a link'), { code: 'EINVAL' });
        }
        return NODE_DISK_LINK_FS.readlink(path);
      },
    };

    expect(classifyDiskEntry(root, 'reparse-point', fs)).toEqual({ kind: 'not-link' });
    expect(classifyDiskEntry(root, 'reparse-point')).toMatchObject({ kind: 'link' });
  });

  test('a link whose target cannot be read for an I/O error is not read as a plain entry', () => {
    link('.agents/skills', '.claude/skills');
    const ioError = Object.assign(new Error('i/o error'), { code: 'EIO' });
    const failing: DiskLinkFs = {
      ...NODE_DISK_LINK_FS,
      readlink: () => {
        throw ioError;
      },
    };

    expect(classifyDiskEntry(root, '.claude/skills', failing)).toEqual({
      kind: 'unreadable',
      error: ioError,
    });
  });

  test('a link removed between lstat and readlink is absent', () => {
    link('.agents/skills', '.claude/skills');
    const vanishing: DiskLinkFs = {
      ...NODE_DISK_LINK_FS,
      readlink: () => {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      },
    };

    expect(classifyDiskEntry(root, '.claude/skills', vanishing)).toEqual({ kind: 'absent' });
  });
});

describe('classifying a path a folder event names', () => {
  test.skipIf(process.platform === 'win32')(
    'a path under a folder the daemon cannot read is unreadable, and a readable link beside that folder is still a link',
    () => {
      mkdirSync(join(root, 'locked', 'inner'), { recursive: true });
      link('docs', 'docs-link');
      chmodSync(join(root, 'locked'), 0o000);
      try {
        expect(classifyDiskEntry(root, 'locked/inner')).toMatchObject({
          kind: 'unreadable',
          error: { code: 'EACCES' },
        });
        expect(classifyDiskEntry(root, 'docs-link')).toMatchObject({
          kind: 'link',
          target: 'docs',
        });
      } finally {
        chmodSync(join(root, 'locked'), 0o755);
      }
    },
  );
});

describe('turning a disk link target into a row target', () => {
  test('on Windows an absolute target under the bound folder, in any letter case, becomes forward-slash text relative to the link', () => {
    expect(
      linkTargetInFolder(
        'c:\\work\\ROOT\\.agents\\skills',
        '.claude/skills',
        'C:\\Work\\Root',
        true,
      ),
    ).toBe('../.agents/skills');
    expect(linkTargetInFolder('C:\\Work\\Root\\docs', 'notes', 'C:\\Work\\Root', true)).toBe(
      'docs',
    );
  });

  test('on Windows backslash separators in a relative target become forward slashes', () => {
    expect(
      linkTargetInFolder('..\\.agents\\skills', '.claude/skills', 'C:\\Work\\Root', true),
    ).toBe('../.agents/skills');
  });

  test('on Windows a target outside the bound folder or on another drive is outside', () => {
    expect(linkTargetInFolder('C:\\Work\\Other', 'notes', 'C:\\Work\\Root', true)).toBe(null);
    expect(linkTargetInFolder('D:\\Work\\Root\\docs', 'notes', 'C:\\Work\\Root', true)).toBe(null);
    expect(linkTargetInFolder('..\\..\\x', 'a/notes', 'C:\\Work\\Root', true)).toBe(null);
  });

  test('a Windows drive target is outside on every system, and a drive-relative target is outside on Windows', () => {
    expect(
      linkTargetInFolder('C:/Users/x/.ssh/id_ed25519', 'notes/key.md', '/work/root', false),
    ).toBe(null);
    expect(linkTargetInFolder('c:id_ed25519', 'notes/key.md', '/work/root', false)).toBe(null);
    expect(linkTargetInFolder('C:id_ed25519', 'notes/key.md', 'C:\\Work\\Root', true)).toBe(null);
  });
});

describe('writing a link to disk', () => {
  function typedFs(): { fs: DiskLinkFs; types: string[] } {
    const types: string[] = [];
    return {
      types,
      fs: {
        ...NODE_DISK_LINK_FS,
        symlink: (target, path, type) => {
          types.push(type);
          NODE_DISK_LINK_FS.symlink(target, path, type);
        },
      },
    };
  }

  test('a folder link is written with the row target as its text, typed as a folder, and reads back as the same link', () => {
    const { fs, types } = typedFs();

    const written = writeDiskLink(root, '.claude/skills', '../.agents/skills', fs);

    expect(readlinkSync(join(root, '.claude/skills'))).toBe(join('..', '.agents', 'skills'));
    expect(types).toEqual(['dir']);
    expect(written).toEqual({
      diskForm: 'symlink',
      diskTarget: join('..', '.agents', 'skills'),
      diskType: 'dir',
      fileId: String(lstatSync(join(root, '.claude/skills'), { bigint: true }).ino),
    });
    expect(classifyDiskEntry(root, '.claude/skills')).toMatchObject({
      kind: 'link',
      target: '../.agents/skills',
      diskTarget: written.diskTarget,
      targetKind: 'folder',
    });
  });

  test('a link to a page or to a missing target is typed as a file, from what is on disk now', () => {
    const { fs, types } = typedFs();

    writeDiskLink(root, 'top.md', 'docs/a.md', fs);
    writeDiskLink(root, '.claude/later', '../.agents/later', fs);
    mkdirSync(join(root, '.agents', 'later'));
    writeDiskLink(root, '.claude/now', '../.agents/later', fs);

    expect(readlinkSync(join(root, '.claude/later'))).toBe(join('..', '.agents', 'later'));
    expect(types).toEqual(['file', 'file', 'dir']);
  });

  test('a link whose folders do not exist yet is written after creating them inside the folder', () => {
    const written = writeDiskLink(root, 'deep/er/skills', '../../.agents/skills');

    expect(lstatSync(join(root, 'deep/er')).isDirectory()).toBe(true);
    expect(readlinkSync(join(root, 'deep/er/skills'))).toBe(join('..', '..', '.agents', 'skills'));
    expect(written.diskType).toBe('dir');
  });

  test('a link whose folder is reached through a link is refused and nothing is written there', () => {
    link('../outside', 'escape');

    expect(() => writeDiskLink(root, 'escape/planted', 'docs')).toThrow(WriteEscapeError);
    expect(lstatSync(join(outside, 'planted'), { throwIfNoEntry: false })).toBe(undefined);
  });

  test('a row target that is absolute on any supported system is refused before anything is written', () => {
    const calls: string[] = [];
    const fs: DiskLinkFs = {
      ...NODE_DISK_LINK_FS,
      mkdir: (path) => {
        calls.push(`mkdir ${path}`);
        NODE_DISK_LINK_FS.mkdir(path);
      },
      symlink: (target, path, type) => {
        calls.push(`symlink ${target}`);
        NODE_DISK_LINK_FS.symlink(target, path, type);
      },
    };

    for (const target of ['C:/Users/x/.ssh/id_ed25519', 'C:id_ed25519'])
      expect(() => writeDiskLink(root, 'notes/key.md', target, fs), target).toThrow(
        WriteEscapeError,
      );
    expect(calls).toEqual([]);
    expect(lstatSync(join(root, 'notes'), { throwIfNoEntry: false })).toBe(undefined);
  });

  test('a folder link refused as a symlink is written as a junction to its absolute path and reads back as the same link', () => {
    const types: string[] = [];
    const fs: DiskLinkFs = {
      ...NODE_DISK_LINK_FS,
      symlink: (target, path, type) => {
        types.push(type);
        if (type !== 'junction')
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        NODE_DISK_LINK_FS.symlink(target, path, type);
      },
    };

    const written = writeDiskLink(root, '.claude/skills', '../.agents/skills', fs);

    expect(types).toEqual(['dir', 'junction']);
    expect(written).toEqual({
      diskForm: 'junction',
      diskTarget: readlinkSync(join(root, '.claude', 'skills')),
      diskType: 'dir',
      fileId: String(lstatSync(join(root, '.claude', 'skills'), { bigint: true }).ino),
    });
    expect(isAbsolute(written.diskTarget)).toBe(true);
    expect(classifyDiskEntry(root, '.claude/skills')).toMatchObject({
      kind: 'link',
      target: '../.agents/skills',
      diskTarget: written.diskTarget,
      targetKind: 'folder',
    });
    expect(readFileSync(join(root, '.claude', 'skills', 'pdf', 'SKILL.md'), 'utf8')).toBe(
      '# pdf\n',
    );
  });

  function refusing(refused: (type: string) => boolean): { fs: DiskLinkFs; types: string[] } {
    const types: string[] = [];
    return {
      types,
      fs: {
        ...NODE_DISK_LINK_FS,
        symlink: (target, path, type) => {
          types.push(type);
          if (refused(type))
            throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
          NODE_DISK_LINK_FS.symlink(target, path, type);
        },
      },
    };
  }

  test('a file link refused as a symlink is written as a managed copy holding the target content', () => {
    const { fs, types } = refusing((type) => type !== 'junction');

    const written = writeDiskLink(root, 'top.md', 'docs/a.md', fs);

    expect(types).toEqual(['file']);
    const copy = lstatSync(join(root, 'top.md'), { bigint: true });
    expect(copy.isFile()).toBe(true);
    expect(readFileSync(join(root, 'top.md'), 'utf8')).toBe('# a\n');
    expect(written).toEqual({
      diskForm: 'managed-copy',
      diskTarget: contentFingerprint(root, 'docs/a.md'),
      diskType: 'file',
      fileId: String(copy.ino),
    });
    expect(classifyDiskEntry(root, 'top.md')).toEqual({ kind: 'not-link' });
  });

  test('a folder link refused as a symlink and as a junction is written as a managed copy of the folder', () => {
    const { fs, types } = refusing(() => true);
    symlinkSync('pdf', join(root, '.agents', 'skills', 'alias'));

    const written = writeDiskLink(root, '.claude/skills', '../.agents/skills', fs);

    expect(types).toEqual(['dir', 'junction']);
    expect(lstatSync(join(root, '.claude', 'skills')).isDirectory()).toBe(true);
    expect(readFileSync(join(root, '.claude', 'skills', 'pdf', 'SKILL.md'), 'utf8')).toBe(
      '# pdf\n',
    );
    expect(lstatSync(join(root, '.claude', 'skills', 'alias'), { throwIfNoEntry: false })).toBe(
      undefined,
    );
    expect(written).toMatchObject({
      diskForm: 'managed-copy',
      diskTarget: contentFingerprint(root, '.agents/skills'),
      diskType: 'dir',
    });
  });

  test('a symlink call that fails for another reason surfaces its error and leaves nothing at the path', () => {
    const fs: DiskLinkFs = {
      ...NODE_DISK_LINK_FS,
      symlink: () => {
        throw Object.assign(new Error('i/o error'), { code: 'EIO' });
      },
    };

    expect(() => writeDiskLink(root, '.claude/skills', '../.agents/skills', fs)).toThrow(
      expect.objectContaining({ code: 'EIO' }),
    );
    expect(classifyDiskEntry(root, '.claude/skills')).toEqual({ kind: 'absent' });
  });
});

describe('removing a link from disk', () => {
  test('removing a folder link removes only the link, and its target keeps every file', () => {
    link('../.agents/skills', '.claude/skills');

    expect(removeDiskLink(root, '.claude/skills')).toBe('removed');

    expect(lstatSync(join(root, '.claude/skills'), { throwIfNoEntry: false })).toBe(undefined);
    expect(readFileSync(join(root, '.agents', 'skills', 'pdf', 'SKILL.md'), 'utf8')).toBe(
      '# pdf\n',
    );
  });

  test('a dangling link is removed, a real folder is left alone, and a missing path is absent', () => {
    link('not-yet', 'dangling');

    expect(removeDiskLink(root, 'dangling')).toBe('removed');
    expect(removeDiskLink(root, 'docs')).toBe('not-link');
    expect(readFileSync(join(root, 'docs', 'a.md'), 'utf8')).toBe('# a\n');
    expect(removeDiskLink(root, 'dangling')).toBe('absent');
  });

  test('a path reached through a folder link is absent and the linked file stays', () => {
    link('../outside', 'escape');

    expect(removeDiskLink(root, 'escape/secret.md')).toBe('absent');
    expect(readFileSync(join(outside, 'secret.md'), 'utf8')).toBe('secret\n');
  });
});
