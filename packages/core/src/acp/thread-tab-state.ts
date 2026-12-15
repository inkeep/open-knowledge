import type { ThreadStatus } from './thread-protocol.ts';

export const THREAD_TAB_STATES = ['working', 'needs-you', 'ready', 'stopped', 'closed'] as const;

export type ThreadTabState = (typeof THREAD_TAB_STATES)[number];

export function threadTabState(info: {
  readonly status: ThreadStatus;
  readonly archived?: boolean;
}): ThreadTabState {
  if (info.archived === true) return 'closed';
  switch (info.status) {
    case 'installing':
    case 'spawning':
    case 'authenticating':
    case 'running':
      return 'working';
    case 'auth_required':
    case 'awaiting_permission':
      return 'needs-you';
    case 'ready':
      return 'ready';
    case 'error':
    case 'exited':
      return 'stopped';
    default: {
      const exhaustive: never = info.status;
      return exhaustive;
    }
  }
}
