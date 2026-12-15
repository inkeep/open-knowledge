import { createHash } from 'node:crypto';
import {
  type CloudFolderResolution,
  type CloudFolderReviewDependencyGapReason,
  type CloudFolderReviewStaleCode,
  cloudFolderReviewStaleBlocksReject,
  normalizeCloudFolderReviewDependencyGapReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { classifyBulk, DETECTOR_POLICY_VERSION } from './bulk-policy.ts';
import { sameEncodedFsIdentity } from './fs-identity.ts';
import type { ClassCounts, ContentLane } from './outbound-plan.ts';

const REVIEW_FORMAT = 'ok-folder-review/1';
const REVIEW_PAGE_FORMAT = 'ok-folder-review-page/1';

const REVIEW_OPERATION_KINDS = ['create', 'update', 'rename', 'delete'] as const;
type ReviewOperationKind = (typeof REVIEW_OPERATION_KINDS)[number];

const LOCAL_EFFECT_KINDS = ['restore', 'replace', 'rename', 'delete'] as const;
type LocalEffectKind = (typeof LOCAL_EFFECT_KINDS)[number];

type ConflictStrategy = CloudFolderResolution['strategy'];
const CONFLICT_STRATEGIES = [
  'mine',
  'cloud',
  'both',
  'content',
] as const satisfies readonly ConflictStrategy[];

const CONTENT_LANES = ['document', 'asset'] as const satisfies readonly ContentLane[];

export type LocalPresence =
  | { readonly kind: 'present'; readonly digest: string }
  | { readonly kind: 'absent' };

interface LocalExpectation {
  readonly path: string;
  readonly presence: LocalPresence;
}

export type CloudGuard =
  | { readonly kind: 'version'; readonly itemId: string; readonly version: string }
  | { readonly kind: 'absent'; readonly path: string; readonly version?: string };

export interface DependencyGap {
  readonly operationId: string;
  readonly path: string;
  readonly reason: CloudFolderReviewDependencyGapReason;
}

export interface ReviewOperation {
  readonly operationId: string;
  readonly entity: string;
  readonly kind: ReviewOperationKind;
  readonly lane: ContentLane;
  readonly itemId: string | null;
  readonly sourcePath: string | null;
  readonly destinationPath: string | null;
  readonly local: LocalExpectation | null;
  readonly intendedDigest: string | null;
  readonly expectedCloud: readonly CloudGuard[];
  readonly dependsOn: readonly string[];
  readonly derived: boolean;
  readonly outsideBinding: boolean;
  readonly conflictId: string | null;
  readonly cloudPath?: string;
}

export interface StagedConflictChoice {
  readonly conflictId: string;
  readonly path: string;
  readonly local: LocalPresence;
  readonly cloud: CloudGuard;
  readonly strategy: ConflictStrategy;
  readonly manualDigest: string | null;
}

export interface LocalEffect {
  readonly effectId: string;
  readonly kind: LocalEffectKind;
  readonly conflictId: string | null;
  readonly path: string;
  readonly fromPath: string | null;
  readonly expectedLocal: LocalPresence;
  readonly landDigest: string | null;
  readonly cloudSource: CloudGuard | null;
  readonly dependsOn: readonly string[];
}

interface LocalEffectCounts {
  readonly restores: number;
  readonly replacements: number;
  readonly renames: number;
  readonly deletions: number;
}

interface ReviewCounts {
  readonly affected: number;
  readonly deleted: number;
  readonly byClass: ClassCounts;
  readonly byLane: { readonly document: ClassCounts; readonly asset: ClassCounts };
  readonly relatedEdits: number;
  readonly outsideBinding: number;
  readonly operations: number;
  readonly stagedChoices: number;
  readonly localEffects: LocalEffectCounts;
}

interface ReviewClassification {
  readonly reviewRequired: boolean;
  readonly edited: number;
}

export interface ReviewSnapshot {
  readonly format: typeof REVIEW_FORMAT;
  readonly reviewId: string;
  readonly revision: string;
  readonly sequence: number;
  readonly bindingId: string;
  readonly safetyGeneration: number;
  readonly coveragePolicyRevision: string;
  readonly rootIdentity: string;
  readonly detectorVersion: number;
  readonly classification: ReviewClassification;
  readonly counts: ReviewCounts;
  readonly operations: readonly ReviewOperation[];
  readonly stagedChoices: readonly StagedConflictChoice[];
  readonly localEffects: readonly LocalEffect[];
  readonly dependencyGaps: readonly DependencyGap[];
  readonly createdAtMs: number;
}

export interface ReviewSnapshotInput {
  readonly reviewId: string;
  readonly sequence: number;
  readonly bindingId: string;
  readonly safetyGeneration: number;
  readonly coveragePolicyRevision: string;
  readonly rootIdentity: string;
  readonly operations: readonly ReviewOperation[];
  readonly stagedChoices: readonly StagedConflictChoice[];
  readonly localEffects: readonly LocalEffect[];
  readonly dependencyGaps?: readonly DependencyGap[];
  readonly createdAtMs: number;
}

export type ReviewModelErrorCode =
  | 'invalid-field'
  | 'duplicate-id'
  | 'unknown-dependency'
  | 'dependency-cycle'
  | 'invalid-operation'
  | 'entity-conflict'
  | 'unknown-conflict'
  | 'invalid-choice'
  | 'invalid-effect'
  | 'invalid-gap';

export class ReviewModelError extends Error {
  readonly code: ReviewModelErrorCode;
  readonly subject: string;

  constructor(code: ReviewModelErrorCode, subject: string) {
    super(`invalid review snapshot (${code}): ${subject}`);
    this.name = 'ReviewModelError';
    this.code = code;
    this.subject = subject;
  }
}

type RawRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown, field: string): RawRecord {
  if (!isRecord(value)) throw new ReviewModelError('invalid-field', field);
  return value;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ReviewModelError('invalid-field', field);
  }
  return value;
}

