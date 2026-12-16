import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { type Span, type SpanOptions, type Tracer, trace } from '@opentelemetry/api';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const LOCAL_WEB_UI_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
vi.mock('@/lib/acp/thread-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/thread-client')>()),
  getAgentThreadClient: () => ({
    getInitialRosterThreadIds: () => new Set<string>(),
    getThread: () => null,
    subscribe: () => () => {},
    refreshThreads: async () => [],
  }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({
    principal: { id: 'principal-me', displayName: 'Me', displayImage: null },
  }),
}));
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: () => () => {},
  getBranchSnapshot: () => 'main',
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { pageBrainKey } from '@/lib/storage-scope';
import { CommentOutboxProvider } from './CommentOutboxStatus';
import { listCommentOutbox, openCommentDraftSession } from './comment-draft-repository';
import { resolveCommentDraftBackendId } from './comment-draft-scope';
import type { CardActionOutcome } from './machines/card-action-machine';
import type { PrincipalStateKind } from './machines/principal-machine';
import { V1ThreadCard } from './V1ThreadCard';

const ME = 'principal-me';

function message(messageId: string, body: string, createdAt: number) {
  return {
    brainId: FIXTURE_BRAIN_ID,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    id: messageId,
    threadId: 'thread-1',
    createdBy: { userId: ME, name: '', image: null, email: '' },
    actor: null,
    resolvedDocuments: [],
    resolvedMentions: [],
    body,
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: null,
  };
}

function thread(
  messages: CommentThread['messages'],
  visibility: CommentThread['visibility'] = 'private',
): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: 'thread-1',
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility,
    createdBy: { userId: ME, name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages,
  };
}

function renderCard({
  principalId = ME,
  principalReadiness,
  messages = [message('message-root', 'Root message', 1000)],
  visibility,
  onDeleteMessage = async () => ({ kind: 'applied' as const }),
}: {
  principalId?: string | null;
  principalReadiness?: PrincipalStateKind;
  messages?: CommentThread['messages'];
  visibility?: CommentThread['visibility'];
  onDeleteMessage?: (messageId: string) => Promise<CardActionOutcome>;
} = {}) {
  renderWithI18n(
    <CommentOutboxProvider>
      <TooltipProvider>
        <V1ThreadCard
          thread={thread(messages, visibility)}
          anchorState="attached"
          anchorText="Selected passage"
          principalId={principalId}
          principalReadiness={principalReadiness}
          active
          focused={false}
          cardRef={() => {}}
          onDeleteMessage={onDeleteMessage}
          onStatus={async () => ({ kind: 'applied' as const })}
          onDeleteThread={async () => ({ kind: 'applied' as const })}
        />
      </TooltipProvider>
    </CommentOutboxProvider>,
  );
}

function card(): HTMLElement {
  return screen.getByTestId('comment-thread-thread-1');
}

const spans: Array<{ name: string; attributes: SpanOptions['attributes'] }> = [];

beforeEach(() => {
  setBrowserBrainId(LOCAL_WEB_UI_BRAIN);
  spans.length = 0;
  vi.spyOn(trace, 'getTracer').mockReturnValue({
    startSpan: (name: string, options?: SpanOptions) => {
      spans.push({ name, attributes: options?.attributes });
      return {
        end: () => undefined,
        isRecording: () => true,
        spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
      } as unknown as Span;
    },
  } as unknown as Tracer);
});

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  vi.restoreAllMocks();
});

test('a card says when it cannot tell whose comments these are, unlike a card of someone else’s comments', () => {
  renderCard({ principalId: null, principalReadiness: 'failed' });
  expect(card().getAttribute('data-comments-card-state')).toBe('failed:principal');
  expect(screen.queryByRole('button', { name: 'Edit message' })).toBeNull();
  cleanup();

  renderCard({ principalId: null, principalReadiness: 'resolving' });
  expect(card().getAttribute('data-comments-card-state')).toBe('waiting:principal');
  cleanup();

  renderCard({ principalId: 'principal-other', visibility: 'shared' });
  expect(card().getAttribute('data-comments-card-state')).toBe('ready');
  expect(screen.queryByRole('button', { name: 'Edit message' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Delete thread' })).toBeNull();
});

test('deleting a message shows its pending state on the card and sends one delete however fast it is clicked', async () => {
  const answer = Promise.withResolvers<CardActionOutcome>();
  const onDeleteMessage = vi.fn(() => answer.promise);
  renderCard({
    messages: [
      message('message-root', 'Root message', 1000),
      message('message-2', 'Second message', 2000),
    ],
    onDeleteMessage,
  });
  const reply = screen.getByText('Second message').closest('li');
  if (!reply) throw new Error('The reply is not inside its message');
  await userEvent.click(within(reply).getByRole('button', { name: 'Edit message' }));
  const deleteMessage = within(reply).getByRole('button', { name: 'Delete message' });

  act(() => {
    fireEvent.click(deleteMessage);
    fireEvent.click(deleteMessage);
  });

  expect(onDeleteMessage).toHaveBeenCalledOnce();
  expect(onDeleteMessage).toHaveBeenCalledWith('message-2');
  await waitFor(() => expect(card().getAttribute('aria-busy')).toBe('true'));
  expect(card().getAttribute('data-comments-card-state')).toBe('waiting:action');
  expect(deleteMessage.getAttribute('aria-busy')).toBe('true');
  expect(deleteMessage).toHaveProperty('disabled', true);

  answer.resolve({ kind: 'applied' });

  await waitFor(() => expect(card().getAttribute('data-comments-card-state')).toBe('ready'));
  expect(card().getAttribute('aria-busy')).toBe('false');
});

test('saving an edit twice in quick succession queues it once and reports no conflict', async () => {
  renderCard();
  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  const field = screen.getByRole('textbox', { name: 'Edit message' });
  await waitFor(() => expect(field.textContent).toBe('Root message'));
  await userEvent.fill(field, 'Root message, revised');
  const save = screen.getByRole('button', { name: 'Save' });
  await waitFor(() => expect(save).toHaveProperty('disabled', false));

  act(() => {
    fireEvent.click(save);
    fireEvent.click(save);
  });

  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit message' })).toBeNull());
  const session = await openCommentDraftSession({
    backendId: resolveCommentDraftBackendId(),
    brainKey: pageBrainKey() ?? expect.unreachable('the page shows a brain'),
    principalId: ME,
    branch: 'main',
  });
  await waitFor(async () => expect(await listCommentOutbox(session)).toHaveLength(1));
  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  expect(await screen.findByRole('textbox', { name: 'Edit message' })).toBeTruthy();
  expect(
    screen.queryByText('Check the latest message before saving your changes again.'),
  ).toBeNull();
  expect(
    spans
      .filter((span) => span.name === 'ok.comments.composer.transition')
      .map((span) => [span.attributes?.from, span.attributes?.to, span.attributes?.trigger]),
  ).toEqual([
    ['composing', 'queueing', 'submit'],
    ['queueing', 'queued', 'enqueued'],
  ]);
});
