import { pathFold, type StatHints } from './asset-model.ts';
import type { FileId } from './file-id.ts';
import { birthsAgree, bornTogether } from './fs-identity.ts';
import type { ContentLane, OutboundPlan, PlanOperation } from './outbound-plan.ts';
import type {
  CloudGuard,
  CloudItemPresence,
  LocalPresence,
  ReviewOperation,
} from './review-snapshot.ts';

export interface BaselineEntity {
  readonly lane: ContentLane;
  readonly key: string;
  readonly itemId: string;
  readonly relPath: string;
  readonly digest: string;
  readonly inode: FileId | null;
  readonly fileBirth?: string | null;
  readonly hints?: StatHints | null;
}

export type LocalEntry =
  | {
      readonly kind: 'present';
      readonly lane: ContentLane;
      readonly relPath: string;
      readonly digest: string;
      readonly inode: FileId | null;
      readonly fileBirth?: string | null;
    }
  | { readonly kind: 'absent'; readonly lane: ContentLane; readonly relPath: string };

export interface CloudSnapshotSource {
  item(itemId: string): CloudItemPresence | undefined;
  occupant(relPath: string): string | null | undefined;
}

export interface SettledPlanInput {
  readonly baseline: readonly BaselineEntity[];
  readonly local: readonly LocalEntry[];
  readonly cloud: CloudSnapshotSource;
  readonly excluded?: readonly string[];
}

export interface SettledPlan {
  readonly plan: OutboundPlan;
  readonly operations: readonly ReviewOperation[];
  readonly local: ReadonlyMap<string, LocalPresence>;
  readonly needsServerDependencies: boolean;
}

const MISSING_VERSION_PREFIX = 'unobserved:';

export function documentItemId(documentPath: string): string {
  return `doc:${documentPath}`;
}

