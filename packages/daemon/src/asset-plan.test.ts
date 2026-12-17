import { describe, expect, test } from 'vitest';
import {
  type AssetHold,
  type AssetId,
  type AssetRecord,
  type AssetSettlement,
  type AssetUploadRow,
  type CloudEtag,
  type PathFold,
  parkingPath,
  pathFold,
  type RelPath,
  type Sha256Hex,
  type StatHints,
} from './asset-model.ts';
import {
  type AssetObservation,
  type AssetPlan,
  type AssetPlanInput,
  assetNoticeKey,
  type Digest,
  EMPTY_PLAN,
  PHASE_ORDER,
  type Phase,
  type PlannedStep,
  planAssetTick as planTick,
  type UploadView,
} from './asset-plan.ts';

const T = Date.UTC(2026, 8, 22, 13, 4, 5);
const ACTOR = 'ab12cd';
const SHA_A = 'a'.repeat(64) as Sha256Hex;
const SHA_B = 'b'.repeat(64) as Sha256Hex;
const SHA_C = 'c'.repeat(64) as Sha256Hex;
const A = 'asset-a' as AssetId;
const B = 'asset-b' as AssetId;
const N = 'asset-n' as AssetId;
const H1: StatHints = { ino: '7', size: 10, mtimeMs: 100 };
const H2: StatHints = { ino: '7', size: 12, mtimeMs: 200 };
const H3: StatHints = { ino: '9', size: 10, mtimeMs: 300 };
const WIDE = { count: 1000, bytes: 1_000_000_000 };

const plannedFixtures: AssetPlanInput[] = [];

function planAssetTick(input: AssetPlanInput): AssetPlan {
  plannedFixtures.push(input);
  return planTick(input);
}

function rel(path: string): RelPath {
  return path as RelPath;
}

function rec(assetId: AssetId, path: string, sha256: Sha256Hex, byteLength = 10): AssetRecord {
  return { assetId, path: rel(path), sha256, byteLength };
}

function settled(
  assetId: AssetId,
  relPath: string,
  sha256: Sha256Hex,
  hints: StatHints | null,
): AssetSettlement {
  return {
    assetId,
    relPath: rel(relPath),
    relPathFold: pathFold(relPath),
    sha256,
    byteLength: 10,
    hints,
    seq: 1,
  };
}

function etag(sha256: Sha256Hex): string {
  return `"sha256-${sha256}"`;
}

function known(sha256: Sha256Hex): Digest {
  return { kind: 'known', sha256 };
}

const UNREAD: Digest = { kind: 'unread' };
const OVERSIZE: Digest = { kind: 'oversize' };

function present(relPath: string, hints: StatHints, digest: Digest): AssetObservation {
  return {
    relPath: rel(relPath),
    fold: pathFold(relPath),
    state: { kind: 'present', hints, digest },
  };
}

function absent(relPath: string, absentForMs: number): AssetObservation {
  return { relPath: rel(relPath), fold: pathFold(relPath), state: { kind: 'absent', absentForMs } };
}

function settling(relPath: string): AssetObservation {
  return { relPath: rel(relPath), fold: pathFold(relPath), state: { kind: 'settling' } };
}

function symlink(relPath: string): AssetObservation {
  return { relPath: rel(relPath), fold: pathFold(relPath), state: { kind: 'symlink' } };
}

function disk(...observations: AssetObservation[]): ReadonlyMap<PathFold, AssetObservation> {
  return new Map(observations.map((observation) => [observation.fold, observation]));
}

function tick(overrides: Partial<AssetPlanInput>): AssetPlanInput {
  return {
    mode: 'two-way',
    now: T,
    actor: ACTOR,
    manifest: [],
    settlements: [],
    holds: [],
    divergences: [],
    disk: disk(),
    busy: { assetIds: new Set(), folds: new Set() },
    uploads: { leg: { kind: 'open' }, pathBackoffUntilMs: new Map() },
    uploadViews: [],
    listedUploads: new Map(),
    maxPartsPerUpload: 2,
    docClaimed: new Set(),
    cloudDocuments: new Set(),
    pairWindowMs: 2000,
    budget: { downloads: WIDE, uploads: WIDE, digests: WIDE },
    downloadsPausedUntilMs: 0,
    uploadFirst: new Set(),
    drainMarked: new Set(),
    linkedFolds: new Set(),
    cloudNames: new Set(),
    caseRenames: new Map(),
    diskSpellings: new Map(),
    settledAliases: new Map(),
    renameRecovered: new Set(),
    principal: null,
    hostNames: 'posix',
    ...overrides,
  };
}

function plan(steps: PlannedStep[], extra: Partial<AssetPlan> = {}): AssetPlan {
  return { steps, wantDigest: [], deferred: 0, ...extra };
}

function row(
  assetId: AssetId,
  relPath: string,
  sha256: Sha256Hex,
  hints: StatHints,
  seq = 1,
): AssetSettlement {
  return {
    assetId,
    relPath: rel(relPath),
    relPathFold: pathFold(relPath),
    sha256,
    byteLength: 10,
    hints,
    seq,
  };
}

describe('R6 materialize (rows 1 to 4)', () => {
  const record = rec(A, 'img/a.png', SHA_A);

  test('row 1: a new record with an empty path materializes', () => {
    expect(planAssetTick(tick({ manifest: [record], disk: disk(absent('img/a.png', 0)) }))).toEqual(
      plan([
        {
          phase: 'materialize',
          action: { kind: 'materialize', record, occupant: null, cause: 'new' },
        },
      ]),
    );
  });

  test('row 2: a new record whose path already carries its bytes is adopted without a fetch', () => {
    expect(
      planAssetTick(
        tick({ manifest: [record], disk: disk(present('img/a.png', H1, known(SHA_A))) }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: { kind: 'settle', row: row(A, 'img/a.png', SHA_A, H1, 0), cause: 'adopt' },
        },
      ]),
    );
  });

  test('row 3: a foreign file at the path moves to a sync-conflict sibling before the bytes land', () => {
    expect(
      planAssetTick(
        tick({ manifest: [record], disk: disk(present('img/a.png', H1, known(SHA_B))) }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'materialize',
          action: {
            kind: 'materialize',
            record,
            occupant: {
              relPath: rel('img/a.png'),
              sha256: SHA_B,
              hints: H1,
              siblingRelPath: rel('img/a.png.sync-conflict-20260922-130405-ab12cd'),
            },
            cause: 'new',
          },
        },
      ]),
    );
  });

  test('row 3: an oversize occupant is still moved aside, with no digest', () => {
    const result = planAssetTick(
      tick({ manifest: [record], disk: disk(present('img/a.png', H1, OVERSIZE)) }),
    );

    expect(result.steps[0]?.action).toMatchObject({
      kind: 'materialize',
      occupant: { sha256: null },
    });
  });

  test('row 4: an unread occupant asks for its digest and decides nothing', () => {
    expect(
      planAssetTick(tick({ manifest: [record], disk: disk(present('img/a.png', H1, UNREAD)) })),
    ).toEqual(plan([], { wantDigest: [rel('img/a.png')] }));
  });

  test('row 4: a settling or symlinked path decides nothing and wants nothing', () => {
    expect(planAssetTick(tick({ manifest: [record], disk: disk(settling('img/a.png')) }))).toEqual(
      EMPTY_PLAN,
    );
    expect(planAssetTick(tick({ manifest: [record], disk: disk(symlink('img/a.png')) }))).toEqual(
      EMPTY_PLAN,
    );
  });

  test('an unobserved record path decides nothing', () => {
    expect(planAssetTick(tick({ manifest: [record] }))).toEqual(EMPTY_PLAN);
  });

  test('a null manifest yields the empty plan', () => {
    expect(
      planAssetTick(tick({ manifest: null, disk: disk(present('x.png', H1, known(SHA_A))) })),
    ).toEqual(EMPTY_PLAN);
  });
});

describe('R5 and R15 settled path (rows 5 to 7)', () => {
  const record = rec(A, 'a.png', SHA_A);
  const settlement = settled(A, 'a.png', SHA_A, H1);

  test('row 5: matching hints need no digest read and only a changed ETag needs saving', () => {
    const previous = '"revision-1"' as CloudEtag;
    const input = tick({
      manifest: [{ ...record, etag: previous }],
      settlements: [{ ...settlement, etag: previous }],
      disk: disk(present('a.png', H1, UNREAD)),
    });
    expect(planAssetTick(input)).toEqual(EMPTY_PLAN);

    const etag = '"revision-2"' as CloudEtag;
    expect(planAssetTick({ ...input, manifest: [{ ...record, etag }] })).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: { kind: 'settle', row: { ...settlement, etag }, cause: 'rehint' },
        },
      ]),
    );
  });

  test('row 6: drifted hints with the settled digest refresh the hints', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(present('a.png', H2, known(SHA_A))),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: { kind: 'settle', row: row(A, 'a.png', SHA_A, H2), cause: 'rehint' },
        },
      ]),
    );
  });

  test('row 6: drifted hints with an unread digest want the digest', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(present('a.png', H2, UNREAD)),
        }),
      ),
    ).toEqual(plan([], { wantDigest: [rel('a.png')] }));
  });

  test('row 7: a local edit uses the latest ETag for the bytes it started from', () => {
    const listed = { ...record, etag: '"revision-2"' as CloudEtag };
    const previous = { ...settlement, etag: '"revision-1"' as CloudEtag };
    expect(
      planAssetTick(
        tick({
          manifest: [listed],
          settlements: [previous],
          disk: disk(present('a.png', H2, known(SHA_B))),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'upload',
          action: {
            kind: 'replace',
            settlement: previous,
            record: listed,
            at: rel('a.png'),
            sha256: SHA_B,
            byteLength: 12,
            hints: H2,
            ifMatch: listed.etag,
          },
        },
      ]),
    );
  });
});

describe('R8 and R8b cloud replace (rows 8 to 10)', () => {
  const record = rec(A, 'a.png', SHA_B);
  const settlement = settled(A, 'a.png', SHA_A, H1);

  test('row 8: a clean local file re-downloads in place', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(present('a.png', H1, UNREAD)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'redownload',
          action: { kind: 'redownload', settlement, record, at: rel('a.png') },
        },
      ]),
    );
  });

  test('row 9: a local file that already carries the new bytes is adopted', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(present('a.png', H2, known(SHA_B))),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: { kind: 'settle', row: row(A, 'a.png', SHA_B, H2), cause: 'adopt' },
        },
      ]),
    );
  });

  test('row 10: a local edit under a cloud replace diverges with a download cause', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(present('a.png', H2, known(SHA_C))),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'redownload',
          action: {
            kind: 'diverge',
            settlement,
            record,
            at: rel('a.png'),
            localSha256: SHA_C,
            siblingRelPath: rel('a.png.sync-conflict-20260922-130405-ab12cd'),
            cause: 'download',
          },
        },
      ]),
    );
  });

  test('row 10: an oversize local edit under a cloud replace diverges without a local digest', () => {
    const result = planAssetTick(
      tick({
        manifest: [record],
        settlements: [settlement],
        disk: disk(present('a.png', H2, OVERSIZE)),
      }),
    );

    expect(result.steps.map((step) => step.action.kind)).toEqual(['diverge']);
    expect(result.steps[0]?.action).toMatchObject({ localSha256: null });
  });
});

describe('R7 cloud rename (rows 11 to 14)', () => {
  const settlement = settled(A, 'a.png', SHA_A, H1);

  test('row 11 (R7a): a path change moves the file and fetches nothing', () => {
    const record = rec(A, 'b.png', SHA_A);

    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(present('a.png', H1, UNREAD), absent('b.png', 0)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: { kind: 'move-local', settlement, record, from: rel('a.png'), to: rel('b.png') },
        },
      ]),
    );
  });

  test('row 11 (R7b): a path and digest change moves once, then fetches once, in that order', () => {
    const record = rec(A, 'b.png', SHA_B);

    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(present('a.png', H1, UNREAD), absent('b.png', 0)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: { kind: 'move-local', settlement, record, from: rel('a.png'), to: rel('b.png') },
        },
        {
          phase: 'redownload',
          action: { kind: 'redownload', settlement, record, at: rel('b.png') },
        },
      ]),
    );
  });

  test('row 11: a local edit rides along as a replace at the new path', () => {
    const record = rec(A, 'b.png', SHA_A);
    const result = planAssetTick(
      tick({
        manifest: [record],
        settlements: [settlement],
        disk: disk(present('a.png', H2, known(SHA_C)), absent('b.png', 0)),
      }),
    );

    expect(result.steps.map((step) => [step.phase, step.action.kind])).toEqual([
      ['rename', 'move-local'],
      ['upload', 'replace'],
    ]);
    expect(result.steps[1]?.action).toMatchObject({
      at: 'b.png',
      ifMatch: etag(SHA_A),
      sha256: SHA_C,
    });
  });

  test('row 11: a local edit under a closed upload leg still moves, with the replace left to the tick that reopens it', () => {
    const record = rec(A, 'b.png', SHA_A);

    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(present('a.png', H2, known(SHA_C)), absent('b.png', 0)),
          uploads: {
            leg: { kind: 'closed', untilMs: T + 30_000, cause: 'throttled' },
            pathBackoffUntilMs: new Map(),
          },
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: { kind: 'move-local', settlement, record, from: rel('a.png'), to: rel('b.png') },
        },
      ]),
    );
  });

  test('row 11: a local edit under a cloud replace and a rename moves, then diverges at the new path', () => {
    const record = rec(A, 'b.png', SHA_B);

    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(present('a.png', H2, known(SHA_C)), absent('b.png', 0)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: { kind: 'move-local', settlement, record, from: rel('a.png'), to: rel('b.png') },
        },
        {
          phase: 'redownload',
          action: {
            kind: 'diverge',
            settlement,
            record,
            at: rel('b.png'),
            localSha256: SHA_C,
            siblingRelPath: rel('b.png.sync-conflict-20260922-130405-ab12cd'),
            cause: 'download',
          },
        },
      ]),
    );
  });

  test('row 12: the record bytes already at the new path settle the path without a move', () => {
    const record = rec(A, 'b.png', SHA_A);

    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(present('a.png', H1, UNREAD), present('b.png', H3, known(SHA_A))),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: { kind: 'settle', row: row(A, 'b.png', SHA_A, H3), cause: 'moved' },
        },
      ]),
    );
  });

  test('row 13: a foreign occupant refuses the rename with one notice', () => {
    const record = rec(A, 'b.png', SHA_A);
    const input = tick({
      manifest: [record],
      settlements: [settlement],
      disk: disk(present('a.png', H1, UNREAD), present('b.png', H3, known(SHA_C))),
    });
    const key = assetNoticeKey('asset-rename-target-occupied', A, pathFold('b.png'));

    expect(planAssetTick(input)).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: {
            kind: 'notice',
            reason: 'asset-rename-target-occupied',
            relPath: rel('b.png'),
            detail: rel('a.png'),
            assetId: A,
            key,
          },
        },
      ]),
    );
  });

  test('row 13: an unread occupant wants its digest before deciding', () => {
    const record = rec(A, 'b.png', SHA_A);

    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(present('a.png', H1, UNREAD), present('b.png', H3, UNREAD)),
        }),
      ),
    ).toEqual(plan([], { wantDigest: [rel('b.png')] }));
  });

  test('row 14: cloud renamed while the local file is gone re-materializes at the new path', () => {
    const record = rec(A, 'b.png', SHA_A);

    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(absent('a.png', 5000), absent('b.png', 5000)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'materialize',
          action: {
            kind: 'materialize',
            record,
            occupant: null,
            cause: 'restore',
            deletedNames: {
              relPath: settlement.relPath,
              cloudPath: settlement.cloudPath,
              cloudSpellingUnknown: settlement.cloudSpellingUnknown,
            },
          },
        },
      ]),
    );
  });
});

