import type { OutgoingHttpHeaders } from 'node:http';
import { MANUAL_CHECK_WATCHDOG_MS } from '@inkeep/open-knowledge-core';
import type {
  OkV1UpgradeErrorCode,
  OkV1UpgradeOptInFailure,
  OkV1UpgradePhase,
  OkV1UpgradeSnapshot,
} from '@inkeep/open-knowledge-core/desktop-bridge';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type {
  OkUpdateDispatchRequest,
  OkUpdateDispatchResult,
  OkUpdateSetModeFailure,
} from '../shared/ipc-channels.ts';
import type { EventChannels } from '../shared/ipc-events.ts';
import { createHandler } from '../shared/ipc-handler.ts';
import { type SendableWebContents, sendToRenderer } from '../shared/ipc-send.ts';
import { PUBLIC_RELEASES_URL, releaseUrlFor } from '../shared/release-links.ts';
import {
  classifyInstallFailure,
  type LinuxManualInstallContext,
  manualInstallPlanFor,
} from './linux-install-fallback.ts';
import {
  type AppState,
  type OkUpdateMode,
  resolveUpdateMode,
  type UpdateChannel,
} from './state-store.ts';
import {
  buildDormantV1UpgradeSnapshot,
  probeV1UpgradeVersion,
  resolveV1UpgradeFeed,
  scanV1UpgradeImpact,
  V1_MANUAL_DOWNLOAD_URL,
  V1_MIGRATION_GUIDE_URL,
  V1_PROBE_TIMEOUT_MS,
  V1_RELEASE_NOTES_URL,
  type V1ImpactDeps,
  type V1ProbeFetch,
} from './v1-upgrade.ts';
import type { WindowsUpdateSurvivorSweepResult } from './windows-update-survivor-sweep.ts';

const GITHUB_OWNER = 'inkeep';
const GITHUB_REPO = 'open-knowledge';

export interface UpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  channel: string | null;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
  forceDevUpdateConfig: boolean;
  setFeedURL(
    urlOrOptions:
      | string
      | { provider: 'generic'; url: string }
      | { provider: 'github'; owner: string; repo: string },
  ): void;
  requestHeaders: OutgoingHttpHeaders | null;
  on(event: 'checking-for-update', listener: () => void): this;
  on(event: 'update-available', listener: (info: { version?: string }) => void): this;
  on(event: 'update-not-available', listener: (info: { version?: string }) => void): this;
  on(
    event: 'download-progress',
    listener: (info: { percent?: number; bytesPerSecond?: number }) => void,
  ): this;
  on(
    event: 'update-downloaded',
    listener: (info: { version?: string; downloadedFile?: string }) => void,
  ): this;
  on(event: 'error', listener: (err: Error & { code?: string }) => void): this;
  off(event: string, listener: (...args: unknown[]) => void): this;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(): void;
}

export interface IpcMainLike extends Pick<IpcMain, 'handle' | 'removeHandler'> {}

