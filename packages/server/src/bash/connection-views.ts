import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { copyDetachedFromSource } from '../detached-string.ts';
import { DUPLICATE_WINDOW_MS, type StoredHeadVersion } from '../storage/providers.ts';

interface SeenDocument {
  readonly documentPath: DocumentPath;
  readonly version: StoredHeadVersion | undefined;
}

type Admitted = StoredHeadVersion | { readonly epoch: null; readonly seq: null };

type SeenVersion = Admitted & {
  readonly at: number;
  readonly order: number;
};

const UNKNOWN: Admitted = { epoch: null, seq: null };

const DEFAULT_LIMITS = {
  sessionPaths: 8192,
  memberSessions: 32,
  memberEntries: 16_384,
  memberBytes: 4 * 1024 * 1024,
  brainSessions: 256,
  brainEntries: 24_576,
  brainBytes: 6 * 1024 * 1024,
};

function older(prior: StoredHeadVersion, version: StoredHeadVersion): boolean {
  return prior.epoch === version.epoch && prior.seq > version.seq;
}

function entryBytes(path: DocumentPath, version: Admitted): number {
  return 160 + 2 * (path.length + (version.epoch?.length ?? 0));
}

class Member {
  readonly id: string | null;
  readonly overhead: number;
  readonly sessions = new Map<string, Session>();
  entries = 0;
  bytes = 0;
  evicted: number;

  constructor(id: string | null, evicted: number) {
    this.id = id === null ? null : copyDetachedFromSource(id);
    this.evicted = evicted;
    this.overhead = 256 + 2 * (id?.length ?? 0);
  }
}

class Session {
  readonly member: Member;
  readonly id: string;
  readonly overhead: number;
  readonly paths = new Map<DocumentPath, SeenVersion>();
  lastAt = -Infinity;
  ordered = true;
  evicted: number;

  constructor(member: Member, id: string) {
    this.member = member;
    this.evicted = member.evicted;
    this.id = copyDetachedFromSource(id);
    this.overhead = 512 + 2 * id.length;
  }
}

export interface SeenSnapshot {
  readonly documentPath: DocumentPath;
  readonly version: StoredHeadVersion;
}

export interface ConnectionView {
  windowStart(): number;
  lastSeen(connection: string, documentPath: DocumentPath): StoredHeadVersion | undefined;
  seenBy(connection: string): SeenSnapshot[];
  mark(): number;
  remember(connection: string, seen: Iterable<SeenDocument>, since?: number): void;
}

export class ConnectionViews implements ConnectionView {
  private readonly members = new Map<string | null, Member>();
  private readonly now: () => number;
  private readonly limits: typeof DEFAULT_LIMITS;
  private entries = 0;
  private sessions = 0;
  private bytes = 0;
  private order = 0;
  private earliest = Infinity;
  private evicted = -1;

  constructor(now: () => number = Date.now, bounds: Partial<typeof DEFAULT_LIMITS> = {}) {
    this.now = now;
    this.limits = { ...DEFAULT_LIMITS, ...bounds };
  }

  forMember(id: string | null): ConnectionView {
    if (id === null)
      return {
        windowStart: () => this.windowStart(),
        lastSeen: () => undefined,
        seenBy: () => [],
        mark: () => this.mark(),
        remember: () => {},
      };
    return {
      windowStart: () => this.windowStart(),
      lastSeen: (connection, path) => this.lastSeenBy(id, connection, path),
      seenBy: (connection) => this.snapshot(id, connection),
      mark: () => this.mark(),
      remember: (connection, seen, since) => this.record(id, connection, seen, since),
    };
  }

  windowStart(): number {
    return this.now() - DUPLICATE_WINDOW_MS;
  }

  mark(): number {
    return this.order;
  }

  lastSeen(connection: string, documentPath: DocumentPath): StoredHeadVersion | undefined {
    return this.lastSeenBy(null, connection, documentPath);
  }

