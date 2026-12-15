import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { type FileHandle, lstat, open, readlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { pathFold, type RelPath } from './asset-model.ts';
import { resolveDiskSpelling } from './disk-spelling.ts';
import {
  type DocReadFs,
  DocReadUnstableError,
  docReadFlags,
  locateDocTarget,
  openContainedFile,
  readContainedChunks,
  realpathNativeOrJs,
  resolveDocTarget,
  resolveDocTargetWithin,
} from './doc-target.ts';
import { createFolderScope } from './folder-scope.ts';

const NFC = 'café';
const NFD = 'café';

const SECRET = '# Secret\n\noutside the bound folder\n';

interface Hooks {
  readonly realpath?: (path: string) => void;
  readonly lstat?: (path: string) => void;
  readonly open?: (path: string) => void;
  readonly handle?: (handle: FileHandle) => FileHandle;
}

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: refused by the test`), { code });
}

function hookedFs(hooks: Hooks): DocReadFs {
  return {
    realpath: async (path) => {
      hooks.realpath?.(path);
      return realpathSync(path);
    },
    lstat: (path) => {
      hooks.lstat?.(path);
      return lstat(path, { bigint: true });
    },
    readlink: (path) => readlink(path),
    open: async (path, flags) => {
      hooks.open?.(path);
      const handle = await open(path, flags);
      return hooks.handle?.(handle) ?? handle;
    },
  };
}

function handleClosingWith(code: string, readCode?: string): (handle: FileHandle) => FileHandle {
  return (handle) =>
    ({
      stat: (options: { bigint: true }) => handle.stat(options),
      readFile: async () => {
        if (readCode !== undefined) throw errno(readCode);
        return handle.readFile();
      },
      close: async () => {
        await handle.close();
        throw errno(code);
      },
    }) as unknown as FileHandle;
}

describe('resolveDocTarget', () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-doc-target-root-')));
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-doc-target-outside-')));
    writeFileSync(join(outside, 'secret.md'), SECRET);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  test('an exclusion saved during the final file check prevents the document byte read', async () => {
    writeFileSync(join(root, 'private.md'), '# Synthetic private bytes\n');
    writeFileSync(join(root, 'control.md'), '# Control\n');
    const scope = createFolderScope(root);
    let checks = 0;
    let reads = 0;
    let closed = false;
    const fs = hookedFs({
      handle: (handle) =>
        new Proxy(handle, {
          get(target, key) {
            if (key === 'stat')
              return async () => {
                const stats = await target.stat({ bigint: true });
                if (++checks === 2) writeFileSync(join(root, '.gitignore'), 'private.md\n');
                return stats;
              };
            if (key === 'readFile')
              return () => {
                reads++;
                return target.readFile();
              };
            if (key === 'close')
              return async () => {
                closed = true;
                await target.close();
              };
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }),
    });
    const assertAdmitted = () => {
      const admission = scope.documentAdmission('private.md');
      if (admission.kind === 'unavailable') throw admission.error;
      if (admission.kind === 'excluded') throw new Error('Excluded before byte read');
    };
    const target = await resolveDocTarget(root, 'private.md', fs, assertAdmitted);
    expect(target).toEqual({ kind: 'undetermined', cause: new Error('Excluded before byte read') });
    expect(reads).toBe(0);
    expect(closed).toBe(true);
    expect(await resolveDocTarget(root, 'control.md')).toMatchObject({
      kind: 'found',
      text: '# Control\n',
    });
  });

  test('a file inside the folder is read with its exact bytes', async () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Note\n')]);
    mkdirSync(join(root, 'notes'));
    writeFileSync(join(root, 'notes', 'note.md'), bytes);

    const target = await resolveDocTarget(root, 'notes/note.md');

    expect(target).toMatchObject({
      kind: 'found',
      diskRelPath: 'notes/note.md',
      absPath: join(root, 'notes', 'note.md'),
      text: '﻿# Note\n',
    });
    expect(target.kind === 'found' && Buffer.from(target.bytes).equals(bytes)).toBe(true);
  });

  test('a missing file and a missing directory are absent', async () => {
    expect(await resolveDocTarget(root, 'missing.md')).toEqual({ kind: 'absent' });
    expect(await resolveDocTarget(root, 'missing/note.md')).toEqual({ kind: 'absent' });
    expect(await locateDocTarget(root, 'missing.md')).toEqual({ kind: 'absent' });
    expect(await locateDocTarget(root, 'missing/note.md')).toEqual({ kind: 'absent' });
  });

  test.skipIf(process.platform !== 'win32').each(['sub\\x.md', 'sub\\..\\x.md'])(
    'Windows path separators cannot identify one directory entry: %j',
    async (relPath) => {
      mkdirSync(join(root, 'sub'));
      writeFileSync(join(root, 'x.md'), '# Root\n');
      writeFileSync(join(root, 'sub', 'x.md'), '# Nested\n');
      expect(existsSync(join(root, relPath))).toBe(true);
      expect(await resolveDiskSpelling(root, relPath)).toEqual({ kind: 'absent' });
      expect(await resolveDocTarget(root, relPath)).toEqual({ kind: 'absent' });
      expect(await openContainedFile(root, relPath)).toEqual({ kind: 'absent' });
    },
  );

  test('a link whose target is gone is still refused, never absent', async () => {
    symlinkSync(join(outside, 'gone.md'), join(root, 'dangling.md'));
    symlinkSync(join(root, 'gone.md'), join(root, 'inner.md'));

    for (const find of [resolveDocTarget, locateDocTarget]) {
      expect(await find(root, 'dangling.md')).toEqual({
        kind: 'refused',
        refusal: 'symlink-escape',
      });
      expect(await find(root, 'inner.md')).toEqual({ kind: 'refused', refusal: 'symlink-alias' });
    }
  });

  test.each(['gone.md', 'missing/nested/gone.md'])(
    'a dangling target through a linked parent is classified by its canonical folder: %s',
    async (target) => {
      symlinkSync(root, join(outside, 'inside'), 'dir');
      symlinkSync(outside, join(root, 'escape'), 'dir');
      symlinkSync(join(outside, 'inside', target), join(root, 'inner.md'));
      symlinkSync(join(root, 'escape', target), join(root, 'outer.md'));

      for (const find of [resolveDocTarget, locateDocTarget, openContainedFile]) {
        expect(await find(root, 'inner.md')).toEqual({ kind: 'refused', refusal: 'symlink-alias' });
        expect(await find(root, 'outer.md')).toEqual({
          kind: 'refused',
          refusal: 'symlink-escape',
        });
      }
    },
  );

  test('a dangling intermediate link cannot establish that its target stays inside', async () => {
    symlinkSync(join(outside, 'gone'), join(root, 'alias'), 'dir');
    symlinkSync(join(root, 'alias', 'nested.md'), join(root, 'inner.md'));

    for (const find of [resolveDocTarget, locateDocTarget, openContainedFile]) {
      expect(await find(root, 'inner.md')).toEqual({ kind: 'refused', refusal: 'symlink-escape' });
    }
  });

  test.skipIf(process.platform === 'win32')(
    'a dangling target expands its linked parent before applying a relative parent step',
    async () => {
      mkdirSync(join(outside, 'nested'));
      symlinkSync(join(outside, 'nested'), join(root, 'escape'), 'dir');
      symlinkSync('escape/../gone.md', join(root, 'inner.md'));

      for (const find of [resolveDocTarget, locateDocTarget, openContainedFile]) {
        expect(await find(root, 'inner.md')).toEqual({
          kind: 'refused',
          refusal: 'symlink-escape',
        });
      }
    },
  );

  test.each(['EACCES', 'EPERM', 'EIO', 'ELOOP'])(
    'a classification probe failing with %s cannot make a dangling link readable or retryable',
    async (code) => {
      const target = join(outside, 'gone.md');
      symlinkSync(target, join(root, 'outer.md'));
      const fs = hookedFs({
        realpath: (path) => {
          if (path === target) throw errno(code);
        },
      });

      for (const find of [resolveDocTarget, locateDocTarget, openContainedFile]) {
        expect(await find(root, 'outer.md', fs)).toEqual({
          kind: 'refused',
          refusal: code === 'ELOOP' ? 'symlink-cycle' : 'symlink-escape',
        });
      }
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a missing parent before a parent step cannot establish containment lexically',
    async () => {
      symlinkSync('missing/../gone.md', join(root, 'inner.md'));
      for (const find of [resolveDocTarget, locateDocTarget, openContainedFile]) {
        expect(await find(root, 'inner.md')).toEqual({
          kind: 'refused',
          refusal: 'symlink-escape',
        });
      }
    },
  );

  test('a denied ancestor type probe keeps a dangling link refused', async () => {
    const target = join(root, 'gone.md');
    symlinkSync(target, join(root, 'outer.md'));
    const fs = hookedFs({
      lstat: (path) => {
        if (path === target) throw errno('EACCES');
      },
    });
    for (const find of [resolveDocTarget, locateDocTarget, openContainedFile]) {
      expect(await find(root, 'outer.md', fs)).toEqual({
        kind: 'refused',
        refusal: 'symlink-escape',
      });
    }
  });

  test('a folder bound through a link reports paths under the folder as it was given', async () => {
    writeFileSync(join(root, 'note.md'), '# Note\n');
    const given = join(outside, 'bound-through-link');
    symlinkSync(root, given);

    expect(await resolveDocTarget(given, 'note.md')).toMatchObject({
      kind: 'found',
      diskRelPath: 'note.md',
      absPath: join(given, 'note.md'),
      text: '# Note\n',
    });
  });

  test('a close that fails never turns into a rejection and keeps the first cause', async () => {
    writeFileSync(join(root, 'note.md'), '# Note\n');

    const readThenCloseFails = await resolveDocTarget(
      root,
      'note.md',
      hookedFs({ handle: handleClosingWith('EBADF') }),
    );
    expect(readThenCloseFails.kind).toBe('undetermined');
    expect(
      readThenCloseFails.kind === 'undetermined' &&
        (readThenCloseFails.cause as NodeJS.ErrnoException).code,
    ).toBe('EBADF');

    const bothFail = await resolveDocTarget(
      root,
      'note.md',
      hookedFs({ handle: handleClosingWith('EBADF', 'EIO') }),
    );
    expect(bothFail.kind).toBe('undetermined');
    expect(bothFail.kind === 'undetermined' && (bothFail.cause as NodeJS.ErrnoException).code).toBe(
      'EIO',
    );
  });

  test('a path that climbs out of the folder is refused without being read', async () => {
    const climb = `../${outside.split('/').at(-1)}/secret.md`;
    expect(await resolveDocTarget(root, climb)).toEqual({
      kind: 'refused',
      refusal: 'path-traversal',
    });
    expect(await resolveDocTarget(root, join(outside, 'secret.md'))).toEqual({
      kind: 'refused',
      refusal: 'path-traversal',
    });
  });

  test('a file linked to a file outside the folder is refused', async () => {
    symlinkSync(join(outside, 'secret.md'), join(root, 'note.md'));
    expect(await resolveDocTarget(root, 'note.md')).toEqual({
      kind: 'refused',
      refusal: 'symlink-escape',
    });
  });

  test('a file under a directory linked outside the folder is refused', async () => {
    symlinkSync(outside, join(root, 'vault'));
    expect(await resolveDocTarget(root, 'vault/secret.md')).toEqual({
      kind: 'refused',
      refusal: 'symlink-escape',
    });
  });

  test('a link to another document inside the folder is refused as an alias', async () => {
    writeFileSync(join(root, 'real.md'), '# Real\n');
    symlinkSync(join(root, 'real.md'), join(root, 'alias.md'));
    expect(await resolveDocTarget(root, 'alias.md')).toEqual({
      kind: 'refused',
      refusal: 'symlink-alias',
    });
  });

  test('a directory at a document path is refused as not a file', async () => {
    mkdirSync(join(root, 'folder.md'));
    expect(await resolveDocTarget(root, 'folder.md')).toEqual({
      kind: 'refused',
      refusal: 'not-a-file',
    });
  });

  test('a symlink loop at the leaf or on the way to it is refused as a cycle', async () => {
    symlinkSync(join(root, 'loop.md'), join(root, 'loop.md'));
    symlinkSync(join(root, 'ring'), join(root, 'ring'));

    expect(await resolveDocTarget(root, 'loop.md')).toEqual({
      kind: 'refused',
      refusal: 'symlink-cycle',
    });
    expect(await resolveDocTarget(root, 'ring/note.md')).toEqual({
      kind: 'refused',
      refusal: 'symlink-cycle',
    });
  });

  test.each([
    { record: 'NFC', disk: 'NFD', asked: NFC, onDisk: NFD },
    { record: 'NFD', disk: 'NFC', asked: NFD, onDisk: NFC },
  ])('a $record record finds its $disk file on disk', async ({ asked, onDisk }) => {
    mkdirSync(join(root, onDisk));
    writeFileSync(join(root, onDisk, `${onDisk}.md`), '# Café\n');

    const target = await resolveDocTarget(root, `${asked}/${asked}.md`);

    expect(target).toMatchObject({ kind: 'found', text: '# Café\n' });
    const diskRelPath = target.kind === 'found' ? target.diskRelPath : '';
    expect(pathFold(diskRelPath)).toBe(pathFold(`${asked}/${asked}.md`));
    if (process.platform === 'linux') expect(diskRelPath).toBe(`${onDisk}/${onDisk}.md`);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a directory that refuses to be read leaves the file undetermined',
    async () => {
      mkdirSync(join(root, 'locked'));
      writeFileSync(join(root, 'locked', 'note.md'), '# Locked\n');
      chmodSync(join(root, 'locked'), 0o000);
      try {
        const target = await resolveDocTarget(root, 'locked/note.md');
        expect(target.kind).toBe('undetermined');
        expect(target.kind === 'undetermined' && (target.cause as NodeJS.ErrnoException).code).toBe(
          'EACCES',
        );
      } finally {
        chmodSync(join(root, 'locked'), 0o700);
      }
    },
  );

  test('a file swapped for an outside link after it was resolved is not read', async () => {
    writeFileSync(join(root, 'note.md'), '# Note\n');
    let swapped = false;
    const fs = hookedFs({
      open: () => {
        if (swapped) return;
        swapped = true;
        rmSync(join(root, 'note.md'));
        symlinkSync(join(outside, 'secret.md'), join(root, 'note.md'));
      },
    });

    expect(await resolveDocTarget(root, 'note.md', fs)).toEqual({
      kind: 'refused',
      refusal: 'symlink-escape',
    });
    expect(swapped).toBe(true);
  });

  test('a directory swapped for an outside link before the file is opened is not read', async () => {
    mkdirSync(join(root, 'notes'));
    writeFileSync(join(root, 'notes', 'secret.md'), '# Inside\n');
    let swapped = false;
    const fs = hookedFs({
      lstat: () => {
        if (swapped) return;
        swapped = true;
        renameSync(join(root, 'notes'), join(root, 'notes-before'));
        symlinkSync(outside, join(root, 'notes'));
      },
    });

    expect(await resolveDocTarget(root, 'notes/secret.md', fs)).toEqual({
      kind: 'refused',
      refusal: 'symlink-escape',
    });
    expect(swapped).toBe(true);
  });

  test('a directory swapped out for the open and back before the recheck is not read', async () => {
    mkdirSync(join(root, 'notes'));
    writeFileSync(join(root, 'notes', 'secret.md'), '# Inside\n');
    const inside = join(root, 'notes');
    const parked = join(root, 'notes-parked');
    let phase: 'idle' | 'out' | 'restored' = 'idle';
    const fs = hookedFs({
      open: () => {
        if (phase !== 'idle') return;
        phase = 'out';
        renameSync(inside, parked);
        symlinkSync(outside, inside);
      },
      realpath: () => {
        if (phase !== 'out') return;
        phase = 'restored';
        unlinkSync(inside);
        renameSync(parked, inside);
      },
    });

    const target = await resolveDocTarget(root, 'notes/secret.md', fs);

    expect(phase).toBe('restored');
    expect(target).toMatchObject({ kind: 'found', text: '# Inside\n' });
  });

  test.skipIf(process.platform === 'win32')(
    'a file swapped for a link to an outside FIFO is refused without blocking',
    async () => {
      execFileSync('mkfifo', [join(outside, 'pipe.md')]);
      writeFileSync(join(root, 'note.md'), '# Note\n');
      let swapped = false;
      const fs = hookedFs({
        open: () => {
          if (swapped) return;
          swapped = true;
          rmSync(join(root, 'note.md'));
          symlinkSync(join(outside, 'pipe.md'), join(root, 'note.md'));
        },
      });

      expect(await resolveDocTarget(root, 'note.md', fs)).toEqual({
        kind: 'refused',
        refusal: 'symlink-escape',
      });
    },
    5_000,
  );

  test('a file that keeps changing under every attempt is undetermined, never read', async () => {
    writeFileSync(join(root, 'note.md'), '# Note\n');
    let flips = 0;
    const fs = hookedFs({
      open: () => {
        flips++;
        writeFileSync(join(root, 'next.md'), `# Note ${flips}\n`);
        renameSync(join(root, 'next.md'), join(root, 'note.md'));
      },
    });

    const target = await resolveDocTarget(root, 'note.md', fs);

    expect(target.kind).toBe('undetermined');
    expect(target.kind === 'undetermined' && target.cause).toBeInstanceOf(DocReadUnstableError);
    expect(target.kind === 'undetermined' && target.cause.message).toContain('opened file');
    expect(flips).toBeGreaterThan(1);
  });

  test('a recheck the filesystem refuses leaves the file undetermined with that cause', async () => {
    writeFileSync(join(root, 'note.md'), '# Note\n');
    let opened = false;
    const fs = hookedFs({
      open: () => {
        opened = true;
      },
      realpath: () => {
        if (!opened) return;
        opened = false;
        throw errno('EACCES');
      },
    });

    const target = await resolveDocTarget(root, 'note.md', fs);

    expect(target.kind).toBe('undetermined');
    expect(target.kind === 'undetermined' && (target.cause as NodeJS.ErrnoException).code).toBe(
      'EACCES',
    );
  });

  test.skipIf(process.platform !== 'darwin')(
    'a directory swapped for an outside link after its file is checked and back before the recheck is not read',
    async () => {
      mkdirSync(join(root, 'notes'));
      writeFileSync(join(root, 'notes', 'secret.md'), '# Inside\n');
      const inside = join(root, 'notes');
      const parked = join(root, 'notes-parked');
      let phase: 'idle' | 'out' | 'restored' = 'idle';
      const fs = hookedFs({
        lstat: () => {
          if (phase !== 'idle') return;
          phase = 'out';
          renameSync(inside, parked);
          symlinkSync(outside, inside);
        },
        realpath: () => {
          if (phase !== 'out') return;
          phase = 'restored';
          unlinkSync(inside);
          renameSync(parked, inside);
        },
      });

      const target = await resolveDocTarget(root, 'notes/secret.md', fs);

      expect(phase).toBe('restored');
      expect(target).toMatchObject({ kind: 'found', text: '# Inside\n' });
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a FIFO swapped in for the file after its type was checked is refused without blocking',
    async () => {
      writeFileSync(join(root, 'note.md'), '# Note\n');
      execFileSync('mkfifo', [join(root, 'pipe')]);
      let swapped = false;
      const fs = hookedFs({
        open: () => {
          if (swapped) return;
          swapped = true;
          renameSync(join(root, 'pipe'), join(root, 'note.md'));
        },
      });

      try {
        const outcome = await Promise.race([
          resolveDocTarget(root, 'note.md', fs),
          new Promise<'blocked'>((settle) => setTimeout(() => settle('blocked'), 1_500)),
        ]);
        expect(outcome).toEqual({ kind: 'refused', refusal: 'not-a-file' });
      } finally {
        try {
          closeSync(openSync(join(root, 'note.md'), constants.O_RDWR | constants.O_NONBLOCK));
        } catch {}
      }
    },
    5_000,
  );
});

