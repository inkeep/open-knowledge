import { describe, expect, test } from 'vitest';
import { symlinkRow } from '@/lib/brain-listing.test-helper';
import { countEntries } from './EmptyEditorState';

describe('countEntries() — onboarding gate', () => {
  test('counts top-level documents and folders', () => {
    expect(
      countEntries([
        { kind: 'document', documentPath: 'INDEX' },
        { kind: 'folder', path: 'brain' },
      ]),
    ).toBe(2);
  });

  test('skips asset entries (only document + folder count)', () => {
    expect(
      countEntries([
        { kind: 'document', documentPath: 'INDEX' },
        { kind: 'asset', path: 'images/logo.png' },
      ]),
    ).toBe(1);
  });

  test('skips link entries, which are neither a document nor a folder', () => {
    expect(
      countEntries([
        { kind: 'document', documentPath: 'INDEX' },
        { kind: 'folder', path: 'docs' },
        symlinkRow('notes', 'docs'),
      ]),
    ).toBe(2);
  });

  test('skips dotfile-prefixed top-level entries', () => {
    expect(
      countEntries([
        { kind: 'folder', path: '.private' },
        { kind: 'document', documentPath: '.config' },
      ]),
    ).toBe(0);
  });

  test('skips entries with a hidden segment at any depth', () => {
    expect(
      countEntries([
        { kind: 'document', documentPath: 'brain/.archived/note' },
        { kind: 'folder', path: 'brain/.archived' },
      ]),
    ).toBe(0);
  });

  test('keeps non-hidden entries when hidden entries are mixed in', () => {
    expect(
      countEntries([
        { kind: 'document', documentPath: 'brain/index' },
        { kind: 'folder', path: '.private' },
        { kind: 'document', documentPath: '.config' },
        { kind: 'folder', path: 'brain' },
      ]),
    ).toBe(2);
  });

  test('returns 0 when every entry is hidden — gates onboarding view', () => {
    expect(
      countEntries([
        { kind: 'folder', path: '.private' },
        { kind: 'document', documentPath: '.private/notes' },
      ]),
    ).toBe(0);
  });

  test('sidebar view toggles cannot alter the gate — the counter has no axis input', () => {
    expect(
      countEntries([
        { kind: 'document', documentPath: 'INDEX' },
        { kind: 'folder', path: 'brain' },
        { kind: 'document', documentPath: '.scratch/wip' },
        { kind: 'document', documentPath: '.openknowledge/skills/research/SKILL' },
      ]),
    ).toBe(2);
  });
});
