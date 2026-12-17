import { createHash } from 'node:crypto';
import {
  earlierSpelledFolderSyncOperation,
  FOLDER_SYNC_LIMITS,
  type FolderSyncGuardResource,
  type FolderSyncManifestRule,
  type FolderSyncOperation,
} from '@inkeep/openknowledge-core/public-api';
import type { FolderSyncRegisteredOperation } from '../storage/folder-sync-store.ts';
import {
  canonicalJson,
  folderSyncCanonicalDigest,
  folderSyncDigest,
  folderSyncResourceKey,
} from './digest.ts';
import { guardedTextSibling } from './guards.ts';

export interface FolderSyncManifestProblem {
  readonly rule: FolderSyncManifestRule;
  readonly operationId?: string;
  readonly detail: string;
}

interface PreparedFolderSyncManifest {
  readonly manifestHash: string;
  readonly operations: readonly FolderSyncRegisteredOperation[];
}

export type FolderSyncManifestPreparation =
  | { readonly ok: true; readonly manifest: PreparedFolderSyncManifest }
  | { readonly ok: false; readonly problems: readonly FolderSyncManifestProblem[] };

type GuardRole = 'item' | 'destination' | 'removed' | 'guard';

interface OperationGuard {
  readonly role: GuardRole;
  readonly resource: FolderSyncGuardResource;
  readonly expected: FolderSyncOperation['guards'][number]['expected'];
}

type PostState = 'present' | 'tombstone' | 'occupied' | 'absent';

interface Production {
  readonly resource: FolderSyncGuardResource;
  readonly state: PostState;
}

function itemKindOf(
  operation: Extract<FolderSyncOperation, { readonly item: unknown }>,
): 'document' | 'asset' {
  switch (operation.kind) {
    case 'document_update':
    case 'document_mode':
    case 'document_rename':
    case 'document_delete':
      return 'document';
    case 'asset_update':
    case 'asset_rename':
    case 'asset_delete':
      return 'asset';
  }
}

function removedGuardOf(
  operation: FolderSyncOperation,
): Extract<FolderSyncOperation, { readonly kind: 'folder_delete' }>['folder'] | undefined {
  if (operation.kind === 'symlink_delete') return operation.symlink;
  if (operation.kind === 'folder_delete') return operation.folder;
  return undefined;
}

function guardsOf(operation: FolderSyncOperation): OperationGuard[] {
  const guards: OperationGuard[] = [];
  if ('item' in operation) guards.push({ role: 'item', ...operation.item });
  if ('destination' in operation)
    guards.push({
      role: 'destination',
      resource: operation.destination.resource,
      expected: operation.destination.expected,
    });
  const removed = removedGuardOf(operation);
  if (removed !== undefined) guards.push({ role: 'removed', ...removed });
  for (const guard of operation.guards) guards.push({ role: 'guard', ...guard });
  return guards;
}

function pathResource(path: string): FolderSyncGuardResource {
  return { kind: 'path', path, parent: { kind: 'root' } };
}

function productionsOf(operation: FolderSyncOperation): Production[] {
  const folders =
    'effects' in operation
      ? operation.effects.createsFolders.map(
          (folder): Production => ({ resource: pathResource(folder), state: 'occupied' }),
        )
      : [];
  switch (operation.kind) {
    case 'document_create': {
      const sibling = guardedTextSibling(operation);
      return sibling !== undefined
        ? [
            ...folders,
            { resource: sibling.item, state: 'tombstone' },
            { resource: sibling.path, state: 'occupied' },
            { resource: operation.destination.resource, state: 'occupied' },
          ]
        : [...folders, { resource: operation.destination.resource, state: 'occupied' }];
    }
    case 'asset_create':
    case 'symlink_create':
      return [...folders, { resource: operation.destination.resource, state: 'occupied' }];
    case 'document_update':
    case 'document_mode':
    case 'asset_update':
      return [{ resource: operation.item.resource, state: 'present' }];
    case 'document_rename':
    case 'asset_rename':
      return [
        ...folders,
        { resource: operation.item.resource, state: 'present' },
        { resource: pathResource(operation.fromPath), state: 'absent' },
        { resource: operation.destination.resource, state: 'occupied' },
      ];
    case 'document_delete':
    case 'asset_delete':
      return [
        { resource: operation.item.resource, state: 'tombstone' },
        { resource: pathResource(operation.path), state: 'absent' },
      ];
    case 'symlink_delete':
    case 'folder_delete':
      return [{ resource: pathResource(operation.path), state: 'absent' }];
  }
}

