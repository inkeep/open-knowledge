import type {
  CloudFolderReviewBrief,
  CloudFolderReviewCounts,
  CloudFolderSafety,
  CloudFolderSettling,
  CloudFolderState,
  CloudFolderStuckDoc,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { beforeAll, describe, expect, test } from 'vitest';
import {
  folderRemovalChanges,
  holdCopy,
  holdDetailLines,
  safetyHolds,
  safetyNoticeHolds,
} from './cloud-folder-safety';
import { i18n } from './i18n';

beforeAll(() => {
  i18n.activate('en');
});

describe('cloud folder review copy', () => {
  test('a review held for a link names the folder that could not become a link', () => {
    expect(
      holdCopy({
        kind: 'bulk-review-required',
        since: 1,
        detail: { cause: 'link-held', path: 'notes' },
      }),
    ).toEqual({
      title: 'Changes are waiting for review',
      explanation:
        "notes became a link while it still held files that aren't synced. Nothing syncs until the changes are reviewed.",
      action: 'review-changes',
    });
  });

  test('a review held because the cloud folder still has pages says so and names the way out', () => {
    expect(
      holdCopy({
        kind: 'bulk-review-required',
        since: 1,
        detail: { cause: 'link-cloud-not-empty', path: 'notes' },
      }).explanation,
    ).toBe(
      "The cloud folder notes still has pages, so the link can't replace it. Move or delete those pages, or remove the link, then choose Apply changes.",
    );
  });

  test.each([
    [
      'bulk-change',
      { cause: 'bulk-change' },
      'Many files in this folder were deleted or edited at once. Nothing syncs until you review them.',
    ],
    [
      'staged-choices',
      { cause: 'staged-choices' },
      'Conflict choices you made while sync was paused need to be applied. Nothing syncs until you review them.',
    ],
    [
      'an unknown cause',
      { cause: 'something-new' },
      'Nothing syncs until these changes are reviewed.',
    ],
    ['no cause', {}, 'Nothing syncs until these changes are reviewed.'],
    [
      'a link cause without a path',
      { cause: 'link-held' },
      'Nothing syncs until these changes are reviewed.',
    ],
  ])('a review held for %s explains that cause', (_case, detail, explanation) => {
    const copy = holdCopy({ kind: 'bulk-review-required', since: 1, detail });
    expect(copy.explanation).toBe(explanation);
    expect(copy.title).toBe('Changes are waiting for review');
    expect(copy.action).toBe('review-changes');
  });
});

const SETTLED: CloudFolderSettling = {
  phase: 'settled',
  generation: 1,
  outboundOpen: true,
  waitingSinceMs: null,
  activePath: null,
  pendingRelevance: 0,
  rescanRequired: false,
  hintCount: 0,
};

const NO_CLASS_CHANGES = { additions: 0, edits: 0, renames: 0, deletions: 0 };

const EMPTY_COUNTS: CloudFolderReviewCounts = {
  affected: 0,
  deleted: 0,
  byClass: NO_CLASS_CHANGES,
  byLane: { document: NO_CLASS_CHANGES, asset: NO_CLASS_CHANGES },
  relatedEdits: 0,
  outsideBinding: 0,
  operations: 0,
  stagedChoices: 0,
  localEffects: { restores: 0, replacements: 0, renames: 0, deletions: 0 },
};

function review(
  counts: Partial<CloudFolderReviewCounts>,
  zeroChange: boolean,
): CloudFolderReviewBrief {
  return {
    reviewId: 'review-1',
    revision: 'revision-1',
    sequence: 1,
    counts: { ...EMPTY_COUNTS, ...counts },
    stale: false,
    zeroChange,
  };
}

function safety(overrides: Partial<CloudFolderSafety> = {}): CloudFolderSafety {
  return {
    bindingId: 'binding-1',
    generation: 1,
    phase: 'ready',
    holds: [],
    rescanRequired: false,
    ...overrides,
  };
}

const STUCK: CloudFolderStuckDoc = {
  incidentId: 'incident-1',
  documentPath: 'notes/plan',
  relPath: 'notes/plan.md',
  reason: 'conflict',
  owner: 'user',
  shape: 'both-modified',
  detail: null,
  attempts: 1,
  since: 1,
  nextRetryAt: null,
};

function folder(overrides: Partial<CloudFolderState> = {}): CloudFolderState {
  return {
    projectUrl: 'https://cloud.example/brains/field-notes',
    folder: '/Users/someone/Field notes',
    phase: 'up-to-date',
    pauseReason: null,
    safety: safety(),
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('what removing a synced folder says about changes that have not synced', () => {
  test.each<[string, CloudFolderState]>([
    ['sync is up to date', folder()],
    ['local activity has settled', folder({ safety: safety({ settling: SETTLED }) })],
    ['no local activity was reported', folder({ safety: safety({ settling: null }) })],
    [
      'a finished review left no changes',
      folder({ safety: safety({ review: review({}, true), pendingOutcomeCount: 0 }) }),
    ],
  ])('nothing is waiting when %s', (_case, state) => {
    expect(folderRemovalChanges(state)).toBe('nothing-waiting');
  });

  test.each<[string, CloudFolderState]>([
    ['a file cannot sync', folder({ stuck: [STUCK] })],
    [
      'sent operations have no recorded outcome',
      folder({ safety: safety({ pendingOutcomeCount: 1 }) }),
    ],
    [
      'conflict choices are staged and not applied',
      folder({ safety: safety({ review: review({ stagedChoices: 1 }, true) }) }),
    ],
    [
      'a review holds a local change',
      folder({
        safety: safety({
          review: review({ localEffects: { ...EMPTY_COUNTS.localEffects, restores: 1 } }, false),
        }),
      }),
    ],
    ['sync is starting', folder({ phase: 'starting' })],
    ['sync is downloading', folder({ phase: 'downloading', progress: { done: 1, total: 4 } })],
    ['sync is offline', folder({ phase: 'offline', reachable: false })],
    ['sync is paused', folder({ phase: 'paused', pauseReason: 'signed-out' })],
    ['sync failed', folder({ phase: 'error', lastError: 'failed' })],
    ['there is no safety record', folder({ safety: undefined })],
    ['the safety record is empty', folder({ safety: null })],
    ['the folder is being checked', folder({ safety: safety({ phase: 'checking' }) })],
    ['local changes are settling', folder({ safety: safety({ phase: 'settling' }) })],
    ['reviewed changes are being applied', folder({ safety: safety({ phase: 'applying' }) })],
    [
      'sync is held',
      folder({
        phase: 'paused',
        safety: safety({
          phase: 'paused',
          holds: [{ kind: 'access-unavailable', since: 1, detail: {} }],
        }),
      }),
    ],
    ['the folder needs a rescan', folder({ safety: safety({ rescanRequired: true }) })],
    [
      'local activity is being classified',
      folder({
        safety: safety({ settling: { ...SETTLED, phase: 'classifying', outboundOpen: false } }),
      }),
    ],
    [
      'local activity went quiet and is not classified yet',
      folder({ safety: safety({ settling: { ...SETTLED, phase: 'quiet', outboundOpen: false } }) }),
    ],
  ])('the folder may have changes when %s', (_case, state) => {
    expect(folderRemovalChanges(state)).toBe('may-have-changes');
  });
});

const NOT_REGISTERED = { since: 1, detail: { cause: 'folder-sync-unregistered' } };
const REFUSED_BY_CLOUD = { since: 2, detail: { cause: 'folder-sync-forbidden' } };
const REFUSED_WHILE_REGISTERING = [
  ['registration first, as the sync process reports it', [NOT_REGISTERED, REFUSED_BY_CLOUD]],
  ['refusal first', [REFUSED_BY_CLOUD, NOT_REGISTERED]],
] as const;

function accessHold(causes: readonly { since: number; detail: { cause: string } }[]) {
  const [lead] = causes;
  if (lead === undefined) throw new Error('an access hold needs a cause');
  return { kind: 'access-unavailable', since: lead.since, detail: lead.detail, causes };
}

describe('which holds the folder sync notice shows', () => {
  const missing = { kind: 'root-missing', since: 1, detail: { cause: 'absent' } };
  const replaced = { kind: 'root-replaced', since: 1, detail: { cause: 'identity-changed' } };
  const registering = {
    kind: 'access-unavailable',
    since: 1,
    detail: { cause: 'folder-sync-unregistered' },
  };
  const review = { kind: 'bulk-review-required', since: 1, detail: {} };
  const branch = { kind: 'branch-mismatch', since: 1, detail: {} };
  const signIn = { kind: 'access-unavailable', since: 1, detail: { cause: 'signed-out' } };

  test('a folder that is not found, or is still registering, is not a notice', () => {
    expect(
      safetyNoticeHolds(safety({ phase: 'paused', holds: [missing, replaced, registering] })),
    ).toEqual([]);
  });

  test.each(REFUSED_WHILE_REGISTERING)(
    'a registering folder the cloud refused is a notice (%s)',
    (_order, causes) => {
      const shown = safetyNoticeHolds(safety({ phase: 'paused', holds: [accessHold(causes)] }));
      expect(shown.map((hold) => hold.kind)).toEqual(['access-unavailable']);
      expect(holdCopy(shown[0] ?? missing).title).toBe('Access to this brain is unavailable');
    },
  );

  test('every other hold stays, in the order the holds are shown without them', () => {
    expect(
      safetyNoticeHolds(
        safety({ phase: 'paused', holds: [review, missing, signIn, branch, registering] }),
      ).map((hold) => hold.kind),
    ).toEqual(
      safetyHolds(safety({ phase: 'paused', holds: [review, signIn, branch] })).map(
        (hold) => hold.kind,
      ),
    );
  });

  test.each<[string, CloudFolderSafety | null | undefined]>([
    ['no safety record', undefined],
    ['an empty safety record', null],
  ])('there is nothing to show with %s', (_case, current) => {
    expect(safetyNoticeHolds(current)).toEqual([]);
  });
});

describe('when a pause started', () => {
  const now = new Date(2026, 10, 19, 15, 0).getTime();
  function pausedAt(since: number) {
    return holdDetailLines(
      { kind: 'branch-mismatch', since, detail: {}, causes: [{ since, detail: {} }] },
      now,
    )[0];
  }

  test('earlier today shows only the time, without seconds', () => {
    expect(pausedAt(new Date(2026, 10, 19, 14, 48, 10).getTime())).toMatch(
      /^Paused since 2:48\sPM$/u,
    );
  });

  test('another day shows the date and the time, without seconds', () => {
    expect(pausedAt(new Date(2026, 10, 17, 9, 5, 30).getTime())).toMatch(
      /^Paused since Nov 17, 2026, 9:05\sAM$/u,
    );
  });
});

describe('the way out a branch hold offers', () => {
  function branchHold(rows: readonly Record<string, string | null>[]) {
    return {
      kind: 'branch-mismatch',
      since: 1,
      detail: { source: 'git-coverage', associations: JSON.stringify(rows) },
    };
  }
  const row = (coverageRoot: string, state: string, actualRef: string | null = null) => ({
    coverageRoot,
    state,
    expectedRef: 'refs/heads/main',
    actualRef,
    cause: null,
    path: null,
  });

  test('a detached HEAD asks for a branch to be checked out and offers no switch', () => {
    const copy = holdCopy(branchHold([row('', 'detached')]));
    expect(copy.action).toBeNull();
    expect(copy.title).toBe('A repository has no branch checked out');
    expect(copy.explanation).toContain('Check out a branch in Git');
  });

  test('a repository removed while paused offers resuming with the folder as it is', () => {
    const copy = holdCopy(branchHold([row('', 'repository-unavailable')]));
    expect(copy.action).toBe('resume-sync');
    expect(copy.explanation).toContain('resume sync with the folder as it is');
  });

  test('another checked-out branch or a deleted locked branch offers the switch', () => {
    expect(holdCopy(branchHold([row('', 'branch-mismatch', 'refs/heads/dev')])).action).toBe(
      'choose-branches',
    );
    expect(holdCopy(branchHold([row('', 'established-ref-missing')])).action).toBe(
      'choose-branches',
    );
  });
});
