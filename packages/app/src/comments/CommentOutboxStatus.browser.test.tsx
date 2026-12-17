import {
  type CommentMention,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import { brainKey, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { I18nProvider } from '@lingui/react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { i18n } from '@/lib/i18n';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';

function freshScope() {
  const brainId = parseDeviceBrainId(FIXTURE_BRAIN_ID);
  if (brainId === undefined) throw new Error('Invalid fixture brain');
  return {
    backendId: crypto.randomUUID(),
    brainKey: brainKey({ host: 'device', brainId }),
    principalId: 'me',
    branch: 'main',
  };
}
let draftScope: ReturnType<typeof freshScope>;
vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => draftScope }));
vi.mock('@/components/PageListContext', async (importOriginal) => {
  const { pageListDouble } = await import('@/components/page-list-double.test-helper');
  const pageList = pageListDouble({
    pages: createTargetNamespace('document', ['notes/plan.md']),
  });
  return {
    ...(await importOriginal<typeof import('@/components/PageListContext')>()),
    useOptionalPageList: () => pageList,
  };
});

vi.mock('./comment-draft-repository', async (importOriginal) => {
  const repository = await importOriginal<typeof import('./comment-draft-repository')>();
  return { ...repository, updateCommentOutbox: vi.fn(repository.updateCommentOutbox) };
});

import { CommentOutboxProvider, CommentOutboxStatus } from './CommentOutboxStatus';
import {
  type CommentOutboxRecord,
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
  updateCommentOutbox,
} from './comment-draft-repository';

const REPLY = 'Ship the pricing page on Thursday.';
const MANUAL_COPY_INSTRUCTION = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;

drainIndexedDbAfterEachTest();

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(updateCommentOutbox).mockClear();
});

function Providers({ children }: { children: ReactNode }) {
  return (
    <I18nProvider i18n={i18n}>
      <CommentOutboxProvider>{children}</CommentOutboxProvider>
    </I18nProvider>
  );
}

test.each(['local', 'Cloud'] as const)(
  'shows a readable pending comment with the expected audience in a %s brain',
  async (brain) => {
    if (brain === 'Cloud') {
      const cloudPage = markPageAsCloudWeb();
      onTestFinished(() => cloudPage.remove());
    }
    draftScope = freshScope();
    const session = await openCommentDraftSession(draftScope);
    const body = 'Hi Jane and Plan';
    const mentions: CommentMention[] = [
      { userId: 'usr_7km2xp9qa4ls', start: 3, end: 7 },
      { kind: 'file', target: 'notes/plan', start: 12, end: 16 },
    ];
    const draft = await saveCommentDraft(
      session,
      { id: 'draft', kind: 'text', docId: 'doc', value: { body, mentions, visibility: 'shared' } },
      null,
    );
    const operationId = crypto.randomUUID();
    await enqueueCommentOperation(
      session,
      'draft',
      draft.record.revision,
      {
        kind: 'create',
        operationId,
        clientCreatedAt: Date.now(),
        payload: {
          documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
          target: { kind: 'text' },
          visibility: 'private',
          body: serializeCommentDraft(body, mentions),
        },
      },
      { from: 1, to: 9, text: 'selected' },
    );
    await updateCommentOutbox(session, operationId, (record) => ({
      ...record,
      attempts: 1,
      status: 'attempting',
    }));

    render(<CommentOutboxStatus docId="doc" />, { wrapper: Providers });
    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    const text = card.textContent;
    expect(text).toContain(body);
    expect(text).not.toContain('<@usr_7km2xp9qa4ls>');
    expect(text).not.toContain('[Plan](/notes/plan.md)');
    expect(text).not.toContain('Posting');
    expect(text).not.toContain('Re-place');
    expect(within(card).getByText('“selected”')).toBeTruthy();
    expect(within(card).getByRole('link', { name: 'Plan' }).getAttribute('href')).toContain(
      'notes/plan.md',
    );
    expect(within(card).queryByText('Only me')?.textContent ?? null).toBe(
      brain === 'Cloud' ? 'Only me' : null,
    );
  },
);

function clipboardRefuses() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(document, 'execCommand').mockReturnValue(false);
  return vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
}

async function replyThatFailedToPost(body: string, status: 'failed' | 'blocked' = 'failed') {
  draftScope = freshScope();
  const session = await openCommentDraftSession(draftScope);
  const draft = await saveCommentDraft(
    session,
    { id: 'reply', kind: 'reply', docId: 'doc', threadId: 'thread', value: { body, mentions: [] } },
    null,
  );
  const operationId = crypto.randomUUID();
  await enqueueCommentOperation(session, 'reply', draft.record.revision, {
    kind: 'reply',
    operationId,
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body },
  });
  await updateCommentOutbox(session, operationId, (record) => ({
    ...record,
    attempts: 1,
    status,
    lastStatus: 404,
  }));
}

