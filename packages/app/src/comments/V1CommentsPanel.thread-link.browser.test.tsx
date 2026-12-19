import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentsResult } from './v1-client';

const { listCommentThreads } = vi.hoisted(() => ({
  listCommentThreads: vi.fn<typeof import('./v1-client').listCommentThreads>(),
}));
vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  listCommentThreads,
}));

import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { emitOpenThread, requestThreadCardFocus } from './thread-bus';
import { V1CommentsPanel } from './V1CommentsPanel';

withAppStylesheet();

function thread(threadId: string, status: 'open' | 'resolved' = 'open'): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: 'doc-1',
    path: 'notes/Roadmap.md',
    target: { kind: 'document' },
    visibility: 'shared',
    createdBy: { id: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    status,
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc-1',
        id: `message-${threadId}`,
        threadId,
        createdBy: { id: 'principal-me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: `${threadId} body`,
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

function panel() {
  return (
    <TooltipProvider>
      <V1CommentsPanel docId="doc-1" editor={null} principalId="principal-me" />
    </TooltipProvider>
  );
}

function focusOutside(): HTMLElement {
  const outside = document.createElement('div');
  outside.tabIndex = -1;
  document.body.append(outside);
  onTestFinished(() => outside.remove());
  outside.focus();
  return outside;
}

beforeEach(() => {
  listCommentThreads.mockReset();
});

afterEach(() => {
  act(() => emitOpenThread(null));
  cleanup();
  switchBrainScope(getBrainScope());
});

test('a thread opened from a link takes keyboard focus once the panel lists it', async () => {
  const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  listCommentThreads.mockReturnValue(read.promise);
  render(panel());
  expect(listCommentThreads).toHaveBeenCalled();
  act(() => {
    requestThreadCardFocus('second');
    emitOpenThread('second');
  });

  await act(async () => read.resolve({ ok: true, value: [thread('first'), thread('second')] }));

  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByTestId('comment-thread-second')),
  );
});

test('a resolved thread opened from a link is shown and focused once the panel lists it', async () => {
  const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  listCommentThreads.mockReturnValue(read.promise);
  render(panel());
  expect(listCommentThreads).toHaveBeenCalled();
  act(() => {
    requestThreadCardFocus('done');
    emitOpenThread('done');
  });

  await act(async () =>
    read.resolve({ ok: true, value: [thread('first'), thread('done', 'resolved')] }),
  );

  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByTestId('comment-thread-done')),
  );
});

test('a thread opened from the document leaves keyboard focus where it was', async () => {
  listCommentThreads.mockResolvedValue({ ok: true, value: [thread('first'), thread('second')] });
  render(panel());
  await screen.findByTestId('comment-thread-second');
  const outside = focusOutside();

  act(() => emitOpenThread('second'));

  await waitFor(() =>
    expect(getComputedStyle(screen.getByTestId('comment-thread-second')).boxShadow).not.toBe(
      'none',
    ),
  );
  expect(document.activeElement).toBe(outside);
});

test('a link to one thread does not pull focus when a different thread opens', async () => {
  listCommentThreads.mockResolvedValue({ ok: true, value: [thread('first'), thread('second')] });
  render(panel());
  await screen.findByTestId('comment-thread-second');
  const outside = focusOutside();

  act(() => {
    requestThreadCardFocus('second');
    emitOpenThread('first');
  });

  await waitFor(() =>
    expect(getComputedStyle(screen.getByTestId('comment-thread-first')).boxShadow).not.toBe('none'),
  );
  expect(document.activeElement).toBe(outside);
});

test('a link to a thread taller than the panel shows where the thread starts', async () => {
  const tall = thread('tall');
  listCommentThreads.mockResolvedValue({
    ok: true,
    value: [
      thread('first'),
      {
        ...tall,
        createdAt: new Date(500).toISOString(),
        messages: Array.from({ length: 12 }, (_, index) => ({
          ...tall.messages[0],
          id: `tall-${index}`,
          body: `Point ${index + 1} of the discussion`,
        })),
      },
    ],
  });
  const { container } = render(panel());
  Object.assign(container.style, { height: '300px', overflow: 'hidden' });
  const card = await screen.findByTestId('comment-thread-tall');
  const list = card.closest('[data-slot="panel-body"]');
  if (list === null) throw new Error('the thread is not in the scrolling list');
  expect(card.offsetHeight).toBeGreaterThan(list.clientHeight);

  act(() => {
    requestThreadCardFocus('tall');
    emitOpenThread('tall');
  });

  await waitFor(() => expect(document.activeElement).toBe(card));
  await expect
    .element(page.elementLocator(card).getByText('Point 1 of the discussion'))
    .toBeInViewport({ ratio: 1 });
  await vi.waitFor(() =>
    expect(
      Math.abs(card.getBoundingClientRect().top - list.getBoundingClientRect().top),
    ).toBeLessThan(2),
  );
});

test('a shared thread in a local brain has no Copy link', async () => {
  listCommentThreads.mockResolvedValue({ ok: true, value: [thread('first')] });
  render(panel());

  const card = await screen.findByTestId('comment-thread-first');

  expect(within(card).getByRole('button', { name: 'Resolve' })).toBeTruthy();
  expect(within(card).queryByRole('button', { name: 'Copy link' })).toBeNull();
});