function parentPathOf(path: string): string | undefined {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? undefined : path.slice(0, slash);
}

function isProperAncestor(folder: string, path: string): boolean {
  return path.startsWith(`${folder}/`);
}

function targetPathOf(operation: FolderSyncOperation): string {
  return 'toPath' in operation ? operation.toPath : operation.path;
}

function* structuralProblems(operation: FolderSyncOperation): Generator<FolderSyncManifestProblem> {
  const { operationId } = operation;
  if ('item' in operation && operation.item.resource.kind !== itemKindOf(operation))
    yield {
      rule: 'item_kind_mismatch',
      operationId,
      detail: `A ${operation.kind} operation must guard a ${itemKindOf(operation)}, not a ${operation.item.resource.kind}.`,
    };
  if ('destination' in operation) {
    const destination = operation.destination.resource;
    const target = targetPathOf(operation);
    if (destination.path !== target)
      yield {
        rule: 'path_mismatch',
        operationId,
        detail: `The destination guard names ${destination.path}, not the target path ${target}.`,
      };
    const parent = parentPathOf(destination.path);
    if (destination.parent.kind === 'root' && parent !== undefined)
      yield {
        rule: 'path_mismatch',
        operationId,
        detail: `${destination.path} is not at the brain root.`,
      };
    if (destination.parent.kind !== 'root' && parent === undefined)
      yield {
        rule: 'path_mismatch',
        operationId,
        detail: `${destination.path} is at the brain root, so its parent must be the root.`,
      };
    if (destination.parent.kind === 'new_folder' && destination.parent.path !== parent)
      yield {
        rule: 'path_mismatch',
        operationId,
        detail: `The new parent folder ${destination.parent.path} does not hold ${destination.path}.`,
      };
    const createdHere =
      'effects' in operation && operation.effects.createsFolders.includes(parent ?? '');
    const guardedParent = operation.guards.some(
      ({ resource }) => resource.kind === 'path' && resource.path === parent,
    );
    if (destination.parent.kind === 'new_folder' && !createdHere && !guardedParent)
      yield {
        rule: 'missing_parent_guard',
        operationId,
        detail: `The new parent folder ${destination.parent.path} is created elsewhere, so the operation must guard its path.`,
      };
  }
  const removed = removedGuardOf(operation);
  if (removed !== undefined && removed.resource.path !== targetPathOf(operation))
    yield {
      rule: 'path_mismatch',
      operationId,
      detail: `The guard names ${removed.resource.path}, not the removed path ${targetPathOf(operation)}.`,
    };
  if ('fromPath' in operation && operation.fromPath === operation.toPath)
    yield {
      rule: 'path_mismatch',
      operationId,
      detail: 'A rename must change the path.',
    };
  if ('effects' in operation) {
    const target = targetPathOf(operation);
    const seen = new Set<string>();
    for (const folder of operation.effects.createsFolders) {
      if (!isProperAncestor(folder, target) || seen.has(folder))
        yield {
          rule: 'folder_not_ancestor',
          operationId,
          detail: `${folder} is not a distinct ancestor folder of ${target}.`,
        };
      seen.add(folder);
    }
  }
  const keys = new Set<string>();
  for (const guard of guardsOf(operation)) {
    const key = folderSyncResourceKey(guard.resource);
    if (keys.has(key))
      yield {
        rule: 'duplicate_guard',
        operationId,
        detail: `More than one guard names ${key}.`,
      };
    keys.add(key);
  }
}

interface DependencyGraph {
  readonly offsets: Int32Array;
  readonly targets: Int32Array;
}

function dependencyGraph(
  operations: readonly FolderSyncOperation[],
  positions: ReadonlyMap<string, number>,
  admits: (from: number, to: number) => boolean,
): DependencyGraph {
  const offsets = new Int32Array(operations.length + 1);
  let edges = 0;
  for (const [index, operation] of operations.entries())
    for (const dependency of operation.dependsOn) {
      const position = positions.get(dependency);
      if (position !== undefined && admits(index, position)) edges += 1;
    }
  const targets = new Int32Array(edges);
  let cursor = 0;
  for (const [index, operation] of operations.entries()) {
    offsets[index] = cursor;
    for (const dependency of operation.dependsOn) {
      const position = positions.get(dependency);
      if (position !== undefined && admits(index, position)) targets[cursor++] = position;
    }
  }
  offsets[operations.length] = cursor;
  return { offsets, targets };
}

