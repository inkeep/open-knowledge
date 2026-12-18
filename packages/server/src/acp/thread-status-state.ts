import type { ThreadStatus } from '@inkeep/openknowledge-core/acp/thread-protocol';

export type AcpThreadStatusTrigger =
  | 'launch'
  | 'acquire'
  | 'resume'
  | 'retry'
  | 'session-opened'
  | 'session-resumed'
  | 'auth-required'
  | 'sign-in'
  | 'sign-in-failed'
  | 'turn-started'
  | 'permission-requested'
  | 'permission-settled'
  | 'turn-ended'
  | 'launch-failed'
  | 'prompt-failed'
  | 'agent-exited'
  | 'connection-closed'
  | 'connection-failed'
  | 'resume-failed'
  | 'closed';

export type AcpThreadStatusStep =
  | { readonly kind: 'move'; readonly to: ThreadStatus }
  | { readonly kind: 'stay' };

type AcpThreadStatusSource =
  | 'any'
  | { readonly only: readonly ThreadStatus[] }
  | { readonly except: readonly ThreadStatus[] };

interface AcpThreadStatusRule {
  readonly to: ThreadStatus;
  readonly from: AcpThreadStatusSource;
}

export const ACP_THREAD_STATUS_RULES: Readonly<
  Record<AcpThreadStatusTrigger, AcpThreadStatusRule>
> = {
  launch: { to: 'spawning', from: 'any' },
  acquire: { to: 'installing', from: 'any' },
  resume: { to: 'spawning', from: 'any' },
  retry: { to: 'spawning', from: 'any' },
  'session-opened': { to: 'ready', from: 'any' },
  'session-resumed': { to: 'ready', from: 'any' },
  'auth-required': { to: 'auth_required', from: 'any' },
  'sign-in': { to: 'authenticating', from: { only: ['auth_required'] } },
  'sign-in-failed': { to: 'auth_required', from: { only: ['authenticating'] } },
  'turn-started': { to: 'running', from: 'any' },
  'permission-requested': { to: 'awaiting_permission', from: { only: ['running'] } },
  'permission-settled': { to: 'running', from: { only: ['awaiting_permission'] } },
  'turn-ended': { to: 'ready', from: { except: ['exited', 'error'] } },
  'launch-failed': { to: 'error', from: 'any' },
  'prompt-failed': { to: 'error', from: 'any' },
  'agent-exited': { to: 'exited', from: { except: ['error'] } },
  'connection-closed': { to: 'exited', from: { except: ['exited', 'error'] } },
  'connection-failed': { to: 'error', from: { except: ['exited', 'error'] } },
  'resume-failed': { to: 'exited', from: 'any' },
  closed: { to: 'exited', from: 'any' },
};

function admits(source: AcpThreadStatusSource, from: ThreadStatus): boolean {
  if (source === 'any') return true;
  return 'only' in source ? source.only.includes(from) : !source.except.includes(from);
}

export function stepAcpThreadStatus(
  from: ThreadStatus,
  trigger: AcpThreadStatusTrigger,
): AcpThreadStatusStep {
  const rule = ACP_THREAD_STATUS_RULES[trigger];
  return admits(rule.from, from) ? { kind: 'move', to: rule.to } : { kind: 'stay' };
}