  seenBy(connection: string): SeenSnapshot[] {
    return this.snapshot(null, connection);
  }

  remember(connection: string, seen: Iterable<SeenDocument>, since?: number): void {
    this.record(null, connection, seen, since);
  }

  private lastSeenBy(
    owner: string | null,
    connection: string,
    documentPath: DocumentPath,
  ): StoredHeadVersion | undefined {
    const entry = this.members.get(owner)?.sessions.get(connection)?.paths.get(documentPath);
    return entry && entry.epoch !== null && entry.at > this.windowStart()
      ? { epoch: entry.epoch, seq: entry.seq }
      : undefined;
  }

  private snapshot(owner: string | null, connection: string): SeenSnapshot[] {
    const start = this.windowStart();
    const snapshot: SeenSnapshot[] = [];
    const session = this.members.get(owner)?.sessions.get(connection);
    if (session) {
      for (const [documentPath, entry] of session.paths)
        if (entry.epoch !== null && entry.at > start)
          snapshot.push({ documentPath, version: { epoch: entry.epoch, seq: entry.seq } });
    }
    return snapshot;
  }

  private release(session: Session, path: DocumentPath, entry: SeenVersion) {
    const { member } = session;
    session.paths.delete(path);
    member.entries--;
    this.entries--;
    const bytes = entryBytes(path, entry);
    member.bytes -= bytes;
    this.bytes -= bytes;
  }

  private remove(session: Session, path: DocumentPath, entry: SeenVersion, evicted = false) {
    const { member } = session;
    if (evicted) session.evicted = this.order++;
    this.release(session, path, entry);
    let bytes = 0;
    if (session.paths.size === 0) {
      member.sessions.delete(session.id);
      member.evicted = Math.max(member.evicted, session.evicted);
      this.sessions--;
      bytes += session.overhead;
    }
    if (member.entries === 0) {
      this.members.delete(member.id);
      this.evicted = Math.max(this.evicted, member.evicted);
      bytes += member.overhead;
    }
    member.bytes -= bytes;
    this.bytes -= bytes;
  }

  private drop(session: Session) {
    for (const [path, entry] of session.paths) this.remove(session, path, entry, true);
  }

  private prune(start: number) {
    if (this.earliest > start) return;
    this.earliest = Infinity;
    for (const member of this.members.values()) {
      for (const session of member.sessions.values()) {
        for (const [path, entry] of session.paths) {
          if (entry.at <= start) this.remove(session, path, entry);
          else {
            this.earliest = Math.min(this.earliest, entry.at);
            if (session.ordered) break;
          }
        }
      }
    }
  }

  private aboveShare(cap: number, usage: (member: Member) => number): Member | undefined {
    let largest = cap / this.members.size;
    let holder: Member | undefined;
    for (const member of this.members.values()) {
      const used = usage(member);
      if (used > largest) {
        largest = used;
        holder = member;
      }
    }
    return holder;
  }

  private removeOldest(sessions: Iterable<Session>) {
    let oldest: { session: Session; path: DocumentPath; entry: SeenVersion } | undefined;
    for (const session of sessions) {
      for (const [path, entry] of session.paths) {
        if (!oldest || entry.order < oldest.entry.order) oldest = { session, path, entry };
        break;
      }
    }
    if (oldest) this.remove(oldest.session, oldest.path, oldest.entry, true);
  }

  private trimMember(session: Session) {
    const { member } = session;
    const { memberEntries, memberSessions, memberBytes } = this.limits;
    for (const other of member.sessions.values()) {
      if (
        member.sessions.size <= memberSessions &&
        member.entries <= memberEntries &&
        member.bytes <= memberBytes
      )
        return;
      if (other === session) break;
      this.drop(other);
    }
    while (member.bytes > memberBytes || member.entries > memberEntries)
      this.removeOldest([session]);
  }

