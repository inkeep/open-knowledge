import {
  cleanup,
  fireEvent,
  render as renderComponent,
  screen,
  waitFor,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  scope: { backendId: 'backend', brainKey: 'workspace', principalId: 'me' },
  list: vi.fn(),
  update: vi.fn(),
}));

vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => fixture.scope }));
vi.mock('./comment-draft-repository', () => ({
  openCommentDraftSession: async () => ({}),
  listCommentOutboxEntries: async () => ({ records: await fixture.list(), unreadable: [] }),
  removeUnreadableCommentOutbox: vi.fn(),
  commentDraftStorageFailure: () => null,
  updateCommentOutbox: fixture.update,
  subscribeCommentDraftChanges: () => () => {},
}));
vi.mock('./v1-lifecycle', () => ({
  reattachCommentThread: vi.fn(),
  releasePendingCommentAnchor: vi.fn(),
}));

import { CommentOutboxProvider, CommentOutboxStatus } from './CommentOutboxStatus';

const CREATE_OPERATION_ID = '0b6f2a4e-8c1d-4e2a-9f3b-5d7c8e9a1b2c';
const CREATE_CARD = `comment-outbox-${CREATE_OPERATION_ID}`;

function render(ui: ReactNode) {
  return renderComponent(ui, { wrapper: CommentOutboxProvider });
}

beforeEach(() => {
  fixture.list.mockReset().mockResolvedValue([
    {
      schemaVersion: 1,
      account: 'account',
      scope: 'scope',
      draftId: 'draft',
      docId: 'doc',
      anchor: { from: 1, to: 9, text: 'selected' },
      anchorState: 'pending',
      status: 'attempting',
      attempts: 1,
      nextAttemptAt: Date.now(),
      lastStatus: null,
      threadId: null,
      displayDraft: {
        body: 'Hi Alex and Plan',
        mentions: [
          { userId: 'usr_7km2xp9qa4ls', start: 3, end: 7 },
          { kind: 'file', target: 'notes/plan', start: 12, end: 16 },
        ],
        visibility: 'shared',
      },
      operation: {
        kind: 'create',
        operationId: CREATE_OPERATION_ID,
        clientCreatedAt: Date.now(),
        payload: {
          docId: 'doc',
          target: { kind: 'text' },
          visibility: 'shared',
          body: 'Hi <@usr_7km2xp9qa4ls> and [Plan](/notes/plan.md)',
        },
      },
    },
  ]);
});

afterEach(cleanup);

test('removes the optimistic card after its server thread arrives', async () => {
  const [record] = await fixture.list();
  fixture.list
    .mockClear()
    .mockResolvedValue([{ ...record, status: 'confirmed', threadId: 'thread-1' }]);

  render(<CommentOutboxStatus docId="doc" threadIds={['thread-1']} />);

  await waitFor(() => expect(fixture.list).toHaveBeenCalledTimes(1));
  expect(screen.queryByTestId(CREATE_CARD)).toBeNull();
});

test('keeps a confirmed optimistic card until its server thread arrives', async () => {
  const [record] = await fixture.list();
  fixture.list
    .mockClear()
    .mockResolvedValue([{ ...record, status: 'confirmed', threadId: 'thread-1' }]);

  render(<CommentOutboxStatus docId="doc" threadIds={[]} />);

  expect(await screen.findByTestId(CREATE_CARD)).toBeTruthy();
});

