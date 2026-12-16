import { createHash } from 'node:crypto';
import type {
  FolderSyncGuardResource,
  FolderSyncOperation,
} from '@inkeep/openknowledge-core/public-api';
import type {
  FolderSyncRenameDependency,
  FolderSyncSnapshotEntry,
  FolderSyncSnapshotSubject,
} from './api.ts';

type Expectation = FolderSyncOperation['guards'][number]['expected'];
type Guard = FolderSyncOperation['guards'][number];
type ItemKind = 'document' | 'asset';
type PathResource = Extract<FolderSyncGuardResource, { readonly kind: 'path' }>;
type ParentResource = PathResource['parent'];
export type ItemRef = { readonly kind: ItemKind; readonly itemId: string };
export type DocumentContent = { readonly digest: string; readonly length: number };
export type AssetContent = DocumentContent & {
  readonly contentType: string;
  readonly executable?: boolean;
};
type CompleteDependency = Extract<FolderSyncRenameDependency, { kind: 'complete' }>;
export type ReferencesGuard = CompleteDependency['references'];

export type PresentEntry = Extract<FolderSyncSnapshotEntry, { kind: 'document' | 'asset' }>;
type AbsentEntry = Extract<FolderSyncSnapshotEntry, { kind: 'absent' }>;

export type ManifestProblem =
  | { readonly code: 'occupied'; readonly path: string }
  | { readonly code: 'unavailable'; readonly path: string }
  | { readonly code: 'unobserved'; readonly path: string }
  | { readonly code: 'parent-blocked'; readonly path: string }
  | { readonly code: 'missing'; readonly path: string }
  | { readonly code: 'kind-mismatch'; readonly path: string };

export class ManifestProblemError extends Error {
  readonly problem: ManifestProblem;

  constructor(problem: ManifestProblem) {
    super(`the folder sync operation cannot be planned (${problem.code}: ${problem.path})`);
    this.name = 'ManifestProblemError';
    this.problem = problem;
  }
}

