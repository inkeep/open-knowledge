import type { HocuspocusProvider } from '@hocuspocus/provider';
import { createContext, use, useEffect, useState } from 'react';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { serializeAuthToken } from '@/lib/auth-token';
import { browserClientVersionTokenFields } from '@/lib/client-version';
import type { CollaborationSession } from '@/lib/collaboration-session';
import { useCollaborationSession } from '@/lib/collaboration-session-context';
import { reconcileBoardWatcher } from '@/lib/excalidraw-presence';
import {
  createCollaborationProvider,
  manageCollaborationProvider,
} from '@/lib/managed-collaboration-provider';
import { isSystemDoc } from '../is-system-doc';

interface LiveDocSubscriber {
  onUpdate: () => void;
  onSynced: () => void;
  onResuming?: () => void;
}

export interface LiveDocPoolEntry {
  provider: HocuspocusProvider;
  ySource: Y.Text;
  readonly refcount: number;
  synced: boolean;
  suspended: boolean;
  subscribe: (subscriber: LiveDocSubscriber) => () => void;
}

interface InternalPoolEntry extends LiveDocPoolEntry {
  refcount: number;
}

const liveDocPool = new Map<string, InternalPoolEntry>();

export const LIVE_DOC_POOL_MAX = 30;
export const LIVE_DOC_OBSERVE_DEBOUNCE_MS = 150;
export const LIVE_DOC_SYNC_WATCHDOG_MS = 10_000;

export type AcquireLiveDocResult =
  | { ok: true; entry: LiveDocPoolEntry }
  | { ok: false; reason: 'inadmissible' | 'at-capacity' | 'refused' };

export const LiveDocAccessContext = createContext(true);

function refuseLiveDoc(): AcquireLiveDocResult {
  return { ok: false, reason: 'refused' };
}

export function useLiveDocAcquirer(): (
  documentPath: string,
  session: CollaborationSession,
) => AcquireLiveDocResult {
  return use(LiveDocAccessContext) ? acquireLiveDocProvider : refuseLiveDoc;
}

export function acquireLiveDocProvider(
  documentPath: string,
  session: CollaborationSession,
): AcquireLiveDocResult {
  if (isSystemDoc(documentPath)) return { ok: false, reason: 'inadmissible' };
  const key = `${session.id}|${documentPath}`;
  const existing = liveDocPool.get(key);
  if (existing) {
    existing.refcount += 1;
    return { ok: true, entry: existing };
  }
  if (liveDocPool.size >= LIVE_DOC_POOL_MAX) {
    console.warn(
      `[LiveDoc] provider pool at capacity (${LIVE_DOC_POOL_MAX}); refusing "${documentPath}". Live by-reference embeds and mirrors across all visible documents share this pool.`,
    );
    return { ok: false, reason: 'at-capacity' };
  }
  const yDoc = new Y.Doc();
  const provider = createCollaborationProvider(
    {
      name: documentPath,
      document: yDoc,
      token: serializeAuthToken('live-embed', browserClientVersionTokenFields()),
    },
    session,
  );
  const subscribers = new Set<LiveDocSubscriber>();
  const entry: InternalPoolEntry = {
    provider,
    ySource: yDoc.getText('source'),
    refcount: 1,
    synced: false,
    suspended: false,
    subscribe: (subscriber) => {
      subscribers.add(subscriber);
      return () => {
        subscribers.delete(subscriber);
      };
    },
  };
  provider.on('close', () => {
    entry.synced = false;
    if (!entry.suspended) for (const sub of subscribers) sub.onResuming?.();
  });
  provider.on('synced', ({ state }: { state?: boolean } = {}) => {
    if (state === false) return;
    entry.synced = true;
    for (const sub of subscribers) sub.onSynced();
  });
  entry.ySource.observe(() => {
    for (const sub of subscribers) sub.onUpdate();
  });
  const { awareness } = provider;
  awareness?.on('change', (_changes: unknown, origin: unknown) => {
    if (origin === 'local' && !entry.suspended) reconcileBoardWatcher(awareness);
  });
  liveDocPool.set(key, entry);
  manageCollaborationProvider(provider, {
    onSuspend: () => {
      entry.suspended = true;
    },
    onResume: () => {
      entry.suspended = false;
      entry.synced = false;
      for (const subscriber of subscribers) subscriber.onResuming?.();
    },
  });
  return { ok: true, entry };
}

