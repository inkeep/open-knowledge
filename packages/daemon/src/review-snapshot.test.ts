import { CONTROL_MAX_FRAME_BYTES } from '@inkeep/openknowledge-core/server';
import { describe, expect, it } from 'vitest';
import { DETECTOR_POLICY_VERSION } from './bulk-policy.ts';
import {
  assembleReviewPages,
  buildReviewSnapshot,
  type CloudGuard,
  type CloudItemPresence,
  canonicalReviewContent,
  classifyReviewInvalidation,
  type FreshReviewObservation,
  isZeroChangeReview,
  type LocalEffect,
  type LocalPresence,
  pageReview,
  ReviewModelError,
  type ReviewOperation,
  type ReviewPage,
  type ReviewPageEntry,
  type ReviewSnapshot,
  type ReviewSnapshotInput,
  type ReviewStaleCode,
  restoreReviewSnapshot,
  type StagedConflictChoice,
  verifyReviewSnapshot,
} from './review-snapshot.ts';

const base = {
  reviewId: 'review-1',
  sequence: 1,
  bindingId: 'binding-1',
  safetyGeneration: 7,
  coveragePolicyRevision: 'coverage-r1',
  rootIdentity: '16777220:4242',
  createdAtMs: 1_760_000_000_000,
} as const;

const present = (digest: string): LocalPresence => ({ kind: 'present', digest });
const absent: LocalPresence = { kind: 'absent' };

function deleteOp(n: number, path = `notes/${n}.md`): ReviewOperation {
  return {
    operationId: `del-${n}`,
    entity: `e-del-${n}`,
    kind: 'delete',
    lane: 'document',
    itemId: `item-${n}`,
    sourcePath: path,
    destinationPath: null,
    local: { path, presence: absent },
    intendedDigest: null,
    expectedCloud: [{ kind: 'version', itemId: `item-${n}`, version: `v-${n}` }],
    dependsOn: [],
    derived: false,
    outsideBinding: false,
    conflictId: null,
  };
}

function createOp(n: number, path = `new/${n}.md`): ReviewOperation {
  return {
    operationId: `add-${n}`,
    entity: `e-add-${n}`,
    kind: 'create',
    lane: 'document',
    itemId: null,
    sourcePath: null,
    destinationPath: path,
    local: { path, presence: present(`digest-add-${n}`) },
    intendedDigest: `digest-add-${n}`,
    expectedCloud: [{ kind: 'absent', path }],
    dependsOn: [],
    derived: false,
    outsideBinding: false,
    conflictId: null,
  };
}

function renameOp(id: string, itemId: string, from: string, to: string): ReviewOperation {
  return {
    operationId: id,
    entity: `e-${itemId}`,
    kind: 'rename',
    lane: 'document',
    itemId,
    sourcePath: from,
    destinationPath: to,
    local: { path: to, presence: present(`digest-${itemId}`) },
    intendedDigest: null,
    expectedCloud: [
      { kind: 'absent', path: to },
      { kind: 'version', itemId, version: `v-${itemId}` },
    ],
    dependsOn: [],
    derived: false,
    outsideBinding: false,
    conflictId: null,
  };
}

function backlinkOp(
  id: string,
  itemId: string,
  path: string,
  dependsOn: readonly string[],
  outsideBinding: boolean,
): ReviewOperation {
  return {
    operationId: id,
    entity: `e-${itemId}`,
    kind: 'update',
    lane: 'document',
    itemId,
    sourcePath: null,
    destinationPath: path,
    local: outsideBinding ? null : { path, presence: present(`before-${itemId}`) },
    intendedDigest: `after-${itemId}`,
    expectedCloud: [{ kind: 'version', itemId, version: `v-${itemId}` }],
    dependsOn,
    derived: true,
    outsideBinding,
    conflictId: null,
  };
}

function snapshotOf(overrides: Partial<ReviewSnapshotInput> = {}): ReviewSnapshot {
  return buildReviewSnapshot({
    ...base,
    operations: [],
    stagedChoices: [],
    localEffects: [],
    ...overrides,
  });
}

function twelveDeletions(): ReviewSnapshot {
  return snapshotOf({ operations: Array.from({ length: 12 }, (_, n) => deleteOp(n)) });
}

