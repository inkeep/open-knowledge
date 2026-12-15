import { afterAll, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../../../../test-support/temp-dir.test-helper.ts';
import { isNotionExport } from './detect.ts';
import { walkFiles } from './fs-walk.ts';
import { makeTree as populateTree } from './mktree.test-helper.ts';

const makeTempDir = createTempDirFactory(afterAll);

function makeTree(files: Parameters<typeof populateTree>[1]): string {
  return populateTree(makeTempDir('ok-migrate-'), files);
}

const ID = 'abcdef0123456789abcdef0123456789';

describe('isNotionExport', () => {
  test('detects an id-suffixed markdown filename', () => {
    const root = makeTree({ [`Content Plan ${ID}.md`]: '# Content Plan\n' });
    expect(isNotionExport(walkFiles(root))).toBe(true);
  });

  test('detects a database _all.csv', () => {
    const root = makeTree({ [`Content Plan ${ID}_all.csv`]: 'a,b\n1,2\n' });
    expect(isNotionExport(walkFiles(root))).toBe(true);
  });

  test('detects an inline base64 image blob', () => {
    const root = makeTree({ 'page.md': '# P\n\n[](data:image/png;base64,iVBORw0KGgo=)\n' });
    expect(isNotionExport(walkFiles(root))).toBe(true);
  });

  test('returns false for an ordinary markdown directory', () => {
    const root = makeTree({ 'notes.md': '# Notes\n\nJust text.\n', 'readme.md': '# Readme\n' });
    expect(isNotionExport(walkFiles(root))).toBe(false);
  });

  test('ignores signals inside dot-directories', () => {
    const root = makeTree({ [`.openknowledge/cache/x ${ID}.md`]: 'x', 'plain.md': '# plain\n' });
    expect(isNotionExport(walkFiles(root))).toBe(false);
  });
});
