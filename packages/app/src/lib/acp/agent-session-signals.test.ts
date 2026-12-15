import {
  ACP_PERMISSION_TIMEOUT_MS,
  type ThreadEvent,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, test } from 'vitest';
import {
  type AgentSessionBannerChange,
  AgentSessionSignalTracker,
  agentSessionStoppedWaiting,
} from './agent-session-signals';

const ASKED_AT = 1_000_000;

function olderLog(resolvedAfterMs: number): ThreadEvent[] {
  return [
    { kind: 'user_message', content: 'write the file', ts: ASKED_AT - 10 },
    { kind: 'turn_started', ts: ASKED_AT - 5 },
    {
      kind: 'permission_request',
      requestId: 'r1',
      toolCall: { toolCallId: 'w1', title: 'Write asked.txt', kind: 'edit' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      ts: ASKED_AT,
    },
    {
      kind: 'permission_resolved',
      requestId: 'r1',
      optionId: null,
      auto: true,
      ts: ASKED_AT + resolvedAfterMs,
    },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: ASKED_AT + resolvedAfterMs + 5 },
  ];
}

function replay(events: readonly ThreadEvent[]): {
  banners: AgentSessionBannerChange[];
  stoppedWaiting: boolean;
} {
  const banners: AgentSessionBannerChange[] = [];
  const signals = new AgentSessionSignalTracker().sync(events, (_index, change) =>
    banners.push(change),
  );
  return { banners, stoppedWaiting: agentSessionStoppedWaiting(signals) };
}

describe('sessions recorded before resolutions carried a reason', () => {
  test('a request that waited the full timeout counts as expired', () => {
    expect(replay(olderLog(ACP_PERMISSION_TIMEOUT_MS))).toEqual({
      banners: [
        { kind: 'raise', state: 'needs-input' },
        { kind: 'raise', state: 'stopped-waiting' },
        { kind: 'raise', state: 'stopped-unanswered' },
      ],
      stoppedWaiting: true,
    });
  });

  test('a request dismissed early, as a cancel or close did, is not an expiry', () => {
    expect(replay(olderLog(30_000))).toEqual({
      banners: [
        { kind: 'raise', state: 'needs-input' },
        { kind: 'withdraw' },
        { kind: 'raise', state: 'finished' },
      ],
      stoppedWaiting: false,
    });
  });
});

describe('a session whose log the window replaced', () => {
  test('after the log is cleared and replayed, the signals follow the new log', () => {
    const tracker = new AgentSessionSignalTracker();
    expect(agentSessionStoppedWaiting(tracker.sync(olderLog(ACP_PERMISSION_TIMEOUT_MS)))).toBe(
      true,
    );
    expect(agentSessionStoppedWaiting(tracker.sync([]))).toBe(false);
    expect(agentSessionStoppedWaiting(tracker.sync(olderLog(30_000)))).toBe(false);
  });

  test('a log swapped for another of the same length is read from its start', () => {
    const tracker = new AgentSessionSignalTracker();
    expect(agentSessionStoppedWaiting(tracker.sync(olderLog(ACP_PERMISSION_TIMEOUT_MS)))).toBe(
      true,
    );
    expect(agentSessionStoppedWaiting(tracker.sync(olderLog(30_000)))).toBe(false);
  });

  test('events appended to the same log are read once', () => {
    const tracker = new AgentSessionSignalTracker();
    const log = olderLog(ACP_PERMISSION_TIMEOUT_MS);
    const banners: AgentSessionBannerChange[] = [];
    tracker.sync(log.slice(0, 3), (_index, change) => banners.push(change));
    tracker.sync(log, (_index, change) => banners.push(change));
    expect(banners).toEqual([
      { kind: 'raise', state: 'needs-input' },
      { kind: 'raise', state: 'stopped-waiting' },
      { kind: 'raise', state: 'stopped-unanswered' },
    ]);
  });
});
