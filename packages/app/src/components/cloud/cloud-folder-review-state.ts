import {
  type CloudFolderReviewEntry,
  type CloudFolderReviewFreshness,
  type CloudFolderReviewKeepPausedResult,
  type CloudFolderReviewPageResult,
  type CloudFolderReviewRefusal,
  type CloudFolderReviewResult,
  type CloudFolderReviewStaleReason,
  type CloudFolderReviewStatusResult,
  type CloudFolderReviewSummary,
  type CloudFolderSafety,
  cloudFolderReviewStaleBlocksReject,
  cloudFolderReviewStaleRemedy,
} from '@inkeep/openknowledge-core/desktop-bridge';

export const AUTO_REFRESH_LIMIT = 2;

export type ReadyStatus = Extract<CloudFolderReviewStatusResult, { ok: true }>;

export type ReviewStatusRead =
  | { readonly kind: 'loading' }
  | { readonly kind: 'unbound' }
  | { readonly kind: 'failed'; readonly refusal: CloudFolderReviewRefusal }
  | { readonly kind: 'ready'; readonly status: ReadyStatus };

export interface ReviewPages {
  readonly revision: string;
  readonly entries: readonly CloudFolderReviewEntry[];
  readonly next: string | null;
  readonly complete: boolean;
  readonly total: number | null;
}

export type ReviewListing =
  | { readonly kind: 'none' }
  | { readonly kind: 'paging'; readonly pages: ReviewPages; readonly cursor: string | null }
  | { readonly kind: 'listed'; readonly pages: ReviewPages }
  | {
      readonly kind: 'page-failed';
      readonly pages: ReviewPages;
      readonly cursor: string | null;
      readonly refusal: CloudFolderReviewRefusal;
    };

export type ReviewCommand = 'refreshing' | 'applying' | 'rejecting' | 'resuming' | 'keeping';

export type ReviewAction =
  | { readonly kind: 'idle' }
  | { readonly kind: 'confirming-reject' }
  | { readonly kind: 'running'; readonly command: ReviewCommand };

export interface CloudFolderReviewNotice {
  readonly refusal: CloudFolderReviewRefusal;
  readonly explained: boolean;
}

export interface ReviewOutcome {
  readonly outcome: 'applied' | 'rejected';
  readonly revision: string;
}

interface ReadStart {
  readonly asked: number;
  readonly liveRevision: string | null;
  readonly background: boolean;
}

export interface CloudFolderReviewState {
  readonly read: {
    readonly asked: number;
    readonly answered: number;
    readonly started: ReadStart | null;
  };
  readonly status: ReviewStatusRead;
  readonly listing: ReviewListing;
  readonly shownRevision: string | null;
  readonly pageIndex: number;
  readonly selectedKey: string | null;
  readonly action: ReviewAction;
  readonly notice: CloudFolderReviewNotice | null;
  readonly finished: ReviewOutcome | null;
  readonly applyStop: string | null;
  readonly rejectStop: string | null;
  readonly autoRefresh: { readonly tries: number; readonly lastFor: ReadyStatus | null };
}

export type CloudFolderReviewEvent =
  | { readonly kind: 'unbound' }
  | { readonly kind: 'read-started'; readonly asked: number; readonly liveRevision: string | null }
  | {
      readonly kind: 'status-answered';
      readonly asked: number;
      readonly result: CloudFolderReviewStatusResult;
    }
  | {
      readonly kind: 'page-answered';
      readonly revision: string;
      readonly cursor: string | null;
      readonly result: CloudFolderReviewPageResult;
    }
  | { readonly kind: 'more-asked' }
  | { readonly kind: 'page-chosen'; readonly index: number }
  | { readonly kind: 'entry-chosen'; readonly key: string | null }
  | { readonly kind: 'refresh-started'; readonly automatic: boolean }
  | {
      readonly kind: 'refresh-answered';
      readonly automatic: boolean;
      readonly result: CloudFolderReviewResult;
    }
  | { readonly kind: 'rebuild-not-needed' }
  | { readonly kind: 'keep-started' }
  | { readonly kind: 'keep-answered'; readonly result: CloudFolderReviewKeepPausedResult }
  | { readonly kind: 'apply-started' }
  | {
      readonly kind: 'apply-answered';
      readonly revision: string;
      readonly result: CloudFolderReviewResult;
    }
  | { readonly kind: 'reject-chosen' }
  | { readonly kind: 'reject-dismissed' }
  | { readonly kind: 'reject-started' }
  | {
      readonly kind: 'reject-answered';
      readonly revision: string;
      readonly result: CloudFolderReviewResult;
    }
  | { readonly kind: 'reject-stop-dismissed' }
  | { readonly kind: 'resume-started' }
  | { readonly kind: 'resume-answered'; readonly result: CloudFolderReviewResult }
  | { readonly kind: 'revision-acknowledged'; readonly revision: string };

