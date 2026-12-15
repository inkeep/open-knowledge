import type { Lane } from './asset-model.ts';
import { type BulkClassification, classifyBulk } from './bulk-policy.ts';

export type ContentLane = Exclude<Lane, 'out-of-scope'>;

interface PlanCreate {
  readonly kind: 'create';
  readonly entity: string;
  readonly lane: ContentLane;
  readonly path: string;
  readonly digest: string;
}

interface PlanUpdate {
  readonly kind: 'update';
  readonly entity: string;
  readonly lane: ContentLane;
  readonly path: string;
  readonly fromDigest: string;
  readonly toDigest: string;
}

interface PlanRename {
  readonly kind: 'rename';
  readonly entity: string;
  readonly lane: ContentLane;
  readonly fromPath: string;
  readonly toPath: string;
  readonly fromDigest: string;
  readonly toDigest: string;
}

interface PlanDelete {
  readonly kind: 'delete';
  readonly entity: string;
  readonly lane: ContentLane;
  readonly path: string;
  readonly fromDigest: string;
}

interface PlanRelatedEdit {
  readonly kind: 'related-edit';
  readonly entity: string;
  readonly lane: 'document';
  readonly path: string;
  readonly fromDigest: string;
  readonly toDigest: string;
  readonly outsideBinding: boolean;
}

export type PlanOperation = PlanCreate | PlanUpdate | PlanRename | PlanDelete | PlanRelatedEdit;

export type OutboundPlan = readonly PlanOperation[];

interface EntityState {
  readonly path: string;
  readonly digest: string;
}

type EffectClass = 'addition' | 'edit' | 'rename' | 'deletion';

interface EntityEffect {
  readonly entity: string;
  readonly lane: ContentLane;
  readonly effect: EffectClass;
  readonly before: EntityState | null;
  readonly after: EntityState | null;
  readonly derived: boolean;
  readonly outsideBinding: boolean;
}

export interface ClassCounts {
  readonly additions: number;
  readonly edits: number;
  readonly renames: number;
  readonly deletions: number;
}

export interface PlanSummary {
  readonly affected: number;
  readonly deleted: number;
  readonly edited: number;
  readonly byClass: ClassCounts;
  readonly byLane: { readonly document: ClassCounts; readonly asset: ClassCounts };
  readonly relatedEdits: number;
  readonly outsideBinding: number;
  readonly effects: readonly EntityEffect[];
}

export interface OutboundPlanClassification {
  readonly summary: PlanSummary;
  readonly classification: BulkClassification;
}

export type OutboundPlanErrorCode =
  | 'lane-mismatch'
  | 'create-not-first'
  | 'operation-after-delete'
  | 'path-mismatch'
  | 'digest-mismatch'
  | 'rename-to-same-path'
  | 'outside-binding-mixed'
  | 'path-collision';

export class OutboundPlanError extends Error {
  readonly code: OutboundPlanErrorCode;
  readonly entity: string;

  constructor(code: OutboundPlanErrorCode, entity: string) {
    super(`invalid outbound plan (${code}) for entity ${entity}`);
    this.name = 'OutboundPlanError';
    this.code = code;
    this.entity = entity;
  }
}

interface EntityFold {
  readonly entity: string;
  readonly lane: ContentLane;
  readonly before: EntityState | null;
  current: EntityState | null;
  deleted: boolean;
  derived: boolean;
  local: boolean;
  readonly outsideBinding: boolean;
}

const CLASS_KEY = {
  addition: 'additions',
  edit: 'edits',
  rename: 'renames',
  deletion: 'deletions',
} as const satisfies Record<EffectClass, keyof ClassCounts>;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sourceOf(op: PlanOperation): EntityState | null {
  switch (op.kind) {
    case 'create':
      return null;
    case 'rename':
      return { path: op.fromPath, digest: op.fromDigest };
    case 'update':
    case 'related-edit':
    case 'delete':
      return { path: op.path, digest: op.fromDigest };
  }
}

function requireSource(fold: EntityFold, source: EntityState): void {
  const current = fold.current;
  if (current === null || current.path !== source.path) {
    throw new OutboundPlanError('path-mismatch', fold.entity);
  }
  if (current.digest !== source.digest) throw new OutboundPlanError('digest-mismatch', fold.entity);
}

function startFold(op: PlanOperation): EntityFold {
  const before = sourceOf(op);
  return {
    entity: op.entity,
    lane: op.lane,
    before,
    current: before,
    deleted: false,
    derived: false,
    local: false,
    outsideBinding: op.kind === 'related-edit' && op.outsideBinding,
  };
}

function targetOf(op: PlanOperation): EntityState | null {
  switch (op.kind) {
    case 'create':
      return { path: op.path, digest: op.digest };
    case 'rename':
      return { path: op.toPath, digest: op.toDigest };
    case 'update':
    case 'related-edit':
      return { path: op.path, digest: op.toDigest };
    case 'delete':
      return null;
  }
}