function cyclicComponents(graph: DependencyGraph, size: number): Int32Array {
  const { offsets, targets } = graph;
  const order = new Int32Array(size).fill(-1);
  const low = new Int32Array(size);
  const onStack = new Uint8Array(size);
  const component = new Int32Array(size).fill(-1);
  const pending = new Int32Array(size);
  const path = new Int32Array(size);
  const cursor = new Int32Array(size);
  let pendingTop = 0;
  let pathTop = 0;
  let counter = 0;
  let components = 0;
  const enter = (node: number): void => {
    order[node] = counter;
    low[node] = counter;
    counter += 1;
    pending[pendingTop++] = node;
    onStack[node] = 1;
    path[pathTop++] = node;
    cursor[node] = offsets[node] ?? 0;
  };
  for (let root = 0; root < size; root += 1) {
    if (order[root] !== -1) continue;
    enter(root);
    while (pathTop > 0) {
      const node = path[pathTop - 1] ?? 0;
      const edge = cursor[node] ?? 0;
      if (edge < (offsets[node + 1] ?? 0)) {
        cursor[node] = edge + 1;
        const next = targets[edge] ?? 0;
        if (order[next] === -1) enter(next);
        else if (onStack[next] === 1) low[node] = Math.min(low[node] ?? 0, order[next] ?? 0);
        continue;
      }
      pathTop -= 1;
      if (pathTop > 0) {
        const parent = path[pathTop - 1] ?? 0;
        low[parent] = Math.min(low[parent] ?? 0, low[node] ?? 0);
      }
      if (low[node] !== order[node]) continue;
      let start = pendingTop;
      do start -= 1;
      while (pending[start] !== node);
      const cyclic = pendingTop - start > 1;
      for (let slot = start; slot < pendingTop; slot += 1) {
        const member = pending[slot] ?? 0;
        onStack[member] = 0;
        if (cyclic) component[member] = components;
      }
      if (cyclic) components += 1;
      pendingTop = start;
    }
  }
  return component;
}

function* dependencyProblems(
  operations: readonly FolderSyncOperation[],
  positions: ReadonlyMap<string, number>,
): Generator<FolderSyncManifestProblem> {
  for (const [index, operation] of operations.entries()) {
    const seen = new Set<string>();
    for (const dependency of operation.dependsOn) {
      const { operationId } = operation;
      if (seen.has(dependency))
        yield {
          rule: 'duplicate_dependency',
          operationId,
          detail: `${dependency} is listed more than once.`,
        };
      seen.add(dependency);
      const position = positions.get(dependency);
      if (position === undefined)
        yield {
          rule: 'unknown_dependency',
          operationId,
          detail: `${dependency} is not an operation of this manifest.`,
        };
      else if (position === index)
        yield {
          rule: 'dependency_cycle',
          operationId,
          detail: 'An operation cannot depend on itself.',
        };
    }
  }
  const component = cyclicComponents(
    dependencyGraph(operations, positions, (from, to) => from !== to),
    operations.length,
  );
  for (const [index, operation] of operations.entries()) {
    for (const dependency of new Set(operation.dependsOn)) {
      const position = positions.get(dependency);
      if (position === undefined || position <= index) continue;
      const cyclic = (component[index] ?? -1) >= 0 && component[index] === component[position];
      yield cyclic
        ? {
            rule: 'dependency_cycle',
            operationId: operation.operationId,
            detail: `${dependency} depends back on ${operation.operationId}.`,
          }
        : {
            rule: 'forward_dependency',
            operationId: operation.operationId,
            detail: `${dependency} comes later in the manifest.`,
          };
    }
  }
}

const FOLDER_SYNC_REACHABILITY_BUDGET = 4_000_000;

type Reachability = 'reached' | 'unreached' | 'exhausted';