describe('locateDocTarget', () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-doc-locate-root-')));
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-doc-locate-outside-')));
    writeFileSync(join(outside, 'secret.md'), SECRET);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  const neverOpened = hookedFs({
    open: () => {
      throw new Error('locating a document must not open it');
    },
  });

  test('a file inside the folder is found where it is on disk without being opened', async () => {
    mkdirSync(join(root, 'notes'));
    writeFileSync(join(root, 'notes', 'note.md'), '# Note\n');

    expect(await locateDocTarget(root, 'notes/note.md', neverOpened)).toEqual({
      kind: 'found',
      diskRelPath: 'notes/note.md',
    });
    expect(await locateDocTarget(root, 'missing.md', neverOpened)).toEqual({ kind: 'absent' });
  });

  test('a file linked outside the folder, a link to another document and a directory are refused', async () => {
    symlinkSync(join(outside, 'secret.md'), join(root, 'escape.md'));
    writeFileSync(join(root, 'real.md'), '# Real\n');
    symlinkSync(join(root, 'real.md'), join(root, 'alias.md'));
    mkdirSync(join(root, 'folder.md'));

    expect(await locateDocTarget(root, 'escape.md', neverOpened)).toEqual({
      kind: 'refused',
      refusal: 'symlink-escape',
    });
    expect(await locateDocTarget(root, 'alias.md', neverOpened)).toEqual({
      kind: 'refused',
      refusal: 'symlink-alias',
    });
    expect(await locateDocTarget(root, 'folder.md', neverOpened)).toEqual({
      kind: 'refused',
      refusal: 'not-a-file',
    });
  });
});

