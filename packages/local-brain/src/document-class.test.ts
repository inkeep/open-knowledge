import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  fileHoldsDocumentBytes,
  holdsDocumentBytes,
  importedDocClassForFile,
  importedDocNameForFile,
  importedSuffixForFile,
  inImportScope,
  lexicalDocClass,
} from './document-class.ts';

const LATIN1 = Buffer.from('Caf\xe9 au lait\n', 'latin1');

const EVERY_WIDTH = Buffer.from('a\u00e9\u20ac\u{1f600}'.repeat(30_000));

function nulAt(offset: number, length: number): Buffer {
  const bytes = Buffer.alloc(length, 'a');
  bytes[offset] = 0;
  return bytes;
}

describe('importedDocClassForFile', () => {
  test.each([
    ['notes/readme.md', 'markdown'],
    ['notes/readme.mdx', 'markdown'],
    ['diagram.mmd', 'mermaid'],
    ['diagram.MMD', 'mermaid'],
    ['board.excalidraw', 'excalidraw'],
    ['queries/query.sql', 'editable-text'],
    ['assets/logo.svg', undefined],
    ['notes.txt', 'editable-text'],
    ['Makefile', 'editable-text'],
    ['docker/Dockerfile', 'editable-text'],
    ['LICENSE', 'editable-text'],
    ['.gitignore', 'editable-text'],
    ['LICENSE.md', 'markdown'],
    ['.env', undefined],
    ['notes', undefined],
  ] as const)('%s is class %s', (relPath, docClass) => {
    expect(importedDocClassForFile(relPath, 10)).toBe(docClass);
  });

  test('an editable-text file the asset lane also admits stays out of the document lane while empty', () => {
    expect(importedDocClassForFile('scratch.txt', 0)).toBeUndefined();
    expect(importedDocClassForFile('scratch.txt', 1)).toBe('editable-text');
    expect(importedDocClassForFile('diagram.mmd', 0)).toBe('mermaid');
  });

  test('markdown suffixes match case-insensitively and preserve the original base spelling', () => {
    expect(importedDocClassForFile('README.MD', 10)).toBe('markdown');
    expect(importedDocClassForFile('README.MDX', 10)).toBe('markdown');
    expect(importedDocNameForFile('README.MD')).toBe('README');
    expect(importedSuffixForFile('README.MdX')).toBe('.mdx');
  });

  test('the size rule never applies to markdown, mermaid or excalidraw files', () => {
    expect(importedDocClassForFile('empty.mmd', 0)).toBe('mermaid');
    expect(importedDocClassForFile('empty.excalidraw', 0)).toBe('excalidraw');
    expect(importedDocClassForFile('empty.md', 0)).toBe('markdown');
  });
});

describe('importedDocNameForFile', () => {
  test('markdown strips the suffix; text-only names carry their extension', () => {
    expect(importedDocNameForFile('notes/readme.md')).toBe('notes/readme');
    expect(importedDocNameForFile('notes/readme.mdx')).toBe('notes/readme');
    expect(importedDocNameForFile('diagram.mmd')).toBe('diagram.mmd');
    expect(importedDocNameForFile('data/run.log')).toBe('data/run.log');
    expect(importedDocNameForFile('Makefile')).toBe('Makefile');
    expect(importedDocNameForFile('LICENSE.md')).toBe('LICENSE');
  });
});

describe('importedSuffixForFile', () => {
  test('text-only files carry no catalog suffix', () => {
    expect(importedSuffixForFile('notes/readme.md')).toBe('.md');
    expect(importedSuffixForFile('notes/readme.mdx')).toBe('.mdx');
    expect(importedSuffixForFile('diagram.mmd')).toBe('');
    expect(importedSuffixForFile('.gitignore')).toBe('');
  });
});

describe('lexicalDocClass', () => {
  test('svg stays an asset whatever its size', () => {
    expect(lexicalDocClass('assets/logo.svg')).toBeUndefined();
    expect(lexicalDocClass('assets/LOGO.SVG')).toBeUndefined();
    expect(importedDocClassForFile('assets/logo.svg', 0)).toBeUndefined();
  });
});

describe('holdsDocumentBytes', () => {
  test.each([
    ['UTF-8 markdown', 'notes.md', true, Buffer.from('# Notes\n')],
    ['Latin-1 markdown', 'notes.md', false, LATIN1],
    ['markdown holding NUL', 'notes.md', true, nulAt(10, 100)],
    ['UTF-8 text', 'notes.txt', true, Buffer.from('plain\n')],
    ['Latin-1 text', 'notes.txt', false, LATIN1],
    ['text with NUL at byte 7999', 'notes.txt', false, nulAt(7999, 9000)],
    ['text with NUL at byte 8000', 'notes.txt', true, nulAt(8000, 9000)],
    ['mermaid holding NUL', 'diagram.mmd', false, nulAt(3, 10)],
    ['an svg', 'assets/logo.svg', false, Buffer.from('<svg/>')],
  ] as const)('%s at %s holds a document: %s', (_description, relPath, expected, bytes) => {
    expect(holdsDocumentBytes({ relPath, bytes })).toBe(expected);
  });

  test('a file a document already owns stays in import scope whatever its bytes', () => {
    expect(inImportScope({ relPath: 'notes.md', bytes: LATIN1 }, true)).toBe(true);
    expect(inImportScope({ relPath: 'notes.txt', bytes: nulAt(0, 10) }, true)).toBe(true);
    expect(inImportScope({ relPath: 'notes.txt', bytes: nulAt(0, 10) }, false)).toBe(false);
  });
});

describe('fileHoldsDocumentBytes', () => {
  test.each([
    ['UTF-8 text whose characters straddle every read boundary', 'wide.txt', true, EVERY_WIDTH],
    [
      'text that turns invalid after its first 8,000 bytes',
      'late.json',
      false,
      Buffer.concat([EVERY_WIDTH, Buffer.from([0xff])]),
    ],
    [
      'markdown cut inside its last character',
      'cut.md',
      false,
      Buffer.concat([EVERY_WIDTH, Buffer.from('\u20ac').subarray(0, 2)]),
    ],
    ['an encoded surrogate', 'surrogate.txt', false, Buffer.from([0x61, 0xed, 0xa0, 0x80])],
    ['Latin-1 markdown', 'notes.md', false, LATIN1],
    ['markdown holding NUL', 'notes.md', true, nulAt(10, 100)],
    ['text with NUL at byte 7999', 'notes.txt', false, nulAt(7999, 9000)],
    ['text with NUL at byte 8000', 'notes.txt', true, nulAt(8000, 9000)],
    ['an image', 'photo.png', false, Buffer.from('not a png\n')],
  ] as const)(
    '%s at %s holds a document: %s, as holdsDocumentBytes says',
    async (_d, relPath, expected, bytes) => {
      const folder = await mkdtemp(join(tmpdir(), 'ok-document-bytes-'));
      try {
        const path = join(folder, 'file');
        await writeFile(path, bytes);

        expect(await fileHoldsDocumentBytes(path, relPath)).toBe(expected);
        expect(holdsDocumentBytes({ relPath, bytes })).toBe(expected);
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
  );
});
