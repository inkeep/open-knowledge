import type {
  ThreadClickLead,
  ThreadEarlyStart,
  ThreadInfo,
  ThreadStatus,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { emitDiagnosticBreadcrumb } from '@/lib/diagnostic-breadcrumb';

export type ChatEntryPoint =
  | 'composer'
  | 'empty-state'
  | 'home'
  | 'note-window'
  | 'seed'
  | 'launch-request'
  | 'sessions'
  | 'thread-view'
  | 'comment'
  | 'saved-chat'
  | 'resume';

type OpeningChat = {
  readonly agentId: string;
  readonly entryPoint: ChatEntryPoint | null;
  readonly clickedAt: number | null;
  readonly requestedAt: number;
  readonly sentAt: number;
  readonly createdAt: number;
  readonly waitsForPaint: boolean;
  earlyStart: ThreadEarlyStart | null;
  paintedAt: number | null;
  settled: { readonly at: number; readonly status: ThreadStatus } | null;
};

export type ChatOpenReport = {
  readonly threadId: string;
  readonly agentId: string;
  readonly entryPoint: ChatEntryPoint | null;
  readonly earlyStart: ThreadEarlyStart | null;
  readonly status: ThreadStatus;
  readonly msClickToRequest: number;
  readonly msRequestToCreated: number;
  readonly msClickToPaint: number | null;
  readonly msClickToSettled: number;
  readonly msFromClickToRequest: number | null;
  readonly msFromClickToPaint: number | null;
  readonly msFromClickToSettled: number | null;
};

export function clickStamp(): number {
  return performance.now();
}

export function clickLeadAt(marks: {
  readonly clickedAt: number;
  readonly requestedAt: number;
  readonly sentAt: number;
}): ThreadClickLead {
  return {
    msToCreateCall: Math.round(marks.requestedAt - marks.clickedAt),
    msToCreateFrame: Math.round(marks.sentAt - marks.clickedAt),
  };
}

const SETTLED_STATUSES: ReadonlySet<ThreadStatus> = new Set([
  'ready',
  'running',
  'auth_required',
  'error',
  'exited',
]);

export const AGENT_CHAT_OPEN_BREADCRUMB = 'ok-agent-chat-open';

const PAINT_WAIT_MS = 10_000;

export class ChatOpenTimings {
  private readonly opening = new Map<string, OpeningChat>();
  private readonly now: () => number;
  private readonly report: (report: ChatOpenReport) => void;
  private readonly later: (run: () => void, ms: number) => void;

  constructor(
    now: () => number,
    report: (report: ChatOpenReport) => void,
    later: (run: () => void, ms: number) => void,
  ) {
    this.now = now;
    this.report = report;
    this.later = later;
  }

  track(
    threadId: string,
    marks: {
      agentId: string;
      entryPoint?: ChatEntryPoint;
      clickedAt?: number;
      requestedAt: number;
      sentAt: number;
      waitsForPaint?: boolean;
    },
  ): void {
    this.opening.set(threadId, {
      ...marks,
      entryPoint: marks.entryPoint ?? null,
      clickedAt: marks.clickedAt ?? null,
      createdAt: this.now(),
      waitsForPaint: marks.waitsForPaint ?? true,
      earlyStart: null,
      paintedAt: null,
      settled: null,
    });
  }

  noteEarlyStart(threadId: string, earlyStart: ThreadEarlyStart): void {
    const chat = this.opening.get(threadId);
    if (chat !== undefined) chat.earlyStart = earlyStart;
  }

  markPainted(threadId: string): void {
    const chat = this.opening.get(threadId);
    if (chat === undefined || chat.paintedAt !== null) return;
    chat.paintedAt = this.now();
    if (chat.settled !== null) this.finish(threadId, chat, chat.settled);
  }

  observe(info: Pick<ThreadInfo, 'threadId' | 'status'>): void {
    const chat = this.opening.get(info.threadId);
    if (chat === undefined || chat.settled !== null || !SETTLED_STATUSES.has(info.status)) return;
    const settled = { at: this.now(), status: info.status };
    chat.settled = settled;
    if (chat.paintedAt !== null || !chat.waitsForPaint) {
      this.finish(info.threadId, chat, settled);
      return;
    }
    this.later(() => {
      if (this.opening.get(info.threadId) === chat) this.finish(info.threadId, chat, settled);
    }, PAINT_WAIT_MS);
  }

  private finish(
    threadId: string,
    chat: OpeningChat,
    settled: NonNullable<OpeningChat['settled']>,
  ): void {
    this.opening.delete(threadId);
    const settledAt = settled.at;
    const { clickedAt } = chat;
    const fromClick = (at: number | null): number | null =>
      clickedAt === null || at === null ? null : Math.round(at - clickedAt);
    this.report({
      threadId,
      agentId: chat.agentId,
      entryPoint: chat.entryPoint,
      earlyStart: chat.earlyStart,
      status: settled.status,
      msClickToRequest: Math.round(chat.sentAt - chat.requestedAt),
      msRequestToCreated: Math.round(chat.createdAt - chat.sentAt),
      msClickToPaint:
        chat.paintedAt === null ? null : Math.round(chat.paintedAt - chat.requestedAt),
      msClickToSettled: Math.round(settledAt - chat.requestedAt),
      msFromClickToRequest: fromClick(chat.sentAt),
      msFromClickToPaint: fromClick(chat.paintedAt),
      msFromClickToSettled: fromClick(settledAt),
    });
  }

  clear(): void {
    this.opening.clear();
  }
}

export const chatOpenTimings = new ChatOpenTimings(
  () => performance.now(),
  (report) => emitDiagnosticBreadcrumb(AGENT_CHAT_OPEN_BREADCRUMB, report),
  (run, ms) => {
    setTimeout(run, ms);
  },
);

registerBrainScopeReset(() => chatOpenTimings.clear());
