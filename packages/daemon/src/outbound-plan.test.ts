import { describe, expect, it } from 'vitest';
import {
  classifyOutboundPlan,
  type OutboundPlan,
  OutboundPlanError,
  type PlanOperation,
  summarizePlan,
} from './outbound-plan.ts';

const create = (entity: string, path: string, digest = `d-${entity}`): PlanOperation => ({
  kind: 'create',
  entity,
  lane: 'document',
  path,
  digest,
});

const update = (
  entity: string,
  path: string,
  fromDigest: string,
  toDigest: string,
): PlanOperation => ({
  kind: 'update',
  entity,
  lane: 'document',
  path,
  fromDigest,
  toDigest,
});

const rename = (
  entity: string,
  fromPath: string,
  toPath: string,
  fromDigest = 'same',
  toDigest = fromDigest,
): PlanOperation => ({
  kind: 'rename',
  entity,
  lane: 'document',
  fromPath,
  toPath,
  fromDigest,
  toDigest,
});

const remove = (entity: string, path: string, fromDigest = `d-${entity}`): PlanOperation => ({
  kind: 'delete',
  entity,
  lane: 'document',
  path,
  fromDigest,
});

const related = (
  entity: string,
  path: string,
  outsideBinding: boolean,
  fromDigest = `before-${entity}`,
  toDigest = `after-${entity}`,
): PlanOperation => ({
  kind: 'related-edit',
  entity,
  lane: 'document',
  path,
  fromDigest,
  toDigest,
  outsideBinding,
});

function codeOf(plan: OutboundPlan): string {
  try {
    summarizePlan(plan);
  } catch (error) {
    if (error instanceof OutboundPlanError) return error.code;
    throw error;
  }
  return 'accepted';
}