describe('resolveDocTargetWithin', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-doc-within-root-')));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const overTwoHundred = (size: number): string | undefined =>
    size > 200 ? `refused at ${size}` : undefined;

  test('a file whose size on disk is refused answers with that refusal and is never opened', async () => {
    mkdirSync(join(root, 'notes'));
    writeFileSync(join(root, 'notes', 'big.md'), 'x'.repeat(201));
    const opened: string[] = [];

    const target = await resolveDocTargetWithin(
      root,
      'notes/big.md',
      { atSize: overTwoHundred },
      hookedFs({ open: (path) => opened.push(path) }),
    );

    expect(target).toEqual({
      kind: 'unadmitted',
      diskRelPath: 'notes/big.md',
      size: 201,
      refusal: 'refused at 201',
    });
    expect(opened).toEqual([]);
  });

  test('a file the size check admits is read with its exact bytes', async () => {
    writeFileSync(join(root, 'small.md'), 'x'.repeat(200));
    const sizes: number[] = [];

    const target = await resolveDocTargetWithin(root, 'small.md', {
      atSize: (size) => {
        sizes.push(size);
        return overTwoHundred(size);
      },
    });

    expect(target).toMatchObject({ kind: 'found', diskRelPath: 'small.md', text: 'x'.repeat(200) });
    expect(sizes.length).toBeGreaterThan(0);
    expect(new Set(sizes)).toEqual(new Set([200]));
  });

  test('a file that grows past the size check after it was located is refused from the opened file, never read', async () => {
    const path = join(root, 'growing.md');
    writeFileSync(path, 'x'.repeat(100));
    const opened: string[] = [];
    let reads = 0;

    const target = await resolveDocTargetWithin(
      root,
      'growing.md',
      { atSize: overTwoHundred },
      hookedFs({
        open: (openedPath) => {
          opened.push(openedPath);
          writeFileSync(path, 'x'.repeat(5_000));
        },
        handle: (handle) =>
          ({
            stat: (options: { bigint: true }) => handle.stat(options),
            readFile: () => {
              reads++;
              return handle.readFile();
            },
            close: () => handle.close(),
          }) as unknown as FileHandle,
      }),
    );

    expect(opened).toEqual([path]);
    expect(target).toEqual({
      kind: 'unadmitted',
      diskRelPath: 'growing.md',
      size: 5_000,
      refusal: 'refused at 5000',
    });
    expect(reads).toBe(0);
  });
});