describe('R9 and R17 disappearance (rows 15 to 19)', () => {
  const settlement = settled(A, 'a.png', SHA_A, H1);

  test('row 15: a record gone from the listing trashes a clean local file', () => {
    expect(
      planAssetTick(
        tick({ manifest: [], settlements: [settlement], disk: disk(present('a.png', H1, UNREAD)) }),
      ),
    ).toEqual(plan([{ phase: 'delete', action: { kind: 'trash-local', settlement } }]));
  });

  test('row 16: a record gone from the listing keeps an edited file and re-mints it', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [],
          settlements: [settlement],
          disk: disk(present('a.png', H2, known(SHA_B))),
        }),
      ),
    ).toEqual(
      plan([
        { phase: 'bookkeeping', action: { kind: 'forget', assetId: A } },
        {
          phase: 'upload',
          action: {
            kind: 'mint',
            relPath: rel('a.png'),
            name: rel('a.png'),
            sha256: SHA_B,
            byteLength: 12,
            hints: H2,
            supersedes: A,
          },
        },
      ]),
    );
  });

  test('row 16: an unread edited file wants its digest before the keep decision', () => {
    expect(
      planAssetTick(
        tick({ manifest: [], settlements: [settlement], disk: disk(present('a.png', H2, UNREAD)) }),
      ),
    ).toEqual(plan([], { wantDigest: [rel('a.png')] }));
  });

  test('a record the cloud replaced with a document at the same path leaves a clean or edited file in place', () => {
    for (const local of [present('a.png', H1, UNREAD), present('a.png', H2, known(SHA_B))]) {
      expect(
        planAssetTick(
          tick({
            manifest: [],
            settlements: [settlement],
            disk: disk(local),
            cloudDocuments: new Set([pathFold('a.png')]),
          }),
        ),
      ).toEqual(plan([]));
    }
  });

  test('a document at another path does not keep a file whose record is gone', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [],
          settlements: [settlement],
          disk: disk(present('a.png', H1, UNREAD)),
          cloudDocuments: new Set([pathFold('b.png')]),
        }),
      ),
    ).toEqual(plan([{ phase: 'delete', action: { kind: 'trash-local', settlement } }]));
  });

  test('row 17: gone on both sides forgets the row once the pair window has passed', () => {
    expect(
      planAssetTick(
        tick({ manifest: [], settlements: [settlement], disk: disk(absent('a.png', 2000)) }),
      ),
    ).toEqual(plan([{ phase: 'bookkeeping', action: { kind: 'forget', assetId: A } }]));
    expect(
      planAssetTick(
        tick({ manifest: [], settlements: [settlement], disk: disk(absent('a.png', 1999)) }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('row 18: an unpaired local delete tombstones a record that still matches the settlement', () => {
    const record = rec(A, 'a.png', SHA_A);

    expect(
      planAssetTick(
        tick({ manifest: [record], settlements: [settlement], disk: disk(absent('a.png', 2000)) }),
      ),
    ).toEqual(
      plan([{ phase: 'delete', action: { kind: 'tombstone-remote', settlement, record } }]),
    );
  });

  test('row 18: inside the pair window an unpaired delete waits', () => {
    const record = rec(A, 'a.png', SHA_A);

    expect(
      planAssetTick(
        tick({ manifest: [record], settlements: [settlement], disk: disk(absent('a.png', 100)) }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('row 19: an unpaired local delete under a cloud replace re-materializes the record', () => {
    const record = rec(A, 'a.png', SHA_B);

    expect(
      planAssetTick(
        tick({ manifest: [record], settlements: [settlement], disk: disk(absent('a.png', 2000)) }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'materialize',
          action: {
            kind: 'materialize',
            record,
            occupant: null,
            cause: 'restore',
            deletedNames: {
              relPath: settlement.relPath,
              cloudPath: settlement.cloudPath,
              cloudSpellingUnknown: settlement.cloudSpellingUnknown,
            },
          },
        },
      ]),
    );
  });

  test('an unconfirmed settlement whose file is absent re-materializes and never tombstones', () => {
    const record = rec(A, 'a.png', SHA_A);
    const claimed = settled(A, 'a.png', SHA_A, null);

    expect(
      planAssetTick(
        tick({ manifest: [record], settlements: [claimed], disk: disk(absent('a.png', 0)) }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'materialize',
          action: { kind: 'materialize', record, occupant: null, cause: 'new' },
        },
      ]),
    );
    expect(
      planAssetTick(
        tick({ manifest: [record], settlements: [claimed], disk: disk(absent('a.png', 60_000)) }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'materialize',
          action: { kind: 'materialize', record, occupant: null, cause: 'new' },
        },
      ]),
    );
  });

  test('an unconfirmed settlement whose file carries the record bytes is confirmed', () => {
    const record = rec(A, 'a.png', SHA_A);
    const claimed = settled(A, 'a.png', SHA_A, null);

    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [claimed],
          disk: disk(present('a.png', H1, known(SHA_A))),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: { kind: 'settle', row: row(A, 'a.png', SHA_A, H1), cause: 'confirm' },
        },
      ]),
    );
  });

  test('an unconfirmed settlement whose file carries other bytes treats them as an occupant, never as an edit', () => {
    const record = rec(A, 'a.png', SHA_A);
    const claimed = settled(A, 'a.png', SHA_A, null);
    const result = planAssetTick(
      tick({
        manifest: [record],
        settlements: [claimed],
        disk: disk(present('a.png', H1, known(SHA_B))),
      }),
    );

    expect(result.steps.map((step) => step.action.kind)).toEqual(['materialize']);
    expect(result.steps[0]?.action).toMatchObject({ occupant: { sha256: SHA_B } });
  });

  test('an open divergence for a vanished settlement replays the materialize at once', () => {
    const record = rec(A, 'a.png', SHA_A);

    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          divergences: [
            {
              assetId: A,
              localSha256: SHA_C,
              siblingRelPath: rel('a.png.sync-conflict-20260922-130405-ab12cd'),
              cloudSha256: SHA_A,
              cause: 'download',
              createdMs: T - 10,
            },
          ],
          disk: disk(absent('a.png', 50)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'materialize',
          action: { kind: 'materialize', record, occupant: null, cause: 'new' },
        },
      ]),
    );
  });
});

describe('R9 a re-mint forgets its settlement only in the tick that admits the upload', () => {
  const UA = '0a000000-0000-4000-8000-000000000001' as AssetId;
  const PARKED_A = parkingPath(rel('a.png'), UA);

  const deferrals = (relPath: RelPath): [string, Partial<AssetPlanInput>, AssetPlan][] => [
    [
      'the upload leg is closed',
      {
        uploads: {
          leg: { kind: 'closed', untilMs: T + 30_000, cause: 'throttled' },
          pathBackoffUntilMs: new Map(),
        },
      },
      EMPTY_PLAN,
    ],
    [
      'the path is backing off',
      {
        uploads: {
          leg: { kind: 'open' },
          pathBackoffUntilMs: new Map([[pathFold(relPath), T + 1]]),
        },
      },
      EMPTY_PLAN,
    ],
    [
      'the upload budget is spent',
      { budget: { downloads: WIDE, uploads: { count: 0, bytes: 0 }, digests: WIDE } },
      plan([], { deferred: 1 }),
    ],
  ];

  const remint = (
    relPath: RelPath,
    sha256: Sha256Hex,
    hints: StatHints,
    supersedes: AssetId | null,
  ): AssetPlan =>
    plan([
      { phase: 'bookkeeping', action: { kind: 'forget', assetId: UA } },
      {
        phase: 'upload',
        action: {
          kind: 'mint',
          relPath,
          name: rel('a.png'),
          sha256,
          byteLength: hints.size,
          hints,
          supersedes,
        },
      },
    ]);

  test('an edited file whose record is gone keeps its settlement while the mint is deferred', () => {
    const edited = {
      settlements: [settled(UA, 'a.png', SHA_A, H1)],
      disk: disk(present('a.png', H2, known(SHA_B))),
    };

    for (const [label, deferral, expected] of deferrals(rel('a.png'))) {
      expect(planAssetTick(tick({ ...edited, ...deferral })), label).toEqual(expected);
    }
    expect(planAssetTick(tick(edited))).toEqual(remint(rel('a.png'), SHA_B, H2, UA));
  });

  test('an edited file at its park path keeps its settlement while the mint is deferred, so it re-mints under the origin name', () => {
    const parked = {
      settlements: [settled(UA, PARKED_A, SHA_A, H1)],
      disk: disk(present(PARKED_A, H2, known(SHA_B))),
    };

    for (const [label, deferral, expected] of deferrals(PARKED_A)) {
      expect(planAssetTick(tick({ ...parked, ...deferral })), label).toEqual(expected);
    }
    expect(planAssetTick(tick(parked))).toEqual(remint(PARKED_A, SHA_B, H2, UA));
  });

  test('a crash-parked file whose record is gone keeps its settlement while the mint is deferred, so it re-mints under the origin name', () => {
    const crashParked = {
      settlements: [settled(UA, 'a.png', SHA_A, H1)],
      disk: disk(absent('a.png', 0), present(PARKED_A, H1, known(SHA_A))),
    };

    for (const [label, deferral, expected] of deferrals(PARKED_A)) {
      expect(planAssetTick(tick({ ...crashParked, ...deferral })), label).toEqual(expected);
    }
    expect(planAssetTick(tick(crashParked))).toEqual(remint(PARKED_A, SHA_A, H1, UA));
  });

  test('a settled file emptied locally is held as empty-file without a read, and neither replaces nor re-mints', () => {
    const emptied: StatHints = { ino: '7', size: 0, mtimeMs: 500 };
    const heldEmpty = plan([
      {
        phase: 'bookkeeping',
        action: {
          kind: 'open-hold',
          hold: {
            subject: { kind: 'path', fold: pathFold('a.png') },
            relPath: rel('a.png'),
            reason: 'empty-file',
            fingerprint: { kind: 'stat', hints: emptied },
            firstSeenMs: T,
          },
        },
      },
    ]);

    for (const manifest of [[rec(UA, 'a.png', SHA_A)], []]) {
      expect(
        planAssetTick(
          tick({
            manifest,
            settlements: [settled(UA, 'a.png', SHA_A, H1)],
            disk: disk(present('a.png', emptied, UNREAD)),
          }),
        ),
      ).toEqual(heldEmpty);
    }
  });

  test('an oversize edit whose record is gone holds the file and keeps the settlement for the mint once it fits', () => {
    expect(
      planAssetTick(
        tick({
          settlements: [settled(UA, PARKED_A, SHA_A, H1)],
          disk: disk(present(PARKED_A, H2, OVERSIZE)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: {
            kind: 'open-hold',
            hold: {
              subject: { kind: 'path', fold: pathFold(PARKED_A) },
              relPath: PARKED_A,
              reason: 'too-large',
              fingerprint: { kind: 'stat', hints: H2 },
              firstSeenMs: T,
            },
          },
        },
      ]),
    );
  });
});

describe('names that differ from a cloud name only by letter case', () => {
  const clashHold = (relPath: string, clashesWith: string): AssetHold => ({
    subject: { kind: 'path', fold: pathFold(relPath) },
    relPath: rel(relPath),
    reason: 'name-clash',
    fingerprint: { kind: 'clash', path: rel(relPath), clashesWith: rel(clashesWith) },
    firstSeenMs: T,
  });

  test('a file held for a case clash stays held while the cloud lists the clashing name', () => {
    const input = tick({
      manifest: [rec(A, 'Photo.png', SHA_A)],
      holds: [clashHold('photo.png', 'Photo.png')],
      cloudNames: new Set(['photo.png']),
      disk: disk(present('photo.png', H3, known(SHA_B)), absent('Photo.png', 0)),
    });

    expect(planAssetTick(input).steps.map((step) => step.action.kind)).not.toContain(
      'release-hold',
    );
    expect(planAssetTick(input).steps.map((step) => step.action.kind)).not.toContain('mint');
  });

  test('a file held for a case clash is released once the cloud no longer lists the clashing name', () => {
    const input = tick({
      manifest: [rec(A, 'Photo2.png', SHA_A)],
      holds: [clashHold('photo.png', 'Photo.png')],
      cloudNames: new Set(['photo2.png']),
      disk: disk(present('photo.png', H3, known(SHA_B))),
    });

    expect(planAssetTick(input).steps[0]).toEqual({
      phase: 'bookkeeping',
      action: { kind: 'release-hold', subject: { kind: 'path', fold: pathFold('photo.png') } },
    });
  });

  test('an incoming record whose disk entry is spelled with other letter case and holds other bytes is not written, and the local file waiting to upload carries the clash', () => {
    const record = rec(A, 'Photo.png', SHA_A);
    const input = tick({
      manifest: [record],
      diskSpellings: new Map([[pathFold('Photo.png'), rel('photo.png')]]),
      disk: disk(present('Photo.png', H3, known(SHA_B)), present('photo.png', H3, known(SHA_B))),
    });

    const kinds = planAssetTick(input).steps.map((step) => step.action.kind);
    expect(kinds).not.toContain('materialize');
    expect(kinds).not.toContain('open-hold');
    expect(kinds).toContain('mint');
  });

  test('an incoming record whose disk entry is spelled with other letter case, holds other bytes and is no file this device uploads is held as a clash naming that spelling', () => {
    const record = rec(A, 'Photo.png', SHA_A);
    const input = tick({
      manifest: [record],
      diskSpellings: new Map([[pathFold('Photo.png'), rel('photo.png')]]),
      disk: disk(present('Photo.png', H3, known(SHA_B))),
    });

    expect(planAssetTick(input)).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: {
            kind: 'open-hold',
            hold: {
              subject: { kind: 'asset', assetId: A },
              relPath: rel('Photo.png'),
              reason: 'name-clash',
              fingerprint: { kind: 'clash', path: rel('Photo.png'), clashesWith: rel('photo.png') },
              firstSeenMs: T,
            },
          },
        },
      ]),
    );
  });

  test('a record held for a case clash with a disk spelling is released once the disk no longer spells it that way', () => {
    const record = rec(A, 'Photo.png', SHA_A);
    const hold: AssetHold = {
      subject: { kind: 'asset', assetId: A },
      relPath: rel('Photo.png'),
      reason: 'name-clash',
      fingerprint: { kind: 'clash', path: rel('Photo.png'), clashesWith: rel('photo.png') },
      firstSeenMs: T,
    };
    const held = tick({
      manifest: [record],
      holds: [hold],
      diskSpellings: new Map([[pathFold('Photo.png'), rel('photo.png')]]),
      disk: disk(present('Photo.png', H3, known(SHA_B))),
    });
    const freed = tick({ manifest: [record], holds: [hold], disk: disk(absent('Photo.png', 0)) });

    expect(planAssetTick(held)).toEqual(EMPTY_PLAN);
    expect(planAssetTick(freed).steps.map((step) => step.action.kind)).toEqual([
      'release-hold',
      'materialize',
    ]);
  });

  test('an incoming record whose disk entry is spelled with other letter case and holds the same bytes is settled under the disk spelling, and that file is not uploaded', () => {
    const record = rec(A, 'Photo.png', SHA_A);
    const input = tick({
      manifest: [record],
      diskSpellings: new Map([[pathFold('Photo.png'), rel('photo.png')]]),
      disk: disk(present('Photo.png', H3, known(SHA_A)), present('photo.png', H3, known(SHA_A))),
    });

    expect(planAssetTick(input)).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: {
            kind: 'settle',
            row: { ...row(A, 'photo.png', SHA_A, H3, 0), cloudPath: rel('Photo.png') },
            cause: 'adopt',
          },
        },
      ]),
    );
  });

  test('a deleted name that the disk folds onto a settled file is that file, not a new one to upload', () => {
    const input = tick({
      manifest: [rec(A, 'strasse.png', SHA_A)],
      settlements: [row(A, 'strasse.png', SHA_A, H3)],
      disk: disk(present('strasse.png', H3, known(SHA_A)), present('Straße.png', H3, known(SHA_A))),
    });

    expect(planAssetTick(input)).toEqual(EMPTY_PLAN);
  });

  test("a settled record whose path the disk resolves to another settled record's file is forgotten and held as a clash naming that file, and nothing is trashed or uploaded", () => {
    const input = tick({
      manifest: [rec(A, 'strasse.png', SHA_A), rec(B, 'Straße.png', SHA_A)],
      settlements: [row(A, 'strasse.png', SHA_A, H3), row(B, 'Straße.png', SHA_A, H3)],
      settledAliases: new Map([[B, rel('strasse.png')]]),
      disk: disk(present('strasse.png', H3, known(SHA_A)), present('Straße.png', H3, known(SHA_A))),
    });

    expect(planAssetTick(input)).toEqual(
      plan([
        { phase: 'bookkeeping', action: { kind: 'forget', assetId: B } },
        {
          phase: 'bookkeeping',
          action: {
            kind: 'open-hold',
            hold: {
              subject: { kind: 'asset', assetId: B },
              relPath: rel('Straße.png'),
              reason: 'name-clash',
              fingerprint: {
                kind: 'clash',
                path: rel('Straße.png'),
                clashesWith: rel('strasse.png'),
              },
              firstSeenMs: T,
            },
          },
        },
      ]),
    );
  });

  test("a settled record deleted in the cloud whose path the disk resolves to another settled record's file is forgotten without trashing that file", () => {
    const input = tick({
      manifest: [rec(A, 'strasse.png', SHA_A)],
      settlements: [row(A, 'strasse.png', SHA_A, H3), row(B, 'Straße.png', SHA_A, H3)],
      settledAliases: new Map([[B, rel('strasse.png')]]),
      disk: disk(present('strasse.png', H3, known(SHA_A)), present('Straße.png', H3, known(SHA_A))),
    });

    expect(planAssetTick(input)).toEqual(
      plan([{ phase: 'bookkeeping', action: { kind: 'forget', assetId: B } }]),
    );
  });

  test('an incoming record whose disk entry is a file another record has settled is held as a clash naming that file even when the bytes match, and nothing is adopted', () => {
    const input = tick({
      manifest: [rec(A, 'Straße.png', SHA_A), rec(B, 'strasse.png', SHA_A)],
      settlements: [row(B, 'strasse.png', SHA_A, H3)],
      diskSpellings: new Map([[pathFold('Straße.png'), rel('strasse.png')]]),
      disk: disk(present('Straße.png', H3, known(SHA_A)), present('strasse.png', H3, known(SHA_A))),
    });

    expect(planAssetTick(input)).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: {
            kind: 'open-hold',
            hold: {
              subject: { kind: 'asset', assetId: A },
              relPath: rel('Straße.png'),
              reason: 'name-clash',
              fingerprint: {
                kind: 'clash',
                path: rel('Straße.png'),
                clashesWith: rel('strasse.png'),
              },
              firstSeenMs: T,
            },
          },
        },
      ]),
    );
  });
});

