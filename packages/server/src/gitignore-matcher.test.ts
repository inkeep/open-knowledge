import { expect, test, vi } from 'vitest';
import { createGitignoreMatcher } from './gitignore-matcher.ts';

test.each<[string, string, boolean]>([
  ['foo', 'foo', true],
  ['foo', 'foo.md', false],
  ['foo', 'd/foo/d.md', true],
  ['foo/', 'foo', false],
  ['foo/', 'foo/', true],
  ['foo/', 'd/foo/note.md', true],
  ['/foo', 'foo', true],
  ['/foo', 'd/foo', false],
  ['a/b', 'a/b', true],
  ['a/b', 'd/a/b', false],
  ['logs/\n!logs/important.md', 'logs/important.md', true],
  ['logs/*\n!logs/important.md', 'logs/important.md', false],
  ['logs/*\n!logs/important.md', 'logs/other.md', true],
  ['docs\n!docs/', 'docs', true],
  ['docs\n!docs/', 'docs/', false],
  ['docs\n!docs/', 'docs/a.md', false],
  ['*.md\n!keep.md\nkeep.*', 'keep.md', true],
  ['a\n!', 'a', true],
  ['a\n!', 'b', false],
  ['#x', '#x', false],
  ['', 'x', false],
  ['a//b', 'a/b', false],
  ['/', 'a', false],
  ['a/**', 'a', false],
  ['a/**', 'a/', false],
  ['a/**', 'a/b', true],
  ['a/**', 'a/b/c', true],
  ['x/**/', 'x/', false],
  ['x/**/', 'x/y/', true],
  ['x/**/', 'x/y/f.md', true],
  ['x/**/', 'x/f.md', false],
  ['**/z', 'z', true],
  ['**/z', 'x/y/z', true],
  ['**/**/z', 'z', true],
  ['**/**/z', 'x/y/z', true],
  ['x/**/z', 'x/z', true],
  ['x/**/z', 'x/y/z', true],
  ['x/**/z', 'x/a/b/z', true],
  ['x/**/z', 'd/x/z', false],
  ['x/**/**/z', 'x/z', true],
  ['x/**/**/z', 'x/y/z', true],
  ['logs/*', 'logs/', false],
  ['logs/*', 'logs/a/b.md', true],
  ['a\\b', 'ab', true],
  ['a\\b', 'a', false],
  ['\\d', 'd', true],
  ['\\d', '1', false],
  ['\\w', 'w', true],
  ['\\w', 'a', false],
  ['\\s', 's', true],
  ['\\s', ' ', false],
  ['\\x41', 'x41', true],
  ['\\x41', 'A', false],
  ['\\!doc', '!doc', true],
  ['\\#doc', '#doc', true],
  ['a\\*', 'a*', true],
  ['a\\*', 'a', false],
  ['a\\*', 'abc', false],
  ['\\?', '?', true],
  ['\\?', 'x', false],
  ['a\\/b', 'a/b', true],
  ['a\\/b', 'd/a/b', false],
  ['a\\', 'a', false],
  ['a\\', 'a\\', false],
  ['foo\\/', 'foo/', false],
  ['*.md', 'doc.md', true],
  ['*.md', 'a/doc.md', true],
  ['*.md', 'doc.mdx', false],
  ['z***x', 'zx', true],
  ['z***x', 'z123x', true],
  ['z***x', 'z/x', false],
  ['?a', 'xa', true],
  ['?a', 'a', false],
  ['?a', 'xaa', false],
  ['?a', '\na', true],
  ['a*b?c*d', 'abxcyd', true],
  ['a*b?c*d', 'axbcd', false],
  ['a*b?c*d', 'a\nb1cd', true],
  ['**/x', 'line\nbreak/x', true],
  ['x/**', 'x/y\nz', true],
  ['ab*bc', 'abc', false],
  ['ab*bc', 'abbc', true],
  ['A.MD', 'a.md', true],
  ['a.md', 'A.MD', true],
  ['K', 'k', true],
  ['K', 'K', false],
  ['ſ', 's', false],
  ['s', 'ſ', false],
  ['*.MD', 'a.md', true],
  ['[!a]', 'b', true],
  ['[!a]', 'a', false],
  ['[!a]', '!', true],
  ['[!a]', 'A', false],
  ['[^a]', 'a', false],
  ['[^a]', 'b', true],
  ['[^a]', '^', true],
  ['[]a]', ']', true],
  ['[]a]', 'a', true],
  ['[]a]', 'b', false],
  ['[!]]', ']', false],
  ['[!]]', 'a', true],
  ['[a-c]', 'b', true],
  ['[a-c]', 'C', true],
  ['[a-c]', 'z', false],
  ['[z-a]', 'z', true],
  ['[z-a]', 'a', false],
  ['[z-a]', 'b', false],
  ['[z-a]', '-', false],
  ['[z-a]', 'Z', true],
  ['[Z-A].md', 'z.md', true],
  ['[Z-A].md', 'Z.md', true],
  ['x[[:Z-A].md', 'xz.md', true],
  ['x[[:Z-A].md', 'xZ.md', true],
  ['x[[:Z-A].md', 'x:.md', true],
  ['*.md\n![[:Z-A].md', 'z.md', false],
  ['[a\\-z]', 'a', true],
  ['[a\\-z]', '-', true],
  ['[a\\-z]', 'k', false],
  ['[a-]', '-', true],
  ['[\\]]', ']', true],
  ['[a-\\c]', 'b', true],
  ['[*]', '*', true],
  ['[*]', 'x', false],
  ['[?]', '?', true],
  ['[?]', 'x', false],
  ['x[a/b]y', 'xay', true],
  ['x[a/b]y', 'xby', true],
  ['x[a/b]y', 'd/xay', false],
  ['x[a/b]y', 'x/y', false],
  ['a[/]b', 'a/b', false],
  ['a[!/]b', 'axb', true],
  ['a[!/]b', 'a/b', false],
  ['a[', 'a[', false],
  ['a[', 'a', false],
  ['ab[c', 'abc', false],
  ['ab[c', 'ab[c', false],
  ['[!a', 'b', false],
  ['a[0-9]/', 'a2/p.md', true],
  ['a[0-9]/', 'aX/p.md', false],
  ['a*[!b]', 'ac', true],
  ['a*[!b]', 'ab', false],
  ['*[0-9]*.md', 'abc1.md', true],
  ['*[0-9]*.md', 'abc.md', false],
  ['[[:alnum:]]', '1', true],
  ['[[:alnum:]]', 'b', true],
  ['[[:alnum:]]', '?', false],
  ['[[:alpha:]]', 'Q', true],
  ['[[:alpha:]]', '2', false],
  ['[[:blank:]]', '\t', true],
  ['[[:blank:]]', '\n', false],
  ['[[:cntrl:]]', '\r', true],
  ['[[:cntrl:]]', 'a', false],
  ['[[:digit:]]', '7', true],
  ['[[:digit:]]', 'd', false],
  ['[[:graph:]]', '!', true],
  ['[[:graph:]]', ' ', false],
  ['[[:lower:]]', 'x', true],
  ['[[:lower:]]', 'A', true],
  ['[[:lower:]]', '9', false],
  ['[[:print:]]', ' ', true],
  ['[[:print:]]', '\n', false],
  ['[[:punct:]]', '_', true],
  ['[[:punct:]]', 'Z', false],
  ['[[:space:]]', '\n', true],
  ['[[:space:]]', '0', false],
  ['[[:upper:]]x', 'Ax', true],
  ['[[:upper:]]x', 'ax', true],
  ['[[:upper:]]x', '3x', false],
  ['[[:xdigit:]]', 'f', true],
  ['[[:xdigit:]]', 'g', false],
  ['[![:digit:]]', 'a', true],
  ['[![:digit:]]', '4', false],
  ['[[:digit:]a-f]', 'c', true],
  ['[[:digit:]a-f]', '4', true],
  ['[[:unknown:]]', 'x', false],
  ['[[:unknown:]]', ':', false],
  ['[![:bad:]]', 'p', false],
  ['[[:digit:]', '9', false],
  ['[!A].md', 'a.md', false],
  ['[!A].md', 'A.md', false],
  ['[!A].md', 'b.md', true],
  ['[A].md', 'a.md', true],
  ['[A].md', 'A.md', true],
  ['[a].md', 'A.md', true],
  ['[A-A].md', 'a.md', true],
  ['docs/**\\/note.md', 'docs/note.md', false],
  ['docs/**\\/note.md', 'docs/a/note.md', true],
  ['docs/**\\/note.md', 'docs/a/b/note.md', true],
  ['**\\/foo.md', 'foo.md', false],
  ['**\\/foo.md', 'a/foo.md', true],
  ['[[:digit]ab].md', '[ab].md', true],
  ['[[:digit]ab].md', 'dab].md', true],
  ['[[:digit]ab].md', 'a.md', false],
  ['[[:]ab].md', '[ab].md', true],
  ['[[::]ab].md', '[ab].md', false],
  ['\\B', 'B', true],
  ['\\B', 'b', true],
  ['\\b', 'B', true],
  ['x\\A', 'xA', true],
  ['x\\A', 'xa', true],
  ['x\\a', 'xA', true],
])('case-folded Git ignore semantics: %j on %j => %s', (rules, path, ignored) => {
  const matcher = createGitignoreMatcher();
  for (const rule of rules.split('\n')) matcher.add([rule]);
  expect(matcher.ignores(path)).toBe(ignored);
});