function optionalText(value: unknown, field: string): string | null {
  return value === null ? null : text(value, field);
}

function count(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ReviewModelError('invalid-field', field);
  }
  return value;
}

function flag(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new ReviewModelError('invalid-field', field);
  return value;
}

function list(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new ReviewModelError('invalid-field', field);
  return value;
}

function oneOf<T extends string>(value: unknown, options: readonly T[], field: string): T {
  const match = options.find((option) => option === value);
  if (match === undefined) throw new ReviewModelError('invalid-field', field);
  return match;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedIds(value: unknown, field: string): readonly string[] {
  const ids = new Set(list(value, field).map((id) => text(id, field)));
  return Object.freeze([...ids].sort(compareText));
}

function normalizePresence(value: unknown, field: string): LocalPresence {
  const raw = record(value, field);
  const kind = oneOf(raw.kind, ['present', 'absent'] as const, `${field}.kind`);
  return kind === 'present'
    ? Object.freeze({ kind, digest: text(raw.digest, `${field}.digest`) })
    : Object.freeze({ kind });
}

function normalizeGuard(value: unknown, field: string): CloudGuard {
  const raw = record(value, field);
  const kind = oneOf(raw.kind, ['version', 'absent'] as const, `${field}.kind`);
  if (kind === 'version')
    return Object.freeze({
      kind,
      itemId: text(raw.itemId, `${field}.itemId`),
      version: text(raw.version, `${field}.version`),
    });
  const path = text(raw.path, `${field}.path`);
  return raw.version === undefined
    ? Object.freeze({ kind, path })
    : Object.freeze({ kind, path, version: text(raw.version, `${field}.version`) });
}

function normalizeGap(value: unknown): DependencyGap {
  const raw = record(value, 'dependencyGap');
  return Object.freeze({
    operationId: text(raw.operationId, 'dependencyGap.operationId'),
    path: text(raw.path, 'dependencyGap.path'),
    reason: normalizeCloudFolderReviewDependencyGapReason(text(raw.reason, 'dependencyGap.reason')),
  });
}

function guardKey(guard: CloudGuard): string {
  return guard.kind === 'version' ? `0:${guard.itemId}` : `1:${guard.path}`;
}

function normalizeOperation(value: unknown): ReviewOperation {
  const raw = record(value, 'operation');
  const operationId = text(raw.operationId, 'operation.operationId');
  const field = (name: string) => `operation ${operationId}.${name}`;
  const localRaw = raw.local === null ? null : record(raw.local, field('local'));
  const op: ReviewOperation = Object.freeze({
    operationId,
    entity: text(raw.entity, field('entity')),
    kind: oneOf(raw.kind, REVIEW_OPERATION_KINDS, field('kind')),
    lane: oneOf(raw.lane, CONTENT_LANES, field('lane')),
    itemId: optionalText(raw.itemId, field('itemId')),
    sourcePath: optionalText(raw.sourcePath, field('sourcePath')),
    destinationPath: optionalText(raw.destinationPath, field('destinationPath')),
    local:
      localRaw === null
        ? null
        : Object.freeze({
            path: text(localRaw.path, field('local.path')),
            presence: normalizePresence(localRaw.presence, field('local.presence')),
          }),
    intendedDigest: optionalText(raw.intendedDigest, field('intendedDigest')),
    expectedCloud: Object.freeze(
      list(raw.expectedCloud, field('expectedCloud'))
        .map((guard) => normalizeGuard(guard, field('expectedCloud')))
        .sort((a, b) => compareText(guardKey(a), guardKey(b))),
    ),
    dependsOn: sortedIds(raw.dependsOn, field('dependsOn')),
    derived: flag(raw.derived, field('derived')),
    outsideBinding: flag(raw.outsideBinding, field('outsideBinding')),
    conflictId: optionalText(raw.conflictId, field('conflictId')),
    ...(raw.cloudPath === undefined ? {} : { cloudPath: text(raw.cloudPath, field('cloudPath')) }),
  });
  requireOperationShape(op);
  return op;
}

function cloudPathValid(op: ReviewOperation): boolean {
  if (op.cloudPath === undefined) return true;
  return (
    op.kind === 'delete' &&
    !op.derived &&
    op.lane === 'document' &&
    op.cloudPath !== (op.destinationPath ?? op.sourcePath)
  );
}

function expectedGuardKeys(op: ReviewOperation): readonly string[] | null {
  const { itemId, sourcePath, destinationPath, intendedDigest } = op;
  switch (op.kind) {
    case 'create':
      return itemId === null &&
        sourcePath === null &&
        destinationPath !== null &&
        intendedDigest !== null
        ? [`1:${destinationPath}`]
        : null;
    case 'update':
      return itemId !== null &&
        sourcePath === null &&
        destinationPath !== null &&
        intendedDigest !== null
        ? [`0:${itemId}`]
        : null;
    case 'rename':
      return itemId !== null &&
        sourcePath !== null &&
        destinationPath !== null &&
        sourcePath !== destinationPath &&
        intendedDigest === null
        ? [`0:${itemId}`, `1:${destinationPath}`]
        : null;
    case 'delete':
      return itemId !== null &&
        sourcePath !== null &&
        destinationPath === null &&
        intendedDigest === null
        ? [`0:${itemId}`]
        : null;
  }
}

function localShapeValid(op: ReviewOperation): boolean {
  if (op.derived && (op.kind !== 'update' || op.lane !== 'document')) return false;
  if (op.outsideBinding) return op.derived && op.local === null;
  const local = op.local;
  if (local === null) return false;
  if (op.conflictId !== null) {
    if (op.kind === 'create') return true;
    if (local.path !== (op.destinationPath ?? op.sourcePath)) return false;
    return op.kind !== 'delete' || local.presence.kind === 'absent';
  }
  if (local.path !== (op.destinationPath ?? op.sourcePath)) return false;
  return (op.kind === 'delete') === (local.presence.kind === 'absent');
}

function requireOperationShape(op: ReviewOperation): void {
  const expected = expectedGuardKeys(op);
  const actual = op.expectedCloud.map(guardKey);
  const guardsValid =
    expected !== null &&
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index]);
  if (
    !guardsValid ||
    op.dependsOn.includes(op.operationId) ||
    !localShapeValid(op) ||
    !cloudPathValid(op)
  ) {
    throw new ReviewModelError('invalid-operation', op.operationId);
  }
}

