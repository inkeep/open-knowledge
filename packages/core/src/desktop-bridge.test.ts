import { describe, expect, it } from 'vitest';
import {
  assetOpenRefusalRevealsInstead,
  CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX,
  CLOUD_CONVERT_WAITING_CAUSES,
  CLOUD_FOLDER_RECOVERY_CAUSES,
  CLOUD_FOLDER_REVIEW_STALE_CODES,
  type CloudConvertWaiting,
  carriedHoldCause,
  carriedHoldDetail,
  cloudConvertWaitingFileCount,
  cloudFolderRecoveryCause,
  cloudFolderReviewDependencyRemedy,
  cloudFolderReviewStaleNeedsFileRepair,
  cloudFolderReviewStaleRemedy,
  isCloudFolderPolicyRootFailureReason,
  isCloudFolderReviewDependencyGapReason,
  isCloudFolderReviewFailureCode,
  isCloudFolderReviewStaleCode,
  isFolderSyncRegistrationPending,
  isFolderSyncRegistrationPendingHold,
  isTerminalSupportFileNoticeReason,
  listedCloudAssets,
  mergeCloudConvertWaiting,
  normalizeCloudFolderReviewDependencyGapReason,
  TERMINAL_SUPPORT_FILE_NOTICE_REASONS,
} from './desktop-bridge.ts';

const SUPPORT_FILE_REASONS = ['containment-refused', 'write-failed'];

describe('terminal support-file notice reasons', () => {
  it('exposes and accepts exactly the wire vocabulary', () => {
    expect([...TERMINAL_SUPPORT_FILE_NOTICE_REASONS].sort()).toEqual(
      [...SUPPORT_FILE_REASONS].sort(),
    );
    for (const reason of SUPPORT_FILE_REASONS) {
      expect(isTerminalSupportFileNoticeReason(reason)).toBe(true);
    }
    expect(isTerminalSupportFileNoticeReason('escape')).toBe(false);
    expect(isTerminalSupportFileNoticeReason(null)).toBe(false);
  });
});

describe('listedCloudAssets', () => {
  const DIGEST = 'a'.repeat(64);

  it('keeps every listed asset and file by path, with its digest only when the cloud copy is complete', () => {
    expect(
      listedCloudAssets([
        { kind: 'asset', path: 'notes/shot.png', sha256: DIGEST, assetExt: 'png' },
        { kind: 'asset', path: 'notes/arriving.png', state: 'uploading' },
        { kind: 'asset', path: 'notes/stalled.png', state: 'incomplete', sha256: DIGEST },
        { kind: 'file', path: 'archive.zip', sha256: DIGEST },
        { kind: 'file', path: 'notes/legacy.bin', changeKey: 'k-1' },
      ]),
    ).toEqual([
      { path: 'notes/shot.png', sha256: DIGEST },
      { path: 'notes/arriving.png' },
      { path: 'notes/stalled.png' },
      { path: 'archive.zip', sha256: DIGEST },
      { path: 'notes/legacy.bin' },
    ]);
  });

  it('leaves out documents, folders, rows the write call would refuse and digests that are not sha256', () => {
    expect(
      listedCloudAssets([
        { kind: 'document', documentPath: 'notes/page' },
        { kind: 'folder', path: 'notes' },
        { kind: 'asset', path: '' },
        { kind: 'asset', path: 'notes/a\0.png' },
        { kind: 'asset', path: 'x'.repeat(1_025) },
        { kind: 'asset', path: 42 },
        { kind: 'asset', path: 'notes/odd.png', sha256: 'A'.repeat(64) },
      ]),
    ).toEqual([{ path: 'notes/odd.png' }]);
  });

  it('stops at as many entries as the write call accepts', () => {
    const rows = Array.from({ length: CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX + 5 }, (_, index) => ({
      kind: 'asset',
      path: `a-${index}.png`,
    }));

    const listed = listedCloudAssets(rows);

    expect(listed).toHaveLength(CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX);
    expect(listed.at(-1)).toEqual({ path: `a-${CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX - 1}.png` });
  });
});

describe('assetOpenRefusalRevealsInstead', () => {
  it('reveals refusals of items that exist but must not be opened', () => {
    expect(assetOpenRefusalRevealsInstead('extension-blocked')).toBe(true);
    expect(assetOpenRefusalRevealsInstead('not-a-file')).toBe(true);
  });

  it('does not reveal escapes, missing items or OS handler failures', () => {
    expect(assetOpenRefusalRevealsInstead('path-escape')).toBe(false);
    expect(assetOpenRefusalRevealsInstead('not-found')).toBe(false);
    expect(assetOpenRefusalRevealsInstead('resolve-error')).toBe(false);
  });

  it.each([
    'not-cloud-window',
    'invalid-request',
    'not-running',
    'not-bound',
    'not-in-folder',
    'folder-missing',
    'disk',
    'busy',
    'error',
  ] as const)('does not reveal a synced open refused as %s', (reason) => {
    expect(assetOpenRefusalRevealsInstead(reason)).toBe(false);
  });

  it('does not reveal or throw on a reason a newer desktop sends', () => {
    const fromNewerDesktop = 'quarantined' as Parameters<typeof assetOpenRefusalRevealsInstead>[0];
    expect(assetOpenRefusalRevealsInstead(fromNewerDesktop)).toBe(false);
  });
});

