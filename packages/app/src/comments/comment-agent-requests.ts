import {
  type AttachmentPart,
  type ThreadInfo,
  type ThreadTabState,
  threadTabState,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  type CommentMessage,
  type CommentOperation,
  type CommentThread,
  commentAuthorName,
  commentDisplayText,
  commentPath,
  parseCommentTokens,
} from '@inkeep/openknowledge-core/comments-api';
import { DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import {
  type CommentRequestMessage,
  type CommentRequestPassage,
  composeCommentRequestPrompt,
} from '@inkeep/openknowledge-core/handoff';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { t } from '@lingui/core/macro';
import { brainSkillTabParts, tabParts } from '@/editor/editor-tabs';
import { prepareChatLaunchOutsideComposer } from '@/lib/acp/chat-launch';
import { clickStamp } from '@/lib/acp/chat-open-timing';
import { commentPassageAttachment } from '@/lib/acp/passage-attachment';
import {
  type AgentThreadClient,
  getAgentThreadClient,
  ThreadCreateError,
  ThreadResumeError,
} from '@/lib/acp/thread-client';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { documentLinkForCloudBrain, loadCloudBrainDocumentLinkAddress } from '@/lib/document-link';
import { pageExtensionOf } from '@/lib/listed-entry';
import { type BrainApiReadBinding, takeBrainApiReadBinding } from '@/lib/public-api-client';
import { brainStorageScope } from '@/lib/storage-scope';
import { toast } from '@/lib/toast';
import {
  type CommentAgentChat,
  type CommentAgentLaunchRow,
  claimCommentAgentLaunch,
  failCommentAgentLaunch,
  listCommentAgentLaunches,
  recordCommentAgentChat,
  reopenCommentAgentLaunch,
} from './comment-agent-launches';
import { draftFromCommentMessage } from './comment-mention-draft';
import { findMentionableAgent, listMentionableAgents } from './use-mentionable-agents';
import { readCommentThread } from './v1-client';

type LaunchOutcome =
  | { readonly kind: 'started'; readonly chat: CommentAgentChat }
  | { readonly kind: 'capacity' }
  | { readonly kind: 'failed' };

interface RequestBrain {
  readonly client: AgentThreadClient;
  readonly scope: ScopedStorageScope | undefined;
  readonly whileShown: AbortSignal;
  readonly readBinding: BrainApiReadBinding;
  readonly cloudBrain: CloudBrainRef | null;
}

interface ChatMessage {
  readonly text: string;
  readonly attachments: readonly AttachmentPart[] | undefined;
}

const IDLE_CHAT_TABS: ReadonlySet<ThreadTabState> = new Set(['ready', 'stopped']);

const launchesByChat = new Map<string, Promise<void>>();

let makingRoom: Promise<boolean> = Promise.resolve(false);

function requestBrain(): RequestBrain {
  const readBinding = takeBrainApiReadBinding();
  return {
    client: getAgentThreadClient(),
    scope: brainStorageScope(),
    whileShown: getBrainScopeSignal(),
    readBinding,
    cloudBrain: readBinding.brain?.kind === 'cloud' ? readBinding.brain.brain : null,
  };
}

function noticeLaunchFailure(
  brain: RequestBrain,
  kind: 'agent-not-set-up' | 'capacity',
  notice: string,
): void {
  if (brain.whileShown.aborted)
    console.error('[comment-agents] launch failed', { kind, brainLeft: true });
  else toast.show({ title: notice, tone: 'error' });
}

function laneKey(threadId: string, agentId: string): string {
  return JSON.stringify([threadId, agentId]);
}

export function operationRequestsAgents(operation: CommentOperation): boolean {
  if (operation.kind === 'edit') return false;
  return mentionedAgents(operation.payload.body).length > 0;
}

export async function operationMayStartAgents(operation: CommentOperation): Promise<boolean> {
  if (operation.kind === 'edit') return false;
  if (operationRequestsAgents(operation)) return true;
  if (operation.kind !== 'reply') return false;
  const parts = parseCommentTokens(operation.payload.body);
  if (parts === null || parts.some((part) => part.kind === 'mention')) return false;
  const { threadId } = operation;
  return (await listCommentAgentLaunches()).some((row) => row.threadId === threadId);
}

function mentionedAgents(body: string): readonly string[] {
  const parts = parseCommentTokens(body) ?? [];
  return [...new Set(parts.flatMap((part) => (part.kind === 'agent' ? [part.agentId] : [])))];
}

async function followedUpAgent(
  thread: CommentThread,
  reply: CommentMessage,
  scope: ScopedStorageScope | undefined,
): Promise<string | null> {
  if (thread.status !== 'open' || thread.messages[0]?.id === reply.id) return null;
  if (parseCommentTokens(reply.body)?.some((part) => part.kind === 'mention') !== false)
    return null;
  const author = reply.createdBy?.id;
  if (author === undefined) return null;
  const position = new Map(
    thread.messages.flatMap((message, index) =>
      message.createdBy?.id === author && message.id !== reply.id
        ? [[message.id, index] as const]
        : [],
    ),
  );
  const at = (row: CommentAgentLaunchRow) => position.get(row.requestMessageId) ?? -1;
  const latest = (await listCommentAgentLaunches(scope))
    .filter((row) => row.threadId === thread.id && position.has(row.requestMessageId))
    .sort((a, b) => at(a) - at(b) || a.claimedAt - b.claimedAt)
    .at(-1);
  return latest?.agentId ?? null;
}

export async function startRequestedCommentAgents(
  thread: CommentThread,
  requestMessageId: string,
): Promise<void> {
  const brain = requestBrain();
  const request = thread.messages.find((message) => message.id === requestMessageId);
  if (request === undefined) return;
  const mentioned = mentionedAgents(request.body);
  const followedUp =
    mentioned.length > 0 ? null : await followedUpAgent(thread, request, brain.scope);
  const agents = followedUp === null ? mentioned : [followedUp];
  for (const agentId of agents) {
    const launch = { threadId: thread.id, requestMessageId: request.id, agentId };
    if (await claimCommentAgentLaunch(launch, Date.now(), brain.scope))
      enqueueLaunch(thread, request, agentId, brain);
  }
}

export async function retryCommentAgentRequest(
  thread: CommentThread,
  requestMessageId: string,
  agentId: string,
): Promise<void> {
  const brain = requestBrain();
  const request = thread.messages.find((message) => message.id === requestMessageId);
  if (request === undefined) return;
  await reopenCommentAgentLaunch(
    { threadId: thread.id, requestMessageId, agentId },
    Date.now(),
    brain.scope,
  );
  enqueueLaunch(thread, request, agentId, brain);
}

function enqueueLaunch(
  thread: CommentThread,
  request: CommentMessage,
  agentId: string,
  brain: RequestBrain,
): void {
  const key = laneKey(thread.id, agentId);
  const requestedAt = clickStamp();
  const run = () => launchAgent(thread, request, agentId, brain, requestedAt);
  const launch = (launchesByChat.get(key) ?? Promise.resolve()).then(run, run);
  launchesByChat.set(key, launch);
  void launch.finally(() => {
    if (launchesByChat.get(key) === launch) launchesByChat.delete(key);
  });
}

async function launchAgent(
  thread: CommentThread,
  request: CommentMessage,
  agentId: string,
  brain: RequestBrain,
  requestedAt: number,
): Promise<void> {
  const launch = { threadId: thread.id, requestMessageId: request.id, agentId };
  if (findMentionableAgent(agentId) === null) {
    noticeLaunchFailure(
      brain,
      'agent-not-set-up',
      t`The agent this comment asks for isn’t set up on this computer.`,
    );
    await failCommentAgentLaunch(launch, brain.scope);
    return;
  }
  const documentPath = commentPath(thread) ?? thread.documentId;
  const agent = { source: 'registry', id: agentId } as const;
  const earlyAgent: { release: (() => void) | null } = { release: null };
  void brain.client.listThreads().then(
    (listed) => {
      const chat = commentChatOf(listed, thread.id, agentId);
      if (chat === undefined || opensNewChat(chat))
        earlyAgent.release = prepareChatLaunchOutsideComposer(agent, brain.client);
    },
    () => {},
  );
  const passage = await readPassage(thread.id, documentPath, brain.readBinding);
  const position = thread.messages.findIndex((message) => message.id === request.id);
  const message: ChatMessage = {
    text: composeCommentRequestPrompt({
      threadId: thread.id,
      docTitle: (
        brainSkillTabParts(documentPath) ?? tabParts(documentPath, pageExtensionOf(documentPath))
      ).baseName,
      docLink:
        brain.cloudBrain === null
          ? null
          : thread.path === null
            ? null
            : documentLinkForCloudBrain(
                DocumentPathSchema.parse(thread.path),
                null,
                brain.cloudBrain,
                await loadCloudBrainDocumentLinkAddress(brain.cloudBrain),
              ),
      request: {
        author: commentAuthorName(request),
        body: requestWithoutAgent(request, agentId),
      },
      earlier: thread.messages.slice(0, Math.max(position, 0)).map(promptMessage),
      passage: passage.prompt,
    }),
    attachments: passage.attachment === null ? undefined : [passage.attachment],
  };
  const chatRequest = { commentThreadId: thread.id, agentId, documentPath, message, requestedAt };
  let outcome = await deliver(brain.client, chatRequest);
  if (outcome.kind === 'capacity' && (await makeRoomForCommentChat(brain.client)))
    outcome = await deliver(brain.client, chatRequest);
  earlyAgent.release?.();
  if (outcome.kind === 'started') {
    await recordCommentAgentChat(launch, outcome.chat, Date.now(), brain.scope);
    return;
  }
  if (outcome.kind === 'capacity')
    noticeLaunchFailure(brain, 'capacity', t`Too many agents running`);
  await failCommentAgentLaunch(launch, brain.scope);
}

function requestWithoutAgent(request: CommentMessage, agentId: string): string {
  const draft = draftFromCommentMessage(request, listMentionableAgents());
  const kept: string[] = [];
  let from = 0;
  for (const mention of draft.mentions) {
    if (!('kind' in mention) || mention.kind !== 'agent' || mention.agentId !== agentId) continue;
    kept.push(draft.body.slice(from, mention.start));
    from = mention.end;
  }
  kept.push(draft.body.slice(from));
  return kept.reduce(joinAroundMention).trim();
}

function joinAroundMention(before: string, after: string): string {
  const left = before.replace(/[ \t]+$/, '');
  const atLineStart = left === '' || left.endsWith('\n');
  const right = (atLineStart ? after.replace(/^[ \t]*[,:]/, '') : after).replace(/^[ \t]+/, '');
  return atLineStart || right === '' || /^[\n.,!?;:]/.test(right)
    ? left + right
    : `${left} ${right}`;
}

function promptMessage(message: CommentMessage): CommentRequestMessage {
  return {
    author: commentAuthorName(message),
    body: commentDisplayText(message),
  };
}

async function readPassage(
  threadId: string,
  documentPath: string,
  readBinding: BrainApiReadBinding,
): Promise<{ prompt: CommentRequestPassage; attachment: AttachmentPart | null }> {
  const result = await readCommentThread(threadId, readBinding);
  if (!result.ok) return { prompt: { kind: 'unread' }, attachment: null };
  const { target, passage } = result.value;
  if (target.kind !== 'text') return { prompt: { kind: 'none' }, attachment: null };
  if (passage === null || passage.kind === 'unknown')
    return { prompt: { kind: 'unread' }, attachment: null };
  if (passage.kind === 'lost') return { prompt: { kind: 'lost' }, attachment: null };
  return {
    prompt: { kind: 'current', text: passage.text },
    attachment: commentPassageAttachment(documentPath, passage.text),
  };
}

function makeRoomForCommentChat(client: AgentThreadClient): Promise<boolean> {
  const archive = () => archiveIdlestCommentChat(client);
  const attempt = makingRoom.then(archive, archive);
  makingRoom = attempt;
  return attempt;
}

async function archiveIdlestCommentChat(client: AgentThreadClient): Promise<boolean> {
  try {
    const idlest = (await client.refreshThreads())
      .filter(
        (info) => info.commentThreadId !== undefined && IDLE_CHAT_TABS.has(threadTabState(info)),
      )
      .reduce<ThreadInfo | null>(
        (oldest, info) =>
          oldest === null || info.lastActivityAt < oldest.lastActivityAt ? info : oldest,
        null,
      );
    if (idlest === null) return false;
    await client.archiveThread(idlest.threadId);
    return true;
  } catch {
    return false;
  }
}

async function deliver(
  client: AgentThreadClient,
  {
    commentThreadId,
    agentId,
    documentPath,
    message,
    requestedAt,
  }: {
    readonly commentThreadId: string;
    readonly agentId: string;
    readonly documentPath: string;
    readonly message: ChatMessage;
    readonly requestedAt: number;
  },
): Promise<LaunchOutcome> {
  try {
    const listed = await client.refreshThreads().catch(() => client.listThreads());
    const chat = commentChatOf(listed, commentThreadId, agentId);
    const continued = chat === undefined ? null : await continueChat(client, chat, message);
    if (continued === 'not-sent') return { kind: 'failed' };
    if (continued !== null) return { kind: 'started', chat: continued };
    const created = await client.createThread(
      {
        agent: { source: 'registry', id: agentId },
        prompt: message.text,
        ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
        documentPath,
        commentThreadId,
      },
      undefined,
      { entryPoint: 'comment', clickedAt: requestedAt },
    );
    return { kind: 'started', chat: { chatId: created.threadId, sinceSeq: -1 } };
  } catch (error) {
    return (error instanceof ThreadCreateError || error instanceof ThreadResumeError) &&
      error.code === 'capacity'
      ? { kind: 'capacity' }
      : { kind: 'failed' };
  }
}

function commentChatOf(
  chats: readonly ThreadInfo[],
  commentThreadId: string,
  agentId: string,
): ThreadInfo | undefined {
  return chats
    .filter(
      (info) =>
        info.commentThreadId === commentThreadId &&
        info.agent.source === 'registry' &&
        info.agent.id === agentId,
    )
    .at(-1);
}

function opensNewChat(chat: ThreadInfo): boolean {
  return chat.archived === true ? chat.resumable === false : threadTabState(chat) === 'stopped';
}

async function continueChat(
  client: AgentThreadClient,
  chat: ThreadInfo,
  message: ChatMessage,
): Promise<CommentAgentChat | 'not-sent' | null> {
  if (opensNewChat(chat)) return null;
  if (chat.archived !== true) {
    const sinceSeq = Math.max(chat.lastSeq, client.getThread(chat.threadId)?.lastSeq ?? -1);
    const receipt = await client.promptAndConfirm(chat.threadId, message.text, message.attachments);
    if (receipt.kind === 'not-sent') return 'not-sent';
    return receipt.kind === 'refused' ? null : { chatId: chat.threadId, sinceSeq };
  }
  try {
    await client.resumeThread(chat.threadId, message.text, message.attachments);
    return { chatId: chat.threadId, sinceSeq: chat.lastSeq };
  } catch (error) {
    if (error instanceof ThreadResumeError && error.code === 'resume-unsupported') return null;
    throw error;
  }
}
