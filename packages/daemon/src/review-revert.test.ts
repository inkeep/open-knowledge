import { describe, expect, test } from 'vitest';
import { planReviewRevert } from './review-revert.ts';
import {
  buildReviewSnapshot,
  type ReviewOperation,
  type StagedConflictChoice,
} from './review-snapshot.ts';
import {
  type BaselineEntity,
  buildSettledPlan,
  documentItemId,
  type LocalEntry,
} from './settled-plan.ts';

function doc(
  relPath: string,
  digest: string,
  inode: number,
  fileBirth: string | null = null,
): BaselineEntity {
  return {
    lane: 'document',
    key: `doc:${relPath}`,
    itemId: documentItemId(relPath),
    relPath,
    digest,
    inode,
    fileBirth,
  };
}

function present(
  relPath: string,
  digest: string,
  inode: number,
  fileBirth: string | null = null,
): LocalEntry {
  return { kind: 'present', lane: 'document', relPath, digest, inode, fileBirth };
}

function absent(relPath: string): LocalEntry {
  return { kind: 'absent', lane: 'document', relPath };
}

function reviewOf(
  baseline: readonly BaselineEntity[],
  local: readonly LocalEntry[],
  extra: readonly ReviewOperation[] = [],
  stagedChoices: readonly StagedConflictChoice[] = [],
) {
  const plan = buildSettledPlan({
    baseline,
    local,
    cloud: { item: () => undefined, occupant: () => undefined },
  });
  return buildReviewSnapshot({
    reviewId: 'r',
    sequence: 1,
    bindingId: 'b',
    safetyGeneration: 1,
    coveragePolicyRevision: '0',
    rootIdentity: '1:1',
    operations: [...plan.operations, ...extra],
    stagedChoices,
    localEffects: [],
    createdAtMs: 1,
  });
}

describe('planReviewRevert', () => {
  test('an added file is removed and nothing is restored in its place', () => {
    const plan = planReviewRevert(reviewOf([], [present('notes/new.md', 'n1', 9)]));
    expect(plan.steps).toEqual([
      {
        removals: [{ path: 'notes/new.md', lane: 'document', digest: 'n1', added: true }],
        restores: [],
      },
    ]);
    expect(plan.emptied).toEqual(['notes']);
  });

  test('an edited file is removed and restored from the cloud at the same path, in one step', () => {
    const plan = planReviewRevert(reviewOf([doc('a.md', 'h1', 1)], [present('a.md', 'h2', 1)]));
    expect(plan.steps).toEqual([
      {
        removals: [{ path: 'a.md', lane: 'document', digest: 'h2', added: false }],
        restores: [{ path: 'a.md', lane: 'document' }],
      },
    ]);
  });

  test('separate edited files are separate steps, so a stop between them leaves each one whole', () => {
    const plan = planReviewRevert(
      reviewOf(
        [doc('a.md', 'h1', 1), doc('b.md', 'k1', 2)],
        [present('a.md', 'h2', 1), present('b.md', 'k2', 2)],
      ),
    );
    expect(plan.steps.map((step) => step.restores.map((restore) => restore.path))).toEqual([
      ['a.md'],
      ['b.md'],
    ]);
  });

  test('a deleted file is only restored', () => {
    const plan = planReviewRevert(reviewOf([doc('a.md', 'h1', 1)], [absent('a.md')]));
    expect(plan.steps).toEqual([{ removals: [], restores: [{ path: 'a.md', lane: 'document' }] }]);
  });

  test('a renamed and edited file is removed at its new path and restored at its old one', () => {
    const plan = planReviewRevert(
      reviewOf(
        [doc('old.md', 'h1', 4, '100')],
        [absent('old.md'), present('moved/new.md', 'h2', 4, '100')],
      ),
    );
    expect(plan.steps).toEqual([
      {
        removals: [{ path: 'moved/new.md', lane: 'document', digest: 'h2', added: false }],
        restores: [{ path: 'old.md', lane: 'document' }],
      },
    ]);
    expect(plan.emptied).toEqual([]);
  });

  test('a new file written where a renamed file used to be is removed in the same step that restores that path', () => {
    const plan = planReviewRevert(
      reviewOf([doc('a.md', 'h1', 4)], [present('a.md', 'x9', 7), present('b.md', 'h1', 4)]),
    );
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.removals).toEqual(
      expect.arrayContaining([
        { path: 'b.md', lane: 'document', digest: 'h1', added: false },
        { path: 'a.md', lane: 'document', digest: 'x9', added: true },
      ]),
    );
    expect(plan.steps[0]?.removals).toHaveLength(2);
    expect(plan.steps[0]?.restores).toEqual([{ path: 'a.md', lane: 'document' }]);
  });

  test('derived link repairs and conflict choices are left alone', () => {
    const derived: ReviewOperation = {
      operationId: 'derived-1',
      entity: 'doc:elsewhere.md',
      kind: 'update',
      lane: 'document',
      itemId: documentItemId('elsewhere.md'),
      sourcePath: null,
      destinationPath: 'elsewhere.md',
      local: null,
      intendedDigest: 'd1',
      expectedCloud: [{ kind: 'version', itemId: documentItemId('elsewhere.md'), version: 'v1' }],
      dependsOn: [],
      derived: true,
      outsideBinding: true,
      conflictId: null,
    };
    const conflicted: ReviewOperation = {
      ...derived,
      operationId: 'conflict-1',
      entity: 'doc:chosen.md',
      itemId: documentItemId('chosen.md'),
      destinationPath: 'chosen.md',
      local: { path: 'chosen.md', presence: { kind: 'present', digest: 'c2' } },
      expectedCloud: [{ kind: 'version', itemId: documentItemId('chosen.md'), version: 'v1' }],
      derived: false,
      outsideBinding: false,
      conflictId: 'conflict-1',
    };
    const plan = planReviewRevert(
      reviewOf(
        [],
        [],
        [derived, conflicted],
        [
          {
            conflictId: 'conflict-1',
            path: 'chosen.md',
            local: { kind: 'present', digest: 'c2' },
            cloud: { kind: 'version', itemId: documentItemId('chosen.md'), version: 'v1' },
            strategy: 'mine',
            manualDigest: null,
          },
        ],
      ),
    );
    expect(plan).toEqual({ steps: [], emptied: [] });
  });

  test('folders that still hold a restored file are not emptied', () => {
    const plan = planReviewRevert(
      reviewOf(
        [doc('docs/keep.md', 'k1', 1)],
        [absent('docs/keep.md'), present('docs/sub/new.md', 'n1', 2)],
      ),
    );
    expect(plan.emptied).toEqual(['docs/sub']);
  });
});
