import type { CloudFolderPhase } from '@inkeep/openknowledge-core/desktop-bridge';

type UndeterminedWhy = 'unseeded' | 'unread' | CloudFolderPhase;

export interface HeldConflict {
  readonly relPath: string;
  readonly sinceMs: number;
}

export type ConflictReading =
  | { readonly kind: 'unknown'; readonly why: UndeterminedWhy }
  | { readonly kind: 'unbound' }
  | ({ readonly kind: 'conflict' } & HeldConflict)
  | { readonly kind: 'clear'; readonly resolved: boolean };

interface ConflictHeldRemovalPorts {
  read(docName: string, held: HeldConflict | null): ConflictReading;
  subscribe(listener: () => void): () => void;
  reconnect(docName: string): void;
  remove(docName: string, hadOpenProvider: boolean): void;
}

export interface ConflictHeldRemoval {
  docDeleted(input: { docName: string; hadOpenProvider: boolean }): void;
  dispose(): void;
}

interface Waiting {
  readonly hadOpenProvider: boolean;
  held: HeldConflict | null;
  armed: { readonly timer: ReturnType<typeof setTimeout>; why: UndeterminedWhy } | null;
}

export const UNDETERMINED_CONFLICT_LIMIT_MS = 30_000;
export const HELD_UNDETERMINED_CONFLICT_LIMIT_MS = 5 * 60_000;

function log(
  level: 'info' | 'warn',
  event: string,
  docName: string,
  detail: Record<string, string> = {},
): void {
  console[level](JSON.stringify({ event, kind: 'deleted', fromDocName: docName, ...detail }));
}

export function createConflictHeldRemoval(ports: ConflictHeldRemovalPorts): ConflictHeldRemoval {
  const waiting = new Map<string, Waiting>();
  let unsubscribe: (() => void) | null = null;

  function releaseIfIdle(): void {
    if (waiting.size > 0 || unsubscribe === null) return;
    const stop = unsubscribe;
    unsubscribe = null;
    stop();
  }

  function disarm(entry: Waiting): void {
    if (entry.armed !== null) clearTimeout(entry.armed.timer);
    entry.armed = null;
  }

  function settle(docName: string): void {
    const entry = waiting.get(docName);
    if (entry !== undefined) disarm(entry);
    waiting.delete(docName);
  }

  function end(docName: string, entry: Waiting, detail: Record<string, string>): void {
    settle(docName);
    log('warn', 'removal.conflict-hold-ended', docName, detail);
    ports.remove(docName, entry.hadOpenProvider);
  }

  function apply(docName: string, entry: Waiting, reading: ConflictReading): void {
    if (reading.kind === 'unknown') {
      if (entry.armed !== null) {
        entry.armed.why = reading.why;
        return;
      }
      const timer = setTimeout(
        () => {
          end(docName, entry, { cause: 'state-unavailable', why: armed.why });
          releaseIfIdle();
        },
        entry.held === null ? UNDETERMINED_CONFLICT_LIMIT_MS : HELD_UNDETERMINED_CONFLICT_LIMIT_MS,
      );
      const armed = { timer, why: reading.why };
      entry.armed = armed;
      return;
    }
    disarm(entry);
    if (reading.kind === 'conflict') {
      if (entry.held === null) log('info', 'removal.cleanup-held-by-conflict', docName);
      entry.held = { relPath: reading.relPath, sinceMs: reading.sinceMs };
      return;
    }
    if (entry.held === null) {
      settle(docName);
      ports.remove(docName, entry.hadOpenProvider);
      return;
    }
    if (reading.kind === 'unbound') {
      end(docName, entry, { cause: 'no-folder-state' });
      return;
    }
    settle(docName);
    if (reading.resolved) log('info', 'removal.cleanup-released-by-resolution', docName);
    else log('warn', 'removal.conflict-hold-cleared-unresolved', docName);
    ports.reconnect(docName);
  }

  function review(): void {
    for (const [docName, entry] of waiting) apply(docName, entry, ports.read(docName, entry.held));
    releaseIfIdle();
  }

  return {
    docDeleted({ docName, hadOpenProvider }) {
      if (waiting.has(docName)) return;
      const reading = ports.read(docName, null);
      if (reading.kind === 'clear' || reading.kind === 'unbound') {
        ports.remove(docName, hadOpenProvider);
        return;
      }
      const entry: Waiting = { hadOpenProvider, held: null, armed: null };
      waiting.set(docName, entry);
      apply(docName, entry, reading);
      if (unsubscribe === null) unsubscribe = ports.subscribe(review);
      releaseIfIdle();
    },
    dispose() {
      for (const docName of waiting.keys()) settle(docName);
      releaseIfIdle();
    },
  };
}

interface ReconnectablePool {
  readonly entries: ReadonlyMap<string, unknown>;
  prewarm(docName: string): unknown;
}

export function reconnectHeldDocument(
  pool: ReconnectablePool,
  docName: string,
  recycle: (docName: string) => void,
): void {
  const before = pool.entries.get(docName);
  if (before === undefined) return;
  recycle(docName);
  const after = pool.entries.get(docName);
  if (after === undefined) {
    pool.prewarm(docName);
    return;
  }
  if (after === before) {
    console.warn(
      JSON.stringify({ event: 'removal.reconnect-skipped', kind: 'deleted', fromDocName: docName }),
    );
  }
}
