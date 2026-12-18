import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import type { LocalApiOutputs } from '@inkeep/openknowledge-core/local-api';
import { type Span, type SpanOptions, type Tracer, trace } from '@opentelemetry/api';
import {
  act,
  cleanup,
  fireEvent,
  type RenderResult,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { userEvent } from 'vitest/browser';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentsFailure, CommentsResult } from './v1-client';

const fixture = vi.hoisted(() => ({
  workspace: '',
  listThreads: vi.fn(),
  updateThread: vi.fn(),
  deleteThread: vi.fn(),
  deleteMessage: vi.fn(),
  saveCleanup: vi.fn(async () => {}),
  clearCleanup: vi.fn(async () => {}),
}));

vi.mock('@/lib/client-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-fetch')>()),
  currentBrainScopeId: () => fixture.workspace,
}));
vi.mock('./use-comment-draft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-comment-draft')>()),
  useCommentDraftScope: () => ({
    backendId: 'backend',
    brainKey: fixture.workspace,
    principalId: 'principal-me',
  }),
}));
vi.mock('./comment-draft-repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./comment-draft-repository')>()),
  openCommentDraftSession: async () => ({}),
  saveCommentAnchorCleanup: fixture.saveCleanup,
  clearCommentAnchorCleanup: fixture.clearCleanup,
  listCommentOutboxEntries: async () => ({ records: [], unreadable: [] }),
  listCommentAnchorCleanups: async () => [],
  subscribeCommentDraftChanges: () => () => {},
}));
vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  listCommentThreads: fixture.listThreads,
  updateCommentThread: fixture.updateThread,
  deleteCommentThread: fixture.deleteThread,
  deleteCommentMessage: fixture.deleteMessage,
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { bindSystemChannel } from '@/lib/system-channel-liveness';
import { CommentMarginRail } from './CommentMarginRail';
import { setCommentsAvailable } from './provider';
import { emitOpenThread } from './thread-bus';
import { V1CommentsPanel } from './V1CommentsPanel';
import { V1CommentAnchorLayer } from './v1-anchor-decorations';
import { refreshCommentThreads } from './v1-store';

const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et063';
const TEXT = 'Alpha passage and then the beta passage close the note.';

