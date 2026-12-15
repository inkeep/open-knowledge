import {
  FIRST_MESSAGE_UNSEEN,
  firstMessageSettledBy,
  nextFirstMessageState,
  type ThreadEvent,
  type ThreadInfo,
  type ThreadTabState,
  threadTabState,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { isMissingLogEntry, type ThreadState } from '@/lib/acp/thread-client';
import type { CommentAgentLaunchRow } from './comment-agent-launches';

export const LAUNCH_GRACE_MS = 5 * 60 * 1000;

export type CommentAgentRunState = Exclude<ThreadTabState, 'closed'>;

export interface LocalCommentAgentRequest {
  readonly key: string;
  readonly threadId: string;
  readonly requestMessageId: string;
  readonly agentId: string;
  readonly claimedAt: number;
  readonly state: CommentAgentRunState;
  readonly chatId: string | null;
}

export interface CommentAgentChatView {
  readonly rosterLoaded: boolean;
  readonly chat: (chatId: string) => ThreadState | null;
}

type StopReason = Extract<ThreadEvent, { kind: 'turn_ended' }>['stopReason'];

type DeliveredChat = NonNullable<CommentAgentLaunchRow['chat']>;

type DeliveredRow = CommentAgentLaunchRow & { readonly chat: DeliveredChat };

interface Turn {
  readonly askedSeq: number;
  ending: StopReason | null;
}

function turnsSince(chat: ThreadState, sinceSeq: number): readonly Turn[] {
  const firstSeq = chat.lastSeq - chat.events.length + 1;
  const turns: Turn[] = [];
  let seen = false;
  let first = FIRST_MESSAGE_UNSEEN;
  chat.events.forEach((event, index) => {
    const seq = firstSeq + index;
    if (seq <= sinceSeq) return;
    if (isMissingLogEntry(event)) {
      if (!seen && turns.length === 0) turns.push({ askedSeq: seq, ending: null });
      return;
    }
    seen = true;
    const before = first;
    first = nextFirstMessageState(before, event, seq);
    const settled = firstMessageSettledBy(before, first);
    if (settled?.fate === 'unsent') {
      const index = turns.findIndex((turn) => turn.askedSeq === settled.seq);
      if (index !== -1) turns.splice(index, 1);
    }
    if (event.kind === 'user_message') turns.push({ askedSeq: seq, ending: null });
    else if (event.kind === 'turn_ended') {
      const current = turns.at(-1);
      if (current !== undefined) current.ending = event.stopReason;
    }
  });
  return turns;
}

function endedState(ending: StopReason | null): CommentAgentRunState {
  return ending === 'cancelled' ? 'stopped' : 'ready';
}

function tabRunState(info: ThreadInfo): CommentAgentRunState {
  const tab = threadTabState({ status: info.status });
  return tab === 'closed' ? 'stopped' : tab;
}

function latestRequestState(
  chat: ThreadState,
  delivered: DeliveredChat,
  now: number,
): CommentAgentRunState {
  const tab = tabRunState(chat.info);
  if (tab !== 'ready') return tab;
  const turns = turnsSince(chat, delivered.sinceSeq);
  if (turns.length === 0)
    return now - delivered.deliveredAt >= LAUNCH_GRACE_MS && (chat.info.queue ?? []).length === 0
      ? 'stopped'
      : 'working';
  const ending = turns.at(-1)?.ending ?? null;
  return ending === null ? 'working' : endedState(ending);
}

function handedOverState(
  chat: ThreadState,
  delivered: DeliveredChat,
  next: DeliveredChat,
  now: number,
): CommentAgentRunState {
  const turns = turnsSince(chat, delivered.sinceSeq);
  const handover = turns.findIndex((turn) => turn.askedSeq > next.sinceSeq);
  if (handover === -1) return latestRequestState(chat, delivered, now);
  const ownTurn = turns[handover - 1];
  return ownTurn === undefined ? 'stopped' : endedState(ownTurn.ending);
}

function caughtUp(chat: ThreadState): boolean {
  return chat.lastSeq >= chat.replayThroughSeq;
}

function request(
  row: CommentAgentLaunchRow,
  state: CommentAgentRunState,
  chatId: string | null,
): LocalCommentAgentRequest {
  return {
    key: row.key,
    threadId: row.threadId,
    requestMessageId: row.requestMessageId,
    agentId: row.agentId,
    claimedAt: row.claimedAt,
    state,
    chatId,
  };
}

function chatRequests(
  chat: ThreadState | null,
  ordered: readonly DeliveredRow[],
  now: number,
): readonly LocalCommentAgentRequest[] {
  return ordered.map((row, index) => {
    if (chat === null)
      return now - row.chat.deliveredAt < LAUNCH_GRACE_MS
        ? request(row, 'working', null)
        : request(row, 'stopped', null);
    const { chatId } = row.chat;
    if (chat.info.archived === true || !caughtUp(chat))
      return request(row, tabRunState(chat.info), chatId);
    const next = ordered[index + 1];
    const state =
      next === undefined
        ? latestRequestState(chat, row.chat, now)
        : handedOverState(chat, row.chat, next.chat, now);
    return request(row, state, chatId);
  });
}

export function localCommentAgentRequests(
  rows: readonly CommentAgentLaunchRow[],
  view: CommentAgentChatView,
  now: number,
): readonly LocalCommentAgentRequest[] {
  const requests: LocalCommentAgentRequest[] = [];
  const byChat = new Map<string, DeliveredRow[]>();
  for (const row of rows) {
    const { chat } = row;
    if (row.failed === true) requests.push(request(row, 'stopped', null));
    else if (chat === undefined)
      requests.push(
        request(row, now - row.claimedAt < LAUNCH_GRACE_MS ? 'working' : 'stopped', null),
      );
    else byChat.set(chat.chatId, [...(byChat.get(chat.chatId) ?? []), { ...row, chat }]);
  }
  if (view.rosterLoaded) {
    for (const [chatId, sharing] of byChat) {
      const ordered = [...sharing].sort((a, b) => a.claimedAt - b.claimedAt);
      requests.push(...chatRequests(view.chat(chatId), ordered, now));
    }
  }
  return requests.sort((a, b) => a.claimedAt - b.claimedAt);
}
