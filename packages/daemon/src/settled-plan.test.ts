import { describe, expect, test } from 'vitest';
import { classifyOutboundPlan } from './outbound-plan.ts';
import { buildReviewSnapshot, type CloudItemPresence } from './review-snapshot.ts';
import {
  assetItemId,
  type BaselineEntity,
  buildSettledPlan,
  type CloudSnapshotSource,
  documentItemId,
  type LocalEntry,
} from './settled-plan.ts';

function doc(
  name: string,
  digest: string,
  inode: number | null = null,
  fileBirth?: string,
): BaselineEntity {
  return {
    lane: 'document',
    key: `doc:${name}`,
    itemId: documentItemId(name),
    relPath: `${name}.md`,
    digest,
    inode,
    ...(fileBirth === undefined ? {} : { fileBirth }),
  };
}

function present(
  relPath: string,
  digest: string,
  inode: number | null = null,
  fileBirth?: string,
): LocalEntry {
  return {
    kind: 'present',
    lane: 'document',
    relPath,
    digest,
    inode,
    ...(fileBirth === undefined ? {} : { fileBirth }),
  };
}

function absent(relPath: string): LocalEntry {
  return { kind: 'absent', lane: 'document', relPath };
}

function cloudOf(
  items: Record<string, CloudItemPresence> = {},
  occupants: Record<string, string | null> = {},
): CloudSnapshotSource {
  return {
    item: (itemId) => items[itemId],
    occupant: (relPath) => occupants[relPath],
  };
}

function kinds(plan: ReturnType<typeof buildSettledPlan>): string[] {
  return plan.operations.map(
    (op) => `${op.kind}:${op.sourcePath ?? ''}>${op.destinationPath ?? ''}`,
  );
}

