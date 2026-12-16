import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  type CommentThread,
  commentAgentMentionToken,
} from '@inkeep/openknowledge-core/comments-api';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, test, vi } from 'vitest';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { listCommentAgentLaunches } from './comment-agent-launches';
import { startRequestedCommentAgents } from './comment-agent-requests';

vi.mock('./v1-client', () => ({
  readCommentThread: async () => ({
    ok: false,
    reason: 'unavailable',
    status: null,
    source: 'client',
  }),
}));

const BRAIN = '5c2e8a41-7d3b-4f6a-9e1c-2b8d4f6a0c3e';

function show(id: string): void {
  const brainId = parseDeviceBrainId(id) ?? expect.unreachable();
  switchBrainScope({ brainPath: `/this-device/${brainId}` });
  enterBrain({ brain: { host: 'device', brainId }, server: 'http://127.0.0.1:43210' });
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
  switchBrainScope({ brainPath: null });
});

test('a follow-up that never left this window fails at once instead of showing as working, and starts no second chat', async () => {
  const commentThreadId = `thread-${crypto.randomUUID()}`;
  const requestMessageId = `${commentThreadId}-message-1`;
  const thread: CommentThread = {
    brainId: BRAIN,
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
        brainId: BRAIN,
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
  const chat: ThreadInfo = {
    threadId: `chat-${crypto.randomUUID()}`,
    agent: { source: 'registry', id: 'codex-acp', name: 'Codex' },
    title: 'Codex',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: 3,
    commentThreadId,
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  show(BRAIN);
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  const client = getAgentThreadClient();
  vi.spyOn(client, 'listThreads').mockResolvedValue([chat]);
  vi.spyOn(client, 'refreshThreads').mockResolvedValue([chat]);
  const prompts = vi.spyOn(client, 'promptAndConfirm').mockResolvedValue({ kind: 'not-sent' });
  const creates = vi.spyOn(client, 'createThread');
  const launchRows = async () =>
    (await listCommentAgentLaunches())
      .filter((row) => row.threadId === commentThreadId)
      .map((row) => ({ failed: row.failed, chat: row.chat }));

  await startRequestedCommentAgents(thread, requestMessageId);

  await expect.poll(launchRows).toEqual([{ failed: true, chat: undefined }]);
  expect(prompts).toHaveBeenCalledTimes(1);
  expect(creates).not.toHaveBeenCalled();
});