interface Clock {
  setTimeout(cb: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export type DispatchKind =
  | 'update-downloaded-toast-a'
  | 'update-downloaded-deduped'
  | 'update-downloaded-empty-version'
  | 'whats-new-toast-b'
  | 'whats-new-dismiss-broadcast'
  | 'stuck-hint-toast-c'
  | 'check-success'
  | 'error-classified'
  | 'error-unclassified'
  | 'relaunch-now'
  | 'relaunching-broadcast'
  | 'relaunch-failed-rearm'
  | 'relaunch-error-event'
  | 'relaunch-watchdog-fired'
  | 'skipped-dev-mode'
  | 'stale-pending-cleared'
  | 'attempted-install-reconciled'
  | 'install-in-flight-deferred'
  | 'install-never-committed-reoffered'
  | 'install-failed-on-boot'
  | 'install-failed-giveup'
  | 'attempted-install-cross-channel'
  | 'cross-channel-blocked'
  | 'major-version-blocked'
  | 'staged-cache-reclaimed'
  | 'linux-manual-fallback-no-auth'
  | 'linux-manual-fallback-after-error'
  | 'download-skipped-already-staged'
  | 'update-downloaded-install-committed'
  | 'staged-install-rebind'
  | 'download-skipped-install-armed'
  | 'relaunch-refresh-found-newer'
  | 'relaunch-refresh-up-to-date'
  | 'relaunch-refresh-timed-out'
  | 'relaunch-awaited-in-flight-staging'
  | 'relaunch-double-invoke-blocked'
  | 'check-now-already-pending'
  | 'check-now-watchdog-fired'
  | 'check-now-relaunch-chosen'
  | 'check-now-ready-reoffered'
  | 'check-now-download-failed-shown'
  | 'toast-a-deferred-post-update-quiet'
  | 'toast-a-quiet-window-elapsed'
  | 'skipped-updates-off'
  | 'download-skipped-updates-off'
  | 'update-downloaded-quiet'
  | 'install-giveup-reconciled'
  | 'install-failed-after-giveup'
  | 'install-failed-notice-skipped-updates-off'
  | 'stuck-hint-skipped-updates-off'
  | 'downloaded-dismiss-recorded'
  | 'update-mode-changed'
  | 'v1-probe-available'
  | 'v1-probe-dormant'
  | 'v1-probe-error'
  | 'v1-toast-dismissed'
  | 'v1-opt-in-started'
  | 'v1-opt-in-ready'
  | 'v1-opt-in-failed';

interface StartAutoUpdaterOpts {
  updater: UpdaterLike;
  ipcMain: IpcMainLike;
  readState: () => AppState;
  writeState: (next: AppState) => void;
  getPrimaryWindow: () => { webContents: SendableWebContents } | null;
  getAllWindows?: () => readonly { webContents: SendableWebContents }[];
  withV1UpgradeDialogWindow: (
    deliver: (target: { webContents: SendableWebContents }) => void,
  ) => void;
  getAppVersion: () => string;
  buildChannel?: UpdateChannel;
  isPackaged: boolean;
  platform?: NodeJS.Platform;
  arch?: string;
  forceDevBypass?: boolean;
  feedUrl?: string;
  proxyFeed?: {
    base: string;
    channels: ReadonlySet<UpdateChannel>;
    betaChannel?: 'beta' | 'beta-product';
  };
  v1ProbeFetch?: V1ProbeFetch;
  v1ImpactDeps?: V1ImpactDeps;
  whenRendererReady?: (fn: () => void) => void;
  prepareForRelaunch?: () => void | Promise<void>;
  sweepUpdateSurvivors?: () => WindowsUpdateSurvivorSweepResult | undefined;
  reclaimStagedUpdateCache?: () => undefined | Promise<unknown>;
  linuxInstallSupport?: {
    hasGraphicalAuth: () => boolean;
    showManualInstallFallback: (ctx: LinuxManualInstallContext) => undefined | Promise<unknown>;
    stagedInstallerExists?: (path: string) => boolean;
  };
  showCheckNowResult?: (result: CheckNowResult) => undefined | Promise<CheckNowResultResponse>;
  clock?: Clock;
  now?: () => Date;
  random?: () => number;
  onDispatch?: (kind: DispatchKind) => void;
  logger?: Logger;
}

type CheckNowResultResponse = 'relaunch' | 'dismiss';

type StagedRelaunch = 'available' | 'installing' | 'not-pending';

type CheckNowResult =
  | {
      kind: 'available';
      currentVersion: string;
      latestVersion: string;
      download: 'background' | 'manual';
    }
  | {
      kind: 'ready-to-install';
      currentVersion: string;
      stagedVersion: string;
      relaunch: StagedRelaunch;
    }
  | { kind: 'not-available'; currentVersion: string }
  | { kind: 'updater-inactive' }
  | { kind: 'download-failed'; latestVersion: string; message: string }
  | { kind: 'error'; message: string };

export interface StartAutoUpdaterHandle {
  destroy(): void;
  checkForUpdatesNow(): Promise<unknown>;
  getActiveWhatsNew(): { version: string; releaseUrl: string } | null;
  getPendingUpdate(): { version: string } | null;
  getV1UpgradeSnapshot(): OkV1UpgradeSnapshot;
  suppressAutoInstallOnQuit(): void;
  recordInstallHandoffOnQuit(): void;
}

interface Logger {
  info(msg: string, ctx?: object): void;
  warn(msg: string, ctx?: object): void;
  error(msg: string, ctx?: object): void;
  debug(msg: string, ctx?: object): void;
}

const DEFAULT_CLOCK: Clock = {
  setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: (h) => {
    globalThis.clearTimeout(h);
  },
};

const DEFAULT_LOGGER: Logger = {
  info: (msg, ctx) => console.info('[updater]', msg, ctx ?? ''),
  warn: (msg, ctx) => console.warn('[updater]', msg, ctx ?? ''),
  error: (msg, ctx) => console.error('[updater]', msg, ctx ?? ''),
  debug: (msg, ctx) => console.debug('[updater]', msg, ctx ?? ''),
};

export const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

export const UPDATE_CHECK_JITTER_MS = 5 * 60 * 1000;

export const UPDATE_CHECK_DEADLINE_MS = 90_000;

export const RELAUNCH_WATCHDOG_MS = 15_000;

export const MANUAL_CHECK_TIMED_OUT_MESSAGE =
  'The update check took too long to respond. Check your connection and try again.';

export const STUCK_HINT_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

export const INSTALL_FAILURE_MAX_SURFACES = 3;

const INSTALL_IN_FLIGHT_GRACE_MS = 30 * 60 * 1000;

const INSTALL_DEFER_MAX_BOOTS = 3;

export const STUCK_HINT_DOWNLOAD_URL = PUBLIC_RELEASES_URL;

export const UPDATE_CHECK_FAILED_MESSAGE = 'The update check failed. Try again in a moment.';

export const UPDATE_DOWNLOAD_FAILED_MESSAGE = 'Try Check for updates… again in a few minutes.';

export const UPDATE_CHECK_WEDGED_MESSAGE = `OpenKnowledge is still waiting on the update server and will not check again until it restarts. Restart the app, or download the latest build from ${STUCK_HINT_DOWNLOAD_URL}.`;

export const RELAUNCH_REFRESH_CHECK_MS = 4_000;

export const RELAUNCH_REFRESH_DOWNLOAD_MS = 120_000;

export const POST_UPDATE_QUIET_MS = 10 * 60 * 1000;

const WHATS_NEW_LIVE_WINDOW_MS = 60_000;

export { releaseUrlFor };

function errorCode(err: unknown): string | undefined {
  if (!(err instanceof Error) || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

export function isClassifiedUpdaterError(err: unknown): err is Error & { code: string } {
  const code = errorCode(err);
  if (typeof code !== 'string') return false;
  return code.startsWith('ERR_UPDATER_') || code.startsWith('HTTP_ERROR_');
}

export function shouldFallBackFromProxy(err: unknown): boolean {
  const code = errorCode(err);
  if (typeof code !== 'string') return false;
  // UPSTREAM(electron-updater@6.8.4): a proxy check surfaces a channel-file 404 as ERR_UPDATER_CHANNEL_FILE_NOT_FOUND, unparseable channel YAML as ERR_UPDATER_INVALID_UPDATE_INFO, and a manifest version that fails semver as ERR_UPDATER_INVALID_VERSION.
  return (
    /^HTTP_ERROR_5\d{2}$/.test(code) ||
    code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' ||
    code === 'ERR_UPDATER_INVALID_UPDATE_INFO' ||
    code === 'ERR_UPDATER_INVALID_VERSION'
  );
}

export function applyChannelSettings(
  updater: Pick<UpdaterLike, 'channel' | 'allowPrerelease' | 'allowDowngrade'>,
  channel: UpdateChannel,
): void {
  updater.channel = channel;
  updater.allowPrerelease = channel === 'beta';
  updater.allowDowngrade = false;
}

export function channelFromVersion(version: string): UpdateChannel {
  if (typeof version !== 'string' || version === '') return 'latest';
  const stripped = version.split('+', 1)[0] ?? version;
  const match = /^\d+\.\d+\.\d+(?:-([\w.-]+))?$/.exec(stripped);
  if (!match) return 'latest';
  return match[1] ? 'beta' : 'latest';
}

export function majorFromVersion(version: string): number | null {
  if (typeof version !== 'string' || version === '') return null;
  const stripped = version.split('+', 1)[0] ?? version;
  const match = /^(\d+)\.\d+\.\d+(?:-[\w.-]+)?$/.exec(stripped);
  if (!match) return null;
  return Number(match[1]);
}

export function buildCheckNowResultFromError(err: unknown, currentVersion: string): CheckNowResult {
  const code = errorCode(err);
  if (code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND') {
    return { kind: 'not-available', currentVersion };
  }
  const message =
    err instanceof Error
      ? err.message || UPDATE_CHECK_FAILED_MESSAGE
      : typeof err === 'string'
        ? err || UPDATE_CHECK_FAILED_MESSAGE
        : UPDATE_CHECK_FAILED_MESSAGE;
  return { kind: 'error', message };
}

export function versionAtLeast(running: string, pending: string): boolean {
  const parse = (v: string): [number, number, number] | null => {
    if (typeof v !== 'string') return null;
    const stripped = v.split(/[-+]/, 1)[0] ?? v;
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(stripped);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  };
  const r = parse(running);
  const p = parse(pending);
  if (!r || !p) return false;
  if (r[0] !== p[0]) return r[0] > p[0];
  if (r[1] !== p[1]) return r[1] > p[1];
  return r[2] >= p[2];
}

export function installReached(running: string, attempted: string): boolean {
  const parse = (v: string): { mmp: [number, number, number]; pre: string[] } | null => {
    if (typeof v !== 'string') return null;
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v);
    if (!m) return null;
    return {
      mmp: [Number(m[1]), Number(m[2]), Number(m[3])],
      pre: m[4] ? m[4].split('.') : [],
    };
  };
  const r = parse(running);
  const a = parse(attempted);
  if (!r || !a) return true;
  for (let i = 0; i < 3; i++) {
    if (r.mmp[i] !== a.mmp[i]) return (r.mmp[i] as number) > (a.mmp[i] as number);
  }
  if (r.pre.length === 0 && a.pre.length === 0) return true;
  if (r.pre.length === 0) return true;
  if (a.pre.length === 0) return false;
  const len = Math.min(r.pre.length, a.pre.length);
  for (let i = 0; i < len; i++) {
    const ri = r.pre[i] as string;
    const ai = a.pre[i] as string;
    if (ri === ai) continue;
    const rNum = /^\d+$/.test(ri);
    const aNum = /^\d+$/.test(ai);
    if (rNum && aNum) return Number(ri) > Number(ai);
    if (rNum !== aNum) return aNum;
    return ri > ai;
  }
  return r.pre.length >= a.pre.length;
}

function installHandoffAgeMs(handoffAt: number | null, nowMs: number): number | null {
  if (handoffAt === null) return null;
  const elapsed = nowMs - handoffAt;
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
}

function resolveInstallHandoffMoment(state: AppState, stagedAt: number | null): number | null {
  return state.attemptedInstallHandoffAt ?? stagedAt;
}

interface InstallInFlightVerdict {
  attemptedVersion: string;
  handoffAt: number;
  recordedHandoff: boolean;
}

function hasRecordedHandoff(state: AppState): boolean {
  return state.attemptedInstallHandoffAt !== null;
}

function installInFlightAt(
  state: AppState,
  nowMs: number,
  stagedAt: number | null,
  enforceDeferBudget: boolean,
): InstallInFlightVerdict | null {
  const attempted = state.attemptedInstall;
  if (attempted === null) return null;
  const handoffAt = resolveInstallHandoffMoment(state, stagedAt);
  const handoffAgeMs = installHandoffAgeMs(handoffAt, nowMs);
  if (
    handoffAt === null ||
    handoffAgeMs === null ||
    handoffAgeMs > INSTALL_IN_FLIGHT_GRACE_MS ||
    (enforceDeferBudget && state.attemptedInstallDeferredBoots >= INSTALL_DEFER_MAX_BOOTS)
  ) {
    return null;
  }
  return {
    attemptedVersion: attempted,
    handoffAt,
    recordedHandoff: hasRecordedHandoff(state),
  };
}

export function installMayStillBeRunning(
  state: AppState,
  nowMs: number,
  stagedAt: number | null,
): InstallInFlightVerdict | null {
  return installInFlightAt(state, nowMs, stagedAt, true);
}

export function installWasInFlightDuring(
  state: AppState,
  span: { deathFromMs: number; deathToMs: number },
  stagedAt: number | null,
): InstallInFlightVerdict | null {
  const { deathFromMs, deathToMs } = span;
  if (!Number.isFinite(deathToMs)) return null;
  const spanStartMs =
    hasRecordedHandoff(state) && Number.isFinite(deathFromMs)
      ? Math.min(deathFromMs, deathToMs)
      : deathToMs;
  const spanCollapsed = spanStartMs === deathToMs;
  const handoffAt = resolveInstallHandoffMoment(state, stagedAt);
  const anchorMs =
    handoffAt === null ? deathToMs : Math.min(Math.max(handoffAt, spanStartMs), deathToMs);
  return installInFlightAt(state, anchorMs, stagedAt, spanCollapsed);
}

export function startAutoUpdater(opts: StartAutoUpdaterOpts): StartAutoUpdaterHandle {
  const {
    updater,
    ipcMain,
    readState,
    writeState,
    getPrimaryWindow,
    getAllWindows,
    withV1UpgradeDialogWindow,
    getAppVersion,
    buildChannel: configuredBuildChannel,
    isPackaged,
    platform = process.platform,
    arch = process.arch,
    forceDevBypass = false,
    feedUrl,
    proxyFeed,
    v1ProbeFetch = fetch,
    v1ImpactDeps,
    whenRendererReady,
    reclaimStagedUpdateCache,
    linuxInstallSupport,
    showCheckNowResult,
    clock = DEFAULT_CLOCK,
    now = () => new Date(),
    random = Math.random,
    onDispatch,
    logger = DEFAULT_LOGGER,
  } = opts;

  const readUpdateMode = (): OkUpdateMode => resolveUpdateMode(readState().updateMode).mode;
  const updatesOff = (): boolean => readUpdateMode() === 'off';
  let autoInstallSuppressed = false;
  const applyAutoInstallOnQuit = (): void => {
    updater.autoInstallOnAppQuit = !autoInstallSuppressed && platform !== 'linux' && !updatesOff();
  };

  updater.autoDownload = false;
  applyAutoInstallOnQuit();
  const appVersion = getAppVersion();
  const buildChannel = configuredBuildChannel ?? channelFromVersion(appVersion);
  applyChannelSettings(updater, buildChannel);

  updater.forceDevUpdateConfig = forceDevBypass;
  const proxyChannelPath = buildChannel === 'beta' ? (proxyFeed?.betaChannel ?? 'beta') : 'stable';
  if (buildChannel === 'beta' && proxyFeed?.betaChannel) {
    updater.channel = proxyFeed.betaChannel;
    updater.allowDowngrade = false;
  }
  const configuredProxyFeed =
    !feedUrl && proxyFeed?.channels.has(buildChannel)
      ? {
          url: `${proxyFeed.base}/${proxyChannelPath}`,
          channel: proxyChannelPath,
        }
      : null;
  // UPSTREAM(electron-updater@6.8.4): with allowPrerelease, GitHub's Atom lookup returns the newest tag regardless of channel.
  const githubFallbackEnabled = buildChannel !== 'beta';
  let usingProxyFeed = false;
  let proxyFallbackTried = false;
  let fallbackRetryPending = false;
  let proxyIneligibleLogged = false;
  let destroyed = false;
  type TrackedCheck = {
    promise: Promise<unknown>;
    startedAt: number;
    deadline: ReturnType<typeof setTimeout>;
    timedOut: boolean;
    abandoned: boolean;
  };
  let checkInFlight: TrackedCheck | null = null;
  let abandonedV1Checks = 0;
  if (feedUrl) {
    updater.setFeedURL(feedUrl);
    logger.info('setFeedURL (dev override) — updater will pull manifest from local mock', {
      feedUrl,
    });
  } else if (configuredProxyFeed) {
    updater.setFeedURL({ provider: 'generic', url: configuredProxyFeed.url });
    updater.requestHeaders = {
      'x-ok-from-version': appVersion,
      'x-ok-channel': configuredProxyFeed.channel,
    };
    usingProxyFeed = true;
    logger.info('setFeedURL (proxy) — updater feed pointed at the openknowledge.ai proxy', {
      channel: configuredProxyFeed.channel,
    });
  }

  const updatesEnabled = isPackaged || forceDevBypass;

  const v1FeedTarget = feedUrl
    ? null
    : resolveV1UpgradeFeed({
        proxyFeed,
        buildChannel,
        platform,
        arch,
        appVersion,
      });
  let v1AvailableVersion: string | null = null;
  let v1Phase: OkV1UpgradePhase = 'idle';
  let v1ProgressPercent: number | null = null;
  let v1ErrorCode: OkV1UpgradeErrorCode | null = null;
  let v1OptInActive: {
    feedUrl: string;
    channelSlug: string;
    watchdog: ReturnType<typeof setTimeout>;
    trackedCheck: TrackedCheck | null;
  } | null = null;
  let v1ReadyVersion: string | null = null;
  let v1AutoInstallOnAppQuit: boolean | null = null;
  let v1ProbeInFlight: {
    readonly promise: Promise<string | null>;
    readonly startedAt: number;
  } | null = null;
  let v1ImpactCache: { readonly hasGitProjects: boolean } = { hasGitProjects: false };

  const refreshV1ImpactCache = (): void => {
    v1ImpactCache = scanV1UpgradeImpact(readState().recentProjects, v1ImpactDeps);
  };

  const clearV1OptInWatchdog = (): void => {
    if (v1OptInActive !== null) {
      clock.clearTimeout(v1OptInActive.watchdog);
    }
  };

  const abandonV1OptInCheck = (): void => {
    const tracked = v1OptInActive?.trackedCheck ?? null;
    if (tracked === null || tracked.abandoned) return;
    tracked.abandoned = true;
    abandonedV1Checks += 1;
    clock.clearTimeout(tracked.deadline);
    if (checkInFlight === tracked) checkInFlight = null;
  };

  const isLateAbandonedV1Event = (): boolean =>
    abandonedV1Checks > 0 &&
    checkInFlight === null &&
    v1OptInActive === null &&
    menuCheck === null &&
    !fallbackRetryPending &&
    relaunchInFlight === null;

  const canInstallV1InApp = (): boolean =>
    updatesEnabled &&
    !(
      platform === 'linux' &&
      linuxInstallSupport != null &&
      !linuxInstallSupport.hasGraphicalAuth()
    );

  const getV1UpgradeSnapshot = (): OkV1UpgradeSnapshot => {
    const state = readState();
    const proactiveAllowed = !updatesOff();
    const toastDismissed = state.v1ToastDismissed === true;
    const canInstallInApp = canInstallV1InApp();
    const autoInstallOnAppQuit =
      v1ReadyVersion !== null && v1AutoInstallOnAppQuit !== null
        ? v1AutoInstallOnAppQuit
        : platform !== 'linux' && updater.autoInstallOnAppQuit;
    if (v1AvailableVersion === null) {
      return buildDormantV1UpgradeSnapshot({
        proactiveAllowed,
        toastDismissed,
        canInstallInApp,
        autoInstallOnAppQuit,
      });
    }
    return {
      availableVersion: v1AvailableVersion,
      proactiveAllowed,
      toastDismissed,
      canInstallInApp,
      autoInstallOnAppQuit,
      phase: v1Phase,
      progressPercent: v1ProgressPercent,
      errorCode: v1ErrorCode,
      hasGitProjects: v1ImpactCache.hasGitProjects,
      manualDownloadUrl: V1_MANUAL_DOWNLOAD_URL,
      migrationGuideUrl: V1_MIGRATION_GUIDE_URL,
      releaseNotesUrl: V1_RELEASE_NOTES_URL,
    };
  };

  const prepareConfiguredFeedForCheck = (): void => {
    if (!configuredProxyFeed) return;
    proxyFallbackTried = false;
    fallbackRetryPending = false;
    proxyIneligibleLogged = false;
    if (!usingProxyFeed) {
      updater.setFeedURL({ provider: 'generic', url: configuredProxyFeed.url });
      usingProxyFeed = true;
    }
    updater.requestHeaders = {
      'x-ok-from-version': appVersion,
      'x-ok-channel': configuredProxyFeed.channel,
    };
  };

  const trackCheck = (checkPromise: Promise<unknown>): TrackedCheck => {
    const startedAt = now().getTime();
    const deadline = clock.setTimeout(() => {
      if (entry.abandoned) return;
      const ageMs = now().getTime() - startedAt;
      entry.timedOut = true;
      logger.warn('update check exceeded its deadline', {
        ms: UPDATE_CHECK_DEADLINE_MS,
        ageMs,
        menuCheckPending: menuCheck !== null,
        fallbackRetryPending,
        usingProxyFeed,
        proxyFallbackTried,
      });
      maybeFireStuckHint();
      startPeriodicChecks();
    }, UPDATE_CHECK_DEADLINE_MS);
    const entry: TrackedCheck = {
      promise: checkPromise,
      startedAt,
      deadline,
      timedOut: false,
      abandoned: false,
    };
    checkInFlight = entry;
    const clearCheck = (): void => {
      clock.clearTimeout(entry.deadline);
      if (checkInFlight === entry) checkInFlight = null;
      if (entry.abandoned) {
        abandonedV1Checks = Math.max(0, abandonedV1Checks - 1);
      }
    };
    void checkPromise.then(clearCheck, clearCheck);
    return entry;
  };

  const checkForUpdatesFromConfiguredFeed = (): Promise<unknown> => {
    if (checkInFlight !== null) {
      const ageMs = now().getTime() - checkInFlight.startedAt;
      const logFn = checkInFlight.timedOut ? logger.warn : logger.info;
      logFn('check already in flight, reusing the pending promise', {
        ageMs,
        timedOut: checkInFlight.timedOut,
        menuCheckPending: menuCheck !== null,
        fallbackRetryPending,
        usingProxyFeed,
        proxyFallbackTried,
      });
      if (checkInFlight.timedOut) {
        maybeFireStuckHint();
        settleMenuCheck({ kind: 'error', message: UPDATE_CHECK_WEDGED_MESSAGE });
      }
      return checkInFlight.promise;
    }
    try {
      prepareConfiguredFeedForCheck();
      return trackCheck(updater.checkForUpdates()).promise;
    } catch (err) {
      return Promise.reject(err);
    }
  };

  const revertToGithubFeed = (err: unknown): boolean => {
    if (destroyed || v1OptInActive !== null) return false;
    if (!usingProxyFeed || proxyFallbackTried) return false;
    if (!shouldFallBackFromProxy(err)) {
      if (proxyIneligibleLogged) return false;
      proxyIneligibleLogged = true;
      const code = errorCode(err);
      const logFn = isClassifiedUpdaterError(err) ? logger.warn : logger.debug;
      logFn('proxy check failed, not fallback-eligible, staying on proxy', { code, err });
      return false;
    }
    const cause = errorCode(err);
    if (!githubFallbackEnabled) {
      proxyFallbackTried = true;
      logger.warn(
        'proxy-feed fallback skipped for beta build (beta has no GitHub fallback by design)',
        { cause },
      );
      return false;
    }
    proxyFallbackTried = true;
    usingProxyFeed = false;
    updater.requestHeaders = null;
    try {
      updater.setFeedURL({ provider: 'github', owner: GITHUB_OWNER, repo: GITHUB_REPO });
    } catch (err) {
      logger.error('proxy-feed fallback setFeedURL threw', {
        cause,
        err,
      });
      return false;
    }
    logger.warn('proxy feed failed, reverted to GitHub provider for this check', { cause });
    let retryPromise: Promise<unknown>;
    try {
      retryPromise = trackCheck(updater.checkForUpdates()).promise;
    } catch (dispatchErr) {
      logger.error('proxy-feed fallback checkForUpdates threw', { cause, err: dispatchErr });
      return false;
    }
    fallbackRetryPending = true;
    let retrySettled = false;
    const settleRetry = (outcome: 'resolved' | { rejected: unknown }): void => {
      if (retrySettled || destroyed) return;
      retrySettled = true;
      fallbackRetryPending = false;
      const owedDownloadFailure = menuDownloadFailureOwed;
      menuDownloadFailureOwed = null;
      if (outcome !== 'resolved') {
        const ctx = {
          code: errorCode(outcome.rejected),
          err: outcome.rejected,
          menuCheckPending: menuCheck !== null,
        };
        const logFn = isClassifiedUpdaterError(outcome.rejected) ? logger.warn : logger.debug;
        logFn('post-fallback checkForUpdates rejected', ctx);
        settleMenuCheck(buildCheckNowResultFromError(outcome.rejected, getAppVersion()));
      } else {
        logger.info('post-fallback checkForUpdates resolved', {
          menuCheckPending: menuCheck !== null,
        });
        settleMenuCheck({ kind: 'not-available', currentVersion: getAppVersion() });
      }
      if (owedDownloadFailure !== null) reportMenuDownloadFailure(owedDownloadFailure);
    };
    void retryPromise.then(
      () => settleRetry('resolved'),
      (e: unknown) => settleRetry({ rejected: e }),
    );
    return true;
  };

  const broadcast = <K extends keyof EventChannels>(
    channel: K,
    payload: EventChannels[K]['payload'],
  ): void => {
    const target = getPrimaryWindow();
    if (!target) {
      logger.debug('broadcast skipped — no primary window');
      return;
    }
    sendToRenderer(target.webContents, channel, payload);
  };

  const broadcastToAllWindows = <K extends keyof EventChannels>(
    channel: K,
    payload: EventChannels[K]['payload'],
  ): void => {
    const all = getAllWindows?.();
    if (!all || all.length === 0) {
      broadcast(channel, payload);
      return;
    }
    for (const win of all) {
      sendToRenderer(win.webContents, channel, payload);
    }
  };

  const broadcastV1UpgradeSnapshot = (): void => {
    broadcastToAllWindows('ok:update:v1-upgrade', getV1UpgradeSnapshot());
  };

  const restoreV0FeedAfterV1OptIn = (): void => {
    clearV1OptInWatchdog();
    v1OptInActive = null;
    usingProxyFeed = false;
    prepareConfiguredFeedForCheck();
  };

  const failV1OptIn = (code: OkV1UpgradeErrorCode, detail?: string): void => {
    restoreV0FeedAfterV1OptIn();
    v1Phase = 'error';
    v1ProgressPercent = null;
    v1ErrorCode = code;
    logger.warn('v1 opt-in upgrade failed — restored v0 feed', { code, detail });
    onDispatch?.('v1-opt-in-failed');
    broadcastV1UpgradeSnapshot();
  };

  const runV1UpgradeProbe = (): Promise<string | null> => {
    if (destroyed || !v1FeedTarget) return Promise.resolve(null);
    if (v1OptInActive !== null) return Promise.resolve(v1AvailableVersion);
    if (v1ProbeInFlight !== null) return v1ProbeInFlight.promise;
    const startedAt = now().getTime();
    const probe = probeV1UpgradeVersion(
      { manifestUrl: v1FeedTarget.manifestUrl, fromVersion: appVersion },
      v1ProbeFetch,
    )
      .then((result) => {
        if (v1ProbeInFlight?.promise === probe) v1ProbeInFlight = null;
        if (destroyed) return null;
        if (result.kind === 'available') {
          const changed = v1AvailableVersion !== result.version;
          v1AvailableVersion = result.version;
          refreshV1ImpactCache();
          onDispatch?.('v1-probe-available');
          if (changed) broadcastV1UpgradeSnapshot();
          return result.version;
        }
        if (result.kind === 'dormant') {
          if (v1ReadyVersion === null && v1OptInActive === null) {
            const changed =
              v1AvailableVersion !== null ||
              v1Phase !== 'idle' ||
              v1ProgressPercent !== null ||
              v1ErrorCode !== null;
            v1AvailableVersion = null;
            v1AutoInstallOnAppQuit = null;
            v1Phase = 'idle';
            v1ProgressPercent = null;
            v1ErrorCode = null;
            v1ImpactCache = { hasGitProjects: false };
            if (changed) broadcastV1UpgradeSnapshot();
          }
          onDispatch?.('v1-probe-dormant');
          return null;
        }
        logger.warn('v1 upgrade probe failed — preserving last known state', {
          reason: result.reason,
          manifestUrl: v1FeedTarget.manifestUrl,
        });
        onDispatch?.('v1-probe-error');
        return v1AvailableVersion;
      })
      .catch((err: unknown) => {
        if (v1ProbeInFlight?.promise === probe) v1ProbeInFlight = null;
        logger.warn('v1 upgrade probe threw unexpectedly', { err });
        return v1AvailableVersion;
      });
    v1ProbeInFlight = { promise: probe, startedAt };
    return probe;
  };

  const persistSafely = (next: AppState, ctx: string): boolean => {
    try {
      writeState(next);
      return true;
    } catch (err) {
      logger.error('writeState failed — state gate not armed', {
        ctx,
        err,
      });
      return false;
    }
  };

  const maybeFireStuckHint = (): void => {
    const state = readState();
    if (state.stuckHintShown) return;
    if (updatesOff()) {
      onDispatch?.('stuck-hint-skipped-updates-off');
      return;
    }
    if (!state.lastSuccessfulCheckAt) return;
    const last = Date.parse(state.lastSuccessfulCheckAt);
    if (Number.isNaN(last)) return;
    const elapsedMs = now().getTime() - last;
    if (elapsedMs < STUCK_HINT_THRESHOLD_MS) return;

    if (!persistSafely({ ...state, stuckHintShown: true }, 'stuck-hint')) return;

    const fireToastC = () => {
      broadcast('ok:update:stuck-hint', { downloadUrl: STUCK_HINT_DOWNLOAD_URL });
      logger.warn('stuck-hint dispatched', {
        lastSuccessfulCheckAt: state.lastSuccessfulCheckAt,
        elapsedDays: Math.floor(elapsedMs / (24 * 60 * 60 * 1000)),
      });
      onDispatch?.('stuck-hint-toast-c');
    };
    if (whenRendererReady) whenRendererReady(fireToastC);
    else fireToastC();
  };

  const markCheckSucceeded = (): void => {
    if (updatesOff()) return;
    const state = readState();
    if (
      !persistSafely(
        {
          ...state,
          lastSuccessfulCheckAt: now().toISOString(),
          stuckHintShown: false,
        },
        'check-success',
      )
    )
      return;
    onDispatch?.('check-success');
  };

  const onCheckingForUpdate = (): void => {
    logger.info('checking-for-update');
  };

  let menuCheck: { watchdog: ReturnType<typeof setTimeout> } | null = null;
  type MenuVerdictAwaitingV1Probe = {
    readonly result: CheckNowResult;
    readonly probeLimit: ReturnType<typeof setTimeout>;
  };
  let menuVerdictAwaitingV1Probe: MenuVerdictAwaitingV1Probe | null = null;

  const v0VerdictYieldsToV1Dialog = (result: CheckNowResult): boolean =>
    result.kind === 'not-available' || result.kind === 'error';

  const requestV1UpgradeDialog = (): void => {
    withV1UpgradeDialogWindow((target) =>
      sendToRenderer(target.webContents, 'ok:update:v1-upgrade-dialog-requested', undefined),
    );
  };

  const presentMenuCheckVerdict = (result: CheckNowResult | null): void => {
    if (result !== null && v0VerdictYieldsToV1Dialog(result) && v1AvailableVersion !== null) {
      requestV1UpgradeDialog();
      broadcastToAllWindows('ok:update:manual-check', { phase: 'settled' });
      return;
    }
    broadcastToAllWindows('ok:update:manual-check', { phase: 'settled' });
    if (result === null) return;
    if (result.kind === 'ready-to-install') reofferStagedForMenuCheck(result.stagedVersion);
    presentCheckNowResult(result);
  };

  const presentMenuVerdictAwaitingV1Probe = (awaiting: MenuVerdictAwaitingV1Probe): void => {
    if (menuVerdictAwaitingV1Probe !== awaiting) return;
    clock.clearTimeout(awaiting.probeLimit);
    menuVerdictAwaitingV1Probe = null;
    presentMenuCheckVerdict(awaiting.result);
  };

  const settleMenuCheck = (result: CheckNowResult | null): void => {
    if (menuCheck === null) return;
    clock.clearTimeout(menuCheck.watchdog);
    menuCheck = null;
    const pendingV1Probe = v1ProbeInFlight;
    const probeMsLeft =
      pendingV1Probe === null
        ? 0
        : pendingV1Probe.startedAt + V1_PROBE_TIMEOUT_MS - now().getTime();
    if (
      result === null ||
      !v0VerdictYieldsToV1Dialog(result) ||
      pendingV1Probe === null ||
      probeMsLeft <= 0
    ) {
      presentMenuCheckVerdict(result);
      return;
    }
    const awaiting: MenuVerdictAwaitingV1Probe = {
      result,
      probeLimit: clock.setTimeout(() => presentMenuVerdictAwaitingV1Probe(awaiting), probeMsLeft),
    };
    menuVerdictAwaitingV1Probe = awaiting;
    void pendingV1Probe.promise.then(() => presentMenuVerdictAwaitingV1Probe(awaiting));
  };

  const presentCheckNowResult = (result: CheckNowResult): void => {
    let response: ReturnType<NonNullable<typeof showCheckNowResult>>;
    try {
      response = showCheckNowResult?.(result);
    } catch (err) {
      logger.error('showCheckNowResult threw, check-now result dialog not shown', {
        err,
        result,
      });
      return;
    }
    if (response === undefined) return;
    void Promise.resolve(response).then(
      (choice) => {
        logger.info('check-now result dialog answered', { kind: result.kind, choice });
        if (result.kind !== 'ready-to-install' || result.relaunch !== 'available') return;
        if (choice !== 'relaunch' || destroyed) return;
        onDispatch?.('check-now-relaunch-chosen');
        return relaunchNow(result.stagedVersion).then(undefined, (err: unknown) => {
          logger.error('check-now Update Ready dialog Quit and Restart failed', {
            err,
            stagedVersion: result.stagedVersion,
          });
        });
      },
      (err: unknown) => {
        logger.error('check-now result dialog failed', { err, kind: result.kind });
      },
    );
  };

  const relaunchableVersion = (): string | null => {
    if (installRequested) return null;
    const pending = readState().versionPendingInstall;
    if (pending !== null && pending === unboundStagedVersion && !updatesOff()) return null;
    return pending;
  };

  const stagedRelaunchFor = (version: string): StagedRelaunch => {
    if (relaunchableVersion() === version) return 'available';
    return installRequested ? 'installing' : 'not-pending';
  };

  const toastASilencedFor = (version: string): 'updates-off' | 'dismissed' | 'gave-up' | null => {
    if (updatesOff()) return 'updates-off';
    const state = readState();
    if (state.gaveUpOnVersion === version) return 'gave-up';
    if (state.dismissedUpdateVersion === version) return 'dismissed';
    return null;
  };

  const pendingToastA = (): { version: string } | null => {
    if (withinPostUpdateQuietWindow()) return null;
    const version = relaunchableVersion();
    if (version === null || toastASilencedFor(version) !== null) return null;
    return { version };
  };

  const reofferStagedForMenuCheck = (version: string): void => {
    if (pendingToastA()?.version !== version) return;
    broadcastToAllWindows('ok:update:downloaded', { version });
    logger.info('check-now found the staged build ready — re-offered Toast A', { version });
    onDispatch?.('check-now-ready-reoffered');
  };

  let relaunchInFlight: {
    version: string;
    watchdog: ReturnType<typeof setTimeout>;
  } | null = null;

  let stagingInFlight: { version: string } | null = null;

  let menuDownloadFailureOwed: string | null = null;

  const downloadFailedResult = (version: string): CheckNowResult => ({
    kind: 'download-failed',
    latestVersion: version,
    message: UPDATE_DOWNLOAD_FAILED_MESSAGE,
  });

  const reportMenuDownloadFailure = (version: string): void => {
    if (destroyed) return;
    onDispatch?.('check-now-download-failed-shown');
    presentCheckNowResult(downloadFailedResult(version));
  };

  let stagedThisSession: string | null = null;
  let unboundStagedVersion: string | null = null;

  const declinedForStagedVersion = (offeredVersion: string | undefined): string | null => {
    if (stagedThisSession === null) return null;
    if (stagedThisSession === offeredVersion) return stagedThisSession;
    return platform === 'darwin' ? stagedThisSession : null;
  };

  const currentStaging = (): { version: string } | null => stagingInFlight;

  let checkOutcomeWaiters: Array<(outcome: 'available' | 'settled') => void> = [];
  let stagingWaiters: Array<(ok: boolean) => void> = [];

  const settleCheckWaiters = (outcome: 'available' | 'settled'): void => {
    const waiters = checkOutcomeWaiters;
    checkOutcomeWaiters = [];
    for (const resolve of waiters) resolve(outcome);
  };

  const settleStagingWaiters = (ok: boolean): void => {
    const waiters = stagingWaiters;
    stagingWaiters = [];
    for (const resolve of waiters) resolve(ok);
  };

  let postUpdateQuietUntil: number | null = null;

  let quietWindowTimer: ReturnType<typeof setTimeout> | null = null;

  const withinPostUpdateQuietWindow = (): boolean =>
    postUpdateQuietUntil !== null && now().getTime() < postUpdateQuietUntil;

  let installRequested = false;

  let stagedInstallerPath: string | null = null;

  const usableStagedInstallerPath = (): string | null => {
    if (stagedInstallerPath === null) return null;
    const exists = linuxInstallSupport?.stagedInstallerExists;
    if (exists && !exists(stagedInstallerPath)) return null;
    return stagedInstallerPath;
  };

  const offerManualInstallFallback = (version: string, kind: DispatchKind): boolean => {
    if (platform !== 'linux' || !linuxInstallSupport) return false;
    const installerPath = usableStagedInstallerPath();
    const plan = manualInstallPlanFor(installerPath);
    if (!plan || installerPath === null) return false;
    logger.warn('offering manual-install fallback', {
      version,
      packageKind: plan.packageKind,
      trigger: kind,
    });
    onDispatch?.(kind);
    void Promise.resolve(
      linuxInstallSupport.showManualInstallFallback({
        version,
        installerPath,
        ...plan,
      }),
    ).catch((err: unknown) => {
      logger.error('manual-install fallback dialog failed', { err });
    });
    return true;
  };

  const failRelaunch = (
    version: string,
    message: string | undefined,
    kind: DispatchKind,
    cause?: { code?: string; stack?: string },
  ): void => {
    if (relaunchInFlight) {
      clock.clearTimeout(relaunchInFlight.watchdog);
      relaunchInFlight = null;
    }
    installRequested = false;
    if (v1ReadyVersion !== null && version === v1ReadyVersion) {
      v1Phase = 'error';
      v1ProgressPercent = null;
      v1ErrorCode = 'relaunch-failed';
      broadcastToAllWindows('ok:update:relaunch-failed', {
        version,
        message,
        dismissPending: true,
      });
      broadcastV1UpgradeSnapshot();
      logger.warn('v1 relaunch failed — keeping v1 ready session in memory only', {
        version,
        kind,
        message,
        causeCode: cause?.code,
        causeStack: cause?.stack,
      });
      onDispatch?.(kind);
      return;
    }
    const restored = persistSafely(
      { ...readState(), versionPendingInstall: version },
      'relaunch-failed-restore',
    );
    if (restored) {
      broadcastToAllWindows('ok:update:downloaded', { version });
    } else if (platform !== 'darwin') {
      logger.warn(
        stagedThisSession === null
          ? 'relaunch-failed restore did not persist — no single-flight arm was held'
          : 'relaunch-failed restore did not persist — releasing the single-flight arm',
        { version, kind, armedVersion: stagedThisSession },
      );
      stagedThisSession = null;
    } else {
      logger.warn(
        stagedThisSession === null
          ? 'relaunch-failed restore did not persist — no single-flight arm was held'
          : 'relaunch-failed restore did not persist — keeping the single-flight arm (darwin: ShipIt may still be waiting)',
        { version, kind, armedVersion: stagedThisSession },
      );
    }
    broadcastToAllWindows('ok:update:relaunch-failed', {
      version,
      message,
      ...(restored ? {} : { dismissPending: true }),
    });
    logger.warn(
      restored
        ? 'relaunch failed — restored pending install and re-armed windows'
        : 'relaunch failed — pending install NOT restored',
      {
        version,
        kind,
        message,
        causeCode: cause?.code,
        causeStack: cause?.stack,
      },
    );
    onDispatch?.(kind);
  };

  let activeWhatsNew: { version: string; releaseUrl: string; firedAt: number } | null = null;

  const clearDismissalOnManualCheck = (): void => {
    const state = readState();
    if (state.dismissedUpdateVersion === null) return;
    const cleared = state.dismissedUpdateVersion;
    if (!persistSafely({ ...state, dismissedUpdateVersion: null }, 'manual-check-dismissal')) {
      return;
    }
    logger.info('manual check cleared the recorded card dismissal', { cleared });
  };

  const runMenuDrivenCheck = (): Promise<unknown> => {
    if (destroyed) return Promise.resolve(undefined);
    clearDismissalOnManualCheck();
    void runV1UpgradeProbe();
    if (v1OptInActive !== null) {
      requestV1UpgradeDialog();
      broadcastToAllWindows('ok:update:manual-check', { phase: 'settled' });
      return Promise.resolve(undefined);
    }
    broadcastToAllWindows('ok:update:manual-check', { phase: 'started' });
    if (menuCheck !== null || menuVerdictAwaitingV1Probe !== null) {
      logger.info('check-now already pending, re-acknowledged');
      onDispatch?.('check-now-already-pending');
      return Promise.resolve(undefined);
    }
    menuCheck = {
      watchdog: clock.setTimeout(() => {
        if (menuCheck === null) return;
        logger.warn('check-now did not settle within the watchdog window', {
          ms: MANUAL_CHECK_WATCHDOG_MS,
        });
        onDispatch?.('check-now-watchdog-fired');
        settleMenuCheck({ kind: 'error', message: MANUAL_CHECK_TIMED_OUT_MESSAGE });
      }, MANUAL_CHECK_WATCHDOG_MS),
    };
    const checkPromise = checkForUpdatesFromConfiguredFeed();
    void checkPromise
      .then((result) => {
        // UPSTREAM(electron-updater@6.8.4): checkForUpdates emits its verdict event before its promise resolves, and resolves null without any event only when the updater is inactive.
        if (menuCheck === null) return;
        if (result === null) {
          logger.info('check-now resolved null, updater inactive');
          settleMenuCheck({ kind: 'updater-inactive' });
          return;
        }
        logger.info('check-now resolved without a verdict');
        settleMenuCheck(null);
      })
      .catch((err: unknown) => {
        const retrying = revertToGithubFeed(err);
        const code = errorCode(err);
        const logFn = isClassifiedUpdaterError(err) ? logger.warn : logger.debug;
        logFn('check-now checkForUpdates rejected', {
          code,
          err,
          timestamp: now().toISOString(),
        });
        if (!retrying && !fallbackRetryPending) {
          settleMenuCheck(buildCheckNowResultFromError(err, getAppVersion()));
        }
      });
    return checkPromise;
  };

  const classifyOffer = (
    offeredVersion: string | undefined,
  ): 'same-channel' | 'empty-version' | 'channel-mismatch' | 'major-mismatch' => {
    if (typeof offeredVersion !== 'string' || offeredVersion === '') {
      return 'empty-version';
    }
    if (channelFromVersion(offeredVersion) !== buildChannel) {
      return 'channel-mismatch';
    }
    const offeredMajor = majorFromVersion(offeredVersion);
    if (v1OptInActive !== null) {
      if (offeredMajor === null || offeredMajor < 1) {
        return 'major-mismatch';
      }
      return 'same-channel';
    }
    const currentMajor = majorFromVersion(appVersion);
    if (currentMajor !== null && offeredMajor !== null && offeredMajor > currentMajor) {
      return 'major-mismatch';
    }
    return 'same-channel';
  };

  const reportedDownloadFailures = new WeakSet<Promise<unknown>>();

  const startDownload = (): { download: Promise<unknown>; threwSynchronously: boolean } => {
    try {
      return { download: updater.downloadUpdate(), threwSynchronously: false };
    } catch (err) {
      return { download: Promise.reject(err), threwSynchronously: true };
    }
  };

  const vetoDispatchKind = (
    reason: 'empty-version' | 'channel-mismatch' | 'major-mismatch',
  ): DispatchKind => {
    switch (reason) {
      case 'major-mismatch':
        return 'major-version-blocked';
      case 'empty-version':
      case 'channel-mismatch':
        return 'cross-channel-blocked';
    }
  };

  const onUpdateAvailable = (info: { version?: string }): void => {
    logger.info('update-available', { version: info.version });
    if (isLateAbandonedV1Event()) {
      logger.debug('ignoring late update-available from abandoned v1 opt-in check', {
        version: info.version,
      });
      return;
    }
    const offeredVersion = info.version;
    const isV1OptIn = v1OptInActive !== null;
    if (isV1OptIn) clearV1OptInWatchdog();
    const offerClass = classifyOffer(offeredVersion);
    if (offerClass !== 'same-channel') {
      logger.warn('update-available vetoed', {
        reason: offerClass,
        buildChannel,
        appVersion,
        offeredVersion: info.version,
        offeredChannel:
          offerClass === 'channel-mismatch' ? channelFromVersion(info.version ?? '') : null,
      });
      if (!isV1OptIn) markCheckSucceeded();
      settleCheckWaiters('settled');
      onDispatch?.(vetoDispatchKind(offerClass));
      if (isV1OptIn) {
        failV1OptIn('feed-mismatch', `vetoed offer (${offerClass}): ${String(offeredVersion)}`);
      }
      return;
    }
    if (!isV1OptIn) markCheckSucceeded();
    const armedVersion = declinedForStagedVersion(offeredVersion);
    if (armedVersion !== null) {
      const reOffer = armedVersion === offeredVersion;
      const logFn = reOffer ? logger.debug : logger.warn;
      logFn(
        reOffer
          ? 'update-available for the already-staged version — skipping re-download'
          : 'update-available while an install is already armed — skipping re-download',
        { version: offeredVersion, armedVersion },
      );
      settleCheckWaiters('settled');
      onDispatch?.(reOffer ? 'download-skipped-already-staged' : 'download-skipped-install-armed');
      if (isV1OptIn) {
        if (reOffer) {
          restoreV0FeedAfterV1OptIn();
          v1ReadyVersion = armedVersion;
          v1AutoInstallOnAppQuit = platform !== 'linux' && updater.autoInstallOnAppQuit;
          v1Phase = 'ready';
          v1ProgressPercent = 100;
          v1ErrorCode = null;
          onDispatch?.('v1-opt-in-ready');
          broadcastV1UpgradeSnapshot();
        } else {
          failV1OptIn('already-staged', `armedVersion=${armedVersion}`);
        }
      }
      return;
    }
    if (updatesOff() && !isV1OptIn) {
      logger.info('update-available while updates are off — not downloading', {
        version: offeredVersion,
      });
      settleCheckWaiters('settled');
      onDispatch?.('download-skipped-updates-off');
      return;
    }
    if (usingProxyFeed && offeredVersion) {
      updater.requestHeaders = {
        ...updater.requestHeaders,
        'x-ok-to-version': offeredVersion,
      };
    }
    if (isV1OptIn) {
      v1Phase = 'downloading';
      v1ProgressPercent = 0;
      v1ErrorCode = null;
      broadcastV1UpgradeSnapshot();
    }
    const staging = {
      version: offeredVersion ?? 'unknown',
      fromMenuCheck: !isV1OptIn && (menuCheck !== null || menuDownloadFailureOwed !== null),
      v1OptIn: isV1OptIn,
    };
    menuDownloadFailureOwed = null;
    stagingInFlight = staging;
    settleCheckWaiters('available');
    const { download, threwSynchronously } = startDownload();
    void download.catch((err: unknown) => {
      const code = err instanceof Error ? (err as Error & { code?: unknown }).code : undefined;
      const logFn = isClassifiedUpdaterError(err) ? logger.warn : logger.debug;
      logFn('downloadUpdate rejected', {
        code,
        err,
        timestamp: now().toISOString(),
      });
      if (stagingInFlight) {
        stagingInFlight = null;
        settleStagingWaiters(false);
      }
      if (staging.v1OptIn && !destroyed && v1OptInActive !== null) {
        failV1OptIn('download-failed', err instanceof Error ? err.message : String(err));
        return;
      }
      if (!staging.fromMenuCheck || destroyed) return;
      if (reportedDownloadFailures.has(download)) return;
      reportedDownloadFailures.add(download);
      if (fallbackRetryPending) {
        menuDownloadFailureOwed = staging.version;
        logger.info('menu-offered download failure deferred to the GitHub retry', {
          version: staging.version,
        });
        return;
      }
      reportMenuDownloadFailure(staging.version);
    });
    if (threwSynchronously && staging.v1OptIn && v1OptInActive !== null) {
      failV1OptIn('download-failed', 'downloadUpdate threw synchronously');
      return;
    }
    if (threwSynchronously && menuCheck !== null) {
      reportedDownloadFailures.add(download);
      onDispatch?.('check-now-download-failed-shown');
      settleMenuCheck(downloadFailedResult(staging.version));
    }
  };

  const onUpdateAvailableForMenuCheck = (info: { version?: string }): void => {
    if (menuCheck === null) return;
    if (classifyOffer(info.version) !== 'same-channel') {
      settleMenuCheck({ kind: 'not-available', currentVersion: getAppVersion() });
      return;
    }
    const armedVersion = declinedForStagedVersion(info.version);
    if (armedVersion !== null) {
      const relaunch = stagedRelaunchFor(armedVersion);
      if (relaunch !== 'available') {
        logger.info('check-now found the staged build but withholds Quit and Restart', {
          stagedVersion: armedVersion,
          reason: relaunch,
          pendingVersion: readState().versionPendingInstall,
        });
      }
      settleMenuCheck({
        kind: 'ready-to-install',
        currentVersion: getAppVersion(),
        stagedVersion: armedVersion,
        relaunch,
      });
      return;
    }
    settleMenuCheck({
      kind: 'available',
      currentVersion: getAppVersion(),
      latestVersion: typeof info.version === 'string' ? info.version : 'unknown',
      download: updatesOff() ? 'manual' : 'background',
    });
  };

  const onUpdateNotAvailable = (info: { version?: string }): void => {
    logger.info('update-not-available', { version: info.version });
    if (isLateAbandonedV1Event()) {
      logger.debug('ignoring late update-not-available from abandoned v1 opt-in check', {
        version: info.version,
      });
      return;
    }
    if (v1OptInActive !== null) {
      settleCheckWaiters('settled');
      failV1OptIn('not-available', `update-not-available: ${String(info.version ?? '')}`);
      return;
    }
    markCheckSucceeded();
    settleCheckWaiters('settled');
    settleMenuCheck({
      kind: 'not-available',
      currentVersion: getAppVersion(),
    });
  };

  const onDownloadProgress = (info: { percent?: number; bytesPerSecond?: number }): void => {
    logger.debug('download-progress', {
      percent: info.percent,
      bytesPerSecond: info.bytesPerSecond,
    });
    if (v1OptInActive !== null && v1Phase === 'downloading') {
      const pct =
        typeof info.percent === 'number' && Number.isFinite(info.percent)
          ? Math.max(0, Math.min(100, Math.round(info.percent)))
          : null;
      if (pct !== null && pct !== v1ProgressPercent) {
        v1ProgressPercent = pct;
        broadcastV1UpgradeSnapshot();
      }
    }
  };

  const onUpdateDownloaded = (info: { version?: string; downloadedFile?: string }): void => {
    logger.info('update-downloaded', { version: info.version });
    const wasV1OptIn = v1OptInActive !== null;
    if (wasV1OptIn) {
      restoreV0FeedAfterV1OptIn();
    }
    stagingInFlight = null;
    settleStagingWaiters(true);
    if (typeof info.downloadedFile === 'string' && info.downloadedFile !== '') {
      stagedInstallerPath = info.downloadedFile;
    }
    const version = typeof info.version === 'string' ? info.version : '';
    if (!version) {
      logger.warn('update-downloaded with empty version — skipping dispatch');
      onDispatch?.('update-downloaded-empty-version');
      if (wasV1OptIn) {
        failV1OptIn('download-failed', 'downloaded 1.0 update had empty version');
      }
      return;
    }
    stagedThisSession = version;
    if (wasV1OptIn) {
      v1ReadyVersion = version;
      v1AutoInstallOnAppQuit = platform !== 'linux' && updater.autoInstallOnAppQuit;
      v1Phase = 'ready';
      v1ProgressPercent = 100;
      v1ErrorCode = null;
      onDispatch?.('v1-opt-in-ready');
      broadcastV1UpgradeSnapshot();
      return;
    }
    const state = readState();
    const installCommittedAtDownload = platform !== 'linux' && updater.autoInstallOnAppQuit;
    const installCommitment = {
      attemptedInstall: version,
      attemptedInstallSurfacedCount:
        state.attemptedInstall === version ? state.attemptedInstallSurfacedCount : 0,
      attemptedInstallDeferredBoots:
        state.attemptedInstall === version ? state.attemptedInstallDeferredBoots : 0,
    };
    const rebound = unboundStagedVersion === version && installCommittedAtDownload;
    unboundStagedVersion = platform !== 'linux' && !installCommittedAtDownload ? version : null;
    if (state.versionPendingInstall === version) {
      if (
        installCommittedAtDownload &&
        state.attemptedInstall !== version &&
        state.gaveUpOnVersion !== version &&
        persistSafely(
          {
            ...state,
            ...installCommitment,
            attemptedInstallStagingAgeMs: null,
            attemptedInstallHandoffAt: null,
          },
          'update-downloaded-install-committed',
        )
      ) {
        logger.info('staged build is now installable on quit — recording the install commitment', {
          version,
        });
        onDispatch?.('update-downloaded-install-committed');
      }
      if (rebound) {
        const staged = pendingToastA();
        if (staged) broadcastToAllWindows('ok:update:downloaded', staged);
      }
      logger.info('update-downloaded re-fired for same pending version — deduped', { version });
      onDispatch?.('update-downloaded-deduped');
      return;
    }
    if (state.gaveUpOnVersion === version) {
      logger.info('update-downloaded for a given-up version — staying quiet', { version });
      onDispatch?.('update-downloaded-quiet');
      return;
    }
    if (
      !persistSafely(
        {
          ...state,
          versionPendingInstall: version,
          stagedInstallerPath,
          versionPendingInstallStagedAt: now().getTime(),
          attemptedInstallStagingAgeMs: null,
          attemptedInstallHandoffAt: null,
          gaveUpOnVersion: null,
          dismissedUpdateVersion: null,
          ...(installCommittedAtDownload ? installCommitment : {}),
        },
        'update-downloaded',
      )
    )
      return;
    const fireToastA = () => {
      const silenced = toastASilencedFor(version);
      if (silenced !== null) {
        logger.info('update-downloaded staged without Toast A', { version, reason: silenced });
        onDispatch?.('update-downloaded-quiet');
        return;
      }
      broadcastToAllWindows('ok:update:downloaded', { version });
      logger.info('update-downloaded dispatched Toast A (all windows)', { version });
      onDispatch?.('update-downloaded-toast-a');
    };
    if (withinPostUpdateQuietWindow()) {
      const remainingMs = (postUpdateQuietUntil ?? 0) - now().getTime();
      logger.info('update-downloaded within post-update quiet window — deferring Toast A', {
        version,
        remainingMs,
      });
      onDispatch?.('toast-a-deferred-post-update-quiet');
      if (quietWindowTimer) clock.clearTimeout(quietWindowTimer);
      quietWindowTimer = clock.setTimeout(
        () => {
          quietWindowTimer = null;
          postUpdateQuietUntil = null;
          onDispatch?.('toast-a-quiet-window-elapsed');
          if (whenRendererReady) whenRendererReady(fireToastA);
          else fireToastA();
        },
        Math.max(0, remainingMs),
      );
      return;
    }
    if (whenRendererReady) whenRendererReady(fireToastA);
    else fireToastA();
  };

  // UPSTREAM(electron-updater@6.8.4): checkForUpdates emits 'error' before its promise rejects, so onError runs before the caller's catch.
  const onError = (err: Error & { code?: string }): void => {
    if (isLateAbandonedV1Event()) {
      logger.debug('ignoring late error from abandoned v1 opt-in check', { err });
      return;
    }
    if (isClassifiedUpdaterError(err)) {
      logger.warn('error (classified)', {
        code: err.code,
        err,
        timestamp: now().toISOString(),
      });
      onDispatch?.('error-classified');
    } else {
      logger.error('error (unclassified)', {
        err,
        timestamp: now().toISOString(),
      });
      onDispatch?.('error-unclassified');
    }
    settleCheckWaiters('settled');
    if (stagingInFlight) {
      stagingInFlight = null;
      settleStagingWaiters(false);
    }
    if (v1OptInActive !== null) {
      failV1OptIn('download-failed', err.message || UPDATE_CHECK_FAILED_MESSAGE);
      return;
    }
    const retrying = revertToGithubFeed(err);
    if (relaunchInFlight) {
      const failedVersion = relaunchInFlight.version;
      const failureClass = platform === 'linux' ? classifyInstallFailure(err.message) : null;
      failRelaunch(
        failedVersion,
        failureClass === 'cancelled'
          ? 'authorization was cancelled'
          : err.message || 'update error during relaunch',
        'relaunch-error-event',
        { code: err.code, stack: err.stack },
      );
      if (failureClass === 'infrastructure') {
        offerManualInstallFallback(failedVersion, 'linux-manual-fallback-after-error');
      }
    }
    if (!retrying && !fallbackRetryPending) {
      settleMenuCheck(buildCheckNowResultFromError(err, getAppVersion()));
    } else if (menuCheck !== null) {
      logger.warn('menu check verdict deferred to the GitHub retry', { code: errorCode(err), err });
    }
    maybeFireStuckHint();
  };

  updater.on('checking-for-update', onCheckingForUpdate);
  updater.on('update-available', onUpdateAvailable);
  updater.on('update-available', onUpdateAvailableForMenuCheck);
  updater.on('update-not-available', onUpdateNotAvailable);
  updater.on('download-progress', onDownloadProgress);
  updater.on('update-downloaded', onUpdateDownloaded);
  updater.on('error', onError);

  const firstOf = <T>(
    register: (finish: (value: T) => void) => void,
    timeoutMs: number,
    onTimeout: T,
  ): Promise<T> =>
    new Promise<T>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (value: T): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clock.clearTimeout(timer);
        resolve(value);
      };
      timer = clock.setTimeout(() => finish(onTimeout), timeoutMs);
      register(finish);
    });