function applyOperation(fold: EntityFold, op: PlanOperation, first: boolean): void {
  if (op.lane !== fold.lane) throw new OutboundPlanError('lane-mismatch', fold.entity);
  if (fold.deleted) throw new OutboundPlanError('operation-after-delete', fold.entity);
  if (op.kind === 'create' && !first) throw new OutboundPlanError('create-not-first', fold.entity);
  if (op.kind === 'rename' && op.fromPath === op.toPath) {
    throw new OutboundPlanError('rename-to-same-path', fold.entity);
  }
  if (op.kind === 'related-edit') {
    fold.derived = true;
    if (op.outsideBinding !== fold.outsideBinding) {
      throw new OutboundPlanError('outside-binding-mixed', fold.entity);
    }
  } else {
    fold.local = true;
  }
  if (fold.outsideBinding && fold.local) {
    throw new OutboundPlanError('outside-binding-mixed', fold.entity);
  }
  const source = sourceOf(op);
  if (source !== null) requireSource(fold, source);
  fold.current = targetOf(op);
  fold.deleted = op.kind === 'delete';
}

function frozenState(state: EntityState | null): EntityState | null {
  return state === null ? null : Object.freeze({ path: state.path, digest: state.digest });
}

function effectOf(fold: EntityFold): EntityEffect | null {
  const { before, current: after } = fold;
  let effect: EffectClass;
  if (before === null && after === null) return null;
  if (before === null) effect = 'addition';
  else if (after === null) effect = 'deletion';
  else if (before.path !== after.path) effect = 'rename';
  else if (before.digest !== after.digest) effect = 'edit';
  else return null;
  return Object.freeze({
    entity: fold.entity,
    lane: fold.lane,
    effect,
    before: frozenState(before),
    after: frozenState(after),
    derived: fold.derived,
    outsideBinding: fold.outsideBinding,
  });
}

function emptyCounts(): { additions: number; edits: number; renames: number; deletions: number } {
  return { additions: 0, edits: 0, renames: 0, deletions: 0 };
}

function requireDistinctPaths(
  folds: Iterable<EntityFold>,
  pick: (fold: EntityFold) => EntityState | null,
): void {
  const seen = new Map<string, string>();
  for (const fold of folds) {
    const state = pick(fold);
    if (state === null) continue;
    const owner = seen.get(state.path);
    if (owner !== undefined && owner !== fold.entity) {
      throw new OutboundPlanError('path-collision', fold.entity);
    }
    seen.set(state.path, fold.entity);
  }
}

export function summarizePlan(plan: OutboundPlan): PlanSummary {
  const folds = new Map<string, EntityFold>();
  for (const op of plan) {
    const existing = folds.get(op.entity);
    if (existing === undefined) {
      const fold = startFold(op);
      folds.set(op.entity, fold);
      applyOperation(fold, op, true);
    } else {
      applyOperation(existing, op, false);
    }
  }
  requireDistinctPaths(folds.values(), (fold) => fold.before);
  requireDistinctPaths(folds.values(), (fold) => fold.current);

  const byClass = emptyCounts();
  const byLane = { document: emptyCounts(), asset: emptyCounts() };
  const effects: EntityEffect[] = [];
  let relatedEdits = 0;
  let edited = 0;
  let outsideBinding = 0;
  for (const fold of folds.values()) {
    const effect = effectOf(fold);
    if (effect === null) continue;
    effects.push(effect);
    const key = CLASS_KEY[effect.effect];
    byClass[key] += 1;
    byLane[effect.lane][key] += 1;
    const derivedOnly = fold.derived && !fold.local;
    if (derivedOnly) relatedEdits += 1;
    else if (effect.effect === 'edit') edited += 1;
    if (fold.outsideBinding) outsideBinding += 1;
  }
  effects.sort((a, b) => {
    const pathA = (a.after ?? a.before)?.path ?? '';
    const pathB = (b.after ?? b.before)?.path ?? '';
    return compareText(pathA, pathB) || compareText(a.entity, b.entity);
  });
  return Object.freeze({
    affected: effects.length,
    deleted: byClass.deletions,
    edited,
    byClass: Object.freeze(byClass),
    byLane: Object.freeze({
      document: Object.freeze(byLane.document),
      asset: Object.freeze(byLane.asset),
    }),
    relatedEdits,
    outsideBinding,
    effects: Object.freeze(effects),
  });
}

export function classifyOutboundPlan(plan: OutboundPlan): OutboundPlanClassification {
  const summary = summarizePlan(plan);
  const classification = classifyBulk({ deleted: summary.deleted, edited: summary.edited });
  return Object.freeze({ summary, classification });
}
