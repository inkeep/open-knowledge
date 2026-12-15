import type {
  CloudFolderReviewCounts,
  CloudFolderReviewEntry,
  CloudFolderReviewPageResult,
  CloudFolderReviewRefusal,
  CloudFolderReviewStatusResult,
  CloudFolderReviewSummary,
  CloudFolderSafety,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test } from 'vitest';
import {
  AUTO_REFRESH_LIMIT,
  autoRefreshStep,
  type CloudFolderReviewEvent,
  type CloudFolderReviewState,
  canChooseReject,
  canConfirmReject,
  cloudFolderReviewLabel,
  INITIAL_CLOUD_FOLDER_REVIEW,
  type ReadyStatus,
  type ReviewAction,
  type ReviewCommand,
  reviewFacts,
  transitionCloudFolderReview,
} from './cloud-folder-review-state';

const REVISION = 'a'.repeat(64);
const NEXT = 'b'.repeat(64);

const COUNTS: CloudFolderReviewCounts = {
  affected: 1,
  deleted: 0,
  byClass: { additions: 1, edits: 0, renames: 0, deletions: 0 },
  byLane: {
    document: { additions: 1, edits: 0, renames: 0, deletions: 0 },
    asset: { additions: 0, edits: 0, renames: 0, deletions: 0 },
  },
  relatedEdits: 0,
  outsideBinding: 0,
  operations: 1,
  stagedChoices: 0,
  localEffects: { restores: 0, replacements: 0, renames: 0, deletions: 0 },
};

const SAFETY: CloudFolderSafety = {
  bindingId: 'binding-1',
  generation: 7,
  phase: 'paused',
  holds: [],
  rescanRequired: false,
};

function summary(over: Partial<CloudFolderReviewSummary> = {}): CloudFolderReviewSummary {
  return {
    reviewId: 'review-1',
    revision: REVISION,
    sequence: 1,
    createdAtMs: 1,
    detectorVersion: 1,
    counts: COUNTS,
    zeroChange: false,
    dependenciesPending: false,
    keptPausedAtMs: null,
    stale: false,
    ...over,
  };
}

function ready(over: Partial<ReadyStatus> = {}): ReadyStatus {
  return {
    ok: true,
    status: SAFETY,
    review: summary(),
    freshness: { checked: true, stale: false, reasons: [] },
    settling: null,
    history: [],
    ...over,
  };
}

const STALE_STATUS = ready({
  review: summary({ stale: true }),
  freshness: {
    checked: true,
    stale: true,
    reasons: [{ code: 'local-changed', subject: 'notes/a.md' }],
  },
});

const GONE_FROM_CLOUD = ready({
  review: summary({ stale: true }),
  freshness: {
    checked: true,
    stale: true,
    reasons: ['m1', 'm2', 'm3', 'm4'].map((name) => ({
      code: 'cloud-unobserved' as const,
      subject: `doc:old/${name}`,
    })),
  },
});

function refusal(
  reason: CloudFolderReviewRefusal['reason'],
  over: Partial<CloudFolderReviewRefusal> = {},
): CloudFolderReviewRefusal {
  return {
    ok: false,
    reason,
    message: `refused: ${reason}`,
    status: null,
    review: null,
    staleReasons: [],
    missingVariants: [],
    ...over,
  };
}

function entry(id: string): CloudFolderReviewEntry {
  return {
    kind: 'operation',
    value: {
      operationId: id,
      kind: 'create',
      lane: 'document',
      itemId: null,
      sourcePath: null,
      destinationPath: `notes/${id}.md`,
      localPresence: { kind: 'present', digest: 'd' },
      intendedDigest: 'd',
      expectedCloud: [],
      dependsOn: [],
      derived: false,
      outsideBinding: false,
      conflictId: null,
    },
  };
}

function pageResult(
  entries: readonly CloudFolderReviewEntry[],
  start: number,
  total: number,
  revision = REVISION,
): CloudFolderReviewPageResult {
  const complete = start + entries.length === total;
  return {
    ok: true,
    status: SAFETY,
    review: summary({ revision }),
    page: {
      reviewId: 'review-1',
      revision,
      sequence: 1,
      counts: COUNTS,
      totals: { operations: total, stagedChoices: 0, localEffects: 0 },
      start,
      entries,
      next: complete ? null : `${revision}:${start + entries.length}`,
      complete,
    },
  };
}

