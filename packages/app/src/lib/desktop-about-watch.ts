import { useEffect, useState } from 'react';
import type {
  OkAboutInfo,
  OkDesktopBridge,
  OkUpdateManualCheckInfo,
} from '@/lib/desktop-bridge-types';

export const UPDATE_CHECKS_REREAD_INTERVAL_MS = 3000;
export const UPDATE_CHECKS_REREAD_LIMIT = 20;

export interface DesktopAboutWatch {
  readonly logLabel: string;
  readonly onAbout: (about: OkAboutInfo) => void;
  readonly onManualCheck?: (info: OkUpdateManualCheckInfo) => void;
}

export function watchDesktopAbout(bridge: OkDesktopBridge, watch: DesktopAboutWatch): () => void {
  if (bridge.config?.updateEligibility === 'self-managed') return () => {};
  let cancelled = false;
  let latest = 0;
  let scheduledRereads = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const scheduleReread = () => {
    if (scheduledRereads >= UPDATE_CHECKS_REREAD_LIMIT) return;
    scheduledRereads += 1;
    timer = setTimeout(read, UPDATE_CHECKS_REREAD_INTERVAL_MS);
  };
  const read = () => {
    clearTimeout(timer);
    timer = undefined;
    latest += 1;
    const current = latest;
    bridge.state
      .query()
      .then((snapshot) => {
        if (cancelled || current !== latest || !snapshot.about) return;
        watch.onAbout(snapshot.about);
        if (snapshot.about.updateChecks === 'unavailable') scheduleReread();
      })
      .catch((err: unknown) => {
        console.warn(`[${watch.logLabel}] bridge.state.query() failed`, err);
        if (cancelled || current !== latest) return;
        scheduleReread();
      });
  };
  const readWhenVisible = () => {
    if (document.visibilityState === 'visible') read();
  };
  read();
  window.addEventListener('focus', read);
  document.addEventListener('visibilitychange', readWhenVisible);
  const unsubscribeManualCheck = bridge.onUpdateManualCheck((info) => {
    watch.onManualCheck?.(info);
    read();
  });
  return () => {
    cancelled = true;
    clearTimeout(timer);
    window.removeEventListener('focus', read);
    document.removeEventListener('visibilitychange', readWhenVisible);
    unsubscribeManualCheck();
  };
}

export function useUpdateChecksAvailable(bridge: OkDesktopBridge | undefined): boolean {
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    return watchDesktopAbout(bridge, {
      logLabel: 'app-update-required',
      onAbout: (about) => setAvailable(about.updateChecks === 'available'),
    });
  }, [bridge]);

  return available;
}