function normalizeChoice(value: unknown): StagedConflictChoice {
  const raw = record(value, 'stagedChoice');
  const conflictId = text(raw.conflictId, 'stagedChoice.conflictId');
  const field = (name: string) => `staged choice ${conflictId}.${name}`;
  const choice: StagedConflictChoice = Object.freeze({
    conflictId,
    path: text(raw.path, field('path')),
    local: normalizePresence(raw.local, field('local')),
    cloud: normalizeGuard(raw.cloud, field('cloud')),
    strategy: oneOf(raw.strategy, CONFLICT_STRATEGIES, field('strategy')),
    manualDigest: optionalText(raw.manualDigest, field('manualDigest')),
  });
  if ((choice.strategy === 'content') !== (choice.manualDigest !== null)) {
    throw new ReviewModelError('invalid-choice', conflictId);
  }
  return choice;
}

function normalizeEffect(value: unknown): LocalEffect {
  const raw = record(value, 'localEffect');
  const effectId = text(raw.effectId, 'localEffect.effectId');
  const field = (name: string) => `local effect ${effectId}.${name}`;
  const effect: LocalEffect = Object.freeze({
    effectId,
    kind: oneOf(raw.kind, LOCAL_EFFECT_KINDS, field('kind')),
    conflictId: optionalText(raw.conflictId, field('conflictId')),
    path: text(raw.path, field('path')),
    fromPath: optionalText(raw.fromPath, field('fromPath')),
    expectedLocal: normalizePresence(raw.expectedLocal, field('expectedLocal')),
    landDigest: optionalText(raw.landDigest, field('landDigest')),
    cloudSource:
      raw.cloudSource === null ? null : normalizeGuard(raw.cloudSource, field('cloudSource')),
    dependsOn: sortedIds(raw.dependsOn, field('dependsOn')),
  });
  const present = effect.expectedLocal.kind === 'present';
  const valid =
    effect.kind === 'restore'
      ? !present && effect.landDigest !== null && effect.fromPath === null
      : effect.kind === 'replace'
        ? present && effect.landDigest !== null && effect.fromPath === null
        : effect.kind === 'rename'
          ? present &&
            effect.landDigest === null &&
            effect.fromPath !== null &&
            effect.fromPath !== effect.path
          : present && effect.landDigest === null && effect.fromPath === null;
  if (!valid) throw new ReviewModelError('invalid-effect', effectId);
  return effect;
}

function requireUnique<T>(items: readonly T[], idOf: (item: T) => string): Map<string, T> {
  const byId = new Map<string, T>();
  for (const item of items) {
    const id = idOf(item);
    if (byId.has(id)) throw new ReviewModelError('duplicate-id', id);
    byId.set(id, item);
  }
  return byId;
}

const KIND_RANK: Record<ReviewOperationKind, number> = {
  delete: 0,
  rename: 1,
  update: 2,
  create: 3,
};

function compareOperations(a: ReviewOperation, b: ReviewOperation): number {
  return (
    compareText(a.destinationPath ?? a.sourcePath ?? '', b.destinationPath ?? b.sourcePath ?? '') ||
    KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
    compareText(a.operationId, b.operationId)
  );
}

function orderOperations(byId: ReadonlyMap<string, ReviewOperation>): ReviewOperation[] {
  const state = new Map<string, 'visiting' | 'done'>();
  const ordered: ReviewOperation[] = [];
  for (const root of [...byId.values()].sort(compareOperations)) {
    if (state.has(root.operationId)) continue;
    state.set(root.operationId, 'visiting');
    const stack: { op: ReviewOperation; next: number }[] = [{ op: root, next: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame === undefined) break;
      const depId = frame.op.dependsOn[frame.next];
      if (depId === undefined) {
        state.set(frame.op.operationId, 'done');
        ordered.push(frame.op);
        stack.pop();
        continue;
      }
      frame.next += 1;
      const dep = byId.get(depId);
      if (dep === undefined) throw new ReviewModelError('unknown-dependency', depId);
      const seen = state.get(depId);
      if (seen === 'done') continue;
      if (seen === 'visiting') throw new ReviewModelError('dependency-cycle', depId);
      state.set(depId, 'visiting');
      stack.push({ op: dep, next: 0 });
    }
  }
  return ordered;
}

interface EntityTally {
  readonly lane: ContentLane;
  readonly ops: ReviewOperation[];
}