function play(
  events: readonly CloudFolderReviewEvent[],
  from = INITIAL_CLOUD_FOLDER_REVIEW,
): CloudFolderReviewState {
  return events.reduce(transitionCloudFolderReview, from);
}

function opened(status: CloudFolderReviewStatusResult = ready()): CloudFolderReviewState {
  return play([
    { kind: 'read-started', asked: 0, liveRevision: REVISION },
    { kind: 'status-answered', asked: 0, result: status },
  ]);
}

function listed(status: CloudFolderReviewStatusResult = ready()): CloudFolderReviewState {
  return transitionCloudFolderReview(opened(status), {
    kind: 'page-answered',
    revision: REVISION,
    cursor: null,
    result: pageResult([entry('one')], 0, 2),
  });
}

describe('which command may start from which action', () => {
  const ACTIONS = {
    idle: { kind: 'idle' },
    'confirming-reject': { kind: 'confirming-reject' },
    refreshing: { kind: 'running', command: 'refreshing' },
    applying: { kind: 'running', command: 'applying' },
    rejecting: { kind: 'running', command: 'rejecting' },
  } as const satisfies Record<string, ReviewAction>;

  const EVENTS = {
    'check again': { kind: 'refresh-started', automatic: false },
    'automatic rebuild': { kind: 'refresh-started', automatic: true },
    'keep paused': { kind: 'keep-started' },
    apply: { kind: 'apply-started' },
    'reject chosen': { kind: 'reject-chosen' },
    'reject dismissed': { kind: 'reject-dismissed' },
    'reject confirmed': { kind: 'reject-started' },
    resume: { kind: 'resume-started' },
    'revision acknowledged': { kind: 'revision-acknowledged', revision: NEXT },
  } as const satisfies Record<string, CloudFolderReviewEvent>;

  const running = (command: ReviewCommand): ReviewAction => ({ kind: 'running', command });

  const TABLE: Record<keyof typeof ACTIONS, Record<keyof typeof EVENTS, ReviewAction>> = {
    idle: {
      'check again': running('refreshing'),
      'automatic rebuild': running('refreshing'),
      'keep paused': running('keeping'),
      apply: running('applying'),
      'reject chosen': { kind: 'confirming-reject' },
      'reject dismissed': { kind: 'idle' },
      'reject confirmed': { kind: 'idle' },
      resume: running('resuming'),
      'revision acknowledged': { kind: 'idle' },
    },
    'confirming-reject': {
      'check again': running('refreshing'),
      'automatic rebuild': running('refreshing'),
      'keep paused': { kind: 'confirming-reject' },
      apply: { kind: 'confirming-reject' },
      'reject chosen': { kind: 'confirming-reject' },
      'reject dismissed': { kind: 'idle' },
      'reject confirmed': running('rejecting'),
      resume: { kind: 'confirming-reject' },
      'revision acknowledged': { kind: 'idle' },
    },
    refreshing: {
      'check again': ACTIONS.refreshing,
      'automatic rebuild': ACTIONS.refreshing,
      'keep paused': ACTIONS.refreshing,
      apply: ACTIONS.refreshing,
      'reject chosen': ACTIONS.refreshing,
      'reject dismissed': ACTIONS.refreshing,
      'reject confirmed': ACTIONS.refreshing,
      resume: ACTIONS.refreshing,
      'revision acknowledged': ACTIONS.refreshing,
    },
    applying: {
      'check again': ACTIONS.applying,
      'automatic rebuild': ACTIONS.applying,
      'keep paused': ACTIONS.applying,
      apply: ACTIONS.applying,
      'reject chosen': ACTIONS.applying,
      'reject dismissed': ACTIONS.applying,
      'reject confirmed': ACTIONS.applying,
      resume: ACTIONS.applying,
      'revision acknowledged': ACTIONS.applying,
    },
    rejecting: {
      'check again': ACTIONS.rejecting,
      'automatic rebuild': ACTIONS.rejecting,
      'keep paused': ACTIONS.rejecting,
      apply: ACTIONS.rejecting,
      'reject chosen': ACTIONS.rejecting,
      'reject dismissed': ACTIONS.rejecting,
      'reject confirmed': ACTIONS.rejecting,
      resume: ACTIONS.rejecting,
      'revision acknowledged': ACTIONS.rejecting,
    },
  };

  const cells = (Object.keys(ACTIONS) as (keyof typeof ACTIONS)[]).flatMap((action) =>
    (Object.keys(EVENTS) as (keyof typeof EVENTS)[]).map((event) => [action, event] as const),
  );
  test.each(cells)('%s on %s', (action, event) => {
    const session: CloudFolderReviewState = { ...listed(), action: ACTIONS[action] };
    expect(transitionCloudFolderReview(session, EVENTS[event]).action).toEqual(
      TABLE[action][event],
    );
  });

  test('starting a command clears the last notice, and Apply and Reject also clear their stop messages', () => {
    const noticed: CloudFolderReviewState = {
      ...listed(),
      notice: { refusal: refusal('busy'), explained: false },
      applyStop: 'apply stopped',
      rejectStop: 'reject stopped',
    };
    const kept = transitionCloudFolderReview(noticed, { kind: 'keep-started' });
    expect([kept.notice, kept.applyStop, kept.rejectStop]).toEqual([
      null,
      'apply stopped',
      'reject stopped',
    ]);
    const applying = transitionCloudFolderReview(noticed, { kind: 'apply-started' });
    expect([applying.notice, applying.applyStop, applying.rejectStop]).toEqual([null, null, null]);
    const automatic = transitionCloudFolderReview(noticed, {
      kind: 'refresh-started',
      automatic: true,
    });
    expect(automatic.notice).toEqual(noticed.notice);
    expect(
      transitionCloudFolderReview(noticed, { kind: 'refresh-started', automatic: false }).notice,
    ).toBe(null);
  });
});

