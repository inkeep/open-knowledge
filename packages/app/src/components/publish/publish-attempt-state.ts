import type { SiteFailureReason, SiteSnapshot } from '@/lib/publish/site-api';

export type PublishMode = 'page' | 'changes';

export interface AwaitedBuild {
  readonly brainId: string;
  readonly pageId: string;
  readonly snapshotId: string;
  readonly mode: PublishMode;
  readonly pageTitle: string;
  readonly docName: string;
}

export type BuildWarnings = NonNullable<SiteSnapshot['warnings']> | 'unread';

export type RequestFailure =
  | { readonly kind: 'refused'; readonly reason: Exclude<SiteFailureReason, 'unconfirmed'> }
  | { readonly kind: 'not-sent' }
  | { readonly kind: 'app-outdated' };

export type PublishFailure =
  | RequestFailure
  | { readonly kind: 'build-failed'; readonly errorCode: string | null };

export type PublishRecovery = 'retry' | 'reload' | 'none';

export type WaitUnconfirmed = 'site-unreadable' | 'build-not-running' | 'wait-allowance-spent';

export type UnconfirmedCause = WaitUnconfirmed | 'request-unconfirmed' | 'expiry-unreconciled';

export interface EndedWait {
  readonly snapshotId: string;
  readonly outcome: 'settled' | 'unconfirmed';
}

export type PublishAttempt =
  | { readonly kind: 'idle'; readonly ended: EndedWait | null }
  | { readonly kind: 'preparing'; readonly run: number }
  | { readonly kind: 'building'; readonly build: AwaitedBuild }
  | {
      readonly kind: 'live';
      readonly build: AwaitedBuild;
      readonly warnings: BuildWarnings;
      readonly at: number;
    }
  | {
      readonly kind: 'failed';
      readonly failure: PublishFailure;
      readonly ended: EndedWait | null;
    }
  | {
      readonly kind: 'unconfirmed';
      readonly cause: UnconfirmedCause;
      readonly ended: EndedWait | null;
    };

export type PublishAttemptEvent =
  | { readonly kind: 'publish-started'; readonly run: number }
  | { readonly kind: 'publish-accepted'; readonly run: number; readonly build: AwaitedBuild }
  | { readonly kind: 'publish-failed'; readonly run: number; readonly failure: RequestFailure }
  | { readonly kind: 'publish-unconfirmed'; readonly run: number }
  | { readonly kind: 'build-adopted'; readonly build: AwaitedBuild }
  | {
      readonly kind: 'build-live';
      readonly snapshotId: string;
      readonly warnings: BuildWarnings;
      readonly at: number;
    }
  | {
      readonly kind: 'build-failed';
      readonly snapshotId: string;
      readonly errorCode: string | null;
    }
  | {
      readonly kind: 'build-unconfirmed';
      readonly snapshotId: string;
      readonly cause: WaitUnconfirmed;
    }
  | { readonly kind: 'tab-shown' }
  | { readonly kind: 'tab-hidden'; readonly pageLive: boolean }
  | { readonly kind: 'unpublished' };

export const IDLE_ATTEMPT: PublishAttempt = { kind: 'idle', ended: null };

const EXPIRY_UNRECONCILED = 'expiry_unreconciled';
const BUILD_FAILURES_WITHOUT_RETRY: ReadonlySet<string> = new Set([
  'publish_unavailable',
  'render_failed',
]);

export function isPublishing(attempt: PublishAttempt): boolean {
  return attempt.kind === 'preparing' || attempt.kind === 'building';
}

export function publishRecoveryOf(failure: PublishFailure): PublishRecovery {
  switch (failure.kind) {
    case 'refused':
    case 'not-sent':
      return 'retry';
    case 'app-outdated':
      return 'reload';
    case 'build-failed':
      return failure.errorCode !== null && BUILD_FAILURES_WITHOUT_RETRY.has(failure.errorCode)
        ? 'none'
        : 'retry';
    default:
      return failure satisfies never;
  }
}

