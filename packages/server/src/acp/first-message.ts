import {
  firstMessageSettledBy,
  type LaunchFirstMessage,
  nextFirstMessageState,
  type ThreadStatus,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { PinoLogger } from '../logger.ts';

export interface FirstMessageThread {
  readonly info: { readonly threadId: string; readonly agent: { readonly id: string } };
}

export interface FirstMessageHost<T extends FirstMessageThread> {
  readonly showBeforeReady: (t: T, message: LaunchFirstMessage) => number;
  readonly echo: (t: T, message: LaunchFirstMessage) => number;
  readonly noteSent: (t: T, message: LaunchFirstMessage, seq: number) => void;
  readonly dispatch: (t: T, message: LaunchFirstMessage) => void;
  readonly forgetTitleHint: (t: T) => void;
  readonly showStatus: (t: T) => void;
  readonly log: PinoLogger;
}

interface WaitingMessage {
  readonly message: LaunchFirstMessage;
  readonly seq: number;
  readonly shownBeforeReady: boolean;
}

export class FirstMessages<T extends FirstMessageThread> {
  private readonly waiting = new WeakMap<T, WaitingMessage>();
  private readonly host: FirstMessageHost<T>;

  constructor(host: FirstMessageHost<T>) {
    this.host = host;
  }

  showAtLaunch(t: T, message: LaunchFirstMessage | null): void {
    if (message === null) return;
    const seq = this.host.showBeforeReady(t, message);
    this.waiting.set(t, { message, seq, shownBeforeReady: true });
  }

  showAtResume(t: T, message: LaunchFirstMessage | null): void {
    if (message === null) {
      this.waiting.delete(t);
      return;
    }
    const seq = this.host.echo(t, message);
    this.waiting.set(t, { message, seq, shownBeforeReady: false });
  }

  holdsBackPrompts(t: T): boolean {
    return this.waiting.has(t);
  }

  send(t: T): void {
    const waiting = this.waiting.get(t);
    if (waiting === undefined) return;
    this.waiting.delete(t);
    if (waiting.shownBeforeReady) this.host.noteSent(t, waiting.message, waiting.seq);
    this.host.dispatch(t, waiting.message);
  }

  statusChanged(t: T, status: ThreadStatus): void {
    const waiting = this.waiting.get(t);
    if (waiting === undefined || !waiting.shownBeforeReady) return;
    const shown = { fate: 'pending', seq: waiting.seq } as const;
    const next = nextFirstMessageState(
      shown,
      { kind: 'status', status, ts: Date.now() },
      waiting.seq + 1,
    );
    if (firstMessageSettledBy(shown, next)?.fate !== 'unsent') return;
    this.waiting.delete(t);
    this.host.forgetTitleHint(t);
    this.host.log.info(
      { threadId: t.info.threadId, agentId: t.info.agent.id, status },
      '[acp-threads] pending first message dropped: the launch settled without starting a turn',
    );
  }

  settleAfterHostRestart(t: T): void {
    this.host.showStatus(t);
  }
}