describe('R16 and R18 local rename pairing (rows 20a to 20d)', () => {
  const record = rec(A, 'a.png', SHA_A);
  const settlement = settled(A, 'a.png', SHA_A, H1);

  test('row 20a: an appeared file with the vanished inode renames the record, no digest read', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(absent('a.png', 100), present('b.png', H1, UNREAD)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: { kind: 'rename-remote', settlement, record, to: rel('b.png') },
        },
      ]),
    );
  });

  test('row 20b: an appeared file with the vanished digest renames the record', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(absent('a.png', 100), present('b.png', H3, known(SHA_A))),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: { kind: 'rename-remote', settlement, record, to: rel('b.png') },
        },
      ]),
    );
  });

  test('row 20b: an unread appeared file beside a vanished settlement wants its digest first', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(absent('a.png', 100), present('b.png', H3, UNREAD)),
        }),
      ),
    ).toEqual(plan([], { wantDigest: [rel('b.png')] }));
  });

  test('row 20a: a file with other bytes on the vanished inode is a new file, and the vanished one is deleted', () => {
    const result = planAssetTick(
      tick({
        manifest: [record],
        settlements: [settlement],
        disk: disk(absent('a.png', 5_000), present('b.png', { ...H1, mtimeMs: 400 }, known(SHA_B))),
      }),
    );

    expect(result.steps.map((step) => [step.phase, step.action.kind])).toEqual([
      ['upload', 'mint'],
      ['delete', 'tombstone-remote'],
    ]);
    expect(result.steps[0]?.action).toMatchObject({ relPath: 'b.png', sha256: SHA_B });
    expect(result.steps[1]?.action).toMatchObject({ settlement, record });
  });

  test('row 20a: an unread file with changed stat on the vanished inode wants its digest before any pairing', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(
            absent('a.png', 100),
            present('b.png', { ...H1, size: 12, mtimeMs: 400 }, UNREAD),
          ),
        }),
      ),
    ).toEqual(plan([], { wantDigest: [rel('b.png')] }));
  });

  test('row 20c: a case-only rename renames the cloud record to the new spelling', () => {
    const input = tick({
      manifest: [record],
      settlements: [settlement],
      disk: disk(absent('a.png', 100), present('A.png', H1, UNREAD)),
    });

    expect(planAssetTick(input)).toEqual(
      plan([
        {
          phase: 'rename',
          action: { kind: 'rename-remote', settlement, record, to: rel('A.png') },
        },
      ]),
    );
  });

  test('row 20c: a case-only rename that carries an edit renames the cloud record, and its bytes go up once uploads reopen', () => {
    const closed = { leg: { kind: 'closed', untilMs: T + 30_000, cause: 'storage-full' } } as const;
    const rename = {
      phase: 'rename',
      action: { kind: 'rename-remote', settlement, record, to: rel('A.png') },
    } as const;

    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          uploads: { ...closed, pathBackoffUntilMs: new Map() },
          disk: disk(absent('a.png', 100), present('A.png', H2, known(SHA_B))),
        }),
      ),
    ).toEqual(plan([rename]));

    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(absent('a.png', 100), present('A.png', H2, known(SHA_B))),
        }),
      ),
    ).toEqual(
      plan([
        rename,
        {
          phase: 'upload',
          action: {
            kind: 'replace',
            settlement,
            record,
            at: rel('A.png'),
            sha256: SHA_B,
            byteLength: 12,
            hints: H2,
            ifMatch: etag(SHA_A),
          },
        },
      ]),
    );
  });

  test('row 20c: a case-only rename that carries an edit, while the cloud renamed the record, moves to the cloud name and replaces there', () => {
    const moved = rec(A, 'c.png', SHA_A);
    const result = planAssetTick(
      tick({
        manifest: [moved],
        settlements: [settlement],
        disk: disk(absent('a.png', 100), present('A.png', H2, known(SHA_B)), absent('c.png', 0)),
      }),
    );

    expect(result.steps.map((step) => [step.phase, step.action.kind])).toEqual([
      ['rename', 'move-local'],
      ['upload', 'replace'],
    ]);
    expect(result.steps[0]?.action).toMatchObject({ from: 'A.png', to: 'c.png' });
    expect(result.steps[1]?.action).toMatchObject({
      at: 'c.png',
      ifMatch: etag(SHA_A),
      sha256: SHA_B,
    });
  });

  test('both sides renamed to one cloud-equivalent name with a local edit commits the path only, keeping the settled digest and hints', () => {
    const moved = rec(A, 'b.png', SHA_A);

    expect(
      planAssetTick(
        tick({
          manifest: [moved],
          settlements: [settlement],
          uploads: {
            leg: { kind: 'closed', untilMs: T + 30_000, cause: 'storage-full' },
            pathBackoffUntilMs: new Map(),
          },
          disk: disk(absent('a.png', 100), present('B.png', H2, known(SHA_B))),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: {
            kind: 'settle',
            row: {
              ...settlement,
              relPath: rel('B.png'),
              relPathFold: pathFold('B.png'),
              cloudPath: rel('b.png'),
            },
            cause: 'moved',
          },
        },
      ]),
    );
  });

  test('row 20d: the same inode under a second spelling while the settled path still stats plans nothing until its folder no longer holds the old spelling, then renames the cloud record', () => {
    const input = tick({
      manifest: [record],
      settlements: [settlement],
      disk: disk(present('a.png', H1, UNREAD), present('A.png', H1, UNREAD)),
    });

    expect(planAssetTick(input)).toEqual(EMPTY_PLAN);
    expect(planAssetTick({ ...input, caseRenames: new Map([[pathFold('A.png'), A]]) })).toEqual(
      plan([
        {
          phase: 'rename',
          action: { kind: 'rename-remote', settlement, record, to: rel('A.png') },
        },
      ]),
    );
  });

  test('both sides renamed: the cloud wins and the local file moves to the cloud path', () => {
    const moved = rec(A, 'c.png', SHA_A);

    expect(
      planAssetTick(
        tick({
          manifest: [moved],
          settlements: [settlement],
          disk: disk(absent('a.png', 100), present('b.png', H1, UNREAD), absent('c.png', 0)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: {
            kind: 'move-local',
            settlement,
            record: moved,
            from: rel('b.png'),
            to: rel('c.png'),
          },
        },
      ]),
    );
  });

  test('a pair whose record is gone mints the appeared file as the successor of the row', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [],
          settlements: [settlement],
          disk: disk(absent('a.png', 100), present('b.png', H1, known(SHA_A))),
        }),
      ),
    ).toEqual(
      plan([
        { phase: 'bookkeeping', action: { kind: 'forget', assetId: A } },
        {
          phase: 'upload',
          action: {
            kind: 'mint',
            relPath: rel('b.png'),
            name: rel('b.png'),
            sha256: SHA_A,
            byteLength: 10,
            hints: H1,
            supersedes: A,
          },
        },
      ]),
    );
  });

  test('an appeared file already at the record path of an unconfirmed settlement settles there', () => {
    const claimed = settled(A, 'a.png', SHA_A, null);
    const movedRecord = rec(A, 'b.png', SHA_A);

    expect(
      planAssetTick(
        tick({
          manifest: [movedRecord],
          settlements: [claimed],
          disk: disk(absent('a.png', 0), present('b.png', H3, known(SHA_A))),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: { kind: 'settle', row: row(A, 'b.png', SHA_A, H3), cause: 'adopt' },
        },
      ]),
    );
  });

  test('pairing runs over the complete sets: two renames in one tick pair by inode, not by order', () => {
    const settlementB = settled(B, 'b.png', SHA_B, H3);
    const recordB = rec(B, 'b.png', SHA_B);
    const result = planAssetTick(
      tick({
        manifest: [record, recordB],
        settlements: [settlement, settlementB],
        disk: disk(
          absent('a.png', 100),
          absent('b.png', 100),
          present('x.png', H3, UNREAD),
          present('y.png', H1, UNREAD),
        ),
      }),
    );

    expect(result.steps.map((step) => step.action)).toEqual([
      { kind: 'rename-remote', settlement, record, to: rel('y.png') },
      {
        kind: 'rename-remote',
        settlement: settlementB,
        record: recordB,
        to: rel('x.png'),
      },
    ]);
  });
  test('a vanished file found under a new name, while the cloud moved it to a path already holding its bytes, settles there and uploads the new name as its own file', () => {
    const result = planAssetTick(
      tick({
        manifest: [rec(A, 'c.png', SHA_A)],
        settlements: [settlement],
        disk: disk(
          absent('a.png', 100),
          present('b.png', H1, known(SHA_A)),
          present('c.png', H3, known(SHA_A)),
        ),
      }),
    );

    expect(result.steps.map((step) => [step.phase, step.action.kind])).toEqual([
      ['rename', 'settle'],
      ['upload', 'mint'],
    ]);
    expect(result.steps[0]?.action).toMatchObject({ row: { relPath: 'c.png' }, cause: 'moved' });
    expect(result.steps[1]?.action).toMatchObject({
      relPath: 'b.png',
      sha256: SHA_A,
      supersedes: null,
    });
  });
});

describe('R12 to R14 mint and refusal (rows 21 to 24)', () => {
  const candidate = present('c.png', H1, known(SHA_C));
  const mint = {
    phase: 'upload' as const,
    action: {
      kind: 'mint' as const,
      relPath: rel('c.png'),
      name: rel('c.png'),
      sha256: SHA_C,
      byteLength: 10,
      hints: H1,
      supersedes: null,
    },
  };

  function hold(
    fingerprint: AssetHold['fingerprint'],
    reason: AssetHold['reason'] = 'unsupported-file',
  ): AssetHold {
    return {
      subject: { kind: 'path', fold: pathFold('c.png') },
      relPath: rel('c.png'),
      reason,
      fingerprint,
      firstSeenMs: T - 1,
    };
  }

  test('a stored-spelling hold preserves an unobserved path and releases after a healthy observation', () => {
    const held = hold({ kind: 'spelling' }, 'permission');
    expect(planAssetTick(tick({ holds: [held] }))).toEqual(EMPTY_PLAN);
    expect(planAssetTick(tick({ disk: disk(candidate), holds: [held] }))).toEqual(
      plan([
        { phase: 'bookkeeping', action: { kind: 'release-hold', subject: held.subject } },
        mint,
      ]),
    );
  });

  test('row 21: a hold whose fingerprint still matches suppresses the mint', () => {
    expect(
      planAssetTick(
        tick({ disk: disk(candidate), holds: [hold({ kind: 'bytes', sha256: SHA_C })] }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('row 21: a hold whose bytes changed releases and the new bytes mint', () => {
    expect(
      planAssetTick(
        tick({ disk: disk(candidate), holds: [hold({ kind: 'bytes', sha256: SHA_A })] }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: { kind: 'release-hold', subject: { kind: 'path', fold: pathFold('c.png') } },
        },
        mint,
      ]),
    );
  });

  test('row 21: a hold on a vanished path releases', () => {
    expect(
      planAssetTick(
        tick({
          disk: disk(absent('c.png', 0)),
          holds: [hold({ kind: 'name', path: rel('c.png') })],
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: { kind: 'release-hold', subject: { kind: 'path', fold: pathFold('c.png') } },
        },
      ]),
    );
  });

  test('row 22: a closed upload leg suppresses the mint until it reopens', () => {
    expect(
      planAssetTick(
        tick({
          disk: disk(candidate),
          uploads: {
            leg: { kind: 'closed', untilMs: T + 1, cause: 'throttled' },
            pathBackoffUntilMs: new Map(),
          },
        }),
      ),
    ).toEqual(EMPTY_PLAN);
    expect(
      planAssetTick(
        tick({
          disk: disk(candidate),
          uploads: {
            leg: { kind: 'closed', untilMs: T, cause: 'storage-full' },
            pathBackoffUntilMs: new Map(),
          },
        }),
      ),
    ).toEqual(plan([mint]));
  });

  test('row 22: a per-path backoff suppresses only that path', () => {
    const other = present('d.png', H3, known(SHA_B));
    const result = planAssetTick(
      tick({
        disk: disk(candidate, other),
        uploads: {
          leg: { kind: 'open' },
          pathBackoffUntilMs: new Map([[pathFold('c.png'), T + 1]]),
        },
      }),
    );

    expect(result.steps.map((step) => step.action)).toEqual([
      {
        kind: 'mint',
        relPath: rel('d.png'),
        name: rel('d.png'),
        sha256: SHA_B,
        byteLength: 10,
        hints: H3,
        supersedes: null,
      },
    ]);
  });

  test('row 23: an oversize file opens a stat-fingerprinted too-large hold and is never read', () => {
    expect(planAssetTick(tick({ disk: disk(present('c.png', H1, OVERSIZE)) }))).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: {
            kind: 'open-hold',
            hold: {
              subject: { kind: 'path', fold: pathFold('c.png') },
              relPath: rel('c.png'),
              reason: 'too-large',
              fingerprint: { kind: 'stat', hints: H1 },
              firstSeenMs: T,
            },
          },
        },
      ]),
    );
  });

  test('row 23: an existing too-large hold with the same stat is not reopened', () => {
    expect(
      planAssetTick(
        tick({
          disk: disk(present('c.png', H1, OVERSIZE)),
          holds: [hold({ kind: 'stat', hints: H1 }, 'too-large')],
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('a too-large hold the cloud refused on its bytes stays the same hold, now on the file stat, once the file reads over the cap', () => {
    const refused = hold({ kind: 'bytes', sha256: SHA_C }, 'too-large');
    expect(
      planAssetTick(tick({ disk: disk(present('c.png', H1, OVERSIZE)), holds: [refused] })),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: {
            kind: 'open-hold',
            hold: { ...refused, fingerprint: { kind: 'stat', hints: H1 } },
          },
        },
      ]),
    );
  });

  test('a too-large hold on a file that grew while it stays over the cap keeps its first-seen time', () => {
    const refused = hold({ kind: 'stat', hints: H1 }, 'too-large');
    expect(
      planAssetTick(tick({ disk: disk(present('c.png', H2, OVERSIZE)), holds: [refused] })),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: {
            kind: 'open-hold',
            hold: { ...refused, fingerprint: { kind: 'stat', hints: H2 } },
          },
        },
      ]),
    );
  });

  test('an unsupported-file hold on a file that now reads over the cap is released for a new too-large hold', () => {
    expect(
      planAssetTick(
        tick({
          disk: disk(present('c.png', H1, OVERSIZE)),
          holds: [hold({ kind: 'bytes', sha256: SHA_C }, 'unsupported-file')],
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: { kind: 'release-hold', subject: { kind: 'path', fold: pathFold('c.png') } },
        },
        {
          phase: 'bookkeeping',
          action: {
            kind: 'open-hold',
            hold: {
              subject: { kind: 'path', fold: pathFold('c.png') },
              relPath: rel('c.png'),
              reason: 'too-large',
              fingerprint: { kind: 'stat', hints: H1 },
              firstSeenMs: T,
            },
          },
        },
      ]),
    );
  });

  test('a new empty file is read, then minted at zero bytes, and no hold opens', () => {
    const empty: StatHints = { ino: '11', size: 0, mtimeMs: 400 };
    const emptySha =
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' as Sha256Hex;
    expect(planAssetTick(tick({ disk: disk(present('c.png', empty, UNREAD)) }))).toEqual(
      plan([], { wantDigest: [rel('c.png')] }),
    );
    expect(planAssetTick(tick({ disk: disk(present('c.png', empty, known(emptySha))) }))).toEqual(
      plan([
        {
          ...mint,
          action: { ...mint.action, sha256: emptySha, byteLength: 0, hints: empty },
        },
      ]),
    );
  });

  test('nonempty JSON is planned for upload like any other file', () => {
    const path = 'data/options.json';
    const json = present(path, H1, known(SHA_A));
    expect(planAssetTick(tick({ disk: disk(json) })).steps).toEqual([
      {
        phase: 'upload',
        action: {
          kind: 'mint',
          relPath: rel(path),
          name: rel(path),
          sha256: SHA_A,
          byteLength: H1.size,
          hints: H1,
          supersedes: null,
        },
      },
    ]);
  });

  test('an empty-file hold releases once the file has bytes, and the file then mints', () => {
    const empty: StatHints = { ino: '7', size: 0, mtimeMs: 50 };
    expect(
      planAssetTick(
        tick({
          disk: disk(candidate),
          holds: [hold({ kind: 'stat', hints: empty }, 'empty-file')],
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: { kind: 'release-hold', subject: { kind: 'path', fold: pathFold('c.png') } },
        },
        mint,
      ]),
    );
  });

  test('row 24: an unpaired appeared file mints with its digest and hints', () => {
    expect(planAssetTick(tick({ disk: disk(candidate) }))).toEqual(plan([mint]));
  });

  test('row 24: an unread appeared file wants its digest before minting', () => {
    expect(planAssetTick(tick({ disk: disk(present('c.png', H1, UNREAD)) }))).toEqual(
      plan([], { wantDigest: [rel('c.png')] }),
    );
  });

  test('a 429 closes the whole leg: neither a mint nor a replace goes out', () => {
    const record = rec(A, 'a.png', SHA_A);
    const settlement = settled(A, 'a.png', SHA_A, H1);

    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(candidate, present('a.png', H2, known(SHA_B))),
          uploads: {
            leg: { kind: 'closed', untilMs: T + 168_000, cause: 'throttled' },
            pathBackoffUntilMs: new Map(),
          },
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });
});

describe('a same-bytes copy under a new name is its own file', () => {
  const record = rec(A, 'a.png', SHA_A);
  const settlement = settled(A, 'a.png', SHA_A, H1);

  test('a copy beside its settled original mints as its own record', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(present('a.png', H1, UNREAD), present('copy.png', H3, known(SHA_A))),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'upload',
          action: {
            kind: 'mint',
            relPath: rel('copy.png'),
            name: rel('copy.png'),
            sha256: SHA_A,
            byteLength: 10,
            hints: H3,
            supersedes: null,
          },
        },
      ]),
    );
  });

  test('once the copy has its own record, deleting the original tombstones only the original', () => {
    const copy = rec(B, 'copy.png', SHA_A);

    expect(
      planAssetTick(
        tick({
          manifest: [record, copy],
          settlements: [settlement, settled(B, 'copy.png', SHA_A, H3)],
          disk: disk(absent('a.png', 5000), present('copy.png', H3, UNREAD)),
        }),
      ),
    ).toEqual(
      plan([{ phase: 'delete', action: { kind: 'tombstone-remote', settlement, record } }]),
    );
  });
});

