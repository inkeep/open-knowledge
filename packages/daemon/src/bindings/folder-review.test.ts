import type { CloudFolderSafety } from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test } from 'vitest';
import { folderRelayArgsValid } from './folder-git-coverage.ts';
import {
  fitItemContent,
  MAX_STAGED_CONTENT_BYTES,
  mergeSafetyProjection,
  normalizeItemContentResult,
  normalizeReviewPageResult,
  normalizeReviewResult,
  normalizeReviewStatusResult,
  normalizeStageResult,
  parseStageChoiceRequest,
  reviewRelayArgsValid,
  safetyProjectionOf,
} from './folder-review.ts';

const URL_A = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const REVISION = 'a'.repeat(64);
const EXPECT = { bindingId: 'binding-1', generation: 3 };
const REVISION_EXPECT = { ...EXPECT, reviewId: 'review-1', revision: REVISION };

const STATUS: CloudFolderSafety = {
  bindingId: 'binding-1',
  generation: 3,
  phase: 'paused',
  holds: [{ kind: 'bulk-review-required', since: 1, detail: {} }],
  rescanRequired: false,
};

const COUNTS = {
  affected: 3,
  deleted: 1,
  byClass: { additions: 1, edits: 1, renames: 0, deletions: 1 },
  byLane: {
    document: { additions: 1, edits: 1, renames: 0, deletions: 0 },
    asset: { additions: 0, edits: 0, renames: 0, deletions: 1 },
  },
  relatedEdits: 0,
  outsideBinding: 0,
  operations: 3,
  stagedChoices: 0,
  localEffects: { restores: 0, replacements: 0, renames: 0, deletions: 0 },
};

const SUMMARY = {
  reviewId: 'review-1',
  revision: REVISION,
  sequence: 2,
  createdAtMs: 1000,
  detectorVersion: 1,
  counts: COUNTS,
  classification: { reviewRequired: true, edited: 1 },
  zeroChange: false,
  dependenciesPending: false,
  keptPausedAtMs: null,
  stale: false,
};

const CREATE = {
  kind: 'operation',
  value: {
    operationId: 'op-1',
    entity: 'e-1',
    kind: 'create',
    lane: 'document',
    itemId: null,
    sourcePath: null,
    destinationPath: 'notes/new.md',
    local: { path: 'notes/new.md', presence: { kind: 'present', digest: 'd1' } },
    intendedDigest: 'd1',
    expectedCloud: [{ kind: 'absent', path: 'notes/new.md' }],
    dependsOn: [],
    derived: false,
    outsideBinding: false,
    conflictId: null,
  },
};

function page(entries: readonly unknown[], overrides: Record<string, unknown> = {}) {
  return {
    format: 'ok-folder-review-page/1',
    revision: REVISION,
    header: {
      format: 'ok-folder-review/1',
      reviewId: 'review-1',
      revision: REVISION,
      sequence: 2,
      counts: COUNTS,
      totals: { operations: 3, stagedChoices: 0, localEffects: 0 },
      createdAtMs: 1000,
    },
    start: 0,
    entries,
    next: `${REVISION}:${entries.length}`,
    complete: false,
    ...overrides,
  };
}

