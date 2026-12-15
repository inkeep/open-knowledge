import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  journal.noteChange({ kind: 'renamed', from: 'early', to: 'moved' });
  await Promise.resolve();
  vi.advanceTimersByTime(5_000);
  expect(journaledNames()).toEqual([]);
  journal.restore(() => false);
  await Promise.resolve();
  expect(journaledNames()).toEqual(['early']);
});

test('moving a document back clears the redirect its first move left at the name it returns to', () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({ kind: 'renamed', from: 'notes/a', to: 'notes/b' });
  journal.noteChange({ kind: 'renamed', from: 'notes/b', to: 'notes/a' });
  expect(journal.cache.peek('notes/a')).toBeUndefined();
  expect(journal.cache.peek('notes/b')).toMatchObject({ kind: 'renamed', newDocName: 'notes/a' });
});

test('after the final flush, later changes never write the journal', async () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.cache.setDeleted('kept');
  journal.noteChange({ kind: 'deleted', name: 'noted' });
  journal.flush();
  journal.cache.setDeleted('after-close');
  journal.noteChange({ kind: 'deleted', name: 'noted-after-close' });
  journal.saveNotedChanges();
  journal.flush();
  await Promise.resolve();
  vi.advanceTimersByTime(5_000);
  expect(journaledNames()).toEqual(['kept', 'noted']);
});

test('a discarded journal drops its pending save', async () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.cache.setDeleted('pending');
  journal.noteChange({ kind: 'deleted', name: 'noted' });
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
    journal.noteChange({ kind: 'deleted', name });
    await Promise.resolve();
  }
  expect(journaledNames()).toEqual([]);
  journal.saveNotedChanges();
  expect(journaledNames()).toEqual(['first', 'second', 'third']);
  await rm(journalPath());
  journal.saveNotedChanges();
  expect(existsSync(journalPath())).toBe(false);
});

test('a removal made in the app saves the changes noted from disk before it with its own', async () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({ kind: 'deleted', name: 'outside' });
  journal.cache.setDeleted('in-app');
  await Promise.resolve();
  expect(journaledNames()).toEqual(['outside', 'in-app']);
  await rm(journalPath());
  journal.saveNotedChanges();
  expect(existsSync(journalPath())).toBe(false);
});

test('a name renamed on disk answers where its page is now, until the name is reused', () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({ kind: 'renamed', from: 'draft', to: 'moved' });
  journal.cache.setRenamed('moved', 'final');
  expect(journal.renamedOnDiskTo('draft')).toBe('final');
  expect(journal.renamedOnDiskTo('moved')).toBeUndefined();

  journal.noteChange({ kind: 'created', name: 'draft' });
  expect(journal.renamedOnDiskTo('draft')).toBeUndefined();
});

test('a name renamed on disk and later renamed away in the app answers nothing for the disk rename', () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({ kind: 'renamed', from: 'draft', to: 'moved' });
  journal.cache.delete('draft');
  journal.cache.setRenamed('draft', 'elsewhere');
  expect(journal.renamedOnDiskTo('draft')).toBeUndefined();
});

test('a name reused after a disk rename stops answering, even when the app later renames it to the same place', () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({ kind: 'renamed', from: 'draft', to: 'moved' });
  journal.noteChange({ kind: 'created', name: 'draft' });
  journal.cache.setRenamed('draft', 'moved');
  expect(journal.renamedOnDiskTo('draft')).toBeUndefined();
});

test('closing after the brain folder was moved away does not recreate it', async () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.cache.setDeleted('before-move');
  await Promise.resolve();
  expect(journaledNames()).toEqual(['before-move']);
  await rename(brainDir, `${brainDir}-moved`);
  journal.cache.setDeleted('after-move');
  await Promise.resolve();
  journal.flush();
  expect(existsSync(brainDir)).toBe(false);
});

test('forgetting an erased page’s name removes its deleted entry from the saved journal at once', () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({ kind: 'deleted', name: 'plan' });
  journal.noteChange({ kind: 'deleted', name: 'kept' });
  journal.saveNotedChanges();
  journal.flush();
  const reopened = openFolderRemovedDocs(brainDir, log);
  reopened.restore(() => false);

  reopened.forget('plan');

  expect(journaledNames()).toEqual(['kept']);
  expect(reopened.cache.peek('plan')).toBeUndefined();
});

test('forgetting a name keeps a rename redirect recorded at it', () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({ kind: 'renamed', from: 'plan', to: 'plan-2' });

  journal.forget('plan');

  expect(journal.cache.peek('plan')).toMatchObject({ kind: 'renamed', newDocName: 'plan-2' });
});

test('a name forgotten before restore is not brought back from the saved journal and is dropped from it', async () => {
  const first = openFolderRemovedDocs(brainDir, log);
  first.restore(() => false);
  first.noteChange({ kind: 'deleted', name: 'plan' });
  first.noteChange({ kind: 'deleted', name: 'kept' });
  first.flush();
  const journal = openFolderRemovedDocs(brainDir, log);

  journal.forget('plan');
  journal.restore(() => false);
  await Promise.resolve();

  expect(journal.cache.peek('plan')).toBeUndefined();
  expect(journaledNames()).toEqual(['kept']);
});

test('a forget whose save fails keeps the name, so a retry removes it from the saved journal', async () => {
  const journal = openFolderRemovedDocs(brainDir, log);
  journal.restore(() => false);
  journal.noteChange({ kind: 'deleted', name: 'plan' });
  journal.noteChange({ kind: 'deleted', name: 'kept' });
  journal.saveNotedChanges();
  journal.flush();
  const reopened = openFolderRemovedDocs(brainDir, log);
  reopened.restore(() => false);
  await mkdir(`${journalPath()}.tmp`);

  expect(() => reopened.forget('plan')).toThrow();
  await Promise.resolve();
  expect(journaledNames()).toEqual(['plan', 'kept']);

  await rm(`${journalPath()}.tmp`, { recursive: true });
  reopened.forget('plan');

  expect(journaledNames()).toEqual(['kept']);
  expect(reopened.cache.peek('plan')).toBeUndefined();
});
