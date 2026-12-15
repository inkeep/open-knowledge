import { normalizeCloudFolderReviewDependencyGapReason } from '@inkeep/openknowledge-core/desktop-bridge';
import { type CloudEtag, etagOf } from '../asset-model.ts';
import type {
  CloudGuard,
  CloudItemPresence,
  DependencyGap,
  LocalPresence,
  ReviewOperation,
} from '../review-snapshot.ts';
import type {
  FolderSyncRenameDependency,
  FolderSyncSnapshotEntry,
  FolderSyncSnapshotSubject,
} from './api.ts';
import type { FolderSyncBindingIdentity } from './identity.ts';
import { ancestorPaths, type ItemRef, SnapshotIndex } from './manifest.ts';
import type { FolderSyncSession } from './session.ts';

type PresentEntry = Extract<FolderSyncSnapshotEntry, { kind: 'document' | 'asset' }>;
type CompleteDependency = Extract<FolderSyncRenameDependency, { kind: 'complete' }>;

const CLOUD_CHANGED_PREFIX = 'cloud-changed:';

export interface ReviewLocalView {
  documentBase(relPath: string): string | null;
  assetBase(relPath: string): CloudEtag | null;
  presence(relPath: string): Promise<LocalPresence | null>;
  documentIdentity(relPath: string): string | null;
  admits(relPath: string): boolean;
}

export interface BoundReviewOperations {
  readonly operations: readonly ReviewOperation[];
  readonly gaps: readonly DependencyGap[];
}

export interface ReviewCloudObservation {
  readonly cloudItems: ReadonlyMap<string, CloudItemPresence>;
  readonly cloudPaths: ReadonlyMap<string, string | null>;
  readonly cloudPathVersions: ReadonlyMap<string, string>;
}

export interface ReviewCloudPort {
  bind(
    operations: readonly ReviewOperation[],
    reserved: ReadonlySet<string>,
  ): Promise<BoundReviewOperations>;
  observe(guards: readonly CloudGuard[]): Promise<ReviewCloudObservation>;
  missingDocuments(pageIds: readonly string[]): Promise<ReadonlySet<string>>;
}

export function serverItemKey(item: ItemRef): string {
  return `${item.kind}:${item.itemId}`;
}

export function parseServerItemKey(key: string): ItemRef | null {
  const colon = key.indexOf(':');
  if (colon <= 0) return null;
  const kind = key.slice(0, colon);
  const itemId = key.slice(colon + 1);
  if (itemId === '') return null;
  return kind === 'document' || kind === 'asset' ? { kind, itemId } : null;
}

