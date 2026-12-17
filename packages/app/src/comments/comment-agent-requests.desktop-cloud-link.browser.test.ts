import type { AttachmentPart, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  type CommentMessage,
  type CommentThread,
  commentAgentMentionToken,
} from '@inkeep/openknowledge-core/comments-api';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';

interface CreatedChat {
  readonly agent: { readonly source: string; readonly id: string };
  readonly prompt?: string;
  readonly attachments?: readonly AttachmentPart[];
  readonly documentPath?: string;
  readonly commentThreadId?: string;
}

const host = vi.hoisted(() => ({
  chats: [] as ThreadInfo[],
  created: [] as CreatedChat[],
}));

vi.mock('@/lib/acp/thread-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/thread-client')>();
  let sequence = 0;
  const client = {
    listThreads: async () => [...host.chats],
    newChat: { composerHoldsFolder: () => false, startOutsideComposer: () => null },
    refreshThreads: async () => [...host.chats],
    archiveThread: async () => {},
    getThread: () => null,
    createThread: async (params: CreatedChat) => {
      host.created.push(params);
      sequence += 1;
      const info: ThreadInfo = {
        threadId: `chat-${sequence}`,
        agent: { source: 'registry', id: params.agent.id, name: params.agent.id },
        title: params.agent.id,
        status: 'ready',
        createdAt: sequence,
        lastActivityAt: sequence,
        lastSeq: -1,
        ...(params.commentThreadId !== undefined
          ? { commentThreadId: params.commentThreadId }
          : {}),
      };
      host.chats.push(info);
      return info;
    },
    resumeThread: async (threadId: string) => host.chats.find((chat) => chat.threadId === threadId),
    promptAndConfirm: async () => ({ kind: 'accepted' }),
  };
  return { ...actual, getAgentThreadClient: () => client };
});

vi.mock('./v1-client', () => ({
  readCommentThread: async (threadId: string) => ({
    ok: true,
    value: {
      threadId,
      target: { kind: 'text', quote: 'ten dollars', prefix: null, suffix: null },
      passage: { kind: 'current', text: 'Ten dollars a month' },
    },
  }),
}));

const { listCommentAgentLaunches, subscribeCommentAgentLaunches } = await import(
  './comment-agent-launches'
);
const { startRequestedCommentAgents } = await import('./comment-agent-requests');

const BRAIN_ID = '11111111-1111-4111-8111-111111111111';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function message(
  threadId: string,
  messageId: string,
  author: string,
  body: string,
): CommentMessage {
  const createdAt = Number(messageId.replace(/\D/g, '')) || 1;
  return {
    brainId: BRAIN_ID,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    id: messageId,
    threadId,
    createdBy: { id: `principal-${author}`, name: author, image: null, email: '' },
    actor: null,
    body,
    resolvedDocuments: [],
    resolvedMentions: [],
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: null,
  };
}

function agentRequest(agentIds: readonly string[]): {
  thread: CommentThread;
  requestMessageId: string;
} {
  const threadId = 'thread-1';
  const requestMessageId = `${threadId}-message-2`;
  const mentions = agentIds.map((id) => commentAgentMentionToken(id)).join(' ');
  return {
    requestMessageId,
    thread: {
      brainId: BRAIN_ID,
      id: threadId,
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
      path: 'pricing/plans.md',
      target: { kind: 'text', quote: 'ten dollars', prefix: null, suffix: null },
      visibility: 'shared',
      createdBy: { id: 'principal-Dana', name: '', image: null, email: '' },
      actor: null,
      status: 'open',
      createdAt: new Date(1).toISOString(),
      updatedAt: null,
      passage: null,
      messages: [
        message(threadId, `${threadId}-message-1`, 'Dana', 'This is out of date.'),
        message(threadId, requestMessageId, 'Shelby', `${mentions} tighten this`),
      ],
    },
  };
}

function showCloudBrainInDesktopWindow(): void {
  const server = issued(parseCloudServer('https://cloud.example'));
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: { config: {} } });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: server,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  endpoint.answerCloud('brains.get', () =>
    Response.json({ kind: 'cloud', projectId: BRAIN_ID, workspaceId: 'workspace', alias: 'docs' }),
  );
  endpoint.answerCloud('workspaces.list', () =>
    Response.json({
      items: [{ kind: 'team', id: 'workspace', alias: 'acme', name: 'Acme' }],
      nextCursor: null,
    }),
  );
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'comment-author' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Docs',
  });
}

afterEach(() => {
  host.chats = [];
  host.created = [];
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
  queryClient.clear();
  resetPageAccountForTests();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

test('in a desktop window showing a Cloud brain, each agent a posted comment asks for starts in its own chat with the comment’s context and its page link', async () => {
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
  bindPageAccount('comment-author');
  showCloudBrainInDesktopWindow();
  const { thread, requestMessageId } = agentRequest(['codex-acp', 'claude-acp']);
  const launchWrites = vi.fn();
  onTestFinished(subscribeCommentAgentLaunches(launchWrites));

  await startRequestedCommentAgents(thread, requestMessageId);
  await vi.waitFor(() => expect(launchWrites).toHaveBeenCalledTimes(4));

  expect(host.created.map((created) => created.agent)).toEqual([
    { source: 'registry', id: 'codex-acp' },
    { source: 'registry', id: 'claude-acp' },
  ]);
  const [codex] = host.created;
  expect(codex?.commentThreadId).toBe(thread.id);
  expect(codex?.documentPath).toBe('pricing/plans.md');
  expect(codex?.prompt).toBe(
    [
      'Shelby asked you in a comment on "plans" (https://cloud.example/acme/docs/~/pricing/plans.md):',
      '',
      '> Claude Agent tighten this',
      '',
      'The comment is on this passage:',
      '',
      '> Ten dollars a month',
      '',
      'Earlier in the thread:',
      '',
      '> Dana: This is out of date.',
      '',
      `When you finish, if you changed something or need an answer, reply in the thread with the comments tool’s \`create_message\` action (threadId \`${thread.id}\`). If the message needs no action, such as a thank-you, don’t reply.`,
    ].join('\n'),
  );
  expect(host.created[1]?.prompt).toContain('> Codex tighten this\n');
  expect(codex?.attachments).toEqual([
    {
      kind: 'blob',
      data: 'Ten dollars a month',
      textPayload: true,
      mimeType: 'text/markdown',
      name: 'plans',
      source: {
        docName: 'pricing/plans.md',
        selection: { kind: 'anchor', markdown: 'Ten dollars a month' },
      },
    },
  ]);
  expect(
    (await listCommentAgentLaunches())
      .filter((row) => row.threadId === thread.id && row.failed === true)
      .map((row) => row.agentId),
  ).toEqual([]);
});