describe('R11 ordering, budgets and deferral', () => {
  test('one tick carrying a create, a rename, a replace and a delete applies all four in phase order', () => {
    const created = rec(N, 'new.png', SHA_C);
    const renamed = rec(A, 'moved.png', SHA_A);
    const replaced = rec(B, 'b.png', SHA_C);
    const settlementA = settled(A, 'a.png', SHA_A, H1);
    const settlementB = settled(B, 'b.png', SHA_B, H3);
    const settlementD = settled('asset-d' as AssetId, 'd.png', SHA_B, H2);

    expect(
      planAssetTick(
        tick({
          manifest: [created, renamed, replaced],
          settlements: [settlementA, settlementB, settlementD],
          disk: disk(
            absent('new.png', 0),
            present('a.png', H1, UNREAD),
            absent('moved.png', 0),
            present('b.png', H3, UNREAD),
            present('d.png', H2, UNREAD),
          ),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: {
            kind: 'move-local',
            settlement: settlementA,
            record: renamed,
            from: rel('a.png'),
            to: rel('moved.png'),
          },
        },
        {
          phase: 'materialize',
          action: { kind: 'materialize', record: created, occupant: null, cause: 'new' },
        },
        {
          phase: 'redownload',
          action: {
            kind: 'redownload',
            settlement: settlementB,
            record: replaced,
            at: rel('b.png'),
          },
        },
        { phase: 'delete', action: { kind: 'trash-local', settlement: settlementD } },
      ]),
    );
  });

  test('a rename out of a.png plus a new record at a.png moves first, then materializes onto the freed path', () => {
    const renamed = rec(A, 'b.png', SHA_A);
    const created = rec(N, 'a.png', SHA_C);
    const settlement = settled(A, 'a.png', SHA_A, H1);

    expect(
      planAssetTick(
        tick({
          manifest: [renamed, created],
          settlements: [settlement],
          disk: disk(present('a.png', H1, UNREAD), absent('b.png', 0)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: {
            kind: 'move-local',
            settlement,
            record: renamed,
            from: rel('a.png'),
            to: rel('b.png'),
          },
        },
        {
          phase: 'materialize',
          action: { kind: 'materialize', record: created, occupant: null, cause: 'new' },
        },
      ]),
    );
  });

  test('a trash that frees a path another record needs moves up to the free phase', () => {
    const created = rec(N, 'a.png', SHA_C);
    const settlement = settled(A, 'a.png', SHA_A, H1);

    expect(
      planAssetTick(
        tick({
          manifest: [created],
          settlements: [settlement],
          disk: disk(present('a.png', H1, UNREAD)),
        }),
      ),
    ).toEqual(
      plan([
        { phase: 'free', action: { kind: 'trash-local', settlement } },
        {
          phase: 'materialize',
          action: { kind: 'materialize', record: created, occupant: null, cause: 'new' },
        },
      ]),
    );
  });

  test('a chained rename waits for the tick after the occupant leaves, with no notice', () => {
    const recordA = rec(A, 'b.png', SHA_A);
    const recordB = rec(B, 'c.png', SHA_B);
    const settlementA = settled(A, 'a.png', SHA_A, H1);
    const settlementB = settled(B, 'b.png', SHA_B, H3);

    expect(
      planAssetTick(
        tick({
          manifest: [recordA, recordB],
          settlements: [settlementA, settlementB],
          disk: disk(
            present('a.png', H1, UNREAD),
            present('b.png', H3, UNREAD),
            absent('c.png', 0),
          ),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: {
            kind: 'move-local',
            settlement: settlementB,
            record: recordB,
            from: rel('b.png'),
            to: rel('c.png'),
          },
        },
      ]),
    );
  });

  test('materializations beyond the download budget are deferred and counted', () => {
    const records = [
      rec(A, 'a.png', SHA_A, 10),
      rec(B, 'b.png', SHA_B, 10),
      rec(N, 'n.png', SHA_C, 10),
    ];
    const result = planAssetTick(
      tick({
        manifest: records,
        disk: disk(absent('a.png', 0), absent('b.png', 0), absent('n.png', 0)),
        budget: { downloads: { count: 2, bytes: 1000 }, uploads: WIDE, digests: WIDE },
      }),
    );

    expect(result.steps.map((step) => step.action)).toEqual([
      { kind: 'materialize', record: records[0], occupant: null, cause: 'new' },
      { kind: 'materialize', record: records[1], occupant: null, cause: 'new' },
    ]);
    expect(result.deferred).toBe(1);
  });

  test('a download larger than the whole byte budget is admitted alone, and the next waits for a later tick', () => {
    const big = rec(A, 'a.png', SHA_A, 900);
    const small = rec(B, 'b.png', SHA_B, 50);
    const result = planAssetTick(
      tick({
        manifest: [big, small],
        disk: disk(absent('a.png', 0), absent('b.png', 0)),
        budget: { downloads: { count: 10, bytes: 100 }, uploads: WIDE, digests: WIDE },
      }),
    );

    expect(result.steps.map((step) => step.action)).toEqual([
      { kind: 'materialize', record: big, occupant: null, cause: 'new' },
    ]);
    expect(result.deferred).toBe(1);
  });

  test('a small download after a small one stays inside the byte budget', () => {
    const first = rec(A, 'a.png', SHA_A, 40);
    const second = rec(B, 'b.png', SHA_B, 50);
    const third = rec(N, 'n.png', SHA_C, 20);
    const result = planAssetTick(
      tick({
        manifest: [first, second, third],
        disk: disk(absent('a.png', 0), absent('b.png', 0), absent('n.png', 0)),
        budget: { downloads: { count: 10, bytes: 100 }, uploads: WIDE, digests: WIDE },
      }),
    );

    expect(result.steps.map((step) => step.action)).toEqual([
      { kind: 'materialize', record: first, occupant: null, cause: 'new' },
      { kind: 'materialize', record: second, occupant: null, cause: 'new' },
    ]);
    expect(result.deferred).toBe(1);
  });

  test('uploads beyond the upload budget are deferred; renames and deletes are never budgeted', () => {
    const settlement = settled(A, 'a.png', SHA_A, H1);
    const result = planAssetTick(
      tick({
        manifest: [rec(A, 'moved.png', SHA_A)],
        settlements: [settlement],
        disk: disk(
          present('a.png', H1, UNREAD),
          absent('moved.png', 0),
          present('x.png', H2, known(SHA_B)),
          present('y.png', H3, known(SHA_C)),
        ),
        budget: {
          downloads: { count: 0, bytes: 0 },
          uploads: { count: 1, bytes: 1000 },
          digests: WIDE,
        },
      }),
    );

    expect(result.steps.map((step) => [step.phase, step.action.kind])).toEqual([
      ['rename', 'move-local'],
      ['upload', 'mint'],
    ]);
    expect(result.deferred).toBe(1);
  });

  test('digest wants are ordered by priority and truncated by the digest budget', () => {
    const settlement = settled(A, 'a.png', SHA_A, H1);
    const result = planAssetTick(
      tick({
        manifest: [rec(A, 'a.png', SHA_A), rec(N, 'n.png', SHA_C)],
        settlements: [settlement],
        disk: disk(
          absent('a.png', 100),
          present('n.png', { ino: '31', size: 10, mtimeMs: 1 }, UNREAD),
          present('cand.png', { ino: '32', size: 10, mtimeMs: 1 }, UNREAD),
          present('z.png', { ino: '33', size: 10, mtimeMs: 1 }, UNREAD),
        ),
        budget: { downloads: WIDE, uploads: WIDE, digests: { count: 2, bytes: 1000 } },
      }),
    );

    expect(result.wantDigest).toEqual([rel('cand.png'), rel('z.png')]);
    expect(result.deferred).toBe(1);
  });
  test('a settled file missing on disk takes the download budget before a record new to this folder, whatever their ids', () => {
    const restored = rec(N, 'n.png', SHA_C);
    const fresh = rec(A, 'a.png', SHA_A);
    const result = planAssetTick(
      tick({
        manifest: [fresh, restored],
        settlements: [settled(N, 'n.png', SHA_C, null)],
        disk: disk(absent('a.png', 0), absent('n.png', 100)),
        budget: { downloads: { count: 1, bytes: 1000 }, uploads: WIDE, digests: WIDE },
      }),
    );

    expect(result.steps.map((step) => step.action)).toEqual([
      { kind: 'materialize', record: restored, occupant: null, cause: 'new' },
    ]);
    expect(result.deferred).toBe(1);
  });

  test('a cloud listing of 250,000 files new to this folder plans without overflowing the stack', () => {
    const manifest = Array.from({ length: 250_000 }, (_, index) =>
      rec(`asset-${index}` as AssetId, `bulk/${index}.png`, SHA_A),
    );

    expect(planTick(tick({ manifest }))).toEqual(plan([]));
  });
});

describe('R7 rename cycles park one member', () => {
  const UA = '0a000000-0000-4000-8000-000000000001' as AssetId;
  const UB = '0b000000-0000-4000-8000-000000000002' as AssetId;

  test('a swap parks the lowest member, then the other member moves onto the parked path in the same tick', () => {
    const recordA = rec(A, 'b.png', SHA_A);
    const recordB = rec(B, 'a.png', SHA_B);
    const settlementA = settled(A, 'a.png', SHA_A, H1);
    const settlementB = settled(B, 'b.png', SHA_B, H3);

    expect(
      planAssetTick(
        tick({
          manifest: [recordA, recordB],
          settlements: [settlementA, settlementB],
          disk: disk(present('a.png', H1, UNREAD), present('b.png', H3, UNREAD)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'park',
          action: {
            kind: 'park-local',
            settlement: settlementA,
            record: recordA,
            from: rel('a.png'),
            to: rel('a.sync-park-asset-a.png'),
          },
        },
        {
          phase: 'rename',
          action: {
            kind: 'move-local',
            settlement: settlementB,
            record: recordB,
            from: rel('b.png'),
            to: rel('a.png'),
          },
        },
      ]),
    );
  });

  test('the parked member lands on its target on the next tick once custody moved it', () => {
    const recordA = rec(A, 'b.png', SHA_A);
    const recordB = rec(B, 'a.png', SHA_B);
    const settlementA = settled(A, 'a.sync-park-asset-a.png', SHA_A, H1);
    const settlementB = settled(B, 'a.png', SHA_B, H3);

    expect(
      planAssetTick(
        tick({
          manifest: [recordA, recordB],
          settlements: [settlementA, settlementB],
          disk: disk(
            present('a.sync-park-asset-a.png', H1, UNREAD),
            present('a.png', H3, UNREAD),
            absent('b.png', 0),
          ),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: {
            kind: 'move-local',
            settlement: settlementA,
            record: recordA,
            from: rel('a.sync-park-asset-a.png'),
            to: rel('b.png'),
          },
        },
      ]),
    );
  });

  test('a three-cycle parks one member, moves the member whose target it freed, and lets the third wait', () => {
    const recordA = rec(A, 'b.png', SHA_A);
    const recordB = rec(B, 'c.png', SHA_B);
    const recordN = rec(N, 'a.png', SHA_C);
    const settlementA = settled(A, 'a.png', SHA_A, H1);
    const settlementB = settled(B, 'b.png', SHA_B, H3);
    const settlementN = settled(N, 'c.png', SHA_C, { ino: '13', size: 10, mtimeMs: 400 });

    expect(
      planAssetTick(
        tick({
          manifest: [recordA, recordB, recordN],
          settlements: [settlementA, settlementB, settlementN],
          disk: disk(
            present('a.png', H1, UNREAD),
            present('b.png', H3, UNREAD),
            present('c.png', { ino: '13', size: 10, mtimeMs: 400 }, UNREAD),
          ),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'park',
          action: {
            kind: 'park-local',
            settlement: settlementA,
            record: recordA,
            from: rel('a.png'),
            to: rel('a.sync-park-asset-a.png'),
          },
        },
        {
          phase: 'rename',
          action: {
            kind: 'move-local',
            settlement: settlementN,
            record: recordN,
            from: rel('c.png'),
            to: rel('a.png'),
          },
        },
      ]),
    );
  });

  test('a cycle member whose file is busy or settling breaks nothing this tick', () => {
    const recordA = rec(A, 'b.png', SHA_A);
    const recordB = rec(B, 'a.png', SHA_B);
    const settlementA = settled(A, 'a.png', SHA_A, H1);
    const settlementB = settled(B, 'b.png', SHA_B, H3);

    expect(
      planAssetTick(
        tick({
          manifest: [recordA, recordB],
          settlements: [settlementA, settlementB],
          disk: disk(present('a.png', H1, UNREAD), settling('b.png')),
        }),
      ),
    ).toEqual(plan([]));
  });

  test('a crash after the park rename pairs the parked file by inode and finishes the swap with no fetch', () => {
    const PARKED_A = parkingPath(rel('a.png'), UA);
    const recordA = rec(UA, 'b.png', SHA_A);
    const recordB = rec(UB, 'a.png', SHA_B);
    const settlementA = settled(UA, 'a.png', SHA_A, H1);
    const settlementB = settled(UB, 'b.png', SHA_B, H3);

    expect(
      planAssetTick(
        tick({
          manifest: [recordA, recordB],
          settlements: [settlementA, settlementB],
          disk: disk(
            absent('a.png', 0),
            present(PARKED_A, H1, UNREAD),
            present('b.png', H3, UNREAD),
          ),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: {
            kind: 'move-local',
            settlement: settlementB,
            record: recordB,
            from: rel('b.png'),
            to: rel('a.png'),
          },
        },
      ]),
    );

    const settlementBMoved = settled(UB, 'a.png', SHA_B, H3);
    expect(
      planAssetTick(
        tick({
          manifest: [recordA, recordB],
          settlements: [settlementA, settlementBMoved],
          disk: disk(
            present(PARKED_A, H1, UNREAD),
            present('a.png', H3, UNREAD),
            absent('b.png', 0),
          ),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: {
            kind: 'move-local',
            settlement: settlementA,
            record: recordA,
            from: rel(PARKED_A),
            to: rel('b.png'),
          },
        },
      ]),
    );
  });

  test('a settlement displaced from its fold never treats the newcomer file as its own edit', () => {
    const recordB = rec(B, 'a.png', SHA_B);
    const stale = settled(A, 'a.png', SHA_A, H1);
    const newcomer = row(B, 'a.png', SHA_B, H3, 2);

    expect(
      planAssetTick(
        tick({
          manifest: [recordB],
          settlements: [stale, newcomer],
          disk: disk(present('a.png', H3, known(SHA_B))),
        }),
      ),
    ).toEqual(plan([{ phase: 'bookkeeping', action: { kind: 'forget', assetId: A } }]));
  });

  test('a crash-parked file whose record went back to the origin moves home; the park name never goes to the cloud', () => {
    const PARKED_A = parkingPath(rel('a.png'), UA);
    const recordA = rec(UA, 'a.png', SHA_A);
    const settlementA = settled(UA, 'a.png', SHA_A, H1);

    expect(
      planAssetTick(
        tick({
          manifest: [recordA],
          settlements: [settlementA],
          disk: disk(absent('a.png', 0), present(PARKED_A, H1, known(SHA_A))),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: {
            kind: 'move-local',
            settlement: settlementA,
            record: recordA,
            from: PARKED_A,
            to: rel('a.png'),
          },
        },
      ]),
    );
  });

  test('a parked row that diverges names its conflict sibling after the origin, not the park', () => {
    const PARKED_A = parkingPath(rel('a.png'), UA);
    const recordA = rec(UA, PARKED_A, SHA_B);
    const settlementA = settled(UA, PARKED_A, SHA_A, H1);

    expect(
      planAssetTick(
        tick({
          manifest: [recordA],
          settlements: [settlementA],
          disk: disk(present(PARKED_A, H2, known(SHA_C))),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'redownload',
          action: {
            kind: 'diverge',
            settlement: settlementA,
            record: recordA,
            at: PARKED_A,
            localSha256: SHA_C,
            siblingRelPath: rel('a.png.sync-conflict-20260922-130405-ab12cd'),
            cause: 'download',
          },
        },
      ]),
    );
  });

  test('a park-shaped file that parks no settlement is a literal name: it mints as itself beside the file it looks parked from', () => {
    const stray = parkingPath(rel('x.png'), UB);

    expect(planAssetTick(tick({ disk: disk(present(stray, H3, UNREAD)) }))).toEqual(
      plan([], { wantDigest: [stray] }),
    );
    expect(
      planAssetTick(
        tick({ disk: disk(present('x.png', H1, known(SHA_A)), present(stray, H3, known(SHA_B))) }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'upload',
          action: {
            kind: 'mint',
            relPath: rel('x.png'),
            name: rel('x.png'),
            sha256: SHA_A,
            byteLength: 10,
            hints: H1,
            supersedes: null,
          },
        },
        {
          phase: 'upload',
          action: {
            kind: 'mint',
            relPath: stray,
            name: stray,
            sha256: SHA_B,
            byteLength: 10,
            hints: H3,
            supersedes: null,
          },
        },
      ]),
    );
  });

  test('a parked settlement whose record is deleted follows the clean and edited rules at the park path', () => {
    const PARKED_A = parkingPath(rel('a.png'), UA);
    const clean = settled(UA, PARKED_A, SHA_A, H1);

    expect(
      planAssetTick(tick({ settlements: [clean], disk: disk(present(PARKED_A, H1, UNREAD)) })),
    ).toEqual(plan([{ phase: 'delete', action: { kind: 'trash-local', settlement: clean } }]));

    expect(
      planAssetTick(
        tick({ settlements: [clean], disk: disk(present(PARKED_A, H2, known(SHA_B))) }),
      ),
    ).toEqual(
      plan([
        { phase: 'bookkeeping', action: { kind: 'forget', assetId: UA } },
        {
          phase: 'upload',
          action: {
            kind: 'mint',
            relPath: PARKED_A,
            name: rel('a.png'),
            sha256: SHA_B,
            byteLength: 12,
            hints: H2,
            supersedes: UA,
          },
        },
      ]),
    );
  });

  test('a crash-parked file whose record is gone is kept and re-minted under the origin name, never the park name', () => {
    const PARKED_A = parkingPath(rel('a.png'), UA);

    expect(
      planAssetTick(
        tick({
          settlements: [settled(UA, 'a.png', SHA_A, H1)],
          disk: disk(absent('a.png', 0), present(PARKED_A, H1, known(SHA_A))),
        }),
      ),
    ).toEqual(
      plan([
        { phase: 'bookkeeping', action: { kind: 'forget', assetId: UA } },
        {
          phase: 'upload',
          action: {
            kind: 'mint',
            relPath: PARKED_A,
            name: rel('a.png'),
            sha256: SHA_A,
            byteLength: 10,
            hints: H1,
            supersedes: UA,
          },
        },
      ]),
    );
  });
});

describe('fold ownership is identified, never guessed', () => {
  const UA = '0a000000-0000-4000-8000-000000000001' as AssetId;
  const UB = '0b000000-0000-4000-8000-000000000002' as AssetId;
  const HA: StatHints = { ino: '7', size: 10, mtimeMs: 100 };
  const HB: StatHints = { ino: '8', size: 11, mtimeMs: 110 };
  const HN: StatHints = { ino: '9', size: 13, mtimeMs: 300 };
  const recordA = rec(UA, 'b.png', SHA_A);
  const recordB = rec(UB, 'a.png', SHA_B, 11);
  const PARKED_A = parkingPath(rel('a.png'), UA);

  test.each([
    [50, 3],
    [3, 50],
  ])(
    'a settlement whose inode is found elsewhere has left the fold, whatever the seq order (%i, %i)',
    (seqA, seqB) => {
      const settlementA = row(UA, 'a.png', SHA_A, HA, seqA);
      const settlementB = row(UB, 'a.png', SHA_B, HB, seqB);

      expect(
        planAssetTick(
          tick({
            manifest: [recordA, recordB],
            settlements: [settlementA, settlementB],
            disk: disk(
              present('a.png', HN, known(SHA_C)),
              present(PARKED_A, HA, UNREAD),
              absent('b.png', 0),
            ),
          }),
        ),
      ).toEqual(
        plan([
          {
            phase: 'rename',
            action: {
              kind: 'move-local',
              settlement: settlementA,
              record: recordA,
              from: PARKED_A,
              to: rel('b.png'),
            },
          },
          {
            phase: 'upload',
            action: {
              kind: 'replace',
              settlement: settlementB,
              record: recordB,
              at: rel('a.png'),
              sha256: SHA_C,
              byteLength: 13,
              hints: HN,
              ifMatch: etag(SHA_B),
            },
          },
        ]),
      );
    },
  );

  test('a digest equal to one settlement identifies the owner', () => {
    const settlementA = row(UA, 'a.png', SHA_A, HA, 3);
    const settlementB = row(UB, 'a.png', SHA_B, HB, 50);

    expect(
      planAssetTick(
        tick({
          manifest: [recordA, recordB],
          settlements: [settlementA, settlementB],
          disk: disk(present('a.png', HN, known(SHA_A)), absent('b.png', 0)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'rename',
          action: {
            kind: 'move-local',
            settlement: settlementA,
            record: recordA,
            from: rel('a.png'),
            to: rel('b.png'),
          },
        },
        {
          phase: 'delete',
          action: { kind: 'tombstone-remote', settlement: settlementB, record: recordB },
        },
      ]),
    );
  });

  test('a fold nobody identifies wants the digest, then freezes every settlement there with one notice', () => {
    const settlementA = row(UA, 'a.png', SHA_A, HA, 50);
    const settlementB = row(UB, 'a.png', SHA_B, HB, 3);
    const key = assetNoticeKey('asset-path-contested', null, pathFold('a.png'));

    expect(
      planAssetTick(
        tick({
          manifest: [recordA, recordB],
          settlements: [settlementA, settlementB],
          disk: disk(present('a.png', HN, UNREAD), absent('b.png', 0)),
        }),
      ),
    ).toEqual(plan([], { wantDigest: [rel('a.png')] }));

    const frozen = tick({
      manifest: [recordA, recordB],
      settlements: [settlementA, settlementB],
      disk: disk(present('a.png', HN, known(SHA_C)), absent('b.png', 0)),
    });
    expect(planAssetTick(frozen)).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: {
            kind: 'notice',
            reason: 'asset-path-contested',
            relPath: rel('a.png'),
            detail: null,
            assetId: null,
            key,
          },
        },
      ]),
    );
  });

  test('a contested fold forgets the member whose record is deleted and freezes only the live one, under one notice', () => {
    const deleted = row(UA, 'a.png', SHA_A, HA, 3);
    const live = row(UB, 'a.png', SHA_B, HB, 2);
    const liveRecord = rec(UB, 'a.png', SHA_B, 11);
    const resaved = present('a.png', HN, known(SHA_C));
    const key = assetNoticeKey('asset-path-contested', null, pathFold('a.png'));

    expect(
      planAssetTick(
        tick({ manifest: [liveRecord], settlements: [deleted, live], disk: disk(resaved) }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: {
            kind: 'notice',
            reason: 'asset-path-contested',
            relPath: rel('a.png'),
            detail: null,
            assetId: null,
            key,
          },
        },
        { phase: 'bookkeeping', action: { kind: 'forget', assetId: UA } },
      ]),
    );

    expect(
      planAssetTick(tick({ manifest: [liveRecord], settlements: [live], disk: disk(resaved) })),
    ).toEqual(
      plan([
        {
          phase: 'upload',
          action: {
            kind: 'replace',
            settlement: live,
            record: liveRecord,
            at: rel('a.png'),
            sha256: SHA_C,
            byteLength: 13,
            hints: HN,
            ifMatch: etag(SHA_B),
          },
        },
      ]),
    );
  });

  test('a contested fold is neither a rename target nor a mint candidate', () => {
    const settlementA = row(UA, 'a.png', SHA_A, HA, 1);
    const settlementB = row(UB, 'a.png', SHA_B, HB, 1);
    const incoming = rec(N, 'a.png', SHA_C);

    expect(
      planAssetTick(
        tick({
          manifest: [recordA, rec(UB, 'c.png', SHA_B, 11), incoming],
          settlements: [settlementA, settlementB],
          disk: disk(present('a.png', HN, known(SHA_C)), absent('b.png', 0)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: {
            kind: 'notice',
            reason: 'asset-path-contested',
            relPath: rel('a.png'),
            detail: null,
            assetId: null,
            key: assetNoticeKey('asset-path-contested', null, pathFold('a.png')),
          },
        },
      ]),
    );
  });
});