describe('buildSettledPlan', () => {
  test('an item whose bytes equal its baseline contributes nothing', () => {
    const plan = buildSettledPlan({
      baseline: [doc('a', 'h1', 1)],
      local: [present('a.md', 'h1', 1)],
      cloud: cloudOf(),
    });
    expect(plan.plan).toEqual([]);
    expect(plan.operations).toEqual([]);
    expect(plan.local.get('a.md')).toEqual({ kind: 'present', digest: 'h1' });
  });

  test('an edit becomes an update guarded by the cloud version the plan was built against', () => {
    const plan = buildSettledPlan({
      baseline: [doc('a', 'h1', 1)],
      local: [present('a.md', 'h2', 2)],
      cloud: cloudOf({ 'doc:a': { kind: 'present', version: 'rev-7' } }),
    });
    expect(kinds(plan)).toEqual(['update:>a.md']);
    expect(plan.operations[0]).toMatchObject({
      itemId: 'doc:a',
      intendedDigest: 'h2',
      expectedCloud: [{ kind: 'version', itemId: 'doc:a', version: 'rev-7' }],
      local: { path: 'a.md', presence: { kind: 'present', digest: 'h2' } },
    });
  });

  test('a cloud item the daemon has not observed is guarded by a version no observation matches', () => {
    const plan = buildSettledPlan({
      baseline: [doc('a', 'h1')],
      local: [absent('a.md')],
      cloud: cloudOf(),
    });
    expect(kinds(plan)).toEqual(['delete:a.md>']);
    expect(plan.operations[0]?.expectedCloud).toEqual([
      { kind: 'version', itemId: 'doc:a', version: 'unobserved:h1' },
    ]);
  });

  test('a new file is a create guarded by its destination being free', () => {
    const plan = buildSettledPlan({
      baseline: [],
      local: [present('n.md', 'h9', 9)],
      cloud: cloudOf(),
    });
    expect(kinds(plan)).toEqual(['create:>n.md']);
    expect(plan.operations[0]?.expectedCloud).toEqual([{ kind: 'absent', path: 'n.md' }]);
  });

  test('a move proven by the same inode is one rename, and an edit on the way is a dependent update', () => {
    const plain = buildSettledPlan({
      baseline: [doc('a', 'h1', 41)],
      local: [absent('a.md'), present('moved/a.md', 'h1', 41)],
      cloud: cloudOf(),
    });
    expect(kinds(plain)).toEqual(['rename:a.md>moved/a.md']);
    expect(plain.needsServerDependencies).toBe(true);
    const edited = buildSettledPlan({
      baseline: [doc('a', 'h1', 41, '100')],
      local: [absent('a.md'), present('b.md', 'h2', 41, '100')],
      cloud: cloudOf(),
    });
    expect(kinds(edited)).toEqual(['rename:a.md>b.md', 'update:>b.md']);
    expect(edited.operations[1]?.dependsOn).toEqual([edited.operations[0]?.operationId]);
    const { summary, classification } = classifyOutboundPlan(edited.plan);
    expect(summary).toMatchObject({ affected: 1, deleted: 0, byClass: { renames: 1 } });
    expect(classification.reviewRequired).toBe(false);
  });

  test("an unrelated file born on a deleted document's reused inode is a delete and a create, and a move keeps its birth time", () => {
    const reused = buildSettledPlan({
      baseline: [doc('a', 'h1', 41, '100')],
      local: [absent('a.md'), present('b.md', 'h2', 41, '200')],
      cloud: cloudOf(),
    });
    expect(kinds(reused)).toEqual(['delete:a.md>', 'create:>b.md']);
    const moved = buildSettledPlan({
      baseline: [doc('a', 'h1', 41, '100')],
      local: [absent('a.md'), present('b.md', 'h1', 41, '100')],
      cloud: cloudOf(),
    });
    expect(kinds(moved)).toEqual(['rename:a.md>b.md']);
  });

  test.each([
    { label: 'the baseline recorded no birth time', recorded: undefined, observed: '200' },
    { label: 'the new file reports no birth time', recorded: '100', observed: undefined },
    { label: 'neither side knows a birth time', recorded: undefined, observed: undefined },
  ])(
    "an unrelated file on a deleted document's reused inode is a delete and a create when $label",
    ({ recorded, observed }) => {
      const reused = buildSettledPlan({
        baseline: [doc('a', 'h1', 41, recorded)],
        local: [absent('a.md'), present('b.md', 'h2', 41, observed)],
        cloud: cloudOf(),
      });
      expect(kinds(reused)).toEqual(['delete:a.md>', 'create:>b.md']);
      const moved = buildSettledPlan({
        baseline: [doc('a', 'h1', 41, recorded)],
        local: [absent('a.md'), present('b.md', 'h1', 41, observed)],
        cloud: cloudOf(),
      });
      expect(kinds(moved)).toEqual(['rename:a.md>b.md']);
    },
  );

  test('equal bytes without proven identity stay a delete and a create', () => {
    const plan = buildSettledPlan({
      baseline: [doc('a', 'h1', null)],
      local: [absent('a.md'), present('b.md', 'h1', 77)],
      cloud: cloudOf(),
    });
    expect(kinds(plan)).toEqual(['delete:a.md>', 'create:>b.md']);
    expect(classifyOutboundPlan(plan.plan).summary).toMatchObject({ affected: 2, deleted: 1 });
  });

  test('a save that replaced the file in place is an edit, not a move', () => {
    const plan = buildSettledPlan({
      baseline: [doc('a', 'h1', 5)],
      local: [present('a.md', 'h2', 6)],
      cloud: cloudOf(),
    });
    expect(kinds(plan)).toEqual(['update:>a.md']);
  });

  test('a moved file with a new file left at its old path is a rename plus a create that waits for it', () => {
    const plan = buildSettledPlan({
      baseline: [doc('a', 'h1', 5)],
      local: [present('a.md', 'h3', 8), present('b.md', 'h1', 5)],
      cloud: cloudOf(),
    });
    expect(kinds(plan)).toEqual(['rename:a.md>b.md', 'create:>a.md']);
    expect(plan.operations[1]?.dependsOn).toEqual([plan.operations[0]?.operationId]);
    expect(classifyOutboundPlan(plan.plan).summary).toMatchObject({ affected: 2, deleted: 0 });
  });

  test('baseline items outside the observed scope are left alone', () => {
    const plan = buildSettledPlan({
      baseline: [doc('a', 'h1', 1), doc('b', 'h2', 2)],
      local: [present('a.md', 'h5', 1)],
      cloud: cloudOf(),
    });
    expect(kinds(plan)).toEqual(['update:>a.md']);
  });

  test("an unrelated attachment on a deleted attachment's reused inode is a delete and a create, and an unchanged one moves", () => {
    const asset: BaselineEntity = {
      lane: 'asset',
      key: 'asset:x1',
      itemId: assetItemId('x1'),
      relPath: 'img/x.png',
      digest: 'sx',
      inode: '3',
    };
    const gone: LocalEntry = { kind: 'absent', lane: 'asset', relPath: 'img/x.png' };
    const reused = buildSettledPlan({
      baseline: [asset],
      local: [
        gone,
        { kind: 'present', lane: 'asset', relPath: 'img/y.png', digest: 'sy', inode: '3' },
      ],
      cloud: cloudOf({ 'asset:x1': { kind: 'present', version: 'etag-1' } }),
    });
    expect(kinds(reused)).toEqual(['delete:img/x.png>', 'create:>img/y.png']);
    const moved = buildSettledPlan({
      baseline: [asset],
      local: [
        gone,
        { kind: 'present', lane: 'asset', relPath: 'img/y.png', digest: 'sx', inode: '3' },
      ],
      cloud: cloudOf({ 'asset:x1': { kind: 'present', version: 'etag-1' } }),
    });
    expect(kinds(moved)).toEqual(['rename:img/x.png>img/y.png']);
  });

  test('documents and attachments share one plan whose operations form a valid review snapshot', () => {
    const asset: BaselineEntity = {
      lane: 'asset',
      key: 'asset:x1',
      itemId: assetItemId('x1'),
      relPath: 'img/x.png',
      digest: 'sx',
      inode: '3',
    };
    const plan = buildSettledPlan({
      baseline: [doc('a', 'h1', 1), doc('b', 'h2', 2), asset],
      local: [
        present('a.md', 'h1b', 1),
        absent('b.md'),
        { kind: 'absent', lane: 'asset', relPath: 'img/x.png' },
        { kind: 'present', lane: 'asset', relPath: 'img/y.png', digest: 'sy', inode: '30' },
      ],
      cloud: cloudOf({ 'asset:x1': { kind: 'present', version: 'etag-1' } }),
    });
    const { summary } = classifyOutboundPlan(plan.plan);
    expect(summary.byLane).toEqual({
      document: { additions: 0, edits: 1, renames: 0, deletions: 1 },
      asset: { additions: 1, edits: 0, renames: 0, deletions: 1 },
    });
    const snapshot = buildReviewSnapshot({
      reviewId: 'r',
      sequence: 1,
      bindingId: 'b',
      safetyGeneration: 1,
      coveragePolicyRevision: '0',
      rootIdentity: '1:1',
      operations: plan.operations,
      stagedChoices: [],
      localEffects: [],
      createdAtMs: 1,
    });
    expect(snapshot.counts).toMatchObject({ affected: 4, deleted: 2 });
    expect(snapshot.classification).toMatchObject({ reviewRequired: false, edited: 1 });
  });
});
