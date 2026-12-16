import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  type CommentThread,
  commentAgentMentionToken,
} from '@inkeep/openknowledge-core/comments-api';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { getAgentThreadClient, ThreadCreateError } from '@/lib/acp/thread-client';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { toast } from '@/lib/toast';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { listCommentAgentLaunches, subscribeCommentAgentLaunches } from './comment-agent-launches';
import { startRequestedCommentAgents } from './comment-agent-requests';

vi.mock('./v1-client', () => ({
  readCommentThread: async () => ({
    ok: false,
    reason: 'unavailable',
    status: null,
    source: 'client',
  }),
}));

function show(id: string): void {
  const brainId = parseDeviceBrainId(id) ?? expect.unreachable();
  switchBrainScope({ brainPath: `/this-device/${brainId}` });
  enterBrain({ brain: { host: 'device', brainId }, server: 'http://127.0.0.1:43210' });
}

const LEFT = '3f0b7c1e-2a4d-4e8b-9c6f-5d1a2b3c4e5f';
const SHOWN_NEXT = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

function requestThread(commentThreadId: string): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: commentThreadId,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    path: 'pricing/plans.md',
    target: { kind: 'text', quote: 'ten dollars', prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { userId: 'principal-Dana', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
        id: `${commentThreadId}-message-1`,
        threadId: commentThreadId,
        createdBy: { userId: 'principal-Dana', name: 'Dana', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: `${commentAgentMentionToken('codex-acp')} use annual pricing`,
        createdAt: new Date(1).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

async function launchRowsFor(brain: string, commentThreadId: string) {
  show(brain);
  return (await listCommentAgentLaunches()).filter((row) => row.threadId === commentThreadId);
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
  switchBrainScope({ brainPath: null });
});

test('a comment request begun in a brain the window then leaves goes to the chat it already has in that brain', async () => {
  const left = '3f0b7c1e-2a4d-4e8b-9c6f-5d1a2b3c4e5f';
  const shownNext = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
  const commentThreadId = `thread-${crypto.randomUUID()}`;
  const requestMessageId = `${commentThreadId}-message-1`;
  const thread: CommentThread = {
    brainId: FIXTURE_BRAIN_ID,
    id: commentThreadId,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    path: 'pricing/plans.md',
    target: { kind: 'text', quote: 'ten dollars', prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { userId: 'principal-Dana', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
        id: requestMessageId,
        threadId: commentThreadId,
        createdBy: { userId: 'principal-Dana', name: 'Dana', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: `${commentAgentMentionToken('codex-acp')} use annual pricing`,
        createdAt: new Date(1).toISOString(),
        updatedAt: null,
      },
    ],
  };
  const existingChat: ThreadInfo = {
    threadId: `chat-${crypto.randomUUID()}`,
    agent: { source: 'registry', id: 'codex-acp', name: 'Codex' },
    title: 'Codex',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: 3,
    commentThreadId,
  };

  show(left);
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  const leftClient = getAgentThreadClient();
  const listed = Promise.withResolvers<ThreadInfo[]>();
  vi.spyOn(leftClient, 'listThreads').mockReturnValue(listed.promise);
  const listing = vi.spyOn(leftClient, 'refreshThreads').mockReturnValue(listed.promise);
  const leftPrompts = vi
    .spyOn(leftClient, 'promptAndConfirm')
    .mockResolvedValue({ kind: 'accepted' });
  const leftCreates = vi
    .spyOn(leftClient, 'createThread')
    .mockImplementation(async () => ({ ...existingChat, threadId: 'duplicate-chat' }));

  await startRequestedCommentAgents(thread, requestMessageId);
  await expect.poll(() => listing.mock.calls.length).toBe(1);

  show(shownNext);
  const shownClient = getAgentThreadClient();
  expect(shownClient).not.toBe(leftClient);
  const shownPrompts = vi
    .spyOn(shownClient, 'promptAndConfirm')
    .mockResolvedValue({ kind: 'unconfirmed' });
  const shownCreates = vi
    .spyOn(shownClient, 'createThread')
    .mockImplementation(async () => ({ ...existingChat, threadId: 'wrong-brain-chat' }));

  listed.resolve([existingChat]);

  await expect
    .poll(() => leftPrompts.mock.calls.length + shownPrompts.mock.calls.length)
    .toBeGreaterThan(0);
  expect(leftPrompts.mock.calls.map((call) => call[0])).toEqual([existingChat.threadId]);
  expect(shownPrompts).not.toHaveBeenCalled();
  expect(leftCreates).not.toHaveBeenCalled();
  expect(shownCreates).not.toHaveBeenCalled();
});

test('a comment request begun in a brain the window then leaves makes room and retries on that brain', async () => {
  const commentThreadId = `thread-${crypto.randomUUID()}`;
  const idleChat: ThreadInfo = {
    threadId: `chat-${crypto.randomUUID()}`,
    agent: { source: 'registry', id: 'claude-acp', name: 'Claude' },
    title: 'Claude',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: 0,
    commentThreadId: `thread-${crypto.randomUUID()}`,
  };

  show(LEFT);
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  const leftClient = getAgentThreadClient();
  const listed = Promise.withResolvers<ThreadInfo[]>();
  vi.spyOn(leftClient, 'listThreads').mockReturnValue(listed.promise);
  const listing = vi
    .spyOn(leftClient, 'refreshThreads')
    .mockReturnValueOnce(listed.promise)
    .mockResolvedValue([idleChat]);
  const leftArchives = vi.spyOn(leftClient, 'archiveThread').mockResolvedValue(undefined);
  const leftCreates = vi
    .spyOn(leftClient, 'createThread')
    .mockRejectedValueOnce(new ThreadCreateError('capacity', 'too many agents'))
    .mockImplementation(async () => ({ ...idleChat, threadId: 'room-made-chat' }));

  await startRequestedCommentAgents(requestThread(commentThreadId), `${commentThreadId}-message-1`);
  await expect.poll(() => listing.mock.calls.length).toBe(1);

  show(SHOWN_NEXT);
  const shownClient = getAgentThreadClient();
  vi.spyOn(shownClient, 'listThreads').mockResolvedValue([]);
  const shownRefreshes = vi.spyOn(shownClient, 'refreshThreads').mockResolvedValue([idleChat]);
  const shownArchives = vi.spyOn(shownClient, 'archiveThread').mockResolvedValue(undefined);
  const shownCreates = vi
    .spyOn(shownClient, 'createThread')
    .mockImplementation(async () => ({ ...idleChat, threadId: 'wrong-brain-chat' }));

  listed.resolve([]);

  await expect
    .poll(() => leftCreates.mock.calls.length + shownCreates.mock.calls.length)
    .toBeGreaterThan(1);
  expect(leftArchives.mock.calls.map((call) => call[0])).toEqual([idleChat.threadId]);
  expect(shownRefreshes).not.toHaveBeenCalled();
  expect(shownArchives).not.toHaveBeenCalled();
  expect(leftCreates).toHaveBeenCalledTimes(2);
  expect(shownCreates).not.toHaveBeenCalled();
});

test('a comment request begun in a brain the window then leaves records its chat in that brain', async () => {
  const commentThreadId = `thread-${crypto.randomUUID()}`;

  show(LEFT);
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  const leftClient = getAgentThreadClient();
  const listed = Promise.withResolvers<ThreadInfo[]>();
  vi.spyOn(leftClient, 'listThreads').mockReturnValue(listed.promise);
  const listing = vi.spyOn(leftClient, 'refreshThreads').mockReturnValue(listed.promise);
  const leftCreates = vi.spyOn(leftClient, 'createThread').mockImplementation(async () => ({
    threadId: 'left-brain-chat',
    agent: { source: 'registry', id: 'codex-acp', name: 'Codex' },
    title: 'Codex',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    commentThreadId,
  }));

  await startRequestedCommentAgents(requestThread(commentThreadId), `${commentThreadId}-message-1`);
  await expect.poll(() => listing.mock.calls.length).toBe(1);

  let outcomesWritten = 0;
  const stop = subscribeCommentAgentLaunches(() => {
    outcomesWritten += 1;
  });
  onTestFinished(stop);

  show(SHOWN_NEXT);
  listed.resolve([]);
  await expect.poll(() => outcomesWritten).toBe(1);
  expect(leftCreates).toHaveBeenCalledTimes(1);

  expect((await launchRowsFor(LEFT, commentThreadId)).map((row) => row.chat?.chatId)).toEqual([
    'left-brain-chat',
  ]);
  expect(await launchRowsFor(SHOWN_NEXT, commentThreadId)).toEqual([]);
});

test('a comment request begun in a brain the window then leaves raises no notice when it fails there', async () => {
  const commentThreadId = `thread-${crypto.randomUUID()}`;
  const notices = vi.spyOn(toast, 'show');
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

  show(LEFT);
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  const leftClient = getAgentThreadClient();
  const listed = Promise.withResolvers<ThreadInfo[]>();
  vi.spyOn(leftClient, 'listThreads').mockReturnValue(listed.promise);
  const listing = vi
    .spyOn(leftClient, 'refreshThreads')
    .mockReturnValueOnce(listed.promise)
    .mockResolvedValue([]);
  const leftCreates = vi
    .spyOn(leftClient, 'createThread')
    .mockRejectedValue(new ThreadCreateError('capacity', 'too many agents'));

  await startRequestedCommentAgents(requestThread(commentThreadId), `${commentThreadId}-message-1`);
  await expect.poll(() => listing.mock.calls.length).toBe(1);

  let outcomesWritten = 0;
  const stop = subscribeCommentAgentLaunches(() => {
    outcomesWritten += 1;
  });
  onTestFinished(stop);

  show(SHOWN_NEXT);
  listed.resolve([]);
  await expect.poll(() => outcomesWritten).toBe(1);
  expect(leftCreates).toHaveBeenCalledTimes(1);

  expect(notices).not.toHaveBeenCalled();
  expect(logged).toHaveBeenCalledWith(expect.any(String), {
    kind: 'capacity',
    brainLeft: true,
  });
  expect((await launchRowsFor(LEFT, commentThreadId)).map((row) => row.failed)).toEqual([true]);
});