function contentDigest(bytes: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function assetFields({ executable, ...content }: AssetContent) {
  return { content, ...(executable === undefined ? {} : { executable }) };
}

export function documentContentOf(source: string): DocumentContent {
  return { digest: contentDigest(source), length: Buffer.byteLength(source, 'utf8') };
}

function parentPathOf(path: string): string | undefined {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? undefined : path.slice(0, slash);
}

export function ancestorPaths(path: string): string[] {
  const ancestors: string[] = [];
  for (let parent = parentPathOf(path); parent !== undefined; parent = parentPathOf(parent))
    ancestors.unshift(parent);
  return ancestors;
}

export function pathSubjects(
  paths: Iterable<string>,
  withAncestors = true,
): FolderSyncSnapshotSubject[] {
  const seen = new Set<string>();
  const subjects: FolderSyncSnapshotSubject[] = [];
  const add = (path: string): void => {
    if (seen.has(path)) return;
    seen.add(path);
    subjects.push({ kind: 'path', path });
  };
  for (const path of paths) {
    if (withAncestors) for (const ancestor of ancestorPaths(path)) add(ancestor);
    add(path);
  }
  return subjects;
}

export class SnapshotIndex {
  readonly #byPath = new Map<string, FolderSyncSnapshotEntry>();
  readonly #byItem = new Map<string, FolderSyncSnapshotEntry>();

  constructor(entries: readonly FolderSyncSnapshotEntry[]) {
    for (const entry of entries) {
      if (entry.subject.kind === 'path') this.#byPath.set(entry.subject.path, entry);
      else this.#byItem.set(`${entry.subject.item.kind}:${entry.subject.item.itemId}`, entry);
    }
  }

  at(path: string): FolderSyncSnapshotEntry | undefined {
    return this.#byPath.get(path);
  }

  item(item: ItemRef): FolderSyncSnapshotEntry | undefined {
    return this.#byItem.get(`${item.kind}:${item.itemId}`);
  }
}

function resourceKey(resource: FolderSyncGuardResource): string {
  switch (resource.kind) {
    case 'document':
    case 'asset':
      return `${resource.kind}:${resource.itemId}`;
    case 'path':
      return `path:${resource.path}`;
    case 'references':
      return `references:${resource.target.kind}:${resource.target.itemId}`;
  }
}

function snapshotExpectation(version: string): Expectation {
  return { kind: 'snapshot', version };
}

export class ManifestBuilder {
  readonly #view: SnapshotIndex;
  readonly #operations: FolderSyncOperation[] = [];
  readonly #producers = new Map<string, string>();
  readonly #prefix: string;
  #next = 0;

  constructor(view: SnapshotIndex, prefix = 'op') {
    this.#view = view;
    this.#prefix = prefix;
  }

  get size(): number {
    return this.#operations.length;
  }

  operations(): readonly FolderSyncOperation[] {
    return [...this.#operations];
  }

  present(path: string, kind: ItemKind): PresentEntry {
    const entry = this.#view.at(path);
    if (entry === undefined) throw new ManifestProblemError({ code: 'unobserved', path });
    if (entry.kind === 'unavailable') throw new ManifestProblemError({ code: 'unavailable', path });
    if (entry.kind === 'absent' || entry.kind === 'missing')
      throw new ManifestProblemError({ code: 'missing', path });
    if (entry.kind !== kind) throw new ManifestProblemError({ code: 'kind-mismatch', path });
    return entry;
  }

  create(
    kind: 'document_create' | 'asset_create',
    path: string,
    content: DocumentContent | AssetContent,
    dependsOn: readonly string[] = [],
  ): string {
    return this.#create(kind, path, content, dependsOn, 'exact');
  }

  createKeepingName(path: string, content: AssetContent): string {
    return this.#create('asset_create', path, content, [], 'keep');
  }

  #create(
    kind: 'document_create' | 'asset_create',
    path: string,
    content: DocumentContent | AssetContent,
    dependsOn: readonly string[],
    naming: 'exact' | 'keep',
  ): string {
    const target = this.#destination(path, { occupiable: naming === 'keep' });
    const operationId = this.#id();
    const deps = new Set(dependsOn);
    const destination = {
      resource: target.resource,
      predicate: 'absent' as const,
      expected: this.#expect(target.resource, deps, target.version),
    };
    const base = {
      operationId,
      path,
      destination,
      effects: { createsFolders: target.createsFolders },
      guards: target.guards.map((guard) => ({
        resource: guard.resource,
        expected: this.#expect(guard.resource, deps, guard.version),
      })),
    };
    const operation: FolderSyncOperation =
      kind === 'document_create'
        ? {
            kind,
            ...base,
            dependsOn: [],
            content: { digest: content.digest, length: content.length },
          }
        : {
            kind,
            ...base,
            dependsOn: [],
            ...assetFields(content as AssetContent),
            ...(naming === 'keep' ? { naming } : {}),
          };
    return this.#push(operation, deps);
  }

  createPageOverTextSibling(
    path: string,
    content: DocumentContent,
    siblingPath: string,
    sibling: Extract<FolderSyncSnapshotEntry, { kind: 'document' }>,
  ): string {
    const operationId = this.create('document_create', path, content);
    const operation = this.#operations.at(-1);
    if (operation?.kind !== 'document_create' || operation.operationId !== operationId)
      throw new Error('A document create was not appended to its manifest');
    const itemResource = { kind: 'document' as const, itemId: sibling.item.itemId };
    const pathResource: PathResource = {
      kind: 'path',
      path: siblingPath,
      parent: sibling.parent,
    };
    const dependsOn = new Set(operation.dependsOn);
    const guarded = {
      ...operation,
      guards: [
        ...operation.guards,
        {
          resource: itemResource,
          expected: this.#expect(itemResource, dependsOn, sibling.version),
        },
        {
          resource: pathResource,
          expected: this.#expect(pathResource, dependsOn, sibling.pathVersion),
        },
      ],
      dependsOn: [...dependsOn].sort(compareIds(this.#prefix)),
    };
    this.#operations[this.#operations.length - 1] = guarded;
    return operationId;
  }

  update(
    kind: 'document_update' | 'asset_update',
    path: string,
    item: ItemRef,
    version: string | null,
    content: DocumentContent | AssetContent,
    dependsOn: readonly string[] = [],
  ): string {
    const deps = new Set(dependsOn);
    const resource = { kind: item.kind, itemId: item.itemId };
    const operationId = this.#id();
    const base = {
      operationId,
      path,
      guards: [],
      item: { resource, expected: this.#expect(resource, deps, version) },
    };
    const operation: FolderSyncOperation =
      kind === 'document_update'
        ? {
            kind,
            ...base,
            dependsOn: [],
            content: { digest: content.digest, length: content.length },
          }
        : { kind, ...base, dependsOn: [], ...assetFields(content as AssetContent) };
    return this.#push(operation, deps);
  }

  mode(path: string, item: ItemRef, version: string, executable: boolean): string {
    const deps = new Set<string>();
    const resource = { kind: item.kind, itemId: item.itemId };
    const operation: FolderSyncOperation = {
      kind: 'document_mode',
      operationId: this.#id(),
      dependsOn: [],
      guards: [],
      path,
      item: { resource, expected: this.#expect(resource, deps, version) },
      executable,
    };
    return this.#push(operation, deps);
  }

  rename(
    kind: 'document_rename' | 'asset_rename',
    fromPath: string,
    toPath: string,
    item: ItemRef,
    version: string | null,
    references: ReferencesGuard | null,
    dependsOn: readonly string[] = [],
  ): string {
    const deps = new Set(dependsOn);
    const target = this.#destination(toPath, kind === 'asset_rename' ? { renamed: item } : {});
    const resource = { kind: item.kind, itemId: item.itemId };
    const guards: Guard[] = target.guards.map((guard) => ({
      resource: guard.resource,
      expected: this.#expect(guard.resource, deps, guard.version),
    }));
    if (references !== null)
      guards.push({
        resource: references.resource,
        expected: this.#expect(references.resource, deps, references.version),
      });
    const operation: FolderSyncOperation = {
      kind,
      operationId: this.#id(),
      dependsOn: [],
      guards,
      fromPath,
      toPath,
      item: { resource, expected: this.#expect(resource, deps, version) },
      destination: {
        resource: target.resource,
        predicate: 'absent',
        expected: this.#expect(target.resource, deps, target.version),
      },
      effects: { createsFolders: target.createsFolders },
    };
    return this.#push(operation, deps);
  }

  delete(
    kind: 'document_delete' | 'asset_delete',
    path: string,
    item: ItemRef,
    version: string | null,
    dependsOn: readonly string[] = [],
  ): string {
    const deps = new Set(dependsOn);
    const resource = { kind: item.kind, itemId: item.itemId };
    const operation: FolderSyncOperation = {
      kind,
      operationId: this.#id(),
      dependsOn: [],
      guards: [],
      path,
      item: { resource, expected: this.#expect(resource, deps, version) },
    };
    return this.#push(operation, deps);
  }

  createSymlink(path: string, target: string): string {
    const destination = this.#destination(path);
    const deps = new Set<string>();
    const operation: FolderSyncOperation = {
      kind: 'symlink_create',
      operationId: this.#id(),
      dependsOn: [],
      guards: destination.guards.map((guard) => ({
        resource: guard.resource,
        expected: this.#expect(guard.resource, deps, guard.version),
      })),
      path,
      target,
      destination: {
        resource: destination.resource,
        predicate: 'absent',
        expected: this.#expect(destination.resource, deps, destination.version),
      },
      effects: { createsFolders: destination.createsFolders },
    };
    return this.#push(operation, deps);
  }

  deleteSymlink(path: string, target: string): string {
    const { resource, version } = this.#occupied(path, 'symlink');
    const deps = new Set<string>();
    return this.#push(
      {
        kind: 'symlink_delete',
        operationId: this.#id(),
        dependsOn: [],
        guards: [],
        path,
        target,
        symlink: { resource, expected: this.#expect(resource, deps, version) },
      },
      deps,
    );
  }

  deleteFolder(path: string): string {
    const { resource, version } = this.#occupied(path, 'folder');
    const deps = new Set<string>();
    return this.#push(
      {
        kind: 'folder_delete',
        operationId: this.#id(),
        dependsOn: [],
        guards: [],
        path,
        folder: { resource, expected: this.#expect(resource, deps, version) },
      },
      deps,
    );
  }

  #occupied(
    path: string,
    state: 'symlink' | 'folder',
  ): { readonly resource: PathResource; readonly version: string } {
    const entry = this.#view.at(path);
    if (entry === undefined) throw new ManifestProblemError({ code: 'unobserved', path });
    if (entry.kind === 'unavailable') throw new ManifestProblemError({ code: 'unavailable', path });
    if (entry.kind !== state) throw new ManifestProblemError({ code: 'kind-mismatch', path });
    return { resource: { kind: 'path', path, parent: entry.parent }, version: entry.pathVersion };
  }

  #id(): string {
    this.#next += 1;
    return `${this.#prefix}-${this.#next}`;
  }

  #expect(
    resource: FolderSyncGuardResource,
    deps: Set<string>,
    version: string | null,
  ): Expectation {
    const producer = this.#producers.get(resourceKey(resource));
    if (producer !== undefined) {
      deps.add(producer);
      return { kind: 'after_operation', operationId: producer };
    }
    if (version === null)
      throw new ManifestProblemError({
        code: 'unobserved',
        path: resource.kind === 'path' ? resource.path : resource.kind,
      });
    return snapshotExpectation(version);
  }

  #destination(
    path: string,
    {
      occupiable = false,
      renamed,
    }: { readonly occupiable?: boolean; readonly renamed?: ItemRef } = {},
  ): {
    readonly resource: PathResource;
    readonly version: string | null;
    readonly createsFolders: string[];
    readonly guards: readonly {
      readonly resource: PathResource;
      readonly version: string | null;
    }[];
  } {
    const producedHere = this.#producers.has(`path:${path}`);
    const entry = this.#view.at(path);
    if (entry === undefined) throw new ManifestProblemError({ code: 'unobserved', path });
    if (entry.kind === 'unavailable') throw new ManifestProblemError({ code: 'unavailable', path });
    if (entry.kind === 'missing') throw new ManifestProblemError({ code: 'unobserved', path });
    const heldByRenamed =
      renamed !== undefined &&
      'item' in entry &&
      entry.item.kind === renamed.kind &&
      entry.item.itemId === renamed.itemId;
    if (entry.kind !== 'absent' && !producedHere && !occupiable && !heldByRenamed)
      throw new ManifestProblemError({ code: 'occupied', path });
    const createsFolders: string[] = [];
    const guards: { resource: PathResource; version: string | null }[] = [];
    const parent = parentPathOf(path);
    for (const ancestor of ancestorPaths(path)) {
      const seen = this.#view.at(ancestor);
      if (seen === undefined)
        throw new ManifestProblemError({ code: 'unobserved', path: ancestor });
      if (this.#producers.has(`path:${ancestor}`)) {
        if (ancestor === parent && seen.kind === 'absent')
          guards.push({
            resource: { kind: 'path', path: ancestor, parent: seen.parent },
            version: null,
          });
        continue;
      }
      if (seen.kind === 'folder') continue;
      if (seen.kind === 'absent') {
        createsFolders.push(ancestor);
        continue;
      }
      if (seen.kind === 'unavailable')
        throw new ManifestProblemError({ code: 'unavailable', path: ancestor });
      throw new ManifestProblemError({ code: 'parent-blocked', path: ancestor });
    }
    const resource: PathResource = {
      kind: 'path',
      path,
      parent: 'parent' in entry ? (entry.parent as ParentResource) : { kind: 'root' },
    };
    return {
      resource,
      version: 'pathVersion' in entry ? (entry as AbsentEntry).pathVersion : null,
      createsFolders,
      guards,
    };
  }

  #push(operation: FolderSyncOperation, deps: Set<string>): string {
    for (const key of productionKeys(operation)) {
      const producer = this.#producers.get(key);
      if (producer !== undefined) deps.add(producer);
    }
    const positioned = { ...operation, dependsOn: [...deps].sort(compareIds(this.#prefix)) };
    this.#operations.push(positioned);
    for (const key of productionKeys(positioned)) this.#producers.set(key, positioned.operationId);
    return positioned.operationId;
  }
}

function compareIds(prefix: string): (a: string, b: string) => number {
  const order = (id: string): number =>
    id.startsWith(`${prefix}-`) ? Number(id.slice(prefix.length + 1)) : Number.MAX_SAFE_INTEGER;
  return (a, b) => order(a) - order(b) || (a < b ? -1 : a > b ? 1 : 0);
}

function productionKeys(operation: FolderSyncOperation): string[] {
  const folders =
    'effects' in operation ? operation.effects.createsFolders.map((f) => `path:${f}`) : [];
  switch (operation.kind) {
    case 'document_create':
    case 'asset_create':
      return [...folders, `path:${operation.path}`];
    case 'document_update':
    case 'document_mode':
    case 'asset_update':
      return [resourceKey(operation.item.resource)];
    case 'document_rename':
    case 'asset_rename':
      return [
        ...folders,
        resourceKey(operation.item.resource),
        `path:${operation.fromPath}`,
        `path:${operation.toPath}`,
      ];
    case 'document_delete':
    case 'asset_delete':
      return [resourceKey(operation.item.resource), `path:${operation.path}`];
    case 'symlink_create':
      return [...folders, `path:${operation.path}`];
    case 'symlink_delete':
    case 'folder_delete':
      return [`path:${operation.path}`];
  }
}