function earlierDependencyReach(
  operations: readonly FolderSyncOperation[],
  positions: ReadonlyMap<string, number>,
  budget: number,
): (from: number, to: number) => Reachability {
  const { offsets, targets } = dependencyGraph(operations, positions, (from, to) => to < from);
  for (let node = 0; node < operations.length; node += 1)
    targets.subarray(offsets[node] ?? 0, offsets[node + 1] ?? 0).sort();
  const visited = new Int32Array(operations.length);
  const stack = new Int32Array(operations.length);
  let query = 0;
  let remaining = budget;
  const direct = (from: number, to: number): boolean => {
    let low = offsets[from] ?? 0;
    let high = (offsets[from + 1] ?? 0) - 1;
    while (low <= high) {
      const middle = (low + high) >>> 1;
      const target = targets[middle] ?? 0;
      if (target === to) return true;
      if (target < to) low = middle + 1;
      else high = middle - 1;
    }
    return false;
  };
  return (from, to) => {
    if (to >= from) return 'unreached';
    if (direct(from, to)) return 'reached';
    query += 1;
    let top = 0;
    stack[top++] = from;
    visited[from] = query;
    while (top > 0) {
      const node = stack[--top] ?? 0;
      const end = offsets[node + 1] ?? 0;
      for (let edge = offsets[node] ?? 0; edge < end; edge += 1) {
        if (remaining <= 0) return 'exhausted';
        remaining -= 1;
        const next = targets[edge] ?? 0;
        if (next === to) return 'reached';
        if (next < to || visited[next] === query) continue;
        visited[next] = query;
        stack[top++] = next;
      }
    }
    return 'unreached';
  };
}

interface Producer {
  readonly operationId: string;
  readonly index: number;
}

function* guardProblems(
  operations: readonly FolderSyncOperation[],
  positions: ReadonlyMap<string, number>,
  reachabilityBudget: number,
): Generator<FolderSyncManifestProblem> {
  const lastProducer = new Map<string, Producer>();
  const producedBy = new Map<string, PostState>();
  const producedKey = (operationId: string, key: string): string => `${operationId}\u0000${key}`;
  const reaches = earlierDependencyReach(operations, positions, reachabilityBudget);
  for (const [index, operation] of operations.entries()) {
    const { operationId } = operation;
    const declared = new Set(operation.dependsOn);
    for (const guard of guardsOf(operation)) {
      const key = folderSyncResourceKey(guard.resource);
      const last = lastProducer.get(key);
      if (guard.expected.kind === 'snapshot') {
        if (last !== undefined)
          yield {
            rule: 'stale_guard',
            operationId,
            detail: `${last.operationId} changes ${key} first, so this guard must expect its post-state.`,
          };
        continue;
      }
      const predecessor = guard.expected.operationId;
      const position = positions.get(predecessor);
      if (position === undefined) {
        yield {
          rule: 'unknown_dependency',
          operationId,
          detail: `${predecessor} is not an operation of this manifest.`,
        };
        continue;
      }
      if (position >= index) {
        yield {
          rule: position === index ? 'dependency_cycle' : 'forward_dependency',
          operationId,
          detail: `The guard on ${key} names ${predecessor}, which is not an earlier operation.`,
        };
        continue;
      }
      if (!declared.has(predecessor))
        yield {
          rule: 'undeclared_predecessor',
          operationId,
          detail: `The guard on ${key} names ${predecessor}, which is not in dependsOn.`,
        };
      const produced = producedBy.get(producedKey(predecessor, key));
      if (produced === undefined) {
        yield {
          rule: 'predecessor_not_producer',
          operationId,
          detail: `${predecessor} does not produce ${key}.`,
        };
        continue;
      }
      if (last !== undefined && last.operationId !== predecessor)
        yield {
          rule: 'stale_guard',
          operationId,
          detail: `${last.operationId}, not ${predecessor}, last changes ${key} before this operation.`,
        };
      const contradicted =
        (guard.role === 'destination' && produced !== 'absent') ||
        (guard.role === 'removed' && produced === 'absent') ||
        (guard.role === 'item' && produced === 'tombstone');
      if (contradicted)
        yield {
          rule: 'overlapping_writes',
          operationId,
          detail: `${predecessor} leaves ${key} ${produced}, which this operation cannot follow.`,
        };
    }
    for (const production of productionsOf(operation)) {
      const key = folderSyncResourceKey(production.resource);
      const last = lastProducer.get(key);
      const reach = last === undefined ? undefined : reaches(index, last.index);
      if (last !== undefined && reach !== 'reached')
        yield {
          rule: 'overlapping_writes',
          operationId,
          detail:
            reach === 'exhausted'
              ? `${last.operationId} also changes ${key}, and the manifest's dependency paths are too long to check that this operation depends on it. List ${last.operationId} in dependsOn.`
              : `${last.operationId} also changes ${key}, and this operation does not depend on it.`,
        };
      const entry = producedKey(operationId, key);
      if (!producedBy.has(entry)) producedBy.set(entry, production.state);
      lastProducer.set(key, { operationId, index });
    }
  }
}