describe('registration-only folder sync waits', () => {
  it('requires zero sent outcomes and a positive integral registration count', () => {
    const registration = { cause: 'batch-registration', pending: 0, registrations: 1 };
    expect(isFolderSyncRegistrationPending(registration)).toBe(true);
    for (const detail of [
      null,
      [],
      'batch-registration',
      {},
      { ...registration, cause: 'other' },
      { ...registration, pending: 1 },
      { ...registration, pending: undefined },
      { ...registration, pending: '0' },
      { ...registration, registrations: 0 },
      { ...registration, registrations: -1 },
      { ...registration, registrations: 1.5 },
      { ...registration, registrations: Number.POSITIVE_INFINITY },
      { ...registration, registrations: undefined },
      { ...registration, registrations: '1' },
    ])
      expect(isFolderSyncRegistrationPending(detail)).toBe(false);
  });
});

describe('shared folder review decisions', () => {
  it('classifies every known stale code and rejects unrecognized input without prototype lookups', () => {
    for (const code of CLOUD_FOLDER_REVIEW_STALE_CODES) {
      expect(isCloudFolderReviewStaleCode(code)).toBe(true);
      expect(cloudFolderReviewStaleNeedsFileRepair(code)).toBe(
        ['local-path-refused', 'local-unreadable', 'unsupported-attachment'].includes(code),
      );
    }
    for (const code of ['__proto__', 'toString', '', 'future-stale-code', null])
      expect(isCloudFolderReviewStaleCode(code)).toBe(false);
  });

  it('recognizes registration-only outcome holds but rejects mixed causes and unrelated hold kinds', () => {
    const detail = { cause: 'batch-registration', pending: 0, registrations: 1 };
    expect(
      isFolderSyncRegistrationPendingHold({ kind: 'outcome-checking', since: 1, detail }),
    ).toBe(true);
    expect(
      isFolderSyncRegistrationPendingHold({
        kind: 'outcome-checking',
        since: 1,
        detail,
        causes: [
          { since: 1, detail },
          { since: 2, detail: { pending: 1 } },
        ],
      }),
    ).toBe(false);
    expect(
      isFolderSyncRegistrationPendingHold({ kind: 'protocol-upgrade-required', since: 1, detail }),
    ).toBe(false);
  });
});

describe('review wire classifiers', () => {
  it('rejects inherited and unknown review reason values', () => {
    for (const value of ['__proto__', 'constructor', 'future-cause', null, 42, {}]) {
      expect(isCloudFolderReviewFailureCode(value)).toBe(false);
      expect(isCloudFolderReviewDependencyGapReason(value)).toBe(false);
      expect(isCloudFolderReviewStaleCode(value)).toBe(false);
    }
  });
});

describe('typed review dependency boundaries and remedies', () => {
  it.each([
    ['too_large', 'too-large'],
    ['too-large', 'too-large'],
    ['busy', 'busy'],
    ['missing', 'missing'],
    ['unsupported', 'unsupported'],
    ['renamed-document-also-edited', 'renamed-document-also-edited'],
    ['linking-document-also-changed', 'linking-document-also-changed'],
    ['unanswered', 'unanswered'],
    ['future-wire-cause', 'unknown'],
    [null, 'unknown'],
  ])('normalizes dependency reason %j to %s at an external boundary', (input, expected) => {
    expect(normalizeCloudFolderReviewDependencyGapReason(input)).toBe(expected);
  });
  it.each([
    ['generation-changed', 'refresh'],
    ['local-unreadable', 'repair-files'],
    ['dependencies-incomplete', 'resolve-dependencies'],
  ] as const)('classifies stale remedy %s as %s', (code, expected) => {
    expect(cloudFolderReviewStaleRemedy(code)).toBe(expected);
  });
});

describe('dependency remedy classification', () => {
  it.each([
    ['too-large', 'repair'],
    ['busy', 'refresh'],
    ['missing', 'repair'],
    ['unsupported', 'repair'],
    ['unanswered', 'refresh'],
    ['renamed-document-also-edited', 'repair-then-refresh'],
    ['linking-document-also-changed', 'repair-then-refresh'],
    ['unknown', 'repair'],
  ] as const)('classifies %s as %s', (reason, expected) => {
    expect(cloudFolderReviewDependencyRemedy(reason)).toBe(expected);
  });
});

