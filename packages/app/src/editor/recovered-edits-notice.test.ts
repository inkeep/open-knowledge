import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { msg } from '@lingui/core/macro';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { getBrainScopeSignal } from '../lib/brain-scope';
import { emitDocumentsChanged } from '../lib/documents-events';
import { downloadMarkdown, downloadRecoveredFile } from '../lib/download-markdown';
import { toast as noticeToast, toastId } from '../lib/toast';
import { lastRecoveredEditToast } from './recovered-edit-toast.test-helper';
import { type RecoveredEdit, readRecoveredEdits, saveRecoveredEdit } from './recovered-edits';
import {
  ownsRecoveryBrain,
  recoveryDocumentCreation,
  type SavedRecoveredDocument,
  saveRecoveredEditAsDocument,
} from './recovered-edits-save';
import { cloudBrainScope } from './stored-names.test-helper';

vi.mock('../lib/toast', { spy: true });
vi.mock('./recovered-edits-save', () => ({
  saveRecoveredEditAsDocument: vi.fn(),
  ownsRecoveryBrain: vi.fn(() => true),
  recoveryDocumentCreation: vi.fn(() => ({ initialContent: true, editorOpenByteLimit: null })),
  subscribeRecoveryDocumentCreation: vi.fn(() => () => {}),
  RecoveryDestinationChangedError: class extends Error {},
}));
vi.mock('../lib/documents-events', () => ({ emitDocumentsChanged: vi.fn() }));
vi.mock('../lib/download-markdown', () => ({
  downloadMarkdown: vi.fn(),
  downloadRecoveredFile: vi.fn(),
}));
vi.mock('../lib/doc-hash', () => ({
  hashFromDocPath: (path: string) => `#/${path}`,
  navigateToHash: vi.fn(),
}));
const scope = {
  namespace: '/projects/a',
  accountId: 'account-a',
  storageScope: cloudBrainScope('account-a'),
};
let notice: typeof import('./recovered-edits-notice');
let recoveries: typeof import('./recovery-copy-offers');

beforeEach(async () => {
  vi.mocked(ownsRecoveryBrain).mockReturnValue(true);
  vi.mocked(recoveryDocumentCreation).mockReturnValue({
    initialContent: true,
    editorOpenByteLimit: null,
  });
  vi.resetModules();
  notice = await import('./recovered-edits-notice');
  recoveries = await import('./recovery-copy-offers');
});
afterEach(() => {
  vi.restoreAllMocks();
  noticeToast.clearAll();
  vi.clearAllMocks();
});

const lastToast = lastRecoveredEditToast;
function shownMessages() {
  return vi.mocked(noticeToast.show).mock.calls.map(([notice]) => ({
    ...notice,
    title: renderedMessageText(notice.title),
  }));
}

function action() {
  const props = lastToast();
  expect(props.saveLabel).toBe('Save as new document');
  if (!props.onSave) throw new Error('Expected a save action');
  props.onSave();
}
function discard() {
  const props = lastToast();
  expect(props.discardLabel).toBe('Discard recovery copy');
  props.onDiscard();
}

const reasonCases = [
  ['document-changed', 'the document was changed elsewhere'],
  ['document-deleted', 'the document was deleted elsewhere'],
  ['merge-unavailable', 'they could not be merged'],
  ['page-not-created', "the page wasn't created"],
  ['created-page-not-saved', "they didn't reach the page after it was created"],
  [undefined, 'they could not be merged'],
] as const;
test.each(reasonCases)('explains %s, including legacy reason-less records', (reason, why) => {
  notice.showRecoveredEdit(scope, {
    id: 'legacy',
    docName: 'notes',
    branch: 'main',
    markdown: 'draft',
    savedAt: 1,
    reason,
  });
  expect(lastToast().message).toBe(
    `Unsent edits to notes were saved on this device because ${why}.`,
  );
  expect(vi.mocked(noticeToast.show).mock.calls.at(-1)?.[0]).toEqual(
    expect.objectContaining({ lifetime: { kind: 'until-cleared' } }),
  );
});