describe('summarizePlan: effective entities', () => {
  it('counts repeated saves of one item once', () => {
    const summary = summarizePlan([
      update('a', 'a.md', 'v0', 'v1'),
      update('a', 'a.md', 'v1', 'v2'),
      update('a', 'a.md', 'v2', 'v3'),
    ]);
    expect(summary).toMatchObject({ affected: 1, deleted: 0, edited: 1 });
    expect(summary.byClass).toEqual({ additions: 0, edits: 1, renames: 0, deletions: 0 });
    expect(summary.effects[0]).toMatchObject({
      effect: 'edit',
      before: { path: 'a.md', digest: 'v0' },
      after: { path: 'a.md', digest: 'v3' },
    });
  });

  it('treats a byte-identical update, and an edit reverted to the same bytes, as no change', () => {
    expect(summarizePlan([update('a', 'a.md', 'v0', 'v0')]).affected).toBe(0);
    expect(
      summarizePlan([update('a', 'a.md', 'v0', 'v1'), update('a', 'a.md', 'v1', 'v0')]).affected,
    ).toBe(0);
    expect(summarizePlan([update('a', 'a.md', 'v0', 'v1')]).affected).toBe(1);
  });

  it('counts an identified rename as one affected entity and zero deletions', () => {
    const summary = summarizePlan([rename('a', 'old.md', 'new.md')]);
    expect(summary).toMatchObject({ affected: 1, deleted: 0 });
    expect(summary.byClass.renames).toBe(1);
  });

  it('counts a rename plus a content edit of the same entity once, as a rename', () => {
    const inOne = summarizePlan([rename('a', 'old.md', 'new.md', 'v0', 'v1')]);
    const inTwo = summarizePlan([
      rename('a', 'old.md', 'new.md', 'v0'),
      update('a', 'new.md', 'v0', 'v1'),
    ]);
    for (const summary of [inOne, inTwo]) {
      expect(summary).toMatchObject({ affected: 1, deleted: 0 });
      expect(summary.byClass).toEqual({ additions: 0, edits: 0, renames: 1, deletions: 0 });
    }
  });

  it('treats a rename that returns to its original path with the same bytes as no change', () => {
    const summary = summarizePlan([rename('a', 'a.md', 'b.md'), rename('a', 'b.md', 'a.md')]);
    expect(summary.affected).toBe(0);
  });

  it('counts different old and new entities at one path separately', () => {
    const summary = summarizePlan([remove('old', 'same.md'), create('new', 'same.md')]);
    expect(summary).toMatchObject({ affected: 2, deleted: 1 });
    expect(summary.byClass).toEqual({ additions: 1, edits: 0, renames: 0, deletions: 1 });
  });

  it('drops a temporary create that is removed again with no remote effect', () => {
    const summary = summarizePlan([
      create('tmp', 'scratch.md', 'x'),
      update('tmp', 'scratch.md', 'x', 'y'),
      remove('tmp', 'scratch.md', 'y'),
    ]);
    expect(summary.affected).toBe(0);
    expect(summary.effects).toEqual([]);
    expect(summarizePlan([create('kept', 'kept.md')]).affected).toBe(1);
  });

  it('counts derived backlink edits as affected entities, including outside the binding', () => {
    const summary = summarizePlan([
      rename('target', 'old.md', 'new.md'),
      related('inside', 'links/inside.md', false),
      related('outside', 'elsewhere/outside.md', true),
    ]);
    expect(summary).toMatchObject({
      affected: 3,
      deleted: 0,
      edited: 0,
      relatedEdits: 2,
      outsideBinding: 1,
    });
    expect(summary.byClass).toEqual({ additions: 0, edits: 2, renames: 1, deletions: 0 });
    expect(summary.effects.find((effect) => effect.entity === 'outside')).toMatchObject({
      derived: true,
      outsideBinding: true,
    });
  });

  it('counts an entity with both a local edit and a derived edit once', () => {
    const summary = summarizePlan([
      update('doc', 'doc.md', 'v0', 'v1'),
      related('doc', 'doc.md', false, 'v1', 'v2'),
    ]);
    expect(summary).toMatchObject({ affected: 1, edited: 1, relatedEdits: 0 });
    expect(summary.effects[0]).toMatchObject({ derived: true, after: { digest: 'v2' } });
  });

  it('counts documents and attachments in one total, broken down by lane', () => {
    const summary = summarizePlan([
      { kind: 'create', entity: 'img', lane: 'asset', path: 'img.png', digest: 'p' },
      { kind: 'delete', entity: 'pdf', lane: 'asset', path: 'a.pdf', fromDigest: 'q' },
      update('doc', 'doc.md', 'v0', 'v1'),
    ]);
    expect(summary).toMatchObject({ affected: 3, deleted: 1 });
    expect(summary.byLane.asset).toEqual({ additions: 1, edits: 0, renames: 0, deletions: 1 });
    expect(summary.byLane.document).toEqual({ additions: 0, edits: 1, renames: 0, deletions: 0 });
  });

  it('orders effects by path then entity and freezes the result', () => {
    const summary = summarizePlan([create('z', 'b.md'), create('y', 'a.md'), create('x', 'a2.md')]);
    expect(summary.effects.map((effect) => effect.entity)).toEqual(['y', 'x', 'z']);
    expect(Object.isFrozen(summary)).toBe(true);
    expect(Object.isFrozen(summary.effects)).toBe(true);
  });
});

describe('summarizePlan: malformed plans', () => {
  it('refuses inconsistent operation chains', () => {
    expect(codeOf([update('a', 'a.md', 'v0', 'v1'), create('a', 'a.md')])).toBe('create-not-first');
    expect(codeOf([remove('a', 'a.md', 'v0'), update('a', 'a.md', 'v0', 'v1')])).toBe(
      'operation-after-delete',
    );
    expect(codeOf([update('a', 'a.md', 'v0', 'v1'), update('a', 'b.md', 'v1', 'v2')])).toBe(
      'path-mismatch',
    );
    expect(codeOf([update('a', 'a.md', 'v0', 'v1'), update('a', 'a.md', 'v9', 'v2')])).toBe(
      'digest-mismatch',
    );
    expect(codeOf([rename('a', 'a.md', 'a.md')])).toBe('rename-to-same-path');
    expect(
      codeOf([
        create('a', 'a.md'),
        { kind: 'delete', entity: 'a', lane: 'asset', path: 'a.md', fromDigest: 'd-a' },
      ]),
    ).toBe('lane-mismatch');
  });

  it('refuses a local operation on an outside-binding document', () => {
    expect(
      codeOf([related('o', 'out.md', true, 'v0', 'v1'), update('o', 'out.md', 'v1', 'v2')]),
    ).toBe('outside-binding-mixed');
    expect(
      codeOf([related('o', 'out.md', false, 'v0', 'v1'), related('o', 'out.md', true, 'v1', 'v2')]),
    ).toBe('outside-binding-mixed');
  });

  it('refuses two entities ending at, or starting from, the same path', () => {
    expect(codeOf([create('a', 'x.md'), create('b', 'x.md')])).toBe('path-collision');
    expect(codeOf([update('a', 'x.md', 'v0', 'v1'), update('b', 'x.md', 'v0', 'v2')])).toBe(
      'path-collision',
    );
    expect(codeOf([rename('a', 'p.md', 'q.md'), rename('b', 'q.md', 'p.md')])).toBe('accepted');
  });
});