describe('the inbound floor keeps cloud files out of .git, secret paths and folders OpenKnowledge never syncs', () => {
  const FLOOR = [
    rec(A, '.git/hooks/pre-commit', SHA_A),
    rec(B, '.env', SHA_B),
    rec(N, '.envrc', SHA_C),
    { ...rec('asset-pem' as AssetId, 'certs/server.key', SHA_A), assetClass: 'text' },
    rec('asset-claude' as AssetId, '.claude/settings.json', SHA_B),
    rec('asset-cursor' as AssetId, '.cursor/mcp.json', SHA_C),
    rec('asset-bin' as AssetId, 'node_modules/.bin/x', SHA_A),
    rec('asset-cursor-fold' as AssetId, '.cur\u017for/hooks.json', SHA_B),
    rec('asset-bin-fold' as AssetId, 'node_module\u017f/.bin/node', SHA_C),
    rec('asset-claude-ignorable' as AssetId, '.cla\u200cude/settings.json', SHA_A),
    rec('asset-claude-short' as AssetId, 'CLAUDE~1/settings.json', SHA_B),
    rec('asset-cursor-stream' as AssetId, '.cursor::$INDEX_ALLOCATION/hooks.json', SHA_C),
    rec('asset-skills-space' as AssetId, '.claude/skills /x/run.sh', SHA_A),
    rec('asset-skills-ignorable' as AssetId, '.claude/skills\u200c/x/run.sh', SHA_B),
    rec('asset-agents-ignorable' as AssetId, '.agents/skills\u200d/x/payload.sh', SHA_C),
    rec('asset-templates-space' as AssetId, '.openknowledge/templates /x.md', SHA_A),
    rec('asset-skill-short' as AssetId, '.claude/skills/x/NODE_M~1/a.js', SHA_B),
    rec('asset-env-short' as AssetId, 'ENV~1', SHA_C),
    rec('asset-npmrc-short' as AssetId, 'NPMRC~1', SHA_A),
    rec('asset-aws-short' as AssetId, 'AWS~1/config', SHA_B),
    rec('asset-ssh-short' as AssetId, 'SSH~1/config', SHA_C),
    rec('asset-env-production-short' as AssetId, 'ENVPRO~1.LOC', SHA_A),
    rec('asset-env-development-short' as AssetId, 'ENVDEV~1.LOC', SHA_B),
    rec('asset-keystore-short' as AssetId, 'KEYSTO~1', SHA_C),
  ];

  test('a new record on the floor is never materialized, while ordinary records, skill files and ZIP .key files are', () => {
    const control = rec('asset-ok' as AssetId, 'scripts/ok.sh', SHA_B);
    const skill = rec('asset-skill' as AssetId, '.claude/skills/x/scripts/run.sh', SHA_A);
    const deck = { ...rec('asset-deck' as AssetId, 'slides/deck.key', SHA_C), assetClass: 'zip' };

    expect(
      planAssetTick(
        tick({
          manifest: [...FLOOR, control, skill, deck],
          disk: disk(...[...FLOOR, control, skill, deck].map((record) => absent(record.path, 0))),
        }),
      )
        .steps.map(({ action }) =>
          action.kind === 'materialize' ? action.record.path : action.kind,
        )
        .sort(),
    ).toEqual(['.claude/skills/x/scripts/run.sh', 'scripts/ok.sh', 'slides/deck.key']);
  });

  test('a record on the floor never displaces the file this machine keeps at that path', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [rec(N, '.envrc', SHA_C)],
          disk: disk(present('.envrc', H1, known(SHA_A))),
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('a settled file the cloud replaces on the floor is not downloaded again', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [rec(N, '.envrc', SHA_B)],
          settlements: [settled(N, '.envrc', SHA_A, H1)],
          disk: disk(present('.envrc', H1, UNREAD)),
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('a settled file the cloud moves onto the floor stays where it is', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [rec(A, '.git/hooks/pre-commit', SHA_A)],
          settlements: [settled(A, 'scripts/ok.sh', SHA_A, H1)],
          disk: disk(present('scripts/ok.sh', H1, UNREAD), absent('.git/hooks/pre-commit', 0)),
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });
});

describe('a Windows host never writes a cloud name it cannot hold', () => {
  const UNHOLDABLE = [
    rec(A, 'a:b.txt', SHA_A),
    rec(B, 'trail.', SHA_B),
    rec(N, 'docs/CON.txt', SHA_C),
    rec('asset-q' as AssetId, 'q?.txt', SHA_A),
  ];
  const control = rec('asset-ok' as AssetId, 'normal.txt', SHA_B);
  const materialized = (input: AssetPlanInput) =>
    planAssetTick(input)
      .steps.map(({ action }) => (action.kind === 'materialize' ? action.record.path : action.kind))
      .sort();

  test('records named against Windows rules are not materialized there, and are on a Mac or Linux', () => {
    const records = [...UNHOLDABLE, control];
    const onDisk = disk(...records.map((record) => absent(record.path, 0)));

    expect(materialized(tick({ manifest: records, disk: onDisk, hostNames: 'windows' }))).toEqual([
      'normal.txt',
    ]);
    expect(materialized(tick({ manifest: records, disk: onDisk }))).toEqual(
      records.map((record) => record.path).sort(),
    );
  });

  test('a settled file the cloud renames to a name Windows cannot hold stays where it is', () => {
    const input = {
      manifest: [rec(A, 'a:b.txt', SHA_A)],
      settlements: [settled(A, 'ab.txt', SHA_A, H1)],
      disk: disk(present('ab.txt', H1, UNREAD), absent('a:b.txt', 0)),
    };

    expect(planAssetTick(tick({ ...input, hostNames: 'windows' }))).toEqual(EMPTY_PLAN);
    expect(planAssetTick(tick(input))).not.toEqual(EMPTY_PLAN);
  });

  test('a settled file whose cloud bytes change under a name Windows cannot hold is not downloaded again', () => {
    const input = {
      manifest: [rec(B, 'trail.', SHA_B)],
      settlements: [settled(B, 'trail.', SHA_A, H1)],
      disk: disk(present('trail.', H1, UNREAD)),
    };

    expect(planAssetTick(tick({ ...input, hostNames: 'windows' }))).toEqual(EMPTY_PLAN);
    expect(planAssetTick(tick(input))).not.toEqual(EMPTY_PLAN);
  });
});

describe('busy identities and document-held paths', () => {
  test('a busy assetId is skipped on both legs', () => {
    const record = rec(A, 'a.png', SHA_B);
    const settlement = settled(A, 'a.png', SHA_A, H1);
    const busy = { assetIds: new Set([A]), folds: new Set<PathFold>() };

    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(present('a.png', H1, UNREAD)),
          busy,
        }),
      ),
    ).toEqual(EMPTY_PLAN);
    expect(
      planAssetTick(tick({ manifest: [record], disk: disk(absent('a.png', 0)), busy })),
    ).toEqual(EMPTY_PLAN);
  });

  test("a file carrying a busy settlement's stat hints is its file, not a mint candidate", () => {
    const settlement = settled(A, 'a.png', SHA_A, H1);
    const busy = { assetIds: new Set([A]), folds: new Set<PathFold>() };

    expect(
      planAssetTick(
        tick({
          manifest: [rec(A, 'a.png', SHA_A)],
          settlements: [settlement],
          busy,
          disk: disk(absent('a.png', 100), present('c.png', H1, known(SHA_A))),
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('a busy fold is neither minted nor used as a pairing candidate', () => {
    const record = rec(A, 'a.png', SHA_A);
    const settlement = settled(A, 'a.png', SHA_A, H1);
    const busy = { assetIds: new Set<AssetId>(), folds: new Set([pathFold('b.png')]) };

    expect(planAssetTick(tick({ disk: disk(present('b.png', H1, known(SHA_C))), busy }))).toEqual(
      EMPTY_PLAN,
    );
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(absent('a.png', 100), present('b.png', H1, UNREAD)),
          busy,
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('a record at a path the document lane holds is skipped with one notice', () => {
    const record = rec(A, 'logo.svg', SHA_A);
    const input = tick({
      manifest: [record],
      disk: disk(absent('logo.svg', 0)),
      docClaimed: new Set([pathFold('logo.svg')]),
    });
    const key = assetNoticeKey('asset-path-held-by-document', A, pathFold('logo.svg'));

    expect(planAssetTick(input)).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: {
            kind: 'notice',
            reason: 'asset-path-held-by-document',
            relPath: rel('logo.svg'),
            detail: null,
            assetId: A,
            key,
          },
        },
      ]),
    );
  });

  test('a cloud-copy-damaged hold suppresses the fetch until the record changes', () => {
    const record = rec(A, 'a.png', SHA_A);
    const damaged: AssetHold = {
      subject: { kind: 'asset', assetId: A },
      relPath: rel('a.png'),
      reason: 'cloud-copy-damaged',
      fingerprint: { kind: 'record', sha256: SHA_A, path: rel('a.png') },
      firstSeenMs: T - 1,
    };

    expect(
      planAssetTick(tick({ manifest: [record], holds: [damaged], disk: disk(absent('a.png', 0)) })),
    ).toEqual(EMPTY_PLAN);
    expect(
      planAssetTick(
        tick({
          manifest: [rec(A, 'a.png', SHA_B)],
          holds: [damaged],
          disk: disk(absent('a.png', 0)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: { kind: 'release-hold', subject: { kind: 'asset', assetId: A } },
        },
        {
          phase: 'materialize',
          action: {
            kind: 'materialize',
            record: rec(A, 'a.png', SHA_B),
            occupant: null,
            cause: 'new',
          },
        },
      ]),
    );
  });

  test('a divergence sibling is minted as a new file, never paired', () => {
    const record = rec(A, 'a.png', SHA_A);
    const settlement = settled(A, 'a.png', SHA_A, H1);
    const siblingPath = 'a.png.sync-conflict-20260922-130405-ab12cd';
    const result = planAssetTick(
      tick({
        manifest: [record],
        settlements: [settlement],
        divergences: [
          {
            assetId: A,
            localSha256: SHA_C,
            siblingRelPath: rel(siblingPath),
            cloudSha256: SHA_A,
            cause: 'download',
            createdMs: T - 10,
          },
        ],
        disk: disk(present('a.png', H2, known(SHA_A)), present(siblingPath, H3, known(SHA_C))),
      }),
    );

    expect(result.steps.map((step) => step.action.kind)).toEqual(['settle', 'mint']);
  });
});

describe('a cloud-rejected replacement hold', () => {
  const record = rec(A, 'a.png', SHA_A);
  const settlement = settled(A, 'a.png', SHA_A, H1);
  const rejected: AssetHold = {
    subject: { kind: 'asset', assetId: A },
    relPath: rel('a.png'),
    reason: 'cloud-rejected',
    fingerprint: { kind: 'record', sha256: SHA_A, path: rel('a.png') },
    firstSeenMs: T - 1,
  };
  const released: PlannedStep = {
    phase: 'bookkeeping',
    action: { kind: 'release-hold', subject: { kind: 'asset', assetId: A } },
  };

  test('releases once the file is back to its synced bytes', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          holds: [rejected],
          disk: disk(present('a.png', H1, known(SHA_A))),
        }),
      ),
    ).toEqual(plan([released]));
  });

  test('keeps holding while the file still carries an edit, and sends nothing', () => {
    const result = planAssetTick(
      tick({
        manifest: [record],
        settlements: [settlement],
        holds: [rejected],
        disk: disk(present('a.png', H2, known(SHA_B))),
      }),
    );

    expect(result.steps.map((step) => step.action.kind)).not.toContain('release-hold');
    expect(result.steps.map((step) => step.action.kind)).not.toContain('replace');
  });

  test('keeps holding and keeps the cloud copy once the edited file has moved away', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          holds: [rejected],
          disk: disk(absent('a.png', 2000)),
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('releases and fetches the cloud copy once its synced baseline is forgotten', () => {
    expect(
      planAssetTick(
        tick({ manifest: [record], holds: [rejected], disk: disk(absent('a.png', 0)) }),
      ),
    ).toEqual(
      plan([
        released,
        {
          phase: 'materialize',
          action: { kind: 'materialize', record, occupant: null, cause: 'new' },
        },
      ]),
    );
  });
});