export const INITIAL_CLOUD_FOLDER_REVIEW: CloudFolderReviewState = {
  read: { asked: 0, answered: -1, started: null },
  status: { kind: 'loading' },
  listing: { kind: 'none' },
  shownRevision: null,
  pageIndex: 0,
  selectedKey: null,
  action: { kind: 'idle' },
  notice: null,
  finished: null,
  applyStop: null,
  rejectStop: null,
  autoRefresh: { tries: 0, lastFor: null },
};

const REVIEW_MOVED_ON: ReadonlySet<CloudFolderReviewRefusal['reason']> = new Set([
  'stale-cursor',
  'invalid-cursor',
  'review-mismatch',
  'no-review',
  'wrong-binding',
  'not-bound',
  'stopping',
]);

function noticeOf(refusal: CloudFolderReviewRefusal, explained = false): CloudFolderReviewNotice {
  return { refusal, explained };
}

function askAgain(session: CloudFolderReviewState): CloudFolderReviewState {
  return { ...session, read: { ...session.read, asked: session.read.asked + 1 } };
}

function settle(session: CloudFolderReviewState, command: ReviewCommand): CloudFolderReviewState {
  return session.action.kind === 'running' && session.action.command === command
    ? { ...session, action: { kind: 'idle' } }
    : session;
}

function run(session: CloudFolderReviewState, command: ReviewCommand): CloudFolderReviewState {
  return { ...session, action: { kind: 'running', command } };
}

export function heldRevision(listing: ReviewListing): string | null {
  return listing.kind === 'listed' && (listing.pages.complete || listing.pages.entries.length > 0)
    ? listing.pages.revision
    : null;
}

function firstPage(revision: string): ReviewListing {
  return {
    kind: 'paging',
    pages: { revision, entries: [], next: null, complete: false, total: null },
    cursor: null,
  };
}

function sameStaleReason(
  a: CloudFolderReviewStaleReason,
  b: CloudFolderReviewStaleReason,
): boolean {
  return (
    a.code === b.code &&
    a.subject === b.subject &&
    (a.dependency === undefined ||
      b.dependency === undefined ||
      a.dependency.reason === b.dependency.reason)
  );
}

interface Freshness {
  readonly status: ReadyStatus | null;
  readonly review: CloudFolderReviewSummary | null;
  readonly freshness: CloudFolderReviewFreshness | null;
  readonly stale: boolean;
  readonly revisedTo: string | null;
  readonly fresh: boolean;
  readonly rejectable: boolean;
}

function freshnessOf(state: CloudFolderReviewState): Freshness {
  const status = state.status.kind === 'ready' ? state.status.status : null;
  const review = status?.review ?? null;
  const freshness = status?.freshness ?? null;
  const checked = freshness?.checked === true ? freshness : null;
  const stale =
    (state.notice?.refusal.staleReasons.length ?? 0) > 0 ||
    (review !== null && (review.stale === true || checked?.stale === true));
  const revisedTo =
    review !== null && state.shownRevision !== null && review.revision !== state.shownRevision
      ? review.revision
      : null;
  const fresh = review !== null && !stale && checked !== null && revisedTo === null;
  const rejectable =
    review !== null &&
    checked !== null &&
    revisedTo === null &&
    !(checked.stale && checked.reasons.length === 0) &&
    ![...checked.reasons, ...(state.notice?.refusal.staleReasons ?? [])].some(({ code }) =>
      cloudFolderReviewStaleBlocksReject(code),
    );
  return { status, review, freshness, stale, revisedTo, fresh, rejectable };
}