  private trimBrain() {
    const { brainSessions, brainBytes, brainEntries } = this.limits;
    while (this.sessions > brainSessions) {
      const holder = this.aboveShare(brainSessions, (member) => member.sessions.size);
      const coldest = holder?.sessions.values().next().value;
      if (coldest) this.drop(coldest);
    }
    while (this.bytes > brainBytes) {
      const holder = this.aboveShare(brainBytes, (member) => member.bytes);
      if (holder) this.removeOldest(holder.sessions.values());
    }
    if (this.entries > brainEntries) {
      const holder = this.aboveShare(brainEntries, (member) => member.entries);
      if (holder) this.removeOldest(holder.sessions.values());
    }
  }

  private admitted(
    member: Member | undefined,
    connection: string,
    seen: Iterable<SeenDocument>,
    since: number | undefined,
  ): Map<DocumentPath, Admitted> {
    const session = member?.sessions.get(connection);
    const evicted = session?.evicted ?? member?.evicted ?? this.evicted;
    const overlaps = (order: number) => since !== undefined && order >= since;
    const admitted = new Map<DocumentPath, Admitted>();
    for (const { documentPath, version } of seen) {
      if (!version) continue;
      const earlier = admitted.get(documentPath);
      const stored = session?.paths.get(documentPath);
      let next: Admitted | undefined;
      if (earlier !== undefined)
        next = earlier.epoch === null || older(earlier, version) ? undefined : version;
      else if (stored === undefined) next = overlaps(evicted) ? UNKNOWN : version;
      else if (stored.epoch === null) next = overlaps(stored.order) ? UNKNOWN : version;
      else next = older(stored, version) ? undefined : version;
      if (next === undefined) continue;
      admitted.delete(documentPath);
      admitted.set(documentPath, next);
    }
    return admitted;
  }

  private record(
    owner: string | null,
    connection: string,
    seen: Iterable<SeenDocument>,
    since: number | undefined,
  ): void {
    const at = this.now();
    this.prune(at - DUPLICATE_WINDOW_MS);
    const admitted = this.admitted(this.members.get(owner), connection, seen, since);
    if (admitted.size === 0) return;
    const member = this.members.get(owner) ?? new Member(owner, this.evicted);
    const session = member.sessions.get(connection) ?? new Session(member, connection);
    const { sessionPaths, memberBytes, brainBytes } = this.limits;
    const available = Math.min(memberBytes, brainBytes) - session.overhead - member.overhead;
    let touched = false;
    for (const [documentPath, version] of admitted) {
      const prior = session.paths.get(documentPath);
      let bytes = entryBytes(documentPath, version);
      if (bytes > available) {
        if (prior) this.remove(session, documentPath, prior, true);
        continue;
      }
      if (prior) this.release(session, documentPath, prior);
      else if (session.paths.size >= sessionPaths) this.removeOldest([session]);
      if (!this.members.has(member.id)) {
        this.members.set(member.id, member);
        bytes += member.overhead;
      }
      const joining = !member.sessions.has(session.id);
      if (joining) {
        this.sessions++;
        bytes += session.overhead;
      }
      if (!touched || joining) {
        member.sessions.delete(session.id);
        member.sessions.set(session.id, session);
        if (at < session.lastAt) session.ordered = false;
        session.lastAt = at;
        touched = true;
      }
      const order = this.order++;
      session.paths.set(
        storedDocumentPath(copyDetachedFromSource(documentPath)),
        version.epoch === null
          ? { epoch: null, seq: null, at, order }
          : { epoch: copyDetachedFromSource(version.epoch), seq: version.seq, at, order },
      );
      this.earliest = Math.min(this.earliest, at);
      member.entries++;
      member.bytes += bytes;
      this.bytes += bytes;
      this.entries++;
      this.trimMember(session);
      this.trimBrain();
    }
  }
}

export interface BrainConnection {
  readonly id: string;
  readonly views: ConnectionView;
}
