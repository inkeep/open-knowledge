import { describe, expect, test } from 'vitest';
import { validateDestinationPath } from './path-validation.ts';

describe('new destinations', () => {
  test.each([
    'planning.md',
    'planning .md',
    'notes..v2.md',
    '.private.md',
    '.hidden/file.md',
    'docs/文.md',
  ])('preserves %s', (path) => {
    expect(validateDestinationPath(path)).toEqual({ ok: true, path });
  });

  test.each([
    ['', '', 'empty'],
    ['/abs.md', '', 'absolute'],
    ['a//b.md', '', 'empty'],
    ['a/', '', 'empty'],
    ['a/   /b.md', '   ', 'empty'],
    ['a/../b', '..', 'traversal'],
    ['./b', '.', 'traversal'],
    ['a/ b.md', ' b.md', 'whitespace'],
    ['a /b.md', 'a ', 'whitespace'],
    ['a/b.md.', 'b.md.', 'trailing-dot-or-space'],
    ['folder/.md', '.md', 'missing-title'],
    ['a/hi\t.md', 'hi\t.md', 'control-character'],
    ['a/hi\u0085', 'hi\u0085', 'control-character'],
    ['a/\u007f', '\u007f', 'control-character'],
    ['a/CON.md', 'CON.md', 'device-name'],
    ['aux/plan.md', 'aux', 'device-name'],
    ['lpt².txt', 'lpt².txt', 'device-name'],
    ['com0.test.md', 'com0.test.md', 'device-name'],
    ['文'.repeat(86), '文'.repeat(86), 'too-long'],
    ...'< > : " \\ | ? *'
      .split(' ')
      .map((char) => [`folder/a${char}b`, `a${char}b`, 'reserved-character']),
  ])('identifies the invalid component in %j', (path, segment, reason) => {
    expect(validateDestinationPath(path)).toEqual({ ok: false, segment, reason });
  });

  test('a folder can be called .md', () => {
    expect(validateDestinationPath('dir/.md', 'folder').ok).toBe(true);
  });
});