test('question marks consume individual UTF-16 units', () => {
  const matcher = createGitignoreMatcher();
  matcher.add(['?.md']);
  expect(matcher.ignores('🚀.md')).toBe(false);
  matcher.add(['??.md']);
  expect(matcher.ignores('🚀.md')).toBe(true);
});

test('folds non-ASCII literals without expanding a code unit into multiple letters', () => {
  const matcher = createGitignoreMatcher();
  matcher.add(['été.md', 'ß.md']);
  expect(matcher.ignores('ÉTÉ.md')).toBe(true);
  expect(matcher.ignores('SS.md')).toBe(false);
});

test.each(['', 0, null, undefined, {}])('rejects an empty or non-string path %j', (path) => {
  const matcher = createGitignoreMatcher();
  expect(() => Reflect.apply(matcher.ignores, matcher, [path])).toThrow(TypeError);
});

test.each(['.', '..', '...', '/file', './file', '../file', '.../file'])(
  'rejects non-relative path %j',
  (path) => {
    expect(() => createGitignoreMatcher().ignores(path)).toThrow(RangeError);
  },
);

test('treats a backslash as a path separator only on Windows', () => {
  const matcher = createGitignoreMatcher();
  matcher.add(['x\\\\y']);
  expect(matcher.ignores('x\\y')).toBe(process.platform !== 'win32');
});