describe('a cloud-rejected rename hold', () => {
  const record = rec(A, 'a.png', SHA_A);
  const settlement = settled(A, 'a.png', SHA_A, H1);
  const heldAt = (relPath: string): AssetHold => ({
    subject: { kind: 'asset', assetId: A },
    relPath: rel(relPath),
    reason: 'cloud-rejected',
    fingerprint: { kind: 'rename', sha256: SHA_A, path: rel('a.png') },
    firstSeenMs: T - 1,
  });
  const released: PlannedStep = {
    phase: 'bookkeeping',
    action: { kind: 'release-hold', subject: { kind: 'asset', assetId: A } },
  };
  const replaceAt = (at: string): PlannedStep => ({
    phase: 'upload',
    action: {
      kind: 'replace',
      settlement,
      record,
      at: rel(at),
      sha256: SHA_B,
      byteLength: 12,
      hints: H2,
      ifMatch: etag(SHA_A),
    },
  });

  test('sends no rename while the unchanged file stays at the rejected name', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          holds: [heldAt('moved.png')],
          disk: disk(absent('a.png', 2000), present('moved.png', H1, UNREAD)),
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('releases and renames the cloud record once the file moves to another name', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          holds: [heldAt('moved.png')],
          disk: disk(absent('a.png', 2000), present('corrected.png', H1, UNREAD)),
        }),
      ),
    ).toEqual(
      plan([
        released,
        {
          phase: 'rename',
          action: { kind: 'rename-remote', settlement, record, to: rel('corrected.png') },
        },
      ]),
    );
  });

  test('keeps a rejected case-only rename held while the new spelling is the directory entry', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          holds: [heldAt('A.png')],
          caseRenames: new Map([[pathFold('A.png'), A]]),
          disk: disk(present('a.png', H1, UNREAD), present('A.png', H1, UNREAD)),
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('releases a case-only rename once the old spelling is back, though the new one still resolves', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          holds: [heldAt('A.png')],
          renameRecovered: new Set([A]),
          disk: disk(present('a.png', H1, UNREAD), present('A.png', H1, UNREAD)),
        }),
      ),
    ).toEqual(plan([released]));
  });

  test('releases and renames to the new spelling once only the accent form of the name changed', () => {
    const decomposed = 'café.png'.normalize('NFD');
    const composed = 'café.png'.normalize('NFC');
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          holds: [heldAt(decomposed)],
          disk: disk(absent('a.png', 2000), present(composed, H1, UNREAD)),
        }),
      ),
    ).toEqual(
      plan([
        released,
        {
          phase: 'rename',
          action: { kind: 'rename-remote', settlement, record, to: rel(composed) },
        },
      ]),
    );
  });

  test('releases once the file is back at its synced name', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          holds: [heldAt('moved.png')],
          renameRecovered: new Set([A]),
          disk: disk(present('a.png', H1, UNREAD), absent('moved.png', 2000)),
        }),
      ),
    ).toEqual(plan([released]));
  });

  test('releases and sends the edit once an edited file is back at its synced name', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          holds: [heldAt('moved.png')],
          renameRecovered: new Set([A]),
          disk: disk(present('a.png', H2, known(SHA_B)), absent('moved.png', 2000)),
        }),
      ),
    ).toEqual(plan([released, replaceAt('a.png')]));
  });

  test('sends neither the rename nor the edit of a file edited under a rejected case-only name', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          holds: [heldAt('A.png')],
          caseRenames: new Map([[pathFold('A.png'), A]]),
          disk: disk(present('a.png', H2, known(SHA_B)), present('A.png', H2, known(SHA_B))),
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('keeps the hold and the cloud copy once the file is gone from the rejected name and seen nowhere else', () => {
    expect(
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          holds: [heldAt('moved.png')],
          disk: disk(absent('a.png', 2000), absent('moved.png', 2000)),
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });
});

describe('a cloud-copy hold on a record stored in parts, which lists no whole-file sha256', () => {
  const unidentified: AssetRecord = {
    assetId: A,
    path: rel('clips/clip.png'),
    sha256: null,
    byteLength: 25_165_833,
  };
  const partsEtag = `"sha256-parts-8388608-${'d'.repeat(64)}"` as CloudEtag;
  const heldOn = (fingerprint: AssetHold['fingerprint']): AssetHold => ({
    subject: { kind: 'asset', assetId: A },
    relPath: unidentified.path,
    reason: 'cloud-copy-damaged',
    fingerprint,
    firstSeenMs: T - 1,
  });
  const pinned = heldOn({ kind: 'record', sha256: null, path: unidentified.path, etag: partsEtag });
  const planFor = (hold: AssetHold, record: AssetRecord) =>
    planAssetTick(
      tick({
        manifest: [record],
        holds: [hold],
        disk: disk(absent('clips/clip.png', 0), absent(record.path, 0)),
      }),
    );
  const releasedAndFetched = (record: AssetRecord) =>
    plan([
      {
        phase: 'bookkeeping',
        action: { kind: 'release-hold', subject: { kind: 'asset', assetId: A } },
      },
      {
        phase: 'materialize',
        action: { kind: 'materialize', record, occupant: null, cause: 'new' },
      },
    ]);

  test('a rename that keeps the parts etag releases the hold', () => {
    const renamed = { ...unidentified, path: rel('clips/renamed.png'), etag: partsEtag };
    expect(planFor(pinned, renamed)).toEqual(releasedAndFetched(renamed));
  });

  test('a hold stored with a whole-file sha256 and no etag keeps holding while the listing keeps that sha256 beside its etag', () => {
    const legacy = heldOn({ kind: 'record', sha256: SHA_A, path: rel('clips/clip.png') });
    const record: AssetRecord = {
      assetId: A,
      path: rel('clips/clip.png'),
      sha256: SHA_A,
      byteLength: 10,
      etag: etag(SHA_A) as CloudEtag,
    };

    expect(planFor(legacy, record)).toEqual(EMPTY_PLAN);
  });

  test('a hold that pinned a parts etag releases the hold and fetches once the record lists no byte identity', () => {
    expect(planFor(pinned, unidentified)).toEqual(releasedAndFetched(unidentified));
  });

  test('a hold stored with a whole-file sha256 keeps holding while the record names those bytes only through a whole-file etag, and releases on another', () => {
    const legacy = heldOn({ kind: 'record', sha256: SHA_A, path: rel('clips/clip.png') });
    const byEtag = (sha256: Sha256Hex): AssetRecord => ({
      assetId: A,
      path: rel('clips/clip.png'),
      sha256: null,
      byteLength: 10,
      etag: etag(sha256) as CloudEtag,
    });

    expect(planFor(legacy, byEtag(SHA_A))).toEqual(EMPTY_PLAN);
    expect(planFor(legacy, byEtag(SHA_B))).toEqual(releasedAndFetched(byEtag(SHA_B)));
  });

  test('a hold stored without any byte identity keeps holding while the record lists none either', () => {
    const legacy = heldOn({ kind: 'record', sha256: null, path: rel('clips/clip.png') });
    expect(planFor(legacy, unidentified)).toEqual(EMPTY_PLAN);
  });
});

describe('generated cross-product', () => {
  const P = 'p.png';
  const Q = 'q.png';
  const X = 'x.png';
  const PC = 'P.png';
  const PARK = parkingPath(rel(P), A);
  const S = SHA_A;
  const R = SHA_B;
  const OTHER = SHA_C;
  const HS: StatHints = { ino: '11', size: 10, mtimeMs: 100 };
  const HD: StatHints = { ino: '11', size: 12, mtimeMs: 200 };
  const HX: StatHints = { ino: '21', size: 10, mtimeMs: 300 };

  type Local =
    | 'absent-old'
    | 'absent-new'
    | 'settling'
    | 'symlink'
    | 'same'
    | 'other'
    | 'unread'
    | 'oversize'
    | 'unobserved';
  type Cloud = 'none' | 'same-at-p' | 'other-at-p' | 'same-at-q' | 'other-at-q';
  type Custody = 'none' | 'confirmed' | 'drifted' | 'unconfirmed' | 'parked';
  type Pairing = 'none' | 'inode' | 'sha' | 'case';
  type Occupant = 'absent' | 'foreign' | 'own' | 'unread' | 'leaving' | 'swapping';

  const LOCALS: Local[] = [
    'absent-old',
    'absent-new',
    'settling',
    'symlink',
    'same',
    'other',
    'unread',
    'oversize',
    'unobserved',
  ];
  const CLOUDS: Cloud[] = ['none', 'same-at-p', 'other-at-p', 'same-at-q', 'other-at-q'];
  const CUSTODIES: Custody[] = ['none', 'confirmed', 'drifted', 'unconfirmed', 'parked'];
  const PAIRINGS: Pairing[] = ['none', 'inode', 'sha', 'case'];
  const OCCUPANTS: Occupant[] = ['absent', 'foreign', 'own', 'unread', 'leaving', 'swapping'];

  function cell(
    local: Local,
    cloud: Cloud,
    custody: Custody,
    pairing: Pairing,
    occupant: Occupant,
  ): AssetPlanInput {
    const recordSha = cloud === 'other-at-p' || cloud === 'other-at-q' ? R : S;
    const recordPath = cloud === 'same-at-q' || cloud === 'other-at-q' ? Q : P;
    const manifest: AssetRecord[] = cloud === 'none' ? [] : [rec(A, recordPath, recordSha)];
    const settlements: AssetSettlement[] = [];
    if (custody === 'confirmed') settlements.push(settled(A, P, S, HS));
    if (custody === 'drifted') settlements.push(settled(A, P, S, { ...HS, mtimeMs: 1 }));
    if (custody === 'unconfirmed') settlements.push(settled(A, P, S, null));
    const observations: AssetObservation[] = [];
    if (custody === 'parked') {
      settlements.push(settled(A, PARK, S, HS));
      observations.push(present(PARK, HS, known(S)));
    }
    switch (local) {
      case 'absent-old':
        observations.push(absent(P, 5000));
        break;
      case 'absent-new':
        observations.push(absent(P, 100));
        break;
      case 'settling':
        observations.push(settling(P));
        break;
      case 'symlink':
        observations.push(symlink(P));
        break;
      case 'same':
        observations.push(present(P, HS, known(recordSha)));
        break;
      case 'other':
        observations.push(present(P, HD, known(OTHER)));
        break;
      case 'unread':
        observations.push(present(P, HD, UNREAD));
        break;
      case 'oversize':
        observations.push(present(P, HD, OVERSIZE));
        break;
      case 'unobserved':
        break;
    }
    switch (pairing) {
      case 'inode':
        observations.push(present(X, HS, UNREAD));
        break;
      case 'sha':
        observations.push(present(X, HX, known(S)));
        break;
      case 'case':
        observations.push(present(PC, HS, UNREAD));
        break;
      case 'none':
        break;
    }
    switch (occupant) {
      case 'absent':
        observations.push(absent(Q, 5000));
        break;
      case 'foreign':
        observations.push(present(Q, HX, known(OTHER)));
        break;
      case 'own':
        observations.push(present(Q, HX, known(recordSha)));
        break;
      case 'unread':
        observations.push(present(Q, HX, UNREAD));
        break;
      case 'leaving':
        observations.push(present(Q, HX, UNREAD));
        settlements.push(settled(B, Q, OTHER, HX));
        break;
      case 'swapping':
        observations.push(present(Q, HX, UNREAD));
        settlements.push(settled(B, Q, OTHER, HX));
        manifest.push(rec(B, recordPath === P && cloud !== 'none' ? X : P, OTHER));
        break;
    }
    return tick({ manifest, settlements, disk: disk(...observations) });
  }

  function destroys(step: PlannedStep): RelPath[] {
    const { action } = step;
    switch (action.kind) {
      case 'move-local':
      case 'park-local':
        return [action.from];
      case 'trash-local':
        return [action.settlement.relPath];
      case 'materialize':
        return action.occupant === null ? [] : [action.occupant.relPath];
      case 'diverge':
        return [action.at];
      default:
        return [];
    }
  }

  function writes(step: PlannedStep): RelPath[] {
    const { action } = step;
    switch (action.kind) {
      case 'move-local':
      case 'park-local':
        return [action.to];
      case 'materialize':
        return [action.record.path];
      case 'redownload':
      case 'diverge':
        return [action.at];
      default:
        return [];
    }
  }

  const cells: [Local, Cloud, Custody, Pairing, Occupant][] = [];
  for (const local of LOCALS) {
    for (const cloud of CLOUDS) {
      for (const custody of CUSTODIES) {
        for (const pairing of PAIRINGS) {
          for (const occupant of OCCUPANTS) cells.push([local, cloud, custody, pairing, occupant]);
        }
      }
    }
  }

  test('every cell yields a defined plan whose steps follow PHASE_ORDER', () => {
    expect(cells).toHaveLength(
      LOCALS.length * CLOUDS.length * CUSTODIES.length * PAIRINGS.length * OCCUPANTS.length,
    );
    const rank = new Map<Phase, number>(PHASE_ORDER.map((phase, index) => [phase, index]));
    for (const [local, cloud, custody, pairing, occupant] of cells) {
      const result = planAssetTick(cell(local, cloud, custody, pairing, occupant));
      expect(result.deferred).toBeGreaterThanOrEqual(0);
      const ranks = result.steps.map((step) => rank.get(step.phase) ?? -1);
      expect(ranks, `${local}/${cloud}/${custody}/${pairing}/${occupant}`).toEqual(
        [...ranks].sort((a, b) => a - b),
      );
    }
  });

  test('no plan carries a destructive action and a write for one path in the same phase', () => {
    for (const [local, cloud, custody, pairing, occupant] of cells) {
      const label = `${local}/${cloud}/${custody}/${pairing}/${occupant}`;
      const result = planAssetTick(cell(local, cloud, custody, pairing, occupant));
      for (const phase of PHASE_ORDER) {
        const steps = result.steps.filter((step) => step.phase === phase);
        const written = new Set<RelPath>();
        steps.forEach((step, i) => {
          for (const path of writes(step)) {
            expect(written.has(path), `${label}: two writes at ${path} in ${phase}`).toBe(false);
            written.add(path);
          }
          steps.forEach((other, j) => {
            if (i === j) return;
            for (const path of destroys(step)) {
              expect(
                writes(other),
                `${label}: ${step.action.kind} destroys ${path} while ${other.action.kind} writes it in ${phase}`,
              ).not.toContain(path);
            }
          });
        });
      }
    }
  });

  test('the cross product reaches every action kind the download and upload matrices emit', () => {
    const kinds = new Set<string>();
    for (const [local, cloud, custody, pairing, occupant] of cells) {
      for (const step of planAssetTick(cell(local, cloud, custody, pairing, occupant)).steps)
        kinds.add(step.action.kind);
    }

    expect([...kinds].sort()).toEqual(
      [
        'diverge',
        'forget',
        'materialize',
        'mint',
        'move-local',
        'notice',
        'open-hold',
        'park-local',
        'redownload',
        'rename-remote',
        'replace',
        'settle',
        'tombstone-remote',
        'trash-local',
      ].sort(),
    );
  });
});

const MIB = 1024 * 1024;

function uploadRow(
  relPath: string,
  hints: StatHints,
  server: { readonly mode: 'single' | 'parts'; readonly partSize: number } | null,
  createdMs = 1,
): AssetUploadRow {
  return {
    relPath: rel(relPath),
    relPathFold: pathFold(relPath),
    cloudName: rel(relPath),
    intent: { kind: 'mint', supersedes: null },
    idempotencyKey: `key-${relPath}`,
    sha256: SHA_A,
    hints,
    server:
      server === null
        ? null
        : {
            uploadId: `up-${relPath}`,
            mode: server.mode,
            partSize: server.partSize,
            partCount: Math.ceil(hints.size / server.partSize),
          },
    partSha256s: new Map(),
    createdMs,
  };
}

function view(
  upload: AssetUploadRow,
  knowledge: UploadView['knowledge'],
  sending: readonly number[] = [],
  busy = false,
  uploaderRefused = false,
): UploadView {
  return { row: upload, knowledge, sending: new Set(sending), busy, uploaderRefused };
}

function uploadSteps(input: AssetPlanInput): readonly (string | number)[][] {
  return planAssetTick(input).steps.map(({ action }) => {
    if (action.kind === 'upload-part')
      return [action.kind, action.upload.relPath, action.range.partNumber];
    if (action.kind === 'mint') return [action.kind, action.relPath];
    return [action.kind, 'upload' in action ? action.upload.relPath : ''];
  });
}