  const refreshBeforeInstall = async (): Promise<void> => {
    if (updatesOff()) return;
    if (stagingInFlight) {
      logger.info('relaunch-now waiting on in-flight staging before install', {
        version: stagingInFlight.version,
      });
      onDispatch?.('relaunch-awaited-in-flight-staging');
      await firstOf<boolean>(
        (finish) => stagingWaiters.push(finish),
        RELAUNCH_REFRESH_DOWNLOAD_MS,
        false,
      );
      return;
    }
    const result = await firstOf<'available' | 'settled' | 'timeout'>(
      (finish) => {
        checkOutcomeWaiters.push(finish);
        void checkForUpdatesFromConfiguredFeed().then(
          () => finish('settled'),
          (err: unknown) => {
            revertToGithubFeed(err);
            logger.debug('relaunch-now refresh checkForUpdates rejected', { err });
            finish('settled');
          },
        );
      },
      RELAUNCH_REFRESH_CHECK_MS,
      'timeout',
    );
    if (result === 'timeout') {
      logger.info('relaunch-now refresh check timed out — installing the staged build');
      onDispatch?.('relaunch-refresh-timed-out');
      return;
    }
    const staging = currentStaging();
    if (result !== 'available' || !staging) {
      onDispatch?.('relaunch-refresh-up-to-date');
      return;
    }
    logger.info('relaunch-now found a newer build — fetching it before installing', {
      version: staging.version,
    });
    onDispatch?.('relaunch-refresh-found-newer');
    await firstOf<boolean>(
      (finish) => stagingWaiters.push(finish),
      RELAUNCH_REFRESH_DOWNLOAD_MS,
      false,
    );
  };