function entityClass(ops: readonly ReviewOperation[]): keyof ClassCounts {
  if (ops.some((op) => op.kind === 'delete')) return 'deletions';
  if (ops.some((op) => op.kind === 'rename')) return 'renames';
  if (ops.some((op) => op.kind === 'create')) return 'additions';
  return 'edits';
}

function entityShapeValid(ops: readonly ReviewOperation[]): boolean {
  const [first, second, ...rest] = ops;
  if (first === undefined || rest.length > 0) return false;
  if (ops.some((op) => op.lane !== first.lane || op.itemId !== first.itemId)) return false;
  if (second === undefined) return true;
  const rename = ops.find((op) => op.kind === 'rename');
  const update = ops.find((op) => op.kind === 'update');
  if (rename === undefined || update === undefined) return false;
  return (
    update.dependsOn.includes(rename.operationId) &&
    update.destinationPath === rename.destinationPath
  );
}

function emptyClassCounts(): {
  additions: number;
  edits: number;
  renames: number;
  deletions: number;
} {
  return { additions: 0, edits: 0, renames: 0, deletions: 0 };
}

function tallyCounts(
  operations: readonly ReviewOperation[],
  stagedChoices: readonly StagedConflictChoice[],
  localEffects: readonly LocalEffect[],
): { readonly counts: ReviewCounts; readonly edited: number } {
  const entities = new Map<string, EntityTally>();
  const itemOwners = new Map<string, string>();
  for (const op of operations) {
    const tally = entities.get(op.entity);
    if (tally === undefined) entities.set(op.entity, { lane: op.lane, ops: [op] });
    else tally.ops.push(op);
    if (op.itemId !== null) {
      const owner = itemOwners.get(op.itemId);
      if (owner !== undefined && owner !== op.entity) {
        throw new ReviewModelError('entity-conflict', op.entity);
      }
      itemOwners.set(op.itemId, op.entity);
    }
  }
  const byClass = emptyClassCounts();
  const byLane = { document: emptyClassCounts(), asset: emptyClassCounts() };
  let relatedEdits = 0;
  let edited = 0;
  let outsideBinding = 0;
  for (const [entity, tally] of entities) {
    if (!entityShapeValid(tally.ops)) throw new ReviewModelError('entity-conflict', entity);
    const key = entityClass(tally.ops);
    byClass[key] += 1;
    byLane[tally.lane][key] += 1;
    if (tally.ops.every((op) => op.derived)) relatedEdits += 1;
    else if (key === 'edits') edited += 1;
    if (tally.ops.some((op) => op.outsideBinding)) outsideBinding += 1;
  }
  const effectCounts = { restores: 0, replacements: 0, renames: 0, deletions: 0 };
  const effectKey = {
    restore: 'restores',
    replace: 'replacements',
    rename: 'renames',
    delete: 'deletions',
  } as const satisfies Record<LocalEffectKind, keyof LocalEffectCounts>;
  for (const effect of localEffects) effectCounts[effectKey[effect.kind]] += 1;
  const counts = Object.freeze({
    affected: entities.size,
    deleted: byClass.deletions,
    byClass: Object.freeze(byClass),
    byLane: Object.freeze({
      document: Object.freeze(byLane.document),
      asset: Object.freeze(byLane.asset),
    }),
    relatedEdits,
    outsideBinding,
    operations: operations.length,
    stagedChoices: stagedChoices.length,
    localEffects: Object.freeze(effectCounts),
  });
  return { counts, edited };
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new ReviewModelError('invalid-field', 'non-finite number');
      return JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
      const raw = record(value, 'object');
      const keys = Object.keys(raw).sort(compareText);
      return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(raw[key])}`).join(',')}}`;
    }
    default:
      throw new ReviewModelError('invalid-field', `unsupported ${typeof value}`);
  }
}

type HashedReview = Omit<ReviewSnapshot, 'revision' | 'createdAtMs'>;

type HashedContent = Omit<HashedReview, 'dependencyGaps'> & {
  readonly dependencyGaps?: readonly DependencyGap[];
};

function hashedPart(snapshot: HashedReview): HashedContent {
  return {
    format: snapshot.format,
    reviewId: snapshot.reviewId,
    sequence: snapshot.sequence,
    bindingId: snapshot.bindingId,
    safetyGeneration: snapshot.safetyGeneration,
    coveragePolicyRevision: snapshot.coveragePolicyRevision,
    rootIdentity: snapshot.rootIdentity,
    detectorVersion: snapshot.detectorVersion,
    classification: snapshot.classification,
    counts: snapshot.counts,
    operations: snapshot.operations,
    stagedChoices: snapshot.stagedChoices,
    localEffects: snapshot.localEffects,
    ...(snapshot.dependencyGaps.length > 0 ? { dependencyGaps: snapshot.dependencyGaps } : {}),
  };
}

export function canonicalReviewContent(snapshot: ReviewSnapshot): string {
  return canonicalJson(hashedPart(snapshot));
}

function revisionOf(content: HashedReview): string {
  return createHash('sha256')
    .update(canonicalJson(hashedPart(content)), 'utf8')
    .digest('hex');
}

export function buildReviewSnapshot(input: ReviewSnapshotInput): ReviewSnapshot {
  return buildFromUnknown(input);
}