describe('resolveDocTargetWithin byte admission', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-doc-within-bytes-')));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const notUtf8 = (bytes: Uint8Array): string | undefined => {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return undefined;
    } catch {
      return 'not utf-8';
    }
  };

  test('bytes the byte check refuses answer with that refusal and no decoded text', async () => {
    writeFileSync(join(root, 'latin.md'), Uint8Array.of(0x43, 0x61, 0x66, 0xe9, 0x0a));

    const target = await resolveDocTargetWithin(root, 'latin.md', {
      atSize: () => undefined,
      ofBytes: notUtf8,
    });

    expect(target).toEqual({
      kind: 'unadmitted',
      diskRelPath: 'latin.md',
      size: 5,
      refusal: 'not utf-8',
    });
  });

  test('bytes the byte check admits are read with their text', async () => {
    writeFileSync(join(root, 'utf8.md'), 'Café\n');

    const target = await resolveDocTargetWithin(root, 'utf8.md', {
      atSize: () => undefined,
      ofBytes: notUtf8,
    });

    expect(target).toMatchObject({ kind: 'found', diskRelPath: 'utf8.md', text: 'Café\n' });
  });
});

describe('openContainedFile', () => {
  let root: string;
  let outside: string;
  const opened: FileHandle[] = [];
  const tracking = (hooks: Hooks = {}): DocReadFs =>
    hookedFs({
      ...hooks,
      handle: (handle) => {
        opened.push(handle);
        return handle;
      },
    });

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-doc-open-root-')));
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-doc-open-outside-')));
    writeFileSync(join(outside, 'secret.png'), SECRET);
  });

  afterEach(async () => {
    for (const handle of opened.splice(0)) await handle.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  test('live exclusion between contained chunks prevents the next byte read while a healthy file still reads', async () => {
    const bytes = Buffer.alloc(128 * 1024, 7);
    writeFileSync(join(root, 'private.png'), bytes);
    writeFileSync(join(root, 'healthy.png'), bytes);
    const scope = createFolderScope(root);
    const assertAdmitted = () => {
      if (scope.assetAdmission('private.png' as RelPath).kind !== 'admitted')
        throw new Error('excluded');
    };
    const file = await openContainedFile(root, 'private.png', tracking(), assertAdmitted);
    if (file.kind !== 'opened') throw new Error('file did not open');
    const chunks = readContainedChunks(file.handle, assertAdmitted);
    expect((await chunks.next()).value).toEqual(bytes.subarray(0, 64 * 1024));
    writeFileSync(join(root, '.gitignore'), 'private.png\n');
    await expect(chunks.next()).rejects.toThrow('excluded');
    const healthy = await openContainedFile(root, 'healthy.png', tracking());
    if (healthy.kind !== 'opened') throw new Error('healthy file did not open');
    const read: Buffer[] = [];
    for await (const chunk of readContainedChunks(healthy.handle, () => {})) read.push(chunk);
    expect(Buffer.concat(read)).toEqual(bytes);
  });

  test('a file inside the folder opens on a handle that reads its exact bytes', async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    mkdirSync(join(root, 'images'));
    writeFileSync(join(root, 'images', 'shot.png'), bytes);

    const file = await openContainedFile(root, 'images/shot.png', tracking());

    expect(file).toMatchObject({
      kind: 'opened',
      diskRelPath: 'images/shot.png',
      absPath: join(root, 'images', 'shot.png'),
      size: bytes.byteLength,
    });
    expect(file.kind === 'opened' && Buffer.from(await file.handle.readFile()).equals(bytes)).toBe(
      true,
    );
  });

  test('an open is refused wherever a read is refused, and leaves no handle open', async () => {
    symlinkSync(join(outside, 'secret.png'), join(root, 'escape.png'));
    writeFileSync(join(root, 'real.png'), 'real');
    symlinkSync(join(root, 'real.png'), join(root, 'alias.png'));
    mkdirSync(join(root, 'folder.png'));
    symlinkSync(outside, join(root, 'vault'));
    const climb = `../${outside.split('/').at(-1)}/secret.png`;

    const refusals: Record<string, string> = {
      'escape.png': 'symlink-escape',
      'alias.png': 'symlink-alias',
      'folder.png': 'not-a-file',
      'vault/secret.png': 'symlink-escape',
      [climb]: 'path-traversal',
    };
    for (const [relPath, refusal] of Object.entries(refusals)) {
      expect(await resolveDocTarget(root, relPath)).toEqual({ kind: 'refused', refusal });
      expect(await openContainedFile(root, relPath, tracking())).toEqual({
        kind: 'refused',
        refusal,
      });
    }
    expect(await openContainedFile(root, 'missing.png', tracking())).toEqual({ kind: 'absent' });
    expect(opened.every((handle) => handle.fd === -1)).toBe(true);
  });

  test('a file swapped for an outside link after it was opened is closed, never handed out', async () => {
    writeFileSync(join(root, 'shot.png'), 'inside');
    let lookups = 0;
    const fs = tracking({
      realpath: (path) => {
        if (path !== join(root, 'shot.png') || ++lookups !== 2) return;
        expect(opened).toHaveLength(1);
        rmSync(join(root, 'shot.png'));
        symlinkSync(join(outside, 'secret.png'), join(root, 'shot.png'));
      },
    });

    expect(await openContainedFile(root, 'shot.png', fs)).toEqual({
      kind: 'refused',
      refusal: 'symlink-escape',
    });
    expect(lookups).toBeGreaterThanOrEqual(2);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.fd).toBe(-1);
  });

  test('a file that moves away after it was opened closes that handle and answers what is there now', async () => {
    writeFileSync(join(root, 'shot.png'), 'inside');
    let lookups = 0;
    const fs = tracking({
      realpath: (path) => {
        if (path !== join(root, 'shot.png') || ++lookups !== 2) return;
        expect(opened).toHaveLength(1);
        renameSync(join(root, 'shot.png'), join(root, 'moved.png'));
      },
    });

    expect(await openContainedFile(root, 'shot.png', fs)).toEqual({ kind: 'absent' });
    expect(lookups).toBe(2);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.fd).toBe(-1);
  });
});