function* manifestProblems(
  operations: readonly FolderSyncOperation[],
  positions: ReadonlyMap<string, number>,
  reachabilityBudget: number,
): Generator<FolderSyncManifestProblem> {
  for (const operation of operations) yield* structuralProblems(operation);
  yield* dependencyProblems(operations, positions);
  yield* guardProblems(operations, positions, reachabilityBudget);
}

function firstProblems(found: Iterable<FolderSyncManifestProblem>): FolderSyncManifestProblem[] {
  const problems: FolderSyncManifestProblem[] = [];
  for (const problem of found) {
    problems.push(problem);
    if (problems.length === FOLDER_SYNC_LIMITS.manifestProblems) break;
  }
  return problems;
}

export function prepareFolderSyncManifest(
  operations: readonly FolderSyncOperation[],
  options: { readonly reachabilityBudget?: number } = {},
): FolderSyncManifestPreparation {
  const positions = new Map<string, number>();
  const duplicates: FolderSyncManifestProblem[] = [];
  operations.forEach((operation, index) => {
    if (positions.has(operation.operationId))
      duplicates.push({
        rule: 'duplicate_operation',
        operationId: operation.operationId,
        detail: 'Another operation of the manifest has the same operationId.',
      });
    else positions.set(operation.operationId, index);
  });
  if (duplicates.length > 0) return { ok: false, problems: firstProblems(duplicates) };
  const problems = firstProblems(
    manifestProblems(
      operations,
      positions,
      options.reachabilityBudget ?? FOLDER_SYNC_REACHABILITY_BUDGET,
    ),
  );
  if (problems.length > 0) return { ok: false, problems };
  const manifest = createHash('sha256').update('{"operations":[');
  const registered = operations.map((operation, index): FolderSyncRegisteredOperation => {
    const descriptor = canonicalJson(earlierSpelledFolderSyncOperation(operation));
    const operationHash = folderSyncCanonicalDigest(descriptor);
    manifest.update(
      index === 0 ? JSON.stringify(operationHash) : `,${JSON.stringify(operationHash)}`,
    );
    return {
      operationId: operation.operationId,
      kind: operation.kind,
      operationHash,
      descriptor,
      dependencies: [...operation.dependsOn],
      produced: [
        ...new Set(productionsOf(operation).map(({ resource }) => folderSyncResourceKey(resource))),
      ],
    };
  });
  return {
    ok: true,
    manifest: {
      manifestHash: `sha256:${manifest.update('],"protocol":1}').digest('hex')}`,
      operations: registered,
    },
  };
}

export interface FolderSyncRegistrationIdentity {
  readonly incarnationId: string;
  readonly reviewId: string;
  readonly reviewRevision: number;
  readonly safetyGeneration: number;
  readonly policyVersion: number;
  readonly manifestHash: string;
}

export function folderSyncRegistrationHash(identity: FolderSyncRegistrationIdentity): string {
  return folderSyncDigest({ protocol: 1, registration: identity });
}

export interface FolderSyncStagedRegistrationIdentity extends FolderSyncRegistrationIdentity {
  readonly operationCount: number;
}

export function folderSyncStagedRegistrationHash(
  identity: FolderSyncStagedRegistrationIdentity,
): string {
  return folderSyncDigest({ protocol: 1, stagedRegistration: identity });
}

export function folderSyncPageHash(operations: readonly FolderSyncOperation[]): string {
  return folderSyncDigest({ protocol: 1, page: operations.map(earlierSpelledFolderSyncOperation) });
}
