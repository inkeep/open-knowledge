import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { WriteEscapeError } from './folder-escape.ts';
import { Trash, type TrashFsAdapter } from './trash.ts';

describe('Trash', () => {
  let root: string;
  let boundFolder: string;
  let trashDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ok-daemon-trash-'));
    boundFolder = join(root, 'content');
    trashDir = join(root, 'state', 'trash');
    mkdirSync(boundFolder, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('recovers a file into the trash with its content and removes the original', async () => {
    writeFileSync(join(boundFolder, 'note.md'), 'keep me');
    const trash = new Trash({ boundFolder, trashDir });

    const dest = await trash.recover('note.md', join(boundFolder, 'note.md'));

    expect(existsSync(join(boundFolder, 'note.md'))).toBe(false);
    expect(readFileSync(dest, 'utf8')).toBe('keep me');
    expect(dest.startsWith(trashDir)).toBe(true);
    expect(dest.startsWith(boundFolder)).toBe(false);
  });

  test('preserves the original relative path so a nested file stays findable', async () => {
    mkdirSync(join(boundFolder, 'sub'), { recursive: true });
    writeFileSync(join(boundFolder, 'sub', 'deep.md'), 'nested');
    const trash = new Trash({ boundFolder, trashDir });

    const dest = await trash.recover('sub/deep.md', join(boundFolder, 'sub/deep.md'));

    expect(dest.endsWith(join('sub', 'deep.md'))).toBe(true);
    expect(readFileSync(dest, 'utf8')).toBe('nested');
  });

  test('preserved bytes land in the trash exactly as read, even when they are not UTF-8', async () => {
    const bytes = Uint8Array.from([0x23, 0x20, 0xff, 0xfe, 0x00, 0x80, 0x0a]);
    const trash = new Trash({ boundFolder, trashDir });

    const dest = await trash.preserveBytes('sub/note.md', 'repair/stamp', bytes);

    expect(dest).toBe(join(trashDir, 'repair/stamp', 'sub/note.md'));
    expect(readFileSync(dest).equals(Buffer.from(bytes))).toBe(true);
  });

  test('repeated recovery of the same path never clobbers an earlier copy', async () => {
    const trash = new Trash({ boundFolder, trashDir });
    writeFileSync(join(boundFolder, 'note.md'), 'first');
    const firstDest = await trash.recover('note.md', join(boundFolder, 'note.md'));
    writeFileSync(join(boundFolder, 'note.md'), 'second');
    const secondDest = await trash.recover('note.md', join(boundFolder, 'note.md'));

    expect(firstDest).not.toBe(secondDest);
    expect(readFileSync(firstDest, 'utf8')).toBe('first');
    expect(readFileSync(secondDest, 'utf8')).toBe('second');
  });

  test('a cross-device trash falls back to copy-then-remove and still recovers content', async () => {
    const exdevAdapter: TrashFsAdapter = {
      mkdir: (dir) => fsp.mkdir(dir, { recursive: true }).then(() => undefined),
      rename: async () => {
        const err: NodeJS.ErrnoException = new Error('cross-device link');
        err.code = 'EXDEV';
        throw err;
      },
      copyFile: (from, to) => fsp.copyFile(from, to),
      writeFile: (path, content) => fsp.writeFile(path, content, 'utf-8'),
      rm: (path) => fsp.rm(path, { force: true }),
    };
    writeFileSync(join(boundFolder, 'note.md'), 'survive the seam');
    const trash = new Trash({ boundFolder, trashDir, fsAdapter: exdevAdapter });

    const dest = await trash.recover('note.md', join(boundFolder, 'note.md'));

    expect(readFileSync(dest, 'utf8')).toBe('survive the seam');
    expect(existsSync(join(boundFolder, 'note.md'))).toBe(false);
  });

  test('a file put back from a cross-device trash is copied into the folder and leaves the trash', async () => {
    const trash = new Trash({
      boundFolder,
      trashDir,
      fsAdapter: {
        mkdir: (dir) => fsp.mkdir(dir, { recursive: true }).then(() => undefined),
        rename: () =>
          Promise.reject(Object.assign(new Error('cross-device link'), { code: 'EXDEV' })),
        copyFile: (from, to) => fsp.copyFile(from, to),
        writeFile: (path, content) => fsp.writeFile(path, content),
        rm: (path) => fsp.rm(path),
      },
    });
    writeFileSync(join(boundFolder, 'note.md'), 'come back');
    const trashed = await trash.recover('note.md', join(boundFolder, 'note.md'));

    await trash.restore('note.md', trashed);

    expect(readFileSync(join(boundFolder, 'note.md'), 'utf8')).toBe('come back');
    expect(existsSync(trashed)).toBe(false);
  });

  test.each(['before copy', 'after copy'] as const)(
    'cross-device recovery preserves excluded bytes %s',
    async (timing) => {
      const source = join(boundFolder, 'note.md');
      const text = 'SYNTHETIC-EXCLUDED-TRASH-CONTENT';
      const refusal = new Error('Synthetic path exclusion');
      let denied = false;
      let copiedTo: string | undefined;
      let removals = 0;
      writeFileSync(source, text);
      const trash = new Trash({
        boundFolder,
        trashDir,
        fsAdapter: {
          mkdir: (dir) => fsp.mkdir(dir, { recursive: true }).then(() => undefined),
          rename: async () => {
            if (timing === 'before copy') denied = true;
            throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
          },
          copyFile: async (from, to) => {
            await fsp.copyFile(from, to);
            copiedTo = to;
            denied = true;
          },
          writeFile: (path, content) => fsp.writeFile(path, content),
          rm: async (path) => {
            removals++;
            await fsp.rm(path);
          },
        },
      });
      await expect(
        trash.recover('note.md', source, () => {
          if (denied) throw refusal;
        }),
      ).rejects.toBe(refusal);
      expect(readFileSync(source, 'utf8')).toBe(text);
      expect(removals).toBe(0);
      if (timing === 'before copy') expect(copiedTo).toBeUndefined();
      else {
        expect(copiedTo).toBeDefined();
        if (copiedTo === undefined) throw new Error('The forwarded copy did not complete');
        expect(readFileSync(copiedTo, 'utf8')).toBe(text);
      }
    },
  );

  test('a non-EXDEV rename failure is not swallowed', async () => {
    const failingAdapter: TrashFsAdapter = {
      mkdir: (dir) => fsp.mkdir(dir, { recursive: true }).then(() => undefined),
      rename: async () => {
        const err: NodeJS.ErrnoException = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      },
      copyFile: () => Promise.reject(new Error('copyFile should not run for a non-EXDEV failure')),
      writeFile: () => Promise.reject(new Error('writeFile should not run for a rename failure')),
      rm: () => Promise.reject(new Error('rm should not run for a non-EXDEV failure')),
    };
    writeFileSync(join(boundFolder, 'note.md'), 'x');
    const trash = new Trash({ boundFolder, trashDir, fsAdapter: failingAdapter });

    await expect(trash.recover('note.md', join(boundFolder, 'note.md'))).rejects.toThrow(
      'permission denied',
    );
  });
});

describe('Trash containment invariant', () => {
  let root: string;
  let boundFolder: string;
  let outside: string;
  let trashDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ok-daemon-trash-sym-'));
    boundFolder = join(root, 'content');
    outside = join(root, 'outside');
    trashDir = join(root, 'state', 'trash');
    mkdirSync(boundFolder, { recursive: true });
    mkdirSync(outside, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('a source outside the bound folder is refused before anything is moved', async () => {
    writeFileSync(join(outside, 'precious.md'), 'USER FILE OUTSIDE THE FOLDER');
    const trash = new Trash({ boundFolder, trashDir });

    await expect(trash.recover('precious.md', join(outside, 'precious.md'))).rejects.toBeInstanceOf(
      WriteEscapeError,
    );

    expect(readFileSync(join(outside, 'precious.md'), 'utf8')).toBe('USER FILE OUTSIDE THE FOLDER');
    expect(existsSync(trashDir)).toBe(false);
  });

  test('a put-back to a path outside the bound folder is refused before anything is moved', async () => {
    mkdirSync(trashDir, { recursive: true });
    writeFileSync(join(trashDir, 'kept.md'), 'TRASHED');
    const trash = new Trash({ boundFolder, trashDir });

    await expect(
      trash.restore('../outside/kept.md', join(trashDir, 'kept.md')),
    ).rejects.toBeInstanceOf(WriteEscapeError);

    expect(readFileSync(join(trashDir, 'kept.md'), 'utf8')).toBe('TRASHED');
    expect(existsSync(join(outside, 'kept.md'))).toBe(false);
  });

  test('an ordinary nested file under a real directory still recovers', async () => {
    mkdirSync(join(boundFolder, 'sub'), { recursive: true });
    writeFileSync(join(boundFolder, 'sub', 'note.md'), 'keep me');
    const dest = await new Trash({ boundFolder, trashDir }).recover(
      'sub/note.md',
      join(boundFolder, 'sub', 'note.md'),
    );
    expect(readFileSync(dest, 'utf8')).toBe('keep me');
    expect(readdirSync(join(boundFolder, 'sub'))).toEqual([]);
  });
});
