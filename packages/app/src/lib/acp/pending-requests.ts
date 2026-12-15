import type {
  ThreadAuthTerminalLaunch,
  ThreadErrorCode,
  ThreadInfo,
  ThreadInstallFailureReason,
  ThreadRefusalReason,
} from '@inkeep/openknowledge-core/acp/thread-protocol';

export interface PendingAnswers {
  readonly create: ThreadInfo;
  readonly resume: ThreadInfo;
  readonly retry: ThreadInfo;
  readonly authenticate: ThreadInfo;
  readonly 'terminal-auth': ThreadAuthTerminalLaunch;
  readonly 'queue-edit': null;
  readonly configure: boolean;
  readonly message: null;
}

export type PendingRequestKind = keyof PendingAnswers;

const KINDS: { readonly [Kind in PendingRequestKind]: Kind } = {
  create: 'create',
  resume: 'resume',
  retry: 'retry',
  authenticate: 'authenticate',
  'terminal-auth': 'terminal-auth',
  'queue-edit': 'queue-edit',
  configure: 'configure',
  message: 'message',
};

export const PENDING_REQUEST_KINDS: readonly PendingRequestKind[] = Object.values(KINDS);

export interface RequestRefusal {
  readonly code: ThreadErrorCode;
  readonly message: string;
  readonly reason: ThreadRefusalReason | null;
  readonly installReason: ThreadInstallFailureReason | null;
  readonly tooLarge?: true;
  readonly uncorrelated?: true;
}

export type RequestEnding<Answer> =
  | { readonly kind: 'answered'; readonly answer: Answer }
  | ({ readonly kind: 'refused' } & RequestRefusal)
  | { readonly kind: 'malformed'; readonly detail: string }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'channel-dropped' }
  | { readonly kind: 'channel-stopped' };

export type ChannelEnding = 'channel-dropped' | 'channel-stopped';

export type RequestEndingKind = RequestEnding<unknown>['kind'];

export type RequestEndedRecord =
  | {
      readonly request: PendingRequestKind;
      readonly ending: Exclude<RequestEndingKind, 'refused'>;
      readonly durationMs: number;
    }
  | {
      readonly request: PendingRequestKind;
      readonly ending: 'refused';
      readonly durationMs: number;
      readonly code: ThreadErrorCode;
      readonly reason?: ThreadRefusalReason;
      readonly installReason?: ThreadInstallFailureReason;
    };

interface PendingRequest<Kind extends PendingRequestKind> {
  readonly kind: Kind;
  readonly reqId: string;
  readonly threadId: string | null;
  readonly startedAt: number;
  readonly deadline: ReturnType<typeof setTimeout>;
  readonly finish: (ending: RequestEnding<PendingAnswers[Kind]>) => void;
}

type Waiting = { readonly [Kind in PendingRequestKind]: Map<string, PendingRequest<Kind>> };

export interface PendingRequestsOptions {
  readonly onEnded?: (record: RequestEndedRecord) => void;
  readonly now?: () => number;
}

function endedRecord(
  request: PendingRequestKind,
  ending: RequestEnding<unknown>,
  durationMs: number,
): RequestEndedRecord {
  if (ending.kind !== 'refused') return { request, ending: ending.kind, durationMs };
  return {
    request,
    ending: ending.kind,
    durationMs,
    code: ending.code,
    ...(ending.reason === null ? {} : { reason: ending.reason }),
    ...(ending.installReason === null ? {} : { installReason: ending.installReason }),
  };
}

export class PendingRequests {
  private readonly waiting: Waiting = {
    create: new Map(),
    resume: new Map(),
    retry: new Map(),
    authenticate: new Map(),
    'terminal-auth': new Map(),
    'queue-edit': new Map(),
    configure: new Map(),
    message: new Map(),
  };
  private readonly unanswered = new Map<
    string,
    { readonly kind: PendingRequestKind; readonly threadId: string | null }
  >();
  private readonly onEnded: (record: RequestEndedRecord) => void;
  private readonly now: () => number;

  constructor(options: PendingRequestsOptions = {}) {
    this.onEnded = options.onEnded ?? (() => {});
    this.now = options.now ?? (() => performance.now());
  }

  open<Kind extends PendingRequestKind>(
    kind: Kind,
    request: {
      readonly reqId: string;
      readonly threadId: string | null;
      readonly timeoutMs: number;
    },
    finish: (ending: RequestEnding<PendingAnswers[Kind]>) => void,
  ): void {
    const deadline = setTimeout(
      () => this.end(kind, request.reqId, { kind: 'timeout' }),
      request.timeoutMs,
    );
    this.waiting[kind].set(request.reqId, {
      kind,
      reqId: request.reqId,
      threadId: request.threadId,
      startedAt: this.now(),
      deadline,
      finish,
    });
  }

  answer<Kind extends PendingRequestKind>(
    kind: Kind,
    reqId: string,
    answer: PendingAnswers[Kind],
  ): boolean {
    return this.end(kind, reqId, { kind: 'answered', answer });
  }

  reject<Kind extends PendingRequestKind>(kind: Kind, reqId: string, detail: string): boolean {
    return this.end(kind, reqId, { kind: 'malformed', detail });
  }

  refuse(reqId: string, refusal: RequestRefusal): PendingRequestKind | null {
    for (const kind of PENDING_REQUEST_KINDS) {
      if (this.end(kind, reqId, { kind: 'refused', ...refusal })) return kind;
    }
    this.unanswered.delete(reqId);
    return null;
  }

  refuseAll(refusal: RequestRefusal, kinds: readonly PendingRequestKind[]): void {
    for (const kind of kinds) {
      for (const reqId of this.waiting[kind].keys()) {
        this.end(kind, reqId, { kind: 'refused', ...refusal });
      }
    }
  }

  closeAll(ending: ChannelEnding): void {
    for (const kind of PENDING_REQUEST_KINDS) {
      for (const reqId of this.waiting[kind].keys()) {
        this.end(kind, reqId, { kind: ending });
      }
    }
    this.unanswered.clear();
  }

  hasWaiting(kinds: readonly PendingRequestKind[]): boolean {
    return kinds.some((kind) => this.waiting[kind].size > 0);
  }

  isOutstanding(kind: PendingRequestKind, threadId: string): boolean {
    for (const request of this.waiting[kind].values()) {
      if (request.threadId === threadId) return true;
    }
    for (const request of this.unanswered.values()) {
      if (request.kind === kind && request.threadId === threadId) return true;
    }
    return false;
  }

  private end<Kind extends PendingRequestKind>(
    kind: Kind,
    reqId: string,
    ending: RequestEnding<PendingAnswers[Kind]>,
  ): boolean {
    const waiting: Map<string, PendingRequest<Kind>> = this.waiting[kind];
    const request = waiting.get(reqId);
    if (request === undefined) {
      if (ending.kind === 'answered' && this.unanswered.get(reqId)?.kind === kind)
        this.unanswered.delete(reqId);
      return false;
    }
    waiting.delete(reqId);
    clearTimeout(request.deadline);
    if (ending.kind === 'timeout') this.unanswered.set(reqId, { kind, threadId: request.threadId });
    this.onEnded(endedRecord(kind, ending, Math.round(this.now() - request.startedAt)));
    request.finish(ending);
    return true;
  }
}
