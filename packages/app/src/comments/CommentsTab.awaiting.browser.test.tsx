import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import { act, cleanup, renderHook, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { describeConsoleCall } from '@/lib/local-diagnostics/diagnostic-entry';
import { documentNames } from '@/lib/local-diagnostics/recorder';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const fixture = vi.hoisted(() => ({
  context: {} as Record<string, unknown>,
  controlPlane: { kind: 'none' } as { kind: string; links?: null },
  singleFile: true,
  branch: null as string | null,
  branchListeners: new Set<() => void>(),
}));

vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => fixture.context,
  useDocumentContext: () => fixture.context,
}));
vi.mock('@/editor/active-editor', () => ({ useVisibleEditorForDoc: () => null }));
vi.mock('@/lib/single-file-mode', () => ({ useSingleFileMode: () => fixture.singleFile }));
vi.mock('@/lib/brain-capabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-capabilities')>()),
  useControlPlane: () => fixture.controlPlane,
}));
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: (listener: () => void) => {
    fixture.branchListeners.add(listener);
    return () => fixture.branchListeners.delete(listener);
  },
  getBranchSnapshot: () => fixture.branch,
}));
vi.mock('./V1CommentsPanel', () => ({
  V1CommentsPanel: ({
    docId,
    awaiting,
    scopeSwitch,
  }: {
    docId: string;
    awaiting?: ReactNode;
    scopeSwitch?: ReactNode;
  }) => (
    <div data-comments-state="open">
      {scopeSwitch}
      <p>{`Comments for ${docId}`}</p>
      {awaiting}
    </div>
  ),
}));

import { CommentsTab } from './CommentsTab';
import { openCommentDraftSession, queueCommentAwaitingDocument } from './comment-draft-repository';
import { setCommentsAvailable } from './provider';
import { useCommentDraftScope } from './use-comment-draft';

drainIndexedDbAfterEachTest();

let document: Y.Doc;

beforeEach(() => {
  fixture.controlPlane = { kind: 'none' };
  fixture.singleFile = true;
  fixture.branch = null;
  setBrowserBrainId(crypto.randomUUID());
  setCommentsAvailable(true);
  document = new Y.Doc();
  const provider = {
    configuration: { name: 'notes' },
    document,
    isSynced: false,
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
  fixture.context = {
    activeProvider: provider,
    principal: { id: 'me', displayName: 'Me', displayImage: null },
    principalState: {
      kind: 'known',
      principal: { id: 'me', displayName: 'Me', displayImage: null },
    },
    retryPrincipal: vi.fn(),
    recycleDocument: vi.fn(),
  };
});

afterEach(() => {
  cleanup();
  act(() => presentPendingBrain(null));
  document.destroy();
  setCommentsAvailable(false);
  setBrowserBrainId(null);
});

async function queueWhileConnecting(documentPath = 'notes'): Promise<void> {
  const { result } = renderHook(() => useCommentDraftScope());
  const scope = result.current ?? expect.unreachable('the page has a comment scope');
  await queueCommentAwaitingDocument(await openCommentDraftSession(scope), {
    documentPath,
    draftId: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    displayDraft: { body: 'Written while the page connected', mentions: [], visibility: 'shared' },
  });
}

function publishBranch(branch: string): void {
  act(() => {
    fixture.branch = branch;
    for (const listener of fixture.branchListeners) listener();
  });
}

function besideAnotherField(): HTMLInputElement {
  const field = window.document.createElement('input');
  field.setAttribute('aria-label', 'Another field');
  window.document.body.append(field);
  onTestFinished(() => field.remove());
  return field;
}

async function removeTheWaitingComment(): Promise<HTMLElement> {
  const waiting = await screen.findByRole('article');
  await userEvent.click(within(waiting).getByRole('button', { name: 'Remove' }));
  const undo = await screen.findByRole('button', { name: 'Undo' });
  await waitFor(() => expect(window.document.activeElement).toBe(undo));
  return undo;
}

test('the Comments tab shows a comment waiting for its page as sending, before and after the page has an id', async () => {
  await queueWhileConnecting();

  renderWithI18n(<CommentsTab documentPath="notes" />);

  const waiting = await screen.findByRole('article');
  expect(waiting.textContent).toContain('Sending');
  expect(waiting.textContent).toContain('Written while the page connected');

  act(() => document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'doc-notes'));

  await screen.findByText('Comments for doc-notes');
  expect(screen.getByRole('article').textContent).toContain('Written while the page connected');
});

test('while the brain sets up, the Comments tab shows a comment written there as sending beside the setup notice', async () => {
  fixture.controlPlane = { kind: 'cloud', links: null };
  act(() => presentPendingBrain('brain-being-set-up'));
  await queueWhileConnecting();

  renderWithI18n(<CommentsTab documentPath="notes" />);

  const waiting = await screen.findByRole('article');
  expect(waiting.textContent).toContain('Sending');
  expect(waiting.textContent).toContain('Written while the page connected');
  expect(screen.getByText('Starts once setup finishes.')).toBeTruthy();
});

