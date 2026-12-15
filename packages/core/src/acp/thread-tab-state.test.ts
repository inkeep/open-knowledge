import { describe, expect, test } from 'vitest';
import type { ThreadStatus } from './thread-protocol.ts';
import { THREAD_TAB_STATES, threadTabState } from './thread-tab-state.ts';

describe('threadTabState', () => {
  const expected: Record<ThreadStatus, string> = {
    installing: 'working',
    spawning: 'working',
    authenticating: 'working',
    running: 'working',
    auth_required: 'needs-you',
    awaiting_permission: 'needs-you',
    ready: 'ready',
    error: 'stopped',
    exited: 'stopped',
  };

  const statuses = Object.keys(expected) as ThreadStatus[];

  test('maps each live chat status to the state its tab and agent sessions show', () => {
    for (const status of statuses)
      expect(threadTabState({ status }), status).toBe(expected[status]);
  });

  test('shows an archived chat as closed whatever its last status', () => {
    for (const status of statuses)
      expect(threadTabState({ status, archived: true }), status).toBe('closed');
    expect(threadTabState({ status: 'ready', archived: false })).toBe('ready');
  });

  test('lists every tab state once', () => {
    expect([...THREAD_TAB_STATES].sort()).toEqual(
      ['closed', 'needs-you', 'ready', 'stopped', 'working'].sort(),
    );
  });
});