export function hexDigest(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

function cloudChangedVersion(version: string): string {
  return `${CLOUD_CHANGED_PREFIX}${version}`;
}

function subjectsFor(itemPaths: Iterable<string>, destinations: Iterable<string>) {
  const seen = new Set<string>();
  const subjects: FolderSyncSnapshotSubject[] = [];
  const add = (path: string): void => {
    if (seen.has(path)) return;
    seen.add(path);
    subjects.push({ kind: 'path', path });
  };
  for (const path of itemPaths) add(path);
  for (const path of destinations) {
    for (const ancestor of ancestorPaths(path)) add(ancestor);
    add(path);
  }
  return subjects;
}

function documentSubject(itemId: string): FolderSyncSnapshotSubject {
  return { kind: 'item', item: { kind: 'document', itemId } };
}

function versionGuard(op: ReviewOperation): Extract<CloudGuard, { kind: 'version' }> | null {
  const guard = op.expectedCloud.find((candidate) => candidate.kind === 'version');
  return guard?.kind === 'version' ? guard : null;
}

interface BoundItem {
  readonly key: string;
  readonly item: ItemRef;
  readonly version: string;
}

export class FolderSyncReviewCloud implements ReviewCloudPort {
  readonly #session: FolderSyncSession;
  readonly #local: ReviewLocalView;

  constructor(session: FolderSyncSession, local: ReviewLocalView) {
    this.#session = session;
    this.#local = local;
  }

  async bind(
    operations: readonly ReviewOperation[],
    reserved: ReadonlySet<string>,
  ): Promise<BoundReviewOperations> {
    const identity = await this.#session.ready();
    const byId = new Map(operations.map((op) => [op.operationId, op]));
    const renameOf = (op: ReviewOperation): ReviewOperation | undefined =>
      op.dependsOn
        .map((id) => byId.get(id))
        .find((dep) => dep?.kind === 'rename' && dep.entity === op.entity);
    const itemPaths = new Set<string>();
    const destinations = new Set<string>();
    for (const op of operations) {
      if (op.kind === 'create' && op.destinationPath !== null) destinations.add(op.destinationPath);
      if (op.kind === 'update' && op.destinationPath !== null && renameOf(op) === undefined)
        itemPaths.add(op.destinationPath);
      if (op.kind === 'delete' && op.sourcePath !== null) itemPaths.add(op.sourcePath);
      if (op.kind === 'rename') {
        if (op.sourcePath !== null) itemPaths.add(op.sourcePath);
        if (op.destinationPath !== null) destinations.add(op.destinationPath);
      }
    }
    const subjects = subjectsFor(itemPaths, destinations);
    const view = new SnapshotIndex(
      subjects.length === 0 ? [] : (await this.#session.api.snapshot(identity, subjects)).entries,
    );

    const boundItems = new Map<string, BoundItem>();
    const boundTo = (
      op: ReviewOperation,
      basePath: string,
      present: PresentEntry,
      overwrites: boolean,
    ): BoundItem => {
      const item: ItemRef = { kind: present.item.kind, itemId: present.item.itemId };
      const unchanged = !overwrites || this.#matchesBase(op.lane, basePath, present);
      return {
        key: serverItemKey(item),
        item,
        version: unchanged ? present.version : cloudChangedVersion(present.version),
      };
    };
    const bindItem = (op: ReviewOperation, path: string, overwrites: boolean): BoundItem | null => {
      const entry = view.at(path);
      if (entry === undefined || entry.kind !== op.lane) return null;
      return boundTo(op, path, entry as PresentEntry, overwrites);
    };
    const { relocations, gone } = await this.#locateDeleted(identity, operations, view);
    const absence = (path: string): CloudGuard => {
      const entry = view.at(path);
      return entry?.kind === 'absent'
        ? { kind: 'absent', path, version: entry.pathVersion }
        : { kind: 'absent', path };
    };

    const out: ReviewOperation[] = [];
    for (const op of operations) {
      switch (op.kind) {
        case 'create':
          out.push({
            ...op,
            expectedCloud: op.destinationPath === null ? [] : [absence(op.destinationPath)],
          });
          break;
        case 'rename': {
          const bound =
            op.sourcePath === null
              ? null
              : bindItem(op, op.sourcePath, this.#editedAfter(op, operations));
          const dest = op.destinationPath === null ? [] : [absence(op.destinationPath)];
          if (bound === null) {
            out.push({
              ...op,
              expectedCloud: [...op.expectedCloud.filter((g) => g.kind === 'version'), ...dest],
            });
            break;
          }
          boundItems.set(op.operationId, bound);
          out.push({
            ...op,
            itemId: bound.key,
            expectedCloud: [
              { kind: 'version', itemId: bound.key, version: bound.version },
              ...dest,
            ],
          });
          break;
        }
        case 'update':
        case 'delete': {
          const renamed = op.kind === 'update' ? renameOf(op) : undefined;
          const path = op.kind === 'update' ? op.destinationPath : op.sourcePath;
          const bound =
            renamed !== undefined
              ? (boundItems.get(renamed.operationId) ?? null)
              : path === null
                ? null
                : bindItem(op, path, true);
          if (bound === null) {
            if (op.kind === 'delete' && path !== null && gone.has(path)) break;
            const relocated =
              op.kind === 'delete' && path !== null ? relocations.get(path) : undefined;
            if (relocated === undefined || path === null) {
              out.push(op);
              break;
            }
            const moved = boundTo(op, path, relocated, true);
            boundItems.set(op.operationId, moved);
            out.push({
              ...op,
              itemId: moved.key,
              expectedCloud: [{ kind: 'version', itemId: moved.key, version: moved.version }],
              cloudPath: relocated.path,
            });
            break;
          }
          if (renamed === undefined) boundItems.set(op.operationId, bound);
          out.push({
            ...op,
            itemId: bound.key,
            expectedCloud: [{ kind: 'version', itemId: bound.key, version: bound.version }],
          });
          break;
        }
      }
    }

    const gaps: DependencyGap[] = [];
    const derived = await this.#derivedRepairs(identity, out, boundItems, reserved, gaps);
    return { operations: [...out, ...derived], gaps };
  }

  async observe(guards: readonly CloudGuard[]): Promise<ReviewCloudObservation> {
    const cloudItems = new Map<string, CloudItemPresence>();
    const cloudPaths = new Map<string, string | null>();
    const cloudPathVersions = new Map<string, string>();
    const subjects: FolderSyncSnapshotSubject[] = [];
    const keys = new Set<string>();
    const paths = new Set<string>();
    for (const guard of guards) {
      if (guard.kind === 'version') {
        const item = parseServerItemKey(guard.itemId);
        if (item === null || keys.has(guard.itemId)) continue;
        keys.add(guard.itemId);
        subjects.push({ kind: 'item', item });
      } else if (!paths.has(guard.path)) {
        paths.add(guard.path);
        subjects.push({ kind: 'path', path: guard.path });
      }
    }
    if (subjects.length === 0) return { cloudItems, cloudPaths, cloudPathVersions };
    const identity = await this.#session.ready();
    const { entries } = await this.#session.api.snapshot(identity, subjects);
    for (const entry of entries) {
      const { subject } = entry;
      if (subject.kind === 'item') {
        const key = serverItemKey(subject.item);
        if (entry.kind === 'document' || entry.kind === 'asset')
          cloudItems.set(key, { kind: 'present', version: entry.version });
        else if (entry.kind === 'missing') cloudItems.set(key, { kind: 'absent' });
        continue;
      }
      switch (entry.kind) {
        case 'absent':
          cloudPaths.set(subject.path, null);
          cloudPathVersions.set(subject.path, entry.pathVersion);
          break;
        case 'document':
        case 'asset':
          cloudPaths.set(subject.path, serverItemKey(entry.item));
          break;
        case 'folder':
          cloudPaths.set(subject.path, `folder:${entry.folderId}`);
          break;
        default:
          break;
      }
    }
    return { cloudItems, cloudPaths, cloudPathVersions };
  }

  async missingDocuments(pageIds: readonly string[]): Promise<ReadonlySet<string>> {
    const ids = [...new Set(pageIds)];
    const missing = new Set<string>();
    if (ids.length === 0) return missing;
    const identity = await this.#session.ready();
    const { entries } = await this.#session.api.snapshot(identity, ids.map(documentSubject));
    for (const entry of entries) {
      const pageId = ids[entry.index];
      if (pageId !== undefined && entry.kind === 'missing') missing.add(pageId);
    }
    return missing;
  }

  async #locateDeleted(
    identity: FolderSyncBindingIdentity,
    operations: readonly ReviewOperation[],
    view: SnapshotIndex,
  ): Promise<{
    readonly relocations: ReadonlyMap<string, PresentEntry>;
    readonly gone: ReadonlySet<string>;
  }> {
    const pageIds = new Map<string, string>();
    for (const op of operations) {
      if (op.kind !== 'delete' || op.lane !== 'document' || op.derived) continue;
      const path = op.sourcePath;
      if (path === null || pageIds.has(path) || view.at(path)?.kind === 'document') continue;
      const pageId = this.#local.documentIdentity(path);
      if (pageId !== null) pageIds.set(path, pageId);
    }
    const relocations = new Map<string, PresentEntry>();
    const gone = new Set<string>();
    if (pageIds.size === 0) return { relocations, gone };
    const paths = [...pageIds.keys()];
    const { entries } = await this.#session.api.snapshot(
      identity,
      paths.map((path) => documentSubject(pageIds.get(path) ?? '')),
    );
    for (const entry of entries) {
      const path = paths[entry.index];
      if (path === undefined) continue;
      if (entry.kind === 'missing') gone.add(path);
      else if (entry.kind === 'document' && entry.path !== path && this.#local.admits(entry.path))
        relocations.set(path, entry);
    }
    return { relocations, gone };
  }

  #editedAfter(rename: ReviewOperation, operations: readonly ReviewOperation[]): boolean {
    return operations.some(
      (op) =>
        op.kind === 'update' &&
        op.entity === rename.entity &&
        op.dependsOn.includes(rename.operationId),
    );
  }

  #matchesBase(lane: ReviewOperation['lane'], path: string, entry: PresentEntry): boolean {
    if (entry.kind === 'document')
      return (
        lane === 'document' && hexDigest(entry.content.digest) === this.#local.documentBase(path)
      );
    return lane === 'asset' && etagOf(entry.content.digest) === this.#local.assetBase(path);
  }

  async #derivedRepairs(
    identity: FolderSyncBindingIdentity,
    operations: readonly ReviewOperation[],
    boundItems: ReadonlyMap<string, BoundItem>,
    reserved: ReadonlySet<string>,
    gaps: DependencyGap[],
  ): Promise<ReviewOperation[]> {
    const renames = operations.flatMap((op) => {
      const bound = boundItems.get(op.operationId);
      return op.kind === 'rename' &&
        bound !== undefined &&
        op.sourcePath !== null &&
        op.destinationPath !== null
        ? [{ op, bound, fromPath: op.sourcePath, toPath: op.destinationPath }]
        : [];
    });
    if (renames.length === 0) return [];
    const { dependencies } = await this.#session.api.snapshot(
      identity,
      [],
      renames.map(({ bound, toPath }) => ({ item: bound.item, toPath })),
    );
    const inUse = new Set<string>(reserved);
    for (const op of operations) if (op.itemId !== null) inUse.add(op.itemId);
    const repaired = new Set<string>();
    const derived: ReviewOperation[] = [];
    let next = 0;
    for (const [index, rename] of renames.entries()) {
      const dependency = dependencies.find((candidate) => candidate.index === index);
      if (dependency === undefined) {
        gaps.push({
          operationId: rename.op.operationId,
          path: rename.fromPath,
          reason: 'unanswered',
        });
        continue;
      }
      if (dependency.kind !== 'complete') {
        gaps.push({
          operationId: rename.op.operationId,
          path: rename.fromPath,
          reason: normalizeCloudFolderReviewDependencyGapReason(dependency.reason),
        });
        continue;
      }
      const planned = await this.#repairsFor(rename, dependency, operations, inUse, repaired);
      if (planned.kind === 'gap') {
        gaps.push({
          operationId: rename.op.operationId,
          path: planned.path,
          reason: planned.reason,
        });
        continue;
      }
      for (const repair of planned.repairs) {
        next += 1;
        derived.push({ ...repair, operationId: `rel-${next}` });
      }
    }
    return derived;
  }

  async #repairsFor(
    rename: {
      readonly op: ReviewOperation;
      readonly bound: BoundItem;
      readonly fromPath: string;
      readonly toPath: string;
    },
    dependency: CompleteDependency,
    operations: readonly ReviewOperation[],
    inUse: ReadonlySet<string>,
    repaired: Set<string>,
  ): Promise<
    | {
        readonly kind: 'repairs';
        readonly repairs: readonly Omit<ReviewOperation, 'operationId'>[];
      }
    | { readonly kind: 'gap'; readonly path: string; readonly reason: DependencyGap['reason'] }
  > {
    const repairs: Omit<ReviewOperation, 'operationId'>[] = [];
    for (const referrer of dependency.referrers) {
      const key = serverItemKey({ kind: 'document', itemId: referrer.item.itemId });
      const intendedDigest = hexDigest(referrer.rewritten.digest);
      if (key === rename.bound.key) {
        if (this.#editedAfter(rename.op, operations))
          return { kind: 'gap', path: rename.toPath, reason: 'renamed-document-also-edited' };
        repairs.push({
          entity: rename.op.entity,
          kind: 'update',
          lane: 'document',
          itemId: key,
          sourcePath: null,
          destinationPath: rename.toPath,
          local: rename.op.local,
          intendedDigest,
          expectedCloud: [{ kind: 'version', itemId: key, version: rename.bound.version }],
          dependsOn: [rename.op.operationId],
          derived: true,
          outsideBinding: false,
          conflictId: null,
        });
        continue;
      }
      if (inUse.has(key) || repaired.has(key))
        return { kind: 'gap', path: referrer.path, reason: 'linking-document-also-changed' };
      const presence = await this.#local.presence(referrer.path);
      const local =
        presence !== null && presence.kind === 'present' ? { path: referrer.path, presence } : null;
      repairs.push({
        entity: `related:${key}`,
        kind: 'update',
        lane: 'document',
        itemId: key,
        sourcePath: null,
        destinationPath: referrer.path,
        local,
        intendedDigest,
        expectedCloud: [{ kind: 'version', itemId: key, version: referrer.version }],
        dependsOn: [rename.op.operationId],
        derived: true,
        outsideBinding: local === null,
        conflictId: null,
      });
    }
    for (const repair of repairs) if (repair.itemId !== null) repaired.add(repair.itemId);
    return { kind: 'repairs', repairs };
  }
}

export function frozenVersion(op: ReviewOperation): string | null {
  return versionGuard(op)?.version ?? null;
}