describe('host relay validation of review and staging calls', () => {
  test('each review method accepts its exact request and refuses a malformed one', () => {
    expect(reviewRelayArgsValid('reviewStatus', [URL_A, EXPECT])).toBe(true);
    expect(reviewRelayArgsValid('reviewRefresh', [URL_A, EXPECT])).toBe(true);
    expect(reviewRelayArgsValid('reviewKeepPaused', [URL_A, EXPECT])).toBe(true);
    expect(reviewRelayArgsValid('reviewApprove', [URL_A, REVISION_EXPECT])).toBe(true);
    expect(reviewRelayArgsValid('reviewResume', [URL_A, REVISION_EXPECT])).toBe(true);
    expect(
      reviewRelayArgsValid('reviewPage', [URL_A, { ...EXPECT, revision: REVISION, cursor: null }]),
    ).toBe(true);
    expect(
      reviewRelayArgsValid('reviewItemContent', [URL_A, { ...REVISION_EXPECT, itemKey: 'op-1' }]),
    ).toBe(true);

    expect(reviewRelayArgsValid('reviewStatus', [URL_A])).toBe(false);
    expect(reviewRelayArgsValid('reviewStatus', ['', EXPECT])).toBe(false);
    expect(reviewRelayArgsValid('reviewApprove', [URL_A, EXPECT])).toBe(false);
    expect(
      reviewRelayArgsValid('reviewApprove', [URL_A, { ...REVISION_EXPECT, revision: 'latest' }]),
    ).toBe(false);
    expect(
      reviewRelayArgsValid('reviewApprove', [URL_A, { ...REVISION_EXPECT, generation: -1 }]),
    ).toBe(false);
    expect(
      reviewRelayArgsValid('reviewPage', [URL_A, { ...EXPECT, cursor: 'x'.repeat(200) }]),
    ).toBe(false);
    expect(reviewRelayArgsValid('reviewItemContent', [URL_A, REVISION_EXPECT])).toBe(false);
    expect(reviewRelayArgsValid('reviewStatus', 'not-a-list')).toBe(false);
  });

  test('the host relay validator routes review methods through the same checks and leaves others alone', () => {
    expect(folderRelayArgsValid('reviewApprove', [URL_A, REVISION_EXPECT])).toBe(true);
    expect(folderRelayArgsValid('reviewApprove', [URL_A, EXPECT])).toBe(false);
    expect(
      folderRelayArgsValid('stageConflictChoice', [
        URL_A,
        { ...EXPECT, conflictId: 'notes/plan', conflictRevision: 'r1', strategy: 'cloud' },
      ]),
    ).toBe(true);
    expect(folderRelayArgsValid('unstageConflictChoice', [URL_A, { ...EXPECT }])).toBe(false);
    expect(folderRelayArgsValid('openFolder', [URL_A])).toBe(true);
  });

  test('a staged choice carries manual content only for the content strategy, within the frame budget', () => {
    const base = { ...EXPECT, conflictId: 'notes/plan', conflictRevision: 'r1' };
    expect(parseStageChoiceRequest({ ...base, strategy: 'cloud' })).toEqual({
      ...base,
      strategy: 'cloud',
    });
    expect(
      parseStageChoiceRequest({ ...base, strategy: 'content', manualContent: '# merged' }),
    ).toEqual({ ...base, strategy: 'content', manualContent: '# merged' });
    expect(parseStageChoiceRequest({ ...base, strategy: 'content' })).toBeNull();
    expect(parseStageChoiceRequest({ ...base, strategy: 'mine', manualContent: 'x' })).toBeNull();
    expect(parseStageChoiceRequest({ ...base, strategy: 'force' })).toBeNull();
    expect(
      parseStageChoiceRequest({
        ...base,
        strategy: 'content',
        manualContent: 'x'.repeat(MAX_STAGED_CONTENT_BYTES),
      }),
    ).toBeNull();
  });
});

