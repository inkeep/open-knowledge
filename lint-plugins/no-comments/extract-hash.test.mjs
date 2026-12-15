import { describe, expect, test } from 'vitest';
import {
  SHELL_MUST_FIRE,
  SHELL_MUST_NOT_FIRE,
  SHELL_SENTINEL,
} from './__fixtures__/hash-shapes.fixture.mjs';
import { extractHashComments, hashDialectFor, UnknownHashDialectError } from './extract-hash.mjs';

const shell = (source) => extractHashComments(source, { dialect: 'shell' });
const reportable = (source) => shell(source).filter((c) => c.kind === 'line');
const structural = (source) => shell(source).filter((c) => c.kind !== 'line');

describe('the shell dialect never reads a hash that bash does not read as a comment', () => {
  test.each(SHELL_MUST_NOT_FIRE.map((f) => [`${f.id} ${f.label}`, f]))('%s', (_name, fixture) => {
    expect(shell(fixture.source).map((c) => c.text)).toEqual([SHELL_SENTINEL]);
  });

  test('the polarity is the one the evidence recorded', () => {
    expect(SHELL_MUST_NOT_FIRE).toHaveLength(22);
    expect(SHELL_MUST_NOT_FIRE.every((f) => f.source.endsWith(`${SHELL_SENTINEL}\n`))).toBe(true);
  });
});

describe('the shell dialect reads every hash that bash does read as a comment', () => {
  test.each(SHELL_MUST_FIRE.map((f) => [`${f.id} ${f.label}`, f]))('%s', (_name, fixture) => {
    expect(reportable(fixture.source).map((c) => c.text)).toEqual(fixture.comments);
    expect(structural(fixture.source).map((c) => c.text)).toEqual(fixture.structural ?? []);
  });

  test('the polarity is the one the evidence recorded', () => {
    expect(SHELL_MUST_FIRE).toHaveLength(11);
  });
});

describe('a hash comment carries the same span and position model as a slash comment', () => {
  test('offsets are exact and the text is the byte-exact span', () => {
    const source = 'echo one\necho two # trailing\n';
    const [comment] = reportable(source);
    expect(source.slice(comment.start, comment.end)).toBe('# trailing');
    expect(comment).toMatchObject({
      kind: 'line',
      text: '# trailing',
      line: 2,
      column: 10,
      precededByCode: true,
    });
  });

  test('a whole-line comment reports no preceding code', () => {
    expect(reportable('# alone\n')[0].precededByCode).toBe(false);
  });
});

describe('line one is structural, and only line one', () => {
  test('the shebang is its own kind, so no lane reports it as a comment', () => {
    expect(structural('#!/bin/sh\n# real\n').map((c) => c.kind)).toEqual(['shebang']);
  });

  test('a hash on line one that is not a shebang is an ordinary comment', () => {
    expect(structural('# plain\n')).toEqual([]);
    expect(reportable('# plain\n').map((c) => c.text)).toEqual(['# plain']);
  });
});

describe('a dialect the extractor does not implement fails loud', () => {
  test('an unmapped extension names itself rather than defaulting to a grammar', () => {
    expect(() => hashDialectFor('config/app.toml')).toThrow(UnknownHashDialectError);
    expect(() => hashDialectFor('config/app.toml')).toThrow(/app\.toml/);
    expect(() => extractHashComments('# x\n', { dialect: 'toml' })).toThrow(
      UnknownHashDialectError,
    );
  });

  test('the shell dialect is mapped by extension', () => {
    expect(hashDialectFor('scripts/build.sh')).toBe('shell');
  });

  test('an extensionless member resolves through the extensions its unit declares', () => {
    expect(hashDialectFor('.husky/pre-commit', { extensions: ['.sh'] })).toBe('shell');
    expect(() => hashDialectFor('.husky/pre-commit', { extensions: ['.sh', '.yml'] })).toThrow(
      UnknownHashDialectError,
    );
  });
});