function buildFromUnknown(input: unknown): ReviewSnapshot {
  const raw = record(input, 'input');
  const operations = list(raw.operations, 'operations').map(normalizeOperation);
  const stagedChoices = list(raw.stagedChoices, 'stagedChoices').map(normalizeChoice);
  const localEffects = list(raw.localEffects, 'localEffects').map(normalizeEffect);
  const dependencyGaps =
    raw.dependencyGaps === undefined
      ? []
      : list(raw.dependencyGaps, 'dependencyGaps').map(normalizeGap);
  const operationsById = requireUnique(operations, (op) => op.operationId);
  const choicesById = requireUnique(stagedChoices, (choice) => choice.conflictId);
  requireUnique(localEffects, (effect) => effect.effectId);
  for (const ref of [...operations, ...localEffects]) {
    if (ref.conflictId !== null && !choicesById.has(ref.conflictId)) {
      throw new ReviewModelError('unknown-conflict', ref.conflictId);
    }
  }
  for (const effect of localEffects) {
    for (const depId of effect.dependsOn) {
      if (!operationsById.has(depId)) throw new ReviewModelError('unknown-dependency', depId);
    }
  }
  for (const gap of dependencyGaps) {
    if (operationsById.get(gap.operationId)?.kind !== 'rename')
      throw new ReviewModelError('invalid-gap', gap.operationId);
  }
  const orderedOperations = Object.freeze(orderOperations(operationsById));
  const orderedChoices = Object.freeze(
    [...stagedChoices].sort((a, b) => compareText(a.conflictId, b.conflictId)),
  );
  const orderedEffects = Object.freeze(
    [...localEffects].sort(
      (a, b) => compareText(a.path, b.path) || compareText(a.effectId, b.effectId),
    ),
  );
  const { counts, edited } = tallyCounts(orderedOperations, orderedChoices, orderedEffects);
  const bulk = classifyBulk({ deleted: counts.deleted, edited });
  const content: HashedReview = {
    format: REVIEW_FORMAT,
    reviewId: text(raw.reviewId, 'reviewId'),
    sequence: count(raw.sequence, 'sequence'),
    bindingId: text(raw.bindingId, 'bindingId'),
    safetyGeneration: count(raw.safetyGeneration, 'safetyGeneration'),
    coveragePolicyRevision: text(raw.coveragePolicyRevision, 'coveragePolicyRevision'),
    rootIdentity: text(raw.rootIdentity, 'rootIdentity'),
    detectorVersion: DETECTOR_POLICY_VERSION,
    classification: Object.freeze({
      reviewRequired: bulk.reviewRequired,
      edited,
    }),
    counts,
    operations: orderedOperations,
    stagedChoices: orderedChoices,
    localEffects: orderedEffects,
    dependencyGaps: Object.freeze(
      [...dependencyGaps].sort(
        (a, b) => compareText(a.operationId, b.operationId) || compareText(a.reason, b.reason),
      ),
    ),
  };
  return Object.freeze({
    ...content,
    revision: revisionOf(content),
    createdAtMs: count(raw.createdAtMs, 'createdAtMs'),
  });
}

export function restoreReviewSnapshot(value: unknown): ReviewSnapshot | null {
  if (!isRecord(value) || value.format !== REVIEW_FORMAT || typeof value.revision !== 'string') {
    return null;
  }
  if (value.detectorVersion !== DETECTOR_POLICY_VERSION) return null;
  let rebuilt: ReviewSnapshot;
  try {
    rebuilt = buildFromUnknown({
      reviewId: value.reviewId,
      sequence: value.sequence,
      bindingId: value.bindingId,
      safetyGeneration: value.safetyGeneration,
      coveragePolicyRevision: value.coveragePolicyRevision,
      rootIdentity: value.rootIdentity,
      operations: value.operations,
      stagedChoices: value.stagedChoices,
      localEffects: value.localEffects,
      dependencyGaps: value.dependencyGaps,
      createdAtMs: value.createdAtMs,
    });
  } catch (error) {
    if (error instanceof ReviewModelError) return null;
    throw error;
  }
  return rebuilt.revision === value.revision ? rebuilt : null;
}

export function verifyReviewSnapshot(snapshot: ReviewSnapshot): boolean {
  return restoreReviewSnapshot(snapshot) !== null;
}

export function isZeroChangeReview(snapshot: ReviewSnapshot): boolean {
  return snapshot.operations.length === 0 && snapshot.localEffects.length === 0;
}

export type CloudItemPresence =
  | { readonly kind: 'present'; readonly version: string }
  | { readonly kind: 'absent' };

type ReviewCandidate = Pick<
  ReviewOperation,
  | 'kind'
  | 'lane'
  | 'itemId'
  | 'sourcePath'
  | 'destinationPath'
  | 'local'
  | 'intendedDigest'
  | 'derived'
  | 'outsideBinding'
  | 'cloudPath'
>;

export interface FreshReviewObservation {
  readonly bindingId: string;
  readonly safetyGeneration: number;
  readonly coveragePolicyRevision: string;
  readonly rootIdentity: string | null;
  readonly detectorVersion: number;
  readonly local: ReadonlyMap<string, LocalPresence>;
  readonly cloudItems: ReadonlyMap<string, CloudItemPresence>;
  readonly cloudPaths: ReadonlyMap<string, string | null>;
  readonly cloudPathVersions?: ReadonlyMap<string, string>;
  readonly candidates: readonly ReviewCandidate[];
  readonly stagedChoices: readonly StagedConflictChoice[];
}

export type ReviewStaleCode = CloudFolderReviewStaleCode;

interface ReviewStaleReason {
  readonly code: ReviewStaleCode;
  readonly subject: string | null;
}

export type ReviewValidity =
  | { readonly kind: 'valid' }
  | { readonly kind: 'stale'; readonly reasons: readonly ReviewStaleReason[] };

function presenceProjection(presence: LocalPresence): LocalPresence {
  return presence.kind === 'present'
    ? { kind: 'present', digest: presence.digest }
    : { kind: 'absent' };
}