test('explains a stored copy whose reason this version no longer has as one that could not be merged', async () => {
  const { reason } = JSON.parse('{"reason":"branch-changed"}') as Pick<RecoveredEdit, 'reason'>;
  const saved = await saveRecoveredEdit(scope, {
    docName: 'notes',
    branch: 'main',
    markdown: 'draft',
    reason,
    editorKind: undefined,
  });
  const stored = (await readRecoveredEdits(scope)).find((edit) => edit.id === saved.id);
  if (stored === undefined) throw new Error('the stored copy was not read back');
  expect(stored.reason).toBe('branch-changed');

  notice.showRecoveredEdit(scope, stored);

  expect(lastToast().message).toBe(
    'Unsent edits to notes were saved on this device because they could not be merged.',
  );
});

test("unsent edits to a text document converted to a file say so, and download under the file's own name", () => {
  notice.showRecoveredEdit(scope, {
    id: 'converted',
    docName: 'config.json',
    branch: 'main',
    markdown: '{"a":2}\n',
    savedAt: 1,
    reason: 'document-converted',
  });
  expect(lastToast().message).toBe(
    'Unsent edits to config.json were saved on this device because it was converted from a document to a file.',
  );
  lastToast().onDownload();
  expect(downloadRecoveredFile).toHaveBeenCalledWith('config.json', '{"a":2}\n', 'unsaved');
  expect(downloadMarkdown).not.toHaveBeenCalled();
});

test('unsent edits to a document converted to a file outside the editable set download under its own name', () => {
  notice.showRecoveredEdit(scope, {
    id: 'converted-makefile',
    docName: 'Makefile',
    branch: 'main',
    markdown: 'all:\n',
    savedAt: 1,
    reason: 'document-converted',
  });
  expect(lastToast().message).toBe(
    'Unsent edits to Makefile were saved on this device because it was converted from a document to a file.',
  );
  lastToast().onDownload();
  expect(downloadRecoveredFile).toHaveBeenCalledWith('Makefile', 'all:\n', 'unsaved');
  expect(downloadMarkdown).not.toHaveBeenCalled();
});

test('unsent edits to a text document download under its own name and extension', () => {
  notice.showRecoveredEdit(scope, {
    id: 'text-document',
    docName: 'config.json',
    branch: 'main',
    markdown: '{"a":2}\n',
    savedAt: 1,
    reason: 'document-deleted',
  });
  lastToast().onDownload();
  expect(downloadRecoveredFile).toHaveBeenCalledWith('config.json', '{"a":2}\n', 'unsaved');
  expect(downloadMarkdown).not.toHaveBeenCalled();
});

test("on a by-name host a recovery copy's recorded kind leaves its toast unchanged", () => {
  const offered = (edit: Parameters<typeof notice.showRecoveredEdit>[1]) => {
    vi.mocked(downloadMarkdown).mockClear();
    vi.mocked(downloadRecoveredFile).mockClear();
    notice.showRecoveredEdit(scope, edit);
    const props = lastToast();
    props.onDownload();
    return {
      markdown: vi
        .mocked(downloadMarkdown)
        .mock.calls.map(([docName, , suffix]) => [docName, suffix]),
      file: vi.mocked(downloadRecoveredFile).mock.calls.map(([path, , suffix]) => [path, suffix]),
      save: props.onSave !== undefined,
    };
  };
  const base = { docName: 'notes/Makefile', branch: 'main', savedAt: 1 } as const;
  const kindless = offered({
    ...base,
    id: 'kindless',
    markdown: 'all:\n',
    reason: 'document-deleted',
  });
  const kinded = offered({
    ...base,
    id: 'kinded',
    markdown: 'all:\n\techo hi\n',
    reason: 'document-deleted',
    editorKind: 'text',
  });
  expect(kindless.markdown.length + kindless.file.length).toBe(1);
  expect(kinded).toEqual(kindless);
});

