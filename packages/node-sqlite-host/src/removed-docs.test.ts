import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { getLocalDir, getLogger, loadRemovedDocsJournal } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { openFolderRemovedDocs } from './removed-docs.ts';

const log = getLogger('removed-docs-test');
let brainDir: string;

beforeEach(async () => {
  brainDir = await mkdtemp(join(tmpdir(), 'removed-docs-'));
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(brainDir, { recursive: true, force: true });
  await rm(`${brainDir}-moved`, { recursive: true, force: true });
});

function journalPath(): string {
  return join(getLocalDir(brainDir), 'removed-docs.json');
}

function journaledNames(): string[] {
  return loadRemovedDocsJournal(brainDir).map(([name]) => name);
}

test('a change seen before restore is saved once restored, without a close', async () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.noteChange({
    kind: 'renamed',
    from: storedDocumentPath('early.md'),
    to: storedDocumentPath('moved.md'),
  });
  await Promise.resolve();
  vi.advanceTimersByTime(5_000);
  expect(journaledNames()).toEqual([]);
  journal.restore(() => false);
  await Promise.resolve();
  expect(journaledNames()).toEqual(['early.md']);
});

test('a late delete of the old path preserves the rename redirect', () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  const from = storedDocumentPath('old.md');
  const to = storedDocumentPath('new.md');
  journal.noteChange({ kind: 'renamed', from, to });
  journal.noteChange({ kind: 'deleted', path: from });
  expect(journal.cache.renamedTo(from)).toBe(to);
});

test('moving a document back clears the redirect its first move left at the name it returns to', () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({
    kind: 'renamed',
    from: storedDocumentPath('notes/a.md'),
    to: storedDocumentPath('notes/b.md'),
  });
  journal.noteChange({
    kind: 'renamed',
    from: storedDocumentPath('notes/b.md'),
    to: storedDocumentPath('notes/a.md'),
  });
  expect(journal.cache.peek(storedDocumentPath('notes/a.md'))).toBeUndefined();
  expect(journal.cache.peek(storedDocumentPath('notes/b.md'))).toMatchObject({
    kind: 'renamed',
    newDocumentPath: 'notes/a.md',
  });
});

test('after the final flush, later changes never write the journal', async () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.cache.setDeleted(storedDocumentPath('kept.md'));
  journal.noteChange({ kind: 'deleted', path: storedDocumentPath('noted.md') });
  journal.flush();
  journal.cache.setDeleted(storedDocumentPath('after-close.md'));
  journal.noteChange({ kind: 'deleted', path: storedDocumentPath('noted-after-close.md') });
  journal.saveNotedChanges();
  journal.flush();
  await Promise.resolve();
  vi.advanceTimersByTime(5_000);
  expect(journaledNames()).toEqual(['kept.md', 'noted.md']);
});

test('a discarded journal drops its pending save', async () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.cache.setDeleted(storedDocumentPath('pending.md'));
  journal.noteChange({ kind: 'deleted', path: storedDocumentPath('noted.md') });
  journal.discard();
  journal.saveNotedChanges();
  await Promise.resolve();
  vi.advanceTimersByTime(5_000);
  expect(journaledNames()).toEqual([]);
});

test('changes noted from disk wait for one save of them all, and a second save with nothing new writes nothing', async () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  for (const name of ['first', 'second', 'third']) {
    journal.noteChange({ kind: 'deleted', path: storedDocumentPath(`${name}.md`) });
    await Promise.resolve();
  }
  expect(journaledNames()).toEqual([]);
  journal.saveNotedChanges();
  expect(journaledNames()).toEqual(['first.md', 'second.md', 'third.md']);
  await rm(journalPath());
  journal.saveNotedChanges();
  expect(existsSync(journalPath())).toBe(false);
});

test('a removal made in the app saves the changes noted from disk before it with its own', async () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({ kind: 'deleted', path: storedDocumentPath('outside.md') });
  journal.cache.setDeleted(storedDocumentPath('in-app.md'));
  await Promise.resolve();
  expect(journaledNames()).toEqual(['outside.md', 'in-app.md']);
  await rm(journalPath());
  journal.saveNotedChanges();
  expect(existsSync(journalPath())).toBe(false);
});

test('a name renamed on disk answers where its page is now, until the name is reused', () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({
    kind: 'renamed',
    from: storedDocumentPath('draft.md'),
    to: storedDocumentPath('moved.md'),
  });
  journal.cache.setRenamed(storedDocumentPath('moved.md'), storedDocumentPath('final.md'));
  expect(journal.renamedOnDiskTo(storedDocumentPath('draft.md'))).toBe('final.md');
  expect(journal.renamedOnDiskTo(storedDocumentPath('moved.md'))).toBeUndefined();

  journal.noteChange({ kind: 'created', path: storedDocumentPath('draft.md') });
  expect(journal.renamedOnDiskTo(storedDocumentPath('draft.md'))).toBeUndefined();
});

