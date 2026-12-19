import { useSyncExternalStore } from 'react';
import {
  addSchemaIncompatibilityNotice,
  attachUpdateSubscribers,
  type DownloadProgress,
  type ReadyUpdate,
  type UpdateNotice,
} from '@/components/UpdateNotices.shared';
import { createHostCount } from '@/lib/host-count';

let notices: UpdateNotice[] = [];
const listeners = new Set<() => void>();
let attached = false;
// precedent #project-scope-as-one-unit app-wide: the update this app has downloaded belongs to the app, not to the open project.
let readyUpdate: ReadyUpdate | null = null;
// precedent #project-scope-as-one-unit app-wide: the app's own update download belongs to the app, not to the open project.
let downloadProgress: DownloadProgress | null = null;
const progressListeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: counts mounted update-notice toasters, which unmount with their window's app header.
const noticeToastHosts = createHostCount<null>();

function notify(): void {
  for (const l of listeners) l();
}

function addNotice(notice: UpdateNotice): void {
  const idx = notices.findIndex((n) => n.id === notice.id);
  if (idx === -1) {
    notices = [...notices, notice];
  } else {
    const next = notices.slice();
    next[idx] = notice;
    notices = next;
  }
  notify();
}

export function dismissNotice(id: string): void {
  const next = notices.filter((n) => n.id !== id);
  if (next.length === notices.length) return;
  notices = next;
  notify();
}

export function getNoticesSnapshot(): UpdateNotice[] {
  return notices;
}

export function subscribeToNotices(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setReadyUpdate(next: ReadyUpdate | null): void {
  readyUpdate = next;
  notify();
}

function setDownloadProgress(next: DownloadProgress | null): void {
  if (next?.percent === downloadProgress?.percent && next?.version === downloadProgress?.version)
    return;
  downloadProgress = next;
  for (const l of progressListeners) l();
}

function subscribeToDownloadProgress(listener: () => void): () => void {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}

function readDownloadProgress(): DownloadProgress | null {
  return downloadProgress;
}

export function useDownloadProgress(): DownloadProgress | null {
  return useSyncExternalStore(
    subscribeToDownloadProgress,
    readDownloadProgress,
    readDownloadProgress,
  );
}

export function hostUpdateNoticeToasts(): () => void {
  return noticeToastHosts.host(null);
}

function subscribeToReadyUpdate(listener: () => void): () => void {
  const stopNotices = subscribeToNotices(listener);
  const stopHosts = noticeToastHosts.subscribe(listener);
  return () => {
    stopNotices();
    stopHosts();
  };
}

function readRelaunchableUpdate(): ReadyUpdate | null {
  return noticeToastHosts.hosted(null) ? readyUpdate : null;
}

export function useReadyUpdate(): ReadyUpdate | null {
  return useSyncExternalStore(
    subscribeToReadyUpdate,
    readRelaunchableUpdate,
    readRelaunchableUpdate,
  );
}

export function installUpdateNoticesBridge(): void {
  if (attached) return;
  if (typeof window === 'undefined') return;
  const bridge = window.okDesktop;
  if (!bridge) return;
  attached = true;
  if (bridge.config?.updateEligibility !== 'self-managed')
    attachUpdateSubscribers(
      bridge,
      addNotice,
      dismissNotice,
      undefined,
      setReadyUpdate,
      setDownloadProgress,
    );
  bridge.state.query().then(
    (snapshot) => {
      if (snapshot.schemaIncompatibility) {
        addSchemaIncompatibilityNotice(
          bridge,
          snapshot.schemaIncompatibility,
          addNotice,
          dismissNotice,
        );
      }
    },
    (err: unknown) => {
      console.warn('[update-notices-store] bridge.state.query() failed', err);
    },
  );
}