describe('what each answer leaves behind', () => {
  const settled = (session: CloudFolderReviewState, event: CloudFolderReviewEvent) => {
    const next = transitionCloudFolderReview(session, event);
    return {
      action: next.action.kind,
      notice: next.notice?.refusal.reason ?? null,
      explained: next.notice?.explained ?? null,
      finished: next.finished?.outcome ?? null,
      applyStop: next.applyStop,
      rejectStop: next.rejectStop,
      rereads: next.read.asked - session.read.asked,
      tries: next.autoRefresh.tries,
    };
  };
  const base = listed();
  const refreshing: CloudFolderReviewState = {
    ...base,
    action: { kind: 'running', command: 'refreshing' },
  };
  const applying: CloudFolderReviewState = {
    ...base,
    action: { kind: 'running', command: 'applying' },
  };
  const rejecting: CloudFolderReviewState = {
    ...base,
    action: { kind: 'running', command: 'rejecting' },
  };
  const resuming: CloudFolderReviewState = {
    ...base,
    action: { kind: 'running', command: 'resuming' },
  };
  const keeping: CloudFolderReviewState = {
    ...base,
    action: { kind: 'running', command: 'keeping' },
  };
  const ok = { ok: true, status: SAFETY, review: null } as const;
  const idle = {
    action: 'idle',
    notice: null,
    explained: null,
    finished: null,
    applyStop: null,
    rejectStop: null,
    rereads: 0,
    tries: 0,
  };

  test.each([
    [
      'a rebuild',
      refreshing,
      { kind: 'refresh-answered', automatic: false, result: ok },
      { rereads: 1 },
    ],
    [
      'an automatic rebuild',
      refreshing,
      { kind: 'refresh-answered', automatic: true, result: ok },
      { rereads: 1, tries: 1 },
    ],
    [
      'an automatic rebuild held by local activity',
      refreshing,
      { kind: 'refresh-answered', automatic: true, result: refusal('settling') },
      { notice: 'settling', explained: false },
    ],
    [
      'an automatic rebuild that is refused',
      refreshing,
      { kind: 'refresh-answered', automatic: true, result: refusal('busy') },
      { notice: 'busy', explained: false, rereads: 1, tries: 1 },
    ],
    [
      'an apply',
      applying,
      { kind: 'apply-answered', revision: REVISION, result: ok },
      { finished: 'applied', rereads: 1 },
    ],
    [
      'an apply that stops partway',
      applying,
      { kind: 'apply-answered', revision: REVISION, result: refusal('interrupted') },
      { notice: 'interrupted', explained: false, applyStop: 'refused: interrupted', rereads: 1 },
    ],
    [
      'an apply the cloud cannot carry out yet',
      applying,
      { kind: 'apply-answered', revision: REVISION, result: refusal('upgrade-required') },
      { notice: 'upgrade-required', explained: false },
    ],
    [
      'an apply held by local activity',
      applying,
      { kind: 'apply-answered', revision: REVISION, result: refusal('settling') },
      { notice: 'settling', explained: false },
    ],
    [
      'a reject',
      rejecting,
      { kind: 'reject-answered', revision: REVISION, result: ok },
      { finished: 'rejected', rereads: 1 },
    ],
    [
      'a reject that stops partway',
      rejecting,
      { kind: 'reject-answered', revision: REVISION, result: refusal('interrupted') },
      { rejectStop: 'refused: interrupted', rereads: 1 },
    ],
    [
      'a reject held by the folder',
      rejecting,
      {
        kind: 'reject-answered',
        revision: REVISION,
        result: refusal('failed', { failureCode: 'held' }),
      },
      { notice: 'failed', explained: true, rereads: 1 },
    ],
    [
      'a reject that failed with a known cause',
      rejecting,
      {
        kind: 'reject-answered',
        revision: REVISION,
        result: refusal('failed', { failureCode: 'check-failed' }),
      },
      { notice: 'failed', explained: false, rereads: 1 },
    ],
    [
      'a reject held by local activity',
      rejecting,
      { kind: 'reject-answered', revision: REVISION, result: refusal('settling') },
      { notice: 'settling', explained: false },
    ],
    ['a resume', resuming, { kind: 'resume-answered', result: ok }, {}],
    [
      'a refused resume',
      resuming,
      { kind: 'resume-answered', result: refusal('review-stale') },
      { notice: 'review-stale', explained: false, rereads: 1 },
    ],
    ['a keep paused', keeping, { kind: 'keep-answered', result: { ...ok, keptPausedAtMs: 5 } }, {}],
    [
      'a refused keep paused',
      keeping,
      { kind: 'keep-answered', result: refusal('stale') },
      { notice: 'stale', explained: false },
    ],
  ] as const)('%s', (_name, from, event, expected) => {
    expect(settled(from, event)).toEqual({ ...idle, ...expected });
  });

  test('a successful rebuild forgets the last outcome and stop message', () => {
    const after: CloudFolderReviewState = {
      ...refreshing,
      finished: { outcome: 'rejected', revision: REVISION },
      applyStop: 'stopped',
    };
    const next = transitionCloudFolderReview(after, {
      kind: 'refresh-answered',
      automatic: false,
      result: { ok: true, status: SAFETY, review: null },
    });
    expect([next.finished, next.applyStop]).toEqual([null, null]);
  });

  test('a successful reject closes the details it was showing', () => {
    const shown = transitionCloudFolderReview(rejecting, { kind: 'entry-chosen', key: 'op-1' });
    expect(
      transitionCloudFolderReview(shown, {
        kind: 'reject-answered',
        revision: REVISION,
        result: { ok: true, status: SAFETY, review: null },
      }).selectedKey,
    ).toBeNull();
  });
});