function visibleInstruction(container: HTMLElement): HTMLElement {
  const line = Array.from(container.querySelectorAll<HTMLElement>('[aria-hidden="true"]')).find(
    (element) => MANUAL_COPY_INSTRUCTION.test(element.textContent ?? ''),
  );
  if (line === undefined) throw new Error('no instruction is drawn for copying by hand');
  return line;
}

describe('Copy text on a comment that could not be posted', () => {
  test('a refused copy selects the comment text and says under it how to copy it by hand', async () => {
    const write = clipboardRefuses();
    await replyThatFailedToPost(REPLY);

    render(<CommentOutboxStatus docId="doc" />, { wrapper: Providers });

    const card = await screen.findByRole('article');
    const text = within(card).getByText(REPLY);
    const button = within(card).getByRole('button', { name: 'Copy text' });
    await userEvent.click(button);

    await vi.waitFor(() => expect(window.getSelection()?.toString()).toBe(REPLY));
    expect(write).toHaveBeenCalledWith(REPLY);
    const line = visibleInstruction(card);
    expect(line.checkVisibility()).toBe(true);
    expect(line.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      text.getBoundingClientRect().bottom,
    );
    expect(button).toHaveTextContent("Couldn't copy");
    expect(within(card).getByRole('button', { name: 'Copy text' })).toBe(button);
  });
});

async function outboxStatuses(): Promise<string[]> {
  const session = await openCommentDraftSession(draftScope);
  return (await listCommentOutbox(session)).map((record) => record.status);
}

describe.each([
  [
    'while the project finishes opening',
    { phase: 'checking', done: 1, total: 10 },
    'You can comment in a few seconds.',
  ],
  [
    'after the project failed to finish opening',
    {
      phase: 'failed',
      failures: [{ file: 'doc.md', mismatch: 'stored-copy' }],
      failureCount: 1,
    },
    "This brain couldn't finish opening, so commenting is off.",
  ],
] as const satisfies ReadonlyArray<readonly [string, BrainOpenState, string]>)(
  'Try again on a comment that could not be posted %s',
  (_name, state, reason) => {
    afterEach(() => {
      act(() => setBrainOpenState(BRAIN_OPEN));
    });

    test('is held with the reason and leaves the comment as it was, then retries at the open', async () => {
      act(() => setBrainOpenState(state));
      await replyThatFailedToPost(REPLY, 'blocked');

      render(<CommentOutboxStatus docId="doc" />, { wrapper: Providers });

      const card = await screen.findByRole('article');
      const retry = within(card).getByRole('button', { name: 'Try again' });
      expect(retry.getAttribute('aria-disabled')).toBe('true');
      expect(retry).toHaveAccessibleDescription(reason);
      await userEvent.click(retry, { force: true });
      expect(await outboxStatuses()).toEqual(['blocked']);

      act(() => setBrainOpenState(BRAIN_OPEN));
      await waitFor(() => expect(retry.getAttribute('aria-disabled')).toBeNull());
      await userEvent.click(retry);
      await waitFor(async () => expect(await outboxStatuses()).toEqual(['unknown']));
    });
  },
);

const CREATE_OPERATION_ID = '0b6f2a4e-8c1d-4e2a-9f3b-5d7c8e9a1b2c';
const CREATE_CARD = `comment-outbox-${CREATE_OPERATION_ID}`;

async function queueComment(patch: Partial<CommentOutboxRecord>) {
  draftScope = freshScope();
  const session = await openCommentDraftSession(draftScope);
  const body = 'Hi Alex and Plan';
  const mentions: CommentMention[] = [
    { userId: 'usr_7km2xp9qa4ls', start: 3, end: 7 },
    { kind: 'file', target: 'notes/plan', start: 12, end: 16 },
  ];
  const draft = await saveCommentDraft(
    session,
    {
      id: 'draft',
      kind: 'text',
      docId: 'doc',
      value: { body, mentions, visibility: 'shared' },
    },
    null,
  );
  await enqueueCommentOperation(
    session,
    'draft',
    draft.record.revision,
    {
      kind: 'create',
      operationId: CREATE_OPERATION_ID,
      clientCreatedAt: Date.now(),
      payload: {
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
        target: { kind: 'text' },
        visibility: 'shared',
        body: serializeCommentDraft(body, mentions),
      },
    },
    { from: 1, to: 9, text: 'selected' },
  );
  const record = await updateCommentOutbox(session, CREATE_OPERATION_ID, (current) => ({
    ...current,
    attempts: 1,
    status: 'attempting',
    ...patch,
  }));
  if (!record) throw new Error('No queued comment');
  return record;
}

test('removes the optimistic card after its server thread arrives', async () => {
  await queueComment({ status: 'confirmed', threadId: 'thread-1' });
  const view = render(<CommentOutboxStatus docId="doc" threadIds={[]} />, { wrapper: Providers });
  expect(await screen.findByTestId(CREATE_CARD)).toBeTruthy();
  view.rerender(<CommentOutboxStatus docId="doc" threadIds={['thread-1']} />);
  expect(screen.queryByTestId(CREATE_CARD)).toBeNull();
});