test('unsent edits to a stored file the member deleted say the member deleted it, and offer the text', () => {
  notice.showRecoveredEdit(scope, {
    id: 'deleted-here',
    docName: 'src/b.ts',
    branch: 'main',
    markdown: 'export const a = 0;\n// typed\n',
    savedAt: 1,
    reason: 'document-deleted-here',
  });
  expect(lastToast().message).toBe(
    'You deleted src/b.ts while it had unsent edits. They were saved on this device.',
  );
  expect(lastToast().downloadLabel).toBe('Download recovery copy');
});

test('a refused edit is offered through the sync status instead of a toast', async () => {
  recoveries.hostSyncStatus(scope.namespace);
  const edit = await saveRecoveredEdit(scope, {
    editorKind: undefined,
    docName: 'notes/plan',
    branch: 'main',
    markdown: 'refused text',
    reason: 'edit-refused',
  });
  notice.showRecoveredEdit(scope, edit);

  expect(noticeToast.show).not.toHaveBeenCalled();
  const [offered] = recoveries.recoveryCopyOffers();
  expect(offered).toEqual(
    expect.objectContaining({ id: edit.id, docName: 'notes/plan', namespace: scope.namespace }),
  );
  offered?.onDownload();
  expect(downloadMarkdown).toHaveBeenCalledWith('notes/plan', 'refused text', 'recovery');
  expect(recoveries.recoveryCopyOffers()).toHaveLength(1);
});

test('discarding a refused edit in the sync status deletes its copy and clears it', async () => {
  recoveries.hostSyncStatus(scope.namespace);
  const edit = await saveRecoveredEdit(scope, {
    editorKind: undefined,
    docName: 'notes/plan',
    branch: 'main',
    markdown: 'refused text',
    reason: 'edit-refused',
  });
  notice.showRecoveredEdit(scope, edit);
  await recoveries.recoveryCopyOffers()[0]?.onDiscard();

  await vi.waitFor(() => expect(recoveries.recoveryCopyOffers()).toEqual([]));
  expect(await readRecoveredEdits(scope)).toEqual([]);
});

test('opening a refused edit saves it as a new document, opens it and clears it', async () => {
  recoveries.hostSyncStatus(scope.namespace);
  const edit = await saveRecoveredEdit(scope, {
    editorKind: undefined,
    docName: 'notes/plan',
    branch: 'main',
    markdown: 'refused text',
    reason: 'edit-refused',
  });
  vi.mocked(saveRecoveredEditAsDocument).mockResolvedValueOnce({
    docName: 'notes/plan (recovered)',
    path: storedDocumentPath('notes/plan (recovered).md'),
  });
  notice.showRecoveredEdit(scope, edit);
  const save = recoveries.recoveryCopyOffers()[0]?.onSave;
  if (save === undefined) throw new Error('Expected a save action');
  save();

  await vi.waitFor(() => expect(recoveries.recoveryCopyOffers()).toEqual([]));
  const { navigateToHash } = await import('../lib/doc-hash');
  expect(navigateToHash).toHaveBeenCalledWith('#/notes/plan (recovered).md');
  expect(await readRecoveredEdits(scope)).toEqual([]);
  expect(noticeToast.show).not.toHaveBeenCalled();
});

test('a refused edit keeps its toast while no sync status is shown for its brain, and moves to one once it is shown', async () => {
  const edit = await saveRecoveredEdit(scope, {
    editorKind: undefined,
    docName: 'notes/plan',
    branch: 'main',
    markdown: 'refused text',
    reason: 'edit-refused',
  });
  notice.showRecoveredEdit(scope, edit);
  expect(lastToast().message).toBe(
    'A recovery copy of notes/plan is saved on this device after an edit was refused.',
  );
  expect(recoveries.recoveryCopyOffers()).toEqual([]);

  const leave = recoveries.hostSyncStatus(scope.namespace);
  expect(noticeToast.clear).toHaveBeenCalledWith(toastId(`recovered-edit:${edit.id}`));
  expect(recoveries.recoveryCopyOffers().map((offered) => offered.id)).toEqual([edit.id]);

  vi.mocked(noticeToast.show).mockClear();
  leave();
  expect(recoveries.recoveryCopyOffers()).toEqual([]);
  expect(lastToast().message).toBe(
    'A recovery copy of notes/plan is saved on this device after an edit was refused.',
  );
});