describe('reading the review status', () => {
  test('the first read and a read for a newer review show loading; a read for folder activity keeps what is shown', () => {
    const first = transitionCloudFolderReview(INITIAL_CLOUD_FOLDER_REVIEW, {
      kind: 'read-started',
      asked: 0,
      liveRevision: REVISION,
    });
    expect(first.status.kind).toBe('loading');
    const shown = listed();
    expect(
      transitionCloudFolderReview(shown, { kind: 'read-started', asked: 0, liveRevision: REVISION })
        .status.kind,
    ).toBe('ready');
    expect(
      transitionCloudFolderReview(shown, { kind: 'read-started', asked: 0, liveRevision: NEXT })
        .status.kind,
    ).toBe('loading');
    expect(
      transitionCloudFolderReview(shown, { kind: 'read-started', asked: 1, liveRevision: REVISION })
        .status.kind,
    ).toBe('loading');
  });

  test('a background read of the same review keeps the loaded list, the page and the open details', () => {
    const shown = play(
      [
        { kind: 'page-chosen', index: 1 },
        { kind: 'entry-chosen', key: 'op-one' },
        { kind: 'read-started', asked: 0, liveRevision: REVISION },
        { kind: 'status-answered', asked: 0, result: ready() },
      ],
      listed(),
    );
    expect(shown.listing.kind).toBe('listed');
    expect([shown.pageIndex, shown.selectedKey]).toEqual([1, 'op-one']);
  });

  test('a read that brings a newer review starts its list again from the first page', () => {
    const next = play(
      [
        { kind: 'entry-chosen', key: 'op-one' },
        { kind: 'read-started', asked: 0, liveRevision: NEXT },
        {
          kind: 'status-answered',
          asked: 0,
          result: ready({ review: summary({ revision: NEXT }) }),
        },
      ],
      listed(),
    );
    expect(next.listing).toEqual({
      kind: 'paging',
      pages: { revision: NEXT, entries: [], next: null, complete: false, total: null },
      cursor: null,
    });
    expect([next.pageIndex, next.selectedKey]).toEqual([0, null]);
  });

  test('a refused read drops the list, and a read with no review forgets the revision shown', () => {
    const refused = play(
      [
        { kind: 'read-started', asked: 1, liveRevision: REVISION },
        { kind: 'status-answered', asked: 1, result: refusal('busy') },
      ],
      listed(),
    );
    expect([refused.status.kind, refused.listing.kind, refused.read.answered]).toEqual([
      'failed',
      'none',
      1,
    ]);
    const none = play(
      [
        { kind: 'read-started', asked: 0, liveRevision: null },
        { kind: 'status-answered', asked: 0, result: ready({ review: null }) },
      ],
      listed(),
    );
    expect([none.listing.kind, none.shownRevision]).toEqual(['none', null]);
  });

  test('a folder with no binding says so without reading', () => {
    expect(
      transitionCloudFolderReview(INITIAL_CLOUD_FOLDER_REVIEW, { kind: 'unbound' }).status,
    ).toEqual({
      kind: 'unbound',
    });
  });
});

