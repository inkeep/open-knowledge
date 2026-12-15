import { createContext, type ReactNode, use, useEffect, useState } from 'react';
import { useDocumentContext } from '@/editor/DocumentContext';
import { awaitPageAnswer } from '@/editor/sync-promise';
import {
  awaitCloudAnswer,
  bindCloudConnectionSocket,
  type CloudConnection,
  cloudConnectionLost,
  useCloudConnection,
} from '@/lib/cloud-connection';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import { listOfflineAssets } from '@/lib/offline-assets';

export interface OfflineAvailability {
  readonly docs: ReadonlySet<string>;
  readonly files: ReadonlyMap<string, string>;
}

interface OfflineStatus {
  readonly cloud: boolean;
  readonly connection: CloudConnection;
  readonly availability: OfflineAvailability | null;
}

const AVAILABILITY_REFRESH_MS = 3_000;

const OfflineStatusContext = createContext<OfflineStatus>({
  cloud: false,
  connection: 'synced',
  availability: null,
});

function sameMembers(current: ReadonlySet<string>, next: readonly string[]): boolean {
  return current.size === next.length && next.every((name) => current.has(name));
}

function sameVersions(
  current: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>,
): boolean {
  return (
    current.size === next.size &&
    [...next].every(([path, version]) => current.get(path) === version)
  );
}

function sameAvailability(current: OfflineAvailability | null, next: OfflineAvailability): boolean {
  return (
    current !== null &&
    sameMembers(current.docs, [...next.docs]) &&
    sameVersions(current.files, next.files)
  );
}

function watchOfflineAvailability(
  pool: NonNullable<ReturnType<typeof useDocumentContext>['providerPool']>,
  onChange: (availability: OfflineAvailability) => void,
): () => void {
  let cancelled = false;
  let loading = false;
  let again = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      void load();
    }, AVAILABILITY_REFRESH_MS);
  };
  const load = async () => {
    if (loading) {
      again = true;
      return;
    }
    loading = true;
    try {
      const [docs, files] = await Promise.all([pool.listLocalCopies(), listOfflineAssets()]);
      if (!cancelled) onChange({ docs, files });
    } finally {
      loading = false;
      if (again && !cancelled) {
        again = false;
        schedule();
      }
    }
  };
  void load();
  const stopUnsynced = pool.addUnsyncedWorkListener(schedule);
  return () => {
    cancelled = true;
    stopUnsynced();
    if (timer !== null) clearTimeout(timer);
  };
}

export function OfflineStatusProvider({ children }: { children: ReactNode }) {
  const { activeProvider, collaborationSession, providerPool, readOnlyDocument } =
    useDocumentContext();
  const cloud = isCloudBrain() && readOnlyDocument === undefined;
  const session = cloud ? (collaborationSession ?? null) : null;
  const pool = cloud ? (providerPool ?? null) : null;
  const pageProvider = cloud ? (activeProvider ?? null) : null;
  const connection = useCloudConnection();
  const [availability, setAvailability] = useState<OfflineAvailability | null>(null);

  useEffect(() => {
    if (session === null) return;
    return bindCloudConnectionSocket(session.websocket, () => session.closedOnPurpose);
  }, [session]);

  useEffect(() => {
    if (pageProvider === null) return;
    return awaitPageAnswer(pageProvider, () => awaitCloudAnswer('page'));
  }, [pageProvider]);

  const lost = cloudConnectionLost(connection);
  useEffect(() => {
    if (pool === null || !lost) {
      setAvailability(null);
      return;
    }
    return watchOfflineAvailability(pool, (next) =>
      setAvailability((current) => (sameAvailability(current, next) ? current : next)),
    );
  }, [pool, lost]);

  return (
    <OfflineStatusContext value={{ cloud, connection, availability }}>
      {children}
    </OfflineStatusContext>
  );
}

export function useOfflineStatus(): OfflineStatus {
  return use(OfflineStatusContext);
}
