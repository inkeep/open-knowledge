import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { describe, expect, test } from 'vitest';
import { isReservedBrainStatePath } from './content/managed-doc-enum.ts';
import {
  assertNoSymlinkEscape,
  ContentRootUnavailableError,
  canonicalRelPathForNewTarget,
  isClientPathErrno,
  isContainmentRejection,
  PathContainmentError,
  resolvesIntoPrivateState,
  SymlinkEscapeError,
} from './fs-safety.ts';
import { loggerFactory } from './logger.ts';

describe('containment error family classification', () => {
  test('admits both containment halves and rejects everything else', () => {
    expect(isContainmentRejection(new PathContainmentError('path must be relative'))).toBe(true);
    expect(isContainmentRejection(new SymlinkEscapeError('path resolves outside'))).toBe(true);
    expect(isContainmentRejection(new ContentRootUnavailableError('content dir gone'))).toBe(false);
    expect(isContainmentRejection(new Error('EACCES: permission denied'))).toBe(false);
    expect(isContainmentRejection(undefined)).toBe(false);
  });

  test('client-shaped path errnos are admitted and mechanism faults are not', () => {
    const withCode = (code: string, message = `${code}: failed`): NodeJS.ErrnoException =>
      Object.assign(new Error(message), { code });

    expect(isClientPathErrno(withCode('ENOTDIR'))).toBe(true);
    expect(isClientPathErrno(withCode('ENAMETOOLONG'))).toBe(true);

    expect(isClientPathErrno(withCode('EACCES'))).toBe(false);
    expect(isClientPathErrno(withCode('ENOSPC'))).toBe(false);
    expect(isClientPathErrno(withCode('ENOENT'))).toBe(false);
    expect(isClientPathErrno(new Error('ENOTDIR: not a directory'))).toBe(false);
    expect(isClientPathErrno(withCode('EIO', 'ENOTDIR appears only in the message'))).toBe(false);
    expect(isClientPathErrno(undefined)).toBe(false);
  });

  test('the two classifiers partition: a containment rejection is never a client-path errno', () => {
    const escaping = new SymlinkEscapeError('path resolves outside');
    expect(isContainmentRejection(escaping)).toBe(true);
    expect(isClientPathErrno(escaping)).toBe(false);

    const notDir = Object.assign(new Error('ENOTDIR: failed'), { code: 'ENOTDIR' });
    expect(isClientPathErrno(notDir)).toBe(true);
    expect(isContainmentRejection(notDir)).toBe(false);
  });

  test('a missing content dir throws the non-containment ContentRootUnavailableError', () => {
    const root = mkdtempSync(join(tmpdir(), 'fs-safety-'));
    try {
      const missingAnchor = join(root, 'never-created');
      let caught: unknown;
      try {
        assertNoSymlinkEscape(join(missingAnchor, 'doc.md'), missingAnchor);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ContentRootUnavailableError);
      expect(isContainmentRejection(caught)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('an out-of-root symlink throws the containment SymlinkEscapeError', () => {
    const root = mkdtempSync(join(tmpdir(), 'fs-safety-'));
    try {
      const contentDir = join(root, 'content');
      const outside = join(root, 'outside');
      mkdirSync(contentDir);
      mkdirSync(outside);
      symlinkSync(outside, join(contentDir, 'esc'), 'dir');
      let caught: unknown;
      try {
        assertNoSymlinkEscape(join(contentDir, 'esc', 'doc.md'), contentDir);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(SymlinkEscapeError);
      expect(isContainmentRejection(caught)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('assertNoSymlinkEscape refuses links into private repository state', () => {
  function withRepo(run: (contentDir: string) => void): void {
    const contentDir = mkdtempSync(join(tmpdir(), 'fs-safety-private-'));
    try {
      for (const dir of ['.ok/local', '.ok/templates', '.git', 'notes', 'shared', 'docs/.ok']) {
        mkdirSync(join(contentDir, dir), { recursive: true });
      }
      writeFileSync(join(contentDir, '.ok/local/principal.json'), '{"secret":true}');
      writeFileSync(join(contentDir, '.ok/config.yml'), '');
      writeFileSync(join(contentDir, '.ok/templates/t.md'), '# T');
      writeFileSync(join(contentDir, '.git/config'), '[core]');
      writeFileSync(join(contentDir, 'shared/a.md'), '# A');
      run(contentDir);
    } finally {
      rmSync(contentDir, { recursive: true, force: true });
    }
  }

  const refusal = (path: string, contentDir: string): unknown => {
    try {
      assertNoSymlinkEscape(path, contentDir);
      return null;
    } catch (e) {
      return e;
    }
  };

  test.each([
    [
      'a file link to machine-local state',
      'notes/leak.md',
      '../.ok/local/principal.json',
      'notes/leak.md',
    ],
    ['a file link to the git config', 'notes/cfg.md', '../.git/config', 'notes/cfg.md'],
    ['a link to the config dir itself', 'notes/ok', '../.ok', 'notes/ok'],
    [
      'a descent into .git through a link to the root',
      'notes/root',
      '..',
      'notes/root/.git/config',
    ],
    ['a new file under a link into .git', 'notes/hooks', '../.git', 'notes/hooks/new.md'],
  ])('%s is refused', (_label, link, target, requested) => {
    withRepo((contentDir) => {
      symlinkSync(target, join(contentDir, link));
      const caught = refusal(join(contentDir, requested), contentDir);
      expect(caught).toBeInstanceOf(SymlinkEscapeError);
      expect(isContainmentRejection(caught)).toBe(true);
    });
  });

  test.each([
    ['the config file', '.ok/config.yml'],
    ['the templates dir', '.ok/templates'],
    ['a nested folder config dir', 'docs/.ok'],
    ['a missing nested folder config dir', 'notes/.ok'],
  ])('direct access to %s still passes', (_label, requested) => {
    withRepo((contentDir) => {
      expect(refusal(join(contentDir, requested), contentDir)).toBeNull();
    });
  });

  test('in-root links to ordinary content still pass', () => {
    withRepo((contentDir) => {
      symlinkSync('../shared/a.md', join(contentDir, 'notes/alias.md'));
      symlinkSync('../shared', join(contentDir, 'notes/shared-dir'));
      expect(refusal(join(contentDir, 'notes/alias.md'), contentDir)).toBeNull();
      expect(refusal(join(contentDir, 'notes/shared-dir/a.md'), contentDir)).toBeNull();
    });
  });

  test("a symlinked folder's own config dir classifies like the folder it links to", () => {
    withRepo((contentDir) => {
      symlinkSync('../docs', join(contentDir, 'notes/docs-link'));
      expect(refusal(join(contentDir, 'notes/docs-link/.ok'), contentDir)).toBeNull();
      expect(
        refusal(join(contentDir, 'notes/docs-link/.ok/frontmatter.yml'), contentDir),
      ).toBeNull();
    });
  });

  test('a link whose own target is a config dir stays refused', () => {
    withRepo((contentDir) => {
      symlinkSync('../docs/.ok', join(contentDir, 'notes/cfg'));
      expect(refusal(join(contentDir, 'notes/cfg'), contentDir)).toBeInstanceOf(SymlinkEscapeError);
    });
  });
});

describe('resolvesIntoPrivateState folds the spellings a filesystem resolves to', () => {
  const root = '/content';
  const reaches = (requested: string, canonical: string): boolean =>
    resolvesIntoPrivateState(`${root}/${requested}`, `${root}/${canonical}`, root);

  test.each([
    ['the git dir', '.git/config'],
    ['a case variant of the git dir', '.GIT/config'],
    ['a case variant of the OK dir', '.OK/local/principal.json'],
    ['a trailing-dot spelling of the git dir', '.git./config'],
    ['an HFS-ignorable spelling of the git dir', '.g\u200cit/config'],
    ['an 8.3 short name of the git dir', 'GIT~1/config'],
    ['a stream-suffixed spelling of the git dir', '.git::$INDEX_ALLOCATION/config'],
    ['an 8.3 short name of the OK dir', 'OK3A7F~1/local/principal.json'],
    ['an 8.3 short name of the renamed config dir', 'OPEN-K~1/local/server.lock'],
    ['an 8.3 short name of the dotless config dir', 'OPENKN~1/local/server.lock'],
    ['a hashed 8.3 short name of a long config dir', 'OPB2C4~5/local/server.lock'],
    ['the retired hyphenated config dir', '.open-knowledge/local/state.json'],
    ['a nested git dir', 'sub/.git/config'],
    ["the released app's credential file", '.ok/auth.yml'],
    ["the renamed beta product's credential file", '.openknowledge-beta/auth.yml'],
    ["the released app's secrets file", '.ok/secrets.yml'],
  ])('a link resolving into %s is refused', (_label, canonical) => {
    expect(reaches('notes/leak.md', canonical)).toBe(true);
  });

  test.each([
    ['ordinary content', 'notes/leak.md', 'shared/a.md'],
    ['an 8.3 short name of an ordinary folder', 'notes/leak.md', 'SHARED~1/a.md'],
    ['template content under the config dir', 'notes/leak.md', '.ok/templates/t.md'],
    ['a path that resolved to itself', '.ok/local/principal.json', '.ok/local/principal.json'],
    ['a linked folder reaching its own config dir', 'notes/docs-link/.ok', 'docs/.ok'],
  ])('a link resolving to %s passes', (_label, requested, canonical) => {
    expect(reaches(requested, canonical)).toBe(false);
  });
});

describe('canonicalRelPathForNewTarget', () => {
  const log = loggerFactory.getLogger('test');
  const errno = (code: string): NodeJS.ErrnoException => {
    const e = new Error(`${code}: injected`) as NodeJS.ErrnoException;
    e.code = code;
    return e;
  };

  test('ascends past a missing leaf and canonicalizes through a symlinked ancestor', () => {
    const realpath = ((p: string): string => {
      if (p === '/c') return '/c';
      if (p === '/c/sneaky') return '/c/.openknowledge';
      throw errno('ENOENT');
    }) as unknown as typeof import('node:fs').realpathSync;
    expect(canonicalRelPathForNewTarget('/c/sneaky/phantom.md', '/c', log, realpath)).toBe(
      '.openknowledge/phantom.md',
    );
  });

  test('falls back to the lexical relative path on a raw realpath errno', () => {
    const realpath = ((): string => {
      throw errno('EACCES');
    }) as unknown as typeof import('node:fs').realpathSync;
    expect(canonicalRelPathForNewTarget('/c/notes/x.md', '/c', log, realpath)).toBe('notes/x.md');
  });

  test('falls back to the lexical relative path when ENOENT reaches the filesystem root', () => {
    const realpath = ((): string => {
      throw errno('ENOENT');
    }) as unknown as typeof import('node:fs').realpathSync;
    expect(canonicalRelPathForNewTarget('/c/a/b/x.md', '/c', log, realpath)).toBe('a/b/x.md');
  });

  test('win32: a symlinked-ancestor result still satisfies the /-split consumer', () => {
    const realpath = ((p: string): string => {
      if (p === 'C:\\c') return 'C:\\c';
      if (p === 'C:\\c\\sneaky') return 'C:\\c\\.openknowledge';
      throw errno('ENOENT');
    }) as unknown as typeof import('node:fs').realpathSync;
    const out = canonicalRelPathForNewTarget('C:\\c\\sneaky\\phantom.md', 'C:\\c', log, realpath, {
      join: win32.join,
      relative: win32.relative,
      dirname: win32.dirname,
      sep: win32.sep,
    });
    expect(out).toBe('.openknowledge/phantom.md');
    expect(isReservedBrainStatePath(out)).toBe(true);
  });

  test('win32: the raw-errno lexical fallback is also /-normalized', () => {
    const realpath = ((): string => {
      throw errno('EACCES');
    }) as unknown as typeof import('node:fs').realpathSync;
    const out = canonicalRelPathForNewTarget(
      'C:\\c\\.openknowledge\\x.md',
      'C:\\c',
      log,
      realpath,
      {
        join: win32.join,
        relative: win32.relative,
        dirname: win32.dirname,
        sep: win32.sep,
      },
    );
    expect(out).toBe('.openknowledge/x.md');
    expect(isReservedBrainStatePath(out)).toBe(true);
  });

  test('win32: the ENOENT-to-filesystem-root fallback is also /-normalized', () => {
    const realpath = ((): string => {
      throw errno('ENOENT');
    }) as unknown as typeof import('node:fs').realpathSync;
    const out = canonicalRelPathForNewTarget(
      'C:\\c\\.openknowledge\\deep\\x.md',
      'C:\\c',
      log,
      realpath,
      {
        join: win32.join,
        relative: win32.relative,
        dirname: win32.dirname,
        sep: win32.sep,
      },
    );
    expect(out).toBe('.openknowledge/deep/x.md');
    expect(isReservedBrainStatePath(out)).toBe(true);
  });
});