describe('loading the list page by page', () => {
  test('pages append in order, and the first one marks the revision as shown', () => {
    const first = listed();
    expect(first.listing).toEqual({
      kind: 'listed',
      pages: {
        revision: REVISION,
        entries: [entry('one')],
        next: `${REVISION}:1`,
        complete: false,
        total: 2,
      },
    });
    expect(first.shownRevision).toBe(REVISION);
    const more = transitionCloudFolderReview(first, { kind: 'more-asked' });
    expect(more.listing).toMatchObject({ kind: 'paging', cursor: `${REVISION}:1` });
    const both = transitionCloudFolderReview(more, {
      kind: 'page-answered',
      revision: REVISION,
      cursor: `${REVISION}:1`,
      result: pageResult([entry('two')], 1, 2),
    });
    expect(both.listing).toMatchObject({
      kind: 'listed',
      pages: { entries: [entry('one'), entry('two')], complete: true, next: null },
    });
    expect(transitionCloudFolderReview(both, { kind: 'more-asked' })).toBe(both);
  });

  test('an answer for a page nobody is waiting for changes nothing', () => {
    const waiting = opened();
    expect(
      transitionCloudFolderReview(waiting, {
        kind: 'page-answered',
        revision: NEXT,
        cursor: null,
        result: pageResult([entry('one')], 0, 1, NEXT),
      }),
    ).toBe(waiting);
  });

  test('a failed page keeps what loaded, and Try again asks for the same page', () => {
    const failed = transitionCloudFolderReview(opened(), {
      kind: 'page-answered',
      revision: REVISION,
      cursor: null,
      result: refusal('busy'),
    });
    expect(failed.listing).toMatchObject({
      kind: 'page-failed',
      cursor: null,
      pages: { entries: [] },
    });
    expect(transitionCloudFolderReview(failed, { kind: 'more-asked' }).listing).toMatchObject({
      kind: 'paging',
      cursor: null,
    });
  });

  test('a lost cursor or a page out of step rereads the status instead of guessing', () => {
    const lost = transitionCloudFolderReview(opened(), {
      kind: 'page-answered',
      revision: REVISION,
      cursor: null,
      result: refusal('stale-cursor'),
    });
    expect([lost.listing.kind, lost.notice?.refusal.reason, lost.read.asked]).toEqual([
      'listed',
      'stale-cursor',
      1,
    ]);
    const skewed = transitionCloudFolderReview(opened(), {
      kind: 'page-answered',
      revision: REVISION,
      cursor: null,
      result: pageResult([entry('two')], 1, 2),
    });
    expect([skewed.listing.kind, skewed.notice, skewed.read.asked]).toEqual(['listed', null, 1]);
  });
});