function withoutBlockedRejectConfirmation(state: CloudFolderReviewState): CloudFolderReviewState {
  return state.action.kind === 'confirming-reject' && !freshnessOf(state).rejectable
    ? { ...state, action: { kind: 'idle' } }
    : state;
}

export function canRunCommand(state: CloudFolderReviewState): boolean {
  return state.action.kind === 'idle';
}

export function canRefresh(state: CloudFolderReviewState): boolean {
  return state.action.kind !== 'running';
}

export function canChooseReject(state: CloudFolderReviewState): boolean {
  return canRunCommand(state) && freshnessOf(state).rejectable;
}

export function canConfirmReject(state: CloudFolderReviewState): boolean {
  return state.action.kind === 'confirming-reject';
}

function statusAnswered(
  session: CloudFolderReviewState,
  asked: number,
  result: CloudFolderReviewStatusResult,
): CloudFolderReviewState {
  const background = session.read.started?.background ?? true;
  const revision = result.ok ? (result.review?.revision ?? null) : null;
  const keep = background && revision !== null && revision === heldRevision(session.listing);
  const answered: CloudFolderReviewState = {
    ...session,
    read: { ...session.read, answered: asked },
    ...(keep ? {} : { selectedKey: null, pageIndex: 0 }),
  };
  if (!result.ok)
    return { ...answered, status: { kind: 'failed', refusal: result }, listing: { kind: 'none' } };
  const ready: CloudFolderReviewState = { ...answered, status: { kind: 'ready', status: result } };
  if (result.review === null) return { ...ready, listing: { kind: 'none' }, shownRevision: null };
  if (keep) return ready;
  return { ...ready, listing: firstPage(result.review.revision) };
}

function pageAnswered(
  session: CloudFolderReviewState,
  event: Extract<CloudFolderReviewEvent, { kind: 'page-answered' }>,
): CloudFolderReviewState {
  const listing = session.listing;
  if (
    listing.kind !== 'paging' ||
    listing.pages.revision !== event.revision ||
    listing.cursor !== event.cursor
  )
    return session;
  const { pages } = listing;
  const result = event.result;
  if (!result.ok) {
    if (REVIEW_MOVED_ON.has(result.reason))
      return askAgain({ ...session, listing: { kind: 'listed', pages }, notice: noticeOf(result) });
    return {
      ...session,
      listing: { kind: 'page-failed', pages, cursor: listing.cursor, refusal: result },
    };
  }
  const page = result.page;
  if (page.revision !== pages.revision || page.start !== pages.entries.length)
    return askAgain({ ...session, listing: { kind: 'listed', pages } });
  return {
    ...session,
    listing: {
      kind: 'listed',
      pages: {
        revision: pages.revision,
        entries: [...pages.entries, ...page.entries],
        next: page.next,
        complete: page.complete,
        total: page.totals.operations + page.totals.stagedChoices + page.totals.localEffects,
      },
    },
    shownRevision: session.shownRevision ?? pages.revision,
  };
}

function moreAsked(session: CloudFolderReviewState): CloudFolderReviewState {
  const listing = session.listing;
  if (listing.kind === 'page-failed')
    return {
      ...session,
      listing: { kind: 'paging', pages: listing.pages, cursor: listing.cursor },
    };
  if (listing.kind === 'listed' && !listing.pages.complete && listing.pages.next !== null)
    return {
      ...session,
      listing: { kind: 'paging', pages: listing.pages, cursor: listing.pages.next },
    };
  return session;
}

function refreshStarted(
  session: CloudFolderReviewState,
  automatic: boolean,
): CloudFolderReviewState {
  if (!canRefresh(session)) return session;
  const running = run(session, 'refreshing');
  if (!automatic) return { ...running, notice: null };
  return {
    ...running,
    autoRefresh: {
      ...session.autoRefresh,
      lastFor: session.status.kind === 'ready' ? session.status.status : null,
    },
  };
}

