import type { DocumentListEntry } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { symlinkRow } from './brain-listing.test-helper';
import { countListedEntries, countVisibleEntries } from './onboarding-document-count';

type Entry = DocumentListEntry;

const base = {
  docExt: '.md',
  size: 0,
  modified: '2026-06-30',
  isSymlink: false,
  canonicalDocName: null,
  targetPath: null,
} as const;

const doc = (docName: string): Entry => ({ ...base, kind: 'document', docName }) as Entry;
const folder = (path: string): Entry => ({ ...base, kind: 'folder', path }) as Entry;
const asset = (path: string): Entry =>
  ({ ...base, kind: 'asset', path, assetExt: '.png', referencedBy: [] }) as Entry;
const file = (path: string): Entry => ({ ...base, kind: 'file', path }) as Entry;

describe('countVisibleEntries', () => {
  test('an empty brain counts zero', () => {
    expect(countVisibleEntries([])).toBe(0);
  });

  test('counts documents', () => {
    expect(countVisibleEntries([doc('welcome'), doc('notes')])).toBe(2);
  });

  test('counts visible folders', () => {
    expect(countVisibleEntries([folder('guides'), folder('references')])).toBe(2);
  });

  test('counts documents and folders together', () => {
    expect(countVisibleEntries([doc('welcome'), folder('guides'), doc('notes')])).toBe(3);
  });

  test('excludes assets and bare non-markdown files', () => {
    expect(countVisibleEntries([doc('welcome'), asset('logo.png'), file('data.csv')])).toBe(1);
  });

  test('a link is counted neither as a document nor as a folder', () => {
    expect(
      countVisibleEntries([doc('welcome'), folder('guides'), symlinkRow('notes', 'guides')]),
    ).toBe(2);
  });

  test('excludes hidden entries (dotfiles, .openknowledge config, .git)', () => {
    expect(
      countVisibleEntries([doc('welcome'), doc('.openknowledge/config'), folder('.git')]),
    ).toBe(1);
  });

  test('excludes entries that ship without a docName or path', () => {
    expect(countVisibleEntries([doc(''), folder('')])).toBe(0);
  });

  test('sidebar view toggles cannot alter the count — the counter has no axis input', () => {
    expect(
      countVisibleEntries([
        doc('welcome'),
        folder('guides'),
        doc('.scratch/wip'),
        doc('.openknowledge/skills/research/SKILL'),
        asset('logo.png'),
        file('data.csv'),
      ]),
    ).toBe(2);
  });
});

describe('countListedEntries', () => {
  test('counts the listed pages and folders the file tree shows', () => {
    expect(
      countListedEntries({
        pages: new Set(['welcome', 'guides/start', '.scratch/wip', '.open-knowledge/config']),
        folderPaths: new Set(['guides', '.git']),
      }),
    ).toBe(3);
  });

  test('an empty listing counts nothing', () => {
    expect(countListedEntries({ pages: new Set(), folderPaths: new Set() })).toBe(0);
  });
});
