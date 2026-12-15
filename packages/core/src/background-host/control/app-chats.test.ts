import { describe, expect, test } from 'vitest';
import type { ThreadInfo, ThreadStatus } from '../../acp/thread-protocol.ts';
import { AppChatsRequestSchema, appChat } from './app-chats.ts';

const brain = { kind: 'folder', projectId: 'project-1' } as const;

function thread(status: ThreadStatus, archived?: boolean): ThreadInfo {
  return {
    threadId: 'thread-1',
    agent: { id: 'claude', name: 'Claude Code' },
    title: 'Plan the Q3 launch',
    status,
    createdAt: 1,
    lastActivityAt: 2,
    lastSeq: 0,
    ...(archived === undefined ? {} : { archived }),
  } as ThreadInfo;
}

describe('appChat', () => {
  test.each([
    ['running', 'working'],
    ['spawning', 'working'],
    ['awaiting_permission', 'needs-you'],
    ['auth_required', 'needs-you'],
    ['ready', 'ready'],
  ] as const)('a %s thread is listed as %s', (status, state) => {
    expect(appChat(thread(status), brain)).toEqual({
      threadId: 'thread-1',
      title: 'Plan the Q3 launch',
      agentId: 'claude',
      agentName: 'Claude Code',
      brain,
      state,
      lastActivityAt: 2,
    });
  });

  test.each(['exited', 'error'] as const)('a %s thread is not listed', (status) => {
    expect(appChat(thread(status), brain)).toBeNull();
  });

  test('an archived thread is not listed', () => {
    expect(appChat(thread('running', true), brain)).toBeNull();
  });

  test('a chat whose agent name or title is too long for a report is shortened, so the report is still accepted', () => {
    const long = {
      ...thread('ready'),
      title: 't'.repeat(900),
      agent: { id: 'a'.repeat(300), name: 'n'.repeat(300) },
    };
    const chat = appChat(long, brain);
    expect(AppChatsRequestSchema.safeParse({ chats: [chat] }).success).toBe(true);
    expect(chat).toMatchObject({
      title: 't'.repeat(500),
      agentId: 'a'.repeat(200),
      agentName: 'n'.repeat(200),
    });
  });

  test('every listed chat passes the request schema', () => {
    const chat = appChat(thread('awaiting_permission'), brain);
    expect(AppChatsRequestSchema.safeParse({ chats: [chat] }).success).toBe(true);
  });
});