test('with no sync status dot, a recovered edit that is not a refusal keeps its own toast and stays out of the sync status', async () => {
  notice.showRecoveredEdit(scope, {
    id: 'changed',
    docName: 'notes',
    branch: 'main',
    markdown: 'draft',
    savedAt: 1,
    reason: 'document-changed',
  });
  expect(noticeToast.show).toHaveBeenCalledOnce();
  expect(recoveries.recoveryCopyOffers()).toEqual([]);
});

test('save keeps the backup until acknowledged, then removes it and opens the document', async () => {
  const edit = await saveRecoveredEdit(scope, {
    editorKind: undefined,
    docName: 'folder/draft',
    branch: 'main',
    markdown: '# Offline\n',
  });
  let acknowledge!: (saved: SavedRecoveredDocument) => void;
  vi.mocked(saveRecoveredEditAsDocument).mockImplementation(() => {
    const { promise, resolve } = Promise.withResolvers<SavedRecoveredDocument>();
    acknowledge = resolve;
    return promise;
  });
  notice.showRecoveredEdit(scope, edit);
  action();
  action();
  expect(saveRecoveredEditAsDocument).toHaveBeenCalledExactlyOnceWith(scope, edit);
  expect(await readRecoveredEdits(scope)).toEqual([edit]);
  acknowledge({
    docName: 'folder/draft (recovered)',
    path: storedDocumentPath('folder/draft (recovered).md'),
  });
  await vi.waitFor(async () => expect(await readRecoveredEdits(scope)).toEqual([]));
  const { navigateToHash } = await import('../lib/doc-hash');
  await vi.waitFor(() =>
    expect(navigateToHash).toHaveBeenCalledWith('#/folder/draft (recovered).md'),
  );
  vi.mocked(ownsRecoveryBrain).mockReturnValue(true);
  vi.mocked(recoveryDocumentCreation).mockReturnValue({
    initialContent: true,
    editorOpenByteLimit: null,
  });
  vi.resetModules();
  const nextStart = await import('./recovered-edits-notice');
  vi.mocked(noticeToast.show).mockClear();
  for (const backup of await readRecoveredEdits(scope)) nextStart.showRecoveredEdit(scope, backup);
  expect(noticeToast.show).not.toHaveBeenCalled();
});

test('a failed save retains the copy, restores its actions and lets the user retry', async () => {
  const edit = await saveRecoveredEdit(scope, {
    editorKind: undefined,
    docName: 'notes',
    branch: 'main',
    markdown: 'offline',
  });
  vi.mocked(saveRecoveredEditAsDocument).mockRejectedValueOnce(new TypeError('Failed to fetch'));
  notice.showRecoveredEdit(scope, edit);
  action();
  await vi.waitFor(() =>
    expect(shownMessages()).toContainEqual({
      title:
        'Could not save a new document. Your recovery copy is still on this device. Try again when connected.',
      tone: 'error',
    }),
  );
  expect(await readRecoveredEdits(scope)).toEqual([edit]);
  const presentations = vi
    .mocked(noticeToast.show)
    .mock.calls.map(([notice]) => notice)
    .filter((notice) => notice.id === toastId(`recovered-edit:${edit.id}`));
  expect(presentations.map((notice) => notice.actions?.main)).toMatchObject([
    { label: msg`Save as new document`, busy: false },
    { label: msg`Save as new document`, busy: true },
    { label: msg`Save as new document`, busy: false },
  ]);
  vi.mocked(saveRecoveredEditAsDocument).mockResolvedValueOnce({
    docName: 'notes (recovered)',
    path: storedDocumentPath('notes (recovered).md'),
  });
  action();
  await vi.waitFor(async () => expect(await readRecoveredEdits(scope)).toEqual([]));
});