  const needsLinuxManualFallback = (): boolean =>
    platform === 'linux' &&
    linuxInstallSupport != null &&
    manualInstallPlanFor(usableStagedInstallerPath()) !== null &&
    !linuxInstallSupport.hasGraphicalAuth();

  const commitRelaunchHandoff = async (pending: string, extraLogCtx: object): Promise<void> => {
    broadcastToAllWindows('ok:update:relaunching', { version: pending });
    onDispatch?.('relaunching-broadcast');
    if (opts.prepareForRelaunch) {
      try {
        await opts.prepareForRelaunch();
      } catch (err) {
        logger.warn('prepareForRelaunch threw — proceeding to quitAndInstall anyway', {
          err,
        });
      }
    }
    if (opts.sweepUpdateSurvivors) {
      try {
        const result = opts.sweepUpdateSurvivors();
        if (result && (result.scanFailed || result.revalidationFailed || result.failedCount > 0)) {
          logger.warn('update survivor sweep incomplete — proceeding to quitAndInstall anyway', {
            result,
          });
        }
      } catch (err) {
        logger.warn('update survivor sweep threw — proceeding to quitAndInstall anyway', { err });
      }
    }
    logger.info('relaunch-now invoked — calling autoUpdater.quitAndInstall', {
      pending,
      ...extraLogCtx,
    });
    onDispatch?.('relaunch-now');
    if (isPackaged) {
      const watchdog = clock.setTimeout(() => {
        failRelaunch(pending, 'the update timed out', 'relaunch-watchdog-fired');
      }, RELAUNCH_WATCHDOG_MS);
      relaunchInFlight = { version: pending, watchdog };
    }
    try {
      updater.quitAndInstall();
    } catch (err) {
      failRelaunch(
        pending,
        err instanceof Error ? err.message : String(err),
        'relaunch-failed-rearm',
      );
      throw err;
    }
  };