function refreshAnswered(
  session: CloudFolderReviewState,
  automatic: boolean,
  result: CloudFolderReviewResult,
): CloudFolderReviewState {
  const counted = automatic && (result.ok || result.reason !== 'settling');
  const settled = settle(
    counted
      ? {
          ...session,
          autoRefresh: { ...session.autoRefresh, tries: session.autoRefresh.tries + 1 },
        }
      : session,
    'refreshing',
  );
  if (!result.ok) {
    const noticed = { ...settled, notice: noticeOf(result) };
    return result.reason === 'settling' ? noticed : askAgain(noticed);
  }
  return askAgain({ ...settled, notice: null, finished: null, applyStop: null });
}

function startCommand(
  session: CloudFolderReviewState,
  command: ReviewCommand,
): CloudFolderReviewState {
  return {
    ...run(session, command),
    notice: null,
    ...(command === 'applying' || command === 'rejecting'
      ? { applyStop: null, rejectStop: null }
      : {}),
  };
}

function applyAnswered(
  session: CloudFolderReviewState,
  revision: string,
  result: CloudFolderReviewResult,
): CloudFolderReviewState {
  const settled = settle(session, 'applying');
  if (result.ok) return askAgain({ ...settled, finished: { outcome: 'applied', revision } });
  const refused: CloudFolderReviewState = {
    ...settled,
    notice: noticeOf(result),
    ...(result.reason === 'interrupted' ? { applyStop: result.message } : {}),
  };
  return result.reason === 'upgrade-required' || result.reason === 'settling'
    ? refused
    : askAgain(refused);
}

function rejectAnswered(
  session: CloudFolderReviewState,
  revision: string,
  result: CloudFolderReviewResult,
): CloudFolderReviewState {
  const settled = settle(session, 'rejecting');
  if (result.ok)
    return askAgain({
      ...settled,
      finished: { outcome: 'rejected', revision },
      selectedKey: null,
    });
  const refused: CloudFolderReviewState =
    result.reason === 'interrupted'
      ? { ...settled, rejectStop: result.message }
      : {
          ...settled,
          notice: noticeOf(
            result,
            result.reason === 'failed' &&
              (result.failureCode === undefined || result.failureCode === 'held'),
          ),
        };
  return result.reason === 'settling' ? refused : askAgain(refused);
}

function moveCloudFolderReview(
  session: CloudFolderReviewState,
  event: CloudFolderReviewEvent,
): CloudFolderReviewState {
  switch (event.kind) {
    case 'unbound':
      return { ...session, status: { kind: 'unbound' } };
    case 'read-started': {
      const started = session.read.started;
      const background =
        started === null ||
        (started.asked === event.asked && started.liveRevision === event.liveRevision);
      return {
        ...session,
        read: {
          ...session.read,
          started: { asked: event.asked, liveRevision: event.liveRevision, background },
        },
        ...(background ? {} : { status: { kind: 'loading' } as const }),
      };
    }
    case 'status-answered':
      return statusAnswered(session, event.asked, event.result);
    case 'page-answered':
      return pageAnswered(session, event);
    case 'more-asked':
      return moreAsked(session);
    case 'page-chosen':
      return { ...session, pageIndex: event.index };
    case 'entry-chosen':
      return { ...session, selectedKey: event.key };
    case 'refresh-started':
      return refreshStarted(session, event.automatic);
    case 'refresh-answered':
      return refreshAnswered(session, event.automatic, event.result);
    case 'rebuild-not-needed':
      return session.autoRefresh.tries === 0
        ? session
        : { ...session, autoRefresh: { ...session.autoRefresh, tries: 0 } };
    case 'keep-started':
      return canRunCommand(session) ? startCommand(session, 'keeping') : session;
    case 'keep-answered': {
      const settled = settle(session, 'keeping');
      return event.result.ok ? settled : { ...settled, notice: noticeOf(event.result) };
    }
    case 'apply-started':
      return canRunCommand(session) ? startCommand(session, 'applying') : session;
    case 'apply-answered':
      return applyAnswered(session, event.revision, event.result);
    case 'reject-chosen':
      return canChooseReject(session)
        ? { ...session, action: { kind: 'confirming-reject' } }
        : session;
    case 'reject-dismissed':
      return session.action.kind === 'confirming-reject'
        ? { ...session, action: { kind: 'idle' } }
        : session;
    case 'reject-started':
      return canConfirmReject(session) ? startCommand(session, 'rejecting') : session;
    case 'reject-answered':
      return rejectAnswered(session, event.revision, event.result);
    case 'reject-stop-dismissed':
      return session.rejectStop === null ? session : { ...session, rejectStop: null };
    case 'resume-started':
      return canRunCommand(session) ? startCommand(session, 'resuming') : session;
    case 'resume-answered': {
      const settled = settle(session, 'resuming');
      return event.result.ok ? settled : askAgain({ ...settled, notice: noticeOf(event.result) });
    }
    case 'revision-acknowledged':
      return { ...session, shownRevision: event.revision };
    default:
      return event satisfies never;
  }
}