test('Windows converts ordinary separators and rejects drive and share roots', () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  try {
    const matcher = createGitignoreMatcher();
    matcher.add(['foo/bar', 'x/*']);
    expect(matcher.ignores('foo\\bar')).toBe(true);
    expect(matcher.ignores('x\\file|')).toBe(false);
    expect(matcher.ignores('x\\file\t')).toBe(false);
    expect(matcher.ignores('\\\\?\\C:\\foo')).toBe(false);
    expect(matcher.ignores('C:foo')).toBe(false);
    expect(() => matcher.ignores('C:\\foo')).toThrow(RangeError);
    expect(() => matcher.ignores('c:/foo')).toThrow(RangeError);
    expect(() => matcher.ignores('\\\\host\\share')).toThrow(RangeError);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('nested rule scopes distinguish sibling names while patterns still fold case', () => {
  const matcher = createGitignoreMatcher();
  matcher.add(['*.png']);
  matcher.add(['/draft.md', '!keep.png', 'archive/'], 'Notes[1]');
  expect(matcher.ignores('Notes[1]/Draft.md')).toBe(true);
  expect(matcher.ignores('Notes[1]/sub/draft.md')).toBe(false);
  expect(matcher.ignores('notes[1]/draft.md')).toBe(false);
  expect(matcher.ignores('Notes[1]/sub/keep.png')).toBe(false);
  expect(matcher.ignores('notes[1]/sub/keep.png')).toBe(true);
  expect(matcher.ignores('Notes[1]/sub/archive/note.md')).toBe(true);
  expect(matcher.ignores('notes[1]/sub/archive/note.md')).toBe(false);
});