test('discard deletes only the saved copy and does not show it on the next start', async () => {
  const first = await saveRecoveredEdit(scope, {
    editorKind: undefined,
    docName: 'notes',
    branch: 'main',
    markdown: 'first',
  });
  const second = await saveRecoveredEdit(scope, {
    editorKind: undefined,
    docName: 'notes',
    branch: 'main',
    markdown: 'second',
  });
  notice.showRecoveredEdit(scope, first);
  discard();
  await vi.waitFor(async () => expect(await readRecoveredEdits(scope)).toEqual([second]));
  expect(noticeToast.clear).toHaveBeenCalledWith(toastId(`recovered-edit:${first.id}`));
  vi.mocked(ownsRecoveryBrain).mockReturnValue(true);
  vi.mocked(recoveryDocumentCreation).mockReturnValue({
    initialContent: true,
    editorOpenByteLimit: null,
  });
  vi.resetModules();
  const nextStart = await import('./recovered-edits-notice');
  vi.mocked(noticeToast.show).mockClear();
  for (const backup of await readRecoveredEdits(scope)) nextStart.showRecoveredEdit(scope, backup);
  expect(noticeToast.show).toHaveBeenCalledOnce();
  expect(vi.mocked(noticeToast.show).mock.calls[0]?.[0].id).toBe(
    toastId(`recovered-edit:${second.id}`),
  );
});

test('an unresolved copy is shown once per session, including pool recreation', async () => {
  const edit = await saveRecoveredEdit(scope, {
    editorKind: undefined,
    docName: 'notes',
    branch: 'main',
    markdown: 'draft',
  });
  notice.showRecoveredEdit(scope, edit);
  notice.showRecoveredEdit(scope, edit);
  expect(noticeToast.show).toHaveBeenCalledOnce();
  vi.mocked(ownsRecoveryBrain).mockReturnValue(true);
  vi.mocked(recoveryDocumentCreation).mockReturnValue({
    initialContent: true,
    editorOpenByteLimit: null,
  });
  vi.resetModules();
  const nextStart = await import('./recovered-edits-notice');
  for (const backup of await readRecoveredEdits(scope)) nextStart.showRecoveredEdit(scope, backup);
  expect(noticeToast.show).toHaveBeenCalledTimes(2);
});

test('failure tells the user to keep the window open', () => {
  notice.showRecoveryFailure('roadmap', getBrainScopeSignal());
  const shown = vi.mocked(noticeToast.show).mock.calls.at(-1)?.[0];
  expect({
    ...shown,
    title: renderedMessageText(shown?.title),
    description: renderedMessageText(shown?.description),
  }).toEqual({
    title: "Couldn't save a recovery copy",
    tone: 'error',
    id: toastId('recovery-failure'),
    description:
      'Your unsent edits are still in this window, but no copy of them could be kept on this device. Keep this window open.',
    lifetime: { kind: 'until-closed' },
    actions: undefined,
  });
});

test.each([
  [
    400,
    'BAD_REQUEST',
    'too_large',
    'Source exceeds the destination 4 MiB limit',
    'It is too large to save here. Download the recovery copy instead.',
  ],
  [
    413,
    'PAYLOAD_TOO_LARGE',
    null,
    'Request exceeds the destination 1 MiB request limit',
    'It is too large to save here. Download the recovery copy instead.',
  ],
  [503, 'SERVICE_UNAVAILABLE', 'busy', 'Project editing capacity is full', 'Try again.'],
] as const)(
  'an authoritative destination refusal %s says what to do in place of the server message and retains the recovery action',
  async (status, code, reason, message, detail) => {
    const edit = await saveRecoveredEdit(scope, {
      editorKind: undefined,
      docName: 'limit',
      branch: 'main',
      markdown: 'retained',
    });
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://recovery.example',
      validation: 'except-outputs',
      fetch: async () =>
        Response.json(
          { defined: true, code, message, ...(reason === null ? {} : { data: { reason } }) },
          { status },
        ),
    });
    const error = await client.brains.documents
      .create({ brainId: 'local', path: 'limit.md', content: edit.markdown })
      .catch((cause: unknown) => cause);
    vi.mocked(saveRecoveredEditAsDocument).mockRejectedValue(error);
    notice.showRecoveredEdit(scope, edit);
    action();
    await vi.waitFor(() =>
      expect(shownMessages()).toContainEqual({
        title: `Could not save a new document. Your recovery copy is still on this device. ${detail}`,
        tone: 'error',
      }),
    );
    expect(await readRecoveredEdits(scope)).toContainEqual(edit);
    expect(lastToast().onSave).toBeTypeOf('function');
  },
);

