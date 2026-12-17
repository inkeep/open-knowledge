import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';

const DEFAULT_CAPACITY = 10_000;

export type RemovalEntry =
  | { kind: 'renamed'; newDocumentPath: DocumentPath; addedAt: number }
  | { kind: 'deleted'; addedAt: number };

export interface RecentlyRemovedDocsHooks {
  onEviction?: (documentPath: DocumentPath) => void;
  onSizeChange?: (size: number) => void;
  onMutate?: () => void;
  now?: () => number;
}

export class RecentlyRemovedDocs {
  private readonly map = new Map<DocumentPath, RemovalEntry>();
  private readonly capacity: number;
  private readonly onEviction: ((documentPath: DocumentPath) => void) | undefined;
  private readonly onSizeChange: ((size: number) => void) | undefined;
  private readonly onMutate: (() => void) | undefined;
  private readonly now: () => number;

  constructor(capacity: number = DEFAULT_CAPACITY, hooks: RecentlyRemovedDocsHooks = {}) {
    this.capacity = Math.max(0, Math.floor(capacity));
    this.onEviction = hooks.onEviction;
    this.onSizeChange = hooks.onSizeChange;
    this.onMutate = hooks.onMutate;
    this.now = hooks.now ?? Date.now;
  }

  setRenamed(oldDocumentPath: DocumentPath, newDocumentPath: DocumentPath): void {
    this.put(oldDocumentPath, { kind: 'renamed', newDocumentPath, addedAt: this.now() });
  }

  setDeleted(documentPath: DocumentPath): void {
    this.put(documentPath, { kind: 'deleted', addedAt: this.now() });
  }

  get(documentPath: DocumentPath): RemovalEntry | undefined {
    const entry = this.map.get(documentPath);
    if (entry === undefined) return undefined;
    this.map.delete(documentPath);
    this.map.set(documentPath, entry);
    return entry;
  }

  has(documentPath: DocumentPath): boolean {
    return this.map.has(documentPath);
  }

  peek(documentPath: DocumentPath): RemovalEntry | undefined {
    return this.map.get(documentPath);
  }

  renamedTo(documentPath: DocumentPath): DocumentPath | undefined {
    const visited = new Set<DocumentPath>([documentPath]);
    let entry = this.map.get(documentPath);
    let target: DocumentPath | undefined;
    while (entry?.kind === 'renamed') {
      target = entry.newDocumentPath;
      if (visited.has(target)) return undefined;
      visited.add(target);
      entry = this.map.get(target);
    }
    return target;
  }

  delete(documentPath: DocumentPath): void {
    if (this.map.delete(documentPath)) {
      this.onSizeChange?.(this.map.size);
      this.onMutate?.();
    }
  }

  get size(): number {
    return this.map.size;
  }

  entries(): Array<[DocumentPath, RemovalEntry]> {
    return [...this.map.entries()];
  }

  restore(documentPath: DocumentPath, entry: RemovalEntry): void {
    this.put(documentPath, entry);
  }

  private put(documentPath: DocumentPath, entry: RemovalEntry): void {
    if (this.capacity === 0) {
      this.onSizeChange?.(0);
      return;
    }
    this.map.delete(documentPath);
    this.map.set(documentPath, entry);
    while (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
      this.onEviction?.(oldest);
    }
    this.onSizeChange?.(this.map.size);
    this.onMutate?.();
  }
}