export function releaseLiveDocProvider(documentPath: string, session: CollaborationSession): void {
  const key = `${session.id}|${documentPath}`;
  const entry = liveDocPool.get(key);
  if (!entry) return;
  entry.refcount -= 1;
  if (entry.refcount <= 0) {
    try {
      entry.provider.destroy();
    } catch (err) {
      console.warn('[LiveDoc] provider.destroy() failed during release', { documentPath, err });
    }
    liveDocPool.delete(key);
  }
}

export function __liveDocPoolSize(): number {
  return liveDocPool.size;
}

export function disposeLiveDocPool(): void {
  for (const [key, entry] of liveDocPool) {
    try {
      entry.provider.destroy();
    } catch (err) {
      console.warn('[LiveDoc] provider.destroy() failed during dispose', { key, err });
    }
  }
  liveDocPool.clear();
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    disposeLiveDocPool();
  });
}

export type LiveDocTextStatus =
  | { kind: 'loading' }
  | { kind: 'ready'; text: string }
  | { kind: 'empty' }
  | { kind: 'unreachable' }
  | { kind: 'at-capacity' };

function reuseIfSame(prev: LiveDocTextStatus, next: LiveDocTextStatus): LiveDocTextStatus {
  if (prev.kind !== next.kind) return next;
  if (prev.kind === 'ready' && next.kind === 'ready' && prev.text !== next.text) return next;
  return prev;
}

function refusedLiveDocTextStatus(
  documentPath: string,
  reason: Extract<AcquireLiveDocResult, { ok: false }>['reason'],
): LiveDocTextStatus {
  switch (reason) {
    case 'at-capacity':
      return { kind: 'at-capacity' };
    case 'inadmissible':
      return { kind: 'unreachable' };
    case 'refused':
      console.warn('[LiveDoc] live-document access is off here; refused', { documentPath });
      return { kind: 'loading' };
  }
}

export interface LiveDoc {
  readonly status: LiveDocTextStatus;
  readonly statusPath: string | null;
  readonly awareness: Awareness | null;
}

export function useLiveDoc(documentPath: string | null, retryToken = 0): LiveDoc {
  const collaborationSession = useCollaborationSession();
  const acquireLiveDoc = useLiveDocAcquirer();
  const [status, setStatus] = useState<LiveDocTextStatus>({ kind: 'loading' });
  const [statusPath, setStatusPath] = useState(documentPath);
  const [awareness, setAwareness] = useState<Awareness | null>(null);

  useEffect(() => {
    void retryToken;
    setStatusPath(documentPath);
    if (!documentPath) {
      setStatus({ kind: 'unreachable' });
      return;
    }
    if (!collaborationSession) {
      setStatus({ kind: 'loading' });
      return;
    }
    setStatus((prev) => reuseIfSame(prev, { kind: 'loading' }));

    const acquired = acquireLiveDoc(documentPath, collaborationSession);
    if (!acquired.ok) {
      setStatus(refusedLiveDocTextStatus(documentPath, acquired.reason));
      return;
    }
    const { entry } = acquired;
    setAwareness(entry.provider.awareness);

    const recomputeNow = () => {
      const text = entry.ySource.toString();
      const next: LiveDocTextStatus = !text
        ? entry.synced
          ? { kind: 'empty' }
          : { kind: 'loading' }
        : { kind: 'ready', text };
      setStatus((prev) => reuseIfSame(prev, next));
    };

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const startWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        if (!entry.synced && !entry.suspended) {
          setStatus({ kind: 'unreachable' });
          releaseOnce();
        }
      }, LIVE_DOC_SYNC_WATCHDOG_MS);
    };
    const unsubscribe = entry.subscribe({
      onUpdate: () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          recomputeNow();
        }, LIVE_DOC_OBSERVE_DEBOUNCE_MS);
      },
      onSynced: () => {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        recomputeNow();
      },
      onResuming: startWatchdog,
    });

    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      setAwareness(null);
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      unsubscribe();
      releaseLiveDocProvider(documentPath, collaborationSession);
    };

    startWatchdog();

    recomputeNow();

    return () => {
      clearTimeout(watchdog);
      releaseOnce();
    };
  }, [collaborationSession, documentPath, retryToken, acquireLiveDoc]);

  return { status, statusPath, awareness };
}

export function useLiveDocText(documentPath: string | null, retryToken = 0): LiveDocTextStatus {
  return useLiveDoc(documentPath, retryToken).status;
}