function thread(
  threadId: 'alpha' | 'beta',
  status: CommentThread['status'] = 'open',
  replies: readonly string[] = [],
): CommentThread {
  const message = (messageId: string, body: string, createdAt: number) => ({
    id: messageId,
    threadId,
    createdBy: { id: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    body,
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: null,
  });
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: DOC_ID,
    target: {
      kind: 'text',
      quote: threadId === 'alpha' ? 'Alpha passage' : 'beta passage',
      prefix: null,
      suffix: null,
    },
    visibility: 'shared',
    createdBy: { id: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    status,
    createdAt: new Date(threadId === 'alpha' ? 2000 : 1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [
      message(`${threadId}-message`, `${threadId} body`, 1000),
      ...replies.map((body, index) =>
        message(`${threadId}-reply-${index + 1}`, body, 2000 + index),
      ),
    ],
  };
}

function listed(threads: readonly CommentThread[]): CommentsResult<readonly CommentThread[]> {
  return { ok: true, value: threads };
}

const REFUSED: CommentsFailure = {
  ok: false,
  reason: 'unavailable',
  status: 503,
  source: 'response',
};
const NOT_AUTHOR: CommentsFailure = {
  ok: false,
  reason: 'not-author',
  status: 403,
  source: 'api',
};
const UNCONFIRMED: CommentsFailure = {
  ok: false,
  reason: 'unconfirmed',
  status: null,
  source: 'response',
};

const spans: Array<{ name: string; attributes: SpanOptions['attributes'] }> = [];

let beneath: typeof fetch;

beforeAll(() => {
  beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() === 'GET' &&
    new URL(input instanceof Request ? input.url : String(input), location.href).pathname ===
      '/v1/local/comments/mention-candidates'
      ? Promise.resolve(
          Response.json({
            candidates: [],
            people: [],
            peopleComplete: false,
          } satisfies LocalApiOutputs['comments']['mentionCandidates']['list']),
        )
      : beneath(input, init),
  );
});

afterAll(() => {
  vi.stubGlobal('fetch', beneath);
});

beforeEach(() => {
  fixture.workspace = `workspace-${crypto.randomUUID()}`;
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
  act(() => emitOpenThread(null));
  setCommentsAvailable(false);
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function mountDocument(
  threads: readonly CommentThread[],
  view: 'doc' | 'project' = 'doc',
): Promise<Editor> {
  fixture.listThreads.mockResolvedValue(listed(threads));
  const frame = document.createElement('div');
  frame.style.overflowY = 'auto';
  frame.style.height = '400px';
  frame.style.width = '640px';
  const host = document.createElement('div');
  frame.appendChild(host);
  document.body.appendChild(frame);
  const editor = new Editor({ element: host, extensions: [StarterKit], content: `<p>${TEXT}</p>` });
  onTestFinished(() => {
    editor.destroy();
    frame.remove();
  });
  setCommentsAvailable(true);
  renderDocument(editor, view);
  await screen.findByTestId('comment-thread-beta');
  await waitFor(() => expect(highlight(editor, 'beta')).not.toBeNull());
  await waitFor(() => expect(railMarker('beta')).not.toBeNull());
  return editor;
}

function renderDocument(editor: Editor, view: 'doc' | 'project' = 'doc'): RenderResult {
  return renderWithI18n(
    <TooltipProvider>
      <V1CommentAnchorLayer editor={editor} docId={DOC_ID} />
      <CommentMarginRail editor={editor} docId={DOC_ID} documentPath="notes.md" />
      <V1CommentsPanel
        docId={DOC_ID}
        documentPath="notes.md"
        editor={editor}
        principalId="principal-me"
        view={view}
      />
    </TooltipProvider>,
  );
}

function card(threadId: string): HTMLElement {
  return screen.getByTestId(`comment-thread-${threadId}`);
}

function shownCard(threadId: string): HTMLElement | null {
  return screen.queryByTestId(`comment-thread-${threadId}`);
}

function highlight(editor: Editor, threadId: string): HTMLElement | null {
  return editor.view.dom.querySelector<HTMLElement>(`[data-comment-thread="${threadId}"]`);
}

function railMarker(threadId: string): HTMLElement | null {
  return document.body.querySelector<HTMLElement>(`button[data-comment-thread~="${threadId}"]`);
}

function shownEverywhere(editor: Editor, threadId: string): boolean[] {
  return [
    shownCard(threadId) !== null,
    highlight(editor, threadId) !== null,
    railMarker(threadId) !== null,
  ];
}

function transitionsOf(machine: string): unknown[][] {
  return spans
    .filter((span) => span.name === `ok.comments.${machine}.transition`)
    .map((span) => [span.attributes?.from, span.attributes?.to, span.attributes?.trigger]);
}

function changeTransitions(): unknown[][] {
  return transitionsOf('thread_change');
}

test('a thread whose status this build does not know stays in the open list, the highlight and the rail, and its Resolve asks the server to resolve it', async () => {
  const editor = await mountDocument([thread('alpha', 'archived'), thread('beta')]);
  fixture.updateThread.mockResolvedValue({ ok: true, value: thread('alpha', 'resolved') });

  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]));
  expect(screen.queryByRole('button', { name: 'Show resolved' })).toBeNull();

  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Resolve' }));

  expect(fixture.updateThread).toHaveBeenCalledWith('alpha', { status: 'resolved' });
});

