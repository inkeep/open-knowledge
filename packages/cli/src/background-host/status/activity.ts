import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { agentExpiresAt } from '@inkeep/openknowledge-core/server';
import { isProcessAlive } from '@inkeep/openknowledge-server';

export const AGENT_HEARTBEAT_MS = 60_000;
export const AGENT_HEARTBEAT_PATH = '/_ok/agent';
const PERSIST_EVERY_MS = 30_000;
const HEARTBEAT_PACE_FLOOR_MS = 1_000;
const MISSED_HEARTBEATS_BEFORE_CHECK = 2;

export interface ConnectionSighting {
  readonly heartbeat?: { readonly pipePid?: number | undefined };
}

interface TrackedConnection {
  readonly lastSeen: number;
  readonly heartbeatAt: number | null;
  readonly heartbeatPaceMs: number;
  readonly pipePid: number | null;
}

export interface Activity {
  connection(connectionId: string, sighting: ConnectionSighting): void;
  connections(): number;
  touch(brainId: string): void;
  lastTouched(brainId: string): number | null;
  nextExpiry(): number | null;
  nextOverdue(): number | null;
}

function heartbeatPace(previous: number | null, at: number): number {
  return previous === null
    ? AGENT_HEARTBEAT_MS
    : Math.min(AGENT_HEARTBEAT_MS, Math.max(HEARTBEAT_PACE_FLOOR_MS, at - previous));
}

export function createActivity(options: {
  readonly path: string;
  readonly now?: () => number;
  readonly isAlive?: (pid: number) => boolean;
  readonly onConnectionRemoved?: (connectionId: string) => void;
}): Activity {
  const now = options.now ?? Date.now;
  const isAlive = options.isAlive ?? isProcessAlive;
  const connections = new Map<string, TrackedConnection>();
  const touched = new Map<string, number>();
  try {
    const stored = JSON.parse(readFileSync(options.path, 'utf8')) as { touched?: unknown };
    if (stored.touched && typeof stored.touched === 'object')
      for (const [id, at] of Object.entries(stored.touched))
        if (typeof at === 'number') touched.set(id, at);
  } catch {}
  let persistedAt = 0;
  const persist = () => {
    persistedAt = now();
    mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
    const staging = `${options.path}.${process.pid}`;
    writeFileSync(staging, JSON.stringify({ touched: Object.fromEntries(touched) }), {
      mode: 0o600,
    });
    renameSync(staging, options.path);
  };
  const live = () => {
    const at = now();
    for (const [id, tracked] of connections) {
      const gone =
        at >= agentExpiresAt(tracked) ||
        (tracked.heartbeatAt !== null && tracked.pipePid !== null && !isAlive(tracked.pipePid));
      if (gone) {
        connections.delete(id);
        options.onConnectionRemoved?.(id);
      }
    }
    return connections;
  };
  return {
    connection(connectionId, sighting) {
      const known = connections.get(connectionId);
      const at = now();
      connections.set(connectionId, {
        lastSeen: sighting.heartbeat && known ? known.lastSeen : at,
        heartbeatAt: sighting.heartbeat ? at : (known?.heartbeatAt ?? null),
        heartbeatPaceMs: sighting.heartbeat
          ? heartbeatPace(known?.heartbeatAt ?? null, at)
          : (known?.heartbeatPaceMs ?? AGENT_HEARTBEAT_MS),
        pipePid: sighting.heartbeat?.pipePid ?? known?.pipePid ?? null,
      });
    },
    connections: () => live().size,
    touch(brainId) {
      const first = !touched.has(brainId);
      touched.set(brainId, now());
      if (first || now() - persistedAt >= PERSIST_EVERY_MS) {
        try {
          persist();
        } catch {}
      }
    },
    nextExpiry() {
      let next: number | null = null;
      for (const tracked of live().values()) {
        const until = agentExpiresAt(tracked);
        if (next === null || until < next) next = until;
      }
      return next;
    },
    nextOverdue() {
      const at = now();
      let next: number | null = null;
      for (const tracked of live().values()) {
        if (tracked.heartbeatAt === null || tracked.pipePid === null) continue;
        const due = tracked.heartbeatAt + MISSED_HEARTBEATS_BEFORE_CHECK * tracked.heartbeatPaceMs;
        if (due > at && (next === null || due < next)) next = due;
      }
      return next;
    },
    lastTouched: (brainId) => touched.get(brainId) ?? null,
  };
}
