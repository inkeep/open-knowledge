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
  read(documentPath: string, held: HeldConflict | null): ConflictReading;
  subscribe(listener: () => void): () => void;
  reconnect(documentPath: string): void;
  remove(documentPath: string, hadOpenProvider: boolean): void;
}

export interface ConflictHeldRemoval {
  docDeleted(input: { documentPath: string; hadOpenProvider: boolean }): void;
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
  documentPath: string,
  detail: Record<string, string> = {},
): void {
  console[level](
    JSON.stringify({ event, kind: 'deleted', fromDocumentPath: documentPath, ...detail }),
  );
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

  function settle(documentPath: string): void {
    const entry = waiting.get(documentPath);
    if (entry !== undefined) disarm(entry);
    waiting.delete(documentPath);
  }

  function end(documentPath: string, entry: Waiting, detail: Record<string, string>): void {
    settle(documentPath);
    log('warn', 'removal.conflict-hold-ended', documentPath, detail);
    ports.remove(documentPath, entry.hadOpenProvider);
  }

  function apply(documentPath: string, entry: Waiting, reading: ConflictReading): void {
    if (reading.kind === 'unknown') {
      if (entry.armed !== null) {
        entry.armed.why = reading.why;
        return;
      }
      const timer = setTimeout(
        () => {
          end(documentPath, entry, { cause: 'state-unavailable', why: armed.why });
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
      if (entry.held === null) log('info', 'removal.cleanup-held-by-conflict', documentPath);
      entry.held = { relPath: reading.relPath, sinceMs: reading.sinceMs };
      return;
    }
    if (entry.held === null) {
      settle(documentPath);
      ports.remove(documentPath, entry.hadOpenProvider);
      return;
    }
    if (reading.kind === 'unbound') {
      end(documentPath, entry, { cause: 'no-folder-state' });
      return;
    }
    settle(documentPath);
    if (reading.resolved) log('info', 'removal.cleanup-released-by-resolution', documentPath);
    else log('warn', 'removal.conflict-hold-cleared-unresolved', documentPath);
    ports.reconnect(documentPath);
  }

  function review(): void {
    for (const [documentPath, entry] of waiting)
      apply(documentPath, entry, ports.read(documentPath, entry.held));
    releaseIfIdle();
  }

  return {
    docDeleted({ documentPath, hadOpenProvider }) {
      if (waiting.has(documentPath)) return;
      const reading = ports.read(documentPath, null);
      if (reading.kind === 'clear' || reading.kind === 'unbound') {
        ports.remove(documentPath, hadOpenProvider);
        return;
      }
      const entry: Waiting = { hadOpenProvider, held: null, armed: null };
      waiting.set(documentPath, entry);
      apply(documentPath, entry, reading);
      if (unsubscribe === null) unsubscribe = ports.subscribe(review);
      releaseIfIdle();
    },
    dispose() {
      for (const documentPath of waiting.keys()) settle(documentPath);
      releaseIfIdle();
    },
  };
}

interface ReconnectablePool {
  readonly entries: ReadonlyMap<string, unknown>;
  prewarm(documentPath: string): unknown;
}

export function reconnectHeldDocument(
  pool: ReconnectablePool,
  documentPath: string,
  recycle: (documentPath: string) => void,
): void {
  const before = pool.entries.get(documentPath);
  if (before === undefined) return;
  recycle(documentPath);
  const after = pool.entries.get(documentPath);
  if (after === undefined) {
    pool.prewarm(documentPath);
    return;
  }
  if (after === before) {
    console.warn(
      JSON.stringify({
        event: 'removal.reconnect-skipped',
        kind: 'deleted',
        fromDocumentPath: documentPath,
      }),
    );
  }
}