describe('reading folder host review answers', () => {
  test.each(['cloud-unavailable', 'future-failure', 7, null])(
    'a failed review keeps its explanation and accepts only known failure code %s',
    (failureCode) => {
      const result = normalizeReviewResult({
        ok: false,
        reason: 'failed',
        message: 'The host refused before sending changes.',
        status: STATUS,
        review: SUMMARY,
        failureCode,
      });
      expect(result).toMatchObject({
        ok: false,
        reason: 'failed',
        message: 'The host refused before sending changes.',
        status: STATUS,
        review: {
          reviewId: SUMMARY.reviewId,
          revision: SUMMARY.revision,
          sequence: SUMMARY.sequence,
        },
      });
      expect(result).toMatchObject(failureCode === 'cloud-unavailable' ? { failureCode } : {});
      if (failureCode !== 'cloud-unavailable') expect(result).not.toHaveProperty('failureCode');
    },
  );

  test('future stale reason codes preserve a stale status and failed command without admitting unknown typed values', () => {
    expect(
      normalizeReviewStatusResult({
        ok: true,
        status: STATUS,
        review: SUMMARY,
        freshness: {
          checked: true,
          stale: true,
          reasons: [{ code: 'future-check', subject: 'a.md' }],
        },
      }),
    ).toMatchObject({ ok: true, freshness: { checked: true, stale: true, reasons: [] } });
    expect(
      normalizeReviewResult({
        ok: false,
        status: STATUS,
        review: SUMMARY,
        reason: 'review-stale',
        message: 'A newer folder check refused this review.',
        staleReasons: [{ code: 'future-check', subject: 'a.md' }],
      }),
    ).toMatchObject({
      ok: false,
      reason: 'review-stale',
      message: 'A newer folder check refused this review.',
      staleReasons: [],
    });
  });

  test.each(['settling', 'root-unavailable', 'no-snapshot', 'check-failed'])(
    'the relay retains legacy unchecked freshness %s without requiring a typed cause',
    (why) => {
      expect(
        normalizeReviewStatusResult({
          ok: true,
          status: STATUS,
          review: SUMMARY,
          freshness: { checked: false, why },
        }),
      ).toMatchObject({ ok: true, freshness: { checked: false, why } });
    },
  );

  test('a status answer keeps its summary, freshness, settling and history', () => {
    const result = normalizeReviewStatusResult({
      ok: true,
      status: STATUS,
      review: SUMMARY,
      freshness: {
        checked: true,
        stale: true,
        reasons: [{ code: 'local-changed', subject: 'a.md' }],
      },
      settling: {
        phase: 'settling',
        generation: 4,
        outboundOpen: false,
        waitingSinceMs: 500,
        activePath: 'a.md',
        pendingRelevance: 1,
        rescanRequired: false,
        hintCount: 1,
      },
      history: [{ revision: REVISION, sequence: 1 }],
    });
    expect(result).toMatchObject({
      ok: true,
      review: { reviewId: 'review-1', counts: COUNTS, zeroChange: false },
      freshness: { checked: true, stale: true, reasons: [{ code: 'local-changed' }] },
      settling: { phase: 'settling', activePath: 'a.md', waitingSinceMs: 500 },
      history: [{ revision: REVISION, sequence: 1 }],
    });
  });

  test('a refusal keeps its stale reasons and missing variants, and an unknown reason reads as unreadable', () => {
    expect(
      normalizeReviewResult({
        ok: false,
        reason: 'upgrade-required',
        message: 'the cloud cannot apply these reviewed changes yet',
        status: STATUS,
        review: SUMMARY,
        missingVariants: ['document_delete'],
      }),
    ).toMatchObject({
      ok: false,
      reason: 'upgrade-required',
      missingVariants: ['document_delete'],
      staleReasons: [],
      review: { reviewId: 'review-1' },
    });
    expect(
      normalizeReviewResult({
        ok: false,
        reason: 'review-stale',
        message: 'refresh it',
        status: STATUS,
        review: null,
        staleReasons: [{ code: 'new-candidate', subject: 'b.md' }],
      }),
    ).toMatchObject({ reason: 'review-stale', staleReasons: [{ code: 'new-candidate' }] });
    expect(
      normalizeReviewResult({ ok: false, reason: 'force', message: 'x', status: null }),
    ).toMatchObject({ ok: false, reason: 'unreadable-answer' });
    expect(
      normalizeReviewResult({ ok: true, status: STATUS, review: { bogus: true } }),
    ).toMatchObject({ ok: false, reason: 'unreadable-answer' });
  });

  test('typed dependency details survive the relay while unknown metadata never becomes a raw protocol reason', () => {
    const result = normalizeReviewResult({
      ok: false,
      reason: 'review-stale',
      message: 'not applied',
      status: STATUS,
      review: null,
      staleReasons: [
        {
          code: 'dependencies-incomplete',
          subject: 'moved.md',
          dependency: { path: 'moved.md', reason: 'too_large' },
        },
        {
          code: 'dependencies-incomplete',
          subject: 'other.md',
          dependency: { path: 'other.md', reason: 'future-raw-reason' },
        },
        { code: '__proto__', subject: 'invalid.md' },
      ],
    });
    expect(result).toMatchObject({
      ok: false,
      staleReasons: [
        {
          code: 'dependencies-incomplete',
          subject: 'moved.md',
          dependency: { path: 'moved.md', reason: 'too-large' },
        },
        {
          code: 'dependencies-incomplete',
          subject: 'other.md',
          dependency: { path: 'other.md', reason: 'unknown' },
        },
      ],
    });
    if (result.ok) throw new Error('refusal was lost');
    expect(result.staleReasons?.[1]?.dependency?.reason).toBe('unknown');
  });

  test('a page keeps every entry and its completion marker, and one malformed entry makes the whole page unreadable', () => {
    const read = normalizeReviewPageResult({
      ok: true,
      status: STATUS,
      review: SUMMARY,
      page: page([CREATE]),
    });
    expect(read).toMatchObject({
      ok: true,
      page: {
        reviewId: 'review-1',
        revision: REVISION,
        start: 0,
        complete: false,
        next: `${REVISION}:1`,
        totals: { operations: 3, stagedChoices: 0, localEffects: 0 },
        entries: [
          {
            kind: 'operation',
            value: {
              operationId: 'op-1',
              kind: 'create',
              destinationPath: 'notes/new.md',
              localPresence: { kind: 'present', digest: 'd1' },
            },
          },
        ],
      },
    });
    const broken = { ...CREATE, value: { ...CREATE.value, kind: 'force-push' } };
    expect(
      normalizeReviewPageResult({
        ok: true,
        status: STATUS,
        review: SUMMARY,
        page: page([broken]),
      }),
    ).toMatchObject({ ok: false, reason: 'unreadable-answer' });
  });

  test('a deletion keeps where its page is in the cloud now, and no other entry may claim one', () => {
    const deletion = {
      kind: 'operation',
      value: {
        ...CREATE.value,
        kind: 'delete',
        itemId: 'document:doc_1',
        sourcePath: 'old/note.md',
        destinationPath: null,
        local: { path: 'old/note.md', presence: { kind: 'absent' } },
        intendedDigest: null,
        expectedCloud: [{ kind: 'version', itemId: 'document:doc_1', version: 'v1' }],
        cloudPath: 'new/note.md',
      },
    };
    const read = (entry: unknown) =>
      normalizeReviewPageResult({ ok: true, status: STATUS, review: SUMMARY, page: page([entry]) });

    expect(read(deletion)).toMatchObject({
      ok: true,
      page: { entries: [{ kind: 'operation', value: { cloudPath: 'new/note.md' } }] },
    });
    expect(read({ ...CREATE, value: { ...CREATE.value, cloudPath: 'new/note.md' } })).toMatchObject(
      { ok: false, reason: 'unreadable-answer' },
    );
  });

  test('a page that claims completion before its totals is unreadable, not complete', () => {
    expect(
      normalizeReviewPageResult({
        ok: true,
        status: STATUS,
        review: SUMMARY,
        page: page([CREATE], { complete: true, next: null }),
      }),
    ).toMatchObject({ ok: false, reason: 'unreadable-answer' });
    expect(
      normalizeReviewPageResult({
        ok: true,
        status: STATUS,
        review: SUMMARY,
        page: page([CREATE, CREATE, CREATE], { complete: true, next: null }),
      }),
    ).toMatchObject({ ok: true, page: { complete: true, next: null } });
  });
});

