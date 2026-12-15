const MAX_RECORDED_CONNECTIONS = 4096;

export const MAX_KEYS_PER_CONNECTION = 16;

export interface ConnectionKeys {
  readonly sessions: readonly string[];
  readonly presence: readonly string[];
}

export interface RecordedConnectionKeys extends ConnectionKeys {
  readonly droppedKeys: number;
  readonly recordedThrough: number;
}

export interface MintedConnectionKeys {
  readonly session?: string;
  readonly presence?: string;
}

export interface ConnectionKeyLedgerOptions {
  readonly maxRecordedConnections?: number;
  readonly onConnectionsEvicted?: (connections: number) => void;
  readonly onKeysDropped?: (keys: number) => void;
}

interface RecordedKeys {
  readonly sessions: Map<string, number>;
  readonly presence: Map<string, number>;
  droppedKeys: number;
}

function forgetActed(recorded: Map<string, number>, acted: readonly string[], through: number) {
  for (const key of acted) {
    const at = recorded.get(key);
    if (at !== undefined && at <= through) recorded.delete(key);
  }
}

export class ConnectionKeyLedger {
  private readonly entries = new Map<string, RecordedKeys>();
  private readonly evicted = new Set<string>();
  private readonly pinned = new Set<string>();
  private readonly presenceObservers = new Set<(connectionId: string, key: string) => void>();
  private readonly maxRecordedConnections: number;
  private readonly onConnectionsEvicted: (connections: number) => void;
  private readonly onKeysDropped: (keys: number) => void;
  private recordings = 0;

  constructor(options: ConnectionKeyLedgerOptions = {}) {
    this.maxRecordedConnections = options.maxRecordedConnections ?? MAX_RECORDED_CONNECTIONS;
    this.onConnectionsEvicted = options.onConnectionsEvicted ?? (() => {});
    this.onKeysDropped = options.onKeysDropped ?? (() => {});
  }

  record(connectionId: string, minted: MintedConnectionKeys): void {
    if (minted.session === undefined && minted.presence === undefined) return;
    const entry = this.entries.get(connectionId) ?? {
      sessions: new Map<string, number>(),
      presence: new Map<string, number>(),
      droppedKeys: 0,
    };
    this.entries.delete(connectionId);
    this.entries.set(connectionId, entry);
    this.evicted.delete(connectionId);
    this.recordings += 1;
    if (minted.session !== undefined) this.addKey(entry, entry.sessions, minted.session);
    if (minted.presence !== undefined) this.addKey(entry, entry.presence, minted.presence);
    this.evictUnpinned();
    if (minted.presence !== undefined)
      for (const observe of this.presenceObservers) observe(connectionId, minted.presence);
  }

  observePresence(observer: (connectionId: string, key: string) => void): () => void {
    this.presenceObservers.add(observer);
    return () => this.presenceObservers.delete(observer);
  }

  keysFor(connectionId: string): RecordedConnectionKeys | undefined {
    const entry = this.entries.get(connectionId);
    return entry === undefined
      ? undefined
      : {
          sessions: [...entry.sessions.keys()],
          presence: [...entry.presence.keys()],
          droppedKeys: entry.droppedKeys,
          recordedThrough: this.recordings,
        };
  }

  wasEvicted(connectionId: string): boolean {
    return this.evicted.has(connectionId);
  }

  pin(connectionId: string): void {
    this.pinned.add(connectionId);
  }

  unpin(connectionId: string, acted: RecordedConnectionKeys | undefined): void {
    this.pinned.delete(connectionId);
    this.evicted.delete(connectionId);
    const entry = this.entries.get(connectionId);
    if (entry === undefined) return;
    if (acted !== undefined) {
      forgetActed(entry.sessions, acted.sessions, acted.recordedThrough);
      forgetActed(entry.presence, acted.presence, acted.recordedThrough);
      entry.droppedKeys = 0;
    }
    if (entry.sessions.size === 0 && entry.presence.size === 0) this.entries.delete(connectionId);
    else this.evictUnpinned();
  }

  private addKey(entry: RecordedKeys, keys: Map<string, number>, key: string): void {
    keys.delete(key);
    keys.set(key, this.recordings);
    if (keys.size <= MAX_KEYS_PER_CONNECTION) return;
    const [oldest] = keys.keys();
    if (oldest === undefined) return;
    keys.delete(oldest);
    entry.droppedKeys += 1;
    this.onKeysDropped(1);
  }

  private evictUnpinned(): void {
    let evicted = 0;
    for (const connectionId of this.entries.keys()) {
      if (this.entries.size <= this.maxRecordedConnections) break;
      if (this.pinned.has(connectionId)) continue;
      this.entries.delete(connectionId);
      this.rememberEvicted(connectionId);
      evicted += 1;
    }
    if (evicted > 0) this.onConnectionsEvicted(evicted);
  }

  private rememberEvicted(connectionId: string): void {
    this.evicted.add(connectionId);
    if (this.evicted.size <= this.maxRecordedConnections) return;
    const [oldest] = this.evicted;
    if (oldest !== undefined) this.evicted.delete(oldest);
  }
}