  const relaunchNow = async (requestedVersion?: string): Promise<undefined> => {
    if (installRequested) {
      logger.warn('relaunch-now invoked while an install is already committed — ignoring');
      onDispatch?.('relaunch-double-invoke-blocked');
      return undefined;
    }
    if (v1ReadyVersion !== null) {
      const pendingV1 = v1ReadyVersion;
      installRequested = true;
      if (needsLinuxManualFallback()) {
        installRequested = false;
        v1Phase = 'error';
        v1ProgressPercent = null;
        v1ErrorCode = 'relaunch-failed';
        broadcastToAllWindows('ok:update:relaunch-failed', {
          version: pendingV1,
          message: 'manual install required',
          dismissPending: true,
        });
        broadcastV1UpgradeSnapshot();
        offerManualInstallFallback(pendingV1, 'linux-manual-fallback-no-auth');
        return undefined;
      }
      await commitRelaunchHandoff(pendingV1, { v1OptIn: true });
      return undefined;
    }
    const preRefresh = readState();
    if (!preRefresh.versionPendingInstall) {
      logger.warn('relaunch-now invoked without versionPendingInstall — ignoring', {
        requestedVersion,
      });
      broadcastToAllWindows('ok:update:relaunch-failed', {
        version: requestedVersion ?? stagedThisSession ?? '',
        reason: 'no-longer-pending',
        dismissPending: true,
      });
      return undefined;
    }
    installRequested = true;
    broadcastToAllWindows('ok:update:fetching-latest', {
      version: preRefresh.versionPendingInstall,
    });
    await refreshBeforeInstall();
    const snapshot = readState();
    if (!snapshot.versionPendingInstall) {
      logger.warn('relaunch-now lost its staged build during the freshness check — ignoring');
      installRequested = false;
      broadcastToAllWindows('ok:update:relaunch-failed', {
        version: preRefresh.versionPendingInstall,
        reason: 'no-longer-pending',
        dismissPending: true,
      });
      return undefined;
    }
    const pending = snapshot.versionPendingInstall;
    if (needsLinuxManualFallback()) {
      installRequested = false;
      broadcastToAllWindows('ok:update:downloaded', { version: pending });
      offerManualInstallFallback(pending, 'linux-manual-fallback-no-auth');
      return undefined;
    }

    const stagedAt = snapshot.versionPendingInstallStagedAt;
    const rawStagingAge = stagedAt === null ? null : now().getTime() - stagedAt;
    const stagingAgeMs = rawStagingAge !== null && rawStagingAge > 0 ? rawStagingAge : null;
    if (
      !persistSafely(
        {
          ...snapshot,
          versionPendingInstall: null,
          attemptedInstallStagingAgeMs: stagingAgeMs,
          attemptedInstallHandoffAt: now().getTime(),
          attemptedInstall: pending,
          attemptedInstallSurfacedCount:
            snapshot.attemptedInstall === pending ? snapshot.attemptedInstallSurfacedCount : 0,
          attemptedInstallDeferredBoots:
            snapshot.attemptedInstall === pending ? snapshot.attemptedInstallDeferredBoots : 0,
        },
        'relaunch-now',
      )
    ) {
      installRequested = false;
      broadcastToAllWindows('ok:update:downloaded', { version: pending });
      broadcastToAllWindows('ok:update:relaunch-failed', {
        version: pending,
        message: 'could not save the update state',
      });
      throw new Error('could not save the update state');
    }
    await commitRelaunchHandoff(pending, { stagingAgeMs });
    return undefined;
  };

