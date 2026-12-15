import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  PENDING_REQUEST_KINDS,
  type PendingAnswers,
  type PendingRequestKind,
  PendingRequests,
  type RequestEndedRecord,
  type RequestEnding,
} from './pending-requests';

const INFO: ThreadInfo = {
  threadId: 'chat-1',
  agent: { id: 'echo', name: 'Echo', source: 'custom' },
  title: 'Echo',
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
};

function registry() {
  let now = 1_000;
  const ended: RequestEndedRecord[] = [];
  const requests = new PendingRequests({ onEnded: (record) => ended.push(record), now: () => now });
  const endings: Array<{ reqId: string; ending: RequestEnding<unknown> }> = [];
  const open = <Kind extends PendingRequestKind>(
    kind: Kind,
    reqId: string,
    threadId: string | null = 'chat-1',
    timeoutMs = 5_000,
  ): void =>
    requests.open(kind, { reqId, threadId, timeoutMs }, (ending) =>
      endings.push({ reqId, ending }),
    );
  return {
    requests,
    ended,
    endings,
    open,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('pending agent chat requests', () => {
  test('an answer ends its request once, with the answer and how long it waited', () => {
    const { requests, ended, endings, open, tick } = registry();
    open('resume', 'resume-1');
    tick(320);

    expect(requests.answer('resume', 'resume-1', INFO)).toBe(true);
    expect(requests.answer('resume', 'resume-1', INFO)).toBe(false);
    expect(endings).toEqual([{ reqId: 'resume-1', ending: { kind: 'answered', answer: INFO } }]);
    expect(ended).toEqual([{ request: 'resume', ending: 'answered', durationMs: 320 }]);
    expect(requests.isOutstanding('resume', 'chat-1')).toBe(false);
  });

  test('an answer of the wrong kind leaves the request waiting', () => {
    const { requests, endings, open } = registry();
    open('retry', 'shared-1');

    expect(requests.answer('resume', 'shared-1', INFO)).toBe(false);
    expect(endings).toEqual([]);
    expect(requests.isOutstanding('retry', 'chat-1')).toBe(true);
  });

  test('a refusal finds its request by id alone and keeps the reason the host named', () => {
    const { requests, ended, endings, open } = registry();
    open('authenticate', 'authenticate-1');
    const refusal = {
      code: 'not-ready',
      message: 'still signing in',
      reason: 'signing-in',
      installReason: null,
    } as const;

    expect(requests.refuse('authenticate-1', refusal)).toBe('authenticate');
    expect(requests.refuse('authenticate-1', refusal)).toBeNull();
    expect(endings).toEqual([{ reqId: 'authenticate-1', ending: { kind: 'refused', ...refusal } }]);
    expect(ended).toEqual([
      {
        request: 'authenticate',
        ending: 'refused',
        durationMs: 0,
        code: 'not-ready',
        reason: 'signing-in',
      },
    ]);
  });

  test('a refused install records the reason the agent host named', () => {
    const { requests, ended, open } = registry();
    open('create', 'create-1', null);

    requests.refuse('create-1', {
      code: 'install-failed',
      message: 'agent registry unavailable',
      reason: null,
      installReason: 'download-failed',
    });
    expect(ended).toEqual([
      {
        request: 'create',
        ending: 'refused',
        durationMs: 0,
        code: 'install-failed',
        installReason: 'download-failed',
      },
    ]);
  });

  test('a refusal with no reason records only its code', () => {
    const { requests, ended, open } = registry();
    open('create', 'create-1', null);

    requests.refuse('create-1', {
      code: 'capacity',
      message: 'too many chats',
      reason: null,
      installReason: null,
    });
    expect(ended).toEqual([
      { request: 'create', ending: 'refused', durationMs: 0, code: 'capacity' },
    ]);
  });

  test('a malformed answer ends its request with what was wrong', () => {
    const { requests, endings, open } = registry();
    open('create', 'create-1', null);

    expect(requests.reject('create', 'create-1', 'agent.name')).toBe(true);
    expect(endings).toEqual([
      { reqId: 'create-1', ending: { kind: 'malformed', detail: 'agent.name' } },
    ]);
  });

  test('a request nobody answers times out, yet the server still owes it an answer', () => {
    const { requests, ended, endings, open } = registry();
    open('resume', 'resume-1');
    vi.advanceTimersByTime(4_999);
    expect(endings).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(endings).toEqual([{ reqId: 'resume-1', ending: { kind: 'timeout' } }]);
    expect(ended.map((record) => record.ending)).toEqual(['timeout']);
    expect(requests.isOutstanding('resume', 'chat-1')).toBe(true);
    expect(requests.isOutstanding('retry', 'chat-1')).toBe(false);

    expect(requests.answer('resume', 'resume-1', INFO)).toBe(false);
    expect(requests.isOutstanding('resume', 'chat-1')).toBe(false);
    expect(endings).toHaveLength(1);
  });

  test('a late refusal of a timed-out request clears what the server owed', () => {
    const { requests, open } = registry();
    open('resume', 'resume-1');
    vi.advanceTimersByTime(5_000);

    expect(
      requests.refuse('resume-1', {
        code: 'resume-unsupported',
        message: 'no resume',
        reason: null,
        installReason: null,
      }),
    ).toBeNull();
    expect(requests.isOutstanding('resume', 'chat-1')).toBe(false);
  });

  test('refusing every draft request leaves the others waiting', () => {
    const { requests, endings, open } = registry();
    open('create', 'create-1', null);
    open('message', 'prompt-2');
    open('retry', 'retry-3');

    requests.refuseAll(
      { code: 'bad-frame', message: 'too large', reason: null, installReason: null },
      ['create', 'resume', 'message'],
    );
    expect(endings.map(({ reqId, ending }) => [reqId, ending.kind])).toEqual([
      ['create-1', 'refused'],
      ['prompt-2', 'refused'],
    ]);
    expect(requests.isOutstanding('retry', 'chat-1')).toBe(true);
  });

  test('a dropped channel ends every waiting request at once and forgets what was owed', () => {
    const { requests, endings, open } = registry();
    PENDING_REQUEST_KINDS.forEach((kind, index) => {
      open(kind, `${kind}-${index}`);
    });
    open('resume', 'resume-late', 'chat-2', 10);
    vi.advanceTimersByTime(10);
    endings.length = 0;

    requests.closeAll('channel-dropped');
    expect(endings.map(({ ending }) => ending.kind)).toEqual(
      PENDING_REQUEST_KINDS.map(() => 'channel-dropped'),
    );
    expect(requests.isOutstanding('resume', 'chat-2')).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(endings).toHaveLength(PENDING_REQUEST_KINDS.length);
  });

  test('a channel the client stops ends its requests as stopped, which telemetry keeps apart from a drop', () => {
    const { requests, ended, endings, open } = registry();
    open('create', 'create-1', null);

    requests.closeAll('channel-stopped');
    expect(endings).toEqual([{ reqId: 'create-1', ending: { kind: 'channel-stopped' } }]);
    expect(ended).toEqual([{ request: 'create', ending: 'channel-stopped', durationMs: 0 }]);
  });

  test('every kind of request answers with the shape it promised', () => {
    const answers: { [Kind in PendingRequestKind]: PendingAnswers[Kind] } = {
      create: INFO,
      resume: INFO,
      retry: INFO,
      authenticate: INFO,
      'terminal-auth': {
        executable: 'echo-login',
        args: ['login'],
        env: {},
        pathPrepend: [],
      },
      'queue-edit': null,
      configure: true,
      message: null,
    };
    const { requests, endings, open } = registry();
    for (const kind of PENDING_REQUEST_KINDS) {
      open(kind, kind);
      requests.answer(kind, kind, answers[kind]);
    }
    expect(endings.map(({ ending }) => ending)).toEqual(
      PENDING_REQUEST_KINDS.map((kind) => ({ kind: 'answered', answer: answers[kind] })),
    );
  });
});
