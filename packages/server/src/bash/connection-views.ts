import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { DUPLICATE_WINDOW_MS, type StoredHeadVersion } from '../storage/providers.ts';

interface SeenDocument {
  readonly docName: DocumentPath;
  readonly version: StoredHeadVersion | undefined;
}

interface SeenVersion {
  readonly version: StoredHeadVersion;
  readonly at: number;
}

export class ConnectionViews {
  private readonly seen = new Map<string, Map<DocumentPath, SeenVersion>>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  windowStart(): number {
    return this.now() - DUPLICATE_WINDOW_MS;
  }

  lastSeen(connection: string, docName: DocumentPath): StoredHeadVersion | undefined {
    const entry = this.seen.get(connection)?.get(docName);
    return entry && entry.at > this.windowStart() ? entry.version : undefined;
  }

  seenBy(connection: string): { docName: DocumentPath; version: StoredHeadVersion }[] {
    const start = this.windowStart();
    return [...(this.seen.get(connection) ?? [])].flatMap(([docName, entry]) =>
      entry.at > start ? [{ docName, version: entry.version }] : [],
    );
  }

  remember(connection: string, seen: Iterable<SeenDocument>): void {
    const start = this.windowStart();
    for (const [id, views] of this.seen) {
      for (const [name, entry] of views) if (entry.at <= start) views.delete(name);
      if (views.size === 0) this.seen.delete(id);
    }
    const views = this.seen.get(connection) ?? new Map<DocumentPath, SeenVersion>();
    const at = this.now();
    for (const { docName, version } of seen) {
      const prior = views.get(docName)?.version;
      if (!version || (prior?.epoch === version.epoch && prior.seq > version.seq)) continue;
      views.set(docName, { version, at });
    }
    if (views.size > 0) this.seen.set(connection, views);
  }
}

export interface BrainConnection {
  readonly id: string;
  readonly views: ConnectionViews;
}