  const dismissWhatsNew = (version: string): void => {
    if (activeWhatsNew && activeWhatsNew.version === version) {
      activeWhatsNew = null;
    }
    broadcastToAllWindows('ok:update:whats-new-dismissed', { version });
    onDispatch?.('whats-new-dismiss-broadcast');
  };

  const dismissDownloaded = (version: string): void => {
    if (version === '') return;
    const state = readState();
    if (state.dismissedUpdateVersion === version) return;
    if (!persistSafely({ ...state, dismissedUpdateVersion: version }, 'downloaded-dismiss')) return;
    logger.info('recorded dismissal of the ready-to-install card', { version });
    if (state.versionPendingInstall === version) {
      broadcastToAllWindows('ok:update:downloaded', { version: null });
    }
    onDispatch?.('downloaded-dismiss-recorded');
  };

  let timerHandle: ReturnType<typeof setTimeout> | null = null;

  const cancelPeriodicChecks = (): void => {
    if (timerHandle === null) return;
    clock.clearTimeout(timerHandle);
    timerHandle = null;
  };

  const runBackgroundCheck = (): void => {
    if (v1OptInActive !== null) return;
    void checkForUpdatesFromConfiguredFeed().catch((err: unknown) => {
      revertToGithubFeed(err);
      logger.debug('checkForUpdates rejected', {
        err,
      });
    });
    if (!updatesOff()) {
      void runV1UpgradeProbe();
    }
  };