describe('when a stale review rebuilds on its own', () => {
  const staleShown = (over: Partial<CloudFolderReviewState> = {}): CloudFolderReviewState => ({
    ...opened(STALE_STATUS),
    ...over,
  });

  test('it starts once per status read, while nothing else runs and the read is current', () => {
    const session = staleShown();
    expect(autoRefreshStep(session, reviewFacts(session, SAFETY))).toBe('start');
    const started = transitionCloudFolderReview(session, {
      kind: 'refresh-started',
      automatic: true,
    });
    expect(autoRefreshStep(started, reviewFacts(started, SAFETY))).toBe('wait');
    const answered = transitionCloudFolderReview(started, {
      kind: 'refresh-answered',
      automatic: true,
      result: refusal('settling'),
    });
    expect(autoRefreshStep(answered, reviewFacts(answered, SAFETY))).toBe('wait');
  });

  test(`it stops after ${AUTO_REFRESH_LIMIT} tries and starts counting again once the review is current`, () => {
    const spent = staleShown({ autoRefresh: { tries: AUTO_REFRESH_LIMIT, lastFor: null } });
    expect(autoRefreshStep(spent, reviewFacts(spent, SAFETY))).toBe('wait');
    const current = { ...opened(), autoRefresh: { tries: AUTO_REFRESH_LIMIT, lastFor: null } };
    expect(autoRefreshStep(current, reviewFacts(current, SAFETY))).toBe('reset');
    expect(
      transitionCloudFolderReview(current, { kind: 'rebuild-not-needed' }).autoRefresh.tries,
    ).toBe(0);
  });

  test('it waits while changes are being applied, while a read is pending, or when the reason needs a file fixed', () => {
    const applyingFolder = staleShown();
    expect(
      autoRefreshStep(
        applyingFolder,
        reviewFacts(applyingFolder, { ...SAFETY, phase: 'applying' }),
      ),
    ).toBe('wait');
    const pending = staleShown({ read: { asked: 1, answered: 0, started: null } });
    expect(autoRefreshStep(pending, reviewFacts(pending, SAFETY))).toBe('wait');
    const repair = opened(
      ready({
        review: summary({ stale: true }),
        freshness: {
          checked: true,
          stale: true,
          reasons: [{ code: 'local-unreadable', subject: 'notes/a.md' }],
        },
      }),
    );
    expect(reviewFacts(repair, SAFETY).specificRemedy).toBe(true);
    expect(autoRefreshStep(repair, reviewFacts(repair, SAFETY))).toBe('wait');
  });

  test('a folder with no snapshot yet rebuilds too', () => {
    const none = opened(ready({ review: null, freshness: { checked: false, why: 'no-snapshot' } }));
    expect(reviewFacts(none, SAFETY).needsRebuild).toBe(true);
  });
});