export function transitionCloudFolderReview(
  state: CloudFolderReviewState,
  event: CloudFolderReviewEvent,
): CloudFolderReviewState {
  return withoutBlockedRejectConfirmation(moveCloudFolderReview(state, event));
}

export interface ReviewFacts {
  readonly status: ReadyStatus | null;
  readonly review: CloudFolderReviewSummary | null;
  readonly outcome: ReviewOutcome['outcome'] | null;
  readonly freshness: CloudFolderReviewFreshness | null;
  readonly stale: boolean;
  readonly warningReasons: readonly CloudFolderReviewStaleReason[];
  readonly specificRemedy: boolean;
  readonly revisedTo: string | null;
  readonly fresh: boolean;
  readonly applying: boolean;
  readonly needsRebuild: boolean;
}

export function reviewFacts(
  session: CloudFolderReviewState,
  safety: CloudFolderSafety,
): ReviewFacts {
  const { status, review, freshness, stale, revisedTo, fresh } = freshnessOf(session);
  const finished = session.finished;
  const outcome =
    finished !== null && (review === null || review.revision === finished.revision)
      ? finished.outcome
      : null;
  const warningReasons = [...(freshness?.checked === true ? freshness.reasons : [])];
  for (const reason of session.notice?.refusal.staleReasons ?? [])
    if (!warningReasons.some((current) => sameStaleReason(current, reason)))
      warningReasons.push(reason);
  const specificRemedy = warningReasons.some(
    (reason) => cloudFolderReviewStaleRemedy(reason.code) !== 'refresh',
  );
  const applying =
    (session.action.kind === 'running' && session.action.command === 'applying') ||
    safety.phase === 'applying';
  const needsRebuild =
    status !== null &&
    outcome === null &&
    ((review !== null && stale && !specificRemedy) ||
      (review === null && freshness?.checked === false && freshness.why === 'no-snapshot'));
  return {
    status,
    review,
    outcome,
    freshness,
    stale,
    warningReasons,
    specificRemedy,
    revisedTo,
    fresh,
    applying,
    needsRebuild,
  };
}

export type AutoRefreshStep = 'start' | 'reset' | 'wait';

export function autoRefreshStep(
  session: CloudFolderReviewState,
  facts: ReviewFacts,
): AutoRefreshStep {
  if (facts.status === null) return 'wait';
  if (!facts.needsRebuild) return session.autoRefresh.tries === 0 ? 'wait' : 'reset';
  if (
    session.action.kind === 'running' ||
    facts.applying ||
    session.read.answered !== session.read.asked ||
    session.autoRefresh.lastFor === facts.status ||
    session.autoRefresh.tries >= AUTO_REFRESH_LIMIT
  )
    return 'wait';
  return 'start';
}

export type CloudFolderReviewLabel =
  | 'loading'
  | 'unbound'
  | 'failed'
  | 'no-review'
  | 'applied'
  | 'rejected'
  | ReviewCommand
  | 'confirming-reject'
  | 'revised'
  | 'stale'
  | 'ready';

export function cloudFolderReviewLabel(
  session: CloudFolderReviewState,
  facts: ReviewFacts,
): CloudFolderReviewLabel {
  if (session.action.kind === 'running') return session.action.command;
  if (session.action.kind === 'confirming-reject') return 'confirming-reject';
  if (session.status.kind !== 'ready') return session.status.kind;
  if (facts.outcome !== null) return facts.outcome;
  if (facts.review === null) return 'no-review';
  if (facts.revisedTo !== null) return 'revised';
  if (facts.stale) return 'stale';
  return 'ready';
}
