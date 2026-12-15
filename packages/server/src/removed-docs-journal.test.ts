import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
    cache.setDeleted('notes/gone');
    cache.setRenamed('old-name', 'new-name');

    saveRemovedDocsJournal(brainDir, cache.entries());
    const loaded = loadRemovedDocsJournal(brainDir);

    expect(loaded).toEqual([
      ['notes/gone', { kind: 'deleted', addedAt: 1111 }],
      ['old-name', { kind: 'renamed', newDocName: 'new-name', addedAt: 1111 }],
    ]);
  });

  test('restore() re-populates a cache verbatim (addedAt preserved, unlike setDeleted)', () => {
    const brainDir = makeBrainDir();
    const original = new RecentlyRemovedDocs(10, { now: () => 2222 });
    original.setDeleted('doomed');
    saveRemovedDocsJournal(brainDir, original.entries());

    const reloaded = new RecentlyRemovedDocs(10, { now: () => 9999 });
    for (const [docName, entry] of loadRemovedDocsJournal(brainDir)) {
      reloaded.restore(docName, entry);
    }

    expect(reloaded.get('doomed')).toEqual({ kind: 'deleted', addedAt: 2222 });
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
        version: 1,
        entries: [
          { docName: 'ok-entry', kind: 'deleted', addedAt: 5 },
          { docName: '', kind: 'deleted', addedAt: 5 },
          { docName: 'no-kind', addedAt: 5 },
          { docName: 'renamed-no-target', kind: 'renamed', addedAt: 5 },
          'not-an-object',
        ],
      }),
      'utf-8',
    );
    expect(loadRemovedDocsJournal(brainDir)).toEqual([
      ['ok-entry', { kind: 'deleted', addedAt: 5 }],
    ]);
  });
});

describe('removed-docs journal — missing project folder', () => {
  test('saving for a project folder that no longer exists creates nothing', () => {
    const brainDir = join(makeBrainDir(), 'moved-away');
    saveRemovedDocsJournal(brainDir, [['gone', { kind: 'deleted', addedAt: 1 }]]);
    expect(existsSync(brainDir)).toBe(false);
  });
});

describe('RecentlyRemovedDocs — onMutate hook (journal wiring point)', () => {
  test('fires on set, delete, and restore — not on get/has/peek/entries', () => {
    let mutations = 0;
    const cache = new RecentlyRemovedDocs(10, { onMutate: () => mutations++ });

    cache.setDeleted('a');
    expect(mutations).toBe(1);
    cache.setRenamed('b', 'c');
    expect(mutations).toBe(2);
    cache.restore('d', { kind: 'deleted', addedAt: 1 });
    expect(mutations).toBe(3);

    cache.get('a');
    cache.has('a');
    cache.peek('a');
    cache.entries();
    expect(mutations).toBe(3);

    cache.delete('a');
    expect(mutations).toBe(4);
    cache.delete('a');
    expect(mutations).toBe(4);
  });
});
