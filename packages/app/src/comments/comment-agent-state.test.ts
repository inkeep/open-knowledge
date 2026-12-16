import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, test } from 'vitest';
import type { ThreadState } from '@/lib/acp/thread-client';
import type { CommentAgentLaunchRow } from './comment-agent-launches';
import { LAUNCH_GRACE_MS, localCommentAgentRequests } from './comment-agent-state';

const NOW = 1_000_000;

function row(
  requestMessageId: string,
  extra: Partial<CommentAgentLaunchRow> = {},
): CommentAgentLaunchRow {
  return {
    key: JSON.stringify([requestMessageId, 'codex-acp']),
    threadId: 'thread-1',
    requestMessageId,
    agentId: 'codex-acp',
    claimedAt: NOW - 1000,
    ...extra,
  };
}

function chat(events: readonly ThreadEvent[], info: Partial<ThreadInfo> = {}): ThreadState {
  const lastSeq = events.length - 1;
  return {
    info: {
      threadId: 'chat-1',
      agent: { source: 'registry', id: 'codex-acp', name: 'Codex' },
      title: 'Codex',
      status: 'ready',
      createdAt: 1,
      lastActivityAt: 1,
      lastSeq,
      ...info,
    },
    events,
    lastSeq,
    replayThroughSeq: lastSeq,
  };
}

const asked: ThreadEvent = { kind: 'user_message', content: 'asked', ts: 1 };
const ended: ThreadEvent = { kind: 'turn_ended', stopReason: 'end_turn', ts: 2 };
const cancelled: ThreadEvent = { kind: 'turn_ended', stopReason: 'cancelled', ts: 2 };

function states(
  rows: readonly CommentAgentLaunchRow[],
  state: ThreadState | null,
  rosterLoaded = true,
): Record<string, string> {
  return Object.fromEntries(
    localCommentAgentRequests(rows, { rosterLoaded, chat: () => state }, NOW).map((request) => [
      request.requestMessageId,
      request.state,
    ]),
  );
}

describe('a comment agent request’s state on this computer', () => {
  const delivered = { chatId: 'chat-1', sinceSeq: -1, deliveredAt: NOW - 1000 };

  test('an earlier request on a shared chat keeps the end of its own turn', () => {
    const rows = [
      row('first', { claimedAt: 1, chat: delivered }),
      row('second', { claimedAt: 2, chat: { ...delivered, sinceSeq: 1 } }),
    ];

    expect(states(rows, chat([asked, cancelled, asked]))).toEqual({
      first: 'stopped',
      second: 'working',
    });
    expect(states(rows, chat([asked, ended, asked, ended]))).toEqual({
      first: 'ready',
      second: 'ready',
    });
  });

  test.each(['refusal', 'max_tokens', 'max_turn_requests'] as const)(
    'a turn that ends with %s, short of finishing, reads as stopped',
    (stopReason) => {
      const rows = [row('first', { claimedAt: 1, chat: delivered })];
      const unfinished: ThreadEvent = { kind: 'turn_ended', stopReason, ts: 2 };

      expect(states(rows, chat([asked, unfinished]))).toEqual({ first: 'stopped' });
    },
  );

  test('an earlier request whose turn never recorded an end reads as stopped once a later request is asked', () => {
    const rows = [
      row('first', { claimedAt: 1, chat: delivered }),
      row('second', { claimedAt: 2, chat: { ...delivered, sinceSeq: 0 } }),
    ];

    expect(states(rows, chat([asked, asked]))).toEqual({ first: 'stopped', second: 'working' });
  });

  test('a first message the host dropped at a failed start counts as no turn, also after a retry made the chat ready', () => {
    const shownBeforeReady: ThreadEvent = { ...asked, beforeReady: true };
    const failed: ThreadEvent = { kind: 'status', status: 'error', ts: 2 };
    const ready: ThreadEvent = { kind: 'status', status: 'ready', ts: 3 };
    const started: ThreadEvent = { kind: 'turn_started', ts: 3 };
    const late = { ...delivered, deliveredAt: NOW - LAUNCH_GRACE_MS };

    expect(
      states([row('dropped', { chat: late })], chat([shownBeforeReady, failed, ready])),
    ).toEqual({ dropped: 'stopped' });
    expect(states([row('starting', { chat: late })], chat([shownBeforeReady]))).toEqual({
      starting: 'working',
    });
    expect(
      states([row('sent', { chat: late })], chat([shownBeforeReady, ready, started, ended])),
    ).toEqual({ sent: 'ready' });
  });

  test('a request still waiting to start reads as working, then stopped once the grace runs out', () => {
    expect(states([row('fresh')], null)).toEqual({ fresh: 'working' });
    expect(states([row('late', { claimedAt: NOW - LAUNCH_GRACE_MS })], null)).toEqual({
      late: 'stopped',
    });
    expect(states([row('failed', { failed: true })], null)).toEqual({ failed: 'stopped' });
  });

  test('a chat that never received the request reads as stopped after the grace', () => {
    const late = { ...delivered, deliveredAt: NOW - LAUNCH_GRACE_MS };
    expect(states([row('lost', { chat: late })], chat([]))).toEqual({ lost: 'stopped' });
  });

  test('an archived chat reads as its last status, and nothing shows before the chat list loads', () => {
    expect(
      states([row('archived', { chat: delivered })], chat([asked, ended], { archived: true })),
    ).toEqual({ archived: 'ready' });
    expect(states([row('unknown', { chat: delivered })], chat([asked]), false)).toEqual({});
  });
});