test('a name renamed on disk and later renamed away in the app answers nothing for the disk rename', () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({
    kind: 'renamed',
    from: storedDocumentPath('draft.md'),
    to: storedDocumentPath('moved.md'),
  });
  journal.cache.delete(storedDocumentPath('draft.md'));
  journal.cache.setRenamed(storedDocumentPath('draft.md'), storedDocumentPath('elsewhere.md'));
  expect(journal.renamedOnDiskTo(storedDocumentPath('draft.md'))).toBeUndefined();
});

test('a name reused after a disk rename stops answering, even when the app later renames it to the same place', () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({
    kind: 'renamed',
    from: storedDocumentPath('draft.md'),
    to: storedDocumentPath('moved.md'),
  });
  journal.noteChange({ kind: 'created', path: storedDocumentPath('draft.md') });
  journal.cache.setRenamed(storedDocumentPath('draft.md'), storedDocumentPath('moved.md'));
  expect(journal.renamedOnDiskTo(storedDocumentPath('draft.md'))).toBeUndefined();
});

test('closing after the brain folder was moved away does not recreate it', async () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.cache.setDeleted(storedDocumentPath('before-move.md'));
  await Promise.resolve();
  expect(journaledNames()).toEqual(['before-move.md']);
  await rename(brainDir, `${brainDir}-moved`);
  journal.cache.setDeleted(storedDocumentPath('after-move.md'));
  await Promise.resolve();
  journal.flush();
  expect(existsSync(brainDir)).toBe(false);
});

test('forgetting an erased page’s name removes its deleted entry from the saved journal at once', () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({ kind: 'deleted', path: storedDocumentPath('plan.md') });
  journal.noteChange({ kind: 'deleted', path: storedDocumentPath('kept.md') });
  journal.saveNotedChanges();
  journal.flush();
  const reopened = openFolderRemovedDocs(brainDir, log);
  reopened.restore(() => false);

  reopened.forget(storedDocumentPath('plan.md'));

  expect(journaledNames()).toEqual(['kept.md']);
  expect(reopened.cache.peek(storedDocumentPath('plan.md'))).toBeUndefined();
});

test('forgetting a name keeps a rename redirect recorded at it', () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({
    kind: 'renamed',
    from: storedDocumentPath('plan.md'),
    to: storedDocumentPath('plan-2.md'),
  });

  journal.forget(storedDocumentPath('plan.md'));

  expect(journal.cache.peek(storedDocumentPath('plan.md'))).toMatchObject({
    kind: 'renamed',
    newDocumentPath: 'plan-2.md',
  });
});

test('a name forgotten before restore is not brought back from the saved journal and is dropped from it', async () => {
  const first = openFolderRemovedDocs(brainDir, log);
  first.restore(() => false);
  first.noteChange({ kind: 'deleted', path: storedDocumentPath('plan.md') });
  first.noteChange({ kind: 'deleted', path: storedDocumentPath('kept.md') });
  first.flush();
  const journal = openFolderRemovedDocs(brainDir, log);

  journal.forget(storedDocumentPath('plan.md'));
  journal.restore(() => false);
  await Promise.resolve();

  expect(journal.cache.peek(storedDocumentPath('plan.md'))).toBeUndefined();
  expect(journaledNames()).toEqual(['kept.md']);
});

test('a forget whose save fails keeps the name, so a retry removes it from the saved journal', async () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({ kind: 'deleted', path: storedDocumentPath('plan.md') });
  journal.noteChange({ kind: 'deleted', path: storedDocumentPath('kept.md') });
  journal.saveNotedChanges();
  journal.flush();
  const reopened = openFolderRemovedDocs(brainDir, log);
  reopened.restore(() => false);
  await mkdir(`${journalPath()}.tmp`);

  expect(() => reopened.forget(storedDocumentPath('plan.md'))).toThrow();
  await Promise.resolve();
  expect(journaledNames()).toEqual(['plan.md', 'kept.md']);

  await rm(`${journalPath()}.tmp`, { recursive: true });
  reopened.forget(storedDocumentPath('plan.md'));

  expect(journaledNames()).toEqual(['kept.md']);
  expect(reopened.cache.peek(storedDocumentPath('plan.md'))).toBeUndefined();
});