test('resolving moves the thread out of the open list, the highlight and the rail before the server answers', async () => {
  const editor = await mountDocument([thread('alpha'), thread('beta')]);
  const answer = Promise.withResolvers<CommentsResult<CommentThread>>();
  fixture.updateThread.mockReturnValue(answer.promise);

  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Resolve' }));

  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]));
  expect(shownEverywhere(editor, 'beta')).toEqual([true, true, true]);
  expect(screen.getByRole('button', { name: 'Show resolved' })).toBeTruthy();
  expect(fixture.updateThread).toHaveBeenCalledWith('alpha', { status: 'resolved' });

  fixture.listThreads.mockResolvedValue(listed([thread('alpha', 'resolved'), thread('beta')]));
  answer.resolve({ ok: true, value: thread('alpha', 'resolved') });

  await waitFor(() =>
    expect(changeTransitions()).toEqual([
      ['shown:resolve', 'waiting:list:resolve', 'applied'],
      ['waiting:list:resolve', 'closed', 'settled'],
    ]),
  );
  expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('reopening shows the thread open with its highlight and rail marker before the server answers, and refuses a second action until then', async () => {
  const editor = await mountDocument([thread('alpha', 'resolved'), thread('beta')]);
  const answer = Promise.withResolvers<CommentsResult<CommentThread>>();
  fixture.updateThread.mockReturnValue(answer.promise);
  fireEvent.click(screen.getByRole('button', { name: 'Show resolved' }));
  act(() => emitOpenThread('alpha'));
  expect(highlight(editor, 'alpha')).toBeNull();
  const reads = fixture.listThreads.mock.calls.length;

  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Reopen' }));

  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]));
  const resolve = within(card('alpha')).getByRole('button', { name: 'Resolve' });
  expect(resolve).toHaveProperty('disabled', true);
  expect(card('alpha').getAttribute('aria-busy')).toBe('true');
  fireEvent.click(resolve);
  expect(fixture.updateThread).toHaveBeenCalledOnce();

  fixture.listThreads.mockResolvedValue(listed([thread('alpha'), thread('beta')]));
  answer.resolve({ ok: true, value: thread('alpha') });

  await waitFor(() =>
    expect(within(card('alpha')).getByRole('button', { name: 'Resolve' })).toHaveProperty(
      'disabled',
      false,
    ),
  );
  expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]);
  expect(card('alpha').getAttribute('data-comments-card-state')).toBe('ready');
  await waitFor(() =>
    expect(changeTransitions()).toEqual([
      ['shown:reopen', 'waiting:list:reopen', 'applied'],
      ['waiting:list:reopen', 'closed', 'settled'],
    ]),
  );
  expect(fixture.listThreads).toHaveBeenCalledTimes(reads + 1);
  expect(transitionsOf('card_action')).toEqual([
    ['idle', 'applying:reopen', 'started'],
    ['applying:reopen', 'idle', 'applied'],
  ]);
  expect(transitionsOf('card_controls').map(([, to]) => to)).toEqual([
    'ready',
    'waiting:action',
    'ready',
  ]);
});

test('a refused resolve puts the thread back where it was, with the error that explains it', async () => {
  const editor = await mountDocument([thread('alpha'), thread('beta')]);
  const answer = Promise.withResolvers<CommentsResult<CommentThread>>();
  fixture.updateThread.mockReturnValue(answer.promise);

  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Resolve' }));
  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]));

  answer.resolve(REFUSED);

  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]));
  expect(screen.getByRole('alert').textContent).toBe(
    'The comment could not be updated. Try again.',
  );
  expect(within(card('alpha')).getByRole('button', { name: 'Resolve' })).toHaveProperty(
    'disabled',
    false,
  );
  expect(screen.queryByRole('button', { name: 'Show resolved' })).toBeNull();
  expect(changeTransitions()).toEqual([['shown:resolve', 'closed', 'failed']]);
});

test('deleting a thread removes it before the server answers, and a failed delete brings it back and drops the cleanup it saved', async () => {
  const editor = await mountDocument([thread('alpha'), thread('beta')]);
  const answer = Promise.withResolvers<CommentsResult<string>>();
  fixture.deleteThread.mockReturnValue(answer.promise);
  act(() => emitOpenThread('alpha'));

  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Delete thread' }));

  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]));
  await waitFor(() => expect(fixture.deleteThread).toHaveBeenCalledWith('alpha'));
  expect(fixture.saveCleanup).toHaveBeenCalledWith({}, DOC_ID, 'alpha');

  answer.resolve(REFUSED);

  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]));
  expect(screen.getByRole('alert').textContent).toBe('The thread could not be deleted. Try again.');
  expect(fixture.clearCleanup).toHaveBeenCalledWith({}, 'alpha');
});