test('says a comment whose answer could not be read is unconfirmed and that Dismiss only removes the local copy', async () => {
  const [record] = await fixture.list();
  const unconfirmed = { ...record, status: 'unknown', unconfirmed: 'read-back' };
  fixture.list.mockClear().mockResolvedValue([unconfirmed]);
  fixture.update.mockReset();

  render(<CommentOutboxStatus docId="doc" threadIds={[]} />);

  expect((await screen.findAllByRole('status'))[0]?.textContent).toBe(
    'Could not confirm that this comment was posted. OpenKnowledge will check again. Dismiss only removes this copy from this device.',
  );
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Copy text' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

  await waitFor(() => expect(fixture.update).toHaveBeenCalledTimes(1));
  const [, operationId, update] = fixture.update.mock.calls[0] ?? [];
  expect(operationId).toBe(CREATE_OPERATION_ID);
  expect(update(unconfirmed)).toBeNull();
  const checking = { ...unconfirmed, status: 'attempting' };
  expect(update(checking)).toBe(checking);
  expect(update({ ...record, status: 'confirmed', threadId: 'thread-1' })).toMatchObject({
    threadId: 'thread-1',
  });
  expect(update({ ...record, status: 'unknown' })).toMatchObject({ status: 'unknown' });
});

test('a queued comment that is still retrying says it is queued and can be copied or removed, without a Dismiss', async () => {
  const [record] = await fixture.list();
  fixture.list.mockClear().mockResolvedValue([{ ...record, status: 'unknown' }]);

  render(<CommentOutboxStatus docId="doc" threadIds={[]} />);

  expect((await screen.findAllByRole('status'))[0]?.textContent).toBe('Queued to post');
  expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Copy text' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
});

test('ignores malformed reversed mention ranges without duplicating text', async () => {
  const [record] = await fixture.list();
  fixture.list.mockClear().mockResolvedValue([
    {
      ...record,
      displayDraft: {
        ...record.displayDraft,
        body: 'abcdefghij',
        mentions: [
          { userId: 'usr_7km2xp9qa4ls', start: 0, end: 5 },
          { userId: 'usr_9pt4mr8xv2nc', start: 8, end: 3 },
        ],
      },
    },
  ]);

  render(<CommentOutboxStatus docId="doc" />);

  const card = await screen.findByTestId(CREATE_CARD);
  expect(card.querySelector('p')?.textContent).toBe('abcdefghij');
});

test('shows a posting request to your agent under the name you picked, not as a link', async () => {
  const [record] = await fixture.list();
  fixture.list.mockClear().mockResolvedValue([
    {
      ...record,
      displayDraft: {
        body: 'Codex tighten this',
        mentions: [{ kind: 'agent', agentId: 'codex-acp', start: 0, end: 5 }],
        visibility: 'private',
      },
      operation: {
        ...record.operation,
        payload: { ...record.operation.payload, body: '<@a:codex-acp> tighten this' },
      },
    },
  ]);
  const { container } = render(<CommentOutboxStatus docId="doc" />);

  await waitFor(() => expect(screen.getByTestId(CREATE_CARD)).toBeTruthy());
  expect(container.textContent).toContain('Codex tighten this');
  expect(screen.getByText('Codex').tagName).toBe('SPAN');
  expect(screen.queryByRole('link', { name: 'Codex' })).toBeNull();
});

test('pending replies render chronologically even when operation IDs sort backwards', async () => {
  const [record] = await fixture.list();
  fixture.list.mockClear().mockResolvedValue([
    {
      ...record,
      operation: {
        kind: 'reply',
        operationId: 'z-first',
        clientCreatedAt: 1,
        threadId: 'thread',
        payload: { body: 'First reply' },
      },
      displayDraft: { body: 'First reply', mentions: [] },
    },
    {
      ...record,
      operation: {
        kind: 'reply',
        operationId: 'a-second',
        clientCreatedAt: 2,
        threadId: 'thread',
        payload: { body: 'Second reply' },
      },
      displayDraft: { body: 'Second reply', mentions: [] },
    },
  ]);
  const { container } = render(<CommentOutboxStatus docId="doc" />);
  await screen.findByText('First reply');
  expect(
    [...container.querySelectorAll('[data-outbox-card]')].map((card) =>
      card.getAttribute('data-outbox-card'),
    ),
  ).toEqual(['z-first', 'a-second']);
});
