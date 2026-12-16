import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const fixtures = vi.hoisted(() => ({
  load: vi.fn(),
  save: vi.fn(),
  clear: vi.fn(),
  enqueue: vi.fn(),
  principal: 'me',
  branch: 'main' as string | null,
  readThread: vi.fn(),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({
    principal: { id: fixtures.principal, displayName: 'Me', displayImage: null },
  }),
}));
vi.mock('@/lib/server-instance-store', () => ({ useServerInstanceId: () => 'workspace' }));
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: () => () => {},
  getBranchSnapshot: () => fixtures.branch,
}));
vi.mock('./comment-draft-repository', async (importOriginal) => ({
  sameCommentDraftScope: (await importOriginal<typeof import('./comment-draft-repository')>())
    .sameCommentDraftScope,
  openCommentDraftSession: async (scope: unknown) => ({ scope, generation: 0 }),
  loadCommentDraftState: fixtures.load,
  saveCommentDraft: fixtures.save,
  clearCommentDraft: fixtures.clear,
  enqueueCommentOperation: fixtures.enqueue,
  listCommentOutboxEntries: async () => ({ records: [], unreadable: [] }),
  subscribeCommentDraftChanges: () => () => {},
}));

vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  readCommentThread: fixtures.readThread,
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { CommentOutboxProvider } from './CommentOutboxStatus';
import { useCommentDraft } from './use-comment-draft';
import { V1ThreadCard } from './V1ThreadCard';

const BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');

const options = {
  id: 'reply:thread',
  kind: 'reply' as const,
  docId: 'doc',
  threadId: 'thread',
};
beforeEach(() => {
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:10001',
    name: 'project',
    folder: '/project',
  });
  fixtures.principal = 'me';
  fixtures.branch = 'main';
  fixtures.load.mockReset().mockResolvedValue({ record: null, revision: null });
  fixtures.save.mockReset().mockImplementation(async (_session, input, revision) => ({
    status: 'saved',
    record: { ...input, revision: (revision ?? 0) + 1 },
  }));
  fixtures.clear.mockReset().mockResolvedValue(true);
  fixtures.enqueue
    .mockReset()
    .mockImplementation(async (_session, draftId, _revision, operation) => ({
      record: {
        schemaVersion: 1,
        account: 'account',
        scope: 'scope',
        operation,
        displayDraft: { body: operation.payload.body, mentions: [] },
        draftId,
        docId: 'doc',
        status: 'queued',
        attempts: 0,
        nextAttemptAt: 0,
        lastStatus: null,
        threadId: null,
      },
      replaced: [],
    }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
});
describe('automatic comment recovery', () => {
  test('hydration never overwrites typing that started while disk was loading', async () => {
    const loaded = Promise.withResolvers<unknown>();
    fixtures.load.mockReturnValue(loaded.promise);
    const { result } = renderHook(() => useCommentDraft(options));
    act(() => result.current.setValue({ body: 'new typing', mentions: [] }));
    await act(async () =>
      loaded.resolve({
        record: { value: { body: 'old', mentions: [] }, revision: 2 },
        revision: 2,
      }),
    );
    await waitFor(() => expect(fixtures.save).toHaveBeenCalled());
    expect(result.current.value.body).toBe('new typing');
    expect(fixtures.save.mock.calls[0]?.[2]).toBe(2);
  });
  test('flush waits for a later keystroke and successful submission does not clear it', async () => {
    const saved = Promise.withResolvers<unknown>();
    fixtures.save.mockImplementationOnce(async (_session, input) => {
      await saved.promise;
      return { status: 'saved', record: { ...input, revision: 1 } };
    });
    const { result } = renderHook(() => useCommentDraft(options));
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.setValue({ body: 'first', mentions: [] }));
    await waitFor(() => expect(fixtures.save).toHaveBeenCalledTimes(1));
    const submitted = result.current.revision;
    act(() => result.current.setValue({ body: 'newer', mentions: [] }));
    await act(async () => {
      saved.resolve(undefined);
      await result.current.flush();
    });
    expect(fixtures.save).toHaveBeenCalledTimes(2);
    expect(await result.current.clearSubmitted(submitted)).toBe(false);
    expect(result.current.value.body).toBe('newer');
    expect(fixtures.clear).not.toHaveBeenCalled();
  });
  test('storage failures keep typing available and make intentional flush reject', async () => {
    fixtures.save.mockRejectedValue(new Error('quota'));
    const { result } = renderHook(() => useCommentDraft(options));
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.setValue({ body: 'keep me', mentions: [] }));
    await waitFor(() => expect(result.current.error?.message).toBe('quota'));
    await expect(result.current.flush()).rejects.toThrow('quota');
    expect(result.current.value.body).toBe('keep me');
  });
  test('a successful clear can be followed by another draft using the tombstone revision', async () => {
    const { result } = renderHook(() => useCommentDraft(options));
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.setValue({ body: 'posted', mentions: [] }));
    await act(async () => {
      await result.current.flush();
      await result.current.clearSubmitted(result.current.revision);
    });
    expect(result.current.value.body).toBe('');
    act(() => result.current.setValue({ body: 'next reply', mentions: [] }));
    await act(async () => result.current.flush());
    expect(fixtures.save.mock.calls.at(-1)?.[2]).toBe(2);
  });
  test('a known posted value stays marked posted across remount when local cleanup fails', async () => {
    const { result, unmount } = renderHook(() =>
      useCommentDraft({ ...options, id: 'reply:cleanup-failed' }),
    );
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.setValue({ body: 'already posted', mentions: [] }));
    await act(async () => result.current.flush());
    fixtures.clear.mockRejectedValue(new Error('disk failure'));
    await act(async () => {
      await expect(result.current.clearSubmitted(result.current.revision)).rejects.toThrow(
        'disk failure',
      );
    });
    unmount();
    fixtures.load.mockResolvedValue({
      record: { value: { body: 'already posted', mentions: [] }, revision: 1 },
      revision: 1,
    });
    const recovered = renderHook(() => useCommentDraft({ ...options, id: 'reply:cleanup-failed' }));
    await waitFor(() => expect(recovered.result.current.acknowledged).toBe(true));
    expect(recovered.result.current.value.body).toBe('already posted');
  });
  test('changing account hides previously restored text', async () => {
    fixtures.load.mockResolvedValueOnce({
      record: { value: { body: 'private', mentions: [] }, revision: 1 },
      revision: 1,
    });
    const { result, rerender } = renderHook(() => useCommentDraft(options));
    await waitFor(() => expect(result.current.value.body).toBe('private'));
    fixtures.principal = 'someone-else';
    rerender();
    expect(result.current.value.body).toBe('');
  });
  test('typing survives current-branch discovery without moving across known branches', async () => {
    fixtures.branch = null;
    const { result, rerender } = renderHook(() => useCommentDraft(options));
    act(() => result.current.setValue({ body: 'before branch loaded', mentions: [] }));
    fixtures.branch = 'main';
    rerender();
    expect(result.current.value.body).toBe('before branch loaded');
    fixtures.branch = 'other';
    rerender();
    expect(result.current.value.body).toBe('');
  });
});