test('a changed destination explains the refusal and retains the recovery action', async () => {
  const edit = await saveRecoveredEdit(scope, {
    editorKind: undefined,
    docName: 'destination',
    branch: 'main',
    markdown: 'retained',
  });
  const { RecoveryDestinationChangedError } = await import('./recovered-edits-save');
  vi.mocked(saveRecoveredEditAsDocument).mockRejectedValue(new RecoveryDestinationChangedError());
  notice.showRecoveredEdit(scope, edit);
  action();
  await vi.waitFor(() =>
    expect(shownMessages()).toContainEqual({
      title: 'The destination changed. Your recovery copy is still on this device.',
      tone: 'error',
    }),
  );
  expect(await readRecoveredEdits(scope)).toContainEqual(edit);
  expect(lastToast().onSave).toBeTypeOf('function');
});

test('an already committed recovery save does not navigate once its brain is no longer shown', async () => {
  const edit = await saveRecoveredEdit(scope, {
    editorKind: undefined,
    docName: 'left',
    branch: 'main',
    markdown: 'retained',
  });
  vi.mocked(saveRecoveredEditAsDocument).mockImplementation(async () => {
    vi.mocked(ownsRecoveryBrain).mockReturnValue(false);
    return { docName: 'left (recovered)', path: storedDocumentPath('left (recovered).md') };
  });
  notice.showRecoveredEdit(scope, edit);
  action();
  await vi.waitFor(async () =>
    expect(await readRecoveredEdits(scope)).toEqual([
      { ...edit, savedDocName: 'left (recovered)' },
    ]),
  );
  const { navigateToHash } = await import('../lib/doc-hash');
  expect(navigateToHash).not.toHaveBeenCalled();
  expect(vi.mocked(noticeToast.show).mock.calls.map(([{ tone }]) => tone)).not.toContain('error');
});

test('backup cleanup failure after a committed save reports success separately and retains the copy', async () => {
  const edit = await saveRecoveredEdit(scope, {
    editorKind: undefined,
    docName: 'cleanup',
    branch: 'main',
    markdown: 'retained',
  });
  const store = await import('./recovered-edits');
  vi.spyOn(store, 'removeRecoveredEdit').mockRejectedValue(new Error('quota'));
  vi.mocked(saveRecoveredEditAsDocument).mockResolvedValue({
    docName: 'cleanup (recovered)',
    path: storedDocumentPath('cleanup (recovered).md'),
  });
  notice.showRecoveredEdit(scope, edit);
  action();
  await vi.waitFor(() =>
    expect(shownMessages()).toContainEqual({
      title: 'A new document was saved. Your recovery copy is still on this device.',
      tone: 'error',
    }),
  );
  expect(await readRecoveredEdits(scope)).toEqual([
    { ...edit, savedDocName: 'cleanup (recovered)' },
  ]);
  expect(lastToast().onSave).toBeUndefined();
});

