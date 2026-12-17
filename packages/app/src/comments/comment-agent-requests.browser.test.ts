import { queryClient } from '@/lib/data/query-client';
import { toast } from '@/lib/toast';
import 'fake-indexeddb/auto';
import type {
  AttachmentPart,
  ThreadErrorCode,
  ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  type CommentMessage,
  type CommentThread,
  commentAgentMentionToken,
} from '@inkeep/openknowledge-core/comments-api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

interface CreatedChat {
  readonly agent: { readonly source: string; readonly id: string };
  readonly prompt?: string;
  readonly attachments?: readonly AttachmentPart[];
  readonly docName?: string;
  readonly commentThreadId?: string;
}

const host = vi.hoisted(() => ({
  chats: [] as ThreadInfo[],
  created: [] as CreatedChat[],
  prompted: [] as { threadId: string; text: string; attachments?: readonly AttachmentPart[] }[],
  resumed: [] as { threadId: string; text?: string }[],
  createFailure: null as ThreadErrorCode | null,
  createGate: null as Promise<void> | null,
  resumeFailure: null as ThreadErrorCode | null,
  listFailure: false,
  archived: [] as string[],
  readThreads: new Map<string, CommentThread>(),
  toasts: [] as string[],
  intents: [] as string[],
  composerHoldsFolder: false,
  listRejections: 0,
  listCalls: 0,
  cachedChats: null as ThreadInfo[] | null,
  withdrawn: [] as string[],
  readGate: null as Promise<void> | null,
}));

vi.mock('@/lib/acp/thread-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/thread-client')>();
  let sequence = 0;
  const client = {
    listThreads: async () => {
      host.listCalls += 1;
      if (host.listRejections > 0) {
        host.listRejections -= 1;
        throw new actual.ThreadChannelUnavailableError();
      }
      return [...(host.cachedChats ?? host.chats)];
    },
    newChat: {
      composerHoldsFolder: () => host.composerHoldsFolder,
      startOutsideComposer: (agent: { readonly id: string }) => {
        host.intents.push(agent.id);
        return { agentId: agent.id };
      },
      releaseIntent: (ticket: { readonly agentId: string }) => {
        host.withdrawn.push(ticket.agentId);
      },
    },
    refreshThreads: async () => {
      if (host.listFailure) throw new actual.ThreadChannelUnavailableError();
      return [...host.chats];
    },
    archiveThread: async (threadId: string) => {
      host.archived.push(threadId);
    },
    getThread: () => null,
    createThread: async (params: CreatedChat) => {
      await (host.createGate ?? Promise.resolve());
      if (host.createFailure !== null)
        throw new actual.ThreadCreateError(host.createFailure, 'refused');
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
    resumeThread: async (threadId: string, text?: string) => {
      if (host.resumeFailure !== null)
        throw new actual.ThreadResumeError(host.resumeFailure, 'refused');
      host.resumed.push({ threadId, text });
      return host.chats.find((chat) => chat.threadId === threadId);
    },
    promptAndConfirm: async (
      threadId: string,
      text: string,
      attachments?: readonly AttachmentPart[],
    ) => {
      host.prompted.push({ threadId, text, attachments });
      return { kind: 'accepted' };
    },
  };
  return { ...actual, getAgentThreadClient: () => client };
});

vi.mock('./v1-client', () => ({
  readCommentThread: async (threadId: string) => {
    await (host.readGate ?? Promise.resolve());
    const thread = host.readThreads.get(threadId);
    if (thread === undefined) return { ok: false, reason: 'unreachable', status: null };
    return { ok: true, value: thread };
  },
}));

vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (notice.tone === 'error' && typeof notice.title === 'string')
          host.toasts.push(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});

import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { TEST_LOCAL_BRAIN_ID } from '@/editor/stored-names.test-helper';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { listCommentAgentLaunches } from './comment-agent-launches';
import { startRequestedCommentAgents } from './comment-agent-requests';

let threadSequence = 0;