function freshFor(snapshot: ReviewSnapshot): {
  local: Map<string, LocalPresence>;
  cloudItems: Map<string, CloudItemPresence>;
  cloudPaths: Map<string, string | null>;
  observation: () => FreshReviewObservation;
  overrides: Partial<FreshReviewObservation>;
} {
  const local = new Map<string, LocalPresence>();
  const cloudItems = new Map<string, CloudItemPresence>();
  const cloudPaths = new Map<string, string | null>();
  const guards = [
    ...snapshot.operations.flatMap((op) => op.expectedCloud),
    ...snapshot.stagedChoices.map((choice) => choice.cloud),
    ...snapshot.localEffects.flatMap((effect) => (effect.cloudSource ? [effect.cloudSource] : [])),
  ];
  for (const guard of guards) {
    if (guard.kind === 'version')
      cloudItems.set(guard.itemId, { kind: 'present', version: guard.version });
    else cloudPaths.set(guard.path, null);
  }
  for (const op of snapshot.operations) if (op.local) local.set(op.local.path, op.local.presence);
  for (const choice of snapshot.stagedChoices) local.set(choice.path, choice.local);
  for (const effect of snapshot.localEffects) {
    local.set(effect.fromPath ?? effect.path, effect.expectedLocal);
    if (effect.kind === 'rename') local.set(effect.path, absent);
  }
  const state = {
    local,
    cloudItems,
    cloudPaths,
    overrides: {} as Partial<FreshReviewObservation>,
    observation: (): FreshReviewObservation => ({
      bindingId: snapshot.bindingId,
      safetyGeneration: snapshot.safetyGeneration,
      coveragePolicyRevision: snapshot.coveragePolicyRevision,
      rootIdentity: snapshot.rootIdentity,
      detectorVersion: DETECTOR_POLICY_VERSION,
      local,
      cloudItems,
      cloudPaths,
      candidates: snapshot.operations,
      stagedChoices: snapshot.stagedChoices,
      ...state.overrides,
    }),
  };
  return state;
}

function staleCodes(
  snapshot: ReviewSnapshot,
  observation: FreshReviewObservation,
): ReviewStaleCode[] {
  const verdict = classifyReviewInvalidation(snapshot, observation);
  return verdict.kind === 'valid' ? [] : verdict.reasons.map((reason) => reason.code);
}

function modelErrorCode(input: Partial<ReviewSnapshotInput>): string {
  try {
    snapshotOf(input);
  } catch (error) {
    if (error instanceof ReviewModelError) return error.code;
    throw error;
  }
  return 'accepted';
}

function isDeepFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(isDeepFrozen);
}

function shuffled<T>(items: readonly T[]): T[] {
  return [...items].reverse();
}