  const dismissV1Toast = (): void => {
    const state = readState();
    if (!state.v1ToastDismissed) {
      if (!persistSafely({ ...state, v1ToastDismissed: true }, 'v1-toast-dismiss')) return;
    }
    logger.info('recorded dismissal of v1 upgrade corner toast');
    onDispatch?.('v1-toast-dismissed');
    broadcastV1UpgradeSnapshot();
  };

  const optInV1Upgrade = ():
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: OkV1UpgradeOptInFailure } => {
    if (destroyed || v1AvailableVersion === null || !v1FeedTarget) {
      return { ok: false, reason: 'not-available' };
    }
    if (v1Phase === 'ready') {
      return { ok: true };
    }
    if (!canInstallV1InApp()) {
      return { ok: false, reason: 'manual-download-required' };
    }
    if (
      v1OptInActive !== null ||
      checkInFlight !== null ||
      stagingInFlight !== null ||
      installRequested
    ) {
      return { ok: false, reason: 'busy' };
    }
    refreshV1ImpactCache();
    const watchdog = clock.setTimeout(() => {
      if (destroyed || v1OptInActive === null || v1Phase !== 'checking') return;
      abandonV1OptInCheck();
      failV1OptIn('timeout', `v1 opt-in check timed out after ${MANUAL_CHECK_WATCHDOG_MS}ms`);
    }, MANUAL_CHECK_WATCHDOG_MS);
    v1OptInActive = {
      feedUrl: v1FeedTarget.feedUrl,
      channelSlug: v1FeedTarget.channelSlug,
      watchdog,
      trackedCheck: null,
    };
    v1Phase = 'checking';
    v1ProgressPercent = null;
    v1ErrorCode = null;
    onDispatch?.('v1-opt-in-started');
    broadcastV1UpgradeSnapshot();
    try {
      updater.setFeedURL({ provider: 'generic', url: v1OptInActive.feedUrl });
      usingProxyFeed = true;
      updater.requestHeaders = {
        'x-ok-from-version': appVersion,
        'x-ok-channel': v1OptInActive.channelSlug,
      };
    } catch (err) {
      failV1OptIn('download-failed', err instanceof Error ? err.message : String(err));
      return { ok: true };
    }
    let tracked: TrackedCheck;
    try {
      tracked = trackCheck(updater.checkForUpdates());
      v1OptInActive.trackedCheck = tracked;
    } catch (err) {
      failV1OptIn('download-failed', err instanceof Error ? err.message : String(err));
      return { ok: true };
    }
    void tracked.promise
      .then((result) => {
        if (destroyed || tracked.abandoned || v1OptInActive?.trackedCheck !== tracked) return;
        if (result === null && v1Phase === 'checking') {
          failV1OptIn('not-available', 'checkForUpdates resolved null');
        }
      })
      .catch((err: unknown) => {
        if (destroyed || tracked.abandoned || v1OptInActive?.trackedCheck !== tracked) return;
        failV1OptIn('download-failed', err instanceof Error ? err.message : String(err));
      });
    return { ok: true };
  };

  const setUpdateMode = (
    requested: unknown,
  ): { ok: true; mode: OkUpdateMode } | { ok: false; reason: OkUpdateSetModeFailure } => {
    if (requested !== 'auto' && requested !== 'off') {
      logger.warn('set-mode refused an unrecognized mode', { requested });
      return { ok: false, reason: 'unrecognized-mode' };
    }
    const state = readState();
    const previous = readUpdateMode();
    const next: AppState =
      requested === 'off'
        ? { ...state, updateMode: requested, lastSuccessfulCheckAt: null, stuckHintShown: false }
        : { ...state, updateMode: requested };
    if (!persistSafely(next, 'set-update-mode')) {
      return { ok: false, reason: 'persist-failed' };
    }
    applyAutoInstallOnQuit();
    logger.info('update mode changed', { from: previous, to: requested });
    onDispatch?.('update-mode-changed');
    if (requested === 'off') {
      cancelPeriodicChecks();
      broadcastToAllWindows('ok:update:downloaded', { version: null });
      broadcastV1UpgradeSnapshot();
      return { ok: true, mode: requested };
    }
    if (previous === 'off') {
      broadcastV1UpgradeSnapshot();
    }
    if (previous === 'off' && updatesEnabled && !destroyed) {
      const rebind =
        unboundStagedVersion !== null && unboundStagedVersion === next.versionPendingInstall;
      if (rebind) {
        stagedThisSession = null;
        logger.info('staged build has no install hook — re-staging it before offering it', {
          version: unboundStagedVersion,
        });
        onDispatch?.('staged-install-rebind');
      }
      startPeriodicChecks();
      runBackgroundCheck();
      const staged = pendingToastA();
      if (staged) broadcastToAllWindows('ok:update:downloaded', staged);
    }
    return { ok: true, mode: requested };
  };

  const dispatchUpdate = async (
    request: OkUpdateDispatchRequest,
  ): Promise<OkUpdateDispatchResult> => {
    switch (request?.kind) {
      case 'relaunch-now':
        await relaunchNow();
        return { kind: 'relaunch-now' };
      case 'check-now':
        void runMenuDrivenCheck();
        return { kind: 'check-now' };
      case 'whats-new-dismiss':
        dismissWhatsNew(typeof request.version === 'string' ? request.version : '');
        return { kind: 'whats-new-dismiss' };
      case 'downloaded-dismiss':
        dismissDownloaded(typeof request.version === 'string' ? request.version : '');
        return { kind: 'downloaded-dismiss' };
      case 'set-mode':
        return { kind: 'set-mode', ...setUpdateMode(request.mode) };
      case 'dismiss-v1-toast':
        dismissV1Toast();
        return { kind: 'dismiss-v1-toast' };
      case 'opt-in-v1-upgrade':
        return { kind: 'opt-in-v1-upgrade', ...optInV1Upgrade() };
      default: {
        const unhandled: never = request;
        logger.warn('ok:update:dispatch received an unrecognized kind', {
          kind: (unhandled as { kind?: unknown } | null)?.kind,
        });
        return { kind: 'unknown', ok: false, reason: 'unrecognized-kind' };
      }
    }
  };

  const register = createHandler(ipcMain as IpcMain);
  register(
    'ok:update:dispatch',
    (
      _event: IpcMainInvokeEvent,
      request: OkUpdateDispatchRequest,
    ): Promise<OkUpdateDispatchResult> => dispatchUpdate(request),
  );

  const currentVersion = getAppVersion();
  let state = readState();

  const attemptStagedAt = state.versionPendingInstallStagedAt;

  if (state.versionPendingInstall && versionAtLeast(currentVersion, state.versionPendingInstall)) {
    const cleared = state.versionPendingInstall;
    const next = {
      ...state,
      versionPendingInstall: null,
      stagedInstallerPath: null,
      versionPendingInstallStagedAt: null,
    };
    if (persistSafely(next, 'stale-pending-cleared')) {
      state = next;
      logger.info('cleared stale versionPendingInstall — running has caught up', {
        cleared,
        running: currentVersion,
      });
      onDispatch?.('stale-pending-cleared');
    }
  }

  if (state.gaveUpOnVersion && installReached(currentVersion, state.gaveUpOnVersion)) {
    const cleared = state.gaveUpOnVersion;
    const next = { ...state, gaveUpOnVersion: null };
    if (persistSafely(next, 'install-giveup-reconciled')) {
      state = next;
      logger.info('cleared give-up tombstone — running reached the version', {
        cleared,
        running: currentVersion,
      });
      onDispatch?.('install-giveup-reconciled');
    }
  }

  let installGaveUpThisBoot = false;
  if (state.attemptedInstall) {
    const attempted = state.attemptedInstall;
    if (installReached(currentVersion, attempted)) {
      const next = {
        ...state,
        attemptedInstall: null,
        attemptedInstallSurfacedCount: 0,
        attemptedInstallStagingAgeMs: null,
        attemptedInstallHandoffAt: null,
        attemptedInstallDeferredBoots: 0,
      };
      if (persistSafely(next, 'attempted-install-reconciled')) {
        state = next;
        onDispatch?.('attempted-install-reconciled');
      } else {
        logger.warn('failed to persist attempted-install-reconciled', {
          attempted,
          running: currentVersion,
        });
      }
    } else if (channelFromVersion(attempted) !== channelFromVersion(currentVersion)) {
      const next = {
        ...state,
        attemptedInstall: null,
        attemptedInstallSurfacedCount: 0,
        versionPendingInstall: null,
        stagedInstallerPath: null,
        versionPendingInstallStagedAt: null,
        attemptedInstallStagingAgeMs: null,
        attemptedInstallHandoffAt: null,
        attemptedInstallDeferredBoots: 0,
      };
      if (persistSafely(next, 'attempted-install-cross-channel')) {
        state = next;
        logger.info('cleared cross-channel attemptedInstall residue', {
          attempted,
          running: currentVersion,
        });
        onDispatch?.('attempted-install-cross-channel');
      }
    } else if (state.gaveUpOnVersion === attempted) {
      const next = {
        ...state,
        versionPendingInstall: attempted,
        attemptedInstall: null,
        attemptedInstallSurfacedCount: 0,
        attemptedInstallStagingAgeMs: null,
        attemptedInstallHandoffAt: null,
        attemptedInstallDeferredBoots: 0,
      };
      if (persistSafely(next, 'install-failed-after-giveup')) {
        state = next;
        installGaveUpThisBoot = true;
        logger.warn('given-up version failed to install again — staying quiet', {
          attempted,
          running: currentVersion,
        });
        onDispatch?.('install-failed-after-giveup');
      }
    } else if (updatesEnabled) {
      const reconciledAtMs = now().getTime();
      const handoffStampedAt = state.attemptedInstallHandoffAt;
      const handoffAt = resolveInstallHandoffMoment(state, attemptStagedAt);
      const handoffAgeMs = installHandoffAgeMs(handoffAt, reconciledAtMs);
      if (installMayStillBeRunning(state, reconciledAtMs, attemptStagedAt) !== null) {
        const next = {
          ...state,
          attemptedInstallDeferredBoots: state.attemptedInstallDeferredBoots + 1,
        };
        if (persistSafely(next, 'install-in-flight-deferred')) {
          state = next;
        } else {
          logger.warn('failed to persist install-in-flight-deferred', {
            attempted,
            running: currentVersion,
          });
        }
        logger.info('attempted install may still be running — deferring the failure verdict', {
          attempted,
          running: currentVersion,
          handoffAgeMs,
          handoffAt,
          recordedHandoff: state.attemptedInstallHandoffAt !== null,
          stagingAgeMs: state.attemptedInstallStagingAgeMs,
          surfaced: state.attemptedInstallSurfacedCount,
          deferredBoots: state.attemptedInstallDeferredBoots,
        });
        onDispatch?.('install-in-flight-deferred');
      } else if (handoffStampedAt === null) {
        const next = {
          ...state,
          versionPendingInstall: attempted,
        };
        if (persistSafely(next, 'install-never-committed-reoffered')) {
          state = next;
          logger.info('no commit point ran for the staged install — re-offering it', {
            attempted,
            running: currentVersion,
            stagedAgeMs: installHandoffAgeMs(attemptStagedAt, reconciledAtMs),
          });
          const fireReoffer = (): void => {
            if (toastASilencedFor(attempted) !== null) return;
            broadcastToAllWindows('ok:update:downloaded', { version: attempted });
          };
          if (whenRendererReady) whenRendererReady(fireReoffer);
          else fireReoffer();
          onDispatch?.('install-never-committed-reoffered');
        } else {
          logger.warn('failed to persist install-never-committed-reoffered', {
            attempted,
            running: currentVersion,
          });
        }
      } else if (state.attemptedInstallSurfacedCount >= INSTALL_FAILURE_MAX_SURFACES) {
        const next = {
          ...state,
          gaveUpOnVersion: attempted,
          versionPendingInstall: attempted,
          attemptedInstall: null,
          attemptedInstallSurfacedCount: 0,
          attemptedInstallStagingAgeMs: null,
          attemptedInstallHandoffAt: null,
          attemptedInstallDeferredBoots: 0,
        };
        if (persistSafely(next, 'install-failed-giveup')) {
          state = next;
          installGaveUpThisBoot = true;
          logger.warn('attempted install exhausted its retry budget — tombstoning version', {
            attempted,
            running: currentVersion,
            surfaced: INSTALL_FAILURE_MAX_SURFACES,
            handoffAgeMs,
          });
          onDispatch?.('install-failed-giveup');
        }
      } else {
        const next = {
          ...state,
          versionPendingInstall: attempted,
          attemptedInstallSurfacedCount: state.attemptedInstallSurfacedCount + 1,
        };
        if (persistSafely(next, 'install-failed-on-boot')) {
          state = next;
          logger.warn('attempted install did not take — surfacing failure notice', {
            attempted,
            running: currentVersion,
            surfaced: next.attemptedInstallSurfacedCount,
            stagingAgeMs: state.attemptedInstallStagingAgeMs,
            handoffAt,
            handoffAgeMs,
          });
          const fireInstallFailed = (): void => {
            if (updatesOff()) {
              onDispatch?.('install-failed-notice-skipped-updates-off');
              return;
            }
            broadcastToAllWindows('ok:update:relaunch-failed', {
              version: attempted,
              downloadUrl: STUCK_HINT_DOWNLOAD_URL,
            });
          };
          if (whenRendererReady) whenRendererReady(fireInstallFailed);
          else fireInstallFailed();
          onDispatch?.('install-failed-on-boot');
        }
      }
    }
  }

  const shouldShowVersionNotice =
    state.lastSeenVersion !== null && state.lastSeenVersion !== currentVersion;
  const needsStateAdvance = state.lastSeenVersion !== currentVersion;

  if (shouldShowVersionNotice && updater.autoInstallOnAppQuit) {
    postUpdateQuietUntil = now().getTime() + POST_UPDATE_QUIET_MS;
    logger.info('post-update quiet window armed', {
      from: state.lastSeenVersion,
      to: currentVersion,
      untilMs: postUpdateQuietUntil,
    });
  }

  if (needsStateAdvance) {
    const advanced = persistSafely(
      { ...state, lastSeenVersion: currentVersion },
      'lastSeenVersion-advance',
    );
    if (advanced && shouldShowVersionNotice && updatesEnabled) {
      const fireToastB = (): void => {
        const releaseUrl = releaseUrlFor(currentVersion);
        activeWhatsNew = { version: currentVersion, releaseUrl, firedAt: now().getTime() };
        broadcastToAllWindows('ok:update:whats-new', {
          version: currentVersion,
          releaseUrl,
        });
        logger.info('whats-new dispatched Toast B (all windows)', {
          from: state.lastSeenVersion,
          to: currentVersion,
        });
        onDispatch?.('whats-new-toast-b');
      };
      if (whenRendererReady) whenRendererReady(fireToastB);
      else fireToastB();
    }
  }

  stagedInstallerPath = state.stagedInstallerPath;

  let reclaimSettled: Promise<void> | null = null;
  if (
    reclaimStagedUpdateCache &&
    state.versionPendingInstall === null &&
    state.attemptedInstall === null &&
    !installGaveUpThisBoot
  ) {
    try {
      reclaimSettled = Promise.resolve(reclaimStagedUpdateCache()).then(
        () => undefined,
        (err: unknown) => {
          logger.warn('staged-update cache reclaim failed', { err });
        },
      );
      onDispatch?.('staged-cache-reclaimed');
    } catch (err) {
      logger.warn('staged-update cache reclaim threw synchronously', { err });
    }
  }

  const nextCheckDelayMs = (): number =>
    UPDATE_CHECK_INTERVAL_MS + Math.floor(random() * UPDATE_CHECK_JITTER_MS);

  const scheduleNextCheck = (): void => {
    const delayMs = nextCheckDelayMs();
    timerHandle = clock.setTimeout(() => {
      timerHandle = null;
      if (updatesOff()) return;
      runBackgroundCheck();
      scheduleNextCheck();
    }, delayMs);
    logger.debug('next update check scheduled', { delayMs });
  };

  const startPeriodicChecks = (): void => {
    if (destroyed || !updatesEnabled || timerHandle || updatesOff()) return;
    scheduleNextCheck();
  };

  const runLaunchCheck = (): void => {
    if (updatesOff()) {
      logger.info('skipping checkForUpdates — updates are turned off');
      onDispatch?.('skipped-updates-off');
      return;
    }
    void runV1UpgradeProbe();
    void checkForUpdatesFromConfiguredFeed()
      .then(() => {
        startPeriodicChecks();
      })
      .catch((err: unknown) => {
        logger.debug('first-launch checkForUpdates rejected', {
          err,
        });
        revertToGithubFeed(err);
        startPeriodicChecks();
      });
  };

  const bootMode = resolveUpdateMode(state.updateMode);
  logger.info('update mode resolved', { mode: bootMode.mode, source: bootMode.source });

  if (updatesEnabled) {
    if (reclaimSettled) {
      void reclaimSettled.then(runLaunchCheck);
    } else {
      runLaunchCheck();
    }
  } else {
    logger.info(
      'skipping checkForUpdates — app.isPackaged=false and OK_UPDATER_FORCE_DEV unset (handlers remain wired for tests + IPC)',
    );
    onDispatch?.('skipped-dev-mode');
  }

  return {
    checkForUpdatesNow(): Promise<unknown> {
      logger.info('check-now invoked from menu');
      return runMenuDrivenCheck();
    },
    getActiveWhatsNew(): { version: string; releaseUrl: string } | null {
      if (!activeWhatsNew) return null;
      if (now().getTime() - activeWhatsNew.firedAt >= WHATS_NEW_LIVE_WINDOW_MS) {
        return null;
      }
      return { version: activeWhatsNew.version, releaseUrl: activeWhatsNew.releaseUrl };
    },
    getPendingUpdate(): { version: string } | null {
      return pendingToastA();
    },
    getV1UpgradeSnapshot(): OkV1UpgradeSnapshot {
      return getV1UpgradeSnapshot();
    },
    suppressAutoInstallOnQuit(): void {
      autoInstallSuppressed = true;
      applyAutoInstallOnQuit();
      logger.info('autoInstallOnAppQuit suppressed for uninstall');
    },
    recordInstallHandoffOnQuit(): void {
      if (!updater.autoInstallOnAppQuit) return;
      const current = readState();
      if (current.attemptedInstall === null) return;
      if (current.attemptedInstallHandoffAt !== null) return;
      const handoffAt = now().getTime();
      const stagedAt = current.versionPendingInstallStagedAt;
      const rawStagingAge = stagedAt === null ? null : handoffAt - stagedAt;
      const stagingAgeMs = rawStagingAge !== null && rawStagingAge > 0 ? rawStagingAge : null;
      if (
        persistSafely(
          {
            ...current,
            attemptedInstallHandoffAt: handoffAt,
            attemptedInstallStagingAgeMs: stagingAgeMs,
          },
          'handoff-on-quit',
        )
      ) {
        logger.info('quit commits the staged install — recording the handoff moment', {
          attempted: current.attemptedInstall,
          handoffAt,
          stagingAgeMs,
        });
      } else {
        logger.warn('failed to persist install handoff moment — next boot will re-offer', {
          attempted: current.attemptedInstall,
          handoffAt,
          stagingAgeMs,
        });
      }
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      fallbackRetryPending = false;
      clearV1OptInWatchdog();
      v1OptInActive = null;
      v1ProbeInFlight = null;
      if (checkInFlight !== null) {
        clock.clearTimeout(checkInFlight.deadline);
        checkInFlight = null;
      }
      if (timerHandle) {
        clock.clearTimeout(timerHandle);
        timerHandle = null;
      }
      if (relaunchInFlight) {
        clock.clearTimeout(relaunchInFlight.watchdog);
        relaunchInFlight = null;
      }
      if (quietWindowTimer) {
        clock.clearTimeout(quietWindowTimer);
        quietWindowTimer = null;
      }
      settleMenuCheck(null);
      if (menuVerdictAwaitingV1Probe !== null) {
        clock.clearTimeout(menuVerdictAwaitingV1Probe.probeLimit);
        menuVerdictAwaitingV1Probe = null;
        broadcastToAllWindows('ok:update:manual-check', { phase: 'settled' });
      }
      settleCheckWaiters('settled');
      stagingInFlight = null;
      menuDownloadFailureOwed = null;
      settleStagingWaiters(false);
      const detach = (event: string, handler: (...args: unknown[]) => void): void => {
        try {
          updater.off(event, handler);
        } catch (err) {
          logger.warn('updater.off failed during destroy', {
            event,
            err,
          });
        }
      };
      detach('checking-for-update', onCheckingForUpdate as (...args: unknown[]) => void);
      detach('update-available', onUpdateAvailable as (...args: unknown[]) => void);
      detach('update-available', onUpdateAvailableForMenuCheck as (...args: unknown[]) => void);
      detach('update-not-available', onUpdateNotAvailable as (...args: unknown[]) => void);
      detach('download-progress', onDownloadProgress as (...args: unknown[]) => void);
      detach('update-downloaded', onUpdateDownloaded as (...args: unknown[]) => void);
      detach('error', onError as (...args: unknown[]) => void);
      const removeHandlerSafely = (channel: string): void => {
        try {
          ipcMain.removeHandler(channel);
        } catch (err) {
          logger.warn('ipcMain.removeHandler failed during destroy', {
            channel,
            err,
          });
        }
      };
      removeHandlerSafely('ok:update:dispatch');
      logger.info('destroyed');
    },
  };
}

interface ElectronUpdaterModule {
  autoUpdater?: UpdaterLike;
  default?: { autoUpdater?: UpdaterLike };
}

function resolveAutoUpdater(mod: ElectronUpdaterModule): UpdaterLike | null {
  return mod.default?.autoUpdater ?? mod.autoUpdater ?? null;
}

export async function bootAutoUpdater(
  importUpdater: () => Promise<ElectronUpdaterModule>,
  opts: Omit<StartAutoUpdaterOpts, 'updater'>,
): Promise<StartAutoUpdaterHandle | null> {
  const logger = opts.logger ?? DEFAULT_LOGGER;
  try {
    const mod = await importUpdater();
    const autoUpdater = resolveAutoUpdater(mod);
    if (!autoUpdater) {
      throw new Error(
        "electron-updater did not expose 'autoUpdater' on either the module namespace or .default — check electron-updater version + Node ESM-CJS interop",
      );
    }
    return startAutoUpdater({ updater: autoUpdater, ...opts });
  } catch (err) {
    logger.error('auto-updater boot failed — app will run without updates this session', {
      err,
    });
    return null;
  }
}