function guardProjection(guard: CloudGuard): CloudGuard {
  if (guard.kind === 'version')
    return { kind: 'version', itemId: guard.itemId, version: guard.version };
  return guard.version === undefined
    ? { kind: 'absent', path: guard.path }
    : { kind: 'absent', path: guard.path, version: guard.version };
}

function candidateKey(candidate: ReviewCandidate): string {
  return canonicalJson({
    kind: candidate.kind,
    lane: candidate.lane,
    itemId: candidate.itemId,
    sourcePath: candidate.sourcePath,
    destinationPath: candidate.destinationPath,
    local:
      candidate.local === null
        ? null
        : { path: candidate.local.path, presence: presenceProjection(candidate.local.presence) },
    intendedDigest: candidate.intendedDigest,
    derived: candidate.derived,
    outsideBinding: candidate.outsideBinding,
    cloudPath: candidate.cloudPath ?? null,
  });
}

function choiceKey(choice: StagedConflictChoice): string {
  return canonicalJson({
    conflictId: choice.conflictId,
    path: choice.path,
    local: presenceProjection(choice.local),
    cloud: guardProjection(choice.cloud),
    strategy: choice.strategy,
    manualDigest: choice.manualDigest,
  });
}

function samePresence(a: LocalPresence, b: LocalPresence): boolean {
  return a.kind === 'absent' ? b.kind === 'absent' : b.kind === 'present' && a.digest === b.digest;
}

class StaleCollector {
  readonly #reasons: ReviewStaleReason[] = [];
  readonly #seen = new Set<string>();
  readonly #keeps: (code: ReviewStaleCode) => boolean;

  constructor(keeps: (code: ReviewStaleCode) => boolean) {
    this.#keeps = keeps;
  }