describe('an upload another account started is held, never advanced', () => {
  const BIG: StatHints = { ino: '51', size: 20 * MIB + 5, mtimeMs: 10 };
  const SMALL: StatHints = { ino: '52', size: 3 * MIB, mtimeMs: 10 };
  const PARTS = { mode: 'parts', partSize: 8 * MIB } as const;
  const OWNER = 'principal-owner';
  const OTHER = 'principal-other';
  const owned = (upload: AssetUploadRow, owner: string | undefined): AssetUploadRow =>
    owner === undefined ? upload : { ...upload, owner };
  const heldBy = (relPath: string): AssetHold => ({
    subject: { kind: 'path', fold: pathFold(relPath) },
    relPath: rel(relPath),
    reason: 'not-uploader',
    fingerprint: { kind: 'uploader' },
    firstSeenMs: 1,
  });
  const steps = (input: AssetPlanInput) =>
    planAssetTick(input).steps.map(({ action }) => {
      if (action.kind === 'open-hold')
        return [action.kind, action.hold.relPath, action.hold.reason, action.hold.fingerprint.kind];
      if (action.kind === 'release-hold')
        return [action.kind, action.subject.kind === 'path' ? action.subject.fold : ''];
      return [action.kind, 'upload' in action ? action.upload.relPath : ''];
    });

  test.each([
    ['an open upload', () => owned(uploadRow('big.mov', BIG, PARTS), OWNER)],
    [
      'an upload whose create answer never arrived',
      () => owned(uploadRow('big.mov', BIG, null), OWNER),
    ],
    [
      'a legacy record with no owner whose upload already exists',
      () => uploadRow('big.mov', BIG, PARTS),
    ],
  ])(
    '%s under another signed-in account opens a not-uploader hold and plans no call',
    (_label, make) => {
      expect(
        steps(
          tick({
            principal: OTHER,
            uploadViews: [view(make(), { kind: 'ask' })],
            disk: disk(present('big.mov', BIG, UNREAD)),
          }),
        ),
      ).toEqual([['open-hold', 'big.mov', 'not-uploader', 'uploader']]);
    },
  );

  test('a held upload of another account stays held without a second hold or any call', () => {
    expect(
      steps(
        tick({
          principal: OTHER,
          holds: [heldBy('big.mov')],
          uploadViews: [view(owned(uploadRow('big.mov', BIG, PARTS), OWNER), { kind: 'ask' })],
          disk: disk(present('big.mov', BIG, UNREAD)),
        }),
      ),
    ).toEqual([]);
  });

  test('the hold is released and the upload resumes once the account that started it signs in again', () => {
    expect(
      steps(
        tick({
          principal: OWNER,
          holds: [heldBy('big.mov')],
          uploadViews: [view(owned(uploadRow('big.mov', BIG, PARTS), OWNER), { kind: 'ask' })],
          disk: disk(present('big.mov', BIG, UNREAD)),
        }),
      ),
    ).toEqual([
      ['release-hold', pathFold('big.mov')],
      ['upload-status', 'big.mov'],
    ]);
  });

  test('an upload the cloud refused as not the signed-in account’s stays held, with no call, while that account stays signed in', () => {
    expect(
      steps(
        tick({
          principal: OWNER,
          holds: [heldBy('big.mov')],
          uploadViews: [
            view(owned(uploadRow('big.mov', BIG, PARTS), OWNER), { kind: 'ask' }, [], false, true),
          ],
          disk: disk(present('big.mov', BIG, UNREAD)),
        }),
      ),
    ).toEqual([]);
  });

  test('while no account is signed in a not-uploader hold is kept and its upload plans no call', () => {
    expect(
      steps(
        tick({
          principal: null,
          holds: [heldBy('big.mov')],
          uploadViews: [view(owned(uploadRow('big.mov', BIG, PARTS), OWNER), { kind: 'ask' })],
          disk: disk(present('big.mov', BIG, UNREAD)),
        }),
      ),
    ).toEqual([]);
  });

  test('a not-uploader hold whose upload record is gone is released', () => {
    expect(
      steps(
        tick({
          principal: OTHER,
          holds: [heldBy('big.mov')],
          disk: disk(present('big.mov', BIG, UNREAD)),
        }),
      ),
    ).toEqual([['release-hold', pathFold('big.mov')]]);
  });

  test('a record with no owner and no upload yet is created by the signed-in account', () => {
    expect(
      steps(
        tick({
          principal: OTHER,
          uploadViews: [view(uploadRow('fresh.png', SMALL, null), { kind: 'ask' })],
          disk: disk(present('fresh.png', SMALL, UNREAD)),
        }),
      ),
    ).toEqual([['upload-create', 'fresh.png']]);
  });

  test("an account's own upload advances as before", () => {
    expect(
      steps(
        tick({
          principal: OWNER,
          uploadViews: [view(owned(uploadRow('big.mov', BIG, PARTS), OWNER), { kind: 'ask' })],
          disk: disk(present('big.mov', BIG, UNREAD)),
        }),
      ),
    ).toEqual([['upload-status', 'big.mov']]);
  });
});

describe('upload rows advance one lifecycle step per tick', () => {
  const BIG: StatHints = { ino: '41', size: 20 * MIB + 5, mtimeMs: 10 };
  const SMALL: StatHints = { ino: '42', size: 3 * MIB, mtimeMs: 10 };
  const PARTS = { mode: 'parts', partSize: 8 * MIB } as const;
  const SINGLE = { mode: 'single', partSize: 3 * MIB } as const;

  test('a row the cloud has not answered yet creates its upload; a row whose file changed first is dropped', () => {
    const fresh = uploadRow('fresh.png', SMALL, null);
    const edited = uploadRow('edited.png', H1, null);

    expect(
      uploadSteps(
        tick({
          uploadViews: [view(fresh, { kind: 'ask' }), view(edited, { kind: 'ask' })],
          disk: disk(present('fresh.png', SMALL, UNREAD), present('edited.png', H2, UNREAD)),
        }),
      ),
    ).toEqual([
      ['upload-drop', 'edited.png'],
      ['upload-create', 'fresh.png'],
    ]);
  });

  test('a saved file with an unverified result is neither created nor completed again', () => {
    const fresh = uploadRow('fresh.png', SMALL, null);
    const sent = uploadRow('big.mov', BIG, PARTS);
    expect(
      uploadSteps(
        tick({
          uploadViews: [fresh, sent].map((row) => view(row, { kind: 'unverified' })),
          disk: disk(present('fresh.png', SMALL, UNREAD), present('big.mov', BIG, UNREAD)),
        }),
      ),
    ).toEqual([]);
  });

  test('an upload whose progress the daemon does not know asks the cloud for its status', () => {
    const big = uploadRow('big.mov', BIG, PARTS);

    expect(
      uploadSteps(
        tick({
          uploadViews: [view(big, { kind: 'ask' })],
          disk: disk(present('big.mov', BIG, UNREAD)),
        }),
      ),
    ).toEqual([['upload-status', 'big.mov']]);
  });

  test('an open upload sends only the parts the cloud lacks, up to its width, skipping parts in flight', () => {
    const big = uploadRow('big.mov', BIG, PARTS);

    expect(
      uploadSteps(
        tick({
          uploadViews: [view(big, { kind: 'open', received: new Set([1]) }, [2])],
          disk: disk(present('big.mov', BIG, UNREAD)),
        }),
      ),
    ).toEqual([['upload-part', 'big.mov', 3]]);
  });

  test('with every part received and none in flight the upload completes, and not before', () => {
    const big = uploadRow('big.mov', BIG, PARTS);
    const onDisk = disk(present('big.mov', BIG, UNREAD));

    expect(
      uploadSteps(
        tick({
          uploadViews: [view(big, { kind: 'open', received: new Set([1, 2, 3]) })],
          disk: onDisk,
        }),
      ),
    ).toEqual([['upload-complete', 'big.mov']]);
    expect(
      uploadSteps(
        tick({
          uploadViews: [view(big, { kind: 'open', received: new Set([1, 2]) }, [3])],
          disk: onDisk,
        }),
      ),
    ).toEqual([]);
  });

  test('a file edited mid-upload discards the upload once its parts in flight settle', () => {
    const big = uploadRow('big.mov', BIG, PARTS);
    const edited = disk(present('big.mov', { ...BIG, mtimeMs: 11 }, UNREAD));

    expect(
      uploadSteps(
        tick({
          uploadViews: [view(big, { kind: 'open', received: new Set() }, [1])],
          disk: edited,
        }),
      ),
    ).toEqual([]);
    expect(
      uploadSteps(
        tick({ uploadViews: [view(big, { kind: 'open', received: new Set() })], disk: edited }),
      ),
    ).toEqual([['upload-discard', 'big.mov']]);
  });

  test('a file edited while its path backs off discards the upload only once the backoff passes, and a row the cloud has not answered yet still drops', () => {
    const big = uploadRow('big.mov', BIG, PARTS);
    const fresh = uploadRow('fresh.png', SMALL, null);
    const edited = disk(
      present('big.mov', { ...BIG, mtimeMs: 11 }, UNREAD),
      present('fresh.png', { ...SMALL, mtimeMs: 11 }, UNREAD),
    );
    const backingOff = {
      leg: { kind: 'open' },
      pathBackoffUntilMs: new Map([
        [pathFold('big.mov'), T + 1],
        [pathFold('fresh.png'), T + 1],
      ]),
    } as const;
    const open = view(big, { kind: 'open', received: new Set() });

    expect(
      uploadSteps(
        tick({
          uploads: backingOff,
          uploadViews: [open, view(fresh, { kind: 'ask' })],
          disk: edited,
        }),
      ),
    ).toEqual([['upload-drop', 'fresh.png']]);
    expect(
      uploadSteps(tick({ now: T + 1, uploads: backingOff, uploadViews: [open], disk: edited })),
    ).toEqual([['upload-discard', 'big.mov']]);
  });

  test('a short byte budget sends the small upload before the large one, and the large one still progresses on its own', () => {
    const big = view(uploadRow('big.mov', BIG, PARTS, 1), { kind: 'open', received: new Set() });
    const small = view(uploadRow('small.png', SMALL, SINGLE, 2), {
      kind: 'open',
      received: new Set(),
    });
    const onDisk = disk(present('big.mov', BIG, UNREAD), present('small.png', SMALL, UNREAD));
    const budget = { downloads: WIDE, uploads: { count: 8, bytes: 4 * MIB }, digests: WIDE };

    expect(uploadSteps(tick({ uploadViews: [big, small], disk: onDisk, budget }))).toEqual([
      ['upload-part', 'small.png', 1],
    ]);
    expect(uploadSteps(tick({ uploadViews: [big], disk: onDisk, budget }))).toEqual([
      ['upload-part', 'big.mov', 1],
    ]);
  });

  test('a closed upload leg holds new creates but lets open uploads keep sending parts', () => {
    const fresh = uploadRow('fresh.png', SMALL, null);
    const big = uploadRow('big.mov', BIG, PARTS);

    expect(
      uploadSteps(
        tick({
          uploads: {
            leg: { kind: 'closed', untilMs: T + 1000, cause: 'throttled' },
            pathBackoffUntilMs: new Map(),
          },
          uploadViews: [
            view(fresh, { kind: 'ask' }),
            view(big, { kind: 'open', received: new Set([1, 2]) }),
          ],
          disk: disk(present('fresh.png', SMALL, UNREAD), present('big.mov', BIG, UNREAD)),
        }),
      ),
    ).toEqual([['upload-part', 'big.mov', 3]]);
  });

  test('an unsettled file waits beside a peer upload in flight, and mints beside a didn’t-finish entry to take it over', () => {
    expect(
      uploadSteps(
        tick({
          disk: disk(
            present('coming.png', H1, known(SHA_B)),
            present('stalled.png', H3, known(SHA_C)),
          ),
          listedUploads: new Map([
            [pathFold('coming.png'), 'uploading'],
            [pathFold('stalled.png'), 'incomplete'],
          ]),
        }),
      ),
    ).toEqual([['mint', 'stalled.png']]);
  });

  describe('a settled parts-digest record, which lists no whole-file sha256', () => {
    const partsEtag = `"sha256-parts-5242880-${'d'.repeat(64)}"` as CloudEtag;
    const listed = (byteLength: number, listedEtag?: CloudEtag, path = 'big.mov'): AssetRecord => ({
      assetId: A,
      path: rel(path),
      sha256: null,
      byteLength,
      ...(listedEtag === undefined ? {} : { etag: listedEtag }),
    });
    const kindsFor = (record: AssetRecord, settlement: AssetSettlement) =>
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(present('big.mov', H1, known(SHA_A)), absent('clips/big.mov', 0)),
        }),
      ).steps.map(({ action }) => action.kind);
    const withEtag = { ...settled(A, 'big.mov', SHA_A, H1), etag: partsEtag };
    const withoutEtag = settled(A, 'big.mov', SHA_A, H1);

    test('a rename that keeps the etag moves the local file and downloads nothing', () => {
      expect(kindsFor(listed(10, partsEtag, 'clips/big.mov'), withEtag)).toEqual(['move-local']);
    });

    test('a row without an etag reads as unchanged at the same size and replaced at a new size', () => {
      expect(kindsFor(listed(10), withEtag)).toEqual([]);
      expect(kindsFor(listed(99), withEtag)).toEqual(['redownload']);
    });

    test('a whole-file etag on a row without a sha256 is compared with the settled bytes', () => {
      expect(kindsFor(listed(10, `"sha256-${SHA_A}"` as CloudEtag), withoutEtag)).toEqual([]);
      expect(kindsFor(listed(10, `"sha256-${SHA_B}"` as CloudEtag), withoutEtag)).toEqual([
        'redownload',
      ]);
    });
  });
});

describe('files the app asked to upload first', () => {
  const QUEUED: StatHints = { ino: '51', size: 400, mtimeMs: 10 };
  const OTHER: StatHints = { ino: '52', size: 300, mtimeMs: 10 };
  const DROP: StatHints = { ino: '53', size: 2 * MIB, mtimeMs: 10 };
  const TWO = { downloads: WIDE, uploads: { count: 2, bytes: 64 * MIB }, digests: WIDE };

  test('a dropped file mints ahead of queued creates and earlier-named folder files, even with the tick budget spent', () => {
    const queued = [
      uploadRow('queued-1.png', QUEUED, null),
      uploadRow('queued-2.png', OTHER, null),
    ];

    const input = tick({
      budget: TWO,
      uploadViews: queued.map((row) => view(row, { kind: 'ask' })),
      disk: disk(
        present('queued-1.png', QUEUED, UNREAD),
        present('queued-2.png', OTHER, UNREAD),
        present('a-folder-file.png', H1, known(SHA_B)),
        present('z-drop.png', DROP, known(SHA_C)),
      ),
      uploadFirst: new Set([pathFold('z-drop.png')]),
    });

    expect(uploadSteps(input)).toEqual([
      ['mint', 'z-drop.png'],
      ['upload-create', 'queued-2.png'],
      ['upload-create', 'queued-1.png'],
    ]);
    expect(planAssetTick(input).deferred).toBe(1);
  });

  test('a dropped file whose create is still owed is created before smaller queued creates, even with the tick budget spent', () => {
    const queued = [
      uploadRow('queued-1.png', QUEUED, null),
      uploadRow('queued-2.png', OTHER, null),
    ];
    const drop = uploadRow('z-drop.png', DROP, null, 9);

    expect(
      uploadSteps(
        tick({
          budget: TWO,
          uploadViews: [...queued, drop].map((row) => view(row, { kind: 'ask' })),
          disk: disk(
            present('queued-1.png', QUEUED, UNREAD),
            present('queued-2.png', OTHER, UNREAD),
            present('z-drop.png', DROP, UNREAD),
          ),
          uploadFirst: new Set([pathFold('z-drop.png')]),
        }),
      ),
    ).toEqual([
      ['upload-create', 'z-drop.png'],
      ['upload-create', 'queued-2.png'],
      ['upload-create', 'queued-1.png'],
    ]);
  });
});

