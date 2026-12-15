import { isDocumentOverOpenByteLimit } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type {
  CatalogSnapshotEntry,
  ChangeListener,
  ChangeSignal,
  DocId,
  FileIndexEntry,
  MarkdownBytesListener,
  StoredHeadVersion,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb } from '../db/contract.ts';
import { docFileSuffix } from '../registry/catalog/names.ts';
import type { SqliteDocRegistry } from '../registry/registry.ts';

const SYNTHETIC_MODIFIED = new Date(0).toISOString();

function covers(available: StoredHeadVersion, requested: StoredHeadVersion): boolean {
  return available.epoch === requested.epoch && available.seq >= requested.seq;
}

function synthEntry(entry: CatalogSnapshotEntry, size: number): FileIndexEntry {
  return {
    size,
    modified: SYNTHETIC_MODIFIED,
    canonicalPath: entry.path,
    inode: `doc:${entry.id}`,
    aliases: [],
    kind: docFileSuffix(entry.path) === '' ? 'file' : 'markdown',
  };
}

export class SqliteChangeSignal implements ChangeSignal {
  private readonly registry: SqliteDocRegistry;
  private readonly markdownBytes = new Map<DocId, StoredHeadVersion & { readonly bytes: number }>();
  private readonly oversizedListings = new Map<DocId, StoredHeadVersion>();
  private readonly markdownBytesListeners = new Set<MarkdownBytesListener>();
  private contentGeneration = 0;

  constructor(registry: SqliteDocRegistry) {
    this.registry = registry;
  }

  getGeneration(): number {
    return this.registry.getGeneration();
  }

  getContentGeneration(): number {
    return this.contentGeneration;
  }

  advanceContentGeneration(): void {
    this.contentGeneration++;
  }

  projectedMarkdownBytesCovering(docId: DocId, version: StoredHeadVersion): number | undefined {
    const current = this.markdownBytes.get(docId);
    return current !== undefined && covers(current, version) ? current.bytes : undefined;
  }

  observeOversizedMarkdownListing(docId: DocId, version: StoredHeadVersion): void {
    const current = this.markdownBytes.get(docId);
    const nextProjection =
      current !== undefined && covers(current, version)
        ? { epoch: version.epoch, seq: current.seq + 1 }
        : version;
    const listed = this.oversizedListings.get(docId);
    if (listed === undefined || !covers(listed, nextProjection)) {
      this.oversizedListings.set(docId, nextProjection);
    }
  }

  recordMarkdownBytes(docId: DocId, bytes: number, version: StoredHeadVersion): void {
    const previous = this.markdownBytes.get(docId);
    if (
      previous?.epoch === version.epoch &&
      (previous.seq > version.seq || (previous.seq === version.seq && previous.bytes === bytes))
    )
      return;
    const name = this.registry.pathForId(docId);
    if (name !== undefined && this.registry.lookupForLoad(name)?.epoch !== version.epoch) return;
    this.markdownBytes.set(docId, { ...version, bytes });
    if (this.markdownBytesListeners.size === 0 || name === undefined) return;
    const listed = this.oversizedListings.get(docId);
    const replacesListing = listed !== undefined && covers(version, listed);
    if (replacesListing) this.oversizedListings.delete(docId);
    const replacedOversizedListing = replacesListing && !isDocumentOverOpenByteLimit(bytes);
    if (previous?.bytes === bytes && !replacedOversizedListing) return;
    for (const listener of this.markdownBytesListeners) {
      listener(name, bytes, previous?.bytes, replacedOversizedListing);
    }
  }

  subscribeMarkdownBytes(listener: MarkdownBytesListener): () => void {
    this.markdownBytesListeners.add(listener);
    const stop = this.registry.onChange(() => {
      for (const [id, version] of this.oversizedListings) {
        const name = this.registry.pathForId(id);
        if (name === undefined || this.registry.lookupForLoad(name)?.epoch !== version.epoch) {
          this.oversizedListings.delete(id);
        }
      }
    });
    return () => {
      this.markdownBytesListeners.delete(listener);
      stop();
      if (this.markdownBytesListeners.size === 0) this.oversizedListings.clear();
    };
  }

  async loadMarkdownBytes(db: BrainDb): Promise<void> {
    const rows = await db.query<{ doc_id: DocId; total_bytes: number; epoch: string; seq: number }>(
      'SELECT doc_id, total_bytes, epoch, seq FROM doc_md_heads',
    );
    for (const row of rows.rows) {
      this.recordMarkdownBytes(row.doc_id, row.total_bytes, { epoch: row.epoch, seq: row.seq });
    }
  }

  getIndex(): ReadonlyMap<DocumentPath, FileIndexEntry> {
    const index = new Map<DocumentPath, FileIndexEntry>();
    for (const entry of this.registry.catalogSnapshot()) {
      index.set(entry.path, synthEntry(entry, this.markdownBytes.get(entry.id)?.bytes ?? 0));
    }
    return index;
  }

  subscribe(listener: ChangeListener): () => void {
    return this.registry.onChange(() => listener(this.registry.getGeneration()));
  }
}