test('restored edit compares the original with a fresh read and requires review before retrying', async () => {
  fixtures.load.mockImplementation(async (_session, id) =>
    id.startsWith('edit:')
      ? {
          revision: 1,
          record: {
            revision: 1,
            value: { body: 'my unfinished edit', mentions: [] },
            originalMessage: { body: 'original message', mentions: [] },
          },
        }
      : { record: null, revision: null },
  );
  const message = {
    id: 'message',
    threadId: 'thread',
    createdBy: { userId: 'me', name: '', image: null, email: '' },
    actor: null,
    body: 'remote edit',
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
  };
  const thread = {
    brainId: BRAIN_ID,
    id: 'thread',
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
    target: { kind: 'text' as const, quote: null, prefix: null, suffix: null },
    visibility: 'private' as const,
    createdBy: { userId: 'me', name: '', image: null, email: '' },
    actor: null,
    status: 'open' as const,
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [message],
  };
  fixtures.readThread.mockResolvedValue({ ok: true, value: thread });
  renderWithI18n(
    <CommentOutboxProvider>
      <TooltipProvider>
        <V1ThreadCard
          thread={thread}
          anchorState="attached"
          anchorText="text"
          principalId="me"
          active
          focused={false}
          cardRef={() => {}}
          onDeleteMessage={async () => ({ kind: 'applied' as const })}
          onStatus={async () => ({ kind: 'applied' as const })}
          onDeleteThread={async () => ({ kind: 'applied' as const })}
        />
      </TooltipProvider>
    </CommentOutboxProvider>,
  );
  await waitFor(() => expect(fixtures.load).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'Edit message' }).textContent).toBe(
      'my unfinished edit',
    ),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }));
  await screen.findByText('Check the latest message before saving your changes again.');
  expect(screen.getByText('remote edit', { selector: 'p' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }));
  await waitFor(() =>
    expect(fixtures.enqueue).toHaveBeenCalledWith(
      expect.anything(),
      'edit:message',
      1,
      expect.objectContaining({
        kind: 'edit',
        messageId: 'message',
        payload: { body: 'my unfinished edit' },
      }),
      undefined,
      {},
    ),
  );
});

test('discarding an unchanged edit can retry local cleanup without claiming it posted', async () => {
  const { result } = renderHook(() => useCommentDraft(options));
  await waitFor(() => expect(result.current.ready).toBe(true));
  act(() => result.current.setValue({ body: 'unchanged', mentions: [] }));
  await act(async () => {
    await result.current.flush();
  });
  fixtures.clear.mockResolvedValueOnce(false);
  let cleared: boolean | undefined;
  await act(async () => {
    cleared = await result.current.discard(result.current.revision);
  });
  expect(cleared).toBe(false);
  expect(result.current.acknowledged).toBe(false);
  expect(result.current.error).toBeInstanceOf(Error);
  expect(result.current.value.body).toBe('unchanged');
  await act(async () => {
    cleared = await result.current.discard(result.current.revision);
  });
  expect(cleared).toBe(true);
  expect(result.current.value.body).toBe('');
  expect(fixtures.enqueue).not.toHaveBeenCalled();
});