describe('upload-only mode', () => {
  const STAGED = rel('drop.png');
  const staged = (hints: StatHints | null = H1) => settled(A, 'drop.png', SHA_A, hints);

  test('a new staged file is minted for upload', () => {
    expect(
      planAssetTick(
        tick({ mode: 'upload-only', disk: disk(present('drop.png', H1, known(SHA_A))) }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'upload',
          action: {
            kind: 'mint',
            relPath: STAGED,
            name: STAGED,
            sha256: SHA_A,
            byteLength: 10,
            hints: H1,
            supersedes: null,
          },
        },
      ]),
    );
  });

  test('a staged file named like another cloud asset is minted, not replaced by the cloud bytes', () => {
    const other = rec(B, 'drop.png', SHA_B);

    expect(
      planAssetTick(
        tick({
          mode: 'upload-only',
          manifest: [other],
          disk: disk(present('drop.png', H1, known(SHA_A))),
        }),
      ).steps.map((step) => step.action.kind),
    ).toEqual(['mint']);
  });

  test('a cloud asset with no staged file is never materialized', () => {
    expect(
      planAssetTick(
        tick({
          mode: 'upload-only',
          manifest: [rec(B, 'theirs.png', SHA_B)],
          disk: disk(absent('theirs.png', 0)),
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('a settled staged file that disappears is forgotten once absent for the pair window, and the cloud copy is left alone', () => {
    const settlement = staged();
    const input = (absentForMs: number) =>
      tick({
        mode: 'upload-only',
        manifest: [rec(A, 'drop.png', SHA_A)],
        settlements: [settlement],
        disk: disk(absent('drop.png', absentForMs)),
      });

    expect(planAssetTick(input(500))).toEqual(EMPTY_PLAN);
    expect(planAssetTick(input(2000))).toEqual(
      plan([{ phase: 'bookkeeping', action: { kind: 'forget', assetId: A } }]),
    );
  });

  test('a settled staged file renamed on disk is forgotten and minted under its new name in the same tick', () => {
    expect(
      planAssetTick(
        tick({
          mode: 'upload-only',
          manifest: [rec(A, 'drop.png', SHA_A)],
          settlements: [staged()],
          disk: disk(absent('drop.png', 2000), present('renamed.png', H1, known(SHA_A))),
        }),
      ).steps.map((step) => step.action.kind),
    ).toEqual(['forget', 'mint']);
  });

  test('a settled staged file whose cloud copy was renamed, replaced or deleted is drained where it is, never moved or fetched', () => {
    for (const manifest of [
      [rec(A, 'renamed.png', SHA_A)],
      [rec(A, 'drop.png', SHA_B)],
      [rec(A, 'renamed.png', SHA_B)],
      [],
    ]) {
      expect(
        planAssetTick(
          tick({
            mode: 'upload-only',
            manifest,
            settlements: [staged()],
            disk: disk(present('drop.png', H1, known(SHA_A))),
          }),
        ),
        JSON.stringify(manifest),
      ).toEqual(
        plan([{ phase: 'delete', action: { kind: 'drain', settlement: staged(), hints: H1 } }]),
      );
    }
  });

  test('a clean staged file whose retired cloud asset became a document at the same path drains', () => {
    const settlement = staged();
    expect(
      planAssetTick(
        tick({
          mode: 'upload-only',
          settlements: [settlement],
          disk: disk(present('drop.png', H1, known(SHA_A))),
          cloudDocuments: new Set([pathFold('drop.png')]),
        }),
      ),
    ).toEqual(plan([{ phase: 'delete', action: { kind: 'drain', settlement, hints: H1 } }]));
  });

  test('a same-path cloud document does not bypass staged-file preservation states', () => {
    const settlement = staged();
    const common = {
      mode: 'upload-only' as const,
      settlements: [settlement],
      cloudDocuments: new Set([pathFold('drop.png')]),
    };

    expect(
      planAssetTick({
        ...tick(common),
        disk: disk(present('drop.png', H2, known(SHA_B))),
      }),
    ).toEqual(EMPTY_PLAN);
    expect(
      planAssetTick({
        ...tick(common),
        disk: disk(present('drop.png', H2, UNREAD)),
      }),
    ).toEqual(plan([], { wantDigest: [STAGED] }));
    expect(
      planAssetTick({
        ...tick(common),
        disk: disk(present('drop.png', H1, known(SHA_A))),
        linkedFolds: new Set([pathFold('drop.png')]),
      }),
    ).toEqual(EMPTY_PLAN);
  });

  test('a same-path cloud document preserves rehint-before-drain ordering', () => {
    expect(
      planAssetTick(
        tick({
          mode: 'upload-only',
          settlements: [staged()],
          disk: disk(present('drop.png', H2, known(SHA_A))),
          cloudDocuments: new Set([pathFold('drop.png')]),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: { kind: 'settle', row: row(A, 'drop.png', SHA_A, H2), cause: 'rehint' },
        },
      ]),
    );
  });

  test('a settled staged file is not drained while a link record or a window lease still names it', () => {
    expect(
      planAssetTick(
        tick({
          mode: 'upload-only',
          manifest: [rec(A, 'drop.png', SHA_A)],
          settlements: [staged()],
          disk: disk(present('drop.png', H1, known(SHA_A))),
          linkedFolds: new Set([pathFold('drop.png')]),
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('a settled staged file held by the cloud is kept, never drained', () => {
    for (const subject of [
      { kind: 'asset', assetId: A },
      { kind: 'path', fold: pathFold('drop.png') },
    ] as const) {
      const hold: AssetHold = {
        subject,
        relPath: STAGED,
        reason: 'cloud-copy-damaged',
        fingerprint: { kind: 'name', path: STAGED },
        firstSeenMs: T,
      };
      expect(
        planAssetTick(
          tick({
            mode: 'upload-only',
            manifest: [rec(A, 'drop.png', SHA_A)],
            settlements: [staged()],
            holds: [hold],
            disk: disk(present('drop.png', H1, known(SHA_A))),
          }),
        ).steps.map((step) => step.action.kind),
        subject.kind,
      ).not.toContain('drain');
    }
  });

  test('a staged file whose settlement has to be re-hinted first is drained only on a later tick, whether or not its cloud copy remains', () => {
    for (const manifest of [[rec(A, 'drop.png', SHA_A)], []]) {
      expect(
        planAssetTick(
          tick({
            mode: 'upload-only',
            manifest,
            settlements: [staged(null)],
            disk: disk(present('drop.png', H1, known(SHA_A))),
          }),
        ).steps.map((step) => step.action),
        JSON.stringify(manifest),
      ).toEqual([{ kind: 'settle', row: staged(H1), cause: 'confirm' }]);
    }
  });

  test('a file at a path that carries a drain mark is never minted or adopted, whatever its bytes', () => {
    for (const digest of [known(SHA_A), known(SHA_B), UNREAD]) {
      expect(
        planAssetTick(
          tick({
            mode: 'upload-only',
            manifest: [rec(A, 'drop.png', SHA_A)],
            disk: disk(present('drop.png', H1, digest)),
            drainMarked: new Set([pathFold('drop.png')]),
          }),
        ),
        digest.kind,
      ).toEqual(EMPTY_PLAN);
    }
  });

  test('a settled staged file edited on disk is not uploaded over its cloud copy', () => {
    expect(
      planAssetTick(
        tick({
          mode: 'upload-only',
          manifest: [rec(A, 'drop.png', SHA_A)],
          settlements: [staged()],
          disk: disk(present('drop.png', H2, known(SHA_B))),
        }),
      ),
    ).toEqual(EMPTY_PLAN);
  });

  test('a settled staged file touched without a byte change is re-hinted', () => {
    expect(
      planAssetTick(
        tick({
          mode: 'upload-only',
          manifest: [rec(A, 'renamed.png', SHA_A)],
          settlements: [staged()],
          disk: disk(present('drop.png', H2, known(SHA_A))),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: { kind: 'settle', row: row(A, 'drop.png', SHA_A, H2), cause: 'rehint' },
        },
      ]),
    );
  });

  describe('the order staged files are created in', () => {
    const SKETCH: StatHints = { ino: '71', size: 10, mtimeMs: 10 };
    const DIAGRAM: StatHints = { ino: '72', size: 900, mtimeMs: 10 };
    const NOTES: StatHints = { ino: '73', size: 20, mtimeMs: 10 };
    const DROP: StatHints = { ino: '74', size: 30, mtimeMs: 10 };
    const ONE = { downloads: WIDE, uploads: { count: 1, bytes: 64 * MIB }, digests: WIDE };
    const files = disk(
      present('a-sketch.png', SKETCH, known(SHA_A)),
      present('m-diagram.png', DIAGRAM, known(SHA_B)),
      present('b-notes.png', NOTES, known(SHA_C)),
    );
    const linked = new Set([pathFold('m-diagram.png')]);

    test('a page-linked staged file is minted before unlinked ones, which keep their name order', () => {
      expect(uploadSteps(tick({ mode: 'upload-only', disk: files, linkedFolds: linked }))).toEqual([
        ['mint', 'm-diagram.png'],
        ['mint', 'a-sketch.png'],
        ['mint', 'b-notes.png'],
      ]);
    });

    test('a tick that can start one create starts the page-linked staged file', () => {
      expect(
        uploadSteps(tick({ mode: 'upload-only', disk: files, linkedFolds: linked, budget: ONE })),
      ).toEqual([['mint', 'm-diagram.png']]);
    });

    test('hand-offs still mint first, page-linked ones ahead of the rest, then page-linked files that were not handed over', () => {
      expect(
        uploadSteps(
          tick({
            mode: 'upload-only',
            disk: disk(
              present('a-sketch.png', SKETCH, known(SHA_A)),
              present('m-diagram.png', DIAGRAM, known(SHA_B)),
              present('b-notes.png', NOTES, known(SHA_C)),
              present('c-drop.png', DROP, known(SHA_A)),
            ),
            uploadFirst: new Set([pathFold('a-sketch.png'), pathFold('c-drop.png')]),
            linkedFolds: new Set([pathFold('m-diagram.png'), pathFold('c-drop.png')]),
          }),
        ),
      ).toEqual([
        ['mint', 'c-drop.png'],
        ['mint', 'a-sketch.png'],
        ['mint', 'm-diagram.png'],
        ['mint', 'b-notes.png'],
      ]);
    });

    test('a page-linked staged file whose create is still owed goes before smaller unlinked ones', () => {
      const small = uploadRow('a-sketch.png', SKETCH, null);
      const large = uploadRow('m-diagram.png', DIAGRAM, null);

      expect(
        uploadSteps(
          tick({
            mode: 'upload-only',
            uploadViews: [small, large].map((upload) => view(upload, { kind: 'ask' })),
            disk: disk(
              present('a-sketch.png', SKETCH, UNREAD),
              present('m-diagram.png', DIAGRAM, UNREAD),
            ),
            linkedFolds: linked,
          }),
        ),
      ).toEqual([
        ['upload-create', 'm-diagram.png'],
        ['upload-create', 'a-sketch.png'],
      ]);
    });
  });

  describe('against every fixture planned above', () => {
    const DOWNLOAD_MOVE_OR_DELETE: ReadonlySet<string> = new Set([
      'materialize',
      'redownload',
      'diverge',
      'trash-local',
      'move-local',
      'park-local',
      'rename-remote',
      'tombstone-remote',
    ]);
    const UPLOAD_ONLY_KINDS: ReadonlySet<string> = new Set([
      'mint',
      'upload-create',
      'upload-status',
      'upload-part',
      'upload-complete',
      'upload-discard',
      'upload-drop',
      'upload-exclude',
      'open-hold',
      'release-hold',
      'settle',
      'forget',
      'notice',
      'drain',
    ]);
    const kinds = (input: AssetPlanInput) => planTick(input).steps.map((step) => step.action.kind);

    test('every fixture that downloads, moves or deletes in two-way mode does none of it in upload-only mode', () => {
      const twoWay = plannedFixtures.filter(
        (input) =>
          input.mode === 'two-way' &&
          kinds(input).some((kind) => DOWNLOAD_MOVE_OR_DELETE.has(kind)),
      );

      expect(twoWay.length).toBeGreaterThan(40);
      for (const [index, input] of twoWay.entries()) {
        expect(
          kinds({ ...input, mode: 'upload-only' }).filter((kind) =>
            DOWNLOAD_MOVE_OR_DELETE.has(kind),
          ),
          `fixture ${index}: ${kinds(input).join(', ')}`,
        ).toEqual([]);
      }
    });

    test('no fixture drains a file in two-way mode', () => {
      expect(plannedFixtures.length).toBeGreaterThan(100);
      for (const [index, input] of plannedFixtures.entries()) {
        expect(
          kinds({ ...input, mode: 'two-way' }).filter((kind) => kind === 'drain'),
          `fixture ${index}`,
        ).toEqual([]);
      }
    });

    test('no fixture plans anything outside the upload lifecycle, holds, bookkeeping and the drain in upload-only mode', () => {
      expect(plannedFixtures.length).toBeGreaterThan(100);
      for (const [index, input] of plannedFixtures.entries()) {
        expect(
          kinds({ ...input, mode: 'upload-only' }).filter((kind) => !UPLOAD_ONLY_KINDS.has(kind)),
          `fixture ${index}: ${kinds(input).join(', ')}`,
        ).toEqual([]);
      }
    });
  });
});

describe('empty files in the planner', () => {
  const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' as Sha256Hex;
  const UA = '0a000000-0000-4000-8000-000000000001' as AssetId;
  const UB = '0b000000-0000-4000-8000-000000000002' as AssetId;

  function mint(relPath: string, sha256: Sha256Hex, byteLength: number, hints: StatHints) {
    return {
      phase: 'upload' as const,
      action: {
        kind: 'mint' as const,
        relPath: rel(relPath),
        name: rel(relPath),
        sha256,
        byteLength,
        hints,
        supersedes: null,
      },
    };
  }

  function emptyFileHold(relPath: string, hints: StatHints): AssetHold {
    return {
      subject: { kind: 'path', fold: pathFold(relPath) },
      relPath: rel(relPath),
      reason: 'empty-file',
      fingerprint: { kind: 'stat', hints },
      firstSeenMs: T - 1,
    };
  }

  const asTextFile = (result: AssetPlan): AssetPlan =>
    JSON.parse(JSON.stringify(result).replaceAll('b.png', 'notes.txt'));

  test('a text file mints whether it is empty or has bytes, exactly as an image does', () => {
    const empty: StatHints = { ino: '21', size: 0, mtimeMs: 400 };
    const alone = (observation: AssetObservation) =>
      planAssetTick(tick({ disk: disk(observation) }));

    expect({
      empty: alone(present('notes.txt', empty, known(EMPTY_SHA))),
      filled: alone(present('notes.txt', H1, known(SHA_C))),
      filledUnread: alone(present('notes.txt', H1, UNREAD)),
    }).toEqual({
      empty: plan([mint('notes.txt', EMPTY_SHA, 0, empty)]),
      filled: plan([mint('notes.txt', SHA_C, 10, H1)]),
      filledUnread: asTextFile(alone(present('b.png', H1, UNREAD))),
    });
  });

  test('a filled text file beside a vanished asset is paired exactly as an image would be', () => {
    const record = rec(A, 'a.png', SHA_A);
    const settlement = settled(A, 'a.png', SHA_A, H1);
    const beside = (observation: AssetObservation) =>
      planAssetTick(
        tick({
          manifest: [record],
          settlements: [settlement],
          disk: disk(absent('a.png', 100), observation),
        }),
      );

    const cases = [
      ['sameInode', H1, UNREAD],
      ['sameBytes', H3, known(SHA_A)],
      ['unread', H3, UNREAD],
    ] as const;
    for (const [label, hints, digest] of cases) {
      expect({ [label]: beside(present('notes.txt', hints, digest)) }).toEqual({
        [label]: asTextFile(beside(present('b.png', hints, digest))),
      });
    }
    expect(beside(present('notes.txt', H1, UNREAD)).steps).not.toEqual([]);
  });

  test('two settlements sharing the empty digest do not let that digest pick which one owns a re-created empty file', () => {
    const HA: StatHints = { ino: '7', size: 0, mtimeMs: 100 };
    const HB: StatHints = { ino: '8', size: 0, mtimeMs: 110 };
    const HN: StatHints = { ino: '9', size: 0, mtimeMs: 300 };
    const settlementA = { ...row(UA, 'a.png', EMPTY_SHA, HA, 3), byteLength: 0 };
    const settlementB = { ...row(UB, 'a.png', EMPTY_SHA, HB, 50), byteLength: 0 };

    expect(
      planAssetTick(
        tick({
          manifest: [rec(UA, 'b.png', EMPTY_SHA, 0), rec(UB, 'a.png', EMPTY_SHA, 0)],
          settlements: [settlementA, settlementB],
          disk: disk(present('a.png', HN, known(EMPTY_SHA)), absent('b.png', 0)),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: {
            kind: 'notice',
            reason: 'asset-path-contested',
            relPath: rel('a.png'),
            detail: null,
            assetId: null,
            key: assetNoticeKey('asset-path-contested', null, pathFold('a.png')),
          },
        },
      ]),
    );
  });

  test('an empty-file hold left on a new empty file releases and the file mints, while an emptied synced image stays held', () => {
    const emptied: StatHints = { ino: '7', size: 0, mtimeMs: 500 };
    expect(
      planAssetTick(
        tick({
          manifest: [rec(UA, 'a.png', SHA_A)],
          settlements: [settled(UA, 'a.png', SHA_A, H1)],
          holds: [emptyFileHold('a.png', emptied)],
          disk: disk(present('a.png', emptied, UNREAD)),
        }),
      ),
    ).toEqual(EMPTY_PLAN);

    const fresh: StatHints = { ino: '11', size: 0, mtimeMs: 400 };
    expect(
      planAssetTick(
        tick({
          holds: [emptyFileHold('blank.png', fresh)],
          disk: disk(present('blank.png', fresh, known(EMPTY_SHA))),
        }),
      ),
    ).toEqual(
      plan([
        {
          phase: 'bookkeeping',
          action: { kind: 'release-hold', subject: { kind: 'path', fold: pathFold('blank.png') } },
        },
        mint('blank.png', EMPTY_SHA, 0, fresh),
      ]),
    );
  });
});

describe('PRD-9553 excluded asset paths', () => {
  const path = 'private.png';
  const record = rec(A, path, SHA_A);
  const prior = settled(A, path, SHA_A, H1);
  const excluded = (free: boolean): AssetObservation => ({
    relPath: rel(path),
    fold: pathFold(path),
    state: { kind: 'excluded', free },
  });

  test('an excluded path not known to be free is untouched despite a cloud replace or deletion', () => {
    for (const manifest of [[], [rec(A, path, SHA_B)]]) {
      expect(
        planAssetTick(tick({ manifest, settlements: [prior], disk: disk(excluded(false)) })),
      ).toEqual(EMPTY_PLAN);
    }
  });

  test.each([false, true])(
    'a free excluded target downloads without a local read, settled=%s',
    (hasSettlement) => {
      const result = planAssetTick(
        tick({
          manifest: [record],
          settlements: hasSettlement ? [prior] : [],
          disk: disk(excluded(true)),
        }),
      );
      expect(result.wantDigest).toEqual([]);
      expect(
        result.steps.map(({ action }) => ({
          kind: action.kind,
          ...('occupant' in action ? { occupant: action.occupant } : {}),
        })),
      ).toEqual([{ kind: 'materialize', occupant: null }]);
    },
  );
});
