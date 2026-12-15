import { CLIENT_RUNTIME_VERSION_FALLBACK } from '@inkeep/openknowledge-core/client-version';
import {
  type CloudRelease,
  type CloudReleaseRead,
  type CloudReleaseUnreadReason,
  cloudReleaseMismatch,
} from '@inkeep/openknowledge-core/cloud-constants';

const RECHECK_INTERVAL_MS = 5 * 60_000;
export const UNREADABLE_ANSWER_RECHECK_MS = 60_000;

export type CloudReloadReason = 'below-floor' | 'major-behind' | 'unreadable-answer';

export interface CloudReleaseWatchOptions {
  readonly appVersion: string;
  readonly loadedBuild: string | null;
  readonly readRelease: (signal: AbortSignal) => Promise<CloudReleaseRead>;
  readonly onReloadNeeded: (reason: CloudReloadReason) => void;
  readonly cadence?: (check: () => void) => () => void;
  readonly unreadableAnswers: (listener: () => void) => () => void;
}

function versionIsKnown(appVersion: string): boolean {
  return appVersion !== CLIENT_RUNTIME_VERSION_FALLBACK;
}

type CloudReleaseTrigger = 'version' | 'unreadable-answer';

function reportTriggersOff(opts: CloudReleaseWatchOptions): void {
  const off: CloudReleaseTrigger[] = [];
  if (!versionIsKnown(opts.appVersion)) off.push('version');
  if (opts.loadedBuild === null) off.push('unreadable-answer');
  if (off.length === 0) return;
  console.warn(
    JSON.stringify({
      event: 'ok-cloud-release-watch-off',
      triggers: off,
      appVersion: opts.appVersion,
    }),
  );
}

function versionReloadReason(release: CloudRelease, appVersion: string): CloudReloadReason | null {
  if (!versionIsKnown(appVersion)) return null;
  const mismatch = cloudReleaseMismatch(release, appVersion);
  if (mismatch === 'update-desktop') return 'below-floor';
  if (mismatch === 'tools-diverged') return 'major-behind';
  return null;
}

export function browserReleaseCadence(check: () => void): () => void {
  const checkWhenVisible = (): void => {
    if (document.visibilityState === 'visible') check();
  };
  const timer = setInterval(checkWhenVisible, RECHECK_INTERVAL_MS);
  window.addEventListener('online', check);
  document.addEventListener('visibilitychange', checkWhenVisible);
  check();
  return () => {
    clearInterval(timer);
    window.removeEventListener('online', check);
    document.removeEventListener('visibilitychange', checkWhenVisible);
  };
}

export function watchCloudRelease(opts: CloudReleaseWatchOptions): () => void {
  reportTriggersOff(opts);
  const stopController = new AbortController();
  let unreadReported = false;
  let checking = false;
  let unreadableAnswerPending = false;
  let sameBuildRuledAt: number | null = null;
  const stopCadence = (opts.cadence ?? browserReleaseCadence)(check);
  const stopUnreadable = opts.unreadableAnswers(onUnreadableAnswer);
  return stop;

  function onUnreadableAnswer(): void {
    unreadableAnswerPending = true;
    if (sameBuildRuledAt !== null && Date.now() - sameBuildRuledAt < UNREADABLE_ANSWER_RECHECK_MS) {
      return;
    }
    check();
  }

  function check(): void {
    if (stopController.signal.aborted || checking) return;
    checking = true;
    void opts
      .readRelease(stopController.signal)
      .finally(() => {
        checking = false;
      })
      .then(settle);
  }

  function settle(read: CloudReleaseRead): void {
    if (stopController.signal.aborted || read.kind === 'aborted') return;
    if (read.kind === 'unread') {
      reportUnread(read.reason);
      return;
    }
    const comparesBuild = unreadableAnswerPending;
    unreadableAnswerPending = false;
    const reason = reloadReason(read.release, comparesBuild);
    if (reason === null) {
      if (comparesBuild) sameBuildRuledAt = Date.now();
      return;
    }
    console.warn(
      JSON.stringify({
        event: 'ok-cloud-reload-needed',
        reason,
        appVersion: opts.appVersion,
        minAppVersion: read.release.minAppVersion,
        appMajor: read.release.appMajor,
        loaded: opts.loadedBuild,
        served: read.release.buildSha,
      }),
    );
    stop();
    opts.onReloadNeeded(reason);
  }

  function reloadReason(release: CloudRelease, comparesBuild: boolean): CloudReloadReason | null {
    const byVersion = versionReloadReason(release, opts.appVersion);
    if (byVersion !== null) return byVersion;
    if (!comparesBuild) return null;
    const served = release.buildSha;
    return opts.loadedBuild !== null && served !== null && served !== opts.loadedBuild
      ? 'unreadable-answer'
      : null;
  }

  function reportUnread(reason: CloudReleaseUnreadReason): void {
    if (unreadReported || reason === 'network' || reason === 'timeout') return;
    unreadReported = true;
    console.warn(JSON.stringify({ event: 'ok-cloud-release-unread', reason }));
  }

  function stop(): void {
    stopController.abort();
    stopCadence();
    stopUnreadable();
  }
}