describe('buildReviewSnapshot', () => {
  it('names the reviewed content with a sha256 revision independent of input order', () => {
    const operations = [deleteOp(1), deleteOp(2), createOp(3)];
    const first = snapshotOf({ operations });
    const reordered = snapshotOf({
      operations: shuffled(operations).map((op) => ({
        conflictId: op.conflictId,
        outsideBinding: op.outsideBinding,
        derived: op.derived,
        dependsOn: op.dependsOn,
        expectedCloud: shuffled(op.expectedCloud),
        intendedDigest: op.intendedDigest,
        local: op.local,
        destinationPath: op.destinationPath,
        sourcePath: op.sourcePath,
        itemId: op.itemId,
        lane: op.lane,
        kind: op.kind,
        entity: op.entity,
        operationId: op.operationId,
      })),
    });
    expect(first.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(reordered.revision).toBe(first.revision);
    expect(canonicalReviewContent(reordered)).toBe(canonicalReviewContent(first));
  });

  it('keeps timestamps out of the hashed content', () => {
    const early = snapshotOf({ operations: [deleteOp(1)], createdAtMs: 1 });
    const late = snapshotOf({ operations: [deleteOp(1)], createdAtMs: 2 });
    expect(late.revision).toBe(early.revision);
    expect(canonicalReviewContent(early)).not.toContain('createdAtMs');
    expect(late.createdAtMs).toBe(2);
  });

  it('gives a refresh a new revision even when the content is identical', () => {
    const first = snapshotOf({ operations: [deleteOp(1)] });
    const refreshed = snapshotOf({ operations: [deleteOp(1)], sequence: 2 });
    expect(refreshed.revision).not.toBe(first.revision);
  });

  it('changes the revision when any reviewed detail changes', () => {
    const first = snapshotOf({ operations: [deleteOp(1)] });
    expect(snapshotOf({ operations: [deleteOp(1, 'notes/other.md')] }).revision).not.toBe(
      first.revision,
    );
    expect(snapshotOf({ operations: [deleteOp(1)], safetyGeneration: 8 }).revision).not.toBe(
      first.revision,
    );
  });

  it('is deeply immutable and records the detector version', () => {
    const snapshot = snapshotOf({ operations: [deleteOp(1), createOp(2)] });
    expect(isDeepFrozen(snapshot)).toBe(true);
    expect(snapshot.detectorVersion).toBe(DETECTOR_POLICY_VERSION);
    expect(snapshot.format).toBe('ok-folder-review/1');
  });

  it('orders dependent operations after what they depend on', () => {
    const snapshot = snapshotOf({
      operations: [
        backlinkOp('ref', 'ref-item', 'a-ref.md', ['mv'], false),
        renameOp('mv', 'target', 'z-old.md', 'b-new.md'),
        deleteOp(0, 'a-first.md'),
      ],
    });
    expect(snapshot.operations.map((op) => op.operationId)).toEqual(['del-0', 'mv', 'ref']);
  });

  it('counts a rename with its content edit and 40 backlink edits as 41 entities with nothing edited, so no review', () => {
    const operations: ReviewOperation[] = [
      renameOp('mv', 'target', 'old.md', 'new.md'),
      {
        ...backlinkOp('self', 'target', 'new.md', ['mv'], false),
        entity: 'e-target',
        derived: false,
        local: { path: 'new.md', presence: present('digest-target') },
      },
    ];
    for (let index = 0; index < 40; index += 1) {
      operations.push(
        backlinkOp(`ref-${index}`, `ref-${index}`, `refs/${index}.md`, ['mv'], index % 2 === 0),
      );
    }
    const snapshot = snapshotOf({ operations });
    expect(snapshot.counts).toMatchObject({
      affected: 41,
      deleted: 0,
      byClass: { additions: 0, edits: 40, renames: 1, deletions: 0 },
      relatedEdits: 40,
      outsideBinding: 20,
      operations: 42,
    });
    expect(snapshot.classification).toEqual({
      reviewRequired: false,
      edited: 0,
    });
  });

  it('requires review once deleted and edited files together reach 50', () => {
    const edit = (n: number): ReviewOperation => ({
      ...backlinkOp(`edit-${n}`, `edited-${n}`, `edited/${n}.md`, [], false),
      derived: false,
    });
    const deletions = Array.from({ length: 30 }, (_, n) => deleteOp(n));
    const additions = Array.from({ length: 60 }, (_, n) => createOp(n));
    const below = snapshotOf({
      operations: [...deletions, ...additions, ...Array.from({ length: 19 }, (_, n) => edit(n))],
    });
    expect(below.classification).toEqual({ reviewRequired: false, edited: 19 });
    const at = snapshotOf({
      operations: [...deletions, ...additions, ...Array.from({ length: 20 }, (_, n) => edit(n))],
    });
    expect(at.counts).toMatchObject({ deleted: 30, byClass: { additions: 60, edits: 20 } });
    expect(at.classification).toEqual({ reviewRequired: true, edited: 20 });
  });

  it('counts documents and attachments by class and lane', () => {
    const asset: ReviewOperation = { ...deleteOp(9, 'img/9.png'), lane: 'asset' };
    const snapshot = snapshotOf({ operations: [asset, deleteOp(1), createOp(2)] });
    expect(snapshot.counts.byLane).toEqual({
      document: { additions: 1, edits: 0, renames: 0, deletions: 1 },
      asset: { additions: 0, edits: 0, renames: 0, deletions: 1 },
    });
    expect(snapshot.counts.deleted).toBe(2);
  });

  it('refuses malformed or ambiguous review content', () => {
    expect(modelErrorCode({ operations: [deleteOp(1), deleteOp(1)] })).toBe('duplicate-id');
    expect(modelErrorCode({ operations: [{ ...deleteOp(1), dependsOn: ['ghost'] }] })).toBe(
      'unknown-dependency',
    );
    expect(
      modelErrorCode({
        operations: [
          { ...deleteOp(1), dependsOn: ['del-2'] },
          { ...deleteOp(2), dependsOn: ['del-1'] },
        ],
      }),
    ).toBe('dependency-cycle');
    expect(modelErrorCode({ operations: [{ ...createOp(1), itemId: 'item' }] })).toBe(
      'invalid-operation',
    );
    expect(
      modelErrorCode({
        operations: [{ ...renameOp('mv', 'i', 'a.md', 'b.md'), intendedDigest: 'bytes' }],
      }),
    ).toBe('invalid-operation');
    expect(
      modelErrorCode({
        operations: [{ ...deleteOp(1), local: { path: 'notes/1.md', presence: present('x') } }],
      }),
    ).toBe('invalid-operation');
    expect(modelErrorCode({ operations: [{ ...createOp(1), expectedCloud: [] }] })).toBe(
      'invalid-operation',
    );
    expect(
      modelErrorCode({
        operations: [
          backlinkOp('u1', 'same', 'same.md', [], false),
          { ...backlinkOp('u2', 'same', 'same.md', [], false), entity: 'e-same' },
        ],
      }),
    ).toBe('entity-conflict');
    expect(modelErrorCode({ operations: [{ ...deleteOp(1), derived: true }] })).toBe(
      'invalid-operation',
    );
    expect(modelErrorCode({ operations: [{ ...deleteOp(1), conflictId: 'nope' }] })).toBe(
      'unknown-conflict',
    );
    expect(
      modelErrorCode({
        stagedChoices: [{ ...choiceFor('c1'), strategy: 'content', manualDigest: null }],
      }),
    ).toBe('invalid-choice');
    expect(
      modelErrorCode({
        stagedChoices: [choiceFor('c1')],
        localEffects: [{ ...restoreFor('c1'), expectedLocal: present('x') }],
      }),
    ).toBe('invalid-effect');
  });
});

function choiceFor(conflictId: string): StagedConflictChoice {
  return {
    conflictId,
    path: `conflicts/${conflictId}.md`,
    local: absent,
    cloud: { kind: 'version', itemId: `item-${conflictId}`, version: `v-${conflictId}` },
    strategy: 'cloud',
    manualDigest: null,
  };
}

function restoreFor(conflictId: string): LocalEffect {
  return {
    effectId: `restore-${conflictId}`,
    kind: 'restore',
    conflictId,
    path: `conflicts/${conflictId}.md`,
    fromPath: null,
    expectedLocal: absent,
    landDigest: `cloud-bytes-${conflictId}`,
    cloudSource: { kind: 'version', itemId: `item-${conflictId}`, version: `v-${conflictId}` },
    dependsOn: [],
  };
}

describe('restoreReviewSnapshot', () => {
  it('restores a persisted snapshot with the same revision', () => {
    const snapshot = snapshotOf({
      operations: [deleteOp(1), createOp(2)],
      stagedChoices: [choiceFor('c1')],
      localEffects: [restoreFor('c1')],
    });
    const restored = restoreReviewSnapshot(JSON.parse(JSON.stringify(snapshot)));
    expect(restored?.revision).toBe(snapshot.revision);
    expect(restored).toEqual(snapshot);
    expect(verifyReviewSnapshot(snapshot)).toBe(true);
  });

  it('refuses tampered content, another detector version or garbage', () => {
    const snapshot = snapshotOf({ operations: [deleteOp(1)] });
    const tampered = JSON.parse(JSON.stringify(snapshot));
    tampered.operations[0].sourcePath = 'notes/elsewhere.md';
    tampered.operations[0].local.path = 'notes/elsewhere.md';
    expect(restoreReviewSnapshot(tampered)).toBeNull();
    expect(
      restoreReviewSnapshot({ ...snapshot, detectorVersion: DETECTOR_POLICY_VERSION - 1 }),
    ).toBeNull();
    expect(
      restoreReviewSnapshot({ ...snapshot, detectorVersion: DETECTOR_POLICY_VERSION + 1 }),
    ).toBeNull();
    expect(restoreReviewSnapshot({ ...snapshot, revision: 'f'.repeat(64) })).toBeNull();
    expect(restoreReviewSnapshot({ ...snapshot, operations: 'nope' })).toBeNull();
    expect(restoreReviewSnapshot(null)).toBeNull();
    expect(restoreReviewSnapshot(JSON.parse(JSON.stringify(snapshot)))).not.toBeNull();
  });
});

describe('classifyReviewInvalidation', () => {
  it('is valid when nothing relevant changed', () => {
    const snapshot = twelveDeletions();
    expect(classifyReviewInvalidation(snapshot, freshFor(snapshot).observation())).toEqual({
      kind: 'valid',
    });
  });

  it('ignores an unrelated collaborator edit but stales on a reviewed item version', () => {
    const snapshot = twelveDeletions();
    const unrelated = freshFor(snapshot);
    unrelated.cloudItems.set('someone-else', { kind: 'present', version: 'v-new' });
    unrelated.cloudPaths.set('elsewhere.md', 'someone-else');
    expect(staleCodes(snapshot, unrelated.observation())).toEqual([]);

    const relevant = freshFor(snapshot);
    relevant.cloudItems.set('item-3', { kind: 'present', version: 'v-3-edited' });
    expect(classifyReviewInvalidation(snapshot, relevant.observation())).toEqual({
      kind: 'stale',
      reasons: [{ code: 'cloud-version-changed', subject: 'item-3' }],
    });
  });

  it('stales on a new cloud version even when that version carries the reviewed bytes', () => {
    const snapshot = twelveDeletions();
    const reverted = freshFor(snapshot);
    reverted.cloudItems.set('item-0', { kind: 'present', version: 'v-0-after-revert' });
    expect(staleCodes(snapshot, reverted.observation())).toEqual(['cloud-version-changed']);
  });

  it('stales when a dependency moves: rename destination taken or item gone', () => {
    const snapshot = snapshotOf({
      operations: [
        renameOp('mv', 'target', 'old.md', 'new.md'),
        backlinkOp('ref', 'ref-item', 'refs/a.md', ['mv'], true),
      ],
    });
    const taken = freshFor(snapshot);
    taken.cloudPaths.set('new.md', 'intruder');
    expect(staleCodes(snapshot, taken.observation())).toEqual(['cloud-path-occupied']);

    const gone = freshFor(snapshot);
    gone.cloudItems.set('ref-item', { kind: 'absent' });
    expect(staleCodes(snapshot, gone.observation())).toEqual(['cloud-item-missing']);

    const outside = freshFor(snapshot);
    outside.cloudItems.set('ref-item', { kind: 'present', version: 'v-ref-edited' });
    expect(staleCodes(snapshot, outside.observation())).toEqual(['cloud-version-changed']);
  });

  it('accepts only the exact occupant renamed away from an occupied create path', () => {
    const snapshot = snapshotOf({
      operations: [
        renameOp('mv', 'original', 'old.md', 'new.md'),
        { ...createOp(1, 'old.md'), dependsOn: ['mv'] },
      ],
    });
    const fresh = freshFor(snapshot);
    fresh.cloudPaths.set('old.md', 'original');
    expect(staleCodes(snapshot, fresh.observation())).toEqual([]);

    fresh.cloudPaths.set('old.md', 'intruder');
    expect(staleCodes(snapshot, fresh.observation())).toEqual(['cloud-path-occupied']);
    fresh.cloudPaths.set('old.md', 'original');
    fresh.cloudItems.set('original', { kind: 'present', version: 'edited' });
    expect(staleCodes(snapshot, fresh.observation())).toEqual(['cloud-version-changed']);
  });

  it('does not excuse a reviewed item occupying a path other than its rename source', () => {
    const snapshot = snapshotOf({
      operations: [renameOp('mv', 'original', 'old.md', 'new.md'), createOp(1, 'other.md')],
    });
    const fresh = freshFor(snapshot);
    fresh.cloudPaths.set('other.md', 'original');
    expect(staleCodes(snapshot, fresh.observation())).toEqual(['cloud-path-occupied']);
  });

  it('stales on a local digest change, including a file reappearing after a reviewed delete', () => {
    const snapshot = snapshotOf({ operations: [createOp(1), deleteOp(2)] });
    const edited = freshFor(snapshot);
    edited.local.set('new/1.md', present('digest-add-1-edited'));
    expect(staleCodes(snapshot, edited.observation())).toContain('local-changed');

    const restored = freshFor(snapshot);
    restored.local.set('notes/2.md', present('back'));
    expect(staleCodes(snapshot, restored.observation())).toContain('local-changed');
  });

  it('refuses twelve reviewed deletions once eight more candidates appear', () => {
    const snapshot = twelveDeletions();
    const grown = freshFor(snapshot);
    grown.overrides = {
      candidates: [
        ...snapshot.operations,
        ...Array.from({ length: 8 }, (_, n) => deleteOp(100 + n)),
      ],
    };
    const verdict = classifyReviewInvalidation(snapshot, grown.observation());
    expect(verdict.kind).toBe('stale');
    if (verdict.kind !== 'stale') return;
    expect(verdict.reasons.filter((reason) => reason.code === 'new-candidate')).toHaveLength(8);
  });

  it('treats a local correction that removes candidates as stale, not as approval', () => {
    const snapshot = twelveDeletions();
    const corrected = freshFor(snapshot);
    corrected.overrides = { candidates: snapshot.operations.slice(5) };
    const codes = staleCodes(snapshot, corrected.observation());
    expect(codes.filter((code) => code === 'candidate-removed')).toHaveLength(5);
  });

  it('stales on coverage, detector, root, binding and generation changes', () => {
    const snapshot = twelveDeletions();
    const cases: ReadonlyArray<[Partial<FreshReviewObservation>, ReviewStaleCode]> = [
      [{ coveragePolicyRevision: 'coverage-r2' }, 'coverage-changed'],
      [{ detectorVersion: DETECTOR_POLICY_VERSION + 1 }, 'detector-changed'],
      [{ rootIdentity: '16777220:9999' }, 'root-changed'],
      [{ rootIdentity: null }, 'root-unavailable'],
      [{ bindingId: 'binding-2' }, 'binding-changed'],
      [{ safetyGeneration: 8 }, 'generation-changed'],
    ];
    for (const [overrides, code] of cases) {
      const fresh = freshFor(snapshot);
      fresh.overrides = overrides;
      expect(staleCodes(snapshot, fresh.observation())).toEqual([code]);
    }
  });

  it('keeps a review fresh when the root identity gains or loses only its birth time', () => {
    const plain = twelveDeletions();
    const born = { ...plain, rootIdentity: `${plain.rootIdentity}:1793990420969867864` };
    const gainsBirth = freshFor(plain);
    gainsBirth.overrides = { rootIdentity: born.rootIdentity };
    expect(staleCodes(plain, gainsBirth.observation())).toEqual([]);
    const losesBirth = freshFor(born);
    losesBirth.overrides = { rootIdentity: plain.rootIdentity };
    expect(staleCodes(born, losesBirth.observation())).toEqual([]);
    const reborn = freshFor(born);
    reborn.overrides = { rootIdentity: `${plain.rootIdentity}:1793990421071867622` };
    expect(staleCodes(born, reborn.observation())).toEqual(['root-changed']);
  });

  it('stales on staged choice changes and on movement of the cloud item a choice froze', () => {
    const snapshot = snapshotOf({
      stagedChoices: [choiceFor('c1')],
      localEffects: [restoreFor('c1')],
    });
    expect(staleCodes(snapshot, freshFor(snapshot).observation())).toEqual([]);

    const restaged = freshFor(snapshot);
    restaged.overrides = { stagedChoices: [{ ...choiceFor('c1'), strategy: 'mine' }] };
    expect(staleCodes(snapshot, restaged.observation())).toEqual(['staged-choice-changed']);

    const added = freshFor(snapshot);
    added.overrides = { stagedChoices: [choiceFor('c1'), choiceFor('c2')] };
    expect(staleCodes(snapshot, added.observation())).toEqual(['staged-choice-changed']);

    const moved = freshFor(snapshot);
    moved.cloudItems.set('item-c1', { kind: 'present', version: 'v-c1-newer' });
    expect(staleCodes(snapshot, moved.observation())).toEqual(['cloud-version-changed']);

    const recreated = freshFor(snapshot);
    recreated.local.set('conflicts/c1.md', present('user-bytes'));
    expect(staleCodes(snapshot, recreated.observation())).toEqual(['local-changed']);
  });

  it('fails closed when the observation lacks a reviewed subject', () => {
    const snapshot = snapshotOf({ operations: [createOp(1), deleteOp(2)] });
    const partial = freshFor(snapshot);
    partial.local.delete('new/1.md');
    partial.cloudItems.delete('item-2');
    partial.cloudPaths.delete('new/1.md');
    expect(staleCodes(snapshot, partial.observation()).sort()).toEqual([
      'cloud-unobserved',
      'cloud-unobserved',
      'local-unobserved',
    ]);
  });
});

describe('isZeroChangeReview', () => {
  it('is zero-change only with no outbound operations and no staged local effects', () => {
    expect(isZeroChangeReview(snapshotOf())).toBe(true);
    expect(
      isZeroChangeReview(
        snapshotOf({ stagedChoices: [choiceFor('c1')], localEffects: [restoreFor('c1')] }),
      ),
    ).toBe(false);
    expect(isZeroChangeReview(snapshotOf({ operations: [deleteOp(1)] }))).toBe(false);
  });
});

function longDeletionsInput(count: number): Partial<ReviewSnapshotInput> {
  const prefix = 'deeply/nested/folder/'.repeat(8);
  return {
    operations: Array.from({ length: count }, (_, n) => deleteOp(n, `${prefix}${n}.md`)),
    stagedChoices: [choiceFor('c1')],
    localEffects: [restoreFor('c1')],
  };
}

function longDeletions(count: number): ReviewSnapshot {
  return snapshotOf(longDeletionsInput(count));
}

function allPages(snapshot: ReviewSnapshot, maxBytes: number): ReviewPage[] {
  const pages: ReviewPage[] = [];
  let cursor: string | null = null;
  for (;;) {
    const result = pageReview(snapshot, { cursor, maxBytes });
    if (result.kind !== 'page') throw new Error(`unexpected ${result.kind}`);
    pages.push(result.page);
    if (result.page.complete) return pages;
    cursor = result.page.next;
  }
}

describe('pageReview and assembleReviewPages', () => {
  it('transfers a large review under the 256 KiB host frame cap and reassembles it exactly', () => {
    const snapshot = longDeletions(3000);
    const maxBytes = CONTROL_MAX_FRAME_BYTES - 4096;
    const pages = allPages(snapshot, maxBytes);
    expect(pages.length).toBeGreaterThan(3);
    for (const page of pages) {
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(maxBytes);
      expect(page.revision).toBe(snapshot.revision);
      expect(page.header.revision).toBe(snapshot.revision);
    }
    expect(pages.map((page) => page.complete)).toEqual(
      pages.map((_, index) => index === pages.length - 1),
    );
    expect(pages.at(-1)?.next).toBeNull();
    const assembled = assembleReviewPages(pages.map((page) => JSON.parse(JSON.stringify(page))));
    expect(assembled.kind).toBe('complete');
    if (assembled.kind !== 'complete') return;
    expect(assembled.snapshot.revision).toBe(snapshot.revision);
    expect(assembled.snapshot.operations).toEqual(snapshot.operations);
    expect(assembled.snapshot.localEffects).toEqual(snapshot.localEffects);
  });

  it('keeps a stable entry order across page sizes and arrival order', () => {
    const snapshot = longDeletions(200);
    const small = allPages(snapshot, 8192);
    const large = allPages(snapshot, 64 * 1024);
    const flatten = (pages: readonly ReviewPage[]) =>
      pages.flatMap((page) => page.entries.map((entry) => JSON.stringify(entry)));
    expect(flatten(small)).toEqual(flatten(large));
    const assembled = assembleReviewPages(shuffled(small));
    expect(assembled.kind).toBe('complete');
  });

  it('never treats a page set with a missing page as complete', () => {
    const snapshot = longDeletions(200);
    const pages = allPages(snapshot, 8192);
    expect(pages.length).toBeGreaterThan(3);
    const missingMiddle = pages.filter((_, index) => index !== 1);
    const gap = assembleReviewPages(missingMiddle);
    expect(gap).toEqual({ kind: 'incomplete', next: pages[0]?.next });
    const refetched = pageReview(snapshot, {
      cursor: gap.kind === 'incomplete' ? gap.next : null,
      maxBytes: 8192,
    });
    expect(refetched.kind).toBe('page');
    if (refetched.kind !== 'page') return;
    expect(assembleReviewPages([...missingMiddle, refetched.page]).kind).toBe('complete');

    expect(assembleReviewPages(pages.slice(0, -1))).toEqual({
      kind: 'incomplete',
      next: pages.at(-2)?.next,
    });
    expect(assembleReviewPages([])).toEqual({ kind: 'incomplete', next: null });
  });

  it('refuses truncated, duplicated, mixed or tampered page sets', () => {
    const snapshot = longDeletions(200);
    const pages = allPages(snapshot, 8192);
    const [first, ...rest] = pages;
    if (first === undefined) throw new Error('no pages');

    const truncated = { ...first, entries: first.entries.slice(0, -1) };
    expect(assembleReviewPages([truncated, ...rest]).kind).toBe('inconsistent');

    expect(assembleReviewPages([first, first, ...rest])).toEqual({
      kind: 'inconsistent',
      problem: 'overlap',
    });

    const otherPages = allPages(snapshotOf({ ...longDeletionsInput(200), sequence: 2 }), 8192);
    expect(assembleReviewPages([first, ...otherPages.slice(1)])).toEqual({
      kind: 'inconsistent',
      problem: 'mixed-revision',
    });

    const forged: CloudGuard = { kind: 'version', itemId: 'item-0', version: 'forged' };
    const tamperedEntries: ReviewPageEntry[] = first.entries.map((entry, index) =>
      index === 0 && entry.kind === 'operation'
        ? { kind: 'operation', value: { ...entry.value, expectedCloud: [forged] } }
        : entry,
    );
    expect(assembleReviewPages([{ ...first, entries: tamperedEntries }, ...rest])).toEqual({
      kind: 'inconsistent',
      problem: 'revision-mismatch',
    });

    const malformed: unknown = { ...first, entries: 'lost' };
    expect(assembleReviewPages([malformed as ReviewPage, ...rest])).toEqual({
      kind: 'inconsistent',
      problem: 'malformed',
    });

    const earlyComplete = { ...first, complete: true, next: null };
    expect(assembleReviewPages([earlyComplete, ...rest])).toEqual({
      kind: 'inconsistent',
      problem: 'misplaced-completion',
    });
  });

  it('refuses a cursor from another revision or a malformed cursor', () => {
    const snapshot = longDeletions(50);
    const [first] = allPages(snapshot, 4096);
    const refreshed = snapshotOf({ ...longDeletionsInput(50), sequence: 2 });
    expect(pageReview(refreshed, { cursor: first?.next, maxBytes: 4096 })).toEqual({
      kind: 'stale-cursor',
      revision: refreshed.revision,
    });
    expect(pageReview(snapshot, { cursor: 'not-a-cursor', maxBytes: 4096 })).toEqual({
      kind: 'invalid-cursor',
    });
    expect(pageReview(snapshot, { cursor: `${snapshot.revision}:999999`, maxBytes: 4096 })).toEqual(
      {
        kind: 'invalid-cursor',
      },
    );
  });

  it('sends a zero-change review as one complete page', () => {
    const snapshot = snapshotOf();
    const result = pageReview(snapshot, { maxBytes: 4096 });
    expect(result.kind).toBe('page');
    if (result.kind !== 'page') return;
    expect(result.page).toMatchObject({ start: 0, entries: [], complete: true, next: null });
    const assembled = assembleReviewPages([result.page]);
    expect(assembled.kind === 'complete' && isZeroChangeReview(assembled.snapshot)).toBe(true);
  });

  it('refuses a page budget that cannot hold the header or one entry', () => {
    const snapshot = longDeletions(5);
    expect(() => pageReview(snapshot, { maxBytes: 600 })).toThrow(RangeError);
    expect(() => pageReview(snapshot, { maxBytes: Number.NaN })).toThrow(RangeError);
    expect(() => pageReview(snapshot, { maxBytes: 0 })).toThrow(RangeError);
  });
});

describe('server-bound guards, dependency gaps and conflict choices', () => {
  it('keeps the server path version on an absence guard and stales when the path is still empty but its version moved', () => {
    const withVersion: ReviewOperation = {
      ...createOp(1),
      expectedCloud: [{ kind: 'absent', path: 'new/1.md', version: 'path-v1' }],
    };
    const snapshot = snapshotOf({ operations: [withVersion] });
    expect(snapshot.operations[0]?.expectedCloud).toEqual([
      { kind: 'absent', path: 'new/1.md', version: 'path-v1' },
    ]);
    const same = freshFor(snapshot);
    same.overrides = { cloudPathVersions: new Map([['new/1.md', 'path-v1']]) };
    expect(staleCodes(snapshot, same.observation())).toEqual([]);
    const moved = freshFor(snapshot);
    moved.overrides = { cloudPathVersions: new Map([['new/1.md', 'path-v2']]) };
    expect(staleCodes(snapshot, moved.observation())).toEqual(['cloud-path-occupied']);
  });

  it('hashes a review without gaps or path versions exactly as before, so stored reviews stay valid', () => {
    const snapshot = snapshotOf({ operations: [createOp(1), deleteOp(2)] });
    const content = JSON.parse(canonicalReviewContent(snapshot)) as Record<string, unknown>;
    expect(Object.keys(content)).not.toContain('dependencyGaps');
    const { dependencyGaps: _gaps, ...stored } = snapshot;
    expect(restoreReviewSnapshot(JSON.parse(JSON.stringify(stored)))?.revision).toBe(
      snapshot.revision,
    );
  });

  it('normalizes legacy dependency reasons at the persisted boundary without accepting a missing reason', () => {
    const snapshot = snapshotOf({
      operations: [renameOp('mv', 'target', 'old.md', 'new.md')],
      dependencyGaps: [{ operationId: 'mv', path: 'old.md', reason: 'too-large' }],
    });
    expect(
      restoreReviewSnapshot({
        ...snapshot,
        dependencyGaps: [{ operationId: 'mv', path: 'old.md', reason: 'too_large' }],
      })?.dependencyGaps,
    ).toEqual(snapshot.dependencyGaps);
    expect(
      restoreReviewSnapshot({
        ...snapshot,
        dependencyGaps: [{ operationId: 'mv', path: 'old.md' }],
      }),
    ).toBeNull();
  });

  it('records dependency gaps only against rename operations and carries them through paging', () => {
    const operations = [renameOp('mv', 'target', 'old.md', 'new.md')];
    const gapped = snapshotOf({
      operations,
      dependencyGaps: [{ operationId: 'mv', path: 'old.md', reason: 'too-large' }],
    });
    expect(gapped.dependencyGaps).toEqual([
      { operationId: 'mv', path: 'old.md', reason: 'too-large' },
    ]);
    expect(gapped.revision).not.toBe(snapshotOf({ operations }).revision);
    expect(
      modelErrorCode({
        operations: [deleteOp(1)],
        dependencyGaps: [{ operationId: 'del-1', path: 'notes/1.md', reason: 'busy' }],
      }),
    ).toBe('invalid-gap');
    const page = pageReview(gapped, { maxBytes: CONTROL_MAX_FRAME_BYTES });
    if (page.kind !== 'page') throw new Error('expected a page');
    expect(assembleReviewPages([page.page])).toMatchObject({
      kind: 'complete',
      snapshot: { revision: gapped.revision, dependencyGaps: gapped.dependencyGaps },
    });
  });

  it('lets a conflict copy name its source side and a conflict write keep an absent local side, but not ordinary operations', () => {
    const choice: StagedConflictChoice = {
      conflictId: 'c1',
      path: 'notes/c.md',
      local: present('ours'),
      cloud: { kind: 'version', itemId: 'doc-c', version: 'v-c' },
      strategy: 'both',
      manualDigest: null,
    };
    const copy: ReviewOperation = {
      ...createOp(9, 'notes/c (1).md'),
      local: { path: 'notes/c.md', presence: present('ours') },
      intendedDigest: 'ours',
      conflictId: 'c1',
    };
    expect(modelErrorCode({ operations: [copy], stagedChoices: [choice] })).toBe('accepted');
    expect(modelErrorCode({ operations: [{ ...copy, conflictId: null }] })).toBe(
      'invalid-operation',
    );
    const restoring: ReviewOperation = {
      ...backlinkOp('write', 'doc-c', 'notes/c.md', [], false),
      derived: false,
      local: { path: 'notes/c.md', presence: absent },
      conflictId: 'c1',
    };
    expect(
      modelErrorCode({
        operations: [restoring],
        stagedChoices: [{ ...choice, local: absent, strategy: 'content', manualDigest: 'merged' }],
      }),
    ).toBe('accepted');
    expect(modelErrorCode({ operations: [{ ...restoring, conflictId: null }] })).toBe(
      'invalid-operation',
    );
  });
});

describe('deletions of pages that moved in the cloud', () => {
  const moved = (n: number): ReviewOperation => ({ ...deleteOp(n), cloudPath: `moved/${n}.md` });

  it('a deletion may name where its page is in the cloud now, and that location survives a restore', () => {
    const snapshot = snapshotOf({ operations: [moved(1)] });

    expect(snapshot.operations[0]?.cloudPath).toBe('moved/1.md');
    expect(restoreReviewSnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
  });

  it('a review without cloud locations keeps the revision it was saved with', () => {
    const snapshot = snapshotOf({ operations: [deleteOp(1)] });

    expect(snapshot.operations[0]).not.toHaveProperty('cloudPath');
    expect(verifyReviewSnapshot(snapshot)).toBe(true);
  });

  it('only a deletion names a cloud location, and only one other than its local path', () => {
    expect(modelErrorCode({ operations: [{ ...createOp(1), cloudPath: 'moved/1.md' }] })).toBe(
      'invalid-operation',
    );
    expect(modelErrorCode({ operations: [{ ...deleteOp(1), cloudPath: 'notes/1.md' }] })).toBe(
      'invalid-operation',
    );
  });
});

describe('checking a review against the folder only', () => {
  it('cloud changes do not make a review stale for a folder-only check', () => {
    const snapshot = twelveDeletions();
    const fresh = freshFor(snapshot);
    fresh.cloudItems.clear();
    fresh.overrides = { candidates: [] };

    expect(classifyReviewInvalidation(snapshot, fresh.observation(), 'folder')).toEqual({
      kind: 'valid',
    });
    expect(staleCodes(snapshot, fresh.observation())).toContain('cloud-unobserved');
  });

  it('a change planned since the review does not make it stale for a folder-only check', () => {
    const snapshot = twelveDeletions();
    const fresh = freshFor(snapshot);
    fresh.overrides = { candidates: [...snapshot.operations, deleteOp(12)] };

    expect(classifyReviewInvalidation(snapshot, fresh.observation(), 'folder')).toEqual({
      kind: 'valid',
    });
    expect(staleCodes(snapshot, fresh.observation())).toEqual(['new-candidate']);
  });

  it('a local change still makes a review stale for a folder-only check', () => {
    const snapshot = twelveDeletions();
    const fresh = freshFor(snapshot);
    fresh.local.set('notes/0.md', present('restored'));

    expect(classifyReviewInvalidation(snapshot, fresh.observation(), 'folder')).toEqual({
      kind: 'stale',
      reasons: [{ code: 'local-changed', subject: 'notes/0.md' }],
    });
  });
});