export function endedWaitOf(attempt: PublishAttempt): EndedWait | null {
  switch (attempt.kind) {
    case 'idle':
    case 'failed':
    case 'unconfirmed':
      return attempt.ended;
    case 'live':
      return { snapshotId: attempt.build.snapshotId, outcome: 'settled' };
    case 'building':
    case 'preparing':
      return null;
    default:
      return attempt satisfies never;
  }
}

export function adoptsBuild(attempt: PublishAttempt, build: AwaitedBuild): boolean {
  return (
    (attempt.kind === 'idle' || attempt.kind === 'unconfirmed' || attempt.kind === 'live') &&
    endedWaitOf(attempt)?.snapshotId !== build.snapshotId
  );
}

function settled(snapshotId: string): EndedWait {
  return { snapshotId, outcome: 'settled' };
}

function isRun(attempt: PublishAttempt, run: number): boolean {
  return attempt.kind === 'preparing' && attempt.run === run;
}

function isWatching(attempt: PublishAttempt, snapshotId: string): boolean {
  return attempt.kind === 'building' && attempt.build.snapshotId === snapshotId;
}

function clearsOnHide(attempt: PublishAttempt, pageLive: boolean): boolean {
  switch (attempt.kind) {
    case 'live':
      return true;
    case 'failed':
      return !pageLive || publishRecoveryOf(attempt.failure) === 'none';
    case 'unconfirmed':
      return !pageLive;
    case 'idle':
    case 'preparing':
    case 'building':
      return false;
    default:
      return attempt satisfies never;
  }
}

function settledIdle(attempt: PublishAttempt): PublishAttempt {
  return { kind: 'idle', ended: endedWaitOf(attempt) };
}

function rearmed(attempt: PublishAttempt): PublishAttempt {
  if (attempt.kind !== 'idle' && attempt.kind !== 'failed' && attempt.kind !== 'unconfirmed')
    return attempt;
  return attempt.ended?.outcome === 'unconfirmed' ? { ...attempt, ended: null } : attempt;
}

export function transitionPublishAttempt(
  attempt: PublishAttempt,
  event: PublishAttemptEvent,
): PublishAttempt {
  switch (event.kind) {
    case 'publish-started':
      return isPublishing(attempt) ? attempt : { kind: 'preparing', run: event.run };
    case 'publish-accepted':
      return isRun(attempt, event.run) ? { kind: 'building', build: event.build } : attempt;
    case 'publish-failed':
      return isRun(attempt, event.run)
        ? { kind: 'failed', failure: event.failure, ended: null }
        : attempt;
    case 'publish-unconfirmed':
      return isRun(attempt, event.run)
        ? { kind: 'unconfirmed', cause: 'request-unconfirmed', ended: null }
        : attempt;
    case 'build-adopted':
      return adoptsBuild(attempt, event.build) ? { kind: 'building', build: event.build } : attempt;
    case 'build-live':
      return attempt.kind === 'building' && attempt.build.snapshotId === event.snapshotId
        ? { kind: 'live', build: attempt.build, warnings: event.warnings, at: event.at }
        : attempt;
    case 'build-failed':
      if (!isWatching(attempt, event.snapshotId)) return attempt;
      return event.errorCode === EXPIRY_UNRECONCILED
        ? { kind: 'unconfirmed', cause: 'expiry-unreconciled', ended: settled(event.snapshotId) }
        : {
            kind: 'failed',
            failure: { kind: 'build-failed', errorCode: event.errorCode },
            ended: settled(event.snapshotId),
          };
    case 'build-unconfirmed':
      return isWatching(attempt, event.snapshotId)
        ? {
            kind: 'unconfirmed',
            cause: event.cause,
            ended: { snapshotId: event.snapshotId, outcome: 'unconfirmed' },
          }
        : attempt;
    case 'tab-shown':
      return rearmed(attempt);
    case 'tab-hidden':
      return clearsOnHide(attempt, event.pageLive) ? settledIdle(attempt) : attempt;
    case 'unpublished':
      return isPublishing(attempt) || attempt.kind === 'idle' ? attempt : settledIdle(attempt);
    default:
      return event satisfies never;
  }
}
