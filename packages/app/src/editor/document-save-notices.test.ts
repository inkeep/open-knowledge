import {
  documentSavesRefusalClearedNotice,
  documentSavesRefusedNotice,
} from '@inkeep/openknowledge-core/document-save-notices';
import { afterEach, expect, test, vi } from 'vitest';
import {
  dismissAllDocumentSaveNotices,
  docSavesRefused,
  showDocumentSaveNotice,
  subscribeDocSavesRefused,
} from './document-save-notices';

afterEach(() => {
  dismissAllDocumentSaveNotices();
});

test('a refused save names the page until saving resumes for it', () => {
  showDocumentSaveNotice('notes/plan', documentSavesRefusedNotice('storage-full'));
  expect(docSavesRefused()).toBe('notes/plan');

  showDocumentSaveNotice('notes/plan', documentSavesRefusalClearedNotice());
  expect(docSavesRefused()).toBeNull();
});

test('saving resumed for one page leaves another page refused', () => {
  showDocumentSaveNotice('plan', documentSavesRefusedNotice('storage-full'));
  showDocumentSaveNotice('ideas', documentSavesRefusedNotice('storage-full'));

  showDocumentSaveNotice('plan', documentSavesRefusalClearedNotice());

  expect(docSavesRefused()).toBe('ideas');
});

test('repeated refusals notify once, and a restarted server clears every refusal', () => {
  const listener = vi.fn();
  const stop = subscribeDocSavesRefused(listener);
  showDocumentSaveNotice('plan', documentSavesRefusedNotice('storage-full'));
  showDocumentSaveNotice('plan', documentSavesRefusedNotice('storage-full'));
  expect(listener).toHaveBeenCalledTimes(1);

  dismissAllDocumentSaveNotices();
  expect(docSavesRefused()).toBeNull();
  expect(listener).toHaveBeenCalledTimes(2);
  stop();
});

test('a message that is not a document save notice records nothing', () => {
  showDocumentSaveNotice('plan', JSON.stringify({ type: 'stored-file-saved', name: 'plan.md' }));
  showDocumentSaveNotice('plan', 'not json');
  expect(docSavesRefused()).toBeNull();
});