function message(
  threadId: string,
  messageId: string,
  author: string,
  body: string,
): CommentMessage {
  const createdAt = Number(messageId.replace(/\D/g, '')) || 1;
  return {
    brainId: TEST_LOCAL_BRAIN_ID,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    id: messageId,
    threadId,
    createdBy: { userId: `principal-${author}`, name: author, image: null, email: '' },
    actor: null,
    body,
    resolvedDocuments: [],
    resolvedMentions: [],
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: null,
  };
}

async function failedLaunches(threadId: string): Promise<string[]> {
  return (await listCommentAgentLaunches())
    .filter((row) => row.threadId === threadId && row.failed === true)
    .map((row) => row.agentId);
}

function agentRequest(
  agentIds: readonly string[],
  options: { readonly target?: CommentThread['target']; readonly threadId?: string } = {},
): { thread: CommentThread; requestMessageId: string } {
  threadSequence += 1;
  const threadId = options.threadId ?? `thread-${threadSequence}`;
  const requestMessageId = `${threadId}-message-2`;
  const mentions = agentIds.map((id) => commentAgentMentionToken(id)).join(' ');
  return {
    requestMessageId,
    thread: {
      brainId: TEST_LOCAL_BRAIN_ID,
      id: threadId,
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
      path: 'pricing/plans.md',
      target: options.target ?? { kind: 'text', quote: 'ten dollars', prefix: null, suffix: null },
      visibility: 'shared',
      createdBy: { userId: 'principal-Dana', name: '', image: null, email: '' },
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

function chat(threadId: string, extra: Partial<ThreadInfo>): ThreadInfo {
  return {
    threadId,
    agent: { source: 'registry', id: 'codex-acp', name: 'Codex' },
    title: 'Codex',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: 3,
    ...extra,
  };
}

async function settled(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

function enterLocalBrain(): void {
  const brainId = parseDeviceBrainId(TEST_LOCAL_BRAIN_ID);
  if (brainId === undefined) throw new Error('the test brain id is not a brain id');
  enterBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:43210',
  });
}

beforeEach(() => {
  enterLocalBrain();
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
});

afterEach(() => {
  host.chats = [];
  host.created = [];
  host.prompted = [];
  host.resumed = [];
  host.createFailure = null;
  host.createGate = null;
  host.resumeFailure = null;
  host.listFailure = false;
  host.archived = [];
  host.readThreads.clear();
  host.toasts = [];
  host.intents = [];
  host.composerHoldsFolder = false;
  host.listRejections = 0;
  host.listCalls = 0;
  host.cachedChats = null;
  host.withdrawn = [];
  host.readGate = null;
  toast.clearAll();
  queryClient.clear();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
  switchBrainScope({ brainPath: null });
});

describe('starting the agents a comment asks for', () => {
  test('a request starts its agent early once no chat waits to continue, while the passage is still read', async () => {
    const read = Promise.withResolvers<void>();
    host.readGate = read.promise;
    const { thread, requestMessageId } = agentRequest(['codex-acp']);

    try {
      await startRequestedCommentAgents(thread, requestMessageId);
      await vi.waitFor(() => expect(host.intents).toEqual(['codex-acp']));
      expect(host.created).toEqual([]);
    } finally {
      read.resolve();
    }
    await vi.waitFor(() =>
      expect(host.created).toEqual([
        expect.objectContaining({ agent: { source: 'registry', id: 'codex-acp' } }),
      ]),
    );
  });

  test('a request that goes to the chat its thread already has starts no early agent', async () => {
    const { thread, requestMessageId } = agentRequest(['codex-acp']);
    host.chats = [chat('chat-existing', { commentThreadId: thread.id })];

    await startRequestedCommentAgents(thread, requestMessageId);
    await vi.waitFor(() =>
      expect(host.prompted).toEqual([expect.objectContaining({ threadId: 'chat-existing' })]),
    );
    expect(host.intents).toEqual([]);
  });

  test.each([
    ['a stopped chat', { status: 'exited' as const }],
    ['a saved chat that cannot resume', { archived: true, resumable: false }],
  ])('a request whose thread has %s starts its new chat early', async (_kind, state) => {
    const { thread, requestMessageId } = agentRequest(['codex-acp']);
    host.chats = [chat('chat-old', { commentThreadId: thread.id, ...state })];

    await startRequestedCommentAgents(thread, requestMessageId);
    await vi.waitFor(() => expect(host.created).toHaveLength(1));
    expect(host.intents).toEqual(['codex-acp']);
    expect(host.prompted).toEqual([]);
  });

  test('a chat closed while the passage is read is resumed, not prompted as it was', async () => {
    const read = Promise.withResolvers<void>();
    host.readGate = read.promise;
    const { thread, requestMessageId } = agentRequest(['codex-acp']);
    host.chats = [chat('chat-existing', { commentThreadId: thread.id })];

    try {
      await startRequestedCommentAgents(thread, requestMessageId);
      await vi.waitFor(() => expect(host.listCalls).toBe(1));
      host.chats = [chat('chat-existing', { commentThreadId: thread.id, archived: true })];
    } finally {
      read.resolve();
    }
    await vi.waitFor(() =>
      expect(host.resumed).toEqual([expect.objectContaining({ threadId: 'chat-existing' })]),
    );
    expect(host.prompted).toEqual([]);
    expect(host.created).toEqual([]);
  });

  test('a request still starts its chat when the first roster read fails and the connection recovers', async () => {
    host.listRejections = 1;
    const { thread, requestMessageId } = agentRequest(['codex-acp']);

    await startRequestedCommentAgents(thread, requestMessageId);
    await vi.waitFor(() => expect(host.created).toHaveLength(1));
    expect(host.intents).toEqual([]);
    expect(await failedLaunches(thread.id)).toEqual([]);
  });

  test('a chat the window just closed is resumed from the server roster, not replaced', async () => {
    const { thread, requestMessageId } = agentRequest(['codex-acp']);
    host.cachedChats = [];
    host.chats = [chat('chat-closed', { commentThreadId: thread.id, archived: true })];

    await startRequestedCommentAgents(thread, requestMessageId);
    await vi.waitFor(() =>
      expect(host.resumed).toEqual([expect.objectContaining({ threadId: 'chat-closed' })]),
    );
    expect(host.created).toEqual([]);
  });

  test('a request that resumes after all withdraws the early agent it started', async () => {
    const read = Promise.withResolvers<void>();
    host.readGate = read.promise;
    const { thread, requestMessageId } = agentRequest(['codex-acp']);
    host.chats = [chat('chat-stopped', { commentThreadId: thread.id, status: 'exited' })];

    try {
      await startRequestedCommentAgents(thread, requestMessageId);
      await vi.waitFor(() => expect(host.intents).toEqual(['codex-acp']));
      host.chats = [chat('chat-stopped', { commentThreadId: thread.id, archived: true })];
    } finally {
      read.resolve();
    }
    await vi.waitFor(() => expect(host.withdrawn).toEqual(['codex-acp']));
    expect(host.resumed).toEqual([expect.objectContaining({ threadId: 'chat-stopped' })]);
    expect(host.created).toEqual([]);
  });

  test('a request starts no early agent while a composer holds the new chat folder', async () => {
    host.composerHoldsFolder = true;
    const { thread, requestMessageId } = agentRequest(['codex-acp']);

    await startRequestedCommentAgents(thread, requestMessageId);
    await vi.waitFor(() => expect(host.created).toHaveLength(1));
    expect(host.intents).toEqual([]);
  });

  test('the request reads without the mention of the agent it asks, keeping the people it names', async () => {
    const asked = [
      `${commentAgentMentionToken('codex-acp')} ask <@usr_danalee12345> about this`,
      `${commentAgentMentionToken('codex-acp')}, tighten this`,
      `hey ${commentAgentMentionToken('codex-acp')} can you shorten it`,
      `first line\n${commentAgentMentionToken('codex-acp')}: second line`,
      `${commentAgentMentionToken('codex-acp')} tighten this, ${commentAgentMentionToken('codex-acp')} thanks`,
    ];
    for (const body of asked) {
      const { thread, requestMessageId } = agentRequest(['codex-acp']);
      const request = {
        ...message(thread.id, requestMessageId, 'Shelby', body),
        resolvedMentions: [
          { userId: 'usr_danalee12345', name: 'Dana Lee', image: null, email: '' },
        ],
      };
      await startRequestedCommentAgents(
        { ...thread, messages: [thread.messages[0] as CommentMessage, request] },
        requestMessageId,
      );
    }
    await settled();

    expect(host.created.map((created) => created.prompt?.split('\n')[2])).toEqual([
      '> ask Dana Lee about this',
      '> tighten this',
      '> hey can you shorten it',
      '> first line',
      '> tighten this, thanks',
    ]);
    expect(host.created[3]?.prompt?.split('\n')[3]).toBe('> second line');
  });

  test('only what was said before the request is given as earlier in the thread', async () => {
    const { thread, requestMessageId } = agentRequest(['codex-acp']);
    const later = message(thread.id, `${thread.id}-message-3`, 'Dana', 'Any news?');

    await startRequestedCommentAgents(
      { ...thread, messages: [...thread.messages, later] },
      requestMessageId,
    );
    await settled();

    expect(host.created[0]?.prompt).toContain(
      'Earlier in the thread:\n\n> Dana: This is out of date.\n\n',
    );
    expect(host.created[0]?.prompt).not.toContain('Any news?');
  });

  test('a first comment that asks an agent has nothing earlier in the thread', async () => {
    const { thread, requestMessageId } = agentRequest(['codex-acp']);
    const [, request] = thread.messages;

    await startRequestedCommentAgents(
      { ...thread, messages: [request as CommentMessage] },
      requestMessageId,
    );
    await settled();

    expect(host.created[0]?.prompt).toContain('> tighten this');
    expect(host.created[0]?.prompt).not.toContain('Earlier in the thread');
  });

  test('a request is started once on this computer, however often its post is confirmed', async () => {
    const { thread, requestMessageId } = agentRequest(['codex-acp']);

    await Promise.all([
      startRequestedCommentAgents(thread, requestMessageId),
      startRequestedCommentAgents(thread, requestMessageId),
    ]);
    await startRequestedCommentAgents(thread, requestMessageId);
    await settled();

    expect(host.created).toHaveLength(1);
    expect(host.prompted).toEqual([]);
    expect(host.resumed).toEqual([]);
  });

  test('two comments asking the same agent close together each start, on their own threads', async () => {
    const first = agentRequest(['codex-acp']);
    const second = agentRequest(['codex-acp']);

    await Promise.all([
      startRequestedCommentAgents(first.thread, first.requestMessageId),
      startRequestedCommentAgents(second.thread, second.requestMessageId),
    ]);
    await settled();

    expect(host.created.map((created) => created.commentThreadId)).toEqual([
      first.thread.id,
      second.thread.id,
    ]);
  });

  test('asking the same agent again on a thread goes to the chat it already has there', async () => {
    const first = agentRequest(['codex-acp'], { threadId: 'thread-again' });
    const followUp = agentRequest(['codex-acp'], { threadId: 'thread-again' });
    const followUpId = 'thread-again-message-3';
    const followUpThread: CommentThread = {
      ...followUp.thread,
      messages: [
        ...first.thread.messages,
        message(
          'thread-again',
          followUpId,
          'Shelby',
          `${commentAgentMentionToken('codex-acp')} use annual pricing`,
        ),
      ],
    };

    const { promise, resolve: startFirstChat } = Promise.withResolvers<void>();
    host.createGate = promise;

    await startRequestedCommentAgents(first.thread, first.requestMessageId);
    await startRequestedCommentAgents(followUpThread, followUpId);
    await settled();
    startFirstChat();
    await settled();

    expect(host.created).toHaveLength(1);
    expect(host.prompted).toEqual([
      expect.objectContaining({
        threadId: host.chats[0]?.threadId,
        text: expect.stringContaining('use annual'),
      }),
    ]);
  });

  test('a later request resumes the thread’s archived chat, or starts a new one when it cannot resume', async () => {
    const resumable = agentRequest(['codex-acp']);
    const unresumable = agentRequest(['codex-acp']);
    const unsupported = agentRequest(['codex-acp']);
    host.chats = [
      chat('archived-chat', { archived: true, commentThreadId: resumable.thread.id }),
      chat('fixed-chat', {
        archived: true,
        resumable: false,
        commentThreadId: unresumable.thread.id,
      }),
      chat('other-agent-chat', {
        agent: { source: 'registry', id: 'claude-acp', name: 'Claude Agent' },
        commentThreadId: resumable.thread.id,
      }),
    ];

    await startRequestedCommentAgents(resumable.thread, resumable.requestMessageId);
    await startRequestedCommentAgents(unresumable.thread, unresumable.requestMessageId);
    await settled();
    host.chats.push(
      chat('unsupported-chat', { archived: true, commentThreadId: unsupported.thread.id }),
    );
    host.resumeFailure = 'resume-unsupported';
    await startRequestedCommentAgents(unsupported.thread, unsupported.requestMessageId);
    await settled();

    expect(host.resumed.map((resume) => resume.threadId)).toEqual(['archived-chat']);
    expect(host.resumed[0]?.text).toContain('tighten this');
    expect(host.prompted).toEqual([]);
    expect(host.created.map((created) => created.commentThreadId)).toEqual([
      unresumable.thread.id,
      unsupported.thread.id,
    ]);
    expect(await failedLaunches(resumable.thread.id)).toEqual([]);
  });

  test('a later request on a thread whose live chat has exited starts a new chat', async () => {
    const { thread, requestMessageId } = agentRequest(['codex-acp']);
    host.chats = [chat('exited-chat', { status: 'exited', commentThreadId: thread.id })];

    await startRequestedCommentAgents(thread, requestMessageId);
    await settled();

    expect(host.prompted).toEqual([]);
    expect(host.created.map((created) => created.commentThreadId)).toEqual([thread.id]);
  });

  test('at the chat limit the request stops and says too many agents are running', async () => {
    const { thread, requestMessageId } = agentRequest(['codex-acp']);
    host.createFailure = 'capacity';

    await startRequestedCommentAgents(thread, requestMessageId);
    await settled();

    expect(await failedLaunches(thread.id)).toEqual(['codex-acp']);
    expect(host.toasts).toEqual(['Too many agents running']);
  });

  test('at the chat limit, when the agent host does not list its chats, the request stops and says too many agents are running', async () => {
    const { thread, requestMessageId } = agentRequest(['codex-acp']);
    host.chats = [chat('finished-chat', { commentThreadId: 'thread-elsewhere' })];
    host.createFailure = 'capacity';
    host.listFailure = true;

    await startRequestedCommentAgents(thread, requestMessageId);
    await settled();

    expect(await failedLaunches(thread.id)).toEqual(['codex-acp']);
    expect(host.toasts).toEqual(['Too many agents running']);
    expect(host.archived).toEqual([]);
  });

  test('a request for an agent this computer has not set up stops without starting a chat', async () => {
    const { thread, requestMessageId } = agentRequest(['gemini-cli']);

    await startRequestedCommentAgents(thread, requestMessageId);
    await settled();

    expect(host.created).toEqual([]);
    expect(await failedLaunches(thread.id)).toEqual(['gemini-cli']);
    expect(host.toasts).toHaveLength(1);
  });

  test('a chat that cannot start for any other reason stops its request', async () => {
    const { thread, requestMessageId } = agentRequest(['codex-acp']);
    host.createFailure = 'spawn-failed';

    await startRequestedCommentAgents(thread, requestMessageId);
    await settled();

    expect(await failedLaunches(thread.id)).toEqual(['codex-acp']);
    expect(host.toasts).not.toContain('Too many agents running');
  });

  test('the agent is told when the passage is gone, absent or could not be read', async () => {
    const lost = agentRequest(['codex-acp']);
    const wholeDocument = agentRequest(['codex-acp'], { target: { kind: 'document' } });
    const unread = agentRequest(['codex-acp']);
    host.readThreads.set(lost.thread.id, {
      ...lost.thread,
      passage: { kind: 'lost', reason: null },
    });
    host.readThreads.set(wholeDocument.thread.id, wholeDocument.thread);

    for (const request of [lost, wholeDocument, unread])
      await startRequestedCommentAgents(request.thread, request.requestMessageId);
    await settled();

    expect(host.created.map((created) => created.attachments)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(host.created.map((created) => created.prompt)).toEqual([
      expect.stringContaining('no longer in the document'),
      expect.stringContaining('about the whole document'),
      expect.stringContaining('comments tool’s `get` action'),
    ]);
  });
});

describe('following up on a thread’s agent chat', () => {
  function withReply(
    thread: CommentThread,
    body: string,
    options: { readonly author?: string; readonly status?: CommentThread['status'] } = {},
  ): { thread: CommentThread; replyId: string } {
    const replyId = `${thread.id}-message-9`;
    return {
      replyId,
      thread: {
        ...thread,
        status: options.status ?? 'open',
        messages: [
          ...thread.messages,
          message(thread.id, replyId, options.author ?? 'Shelby', body),
        ],
      },
    };
  }

  async function askedOnce(agentIds: readonly string[]): Promise<CommentThread> {
    const { thread, requestMessageId } = agentRequest(agentIds);
    await startRequestedCommentAgents(thread, requestMessageId);
    await settled();
    return thread;
  }

  test('a plain reply from the person who asked goes to the latest agent chat on the thread', async () => {
    const first = await askedOnce(['claude-acp']);
    const laterId = `${first.id}-message-3`;
    const thread: CommentThread = {
      ...first,
      messages: [
        ...first.messages,
        message(first.id, laterId, 'Shelby', `${commentAgentMentionToken('codex-acp')} and?`),
      ],
    };
    await startRequestedCommentAgents(thread, laterId);
    await settled();
    const { thread: replied, replyId } = withReply(thread, 'Annual, please.');

    await startRequestedCommentAgents(replied, replyId);
    await settled();

    expect(host.created).toHaveLength(2);
    expect(host.prompted).toEqual([
      expect.objectContaining({
        threadId: host.chats.find((info) => info.agent.id === 'codex-acp')?.threadId,
        text: expect.stringContaining('Annual, please.'),
      }),
    ]);
  });

  test('a reply that names a person, comes from someone else, or lands on a resolved thread or one whose status this build does not know starts nothing', async () => {
    const thread = await askedOnce(['codex-acp']);
    const replies = [
      withReply(thread, 'ask <@usr_danalee12345> instead'),
      withReply(thread, 'Annual, please.', { author: 'Dana' }),
      withReply(thread, 'Annual, please.', { status: 'resolved' }),
      withReply(thread, 'Annual, please.', { status: 'archived' }),
    ];

    for (const reply of replies) await startRequestedCommentAgents(reply.thread, reply.replyId);
    await settled();

    expect(host.created).toHaveLength(1);
    expect(host.prompted).toEqual([]);
  });

  test('a plain reply on a thread with no agent chat on this computer starts nothing', async () => {
    const { thread } = agentRequest([]);
    const { thread: replied, replyId } = withReply(thread, 'Annual, please.');

    await startRequestedCommentAgents(replied, replyId);
    await settled();

    expect(host.created).toEqual([]);
    expect(host.prompted).toEqual([]);
  });
});
