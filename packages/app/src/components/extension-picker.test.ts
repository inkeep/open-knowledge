import { fileNameTitle, isDocExtension } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { describe, expect, test } from 'vitest';

describe('isDocExtension', () => {
  test('accepts the two supported extensions', () => {
    expect(isDocExtension('.md')).toBe(true);
    expect(isDocExtension('.mdx')).toBe(true);
  });

  test('rejects any other string', () => {
    expect(isDocExtension('.txt')).toBe(false);
    expect(isDocExtension('md')).toBe(false);
    expect(isDocExtension('')).toBe(false);
    expect(isDocExtension('.MD')).toBe(false);
  });
});

describe('fileNameTitle', () => {
  test('removes a supported extension from the tail', () => {
    expect(fileNameTitle('foo.md')).toBe('foo');
    expect(fileNameTitle('foo.mdx')).toBe('foo');
    expect(fileNameTitle('nested/path/file.mdx')).toBe('nested/path/file');
  });

  test('is case-insensitive', () => {
    expect(fileNameTitle('foo.MD')).toBe('foo');
    expect(fileNameTitle('foo.MDX')).toBe('foo');
  });

  test('passes through strings with no supported extension', () => {
    expect(fileNameTitle('foo')).toBe('foo');
    expect(fileNameTitle('foo.txt')).toBe('foo.txt');
    expect(fileNameTitle('')).toBe('');
  });
});