test('keeps a confirmed optimistic card until its server thread arrives', async () => {
  await queueComment({ status: 'confirmed', threadId: 'thread-1' });
  const view = render(<CommentOutboxStatus docId="doc" threadIds={[]} />, { wrapper: Providers });
  expect(await screen.findByTestId(CREATE_CARD)).toBeTruthy();
  view.rerender(<CommentOutboxStatus docId="doc" threadIds={['unrelated']} />);
  expect(screen.getByTestId(CREATE_CARD)).toBeTruthy();
});

test('says a comment whose answer could not be read is unconfirmed and that Dismiss only removes the local copy', async () => {
  const unconfirmed = await queueComment({ status: 'unknown', unconfirmed: 'read-back' });
  const updates = vi.mocked(updateCommentOutbox);
  updates.mockClear();
  render(<CommentOutboxStatus docId="doc" threadIds={[]} />, { wrapper: Providers });

  expect((await screen.findAllByRole('status'))[0]?.textContent).toBe(
    'Could not confirm that this comment was posted. OpenKnowledge will check again. Dismiss only removes this copy from this device.',
  );
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Copy text' })).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

  await waitFor(async () => expect(await outboxStatuses()).toEqual([]));
  expect(updates).toHaveBeenCalledTimes(1);
  const [, operationId, update] = updates.mock.calls[0];
  expect(operationId).toBe(CREATE_OPERATION_ID);
  expect(update(unconfirmed)).toBeNull();
  const checking: CommentOutboxRecord = { ...unconfirmed, status: 'attempting' };
  expect(update(checking)).toBe(checking);
  expect(
    update({ ...unconfirmed, unconfirmed: undefined, status: 'confirmed', threadId: 'thread-1' }),
  ).toMatchObject({
    threadId: 'thread-1',
  });
  expect(update({ ...unconfirmed, unconfirmed: undefined, status: 'unknown' })).toMatchObject({
    status: 'unknown',
  });
});

test('a queued comment that is still retrying says it is queued and can be copied or removed, without a Dismiss', async () => {
  await queueComment({ status: 'unknown' });
  render(<CommentOutboxStatus docId="doc" threadIds={[]} />, { wrapper: Providers });

  expect((await screen.findAllByRole('status'))[0]?.textContent).toBe('Queued to post');
  expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Copy text' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
});

test('ignores malformed reversed mention ranges without duplicating text', async () => {
  await queueComment({
    displayDraft: {
      body: 'abcdefghij',
      mentions: [
        { userId: 'usr_7km2xp9qa4ls', start: 0, end: 5 },
        { userId: 'usr_9pt4mr8xv2nc', start: 8, end: 3 },
      ],
    },
  });
  render(<CommentOutboxStatus docId="doc" />, { wrapper: Providers });

  const card = await screen.findByTestId(CREATE_CARD);
  expect(card.querySelector('p')?.textContent).toBe('abcdefghij');
});

test('shows a posting request to your agent under the name you picked, not as a link', async () => {
  await queueComment({
    displayDraft: {
      body: 'Codex tighten this',
      mentions: [{ kind: 'agent', agentId: 'codex-acp', start: 0, end: 5 }],
      visibility: 'private',
    },
  });
  const { container } = render(<CommentOutboxStatus docId="doc" />, { wrapper: Providers });

  await waitFor(() => expect(screen.getByTestId(CREATE_CARD)).toBeTruthy());
  expect(container.textContent).toContain('Codex tighten this');
  expect(screen.getByText('Codex').tagName).toBe('SPAN');
  expect(screen.queryByRole('link', { name: 'Codex' })).toBeNull();
});

test('pending replies render chronologically even when operation IDs sort backwards', async () => {
  draftScope = freshScope();
  const session = await openCommentDraftSession(draftScope);
  const first = '00000000-0000-4000-8000-000000000002';
  const second = '00000000-0000-4000-8000-000000000001';
  for (const [operationId, body, clientCreatedAt] of [
    [first, 'First reply', 1],
    [second, 'Second reply', 2],
  ] as const) {
    const draft = await saveCommentDraft(
      session,
      {
        id: operationId,
        kind: 'reply',
        docId: 'doc',
        threadId: 'thread',
        value: { body, mentions: [] },
      },
      null,
    );
    await enqueueCommentOperation(session, operationId, draft.record.revision, {
      kind: 'reply',
      operationId,
      clientCreatedAt,
      threadId: 'thread',
      payload: { body },
    });
  }
  const { container } = render(<CommentOutboxStatus docId="doc" />, { wrapper: Providers });
  await screen.findByText('First reply');
  expect(
    [...container.querySelectorAll('[data-outbox-card]')].map((card) =>
      card.getAttribute('data-outbox-card'),
    ),
  ).toEqual([first, second]);
});
