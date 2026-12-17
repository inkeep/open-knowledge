import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterAll, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../test-support/temp-dir.test-helper.ts';
import { RecentlyRemovedDocs } from './recently-removed-docs.ts';
import {
  loadRemovedDocsJournal,
  removedDocsJournalPath,
  saveRemovedDocsJournal,
} from './removed-docs-journal.ts';

const makeTempDir = createTempDirFactory(afterAll);

function makeBrainDir(): string {
  return makeTempDir('ok-removed-docs-journal-');
}

describe('removed-docs journal — round trip', () => {
  test('save + load preserves entries, kinds, targets, timestamps, and order', () => {
    const brainDir = makeBrainDir();
    const cache = new RecentlyRemovedDocs(10, { now: () => 1111 });
    cache.setDeleted(storedDocumentPath('notes/gone.md'));
    cache.setRenamed(storedDocumentPath('old-name.md'), storedDocumentPath('new-name.md'));

    saveRemovedDocsJournal(brainDir, cache.entries());
    expect(JSON.parse(readFileSync(removedDocsJournalPath(brainDir), 'utf8'))).toEqual({
      version: 2,
      entries: [
        { docName: 'notes/gone.md', kind: 'deleted', addedAt: 1111 },
        { docName: 'old-name.md', kind: 'renamed', newDocName: 'new-name.md', addedAt: 1111 },
      ],
    });
    const loaded = loadRemovedDocsJournal(brainDir);

    expect(loaded).toEqual([
      ['notes/gone.md', { kind: 'deleted', addedAt: 1111 }],
      ['old-name.md', { kind: 'renamed', newDocumentPath: 'new-name.md', addedAt: 1111 }],
    ]);
  });

  test('restore() re-populates a cache verbatim (addedAt preserved, unlike setDeleted)', () => {
    const brainDir = makeBrainDir();
    const original = new RecentlyRemovedDocs(10, { now: () => 2222 });
    original.setDeleted(storedDocumentPath('doomed.md'));
    saveRemovedDocsJournal(brainDir, original.entries());

    const reloaded = new RecentlyRemovedDocs(10, { now: () => 9999 });
    for (const [documentPath, entry] of loadRemovedDocsJournal(brainDir)) {
      reloaded.restore(documentPath, entry);
    }

    expect(reloaded.get(storedDocumentPath('doomed.md'))).toEqual({
      kind: 'deleted',
      addedAt: 2222,
    });
  });

  test('missing journal file loads as empty', () => {
    expect(loadRemovedDocsJournal(makeBrainDir())).toEqual([]);
  });

  test('corrupt JSON loads as empty instead of throwing', () => {
    const brainDir = makeBrainDir();
    const path = removedDocsJournalPath(brainDir);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{not json', 'utf-8');
    expect(loadRemovedDocsJournal(brainDir)).toEqual([]);
  });

  test('unknown version or malformed entries are dropped, valid ones kept', () => {
    const brainDir = makeBrainDir();
    const path = removedDocsJournalPath(brainDir);
    mkdirSync(dirname(path), { recursive: true });

    writeFileSync(path, JSON.stringify({ version: 99, entries: [] }), 'utf-8');
    expect(loadRemovedDocsJournal(brainDir)).toEqual([]);

    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        entries: [
          { docName: 'ok-entry.md', kind: 'deleted', addedAt: 5 },
          { docName: '', kind: 'deleted', addedAt: 5 },
          { docName: 'no-kind.md', addedAt: 5 },
          { docName: 'renamed-no-target.md', kind: 'renamed', addedAt: 5 },
          'not-an-object',
        ],
      }),
      'utf-8',
    );
    expect(loadRemovedDocsJournal(brainDir)).toEqual([
      ['ok-entry.md', { kind: 'deleted', addedAt: 5 }],
    ]);
  });
});

describe('removed-docs journal — missing project folder', () => {
  test('saving for a project folder that no longer exists creates nothing', () => {
    const brainDir = join(makeBrainDir(), 'moved-away');
    saveRemovedDocsJournal(brainDir, [
      [storedDocumentPath('gone.md'), { kind: 'deleted', addedAt: 1 }],
    ]);
    expect(existsSync(brainDir)).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')(
  'removed-docs journal — links in the state folder',
  () => {
    const entries = [
      [storedDocumentPath('gone.md'), { kind: 'deleted', addedAt: 7 }],
    ] satisfies Parameters<typeof saveRemovedDocsJournal>[1];

    function outsideFile(): string {
      const path = join(makeTempDir('ok-removed-docs-outside-'), 'notes.txt');
      writeFileSync(path, 'outside\n', 'utf-8');
      return path;
    }

    test.each([
      ['the temporary name beside the journal', (journal: string) => `${journal}.tmp`],
      ['the journal path', (journal: string) => journal],
    ])('a save with a link at %s leaves the linked file unchanged', (_where, linkAt) => {
      const brainDir = makeBrainDir();
      const journal = removedDocsJournalPath(brainDir);
      mkdirSync(dirname(journal), { recursive: true });
      const outside = outsideFile();
      symlinkSync(outside, linkAt(journal));

      saveRemovedDocsJournal(brainDir, entries);

      expect(readFileSync(outside, 'utf-8')).toBe('outside\n');
      expect(loadRemovedDocsJournal(brainDir)).toEqual([
        ['gone.md', { kind: 'deleted', addedAt: 7 }],
      ]);
    });
  },
);

describe('RecentlyRemovedDocs — onMutate hook (journal wiring point)', () => {
  test('fires on set, delete, and restore — not on get/has/peek/entries', () => {
    let mutations = 0;
    const cache = new RecentlyRemovedDocs(10, { onMutate: () => mutations++ });

    cache.setDeleted(storedDocumentPath('a.md'));
    expect(mutations).toBe(1);
    cache.setRenamed(storedDocumentPath('b.md'), storedDocumentPath('c.md'));
    expect(mutations).toBe(2);
    cache.restore(storedDocumentPath('d.md'), { kind: 'deleted', addedAt: 1 });
    expect(mutations).toBe(3);

    cache.get(storedDocumentPath('a.md'));
    cache.has(storedDocumentPath('a.md'));
    cache.peek(storedDocumentPath('a.md'));
    cache.entries();
    expect(mutations).toBe(3);

    cache.delete(storedDocumentPath('a.md'));
    expect(mutations).toBe(4);
    cache.delete(storedDocumentPath('a.md'));
    expect(mutations).toBe(4);
  });
});