describe('what the dialog derives', () => {
  test('a review that changed since it was shown cannot be acted on until it is acknowledged', () => {
    const revised = play(
      [
        { kind: 'read-started', asked: 0, liveRevision: NEXT },
        {
          kind: 'status-answered',
          asked: 0,
          result: ready({ review: summary({ revision: NEXT }) }),
        },
      ],
      listed(),
    );
    expect(reviewFacts(revised, SAFETY)).toMatchObject({ revisedTo: NEXT, fresh: false });
    const acknowledged = transitionCloudFolderReview(revised, {
      kind: 'revision-acknowledged',
      revision: NEXT,
    });
    expect(reviewFacts(acknowledged, SAFETY)).toMatchObject({ revisedTo: null, fresh: true });
  });

  test('stale reasons from a refusal join the checked ones without repeating', () => {
    const reason = { code: 'local-changed', subject: 'notes/a.md' } as const;
    const session: CloudFolderReviewState = {
      ...opened(STALE_STATUS),
      notice: {
        refusal: refusal('review-stale', {
          staleReasons: [reason, { code: 'cloud-unobserved', subject: 'notes/b.md' }],
        }),
        explained: false,
      },
    };
    expect(reviewFacts(session, SAFETY).warningReasons).toEqual([
      reason,
      { code: 'cloud-unobserved', subject: 'notes/b.md' },
    ]);
  });

  test('the outcome holds only for the review it was reached on', () => {
    const rejected: CloudFolderReviewState = {
      ...listed(),
      finished: { outcome: 'rejected', revision: REVISION },
    };
    expect(reviewFacts(rejected, SAFETY).outcome).toBe('rejected');
    const newer = play(
      [
        { kind: 'read-started', asked: 0, liveRevision: NEXT },
        {
          kind: 'status-answered',
          asked: 0,
          result: ready({ review: summary({ revision: NEXT }) }),
        },
      ],
      rejected,
    );
    expect(reviewFacts(newer, SAFETY).outcome).toBeNull();
  });

  test('the state label says what the dialog is doing', () => {
    const label = (session: CloudFolderReviewState, safety = SAFETY) =>
      cloudFolderReviewLabel(session, reviewFacts(session, safety));
    expect(label(INITIAL_CLOUD_FOLDER_REVIEW)).toBe('loading');
    expect(label(listed())).toBe('ready');
    expect(label(opened(STALE_STATUS))).toBe('stale');
    expect(label({ ...listed(), action: { kind: 'confirming-reject' } })).toBe('confirming-reject');
    expect(label({ ...listed(), action: { kind: 'running', command: 'applying' } })).toBe(
      'applying',
    );
    expect(label(opened(ready({ review: null })))).toBe('no-review');
  });
});

describe('a Reject confirmation lasts only while the review it confirms can still be rejected', () => {
  const confirming = (status: CloudFolderReviewStatusResult = ready()): CloudFolderReviewState => ({
    ...listed(status),
    action: { kind: 'confirming-reject' },
  });
  const STALE_FOR_A_FILE = ready({
    review: summary({ stale: true }),
    freshness: {
      checked: true,
      stale: true,
      reasons: [{ code: 'local-path-refused', subject: 'notes/a.md' }],
    },
  });

  test.each([
    ['a status read that shows the review needs a file fixed', STALE_FOR_A_FILE],
    ['a status read that fails', refusal('busy')],
    ['a status read with no review left', ready({ review: null })],
  ] as const)('%s closes it', (_name, result) => {
    const next = play(
      [
        { kind: 'read-started', asked: 0, liveRevision: REVISION },
        { kind: 'status-answered', asked: 0, result },
      ],
      confirming(),
    );
    expect(next.action).toEqual({ kind: 'idle' });
  });

  test('a read for a newer review closes it as soon as the read starts', () => {
    expect(
      transitionCloudFolderReview(confirming(), {
        kind: 'read-started',
        asked: 0,
        liveRevision: NEXT,
      }).action,
    ).toEqual({ kind: 'idle' });
  });

  test('a folder that loses its binding closes it', () => {
    expect(transitionCloudFolderReview(confirming(), { kind: 'unbound' }).action).toEqual({
      kind: 'idle',
    });
  });

  test('a background read that finds the review still fresh keeps it', () => {
    const next = play(
      [
        { kind: 'read-started', asked: 0, liveRevision: REVISION },
        { kind: 'status-answered', asked: 0, result: ready() },
      ],
      confirming(),
    );
    expect(next.action).toEqual({ kind: 'confirming-reject' });
  });

  test('a background read that finds only the cloud side stale keeps it', () => {
    const next = play(
      [
        { kind: 'read-started', asked: 0, liveRevision: REVISION },
        { kind: 'status-answered', asked: 0, result: GONE_FROM_CLOUD },
      ],
      confirming(),
    );
    expect(next.action).toEqual({ kind: 'confirming-reject' });
  });

  test('Reject cannot be chosen for a review whose folder side is stale', () => {
    const stale = opened(STALE_STATUS);
    expect(transitionCloudFolderReview(stale, { kind: 'reject-chosen' })).toBe(stale);
  });
});