test('removing a comment waiting for its page can be undone, and the comment then waits again', async () => {
  await queueWhileConnecting();
  renderWithI18n(<CommentsTab documentPath="notes" />);

  const undo = await removeTheWaitingComment();
  expect(screen.getByText('Removed from this device.')).toBeTruthy();

  await userEvent.click(undo);

  const restored = await screen.findByRole('button', { name: 'Remove' });
  expect(screen.getByRole('article').textContent).toContain('Written while the page connected');
  expect(screen.queryByText('Removed from this device.')).toBeNull();
  await waitFor(() => expect(window.document.activeElement).toBe(restored));
});

test('when the page connects after a removal, Undo is still offered and focus stays where the person moved it', async () => {
  await queueWhileConnecting();
  renderWithI18n(<CommentsTab documentPath="notes" />);
  await removeTheWaitingComment();
  const field = besideAnotherField();
  field.focus();

  act(() => document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'doc-notes'));

  await screen.findByText('Comments for doc-notes');
  expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();
  expect(window.document.activeElement).toBe(field);
});

test('when the page connects after an undo, the restored comment does not take focus back', async () => {
  await queueWhileConnecting();
  renderWithI18n(<CommentsTab documentPath="notes" />);
  await userEvent.click(await removeTheWaitingComment());
  const restored = await screen.findByRole('button', { name: 'Remove' });
  await waitFor(() => expect(window.document.activeElement).toBe(restored));
  const field = besideAnotherField();
  field.focus();

  act(() => document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'doc-notes'));

  await screen.findByText('Comments for doc-notes');
  expect(screen.getByRole('article').textContent).toContain('Written while the page connected');
  expect(window.document.activeElement).toBe(field);
});

test('a focused comment waiting for its page keeps focus when the page connects', async () => {
  await queueWhileConnecting();
  renderWithI18n(<CommentsTab documentPath="notes" />);
  within(await screen.findByRole('article'))
    .getByRole('button', { name: 'Remove' })
    .focus();

  act(() => document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'doc-notes'));

  await screen.findByText('Comments for doc-notes');
  await waitFor(() =>
    expect(window.document.activeElement).toBe(screen.getByRole('button', { name: 'Remove' })),
  );
});

test('a removal this device cannot save is recorded in diagnostics with its storage failure', async () => {
  await queueWhileConnecting();
  renderWithI18n(<CommentsTab documentPath="notes" />);
  const waiting = await screen.findByRole('article');
  const warn = vi.spyOn(console, 'warn');
  const failingDelete = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
    throw new DOMException('the quota is full', 'QuotaExceededError');
  });
  onTestFinished(() => {
    failingDelete.mockRestore();
    warn.mockRestore();
  });

  await userEvent.click(within(waiting).getByRole('button', { name: 'Remove' }));

  const call = await vi.waitFor(
    () =>
      warn.mock.calls.find(
        ([message]) => typeof message === 'string' && message.includes('waiting for its page'),
      ) ?? expect.unreachable('the failed removal was logged'),
  );
  const recorded = describeConsoleCall('warn', call, 0, documentNames);
  expect(recorded.kind === 'log' ? Object.values(recorded.fields ?? {}) : []).toContain(
    'transaction',
  );
});

test('a comment removed before the branch is known can still be put back once the branch arrives', async () => {
  await queueWhileConnecting();
  renderWithI18n(<CommentsTab documentPath="notes" />);
  await removeTheWaitingComment();

  publishBranch('main');

  await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
  await waitFor(() =>
    expect(screen.getByRole('article').textContent).toContain('Written while the page connected'),
  );
  expect(screen.queryByText('Removed from this device.')).toBeNull();
});

test('a removal is not offered for undo in another brain, nor again after coming back', async () => {
  const brain = crypto.randomUUID();
  setBrowserBrainId(brain);
  await queueWhileConnecting();
  renderWithI18n(<CommentsTab documentPath="notes" />);
  await removeTheWaitingComment();

  act(() => setBrowserBrainId(crypto.randomUUID()));
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();

  act(() => setBrowserBrainId(brain));
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  expect(screen.queryByText('Removed from this device.')).toBeNull();
});

test('a comment waiting for another page is listed only in the brain view, with its page name', async () => {
  fixture.singleFile = false;
  await queueWhileConnecting('elsewhere');
  act(() => document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'doc-notes'));
  renderWithI18n(<CommentsTab documentPath="notes" />);
  await screen.findByText('Comments for doc-notes');

  await userEvent.click(screen.getByTestId('panel-scope-project'));

  const waiting = await screen.findByRole('article');
  expect(waiting.textContent).toContain('elsewhere');
  expect(waiting.textContent).toContain('Written while the page connected');

  await userEvent.click(screen.getByTestId('panel-scope-doc'));

  await waitFor(() =>
    expect(screen.getByTestId('panel-scope-doc').getAttribute('aria-pressed')).toBe('true'),
  );
  expect(screen.queryByRole('article')).toBeNull();
});