test('a list read that lands before the delete is answered does not bring the thread back', async () => {
  const editor = await mountDocument([thread('alpha'), thread('beta')]);
  const answer = Promise.withResolvers<CommentsResult<string>>();
  fixture.deleteThread.mockReturnValue(answer.promise);
  act(() => emitOpenThread('alpha'));
  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Delete thread' }));
  await waitFor(() => expect(fixture.deleteThread).toHaveBeenCalledWith('alpha'));
  const reads = fixture.listThreads.mock.calls.length;

  let refreshed = false;
  act(() => {
    void refreshCommentThreads({ workspaceId: fixture.workspace, docId: DOC_ID }).then(() => {
      refreshed = true;
    });
  });

  await waitFor(() => expect(refreshed).toBe(true));
  expect(fixture.listThreads).toHaveBeenCalledTimes(reads + 1);
  expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]);
  expect(shownEverywhere(editor, 'beta')).toEqual([true, true, true]);

  fixture.listThreads.mockResolvedValue(listed([thread('beta')]));
  answer.resolve({ ok: true, value: 'alpha' });

  await waitFor(() => expect(fixture.listThreads).toHaveBeenCalledTimes(reads + 2));
  expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]);
  expect(fixture.clearCleanup).toHaveBeenCalledWith({}, 'alpha');
});

test('deleting a message removes it from the card before the server answers, and a refusal puts it back', async () => {
  await mountDocument([thread('alpha', 'open', ['reply 1 body']), thread('beta')]);
  const answer = Promise.withResolvers<CommentsResult<CommentThread>>();
  fixture.deleteMessage.mockReturnValue(answer.promise);
  act(() => emitOpenThread('alpha'));
  const reply = within(card('alpha')).getByText('reply 1 body').closest('li');
  if (!reply) throw new Error('The reply is not inside its message');

  fireEvent.click(within(reply).getByRole('button', { name: 'Edit message' }));
  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Delete message' }));

  await waitFor(() => expect(within(card('alpha')).queryByText('reply 1 body')).toBeNull());
  expect(within(card('alpha')).getByText('alpha body')).toBeTruthy();
  expect(fixture.deleteMessage).toHaveBeenCalledWith('alpha', 'alpha-reply-1');

  answer.resolve(REFUSED);

  await waitFor(() => expect(within(card('alpha')).getByText('reply 1 body')).toBeTruthy());
  expect(screen.getByRole('alert').textContent).toBe(
    'The comment could not be updated. Try again.',
  );
});

test('a message delete refused by the author rule says only its author can change it', async () => {
  await mountDocument([thread('alpha', 'open', ['reply 1 body']), thread('beta')]);
  fixture.deleteMessage.mockResolvedValue(NOT_AUTHOR);
  act(() => emitOpenThread('alpha'));
  const reply = within(card('alpha')).getByText('reply 1 body').closest('li');
  if (!reply) throw new Error('The reply is not inside its message');

  fireEvent.click(within(reply).getByRole('button', { name: 'Edit message' }));
  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Delete message' }));

  await waitFor(() => expect(within(card('alpha')).getByText('reply 1 body')).toBeTruthy());
  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toBe(
      'Only the person who wrote this comment can change or delete it.',
    ),
  );
});

test('a thread delete refused by the author rule says only who started it can delete it', async () => {
  const editor = await mountDocument([thread('alpha'), thread('beta')]);
  fixture.deleteThread.mockResolvedValue(NOT_AUTHOR);
  act(() => emitOpenThread('alpha'));

  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Delete thread' }));

  await waitFor(() => expect(fixture.deleteThread).toHaveBeenCalledWith('alpha'));
  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]));
  expect(screen.getByRole('alert').textContent).toBe(
    'Only the person who started this thread can delete it.',
  );
});