describe('classifyOutboundPlan', () => {
  const many = (count: number, op: (index: number) => PlanOperation) =>
    Array.from({ length: count }, (_, index) => op(index));
  const edits = (count: number) => many(count, (i) => update(`e${i}`, `e${i}.md`, 'v0', 'v1'));
  const deletes = (count: number) => many(count, (i) => remove(`r${i}`, `r${i}.md`));
  const reviewRequired = (plan: OutboundPlan) =>
    classifyOutboundPlan(plan).classification.reviewRequired;

  it('pauses at 50 edited files and not at 49', () => {
    expect(reviewRequired(edits(49))).toBe(false);
    expect(reviewRequired(edits(50))).toBe(true);
  });

  it('pauses at 50 deleted files and not at 49', () => {
    expect(reviewRequired(deletes(49))).toBe(false);
    expect(reviewRequired(deletes(50))).toBe(true);
  });

  it('adds deletions and edits together', () => {
    expect(reviewRequired([...deletes(30), ...edits(19)])).toBe(false);
    const { summary, classification } = classifyOutboundPlan([...deletes(30), ...edits(20)]);
    expect(summary).toMatchObject({ deleted: 30, edited: 20 });
    expect(classification.reviewRequired).toBe(true);
  });

  it('counts deleted attachments like deleted documents', () => {
    const attachments = many(50, (i) => ({
      kind: 'delete',
      entity: `img${i}`,
      lane: 'asset',
      path: `img/${i}.png`,
      fromDigest: `p${i}`,
    }));
    expect(reviewRequired(attachments)).toBe(true);
  });

  it('never pauses for added files', () => {
    const { summary, classification } = classifyOutboundPlan(
      many(60, (i) => create(`n${i}`, `new/${i}.md`)),
    );
    expect(summary).toMatchObject({ affected: 60, deleted: 0, edited: 0 });
    expect(classification.reviewRequired).toBe(false);
  });

  it('never pauses for renamed files', () => {
    const { summary, classification } = classifyOutboundPlan(
      many(60, (i) => rename(`m${i}`, `old/${i}.md`, `new/${i}.md`)),
    );
    expect(summary).toMatchObject({ affected: 60, deleted: 0, edited: 0 });
    expect(classification.reviewRequired).toBe(false);
  });

  it('does not count the link updates a rename makes in other documents', () => {
    const plan = [
      rename('target', 'old.md', 'new.md'),
      ...many(60, (i) => related(`ref-${i}`, `refs/${i}.md`, i % 2 === 0)),
    ];
    const { summary, classification } = classifyOutboundPlan(plan);
    expect(summary).toMatchObject({
      affected: 61,
      edited: 0,
      relatedEdits: 60,
      outsideBinding: 30,
    });
    expect(classification.reviewRequired).toBe(false);
  });

  it('counts a document edited by hand as edited even when a rename also updated its links', () => {
    const plan = many(50, (i) => [
      update(`doc${i}`, `doc${i}.md`, 'v0', 'v1'),
      related(`doc${i}`, `doc${i}.md`, false, 'v1', 'v2'),
    ]).flat();
    expect(classifyOutboundPlan(plan).summary).toMatchObject({ edited: 50, relatedEdits: 0 });
    expect(reviewRequired(plan)).toBe(true);
  });

  it('does not let byte-identical saves or create-then-remove pairs reach the threshold', () => {
    const noise: PlanOperation[] = [];
    for (let index = 0; index < 60; index += 1) {
      noise.push(update(`same-${index}`, `same/${index}.md`, 'v', 'v'));
      noise.push(create(`tmp-${index}`, `tmp/${index}.md`, 't'));
      noise.push(remove(`tmp-${index}`, `tmp/${index}.md`, 't'));
    }
    const { summary, classification } = classifyOutboundPlan(noise);
    expect(summary.affected).toBe(0);
    expect(classification.reviewRequired).toBe(false);
  });
});