describe('review item content', () => {
  test('documents carry text, attachments carry metadata only, and an unavailable cloud side says why', () => {
    expect(
      normalizeItemContentResult({
        ok: true,
        local: { kind: 'document', text: 'new' },
        cloud: { kind: 'unavailable', reason: 'offline' },
      }),
    ).toEqual({
      ok: true,
      local: { kind: 'document', text: 'new' },
      cloud: { kind: 'unavailable', reason: 'offline' },
    });
    expect(
      normalizeItemContentResult({
        ok: true,
        local: { kind: 'asset', digest: 'sha', byteLength: 10, contentType: 'image/png' },
        cloud: { kind: 'absent' },
      }),
    ).toEqual({
      ok: true,
      local: { kind: 'asset', digest: 'sha', byteLength: 10, contentType: 'image/png' },
      cloud: { kind: 'absent' },
    });
    expect(normalizeItemContentResult({ ok: false, reason: 'stale-review', message: 'x' })).toEqual(
      {
        ok: false,
        reason: 'stale-review',
        message: 'x',
      },
    );
  });

  test('texts that would overflow the control frame become too-large, the larger side first', () => {
    const small = { kind: 'document' as const, text: 'a'.repeat(10) };
    const big = { kind: 'document' as const, text: 'b'.repeat(100) };
    expect(fitItemContent(small, big, 1000)).toEqual({ local: small, cloud: big });
    expect(fitItemContent(small, big, 100)).toEqual({
      local: small,
      cloud: { kind: 'too-large', byteLength: 100 },
    });
    expect(fitItemContent(big, big, 50)).toEqual({
      local: { kind: 'too-large', byteLength: 100 },
      cloud: { kind: 'too-large', byteLength: 100 },
    });
  });
});