  add(code: ReviewStaleCode, subject: string | null): void {
    if (!this.#keeps(code)) return;
    const key = `${code}\u0000${subject ?? ''}`;
    if (this.#seen.has(key)) return;
    this.#seen.add(key);
    this.#reasons.push(Object.freeze({ code, subject }));
  }

  verdict(): ReviewValidity {
    return this.#reasons.length === 0
      ? Object.freeze({ kind: 'valid' })
      : Object.freeze({ kind: 'stale', reasons: Object.freeze([...this.#reasons]) });
  }
}

function checkLocal(
  stale: StaleCollector,
  observation: FreshReviewObservation,
  path: string,
  expected: LocalPresence,
): void {
  const seen = observation.local.get(path);
  if (seen === undefined) stale.add('local-unobserved', path);
  else if (!samePresence(seen, expected)) stale.add('local-changed', path);
}

function checkGuard(
  stale: StaleCollector,
  observation: FreshReviewObservation,
  guard: CloudGuard,
  vacatingItemId: string | null = null,
): void {
  if (guard.kind === 'absent') {
    const occupant = observation.cloudPaths.get(guard.path);
    if (occupant === undefined) stale.add('cloud-unobserved', guard.path);
    else if (occupant !== null && occupant !== vacatingItemId)
      stale.add('cloud-path-occupied', guard.path);
    else if (
      guard.version !== undefined &&
      observation.cloudPathVersions !== undefined &&
      observation.cloudPathVersions.get(guard.path) !== guard.version
    )
      stale.add('cloud-path-occupied', guard.path);
    return;
  }
  const item = observation.cloudItems.get(guard.itemId);
  if (item === undefined) stale.add('cloud-unobserved', guard.itemId);
  else if (item.kind === 'absent') stale.add('cloud-item-missing', guard.itemId);
  else if (item.version !== guard.version) stale.add('cloud-version-changed', guard.itemId);
}

function compareCandidates(
  stale: StaleCollector,
  snapshot: ReviewSnapshot,
  observation: FreshReviewObservation,
): void {
  const reviewed = new Map(snapshot.operations.map((op) => [candidateKey(op), op]));
  const fresh = new Map(
    observation.candidates.map((candidate) => [candidateKey(candidate), candidate]),
  );
  for (const [key, candidate] of fresh) {
    if (!reviewed.has(key)) {
      stale.add('new-candidate', candidate.destinationPath ?? candidate.sourcePath);
    }
  }
  for (const [key, op] of reviewed) {
    if (!fresh.has(key)) stale.add('candidate-removed', op.destinationPath ?? op.sourcePath);
  }
}

function compareChoices(
  stale: StaleCollector,
  snapshot: ReviewSnapshot,
  observation: FreshReviewObservation,
): void {
  const reviewed = new Map(snapshot.stagedChoices.map((choice) => [choice.conflictId, choice]));
  const fresh = new Map<string, StagedConflictChoice>();
  for (const choice of observation.stagedChoices) fresh.set(choice.conflictId, choice);
  for (const [conflictId, choice] of fresh) {
    const prior = reviewed.get(conflictId);
    if (prior === undefined || choiceKey(prior) !== choiceKey(choice)) {
      stale.add('staged-choice-changed', conflictId);
    }
  }
  for (const conflictId of reviewed.keys()) {
    if (!fresh.has(conflictId)) stale.add('staged-choice-changed', conflictId);
  }
}

export type ReviewCheckScope = 'cloud-and-folder' | 'folder';

export function classifyReviewInvalidation(
  snapshot: ReviewSnapshot,
  observation: FreshReviewObservation,
  scope: ReviewCheckScope = 'cloud-and-folder',
): ReviewValidity {
  const stale = new StaleCollector(
    scope === 'folder' ? cloudFolderReviewStaleBlocksReject : () => true,
  );
  if (observation.bindingId !== snapshot.bindingId) stale.add('binding-changed', null);
  if (observation.safetyGeneration !== snapshot.safetyGeneration) {
    stale.add('generation-changed', null);
  }
  if (observation.coveragePolicyRevision !== snapshot.coveragePolicyRevision) {
    stale.add('coverage-changed', null);
  }
  if (observation.detectorVersion !== snapshot.detectorVersion) stale.add('detector-changed', null);
  if (observation.rootIdentity === null) stale.add('root-unavailable', null);
  else if (!sameEncodedFsIdentity(observation.rootIdentity, snapshot.rootIdentity))
    stale.add('root-changed', null);
  const renames = new Map(
    snapshot.operations
      .filter((op) => op.kind === 'rename' && op.conflictId === null)
      .map((op) => [op.operationId, op]),
  );
  for (const op of snapshot.operations) {
    if (op.local !== null) checkLocal(stale, observation, op.local.path, op.local.presence);
    const precedingRenames = op.dependsOn.flatMap((id) => renames.get(id) ?? []);
    for (const guard of op.expectedCloud)
      checkGuard(
        stale,
        observation,
        guard,
        guard.kind === 'absent'
          ? (precedingRenames.find((rename) => rename.sourcePath === guard.path)?.itemId ?? null)
          : null,
      );
  }
  for (const choice of snapshot.stagedChoices) {
    checkLocal(stale, observation, choice.path, choice.local);
    checkGuard(stale, observation, choice.cloud);
  }
  for (const effect of snapshot.localEffects) {
    checkLocal(stale, observation, effect.fromPath ?? effect.path, effect.expectedLocal);
    if (effect.kind === 'rename') checkLocal(stale, observation, effect.path, { kind: 'absent' });
    if (effect.cloudSource !== null) checkGuard(stale, observation, effect.cloudSource);
  }
  compareCandidates(stale, snapshot, observation);
  compareChoices(stale, snapshot, observation);
  return stale.verdict();
}

interface ReviewTotals {
  readonly operations: number;
  readonly stagedChoices: number;
  readonly localEffects: number;
}

interface ReviewHeader {
  readonly format: typeof REVIEW_FORMAT;
  readonly reviewId: string;
  readonly revision: string;
  readonly sequence: number;
  readonly bindingId: string;
  readonly safetyGeneration: number;
  readonly coveragePolicyRevision: string;
  readonly rootIdentity: string;
  readonly detectorVersion: number;
  readonly classification: ReviewClassification;
  readonly counts: ReviewCounts;
  readonly createdAtMs: number;
  readonly totals: ReviewTotals;
  readonly dependencyGaps?: readonly DependencyGap[];
}

export type ReviewPageEntry =
  | { readonly kind: 'operation'; readonly value: ReviewOperation }
  | { readonly kind: 'staged-choice'; readonly value: StagedConflictChoice }
  | { readonly kind: 'local-effect'; readonly value: LocalEffect };

export interface ReviewPage {
  readonly format: typeof REVIEW_PAGE_FORMAT;
  readonly revision: string;
  readonly header: ReviewHeader;
  readonly start: number;
  readonly entries: readonly ReviewPageEntry[];
  readonly next: string | null;
  readonly complete: boolean;
}

export interface ReviewPageRequest {
  readonly cursor?: string | null;
  readonly maxBytes: number;
}

export type ReviewPageResult =
  | { readonly kind: 'page'; readonly page: ReviewPage }
  | { readonly kind: 'stale-cursor'; readonly revision: string }
  | { readonly kind: 'invalid-cursor' };

const CURSOR_PATTERN = /^([0-9a-f]{64}):(0|[1-9][0-9]{0,15})$/;

function cursorFor(revision: string, index: number): string {
  return `${revision}:${index}`;
}

function headerOf(snapshot: ReviewSnapshot): ReviewHeader {
  return Object.freeze({
    format: snapshot.format,
    reviewId: snapshot.reviewId,
    revision: snapshot.revision,
    sequence: snapshot.sequence,
    bindingId: snapshot.bindingId,
    safetyGeneration: snapshot.safetyGeneration,
    coveragePolicyRevision: snapshot.coveragePolicyRevision,
    rootIdentity: snapshot.rootIdentity,
    detectorVersion: snapshot.detectorVersion,
    classification: snapshot.classification,
    counts: snapshot.counts,
    createdAtMs: snapshot.createdAtMs,
    totals: Object.freeze({
      operations: snapshot.operations.length,
      stagedChoices: snapshot.stagedChoices.length,
      localEffects: snapshot.localEffects.length,
    }),
    ...(snapshot.dependencyGaps.length > 0 ? { dependencyGaps: snapshot.dependencyGaps } : {}),
  });
}

function entryAt(snapshot: ReviewSnapshot, index: number): ReviewPageEntry {
  const { operations, stagedChoices, localEffects } = snapshot;
  const operation = operations[index];
  if (operation !== undefined) return { kind: 'operation', value: operation };
  const choice = stagedChoices[index - operations.length];
  if (choice !== undefined) return { kind: 'staged-choice', value: choice };
  const effect = localEffects[index - operations.length - stagedChoices.length];
  if (effect !== undefined) return { kind: 'local-effect', value: effect };
  throw new RangeError(`review entry ${index} is out of range`);
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export function pageReview(snapshot: ReviewSnapshot, request: ReviewPageRequest): ReviewPageResult {
  if (!Number.isSafeInteger(request.maxBytes) || request.maxBytes <= 0) {
    throw new RangeError('maxBytes must be a positive integer');
  }
  const total =
    snapshot.operations.length + snapshot.stagedChoices.length + snapshot.localEffects.length;
  let start = 0;
  if (request.cursor !== undefined && request.cursor !== null) {
    const match = CURSOR_PATTERN.exec(request.cursor);
    if (match === null) return Object.freeze({ kind: 'invalid-cursor' });
    const [, revision, index] = match;
    if (revision !== snapshot.revision) {
      return Object.freeze({ kind: 'stale-cursor', revision: snapshot.revision });
    }
    start = Number(index);
    if (start > total || (start === total && total > 0)) {
      return Object.freeze({ kind: 'invalid-cursor' });
    }
  }
  const header = headerOf(snapshot);
  const envelope = byteLength({
    format: REVIEW_PAGE_FORMAT,
    revision: snapshot.revision,
    header,
    start,
    entries: [],
    next: cursorFor(snapshot.revision, total),
    complete: false,
  });
  let used = envelope;
  const entries: ReviewPageEntry[] = [];
  for (let index = start; index < total; index += 1) {
    const entry = entryAt(snapshot, index);
    const cost = byteLength(entry) + (entries.length > 0 ? 1 : 0);
    if (used + cost > request.maxBytes) break;
    used += cost;
    entries.push(entry);
  }
  if (entries.length === 0 && start < total) {
    throw new RangeError(`maxBytes ${request.maxBytes} cannot hold review entry ${start}`);
  }
  if (used > request.maxBytes) {
    throw new RangeError(`maxBytes ${request.maxBytes} cannot hold the review page header`);
  }
  const end = start + entries.length;
  const complete = end === total;
  return Object.freeze({
    kind: 'page',
    page: Object.freeze({
      format: REVIEW_PAGE_FORMAT,
      revision: snapshot.revision,
      header,
      start,
      entries: Object.freeze(entries.map((entry) => Object.freeze(entry))),
      next: complete ? null : cursorFor(snapshot.revision, end),
      complete,
    }),
  });
}

type ReviewAssemblyProblem =
  | 'malformed'
  | 'mixed-revision'
  | 'overlap'
  | 'misplaced-completion'
  | 'count-mismatch'
  | 'revision-mismatch';

export type ReviewAssembly =
  | { readonly kind: 'complete'; readonly snapshot: ReviewSnapshot }
  | { readonly kind: 'incomplete'; readonly next: string | null }
  | { readonly kind: 'inconsistent'; readonly problem: ReviewAssemblyProblem };

function inconsistent(problem: ReviewAssemblyProblem): ReviewAssembly {
  return Object.freeze({ kind: 'inconsistent', problem });
}

function pageShapeValid(page: unknown): page is ReviewPage {
  if (!isRecord(page) || !isRecord(page.header) || !isRecord(page.header.totals)) return false;
  const { totals } = page.header;
  return (
    typeof page.revision === 'string' &&
    typeof page.start === 'number' &&
    Number.isSafeInteger(page.start) &&
    page.start >= 0 &&
    Array.isArray(page.entries) &&
    page.entries.every(isRecord) &&
    typeof page.complete === 'boolean' &&
    (page.next === null || typeof page.next === 'string') &&
    [totals.operations, totals.stagedChoices, totals.localEffects].every(
      (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
    )
  );
}

export function assembleReviewPages(pages: readonly ReviewPage[]): ReviewAssembly {
  if (!pages.every(pageShapeValid)) return inconsistent('malformed');
  const [first] = pages;
  if (first === undefined) return Object.freeze({ kind: 'incomplete', next: null });
  const revision = first.revision;
  const headerKey = canonicalJson(first.header);
  for (const page of pages) {
    if (page.format !== REVIEW_PAGE_FORMAT || page.revision !== revision) {
      return inconsistent('mixed-revision');
    }
    if (page.header.revision !== revision || canonicalJson(page.header) !== headerKey) {
      return inconsistent('mixed-revision');
    }
  }
  const { totals } = first.header;
  const total = totals.operations + totals.stagedChoices + totals.localEffects;
  const ordered = [...pages].sort((a, b) => a.start - b.start);
  const entries: ReviewPageEntry[] = [];
  for (const [position, page] of ordered.entries()) {
    if (page.start < entries.length) return inconsistent('overlap');
    if (page.start > entries.length) {
      return Object.freeze({ kind: 'incomplete', next: cursorFor(revision, entries.length) });
    }
    entries.push(...page.entries);
    const last = position === ordered.length - 1;
    if (page.complete) {
      if (!last) return inconsistent('misplaced-completion');
      if (page.next !== null || entries.length !== total) return inconsistent('count-mismatch');
    } else if (page.next !== cursorFor(revision, entries.length) || entries.length >= total) {
      return inconsistent('count-mismatch');
    }
  }
  const tail = ordered[ordered.length - 1];
  if (tail === undefined || !tail.complete) {
    return Object.freeze({ kind: 'incomplete', next: cursorFor(revision, entries.length) });
  }
  const operations: unknown[] = [];
  const stagedChoices: unknown[] = [];
  const localEffects: unknown[] = [];
  for (const entry of entries) {
    if (entry.kind === 'operation') operations.push(entry.value);
    else if (entry.kind === 'staged-choice') stagedChoices.push(entry.value);
    else localEffects.push(entry.value);
  }
  if (
    operations.length !== totals.operations ||
    stagedChoices.length !== totals.stagedChoices ||
    localEffects.length !== totals.localEffects
  ) {
    return inconsistent('count-mismatch');
  }
  const snapshot = restoreReviewSnapshot({
    ...first.header,
    operations,
    stagedChoices,
    localEffects,
  });
  if (snapshot === null) return inconsistent('revision-mismatch');
  return Object.freeze({ kind: 'complete', snapshot });
}