test('a saved page above the advertised open limit keeps its exact device copy across notice reload', async () => {
  vi.mocked(recoveryDocumentCreation).mockReturnValue({
    initialContent: true,
    editorOpenByteLimit: 7,
  });
  const edit = await saveRecoveredEdit(scope, {
    editorKind: undefined,
    docName: 'large',
    branch: 'main',
    markdown: '😀😀',
  });
  vi.mocked(saveRecoveredEditAsDocument).mockResolvedValue({
    docName: 'large (recovered)',
    path: storedDocumentPath('large (recovered).md'),
  });
  notice.showRecoveredEdit(scope, edit);
  action();
  await vi.waitFor(() =>
    expect(lastToast().message).toBe(
      'A new document was saved, but it cannot be opened here. Your recovery copy is still on this device.',
    ),
  );
  const copies = await readRecoveredEdits(scope);
  expect(copies).toEqual([{ ...edit, savedDocName: 'large (recovered)' }]);
  expect(lastToast().onSave).toBeUndefined();
  const { navigateToHash } = await import('../lib/doc-hash');
  expect(navigateToHash).not.toHaveBeenCalled();
  vi.resetModules();
  const reloaded = await import('./recovered-edits-notice');
  for (const copy of copies) reloaded.showRecoveredEdit(scope, copy);
  expect(lastToast().message).toContain('cannot be opened here');
  expect(lastToast().onSave).toBeUndefined();
});

test('a missing receipt warns that saving after reload can duplicate the acknowledged document', async () => {
  const edit = await saveRecoveredEdit(scope, {
    editorKind: undefined,
    docName: 'receipt',
    branch: 'main',
    markdown: 'kept',
  });
  const store = await import('./recovered-edits');
  vi.spyOn(store, 'recordRecoveredEditSaved').mockRejectedValue(new Error('quota'));
  vi.mocked(saveRecoveredEditAsDocument).mockResolvedValue({
    docName: 'receipt (recovered)',
    path: storedDocumentPath('receipt (recovered).md'),
  });
  notice.showRecoveredEdit(scope, edit);
  action();
  await vi.waitFor(() =>
    expect(shownMessages()).toContainEqual({
      title:
        'A new document was saved, but its recovery copy could not be marked as saved. Download it before leaving. Saving again after a reload can create another document.',
      tone: 'error',
    }),
  );
  expect(await readRecoveredEdits(scope)).toEqual([edit]);
  expect(emitDocumentsChanged).toHaveBeenCalledWith(['files', 'backlinks', 'graph']);
  expect(lastToast().onSave).toBeUndefined();
});

test.each([null, 3])(
  'a copy discarded during save refreshes files without claiming device retention (open limit %s)',
  async (editorOpenByteLimit) => {
    vi.mocked(recoveryDocumentCreation).mockReturnValue({
      initialContent: true,
      editorOpenByteLimit,
    });
    const edit = await saveRecoveredEdit(scope, {
      editorKind: undefined,
      docName: 'discarded',
      branch: 'main',
      markdown: 'kept',
    });
    const answer = Promise.withResolvers<SavedRecoveredDocument>();
    vi.mocked(saveRecoveredEditAsDocument).mockReturnValue(answer.promise);
    notice.showRecoveredEdit(scope, edit);
    action();
    const store = await import('./recovered-edits');
    await store.removeRecoveredEdit(scope, edit.id);
    answer.resolve({
      docName: 'discarded (recovered)',
      path: storedDocumentPath('discarded (recovered).md'),
    });
    await vi.waitFor(() =>
      expect(shownMessages()).toContainEqual({ title: 'Saved', tone: 'success' }),
    );
    expect(noticeToast.clear).toHaveBeenCalledWith(toastId(`recovered-edit:${edit.id}`));
    expect(emitDocumentsChanged).toHaveBeenCalledWith(['files', 'backlinks', 'graph']);
    const id = toastId(`recovered-edit:${edit.id}`);
    expect(vi.mocked(noticeToast.show).mock.calls.map(([notice]) => notice.id)).toEqual([
      id,
      id,
      undefined,
    ]);
    expect(vi.mocked(noticeToast.show).mock.calls.map(([{ tone }]) => tone)).not.toContain('error');
    expect(await readRecoveredEdits(scope)).toEqual([]);
  },
);
