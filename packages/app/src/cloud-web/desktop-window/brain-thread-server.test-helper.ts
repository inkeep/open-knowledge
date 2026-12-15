import {
  parseThreadClientFrame,
  type ThreadClientFrame,
  type ThreadEvent,
  type ThreadInfo,
  type ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { onTestFinished } from 'vitest';

type CreateFrame = Extract<ThreadClientFrame, { op: 'create' }>;

export interface BrainThreadServerOptions {
  readonly threads: readonly ThreadInfo[];
  readonly maxThreads: number;
  readonly transcripts?: Readonly<Record<string, readonly ThreadEvent[]>>;
  readonly createThread?: (frame: CreateFrame) => ThreadInfo;
}

export interface BrainThreadServer {
  readonly threads: readonly ThreadInfo[];
  readonly maxThreads: number;
  readonly WebSocket: typeof WebSocket;
  readonly received: () => readonly ThreadClientFrame[];
}

export function brainThreadServer(options: BrainThreadServerOptions): BrainThreadServer {
  const threads = [...options.threads];
  const { maxThreads } = options;
  const received: ThreadClientFrame[] = [];
  const sockets: ThreadSocket[] = [];
  onTestFinished(() => {
    for (const socket of sockets) socket.close();
  });

  function subscribed(threadId: string, sinceSeq: number): ThreadServerFrame[] {
    const thread = threads.find((listed) => listed.threadId === threadId);
    if (thread === undefined) throw new Error(`The thread list has no ${threadId}`);
    const fromSeq = Math.max(sinceSeq, 0);
    const replay = (options.transcripts?.[threadId] ?? []).slice(fromSeq);
    return [
      { op: 'subscribed', threadId, fromSeq, info: thread },
      ...(replay.length === 0
        ? []
        : [{ op: 'events' as const, threadId, fromSeq, events: replay }]),
    ];
  }

  function answer(request: ThreadClientFrame | null): ThreadServerFrame[] {
    switch (request?.op) {
      case 'list':
        return [{ op: 'threads', threads: [...threads] }];
      case 'subscribe':
        return subscribed(request.threadId, request.sinceSeq ?? 0);
      case 'unsubscribe':
        return [];
      case 'create': {
        if (options.createThread === undefined)
          throw new Error('The thread list has no answer for create');
        if (threads.filter((thread) => thread.archived !== true).length >= maxThreads)
          return [
            {
              op: 'error',
              code: 'capacity',
              reqId: request.reqId,
              message: `maximum of ${maxThreads} concurrent agent threads`,
            },
          ];
        const info = options.createThread(request);
        threads.push(info);
        return [{ op: 'created', reqId: request.reqId, info }, ...subscribed(info.threadId, 0)];
      }
      default:
        throw new Error(`The thread list has no answer for ${request?.op}`);
    }
  }

  class ThreadSocket {
    readonly url: string;
    readyState = 0;
    onopen: (() => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    onmessage: ((event: MessageEvent<string>) => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(url: string | URL) {
      this.url = String(url);
      sockets.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }

    send(raw: string): void {
      const request = parseThreadClientFrame(raw);
      if (request !== null) received.push(request);
      for (const response of answer(request)) {
        queueMicrotask(() =>
          this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(response) })),
        );
      }
    }

    close(): void {
      this.readyState = 3;
    }
  }

  return {
    get threads() {
      return [...threads];
    },
    maxThreads,
    WebSocket: ThreadSocket as unknown as typeof WebSocket,
    received: () => [...received],
  };
}
