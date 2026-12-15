import type { BrainOpenAnswer, BrainOpenFailure } from '@inkeep/openknowledge-core/shell-bridge';
import type { ProviderPool } from '@/editor/provider-pool';
import type { CollaborationSession } from '@/lib/collaboration-session';

export interface LocalBrainServerFollow {
  readonly server: string;
  reopen(): Promise<BrainOpenAnswer>;
  holdRequests(): () => void;
  readAgain(): void;
  moveTo(server: string): void;
  fail(failure: BrainOpenFailure): void;
}

export interface ReopenPauses {
  setTimeout(run: () => void, ms: number): ReturnType<typeof globalThis.setTimeout>;
  clearTimeout(handle: ReturnType<typeof globalThis.setTimeout> | undefined): void;
}

const REAL_PAUSES: ReopenPauses = {
  setTimeout: (run, ms) => globalThis.setTimeout(run, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 30_000;

const OPEN_REQUEST_FAILED: BrainOpenAnswer = {
  kind: 'failed',
  failure: { kind: 'cannot-open', message: null },
};

export function reopenPauseMs(resumesWithoutConnecting: number): number {
  if (resumesWithoutConnecting === 0) return 0;
  return Math.min(FIRST_PAUSE_MS * 2 ** (resumesWithoutConnecting - 1), LONGEST_PAUSE_MS);
}

export function followLocalBrainServer(
  session: CollaborationSession,
  pool: ProviderPool,
  follow: LocalBrainServerFollow,
  pauses: ReopenPauses = REAL_PAUSES,
): () => void {
  let stopped = false;
  let reopening = false;
  let resumesWithoutConnecting = 0;
  let pause: ReturnType<typeof globalThis.setTimeout> | undefined;
  let releaseRequests = (): void => {};

  const reopen = async (): Promise<void> => {
    const answer = await follow.reopen().catch((error: unknown) => {
      console.warn('[local-brain-server] the open request failed', error);
      return OPEN_REQUEST_FAILED;
    });
    if (stopped || answer.kind === 'stopped-waiting') return;
    if (answer.kind === 'ready' && answer.origin === follow.server) {
      reopening = false;
      resumesWithoutConnecting += 1;
      releaseRequests();
      session.releaseHold();
      follow.readAgain();
      return;
    }
    await pool.keepUnsentEditsForNextServer();
    reopening = false;
    if (stopped) return;
    if (answer.kind === 'ready') follow.moveTo(answer.origin);
    else follow.fail(answer.failure);
  };

  const connected = (): void => {
    resumesWithoutConnecting = 0;
  };
  const stopAuthenticated = session.subscribeAuthenticated(connected);
  const stopHolding = session.holdOnLoss(() => {
    reopening = true;
    releaseRequests = follow.holdRequests();
    const wait = reopenPauseMs(resumesWithoutConnecting);
    if (wait === 0) {
      void reopen();
      return;
    }
    pause = pauses.setTimeout(() => {
      pause = undefined;
      void reopen();
    }, wait);
  });

  return () => {
    stopped = true;
    stopHolding();
    stopAuthenticated();
    pauses.clearTimeout(pause);
    if (reopening) void pool.keepUnsentEditsForNextServer();
  };
}
