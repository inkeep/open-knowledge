import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { pathFold } from './asset-model.ts';
import { resolveDiskSpelling } from './disk-spelling.ts';

const NFC = 'café';
const NFD = 'café';

describe('resolveDiskSpelling', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ok-disk-spelling-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('a path spelled as it is on disk resolves to itself', async () => {
    writeFileSync(join(root, `${NFC}.md`), 'body');
    expect(await resolveDiskSpelling(root, `${NFC}.md`)).toEqual({
      kind: 'found',
      relPath: `${NFC}.md`,
    });
  });

  test('a path with no entry under any normalisation resolves to null', async () => {
    writeFileSync(join(root, 'other.md'), 'body');
    expect(await resolveDiskSpelling(root, `${NFC}.md`)).toEqual({ kind: 'absent' });
    expect(await resolveDiskSpelling(root, `missing/${NFC}.md`)).toEqual({ kind: 'absent' });
  });

  test.skipIf(process.platform === 'win32').each(['literal\\name.md', 'literal:name.md'])(
    'a POSIX filename keeps its literal characters: %j',
    async (relPath) => {
      writeFileSync(join(root, relPath), 'literal filename');
      expect(await resolveDiskSpelling(root, relPath)).toEqual({ kind: 'found', relPath });
      expect(readFileSync(join(root, relPath), 'utf8')).toBe('literal filename');
    },
  );

  test.each(['', '.', '..', './x.md', 'sub/./x.md', 'sub/../x.md', 'sub//x.md'])(
    'a path with a non-entry segment stays absent: %j',
    async (asked) => {
      mkdirSync(join(root, 'sub'));
      writeFileSync(join(root, 'x.md'), 'root');
      writeFileSync(join(root, 'sub/x.md'), 'nested');
      expect(await resolveDiskSpelling(root, asked)).toEqual({ kind: 'absent' });
    },
  );

  test.each([
    { asked: NFC, onDisk: NFD },
    { asked: NFD, onDisk: NFC },
  ])('a $asked query finds the $onDisk entry, folder and leaf alike', async ({ asked, onDisk }) => {
    mkdirSync(join(root, onDisk));
    writeFileSync(join(root, onDisk, `${onDisk}.md`), 'nested body');

    const resolved = await resolveDiskSpelling(root, `${asked}/${asked}.md`);

    expect(resolved.kind).toBe('found');
    const found = resolved.kind === 'found' ? resolved.relPath : '';
    expect(pathFold(found)).toBe(pathFold(`${asked}/${asked}.md`));
    expect(readFileSync(join(root, found), 'utf8')).toBe('nested body');
  });

  test.each([
    { asked: 'README.md', onDisk: 'Readme.md' },
    { asked: 'NOTES/README.md', onDisk: 'Notes/Readme.md' },
    { asked: 'CAFÉ/README.md', onDisk: 'Café/Readme.md' },
  ])(
    'a case variant $asked resolves to $onDisk only when the filesystem recognizes it',
    async ({ asked, onDisk }) => {
      mkdirSync(dirname(join(root, onDisk)), { recursive: true });
      writeFileSync(join(root, onDisk), 'body');
      const recognized = existsSync(join(root, asked));

      expect(await resolveDiskSpelling(root, asked)).toEqual(
        recognized ? { kind: 'found', relPath: onDisk } : { kind: 'absent' },
      );
    },
  );

  test('a name the filesystem refuses is not reported as an existing entry', async () => {
    const tooLong = `${'x'.repeat(300)}.md`;

    expect(await resolveDiskSpelling(root, tooLong)).toMatchObject({
      kind: 'undetermined',
      cause: { code: 'ENAMETOOLONG' },
    });
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a directory the resolver cannot read is not reported as holding nothing',
    async () => {
      const denied = join(root, 'denied');
      mkdirSync(denied);
      writeFileSync(join(denied, `${NFD}.md`), 'body');
      chmodSync(denied, 0o111);
      try {
        expect(await resolveDiskSpelling(root, 'denied/absent.md')).toMatchObject({
          kind: 'undetermined',
          cause: { code: 'EACCES' },
        });
      } finally {
        chmodSync(denied, 0o755);
      }
    },
  );

  test.each([
    { asked: NFC, onDisk: NFD },
    { asked: NFD, onDisk: NFC },
  ])(
    'a $asked query returns the verbatim $onDisk spelling, never a normalised one',
    async ({ asked, onDisk }) => {
      mkdirSync(join(root, onDisk));
      writeFileSync(join(root, onDisk, `${onDisk}.md`), 'nested body');

      expect(await resolveDiskSpelling(root, `${asked}/${asked}.md`)).toEqual({
        kind: 'found',
        relPath: `${onDisk}/${onDisk}.md`,
      });
      expect(readdirSync(root)).toEqual([onDisk]);
    },
  );

  test.each([
    { asked: NFC, onDisk: NFD },
    { asked: NFD, onDisk: NFC },
  ])(
    'a verbatim directory holding a $onDisk leaf resolves a $asked leaf to the on-disk spelling',
    async ({ asked, onDisk }) => {
      mkdirSync(join(root, 'notes'));
      writeFileSync(join(root, 'notes', `${onDisk}.md`), 'leaf body');

      expect(await resolveDiskSpelling(root, `notes/${asked}.md`)).toEqual({
        kind: 'found',
        relPath: `notes/${onDisk}.md`,
      });
    },
  );

  test.skipIf(process.platform === 'darwin')(
    'a spelling that folds onto two distinct entries resolves to neither',
    async () => {
      const composed = '\u1ec7.md';
      const decomposed = 'e\u0323\u0302.md';
      const unordered = 'e\u0302\u0323.md';
      expect(new Set([composed, decomposed, unordered].map(pathFold)).size).toBe(1);
      writeFileSync(join(root, composed), 'composed');
      writeFileSync(join(root, decomposed), 'decomposed');

      expect(await resolveDiskSpelling(root, composed)).toEqual({
        kind: 'found',
        relPath: composed,
      });
      expect(await resolveDiskSpelling(root, unordered)).toEqual({ kind: 'absent' });
    },
  );
});
