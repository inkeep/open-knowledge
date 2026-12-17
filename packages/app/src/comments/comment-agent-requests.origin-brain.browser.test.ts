import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  type CommentMessage,
  type CommentThread,
  type CommentThreadPassage,
  commentAgentMentionToken,
} from '@inkeep/openknowledge-core/comments-api';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, setBrainDataPath, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { subscribeCommentAgentLaunches } from './comment-agent-launches';

const { startRequestedCommentAgents } = await import('./comment-agent-requests');

const SERVER = 'https://cloud.example';
const ACCOUNT = 'comment-author';
const BRAIN_A = {
  projectId: '11111111-1111-4111-8111-111111111111',
  workspaceId: 'workspace-a',
  workspaceAlias: 'acme',
  alias: 'docs',
  name: 'Docs',
};
const BRAIN_B = {
  projectId: '22222222-2222-4222-8222-222222222222',
  workspaceId: 'workspace-b',
  workspaceAlias: 'globex',
  alias: 'secret-plans',
  name: 'Secret plans',
};
const A_PASSAGE = 'Ten dollars a month';
const A_CURRENT_PASSAGE: CommentThreadPassage = { kind: 'current', text: A_PASSAGE };
const A_LINK = 'https://cloud.example/acme/docs/~/pricing/plans';
const B_LINK = 'https://cloud.example/globex/secret-plans/~/pricing/plans';
const UNREAD_PASSAGE_LINE = 'Read the passage the thread is about';

type Brain = typeof BRAIN_A;

interface ThreadRead {
  readonly brainId: string;
  readonly threadId: string;
  readonly path: string;
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function message(threadId: string, n: number, author: string, body: string): CommentMessage {
  return {
    brainId: FIXTURE_BRAIN_ID,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    id: `${threadId}-message-${n}`,
    threadId,
    createdBy: { id: `principal-${author}`, name: author, image: null, email: '' },
    actor: null,
    resolvedDocuments: [],
    resolvedMentions: [],
    body,
    createdAt: new Date(n).toISOString(),
    updatedAt: null,
  };
}

function threadWith(threadId: string, messages: readonly CommentMessage[]): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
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
    messages: [...messages],
  };
}

function cloudStandIn({
  threadGate = null,
  passage = A_CURRENT_PASSAGE,
}: {
  readonly threadGate?: { promise: Promise<void> } | null;
  readonly passage?: CommentThreadPassage | null;
} = {}) {
  const server = issued(parseCloudServer(SERVER));
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: { config: {} } });
  const endpoint: LocalEndpointStandIn = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: server,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  const brains = [BRAIN_A, BRAIN_B];
  endpoint.answerCloud('brains.get', (request) => {
    const id = new URL(request.url).pathname.split('/')[3];
    const brain = brains.find((candidate) => candidate.projectId === id);
    if (brain === undefined) return publicApiError(404, 'NOT_FOUND', 'Brain not found');
    return Response.json({
      kind: 'cloud',
      projectId: brain.projectId,
      workspaceId: brain.workspaceId,
      alias: brain.alias,
    });
  });
  endpoint.answerCloud('workspaces.list', () =>
    Response.json({
      items: brains.map((brain) => ({
        kind: 'team',
        name: brain.workspaceAlias,
        id: brain.workspaceId,
        alias: brain.workspaceAlias,
      })),
      nextCursor: null,
    }),
  );
  const threadReads: ThreadRead[] = [];
  endpoint.answerCloud('brains.comments.get', async (request) => {
    const parts = new URL(request.url).pathname.split('/');
    const read = {
      brainId: parts[3] ?? '',
      threadId: decodeURIComponent(parts[5] ?? ''),
      path: new URL(request.url).pathname,
    };
    threadReads.push(read);
    if (threadGate !== null) await threadGate.promise;
    if (read.brainId !== BRAIN_A.projectId)
      return publicApiError(404, 'NOT_FOUND', 'Comment thread not found');
    const thread = threadWith(read.threadId, [
      message(read.threadId, 1, 'Dana', 'use annual pricing'),
    ]);
    return Response.json(passage === null ? thread : { ...thread, passage });
  });
  return { server, endpoint, threadReads };
}

function show(server: NonNullable<ReturnType<typeof parseCloudServer>>, brain: Brain) {
  switchBrainScope({ brainPath: `/${brain.workspaceAlias}/${brain.alias}` });
  setBrainDataPath(brain.projectId);
  setBrowserBrainId(brain.projectId);
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: ACCOUNT },
      workspaceId: brain.workspaceId,
      brainId: issued(parseCloudBrainId(brain.projectId)),
    },
    name: brain.name,
  });
}

function chatInfo(threadId: string, commentThreadId: string): ThreadInfo {
  return {
    threadId,
    agent: { source: 'registry', id: 'codex-acp', name: 'Codex' },
    title: 'Codex',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    commentThreadId,
  };
}

function spyClient(label: string) {
  const client = getAgentThreadClient();
  const prompts: { via: string; text: string }[] = [];
  vi.spyOn(client, 'listThreads').mockResolvedValue([]);
  const refreshThreads = vi.spyOn(client, 'refreshThreads').mockResolvedValue([]);
  vi.spyOn(client, 'createThread').mockImplementation(async (params) => {
    prompts.push({ via: 'createThread', text: params.prompt ?? '' });
    return chatInfo(`${label}-chat-${prompts.length}`, params.commentThreadId ?? '');
  });
  vi.spyOn(client, 'promptAndConfirm').mockImplementation(async (_threadId, text) => {
    prompts.push({ via: 'promptAndConfirm', text });
    return { kind: 'accepted' };
  });
  return { client, prompts, refreshThreads };
}