describe('staging answers', () => {
  test('a staged answer carries the staged choice; an unknown refusal reads as unreadable', () => {
    expect(
      normalizeStageResult(
        {
          ok: true,
          status: STATUS,
          staged: { conflictId: 'notes/plan', strategy: 'cloud', stagedAtMs: 5 },
        },
        true,
      ),
    ).toEqual({
      ok: true,
      status: STATUS,
      staged: { conflictId: 'notes/plan', strategy: 'cloud', stagedAtMs: 5 },
    });
    expect(normalizeStageResult({ ok: true, status: STATUS }, false)).toEqual({
      ok: true,
      status: STATUS,
      staged: null,
    });
    expect(
      normalizeStageResult(
        { ok: false, reason: 'conflict-changed', message: 'm', status: STATUS },
        true,
      ),
    ).toEqual({ ok: false, reason: 'conflict-changed', message: 'm', status: STATUS });
    expect(
      normalizeStageResult({ ok: false, reason: 'applied', message: 'm' }, true),
    ).toMatchObject({
      reason: 'unreadable-answer',
    });
  });
});

describe('projecting the safety event into the folder state', () => {
  const EVENT = {
    kind: 'safety',
    ...STATUS,
    settling: {
      phase: 'settling',
      generation: 2,
      outboundOpen: false,
      waitingSinceMs: 100,
      activePath: null,
      pendingRelevance: 0,
      rescanRequired: false,
      hintCount: 0,
    },
    review: {
      reviewId: 'review-1',
      revision: REVISION,
      sequence: 2,
      counts: COUNTS,
      stale: false,
      zeroChange: false,
    },
    pendingOutcomeCount: 2,
    outcomes: { applied: 10, refused: 1, checking: 2, notAttempted: 7, interrupted: true },
  };

  test('settling, review, pending outcome count and outcome categories are all carried', () => {
    expect(safetyProjectionOf(EVENT)).toEqual({
      settling: EVENT.settling,
      review: EVENT.review,
      pendingOutcomeCount: 2,
      outcomes: EVENT.outcomes,
    });
    expect(safetyProjectionOf({ kind: 'safety', ...STATUS })).toEqual({});
  });

  test('a command status without the projection keeps the last event projection for the same binding only', () => {
    const projected = { ...STATUS, ...safetyProjectionOf(EVENT) };
    const later = { ...STATUS, generation: 4 };
    expect(mergeSafetyProjection(projected, later)).toEqual({
      ...later,
      settling: EVENT.settling,
      review: EVENT.review,
      pendingOutcomeCount: 2,
      outcomes: EVENT.outcomes,
    });
    expect(mergeSafetyProjection(projected, { ...later, review: null })).toMatchObject({
      review: null,
      outcomes: EVENT.outcomes,
    });
    expect(mergeSafetyProjection(projected, { ...later, bindingId: 'binding-2' })).toEqual({
      ...later,
      bindingId: 'binding-2',
    });
  });
});
