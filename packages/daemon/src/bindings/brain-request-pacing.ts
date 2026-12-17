import type { BrainRequestPacer } from '../transport.ts';

const REQUEST_INTERVAL_MS = 125;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export type BrainRequestMessage =
  | { type: 'brain-request'; action: 'wait' | 'cancel'; id: number }
  | { type: 'brain-request'; action: 'defer'; untilMs: number };

export type BrainRequestGrant = { type: 'brain-request-granted'; id: number };

interface Host {
  postMessage(message: BrainRequestGrant): void;
}

interface Account {
  waiting: { host: Host; id: number }[];
  nextAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export class BrainRequestQueues {
  readonly #accounts = new Map<string, Account>();

  receive(
    host: Host,
    projectUrl: string,
    principalId: string | null,
    message: BrainRequestMessage,
  ): void {
    const key = JSON.stringify([new URL(projectUrl).origin, principalId]);
    let account = this.#accounts.get(key);
    if (account === undefined) {
      account = { waiting: [], nextAt: 0, timer: null };
      this.#accounts.set(key, account);
    }
    switch (message.action) {
      case 'wait':
        account.waiting.push({ host, id: message.id });
        break;
      case 'cancel':
        account.waiting = account.waiting.filter(
          (entry) => entry.host !== host || entry.id !== message.id,
        );
        break;
      case 'defer':
        account.nextAt = Math.max(account.nextAt, message.untilMs);
        break;
    }
    if (account.timer === null) this.#advance(key, account);
  }

  #advance(key: string, account: Account): void {
    const now = Date.now();
    if (now >= account.nextAt) {
      const next = account.waiting.shift();
      if (next === undefined) {
        this.#accounts.delete(key);
        return;
      }
      account.nextAt = now + REQUEST_INTERVAL_MS;
      next.host.postMessage({ type: 'brain-request-granted', id: next.id });
    }
    account.timer = setTimeout(
      () => this.#advance(key, account),
      Math.min(account.nextAt - now, MAX_TIMER_DELAY_MS),
    );
    account.timer.unref();
  }

  disconnect(host: Host): void {
    for (const account of this.#accounts.values())
      account.waiting = account.waiting.filter((entry) => entry.host !== host);
  }

  dispose(): void {
    for (const account of this.#accounts.values())
      if (account.timer !== null) clearTimeout(account.timer);
    this.#accounts.clear();
  }
}

export class FolderRequestPacer implements BrainRequestPacer {
  readonly #pending = new Map<number, () => void>();
  readonly #stopped = new AbortController();
  #nextId = 0;

  readonly #post: (message: BrainRequestMessage) => void;

  constructor(post: (message: BrainRequestMessage) => void) {
    this.#post = post;
  }

  async wait(signal: AbortSignal): Promise<void> {
    const ended = AbortSignal.any([signal, this.#stopped.signal]);
    ended.throwIfAborted();
    const id = ++this.#nextId;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const cancel = () => {
      reject(ended.reason);
      this.#post({ type: 'brain-request', action: 'cancel', id });
    };
    this.#pending.set(id, resolve);
    ended.addEventListener('abort', cancel, { once: true });
    try {
      this.#post({ type: 'brain-request', action: 'wait', id });
      await promise;
    } finally {
      ended.removeEventListener('abort', cancel);
      this.#pending.delete(id);
    }
  }

  grant(id: number): void {
    this.#pending.get(id)?.();
  }

  deferUntil(untilMs: number): void {
    this.#post({ type: 'brain-request', action: 'defer', untilMs });
  }

  stop(): void {
    this.#stopped.abort();
  }
}