export function assetItemId(assetId: string): string {
  return `asset:${assetId}`;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function presenceOf(entry: LocalEntry): LocalPresence {
  return entry.kind === 'present' ? { kind: 'present', digest: entry.digest } : { kind: 'absent' };
}

function expectedVersion(cloud: CloudSnapshotSource, entity: BaselineEntity): CloudGuard {
  const seen = cloud.item(entity.itemId);
  const version =
    seen?.kind === 'present' ? seen.version : `${MISSING_VERSION_PREFIX}${entity.digest}`;
  return { kind: 'version', itemId: entity.itemId, version };
}

interface PlanBuilder {
  readonly plan: PlanOperation[];
  readonly operations: ReviewOperation[];
  nextId(): string;
}

function addUpdate(
  builder: PlanBuilder,
  cloud: CloudSnapshotSource,
  entity: BaselineEntity,
  entry: Extract<LocalEntry, { kind: 'present' }>,
  dependsOn: readonly string[],
): void {
  builder.plan.push({
    kind: 'update',
    entity: entity.key,
    lane: entity.lane,
    path: entry.relPath,
    fromDigest: entity.digest,
    toDigest: entry.digest,
  });
  builder.operations.push({
    operationId: builder.nextId(),
    entity: entity.key,
    kind: 'update',
    lane: entity.lane,
    itemId: entity.itemId,
    sourcePath: null,
    destinationPath: entry.relPath,
    local: { path: entry.relPath, presence: presenceOf(entry) },
    intendedDigest: entry.digest,
    expectedCloud: [expectedVersion(cloud, entity)],
    dependsOn,
    derived: false,
    outsideBinding: false,
    conflictId: null,
  });
}

function addRename(
  builder: PlanBuilder,
  cloud: CloudSnapshotSource,
  entity: BaselineEntity,
  entry: Extract<LocalEntry, { kind: 'present' }>,
): string {
  builder.plan.push({
    kind: 'rename',
    entity: entity.key,
    lane: entity.lane,
    fromPath: entity.relPath,
    toPath: entry.relPath,
    fromDigest: entity.digest,
    toDigest: entity.digest,
  });
  const renameId = builder.nextId();
  builder.operations.push({
    operationId: renameId,
    entity: entity.key,
    kind: 'rename',
    lane: entity.lane,
    itemId: entity.itemId,
    sourcePath: entity.relPath,
    destinationPath: entry.relPath,
    local: { path: entry.relPath, presence: presenceOf(entry) },
    intendedDigest: null,
    expectedCloud: [expectedVersion(cloud, entity), { kind: 'absent', path: entry.relPath }],
    dependsOn: [],
    derived: false,
    outsideBinding: false,
    conflictId: null,
  });
  if (entry.digest !== entity.digest) addUpdate(builder, cloud, entity, entry, [renameId]);
  return renameId;
}

function addDelete(builder: PlanBuilder, cloud: CloudSnapshotSource, entity: BaselineEntity): void {
  builder.plan.push({
    kind: 'delete',
    entity: entity.key,
    lane: entity.lane,
    path: entity.relPath,
    fromDigest: entity.digest,
  });
  builder.operations.push({
    operationId: builder.nextId(),
    entity: entity.key,
    kind: 'delete',
    lane: entity.lane,
    itemId: entity.itemId,
    sourcePath: entity.relPath,
    destinationPath: null,
    local: { path: entity.relPath, presence: { kind: 'absent' } },
    intendedDigest: null,
    expectedCloud: [expectedVersion(cloud, entity)],
    dependsOn: [],
    derived: false,
    outsideBinding: false,
    conflictId: null,
  });
}

function addCreate(
  builder: PlanBuilder,
  entry: Extract<LocalEntry, { kind: 'present' }>,
  dependsOn: readonly string[],
): void {
  const entity = `${entry.lane}-new:${pathFold(entry.relPath)}`;
  builder.plan.push({
    kind: 'create',
    entity,
    lane: entry.lane,
    path: entry.relPath,
    digest: entry.digest,
  });
  builder.operations.push({
    operationId: builder.nextId(),
    entity,
    kind: 'create',
    lane: entry.lane,
    itemId: null,
    sourcePath: null,
    destinationPath: entry.relPath,
    local: { path: entry.relPath, presence: presenceOf(entry) },
    intendedDigest: entry.digest,
    expectedCloud: [{ kind: 'absent', path: entry.relPath }],
    dependsOn,
    derived: false,
    outsideBinding: false,
    conflictId: null,
  });
}

function laneKey(lane: ContentLane, relPath: string): string {
  return `${lane}\u0000${pathFold(relPath)}`;
}

export function buildSettledPlan(input: SettledPlanInput): SettledPlan {
  const excluded = new Set((input.excluded ?? []).map((relPath) => pathFold(relPath)));
  const observed = new Map<string, LocalEntry>();
  for (const entry of [...input.local].sort((a, b) => compareText(a.relPath, b.relPath))) {
    if (excluded.has(pathFold(entry.relPath))) continue;
    observed.set(laneKey(entry.lane, entry.relPath), entry);
  }
  const baselineAt = new Map<string, BaselineEntity>();
  for (const entity of input.baseline) baselineAt.set(laneKey(entity.lane, entity.relPath), entity);

  let counter = 0;
  const builder: PlanBuilder = {
    plan: [],
    operations: [],
    nextId: () => {
      counter += 1;
      return `op-${counter}`;
    },
  };
  const unmapped = [...observed.entries()].flatMap(([key, entry]) =>
    entry.kind === 'present' && !baselineAt.has(key) ? [entry] : [],
  );
  const claimed = new Set<LocalEntry>();
  const replaced: { entry: Extract<LocalEntry, { kind: 'present' }>; after: string }[] = [];
  const sorted = [...input.baseline].sort(
    (a, b) => compareText(a.relPath, b.relPath) || compareText(a.key, b.key),
  );
  for (const entity of sorted) {
    const entry = observed.get(laneKey(entity.lane, entity.relPath));
    if (entry === undefined) continue;
    const moved =
      entity.inode === null || (entry.kind === 'present' && entry.inode === entity.inode)
        ? undefined
        : unmapped.find(
            (candidate) =>
              candidate.kind === 'present' &&
              !claimed.has(candidate) &&
              candidate.lane === entity.lane &&
              candidate.inode === entity.inode &&
              birthsAgree(candidate.fileBirth, entity.fileBirth) &&
              (candidate.digest === entity.digest ||
                (candidate.lane === 'document' &&
                  bornTogether(candidate.fileBirth, entity.fileBirth))),
          );
    if (moved !== undefined && moved.kind === 'present') {
      claimed.add(moved);
      const renameId = addRename(builder, input.cloud, entity, moved);
      if (entry.kind === 'present') replaced.push({ entry, after: renameId });
      continue;
    }
    if (entry.kind === 'absent') addDelete(builder, input.cloud, entity);
    else if (entry.digest !== entity.digest) addUpdate(builder, input.cloud, entity, entry, []);
  }
  for (const { entry, after } of replaced) addCreate(builder, entry, [after]);
  for (const entry of unmapped)
    if (entry.kind === 'present' && !claimed.has(entry)) addCreate(builder, entry, []);

  const local = new Map<string, LocalPresence>();
  for (const entry of observed.values()) local.set(entry.relPath, presenceOf(entry));
  return {
    plan: builder.plan,
    operations: builder.operations,
    local,
    needsServerDependencies: builder.operations.some((op) => op.kind === 'rename'),
  };
}
