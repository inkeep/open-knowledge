import { describe, expect, test } from 'vitest';
import { expandBraces, parseScopeConfig, ScopeConfigError, stripJsonc } from './config.mjs';

const MINIMAL = {
  version: 1,
  families: { ts: { extensions: ['.ts'], extractor: 'c-family' } },
  units: [{ id: 'src', family: 'ts', roots: ['packages/**/src'] }],
  exclude: [],
};

const parse = (value) => parseScopeConfig(JSON.stringify(value), { configPath: '/t/cfg.jsonc' });

describe('stripJsonc', () => {
  test('blanks comments in place so JSON.parse reports the authored position', () => {
    const text = '{\n  // a line comment\n  "version": 1 /* trailing */\n}';
    const stripped = stripJsonc(text);
    expect(JSON.parse(stripped)).toEqual({ version: 1 });
    expect(stripped.split('\n')).toHaveLength(4);
  });

  test('leaves comment-shaped text inside strings alone', () => {
    const text = '{"a": "https://example.test/x", "b": "/* not a comment */"}';
    expect(JSON.parse(stripJsonc(text))).toEqual({
      a: 'https://example.test/x',
      b: '/* not a comment */',
    });
  });

  test('blanks by UTF-16 code unit, so an astral character does not shift the span', () => {
    const text = '{\n  // \u{1D106} comment\n  "a": "\u{1D106}"\n}';
    const stripped = stripJsonc(text);
    expect(stripped).toHaveLength(text.length);
    expect(JSON.parse(stripped)).toEqual({ a: '\u{1D106}' });
  });

  test('drops trailing commas an editor may leave behind', () => {
    expect(JSON.parse(stripJsonc('{"a": [1, 2,], "b": 3,}'))).toEqual({ a: [1, 2], b: 3 });
  });

  test('keeps a comma that only looks trailing because a string contains a brace', () => {
    expect(JSON.parse(stripJsonc('{"a": "x,}", "b": 1}'))).toEqual({ a: 'x,}', b: 1 });
  });
});

describe('expandBraces', () => {
  test('expands one alternation into one glob per member', () => {
    expect(expandBraces('**/*.fixture.{ts,tsx,mjs}')).toEqual([
      '**/*.fixture.ts',
      '**/*.fixture.tsx',
      '**/*.fixture.mjs',
    ]);
  });

  test('expands nested alternations to their cross product', () => {
    expect(expandBraces('{a,b}/{c,d}')).toEqual(['a/c', 'a/d', 'b/c', 'b/d']);
  });

  test('leaves a brace-free glob as a single member', () => {
    expect(expandBraces('packages/**/src/**/*.ts')).toEqual(['packages/**/src/**/*.ts']);
  });

  test('refuses an unbalanced brace rather than emitting it for the matcher to reject', () => {
    expect(() => expandBraces('a/{b,c')).toThrow(/unbalanced/);
  });
});

describe('membership derivation', () => {
  test('include is roots times the family extensions, never restated', () => {
    const config = parse({
      ...MINIMAL,
      families: { ts: { extensions: ['.ts', '.tsx'], extractor: 'c-family' } },
      units: [{ id: 'src', family: 'ts', roots: ['packages/**/src', 'docs'] }],
    });
    expect(config.include).toEqual([
      'packages/**/src/**/*.ts',
      'packages/**/src/**/*.tsx',
      'docs/**/*.ts',
      'docs/**/*.tsx',
    ]);
  });

  test('the repository root is the one non-recursive root', () => {
    const config = parse({
      ...MINIMAL,
      families: { cfg: { extensions: ['.ts', '.mts'], extractor: 'c-family' } },
      units: [{ id: 'root-configs', family: 'cfg', roots: ['.'] }],
    });
    expect(config.include).toEqual(['*.ts', '*.mts']);
  });

  test('explicit files are members whatever their extension', () => {
    const config = parse({
      ...MINIMAL,
      units: [
        { id: 'hooks', family: 'ts', roots: [], files: ['.husky/pre-push'], allowEmpty: true },
      ],
    });
    expect(config.include).toEqual(['.husky/pre-push']);
    expect(config.units[0].files).toEqual(['.husky/pre-push']);
  });

  test('walk roots are the first segment of each declared root', () => {
    const config = parse({
      ...MINIMAL,
      units: [
        { id: 'a', family: 'ts', roots: ['packages/**/src', '.github/scripts'] },
        { id: 'b', family: 'ts', roots: ['packages/**/tests', '.'] },
      ],
    });
    expect(config.walkRoots).toEqual(['.github', 'packages']);
  });

  test('a directory-name-shaped exclude becomes a walk prune, a path-shaped one does not', () => {
    const config = parse({
      ...MINIMAL,
      exclude: ['**/node_modules/**', '**/dist/**', 'packages/app/src/build/**', '**/*.d.ts'],
    });
    expect(config.pruneDirectories).toEqual(['dist', 'node_modules']);
  });

  test('brace forms in exclude expand at load so the matcher never sees a brace', () => {
    const config = parse({ ...MINIMAL, exclude: ['**/*.fixture.{ts,tsx}'] });
    expect(config.exclude).toEqual(['**/*.fixture.ts', '**/*.fixture.tsx']);
  });
});

describe('declared paths', () => {
  test('a glob-bearing root declares only its literal prefix, so existence stays checkable', () => {
    const config = parse({
      ...MINIMAL,
      units: [
        { id: 'a', family: 'ts', roots: ['packages/**/src', '.github/scripts', '.'] },
        { id: 'b', family: 'ts', roots: [], files: ['.husky/pre-push'], allowEmpty: true },
      ],
    });
    expect(config.declaredPaths).toEqual([
      { unit: 'a', kind: 'root', path: 'packages' },
      { unit: 'a', kind: 'root', path: '.github/scripts' },
      { unit: 'b', kind: 'file', path: '.husky/pre-push' },
    ]);
  });
});

describe('config errors name the file and the key', () => {
  const cases = [
    ['units[0].family', { ...MINIMAL, units: [{ id: 'x', family: 'nope', roots: ['a'] }] }, /nope/],
    ['units', { ...MINIMAL, units: [] }, /at least one/],
    ['units[1].id', { ...MINIMAL, units: [...MINIMAL.units, MINIMAL.units[0]] }, /duplicate/],
    [
      'families.ts.extensions[0]',
      { ...MINIMAL, families: { ts: { extensions: ['ts'], extractor: 'c-family' } } },
      /leading dot/,
    ],
    [
      'families.ts.extractor',
      { ...MINIMAL, families: { ts: { extensions: ['.ts'] } } },
      /extractor/,
    ],
    ['exclude', { ...MINIMAL, exclude: 'nope' }, /array/],
  ];

  test.each(cases)('%s', (key, value, detail) => {
    let thrown;
    try {
      parse(value);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ScopeConfigError);
    expect(thrown.configPath).toBe('/t/cfg.jsonc');
    expect(thrown.key).toBe(key);
    expect(thrown.message).toMatch(detail);
    expect(thrown.message).toContain('/t/cfg.jsonc');
  });

  test('a syntax error carries the config path', () => {
    expect(() => parseScopeConfig('{', { configPath: '/t/cfg.jsonc' })).toThrow(ScopeConfigError);
  });
});