test('an unconfirmed resolve keeps the thread resolved until the list read after it shows what the server holds', async () => {
  const editor = await mountDocument([thread('alpha'), thread('beta')]);
  fixture.updateThread.mockResolvedValue(UNCONFIRMED);
  const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  const reads = fixture.listThreads.mock.calls.length;
  fixture.listThreads.mockReturnValueOnce(read.promise);

  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Resolve' }));

  await waitFor(() => expect(fixture.listThreads).toHaveBeenCalledTimes(reads + 1));
  expect(screen.getByRole('alert').textContent).toBe(
    'Could not confirm the change. Check the latest comments before trying again.',
  );
  expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]);

  read.resolve(listed([thread('alpha'), thread('beta')]));

  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]));
  expect(fixture.listThreads).toHaveBeenCalledTimes(reads + 1);
});

test('in the brain view, a resolved thread stays out of the editor until the document list has caught up too', async () => {
  const editor = await mountDocument([thread('alpha'), thread('beta')], 'project');
  const answer = Promise.withResolvers<CommentsResult<CommentThread>>();
  fixture.updateThread.mockReturnValue(answer.promise);
  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Resolve' }));
  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]));
  const documentRead = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  const brainRead = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  let brainListed = false;
  fixture.listThreads.mockImplementation((request: { documentId?: string }) =>
    request.documentId === DOC_ID
      ? documentRead.promise
      : brainRead.promise.then((result) => {
          brainListed = true;
          return result;
        }),
  );

  answer.resolve({ ok: true, value: thread('alpha', 'resolved') });
  brainRead.resolve(listed([thread('alpha', 'resolved'), thread('beta')]));

  await waitFor(() => expect(brainListed).toBe(true));
  await waitFor(() =>
    expect(fixture.listThreads.mock.calls.map(([request]) => request)).toContainEqual({
      documentId: DOC_ID,
    }),
  );
  expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]);
  expect(changeTransitions()).toEqual([['shown:resolve', 'waiting:list:resolve', 'applied']]);

  documentRead.resolve(listed([thread('alpha', 'resolved'), thread('beta')]));

  await waitFor(() =>
    expect(changeTransitions()).toEqual([
      ['shown:resolve', 'waiting:list:resolve', 'applied'],
      ['waiting:list:resolve', 'closed', 'settled'],
    ]),
  );
  expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]);
});

test('a resolve answered after the panel closed shows what the server holds when the panel opens again', async () => {
  const channel = bindSystemChannel(() => true);
  channel.live();
  onTestFinished(() => channel.release());
  const editor = await mountDocument([thread('alpha'), thread('beta')]);
  const answer = Promise.withResolvers<CommentsResult<CommentThread>>();
  fixture.updateThread.mockReturnValue(answer.promise);
  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Resolve' }));
  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]));

  cleanup();
  fixture.listThreads.mockResolvedValue(listed([thread('alpha', 'resolved'), thread('beta')]));
  answer.resolve({ ok: true, value: thread('alpha', 'resolved') });
  await waitFor(() =>
    expect(changeTransitions()).toEqual([
      ['shown:resolve', 'waiting:list:resolve', 'applied'],
      ['waiting:list:resolve', 'closed', 'settled'],
    ]),
  );
  renderDocument(editor);

  await screen.findByTestId('comment-thread-beta');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Show resolved' })).toBeTruthy());
  expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]);
});

test('the resolved filter looks different on and off while the pointer still rests on it', async () => {
  await mountDocument([thread('alpha', 'resolved'), thread('beta')]);
  const toggle = screen.getByRole('button', { name: 'Show resolved' });
  toggle.style.transition = 'none';
  const look = () => {
    const style = getComputedStyle(toggle);
    return [style.backgroundColor, style.color];
  };
  await userEvent.hover(toggle);
  const off = look();

  await userEvent.click(toggle);

  await waitFor(() => expect(shownCard('alpha')).not.toBeNull());
  expect(screen.getByRole('button', { name: 'Show resolved', pressed: true })).toBe(toggle);
  expect(look()).not.toEqual(off);

  await userEvent.click(toggle);

  await waitFor(() => expect(shownCard('alpha')).toBeNull());
  expect(screen.getByRole('button', { name: 'Show resolved', pressed: false })).toBe(toggle);
  expect(look()).toEqual(off);
});