describe('Reject is offered unless the folder side of the review is stale', () => {
  test('a review stale only on the cloud side, such as deletions of pages gone from the cloud, can be rejected but not applied', () => {
    const session = listed(GONE_FROM_CLOUD);

    expect(canChooseReject(session)).toBe(true);
    expect(reviewFacts(session, SAFETY).fresh).toBe(false);
    expect(canConfirmReject(transitionCloudFolderReview(session, { kind: 'reject-chosen' }))).toBe(
      true,
    );
  });

  test('a folder-side reason blocks Reject even beside cloud-side ones', () => {
    const session = listed(
      ready({
        review: summary({ stale: true }),
        freshness: {
          checked: true,
          stale: true,
          reasons: [
            { code: 'cloud-unobserved', subject: 'doc:old/m1' },
            { code: 'local-changed', subject: 'old/m2.md' },
          ],
        },
      }),
    );

    expect(canChooseReject(session)).toBe(false);
  });

  test('a review stale for a reason this app does not know cannot be rejected', () => {
    const session = listed(
      ready({
        review: summary({ stale: true }),
        freshness: { checked: true, stale: true, reasons: [] },
      }),
    );

    expect(canChooseReject(session)).toBe(false);
    expect(canConfirmReject(transitionCloudFolderReview(session, { kind: 'reject-chosen' }))).toBe(
      false,
    );
  });

  test('an apply refused for a cloud change leaves Reject available', () => {
    const session = play(
      [
        { kind: 'apply-started' },
        {
          kind: 'apply-answered',
          revision: REVISION,
          result: refusal('review-stale', {
            staleReasons: [{ code: 'cloud-version-changed', subject: 'document:a' }],
          }),
        },
      ],
      listed(),
    );

    expect(reviewFacts(session, SAFETY).fresh).toBe(false);
    expect(canChooseReject(session)).toBe(true);
  });
});

describe('a page refusal that means the review moved on', () => {
  test.each([
    'stale-cursor',
    'invalid-cursor',
    'review-mismatch',
    'no-review',
    'wrong-binding',
    'not-bound',
    'stopping',
  ] as const)('%s rereads the status instead of offering the same page again', (reason) => {
    const next = transitionCloudFolderReview(opened(), {
      kind: 'page-answered',
      revision: REVISION,
      cursor: null,
      result: refusal(reason),
    });
    expect([next.listing.kind, next.notice?.refusal.reason, next.read.asked]).toEqual([
      'listed',
      reason,
      1,
    ]);
  });
});

test('a page refusal the folder host can clear on its own keeps the page to try again', () => {
  const next = transitionCloudFolderReview(opened(), {
    kind: 'page-answered',
    revision: REVISION,
    cursor: null,
    result: refusal('busy'),
  });
  expect([next.listing.kind, next.read.asked]).toEqual(['page-failed', 0]);
});

test('Reject can be chosen and confirmed under the same condition the transitions use', () => {
  const fresh = listed();
  expect(canChooseReject(fresh)).toBe(true);
  const confirming = transitionCloudFolderReview(fresh, { kind: 'reject-chosen' });
  expect(canConfirmReject(confirming)).toBe(true);
  expect(canChooseReject(confirming)).toBe(false);
  expect(canChooseReject(opened(STALE_STATUS))).toBe(false);
});
