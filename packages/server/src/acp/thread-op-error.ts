import type {
  ThreadInstallFailureReason,
  ThreadRefusalReason,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { ThreadRefusal } from './thread-command-state.ts';

export class ThreadOpError extends Error {
  readonly code:
    | 'bad-frame'
    | 'unknown-thread'
    | 'unknown-agent'
    | 'capacity'
    | 'spawn-failed'
    | 'install-failed'
    | 'not-ready'
    | 'resume-unsupported'
    | 'agent-exited';
  readonly installReason?: ThreadInstallFailureReason;
  constructor(
    code: 'install-failed',
    message: string,
    options: ErrorOptions & { installReason: ThreadInstallFailureReason },
  );
  constructor(
    code: Exclude<ThreadOpError['code'], 'install-failed'>,
    message: string,
    options?: ErrorOptions & { installReason?: never },
  );
  constructor(
    code: ThreadOpError['code'],
    message: string,
    options?: ErrorOptions & { installReason?: ThreadInstallFailureReason },
  ) {
    super(message, options);
    this.name = 'ThreadOpError';
    this.code = code;
    this.installReason = options?.installReason;
  }
}

export class ThreadRefusalError extends ThreadOpError {
  declare readonly code: 'not-ready';
  readonly reason: ThreadRefusalReason;
  constructor(refusal: ThreadRefusal) {
    super('not-ready', refusal.message);
    this.name = 'ThreadRefusalError';
    this.reason = refusal.reason;
  }
}