describe('reads on a platform whose open follows links', () => {
  const WINDOWS_FS_CONSTANTS = { O_RDONLY: constants.O_RDONLY };
  let root: string;
  let outside: string;
  const opened: FileHandle[] = [];

  function windowsOpenFs(swap: { readonly before: () => void; readonly after: () => void }) {
    let swapped = false;
    const fs: DocReadFs = {
      ...hookedFs({}),
      open: async (path) => {
        const swapping = !swapped;
        swapped = true;
        if (swapping) swap.before();
        const handle = await open(path, docReadFlags('win32', WINDOWS_FS_CONSTANTS));
        opened.push(handle);
        if (swapping) swap.after();
        return handle;
      },
    };
    return { fs, swappedOnce: () => swapped };
  }

  function swapForOutsideLinkDuringOpen(relPath: string, outsideName: string) {
    const target = join(root, relPath);
    const parked = `${target}.parked`;
    return {
      before: () => {
        renameSync(target, parked);
        symlinkSync(join(outside, outsideName), target);
      },
      after: () => {
        unlinkSync(target);
        renameSync(parked, target);
      },
    };
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-doc-follow-root-')));
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-doc-follow-outside-')));
    writeFileSync(join(outside, 'secret.md'), SECRET);
  });

  afterEach(async () => {
    for (const handle of opened.splice(0)) await handle.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  test('Windows carries no no-follow or non-blocking open flag, so its reads open read-only and follow links', () => {
    expect(docReadFlags('win32', WINDOWS_FS_CONSTANTS)).toBe(constants.O_RDONLY);
    expect(docReadFlags('linux', { O_RDONLY: 0, O_NOFOLLOW: 0x20000, O_NONBLOCK: 0x800 })).toBe(
      0x20800,
    );
    expect(docReadFlags('darwin', { O_RDONLY: 0, O_NOFOLLOW: 0x100, O_NONBLOCK: 0x4 })).toBe(
      0x20000004,
    );
  });

  test('a file swapped for an outside link for the open and back before the recheck is read from inside, never from the link target', async () => {
    writeFileSync(join(root, 'note.md'), '# Note\n');
    const { fs, swappedOnce } = windowsOpenFs(swapForOutsideLinkDuringOpen('note.md', 'secret.md'));

    const target = await resolveDocTarget(root, 'note.md', fs);

    expect(swappedOnce()).toBe(true);
    expect(target).toMatchObject({ kind: 'found', diskRelPath: 'note.md', text: '# Note\n' });
    expect(opened.length).toBeGreaterThanOrEqual(2);
    expect(opened.every((handle) => handle.fd === -1)).toBe(true);
  });

  test('a contained open whose file was swapped for an outside link for the open hands out only a handle on the file inside', async () => {
    writeFileSync(join(root, 'shot.png'), 'inside');
    writeFileSync(join(outside, 'secret.png'), SECRET);
    const { fs, swappedOnce } = windowsOpenFs(
      swapForOutsideLinkDuringOpen('shot.png', 'secret.png'),
    );

    const file = await openContainedFile(root, 'shot.png', fs);

    expect(swappedOnce()).toBe(true);
    expect(file.kind).toBe('opened');
    expect(file.kind === 'opened' && (await file.handle.readFile()).toString('utf8')).toBe(
      'inside',
    );
    expect(opened.slice(0, -1).every((handle) => handle.fd === -1)).toBe(true);
  });

  test('an 8.3 short name of a file inside the folder is refused as an alias of its long name', async (ctx) => {
    writeFileSync(join(root, 'longfilename-target.md'), '# Long\n');
    const shortName = 'LONGFI~1.MD';
    ctx.skip(process.platform !== 'win32', '8.3 short names exist only on Windows volumes');
    ctx.skip(
      !existsSync(join(root, shortName)),
      'this Windows volume does not generate 8.3 short names',
    );

    const target = await resolveDocTarget(root, shortName);
    expect(await resolveDiskSpelling(root, shortName)).toEqual({
      kind: 'found',
      relPath: shortName,
    });
    expect(target).toEqual({
      kind: 'refused',
      refusal: 'symlink-alias',
    });
    expect(await openContainedFile(root, shortName)).toEqual({
      kind: 'refused',
      refusal: 'symlink-alias',
    });
  });
});

describe('realpathNativeOrJs', () => {
  const answer = (path: string) => async () => path;
  const refuse = (code: string) => async () => {
    throw errno(code);
  };

  test('the native answer is used when the volume gives one', async () => {
    expect(await realpathNativeOrJs('/bound', answer('/Native'), answer('/js'))).toBe('/Native');
  });

  test('a volume the native call cannot resolve falls back to the portable form', async () => {
    expect(await realpathNativeOrJs('/bound', refuse('EISDIR'), answer('/js'))).toBe('/js');
  });

  test('any other native failure is not retried', async () => {
    await expect(
      realpathNativeOrJs('/bound', refuse('ENOENT'), answer('/js')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