describe('folder recovery causes', () => {
  it.each(CLOUD_FOLDER_RECOVERY_CAUSES)('recognizes %s only on an interrupted batch', (cause) => {
    expect(cloudFolderRecoveryCause({ kind: 'batch-interrupted', detail: { cause } })).toBe(cause);
    expect(cloudFolderRecoveryCause({ kind: 'root-missing', detail: { cause } })).toBeNull();
  });
  it('keeps legacy review interruptions and unknown causes outside automatic recovery', () => {
    expect(
      cloudFolderRecoveryCause({ kind: 'batch-interrupted', detail: { cause: 'local-effects' } }),
    ).toBeNull();
    expect(
      cloudFolderRecoveryCause({ kind: 'batch-interrupted', detail: { cause: 'unknown' } }),
    ).toBeNull();
  });
});

describe('folder policy root failure reasons', () => {
  it.each(['unreadable', 'depth-limit', 'invalid-root', 'outside-project'])(
    'accepts the known %s reason',
    (value) => expect(isCloudFolderPolicyRootFailureReason(value)).toBe(true),
  );
  it.each([undefined, null, 0, false, {}, [], 'future-reason', '__proto__'])(
    'refuses an unknown wire reason %s',
    (value) => expect(isCloudFolderPolicyRootFailureReason(value)).toBe(false),
  );
});

describe('counting the files that still need attention', () => {
  it('adds up the paths of every group and counts a group with no path as none', () => {
    expect(
      cloudConvertWaitingFileCount([
        { cause: 'file-changed', paths: ['a.md', 'b.md'] },
        { cause: 'unrecognized', paths: [] },
        { cause: 'symlink', paths: ['c.md'] },
      ]),
    ).toBe(3);
    expect(cloudConvertWaitingFileCount([])).toBe(0);
  });
});

describe('merging waiting pages', () => {
  it('lets a later finding for a path replace the earlier one', () => {
    const earlier: CloudConvertWaiting = [{ cause: 'file-changed', paths: ['a.md', 'b.md'] }];
    const later: CloudConvertWaiting = [{ cause: 'refused-name', paths: ['b.md'] }];
    expect(mergeCloudConvertWaiting(earlier, later)).toEqual([
      { cause: 'file-changed', paths: ['a.md'] },
      { cause: 'refused-name', paths: ['b.md'] },
    ]);
  });

  it('drops an earlier group whose every path a later finding took', () => {
    expect(
      mergeCloudConvertWaiting(
        [{ cause: 'file-changed', paths: ['a.md'] }],
        [{ cause: 'not-a-file', paths: ['a.md'] }],
      ),
    ).toEqual([{ cause: 'not-a-file', paths: ['a.md'] }]);
  });

  it('keeps a group that names no path', () => {
    expect(
      mergeCloudConvertWaiting(
        [{ cause: 'unrecognized', paths: [] }],
        [{ cause: 'file-changed', paths: ['a.md'] }],
      ),
    ).toEqual([
      { cause: 'file-changed', paths: ['a.md'] },
      { cause: 'unrecognized', paths: [] },
    ]);
  });

  it('joins groups of one cause into one sorted, unique list, ordered by cause', () => {
    expect(
      mergeCloudConvertWaiting(
        [{ cause: 'symlink', paths: ['z.md', 'b.md'] }],
        [
          { cause: 'symlink', paths: ['a.md', 'z.md'] },
          { cause: 'not-utf8', paths: ['n.md'] },
        ],
      ),
    ).toEqual([
      { cause: 'not-utf8', paths: ['n.md'] },
      { cause: 'symlink', paths: ['a.md', 'b.md', 'z.md'] },
    ]);
  });
});

describe('a hold carried over from before a move', () => {
  it.each(CLOUD_CONVERT_WAITING_CAUSES)(
    'reads back the cause %s from the conflict it was recorded on',
    (cause) => {
      expect(carriedHoldCause({ reason: 'conflict', detail: carriedHoldDetail(cause) })).toBe(
        cause,
      );
    },
  );

  it.each([
    { reason: 'conflict', detail: null },
    { reason: 'conflict', detail: 'The file and the cloud page both changed' },
    { reason: 'conflict', detail: 'waiting-before-move:not-a-cause' },
    { reason: 'permission', detail: carriedHoldDetail('file-changed') },
  ] as const)('names no cause for $reason with detail $detail', (doc) => {
    expect(carriedHoldCause(doc)).toBeNull();
  });
});