function observeLaunchWrites() {
  const completed = vi.fn();
  onTestFinished(subscribeCommentAgentLaunches(completed));
  return completed;
}

function promptFacts(text: string | undefined) {
  return {
    linkA: text?.includes(A_LINK) ?? false,
    linkB: text?.includes(B_LINK) ?? false,
    passageQuoted: text?.includes(`> ${A_PASSAGE}`) ?? false,
    unreadPassageLine: text?.includes(UNREAD_PASSAGE_LINE) ?? false,
    mentionsBrainB:
      (text?.includes(BRAIN_B.alias) ?? false) || (text?.includes(BRAIN_B.workspaceAlias) ?? false),
  };
}

const CORRECT = {
  linkA: true,
  linkB: false,
  passageQuoted: true,
  unreadPassageLine: false,
  mentionsBrainB: false,
};

afterEach(() => {
  vi.restoreAllMocks();
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
  queryClient.clear();
  resetPageAccountForTests();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

test('a request whose window stays on its brain links that brain and quotes the passage', async () => {
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  bindPageAccount(ACCOUNT);
  const { server } = cloudStandIn();
  show(server, BRAIN_A);
  const a = spyClient('a');
  const threadId = `thread-${crypto.randomUUID()}`;
  const thread = threadWith(threadId, [
    message(threadId, 1, 'Dana', `${commentAgentMentionToken('codex-acp')} use annual pricing`),
  ]);
  const launchWrites = observeLaunchWrites();
  await startRequestedCommentAgents(thread, `${threadId}-message-1`);
  await vi.waitFor(() => expect(launchWrites).toHaveBeenCalledTimes(2));
  expect(a.prompts).toHaveLength(1);
  expect(promptFacts(a.prompts[0]?.text)).toEqual(CORRECT);
});

test('a request on a passage whose document could not be read tells the agent to read the passage itself', async () => {
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  bindPageAccount(ACCOUNT);
  const { server, threadReads } = cloudStandIn({ passage: null });
  show(server, BRAIN_A);
  const a = spyClient('a');
  const threadId = `thread-${crypto.randomUUID()}`;
  const thread = threadWith(threadId, [
    message(threadId, 1, 'Dana', `${commentAgentMentionToken('codex-acp')} use annual pricing`),
  ]);
  const launchWrites = observeLaunchWrites();
  await startRequestedCommentAgents(thread, `${threadId}-message-1`);
  await vi.waitFor(() => expect(launchWrites).toHaveBeenCalledTimes(2));
  expect(threadReads.map((read) => [read.brainId, read.threadId])).toEqual([
    [BRAIN_A.projectId, threadId],
  ]);
  expect(a.prompts).toHaveLength(1);
  expect(promptFacts(a.prompts[0]?.text)).toEqual({
    ...CORRECT,
    passageQuoted: false,
    unreadPassageLine: true,
  });
});

test('a request keeps its origin brain’s link and passage when the window changes brains during its passage read', async () => {
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  bindPageAccount(ACCOUNT);
  const gate = Promise.withResolvers<void>();
  onTestFinished(() => gate.resolve());
  const { server, threadReads } = cloudStandIn({ threadGate: gate });
  show(server, BRAIN_A);
  const a = spyClient('a');
  const threadId = `thread-${crypto.randomUUID()}`;
  const thread = threadWith(threadId, [
    message(threadId, 1, 'Dana', `${commentAgentMentionToken('codex-acp')} use annual pricing`),
  ]);
  const launchWrites = observeLaunchWrites();
  await startRequestedCommentAgents(thread, `${threadId}-message-1`);
  await vi.waitFor(() => expect(threadReads).toHaveLength(1));
  show(server, BRAIN_B);
  const b = spyClient('b');
  gate.resolve();
  await vi.waitFor(() => expect(launchWrites).toHaveBeenCalledTimes(2));
  expect(b.client).not.toBe(a.client);
  expect(b.prompts).toHaveLength(0);
  expect(a.prompts).toHaveLength(1);
  expect(promptFacts(a.prompts[0]?.text)).toEqual(CORRECT);
});

test('a request queued behind another for the same thread and agent keeps its origin brain’s link and passage when the window changes brains', async () => {
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  bindPageAccount(ACCOUNT);
  const { server } = cloudStandIn();
  show(server, BRAIN_A);
  const a = spyClient('a');
  const firstListing = Promise.withResolvers<ThreadInfo[]>();
  onTestFinished(() => firstListing.resolve([]));
  a.refreshThreads.mockReturnValueOnce(firstListing.promise);
  const threadId = `thread-${crypto.randomUUID()}`;
  const first = message(
    threadId,
    1,
    'Dana',
    `${commentAgentMentionToken('codex-acp')} use annual pricing`,
  );
  const launchWrites = observeLaunchWrites();
  await startRequestedCommentAgents(threadWith(threadId, [first]), first.id);
  await vi.waitFor(() => expect(a.refreshThreads).toHaveBeenCalledTimes(1));
  const second = message(
    threadId,
    2,
    'Dana',
    `${commentAgentMentionToken('codex-acp')} and the footnote too`,
  );
  await startRequestedCommentAgents(threadWith(threadId, [first, second]), second.id);
  show(server, BRAIN_B);
  const b = spyClient('b');
  firstListing.resolve([]);
  await vi.waitFor(() => expect(launchWrites).toHaveBeenCalledTimes(4));
  expect(b.client).not.toBe(a.client);
  expect(b.prompts).toHaveLength(0);
  expect(a.prompts).toHaveLength(2);
  expect(promptFacts(a.prompts[0]?.text)).toEqual(CORRECT);
  expect(promptFacts(a.prompts[1]?.text)).toEqual(CORRECT);
});
